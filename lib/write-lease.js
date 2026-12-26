/**
 * Single-writer leases: the table that makes "one writer per file" enforceable.
 *
 * Why this exists: `delegate` and `orchestrate` are declared concurrency-safe
 * (`lib/delegate.js:109`, `lib/orchestrate.js:576`), and the plugin keeps no state shared
 * between two calls (Issue #1, R4/R5). The only rule is one sentence in a tool
 * description, so a second writer is discovered after both wrote the same bytes. This
 * module is the missing `Map<path, lease>`: a writer claims its scope before the host
 * starts it, and the next dispatch whose scope intersects is refused *before* any worker
 * exists.
 *
 * One lease per child, `mode: 'exclusive'` only. A child that is dispatched again — or an
 * `orchestrate` item crossing a stage — re-acquires with the same `childId`, and the new
 * reach is merged into the lease it already holds, so the time between stages cannot be
 * used by another writer. A *different* child always conflicts.
 *
 * Why a TTL instead of a reference count: a child can die without settling — host restart,
 * killed process, model failure — and a lease that outlives its writer refuses every later
 * dispatch. That leak is the named risk in `docs/zh/03-issue-0001-write-scope.md` §4, so
 * the table heals on its own: every `acquire` sweeps expired leases first, and `sweep` /
 * `renew` are exposed for a supervisor that wants to keep a long run alive. A TTL must
 * therefore exceed the host's dispatch ceiling; the default is deliberately generous.
 *
 * Why a full table is an error instead of an eviction: evicting a *live* lease would
 * silently break the mutual exclusion it exists to provide. `write-lease-capacity` is a
 * surfaced refusal, never a quiet guess about which writer is disposable.
 *
 * Dependency-free and injected: the clock and the id generator come from the caller,
 * exactly like `createRetry` (`lib/retry.js:124`), so the whole policy is testable
 * without the DSH runtime.
 */

import { randomUUID } from 'node:crypto'
import {
  WRITE_SCOPE_CODES,
  coversPath,
  describeScope,
  isNormalizedScope,
  mergeScope,
  normalizeScope,
  overlaps,
  parseWriteScope,
} from './write-scope.js'
import { pickLocale, resolveLocale } from './locale.js'

/** Structured refusal codes; callers branch on these, never on the message text. */
export const WRITE_LEASE_CODES = Object.freeze({
  conflict: 'write-lease-conflict',
  invalid: 'write-lease-invalid',
  capacity: 'write-lease-capacity',
  expired: 'write-lease-expired',
  unknown: 'write-lease-unknown',
})

/** The only mode of the first version: one writer, everyone else is refused. */
export const LEASE_MODE = 'exclusive'

/**
 * Default time to live. It has to be longer than a normal dispatch — a lease that expires
 * under a live worker lets a second writer in — and short enough that a lease leaked by a
 * crashed host heals without an operator.
 */
export const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000

/** Bound on live leases; a full table fails loudly instead of evicting a live writer. */
export const MAX_LEASES = 256

/** A refusal names a handful of conflicts; the decision is already made by then. */
const MAX_CONFLICT_ROWS = 64

function isNonEmptyString(value) {
  return typeof value === 'string' && value !== ''
}

function ownerKindOf(ownerId, parentId) {
  if (ownerId.startsWith(`pending:${parentId}:`)) return 'provisional'
  if (ownerId.startsWith(`batch-${parentId}-`)) return 'batch'
  return 'delegate'
}

function normalizeOwnerKind(value, ownerId, parentId) {
  if (value === 'child') return 'delegate'
  return isNonEmptyString(value) ? value : ownerKindOf(ownerId, parentId)
}

function copyLeaseEntries(entries) {
  return entries.map(({ path, key, kind }) => ({ path, key, kind }))
}

function restorePhysicalEntry({ path, key, kind }) {
  // Preserve the historical global root conservatively; relative file claims are invalid.
  if (path === '*' && key === '*' && kind === 'root') return { path, key, kind }
  const cwd = path.startsWith('//') ? path.replaceAll('/', '\\') : path
  const physical = normalizeScope('*', cwd).entries?.[0]
  if (physical?.path !== path || (key !== path && key !== path.toLowerCase())) return null
  const isRoot = /^(?:\/|[a-zA-Z]:\/|\/\/[^/]+\/[^/]+\/)$/.test(path)
  if (isRoot && kind !== 'root') return null
  const windowsPath = /^[a-zA-Z]:\/|^\/\//.test(path)
  // A Windows snapshot must not bypass a normal claim by changing only the key's case.
  return { path, key: windowsPath ? physical.key : key, kind }
}

/**
 * Validate the declaration shape in the resolved locale; path resolution belongs to normalizeScope.
 * @param {{ writeScope?: unknown, readOnly?: boolean, locale?: unknown }} [input] Declaration input.
 * @returns {object} Validation receipt or refusal.
 */
export function validateWriteScopeInput({ writeScope, readOnly, locale } = {}) {
  if (readOnly === true) {
    if (writeScope === undefined || (Array.isArray(writeScope) && writeScope.length === 0)) {
      return { ok: true, readOnly: true, entries: [] }
    }
    return {
      ok: false,
      code: WRITE_SCOPE_CODES.invalid,
      message: pickLocale(locale,
        'readOnly: true 与 writeScope 互斥：只读任务不得声明写路径，请省略 writeScope 或传空数组。',
        'readOnly: true conflicts with writeScope: read-only tasks must omit writeScope or pass an empty array.'),
    }
  }
  const parsed = parseWriteScope(writeScope, locale)
  if (!parsed.ok) {
    return {
      ...parsed,
      code: parsed.code === WRITE_SCOPE_CODES.empty ? WRITE_SCOPE_CODES.invalid : parsed.code,
      message: parsed.message.replaceAll('write_scope', 'writeScope'),
    }
  }
  return { ok: true, readOnly: false, entries: parsed.entries }
}

/** Test a single path against raw declarations or entries already normalized for a lease. */
export function isPathWithinScope(relPath, writeScopeSpecs, { cwd, caseInsensitive } = {}) {
  const options = { cwd, caseInsensitive }
  if (isNormalizedScope(writeScopeSpecs)) return coversPath(writeScopeSpecs, relPath, options)
  const normalized = normalizeScope(writeScopeSpecs, cwd, options)
  return normalized.ok && coversPath(normalized.entries, relPath, options)
}

/** A positive finite millisecond count, or `undefined` for "not a TTL". */
function ttlOf(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return value
}

function formatTime(value, locale) {
  if (!Number.isFinite(value)) return pickLocale(locale, '未知时间', 'unknown time')
  return new Date(value).toISOString()
}

/** A refusal that is not about the scope itself. */
function invalid(message) {
  return { ok: false, code: WRITE_LEASE_CODES.invalid, message }
}

/**
 * Every live lease that intersects `entries` by physical path, including `*` claims
 * already resolved against the dispatch directory. No per-repository or branch identity
 * participates: independent worktrees are separate, even at the same commit.
 *
 * Pure: the table passes its own snapshot in, and `orchestrate` can pass a simulated list
 * to pre-check a whole batch without registering anything. Rows are capped: past the cap
 * the refusal is already decided, and a pathological scope must not allocate without end.
 */
export function leaseConflicts(entries, leases, { ignoreChildId, ignoreLeaseIds } = {}) {
  const conflicts = []
  if (!Array.isArray(entries) || !Array.isArray(leases)) return conflicts
  const ignored = new Set(ignoreLeaseIds ?? [])
  for (const lease of leases) {
    if (lease === null || typeof lease !== 'object') continue
    if (ignoreChildId !== undefined && lease.childId === ignoreChildId) continue
    if (ignored.has(lease.leaseId)) continue
    const held = Array.isArray(lease.entries) ? lease.entries : []
    for (const claimed of entries) {
      if (conflicts.length >= MAX_CONFLICT_ROWS) return conflicts
      for (const holder of held) {
        if (!overlaps(claimed, holder)) continue
        conflicts.push({
          leaseId: lease.leaseId,
          childId: lease.childId,
          parentId: lease.parentId,
          mode: lease.mode,
          expiresAt: lease.expiresAt,
          path: claimed.path,
          holderPath: holder.path,
        })
        break
      }
    }
  }
  return conflicts
}

/**

 * Refusal text for a lease conflict list in the resolved locale.
 * @param {object[]} conflicts Conflict rows.
 * @param {{ limit?: number, locale?: unknown }} [options] Display limit and locale.
 * @returns {string} Localized conflict summary.
 */
export function describeConflicts(conflicts, { limit = 6, locale } = {}) {
  const rows = Array.isArray(conflicts) ? conflicts : []
  if (rows.length === 0) return ''
  const shown = rows.slice(0, Math.max(1, limit))
  const parts = shown.map((row) => pickLocale(locale,
    `${row.path} ← 子代理 ${row.childId}（租约 ${row.leaseId}，声明了 ${row.holderPath}，${formatTime(row.expiresAt, locale)} 到期）`,
    `${row.path} <- child ${row.childId} (lease ${row.leaseId}, declared ${row.holderPath}, expires ${formatTime(row.expiresAt, locale)})`))
  const rest = rows.length - shown.length
  const tail = rest > 0 ? pickLocale(locale, `；另有 ${rest} 处冲突未列出`, `; ${rest} more conflict(s) omitted`) : ''
  const separator = pickLocale(locale, '；', '; ')
  return pickLocale(locale,
    '写作用域冲突：同一文件同一时间只允许一个写者。本次声明与已持有租约相交：',
    'Write scope conflict: only one writer may hold a file at a time. The declared scope intersects active leases: ') +
    parts.join(separator) + tail + pickLocale(locale,
      '。请改为串行派发，或把这些路径从其中一方的写作用域中移除。',
      '. Dispatch sequentially or remove these paths from one side of the write scope.')
}

/**
 * Human-readable one-line lease summary in the resolved locale.
 * @param {object} lease Lease record.
 * @param {unknown} [locale] Explicit locale.
 * @returns {string} Lease summary.
 */
export function describeLease(lease, locale) {
  if (lease === null || typeof lease !== 'object') return pickLocale(locale, '（无效租约）', '(invalid lease)')
  return pickLocale(locale,
    `租约 ${lease.leaseId}（子代理 ${lease.childId}，父代理 ${lease.parentId}，写作用域 ${describeScope(lease.entries, locale)}，${formatTime(lease.expiresAt, locale)} 到期）`,
    `Lease ${lease.leaseId} (child ${lease.childId}, parent ${lease.parentId}, scope ${describeScope(lease.entries, locale)}, expires ${formatTime(lease.expiresAt, locale)})`)
}

/**
 * Build the lease table.
 *
 * @param options.now - injectable clock; a throwing clock falls back to `Date.now()`.
 * @param options.ttlMs - default time to live, per acquire.
 * @param options.maxLeases - bound on live leases.
 * @param options.newId - injectable id generator; must return a non-empty string.
 * @returns `{ acquire, check, release, releaseChild, releaseByChild, rebind, renew, sweep,
 *   get, has, list, clear, size }`. No method throws: a refusal is a value with a
 *   `write-lease-*` code.
 */
export function createWriteLeases(options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const defaultTtl = ttlOf(opts.ttlMs) ?? DEFAULT_LEASE_TTL_MS
  const maxLeases =
    Number.isInteger(opts.maxLeases) && opts.maxLeases > 0 ? opts.maxLeases : MAX_LEASES
  const loc = () => resolveLocale(opts.locale ?? opts.getLocale)

  /** Insertion-ordered lease records; order is stable for logs and tests. */
  const byId = new Map()
  /** `childId -> leaseId`, the one-lease-per-child invariant. */
  const byChild = new Map()
  // Keep the removed part reserved until a definitive delivery outcome permits commit or rollback.
  const replacements = new Map()
  const conflictHolders = () => [...byId.values(), ...[...replacements.values()].filter(Boolean)]

  const currentTime = () => {
    try {
      const value = typeof opts.now === 'function' ? Number(opts.now()) : Date.now()
      return Number.isFinite(value) ? value : Date.now()
    } catch {
      // A broken clock must not break a dispatch decision.
      return Date.now()
    }
  }

  const nextId = () => {
    if (typeof opts.newId === 'function') {
      try {
        const generated = opts.newId()
        if (isNonEmptyString(generated)) return generated
      } catch {
        // Fall through to the built-in generator.
      }
    }
    return `lease-${randomUUID()}`
  }

  /** Frozen deep-enough copy, so a caller cannot rewrite the table by mutation. */
  const snapshot = (lease) =>
    Object.freeze({
      leaseId: lease.leaseId,
      childId: lease.childId,
      parentId: lease.parentId,
      scope: Object.freeze([...lease.scope]),
      entries: Object.freeze(lease.entries.map((entry) => Object.freeze({ ...entry }))),
      mode: lease.mode,
      issuedAt: lease.issuedAt,
      expiresAt: lease.expiresAt,
    })

  const drop = (lease) => {
    byId.delete(lease.leaseId)
    if (byChild.get(lease.childId) === lease.leaseId) byChild.delete(lease.childId)
  }

  const remember = (lease) => {
    byId.set(lease.leaseId, lease)
    byChild.set(lease.childId, lease.leaseId)
  }

  function exportLeases({ now } = {}) {
    const at = Number.isFinite(now) ? now : currentTime()
    return [...byId.values()].filter((lease) => lease.expiresAt > at).map((lease) => ({
      leaseId: lease.leaseId, ownerKind: lease.ownerKind, ownerId: lease.childId,
      parentId: lease.parentId, entries: copyLeaseEntries(lease.entries), issuedAt: lease.issuedAt,
      expiresAt: lease.expiresAt,
    }))
  }

  function hydrateLeases(rows, { now } = {}) {
    const result = { restored: 0, skippedExpired: 0, skippedInvalid: 0, expiredLeaseIds: [] }
    if (!Array.isArray(rows)) return result
    const at = Number.isFinite(now) ? now : currentTime()
    sweep(at)
    const expired = new Set()
    for (const row of rows) {
      const childId = row?.ownerId ?? row?.childId
      if (!isNonEmptyString(row?.leaseId) || !isNonEmptyString(childId) || !isNonEmptyString(row.parentId) ||
          (row.ownerKind != null && !isNonEmptyString(row.ownerKind)) ||
          !Number.isFinite(row.issuedAt) || !Number.isFinite(row.expiresAt) || row.expiresAt < row.issuedAt ||
          Math.abs(row.expiresAt) > 8.64e15 || !isNormalizedScope(row.entries)) {
        result.skippedInvalid += 1
        continue
      }
      const physicalEntries = row.entries.map(restorePhysicalEntry)
      if (physicalEntries.includes(null) || physicalEntries.includes(undefined)) {
        result.skippedInvalid += 1
        continue
      }
      if (row.expiresAt <= at) {
        result.skippedExpired += 1
        expired.add(row.leaseId)
        continue
      }
      const entries = mergeScope(physicalEntries)
      if (byId.has(row.leaseId) || byChild.has(childId) || byId.size >= maxLeases ||
          leaseConflicts(entries, [...byId.values()]).length > 0) {
        result.skippedInvalid += 1
        continue
      }
      remember({
        leaseId: row.leaseId, childId, parentId: row.parentId,
        ownerKind: normalizeOwnerKind(row.ownerKind, childId, row.parentId),
        entries, scope: entries.map((entry) => entry.path), mode: LEASE_MODE,
        issuedAt: row.issuedAt, expiresAt: row.expiresAt,
        restored: true,
      })
      result.restored += 1
    }
    result.expiredLeaseIds = [...expired].filter((id) => !byId.has(id))
    return result
  }

  const conflictResult = (conflicts) => ({
    ok: false,
    code: WRITE_LEASE_CODES.conflict,
    message: describeConflicts(conflicts, { locale: loc() }),
    conflicts,
  })

  // Read-only requests do not renew, create or release any lease, even for a known child.
  const checkReadOnly = ({ scope, entries, writeScope }) => {
    const declared = [scope, entries, writeScope].filter((value) => value !== undefined)
    if (declared.length > 1) return invalid(pickLocale(loc(), 'scope、entries 与 writeScope 只能给一个。', 'Pass only one of scope, entries, or writeScope.'))
    return validateWriteScopeInput({ writeScope: declared[0], readOnly: true, locale: loc() })
  }

  /** Raw declaration (`scope` + `cwd`) or a normalized one (`entries`), never both. */
  const resolveEntries = (input) => {
    if (input.scope !== undefined && input.entries !== undefined) {
      return invalid(pickLocale(loc(), 'scope 与 entries 只能给一个：entries 用于复用 normalizeScope() 已经算好的结果。', 'Pass only one of scope or entries: entries reuses an already computed normalizeScope() result.'))
    }
    if (input.entries !== undefined) {
      if (!isNormalizedScope(input.entries)) {
        return invalid(pickLocale(loc(), 'entries 必须是 normalizeScope() 返回的 entries 数组。', 'entries must be the entries array returned by normalizeScope().'))
      }
      return { ok: true, entries: input.entries }
    }
    return normalizeScope(input.scope, input.cwd, {
      caseInsensitive: input.caseInsensitive,
      realpath: input.realpath,
      locale: loc(),
    })
  }

  /** Reclaim expired leases; returns them so the caller can log the leak. */
  const sweep = (at) => {
    const moment = Number.isFinite(at) ? at : currentTime()
    const expired = []
    for (const lease of byId.values()) {
      if (lease.expiresAt <= moment) expired.push(lease)
    }
    for (const lease of expired) drop(lease)
    return expired.map((lease) => snapshot(lease))
  }

  /**
   * Claim a scope. A conflict is a value, never a throw: the caller refuses the dispatch
   * and shows `message` as the tool error.
   *
   * `childId` may be provisional. `delegate` must refuse a conflicting dispatch before
   * `startActivation` (AC1), but the host names the child only after it is created, so the
   * caller reserves the lease with its own id and calls `rebind` once the child exists.
   * Retry uses this same method with the previously released lease's `entries` and
   * owner IDs; it must not resume unless the new acquire succeeds. A read-only request
   * returns `lease: null` and leaves the table unchanged.
   */
  const acquire = (input, replace = false) => {
    if (input === null || typeof input !== 'object') {
      return invalid(pickLocale(loc(), 'acquire 需要一个对象参数：{ childId, parentId, scope, cwd }。', 'acquire requires an object argument: { childId, parentId, scope, cwd }.'))
    }
    if (replacements.has(input.childId)) return invalid(pickLocale(loc(), '该子代理已有待确认的租约替换。', 'This child already has a pending lease replacement.'))
    if (input.readOnly === true) {
      const checked = checkReadOnly(input)
      return checked.ok ? { ok: true, lease: null, reused: false, readOnly: true } : checked
    }
    if (!isNonEmptyString(input.childId)) return invalid(pickLocale(loc(), 'childId 必须是非空字符串。', 'childId must be a non-empty string.'))
    if (!isNonEmptyString(input.parentId)) return invalid(pickLocale(loc(), 'parentId 必须是非空字符串。', 'parentId must be a non-empty string.'))
    if (input.mode !== undefined && input.mode !== LEASE_MODE) {
      return invalid(pickLocale(loc(), `首版只支持 mode="${LEASE_MODE}"，收到 ${JSON.stringify(input.mode)}。`, `Only mode="${LEASE_MODE}" is supported; received ${JSON.stringify(input.mode)}.`))
    }
    const ttlMs = input.ttlMs === undefined ? defaultTtl : ttlOf(input.ttlMs)
    if (ttlMs === undefined) return invalid(pickLocale(loc(), 'ttlMs 必须是正数（毫秒）。', 'ttlMs must be a positive number (milliseconds).'))

    const normalized = resolveEntries(input)
    if (!normalized.ok) return normalized
    const entries = normalized.entries
    if (!Array.isArray(entries) || entries.length === 0) {
      return invalid(pickLocale(loc(), '写作用域为空，无法登记租约。', 'Write scope is empty; cannot register a lease.'))
    }

    const at = currentTime()
    // Sweeping before the check is what keeps a leaked lease from blocking forever.
    sweep(at)

    const held = byId.get(byChild.get(input.childId))
    if (held !== undefined) {
      if (held.parentId !== input.parentId || (held.restored && held.ownerKind !== 'delegate')) {
        const conflicts = leaseConflicts(entries, [held])
        return conflicts.length > 0 ? conflictResult(conflicts)
          : invalid(pickLocale(loc(), '租约持有人标识已占用，不能以新的派发复用。', 'Lease holder identity is already in use and cannot be reused by a new dispatch.'))
      }
      const merged = replace ? mergeScope(entries) : mergeScope(held.entries, entries)
      const conflicts = leaseConflicts(merged, conflictHolders(), {
        ignoreChildId: held.childId,
      })
      if (conflicts.length > 0) return conflictResult(conflicts)
      held.entries = merged
      held.scope = merged.map((entry) => entry.path)
      held.expiresAt = at + ttlMs
      return { ok: true, lease: snapshot(held), reused: true }
    }

    const conflicts = leaseConflicts(entries, conflictHolders())
    if (conflicts.length > 0) return conflictResult(conflicts)

    if (new Set(conflictHolders().map((lease) => lease.childId)).size >= maxLeases) {
      return {
        ok: false,
        code: WRITE_LEASE_CODES.capacity,
        message:
          pickLocale(loc(),
            `租约表已满（${byId.size}/${maxLeases}）：先释放已结束子代理的租约（结算与 agent/disposed 会释放），不要靠调大上限掩盖泄漏。`,
            `Lease table is full (${byId.size}/${maxLeases}): release leases of finished children first (settlement and agent/disposed release them) instead of raising the limit to hide leaks.`),
      }
    }

    const leaseId = isNonEmptyString(input.leaseId) ? input.leaseId : nextId()
    if (byId.has(leaseId)) {
      return invalid(pickLocale(loc(), `leaseId ${JSON.stringify(leaseId)} 已被占用；同一 childId 续期请直接再 acquire。`, `leaseId ${JSON.stringify(leaseId)} is already taken; to renew for the same childId, call acquire again directly.`))
    }

    const lease = {
      leaseId,
      childId: input.childId,
      parentId: input.parentId,
      ownerKind: normalizeOwnerKind(input.ownerKind, input.childId, input.parentId),
      scope: entries.map((entry) => entry.path),
      entries,
      mode: LEASE_MODE,
      issuedAt: at,
      expiresAt: at + ttlMs,
    }
    remember(lease)
    return { ok: true, lease: snapshot(lease), reused: false }
  }

  /** Replace one owner's scope without unioning it with historical paths. */
  function replaceOwnerLease(input, { reversible = false } = {}) {
    if (!isNonEmptyString(input?.childId) || !isNonEmptyString(input?.parentId)) {
      return invalid(pickLocale(loc(), 'childId 与 parentId 必须是非空字符串。', 'childId and parentId must be non-empty strings.'))
    }
    const { childId, parentId, readOnly } = input
    if (replacements.has(childId)) return invalid(pickLocale(loc(), '该子代理已有待确认的租约替换。', 'This child already has a pending lease replacement.'))
    sweep()
    const held = byId.get(byChild.get(childId))
    if (held && (held.parentId !== parentId || held.ownerKind !== 'delegate')) {
      return invalid(pickLocale(loc(), '只能替换当前父会话下的委派租约。', 'Only delegate leases under the current parent session can be replaced.'))
    }
    const previous = held && { ...held }
    let result
    if (readOnly === true) {
      const checked = checkReadOnly(input)
      if (!checked.ok) return checked
      if (held) drop(held)
      result = { ok: true, lease: null, reused: false, readOnly: true }
    } else {
      result = acquire(input, true)
      if (!result.ok) return result
    }
    if (!reversible) return result

    replacements.set(childId, previous)
    let finished = false
    const finalize = (rollback) => {
      if (finished || !replacements.has(childId)) return false
      finished = true
      replacements.delete(childId)
      if (rollback) {
        const current = byId.get(byChild.get(childId))
        if (current) drop(current)
        if (previous && previous.expiresAt > currentTime()) remember(previous)
      }
      return true
    }
    return { ...result, previousLease: previous && snapshot(previous),
      commit: () => finalize(false), rollback: () => finalize(true) }
  }

  /**
   * Pre-flight check without registering anything: the answer a caller needs to decide
   * between refusing one dispatch and serializing a batch. Expired leases are ignored, so
   * a check cannot report a conflict the next acquire would have swept away.
   */
  const check = (input) => {
    if (input === null || typeof input !== 'object') {
      return invalid(pickLocale(loc(), 'check 需要一个对象参数：{ scope, cwd }。', 'check requires an object argument: { scope, cwd }.'))
    }
    if (replacements.has(input.childId)) return invalid(pickLocale(loc(), '该子代理已有待确认的租约替换。', 'This child already has a pending lease replacement.'))
    if (input.readOnly === true) {
      const checked = checkReadOnly(input)
      return checked.ok ? { ...checked, conflicts: [] } : checked
    }
    const normalized = resolveEntries(input)
    if (!normalized.ok) return normalized
    const at = currentTime()
    const live = []
    for (const lease of conflictHolders()) {
      if (lease.expiresAt > at) live.push(lease)
    }
    const conflicts = leaseConflicts(normalized.entries, live, {
      ignoreChildId: input.ignoreChildId,
      ignoreLeaseIds: input.ignoreLeaseIds,
    })
    if (conflicts.length === 0) return { ok: true, entries: normalized.entries, conflicts }
    return conflictResult(conflicts)
  }

  /** Release one lease by id. Idempotent: an unknown id is `{ released: false }`. */
  const release = (leaseId) => {
    if (!isNonEmptyString(leaseId)) return { released: false }
    const lease = byId.get(leaseId)
    if (lease === undefined) return { released: false }
    drop(lease)
    return { released: true, lease: snapshot(lease) }
  }

  /**
   * Release every lease a child holds. Settlement (`subagent/end`) and `agent/disposed`
   * only know the child id, so this is the release path those hooks actually call.
   */
  const releaseChild = (childId) => {
    const released = []
    if (isNonEmptyString(childId)) {
      for (const lease of [...byId.values()]) {
        if (lease.childId !== childId) continue
        drop(lease)
        released.push(snapshot(lease))
      }
    }
    return { released: released.length, leases: released }
  }

  /**
   * Point a reserved lease at the child the host finally created. The `leaseId` does not
   * change, so a refusal message can still name a stable identity.
   */
  const rebind = (leaseId, patch = {}) => {
    const lease = isNonEmptyString(leaseId) ? byId.get(leaseId) : undefined
    if (lease === undefined) {
      return {
        ok: false,
        code: WRITE_LEASE_CODES.unknown,
        message: pickLocale(loc(), `没有租约 ${JSON.stringify(leaseId)}。`, `No lease ${JSON.stringify(leaseId)} exists.`),
      }
    }
    if (lease.expiresAt <= currentTime()) {
      return {
        ok: false,
        code: WRITE_LEASE_CODES.expired,
        message: pickLocale(loc(), `租约 ${leaseId} 已过期（${formatTime(lease.expiresAt, loc())}），不能改绑；请重新 acquire。`, `Lease ${leaseId} expired (${formatTime(lease.expiresAt, loc())}) and cannot be rebound; call acquire again.`),
      }
    }
    const nextChild = patch.childId === undefined ? lease.childId : patch.childId
    const nextParent = patch.parentId === undefined ? lease.parentId : patch.parentId
    if (!isNonEmptyString(nextChild) || !isNonEmptyString(nextParent)) {
      return invalid(pickLocale(loc(), 'rebind 的 childId 与 parentId 必须是非空字符串。', 'rebind childId and parentId must be non-empty strings.'))
    }
    const occupied = byChild.get(nextChild)
    if (occupied !== undefined && occupied !== leaseId) {
      return invalid(pickLocale(loc(), `子代理 ${nextChild} 已持有租约 ${occupied}，不能再挂第二份。`, `Child ${nextChild} already holds lease ${occupied} and cannot hold a second one.`))
    }
    if (byChild.get(lease.childId) === leaseId) byChild.delete(lease.childId)
    if (lease.childId !== nextChild) lease.ownerKind = ownerKindOf(nextChild, nextParent)
    lease.childId = nextChild
    lease.parentId = nextParent
    byChild.set(nextChild, leaseId)
    return { ok: true, lease: snapshot(lease) }
  }

  /**
   * Extend a lease that is still live. An already expired lease is reclaimed rather than
   * revived: its claim was void while nobody held it, so a worker must not write on it.
   */
  const renew = (leaseId, ttlMs) => {
    const lease = isNonEmptyString(leaseId) ? byId.get(leaseId) : undefined
    if (lease === undefined) {
      return {
        renewed: false,
        code: WRITE_LEASE_CODES.unknown,
        message: pickLocale(loc(), `没有租约 ${JSON.stringify(leaseId)}。`, `No lease ${JSON.stringify(leaseId)} exists.`),
      }
    }
    const at = currentTime()
    if (lease.expiresAt <= at) {
      drop(lease)
      return {
        renewed: false,
        code: WRITE_LEASE_CODES.expired,
        message: pickLocale(loc(), `租约 ${leaseId} 已过期（${formatTime(lease.expiresAt, loc())}），已被回收；请重新 acquire。`, `Lease ${leaseId} expired (${formatTime(lease.expiresAt, loc())}) and was reclaimed; call acquire again.`),
      }
    }
    const ttl = ttlMs === undefined ? defaultTtl : ttlOf(ttlMs)
    if (ttl === undefined) {
      return { renewed: false, code: WRITE_LEASE_CODES.invalid, message: pickLocale(loc(), 'ttlMs 必须是正数（毫秒）。', 'ttlMs must be a positive number (milliseconds).') }
    }
    lease.expiresAt = at + ttl
    return { renewed: true, lease: snapshot(lease) }
  }

  return {
    acquire,
    replaceOwnerLease,
    check,
    release,
    releaseChild,
    // The plugin wiring releases by child id from the host's lifecycle edges; both names
    // point at the same function so a caller can use the one its contract spells.
    releaseByChild: releaseChild,
    rebind,
    renew,
    sweep,
    exportLeases,
    hydrateLeases,
    get(leaseId) {
      const lease = isNonEmptyString(leaseId) ? byId.get(leaseId) : undefined
      return lease === undefined ? undefined : snapshot(lease)
    },
    has(leaseId) {
      return isNonEmptyString(leaseId) && byId.has(leaseId)
    },
    list() {
      return [...byId.values()].map((lease) => snapshot(lease))
    },
    /** Drop every lease, e.g. when the plugin itself is reloaded. */
    clear() {
      const removed = byId.size
      byId.clear()
      byChild.clear()
      replacements.clear()
      return removed
    },
    get size() {
      return byId.size
    },
  }
}
