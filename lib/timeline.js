import { summarizeDeliveries } from './delivery-summary.js'
import { pickLocale } from './locale.js'

const WORKTREE_STATES = new Set([
  'active', 'ready_for_review', 'synced', 'merged', 'discarded', 'merge_conflict', 'cleanup_failed',
])
const TERMINAL_DISPATCH_STATES = new Set(['ended', 'completed', 'interrupted', 'aborted', 'failed', 'lost'])
const OPEN_WORKTREE_STATES = new Set(['active', 'ready_for_review', 'merge_conflict', 'cleanup_failed'])
const isId = (value) => typeof value === 'string' && value.length > 0
const idOrNull = (value) => isId(value) ? value : null
const textOrNull = (value) => typeof value === 'string' ? value : null
const snapshot = (entry) => structuredClone(entry)


const isCompleted = (entry) => entry.dispatchState === 'ended'
const isEvictable = (entry) => isCompleted(entry) && !entry.pendingNextTurn && !OPEN_WORKTREE_STATES.has(entry.worktree?.state)
const queryPriority = (entry) => isCompleted(entry) ? 1 : 0
const newestFirst = (left, right) => right.updatedAt - left.updatedAt

function initialWorktree(worktree) {
  if (worktree == null || typeof worktree !== 'object') return null
  const { id, path, execCwd, branch, baseCommit } = worktree
  return {
    id: idOrNull(id), path: textOrNull(path ?? worktree.worktreePath), execCwd: textOrNull(execCwd),
    branch: textOrNull(branch), baseCommit: idOrNull(baseCommit),
    state: 'active', mergeCommit: null, conflictFiles: [], locked: false,
  }
}

function normalizeWorktreeState(state) {
  if (state === 'ready') return 'ready_for_review'
  const normalized = typeof state === 'string' ? state.replaceAll('-', '_') : null
  return WORKTREE_STATES.has(normalized) ? normalized : null
}

function persistedWorktree(row) {
  const tree = row.worktree
  if (tree == null && !isId(row.worktreeId) && !isId(row.worktreeState)) return null
  const restored = initialWorktree({ ...tree, id: tree?.id ?? row.worktreeId })
  restored.state = normalizeWorktreeState(tree?.state ?? row.worktreeState) ?? restored.state
  restored.commits = countOr(tree?.commits, 0)
  restored.dirty = tree?.dirty === true
  restored.mergeCommit = idOrNull(tree?.mergeCommit)
  restored.conflictFiles = textList(tree?.conflictFiles)
  restored.locked = tree?.locked === true
  return restored
}

const countOr = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback
const timeOrNull = (value) => Number.isFinite(value) ? value : null
const textList = (value) => Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
const plainOrNull = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? snapshot(value) : null

// 6A / 7A diagnostics persisted alongside each attempt. `recordRetry` keeps these
// values: a new attempt still belongs to the same delegate and route history.
const DIAGNOSTIC_FIELDS = [
  'activeRoute', 'routeSource', 'lastTurnEndKind', 'lastFailureCode', 'lastFailureStatus', 'lastCancelCause',
  'retryCount', 'maxRetries', 'fallbackCount', 'lastRetryReason', 'lastRetriedAt', 'retiredAt',
]

function initialAttempt({ readOnly, leaseId, startedAt }) {
  return {
    readOnly: readOnly === true,
    runId: null,
    dispatchState: 'running',
    leaseState: readOnly !== true && isId(leaseId) ? 'held' : 'none',
    leaseId: idOrNull(leaseId),
    startedAt,
    endedAt: null,
    disposedAt: null,
    releasedAt: null,
    updatedAt: startedAt,
    stopReason: null,
    activeRoute: null,
    routeSource: null,
    lastTurnEndKind: null,
    lastFailureCode: null,
    lastFailureStatus: null,
    lastCancelCause: null,
    retryCount: 0,
    maxRetries: null,
    fallbackCount: 0,
    lastRetryReason: null,
    lastRetriedAt: null,
    retiredAt: null,
  }
}

function restoredEntry(row, now) {
  const { parentId, childId } = row
  const startedAt = timeOrNull(row.startedAt ?? row.updatedAt ?? row.endedAt) ?? now()
  const entry = { childId, parentId, worktree: persistedWorktree(row), ...initialAttempt({ ...row, startedAt }) }
  entry.updatedAt = timeOrNull(row.updatedAt) ?? Math.max(startedAt, timeOrNull(row.endedAt) ?? startedAt)
  entry.dispatchState = TERMINAL_DISPATCH_STATES.has(row.dispatchState) ? 'ended'
    : idOrNull(row.dispatchState) ?? (Number.isFinite(row.endedAt) ? 'ended' : entry.dispatchState)
  entry.attemptSeq = countOr(row.attemptSeq, 1)
  for (const key of ['runId', 'leaseState']) if (isId(row[key])) entry[key] = row[key]
  for (const key of ['label', 'cwd', 'stopReason']) entry[key] = textOrNull(row[key])
  for (const key of ['endedAt', 'disposedAt', 'releasedAt']) entry[key] = timeOrNull(row[key])
  if (entry.dispatchState === 'ended' && entry.endedAt !== null &&
      Number.isFinite(row.reuseExpiresAt) && row.reuseExpiresAt > entry.endedAt) {
    entry.reuseExpiresAt = row.reuseExpiresAt
  }
  entry.writeScope = textList(row.writeScope)
  entry.pendingNextTurn = row.pendingNextTurn ? snapshot(row.pendingNextTurn) : null
  for (const key of ['allowNewReason', 'agentName', 'rootSessionId', 'batchId']) if (isId(row[key])) entry[key] = row[key]
  for (const key of ['itemIndex', 'stageIndex']) if (countOr(row[key], null) !== null) entry[key] = row[key]
  entry.activeRoute = plainOrNull(row.activeRoute)
  entry.routeSource = plainOrNull(row.routeSource)
  for (const key of ['lastTurnEndKind', 'lastFailureCode', 'lastCancelCause', 'lastRetryReason']) entry[key] = textOrNull(row[key])
  entry.lastFailureStatus = countOr(row.lastFailureStatus, null)
  entry.retryCount = countOr(row.retryCount, 0)
  entry.maxRetries = countOr(row.maxRetries, null)
  entry.fallbackCount = countOr(row.fallbackCount, 0)
  entry.lastRetriedAt = timeOrNull(row.lastRetriedAt)
  entry.retiredAt = timeOrNull(row.retiredAt)
  return entry
}

/** Live lifecycle records and a bounded cache of settled history. */
export function createDispatchTimeline({
  maxPerParent = 64,
  maxParents = 64,
  now = () => Date.now(),
  backing,
  locale,
} = {}) {
  for (const [name, value, minimum] of [
    ['maxPerParent', maxPerParent, 1],
    ['maxParents', maxParents, 1],
  ]) {
    if (!Number.isSafeInteger(value) || value < minimum) {
      throw new RangeError(pickLocale(locale,
        `${name} 必须是大于或等于 ${minimum} 的安全整数。`,
        `${name} must be a safe integer greater than or equal to ${minimum}`))
    }
  }
  const parents = new Map()
  const timestamp = (at) => Number.isFinite(at) ? at : now()

  function lookup({ parentId, childId }) {
    if (parentId !== undefined) {
      const live = parents.get(parentId)?.get(childId)
      if (live) return live
      const row = backing?.get(childId)
      return row?.parentId === parentId ? restoredEntry(row, now) : undefined
    }
    // Some host callbacks have only a child id. Do not guess if it is ambiguous.
    let match
    for (const records of parents.values()) {
      const candidate = records.get(childId)
      if (candidate === undefined) continue
      if (match !== undefined) return undefined
      match = candidate
    }
    return match
  }

  function touch(entry, at) {
    entry.updatedAt = Math.max(entry.updatedAt, at)
    const records = parents.get(entry.parentId) ?? new Map()
    records.delete(entry.childId)
    records.set(entry.childId, { ...entry })
    parents.delete(entry.parentId)
    parents.set(entry.parentId, records)
    return true
  }

  function evictOldest(records) {
    let oldestEvictable
    for (const entry of records.values()) {
      if (isEvictable(entry) && (!oldestEvictable || entry.updatedAt < oldestEvictable.updatedAt)) {
        oldestEvictable = entry
      }
    }
    return oldestEvictable && records.delete(oldestEvictable.childId)
  }

  function evictParent() {
    let oldestOrdinary
    let oldestAt = Infinity
    for (const [parentId, records] of parents) {
      let latest = -Infinity
      let ordinary = true
      for (const entry of records.values()) {
        if (!isEvictable(entry)) { ordinary = false; break }
        latest = Math.max(latest, entry.updatedAt)
      }
      if (ordinary && latest < oldestAt) {
        oldestOrdinary = parentId
        oldestAt = latest
      }
    }
    return oldestOrdinary && parents.delete(oldestOrdinary)
  }

  function exportEntries() {
    return JSON.parse(JSON.stringify([...parents.values()].flatMap((rows) => [...rows.values()])))
  }

  function hydrateEntries(rows, { replace = false } = {}) {
    const result = { restored: 0, skipped: 0 }
    if (!Array.isArray(rows)) return result
    if (replace) parents.clear()
    for (const row of rows) {
      if (!isId(row?.parentId) || !isId(row?.childId)) {
        result.skipped += 1
        continue
      }
      const entry = restoredEntry(row, now)
      const previous = parents.get(row.parentId)?.get(row.childId)
      if (previous && previous.updatedAt > entry.updatedAt) {
        result.skipped += 1
        continue
      }
      touch(entry, entry.updatedAt)
      result.restored += 1
    }
    if (!backing) {
      for (const records of parents.values()) {
        while (records.size > maxPerParent && evictOldest(records)) {}
      }
      while (parents.size > maxParents && evictParent()) {}
    }
    return result
  }

  function recordDispatched({ parentId, childId, agentName, label, readOnly, writeScope, cwd, leaseId, allowNewReason,
    startedAt, worktree, activeRoute, routeSource, maxRetries }) {
    if (!isId(parentId) || !isId(childId)) return false
    if (!parents.has(parentId)) parents.set(parentId, new Map())
    const records = parents.get(parentId)
    const isolatedTree = initialWorktree(worktree)
    const entry = {
      childId,
      parentId,
      ...(isId(agentName) && { agentName }),
      label: textOrNull(label),
      ...(isId(allowNewReason) && { allowNewReason }),
      pendingNextTurn: null,
      writeScope: Array.isArray(writeScope) ? writeScope.filter((item) => typeof item === 'string') : [],
      cwd: textOrNull(cwd),
      attemptSeq: records.get(childId)?.attemptSeq ?? 1,
      worktree: isolatedTree,
      ...initialAttempt({ readOnly, leaseId, startedAt: timestamp(startedAt) }),
      ...(activeRoute !== undefined && { activeRoute: plainOrNull(activeRoute) }),
      ...(routeSource !== undefined && { routeSource: plainOrNull(routeSource) }),
      ...(maxRetries !== undefined && { maxRetries: countOr(maxRetries, null) }),
    }
    touch(entry, entry.startedAt)
    if (!backing && records.size > maxPerParent) evictOldest(records)
    if (!backing && parents.size > maxParents) evictParent()
    return true
  }

  function recordRunStarted({ childId, runId, parentId }) {
    const entry = lookup({ childId, parentId })
    if (!entry || !isId(runId) || (entry.runId && entry.runId !== runId)) return false
    entry.runId = runId
    return touch(entry, timestamp())
  }

  function recordRetry({ childId, leaseId, readOnly, writeScope, pendingNextTurn, startedAt, parentId }) {
    const entry = lookup({ childId, parentId })
    if (!entry) return false
    const at = timestamp(startedAt)
    const diagnostics = Object.fromEntries(DIAGNOSTIC_FIELDS.map((key) => [key, entry[key]]))
    Object.assign(entry, initialAttempt({
      readOnly: readOnly ?? entry.readOnly,
      leaseId,
      startedAt: at,
    }), { attemptSeq: entry.attemptSeq + 1 })
    for (const key of DIAGNOSTIC_FIELDS) entry[key] = diagnostics[key] ?? entry[key]
    delete entry.reuseExpiresAt
    if (writeScope !== undefined) entry.writeScope = textList(writeScope)
    if (pendingNextTurn !== undefined) entry.pendingNextTurn = snapshot(pendingNextTurn)
    return touch(entry, at)
  }

  /**
   * Record a live write-scope expansion for a running delegate. Only the
   * effective scope and recency change; every other timeline field is preserved.
   * @param {object} input
   * @param {string} input.parentId - Parent session that owns the delegate.
   * @param {string} input.childId - Running delegate whose scope is expanded.
   * @param {string[]} input.writeScope - Full merged raw scope now in effect.
   * @param {number} [input.at] - Event timestamp; defaults to the timeline clock.
   * @returns {object | undefined} Updated entry snapshot, or undefined when no record exists.
   */
  function recordScopeExpanded({ parentId, childId, writeScope, at } = {}) {
    const entry = lookup({ parentId, childId })
    if (!entry) return undefined
    entry.writeScope = [...writeScope]
    touch(entry, timestamp(at))
    return snapshot(entry)
  }

  /**
   * Incrementally persist retry / fallback diagnostics for one delegate.
   * Fields passed as `undefined` are left untouched; `null` clears a field.
   * @returns {boolean} Whether the delegate was found and updated.
   */
  function recordDiagnostic({ parentId, childId, activeRoute, routeSource, lastTurnEndKind, lastFailureCode,
    lastFailureStatus, lastCancelCause, retryCount, maxRetries, fallbackCount, lastRetryReason, lastRetriedAt, at } = {}) {
    const entry = lookup({ childId, parentId })
    if (!entry) return false
    const patches = {
      activeRoute, routeSource, lastTurnEndKind, lastFailureCode, lastFailureStatus, lastCancelCause,
      retryCount, maxRetries, fallbackCount, lastRetryReason, lastRetriedAt,
    }
    for (const [key, value] of Object.entries(patches)) {
      if (value === undefined) continue
      entry[key] = key === 'activeRoute' || key === 'routeSource' ? plainOrNull(value) : value
    }
    return touch(entry, timestamp(at))
  }

  /** Mark a delegate retired: it leaves the reuse pool and any pending next-turn edit is void. */
  function recordRetired({ parentId, childId, at } = {}) {
    const entry = lookup({ childId, parentId })
    if (!entry) return false
    entry.retiredAt = timestamp(at)
    entry.pendingNextTurn = null
    return touch(entry, entry.retiredAt)
  }

  /**
   * Rename a delegate task label. Only the label and recency change; attempts,
   * diagnostics and reuse state are preserved.
   * @param {{ parentId?: string, childId?: string, label?: string, at?: number }} input
   * @returns {boolean} Whether the delegate was found and updated.
   */
  function recordRenamed({ parentId, childId, label, at } = {}) {
    const entry = lookup({ childId, parentId })
    if (!entry) return false
    entry.label = textOrNull(label)
    return touch(entry, timestamp(at))
  }

  function recordDisposed({ childId, at, parentId }) {
    const entry = lookup({ childId, parentId })
    if (!entry) return false
    entry.disposedAt = timestamp(at)
    return touch(entry, entry.disposedAt)
  }

  function recordEnded({ childId, runId, stopReason, at, parentId, reuseExpiresAt }) {
    const entry = lookup({ childId, parentId })
    if (!entry || (isId(runId) && entry.runId && entry.runId !== runId)) return false
    entry.runId ??= idOrNull(runId)
    entry.dispatchState = 'ended'
    entry.endedAt = timestamp(at)
    if (Number.isFinite(reuseExpiresAt) && reuseExpiresAt > entry.endedAt) entry.reuseExpiresAt = reuseExpiresAt
    entry.stopReason = textOrNull(stopReason)
    return touch(entry, entry.endedAt)
  }

  function recordWorktreeState(childId, patch) {
    if (patch == null || typeof patch !== 'object') return false
    const entry = lookup({ childId, parentId: patch.parentId })
    const worktree = entry?.worktree
    if (!worktree || (patch.id !== undefined && patch.id !== worktree.id)) return false
    // Confirmed rows already project the current tree registry. Keep only
    // patches that actually change what the backing store would return.
    if (backing && !parents.get(entry.parentId)?.has(childId) &&
        (patch.state === undefined || normalizeWorktreeState(patch.state) === worktree.state) &&
        (patch.mergeCommit === undefined || patch.mergeCommit === worktree.mergeCommit) &&
        (patch.locked === undefined || patch.locked === worktree.locked) &&
        (!patch.conflictFiles || (patch.conflictFiles.length === worktree.conflictFiles.length &&
          patch.conflictFiles.every((file, index) => file === worktree.conflictFiles[index])))) return true
    worktree.state = normalizeWorktreeState(patch.state) ?? worktree.state
    if (patch.mergeCommit === null || isId(patch.mergeCommit)) worktree.mergeCommit = patch.mergeCommit
    if (Array.isArray(patch.conflictFiles)) {
      worktree.conflictFiles = patch.conflictFiles.filter((file) => typeof file === 'string')
    }
    if (typeof patch.locked === 'boolean') worktree.locked = patch.locked
    return touch(entry, timestamp(patch.at))
  }

  function recordLeaseReleased({ childId, leaseId, at, parentId }) {
    const entry = lookup({ childId, parentId })
    if (!entry || (leaseId != null && leaseId !== entry.leaseId)) return false
    entry.leaseState = 'released'
    entry.releasedAt = timestamp(at)
    return touch(entry, entry.releasedAt)
  }

  function get(parentId, childId) {
    const entry = lookup({ parentId, childId })
    return entry ? snapshot(entry) : null
  }

  // Drop only the exact revision acknowledged by the store. A newer event may
  // have arrived while the previous write was waiting for durability.
  function checkpoint(parentId, childId) {
    const records = parents.get(parentId)
    const revision = records?.get(childId)
    return () => {
      if (!backing || !revision || records.get(childId) !== revision) return
      records.delete(childId)
      if (!records.size && parents.get(parentId) === records) parents.delete(parentId)
    }
  }

  function parentEntries(parentId, childId) {
    if (childId !== undefined) {
      const entry = lookup({ parentId, childId })
      return entry ? [entry] : []
    }
    const live = parents.get(parentId) ?? new Map()
    const stored = backing?.list(parentId) ?? []
    return [...stored.filter(row => row.parentId === parentId && !live.has(row.childId)).map(row => restoredEntry(row, now)), ...live.values()]
  }

  function queryDelivery(parentId, options) {
    const entries = parentEntries(parentId, options?.childId)
    const summary = summarizeDeliveries(parentId, entries, options)
    const byChildId = new Map(entries.map((entry) => [entry.childId, entry]))
    const items = summary.items.map((item) => {
      const entry = byChildId.get(item.childId)
      if (!entry) return item
      return {
        ...item,
        activeRoute: plainOrNull(entry.activeRoute),
        routeSource: plainOrNull(entry.routeSource),
        lastTurnEndKind: textOrNull(entry.lastTurnEndKind),
        lastFailureCode: textOrNull(entry.lastFailureCode),
        lastFailureStatus: countOr(entry.lastFailureStatus, null),
        lastCancelCause: textOrNull(entry.lastCancelCause),
        retryCount: countOr(entry.retryCount, 0),
        maxRetries: countOr(entry.maxRetries, null),
        fallbackCount: countOr(entry.fallbackCount, 0),
        lastRetryReason: textOrNull(entry.lastRetryReason),
        lastRetriedAt: timeOrNull(entry.lastRetriedAt),
        retiredAt: timeOrNull(entry.retiredAt),
      }
    })
    return { ...summary, items }
  }

  function queryParent(parentId, { childId, includeCompleted = true, limit = 20 } = {}) {
    const entries = parentEntries(parentId, childId)
    const filtered = includeCompleted ? entries : entries.filter((item) => item.dispatchState !== 'ended')
    const counts = {
      running: 0, ended: 0, worktreePendingReview: 0,
    }
    for (const item of filtered) {
      const state = item.worktree?.state
      if (state === 'ready_for_review' || state === 'merge_conflict') counts.worktreePendingReview += 1
      if (item.dispatchState !== 'ended') counts.running += 1
      else counts.ended += 1
    }
    const items = filtered.reverse()
      .sort((left, right) => queryPriority(left) - queryPriority(right) || newestFirst(left, right))
      .slice(0, limit)
      .map(snapshot)
    return { parentId, total: filtered.length, counts, items }
  }


  return {
    recordDispatched, recordRunStarted, recordRetry, recordDisposed, recordEnded,
    recordScopeExpanded, recordLeaseReleased, recordWorktreeState, recordDiagnostic, recordRetired, recordRenamed,
    get, queryParent, queryDelivery, checkpoint, exportEntries, hydrateEntries,
  }
}
