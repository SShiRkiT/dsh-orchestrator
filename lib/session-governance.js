import { isRetired, isReuseArchived } from './reuse-policy.js'
import { parseSessionGovernanceResult } from './session-tools.js'

/**
 * Create the read-only session governance projection exposed over the session Remote.
 *
 * Every dependency is the live instance owned by `apply`. The returned reader never caches or
 * copies mutable maps or sets, so leases, retries, pending wakes, and worktree states are
 * observed as they change, and every call validates a fresh projection against the RPC codec.
 *
 * @param {object} options
 * @param {object} options.sessionTools Live session-tools controller used to resolve the effective config.
 * @param {object} options.timeline Live dispatch timeline queried for the session's children.
 * @param {object} options.writeLeases Live write-lease registry.
 * @param {object} options.worktrees Live worktree manager.
 * @param {object} options.stateStore Live state store holding persisted delegates.
 * @param {object} options.actionLedger Live action ledger used to read wake action phases.
 * @param {Map<string, object>} options.wakeups Live pending-wake map, read only.
 * @param {Set<string>} options.pendingEdits Live pending-edit child ids, read only.
 * @param {Map<string, object>} options.writes Live in-memory write records, read only.
 * @returns {(sessionId: string) => object} A reader returning a fresh strict RPC governance projection per call.
 */
export function createSessionGovernanceReader({
  sessionTools, timeline, writeLeases, worktrees, stateStore, actionLedger, wakeups, pendingEdits, writes,
}) {
  /**
   * Session governance is a read-only projection over the dispatch timeline, live writes,
   * active leases, worktrees and retry diagnostics. Every field is mapped explicitly into
   * the strict RPC contract: no raw host record leaks through, and no snapshot is shared.
   */
  const getSessionGovernance = (sessionId) => {
    const queried = timeline.queryParent(sessionId, { includeCompleted: true, limit: 64 })
    const effective = sessionTools.resolveSessionConfig(sessionId)
    const now = Date.now()
    const timeoutMinutes = effective.childReusePolicy === 'independent' ? 0 : effective.childIdleTimeoutMinutes
    const sessionLeases = writeLeases.list().filter((lease) => lease.parentId === sessionId)
    const pendingWake = (childId, row) => {
      if (wakeups.has(childId) || pendingEdits.has(childId)) return true
      const key = wakeups.get(childId)?.key ?? row?.wakeActionKey ?? stateStore.getDelegate(childId)?.wakeActionKey
      if (!key) return false
      return actionLedger.get(key)?.phase !== 'done'
    }
    const worktreeView = (tree) => ({
      id: tree.id,
      branch: tree.branch ?? null,
      state: tree.state,
      conflictFiles: Array.isArray(tree.conflictFiles) ? [...tree.conflictFiles] : [],
    })
    const children = queried.items.map((item) => {
      const row = writes.get(item.childId) ?? stateStore.getDelegate(item.childId) ?? item
      let tree = typeof item.worktree?.id === 'string' ? worktrees.get(item.worktree.id) : null
      if (!tree) tree = worktrees.getByWorktreeOrChild(item.childId)
      if (!tree && typeof item.worktree?.id === 'string' && typeof item.worktree.state === 'string') tree = item.worktree
      const activeRoute = item.activeRoute ? {
        provider: item.activeRoute.provider,
        model: item.activeRoute.model,
        ...(item.activeRoute.reasoningEffort ? { reasoningEffort: item.activeRoute.reasoningEffort } : {}),
      } : null
      const routeSource = item.routeSource ? {
        kind: item.routeSource.kind,
        ...(item.routeSource.scenarioKey ? { scenarioKey: item.routeSource.scenarioKey } : {}),
      } : null
      let reuseStatus = null
      if (isRetired(row) || isRetired(item)) reuseStatus = 'retired'
      else if (isReuseArchived(row, { now, timeoutMinutes }) && !pendingWake(item.childId, row)) reuseStatus = 'archived'
      else if (item.dispatchState === 'running') reuseStatus = 'active'
      return {
        childId: item.childId,
        agentName: item.agentName ?? null,
        label: item.label ?? null,
        dispatchState: item.dispatchState ?? 'unknown',
        leaseState: item.leaseState ?? 'none',
        readOnly: item.readOnly === true,
        writeScope: Array.isArray(item.writeScope)
          ? item.writeScope.filter((entry) => typeof entry === 'string' && entry.trim() !== '') : [],
        cwd: typeof item.cwd === 'string' ? item.cwd : null,
        worktree: tree ? worktreeView(tree) : null,
        activeRoute,
        routeSource,
        retryCount: Number.isSafeInteger(item.retryCount) ? item.retryCount : 0,
        maxRetries: Number.isSafeInteger(item.maxRetries) ? item.maxRetries : null,
        fallbackCount: Number.isSafeInteger(item.fallbackCount) ? item.fallbackCount : 0,
        lastFailureCode: item.lastFailureCode ?? null,
        lastFailureStatus: Number.isSafeInteger(item.lastFailureStatus) ? item.lastFailureStatus : null,
        lastTurnEndKind: item.lastTurnEndKind ?? null,
        lastCancelCause: item.lastCancelCause ?? null,
        lastRetryReason: item.lastRetryReason ?? null,
        lastRetriedAt: Number.isSafeInteger(item.lastRetriedAt) ? item.lastRetriedAt : null,
        retiredAt: Number.isSafeInteger(item.retiredAt) ? item.retiredAt : null,
        reuseStatus,
      }
    })
    const sessionWorktrees = worktrees.list({ includeClosed: true }).filter((row) => row.parentId === sessionId)
    const worktreeRows = sessionWorktrees.map((row) => ({
      id: row.id,
      childId: row.childId ?? null,
      branch: row.branch ?? null,
      state: row.state,
      label: row.label ?? null,
      conflictFiles: Array.isArray(row.conflictFiles) ? [...row.conflictFiles] : [],
    }))
    const countOrZero = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0
    const pendingStates = new Set(['ready_for_review', 'merge_conflict', 'cleanup_failed'])
    const pendingFromRegistry = sessionWorktrees.filter((row) => pendingStates.has(row.state)).length
    const pendingFromTimeline = countOrZero(queried.counts?.worktreePendingReview)
    const activeLeases = sessionLeases.length > 0
      ? sessionLeases.length
      : children.filter((child) => child.leaseState === 'held').length
    // Validate our own projection with the exact RPC codec before it leaves the Host.
    return parseSessionGovernanceResult({
      sessionId,
      updatedAt: now,
      counts: {
        running: countOrZero(queried.counts?.running),
        ended: countOrZero(queried.counts?.ended),
        activeLeases,
        worktreePendingReview: sessionWorktrees.length > 0 ? pendingFromRegistry : pendingFromTimeline,
        worktreeTotal: sessionWorktrees.length,
      },
      children,
      worktrees: worktreeRows,
    })
  }

  return getSessionGovernance
}
