/**
 * Shared session RPC codecs, configuration defaults and route parsers.
 *
 * This is a zero-dependency ESM leaf: no imports, no Node.js or DOM globals, no I/O.
 * Server modules import and re-export these definitions, while scripts/build-client.mjs
 * inlines the region between the two inline markers into the generated Web client
 * factory, so both ends validate one wire contract with a single implementation.
 *
 * Keep the marked region self-contained: plain declarations only, no top-level
 * import/export, and the single export list lives after the end marker for Node.
 */

// @client-inline-begin
/** Supervision interval bounds and schema default; `key` is the host config field. */
const INTERVAL = Object.freeze({ key: 'superviseIntervalSeconds', min: 10, max: 86400, fallback: 600 })
/** Child idle timeout bounds and schema default; `key` is the host config field. */
const IDLE = Object.freeze({ key: 'childIdleTimeoutMinutes', min: 0, max: 525600, fallback: 5 })
/** Supervision notice cap bounds, unlimited switch and schema default. */
const PATROL_COUNT = Object.freeze({
  key: 'superviseMaxNoticesPerChild',
  unlimitedKey: 'superviseUnlimited',
  min: 0,
  max: 20,
  fallback: 3,
})
/** Supervision live thinking summary switch and worst-case token cap. */
const REASONING_SUMMARY = Object.freeze({
  enabledKey: 'superviseReasoningSummaryEnabled',
  key: 'superviseReasoningSummaryMaxTokens',
  min: 1,
  max: 2000,
  fallback: 200,
})
/** Same-model retry attempt bounds and schema default; `key` is the host config field. */
const AUTO_RETRY_MAX_ATTEMPTS = Object.freeze({ key: 'autoRetryMaxAttempts', min: 0, max: 3, fallback: 2 })
/** Accepted child reuse policies, in the canonical order used by error messages. */
const REUSE_POLICIES = Object.freeze(['strict', 'adaptive', 'independent'])
/** Accepted worker fallback modes. */
const FALLBACK_MODES = Object.freeze(['manual', 'auto'])
/** Frozen policy defaults shared by session config snapshots and the host schema. */
const POLICY_DEFAULTS = Object.freeze({
  mainAgentCollaborationEnabled: false,
  childReusePolicy: 'adaptive',
  childIdleTimeoutMinutes: IDLE.fallback,
  deleteWorktreeAfterMerge: false,
})
/** Frozen recovery defaults shared by session config snapshots and the host schema. */
const RECOVERY_DEFAULTS = Object.freeze({
  autoRetryEnabled: true,
  autoRetryMaxAttempts: AUTO_RETRY_MAX_ATTEMPTS.fallback,
  workerFallbackEnabled: false,
  workerFallbackMode: 'manual',
  workerFallbackRoutes: Object.freeze([]),
})
/** Every session config default in canonical field order; nested shared arrays stay frozen. */
const CONFIG_DEFAULTS = Object.freeze({
  ...POLICY_DEFAULTS,
  ...RECOVERY_DEFAULTS,
  enabled: true,
  worktreeIsolationEnabled: true,
  peerReadOnlyConsultEnabled: false,
  delegateInheritContextEnabled: false,
  immediateConfigApply: false,
  workerRoute: null,
  workerAgentPreset: '',
  scenarioRoutingEnabled: false,
  scenarioRoutingEntries: Object.freeze([]),
  superviseIntervalSeconds: INTERVAL.fallback,
  superviseMaxNoticesPerChild: PATROL_COUNT.fallback,
  superviseUnlimited: false,
  superviseReasoningSummaryEnabled: false,
  superviseReasoningSummaryMaxTokens: REASONING_SUMMARY.fallback,
  allowedTools: Object.freeze([]),
})
/** The 24 session config field names in canonical order. */
const CONFIG_FIELDS = Object.freeze(Object.keys(CONFIG_DEFAULTS))

/** @type {'dsh-orchestrator-model.md'} Workspace-relative model routing file name. */
const WORKSPACE_MODEL_FILE = 'dsh-orchestrator-model.md'
/** Maximum workspace scenario routing entries accepted by configuration writes. */
const MAX_WORKSPACE_ENTRIES = 64
/** Routing export name kept for existing callers; same value as {@link MAX_WORKSPACE_ENTRIES}. */
const MAX_SCENARIO_ROUTING_ENTRIES = MAX_WORKSPACE_ENTRIES
/** Maximum routes accepted in one bound fallback chain. */
const MAX_FALLBACK_ROUTES = 16
/** Sentinel value meaning a scenario or call explicitly inherits the main agent's preset. */
const INHERIT_AGENT_PRESET_SENTINEL = '__inherit__'
/** Host config field that stores the worker agent preset. */
const WORKER_AGENT_PRESET_KEY = 'workerAgentPreset'
/** Package name carried by every session tools Remote descriptor. */
const SESSION_TOOLS_PACKAGE = '@sshirkit/dsh-orchestrator'
/** Remote service namespace shared by descriptors and the host mount. */
const SESSION_TOOLS_NAMESPACE = 'orchestratorSession'
/** Method name of the global tool catalog Remote. */
const TOOL_CATALOG_METHOD = 'getToolCatalog'
/** Method name of the read-only session governance Remote. */
const SESSION_GOVERNANCE_METHOD = 'getSessionGovernance'
/** Method name for syncing the browser's active display locale to the host plugin. */
const CLIENT_LOCALE_METHOD = 'setClientLocale'

/**
 * Whether `value` is a plain object: its prototype is `Object.prototype` or `null`.
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  const prototype = value !== null && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined
  return prototype === Object.prototype || prototype === null
}

/**
 * Require a non-blank string and return it untouched, without trimming.
 * @param {unknown} value
 * @param {string} field Error-message prefix.
 * @returns {string}
 */
function assertNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${field} must be a non-empty string`)
  }
  return value
}

/**
 * Validate an allowed-tools list: non-empty strings, de-duplicated in first-seen order.
 * @param {unknown} value
 * @returns {string[]}
 */
function parseToolNames(value) {
  if (!Array.isArray(value)) throw new TypeError('allowedTools must be an array')
  const names = new Set()
  for (const name of value) names.add(assertNonEmptyString(name, 'tool name'))
  return [...names]
}

/**
 * Normalize a reasoning-effort value from legacy config or a per-call override.
 *
 * Strings are trimmed. Blank values and the case-insensitive legacy value `off` mean
 * `unset` and become `undefined`, so historical presets never leak an unsupported
 * `reasoningEffort: 'off'` into a DSH 0.3.0 route. Any other string keeps its original
 * casing and is returned trimmed.
 *
 * @param {unknown} value - Raw effort value.
 * @returns {string | undefined} The trimmed effort, or `undefined` when unset.
 */
function normalizeReasoningEffort(value) {
  if (typeof value !== 'string') return undefined
  const effort = value.trim()
  if (effort === '' || effort.toLowerCase() === 'off') return undefined
  return effort
}

/**
 * Strip line separators from a scenario or label, then trim the result.
 * @param {string} scenario
 * @returns {string}
 */
function cleanWorkspaceScenario(scenario) {
  return scenario.replace(/[\r\n\u2028\u2029]/g, '').trim()
}

/** Build a boolean field parser with the canonical type error. */
const parseBoolean = (field) => (value) => {
  if (typeof value !== 'boolean') throw new TypeError(`${field} must be a boolean`)
  return value
}

/** Build an integer range parser with the canonical range error. */
const parseIntegerInRange = (field, min, max) => (value) => {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${field} must be an integer in ${min}..${max}`)
  }
  return value
}

/** Build an enum parser that reports the supplied canonical message. */
const parseEnum = (allowed, message) => (value) => {
  if (!allowed.includes(value)) throw new TypeError(message)
  return value
}

/**
 * Validate and normalize a per-session worker route.
 * Only `{ provider, model, reasoningEffort? }` or `null` is accepted; a blank or
 * legacy `off` effort is omitted and the result is always a fresh object.
 * @param {unknown} value
 * @param {string} field Error-message prefix.
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | null}
 */
function parseSessionRoute(value, field) {
  if (value === null) return null
  if (!isPlainObject(value) || !Object.hasOwn(value, 'provider') || !Object.hasOwn(value, 'model') ||
      Object.keys(value).some((key) => !['provider', 'model', 'reasoningEffort'].includes(key))) {
    throw new TypeError(`${field} must be a route with provider, model and optional reasoningEffort, or null`)
  }
  const provider = assertNonEmptyString(value.provider, `${field}.provider`).trim()
  const model = assertNonEmptyString(value.model, `${field}.model`).trim()
  if (Object.hasOwn(value, 'reasoningEffort') && typeof value.reasoningEffort !== 'string') {
    throw new TypeError(`${field}.reasoningEffort must be a string`)
  }
  const reasoningEffort = normalizeReasoningEffort(value.reasoningEffort)
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
}

/**
 * Declarative field parser table — single source of truth for session config validation.
 * Keys follow {@link CONFIG_FIELDS} order so every enumeration of the contract agrees.
 */
const SESSION_CONFIG_PARSERS = Object.freeze({
  mainAgentCollaborationEnabled: parseBoolean('mainAgentCollaborationEnabled'),
  childReusePolicy: parseEnum(REUSE_POLICIES, 'childReusePolicy must be strict, adaptive or independent'),
  childIdleTimeoutMinutes: parseIntegerInRange(IDLE.key, IDLE.min, IDLE.max),
  deleteWorktreeAfterMerge: parseBoolean('deleteWorktreeAfterMerge'),
  autoRetryEnabled: parseBoolean('autoRetryEnabled'),
  autoRetryMaxAttempts: parseIntegerInRange(AUTO_RETRY_MAX_ATTEMPTS.key, AUTO_RETRY_MAX_ATTEMPTS.min, AUTO_RETRY_MAX_ATTEMPTS.max),
  workerFallbackEnabled: parseBoolean('workerFallbackEnabled'),
  workerFallbackMode: parseEnum(FALLBACK_MODES, 'workerFallbackMode must be manual or auto'),
  workerFallbackRoutes: (value) => parseFallbackRoutes(value, 'workerFallbackRoutes'),
  enabled: parseBoolean('enabled'),
  worktreeIsolationEnabled: parseBoolean('worktreeIsolationEnabled'),
  peerReadOnlyConsultEnabled: parseBoolean('peerReadOnlyConsultEnabled'),
  delegateInheritContextEnabled: parseBoolean('delegateInheritContextEnabled'),
  immediateConfigApply: parseBoolean('immediateConfigApply'),
  workerRoute: (value) => parseSessionRoute(value, 'workerRoute'),
  workerAgentPreset: (value) => {
    if (typeof value !== 'string') throw new TypeError('workerAgentPreset must be a string')
    return value.trim()
  },
  scenarioRoutingEnabled: parseBoolean('scenarioRoutingEnabled'),
  scenarioRoutingEntries: (value) => parseScenarioRoutingEntries(value),
  superviseIntervalSeconds: parseIntegerInRange(INTERVAL.key, INTERVAL.min, INTERVAL.max),
  superviseMaxNoticesPerChild: parseIntegerInRange(PATROL_COUNT.key, PATROL_COUNT.min, PATROL_COUNT.max),
  superviseUnlimited: parseBoolean('superviseUnlimited'),
  superviseReasoningSummaryEnabled: parseBoolean('superviseReasoningSummaryEnabled'),
  superviseReasoningSummaryMaxTokens: parseIntegerInRange(REASONING_SUMMARY.key, REASONING_SUMMARY.min, REASONING_SUMMARY.max),
  allowedTools: parseToolNames,
})

/**
 * Table-driven session config patch parser.
 * @param {unknown} value
 * Retired `readOnlyEnabled` is always ignored so older stored rows and plugin configs load cleanly.
 * @param {{ ignoreUnknown?: boolean }} [options] Set `ignoreUnknown: true` to skip other fields without a parser; the default rejects them.
 * @returns {Partial<typeof CONFIG_DEFAULTS>}
 */
function parseSessionConfigPatch(value, { ignoreUnknown = false } = {}) {
  if (!isPlainObject(value)) throw new TypeError('config must be an object')
  const patch = {}
  for (const [key, item] of Object.entries(value)) {
    if (key === 'readOnlyEnabled') continue
    const parser = Object.hasOwn(SESSION_CONFIG_PARSERS, key) ? SESSION_CONFIG_PARSERS[key] : null
    if (!parser) {
      if (ignoreUnknown) continue
      throw new TypeError(`unknown config field: ${key}`)
    }
    patch[key] = parser(item)
  }
  return patch
}

/**
 * Exact own string-keyed fields of a plain record; extra, missing or inherited keys fail.
 * @param {unknown} value
 * @param {string[]} required
 * @param {string[]} [allowed]
 * @returns {boolean}
 */
function hasFields(value, required, allowed = required) {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return (prototype === Object.prototype || prototype === null) &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Reflect.ownKeys(value).every((key) => allowed.includes(key))
}

/**
 * Validate and normalize one fallback model route.
 * Only `{ provider, model, reasoningEffort? }` is accepted. A blank effort or
 * case-insensitive `off` means `use the provider default` and is omitted.
 * @param {unknown} value
 * @param {string} [field] Error-message prefix.
 * @returns {{ provider: string, model: string, reasoningEffort?: string }}
 */
function parseFallbackRoute(value, field = 'fallbackRoute') {
  if (!hasFields(value, ['provider', 'model'], ['provider', 'model', 'reasoningEffort'])) {
    throw new TypeError(`${field} expects provider, model and optional reasoningEffort`)
  }
  const route = {
    provider: assertNonEmptyString(value.provider, `${field}.provider`).trim(),
    model: assertNonEmptyString(value.model, `${field}.model`).trim(),
  }
  if (Object.hasOwn(value, 'reasoningEffort') && value.reasoningEffort !== undefined) {
    if (typeof value.reasoningEffort !== 'string') {
      throw new TypeError(`${field}.reasoningEffort must be a string`)
    }
    const effort = value.reasoningEffort.trim()
    if (effort && effort.toLowerCase() !== 'off') route.reasoningEffort = effort
  }
  return route
}

/**
 * Validate an ordered fallback chain. Empty arrays are valid (explicitly no fallback).
 * @param {unknown} value
 * @param {string} [field] Error-message prefix.
 * @returns {{ provider: string, model: string, reasoningEffort?: string }[]}
 */
function parseFallbackRoutes(value, field = 'fallbackRoutes') {
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`)
  if (value.length > MAX_FALLBACK_ROUTES) {
    throw new TypeError(`${field} must contain at most ${MAX_FALLBACK_ROUTES} routes`)
  }
  return Array.from(value, (item, index) => parseFallbackRoute(item, `${field}[${index}]`))
}

/**
 * Tolerantly read a fallback chain from possibly damaged persisted configuration.
 * Invalid entries are skipped; at most {@link MAX_FALLBACK_ROUTES} routes are kept.
 * @param {unknown} value
 * @returns {{ provider: string, model: string, reasoningEffort?: string }[]}
 */
function sanitizeFallbackRoutes(value) {
  if (!Array.isArray(value)) return []
  const routes = []
  for (const [index, item] of value.entries()) {
    try {
      routes.push(parseFallbackRoute(item, `fallbackRoutes[${index}]`))
    } catch {
      // A malformed fallback route must not disable the rest of the chain.
    }
    if (routes.length === MAX_FALLBACK_ROUTES) break
  }
  return routes
}

const REQUIRED_ENTRY_FIELDS = ['scenario', 'provider', 'model']
const ENTRY_FIELDS = [...REQUIRED_ENTRY_FIELDS, 'reasoningEffort', 'agentPreset', 'scenarioLabel', 'enabled', 'fallbackRoutes']
const RESULT_FIELDS = [
  'sessionId', 'available', 'workspaceRoot', 'fileName', 'fileExists', 'enabled', 'entries',
]

/**
 * Validate and normalize a single workspace model route.
 * @param {unknown} value
 * @returns {{ scenario: string, scenarioLabel?: string, provider: string, model: string, reasoningEffort?: string, agentPreset?: string, enabled?: boolean, fallbackRoutes?: { provider: string, model: string, reasoningEffort?: string }[] }}
 */
function parseWorkspaceRoutingEntry(value) {
  if (!hasFields(value, REQUIRED_ENTRY_FIELDS, ENTRY_FIELDS)) {
    throw new TypeError('expected scenario, provider, model and optional reasoningEffort, agentPreset, scenarioLabel, enabled, fallbackRoutes')
  }
  const scenario = typeof value.scenario === 'string' ? cleanWorkspaceScenario(value.scenario) : value.scenario
  const entry = {
    scenario: assertNonEmptyString(scenario, 'scenario').trim(),
    provider: assertNonEmptyString(value.provider, 'provider').trim(),
    model: assertNonEmptyString(value.model, 'model').trim(),
  }
  if (Object.hasOwn(value, 'reasoningEffort')) {
    if (typeof value.reasoningEffort !== 'string') {
      throw new TypeError('reasoningEffort must be a string')
    }
    const effort = value.reasoningEffort.trim()
    if (effort) entry.reasoningEffort = effort
  }
  if (Object.hasOwn(value, 'agentPreset')) {
    if (typeof value.agentPreset !== 'string') {
      throw new TypeError('agentPreset must be a string')
    }
    const preset = value.agentPreset.trim()
    if (preset) entry.agentPreset = preset
  }
  if (Object.hasOwn(value, 'scenarioLabel')) {
    if (typeof value.scenarioLabel !== 'string') throw new TypeError('scenarioLabel must be a string')
    const label = cleanWorkspaceScenario(value.scenarioLabel)
    if (label) entry.scenarioLabel = label
  }
  // Optional 6A fields are written only when explicitly present (and not undefined), so
  // every legacy deep-equality expectation keeps its exact shape.
  if (Object.hasOwn(value, 'enabled') && value.enabled !== undefined) {
    if (typeof value.enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
    entry.enabled = value.enabled
  }
  if (Object.hasOwn(value, 'fallbackRoutes') && value.fallbackRoutes !== undefined) {
    entry.fallbackRoutes = parseFallbackRoutes(value.fallbackRoutes, 'fallbackRoutes')
  }
  return entry
}

/** Validate and copy a workspace routing entry list. */
function parseEntries(value) {
  if (!Array.isArray(value)) throw new TypeError('entries must be an array')
  return Array.from(value, parseWorkspaceRoutingEntry)
}

/**
 * Validate and copy a bounded custom scenario routing table.
 * @param {unknown} value
 * @returns {ReturnType<typeof parseWorkspaceRoutingEntry>[]}
 */
function parseScenarioRoutingEntries(value) {
  if (!Array.isArray(value)) throw new TypeError('entries must be an array')
  if (value.length > MAX_SCENARIO_ROUTING_ENTRIES) {
    throw new TypeError(`entries must contain at most ${MAX_SCENARIO_ROUTING_ENTRIES} routes`)
  }
  return Array.from(value, parseWorkspaceRoutingEntry)
}

/**
 * Read valid scenario routes from a possibly damaged global profile.
 * Invalid entries are skipped; at most {@link MAX_WORKSPACE_ENTRIES} entries are kept.
 * @param {unknown} value
 * @returns {ReturnType<typeof parseWorkspaceRoutingEntry>[]}
 */
function sanitizeScenarioRoutingEntries(value) {
  if (!Array.isArray(value)) return []
  const entries = []
  for (const item of value) {
    try {
      entries.push(parseWorkspaceRoutingEntry(item))
    } catch {
      // A malformed optional route must not break session configuration resolution.
    }
    if (entries.length === MAX_WORKSPACE_ENTRIES) break
  }
  return entries
}

/**
 * Validate the exact configuration accepted by a workspace routing write.
 * @param {unknown} value
 * @returns {{ enabled: boolean, entries: ReturnType<typeof parseWorkspaceRoutingEntry>[] }}
 */
function parseWorkspaceRoutingConfig(value) {
  if (!hasFields(value, ['enabled', 'entries']) || typeof value.enabled !== 'boolean') {
    throw new TypeError('expected enabled (boolean) and entries')
  }
  if (Array.isArray(value.entries) && value.entries.length > MAX_WORKSPACE_ENTRIES) {
    throw new TypeError(`entries must contain at most ${MAX_WORKSPACE_ENTRIES} routes`)
  }
  return { enabled: value.enabled, entries: parseEntries(value.entries) }
}

/**
 * Validate a strict workspace routing Remote result or a structured failure.
 * @param {unknown} value
 * @returns {object}
 */
function parseWorkspaceRoutingResult(value) {
  if (value?.ok === false) {
    if (!hasFields(value, ['ok', 'error']) || !hasFields(value.error, ['code', 'message'])) {
      throw new TypeError('expected a failure with an error code and message')
    }
    assertNonEmptyString(value.error.code, 'error code')
    assertNonEmptyString(value.error.message, 'error message')
    return value
  }
  if (!hasFields(value, RESULT_FIELDS) || value.fileName !== WORKSPACE_MODEL_FILE ||
      typeof value.workspaceRoot !== 'string' || typeof value.available !== 'boolean' ||
      typeof value.enabled !== 'boolean' || typeof value.fileExists !== 'boolean') {
    throw new TypeError(`expected workspace routing result with fields ${RESULT_FIELDS.join(', ')}`)
  }
  assertNonEmptyString(value.sessionId, 'sessionId')
  return { ...value, entries: parseEntries(value.entries) }
}

// ---- Session tools wire codecs -------------------------------------------------------

const STATE_FIELDS = ['sessionId', 'enabled', 'allowedTools', 'config', 'revision', 'storageReady']

/**
 * Require a non-negative safe integer.
 * @param {unknown} value
 * @param {string} field Error-message prefix.
 * @returns {number}
 */
function nonNegativeInteger(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative safe integer`)
  }
  return value
}

/**
 * Validate a session identifier: a non-empty string.
 * @param {unknown} value
 * @returns {string}
 */
function parseSessionId(value) {
  return assertNonEmptyString(value, 'sessionId')
}

/**
 * Validate a session tools revision: a non-negative safe integer.
 * @param {unknown} value
 * @returns {number}
 */
function parseRevision(value) {
  return nonNegativeInteger(value, 'revision')
}

/** Exact string-keyed fields of a record, used for wire results. */
function fields(value, names) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== names.length || !names.every((key) => Object.hasOwn(value, key))) {
    throw new TypeError(`expected record with fields ${names.join(', ')}`)
  }
}

/**
 * Parse the `setConfig` wire entry. Top-level own `allowedTools: null` reset marker
 * and the retired `readOnlyEnabled` key are tolerated; other keys follow the strict patch parser.
 * @param {unknown} value
 * @returns {Partial<typeof CONFIG_DEFAULTS> & { allowedTools?: string[] | null }}
 */
function parseSessionConfigRequest(value) {
  if (!isPlainObject(value) || !Object.hasOwn(value, 'allowedTools') || value.allowedTools !== null) {
    return parseSessionConfigPatch(value)
  }
  const { allowedTools, ...rest } = value
  return { ...parseSessionConfigPatch(rest), allowedTools }
}

/**
 * Validate a session tools Remote result or a structured failure.
 * Success fills missing policy/recovery defaults, strictly validates the complete
 * 24-field snapshot in canonical order and copies allowedTools. A persisted snapshot
 * carrying the retired `readOnlyEnabled` key drops that key on read.
 * @param {unknown} value
 * @returns {object}
 */
function parseSessionToolsResult(value) {
  if (value?.ok === false) {
    fields(value, ['ok', 'error'])
    fields(value.error, ['code', 'message'])
    assertNonEmptyString(value.error.code, 'error code')
    assertNonEmptyString(value.error.message, 'error message')
    return value
  }
  fields(value, STATE_FIELDS)
  if (typeof value.enabled !== 'boolean' || typeof value.storageReady !== 'boolean') {
    throw new TypeError('enabled and storageReady must be booleans')
  }
  parseSessionId(value.sessionId)
  const { readOnlyEnabled: _retired, ...stored } = value.config ?? {}
  const snapshot = {
    ...POLICY_DEFAULTS,
    ...RECOVERY_DEFAULTS,
    immediateConfigApply: CONFIG_DEFAULTS.immediateConfigApply,
    ...stored,
  }
  fields(snapshot, CONFIG_FIELDS)
  const config = parseSessionConfigPatch(snapshot)
  const allowedTools = parseToolNames(value.allowedTools)
  if (allowedTools.length !== value.allowedTools.length || allowedTools.length !== value.config.allowedTools.length ||
      !allowedTools.every((name, index) => config.allowedTools[index] === name)) {
    throw new TypeError('allowedTools must match config.allowedTools exactly')
  }
  parseRevision(value.revision)
  return { ...value, allowedTools, config }
}

/** Exact own fields on a plain JSON object; symbol, non-enumerable and extra keys fail. */
function plainFields(value, names) {
  if (!isPlainObject(value) || Array.isArray(value)) {
    throw new TypeError(`expected record with fields ${names.join(', ')}`)
  }
  const keys = Reflect.ownKeys(value)
  if (keys.length !== names.length || !names.every((key) => Object.hasOwn(value, key))) {
    throw new TypeError(`expected record with fields ${names.join(', ')}`)
  }
  return value
}

/** Require a string or null. */
function nullableString(value, field) {
  if (value === null) return null
  if (typeof value !== 'string') throw new TypeError(`${field} must be a string or null`)
  return value
}

/** Require a non-empty string or null. */
function nullableNonEmptyString(value, field) {
  return value === null ? null : assertNonEmptyString(value, field)
}

/** Require a non-negative safe integer or null. */
function nullableInteger(value, field) {
  return value === null ? null : nonNegativeInteger(value, field)
}

/** Require a boolean. */
function booleanValue(value, field) {
  if (typeof value !== 'boolean') throw new TypeError(`${field} must be a boolean`)
  return value
}

/** Require an array of strings and return a copy; optionally reject blank items. */
function stringList(value, field, { nonEmptyItems = false } = {}) {
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array of strings`)
  const items = []
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index]
    if (nonEmptyItems) items.push(assertNonEmptyString(item, `${field}[${index}]`))
    else if (typeof item !== 'string') throw new TypeError(`${field}[${index}] must be a string`)
    else items.push(item)
  }
  return items
}

/** The shared strict shape of every failed Remote result. */
function parseFailure(value) {
  plainFields(value, ['ok', 'error'])
  plainFields(value.error, ['code', 'message'])
  assertNonEmptyString(value.error.code, 'error code')
  assertNonEmptyString(value.error.message, 'error message')
  return value
}

const TOOL_CATALOG_RESULT_FIELDS = ['catalog', 'origins', 'revision']
const SESSION_GOVERNANCE_RESULT_FIELDS = ['sessionId', 'updatedAt', 'counts', 'children', 'worktrees']
const GOVERNANCE_COUNT_FIELDS = ['running', 'ended', 'activeLeases', 'worktreePendingReview', 'worktreeTotal']
const GOVERNANCE_CHILD_FIELDS = [
  'childId', 'agentName', 'label', 'dispatchState', 'leaseState', 'readOnly', 'writeScope', 'cwd',
  'worktree', 'activeRoute', 'routeSource', 'retryCount', 'maxRetries', 'fallbackCount',
  'lastFailureCode', 'lastFailureStatus', 'lastTurnEndKind', 'lastCancelCause', 'lastRetryReason',
  'lastRetriedAt', 'retiredAt', 'reuseStatus',
]
const GOVERNANCE_WORKTREE_VIEW_FIELDS = ['id', 'branch', 'state', 'conflictFiles']
const GOVERNANCE_WORKTREE_FIELDS = ['id', 'childId', 'branch', 'state', 'label', 'conflictFiles']
const ROUTE_SOURCE_KINDS = ['default', 'scenario', 'ad-hoc']
const REUSE_STATUSES = ['active', 'archived', 'retired']

/**
 * Validate the global read-only `getToolCatalog` result or a structured failure.
 * The catalog is an ordered list of unique, non-empty tool names containing no whitespace.
 * @param {unknown} value
 * @returns {{ catalog: string[], origins: { name: string, provider: string }[], revision: number } | object}
 */
function parseToolCatalogResult(value) {
  if (value?.ok === false) return parseFailure(value)
  plainFields(value, TOOL_CATALOG_RESULT_FIELDS)
  if (!Array.isArray(value.catalog)) throw new TypeError('catalog must be an array of tool names')
  const catalog = []
  const seen = new Set()
  for (let index = 0; index < value.catalog.length; index += 1) {
    const name = value.catalog[index]
    if (typeof name !== 'string' || name === '' || /\s/.test(name)) {
      throw new TypeError(`catalog[${index}] must be a non-empty string without whitespace`)
    }
    if (seen.has(name)) throw new TypeError(`catalog must not contain duplicate tool names: ${name}`)
    seen.add(name)
    catalog.push(name)
  }
  if (!Array.isArray(value.origins)) throw new TypeError('origins must be an array')
  const origins = []
  const names = new Set()
  for (let index = 0; index < value.origins.length; index += 1) {
    const field = `origins[${index}]`
    const item = plainFields(value.origins[index], ['name', 'provider'])
    const name = assertNonEmptyString(item.name, `${field}.name`)
    const provider = assertNonEmptyString(item.provider, `${field}.provider`)
    if (names.has(name)) throw new TypeError(`origins must not contain duplicate names: ${name}`)
    names.add(name)
    origins.push({ name, provider })
  }
  return { catalog, origins, revision: parseRevision(value.revision) }
}

/** Validate the route source bound to a governance child: `kind` plus optional `scenarioKey`. */
function parseRouteSource(value, field) {
  if (value === null) return null
  if (!isPlainObject(value)) throw new TypeError(`${field} must be a route source or null`)
  const keys = Reflect.ownKeys(value)
  if (!Object.hasOwn(value, 'kind') || keys.some((key) => key !== 'kind' && key !== 'scenarioKey')) {
    throw new TypeError(`${field} must contain kind and optional scenarioKey only`)
  }
  if (!ROUTE_SOURCE_KINDS.includes(value.kind)) {
    throw new TypeError(`${field}.kind must be default, scenario or ad-hoc`)
  }
  const source = { kind: value.kind }
  if (Object.hasOwn(value, 'scenarioKey')) source.scenarioKey = assertNonEmptyString(value.scenarioKey, `${field}.scenarioKey`)
  return source
}

/** Validate the worktree view attached to a governance child. */
function parseGovernanceWorktree(value, field) {
  if (value === null) return null
  plainFields(value, GOVERNANCE_WORKTREE_VIEW_FIELDS)
  return {
    id: assertNonEmptyString(value.id, `${field}.id`),
    branch: nullableString(value.branch, `${field}.branch`),
    state: assertNonEmptyString(value.state, `${field}.state`),
    conflictFiles: stringList(value.conflictFiles, `${field}.conflictFiles`),
  }
}

/** Validate a child reuse status. */
function parseReuseStatus(value, field) {
  if (value === null) return null
  if (!REUSE_STATUSES.includes(value)) throw new TypeError(`${field} must be active, archived, retired or null`)
  return value
}

/** Validate and copy one governance child row. */
function parseGovernanceChild(value, index) {
  const field = `children[${index}]`
  plainFields(value, GOVERNANCE_CHILD_FIELDS)
  return {
    childId: assertNonEmptyString(value.childId, `${field}.childId`),
    agentName: nullableNonEmptyString(value.agentName, `${field}.agentName`),
    label: nullableString(value.label, `${field}.label`),
    dispatchState: assertNonEmptyString(value.dispatchState, `${field}.dispatchState`),
    leaseState: assertNonEmptyString(value.leaseState, `${field}.leaseState`),
    readOnly: booleanValue(value.readOnly, `${field}.readOnly`),
    writeScope: stringList(value.writeScope, `${field}.writeScope`, { nonEmptyItems: true }),
    cwd: nullableString(value.cwd, `${field}.cwd`),
    worktree: parseGovernanceWorktree(value.worktree, `${field}.worktree`),
    activeRoute: parseSessionRoute(value.activeRoute, `${field}.activeRoute`),
    routeSource: parseRouteSource(value.routeSource, `${field}.routeSource`),
    retryCount: nonNegativeInteger(value.retryCount, `${field}.retryCount`),
    maxRetries: nullableInteger(value.maxRetries, `${field}.maxRetries`),
    fallbackCount: nonNegativeInteger(value.fallbackCount, `${field}.fallbackCount`),
    lastFailureCode: nullableString(value.lastFailureCode, `${field}.lastFailureCode`),
    lastFailureStatus: nullableInteger(value.lastFailureStatus, `${field}.lastFailureStatus`),
    lastTurnEndKind: nullableString(value.lastTurnEndKind, `${field}.lastTurnEndKind`),
    lastCancelCause: nullableString(value.lastCancelCause, `${field}.lastCancelCause`),
    lastRetryReason: nullableString(value.lastRetryReason, `${field}.lastRetryReason`),
    lastRetriedAt: nullableInteger(value.lastRetriedAt, `${field}.lastRetriedAt`),
    retiredAt: nullableInteger(value.retiredAt, `${field}.retiredAt`),
    reuseStatus: parseReuseStatus(value.reuseStatus, `${field}.reuseStatus`),
  }
}

/** Validate and copy one governance worktree row. */
function parseGovernanceWorktreeRow(value, index) {
  const field = `worktrees[${index}]`
  plainFields(value, GOVERNANCE_WORKTREE_FIELDS)
  return {
    id: assertNonEmptyString(value.id, `${field}.id`),
    childId: nullableString(value.childId, `${field}.childId`),
    branch: nullableString(value.branch, `${field}.branch`),
    state: assertNonEmptyString(value.state, `${field}.state`),
    label: nullableString(value.label, `${field}.label`),
    conflictFiles: stringList(value.conflictFiles, `${field}.conflictFiles`),
  }
}

/**
 * Validate the session-scoped read-only `getSessionGovernance` result or a structured failure.
 * Every field is checked strictly so malformed host state cannot reach the panel as valid JSON.
 * @param {unknown} value
 * @returns {object}
 */
function parseSessionGovernanceResult(value) {
  if (value?.ok === false) return parseFailure(value)
  plainFields(value, SESSION_GOVERNANCE_RESULT_FIELDS)
  const sessionId = assertNonEmptyString(value.sessionId, 'sessionId')
  const updatedAt = nonNegativeInteger(value.updatedAt, 'updatedAt')
  plainFields(value.counts, GOVERNANCE_COUNT_FIELDS)
  const counts = {}
  for (const key of GOVERNANCE_COUNT_FIELDS) counts[key] = nonNegativeInteger(value.counts[key], `counts.${key}`)
  if (!Array.isArray(value.children)) throw new TypeError('children must be an array')
  const children = []
  for (let index = 0; index < value.children.length; index += 1) {
    children.push(parseGovernanceChild(value.children[index], index))
  }
  if (!Array.isArray(value.worktrees)) throw new TypeError('worktrees must be an array')
  const worktrees = []
  for (let index = 0; index < value.worktrees.length; index += 1) {
    worktrees.push(parseGovernanceWorktreeRow(value.worktrees[index], index))
  }
  return { sessionId, updatedAt, counts, children, worktrees }
}

/** Validate a browser locale tag (`zh` / `en` / BCP 47 tag, max 32 chars). */
function parseClientLocale(value) {
  const text = assertNonEmptyString(value, 'locale').trim()
  if (text.length > 32 || !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(text)) {
    throw new TypeError('locale must be a valid BCP 47 language tag')
  }
  return text
}

/** Validate the `setClientLocale` Remote response or structured failure. */
function parseClientLocaleResult(value) {
  if (value?.ok === false) return parseFailure(value)
  plainFields(value, ['locale'])
  const locale = value.locale
  if (locale !== 'zh' && locale !== 'en') throw new TypeError('locale must be zh or en')
  return { locale }
}

/**
 * Build the nine strict session RPC descriptors shared by the host Typert registration
 * and the browser client: get, set, setConfig, clear, getWorkspaceRouting,
 * setWorkspaceRouting, getToolCatalog, getSessionGovernance and setClientLocale.
 * @returns {object[]} Direct invocation descriptors in wire order.
 */
function createSessionToolsDescriptors() {
  const codec = (typeSymbol, parse) => ({ mode: 'strict', typeSymbol, create: () => ({ parse }) })
  const parameter = (name, typeSymbol, parse) => ({
    name, wire: name, source: 'json', codec: codec(typeSymbol, parse),
  })
  const session = parameter('sessionId', 'SessionId', parseSessionId)
  const names = parameter('allowedTools', 'OrchestratorToolNames', parseToolNames)
  const revision = parameter('expectedRevision', 'OrchestratorToolsRevision', parseRevision)
  const config = parameter('config', 'OrchestratorSessionConfigPatch', parseSessionConfigRequest)
  const result = codec('OrchestratorSessionToolsResult', parseSessionToolsResult)
  const workspaceConfig = parameter('config', 'OrchestratorWorkspaceRoutingConfig', parseWorkspaceRoutingConfig)
  const workspaceResult = codec('OrchestratorWorkspaceRoutingResult', parseWorkspaceRoutingResult)
  const catalogResult = codec('OrchestratorToolCatalogResult', parseToolCatalogResult)
  const governanceResult = codec('OrchestratorSessionGovernanceResult', parseSessionGovernanceResult)
  const clientLocale = parameter('locale', 'OrchestratorClientLocale', parseClientLocale)
  const clientLocaleResult = codec('OrchestratorClientLocaleResult', parseClientLocaleResult)
  const methods = [
    ['get', [session], result],
    ['set', [session, names, revision], result],
    ['setConfig', [session, config, revision], result],
    ['clear', [session, revision], result],
    ['getWorkspaceRouting', [session], workspaceResult],
    ['setWorkspaceRouting', [session, workspaceConfig], workspaceResult],
    [TOOL_CATALOG_METHOD, [], catalogResult],
    [SESSION_GOVERNANCE_METHOD, [session], governanceResult],
    [CLIENT_LOCALE_METHOD, [clientLocale], clientLocaleResult],
  ]
  return methods
    .map(([method, parameters, resultCodec]) => ({
      id: `${SESSION_TOOLS_PACKAGE}/${SESSION_TOOLS_NAMESPACE}/${method}`,
      service: SESSION_TOOLS_NAMESPACE,
      namespace: SESSION_TOOLS_NAMESPACE,
      method,
      invocation: { kind: 'direct' },
      parameters,
      result: resultCodec,
    }))
}

// @client-inline-end

export {
  INTERVAL, IDLE, PATROL_COUNT, REASONING_SUMMARY, AUTO_RETRY_MAX_ATTEMPTS,
  REUSE_POLICIES, FALLBACK_MODES, POLICY_DEFAULTS, RECOVERY_DEFAULTS,
  CONFIG_DEFAULTS, CONFIG_FIELDS, SESSION_CONFIG_PARSERS,
  WORKSPACE_MODEL_FILE, MAX_WORKSPACE_ENTRIES, MAX_SCENARIO_ROUTING_ENTRIES,
  MAX_FALLBACK_ROUTES, INHERIT_AGENT_PRESET_SENTINEL, WORKER_AGENT_PRESET_KEY,
  SESSION_TOOLS_PACKAGE, SESSION_TOOLS_NAMESPACE, TOOL_CATALOG_METHOD,
  SESSION_GOVERNANCE_METHOD, CLIENT_LOCALE_METHOD,
  isPlainObject, assertNonEmptyString, parseToolNames, cleanWorkspaceScenario,
  normalizeReasoningEffort, parseSessionId, parseRevision, parseSessionRoute,
  parseSessionConfigPatch, parseSessionConfigRequest, parseSessionToolsResult,
  parseFallbackRoute, parseFallbackRoutes, sanitizeFallbackRoutes,
  parseWorkspaceRoutingEntry, parseScenarioRoutingEntries,
  sanitizeScenarioRoutingEntries, parseWorkspaceRoutingConfig,
  parseWorkspaceRoutingResult, parseToolCatalogResult,
  parseSessionGovernanceResult, parseClientLocale, parseClientLocaleResult,
  createSessionToolsDescriptors
}
