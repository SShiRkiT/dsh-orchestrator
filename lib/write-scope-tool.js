/**
 * The write-scope seam shared by the two dispatching tools.
 *
 * `lib/write-scope.js` decides what a declaration means and `lib/write-lease.js` decides
 * who may hold what; neither knows how a tool reports a refusal, and neither should — they
 * are pure policy. This module is that seam for `delegate` and `orchestrate`: it resolves
 * the dispatch directory, claims a lease before any worker exists, and turns a refusal
 * into the four tool-level codes plus the `details` rows that
 * `docs/zh/03-issue-0001-write-scope.md` §6.7.3 pins down.
 *
 * One copy exists because both tools must refuse with the *same* `write-scope-conflict`
 * payload; two copies would drift the moment either tool is edited. The lease table's
 * internal `write-lease-*` codes never escape here.
 */

import { WRITE_LEASE_CODES } from './write-lease.js'
import { WRITE_SCOPE_CODES, isWindowsPath, normalizeScope, parseWriteScope } from './write-scope.js'
import { resolveLiveCwd } from './cwd-policy.js'
import { pickLocale, resolveLocale } from './locale.js'

/**
 * Resolve the host's `HarnessError` base when the plugin runs inside DSH.
 *
 * `@deepseek-ai/dsh-error` is the dependency-free owner of the class; `@deepseek-ai/dsh-llm`
 * re-exports the same constructor and is the declared optional peer. Both are optional at
 * module load time so pure unit tests (and trimmed deployments without host packages) can
 * import this module. Resolution is attempted once, during module initialization.
 *
 * @returns {Promise<Function | undefined>} Host base constructor, when importable.
 */
async function loadHostHarnessError() {
  for (const specifier of ['@deepseek-ai/dsh-error', '@deepseek-ai/dsh-llm']) {
    try {
      const loaded = await import(specifier)
      if (typeof loaded?.HarnessError === 'function') return loaded.HarnessError
    } catch {
      // Package absent or unloadable here: try the next host provider, then the local fallback.
    }
  }
  return undefined
}

/** Local structural equivalent used when neither host package is importable. */
class LocalHarnessError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.code = code
    this.name = new.target.name
  }
}

const HostHarnessError = await loadHostHarnessError()

/**
 * The base class `WriteScopeError` extends: the host's `HarnessError` when resolvable,
 * otherwise a local class with the same `(message, code, options)` contract. Exported
 * read-only so unit tests can verify the inheritance without depending on host packages.
 */
export const HARNESS_ERROR_BASE = typeof HostHarnessError === 'function' ? HostHarnessError : LocalHarnessError

/**
 * Narrow a value to the structured error family used by the host and this module.
 * @param {unknown} error - Candidate thrown value.
 * @returns {boolean} Whether `error` inherits from {@link HARNESS_ERROR_BASE}.
 */
export function isHarnessError(error) {
  return error instanceof HARNESS_ERROR_BASE
}

/** The codes a `writeScope` failure shows to the model; callers branch on these. */
export const WRITE_SCOPE_TOOL_CODES = Object.freeze({
  missing: 'write-scope-missing',
  conflict: 'write-scope-conflict',
  invalid: 'write-scope-invalid',
  cwdMissing: 'write-scope-cwd-missing',
  limit: 'write-scope-limit',
})

export const ISOLATION_MODES = Object.freeze(['auto', 'worktree', 'shared'])

const WORKTREE_ERRORS = Object.freeze({
  zh: Object.freeze({
    'isolation-invalid': 'isolation 必须为 auto、worktree 或 shared。',
    'not-git-repo': '当前目录不在 Git 仓库中，无法使用独立工作树。',
    'unborn-head': 'Git 仓库尚无初始提交，无法创建独立工作树。',
    'worktree-outside-workspace': '工作树或执行目录超出会话工作区，无法使用独立工作树。',
    'worktree-create-failed': '无法创建独立 Git 工作树。',
    'worktree-child-locked': '此子代理的工作树已回收，不得继续运行；请重新派发。',
    'source-repo-missing': '工作树创建源目录已不存在，无法执行该操作。',
    'source-repo-mismatch': '工作树创建源目录不再匹配原 Git 仓库，拒绝操作。',
    'source-branch-changed': '工作树创建源仓库当前检出分支已漂移，请切回原分支后再合回。',
    'source-cwd-mismatch': '当前会话工作目录已偏离工作树创建源目录，请先切回创建源工作树后再合回。',
  }),
  en: Object.freeze({
    'isolation-invalid': 'isolation must be auto, worktree, or shared.',
    'not-git-repo': 'The current directory is not in a Git repository; isolated worktrees are unavailable.',
    'unborn-head': 'The Git repository has no initial commit yet, so an isolated worktree cannot be created.',
    'worktree-outside-workspace': 'The worktree or execution directory is outside the session workspace; isolated worktrees are unavailable.',
    'worktree-create-failed': 'Failed to create an isolated Git worktree.',
    'worktree-child-locked': 'This child agent worktree has been reclaimed and cannot keep running; dispatch it again.',
    'source-repo-missing': 'The source directory that created the worktree no longer exists, so the operation cannot run.',
    'source-repo-mismatch': 'The source directory no longer matches the original Git repository; refusing the operation.',
    'source-branch-changed': 'The checked-out branch of the source repository has changed; switch back to the original branch before merging.',
    'source-cwd-mismatch': 'The current session working directory differs from the worktree source directory; switch back to the source worktree before merging.',
  }),
})

/**
 * Format a localized worktree error message while keeping the machine code separate.
 * @param {string} code Stable machine error code.
 * @param {string | { message?: string, reason?: string }} [detail] Optional underlying detail.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string} Localized error message.
 */
export function formatWorktreeError(code, detail, locale) {
  const loc = resolveLocale(locale)
  const table = WORKTREE_ERRORS[loc]
  const message = Object.hasOwn(table, code)
    ? table[code]
    : loc === 'en'
      ? 'Worktree operation failed' + (typeof code === 'string' && code !== '' ? ` (${code})` : '') + '.'
      : `工作树操作失败${typeof code === 'string' && code !== '' ? `（${code}）` : ''}。`
  const reason = typeof detail === 'string' ? detail : detail?.message ?? detail?.reason
  return typeof reason === 'string' && reason.trim() !== '' ? `${message} ${reason.trim()}` : message
}

/**
 * Parse the isolation argument and localize its refusal in the resolved locale.
 * @param {unknown} value Raw isolation argument.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {{ ok: true, mode: string, explicit: boolean } | { ok: false, code: string, message: string }} Parsed mode or refusal.
 */
export function parseIsolation(value, locale) {
  if (value == null || value === '') return { ok: true, mode: 'auto', explicit: false }
  if (typeof value === 'string') {
    const mode = value.trim().toLowerCase()
    if (ISOLATION_MODES.includes(mode)) return { ok: true, mode, explicit: true }
  }
  const code = 'isolation-invalid'
  return { ok: false, code, message: formatWorktreeError(code, undefined, locale) }
}

/**
 * A tool refusal with a stable machine-routable code; callers branch on `code`, never on
 * the message. Extends the host `HarnessError` when available so DSH records the structured
 * name/code on `tool/result`, and keeps `WriteScopeError` as the public name in both cases.
 */
export class WriteScopeError extends HARNESS_ERROR_BASE {
  /**
   * @param {string} code - Stable `write-scope-*` (or worktree/isolation) refusal code.
   * @param {string} message - Human-readable refusal message.
   * @param {unknown} [details] - Structured conflict rows, when the refusal carries any.
   * @param {ErrorOptions} [options] - Standard error options; `cause` is preserved.
   */
  constructor(code, message, details, options) {
    super(message, code, options)
    this.name = 'WriteScopeError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/** The issue's `details` cap; the refusal is already decided past this point. */
const MAX_CONFLICT_DETAILS = 16

/** Conflict rows in a deterministic order: by path, then by owner. */
function conflictDetails(conflicts) {
  const seen = new Set()
  const rows = []
  for (const conflict of Array.isArray(conflicts) ? conflicts : []) {
    const path = conflict?.path
    const owner = conflict?.childId
    if (typeof path !== 'string' || typeof owner !== 'string') continue
    const key = `${path}\u0000${owner}`
    if (seen.has(key)) continue
    seen.add(key)
    // The lease table keeps no task label, so the field stays `null` rather than being
    // omitted: a consumer may read `details[0].label` without a compatibility branch.
    rows.push({ path, owner, label: null })
  }
  rows.sort((left, right) => {
    if (left.path !== right.path) return left.path < right.path ? -1 : 1
    if (left.owner === right.owner) return 0
    return left.owner < right.owner ? -1 : 1
  })
  return rows.slice(0, MAX_CONFLICT_DETAILS)
}

/**
 * Map a `write-scope-*` refusal into the tool-level namespace.
 * @param {{ code?: string, message?: string }} result Upstream write-scope refusal.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {WriteScopeError} Tool-level refusal carrying the upstream localized message.
 */
export function writeScopeFailure(result, locale) {
  let code = WRITE_SCOPE_TOOL_CODES.invalid
  if (result.code === WRITE_SCOPE_CODES.missing) code = WRITE_SCOPE_TOOL_CODES.missing
  else if (result.code === WRITE_SCOPE_CODES.noCwd) code = WRITE_SCOPE_TOOL_CODES.cwdMissing
  const message = result.message ?? pickLocale(locale, '写作用域检查失败。', 'Write scope check failed.')
  return new WriteScopeError(code, message)
}

/**
 * Refuse a dispatch that declared no scope at all.
 *
 * Both tools call this before reading a route or starting a worker: `writeScope` is a
 * required argument now, so an omitted field is a missing declaration with its own code,
 * never the old "undeclared, skip the conflict check" path.
 *
 * @param {{ writeScope?: unknown }} args Tool arguments.
 * @param {string} [tool] Tool label for diagnostics.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {unknown} Declared write scope.
 */
export function requireWriteScope(args, tool, locale) {
  const label = tool ?? pickLocale(locale, '工具', 'tool')
  const declared = args?.writeScope
  if (declared === undefined || declared === null) {
    throw new WriteScopeError(
      WRITE_SCOPE_TOOL_CODES.missing,
      pickLocale(
        locale,
        `${label} 缺少 writeScope：每次派发都必须声明要修改的文件或目录（目录用尾随 "/" 或 "/**" 表示），否则无法与其他写者判重。`,
        `${label} is missing writeScope: every dispatch must declare the files or directories it modifies (trailing "/" or "/**" for directories) so it can be checked against other writers.`,
      ),
    )
  }
  return declared
}

/**
 * Map a lease-table refusal into the tool-level namespace.
 * @param {{ code?: string, message?: string, conflicts?: object[] }} result Lease refusal.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {WriteScopeError} Tool-level lease refusal.
 */
export function leaseFailure(result, locale) {
  const message = result.message ?? pickLocale(locale, '写租约操作失败。', 'Write lease operation failed.')
  if (result.code === WRITE_LEASE_CODES.conflict) {
    return new WriteScopeError(
      WRITE_SCOPE_TOOL_CODES.conflict,
      message,
      conflictDetails(result.conflicts),
    )
  }
  if (result.code === WRITE_LEASE_CODES.capacity) {
    return new WriteScopeError(WRITE_SCOPE_TOOL_CODES.limit, message)
  }
  return new WriteScopeError(WRITE_SCOPE_TOOL_CODES.invalid, message)
}

/** The parent directory the host resolves a relative dispatch `cwd` against. */
function inheritedCwd(exec, resolveWorkingDirectory) {
  return resolveLiveCwd(exec, resolveWorkingDirectory)
}

function isAbsolutePath(value) {
  if (isWindowsPath(value)) {
    return /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]/.test(value)
  }
  return value.startsWith('/')
}

function joinCwd(base, relative) {
  return `${base.replace(/[\\/]+$/, '')}/${relative.replace(/^[\\/]+/, '')}`
}

/**
 * The directory a declared scope resolves against. An omitted `cwd` inherits the parent
 * directory, exactly like `startActivation` does for the child; when the host exposes
 * none, `normalizeScope` reports `write-scope-cwd-missing` instead of guessing.
 *
 * @param {{ cwd?: string }} args - Tool arguments.
 * @param {object} exec - Execution context supplied by the host.
 * @param {((exec: object) => string | undefined) | { get?: (session: object) => string | undefined }} [resolveWorkingDirectory]
 *   Optional live working-directory lookup service or function.
 * @returns {string | undefined} Absolute resolved dispatch directory, when known.
 */
export function dispatchCwd(args, exec, resolveWorkingDirectory) {
  const explicit = typeof args?.cwd === 'string' ? args.cwd.trim() : ''
  const inherited = inheritedCwd(exec, resolveWorkingDirectory)
  if (explicit === '') return inherited
  if (isAbsolutePath(explicit) || inherited === undefined) return explicit
  return joinCwd(inherited, explicit)
}

/**
 * Claim the declared scope for one dispatch. A dispatch without a scope is refused by
 * `requireWriteScope`; there is no "nothing declared" return value any more.
 *
 * The lease exists before `startActivation`, so a conflict is a refusal rather than a
 * post-mortem. `childId` may be provisional: `delegate` reserves with its own id and
 * rebinds once the host names the child (AC1), while an `orchestrate` batch keeps one
 * aggregate id for its whole life.
 *
 * @returns `{ leaseId, scope }` — `scope` is the normalized, absolute list the worker is
 *   told about.
 * @param {object} input
 * @param {object} input.args - Tool arguments carrying writeScope and optional cwd.
 * @param {object} input.exec - Execution context supplied by the host.
 * @param {{ id?: string }} [input.parent] - Parent identity used for lease ownership.
 * @param {object} input.leases - Write-lease table.
 * @param {string} input.childId - Reservation or child id.
 * @param {string} [input.tool] - Tool label used in diagnostic messages.
 * @param {unknown} [input.locale] - Explicit locale, getter, or options bag.
 * @param {((exec: object) => string | undefined) | { get?: (session: object) => string | undefined }} [input.resolveWorkingDirectory]
 *   Optional live working-directory lookup service or function.
 */
export function claimWriteScope({
  args, exec, parent, leases, childId, tool, resolveWorkingDirectory, locale,
}) {
  const loc = resolveLocale(locale)
  const label = tool ?? pickLocale(loc, '工具', 'tool')
  const declared = requireWriteScope(args, label, loc)
  if (leases === undefined || typeof leases.acquire !== 'function') {
    throw new WriteScopeError(
      WRITE_SCOPE_TOOL_CODES.invalid,
      loc === 'en'
        ? `${label} received writeScope, but the plugin has no write lease table (leases) to check against other writers.`
        : `${label} 收到 writeScope，但插件没有可用的写租约表（leases），无法与其他写者判重。`,
    )
  }
  const parsed = parseWriteScope(declared, loc)
  if (!parsed.ok) throw writeScopeFailure(parsed, loc)
  const normalized = normalizeScope(parsed.entries, dispatchCwd(args, exec, resolveWorkingDirectory), { locale: loc })
  if (!normalized.ok) throw writeScopeFailure(normalized, loc)
  const acquired = leases.acquire({
    childId,
    parentId: typeof parent?.id === 'string' ? parent.id : '',
    entries: normalized.entries,
  })
  if (!acquired.ok) throw leaseFailure(acquired, loc)
  // The shipped table answers `{ lease }`; accepting a bare record keeps a test double
  // from having to reproduce the snapshot shape exactly.
  const lease = acquired.lease ?? acquired
  if (typeof lease?.leaseId !== 'string' || lease.leaseId === '') {
    throw new WriteScopeError(
      WRITE_SCOPE_TOOL_CODES.invalid,
      loc === 'en'
        ? `${label}: the lease table returned no usable leaseId, so the write scope cannot be registered.`
        : `${label}: 租约表没有返回可用的 leaseId，无法登记写作用域。`,
    )
  }
  return { leaseId: lease.leaseId, scope: Array.isArray(lease.scope) ? [...lease.scope] : [] }
}

/**
 * Best-effort release for a reservation the dispatch itself still owns. A live child's
 * lease is released by the plugin's lifecycle hooks instead, not here; a batch is over
 * when its last worker settles, so `orchestrate` releases its own lease.
 *
 * A teardown must not mask the dispatch result, and a leaked lease heals on its TTL.
 */
export function releaseWriteScope(leases, held) {
  if (held === undefined || held === null) return
  if (leases === undefined || typeof leases.release !== 'function') return
  try {
    leases.release(held.leaseId)
  } catch {
    // Swept by the table's TTL; an exception here would replace the real outcome.
  }
}

/**
 * The paragraph a worker of a batch reads. It is a constraint, not a grant: the
 * declaration does not widen the worker's tool surface, and a write outside it is the
 * later fingerprint check's business, not this one's.
 *
 * A batch always declares a scope, so there is no "no paragraph" answer: a caller that
 * reaches this function without one has broken the tool contract.
 *
 * @param {string[]} scope Declared write scope paths.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string} Localized scope notice for the worker.
 */
export function writeScopeNotice(scope, locale) {
  if (!Array.isArray(scope) || scope.length === 0) {
    throw new TypeError('writeScopeNotice requires a declared, non-empty scope')
  }
  return pickLocale(locale,
    `本批次的写作用域（整批共享，允许写入这些路径）：${scope.join(', ')}。` +
      '写作用域是声明而非授权：它不扩大你的工具权限，也不阻止你在声明外写入；' +
      '但请把改动限制在上述路径内，不要修改声明外的文件。',
    `Write scope of this batch (shared across the batch; writes to these paths are allowed): ${scope.join(', ')}. ` +
      'A write scope is a declaration, not a permission grant: it neither expands your tool permissions nor blocks writes outside it, ' +
      'so keep your changes within the listed paths and do not modify files outside them.',
  )
}
