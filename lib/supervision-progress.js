/**
 * Subagent supervision progress classification, log summaries, and notice rendering.
 *
 * Pure functions only: `classifyProgress` diagnoses an ordered log, `summarize`
 * folds one pass of counts plus that diagnosis, and `composeNotice` renders the
 * bounded parent-facing notice. No host access, timers, or mutable module state.
 * Log adapters and safety helpers live in `supervision-log.js`.
 */

import {
  DEFAULTS,
  LAST_TEXT_MAX,
  TOOL_TRACE_LIMIT,
  DELIVERY_GRACE_MS,
  DELIVERY_LONG_TEXT_CHARS,
  REPEAT_WINDOW,
  TEXT_LIMITS,
  NOTICE_HINT,
  noticeHintFor,
  DIAGNOSES,
  DIAGNOSES_EN,
  ERROR_WINDOW,
  ERROR_STREAK_WINDOW,
  ERROR_THRESHOLD,
  HOTSPOT_WINDOW,
  EVIDENCE_LIMIT,
  LOOKUP_TOOL,
  asNumber,
  eventName,
  eventData,
  eventSeq,
  eventTime,
  toolName,
  toolArgs,
  toolSignature,
  assistantText,
  hostRepeatReminder,
  scanHostRepeatReminders,
  clip,
  maxRepeatCount,
  toolLeaf,
  oneLine,
  writeIntent,
  commandCwd,
  scopeCheck,
  resultMarker,
  callIdentity,
  remember,
  trailingCount,
  positiveInteger,
  nonNegativeInteger,
  positiveNumber,
} from './supervision-log.js'
import { isEnglish, pickLocale, resolveLocale } from './locale.js'
import {
  DEFAULT_REASONING_EXCERPT_TOKENS,
  DEFAULT_TEXT_EXCERPT_CHARS,
  DEFAULT_TOOL_TARGET_CHARS,
  formatStreamSummary,
  isStreamFresh,
} from './stream-activity.js'

// ---------------------------------------------------------------------------
// classifyProgress
// ---------------------------------------------------------------------------

/** Whether an event sits strictly after the inspection cursor. */
function freshEvent(seq, watchFrom) {
  return watchFrom === undefined || seq === undefined || seq > watchFrom
}

/** Remember scope violations from one fresh tool call, keeping bounded evidence. */
function recordScopeViolations(state, event, tool, seq, options) {
  const args = toolArgs(event)
  const { writes, targets, changesDirectory, workdir } = writeIntent(tool, args)
  const targetCwd = commandCwd(workdir, options.cwd)
  const bad = options.readOnly === true && writes ? (targets.length ? targets : [undefined])
    : changesDirectory ? [] : targets.filter((target) => options.checkScope(target, targetCwd))
  for (const target of bad) {
    state.scopeViolations += 1
    const evidence = { seq, tool, target: target === undefined ? undefined : oneLine(target) }
    remember(state.violations, evidence, EVIDENCE_LIMIT)
  }
}

/** Observe one tool call; returns false when it has no tool name and is ignored. */
function observeToolCall(state, event, seq, order, options) {
  const tool = toolName(event)
  if (!tool) return false
  const call = { seq, tool, order, event }
  remember(state.calls, call, REPEAT_WINDOW)
  const id = callIdentity(eventData(event))
  if (id !== undefined) state.inFlight.set(id, call)
  state.lastCall = call
  const checksScope = options.readOnly === true || options.writeScope !== undefined
  if (freshEvent(seq, options.watchFrom) && checksScope) {
    recordScopeViolations(state, event, tool, seq, options)
  }
  return true
}

/** Match a tool result to its in-flight call and retain bounded error evidence. */
function observeToolResult(state, event, seq) {
  const data = eventData(event)
  const id = callIdentity(data)
  const call = id === undefined ? state.lastCall : state.inFlight.get(id)
  const tool = toolName(event) ?? call?.tool
  if (id !== undefined) state.inFlight.delete(id)
  remember(state.results, { seq, tool, event }, ERROR_STREAK_WINDOW)
  return true
}

/** Track changed assistant text; empty or repeated text does not count as progress. */
function observeAssistantText(state, event, order) {
  const text = assistantText(event, true).replace(/\s+/g, ' ')
  if (text === '' || text === state.lastText) return false
  state.lastText = text
  state.lastTextOrder = order
  return true
}

/** Plain text carried by a streaming delta or chunk event. */
function assistantStreamText(event) {
  const data = eventData(event)
  if (typeof data.chunk === 'string') return data.chunk.trim()
  if (data.chunk !== null && typeof data.chunk === 'object') {
    return assistantText({ data: { message: data.chunk } }, true)
  }
  return assistantText(event, true)
}

/** Streaming output is fresh progress without replacing committed message text semantics. */
function observeAssistantStream(state, event, order) {
  const text = assistantStreamText(event).replace(/\s+/g, ' ')
  if (text === '' || text === state.lastText) return false
  state.lastText = text
  state.lastTextOrder = order
  return true
}

/** Record the event timestamp and whether it is fresh enough to count as progress. */
function markEventProgress(state, event, seq, watchFrom) {
  const time = eventTime(event)
  if (time !== undefined) state.lastProgressAt = Math.max(state.lastProgressAt ?? time, time)
  if (freshEvent(seq, watchFrom)) state.progressed = true
}

/** One ordered pass over the log collecting calls, results, scope violations, and activity. */
function collectProgressEvidence(events, options) {
  const state = {
    calls: [],
    results: [],
    violations: [],
    inFlight: new Map(),
    lastCall: undefined,
    lastText: '',
    lastTextOrder: -1,
    lastProgressAt: asNumber(options.startedAt),
    progressed: false,
    scopeViolations: 0,
    order: 0,
  }
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object') continue
    const seq = eventSeq(event)
    if (options.runSince !== undefined && seq !== undefined && seq <= options.runSince) continue
    const order = ++state.order
    const type = eventName(event)
    let observed = true
    switch (type) {
      case 'tool/call':
        observed = observeToolCall(state, event, seq, order, options)
        break
      case 'tool/result':
      case 'tool/error':
        observeToolResult(state, event, seq)
        break
      case 'assistant/message':
        observed = observeAssistantText(state, event, order)
        break
      case 'assistant/delta':
      case 'assistant/chunk':
        observed = observeAssistantStream(state, event, order)
        break
      case 'step/start':
      case 'step/end':
      case 'turn/start':
      case 'assistant/attempt':
      case 'llm/retry':
      case 'llm/retry-started':
        break
      default:
        continue
    }
    if (observed) markEventProgress(state, event, seq, options.watchFrom)
  }
  return state
}

/** Build the diagnosis constructor shared by every priority branch. */
function createDiagnostic(metrics, locale) {
  const table = isEnglish(locale) ? DIAGNOSES_EN : DIAGNOSES
  return (status, reason, evidence = []) => {
    const [severity, label] = table[status]
    return { status, severity, label, reason, evidence, metrics }
  }
}

/** Evidence newer than the confirmed correction boundary stays actionable. */
function isUncorrected({ seq }, correctedThrough) {
  return correctedThrough === undefined || !Number.isSafeInteger(seq) || seq < 0 || seq > correctedThrough
}

/** Scope violations outrank every other diagnosis. */
function diagnoseScopeDrift(state, readOnly, correctedThrough, diagnostic, locale) {
  const { violations, scopeViolations } = state
  if (!(scopeViolations > 0 && violations.some((item) => isUncorrected(item, correctedThrough)))) return undefined
  const { tool, target } = violations.at(-1)
  if (isEnglish(locale)) {
    const detail = target ? ` (target: ${target})` : ''
    const reason = readOnly === true ? `Read-only subagent called ${oneLine(tool, 48)}${detail}`
      : `${oneLine(tool, 48)} wrote outside the declared writeScope${detail}`
    return diagnostic('scope_drift', reason, violations)
  }
  const detail = target ? `（目标：${target}）` : ''
  const reason = readOnly === true ? `只读子代理调用了 ${oneLine(tool, 48)}${detail}`
    : `${oneLine(tool, 48)} 的写入目标不在声明作用域内${detail}`
  return diagnostic('scope_drift', reason, violations)
}

/** A still-unrecovered tail with enough failures is an error loop. */
function diagnoseErrorLoop(state, outcomes, errorStreak, correctedThrough, diagnostic, locale) {
  const lastResult = outcomes.at(-1)
  if (lastResult?.marker === undefined) return undefined
  const recentOutcomes = outcomes.slice(-ERROR_WINDOW)
  const failures = recentOutcomes.filter(({ marker }) => marker !== undefined)
  if (failures.length < ERROR_THRESHOLD) return undefined
  if (!failures.some((item) => isUncorrected(item, correctedThrough))) return undefined
  if (isEnglish(locale)) {
    const description = errorStreak >= ERROR_THRESHOLD
      ? `${errorStreak} consecutive tool failures`
      : `${failures.length} of the last ${recentOutcomes.length} tool results failed, and the latest has not recovered`
    const tool = lastResult.tool ? `${oneLine(lastResult.tool, 48)}: ` : ''
    return diagnostic('error_loop', `${description} (${tool}${lastResult.marker})`, failures)
  }
  const description = errorStreak >= ERROR_THRESHOLD ? `最近连续 ${errorStreak} 次工具结果失败`
    : `最近 ${recentOutcomes.length} 次工具结果中 ${failures.length} 次失败，最新一次仍未恢复`
  const tool = lastResult.tool ? `${oneLine(lastResult.tool, 48)}：` : ''
  return diagnostic('error_loop', `${description}（${tool}${lastResult.marker}）`, failures)
}

/** A host repeat-tool reminder outranks the local streak heuristics. */
function diagnoseHostRepeat(hostRepeat, diagnostic, locale) {
  if (!(hostRepeat.count > 0)) return undefined
  if (isEnglish(locale)) {
    const summary = hostRepeat.lastSummary ?? 'no summary provided'
    return diagnostic('tool_loop', `Host repeat-tool reminder triggered (${oneLine(summary, 120)})`, hostRepeat.evidence)
  }
  const summary = hostRepeat.lastSummary ?? '未提供摘要'
  return diagnostic('tool_loop', `宿主重复工具调用提醒已触发（${oneLine(summary, 120)}）`, hostRepeat.evidence)
}

/** Project retained calls to the compact evidence shape used by tool-loop notices. */
function callEvidence({ seq, tool }) {
  return { seq, tool }
}

/** A consecutive identical call signature is a local tool loop. */
function diagnoseRepeatStreak(state, repeatStreak, threshold, correctedThrough, diagnostic, locale) {
  if (!(repeatStreak >= threshold)) return undefined
  const repeatedCalls = state.calls.slice(-repeatStreak)
  if (!repeatedCalls.some((item) => isUncorrected(item, correctedThrough))) return undefined
  const tool = oneLine(state.lastCall.tool, 48)
  const reason = isEnglish(locale)
    ? `Detected ${repeatStreak} consecutive identical tool calls; possibly looping (${tool})`
    : `检测到同一工具调用连续重复 ${repeatStreak} 次，可能原地打转（${tool}）`
  return diagnostic('tool_loop', reason,
    state.calls.slice(-Math.min(repeatStreak, EVIDENCE_LIMIT)).map(callEvidence))
}

/** Repeated read-only lookups with no new text in between are a hotspot loop. */
function diagnoseHotspot(state, threshold, correctedThrough, diagnostic, locale) {
  const size = Math.max(HOTSPOT_WINDOW, 2 * threshold)
  const hotspot = state.calls.slice(-size)
  if (hotspot.length < size || hotspot[0].order <= state.lastTextOrder) return undefined
  if (!hotspot.every(({ tool }) => LOOKUP_TOOL.test(toolLeaf(tool)))) return undefined
  const counts = new Map()
  for (const { signature } of hotspot) counts.set(signature, (counts.get(signature) ?? 0) + 1)
  const countsAreRepeated = [...counts.values()].every((count) => count >= threshold)
  const hasFreshEvidence = hotspot.some((item) => isUncorrected(item, correctedThrough))
  if (counts.size > 2 || !hasFreshEvidence || !countsAreRepeated) return undefined
  const reason = isEnglish(locale)
    ? `Last ${hotspot.length} tool calls repeatedly queried ${counts.size} identical parameter set(s) with no new assistant text`
    : `最近 ${hotspot.length} 次工具调用反复查询 ${counts.size} 组相同参数，期间无新文本推进`
  return diagnostic('tool_loop', reason,
    hotspot.slice(-EVIDENCE_LIMIT).map(callEvidence))
}

/** Quiet for a full patience window, with an extra window for an in-flight tool. */
function diagnoseStalled(state, context, diagnostic, locale) {
  const elapsed = asNumber(context.elapsedMs)
  const at = asNumber(context.now)
  const lastProgressAt = state.lastProgressAt
  const idleFor = at !== undefined && lastProgressAt !== undefined ? Math.max(0, at - lastProgressAt) : undefined
  const patience = positiveNumber(context.stalledAfterMs, DEFAULTS.intervalSeconds * 1000) * (state.inFlight.size > 0 ? 2 : 1)
  const quietLongEnough = !state.progressed &&
    (elapsed === undefined ? context.prevSummary !== undefined : elapsed >= patience)
  if (!(quietLongEnough || (idleFor !== undefined && idleFor >= patience))) return undefined
  const duration = idleFor ?? elapsed
  if (isEnglish(locale)) {
    const span = duration === undefined ? 'Since the last inspection' : `For the past ${formatDuration(duration)}`
    return diagnostic('stalled', `${span}, no new tool calls, effective steps, or text progress were observed`,
      [{ lastProgressAt, idleMs: duration, inFlightTools: state.inFlight.size }])
  }
  const span = duration === undefined ? '自上次巡检以来' : `近 ${formatDuration(duration)} 内`
  return diagnostic('stalled', `${span}未观察到新增工具调用、有效步骤或文本推进`,
    [{ lastProgressAt, idleMs: duration, inFlightTools: state.inFlight.size }])
}

/**
 * Classify an ordered, parsed runtime log without I/O, clocks or report tags.
 * `prevSummary` is the preceding scan's summary (or just its `lastSeq`); `elapsedMs`
 * is the time since that scan, or since the worker began on its first inspection.
 * Optional `now`/`startedAt` let the first scan use timestamps rather than guessing
 * wall time. `runSinceSeq` excludes activity before a cold resume.
 *
 * Priority is fixed: scope drift, error loop, host repeat reminder, local repeat
 * streak, lookup hotspot, stalled, advancing. The returned object keeps the
 * `{ status, severity, label, reason, evidence, metrics }` shape and key order.
 *
 * @param {unknown[]} events Ordered runtime log events.
 * @param {object} [context] Inspection context; every field is optional.
 * @param {unknown} [context.writeScope] Declared write scope for drift checks.
 * @param {boolean} [context.readOnly] Whether any write is a violation.
 * @param {string} [context.cwd] Working directory used to resolve targets.
 * @param {{ lastSeq?: number }} [context.prevSummary] Previous scan summary.
 * @param {number} [context.elapsedMs] Milliseconds since the previous inspection.
 * @param {number} [context.now] Current wall-clock milliseconds.
 * @param {number} [context.startedAt] Worker start wall-clock milliseconds.
 * @param {number} [context.sinceSeq] Baseline sequence for the current run.
 * @param {number} [context.runSinceSeq] Cold-resume activity boundary.
 * @param {number} [context.repeatThreshold] Consecutive calls needed for a loop.
 * @param {number} [context.stalledAfterMs] Quiet window before a stall diagnosis.
 * @param {number} [context.correctedThrough] Last sequence already corrected.
 * @param {object} [context.streamActivity] Live `agent/assistant-stream` snapshot for the child.
 * @returns {{ status: string, severity: string, label: string, reason: string, evidence: unknown[], metrics: { errorStreak: number, repeatStreak: number, scopeViolations: number, toolCallsInWindow: number } }} Stable diagnosis object.
 */
export function classifyProgress(events, context = {}) {
  const {
    writeScope, readOnly, cwd, prevSummary, elapsedMs, now, startedAt,
    sinceSeq, runSinceSeq, repeatThreshold, stalledAfterMs, correctedThrough, locale, streamActivity,
  } = context ?? {}
  const loc = resolveLocale(locale)
  const runSince = asNumber(runSinceSeq)
  const since = asNumber(prevSummary?.lastSeq ?? sinceSeq) ?? runSince
  const watchFrom = since !== undefined && runSince !== undefined ? Math.max(since, runSince) : since
  const checkScope = scopeCheck(writeScope, cwd)
  // Host reminders older than this inspection's cursor (or already corrected)
  // are history, not fresh loop evidence.
  const hostFloors = [watchFrom, asNumber(correctedThrough)].filter((value) => value !== undefined)
  const hostRepeat = scanHostRepeatReminders(events, hostFloors.length > 0 ? Math.max(...hostFloors) : undefined)
  const state = collectProgressEvidence(events, {
    writeScope, readOnly, cwd, checkScope, runSince, watchFrom, startedAt,
  })
  applyStreamActivity(state, { streamActivity, now, elapsedMs, stalledAfterMs })
  for (const call of state.calls) call.signature = toolSignature(call.event, call.tool)
  const outcomes = state.results.map(({ seq, tool, event }) => ({ seq, tool, marker: resultMarker(event, tool) }))
  const lastSignature = state.calls.at(-1)?.signature
  const errorStreak = trailingCount(outcomes, ({ marker }) => marker !== undefined)
  const repeatStreak = trailingCount(state.calls, ({ signature }) => signature === lastSignature)
  const metrics = {
    errorStreak, repeatStreak, scopeViolations: state.scopeViolations, toolCallsInWindow: state.calls.length,
  }
  const diagnostic = createDiagnostic(metrics, loc)
  const threshold = positiveInteger(repeatThreshold, DEFAULTS.repeatThreshold)
  return diagnoseScopeDrift(state, readOnly, correctedThrough, diagnostic, loc)
    ?? diagnoseErrorLoop(state, outcomes, errorStreak, correctedThrough, diagnostic, loc)
    ?? diagnoseHostRepeat(hostRepeat, diagnostic, loc)
    ?? diagnoseRepeatStreak(state, repeatStreak, threshold, correctedThrough, diagnostic, loc)
    ?? diagnoseHotspot(state, threshold, correctedThrough, diagnostic, loc)
    ?? diagnoseStalled(state, { prevSummary, elapsedMs, now, stalledAfterMs }, diagnostic, loc)
    ?? diagnostic('advancing', pickLocale(loc, '未发现明显异常推进模式', 'No abnormal progress pattern detected'))
}

/** Fold live stream activity into the same progress baseline used by log events. */
function applyStreamActivity(state, { streamActivity, now, elapsedMs, stalledAfterMs }) {
  const at = asNumber(now)
  const elapsed = asNumber(elapsedMs)
  const streamAt = asNumber(streamActivity?.lastChunkAt)
    ?? (streamActivity?.active === true ? asNumber(streamActivity?.startedAt) : undefined)
  if (streamAt === undefined) return
  state.lastProgressAt = Math.max(state.lastProgressAt ?? streamAt, streamAt)
  const cycleStart = at !== undefined && elapsed !== undefined ? at - elapsed : undefined
  const freshInCycle = cycleStart !== undefined ? streamAt > cycleStart : streamActivity?.active === true
  if (freshInCycle) state.progressed = true
  const patience = positiveNumber(stalledAfterMs, DEFAULTS.intervalSeconds * 1000)
  const stale = at !== undefined && cycleStart !== undefined &&
    at - streamAt >= patience && streamAt <= cycleStart
  if (stale && state.lastProgressAt <= streamAt) state.progressed = false
}

// ---------------------------------------------------------------------------
// summarize
// ---------------------------------------------------------------------------

/** Fresh mutable accumulator for one summary pass over the log. */
function createSummaryState() {
  return {
    turns: 0,
    steps: 0,
    toolCalls: 0,
    newEvents: 0,
    lastSeq: 0,
    lastActivityAt: undefined,
    lastTool: undefined,
    lastToolAt: undefined,
    lastText: '',
    hostRepeatReminders: 0,
    lastHostRepeatSummary: undefined,
    recentCalls: [],
  }
}

/** Fold one tool call into totals, latest-tool metadata, and the repeat window. */
function observeSummaryToolCall(state, event, seq, time, since) {
  if (seq !== undefined && seq > since) state.toolCalls += 1
  const tool = toolName(event)
  if (tool === undefined) return
  state.lastTool = tool
  state.lastToolAt = time
  remember(state.recentCalls, { event, tool }, REPEAT_WINDOW)
}

/** Keep the newest non-empty assistant text, clipped for notices. */
function observeSummaryAssistant(state, event) {
  const text = assistantText(event)
  if (text !== '') state.lastText = clip(text, LAST_TEXT_MAX)
}

/** Count fresh host repeat-tool reminders and retain the latest non-empty summary. */
function observeSummaryUser(state, event, seq, since) {
  const reminder = hostRepeatReminder(event)
  if (reminder === undefined || seq === undefined || seq <= since) return
  state.hostRepeatReminders += 1
  if (reminder.summary !== '') state.lastHostRepeatSummary = reminder.summary
}

/** Update cursors and timestamps, then fold the event-specific counters. */
function observeSummaryEvent(state, event, since) {
  const name = eventName(event)
  const seq = eventSeq(event)
  const time = eventTime(event)
  if (seq !== undefined) {
    if (seq > state.lastSeq) state.lastSeq = seq
    if (seq > since) state.newEvents += 1
  }
  if (time !== undefined && (state.lastActivityAt === undefined || time > state.lastActivityAt)) {
    state.lastActivityAt = time
  }
  switch (name) {
    case 'turn/start':
      state.turns += 1
      break
    case 'step/start':
      state.steps += 1
      break
    case 'tool/call':
      observeSummaryToolCall(state, event, seq, time, since)
      break
    case 'assistant/message':
      observeSummaryAssistant(state, event)
      break
    case 'user/message':
      observeSummaryUser(state, event, seq, since)
      break
    default:
      break
  }
}

/** Single pass that tolerates non-object entries and absent seq/time fields. */
function collectLogSummary(events, since) {
  const state = createSummaryState()
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    observeSummaryEvent(state, event, since)
  }
  return state
}

/**
 * Summarize a child's event log.
 *
 * Total counts (`turns`, `steps`, `lastText`, `repeated`) cover the whole log;
 * `toolCalls` and `newEvents` cover only events with `seq > sinceSeq`. `repeated`
 * is computed over the latest `REPEAT_WINDOW` `tool/call` events, so a streak in
 * the distant past stops warning once the child moves on.
 *
 * Missing fields are tolerated: an absent `seq` simply cannot be new, and an
 * absent `time` leaves the corresponding timestamp undefined. `semantic` adds
 * a runtime diagnosis and accepts the optional `classifyProgress` context.
 * `hostRepeatReminders` counts DSH's own `repeat-tool-reminder` user messages
 * after `sinceSeq`; `lastHostRepeatSummary` carries the newest `source.summary`
 * (or the message's first text line when no summary was stamped).
 *
 * @param {unknown[]} events Ordered runtime log events.
 * @param {object} [options] Summary window and timestamps.
 * @param {number} [options.sinceSeq=0] Events at or below this sequence are not new.
 * @param {number} [options.now] Current wall-clock milliseconds; defaults to Date.now().
 * @param {number} [options.startedAt] Worker start wall-clock milliseconds.
 * @param {unknown} [options.writeScope] Forwarded write scope for semantic diagnosis.
 * @param {boolean} [options.readOnly] Forwarded read-only flag for semantic diagnosis.
 * @param {string} [options.cwd] Forwarded working directory for scope checks.
 * @param {number} [options.runSinceSeq] Forwarded cold-resume activity boundary.
 * @param {number} [options.repeatThreshold] Forwarded repeat threshold.
 * @param {number} [options.stalledAfterMs] Forwarded quiet window for stall detection.
 * @param {number} [options.correctedThrough] Forwarded correction boundary.
 * @param {object} [options.prevSummary] Forwarded previous scan summary.
 * @param {number} [options.elapsedMs] Explicit elapsed override for stall detection.
 * @param {object} [options.streamActivity] Live stream snapshot forwarded to classification and returned when given.
 * @returns {{ turns: number, steps: number, runMs: number, toolCalls: number, lastTool: string | undefined, lastToolAt: number | undefined, repeated: number, hostRepeatReminders: number, lastHostRepeatSummary: string | undefined, lastText: string, lastSeq: number, lastActivityAt: number | undefined, newEvents: number, semantic: object, recentTools: string[] }} Stable summary with the original key order and trailing `recentTools` trace.
 */
export function summarize(events, { sinceSeq = 0, now, startedAt, ...context } = {}) {
  const list = Array.isArray(events) ? events : []
  const since = asNumber(sinceSeq) ?? 0
  const at = asNumber(now) ?? Date.now()
  const started = asNumber(startedAt)
  const state = collectLogSummary(list, since)
  const repeated = maxRepeatCount(state.recentCalls.map(({ event, tool }) => toolSignature(event, tool)))
  const recentTools = state.recentCalls.slice(-TOOL_TRACE_LIMIT)
    .map(({ event, tool }) => formatToolTraceItem(tool, toolArgs(event)))
    .filter((item) => item !== '')
  return {
    turns: state.turns,
    steps: state.steps,
    runMs: started === undefined ? 0 : Math.max(0, at - started),
    toolCalls: state.toolCalls,
    lastTool: state.lastTool,
    lastToolAt: state.lastToolAt,
    repeated,
    hostRepeatReminders: state.hostRepeatReminders,
    lastHostRepeatSummary: state.lastHostRepeatSummary,
    lastText: state.lastText,
    lastSeq: state.lastSeq,
    lastActivityAt: state.lastActivityAt,
    newEvents: state.newEvents,
    semantic: classifyProgress(list, {
      ...context,
      sinceSeq: since,
      now,
      startedAt: started,
      elapsedMs: context.elapsedMs ?? (started === undefined ? undefined : Math.max(0, at - started)),
    }),
    recentTools,
    ...(context.streamActivity !== undefined && { streamActivity: context.streamActivity }),
  }
}

// ---------------------------------------------------------------------------
// Tool trace and delivery grace window
// ---------------------------------------------------------------------------

const TRACE_PATH_KEYS = ['path', 'file_path', 'filePath', 'target']
const TRACE_FALLBACK_KEYS = ['path', 'file_path', 'filePath', 'pattern', 'query', 'command', 'description', 'agent', 'to', 'url', 'target']

function firstStringField(source, keys) {
  for (const key of keys) {
    const value = source?.[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

function commandHead(command) {
  if (typeof command !== 'string') return ''
  const line = command.split(/\r?\n/).find((row) => row.trim() !== '') ?? ''
  const segment = line.split(/\s*(?:&&|\|\||[;|])\s*/)[0]?.trim() ?? ''
  return oneLine(segment || line, 36)
}

/**
 * Distill one tool call into a short `tool target` trace item.
 * Prefers file paths, `pattern`/`query`, command heads, and `run_code` descriptions.
 *
 * @param {unknown} tool Tool name.
 * @param {unknown} args Tool arguments object.
 * @returns {string} Single-line trace item capped at 48 characters (`''` when tool name is missing).
 */
export function formatToolTraceItem(tool, args) {
  const leaf = toolLeaf(tool)
  if (leaf === '') return ''
  const source = args !== null && typeof args === 'object' ? args : {}
  let detail = ''
  if (/^(?:bash|sh|shell|terminal|exec_command|run_command|powershell|rtree_bash)$/.test(leaf)) {
    detail = commandHead(source.command ?? source.cmd) || oneLine(source.description, 36)
  } else if (leaf === 'run_code' || leaf === 'cua_run_code') {
    const firstCodeLine = String(source.code ?? '').split(/\r?\n/).find((row) => row.trim() !== '') ?? ''
    detail = oneLine(source.description, 36) || oneLine(firstCodeLine.trim(), 36)
  } else if (leaf === 'grep' || leaf === 'glob' || leaf.includes('search')) {
    detail = oneLine(source.pattern ?? source.query, 36) || oneLine(firstStringField(source, TRACE_PATH_KEYS), 36)
  } else if (leaf === 'send_message') {
    detail = oneLine(firstStringField(source, ['agent', 'to']), 36)
  } else {
    detail = oneLine(firstStringField(source, TRACE_FALLBACK_KEYS), 36)
  }
  return clip(detail ? `${leaf} ${detail}` : leaf, 48)
}

/**
 * Evaluate the delivery grace window from an ordered child log.
 * Active when non-empty `assistant/delta` or `assistant/chunk` events fall inside
 * `graceMs`, or when a recent assistant message is at least
 * `DELIVERY_LONG_TEXT_CHARS` long and no tool call remains in flight.
 *
 * @param {unknown[]} events Ordered child session log events.
 * @param {object} [options] Evaluation clock and window.
 * @param {number} [options.now] Current wall-clock milliseconds.
 * @param {number} [options.graceMs] Grace window length; defaults to `DELIVERY_GRACE_MS`, `0` disables.
 * @param {object} [options.streamActivity] Live stream snapshot; only `lastTextChunkAt` extends the window.
 * @returns {{ active: boolean, until: number | undefined, deltaUntil: number | undefined, textUntil: number | undefined, lastDeltaAt: number | undefined, lastTextAt: number | undefined, lastTextLength: number, inFlightTools: number }} Grace evaluation result.
 */
export function deliveryGraceWindow(events, { now, graceMs, streamActivity } = {}) {
  const at = asNumber(now)
  const configured = graceMs === undefined ? DELIVERY_GRACE_MS : asNumber(graceMs)
  const windowMs = configured !== undefined && configured >= 0 ? configured : DELIVERY_GRACE_MS
  const inFlight = new Set()
  let lastDeltaAt
  let lastTextAt
  let lastTextLength = 0
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object') continue
    const type = eventName(event)
    if (type === 'tool/call') {
      const id = callIdentity(eventData(event))
      if (id !== undefined) inFlight.add(id)
    } else if (type === 'tool/result' || type === 'tool/error') {
      const id = callIdentity(eventData(event))
      if (id !== undefined) inFlight.delete(id)
    } else if (type === 'assistant/delta' || type === 'assistant/chunk') {
      const time = eventTime(event)
      if (time !== undefined && assistantStreamText(event).trim() !== '') lastDeltaAt = time
    } else if (type === 'assistant/message') {
      const text = assistantText(event, true)
      const time = eventTime(event)
      if (time !== undefined && text !== '') {
        lastTextAt = time
        lastTextLength = text.length
      }
    }
  }
  const streamTextAt = asNumber(streamActivity?.lastTextChunkAt)
  if (streamTextAt !== undefined && (lastDeltaAt === undefined || streamTextAt > lastDeltaAt)) lastDeltaAt = streamTextAt
  const deltaUntil = lastDeltaAt !== undefined ? lastDeltaAt + windowMs : undefined
  const textUntil = lastTextAt !== undefined && lastTextLength >= DELIVERY_LONG_TEXT_CHARS && inFlight.size === 0
    ? lastTextAt + windowMs
    : undefined
  const candidates = [deltaUntil, textUntil].filter((value) => value !== undefined)
  const until = candidates.length > 0 ? Math.max(...candidates) : undefined
  return {
    active: at !== undefined && until !== undefined && until > at && windowMs > 0,
    until,
    deltaUntil,
    textUntil,
    lastDeltaAt,
    lastTextAt,
    lastTextLength,
    inFlightTools: inFlight.size,
  }
}

// ---------------------------------------------------------------------------
// composeNotice
// ---------------------------------------------------------------------------

function formatDuration(ms) {
  const totalSeconds = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return `${hours}h${String(minutes).padStart(2, '0')}m${String(seconds).padStart(2, '0')}s`
  }
  if (minutes > 0) {
    return `${minutes}m${String(seconds).padStart(2, '0')}s`
  }
  return `${seconds}s`
}

function renderRow(row, number, textLimit, at, threshold, locale, reasoningLimit, stalledAfterMs) {
  const en = isEnglish(locale)
  const childId = typeof row.childId === 'string' && row.childId !== '' ? row.childId : (en ? '(unknown)' : '(未知)')
  const label = typeof row.label === 'string' && row.label !== '' ? row.label : (en ? 'untitled' : '未命名')

  const started = asNumber(row.startedAt)
  const runMs = started === undefined ? 0 : Math.max(0, at - started)
  const streamLine = () => {
    const summary = formatStreamSummary(row.streamActivity, {
      now: at,
      lastRetriedAt: row.lastRetriedAt,
      locale,
      reasoningExcerptTokens: reasoningLimit,
      textExcerptChars: textLimit > 0 ? Math.min(DEFAULT_TEXT_EXCERPT_CHARS, textLimit) : 0,
      toolTargetChars: DEFAULT_TOOL_TARGET_CHARS,
    })
    if (summary === '') return ''
    return en ? `   Live stream: ${summary}` : `   实时流态：${summary}`
  }
  if (row.kind === 'sibling') {
    const status = row.status ?? (en ? 'Sibling running; displayed for context only' : '同行在跑，本拍仅展示')
    const lines = en
      ? [`${number}) Subagent ${childId} (${status})`, `   Task: ${label} | Running ${formatDuration(runMs)}`]
      : [`${number}) 子代理 ${childId}（${status}）`, `   任务：${label} ｜ 已运行 ${formatDuration(runMs)}`]
    const live = streamLine()
    if (live !== '') lines.push(live)
    return lines.join('\n')
  }

  const turns = nonNegativeInteger(row.turns, 0)
  const steps = nonNegativeInteger(row.steps, 0)
  const toolCalls = nonNegativeInteger(row.toolCalls, 0)
  const repeated = nonNegativeInteger(row.repeated, 0)
  const tool = typeof row.lastTool === 'string' && row.lastTool !== '' ? row.lastTool : (en ? 'none' : '无')
  const lastText = typeof row.lastText === 'string' ? row.lastText : ''

  const lines = en
    ? [
        `${number}) Subagent ${childId} (still running, report not yet delivered)`,
        `   Task: ${label}`,
        `   Running ${formatDuration(runMs)} | Turns ${turns} | Steps ${steps}`,
        `   New tool calls since last check: ${toolCalls} | Last tool: ${tool}`,
      ]
    : [
        `${number}) 子代理 ${childId}（仍在运行，尚未交付报告）`,
        `   任务：${label}`,
        `   已运行 ${formatDuration(runMs)} ｜ 轮次 ${turns} ｜ 步骤 ${steps}`,
        `   自上次巡检新增工具调用 ${toolCalls} 次 ｜ 最近工具：${tool}`,
      ]
  const traceItems = Array.isArray(row.recentTools)
    ? row.recentTools.map((item) => oneLine(typeof item === 'string' ? item : `${item?.tool ?? ''} ${item?.detail ?? ''}`, 48)).filter(Boolean)
    : []
  if (traceItems.length > 0) {
    const trace = clip(traceItems.slice(-TOOL_TRACE_LIMIT).join(' → '), 220)
    lines.push(en ? `   Recent tool trace: ${trace}` : `   最近工具轨迹：${trace}`)
  }
  const live = streamLine()
  if (live !== '') lines.push(live)
  if (lastText !== '' && textLimit > 0) {
    const excerpt = clip(lastText, textLimit)
    lines.push(en
      ? `   Latest output: ${excerpt} [first ${textLimit} chars of latest text only, not final outcome]`
      : `   最后输出：${excerpt} [仅最新文本前${textLimit}字摘录，不代表最终成败]`)
  }
  const semantic = row.semantic
  if (semantic && semantic.status !== 'advancing') {
    lines.push(en
      ? `   Diagnosis: [${oneLine(semantic.label, 24)}] ${oneLine(semantic.reason, 200)}`
      : `   语义诊断：[${oneLine(semantic.label, 24)}] ${oneLine(semantic.reason, 200)}`)
  } else if (!semantic && repeated >= threshold) {
    // Rows from older callers still get their original warning.
    lines.push(en
      ? `   ⚠ Detected ${repeated} consecutive identical tool calls; possibly looping`
      : `   ⚠ 检测到同一工具调用连续重复 ${repeated} 次，可能原地打转`)
  }
  const streamLive = isStreamFresh(row.streamActivity, { now: at, stalledAfterMs })
  if (row.newEvents === 0 && !streamLive) {
    lines.push(en ? '   (no new activity since last check)' : '   （自上次巡检无新活动）')
  }
  return lines.join('\n')
}

/**
 * Build one parent's panoramic notice. Rows without `kind` are treated
 * as triggers. Trim excerpts first, then omit siblings before triggers.
 * The unabridged running and sibling rows remain available to the delivery adapter.
 * `index`/`max` describe the trigger budget (`max = 0` means unlimited).
 *
 * @param {Array<object>} rows Running and sibling rows for one parent.
 * @param {object} [options] Notice metadata and budget.
 * @param {number} [options.now] Current wall-clock milliseconds; defaults to Date.now().
 * @param {number} [options.index] One-based notice number for this parent.
 * @param {number} [options.max] Per-child budget; 0 means unlimited.
 * @param {number} [options.maxChars=2000] Maximum notice length in characters.
 * @param {number} [options.repeatThreshold=3] Legacy repeat warning threshold.
 * @param {number} [options.reasoningExcerptTokens=200] Independent worst-case token cap for live thinking excerpts (`0` hides them). Legacy `reasoningExcerptChars` is accepted as a fallback.
 * @param {number} [options.stalledAfterMs] Patience used to decide whether a live stream is still fresh.
 * @param {boolean} [options.collaborative=false] Whether the main agent may continue its own collaborative work instead of ending the turn with a normal declaration.
 * @returns {string} Bounded, rendered supervision notice text.
 */
export function composeNotice(rows, {
  now, index, max, maxChars = 2000, repeatThreshold = 3, locale,
  reasoningExcerptTokens, reasoningExcerptChars = DEFAULT_REASONING_EXCERPT_TOKENS, stalledAfterMs, collaborative = false,
} = {}) {
  const loc = resolveLocale(locale)
  const en = loc === 'en'
  const at = asNumber(now) ?? Date.now()
  const noticeIndex = positiveInteger(index, 1)
  const noticeMax = nonNegativeInteger(max, 0)
  const limitChars = positiveInteger(maxChars, DEFAULTS.noticeMaxChars)
  const threshold = positiveInteger(repeatThreshold, DEFAULTS.repeatThreshold)
  const reasoningBase = nonNegativeInteger(reasoningExcerptTokens ?? reasoningExcerptChars, DEFAULT_REASONING_EXCERPT_TOKENS)
  const reasoningLimits = reasoningLimitLadder(reasoningBase)
  const allRows = Array.isArray(rows) ? rows.filter((row) => row !== null && typeof row === 'object') : []
  const triggers = allRows.filter((row) => row.kind !== 'sibling')
  const siblings = allRows.filter((row) => row.kind === 'sibling')
  const orderedRows = [...triggers, ...siblings]

  const header = en
    ? (noticeMax > 0
      ? `[Plugin supervision | Check ${noticeIndex}/${noticeMax}] Auto-generated by dsh-orchestrator; this is not a user message.`
      : `[Plugin supervision | Check ${noticeIndex}] Auto-generated by dsh-orchestrator; this is not a user message.`)
    : (noticeMax > 0
      ? `【插件巡检｜第 ${noticeIndex}/${noticeMax} 次】以下内容由 dsh-orchestrator 自动生成，不是用户消息。`
      : `【插件巡检｜第 ${noticeIndex} 次】以下内容由 dsh-orchestrator 自动生成，不是用户消息。`)

  const build = (keep, textLimit, reasoningLimit) => {
    const parts = [header]
    for (let i = 0; i < keep; i += 1) {
      parts.push(renderRow(orderedRows[i], i + 1, textLimit, at, threshold, loc, reasoningLimit, stalledAfterMs))
    }
    const dropped = orderedRows.length - keep
    if (dropped > 0) {
      parts.push(en ? `${dropped} more subagent(s) omitted.` : `另有 ${dropped} 个子代理未列出。`)
    }
    parts.push(...noticeHintFor(loc, { collaborative: collaborative === true }))
    return parts.join('\n')
  }

  for (let keep = orderedRows.length; keep >= 1; keep -= 1) {
    for (const textLimit of TEXT_LIMITS) {
      for (const reasoningLimit of reasoningLimits) {
        const candidate = build(keep, textLimit, reasoningLimit)
        if (candidate.length <= limitChars) return candidate
      }
    }
  }

  // Either there are no rows, or even one row with no summary text is too long.
  const tail = build(0, 0, 0)
  return tail.length <= limitChars ? tail : tail.slice(0, limitChars)
}

/** Descending de-duplicated ladder that trims thinking excerpts before any other field. */
function reasoningLimitLadder(base) {
  if (base <= 0) return [0]
  const steps = [base, Math.floor(base / 2), Math.min(80, Math.floor(base / 4)), 0]
  return [...new Set(steps)].sort((a, b) => b - a)
}
