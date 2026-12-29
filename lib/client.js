// GENERATED FILE — DO NOT EDIT DIRECTLY. Edit src/client/*.js and run "npm run build:client"
globalThis.window?.__ModuleLoader__?.load({
  id: '@sshirkit/dsh-orchestrator',
  factory: (load) => {
    const module = { exports: {} }
    ;(function (module, exports, require) {
      'use strict'
      const React = require('react')
      // Load DSH UI primitives when the web host provides them; minimal hosts degrade to plain text.
      let MarkdownDelegateProvider = null
      let MarkdownText = null
      try {
        const uiPrimitives = require('@deepseek-ai/dsh-client-ui-primitives/client')
        MarkdownDelegateProvider = uiPrimitives?.MarkdownDelegateProvider ?? null
        MarkdownText = uiPrimitives?.MarkdownText ?? null
      } catch {
        MarkdownDelegateProvider = null
        MarkdownText = null
      }
      // The host's client module loader registers `react-dom` beside `react`; the guard keeps a
      // host that does not from taking the whole bundle down (the list then renders in place).
      let ReactDOM = null
      try {
        ReactDOM = require('react-dom')
      } catch {
        ReactDOM = null
      }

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

      // === [client-part: 01-i18n.js] ===
      const NS = 'orchestrator'
      /** The published package name: the `plugins.bundle.config` slot key. */
      const PACKAGE_NAME = '@sshirkit/dsh-orchestrator'
      /** The `plugins.row.config` slot key: `<bundle>#<rowId>`; no unscoped alias is registered. */
      const ROW_CONFIG_KEY = `${PACKAGE_NAME}#${NS}`
      // DSH 0.3.0 renamed the error colour token; keep the legacy label token as a fallback.
      const errorColor = 'var(--dsw-alias-state-error-primary, var(--dsw-alias-label-error, currentColor))'

      const zh = {
        'route.button': '调度模式',
        'route.title': '子代理调度设置',
        'route.worker': '默认子代理',
        'route.modelLabel': '模型',
        'route.effort': '推理强度',
        'route.effortLabel': '思考强度',
        'route.effortDefault': '模型默认',
        'route.effortNone': '不支持',
        'route.presetLabel': 'Agent Preset',
        'route.presetInherit': '继承主代理（默认）',
        'route.presetBroken': '不可用',
        'route.presetForkNotice': '独立 Preset 将自动走 spawn，不继承主会话历史',
        'route.unset': '未设置',
        'route.follow': '跟随父模型（默认）',
        'governance.leases': '活跃写租约',
        'governance.pending': '待评审 Worktree',
        'governance.synced': '可复用工作树',
        'governance.route': '当前模型',
        'governance.source': '路由来源',
        'governance.conflicts': '冲突文件',
        'governance.scope': '写作用域',
        'governance.readonly': '只读',
        'governance.retry': '重试',
        'governance.fallback': '回退',
        'governance.failure': '最近失败',
        'governance.reason': '重试原因',
        'governance.time': '上次重试',
        'governance.reuse': '复用状态',
        'governance.scopeCount': '{n} 项',
        'governance.conflictOne': '{n} 项冲突',
        'governance.conflictMany': '{n} 项冲突',
        'governance.worktreeActive': '活跃',
        'governance.worktreeReady': '待评审',
        'governance.worktreeConflict': '合并冲突',
        'governance.worktreeCleanupFailed': '清理失败',
        'governance.worktreeMerged': '已合并',
        'governance.worktreeSynced': '已同步',
        'governance.worktreeDiscarded': '已丢弃',
        'fallback.default': '默认回退路由',
        'fallback.retry': '同模型自动重试',
        'fallback.attempts': '重试上限',
        'fallback.retryNote': '网络闪断、流中断或中转站异常号时，自动用同一模型续跑。鉴权失效或上下文超窗时不重试。',
        'fallback.next': '仍未恢复，再按下方策略切换模型',
        'fallback.switch': '分层回退模型切换',
        'fallback.manual': '仅主代理受控切换',
        'fallback.auto': '异常自动回退',
        'fallback.mode': '触发方式',
        'fallback.off': '默认回退已关闭。可预先配置，开启后才会切换模型。',
        'fallback.empty': '尚无备选模型。按优先顺序添加，排在前面的优先使用。',
        'fallback.add': '添加回退模型',
        'fallback.up': '上移',
        'fallback.down': '下移',
        'fallback.remove': '删除',
        'fallback.scenario': '情形回退策略',
        'fallback.inherit': '跟随默认',
        'fallback.custom': '自定义',
        'fallback.none': '不回退',
        'fallback.note': '此链独立替代默认回退链，不会再尝试默认模型。',
        'fallback.limit': '已达 16 条上限',
        'route.loading': '正在加载模型目录…',
        'route.catalogFailed': '无法加载模型目录',
        'route.readonly': '当前不可写，无法保存',
        'route.saveFailed': '保存失败',
        'route.note': '主代理模型由 DSH 原生选择器管理；子代理默认模型与自定义情形路由从下一次委派起生效。',
        'route.sessionNote': '当前会话的所有子代理路由与调度设置仅作用于本会话，不修改全局配置。',
        'route.search': '搜索模型…',
        'route.noMatch': '没有匹配的模型',
        'route.noMatchHint': '换个关键词，或清空搜索看全部',
        'route.selected': '当前选中',
        'route.enable': '启用调度模式',
        'route.enableNote': '默认由主代理规划、子代理执行，高级设置可开启主代理协同工作。本轮中途的改动默认等本轮结束后生效，可在「更多」里切为「运行中立即应用配置」。',
        'route.enableFailed': '切换失败',
        'worktreeIsolation.label': '默认启用 Git Worktree 隔离',
        'worktreeIsolation.hint': 'Git 仓库中的写任务默认使用独立 Worktree，delegate 按任务隔离，orchestrate 按条目隔离。非 Git 工作区使用写租约协调共享目录中的写入。',
        'deleteWorktreeAfterMerge.label': '合回后自动删除工作树',
        'deleteWorktreeAfterMerge.hint': '默认关闭：合回后保留原工作树并原位对齐主线最新提交，便于继续用 send_message 直接复用原子代理；全部目标完成后在最终收尾轮显式清理。开启后每次合回立即删除隔离目录与分支。',
        'immediateConfigApply.label': '运行中立即应用配置',
        'immediateConfigApply.badge': '降缓存命中',
        'immediateConfigApply.hint': '默认关闭：涉及系统提示词或工具定义的改动留到本轮结束后再应用，保住缓存命中率。开启后：马上刷新系统提示词和工具定义，并提醒运行中的主代理下一步改用新设置。代价是打断前缀缓存，下一步模型调用的 KV 缓存命中率会立刻大幅下降，费用和延迟也会上升。',
        'delegateInheritContext.label': '新建 delegate 子代理时继承主会话历史',
        'delegateInheritContext.hint': '默认关闭，仅在任务依赖大量前文时开启。新建 delegate 子代理会复制派发前已记录的父会话历史（DSH 0.4.0-alpha.2 起含当前轮次已完成步骤，不含正在执行的派发步骤）。每个子代理都会把继承的历史发给服务商，增加首轮输入。如果服务商对缓存输入收费，即使命中缓存，主会话历史越长，每个子代理的首轮费用也会越高。工具表、模型或路由变化可能降低缓存命中率。插件支持跨模型继承，但指定独立 Agent Preset 时会改用 spawn，不继承历史。宿主不支持 fork 时会拒绝新建，可关闭后重试。',
        'allowed.title': 'Allowed Tools',
        'allowed.search': '搜索工具…',
        'allowed.empty': '没有匹配的工具',
        'allowed.reset': '重置',
        'allowed.session': '仅当前会话',
        'allowed.sessionClearTitle': '确认关闭「仅当前会话」？',
        'allowed.sessionClearMessage': '关闭后将弃用并清空当前会话的所有独立设置（含默认子代理模型、自定义情形路由表、巡检设置、工具白名单及更多设置），并立即恢复继承插件全局配置。此操作不可撤销。',
        'allowed.sessionClearConfirm': '确认弃用并切回全局',
        'allowed.sessionClearCancel': '取消',
        'allowed.sessionOn': '面板内所有选项仅对当前会话生效。',
        'allowed.sessionOff': '继承全局默认；编辑将修改全局设置。',
        'allowed.sessionMissing': '没有可用于保存的会话。',
        'allowed.sessionLoading': '正在加载会话设置…',
        'allowed.sessionFailed': '无法加载会话设置',
        'allowed.sessionStorage': '会话设置存储不可用。',
        'more.button': '更多',
        'more.title': '更多调度设置',
        'more.close': '关闭',
        'digest.title': '调度原话与交付',
        'digest.description': '回看用户原话、主代理回复与子代理或批次交付。',
        'digest.component': '独立组件',
        'digest.guide': '在 DSH 右侧栏查看本会话的用户原话与子代理、批次交付，自动过滤巡检消息。如需关闭，可在插件详情页停用此组件。',
        'digest.open': '打开右侧栏视图',
        'digest.search': '搜索原话、子代理或交付内容…',
        'digest.clear': '清除搜索',
        'digest.refresh': '刷新全部记录',
        'digest.all': '全部',
        'digest.user': '用户',
        'digest.turn': '回合',
        'digest.delegate': '子代理',
        'digest.orchestrate': '批次',
        'digest.newest': '最新优先',
        'digest.oldest': '时间正序',
        'digest.you': '你',
        'digest.agent': '主代理',
        'digest.deliveries': '子代理交付',
        'digest.recovered': '已补齐发信交付',
        'digest.source': '用户原话',
        'digest.delivery': '子代理交付',
        'digest.batch': '批次交付',
        'digest.reply': '主代理回复',
        'digest.renderMarkdown': '渲染 Markdown',
        'digest.showRaw': '显示原文',
        'digest.markdownFootnotes': '脚注',
        'digest.copy': '复制',
        'digest.copied': '已复制',
        'digest.copyFailed': '请手动复制',
        'digest.truncated': '内容较长，此处仅显示部分正文。',
        'digest.locate': '定位到主对话',
        'digest.missing': '该轮尚未加载到对话窗口，可直接在侧栏阅读',
        'digest.loading': '正在加载…',
        'digest.empty': '当前会话尚无记录',
        'digest.noMatches': '没有匹配的记录',
        'digest.reset': '重置筛选',
        'digest.unavailable': '调度原话与交付服务不可用，请在插件详情页确认已启用该组件。',
        'digest.error': '加载失败，请刷新重试。',
        'digest.detailError': '正文加载失败，请收起后重新展开。',
        'scenarioRouting.title': '情形路由 & 回退路由',
        'scenarioRouting.globalHint': '全局配置，跨所有工作区通用。开启后，插件在每次委派前将路由表注入主代理系统提示词，供主代理按任务适用情形显式选择子代理模型。适用情形仅在主代理判断属于该情形时才会调用对应子代理，否则一律走默认子代理模型。',
        'scenarioRouting.sessionHint': '当前会话配置，仅作用于本会话。开启后，插件在每次委派前将本表注入主代理系统提示词，供主代理按任务适用情形显式选择子代理模型。适用情形仅在主代理判断属于该情形时才会调用对应子代理，否则一律走默认子代理模型。',
        'scenarioRouting.preset.batch': '便宜批量处理情形',
        'scenarioRouting.preset.refactor': '项目重构规划与架构设计情形',
        'scenarioRouting.preset.debug': '复杂代码调试情形',
        'scenarioRouting.preset.writing': '文档与文案撰写情形',
        'scenarioRouting.preset.research': '轻量只读检索情形',
        'scenarioRouting.preset.verification': '测试与验收情形',
        'scenarioRouting.tag.batch': '批量处理',
        'scenarioRouting.tag.refactor': '重构规划',
        'scenarioRouting.tag.debug': '代码调试',
        'scenarioRouting.tag.writing': '文档撰写',
        'scenarioRouting.tag.research': '只读检索',
        'scenarioRouting.tag.verification': '测试验收',
        'scenarioRouting.scenario': '使用场景',
        'scenarioRouting.model': '子代理模型',
        'scenarioRouting.custom': '自定义情形…',
        'scenarioRouting.customPlaceholder': '输入自定义情形名称',
        'scenarioRouting.add': '添加适用情形…',
        'scenarioRouting.delete': '删除此路由',
        'scenarioRouting.saveFailed': '无法保存自定义情形模型路由。',
        'scenarioRouting.incomplete': '请补全使用场景和模型，该行才会生效。',
        'scenarioRouting.limit': '最多添加 64 条自定义情形模型路由。',
        'scenarioRouting.summaryEmpty': '未配置适用情形',
        'scenarioRouting.summaryEmptyOff': '未启用情形路由；全部子代理将走默认路由',
        'scenarioRouting.summaryCount': '{count} 条规则',
        'scenarioRouting.summaryOff': '已配置 {count} 条 · 开启后生效',
        'scenarioRouting.summaryDrafts': '{count} 条草稿待补全',
        'scenarioRouting.manage': '管理',
        'scenarioRouting.edit': '编辑',
        'scenarioRouting.modalTitle': '情形路由 & 回退路由',
        'scenarioRouting.scopeGlobal': '全局',
        'scenarioRouting.scopeSession': '仅当前会话',
        'scenarioRouting.statusOff': '未开启 · 预编辑',
        'scenarioRouting.listHeading': '情形列表',
        'scenarioRouting.customScenarios': '自定义情形',
        'scenarioRouting.emptyTitle': '还没有配置适用情形',
        'scenarioRouting.emptyHint': '选择下方常用预设一键添加，或点击底部按钮新建自定义情形。',
        'scenarioRouting.unnamed': '未命名情形',
        'scenarioRouting.editing': '正在编辑',
        'scenarioRouting.typeLabel': '情形类型',
        'scenarioRouting.typePreset': '预设情形',
        'scenarioRouting.typeCustom': '自定义情形',
        'scenarioRouting.label': '情形标签',
        'scenarioRouting.emptyLabel': '自定义标签',
        'scenarioRouting.saveCopy': '保存自定义情形',
        'scenarioRouting.copySaved': '已保存自定义情形',
        'scenarioRouting.library': '已保存情形',
        'scenarioRouting.apply': '应用情形',
        'scenarioRouting.emptyLibrary': '暂无已保存情形',
        'scenarioRouting.removeCopy': '删除副本',
        'scenarioRouting.confirmRemove': '确认删除',
        'scenarioRouting.libraryError': '无法读写本地情形库，请检查客户端存储。',
        'scenarioRouting.presetLabel': '选择适用情形',
        'scenarioRouting.customLabel': '适用情形说明（将注入主代理提示词）',
        'scenarioRouting.customRequired': '请输入使用场景说明',
        'scenarioRouting.modelRequired': '请选择子代理模型',
        'scenarioRouting.agentPresetLabel': 'Agent Preset',
        'scenarioRouting.presetFollowDefault': '跟随默认子代理',
        'scenarioRouting.presetForceInherit': '强制继承主代理',
        'scenarioRouting.presetForkNotice': '此项自动走 spawn，不继承主会话历史',
        'scenarioRouting.footerHint': '未命中任何情形时回落默认子代理；修改从下一次委派生效。',
        'scenarioRouting.saving': '正在保存…',
        'scenarioRouting.saved': '已保存',
        'scenarioRouting.done': '完成',
        'scenarioRouting.close': '关闭',
        'peerReadOnlyConsult.label': '允许平级询问',
        'peerReadOnlyConsult.hint': '同一会话的只读子代理可共享已读索引并互相咨询，主代理不会收到通知。索引变化时可能反复注入摘要，增加上下文占用和 Token 开销。咨询可能减少重复检索，但不保证提速。',
        'collaboration.label': '主代理可协同工作',
        'collaboration.badge': '测试中',
        'collaboration.hint': '默认关闭时仅通过「纯工具回执近因提醒」在工具返回结果末尾顺带提醒一句主代理交接后静默等待，没有其他额外拦截机制，不保证完全拦截主代理发散行为。开启后仍优先派发子代理，主代理也可按权限读写文件、执行命令；协同可能增加模型调用开销和写入冲突，不保证提高效率。',
        'allowed.origins': '展示工具来源',
        'allowed.unknown': '未知',
        'allowed.pending': '来源尚未同步',
        'behavior.title': '子代理行为',
        'behavior.settings': '设置',
        'guide.title': '缓存实测',
        'guide.close': '返回设置',
        'guide.source': '插件作者通过一家中转站的「优惠」组(不降智)测得以下数据，已做脱敏处理。主代理使用 Astra（xhigh），子代理均使用 Astra（low）。测试期间，主代理多次复用同一批子代理。',
        'guide.sample': '请求间隔与缓存命中率',
        'guide.history': '5 个子代理继承了主会话历史，首次请求平均输入约 14.4 万 Token。下表按同一子代理相邻两次请求的结算间隔统计后续请求。',
        'guide.gap': '结算间隔',
        'guide.requests': '请求数',
        'guide.hits': '输入缓存命中率',
        'guide.short': '不足 5 分钟',
        'guide.long': '至少 5 分钟',
        'guide.caveat': '结算间隔包含请求处理时间，不能直接当作子代理的闲置时长。间隔至少 5 分钟的请求只有 7 次，无法据此确定缓存有效期（TTL）。',
        'guide.timeout': '设置子代理归档时限时，可参考所用服务商公布的 TTL。若服务商未公布，可对照自己的账单，观察请求间隔多久后命中率持续下降，再按需调整时限。',
        'behavior.interval': '每 {n} 秒巡检',
        'behavior.count': '最多 {n} 次',
        'behavior.off': '巡检已关闭',
        'behavior.unlimited': '不限次数',
        'reuse.label': '子代理复用策略',
        'reuse.guide': '相关任务选「按需复用」，减少重复交代。连续多轮处理同一功能可选「优先复用」。任务无关或旧上下文过长时选「独立派发」，避免反复读入历史，但需要重新说明背景。',
        'reuse.short': '按需复用',
        'reuse.adaptive.note': '主代理根据任务相关性决定是否复用。继续修改同一功能时可沿用原子代理和上下文；处理无关任务时可直接新建，无需说明理由。',
        'reuse.strict.note': '有空闲且模型、预设和工作目录等条件匹配的子代理时，主代理必须优先复用。确需新建时，必须说明原因。',
        'reuse.independent.note': '每个新任务都创建子代理，不再唤醒已结束的子代理。仍可向运行中的子代理补充要求。',
        'reuse.ttl': '默认 5 分钟，0 表示关闭自动归档。时限可按上游模型的提示缓存有效期（TTL）设置。从子代理上次任务结束时开始计时，闲置达到设定时长后自动归档，不再复用。',
        'reuse.hint': '例如，上游缓存 TTL 为 30 分钟，可将时限设为 30 分钟。归档保留历史和工作树，延长或关闭时限不会重新启用已归档的子代理。',
        'reuse.strict': '优先复用',
        'reuse.adaptive': '按需复用 / Adaptive（默认）',
        'reuse.independent': '独立派发',
        'reuse.timeout': '子代理归档时限 (分)',
        'reuse.invalid': '请输入 0–525600 之间的整数。',
        'allowed.hint': '白名单式驱动：勾选 = 允许主代理使用；未勾选（含新插件工具）= 自动禁用。',
        'supervise.label': '子代理巡检间隔（秒）',
        'supervise.hint': '默认 600 秒（10 分钟）。主代理会按此间隔检查运行中的子代理，运行中修改立即生效。范围 10–86400。',
        'supervise.invalid': '请输入 10–86400 之间的整数',
        'supervise.saveFailed': '保存失败',
        'supervise.readonly': '当前不可写，无法保存',
        'supervise.countLabel': '子代理巡检次数',
        'supervise.unlimitedLabel': '无限次数巡检',
        'supervise.unlimitedValue': '无限次数巡检',
        'supervise.countHint': '默认 3 次，设为 0 关闭巡检。开启右侧无限巡检后强制一直巡检，直至子代理停止、交付或结束。范围 0–20。',
        'supervise.countInvalid': '请输入 0–20 之间的整数',
        'supervise.reasoningLabel': '子代理思考流摘要',
        'supervise.reasoningEnableLabel': '启用思考流摘要',
        'supervise.reasoningOffValue': '已关闭',
        'supervise.reasoningTokensLabel': '思考流巡检 Token 上限',
        'supervise.reasoningHint': '默认关闭。开启右侧开关后，将子代理实时思考流纳入巡检范围，并启用左侧思考流巡检 Token 上限填写框（仅思考流字数，不计入正文与工具参数预算）。按主流模型最大损耗保守估算（1 个汉字/非 ASCII 字符 ≈ 2 Token，每 3 个英文字母/数字 ≈ 1 Token，标点 ≈ 1 Token），绝不截断英文词。范围 1–2000，默认 200。',
        'supervise.reasoningInvalid': '请输入 1–2000 之间的整数',
        'pluginPage.summary': '在此管理子代理调度的全局默认配置；单会话覆盖请在对话栏“调度模式”中切换。',
        'pluginPage.title': '调度全局配置',
        'pluginPage.subtitle': '以下设置写入插件全局配置，对所有工作区与新会话生效。',
        'pluginPage.scopeNote': '单会话覆盖请在对话栏“调度模式”中切换；本页只编辑全局配置。',
        'pluginPage.section.master': '调度总开关',
        'pluginPage.section.worker': '默认子代理',
        'pluginPage.section.scenario': '情形路由 & 回退路由',
        'pluginPage.section.supervise': '运行期巡检',
        'pluginPage.section.advanced': '高级调度选项',
        'pluginPage.section.tools': '主代理允许工具',
        'pluginPage.advancedHint': '以下选项对所有会话生效，无需打开二次弹窗即可直接调整。',
        'pluginPage.toolsCount': '已允许 {allowed} / {total} 个工具',
        'pluginPage.toolsFiltered': '筛选命中 {visible} / {total} 个工具',
        'pluginPage.toolsSaving': '正在保存…',
        'pluginPage.toolsSaved': '已保存',
        'pluginPage.catalogLoading': '正在加载模型目录…',
        'pluginPage.catalogFailed': '无法加载模型目录',
        'pluginPage.presetsFailed': '无法加载 Agent Preset 列表，已保留已保存的取值。',
        'pluginPage.readonly': '当前不可写，无法保存',
        'pluginPage.loading': '正在读取全局配置…',
        'pluginPage.save': '保存',
        'pluginPage.saving': '保存中…',
        'draft.conflict': '配置已在外部修改，当前草稿仍保留。请放弃草稿并重新加载后再试。',
        'draft.invalid': '存在未保存的无效输入，请先修正。',
        'draft.partialSave': '部分配置已保存，其余修改未写入。请重试。',
        'detail.label': '详细说明展示',
        'detail.group': '详细说明展示模式',
        'detail.minimal': '极简',
        'detail.tooltip': '气泡',
        'detail.expanded': '展开',
      }
      const en = {
        'route.button': 'Dispatch',
        'route.title': 'Subagent dispatch settings',
        'route.worker': 'Default subagent',
        'route.modelLabel': 'Model',
        'route.effort': 'Reasoning effort',
        'route.effortLabel': 'Reasoning',
        'route.effortDefault': 'Model default',
        'route.effortNone': 'N/A',
        'route.presetLabel': 'Agent Preset',
        'route.presetInherit': 'Inherit main agent (default)',
        'route.presetBroken': 'Unavailable',
        'route.presetForkNotice': 'Independent preset uses spawn automatically (no main-session history)',
        'route.unset': 'Not set',
        'route.follow': 'Follow parent model (default)',
        'governance.leases': 'Active write leases',
        'governance.pending': 'Worktrees for review',
        'governance.synced': 'Reusable worktrees',
        'governance.route': 'Active model',
        'governance.source': 'Source',
        'governance.conflicts': 'Conflicting files',
        'governance.scope': 'Write scope',
        'governance.readonly': 'Read only',
        'governance.retry': 'Retries',
        'governance.fallback': 'Fallbacks',
        'governance.failure': 'Last failure',
        'governance.reason': 'Retry reason',
        'governance.time': 'Last retry',
        'governance.reuse': 'Reuse',
        'governance.scopeCount': '{n} items',
        'governance.conflictOne': '{n} conflict',
        'governance.conflictMany': '{n} conflicts',
        'governance.worktreeActive': 'Active',
        'governance.worktreeReady': 'Ready for review',
        'governance.worktreeConflict': 'Merge conflict',
        'governance.worktreeCleanupFailed': 'Cleanup failed',
        'governance.worktreeMerged': 'Merged',
        'governance.worktreeSynced': 'Synced',
        'governance.worktreeDiscarded': 'Discarded',
        'fallback.default': 'Default fallback',
        'fallback.retry': 'Retry the same model',
        'fallback.attempts': 'Retry limit',
        'fallback.retryNote': 'Resume on the same model after network, stream or relay interruptions. Excludes authentication and context length errors.',
        'fallback.next': 'If unresolved, switch models as configured below',
        'fallback.switch': 'Switch by fallback order',
        'fallback.manual': 'Main agent only',
        'fallback.auto': 'Automatic on failure',
        'fallback.mode': 'Trigger',
        'fallback.off': 'Model switching is off. Configure the chain here and enable it when ready.',
        'fallback.empty': 'No fallback models. Add models in order of preference.',
        'fallback.add': 'Add fallback model',
        'fallback.up': 'Move up',
        'fallback.down': 'Move down',
        'fallback.remove': 'Remove',
        'fallback.scenario': 'Scenario fallback',
        'fallback.inherit': 'Use default',
        'fallback.custom': 'Custom',
        'fallback.none': 'No fallback',
        'fallback.note': 'Replaces the default chain, without trying the default model.',
        'fallback.limit': 'Limit of 16 reached',
        'route.loading': 'Loading the model catalog…',
        'route.catalogFailed': 'Could not load the model catalog',
        'route.readonly': 'Not writable right now, cannot save',
        'route.saveFailed': 'Could not save',
        'route.note': 'The main agent model is managed by the native DSH selector. Default subagent and custom scenario routes apply from the next delegation.',
        'route.sessionNote': 'All subagent routes and dispatch settings in this panel apply only to this session and do not change global defaults.',
        'route.search': 'Search models…',
        'route.noMatch': 'No matching models',
        'route.noMatchHint': 'Try another keyword, or clear the search to see everything',
        'route.selected': 'selected',
        'route.enable': 'Enable dispatch mode',
        'route.enableNote': 'By default, the main agent plans and delegates, and you can turn on collaboration in Advanced settings. Mid-turn config changes wait until the turn ends by default, or you can enable "Apply changes mid-turn" in More settings.',
        'route.enableFailed': 'Could not switch',
        'worktreeIsolation.label': 'Enable Git Worktree isolation by default',
        'worktreeIsolation.hint': 'By default, write tasks in Git repositories use separate worktrees: one per delegate task or orchestrate item. Non-Git workspaces use write leases to coordinate writes in the shared directory.',
        'deleteWorktreeAfterMerge.label': 'Delete worktree automatically after merge',
        'deleteWorktreeAfterMerge.hint': 'Off by default: keeps the worktree after merge and realigns it in place to mainline HEAD so the same subagent can be reused directly via send_message; clean up on the final delivery turn. Turn on to delete the worktree and branch immediately on every merge.',
        'immediateConfigApply.label': 'Apply changes mid-turn',
        'immediateConfigApply.badge': 'KV cache drop',
        'immediateConfigApply.hint': 'Off by default: changes to the system prompt or tool definitions wait until this turn ends to keep cache hits steady. When on: the system prompt and tool definitions refresh right away, and the running main agent gets a notice to switch next step. This breaks the prefix cache, so KV cache hit rate drops sharply on the very next model call, raising cost and latency.',
        'delegateInheritContext.label': 'Inherit main-session history for new delegate subagents',
        'delegateInheritContext.hint': 'Off by default. Enable only for tasks that depend on extensive prior context. New delegate subagents copy parent history recorded before dispatch (including completed steps of the current turn on DSH 0.4.0-alpha.2+, excluding the active dispatch step). Sending history to each subagent’s provider increases initial input. If the provider charges for cached input, a longer main session can increase the cost of each subagent’s first request even on a cache hit. Tool, model or route changes may reduce cache hits. Cross-model inheritance is supported, but an independent Agent Preset still falls back to spawn without history. If the host rejects creation because it lacks fork support, turn this off to retry.',
        'allowed.title': 'Allowed Tools',
        'allowed.search': 'Filter tools…',
        'allowed.empty': 'No matching tools',
        'allowed.reset': 'Reset',
        'allowed.session': 'Only for this session',
        'allowed.sessionClearTitle': 'Turn off "Only for this session"?',
        'allowed.sessionClearMessage': 'Turning this off discards and clears all session-only settings (default subagent route, custom scenario routes, check settings, tool whitelist, and more) and reverts this session to global plugin defaults. This cannot be undone.',
        'allowed.sessionClearConfirm': 'Discard and switch to global',
        'allowed.sessionClearCancel': 'Cancel',
        'allowed.sessionOn': 'All settings in this panel apply only to this session.',
        'allowed.sessionOff': 'Inherits global defaults; edits change the global settings.',
        'allowed.sessionMissing': 'No session is available for saving.',
        'allowed.sessionLoading': 'Loading session settings…',
        'allowed.sessionFailed': 'Could not load session settings',
        'allowed.sessionStorage': 'Session settings storage is unavailable.',
        'more.button': 'More',
        'more.title': 'More dispatch settings',
        'more.close': 'Close',
        'digest.title': 'Prompts & Deliveries',
        'digest.description': 'Review user prompts, main agent replies, and subagent or batch deliveries.',
        'digest.component': 'Optional component',
        'digest.guide': 'Open the DSH right sidebar to review prompts and subagent or batch deliveries for this session. Supervision messages are filtered out. To turn this off, disable the component on the plugin details page.',
        'digest.open': 'Open in right sidebar',
        'digest.search': 'Search prompts, subagents or deliveries…',
        'digest.clear': 'Clear search',
        'digest.refresh': 'Refresh all entries',
        'digest.all': 'All',
        'digest.user': 'User',
        'digest.turn': 'Turn',
        'digest.delegate': 'Subagent',
        'digest.orchestrate': 'Batch',
        'digest.newest': 'Newest first',
        'digest.oldest': 'Oldest first',
        'digest.you': 'You',
        'digest.agent': 'Main agent',
        'digest.deliveries': 'Subagent deliveries',
        'digest.recovered': 'Delivery recovered from message',
        'digest.source': 'User prompt',
        'digest.delivery': 'Subagent delivery',
        'digest.batch': 'Batch delivery',
        'digest.reply': 'Main agent reply',
        'digest.renderMarkdown': 'Render Markdown',
        'digest.showRaw': 'Show raw',
        'digest.markdownFootnotes': 'Footnotes',
        'digest.copy': 'Copy',
        'digest.copied': 'Copied',
        'digest.copyFailed': 'Copy manually',
        'digest.truncated': 'This long entry is shown in part.',
        'digest.locate': 'Go to conversation',
        'digest.missing': 'This turn is not loaded in the conversation yet. Read it here instead.',
        'digest.loading': 'Loading…',
        'digest.empty': 'No entries in this session yet.',
        'digest.noMatches': 'No matching entries.',
        'digest.reset': 'Reset filters',
        'digest.unavailable': 'Prompts & Deliveries is unavailable. Check that the component is enabled on the plugin details page.',
        'digest.error': 'Could not load entries. Refresh to try again.',
        'digest.detailError': 'Could not load the entry. Collapse and reopen to try again.',
        'scenarioRouting.title': 'Scenario & fallback routing',
        'scenarioRouting.globalHint': 'Global setting applied across all workspaces. When enabled, the plugin injects this table into the main agent prompt before each delegation so it can choose a subagent model by scenario. A scenario route is used only when the main agent judges the task matches that scenario; otherwise the default subagent model is used.',
        'scenarioRouting.sessionHint': 'Session-only setting applied only to this session. When enabled, the plugin injects this table into the main agent prompt before each delegation. A scenario route is used only when the main agent judges the task matches that scenario; otherwise the default subagent model is used.',
        'scenarioRouting.preset.batch': 'Cheap batch processing',
        'scenarioRouting.preset.refactor': 'Project refactoring, planning & architecture design',
        'scenarioRouting.preset.debug': 'Complex debugging & root-cause analysis',
        'scenarioRouting.preset.writing': 'Documentation & writing',
        'scenarioRouting.preset.research': 'Lightweight read-only research',
        'scenarioRouting.preset.verification': 'Testing & acceptance verification',
        'scenarioRouting.tag.batch': 'Batch',
        'scenarioRouting.tag.refactor': 'Refactoring',
        'scenarioRouting.tag.debug': 'Debugging',
        'scenarioRouting.tag.writing': 'Writing',
        'scenarioRouting.tag.research': 'Research',
        'scenarioRouting.tag.verification': 'Verification',
        'scenarioRouting.scenario': 'Scenario',
        'scenarioRouting.model': 'Subagent model',
        'scenarioRouting.custom': 'Custom scenario…',
        'scenarioRouting.customPlaceholder': 'Enter a custom scenario name',
        'scenarioRouting.add': 'Add a scenario…',
        'scenarioRouting.delete': 'Remove this route',
        'scenarioRouting.saveFailed': 'Could not save custom scenario model routing.',
        'scenarioRouting.incomplete': 'Enter a scenario and choose a model to apply this route.',
        'scenarioRouting.limit': 'You can add up to 64 custom scenario routes.',
        'scenarioRouting.summaryEmpty': 'No scenarios configured',
        'scenarioRouting.summaryEmptyOff': 'No active scenarios; all subagents use the default route.',
        'scenarioRouting.summaryCount': '{count} rules',
        'scenarioRouting.summaryOff': '{count} configured · enable to apply',
        'scenarioRouting.summaryDrafts': '{count} incomplete draft(s)',
        'scenarioRouting.manage': 'Manage',
        'scenarioRouting.edit': 'Edit',
        'scenarioRouting.modalTitle': 'Scenario & fallback routing',
        'scenarioRouting.scopeGlobal': 'Global',
        'scenarioRouting.scopeSession': 'This session',
        'scenarioRouting.statusOff': 'Off · pre-editing',
        'scenarioRouting.listHeading': 'Scenarios',
        'scenarioRouting.customScenarios': 'Custom scenarios',
        'scenarioRouting.emptyTitle': 'No custom scenarios yet',
        'scenarioRouting.emptyHint': 'Pick a common preset below to quick-add, or create a custom scenario.',
        'scenarioRouting.unnamed': 'Untitled scenario',
        'scenarioRouting.editing': 'Editing',
        'scenarioRouting.typeLabel': 'Scenario type',
        'scenarioRouting.typePreset': 'Preset',
        'scenarioRouting.typeCustom': 'Custom',
        'scenarioRouting.label': 'Scenario label',
        'scenarioRouting.emptyLabel': 'Custom label',
        'scenarioRouting.saveCopy': 'Save custom scenario',
        'scenarioRouting.copySaved': 'Custom scenario saved',
        'scenarioRouting.library': 'Saved scenarios',
        'scenarioRouting.apply': 'Apply scenario',
        'scenarioRouting.emptyLibrary': 'No saved scenarios',
        'scenarioRouting.removeCopy': 'Delete copy',
        'scenarioRouting.confirmRemove': 'Confirm delete',
        'scenarioRouting.libraryError': 'Cannot access saved scenarios. Check local storage.',
        'scenarioRouting.presetLabel': 'Choose preset scenario',
        'scenarioRouting.customLabel': 'Scenario description (injected into main prompt)',
        'scenarioRouting.customRequired': 'Enter a scenario description',
        'scenarioRouting.modelRequired': 'Select a subagent model',
        'scenarioRouting.agentPresetLabel': 'Agent Preset',
        'scenarioRouting.presetFollowDefault': 'Follow default subagent',
        'scenarioRouting.presetForceInherit': 'Force inherit main agent',
        'scenarioRouting.presetForkNotice': 'Uses spawn automatically; does not inherit main-session history',
        'scenarioRouting.footerHint': 'Falls back to the default subagent when unmatched; applies from the next delegation.',
        'scenarioRouting.saving': 'Saving…',
        'scenarioRouting.saved': 'Saved',
        'scenarioRouting.done': 'Done',
        'scenarioRouting.close': 'Close',
        'peerReadOnlyConsult.label': 'Allow peer consultation',
        'peerReadOnlyConsult.hint': 'Read-only peers can share reading indexes and consult each other without notifying the main agent. Changing indexes may repeatedly inject summaries, increasing context and token usage. Consultation can reduce duplicate searches but may not save time.',
        'collaboration.label': 'Allow main agent collaboration',
        'collaboration.badge': 'Testing',
        'collaboration.hint': 'When off (default), post-dispatch waiting is implemented purely via a recency reminder appended to the tool receipt, with no other interception mechanism and no guarantee of completely blocking main-agent drift. When enabled, delegation is still prioritized while the main agent may read, write, and run commands as permitted; collaboration may increase model costs and write conflicts without guaranteeing higher efficiency.',
        'allowed.origins': 'Show tool sources',
        'allowed.unknown': 'Unknown',
        'allowed.pending': 'Sources not yet synced',
        'behavior.title': 'Subagent behavior',
        'behavior.settings': 'Settings',
        'guide.title': 'Cache results',
        'guide.close': 'Back to settings',
        'guide.source': 'The plugin author collected these anonymized results using one API relay’s “优惠” (discount) tier. The main agent used Astra (xhigh). All subagents used Astra (low). The same subagents handled repeated assignments throughout the test.',
        'guide.sample': 'Request gaps and cache hits',
        'guide.history': 'Five subagents inherited the main session’s history. Their first requests averaged about 144,000 input tokens. The table groups subsequent requests by the time between consecutive completions for each subagent.',
        'guide.gap': 'Time between completions',
        'guide.requests': 'Requests',
        'guide.hits': 'Input cache hit rate',
        'guide.short': 'Under 5 min',
        'guide.long': '5 min or more',
        'guide.caveat': 'Gaps include request processing time and can exceed the actual idle time. Only 7 requests had gaps of at least 5 minutes, too few to establish a 5-minute cache lifetime (TTL).',
        'guide.timeout': 'Use your provider’s published TTL as a starting point for the subagent archive timeout. If no TTL is available, check your billing records for a consistent drop in cache hits as gaps grow. Adjust the timeout accordingly.',
        'behavior.interval': 'Check every {n} s',
        'behavior.count': 'Up to {n} checks',
        'behavior.off': 'Checks off',
        'behavior.unlimited': 'Unlimited checks',
        'reuse.label': 'Subagent reuse policy',
        'reuse.guide': 'Use Adaptive for related follow-ups to avoid repeating instructions. Choose Prefer reuse for repeated work on the same feature. Independent avoids replaying long or unrelated histories, but requires a fresh brief.',
        'reuse.short': 'Adaptive',
        'reuse.adaptive.note': 'The main agent decides based on how closely tasks are related. It can keep the same subagent and context for changes to one feature or start a new subagent for unrelated work without giving a reason.',
        'reuse.strict.note': 'The main agent must reuse an idle subagent when the model, preset, working directory and other requirements match. It must explain any exception.',
        'reuse.independent.note': 'Start a new subagent for each new task. Finished subagents stay inactive. Running subagents can still receive additional instructions.',
        'reuse.ttl': 'Defaults to 5 minutes. Set to 0 to disable automatic archiving. Match this limit to the model provider’s prompt cache lifetime (TTL). Idle time starts when the last task ends. At the limit, the subagent is automatically archived and cannot be reused.',
        'reuse.hint': 'For a 30-minute cache TTL, set the limit to 30 minutes. Archiving preserves history and worktrees. Increasing or disabling the limit does not reactivate archived subagents.',
        'reuse.strict': 'Prefer reuse',
        'reuse.adaptive': 'Adaptive (default)',
        'reuse.independent': 'Independent',
        'reuse.timeout': 'Subagent archive timeout (min)',
        'reuse.invalid': 'Enter an integer from 0 to 525600.',
        'allowed.hint': 'Whitelist-driven: checked = allowed for the main agent; unchecked (including new plugin tools) = blocked automatically.',
        'supervise.label': 'Subagent check interval (seconds)',
        'supervise.hint': 'Default 600 seconds (10 minutes). The main agent checks running subagents at this interval; changes apply immediately. Range 10–86400.',
        'supervise.invalid': 'Enter an integer between 10 and 86400',
        'supervise.saveFailed': 'Could not save',
        'supervise.readonly': 'Not writable right now, cannot save',
        'supervise.countLabel': 'Subagent check count',
        'supervise.unlimitedLabel': 'Unlimited checks',
        'supervise.unlimitedValue': 'Unlimited',
        'supervise.countHint': 'Default 3; set 0 to turn checks off. Turn on Unlimited checks to keep checking until the subagent stops, delivers, or ends. Range 0–20.',
        'supervise.countInvalid': 'Enter an integer between 0 and 20',
        'supervise.reasoningLabel': 'Subagent thinking summary',
        'supervise.reasoningEnableLabel': 'Enable thinking summary',
        'supervise.reasoningOffValue': 'Off',
        'supervise.reasoningTokensLabel': 'Thinking summary token cap',
        'supervise.reasoningHint': 'Off by default. Turn on the switch to include live subagent thinking in supervision checks and enable the thinking summary token cap input (thinking excerpt only, separate from text and tool budgets). Estimated conservatively at worst-case tokenization (1 CJK/non-ASCII char ≈ 2 tokens, 3 ASCII letters/digits ≈ 1 token, punctuation ≈ 1 token) without splitting English words. Range 1–2000, default 200.',
        'supervise.reasoningInvalid': 'Enter an integer between 1 and 2000',
        'pluginPage.summary': 'Manage the global dispatch defaults here; per-session overrides live in the conversation "Dispatch" panel.',
        'pluginPage.title': 'Global dispatch settings',
        'pluginPage.subtitle': 'These settings write the plugin global configuration and apply to every workspace and new session.',
        'pluginPage.scopeNote': 'Per-session overrides live in the conversation "Dispatch" panel; this page edits global configuration only.',
        'pluginPage.section.master': 'Dispatch master switch',
        'pluginPage.section.worker': 'Default subagent',
        'pluginPage.section.scenario': 'Scenario & fallback routing',
        'pluginPage.section.supervise': 'Runtime supervision',
        'pluginPage.section.advanced': 'Advanced dispatch options',
        'pluginPage.section.tools': 'Main agent allowed tools',
        'pluginPage.advancedHint': 'These options apply to every session and can be adjusted here without opening a secondary dialog.',
        'pluginPage.toolsCount': '{allowed} of {total} tools allowed',
        'pluginPage.toolsFiltered': '{visible} of {total} tools match',
        'pluginPage.toolsSaving': 'Saving…',
        'pluginPage.toolsSaved': 'Saved',
        'pluginPage.catalogLoading': 'Loading the model catalog…',
        'pluginPage.catalogFailed': 'Could not load the model catalog',
        'pluginPage.presetsFailed': 'Could not load the Agent Preset roster; stored values are preserved.',
        'pluginPage.readonly': 'Not writable right now, cannot save',
        'pluginPage.loading': 'Reading the global configuration…',
        'pluginPage.save': 'Save',
        'pluginPage.saving': 'Saving…',
        'draft.conflict': 'The configuration changed elsewhere. Your draft is kept; discard it and reload before trying again.',
        'draft.invalid': 'Some unsaved input is invalid. Please fix it first.',
        'draft.partialSave': 'Some settings were saved; the remaining changes were not written. Please retry.',
        'detail.label': 'Details',
        'detail.group': 'Detail description mode',
        'detail.minimal': 'Minimal',
        'detail.tooltip': '? Tips',
        'detail.expanded': 'Full',
      }

      const baseStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        height: '28px',
        padding: '0 10px',
        borderRadius: '999px',
        border: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        fontSize: '12px',
        lineHeight: 1,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      }
      // A lit control borrows the host's brand and ghost-active fills so it reads right in both themes.
      const onStyle = {
        borderColor: 'var(--dsw-alias-brand-primary, currentColor)',
        background: 'var(--dsw-alias-button-ghost-active-fill, color-mix(in srgb, currentColor 16%, transparent))',
      }
      // === [client-part: 02-policy-and-tools.js] ===
      // ---- Default routes -------------------------------------------------------------------
      // The official subagent model selection owns the default worker model. The plugin only
      // stores its reasoning effort, which is read on every delegation.
      const WORKER = {
        ns: NS,
        fields: { effort: 'workerReasoningEffort', clear: 'empty' },
      }

      const routeKey = (provider, model) => JSON.stringify([provider, model])

      function parseRouteKey(key) {
        try {
          const v = JSON.parse(key)
          return Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string'
            ? { provider: v[0], model: v[1] }
            : undefined
        } catch {
          return undefined
        }
      }

      /** Read a stored route out of a config section; absent fields read as empty. */
      function routeOf(fields, value) {
        const get = (name) => (typeof value?.[name] === 'string' ? value[name] : '')
        return { provider: get(fields.provider), model: get(fields.model), effort: get(fields.effort) }
      }

      /** Set one effort, or clear it the way its field expects. No effort lets the model use its own default. */
      function effortOp(fields, effort) {
        if (effort !== '') return { op: 'set', path: [fields.effort], value: effort }
        return fields.clear === 'empty'
          ? { op: 'set', path: [fields.effort], value: '' }
          : { op: 'unset', path: [fields.effort] }
      }

      /** Write a complete route; `fields.clear` says how an empty effort is stored. */
      function routeOps(fields, route) {
        return [
          { op: 'set', path: [fields.provider], value: route.provider },
          { op: 'set', path: [fields.model], value: route.model },
          effortOp(fields, route.effort),
        ]
      }

      /** The catalog entry for a stored route, or undefined when it is not offered any more. */
      function findModel(groups, route) {
        for (const group of groups) {
          if (group.id !== route.provider) continue
          const model = group.models.find((m) => m.id === route.model)
          if (model !== undefined) return model
        }
        return undefined
      }

      /**
       * Narrow the catalog to what a free-text query matches. A provider name matches every model it
       * offers; otherwise model ids and display names are matched. An empty query is the whole catalog.
       */
      function filterGroups(groups, query) {
        const needle = query.trim().toLowerCase()
        if (needle === '') return groups
        const hit = (text) => text.toLowerCase().includes(needle)
        const matched = new Map()
        const kept = []
        for (const group of groups) {
          if (hit(group.id) || hit(group.name ?? '')) {
            kept.push(group)
            matched.set(group.id, group.models.length)
            continue
          }
          const models = group.models.filter((model) => hit(model.id) || hit(model.name ?? ''))
          if (models.length === 0) continue
          matched.set(group.id, models.length)
          kept.push(models.length === group.models.length ? group : { ...group, models })
        }
        return kept
      }

      /** How many models a catalog holds, for the match counter next to the filter. */
      function countModels(groups) {
        return groups.reduce((total, group) => total + group.models.length, 0)
      }

      /** Write one route and confirm it landed. Returns an error message, or null on success. */
      async function saveRoute(scope, fields, route, t) {
        const snapshot = scope.getSnapshot()
        if (snapshot.status !== 'ready' || !snapshot.writable) return t('route.readonly')
        try {
          await scope.mutate(routeOps(fields, route), snapshot.revision)
        } catch (reason) {
          // Not `instanceof Error`: remote failures can be plain { code, message } objects.
          return typeof reason?.message === 'string' && reason.message !== '' ? reason.message : t('route.saveFailed')
        }
        const stored = routeOf(fields, scope.getSnapshot().value)
        const landed =
          stored.provider === route.provider && stored.model === route.model && stored.effort === route.effort
        return landed ? null : t('route.saveFailed')
      }

      // ---- Supervision interval -------------------------------------------------------------
      // The host stores `superviseIntervalSeconds` as a number with a schema default, so a
      // missing value, a string, a fraction, or a number out of range all read as the default.

      /** The stored interval when it is a valid integer, else the schema default of 600. */
      function intervalOf(value) {
        const raw = value?.[INTERVAL.key]
        return typeof raw === 'number' && Number.isInteger(raw) && raw >= INTERVAL.min && raw <= INTERVAL.max
          ? raw
          : INTERVAL.fallback
      }

      /**
       * Parse a typed interval. Trimmed text only: digits, no sign, no decimal point, no
       * exponent. An empty field means "back to the default", which is written as 600.
       */
      function parseInterval(text) {
        const trimmed = String(text ?? '').trim()
        if (trimmed === '') return { ok: true, seconds: INTERVAL.fallback, empty: true }
        if (!/^[0-9]+$/.test(trimmed)) return { ok: false, empty: false }
        const seconds = Number(trimmed)
        if (!Number.isSafeInteger(seconds) || seconds < INTERVAL.min || seconds > INTERVAL.max) {
          return { ok: false, empty: false }
        }
        return { ok: true, seconds, empty: false }
      }

      // ---- Supervision notice count ---------------------------------------------------------
      // `superviseMaxNoticesPerChild` caps how many patrol notices one child may trigger; 0
      // turns patrol off entirely. `superviseUnlimited` overrides the cap and keeps checking
      // until the child stops, delivers, or ends. Both are volatile host config fields.

      /** The stored notice count when it is a valid integer in range, else the default of 3. */
      function patrolCountOf(value) {
        const raw = value?.[PATROL_COUNT.key]
        return typeof raw === 'number' &&
          Number.isInteger(raw) &&
          raw >= PATROL_COUNT.min &&
          raw <= PATROL_COUNT.max
          ? raw
          : PATROL_COUNT.fallback
      }

      /** Whether unlimited patrol is switched on. Only a literal `true` counts. */
      function unlimitedOf(value) {
        return value?.[PATROL_COUNT.unlimitedKey] === true
      }

      /**
       * Parse a typed notice count. Trimmed text only: digits, no sign, no decimal point.
       * An empty field means "back to the default", which is written as 3.
       */
      function parsePatrolCount(text) {
        const trimmed = String(text ?? '').trim()
        if (trimmed === '') return { ok: true, count: PATROL_COUNT.fallback, empty: true }
        if (!/^[0-9]+$/.test(trimmed)) return { ok: false, empty: false }
        const count = Number(trimmed)
        if (!Number.isSafeInteger(count) || count < PATROL_COUNT.min || count > PATROL_COUNT.max) {
          return { ok: false, empty: false }
        }
        return { ok: true, count, empty: false }
      }

      // ---- Supervision thinking summary ----------------------------------------------------
      // `superviseReasoningSummaryEnabled` gates live thinking excerpts; the cap
      // `superviseReasoningSummaryMaxTokens` counts worst-case tokens for the thinking excerpt only.

      /** The stored token cap when it is a valid integer in range, else the default of 200. */
      function reasoningSummaryMaxTokensOf(value) {
        const raw = value?.[REASONING_SUMMARY.key]
        return typeof raw === 'number' &&
          Number.isInteger(raw) &&
          raw >= REASONING_SUMMARY.min &&
          raw <= REASONING_SUMMARY.max
          ? raw
          : REASONING_SUMMARY.fallback
      }

      /** Whether live thinking summaries are switched on. Only a literal `true` counts. */
      function reasoningSummaryEnabledOf(value) {
        return value?.[REASONING_SUMMARY.enabledKey] === true
      }

      /**
       * Parse a typed token cap. Trimmed text only: digits, no sign, no decimal point.
       * An empty field means "back to the default", which is written as 200.
       */
      function parseReasoningSummaryMaxTokens(text) {
        const trimmed = String(text ?? '').trim()
        if (trimmed === '') return { ok: true, tokens: REASONING_SUMMARY.fallback, empty: true }
        if (!/^[0-9]+$/.test(trimmed)) return { ok: false, empty: false }
        const tokens = Number(trimmed)
        if (!Number.isSafeInteger(tokens) || tokens < REASONING_SUMMARY.min || tokens > REASONING_SUMMARY.max) {
          return { ok: false, empty: false }
        }
        return { ok: true, tokens, empty: false }
      }

      // ---- Allowed tools --------------------------------------------------------------------
      // The base whitelist mirrors DEFAULT_ALLOWED_TOOLS in lib/tool-surface.js. ADR-0004's
      // optional Team tools and default-blocked native tools mirror lib/gate.js.
      // Prefer the read-only Remote catalog; older hosts publish volatile config fields.
      // Neither source changes the shipped whitelist or grants additional permissions.
      const DEFAULT_ALLOWED_TOOLS = [
        'delegate',
        'orchestrate',
        'delegate_status',
        'worktree_manage',
        'enter_worktree',
        'exit_worktree',
        'send_message',
        'interrupt_agent',
        'todo_write',
        'ask_user_question',
      ]
      const COLLABORATION_TOOLS = ['read', 'glob', 'grep', 'write', 'edit', 'bash', 'pwsh', 'apply_patch']
      const COLLABORATION_ALIASES = [
        'ops_inspect_local_file', 'ops_read_files', 'ops_glob', 'ops_grep', 'ops_write_file',
        'ops_edit_file', 'ops_bash', 'ops_pwsh', 'ops_apply_patch',
      ]
      const NATIVE_TEAM_TOOLS = [
        'team_task_create',
        'team_task_list',
        'team_task_get',
        'team_task_update',
      ]
      /** The whitelist key the panel reads and writes. */
      const ALLOW_KEY = 'allowedTools'
      /** The read-only config field the host publishes the live catalog into. */
      const CATALOG_KEY = 'toolCatalog'

      /** A string array config field, tolerating a missing or oddly shaped value. */
      function namesOf(value, key) {
        const raw = value?.[key]
        return Array.isArray(raw) ? raw.filter((name) => typeof name === 'string' && name !== '') : []
      }

      /**
       * The live catalog the server half published: every tool the running host offers,
       * including the ones other plugins and MCP servers registered. Absent (or empty) on
       * an older host or before the first publish, which leaves the shipped list alone.
       */
      function catalogOf(value) {
        return namesOf(value, CATALOG_KEY)
      }

      /**
       * The catalog to render. A settings write commits the profile's raw value into every
       * volatile field the Loader was handed (lib/catalog.js), so for the instant between
       * that commit and the plugin publishing the catalog again the panel would read an
       * empty list and drop back to its shipped-name fallback. An empty read is never a real
       * catalog, so the last non-empty one stands in for it.
       */
      function catalogFor(value, remembered) {
        const live = catalogOf(value)
        return live.length > 0 ? live : remembered ?? []
      }

      function shippedToolsOf(catalog, collaborate = false) {
        const team = NATIVE_TEAM_TOOLS.filter((name) => catalog.includes(name))
        const extra = collaborate ? [...COLLABORATION_TOOLS, ...COLLABORATION_ALIASES.filter((name) => catalog.includes(name))] : []
        return [...DEFAULT_ALLOWED_TOOLS, ...extra, ...team]
      }

      /**
       * The base whitelist and registered Team support come first. Other catalog or profile
       * names are listed alphabetically, including native tools a profile can opt in to.
       */
      function toolListOf(value, catalog = catalogOf(value)) {
        const listed = shippedToolsOf(catalog)
        const seen = new Set(listed)
        const extras = new Set()
        for (const name of catalog) {
          if (seen.has(name)) continue
          extras.add(name)
        }
        for (const name of namesOf(value, ALLOW_KEY)) {
          if (seen.has(name)) continue
          extras.add(name)
        }
        return [...listed, ...[...extras].sort((a, b) => a.localeCompare(b))]
      }

      /**
       * Mirrors the host's resolveEffectiveAllowedTools() for the settings catalog. An
       * explicit array replaces the defaults (`[]` included).
       */
      function allowedSetOf(value, catalog = catalogOf(value)) {
        if (!Array.isArray(value?.[ALLOW_KEY])) {
          return new Set(shippedToolsOf(catalog, value?.mainAgentCollaborationEnabled === true))
        }
        return new Set(namesOf(value, ALLOW_KEY))
      }

      /** Case-insensitive substring match on the tool name; an empty query keeps every row. */
      function filterTools(names, query) {
        const needle = String(query ?? '').trim().toLowerCase()
        if (needle === '') return names
        return names.filter((name) => name.toLowerCase().includes(needle))
      }

      /**
       * A set equal to the current defaults clears the override.
       */
      function allowOps(checked, value, catalog = catalogOf(value)) {
        const next = new Set(checked)
        const list = [...next]
        const defaults = shippedToolsOf(catalog, value?.mainAgentCollaborationEnabled === true)
        const isDefault = list.length === defaults.length && defaults.every((name) => next.has(name))
        return [isDefault ? { op: 'unset', path: [ALLOW_KEY] } : { op: 'set', path: [ALLOW_KEY], value: list }]
      }

      /** Back to the shipped list: the key cleared, so the schema default applies again. */
      function resetAllowOps() {
        return [{ op: 'unset', path: [ALLOW_KEY] }]
      }
      // === [client-part: 03-session-remote.js] ===

      // The Web ModuleLoader loads this factory as a script, not as ESM. The shared session
      // codecs are inlined above from lib/session-codecs.js; these aliases keep the existing
      // Remote names and injection key used by the mount below.
      const SESSION_REMOTE_PACKAGE = SESSION_TOOLS_PACKAGE
      const SESSION_REMOTE = SESSION_TOOLS_NAMESPACE
      const SESSION_REMOTE_INJECT = 'remote:' + SESSION_TOOLS_NAMESPACE

      function mountSessionRemote(ctx) {
        const unavailable = () => new Error('Session tools Remote is unavailable')
        let stopped = false
        let service
        let unmount
        let injectFiber
        let injectTimeout
        let closing
        let resolveReady, rejectReady
        const ready = new Promise((resolve, reject) => {
          resolveReady = resolve
          rejectReady = reject
        })
        const setup = Promise.resolve().then(async () => {
          if (stopped || typeof ctx.remote?.$mount !== 'function') throw unavailable()
          unmount = await ctx.remote.$mount({
            package: SESSION_REMOTE_PACKAGE,
            descriptors: createSessionToolsDescriptors(),
          })
          if (typeof unmount !== 'function') throw new Error('Session tools Remote registration was not confirmed')
          if (stopped) return
          if (typeof ctx.inject !== 'function') {
            service = typeof ctx.get === 'function' ? ctx.get(SESSION_REMOTE_INJECT) : ctx.remote?.[SESSION_REMOTE]
            if (!service) throw unavailable()
            resolveReady()
            return
          }

          injectTimeout = setTimeout(() => {
            rejectReady(new Error('Timed out waiting for Session tools Remote injection'))
          }, 5000)
          injectFiber = ctx.inject([SESSION_REMOTE_INJECT], (scopedCtx) => {
            if (stopped) return
            try {
              const injected = scopedCtx.remote[SESSION_REMOTE]
              if (!injected) throw unavailable()
              scopedCtx.on('dispose', () => {
                if (service === injected) service = undefined
              })
              service = injected
              // Cordis fibers are thenable. Wait for activation after the callback binds the service.
              void activation.then(resolveReady, rejectReady)
            } catch (error) {
              rejectReady(error)
            }
          })
        })
        const activation = setup.then(() => injectFiber)
        void activation.catch(rejectReady)
        void ready.then(() => clearTimeout(injectTimeout), () => dispose().catch(() => {}))

        function dispose() {
          if (closing) return closing
          stopped = true
          service = undefined
          clearTimeout(injectTimeout)
          rejectReady(unavailable())
          // Wait only for setup to acquire the handles. Activation may still be pending.
          closing = setup.catch(() => {}).then(async () => {
            try {
              await injectFiber?.dispose?.()
            } finally {
              if (typeof unmount === 'function') await unmount()
            }
          })
          return closing
        }

        return {
          async call(method, ...args) {
            await ready
            if (typeof service?.[method] !== 'function') throw unavailable()
            const { ok, value, error } = await service[method](...args)
            if (ok !== true) throw error ?? new Error('Session tools Remote call failed')
            if (value?.ok === false) throw value.error
            if (method !== TOOL_CATALOG_METHOD && method !== CLIENT_LOCALE_METHOD && value?.sessionId !== args[0]) {
              throw new Error('Session tools Remote returned a different session')
            }
            return value
          },
          dispose,
        }
      }

      // Share one request per observed session. Evict on the last unmount, including
      // pending timers and listeners, so a late reply cannot reach a different panel.
      function liveReader(ctx, load, events) {
        const records = new Map()
        const listen = (record, target, method, event, schedule) => {
          if (typeof target?.[method] !== 'function') return
          try {
            const release = target[method](event, schedule)
            if (typeof release === 'function') record.releases.push(release)
          } catch { /* The host may not expose this event. */ }
        }
        return {
          read: key => records.get(key)?.value,
          invalidate(key) {
            records.get(key)?.schedule()
          },
          subscribe(key, notify) {
            let record = records.get(key)
            if (!record) {
              record = { listeners: new Set(), releases: [] }
              records.set(key, record)
              const refresh = async () => {
                record.timer = undefined
                const token = record.token = {}
                let next
                try {
                  const value = await load(key)
                  if (value?.ok !== false) next = value
                } catch { /* Read-only enhancements are optional on older hosts. */ }
                if (records.get(key) !== record || record.token !== token) return
                record.value = next
                for (const listener of record.listeners) listener()
              }
              const schedule = () => {
                if (record.timer === undefined) record.timer = setTimeout(refresh, 180)
              }
              record.schedule = schedule
              for (const event of events) {
                listen(record, ctx.remote, '$on', event, schedule)
                listen(record, ctx, 'on', event, schedule)
              }
              if (!events.includes('connection/reset')) {
                listen(record, ctx, 'on', 'connection/reset', schedule)
              }
              void refresh()
            }
            record.listeners.add(notify)
            notify()
            return () => {
              record.listeners.delete(notify)
              if (record.listeners.size) return
              records.delete(key)
              clearTimeout(record.timer)
              for (const release of record.releases) release()
            }
          },
        }
      }

      function useLiveRead(reader, key) {
        const [, refresh] = React.useReducer(n => n + 1, 0)
        React.useEffect(() => {
          if (key) return reader?.subscribe(key, refresh)
        }, [reader, key])
        return key ? reader?.read(key) : undefined
      }
      // === [client-part: 04-governance-and-state.js] ===

      function GovernanceRow({ governance, sessionId, t }) {
        const data = useLiveRead(governance, sessionId)
        const counts = data?.counts
        const syncedCount = Array.isArray(data?.worktrees) ? data.worktrees.filter((w) => w?.state === 'synced').length : 0
        if (!counts || !(counts.activeLeases || counts.worktreePendingReview || counts.running || syncedCount > 0)) return null
        const base = `${t('governance.leases')} ${counts.activeLeases} · ${t('governance.pending')} ${counts.worktreePendingReview}`
        return h('div', { 'data-session-panel-row': '' },
          h('span', { 'data-row-part': 'body' },
            h('span', { 'data-row-part': 'icon', 'aria-hidden': 'true' },
              h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 },
                h('path', { d: 'M6 2h4v4H6zM2 10h4v4H2zM10 10h4v4h-4zM8 6v2M4 10V8h8v2' }))),
            h('span', { 'data-row-part': 'content' },
              syncedCount > 0 ? `${base} · ${t('governance.synced')} ${syncedCount}` : base)))
      }

      // The governance overlay sits inside a host popup whose width it must never request.
      // Keep its compact typography and clipping local to this read-only detail list.
      const GOVERNANCE_ROUTE_INLINE_MAX = 24
      const GOVERNANCE_WORKTREE_LABEL_KEYS = {
        active: 'governance.worktreeActive', ready_for_review: 'governance.worktreeReady',
        merge_conflict: 'governance.worktreeConflict', cleanup_failed: 'governance.worktreeCleanupFailed',
        merged: 'governance.worktreeMerged', synced: 'governance.worktreeSynced',
        discarded: 'governance.worktreeDiscarded',
      }
      const governanceLabelStyle = {
        color: 'var(--dsw-alias-label-secondary, inherit)', fontWeight: 400, lineHeight: 1.4, whiteSpace: 'nowrap',
      }
      const governanceValueStyle = {
        margin: 0, minWidth: 0, maxWidth: '100%', overflow: 'hidden', fontWeight: 400, lineHeight: 1.4, whiteSpace: 'nowrap',
      }
      const governanceClipStyle = {
        display: 'block', minWidth: 0, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }
      const governanceCompoundStyle = {
        display: 'flex', alignItems: 'baseline', minWidth: 0, maxWidth: '100%', overflow: 'hidden', whiteSpace: 'nowrap',
      }
      const governanceFixedStyle = { flex: '0 0 auto', whiteSpace: 'nowrap' }
      const governanceFlexibleStyle = { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
      // Full values omitted from the compact visual text remain readable by assistive technology.
      const governanceHiddenStyle = {
        position: 'absolute', width: '1px', height: '1px', padding: 0, margin: '-1px', overflow: 'hidden',
        clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap', border: 0,
      }

      /** Accept both Windows and POSIX separators without asking the host for its platform. */
      function governanceBaseName(location) {
        return location.replace(/[\\/]+$/, '').split(/[\\/]+/).pop() || location
      }

      /** A fact's title is always its untruncated value; visible abbreviations get equivalent accessible text. */
      function governanceValueNodes(fact) {
        const abbreviated = fact.accessible !== undefined
        const visual = fact.parts
          ? h('span', { 'aria-hidden': abbreviated ? 'true' : undefined, style: governanceCompoundStyle }, ...fact.parts)
          : h('span', { 'aria-hidden': abbreviated ? 'true' : undefined, style: governanceClipStyle }, fact.text)
        return abbreviated
          ? [visual, h('span', { key: 'accessible', 'data-governance-full': '', style: governanceHiddenStyle }, fact.accessible)]
          : [visual]
      }

      function GovernanceDetails({ governance, sessionId, itemId, t }) {
        const snapshot = useLiveRead(governance, sessionId)
        const child = snapshot?.children.find(row => row.childId === itemId)
        React.useEffect(() => {
          if (!sessionId || !itemId) return
          const current = governance?.read?.(sessionId)
          if (current && !current.children.some(row => row.childId === itemId)) {
            governance.invalidate?.(sessionId)
          }
        }, [governance, sessionId, itemId])
        if (!child) return null
        const { activeRoute: route, routeSource: source, worktree, writeScope, lastRetriedAt } = child
        const facts = []
        const add = (label, value) => {
          if (typeof value !== 'string' || value.trim() === '') return
          facts.push({ label, text: value })
        }
        if (route) {
          const inline = `${route.provider}/${route.model}`
          const full = [inline, route.reasoningEffort].filter(Boolean).join(' · ')
          if (inline.length <= GOVERNANCE_ROUTE_INLINE_MAX) add(t('governance.route'), full)
          else {
            // Long routes lead with the model itself; hide its namespaces but keep the full route.
            const visibleModel = governanceBaseName(route.model)
            facts.push({
              label: t('governance.route'),
              text: [visibleModel, route.reasoningEffort].filter(Boolean).join(' · '), full, accessible: full,
              parts: [
                h('span', { key: 'model', style: governanceFlexibleStyle }, visibleModel),
                ...(route.reasoningEffort ? [
                  h('span', { key: 'separator', style: governanceFixedStyle }, ' · '),
                  h('span', { key: 'effort', style: { ...governanceFixedStyle, maxWidth: '60%', overflow: 'hidden', textOverflow: 'ellipsis' } }, route.reasoningEffort),
                ] : []),
              ],
            })
          }
        }
        if (source) add(t('governance.source'), [source.kind, source.scenarioKey].filter(Boolean).join(' · '))
        if (worktree) {
          const state = Object.hasOwn(GOVERNANCE_WORKTREE_LABEL_KEYS, worktree.state)
            ? t(GOVERNANCE_WORKTREE_LABEL_KEYS[worktree.state]) : worktree.state
          const conflicts = Array.isArray(worktree.conflictFiles) ? worktree.conflictFiles.length : 0
          if (conflicts === 0) add('Worktree', state)
          else {
            const count = fillTemplate(t(conflicts === 1 ? 'governance.conflictOne' : 'governance.conflictMany'), { n: conflicts })
            facts.push({
              label: 'Worktree', text: `${state} · ${count}`,
              parts: [
                h('span', { key: 'state', style: governanceFlexibleStyle }, state),
                h('span', { key: 'separator', style: governanceFixedStyle }, ' · '),
                h('span', { key: 'conflicts', style: governanceFixedStyle }, count),
              ],
            })
          }
        }
        const scope = Array.isArray(writeScope) ? writeScope : []
        if (child.readOnly) {
          const readonly = t('governance.readonly')
          if (scope.length) {
            const paths = scope.join('\n')
            facts.push({ label: t('governance.scope'), text: readonly, full: paths, accessible: `${readonly}\n${paths}` })
          } else add(t('governance.scope'), readonly)
        } else if (scope.length === 1) {
          const location = scope[0]
          facts.push({ label: t('governance.scope'), text: governanceBaseName(location), full: location, accessible: location })
        } else if (scope.length > 1) {
          const count = fillTemplate(t('governance.scopeCount'), { n: scope.length })
          const paths = scope.join('\n')
          facts.push({ label: t('governance.scope'), text: count, full: paths, accessible: `${count}\n${paths}` })
        }
        // Keep retry and fallback counts visible at zero, as complete non-shrinking fields.
        const retry = `${child.retryCount} / ${child.maxRetries ?? '—'}`
        const fallback = `${t('governance.fallback')} ${child.fallbackCount}`
        facts.push({
          label: t('governance.retry'), text: `${retry} · ${fallback}`,
          parts: [
            h('span', { key: 'retry', style: governanceFixedStyle }, retry),
            h('span', { key: 'separator', style: governanceFixedStyle }, ' · '),
            h('span', { key: 'fallback', style: governanceFixedStyle }, fallback),
          ],
        })
        add(t('governance.failure'), child.lastFailureCode)
        add(t('governance.reason'), child.lastRetryReason)
        if (lastRetriedAt !== null && lastRetriedAt !== undefined) {
          add(t('governance.time'), new Date(lastRetriedAt).toLocaleString())
        }
        add(t('governance.reuse'), child.reuseStatus)
        return h('dl', { style: { margin: 0, display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)',
          columnGap: '8px', rowGap: '2px', width: '100%', minWidth: 0, maxWidth: '100%', boxSizing: 'border-box',
          overflow: 'hidden', fontSize: '12px', fontWeight: 400, lineHeight: 1.4,
          whiteSpace: 'nowrap', overflowWrap: 'normal', wordBreak: 'normal' } },
        facts.flatMap(fact => [
          h('dt', { key: fact.label, style: governanceLabelStyle }, fact.label),
          h('dd', { key: fact.label + ':value', title: fact.full ?? fact.text, style: governanceValueStyle },
            ...governanceValueNodes(fact)),
        ]))
      }

      function toSessionRoute({ provider, model, effort }) {
        if (!provider.trim() || !model.trim()) return null
        const reasoningEffort = normalizeReasoningEffort(effort)
        return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
      }

      function fromSessionRoute(route) {
        return { provider: route?.provider ?? '', model: route?.model ?? '', effort: route?.reasoningEffort ?? '' }
      }

      /**
       * Copy valid global scenario routes, ignoring malformed optional entries.
       * @param {unknown} plugin
       * @returns {{scenario: string, scenarioLabel?: string, provider: string, model: string, reasoningEffort?: string, agentPreset?: string, enabled?: boolean, fallbackRoutes?: {provider: string, model: string, reasoningEffort?: string}[]}[]}
       */
      function scenarioEntriesOf(plugin) {
        if (!Array.isArray(plugin?.scenarioRoutingEntries)) return []
        const entries = []
        for (const item of plugin.scenarioRoutingEntries) {
          try {
            const entry = { ...item }
            // Spread nested routes into this realm too, so the strict plain-object codec
            // accepts config objects handed in from the host.
            if (Array.isArray(entry.fallbackRoutes)) {
              entry.fallbackRoutes = entry.fallbackRoutes.map((route) =>
                route !== null && typeof route === 'object' && !Array.isArray(route) ? { ...route } : route)
            }
            entries.push(parseWorkspaceRoutingEntry(entry))
          } catch {
            // A damaged optional route must not prevent editing the remaining settings.
          }
          if (entries.length === MAX_WORKSPACE_ENTRIES) break
        }
        return entries
      }

      /**
       * Copy valid global fallback routes, skipping malformed optional entries and
       * capping the chain at the same limit as the strict session config codec.
       * @param {unknown} plugin
       * @returns {{provider: string, model: string, reasoningEffort?: string}[]}
       */
      function fallbackRoutesOf(plugin) {
        if (!Array.isArray(plugin?.workerFallbackRoutes)) return []
        const routes = []
        for (const item of plugin.workerFallbackRoutes) {
          try {
            routes.push(parseFallbackRoute({ ...item }))
          } catch {
            // A damaged optional route must not disable the rest of the fallback chain.
          }
          if (routes.length === MAX_FALLBACK_ROUTES) break
        }
        return routes
      }

      /**
       * Read the normalized default worker agentPreset from plugin configuration.
       * @param {object | undefined} plugin
       * @returns {string}
       */
      function workerAgentPresetOf(plugin) {
        return typeof plugin?.[WORKER_AGENT_PRESET_KEY] === 'string'
          ? plugin[WORKER_AGENT_PRESET_KEY].trim()
          : ''
      }

      /**
       * Determine whether a preset entry or identifier represents a PTC preset.
       * @param {string | { id?: string, name?: string, description?: string } | undefined} preset
       * @returns {boolean}
       */
      function isPtcPreset(preset) {
        if (typeof preset === 'string') return /ptc/i.test(preset)
        if (!preset || typeof preset !== 'object') return false
        return /ptc/i.test(preset.id ?? '') ||
          /ptc/i.test(preset.name ?? '') ||
          /\bptc\b|code\s*mode|run_code/i.test(preset.description ?? '')
      }

      /**
       * Return true when an agentPreset value selects an independent preset rather than inherit/follow.
       * @param {unknown} value
       * @returns {boolean}
       */
      function isIndependentAgentPreset(value) {
        if (typeof value !== 'string') return false
        const trimmed = value.trim()
        return trimmed !== '' && trimmed !== INHERIT_AGENT_PRESET_SENTINEL && trimmed !== 'inherit'
      }

      /**
       * Normalize the host `agentPresets.list()` response into a clean roster array.
       * @param {unknown} response
       * @returns {{ id: string, isDefault: boolean, name?: string, description?: string, broken?: string }[]}
       */
      function normalizeAgentPresets(response) {
        if (response?.ok !== true || !Array.isArray(response.value?.presets)) return []
        const seen = new Set()
        const presets = []
        for (const item of response.value.presets) {
          if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue
          const id = item.id.trim()
          if (id === '' || seen.has(id)) continue
          seen.add(id)
          presets.push({
            id,
            isDefault: item.isDefault === true,
            ...(typeof item.name === 'string' && item.name.trim() !== '' && { name: item.name.trim() }),
            ...(typeof item.description === 'string' && item.description.trim() !== '' && { description: item.description.trim() }),
            ...(typeof item.broken === 'string' && item.broken.trim() !== '' && { broken: item.broken.trim() }),
          })
        }
        return presets
      }

      /**
       * Load the available host agent presets while a surface is active. A failure clears the
       * roster and reports `failed`, so a surface that shows errors can say so while a stored
       * preset id still renders through `AgentPresetSelect`'s preserved option.
       * @param {(() => Promise<unknown>) | undefined} loadAgentPresets
       * @param {boolean} active Whether the roster should be fetched at all.
       * @returns {{ presets: { id: string, isDefault: boolean, name?: string, description?: string, broken?: string }[], failed: boolean }}
       */
      function useAgentPresetRoster(loadAgentPresets, active) {
        const [roster, setRoster] = React.useState({ presets: [], failed: false })
        const loader = React.useRef(loadAgentPresets)
        loader.current = loadAgentPresets
        React.useEffect(() => {
          if (!active || typeof loader.current !== 'function') return undefined
          let live = true
          Promise.resolve()
            .then(() => loader.current())
            .then(
              (response) => {
                if (live) setRoster({ presets: normalizeAgentPresets(response), failed: false })
              },
              () => {
                if (live) setRoster({ presets: [], failed: true })
              },
            )
          return () => { live = false }
        }, [active])
        return roster
      }

      /**
       * Load the available host agent presets when the panel opens; fall back silently on failure.
       * @param {(() => Promise<unknown>) | undefined} loadAgentPresets
       * @param {boolean} open
       * @returns {{ id: string, isDefault: boolean, name?: string, description?: string, broken?: string }[]}
       */
      function useAgentPresets(loadAgentPresets, open) {
        return useAgentPresetRoster(loadAgentPresets, open).presets
      }

      /**
       * Build the effective session snapshot from current plugin defaults.
       * @param {object | undefined} plugin
       * @param {object | undefined} worker
       * @param {string[]} catalog
       * @returns {object} Configuration accepted by the strict session Remote.
       */
      /**
       * The global default worker route.
       *
       * Only an official defaultModel with both a provider and a model names a route; the
       * plugin's worker reasoning effort is merged in. An absent, empty or half-filled
       * official defaultModel means follow the parent model, while the stored effort stays
       * in the plugin config for the next official route.
       *
       * @param {object | undefined} worker - Worker plugin config value.
       * @param {{ value?: object } | undefined} official - Ready official settings snapshot.
       * @returns {object | null}
       */
      function resolveGlobalWorkerRoute(worker, official) {
        const stored = official?.value?.defaultModel
        const provider = typeof stored?.provider === 'string' ? stored.provider : ''
        const model = typeof stored?.model === 'string' ? stored.model : ''
        const effort = typeof worker?.[WORKER.fields.effort] === 'string' ? worker[WORKER.fields.effort] : ''
        return toSessionRoute({ provider, model, effort })
      }

      function createGlobalSnapshot(plugin, worker, catalog = catalogOf(plugin), official) {
        const retryAttempts = plugin?.autoRetryMaxAttempts
        return {
          enabled: plugin?.enabled ?? true,
          worktreeIsolationEnabled: worktreeIsolationOf(plugin),
          deleteWorktreeAfterMerge: plugin?.deleteWorktreeAfterMerge === true,
          peerReadOnlyConsultEnabled: plugin?.peerReadOnlyConsultEnabled === true,
          mainAgentCollaborationEnabled: plugin?.mainAgentCollaborationEnabled === true,
          childReusePolicy: REUSE_POLICIES.includes(plugin?.childReusePolicy) ? plugin.childReusePolicy : 'adaptive',
          childIdleTimeoutMinutes: Number.isInteger(plugin?.[IDLE.key]) && plugin[IDLE.key] >= IDLE.min &&
            plugin[IDLE.key] <= IDLE.max ? plugin[IDLE.key] : IDLE.fallback,
          delegateInheritContextEnabled: plugin?.delegateInheritContextEnabled === true,
          immediateConfigApply: plugin?.immediateConfigApply === true,
          workerRoute: resolveGlobalWorkerRoute(worker, official),
          workerAgentPreset: workerAgentPresetOf(plugin),
          autoRetryEnabled: typeof plugin?.autoRetryEnabled === 'boolean'
            ? plugin.autoRetryEnabled : RECOVERY_DEFAULTS.autoRetryEnabled,
          autoRetryMaxAttempts: Number.isInteger(retryAttempts) && retryAttempts >= 0 && retryAttempts <= 3
            ? retryAttempts : RECOVERY_DEFAULTS.autoRetryMaxAttempts,
          workerFallbackEnabled: typeof plugin?.workerFallbackEnabled === 'boolean'
            ? plugin.workerFallbackEnabled : RECOVERY_DEFAULTS.workerFallbackEnabled,
          workerFallbackMode: FALLBACK_MODES.includes(plugin?.workerFallbackMode)
            ? plugin.workerFallbackMode : RECOVERY_DEFAULTS.workerFallbackMode,
          workerFallbackRoutes: fallbackRoutesOf(plugin),
          scenarioRoutingEnabled: plugin?.scenarioRoutingEnabled === true,
          scenarioRoutingEntries: scenarioEntriesOf(plugin),
          superviseIntervalSeconds: intervalOf(plugin),
          superviseMaxNoticesPerChild: patrolCountOf(plugin),
          superviseUnlimited: unlimitedOf(plugin),
          superviseReasoningSummaryEnabled: reasoningSummaryEnabledOf(plugin),
          superviseReasoningSummaryMaxTokens: reasoningSummaryMaxTokensOf(plugin),
          allowedTools: [...allowedSetOf(plugin, catalog)],
        }
      }

      function writable(snapshot) {
        return snapshot.status === 'ready' && snapshot.writable === true
      }

      // Reading accepts any ready official form so a read-only deployment still shows the
      // configured default. Writing additionally requires a writable form with `mutate`.
      function readySnapshot(scope) {
        try {
          const snapshot = scope?.getSnapshot?.()
          if (snapshot && snapshot.status === 'ready') return snapshot
        } catch { /* Optional service not available in this deployment. */ }
        return undefined
      }

      function officialSnapshot(scope) {
        const snapshot = readySnapshot(scope)
        return snapshot && writable(snapshot) && typeof scope.mutate === 'function' ? snapshot : undefined
      }

      function useOfficialModel(scope) {
        const [, refresh] = React.useReducer(n => n + 1, 0)
        React.useEffect(() => {
          try { return scope?.subscribe?.(refresh) } catch { return undefined }
        }, [scope])
        return readySnapshot(scope)
      }

      async function saveDefaultModel(scopes, route, t) {
        const official = officialSnapshot(scopes.official)
        if (!official) return t('route.readonly')
        const worker = scopes.worker.getSnapshot()
        if (!writable(worker)) return t('route.readonly')
        const { provider, model, effort } = route
        const follow = !provider || !model
        const operation = follow
          ? { op: 'unset', path: ['defaultModel'] }
          : { op: 'set', path: ['defaultModel'], value: { provider, model } }
        const result = await scopes.official.mutate([operation], official.revision)
        const saved = officialSnapshot(scopes.official)
        const actual = saved?.value?.defaultModel
        if (result === false || !saved || (follow ? actual !== undefined
          : actual?.provider !== provider || actual?.model !== model)) return t('route.saveFailed')
        const changes = [effortOp(WORKER.fields, follow ? '' : effort || '')]
        const ok = await scopes.worker.mutate(changes, worker.revision)
        const stored = scopes.worker.getSnapshot().value
        return ok !== false && changes.every(op => stored?.[op.path[0]] === op.value)
          ? null : t('route.saveFailed')
      }

      function useSessionConfig(sessionId, remote, open, t) {
        const active = React.useRef(null)
        const [view, setView] = React.useState(null)
        const scoped = remote !== undefined || sessionId !== undefined
        const validId = typeof sessionId === 'string' && sessionId.trim() !== ''
        const available = validId && Boolean(remote)
        const display = view?.sessionId === sessionId && view?.remote === remote ? view : null
        const state = display?.state
        const loading = available && (!display?.loaded || display.loading)
        const saving = display?.saving === true

        const render = (request) => {
          if (active.current === request && !request.closed) setView({ ...request })
        }
        React.useEffect(() => {
          const request = { sessionId, remote, loaded: false, loading: false, saving: false }
          active.current = request
          // An unmounting picker flushes its last draft after cleanup starts; keep the
          // captured request writable and only stop late view updates.
          return () => { request.closed = true }
        }, [sessionId, remote])
        React.useEffect(() => {
          if (!open || !available) return
          const request = active.current
          if (request.loading || request.saving) return
          request.loading = true
          request.problem = null
          render(request)
          Promise.resolve().then(() => remote.call('get', sessionId)).then((next) => {
            request.state = next
          }, (error) => {
            if (request.state) request.state = { ...request.state, storageReady: false }
            request.problem = error?.message || t('allowed.sessionFailed')
          }).finally(() => {
            request.loaded = true
            request.loading = false
            render(request)
          })
        }, [sessionId, remote, open])

        const write = async (method, config, expectedRevision) => {
          const request = active.current
          if (request?.sessionId !== sessionId || request?.remote !== remote ||
              request?.state?.storageReady !== true || request.loading || request.saving) return t('route.readonly')
          request.saving = true
          request.problem = null
          render(request)
          try {
            const revision = expectedRevision ?? request.state.revision
            request.state = method === 'clear'
              ? await remote.call('clear', sessionId, revision)
              : await remote.call('setConfig', sessionId, config, revision)
            return null
          } catch (error) {
            if (active.current === request && ['REVISION_CONFLICT', 'STORAGE_UNAVAILABLE', 'STORAGE_WRITE_FAILED'].includes(error?.code)) {
              try {
                request.state = await remote.call('get', sessionId)
              } catch {
                request.state = { ...request.state, storageReady: false }
              }
            }
            request.problem = error?.message || t('route.saveFailed')
            return request.problem
          } finally {
            request.saving = false
            render(request)
          }
        }
        const problem = display?.problem || (scoped && !validId ? t('allowed.sessionMissing')
          : scoped && !remote ? t('allowed.sessionFailed')
            : state?.storageReady === false ? t('allowed.sessionStorage') : null)
        return { state, loading, saving, problem, write }
      }

      const GLOBAL_DRAFT_FIELD_ORDER = [
        'enabled', 'worktreeIsolationEnabled', 'deleteWorktreeAfterMerge',
        'peerReadOnlyConsultEnabled', 'mainAgentCollaborationEnabled', 'childReusePolicy',
        'childIdleTimeoutMinutes', 'delegateInheritContextEnabled', 'immediateConfigApply', 'workerAgentPreset',
        'autoRetryEnabled', 'autoRetryMaxAttempts', 'workerFallbackEnabled', 'workerFallbackMode',
        'workerFallbackRoutes', 'scenarioRoutingEnabled', 'scenarioRoutingEntries',
        'superviseIntervalSeconds', 'superviseMaxNoticesPerChild', 'superviseUnlimited',
        'superviseReasoningSummaryEnabled', 'superviseReasoningSummaryMaxTokens', 'allowedTools',
      ]

      function configDraftSignature(snapshot, revisions) {
        try { return JSON.stringify([snapshot ?? null, revisions ?? null]) } catch { return String(snapshot) }
      }

      function configDraftEqual(a, b) {
        try { return JSON.stringify(a) === JSON.stringify(b) } catch { return a === b }
      }

      function configDraftValue(key, value) {
        return key === 'allowedTools' && Array.isArray(value) ? value.slice() : value
      }

      function configDraftMatchesBaseline(key, next, baseline, defaultTools) {
        return configDraftEqual(next, baseline)
      }

      function configDraftAdoptPartial(c, result, submitted) {
        if (!result?.savedSnapshot) return false
        c.snapshot = result.savedSnapshot
        for (const key of Object.keys(c.patch)) {
          if (!configDraftEqual(c.patch[key], submitted[key])) continue
          const resetTools = key === ALLOW_KEY && c.patch[key] === null && Array.isArray(c.snapshot[key])
          if (resetTools || configDraftEqual(c.patch[key], c.snapshot[key])) delete c.patch[key]
        }
        c.revisions = { ...(c.revisions ?? {}), ...(result.nextRevisions ?? {}) }
        return true
      }

      /**
       * Shared editable-config draft. Every control only stages here; one flush commits the
       * complete patch captured against the snapshot/revisions the user saw.
       */
      function useConfigDraft(options) {
        const latest = React.useRef(options)
        latest.current = options
        const control = React.useRef(null)
        if (!control.current) {
          control.current = {
            snapshot: options.snapshot ?? null,
            revisions: options.revisions ?? null,
            patch: {}, validationErrors: {}, conflict: null, problem: null, inFlightPromise: null,
            seenSignature: configDraftSignature(options.snapshot, options.revisions),
          }
        }
        const c = control.current
        const [, redraw] = React.useReducer((value) => value + 1, 0)
        const signature = configDraftSignature(options.snapshot, options.revisions)
        if (c.seenSignature !== signature && !c.inFlightPromise) {
          c.seenSignature = signature
          if (!Object.keys(c.patch).length && !Object.keys(c.validationErrors).length) {
            c.snapshot = options.snapshot ?? null
            c.revisions = options.revisions ?? null
            c.conflict = null
          } else {
            c.conflict = options.t('draft.conflict')
          }
        }

        const assign = (key, value) => {
          const next = configDraftValue(key, value)
          if (configDraftMatchesBaseline(key, next, c.snapshot?.[key], latest.current.defaultTools)) delete c.patch[key]
          else c.patch[key] = next
        }
        const stageField = (key, value) => {
          if (latest.current.editable === false) return latest.current.t('route.readonly')
          assign(key, key === WORKER_AGENT_PRESET_KEY && typeof value === 'string' ? value.trim() : value)
          if (key === 'superviseUnlimited' && value === true) {
            delete c.validationErrors['superviseMaxNoticesPerChild']
            delete c.patch['superviseMaxNoticesPerChild']
          }
          if (key === REASONING_SUMMARY.enabledKey && value === false) {
            delete c.validationErrors[REASONING_SUMMARY.key]
            delete c.patch[REASONING_SUMMARY.key]
          }
          c.problem = null
          redraw()
          return null
        }
        const stageTools = (tools) => stageField(ALLOW_KEY, Array.isArray(tools) ? tools.slice() : tools)
        const stageResetTools = () => stageField(ALLOW_KEY,
          Array.isArray(latest.current.resetToolsValue) ? latest.current.resetToolsValue.slice() : latest.current.resetToolsValue ?? null)
        const stageWorkerRoute = (route) => {
          const value = route ?? {}
          const next = toSessionRoute({
            provider: typeof value.provider === 'string' ? value.provider : '',
            model: typeof value.model === 'string' ? value.model : '',
            effort: value.effort ?? value.reasoningEffort ?? '',
          })
          return stageField('workerRoute', next)
        }
        const stageScenarioRouting = (enabled, entries) => {
          if (latest.current.editable === false) return latest.current.t('route.readonly')
          assign('scenarioRoutingEnabled', Boolean(enabled))
          assign('scenarioRoutingEntries', Array.isArray(entries) ? entries.slice() : entries ?? [])
          c.problem = null
          redraw()
          return null
        }
        const setFieldInvalid = (key, errorOrNull) => {
          if (typeof errorOrNull === 'string' && errorOrNull) c.validationErrors[key] = errorOrNull
          else delete c.validationErrors[key]
          redraw()
        }
        const resetField = (key) => {
          delete c.patch[key]
          delete c.validationErrors[key]
          c.problem = null
          redraw()
          return c.snapshot?.[key]
        }
        const flush = () => {
          if (c.inFlightPromise) return c.inFlightPromise
          const hasErrors = Object.keys(c.validationErrors).length > 0
          if (!Object.keys(c.patch).length && !hasErrors) return Promise.resolve(null)
          const now = latest.current
          if (hasErrors) {
            c.problem = now.t('draft.invalid')
            redraw()
            return Promise.resolve(c.problem)
          }
          if (now.editable === false) {
            c.problem = now.t('route.readonly')
            redraw()
            return Promise.resolve(c.problem)
          }
          if (c.conflict) {
            c.problem = c.conflict
            redraw()
            return Promise.resolve(c.problem)
          }
          const submitted = { ...c.patch }
          const baseSnapshot = c.snapshot
          const baseRevisions = c.revisions
          let finish
          const task = new Promise((resolve) => { finish = resolve })
          c.inFlightPromise = task
          redraw()
          ;(async () => {
            let outcome = null
            try {
              outcome = await now.commit({ snapshot: baseSnapshot, patch: submitted, revisions: baseRevisions })
            } catch (error) {
              outcome = error?.message || now.t('route.saveFailed')
            }
            const partial = outcome && typeof outcome === 'object' ? outcome : null
            const failure = partial ? String(partial.error || now.t('route.saveFailed')) : outcome
            if (failure) {
              c.problem = String(failure)
              if (partial && configDraftAdoptPartial(c, partial, submitted)) {
                c.seenSignature = configDraftSignature(c.snapshot, c.revisions)
              }
              return c.problem
            }
            c.problem = null
            c.conflict = null
            c.validationErrors = {}
            for (const key of Object.keys(c.patch)) {
              if (configDraftEqual(c.patch[key], submitted[key])) delete c.patch[key]
            }
            const nextSnapshot = { ...(c.snapshot ?? {}), ...submitted }
            if (submitted.allowedTools === null) nextSnapshot.allowedTools = [...(latest.current.defaultTools ?? [])]
            c.snapshot = nextSnapshot
            c.revisions = latest.current.revisions ?? c.revisions
            c.seenSignature = configDraftSignature(latest.current.snapshot, latest.current.revisions)
            return null
          })().then((result) => {
            if (c.inFlightPromise === task) c.inFlightPromise = null
            redraw()
            finish(result)
          })
          return task
        }
        const discard = () => {
          c.patch = {}
          c.validationErrors = {}
          c.conflict = null
          c.problem = null
          c.snapshot = latest.current.snapshot ?? null
          c.revisions = latest.current.revisions ?? null
          c.seenSignature = configDraftSignature(latest.current.snapshot, latest.current.revisions)
          redraw()
        }
        const patch = c.patch
        const preview = c.snapshot == null ? null : {
          ...c.snapshot,
          ...patch,
          ...(patch.allowedTools === null ? { allowedTools: [...(latest.current.defaultTools ?? [])] } : {}),
        }
        return {
          patch, preview, validationErrors: c.validationErrors, conflict: c.conflict, problem: c.problem,
          dirty: Object.keys(patch).length > 0, saving: Boolean(c.inFlightPromise), inFlightPromise: c.inFlightPromise,
          stageField, stageTools, stageResetTools, stageWorkerRoute, stageScenarioRouting, setFieldInvalid, resetField,
          flush, discard, saveField: stageField,
        }
      }

      function globalDraftOps(snapshot, patch, pluginValue, catalog) {
        const ops = []
        for (const key of GLOBAL_DRAFT_FIELD_ORDER) {
          if (!Object.prototype.hasOwnProperty.call(patch, key)) continue
          if (key === ALLOW_KEY) {
            if (patch.allowedTools === null) ops.push(...resetAllowOps())
            else ops.push(...allowOps(patch.allowedTools, {
              ...pluginValue, mainAgentCollaborationEnabled: patch.mainAgentCollaborationEnabled ?? snapshot.mainAgentCollaborationEnabled,
            }, catalog))
          } else {
            ops.push({ op: 'set', path: [key], value: patch[key] })
          }
        }
        return ops
      }

      function globalDraftPatchPersisted(pluginValue, workerValue, catalog, official, snapshot, patch) {
        const after = createGlobalSnapshot(pluginValue, workerValue, catalog, official)
        return Object.keys(patch).filter((key) => key !== 'workerRoute').every((key) => {
          if (key === ALLOW_KEY) {
            const expected = patch[key] === null
              ? [...allowedSetOf({ ...pluginValue, [ALLOW_KEY]: null }, catalog)].sort()
              : [...(patch[key] ?? snapshot[key])].sort()
            return configDraftEqual([...after[key]].sort(), expected)
          }
          return configDraftEqual(after[key], patch[key])
        })
      }

      function globalDraftRouteChange(snapshot, patch) {
        const before = fromSessionRoute(snapshot.workerRoute)
        const after = fromSessionRoute(patch.workerRoute)
        const follow = !after.provider || !after.model
        const effort = follow ? '' : after.effort
        return {
          officialChanged: before.provider !== after.provider || before.model !== after.model,
          officialOp: follow
            ? { op: 'unset', path: ['defaultModel'] }
            : { op: 'set', path: ['defaultModel'], value: { provider: after.provider, model: after.model } },
          effortChanged: before.effort !== effort,
          effort,
        }
      }

      const workspacePresetIds = ['batch', 'refactor', 'debug', 'writing', 'research', 'verification']
      const workspacePresetKey = (id) => 'scenarioRouting.preset.' + id

      /** @param {(key: string) => string} t @returns {{id: string, label: string}[]} */
      function workspacePresets(t) {
        return workspacePresetIds.map((id) => ({ id, label: t(workspacePresetKey(id)) }))
      }

      function workspacePresetId(scenario, presets) {
        return presets.find(({ id, label }) => {
          const key = workspacePresetKey(id)
          return scenario === label || scenario === zh[key] || scenario === en[key]
        })?.id
      }

      function workspaceEntry({ scenario, route, agentPreset, scenarioLabel, enabled, fallbackRoutes }) {
        scenario = cleanWorkspaceScenario(scenario)
        const model = toSessionRoute(route)
        const preset = typeof agentPreset === 'string' ? agentPreset.trim() : ''
        const label = cleanWorkspaceScenario(scenarioLabel ?? '')
        return scenario && model ? {
          scenario, ...model, ...(preset && { agentPreset: preset }), ...(label && { scenarioLabel: label }),
          ...(typeof enabled === 'boolean' && { enabled }),
          ...(Array.isArray(fallbackRoutes) && { fallbackRoutes }),
        } : null
      }

      const SCENARIO_LIBRARY_KEY = 'dsh-orchestrator:custom-scenarios:v1'

      // Templates carry text only. The current route owns all model settings.
      function scenarioCopy(row) {
        return {
          scenario: cleanWorkspaceScenario(row.scenario),
          scenarioLabel: cleanWorkspaceScenario(row.scenarioLabel ?? ''),
        }
      }

      function readScenarioLibrary(storage) {
        const items = JSON.parse(storage.getItem(SCENARIO_LIBRARY_KEY) ?? '[]')
        if (!Array.isArray(items)) throw new TypeError('Invalid custom scenario library')
        const unique = new Map()
        for (const item of items) {
          if (typeof item?.scenario !== 'string' || typeof item.scenarioLabel !== 'string') {
            throw new TypeError('Invalid custom scenario library')
          }
          const copy = scenarioCopy(item)
          if (!copy.scenario) throw new TypeError('Empty custom scenario')
          unique.set(JSON.stringify(copy), copy)
        }
        return [...unique.values()]
      }

      // Derive preset tags at display time so they never turn presets into custom routes.
      function scenarioTag(row, presets, t) {
        const id = row.custom ? undefined : workspacePresetId(row.scenario, presets)
        return id ? t('scenarioRouting.tag.' + id) : row.scenarioLabel?.trim() || ''
      }

      /**
       * Keep incomplete scenario drafts local and serialize saves within one scope.
       * @param {{scopeKey: string, enabled: boolean, entries: object[], workerRoute: object | null,
       *   editable: boolean, onSave: (enabled: boolean, entries: object[]) => Promise<string | null>,
       *   t: (key: string) => string}} options
       * @returns {object} Draft rows, save status and editing actions.
       */
      function useScenarioModelRouting({ scopeKey, enabled, entries, workerRoute, editable, onSave, t }) {
        const active = React.useRef(null)
        const [, redraw] = React.useReducer((count) => count + 1, 0)
        const presets = workspacePresets(t)
        const signature = JSON.stringify([enabled, entries])
        const makeRows = (request) => entries.map((entry) => ({
          id: request.nextId++, scenario: entry.scenario,
          enabled: entry.enabled ?? enabled, fallbackRoutes: entry.fallbackRoutes,
          scenarioLabel: entry.scenarioLabel ?? '',
          custom: Boolean(entry.scenarioLabel) || workspacePresetId(entry.scenario, presets) === undefined,
          route: fromSessionRoute(entry),
          agentPreset: typeof entry.agentPreset === 'string' ? entry.agentPreset.trim() : '',
        }))
        if (active.current?.scopeKey !== scopeKey) {
          const request = { scopeKey, nextId: 0, signature, pending: null, problem: null }
          request.rows = makeRows(request)
          active.current = request
        }
        const request = active.current
        // Confirmed local writes preserve drafts; an external table replacement discards them.
        if (request.signature !== signature) {
          request.signature = signature
          if (request.savingSignature !== signature &&
              JSON.stringify(request.rows.map(workspaceEntry).filter(Boolean)) !== JSON.stringify(entries)) {
            request.rows = makeRows(request)
          }
        }

        request.editable = editable
        request.onSave = onSave
        const publish = () => { if (active.current === request) redraw() }
        React.useEffect(() => () => { active.current = null }, [])
        const save = () => {
          const nextEntries = request.rows.map(workspaceEntry).filter(Boolean)
          const nextEnabled = nextEntries.some(entry => entry.enabled !== false)
          const previous = request.pending ?? Promise.resolve()
          const task = previous.then(async () => {
            if (active.current !== request) return
            try {
              request.savingSignature = JSON.stringify([nextEnabled, nextEntries])
              const failure = await request.onSave(nextEnabled, nextEntries)
              if (failure) throw new Error(failure)
            } catch (error) {
              if (active.current === request) request.problem = error?.message || t('scenarioRouting.saveFailed')
            } finally {
              request.savingSignature = null
            }
          }).finally(() => {
            if (request.pending === task) request.pending = null
            publish()
          })
          request.pending = task
          request.problem = null
          publish()
          return task
        }
        const appendRow = (route, presetId) => {
          const explicit = typeof presetId === 'string' && presetId !== ''
            ? presets.find(({ id }) => id === presetId)
            : undefined
          const used = new Set(request.rows.map(({ scenario }) => workspacePresetId(scenario, presets)))
          const preset = explicit ?? presets.find(({ id }) => !used.has(id))
          const created = {
            id: request.nextId++,
            enabled: true,
            scenario: preset?.label ?? '',
            custom: !preset,
            route: fromSessionRoute(route),
            agentPreset: '',
          }
          request.rows = [...request.rows, created]
          return created
        }

        const add = (presetId) => {
          if (!request.editable || request.rows.length >= MAX_WORKSPACE_ENTRIES) return undefined
          const seededRoute = typeof presetId === 'string' && presetId !== '' ? workerRoute : undefined
          const created = appendRow(seededRoute, presetId)
          if (seededRoute && workspaceEntry(created)) {
            void save()
          } else {
            publish()
          }
          return created.id
        }
        const update = (id, change, persist = true) => {
          if (!request.editable || !request.rows.some((row) => row.id === id)) return undefined
          request.rows = request.rows.map((row) => row.id === id ? { ...row, ...change } : row)
          if (persist) return save()
          publish()
          return undefined
        }
        const remove = (id) => {
          if (!request.editable || !request.rows.some((row) => row.id === id)) return undefined
          request.rows = request.rows.filter((row) => row.id !== id)
          return save()
        }
        return {
          rows: request.rows, presets, editable,
          saving: Boolean(request.pending),
          problem: request.problem, add, update, remove, settle: () => request.pending ?? null,
        }
      }
      // === [client-part: 05-hints-and-fields.js] ===

      const h = React.createElement
      const panelBorder = '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))'
      const popoverSurface = {
        boxSizing: 'border-box',
        borderRadius: '12px',
        border: panelBorder,
        background: 'var(--dsw-alias-bg-layer-2, Canvas)',
        color: 'var(--dsw-alias-label-primary, CanvasText)',
        boxShadow: '0 12px 32px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 30%, transparent)',
        fontSize: '12px',
      }
      const panelWidth = 734
      const expandedPanelWidth = 734
      const originExtraWidth = 176
      // The wider left column extends left of the trigger while the tools stay
      // to its right; both columns remain inside the viewport's safe margins.
      const panelStyle = {
        ...popoverSurface,
        position: 'fixed',
        zIndex: 1090,
        width: `min(${panelWidth}px, calc(100vw - 16px))`,
        display: 'flex',
        alignItems: 'stretch',
        overflow: 'hidden',
        visibility: 'hidden',
      }
      const topInsetProbeStyle = {
        position: 'absolute',
        visibility: 'hidden',
        pointerEvents: 'none',
        width: 0,
        height: 'var(--dsh-frame-overlay-top, 0px)',
      }
      const headingRowStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }
      const sessionSeparatorStyle = { borderTop: panelBorder, marginBlock: '2px' }
      const moreOverlayStyle = {
        position: 'fixed',
        inset: 0,
        zIndex: 1110,
        boxSizing: 'border-box',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
        paddingTop: 'max(16px, calc(var(--dsh-frame-overlay-top, 0px) + 12px))',
        overflow: 'hidden',
        background: 'var(--dsw-alias-bg-mask-1, color-mix(in srgb, black 45%, transparent))',
        backdropFilter: 'var(--dsw-mask-blur, none)',
      }
      const morePanelStyle = {
        ...popoverSurface,
        width: 'min(100%, 400px)',
        height: 'auto',
        maxHeight: 'calc(100vh - var(--dsh-frame-overlay-top, 0px) - 32px)',
        minHeight: 0,
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)',
        alignContent: 'start',
        gap: '12px',
        padding: '14px',
        overflowY: 'auto',
        overflowX: 'hidden',
        overscrollBehavior: 'contain',
        boxSizing: 'border-box',
      }

      // Host nodes may live in the parent document of an isolated script frame.
      function docOf(node) {
        return node?.ownerDocument ?? globalThis.document
      }

      function winOf(node) {
        return docOf(node)?.defaultView ?? globalThis.window
      }

      function portalToBody(node, anchor) {
        const doc = docOf(anchor)
        if (node === null || typeof ReactDOM?.createPortal !== 'function' || !doc?.body) return node
        return ReactDOM.createPortal(node, doc.body)
      }
      const panelColumnStyle = {
        flex: '500 1 0px',
        minWidth: 0,
        minHeight: 0,
        padding: '12px',
        display: 'grid',
        // One column pinned to the column's own width: with the implicit `auto` track a vertical
        // scrollbar ate ~15px and the grid then overflowed sideways, which is what drew a
        // horizontal scrollbar along the bottom of the left column.
        gridTemplateColumns: 'minmax(0, 1fr)',
        gap: '8px',
        alignContent: 'start',
        boxSizing: 'border-box',
        // Only reachable under the `maxHeight` guard above, where the column is shorter than
        // its own grid content. Vertical only: the grid track above keeps the width in check.
        overflowY: 'auto',
        overflowX: 'hidden',
        // The divider is the original panel's own outline, kept as its right border.
        borderRight: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
      }
      const allowedColumnStyle = {
        flex: '232 1 0px',
        minWidth: 0,
        overflow: 'hidden auto',
        padding: '12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        minHeight: 0,
        boxSizing: 'border-box',
        // `contain: size` is the load-bearing part. The popover is a row flex box with an auto
        // height, so it sizes its cross axis from the children's intrinsic heights, and CSS
        // Flexbox §9.9.1 measures a column container's intrinsic main size from the children's
        // max-content contributions: neither `flex-basis: 0` nor `height: 0` stops fifty tool
        // rows from reporting ~1400px there. Size containment makes this column measure its
        // own height as 0 (padding only) during that pass, so the left column alone decides the
        // popover height; the stretch alignment then hands the column that exact height, and
        // the row stack inside scrolls.
        contain: 'size',
      }
      // The rows live in a card that mirrors the model dropdown: a search row on top and a
      // scrolling option list under it.
      //
      // The card grows into whatever height the stretched column is given and never reports a
      // content height of its own: `flex: 1 1 0px` (a definite basis, not a percentage, so it
      // cannot degrade to `content` while the column's height is still indefinite) plus the
      // size containment repeated here keep a fifty-tool catalog from stretching the popover.
      const allowedListBoxStyle = {
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
        padding: '6px',
        borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
        background: 'var(--dsw-alias-bg-layer-1, transparent)',
        flex: '1 1 0px',
        minHeight: '84px',
        boxSizing: 'border-box',
        contain: 'size',
      }
      const allowedListStyle = {
        display: 'grid',
        // One column pinned to the box's own width: an implicit `auto` track would be sized
        // by the longest unbreakable tool name and scroll the list sideways.
        gridTemplateColumns: 'minmax(0, 1fr)',
        gap: '2px',
        alignContent: 'start',
        // Same reasoning one level down: a zero pixel basis keeps the row stack out of the
        // card's intrinsic height, and the rows scroll inside it instead.
        flex: '1 1 0px',
        minHeight: 0,
        overflowY: 'auto',
        paddingRight: '2px',
        contain: 'size',
      }
      // One row per tool: the checkbox leads, so a long tool name can never push it out of
      // the 232px column; the name then takes whatever width is left and ellipsises.
      const allowedRowStyle = (allowed) => ({
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        padding: '4px 8px',
        borderRadius: '6px',
        cursor: 'pointer',
        fontWeight: allowed ? 600 : 400,
        // The row is a grid item with an automatic minimum size, which long content would
        // otherwise widen past the column; zero lets the name truncate instead.
        minWidth: 0,
      })
      const allowedNameStyle = {
        flex: '1 1 auto',
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      }
      const allowedCheckboxStyle = (editable) => ({
        flex: 'none',
        margin: 0,
        cursor: editable ? 'pointer' : 'default',
        accentColor: 'var(--dsw-alias-brand-primary, currentColor)',
      })
      const ORIGIN_KEY = 'dsh-orchestrator:show-tool-origins'
      function useOrigins() {
        const [show, setShow] = React.useState(() => {
          try { return detailModeStorage()?.getItem(ORIGIN_KEY) === '1' } catch { return false }
        })
        return [show, (checked) => {
          setShow(checked)
          try { detailModeStorage()?.setItem(ORIGIN_KEY, checked ? '1' : '0') } catch { /* Optional preference. */ }
        }]
      }

      function originToggle(t, checked, onChange) {
        return h('div', { style: { ...headingRowStyle, flexWrap: 'wrap' }, 'data-action': 'tool-origins' },
          h('span', null, t('allowed.origins')),
          h(EnableSwitch, { label: t('allowed.origins'), checked, onChange, disabled: false }))
      }

      function originMap(value, visible) {
        if (!visible || !Array.isArray(value?.toolOrigins) || !value.toolOrigins.length) return null
        const map = new Map()
        if (visible && Array.isArray(value?.toolOrigins)) {
          for (const row of value.toolOrigins) {
            if (typeof row?.name === 'string' && typeof row.provider === 'string' && row.provider.trim()) {
              map.set(row.name, row.provider.trim())
            }
          }
        }
        return map
      }

      function originLabel(origins, name, t) {
        const provider = origins ? origins.get(name) ?? t('allowed.unknown') : t('allowed.pending')
        return h('span', { title: provider, 'data-origin': name, style: {
          ...allowedNameStyle, flex: '0 1 44%', textAlign: 'right', marginInlineStart: 'auto',
          color: 'var(--dsw-alias-label-secondary, inherit)', fontWeight: 400, fontSize: '11px',
        } }, provider)
      }
      const resetLinkStyle = (enabled) => ({
        border: 'none',
        background: 'transparent',
        color: enabled ? 'var(--dsw-alias-link, var(--dsw-alias-brand-primary, currentColor))' : 'var(--dsw-alias-label-tertiary, inherit)',
        font: 'inherit',
        fontSize: '11px',
        padding: 0,
        cursor: enabled ? 'pointer' : 'default',
        flex: 'none',
      })
      // Follow the host's accent and border tokens in both themes.
      // The accent follows the host's link token first: a host that only publishes a
      // link colour still gets a readable ON track and focus ring.
      const switchAccent = 'var(--dsw-alias-link, var(--dsw-alias-brand-primary, currentColor))'
      const switchTrackStyle = (on, focused, disabled) => ({
        boxSizing: 'border-box',
        position: 'relative',
        display: 'block',
        width: '36px',
        height: '20px',
        padding: '2px',
        borderRadius: '999px',
        background: on
          ? switchAccent
          : 'var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 26%, transparent))',

        boxShadow: focused ? `0 0 0 2px ${switchAccent}` : 'none',
        opacity: disabled ? 0.5 : 1,
      })

      const switchKnobStyle = (on) => ({
        display: 'block',
        width: '16px',
        height: '16px',
        borderRadius: '50%',
        background: on
          ? 'var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-layer-1, Canvas))'
          : 'var(--dsw-alias-switch-thumb, var(--dsw-alias-bg-layer-1, Canvas))',
        boxShadow: '0 1px 2px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 35%, transparent), 0 0 0 1px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 14%, transparent)',
        transform: on ? 'translateX(16px)' : 'translateX(0)',
        transition: 'transform 160ms ease',
      })
      const selectStyle = {
        width: '100%',
        height: '28px',
        boxSizing: 'border-box',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
        background: 'var(--dsw-alias-bg-layer-1, transparent)',
        color: 'inherit',
        font: 'inherit',
        padding: '0 6px',
        colorScheme: 'light dark',
      }
      const behaviorRowStyle = { ...headingRowStyle, minWidth: 0, flexWrap: 'wrap' }
      const behaviorControlStyle = { width: '12em', maxWidth: '100%', minWidth: 0, marginInlineStart: 'auto' }
      const behaviorInputStyle = { ...selectStyle, ...behaviorControlStyle }
      const optionThemeStyle = {
        background: 'var(--dsw-alias-bg-layer-2, Canvas)',
        color: 'var(--dsw-alias-label-primary, CanvasText)',
      }
      // The filter sits above the two rows; `colorScheme` keeps the native clear button theme-aware.
      const searchStyle = {
        flex: 1,
        minWidth: 0,
        height: '28px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
        background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 6%, transparent))',
        color: 'inherit',
        font: 'inherit',
        padding: '0 8px',
        boxSizing: 'border-box',
        colorScheme: 'light dark',
      }

      const modelButtonStyle = {
        width: '100%',
        boxSizing: 'border-box',
        minHeight: '28px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
        background: 'var(--dsw-alias-bg-layer-1, transparent)',
        color: 'inherit',
        font: 'inherit',
        padding: '0 8px',
        cursor: 'pointer',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '6px',
        textAlign: 'left',
      }
      // The list hangs off the row button, so it paints above the effort select underneath.
      // Positioned fixed: the popover that hosts it clips its children (`overflow: hidden`),
      // so an absolutely positioned list would be cut off at the popover's edge. The
      // placement is measured per open; this is the fallback for a host without a layout.
      const dropdownStyle = {
        position: 'fixed',
        top: 'calc(100% + 4px)',
        left: 0,
        right: 0,
        // Above the docked composer's own menus, so a list portalled to the body still paints
        // over the panel that owns the row.
        zIndex: 1120,
        maxHeight: '260px',
        overflowY: 'auto',
        padding: '6px',
        borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
        background: 'var(--dsw-alias-bg-layer-2, Canvas)',
        color: 'var(--dsw-alias-label-primary, CanvasText)',
        boxSizing: 'border-box',
        boxShadow: '0 12px 32px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 30%, transparent)',
        display: 'grid',
        gap: '2px',
      }

      /**
       * Where the model list opens, and how tall it may be.
       *
       * The list hangs off a row button inside a popover that itself sits above the
       * composer, so "always below" runs past the bottom of the window and hides its last
       * options. Given the button's viewport rect, open downward while the preferred height
       * fits there, flip upward when that side has more room, and cap the height to the
       * space that is really available so the list scrolls instead of being clipped. A
       * `null` rect (no layout, as in a unit test) leaves the caller on its static style.
       */
      function popupPlacement(rect, viewportHeight, { gap = 4, margin = 8, preferred = 260, minimum = 80 } = {}) {
        const top = rect?.top
        const bottom = rect?.bottom
        if (!Number.isFinite(top) || !Number.isFinite(bottom) || !Number.isFinite(viewportHeight)) return null
        const below = viewportHeight - bottom - gap - margin
        const above = top - gap - margin
        const side = below >= preferred || below >= above ? 'down' : 'up'
        const room = side === 'down' ? below : above
        return {
          side,
          maxHeight: Math.max(Math.min(preferred, room), minimum),
          top: side === 'down' ? bottom + gap : 'auto',
          bottom: side === 'up' ? viewportHeight - top + gap : 'auto',
          left: rect.left,
          width: rect.width,
        }
      }

      /** Available height above the trigger, within the viewport's safe band. */
      function panelRoom(triggerTop, viewportHeight, topSafe = 56) {
        if (![triggerTop, viewportHeight, topSafe].every(Number.isFinite)) return null
        return Math.max(0, Math.min(triggerTop - 8, viewportHeight - 8) - topSafe)
      }

      /** Position the panel around the trigger's divider, clamped to safe viewport edges. */
      function panelPlacement(rect, viewportHeight, viewportWidth, topSafe = 56, panelHeight = 0, activeWidth = panelWidth) {
        if (![rect?.top, rect?.bottom, viewportHeight, topSafe].every(Number.isFinite)) return null
        const limit = viewportHeight - 8
        const spaceAbove = panelRoom(rect.top, viewportHeight, topSafe)
        const downTop = Math.max(topSafe, rect.bottom + 8)
        const spaceBelow = Math.max(0, limit - downTop)
        const side = spaceAbove >= 320 || spaceAbove >= spaceBelow ? 'up' : 'down'
        // The actual room also wins in tiny windows: a visual minimum would cross a safe edge.
        const maxHeight = side === 'up' ? spaceAbove : spaceBelow
        const height = panelHeight > 0 ? Math.min(panelHeight, maxHeight) : maxHeight
        const top = side === 'up' ? Math.max(topSafe, Math.min(rect.top - 8, limit) - height) : downTop
        const leftColumnWidth = Math.max(340, Math.min(activeWidth, panelWidth) - 234)
        const right = Number.isFinite(rect.right) ? rect.right : leftColumnWidth + 8
        const maxLeft = Number.isFinite(viewportWidth) ? Math.max(8, viewportWidth - activeWidth - 8) : Infinity
        const left = Math.min(Math.max(8, right - leftColumnWidth), maxLeft)
        return { side, top, left, maxHeight }
      }

      function panelStyleOf(placement, activeWidth = panelWidth) {
        const style = activeWidth === panelWidth ? panelStyle
          : { ...panelStyle, width: `min(${activeWidth}px, calc(100vw - 16px))` }
        if (placement === null) return style
        const { top, left, maxHeight } = placement
        return { ...style, top, left, maxHeight, visibility: maxHeight >= 2 ? 'visible' : 'hidden' }
      }

      function frameTopSafe(rect, probe, viewportHeight, activeWidth = panelWidth, anchor = probe) {
        const doc = docOf(anchor)
        const win = winOf(anchor)
        const styleOf = typeof win?.getComputedStyle === 'function' ? win.getComputedStyle.bind(win) : null
        const inset = styleOf && doc?.documentElement
          ? styleOf(doc.documentElement)?.getPropertyValue?.('--dsh-frame-overlay-top')?.trim() : ''
        // The host also publishes this token as calc(...); the browser resolves it on the probe.
        const token = /^\d+(?:\.\d+)?px$/.test(inset) ? Number.parseFloat(inset) : probe?.getBoundingClientRect?.().height
        let topSafe = Math.max(56, token || 0)
        const leftColumnWidth = Math.max(340, Math.min(activeWidth, panelWidth) - 234)
        const headers = doc?.querySelectorAll?.('header, [role="banner"], [data-conversation-header], [data-app-titlebar]') ?? []
        for (const header of headers) {
          const box = header.getBoundingClientRect()
          if (box.width <= 0 || box.height <= 0 || box.bottom <= 0 || box.top > topSafe || box.bottom >= viewportHeight ||
              box.right <= rect.right - leftColumnWidth || box.left >= rect.right + activeWidth - leftColumnWidth - 2) continue
          const style = styleOf?.(header)
          if (style?.visibility === 'hidden' || style?.visibility === 'collapse' || style?.opacity === '0') continue
          topSafe = Math.max(topSafe, box.bottom)
        }
        return topSafe
      }

      const useLayoutEffect = React.useLayoutEffect ?? React.useEffect

      function usePanelPlacement(open, anchor, panel, probe, activeWidth = panelWidth, detailMode = DETAIL_MODE_DEFAULT) {
        const [placement, setPlacement] = React.useState(null)
        useLayoutEffect(() => {
          if (!open) {
            setPlacement(null)
            return undefined
          }
          const trigger = anchor.current
          const win = winOf(trigger)
          if (!trigger?.getBoundingClientRect || !win) return undefined
          const measure = () => {
            const rect = trigger.getBoundingClientRect()
            const viewportHeight = win.innerHeight
            const topSafe = frameTopSafe(rect, probe.current, viewportHeight, activeWidth, trigger)
            const panelHeight = panel.current?.getBoundingClientRect?.().height
            const next = panelPlacement(rect, viewportHeight, win.innerWidth, topSafe, panelHeight, activeWidth)
            if (next === null) return
            setPlacement((current) => current !== null && Object.keys(next).every((key) => next[key] === current[key]) ? current : next)
          }
          measure()
          win.addEventListener?.('resize', measure)
          win.addEventListener?.('scroll', measure, true)
          const observer = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(measure) : null
          if (observer) {
            observer.observe(trigger)
            if (panel.current) observer.observe(panel.current)
            if (probe.current) observer.observe(probe.current)
          }
          return () => {
            win.removeEventListener?.('resize', measure)
            win.removeEventListener?.('scroll', measure, true)
            observer?.disconnect()
          }
          // The detail mode changes how tall the left column is, so the panel is measured again.
        }, [open, activeWidth, detailMode])
        return placement
      }

      /** The style for a measured placement, or the static fallback when there is none. */
      function dropdownStyleOf(placement) {
        if (placement === null) return dropdownStyle
        return Object.assign({}, dropdownStyle, {
          top: placement.top,
          bottom: placement.bottom,
          left: placement.left,
          right: 'auto',
          width: placement.width,
          maxHeight: placement.maxHeight + 'px',
        })
      }
      /** A CustomSelect list: the shared dropdown, painted above the secondary modals. */
      const customSelectListStyle = { ...dropdownStyle, zIndex: 1300 }
      /** The measured CustomSelect list style, or the static fallback when there is no layout. */
      function customSelectListStyleOf(placement) {
        if (placement === null) return customSelectListStyle
        return Object.assign({}, customSelectListStyle, {
          top: placement.top,
          bottom: placement.bottom,
          left: placement.left,
          right: 'auto',
          width: placement.width,
          maxHeight: placement.maxHeight + 'px',
        })
      }
      const HOVER_DETAIL_DELAY_MS = 260

      // ---- Detail description modes -------------------------------------------------------
      // Every option that ships a long explanation renders it in one of three modes. The mode
      // lives in module state, so the conversation panel, the "more" dialog and the plugin
      // detail page follow one switch at once.
      /** The three display modes, in the order the toggle lists them. */
      const DETAIL_MODES = ['minimal', 'tooltip', 'expanded']
      /** The `localStorage` key the chosen mode is persisted under. */
      const DETAIL_MODE_STORAGE_KEY = 'dsh-orchestrator:detail-mode'
      /** The mode a fresh install starts in: no static description and no `?` at all. */
      const DETAIL_MODE_DEFAULT = 'minimal'
      /** The value a portalled hint bubble carries in `data-tooltip`. */
      const HINT_TOOLTIP_ATTR = 'detail-hint'
      /** The selector an outside-click test uses to keep a portalled bubble from closing its panel. */
      const HINT_TOOLTIP_SELECTOR = '[data-tooltip="detail-hint"]'
      /** The marker a CustomSelect puts on its trigger and on its portalled listbox. */
      const CUSTOM_SELECT_SELECTOR = '[data-custom-select]'
      /** How long a bubble outlives the pointer leaving its trigger, so moving into it never flickers. */
      const HINT_CLOSE_GRACE_MS = 120
      /** The widest a hint bubble may get, so a long description wraps instead of spanning the window. */
      const HINT_TOOLTIP_MAX_WIDTH = 320

      /** The host storage, or null where there is none (a unit test runtime, a locked-down host). */
      function detailModeStorage() {
        try {
          return typeof localStorage === 'undefined' ? null : localStorage
        } catch {
          return null
        }
      }

      /** @returns {string} The persisted mode, or the default when it is missing or unknown. */
      function readStoredDetailMode() {
        try {
          const stored = detailModeStorage()?.getItem(DETAIL_MODE_STORAGE_KEY)
          return DETAIL_MODES.includes(stored) ? stored : DETAIL_MODE_DEFAULT
        } catch {
          return DETAIL_MODE_DEFAULT
        }
      }

      let detailMode = readStoredDetailMode()
      /** Every mounted `useDetailMode` listener, so one switch moves every surface at once. */
      const detailModeListeners = new Set()
      /** How many hint bubbles are open; an open bubble owns Escape instead of its panel. */
      let openHintTooltips = 0

      /** Persist the mode, falling back to memory when the host storage refuses the write. */
      function persistDetailMode(mode) {
        try {
          detailModeStorage()?.setItem(DETAIL_MODE_STORAGE_KEY, mode)
        } catch {
          // A full or disabled storage must never break the switch itself.
        }
      }

      /**
       * Move every mounted surface to `next` and remember it. An unknown or unchanged mode is a no-op.
       * @param {string} next One of `DETAIL_MODES`.
       * @returns {void}
       */
      function setDetailMode(next) {
        if (!DETAIL_MODES.includes(next) || next === detailMode) return
        detailMode = next
        persistDetailMode(next)
        for (const listener of [...detailModeListeners]) listener()
      }

      /**
       * The shared detail-description mode: `[mode, setMode]`, kept in sync across surfaces.
       * @returns {[string, (next: string) => void]} The current mode and its setter.
       */
      function useDetailMode() {
        const [, bump] = React.useReducer((count) => count + 1, 0)
        React.useEffect(() => {
          detailModeListeners.add(bump)
          return () => { detailModeListeners.delete(bump) }
        }, [])
        return [detailMode, setDetailMode]
      }

      /**
       * Reset the module-level mode for tests. Only exported through `exports.__test`.
       * @param {string} [mode] The mode to start from; defaults to `minimal`.
       * @returns {void}
       */
      function resetDetailModeForTest(mode = DETAIL_MODE_DEFAULT) {
        detailMode = DETAIL_MODES.includes(mode) ? mode : DETAIL_MODE_DEFAULT
        try {
          detailModeStorage()?.removeItem(DETAIL_MODE_STORAGE_KEY)
        } catch {
          // Nothing to clear when the host has no usable storage.
        }
        for (const listener of [...detailModeListeners]) listener()
      }

      /** Words whose trailing period never ends a sentence. */
      const HINT_ABBREVIATIONS = new Set([
        'e.g', 'i.e', 'etc', 'vs', 'cf', 'al', 'approx', 'no', 'mr', 'mrs', 'ms', 'dr', 'prof', 'inc', 'ltd', 'fig', 'st',
      ])
      /** Opening quote characters and the closing character that ends the quoted run. */
      const HINT_QUOTE_PAIRS = {
        '"': '"',
        "'": "'",
        '\u201c': '\u201d',
        '\u2018': '\u2019',
        '\u300c': '\u300d',
        '\u300e': '\u300f',
      }

      /**
       * Whether `char` opens a quoted run here. A straight quote inside a word is an apostrophe.
       * @param {string} before The text already consumed, without `char`.
       * @param {string} char The candidate quote character.
       * @returns {boolean}
       */
      function opensHintQuote(before, char) {
        if (char !== '"' && char !== "'") return true
        const previous = before.slice(-1)
        return previous === '' || /[\s([{<\u2014\u2013]/.test(previous)
      }

      /**
       * Whether a period belongs to the token before it rather than ending a sentence.
       * Covers decimals and dotted identifiers (`1.5`, `index.js`), abbreviations (`e.g.`) and initials.
       * @param {string} before The text already consumed, without the period.
       * @param {string} next The character right after the period.
       * @returns {boolean}
       */
      function isProtectedHintPeriod(before, next) {
        if (next !== '' && !/\s/.test(next)) return true
        const token = /([A-Za-z][A-Za-z.]*)$/.exec(before)?.[1] ?? ''
        if (token === '') return false
        if (HINT_ABBREVIATIONS.has(token.toLowerCase())) return true
        if (/^(?:[A-Za-z]\.)+[A-Za-z]$/.test(token)) return true
        return /^[A-Za-z]$/.test(token)
      }

      /**
       * Split one description into readable sentences.
       *
       * A sentence ends at `。`, `；`, `;` or at a period that is followed by whitespace or the end
       * of the text. Quoted runs (`isolation: "shared"`, `“允许平级询问”`), English abbreviations,
       * decimals and numeric ranges (`10–86400`, `0–20`) are never split.
       * @param {string} text The description to split.
       * @returns {string[]} The sentences, trimmed and in reading order.
       */
      function splitHintSentences(text) {
        const source = typeof text === 'string' ? text : String(text ?? '')
        const sentences = []
        let current = ''
        let quote = null
        const push = () => {
          const trimmed = current.trim()
          if (trimmed !== '') sentences.push(trimmed)
          current = ''
        }
        for (let index = 0; index < source.length; index += 1) {
          const char = source[index]
          const next = source[index + 1] ?? ''
          if (quote !== null) {
            current += char
            if (char === quote) quote = null
            continue
          }
          if (Object.hasOwn(HINT_QUOTE_PAIRS, char) && opensHintQuote(current, char)) {
            quote = HINT_QUOTE_PAIRS[char]
            current += char
            continue
          }
          current += char
          if (char === '。' || char === '；' || char === ';') {
            push()
          } else if (char === '.' && !isProtectedHintPeriod(current.slice(0, -1), next)) {
            push()
          }
        }
        push()
        return sentences
      }

      // One sentence per line: the lead sentence carries the meaning, the rest stay quieter.
      const formattedHintStyle = {
        display: 'grid',
        gap: '4px',
        minWidth: 0,
        boxSizing: 'border-box',
        fontSize: '12px',
        lineHeight: 1.48,
        overflowWrap: 'anywhere',
      }
      const hintLeadSentenceStyle = {
        color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
      }
      const hintDetailSentenceStyle = {
        color: 'var(--dsw-alias-label-tertiary, inherit)',
      }

      /**
       * Render a description as one sentence per line, lead sentence first.
       * @param {{ text: string, style?: Object<string, string | number> }} props
       * @returns {object | null} The formatted block, or null when there is nothing to show.
       */
      function FormattedHint({ text, style }) {
        const sentences = splitHintSentences(text)
        if (sentences.length === 0) return null
        return h(
          'div',
          {
            'data-hint': 'formatted',
            style: style === undefined ? formattedHintStyle : { ...formattedHintStyle, ...style },
          },
          sentences.map((sentence, index) => h(
            'div',
            {
              key: index,
              'data-hint-sentence': index === 0 ? 'lead' : 'detail',
              style: index === 0 ? hintLeadSentenceStyle : hintDetailSentenceStyle,
            },
            sentence,
          )),
        )
      }

      /**
       * Place a hint bubble beside its trigger without crossing a viewport edge.
       *
       * The bubble opens below the trigger when the measured height fits there, otherwise on the
       * side with more room, and it is capped to that room so a long description scrolls instead
       * of being clipped. A null rect (a host without layout) leaves the caller on its static style.
       * @param {{ top: number, bottom: number, left: number } | null | undefined} rect
       * @param {number | undefined} viewportWidth
       * @param {number | undefined} viewportHeight
       * @param {{ gap?: number, margin?: number, maxWidth?: number, height?: number }} options
       * @returns {{ side: string, left: number, width: number, top: number | string,
       *   bottom: number | string, maxHeight: number } | null}
       */
      function hintTooltipPlacement(rect, viewportWidth, viewportHeight, options = {}) {
        const { gap = 6, margin = 8, maxWidth = HINT_TOOLTIP_MAX_WIDTH, height = 0 } = options
        if (!rect || ![rect.top, rect.bottom, rect.left].every(Number.isFinite)) return null
        const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1024
        const vh = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 900
        const width = Math.max(96, Math.min(maxWidth, vw - margin * 2))
        const left = Math.min(Math.max(margin, rect.left), Math.max(margin, vw - width - margin))
        const below = Math.max(0, vh - rect.bottom - gap - margin)
        const above = Math.max(0, rect.top - gap - margin)
        const fitsDown = below >= height
        const fitsUp = above >= height
        const side = fitsDown || (!fitsUp && below >= above) ? 'down' : 'up'
        return {
          side,
          left,
          width,
          top: side === 'down' ? rect.bottom + gap : 'auto',
          bottom: side === 'up' ? vh - rect.top + gap : 'auto',
          maxHeight: Math.max(80, side === 'down' ? below : above),
        }
      }

      /** @param {object | null} placement @returns {Object<string, string | number>} Bubble styles. */
      function hintBubbleStyleOf(placement) {
        const base = {
          position: 'fixed',
          zIndex: 1140,
          boxSizing: 'border-box',
          maxWidth: HINT_TOOLTIP_MAX_WIDTH + 'px',
          padding: '8px 10px',
          borderRadius: '10px',
          border: panelBorder,
          background: 'var(--dsw-alias-bg-layer-2, Canvas)',
          color: 'var(--dsw-alias-label-primary, CanvasText)',
          boxShadow: '0 12px 32px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 30%, transparent)',
          fontSize: '12px',
          overflowY: 'auto',
          overflowX: 'hidden',
          overscrollBehavior: 'contain',
        }
        if (placement === null) return { ...base, top: 0, left: 0, visibility: 'hidden' }
        return {
          ...base,
          top: placement.top,
          bottom: placement.bottom,
          left: placement.left,
          width: placement.width,
          maxHeight: placement.maxHeight,
        }
      }

      const hintTriggerStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flex: '0 0 auto',
        width: '15px',
        height: '15px',
        padding: 0,
        margin: 0,
        borderRadius: '50%',
        border: '1px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 26%, transparent))',
        background: 'transparent',
        color: 'var(--dsw-alias-label-tertiary, inherit)',
        font: 'inherit',
        fontSize: '10px',
        fontWeight: 600,
        lineHeight: 1,
        cursor: 'help',
      }

      let hintTooltipSeq = 0

      /**
       * A compact `?` trigger that floats the full description in a body portal.
       *
       * Hover or keyboard focus opens the bubble; leaving the trigger or the bubble closes it after
       * a short grace period, so moving the pointer from one into the other never flickers. Escape
       * closes it at once.
       * @param {{ text: string, label?: string }} props `text` is the description, `label` its accessible name.
       * @returns {object} The trigger and, while open, the portalled bubble.
       */
      function HintTooltip({ text, label }) {
        const [open, setOpen] = React.useState(false)
        const [placement, setPlacement] = React.useState(null)
        const trigger = React.useRef(null)
        const bubble = React.useRef(null)
        const closing = React.useRef(null)
        const hintId = React.useRef(null)
        if (hintId.current === null) hintId.current = 'dsh-orch-hint-' + (hintTooltipSeq += 1)

        const clearClosing = () => {
          if (closing.current === null) return
          clearTimeout(closing.current)
          closing.current = null
        }
        const show = () => {
          clearClosing()
          setOpen(true)
        }
        const hide = () => {
          clearClosing()
          setOpen(false)
        }
        const scheduleHide = () => {
          clearClosing()
          if (typeof setTimeout !== 'function') {
            hide()
            return
          }
          closing.current = setTimeout(() => {
            closing.current = null
            setOpen(false)
          }, HINT_CLOSE_GRACE_MS)
        }
        const inside = (node) => Boolean(node) &&
          (Boolean(trigger.current?.contains?.(node)) || Boolean(bubble.current?.contains?.(node)))
        const leave = (event) => {
          if (!inside(event?.relatedTarget)) scheduleHide()
        }

        React.useEffect(() => {
          if (!open) return undefined
          openHintTooltips += 1
          return () => { openHintTooltips -= 1 }
        }, [open])
        React.useEffect(() => () => clearClosing(), [])
        React.useEffect(() => {
          const doc = docOf(trigger.current)
          if (!open || !doc) return undefined
          const onKeyDown = (event) => {
            if (event.key !== 'Escape') return
            event.preventDefault?.()
            event.stopPropagation?.()
            hide()
          }
          doc?.addEventListener?.('keydown', onKeyDown, true)
          return () => doc?.removeEventListener?.('keydown', onKeyDown, true)
        }, [open])
        useLayoutEffect(() => {
          if (!open) {
            setPlacement(null)
            return undefined
          }
          const node = trigger.current
          const win = winOf(node)
          if (!node?.getBoundingClientRect || !win) return undefined
          const measure = () => {
            const rect = node.getBoundingClientRect()
            const height = bubble.current?.getBoundingClientRect?.().height ?? 0
            const next = hintTooltipPlacement(rect, win.innerWidth, win.innerHeight, { height })
            if (next !== null) setPlacement(next)
          }
          measure()
          win.addEventListener?.('resize', measure)
          win.addEventListener?.('scroll', measure, true)
          return () => {
            win.removeEventListener?.('resize', measure)
            win.removeEventListener?.('scroll', measure, true)
          }
        }, [open, text])

        const bubbleNode = open ? h(
          'div',
          {
            ref: bubble,
            id: hintId.current,
            role: 'tooltip',
            'data-tooltip': HINT_TOOLTIP_ATTR,
            'data-side': placement?.side,
            className: 'dsh-orch-hint-bubble',
            style: hintBubbleStyleOf(placement),
            onMouseEnter: clearClosing,
            onMouseLeave: leave,
          },
          h(FormattedHint, { text }),
        ) : null

        return h(React.Fragment ?? 'div', null,
          h('button', {
            ref: trigger,
            type: 'button',
            className: 'dsh-orch-hint-trigger',
            'data-hint-trigger': 'true',
            'aria-label': label ?? text,
            'aria-describedby': open ? hintId.current : undefined,
            style: hintTriggerStyle,
            onMouseEnter: show,
            onMouseLeave: leave,
            onFocus: show,
            onBlur: hide,
            onClick: (event) => {
              event.preventDefault?.()
              return open ? hide() : show()
            },
          }, '?'),
          portalToBody(bubbleNode, trigger.current),
        )
      }

      const detailToggleStyle = {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: '6px 8px',
        minWidth: 0,
      }
      const detailToggleLabelStyle = {
        fontSize: '11px',
        fontWeight: 500,
        lineHeight: 1.2,
        color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
        whiteSpace: 'nowrap',
      }
      const detailSegmentGroupStyle = {
        display: 'inline-grid',
        gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
        padding: '2px',
        gap: '2px',
        borderRadius: '8px',
        border: panelBorder,
        background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 4%, transparent))',
        boxSizing: 'border-box',
        flex: '0 0 auto',
        maxWidth: '100%',
      }
      const detailSegmentButtonStyle = (active) => ({
        height: '24px',
        padding: '0 10px',
        borderRadius: '6px',
        border: active ? '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 42%, transparent)' : '1px solid transparent',
        background: active ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 16%, transparent)' : 'transparent',
        color: active
          ? 'var(--dsw-alias-label-primary, inherit)'
          : 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
        font: 'inherit',
        fontSize: '11px',
        fontWeight: active ? 600 : 500,
        lineHeight: 1,
        whiteSpace: 'nowrap',
        cursor: 'pointer',
      })

      /**
       * The three-way detail-description switch every surface shares.
       * @param {{ t: (key: string) => string }} props
       * @returns {object} A labelled radio group that writes the shared mode.
       */
      function DetailModeToggle({ t }) {
        const [mode, setMode] = useDetailMode()
        return h(
          'div',
          { 'data-detail-mode': mode, className: 'dsh-orch-detail-toggle', style: detailToggleStyle },
          h('span', { style: detailToggleLabelStyle }, t('detail.label')),
          h(
            'div',
            { role: 'radiogroup', 'aria-label': t('detail.group'), style: detailSegmentGroupStyle },
            DETAIL_MODES.map((candidate) => h('button', {
              key: candidate,
              type: 'button',
              role: 'radio',
              className: 'dsh-orch-segment-btn',
              'aria-checked': candidate === mode,
              'data-detail-mode-option': candidate,
              style: detailSegmentButtonStyle(candidate === mode),
              onClick: () => setMode(candidate),
            }, t('detail.' + candidate))),
          ),
        )
      }

      /**
       * Detect clipped text while tolerating one pixel of subpixel rounding.
       * @param {{ scrollWidth?: number, clientWidth?: number } | null | undefined} node
       * @returns {boolean} Whether the node has horizontally truncated text.
       */
      function isTextTruncated(node) {
        return typeof node?.scrollWidth === 'number' &&
          typeof node?.clientWidth === 'number' && node.clientWidth > 0 &&
          node.scrollWidth > node.clientWidth + 1
      }

      /**
       * Place a single-line detail beside its row, preferring available right space.
       * @param {{ top: number, left: number, width?: number, right?: number,
       *   height?: number, bottom?: number } | null | undefined} rect
       * @param {number | undefined} viewportWidth Viewport width in CSS pixels.
       * @param {{ gap?: number, margin?: number, minPreferred?: number }} options
       * @returns {{ side: string, top: number, left: number | string,
       *   right: number | string, height: number, maxWidth: number } | null}
       */
      function horizontalTooltipPlacement(
        rect, viewportWidth, { gap = 8, margin = 8, minPreferred = 180 } = {},
      ) {
        if (!rect || typeof rect.top !== 'number' || typeof rect.left !== 'number') return null
        const width = typeof rect.width === 'number' ? rect.width : 0
        const rightEdge = typeof rect.right === 'number' ? rect.right : rect.left + width
        const height = typeof rect.height === 'number' && rect.height > 0 ? rect.height
          : typeof rect.bottom === 'number' && rect.bottom > rect.top ? rect.bottom - rect.top : 28
        const vw = typeof viewportWidth === 'number' && viewportWidth > 0 ? viewportWidth : 1024
        const rightSpace = Math.max(0, vw - (rightEdge + gap) - margin)
        const leftSpace = Math.max(0, rect.left - gap - margin)
        if (rightSpace >= minPreferred || rightSpace >= leftSpace) {
          return {
            side: 'right', top: rect.top, left: rightEdge + gap, right: 'auto',
            height, maxWidth: Math.max(80, rightSpace),
          }
        }
        return {
          side: 'left', top: rect.top, left: 'auto',
          right: Math.max(margin, vw - rect.left + gap),
          height, maxWidth: Math.max(80, leftSpace),
        }
      }

      /**
       * Keep a horizontal detail fixed, single-line and exactly as tall as its row.
       * @param {{ top: number, left: number | string, right: number | string,
       *   height: number, maxWidth: number }} placement Measured horizontal position.
       * @returns {Object<string, string | number>} Non-interactive tooltip styles.
       */
      function horizontalTooltipStyleOf(placement) {
        return {
          position: 'fixed',
          top: placement.top,
          left: placement.left,
          right: placement.right,
          height: placement.height + 'px',
          maxWidth: placement.maxWidth + 'px',
          zIndex: 1130,
          display: 'inline-flex',
          alignItems: 'center',
          padding: '0 10px',
          borderRadius: '8px',
          border: dropdownStyle.border,
          background: 'var(--dsw-alias-bg-layer-2, Canvas)',
          color: 'var(--dsw-alias-label-primary, CanvasText)',
          boxShadow: '0 12px 32px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 30%, transparent)',
          fontSize: '12px',
          lineHeight: 1,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          boxSizing: 'border-box',
          pointerEvents: 'none',
        }
      }

      const filterRowStyle = {
        display: 'flex',
        minWidth: 0,
        alignItems: 'center',
        gap: '6px',
        position: 'sticky',
        top: 0,
        background: 'var(--dsw-alias-bg-layer-2, Canvas)',
        paddingBottom: '4px',
      }
      const groupStyle = {
        padding: '6px 8px 2px',
        color: 'var(--dsw-alias-label-tertiary, inherit)',
        fontSize: '11px',
        fontWeight: 600,
      }
      const optionStyle = (active, selected) => ({
        border: 'none',
        borderRadius: '6px',
        padding: '5px 8px',
        font: 'inherit',
        textAlign: 'left',
        color: 'inherit',
        cursor: 'pointer',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        fontWeight: selected ? 600 : 400,
        background: selected
          ? 'var(--dsw-alias-button-ghost-active-fill, color-mix(in srgb, currentColor 12%, transparent))'
          : active
            ? 'var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent))'
            : 'transparent',
      })

      /** Re-render when a config scope changes, and return its current snapshot. */
      function useScope(scope) {
        const [, bump] = React.useReducer((n) => n + 1, 0)
        React.useEffect(() => scope.subscribe(() => bump()), [scope])
        return scope.getSnapshot()
      }

      /** Subscribe to a host snapshot store without requiring a newer React API. */
      function useExternalSnapshot(store) {
        const [, bump] = React.useReducer((n) => n + 1, 0)
        React.useEffect(() => {
          if (store === undefined || typeof store.subscribe !== 'function') return undefined
          return store.subscribe(() => bump())
        }, [store])
        return store !== undefined && typeof store.getSnapshot === 'function' ? store.getSnapshot() : undefined
      }

      /** Resolve a usable per-session host directory, or leave the caller on the RPC fallback. */
      function resolveModelDirectory(modelDirectories, sessionId) {
        if (
          modelDirectories === undefined ||
          sessionId === undefined ||
          sessionId === null ||
          sessionId === '' ||
          typeof modelDirectories.directoryFor !== 'function'
        ) return undefined
        try {
          const directory = modelDirectories.directoryFor(sessionId)
          const store = directory?.store
          return store !== undefined && typeof store.subscribe === 'function' && typeof store.getSnapshot === 'function'
            ? directory
            : undefined
        } catch {
          return undefined
        }
      }

      /** Read host model-directory lifecycle and groups. */
      function useModelDirectory(directory) {
        const snapshot = useExternalSnapshot(directory?.store)
        if (directory === undefined || snapshot === undefined) {
          return { groups: undefined, loading: false, error: null }
        }
        return {
          groups: Array.isArray(snapshot.groups) ? snapshot.groups : [],
          loading: snapshot.status === 'idle' || snapshot.status === 'loading',
          error: typeof snapshot.error === 'string' && snapshot.error !== '' ? snapshot.error : null,
        }
      }

      /**
       * The subagent check interval. Edits stay local until blur or Enter; invalid input is
       * rejected without writing and the shown value snaps back to the stored one. The panel's
       * effective config keeps the field in step with a value changed anywhere else.
       */
      function SuperviseIntervalField({ config, editable, saveField, t, onValidityChange, onResetField }) {
        const [detailMode] = useDetailMode()
        const current = intervalOf(config)
        const [draft, setDraft] = React.useState(String(current))
        const [hint, setHint] = React.useState(null)
        const [busy, setBusy] = React.useState(false)
        const alive = React.useRef(true)
        const shown = React.useRef(current)
        const draftMode = typeof onValidityChange === 'function'

        React.useEffect(() => {
          alive.current = true
          return () => {
            alive.current = false
          }
        }, [])
        // Follow the stored value when it changed somewhere else.
        React.useEffect(() => {
          if (shown.current === current) return
          shown.current = current
          setDraft(String(current))
        }, [current])
        // The warning is transient; a successful commit also clears it.
        React.useEffect(() => {
          if (hint === null || typeof setTimeout !== 'function') return undefined
          const timer = setTimeout(() => {
            if (alive.current) setHint(null)
          }, 4000)
          return () => clearTimeout(timer)
        }, [hint])

        const reject = (message) => {
          setHint(message)
          setDraft(String(current))
        }

        const commit = async () => {
          if (busy) return
          const parsed = parseInterval(draft)
          if (!parsed.ok) {
            if (draftMode) { onValidityChange(t('supervise.invalid')); setHint(t('supervise.invalid')); return }
            reject(t('supervise.invalid'))
            return
          }
          // Same value: no mutate, just put the field back in its canonical form.
          if (parsed.seconds === current) {
            setDraft(String(current))
            setHint(null)
            return
          }
          if (!editable) {
            reject(t('supervise.readonly'))
            return
          }
          setBusy(true)
          try {
            const failure = await saveField(INTERVAL.key, parsed.seconds, { reportError: false })
            if (!alive.current) return
            if (failure === null) setHint(null)
            else reject(failure)
          } finally {
            if (alive.current) setBusy(false)
          }
        }

        return h(
          'div',
          { style: { display: 'grid', gap: '4px', minWidth: 0 } },
          h(
            'div',
            { style: behaviorRowStyle },
            h(
              'span',
              { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
              h('span', { style: { fontWeight: 600, minWidth: 0 } }, t('supervise.label')),
              detailMode === 'tooltip' ? h(HintTooltip, { text: t('supervise.hint'), label: t('supervise.label') }) : null,
            ),
            h('input', {
              // Plain text keeps non-numeric input observable: a number input sanitizes "abc"
              // to an empty value, which this field would then read as "use the default".
              type: 'text',
              inputMode: 'numeric',
              min: INTERVAL.min,
              max: INTERVAL.max,
              step: 1,
              value: draft,
              disabled: busy || !editable,
              'aria-label': t('supervise.label'),
              style: behaviorInputStyle,
              onChange: (event) => {
                const value = event.target.value
                setDraft(value)
                if (!draftMode) return
                const parsed = parseInterval(value)
                if (!parsed.ok) { onValidityChange(t('supervise.invalid')); setHint(t('supervise.invalid')); return }
                onValidityChange(null)
                setHint(null)
                void saveField(INTERVAL.key, parsed.seconds, { reportError: false })
              },
              onBlur: () => commit(),
              onKeyDown: (event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  return commit()
                }
                if (event.key === 'Escape') {
                  event.preventDefault()
                  if (draftMode && typeof onResetField === 'function') setDraft(String(onResetField(INTERVAL.key) ?? current))
                  else setDraft(String(current))
                  setHint(null)
                  if (draftMode) onValidityChange(null)
                }
                return undefined
              },
            }),
          ),
          detailMode === 'expanded' ? h(FormattedHint, { text: t('supervise.hint') }) : null,
          hint === null ? null : h('div', { style: { color: errorColor }, role: 'alert' }, hint),
        )
      }

      /**
       * The subagent patrol notice count, plus the unlimited switch beside it. The count is
       * editable only while unlimited patrol is off; switching unlimited on locks the field
       * and keeps the patrol running until the child stops, delivers, or ends. Edits stay
       * local until blur or Enter, and invalid input is rejected without writing.
       */
      function SuperviseCountField({ config, editable, saveField, t, onValidityChange, onResetField }) {
        const [detailMode] = useDetailMode()
        const current = patrolCountOf(config)
        const unlimited = unlimitedOf(config)
        const [draft, setDraft] = React.useState(String(current))
        const [hint, setHint] = React.useState(null)
        const [busy, setBusy] = React.useState(false)
        const alive = React.useRef(true)
        const shown = React.useRef(current)
        const draftMode = typeof onValidityChange === 'function'

        React.useEffect(() => {
          alive.current = true
          return () => {
            alive.current = false
          }
        }, [])
        // Follow the stored value when it changed somewhere else.
        React.useEffect(() => {
          if (shown.current === current) return
          shown.current = current
          setDraft(String(current))
        }, [current])
        // The warning is transient; a successful commit also clears it.
        React.useEffect(() => {
          if (hint === null || typeof setTimeout !== 'function') return undefined
          const timer = setTimeout(() => {
            if (alive.current) setHint(null)
          }, 4000)
          return () => clearTimeout(timer)
        }, [hint])

        const reject = (message) => {
          setHint(message)
          setDraft(String(current))
        }

        const commit = async () => {
          if (busy || unlimited) return
          const parsed = parsePatrolCount(draft)
          if (!parsed.ok) {
            if (draftMode) { onValidityChange(t('supervise.countInvalid')); setHint(t('supervise.countInvalid')); return }
            reject(t('supervise.countInvalid'))
            return
          }
          // Same value: no mutate, just put the field back in its canonical form.
          if (parsed.count === current) {
            setDraft(String(current))
            setHint(null)
            return
          }
          if (!editable) {
            reject(t('supervise.readonly'))
            return
          }
          setBusy(true)
          try {
            const failure = await saveField(PATROL_COUNT.key, parsed.count, { reportError: false })
            if (!alive.current) return
            if (failure === null) setHint(null)
            else reject(failure)
          } finally {
            if (alive.current) setBusy(false)
          }
        }

        const toggleUnlimited = async (on) => {
          if (busy) return
          if (!editable) {
            setHint(t('supervise.readonly'))
            return
          }
          if (on && draftMode) { onValidityChange(null); setHint(null) }
          setBusy(true)
          try {
            const failure = await saveField(PATROL_COUNT.unlimitedKey, on, { reportError: false })
            if (!alive.current) return
            setHint(failure)
            // Turning unlimited on discards an uncommitted draft: the field is locked now.
            if (failure === null && on) setDraft(String(current))
          } finally {
            if (alive.current) setBusy(false)
          }
        }

        return h(
          'div',
          { style: { display: 'grid', gap: '4px', minWidth: 0 } },
          h('div', { style: behaviorRowStyle },
            h('span', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
              h('strong', null, t('supervise.countLabel')),
              detailMode === 'tooltip' ? h(HintTooltip, { text: t('supervise.countHint'), label: t('supervise.countLabel') }) : null,
            ),
            h('div', { style: { ...behaviorControlStyle, display: 'flex', alignItems: 'center', gap: '10px' } },
            h('input', {
              // Plain text keeps non-numeric input observable: a number input sanitizes "abc"
              // to an empty value, which this field would then read as "use the default".
              type: 'text',
              inputMode: 'numeric',
              min: PATROL_COUNT.min,
              max: PATROL_COUNT.max,
              step: 1,
              value: unlimited ? t('supervise.unlimitedValue') : draft,
              disabled: unlimited || busy || !editable,
              'aria-label': t('supervise.countLabel'),
              style: {
                ...selectStyle,
                flex: '1 1 0',
                minWidth: 0,
                opacity: unlimited ? 0.5 : 1,
                cursor: unlimited ? 'not-allowed' : undefined,
              },
              onChange: (event) => {
                const value = event.target.value
                setDraft(value)
                if (!draftMode || unlimited) return
                const parsed = parsePatrolCount(value)
                if (!parsed.ok) { onValidityChange(t('supervise.countInvalid')); setHint(t('supervise.countInvalid')); return }
                onValidityChange(null)
                setHint(null)
                void saveField(PATROL_COUNT.key, parsed.count, { reportError: false })
              },
              onBlur: () => commit(),
              onKeyDown: (event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  return commit()
                }
                if (event.key === 'Escape') {
                  event.preventDefault()
                  if (draftMode && typeof onResetField === 'function') setDraft(String(onResetField(PATROL_COUNT.key) ?? current))
                  else setDraft(String(current))
                  setHint(null)
                  if (draftMode) onValidityChange(null)
                }
                return undefined
              },
            }),
              h(EnableSwitch, {
                checked: unlimited,
                disabled: busy || !editable,
                onChange: toggleUnlimited,
                label: t('supervise.unlimitedLabel'),
              }),
            ),
          ),
          detailMode === 'expanded' ? h(FormattedHint, { text: t('supervise.countHint') }) : null,
          hint === null ? null : h('div', { style: { color: errorColor }, role: 'alert' }, hint),
        )
      }

      /**
       * The live thinking summary switch and its worst-case token cap. The token input is
       * editable only while the switch is on; turning it off clears draft validation and
       * restores the stored value. Edits stay local until blur or Enter, and invalid input
       * is rejected without writing.
       */
      function SuperviseReasoningField({ config, editable, saveField, t, onValidityChange, onResetField }) {
        const [detailMode] = useDetailMode()
        const current = reasoningSummaryMaxTokensOf(config)
        const enabled = reasoningSummaryEnabledOf(config)
        const [draft, setDraft] = React.useState(String(current))
        const [hint, setHint] = React.useState(null)
        const [busy, setBusy] = React.useState(false)
        const alive = React.useRef(true)
        const shown = React.useRef(current)
        const draftMode = typeof onValidityChange === 'function'

        React.useEffect(() => {
          alive.current = true
          return () => {
            alive.current = false
          }
        }, [])
        // Follow the stored value when it changed somewhere else.
        React.useEffect(() => {
          if (shown.current === current) return
          shown.current = current
          setDraft(String(current))
        }, [current])
        // The warning is transient; a successful commit also clears it.
        React.useEffect(() => {
          if (hint === null || typeof setTimeout !== 'function') return undefined
          const timer = setTimeout(() => {
            if (alive.current) setHint(null)
          }, 4000)
          return () => clearTimeout(timer)
        }, [hint])

        const reject = (message) => {
          setHint(message)
          setDraft(String(current))
        }

        const commit = async () => {
          if (busy || !enabled) return
          const parsed = parseReasoningSummaryMaxTokens(draft)
          if (!parsed.ok) {
            if (draftMode) { onValidityChange(t('supervise.reasoningInvalid')); setHint(t('supervise.reasoningInvalid')); return }
            reject(t('supervise.reasoningInvalid'))
            return
          }
          // Same value: no mutate, just put the field back in its canonical form.
          if (parsed.tokens === current) {
            setDraft(String(current))
            setHint(null)
            return
          }
          if (!editable) {
            reject(t('supervise.readonly'))
            return
          }
          setBusy(true)
          try {
            const failure = await saveField(REASONING_SUMMARY.key, parsed.tokens, { reportError: false })
            if (!alive.current) return
            if (failure === null) setHint(null)
            else reject(failure)
          } finally {
            if (alive.current) setBusy(false)
          }
        }

        const toggleEnabled = async (on) => {
          if (busy) return
          if (!editable) {
            setHint(t('supervise.readonly'))
            return
          }
          if (!on && draftMode) { onValidityChange(null); setHint(null); setDraft(String(current)) }
          setBusy(true)
          try {
            const failure = await saveField(REASONING_SUMMARY.enabledKey, on, { reportError: false })
            if (!alive.current) return
            setHint(failure)
            if (failure === null && !on) setDraft(String(current))
          } finally {
            if (alive.current) setBusy(false)
          }
        }

        return h(
          'div',
          { style: { display: 'grid', gap: '4px', minWidth: 0 } },
          h('div', { style: behaviorRowStyle },
            h('span', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
              h('strong', null, t('supervise.reasoningLabel')),
              detailMode === 'tooltip' ? h(HintTooltip, { text: t('supervise.reasoningHint'), label: t('supervise.reasoningLabel') }) : null,
            ),
            h('div', { style: { ...behaviorControlStyle, display: 'flex', alignItems: 'center', gap: '10px' } },
              h('input', {
                // Plain text keeps non-numeric input observable: a number input sanitizes "abc"
                // to an empty value, which this field would then read as "use the default".
                type: 'text',
                inputMode: 'numeric',
                min: REASONING_SUMMARY.min,
                max: REASONING_SUMMARY.max,
                step: 1,
                value: enabled ? draft : t('supervise.reasoningOffValue'),
                disabled: !enabled || busy || !editable,
                'aria-label': t('supervise.reasoningTokensLabel'),
                style: {
                  ...selectStyle,
                  flex: '1 1 0',
                  minWidth: 0,
                  opacity: enabled ? 1 : 0.5,
                  cursor: enabled ? undefined : 'not-allowed',
                },
                onChange: (event) => {
                  const value = event.target.value
                  setDraft(value)
                  if (!draftMode || !enabled) return
                  const parsed = parseReasoningSummaryMaxTokens(value)
                  if (!parsed.ok) { onValidityChange(t('supervise.reasoningInvalid')); setHint(t('supervise.reasoningInvalid')); return }
                  onValidityChange(null)
                  setHint(null)
                  void saveField(REASONING_SUMMARY.key, parsed.tokens, { reportError: false })
                },
                onBlur: () => commit(),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    return commit()
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    if (draftMode && typeof onResetField === 'function') setDraft(String(onResetField(REASONING_SUMMARY.key) ?? current))
                    else setDraft(String(current))
                    setHint(null)
                    if (draftMode) onValidityChange(null)
                  }
                  return undefined
                },
              }),
              h(EnableSwitch, {
                checked: enabled,
                disabled: busy || !editable,
                onChange: toggleEnabled,
                label: t('supervise.reasoningEnableLabel'),
              }),
            ),
          ),
          detailMode === 'expanded' ? h(FormattedHint, { text: t('supervise.reasoningHint') }) : null,
          hint === null ? null : h('div', { style: { color: errorColor }, role: 'alert' }, hint),
        )
      }

      /**
       * The dispatch switch. A real checkbox with role="switch" gives Space-to-toggle and
       * the platform focus semantics for free; Enter is handled explicitly because a native
       * checkbox ignores it. The track and knob are inline styles (this bundle ships no
       * stylesheet), so the focus ring is state-driven rather than a :focus-visible rule.
       */
      function EnableSwitch({ checked, disabled, onChange, label }) {
        const [focused, setFocused] = React.useState(false)
        return h(
          'label',
          {
            style: {
              position: 'relative',
              display: 'inline-flex',
              flex: '0 0 auto',
              alignItems: 'center',
              cursor: disabled ? 'default' : 'pointer',
            },
          },
          h('input', {
            type: 'checkbox',
            role: 'switch',
            'aria-checked': checked ? 'true' : 'false',
            'aria-label': label,
            checked,
            disabled,
            style: {
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              margin: 0,
              opacity: 0,
              cursor: 'inherit',
            },
            onChange: (event) => onChange(event.target.checked),
            onKeyDown: (event) => {
              if (event.key !== 'Enter') return undefined
              event.preventDefault()
              if (!disabled) onChange(!checked)
              return undefined
            },
            onFocus: () => setFocused(true),
            onBlur: () => setFocused(false),
          }),
          h(
            'span',
            { 'aria-hidden': true, 'data-switch': checked ? 'on' : 'off', style: switchTrackStyle(checked, focused, disabled) },
            h('span', { style: switchKnobStyle(checked) }),
          ),
        )
      }

      function worktreeIsolationOf(config) {
        return config?.worktreeIsolationEnabled !== false
      }

      const hintStyle = {
        color: 'var(--dsw-alias-label-tertiary, inherit)',
        lineHeight: 1.3,
        boxSizing: 'border-box',
      }
      const alertStyle = {
        color: errorColor,
        boxSizing: 'border-box',
      }
      const moreFields = [
        ['mainAgentCollaborationEnabled', 'collaboration'],
        ['worktreeIsolationEnabled', 'worktreeIsolation'],
        ['deleteWorktreeAfterMerge', 'deleteWorktreeAfterMerge'],
        ['immediateConfigApply', 'immediateConfigApply'],
        ['delegateInheritContextEnabled', 'delegateInheritContext'],
        ['peerReadOnlyConsultEnabled', 'peerReadOnlyConsult'],
      ]

      /**
       * A labelled switch with an optional long description.
       *
       * The description follows the shared detail mode: hidden in `minimal`, a `?` bubble in
       * `tooltip`, and one sentence per line under the label in `expanded`.
       * @param {{ checked: boolean, disabled: boolean, onChange: (on: boolean) => unknown,
       *   label: string, hint?: string, field: string }} props
       * @returns {object}
       */
      function SettingSwitch({ checked, disabled, onChange, label, hint, field, badge }) {
        const [detailMode] = useDetailMode()
        const described = typeof hint === 'string' && hint.trim() !== ''
        return h(
          'div',
          {
            'data-setting': field,
            // The switch never shrinks, and the label block takes the rest: a zero minimum on
            // both keeps a long hint from widening the row past the left column.
            style: { display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 },
          },
          h(
            'div',
            { style: { display: 'grid', gap: '2px', flex: '1 1 auto', minWidth: 0 } },
            h(
              'span',
              { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
              h('span', { style: { fontWeight: 600, minWidth: 0 } }, label),
              badge ? h('span', { style: {
                flex: 'none', fontSize: '11px', padding: '1px 5px', borderRadius: '4px',
                background: 'color-mix(in srgb, var(--dsw-alias-label-warning, currentColor) 18%, transparent)',
              } }, badge) : null,
              described && detailMode === 'tooltip' ? h(HintTooltip, { text: hint, label }) : null,
            ),
            described && detailMode === 'expanded' ? h(FormattedHint, { text: hint }) : null,
          ),
          h(EnableSwitch, { checked, disabled, onChange, label }),
        )
      }

      const behaviorFields = new Set(['delegateInheritContextEnabled', 'peerReadOnlyConsultEnabled'])

      function behaviorSummary(config, t) {
        const policy = config.childReusePolicy ?? 'adaptive'
        const name = t(policy === 'adaptive' ? 'reuse.short' : `reuse.${policy}`)
        const count = patrolCountOf(config)
        if (!unlimitedOf(config) && count === 0) return `${name} · ${t('behavior.off')}`
        return [name, fillTemplate(t('behavior.interval'), { n: intervalOf(config) }),
          unlimitedOf(config) ? t('behavior.unlimited') : fillTemplate(t('behavior.count'), { n: count })].join(' · ')
      }

      function ReuseSettings({ config, editable, saveField, t, configScope = 'page', onValidityChange }) {
        const [detailMode] = useDetailMode()
        const policy = config.childReusePolicy ?? 'adaptive'
        const minutes = config[IDLE.key] ?? IDLE.fallback
        const [expanded, setExpanded] = React.useState(false)
        const inDialog = configScope === 'dialog'
        const policyName = t(policy === 'adaptive' ? 'reuse.short' : `reuse.${policy}`)
        const [draft, setDraft] = React.useState(null)
        const [invalid, setInvalid] = React.useState(false)
        const disabled = !editable || policy === 'independent'
        const draftMode = typeof onValidityChange === 'function'
        React.useEffect(() => {
          if (!disabled || !draftMode) return
          setInvalid(false)
          setDraft(null)
          onValidityChange(null)
        }, [disabled])
        const commit = (event) => {
          const input = event.currentTarget
          const next = input.valueAsNumber
          const valid = Number.isInteger(next) && next >= IDLE.min && next <= IDLE.max
          setInvalid(!disabled && !valid)
          if (draftMode) {
            if (!disabled && !valid) { onValidityChange(t('reuse.invalid')); return }
            onValidityChange(null)
            setDraft(null)
            if (!disabled && valid && next !== minutes) return saveField(IDLE.key, next)
            return
          }
          setDraft(null)
          if (!disabled && valid && next !== minutes) return saveField(IDLE.key, next)
        }
        const timeoutHint = `${t('reuse.ttl')} ${t('reuse.hint')}`
        const policyHint = detailMode === 'tooltip'
          ? h(HintTooltip, { label: t('reuse.label'), text: t('reuse.guide') }) : null
        return h('div', { style: { display: 'grid', minWidth: 0, gap: '8px', gridColumn: '1 / -1' } },
          inDialog ? h('div', { style: { ...headingRowStyle, position: 'relative' } },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
              h('strong', null, t('reuse.label')),
              policyHint ? h('span', { style: { display: 'inline-flex', position: 'relative', zIndex: 1 } }, policyHint) : null),
            h('button', {
              type: 'button', 'aria-expanded': expanded, 'data-action': 'toggle-reuse-policy',
              'aria-label': `${t('reuse.label')} · ${policyName}`,
              onClick: () => setExpanded(open => !open),
              style: { ...headingRowStyle, minWidth: 0, minHeight: '28px', padding: 0, border: 0,
                background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', textAlign: 'left' },
            }, h('span', { 'aria-hidden': true, style: { position: 'absolute', inset: 0 } }),
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px', textAlign: 'right' } },
              policyName, h('span', { 'aria-hidden': true, style: { fontSize: '1.3em', lineHeight: 1,
                transform: expanded ? 'rotate(90deg)' : 'none' } }, '›')))) : null,
          inDialog && detailMode === 'expanded' ? h(FormattedHint, { text: t('reuse.guide') }) : null,
          !inDialog || expanded ? h('fieldset', { 'aria-label': t('reuse.label'),
            style: { border: 0, margin: 0, padding: 0, minWidth: 0, color: 'inherit' } },
            inDialog ? null : h('legend', { style: { padding: 0, fontWeight: 600, marginBottom: '4px' } },
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, t('reuse.label'), policyHint)),
            !inDialog && detailMode === 'expanded' ? h(FormattedHint, { text: t('reuse.guide') }) : null,
            ['adaptive', 'strict', 'independent'].map((key) => {
              const label = t(`reuse.${key}`)
              const text = t(`reuse.${key}.note`)
              return h('div', { key, style: {
                borderRadius: '7px', padding: '6px', overflowWrap: 'anywhere', whiteSpace: 'normal',
                background: policy === key ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 12%, transparent)' : 'transparent',
              } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
                h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0,
                  flex: detailMode === 'tooltip' ? '0 1 auto' : 1, cursor: editable ? 'pointer' : 'default' } },
                h('input', {
                  type: 'radio', name: `childReusePolicy-${configScope}`, value: key, checked: policy === key,
                  disabled: !editable, style: allowedCheckboxStyle(editable),
                  onChange: () => saveField('childReusePolicy', key),
                }), h('strong', null, label)),
                detailMode === 'tooltip' ? h(HintTooltip, { text, label }) : null),
              detailMode === 'expanded' ? h(FormattedHint, { text, style: { marginInlineStart: '20px' } }) : null)
            })) : null,
          h('div', { style: behaviorRowStyle },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, h('strong', null, t('reuse.timeout')),
              detailMode === 'tooltip' ? h(HintTooltip, { text: timeoutHint, label: t('reuse.timeout') }) : null),
            h('input', {
              type: 'number', step: 1, min: IDLE.min, max: IDLE.max, disabled,
              'aria-label': t('reuse.timeout'),
              style: disabled ? { ...behaviorInputStyle, cursor: 'not-allowed', opacity: 0.5 } : behaviorInputStyle,
              value: disabled ? minutes : draft ?? minutes,
              onChange: (event) => {
                const value = event.target.value
                setDraft(value)
                if (!draftMode) return
                const next = Number(value)
                const valid = value.trim() !== '' && Number.isInteger(next) && next >= IDLE.min && next <= IDLE.max
                setInvalid(!disabled && !valid)
                if (disabled) return
                onValidityChange(valid ? null : t('reuse.invalid'))
                if (valid) void saveField(IDLE.key, next)
              }, onBlur: commit,
              onKeyDown: (event) => {
                if (event.key === 'Enter') event.currentTarget.blur()
              },
            })),
          invalid && !disabled ? h('span', { role: 'alert', style: alertStyle }, t('reuse.invalid')) : null,
          detailMode === 'expanded' ? h(FormattedHint, { text: timeoutHint }) : null)
      }

      const workspaceTableRowStyle = {
        display: 'grid',
        boxSizing: 'border-box',
        gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr) 28px',
        alignItems: 'start',
        gap: '8px',
      }
      const scenarioButtonStyle = {
        ...modelButtonStyle,
        minWidth: 0,
        color: 'var(--dsw-alias-label-primary, inherit)',
      }
      const customScenarioStyle = {
        width: '100%',
        maxWidth: '100%',
        minWidth: 0,
        boxSizing: 'border-box',
        display: 'block',
        borderRadius: '8px',
        border: panelBorder,
        background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 6%, transparent))',
        color: 'var(--dsw-alias-label-primary, inherit)',
        font: 'inherit',
        lineHeight: '18px',
        padding: '4px 8px',
        resize: 'none',
        margin: 0,
      }
      const customScenarioLineHeight = 28

      /**
       * Pick a preset id (or the empty id for a custom scenario) in a themed body portal.
       * @param {{ presets: { id: string, label: string }[], selected: string, disabled: boolean,
       *   onChange: (id: string) => unknown, listRef: { current: HTMLElement | null },
       *   t: (key: string) => string }} props
       */
      function ScenarioPicker({ presets, selected, disabled, onChange, listRef, t }) {
        const [open, setOpen] = React.useState(false)
        const [active, setActive] = React.useState(0)
        const [placement, setPlacement] = React.useState(null)
        const [hoverDetail, setHoverDetail] = React.useState(null)
        const trigger = React.useRef(null)
        const triggerLabel = React.useRef(null)
        const hoverTimer = React.useRef(null)
        const list = React.useRef(null)
        const options = React.useRef([])
        const label = t('scenarioRouting.scenario')
        const items = [...presets, { id: '', label: t('scenarioRouting.custom') }]
        const selectedIndex = items.findIndex(({ id }) => id === selected)
        const initialIndex = selectedIndex === -1 ? items.length - 1 : selectedIndex
        let attachedList = null
        const bindList = (node) => {
          if (node !== null) {
            attachedList = node
            list.current = node
            listRef.current = node
          } else if (attachedList !== null) {
            if (listRef.current === attachedList) listRef.current = null
            if (list.current === attachedList) list.current = null
            attachedList = null
          }
        }

        const clearHoverDetail = () => {
          if (hoverTimer.current !== null) {
            clearTimeout(hoverTimer.current)
            hoverTimer.current = null
          }
          setHoverDetail(null)
        }
        const scheduleHoverDetail = (text, measureNode, anchorNode) => {
          clearHoverDetail()
          if (!text || !isTextTruncated(measureNode)) return
          hoverTimer.current = setTimeout(() => {
            hoverTimer.current = null
            if (!isTextTruncated(measureNode)) return
            const rect = (anchorNode ?? measureNode)?.getBoundingClientRect?.()
            const tipPlacement = horizontalTooltipPlacement(
              rect, winOf(anchorNode ?? measureNode)?.innerWidth ?? 1024,
            )
            if (tipPlacement !== null) setHoverDetail({ text, placement: tipPlacement })
          }, HOVER_DETAIL_DELAY_MS)
        }

        const show = (index) => {
          clearHoverDetail()
          setActive(index)
          setOpen(true)
        }
        const dismiss = (restoreFocus = false) => {
          clearHoverDetail()
          setOpen(false)
          if (restoreFocus) trigger.current?.focus?.({ preventScroll: true })
        }
        const choose = (id) => {
          dismiss(true)
          if (id !== selected) return onChange(id)
          return undefined
        }
        const focusOption = (index) => {
          const option = options.current[index]
          const box = list.current
          option?.focus?.({ preventScroll: true })
          if (!option || !box) return
          const top = option.offsetTop
          const bottom = top + option.offsetHeight
          if (top < box.scrollTop) box.scrollTop = top
          else if (bottom > box.scrollTop + box.clientHeight) {
            box.scrollTop = bottom - box.clientHeight
          }
        }
        const onKeyDown = (event) => {
          clearHoverDetail()
          const { key } = event
          if (key !== 'ArrowDown' && key !== 'ArrowUp' &&
              (!open || (key !== 'Escape' && key !== 'Enter'))) return undefined
          event.preventDefault()
          if (key === 'Escape') {
            event.stopPropagation()
            dismiss(true)
          } else if (key === 'Enter') {
            return choose(items[active].id)
          } else if (!open) {
            show(initialIndex)
          } else {
            const index = options.current.indexOf(event.target)
            const step = key === 'ArrowDown' ? 1 : -1
            const next = ((index < 0 ? active : index) + step + items.length) % items.length
            setActive(next)
            focusOption(next)
          }
          return undefined
        }

        useLayoutEffect(() => {
          if (!open) return undefined
          const win = winOf(trigger.current)
          if (!win) return undefined
          focusOption(active)
          const measure = () => {
            const rect = trigger.current?.getBoundingClientRect?.()
            setPlacement(popupPlacement(rect, win.innerHeight, { minimum: 0 }))
          }
          measure()
          win.addEventListener?.('resize', measure)
          win.addEventListener?.('scroll', measure, true)
          return () => {
            win.removeEventListener?.('resize', measure)
            win.removeEventListener?.('scroll', measure, true)
          }
        }, [open])
        React.useEffect(() => {
          const doc = docOf(trigger.current)
          if (!open) return undefined
          const outside = (event) => {
            if (contains(trigger, event.target) || contains(list, event.target)) return
            // A hint bubble is portalled to the body, so pressing inside it is not "outside".
            if (event.target?.closest?.(HINT_TOOLTIP_SELECTOR)) return
            dismiss()
          }
          doc?.addEventListener?.('pointerdown', outside, true)
          return () => doc?.removeEventListener?.('pointerdown', outside, true)
        }, [open])
        React.useEffect(() => clearHoverDetail, [open, disabled])
        React.useEffect(() => {
          if (disabled) setOpen(false)
        }, [disabled])

        const listbox = open ? h('div', {
          ref: bindList,
          role: 'listbox',
          'aria-label': label,
          'data-side': placement?.side,
          style: dropdownStyleOf(placement),
          onKeyDown,
          onScroll: clearHoverDetail,
          onBlur: (event) => {
            if (!contains(list, event.relatedTarget) && !contains(trigger, event.relatedTarget)) dismiss()
          },
        }, items.flatMap(({ id, label: text }, index) => {
          const option = h('button', {
            key: id,
            ref: (node) => { options.current[index] = node },
            type: 'button',
            role: 'option',
            tabIndex: -1,
            'data-value': id,
            'aria-selected': id === selected,
            style: optionStyle(active === index, id === selected),
            onMouseEnter: (event) => {
              setActive(index)
              const node = options.current[index] ?? event?.currentTarget
              scheduleHoverDetail(text, node, node)
            },
            onMouseLeave: clearHoverDetail,
            onClick: () => choose(id),
          }, text)
          if (id === '' && presets.length > 0) {
            return [
              h('div', {
                key: '__custom_separator__',
                role: 'separator',
                style: { borderTop: panelBorder, marginBlock: '4px', marginInline: '4px' },
              }),
              option,
            ]
          }
          return [option]
        })) : null
        const hoverTooltip = hoverDetail ? h('div', {
          role: 'tooltip',
          'data-scenario-hover-detail': 'true',
          'data-side': hoverDetail.placement.side,
          style: horizontalTooltipStyleOf(hoverDetail.placement),
        }, hoverDetail.text) : null
        return h(React.Fragment ?? 'div', null,
          h('button', {
            ref: trigger,
            type: 'button',
            style: scenarioButtonStyle,
            disabled,
            'aria-haspopup': 'listbox',
            'aria-expanded': open,
            'aria-label': label,
            'data-value': selected,
            onKeyDown,
            onMouseEnter: () => {
              if (!open) scheduleHoverDetail(items[initialIndex].label, triggerLabel.current, trigger.current)
            },
            onMouseLeave: clearHoverDetail,
            onClick: () => {
              clearHoverDetail()
              return open ? dismiss() : show(initialIndex)
            },
          },
          h('span', { ref: triggerLabel, style: {
            minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          } }, items[initialIndex].label),
          h('span', { 'aria-hidden': true, style: {
            color: 'var(--dsw-alias-label-tertiary, inherit)', flex: 'none',
          } }, open ? '▴' : '▾')),
          portalToBody(listbox, trigger.current),
          portalToBody(hoverTooltip, trigger.current),
        )
      }

      /**
       * Edit a single-line scenario with soft wrapping while focused.
       * @param {{ value: string, disabled: boolean, placeholder: string,
       *   onChange: (value: string) => unknown, onCommit: () => unknown }} props
       */
      function CustomScenarioInput({ value, disabled, placeholder, onChange, onCommit }) {
        const [focused, setFocused] = React.useState(false)
        const field = React.useRef(null)
        const committing = React.useRef(false)
        const collapsedHeight = customScenarioLineHeight + 'px'
        const expand = (node) => {
          if (!node?.style) return
          node.style.height = '0px'
          const height = node.scrollHeight > 0 ? node.scrollHeight + 2 : 0
          node.style.height = Math.max(customScenarioLineHeight, height) + 'px'
        }
        const collapse = (node) => {
          setFocused(false)
          if (!node?.style) return
          node.style.height = collapsedHeight
          node.scrollTop = 0
          node.scrollLeft = 0
        }
        useLayoutEffect(() => {
          if (focused) expand(field.current)
        }, [focused, value])

        return h('textarea', {
          ref: field,
          rows: 1,
          value,
          disabled,
          placeholder,
          'aria-label': placeholder,
          'data-custom-scenario': 'true',
          'data-expanded': focused ? 'true' : 'false',
          style: {
            ...customScenarioStyle,
            height: collapsedHeight,
            ...(focused ? {
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              wordBreak: 'break-word',
              overflowX: 'hidden',
              overflowY: 'hidden',
            } : {
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }),
          },
          onFocus: () => setFocused(true),
          onChange: (event) => {
            const text = event.target.value
            const singleLine = text.replace(/[\r\n\u2028\u2029]+/g, ' ')
            if (focused && text === singleLine) expand(event.currentTarget ?? field.current)
            return onChange(singleLine)
          },
          onBlur: (event) => {
            collapse(event?.currentTarget ?? field.current)
            if (!committing.current) return onCommit()
            return undefined
          },
          onKeyDown: (event) => {
            const node = event.currentTarget ?? field.current
            if (event.key === 'Escape' && focused) {
              event.preventDefault()
              event.stopPropagation()
              node?.blur?.()
            } else if (event.key === 'Enter' && !event.nativeEvent?.isComposing) {
              event.preventDefault()
              committing.current = true
              try {
                const result = onCommit()
                collapse(node)
                node?.blur?.()
                return result
              } finally {
                committing.current = false
              }
            }
            return undefined
          },
        })
      }
      // === [client-part: 06-styles-and-selects.js] ===
      const circledPlusStyle = {
        display: 'inline-grid',
        boxSizing: 'border-box',
        placeItems: 'center',
        flex: '0 0 auto',
        width: '16px',
        height: '16px',
        border: '1px solid currentColor',
        borderRadius: '50%',
        lineHeight: 1,
      }
      const MOTION_STYLE_ID = 'dsh-orchestrator-client-motion'
      const MOTION_CSS = [
        '@keyframes dsh-orch-overlay-in { from { opacity: 0; } to { opacity: 1; } }',
        '@keyframes dsh-orch-hint-in { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: translateY(0); } }',
        '@keyframes dsh-orch-modal-in { from { opacity: 0; transform: scale(0.97); } to { opacity: 1; transform: scale(1); } }',
        '.dsh-orch-overlay { animation: dsh-orch-overlay-in 160ms cubic-bezier(0.2, 0, 0, 1) both; }',
        '.dsh-orch-modal { animation: dsh-orch-modal-in 180ms cubic-bezier(0.2, 0, 0, 1) both; }',
        '.dsh-orch-summary-bar { transition: opacity 150ms cubic-bezier(0.2, 0, 0, 1), transform 120ms cubic-bezier(0.2, 0, 0, 1); }',
        '.dsh-orch-hint-bubble { animation: dsh-orch-hint-in 140ms cubic-bezier(0.2, 0, 0, 1) both; }',
        '.dsh-orch-hint-trigger { transition: opacity 120ms cubic-bezier(0.2, 0, 0, 1), transform 120ms cubic-bezier(0.2, 0, 0, 1); }',
        '.dsh-orch-hint-trigger:hover, .dsh-orch-hint-trigger:focus-visible { opacity: 1; transform: scale(1.08); }',
        '.dsh-orch-summary-bar:hover { border-color: var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent)); }',
        '.dsh-orch-summary-bar:hover .dsh-orch-summary-arrow { transform: translateX(2px); }',
        '.dsh-orch-summary-bar:active { transform: scale(0.985); }',
        '.dsh-orch-copy-row:hover, .dsh-orch-copy-row:focus-within { background: var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 8%, transparent)); }',
        '@container (max-width: 430px) {',
        '  .dsh-orch-scenario-library { left: 0 !important; }',
        '  .dsh-orch-custom-header { grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr) !important; }',
        '  .dsh-orch-custom-header > :first-child, .dsh-orch-custom-header > [data-field="scenario-type"] { grid-column: 1 / -1; }',
        '  .dsh-orch-custom-header > button { white-space: normal !important; height: auto !important; min-height: 28px; overflow-wrap: anywhere; }',
        '}',
        '.dsh-orch-summary-arrow { display: inline-block; transition: transform 140ms cubic-bezier(0.2, 0, 0, 1); }',
        '.dsh-orch-list-row, .dsh-orch-segment-btn, .dsh-orch-preset-chip { transition: opacity 140ms cubic-bezier(0.2, 0, 0, 1), transform 120ms cubic-bezier(0.2, 0, 0, 1); }',
        '.dsh-orch-list-row:active, .dsh-orch-segment-btn:active, .dsh-orch-preset-chip:active { transform: scale(0.985); }',
        '@media (max-width: 640px) {',
        '  .dsh-orch-routing-body { grid-template-columns: minmax(0, 1fr) !important; grid-template-rows: minmax(140px, 36%) minmax(0, 1fr); overflow-y: auto !important; }',
        '}',
        '@media (prefers-reduced-motion: reduce) {',
        '  .dsh-orch-overlay, .dsh-orch-modal, .dsh-orch-hint-bubble { animation: none !important; }',
        // The knob is positioned by its own transform, so reduced motion only stops the easing
        // between the two ends and an ON switch keeps sitting at the right end of its track.
        '  [data-switch] > span { transition: none !important; }',
        '  .dsh-orch-summary-bar, .dsh-orch-summary-arrow, .dsh-orch-list-row, .dsh-orch-segment-btn, .dsh-orch-preset-chip, .dsh-orch-hint-trigger { transition: none !important; transform: none !important; }',
        '}',
      ].join('\n')

      /**
       * Keep one current stylesheet per document. A no-op outside a browser host, so the same
       * components still render in a unit-test runtime that has no document head.
       * @param {string} id Element id of the style tag.
       * @param {string} css Stylesheet text.
       * @returns {void}
       */
      function injectStyleSheet(id, css, node) {
        const doc = docOf(node)
        if (!doc || !doc.head || typeof doc.createElement !== 'function') return
        const existing = doc.getElementById?.(id)
        if (existing) {
          if (existing.textContent !== css) existing.textContent = css
          return
        }
        const style = doc.createElement('style')
        style.id = id
        style.textContent = css
        doc.head.appendChild?.(style)
      }

      /**
       * Inject GPU-only CSS transitions and reduced-motion rules once in a browser host.
       * @returns {void}
       */
      function ensureMotionStyles(node) {
        injectStyleSheet(MOTION_STYLE_ID, MOTION_CSS, node)
      }

      // The plugin page needs breakpoints, which an inline style cannot express. Layout and the
      // (GPU-only) card fade live in this one injected sheet; every colour stays on the host's
      // `--dsw-alias-*` tokens in the inline styles beside it.
      const PLUGIN_PAGE_STYLE_ID = 'dsh-orchestrator-plugin-page'
      const PLUGIN_PAGE_CSS = [
        '.dsh-orch-page { box-sizing: border-box; width: 100%; max-width: 960px; margin: 0 auto; padding: 4px 0 16px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }',
        '.dsh-orch-page-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px 16px; align-items: start; }',
        '.dsh-orch-page-switches { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px 16px; align-items: start; }',
        // `min(220px, 100%)` keeps a narrow container from being forced wider than itself.
        '.dsh-orch-page-tools { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(220px, 100%), 1fr)); gap: 2px 10px; align-content: start; }',
        // The card carries live controls (selects, inputs, checkboxes) and anchors the row's
        // fixed dropdown, so it never moves: a hover/active transform would shake the whole card
        // on every click and shift that anchor. Only the opacity fade stays.
        '.dsh-orch-page-card { transition: opacity 160ms cubic-bezier(0.2, 0, 0, 1); }',
        '.dsh-orch-page-save { transition: opacity 140ms cubic-bezier(0.2, 0, 0, 1), transform 140ms cubic-bezier(0.2, 0, 0, 1); }',
        '@media (max-width: 720px) {',
        '  .dsh-orch-page { gap: 10px; }',
        '  .dsh-orch-page-grid, .dsh-orch-page-switches { grid-template-columns: minmax(0, 1fr); }',
        '}',
        '@media (prefers-reduced-motion: reduce) {',
        '  .dsh-orch-page-card { transition: none !important; transform: none !important; }',
        '  .dsh-orch-page-save { transition: none !important; transform: none !important; }',
        '}',
      ].join('\n')

      /**
       * Inject the plugin page stylesheet (and the shared motion sheet) once in a browser host.
       * @returns {void}
       */
      function ensurePluginPageStyles(node) {
        ensureMotionStyles(node)
        injectStyleSheet(PLUGIN_PAGE_STYLE_ID, PLUGIN_PAGE_CSS, node)
      }

      const subtleHairline = '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 8%, transparent))'
      const mintAccent = switchAccent
      const microLabelStyle = {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '6px',
        fontSize: '11px',
        lineHeight: 1.2,
        color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
        fontWeight: 500,
        whiteSpace: 'nowrap',
      }
      const ptcBadgeStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        height: '16px',
        padding: '0 5px',
        borderRadius: '999px',
        border: '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 42%, transparent)',
        background: 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 14%, transparent)',
        color: 'var(--dsw-alias-label-primary, inherit)',
        fontSize: '10px',
        fontWeight: 600,
        letterSpacing: '0.03em',
        lineHeight: 1,
        flex: 'none',
      }
      const scopeBadgeStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        height: '20px',
        padding: '0 8px',
        borderRadius: '999px',
        border: subtleHairline,
        background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 4%, transparent))',
        color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
        fontSize: '11px',
        fontWeight: 500,
        lineHeight: 1,
      }
      const forkNoticeStyle = {
        fontSize: '11px',
        lineHeight: 1.35,
        color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
        background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 4%, transparent))',
        border: subtleHairline,
        borderRadius: '6px',
        padding: '4px 8px',
      }

      function PtcBadge() {
        return h('span', { 'data-badge': 'ptc', style: ptcBadgeStyle }, 'PTC')
      }

      /**
       * Format one host preset entry as a readable option label.
       * @param {{ id: string, name?: string, description?: string, broken?: string }} preset
       * @param {(key: string) => string} t
       * @returns {string}
       */
      function formatAgentPresetOptionLabel(preset, t) {
        const base = preset.name || preset.id
        const withPtc = isPtcPreset(preset) && !/ptc/i.test(base) ? `${base} (PTC)` : base
        return preset.broken ? `${withPtc} (${t('route.presetBroken')})` : withPtc
      }

      /**
       * Resolve display metadata for a stored agentPreset id against the live roster.
       * @param {string} id
       * @param {{ id: string, name?: string, description?: string, broken?: string }[]} presets
       * @returns {{ label: string, ptc: boolean }}
       */
      function resolveAgentPresetDisplay(id, presets = []) {
        const found = presets.find((item) => item.id === id)
        if (found) return { label: found.name || found.id, ptc: isPtcPreset(found) }
        return { label: id, ptc: isPtcPreset(id) }
      }

      /**
       * A themed dropdown that replaces a native <select>: the host cannot theme a native
       * popup or its options, so every select here renders its own listbox.
       *
       * The list is portalled to the body (the popovers and modals that host these rows clip
       * their children), painted above the secondary modals, and flipped upward when the row
       * sits near the bottom of the window. Both the trigger and the list carry
       * `data-custom-select`, so a press or an Escape inside them never counts as an outside
       * press for the surface that owns the row.
       *
       * @param {{ value: string | number, options: { value: string, label: string, disabled?: boolean }[],
       *   disabled?: boolean, ariaLabel: string, dataField?: string, width?: string,
       *   opacity?: number, onChange: (value: string) => unknown }} props
       */
      function CustomSelect({
        value, options = [], disabled = false, ariaLabel, dataField, width, opacity, onChange,
      }) {
        const [open, setOpen] = React.useState(false)
        const [active, setActive] = React.useState(-1)
        const [placement, setPlacement] = React.useState(null)
        const trigger = React.useRef(null)
        const list = React.useRef(null)
        const optionNodes = React.useRef([])
        const current = String(value ?? '')
        const selectedIndex = options.findIndex((item) => item.value === current)
        const selected = selectedIndex >= 0 ? options[selectedIndex] : null
        const enabled = options.flatMap((item, index) => (item.disabled ? [] : [index]))
        const initialIndex = selectedIndex >= 0 && !options[selectedIndex].disabled
          ? selectedIndex
          : (enabled[0] ?? -1)
        // A stored value the options no longer list (an old retry limit, a retired effort)
        // stays readable on the trigger and can be replaced, instead of blanking the row.
        const triggerLabel = selected
          ? selected.label
          : current !== '' ? current : (options[0]?.label ?? '')

        const dismiss = (restoreFocus = false) => {
          setOpen(false)
          setActive(-1)
          if (restoreFocus) trigger.current?.focus?.({ preventScroll: true })
        }
        const show = (index = initialIndex) => {
          setActive(index)
          setOpen(true)
        }
        const choose = (index) => {
          const item = options[index]
          if (!item || item.disabled) return undefined
          dismiss(true)
          if (item.value === current) return undefined
          return onChange(item.value)
        }
        const step = (direction) => {
          if (enabled.length === 0) return undefined
          const at = enabled.indexOf(active)
          const next = at === -1
            ? (direction > 0 ? enabled[0] : enabled[enabled.length - 1])
            : enabled[(at + direction + enabled.length) % enabled.length]
          setActive(next)
          const node = optionNodes.current[next]
          const box = list.current
          node?.focus?.({ preventScroll: true })
          if (!node || !box) return undefined
          const top = node.offsetTop
          const bottom = top + node.offsetHeight
          if (top < box.scrollTop) box.scrollTop = top
          else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight
          return undefined
        }
        const onKeyDown = (event) => {
          const { key } = event
          if (key === 'Escape') {
            if (!open) return undefined
            event.preventDefault()
            event.stopPropagation()
            dismiss(true)
            return undefined
          }
          if (key === 'ArrowDown' || key === 'ArrowUp') {
            event.preventDefault()
            event.stopPropagation()
            if (!open) show(key === 'ArrowDown' ? initialIndex : (enabled[enabled.length - 1] ?? initialIndex))
            else step(key === 'ArrowDown' ? 1 : -1)
            return undefined
          }
          if (key === 'Enter' || key === ' ') {
            if (!open) {
              event.preventDefault()
              show()
              return undefined
            }
            if (key === 'Enter' && active >= 0) {
              event.preventDefault()
              event.stopPropagation()
              choose(active)
            }
            return undefined
          }
          return undefined
        }

        useLayoutEffect(() => {
          if (!open) return undefined
          const win = winOf(trigger.current)
          if (!win) return undefined
          optionNodes.current[active >= 0 ? active : initialIndex]?.focus?.({ preventScroll: true })
          const measure = () => {
            const rect = trigger.current?.getBoundingClientRect?.()
            setPlacement(popupPlacement(rect, win.innerHeight, { minimum: 0 }))
          }
          measure()
          win.addEventListener?.('resize', measure)
          win.addEventListener?.('scroll', measure, true)
          return () => {
            win.removeEventListener?.('resize', measure)
            win.removeEventListener?.('scroll', measure, true)
          }
        }, [open])
        React.useEffect(() => {
          const doc = docOf(trigger.current)
          if (!open || !doc) return undefined
          const outside = (event) => {
            if (contains(trigger, event.target) || contains(list, event.target)) return
            // A hint bubble is portalled to the body, so pressing inside it is not "outside".
            if (event.target?.closest?.(HINT_TOOLTIP_SELECTOR)) return
            dismiss()
          }
          doc?.addEventListener?.('pointerdown', outside, true)
          return () => doc?.removeEventListener?.('pointerdown', outside, true)
        }, [open])
        React.useEffect(() => {
          if (disabled && open) dismiss()
        }, [disabled])

        const listbox = open ? h('div', {
          ref: list,
          role: 'listbox',
          'aria-label': ariaLabel,
          'data-custom-select': 'listbox',
          'data-side': placement?.side,
          style: customSelectListStyleOf(placement),
          onKeyDown,
          onBlur: (event) => {
            if (!contains(list, event.relatedTarget) && !contains(trigger, event.relatedTarget)) dismiss()
          },
        }, options.map((item, index) => h('button', {
          key: item.value,
          ref: (node) => { optionNodes.current[index] = node },
          type: 'button',
          role: 'option',
          tabIndex: -1,
          'data-value': item.value,
          'aria-selected': item.value === current,
          disabled: Boolean(item.disabled),
          style: optionStyle(active === index, item.value === current),
          onMouseEnter: () => { if (!item.disabled) setActive(index) },
          onClick: () => choose(index),
        }, item.label))) : null
        return h(React.Fragment ?? 'div', null,
          h('button', {
            ref: trigger,
            type: 'button',
            style: {
              ...modelButtonStyle,
              width: width ?? '100%',
              height: '28px',
              opacity: opacity ?? 1,
              cursor: disabled ? 'default' : 'pointer',
            },
            disabled,
            'aria-haspopup': 'listbox',
            'aria-expanded': open,
            'aria-label': ariaLabel,
            'data-custom-select': 'trigger',
            'data-field': dataField,
            'data-value': current,
            onKeyDown,
            onClick: () => (open ? dismiss() : show()),
          },
            h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, triggerLabel),
            h('span', { 'aria-hidden': true, style: { color: 'var(--dsw-alias-label-tertiary, inherit)', flex: 'none' } }, open ? '▴' : '▾')),
          portalToBody(listbox, trigger.current),
        )
      }

      /**
       * Theme-aware dropdown for default subagent or per-scenario agentPreset overrides.
       * @param {{ value: string, presets: object[], disabled: boolean, ariaLabel: string,
       *   dataField: string, includeFollowDefault?: boolean, onChange: (value: string) => unknown,
       *   t: (key: string) => string }} props
       */
      function AgentPresetSelect({
        value, presets = [], disabled, ariaLabel, dataField, includeFollowDefault = false, onChange, t,
      }) {
        const normalized = typeof value === 'string' ? value.trim() : ''
        const known = normalized === '' ||
          (includeFollowDefault && normalized === INHERIT_AGENT_PRESET_SENTINEL) ||
          presets.some((item) => item.id === normalized)
        const options = [
          ...(includeFollowDefault
            ? [
                { value: '', label: t('scenarioRouting.presetFollowDefault') },
                { value: INHERIT_AGENT_PRESET_SENTINEL, label: t('scenarioRouting.presetForceInherit') },
              ]
            : [{ value: '', label: t('route.presetInherit') }]),
          // A saved id the live roster no longer lists stays visible and replaceable.
          ...(!known && normalized !== ''
            ? [{ value: normalized,
                label: isPtcPreset(normalized) && !/ptc/i.test(normalized) ? `${normalized} (PTC)` : normalized }]
            : []),
          ...presets.map((preset) => ({
            value: preset.id,
            label: formatAgentPresetOptionLabel(preset, t),
            disabled: Boolean(preset.broken),
          })),
        ]
        return h(CustomSelect, { value: normalized, options, disabled, ariaLabel, dataField, onChange })
      }
      // === [client-part: 07-scenario-routing.js] ===

      function interpolateCount(template, count) {
        return typeof template === 'string' ? template.replace('{count}', String(count)) : String(count)
      }

      const summaryBarStyle = (enabled) => ({
        width: '100%',
        // A long model list must never widen the bar past the left column: the zero minimum
        // plus hidden overflow keep the bar inside the 500px column and let the text ellipsise.
        maxWidth: '100%',
        minWidth: 0,
        overflow: 'hidden',
        minHeight: '36px',
        boxSizing: 'border-box',
        padding: '7px 10px',
        borderRadius: '8px',
        border: subtleHairline,
        background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 3%, transparent))',
        boxShadow: 'inset 0 1px 0 color-mix(in srgb, currentColor 6%, transparent)',
        color: 'var(--dsw-alias-label-primary, inherit)',
        font: 'inherit',
        fontSize: '12px',
        lineHeight: 1.35,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        textAlign: 'left',
        cursor: 'pointer',
        opacity: enabled ? 1 : 0.62,
      })

      const summaryActionStyle = {
        flex: 'none', display: 'inline-flex', alignItems: 'center', gap: '3px',
        color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
        fontWeight: 500,
      }
      const summaryClipStyle = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
      // Equal outer tracks keep effort centered even when a model has no badge.
      const summaryRowStyle = {
        display: 'grid', gridTemplateColumns: 'min(10em, 34%) minmax(0, 1fr) min(10em, 34%)',
        gap: '6px', minWidth: 0, alignItems: 'center',
      }

      /**
       * Render the compact left-column Scenario Routing block (switch + embedded summary bar).
       * @param {{routing: object, groups: object[], agentPresets?: object[], defaultAgentPreset?: string,
       *   sessionEnabled: boolean, manageTrigger?: object, modalOpen?: boolean,
       *   onManage?: () => void, t: (key: string) => string}} props
       */
      function ScenarioRoutingSection({
        routing, groups = [], agentPresets = [], defaultAgentPreset = '',
        sessionEnabled, manageTrigger, modalOpen = false, onManage, t,
      }) {
        const { rows, problem, presets = workspacePresets(t) } = routing
        const validRows = rows.filter(row => row.enabled !== false && workspaceEntry(row))
        const enabled = validRows.length > 0
        const summaryRows = validRows.map((row) => {
          const found = findModel(groups, row.route)
          const name = found?.name ?? row.route.model
          const preset = row.agentPreset === INHERIT_AGENT_PRESET_SENTINEL
            ? ''
            : (row.agentPreset || defaultAgentPreset)
          const ptc = isIndependentAgentPreset(preset) && resolveAgentPresetDisplay(preset, agentPresets).ptc
          const effort = found?.reasoning?.efforts?.find(item => item.id === row.route.effort)?.name ||
            row.route.effort || t('route.effortDefault')
          const label = scenarioTag(row, presets, t) || row.scenario
          return h('span', {
            key: row.id, 'data-row': 'scenario-summary', title: `${name}${ptc ? ' (PTC)' : ''} · ${effort} · ${label}`,
            style: summaryRowStyle,
          },
          h('span', { style: { display: 'flex', alignItems: 'center', minWidth: 0, gap: '6px', overflow: 'hidden' } },
            h('span', { 'data-summary-text': 'true', style: { ...summaryClipStyle, fontWeight: 600 } }, name),
            ptc ? h(PtcBadge) : null),
          h('span', { style: { ...summaryClipStyle, textAlign: 'center' } }, effort),
          h('span', { style: { ...summaryClipStyle, textAlign: 'right', color: summaryActionStyle.color } }, label))
        })
        const emptySummary = t('scenarioRouting.summaryEmptyOff')
        return h(
          'section',
          {
            'data-section': 'scenario-model-routing',
            style: {
              display: 'grid',
              // Keep long model names inside the available column.
              gridTemplateColumns: 'minmax(0, 1fr)',
              gap: '8px',
              minWidth: 0,
              width: '100%',
              boxSizing: 'border-box',
            },
          },
          h('strong', null, t('scenarioRouting.title')),
          !modalOpen && problem ? h('div', { role: 'alert', style: alertStyle }, problem) : null,
          h(
            'button',
            {
              ref: manageTrigger,
              type: 'button',
              className: 'dsh-orch-summary-bar',
              'data-action': 'scenario-routing-manage',
              'data-enabled': enabled ? 'true' : 'false',
              'aria-haspopup': 'dialog',
              'aria-expanded': modalOpen,
              style: summaryBarStyle(enabled),
              onClick: onManage,
            },
            h(
              'span',
              {
                style: {
                  display: 'grid',
                  gridTemplateColumns: 'minmax(0, 1fr)',
                  gap: '5px',
                  minWidth: 0,
                  // A definite zero basis, not `auto`: `auto` would let the text's max-content
                  // width win the free-space pass and push the trailing "管理 ›" out of the bar.
                  flex: '1 1 0px',
                  overflow: 'hidden',
                },
              },
              summaryRows.length ? summaryRows : h('span', { style: summaryClipStyle }, emptySummary),
            ),
            h(
              'span',
              { style: summaryActionStyle },
              t(enabled ? 'scenarioRouting.manage' : 'scenarioRouting.edit'),
              h('span', { className: 'dsh-orch-summary-arrow', 'aria-hidden': true }, '›'),
            ),
          ),
        )
      }

      const scenarioModalPanelStyle = {
        ...popoverSurface,
        width: 'min(820px, calc(100vw - 32px))',
        maxHeight: 'min(80vh, calc(100vh - var(--dsh-frame-overlay-top, 0px) - 32px))',
        minHeight: 'min(420px, 70vh)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        boxSizing: 'border-box',
        border: subtleHairline,
        boxShadow: '0 18px 48px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 42%, transparent), inset 0 1px 0 color-mix(in srgb, currentColor 6%, transparent)',
      }
      const scenarioModalHeaderStyle = {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        padding: '12px 16px',
        borderBottom: subtleHairline,
        flex: 'none',
      }
      const scenarioModalBodyStyle = {
        display: 'grid',
        // A narrower list pane: the editor needs the width more than the scenario names do,
        // which stay readable because the rows truncate on one line.
        gridTemplateColumns: 'minmax(196px, 28%) minmax(0, 1fr)',
        flex: '1 1 auto',
        minHeight: 0,
        overflow: 'hidden',
      }
      const scenarioModalListPaneStyle = {
        display: 'flex',
        flexDirection: 'column',
        minWidth: 0,
        minHeight: 0,
        borderRight: subtleHairline,
        background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 2%, transparent))',
      }
      const scenarioModalEditorPaneStyle = {
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        padding: '14px 16px',
        minWidth: 0,
        minHeight: 0,
        overflowY: 'auto',
        overflowX: 'hidden',
        overscrollBehavior: 'contain',
      }
      const scenarioModalFooterStyle = {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        padding: '10px 16px',
        borderTop: subtleHairline,
        flex: 'none',
      }
      const libraryColumn = 'min(30%, 140px)'
      const tagColumn = 'min(22%, 104px)'
      const headerGap = '8px'
      const scenarioFieldStyle = {
        display: 'grid', gap: '6px', minWidth: 0, gridTemplateColumns: 'minmax(0, 1fr)',
      }
      const segmentedGroupStyle = {
        display: 'inline-grid',
        gridTemplateColumns: '1fr 1fr',
        padding: '2px',
        gap: '2px',
        borderRadius: '8px',
        border: subtleHairline,
        background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 4%, transparent))',
        width: '100%',
        maxWidth: '280px',
        boxSizing: 'border-box',
      }
      const segmentedButtonStyle = (active, disabled) => ({
        height: '26px',
        padding: '0 10px',
        borderRadius: '6px',
        border: active ? '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 42%, transparent)' : '1px solid transparent',
        background: active ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 16%, transparent)' : 'transparent',
        color: active ? 'var(--dsw-alias-label-primary, inherit)' : 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
        font: 'inherit',
        fontSize: '12px',
        fontWeight: active ? 600 : 500,
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.55 : 1,
      })
      const presetChipStyle = (selected, disabled) => ({
        padding: '7px 10px',
        borderRadius: '8px',
        border: selected ? '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 52%, transparent)' : subtleHairline,
        background: selected
          ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 14%, transparent)'
          : 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 3%, transparent))',
        color: 'var(--dsw-alias-label-primary, inherit)',
        font: 'inherit',
        fontSize: '12px',
        fontWeight: selected ? 600 : 400,
        lineHeight: 1.3,
        textAlign: 'left',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.55 : 1,
        boxSizing: 'border-box',
      })
      const modalTextareaStyle = {
        width: '100%',
        minHeight: '84px',
        maxHeight: '180px',
        boxSizing: 'border-box',
        display: 'block',
        borderRadius: '8px',
        border: subtleHairline,
        background: 'var(--dsw-alias-bg-layer-1, color-mix(in srgb, currentColor 3%, transparent))',
        color: 'var(--dsw-alias-label-primary, inherit)',
        font: 'inherit',
        fontSize: '12px',
        lineHeight: 1.5,
        padding: '8px 10px',
        resize: 'vertical',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
      }

      const scenarioChainStyle = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '8px', minWidth: 0 }
      const scenarioCardStyle = { ...scenarioChainStyle, border: subtleHairline, borderRadius: '10px', padding: '12px', gap: '10px' }

      /** One scenario navigation row; the default-fallback row is navigation only because its switch lives in card 02.
       * @param {{ id: string|number, title: string, checked: boolean, selected: boolean, disabled: boolean,
       *   onSelect: (id: string|number) => void, onToggle: (enabled: boolean) => unknown }} options
       */
      function renderScenarioNavigationItem({ id, title, checked, selected, disabled, onSelect, onToggle }) {
        const primary = id === 'default'
        return h('div', { key: id, style: { display: 'flex', alignItems: 'center', gap: '6px',
          paddingRight: '10px', minWidth: 0, borderLeft: `3px solid ${selected ? mintAccent : 'transparent'}`,
          background: selected ? `color-mix(in srgb, ${mintAccent} 10%, transparent)` : 'transparent' } },
          h('button', { type: 'button', className: 'dsh-orch-list-row', 'aria-pressed': selected,
            'data-row': primary ? 'default-fallback' : 'scenario-routing-item', 'data-row-id': String(id),
            title, onClick: () => onSelect(id),
            style: { ...summaryClipStyle, minWidth: 0, flex: 1, padding: '12px 8px', textAlign: 'left',
              font: 'inherit', fontWeight: selected || primary ? 600 : 400, color: 'inherit',
              background: 'transparent', border: 0, cursor: 'pointer' } }, title),
          // The default fallback row is navigation only: its switch lives in the 02 card,
          // so a click here selects the row and never toggles the fallback by accident.
          primary ? null : h(EnableSwitch, { label: title, field: 'scenarioEnabled', checked, disabled, onChange: onToggle }))
      }

      /** Saved scenario-library dropdown for the active custom scenario. Storage and focus stay in the modal.
       * @param {{ library: object[]|null, removeKey: string|null, disabled: boolean, libraryDisabled: boolean,
       *   menuRef: object, t: (key: string) => string, onUse: (copy: object) => unknown,
       *   onRemove: (copy: object) => unknown, onRemoveIntent: (key: string|null) => unknown }} options
       */
      function renderScenarioLibraryMenu({ library, removeKey, disabled, libraryDisabled, menuRef, t, onUse, onRemove, onRemoveIntent }) {
        return h('div', {
          ref: menuRef, className: 'dsh-orch-scenario-library',
          'data-list': 'scenario-library', role: 'group', 'aria-label': t('scenarioRouting.library'),
          // Anchor between the type controls and the bottom of the effort/preset row.
          style: { ...dropdownStyle, position: 'absolute', gridRow: '2 / 5', gridColumn: '1',
            left: `calc(100% - ${libraryColumn} - ${headerGap} - ${tagColumn})`, right: 'auto',
            top: '-8px', width: 'min(228px, 100%)', maxHeight: 'calc(100% + 8px)',
            overflowX: 'hidden', overscrollBehavior: 'contain', gridTemplateColumns: 'minmax(0, 1fr)' },
          onKeyDown: event => {
            if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return
            const choices = [...event.currentTarget.querySelectorAll('[data-action="use-scenario-copy"]:enabled')]
            if (!choices.length) return
            event.preventDefault()
            const step = event.key === 'ArrowDown' ? 1 : -1
            choices[(choices.indexOf(event.target) + step + choices.length) % choices.length].focus()
          },
        }, !library?.length ? h('span', { style: hintStyle }, t('scenarioRouting.emptyLibrary')) :
          library.map(copy => {
            const key = JSON.stringify(copy)
            const label = copy.scenarioLabel || t('scenarioRouting.emptyLabel')
            const confirm = removeKey === key
            const removeLabel = t(confirm ? 'scenarioRouting.confirmRemove' : 'scenarioRouting.removeCopy')
            return h('div', { key, className: 'dsh-orch-copy-row', style: { ...headingRowStyle, borderRadius: '6px', padding: '4px 6px' } },
              h('button', {
                type: 'button', 'data-action': 'use-scenario-copy', disabled,
                title: copy.scenario,
                style: { display: 'grid', gap: '2px', flex: 1, minWidth: 0, padding: '4px 0', textAlign: 'left',
                  font: 'inherit', color: 'inherit', border: 0, background: 'transparent',
                  opacity: disabled ? 0.5 : 1, cursor: disabled ? 'not-allowed' : 'pointer' },
                onClick: () => onUse(copy),
              }, h('strong', { style: summaryClipStyle }, label),
              h('span', { style: { ...hintStyle, ...summaryClipStyle } }, copy.scenario)),
              h('button', {
                type: 'button', 'data-action': 'remove-scenario-copy', disabled: libraryDisabled,
                title: removeLabel, 'aria-label': `${removeLabel} · ${label}`,
                style: { ...baseStyle, flex: 'none', padding: '0 6px', fontSize: '11px' },
                onClick: () => confirm ? onRemove(copy) : onRemoveIntent(key),
                onBlur: () => onRemoveIntent(null),
              }, confirm ? removeLabel : '×'))
          }))
      }

      /** First-run scenario list state: hint text plus one quick-add chip per built-in preset.
       * @param {{ presets: object[], disabled: boolean, atLimit: boolean, t: (key: string) => string,
       *   onAdd: (presetId?: string) => unknown }} options
       */
      function renderScenarioEmptyState({ presets, disabled, atLimit, t, onAdd }) {
        return h(
          'div',
          { 'data-empty': 'scenario-routing', style: { padding: '14px 12px', display: 'grid', gap: '10px' } },
          h(
            'div',
            { style: { display: 'grid', gap: '4px' } },
            h('div', { style: { fontWeight: 600 } }, t('scenarioRouting.emptyTitle')),
            h('div', { style: hintStyle }, t('scenarioRouting.emptyHint')),
          ),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
            presets.map((preset) => h('button', {
              key: preset.id,
              type: 'button',
              className: 'dsh-orch-preset-chip',
              'data-action': 'quick-add-preset',
              'data-preset-id': preset.id,
              disabled: disabled || atLimit,
              style: presetChipStyle(false, disabled || atLimit),
              onClick: () => onAdd(preset.id),
            }, '+ ' + preset.label)),
          ),
        )
      }

      /** Segmented fallback choices; selecting the active value again is a no-op.
       * @param {{ field: string, label: string, values: string[], active: string, disabled: boolean,
       *   t: (key: string) => string, onSelect: (value: string) => unknown }} options
       */
      function renderScenarioFallbackChoices({ field, label, values, active, disabled, t, onSelect }) {
        return h('div', {
          role: 'group', 'aria-label': t(label), 'data-field': field,
          style: { ...segmentedGroupStyle, display: 'flex', flexWrap: 'wrap', width: 'auto', height: 'auto' },
        }, values.map(value => h('button', { key: value, type: 'button', 'aria-pressed': value === active,
          'data-value': value, className: 'dsh-orch-segment-btn', disabled,
          style: { ...segmentedButtonStyle(value === active, disabled), flex: '1 1 auto', whiteSpace: 'normal' },
          onClick: () => value === active ? undefined : onSelect(value),
        }, t('fallback.' + value))))
      }

      /** Numbered heading row for a default-fallback step card.
       * @param {{ number: string, title: string, control: unknown, t: (key: string) => string }} options
       */
      function renderScenarioFallbackHeading({ number, title, control, t }) {
        return h('div', { style: { ...headingRowStyle, flexWrap: 'wrap' } },
          h('strong', null, h('span', { style: { ...scopeBadgeStyle, marginRight: '8px', fontVariantNumeric: 'tabular-nums' } }, number), t(title)),
          control)
      }

      /** Editable fallback chain shared by the 02 default card and a custom scenario; every mutation copies and commits.
       * @param {{ routes: object[], commit: (routes: object[]) => unknown, groups: object[], disabled: boolean,
       *   modelsLoading: boolean, scenarioList: object, t: (key: string) => string }} options
       */
      function renderScenarioFallbackChain({ routes, commit, groups, disabled, modelsLoading, scenarioList, t }) {
        const atCapacity = routes.length >= MAX_FALLBACK_ROUTES
        const picker = (route, index) => h(RouteRow, {
          label: route ? `${t('fallback.switch')} ${index + 1}` : t('fallback.add'),
          route: fromSessionRoute(route), groups, listRef: scenarioList, t,
          disabled: disabled || modelsLoading, hideLabel: true, allowUnset: false, unsetLabel: t('fallback.add'),
          onChange: next => {
            const model = toSessionRoute(next)
            if (!model || index >= MAX_FALLBACK_ROUTES) return
            const copy = routes.slice()
            copy[index] = model
            return commit(copy)
          },
        })
        const action = (name, symbol, index, offset) => {
          const target = index + offset
          const label = `${t('fallback.' + name)} · ${routes[index].model}`
          return h('button', { type: 'button', 'aria-label': label, title: label, 'data-action': 'fallback-' + name,
            style: { ...baseStyle, padding: '0 6px', minWidth: '24px' },
            disabled: disabled || target < 0 || target >= routes.length,
            onClick: () => {
              const copy = routes.slice()
              const [item] = copy.splice(index, 1)
              if (offset) copy.splice(target, 0, item)
              return commit(copy)
            },
          }, symbol)
        }
        return h('div', { style: scenarioChainStyle, 'data-list': 'fallback-chain' },
          routes.length ? null : h('span', { style: hintStyle }, t('fallback.empty')),
          routes.map((route, index) => h('div', { key: index, 'data-row': 'fallback-route',
            style: { ...headingRowStyle, alignItems: 'flex-start', borderTop: subtleHairline, paddingTop: '8px', flexWrap: 'wrap' } },
            h('span', { style: { ...hintStyle, lineHeight: '28px' } }, String(index + 1).padStart(2, '0')),
            h('div', { style: { flex: '1 1 144px', minWidth: 0 } }, picker(route, index)),
            h('div', { style: { ...headingRowStyle, marginLeft: 'auto', gap: '3px' } },
              action('up', '↑', index, -1), action('down', '↓', index, 1), action('remove', '×', index, 0)))),
          atCapacity ? h('span', { style: hintStyle }, t('fallback.limit')) : picker(null, routes.length))
      }

      /** Default-fallback editor shown when no single scenario is selected; writes go straight to config fields.
       * @param {{ config: object, disabled: boolean, groups: object[], modelsLoading: boolean, scenarioList: object,
       *   saveField: (field: string, value: unknown) => unknown, t: (key: string) => string }} options
       */
      function renderScenarioFallbackDefaults({ config, disabled, groups, modelsLoading, scenarioList, saveField, t }) {
        const defaults = config.workerFallbackRoutes ?? []
        return h('div', { 'data-section': 'default-fallback', style: scenarioChainStyle },
          h('section', { style: scenarioCardStyle, 'data-step': '01' },
            renderScenarioFallbackHeading({ number: '01', title: 'fallback.retry', t,
              control: h(EnableSwitch, { label: t('fallback.retry'), field: 'autoRetryEnabled',
                checked: config.autoRetryEnabled !== false, disabled, onChange: value => saveField('autoRetryEnabled', value) }) }),
            h('span', { style: hintStyle }, t('fallback.retryNote')),
            h('label', { style: headingRowStyle }, t('fallback.attempts'),
              h(CustomSelect, { value: String(config.autoRetryMaxAttempts ?? 2),
                options: [1, 2, 3].map(n => ({ value: String(n), label: String(n) })),
                disabled: disabled || config.autoRetryEnabled === false, width: '76px',
                ariaLabel: t('fallback.attempts'), dataField: 'autoRetryMaxAttempts',
                onChange: value => saveField('autoRetryMaxAttempts', Number(value)) }))),
          h('div', { style: { ...hintStyle, paddingInline: '14px' } }, '↓  ', t('fallback.next')),
          h('section', { style: scenarioCardStyle, 'data-step': '02' },
            renderScenarioFallbackHeading({ number: '02', title: 'fallback.switch', t,
              control: h(EnableSwitch, { label: t('fallback.switch'),
                field: 'workerFallbackEnabled', checked: config.workerFallbackEnabled, disabled,
                onChange: value => saveField('workerFallbackEnabled', value) }) }),
            renderScenarioFallbackChoices({ field: 'workerFallbackMode', label: 'fallback.mode', values: FALLBACK_MODES,
              active: config.workerFallbackMode, disabled, t, onSelect: mode => saveField('workerFallbackMode', mode) }),
            !config.workerFallbackEnabled ? h('span', { style: hintStyle }, t('fallback.off')) : null,
            renderScenarioFallbackChain({ routes: defaults, commit: routes => saveField('workerFallbackRoutes', routes),
              groups, disabled, modelsLoading, scenarioList, t })))
      }

      /** Per-scenario fallback card: inherit the default chain, edit a custom chain, or explicitly disable fallback.
       * @param {{ row: object, config: object, disabled: boolean, groups: object[], modelsLoading: boolean,
       *   scenarioList: object, t: (key: string) => string, onUpdate: (change: object, persist?: boolean) => unknown }} options
       */
      function renderScenarioFallbackSection({ row, config, disabled, groups, modelsLoading, scenarioList, t, onUpdate }) {
        const routes = row.fallbackRoutes
        const defaults = config.workerFallbackRoutes ?? []
        const mode = row.customDraft || routes?.length ? 'custom' : routes ? 'none' : 'inherit'
        const commit = fallbackRoutes => onUpdate({ fallbackRoutes, customDraft: false })
        const summary = defaults.map(route => [route.model, route.reasoningEffort].filter(Boolean).join(' · ')).join(' → ')
        return h('section', { style: scenarioCardStyle, 'data-section': 'scenario-fallback' },
          h('strong', null, t('fallback.scenario')),
          renderScenarioFallbackChoices({ field: 'fallbackRoutes', label: 'fallback.scenario', values: ['inherit', 'custom', 'none'],
            active: mode, disabled, t,
            onSelect: value => {
              // Until the first model is chosen, keep a custom draft local: [] explicitly disables fallback.
              if (value === 'custom') return onUpdate({ customDraft: true }, false)
              return commit(value === 'none' ? [] : undefined)
            } }),
          mode === 'inherit' ? h('span', { style: { ...hintStyle, overflowWrap: 'anywhere' } },
            config.workerFallbackEnabled ? '' : t('fallback.off') + ' ', summary || t('fallback.empty')) : null,
          mode === 'custom' ? h('span', { style: hintStyle }, t('fallback.note')) : null,
          mode === 'custom' ? renderScenarioFallbackChain({ routes: routes ?? [], commit, groups, disabled, modelsLoading, scenarioList, t }) : null)
      }

      /** Scenario editor header frame: the title row (position, save-copy for custom rows, delete) and the three cells of the
       * first field row (type, library trigger, label). It closes the multi-column header grid; the definition, model,
       * selectors, notices and fallback card stay direct children of the single-column editor section.
       * @param {{ position: number, isCustom: boolean, savedCopy: boolean, libraryDisabled: boolean, scenarioMissing: boolean,
       *   disabled: boolean, t: (key: string) => string, onSaveCopy: () => unknown, onDelete: () => unknown,
       *   children: [typeField: unknown, libraryTrigger: unknown, labelField: unknown] }} options
       */
      function renderScenarioEditorFrame({ position, isCustom, savedCopy, libraryDisabled, scenarioMissing, disabled, t, onSaveCopy, onDelete, children }) {
        return h(
          'div',
          { className: isCustom ? 'dsh-orch-custom-header' : undefined,
            style: { display: 'grid', gap: `12px ${headerGap}`, alignItems: 'center',
              gridTemplateColumns: isCustom
                ? `minmax(0, 1fr) ${libraryColumn} ${tagColumn}`
                : `minmax(0, 1fr) ${tagColumn}` } },
          h('span', { style: { fontWeight: 600, fontSize: '13px' } }, `${t('scenarioRouting.editing')} · #${position}`),
          isCustom ? h('button', {
            type: 'button', 'data-action': 'save-scenario-copy', disabled: libraryDisabled || scenarioMissing || savedCopy,
            style: { ...baseStyle, justifyContent: 'center', minHeight: '24px', height: 'auto',
              padding: '4px 6px', minWidth: 0, whiteSpace: 'normal' },
            onClick: () => onSaveCopy(),
          }, t(savedCopy ? 'scenarioRouting.copySaved' : 'scenarioRouting.saveCopy')) : null,
          h('button', {
            type: 'button',
            'data-action': 'delete-scenario',
            'aria-label': t('scenarioRouting.delete'),
            title: t('scenarioRouting.delete'),
            disabled,
            style: {
              ...baseStyle,
              justifyContent: 'center',
              minWidth: 0,
              height: '24px',
              padding: '0 10px',
              color: disabled ? 'var(--dsw-alias-label-tertiary, inherit)' : errorColor,
              borderColor: disabled ? undefined : 'color-mix(in srgb, currentColor 35%, transparent)',
            },
            onClick: () => onDelete(),
          }, t('scenarioRouting.delete')),
          ...children,
        )
      }

      /** Scenario-type segmented control: built-in preset chips or custom text.
       * @param {{ isCustom: boolean, disabled: boolean, t: (key: string) => string,
       *   onPreset: () => unknown, onCustom: () => unknown }} options
       */
      function renderScenarioTypeField({ isCustom, disabled, t, onPreset, onCustom }) {
        return h(
          'div',
          { 'data-field': 'scenario-type', style: scenarioFieldStyle },
          h('span', { style: microLabelStyle }, t('scenarioRouting.typeLabel')),
          h(
            'div',
            { role: 'group', 'aria-label': t('scenarioRouting.typeLabel'), 'data-control': 'scenario-type-segment', style: segmentedGroupStyle },
            h('button', {
              type: 'button',
              className: 'dsh-orch-segment-btn',
              'data-segment': 'preset',
              'aria-pressed': !isCustom,
              disabled,
              style: segmentedButtonStyle(!isCustom, disabled),
              onClick: () => onPreset(),
            }, t('scenarioRouting.typePreset')),
            h('button', {
              type: 'button',
              className: 'dsh-orch-segment-btn',
              'data-segment': 'custom',
              'aria-pressed': isCustom,
              disabled,
              style: segmentedButtonStyle(isCustom, disabled),
              onClick: () => onCustom(),
            }, t('scenarioRouting.typeCustom')),
          ),
        )
      }

      /** Library dropdown trigger for custom scenarios; the modal keeps ownership of refs and keyboard focus.
       * @param {{ libraryOpen: boolean, libraryDisabled: boolean, triggerRef: object, t: (key: string) => string,
       *   onToggle: () => unknown, onKeyDown: (event: object) => unknown }} options
       */
      function renderScenarioLibraryTrigger({ libraryOpen, libraryDisabled, triggerRef, t, onToggle, onKeyDown }) {
        return h('div', { style: scenarioFieldStyle },
          h('span', { style: microLabelStyle }, t('scenarioRouting.library')),
          h('button', {
            ref: triggerRef, type: 'button', 'data-action': 'toggle-scenario-library',
            'aria-expanded': libraryOpen, disabled: libraryDisabled,
            style: { ...modelButtonStyle, minWidth: 0, height: '32px', fontSize: '12px' },
            onClick: () => onToggle(),
            onKeyDown: event => onKeyDown(event),
          }, h('span', { style: summaryClipStyle }, t('scenarioRouting.apply')),
          h('span', { 'aria-hidden': true, style: { fontSize: '16px', lineHeight: 1,
            transform: libraryOpen ? 'rotate(90deg)' : 'rotate(0deg)' } }, '›')))
      }

      /** Scenario label input: a preset shows its localized tag read-only, a custom row edits its draft label.
       * @param {{ row: object, isCustom: boolean, presets: object[], disabled: boolean, t: (key: string) => string,
       *   onUpdate: (change: object, persist?: boolean) => unknown }} options
       */
      function renderScenarioLabelField({ row, isCustom, presets, disabled, t, onUpdate }) {
        return h('label', { style: scenarioFieldStyle },
          h('span', { style: microLabelStyle }, t('scenarioRouting.label')),
          h('input', {
            type: 'text', size: 1, key: `label:${row.id}`, 'data-field': 'scenario-label',
            'aria-label': t('scenarioRouting.label'), disabled, readOnly: !isCustom,
            value: isCustom ? row.scenarioLabel ?? '' : scenarioTag(row, presets, t),
            style: { ...selectStyle, height: '32px', minWidth: 0 },
            onChange: isCustom ? event => onUpdate({ scenarioLabel: event.target.value }, false) : undefined,
            onBlur: isCustom ? () => onUpdate({}) : undefined,
            onKeyDown: event => {
              if (event.key === 'Enter' && !event.nativeEvent?.isComposing) event.currentTarget.blur()
            },
          }))
      }

      /** Scenario definition editor: a newline-normalizing textarea for custom text, or the preset chip grid.
       * @param {{ row: object, isCustom: boolean, matchedPresetId?: string, scenarioMissing: boolean, presets: object[],
       *   disabled: boolean, t: (key: string) => string, onUpdate: (change: object, persist?: boolean) => unknown }} options
       */
      function renderScenarioDefinitionField({ row, isCustom, matchedPresetId, scenarioMissing, presets, disabled, t, onUpdate }) {
        if (isCustom) {
          return h(
            'div',
            { style: { display: 'grid', gap: '8px' } },
            h('span', { style: microLabelStyle }, t('scenarioRouting.customLabel')),
            h('textarea', {
              key: `custom:${row.id}`,
              rows: 4,
              value: row.scenario,
              disabled,
              placeholder: t('scenarioRouting.customPlaceholder'),
              'aria-label': t('scenarioRouting.customPlaceholder'),
              'data-custom-scenario': 'true',
              style: modalTextareaStyle,
              onChange: (event) => {
                const singleLine = event.target.value.replace(/[\r\n\u2028\u2029]+/g, ' ')
                return onUpdate({ scenario: singleLine, custom: true }, false)
              },
              onBlur: () => onUpdate({}),
              onKeyDown: (event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent?.isComposing) {
                  event.preventDefault()
                  return onUpdate({})
                }
                return undefined
              },
            }),
            scenarioMissing
              ? h('div', { 'data-validation': 'scenario', style: { ...alertStyle, fontSize: '11px' } },
                  t('scenarioRouting.customRequired'))
              : null,
          )
        }
        return h(
          'div',
          { style: { display: 'grid', gap: '8px' } },
          h('span', { style: microLabelStyle }, t('scenarioRouting.presetLabel')),
          h(
            'div',
            {
              role: 'group',
              'aria-label': t('scenarioRouting.presetLabel'),
              style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '6px' },
            },
            presets.map((preset) => {
              const chosen = matchedPresetId === preset.id
              return h('button', {
                key: preset.id,
                type: 'button',
                className: 'dsh-orch-preset-chip',
                'data-preset-choice': preset.id,
                'aria-pressed': chosen,
                disabled,
                style: presetChipStyle(chosen, disabled),
                onClick: () => onUpdate({ scenario: preset.label, custom: false }),
              }, preset.label)
            }),
          ),
        )
      }

      /** Scenario model picker with the missing-model validation message.
       * @param {{ row: object, groups: object[], modelsLoading: boolean, modelMissing: boolean, disabled: boolean,
       *   scenarioList: object, t: (key: string) => string, onUpdate: (change: object, persist?: boolean) => unknown }} options
       */
      function renderScenarioModelField({ row, groups, modelsLoading, modelMissing, disabled, scenarioList, t, onUpdate }) {
        return h(
          'div',
          { style: { display: 'grid', gap: '8px' } },
          h('span', { style: microLabelStyle }, t('scenarioRouting.model')),
          h(RouteRow, {
            key: `model:${row.id}`,
            label: t('scenarioRouting.model'),
            hideLabel: true,
            hideEffort: true,
            route: row.route,
            groups,
            disabled: disabled || modelsLoading,
            listRef: scenarioList,
            onChange: (route) => onUpdate({ route }),
            t,
          }),
          modelMissing
            ? h('div', { 'data-validation': 'model', style: { ...alertStyle, fontSize: '11px' } },
                t('scenarioRouting.modelRequired'))
            : null,
        )
      }

      /** Reasoning-effort selector for the active scenario route.
       * @param {{ row: object, efforts: object[], modelsLoading: boolean, disabled: boolean, t: (key: string) => string,
       *   onUpdate: (change: object, persist?: boolean) => unknown }} options
       */
      function renderScenarioEffortField({ row, efforts, modelsLoading, disabled, t, onUpdate }) {
        return h(
          'div',
          { style: { display: 'grid', gap: '6px', minWidth: 0 } },
          h('span', { style: microLabelStyle }, t('route.effortLabel')),
          h(CustomSelect, {
            value: efforts.length === 0 ? '' : row.route.effort,
            options: efforts.length === 0
              ? [{ value: '', label: t('route.effortNone') }]
              : [{ value: '', label: t('route.effortDefault') },
                ...efforts.map((effort) => ({ value: effort.id, label: effort.name ?? effort.id }))],
            disabled: disabled || modelsLoading || efforts.length === 0,
            opacity: efforts.length === 0 ? 0.6 : 1,
            ariaLabel: t('scenarioRouting.model') + ' · ' + t('route.effort'),
            dataField: 'scenario-effort',
            onChange: (value) => onUpdate({ route: { ...row.route, effort: value } }),
          }),
        )
      }

      /** Agent-preset selector for the active scenario with its PTC badge.
       * @param {{ rowPreset: string, rowPresetDisplay: object|null, agentPresets: object[], disabled: boolean,
       *   t: (key: string) => string, onUpdate: (change: object, persist?: boolean) => unknown }} options
       */
      function renderScenarioAgentPresetField({ rowPreset, rowPresetDisplay, agentPresets, disabled, t, onUpdate }) {
        return h(
          'div',
          { style: { display: 'grid', gap: '6px', minWidth: 0 } },
          h(
            'span',
            { style: microLabelStyle },
            h('span', null, t('scenarioRouting.agentPresetLabel')),
            rowPresetDisplay?.ptc ? h(PtcBadge) : null,
          ),
          h(AgentPresetSelect, {
            value: rowPreset,
            presets: agentPresets,
            disabled,
            ariaLabel: t('scenarioRouting.agentPresetLabel'),
            dataField: 'scenario-agent-preset',
            includeFollowDefault: true,
            onChange: (nextPreset) => onUpdate({ agentPreset: nextPreset }),
            t,
          }),
        )
      }

      /** Two-column effort and agent-preset row of the scenario editor.
       * @param {{ row: object, efforts: object[], modelsLoading: boolean, disabled: boolean, rowPreset: string,
       *   rowPresetDisplay: object|null, agentPresets: object[], t: (key: string) => string,
       *   onUpdate: (change: object, persist?: boolean) => unknown }} options
       */
      function renderScenarioSelectors({ row, efforts, modelsLoading, disabled, rowPreset, rowPresetDisplay, agentPresets, t, onUpdate }) {
        return h(
          'div',
          { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '10px', alignItems: 'start' } },
          renderScenarioEffortField({ row, efforts, modelsLoading, disabled, t, onUpdate }),
          renderScenarioAgentPresetField({ rowPreset, rowPresetDisplay, agentPresets, disabled, t, onUpdate }),
        )
      }

      /** Scenario-routing dialog title row: modal title, scope badge and close button; the close ref stays in the modal.
       * @param {{ closeRef: object, sessionEnabled: boolean, t: (key: string) => string, onClose: () => unknown }} options
       */
      function renderScenarioModalHeader({ closeRef, sessionEnabled, t, onClose }) {
        return h(
          'div',
          { style: scenarioModalHeaderStyle },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
            h('strong', { style: { fontSize: '14px', letterSpacing: '-0.01em' } }, t('scenarioRouting.modalTitle')),
            h('span', { 'data-scope-badge': sessionEnabled ? 'session' : 'global', style: scopeBadgeStyle },
              t(sessionEnabled ? 'scenarioRouting.scopeSession' : 'scenarioRouting.scopeGlobal')),
          ),
          h('button', {
            ref: closeRef,
            type: 'button',
            'aria-label': t('scenarioRouting.close'),
            style: { ...baseStyle, height: '26px', padding: '0 10px' },
            onClick: onClose,
          }, '×'),
        )
      }

      /** Scenario-routing dialog footer: problem alert, hint, live save status and the done button.
       * @param {{ saving: boolean, problem?: string, saveError?: string, t: (key: string) => string,
       *   onClose: () => unknown }} options
       */
      function renderScenarioModalFooter({ saving, problem, saveError, t, onClose }) {
        return h(
          'div',
          { style: scenarioModalFooterStyle },
          h(
            'div',
            { style: { display: 'grid', gap: '2px', minWidth: 0, flex: '1 1 auto' } },
            (problem || saveError) ? h('div', { role: 'alert', style: { ...alertStyle, fontSize: '11px' } }, problem || saveError) : null,
            h('span', { style: { ...hintStyle, fontSize: '11px' } }, t('scenarioRouting.footerHint')),
          ),
          h(
            'div',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '10px', flex: 'none' } },
            h('span', {
              'aria-live': 'polite',
              'data-save-status': saving ? 'saving' : 'idle',
              style: { ...hintStyle, fontSize: '11px' },
            }, saving ? t('scenarioRouting.saving') : (!problem && !saveError ? t('scenarioRouting.saved') : '')),
            h('button', {
              type: 'button',
              'data-action': 'scenario-routing-done',
              style: {
                ...baseStyle,
                borderColor: 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 48%, transparent)',
                background: 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 16%, transparent)',
                fontWeight: 600,
                padding: '0 14px',
              },
              onClick: onClose,
            }, t('scenarioRouting.done')),
          ),
        )
      }

      /**
       * Master-detail workbench modal (Plan B) for managing custom scenario routes and per-scenario agentPreset.
       * Owns selection, the local scenario library, focus and close guards; every render-only
       * block is a stateless helper above, so the tree and hook order stay identical to the
       * original single-function version.
       * @param {{ anchor?: object, config?: object, saveField: (field: string, value: unknown) => unknown,
       *   saveError?: string, overlayRef: object, dialogRef: object, onClose: () => void, routing: object,
       *   groups?: object[], modelsLoading?: boolean, scenarioList: object, agentPresets?: object[],
       *   delegateInheritContextEnabled?: boolean, sessionEnabled?: boolean, t: (key: string) => string }} props
       */
      function ScenarioRoutingModal({
        anchor, config = RECOVERY_DEFAULTS, saveField, saveError, overlayRef, dialogRef, onClose, routing, groups = [], modelsLoading = false,
        scenarioList, agentPresets = [],
        delegateInheritContextEnabled = false, sessionEnabled = false, t,
      }) {
        const { rows, presets, problem, saving, add, update, remove } = routing
        const disabled = !routing.editable
        const atLimit = rows.length >= MAX_WORKSPACE_ENTRIES
        const closeButton = React.useRef(null)
        const pendingSelectId = React.useRef(null)
        const [selectedId, setSelectedId] = React.useState(() => rows[0]?.id ?? 'default')
        const [library, setLibrary] = React.useState(() => {
          const storage = detailModeStorage()
          try { return storage ? readScenarioLibrary(storage) : [] } catch { return null }
        })
        const [libraryOpen, setLibraryOpen] = React.useState(false)
        const [libraryError, setLibraryError] = React.useState(library === null)
        const [removeKey, setRemoveKey] = React.useState(null)
        const libraryTrigger = React.useRef(null)
        const libraryMenu = React.useRef(null)
        const closeLibrary = () => {
          setLibraryOpen(false)
          setRemoveKey(null)
        }
        const toggleLibrary = () => {
          if (libraryOpen) return closeLibrary()
          try {
            const storage = detailModeStorage()
            setLibrary(storage ? readScenarioLibrary(storage) : [])
            setLibraryError(false)
          } catch {
            setLibraryError(true)
          }
          setLibraryOpen(true)
        }

        // Blurring an editor starts a route write before the copy button receives its click.
        const libraryDisabled = disabled && !saving
        const changeLibrary = (copy, deleting = false) => {
          if (libraryDisabled) return
          try {
            const storage = detailModeStorage()
            // Re-read before editing, so a second open panel cannot erase newer copies.
            const key = JSON.stringify(copy)
            const next = readScenarioLibrary(storage).filter(item => JSON.stringify(item) !== key)
            if (!deleting) next.unshift(copy)
            storage.setItem(SCENARIO_LIBRARY_KEY, JSON.stringify(next))
            setLibrary(next)
            setLibraryOpen(deleting && next.length > 0)
            setRemoveKey(null)
            setLibraryError(false)
          } catch {
            setLibraryError(true)
          }
        }

        React.useEffect(() => {
          ensureMotionStyles(dialogRef.current ?? anchor)
          closeButton.current?.focus?.({ preventScroll: true })
        }, [])

        const activeIndex = rows.findIndex((row) => row.id === selectedId)
        if (pendingSelectId.current !== null && rows.some((row) => row.id === pendingSelectId.current)) {
          pendingSelectId.current = null
        }
        const effectiveIndex = selectedId === 'default' ? -1 : activeIndex >= 0 ? activeIndex : (rows.length > 0 ? 0 : -1)
        const activeRow = effectiveIndex >= 0 ? rows[effectiveIndex] : null

        React.useEffect(() => {
          const doc = docOf(dialogRef.current ?? anchor)
          if (!libraryOpen || !doc) return
          const outside = event => {
            if (event.target?.closest?.(CUSTOM_SELECT_SELECTOR)) return
            if (!contains(libraryMenu, event.target) && !contains(libraryTrigger, event.target)) closeLibrary()
          }
          const escape = event => {
            if (event.key !== 'Escape') return
            if (event.target?.closest?.(CUSTOM_SELECT_SELECTOR)) return
            event.preventDefault()
            event.stopPropagation()
            closeLibrary()
            libraryTrigger.current?.focus?.({ preventScroll: true })
          }
          doc?.addEventListener?.('pointerdown', outside, true)
          doc?.addEventListener?.('focusin', outside, true)
          doc?.addEventListener?.('keydown', escape, true)
          return () => {
            doc?.removeEventListener?.('pointerdown', outside, true)
            doc?.removeEventListener?.('focusin', outside, true)
            doc?.removeEventListener?.('keydown', escape, true)
          }
        }, [libraryOpen])
        React.useEffect(() => { closeLibrary() }, [activeRow?.id, activeRow?.custom])
        useLayoutEffect(() => {
          if (libraryOpen) libraryMenu.current?.querySelector?.('[data-action="use-scenario-copy"]')?.focus({ preventScroll: true })
        }, [libraryOpen])

        React.useEffect(() => {
          if (selectedId === 'default') return
          if (pendingSelectId.current !== null && pendingSelectId.current === selectedId) return
          if (activeIndex < 0 && rows.length > 0) setSelectedId(rows[0].id)
          else if (rows.length === 0 && selectedId !== null) setSelectedId('default')
        }, [activeIndex, rows.length, selectedId])

        const handleAdd = (presetId) => {
          const createdId = add(presetId)
          if (createdId !== undefined) {
            pendingSelectId.current = createdId
            setSelectedId(createdId)
          }
          return createdId
        }

        const handleRemove = (rowId) => {
          const idx = rows.findIndex((item) => item.id === rowId)
          const neighbor = rows[idx + 1] ?? rows[idx - 1] ?? null
          if (selectedId === rowId) setSelectedId(neighbor ? neighbor.id : 'default')
          return remove(rowId)
        }

        const navigation = (id, title, checked, onToggle) => renderScenarioNavigationItem({
          id, title, checked, disabled, selected: id === selectedId, onToggle,
          onSelect: (nextId) => { closeLibrary(); setSelectedId(nextId) },
        })
        const renderListItem = row => navigation(row.id,
          row.scenarioLabel?.trim() || row.scenario.trim() || t('scenarioRouting.unnamed'),
          row.enabled !== false, enabled => update(row.id, { enabled }))

        const renderLibrary = () => {
          if (!libraryOpen || !activeRow) return null
          return renderScenarioLibraryMenu({
            library, removeKey, disabled, libraryDisabled, menuRef: libraryMenu, t,
            onUse: (copy) => {
              closeLibrary()
              libraryTrigger.current?.focus?.({ preventScroll: true })
              return update(activeRow.id, { ...copy, custom: true }, Boolean(toSessionRoute(activeRow.route)))
            },
            onRemove: (copy) => changeLibrary(copy, true),
            onRemoveIntent: setRemoveKey,
          })
        }

        const renderEditor = () => {
          if (!activeRow) {
            return renderScenarioFallbackDefaults({ config, disabled, groups, modelsLoading, scenarioList, saveField, t })
          }
          const row = activeRow
          const onUpdate = (change, persist) => update(row.id, change, persist)
          const matchedPresetId = row.custom ? undefined : workspacePresetId(row.scenario, presets)
          const isCustom = row.custom || matchedPresetId === undefined
          const selectedModel = findModel(groups, row.route)
          const efforts = selectedModel?.reasoning?.efforts ?? []
          const scenarioMissing = cleanWorkspaceScenario(row.scenario) === ''
          const copy = isCustom ? scenarioCopy(row) : null
          const copyKey = JSON.stringify(copy)
          const savedCopy = Boolean(copy && library?.some(item => JSON.stringify(item) === copyKey))
          const modelMissing = !toSessionRoute(row.route)
          const rowPreset = row.agentPreset ?? ''
          const showForkConflict = delegateInheritContextEnabled && isIndependentAgentPreset(rowPreset)
          const rowPresetDisplay = isIndependentAgentPreset(rowPreset)
            ? resolveAgentPresetDisplay(rowPreset, agentPresets)
            : null

          const switchToPreset = () => {
            if (disabled || !isCustom) return
            const used = new Set(rows.filter((r) => r.id !== row.id).map((r) => workspacePresetId(r.scenario, presets)))
            const nextPreset = presets.find((item) => !used.has(item.id)) ?? presets[0]
            if (nextPreset) return update(row.id, { scenario: nextPreset.label, scenarioLabel: '', custom: false })
            return undefined
          }
          const switchToCustom = () => {
            if (disabled || isCustom) return
            return update(row.id, { scenario: '', custom: true })
          }
          const libraryKeyDown = event => {
            if (event.key !== 'ArrowDown') return
            event.preventDefault()
            if (!libraryOpen) toggleLibrary()
            else libraryMenu.current?.querySelector?.('[data-action="use-scenario-copy"]')?.focus()
          }

          return h(
            'div',
            { 'data-section': 'scenario-editor', style: { display: 'grid', gap: '12px', alignContent: 'start',
              position: 'relative', containerType: 'inline-size', gridTemplateColumns: 'minmax(0, 1fr)',
              gridTemplateRows: 'repeat(4, auto)' } },
            renderScenarioEditorFrame({
              position: effectiveIndex + 1, isCustom, savedCopy, libraryDisabled, scenarioMissing, disabled, t,
              onSaveCopy: () => changeLibrary(copy),
              onDelete: () => handleRemove(row.id),
              children: [
                renderScenarioTypeField({ isCustom, disabled, t, onPreset: switchToPreset, onCustom: switchToCustom }),
                isCustom ? renderScenarioLibraryTrigger({
                  libraryOpen, libraryDisabled, triggerRef: libraryTrigger, t, onToggle: toggleLibrary, onKeyDown: libraryKeyDown,
                }) : null,
                renderScenarioLabelField({ row, isCustom, presets, disabled, t, onUpdate }),
              ],
            }),
            isCustom ? renderLibrary() : null,
            renderScenarioDefinitionField({ row, isCustom, matchedPresetId, scenarioMissing, presets, disabled, t, onUpdate }),
            renderScenarioModelField({ row, groups, modelsLoading, modelMissing, disabled, scenarioList, t, onUpdate }),
            renderScenarioSelectors({ row, efforts, modelsLoading, disabled, rowPreset, rowPresetDisplay, agentPresets, t, onUpdate }),
            showForkConflict ? h('div', { 'data-notice': 'scenario-preset-fork', style: forkNoticeStyle },
              t('scenarioRouting.presetForkNotice')) : null,
            isCustom && libraryError ? h('span', { role: 'alert', style: alertStyle }, t('scenarioRouting.libraryError')) : null,
            renderScenarioFallbackSection({ row, config, disabled, groups, modelsLoading, scenarioList, t, onUpdate }),
          )
        }

        return portalToBody(h(
          'div',
          {
            ref: overlayRef,
            className: 'dsh-orch-overlay',
            'data-overlay': 'scenario-routing',
            style: moreOverlayStyle,
            onClick: (event) => { if (event.target === event.currentTarget) onClose() },
          },
          h(
            'div',
            {
              ref: dialogRef,
              role: 'dialog',
              'aria-modal': true,
              'aria-label': t('scenarioRouting.modalTitle'),
              'data-panel': 'scenario-routing',
              className: 'dsh-orch-modal',
              style: scenarioModalPanelStyle,
            },
            renderScenarioModalHeader({ closeRef: closeButton, sessionEnabled, t, onClose }),
            h(
              'div',
              { className: 'dsh-orch-routing-body', style: scenarioModalBodyStyle },
              h(
                'div',
                { style: scenarioModalListPaneStyle },
                h('div', { style: { padding: '6px 10px 8px',
                  borderBottom: '1px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent))' } },
                  navigation('default', t('fallback.default'))),
                h('div', { style: { padding: '10px 12px 4px' } },
                  h('span', { style: { ...microLabelStyle, justifyContent: 'flex-start' } },
                    t('scenarioRouting.customScenarios'))),
                h(
                  'div',
                  {
                    role: 'group',
                    'aria-label': t('scenarioRouting.listHeading'),
                    'data-list': 'scenario-routing-items',
                    style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain',
                      display: 'grid', gap: '4px', alignContent: 'start', padding: '0 10px 6px' },
                  },
                  rows.length === 0 ? renderScenarioEmptyState({ presets, disabled, atLimit, t, onAdd: handleAdd }) : rows.map(renderListItem),
                ),
                h(
                  'div',
                  { style: { padding: '10px 12px', borderTop: subtleHairline, display: 'grid', gap: '6px', flex: 'none' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      'data-row': 'scenario-routing-virtual',
                      disabled: disabled || atLimit,
                      style: { ...baseStyle, width: '100%', justifyContent: 'center', borderStyle: 'dashed', boxSizing: 'border-box' },
                      onClick: () => handleAdd(),
                    },
                    h('span', { 'data-icon': 'circled-plus', 'aria-hidden': true, style: circledPlusStyle }, '+'),
                    t('scenarioRouting.add'),
                  ),
                  atLimit ? h('div', { style: { ...hintStyle, fontSize: '11px' } }, t('scenarioRouting.limit')) : null,
                ),
              ),
              h('div', { style: scenarioModalEditorPaneStyle }, renderEditor()),
            ),
            renderScenarioModalFooter({ saving, problem, saveError, t, onClose }),
          ),
        ), anchor)
      }
      // === [client-part: 08-picker-panels.js] ===

      /** Render the static, anonymized guide without reading any session data.
       * @param {{t: (key: string) => string}} props Localized strings.
       * @returns {object} Keyboard-scrollable report.
       */
      function CacheResults({ t }) {
        const table = { borderCollapse: 'collapse', width: '100%', fontVariantNumeric: 'tabular-nums' }
        const muted = { fontSize: '12px', fontWeight: 400, opacity: 0.76 }
        const cell = { padding: '6px 0 6px 10px', borderBottom: panelBorder, textAlign: 'end' }
        const firstCell = { ...cell, textAlign: 'start', paddingInline: 0 }
        const heading = { margin: 0, fontSize: '14px' }
        return h('article', {
          'aria-label': t('guide.title'), tabIndex: 0, 'data-guide': 'cache-results',
          style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '8px', minWidth: 0,
            overflowWrap: 'anywhere', letterSpacing: 'normal', fontSize: '13px', lineHeight: 1.45,
            paddingInlineEnd: '6px', overflowY: 'auto',
            maxHeight: 'min(65vh, 560px)', overscrollBehavior: 'contain' },
        },
        h('div', { style: muted }, t('guide.source')),
        h('h3', { style: heading }, t('guide.sample')),
        h('div', null, t('guide.history')),
        h('table', { style: table, 'aria-label': t('guide.gap') },
          h('thead', null, h('tr', null, ['gap', 'requests', 'hits'].map((key, index) =>
            h('th', { key, scope: 'col', style: index ? cell : firstCell }, t(`guide.${key}`))))),
          h('tbody', null, [['short', '219', '84.40%'], ['long', '7', '0.56%']].map(([key, count, rate]) =>
            h('tr', { key }, h('th', { scope: 'row', style: { ...firstCell, fontWeight: 400 } }, t(`guide.${key}`)),
              h('td', { style: cell }, count), h('td', { style: cell }, rate))))),
        h('div', { style: muted }, t('guide.caveat')),
        h('div', null, t('guide.timeout')))
      }

      function MoreSettingsPanel({
        anchor, overlayRef, dialogRef, onClose, config, editable, saveField, problem,
        onValidityChange, onResetField, t, behavior = false, onOpenDigest,
      }) {
        const title = t(behavior ? 'behavior.title' : 'more.title')
        const panel = behavior ? 'subagent-behavior' : 'more-settings'
        const [guideOpen, setGuideOpen] = React.useState(false)
        const closeButton = React.useRef(null)
        React.useEffect(() => { closeButton.current?.focus?.({ preventScroll: true }) }, [])
        return portalToBody(h(
          'div',
          {
            ref: overlayRef,
            'data-overlay': panel,
            style: moreOverlayStyle,
            onClick: (event) => { if (event.target === event.currentTarget) onClose() },
          },
          h(
            'div',
            {
              ref: dialogRef,
              role: 'dialog',
              'aria-modal': true,
              'aria-label': title,
              'data-panel': panel,
              style: behavior ? { ...morePanelStyle, width: 'min(100%, 460px)' } : morePanelStyle,
              onKeyDown: (event) => {
                if (event.key !== 'Tab') return
                const controls = event.currentTarget.querySelectorAll(guideOpen
                  ? 'button[data-action="toggle-guide"], button[data-action="close-settings"], [data-guide]'
                  : 'button:enabled, input:enabled:not([type=radio]), input:enabled:checked[type=radio]')
                const last = controls[controls.length - 1]
                if (event.target === (event.shiftKey ? controls[0] : last)) {
                  event.preventDefault()
                  ;(event.shiftKey ? last : controls[0])?.focus()
                }
              },
            },
            h(
              'div',
              { style: headingRowStyle },
              h('strong', { style: { flex: 1, overflowWrap: 'anywhere' } }, title),
              behavior ? h('button', {
                type: 'button', 'data-action': 'toggle-guide', 'aria-expanded': guideOpen,
                style: guideOpen ? { ...baseStyle, ...onStyle } : baseStyle,
                onClick: () => setGuideOpen(open => !open),
              }, t(guideOpen ? 'guide.close' : 'guide.title')) : null,
              h('button', { ref: closeButton, type: 'button', 'data-action': 'close-settings', style: baseStyle, onClick: onClose,
                'aria-label': t('more.close') }, behavior ? '×' : t('more.close')),
            ),
            behavior ? h('div', { role: 'separator', style: sessionSeparatorStyle }) : null,
            guideOpen ? h(CacheResults, { t }) : null,
            h('div', { style: { display: guideOpen ? 'none' : 'contents' } },
            behavior ? h(ReuseSettings, { config, editable, saveField, t, configScope: 'dialog', onResetField,
              onValidityChange: (message) => onValidityChange?.('childIdleTimeoutMinutes', message) }) : null,
            behavior ? h(SuperviseIntervalField, { config, editable, saveField, t, onResetField,
              onValidityChange: (message) => onValidityChange?.('superviseIntervalSeconds', message) }) : null,
            behavior ? h(SuperviseCountField, { config, editable, saveField, t, onResetField,
              onValidityChange: (message) => onValidityChange?.('superviseMaxNoticesPerChild', message) }) : null,
            behavior ? h(SuperviseReasoningField, { config, editable, saveField, t, onResetField,
              onValidityChange: (message) => onValidityChange?.('superviseReasoningSummaryMaxTokens', message) }) : null,
            moreFields.filter(([field]) => behaviorFields.has(field) === behavior).map(([field, prefix]) => h(SettingSwitch, {
              key: field,
              badge: prefix === 'collaboration'
                ? t('collaboration.badge')
                : prefix === 'immediateConfigApply' && config[field] === true
                  ? t('immediateConfigApply.badge')
                  : null,
              field,
              checked: config[field] === true,
              disabled: !editable,
              onChange: (checked) => saveField(field, checked),
              label: t(`${prefix}.label`),
              hint: t(`${prefix}.hint`),
            })),
            !behavior ? h(DigestGuide, { t, onOpenDigest, onClose }) : null,
            problem ? h('div', { role: 'alert', style: alertStyle }, problem) : null),
          ),
        ), anchor)
      }

      /**
       * Confirm discarding every session-only setting; cancellation is the default action.
       * @param {{overlayRef: object, dialogRef: object, onCancel: () => void,
       *   onConfirm: () => unknown, t: (key: string) => string}} props
       */
      function SessionClearConfirmDialog({ anchor, overlayRef, dialogRef, onCancel, onConfirm, t }) {
        const cancelButton = React.useRef(null)
        React.useEffect(() => { cancelButton.current?.focus?.({ preventScroll: true }) }, [])
        return portalToBody(h('div', {
          ref: overlayRef,
          'data-overlay': 'session-clear-confirm',
          style: { ...moreOverlayStyle, zIndex: 1130 },
          onClick: (event) => { if (event.target === event.currentTarget) onCancel() },
        }, h('div', {
          ref: dialogRef,
          role: 'alertdialog',
          'aria-modal': true,
          'aria-label': t('allowed.sessionClearTitle'),
          'data-panel': 'session-clear-confirm',
          style: morePanelStyle,
          onKeyDown: (event) => {
            if (event.key !== 'Tab') return
            const buttons = event.currentTarget.querySelectorAll?.('button')
            if (!buttons?.length) return
            const first = buttons[0]
            const last = buttons[buttons.length - 1]
            if (event.shiftKey && event.target === first) {
              event.preventDefault()
              last.focus()
            } else if (!event.shiftKey && event.target === last) {
              event.preventDefault()
              first.focus()
            }
          },
        },
        h('strong', null, t('allowed.sessionClearTitle')),
        h('div', { style: { lineHeight: 1.6 } }, t('allowed.sessionClearMessage')),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: '8px' } },
          h('button', {
            ref: cancelButton, type: 'button', style: baseStyle,
            'data-action': 'cancel-clear-session', onClick: onCancel,
          }, t('allowed.sessionClearCancel')),
          h('button', {
            type: 'button', 'data-action': 'confirm-clear-session', onClick: onConfirm,
            style: { ...baseStyle, borderColor: errorColor, color: errorColor, fontWeight: 600 },
          }, t('allowed.sessionClearConfirm')),
        ))), anchor)
      }

      /**
       * Shared view state for the two allow-list editors. Both surfaces render the same
       * stored whitelist; only the write base differs: the conversation column edits the
       * session's stored list while a session is on, the plugin page edits the effective set.
       * @param {{ config: object, pluginValue: object, catalog: string[],
       *   saveTools: (tools: string[]) => unknown, storedBase?: boolean }} options
       */
      function useAllowedToolsEditor({ config, pluginValue, catalog, saveTools, storedBase = false }) {
        const [query, setQuery] = React.useState('')
        const [detailMode] = useDetailMode()
        // Shipped order first, then the catalog/config extras alphabetically, so a row
        // keeps its place when the live catalog changes.
        const value = { ...pluginValue, [ALLOW_KEY]: config.allowedTools }
        const names = toolListOf(value, catalog)
        const allowed = allowedSetOf(value, catalog)
        const visible = filterTools(names, query)
        const toggle = (name, on) => {
          const next = new Set(storedBase ? config.allowedTools : allowed)
          if (on) next.add(name)
          else next.delete(name)
          return saveTools([...next])
        }
        return { query, setQuery, detailMode, names, allowed, visible, toggle }
      }

      /**
       * Tool rows shared by both panels: an empty-result sentence or one checkbox row per
       * visible tool with its optional origin label. Returns ordinary VNodes/arrays, so
       * both panels keep their exact host element tree.
       * @param {{ view: object, editable: boolean, showOrigins: boolean, origins: Map|null,
       *   t: (key: string) => string }} options
       */
      function renderAllowedToolList({ view, editable, showOrigins, origins, t }) {
        const { visible, allowed, toggle } = view
        if (visible.length === 0) {
          return h(
            'div',
            { style: { padding: '6px 8px', color: 'var(--dsw-alias-label-tertiary, inherit)', lineHeight: 1.4 } },
            t('allowed.empty'),
          )
        }
        const disabled = !editable
        return visible.map((name) => {
          return h(
            'label',
            { key: name, style: allowedRowStyle(allowed.has(name)), 'data-tool': name },
            h('input', {
              type: 'checkbox',
              checked: allowed.has(name),
              disabled,
              'aria-label': name,
              style: allowedCheckboxStyle(!disabled),
              onChange: (event) => toggle(name, event.target.checked),
            }),
            h('span', { style: allowedNameStyle, title: name }, name),
            showOrigins ? originLabel(origins, name, t) : null,
          )
        })
      }

      /**
       * Search box shared by both panels; `searchName` keeps each surface's data attribute.
       * @param {{ t: (key: string) => string, query: string, setQuery: (query: string) => void,
       *   searchName: string }} options
       */
      function renderAllowedToolsSearch({ t, query, setQuery, searchName }) {
        return h('input', {
          type: 'search',
          value: query,
          placeholder: t('allowed.search'),
          'aria-label': t('allowed.search'),
          'data-search': searchName,
          // `searchStyle` grows inside the dropdown's flex row; here it sits in a flex
          // column, so an explicit height keeps it a one-line box instead of stretching.
          style: Object.assign({}, searchStyle, { flex: 'none', height: '28px', width: '100%' }),
          onChange: (event) => setQuery(event.target.value),
        })
      }

      /**
       * Reset link shared by both panels. The plugin page tags its button with a
       * data-action; the conversation column keeps that attribute off.
       * @param {{ t: (key: string) => string, editable: boolean, resetTools: () => unknown, action?: string }} options
       */
      function renderAllowedToolsReset({ t, editable, resetTools, action }) {
        return h('button', {
          type: 'button',
          ...(action === undefined ? {} : { 'data-action': action }),
          style: resetLinkStyle(editable),
          disabled: !editable,
          onClick: resetTools,
        }, t('allowed.reset'))
      }

      /**
       * Heading label for either allow-list editor, with its tooltip-mode explanation.
       * @param {{ t: (key: string) => string, detailMode: string, style: object }} options
       */
      function renderAllowedToolsTitle({ t, detailMode, style }) {
        return h(
          'span',
          { style },
          t('allowed.title'),
          detailMode === 'tooltip' ? h(HintTooltip, { text: t('allowed.hint'), label: t('allowed.title') }) : null,
        )
      }

      /**
       * Expanded-mode explanation shown under either allow-list editor.
       * @param {{ t: (key: string) => string, detailMode: string }} options
       */
      function renderAllowedToolsFooter({ t, detailMode }) {
        return detailMode === 'expanded' ? h(FormattedHint, { text: t('allowed.hint') }) : null
      }

      /**
       * The right-hand column: one checkbox per tool the host offers, searched by name.
       * Whitelist-driven — checked means the main agent may use the tool, and everything
       * else, including a tool some plugin or MCP server registers later, is blocked for it.
       * Every change writes the single allow key from the checkbox state, so the stored
       * config always describes exactly what the panel shows.
       */
      function AllowedToolsPanel({
        showOrigins, setShowOrigins,
        t, config, pluginValue, catalog, editable, session, canChangeSession, onSessionChange,
        moreTrigger, moreOpen, onMore, saveTools, resetTools,
      }) {
        const origins = originMap(pluginValue, showOrigins)
        const sessionEnabled = session.state?.enabled === true
        const sessionNote = t(sessionEnabled ? 'allowed.sessionOn' : 'allowed.sessionOff')
        const view = useAllowedToolsEditor({ config, pluginValue, catalog, saveTools, storedBase: sessionEnabled })

        return h(
          'div',
          { style: showOrigins ? { ...allowedColumnStyle, flex: `${232 + originExtraWidth} 1 0px` } : allowedColumnStyle,
            'data-panel': 'allowed-tools' },
          h(
            'div',
            { 'data-scope': 'session-tools', style: { display: 'grid', gap: '4px' } },
            h(
              'div',
              { style: headingRowStyle },
              h(
                'span',
                {
                  style: {
                    fontWeight: 600, minWidth: 0, whiteSpace: 'normal', overflowWrap: 'anywhere',
                    display: 'flex', alignItems: 'center', gap: '6px',
                  },
                },
                t('allowed.session'),
                view.detailMode === 'tooltip' ? h(HintTooltip, { text: sessionNote, label: t('allowed.session') }) : null,
              ),
              h(EnableSwitch, {
                checked: sessionEnabled,
                disabled: !canChangeSession,
                label: t('allowed.session'),
                onChange: onSessionChange,
              }),
              h('button', {
                ref: moreTrigger,
                type: 'button',
                'data-action': 'more-settings',
                'aria-haspopup': 'dialog',
                'aria-expanded': moreOpen,
                style: { ...baseStyle, flex: 'none', alignSelf: 'flex-start', marginInlineStart: 'auto', height: '24px' },
                onClick: onMore,
              }, t('more.button')),
            ),
            // The loading state is a live status, not a description, so it stays in every mode.
            session.loading ? h('span', { style: hintStyle, role: 'status' }, t('allowed.sessionLoading')) : null,
            view.detailMode === 'expanded' ? h(FormattedHint, { text: sessionNote }) : null,
            session.problem ? h('div', { role: 'alert', style: alertStyle }, session.problem) : null,
          ),
          h('div', { role: 'separator', style: sessionSeparatorStyle }),
          h(
            'div',
            { style: headingRowStyle },
            renderAllowedToolsTitle({ t, detailMode: view.detailMode,
              style: { fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } }),
            renderAllowedToolsReset({ t, editable, resetTools }),
          ),
          originToggle(t, showOrigins, setShowOrigins),
          h(
            'div',
            { style: allowedListBoxStyle },
            renderAllowedToolsSearch({ t, query: view.query, setQuery: view.setQuery, searchName: 'allowed-tools' }),
            h(
              'div',
              { style: allowedListStyle, role: 'group', 'aria-label': t('allowed.title') },
              renderAllowedToolList({ view, editable, showOrigins, origins, t }),
            ),
          ),
          renderAllowedToolsFooter({ t, detailMode: view.detailMode }),
        )
      }

      function contains(ref, target) {
        return Boolean(ref.current?.contains?.(target))
      }

      /**
       * Render a model picker with optional reasoning effort, inline for worker defaults.
       * @param {{label: string, hideLabel?: boolean, inline?: boolean, route: object, groups: object[],
       *   disabled: boolean, onChange: (route: object) => unknown, listRef?: object,
       *   t: (key: string) => string}} props
       */
      function RouteRow({
        label, hideLabel = false, hideEffort = false, inline = false, route, groups, disabled,
        onChange, listRef, agentPreset, agentPresets, agentPresetDisabled = disabled,
        onAgentPresetChange, forkConflict = false, hint, t,
        unsetLabel = t('route.unset'), allowUnset = true,
      }) {
        const [detailMode] = useDetailMode()
        const [open, setOpen] = React.useState(false)
        const [active, setActive] = React.useState(0)
        const [query, setQuery] = React.useState('')
        const [placement, setPlacement] = React.useState(null)
        const box = React.useRef(null)
        // Portalled to the body, the list is no longer a DOM descendant of `box`, so it needs a
        // ref of its own for the outside-click test and for scrolling itself.
        const listBox = React.useRef(null)
        let attachedList = null
        const bindListBox = (node) => {
          if (node !== null) {
            attachedList = node
            listBox.current = node
            if (listRef) listRef.current = node
          } else if (attachedList !== null) {
            if (listRef?.current === attachedList) listRef.current = null
            if (listBox.current === attachedList) listBox.current = null
            attachedList = null
          }
        }
        const searchInput = React.useRef(null)
        const options = React.useRef(new Map())
        const model = findModel(groups, route)
        const known = model !== undefined
        const key = route.provider !== '' && route.model !== '' ? routeKey(route.provider, route.model) : ''
        const efforts = model?.reasoning?.efforts ?? []
        // The title keeps its plain look until a `?` actually sits beside it.
        const hintBubble = typeof hint === 'string' && hint.trim() !== '' && detailMode === 'tooltip'
          ? h(HintTooltip, { text: hint, label })
          : null
        const titleStyle = hintBubble === null
          ? { fontWeight: 600, whiteSpace: 'nowrap' }
          : { fontWeight: 600, whiteSpace: 'nowrap', display: 'flex', alignItems: 'center', gap: '6px' }
        const visible = filterGroups(groups, query)
        const items = []
        if (!known && key !== '') items.push({ kind: 'unknown' })
        if (allowUnset) items.push({ kind: 'unset' })
        for (const group of visible) {
          items.push({ kind: 'group', group })
          for (const entry of group.models) items.push({ kind: 'model', provider: group.id, model: entry })
        }

        const dismiss = () => {
          setOpen(false)
          setActive(0)
        }
        const choose = (item) => {
          // A different model offers different efforts, so the stored effort is dropped.
          if (item.kind === 'unset') onChange({ provider: '', model: '', effort: '' })
          else if (item.kind === 'model') onChange({ provider: item.provider, model: item.model.id, effort: '' })
          dismiss()
        }
        // Group headers are plain text, so keyboard movement skips them.
        const move = (step) => {
          if (items.length === 0) return
          let next = active
          for (let hop = 0; hop < items.length; hop += 1) {
            next = (next + step + items.length) % items.length
            if (items[next].kind !== 'group') break
          }
          setActive(next)
        }

        React.useEffect(() => {
          setActive(0)
        }, [query])
        React.useEffect(() => {
          const doc = docOf(box.current)
          if (!open) return undefined
          const outside = (event) => {
            if (contains(box, event.target) || contains(listBox, event.target)) return
            // A hint bubble is portalled to the body, so pressing inside it is not "outside".
            if (event.target?.closest?.(HINT_TOOLTIP_SELECTOR)) return
            dismiss()
          }
          doc?.addEventListener?.('pointerdown', outside, true)
          return () => doc?.removeEventListener?.('pointerdown', outside, true)
        }, [open])
        // Anchor the list to the button and keep it inside the window: it opens upward when
        // there is more room above, and its height is capped to the room on that side so the
        // last option stays reachable by scrolling instead of being clipped by the popover.
        React.useEffect(() => {
          if (!open) {
            setPlacement(null)
            return undefined
          }
          const node = box.current
          const win = winOf(node)
          if (!node?.getBoundingClientRect || !win) return undefined
          const measure = () => {
            const next = popupPlacement(node.getBoundingClientRect(), win.innerHeight)
            if (next === null) return
            // Give model names more room without widening the route row itself.
            const margin = 8
            const viewport = win.innerWidth
            next.width = Math.max(400, next.width)
            if (Number.isFinite(viewport) && viewport > 0) {
              next.width = Math.min(next.width, Math.max(0, viewport - 2 * margin))
              next.left = Math.max(margin, Math.min(next.left, viewport - margin - next.width))
            }
            setPlacement(next)
          }
          measure()
          if (typeof win.addEventListener !== 'function') return undefined
          win.addEventListener('resize', measure)
          win.addEventListener('scroll', measure, true)
          return () => {
            win.removeEventListener?.('resize', measure)
            win.removeEventListener?.('scroll', measure, true)
          }
        }, [open])
        // Focus the filter without letting the browser scroll anything to reveal it: the docked
        // composer is a scroll container, and a plain `autoFocus` scrolls it to the field on the
        // first frame, which drags the whole panel up and to the left.
        React.useEffect(() => {
          if (!open) return
          const field = searchInput.current
          if (field !== null && field !== undefined && typeof field.focus === 'function') {
            field.focus({ preventScroll: true })
          }
        }, [open])
        // Keyboard movement can walk past the visible slice of a capped list. Only the list may
        // scroll itself: `scrollIntoView` also scrolls every ancestor scroll container, which
        // moves the composer's `scrollBody` / `viewArea` and clips the panel.
        React.useEffect(() => {
          if (!open) return
          const node = options.current.get(active)
          if (node === null || node === undefined) return
          const list = listBox.current
          const measurable =
            list !== null &&
            list !== undefined &&
            typeof list.scrollTop === 'number' &&
            typeof list.clientHeight === 'number' &&
            typeof node.offsetTop === 'number' &&
            typeof node.offsetHeight === 'number'
          if (measurable) {
            const top = node.offsetTop
            const bottom = top + node.offsetHeight
            if (top < list.scrollTop) list.scrollTop = top
            else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
            return
          }
          // A host without layout (a unit test stub) still gets the old nearest-edge behaviour.
          if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
        }, [open, active, query])
        const renderItem = (item, index) => {
          if (item.kind === 'group') {
            return h('div', { key: 'g:' + item.group.id, style: groupStyle }, item.group.name ?? item.group.id)
          }
          const isUnset = item.kind === 'unset'
          const isModel = item.kind === 'model'
          const itemKey = isUnset ? 'unset' : isModel ? routeKey(item.provider, item.model.id) : 'unknown'
          const selected = isUnset ? key === '' : isModel ? key === itemKey : true
          const text = isUnset ? unsetLabel : isModel ? item.model.name ?? item.model.id : key
          return h(
            'button',
            {
              key: itemKey,
              ref: (node) => {
                if (node === null || node === undefined) options.current.delete(index)
                else options.current.set(index, node)
              },
              type: 'button',
              role: 'option',
              'aria-selected': selected,
              style: {
                ...optionStyle(active === index, selected),
                whiteSpace: 'normal',
                overflowWrap: 'anywhere',
                textOverflow: 'clip',
              },
              onMouseEnter: () => setActive(index),
              onClick: () => choose(item),
            },
            text,
          )
        }
        // The host's composer ancestors declare `container-type` / `will-change: transform`, which
        // makes them the containing block of a `position: fixed` child: a list rendered in place
        // would be laid out from the composer's top-left corner instead of the viewport its
        // placement was measured against, and it would land far down and to the right. The body
        // has no such ancestor, so the measured rect applies as written.
        const listboxNode = open
          ? h(
              'div',
              {
                ref: bindListBox,
                style: {
                  ...dropdownStyleOf(placement),
                  gridTemplateColumns: 'minmax(0, 1fr)',
                  gridAutoRows: 'max-content',
                  overflowX: 'hidden',
                  whiteSpace: 'normal',
                  overflowWrap: 'anywhere',
                },
                role: 'listbox',
                'aria-label': label + ' · ' + t('route.search'),
                'data-side': placement?.side,
                onKeyDown: (event) => {
                  if (event.key !== 'Escape') return
                  event.preventDefault()
                  event.stopPropagation()
                  dismiss()
                },
              },
              h(
                'div',
                { style: filterRowStyle },
                h('input', {
                  type: 'search',
                  ref: searchInput,
                  value: query,
                  placeholder: t('route.search'),
                  'aria-label': t('route.search'),
                  style: searchStyle,
                  onChange: (event) => setQuery(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'ArrowDown') {
                      event.preventDefault()
                      move(1)
                    } else if (event.key === 'ArrowUp') {
                      event.preventDefault()
                      move(-1)
                    } else if (event.key === 'Enter') {
                      event.preventDefault()
                      if (items[active] !== undefined && items[active].kind !== 'group') choose(items[active])
                    }
                  },
                }),
                h(
                  'span',
                  { style: { color: 'var(--dsw-alias-label-tertiary, inherit)', whiteSpace: 'nowrap' } },
                  countModels(visible) + '/' + countModels(groups),
                ),
              ),
              items.length === 0
                ? h(
                    'div',
                    { style: { padding: '6px 8px', color: 'var(--dsw-alias-label-tertiary, inherit)', lineHeight: 1.4 } },
                    t('route.noMatch') + ' · ' + t('route.noMatchHint'),
                  )
                : items.map(renderItem),
            )
          : null
        const listbox = portalToBody(listboxNode, box.current)
        const modelField = h(
          'div',
          { ref: box, style: { position: 'relative', minWidth: 0 } },
          h(
            'button',
            {
              type: 'button',
              style: { ...modelButtonStyle, minWidth: 0 },
              disabled,
              'aria-haspopup': 'listbox',
              'aria-expanded': open,
              'aria-label': label,
              onClick: () => (open ? dismiss() : setOpen(true)),
            },
            h(
              'span',
              {
                style: {
                  // A definite zero basis, so a long model name ellipsises instead of pushing the
                  // caret out of the button in the narrower left column.
                  flex: '1 1 0px',
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              known
                ? model.name ?? route.model
                : route.model !== ''
                  ? route.model
                  : unsetLabel,
            ),
            h(
              'span',
              { style: { color: 'var(--dsw-alias-label-tertiary, inherit)', flex: 'none' } },
              open ? '▴' : '▾',
            ),
          ),
          listbox,
        )
        const effortSelect = hideEffort || efforts.length === 0
          ? null
          : h(CustomSelect, {
              value: route.effort ?? '',
              options: [{ value: '', label: t('route.effortDefault') },
                ...efforts.map((e) => ({ value: e.id, label: e.name ?? e.id }))],
              disabled,
              ariaLabel: label + ' · ' + t('route.effort'),
              dataField: 'route-effort',
              onChange: (value) => onChange({ ...route, effort: value }),
            })
        if (agentPreset !== undefined) {
          const presetInfo = isIndependentAgentPreset(agentPreset)
            ? resolveAgentPresetDisplay(agentPreset, agentPresets)
            : null
          return h(
            'div',
            {
              'data-row': 'worker-default-route',
              style: { display: 'grid', gap: '6px', minWidth: 0 },
            },
            // A surface that already titles the row (the plugin page's worker card) passes
            // hideLabel; the fork notice still shows, because it is a warning, not a title.
            hideLabel && !forkConflict
              ? null
              : h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
                  hideLabel ? null : h('div', { style: titleStyle }, label, hintBubble),
                  forkConflict
                    ? h('span', {
                        'data-notice': 'worker-preset-fork',
                        style: {
                          fontSize: '11px',
                          lineHeight: 1.25,
                          color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
                        },
                      }, t('route.presetForkNotice'))
                    : null,
                ),
            h(
              'div',
              {
                'data-layout': 'worker-triad',
                style: {
                  display: 'grid',
                  // Model and Agent Preset share the same track, so the model button lines up
                  // with the preset box below it and with the left column's other blocks.
                  gridTemplateColumns: 'minmax(0, 3fr) minmax(0, 2fr) minmax(0, 3fr)',
                  alignItems: 'end',
                  gap: '8px',
                  minWidth: 0,
                },
              },
              h(
                'div',
                { style: { display: 'grid', gap: '4px', minWidth: 0 } },
                h('span', { style: microLabelStyle }, t('route.modelLabel')),
                modelField,
              ),
              h(
                'div',
                { style: { display: 'grid', gap: '4px', minWidth: 0 } },
                h('span', { style: microLabelStyle }, t('route.effortLabel')),
                efforts.length === 0
                  ? h(CustomSelect, {
                      value: '',
                      options: [{ value: '', label: t('route.effortNone') }],
                      disabled: true,
                      opacity: 0.6,
                      ariaLabel: label + ' · ' + t('route.effort'),
                      dataField: 'route-effort',
                      onChange: () => undefined,
                    })
                  : effortSelect,
              ),
              h(
                'div',
                { style: { display: 'grid', gap: '4px', minWidth: 0 } },
                h(
                  'span',
                  { style: microLabelStyle },
                  h('span', null, t('route.presetLabel')),
                  presetInfo?.ptc ? h(PtcBadge) : null,
                ),
                h(AgentPresetSelect, {
                  value: agentPreset,
                  presets: agentPresets ?? [],
                  disabled: agentPresetDisabled,
                  ariaLabel: label + ' · ' + t('route.presetLabel'),
                  dataField: 'worker-agent-preset',
                  onChange: (value) => onAgentPresetChange?.(value),
                  t,
                }),
              ),
            ),
          )
        }
        return h(
          'div',
          {
            'data-row': inline ? 'worker-default-route' : undefined,
            style: inline ? {
              display: 'grid',
              gridTemplateColumns: !hideEffort && efforts.length > 0 ? 'auto minmax(0, 1fr) minmax(88px, 112px)' : 'auto minmax(0, 1fr)',
              alignItems: 'center', gap: '8px', minWidth: 0,
            } : { display: 'grid', gap: '4px', minWidth: 0 },
          },
          hideLabel ? null : h('div', { style: titleStyle }, label, hintBubble),
          modelField,
          effortSelect,
        )
      }
      /** Render the subagent routes, supervision and tool settings for the active scope. */
      function RoutePicker({
        t, scopes, orch, loadCatalog, loadAgentPresets, modelDirectories, sessionId, sessionRemote, digest,
      }) {
        const [open, setOpen] = React.useState(false)
        const [moreOpen, setMoreOpen] = React.useState(false)
        const onOpenDigest = useLiveRead(digest, moreOpen === true)
        const [scenarioModalOpen, setScenarioModalOpen] = React.useState(false)
        const [confirmClearOpen, setConfirmClearOpen] = React.useState(false)
        const [switchError, setSwitchError] = React.useState(null)
        const anchor = React.useRef(null)
        const panel = React.useRef(null)
        const probe = React.useRef(null)
        const workerList = React.useRef(null)
        const scenarioList = React.useRef(null)
        const confirmClearOverlay = React.useRef(null)
        const confirmClearDialog = React.useRef(null)
        const moreTrigger = React.useRef(null)
        const behaviorTrigger = React.useRef(null)
        const moreOverlay = React.useRef(null)
        const moreDialog = React.useRef(null)
        const scenarioTrigger = React.useRef(null)
        const scenarioOverlay = React.useRef(null)
        const scenarioDialog = React.useRef(null)
        // Registered before useSessionConfig so unmount cleanup still reaches the live
        // session scope while its active request is available to accept the write.
        const flushDraftRef = React.useRef(null)
        React.useEffect(() => () => { void flushDraftRef.current?.() }, [])
        const session = useSessionConfig(sessionId, sessionRemote, open, t)
        const sessionEnabled = session.state?.enabled === true
        // The whole global read/write chain is shared with the plugin detail page; this
        // component only layers the per-session scope on top of it.
        const global = useGlobalSettings({
          t, scopes, orch, loadCatalog, loadAgentPresets, modelDirectories, sessionId,
          active: open, blocked: session.loading || session.saving,
        })
        const {
          worker, plugin, catalog, globalConfig, groups, catalogProblem, showLoading,
          modelsLoading, agentPresets, editing, globalConfigReady, saveError,
          clearSaveError, globalBusy, readGlobalConfig, saveField: saveGlobalField,
          resetTools: resetGlobalTools, saveTools: saveGlobalTools, saveWorkerRoute,
          saveScenarioRouting, officialAvailable, draft: globalDraft,
        } = global
        React.useEffect(() => {
          if (open) ensureMotionStyles(anchor.current)
        }, [open])
        const editable = (snapshot) => editing && (sessionEnabled ? session.state.storageReady : writable(snapshot))
        const pluginEditable = editable(plugin)
        const canChangeSession = editing && session.state?.storageReady === true && (sessionEnabled || globalConfigReady)
        const fieldScope = sessionEnabled ? `session:${sessionId}` : 'global'
        const sessionDraft = useConfigDraft({
          snapshot: session.state?.config ?? null,
          revisions: session.state?.revision ?? null,
          editable: pluginEditable && session.state?.storageReady === true,
          t,
          defaultTools: [...allowedSetOf({ ...plugin.value, [ALLOW_KEY]: null }, catalog)],
          resetToolsValue: null,
          commit: async ({ patch, revisions }) => (await session.write('setConfig', patch, revisions)) || null,
        })
        const draft = sessionEnabled ? sessionDraft : globalDraft
        const config = draft.preview
        const [showOrigins, setShowOrigins] = useOrigins()
        const activeWidth = panelWidth + (showOrigins ? originExtraWidth : 0)
        const [detailMode] = useDetailMode()
        const placement = usePanelPlacement(open, anchor, panel, probe, activeWidth, detailMode)

        const { mutatePlugin } = global

        // Session scope first: while "only this session" is on, every write goes to the
        // session Remote; otherwise the shared hook's global writer applies.
        const saveField = (key, value) => draft.stageField(key, value)

        const changeSession = async (on) => {
          if (!canChangeSession || globalBusy.current || on === sessionEnabled) return
          setSwitchError(null)
          clearSaveError()
          await Promise.resolve(scenarioRouting?.settle?.())
          const failure = await (sessionEnabled ? sessionDraft.flush() : globalDraft.flush())
          if (failure) {
            setSwitchError(failure)
            return
          }
          if (on) {
            const snapshot = readGlobalConfig()
            const pluginNow = orch.getSnapshot().value
            if (!Array.isArray(pluginNow?.[ALLOW_KEY])) delete snapshot.allowedTools
            else snapshot.allowedTools = namesOf(pluginNow, ALLOW_KEY)
            const writeFailure = await session.write('setConfig', snapshot)
            if (writeFailure) setSwitchError(writeFailure)
            return
          }
          setConfirmClearOpen(true)
        }
        const resetTools = () => draft.stageResetTools()
        const saveTools = (tools) => draft.stageTools(tools)
        const write = (route) => draft.stageWorkerRoute(route)
        const scenarioRouting = useScenarioModelRouting({
          scopeKey: fieldScope,
          enabled: config.scenarioRoutingEnabled,
          entries: config.scenarioRoutingEntries,
          workerRoute: config.workerRoute,
          editable: pluginEditable,
          onSave: (nextEnabled, nextEntries) => draft.stageScenarioRouting(nextEnabled, nextEntries),
          t,
        })
        const flushDraft = () => {
          const pending = scenarioRouting?.settle?.()
          return pending ? Promise.resolve(pending).then(() => draft.flush()) : draft.flush()
        }
        flushDraftRef.current = flushDraft
        React.useEffect(() => { setConfirmClearOpen(false); setSwitchError(null) }, [open, sessionId, sessionEnabled])

        const close = () => {
          setConfirmClearOpen(false)
          setScenarioModalOpen(false)
          setMoreOpen(false)
          setOpen(false)
          return flushDraftRef.current?.()
        }
        const closeMore = () => {
          setMoreOpen(false)
          const trigger = moreOpen === 'behavior' ? behaviorTrigger : moreTrigger
          trigger.current?.focus?.({ preventScroll: true })
          return flushDraftRef.current?.()
        }
        const closeScenarioModal = () => {
          setScenarioModalOpen(false)
          scenarioTrigger.current?.focus?.({ preventScroll: true })
          return flushDraftRef.current?.()
        }
        React.useEffect(() => {
          const doc = docOf(anchor.current)
          if (!open || !doc) return undefined
          const outside = (event) => {
            const target = event.target
            // A hint bubble is portalled to the body, so it is not inside any panel ref.
            if (target?.closest?.(HINT_TOOLTIP_SELECTOR)) return
            // A CustomSelect list is portalled to the body too: pressing one of its options
            // is a press inside the surface that owns the row, not an outside press.
            if (target?.closest?.(CUSTOM_SELECT_SELECTOR)) return
            const inside = [
              anchor, panel, workerList, scenarioList,
              moreTrigger, moreDialog, moreOverlay,
              scenarioTrigger, scenarioDialog, scenarioOverlay,
            ]
            if (confirmClearOpen) {
              if (!contains(confirmClearDialog, target) && !contains(confirmClearOverlay, target)) setConfirmClearOpen(false)
              return
            }
            if (inside.some((ref) => contains(ref, target))) return
            if (scenarioModalOpen) closeScenarioModal()
            else if (moreOpen) closeMore()
            else close()
          }
          const escape = (event) => {
            if (event.key !== 'Escape') return
            // An open CustomSelect owns Escape and closes itself.
            if (event.target?.closest?.(CUSTOM_SELECT_SELECTOR)) return
            // An open hint bubble owns Escape and closes itself.
            if (openHintTooltips > 0) return
            if (confirmClearOpen) {
              event.preventDefault()
              event.stopPropagation()
              setConfirmClearOpen(false)
              return
            }
            if (scenarioModalOpen) {
              if (scenarioList.current || scenarioDialog.current?.querySelector?.('[data-list="scenario-library"]')) return
              event.preventDefault()
              event.stopPropagation()
              closeScenarioModal()
              return
            }
            if (!moreOpen && (workerList.current || scenarioList.current ||
                event.target?.dataset?.customScenario === 'true' || event.target?.tagName === 'TEXTAREA' ||
                event.target?.type === 'text')) return
            event.preventDefault()
            event.stopPropagation()
            if (moreOpen) closeMore()
            else {
              close()
              anchor.current?.focus?.({ preventScroll: true })
            }
          }
          doc?.addEventListener?.('pointerdown', outside, true)
          doc?.addEventListener?.('keydown', escape, true)
          return () => {
            doc?.removeEventListener?.('pointerdown', outside, true)
            doc?.removeEventListener?.('keydown', escape, true)
          }
        }, [open, moreOpen, scenarioModalOpen, confirmClearOpen])

        const routeDisabled = !editable(worker) || groups === undefined || showLoading ||
          (!sessionEnabled && !officialAvailable)
        const modelRow = h(RouteRow, {
          key: 'worker:' + fieldScope,
          label: t('route.worker'),
          inline: true,
          route: fromSessionRoute(config.workerRoute),
          unsetLabel: t('route.follow'),
          groups: groups ?? [],
          disabled: routeDisabled,
          listRef: workerList,
          onChange: routeDisabled ? () => t('route.readonly') : write,
          agentPreset: config.workerAgentPreset ?? '',
          agentPresets,
          agentPresetDisabled: !pluginEditable,
          onAgentPresetChange: (value) => saveField(WORKER_AGENT_PRESET_KEY, value),
          forkConflict: config.delegateInheritContextEnabled === true && isIndependentAgentPreset(config.workerAgentPreset),
          hint: t(sessionEnabled ? 'route.sessionNote' : 'route.note'),
          t,
        })
        const draftProblem = draft.problem || draft.conflict || Object.values(draft.validationErrors).find(Boolean)
        return h(
          'span',
          { style: { display: 'inline-flex' } },
          h(
            'button',
            {
              ref: anchor,
              type: 'button',
              style: Object.assign({}, baseStyle, open ? onStyle : null),
              onClick: () => {
                if (open) close()
                else {
                  void flushDraftRef.current?.()
                  setOpen(true)
                }
              },
              title: t('route.title'),
              'aria-label': t('route.title'),
              'aria-haspopup': 'dialog',
              'aria-expanded': open,
            },
            h('span', null, t('route.button')),
          ),
          open ? h('span', { ref: probe, style: topInsetProbeStyle, 'aria-hidden': true }) : null,
          !open && draftProblem ? h('div', { style: alertStyle, role: 'alert' }, draftProblem) : null,
          open
            ? portalToBody(h(
                'div',
                {
                  ref: panel,
                  style: panelStyleOf(placement, activeWidth),
                  role: 'dialog',
                  'aria-label': t('route.title'),
                  'data-panel': 'orchestrator-settings',
                  'data-side': placement?.side,
                },
                h(
                  'div',
                  { style: { ...panelColumnStyle, flex: `${panelWidth - 234} 1 0px` } },
                  h(SettingSwitch, {
                    field: 'enabled',
                    checked: config.enabled,
                    disabled: !pluginEditable,
                    onChange: (checked) => saveField('enabled', checked),
                    label: t('route.enable'),
                    hint: t('route.enableNote'),
                  }),
                  modelRow,
                  h('div', { role: 'separator', style: sessionSeparatorStyle }),
                  h(ScenarioRoutingSection, {
                    routing: scenarioRouting,
                    groups: groups ?? [],
                    agentPresets,
                    defaultAgentPreset: config.workerAgentPreset ?? '',
                    sessionEnabled,
                    manageTrigger: scenarioTrigger,
                    modalOpen: scenarioModalOpen,
                    onManage: () => {
                      setMoreOpen(false)
                      setScenarioModalOpen(true)
                    },
                    t,
                  }),
                  h('div', { role: 'separator', style: sessionSeparatorStyle }),
                  showLoading ? h('div', null, t('route.loading')) : null,
                  h('strong', null, t('behavior.title')),
                  h('button', {
                    ref: behaviorTrigger, type: 'button', 'data-section': 'subagent-behavior',
                    className: 'dsh-orch-summary-bar', style: summaryBarStyle(true),
                    'aria-haspopup': 'dialog', 'aria-expanded': moreOpen === 'behavior',
                    onClick: () => { setScenarioModalOpen(false); setMoreOpen('behavior') },
                  }, h('span', { 'data-summary-text': 'true', style: {
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0,
                  } }, behaviorSummary(config, t)),
                  h('span', { style: summaryActionStyle }, t('behavior.settings'),
                    h('span', { className: 'dsh-orch-summary-arrow', 'aria-hidden': true }, '›'))),
                  catalogProblem ? h('div', { style: alertStyle, role: 'alert' }, catalogProblem) : null,
                  !moreOpen && !scenarioModalOpen && (draftProblem || saveError || switchError)
                    ? h('div', { style: alertStyle, role: 'alert' }, draftProblem || saveError || switchError) : null,
                  !sessionEnabled && (!writable(worker) || !writable(plugin))
                    ? h('div', { style: hintStyle }, t('route.readonly'))
                    : null,
                  h('div', { role: 'separator', style: sessionSeparatorStyle }),
                  detailMode === 'expanded'
                    ? h(FormattedHint, { text: t(sessionEnabled ? 'route.sessionNote' : 'route.note') })
                    : null,
                  h(DetailModeToggle, { t }),
                ),
                h(AllowedToolsPanel, {
                  showOrigins, setShowOrigins,
                  key: sessionId,
                  t,
                  config,
                  pluginValue: global.toolsValue,
                  catalog,
                  editable: pluginEditable,
                  session,
                  canChangeSession,
                  onSessionChange: changeSession,
                  moreTrigger,
                  moreOpen: moreOpen === true,
                  onMore: () => {
                    setScenarioModalOpen(false)
                    setMoreOpen(true)
                  },
                  saveTools,
                  resetTools,
                }),
              ), anchor.current)
            : null,
          open && scenarioModalOpen
            ? h(ScenarioRoutingModal, {
                anchor: anchor.current, config, saveField,
                saveError: draftProblem || switchError || (sessionEnabled ? session.problem : saveError),
                overlayRef: scenarioOverlay,
                dialogRef: scenarioDialog,
                onClose: closeScenarioModal,
                routing: scenarioRouting,
                groups: groups ?? [],
                modelsLoading: groups === undefined || showLoading,
                scenarioList,
                agentPresets,
                delegateInheritContextEnabled: config.delegateInheritContextEnabled === true,
                sessionEnabled,
                t,
              })
            : null,
          open && moreOpen
            ? h(MoreSettingsPanel, {
                key: `${fieldScope}:${moreOpen}`,
                behavior: moreOpen === 'behavior',
                anchor: anchor.current,
                overlayRef: moreOverlay,
                dialogRef: moreDialog,
                onClose: closeMore,
                onOpenDigest,
                config,
                editable: pluginEditable,
                saveField, onValidityChange: draft.setFieldInvalid, onResetField: draft.resetField,
                problem: draftProblem || switchError || (sessionEnabled ? session.problem : saveError),
                t,
              })
            : null,
          open && confirmClearOpen ? h(SessionClearConfirmDialog, {
            anchor: anchor.current,
            overlayRef: confirmClearOverlay,
            dialogRef: confirmClearDialog,
            onCancel: () => setConfirmClearOpen(false),
            onConfirm: async () => {
              setConfirmClearOpen(false)
              const failure = await session.write('clear')
              if (failure) setSwitchError(failure)
            },
            t,
          }) : null,
        )
      }

      /**
       * The shared global-configuration chain behind both surfaces: the conversation panel and
       * the plugin detail page. It reads the two host config scopes, resolves the live tool
       * catalog and the model catalog, and serializes every global write through one busy guard
       * so a second edit cannot race the first.
       *
       * Session-only behaviour stays with the caller: this hook never touches a session Remote.
       *
       * @param {{ t: (key: string) => string, scopes: { worker: object, orch: object }, orch: object,
       *   loadCatalog?: () => Promise<unknown>, loadAgentPresets?: () => Promise<unknown>,
       *   modelDirectories?: object, sessionId?: string, active: boolean, blocked?: boolean }} options
       *   `active` gates the catalog and preset loads; `blocked` reports an outer busy state
       *   (a session read or write in flight) that must stop global writes.
       * @returns {object} Snapshots, derived global config, catalog state and global write helpers.
       */
      function useGlobalSettings({
        t, scopes, orch, loadCatalog, loadAgentPresets, modelDirectories, sessionId, active,
        blocked = false,
      }) {
        const [fallbackGroups, setFallbackGroups] = React.useState(undefined)
        const [catalogError, setCatalogError] = React.useState(null)
        const [saveError, setSaveError] = React.useState(null)
        const [globalSaving, setGlobalSaving] = React.useState(false)
        const globalBusy = React.useRef(false)
        const loader = React.useRef(loadCatalog)
        loader.current = loadCatalog
        const worker = useScope(scopes.worker)
        const plugin = useScope(orch)
        const rememberedCatalog = React.useRef([])
        const official = useOfficialModel(scopes.official)
        const live = useLiveRead(scopes.toolCatalog, active && 'tools')
        const legacyCatalog = catalogFor(plugin.value, rememberedCatalog.current)
        if (legacyCatalog.length) rememberedCatalog.current = legacyCatalog
        const catalog = live?.catalog ?? legacyCatalog
        const toolsValue = live ? { ...plugin.value, toolCatalog: live.catalog, toolOrigins: live.origins } : plugin.value
        const globalConfig = createGlobalSnapshot(plugin.value, worker.value, catalog, official)
        const editing = !blocked && !globalSaving
        const pluginEditable = editing && writable(plugin)
        const officialAvailable = officialSnapshot(scopes.official) !== undefined
        const globalConfigReady = [worker, plugin].every((snapshot) => snapshot.status === 'ready')
        const directory = resolveModelDirectory(modelDirectories, sessionId)
        const directoryState = useModelDirectory(directory)
        const usingDirectory = directory !== undefined
        const groups = usingDirectory ? directoryState.groups : fallbackGroups
        const catalogProblem = usingDirectory ? directoryState.error : catalogError
        const roster = useAgentPresetRoster(loadAgentPresets, active)
        // A host that offers no loader at all degrades to the shipped rows instead of an error.
        const presetsUnavailable = active && typeof loadAgentPresets !== 'function'

        const partialDraft = () => {
          const pluginNow = orch.getSnapshot()
          const workerNow = scopes.worker.getSnapshot()
          const officialNow = scopes.official?.getSnapshot?.()
          return {
            error: t('draft.partialSave'),
            savedSnapshot: createGlobalSnapshot(pluginNow.value, workerNow.value, catalog, officialNow),
            nextRevisions: { plugin: pluginNow.revision, worker: workerNow.revision, official: officialNow?.revision ?? null },
          }
        }
        const commitDraft = async ({ snapshot, patch, revisions }) => {
          const operations = globalDraftOps(snapshot, patch, plugin.value, catalog)
          let wrote = false
          if (operations.length) {
            const current = orch.getSnapshot()
            if (!writable(current)) return t('route.readonly')
            let ok
            try { ok = await orch.mutate(operations, revisions.plugin) } catch (error) { return error?.message || t('route.saveFailed') }
            const persisted = globalDraftPatchPersisted(orch.getSnapshot().value, scopes.worker.getSnapshot().value,
              catalog, officialSnapshot(scopes.official), snapshot, patch)
            if (ok === false || !persisted) return t('route.saveFailed')
            wrote = true
          }
          const routeChange = Object.prototype.hasOwnProperty.call(patch, 'workerRoute')
            ? globalDraftRouteChange(snapshot, patch) : null
          if (routeChange?.officialChanged) {
            const official = officialSnapshot(scopes.official)
            const revision = revisions.official ?? official?.revision
            if (!official || revision === undefined || revision === null || typeof scopes.official?.mutate !== 'function') {
              return wrote ? partialDraft() : t('route.readonly')
            }
            let result
            try { result = await scopes.official.mutate([routeChange.officialOp], revision) } catch (error) {
              return wrote ? partialDraft() : error?.message || t('route.saveFailed')
            }
            const saved = officialSnapshot(scopes.official)
            const actual = saved?.value?.defaultModel
            const follow = routeChange.officialOp.op === 'unset'
            const verified = result !== false && saved && (follow ? actual === undefined
              : actual?.provider === routeChange.officialOp.value.provider && actual?.model === routeChange.officialOp.value.model)
            if (!verified) return wrote ? partialDraft() : t('route.saveFailed')
            wrote = true
          }
          if (routeChange?.effortChanged) {
            const workerNow = scopes.worker.getSnapshot()
            if (!writable(workerNow)) return wrote ? partialDraft() : t('route.readonly')
            const change = effortOp(WORKER.fields, routeChange.effort)
            let ok
            try { ok = await scopes.worker.mutate([change], revisions.worker) } catch (error) {
              return wrote ? partialDraft() : error?.message || t('route.saveFailed')
            }
            const stored = scopes.worker.getSnapshot().value
            if (ok === false || stored?.[WORKER.fields.effort] !== routeChange.effort) {
              return wrote ? partialDraft() : t('route.saveFailed')
            }
          }
          return null
        }
        const draftDefaultTools = [...allowedSetOf({ ...plugin.value, [ALLOW_KEY]: null }, catalog)]
        const draft = useConfigDraft({
          snapshot: globalConfig,
          revisions: { plugin: plugin.revision, worker: worker.revision, official: official?.revision ?? null },
          editable: pluginEditable,
          t,
          defaultTools: draftDefaultTools,
          resetToolsValue: draftDefaultTools,
          commit: commitDraft,
        })

        React.useEffect(() => {
          if (usingDirectory || !active) return undefined
          let live = true
          setCatalogError(null)
          Promise.resolve().then(() => {
            if (typeof loader.current !== 'function') throw new Error('model catalog loader unavailable')
            return loader.current()
          }).then(
            (response) => {
              if (!live) return
              if (response?.ok === true && Array.isArray(response.value?.groups)) {
                setFallbackGroups(response.value.groups)
                return
              }
              setCatalogError(t('route.catalogFailed'))
            },
            () => {
              if (live) setCatalogError(t('route.catalogFailed'))
            },
          )
          return () => {
            live = false
          }
        }, [active, usingDirectory])

        const runGlobal = async (operation, fallbackMessage, { reportError = true } = {}) => {
          if (!editing || globalBusy.current) return t('route.readonly')
          globalBusy.current = true
          setGlobalSaving(true)
          setSaveError(null)
          try {
            const failure = await operation()
            if (reportError) setSaveError(failure)
            return failure
          } catch (error) {
            const failure = error?.message || fallbackMessage
            if (reportError) setSaveError(failure)
            return failure
          } finally {
            globalBusy.current = false
            setGlobalSaving(false)
          }
        }

        const mutatePlugin = (
          operations, confirm = () => true, failure = t('route.saveFailed'), options,
        ) => runGlobal(async () => {
          const current = orch.getSnapshot()
          if (!writable(current)) return t('route.readonly')
          const result = await orch.mutate(operations(current.value), current.revision)
          return result !== false && confirm(orch.getSnapshot().value) ? null : failure
        }, failure, options)

        const saveField = (key, value, options) => {
          if (!pluginEditable || globalBusy.current) return t('route.readonly')
          const normalized = key === WORKER_AGENT_PRESET_KEY && typeof value === 'string' ? value.trim() : value
          return mutatePlugin(
            () => [{ op: 'set', path: [key], value: normalized }],
            (current) => key === WORKER_AGENT_PRESET_KEY
              ? workerAgentPresetOf(current) === normalized
              : key === 'workerFallbackRoutes' ? JSON.stringify(current?.[key]) === JSON.stringify(normalized)
                : current?.[key] === normalized,
            t('route.saveFailed'),
            options,
          )
        }

        const readGlobalConfig = () => {
          const value = orch.getSnapshot().value
          return createGlobalSnapshot(value, scopes.worker.getSnapshot().value,
            live?.catalog ?? catalogFor(value, rememberedCatalog.current), officialSnapshot(scopes.official))
        }
        const resetTools = () => pluginEditable && mutatePlugin(resetAllowOps)
        const saveTools = (tools) => pluginEditable &&
          mutatePlugin((value) => allowOps(tools, value, live?.catalog ?? catalogFor(value, rememberedCatalog.current)))
        const saveWorkerRoute = (route) => {
          if (!editing || globalBusy.current) return undefined
          return runGlobal(() => saveDefaultModel(scopes, route, t), t('route.saveFailed'))
        }
        const saveScenarioRouting = (nextEnabled, nextEntries) => mutatePlugin(() => [
          { op: 'set', path: ['scenarioRoutingEnabled'], value: nextEnabled },
          { op: 'set', path: ['scenarioRoutingEntries'], value: nextEntries },
        ], (current) => current?.scenarioRoutingEnabled === nextEnabled,
        t('route.saveFailed'), { reportError: false })

        const showLoading = catalogProblem === null && (
          groups === undefined || (usingDirectory && directoryState.loading && groups.length === 0)
        )
        return {
          worker, plugin, toolsValue, catalog, globalConfig, groups, catalogProblem, showLoading,
          modelsLoading: groups === undefined || showLoading,
          agentPresets: roster.presets,
          presetsFailed: roster.failed || presetsUnavailable,
          editing: editing && !draft.saving, pluginEditable: pluginEditable && !draft.saving, globalConfigReady,
          officialAvailable,
          saving: globalSaving || draft.saving,
          saveError,
          clearSaveError: () => setSaveError(null),
          globalBusy,
          mutatePlugin, saveField, readGlobalConfig, resetTools, saveTools, saveWorkerRoute,
          saveScenarioRouting, draft,
        }
      }

      /** Fill `{name}` placeholders in a dictionary template; unknown names stay literal. */
      function fillTemplate(template, values) {
        return typeof template === 'string'
          ? template.replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(values, name) ? String(values[name]) : match)
          : String(template)
      }
      // === [client-part: 09-plugin-page.js] ===

      // ---- Plugin detail page ----------------------------------------------------------------
      // The native plugin detail page renders this inline, so the page is a flowing column of
      // cards rather than a popover: it never positions itself, and every colour comes from the
      // host's `--dsw-alias-*` tokens so light and dark themes both read correctly.
      const pluginPageCardStyle = {
        boxSizing: 'border-box',
        display: 'grid',
        // One column pinned to the card's own width, so no long label or model name can widen
        // the card past the page and drag a horizontal scrollbar along with it.
        gridTemplateColumns: 'minmax(0, 1fr)',
        gap: '10px',
        padding: '14px 16px',
        borderRadius: '12px',
        border: subtleHairline,
        background: 'var(--dsw-alias-bg-layer-1, transparent)',
        color: 'var(--dsw-alias-label-primary, inherit)',
        minWidth: 0,
      }
      const pluginPageHeadingStyle = {
        display: 'flex',
        alignItems: 'baseline',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: '4px 10px',
        minWidth: 0,
        fontSize: '12px',
        fontWeight: 600,
        letterSpacing: '0.01em',
        color: 'var(--dsw-alias-label-primary, inherit)',
      }
      const pluginPageCaptionStyle = {
        ...hintStyle,
        fontSize: '11px',
        minWidth: 0,
      }
      const pluginPageHeaderStyle = {
        display: 'grid',
        gap: '4px',
        minWidth: 0,
        padding: '0 2px',
      }
      const pluginPageTitleStyle = {
        fontSize: '15px',
        fontWeight: 600,
        letterSpacing: '-0.01em',
        lineHeight: 1.3,
        color: 'var(--dsw-alias-label-primary, inherit)',
        minWidth: 0,
      }
      const pluginPageSaveStyle = (highlighted, saving) => ({
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        minHeight: '28px', padding: '4px 12px', borderRadius: '8px',
        border: highlighted
          ? '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 42%, transparent)'
          : subtleHairline,
        background: highlighted
          ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 16%, transparent)'
          : 'var(--dsw-alias-fill-tertiary, transparent)',
        color: highlighted
          ? 'var(--dsw-alias-label-primary, inherit)'
          : 'var(--dsw-alias-label-tertiary, inherit)',
        fontSize: '12px', fontWeight: 600, lineHeight: 1.2,
        cursor: highlighted && !saving ? 'pointer' : 'default',
        opacity: highlighted ? (saving ? 0.7 : 1) : 0.55,
      })

      /**
       * One Bento card of the plugin page: a heading, an optional caption and its children.
       * @param {{ section: string, title: string, note?: string, children: unknown }} props
       */
      function PluginPageCard({ section, title, note, children }) {
        const [detailMode] = useDetailMode()
        const described = typeof note === 'string' && note.trim() !== ''
        return h(
          'section',
          {
            'data-section': section,
            className: 'dsh-orch-page-card',
            style: pluginPageCardStyle,
          },
          h(
            'div',
            { style: pluginPageHeadingStyle },
            h(
              'span',
              { style: { minWidth: 0, overflowWrap: 'anywhere', display: 'flex', alignItems: 'center', gap: '6px' } },
              title,
              described && detailMode === 'tooltip' ? h(HintTooltip, { text: note, label: title }) : null,
            ),
          ),
          described && detailMode === 'expanded' ? h(FormattedHint, { text: note }) : null,
          children,
        )
      }

      /**
       * The plugin page's Allowed Tools block: the same whitelist logic as the conversation
       * column (`toolListOf` / `allowedSetOf` / `filterTools` / `allowOps` / `resetAllowOps`
       * and the read-only Team suppression), laid out as a multi-column grid instead of a
       * scrolling 232px column. It has no session switch and no "more" button: this page only
       * edits the global configuration.
       *
       * @param {{ t: (key: string) => string, config: object, pluginValue: object, catalog: string[],
       *   editable: boolean, saving: boolean, saveTools: (tools: string[]) => unknown,
       *   resetTools: () => unknown }} props
       */
      function PluginAllowedToolsPanel({ t, config, pluginValue, catalog, editable, saving, saveTools, resetTools }) {
        const [showOrigins, setShowOrigins] = useOrigins()
        const origins = originMap(pluginValue, showOrigins)
        const view = useAllowedToolsEditor({ config, pluginValue, catalog, saveTools })
        const filtered = String(view.query ?? '').trim() !== ''
        const countText = fillTemplate(
          t(filtered ? 'pluginPage.toolsFiltered' : 'pluginPage.toolsCount'),
          { allowed: view.allowed.size, visible: view.visible.length, total: view.names.length },
        )
        return h(
          'div',
          {
            'data-panel': 'plugin-allowed-tools',
            style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '8px', minWidth: 0 },
          },
          h(
            'div',
            { style: { ...headingRowStyle, flexWrap: 'wrap', gap: '4px 10px' } },
            renderAllowedToolsTitle({ t, detailMode: view.detailMode,
              style: { fontWeight: 600, minWidth: 0, display: 'flex', alignItems: 'center', gap: '6px' } }),
            h('span', {
              'data-tools-count': 'true',
              'aria-live': 'polite',
              style: { ...pluginPageCaptionStyle, flex: '1 1 auto', textAlign: 'right' },
            }, countText),
            renderAllowedToolsReset({ t, editable, resetTools, action: 'reset-allowed-tools' }),
          ),
          originToggle(t, showOrigins, setShowOrigins),
          renderAllowedToolsSearch({ t, query: view.query, setQuery: view.setQuery, searchName: 'plugin-allowed-tools' }),
          h(
            'div',
            {
              className: 'dsh-orch-page-tools',
              style: showOrigins ? { gridTemplateColumns: 'minmax(0, 1fr)' } : undefined,
              role: 'group',
              'aria-label': t('allowed.title'),
            },
            renderAllowedToolList({ view, editable, showOrigins, origins, t }),
          ),
          renderAllowedToolsFooter({ t, detailMode: view.detailMode }),
          h('div', {
            'aria-live': 'polite',
            'data-save-status': saving ? 'saving' : 'idle',
            style: pluginPageCaptionStyle,
          }, saving ? t('pluginPage.toolsSaving') : ''),
        )
      }

      /**
       * The inline global-configuration page behind `plugins.bundle.config` and
       * `plugins.row.config`. It edits global fields only: the three backend-owned
       * fields (`superviseEnabled`, `superviseNotifyOnNoProgress`, `restoreTodoOnSupervision`)
       * have no control here, and the advanced switches are
       * laid out inline instead of behind the conversation panel's "more" dialog.
       *
       * There is no session in this surface: mounting loads the model catalog and the agent
       * preset roster through the shared hook and degrades to a visible hint when either fails.
       *
       * @param {{ t: (key: string) => string, scopes: { worker: object, orch: object }, orch: object,
       *   loadCatalog?: () => Promise<unknown>, loadAgentPresets?: () => Promise<unknown> }} props
       */
      function PluginSettingsPage({ t, scopes, orch, loadCatalog, loadAgentPresets }) {
        const [detailMode] = useDetailMode()
        const [scenarioModalOpen, setScenarioModalOpen] = React.useState(false)
        const scenarioTrigger = React.useRef(null)
        const scenarioOverlay = React.useRef(null)
        const scenarioDialog = React.useRef(null)
        const scenarioList = React.useRef(null)
        const workerList = React.useRef(null)
        const global = useGlobalSettings({
          t, scopes, orch, loadCatalog, loadAgentPresets, active: true,
        })
        const {
          worker, plugin, catalog, groups, catalogProblem, showLoading,
          modelsLoading, agentPresets, presetsFailed, pluginEditable, globalConfigReady, saving,
          saveError, officialAvailable,
        } = global
        const draft = global.draft
        const config = draft.preview
        const saveField = (key, value) => draft.stageField(key, value)
        const saveTools = (tools) => draft.stageTools(tools)
        const resetTools = () => draft.stageResetTools()

        React.useEffect(() => {
          ensurePluginPageStyles(scenarioTrigger.current)
        }, [])

        const closeScenarioModal = () => {
          setScenarioModalOpen(false)
          scenarioTrigger.current?.focus?.({ preventScroll: true })
        }
        // The modal is a body portal, so it needs its own dismissal: Escape first, then a
        // pointer press outside of it. An open model list inside the modal keeps Escape.
        React.useEffect(() => {
          const doc = docOf(scenarioTrigger.current)
          if (!scenarioModalOpen || !doc) return undefined
          const outside = (event) => {
            const target = event.target
            // A CustomSelect list is portalled to the body: pressing one of its options is a
            // press inside this page's modal, not an outside press.
            if (target?.closest?.(CUSTOM_SELECT_SELECTOR)) return
            if (contains(scenarioTrigger, target) || contains(scenarioDialog, target) ||
                contains(scenarioOverlay, target) || contains(scenarioList, target)) return
            // A hint bubble is portalled to the body, so pressing inside it is not "outside".
            if (target?.closest?.(HINT_TOOLTIP_SELECTOR)) return
            closeScenarioModal()
          }
          const escape = (event) => {
            if (event.key !== 'Escape' || scenarioList.current || scenarioDialog.current?.querySelector?.('[data-list="scenario-library"]')) return
            // An open CustomSelect owns Escape and closes itself.
            if (event.target?.closest?.(CUSTOM_SELECT_SELECTOR)) return
            // An open hint bubble owns Escape and closes itself.
            if (openHintTooltips > 0) return
            event.preventDefault()
            event.stopPropagation()
            closeScenarioModal()
          }
          doc?.addEventListener?.('pointerdown', outside, true)
          doc?.addEventListener?.('keydown', escape, true)
          return () => {
            doc?.removeEventListener?.('pointerdown', outside, true)
            doc?.removeEventListener?.('keydown', escape, true)
          }
        }, [scenarioModalOpen])

        const scenarioRouting = useScenarioModelRouting({
          scopeKey: 'global',
          enabled: config.scenarioRoutingEnabled,
          entries: config.scenarioRoutingEntries,
          workerRoute: config.workerRoute,
          editable: pluginEditable,
          onSave: (nextEnabled, nextEntries) => draft.stageScenarioRouting(nextEnabled, nextEntries),
          t,
        })
        const readonly = !writable(worker) || !writable(plugin) || !officialAvailable
        const pageHasInvalid = Object.keys(draft.validationErrors).length > 0
        const pageHighlighted = (draft.dirty || pageHasInvalid) && pluginEditable
        const pageCanSave = pageHighlighted && !draft.saving
        const draftProblem = draft.problem || draft.conflict || Object.values(draft.validationErrors).find(Boolean) || saveError

        return h(
          'div',
          {
            className: 'dsh-orch-page',
            'data-panel': 'orchestrator-plugin-settings',
            'data-scope': 'global',
          },
          h(
            'header',
            { style: pluginPageHeaderStyle },
            h(
              'div',
              {
                style: {
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  flexWrap: 'wrap', gap: '6px 12px', minWidth: 0,
                },
              },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
                h('div', { style: pluginPageTitleStyle }, t('pluginPage.title')),
                // One trigger for the whole header: both notes are sentences, so the formatter
                // lays them out as two lines inside a single bubble instead of two crowded `?`.
                detailMode === 'tooltip'
                  ? h(HintTooltip, {
                    text: `${t('pluginPage.subtitle')} ${t('pluginPage.scopeNote')}`,
                    label: t('pluginPage.title'),
                  })
                  : null,
              ),
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                h(
                  'button',
                  {
                    type: 'button', className: 'dsh-orch-page-save', 'data-action': 'plugin-page-save',
                    'aria-label': t('pluginPage.save'), title: t('pluginPage.save'),
                    'data-state': draft.saving ? 'saving' : pageHighlighted ? 'dirty' : 'clean',
                    disabled: !pageCanSave,
                    style: pluginPageSaveStyle(pageHighlighted, draft.saving),
                    onClick: () => {
                      const pending = scenarioRouting?.settle?.()
                      void (pending ? Promise.resolve(pending).then(() => draft.flush()) : draft.flush())
                    },
                  },
                  draft.saving ? t('pluginPage.saving') : t('pluginPage.save'),
                ),
                h(DetailModeToggle, { t }),
              ),
            ),
            detailMode === 'expanded' ? h(FormattedHint, { text: t('pluginPage.subtitle') }) : null,
            detailMode === 'expanded'
              ? h('div', { 'data-note': 'scope' }, h(FormattedHint, { text: t('pluginPage.scopeNote'), style: { fontSize: '11px' } }))
              : null,
          ),
          !globalConfigReady ? h('div', { style: hintStyle, role: 'status' }, t('pluginPage.loading')) : null,
          h(
            PluginPageCard,
            { section: 'master', title: t('pluginPage.section.master') },
            h(SettingSwitch, {
              field: 'enabled',
              checked: config.enabled,
              disabled: !pluginEditable,
              onChange: (checked) => saveField('enabled', checked),
              label: t('route.enable'),
              hint: t('route.enableNote'),
            }),
          ),
          h(
            PluginPageCard,
            // The row hides its own label, so the card carries the note that would otherwise
            // have had no entry point in the tooltip and expanded modes.
            { section: 'worker', title: t('pluginPage.section.worker'), note: t('route.note') },
            h(RouteRow, {
              key: 'worker:global',
              // The card already shows this title; the row keeps the label for its aria-labels.
              label: t('route.worker'),
              hideLabel: true,
              route: fromSessionRoute(config.workerRoute),
              unsetLabel: t('route.follow'),
              groups: groups ?? [],
              disabled: !writable(worker) || !pluginEditable || groups === undefined || showLoading ||
                !officialAvailable,
              listRef: workerList,
              onChange: (route) => draft.stageWorkerRoute(route),
              agentPreset: config.workerAgentPreset ?? '',
              agentPresets,
              agentPresetDisabled: !pluginEditable,
              onAgentPresetChange: (value) => draft.stageField(WORKER_AGENT_PRESET_KEY, value),
              forkConflict: config.delegateInheritContextEnabled === true &&
                isIndependentAgentPreset(config.workerAgentPreset),
              t,
            }),
            showLoading ? h('div', { style: hintStyle }, t('pluginPage.catalogLoading')) : null,
          ),
          h(
            PluginPageCard,
            { section: 'scenario', title: t('pluginPage.section.scenario') },
            h(ScenarioRoutingSection, {
              routing: scenarioRouting,
              groups: groups ?? [],
              agentPresets,
              defaultAgentPreset: config.workerAgentPreset ?? '',
              sessionEnabled: false,
              manageTrigger: scenarioTrigger,
              modalOpen: scenarioModalOpen,
              onManage: () => setScenarioModalOpen(true),
              t,
            }),
          ),
          h(
            PluginPageCard,
            { section: 'supervise', title: t('pluginPage.section.supervise') },
            h(
              'div',
              {
                'data-section': 'supervise-settings',
                className: 'dsh-orch-page-grid',
              },
              h(SuperviseIntervalField, { key: 'interval:global', config, editable: pluginEditable, saveField, t,
                onValidityChange: (message) => draft.setFieldInvalid('superviseIntervalSeconds', message),
                onResetField: draft.resetField }),
              h(SuperviseCountField, { key: 'count:global', config, editable: pluginEditable, saveField, t,
                onValidityChange: (message) => draft.setFieldInvalid('superviseMaxNoticesPerChild', message),
                onResetField: draft.resetField }),
              h(SuperviseReasoningField, { key: 'reasoning:global', config, editable: pluginEditable, saveField, t,
                onValidityChange: (message) => draft.setFieldInvalid('superviseReasoningSummaryMaxTokens', message),
                onResetField: draft.resetField }),
            ),
          ),
          h(
            PluginPageCard,
            {
              section: 'advanced',
              title: t('pluginPage.section.advanced'),
              note: t('pluginPage.advancedHint'),
            },
            h(
              'div',
              { 'data-section': 'advanced-switches', className: 'dsh-orch-page-switches' },
              moreFields.map(([field, prefix]) => h(SettingSwitch, {
                key: field,
                badge: prefix === 'collaboration'
                  ? t('collaboration.badge')
                  : prefix === 'immediateConfigApply' && config[field] === true
                    ? t('immediateConfigApply.badge')
                    : null,
                field,
                checked: config[field] === true,
                disabled: !pluginEditable,
                onChange: (checked) => saveField(field, checked),
                label: t(`${prefix}.label`),
                hint: t(`${prefix}.hint`),
              })),
              h(ReuseSettings, { config, editable: pluginEditable, saveField, t,
                onValidityChange: (message) => draft.setFieldInvalid('childIdleTimeoutMinutes', message) }),
            ),
          ),
          h(
            PluginPageCard,
            { section: 'allowed-tools', title: t('pluginPage.section.tools') },
            h(PluginAllowedToolsPanel, {
              t,
              config,
              pluginValue: global.toolsValue,
              catalog,
              editable: pluginEditable,
              saving,
              saveTools,
              resetTools,
            }),
          ),
          catalogProblem ? h('div', { style: alertStyle, role: 'alert' }, catalogProblem) : null,
          presetsFailed ? h('div', { style: hintStyle, role: 'status' }, t('pluginPage.presetsFailed')) : null,
          draftProblem ? h('div', { style: alertStyle, role: 'alert' }, draftProblem) : null,
          readonly ? h('div', { style: hintStyle }, t('pluginPage.readonly')) : null,
          scenarioModalOpen
            ? h(ScenarioRoutingModal, {
                anchor: scenarioTrigger.current, config, saveField, saveError: draftProblem,
                overlayRef: scenarioOverlay,
                dialogRef: scenarioDialog,
                onClose: closeScenarioModal,
                routing: scenarioRouting,
                groups: groups ?? [],
                modelsLoading,
                scenarioList,
                agentPresets,
                delegateInheritContextEnabled: config.delegateInheritContextEnabled === true,
                sessionEnabled: false,
                t,
              })
            : null,
        )
      }

      /**
       * The slot component both plugin config slots register. The host renders it twice: a
       * one-line summary under the plugin description (`view === 'summary'`) and the full
       * inline settings page (`view === 'page'`, the default).
       * @param {{ view?: 'summary' | 'page', t: (key: string) => string }} props
       * @returns {string | object} The summary text, or the settings page element.
       */
      function PluginSettingsSlot(props) {
        return props?.view === 'summary' ? props.t('pluginPage.summary') : h(PluginSettingsPage, props)
      }

      /** Service names, not package names: these are the `ctx.*` members used below. */
      const inject = ['slots', 'locale', 'remote', 'remote:session', 'configForms']

      /** Fallback priorities for the single-winner keyed activity-details slot; 0 stays free for other plugins. */
      const GOVERNANCE_DETAILS_FALLBACK_PRIORITIES = Object.freeze([10, 20, 30, 50, 100])

      /**
       * Register an optional keyed slot component, stepping through fallback priorities when a priority is taken.
       * @param {{ register: (options: object, component: unknown) => unknown }} slots Host slot registry.
       * @param {object} options Slot registration options without `priority`.
       * @param {unknown} component Slot component.
       * @returns {unknown} Disposer from the winning registration, or a no-op when every fallback is taken.
       */
      function registerOptionalKeyedSlot(slots, options, component) {
        for (const priority of GOVERNANCE_DETAILS_FALLBACK_PRIORITIES) {
          try {
            return slots.register({ ...options, priority }, component)
          } catch {
            // Another plugin holds this priority; try the next fallback.
          }
        }
        return () => {}
      }

      function apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'orchestrator: dictionaries')
        const sessionRemote = mountSessionRemote(ctx)
        ctx.effect(() => sessionRemote.dispose, 'orchestrator: session tools Remote')
        // Sync the browser's resolved active language to the host plugin so system/auto locale tracks live.
        ctx.effect(() => {
          let sent
          let disposed = false
          const sync = () => {
            if (disposed) return
            const active = ctx.locale?.getSnapshot?.()?.active
            if (typeof active !== 'string' || active.trim() === '' || active === sent) return
            sent = active
            void sessionRemote.call(CLIENT_LOCALE_METHOD, active).catch(() => {
              if (sent === active) sent = undefined
            })
          }
          const unsubscribe = typeof ctx.locale?.subscribe === 'function' ? ctx.locale.subscribe(sync) : undefined
          sync()
          return () => {
            disposed = true
            unsubscribe?.()
          }
        }, 'orchestrator: browser locale sync')
        const digest = mountDigestSidebar(ctx)
        const scopes = { worker: ctx.configForms.get(WORKER.ns), orch: ctx.configForms.get(NS) }
        try { scopes.official = ctx.configForms.get('subagent-model-selection-settings') } catch { /* Optional form. */ }
        const settingsEvent = 'settings/document-updated'
        scopes.toolCatalog = liveReader(ctx, () => sessionRemote.call('getToolCatalog'), [settingsEvent])
        const governance = liveReader(ctx, id => sessionRemote.call('getSessionGovernance', id),
          [settingsEvent, 'api-session/added', 'api-session/removed', 'api-session/activity', 'api-session/status'])
        // DSH 0.3.x exposes the model catalog as remote.models.catalog().
        const loadCatalog = async () => {
          let models
          try {
            models = ctx.get?.('remote:models') ?? ctx.remote.models
          } catch {
            // Older Cordis contexts can reject a lookup of an undeclared namespace.
          }
          if (typeof models?.catalog !== 'function') throw new Error('remote.models.catalog is unavailable')
          return models.catalog()
        }
        const loadAgentPresets = () => {
          try {
            const remotePresets = typeof ctx.get === 'function'
              ? (ctx.get('remote:agentPresets') ?? ctx.remote?.agentPresets)
              : ctx.remote?.agentPresets
            if (typeof remotePresets?.list !== 'function') {
              return Promise.resolve({ ok: true, value: { presets: [] } })
            }
            return Promise.resolve(remotePresets.list())
          } catch {
            return Promise.resolve({ ok: true, value: { presets: [] } })
          }
        }
        ctx.slots.inject('conversation.input.right', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.right',
              id: 'orchestrator-route-picker',
              order: 11,
              locale: NS,
              inject: (sessionId) => ({
                scopes,
                orch: scopes.orch,
                loadCatalog,
                loadAgentPresets,
                sessionId,
                sessionRemote,
                digest,
                // Cordis property access can throw for undeclared services.
                modelDirectories: typeof ctx.get === 'function' ? ctx.get('modelDirectories') : ctx.modelDirectories,
              }),
            },
            RoutePicker,
          ),
        )
        // The plugin detail page has no session: both config slots get the global scopes, the
        // model catalog and the preset roster, and the component mounts them on its own.
        const pluginPageInject = () => ({
          scopes,
          orch: scopes.orch,
          loadCatalog,
          loadAgentPresets,
        })
        for (const [name, key] of [
          ['plugins.bundle.config', PACKAGE_NAME],
          ['plugins.row.config', ROW_CONFIG_KEY],
        ]) {
          ctx.slots.inject(name, () =>
            ctx.slots.register(
              { name, key, locale: NS, inject: pluginPageInject },
              PluginSettingsSlot,
            ),
          )
        }
        const governanceInject = sessionId => ({ sessionId, governance })
        ctx.slots.inject('conversation.session.panel.activity.item.details', () =>
          registerOptionalKeyedSlot(ctx.slots, {
            name: 'conversation.session.panel.activity.item.details',
            key: 'subagents',
            locale: NS,
            inject: governanceInject,
          }, GovernanceDetails))
        ctx.slots.inject('conversation.session.panel.environment.row', () =>
          ctx.slots.register({
            name: 'conversation.session.panel.environment.row',
            id: 'orchestrator-governance',
            order: 20,
            locale: NS,
            inject: governanceInject,
          }, GovernanceRow))
      }

      exports.apply = apply
      exports.inject = inject
      // Pure helpers, exposed so they can be tested without a browser.
      exports.__test = {
        docOf, winOf,
        get DIGEST_REMOTE_DESCRIPTORS() { return DIGEST_REMOTE_DESCRIPTORS },
        mergeDigestItems, filterDigestItems, groupDigestItems, groupDigestChains, DigestMarkdown, digestFileAddress, openDigestFile, registerDigestTabs,
        watchDigest, mountDigestRemote, mountDigestSidebar,
        DigestGuide, DigestSidebarBody,
        // Detail description modes: module state, the formatter and the bubble.
        DETAIL_MODES,
        DETAIL_MODE_STORAGE_KEY,
        DETAIL_MODE_DEFAULT,
        HINT_TOOLTIP_ATTR,
        HINT_CLOSE_GRACE_MS,
        HINT_TOOLTIP_MAX_WIDTH,
        splitHintSentences,
        hintTooltipPlacement,
        hintBubbleStyleOf,
        useDetailMode,
        setDetailMode,
        resetDetailModeForTest,
        FormattedHint,
        HintTooltip,
        DetailModeToggle,
        WORKER,
        INTERVAL,
        DEFAULT_ALLOWED_TOOLS,
        NATIVE_TEAM_TOOLS,
        ALLOW_KEY,
        CATALOG_KEY,
        namesOf,
        catalogOf,
        catalogFor,
        toolListOf,
        popupPlacement,
        dropdownStyleOf,
        HOVER_DETAIL_DELAY_MS,
        isTextTruncated,
        horizontalTooltipPlacement,
        horizontalTooltipStyleOf,
        dropdownStyle,
        panelStyle,
        panelStyleOf,
        panelRoom,
        panelPlacement,
        panelColumnStyle,
        allowedColumnStyle,
        allowedListBoxStyle,
        allowedListStyle,
        RouteRow,
        allowedSetOf,
        filterTools,
        allowOps,
        resetAllowOps,
        EnableSwitch,
        SettingSwitch,
        INHERIT_AGENT_PRESET_SENTINEL,
        WORKER_AGENT_PRESET_KEY,
        MOTION_STYLE_ID,
        MOTION_CSS,
        workerAgentPresetOf,
        isPtcPreset,
        isIndependentAgentPreset,
        normalizeAgentPresets,
        PtcBadge,
        AgentPresetSelect,
        CustomSelect,
        customSelectListStyleOf,
        MoreSettingsPanel,
        ReuseSettings,
        behaviorSummary,
        ScenarioRoutingSection,
        ScenarioRoutingModal,
        SessionClearConfirmDialog,
        scenarioEntriesOf,
        expandedPanelWidth,
        useScenarioModelRouting,
        ScenarioPicker,
        CustomScenarioInput,
        moreOverlayStyle,
        morePanelStyle,
        workspacePresets,
        AllowedToolsPanel,
        createGlobalSnapshot,
        createSessionToolsDescriptors,
        mountSessionRemote,
        RoutePicker,
        routeKey,
        parseRouteKey,
        routeOf,
        routeOps,
        effortOp,
        findModel,
        filterGroups,
        countModels,
        saveRoute,
        intervalOf,
        parseInterval,
        SuperviseIntervalField,
        PATROL_COUNT,
        patrolCountOf,
        unlimitedOf,
        parsePatrolCount,
        SuperviseCountField,
        REASONING_SUMMARY,
        reasoningSummaryEnabledOf,
        reasoningSummaryMaxTokensOf,
        parseReasoningSummaryMaxTokens,
        SuperviseReasoningField,
        // Plugin detail page: the shared global chain and the inline settings surface.
        PACKAGE_NAME,
        ROW_CONFIG_KEY,
        NS,
        zh,
        en,
        PLUGIN_PAGE_STYLE_ID,
        PLUGIN_PAGE_CSS,
        moreFields,
        fillTemplate,
        injectStyleSheet,
        ensurePluginPageStyles,
        useAgentPresetRoster,
        useGlobalSettings,
        PluginPageCard,
        PluginAllowedToolsPanel,
        PluginSettingsPage,
        PluginSettingsSlot,
        useConfigDraft,
        globalDraftOps,
        globalDraftPatchPersisted,
        globalDraftRouteChange,
      }
      // === [client-part: 10-digest-sidebar.js] ===
      const DIGEST_NAMESPACE = 'orchestratorDigest'
      const DIGEST_KIND = 'orchestrator-digest'
      const DIGEST_ID = `${PACKAGE_NAME}/digest-sidebar`
      const DIGEST_REMOTE_PACKAGE = `${PACKAGE_NAME}/digest`
      const DIGEST_FILE_ADDRESS_PREFIX = 'dsh-resource://file/'
      const DIGEST_KINDS = ['user', 'delegate', 'orchestrate']
      const DIGEST_REMOTE_DESCRIPTORS = [digestDescriptor('listDigest', 'List'), digestDescriptor('getDigestDetail', 'Detail')]

      function digestString(value, name) {
        if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${name} must be a non-empty string`)
        return value
      }
      function digestInteger(value, name) {
        if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative integer`)
        return value
      }
      function digestRecord(value, keys) {
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
          throw new TypeError(`expected record with fields ${keys.join(', ')}`)
        }
      }
      function parseDigestItem(item) {
        digestString(item?.id, 'id')
        digestInteger(item.seq, 'seq')
        if (item.turn != null) digestInteger(item.turn, 'turn')
        if (!DIGEST_KINDS.includes(item.kind) || (item.timestampMs != null && !Number.isFinite(item.timestampMs)) ||
            !['title', 'subtitle', 'preview', 'replyPreview'].every(key => typeof item[key] === 'string')) {
          throw new TypeError('Invalid digest item')
        }
      }

      /** Build a strict direct method descriptor with one JSON request object. @returns {object} */
      function digestDescriptor(method, type) {
        const codec = (suffix, parse) => ({ mode: 'strict', typeSymbol: `OrchestratorDigest${type}${suffix}`, create: () => ({ parse }) })
        const detail = type === 'Detail'
        const input = codec('Input', value => {
          digestString(value?.sessionId, 'sessionId')
          const keys = detail ? ['sessionId', 'itemId'] : value.afterSeq === undefined ? ['sessionId'] : ['sessionId', 'afterSeq']
          digestRecord(value, keys)
          if (detail) digestString(value.itemId, 'itemId')
          if (!detail && value.afterSeq !== undefined) digestInteger(value.afterSeq, 'afterSeq')
          return value
        })
        const result = codec('Result', value => {
          if (value?.ok === false && typeof value.error === 'string') return value
          if (value?.ok !== true) throw new TypeError('Invalid digest result')
          if (detail) {
            parseDigestItem(value.item)
            if (typeof value.item.sourceText !== 'string' || typeof value.item.replyText !== 'string') throw new TypeError('Invalid digest detail')
          } else {
            digestString(value.sessionId, 'sessionId')
            digestInteger(value.headSeq, 'headSeq')
            if (typeof value.hasOrchestrateSource !== 'boolean' || !Array.isArray(value.items)) throw new TypeError('Invalid digest index')
            value.items.forEach(parseDigestItem)
          }
          return value
        })
        return { id: `${DIGEST_NAMESPACE}.${method}`, service: DIGEST_NAMESPACE, namespace: DIGEST_NAMESPACE, method,
          invocation: { kind: 'direct' }, parameters: [{ name: 'input', wire: 'input', source: 'json', codec: input }], result }
      }

      /** Mount and observe the independent digest Remote. @returns {object} */
      function mountDigestRemote(ctx) {
        let stopped = false, service, unmount, injectFiber, closing, resolveReady, rejectReady, injectTimeout
        const unavailable = () => new Error('Digest Remote is unavailable')
        const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
        const setup = Promise.resolve().then(async () => {
          if (stopped || typeof ctx.remote?.$mount !== 'function') throw unavailable()
          unmount = await ctx.remote.$mount({ package: DIGEST_REMOTE_PACKAGE, descriptors: DIGEST_REMOTE_DESCRIPTORS })
          if (typeof unmount !== 'function') throw unavailable()
          if (stopped) return
          const serviceKey = `remote:${DIGEST_NAMESPACE}`
          if (typeof ctx.inject !== 'function') {
            service = typeof ctx.get === 'function' ? ctx.get(serviceKey) : ctx.remote?.[DIGEST_NAMESPACE]
            if (!service) throw unavailable()
            resolveReady()
            return
          }
          injectTimeout = setTimeout(() => rejectReady(unavailable()), 5000)
          injectFiber = ctx.inject([serviceKey], scoped => {
            if (stopped) return
            try {
              const injected = scoped.remote[DIGEST_NAMESPACE]
              if (!injected) throw unavailable()
              scoped.on('dispose', () => { if (service === injected) service = undefined })
              service = injected
              void activation.then(resolveReady, rejectReady)
            } catch (error) { rejectReady(error) }
          })
        })
        const activation = setup.then(() => injectFiber)
        void activation.catch(rejectReady)
        void ready.then(() => clearTimeout(injectTimeout), () => dispose().catch(() => {}))
        async function dispose() {
          if (closing) return closing
          stopped = true
          service = undefined
          clearTimeout(injectTimeout)
          rejectReady(unavailable())
          closing = setup.catch(() => {}).then(async () => {
            try { await injectFiber?.dispose?.() } finally { if (typeof unmount === 'function') await unmount() }
          })
          return closing
        }
        return {
          async call(method, input) {
            await ready
            if (typeof service?.[method] !== 'function') throw unavailable()
            const response = await service[method](input)
            if (response?.ok !== true) throw response?.error ?? new Error('Digest Remote call failed')
            if (response.value?.ok === false) throw new Error(response.value.error)
            const value = response.value
            const matches = method === 'listDigest' ? value.sessionId === input.sessionId : value.item?.id === input.itemId
            if (!matches) throw new Error('Digest Remote returned a different response')
            return value
          },
          dispose,
        }
      }

      /** Register the tab implementation and close open tabs before unregistering. @returns {Function} */
      function registerDigestTabs(ctx, scope, call) {
        const { sidebarRightTabs, sidebarRight } = scope
        const t = ctx.locale.bind?.(NS) ?? (key => en[key])
        const title = () => t('digest.title')
        const unregister = sidebarRightTabs.register({ id: DIGEST_ID, kind: DIGEST_KIND, title, priority: 'extension', keepMounted: true,
          guide: [{ id: DIGEST_KIND, kind: DIGEST_KIND, order: 60, title, description: () => t('digest.description') }] })
        const releases = [
          ['sidebar.right.pane.tab', DigestSidebarBody],
          ['sidebar.right.pane.tab.title', DigestSidebarTitle],
        ].map(([name, component]) => ctx.slots.inject(name, () => ctx.slots.register({
          name, key: DIGEST_ID, locale: NS, inject: sessionId => ({
            sessionId, call,
            openFile: (path, options) => openDigestFile(ctx, sidebarRight, sessionId, path, options),
          }),
        }, component)))
        return () => {
          const tabs = sidebarRight.openTabs
          for (const tab of [...(tabs?.getSnapshot?.() ?? tabs ?? [])]) {
            if (tab.kind === DIGEST_KIND) sidebarRight.closeIn(tab.sessionId, tab.tabId)
          }
          unregister()
          for (const release of releases) release()
        }
      }
      function isWindowsPath(value) {
        return /^[A-Za-z]:[/\\]/.test(value) || value.startsWith('\\\\')
      }
      function resolveDigestPath(cwd, filePath) {
        if (filePath.startsWith('/') || isWindowsPath(filePath)) return filePath
        if (!cwd) return filePath
        const separator = isWindowsPath(cwd) && cwd.includes('\\') ? '\\' : '/'
        return `${cwd.replace(/[/\\]+$/, '')}${separator}${filePath.replace(/^(?:\.?[/\\])+/, '')}`
      }
      function encodeAddressSegment(segment) {
        return encodeURIComponent(segment).replace(/%3A/gi, ':')
      }
      /** Build a DSH session file resource URI matching @deepseek-ai/dsh-util-workspace-path. @returns {string} */
      function digestFileAddress(sessionId, cwd, filePath) {
        const resolved = resolveDigestPath(cwd, filePath)
        const normalized = resolved.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
        const encodedPath = normalized.split('/').map(encodeAddressSegment).join('/')
        return `${DIGEST_FILE_ADDRESS_PREFIX}session/${encodeAddressSegment(sessionId)}/${encodedPath}`
      }
      function openDigestFile(ctx, sidebarRight, sessionId, path, options) {
        const session = ctx.sessions?.binding?.(sessionId)?.session
        if (!session || typeof sidebarRight?.openResource !== 'function') return
        const address = digestFileAddress(sessionId, session.workingDirectory?.(), path)
        if (options?.line === undefined) sidebarRight.openResource(address)
        else sidebarRight.openResource(address, { params: { line: options.line } })
      }

      /** Follow component enable changes and publish its optional settings action. @returns {object | undefined} */
      function mountDigestSidebar(ctx) {
        if (typeof ctx.inject !== 'function') return undefined
        const listeners = new Set()
        let open, cleanup, fiber
        const publish = value => { open = value; for (const listener of listeners) listener() }
        const connect = scope => {
          const remote = mountDigestRemote(ctx)
          let release, disposed = false, version = 0
          const disable = () => {
            release?.()
            release = undefined
            publish(undefined)
          }
          const syncEnabled = async () => {
            const current = ++version
            let manager
            try { manager = ctx.get?.('remote:pluginManager') ?? ctx.remote?.pluginManager } catch { manager = undefined }
            let enabled = true
            if (typeof manager?.listPlugins === 'function') {
              try {
                const response = await manager.listPlugins()
                if (response?.ok === false) return
                const rows = response?.value ?? response
                if (Array.isArray(rows)) enabled = rows.find(row => row.moduleName === `${PACKAGE_NAME}/digest`)?.enabled !== false
              } catch { return }
            }
            if (disposed || current !== version) return
            if (!enabled) return disable()
            if (release) return
            release = registerDigestTabs(ctx, scope, remote.call)
            if (scope.sidebarRight.openTab) publish(() => scope.sidebarRight.openTab(DIGEST_KIND))
          }
          const changed = ctx.remote?.$on?.('plugin-manager/changed', syncEnabled)
          const reset = ctx.on?.('connection/reset', syncEnabled)
          const dispose = () => {
            if (disposed) return
            disposed = true; disable(); changed?.(); reset?.()
            return remote.dispose()
          }
          cleanup = dispose
          scope.on?.('dispose', dispose)
          void syncEnabled()
        }
        try { fiber = ctx.inject(['sidebarRightTabs', 'sidebarRight'], connect) } catch { return undefined }
        ctx.effect(() => async () => { await cleanup?.(); await fiber?.dispose?.() }, 'orchestrator: digest sidebar')
        return {
          read: () => open,
          subscribe(_key, notify) { listeners.add(notify); notify(); return () => listeners.delete(notify) },
        }
      }

      /** Merge new rows and revised previews by stable id. @returns {object[]} */
      function mergeDigestItems(items, incoming) {
        if (!incoming.length) return items
        const merged = new Map(items.map(item => [item.id, item]))
        for (const item of incoming) merged.set(item.id, item)
        return [...merged.values()]
      }
      /** Search all visible text and calculate counts for each kind. @returns {object} */
      function filterDigestItems(items, query, kind, newest) {
        const term = query.trim().toLowerCase()
        const counts = { all: 0, user: 0, delegate: 0, orchestrate: 0 }, visible = []
        for (const item of items) {
          if (!DIGEST_KINDS.includes(item.kind)) continue
          if (term && ![item.title, item.subtitle, item.childId, item.batchId, item.preview, item.replyPreview].some(value => value?.toLowerCase().includes(term))) continue
          counts.all++; counts[item.kind]++
          if (kind === 'all' || kind === item.kind) visible.push(item)
        }
        visible.sort((a, b) => newest ? b.seq - a.seq : a.seq - b.seq)
        return { visible, counts }
      }
      function groupDigestItems(items) {
        const groups = []
        const turns = new Map()
        for (const item of items) {
          if (item.kind === 'orchestrate' || item.turn == null) {
            groups.push({ id: item.id, kind: 'single', items: [item] })
            continue
          }
          let group = turns.get(item.turn)
          if (!group) {
            group = {
              id: `turn:${item.turn}`, kind: 'turn', turn: item.turn,
              userItems: [], delegates: [], entries: [], replyPreview: '', timestampMs: item.timestampMs,
            }
            turns.set(item.turn, group)
            groups.push(group)
          }
          group.entries.push(item)
          if (item.kind === 'user') group.userItems.push(item)
          if (item.kind === 'delegate') group.delegates.push(item)
          if (item.timestampMs != null && (group.timestampMs == null || item.timestampMs > group.timestampMs)) {
            group.timestampMs = item.timestampMs
          }
        }
        for (const group of turns.values()) {
          group.entries.sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id))
          group.userItems.sort((a, b) => a.seq - b.seq)
          group.delegates.sort((a, b) => a.seq - b.seq)
          const lastPrompt = group.userItems.at(-1)
          const latestReplyEntry = group.entries.reduce((latest, item) => (
            item.replyPreview ? item : latest
          ), undefined)
          group.replyItem = lastPrompt?.replyPreview ? lastPrompt : latestReplyEntry
          group.replyPreview = group.replyItem?.replyPreview ?? ''
        }
        return groups
      }
      /** Map each turn to the user-prompt turn anchoring its task chain. @returns {Map<number, number>} */
      function buildDigestChainAnchors(items) {
        const userTurns = new Set()
        const allTurns = new Set()
        for (const item of items) {
          if (item.kind === 'orchestrate' || item.turn == null) continue
          allTurns.add(item.turn)
          if (item.kind === 'user') userTurns.add(item.turn)
        }
        const anchors = new Map()
        let activeAnchor = null
        for (const turn of [...allTurns].sort((a, b) => a - b)) {
          if (userTurns.has(turn)) activeAnchor = turn
          anchors.set(turn, activeAnchor ?? turn)
        }
        return anchors
      }
      /** Merge a user prompt turn with its follow-up subagent-main turns into one chronological task chain. @returns {object[]} */
      function groupDigestChains(items, { allItems = items, newest = true } = {}) {
        const baseGroups = groupDigestItems(items)
        const anchors = buildDigestChainAnchors(allItems)
        const chains = new Map()
        const blocks = []
        for (const group of baseGroups) {
          if (group.kind !== 'turn') {
            const seq = group.items[0]?.seq ?? 0
            blocks.push({ ...group, minSeq: seq, maxSeq: seq })
            continue
          }
          const anchor = anchors.get(group.turn) ?? group.turn
          const groupMinSeq = group.entries[0]?.seq ?? 0
          const groupMaxSeq = group.entries.at(-1)?.seq ?? groupMinSeq
          let chain = chains.get(anchor)
          if (!chain) {
            chain = {
              id: `chain:${anchor}`, kind: 'chain', anchorTurn: anchor,
              turns: [], minSeq: groupMinSeq, maxSeq: groupMaxSeq,
            }
            chains.set(anchor, chain)
            blocks.push(chain)
          }
          chain.turns.push(group)
          chain.minSeq = Math.min(chain.minSeq, groupMinSeq)
          chain.maxSeq = Math.max(chain.maxSeq, groupMaxSeq)
        }
        for (const chain of chains.values()) chain.turns.sort((a, b) => a.turn - b.turn)
        blocks.sort((a, b) => newest ? b.maxSeq - a.maxSeq : a.minSeq - b.minSeq)
        return blocks
      }
      function DigestMarkdown({ value, t, openFile }) {
        if (!MarkdownText) return h('div', { style: { whiteSpace: 'pre-wrap' } }, value)
        const content = h(MarkdownText, {
          text: value, omitHtml: true,
          labels: { code: { copyLabel: t('digest.copy'), copiedLabel: t('digest.copied') }, footnotes: t('digest.markdownFootnotes') },
        })
        return MarkdownDelegateProvider ? h(MarkdownDelegateProvider, { openFile }, content) : content
      }

      /** Poll one visible session with a serialized, cancellable request loop. @returns {Function} */
      function watchDigest(call, sessionId, notify) {
        let stopped = false, pending = false, headSeq, items = [], problem
        const refresh = async () => {
          if (pending || stopped) return
          pending = true
          try {
            const result = await call('listDigest', headSeq === undefined ? { sessionId } : { sessionId, afterSeq: headSeq })
            if (stopped) return
            const next = mergeDigestItems(items, result.items)
            if (headSeq === undefined || next !== items || problem) notify({ items: next })
            headSeq = result.headSeq; items = next; problem = undefined
          } catch (error) {
            if (stopped) return
            problem = /unavailable|not registered|unknown (method|service)|not found/i.test(error?.message ?? String(error)) ? 'digest.unavailable' : 'digest.error'
            notify({ items, problem })
          } finally { pending = false }
        }
        void refresh()
        const timer = setInterval(refresh, 4000)
        return () => { stopped = true; clearInterval(timer) }
      }

      /** More Settings feature hint; it never writes component state. @returns {object} */
      function DigestGuide({ t, onOpenDigest, onClose }) {
        return h('section', { style: { display: 'grid', gap: '8px', marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--dsw-alias-border-l1, currentColor)' } },
          h('div', { style: { display: 'grid', gap: '7px', borderRadius: '10px', padding: '11px 12px', background: 'var(--dsw-alias-bg-layer-2, transparent)', border: '1px solid var(--dsw-alias-border-l1, currentColor)' } },
            h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' } },
              h('strong', { style: { flex: 1, fontSize: '12px' } }, t('digest.title')),
              h('span', { style: { padding: '2px 7px', borderRadius: '999px', fontSize: '10px', color: 'var(--dsw-alias-label-secondary, inherit)', background: 'var(--dsw-alias-bg-layer-3, transparent)' } }, t('digest.component'))),
            h('div', { style: { fontSize: '11px', lineHeight: 1.55, color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('digest.guide')),
            typeof onOpenDigest === 'function' ? h('button', { type: 'button', onClick: () => { onOpenDigest(); onClose() }, style: digestButtonStyle }, t('digest.open')) : null))
      }

      const DIGEST_USER_ACCENT = 'var(--dsw-alias-link, var(--dsw-alias-brand-primary, currentColor))'
      const DIGEST_CHAIN_ACCENT = DIGEST_USER_ACCENT
      const digestTypeStyles = {
        user: { accent: 'var(--dsw-alias-brand-primary, currentColor)', label: 'digest.user' },
        delegate: { accent: 'var(--dsw-alias-state-success-primary, currentColor)', label: 'digest.delegate' },
        orchestrate: { accent: 'var(--dsw-alias-state-warning-primary, currentColor)', label: 'digest.orchestrate' },
      }
      const digestButtonStyle = { border: '1px solid var(--dsw-alias-border-l1, currentColor)', borderRadius: '7px', padding: '5px 8px', background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '11px', lineHeight: 1.2, cursor: 'pointer' }
      const digestCardStyle = { display: 'grid', gap: '8px', padding: '10px 11px', borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l1, currentColor)', background: 'var(--dsw-alias-bg-layer-1, transparent)', minWidth: 0 }
      function DigestIcon({ kind = 'thread', size = 14 }) {
        const paths = kind === 'search' ? [h('circle', { key: 'c', cx: 10.5, cy: 10.5, r: 5.5 }), h('path', { key: 'p', d: 'm15 15 4 4' })] : kind === 'refresh' ? [h('path', { key: 'p', d: 'M19 8a7 7 0 0 0-12-3L5 7M5 3v4h4M5 16a7 7 0 0 0 12 3l2-2m0 4v-4h-4' })] : [h('path', { key: 'a', d: 'M4 6h9M4 12h12M4 18h8' }), h('path', { key: 'b', d: 'm15 5 4 2-4 2M14 15l5 2-5 2' })]
        return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, ...paths)
      }
      function DigestSidebarTitle({ t }) {
        return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '7px', whiteSpace: 'nowrap', minWidth: 0 } }, h(DigestIcon), h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, t('digest.title')))
      }
      /** Keep polling, per-session detail cache and DOM lookup inside this mounted pane. */
      function DigestSidebarBody({ sessionId, useTabInfo, t, call, openFile }) {
        const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : undefined
        const visible = tabInfo?.tab?.visible !== false
        return h(DigestSession, { key: sessionId, sessionId, visible, call, t, openFile })
      }

      function DigestSession({ sessionId, visible, call, t, openFile }) {
        const rootRef = React.useRef(null)
        const details = React.useRef(new Map())
        const timers = React.useRef(new Map())
        const [state, setState] = React.useState({ items: [] })
        const [query, setQuery] = React.useState('')
        const [kind, setKind] = React.useState('all')
        const [newest, setNewest] = React.useState(true)
        const [expanded, setExpanded] = React.useState()
        const [expandedReply, setExpandedReply] = React.useState()
        const [expandedDeliveries, setExpandedDeliveries] = React.useState()
        const [detail, setDetail] = React.useState()
        const [rawMarkdown, setRawMarkdown] = React.useState(false)
        const [busy, setBusy] = React.useState(true)
        const [refreshVersion, setRefreshVersion] = React.useState(0)
        const [copied, setCopied] = React.useState()
        const [missingTurn, setMissingTurn] = React.useState()
        const selectedId = expandedReply ?? expanded
        const selected = state.items.find(item => item.id === selectedId)
        React.useEffect(() => {
          if (!sessionId || !visible) return
          setBusy(true)
          return watchDigest(call, sessionId, next => {
            setState(next)
            setBusy(false)
          })
        }, [call, sessionId, visible, refreshVersion])
        React.useEffect(() => {
          if (!visible || !selected) return
          const itemId = selected.id
          const cached = details.current.get(itemId)
          if (cached?.index === selected) {
            setDetail(cached)
            return
          }
          let cancelled = false
          call('getDigestDetail', { sessionId, itemId }).then(result => {
            if (cancelled) return
            const entry = { index: selected, item: result.item }
            details.current.set(itemId, entry)
            setDetail(entry)
          }, () => {
            if (!cancelled) setDetail({ index: selected, error: true })
          })
          return () => { cancelled = true }
        }, [selected, expandedReply, visible, call, sessionId])
        React.useEffect(() => {
          const pending = timers.current
          return () => {
            for (const timer of pending.values()) clearTimeout(timer)
            pending.clear()
          }
        }, [])
        const later = (key, fn, delay) => {
          clearTimeout(timers.current.get(key))
          timers.current.set(key, setTimeout(fn, delay))
        }
        const filtered = filterDigestItems(state.items, query, kind, newest)
        const blocks = groupDigestChains(filtered.visible, { allItems: state.items, newest })
        const refresh = () => {
          details.current.clear()
          setExpanded(undefined)
          setExpandedReply(undefined)
          setDetail(undefined)
          setBusy(true)
          setRefreshVersion(value => value + 1)
        }
        const toggleDetail = item => {
          setExpandedReply(undefined)
          setExpanded(expanded === item.id ? undefined : item.id)
          setDetail(undefined)
          setMissingTurn(undefined)
        }
        const toggleReply = item => {
          setExpanded(undefined)
          setExpandedReply(expandedReply === item.id ? undefined : item.id)
          setDetail(undefined)
          setMissingTurn(undefined)
        }
        const copyText = async (key, value) => {
          const clipboard = winOf(rootRef.current)?.navigator?.clipboard
          try {
            await clipboard.writeText(value)
          } catch {
            if (!rootRef.current) return
            const doc = docOf(rootRef.current)
            const field = doc.createElement('textarea')
            try {
              field.value = value
              field.setAttribute('readonly', '')
              field.style.position = 'fixed'
              field.style.opacity = '0'
              doc.body.appendChild(field)
              field.select()
              if (!doc.execCommand('copy')) throw new Error('Clipboard unavailable')
            } catch {
              setCopied(`failed:${key}`)
              return
            } finally {
              field.remove()
            }
          }
          if (!rootRef.current) return
          setCopied(key)
          later('copy', () => setCopied(undefined), 1500)
        }
        const locate = turn => {
          const target = docOf(rootRef.current)?.querySelector(`[data-chat-turn="${turn}"]`)
          if (target) {
            target.scrollIntoView({ behavior: 'smooth', block: 'start' })
            setMissingTurn(undefined)
            return
          }
          setMissingTurn(turn)
          later('locate', () => setMissingTurn(undefined), 3000)
        }
        const copyLabel = key => copied === key ? t('digest.copied') : copied === `failed:${key}` ? t('digest.copyFailed') : t('digest.copy')
        const onKeyDown = event => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r') {
            event.preventDefault()
            refresh()
          }
        }
        return h('div', { ref: rootRef, onKeyDown, style: { height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0, gap: '9px', padding: '12px', boxSizing: 'border-box', color: 'var(--dsw-alias-label-primary, inherit)' } },
          h('div', { style: { display: 'grid', gap: '9px', flex: 'none', paddingBottom: '9px', borderBottom: '1px solid var(--dsw-alias-border-l1, currentColor)' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flex: 1, minWidth: 0, padding: '7px 9px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1, currentColor)', background: 'var(--dsw-alias-bg-layer-1, transparent)' } },
                h(DigestIcon, { kind: 'search', size: 13 }),
                h('input', { type: 'search', value: query, onChange: event => setQuery(event.target.value), placeholder: t('digest.search'), 'aria-label': t('digest.search'), style: { width: '100%', minWidth: 0, border: 0, outline: 0, background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)', fontSize: '12px' } }),
                query ? h('button', { type: 'button', 'aria-label': t('digest.clear'), onClick: () => setQuery(''), style: { border: 0, background: 'transparent', color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '17px', lineHeight: 1, cursor: 'pointer' } }, '×') : null),
              h('button', { type: 'button', 'aria-label': t('digest.refresh'), title: t('digest.refresh'), onClick: refresh, style: { ...digestButtonStyle, display: 'grid', placeItems: 'center', width: '31px', height: '31px', padding: 0, opacity: busy ? 0.58 : 1 } }, h(DigestIcon, { kind: 'refresh', size: 14 }))),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } }, ['all', ...DIGEST_KINDS].map(filter => {
              const active = kind === filter
              const text = filter === 'all' ? 'digest.all' : `digest.${filter}`
              const brand = 'var(--dsw-alias-brand-primary, currentColor)'
              return h('button', {
                key: filter, type: 'button', 'aria-pressed': active, onClick: () => setKind(filter),
                style: {
                  display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '5px 8px',
                  borderRadius: '999px', fontSize: '11px', cursor: 'pointer',
                  border: active ? `1px solid color-mix(in srgb, ${brand} 45%, transparent)`
                    : '1px solid var(--dsw-alias-border-l1, currentColor)',
                  background: active ? `color-mix(in srgb, ${brand} 12%, transparent)`
                    : 'var(--dsw-alias-bg-layer-1, transparent)',
                  color: active ? brand : 'var(--dsw-alias-label-secondary, inherit)',
                },
              }, t(text), h('span', { style: { opacity: 0.72, fontSize: '10px' } }, filtered.counts[filter]))
            }))),
          h('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', display: 'grid', alignContent: 'start', gap: '8px', paddingRight: '1px' } },
            h('div', { style: { display: 'flex', justifyContent: 'flex-end' } }, h('button', { type: 'button', 'aria-pressed': newest, onClick: () => setNewest(value => !value), style: { ...digestButtonStyle, borderColor: 'transparent', background: 'transparent' } }, t(newest ? 'digest.newest' : 'digest.oldest'))),
            state.problem ? h('div', { role: 'status', style: { ...digestCardStyle, color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '12px', lineHeight: 1.55 } }, t(state.problem)) : null,
            !state.items.length && busy ? h('div', { style: { ...digestCardStyle, opacity: 0.7, fontSize: '12px' } }, t('digest.loading')) : null,
            !state.items.length && !busy && !state.problem ? h('div', { style: { padding: '28px 12px', textAlign: 'center', color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '12px' } }, t('digest.empty')) : null,
            state.items.length && !filtered.visible.length ? h('div', { style: { padding: '24px 10px', textAlign: 'center', color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '12px' } }, t('digest.noMatches'), h('div', { style: { marginTop: '8px' } }, h('button', { type: 'button', onClick: () => { setQuery(''); setKind('all') }, style: digestButtonStyle }, t('digest.reset')))) : null,
            blocks.map(block => block.kind === 'single' ? digestCard({
              item: block.items[0], t, toggleDetail, opened: expanded === block.items[0].id, detail,
              copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile,
            }) : digestChainCard({
              chain: block, t, toggleDetail, toggleReply, expanded, setExpanded, expandedReply, detail,
              expandedDeliveries, setExpandedDeliveries, copyText, copyLabel, locate, missingTurn,
              rawMarkdown, setRawMarkdown, openFile,
            }))))
      }

      const digestPreviewStyle = {
        display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
        overflow: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
        fontSize: '12px', lineHeight: 1.5,
      }
      const digestMetaStyle = { fontSize: '10px', color: 'var(--dsw-alias-label-tertiary, inherit)' }
      const digestDivider = { paddingTop: '8px', borderTop: '1px solid var(--dsw-alias-border-l1, currentColor)' }
      const digestTimelineStyle = {
        display: 'grid', gap: '10px', padding: '9px 0 12px 11px',
        borderLeft: `3px solid ${DIGEST_CHAIN_ACCENT}`, minWidth: 0,
      }
      const digestUserBubbleStyle = {
        display: 'grid', gap: '4px', maxWidth: '92%', minWidth: 0, padding: '8px 10px',
        border: `1.5px solid color-mix(in srgb, ${DIGEST_USER_ACCENT} 82%, transparent)`,
        borderRadius: '10px',
        background: `color-mix(in srgb, ${DIGEST_USER_ACCENT} 12%, transparent)`,
        color: 'inherit',
        textAlign: 'left', cursor: 'pointer',
      }
      const digestReplyBubbleStyle = {
        display: 'grid', gap: '5px', width: 'min(100%, 560px)', minWidth: 0, padding: '9px 10px',
        border: '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 24%, transparent)',
        borderRadius: '10px',
        background: 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 5%, transparent)',
        color: 'inherit', textAlign: 'left', cursor: 'pointer',
      }

      function digestTime(timestampMs) {
        return timestampMs == null ? null : new Date(timestampMs).toLocaleTimeString(
          undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
        )
      }
      function digestBadge(accent) {
        return { padding: '2px 6px', borderRadius: '999px', fontSize: '10px', background: `color-mix(in srgb, ${accent} 12%, transparent)`, color: accent }
      }
      function digestChainCard({
        chain, t, toggleDetail, toggleReply, expanded, setExpanded, expandedReply, detail,
        expandedDeliveries, setExpandedDeliveries, copyText, copyLabel, locate,
        missingTurn, rawMarkdown, setRawMarkdown, openFile,
      }) {
        return h('article', {
          key: chain.id, 'data-digest-chain': chain.id, style: digestTimelineStyle,
        }, ...chain.turns.map((group, index) => digestTurnSection({
          group, index, t, toggleDetail, toggleReply, expanded, setExpanded, expandedReply, detail,
          expandedDeliveries, setExpandedDeliveries, copyText, copyLabel, locate,
          missingTurn, rawMarkdown, setRawMarkdown, openFile,
        })))
      }
      function digestTurnSection({
        group, index, t, toggleDetail, toggleReply, expanded, setExpanded, expandedReply, detail,
        expandedDeliveries, setExpandedDeliveries, copyText, copyLabel, locate,
        missingTurn, rawMarkdown, setRawMarkdown, openFile,
      }) {
        const replyItem = group.replyItem
        const timeline = []
        let deliveriesAdded = false
        const timestamp = digestTime(group.timestampMs)
        const toggleDeliveries = () => {
          if (expandedDeliveries === group.id) {
            setExpandedDeliveries(undefined)
            if (group.delegates.some(item => item.id === expanded)) setExpanded(undefined)
            return
          }
          setExpandedDeliveries(group.id)
        }
        for (const item of group.entries) {
          if (item.kind === 'user') {
            timeline.push(digestUserMessage({ item, t, expanded, detail, toggleDetail, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown }))
          } else if (item.kind === 'delegate' && !deliveriesAdded) {
            timeline.push(digestDeliveryGroup({ group, t, expandedDeliveries, toggleDeliveries, expanded, detail, toggleDetail, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile }))
            deliveriesAdded = true
          }
        }
        const sectionStyle = index > 0 ? {
          display: 'grid', gap: '10px', minWidth: 0, paddingTop: '10px',
          borderTop: '1px dashed var(--dsw-alias-border-l1, currentColor)',
        } : { display: 'grid', gap: '10px', minWidth: 0 }
        return h('div', {
          key: group.id,
          'data-digest-turn': group.turn,
          style: sectionStyle,
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 } },
          h('span', { style: { ...digestMetaStyle, color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('digest.turn')),
          h('strong', { style: { flex: 1, minWidth: 0, fontSize: '12px' } }, `#${group.turn}`),
          timestamp ? h('time', { style: digestMetaStyle }, timestamp) : null),
        h('div', { style: { display: 'grid', gap: '8px', minWidth: 0 } }, ...timeline),
        replyItem && group.replyPreview ? digestMainReply({
          item: replyItem, preview: group.replyPreview, t, expandedReply, detail, toggleReply, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile,
        }) : null)
      }
      function digestUserMessage({
        item, t, expanded, detail, toggleDetail, copyText, copyLabel, locate,
        missingTurn, rawMarkdown, setRawMarkdown,
      }) {
        const opened = expanded === item.id
        const timestamp = digestTime(item.timestampMs)
        return h('div', { key: item.id, style: { display: 'grid', justifyItems: 'end', gap: '4px', minWidth: 0 } },
          h('button', {
            type: 'button', 'aria-expanded': opened, onClick: () => toggleDetail(item),
            style: digestUserBubbleStyle,
          },
          h('span', { style: { display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '7px', ...digestMetaStyle } },
            h('span', { style: { color: DIGEST_USER_ACCENT, fontWeight: 600 } }, t('digest.user')), timestamp ? h('time', null, timestamp) : null),
          opened ? null : h('span', { style: digestPreviewStyle }, item.preview)),
          opened ? h(DigestEntryDetail, { item, detail, t, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, showReply: false, showSourceTitle: false }) : null)
      }
      function digestMainReply({
        item, preview, t, expandedReply, detail, toggleReply, copyText, copyLabel,
        locate, missingTurn, rawMarkdown, setRawMarkdown, openFile,
      }) {
        const opened = expandedReply === item.id
        return h('div', { style: { display: 'grid', justifyItems: 'start', minWidth: 0 } },
          h('button', {
            type: 'button', 'aria-expanded': opened, onClick: () => toggleReply(item),
            style: digestReplyBubbleStyle,
          },
          h('span', { style: { ...digestMetaStyle, color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('digest.agent')),
          opened ? null : h('span', { style: digestPreviewStyle }, preview)),
          opened ? h(DigestEntryDetail, { item, detail, t, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile, showSource: false, showReplyTitle: false }) : null)
      }
      function digestDeliveryGroup({
        group, t, expandedDeliveries, toggleDeliveries, expanded, detail,
        toggleDetail, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile,
      }) {
        const opened = expandedDeliveries === group.id
        return h('div', { style: { display: 'grid', gap: '6px', minWidth: 0 } },
          h('button', { type: 'button', 'aria-expanded': opened, onClick: toggleDeliveries, style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', width: '100%', padding: '6px 8px', border: '1px dashed var(--dsw-alias-border-l1, currentColor)', borderRadius: '8px', background: 'transparent', color: 'var(--dsw-alias-label-secondary, inherit)', textAlign: 'left', cursor: 'pointer', fontSize: '11px' } },
            h('span', null, `${t('digest.deliveries')} · ${group.delegates.length}`), h('span', { 'aria-hidden': true }, opened ? '−' : '+')),
          opened ? group.delegates.map(item => digestDeliveryRow({
            item, t, expanded, detail, toggleDetail, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile,
          })) : null)
      }
      function digestDeliveryRow({ item, t, expanded, detail, toggleDetail, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile }) {
        const opened = expanded === item.id
        const timestamp = digestTime(item.timestampMs)
        return h('div', { key: item.id, style: { display: 'grid', gap: '6px', padding: '7px 8px', borderRadius: '7px', background: 'var(--dsw-alias-bg-layer-2, transparent)', minWidth: 0 } },
          h('button', { type: 'button', 'aria-expanded': opened, onClick: () => toggleDetail(item), style: { display: 'grid', gap: '4px', padding: 0, border: 0, textAlign: 'left', background: 'transparent', color: 'inherit', cursor: 'pointer' } },
            h('span', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '5px 8px' } },
              h('span', { style: digestBadge(digestTypeStyles.delegate.accent) }, t('digest.delegate')),
              h('strong', { style: { flex: 1, minWidth: 0, fontSize: '11px', overflowWrap: 'anywhere' } }, item.title || item.childId || t('digest.delegate')),
              timestamp ? h('time', { style: digestMetaStyle }, timestamp) : null),
            item.subtitle ? h('span', { style: { ...digestMetaStyle, overflowWrap: 'anywhere' } }, item.subtitle) : null,
            h('span', { style: { ...digestPreviewStyle, fontSize: '11px' } }, item.preview)),
            opened ? h(DigestEntryDetail, { item, detail, t, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile, showReply: false }) : null)
      }
      function digestCard({ item, t, toggleDetail, opened, detail, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile }) {
        const tone = digestTypeStyles[item.kind]
        const timestamp = digestTime(item.timestampMs)
        const primary = item.kind === 'user' ? t('digest.you')
          : item.kind === 'orchestrate' ? item.batchId?.slice(0, 12) || item.title
            : item.title || item.childId || t('digest.delegate')
        return h('article', { key: item.id, style: { ...digestCardStyle, borderLeft: `3px solid ${tone.accent}` } },
          h('button', {
            type: 'button', 'aria-expanded': opened, onClick: () => toggleDetail(item),
            style: {
              display: 'grid', gap: '7px', width: '100%', minWidth: 0, padding: 0, border: 0,
              textAlign: 'left', background: 'transparent', color: 'inherit', cursor: 'pointer',
            },
          },
          h('span', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '5px 8px' } },
            h('span', { style: digestBadge(tone.accent) }, t(tone.label)),
            h('strong', { style: { minWidth: 0, flex: 1, fontSize: '12px', overflowWrap: 'anywhere' } }, primary),
            item.turn == null ? null : h('span', { style: digestMetaStyle }, `#${item.turn}`),
            timestamp ? h('time', { style: digestMetaStyle }, timestamp) : null),
          h('span', { style: { ...digestMetaStyle, overflowWrap: 'anywhere' } }, item.subtitle),
          item.hasOmittedClosing ? h('span', {
            style: { ...digestBadge(digestTypeStyles.orchestrate.accent), justifySelf: 'start' },
          }, t('digest.recovered')) : null,
          opened ? null : h('span', { style: digestPreviewStyle }, item.preview),
          item.kind === 'orchestrate' && item.replyPreview && !opened ? h('span', { style: { ...digestDivider, display: 'grid', gap: '4px' } },
            h('span', { style: digestMetaStyle }, t('digest.agent')),
            h('span', { style: {
              ...digestPreviewStyle, fontSize: '11px', color: 'var(--dsw-alias-label-secondary, inherit)',
            } }, item.replyPreview)) : null),
          opened ? h('div', { style: { ...digestDivider, display: 'grid', gap: '9px' } },
            detail?.index !== item ? h('div', { style: digestMetaStyle }, t('digest.loading'))
              : detail.error ? h('div', { role: 'status', style: digestMetaStyle }, t('digest.detailError'))
              : h(DigestDetail, { item: detail.item, t, copyText, copyLabel, rawMarkdown, setRawMarkdown, openFile }),
            item.turn == null ? null : h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '7px' } },
              h('button', { type: 'button', onClick: () => locate(item.turn), style: digestButtonStyle },
                `${t('digest.locate')} #${item.turn}`),
              missingTurn === item.turn ? h('span', { role: 'status', style: digestMetaStyle }, t('digest.missing')) : null)
          ) : null)
      }
      function DigestEntryDetail({ item, detail, t, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile, showSource = true, showReply = true, showSourceTitle = true, showReplyTitle = true }) {
        return h('div', { style: { display: 'grid', gap: '7px', paddingTop: '7px', borderTop: '1px solid var(--dsw-alias-border-l1, currentColor)' } },
          detail?.index !== item ? h('div', { style: digestMetaStyle }, t('digest.loading'))
            : detail.error ? h('div', { role: 'status', style: digestMetaStyle }, t('digest.detailError'))
              : h(DigestDetail, { item: detail.item, t, copyText, copyLabel, rawMarkdown, setRawMarkdown, openFile, showSource, showReply, showSourceTitle, showReplyTitle }),
          item.turn == null ? null : h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '7px' } },
            h('button', { type: 'button', onClick: () => locate(item.turn), style: digestButtonStyle }, `${t('digest.locate')} #${item.turn}`),
            missingTurn === item.turn ? h('span', { role: 'status', style: digestMetaStyle }, t('digest.missing')) : null))
      }

      function DigestDetail({ item, t, copyText, copyLabel, rawMarkdown, setRawMarkdown, openFile, showSource = true, showReply = true, showSourceTitle = true, showReplyTitle = true }) {
        const section = (title, value, suffix, showTitle = true) => {
          const key = `${item.id}:${suffix}`
          const markdown = suffix === 'reply' || (suffix === 'source' && item.kind !== 'user')
          return h('section', { key, style: { display: 'grid', gap: '6px' } },
            h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: showTitle ? 'space-between' : 'flex-end', gap: '8px' } },
              showTitle ? h('strong', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, t(title)) : null,
              h('span', { style: { display: 'flex', flexWrap: 'wrap', gap: '5px' } },
                markdown ? h('button', { type: 'button', 'aria-pressed': rawMarkdown, onClick: () => setRawMarkdown(value => !value), style: digestButtonStyle }, t(rawMarkdown ? 'digest.renderMarkdown' : 'digest.showRaw')) : null,
                h('button', { type: 'button', onClick: () => { void copyText(key, value) }, style: digestButtonStyle }, copyLabel(key)))),
            markdown && !rawMarkdown ? h(DigestMarkdown, { value, t, openFile })
              : h('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.55, fontSize: '12px' } }, value),
            item.truncated && suffix === 'source' ? h('div', { style: { color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '10px' } }, t('digest.truncated')) : null)
        }
        return h('div', { style: { display: 'grid', gap: '10px' } },
          showSource ? section(item.kind === 'user' ? 'digest.source' : item.kind === 'orchestrate' ? 'digest.batch' : 'digest.delivery', item.sourceText, 'source', showSourceTitle) : null,
          item.replyText && showReply ? h('div', { style: { padding: '9px', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-2, transparent)' } }, section('digest.reply', item.replyText, 'reply', showReplyTitle)) : null)
      }
    })(module, module.exports, (id) => load(id))
    return module.exports
  },
})
