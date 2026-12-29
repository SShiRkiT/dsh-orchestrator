import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AUTO_RETRY_MAX_ATTEMPTS, CONFIG_DEFAULTS, CONFIG_FIELDS, FALLBACK_MODES, IDLE,
  CLIENT_LOCALE_METHOD,
  INHERIT_AGENT_PRESET_SENTINEL, INTERVAL, MAX_FALLBACK_ROUTES, MAX_SCENARIO_ROUTING_ENTRIES,
  MAX_WORKSPACE_ENTRIES, PATROL_COUNT, POLICY_DEFAULTS, REASONING_SUMMARY, RECOVERY_DEFAULTS, REUSE_POLICIES,
  SESSION_CONFIG_PARSERS, SESSION_GOVERNANCE_METHOD, SESSION_TOOLS_NAMESPACE,
  SESSION_TOOLS_PACKAGE, TOOL_CATALOG_METHOD, WORKER_AGENT_PRESET_KEY, WORKSPACE_MODEL_FILE,
  cleanWorkspaceScenario, createSessionToolsDescriptors, normalizeReasoningEffort,
  parseSessionConfigPatch, parseSessionConfigRequest, parseSessionToolsResult, parseToolNames,
} from '../lib/session-codecs.js'

const EXPECTED_FIELDS = [
  'mainAgentCollaborationEnabled', 'childReusePolicy', 'childIdleTimeoutMinutes', 'deleteWorktreeAfterMerge',
  'autoRetryEnabled', 'autoRetryMaxAttempts', 'workerFallbackEnabled', 'workerFallbackMode', 'workerFallbackRoutes',
  'enabled', 'worktreeIsolationEnabled', 'peerReadOnlyConsultEnabled',
  'delegateInheritContextEnabled', 'immediateConfigApply', 'workerRoute', 'workerAgentPreset', 'scenarioRoutingEnabled',
  'scenarioRoutingEntries', 'superviseIntervalSeconds', 'superviseMaxNoticesPerChild', 'superviseUnlimited',
  'superviseReasoningSummaryEnabled', 'superviseReasoningSummaryMaxTokens',
  'allowedTools',
]

test('shared constants keep the canonical bounds, defaults, routing limits and Remote names', () => {
  assert.deepEqual(INTERVAL, { key: 'superviseIntervalSeconds', min: 10, max: 86400, fallback: 600 })
  assert.deepEqual(IDLE, { key: 'childIdleTimeoutMinutes', min: 0, max: 525600, fallback: 5 })
  assert.deepEqual(PATROL_COUNT, {
    key: 'superviseMaxNoticesPerChild', unlimitedKey: 'superviseUnlimited', min: 0, max: 20, fallback: 3,
  })
  assert.deepEqual(REASONING_SUMMARY, {
    enabledKey: 'superviseReasoningSummaryEnabled', key: 'superviseReasoningSummaryMaxTokens',
    min: 1, max: 2000, fallback: 200,
  })
  assert.deepEqual(AUTO_RETRY_MAX_ATTEMPTS, { key: 'autoRetryMaxAttempts', min: 0, max: 3, fallback: 2 })
  assert.deepEqual([...REUSE_POLICIES], ['strict', 'adaptive', 'independent'])
  assert.deepEqual([...FALLBACK_MODES], ['manual', 'auto'])
  assert.deepEqual(POLICY_DEFAULTS, {
    mainAgentCollaborationEnabled: false, childReusePolicy: 'adaptive', childIdleTimeoutMinutes: 5,
    deleteWorktreeAfterMerge: false,
  })
  assert.deepEqual(RECOVERY_DEFAULTS, {
    autoRetryEnabled: true, autoRetryMaxAttempts: 2, workerFallbackEnabled: false,
    workerFallbackMode: 'manual', workerFallbackRoutes: [],
  })
  for (const value of [
    INTERVAL, IDLE, PATROL_COUNT, REASONING_SUMMARY, AUTO_RETRY_MAX_ATTEMPTS, REUSE_POLICIES, FALLBACK_MODES,
    POLICY_DEFAULTS, RECOVERY_DEFAULTS, RECOVERY_DEFAULTS.workerFallbackRoutes, CONFIG_DEFAULTS,
    CONFIG_DEFAULTS.workerFallbackRoutes, CONFIG_DEFAULTS.scenarioRoutingEntries,
    CONFIG_DEFAULTS.allowedTools, CONFIG_FIELDS, SESSION_CONFIG_PARSERS,
  ]) {
    assert.equal(Object.isFrozen(value), true)
  }
  assert.equal(WORKSPACE_MODEL_FILE, 'dsh-orchestrator-model.md')
  assert.equal(MAX_WORKSPACE_ENTRIES, 64)
  assert.equal(MAX_SCENARIO_ROUTING_ENTRIES, MAX_WORKSPACE_ENTRIES)
  assert.equal(MAX_FALLBACK_ROUTES, 16)
  assert.equal(INHERIT_AGENT_PRESET_SENTINEL, '__inherit__')
  assert.equal(WORKER_AGENT_PRESET_KEY, 'workerAgentPreset')
  assert.equal(SESSION_TOOLS_PACKAGE, '@sshirkit/dsh-orchestrator')
  assert.equal(SESSION_TOOLS_NAMESPACE, 'orchestratorSession')
  assert.equal(TOOL_CATALOG_METHOD, 'getToolCatalog')
  assert.equal(SESSION_GOVERNANCE_METHOD, 'getSessionGovernance')
})

test('CONFIG_FIELDS and the parser table follow the same 24-field canonical order', () => {
  assert.equal(EXPECTED_FIELDS.length, 24)
  assert.deepEqual([...CONFIG_FIELDS], EXPECTED_FIELDS)
  assert.deepEqual(Object.keys(CONFIG_DEFAULTS), EXPECTED_FIELDS)
  assert.deepEqual(Object.keys(SESSION_CONFIG_PARSERS), EXPECTED_FIELDS)
  assert.equal(Object.keys(CONFIG_DEFAULTS).length, 24)
  for (const field of EXPECTED_FIELDS) assert.equal(typeof SESSION_CONFIG_PARSERS[field], 'function', field)
  assert.deepEqual(Object.keys(POLICY_DEFAULTS), EXPECTED_FIELDS.slice(0, 4))
  assert.deepEqual(Object.keys(RECOVERY_DEFAULTS), EXPECTED_FIELDS.slice(4, 9))
  assert.deepEqual(CONFIG_DEFAULTS, {
    mainAgentCollaborationEnabled: false,
    childReusePolicy: 'adaptive',
    childIdleTimeoutMinutes: 5,
    deleteWorktreeAfterMerge: false,
    autoRetryEnabled: true,
    autoRetryMaxAttempts: 2,
    workerFallbackEnabled: false,
    workerFallbackMode: 'manual',
    workerFallbackRoutes: [],
    enabled: true,
    worktreeIsolationEnabled: true,
    peerReadOnlyConsultEnabled: false,
    delegateInheritContextEnabled: false,
    immediateConfigApply: false,
    workerRoute: null,
    workerAgentPreset: '',
    scenarioRoutingEnabled: false,
    scenarioRoutingEntries: [],
    superviseIntervalSeconds: 600,
    superviseMaxNoticesPerChild: 3,
    superviseUnlimited: false,
    superviseReasoningSummaryEnabled: false,
    superviseReasoningSummaryMaxTokens: 200,
    allowedTools: [],
  })
})

test('canonical error texts use the reuse enum wording and CONFIG_FIELDS order', () => {
  const enumMessage = 'childReusePolicy must be strict, adaptive or independent'
  assert.throws(() => parseSessionConfigPatch({ childReusePolicy: 'sometimes' }),
    { name: 'TypeError', message: enumMessage })
  assert.throws(() => SESSION_CONFIG_PARSERS.childReusePolicy('sometimes'),
    { name: 'TypeError', message: enumMessage })
  const recordMessage = `expected record with fields ${CONFIG_FIELDS.join(', ')}`
  assert.match(recordMessage,
    /^expected record with fields mainAgentCollaborationEnabled, childReusePolicy, childIdleTimeoutMinutes, deleteWorktreeAfterMerge, /)
  assert.ok(recordMessage.includes(', enabled, worktreeIsolationEnabled, peerReadOnlyConsultEnabled, '))
  const state = { sessionId: 'S1', enabled: true, allowedTools: [], config: {}, revision: 1, storageReady: true }
  const descriptors = createSessionToolsDescriptors()
  for (const method of ['get', 'set', 'setConfig', 'clear']) {
    const descriptor = descriptors.find((entry) => entry.method === method)
    assert.equal(descriptor.result.mode, 'strict')
    assert.throws(() => descriptor.result.create().parse({ ...state }),
      { name: 'TypeError', message: recordMessage }, method)
  }
  assert.throws(() => parseSessionToolsResult({ ...state }), { name: 'TypeError', message: recordMessage })
  const complete = { ...CONFIG_DEFAULTS }
  assert.throws(() => parseSessionToolsResult({ ...state, config: { ...complete, unexpected: true } }),
    { name: 'TypeError', message: recordMessage })
  // A legacy 21-field wire snapshot omitting immediateConfigApply hydrates cleanly to false.
  const { immediateConfigApply: _omitted, ...legacy21 } = complete
  const hydrated = parseSessionToolsResult({ ...state, config: legacy21 })
  assert.equal(hydrated.config.immediateConfigApply, false)
  assert.throws(() => parseSessionToolsResult({ ...state, config: { ...complete, immediateConfigApply: 'yes' } }),
    { name: 'TypeError', message: 'immediateConfigApply must be a boolean' })
})

test('retired readOnlyEnabled is ignored by patch, request and wire result parsers without loosening other unknown keys', () => {
  assert.deepEqual(parseSessionConfigPatch({ readOnlyEnabled: false, enabled: true }), { enabled: true })
  assert.deepEqual(parseSessionConfigPatch({ readOnlyEnabled: 'legacy-non-boolean' }), {})
  assert.equal(Object.hasOwn(SESSION_CONFIG_PARSERS, 'readOnlyEnabled'), false)
  assert.deepEqual(parseSessionConfigRequest({ readOnlyEnabled: true, peerReadOnlyConsultEnabled: true }),
    { peerReadOnlyConsultEnabled: true })
  assert.deepEqual(parseSessionConfigRequest({ readOnlyEnabled: false, allowedTools: null }), { allowedTools: null })
  assert.throws(() => parseSessionConfigRequest({ readOnlyEnabled: false, unknownField: 1 }),
    { name: 'TypeError', message: 'unknown config field: unknownField' })
  const legacyResult = {
    sessionId: 'S1', enabled: true, storageReady: true, revision: 1, allowedTools: ['delegate'],
    config: { ...CONFIG_DEFAULTS, allowedTools: ['delegate'], readOnlyEnabled: false },
  }
  const parsed = parseSessionToolsResult(legacyResult)
  assert.equal(Object.hasOwn(parsed.config, 'readOnlyEnabled'), false)
  assert.deepEqual(parsed.config.allowedTools, ['delegate'])
  assert.throws(() => parseSessionToolsResult({ ...legacyResult, config: { ...legacyResult.config, unknownField: 1 } }),
    { name: 'TypeError', message: `expected record with fields ${CONFIG_FIELDS.join(', ')}` })
})

test('parseSessionConfigRequest allows only a top-level own allowedTools:null reset marker', () => {
  assert.deepEqual(parseSessionConfigRequest({ allowedTools: null }), { allowedTools: null })
  assert.deepEqual(parseSessionConfigRequest({ childReusePolicy: 'strict', allowedTools: null }),
    { childReusePolicy: 'strict', allowedTools: null })
  assert.deepEqual(parseSessionConfigRequest({ allowedTools: ['delegate', 'delegate', 'read'] }),
    { allowedTools: ['delegate', 'read'] })
  assert.deepEqual(parseSessionConfigRequest({}), {})
  assert.throws(() => parseSessionConfigPatch({ allowedTools: null }),
    { name: 'TypeError', message: 'allowedTools must be an array' })
  assert.throws(() => parseSessionConfigPatch({ allowedTools: null }, { ignoreUnknown: true }),
    { name: 'TypeError', message: 'allowedTools must be an array' })
  assert.throws(() => parseToolNames(null), { name: 'TypeError', message: 'allowedTools must be an array' })
  assert.throws(() => parseToolNames(['delegate', '']),
    { name: 'TypeError', message: 'tool name must be a non-empty string' })
  assert.throws(() => parseSessionConfigRequest({ allowedTools: null, unknownField: true }),
    { name: 'TypeError', message: 'unknown config field: unknownField' })
  assert.throws(() => parseSessionConfigRequest({ allowedTools: undefined }),
    { name: 'TypeError', message: 'allowedTools must be an array' })
  assert.throws(() => parseSessionConfigRequest(null), { name: 'TypeError', message: 'config must be an object' })
  assert.throws(() => parseSessionConfigRequest([]), { name: 'TypeError', message: 'config must be an object' })
  assert.throws(() => parseSessionConfigRequest(Object.create({ allowedTools: null })),
    { name: 'TypeError', message: 'config must be an object' })
  assert.throws(() => parseSessionConfigRequest({ allowedTools: null, workerFallbackRoutes: null }),
    { name: 'TypeError', message: 'workerFallbackRoutes must be an array' })
  assert.throws(() => parseSessionConfigRequest({ workerRoute: { provider: 'p', model: 'm', allowedTools: null } }),
    { name: 'TypeError', message: 'workerRoute must be a route with provider, model and optional reasoningEffort, or null' })
  const setConfig = descriptorsFor('setConfig')
  const parseConfig = setConfig.parameters[1].codec.create().parse
  assert.equal(setConfig.parameters[1].codec.typeSymbol, 'OrchestratorSessionConfigPatch')
  assert.deepEqual(parseConfig({ allowedTools: null }), { allowedTools: null })
  assert.deepEqual(parseConfig({ childIdleTimeoutMinutes: 15, allowedTools: null }),
    { childIdleTimeoutMinutes: 15, allowedTools: null })
  assert.throws(() => parseConfig({ allowedTools: null, unknownField: true }),
    { name: 'TypeError', message: 'unknown config field: unknownField' })
})

/** Pick one descriptor from the shared factory. */
function descriptorsFor(method) {
  return createSessionToolsDescriptors().find((entry) => entry.method === method)
}

test('parseSessionConfigPatch ignoreUnknown defaults to strict and only skips unknown keys when true', () => {
  assert.throws(() => parseSessionConfigPatch({ unknownField: true }),
    { name: 'TypeError', message: 'unknown config field: unknownField' })
  assert.throws(() => parseSessionConfigPatch({ unknownField: true }, {}),
    { name: 'TypeError', message: 'unknown config field: unknownField' })
  assert.throws(() => parseSessionConfigPatch({ unknownField: true }, { ignoreUnknown: false }),
    { name: 'TypeError', message: 'unknown config field: unknownField' })
  assert.deepEqual(parseSessionConfigPatch({ unknownField: true }, { ignoreUnknown: true }), {})
  assert.deepEqual(parseSessionConfigPatch({ unknownField: true, enabled: false }, { ignoreUnknown: true }),
    { enabled: false })
  assert.throws(() => parseSessionConfigPatch({ unknownField: true, enabled: 'yes' }, { ignoreUnknown: true }),
    { name: 'TypeError', message: 'enabled must be a boolean' })
  assert.throws(() => parseSessionConfigPatch({ unknownField: true, childReusePolicy: 'nope' }, { ignoreUnknown: true }),
    { name: 'TypeError', message: 'childReusePolicy must be strict, adaptive or independent' })
  assert.throws(() => parseSessionConfigPatch([], { ignoreUnknown: true }),
    { name: 'TypeError', message: 'config must be an object' })
  assert.throws(() => parseSessionConfigPatch({ 'unknown field': 1 }),
    { name: 'TypeError', message: 'unknown config field: unknown field' })
  const ranges = {
    childIdleTimeoutMinutes: IDLE,
    superviseIntervalSeconds: INTERVAL,
    superviseMaxNoticesPerChild: PATROL_COUNT,
    superviseReasoningSummaryMaxTokens: REASONING_SUMMARY,
    autoRetryMaxAttempts: AUTO_RETRY_MAX_ATTEMPTS,
  }
  for (const [field, range] of Object.entries(ranges)) {
    const message = `${field} must be an integer in ${range.min}..${range.max}`
    assert.equal(parseSessionConfigPatch({ [field]: range.min })[field], range.min)
    assert.equal(parseSessionConfigPatch({ [field]: range.max })[field], range.max)
    assert.throws(() => parseSessionConfigPatch({ [field]: range.min - 1 }), { name: 'TypeError', message })
    assert.throws(() => parseSessionConfigPatch({ [field]: range.max + 1 }), { name: 'TypeError', message })
    assert.throws(() => parseSessionConfigPatch({ [field]: 1.5 }), { name: 'TypeError', message })
  }
})

test('createSessionToolsDescriptors builds nine strict direct descriptors in wire order', () => {
  const descriptors = createSessionToolsDescriptors()
  assert.deepEqual(descriptors.map((entry) => [
    entry.method,
    entry.parameters.map((parameter) => [parameter.name, parameter.codec.typeSymbol]),
    entry.result.typeSymbol,
  ]), [
    ['get', [['sessionId', 'SessionId']], 'OrchestratorSessionToolsResult'],
    ['set', [['sessionId', 'SessionId'], ['allowedTools', 'OrchestratorToolNames'], ['expectedRevision', 'OrchestratorToolsRevision']], 'OrchestratorSessionToolsResult'],
    ['setConfig', [['sessionId', 'SessionId'], ['config', 'OrchestratorSessionConfigPatch'], ['expectedRevision', 'OrchestratorToolsRevision']], 'OrchestratorSessionToolsResult'],
    ['clear', [['sessionId', 'SessionId'], ['expectedRevision', 'OrchestratorToolsRevision']], 'OrchestratorSessionToolsResult'],
    ['getWorkspaceRouting', [['sessionId', 'SessionId']], 'OrchestratorWorkspaceRoutingResult'],
    ['setWorkspaceRouting', [['sessionId', 'SessionId'], ['config', 'OrchestratorWorkspaceRoutingConfig']], 'OrchestratorWorkspaceRoutingResult'],
    [TOOL_CATALOG_METHOD, [], 'OrchestratorToolCatalogResult'],
    [SESSION_GOVERNANCE_METHOD, [['sessionId', 'SessionId']], 'OrchestratorSessionGovernanceResult'],
    [CLIENT_LOCALE_METHOD, [['locale', 'OrchestratorClientLocale']], 'OrchestratorClientLocaleResult'],
  ])
  for (const entry of descriptors) {
    assert.equal(entry.id, `${SESSION_TOOLS_PACKAGE}/${SESSION_TOOLS_NAMESPACE}/${entry.method}`)
    assert.equal(entry.service, SESSION_TOOLS_NAMESPACE)
    assert.equal(entry.namespace, SESSION_TOOLS_NAMESPACE)
    assert.deepEqual(entry.invocation, { kind: 'direct' })
    assert.equal(entry.result.mode, 'strict')
    assert.equal(typeof entry.result.create, 'function')
    for (const parameter of entry.parameters) {
      assert.equal(parameter.wire, parameter.name)
      assert.equal(parameter.source, 'json')
      assert.equal(parameter.codec.mode, 'strict')
      assert.equal(typeof parameter.codec.create().parse, 'function')
    }
  }
  assert.notEqual(createSessionToolsDescriptors()[0], descriptors[0])
})

test('shared text helpers keep their trimming, separator and sentinel rules', () => {
  assert.equal(normalizeReasoningEffort('  High  '), 'High')
  assert.equal(normalizeReasoningEffort(' OFF '), undefined)
  assert.equal(normalizeReasoningEffort('   '), undefined)
  assert.equal(normalizeReasoningEffort(42), undefined)
  assert.equal(cleanWorkspaceScenario(' Batch\r\n\u2028\u2029 jobs '), 'Batch jobs')
  assert.equal(cleanWorkspaceScenario('\tplain\n'), 'plain')
})
