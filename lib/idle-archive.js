import { isReuseArchived } from './reuse-policy.js'
import { pickLocale } from './locale.js'

export const ARCHIVED = '[delegate-archived] 子代理已闲置超时归档，请用 delegate 新建子代理。'

/**
 * Localized notice raised when an archived subagent cannot be reused.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string}
 */
export function archivedNotice(locale) {
  return pickLocale(locale, ARCHIVED,
    '[delegate-archived] The subagent was archived after an idle timeout; start a new subagent with delegate.')
}

/** @param {object} row Settled delegate. @param {object} config Effective root settings.
 * @param {number} now Settings change time. @returns {number|null|undefined} Deadline, unlimited, or unchanged. */
export function idleDeadline(row, config, now = Date.now()) {
  if (row.batchId || row.attempt || row.leaseState === 'held' || !Number.isFinite(row.endedAt) ||
      row.endedAt < 0 || row.endedAt > now || row.startedAt > row.endedAt ||
      !['ended', 'completed', 'aborted', 'failed', 'interrupted'].includes(row.dispatchState) ||
      config.childReusePolicy === 'independent' || isReuseArchived(row, { now })) return undefined
  return config.childIdleTimeoutMinutes > 0 ? row.endedAt + config.childIdleTimeoutMinutes * 60_000 : null
}

/** @param {object} record Current attempt. @param {object} config Effective settings. @returns {boolean} */
export function archived(record, config) {
  return isReuseArchived(record, { timeoutMinutes: config.childReusePolicy === 'independent'
    ? 0 : config.childIdleTimeoutMinutes })
}
