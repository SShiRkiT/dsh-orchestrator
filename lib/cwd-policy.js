/**
 * Cross-workspace dispatch cwd and write-scope authorization.
 *
 * The workspace root is always the implicit trust boundary. Paths outside it are
 * refused unless both their lexical spelling and their physical (symlink-resolved)
 * location fall under an explicitly authorized root. The three auditable sources are
 * workspace instruction files, genuine user messages, and host/plugin configuration.
 */

import fs from 'node:fs'
import path from 'node:path'
import { normalizeScope } from './write-scope.js'
import { WriteScopeError } from './write-scope-tool.js'

/** Stable reasons for a path-policy refusal. */
export const CWD_POLICY_CODES = Object.freeze({
  cwdOutside: 'cwd-outside-workspace',
  writeScopeOutside: 'write-scope-outside-workspace',
  workspaceRootMissing: 'workspace-root-missing',
})

const MAX_SYMLINK_DEPTH = 64
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/
const WILDCARD_CHARACTER = /[*?]/
const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/
const DRIVE_RELATIVE = /^[A-Za-z]:(?![\\/])/
const FORWARD_UNC_ABSOLUTE = /^\/\/[^/]+\/[^/]+/
const DECLARATION_KEY = /^(?:dsh-orchestrator\.allowedExternalCwdRoots|allowedExternalCwdRoots|允许外部目录|允许跨区目录)[\x60*_]*\s*[:：](.*)$/i
const HEADING = /^#{1,6}(?:\s|$)/
const URL_TOKEN = /\b(?![A-Za-z]:[\\/])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'\x60<>|，。；：、）】》]+/g
const USER_PATH_TOKEN = /@?(["'\x60])((?:[A-Za-z]:[\\/]|\\\\|\/)[^"'\x60\r\n]*?)\1|[A-Za-z]:[\\/][^\s"'\x60<>|，。；：、）】》]+|\\\\[^\s"'\x60<>|，。；：、）】》]+|(?<![A-Za-z0-9._~%\/\\-])\/(?:[^\s"'\x60<>|，。；：、）】》]+)/g

function nonemptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Resolve the current live working directory for a tool execution.
 *
 * A host-supplied resolver service is preferred over stale execution snapshots and
 * session headers. The fallback order is: injected resolver, exec.workingDirectory,
 * exec.cwd, agent.cwd, session.header.cwd, session.cwd.
 *
 * @param {object} exec - Tool execution context carrying the live agent session.
 * @param {((exec: object) => string | undefined) | { get?: (session: object) => string | undefined }} [resolveWorkingDirectory]
 *   Optional live lookup function or host workingDirectory service.
 * @returns {string | undefined} Trimmed absolute directory, or undefined when none is known.
 */
export function resolveLiveCwd(exec, resolveWorkingDirectory) {
  const candidates = []
  try {
    candidates.push(typeof resolveWorkingDirectory === 'function'
      ? resolveWorkingDirectory(exec)
      : resolveWorkingDirectory?.get?.(exec?.agent?.session))
  } catch {
    // A failed optional host lookup falls through to the next source.
  }
  try {
    candidates.push(exec?.workingDirectory?.get?.(exec?.agent?.session))
  } catch {
    // The execution context may expose a service that rejects foreign sessions.
  }
  candidates.push(
    exec?.cwd,
    exec?.agent?.cwd,
    exec?.agent?.session?.header?.cwd,
    exec?.agent?.session?.cwd,
  )
  for (const candidate of candidates) {
    const value = nonemptyString(candidate)
    if (value !== undefined) return value
  }
  return undefined
}

function isWindowsFlavoured(value) {
  return DRIVE_ABSOLUTE.test(value) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(value)
}

function isWindowsAbsolute(value) {
  return DRIVE_ABSOLUTE.test(value) || value.startsWith('\\\\') || FORWARD_UNC_ABSOLUTE.test(value)
}

/**
 * Purely lexical comparison key. Both separator styles are accepted; Windows paths
 * fold case even when inspected on a non-Windows host.
 */
function canonicalPath(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const text = value.trim().replace(/\\/g, '/')
  let root = ''
  let rest = ''
  if (/^[A-Za-z]:\//.test(text)) {
    root = text.slice(0, 2) + '/'
    rest = text.slice(3)
  } else if (text.startsWith('//')) {
    const parts = text.slice(2).split('/')
    const server = parts.shift()
    const share = parts.shift()
    if (!server || !share) return undefined
    root = '//' + server + '/' + share + '/'
    rest = parts.join('/')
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
  let canonical = root + segments.join('/')
  if (process.platform === 'win32' || isWindowsFlavoured(value)) canonical = canonical.toLowerCase()
  return canonical
}

function isFilesystemRoot(value) {
  const canonical = canonicalPath(value)
  if (!canonical) return false
  return canonical === '/' || /^[a-z]:\/$/.test(canonical) ||
    /^\/\/[^/]+\/[^/]+\/$/.test(canonical)
}

function withinCanonical(root, target) {
  if (!root || !target) return false
  if (target === root) return true
  const prefix = root.endsWith('/') ? root : root + '/'
  return target.startsWith(prefix)
}

function lstatSymlink(filename) {
  try {
    return fs.lstatSync(filename).isSymbolicLink() ? fs.readlinkSync(filename) : undefined
  } catch {
    return undefined
  }
}

function resolveExistingAncestor(current, original, seenLinks, depth) {
  for (;;) {
    try {
      const real = fs.realpathSync.native(current)
      return path.resolve(real, path.relative(current, original))
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      const link = lstatSymlink(current)
      if (link !== undefined) {
        // realpath cannot follow a dangling link. Resolve the link itself so a future
        // target outside the workspace is not mistaken for a missing lexical child.
        const key = process.platform === 'win32' ? current.toLowerCase() : current
        if (seenLinks.has(key) || depth >= MAX_SYMLINK_DEPTH) {
          const loop = new Error('Too many levels of symbolic links while resolving path')
          loop.code = 'ELOOP'
          throw loop
        }
        seenLinks.add(key)
        const remainder = path.relative(current, original)
        const next = path.resolve(path.dirname(current), link, remainder)
        return resolveExistingAncestor(next, next, seenLinks, depth + 1)
      }
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(original)
      current = parent
    }
  }
}

/**
 * Resolve the physical path of a file, including a path that does not exist yet.
 * Missing trailing segments are appended to the realpath of their nearest existing
 * ancestor. Existing and dangling symlinks/junctions are resolved before that join.
 *
 * @param {string} filename - Host absolute or relative path.
 * @returns {string} Native absolute path with symlinks resolved through the existing prefix.
 */
export function prospectiveRealpath(filename) {
  if (typeof filename !== 'string' || filename.trim() === '') {
    throw new TypeError('prospectiveRealpath requires a non-empty path string')
  }
  const resolved = path.resolve(filename)
  return resolveExistingAncestor(resolved, resolved, new Set(), 0)
}

/**
 * Whether target is root itself or lies below root, under both lexical and physical
 * containment. Windows paths are case-insensitive and both slash styles are accepted.
 *
 * @param {string} rootPath - Candidate authorized or workspace root.
 * @param {string} targetPath - Candidate target path.
 * @returns {boolean}
 */
export function isPathInside(rootPath, targetPath) {
  if (typeof rootPath !== 'string' || typeof targetPath !== 'string') return false
  const rootText = rootPath.trim()
  const targetText = targetPath.trim()
  const lexicalRoot = canonicalPath(rootText)
  const lexicalTarget = canonicalPath(targetText)
  if (!withinCanonical(lexicalRoot, lexicalTarget)) return false
  try {
    const physicalRoot = canonicalPath(prospectiveRealpath(rootText))
    const physicalTarget = canonicalPath(prospectiveRealpath(targetText))
    return withinCanonical(physicalRoot, physicalTarget)
  } catch {
    return false
  }
}

function stripWrappingQuotes(value) {
  let text = value.trim()
  for (;;) {
    if (text.length < 2) break
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' || first === "'" || first === '\x60') && last === first) {
      text = text.slice(1, -1).trim()
      continue
    }
    break
  }
  return text
}

function validateRootText(raw, { allowRelative = false } = {}) {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (text === '' || CONTROL_CHARACTER.test(text) || WILDCARD_CHARACTER.test(text) ||
      text.includes('~') || DRIVE_RELATIVE.test(text)) return undefined
  if (!allowRelative && !isWindowsAbsolute(text) && !text.startsWith('/')) return undefined
  return text
}

function normalizeExternalRoot(raw, workspaceRoot, { allowRelative = false, stripQuotes = false } = {}) {
  if (typeof raw !== 'string') return undefined
  const candidate = stripQuotes ? stripWrappingQuotes(raw) : raw.trim()
  const text = validateRootText(candidate, { allowRelative })
  if (text === undefined) return undefined
  let resolved
  if (isWindowsAbsolute(text)) {
    resolved = path.win32.resolve(text)
  } else if (text.startsWith('/')) {
    resolved = path.posix.resolve(text)
  } else if (allowRelative && typeof workspaceRoot === 'string' && workspaceRoot !== '') {
    resolved = path.resolve(workspaceRoot, text)
  } else {
    return undefined
  }
  if (!canonicalPath(resolved) || isFilesystemRoot(resolved)) return undefined
  return resolved
}

function pushUniqueRoot(roots, seen, root) {
  const key = canonicalPath(root)
  if (!key || seen.has(key)) return
  seen.add(key)
  roots.push(root)
}

function splitInlineList(text) {
  const parts = []
  let current = ''
  let quote
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (quote !== undefined) {
      current += character
      if (character === quote) quote = undefined
      continue
    }
    if (character === '"' || character === "'" || character === '\x60') {
      quote = character
      current += character
      continue
    }
    if (character === ',' || character === ';') {
      parts.push(current)
      current = ''
      continue
    }
    current += character
  }
  parts.push(current)
  return parts.map((part) => part.trim()).filter((part) => part !== '')
}

function declarationBody(line) {
  const normalized = line.replace(/^\uFEFF/, '').trimStart().replace(/^[#*\-\s\x60]+/u, '')
  return DECLARATION_KEY.exec(normalized)?.[1]
}

function jsonArrayClosed(text) {
  let depth = 0
  let inString = false
  let escaped = false
  for (const character of text) {
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
    } else if (character === '"') {
      inString = true
    } else if (character === '[' || character === '{') {
      depth += 1
    } else if (character === ']' || character === '}') {
      depth -= 1
      if (depth <= 0) return true
    }
  }
  return false
}

function parseAgentsRoots(content, workspaceRoot) {
  const roots = []
  const seen = new Set()
  const add = (raw) => {
    const normalized = normalizeExternalRoot(raw, workspaceRoot, {
      allowRelative: true,
      stripQuotes: true,
    })
    if (normalized !== undefined) pushUniqueRoot(roots, seen, normalized)
  }
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/)
  let index = 0
  while (index < lines.length) {
    const body = declarationBody(lines[index])
    if (body === undefined) {
      index += 1
      continue
    }
    const inline = body.trim()
    let next = index + 1
    if (inline.startsWith('[')) {
      let json = inline
      if (json.length >= 2 && json[0] === '\x60' && json[json.length - 1] === '\x60') {
        json = json.slice(1, -1).trim()
      }
      let extraLines = 0
      while (!jsonArrayClosed(json) && index + extraLines + 1 < lines.length) {
        const following = lines[index + extraLines + 1]
        if (following.trim() === '' || declarationBody(following) !== undefined) break
        extraLines += 1
        json += '\n' + following
      }
      next += extraLines
      try {
        const parsed = JSON.parse(json)
        if (Array.isArray(parsed)) {
          for (const value of parsed) if (typeof value === 'string') add(value)
        }
      } catch {
        // A malformed explicit declaration grants nothing.
      }
    } else if (inline !== '') {
      for (const token of splitInlineList(inline)) add(token)
    }
    while (next < lines.length) {
      const line = lines[next]
      const trimmed = line.trim()
      if (trimmed === '' || HEADING.test(trimmed) || declarationBody(line) !== undefined) break
      const listItem = /^\s*[-*]\s+(.+)$/u.exec(line)
      if (listItem !== null) {
        for (const token of splitInlineList(listItem[1].trim())) add(token)
        next += 1
        continue
      }
      if (/^\s+\S/.test(line)) {
        add(trimmed)
        next += 1
        continue
      }
      break
    }
    index = next
  }
  return roots
}

/**
 * Read explicit external-root declarations from root AGENTS.md and AGENTS.local.md.
 * Only regular files whose physical location stays inside the workspace are read.
 * Ordinary prose that merely mentions a path is never treated as an authorization.
 *
 * Supported declarations (case-insensitive key, at line start after list/heading or
 * backtick decoration): allowedExternalCwdRoots, dsh-orchestrator.allowedExternalCwdRoots,
 * 允许外部目录, 允许跨区目录. Values may be inline comma/semicolon lists, a JSON array,
 * or a following contiguous list/indented block of paths.
 *
 * @param {string} workspaceRoot - Workspace directory.
 * @returns {string[]} Deduplicated, lexically normalized absolute authorization roots.
 */
export function readAgentsExternalRoots(workspaceRoot) {
  const root = nonemptyString(workspaceRoot)
  if (root === undefined || (!path.isAbsolute(root) && !isWindowsAbsolute(root))) return []
  let workspace
  try {
    workspace = path.resolve(root)
  } catch {
    return []
  }
  const roots = []
  const seen = new Set()
  for (const name of ['AGENTS.md', 'AGENTS.local.md']) {
    const filename = path.join(workspace, name)
    try {
      const stat = fs.statSync(filename)
      if (!stat.isFile() || !isPathInside(workspace, filename)) continue
      const content = fs.readFileSync(filename, 'utf8')
      for (const declared of parseAgentsRoots(content, workspace)) {
        pushUniqueRoot(roots, seen, declared)
      }
    } catch {
      // Missing, unreadable, linked outside, or non-file instructions grant nothing.
    }
  }
  return roots
}

function trustedMessageText(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return undefined
  if (message.role !== 'user') return undefined
  const source = message.source
  if (source != null) {
    if (typeof source !== 'object' || Array.isArray(source)) return undefined
    if (source.form === 'notice' || source.kind !== 'user') return undefined
  }
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const fragments = []
    for (const fragment of content) {
      if (typeof fragment === 'string') fragments.push(fragment)
      else if (fragment !== null && typeof fragment === 'object' &&
        fragment.type === 'text' && typeof fragment.text === 'string') fragments.push(fragment.text)
    }
    return fragments.join('\n')
  }
  if (content !== null && typeof content === 'object' &&
      content.type === 'text' && typeof content.text === 'string') return content.text
  return undefined
}

function stripSystemReminders(text) {
  const tags = /<(\/?)system-reminder(?:\s[^<>]*?)?>/gi
  let output = ''
  let segmentStart = 0
  let depth = 0
  let match
  while ((match = tags.exec(text)) !== null) {
    if (depth === 0) output += text.slice(segmentStart, match.index)
    if (match[1] === '/') {
      if (depth > 0) depth -= 1
    } else {
      depth += 1
    }
    segmentStart = tags.lastIndex
  }
  if (depth === 0) output += text.slice(segmentStart)
  return output
}

function normalizeUserRoot(raw) {
  const text = raw.trim()
  const validated = validateRootText(text, { allowRelative: false })
  if (validated === undefined || !isWindowsAbsolute(validated) && !validated.startsWith('/')) {
    return undefined
  }
  const resolved = isWindowsAbsolute(validated)
    ? path.win32.resolve(validated)
    : path.posix.resolve(validated)
  if (!canonicalPath(resolved) || isFilesystemRoot(resolved)) return undefined
  return resolved
}

/**
 * Extract explicitly mentioned absolute paths from genuine user messages only.
 * Non-human roles/sources, notice-form sources, and everything inside
 * <system-reminder> blocks are ignored so tool/runtime text cannot grant access.
 * URLs and filesystem roots are rejected. The mentioned path itself is the boundary;
 * it is never widened to its parent directory.
 *
 * @param {Array<object>} messages - Conversation messages.
 * @returns {string[]} Deduplicated absolute paths mentioned by trusted user input.
 */
export function extractTrustedUserExternalPaths(messages) {
  if (!Array.isArray(messages)) return []
  const roots = []
  const seen = new Set()
  for (const message of messages) {
    const text = trustedMessageText(message)
    if (text === undefined) continue
    const cleaned = stripSystemReminders(text).replace(URL_TOKEN, ' ')
    USER_PATH_TOKEN.lastIndex = 0
    let match
    while ((match = USER_PATH_TOKEN.exec(cleaned)) !== null) {
      const raw = match[2] !== undefined ? match[2] : match[0]
      const normalized = normalizeUserRoot(raw)
      if (normalized !== undefined) pushUniqueRoot(roots, seen, normalized)
    }
  }
  return roots
}

/**
 * Normalize the plugin's allowedExternalCwdRoots configuration. Invalid entries are
 * ignored: only absolute, non-root paths without wildcards, tilde expansion, or
 * control characters survive. Relative entries are rejected rather than guessed.
 *
 * @param {unknown} configuredRoots - Configured array of external roots.
 * @returns {string[]} Deduplicated absolute roots in native path form.
 */
export function normalizeConfiguredExternalRoots(configuredRoots) {
  if (!Array.isArray(configuredRoots)) return []
  const roots = []
  const seen = new Set()
  for (const raw of configuredRoots) {
    if (typeof raw !== 'string') continue
    const normalized = normalizeExternalRoot(raw, undefined, { allowRelative: false })
    if (normalized !== undefined) pushUniqueRoot(roots, seen, normalized)
  }
  return roots
}

function normalizedProvidedRoots(values) {
  if (!Array.isArray(values)) return []
  const roots = []
  const seen = new Set()
  for (const value of values) {
    if (typeof value !== 'string') continue
    const normalized = normalizeExternalRoot(value, undefined, { allowRelative: false })
    if (normalized !== undefined) pushUniqueRoot(roots, seen, normalized)
  }
  return roots
}

function collectAuthorizationSources({ workspaceRoot, configuredRoots, userMessages,
  hostApprovedRoots, agentsExternalRoots }) {
  const agents = agentsExternalRoots ?? readAgentsExternalRoots(workspaceRoot)
  return [
    { name: 'agents', roots: normalizedProvidedRoots(agents) },
    { name: 'user-message', roots: extractTrustedUserExternalPaths(userMessages) },
    { name: 'host-approved', roots: normalizeConfiguredExternalRoots(hostApprovedRoots) },
    { name: 'configured', roots: normalizeConfiguredExternalRoots(configuredRoots) },
  ].filter((source) => source.roots.length > 0)
}

function matchingSources(sources, candidate) {
  return sources
    .filter((source) => source.roots.some((root) => isPathInside(root, candidate)))
    .map((source) => source.name)
}

function resolveTargetPath(value, workspaceRoot) {
  const text = nonemptyString(value)
  if (text === undefined) return undefined
  return path.resolve(workspaceRoot, text)
}

/**
 * @typedef {object} DispatchPathAuthorization
 * @property {true} ok
 * @property {string | null} workspaceRoot - Normalized workspace root, or null when absent.
 * @property {string | null} targetCwd - Normalized dispatch directory, or null when omitted.
 * @property {boolean} authorizedExternal - Whether at least one external path used an explicit grant.
 * @property {string[]} matchedSources - Sources used: agents, user-message, host-approved, configured.
 */

/**
 * Assert that a dispatch cwd and every declared write-scope target stay in the
 * workspace, or are covered by an explicit external authorization. Each path is checked
 * both lexically and after prospective symlink resolution. Absent workspaceRoot keeps
 * the legacy permissive contract for callers that have not adopted workspace policy.
 *
 * @param {object} input
 * @param {string | null | undefined} input.workspaceRoot - Session workspace root.
 * @param {string | null | undefined} [input.targetCwd] - Requested dispatch directory.
 * @param {Array<string | { path: string, kind?: string }>} [input.writeScopeEntries]
 *   Raw or normalizeScope-produced write-scope entries.
 * @param {unknown} [input.configuredRoots] - Plugin allowedExternalCwdRoots value.
 * @param {unknown} [input.userMessages] - Conversation messages for trusted-user extraction.
 * @param {unknown} [input.hostApprovedRoots] - Roots explicitly approved by the host.
 * @param {string[] | undefined} [input.agentsExternalRoots] - Pre-read AGENTS roots; falsey
 *   absence falls back to reading workspace instruction files.
 * @param {string} [input.tool] - Tool label used in refusal messages.
 * @returns {DispatchPathAuthorization}
 * @throws {WriteScopeError} For an invalid workspace root, unauthorized cwd, or scope escape.
 */
export function assertDispatchPathsAllowed({
  workspaceRoot,
  targetCwd,
  writeScopeEntries = [],
  configuredRoots = [],
  userMessages = [],
  hostApprovedRoots = [],
  agentsExternalRoots,
  tool = '工具',
}) {
  if (workspaceRoot === undefined || workspaceRoot === null || workspaceRoot === '') {
    return {
      ok: true,
      workspaceRoot: null,
      targetCwd: targetCwd ?? null,
      authorizedExternal: false,
      matchedSources: [],
    }
  }
  if (typeof workspaceRoot !== 'string' || CONTROL_CHARACTER.test(workspaceRoot) ||
      !path.isAbsolute(workspaceRoot)) {
    throw new WriteScopeError(
      CWD_POLICY_CODES.workspaceRootMissing,
      workspaceRoot + ' 不是有效的绝对工作区路径，无法校验派发路径。',
    )
  }
  const root = path.resolve(workspaceRoot)
  const sources = collectAuthorizationSources({
    workspaceRoot: root,
    configuredRoots,
    userMessages,
    hostApprovedRoots,
    agentsExternalRoots,
  })
  const matched = new Set()
  let authorizedExternal = false
  const externalAllowed = (candidate) => {
    const names = matchingSources(sources, candidate)
    if (names.length === 0) return false
    authorizedExternal = true
    for (const name of names) matched.add(name)
    return true
  }

  const requestedCwd = nonemptyString(targetCwd)
  let resolvedTarget = null
  if (requestedCwd !== undefined) {
    resolvedTarget = resolveTargetPath(requestedCwd, root)
    if (!isPathInside(root, resolvedTarget) && !externalAllowed(resolvedTarget)) {
      throw new WriteScopeError(
        CWD_POLICY_CODES.cwdOutside,
        tool + ' 的执行目录超出会话工作区，且未获外部路径授权：' + resolvedTarget +
          '（工作区：' + root + '）。',
        { path: resolvedTarget, workspaceRoot: root, reason: CWD_POLICY_CODES.cwdOutside },
      )
    }
  }

  const effectiveBase = resolvedTarget ?? root
  const outsidePaths = []
  const entries = Array.isArray(writeScopeEntries) ? writeScopeEntries : []
  for (const item of entries) {
    const raw = typeof item === 'string' ? item : item?.path
    if (typeof raw !== 'string' || raw.trim() === '') {
      const invalid = typeof raw === 'string' ? raw : String(raw)
      outsidePaths.push(invalid)
      continue
    }
    let candidate
    try {
      const normalized = normalizeScope([raw], effectiveBase)
      candidate = normalized.ok && normalized.entries.length > 0 ? normalized.entries[0].path : undefined
    } catch {
      candidate = undefined
    }
    if (typeof candidate !== 'string') {
      outsidePaths.push(raw)
      continue
    }
    if (!isPathInside(root, candidate) && !externalAllowed(candidate)) {
      if (!outsidePaths.includes(candidate)) outsidePaths.push(candidate)
    }
  }
  if (outsidePaths.length > 0) {
    throw new WriteScopeError(
      CWD_POLICY_CODES.writeScopeOutside,
      tool + ' 的写作用域超出会话工作区，且未获外部路径授权：' + outsidePaths.join('、') +
        '（工作区：' + root + '）。',
      { paths: outsidePaths, workspaceRoot: root },
    )
  }
  return {
    ok: true,
    workspaceRoot: root,
    targetCwd: resolvedTarget,
    authorizedExternal,
    matchedSources: [...matched],
  }
}
