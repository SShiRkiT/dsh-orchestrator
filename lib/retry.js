/**
 * Automatic recovery of a delegated child that failed without a closing message.
 *
 * Why this exists: a worker that dies before it writes anything leaves the main
 * agent only the host's own settlement notice ("failed before it finished" /
 * "It left no closing message"), which says nothing about the work already done in
 * the workspace. Most such failures are a transient model or transport fault, so the
 * same child — which keeps its own context and its own files — is worth waking again
 * instead of starting a fresh worker from scratch.
 *
 * 6A turns that single retry into a two-stage pipeline:
 *  1. Same-model retries with a fast-failure budget, plus zero-pollution request-error
 *     retries (handleRequestError) that the host waterfall can ask for after await next().
 *  2. A layered fallback to the next whitelisted model route, either automatically
 *     (workerFallbackMode === 'auto') or by asking the main agent to switch the model
 *     through delegate_status(edit) inside the bound whitelist.
 *
 * A/B/C/D classification keeps deterministic failures (auth, context overflow, refusal,
 * user/parent cancellation) out of both stages. Every decision is dependency-free:
 * prompt delivery, parent wake-up, policy lookup, model selection and diagnostics are
 * all injected, so the whole policy is testable without the DSH runtime.
 */

/** A failure inside this window counts as a fast failure. */
export const RETRY_WINDOW_MS = 120000

/** Retries granted before one fast-failure streak is judged unusable. */
export const MAX_RETRIES = 2

/** source.kind of retry notices sent to the parent, not child prompts. */
export const RETRY_SOURCE_KIND = 'orchestrator-retry'

/** A/B/C/D failure classes. A and D never auto-retry; B jumps straight to fallback. */
export const FAILURE_CLASSES = Object.freeze({ A: 'A', B: 'B', C: 'C', D: 'D' })

/** Bound on remembered children, so a long-lived host never grows without end. */
const MAX_RECORDS = 128

/** Bound on remembered run ids, used only to drop a duplicate settlement event. */
const MAX_RUNS = 256

/** Same-model attempts are hard-capped at 0..3 regardless of dynamic policy input. */
const MAX_SAME_MODEL_ATTEMPTS = 3

const D_FAILURE_CODES = new Set([
  'AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'ACCOUNT_TOKEN_INVALID',
  'ACCOUNT_SIGN_IN_REQUIRED', 'CONTEXT_WINDOW_EXCEEDED', 'CONTENT_REFUSED', 'INVALID_REQUEST',
  'UNSUPPORTED_CONTENT', 'CLIENT_UPGRADE_REQUIRED',
])
const B_FAILURE_CODES = new Set([
  'QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'UNKNOWN_MODEL', 'MODEL_UNSUPPORTED',
  'UNSUPPORTED_REASONING_EFFORT', 'NO_ADAPTER', 'MODEL_UNAVAILABLE', 'INVALID_MODEL_CONTEXT',
  'INVALID_MODEL_MAX_TOKENS', 'INVALID_MODEL_REASONING',
])
const C_FAILURE_CODES = new Set([
  'PI_AI_ERROR', 'STREAM_CLOSED', 'MALFORMED_RESPONSE', 'EMPTY_RESPONSE', 'TIMEOUT', 'TRANSPORT',
  'SERVER', 'INVALID_RESPONSE', 'UNKNOWN',
])

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function normalizeCode(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : ''
}

function normalizeStatus(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value)
    return Number.isFinite(numeric) ? numeric : null
  }
  return null
}

function normalizeCause(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function closingBlocks(input) {
  if (input === null || typeof input !== 'object') return []
  return [
    ...(Array.isArray(input.output) ? input.output : []),
    ...(Array.isArray(input.lastAssistantMessage) ? input.lastAssistantMessage : []),
  ]
}

function hasVisibleClosingText(input) {
  return closingBlocks(input).some((block) =>
    block !== null && typeof block === 'object' && block.type === 'text' &&
    typeof block.text === 'string' && block.text.trim().length > 0)
}

/**
 * Classify one failure or settlement into the 6A A/B/C/D buckets.
 *
 * @param {{ kind?: string, stopReason?: string, code?: string, status?: number | string,
 *   cancelCause?: string, message?: string, output?: unknown[], lastAssistantMessage?: unknown[] }} [input]
 * @returns {{ failureClass: 'A' | 'B' | 'C' | 'D', retryableSameModel: boolean,
 *   fallbackEligible: boolean, code: string | null, status: number | null,
 *   cancelCause: string | null, kind: string | null, stopReason: string | null, reason: string }}
 */
export function classifyFailure(input) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const code = normalizeCode(source.code ?? source.error?.code)
  const status = normalizeStatus(source.status ?? source.error?.status ?? source.response?.status)
  const kind = typeof source.kind === 'string' && source.kind !== '' ? source.kind : null
  const stopReason = typeof source.stopReason === 'string' && source.stopReason !== '' ? source.stopReason : null
  const cancelCause = normalizeCause(source.cancelCause ?? source.error?.cancelCause ?? source.reason?.cancelCause)
  const visible = hasVisibleClosingText(source)
  const base = { code: code || null, status, cancelCause: cancelCause || null, kind, stopReason }
  const settled = (reason) => ({
    ...base, failureClass: FAILURE_CLASSES.A, retryableSameModel: false, fallbackEligible: false, reason,
  })
  const terminal = (reason) => ({
    ...base, failureClass: FAILURE_CLASSES.D, retryableSameModel: false, fallbackEligible: false, reason,
  })
  const routeFailure = (reason) => ({
    ...base, failureClass: FAILURE_CLASSES.B, retryableSameModel: false, fallbackEligible: true, reason,
  })
  const transient = (reason) => ({
    ...base, failureClass: FAILURE_CLASSES.C, retryableSameModel: true, fallbackEligible: true, reason,
  })

  // D: deterministic terminations that must never auto-retry or auto-fallback.
  if (D_FAILURE_CODES.has(code)) return terminal(code)
  if (status === 401 || status === 403) return terminal('HTTP_' + String(status))
  const abortSignal = kind === 'aborted' || kind === 'cancelled' || code === 'ABORTED' ||
    stopReason === 'cancelled' || stopReason === 'canceled' || stopReason === 'aborted'
  if (abortSignal && (cancelCause === 'user' || cancelCause === 'parent')) {
    return terminal('cancelled_' + cancelCause)
  }

  // A: normal completion or a visible closing message delivered to the parent.
  if (stopReason === 'completed' || (kind === 'completed' && (stopReason === null || stopReason === 'completed'))) {
    return settled('completed')
  }
  const explicitError = kind === 'error' || kind === 'interrupted' || kind === 'aborted' ||
    stopReason === 'error' || stopReason === 'interrupted' || stopReason === 'aborted'
  if (visible && !explicitError) return settled('closing-message')

  // B: routing / quota / rate-limit / model-availability failures. No same-model retry.
  if (B_FAILURE_CODES.has(code)) return routeFailure(code)
  if (status === 402 || status === 429) return routeFailure('HTTP_' + String(status))

  // C: transient faults, relay error codes, or a silent disconnect without closing text.
  if (C_FAILURE_CODES.has(code)) return transient(code)
  if (status !== null && status >= 500 && status <= 599) return transient('HTTP_' + String(status))
  if (kind === 'interrupted' || stopReason === 'interrupted') return transient('interrupted')
  if ((stopReason === 'error' || kind === 'error') && !visible) return transient('error-without-closing-text')
  return transient(code || 'unknown')
}

/**
 * Whether a settlement is the failure this module retries: the child stopped with
 * error and left no non-empty text block behind.
 *
 * Both shapes are accepted because the same predicate is applied to the host's
 * lifecycle event ({ stopReason, lastAssistantMessage }) and to a receipt result
 * ({ stopReason, output }); the host omits the output field entirely when the child
 * produced none.
 */
export function isMissingClosingMessage(settlement) {
  if (settlement === null || typeof settlement !== 'object') return false
  if (settlement.stopReason !== 'error') return false
  const output = Array.isArray(settlement.output)
    ? settlement.output
    : Array.isArray(settlement.lastAssistantMessage)
      ? settlement.lastAssistantMessage
      : []
  return !output.some(
    (block) =>
      block !== null &&
      typeof block === 'object' &&
      block.type === 'text' &&
      typeof block.text === 'string' &&
      block.text.length > 0,
  )
}

/** The prompt injected into the child for one same-model retry. */
export function retryPromptText(childId, attempt) {
  return (
    '插件自动重试（第 ' +
    String(attempt) +
    ' 次）：你上一次执行在没有给出收尾消息的情况下异常中断了。' +
    '请先检查工作区当前状态，判断原任务进行到了哪一步，然后继续把它做完；' +
    '如果其实已经完成，直接在回复中总结输出结论并正常结束本回合即可（主代理会自动接收你的收尾消息，无需额外调用 send_message 汇报）。' +
    '你的子代理 id 是 ' +
    JSON.stringify(childId) +
    '。'
  )
}

/**
 * The prompt injected after an automatic fallback switches the child to another model.
 * @param {string} childId Durable child session id.
 * @param {{ provider: string, model: string, reasoningEffort?: string }} route Selected fallback route.
 * @param {number} attempt Ordinal of the fallback switch on this delegate.
 */
export function fallbackPromptText(childId, route, attempt) {
  const provider = route !== null && typeof route === 'object' && typeof route.provider === 'string' ? route.provider : ''
  const model = route !== null && typeof route === 'object' && typeof route.model === 'string' ? route.model : ''
  const effort = route !== null && typeof route === 'object' && typeof route.reasoningEffort === 'string' && route.reasoningEffort !== ''
    ? '（推理强度 ' + route.reasoningEffort + '）' : ''
  return (
    '插件自动回退（第 ' + String(attempt ?? 1) + ' 次）：你上一次执行因当前模型不可用或额度 / 限流受限而中断，' +
    '现已切换至回退模型 ' + provider + '/' + model + effort + '。' +
    '请先检查工作区当前状态和进度，判断原任务进行到了哪一步，再在新模型上继续把它做完；' +
    '如果其实已经完成，直接在回复中总结输出结论并正常结束本回合即可（主代理会自动接收你的收尾消息，无需额外调用 send_message 汇报，也禁止调用 send_message 向主代理汇报）。' +
    '你的子代理 id 是 ' + JSON.stringify(childId) + '。'
  )
}

function fallbackCandidateText(route) {
  if (route === null || typeof route !== 'object') return ''
  const provider = typeof route.provider === 'string' ? route.provider.trim() : ''
  const model = typeof route.model === 'string' ? route.model.trim() : ''
  if (!provider || !model) return ''
  const effort = typeof route.reasoningEffort === 'string' && route.reasoningEffort.trim() !== ''
    ? '（reasoning_effort=' + route.reasoningEffort.trim() + '）' : ''
  return provider + '/' + model + effort
}

/**
 * The notice that wakes the main agent once automatic recovery cannot continue.
 * With no options it keeps the legacy three-argument wording; with options it also
 * states the failure code / fallback count / reason and whether any bound whitelist
 * candidates remain for a controlled delegate_status(edit) switch or retirement.
 */
export function unavailableNotice(childId, attempts, windowMs, options = {}) {
  const minutes = Math.max(1, Math.round(windowMs / 60000))
  const opts = options !== null && typeof options === 'object' ? options : {}
  const lines = [
    '【插件重试｜子代理 ' + childId + '】它在 ' + String(minutes) + ' 分钟内连续 ' + String(attempts) +
      ' 次快速断联（failed before it finished / It left no closing message），插件已停止自动重试，判定子代理模型可能不可用。',
  ]
  const diagnostic = []
  if (typeof opts.failureCode === 'string' && opts.failureCode !== '') diagnostic.push('失败代码：' + opts.failureCode)
  if (Number.isFinite(opts.failureStatus)) diagnostic.push('失败状态码：' + String(opts.failureStatus))
  if (Number.isFinite(opts.fallbackCount)) diagnostic.push('已自动回退 ' + String(opts.fallbackCount) + ' 次')
  if (typeof opts.reason === 'string' && opts.reason !== '') diagnostic.push('原因：' + opts.reason)
  if (diagnostic.length > 0) lines.push('诊断：' + diagnostic.join('；') + '。')
  const candidates = (Array.isArray(opts.fallbackCandidates) ? opts.fallbackCandidates : [])
    .map(fallbackCandidateText).filter(Boolean)
  lines.push('请告知用户，并询问：A) 派生一个新的子代理重做，还是 B) 更换子代理模型后重试？')
  if (candidates.length > 0) {
    lines.push('当前绑定回退白名单内的候选：' + candidates.join('、') + '。')
    lines.push('如确需换模型，请按需调用 delegate_status(action: "edit", childId: ' + JSON.stringify(childId) +
      ', provider, model)（仅限上述白名单候选，reasoning_effort 按候选填写，off 可省略）；或调用 delegate_status(action: "edit", childId: ' +
      JSON.stringify(childId) + ', retire: true) 退役该子代理后用 delegate 重新派发。')
    lines.push('严禁在上述白名单之外擅自换模型，也不要再对这个子代理自动重试。')
  } else {
    lines.push('当前没有可用的绑定回退候选；如需更换模型，只能由用户确认并在该子代理绑定的回退白名单内选择，或调用 delegate_status(action: "edit", childId: ' +
      JSON.stringify(childId) + ', retire: true) 退役后用 delegate 重新派发。')
    lines.push('严禁在白名单之外擅自换模型；在用户答复之前不要再对这个子代理自动重试，也不要自己换一个模型悄悄重发。')
  }
  return lines.join('\n')
}

/** The notice used when the retry prompt itself cannot be delivered. */
export function retryFailedNotice(childId, reason) {
  return (
    '【插件重试｜子代理 ' +
    childId +
    '】它断联后插件无法把重试提示送到它：' +
    reason +
    '。请告知用户，并询问：是否派生一个新的子代理重做，或更换子代理模型后重试？'
  )
}

function normalizeRoute(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (!provider || !model) return null
  const route = { provider, model }
  const effort = typeof value.reasoningEffort === 'string' ? value.reasoningEffort.trim() : ''
  if (effort !== '' && effort.toLowerCase() !== 'off') route.reasoningEffort = effort
  return route
}

function routeKey(route) {
  if (route === null || typeof route !== 'object') return ''
  return String(route.provider) + '\u0000' + String(route.model) + '\u0000' +
    (typeof route.reasoningEffort === 'string' ? route.reasoningEffort : '')
}

function normalizeRouteSource(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (value.kind !== 'default' && value.kind !== 'scenario' && value.kind !== 'ad-hoc') return null
  const source = { kind: value.kind }
  if (typeof value.scenarioKey === 'string' && value.scenarioKey.trim() !== '') source.scenarioKey = value.scenarioKey.trim()
  return source
}

function normalizeTriedRoutes(value) {
  if (!Array.isArray(value)) return []
  const routes = []
  const seen = new Set()
  for (const item of value) {
    const route = normalizeRoute(item)
    if (!route) continue
    const key = routeKey(route)
    if (seen.has(key)) continue
    seen.add(key)
    routes.push(route)
  }
  return routes
}

function normalizeTurnEnd(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return {
    kind: typeof value.kind === 'string' ? value.kind : null,
    code: typeof value.code === 'string' ? value.code : null,
    status: normalizeStatus(value.status),
    cancelCause: typeof value.cancelCause === 'string' ? value.cancelCause : null,
    message: typeof value.message === 'string' ? value.message : null,
  }
}

function clampAttempts(value, fallback) {
  const numeric = Number(value)
  const source = Number.isFinite(numeric) ? numeric : Number(fallback)
  const integer = Number.isFinite(source) ? Math.trunc(source) : MAX_RETRIES
  return Math.min(MAX_SAME_MODEL_ATTEMPTS, Math.max(0, integer))
}

function mergeFailureInputs(settlement, lastTurnEnd, failureInfo) {
  const merged = {}
  const keys = ['kind', 'stopReason', 'code', 'status', 'cancelCause', 'message', 'output', 'lastAssistantMessage']
  const copy = (source) => {
    if (source === null || typeof source !== 'object') return
    for (const key of keys) if (source[key] !== undefined) merged[key] = source[key]
    // Accept the diagnostic field names used by notices as aliases for structured failure context.
    if (source.code === undefined && source.failureCode !== undefined) merged.code = source.failureCode
    if (source.status === undefined && source.failureStatus !== undefined) merged.status = source.failureStatus
  }
  copy(settlement)
  copy(lastTurnEnd)
  copy(failureInfo)
  if (failureInfo !== null && typeof failureInfo === 'object' && failureInfo.failure !== null &&
      typeof failureInfo.failure === 'object') copy(failureInfo.failure)
  if (failureInfo !== null && typeof failureInfo === 'object' && failureInfo.turnEnd !== null &&
      typeof failureInfo.turnEnd === 'object') copy(failureInfo.turnEnd)
  return merged
}

/**
 * Build the retry policy.
 *
 * @param deliverPrompt - (parentId, childId, text) => Promise that queues one new turn
 *   on the child, cold-resuming it when it is no longer resident.
 * @param wakeParent - (parentId, text, childIds) => Promise that queues a notice on the
 *   main agent; the supervision adapter already has exactly this shape.
 * @param logger - optional { warn }; a logger failure never breaks a decision.
 * @param warn - optional extra warn callback (same contract as logger.warn).
 * @param now - injectable clock, for tests.
 * @param windowMs - fast-failure window; a longer run resets the budget.
 * @param maxRetries - retries per fast-failure streak (legacy constructor value).
 * @param autoRetryEnabled - default switch for stage 1 same-model retries.
 * @param autoRetryMaxAttempts - default stage-1 attempt cap, clamped to 0..3.
 * @param resolvePolicy - (parentId, childId, record) => dynamic policy read on every decision.
 * @param selectModel - (parentId, childId, route) => Promise used for auto fallback switching.
 * @param onDiagnostic - (childId, diagnostic) => void; called on every diagnostic change.
 * @param maxRecords - bound on remembered children.
 * @returns {object} retry policy handle.
 */
export function createRetry({
  deliverPrompt,
  wakeParent,
  logger,
  warn: warnOption,
  now = () => Date.now(),
  windowMs = RETRY_WINDOW_MS,
  maxRetries = MAX_RETRIES,
  maxRecords = MAX_RECORDS,
  resolvePolicy,
  selectModel,
  onDiagnostic,
  autoRetryEnabled = true,
  autoRetryMaxAttempts,
} = {}) {
  const records = new Map()
  const seenRuns = new Map()
  const isId = (value) => typeof value === 'string' && value !== ''
  const isCount = (value) => Number.isSafeInteger(value) && value >= 0

  const warn = (message) => {
    try {
      if (typeof warnOption === 'function') warnOption(message)
      else logger?.warn?.(message)
    } catch {
      // A logger must never change a decision.
    }
  }

  const rememberRun = (runId, childId) => {
    if (!seenRuns.has(runId) || (!seenRuns.get(runId) && childId)) seenRuns.set(runId, childId)
    while (seenRuns.size > MAX_RUNS) seenRuns.delete(seenRuns.keys().next().value)
  }

  const remember = (childId, record) => {
    records.delete(childId)
    records.set(childId, record)
    while (records.size > maxRecords) records.delete(records.keys().next().value)
  }

  const readPolicy = (record, childId, override) => {
    let resolved = {}
    if (typeof resolvePolicy === 'function') {
      try {
        const value = resolvePolicy(record.parentId, childId, record)
        if (value !== null && typeof value === 'object') resolved = { ...value }
      } catch (error) {
        warn('orchestrator: retry: policy resolver failed: ' + messageOf(error))
      }
    }
    if (override !== null && typeof override === 'object') {
      for (const key of ['autoRetryEnabled', 'autoRetryMaxAttempts', 'workerFallbackEnabled', 'workerFallbackMode', 'fallbackRoutes']) {
        if (override[key] !== undefined) resolved[key] = override[key]
      }
    }
    return resolved
  }

  const settingsOf = (policy) => ({
    retryEnabled: (policy?.autoRetryEnabled ?? autoRetryEnabled) !== false,
    maxAttempts: clampAttempts(policy?.autoRetryMaxAttempts ?? autoRetryMaxAttempts ?? maxRetries, maxRetries),
    workerFallbackEnabled: policy?.workerFallbackEnabled === true,
    workerFallbackMode: policy?.workerFallbackMode === 'auto' ? 'auto' : 'manual',
    fallbackRoutes: Array.isArray(policy?.fallbackRoutes) ? policy.fallbackRoutes : [],
  })

  function diagnosticOf(childId, record, settings) {
    const lastTurnEnd = record.lastTurnEnd
    return {
      parentId: record.parentId,
      childId,
      activeRoute: record.activeRoute ? { ...record.activeRoute } : null,
      routeSource: record.routeSource ? { ...record.routeSource } : null,
      lastTurnEndKind: lastTurnEnd?.kind ?? null,
      lastFailureCode: record.lastFailureCode ?? lastTurnEnd?.code ?? null,
      lastFailureStatus: record.lastFailureStatus ?? lastTurnEnd?.status ?? null,
      lastCancelCause: record.lastCancelCause ?? lastTurnEnd?.cancelCause ?? null,
      retryCount: record.retries,
      maxRetries: settings.maxAttempts,
      fallbackCount: record.fallbackCount,
      lastRetryReason: record.lastRetryReason ?? null,
      lastRetriedAt: record.lastRetriedAt ?? null,
    }
  }

  function emitDiagnostic(childId, record, settings) {
    if (typeof onDiagnostic !== 'function') return
    try {
      onDiagnostic(childId, diagnosticOf(childId, record, settings ?? settingsOf(readPolicy(record, childId))))
    } catch (error) {
      warn('orchestrator: retry: diagnostic callback failed: ' + messageOf(error))
    }
  }

  function applyFailureFields(record, merged, classified) {
    if (classified.code) record.lastFailureCode = classified.code
    if (Number.isFinite(classified.status)) record.lastFailureStatus = classified.status
    if (classified.cancelCause) record.lastCancelCause = classified.cancelCause
  }

  const reasonOf = (classified) => classified.code || classified.reason || 'unknown'

  function pushTried(record, route) {
    const key = routeKey(route)
    if (!key || record.triedRoutes.some((item) => routeKey(item) === key)) return
    record.triedRoutes.push({ ...route })
  }

  function collectCandidates(routes, record) {
    const excluded = new Set()
    if (record.activeRoute) excluded.add(routeKey(record.activeRoute))
    for (const tried of record.triedRoutes) excluded.add(routeKey(tried))
    const candidates = []
    const seen = new Set()
    for (const raw of Array.isArray(routes) ? routes : []) {
      const route = normalizeRoute(raw)
      if (!route) continue
      const key = routeKey(route)
      if (excluded.has(key) || seen.has(key)) continue
      seen.add(key)
      candidates.push(route)
    }
    return candidates
  }

  function exportRecord(childId, record) {
    const { parentId, label, attemptStartedAt, retries, fastFailures } = record
    return {
      childId, parentId, label: typeof label === 'string' ? label : null,
      attemptStartedAt, retries, fastFailures,
      sameModelRetries: record.sameModelRetries ?? 0,
      fallbackCount: record.fallbackCount ?? 0,
      activeRoute: record.activeRoute ? { ...record.activeRoute } : null,
      routeSource: record.routeSource ? { ...record.routeSource } : null,
      triedRoutes: (record.triedRoutes ?? []).map((route) => ({ ...route })),
      lastTurnEnd: record.lastTurnEnd ? { ...record.lastTurnEnd } : null,
      turnEndConsumed: record.turnEndConsumed === true,
      lastFailureCode: record.lastFailureCode ?? null,
      lastFailureStatus: record.lastFailureStatus ?? null,
      lastCancelCause: record.lastCancelCause ?? null,
      lastRetryReason: record.lastRetryReason ?? null,
      lastRetriedAt: record.lastRetriedAt ?? null,
    }
  }

  function exportState() {
    return {
      records: [...records].map(([childId, record]) => exportRecord(childId, record)),
      seenRuns: [...seenRuns.keys()],
    }
  }

  function exportChildRecord(childId) {
    const record = records.get(childId)
    return {
      records: record ? [exportRecord(childId, record)] : [],
      seenRuns: [...seenRuns].filter(([, owner]) => owner === childId).map(([runId]) => runId),
    }
  }

  function hydrateState(state, options = {}) {
    const result = { restored: 0, skipped: 0, restoredRuns: 0 }
    const at = Number.isFinite(options.now) ? options.now : now()
    for (const row of Array.isArray(state?.records) ? state.records : []) {
      if (!isId(row?.childId) || !isId(row.parentId) || !Number.isFinite(row.attemptStartedAt) ||
          !isCount(row.retries) || !isCount(row.fastFailures)) {
        result.skipped += 1
        continue
      }
      const { childId, parentId, retries, fastFailures } = row
      const attemptStartedAt = Math.min(row.attemptStartedAt, at)
      const previous = records.get(childId)
      if (previous && (previous.parentId !== parentId || previous.attemptStartedAt > attemptStartedAt ||
          (previous.attemptStartedAt === attemptStartedAt &&
            (previous.retries > retries || previous.fastFailures > fastFailures)))) {
        result.skipped += 1
        continue
      }
      // Waiting to restore is not evidence of a successful long-running attempt. Keep
      // the counters; settle applies the usual window to the actual attempt timestamp.
      remember(childId, {
        parentId, label: typeof row.label === 'string' ? row.label : null,
        attemptStartedAt, retries, fastFailures,
        sameModelRetries: isCount(row.sameModelRetries) ? row.sameModelRetries : 0,
        fallbackCount: isCount(row.fallbackCount) ? row.fallbackCount : 0,
        activeRoute: normalizeRoute(row.activeRoute),
        routeSource: normalizeRouteSource(row.routeSource),
        triedRoutes: normalizeTriedRoutes(row.triedRoutes),
        lastTurnEnd: normalizeTurnEnd(row.lastTurnEnd),
        turnEndConsumed: row.turnEndConsumed === true,
        lastFailureCode: typeof row.lastFailureCode === 'string' ? row.lastFailureCode : null,
        lastFailureStatus: isCount(row.lastFailureStatus) ? row.lastFailureStatus : null,
        lastCancelCause: typeof row.lastCancelCause === 'string' ? row.lastCancelCause : null,
        lastRetryReason: typeof row.lastRetryReason === 'string' ? row.lastRetryReason : null,
        lastRetriedAt: Number.isFinite(row.lastRetriedAt) && row.lastRetriedAt >= 0 ? row.lastRetriedAt : null,
      })
      result.restored += 1
    }
    // A whole-table snapshot has global run IDs. Only a known per-child row can
    // establish ownership (even a whole-table snapshot with one active child can
    // contain runs from children whose retry records have already settled).
    const childId = isId(options.childId) ? options.childId : undefined
    for (const row of Array.isArray(state?.seenRuns) ? state.seenRuns : []) {
      const runId = typeof row === 'string' ? row : row?.runId
      if (!isId(runId)) continue
      if (!seenRuns.has(runId)) result.restoredRuns += 1
      rememberRun(runId, childId ?? (isId(row?.childId) ? row.childId : undefined))
    }
    return result
  }

  /** One notice on the parent; a missing adapter or a failure is reported, never thrown. */
  const wake = async (parentId, text, childId) => {
    if (typeof wakeParent !== 'function') return 'unavailable'
    try {
      return await wakeParent(parentId, text, [childId])
    } catch (error) {
      warn('orchestrator: retry: cannot wake the main agent: ' + messageOf(error))
      return 'unavailable'
    }
  }

  return {
    exportState,
    exportChildRecord,
    hydrateState,
    /**
     * Remember a freshly dispatched child along with its initial route binding.
     * An unknown child is never retried, so a worker started by the host's own
     * subagent tool is left alone.
     */
    track(childId, { parentId, label, activeRoute, routeSource } = {}) {
      if (typeof childId !== 'string' || childId === '') return false
      if (typeof parentId !== 'string' || parentId === '') return false
      remember(childId, {
        parentId, label,
        attemptStartedAt: now(),
        retries: 0, fastFailures: 0,
        sameModelRetries: 0,
        fallbackCount: 0,
        activeRoute: normalizeRoute(activeRoute),
        routeSource: normalizeRouteSource(routeSource),
        triedRoutes: [],
        lastTurnEnd: null,
        turnEndConsumed: false,
        lastFailureCode: null,
        lastFailureStatus: null,
        lastCancelCause: null,
        lastRetryReason: null,
        lastRetriedAt: null,
      })
      return true
    },

    has(childId) {
      return records.has(childId)
    },

    get size() {
      return records.size
    },

    forget(childId) {
      records.delete(childId)
    },

    /**
     * Cache the latest turn/end payload for a managed child and publish diagnostics now.
     * The cached payload is consumed by the next settlement classification only once.
     */
    recordTurnEnd(childId, turnEnd) {
      const record = records.get(childId)
      if (record === undefined) return false
      const lastTurnEnd = normalizeTurnEnd(turnEnd)
      record.lastTurnEnd = lastTurnEnd
      record.turnEndConsumed = false
      if (lastTurnEnd?.code) record.lastFailureCode = lastTurnEnd.code
      if (lastTurnEnd !== null && Number.isFinite(lastTurnEnd.status)) record.lastFailureStatus = lastTurnEnd.status
      record.lastCancelCause = lastTurnEnd?.cancelCause ?? null
      emitDiagnostic(childId, record)
      return true
    },

    /**
     * Optional same-model retry hook for the agent/request-error waterfall. Call it
     * after await next(), when the host and dsh-llm-retry have already had their turn:
     * it never changes the model and only grants a bounded, zero-pollution retry hint.
     * @returns {{ kind: 'retry' } | undefined}
     */
    handleRequestError(childId, { failure, retryPolicy, signal } = {}) {
      const record = records.get(childId)
      if (record === undefined || failure === null || failure === undefined) return undefined
      if (signal?.aborted === true) return undefined
      const settings = settingsOf(readPolicy(record, childId, retryPolicy))
      if (!settings.retryEnabled || settings.maxAttempts <= 0) return undefined
      const classified = classifyFailure(failure)
      if (classified.retryableSameModel !== true) return undefined
      if (record.sameModelRetries >= settings.maxAttempts) return undefined
      const at = now()
      record.sameModelRetries += 1
      record.retries += 1
      if (classified.code) record.lastFailureCode = classified.code
      if (Number.isFinite(classified.status)) record.lastFailureStatus = classified.status
      record.lastRetryReason = reasonOf(classified)
      record.lastRetriedAt = at
      emitDiagnostic(childId, record, settings)
      return { kind: 'retry' }
    },

    /**
     * Apply one settlement through the two-stage recovery pipeline.
     *
     * @param childId - the durable child the record was opened for.
     * @param settlement - { stopReason, output | lastAssistantMessage }.
     * @param runId - optional activation identity, so a duplicated event is ignored.
     * @param failureInfo - optional structured failure context merged with lastTurnEnd.
     * @returns 'untracked' | 'duplicate' | 'settled' | 'terminal-no-retry' | 'retry' |
     *   'retry-failed' | 'fallback' | 'unavailable'.
     */
    async settle(childId, settlement, runId, failureInfo) {
      const record = records.get(childId)
      if (record === undefined) return 'untracked'
      if (typeof runId === 'string' && runId !== '') {
        if (seenRuns.has(runId)) return 'duplicate'
        rememberRun(runId, childId)
      }
      const turnEnd = record.turnEndConsumed ? null : record.lastTurnEnd
      const merged = mergeFailureInputs(settlement, turnEnd, failureInfo)
      if (record.lastTurnEnd !== null) record.turnEndConsumed = true
      const classified = classifyFailure(merged)
      applyFailureFields(record, merged, classified)
      const at = now()

      // A: normal completion or a delivered closing message. Nothing to recover.
      if (classified.failureClass === FAILURE_CLASSES.A) {
        records.delete(childId)
        return 'settled'
      }
      // D: deterministic termination. Report diagnostics and never auto-retry or fallback.
      if (classified.failureClass === FAILURE_CLASSES.D) {
        emitDiagnostic(childId, record)
        records.delete(childId)
        return 'terminal-no-retry'
      }

      const policy = readPolicy(record, childId)
      const settings = settingsOf(policy)

      // Stage 1: same-model retry inside the fast-failure window. B-class failures skip it.
      if (classified.failureClass === FAILURE_CLASSES.C && settings.retryEnabled && settings.maxAttempts > 0) {
        const fast = at - record.attemptStartedAt < windowMs
        if (!fast) {
          // A run longer than the window proves the route works, so the budget restarts.
          record.fastFailures = 0
          record.retries = 0
        }
        const nextFastFailures = record.fastFailures + 1
        record.fastFailures = nextFastFailures
        if (nextFastFailures <= settings.maxAttempts) {
          record.retries += 1
          record.sameModelRetries += 1
          record.attemptStartedAt = at
          record.lastRetryReason = reasonOf(classified)
          record.lastRetriedAt = at
          emitDiagnostic(childId, record, settings)
          if (typeof deliverPrompt !== 'function') {
            records.delete(childId)
            await wake(record.parentId, retryFailedNotice(childId, '宿主没有提供投递子代理提示的通道'), childId)
            return 'retry-failed'
          }
          try {
            await deliverPrompt(record.parentId, childId, retryPromptText(childId, nextFastFailures))
            return 'retry'
          } catch (error) {
            records.delete(childId)
            warn('orchestrator: retry: cannot wake subagent ' + childId + ': ' + messageOf(error))
            await wake(record.parentId, retryFailedNotice(childId, messageOf(error)), childId)
            return 'retry-failed'
          }
        }
      }

      // Stage 2: layered fallback along the freshly resolved bound whitelist.
      const candidates = settings.workerFallbackEnabled ? collectCandidates(settings.fallbackRoutes, record) : []
      const autoFallback = settings.workerFallbackEnabled && settings.workerFallbackMode === 'auto' &&
        candidates.length > 0 && typeof selectModel === 'function' && typeof deliverPrompt === 'function'
      if (autoFallback) {
        const replaced = record.activeRoute
        for (const candidate of candidates) {
          let selected
          try {
            selected = await selectModel(record.parentId, childId, { ...candidate })
          } catch (error) {
            pushTried(record, candidate)
            warn('orchestrator: retry: cannot switch subagent ' + childId + ' to ' +
              candidate.provider + '/' + candidate.model + ': ' + messageOf(error))
            continue
          }
          if (selected === false || selected === null || selected?.ok === false ||
              selected?.success === false || selected?.switched === false) {
            pushTried(record, candidate)
            warn('orchestrator: retry: cannot switch subagent ' + childId + ' to ' +
              candidate.provider + '/' + candidate.model + ': model unavailable')
            continue
          }
          // Remember the route we left so a later failure never loops back to it.
          if (replaced) pushTried(record, replaced)
          record.activeRoute = { ...candidate }
          record.fallbackCount += 1
          record.fastFailures = 0
          record.sameModelRetries = 0
          record.attemptStartedAt = at
          record.lastRetryReason = 'fallback:' + candidate.provider + '/' + candidate.model
          record.lastRetriedAt = at
          emitDiagnostic(childId, record, settings)
          try {
            await deliverPrompt(record.parentId, childId, fallbackPromptText(childId, candidate, record.fallbackCount))
            return 'fallback'
          } catch (error) {
            records.delete(childId)
            warn('orchestrator: retry: cannot wake subagent ' + childId + ' after fallback: ' + messageOf(error))
            await wake(record.parentId, retryFailedNotice(childId, messageOf(error)), childId)
            return 'retry-failed'
          }
        }
      }

      // Not recovered automatically: report precisely and hand control to the main agent.
      const remaining = candidates.filter((candidate) =>
        !record.triedRoutes.some((tried) => routeKey(tried) === routeKey(candidate)))
      const attempts = record.fastFailures > 0 ? record.fastFailures : 1
      const noticeOptions = {
        ...(classified.code ? { failureCode: classified.code } : {}),
        ...(Number.isFinite(classified.status) ? { failureStatus: classified.status } : {}),
        fallbackCount: record.fallbackCount,
        reason: reasonOf(classified),
        fallbackCandidates: remaining.map((candidate) => ({ ...candidate })),
      }
      emitDiagnostic(childId, record, settings)
      records.delete(childId)
      await wake(record.parentId, unavailableNotice(childId, attempts, windowMs, noticeOptions), childId)
      return 'unavailable'
    },
  }
}

/**
 * Suppress the main agent's false wake-up after a successful automatic recovery.
 *
 * Register the pending settlement outcome synchronously while handling subagent/end;
 * the parent's agent/pre-step then awaits only that enqueue result (never the child's
 * whole task) and drops exactly the failed subagent-settled notice for a retry/fallback.
 * Any other outcome, including a rejected promise, keeps the original notice intact.
 *
 * @param {{ now?: () => number, ttlMs?: number }} [options]
 * @returns {{ register: Function, filterPreStep: Function, clear: Function, size: number }}
 */
export function createWakeupSuppressor({ now = () => Date.now(), ttlMs = 30_000 } = {}) {
  const pending = new Map()
  const lifetime = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : 30_000

  const isId = (value) => typeof value === 'string' && value !== ''

  function purgeExpired(at) {
    for (const [parentId, children] of pending) {
      for (const [childId, entry] of children) {
        if (at - entry.registeredAt >= lifetime) children.delete(childId)
      }
      if (children.size === 0) pending.delete(parentId)
    }
  }

  function countPending() {
    let total = 0
    for (const children of pending.values()) total += children.size
    return total
  }

  return {
    /**
     * Synchronously remember the promise that will resolve to the settle() outcome.
     * @returns {boolean} Whether a pending entry was registered.
     */
    register(parentId, childId, outcomePromise) {
      if (!isId(parentId) || !isId(childId)) return false
      purgeExpired(now())
      let children = pending.get(parentId)
      if (!children) {
        children = new Map()
        pending.set(parentId, children)
      }
      children.set(childId, { outcomePromise: Promise.resolve(outcomePromise), registeredAt: now() })
      return true
    },

    /**
     * Await pending recovery outcomes referenced by this parent's failed subagent
     * notices, dropping only notices whose outcome was retry/fallback.
     * @param {string} parentId
     * @param {unknown[]} messages
     */
    async filterPreStep(parentId, messages) {
      purgeExpired(now())
      const children = pending.get(parentId)
      const unchanged = { suppressTurn: false, messages, suppressedChildIds: [] }
      if (!children || children.size === 0 || !Array.isArray(messages)) return unchanged

      const referenced = new Map()
      for (const message of messages) {
        const source = message?.source
        if (source?.kind !== 'subagent-settled' || source?.stopReason !== 'error') continue
        const childId = source.senderSessionId ?? source.childId
        const entry = isId(childId) ? children.get(childId) : undefined
        if (entry !== undefined && !referenced.has(childId)) referenced.set(childId, entry)
      }
      if (referenced.size === 0) return unchanged

      const outcomes = new Map()
      await Promise.all([...referenced].map(async ([childId, entry]) => {
        let outcome
        try {
          outcome = await entry.outcomePromise
        } catch {
          outcome = undefined
        }
        outcomes.set(childId, outcome)
      }))
      // Consume only the entries we awaited; a concurrent filterPreStep may already have
      // consumed the same entry after sharing the same outcome.
      for (const [childId, entry] of referenced) {
        if (children.get(childId) === entry) children.delete(childId)
      }
      if (children.size === 0 && pending.get(parentId) === children) pending.delete(parentId)

      const remaining = []
      const suppressedChildIds = []
      for (const message of messages) {
        const source = message?.source
        const childId = source?.kind === 'subagent-settled' && source?.stopReason === 'error'
          ? (source.senderSessionId ?? source.childId) : undefined
        const outcome = isId(childId) ? outcomes.get(childId) : undefined
        if (outcome === 'retry' || outcome === 'fallback') {
          if (!suppressedChildIds.includes(childId)) suppressedChildIds.push(childId)
          continue
        }
        remaining.push(message)
      }
      if (suppressedChildIds.length === 0) return { suppressTurn: false, messages: remaining, suppressedChildIds }
      const onlyRuntimeContext = remaining.length === 0 ||
        remaining.every((message) => message?.source?.kind === 'runtime-context')
      return { suppressTurn: onlyRuntimeContext, messages: remaining, suppressedChildIds }
    },

    /** Drop pending entries for one parent (or all parents when omitted). */
    clear(parentId) {
      if (parentId === undefined) pending.clear()
      else pending.delete(parentId)
    },

    get size() {
      purgeExpired(now())
      return countPending()
    },
  }
}
