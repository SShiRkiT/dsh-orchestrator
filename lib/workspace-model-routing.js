import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDelegatedChild } from './gate.js'
import { isEnglish, resolveLocale } from './locale.js'
import {
  WORKSPACE_MODEL_FILE, MAX_SCENARIO_ROUTING_ENTRIES, MAX_FALLBACK_ROUTES,
  INHERIT_AGENT_PRESET_SENTINEL, assertNonEmptyString as nonempty,
  parseFallbackRoute, parseFallbackRoutes, sanitizeFallbackRoutes,
  parseWorkspaceRoutingEntry, parseScenarioRoutingEntries,
  sanitizeScenarioRoutingEntries, parseWorkspaceRoutingConfig,
  parseWorkspaceRoutingResult,
} from './session-codecs.js'

export {
  WORKSPACE_MODEL_FILE, MAX_SCENARIO_ROUTING_ENTRIES, MAX_FALLBACK_ROUTES,
  parseFallbackRoute, parseFallbackRoutes, sanitizeFallbackRoutes,
  parseWorkspaceRoutingEntry, parseScenarioRoutingEntries,
  sanitizeScenarioRoutingEntries, parseWorkspaceRoutingConfig,
  parseWorkspaceRoutingResult,
}

/** @typedef {{ scenario: string, scenarioLabel?: string, provider: string, model: string, reasoningEffort?: string, agentPreset?: string }} Entry */
/** @typedef {{ enabled: boolean, entries: Entry[] }} Config */
/**
 * @typedef {Config & { sessionId: string, available: boolean, workspaceRoot: string,
 *   fileName: 'dsh-orchestrator-model.md', fileExists: boolean }} Result
 */
/** @typedef {{ ok: false, error: { code: string, message: string } }} Failure */
/** @typedef {ReturnType<typeof createWorkspaceModelRouting>} WorkspaceModelRouting */

/** @type {RegExp} Match the standalone model routing switch marker. */
export const WORKSPACE_MODEL_MARKER_RE = /^<!--\s*dsh-orchestrator-model:\s*enabled=(true|false)\s*-->$/m

const TABLE_HEADER = ['使用场景', 'provider', 'model', 'reasoning_effort']
const TABLE_HEADER_WITH_PRESET = [...TABLE_HEADER, 'agent_preset']
const TABLE_HEADER_EN = ['Scenario', 'provider', 'model', 'reasoning_effort']
const TABLE_HEADER_WITH_PRESET_EN = [...TABLE_HEADER_EN, 'agent_preset']
const RENAME_LOCK_CODES = new Set(['EACCES', 'EBUSY', 'EPERM'])

/**
 * A per-entry switch wins over the global switch; an unset entry follows the global one.
 * @param {{ enabled?: boolean } | null | undefined} entry
 * @param {boolean} [globalEnabled]
 * @returns {boolean}
 */
export function isScenarioEntryEnabled(entry, globalEnabled = true) {
  if (typeof entry?.enabled === 'boolean') return entry.enabled
  return globalEnabled !== false
}

/**
 * Resolve the fallback chain currently bound to a dispatch source. The caller passes
 * fresh configuration on every call, so edits take effect without rebinding the child.
 * Tiers: follow default (field omitted), custom chain (non-empty array, never appended
 * to defaults), or no fallback (explicit empty array).
 * @param {{ sourceKind?: 'default' | 'scenario' | 'ad-hoc', scenarioKey?: string,
 *   entries?: object[], defaultFallbackRoutes?: unknown, workerFallbackEnabled?: boolean }} [options]
 * @returns {{ enabled: boolean, mode: 'disabled' | 'default' | 'inherit' | 'custom' | 'none',
 *   routes: { provider: string, model: string, reasoningEffort?: string }[], matchedScenario: string | null }}
 */
export function resolveBoundFallbackChain({
  sourceKind = 'default', scenarioKey, entries = [], defaultFallbackRoutes = [], workerFallbackEnabled = false,
} = {}) {
  if (!workerFallbackEnabled) return { enabled: false, mode: 'disabled', routes: [], matchedScenario: null }
  if (sourceKind === 'ad-hoc') return { enabled: true, mode: 'none', routes: [], matchedScenario: null }
  if (sourceKind !== 'scenario') {
    return { enabled: true, mode: 'default', routes: sanitizeFallbackRoutes(defaultFallbackRoutes), matchedScenario: null }
  }
  const key = typeof scenarioKey === 'string' ? scenarioKey.trim() : ''
  const entry = key === '' || !Array.isArray(entries) ? undefined : entries.find((candidate) => {
    if (candidate === null || typeof candidate !== 'object') return false
    const scenario = typeof candidate.scenario === 'string' ? candidate.scenario.trim() : ''
    const label = typeof candidate.scenarioLabel === 'string' ? candidate.scenarioLabel.trim() : ''
    return scenario === key || label === key
  })
  if (entry === undefined) {
    return { enabled: true, mode: 'inherit', routes: sanitizeFallbackRoutes(defaultFallbackRoutes), matchedScenario: null }
  }
  const matchedScenario = entry.scenario
  if (!Array.isArray(entry.fallbackRoutes)) {
    // `undefined` follows the default chain; a damaged non-array value falls back to the same safe tier.
    return { enabled: true, mode: 'inherit', routes: sanitizeFallbackRoutes(defaultFallbackRoutes), matchedScenario }
  }
  if (entry.fallbackRoutes.length === 0) {
    return { enabled: true, mode: 'none', routes: [], matchedScenario }
  }
  return { enabled: true, mode: 'custom', routes: sanitizeFallbackRoutes(entry.fallbackRoutes), matchedScenario }
}

function escapeCell(value) {
  return value.replace(/[\\|\r\n\u2028\u2029]/g, (char) => {
    if (char === '\\' || char === '|') return '\\' + char
    return '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')
  })
}

function unescapeCell(value) {
  return value.replace(/\\([\\|]|u(?:000[ad]|202[89]))/g, (_, escape) => {
    return escape.length === 1 ? escape : String.fromCharCode(parseInt(escape.slice(1), 16))
  })
}

function codeCell(value) {
  const escaped = escapeCell(value)
  const fence = '`'.repeat(1 + Math.max(0, ...[...escaped.matchAll(/`+/g)].map(([run]) => run.length)))
  const pad = escaped.startsWith('`') || escaped.endsWith('`') ? ' ' : ''
  return fence + pad + escaped + pad + fence
}

function hasAnyAgentPreset(entries) {
  return Array.isArray(entries) && entries.some((entry) => typeof entry?.agentPreset === 'string' && entry.agentPreset.trim() !== '')
}

function formatAgentPresetCell(agentPreset) {
  const preset = typeof agentPreset === 'string' ? agentPreset.trim() : ''
  if (!preset) return '-'
  if (preset === INHERIT_AGENT_PRESET_SENTINEL || preset === 'inherit') return codeCell('inherit')
  return codeCell(preset)
}

function formatTable(entries, locale) {
  const withPreset = hasAnyAgentPreset(entries)
  const en = isEnglish(locale)
  const header = en
    ? (withPreset ? TABLE_HEADER_WITH_PRESET_EN : TABLE_HEADER_EN)
    : (withPreset ? TABLE_HEADER_WITH_PRESET : TABLE_HEADER)
  const rows = entries.map(({ scenario, provider, model, reasoningEffort, agentPreset }) => [
    escapeCell(scenario), codeCell(provider), codeCell(model),
    reasoningEffort ? codeCell(reasoningEffort) : '-',
    ...(withPreset ? [formatAgentPresetCell(agentPreset)] : []),
  ])
  return [header, header.map(() => '---'), ...rows]
    .map((row) => `| ${row.join(' | ')} |`)
    .join('\n')
}

/**
 * Render the workspace configuration as an editable Markdown document.
 * @param {Config} config
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string}
 */
export function formatWorkspaceModelFile(config, locale) {
  const { enabled, entries } = parseWorkspaceRoutingConfig(config)
  if (isEnglish(locale)) {
    return [
      `<!-- dsh-orchestrator-model: enabled=${enabled} -->`,
      '',
      '# Workspace Model Routing (dsh-orchestrator)',
      '',
      'When dispatch mode is enabled, the main agent may choose models from this table by task scenario. reasoning_effort may be left empty.',
      '',
      formatTable(entries, 'en'),
      '',
    ].join('\n')
  }
  return [
    `<!-- dsh-orchestrator-model: enabled=${enabled} -->`,
    '',
    '# 工作区级模型指定（dsh-orchestrator）',
    '',
    '调度开启时，主代理可按任务场景选用下表中的模型。推理强度可留空。',
    '',
    formatTable(entries, 'zh'),
    '',
  ].join('\n')
}

function splitTableRow(line) {
  const cells = []
  const row = line.trim()
  let start = 0
  for (let index = 0; index < row.length; index += 1) {
    if (row[index] === '\\' && /[\\|]/.test(row[index + 1] ?? '')) {
      index += 1
    } else if (row[index] === '|') {
      cells.push(row.slice(start, index).trim())
      start = index + 1
    }
  }
  if (!cells.length) return []
  if (row.startsWith('|')) cells.shift()
  if (start < row.length) cells.push(row.slice(start).trim())
  return cells
}

function codeValue(cell) {
  const span = /^(`+)([\s\S]*?)\1$/.exec(cell)
  return unescapeCell(span ? span[2].trim() : cell).trim()
}

/**
 * Read the switch and complete routes from generated or hand-written Markdown.
 * @param {string} content
 * @returns {Config}
 */
export function parseWorkspaceModelFile(content) {
  const source = content.replace(/^\uFEFF/, '')
  const marker = WORKSPACE_MODEL_MARKER_RE.exec(source)
  const rows = source.split(/\r\n?|\n/).map(splitTableRow)
  const separator = (row) => row.length >= 3 && row.every((cell) => /^:?-+:?$/.test(cell))
  const entries = []
  const headers = [TABLE_HEADER, TABLE_HEADER_WITH_PRESET, TABLE_HEADER_EN, TABLE_HEADER_WITH_PRESET_EN]
  const isHeader = (row) => headers.some((hdr) => row.length === hdr.length && hdr.every((cell, column) => cell === row[column]))
  for (const [index, row] of rows.entries()) {
    if (row.length < 3 || row.length > 5 || separator(row) ||
        (rows[index + 1] && separator(rows[index + 1])) ||
        isHeader(row)) continue
    const [scenario, provider, model, effort = '', preset = ''] = row
    const label = unescapeCell(scenario).replace(/[\r\n\u2028\u2029]/g, '').trim()
    const providerName = codeValue(provider)
    const modelName = codeValue(model)
    if (!label || !providerName || !modelName) continue
    const reasoningEffort = codeValue(effort)
    const rawPreset = codeValue(preset)
    const agentPreset = rawPreset === 'inherit' ? INHERIT_AGENT_PRESET_SENTINEL : rawPreset
    entries.push({
      scenario: label, provider: providerName, model: modelName,
      ...(reasoningEffort && reasoningEffort !== '-' && { reasoningEffort }),
      ...(agentPreset && agentPreset !== '-' && { agentPreset }),
    })
  }
  return { enabled: marker?.[1] !== 'false', entries }
}

/**
 * Describe workspace routes and their precedence to the main agent.
 * @param {Config | null | undefined} state
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string}
 */
export function formatWorkspaceRoutingPrompt(state, locale) {
  if (state?.enabled !== true || !Array.isArray(state?.entries)) return ''
  const entries = state.entries.filter((entry) =>
    entry !== null && typeof entry === 'object' && isScenarioEntryEnabled(entry, true))
  if (entries.length === 0) return ''
  const withPreset = hasAnyAgentPreset(entries)
  if (isEnglish(locale)) {
    return [
      'Workspace Model Routing (dsh-orchestrator-model.md)',
      '',
      'Select provider and model from this scenario table for delegate, orchestrate, and each stage, and for proactive model switches. Include reasoning_effort when listed.' +
        (withPreset ? ' Include agent_preset for the corresponding layer when listed.' : ''),
      'Explicit model instructions in the current user message take precedence over this table. When no scenario matches, omit routing parameters to use the default configuration.',
      '',
      formatTable(entries, 'en'),
    ].join('\n')
  }
  return [
    '工作区级模型指定（dsh-orchestrator-model.md）',
    '',
    '主代理按情形表为 delegate、orchestrate 和各 stage 选择 provider 和 model。主动换模同理。表中列出 reasoning_effort 时一并填入。' +
      (withPreset ? '表中列出 agent_preset 时一并填入对应层的 agent_preset 参数。' : ''),
    '当前用户消息显式指定的模型优先于本表。无匹配场景时，省略路由参数，使用默认配置。',
    '',
    formatTable(entries, 'zh'),
  ].join('\n')
}

/**
 * Describe the effective custom scenario routes for subagent dispatch.
 * @param {Config | null | undefined} state
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string}
 */
export function formatScenarioRoutingPrompt(state, locale) {
  if (state === null || typeof state !== 'object' || !Array.isArray(state.entries)) return ''
  // Per-entry switches win; an entry left unset follows the legacy global switch.
  const entries = state.entries.filter((entry) =>
    entry !== null && typeof entry === 'object' && isScenarioEntryEnabled(entry, state.enabled === true))
  if (entries.length === 0) return ''
  const withPreset = hasAnyAgentPreset(entries)
  if (isEnglish(locale)) {
    return [
      'Custom Scenario Subagent Model Routing (dsh-orchestrator)',
      '',
      'Select provider and model from this scenario table for delegate, orchestrate, and each stage, and for proactive model switches. Include reasoning_effort when listed.' +
        (withPreset ? ' Include agent_preset for the corresponding layer when listed.' : ''),
      'Explicit model instructions in the current user message take precedence over this table. When no scenario matches, omit routing parameters to use the default subagent configuration.',
      '',
      formatTable(entries, 'en'),
    ].join('\n')
  }
  return [
    '子代理自定义情形模型指定（dsh-orchestrator）',
    '',
    '主代理按情形表为 delegate、orchestrate 和各 stage 选择 provider 和 model。主动换模同理。表中列出 reasoning_effort 时一并填入。' +
      (withPreset ? '表中列出 agent_preset 时一并填入对应层的 agent_preset 参数。' : ''),
    '当前用户消息显式指定的模型优先于本表。无匹配场景时，省略路由参数，使用默认子代理配置。',
    '',
    formatTable(entries, 'zh'),
  ].join('\n')
}

/**
 * Create a synchronous prompt reader that reparses the file only after it changes.
 * @param {() => 'zh' | 'en'} [readLocale] Optional live locale reader.
 * @returns {(cwd: string | null | undefined) => string}
 */
export function createWorkspaceRoutingReader(readLocale = () => resolveLocale()) {
  const cache = new Map()
  return (cwd) => {
    if (typeof cwd !== 'string' || !cwd.trim()) return ''
    const filename = path.resolve(cwd, WORKSPACE_MODEL_FILE)
    const loc = resolveLocale(readLocale())
    try {
      const stat = fs.statSync(filename)
      if (stat.isFile()) {
        const previous = cache.get(filename)
        const { mtimeMs, size, ino, ctimeMs } = stat
        if (previous?.locale === loc && previous.mtimeMs === mtimeMs && previous.size === size &&
            previous.ino === ino && previous.ctimeMs === ctimeMs) return previous.prompt
        const prompt = formatWorkspaceRoutingPrompt(parseWorkspaceModelFile(fs.readFileSync(filename, 'utf8')), loc)
        cache.set(filename, { locale: loc, mtimeMs, size, ino, ctimeMs, prompt })
        return prompt
      }
    } catch {
      // This optional prompt must not prevent a model step when the file is unreadable.
    }
    cache.delete(filename)
    return ''
  }
}

function service(ctx, name) {
  try {
    return ctx?.get?.(name) ?? ctx?.[name]
  } catch {
    return undefined
  }
}

const isSessionId = (value) => typeof value === 'string' && value.trim() !== ''
const headerOf = (observation) => observation?.header ?? observation?.session?.header ?? observation?.session

function liveDirectory(service, session) {
  try {
    const value = service?.get?.(session)
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  } catch {
    return undefined
  }
}

function agentDirectory(agent, workingDirectory) {
  return liveDirectory(workingDirectory, agent?.session) ?? agent?.session?.header?.cwd
}

async function directoryOf(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return undefined
  try {
    const root = path.resolve(cwd)
    if ((await fs.promises.stat(root)).isDirectory()) return await fs.promises.realpath(root)
  } catch {
    // Stale session headers can point at deleted worktrees or missing drives.
  }
  return undefined
}

/**
 * Resolve the existing workspace directory of a live or historical session.
 * @param {object} ctx - Host session services.
 * @param {string} sessionId
 * @param {Function | { get?: Function }} [workingDirectory] - Optional live directory
 *   service; otherwise read from ctx.get('workingDirectory') ?? ctx.workingDirectory.
 * @returns {Promise<string | undefined>}
 */
export async function resolveSessionWorkspaceRoot(ctx, sessionId, workingDirectory) {
  const agents = service(ctx, 'agents')
  const sessions = service(ctx, 'sessions')
  const query = service(ctx, 'sessionQuery')
  const liveDirectoryService = workingDirectory ?? service(ctx, 'workingDirectory') ?? ctx?.workspaceDirectory
  const sources = [
    (id) => agents?.get?.(id),
    async (id) => ({ session: await sessions?.get?.(id) }),
    ...['observeSession', 'readSession'].filter((method) => typeof query?.[method] === 'function')
      .map((method) => async (id) => {
        const observation = await query[method](id)
        try {
          return { session: { header: headerOf(observation) } }
        } finally {
          observation?.[Symbol.dispose]?.()
        }
      }),
  ]
  if (typeof query?.inspectSession === 'function') {
    sources.push(async (id) => {
      let header
      const inspected = await query.inspectSession(id, (observation) => {
        header = headerOf(observation)
        return header
      })
      return { session: { header: header ?? headerOf(inspected) } }
    })
  }

  const seen = new Set()
  async function resolve(id) {
    if (!isSessionId(id) || seen.has(id)) return undefined
    seen.add(id)
    for (const lookup of sources) {
      let agent
      try {
        agent = await lookup(id)
      } catch {
        continue
      }
      const header = agent?.session?.header
      const rootId = header?.rootSessionId
      const child = isDelegatedChild(agent)
      const parent = child ? (rootId ?? header?.parentSession)
        : header?.delegationDepth === undefined ? rootId : undefined
      if (parent && parent !== id) {
        const root = await resolve(parent)
        if (root !== undefined) return root
      }
      const cwd = await directoryOf(agentDirectory(agent, liveDirectoryService))
      if (cwd !== undefined) return cwd
    }
    return undefined
  }
  return resolve(sessionId)
}

function failure(code, message) {
  return { ok: false, error: { code, message } }
}

function result(sessionId, workspaceRoot = '', state) {
  return {
    sessionId, available: workspaceRoot !== '', workspaceRoot, fileName: WORKSPACE_MODEL_FILE,
    fileExists: state !== undefined, enabled: state?.enabled ?? false, entries: state?.entries ?? [],
  }
}

async function readFileState(filename) {
  try {
    if (!(await fs.promises.stat(filename)).isFile()) {
      throw new Error('Workspace model routing path is not a regular file')
    }
    return parseWorkspaceModelFile(await fs.promises.readFile(filename, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return undefined
  }
}

async function renameWorkspaceFile(temporary, filename) {
  for (const retryDelay of [0, 20, 50]) {
    if (retryDelay) await delay(retryDelay)
    try {
      await fs.promises.rename(temporary, filename)
      return
    } catch (error) {
      if (process.platform !== 'win32' || !RENAME_LOCK_CODES.has(error?.code) || retryDelay === 50) {
        throw error
      }
      // Windows readers can briefly keep the destination locked. Keep the old file intact.
    }
  }
}

/**
 * Bind workspace model routing to session lookup and serialize writes per workspace.
 * @param {{ ctx?: object, logger?: { warn?: (message: string) => void },
 *   workingDirectory?: Function | { get?: Function } }} options
 * @param {Function | { get?: Function }} [options.workingDirectory] - Optional live
 *   working-directory service; otherwise read from the context service.
 * @returns {{ get: (sessionId: string) => Promise<Result | Failure>,
 *   set: (sessionId: string, config: Config) => Promise<Result | Failure>,
 *   promptForAgent: (agent: { session?: { header?: { cwd?: string } } }, workingDirectory?: Function | { get?: Function }) => string }}
 */
export function createWorkspaceModelRouting({ ctx, logger, workingDirectory } = {}) {
  const writes = new Map()
  const readPrompt = createWorkspaceRoutingReader()

  function fileFailure(code, error) {
    const message = error?.message || String(error)
    try { logger?.warn?.(`orchestrator: ${message}`) } catch { /* Diagnostics are optional. */ }
    return failure(code, message)
  }

  async function get(sessionId) {
    if (!isSessionId(sessionId)) return failure('INVALID_ARGUMENT', 'sessionId must be a non-empty string')
    const workspaceRoot = await resolveSessionWorkspaceRoot(ctx, sessionId, workingDirectory)
    if (!workspaceRoot) return result(sessionId)
    try {
      const state = await readFileState(path.join(workspaceRoot, WORKSPACE_MODEL_FILE))
      return result(sessionId, workspaceRoot, state)
    } catch (error) {
      return fileFailure('WORKSPACE_READ_FAILED', error)
    }
  }

  async function save(sessionId, workspaceRoot, config) {
    const filename = path.join(workspaceRoot, WORKSPACE_MODEL_FILE)
    const temporary = path.join(workspaceRoot, `.${WORKSPACE_MODEL_FILE}.${randomUUID()}.tmp`)
    try {
      if (!config.enabled) {
        const exists = await fs.promises.lstat(filename).catch((error) => {
          if (error?.code === 'ENOENT') return undefined
          throw error
        })
        if (!exists) return result(sessionId, workspaceRoot)
      }
      const content = formatWorkspaceModelFile(config)
      let created = false
      try {
        await fs.promises.writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' })
        created = true
        await renameWorkspaceFile(temporary, filename)
      } catch (error) {
        if (created || error?.code !== 'EEXIST') {
          await fs.promises.unlink(temporary).catch((cause) => {
            if (cause?.code !== 'ENOENT') fileFailure('WORKSPACE_CLEANUP_FAILED', cause)
          })
        }
        throw error
      }
      return result(sessionId, workspaceRoot, parseWorkspaceModelFile(content))
    } catch (error) {
      return fileFailure('WORKSPACE_WRITE_FAILED', error)
    }
  }

  async function set(sessionId, config) {
    let validated
    try {
      nonempty(sessionId, 'sessionId')
      validated = parseWorkspaceRoutingConfig(config)
    } catch (error) {
      return failure('INVALID_ARGUMENT', error.message)
    }
    const workspaceRoot = await resolveSessionWorkspaceRoot(ctx, sessionId, workingDirectory)
    if (!workspaceRoot) return failure('WORKSPACE_UNAVAILABLE', 'Session workspace is unavailable')
    const key = process.platform === 'win32' ? workspaceRoot.toLowerCase() : workspaceRoot
    const previous = writes.get(key)
    const pending = Promise.resolve(previous).then(() => save(sessionId, workspaceRoot, validated))
    writes.set(key, pending)
    try {
      return await pending
    } finally {
      if (writes.get(key) === pending) writes.delete(key)
    }
  }

  function promptForAgent(agent, explicitWorkingDirectory) {
    const serviceValue = explicitWorkingDirectory ?? workingDirectory ?? service(ctx, 'workingDirectory') ?? ctx?.workspaceDirectory
    return readPrompt(agentDirectory(agent, serviceValue))
  }

  return { get, set, promptForAgent }
}
