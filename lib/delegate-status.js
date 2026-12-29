import { renderDeliverySummary } from './delivery-summary.js'
import { isReuseArchived, isRetired } from './reuse-policy.js'
import { liveToolGuidanceFor, toolGuidanceFor } from './rules.js'
import { disabledToolMessage } from './api.js'
import { localizedSchema, localizedToolParameters, pickLocale, resolveLocale, runWithLocale } from './locale.js'
import { ACTION_HANDLERS, rejectBatchOnlyParams } from './delegate-status-actions.js'
import { DEFAULT_REASONING_EXCERPT_TOKENS, formatStreamDuration, formatStreamSummary } from './stream-activity.js'

export const DEFAULT_DELEGATE_STATUS_TOOL_NAME = 'delegate_status'

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 64
// Elide absurd retry ages (uninitialized epoch values) instead of printing years-long spans.
const RETRY_AGE_LIMIT_MS = 7 * 24 * 60 * 60 * 1000

function retryAgeText(lastRetriedAt, nowMs) {
  if (!Number.isFinite(lastRetriedAt) || !Number.isFinite(nowMs)) return ''
  const age = nowMs - lastRetriedAt
  if (age < 0 || age > RETRY_AGE_LIMIT_MS) return ''
  return formatStreamDuration(age)
}

function renderResultPage({ batchId, owner, opened, page, locale }) {
  const loc = resolveLocale(locale)
  const en = pickLocale(loc, false, true)
  const persistent = opened?.persistent === true
  const domainName = opened?.domainName ?? null
  const storage = persistent ? 'persistent' : 'memory'
  const nextOffset = page.nextOffset
  const next = nextOffset === null
    ? (en ? 'nextOffset: null (end of results)' : 'nextOffset: null（已读到末尾）')
    : (en
      ? 'nextOffset: ' + nextOffset + ' (more content available; call action: "result" again with the same batchId and this nextOffset as offset)'
      : 'nextOffset: ' + nextOffset + '（还有未读内容，请带同一 batchId 并以上一页的 nextOffset 作为 offset 继续调用 action: "result"）')
  const mode = persistent
    ? (en ? 'Persistent storage (domainName: ' + domainName + ')' : '持久化存储（domainName: ' + domainName + '）')
    : (en ? 'Memory mode (persistent storage disabled; not retained across service restarts)' : '内存模式（未启用持久化存储，服务重启后不保留）')
  const header = en
    ? `Batch results ${batchId} · view ${page.view} · ${mode} · page offset ${page.offset} / limit ${page.limit} / totalChars ${page.totalChars}`
    : `批量成果 ${batchId} · 视图 ${page.view} · ${mode} · 本页 offset ${page.offset} / limit ${page.limit} / totalChars ${page.totalChars}`
  const hint = en
    ? `Each page is a raw JSON fragment (text); concatenate pages in order before JSON.parse. ${next}`
    : `本页为原始 JSON 片段（text），逐页拼接后再 JSON.parse；${next}`
  const lines = [header, hint]
  if (nextOffset === null) {
    lines.push(en
      ? 'Finished reading this view. Failed items or partial results do not mean the whole batch should be redone: decide from saved results first, and only reuse or re-dispatch confirmed missing work that passes the gates.'
      : '已读完该视图。失败项或部分结果不代表需要整体重做：先据已保存成果判断，仅确认缺失且符合门禁时才复用或重派，勿重做已保存工作。')
  }
  const sepStart = en ? '--- Raw JSON fragment ---' : '--- 原始 JSON 片段 ---'
  const sepEnd = en ? '--- End of fragment ---' : '--- 片段结束 ---'
  lines.push(sepStart, page.text, sepEnd, next)
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    details: {
      action: 'result', owner, batchId, text: page.text, meta: page.meta, view: page.view,
      storage, persistent, domainName, offset: page.offset, limit: page.limit,
      nextOffset, totalChars: page.totalChars, complete: nextOffset === null,
    },
  }
}

function formatRoute(route, locale) {
  if (route === null || typeof route !== 'object') return ''
  const provider = typeof route.provider === 'string' ? route.provider.trim() : ''
  const model = typeof route.model === 'string' ? route.model.trim() : ''
  if (!provider || !model) return ''
  const effort = typeof route.reasoningEffort === 'string' && route.reasoningEffort.trim() !== ''
    ? pickLocale(locale, `（推理强度 ${route.reasoningEffort.trim()}）`, ` (reasoning effort ${route.reasoningEffort.trim()})`)
    : ''
  return `${provider}/${model}${effort}`
}

function diagnosticSuffix(item, locale, nowMs, reasoningExcerptTokens = DEFAULT_REASONING_EXCERPT_TOKENS) {
  const route = formatRoute(item.activeRoute, locale)
  const retryCount = Number.isFinite(item.retryCount) && item.retryCount > 0 ? item.retryCount : 0
  const fallbackCount = Number.isFinite(item.fallbackCount) && item.fallbackCount > 0 ? item.fallbackCount : 0
  const failureCode = typeof item.lastFailureCode === 'string' && item.lastFailureCode !== '' ? item.lastFailureCode : ''
  const retired = Number.isFinite(item.retiredAt) && item.retiredAt >= 0
  const streamActivity = item.streamActivity
  const hasStream = item.dispatchState === 'running' && streamActivity !== null && typeof streamActivity === 'object'
  if (!route && retryCount === 0 && fallbackCount === 0 && !failureCode && !retired && !hasStream) return ''
  const en = pickLocale(locale, false, true)
  const parts = []
  if (route) parts.push(en ? `Current model ${route}` : `当前模型 ${route}`)
  if (retryCount > 0) {
    const max = Number.isSafeInteger(item.maxRetries) && item.maxRetries >= 0 ? `/${item.maxRetries}` : ''
    const age = retryAgeText(item.lastRetriedAt, nowMs)
    const when = age === '' ? '' : (en ? ` (${age} ago)` : `（${age} 前）`)
    parts.push(en ? `same-model auto-retries ${retryCount}${max}${when}` : `同模型自动重试 ${retryCount}${max} 次${when}`)
  }
  if (fallbackCount > 0) parts.push(en ? `auto-fallbacks ${fallbackCount}` : `自动回退 ${fallbackCount} 次`)
  if (failureCode || Number.isFinite(item.lastFailureStatus)) {
    const failure = [failureCode, Number.isFinite(item.lastFailureStatus) ? `HTTP ${item.lastFailureStatus}` : '']
      .filter(Boolean).join(' / ')
    parts.push(en ? `last failure ${failure}` : `最近失败 ${failure}`)
  }
  if (retryCount > 0 && typeof item.lastRetryReason === 'string' && item.lastRetryReason !== '') {
    parts.push(en ? `last retry reason ${item.lastRetryReason}` : `最近重试原因 ${item.lastRetryReason}`)
  }
  if (retired) parts.push(en ? 'retired and no longer reused' : '已退役，不再复用')
  if (hasStream) {
    const summary = formatStreamSummary(streamActivity, {
      now: nowMs,
      lastRetriedAt: item.lastRetriedAt,
      locale,
      reasoningExcerptTokens,
    })
    if (summary !== '') parts.push(en ? `stream: ${summary}` : `流态：${summary}`)
  }
  return en ? `  Diagnostics: ${parts.join('; ')}.` : ` 诊断：${parts.join('；')}。`
}

function renderStatus({ total, counts, items, locale, now, reasoningExcerptTokens = DEFAULT_REASONING_EXCERPT_TOKENS }) {
  const loc = resolveLocale(locale)
  const en = pickLocale(loc, false, true)
  const nowMs = Number.isFinite(now) ? now : Date.now()
  const lines = en
    ? [
        `Delegate status: ${total} total, showing ${items.length}.`,
        `Running ${counts.running}, ended ${counts.ended}, worktree pending review ${counts.worktreePendingReview}.`,
      ]
    : [
        `委派状态：共 ${total} 条，本次显示 ${items.length} 条。`,
        `运行中 ${counts.running}，已结束 ${counts.ended}，工作树待评审 ${counts.worktreePendingReview}。`,
      ]
  if (items.length === 0) lines.push(en ? 'No delegate records match the current query.' : '当前会话没有符合条件的委派记录。')
  for (const item of items) {
    const { childId, agentName, label, dispatchState, leaseState, worktree, pendingNextTurn } = item
    const address = agentName ? pickLocale(loc, `（${agentName}）`, ` (${agentName})`) : ''
    const delivery = worktree ? ` [wt:${worktree.id} ${worktree.state}]` : ''
    const name = label ?? (en ? 'unnamed task' : '未命名任务')
    const pendingHint = pendingNextTurn ? (en ? ' Next-turn settings pending application.' : ' 下一轮配置待应用。') : ''
    const row = en
      ? `[${childId}]${address} ${name}: execution ${dispatchState}, lease ${leaseState}.${pendingHint}${diagnosticSuffix(item, loc, nowMs, reasoningExcerptTokens)}`
      : `【${childId}】${address}${name}：执行 ${dispatchState}，租约 ${leaseState}。${pendingHint}${diagnosticSuffix(item, loc, nowMs, reasoningExcerptTokens)}`
    lines.push(row + delivery)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function cloneRouteList(routes) {
  return routes.map((route) => route !== null && typeof route === 'object' && !Array.isArray(route)
    ? { ...route } : route)
}

/**
 * Annotate reuse state and (optionally) the bound fallback whitelist on query rows.
 * Retired wins over archived: a retired delegate never re-enters the reuse pool.
 */
function annotateItems(details, timeline, config, now, wakeActionFor, parent, fallbackWhitelistFor, streamActivityFor) {
  const timeoutMinutes = config?.childReusePolicy === 'independent' ? 0 : config?.childIdleTimeoutMinutes
  const clock = { now: now(), timeoutMinutes }
  const items = details.items.map((item) => {
    const row = details.action === 'summary' ? timeline.get?.(details.parentId, item.childId) : item
    let next = item
    if (isRetired(row) || isRetired(item)) {
      next = { ...next, reuseStatus: 'retired' }
    } else if (isReuseArchived(row, clock)) {
      const phase = item.evidence?.actionPhase ?? wakeActionFor?.(row)?.phase
      if (!phase || phase === 'done') next = { ...next, reuseStatus: 'archived' }
    }
    if (typeof fallbackWhitelistFor === 'function') {
      let candidates
      try {
        candidates = fallbackWhitelistFor.length >= 2
          ? fallbackWhitelistFor(parent, next)
          : fallbackWhitelistFor(next)
      } catch {
        candidates = undefined
      }
      if (Array.isArray(candidates) && candidates.length > 0) {
        next = { ...next, fallbackWhitelist: cloneRouteList(candidates) }
      }
    }
    if (next.dispatchState === 'running' && typeof streamActivityFor === 'function') {
      const activity = streamActivityFor(next.childId)
      if (activity !== null && typeof activity === 'object') next = { ...next, streamActivity: activity }
    }
    return next
  })
  return items.some((item, index) => item !== details.items[index]) ? { ...details, items } : details
}

function buildDelegateStatusParameters(locale) {
  const loc = resolveLocale(locale)
  const en = pickLocale(loc, false, true)
  return {
    action: {
      type: 'string',
      enum: ['query', 'summary', 'edit', 'result', 'cancel', 'source'],
      description: en
        ? 'query checks status/write leases/worktrees; summary aggregates; edit changes settings; cancel stops active Jobs and keeps results.'
        : 'query 查状态/写租约/工作树；summary 汇总；edit 改配置；cancel 停活动 Job，保留成果。',
    },
    seq: {
      type: 'integer',
      description: en ? 'Sequence for action "source" to verify the original user message; defaults to the latest.' : 'source 核对原文，默认最新。',
    },
    childId: {
      type: 'string',
      description: en
        ? 'Optional for query/summary, required for edit; alternative to batchId for result to read a delegate multi-turn full report.'
        : 'query/summary 可选，edit 必填；result 与 batchId 二选一，读子代理多轮完整报告。',
    },
    includeCompleted: {
      type: 'boolean',
      default: true,
      description: en ? 'Only for query/summary.' : '仅 query/summary。',
    },
    limit: {
      type: 'integer',
      // The host author schema supports enum, not minimum/maximum.
      enum: Array.from({ length: MAX_LIMIT }, (_, index) => index + 1),
      default: DEFAULT_LIMIT,
      description: en ? 'Only for query/summary.' : '仅 query/summary。',
    },
    writeScope: {
      type: 'array',
      items: { type: 'string' },
      description: en
        ? 'Only for edit, relative to the child cwd. Replaces next-turn scope when idle (omit or pass [] for read-only). While running, a writable child may pass it alone to expand by union without narrowing; conflicts are refused. Follow up with send_message.'
        : '仅 edit，相对其 cwd。闲置时替换下一轮范围，切只读时省略或传空数组。运行中仅可写子代理单传扩域，取并集不收窄，冲突则拒绝；send_message 补充。',
    },
    readOnly: {
      type: 'boolean',
      description: en ? 'Only for edit when idle; omitted value is kept. Not a query filter.' : '仅 edit 闲置时设置，省略沿用；不能筛选。',
    },
    isolation: {
      type: 'string',
      enum: ['auto', 'worktree', 'shared'],
      description: en
        ? 'Only for edit when idle: auto follows settings, shared returns to shared workspace, worktree reuses or creates a worktree.'
        : '仅 edit 闲置：auto 按设置，shared 回源，worktree 复用或新建。',
    },
    provider: { type: 'string', description: en ? 'Only for edit, choose model per scenario table.' : '仅 edit 按情形表选模。' },
    model: { type: 'string', description: en ? 'Only for edit, switch model.' : '仅 edit 换模。' },
    reasoning_effort: { type: 'string', description: en ? 'Only for edit; off is treated as omitted.' : '仅 edit，off 视为省略。' },
    description: { type: 'string', description: en ? 'Only for edit when idle: update task name.' : '仅 edit 闲置：更新任务名。' },
    retire: {
      type: 'boolean',
      description: en
        ? 'Only for edit; true removes from reuse pool. Running delegates are interrupted first; worktrees are not cleaned up; do not combine with other edits.'
        : '仅 edit，true 退出复用池；运行中先中断，不清理工作树，不与其他修改同传。',
    },
    batchId: {
      type: 'string',
      description: en ? 'Required for result/cancel; alternative to childId to read batch results.' : 'result/cancel 必填；与 childId 二选一，读批次成果。',
    },
    itemIndex: { type: 'integer', description: en ? 'Only for result+batchId, starting at 0.' : '仅 result+batchId，从 0 起。' },
    stageIndex: { type: 'integer', description: en ? 'Only for result+batchId.' : '仅 result+batchId。' },
    offset: { type: 'integer', description: en ? 'Only for result, starts at 0; continue with nextOffset until null.' : '仅 result，从 0 开始，nextOffset 续读至 null。' },
    pageSize: { type: 'integer', description: en ? 'Only for result, 16..16000, default 12000; pages may not be full.' : '仅 result，16..16000，默认12000，不保证填满。' },
    turn: { type: 'integer', description: en ? 'Only for result+childId, starts at 1; defaults to latest turn.' : '仅 result+childId，从 1 起，默认最近轮。' },
    reason: { type: 'string', description: en ? 'Only for cancel.' : '仅 cancel。' },
  }
}

/**
 * Localized parameter JSON Schema for `delegate_status`.
 * @param {unknown} [locale] Explicit locale tag, getter, or `{ locale }` bag.
 * @returns {Record<string, object>} Frozen parameter schema map.
 */
export const delegateStatusParameters = localizedSchema(buildDelegateStatusParameters)

/**
 * Render status guidance for the current session in the requested locale.
 * @param {{ childReusePolicy?: string, locale?: unknown }} [options] Guidance options.
 * @returns {string} Localized tool description.
 */
export function describeDelegateStatus(options = {}) {
  const opts = options ?? {}
  const { childReusePolicy } = opts
  const loc = resolveLocale(opts.locale)
  const base = pickLocale(loc,
    '仅限本根会话，按 action 选参，勿混传。完成、部分成功或中断通知后先用 result 收完已存成果，勿重做；仅确认缺失且符合门禁才补派。',
    'For this root session only; pass parameters according to action and do not mix them. After a completion, partial-success, or interruption notice, use result to collect saved results first instead of redoing work; only dispatch missing work that passes the gates.')
  const policyNote = childReusePolicy === 'independent'
    ? pickLocale(loc, '独立模式禁止编辑闲置子代理。', 'Independent mode forbids editing idle delegates.')
    : pickLocale(loc, '保存闲置子代理下一轮配置不算交接，用 send_message 续跑。', 'Saving next-turn settings on an idle delegate is not a handoff; use send_message to continue.')
  return base + policyNote
}

/**
 * 创建根会话委派工具：query/summary 只读，source 核对用户原文，edit 保存下一轮配置、主动换模型或退役。
 * 显式只读 action 可忽略无害编辑参数 writeScope / readOnly，并返回提示及 ignoredParams；
 * 受控换模型 / 退役等有副作用语义的 edit 参数在 query / summary 下直接拒绝。
 *
 * @param {object} [options] Tool dependencies and options.
 * @param {() => unknown} [options.getLocale] Optional live locale getter.
 * @returns {object} Tool definition with bilingual descriptions and localized execution.
 */
export function createDelegateStatusTool({
  compileParameters,
  timeline, editNextTurn, wakeActionFor, toolName = DEFAULT_DELEGATE_STATUS_TOOL_NAME, isRootAgent,
  resolveSessionConfig, now = Date.now,
  switchModel, retireChild, renameDelegate, fallbackWhitelistFor, beforeWriteAndModelEdit,
  batchResults, batchJobs, readChildResult, childReusePolicy,
  locale, getLocale,
  getStreamActivity,
  defineTool = (definition) => definition,
} = {}) {
  const localeSource = getLocale ?? locale
  const localeOf = (subject) => resolveLocale(typeof localeSource === 'function' ? localeSource(subject) : localeSource)
  const loc = localeOf()
  const initialAuthor = delegateStatusParameters(loc)
  const currentTime = () => {
    try {
      const value = now()
      return Number.isFinite(value) ? value : Date.now()
    } catch {
      return Date.now()
    }
  }
  const streamActivityFor = (childId) => {
    if (typeof getStreamActivity !== 'function') return undefined
    try {
      return getStreamActivity(childId)
    } catch {
      return undefined
    }
  }
  const deps = {
    timeline, editNextTurn, wakeActionFor, resolveSessionConfig, now,
    switchModel, retireChild, renameDelegate, fallbackWhitelistFor, beforeWriteAndModelEdit,
    batchResults, batchJobs, readChildResult,
  }
  const guidance = liveToolGuidanceFor(toolName, () => localeOf())

  const describeFor = (options) => {
    const liveLoc = resolveLocale(options?.locale ?? localeOf())
    let policy = options?.childReusePolicy ?? childReusePolicy
    if (policy === undefined && typeof resolveSessionConfig === 'function') {
      try { policy = resolveSessionConfig()?.childReusePolicy } catch { policy = undefined }
    }
    return describeDelegateStatus({
      ...(options && typeof options === 'object' ? options : {}),
      childReusePolicy: policy,
      locale: liveLoc,
    })
  }

  const tool = defineTool({
    name: toolName,
    ...(guidance && { guidance }),
    description: describeFor(),
    parameters: initialAuthor,
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          content: {
            type: 'array', items: {
              type: 'object', additionalProperties: false,
              properties: { type: { type: 'string', const: 'text' }, text: { type: 'string' } },
            },
          },
          details: { type: 'object', additionalProperties: true },
        },
      },
      render: (_args, value) => value.content,
    },
    isConcurrencySafe: () => false,
    async execute(rawArgs, exec) {
      const parent = exec?.agent
      const activeLoc = localeOf(parent)
      return runWithLocale(activeLoc, async () => {
      const liveConfig = safeSessionConfig(resolveSessionConfig, parent)
      if (liveConfig?.enabled === false) {
        throw new Error(disabledToolMessage(toolName, activeLoc))
      }
      const reasoningExcerptTokens = typeof resolveSessionConfig === 'function'
        ? (liveConfig?.superviseReasoningSummaryEnabled === true ? liveConfig.superviseReasoningSummaryMaxTokens : 0)
        : DEFAULT_REASONING_EXCERPT_TOKENS
      const parentId = parent?.id
      if (typeof parentId !== 'string' || parentId.trim() === '') {
        throw new Error(pickLocale(activeLoc,
          `${toolName} 无法识别调用代理的会话 ID，拒绝操作。`,
          `${toolName} cannot identify the calling agent session ID; operation refused.`))
      }
      if (isRootAgent !== undefined && (typeof isRootAgent !== 'function' || !isRootAgent(parent))) {
        throw new Error(pickLocale(activeLoc, `${toolName} 仅限根代理调用。`, `${toolName} is restricted to the root agent.`))
      }
      const args = rawArgs ?? {}
      if (Object.hasOwn(args, 'parentId')) {
        throw new Error(pickLocale(activeLoc,
          `${toolName} 不接受 parentId 参数，只能操作调用方自己的委派记录。`,
          `${toolName} does not accept the parentId parameter and can only operate on the delegation records of the caller.`))
      }
      const { action = 'query' } = args
      const handler = typeof action === 'string' && Object.hasOwn(ACTION_HANDLERS, action)
        ? ACTION_HANDLERS[action]
        : null
      if (!handler) {
        if (args.childId !== undefined && (typeof args.childId !== 'string' || args.childId.trim() === '')) {
          throw new Error(pickLocale(activeLoc, 'childId 必须是非空字符串。', 'childId must be a non-empty string.'))
        }
        rejectBatchOnlyParams(action, args, activeLoc)
        throw new Error(pickLocale(activeLoc,
          'action 必须是 query、summary 或 edit；读取批量成果用 result，取消活动 Job 用 cancel。',
          'action must be query, summary, or edit; use result to read batch results, or cancel to stop an active Job.'))
      }
      return handler({
        parent,
        parentId,
        batchOwner: parent.session?.id ?? parent.id,
        action,
        args,
        exec,
        deps,
        locale: activeLoc,
        renderResultPage,
        renderDeliverySummary,
        renderStatus: (args) => renderStatus({ ...args, now: currentTime(), reasoningExcerptTokens }),
        annotateItems: (details, timelineState, config, clock, wakeAction, caller, whitelist) =>
          annotateItems(details, timelineState, config, clock, wakeAction, caller, whitelist, streamActivityFor),
      })
      })
    },
  })
  const selectToolParameters = localizedToolParameters({
    authorSchemaFor: delegateStatusParameters,
    initialAuthor,
    initialCompiled: tool.parameters,
    compileParameters,
  })
  Object.defineProperties(tool, {
    description: { enumerable: true, configurable: true, get: () => describeFor() },
    parameters: { enumerable: true, configurable: true, get: () => selectToolParameters(localeOf()) },
    ...(guidance && { guidance: { value: guidance, enumerable: true, configurable: true, writable: true } }),
    describeFor: { value: describeFor },
    parametersFor: { value: (locOverride) => selectToolParameters(locOverride ?? localeOf()) },
    guidanceFor: { value: (locOverride) => toolGuidanceFor(toolName, resolveLocale(locOverride ?? localeOf())) },
  })
  return tool
}

/**
 * Read session policy without letting diagnostic/config readers break status errors.
 * @param {Function | undefined} reader Config reader.
 * @param {object | undefined} parent Calling agent.
 * @returns {object | undefined} Session config or undefined.
 */
function safeSessionConfig(reader, parent) {
  if (typeof reader !== 'function') return undefined
  try {
    return reader(parent)
  } catch {
    return undefined
  }
}
