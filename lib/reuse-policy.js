import path from 'node:path'

const fields = [
  'provider', 'model', 'reasoningEffort', 'agentPreset', 'contextMode',
  'sourceCwd', 'isolation', 'teamTaskId',
]
const nonBlank = (value) => typeof value === 'string' && value.trim() !== ''

/** @param {string} cwd Absolute dispatch directory. @returns {string|null} Comparable path or unknown. */
export function normalizeSourceCwd(cwd) {
  if (!nonBlank(cwd)) return null
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(cwd)) return path.win32.resolve(cwd).toLowerCase()
  return path.posix.isAbsolute(cwd) ? path.posix.resolve(cwd) : null
}

/** @param {object} profile Allow only the immutable dispatch fields, never prompt text. @returns {boolean} */
export function isDispatchProfile(profile) {
  if (profile == null || typeof profile !== 'object' || Array.isArray(profile) ||
      Object.keys(profile).length !== fields.length || !fields.every((key) => Object.hasOwn(profile, key))) return false
  // 3A: an empty default route follows the parent model. Only the exact triple of
  // null provider / model / reasoningEffort means "inherit"; half-empty stays invalid.
  const explicitRoute = nonBlank(profile.provider) && nonBlank(profile.model)
  const followsParent = profile.provider === null && profile.model === null && profile.reasoningEffort === null
  return (explicitRoute || followsParent) &&
    ['reasoningEffort', 'agentPreset', 'teamTaskId'].every((key) => profile[key] === null || nonBlank(profile[key])) &&
    ['spawn', 'fork'].includes(profile.contextMode) && ['shared', 'worktree'].includes(profile.isolation) &&
    normalizeSourceCwd(profile.sourceCwd) !== null
}

/**
 * A retired child leaves the reuse pool for good, whichever policy is in force.
 * @param {object} record Persisted delegate row.
 * @returns {boolean} Whether the delegate was explicitly retired.
 */
export function isRetired(record) {
  return Number.isFinite(record?.retiredAt) && record.retiredAt >= 0
}

/** @param {number} endedAt Last settled attempt. @param {{now?: number, timeoutMinutes?: number}} options @returns {boolean} */
export function isIdleExpired(endedAt, { now = Date.now(), timeoutMinutes = 0 } = {}) {
  return Number.isFinite(endedAt) && endedAt >= 0 && Number.isFinite(now) &&
    Number.isFinite(timeoutMinutes) && timeoutMinutes > 0 && now - endedAt >= timeoutMinutes * 60_000
}

const terminal = new Set(['ended', 'completed', 'failed', 'aborted', 'interrupted'])

function settledAt(record, now) {
  if (!record || record.batchId || record.attempt || record.leaseState === 'held' ||
      (record.dispatchState != null && !terminal.has(record.dispatchState)) ||
      (record.dispatchState == null && record.ended === false)) return false
  return Number.isFinite(now) && Number.isFinite(record.endedAt) && record.endedAt >= 0 &&
    record.endedAt <= now && !(Number.isFinite(record.startedAt) && record.startedAt > record.endedAt)
}

/**
 * A persisted deadline survives changes to the timeout for later attempts.
 * @param {object} record Direct delegation from the current attempt.
 * @param {{now?: number, timeoutMinutes?: number}} options
 * @returns {boolean} Whether the delegate has permanently aged out of reuse.
 */
export function isReuseArchived(record, { now = Date.now(), timeoutMinutes = 0 } = {}) {
  if (!settledAt(record, now)) return false
  const { endedAt, reuseExpiresAt } = record
  return (Number.isFinite(reuseExpiresAt) && reuseExpiresAt > endedAt && now >= reuseExpiresAt) ||
    isIdleExpired(endedAt, { now, timeoutMinutes })
}

/**
 * Only proven matches may block creation. Lease boundaries are editable on resume.
 * @param {object} record Settled direct delegate, already checked by the lifecycle gate.
 * @param {object} profile Requested dispatch profile.
 * @param {{now?: number, timeoutMinutes?: number, worktree?: object|null}} options
 * @returns {boolean} Whether strict reuse applies.
 */
export function isReuseCompatible(record, profile, { now = Date.now(), timeoutMinutes = 0, worktree } = {}) {
  if (isRetired(record) || !settledAt(record, now) || isReuseArchived(record, { now, timeoutMinutes })) return false
  const previous = record?.dispatchProfile
  if (!isDispatchProfile(previous) || !isDispatchProfile(profile)) return false
  if ((profile.isolation === 'worktree') !== Boolean(worktree)) return false
  if (record.worktreeId && record.worktreeId !== worktree?.id) return false
  return fields.every((key) => key === 'sourceCwd'
    ? normalizeSourceCwd(previous[key]) === normalizeSourceCwd(profile[key])
    : previous[key] === profile[key])
}
