/**
 * Subagent supervision facade and dependency-injected supervisor.
 *
 * The public surface of this file is unchanged: seven message/log predicates and
 * constants are re-exported from `supervision-log.js`, three progress/notice
 * functions from `supervision-progress.js`, and `createSupervisor` keeps the same
 * factory signature, 13 returned methods, closure state, and delivery timing.
 *
 * Why this exists: a child agent can run for many minutes and never report back.
 * The host offers no interrupt-while-busy mechanism, and a message sent to an idle
 * agent only starts a new turn. So the plugin reads the child's session log (no
 * model tokens spent), summarizes it, and wakes the main agent through `followup`
 * at most once per interval for all children of that parent. The main agent then
 * decides whether to steer with send_message or leave the child alone.
 *
 * Nothing here calls setInterval, imports a host package, or touches ctx: wiring
 * a timer, `readEvents`, `deliver` and the liveness checks is the host adapter's
 * job. Log adapters and pure safety helpers live in `supervision-log.js`; progress
 * classification, summaries, and notice rendering live in `supervision-progress.js`.
 */

import { isNormalizedScope } from './write-scope.js'
import { pickLocale, resolveLocale } from './locale.js'
import {
  REPEAT_TOOL_REMINDER_SOURCE_KIND,
  MIN_STALLED_AFTER_MS,
  DELIVERY_GRACE_MS,
  asNumber,
  intervalMsOf,
  positiveNumber,
  errorMessage,
  readConfig,
  lastTurnEnd,
  isErrorEvent,
  eventSeq,
  eventName,
  eventTime,
  lastSeqOf,
} from './supervision-log.js'
import { summarize, composeNotice, deliveryGraceWindow } from './supervision-progress.js'
import { isStreamFresh } from './stream-activity.js'
import { REASONING_SUMMARY } from './session-codecs.js'

export { MIN_STALLED_AFTER_MS, DELIVERY_GRACE_MS, TOOL_TRACE_LIMIT, LAST_TEXT_MAX, DELIVERY_LONG_TEXT_CHARS } from './supervision-log.js'
export { deliveryGraceWindow, formatToolTraceItem } from './supervision-progress.js'

export {
  SUPERVISE_SOURCE_KIND,
  SUPERVISION_NORMAL_TEXT,
  REPEAT_TOOL_REMINDER_SOURCE_KIND,
  isSupervisionMessage,
  getSupervisionChildIds,
  isPureSupervisionBatch,
  hasNormalDeclarationText,
} from './supervision-log.js'
export { classifyProgress, summarize, composeNotice } from './supervision-progress.js'

/**
 * The stateful half. Every host capability is injected:
 *
 * - `config`: an object or a synchronous getter keyed by parent ID. It is read
 *   when tracking, restoring, and inspecting children; missing fields use `DEFAULTS`.
 *   `intervalSeconds` is the minimum age before a child can trigger a notice.
 * - `now()`, `isParentAlive(parentId)`, `isChildAlive(childId)`,
 *   `readEvents(childId)`, `hasPendingNotice(parentId)`, optional
 *   `hasActiveSupervisionTurn(parentId)`,
 *   `onChildInactive(entry, diagnosis)`, `deliver(parentId, text, childIds,
 *   { rows, composeMeta })`, `logger`.
 *   The adapters other than `now` may return a value or a Promise.
 * - `deliver` receives active child ids only. `sibling` rows are display-only.
 * - When a child is no longer alive, `onChildInactive` receives a diagnosis
 *   only for an abnormal tail (`turn/end` error/aborted) or unconsumed new
 *   error events: `{ childId, parentId, runId, turnEnd, lastSeq }`. Ordinary
 *   completed exits and absent `readEvents` stay silent.
 * - `track` accepts optional child metadata: `writeScope`, `readOnly`, `cwd`.
 *
 * `tick` never throws because of one child or parent: read, summarize, pending
 * check and delivery failures are logged and skipped (or retried next interval).
 * Two overlapping ticks are serialized by an in-progress flag, so one interval
 * can never produce two notices.
 *
 * @param {object} [options] Injected host capabilities and configuration.
 * @param {object|Function} [options.config] Static config or synchronous parent-keyed getter.
 * @param {Function} [options.now] Clock returning epoch milliseconds.
 * @param {Function} [options.isParentAlive] Parent liveness probe.
 * @param {Function} [options.isChildAlive] Child liveness probe.
 * @param {Function} [options.readEvents] Child event-log reader.
 * @param {Function} [options.hasPendingNotice] Pending-notice dedupe probe.
 * @param {Function} [options.hasActiveSupervisionTurn] Active-turn dedupe probe.
 * @param {Function} [options.onChildInactive] Abnormal-exit observer receiving the live entry.
 * @param {Function} [options.deliver] Notice delivery adapter returning the outcome.
 * @param {Function} [options.getStreamActivity] Live snapshot reader for `agent/assistant-stream` activity.
 * @param {object} [options.logger] Optional logger; only warn(message) is used.
 * @returns {object} Supervisor with track, forget, noteCorrection, has, tick, size, refreshConfig, notifySignal, inspectNow, exportCursor, exportCursors, hydrateCursor, and hydrateCursors.
 */
export function createSupervisor(options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const entries = new Map()
  let scanActive = false
  const scanQueue = []

  const logger = opts.logger !== null && typeof opts.logger === 'object' ? opts.logger : {}
  const localeFor = (parentId) => resolveLocale(typeof opts.getLocale === 'function' ? opts.getLocale(parentId) : opts.locale)
  const streamActivityFor = (childId) => {
    if (typeof opts.getStreamActivity !== 'function') return undefined
    try {
      const value = opts.getStreamActivity(childId)
      return value !== null && typeof value === 'object' ? value : undefined
    } catch {
      return undefined
    }
  }
  const lastRetryTime = (events) => {
    let latest
    for (const event of Array.isArray(events) ? events : []) {
      if (event === null || typeof event !== 'object') continue
      const type = eventName(event)
      // Only the current step's retry recovery counts; a committed message or new step resets it.
      if (type === 'assistant/message' || type === 'step/start' || type === 'turn/start') {
        latest = undefined
        continue
      }
      if (type !== 'assistant/attempt' && type !== 'llm/retry' && type !== 'llm/retry-started') continue
      const time = eventTime(event)
      if (time !== undefined && (latest === undefined || time > latest)) latest = time
    }
    return latest
  }
  const warn = (message) => {
    try {
      if (typeof logger.warn === 'function') logger.warn(message)
    } catch {
      // A logger must not break supervision.
    }
  }

  const currentTime = () => {
    try {
      const value = typeof opts.now === 'function' ? opts.now() : undefined
      return asNumber(value) ?? Date.now()
    } catch {
      return Date.now()
    }
  }

  const idOrNull = (value) => typeof value === 'string' && value !== '' ? value : null
  const countOr = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback
  const timeOr = (value, fallback) => Number.isFinite(value) ? value : fallback
  const copyScope = (scope) => Array.isArray(scope)
    ? scope.map((claim) => isNormalizedScope([claim]) ? { ...claim } : claim)
    : scope

  const configFor = (parentId) => {
    try {
      const raw = typeof opts.config === 'function' ? opts.config(parentId) : opts.config
      const source = raw !== null && typeof raw === 'object' ? raw : {}
      const tokens = source.reasoningSummaryMaxTokens
      return {
        ...readConfig(raw),
        reasoningSummaryEnabled: source.reasoningSummaryEnabled === true,
        reasoningSummaryMaxTokens: Number.isInteger(tokens) && tokens >= REASONING_SUMMARY.min && tokens <= REASONING_SUMMARY.max
          ? tokens : REASONING_SUMMARY.fallback,
        collaborative: source.collaborative === true,
      }
    } catch (error) {
      warn(`orchestrator: supervision: cannot read config for ${parentId}: ${errorMessage(error)}`)
      return { ...readConfig({ enabled: false }), reasoningSummaryEnabled: false, reasoningSummaryMaxTokens: REASONING_SUMMARY.fallback, collaborative: false }
    }
  }
  const isEnabled = (config) => config.enabled && (config.unlimited || config.maxNoticesPerChild > 0)
  const withinBudget = (entry, config) => config.unlimited || entry.noticesSent < config.maxNoticesPerChild
  const graceMsFor = (config) => {
    const candidate = asNumber(opts.deliveryGraceMs ?? config.deliveryGraceMs)
    return candidate !== undefined && candidate >= 0 ? candidate : DELIVERY_GRACE_MS
  }

  function refreshDeadline(entry, intervalMs) {
    // Preserve an advance made for a skipped notice while replacing the interval.
    const delta = intervalMs - entry.intervalMs
    entry.intervalMs = intervalMs
    // An urgent signal pulled the deadline to its arrival time. A later interval
    // change must not push that already-immediate inspection back into the future.
    if (entry.signalDueAt !== undefined && entry.nextDueAt <= entry.signalDueAt) return
    entry.nextDueAt += delta
  }

  function refreshConfig(matchesParent = () => true) {
    const intervals = new Map()
    const changed = []
    for (const entry of entries.values()) {
      if (!matchesParent(entry.parentId)) continue
      if (!intervals.has(entry.parentId)) intervals.set(entry.parentId, intervalMsOf(configFor(entry.parentId)))
      const intervalMs = intervals.get(entry.parentId)
      if (intervalMs === entry.intervalMs) continue
      refreshDeadline(entry, intervalMs)
      changed.push(entry.childId)
    }
    return changed
  }

  const track = (entry) => {
    if (entry === null || typeof entry !== 'object') return
    const childId = entry.childId
    const parentId = entry.parentId
    if (typeof childId !== 'string' || childId === '') return
    if (typeof parentId !== 'string' || parentId === '') return

    const intervalMs = intervalMsOf(configFor(parentId))
    const runId = idOrNull(entry.runId)
    const previous = entries.get(childId)
    if (runId !== null && previous?.runId === runId && previous.parentId === parentId) {
      // A duplicate attach may enrich metadata, but cannot rewind the same run.
      if (typeof entry.label === 'string') previous.label = entry.label
      if (typeof entry.readOnly === 'boolean') previous.readOnly = entry.readOnly
      if (entry.writeScope !== undefined) previous.writeScope = copyScope(entry.writeScope)
      if (entry.cwd !== undefined) previous.cwd = entry.cwd
      refreshDeadline(previous, intervalMs)
      return
    }
    const startedAt = asNumber(entry.startedAt) ?? currentTime()
    // A resumed worker is a new run of the same task: the interrupt that stopped it was
    // not the child's fault, so its notice budget starts over. Its log still holds the
    // pre-interrupt history, which must not be reported as fresh activity, so the
    // baseline is the caller's head-of-log mark when it has one.
    const newRun = runId !== null && previous?.runId != null && runId !== previous.runId
    const resumed = entry.resumed === true || newRun
    const sinceSeq = resumed ? asNumber(entry.sinceSeq) ?? (newRun ? 0 : previous?.lastSeq ?? 0) : undefined
    entries.set(childId, {
      childId,
      parentId,
      runId: runId ?? (resumed ? null : previous?.runId ?? null),
      label: typeof entry.label === 'string' && entry.label !== '' ? entry.label : '',
      startedAt,
      nextDueAt: startedAt + intervalMs,
      // A plain re-track refreshes the task and the deadline but keeps the budget used.
      noticesSent: resumed ? 0 : previous?.noticesSent ?? 0,
      lastSeq: sinceSeq ?? 0,
      runSinceSeq: sinceSeq,
      writeScope: copyScope(entry.writeScope),
      readOnly: entry.readOnly === true,
      cwd: entry.cwd,
      intervalMs,
    })
  }

  function exportCursor(childId) {
    const entry = entries.get(childId)
    if (!entry) return null
    const { parentId, runId, runSinceSeq, lastSeq, lastInspectionAt, nextDueAt,
      intervalMs, noticesSent, startedAt } = entry
    return { childId, parentId, runId, runSinceSeq: runSinceSeq ?? null, lastSeq,
      lastInspectionAt: lastInspectionAt ?? null, nextDueAt, intervalMs, noticesSent, startedAt }
  }

  function exportCursors() {
    return [...entries.keys()].map(exportCursor)
  }

  function hydrateCursor(childId, cursor, { currentRunId, currentHeadSeq, now } = {}) {
    if (!idOrNull(childId) || !cursor || typeof cursor !== 'object' || Array.isArray(cursor) ||
        (cursor.childId != null && cursor.childId !== childId)) return false
    const previous = entries.get(childId)
    const parentId = idOrNull(cursor.parentId) ?? previous?.parentId
    if (!parentId || (previous && previous.parentId !== parentId)) return false
    const savedRunId = idOrNull(cursor.runId)
    const runId = idOrNull(currentRunId) ?? previous?.runId ?? savedRunId
    const sameRun = runId === savedRunId
    const at = timeOr(now, currentTime())
    const configuredInterval = intervalMsOf(configFor(parentId))
    const intervalMs = sameRun ? positiveNumber(cursor.intervalMs, configuredInterval) : configuredInterval
    const head = countOr(currentHeadSeq, 0)
    const startedAt = sameRun ? timeOr(cursor.startedAt, at) : at
    const savedDeadline = timeOr(cursor.nextDueAt, startedAt + intervalMs)
    const lastInspectionAt = sameRun ? timeOr(cursor.lastInspectionAt, undefined) : undefined
    const runSinceSeq = sameRun ? countOr(cursor.runSinceSeq, undefined) : head
    const lastSeq = sameRun ? Math.max(runSinceSeq ?? 0, countOr(cursor.lastSeq, 0)) : head
    const noticesSent = sameRun ? countOr(cursor.noticesSent, 0) : 0
    if (previous?.runId === runId && (previous.lastSeq > lastSeq || previous.noticesSent > noticesSent ||
        (previous.lastInspectionAt ?? -Infinity) > (lastInspectionAt ?? -Infinity))) return false
    entries.set(childId, {
      childId, parentId, runId, startedAt, intervalMs: configuredInterval, lastSeq, runSinceSeq, lastInspectionAt, noticesSent,
      nextDueAt: sameRun ? Math.max(at, savedDeadline + configuredInterval - intervalMs) : at + configuredInterval,
      label: typeof cursor.label === 'string' ? cursor.label : previous?.label ?? '',
      readOnly: typeof cursor.readOnly === 'boolean' ? cursor.readOnly : previous?.readOnly ?? false,
      writeScope: copyScope(cursor.writeScope ?? previous?.writeScope),
      cwd: typeof cursor.cwd === 'string' ? cursor.cwd : previous?.cwd,
    })
    return true
  }

  function hydrateCursors(cursors, options) {
    const result = { restored: 0, skipped: 0 }
    if (!Array.isArray(cursors)) return result
    for (const cursor of cursors) {
      if (hydrateCursor(cursor?.childId, cursor, options)) result.restored += 1
      else result.skipped += 1
    }
    return result
  }

  const forget = (childId) => {
    entries.delete(childId)
  }

  /**
   * Update the task label of a tracked child in place. The inspection deadline,
   * notice budget and start time stay untouched.
   * @param {string} childId
   * @param {string} label
   * @returns {boolean} Whether a tracked entry was relabelled.
   */
  function relabel(childId, label) {
    const entry = entries.get(childId)
    if (entry === undefined || typeof label !== 'string' || label === '') return false
    entry.label = label
    return true
  }

  /**
   * Record a confirmed correction for the tracked run only.
   * @param {string} childId
   * @param {number} headSeq
   * @returns {boolean} Whether this correction advanced the evidence boundary.
   */
  function noteCorrection(childId, headSeq) {
    const entry = entries.get(childId)
    if (!entry || !Number.isSafeInteger(headSeq) || headSeq < entry.lastSeq ||
        headSeq <= (entry.correctedThrough ?? -1)) return false
    entry.correctedThrough = headSeq
    entry.correctedAt = currentTime()
    return true
  }

  const isCurrent = ({ entry }) => entries.get(entry.childId) === entry

  const isNoticeBlocked = async (parentId) => {
    for (const name of ['hasPendingNotice', 'hasActiveSupervisionTurn']) {
      try {
        if (typeof opts[name] === 'function' && (await opts[name](parentId)) === true) return true
      } catch (error) {
        warn(`orchestrator: supervision: ${name}(${parentId}) failed: ${errorMessage(error)}`)
        // A duplicate wake-up is worse than a delayed notice.
        return true
      }
    }
    return false
  }

  /**
   * Diagnose a child that just stopped being alive. Only a non-normal tail is
   * reported: an error/aborted last `turn/end`, or a new error event the notice
   * cursor has not consumed yet. Every host failure is contained so one dead
   * child never prevents siblings from being scanned.
   */
  const diagnoseInactiveChild = async (entry) => {
    if (typeof opts.onChildInactive !== 'function') return
    let events
    try {
      events = typeof opts.readEvents === 'function' ? await opts.readEvents(entry.childId) : []
    } catch (error) {
      warn(`orchestrator: supervision: readEvents(${entry.childId}) failed: ${errorMessage(error)}`)
      return
    }
    if (!Array.isArray(events)) return
    const turnEnd = lastTurnEnd(events)
    const consumedThrough = Math.max(entry.lastSeq ?? 0, entry.correctedThrough ?? 0)
    const hasUnconsumedError = events.some((event) => event !== null && typeof event === 'object' &&
      isErrorEvent(event) && (eventSeq(event) ?? -Infinity) > consumedThrough)
    const abnormalTail = turnEnd !== null && (turnEnd.kind === 'error' || turnEnd.kind === 'aborted')
    if (!abnormalTail && !hasUnconsumedError) return
    const diagnosis = {
      childId: entry.childId,
      parentId: entry.parentId,
      runId: entry.runId ?? null,
      turnEnd,
      lastSeq: lastSeqOf(events, entry.lastSeq),
    }
    try {
      await opts.onChildInactive(entry, diagnosis)
    } catch (error) {
      warn(`orchestrator: supervision: onChildInactive(${entry.childId}) failed: ${errorMessage(error)}`)
    }
  }

  const dropParentEntries = (parentId) => {
    for (const [childId, entry] of entries) {
      if (entry.parentId === parentId) entries.delete(childId)
    }
  }

  const checkAlive = async (fn, id, label) => {
    if (typeof fn !== 'function') return true
    try {
      return (await fn(id)) !== false
    } catch (error) {
      warn(`orchestrator: supervision: ${label}(${id}) failed: ${errorMessage(error)}`)
      return true
    }
  }

  // Stage 1: prune entries whose parent session is no longer alive.
  const pruneDeadParents = async () => {
    const configs = new Map()
    const parentIds = new Set([...entries.values()].map((entry) => entry.parentId))
    for (const parentId of parentIds) {
      const config = configFor(parentId)
      configs.set(parentId, config)
      if (!isEnabled(config)) continue
      if (!(await checkAlive(opts.isParentAlive, parentId, 'isParentAlive'))) {
        dropParentEntries(parentId)
      }
    }
    return configs
  }

  const isEntryCurrent = (entry) => entries.get(entry.childId) === entry

  // Stage 2: inspect one managed child and record its running/sibling summary.
  const registerActiveChild = (entry, activeByParent) => {
    const child = { entry }
    let batch = activeByParent.get(entry.parentId)
    if (batch === undefined) {
      batch = []
      activeByParent.set(entry.parentId, batch)
    }
    batch.push(child)
    return child
  }

  const summarizeInspection = (events, entry, config, at, intervalMs, streamActivity) => summarize(events, {
    sinceSeq: Math.max(entry.lastSeq, entry.correctedThrough ?? 0),
    runSinceSeq: entry.runSinceSeq,
    correctedThrough: entry.correctedThrough,
    now: at,
    startedAt: entry.startedAt,
    prevSummary: entry.lastInspectionAt === undefined ? undefined : { lastSeq: entry.lastSeq },
    elapsedMs: Math.max(0, at - (entry.lastInspectionAt ?? entry.startedAt)),
    repeatThreshold: config.repeatThreshold,
    stalledAfterMs: positiveNumber(config.stalledAfterMs, Math.max(intervalMs, MIN_STALLED_AFTER_MS)),
    writeScope: entry.writeScope,
    readOnly: entry.readOnly,
    cwd: entry.cwd,
    locale: localeFor(entry.parentId),
    ...(streamActivity !== undefined && { streamActivity }),
  })

  const settleInspection = (child, entry, summary, config, at, intervalMs, grace, streamActivity) => {
    const loc = localeFor(entry.parentId)
    const { status } = summary.semantic
    const actionable = status === 'scope_drift' || status === 'error_loop' || status === 'tool_loop'
    if (!actionable && grace?.active === true && grace.until > at) {
      child.status = pickLocale(loc, '交卷尾声保护中，暂缓催促', 'Wrapping up final delivery; deferring nudge')
      entry.nextDueAt = Math.max(entry.nextDueAt, grace.until)
      return
    }
    if (!actionable && entry.correctedAt !== undefined && at - entry.correctedAt <= intervalMs) {
      child.status = pickLocale(loc, '已纠偏，等待后续进展', 'Steered; awaiting further progress')
      entry.lastSeq = Math.max(entry.lastSeq, summary.lastSeq)
      entry.lastInspectionAt = at
      entry.nextDueAt = at + intervalMs
      return
    }
    if (summary.newEvents === 0 && !actionable && !config.notifyOnNoProgress && !config.unlimited) {
      const stalledAfterMs = positiveNumber(config.stalledAfterMs, Math.max(intervalMs, MIN_STALLED_AFTER_MS))
      child.status = isStreamFresh(streamActivity, { now: at, stalledAfterMs })
        ? pickLocale(loc, '同行在跑，正在流式处理中', 'Sibling running; active stream in progress')
        : pickLocale(loc, '同行在跑，本周期暂无新增工具调用', 'Sibling running; no new tool calls this cycle')
      entry.lastInspectionAt = at
      entry.nextDueAt = at + intervalMs
      return
    }
    child.summary = summary
  }

  const inspectEntry = async (entry, config, at, activeByParent) => {
    if (!isEntryCurrent(entry) || !config) return
    const intervalMs = intervalMsOf(config)
    refreshDeadline(entry, intervalMs)
    if (!isEnabled(config)) return

    const childAlive = await checkAlive(opts.isChildAlive, entry.childId, 'isChildAlive')
    if (!isEntryCurrent(entry)) return
    if (!childAlive) {
      await diagnoseInactiveChild(entry)
      if (isEntryCurrent(entry)) entries.delete(entry.childId)
      return
    }

    const child = registerActiveChild(entry, activeByParent)
    const streamActivity = streamActivityFor(entry.childId)
    if (streamActivity !== undefined) child.streamActivity = streamActivity
    const loc = localeFor(entry.parentId)
    if (at < entry.nextDueAt) {
      child.status = pickLocale(loc, '同行在跑，暂未到下一次巡检点', 'Sibling running; next patrol check not due yet')
      return
    }
    if (!withinBudget(entry, config)) {
      child.status = pickLocale(loc, '同行在跑，巡检预算已用完', 'Sibling running; supervision notice budget exhausted')
      return
    }

    const correctionBeforeRead = entry.correctedThrough
    let events
    try {
      events = typeof opts.readEvents === 'function' ? await opts.readEvents(entry.childId) : []
    } catch (error) {
      warn(`orchestrator: supervision: readEvents(${entry.childId}) failed: ${errorMessage(error)}`)
      return
    }
    if (!isCurrent(child) || correctionBeforeRead !== entry.correctedThrough) return
    child.correctedThrough = entry.correctedThrough
    const lastRetriedAt = lastRetryTime(events)
    if (lastRetriedAt !== undefined) child.lastRetriedAt = lastRetriedAt

    let summary
    try {
      summary = summarizeInspection(events, entry, config, at, intervalMs, streamActivity)
    } catch (error) {
      warn(`orchestrator: supervision: summarize(${entry.childId}) failed: ${errorMessage(error)}`)
      return
    }
    if (!isCurrent(child)) return
    const grace = deliveryGraceWindow(events, { now: at, graceMs: graceMsFor(config), streamActivity })
    settleInspection(child, entry, summary, config, at, intervalMs, grace, streamActivity)
  }


  // Stage 3: compose and deliver one aggregated supervision notice for a parent.
  const deferParentBatch = (batch, nextDueAt) => {
    for (const child of batch.filter(isCurrent)) {
      child.entry.nextDueAt = Math.max(child.entry.nextDueAt, nextDueAt)
    }
  }

  const revertTriggerDeadlines = (triggers, nextDueAt) => {
    for (const { entry } of triggers.filter(isCurrent)) entry.nextDueAt = nextDueAt
  }

  const selectNoticeTriggers = (active, config, at) => active.filter(({ entry, summary, correctedThrough }) =>
    summary !== undefined && correctedThrough === entry.correctedThrough &&
    entry.nextDueAt <= at && withinBudget(entry, config))

  const buildNoticeRows = (triggers, active) => [
    ...triggers.map(({ entry, summary, streamActivity, lastRetriedAt }) => ({
      childId: entry.childId,
      kind: 'running',
      label: entry.label,
      startedAt: entry.startedAt,
      turns: summary.turns,
      steps: summary.steps,
      toolCalls: summary.toolCalls,
      lastTool: summary.lastTool,
      lastToolAt: summary.lastToolAt,
      repeated: summary.repeated,
      lastText: summary.lastText,
      newEvents: summary.newEvents,
      semantic: summary.semantic,
      recentTools: summary.recentTools,
      ...(streamActivity !== undefined && { streamActivity }),
      ...(lastRetriedAt !== undefined && { lastRetriedAt }),
    })),
    ...active.filter(({ status }) => status !== undefined).map(({ entry, status, streamActivity, lastRetriedAt }) => ({
      childId: entry.childId,
      kind: 'sibling',
      label: entry.label,
      startedAt: entry.startedAt,
      status,
      ...(streamActivity !== undefined && { streamActivity }),
      ...(lastRetriedAt !== undefined && { lastRetriedAt }),
    })),
  ]

  const applyQueuedOutcome = (active, triggers, at) => {
    for (const child of active.filter(isCurrent)) {
      const { entry, summary } = child
      entry.nextDueAt = Math.max(entry.nextDueAt, at + entry.intervalMs)
      if (!triggers.includes(child)) continue
      entry.noticesSent += 1
      entry.lastSeq = Math.max(entry.lastSeq, summary.lastSeq)
      entry.lastInspectionAt = at
    }
  }

  const applyDeliveryOutcome = (result, { parentId, batch, active, triggers, at, nextDueAt }) => {
    const outcomeHandlers = {
      stale: () => {},
      queued: () => applyQueuedOutcome(active, triggers, at),
      'parent-gone': () => dropParentEntries(parentId),
      'already-pending': () => deferParentBatch(batch, nextDueAt),
    }
    if (!Object.hasOwn(outcomeHandlers, result)) return false
    const applyOutcome = outcomeHandlers[result]
    if (!applyOutcome) return false
    applyOutcome()
    return true
  }

  const flushParentBatch = async (parentId, batch, at) => {
    const nextDueAt = at + intervalMsOf(configFor(parentId))
    if (!batch.some((child) => child.summary && isCurrent(child))) return

    if (await isNoticeBlocked(parentId)) {
      deferParentBatch(batch, nextDueAt)
      return
    }

    const active = batch.filter(isCurrent)
    const config = configFor(parentId)
    if (!isEnabled(config)) return
    const triggers = selectNoticeTriggers(active, config, at)
    if (triggers.length === 0) return

    const index = triggers.reduce((highest, { entry }) => Math.max(highest, entry.noticesSent), 0) + 1
    const rows = buildNoticeRows(triggers, active)
    const childIds = rows.map(({ childId }) => childId)
    const stalledAfterMs = positiveNumber(config.stalledAfterMs, Math.max(intervalMsOf(config), MIN_STALLED_AFTER_MS))
    const composeMeta = {
      now: at,
      index,
      max: config.unlimited ? 0 : config.maxNoticesPerChild,
      maxChars: config.noticeMaxChars,
      repeatThreshold: config.repeatThreshold,
      locale: localeFor(parentId),
      stalledAfterMs,
      reasoningExcerptTokens: config.reasoningSummaryEnabled === true ? config.reasoningSummaryMaxTokens : 0,
      collaborative: config.collaborative === true,
    }
    const text = composeNotice(rows, composeMeta)

    let result
    try {
      result = typeof opts.deliver === 'function'
        ? await opts.deliver(parentId, text, childIds, { rows, composeMeta })
        : 'queued'
    } catch (error) {
      warn(`orchestrator: supervision: deliver(${parentId}) failed: ${errorMessage(error)}`)
      revertTriggerDeadlines(triggers, nextDueAt)
      return
    }

    if (applyDeliveryOutcome(result, { parentId, batch, active, triggers, at, nextDueAt })) return
    warn(`orchestrator: supervision: deliver(${parentId}) returned ${String(result)}`)
    revertTriggerDeadlines(triggers, nextDueAt)
  }


  const runScan = async (nowOverride) => {
    try {
      const at = asNumber(nowOverride) ?? currentTime()
      const configs = await pruneDeadParents()
      if (entries.size === 0) return

      const activeByParent = new Map()
      for (const entry of [...entries.values()]) {
        await inspectEntry(entry, configs.get(entry.parentId), at, activeByParent)
      }
      for (const [parentId, batch] of activeByParent) {
        await flushParentBatch(parentId, batch, at)
      }
    } catch (error) {
      // Last line of defence: a supervision bug must never propagate into the host.
      warn(`orchestrator: supervision: tick failed: ${errorMessage(error)}`)
    }
  }

  // Timer ticks and on-demand inspections share one serial queue. `tick` keeps
  // its historical drop-if-busy behavior; `inspectNow` waits for any in-flight
  // or earlier queued scan, then runs its own pass without overlapping one.
  const drainScanQueue = () => {
    if (scanActive) return
    const task = scanQueue.shift()
    if (task === undefined) return
    scanActive = true
    let running
    try {
      running = runScan(task.nowOverride)
    } catch (error) {
      running = Promise.reject(error)
    }
    Promise.resolve(running).catch((error) => {
      warn(`orchestrator: supervision: scan failed: ${errorMessage(error)}`)
    }).finally(() => {
      scanActive = false
      task.resolve()
      drainScanQueue()
    })
  }

  const requestScan = (nowOverride, wait) => new Promise((resolve) => {
    if (!wait && (scanActive || scanQueue.length > 0)) {
      resolve()
      return
    }
    scanQueue.push({ nowOverride, resolve })
    drainScanQueue()
  })

  /**
   * Record a live host signal for a managed child. Urgent signals and DSH's
   * own repeat-tool reminders bring that child's next inspection forward to
   * now; every other signal is remembered without changing the cadence.
   * Advancing the deadline is only a scheduling hint: the next scan still
   * enforces `isEnabled`, `withinBudget`, parent pending/turn dedupe and every
   * delivery guard, so a signal can never bypass the anti-chain or budget gates.
   *
   * @param {string} childId
   * @param {{ urgent?: boolean, kind?: string, summary?: string, [key: string]: unknown }} [signal]
   * @returns {boolean} True when the child is managed; false with no side effects otherwise.
   */
  function notifySignal(childId, signal = {}) {
    const entry = entries.get(childId)
    if (entry === undefined) return false
    const payload = signal !== null && typeof signal === 'object' ? signal : {}
    const at = currentTime()
    entry.pendingSignal = { ...payload, at }
    if (payload.urgent === true || payload.kind === REPEAT_TOOL_REMINDER_SOURCE_KIND) {
      entry.nextDueAt = Math.min(timeOr(entry.nextDueAt, at), at)
      entry.signalDueAt = at
    }
    return true
  }

  /**
   * Trigger one scan immediately through the shared serial queue. Optionally
   * registers a signal for `childId` first, either as `options.signal` or as
   * the options object itself (`{ urgent: true }`, `{ kind: 'repeat-tool-reminder',
   * summary: 'read × 3' }`, or `{ markDue: true }` for a bare expedite). That
   * signal follows `notifySignal`'s deadline rules and never bypasses a gate.
   *
   * @param {string} childId
   * @param {{ signal?: object, urgent?: boolean, kind?: string, summary?: string,
   *   markDue?: boolean, due?: boolean, force?: boolean } | boolean} [options]
   * @returns {Promise<void>} Resolves after this inspection pass finishes.
   */
  async function inspectNow(childId, options) {
    if (options === true) {
      notifySignal(childId, { urgent: true })
    } else if (options !== null && typeof options === 'object' && !Array.isArray(options)) {
      const nested = options.signal !== null && typeof options.signal === 'object' && !Array.isArray(options.signal)
        ? options.signal : undefined
      const hasSignalFields = ['urgent', 'kind', 'summary'].some((key) => options[key] !== undefined)
      const markDue = options.markDue === true || options.due === true || options.force === true
      if (nested !== undefined) {
        const base = { ...options }
        delete base.signal
        notifySignal(childId, { ...base, ...nested, ...(markDue ? { urgent: true } : {}) })
      } else if (hasSignalFields || markDue) {
        notifySignal(childId, markDue && options.urgent === undefined ? { ...options, urgent: true } : options)
      }
    }
    await requestScan(undefined, true)
  }

  const tick = (nowOverride) => requestScan(nowOverride, false)

  const has = (childId) => entries.has(childId)
  const size = () => entries.size

  return {
    track, forget, relabel, noteCorrection, has, tick, size, refreshConfig,
    notifySignal, inspectNow,
    exportCursor, exportCursors, hydrateCursor, hydrateCursors,
  }
}
