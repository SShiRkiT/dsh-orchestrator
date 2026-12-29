import { randomUUID } from 'node:crypto'
import { isDelegatedChild } from './gate.js'
import { isConfigUpdateMessage } from './immediate-config-notice.js'
import { pickLocale, resolveLocale } from './locale.js'
import { SWITCH_SOURCE_KIND } from './switch-notice.js'
import { configValue } from './worker.js'
import { REASONING_SUMMARY } from './session-codecs.js'
import { RETRY_SOURCE_KIND } from './retry.js'
import {
  REPEAT_TOOL_REMINDER_SOURCE_KIND,
  SUPERVISE_SOURCE_KIND,
  composeNotice,
  createSupervisor,
  getSupervisionChildIds,
  hasNormalDeclarationText,
  isPureSupervisionBatch,
  isSupervisionMessage,
  summarize,
} from './supervise.js'

const messageOf = (error) => (error instanceof Error ? error.message : String(error))


/**
 * Lazy-load `@deepseek-ai/dsh-llm` once and return a `createUserMessage` resolver.
 *
 * Production uses the dynamic `@deepseek-ai/dsh-llm` import (never a top-level import, so
 * the plugin loads even in unit tests without host packages). A missing or broken package
 * warns once and stops retrying.
 */
export function createUserMessageLoader({
  loadLlm = () => import('@deepseek-ai/dsh-llm'),
  logger,
  scope,
  disabledReason,
}) {
  let warned = false
  let cachedCreate
  const warn = (message) => {
    try {
      logger?.warn?.(message)
    } catch {
      // A logger must never break a turn or a timer tick.
    }
  }
  return async () => {
    if (warned) return undefined
    if (cachedCreate !== undefined) return cachedCreate
    let llm
    try {
      llm = await loadLlm()
    } catch (error) {
      if (!warned) {
        warned = true
        warn(`orchestrator: ${scope}: cannot load @deepseek-ai/dsh-llm; ${disabledReason}: ${messageOf(error)}`)
      }
      return undefined
    }
    if (typeof llm?.createUserMessage !== 'function') {
      if (!warned) {
        warned = true
        warn(`orchestrator: ${scope}: @deepseek-ai/dsh-llm does not export createUserMessage; ${disabledReason}`)
      }
      return undefined
    }
    cachedCreate = llm.createUserMessage
    return cachedCreate
  }
}

/**
 * Build the `agent/pre-step` waterfall handler that appends a pending dispatch-switch
 * notice onto `decision.messages` right before the next real model step runs.
 *
 * Exported so unit tests can exercise broken `loadLlm` / abort / rejection paths directly.
 */
export function createSwitchPreStep({
  switchNotices,
  loadLlm = () => import('@deepseek-ai/dsh-llm'),
  logger,
  supervisionTurnState,
  onStepEntered,
  getLocale,
}) {
  const loadCreator = createUserMessageLoader({
    loadLlm,
    logger,
    scope: 'switch notice',
    disabledReason: 'notices are disabled',
  })

  return async (payload, next) => {
    const decision = await next()
    if (decision?.kind === 'reject' || payload?.signal?.aborted) return decision
    const agent = payload?.agent
    if (agent === undefined || agent === null || isDelegatedChild(agent)) return decision
    if (supervisionTurnState?.isTurnActive(agent.id, payload?.turn)) return decision
    const messages = decision?.messages
    if (!Array.isArray(messages)) return decision
    // Mirror `installModelSelection`: a step 1 with no messages (or an emptied step)
    // fires no model request, so attaching a notice there would fabricate a turn or
    // spend the pending notice on a no-op step.
    const incoming = payload?.messages
    if (messages.length === 0 && (payload?.step === 1 || (Array.isArray(incoming) && incoming.length > 0))) {
      return decision
    }
    const configNotice = [...messages].reverse().find((message) => isConfigUpdateMessage(message))
    if (configNotice && typeof configNotice.source?.enabled === 'boolean') {
      switchNotices.acknowledge?.(agent.id, configNotice.source.enabled)
      switchNotices.observe?.(agent.id)
    }
    onStepEntered?.(agent, messages)
    if (!switchNotices.hasPending(agent.id)) return decision

    // Resolve `createUserMessage` before consuming the pending notice, so an abort during
    // the dynamic import or an unavailable host package never drops it silently.
    const createMessage = await loadCreator()
    if (createMessage === undefined || payload?.signal?.aborted) return decision
    const loc = resolveLocale(typeof getLocale === 'function' ? getLocale(agent) : getLocale)
    const notice = switchNotices.take(agent.id, loc)
    if (notice === undefined) return decision

    try {
      const message = createMessage({
        content: [{ type: 'text', text: notice.text }],
        source: {
          kind: SWITCH_SOURCE_KIND,
          form: 'notice',
          summary: notice.summary ?? pickLocale(loc,
            notice.enabled ? '调度模式已开启' : '调度模式已关闭',
            notice.enabled ? 'Dispatch mode enabled' : 'Dispatch mode disabled'),
        },
      })
      return {
        ...decision,
        messages: [...messages, message],
      }
    } catch (error) {
      try {
        logger?.warn?.(`orchestrator: main agent ${agent.id}: cannot build the switch notice: ${messageOf(error)}`)
      } catch {
        // A logger failure must never break the agent step.
      }
      return decision
    }
  }
}

/** Deep copies keep both the projection and a later append out of the cached snapshot. */
function cloneTodos(todos) {
  return structuredClone(todos)
}

/** Remember only non-empty root task lists that still belong to the current topic. */
export function createTodoSnapshotTracker(ctx, { isRegistered = () => true } = {}) {
  const snapshots = new Map()
  const restorationTokens = new WeakMap()
  const restorationKind = 'orchestrator-todo-restoration'
  const record = (session, todos, source) => {
    // Append snapshots the payload; only a token owned by this exact session is ours.
    if (source?.kind === restorationKind && restorationTokens.get(session)?.has(source.token)) return
    if (session === undefined || !Array.isArray(todos)) return
    snapshots.set(session, { todos: cloneTodos(todos), eligible: todos.length > 0 })
  }
  const canRestore = (session) => {
    const record = snapshots.get(session)
    return record?.eligible === true && record.todos.length > 0
  }
  return {
    bind(agent) {
      const session = agent?.session
      if (session === undefined || snapshots.has(session)) return
      try {
        record(session, ctx?.sessionProjections?.snapshot?.(session, ['todos'])?.values?.todos)
      } catch {
        // A missing projection must not prevent a root agent from being installed.
      }
    },
    record,
    canRestore,
    invalidate(session) {
      const record = snapshots.get(session)
      if (record !== undefined) record.eligible = false
      else if (session !== undefined) snapshots.set(session, { todos: [], eligible: false })
    },
    forget: (session) => snapshots.delete(session),
    async restore(agent, payload, config) {
      const session = agent?.session
      if (!canRestore(session) || configValue(config, 'restoreTodoOnSupervision', true) !== true) return
      if (payload?.signal?.aborted || typeof session?.append !== 'function') return
      let token
      let tokens
      try {
        if (typeof ctx?.agents?.turnBoundaryOf === 'function' &&
          ctx.agents.turnBoundaryOf(session)?.lastTurn !== payload?.turn) return
        const todos = ctx?.sessionProjections?.snapshot?.(session, ['todos'])?.values?.todos
        if (todos !== null || !isRegistered(agent)) return
        if (typeof ctx?.agents?.get === 'function' && ctx.agents.get(agent.id) !== agent) return
        const restoredTodos = cloneTodos(snapshots.get(session).todos)
        token = randomUUID()
        tokens = restorationTokens.get(session)
        if (tokens === undefined) restorationTokens.set(session, tokens = new Set())
        tokens.add(token)
        // todo/write is log-only; its projection reads todos and ignores this origin.
        await session.append('todo/write', {
          todos: restoredTodos,
          source: { kind: restorationKind, token },
        })
      } catch {
        // UI restoration is best-effort and must never interrupt a real model step.
      } finally {
        tokens?.delete(token)
        if (tokens?.size === 0) restorationTokens.delete(session)
      }
    },
  }
}

/** Auxiliary host context alone must never fabricate a supervision model request. */
export function isRuntimeContext(message) {
  return ['time-context', 'runtime-context'].includes(message?.source?.kind)
}

/** Reconcile claimed notices synchronously on both sides of downstream awaits. */
function filterSupervisionMessages(messages, { liveNoticeIds, rebuildNotice, agent, staleIds, locale }) {
  if (staleIds.size === 0 && !messages.some(isSupervisionMessage)) return messages
  return messages.flatMap((message) => {
    if (staleIds.has(message?.id)) return []
    if (!isSupervisionMessage(message)) return [message]
    const originalIds = getSupervisionChildIds(message)
    const liveIds = liveNoticeIds(message, originalIds, agent.id)
    if (liveIds.length === 0) {
      staleIds.add(message.id)
      return []
    }
    if (liveIds.length === originalIds.length) return [message]
    const rebuilt = rebuildNotice?.(message, liveIds, agent.id)
    if (rebuilt !== undefined) return [rebuilt]
    // Safe fallback for old hosts: never retain a stale child's original body.
    return [{
      ...message,
      content: [{ type: 'text', text: composeNotice(liveIds.map((childId) => ({ childId })), { locale }) }],
      source: { ...message.source, senderSessionId: liveIds[0], childIds: liveIds },
    }]
  })
}

/** Filter claimed inbox messages before any downstream handler can add model context. */
export function createSupervisionPreStep({
  ctx, config, supervisor, supervisionTurnState, todoTracker, nextStep, rebuildNotice, retainNotices,
  liveNoticeIds = (_message, ids) => ids.filter((id) => supervisor.has(id) && ctx?.agents?.get?.(id) !== undefined),
  getLocale,
}) {
  const run = async (payload, next) => {
    const agent = payload?.agent
    if (agent === undefined || agent === null || isDelegatedChild(agent)) return nextStep(payload, next)
    const messages = Array.isArray(payload.messages) ? payload.messages : []
    const firstStep = payload?.step === 1
    if (firstStep) supervisionTurnState.clearAgent(agent.id)
    const staleIds = new Set()
    let wasSupervision = false
    let restored = false
    const reconcile = (batch) => {
      wasSupervision ||= batch.some(isSupervisionMessage)
      const locale = resolveLocale(typeof getLocale === 'function' ? getLocale(agent) : getLocale)
      const remaining = filterSupervisionMessages(batch, { liveNoticeIds, rebuildNotice, agent, staleIds, locale })
      const substantive = remaining.filter((message) => !isRuntimeContext(message))
      const hasSubstantive = substantive.length > 0
      const hasOrdinary = substantive.some((message) => !isSupervisionMessage(message))
      if (remaining.some((message) => message?.source?.kind === 'user')) todoTracker.invalidate(agent.session)
      if (hasOrdinary) supervisionTurnState.clearAgent(agent.id)
      else if (wasSupervision && !hasSubstantive) supervisionTurnState.clearTurn(agent.id, payload.turn)
      return { remaining, hasSubstantive, hasOrdinary, pure: isPureSupervisionBatch(substantive) }
    }
    const restoreOnce = () => {
      // Spend the shared budget before awaiting; reconcile at the caller after its final await.
      if (restored) return
      restored = true
      return todoTracker.restore(agent, payload, config)
    }
    let current = reconcile(messages)
    if (!firstStep && wasSupervision && !current.hasSubstantive) {
      supervisionTurnState.clearTurn(agent.id, payload.turn)
      return { kind: 'enter', messages: current.remaining }
    }
    if (firstStep && wasSupervision && !current.hasSubstantive) {
      await restoreOnce()
      current = reconcile(messages)
      if (!current.hasSubstantive) return { kind: 'reject' }
    }
    const pure = current.pure
    if (firstStep && pure && !payload?.signal?.aborted) {
      todoTracker.bind(agent)
      supervisionTurnState.bindTurn(agent.id, payload.turn)
    }
    let decision
    try {
      decision = await nextStep({ ...payload, messages: current.remaining }, next)
    } catch (error) {
      supervisionTurnState.clearTurn(agent.id, payload.turn)
      throw error
    }
    if (decision?.kind !== 'enter' || payload?.signal?.aborted) {
      supervisionTurnState.clearTurn(agent.id, payload.turn)
      return decision
    }
    if (!Array.isArray(decision.messages)) return decision
    current = reconcile(decision.messages)
    if (!firstStep && wasSupervision && !current.hasSubstantive) {
      supervisionTurnState.clearTurn(agent.id, payload.turn)
      return { ...decision, messages: current.remaining }
    }
    if (firstStep && ((wasSupervision && !current.hasSubstantive) || (pure && !current.hasOrdinary))) {
      await restoreOnce()
      current = reconcile(decision.messages)
    }
    if (payload?.signal?.aborted) {
      supervisionTurnState.clearTurn(agent.id, payload.turn)
      return decision
    }
    if (wasSupervision && !current.hasSubstantive) return { kind: 'reject' }
    return current.remaining === decision.messages ? decision : { ...decision, messages: current.remaining }
  }
  return async (payload, next) => {
    const release = retainNotices?.(payload)
    try {
      return await run(payload, next)
    } finally {
      release?.()
    }
  }
}

/**
 * Build the host side of supervision: the four adapters `createSupervisor`
 * needs, bound to the live registries. Exported so tests can drive the
 * adapters with plain objects instead of a running host.
 *
 * `loadLlm` is injectable only so the lazy import can be exercised without the
 * host package: production always uses the dynamic `@deepseek-ai/dsh-llm`
 * import, which is never a top-level import (the plugin must load even when the
 * package is not resolvable in a unit test).
 */
/**
 * Whether the parent agent is currently executing a turn.
 * Checks `phase.kind` and `status` from the host `Agent` first, then boolean
 * `running`/`busy` hints; unknown shapes return `false` so callers fall back to `followup`.
 *
 * @param {unknown} parent Host agent instance.
 * @returns {boolean} True only when the parent is confirmed to be running a turn.
 */
export function isParentBusy(parent) {
  if (parent === null || typeof parent !== 'object') return false
  const phaseKind = parent.phase?.kind
  if (typeof phaseKind === 'string') return phaseKind !== 'idle' && phaseKind !== 'maintenance'
  if (typeof parent.status === 'string') return parent.status === 'running'
  if (typeof parent.running === 'boolean') return parent.running
  if (typeof parent.busy === 'boolean') return parent.busy
  return false
}

export function createSupervision({
  ctx, config, logger = ctx?.logger, loadLlm = () => import('@deepseek-ai/dsh-llm'),
  supervisionTurnState, listAttentionItems = () => [], isActive = () => true, resolveSessionConfig,
  onChildInactive, getLocale, locale, getStreamActivity,
}) {
  let pendingWarned = false
  const warn = (message) => {
    try {
      logger?.warn?.(message)
    } catch {
      // A logger must never break the timer or a dispatch.
    }
  }
  const loadCreator = createUserMessageLoader({
    loadLlm,
    logger,
    scope: 'supervision',
    disabledReason: 'notices are disabled',
  })

  const localeFor = (parentId) => resolveLocale(
    typeof getLocale === 'function' ? getLocale(parentId) : (getLocale ?? locale),
  )

  /** `ctx.agents.get(id)` returning undefined is the host's "not live" answer. */
  const isParentAlive = (parentId) => ctx?.agents?.get?.(parentId) !== undefined
  const isChildAlive = (childId) => ctx?.agents?.get?.(childId) !== undefined

  /**
   * The child's own session log. `Session.log` is the append-only event array
   * (`seq`, `time`, `type`, `data`); the supervisor reads it directly, which
   * costs no model tokens.
   */
  const readEvents = (childId) => {
    const session = ctx?.sessions?.get?.(childId)
    if (session === undefined || session === null) throw new Error(`no live session for child ${childId}`)
    if (!Array.isArray(session.log)) throw new Error(`session ${childId} has no readable event log`)
    return session.log
  }

  /**
   * Whether the parent already has an undelivered supervision notice. The inbox
   * projection state is `{ 'next-turn': Message[], 'next-step': Message[] }`;
   * its shape is not a declared public API, so every failure here is swallowed:
   * returning false risks one duplicate notice, while throwing would make the
   * supervisor treat every parent as always pending.
   */
  const hasPendingNotice = (parentId) => {
    const parent = ctx?.agents?.get?.(parentId)
    if (parent === undefined || parent === null) return false
    try {
      if (parent.inbox !== null && typeof parent.inbox === 'object') {
        return [parent.inbox.nextTurn, parent.inbox.nextStep].some((bucket) =>
          Array.isArray(bucket) && bucket.some(isSupervisionMessage))
      }
      const stateOf = ctx?.sessionProjections?.stateOf
      if (typeof stateOf !== 'function') throw new Error('sessionProjections.stateOf is unavailable')
      const state = stateOf.call(ctx.sessionProjections, parent.session, 'inbox')
      if (state === undefined || state === null) throw new Error('the inbox projection returned no state')
      for (const bucket of ['next-turn', 'next-step']) {
        const pending = state[bucket]
        if (!Array.isArray(pending)) continue
        for (const message of pending) {
          if (isSupervisionMessage(message)) return true
        }
      }
      return false
    } catch (error) {
      if (!pendingWarned) {
        pendingWarned = true
        warn(`orchestrator: supervision: cannot read the parent inbox; duplicate notices are possible: ${messageOf(error)}`)
      }
      return false
    }
  }

  /**
   * Queue one supervision notice on the parent: `inject` into `next-step` with
   * single-slot merging while the parent is busy, otherwise `followup` (retry
   * always uses `followup`; never `steer` a running user turn). A missing parent is final
   * (`parent-gone`); a missing `@deepseek-ai/dsh-llm` is not fatal: return
   * `unavailable` so the supervisor logs it and keeps the notice budget.
   *
   * `kind` is the durable `source.kind` the notice carries. Supervision keeps its own
   * kind, because `hasPendingNotice` looks for exactly that kind in the parent inbox;
   * the retry policy uses a second one, so neither ever reads the other's queue.
   */
  const pendingNoticeMeta = new Map()
  const noticeOwners = new Map()
  const claimedNotices = new Map()
  const retainedNoticeAgents = new WeakMap()
  const reconcileScheduled = new Set()
  let noticeCreator
  const hasActiveSupervisionTurn = (parentId) => {
    const parent = ctx?.agents?.get?.(parentId)
    return supervisionTurnState?.hasActiveParent(parentId) === true ||
      claimedNotices.has(parent) || retainedNoticeAgents.has(parent)
  }
  const liveRowIds = (ids) => ids.filter((id) => supervisor.has(id) && isChildAlive(id))
  const liveNoticeIds = (_message, ids, _parentId) => liveRowIds(ids)
  const inboxMessages = (parent) => [parent?.inbox?.nextTurn, parent?.inbox?.nextStep]
    .flatMap((bucket) => Array.isArray(bucket) ? bucket : [])

  /** Claimed and in-flight notices stay owned across every downstream await. */
  const pruneNoticeMeta = () => {
    for (const [id, meta] of pendingNoticeMeta) {
      if (noticeOwners.has(id)) continue
      const parent = ctx?.agents?.get?.(meta.parentId)
      if (parent === undefined || (parent.inbox && !inboxMessages(parent).some((message) => message.id === id))) {
        pendingNoticeMeta.delete(id)
      }
    }
    // Bound only unowned old-host metadata; active owners must never lose their rows.
    for (const id of pendingNoticeMeta.keys()) {
      if (pendingNoticeMeta.size <= 256) break
      if (!noticeOwners.has(id)) pendingNoticeMeta.delete(id)
    }
  }

  const ownNotice = (id) => noticeOwners.set(id, (noticeOwners.get(id) ?? 0) + 1)
  const releaseNotice = (id) => {
    const remaining = (noticeOwners.get(id) ?? 0) - 1
    if (remaining > 0) noticeOwners.set(id, remaining)
    else noticeOwners.delete(id)
  }

  /** The synchronous public claimed event bridges claim -> pre-step without a timer. */
  const claimNotice = ({ agent, message, turn } = {}) => {
    if (!agent || isDelegatedChild(agent) || !isSupervisionMessage(message) || !pendingNoticeMeta.has(message.id)) return
    let claims = claimedNotices.get(agent)
    if (claims === undefined) claimedNotices.set(agent, claims = new Map())
    if (claims.has(message.id)) return
    claims.set(message.id, turn)
    ownNotice(message.id)
  }

  /** Also release claims when another hook rejects before our pre-step ever runs. */
  const releaseClaimedNotices = (agent, turn, ids) => {
    const claims = claimedNotices.get(agent)
    if (claims === undefined) return
    for (const [id, ownerTurn] of claims) {
      if ((turn !== undefined && ownerTurn !== turn) || (ids !== undefined && !ids.has(id))) continue
      claims.delete(id)
      releaseNotice(id)
    }
    if (claims.size === 0) claimedNotices.delete(agent)
    pruneNoticeMeta()
  }

  /** Transfer pending claims to a counted pre-step owner, including concurrent re-entry. */
  const retainNotices = (payload) => {
    const agent = payload?.agent
    if (!agent || isDelegatedChild(agent)) return
    const ids = new Set((Array.isArray(payload.messages) ? payload.messages : [])
      .filter(isSupervisionMessage).map((message) => message.id).filter((id) => pendingNoticeMeta.has(id)))
    for (const id of ids) ownNotice(id)
    if (ids.size > 0) retainedNoticeAgents.set(agent, (retainedNoticeAgents.get(agent) ?? 0) + 1)
    // Transfer only this batch; another concurrent pre-step may own other claims in the same turn.
    releaseClaimedNotices(agent, payload.turn, ids)
    let released = false
    return () => {
      if (released) return
      released = true
      for (const id of ids) releaseNotice(id)
      if (ids.size > 0) {
        const remaining = (retainedNoticeAgents.get(agent) ?? 0) - 1
        if (remaining > 0) retainedNoticeAgents.set(agent, remaining)
        else retainedNoticeAgents.delete(agent)
      }
      pruneNoticeMeta()
    }
  }

  /** Rebuild from the original rows, so a partial settlement never leaves stale text. */
  const buildNotice = (createMessage, parentId, ids, text, meta = {}) => {
    const rowsByChildId = meta.rowsByChildId ?? new Map((meta.rows ?? []).map((row) => [row.childId, { ...row }]))
    const composeMeta = { ...meta.composeMeta }
    composeMeta.locale ??= localeFor(parentId)
    const rows = ids.map((childId) => rowsByChildId.get(childId) ?? { childId })
    const body = text ?? composeNotice(rows, composeMeta)
    const message = createMessage({
      content: [{ type: 'text', text: body }],
      source: { kind: SUPERVISE_SOURCE_KIND, form: 'notice', senderSessionId: ids[0], childIds: [...ids] },
    })
    return { message, meta: { parentId, rowsByChildId, composeMeta } }
  }

  /** Reuse the original rows and timestamp; old notices fall back to live log summaries. */
  const noticeMetaFor = (message, ids, parentId) => {
    const saved = pendingNoticeMeta.get(message.id)
    if (saved !== undefined) return saved
    const now = Date.now()
    const cfg = liveConfig(parentId)
    const rows = ids.map((childId) => {
      try {
        const streamActivity = typeof getStreamActivity === 'function' ? getStreamActivity(childId) : undefined
        return { childId, ...summarize(readEvents(childId), { now, ...(streamActivity !== undefined && { streamActivity }) }) }
      } catch {
        return { childId }
      }
    })
    return {
      parentId, rows,
      composeMeta: {
        now, locale: localeFor(parentId),
        reasoningExcerptTokens: cfg.reasoningSummaryEnabled ? cfg.reasoningSummaryMaxTokens : 0,
        collaborative: cfg.collaborative === true,
      },
    }
  }

  /** Claimed notices retain their id so downstream handlers cannot reintroduce old text. */
  const rebuildNotice = (message, ids, parentId) => {
    const createMessage = noticeCreator ?? ((input) => ({ ...message, ...input }))
    const updated = buildNotice(createMessage, parentId, ids, undefined, noticeMetaFor(message, ids, parentId))
    const rebuilt = { ...updated.message, id: message.id ?? updated.message.id }
    if (pendingNoticeMeta.has(message.id)) pendingNoticeMeta.set(rebuilt.id, updated.meta)
    return rebuilt
  }

  /** Collapse multiple leftover supervision notes in `next-step` into one merged slot. */
  const collapseNextStepNotices = (parent, parentId) => {
    const bucket = Array.isArray(parent?.inbox?.nextStep) ? parent.inbox.nextStep : []
    const notices = bucket.filter(isSupervisionMessage)
    if (notices.length < 2 || typeof parent?.inbox?.replace !== 'function' || typeof parent?.inbox?.remove !== 'function') return false
    const ids = [...new Set(notices.flatMap((message) => getSupervisionChildIds(message)))]
    const head = notices[0]
    const rebuilt = rebuildNotice(head, ids, parentId)
    let retry = parent.inbox.replace(head.id, rebuilt) === false
    for (const extra of notices.slice(1)) {
      const stillQueued = Array.isArray(parent.inbox.nextStep) && parent.inbox.nextStep.some((item) => item?.id === extra.id)
      if (!stillQueued) continue
      if (parent.inbox.remove(extra.id) === false) retry = true
      else if (!noticeOwners.has(extra.id)) pendingNoticeMeta.delete(extra.id)
    }
    return retry
  }

  /** One pass reports races; only a bounded microtask chain may retry a failed mutation. */
  const reconcileInbox = (parentId) => {
    const parent = ctx?.agents?.get?.(parentId)
    let retry = false
    for (const message of inboxMessages(parent).filter(isSupervisionMessage)) {
      const originalIds = getSupervisionChildIds(message)
      const ids = liveNoticeIds(message, originalIds, parentId)
      if (ids.length === originalIds.length && ids.length > 0) continue
      if (ids.length > 0 && typeof parent.inbox.replace !== 'function') continue
      const updated = ids.length > 0 ? rebuildNotice(message, ids, parentId) : undefined
      const result = updated === undefined
        ? parent.inbox.remove?.(message.id)
        : parent.inbox.replace(message.id, updated)
      if (result === false) {
        retry = true
        continue
      }
      if (updated === undefined && !noticeOwners.has(message.id)) pendingNoticeMeta.delete(message.id)
    }
    if (collapseNextStepNotices(parent, parentId)) retry = true
    pruneNoticeMeta()
    return retry
  }

  /** Deliver a supervision notice to `next-step` via `inject`, merging an existing slot in place. */
  const deliverNextStepNotice = (parent, parentId, message, noticeMeta, ids, createMessage) => {
    const nextStep = Array.isArray(parent?.inbox?.nextStep) ? parent.inbox.nextStep : []
    const existing = nextStep.filter(isSupervisionMessage)
    if (existing.length === 0 || typeof parent.inbox?.replace !== 'function') {
      if (message.id !== undefined) pendingNoticeMeta.set(message.id, noticeMeta)
      parent.inject(message)
      return
    }
    const rowsByChildId = new Map()
    for (const item of existing) {
      const saved = pendingNoticeMeta.get(item.id)?.rowsByChildId
      if (saved instanceof Map) for (const [key, row] of saved) rowsByChildId.set(key, row)
    }
    if (noticeMeta?.rowsByChildId instanceof Map) {
      for (const [key, row] of noticeMeta.rowsByChildId) rowsByChildId.set(key, row)
    }
    const existingIds = existing.flatMap((item) => liveNoticeIds(item, getSupervisionChildIds(item), parentId))
    const mergedIds = [...new Set([...ids, ...existingIds])]
    const merged = buildNotice(createMessage, parentId, mergedIds, undefined, {
      rowsByChildId, composeMeta: noticeMeta?.composeMeta,
    })
    const target = existing[0]
    const rebuilt = { ...merged.message, id: target.id ?? merged.message.id }
    const replaced = parent.inbox.replace(target.id, rebuilt)
    if (replaced === false) {
      if (message.id !== undefined) pendingNoticeMeta.set(message.id, noticeMeta)
      parent.inject(message)
      return
    }
    pendingNoticeMeta.set(rebuilt.id, merged.meta)
    for (const extra of existing.slice(1)) {
      if (typeof parent.inbox.remove !== 'function') break
      const stillQueued = Array.isArray(parent.inbox.nextStep) && parent.inbox.nextStep.some((item) => item?.id === extra.id)
      if (!stillQueued) continue
      if (parent.inbox.remove(extra.id) !== false && !noticeOwners.has(extra.id)) pendingNoticeMeta.delete(extra.id)
    }
  }

  /** Inbox mutation must run outside the synchronous session/event publish stack. */
  const scheduleReconcileInbox = (parentId, attempt = 0) => {
    if (!isActive() || typeof parentId !== 'string' || reconcileScheduled.has(parentId)) return
    reconcileScheduled.add(parentId)
    queueMicrotask(() => {
      reconcileScheduled.delete(parentId)
      if (!isActive()) return
      try {
        if (reconcileInbox(parentId) && attempt < 2) scheduleReconcileInbox(parentId, attempt + 1)
      } catch (error) {
        warn(`orchestrator: supervision: cannot reconcile the parent inbox: ${messageOf(error)}`)
      }
    })
  }

  const deliverAs = async (kind, parentId, text, childIds, meta, checkQueue) => {
    if (!isActive()) return 'unavailable'
    const parent = ctx?.agents?.get?.(parentId)
    if (parent === undefined || parent === null) return 'parent-gone'
    // The dynamic import is not retried once it failed: the supervisor reschedules
    // without spending the child's budget, and one warning is enough.
    const createMessage = await loadCreator()
    if (createMessage === undefined || !isActive()) return 'unavailable'
    noticeCreator = createMessage

    if (ctx?.agents?.get?.(parentId) !== parent) return 'parent-gone'
    let message
    let noticeMeta
    let liveIds = []
    if (kind === SUPERVISE_SOURCE_KIND) {
      const rowsByChildId = new Map((meta?.rows ?? []).map((row) => [row.childId, { ...row }]))
      const originalIds = getSupervisionChildIds({ source: { childIds } })
      const ids = liveRowIds(originalIds)
      if (ids.length === 0) return 'stale'
      liveIds = ids
      const notice = buildNotice(createMessage, parentId, ids, ids.length === originalIds.length ? text : undefined, {
        rowsByChildId, composeMeta: meta?.composeMeta,
      })
      message = notice.message
      noticeMeta = notice.meta
    } else {
      const source = { kind, form: 'notice' }
      if (Array.isArray(childIds) && typeof childIds[0] === 'string') source.senderSessionId = childIds[0]
      message = createMessage({ content: [{ type: 'text', text }], source })
    }
    const skip = checkQueue?.()
    if (skip !== undefined) return skip
    const hitchhike = kind === SUPERVISE_SOURCE_KIND && isParentBusy(parent) && typeof parent.inject === 'function'
    try {
      if (hitchhike) {
        deliverNextStepNotice(parent, parentId, message, noticeMeta, liveIds, createMessage)
        scheduleReconcileInbox(parentId)
      } else {
        // Register identity before followup can synchronously publish a claim.
        if (noticeMeta !== undefined && message.id !== undefined) pendingNoticeMeta.set(message.id, noticeMeta)
        parent.followup(message)
      }
    } catch (error) {
      pendingNoticeMeta.delete(message.id)
      throw error
    }
    pruneNoticeMeta()
    try {
      const flushed = await ctx?.sessions?.flush?.(parent.session)
      if (flushed === false) warn('orchestrator: supervision: the notice was queued but session flush did not acknowledge it')
    } catch (error) {
      warn(`orchestrator: supervision: the notice was queued but session flush failed: ${messageOf(error)}`)
    }
    return 'queued'
  }

  const deliver = (parentId, text, childIds, meta) => deliverAs(SUPERVISE_SOURCE_KIND, parentId, text, childIds, meta)

  /** The retry notice: same delivery, its own `source.kind`. */
  const deliverRetry = (parentId, text, childIds) => deliverAs(RETRY_SOURCE_KIND, parentId, text, childIds)

  const liveConfig = (parentId) => {
    const effective = resolveSessionConfig?.(parentId)
    return {
      enabled: configValue(config, 'superviseEnabled', true) !== false,
      intervalSeconds: effective?.superviseIntervalSeconds ?? configValue(config, 'superviseIntervalSeconds', 600),
      maxNoticesPerChild: effective?.superviseMaxNoticesPerChild ?? configValue(config, 'superviseMaxNoticesPerChild', 3),
      unlimited: effective?.superviseUnlimited ?? (configValue(config, 'superviseUnlimited', false) === true),
      reasoningSummaryEnabled: effective?.superviseReasoningSummaryEnabled ?? (configValue(config, 'superviseReasoningSummaryEnabled', false) === true),
      reasoningSummaryMaxTokens: effective?.superviseReasoningSummaryMaxTokens ?? configValue(config, 'superviseReasoningSummaryMaxTokens', REASONING_SUMMARY.fallback),
      collaborative: effective?.mainAgentCollaborationEnabled ?? (configValue(config, 'mainAgentCollaborationEnabled', false) === true),
      notifyOnNoProgress: configValue(config, 'superviseNotifyOnNoProgress', false) === true,
    }
  }

  const supervisor = createSupervisor({
    config: liveConfig,
    getLocale: localeFor,
    now: () => Date.now(),
    isParentAlive,
    isChildAlive,
    readEvents,
    hasPendingNotice,
    hasActiveSupervisionTurn,
    listAttentionItems,
    deliver: (parentId, text, childIds, meta) => deliverAs(SUPERVISE_SOURCE_KIND, parentId, text, childIds, meta, () =>
      hasPendingNotice(parentId) || hasActiveSupervisionTurn(parentId) ? 'already-pending' : undefined),
    ...(typeof onChildInactive === 'function' && { onChildInactive }),
    ...(typeof getStreamActivity === 'function' && { getStreamActivity }),
    logger,
  })

  /**
   * The highest `seq` in the child's log right now. A cold-resumed worker re-enters the
   * registry with this as its baseline, so its pre-interrupt history is not summarised
   * again as new activity. An unreadable log is simply "no baseline".
   */
  const headSeq = (childId) => {
    let head = 0
    try {
      for (const event of readEvents(childId)) {
        const seq = event?.seq
        if (typeof seq === 'number' && Number.isFinite(seq) && seq > head) head = seq
      }
    } catch {
      return 0
    }
    return head
  }

  return {
    supervisor, isParentAlive, isChildAlive, readEvents, headSeq, hasPendingNotice,
    deliver, deliverRetry, rebuildNotice, liveNoticeIds, scheduleReconcileInbox, pendingNoticeMeta,
    claimNotice, releaseClaimedNotices, retainNotices,
  }
}

/**
 * The `onStarted` callback for the delegate tool: register the child, and drop
 * it once its receipt settles (either way). `onResumed` re-arms that same child when a
 * `send_message` cold resume recreates it. Exported for the same reason as
 * `createSupervision` — a plain recording object is enough to test it.
 */
export function createSupervisionHooks(supervisor, { headSeq, retry, scheduleReconcileInbox } = {}) {
  const activeParents = new Map()
  const forget = (childId) => {
    try {
      supervisor.forget(childId)
      const parentId = activeParents.get(childId) ?? dispatched.get(childId)?.parentId
      activeParents.delete(childId)
      if (parentId !== undefined) scheduleReconcileInbox?.(parentId)
    } catch {
      // A registry failure here cannot affect the dispatch either.
    }
  }

  /**
   * The children this plugin dispatched itself, oldest first. Only these may be re-armed
   * by a cold resume: the host's own `subagent` tool also creates delegated children, and
   * they never entered supervision, so resuming one must not start a timer on it. The map
   * is bounded because a long-lived host never reports a worker gone for good.
   */
  const dispatched = new Map()
  const MAX_DISPATCHED = 128
  const remember = (childId, record) => {
    dispatched.delete(childId)
    dispatched.set(childId, record)
    while (dispatched.size > MAX_DISPATCHED) {
      const oldest = dispatched.keys().next().value
      dispatched.delete(oldest)
    }
  }

  const baselineOf = (childId) => {
    try {
      const value = typeof headSeq === 'function' ? headSeq(childId) : undefined
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
    } catch {
      return 0
    }
  }

  return {
    onStarted(parent, started, args, write) {
      const childId = started?.childId
      const parentId = parent?.id
      if (typeof childId !== 'string' || typeof parentId !== 'string') return
      const scope = write === undefined ? {} : { writeScope: write.entries, readOnly: write.readOnly, cwd: write.cwd }
      remember(childId, { parentId, label: args?.description, scope })
      activeParents.set(childId, parentId)
      // The retry policy keys on the same record: a child this plugin did not dispatch is
      // never retried, so the host's own `subagent` children stay untouched.
      try {
        retry?.track?.(childId, {
          parentId, label: args?.description,
          ...(args?.activeRoute !== undefined && { activeRoute: args.activeRoute }),
          ...(args?.routeSource !== undefined && { routeSource: args.routeSource }),
        })
      } catch {
        // A retry bookkeeping failure cannot affect the dispatch.
      }
      try {
        supervisor.track({ childId, parentId, label: args?.description, startedAt: Date.now(),
          ...(started.runId && { runId: started.runId }), ...scope })
      } catch {
        // Still subscribe to the receipt below: an untracked child is harmless.
      }
      const settled = started?.result
      if (settled !== null && typeof settled === 'object' && typeof settled.then === 'function') {
        try {
          settled.then(() => forget(childId), () => forget(childId))
        } catch {
          // A hostile thenable must not break the dispatch.
        }
      }
    },

    /**
     * A cold resume is a fresh activation of a worker the receipt once released, so the
     * registry has no entry for it any more. Re-arm it from the dispatch record (the host
     * gives no `result` here, so cleanup falls back to the liveness, budget and parent
     * rules inside the supervisor). A child this plugin never dispatched, or one already
     * tracked, is left alone — a repeated event must not restart the clock or the budget.
     */
    onResumed(agent) {
      const childId = agent?.id
      if (typeof childId !== 'string' || childId === '') return
      const record = dispatched.get(childId)
      if (record === undefined) return
      try {
        if (typeof supervisor.has === 'function' && supervisor.has(childId)) return
      } catch {
        // An unreadable registry means "no entry"; re-tracking is idempotent anyway.
      }
      try {
        activeParents.set(childId, record.parentId)
        supervisor.track({
          childId,
          parentId: record.parentId,
          label: record.label,
          startedAt: Date.now(),
          resumed: true,
          sinceSeq: baselineOf(childId),
          ...record.scope,
        })
      } catch {
        // Supervision is best-effort; the resumed worker still runs without it.
      }
    },

    forget,
  }
}
