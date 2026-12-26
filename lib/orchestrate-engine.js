import { DELIVERY, LIMITS, ORCHESTRATE_TOOL, ORCHESTRATION_KIND } from './api.js'
import {
  READ_ONLY_NOTICE, parseTeamTaskId, prepareDispatchWrite, worktreePromptNote,
} from './delegate.js'
import { teamTaskPromptNote } from './rules.js'
import { assertObjectSchema, isJsonValue, validateJsonSchemaValue } from './schema.js'
import { annotateDispatchError } from './dispatch-diagnostics.js'
import {
  buildSpawnActivation, normalizeReasoningEffort, readAgentPresetOverride,
  readRouteOverride, resolveEffectiveAgentPreset, validateRouteWithLlm,
} from './worker.js'
import {
  assertStartHandle, resolveStageAgentPreset, stageSettlementOutcome,
} from './orchestrate-stage-helpers.js'
import { WriteScopeError, writeScopeNotice } from './write-scope-tool.js'
import { isEnglish, pickLocale, resolveLocale } from './locale.js'
/**
 * Declarative fan-out / pipeline orchestration. Dependency-free: `defineTool` and
 * the subagent service are passed in, so scheduling and result shaping are unit
 * testable without the DSH runtime.
 *
 * One worker call per item and stage; stages of one item are strictly sequential,
 * different items are independent (no global stage barrier). Each worker uses its
 * stage's explicit route, the batch override, or the official default route, in
 * that order. Every worker uses `delivery: 'caller'`; a stage schema travels in
 * the prompt as strict-JSON text instructions and is validated locally.
 *
 * A writable batch declares one top-level `writeScope`. In Git isolation each item
 * owns a checkout and lease across all its stages. Shared mode preserves the
 * atomic batch lease; a conflict starts no workers.
 */


/**
 * Upper bound on settled host-call receipts kept per orchestrate tool instance so repeated
 * delivery of one host call cannot dispatch the batch twice. Only settled entries are
 * released (oldest first); calls that are still in flight keep sharing their execution.
 * This ledger is in-process memory only: it does not survive a reload/restart and does
 * not deduplicate calls whose host id is absent, different or already evicted.
 */
export const ORCHESTRATE_CALL_DEDUPE_LIMIT = 256

export function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function fail(message) {
  throw new Error(`orchestrate: ${message}`)
}

function failLocalized(locale, zh, en) {
  fail(pickLocale(locale, zh, en))
}

export function within(value, bounds) {
  return value >= bounds.min && value <= bounds.max
}

export const ARGUMENT_KEYS = Object.freeze([
  'cwd',
  'items',
  'stages',
  'maxConcurrency',
  'provider',
  'model',
  'reasoning_effort',
  'agent_preset',
  'team_task_id',
  'writeScope',
  'readOnly',
  'isolation',
  'background',
])
export const STAGE_KEYS = Object.freeze(['name', 'prompt', 'schema', 'reuse', 'provider', 'model', 'reasoning_effort', 'agent_preset'])

/**
 * Reject fields the tool does not implement. Silently ignoring a typo would run
 * workers with a different configuration than the caller believes.
 */
export function rejectUnknownKeys(value, allowed, at, locale) {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue
    failLocalized(
      locale,
      `${at} 包含未知字段 "${key}"（允许字段：${allowed.join(', ')}）`,
      `${at} has unknown field "${key}" (allowed: ${allowed.join(', ')})`,
    )
  }
}

/**
 * Validate and normalise `execute` arguments. Everything that can fail globally
 * (shape, unknown fields, limits, stage schema and route) fails here, before any worker starts.
 */
export function parseOrchestrateArgs(args, locale) {
  const loc = resolveLocale(locale)
  if (!isPlainObject(args)) failLocalized(loc, '参数必须是对象', 'arguments must be an object')
  rejectUnknownKeys(args, ARGUMENT_KEYS, 'arguments', loc)
  const teamTaskId = parseTeamTaskId(args.team_task_id, ORCHESTRATE_TOOL, loc)
  const agentPreset = readAgentPresetOverride(args, ORCHESTRATE_TOOL, loc)

  if (!Array.isArray(args.items)) failLocalized(loc, '"items" 必须是 JSON 数组', '"items" must be a JSON array')
  if (!within(args.items.length, LIMITS.items)) {
    failLocalized(
      loc,
      `"items" 必须包含 ${LIMITS.items.min}..${LIMITS.items.max} 个条目（当前为 ${args.items.length} 个）`,
      `"items" must contain ${LIMITS.items.min}..${LIMITS.items.max} entries (got ${args.items.length})`,
    )
  }
  args.items.forEach((item, index) => {
    if (!isJsonValue(item)) {
      failLocalized(loc, `第 ${index + 1} 个条目（索引 ${index}）不是无损 JSON 值`, `item ${index + 1} is not a lossless JSON value`)
    }
  })

  if (!Array.isArray(args.stages)) failLocalized(loc, '"stages" 必须是数组', '"stages" must be an array')
  if (!within(args.stages.length, LIMITS.stages)) {
    failLocalized(
      loc,
      `"stages" 必须包含 ${LIMITS.stages.min}..${LIMITS.stages.max} 个阶段（当前为 ${args.stages.length} 个）`,
      `"stages" must contain ${LIMITS.stages.min}..${LIMITS.stages.max} stages (got ${args.stages.length})`,
    )
  }
  const stages = args.stages.map((stage, index) => {
    const at = `stage ${index + 1}`
    if (!isPlainObject(stage)) failLocalized(loc, `${at} 必须是对象`, `${at} must be an object`)
    rejectUnknownKeys(stage, STAGE_KEYS, at, loc)
    if (stage.reuse !== undefined && typeof stage.reuse !== 'boolean') {
      failLocalized(loc, `${at}.reuse 必须是布尔值`, `${at}.reuse must be boolean`)
    }
    if (typeof stage.name !== 'string' || stage.name.trim() === '') {
      failLocalized(loc, `${at} 需要提供非空 "name"`, `${at} requires a non-empty "name"`)
    }
    if (typeof stage.prompt !== 'string' || stage.prompt.trim() === '') {
      failLocalized(loc, `${at} 需要提供非空 "prompt"`, `${at} requires a non-empty "prompt"`)
    }
    if (stage.schema !== undefined) {
      try {
        assertObjectSchema(stage.schema, `${at}.schema`, loc)
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error))
      }
    }
    const effortOnly = !stage.provider && !stage.model && typeof stage.reasoning_effort === 'string'
      ? normalizeReasoningEffort(stage.reasoning_effort) : undefined
    const route = effortOnly ? undefined : readRouteOverride(stage, `${ORCHESTRATE_TOOL}.stages[${index}]`, loc)
    const stageAgentPreset = readAgentPresetOverride(stage, `${ORCHESTRATE_TOOL}.stages[${index}]`, loc)
    return {
      name: stage.name,
      prompt: stage.prompt,
      ...(stage.reuse === undefined ? {} : { reuse: stage.reuse }),
      ...(effortOnly && { effortOnly }),
      ...(stage.schema === undefined ? {} : { schema: stage.schema }),
      ...(route === undefined ? {} : { route }),
      ...(stageAgentPreset === undefined ? {} : { agentPreset: stageAgentPreset }),
    }
  })

  if (args.maxConcurrency !== undefined) {
    if (!Number.isInteger(args.maxConcurrency) || !within(args.maxConcurrency, LIMITS.maxConcurrency)) {
      failLocalized(
        loc,
        `"maxConcurrency" 必须是 ${LIMITS.maxConcurrency.min}..${LIMITS.maxConcurrency.max} 范围内的整数（当前为 ${JSON.stringify(args.maxConcurrency)}）`,
        `"maxConcurrency" must be an integer in ${LIMITS.maxConcurrency.min}..${LIMITS.maxConcurrency.max} (got ${JSON.stringify(args.maxConcurrency)})`,
      )
    }
  }
  if (args.background !== undefined && typeof args.background !== 'boolean') {
    failLocalized(loc, '"background" 必须是布尔值', '"background" must be a boolean')
  }

  let cwd
  if (args.cwd !== undefined) {
    if (typeof args.cwd !== 'string') failLocalized(loc, '"cwd" 必须是字符串', '"cwd" must be a string')
    cwd = args.cwd.trim()
    if (cwd === '') failLocalized(loc, '提供 "cwd" 时必须是非空字符串', '"cwd" must be a non-empty string when provided')
  }

  // The dispatch layer validates write arguments before this parser runs.
  const { writeScope, readOnly } = args

  return {
    cwd,
    items: args.items,
    stages,
    maxConcurrency: args.maxConcurrency ?? LIMITS.maxConcurrency.default,
    writeScope,
    readOnly: readOnly === true,
    ...(agentPreset === undefined ? {} : { agentPreset }),
    ...(teamTaskId === undefined ? {} : { teamTaskId }),
  }
}

/**
 * A worker-visible prompt: stage instruction, original item and previous output.
 *
 * Every stage receives the batch's normalized scope or the explicit read-only constraint.
 * Schema stages also receive the full JSON Schema and a strict JSON-only text instruction,
 * whether the worker is started fresh or continued.
 */
export function buildStagePrompt({
  stage,
  stageIndex,
  stageCount,
  item,
  itemIndex,
  itemCount,
  previous,
  writeScope,
  readOnly,
  worktree,
  teamTaskId,
  continuation = false,
  locale,
}) {
  const loc = resolveLocale(locale)
  const en = isEnglish(loc)
  const lines = [
    stage.prompt.trim(),
    '',
    pickLocale(loc, '你在批处理任务中负责其中一个阶段，看不到父会话，所需信息都在下面。', 'You are responsible for one stage of a batch pipeline. You cannot see the parent session; everything you need is below.'),
    '',
    pickLocale(loc, `阶段 "${stage.name}"（${stageIndex + 1}/${stageCount}），条目 ${itemIndex + 1}/${itemCount}。`, `Stage "${stage.name}" (${stageIndex + 1}/${stageCount}), item ${itemIndex + 1}/${itemCount}.`),
    '',
    en ? 'Original item (JSON):' : '原始条目 (JSON):',
    JSON.stringify(item),
    '',
  ]
  if (previous === undefined) {
    lines.push(pickLocale(loc, '这是第一个阶段，请直接产出该条目在本阶段的结果。', 'This is the first stage. Produce this item\'s result for this stage directly.'))
  } else {
    lines.push(en ? `Previous stage "${previous.stageName}" output (JSON):` : `上一阶段 "${previous.stageName}" 输出 (JSON):`)
    lines.push(JSON.stringify(previous.output))
    lines.push('')
    lines.push(pickLocale(loc, '在此基础上继续，产出该条目在本阶段的结果。', 'Build on that output and produce this item\'s result for this stage.'))
  }
  if (stage.schema !== undefined) {
    lines.push('')
    lines.push(en
      ? `Output only a strict JSON object conforming to this JSON Schema for this stage: ${JSON.stringify(stage.schema)}`
      : `本阶段只输出符合以下 JSON Schema 的严格 JSON 对象：${JSON.stringify(stage.schema)}`)
    lines.push(pickLocale(loc, '不要解释、不要 Markdown、不要代码块，只返回一个完整且可解析的 JSON 对象。', 'Do not include explanations, Markdown, or code fences; return one complete, parseable JSON object only.'))
  }
  // Unlike a single delegation, a batch has no per-worker description carrying the
  // declaration, so the constraint always travels with the prompt.
  lines.push('')
  if (readOnly) {
    lines.push(pickLocale(
      loc,
      READ_ONLY_NOTICE,
      'This task is read-only: do not write files. It holds no write lease; the host does not provide per-subagent physical read-only isolation.',
    ))
  } else {
    const scopeNotice = writeScopeNotice(writeScope)
    lines.push(pickLocale(
      loc,
      scopeNotice,
      `Write scope of this batch (shared by the whole batch; allowed write paths): ${writeScope.join(', ')}. ` +
        'The write scope is a declaration, not a grant: it neither widens your tool permissions nor blocks writes outside it. ' +
        'Keep all changes within the listed paths and do not modify files outside the declaration.',
    ))
  }
  if (worktree) {
    lines.push('', pickLocale(
      loc,
      worktreePromptNote(worktree),
      `You are working in an isolated Worktree (branch ${worktree.branch}); modify only the declared scope and do not merge into the main branch yourself.\nThe main agent will review, merge, or discard the delivery with worktree_manage.`,
    ))
  }
  if (teamTaskId !== undefined) lines.push('', teamTaskPromptNote(teamTaskId, loc))
  return lines.join('\n')
}

/** Text parts of a worker's content output, concatenated in order. */
export function collectText(output) {
  if (typeof output === 'string') return output
  if (!Array.isArray(output)) return ''
  let text = ''
  for (const part of output) {
    if (part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      text += part.text
    }
  }
  return text
}

/**
 * Turn one settled worker result into the stage output.
 *
 * Only `result.stopReason === 'completed'` is accepted; any other stop reason
 * (error, aborted, max-tokens, refusal, ...) fails the stage even if the text
 * parses. Non-schema stages return the concatenated text as-is. Schema stages
 * parse the concatenated text as one strict JSON document and validate it
 * locally against `stage.schema`; any residual `result.structured` field is
 * ignored. The worker's text itself is never echoed, only schema violations.
 */
export function readStageOutput(stage, result, locale) {
  const loc = resolveLocale(locale)
  if (result === null || typeof result !== 'object') {
    throw new Error(pickLocale(loc, 'worker 未返回结果', 'worker returned no result'))
  }
  if (result.stopReason !== 'completed') {
    throw new Error(pickLocale(
      loc,
      `worker 在完成本阶段前以 "${String(result.stopReason)}" 原因停止`,
      `worker stopped with reason "${String(result.stopReason)}" before finishing the stage`,
    ))
  }
  const text = collectText(result.output)
  const schema = stage.schema

  if (schema === undefined) return text

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(pickLocale(
      loc,
      '本阶段 schema 要求严格 JSON 对象，但 worker 返回的文本不是严格 JSON（或没有文本）',
      'stage schema requires a strict JSON object, but the worker returned text that is not strictly JSON (or no text)',
    ))
  }
  const violations = validateJsonSchemaValue(schema, parsed, 'value', loc)
  if (violations.length > 0) {
    throw new Error(pickLocale(
      loc,
      `文本结果不符合本阶段 schema：${violations.join('; ')}`,
      `text result does not match the stage schema: ${violations.join('; ')}`,
    ))
  }
  return parsed
}

export function abortReason(signal, locale) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  if (reason !== undefined) return new Error(String(reason))
  const error = new Error(pickLocale(locale, 'orchestrate 已取消', 'orchestrate was aborted'))
  error.name = 'AbortError'
  return error
}

export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Race a started worker's result with abort without replacing either settlement path.
 * The abort listener is registered first as a one-shot listener; both result paths
 * remove it before resolving or rejecting. Callers check `signal.aborted` themselves
 * before and after this wait, so an already-aborted signal is not rechecked here.
 *
 * @param {PromiseLike<unknown>} resultPromise
 * @param {AbortSignal} signal
 * @returns {Promise<unknown>}
 */
function raceStageResult(resultPromise, signal, locale) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal, locale))
    signal.addEventListener('abort', onAbort, { once: true })
    resultPromise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Bounded worker slots. A slot is held from just before `startActivation` until
 * the worker's result has been read and the child disposed, so the cap bounds
 * live workers rather than just calls in flight.
 */
export function createLimiter(limit) {
  let active = 0
  const waiters = []
  return {
    get active() {
      return active
    },
    acquire(signal) {
      signal?.throwIfAborted()
      if (active < limit) {
        active += 1
        return Promise.resolve()
      }
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject, signal, onAbort: undefined }
        waiter.onAbort = () => {
          const at = waiters.indexOf(waiter)
          if (at !== -1) waiters.splice(at, 1)
          reject(abortReason(signal))
        }
        signal?.addEventListener('abort', waiter.onAbort, { once: true })
        waiters.push(waiter)
      })
    },
    release() {
      const waiter = waiters.shift()
      if (waiter === undefined) {
        active -= 1
        return
      }
      // The slot moves to the next waiter; `active` stays the same.
      waiter.signal?.removeEventListener('abort', waiter.onAbort)
      waiter.resolve()
    },
  }
}

/** Resolve routes once for both host validation and stage execution. */
export function planStageRoutes(stages, parent, initial, reuse, locale) {
  let current
  return stages.map((stage, index) => {
    const fresh = index === 0 || !reuse || stage.reuse === false
    current = stage.route ?? (fresh ? initial() : current)
    if (!stage.effortOnly) return current
    const base = current ?? parent.model?.current?.()
    if (!base?.provider || !base.model) {
      throw new Error(pickLocale(
        locale,
        '调整推理强度需要当前模型或显式路由。',
        'Adjusting reasoning effort requires a current model or an explicit route.',
      ))
    }
    current = { provider: base.provider, model: base.model, reasoningEffort: stage.effortOnly }
    return current
  })
}

export async function validateStageRoutes(routes, llm, signal, locale) {
  if (!llm || !routes.some(Boolean)) return
  const loc = resolveLocale(locale)
  const service = typeof llm === 'function' ? llm() : llm
  const seen = new Set()
  for (const route of routes) {
    if (!route) continue
    const key = JSON.stringify([route.provider, route.model, route.reasoningEffort])
    if (seen.has(key)) continue
    seen.add(key)
    const check = await validateRouteWithLlm(service, route, signal)
    if (check.ok) continue
    throw new WriteScopeError(check.code,
      pickLocale(
        loc,
        `orchestrate 路由校验失败（${route.provider}/${route.model}）：${check.message}`,
        `orchestrate route validation failed (${route.provider}/${route.model}): ${check.message}`,
      ),
      { tool: ORCHESTRATE_TOOL, route })
  }
}

/**
 * Run the plan. Returns the unified result, or throws for a global failure
 * (abort, oversized result, an internal error outside per-item isolation).
 *
 * A writable batch's normalized `writeScope` is already leased by the caller and
 * reaches the worker prompts, not the result payload.
 *
 * `onStageResult` is awaited for every real handle (one with a `childId`) that succeeds,
 * fails, or is interrupted after starting, before the next stage is scheduled. Supplying it
 * hands full-payload storage to the caller (the historical serialized-size guard is skipped);
 * without it low-level calls keep that guard. `background` runs await late starts and their
 * cleanup on cancellation; foreground cancellation keeps the caller's deferred cleanup.
 *
 * `onPartialResult` (optional) receives the best available { kind, agentsStarted, results, errors }
 * snapshot after a global failure, including completed items and already-recorded errors, so the
 * caller can persist partial progress without changing the thrown error.
 */
export async function runOrchestration({
  plan,
  parent,
  batchRoute,
  defaultRoute,
  batchAgentPreset = plan?.agentPreset,
  defaultAgentPreset,
  maxDepth,
  subagents,
  signal,
  writeScope,
  itemIsolation,
  stageTracking,
  sharedBatch,
  sharedStarts,
  background = false,
  batchResultId,
  onStageResult,
  onPartialResult,
  itemSlots = false,
  locale,
  stageRuns = stageTracking?.stageRuns,
  stageRoutes = planStageRoutes(plan.stages, parent, () => batchRoute ?? defaultRoute, stageRuns, locale),
}) {
  const loc = resolveLocale(locale)
  const { cwd, items, stages, maxConcurrency, readOnly, teamTaskId } = plan
  const resolvedBatchAgentPreset = resolveEffectiveAgentPreset({
    override: batchAgentPreset,
    defaultPreset: defaultAgentPreset,
  })
  const limiter = createLimiter(maxConcurrency)
  const results = new Array(items.length).fill(null)
  const errors = []
  const active = new Set()
  const disposals = new Map()
  const settlements = new WeakMap()
  let agentsStarted = 0

  // A handle disposed before its result is read would otherwise leave a rejected
  // result promise unhandled; consume it best effort.
  const observeResult = (handle) => {
    const result = handle.result
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
      result.then(undefined, () => {})
    }
  }

  const dispose = (handle) => {
    if (handle === null || typeof handle !== 'object' || typeof handle.dispose !== 'function') {
      return Promise.resolve()
    }
    const known = disposals.get(handle)
    if (known !== undefined) return known
    // Disposal is best effort: a worker that already finished needs no cleanup,
    // and an abort must not be blocked by a failing teardown.
    const pending = Promise.resolve()
      .then(() => {
        observeResult(handle)
        return handle.dispose()
      })
      .catch(() => {})
    disposals.set(handle, pending)
    return pending
  }

  // Context for trusted host-denial diagnostics: the worker's effective cwd and the
  // batch's declared targets, never arbitrary worker text. Non-qualifying errors are
  // returned by annotateDispatchError unchanged.
  const diagnosticContext = (workspace) => {
    const paths = []
    const addPath = (value) => {
      if (typeof value === 'string' && value.trim() !== '' && !paths.includes(value)) paths.push(value)
    }
    const addPaths = (list) => {
      if (!Array.isArray(list)) return
      for (const entry of list) addPath(typeof entry === 'string' ? entry : entry?.path)
    }
    addPaths(workspace?.write?.lease?.scope)
    addPaths(workspace?.write?.entries)
    addPaths(workspace?.write?.writeScope)
    if (workspace === undefined) {
      addPaths(writeScope)
      addPaths(plan?.writeScope)
    }
    return { cwd: workspace?.worktree?.execCwd ?? workspace?.write?.cwd ?? cwd, paths }
  }

  const annotateError = (error, workspace) => annotateDispatchError(error, diagnosticContext(workspace))

  const settleStageOnce = async (batch, handle, outcome, workspace) => {
    await dispose(handle)
    const childId = typeof handle?.childId === 'string' && handle.childId.length > 0 ? handle.childId : undefined
    const agentName = typeof handle?.agentName === 'string' && handle.agentName !== '' ? handle.agentName : undefined
    const raw = outcome.rawResult !== null && typeof outcome.rawResult === 'object' ? outcome.rawResult : undefined
    let ok = outcome.ok === true
    let error = outcome.error
    let saveError
    if (childId !== undefined && typeof onStageResult === 'function') {
      if (ok) {
        try {
          await onStageResult({
            itemIndex: outcome.itemIndex, stageIndex: outcome.stageIndex, childId,
            ...(agentName === undefined ? {} : { agentName }),
            output: outcome.output,
          })
        } catch (caught) {
          ok = false
          saveError = caught
          error = caught
        }
      } else {
        error = annotateError(error, workspace)
        try {
          await onStageResult({
            itemIndex: outcome.itemIndex, stageIndex: outcome.stageIndex, childId,
            ...(agentName === undefined ? {} : { agentName }),
            error: messageOf(error),
          })
        } catch (caught) {
          saveError = caught
        }
      }
    }
    if (batch && handle?.childId) {
      let stopReason
      if (ok) stopReason = typeof raw?.stopReason === 'string' && raw.stopReason !== '' ? raw.stopReason : 'completed'
      else if (signal.aborted) stopReason = 'aborted'
      else if (typeof raw?.stopReason === 'string' && raw.stopReason !== '' && raw.stopReason !== 'completed') stopReason = raw.stopReason
      else stopReason = 'error'
      const message = ok ? undefined : (error === undefined ? undefined : messageOf(annotateError(error, workspace)))
      await stageTracking.stageEnded(batch, handle, {
        ok,
        stopReason,
        ...(message === undefined ? {} : { error: message }),
      })
    }
    if (saveError !== undefined) throw saveError
  }

  // A started handle is disposed, recorded and ended at most once, even when abort races
  // delivery through both the pending-start chain and runStage's finally.
  const settleStage = (batch, handle, outcome, workspace) => {
    if (handle === null || (typeof handle !== 'object' && typeof handle !== 'function')) {
      return settleStageOnce(batch, handle, outcome, workspace)
    }
    const known = settlements.get(handle)
    if (known !== undefined) return known
    const pending = settleStageOnce(batch, handle, outcome, workspace)
    settlements.set(handle, pending)
    return pending
  }

  const onAbort = () => {
    for (const handle of active) void dispose(handle)
  }
  if (signal.aborted) throw abortReason(signal, loc)
  signal.addEventListener('abort', onAbort, { once: true })

  const identities = new Map()
  const runStage = async ({ stage, stageIndex, prompt, itemIndex, workspace, prior }) => {
    let acquired = false
    let started
    const batch = workspace?.batch ?? sharedBatch
    let result
    let failed = false
    let failure
    let stageOutput
    try {
      if (!itemIsolation && !itemSlots) {
        await limiter.acquire(signal)
        acquired = true
      }
      if (signal.aborted) throw abortReason(signal, loc)
      const stageAgentPreset = resolveStageAgentPreset(stage, prior, resolvedBatchAgentPreset, loc)
      const route = stageRoutes[stageIndex]
      const spec = buildSpawnActivation({
        cwd: workspace?.worktree.execCwd ?? cwd,
        prompt,
        label: `orchestrate ${stage.name} (item ${itemIndex + 1}/${items.length}, stage ${stageIndex + 1}/${stages.length})`,
        parent,
        route,
        maxDepth,
        signal,
        ...(stageAgentPreset === undefined ? {} : { agentPreset: stageAgentPreset }),
        delivery: DELIVERY.orchestrate,
      })
      // Race the start itself against abort: a hanging startActivation must not
      // delay cancellation. A handle that only resolves after the abort is
      // disposed on arrival and is never dispatched.
      const startAttempt = async () => {
        if (signal.aborted) throw abortReason(signal, loc)
        stageTracking?.assertActive()
        if (batch) batch.inFlightStarts += 1
        try {
          const selection = stage.route || stage.effortOnly ? route : undefined
          const handle = prior ? stageRuns.resume(prior, spec, selection) : await subagents.startActivation(spec)
          if (batch && handle?.childId) {
            try {
              // The activation keeps the caller's cwd spelling (omitted cwd inherits in the host),
              // while the persisted stage and timeline must use the absolute directory that
              // prepareDispatchWrite resolved for this batch lease.
              await stageTracking.stageStarted(batch, handle, {
                itemIndex, stageIndex, label: spec.label, background, batchResultId,
                cwd: batch.write.cwd, agentName: handle.agentName,
                activeRoute: prior ? prior.route : route,
              })
            } catch (error) {
              await dispose(handle)
              throw error
            }
          }
          if (prior) handle.start(subagents)
          return handle
        } finally {
          if (batch) batch.inFlightStarts -= 1
        }
      }
      const startPromise = Promise.resolve().then(startAttempt)
      const settledStart = startPromise.then(
        (handle) => ({ handle }),
        (error) => ({ error }),
      )
      let acceptStart
      let rejectStart
      const receipt = new Promise((resolve, reject) => {
        acceptStart = resolve
        rejectStart = reject
      })
      const cancelStart = () => rejectStart(abortReason(signal, loc))
      signal.addEventListener('abort', cancelStart, { once: true })
      if (signal.aborted) cancelStart()
      // Keep both item and shared leases until late receipts are disposed and recorded.
      const onStartOutcome = async (outcome) => {
        const { handle } = outcome
        signal.removeEventListener('abort', cancelStart)
        try {
          if (workspace && handle && typeof handle === 'object') {
            workspace.started ||= (typeof handle.childId === 'string' && handle.childId.length > 0) ||
              typeof handle.result?.then === 'function'
            if (workspace.started) itemIsolation.bind(workspace, handle)
          }
          if (signal.aborted) {
            await settleStage(batch, handle, { ok: false, error: abortReason(signal, loc), itemIndex, stageIndex }, workspace)
          } else if (Object.hasOwn(outcome, 'error')) rejectStart(outcome.error)
          else acceptStart(handle)
        } catch (error) {
          rejectStart(error)
          if (!signal.aborted) await settleStage(batch, handle, { ok: false, error, itemIndex, stageIndex }, workspace)
          else throw error
        }
      }
      const pending = settledStart.then(onStartOutcome)
      const pendingStarts = workspace?.pendingStarts ?? sharedStarts
      pendingStarts?.add(pending)
      void pending.finally(() => pendingStarts?.delete(pending)).catch(() => {})
      started = await receipt
      assertStartHandle(started, loc)
      if (signal.aborted) throw abortReason(signal, loc)
      // Count only handles that are valid and not already aborted, so a late
      // start never appears in agentsStarted.
      if (!prior) agentsStarted += 1
      active.add(started)
      // Race the worker against the abort signal: cancellation must not wait for a
      // worker that ignores its own signal, and the handle is disposed in `finally`.
      result = await raceStageResult(started.result, signal, loc)
      if (signal.aborted) throw abortReason(signal, loc)
      stageOutput = readStageOutput(stage, result, loc)
      if (stageRuns && started.childId) {
        const runs = prior?.runs ?? new Set()
        // Activation receipts can omit runId; the start event owns that identity.
        const runId = started.runId ?? batch?.children.get(started.childId)?.record.runId
        if (runId) runs.add(runId)
        identities.set(itemIndex, {
          childId: started.childId, agentName: started.agentName ?? started.name, runs, route, preset: stageAgentPreset, subagents,
        })
      }
      return stageOutput
    } catch (error) {
      failed = true
      failure = error
      throw error
    } finally {
      try {
        if (started !== undefined) {
          active.delete(started)
          await settleStage(batch, started, stageSettlementOutcome({
            failed, failure, output: stageOutput, rawResult: result, itemIndex, stageIndex,
          }), workspace)
        }
      } finally {
        if (acquired) limiter.release()
      }
    }
  }

  const runItem = async (item, index) => {
    let acquired = false
    let workspace
    let previous
    let output
    let stageIndex = 0
    try {
      if (itemIsolation || itemSlots) {
        await limiter.acquire(signal)
        acquired = true
        signal.throwIfAborted()
      }
      if (itemIsolation) {
        workspace = await itemIsolation.prepare(index)
        if (workspace.batch) await stageTracking.beforeLaunch(workspace.write)
      }
      for (; stageIndex < stages.length; stageIndex += 1) {
        if (signal.aborted) throw abortReason(signal)
        const stage = stages[stageIndex]
        const prior = stage.reuse === false ? undefined : identities.get(index)
        const prompt = buildStagePrompt({
          continuation: Boolean(prior),
          stage,
          stageIndex,
          stageCount: stages.length,
          item,
          itemIndex: index,
          itemCount: items.length,
          previous,
          writeScope: workspace?.write.writeScope ?? writeScope,
          readOnly,
          worktree: workspace?.worktree,
          teamTaskId,
          locale: loc,
        })
        output = await runStage({ stage, stageIndex, prompt, itemIndex: index, workspace, prior })
        previous = { stageName: stage.name, output }
      }
      return { index, output, stopReason: 'completed' }
    } catch (error) {
      if (signal.aborted) throw abortReason(signal, loc)
      errors.push({ index, stage: stages[stageIndex].name, stageIndex, message: messageOf(annotateError(error, workspace)) })
      return null
    } finally {
      try {
        if (workspace) {
          const finish = () => itemIsolation.finish(workspace, index)
          const pending = [...workspace.pendingStarts]
          if (pending.length && signal.aborted) {
            if (background) {
              await Promise.allSettled(pending)
              await finish()
            } else {
              itemIsolation.defer(Promise.all(pending), finish)
            }
          } else {
            await Promise.all(pending)
            await finish()
          }
        }
      } finally {
        if (acquired) limiter.release()
      }
    }
  }

  let failure
  try {
    try {
      const settled = await Promise.allSettled(
        items.map(async (item, index) => {
          results[index] = await runItem(item, index)
        }),
      )
      if (signal.aborted) throw abortReason(signal, loc)
      const rejected = settled.find((entry) => entry.status === 'rejected')
      if (rejected !== undefined) throw rejected.reason
    } catch (error) {
      failure = error
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    if (background) {
      // A background Job must not settle before late activation receipts were disposed,
      // recorded and ended. Foreground keeps the caller's deferred cleanup.
      const pending = [...(sharedStarts ?? [])]
      if (pending.length > 0) {
        await Promise.allSettled(pending)
        for (const entry of pending) sharedStarts.delete(entry)
      }
    }
    await Promise.all([...disposals.values()])
  }

  errors.sort((a, b) => a.index - b.index || a.stageIndex - b.stageIndex)
  const mappedErrors = errors.map(({ index, stage, message }) => ({ index, stage, message }))
  if (failure !== undefined) {
    try {
      onPartialResult?.({ kind: ORCHESTRATION_KIND, agentsStarted, results: [...results], errors: mappedErrors })
    } catch {
      // Observing partial progress must never replace the original failure.
    }
    throw failure
  }
  const payload = { kind: ORCHESTRATION_KIND, agentsStarted, results, errors: mappedErrors }
  if (typeof onStageResult !== 'function') {
    const serialized = JSON.stringify(payload)
    if (serialized.length > LIMITS.serializedResultChars) {
      fail(pickLocale(
        loc,
        `序列化结果长度为 ${serialized.length} 个字符，超过 ${LIMITS.serializedResultChars} 字符上限；请减少条目、阶段或输出体量`,
        `serialized result is ${serialized.length} characters, above the ${LIMITS.serializedResultChars} character limit; reduce items, stages or output size`,
      ))
    }
  }
  return payload
}
