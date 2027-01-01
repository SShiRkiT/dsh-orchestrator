import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { createStageRuns } from './stage-runs.js'
import { existsSync } from 'node:fs'
import z from '@deepseek-ai/schemastery'
import * as dshTools from '@deepseek-ai/dsh-tools'

import {
  DELEGATE_STATUS_TOOL_NAME, DELEGATE_TOOL, LIMITS, ORCHESTRATE_TOOL, disabledToolMessage,
} from './api.js'
import { createBatchJobs } from './batch-jobs.js'
import { createBatchResults } from './batch-results.js'
import { createCatalogPublisher } from './catalog.js'
import { checkCollaborationWrite } from './collaboration.js'
import { createDelegateStatusTool } from './delegate-status.js'
import {
  createDelegateTool, readOnlyNotice, validateDispatchIsolation, validateDispatchWrite, worktreeFailure,
  worktreeDetails, worktreePromptNote,
} from './delegate.js'
import { createSupervisionTurnState, installGate, isDelegatedChild, isDispatchTool } from './gate.js'
import {
  createHostLocaleResolver, currentLocaleScope, isEnglish, normalizeLocale, pickLocale, runWithLocale,
} from './locale.js'
import {
  createSupervision, createSupervisionHooks, createSupervisionPreStep,
  createSwitchPreStep, createTodoSnapshotTracker, createUserMessageLoader, isParentBusy, isRuntimeContext,
} from './supervision-inbox.js'
import { createWakeTracker } from './wake-tracker.js'
export {
  createSupervision, createSupervisionHooks, createSupervisionPreStep,
  createSwitchPreStep, createTodoSnapshotTracker,
}
import { createOrchestrateTool } from './orchestrate.js'
import { createReadIndex, PEER_CONSULT_SOURCE_KIND } from './read-index.js'
import { isDispatchProfile, isRetired, isReuseCompatible } from './reuse-policy.js'
import { archived, archivedNotice, idleDeadline } from './idle-archive.js'
import { registerRootPromptContext } from './root-prompt-context.js'
import { RETRY_SOURCE_KIND, createRetry, createWakeupSuppressor } from './retry.js'
import {
  RESTART_RECONCILE_SOURCE_KIND, createActionLedger, createRestartReconcilePreStep,
  evaluateWakeupGate, inspectHostChildState, makeResumeActionKey,
  makeSettleActionKey, readSessionEvents, reconcileOnStartup,
} from './reconcile.js'
import {
  detectSwallowedReport, fallbackTurnFromLastMessage, formatChildTurnResult, indexChildTurns,
} from './turn-log-index.js'
import { createSessionGovernanceReader } from './session-governance.js'
import { createSessionTools, mountSessionToolsRemote, rootSessionIdOf } from './session-tools.js'
import {
  AUTO_RETRY_MAX_ATTEMPTS, CONFIG_DEFAULTS, FALLBACK_MODES, INTERVAL, PATROL_COUNT, REASONING_SUMMARY,
  POLICY_DEFAULTS, RECOVERY_DEFAULTS, REUSE_POLICIES,
} from './session-codecs.js'
import { createStateStore } from './state-store.js'
import { createStreamActivityTracker } from './stream-activity.js'
import { normalizeScope } from './write-scope.js'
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
import {
  CONFIG_UPDATE_SOURCE_KIND,
  createImmediateConfigNotices,
  extractPromptPolicySnapshot,
} from './immediate-config-notice.js'
import { SWITCH_SOURCE_KIND, createSwitchNotices } from './switch-notice.js'
import { createTurnConfigFreeze } from './turn-config-freeze.js'
import { createDispatchTimeline } from './timeline.js'
import { appendHandoffReminder, createTurnControl, isHandoffReminded } from './turn-control.js'
import { DEFAULT_ALLOWED_TOOLS, installToolSurface } from './tool-surface.js'
import {
  configValue, isDispatchEnabled, normalizeReasoningEffort,
  resolveDefaultWorkerRoute, resolveEffectiveAgentPreset, workerAgentPresetFromConfig,
} from './worker.js'
import { createWriteLeases, validateWriteScopeInput } from './write-lease.js'
import { formatWorktreeError, leaseFailure, releaseWriteScope, writeScopeFailure, writeScopeNotice } from './write-scope-tool.js'
import { createWorktreeManager, isWorktreeLockedRecord, probeGitRepo } from './worktree.js'
import { createWorktreeReviewContext } from './worktree-review-context.js'
import { createPersistentWorktreeTool } from './worktree-tool.js'
import {
  createWorkspaceModelRouting, resolveBoundFallbackChain,
  sanitizeFallbackRoutes, sanitizeScenarioRoutingEntries,
} from './workspace-model-routing.js'
import { classifyStageResult, createStagePatrol } from './batch-reuse.js'

const defineTool = dshTools.defineTool
const hostCompileParameters = typeof dshTools.parameterSchemaSpecToJsonSchema === 'function'
  ? dshTools.parameterSchemaSpecToJsonSchema
  : undefined

export { WORKTREE_REVIEW_SOURCE_KIND } from './worktree-review-context.js'

export {
  CONFIG_UPDATE_SOURCE_KIND,
  DEFAULT_ALLOWED_TOOLS,
  RESTART_RECONCILE_SOURCE_KIND,
  SUPERVISE_SOURCE_KIND,
  SWITCH_SOURCE_KIND,
}

export const name = '@sshirkit/dsh-orchestrator'

/**
 * Services used here: inbox projection state, the tool registry, the subagent
 * service, and the live agent/session registries the supervision adapters read.
 */
export const inject = ['sessionProjections', 'tools', 'subagents', 'agents', 'sessions']

/**
 * Every field is volatile so a switch or settings card can rewrite it without
 * editing the profile file. `enabled` and `allowedTools` are read live by the guard,
 * so the switch and the whitelist reach conversations that are already open. The worker
 * reasoning effort is read on every delegation, so it applies from the next `delegate` call.
 */
export const Config = z.object({
  /** Gate dispatch and governance tools by the root session's effective switch. */
  enabled: z.boolean().default(CONFIG_DEFAULTS.enabled).volatile(),
  mainAgentCollaborationEnabled: z.boolean().default(POLICY_DEFAULTS.mainAgentCollaborationEnabled).volatile(),
  childReusePolicy: (z.union?.([...REUSE_POLICIES]) ?? z.string()).default(POLICY_DEFAULTS.childReusePolicy).volatile(),
  childIdleTimeoutMinutes: (z.natural?.() ?? z.number())
    .min(LIMITS.childIdleTimeoutMinutes.min).max(LIMITS.childIdleTimeoutMinutes.max).step(1)
    .default(LIMITS.childIdleTimeoutMinutes.default).volatile(),
  worktreeIsolationEnabled: z.boolean().default(CONFIG_DEFAULTS.worktreeIsolationEnabled)
    .description('Enable isolated Git worktree execution for writable tasks by default (per item in orchestrate); non-Git directories use the shared workspace.')
    .volatile(),
  deleteWorktreeAfterMerge: z.boolean().default(POLICY_DEFAULTS.deleteWorktreeAfterMerge)
    .description('Delete the isolated worktree directory and branch automatically after merge; off by default to keep it aligned for reuse until explicit cleanup.')
    .volatile(),
  peerReadOnlyConsultEnabled: z.boolean().default(CONFIG_DEFAULTS.peerReadOnlyConsultEnabled).volatile(),
  /** Only newly created delegates may inherit parent conversation history recorded before dispatch. */
  delegateInheritContextEnabled: z.boolean().default(CONFIG_DEFAULTS.delegateInheritContextEnabled).volatile(),
  /** Apply prompt/tool-schema config changes mid-turn (Mode A) instead of deferring to turn end (Mode C). */
  immediateConfigApply: z.boolean().default(CONFIG_DEFAULTS.immediateConfigApply).volatile(),
  /**
   * The only tool whitelist there is. Whitelist-driven: only the names listed here stay
   * available to the main agent, and every other host, MCP or plugin tool is automatically
   * hidden and blocked. The unconfigured list also includes registered native Team tools.
   *
   * That is only the default: the panel may check any tool the host offers.
   * The surface hides unlisted tools; a guard additionally refuses every name that is
   * not listed at execution time, which is what stops scope-local tools such as the native
   * `subagent` (registered in the agent's own scope). Read on
   * every gated call, so a panel change applies to open conversations.
   */
  allowedTools: z
    .array(z.string())
    // Schemastery arrays default to []; retain the distinction between missing and explicitly empty.
    .default(undefined)
    .description(
      'Explicit main-agent whitelist. Omit to use the shipped list plus available Team tools. ' +
        'An empty list disables all whitelist entries; any other tool such as subagent runs once listed.'
    )
    .volatile(),
  /**
   * Optional reasoning effort for the official default worker route. Empty leaves the effort
   * out so the selected model resolves its own default.
   */
  workerReasoningEffort: z.string().default('').volatile(),
  /** 6A stage 2: allow layered fallback from the route bound to each dispatch source. */
  workerFallbackEnabled: z.boolean().default(RECOVERY_DEFAULTS.workerFallbackEnabled).volatile(),
  workerFallbackMode: (z.union?.([...FALLBACK_MODES]) ?? z.string()).default(RECOVERY_DEFAULTS.workerFallbackMode).volatile(),
  workerFallbackRoutes: z
    .array(z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string().default('') }))
    .default([])
    .volatile(),
  /** 6A stage 1: same-model retry on transient request errors (0 disables, max 3). */
  autoRetryEnabled: z.boolean().default(RECOVERY_DEFAULTS.autoRetryEnabled).volatile(),
  autoRetryMaxAttempts: z.number().min(AUTO_RETRY_MAX_ATTEMPTS.min).max(AUTO_RETRY_MAX_ATTEMPTS.max).step(1).default(AUTO_RETRY_MAX_ATTEMPTS.fallback).volatile(),
  /** Optional subagent agentPreset. Empty inherits the main agent's preset. */
  workerAgentPreset: z.string().default(CONFIG_DEFAULTS.workerAgentPreset).volatile(),
  /** Whether custom scenario-based subagent model routing is enabled globally. */
  scenarioRoutingEnabled: z.boolean().default(CONFIG_DEFAULTS.scenarioRoutingEnabled).volatile(),
  /** Global custom scenario routing table for subagent dispatch. */
  scenarioRoutingEntries: z
    .array(
      z.object({
        scenario: z.string(),
        scenarioLabel: z.string().default(''),
        provider: z.string(),
        model: z.string(),
        reasoningEffort: z.string().default(''),
        agentPreset: z.string().default(''),
        /** Per-entry switch; unset inherits the global scenario switch. */
        enabled: z.boolean().default(true),
        /** Omitted inherits workerFallbackRoutes, an explicit [] means no fallback. */
        fallbackRoutes: z
          .array(z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string().default('') }))
          .default(undefined),
      }),
    )
    .default([])
    .volatile(),
  /**
   * Supervision of long-running `delegate` children and active background batch
   * stages. Every field is volatile and read again on each scan, so a settings
   * change applies without a restart. Foreground `orchestrate` workers are not
   * registered here because their parent still waits inside the tool call;
   * official background stages are registered by `stagePatrol` instead.
   */
  superviseEnabled: z.boolean().default(true).volatile(),
  /** How long a child may run before its parent is woken with one summary notice, in seconds. */
  superviseIntervalSeconds: z.number().min(INTERVAL.min).max(INTERVAL.max).step(1).default(INTERVAL.fallback).volatile(),
  /** Notices allowed per child; 0 turns supervision off unless superviseUnlimited is on. */
  superviseMaxNoticesPerChild: z.number().min(PATROL_COUNT.min).max(PATROL_COUNT.max).step(1).default(PATROL_COUNT.fallback).volatile(),
  /** Ignore the notice cap and keep supervising until the child stops, delivers, or ends. */
  superviseUnlimited: z.boolean().default(CONFIG_DEFAULTS.superviseUnlimited).volatile(),
  /** Include live thinking excerpts in supervision and delegate_status output. */
  superviseReasoningSummaryEnabled: z.boolean().default(CONFIG_DEFAULTS.superviseReasoningSummaryEnabled).volatile(),
  /** Thinking summary token cap estimated at worst-case tokenization (1–2000). */
  superviseReasoningSummaryMaxTokens: z.number().min(REASONING_SUMMARY.min).max(REASONING_SUMMARY.max).step(1).default(REASONING_SUMMARY.fallback).volatile(),
  /** Also notify when a child produced no new events; off saves a model turn. */
  superviseNotifyOnNoProgress: z.boolean().default(false).volatile(),
  /** Restore only todo/write UI events; never add model history or spend model tokens. */
  restoreTodoOnSupervision: z.boolean().default(true).volatile(),
})

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Queue one plugin-authored turn on a delegated child, cold-resuming it when it is gone.
 * Exported so the adapter can be driven with plain objects instead of a running host.
 *
 * DSH `>= 0.2.2-rc.2` removed the symbol-keyed `dsh.subagent.deliverPrompt` entry; the
 * supported path is the public `subagents.prompt(request, signal)`. Two consequences are
 * accepted deliberately:
 *
 * - `parentId` is no longer used. The old entry needed the exact live sender agent, and
 *   the host used to check that the parent was alive; `prompt()` takes the child session
 *   id only, so a retry still reaches a child whose parent has since gone. The parameter
 *   stays so `createRetry`'s injected `deliverPrompt(parentId, childId, text)` signature
 *   is unchanged.
 * - The host hard-codes `source.kind = 'user'` for this path, so `RETRY_SOURCE_KIND` can
 *   no longer be attached to the prompt. A retry therefore reads as a user turn in the
 *   session log; only `source.rpcId` (the `requestId` below) traces it back.
 */
export async function deliverRetryPrompt(ctx, parentId, childId, text, requestId = randomUUID()) {
  if (typeof ctx?.subagents?.prompt !== 'function') {
    throw new Error('the host does not expose subagents.prompt')
  }
  const receipt = await ctx.subagents.prompt(
    {
      requestId,
      childSessionId: childId,
      delivery: 'queue',
      content: [{ type: 'text', text }],
    },
    new AbortController().signal,
  )
  return receipt?.messageId
}

// Cordis may start the next generation without awaiting an async effect disposer.
// Keep the reservation across module reloads, but never serialize unrelated facilities.
const domainOwnersKey = Symbol.for('@sshirkit/dsh-orchestrator/storage-domain-owners')
const domainOwners = globalThis[domainOwnersKey] ??= new WeakMap()

function reserveDomain(facility) {
  const previous = domainOwners.get(facility)
  let release
  const current = new Promise((resolve) => { release = resolve })
  const tail = Promise.resolve(previous).then(() => current)
  domainOwners.set(facility, tail)
  void tail.then(() => {
    if (domainOwners.get(facility) === tail) domainOwners.delete(facility)
  })
  return { previous, release }
}

export function apply(ctx, config) {
  let facility
  let startupError
  let turnFreeze
  let browserLocale
  const resolveHostLocale = createHostLocaleResolver(ctx, () => browserLocale)
  const setClientLocale = (raw) => {
    const normalized = normalizeLocale(raw)
    if (normalized !== undefined) browserLocale = normalized
    return { locale: resolveHostLocale() }
  }
  const localeFor = (subject) => (
    subject !== undefined && turnFreeze !== undefined
      ? turnFreeze.localeFor(subject)
      : (currentLocaleScope() ?? resolveHostLocale())
  )
  const t = (zhText, enText, subject) => pickLocale(localeFor(subject), zhText, enText)
  try {
    facility = ctx.get?.('storageDomain')
  } catch (error) {
    startupError = error
  }
  const hasStorage = typeof facility?.open === 'function'
  const stateStore = createStateStore({ facility, logger: ctx.logger })
  // Batch results use their own plugin-private domain on the same storageDomain facility.
  // The store opens lazily on first use; without a real facility it keeps its memory mode.
  const batchResults = createBatchResults({ facility: hasStorage ? facility : undefined, logger: ctx.logger })
  const batchJobs = createBatchJobs({
    // Optional Cordis services are not injected properties. Never invoke an uninjected getter.
    jobs: () => ctx.get?.('jobs') ?? Object.getOwnPropertyDescriptor(ctx, 'jobs')?.value,
    logger: ctx.logger,
    getLocale: localeFor,
  })
  const actionLedger = createActionLedger({ store: stateStore })
  const domainReservation = hasStorage ? reserveDomain(facility) : undefined
  const startupAbort = new AbortController()
  const lifecycleQueue = []
  const pendingEnds = new Set()
  const endIdentity = (childId, parentId, runId) => JSON.stringify([childId, parentId, runId])
  const producerDisposers = []
  const listenerDisposers = []
  let disposing = false
  let restoring = hasStorage
  let bufferingLifecycle = hasStorage
  let readyPromise
  let disposePromise
  const supervisionTurnState = createSupervisionTurnState()
  const streamActivity = createStreamActivityTracker()
  const supervision = createSupervision({
    ctx, config, supervisionTurnState,
    isActive: () => !disposing, resolveSessionConfig: (parentId) => sessionTools.resolveSessionConfig(parentId),
    getLocale: localeFor,
    getStreamActivity: (childId) => streamActivity.get(childId),
    /** U4: a managed child died after an abnormal turn end; cache the diagnosis for retry and persist it. */
    onChildInactive(entry, diagnosis) {
      const turnEnd = diagnosis?.turnEnd
      if (turnEnd === null || typeof turnEnd !== 'object') return
      const childId = entry?.childId
      const parentId = entry?.parentId
      if (typeof childId !== 'string' || typeof parentId !== 'string') return
      retry.recordTurnEnd(childId, turnEnd)
      timeline.recordDiagnostic({
        parentId, childId,
        lastTurnEndKind: turnEnd.kind,
        lastFailureCode: turnEnd.code,
        lastFailureStatus: turnEnd.status,
        lastCancelCause: turnEnd.cancelCause,
      })
      const record = writes.get(childId)
      if (record === undefined || disposing) return
      record.lastTurnEndKind = turnEnd.kind
      record.lastFailureCode = turnEnd.code
      record.lastFailureStatus = turnEnd.status
      record.lastCancelCause = turnEnd.cancelCause
      background(persistDelegate(childId, record).catch(() => {}))
    },
  })
  const writeLeases = createWriteLeases({ getLocale: localeFor })
  const worktrees = createWorktreeManager({ getLocale: localeFor })
  const decorateTimeline = (row) => {
    const tree = row.worktreeId && worktrees.get(row.worktreeId)
    const leaseState = row.leaseState ?? (!row.leaseId ? 'none'
      : writeLeases.get(row.leaseId) ? 'held' : startupError ? 'unknown' : 'released')
    return { ...row, leaseState, ...(tree && tree.parentId === row.parentId && { worktree: tree }) }
  }
  const timeline = createDispatchTimeline({ backing: {
    get(childId) {
      const row = stateStore.getDelegate(childId)
      return row && decorateTimeline(row)
    },
    list: (parentId) => stateStore.listDelegates(parentId).map(decorateTimeline),
  } })
  const worktreeOf = (childId) => worktrees.getByWorktreeOrChild(childId)
  const writes = new Map()
  // Latest in-memory closing report per child, for hosts whose session log is unavailable.
  const lastAssistantMessages = new Map()
  const rememberLastAssistantMessage = (info) => {
    const childId = info?.id
    if (typeof childId !== 'string' || childId === '') return
    const message = info?.lastAssistantMessage
    if (fallbackTurnFromLastMessage(message).length === 0) return
    lastAssistantMessages.delete(childId)
    lastAssistantMessages.set(childId, message)
    while (lastAssistantMessages.size > 256) lastAssistantMessages.delete(lastAssistantMessages.keys().next().value)
  }
  const batchStages = new Map()
  const detachedBatchLeases = new Set()
  const wakeups = new Map()
  const wakeTracker = createWakeTracker({ wakeups, actionLedger })
  const pendingEdits = new Set()
  const reviewContext = createWorktreeReviewContext({
    worktrees, logger: ctx.logger, isDisposing: () => disposing, getLocale: localeFor,
  })
  const settlingChildren = new Set()
  // Children whose idle session is being cold-hydrated only to persist metadata
  // (subagents.selectModel, delegate_status edit, retry fallback). A resume event for
  // one of them is not a real new run and must not invent an attempt or wake action.
  const selectingModelChildren = new Set()
  // Keep recent shared/readonly delegates resumable in memory as well as in persistent hosts.
  const keepWorktreeWrite = (record) => {
    const worktree = record.worktree && worktrees.get(record.worktree.id)
    return Boolean(worktree && worktree.state !== 'discarded' && (worktree.mergeCommit === null || worktree.state === 'synced'))
  }
  const hostRuns = new Map()
  const earlyEnds = new Map()
  const earlyDisposals = new Map()
  const endedRuns = new Set()
  // Cold-restart reconciliation reminders waiting for one effective root pre-step.
  const pendingRestartParents = new Set()
  const restartParentDetails = new Map()
  // 6A: suppress the root's false wake-up only when the failed child was already
  // re-enqueued successfully (same-model retry or a bound fallback route).
  const wakeupSuppressor = createWakeupSuppressor()
  // 3A / U1: the official subagent model selection is the only global default route.
  const getSubagentModelSelection = () => ctx.get?.('subagentModelSelection') ?? ctx.subagentModelSelection
  const getLlm = () => ctx.get?.('llm') ?? ctx.llm
  const resolveDefaultRoute = (_parent, effective) => resolveDefaultWorkerRoute({
    config,
    subagentModelSelection: getSubagentModelSelection(),
    sessionRoute: effective?.workerRoute,
  })

  const warn = (text) => {
    try {
      ctx.logger?.warn?.(`orchestrator: ${text}`)
    } catch {
      // A logger must not break settlement or release.
    }
  }

  /**
   * Resolve the caller's live working directory from the host service, never a stale header.
   *
   * @param {object} target An execution context (`exec`) or payload carrying `agent.session`/`session`.
   * @returns {string | undefined} Trimmed absolute directory, or undefined when unavailable.
   */
  const resolveWorkingDirectory = (target) => {
    let service
    try {
      service = ctx.get?.('workingDirectory') ?? ctx.workingDirectory
    } catch {
      service = ctx.workingDirectory
    }
    if (typeof service?.get !== 'function') return undefined
    const session = target?.agent?.session ?? target?.session
    if (!session) return undefined
    try {
      const cwd = service.get(session)
      return typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : undefined
    } catch {
      return undefined
    }
  }

  const assertActive = () => {
    if (disposing) throw new Error(t('orchestrator: 插件正在卸载', 'orchestrator: plugin is unloading'))
    if (startupError) {
      throw new Error(t(
        `orchestrator: 持久状态未验证；已拒绝操作（${messageOf(startupError)}）`,
        `orchestrator: persistent state is unverified; operation refused (${messageOf(startupError)})`,
      ))
    }
  }
  const persist = async (operation) => {
    try {
      if (await operation === false && !disposing) throw new Error(t('状态写入未确认', 'state write was not acknowledged'))
    } catch (error) {
      startupError ??= error
      warn(t(`持久化失败：${messageOf(error)}`, `persistence failed: ${messageOf(error)}`))
      throw error
    }
  }
  const background = (operation) => { void operation.catch(() => {}) }
  const optionalSessionQuery = () => {
    try { return ctx.get?.('sessionQuery') } catch { return undefined }
  }
  const exportTree = (id) => worktrees.exportRecords().find((row) => row.id === id)
  const putTree = (id) => {
    const row = !disposing && id && exportTree(id)
    return row ? persist(stateStore.putWorktree(row)) : Promise.resolve()
  }
  const putLease = (lease) => {
    const row = !disposing && lease && writeLeases.exportLeases().find((entry) => entry.leaseId === lease.leaseId)
    return row ? persist(stateStore.putLease(row)) : Promise.resolve()
  }
  const deleteLease = (lease) => lease && !disposing
    ? persist(stateStore.deleteLease(lease.leaseId).then(() => true)) : Promise.resolve()
  const persistDelegate = (childId, record, patch = {}, entry = timeline.get(record.parentId, childId)) => {
    if (disposing) return Promise.resolve()
    if (!entry) {
      return Promise.reject(new Error(t(`缺少委派记录 ${childId}`, `missing delegate record ${childId}`, record?.parentId)))
    }
    const acknowledged = timeline.checkpoint(record.parentId, childId)
    return persist(stateStore.putDelegate({
      ...stateStore.getDelegate(childId), ...entry,
      reuseExpiresAt: entry.reuseExpiresAt ?? null,
      childId, parentId: record.parentId, rootSessionId: record.rootSessionId ?? record.parentId,
      cwd: record.cwd ?? entry.cwd, lastWorktreeId: record.lastWorktreeId ?? null,
      worktreeId: record.worktree?.id ?? (record.worktree === null ? null : entry.worktree?.id ?? null),
      ...(record.dispatchProfile && { dispatchProfile: record.dispatchProfile }),
      pendingNextTurn: record.pendingNextTurn ?? null, ...patch,
      wakeActionKey: record.wakeActionKey ?? null,
      retry: retry.exportChildRecord(childId),
      watchCursor: supervision.supervisor.exportCursor(childId),
    })).then(acknowledged)
  }
  const queueLifecycle = (handler) => (payload) => {
    if (disposing) return
    if (bufferingLifecycle) {
      lifecycleQueue.push(() => handler(payload))
      return readyPromise
    }
    return handler(payload)
  }
  const defineReadyTool = (definition) => {
    const tool = defineTool(definition)
    const isLauncher = definition.name === DELEGATE_TOOL || definition.name === ORCHESTRATE_TOOL
    const execute = async (args, exec) => {
        const loc = localeFor(exec?.agent)
        return runWithLocale(loc, async () => {
          if (restoring) await readyPromise
          if (isDispatchTool(definition.name)) {
            const admission = turnFreeze.admissionFor(exec?.agent)
            if (!admission.enabled) throw new Error(disabledToolMessage(definition.name, loc))
          }
          if (disposing || isLauncher) assertActive()
          if (deadlineUpdate) await deadlineUpdate
          const value = await tool.execute(args, exec)
          if (definition.name === DELEGATE_STATUS_TOOL_NAME) turns.status(exec, args, value.details)
          return value
        })
    }
    return Object.defineProperties(Object.create(Object.getPrototypeOf(tool)), {
      ...Object.getOwnPropertyDescriptors(tool),
      execute: { value: execute, enumerable: true, configurable: true, writable: true },
    })
  }
  const treeLockView = (tree) => {
    if (!tree) return { locked: false }
    const locked = isWorktreeLockedRecord(tree) || !tree.worktreePath || !existsSync(tree.worktreePath)
    return {
      locked,
      reason: locked ? t('工作树已合回、关闭或目录已移除。', 'The worktree has been merged, closed, or its directory removed.') : undefined,
      worktreeId: tree.id, state: tree.state,
    }
  }

  const stagedNextTurnOf = (childId) => writes.get(childId)?.pendingNextTurn ?? stateStore.getDelegate(childId)?.pendingNextTurn ?? null

  const worktreeResumeRefusal = (childId) => {
    const bound = worktreeOf(childId)
    const pending = stagedNextTurnOf(childId)
    const movesTarget = Boolean(pending && Object.hasOwn(pending, 'worktreeId') && (pending.worktreeId ?? null) !== (bound?.id ?? null))
    const worktree = movesTarget ? (pending.worktreeId ? worktrees.get(pending.worktreeId) : undefined) : bound
    if (movesTarget && pending.worktreeId && !worktree) {
      const detail = t('目标工作树记录不存在或已被清理。', 'The target worktree record does not exist or has been cleaned up.')
      return `[worktree-child-locked] ${formatWorktreeError('worktree-child-locked', detail, localeFor())}`
    }
    const lock = movesTarget ? treeLockView(worktree) : worktrees.isChildLocked(childId)
    const missing = worktree && (!worktree.worktreePath || !worktree.execCwd ||
      !existsSync(worktree.worktreePath) || !existsSync(worktree.execCwd))
    if (!lock.locked && !missing) {
      if (!movesTarget && worktree && worktree.childId !== childId) {
        return t('[worktree-binding] 历史阶段只供查询，请使用当前代理。', '[worktree-binding] Historical stage is query-only; use the active subagent.')
      }
      return undefined
    }
    const detail = missing && !['merged', 'discarded'].includes(worktree.state)
      ? t('工作树或执行目录已缺失，已拒绝投递以防写入主工作区。', 'Worktree or execution directory is missing; delivery refused to prevent writes to the main workspace.')
      : lock.reason
    return `[worktree-child-locked] ${formatWorktreeError('worktree-child-locked', detail, localeFor())}`
  }

  const stagedGateWorktrees = (childId) => {
    const pending = stagedNextTurnOf(childId)
    if (!pending || !Object.hasOwn(pending, 'worktreeId')) return worktrees
    return { ...worktrees, isChildLocked: () => ({ locked: false }) }
  }

  const closeWrite = (childId, record) => {
    const { attempt, parentId } = record
    if (!attempt) return
    attempt.replacement?.commit?.()
    record.attempt = undefined
    record.releasedLease = attempt.lease
    try {
      if (!record.batchId && record.worktree) {
        record.lastWorktreeId = record.worktree.id
        if (worktrees.get(record.worktree.id)?.state === 'synced') worktrees.reopenForRetry(record.worktree.id)
        const review = worktrees.markReadyForReview(record.worktree.id)
        if (review?.state === 'ready_for_review') reviewContext.remember(parentId, review.id, childId)
        timeline.recordWorktreeState(childId, { parentId, id: record.worktree.id, state: review?.state })
        background(putTree(record.worktree.id))
      }
    } finally {
      if (!record.batchId) {
        releaseWriteScope(writeLeases, attempt.lease)
        if (attempt.lease) timeline.recordLeaseReleased({ childId, parentId, leaseId: attempt.lease.leaseId })
      }
      supervision.scheduleReconcileInbox(parentId)
    }
  }

  const disposeWrite = (childId, record, at = Date.now()) => {
    timeline.recordDisposed({ childId, parentId: record.parentId, at })
    closeWrite(childId, record)
    if (!record.batchId) background(persistDelegate(childId, record).then(() => deleteLease(record.releasedLease)))
  }

  const nextTurnSettings = (record, { writeScope, readOnly, cwd = record.cwd, worktree = record.worktree } = {}) => {
    const previous = record.pendingNextTurn ?? record
    const mode = readOnly ?? previous.readOnly === true
    const scope = writeScope ?? (mode ? [] : previous.writeScope)
    const checked = validateDispatchWrite({ readOnly: mode, writeScope: scope }, DELEGATE_STATUS_TOOL_NAME)
    if (mode) return { readOnly: true, writeScope: [], entries: [] }
    const normalized = normalizeScope(checked.entries, cwd)
    if (!normalized.ok) throw writeScopeFailure(normalized)
    if (worktree && normalized.outsideWorkspace.length > 0) {
      const sep = isEnglish(localeFor()) ? ', ' : '、'
      throw new Error(t(
        `独立工作树的写作用域须位于子代理执行目录内：${normalized.outsideWorkspace.join(sep)}。`,
        `writeScope for an isolated worktree must stay inside the subagent execution directory: ${normalized.outsideWorkspace.join(sep)}.`,
      ))
    }
    return { readOnly: false, writeScope: [...checked.entries], entries: normalized.entries }
  }

  const sameDirectoryPath = (left, right) => {
    const l = path.resolve(left)
    const r = path.resolve(right)
    return process.platform === 'win32' ? l.toLowerCase() === r.toLowerCase() : l === r
  }

  const workingDirectoryService = () => {
    try { return ctx.get?.('workingDirectory') ?? ctx.workingDirectory } catch { return ctx.workingDirectory }
  }

  const liveCwdOf = (service, agent) => {
    if (!service || typeof service.get !== 'function' || !agent?.session) return undefined
    try {
      const cwd = service.get(agent.session)
      return typeof cwd === 'string' && cwd.trim() !== '' ? cwd : undefined
    } catch { return undefined }
  }

  const syncWorkingDirectory = async (record, targetDir, { agent, signal, childId = record.childId } = {}) => {
    const service = workingDirectoryService()
    const liveAgent = agent ?? record.agent ?? ctx.agents?.get?.(childId)
    if (typeof service?.set !== 'function' || !liveAgent) return { ok: false, changed: false }
    const before = liveCwdOf(service, liveAgent)
    if (before && sameDirectoryPath(before, targetDir)) return { ok: true, changed: false }
    try {
      await service.set(liveAgent, targetDir, signal)
      return { ok: true, changed: true }
    } catch { return { ok: false, changed: false } }
  }

  const bindChildToTree = (childId, tree) => {
    const prev = worktrees.unbindChild(childId)
    if (tree) worktrees.rebindChild(tree.id, childId)
    return prev?.id ?? null
  }

  const timelineWorktreeView = (tree) => tree ? {
    id: tree.id, path: tree.worktreePath ?? tree.path, execCwd: tree.execCwd,
    branch: tree.branch, baseCommit: tree.baseCommit, state: tree.state, mergeCommit: tree.mergeCommit ?? null,
  } : null

  const prepareWriteRetry = async (childId, record, { reversible = false } = {}) => {
    const refusal = worktreeResumeRefusal(childId)
    if (refusal) throw new Error(refusal)
    const pending = record.pendingNextTurn ?? null
    const hasTarget = Boolean(pending && (Object.hasOwn(pending, 'worktreeId') || Object.hasOwn(pending, 'cwd')))
    const nextTreeId = hasTarget ? (pending.worktreeId ?? null) : (record.worktree?.id ?? null)
    const targetTree = nextTreeId ? worktrees.get(nextTreeId) : null
    if (nextTreeId && !targetTree) {
      throw new Error(t(
        `目标工作树 ${nextTreeId} 不存在或已被清理，请重新编辑 isolation。`,
        `Target worktree ${nextTreeId} does not exist or has been cleaned up; edit isolation again.`,
      ))
    }
    const nextCwd = (hasTarget && pending.cwd) || targetTree?.execCwd || record.cwd
    const { parentId } = record
    const nextTurn = nextTurnSettings(record)
    if (nextTurn.readOnly !== true) {
      const normalized = normalizeScope(nextTurn.writeScope, nextCwd)
      if (!normalized.ok) throw writeScopeFailure(normalized)
      if (targetTree && normalized.outsideWorkspace.length > 0) {
        const sep = isEnglish(localeFor()) ? ', ' : '、'
        throw new Error(t(
          `独立工作树的写作用域须位于子代理执行目录内：${normalized.outsideWorkspace.join(sep)}。`,
          `writeScope for an isolated worktree must stay inside the subagent execution directory: ${normalized.outsideWorkspace.join(sep)}.`,
        ))
      }
      nextTurn.entries = normalized.entries
    }
    const replacement = writeLeases.replaceOwnerLease({
      childId, parentId, readOnly: nextTurn.readOnly, entries: nextTurn.entries,
    }, { reversible })
    if (!replacement.ok) throw leaseFailure(replacement)
    const { lease } = replacement
    const priorEntry = timeline.get(parentId, childId)
    const previous = { ...record }
    const prevTree = record.worktree ?? null
    const unboundTreeId = !record.batchId ? bindChildToTree(childId, targetTree) : null
    const attempt = { lease, replacement, previous, priorEntry: priorEntry ?? previous }
    record.attempt = attempt
    Object.assign(record, nextTurn, {
      worktree: targetTree, cwd: nextCwd,
      lastWorktreeId: targetTree ? targetTree.id : (prevTree?.id ?? record.lastWorktreeId ?? null),
      pendingNextTurn: null, ended: false, runId: null, agent: null,
      endedAt: null, reuseExpiresAt: null, dispatchState: 'running',
    })
    if (previous.cwd && !sameDirectoryPath(previous.cwd, nextCwd)) record.cwdAlignNotice = nextCwd
    if (!priorEntry) timeline.hydrateEntries([previous])
    timeline.recordRetry({ childId, parentId, leaseId: lease?.leaseId, ...nextTurn, pendingNextTurn: null })
    const nowEntry = timeline.get(parentId, childId)
    if (nowEntry && (previous.cwd !== record.cwd || (prevTree?.id ?? null) !== (targetTree?.id ?? null))) {
      timeline.hydrateEntries([{
        ...nowEntry, cwd: record.cwd, worktree: timelineWorktreeView(targetTree),
        worktreeId: targetTree?.id ?? null, worktreeState: targetTree?.state ?? null,
        updatedAt: (nowEntry.updatedAt ?? Date.now()) + 1,
      }])
    }
    if (record.cwdAlignNotice) await syncWorkingDirectory(record, record.cwd, { childId })
    if (unboundTreeId && unboundTreeId !== targetTree?.id) await putTree(unboundTreeId)
    if (targetTree) await putTree(targetTree.id)
    return record.attempt
  }

  const rollbackWake = async (childId, record, attempt) => {
    attempt.replacement.rollback()
    Object.assign(record, attempt.previous, { wakeActionKey: attempt.previous.wakeActionKey })
    delete record.cwdAlignNotice
    const backTreeId = !record.batchId ? bindChildToTree(childId, attempt.previous.worktree ?? null) : null
    if (backTreeId && backTreeId !== (attempt.previous.worktree?.id ?? null)) await putTree(backTreeId)
    if (attempt.previous.worktree) await putTree(attempt.previous.worktree.id)
    timeline.hydrateEntries([{ ...attempt.priorEntry, updatedAt: Date.now() }])
    const oldLease = attempt.replacement.previousLease
    if (oldLease && writeLeases.has(oldLease.leaseId)) await putLease(oldLease)
    else await deleteLease(oldLease)
    if (attempt.lease?.leaseId !== oldLease?.leaseId) await deleteLease(attempt.lease)
    await persistDelegate(childId, record)
  }

  const wakeIdentity = (childId, record) => ({
    childId, parentId: record.parentId, rootSessionId: record.rootSessionId ?? record.parentId,
    runId: record.runId, attemptSeq: timeline.get(record.parentId, childId)?.attemptSeq ?? record.attemptSeq ?? 1,
  })
  const inspectChild = (identity) => inspectHostChildState({
    childId: identity.childId, expectedParentId: identity.parentId, expectedRootSessionId: identity.rootSessionId,
    agents: ctx.agents, sessions: ctx.sessions, sessionQuery: optionalSessionQuery(), signal: startupAbort.signal,
  })
  const wakeupRefusal = (childId, record) => {
    if (wakeups.has(childId) || pendingEdits.has(childId)) return 'in-flight'
    if (record.wakeActionKey) {
      const status = actionLedger.canInitiate(record.wakeActionKey)
      if (status.record?.phase !== 'done') return status.allowed ? 'delivery-unknown' : status.reason
    }
  }
  const inactiveEnough = (host, record) => !host.ownershipMismatch && (
    (host.running === false && ['live-idle', 'persisted-inactive'].includes(host.presence)) ||
    (!hasStorage && host.presence === 'unknown' && record.ended === true)
  )
  const settled = (childId, record) => !record.attempt && !record.batchId && !settlingChildren.has(childId) &&
    (record.ended === true || ['ended', 'completed', 'failed', 'aborted', 'interrupted'].includes(record.dispatchState)) &&
    !wakeupRefusal(childId, record) && !worktreeResumeRefusal(childId)

  const idleRecord = (id, record) => {
    const row = stateStore.getDelegate(id)
    const entry = timeline.get(record.parentId, id)
    const latest = { ...row, ...record, ...entry, attempt: record.attempt }
    if (row && row.endedAt === latest.endedAt && row.attemptSeq === latest.attemptSeq) {
      latest.reuseExpiresAt = row.reuseExpiresAt
    }
    return latest
  }
  const isArchived = (id, record) => archived(idleRecord(id, record),
    sessionTools.resolveSessionConfig(record.parentId))
  const assertReusable = (id, record) => {
    if (isRetired(idleRecord(id, record))) {
      throw new Error(t('该子代理已退役，不再复用，请新建子代理。', 'This subagent has been retired and can no longer be reused; delegate a new subagent.'))
    }
    if (isArchived(id, record)) throw new Error(archivedNotice(localeFor()))
  }
  const listReusableChildren = async (parent, signal, profile) => {
    const effective = sessionTools.resolveSessionConfig(parent)
    const compatible = (id, record) => isReuseCompatible(idleRecord(id, record), profile,
      { now: Date.now(), timeoutMinutes: effective.childIdleTimeoutMinutes, worktree: worktreeOf(id) })
    const candidates = new Map(stateStore.listDelegates().map((row) => [row.childId, row]))
    for (const [id, record] of writes) candidates.set(id, record)
    const rows = await Promise.all([...candidates].filter(([id, record]) =>
      record.parentId === parent.id && settled(id, record) && compatible(id, record)).map(async ([childId, record]) => {
      const identity = wakeIdentity(childId, record)
      const host = await inspectChild(identity)
      const current = writes.get(childId) ?? stateStore.getDelegate(childId)
      if (!current || current.parentId !== parent.id || !inactiveEnough(host, current) || !settled(childId, current) ||
          identity.runId !== current.runId || !compatible(childId, current)) return null
      const tree = worktreeOf(childId)
      return { childId, agentName: current.agentName ?? childId, readOnly: current.readOnly === true,
        writeScope: current.writeScope ?? [], worktree: tree ? { ...worktreeDetails(tree), state: tree.state, locked: tree.locked } : null }
    }))
    signal?.throwIfAborted?.()
    return rows.filter(Boolean)
  }

  const isHealthyWorktreeForEdit = (tree, childId, parentId) => {
    if (!tree || tree.batchId || isWorktreeLockedRecord(tree)) return false
    if (tree.parentId && tree.parentId !== parentId) return false
    if (tree.childId && tree.childId !== childId) return false
    return Boolean(tree.worktreePath && tree.execCwd && existsSync(tree.worktreePath) && existsSync(tree.execCwd))
  }

  /** Reuse the child's healthy prior worktree or allocate a fresh one for isolation:worktree. */
  const ensureEditWorktree = async (parent, childId, current, { allowSharedFallback = false, signal } = {}) => {
    const lastId = current.lastWorktreeId ?? stateStore.getDelegate(childId)?.lastWorktreeId ?? null
    const historical = worktrees.list({ parentId: current.parentId ?? parent.id })
      .filter((tree) => tree.childId === childId || tree.childIds?.includes(childId))
      .map((tree) => tree.id)
    const candidates = [...new Set([current.worktree?.id, lastId, ...historical].filter(Boolean))]
    for (const id of candidates) {
      let candidate = worktrees.get(id)
      if (!isHealthyWorktreeForEdit(candidate, childId, current.parentId)) continue
      if (candidate.state === 'synced') {
        const synced = await worktrees.syncToHead(candidate.id)
        if (!synced.ok) continue
        signal?.throwIfAborted?.()
        candidate = worktrees.get(candidate.id) ?? synced.worktree ?? candidate
      }
      return { worktree: candidate, reused: true }
    }
    const created = await worktrees.create({
      sourceCwd: current.worktree?.sourceCwd ?? current.cwd, workspaceRoot: null, label: current.label ?? null,
      parentId: current.parentId ?? parent.id ?? null,
    })
    signal?.throwIfAborted?.()
    if (!created.ok) {
      if (allowSharedFallback && (created.code === 'not-git-repo' || created.code === 'unborn-head')) return { worktree: null, reused: false }
      throw worktreeFailure(created)
    }
    return { worktree: created.worktree, reused: false }
  }

  const resolveEditTarget = async (parent, childId, current, changes, effective, signal) => {
    const previous = current.pendingNextTurn ?? current
    const parsed = validateDispatchIsolation({ isolation: changes.isolation, readOnly: changes.readOnly })
    const forcedTree = parsed.explicit && parsed.mode === 'worktree'
    const mode = changes.readOnly ?? (forcedTree ? false : previous.readOnly === true)
    const currentTree = current.worktree ? (worktrees.get(current.worktree.id) ?? current.worktree) : null
    const sourceCwd = currentTree?.sourceCwd ?? current.cwd
    const loc = localeFor(parent)
    const en = isEnglish(loc)
    const treeStateText = (tree) => {
      const st = worktrees.get(tree.id)?.state ?? tree.state
      return en ? ` (current state: ${st})` : `（当前状态 ${st}）`
    }
    if (forcedTree) {
      const picked = await ensureEditWorktree(parent, childId, current, { allowSharedFallback: false, signal })
      const tree = picked.worktree
      return {
        readOnly: false, mode: 'worktree', worktree: tree, cwd: tree.execCwd,
        note: en
          ? `${picked.reused ? 'Reusing existing isolated worktree' : 'Created isolated worktree'} ${tree.id} (${tree.execCwd}) as the next-turn working directory.`
          : `${picked.reused ? '复用原独立工作树' : '新建独立工作树'} ${tree.id}（${tree.execCwd}）作为下一轮工作目录。`,
      }
    }
    if (parsed.explicit && parsed.mode === 'shared') {
      return {
        readOnly: mode, mode: 'shared', worktree: null, cwd: sourceCwd,
        note: currentTree ? (en
          ? `Switching back to source directory ${sourceCwd} on the next turn; previous worktree ${currentTree.id}${treeStateText(currentTree)} stays in worktree_manage for review, merge, or discard.`
          : `下一轮切回源目录 ${sourceCwd}，原工作树 ${currentTree.id}${treeStateText(currentTree)}保留在 worktree_manage 中供评审、合回或丢弃。`) : undefined,
      }
    }
    if (mode) {
      const targetCwd = currentTree ? sourceCwd : current.cwd
      return {
        readOnly: true, mode: 'shared', worktree: null, cwd: targetCwd,
        note: currentTree ? (en
          ? `Switching back to source directory ${targetCwd} for read-only work on the next turn; previous worktree ${currentTree.id}${treeStateText(currentTree)} stays in worktree_manage.`
          : `下一轮切回源目录 ${targetCwd} 执行只读任务，原工作树 ${currentTree.id}${treeStateText(currentTree)}保留在 worktree_manage 中。`) : undefined,
      }
    }
    if (currentTree) return { readOnly: false, mode: 'worktree', worktree: currentTree, cwd: currentTree.execCwd ?? current.cwd, note: undefined }
    if ((current.readOnly === true || parsed.explicit) && effective.worktreeIsolationEnabled === true) {
      const picked = await ensureEditWorktree(parent, childId, current, { allowSharedFallback: true, signal })
      if (picked.worktree) {
        return {
          readOnly: false, mode: 'worktree', worktree: picked.worktree, cwd: picked.worktree.execCwd,
          note: en
            ? `${picked.reused ? 'Reusing existing isolated worktree' : 'Allocated isolated worktree by session default'} ${picked.worktree.id} (${picked.worktree.execCwd}) as the next-turn working directory.`
            : `${picked.reused ? '复用原独立工作树' : '按会话默认分配独立工作树'} ${picked.worktree.id}（${picked.worktree.execCwd}）作为下一轮工作目录。`,
        }
      }
    }
    return { readOnly: false, mode: 'shared', worktree: null, cwd: current.cwd, note: undefined }
  }

  const editNextTurn = async (parent, childId, changes, signal) => {
    assertActive()
    const row = stateStore.getDelegate(childId)
    const record = writes.get(childId) ?? row
    if (!record || record.parentId !== parent.id || record.batchId) {
      throw new Error(t('只能编辑当前根会话直接委派的子代理。', 'Only subagents directly delegated by the current root session can be edited.', parent))
    }
    assertReusable(childId, record)
    const refusal = worktreeResumeRefusal(childId)
    const terminalStates = ['ended', 'completed', 'failed', 'aborted', 'interrupted']
    const runIdle = (rec) => Boolean(rec) && !rec.attempt && !settlingChildren.has(childId) && !wakeupRefusal(childId, rec) &&
      (rec.ended === true || terminalStates.includes(rec.dispatchState))
    if (!runIdle(record)) {
      if (refusal) throw new Error(refusal)
      return expandRunningWriteScope(parent, childId, record, changes, signal)
    }
    if (refusal && changes.isolation === undefined) throw new Error(refusal)
    const identity = wakeIdentity(childId, record)
    const host = await inspectChild(identity)
    signal?.throwIfAborted?.()
    assertActive()
    const current = writes.get(childId) ?? (row && hydrateWrite(stateStore.getDelegate(childId) ?? row))
    const idleNow = changes.isolation !== undefined ? runIdle(current) : settled(childId, current)
    if (!current || !inactiveEnough(host, current) || !idleNow || current.runId !== identity.runId) {
      throw new Error(t('子代理已不处于可编辑的闲置状态。', 'Subagent is no longer in an editable idle state.', parent))
    }
    assertReusable(childId, current)
    const effective = turnFreeze.effectiveFor(parent)
    if (effective.childReusePolicy === 'independent') {
      throw new Error(t(
        '[delegate-independent] 独立派发模式不允许编辑下一轮配置，请切换复用策略后再试。',
        '[delegate-independent] Independent dispatch policy forbids editing next-turn settings; switch the reuse policy first.',
        parent,
      ))
    }
    pendingEdits.add(childId)
    try {
      const target = await resolveEditTarget(parent, childId, current, changes, effective, signal)
      assertActive()
      const { entries, ...scopePending } = nextTurnSettings(current, { ...changes, readOnly: target.readOnly, cwd: target.cwd, worktree: target.worktree })
      const checked = writeLeases.check({ entries, readOnly: scopePending.readOnly, ignoreChildId: childId })
      if (!checked.ok) throw leaseFailure(checked)
      const bindingChanged = (target.worktree?.id ?? null) !== (current.worktree?.id ?? null) || target.cwd !== current.cwd
      const pendingNextTurn = {
        ...scopePending,
        ...(bindingChanged || changes.isolation !== undefined ? {
          isolation: target.mode, cwd: target.cwd, worktreeId: target.worktree?.id ?? null,
        } : {}),
      }
      const entry = timeline.get(parent.id, childId) ?? row
      if (!entry) throw new Error(t('无法确认原委派记录。', 'Unable to verify the original delegation record.', parent))
      const updatedAt = Date.now()
      if (target.worktree) await putTree(target.worktree.id)
      await persistDelegate(childId, current, { pendingNextTurn, updatedAt }, entry)
      current.pendingNextTurn = pendingNextTurn
      return {
        childId, parentId: parent.id, pendingNextTurn,
        ...(target.note ? { note: target.note } : {}),
      }
    } finally {
      pendingEdits.delete(childId)
    }
  }

  /**
   * Extend a running writable delegate's live scope by union only. The request
   * must pass the same workspace policy as dispatch before the lease table is
   * touched; acquire() atomically merges the normalized entries into the held
   * lease and refuses conflicts without changing it.
   */
  const terminalLiveStates = ['ended', 'completed', 'failed', 'aborted', 'interrupted', 'lost']
  const isLiveRunningRecord = (childId, record) => !wakeups.has(childId) && !pendingEdits.has(childId) &&
    !wakeupRefusal(childId, record) && record.ended !== true && !record.batchId &&
    !settlingChildren.has(childId) && !terminalLiveStates.includes(record.dispatchState) &&
    (record.dispatchState === 'running' || Boolean(record.attempt))
  const expandRunningWriteScope = async (parent, childId, record, changes, signal) => {
    const notRunning = t('子代理尚未结算或正在唤醒，请稍后重试。', 'Subagent has not settled yet or is currently waking; retry shortly.', parent)
    if (wakeups.has(childId) || pendingEdits.has(childId) || wakeupRefusal(childId, record)) throw new Error(notRunning)
    if (!isLiveRunningRecord(childId, record)) throw new Error(notRunning)
    signal?.throwIfAborted?.()
    assertActive()
    if (changes?.isolation !== undefined) {
      throw new Error(t(
        '运行中的子代理不支持切换 isolation，请待其结束后编辑或新建子代理。',
        'Cannot change isolation while the subagent is running; edit after it finishes or delegate a new subagent.',
        parent,
      ))
    }
    if (changes?.readOnly !== undefined) {
      throw new Error(t(
        '运行中的子代理不支持切换 readOnly，请待其结束后编辑或新建子代理。',
        'Cannot change readOnly while the subagent is running; edit after it finishes or delegate a new subagent.',
        parent,
      ))
    }
    if (record.readOnly === true) {
      throw new Error(t(
        '运行中的只读子代理不支持动态扩展 writeScope，请待其结束后编辑或新建子代理。',
        'Cannot dynamically expand writeScope on a running read-only subagent; edit after it finishes or delegate a new subagent.',
        parent,
      ))
    }
    const requested = validateWriteScopeInput({ writeScope: changes?.writeScope, readOnly: false })
    if (!requested.ok) throw writeScopeFailure(requested)
    const timelineEntry = timeline.get(parent.id, childId)
    const existingRaw = Array.isArray(record.writeScope) ? record.writeScope
      : Array.isArray(timelineEntry?.writeScope) ? timelineEntry.writeScope : []
    const mergedRaw = [...new Set([...existingRaw, ...requested.entries])]
    const addedWriteScope = mergedRaw.filter((entry) => !existingRaw.includes(entry))
    const normalized = normalizeScope(mergedRaw, record.cwd)
    if (!normalized.ok) throw writeScopeFailure(normalized)
    if ((record.worktree ?? worktreeOf(childId)) && normalized.outsideWorkspace.length > 0) {
      const sep = isEnglish(localeFor(parent)) ? ', ' : '、'
      throw new Error(t(
        `独立工作树的写作用域须位于子代理执行目录内：${normalized.outsideWorkspace.join(sep)}。`,
        `writeScope for an isolated worktree must stay inside the subagent execution directory: ${normalized.outsideWorkspace.join(sep)}.`,
        parent,
      ))
    }
    const acquired = writeLeases.acquire({
      childId, parentId: parent.id, entries: normalized.entries, label: record.label,
    })
    if (!acquired.ok) throw leaseFailure(acquired)
    pendingEdits.add(childId)
    try {
      const updatedAt = Date.now()
      const previousLeaseId = record.attempt?.lease?.leaseId ?? record.leaseId
      record.writeScope = mergedRaw
      record.entries = acquired.lease.entries
      record.leaseId = acquired.lease.leaseId
      if (record.attempt) record.attempt.lease = acquired.lease
      timeline.recordScopeExpanded({ parentId: parent.id, childId, writeScope: mergedRaw, at: updatedAt })
      let staleLeaseId
      if (previousLeaseId && previousLeaseId !== acquired.lease.leaseId) {
        const previousLease = writeLeases.get(previousLeaseId)
        if (!previousLease || previousLease.childId === childId) {
          if (previousLease) writeLeases.release(previousLeaseId)
          staleLeaseId = previousLeaseId
        }
      }
      await putLease(acquired.lease)
      if (staleLeaseId) await deleteLease({ leaseId: staleLeaseId })
      await persistDelegate(childId, record, {
        writeScope: mergedRaw, leaseId: acquired.lease.leaseId, updatedAt,
      })
      return {
        childId, parentId: parent.id, appliedLive: true, readOnly: false,
        writeScope: [...mergedRaw], addedWriteScope: [...addedWriteScope], leaseId: acquired.lease.leaseId,
      }
    } finally {
      pendingEdits.delete(childId)
    }
  }

  const saveAttempt = async (childId, record) => {
    const { lease, replacement } = record.attempt ?? {}
    await putLease(lease)
    if (replacement?.previousLease && !lease) await deleteLease(replacement.previousLease)
    await persistDelegate(childId, record)
  }

  const performWake = async ({ childId, record, kind, identity, actionKey, submit, onRollback }) => {
    const loc = localeFor(record?.parentId)
    const prior = kind === 'resume' ? idleRecord(childId, record) : null
    if (prior && archived(prior, sessionTools.resolveSessionConfig(record.parentId))) throw new Error(archivedNotice(loc))
    const blocked = wakeupRefusal(childId, record)
    if (blocked) throw new Error(pickLocale(loc, `唤醒门禁拒绝 ${kind}：${blocked}`, `Wakeup gate refused ${kind}: ${blocked}`))
    const reservation = { key: actionKey, kind, identity }
    wakeups.set(childId, reservation)
    let attempt
    let prepared = false
    let rejected = false
    try {
      attempt = await prepareWriteRetry(childId, record, { reversible: true })
      const claim = await actionLedger.prepare(actionKey, { ...identity, kind })
      if (!claim.ok) throw new Error(pickLocale(loc, `唤醒预留失败：${claim.reason}`, `Wakeup reservation failed: ${claim.reason}`))
      prepared = true
      record.wakeActionKey = actionKey
      await saveAttempt(childId, record)
      assertActive()
      if (prior && archived(prior, sessionTools.resolveSessionConfig(record.parentId))) throw new Error(archivedNotice(loc))
      const refusal = worktreeResumeRefusal(childId)
      if (refusal) throw new Error(refusal)
      const { result, accepted, messageId } = await submit(reservation, claim.record.requestId)
      rejected = accepted === false
      if (accepted || reservation.observed) {
        attempt.replacement.commit()
        // A start may already have closed this reservation (runStarted marks it done);
        // never write accepted over a done action or replay a redundant transition.
        if (!disposing && !reservation.completed) await actionLedger.markAccepted(actionKey, { messageId })
      } else if (!rejected) {
        // An absent or ambiguous receipt still owns the new scope and the deduplication entry.
        attempt.replacement.commit()
        if (!disposing) await actionLedger.markUnknown(actionKey)
      }
      return result
    } catch (error) {
      if (reservation.submitted && !reservation.observed) {
        attempt?.replacement.commit()
        if (!disposing) await actionLedger.markUnknown(actionKey, { detail: messageOf(error) })
      }
      throw error
    } finally {
      if (!reservation.observed && (!reservation.submitted || rejected)) {
        // Restore the delegate and lease before cancelling the durable deduplication entry.
        try {
          if (attempt && record.attempt === attempt) {
            await rollbackWake(childId, record, attempt)
            if (typeof onRollback === 'function') await onRollback()
          }
        } finally {
          try {
            if (prepared) await actionLedger.cancelPrepared(actionKey)
          } finally {
            if (wakeups.get(childId) === reservation) wakeups.delete(childId)
          }
        }
      }
    }
  }

  // Selecting a model can hydrate an idle agent without starting a turn.
  const selectChildModel = async (parent, childId, route, signal) => {
    selectingModelChildren.add(childId)
    try {
      const authority = { kind: 'ancestor', agent: parent }
      return await ctx.subagents.selectModel(childId, route, authority, signal)
    } finally {
      selectingModelChildren.delete(childId)
    }
  }

  // The policy still owns classification and budget; the adapter owns the durable wakeup and lease.
  const retry = createRetry({
    getLocale: localeFor,
    async deliverPrompt(parentId, childId, text) {
      assertActive()
      const loc = localeFor(parentId)
      const record = writes.get(childId)
      if (!record || record.parentId !== parentId || record.attempt || typeof ctx.subagents?.prompt !== 'function') {
        throw new Error(pickLocale(loc,
          '没有可安全恢复的委派或宿主续跑能力；已拒绝自动续跑。',
          'No safely recoverable delegation or host prompt channel available; automatic resume refused.'))
      }
      const identity = wakeIdentity(childId, record)
      const hostState = await inspectChild(identity)
      assertActive()
      // B-class failures skip same-model retry, so a fallback may run with zero retries.
      // Count both retries and fallbacks to keep the ordinal positive and monotonic.
      const exportedRetry = retry.exportChildRecord(childId).records[0]
      const retryOrdinal = Math.max(1, (exportedRetry?.retries ?? 0) + (exportedRetry?.fallbackCount ?? 0))
      const host = inactiveEnough(hostState, record) && hostState.presence === 'unknown'
        ? { ...hostState, presence: 'persisted-inactive', running: false } : hostState
      const gate = evaluateWakeupGate({ ...identity, kind: 'retry', retryOrdinal, worktrees, hostState: host, actionLedger })
      if (!gate.allowed || record.runId !== identity.runId || record.attempt) {
        const why = gate.allowed ? 'in-flight' : gate.reason
        throw new Error(pickLocale(loc, `唤醒门禁拒绝自动续跑：${why}`, `Wakeup gate refused auto-retry: ${why}`))
      }
      return performWake({ childId, record, kind: 'retry', identity, actionKey: gate.actionKey,
        async submit(reservation, requestId) {
          if (reservation.observed) return { accepted: true }
          const mode = record.readOnly ? readOnlyNotice(loc) : writeScopeNotice(record.attempt?.lease?.scope, loc)
          const checkout = record.worktree ? `\n${worktreePromptNote(record.worktree, loc)}` : ''
          reservation.submitted = true
          const messageId = await deliverRetryPrompt(ctx, parentId, childId, `${text}\n${mode}${checkout}`, requestId)
          if (!messageId && !reservation.observed) throw new Error(pickLocale(loc, '宿主未确认投递', 'Host did not acknowledge delivery'))
          return { result: messageId, accepted: true, messageId }
        } })
    },
    wakeParent: (...args) => disposing ? undefined : supervision.deliverRetry(...args),
    logger: ctx.logger,
    resolvePolicy(parentId, childId) {
      const effective = sessionTools.resolveSessionConfig(parentId)
      const routeSource = writes.get(childId)?.routeSource ?? timeline.get(parentId, childId)?.routeSource
      const bound = resolveBoundFallbackChain({
        sourceKind: routeSource?.kind ?? 'default',
        scenarioKey: routeSource?.scenarioKey,
        entries: effective.scenarioRoutingEntries,
        defaultFallbackRoutes: effective.workerFallbackRoutes,
        workerFallbackEnabled: effective.workerFallbackEnabled,
      })
      return {
        autoRetryEnabled: effective.autoRetryEnabled,
        autoRetryMaxAttempts: effective.autoRetryMaxAttempts,
        workerFallbackEnabled: effective.workerFallbackEnabled,
        workerFallbackMode: effective.workerFallbackMode,
        fallbackRoutes: bound.routes,
      }
    },
    async selectModel(parentId, childId, candidate) {
      if (typeof ctx.subagents?.selectModel !== 'function') return false
      const parent = ctx.agents?.get?.(parentId) ?? rootAgents.get(parentId)
      if (!parent) return false
      await selectChildModel(parent, childId, candidate, startupAbort.signal)
      const record = writes.get(childId)
      if (record) record.activeRoute = candidate
      return true
    },
    onDiagnostic(childId, diagnostic) {
      if (!diagnostic) return
      const record = writes.get(childId) ?? stateStore.getDelegate(childId)
      if (!record) return
      timeline.recordDiagnostic({ parentId: record.parentId, childId, ...diagnostic })
      for (const key of [
        'activeRoute', 'routeSource', 'lastTurnEndKind', 'lastFailureCode', 'lastFailureStatus',
        'lastCancelCause', 'retryCount', 'maxRetries', 'fallbackCount', 'lastRetryReason', 'lastRetriedAt',
      ]) {
        if (diagnostic[key] !== undefined) record[key] = diagnostic[key]
      }
    },
  })
  const hooks = createSupervisionHooks(supervision.supervisor, {
    headSeq: supervision.headSeq,
    retry,
    scheduleReconcileInbox: supervision.scheduleReconcileInbox,
  })
  const rootAgents = new Map()
  const sessionToRootAgent = new Map()
  const todoTracker = createTodoSnapshotTracker(ctx, {
    isRegistered: (agent) => rootAgents.get(agent.id) === agent,
  })
  const currentTurnOf = (agent) => ctx.agents?.turnBoundaryOf?.(agent.session)?.lastTurn

  // The dispatch switch is volatile config: the panel writes it and the loader announces the
  // change. A notice pushed at that moment would splice into a turn the user is still reading,
  // so the change is only recorded here and delivered when that agent's next turn begins.
  const switchNotices = createSwitchNotices({
    readEnabled: (id) => turnFreeze.switchEnabledFor(id),
    logger: ctx.logger,
    getLocale: localeFor,
  })

  // Only bounded recent host identities are needed to bridge receipt and event ordering.
  const rememberRecent = (map, key, value) => {
    map.delete(key)
    map.set(key, value)
    if (map.size > 256) map.delete(map.keys().next().value)
  }

  // A settled item uses the ordinary edit/resume path. Results live in the batch store.
  const releaseStage = async (childId) => {
    const row = stateStore.getDelegate(childId)
    if (!row?.batchId || row.dispatchState === 'running' || disposing || startupError) return
    if (row.leaseId && writeLeases.get(row.leaseId)) return
    if (row.worktreeId && worktrees.get(row.worktreeId)?.childId !== childId) return
    const { batchId, background, ...idle } = row
    await persist(stateStore.putDelegate(idle))
    const record = writes.get(childId)
    if (record) delete record.batchId
  }

  const finishDetachedBatch = async (childId, record) => {
    const lease = record.releasedLease
    if (!lease || !detachedBatchLeases.has(lease.leaseId)) return
    const stageRows = stateStore.listDelegates().filter((row) => row.leaseId === lease.leaseId)
    if (stageRows.some((row) => row.childId !== childId && row.dispatchState === 'running')) return
    const tree = record.worktree && worktrees.markReadyForReview(record.worktree.id)
    if (tree) {
      if (tree.state === 'ready_for_review') reviewContext.remember(record.parentId, tree.id, childId)
      await putTree(tree.id)
      for (const id of tree.childIds) {
        timeline.recordWorktreeState(id, { parentId: tree.parentId, id: tree.id, state: tree.state })
      }
    }
    for (const row of stageRows) {
      const releasedAt = Date.now()
      timeline.recordLeaseReleased({ childId: row.childId, parentId: row.parentId, leaseId: lease.leaseId, at: releasedAt })
      const confirmed = timeline.checkpoint(row.parentId, row.childId)
      await persist(stateStore.putDelegate({ ...row, leaseState: 'released', releasedAt, updatedAt: releasedAt }))
      confirmed()
    }
    await deleteLease(lease)
    releaseWriteScope(writeLeases, lease)
    detachedBatchLeases.delete(lease.leaseId)
    for (const row of stageRows) await releaseStage(row.childId)
  }

  const settleChild = (info) => {
    const childId = info?.id
    if (typeof childId !== 'string' || childId === '') return
    const runId = info.runId
    if (runId && endedRuns.has(runId)) return
    const record = writes.get(childId)
    if (record === undefined) {
      // A worker can finish before startActivation's receipt is handed back to delegate.
      if (hostRuns.get(childId)?.runId === runId && runId) rememberRecent(earlyEnds, childId, info)
      return
    }
    if (typeof info.parentSessionId === 'string' && record.parentId !== info.parentSessionId) return
    if (wakeTracker.classifyEndRun(childId, record, runId).ignore) return
    if (runId) {
      endedRuns.add(runId)
      if (endedRuns.size > 256) endedRuns.delete(endedRuns.values().next().value)
    } else if (record.ended) {
      return
    }
    const settle = async () => {
      if (hasStorage) {
        assertActive()
        const identity = { ...wakeIdentity(childId, record), runId: runId ?? record.runId }
        const key = makeSettleActionKey(identity)
        const prepared = await actionLedger.prepare(key, { ...identity, kind: 'settle' })
        if (disposing) return
        if (!prepared.ok) {
          // A verified end can finish a settlement interrupted after the reservation.
          const prior = prepared.record
          if (prior?.kind !== 'settle' || prior.phase !== 'prepared' || prior.parentId !== identity.parentId ||
              prior.childId !== childId || prior.runId !== identity.runId || prior.attemptSeq !== identity.attemptSeq) return
        }
        return completeSettlement(key)
      }
      return completeSettlement()
    }
    const completeSettlement = async (key) => {
      const parentId = record.parentId
      const at = Date.now()
      const minutes = record.batchId ? 0 : sessionTools.resolveSessionConfig(parentId).childIdleTimeoutMinutes
      const reuseExpiresAt = minutes > 0 ? at + minutes * 60_000 : null
      if (!timeline.recordEnded({ childId, parentId, runId, stopReason: info.stopReason, at, reuseExpiresAt })) {
        throw new Error(t(`无法确认委派 ${childId} 的结算运行`, `Unable to confirm settlement run for delegate ${childId}`, parentId))
      }
      Object.assign(record, { ended: true, endedAt: at, reuseExpiresAt, dispatchState: 'ended' })
      record.agent = null
      if (runId) record.runId = runId
      // A wake whose start was never observed would otherwise stay accepted forever
      // (`already-accepted` on every later send_message). The end above is evidence the
      // child advanced past the reserved wake run, so close that stale wake before writing.
      const { settled: staleWakeSettled, wakeKey: staleWakeKey, wakeAction: staleWakeAction } =
        wakeTracker.closeStaleWake(childId, record, runId ?? record.runId)
      closeWrite(childId, record)
      hooks.forget(childId)
      supervision.scheduleReconcileInbox(parentId)
      const lease = record.releasedLease
      await persistDelegate(childId, record)
      if (staleWakeSettled && !disposing && staleWakeAction && staleWakeAction.phase !== 'done') {
        await actionLedger.markDone(staleWakeKey)
      }
      if (record.batchId) await finishDetachedBatch(childId, record)
      else await deleteLease(lease)
      if (key && !disposing) await actionLedger.markDone(key)
      return true
    }
    if (settlingChildren.has(childId)) return
    settlingChildren.add(childId)
    return (async () => {
      let completed
      try {
        completed = await settle()
      } finally {
        settlingChildren.delete(childId)
      }
      if (!completed || record.batchId || disposing) return
      // Retry may start a new run before the host returns its delivery receipt.
      let outcome
      try {
        outcome = await retry.settle(childId, info, runId ?? record.runId)
      } finally {
        await persistDelegate(childId, record)
      }
      return outcome
    })().catch((error) => warn(t(`无法结算子代理 ${childId}：${messageOf(error)}`, `failed to settle subagent ${childId}: ${messageOf(error)}`)))
  }

  const onDelegateStarted = (parent, started, args, write, agentName) => {
    const childId = started.childId
    const parentId = parent.id
    const cachedRun = hostRuns.get(childId)
    const hostRun = cachedRun?.parentId === undefined || cachedRun.parentId === parentId ? cachedRun : undefined
    const { lease, ...metadata } = write
    const runId = hostRun?.runId ?? started.runId
    if (disposing) return
    const activeRoute = args.activeRoute ?? null
    const routeSource = args.routeSource ?? null
    const maxRetries = sessionTools.resolveSessionConfig(parentId).autoRetryMaxAttempts
    timeline.recordDispatched({
      parentId, childId, agentName, label: args.description, readOnly: write.readOnly, writeScope: write.writeScope,
      cwd: write.cwd, allowNewReason: write.allowNewReason, leaseId: lease?.leaseId, startedAt: Date.now(), worktree: write.worktree,
      activeRoute, routeSource, maxRetries,
    })
    timeline.recordRunStarted({ childId, parentId, runId })
    const record = {
      ...metadata,
      parentId,
      rootSessionId: parent.session?.header?.rootSessionId ?? parentId,
      label: args.description,
      lastWorktreeId: write.worktree?.id ?? null,
      ...(isDispatchProfile(args.dispatchProfile) && { dispatchProfile: args.dispatchProfile }),
      agentName,
      runId,
      agent: hostRun?.agent ?? ctx.agents?.get?.(childId),
      attempt: { lease },
      activeRoute,
      routeSource,
      maxRetries,
    }
    writes.set(childId, record)
    // Keep resumable worktree metadata through review, but bound other detached records.
    for (const [id, record] of writes) {
      if (writes.size <= 256) break
      if (record.attempt === undefined && !record.pendingNextTurn && !retry.has(id) && !wakeups.has(id) && !keepWorktreeWrite(record)) {
        writes.delete(id)
      }
    }
    hooks.onStarted(parent, { ...started, runId }, args, write)
    const durable = Promise.all([putTree(write.worktree?.id), saveAttempt(childId, record)])
    const earlyDisposal = earlyDisposals.get(childId)
    if (earlyDisposal !== undefined && earlyDisposal.agent === record.agent && earlyDisposal.runId === runId) {
      earlyDisposals.delete(childId)
      disposeWrite(childId, record, earlyDisposal.at)
      hooks.forget(childId)
    }
    const earlyEnd = earlyEnds.get(childId)
    if (earlyEnd?.parentSessionId === parent.id) {
      earlyEnds.delete(childId)
      background(Promise.resolve(settleChild(earlyEnd)))
    }
    return durable
  }

  // Legacy synchronous embedders may dispose individual registration effects.
  // The Cordis path instead has a single owner for the runtime and its handles.
  const legacyEffects = typeof ctx.get !== 'function'
  const rememberCleanup = (list, handle) => {
    if (typeof handle === 'function') list.push(handle)
    else if (typeof handle?.[Symbol.dispose] === 'function') list.push(() => handle[Symbol.dispose]())
  }
  const own = (setup, label) => {
    if (legacyEffects) return ctx.effect(setup, label)
    rememberCleanup(producerDisposers, setup())
  }
  const listen = (...args) => rememberCleanup(listenerDisposers, ctx.on(...args))
  const clean = (disposers) => {
    while (disposers.length > 0) {
      try { disposers.pop()() } catch (error) { warn(t(`卸载清理失败：${messageOf(error)}`, `dispose cleanup failed: ${messageOf(error)}`)) }
    }
  }
  if (legacyEffects) ctx.effect(() => () => writeLeases.clear(), 'orchestrator: write leases')

  const dispatchPersistence = {
    assertActive,
    isDisposing: () => disposing,
    async beforeLaunch(write) {
      assertActive()
      await Promise.all([putTree(write.worktree?.id), putLease(write.lease)])
    },
    async afterFailedLaunch(write) {
      await putTree(write.worktree?.id)
      await deleteLease(write.lease)
    },
  }

  const stagePatrol = createStagePatrol(supervision.supervisor, { warn })
  const stageRuns = createStageRuns(selectChildModel, localeFor)
  const stageTracking = {
    stageRuns,
    ...dispatchPersistence,
    async stageStarted(batch, handle, stage) {
      if (disposing) return
      const { parent, write, batchId } = batch
      const childId = handle.childId
      const cached = hostRuns.get(childId)
      const initialRun = cached?.parentId === parent.id ? cached.runId : undefined
      const runId = handle.reused ? undefined : handle.runId ?? initialRun
      const batchResultId = typeof stage.batchResultId === 'string' && stage.batchResultId.trim() !== ''
        ? stage.batchResultId : batchId
      const agentName = [stage.agentName, handle.agentName, handle.name, cached?.agent?.name, cached?.agent?.agentName,
        ctx.agents?.get?.(childId)?.name].find((name) => typeof name === 'string' && name.trim() !== '')
      if (write.worktree) {
        worktrees.rebindChild(write.worktree.id, childId)
        worktrees.bindChild(write.worktree.id, childId)
      }
      // The host activation keeps the caller's cwd spelling, but persisted state and the
      // timeline use the absolute directory resolved for the lease.
      // Never let the raw stage cwd (undefined when omitted, or a relative spelling)
      // overwrite write.cwd in the record or the initial persistence patch.
      const persistedStage = { ...stage, cwd: write.cwd }
      const record = {
        ...persistedStage, batchId, batchResultId, background: stage.background === true,
        ...(agentName === undefined ? {} : { agentName }),
        childId, parentId: parent.id, rootSessionId: parent.session?.header?.rootSessionId ?? parent.id,
        worktree: write.worktree, runId,
      }
      batch.children.set(childId, { record, ended: false, reused: handle.reused, patrolRunId: runId })
      batchStages.set(childId, batch)
      timeline.recordDispatched({ ...record, ...write, leaseId: write.lease?.leaseId })
      timeline.recordRunStarted({ childId, parentId: parent.id, runId })
      await Promise.all([putTree(write.worktree?.id), putLease(write.lease),
        persistDelegate(childId, record, {
          ...persistedStage, batchId, batchResultId, background: record.background,
          ...(agentName === undefined ? {} : { agentName }),
        })])
      if (!disposing && stage.background === true) {
        const tracked = stateStore.getDelegate(childId)
        if (tracked) stagePatrol.register(tracked, {
          background: true, active: tracked.dispatchState === 'running' && !tracked.releasedAt &&
            (tracked.runId ?? null) === (runId ?? null),
        })
      }
    },
    async stageEnded(batch, handle, result) {
      if (disposing) return
      const stage = batch.children.get(handle.childId)
      if (!stage || stage.ended) return
      stage.ended = true
      const { record } = stage
      stagePatrol.end(record.childId, stage.patrolRunId)
      if (handle.selected) {
        record.activeRoute = handle.selected
        timeline.recordDiagnostic({ parentId: record.parentId, childId: record.childId, activeRoute: handle.selected })
      }
      if (handle.reused && handle.runId) {
        record.runId = handle.runId
        timeline.recordRunStarted(record)
      }
      const outcome = classifyStageResult(result)
      record.batchStage = {
        ok: outcome.ok, stopReason: outcome.stopReason, background: record.background === true, batchResultId: record.batchResultId,
      }
      timeline.recordEnded({ ...record, stopReason: result.stopReason })
      await persistDelegate(record.childId, record, {
        batchId: record.batchId, itemIndex: record.itemIndex, stageIndex: record.stageIndex, batchStage: record.batchStage,
      })
    },
    canFinishBatch(batch) {
      return batch.inFlightStarts === 0 && [...batch.children.values()].every((stage) => stage.ended)
    },
    async finishBatch(batch) {
      const { write } = batch
      if (!disposing && write.worktree && worktrees.get(write.worktree.id)?.state === 'ready_for_review') {
        reviewContext.remember(batch.parent?.id, write.worktree.id)
      }
      await putTree(write.worktree?.id)
      const finished = []
      for (const [childId, { record }] of batch.children) {
        if (disposing) return
        stagePatrol.end(childId, record.runId)
        const { parentId } = record
        const tree = write.worktree && worktrees.get(write.worktree.id)
        if (tree) timeline.recordWorktreeState(childId, { parentId, id: tree.id, state: tree.state })
        if (write.lease) timeline.recordLeaseReleased({ childId, parentId, leaseId: write.lease.leaseId })
        await persistDelegate(childId, record, {
          batchId: record.batchId, itemIndex: record.itemIndex, stageIndex: record.stageIndex,
          ...(record.batchStage && { batchStage: record.batchStage }),
        })
        batchStages.delete(childId)
        finished.push([childId, record])
      }
      await deleteLease(write.lease)
      releaseWriteScope(writeLeases, write.lease)
      for (const [childId] of finished) await releaseStage(childId)
    },
  }

  // The same live whitelist feeds the prompt, execution guard and tool definitions.
  const catalog = createCatalogPublisher({ ctx })
  const isNativeTeamEnabled = (agent) => {
    try {
      // The optional host service resolves the caller's root and reads its Team projection.
      const teams = typeof ctx.get === 'function' ? ctx.get('agentTeams') : ctx.agentTeams
      return teams?.isEnabled?.(agent) === true
    } catch {
      // An unavailable service or a scope without a live Team root must not break tool rendering.
      return false
    }
  }
  const refreshSupervision = (sessionId) => {
    const changed = supervision.supervisor.refreshConfig((parentId) => {
      return sessionId === undefined || sessionTools.resolveRootId(parentId) === sessionId
    })
    if (!hasStorage || restoring) return
    for (const childId of changed) {
      const record = writes.get(childId)
      if (record?.attempt) background(persistDelegate(childId, record))
    }
  }
  const sessionTools = createSessionTools({
    facility, ctx, logger: ctx.logger, globalAllowedFor: (subject) => allowedToolsFor(subject),
    globalConfigFor: () => ({
      enabled: isDispatchEnabled(config),
      mainAgentCollaborationEnabled: configValue(config, 'mainAgentCollaborationEnabled', POLICY_DEFAULTS.mainAgentCollaborationEnabled) === true,
      childReusePolicy: configValue(config, 'childReusePolicy', POLICY_DEFAULTS.childReusePolicy),
      childIdleTimeoutMinutes: configValue(config, 'childIdleTimeoutMinutes', POLICY_DEFAULTS.childIdleTimeoutMinutes),
      worktreeIsolationEnabled: configValue(config, 'worktreeIsolationEnabled', CONFIG_DEFAULTS.worktreeIsolationEnabled) !== false,
      deleteWorktreeAfterMerge: configValue(config, 'deleteWorktreeAfterMerge', POLICY_DEFAULTS.deleteWorktreeAfterMerge) === true,
      peerReadOnlyConsultEnabled: configValue(config, 'peerReadOnlyConsultEnabled', CONFIG_DEFAULTS.peerReadOnlyConsultEnabled) === true,
      delegateInheritContextEnabled: configValue(config, 'delegateInheritContextEnabled', CONFIG_DEFAULTS.delegateInheritContextEnabled) === true,
      immediateConfigApply: configValue(config, 'immediateConfigApply', CONFIG_DEFAULTS.immediateConfigApply) === true,
      workerRoute: null,
      workerAgentPreset: workerAgentPresetFromConfig(config),
      scenarioRoutingEnabled: configValue(config, 'scenarioRoutingEnabled', CONFIG_DEFAULTS.scenarioRoutingEnabled) === true,
      scenarioRoutingEntries: sanitizeScenarioRoutingEntries(configValue(config, 'scenarioRoutingEntries', [])),
      autoRetryEnabled: configValue(config, 'autoRetryEnabled', RECOVERY_DEFAULTS.autoRetryEnabled) !== false,
      autoRetryMaxAttempts: configValue(config, 'autoRetryMaxAttempts', RECOVERY_DEFAULTS.autoRetryMaxAttempts),
      workerFallbackEnabled: configValue(config, 'workerFallbackEnabled', RECOVERY_DEFAULTS.workerFallbackEnabled) === true,
      workerFallbackMode: configValue(config, 'workerFallbackMode', RECOVERY_DEFAULTS.workerFallbackMode),
      workerFallbackRoutes: sanitizeFallbackRoutes(configValue(config, 'workerFallbackRoutes', [])),
      superviseIntervalSeconds: configValue(config, 'superviseIntervalSeconds', INTERVAL.fallback),
      superviseMaxNoticesPerChild: configValue(config, 'superviseMaxNoticesPerChild', PATROL_COUNT.fallback),
      superviseUnlimited: configValue(config, 'superviseUnlimited', CONFIG_DEFAULTS.superviseUnlimited) === true,
      superviseReasoningSummaryEnabled: configValue(config, 'superviseReasoningSummaryEnabled', CONFIG_DEFAULTS.superviseReasoningSummaryEnabled) === true,
      superviseReasoningSummaryMaxTokens: configValue(config, 'superviseReasoningSummaryMaxTokens', REASONING_SUMMARY.fallback),
    }),
    onConfigChanged(sessionId) {
      queueIdleRefresh(sessionId)
      for (const agent of rootAgents.values()) {
        if (rootSessionIdOf(agent) === sessionId) syncRootAgentConfig(agent)
      }
      refreshSupervision(sessionId)
    },
  })
  let deadlineUpdate
  const queueIdleRefresh = (sessionId) => {
    const update = refreshIdleDeadlines(sessionId)
    deadlineUpdate = update
    background(update.finally(() => {
      if (deadlineUpdate === update) deadlineUpdate = undefined
    }))
  }
  const refreshIdleDeadlines = async (sessionId) => {
    if (disposing || startupError) return
    const at = Date.now()
    const settings = new Map()
    for (const row of [...stateStore.listDelegates(), ...writes.values()]) {
      if (row.batchId || settings.has(row.parentId) ||
          (sessionId && sessionTools.resolveRootId(row.parentId) !== sessionId)) continue
      settings.set(row.parentId, sessionTools.resolveSessionConfig(row.parentId))
    }
    if (!settings.size) return
    await persist(stateStore.refreshDeadlines((row) => {
      const config = settings.get(row.parentId)
      return config && idleDeadline(row, config, at)
    }))
  }
  const allowedToolsFor = (subject) => sessionTools.resolveAllowedTools(subject, {
    globalAllowed: configValue(config, 'allowedTools', undefined),
    defaultAllowed: DEFAULT_ALLOWED_TOOLS,
    catalog: catalog.published(),
  })
  const resolveLiveSubject = (subject) => (typeof subject === 'string' ? rootAgents.get(subject) ?? subject : subject)
  const resolveLiveConfig = (subject) => sessionTools.resolveSessionConfig(resolveLiveSubject(subject))
  turnFreeze = createTurnConfigFreeze({
    resolve: resolveLiveConfig,
    allowed: (subject) => allowedToolsFor(resolveLiveSubject(subject)),
    readDispatchEnabled: (subject) => resolveLiveConfig(subject).enabled,
    readLocale: () => resolveHostLocale(),
    isImmediate: (subject) => resolveLiveConfig(subject).immediateConfigApply === true,
  })
  const immediateConfigNotices = createImmediateConfigNotices({
    readPolicy(agent) {
      const effective = resolveLiveConfig(agent)
      return extractPromptPolicySnapshot({
        config: effective,
        allowed: allowedToolsFor(agent),
        canInheritContext: effective.delegateInheritContextEnabled &&
          resolveEffectiveAgentPreset({ defaultPreset: effective.workerAgentPreset }) === undefined,
      })
    },
    isImmediate: (agent) => resolveLiveConfig(agent).immediateConfigApply === true,
    isActiveTurn: (agent) => turnFreeze.isInTurn(agent.id) || isParentBusy(agent),
    isSupervisionTurn: (agent) => supervisionTurnState.isTurnActive(agent.id, currentTurnOf(agent)),
    loadMessage: createUserMessageLoader({
      logger: ctx.logger,
      scope: 'immediate config notice',
      disabledReason: 'mid-turn config notices are disabled',
    }),
    logger: ctx.logger,
    isActive: () => !disposing,
    getLocale: localeFor,
  })
  const syncRootAgentConfig = (agent) => {
    if (!agent) return
    turnFreeze.syncMode(agent)
    switchNotices.observe(agent.id)
    const delivery = immediateConfigNotices.observe(agent)
    if (delivery) {
      background(delivery.catch((error) => warn(`cannot deliver immediate config notice for ${agent.id}: ${messageOf(error)}`)))
    }
  }
  const turns = createTurnControl({
    resolve: (agent) => turnFreeze.effectiveFor(agent), warn,
    loadMessage: createUserMessageLoader({ logger: ctx.logger, scope: 'turn control', disabledReason: 'cannot notify dispatch failures' }),
    getLocale: localeFor,
  })
  // DSH 0.3.0 re-renders a successful tools/execute wrapper result from the tool's
  // own output.render before tools/post-execute. For a delivery accepted by
  // turns.deliver(), restore the reminder on the canonical model-visible content
  // through an accept decision, preserving isError, value and deferred contexts.
  listen('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (!isHandoffReminded(exec) || decision?.kind !== 'accept' || result?.isError === true) return decision
    if (Object.hasOwn(decision, 'value')) return decision
    const content = decision.content !== undefined ? decision.content : result?.content
    const projected = appendHandoffReminder({ isError: false, content }, { locale: localeFor(exec?.agent) })
    if (projected.content === content) return decision
    return { ...decision, content: projected.content }
  }, { global: true })
  const readIndex = createReadIndex({
    enabledFor: (id) => sessionTools.resolveSessionConfig(id).peerReadOnlyConsultEnabled,
    getLocale: localeFor,
    getAgent: (id) => ctx.agents?.get?.(id),
    listAgents: () => ctx.agents?.list?.(),
    rootIdOf: sessionTools.resolveRootId,
    readOnlyOf: (agent) => (writes.get(agent.id) ?? stateStore.getDelegate(agent.id))?.readOnly,
    nameOf(agent) {
      try { return ctx.subagents.namesOf?.(agent)?.self } catch { return undefined }
    },
    resolvePeerTarget(exec) {
      const target = exec.arguments?.agent
      return target && (ctx.subagents.resolveName?.(exec.agent, target, exec.signal) ?? target)
    },
  })
  listen('tools/result', (exec, result) => {
    if (disposing) return
    turns.result(exec, result)
    // An explicit successful status query already gives the resumed root its reconciliation
    // picture; do not append a redundant cold-restart reminder afterwards.
    if (exec?.name === DELEGATE_STATUS_TOOL_NAME && exec?.agent && !isDelegatedChild(exec.agent) &&
        ['query', 'summary'].includes(exec.arguments?.action ?? 'query') && !result?.isError) {
      pendingRestartParents.delete(exec.agent.id)
    }
    background(readIndex.observe(exec, result).catch((error) => warn(t(`只读索引采集失败：${messageOf(error)}`, `read-only index observation failed: ${messageOf(error)}`))))
  }, { global: true })
  const workspaceRouting = createWorkspaceModelRouting({ ctx, logger: ctx.logger })
  /** Pull-to-refresh read model: publish first so a just-registered tool is never missed. */
  const getToolCatalog = () => {
    catalog.publish()
    return catalog.snapshot()
  }
  const getSessionGovernance = createSessionGovernanceReader({
    sessionTools, timeline, writeLeases, worktrees, stateStore, actionLedger, wakeups, pendingEdits, writes,
  })
  const sessionToolsRemote = mountSessionToolsRemote(ctx, sessionTools, workspaceRouting, {
    getToolCatalog, getSessionGovernance, setClientLocale,
  })
  if (!sessionToolsRemote.available && typeof ctx.provide === 'function') warn(sessionToolsRemote.error)

  const worktreeDispatch = {
    worktrees,
    resolveSessionConfig: turnFreeze.dispatchConfigFor,
    probeGitRepo: (cwd, loc) => probeGitRepo(cwd, loc ?? localeFor()),
    resolveWorkingDirectory,
    onCleanupFailed: (error) => warn(t(`无法清理未启动的工作树：${messageOf(error)}`, `failed to clean up unstarted worktree: ${messageOf(error)}`)),
  }

  // One registry entry per tool. The root whitelist and child mask own visibility.
  const delegateTool = createDelegateTool({
    ...worktreeDispatch,
    resolveTurnAdmission: turnFreeze.admissionFor,
    defineTool: defineReadyTool,
    compileParameters: hostCompileParameters,
    persistence: hasStorage ? dispatchPersistence : undefined,
    subagents: ctx.subagents,
    config,
    onStarted: onDelegateStarted,
    onHandoff: turns.handoff,
    listReusableChildren,
    leases: writeLeases,
    resolveDefaultRoute,
    llm: getLlm,
    getLocale: localeFor,
  })
  // Both tools share the one table, so a `delegate` and a batch (or two batches) cannot
  // claim the same path at the same time; a second table would make them blind to each
  // other and defeat the exclusion entirely.
  const orchestrateTool = createOrchestrateTool({
    ...worktreeDispatch,
    resolveTurnAdmission: turnFreeze.admissionFor,
    defineTool: defineReadyTool,
    compileParameters: hostCompileParameters,
    stageTracking,
    results: batchResults,
    batchJobs,
    subagents: ctx.subagents,
    config,
    leases: writeLeases,
    resolveDefaultRoute,
    llm: getLlm,
    getLocale: localeFor,
  })
  own(() => ctx.tools.register(delegateTool), 'orchestrator: delegate tool')
  own(() => ctx.tools.register(orchestrateTool), `orchestrator: ${ORCHESTRATE_TOOL} tool`)
  // Manual model selection is independent of the automatic fallback list.
  const routeKeyOf = (route) => {
    if (!route || typeof route !== 'object') return undefined
    const provider = typeof route.provider === 'string' ? route.provider.trim() : ''
    const model = typeof route.model === 'string' ? route.model.trim() : ''
    if (provider === '' || model === '') return undefined
    return JSON.stringify([provider, model, normalizeReasoningEffort(route.reasoningEffort) ?? ''])
  }
  const boundFallbackFor = (parent, routeSource) => {
    const effective = sessionTools.resolveSessionConfig(parent)
    return resolveBoundFallbackChain({
      sourceKind: routeSource?.kind ?? 'default',
      scenarioKey: routeSource?.scenarioKey,
      entries: effective.scenarioRoutingEntries,
      defaultFallbackRoutes: effective.workerFallbackRoutes,
      workerFallbackEnabled: effective.workerFallbackEnabled,
    })
  }
  // Report the automatic fallback candidates separately from manual choices.
  const fallbackWhitelistFor = (parent, item) => {
    const bound = boundFallbackFor(parent, item?.routeSource ?? null)
    const activeKey = routeKeyOf(item?.activeRoute)
    return bound.routes.filter((route) => routeKeyOf(route) !== activeKey)
  }
  const switchModel = async (parent, childId, route, signal) => {
    assertActive()
    signal?.throwIfAborted?.()
    const row = stateStore.getDelegate(childId)
    const record = writes.get(childId) ?? row
    if (!record || record.parentId !== parent.id || record.batchId) {
      throw new Error(t('只能为当前根会话直接委派的子代理切换模型。', 'Only subagents directly delegated by the current root session can switch models.', parent))
    }
    assertReusable(childId, record)
    const refusal = worktreeResumeRefusal(childId)
    if (refusal) throw new Error(refusal)
    if (!settled(childId, record)) {
      throw new Error(t('子代理尚未结算或正在唤醒，请稍后重试。', 'Subagent has not settled yet or is currently waking; retry shortly.', parent))
    }
    if (!route.provider) {
      const current = ctx.agents?.get?.(childId)?.model?.current?.() ?? record.activeRoute
      if (!current?.provider || !current.model) {
        throw new Error(t('请提供当前 provider 和 model。', 'Provide the current provider and model.', parent))
      }
      route = { provider: current.provider, model: current.model, ...route }
    }
    if (typeof ctx.subagents?.selectModel !== 'function') {
      throw new Error(t(
        '当前宿主不支持受控切换子代理模型（缺少 subagents.selectModel）。',
        'This host does not support controlled subagent model switching (missing subagents.selectModel).',
        parent,
      ))
    }
    await selectChildModel(parent, childId, route, signal ?? startupAbort.signal)
    const current = writes.get(childId) ?? (row && hydrateWrite(stateStore.getDelegate(childId) ?? row)) ?? record
    current.activeRoute = route
    timeline.recordDiagnostic({ parentId: parent.id, childId, activeRoute: route })
    const exported = retry.exportChildRecord(childId).records[0]
    if (exported) {
      retry.hydrateState({ records: [{ ...exported, activeRoute: route }] })
    }
    await persistDelegate(childId, current)
    return { childId, parentId: parent.id, activeRoute: route }
  }
  const retireChild = async (parent, childId, signal) => {
    assertActive()
    signal?.throwIfAborted?.()
    const row = stateStore.getDelegate(childId)
    const record = writes.get(childId) ?? row
    if (!record || record.parentId !== parent.id || record.batchId) {
      throw new Error(t('只能退役当前根会话直接委派的子代理。', 'Only subagents directly delegated by the current root session can be retired.', parent))
    }
    const current = writes.get(childId) ?? hydrateWrite(stateStore.getDelegate(childId) ?? row)
    if (!current || current.parentId !== parent.id || current.batchId) {
      throw new Error(t('只能退役当前根会话直接委派的子代理。', 'Only subagents directly delegated by the current root session can be retired.', parent))
    }
    const retiredAt = Date.now()
    timeline.recordRetired({ parentId: parent.id, childId, at: retiredAt })
    retry.forget(childId)
    current.pendingNextTurn = null
    current.retiredAt = retiredAt
    await persistDelegate(childId, current, { retiredAt, pendingNextTurn: null })
    const wt = worktreeOf(childId)
    return {
      childId, parentId: parent.id, retiredAt,
      ...(wt && wt.state === 'synced' ? { retainedWorktree: { id: wt.id, state: wt.state, branch: wt.branch ?? null } } : {}),
    }
  }
  /**
   * Rename the task label of an idle reusable delegate. The new name is reflected
   * immediately by status queries, delivery summaries, supervision cards and the
   * session-governance projection, and it is persisted for later wakeups and restarts.
   *
   * @param {object} parent Root agent that owns the delegate.
   * @param {string} childId Delegate child id.
   * @param {string} description New non-empty task label; surrounding whitespace is trimmed.
   * @param {AbortSignal} [signal] Cancellation signal.
   * @returns {Promise<{ childId: string, parentId: string, label: string }>} The stored label.
   */
  const renameDelegate = async (parent, childId, description, signal) => {
    assertActive()
    signal?.throwIfAborted?.()
    const row = stateStore.getDelegate(childId)
    const known = writes.get(childId) ?? row
    if (!known || known.parentId !== parent.id || known.batchId) {
      throw new Error(t('只能修改当前根会话直接委派的子代理任务名。', 'Only subagents directly delegated by the current root session can be renamed.', parent))
    }
    assertReusable(childId, known)
    const current = writes.get(childId) ?? hydrateWrite(stateStore.getDelegate(childId) ?? row)
    const terminalStates = ['ended', 'completed', 'failed', 'aborted', 'interrupted']
    const idle = !current.attempt && !settlingChildren.has(childId) && !wakeupRefusal(childId, current) &&
      (current.ended === true || terminalStates.includes(current.dispatchState))
    if (!idle) {
      throw new Error(t('运行中的子代理不支持修改任务名，请待其结束后编辑。', 'Cannot rename a running subagent; edit after it finishes.', parent))
    }
    const newLabel = description.trim()
    const at = Date.now()
    current.label = newLabel
    timeline.recordRenamed({ parentId: parent.id, childId, label: newLabel, at })
    supervision.supervisor.relabel?.(childId, newLabel)
    retry.relabel?.(childId, newLabel)
    await persistDelegate(childId, current)
    return { childId, parentId: parent.id, label: newLabel }
  }
  /**
   * Read one delegate child's complete turn report for delegate_status(action: "result").
   * Ownership is checked against the root agent id; the turn log is read live or cold, then
   * falls back to the latest in-memory closing message when no events are available.
   *
   * @param {{ parentId: string, childId: string, turn?: number, offset?: number, pageSize?: number }} args
   * @returns {Promise<{ text: string, details: object }>} Page slice and structured extraction metadata.
   */
  const readChildResult = async ({ parentId, childId, turn, offset, pageSize }) => {
    const loc = localeFor(parentId)
    const en = isEnglish(loc)
    const live = writes.get(childId)
    const persisted = stateStore.getDelegate(childId)
    if (live?.parentId !== parentId && persisted?.parentId !== parentId) {
      throw new Error(en
        ? `Subagent ${childId} was not found among direct delegates of the current root session; cannot read its report.`
        : '未找到当前根会话直接委派的子代理 ' + childId + '，无法读取其报告。')
    }
    const events = await readSessionEvents({ sessionQuery: optionalSessionQuery(), sessions: ctx.sessions, sessionId: childId })
    let turns = indexChildTurns(events ?? [], { parentId })
    if (turns.length === 0) turns = fallbackTurnFromLastMessage(lastAssistantMessages.get(childId))
    if (turns.length === 0) {
      throw new Error(en
        ? `No report available to read: subagent ${childId} has no session log or recent reply record yet.`
        : '暂无可读取的报告：子代理 ' + childId + ' 暂无会话日志或最近回复记录。')
    }
    const targetTurn = turn ?? turns[turns.length - 1].turn
    const formatted = formatChildTurnResult(turns, { childId, turn: targetTurn, offset, pageSize, locale: loc })
    const swallowed = detectSwallowedReport(turns)
    const notice = turn === undefined && swallowed !== null && swallowed.likelyTurn !== formatted.details.turn
      ? (en
        ? `Note: Turn ${swallowed.likelyTurn} delivery (${swallowed.likelyChars} chars) may have been superseded by the short turn ${swallowed.latestTurn} reply (${swallowed.latestChars} chars, triggered by parent-message); read the full turn ${swallowed.likelyTurn} output via delegate_status(action: "result", childId: "${childId}", turn: ${swallowed.likelyTurn}).\n`
        : '提醒：第 ' + swallowed.likelyTurn + ' 轮交付（' + swallowed.likelyChars + ' 字）疑似被第 ' + swallowed.latestTurn + ' 轮短回复（' + swallowed.latestChars + ' 字，parent-message 触发）覆盖；可用 delegate_status(action: "result", childId: "' + childId + '", turn: ' + swallowed.likelyTurn + ') 读取第 ' + swallowed.likelyTurn + ' 轮完整原文。\n')
      : ''
    return {
      text: notice + formatted.text,
      details: {
        ...formatted.details,
        ...(notice ? { notice: notice.trimEnd() } : {}),
        ...(swallowed !== null ? { swallowedReport: swallowed } : {}),
      },
    }
  }
  const delegateStatusTool = createDelegateStatusTool({
    defineTool: defineReadyTool,
    compileParameters: hostCompileParameters,
    readChildResult,
    batchResults,
    batchJobs,
    resolveSessionConfig: sessionTools.resolveSessionConfig,
    timeline,
    toolName: DELEGATE_STATUS_TOOL_NAME,
    editNextTurn,
    // A running child only supports incremental write-scope expansion. Refuse a
    // combined scope + model edit before editNextTurn can mutate its lease.
    beforeWriteAndModelEdit(parent, childId) {
      const record = writes.get(childId) ?? stateStore.getDelegate(childId)
      if (record && record.parentId === parent.id && isLiveRunningRecord(childId, record)) {
        assertActive()
        assertReusable(childId, record)
        const refusal = worktreeResumeRefusal(childId)
        if (refusal) throw new Error(refusal)
        throw new Error(t(
          '运行中的子代理仅支持实时增量扩展 writeScope，不支持同时切换模型，请待其结束后编辑或新建子代理。',
          'A running subagent only supports live incremental writeScope expansion and cannot switch models simultaneously; edit after it finishes or delegate a new subagent.',
          parent,
        ))
      }
    },
    fallbackWhitelistFor,
    switchModel,
    retireChild,
    renameDelegate,
    wakeActionFor({ childId, parentId }) {
      const row = writes.get(childId) ?? stateStore.getDelegate(childId)
      if (row?.parentId !== parentId) return null
      const key = wakeups.get(childId)?.key ?? row.wakeActionKey
      if (!key) return null
      const action = actionLedger.get(key)
      if (!action) return { key, phase: 'unknown' }
      return action.parentId === parentId && action.childId === childId ? action : null
    },
    isRootAgent: (agent) => !isDelegatedChild(agent),
    getLocale: localeFor,
    getStreamActivity: (childId) => streamActivity.get(childId),
  })
  own(() => ctx.tools.register(delegateStatusTool), `orchestrator: ${DELEGATE_STATUS_TOOL_NAME} tool`)
  /**
   * List terminal batches owned by a root session with a short preview of each final result.
   * Never rejects: a missing, closed or unreadable store yields an empty list.
   *
   * @param {string} sessionId Root session id that owns the batches.
   * @returns {Promise<Array<object>>} Batch summaries with a preview field.
   */
  const listFinishedBatches = async (sessionId) => {
    let summaries
    try {
      summaries = await batchResults.listFinished(sessionId)
    } catch (error) {
      warn(t('无法列出已完成批次：' + messageOf(error), 'failed to list finished batches: ' + messageOf(error)))
      return []
    }
    const rows = []
    for (const summary of summaries) {
      let preview = ''
      if (summary.status === 'interrupted') {
        rows.push({ ...summary, preview })
        continue
      }
      try {
        const page = await batchResults.read({ owner: sessionId, batchId: summary.batchId, offset: 0, limit: 200 })
        preview = page.text.slice(0, 200)
      } catch (error) {
        warn(t('无法读取批次 ' + summary.batchId + ' 的预览：' + messageOf(error), `failed to read preview for batch ${summary.batchId}: ${messageOf(error)}`))
      }
      rows.push({ ...summary, preview })
    }
    return rows
  }
  /**
   * Read up to maxChars of a batch's final result text, concatenating pages without gaps.
   *
   * @param {string} sessionId Root session id that owns the batch.
   * @param {string} batchId Batch identifier.
   * @param {{ maxChars?: number }} [options] Character budget, default 120000.
   * @returns {Promise<{ text: string, truncated: boolean, meta: object } | null>} null when unavailable.
   */
  const readBatchText = async (sessionId, batchId, { maxChars = 120000 } = {}) => {
    if (typeof sessionId !== 'string' || sessionId.trim() === '' || typeof batchId !== 'string' || batchId.trim() === '') return null
    if (typeof maxChars !== 'number' || !Number.isFinite(maxChars) || maxChars <= 0) return null
    const budget = Math.floor(maxChars)
    try {
      await batchResults.open()
      const first = await batchResults.read({
        owner: sessionId, batchId: batchId.trim(), offset: 0, limit: Math.min(16000, Math.max(16, budget)),
      })
      let text = first.text.slice(0, budget)
      if (first.text.length > budget) return { text, truncated: true, meta: first.meta }
      let next = first.nextOffset
      while (next !== null && text.length < budget) {
        const remaining = budget - text.length
        const page = await batchResults.read({
          owner: sessionId, batchId: batchId.trim(), offset: next, limit: Math.min(16000, Math.max(16, remaining)),
        })
        if (text.length + page.text.length > budget) {
          text += page.text.slice(0, remaining)
          return { text, truncated: true, meta: first.meta }
        }
        text += page.text
        next = page.nextOffset
      }
      return { text, truncated: next !== null, meta: first.meta }
    } catch (error) {
      warn(t('无法读取批次 ' + batchId + ' 的正文：' + messageOf(error), `failed to read body for batch ${batchId}: ${messageOf(error)}`))
      return null
    }
  }
  /**
   * Look up the display name and task label for a delegate child across live and persisted records.
   *
   * @param {string} childId Delegate child id.
   * @returns {{ agentName?: string, label?: string } | null} Display fields, or null when unknown.
   */
  const getDelegateInfo = (childId) => {
    if (typeof childId !== 'string' || childId === '') return null
    try {
      const timelineEntry = timeline.exportEntries().find((entry) => entry.childId === childId)
      const record = writes.get(childId) ?? stateStore.getDelegate(childId) ?? timelineEntry
      if (!record) return null
      const agentName = typeof record.agentName === 'string' && record.agentName.trim() !== '' ? record.agentName : undefined
      const label = typeof record.label === 'string' && record.label.trim() !== '' ? record.label : undefined
      if (agentName === undefined && label === undefined) return null
      return { ...(agentName !== undefined ? { agentName } : {}), ...(label !== undefined ? { label } : {}) }
    } catch (error) {
      warn(t('无法读取子代理 ' + childId + ' 的摘要信息：' + messageOf(error), `failed to read digest metadata for subagent ${childId}: ${messageOf(error)}`))
      return null
    }
  }
  const digestSource = { listFinishedBatches, readBatchText, getDelegateInfo }
  own(() => {
    if (typeof ctx.provide !== 'function') return undefined
    try { return ctx.provide('orchestratorDigestSource', digestSource) } catch (error) {
      warn(t('注册摘要数据源失败：' + messageOf(error), 'failed to register digest source: ' + messageOf(error)))
      return undefined
    }
  }, 'orchestrator: digest source')
  const worktreeManageTool = createPersistentWorktreeTool({
    isWakePending(id) {
      const record = writes.get(id) ?? stateStore.getDelegate(id)
      return Boolean(record && wakeupRefusal(id, record))
    },
    worktrees, stateStore, timeline, assertActive, persist,
    onClosed(record) {
      const write = writes.get(record.childId)
      if (write?.worktree?.id === record.id && write.attempt === undefined) writes.delete(record.childId)
      reviewContext.forget(record.parentId, record.id)
    },
    isRootAgent: (exec) => Boolean(exec?.agent) && !isDelegatedChild(exec.agent),
    defineTool: defineReadyTool,
    compileParameters: hostCompileParameters,
    resolveWorkingDirectory,
    resolveDeleteAfterMerge: (exec) => turnFreeze.effectiveFor(exec?.agent).deleteWorktreeAfterMerge === true,
    getLocale: localeFor,
  })
  own(() => ctx.tools.register(worktreeManageTool), `orchestrator: ${worktreeManageTool.name} tool`)

  // Resolve exactly as the native tool does without changing its argument contract.
  const resolveMessageTarget = async (exec) => {
    const target = exec.arguments?.agent
    if (typeof target !== 'string' || target === '') return {}
    const loc = localeFor(exec?.agent)
    return runWithLocale(loc, async () => {
    if (deadlineUpdate) await deadlineUpdate
    assertActive()
    let childId = target
    let refusal = worktreeResumeRefusal(childId)
    if (!refusal && (writes.size > 0 || worktrees.getChildWorktreeMap().size > 0 ||
        stateStore.listDelegates().length > 0) && typeof ctx.subagents.resolveName === 'function') {
      childId = (await ctx.subagents.resolveName(exec.agent, target, exec.signal)) ?? target
      assertActive()
      refusal = worktreeResumeRefusal(childId)
    }
    const row = stateStore.getDelegate(childId)
    const record = writes.get(childId) ?? row
    if (record && !isDelegatedChild(exec.agent) && record.parentId !== exec.agent?.id) {
      throw new Error(pickLocale(loc, '[cross-root] 请选择当前根会话的子代理。', '[cross-root] Select a subagent owned by the current root session.'))
    }
    if (refusal) {
      if (record) assertReusable(childId, record)
      throw new Error(refusal)
    }
    if (!record) return { childId }
    const blocked = wakeupRefusal(childId, record)
    if (blocked) throw new Error(pickLocale(loc, `唤醒门禁拒绝 send_message：${blocked}`, `Wakeup gate refused send_message: ${blocked}`))
    const identity = wakeIdentity(childId, record)
    const hostState = await inspectChild(identity)
    assertActive()
    if (batchStages.has(childId)) {
      throw new Error(pickLocale(loc, '阶段执行中，请在条目结算后续跑。', 'Stage is still running; resume after the item settles.'))
    }
    const managed = record.parentId === exec.agent?.id && !record.batchId && !isDelegatedChild(exec.agent)
    if (hostState.running && !hostState.ownershipMismatch) {
      return { childId, managed }
    }
    assertReusable(childId, writes.get(childId) ?? record)
    if (managed) {
      const effective = turnFreeze.effectiveFor(exec.agent)
      if (effective.enabled && effective.childReusePolicy === 'independent') {
        throw new Error(pickLocale(loc,
          '[delegate-independent] 独立派发模式不允许唤醒闲置子代理，请用 delegate 新建任务。',
          '[delegate-independent] Independent dispatch policy forbids waking idle subagents; start a new task with delegate.'))
      }
    }
    if (record.batchId) {
      throw new Error(pickLocale(loc, '批次正在结算或当前阶段绑定不明确，请先查看批次成果。', 'Batch is still settling or stage binding is unclear; check batch results first.'))
    }
    const current = writes.get(childId) ?? stateStore.getDelegate(childId)
    if (current?.parentId !== record.parentId || wakeupRefusal(childId, current) || identity.runId !== current.runId) {
      throw new Error(pickLocale(loc, '唤醒门禁拒绝 send_message：in-flight', 'Wakeup gate refused send_message: in-flight'))
    }
    if (current.attempt || !settled(childId, current)) {
      throw new Error(pickLocale(loc, '原运行仍在结算，请稍后向同一代理重试。', 'Previous run is still settling; retry messaging this subagent shortly.'))
    }
    const host = inactiveEnough(hostState, current) && hostState.presence === 'unknown'
      ? { ...hostState, presence: 'persisted-inactive', running: false } : hostState
    const gate = evaluateWakeupGate({ ...identity, kind: 'resume', worktrees: stagedGateWorktrees(childId), hostState: host, actionLedger })
    if (!gate.allowed) throw new Error(pickLocale(loc, `唤醒门禁拒绝 send_message：${gate.reason}`, `Wakeup gate refused send_message: ${gate.reason}`))
    return { childId, row, identity, key: gate.actionKey, managed }
    })
  }

  // Early preflight keeps lock refusals visible to direct and Code Mode callers. Reserve
  // only in tools/execute, after the host's approval and remaining pre-execute guards.
  listen('tools/pre-execute', async (exec, next) => {
    const decision = await next()
    if (decision?.kind === 'deny') return decision
    if (exec.name !== 'send_message') {
      if (exec.agent && !isDelegatedChild(exec.agent)) {
        const effective = turnFreeze.effectiveFor(exec.agent)
        if (effective.enabled && effective.mainAgentCollaborationEnabled) {
          if (restoring) await readyPromise
          const reason = checkCollaborationWrite(exec, {
            worktrees, writeLeases, warn, resolveWorkingDirectory, getLocale: localeFor,
          })
          if (reason) return { kind: 'deny', reason }
        }
      }
      return decision
    }
    if (restoring) await readyPromise
    try {
      await resolveMessageTarget(exec)
      return decision
    } catch (error) {
      return {
        kind: 'deny',
        reason: t(
          `无法核验 send_message 目标「${exec.arguments?.agent}」：${messageOf(error)}`,
          `Unable to verify send_message target "${exec.arguments?.agent}": ${messageOf(error)}`,
          exec?.agent,
        ),
      }
    }
  }, { global: true })

  /**
   * Root-initiated interrupt_agent calls register a one-shot aborted wake-up token
   * before the host request runs, so the trailing aborted settlement never wakes the root.
   * @param {object} exec
   * @param {Function} next
   * @returns {Promise<unknown>}
   */
  const interceptInterrupt = async (exec, next) => {
    const target = exec?.arguments?.agent
    if (disposing || !exec?.agent || isDelegatedChild(exec.agent)) return next()
    if (typeof target !== 'string' || target === '') return next()
    const dispatchOn = dispatchEnabled(exec.agent)
    const hasManaged = writes.size > 0 || stateStore.listDelegates().length > 0
    let childId = target
    if ((hasManaged || dispatchOn) && typeof ctx.subagents?.resolveName === 'function') {
      try {
        childId = (await ctx.subagents.resolveName(exec.agent, target, exec.signal)) ?? target
      } catch {
        childId = target
      }
    }
    const record = typeof childId === 'string' && childId !== ''
      ? (writes.get(childId) ?? stateStore.getDelegate(childId)) : undefined
    const owned = record !== undefined && record !== null && record.parentId === exec.agent.id
    const dispatchScoped = dispatchOn && typeof childId === 'string' && childId !== ''
    if (!owned && !dispatchScoped) return next()
    let settle
    const outcomePromise = new Promise((resolve) => { settle = resolve })
    if (!wakeupSuppressor.register(exec.agent.id, childId, outcomePromise, { stopReason: 'aborted' })) return next()
    let resolved = false
    const finish = (outcome) => {
      if (resolved) return
      resolved = true
      settle(outcome)
    }
    try {
      const result = await next()
      finish(result?.isError !== true && result?.value?.accepted === true ? 'interrupted' : 'keep')
      return result
    } catch (error) {
      finish('keep')
      throw error
    }
  }

  listen('tools/execute', async (exec, next) => {
    if (exec.name === 'run_code') return turns.transport(exec, next)
    if (exec.name === 'cua_run_code') {
      const gate = gates.get(exec.agent?.id)
      return gate ? gate.runCuaProgram(exec, next) : next()
    }
    if (exec.name === 'interrupt_agent') return interceptInterrupt(exec, next)
    if (exec.name !== 'send_message') return next()
    if (restoring) await readyPromise
    const loc = localeFor(exec?.agent)
    return runWithLocale(loc, async () => {
    const target = await resolveMessageTarget(exec)
    const { childId, row, identity, key: actionKey, managed } = target
    const deliver = () => managed ? turns.deliver(exec, next) : next()
    if (!identity) {
      const result = await deliver()
      if (!disposing && managed && result?.isError !== true && (result?.isError === false || result?.value?.messageId)) {
        const effective = turnFreeze.effectiveFor(exec.agent)
        if (effective.enabled && !effective.mainAgentCollaborationEnabled) {
          try {
            supervision.supervisor.noteCorrection?.(childId, supervision.headSeq(childId))
          } catch (error) {
            warn(pickLocale(loc, `无法更新纠偏游标：${messageOf(error)}`, `failed to update correction cursor: ${messageOf(error)}`))
          }
        }
      }
      return result
    }
    const current = writes.get(childId) ?? hydrateWrite(row)
    if (identity.runId !== current.runId || !settled(childId, current)) {
      throw new Error(pickLocale(loc, '唤醒门禁拒绝 send_message：in-flight', 'Wakeup gate refused send_message: in-flight'))
    }
    const currentWorktree = current.worktree && !current.batchId ? worktrees.get(current.worktree.id) : null
    if (currentWorktree?.state === 'synced') {
      const synced = await worktrees.syncToHead(currentWorktree.id)
      assertActive()
      exec.signal?.throwIfAborted?.()
      if (!synced.ok) throw new Error(synced.message ?? formatWorktreeError(synced.code, undefined, loc))
      if (synced.worktree) {
        current.worktree = synced.worktree
        if (synced.synced) {
          await putTree(synced.worktree.id)
          timeline.recordWorktreeState(childId, {
            parentId: current.parentId, id: synced.worktree.id, state: synced.worktree.state,
            mergeCommit: synced.worktree.mergeCommit, conflictFiles: [],
          })
        }
      }
    }
    return performWake({ childId, record: current, kind: 'resume', identity, actionKey,
      async submit(reservation) {
        exec.signal?.throwIfAborted?.()
        if (reservation.observed) {
          throw new Error(pickLocale(loc, '宿主已启动该子代理，未重复唤醒。', 'Host has already started this subagent; duplicate wakeup skipped.'))
        }
        reservation.submitted = true
        const result = await deliver()
        const messageId = result?.value?.messageId
        const accepted = result?.isError === true ? false : (result?.isError === false || messageId ? true : undefined)
        return { result, accepted, messageId }
      },
    })
    })
  }, { global: true })
  /**
   * The live guard of every gated main agent, keyed by agent id. One predicate covers every
   * name — global, scope-local, and calls nested inside `run_code` — so nothing has to be
   * rebuilt when the panel or the registry changes; it is dropped with the agent.
   */
  const dispatchEnabled = (subject) => sessionTools.resolveSessionConfig(subject).enabled

  const gates = new Map()

  const installFor = (agent) => installGate({
    agent,
    allowed: turnFreeze.allowedFor,
    enabled: turnFreeze.enabledFor,
    locale: localeFor,
    checkSupervision: (current, tool, options) => supervisionTurnState.checkTool(current.id, currentTurnOf(current), tool, options),
  })

  /**
   * The Allowed Tools panel must offer every tool the host really has, including the ones
   * other plugins and MCP servers register after this plugin loaded. A web client cannot
   * enumerate tools, so the catalog is published through this plugin's config
   * (lib/catalog.js) and announced on the settings event the client mirror refreshes on.
   * A burst of registrations is one debounced read, and an unchanged catalog publishes
   * nothing at all. The first read runs here: later registrations announce themselves on
   * `tools/change`.
   */
  own(() => () => catalog.dispose(), 'orchestrator: tool catalog')
  listen('tools/change', () => {
    // Publishing keeps the panel's checklist complete. Nothing else has to happen: the
    // model-facing table is filtered per request by the surface wrapper below.
    catalog.schedule()
  })
  catalog.publish()

  /**
   * Filtering the legacy definitions or the shared registry source makes the main agent's whitelist
   * and a child's own deny list apply from the very first request of a session, without a
   * single `tools.restrict` call — and therefore without the `tools/change` storm that used
   * to make `dsh-ops` hide and re-hide the official `read`/`glob`/`grep` on every dispatch
   * (a request built inside that window saw them appear, the next saw them vanish, and the
   * cached prompt prefix was lost each time).
   */
  const { rootRuleContext } = registerRootPromptContext({
    ctx, own, dispatchEnabled: turnFreeze.enabledFor, allowedToolsFor: turnFreeze.allowedFor,
    resolveSessionConfig: turnFreeze.effectiveFor, sessionTools, writes, timeline, isDelegatedChild, localeFor,
  })
  own(
    () =>
      installToolSurface({
        tools: ctx.tools,
        allowed: turnFreeze.allowedFor,
        inlineRootRules: typeof rootRuleContext?.section !== 'function' && typeof rootRuleContext?.context !== 'function',
        resolveSessionConfig: turnFreeze.effectiveFor,
        describeDelegate: delegateTool.describeFor,
        isNativeTeamEnabled,
        enabled: turnFreeze.enabledFor,
        locale: localeFor,
        delegateInheritContextEnabled: (subject) => {
          const effective = turnFreeze.effectiveFor(subject)
          return effective.delegateInheritContextEnabled &&
            resolveEffectiveAgentPreset({ defaultPreset: effective.workerAgentPreset }) === undefined
        },
        describeOrchestrate: orchestrateTool.describeFor,
        describeWorktreeManage: worktreeManageTool.describeFor,
      }),
    'orchestrator: tool surface',
  )

  const hydrateWrite = (row, { active = false, agent } = {}) => {
    const worktree = row.worktreeId ? worktrees.get(row.worktreeId) : undefined
    const lease = row.leaseId && writeLeases.get(row.leaseId)
    const scope = row.readOnly ? null : normalizeScope(row.writeScope ?? [], row.cwd)
    const record = {
      ...row, worktree, agent, ended: !active, entries: lease?.entries ?? scope?.entries,
      attempt: active ? { lease } : undefined,
    }
    writes.set(row.childId, record)
    if (active && row.batchId && lease) detachedBatchLeases.add(lease.leaseId)
    return record
  }
  const armRun = (childId, record, { resumed = false, startedAt = Date.now() } = {}) => {
    if (record.batchId) return
    supervision.supervisor.track({
      childId, parentId: record.parentId, runId: record.runId, label: record.label,
      startedAt, resumed, readOnly: record.readOnly, cwd: record.cwd, writeScope: record.entries,
      ...(resumed && { sinceSeq: supervision.headSeq(childId) }),
    })
  }
  const runStarted = (childId, record, agent, runId) => {
    const reservation = wakeups.get(childId)
    const actionKey = reservation?.key ?? record.wakeActionKey
    const previousRun = reservation?.identity.runId ?? actionLedger.get(actionKey)?.runId
    if (actionKey && (!runId || runId === previousRun)) return
    if (record.worktree) {
      const review = worktrees.reopenForRetry(record.worktree.id)
      // A retried attempt reopens the checkout; its earlier fingerprint is stale.
      if (review?.state === 'active') reviewContext.forget(record.parentId, record.worktree.id)
      timeline.recordWorktreeState(childId, {
        parentId: record.parentId, id: record.worktree.id, state: review?.state, conflictFiles: review?.conflictFiles,
      })
      background(putTree(record.worktree.id))
    }
    const changedRun = runId && record.runId !== runId
    record.runId = runId ?? record.runId
    record.agent = agent
    timeline.recordRunStarted({ childId, parentId: record.parentId, runId })
    if (reservation) {
      reservation.observed = true
      reservation.completed = true
      // A cold resume from the host prepares its replacement non-reversibly, so the
      // confirmation hook exists only for the plugin's own reversible wake reservation.
      record.attempt?.replacement?.commit?.()
      wakeups.delete(childId)
    }
    if (actionKey && !retry.has(childId)) retry.track(childId, { parentId: record.parentId, label: record.label, activeRoute: record.activeRoute, routeSource: record.routeSource })
    if (changedRun && (hasStorage || reservation)) armRun(childId, record, { resumed: true })
    if (actionKey) {
      record.wakeActionKey = null
      return persistDelegate(childId, record).then(() => actionLedger.markDone(actionKey))
    }
    return persistDelegate(childId, record)
  }
  const resumeFromHost = async (agent, childId, runId, parentId) => {
    if (disposing || startupError) return
    const refusal = worktreeResumeRefusal(childId)
    if (refusal) { warn(refusal); return }
    const row = stateStore.getDelegate(childId)
    const record = writes.get(childId) ?? (row && !row.batchId && hydrateWrite(row))
    if (!record || record.batchId || (parentId && record.parentId !== parentId)) return
    if (record.runId === runId && runId && !record.ended) return
    const durableWake = record.wakeActionKey && actionLedger.get(record.wakeActionKey)
    if (durableWake && durableWake.phase !== 'done') {
      // A new host run can resolve an ambiguous dispatch using the scope already persisted.
      if (!runId || runId === durableWake.runId) return
      if (!record.attempt) {
        const lease = row?.leaseId && writeLeases.get(row.leaseId)
        if (!record.readOnly && !lease) {
          throw new Error(t('无法验证宿主已恢复运行的写租约。', 'Unable to verify the write lease for a host-resumed run.', record.parentId))
        }
        record.attempt = { lease }
        record.ended = false
      }
      return runStarted(childId, record, agent, runId)
    }
    let reservation = wakeups.get(childId)
    if (!reservation) {
      const identity = wakeIdentity(childId, record)
      const key = makeResumeActionKey({ ...identity, interruptedRunId: identity.runId })
      reservation = { kind: 'resume', key, identity }
      wakeups.set(childId, reservation)
      const prepared = await actionLedger.prepare(key, { ...identity, kind: 'resume', interruptedRunId: identity.runId })
      if (!prepared.ok) {
        wakeups.delete(childId)
        warn(t(`未重复挂接 ${childId} 的恢复动作：${prepared.reason}`, `did not re-attach resume action for ${childId}: ${prepared.reason}`))
        return
      }
    }
    if (disposing) return
    reservation.observed = true
    if (reservation.kind === 'retry' && !reservation.submitted) {
      // A host-side resume won before the plugin called prompt().
      await actionLedger.markAccepted(reservation.key)
    }
    if (!record.attempt) {
      await prepareWriteRetry(childId, record)
      record.wakeActionKey = reservation.key
      if (!retry.has(childId)) retry.track(childId, { parentId: record.parentId, label: record.label, activeRoute: record.activeRoute, routeSource: record.routeSource })
      armRun(childId, record, { resumed: true })
      await saveAttempt(childId, record)
    } else if (record.runId && runId && record.runId !== runId) {
      // A new native run cannot inherit a still-open, different attempt.
      warn(t(`子代理 ${childId} 的活动代次不匹配；保留原租约`, `active run generation mismatch for subagent ${childId}; keeping existing lease`))
      return
    }
    if (!disposing) {
      if (!retry.has(childId)) retry.track(childId, { parentId: record.parentId, label: record.label, activeRoute: record.activeRoute, routeSource: record.routeSource })
      await actionLedger.markAccepted(reservation.key)
      const activeRun = runId ?? hostRuns.get(childId)?.runId
      if (activeRun && activeRun !== reservation.identity.runId) await runStarted(childId, record, agent, activeRun)
    }
  }

  // The host may not mount cordis-plugin-timer, so use the platform timer through
  // the existing effect lifecycle. The period is fixed at 5 s because a tick only
  // compares clocks; a child's log is read only once it is due, so this keeps the
  // 10-second minimum interval prompt without a configurable scan. `unref` keeps a
  // short-lived CLI test process from hanging on an interval the host would own.
  const scanMs = 5000
  let scanning = false
  const timer = setInterval(() => {
    if (restoring || disposing || scanning || startupError) return
    scanning = true
    const before = new Map(supervision.supervisor.exportCursors().map((row) => [row.childId, JSON.stringify(row)]))
    const scan = async () => {
      try {
        await supervision.supervisor.tick()
        if (!disposing && hasStorage) {
          for (const cursor of supervision.supervisor.exportCursors()) {
            if (before.get(cursor.childId) !== JSON.stringify(cursor)) {
              const record = writes.get(cursor.childId)
              if (record?.attempt) await persistDelegate(cursor.childId, record)
            }
          }
        }
      } catch (error) {
        warn(t(`巡检失败：${messageOf(error)}`, `supervision tick failed: ${messageOf(error)}`))
      } finally {
        scanning = false
      }
    }
    return scan()
  }, scanMs)
  timer?.unref?.()
  const stopTimer = () => clearInterval(timer)
  if (legacyEffects) ctx.effect(() => stopTimer, 'orchestrator: supervision timer')

  // Host lifecycle events use the parent as carrier, so both listeners are global.
  const handleSubagentStart = queueLifecycle(async (info) => {
    const childId = info?.id
    if (typeof childId !== 'string' || childId === '') return
    const agent = ctx.agents?.get?.(childId)
    const { parentSessionId: parentId, runId } = info
    if (runId && endedRuns.has(runId)) return
    const record = writes.get(childId)
    if (typeof parentId === 'string' && record !== undefined && parentId !== record.parentId) return
    stageRuns.observe(info)
    // A fresh activation can return its handle before the host announces the run.
    const stage = batchStages.get(childId)?.children.get(childId)
    if (runId && stage && !stage.reused && !stage.ended && stage.record.parentId === parentId && !stage.record.runId) {
      stage.record.runId = runId
      timeline.recordRunStarted(stage.record)
    }
    rememberRecent(hostRuns, childId, { parentId, runId, agent })
    earlyEnds.delete(childId)
    earlyDisposals.delete(childId)
    // A wake reserves the prior run. A start carrying a different (or previously unknown)
    // run is the activation that reservation was waiting for, even if the record still
    // names the old run; settle the wake immediately so running corrections are not blocked.
    const activeWake = wakeups.get(childId)
    const wakeKey = activeWake?.key ?? record?.wakeActionKey
    const wakeRunId = activeWake?.identity?.runId ?? (wakeKey ? actionLedger.get(wakeKey)?.runId : undefined)
    const isWakeRunStart = Boolean(record?.attempt && wakeKey && runId && (!wakeRunId || runId !== wakeRunId))
    if (hasStorage) {
      if (batchStages.has(childId)) return
      if (record?.attempt && (!record.runId || !runId || record.runId === runId || isWakeRunStart)) {
        return runStarted(childId, record, agent, runId)
      }
      const row = stateStore.getDelegate(childId)
      if (row && !row.batchId && row.runId !== runId) {
        return resumeFromHost(agent, childId, runId, parentId).catch((error) => warn(messageOf(error)))
      }
      return
    }
    // Keep the legacy Worktree lifecycle fallback for starts outside the tool path.
    if (record?.ended && record.attempt === undefined && runId && (keepWorktreeWrite(record) || record.pendingNextTurn)) {
      try {
        await prepareWriteRetry(childId, record)
        if (!retry.has(childId)) retry.track(childId, { parentId: record.parentId, activeRoute: record.activeRoute, routeSource: record.routeSource })
      } catch (error) {
        warn(t(`无法为子代理 ${childId} 的返工登记租约：${messageOf(error)}`, `failed to register rework lease for subagent ${childId}: ${messageOf(error)}`))
      }
    }
    if (record?.attempt !== undefined && (!record.runId || !runId || record.runId === runId || isWakeRunStart)) {
      return runStarted(childId, record, agent, runId)
    }
  })
  listen('subagent/start', (info) => {
    const childId = info?.id
    if (typeof childId === 'string' && childId !== '') {
      const parentId = info.parentSessionId ?? writes.get(childId)?.parentId
      if (typeof parentId === 'string' && parentId !== '') {
        wakeupSuppressor.clearChild(parentId, childId, 'aborted')
      }
    }
    return handleSubagentStart(info)
  }, { global: true })
  const receiveEnd = queueLifecycle(settleChild)
  listen('subagent/end', (info) => {
    stageRuns.observe(info, true)
    rememberLastAssistantMessage(info)
    if (typeof info?.id === 'string') streamActivity.forget(info.id)
    if (bufferingLifecycle && info?.id && info.runId) {
      pendingEnds.add(endIdentity(info.id, info.parentSessionId, info.runId))
    }
    const outcomePromise = receiveEnd(info)
    if (!bufferingLifecycle && !disposing && info?.stopReason === 'error' && outcomePromise) {
      const record = writes.get(info.id)
      if (record && !record.batchId) wakeupSuppressor.register(record.parentId, info.id, outcomePromise)
    }
    return outcomePromise
  }, { global: true })

  // DSH 0.4.0 streams live deltas here instead of writing them into session.log.
  listen('agent/assistant-stream', (payload) => {
    const agent = payload?.agent
    const frame = payload?.frame
    const childId = agent?.id
    if (typeof childId !== 'string' || childId === '') return
    if (frame === null || typeof frame !== 'object') return
    if (!writes.has(childId) || !isDelegatedChild(agent)) return
    streamActivity.observeFrame(childId, frame)
  }, { global: true })

  // 6A stage 1: only after the host waterfall (including the native LLM retry) declined
  // to handle the failed request attempt, offer a bounded same-model retry hint.
  // Never switch models here; route fallback happens only at the turn end boundary.
  listen('agent/request-finish', async (payload, next) => {
    const decision = await next()
    if (decision !== undefined || disposing) return decision
    if (!payload?.agent || !isDelegatedChild(payload.agent)) return decision
    const kind = payload.reason?.kind
    if (kind !== 'error' && kind !== 'aborted') return decision
    if (!payload.reason.failure) return decision
    return retry.handleRequestError(payload.agent.id, { ...payload, failure: payload.reason.failure })
  }, { global: true })

  /** Registration also covers roots that were already alive when the plugin mounted. */
  const registerRootAgent = (agent) => {
    if (agent === undefined || agent === null || isDelegatedChild(agent)) return
    if (rootAgents.get(agent.id) === agent) return
    const previous = rootAgents.get(agent.id)
    if (previous !== undefined) unregisterRootAgent(previous)
    const gate = installFor(agent)
    gates.set(agent.id, gate)
    rootAgents.set(agent.id, agent)
    sessionToRootAgent.set(agent.session, agent)
    todoTracker.bind(agent)
    switchNotices.observe(agent.id)
    immediateConfigNotices.seed(agent)
    if (!dispatchEnabled(agent)) return
    ctx.logger.info(
      `orchestrator: main agent ${agent.id}: armed whitelist gate (${gate.allowed.length} allowed: [${gate.allowed.join(', ')}])`,
    )
    if (gate.guardError !== undefined) {
      ctx.logger.warn(`orchestrator: main agent ${agent.id}: guard not installed: ${gate.guardError}`)
    }
  }

  const unregisterRootAgent = (agent) => {
    if (rootAgents.get(agent.id) !== agent) return
    rootAgents.delete(agent.id)
    wakeupSuppressor.clear(agent.id)
    turns.clear(agent)
    supervision.releaseClaimedNotices(agent)
    if (sessionToRootAgent.get(agent.session) === agent) sessionToRootAgent.delete(agent.session)
    supervisionTurnState.clearAgent(agent.id)
    todoTracker.forget(agent.session)
    switchNotices.forget(agent.id)
    immediateConfigNotices.forget(agent.id)
    turnFreeze.forget(agent.id)
    const gate = gates.get(agent.id)
    gates.delete(agent.id)
    try {
      gate?.dispose()
    } catch (error) {
      ctx.logger.warn(`orchestrator: main agent ${agent.id}: cannot lift the gate: ${messageOf(error)}`)
    }
  }

  own(() => () => {
    for (const agent of rootAgents.values()) unregisterRootAgent(agent)
    sessionToRootAgent.clear()
  }, 'orchestrator: root agents')

  const receiveResume = queueLifecycle(({ agent, runId }) => {
    if (!hasStorage) return hooks.onResumed(agent)
    return resumeFromHost(agent, agent.id, runId, agent.session?.header?.parentSession)
      .catch((error) => warn(t(`恢复子代理 ${agent.id} 失败：${messageOf(error)}`, `failed to resume subagent ${agent.id}: ${messageOf(error)}`)))
  })
  listen('agent/created', async (payload) => {
    if (disposing) return
    const agent = payload?.agent
    // A new root agent is the only place a preset or scope-local tool becomes visible,
    // so the catalog may have grown even though the registry itself did not change.
    catalog.schedule()
    if (agent === undefined || agent === null) return
    if (isDelegatedChild(agent)) {
      // Nothing is masked here any more: `installToolSurface` derives a child's deny list
      // from the scope itself, so the first request of a worker already lacks the pair and
      // no `tools/change` is announced. A `send_message` cold resume recreates an
      // interrupted worker, and its receipt was already settled, so supervision has
      // forgotten it; only a child this plugin dispatched is re-armed.
      if (payload?.source === 'resume') {
        // Cold-hydrating an idle child only to persist metadata (e.g. subagents.selectModel
        // or GUI inspection) does not start a new run. Never fabricate a running attempt,
        // lease, or resume wake action until an actual run is announced.
        if (selectingModelChildren.has(agent.id)) return
        if (hasStorage && !payload.runId && agent.status !== 'running') return
        return receiveResume({ agent, runId: payload.runId })
      }
      return
    }

    // Hydrate persisted session settings before registering the root's gate.
    if (hasStorage) await sessionTools.ready
    if (disposing) return
    registerRootAgent(agent)
    // A resumed agent with a parentSession that still read as a main agent means the
    // depth test degraded: the cold-resume regression looked exactly like this.
    if (payload?.source === 'resume' && agent.session?.header?.parentSession !== undefined) {
      ctx.logger.warn(
        `orchestrator: agent ${agent.id} resumed with a parentSession but no delegation depth; gated it as a main agent`,
      )
    }
  })

  const registerExistingRoots = () => {
    if (disposing) return
    try {
      for (const agent of ctx.agents?.list?.() ?? []) registerRootAgent(agent)
    } catch (error) {
      warn(`cannot register existing root agents: ${messageOf(error)}`)
    }
  }
  if (hasStorage) background(sessionTools.ready.then(registerExistingRoots))
  else registerExistingRoots()

  // A gated agent that goes away takes its guard with it: the entry is the only owner of
  // the disposer, so dropping it here must not leave a predicate behind.
  listen('agent/disposed', queueLifecycle((payload) => {
    const agent = payload?.agent
    const id = agent?.id
    // A root agent going away can drop its scope-local names from the catalog.
    catalog.schedule()
    if (typeof id !== 'string') return
    const record = writes.get(id)
    // On this host disposal can precede subagent/end or even the activation receipt.
    // Only this residency can release its lease; a stale disposal must not release a retry lease.
    streamActivity.forget(id)
    if (record !== undefined && !record.ended && !record.batchId && (record.agent === undefined || record.agent === agent)) {
      disposeWrite(id, record)
    } else if (record === undefined && !earlyEnds.has(id) && isDelegatedChild(agent)) {
      const hostRun = hostRuns.get(id)
      if (hostRun?.agent === agent && !endedRuns.has(hostRun.runId)) {
        rememberRecent(earlyDisposals, id, { ...hostRun, at: Date.now() })
      }
    }
    unregisterRootAgent(agent)
    supervision.scheduleReconcileInbox(id)
    if (isDelegatedChild(agent) && (record === undefined || record.agent === undefined || record.agent === agent)) {
      hooks.forget(id)
    }
  }))

  /**
   * The panel writes `enabled` and `allowedTools` as volatile config: the loader commits
   * those values into the running references and then announces the paths on this fiber.
   * Nothing has to be re-installed — the guard reads the switch per call and the surface
   * wrapper reads the whitelist per request — so this only recomputes idle deadlines and
   * refreshes supervision cadence. The tool catalog is runtime state read through
   * `getToolCatalog`, never a config field: there is nothing to republish here, and a
   * settings write cannot reset it.
   *
   * The switch itself is also recorded here, per live main agent, so the next turn can tell
   * the model what changed. Nothing is delivered now: a notice at this moment would splice
   * into a turn the user is still reading.
   */
  listen('loader/volatile-update', () => {
    if (disposing) return
    queueIdleRefresh()
    for (const id of gates.keys()) {
      try {
        const agent = rootAgents.get(id)
        if (agent) syncRootAgentConfig(agent)
        else switchNotices.observe(id)
      } catch (error) {
        warn(`cannot observe dispatch switch for ${id}: ${messageOf(error)}`)
      }
    }
    try {
      refreshSupervision()
    } catch (error) {
      warn(`cannot refresh supervision: ${messageOf(error)}`)
    }
  }, { global: true })

  /**
   * Deliver a recorded switch change at the start of the agent's next real model step.
   *
   * `agent/pre-step` is the host's waterfall right after `inbox.claim` and before the step
   * writes its `user/message` events. Appending there avoids `session/event` append
   * reentrancy, rides inside the user's own turn with zero extra bubbles or turns, and leaves
   * the pending flag untouched if an outer hook rejects or aborts the step.
   */
  listen('agent/inbox/claimed', (...args) => { if (!disposing) supervision.claimNotice(...args) }, { global: true })

  // Resolve the managed child behind a session object: the host may expose the child
  // id as the session id, or only give us the same object the live agent carries.
  const managedChildIdForSession = (session) => {
    const direct = session?.id ?? session?.sessionId
    if (typeof direct === 'string' && writes.has(direct)) return direct
    if (session === undefined || session === null) return undefined
    for (const [childId, record] of writes) {
      if (record.agent?.session === session) return childId
      if (direct !== undefined && record.agent?.session?.id === direct) return childId
    }
    return undefined
  }

  listen('session/event', (session, event) => {
    if (disposing) return
    const agent = sessionToRootAgent.get(session)
    // U4 / 6A: observe a managed child's own turn and signal events before the root-only
    // routing below returns. The retry policy caches the latest turn/end for settlement;
    // the hybrid supervisor gets the same turn-end as a non-urgent signal and uses DSH's
    // own repeat-tool reminder as a high-confidence, urgent loop signal.
    const childId = event?.type === 'turn/end' || event?.type === 'user/message'
      ? managedChildIdForSession(session) : undefined
    const managedChild = childId !== undefined && writes.has(childId) &&
      (agent === undefined || isDelegatedChild(agent))
    if (event?.type === 'turn/end' && managedChild) {
      const reason = event.data?.reason
      const turnEnd = {
        kind: reason?.kind,
        code: reason?.error?.code,
        status: reason?.error?.status,
        cancelCause: typeof reason?.reason === 'string' ? reason.reason : reason?.reason?.kind,
        message: reason?.error?.message,
      }
      retry.recordTurnEnd(childId, turnEnd)
      const childRecord = writes.get(childId)
      if (reason?.kind === 'aborted' && turnEnd.cancelCause === 'user' && childRecord && !childRecord.batchId) {
        wakeupSuppressor.register(childRecord.parentId, childId, 'user-aborted', { stopReason: 'aborted' })
      }
      if (reason?.kind === 'error' || reason?.kind === 'aborted') {
        supervision.supervisor.notifySignal(childId, { kind: 'turn-end', turnEnd })
      }
    }
    if (event?.type === 'user/message' && managedChild) {
      const reminderKind = event.data?.message?.source?.kind ?? event.data?.source?.kind
      if (reminderKind === REPEAT_TOOL_REMINDER_SOURCE_KIND) {
        const summary = event.data?.message?.source?.summary ?? event.data?.source?.summary
        if (supervision.supervisor.notifySignal(childId, {
          kind: REPEAT_TOOL_REMINDER_SOURCE_KIND, urgent: true, summary,
        }) === true) {
          // Do not wait for the next 5 s fallback tick: inspect this child immediately.
          background(supervision.supervisor.inspectNow(childId).catch((error) => {
            warn(`orchestrator: supervision: immediate inspection failed: ${messageOf(error)}`)
          }))
        }
      }
    }
    if (agent === undefined || isDelegatedChild(agent)) return
    if (event?.type === 'turn/start') {
      turnFreeze.begin(agent)
      immediateConfigNotices.recordStepBaseline(agent)
    } else if (event?.type === 'todo/write') {
      todoTracker.record(agent.session, event.data?.todos, event.data?.source)
    } else if (event?.type === 'assistant/message') {
      const turn = event.data?.turn
      if (supervisionTurnState.isTurnActive(agent.id, turn) && hasNormalDeclarationText(event.data?.message)) {
        supervisionTurnState.markNormalDeclared(agent.id, turn)
      }
    } else if (event?.type === 'turn/end') {
      turnFreeze.end(agent.id)
      immediateConfigNotices.onTurnEnded(agent)
      switchNotices.observe(agent.id)
      turns.turnEnded(agent, event.data?.turn)
      turns.clear(agent)
      supervision.releaseClaimedNotices(agent, event.data?.turn)
      supervisionTurnState.clearTurn(agent.id, event.data?.turn)
    }
  }, { global: true })

  const preStep = createSupervisionPreStep({
    ctx,
    config,
    supervisor: supervision.supervisor,
    rebuildNotice: supervision.rebuildNotice,
    liveNoticeIds: supervision.liveNoticeIds,
    retainNotices: supervision.retainNotices,
    supervisionTurnState,
    todoTracker,
    getLocale: localeFor,
    nextStep: createRestartReconcilePreStep({
      pendingParents: pendingRestartParents,
      getParentDetail: (id) => restartParentDetails.get(id) ?? {},
      hasManagedState: (parentId) => stateStore.listDelegates().some((row) => row.parentId === parentId) ||
        worktrees.list().some((row) => row.parentId === parentId && !['merged', 'discarded'].includes(row.state)),
      logger: ctx.logger,
      supervisionTurnState,
      getLocale: localeFor,
      nextStep: createSwitchPreStep({
        switchNotices,
        logger: ctx.logger,
        supervisionTurnState,
        getLocale: localeFor,
        onStepEntered: (agent) => immediateConfigNotices.recordStepBaseline(agent),
      }),
    }),
  })
  const loadPeerMessage = createUserMessageLoader({
    logger: ctx.logger,
    scope: 'peer read-only consult',
    disabledReason: 'peer context injection is disabled',
  })
  listen('agent/turn-stopping', (payload) => {
    if (!disposing) return turns.stopping(payload)
  }, { global: true })
  listen('agent/pre-step', async (payload, next) => {
    if (hasStorage) await sessionTools.ready
    if (restoring) await readyPromise
    if (disposing) return next()
    const agent = payload?.agent
    const incoming = payload?.messages
    const child = isDelegatedChild(agent)
    const filterRootMessages = (messages) => child || !Array.isArray(messages)
      ? messages : readIndex.prepare(agent, messages).messages
    const scoped = filterRootMessages(incoming)
    // 6A: a managed child that already re-enqueued successfully must not wake the root.
    // Only the failed subagent-settled notice for that child is dropped; real user input
    // and every other notice in the same batch keep the step. A suppressed turn never
    // reaches downstream preStep or begins a new turn-control batch.
    let effectiveIncoming = scoped
    const firstStep = payload?.step === undefined || payload.step === 1
    if (!child) {
      const suppressed = await wakeupSuppressor.filterPreStep(agent.id, scoped)
      for (const suppressedId of suppressed.suppressedChildIds ?? []) {
        reviewContext.forgetChild(agent.id, suppressedId)
      }
      if (firstStep && suppressed.suppressTurn === true) return { kind: 'reject' }
      effectiveIncoming = suppressed.messages
    }
    // Filter claimed and downstream messages before supervision classifies the batch.
    const enter = async () => {
      const result = await next()
      const messages = filterRootMessages(result?.messages)
      return messages === result?.messages ? result : { ...result, messages }
    }
    let decision = await preStep(effectiveIncoming === incoming ? payload : { ...payload, messages: effectiveIncoming }, enter)
    if (firstStep && effectiveIncoming !== incoming && decision?.kind === 'enter' && decision.messages?.every(isRuntimeContext)) {
      return { kind: 'reject' }
    }
    if (child && decision?.kind === 'enter' && !payload?.signal?.aborted && Array.isArray(decision.messages)) {
      const consultation = readIndex.prepare(agent, decision.messages)
      if (consultation.text) {
        const createMessage = await loadPeerMessage()
        if (createMessage && !disposing && !payload?.signal?.aborted &&
            sessionTools.resolveSessionConfig(agent).peerReadOnlyConsultEnabled) {
          try {
            const note = createMessage({
              content: [{ type: 'text', text: consultation.text }],
              source: {
                kind: PEER_CONSULT_SOURCE_KIND,
                form: 'notice',
                summary: t('平级只读咨询', 'Peer read-only consult', agent),
              },
            })
            decision = { ...decision, messages: [...decision.messages, note] }
            consultation.acknowledge?.()
          } catch (error) {
            warn(t(`无法注入平级只读咨询：${messageOf(error)}`, `failed to inject peer read-only consult: ${messageOf(error)}`))
          }
        }
      }
    }
    if (child && decision?.kind === 'enter' && !payload?.signal?.aborted) {
      const childId = agent.id
      const row = stateStore.getDelegate(childId)
      const record = writes.get(childId) ?? (row ? hydrateWrite(row) : undefined)
      if (record && !record.batchId) {
        if (record.pendingNextTurn && !record.attempt) {
          try { await prepareWriteRetry(childId, record) } catch (error) {
            warn(t(
              `子代理 ${childId} 下一轮配置在激活前未能生效，已暂缓本步：${messageOf(error)}`,
              `next-turn config for subagent ${childId} failed before activation; deferring step: ${messageOf(error)}`,
            ))
            return { kind: 'reject' }
          }
        }
        const service = workingDirectoryService()
        let aligned = false
        let switched = false
        if (typeof service?.set === 'function' && record.cwd) {
          const liveCwd = liveCwdOf(service, agent)
          if (liveCwd && sameDirectoryPath(liveCwd, record.cwd)) aligned = true
          else {
            const synced = await syncWorkingDirectory(record, record.cwd, { agent, signal: payload.signal })
            aligned = synced.ok
            switched = synced.changed
          }
        }
        if (aligned && (record.cwdAlignNotice || switched) && Array.isArray(decision.messages)) {
          const createMessage = await loadPeerMessage()
          const targetCwd = record.cwdAlignNotice ?? record.cwd
          if (createMessage) {
            try {
              const loc = localeFor(agent)
              const note = createMessage({
                content: [{
                  type: 'text',
                  text: pickLocale(loc,
                    `当前工作目录已切换至 ${targetCwd}，持久 shell 如需可在该目录下 cd 继续执行。`,
                    `Working directory switched to ${targetCwd}; if using a persistent shell, cd into this directory to continue.`),
                }],
                source: {
                  kind: 'orchestrator-cwd-change',
                  form: 'notice',
                  summary: pickLocale(loc, '工作目录切换', 'Working directory switch'),
                },
              })
              if (note) decision = { ...decision, messages: [...decision.messages, note] }
            } catch (error) {
              warn(t(`无法注入工作目录切换提示：${messageOf(error)}`, `failed to inject working-directory switch notice: ${messageOf(error)}`))
            }
          }
        }
        delete record.cwdAlignNotice
      }
    }
    if (!child && decision?.kind === 'enter') decision = await reviewContext.attach(payload, agent, decision)
    if (!child && decision?.kind === 'enter') turns.begin(payload, decision.messages)
    return decision
  }, { global: true })

  // Register the lifecycle edges above before opening storage; events captured during I/O
  // are replayed before tools are let through the readiness gate.
  const startRecovery = async () => {
    await domainReservation.previous
    if (disposing) return
    await stateStore.open()
    await sessionTools.ready
    if (disposing) return
    if (stateStore.hasUnsafeState()) {
      startupError ??= new Error(t('存储域无法完整读取；原始数据已保留', 'Storage domain could not be read cleanly; raw data preserved'))
    }
    const snapshot = stateStore.getSnapshot()
    const reconciled = await reconcileOnStartup({
      snapshot, store: stateStore, worktrees, leases: writeLeases, retry, actionLedger,
      supervise: supervision.supervisor, agents: ctx.agents, sessions: ctx.sessions,
      sessionQuery: optionalSessionQuery(), signal: startupAbort.signal, logger: ctx.logger,
      readOnly: Boolean(startupError),
      onProtectionUnverified() {
        startupError ??= new Error(t('部分工作树或写租约没有通过水合校验', 'Some worktrees or write leases failed hydration verification'))
      },
      hasPendingEnd(row) {
        return Boolean(row.runId && pendingEnds.has(endIdentity(row.childId, row.parentId, row.runId)))
      },
      onReattachRunning(row) {
        const refusal = worktreeResumeRefusal(row.childId)
        if (refusal) { warn(refusal); return }
        const record = hydrateWrite(row, { active: true, agent: ctx.agents?.get?.(row.childId) })
        armRun(row.childId, record, { startedAt: row.startedAt })
      },
      async onDelegateReconciled(row) {
        const tree = row.worktreeId && worktrees.get(row.worktreeId)
        if (tree?.state !== 'active' || stateStore.listDelegates().some((other) =>
          other.worktreeId === tree.id && other.childId !== row.childId &&
          (other.dispatchState === 'running' || (other.wakeActionKey && actionLedger.get(other.wakeActionKey)?.phase !== 'done')))) return
        const review = worktrees.markReadyForReview(tree.id)
        if (review?.state === 'ready_for_review') reviewContext.remember(tree.parentId ?? row.parentId, review.id, row.childId)
        await putTree(tree.id)
        for (const childId of tree.childIds) timeline.recordWorktreeState(childId, {
          id: tree.id, parentId: tree.parentId, state: review?.state,
        })
      },
    })
    for (const row of stateStore.listDelegates()) {
      if (row.batchId && row.batchStage && row.endedAt) await releaseStage(row.childId)
    }
    for (const parentId of reconciled?.affectedParentIds ?? []) pendingRestartParents.add(parentId)
    for (const [parentId, detail] of Object.entries(reconciled?.affectedParents ?? {})) {
      restartParentDetails.set(parentId, detail)
    }
    bufferingLifecycle = false
    for (const dispatch of lifecycleQueue.splice(0)) {
      if (disposing) return
      await dispatch()
    }
    pendingEnds.clear()
    await refreshIdleDeadlines()
    if (!disposing && !startupError) await stateStore.pruneHistory()
  }
  readyPromise = hasStorage ? startRecovery().catch((error) => {
    if (!disposing) startupError ??= error
  }).finally(() => {
    restoring = false
    bufferingLifecycle = false
    lifecycleQueue.length = 0
    pendingEnds.clear()
    if (startupError && !disposing) warn(t(`恢复保护状态失败：${messageOf(startupError)}`, `failed to restore protection state: ${messageOf(startupError)}`))
  }) : stateStore.open()

  ctx.effect(() => () => {
    if (disposePromise) return disposePromise
    disposing = true
    if (!legacyEffects) stopTimer()
    startupAbort.abort()
    // Drain active official jobs and tracked foreground runs before closing the batch-results
    // domain they may still write to. A failure in any closer is logged so every other cleanup
    // (and releasing the domain reservation) still runs.
    const closing = (async () => {
      try {
        await batchJobs.dispose()
      } catch (error) {
        warn(t(`停止批量任务失败：${messageOf(error)}`, `failed to stop batch jobs: ${messageOf(error)}`))
      }
      await Promise.all([
        Promise.resolve().then(() => stateStore.close()).catch((error) => warn(t(`关闭存储域失败：${messageOf(error)}`, `failed to close state store: ${messageOf(error)}`))),
        Promise.resolve().then(() => sessionToolsRemote.dispose()).catch((error) => warn(t(`卸载会话 Remote 失败：${messageOf(error)}`, `failed to dispose session Remote: ${messageOf(error)}`))),
        Promise.resolve().then(() => sessionTools.close()).catch((error) => warn(t(`关闭会话存储域失败：${messageOf(error)}`, `failed to close session store: ${messageOf(error)}`))),
        Promise.resolve().then(() => batchResults.close()).catch((error) => warn(t(`关闭批量成果存储域失败：${messageOf(error)}`, `failed to close batch results store: ${messageOf(error)}`))),
      ])
    })()
    disposePromise = closing.finally(() => {
      try {
        resolveHostLocale.dispose?.()
        clean(listenerDisposers)
        for (const cursor of supervision.supervisor.exportCursors()) supervision.supervisor.forget(cursor.childId)
        writeLeases.clear()
        worktrees.clear()
        reviewContext.clear()
        writes.clear()
        turnFreeze.clear()
        immediateConfigNotices.clear()
        batchStages.clear()
        wakeups.clear()
        lastAssistantMessages.clear()
        streamActivity.clear()
      } finally {
        domainReservation?.release()
      }
    })
    // Unpublish dispatch producers before a younger fiber registers the same tool names.
    // Already queued storage writes and the actual domain close still share one ordered chain.
    clean(producerDisposers)
    return disposePromise
  }, 'orchestrator: lifecycle')
}
