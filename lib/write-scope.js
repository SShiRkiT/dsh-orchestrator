/**
 * Write scopes: the structured answer to "which files may this worker touch?".
 *
 * Why this exists: the only rule against two workers editing one file is a sentence in
 * `delegate`'s description (`lib/delegate.js:57`), and `orchestrate` does not even repeat
 * it. A sentence cannot be compared, so the plugin has no field to check before it starts
 * a second writer (Issue #1, S3/S4). This module turns that sentence into data: a declared
 * scope is parsed once, resolved against the dispatch `cwd`, reduced to a comparison key,
 * and two scopes can then be asked whether they intersect.
 *
 * Dependency-free on purpose, like every module under `lib/`: no `node:path`, no
 * `node:fs`. Paths are resolved lexically, and the one operation that needs the disk —
 * `realpath` — is injected by the caller. A missing resolver only costs symlink
 * resolution; it never changes the lexical answer, and it keeps the whole module testable
 * without the DSH runtime.
 *
 * Two representations are kept apart on purpose:
 * - `path` is what a human and the worker see: original case, `/` separators, no trailing
 *   slash unless the path is a filesystem root;
 * - `key` is what two scopes are compared by: `path` case-folded when the path follows
 *   Windows rules. Folding the display path itself would make every message point at a
 *   file that does not exist.
 *
 * Kinds of claim:
 * - `file` — one exact path, whether it exists yet or the worker is about to create it;
 * - `dir`  — a directory prefix, spelled `src/` or `src/**`;
 * - `root` — the whole dispatch directory (`*`) or an explicit filesystem root such as `/`
 *   or `C:/`. Leases compare its physical path, not its spelling: sibling worktrees are
 *   disjoint, while claims in the same directory or nested under it still intersect.
 *
 * A scope says nothing about *time*. Two disjoint scopes may run at once; two intersecting
 * ones must be serialized or refused by the caller, which is what `lib/write-lease.js`
 * does with these entries.
 */

import { pickLocale } from './locale.js'

/** Structured refusal codes; callers branch on these, never on the message text. */
export const WRITE_SCOPE_CODES = Object.freeze({
  missing: 'write-scope-missing',
  empty: 'write-scope-empty',
  invalid: 'write-scope-invalid',
  noCwd: 'write-scope-cwd-missing',
})

/** The three claims a scope entry can make. */
export const SCOPE_KIND = Object.freeze({
  file: 'file',
  dir: 'dir',
  root: 'root',
})

/** The one accepted spelling of "I claim the whole workspace". */
export const ROOT_CLAIM = '*'

/** Broader claims win when two entries reduce to the same comparison key. */
const KIND_RANK = Object.freeze({ root: 3, dir: 2, file: 1 })

const WIN_DRIVE = /^[A-Za-z]:[\\/]/
const WIN_DRIVE_RELATIVE = /^[A-Za-z]:(?![\\/])/
const UNC_START = /^[\\/]{2}[^\\/]/
const CONTROL_CHARS = /[\u0000-\u001f]/
const GLOB_CHARS = /[*?]/
const GLOB_SUFFIX = /[\\/]\*\*[\\/]*$/
const TRAILING_SEPARATORS = /[\\/]+$/
const HOME_PREFIX = /^~([\\/]|$)/
const TRAILING_SLASHES = /\/+$/

/** Why one declaration was rejected, in words a caller can show the model. */
const rejectReasons = (locale) => pickLocale(locale, {
  glob: '不支持通配符，目录请用尾随 "/" 或 "/**" 表示',
  control: '包含控制字符',
  home: '不支持 "~" 展开，请写绝对路径或相对当前目录的路径',
  driveRelative: '盘符相对路径（如 "C:file"）语义不确定，请写成 "C:/..."',
  unresolvable: '无法解析为绝对路径',
}, {
  glob: 'wildcards are not supported; use a trailing "/" or "/**" for directories',
  control: 'contains control characters',
  home: '"~" expansion is not supported; use an absolute path or a path relative to the current directory',
  driveRelative: 'drive-relative paths (such as "C:file") are ambiguous; use "C:/..."',
  unresolvable: 'cannot be resolved to an absolute path',
})

function scopeOptions(optionsOrLocale) {
  if (typeof optionsOrLocale === 'string' || typeof optionsOrLocale === 'function') {
    return { locale: optionsOrLocale }
  }
  if (optionsOrLocale !== null && typeof optionsOrLocale === 'object' && 'locale' in optionsOrLocale) {
    return optionsOrLocale
  }
  if (optionsOrLocale !== null && typeof optionsOrLocale === 'object' &&
      ('caseInsensitive' in optionsOrLocale || 'realpath' in optionsOrLocale)) {
    return optionsOrLocale
  }
  return {}
}

function refusal(code, message) {
  return { ok: false, code, message }
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value !== ''
}

/** A short, model-readable description of a value in a refusal message. */
function describeValue(value, locale) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return pickLocale(locale, '数组', 'an array')
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return typeof value
}

/**
 * Whether a path follows Windows rules: a drive (`C:\`, `C:/`) or a backslash UNC share
 * (`\\host\share`). The flavour decides both separator handling and case folding, so a
 * scope should never mix flavours.
 */
export function isWindowsPath(value) {
  if (typeof value !== 'string') return false
  return WIN_DRIVE.test(value) || value.startsWith('\\\\')
}

/**
 * Validate the raw tool argument. Accepts one path or an array of paths, nothing else.
 *
 * The tools guarantee the field is present (`write-scope-missing` otherwise), so the
 * `undefined`/`null` branch is only a last line of defence for a direct caller. It still
 * answers `missing` rather than `empty`: "the caller said nothing" is a missing required
 * argument, while "the caller claimed nothing" is a malformed declaration.
 */
/**
 * Validate the raw writeScope argument in the resolved locale.
 * @param {unknown} value Declared scope.
 * @param {unknown} [locale] Explicit locale or options bag.
 * @returns {{ ok: true, entries: string[] } | { ok: false, code: string, message: string }} Parse result.
 */
export function parseWriteScope(value, locale) {
  if (value === undefined || value === null) {
    return refusal(
      WRITE_SCOPE_CODES.missing,
      pickLocale(locale,
        '缺少 write_scope：写任务必须声明要修改的文件或目录（目录用尾随 "/" 或 "/**" 表示），否则无法与其他写者判重。',
        'writeScope is missing: write tasks must declare the files or directories to modify (trailing "/" or "/**" for directories) so they can be checked against other writers.'),
    )
  }
  const list = typeof value === 'string' ? [value] : value
  if (!Array.isArray(list)) {
    return refusal(
      WRITE_SCOPE_CODES.invalid,
      pickLocale(locale,
        `write_scope 必须是路径字符串或路径字符串数组，收到 ${describeValue(value, locale)}。`,
        'writeScope must be a path string or an array of path strings; received ' + describeValue(value, locale) + '.'),
    )
  }
  if (list.length === 0) {
    return refusal(
      WRITE_SCOPE_CODES.empty,
      pickLocale(locale,
        'write_scope 是空数组：写作用域必须至少声明一个要修改的文件或目录。',
        'writeScope is an empty array: declare at least one file or directory to modify.'),
    )
  }
  const entries = []
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index]
    if (!isNonEmptyString(item)) {
      return refusal(
        WRITE_SCOPE_CODES.invalid,
        pickLocale(locale,
          `write_scope 只能包含非空字符串，第 ${index + 1} 项是 ${describeValue(item, locale)}。`,
          'Only non-empty strings are allowed in writeScope; item ' + (index + 1) + ' is ' + describeValue(item, locale) + '.'),
      )
    }
    entries.push(item)
  }
  return { ok: true, entries }
}

/**
 * Split one raw declaration into its claim kind and the path to resolve.
 * `*` is the workspace claim; a trailing `/**` or separator makes a directory claim.
 */
function splitClaim(raw) {
  if (raw === ROOT_CLAIM) return { kind: SCOPE_KIND.root, path: '.' }
  const globbed = GLOB_SUFFIX.test(raw)
  const directory = globbed || TRAILING_SEPARATORS.test(raw)
  const path = globbed ? raw.replace(GLOB_SUFFIX, '') : raw
  return { kind: directory ? SCOPE_KIND.dir : SCOPE_KIND.file, path: path === '' ? '/' : path }
}

/** Whether a value is already rooted, under the rules of the given flavour. */
function isAbsoluteFor(value, win) {
  if (win) return WIN_DRIVE.test(value) || UNC_START.test(value)
  return value.startsWith('/')
}

/**
 * Lexical resolution to an absolute path: `/` separators, `.` and `..` folded in, no
 * trailing separator. `..` clamps at the root exactly like `path.resolve`, so a relative
 * path can never silently name something above the filesystem root.
 *
 * Returns `{ path, isRoot }`, or `undefined` for a shape the plugin refuses to guess:
 * a drive-relative path (`C:file`) or a malformed UNC share (`\\host`).
 */
function normalizeAbsolute(value, win) {
  if (!isNonEmptyString(value) || CONTROL_CHARS.test(value)) return undefined
  const text = win ? value.replace(/\\/g, '/') : value
  let root = ''
  let rest = text
  if (win) {
    if (WIN_DRIVE.test(text)) {
      root = text.slice(0, 2) + '/'
      rest = text.slice(3)
    } else if (text.startsWith('//')) {
      const parts = text.slice(2).split('/')
      const server = parts.shift()
      const share = parts.shift()
      if (!isNonEmptyString(server) || !isNonEmptyString(share)) return undefined
      root = `//${server}/${share}/`
      rest = parts.join('/')
    } else {
      return undefined
    }
  } else if (text.startsWith('/')) {
    root = '/'
    rest = text.slice(1)
  } else {
    return undefined
  }
  const segments = []
  for (const segment of rest.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return { path: root + segments.join('/'), isRoot: segments.length === 0 }
}

/** One normalized entry. `path` is for humans, `key` is for comparisons. */
function makeEntry(absolute, kind, fold) {
  return {
    path: absolute.path,
    key: fold ? absolute.path.toLowerCase() : absolute.path,
    kind: absolute.isRoot ? SCOPE_KIND.root : kind,
  }
}

/** Resolve one claim into an entry, or report the reason it cannot be resolved. */
function resolveEntry(claim, win, base, fold, reasons) {
  const text = claim.path
  if (CONTROL_CHARS.test(text)) return { reason: reasons.control }
  if (claim.kind !== SCOPE_KIND.root && GLOB_CHARS.test(text)) return { reason: reasons.glob }
  if (HOME_PREFIX.test(text)) return { reason: reasons.home }
  if (win && WIN_DRIVE_RELATIVE.test(text)) return { reason: reasons.driveRelative }
  // The `*` claim retains the physical cwd (and its realpath when supplied) as its key.
  const workspaceClaim = claim.kind === SCOPE_KIND.root && text === '.'
  // `/repo/a` on Windows is rooted on the current drive, not a sibling of the cwd. The
  // drive is the one the dispatch cwd is on, which is also what `path.resolve` uses.
  const rootedOnDrive = win && /^[\\/]/.test(text) && !isAbsoluteFor(text, win)
  let absoluteText
  if (rootedOnDrive) {
    const drive = base === undefined ? undefined : /^[A-Za-z]:/.exec(base.path)
    if (drive === undefined || drive === null) return { reason: reasons.unresolvable }
    absoluteText = `${drive[0]}/${text.replace(/^[\\/]+/, '')}`
  } else {
    absoluteText = !workspaceClaim && isAbsoluteFor(text, win) ? text : `${base.path}/${text}`
  }
  const absolute = normalizeAbsolute(absoluteText, win)
  if (absolute === undefined) return { reason: reasons.unresolvable }
  return { entry: makeEntry(absolute, claim.kind, fold) }
}

/** Whether `key` is `prefix` itself or lives under it. A filesystem root keeps its "/". */
function underKey(key, prefix) {
  if (key === prefix) return true
  if (prefix === '') return true
  return key.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)
}

/** Retain the established containment semantics used by logical write auditing. */
function entryContains(holder, target) {
  if (holder.kind === SCOPE_KIND.root) return true
  if (holder.kind === SCOPE_KIND.dir) return underKey(target.key, holder.key)
  return holder.key === target.key && target.kind === SCOPE_KIND.file
}

/**
 * Sort by comparison key and drop duplicates, keeping the broader claim of a key:
 * `lib/` and `lib` name the same place, and the directory claim must survive because it
 * is the one that also covers the files inside.
 */
function finalize(entries) {
  const sorted = [...entries].sort((left, right) => {
    if (left.key !== right.key) return left.key < right.key ? -1 : 1
    const rank = (KIND_RANK[right.kind] ?? 0) - (KIND_RANK[left.kind] ?? 0)
    if (rank !== 0) return rank
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  })
  const seen = new Set()
  const kept = []
  for (const entry of sorted) {
    if (seen.has(entry.key)) continue
    seen.add(entry.key)
    kept.push(entry)
  }
  return kept
}

/**
 * Normalize a declared scope against the dispatch directory.
 *
 * @param entries - one path or an array of paths, as the caller declared them.
 * @param cwd - the absolute dispatch directory. Required only when a declaration is
 *   relative or is the `*` workspace claim; an all-absolute scope needs no base.
 * @param options.caseInsensitive - overrides the Windows case-folding rule. `undefined`
 *   keeps the rule, `false` turns it off (useful to compare POSIX paths on Windows).
 * @param options.realpath - optional `(absolutePath) => absolutePath | undefined`
 *   resolver. A throw or a missing path is not fatal: the lexical answer is kept and the
 *   path is reported in `unresolved`.
 * @returns `{ ok: true, scope, entries, root, outsideWorkspace, unresolved }`, or
 *   `{ ok: false, code, message }` with a `write-scope-*` code. It never throws: a bad
 *   declaration is a refusal the caller turns into a tool error, not an exception.
 */
/**
 * Normalize a declared scope against cwd in the resolved locale.
 * @param {unknown} entries Declared paths.
 * @param {string} cwd Dispatch directory.
 * @param {object | string | (() => string)} [optionsOrLocale] Normalization options or locale.
 * @returns {object} Normalization receipt or refusal.
 */
export function normalizeScope(entries, cwd, optionsOrLocale = {}) {
  const { caseInsensitive, realpath, locale } = scopeOptions(optionsOrLocale)
  const parsed = parseWriteScope(entries, locale)
  const reasons = rejectReasons(locale)
  if (!parsed.ok) return parsed

  let base
  if (isNonEmptyString(cwd)) {
    const win = isWindowsPath(cwd)
    const absolute = normalizeAbsolute(cwd, win)
    if (absolute === undefined) {
      return refusal(
        WRITE_SCOPE_CODES.noCwd,
        pickLocale(locale,
          `cwd 不是可解析的绝对路径：${JSON.stringify(cwd)}。`,
          'cwd is not a resolvable absolute path: ' + JSON.stringify(cwd) + '.'),
      )
    }
    base = { path: absolute.path, isRoot: absolute.isRoot, win }
  }

  const resolved = []
  const rejected = []
  const unresolved = []
  const resolveReal = typeof realpath === 'function' ? realpath : undefined

  for (const raw of parsed.entries) {
    const claim = splitClaim(raw)
    const win = base !== undefined && base.win ? true : isWindowsPath(claim.path)
    const needsBase =
      claim.kind === SCOPE_KIND.root && claim.path === '.'
        ? true
        : !isAbsoluteFor(claim.path, win)
    if (needsBase && base === undefined) {
      return refusal(
        WRITE_SCOPE_CODES.noCwd,
        pickLocale(locale,
          `写作用域 ${JSON.stringify(raw)} 是相对路径，必须先给出 cwd。`,
          'Write scope ' + JSON.stringify(raw) + ' is a relative path and requires cwd.'),
      )
    }
    const fold = caseInsensitive === undefined ? win : caseInsensitive === true
    const outcome = resolveEntry(claim, win, base, fold, reasons)
    if (outcome.entry === undefined) {
      rejected.push({ raw, reason: outcome.reason })
      continue
    }
    let entry = outcome.entry
    if (resolveReal !== undefined) {
      let real
      try {
        real = resolveReal(entry.path)
      } catch {
        // A resolver that cannot answer is a missing fact, not a failed dispatch.
        real = undefined
      }
      const absolute = isNonEmptyString(real) ? normalizeAbsolute(real, win) : undefined
      if (absolute === undefined) {
        unresolved.push(entry.path)
      } else {
        entry = makeEntry(absolute, entry.kind, fold)
      }
    }
    resolved.push(entry)
  }

  if (rejected.length > 0) {
    const detail = rejected.map(({ raw, reason }) => JSON.stringify(raw) + pickLocale(locale, '（', ' (') + reason + pickLocale(locale, '）', ')')).join(pickLocale(locale, '；', '; '))
    return refusal(
      WRITE_SCOPE_CODES.invalid,
      pickLocale(locale, 'write_scope 有 ' + rejected.length + ' 项无法解析：' + detail + '。', rejected.length + ' writeScope item(s) could not be resolved: ' + detail + '.'),
    )
  }

  const kept = finalize(resolved)
  const root = kept.some((entry) => entry.kind === SCOPE_KIND.root)
  const outsideWorkspace = []
  if (base !== undefined) {
    const baseFold = caseInsensitive === undefined ? base.win : caseInsensitive === true
    const workspace = makeEntry({ path: base.path, isRoot: base.isRoot }, SCOPE_KIND.dir, baseFold)
    for (const entry of kept) {
      if (!entryContains(workspace, entry)) outsideWorkspace.push(entry.path)
    }
  }

  return {
    ok: true,
    scope: Object.freeze(kept.map((entry) => entry.path)),
    entries: Object.freeze(kept.map((entry) => Object.freeze(entry))),
    root,
    outsideWorkspace: Object.freeze(outsideWorkspace),
    unresolved: Object.freeze(unresolved),
  }
}

function isLegacyGlobalRoot(entry) {
  return entry.kind === SCOPE_KIND.root &&
    (typeof entry.key !== 'string' || (!entry.key.startsWith('/') && !isAbsoluteFor(entry.key, true)))
}

/** Whether two normalized entries claim the same physical path or an intersecting subtree. */
export function overlaps(left, right) {
  if (left === undefined || left === null || right === undefined || right === null) return false
  if (isLegacyGlobalRoot(left) || isLegacyGlobalRoot(right)) return true
  // Root and directory entries both use the absolute comparison key as a prefix.
  if (left.kind !== SCOPE_KIND.file || right.kind !== SCOPE_KIND.file) {
    return underKey(left.key, right.key) || underKey(right.key, left.key)
  }
  return left.key === right.key
}

/**
 * Index pairs of a single normalized scope that intersect each other. `orchestrate` uses
 * this to serialize items of one batch before any worker starts; a single writer's own
 * scope is allowed to overlap itself.
 */
export function findOverlaps(entries) {
  const pairs = []
  if (!Array.isArray(entries)) return pairs
  for (let left = 0; left < entries.length; left += 1) {
    for (let right = left + 1; right < entries.length; right += 1) {
      if (overlaps(entries[left], entries[right])) pairs.push([left, right])
    }
  }
  return pairs
}

/** Whether one normalized entry is a well-formed scope entry. */
export function isScopeEntry(value) {
  if (value === null || typeof value !== 'object') return false
  if (!isNonEmptyString(value.path) || !isNonEmptyString(value.key)) return false
  return (
    value.kind === SCOPE_KIND.file || value.kind === SCOPE_KIND.dir || value.kind === SCOPE_KIND.root
  )
}

/** Whether a value is a whole normalized scope, as returned by `normalizeScope`. */
export function isNormalizedScope(value) {
  return Array.isArray(value) && value.length > 0 && value.every(isScopeEntry)
}

/** Union of scope entry lists, normalized the same way `normalizeScope` normalizes. */
export function mergeScope(...lists) {
  const all = []
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (!isScopeEntry(entry)) continue
      all.push(entry)
    }
  }
  return Object.freeze(finalize(all))
}

/**
 * Whether a scope covers one path: the future "out-of-scope write" check needs the same
 * answer the lease table gives, without opening a lease.
 */
export function coversPath(entries, target, { cwd, caseInsensitive } = {}) {
  if (!isNormalizedScope(entries)) return false
  const normalized = normalizeScope([target], cwd, { caseInsensitive })
  if (!normalized.ok) return false
  const wanted = normalized.entries[0]
  return entries.some((entry) => entryContains(entry, wanted))
}

/** Human-readable scope, for prompts, notices and refusal messages. */
/**
 * Human-readable scope in the resolved locale.
 * @param {object[]} entries Normalized entries.
 * @param {unknown} [locale] Explicit locale.
 * @returns {string} Scope summary.
 */
export function describeScope(entries, locale) {
  if (!Array.isArray(entries) || entries.length === 0) return pickLocale(locale, '（未声明写作用域）', '(no write scope declared)')
  return entries
    .map((entry) => {
      if (entry.kind === SCOPE_KIND.root) return `${entry.path.replace(TRAILING_SLASHES, '')}/**`
      if (entry.kind === SCOPE_KIND.dir) return `${entry.path.replace(TRAILING_SLASHES, '')}/`
      return entry.path
    })
    .join(', ')
}
