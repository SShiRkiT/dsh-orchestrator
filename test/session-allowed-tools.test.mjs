import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SESSION_TOOLS_DOMAIN,
  SESSION_TOOLS_NAMESPACE,
  SESSION_TOOLS_PACKAGE,
  SESSION_TOOLS_TABLE,
  SESSION_GOVERNANCE_METHOD,
  TOOL_CATALOG_METHOD,
  CLIENT_LOCALE_METHOD,
  createSessionTools,
  createSessionToolsDescriptors,
  mountSessionToolsRemote,
  parseSessionGovernanceResult,
  parseToolCatalogResult,
} from '../lib/session-tools.js'
import { CONFIG_FIELDS, parseSessionConfigPatch } from '../lib/config-schema.js'
import { COLLABORATION_TOOLS, NATIVE_TEAM_TOOLS } from '../lib/gate.js'
import { DEFAULT_ALLOWED_TOOLS } from '../lib/tool-surface.js'
import { encodeRecordKey } from '../lib/state-store.js'

function defaultConfig(allowedTools = []) {
  const { readOnlyEnabled: _retired, ...base } = legacyConfig(allowedTools)
  return {
    ...base,
    immediateConfigApply: false,
    autoRetryEnabled: true, autoRetryMaxAttempts: 2,
    workerFallbackEnabled: false, workerFallbackMode: 'manual', workerFallbackRoutes: [],
    mainAgentCollaborationEnabled: false, childReusePolicy: 'adaptive', childIdleTimeoutMinutes: 5,
    deleteWorktreeAfterMerge: false,
    superviseReasoningSummaryEnabled: false, superviseReasoningSummaryMaxTokens: 200,
  }
}

const RECOVERY_FIELDS = ['autoRetryEnabled', 'autoRetryMaxAttempts', 'workerFallbackEnabled', 'workerFallbackMode', 'workerFallbackRoutes']

function withoutRecovery(config) {
  const copy = { ...config }
  for (const key of RECOVERY_FIELDS) delete copy[key]
  return copy
}

/** Persisted older full snapshots carried retired readOnlyEnabled; fresh defaults never do. */
function legacyConfig(allowedTools) {
  return {
    enabled: true, worktreeIsolationEnabled: true, readOnlyEnabled: false,
    peerReadOnlyConsultEnabled: false, delegateInheritContextEnabled: false, workerRoute: null,
    workerAgentPreset: '',
    scenarioRoutingEnabled: false, scenarioRoutingEntries: [],
    superviseIntervalSeconds: 600, superviseMaxNoticesPerChild: 3,
    superviseUnlimited: false, allowedTools,
  }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

/** A complete, strict `getSessionGovernance` payload; every call returns fresh containers. */
function sampleGovernance(overrides = {}) {
  return {
    sessionId: 'session-A',
    updatedAt: 1700000000000,
    counts: { running: 1, ended: 1, activeLeases: 1, worktreePendingReview: 1, worktreeTotal: 2 },
    children: [
      {
        childId: 'child-1', agentName: 'worker', label: 'Review', dispatchState: 'running', leaseState: 'held',
        readOnly: false, writeScope: ['src/**', 'docs/**'], cwd: '/workspace',
        worktree: { id: 'wt-1', branch: 'feat/review', state: 'pending-review', conflictFiles: ['src/a.js'] },
        activeRoute: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' },
        routeSource: { kind: 'scenario', scenarioKey: 'review' },
        retryCount: 1, maxRetries: 2, fallbackCount: 1, lastFailureCode: 'PI_AI_ERROR', lastFailureStatus: 503,
        lastTurnEndKind: 'error', lastCancelCause: null, lastRetryReason: 'PI_AI_ERROR',
        lastRetriedAt: 1700000001000, retiredAt: null, reuseStatus: 'active',
      },
      {
        childId: 'child-2', agentName: null, label: null, dispatchState: 'ended', leaseState: 'released',
        readOnly: true, writeScope: [], cwd: null, worktree: null, activeRoute: null,
        routeSource: { kind: 'default' }, retryCount: 0, maxRetries: null, fallbackCount: 0,
        lastFailureCode: null, lastFailureStatus: null, lastTurnEndKind: null, lastCancelCause: null,
        lastRetryReason: null, lastRetriedAt: null, retiredAt: 1700000002000, reuseStatus: null,
      },
    ],
    worktrees: [
      { id: 'wt-1', childId: 'child-1', branch: 'feat/review', state: 'pending-review', label: 'Review', conflictFiles: ['src/a.js'] },
      { id: 'wt-2', childId: null, branch: null, state: 'removed', label: null, conflictFiles: [] },
    ],
    ...overrides,
  }
}

/** Host-compatible storage fixture; preserves disk state on reopen and enforces single ownership. */
function memoryFacility({ rows = new Map(), hooks = {} } = {}) {
  let held = false
  const events = []
  return {
    rows, events,
    async open(spec) {
      assert.equal(spec.name, SESSION_TOOLS_DOMAIN)
      assert.equal(spec.version, 1)
      assert.deepEqual(Object.keys(spec.tables), [SESSION_TOOLS_TABLE])
      assert.equal(held, false, 'opening an already-held domain')
      held = true
      events.push('open')
      const schema = spec.tables[SESSION_TOOLS_TABLE].valueSchema
      return {
        table(name) {
          assert.equal(name, SESSION_TOOLS_TABLE)
          return {
            entries: () => rows.entries(),
            async put(key, value) {
              const result = await hooks.put?.(key, value)
              if (result === false) return false
              rows.set(key, schema.parse(structuredClone(value)))
            },
            async delete(key) {
              const result = await hooks.delete?.(key)
              return result === false ? false : rows.delete(key)
            },
          }
        },
        async close() {
          await hooks.close?.()
          assert.equal(held, true)
          held = false
          events.push('close')
        },
      }
    },
  }
}

test('scoped records are durable and preserve explicit empty/default snapshots', async (t) => {
  const facility = memoryFacility()
  const original = ['delegate', 'orchestrate']
  let globalAllowed = original
  const create = () => createSessionTools({ facility, globalAllowedFor: () => globalAllowed })
  const first = create()
  t.after(() => first.close())
  const a = await first.get('会话:A')
  const b = await first.get('B')
  assert.deepEqual(a, { sessionId: '会话:A', enabled: false, allowedTools: original, config: defaultConfig(original), revision: a.revision, storageReady: true })
  const custom = await first.set(a.sessionId, ['delegate', 'read', 'delegate'], a.revision)
  assert.deepEqual(custom.allowedTools, ['delegate', 'read'])
  const key = encodeRecordKey(a.sessionId)
  assert.deepEqual(facility.rows.get(key), {
    sessionId: a.sessionId, config: { allowedTools: ['delegate', 'read'] }, revision: a.revision + 1,
    updatedAt: facility.rows.get(key).updatedAt,
  })
  const empty = await first.set(a.sessionId, [], custom.revision)
  assert.deepEqual(first.getSessionOverride(a.sessionId), { active: true, allowedTools: [], revision: empty.revision })
  assert.deepEqual(await first.get('B'), b)
  assert.deepEqual(await first.set('B', original, b.revision), {
    ...b, enabled: true, revision: b.revision + 1,
  })
  await first.close()

  const reopened = create()
  t.after(() => reopened.close())
  assert.deepEqual(await reopened.get(a.sessionId), empty)
  globalAllowed = ['glob']
  assert.deepEqual((await reopened.get('B')).allowedTools, original)
  const cleared = await reopened.clear(a.sessionId, empty.revision)
  assert.deepEqual(cleared, { ...empty, enabled: false, allowedTools: ['glob'], config: defaultConfig(['glob']), revision: empty.revision + 1 })
  assert.equal(facility.rows.has(key), false)
  assert.deepEqual(globalAllowed, ['glob'])
  const stale = await reopened.set(a.sessionId, ['read'], empty.revision)
  assert.equal(stale.error.code, 'REVISION_CONFLICT')
})

test('context inheritance snapshots isolate sessions, copy live defaults and survive reopening', async (t) => {
  const facility = memoryFacility()
  let global = { delegateInheritContextEnabled: true }
  const create = () => createSessionTools({ facility, globalConfigFor: () => global })
  const controller = create()
  t.after(() => controller.close())
  const a = await controller.get('A')
  assert.equal(a.config.delegateInheritContextEnabled, true)
  const snapshot = await controller.setConfig('A', a.config, a.revision)
  assert.equal(facility.rows.get(encodeRecordKey('A')).config.delegateInheritContextEnabled, true)
  const local = await controller.setConfig('A', { delegateInheritContextEnabled: false }, snapshot.revision)
  assert.equal(local.config.delegateInheritContextEnabled, false)
  assert.equal(controller.resolveSessionConfig({ session: { id: 'A' } }).delegateInheritContextEnabled, false)
  assert.equal(controller.resolveSessionConfig('B').delegateInheritContextEnabled, true)
  const child = { session: { id: 'child', header: { parentSession: 'A', delegationDepth: 1 } } }
  assert.equal(controller.resolveSessionConfig(child).delegateInheritContextEnabled, false)
  const b = await controller.get('B')
  const copied = await controller.setConfig('B', b.config, b.revision)
  global = { delegateInheritContextEnabled: false }
  assert.equal(controller.resolveSessionConfig('B').delegateInheritContextEnabled, true)
  assert.equal(controller.resolveSessionConfig('C').delegateInheritContextEnabled, false)
  await controller.close()

  const reopened = create()
  t.after(() => reopened.close())
  assert.deepEqual(await reopened.get('A'), local)
  assert.deepEqual(await reopened.get('B'), copied)
  global = { delegateInheritContextEnabled: true }
  const cleared = await reopened.clear('A', local.revision)
  assert.equal(cleared.enabled, false)
  assert.equal(cleared.config.delegateInheritContextEnabled, true)
})

for (const preScenarioRouting of [false, true]) {
  test(`old full ${preScenarioRouting ? 'pre-scenario' : 'eleven-field'} snapshots keep context inheritance disabled`, async (t) => {
    const config = defaultConfig(['delegate'])
    delete config.delegateInheritContextEnabled
    delete config.workerAgentPreset
    if (preScenarioRouting) {
      delete config.scenarioRoutingEnabled
      delete config.scenarioRoutingEntries
    }
    const row = { sessionId: 'old', config, revision: 7, updatedAt: 100 }
    const facility = memoryFacility({ rows: new Map([[encodeRecordKey('old'), row]]) })
    const create = () => createSessionTools({ facility, globalConfigFor: () => ({ delegateInheritContextEnabled: true }) })
    const controller = create()
    t.after(() => controller.close())
    const old = await controller.get('old')
    assert.equal(old.storageReady, true)
    assert.equal(old.config.delegateInheritContextEnabled, false)
    assert.equal(controller.resolveSessionConfig('fresh').delegateInheritContextEnabled, true)
    assert.deepEqual(facility.rows.get(encodeRecordKey('old')), row, 'hydration must not rewrite disk')
    const saved = await controller.setConfig('old', { superviseUnlimited: true }, old.revision)
    assert.equal(saved.config.delegateInheritContextEnabled, false)
    assert.equal(facility.rows.get(encodeRecordKey('old')).config.delegateInheritContextEnabled, false)
    await controller.close()
    const reopened = create()
    t.after(() => reopened.close())
    assert.deepEqual(await reopened.get('old'), saved)
  })
}

for (const legacyEnvelope of [false, true]) {
  test(`${legacyEnvelope ? 'legacy' : 'config'} whitelist-only records keep inheriting context defaults`, async (t) => {
    const row = { sessionId: 'old', revision: 7, updatedAt: 100,
      ...(legacyEnvelope ? { allowedTools: [] } : { config: { allowedTools: [] } }),
    }
    let global = { delegateInheritContextEnabled: true }
    const facility = memoryFacility({ rows: new Map([[encodeRecordKey('old'), row]]) })
    const controller = createSessionTools({ facility, globalConfigFor: () => global })
    t.after(() => controller.close())
    const old = await controller.get('old')
    assert.equal(old.storageReady, true)
    assert.equal(old.config.delegateInheritContextEnabled, true)
    assert.deepEqual(old.allowedTools, [])
    const saved = await controller.set('old', ['read'], old.revision)
    assert.deepEqual(facility.rows.get(encodeRecordKey('old')).config, { allowedTools: ['read'] })
    global = { delegateInheritContextEnabled: false }
    assert.equal(controller.resolveSessionConfig('old').delegateInheritContextEnabled, false)
    assert.deepEqual((await controller.get('old')).allowedTools, saved.allowedTools)
  })
}

const invalidContextSettings = ['true', 'false', 0, 1, null, undefined, [], {}]

test('context inheritance patches and strict results accept only booleans', async (t) => {
  const facility = memoryFacility()
  const controller = createSessionTools({ facility })
  t.after(() => controller.close())
  const before = await controller.get('A')
  const descriptor = createSessionToolsDescriptors().find(({ method }) => method === 'setConfig')
  const patch = descriptor.parameters.find(({ name }) => name === 'config').codec.create().parse
  const result = descriptor.result.create().parse
  for (const value of [false, true]) {
    assert.deepEqual(patch({ delegateInheritContextEnabled: value }), { delegateInheritContextEnabled: value })
    const state = { ...before, config: { ...before.config, delegateInheritContextEnabled: value } }
    assert.deepEqual(result(state), state)
  }
  for (const value of invalidContextSettings) {
    const changes = { delegateInheritContextEnabled: value }
    assert.throws(() => patch(changes), /delegateInheritContextEnabled must be a boolean/)
    assert.throws(() => result({ ...before, config: { ...before.config, ...changes } }), /must be a boolean/)
    assert.equal((await controller.setConfig('A', changes, before.revision)).error.code, 'INVALID_ARGUMENT')
    assert.deepEqual(await controller.get('A'), before)
    assert.equal(facility.rows.size, 0)
  }
  const missing = { ...before.config }
  delete missing.delegateInheritContextEnabled
  assert.throws(() => result({ ...before, config: missing }), TypeError)
  assert.throws(() => patch({ unknown: false }), /unknown config field/)
})

test('corrupt stored context inheritance values fail hydration without accepting writes', async (t) => {
  for (const delegateInheritContextEnabled of invalidContextSettings) {
    const row = { sessionId: 'A', revision: 7, updatedAt: 100,
      config: { ...defaultConfig(), delegateInheritContextEnabled },
    }
    const facility = memoryFacility({ rows: new Map([[encodeRecordKey('A'), row]]) })
    const controller = createSessionTools({ facility })
    t.after(() => controller.close())
    const state = await controller.get('A')
    assert.equal(state.storageReady, false)
    assert.equal((await controller.setConfig('A', { delegateInheritContextEnabled: true }, state.revision)).error.code,
      'STORAGE_UNAVAILABLE')
    assert.deepEqual(facility.rows.get(encodeRecordKey('A')), row)
  }
})

test('stored mainRoute and other unknown fields hydrate, stay in raw history on read, and save canonical config', async (t) => {
  const key = encodeRecordKey('legacy-root')
  const workerRoute = { provider: 'worker', model: 'retained' }
  const row = {
    sessionId: 'legacy-root', revision: 7, updatedAt: 100,
    config: {
      mainRoute: { obsolete: 'unvalidated' },
      retiredScenarioRoutes: [{ scenario: '旧场景', provider: 'retired', model: 'pinned' }],
      workerRoute, readOnlyEnabled: true, allowedTools: ['read'],
    },
  }
  const stored = structuredClone(row)
  const rows = new Map([[key, row]])
  const facility = memoryFacility({ rows })
  const currentSelection = t.mock.fn()
  const mutate = t.mock.fn()
  const select = t.mock.fn()
  const resolveCallConfig = t.mock.fn()
  const controller = createSessionTools({ facility, ctx: {
    agentDefaultModel: { currentSelection, mutate }, llm: { resolveCallConfig },
    agents: new Map([['legacy-root', { id: 'legacy-root', session: { id: 'legacy-root' }, model: { select } }]]),
  } })
  t.after(() => controller.close())
  assert.throws(() => parseSessionConfigPatch({ mainRoute: null }), /unknown config field: mainRoute/)
  assert.deepEqual(parseSessionConfigPatch({ mainRoute: null, readOnlyEnabled: true }, { ignoreUnknown: true }), {})
  assert.deepEqual(parseSessionConfigPatch({ readOnlyEnabled: true }), {})
  const descriptors = createSessionToolsDescriptors()
  const parsePatch = descriptors.find(({ method }) => method === 'setConfig').parameters
    .find(({ name }) => name === 'config').codec.create().parse
  const parseState = descriptors.find(({ method }) => method === 'get').result.create().parse
  const state = await controller.get('legacy-root')
  assert.equal(state.storageReady, true)
  assert.equal(state.enabled, true)
  assert.equal(state.revision, 7)
  assert.deepEqual(state.config.workerRoute, workerRoute)
  assert.equal(Object.hasOwn(state.config, 'readOnlyEnabled'), false)
  assert.deepEqual(state.config.allowedTools, ['read'])
  assert.equal(Object.hasOwn(state.config, 'mainRoute'), false)
  assert.equal(Object.hasOwn(state.config, 'retiredScenarioRoutes'), false)
  assert.deepEqual(parseState(state), state)
  assert.deepEqual(rows.get(key), stored, 'reading does not rewrite history')
  assert.throws(() => parseState({ ...state, config: { ...state.config, mainRoute: null } }), TypeError)
  for (const [field, patch] of [
    ['mainRoute', { mainRoute: null }],
    ['mainRoute', { mainRoute: { provider: 'p', model: 'm' } }],
    ['retiredScenarioRoutes', { retiredScenarioRoutes: [] }],
  ]) {
    assert.throws(() => parsePatch(patch), new RegExp(`unknown config field: ${field}`))
    const rejected = await controller.setConfig(state.sessionId, patch, state.revision)
    assert.equal(rejected.error.code, 'INVALID_ARGUMENT')
    assert.equal(rejected.error.message, `unknown config field: ${field}`)
    assert.deepEqual(rows.get(key), stored, 'a rejected write leaves the stored row untouched')
  }
  const mixed = await controller.setConfig('legacy-root', { readOnlyEnabled: false, mainRoute: null }, state.revision)
  assert.equal(mixed.error.code, 'INVALID_ARGUMENT')
  assert.equal(mixed.error.message, 'unknown config field: mainRoute')
  assert.deepEqual(rows.get(key), stored, 'a mixed patch is rejected as a whole')
  const saved = await controller.setConfig(state.sessionId, { superviseUnlimited: true }, state.revision)
  assert.equal(saved.error, undefined)
  assert.equal(saved.storageReady, true)
  assert.equal(saved.enabled, true)
  assert.equal(saved.revision, 8)
  assert.equal(saved.config.superviseUnlimited, true)
  assert.equal(Object.hasOwn(saved.config, 'readOnlyEnabled'), false)
  assert.deepEqual(saved.config.workerRoute, workerRoute)
  assert.deepEqual(saved.config.allowedTools, ['read'])
  assert.deepEqual(Object.keys(saved.config).sort(), [...CONFIG_FIELDS].sort())
  const persisted = rows.get(key)
  assert.equal(persisted.revision, 8)
  assert.deepEqual(Object.keys(persisted).sort(), ['config', 'revision', 'sessionId', 'updatedAt'])
  assert.deepEqual(persisted.config, { workerRoute, allowedTools: ['read'], superviseUnlimited: true })
  assert.equal(Object.hasOwn(persisted.config, 'mainRoute'), false)
  assert.equal(Object.hasOwn(persisted.config, 'retiredScenarioRoutes'), false)
  await controller.close()
  const reopened = createSessionTools({ facility })
  t.after(() => reopened.close())
  const again = await reopened.get(state.sessionId)
  assert.deepEqual(again, saved)
  assert.deepEqual(rows.get(key), persisted)
  const retiredOnly = await reopened.setConfig(state.sessionId, { readOnlyEnabled: 'stale-value' }, again.revision)
  assert.equal(retiredOnly.error, undefined, JSON.stringify(retiredOnly))
  assert.equal(Object.hasOwn(retiredOnly.config, 'readOnlyEnabled'), false)
  assert.equal(Object.hasOwn(rows.get(key).config, 'readOnlyEnabled'), false)
  for (const fn of [currentSelection, mutate, select, resolveCallConfig]) assert.equal(fn.mock.callCount(), 0)
})

test('scenario settings are normalized, copied, bounded and validated before storage', async (t) => {
  const facility = memoryFacility()
  const controller = createSessionTools({ facility })
  t.after(() => controller.close())
  const initial = await controller.get('A')
  const entries = [
    { scenario: ' 调研\r\n文档 ', provider: ' p ', model: ' m ', reasoningEffort: ' high ', scenarioLabel: ' 调研 ' },
    { scenario: '实现', provider: 'p', model: 'm2', reasoningEffort: '   ' },
  ]
  const saved = await controller.setConfig('A', {
    scenarioRoutingEnabled: true, scenarioRoutingEntries: entries, allowedTools: ['read', 'read'],
  }, initial.revision)
  const expected = [
    { scenario: '调研文档', provider: 'p', model: 'm', reasoningEffort: 'high', scenarioLabel: '调研' },
    { scenario: '实现', provider: 'p', model: 'm2' },
  ]
  assert.equal(saved.config.scenarioRoutingEnabled, true)
  assert.deepEqual(saved.config.scenarioRoutingEntries, expected)
  assert.deepEqual(saved.allowedTools, ['read'])
  entries[0].model = 'mutated-input'
  saved.config.scenarioRoutingEntries[0].model = 'mutated-result'
  assert.deepEqual(controller.resolveSessionConfig('A').scenarioRoutingEntries, expected)
  assert.deepEqual(facility.rows.get(encodeRecordKey('A')).config.scenarioRoutingEntries, expected)
  const maximal = Array.from({ length: 64 }, (_, index) => ({ ...expected[0], scenario: String(index) }))
  const bounded = await controller.setConfig('A', { scenarioRoutingEntries: maximal }, saved.revision)
  assert.equal(bounded.config.scenarioRoutingEntries.length, 64)
  for (const patch of [
    { scenarioRoutingEnabled: 'true' }, { scenarioRoutingEnabled: null },
    { scenarioRoutingEntries: null }, { scenarioRoutingEntries: {} },
    { scenarioRoutingEntries: [...maximal, expected[0]] },
    { scenarioRoutingEntries: [null] }, { scenarioRoutingEntries: Array(1) },
    { scenarioRoutingEntries: [{ ...expected[0], provider: ' ' }] },
    { scenarioRoutingEntries: [{ ...expected[0], reasoningEffort: 1 }] },
    { scenarioRoutingEntries: [{ ...expected[0], extra: true }] },
  ]) {
    assert.equal((await controller.setConfig('A', patch, bounded.revision)).error.code, 'INVALID_ARGUMENT')
    assert.deepEqual(await controller.get('A'), bounded)
  }
  const disabled = await controller.setConfig('A', { scenarioRoutingEnabled: false, scenarioRoutingEntries: [] }, bounded.revision)
  assert.equal(disabled.config.scenarioRoutingEnabled, false)
  assert.deepEqual(disabled.config.scenarioRoutingEntries, [])
})


test('recovery settings validate, normalize, and persist through the strict codecs', async (t) => {
  const facility = memoryFacility()
  const controller = createSessionTools({ facility })
  t.after(() => controller.close())
  const before = await controller.get('A')
  const descriptor = createSessionToolsDescriptors().find(({ method }) => method === 'setConfig')
  const patch = descriptor.parameters.find(({ name }) => name === 'config').codec.create().parse
  const result = descriptor.result.create().parse

  assert.equal(before.config.autoRetryEnabled, true)
  assert.equal(before.config.autoRetryMaxAttempts, 2)
  assert.equal(before.config.workerFallbackEnabled, false)
  assert.equal(before.config.workerFallbackMode, 'manual')
  assert.deepEqual(before.config.workerFallbackRoutes, [])
  assert.equal(result(before).config.autoRetryEnabled, true)

  // Reasoning effort is trimmed; blank and case-insensitive 'off' mean "unset".
  assert.deepEqual(patch({ workerRoute: { provider: ' p ', model: ' m ', reasoningEffort: ' OFF ' } }), {
    workerRoute: { provider: 'p', model: 'm' },
  })
  assert.deepEqual(patch({ workerRoute: { provider: 'p', model: 'm', reasoningEffort: '  ' } }), {
    workerRoute: { provider: 'p', model: 'm' },
  })
  assert.deepEqual(patch({ workerRoute: { provider: 'p', model: 'm', reasoningEffort: ' High ' } }), {
    workerRoute: { provider: 'p', model: 'm', reasoningEffort: 'High' },
  })

  const routes = [
    { provider: ' p ', model: ' m ', reasoningEffort: ' High ' },
    { provider: ' q ', model: ' n ', reasoningEffort: ' oFf ' },
    { provider: ' r ', model: ' s ', reasoningEffort: '   ' },
  ]
  const expectedRoutes = [
    { provider: 'p', model: 'm', reasoningEffort: 'High' },
    { provider: 'q', model: 'n' },
    { provider: 'r', model: 's' },
  ]
  const changes = {
    autoRetryEnabled: false, autoRetryMaxAttempts: 3,
    workerFallbackEnabled: true, workerFallbackMode: 'auto',
    workerFallbackRoutes: routes,
  }
  assert.deepEqual(patch(changes), { ...changes, workerFallbackRoutes: expectedRoutes })
  assert.deepEqual(patch({ workerFallbackRoutes: [{ provider: 'p', model: 'm', reasoningEffort: undefined }] }), {
    workerFallbackRoutes: [{ provider: 'p', model: 'm' }],
  })
  const maxRoutes = Array.from({ length: 16 }, (_, index) => ({ provider: 'p' + index, model: 'm' + index }))
  assert.equal(patch({ workerFallbackRoutes: maxRoutes }).workerFallbackRoutes.length, 16)
  assert.deepEqual(patch({ workerFallbackRoutes: [] }), { workerFallbackRoutes: [] })

  const saved = await controller.setConfig('A', changes, before.revision)
  assert.equal(saved.config.autoRetryEnabled, false)
  assert.equal(saved.config.autoRetryMaxAttempts, 3)
  assert.equal(saved.config.workerFallbackEnabled, true)
  assert.equal(saved.config.workerFallbackMode, 'auto')
  assert.deepEqual(saved.config.workerFallbackRoutes, expectedRoutes)
  assert.deepEqual(result(saved), saved)
  assert.deepEqual(controller.resolveSessionConfig('A'), saved.config)

  for (const [field, values] of [
    ['autoRetryEnabled', [null, 0, 1, 'true', [], {}]],
    ['autoRetryMaxAttempts', [-1, 4, 1.5, '2', null, undefined, NaN]],
    ['workerFallbackEnabled', [null, 0, 1, 'true', [], {}]],
    ['workerFallbackMode', ['AUTO', 'manual ', '', null, 1, 'sometimes']],
    ['workerFallbackRoutes', [null, {}, 'routes', Array(17).fill(maxRoutes[0]), [null]]],
  ]) {
    for (const value of values) {
      assert.throws(() => patch({ [field]: value }), TypeError, field + '=' + String(value))
      assert.equal((await controller.setConfig('A', { [field]: value }, saved.revision)).error.code, 'INVALID_ARGUMENT')
    }
  }
  for (const badRoute of [
    null, [], { provider: 'p' }, { provider: ' ', model: 'm' }, { provider: 'p', model: '  ' },
    { provider: 'p', model: 'm', reasoningEffort: 3 }, { provider: 'p', model: 'm', reasoningEffort: null },
    { provider: 'p', model: 'm', extra: true },
  ]) {
    assert.throws(() => patch({ workerFallbackRoutes: [badRoute] }), TypeError)
  }
  assert.throws(() => patch({ workerFallbackMode: 'AUTO' }), /workerFallbackMode must be manual or auto/)
  assert.deepEqual(await controller.get('A'), saved)

  for (const value of [0, 1, 2, 3]) {
    assert.deepEqual(patch({ autoRetryMaxAttempts: value }), { autoRetryMaxAttempts: value })
  }
  assert.deepEqual(patch({ workerFallbackMode: 'manual' }), { workerFallbackMode: 'manual' })
})

test('strict session results backfill legacy recovery defaults and reject malformed or unknown fields', async (t) => {
  const controller = createSessionTools({ facility: memoryFacility() })
  t.after(() => controller.close())
  const state = await controller.get('A')
  const result = createSessionToolsDescriptors().find(({ method }) => method === 'get').result.create().parse

  assert.deepEqual(result(state), state)
  const legacy = { ...state, config: withoutRecovery(state.config) }
  assert.deepEqual(result(legacy), state)
  for (const key of RECOVERY_FIELDS) {
    const config = { ...state.config }
    delete config[key]
    assert.deepEqual(result({ ...state, config }), state)
  }
  for (const [key, value] of [
    ['autoRetryEnabled', 1], ['autoRetryMaxAttempts', 4], ['workerFallbackEnabled', 'true'],
    ['workerFallbackMode', 'sometimes'], ['workerFallbackRoutes', { provider: 'p', model: 'm' }],
    ['workerFallbackRoutes', [{ provider: 'p', model: 'm', extra: true }]],
    ['workerFallbackRoutes', Array(17).fill({ provider: 'p', model: 'm' })],
  ]) {
    assert.throws(() => result({ ...state, config: { ...state.config, [key]: value } }), TypeError)
  }
  assert.throws(() => result({ ...state, config: { ...state.config, extraRecovery: true } }), TypeError)
  for (const key of ['scenarioRoutingEntries', 'delegateInheritContextEnabled', 'workerAgentPreset', 'allowedTools']) {
    const config = { ...state.config }
    delete config[key]
    assert.throws(() => result({ ...state, config }), TypeError, key)
  }
})

test('recovery routes and scenario fallback chains stay isolated from callers at every boundary', async (t) => {
  const facility = memoryFacility()
  const globalRoutes = [{ provider: 'global', model: 'fallback', reasoningEffort: 'low' }]
  const global = { workerFallbackRoutes: globalRoutes, autoRetryEnabled: false }
  const controller = createSessionTools({ facility, globalConfigFor: () => global })
  t.after(() => controller.close())

  const resolvedGlobal = controller.resolveSessionConfig('B')
  assert.deepEqual(resolvedGlobal.workerFallbackRoutes, globalRoutes)
  assert.equal(resolvedGlobal.autoRetryEnabled, false)
  resolvedGlobal.workerFallbackRoutes[0].model = 'mutated-global-result'
  resolvedGlobal.workerFallbackRoutes.push({ provider: 'evil', model: 'evil' })
  assert.deepEqual(controller.resolveSessionConfig('B').workerFallbackRoutes, globalRoutes)
  assert.deepEqual(globalRoutes, [{ provider: 'global', model: 'fallback', reasoningEffort: 'low' }])

  const before = await controller.get('A')
  const routeInput = [{ provider: ' p ', model: ' m ', reasoningEffort: ' HIGH ' }]
  const fallbackInput = [{ provider: ' q ', model: ' n ', reasoningEffort: ' OFF ' }]
  const entryInput = { scenario: ' Review ', provider: ' p ', model: ' m ', enabled: false, fallbackRoutes: fallbackInput }
  const saved = await controller.setConfig('A', {
    workerFallbackRoutes: routeInput,
    scenarioRoutingEntries: [entryInput],
  }, before.revision)
  const expectedRoutes = [{ provider: 'p', model: 'm', reasoningEffort: 'HIGH' }]
  const expectedEntries = [{ scenario: 'Review', provider: 'p', model: 'm', enabled: false, fallbackRoutes: [{ provider: 'q', model: 'n' }] }]
  assert.deepEqual(saved.config.workerFallbackRoutes, expectedRoutes)
  assert.deepEqual(saved.config.scenarioRoutingEntries, expectedEntries)
  assert.notEqual(saved.config.workerFallbackRoutes, routeInput)
  assert.notEqual(saved.config.workerFallbackRoutes[0], routeInput[0])
  assert.notEqual(saved.config.scenarioRoutingEntries[0].fallbackRoutes, fallbackInput)

  routeInput[0].model = 'input-mutated'
  fallbackInput[0].model = 'input-fallback-mutated'
  entryInput.enabled = true
  saved.config.workerFallbackRoutes[0].model = 'result-mutated'
  saved.config.scenarioRoutingEntries[0].fallbackRoutes[0].model = 'result-fallback-mutated'
  saved.config.scenarioRoutingEntries[0].fallbackRoutes.push({ provider: 'x', model: 'y' })
  const resolved = controller.resolveSessionConfig('A')
  assert.deepEqual(resolved.workerFallbackRoutes, expectedRoutes)
  assert.deepEqual(resolved.scenarioRoutingEntries, expectedEntries)
  assert.deepEqual(facility.rows.get(encodeRecordKey('A')).config.workerFallbackRoutes, expectedRoutes)
  assert.deepEqual(facility.rows.get(encodeRecordKey('A')).config.scenarioRoutingEntries, expectedEntries)

  resolved.workerFallbackRoutes[0].model = 'resolved-mutated'
  resolved.scenarioRoutingEntries[0].fallbackRoutes[0].model = 'resolved-fallback-mutated'
  assert.deepEqual(controller.resolveSessionConfig('A').workerFallbackRoutes, expectedRoutes)
  assert.deepEqual(controller.resolveSessionConfig('A').scenarioRoutingEntries, expectedEntries)

  const result = createSessionToolsDescriptors().find(({ method }) => method === 'get').result.create().parse
  const echoed = result(await controller.get('A'))
  echoed.config.workerFallbackRoutes[0].model = 'echo-mutated'
  echoed.config.scenarioRoutingEntries[0].fallbackRoutes[0].model = 'echo-fallback-mutated'
  assert.deepEqual(controller.resolveSessionConfig('A').workerFallbackRoutes, expectedRoutes)
  assert.deepEqual(controller.resolveSessionConfig('A').scenarioRoutingEntries, expectedEntries)

  const cleared = await controller.setConfig('A', { workerFallbackRoutes: [] }, (await controller.get('A')).revision)
  assert.deepEqual(cleared.config.workerFallbackRoutes, [])
  assert.deepEqual(cleared.config.scenarioRoutingEntries, expectedEntries)
  const noFallback = await controller.setConfig('A', {
    scenarioRoutingEntries: [{ scenario: 'Review', provider: 'p', model: 'm', fallbackRoutes: [] }],
  }, cleared.revision)
  assert.deepEqual(noFallback.config.scenarioRoutingEntries, [{ scenario: 'Review', provider: 'p', model: 'm', fallbackRoutes: [] }])
  assert.deepEqual(facility.rows.get(encodeRecordKey('A')).config.scenarioRoutingEntries, noFallback.config.scenarioRoutingEntries)
})

test('scenario entries keep optional enabled and fallbackRoutes only when explicitly provided', async (t) => {
  const facility = memoryFacility()
  const controller = createSessionTools({ facility })
  t.after(() => controller.close())
  const before = await controller.get('A')
  const descriptor = createSessionToolsDescriptors().find(({ method }) => method === 'setConfig')
  const patch = descriptor.parameters.find(({ name }) => name === 'config').codec.create().parse
  const result = descriptor.result.create().parse

  const clean = { scenario: 'Batch', provider: 'p', model: 'm' }
  assert.deepEqual(patch({ scenarioRoutingEntries: [clean] }), { scenarioRoutingEntries: [clean] })
  assert.deepEqual(patch({ scenarioRoutingEntries: [{ ...clean, enabled: undefined, fallbackRoutes: undefined }] }), {
    scenarioRoutingEntries: [clean],
  })
  const dirty = { scenario: ' Batch ', provider: ' p ', model: ' m ', enabled: false, fallbackRoutes: [
    { provider: ' a ', model: ' b ', reasoningEffort: ' HIGH ' },
    { provider: ' c ', model: ' d ', reasoningEffort: ' OFF ' },
  ] }
  const expectedDirty = { scenario: 'Batch', provider: 'p', model: 'm', enabled: false, fallbackRoutes: [
    { provider: 'a', model: 'b', reasoningEffort: 'HIGH' },
    { provider: 'c', model: 'd' },
  ] }
  const expectedEmpty = { scenario: 'Empty', provider: 'p', model: 'm', enabled: true, fallbackRoutes: [] }
  assert.deepEqual(patch({ scenarioRoutingEntries: [dirty, { scenario: 'Empty', provider: 'p', model: 'm', enabled: true, fallbackRoutes: [] }] }), {
    scenarioRoutingEntries: [expectedDirty, expectedEmpty],
  })
  assert.equal(dirty.provider, ' p ', 'parsing must not mutate the caller input')

  for (const entry of [
    { ...clean, enabled: 'true' }, { ...clean, enabled: 0 }, { ...clean, enabled: null },
    { ...clean, fallbackRoutes: null }, { ...clean, fallbackRoutes: {} }, { ...clean, fallbackRoutes: [null] },
    { ...clean, fallbackRoutes: [{ provider: 'p', model: 'm', extra: true }] },
    { ...clean, fallbackRoutes: [{ provider: ' ', model: 'm' }] },
    { ...clean, fallbackRoutes: [{ provider: 'p', model: 'm', reasoningEffort: 1 }] },
    { ...clean, fallbackRoutes: Array.from({ length: 17 }, () => ({ provider: 'p', model: 'm' })) },
    { ...clean, fallbackRoutes: 'not-an-array' },
  ]) {
    assert.throws(() => patch({ scenarioRoutingEntries: [entry] }), TypeError)
  }

  const entries = [dirty, { ...clean, scenario: 'Legacy' }, expectedEmpty]
  const saved = await controller.setConfig('A', { scenarioRoutingEntries: entries }, before.revision)
  assert.deepEqual(saved.config.scenarioRoutingEntries, [expectedDirty, { ...clean, scenario: 'Legacy' }, expectedEmpty])
  assert.equal(Object.hasOwn(saved.config.scenarioRoutingEntries[1], 'enabled'), false)
  assert.equal(Object.hasOwn(saved.config.scenarioRoutingEntries[1], 'fallbackRoutes'), false)
  assert.deepEqual(saved.config.scenarioRoutingEntries[0].fallbackRoutes, expectedDirty.fallbackRoutes)
  assert.deepEqual(saved.config.scenarioRoutingEntries[2].fallbackRoutes, [])
  assert.deepEqual(result(saved), saved)
  const rejected = await controller.setConfig('A', { scenarioRoutingEntries: [{ ...clean, enabled: 'yes' }] }, saved.revision)
  assert.equal(rejected.error.code, 'INVALID_ARGUMENT')
  assert.deepEqual(await controller.get('A'), saved)
})


test('removed mainRoute settings are rejected without any model service calls', async (t) => {
  const currentSelection = t.mock.fn()
  const select = t.mock.fn()
  const resolveCallConfig = t.mock.fn()
  const controller = createSessionTools({ facility: memoryFacility(), ctx: {
    agentDefaultModel: { currentSelection }, llm: { resolveCallConfig },
    agents: new Map([['A', { id: 'A', session: { id: 'A' }, model: { select } }]]),
  } })
  t.after(() => controller.close())
  const before = await controller.get('A')
  for (const mainRoute of [null, { provider: 'p', model: 'm' }]) {
    const result = await controller.setConfig('A', { mainRoute }, before.revision)
    assert.equal(result.error.code, 'INVALID_ARGUMENT')
    assert.match(result.error.message, /unknown config field: mainRoute/)
  }
  assert.deepEqual(await controller.get('A'), before)
  assert.equal(currentSelection.mock.callCount(), 0)
  assert.equal(select.mock.callCount(), 0)
  assert.equal(resolveCallConfig.mock.callCount(), 0)
})

test('clearing a scenario override immediately inherits the latest global configuration', async (t) => {
  const first = [{ scenario: '全局调研', provider: 'global', model: 'first' }]
  const local = [{ scenario: '会话实现', provider: 'session', model: 'local' }]
  let global = { scenarioRoutingEnabled: true, scenarioRoutingEntries: first }
  const controller = createSessionTools({ facility: memoryFacility(), globalConfigFor: () => global })
  t.after(() => controller.close())
  const before = await controller.get('A')
  const overridden = await controller.setConfig('A', {
    scenarioRoutingEnabled: false, scenarioRoutingEntries: local,
  }, before.revision)
  const latest = [{ scenario: '全局审查', provider: 'global', model: 'latest' }]
  global = { scenarioRoutingEnabled: true, scenarioRoutingEntries: latest }
  assert.equal(controller.resolveSessionConfig('A').scenarioRoutingEnabled, false)
  assert.deepEqual(controller.resolveSessionConfig('A').scenarioRoutingEntries, local)
  assert.deepEqual(controller.resolveSessionConfig('B'), { ...defaultConfig(), ...global })
  const cleared = await controller.clear('A', overridden.revision)
  assert.equal(cleared.enabled, false)
  assert.deepEqual(cleared.config, { ...defaultConfig(), ...global })
})

test('the synchronous resolver layers defaults, explicit arrays, Team priority and child exemption', async (t) => {
  const controller = createSessionTools({ facility: memoryFacility() })
  t.after(() => controller.close())
  const a = { session: { id: 'A' } }
  const b = { sessionId: 'B' }
  const child = { session: { id: 'A', header: { delegationDepth: 1 } } }
  const [team] = NATIVE_TEAM_TOOLS
  const options = { catalog: [team], defaultAllowed: ['delegate'], globalAllowed: undefined }
  assert.deepEqual(controller.resolveAllowedTools(a, options), ['delegate', team])
  assert.deepEqual(controller.resolveAllowedTools(a, { ...options, globalAllowed: [] }), [])
  const initial = await controller.get('A')
  const withTeam = await controller.set('A', ['read', ...NATIVE_TEAM_TOOLS], initial.revision)
  assert.deepEqual(controller.resolveAllowedTools(a, options), ['read', ...NATIVE_TEAM_TOOLS])
  await controller.set('A', ['read'], withTeam.revision)
  assert.deepEqual(controller.resolveAllowedTools(a, options), ['read'])
  assert.deepEqual(controller.resolveAllowedTools(b, options), ['delegate', team])
  assert.equal(controller.resolveAllowedTools(child, options), undefined)
})

test('a writing revision commits only after durability and concurrent CAS has one winner', async (t) => {
  const entered = deferred()
  const durable = deferred()
  let puts = 0
  const facility = memoryFacility({ hooks: { async put() {
    puts += 1
    entered.resolve()
    await durable.promise
  } } })
  const controller = createSessionTools({ facility })
  t.after(() => { durable.resolve(); return controller.close() })
  const initial = await controller.get('A')
  const names = ['first']
  const first = controller.set('A', names, initial.revision)
  names.push('mutated later')
  const second = controller.set('A', ['second'], initial.revision)
  await entered.promise
  assert.deepEqual(await controller.get('A'), initial)
  assert.equal(facility.rows.size, 0)
  durable.resolve()
  assert.deepEqual(await first, { ...initial, enabled: true, allowedTools: ['first'], config: defaultConfig(['first']), revision: initial.revision + 1 })
  assert.equal((await second).error.code, 'REVISION_CONFLICT')
  assert.equal(puts, 1)
})

// Simulate only the public idle-maintenance contract. A real driver also opens
// the turn and resolves its tool set when the queued wake is released.
function blankRoot(id) {
  let activity, abort
  return {
    id, session: { id },
    runMaintenance(job) {
      if (activity) throw new Error('already has active work')
      abort = new AbortController()
      activity = job(abort.signal).finally(() => { activity = undefined })
      return activity
    },
    cancel() { abort.abort() },
    async firstStep(read) { await activity; return read() },
  }
}

for (const succeeds of [true, false]) {
  test(`a blank root waits for its own ${succeeds ? 'confirmed' : 'failed'} Dispatch write before its first step`, async (t) => {
    const stored = deferred()
    const a = blankRoot('A'), b = blankRoot('B')
    const agents = new Map([[a.id, a], [b.id, b]])
    agents.turnBoundaryOf = () => ({ lastTurn: 0, openTurnStartSeq: null })
    const controller = createSessionTools({ ctx: { agents }, facility: memoryFacility({ hooks: { put: () => stored.promise } }) })
    t.after(() => { stored.resolve(false); return controller.close() })
    const before = await controller.get('A')
    const saving = controller.setConfig('A', { enabled: false }, before.revision)
    let started = false
    const prompt = a.firstStep(() => { started = true; return controller.resolveSessionConfig(a).enabled })
    assert.equal(await b.firstStep(() => controller.resolveSessionConfig(b).enabled), true)
    assert.equal(started, false, 'the same-root wake must wait before tool-set resolution')
    assert.equal(controller.resolveSessionConfig(a).enabled, true)
    stored.resolve(succeeds)
    const result = await saving
    assert.equal(succeeds ? result.config.enabled : result.error.code, succeeds ? false : 'STORAGE_WRITE_FAILED')
    assert.equal(await prompt, !succeeds)
  })
}

test('the reservation follows the last queued Dispatch write, including a clear', async (t) => {
  const deleting = deferred(), entered = deferred()
  const a = blankRoot('A')
  const agents = { get: () => a, turnBoundaryOf: () => ({ lastTurn: 0, openTurnStartSeq: null }) }
  const controller = createSessionTools({ ctx: { agents }, facility: memoryFacility({ hooks: {
    async delete() { entered.resolve(); return deleting.promise },
  } }) })
  t.after(() => { deleting.resolve(true); return controller.close() })
  const before = await controller.get('A')
  const first = controller.setConfig('A', { enabled: false }, before.revision)
  const second = controller.clear('A', before.revision + 1)
  let started = false
  const prompt = a.firstStep(() => { started = true; return controller.resolveSessionConfig(a).enabled })
  await entered.promise
  assert.equal((await first).config.enabled, false)
  assert.equal(started, false)
  deleting.resolve(true)
  assert.equal((await second).enabled, false)
  assert.equal(await prompt, true)
})

for (const release of ['cancel', 'deadline', 'already started', 'busy', 'unrelated setting']) {
  test(`a session write keeps the last confirmed policy on ${release}`, async (t) => {
    const stored = deferred()
    const a = blankRoot('A')
    const agents = { get: () => a, turnBoundaryOf: () => ({ lastTurn: release === 'already started' ? 1 : 0, openTurnStartSeq: null }) }
    if (release === 'busy') a.runMaintenance = () => { throw Error('already has active work') }
    const controller = createSessionTools({ ctx: { agents }, facility: memoryFacility({ hooks: { put: () => stored.promise } }) })
    t.after(() => { stored.resolve(false); return controller.close() })
    if (release === 'deadline') t.mock.timers.enable({ apis: ['setTimeout'] })
    const before = await controller.get('A')
    const patch = release === 'unrelated setting' ? { allowedTools: [] } : { enabled: false }
    const saving = controller.setConfig('A', patch, before.revision)
    if (release === 'cancel') a.cancel()
    if (release === 'deadline') t.mock.timers.tick(5000)
    assert.equal(await a.firstStep(() => controller.resolveSessionConfig(a).enabled), true)
    stored.resolve(true)
    assert.deepEqual((await saving).config, { ...before.config, ...patch })
  })
}

test('failed, corrupt or missing storage never acknowledges a volatile session write', async (t) => {
  const hooks = { put: async () => false }
  const controller = createSessionTools({ facility: memoryFacility({ hooks }) })
  t.after(() => controller.close())
  const initial = await controller.get('A')
  assert.equal((await controller.set('A', ['read'], initial.revision)).error.code, 'STORAGE_WRITE_FAILED')
  assert.deepEqual(await controller.get('A'), initial)
  delete hooks.put
  const saved = await controller.set('A', ['read'], initial.revision)
  hooks.delete = async () => { throw new Error('disk refused') }
  assert.equal((await controller.clear('A', saved.revision)).error.code, 'STORAGE_WRITE_FAILED')
  assert.deepEqual(await controller.get('A'), saved)
  delete hooks.delete
  assert.equal((await controller.clear('A', saved.revision)).enabled, false)

  const domains = [undefined, { open: async () => { throw new Error('open refused') } }, memoryFacility({
    rows: new Map([[encodeRecordKey('A'), { sessionId: 'B', allowedTools: [], revision: 1, updatedAt: 1 }]]),
  })]
  for (const facility of domains) {
    const unavailable = createSessionTools({ facility })
    t.after(() => unavailable.close())
    const state = await unavailable.get('A')
    assert.equal(state.storageReady, false)
    assert.equal((await unavailable.set('A', [], state.revision)).error.code, 'STORAGE_UNAVAILABLE')
    assert.equal((await unavailable.clear('A', state.revision)).error.code, 'STORAGE_UNAVAILABLE')
  }
})

test('replacement waits for the old domain close and sees its durable snapshot', async (t) => {
  const closing = deferred()
  const facility = memoryFacility({ hooks: { close: () => closing.promise } })
  const old = createSessionTools({ facility })
  t.after(() => { closing.resolve(); return old.close() })
  const initial = await old.get('A')
  const saved = await old.set('A', ['read'], initial.revision)
  // Simulate Cordis giving different context proxies for the same host facility.
  const wrap = () => ({ [Symbol.for('cordis.original')]: facility, open: facility.open })
  const replacement = createSessionTools({ facility: wrap() })
  t.after(() => replacement.close())
  const oldClosed = old.close()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(facility.events, ['open'])
  closing.resolve()
  await oldClosed
  assert.deepEqual(await replacement.get('A'), saved)
  assert.deepEqual(facility.events, ['open', 'close', 'open'])
})

test('validate live and cold sessions and distinguish missing from lookup errors', async (t) => {
  const inspected = []
  const controller = createSessionTools({ facility: memoryFacility(), ctx: {
    sessions: new Map([['live', {}]]),
    sessionQuery: { async inspectSession(id, callback) {
      inspected.push(id)
      if (id === 'cold') return callback({})
      if (id === 'missing') throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      throw new Error('disk offline')
    } },
  } })
  t.after(() => controller.close())
  const live = await controller.get('live')
  assert.equal((await controller.set('live', [], live.revision)).enabled, true)
  assert.deepEqual(inspected, [])
  const cold = await controller.get('cold')
  assert.equal((await controller.set('cold', [], cold.revision)).enabled, true)
  assert.equal((await controller.get('missing')).error.code, 'SESSION_NOT_FOUND')
  assert.equal((await controller.set('missing', [], live.revision)).error.code, 'SESSION_NOT_FOUND')
  assert.equal((await controller.clear('missing', live.revision)).error.code, 'SESSION_NOT_FOUND')
  assert.equal((await controller.get('broken')).error.code, 'SESSION_LOOKUP_FAILED')
  for (const id of ['', '   ', null]) {
    assert.equal((await controller.get(id)).error.code, 'INVALID_ARGUMENT')
    assert.equal((await controller.set(id, [], live.revision)).error.code, 'INVALID_ARGUMENT')
  }
  for (const names of ['read', [1], [' '], [undefined]]) {
    assert.equal((await controller.set('live', names, live.revision)).error.code, 'INVALID_ARGUMENT')
  }
  assert.equal((await controller.clear('live', undefined)).error.code, 'INVALID_ARGUMENT')
})

test('Typert binding exposes strict, top-level session resources and releases both registrations', async () => {
  const ctx = {}
  const services = new Map()
  const registered = new Map()
  ctx.get = (name) => name === 'typert' ? { register } : undefined
  ctx.provide = (name, service) => {
    services.set(name, service)
    return () => services.delete(name)
  }
  function register(contribution) {
    assert.equal(contribution.face, 'host')
    assert.equal(contribution.package, SESSION_TOOLS_PACKAGE)
    for (const descriptor of contribution.invocations) registered.set(descriptor.id, descriptor)
    return async () => registered.clear()
  }
  const controller = createSessionTools()
  const routingCalls = []
  const routingState = {
    sessionId: 'A', available: true, workspaceRoot: '/workspace',
    fileName: 'dsh-orchestrator-model.md', fileExists: true, enabled: true,
    entries: [{ scenario: 'review', provider: 'p', model: 'm' }],
  }
  const workspaceRouting = {
    async get(sessionId) {
      routingCalls.push(['get', sessionId])
      return routingState
    },
    async set(sessionId, config) {
      routingCalls.push(['set', sessionId, config])
      return { ...routingState, ...config }
    },
  }
  const remote = mountSessionToolsRemote(ctx, controller, workspaceRouting)
  assert.equal(remote.available, true)
  const service = services.get(SESSION_TOOLS_NAMESPACE)
  assert.equal(Object.isFrozen(service.typertRemote), true)
  assert.deepEqual(service.typertRemote, { service, serviceKey: SESSION_TOOLS_NAMESPACE, namespace: SESSION_TOOLS_NAMESPACE })
  assert.deepEqual([...registered.keys()], createSessionToolsDescriptors().map(({ id }) => id))
  assert.deepEqual([...registered.values()].map(({ method, parameters }) => [method, parameters.map(({ name }) => name)]), [
    ['get', ['sessionId']], ['set', ['sessionId', 'allowedTools', 'expectedRevision']],
    ['setConfig', ['sessionId', 'config', 'expectedRevision']], ['clear', ['sessionId', 'expectedRevision']],
    ['getWorkspaceRouting', ['sessionId']], ['setWorkspaceRouting', ['sessionId', 'config']],
    [TOOL_CATALOG_METHOD, []], [SESSION_GOVERNANCE_METHOD, ['sessionId']],
    [CLIENT_LOCALE_METHOD, ['locale']],
  ])
  for (const descriptor of registered.values()) {
    assert.deepEqual(descriptor.invocation, { kind: 'direct' })
    const codecs = [...descriptor.parameters.map(({ codec }) => codec), descriptor.result]
    assert.ok(codecs.every(({ mode, typeSymbol, create }) => mode === 'strict' && typeSymbol && typeof create === 'function'))
    if (descriptor.parameters.length === 0) {
      assert.equal(descriptor.method, TOOL_CATALOG_METHOD)
      continue
    }
    if (descriptor.method === CLIENT_LOCALE_METHOD) {
      const [locParam] = descriptor.parameters
      assert.deepEqual({ name: locParam.name, wire: locParam.wire, source: locParam.source }, {
        name: 'locale', wire: 'locale', source: 'json',
      })
      assert.throws(() => locParam.codec.create().parse(undefined), /locale/)
      assert.throws(() => locParam.codec.create().parse(' '), /locale/)
      continue
    }
    const [session] = descriptor.parameters
    assert.deepEqual({ name: session.name, wire: session.wire, source: session.source }, {
      name: 'sessionId', wire: 'sessionId', source: 'json',
    })
    assert.equal(session.codec.acceptsUndefined, undefined)
    assert.throws(() => session.codec.create().parse(undefined), /sessionId/)
    assert.throws(() => session.codec.create().parse(' '), /sessionId/)
  }
  const state = await service.get('A')
  assert.equal(state.sessionId, 'A')
  const parse = [...registered.values()].find(({ method }) => method === 'get').result.create().parse
  assert.deepEqual(parse(state), state)
  assert.deepEqual(state.config, defaultConfig())
  assert.throws(() => parse({ ...state, allowedTools: ['read'] }), /must match config.allowedTools exactly/)
  assert.throws(() => parse({ ...state, config: { ...state.config, extra: true } }), TypeError)
  const getRouting = registered.get(SESSION_TOOLS_PACKAGE + '/' + SESSION_TOOLS_NAMESPACE + '/getWorkspaceRouting')
  const setRouting = registered.get(SESSION_TOOLS_PACKAGE + '/' + SESSION_TOOLS_NAMESPACE + '/setWorkspaceRouting')
  assert.equal(getRouting.result.typeSymbol, 'OrchestratorWorkspaceRoutingResult')
  assert.equal(setRouting.result.typeSymbol, 'OrchestratorWorkspaceRoutingResult')
  const getCatalog = registered.get(SESSION_TOOLS_PACKAGE + '/' + SESSION_TOOLS_NAMESPACE + '/getToolCatalog')
  const getGovernance = registered.get(SESSION_TOOLS_PACKAGE + '/' + SESSION_TOOLS_NAMESPACE + '/getSessionGovernance')
  assert.ok(getCatalog && getGovernance)
  assert.equal(getCatalog.id, SESSION_TOOLS_PACKAGE + '/' + SESSION_TOOLS_NAMESPACE + '/getToolCatalog')
  assert.equal(getGovernance.id, SESSION_TOOLS_PACKAGE + '/' + SESSION_TOOLS_NAMESPACE + '/getSessionGovernance')
  assert.deepEqual(getCatalog.parameters, [], 'the global catalog channel takes no sessionId')
  assert.equal(getCatalog.result.typeSymbol, 'OrchestratorToolCatalogResult')
  assert.equal(getGovernance.result.typeSymbol, 'OrchestratorSessionGovernanceResult')
  assert.equal(getGovernance.parameters.length, 1)
  assert.equal(getGovernance.parameters[0].codec.typeSymbol, 'SessionId')
  const configCodec = setRouting.parameters[1].codec
  assert.equal(configCodec.typeSymbol, 'OrchestratorWorkspaceRoutingConfig')
  const config = configCodec.create().parse({ enabled: false, entries: routingState.entries })
  assert.throws(() => configCodec.create().parse({ ...config, unknown: true }), TypeError)
  assert.deepEqual(getRouting.result.create().parse(await service.getWorkspaceRouting('A')), routingState)
  assert.deepEqual(setRouting.result.create().parse(await service.setWorkspaceRouting('A', config)), {
    ...routingState, enabled: false,
  })
  const unavailableCatalog = {
    ok: false, error: { code: 'TOOL_CATALOG_UNAVAILABLE', message: 'Tool catalog is unavailable' },
  }
  const unavailableGovernance = {
    ok: false, error: { code: 'GOVERNANCE_UNAVAILABLE', message: 'Session governance is unavailable' },
  }
  // The legacy three-argument mount keeps all old methods and degrades both new read-only channels safely.
  assert.deepEqual(getCatalog.result.create().parse(await service.getToolCatalog()), unavailableCatalog)
  assert.deepEqual(getGovernance.result.create().parse(await service.getSessionGovernance('A')), unavailableGovernance)
  assert.deepEqual(await service.getSessionGovernance(''), unavailableGovernance)
  assert.deepEqual(routingCalls, [['get', 'A'], ['set', 'A', config]])
  await remote.dispose()
  await remote.dispose()
  assert.equal(remote.available, false)
  assert.equal(services.size + registered.size, 0)

  const withoutRouting = mountSessionToolsRemote(ctx, controller)
  const fallback = services.get(SESSION_TOOLS_NAMESPACE)
  const unavailable = {
    ok: false,
    error: { code: 'WORKSPACE_ROUTING_UNAVAILABLE', message: 'Workspace model routing is unavailable' },
  }
  assert.deepEqual(getRouting.result.create().parse(await fallback.getWorkspaceRouting('A')), unavailable)
  assert.deepEqual(setRouting.result.create().parse(await fallback.setWorkspaceRouting('A', config)), unavailable)
  await withoutRouting.dispose()
  const absent = mountSessionToolsRemote({}, controller)
  assert.equal(absent.available, false)
  assert.match(absent.error, /unavailable/)
  await absent.dispose()
  await controller.close()
})

test('only setConfig accepts a null whitelist and removes the override across restart', async (t) => {
  const facility = memoryFacility()
  let globalAllowed
  const create = () => {
    const tools = createSessionTools({ facility, globalAllowedFor: (id) => tools.resolveAllowedTools(id, {
      defaultAllowed: ['delegate'], globalAllowed, catalog: [],
    }) })
    return tools
  }
  const first = create()
  t.after(() => first.close())
  const initial = await first.get('root')
  const [get, set, setConfig] = createSessionToolsDescriptors()
  const reset = { allowedTools: null }
  assert.deepEqual(setConfig.parameters[1].codec.create().parse(reset), reset)
  assert.throws(() => set.parameters[1].codec.create().parse(null), TypeError)
  assert.throws(() => get.result.create().parse({ ...initial, config: { ...initial.config, ...reset } }), TypeError)
  assert.equal((await first.set('root', null, initial.revision)).error.code, 'INVALID_ARGUMENT')
  const empty = await first.set('root', [], initial.revision)
  const active = await first.setConfig('root', { mainAgentCollaborationEnabled: true }, empty.revision)
  assert.deepEqual(active.allowedTools, [])
  assert.equal((await first.setConfig('root', reset, empty.revision)).error.code, 'REVISION_CONFLICT')
  assert.deepEqual(await first.get('root'), active)
  const inherited = await first.setConfig('root', reset, active.revision)
  assert.deepEqual(inherited.allowedTools, ['delegate', ...COLLABORATION_TOOLS])
  assert.equal(inherited.revision, active.revision + 1)
  assert.deepEqual(facility.rows.get(encodeRecordKey('root')).config, { mainAgentCollaborationEnabled: true })
  globalAllowed = ['read']
  assert.deepEqual((await first.get('root')).allowedTools, globalAllowed)
  await first.close()
  const second = create()
  t.after(() => second.close())
  const reopened = await second.get('root')
  assert.deepEqual(reopened.allowedTools, globalAllowed)
  assert.equal(reopened.config.mainAgentCollaborationEnabled, true)
  globalAllowed = []
  assert.deepEqual((await second.get('root')).allowedTools, [])
})

test('old full snapshots retain policy defaults while partial overrides inherit live settings', async (t) => {
  const rows = new Map()
  for (const [sessionId, config] of [['full', legacyConfig([])], ['partial', { allowedTools: [] }]]) {
    rows.set(encodeRecordKey(sessionId), { sessionId, config, revision: 1, updatedAt: 1 })
  }
  const policy = { mainAgentCollaborationEnabled: true, childReusePolicy: 'strict', childIdleTimeoutMinutes: 5 }
  const tools = createSessionTools({ facility: memoryFacility({ rows }), globalConfigFor: () => policy })
  t.after(() => tools.close())
  assert.deepEqual((await tools.get('full')).config, defaultConfig())
  assert.deepEqual((await tools.get('partial')).config, { ...defaultConfig(), ...policy })
  policy.childReusePolicy = 'independent'
  assert.equal((await tools.get('partial')).config.childReusePolicy, 'independent')
  assert.equal((await tools.get('full')).config.childReusePolicy, 'adaptive')
})

test('unmodified lists follow collaboration across reopen, explicit empty and default-valued lists stay fixed', async (t) => {
  const facility = memoryFacility()
  const base = ['delegate']
  const create = () => {
    const tools = createSessionTools({ facility, globalAllowedFor: (id) => tools.resolveAllowedTools(id, {
      defaultAllowed: base, catalog: [],
    }) })
    return tools
  }
  const first = create()
  t.after(() => first.close())
  for (const [id, patch] of [['auto', {}], ['empty', { allowedTools: [] }], ['fixed', { allowedTools: base }]]) {
    const { allowedTools, ...snapshot } = (await first.get(id)).config
    assert.deepEqual(allowedTools, base)
    await first.setConfig(id, { ...snapshot, ...patch }, (await first.get(id)).revision)
  }
  await first.close()
  const second = create()
  t.after(() => second.close())
  for (const mainAgentCollaborationEnabled of [true, false, true]) {
    for (const id of ['auto', 'empty', 'fixed']) {
      const { revision } = await second.get(id)
      const state = await second.setConfig(id, { mainAgentCollaborationEnabled }, revision)
      const automatic = id === 'auto' && mainAgentCollaborationEnabled
      assert.deepEqual(state.allowedTools, id === 'empty' ? [] : automatic ? [...base, ...COLLABORATION_TOOLS] : base)
      assert.equal(Object.hasOwn(facility.rows.get(encodeRecordKey(id)).config, 'allowedTools'), id !== 'auto')
    }
  }
})

test('old 12-field persisted snapshots hydrate with workerAgentPreset="" without dropping session config', async (t) => {
  const legacy12 = legacyConfig(['delegate', 'orchestrate'])
  delete legacy12.workerAgentPreset
  assert.equal(Object.keys(legacy12).length, 12)
  const row = { sessionId: 'legacy-12', config: legacy12, revision: 9, updatedAt: 200 }
  const facility = memoryFacility({ rows: new Map([[encodeRecordKey('legacy-12'), row]]) })
  const create = () => createSessionTools({
    facility,
    globalConfigFor: () => ({ workerAgentPreset: 'global-ptc' }),
  })
  const controller = create()
  t.after(() => controller.close())

  const hydrated = await controller.get('legacy-12')
  assert.equal(hydrated.storageReady, true)
  assert.equal(hydrated.enabled, true)
  assert.equal(hydrated.revision, 9)
  assert.equal(hydrated.config.workerAgentPreset, '')
  assert.equal(hydrated.config.deleteWorktreeAfterMerge, false)
  assert.equal(Object.keys(hydrated.config).length, 24)
  assert.equal(Object.hasOwn(hydrated.config, 'readOnlyEnabled'), false)
  assert.equal(controller.resolveSessionConfig('fresh').workerAgentPreset, 'global-ptc')
  assert.deepEqual(facility.rows.get(encodeRecordKey('legacy-12')), row, 'hydration must not rewrite disk')

  const saved = await controller.setConfig('legacy-12', { superviseUnlimited: true }, hydrated.revision)
  assert.equal(saved.config.workerAgentPreset, '')
  assert.equal(facility.rows.get(encodeRecordKey('legacy-12')).config.workerAgentPreset, '')
  await controller.close()

  const reopened = create()
  t.after(() => reopened.close())
  assert.deepEqual(await reopened.get('legacy-12'), saved)
})


test('persisted snapshots predating recovery settings keep inheriting live global recovery defaults', async (t) => {
  const rows = new Map([
    [encodeRecordKey('full'), { sessionId: 'full', config: withoutRecovery(defaultConfig(['delegate'])), revision: 7, updatedAt: 100 }],
    [encodeRecordKey('whitelist'), { sessionId: 'whitelist', config: { allowedTools: ['read'] }, revision: 8, updatedAt: 100 }],
    [encodeRecordKey('legacy'), { sessionId: 'legacy', allowedTools: ['read'], revision: 9, updatedAt: 100 }],
  ])
  const routes = [{ provider: 'global', model: 'fallback', reasoningEffort: 'high' }]
  const global = {
    autoRetryEnabled: false, autoRetryMaxAttempts: 3,
    workerFallbackEnabled: true, workerFallbackMode: 'auto', workerFallbackRoutes: routes,
  }
  const facility = memoryFacility({ rows })
  const create = () => createSessionTools({ facility, globalConfigFor: () => global })
  const controller = create()
  t.after(() => controller.close())

  for (const id of ['full', 'whitelist', 'legacy']) {
    const state = await controller.get(id)
    assert.equal(state.storageReady, true)
    assert.equal(state.config.autoRetryEnabled, false)
    assert.equal(state.config.autoRetryMaxAttempts, 3)
    assert.equal(state.config.workerFallbackEnabled, true)
    assert.equal(state.config.workerFallbackMode, 'auto')
    assert.deepEqual(state.config.workerFallbackRoutes, routes)
  }
  assert.equal(Object.hasOwn(rows.get(encodeRecordKey('full')).config, 'autoRetryEnabled'), false, 'hydration must not rewrite disk')
  assert.equal(Object.hasOwn(rows.get(encodeRecordKey('whitelist')).config, 'autoRetryEnabled'), false)

  const saved = await controller.setConfig('full', { superviseUnlimited: true }, 7)
  assert.equal(saved.config.autoRetryEnabled, false)
  assert.deepEqual(saved.config.workerFallbackRoutes, routes)
  assert.equal(Object.hasOwn(rows.get(encodeRecordKey('full')).config, 'autoRetryEnabled'), false)
  assert.equal(Object.hasOwn(rows.get(encodeRecordKey('full')).config, 'workerFallbackRoutes'), false)
  assert.deepEqual(facility.rows.get(encodeRecordKey('full')).config.workerFallbackRoutes, undefined)

  global.autoRetryEnabled = true
  global.autoRetryMaxAttempts = 1
  global.workerFallbackEnabled = false
  global.workerFallbackMode = 'manual'
  global.workerFallbackRoutes = []
  for (const id of ['full', 'whitelist', 'legacy']) {
    const state = await controller.get(id)
    assert.equal(state.config.autoRetryEnabled, true)
    assert.equal(state.config.autoRetryMaxAttempts, 1)
    assert.equal(state.config.workerFallbackEnabled, false)
    assert.equal(state.config.workerFallbackMode, 'manual')
    assert.deepEqual(state.config.workerFallbackRoutes, [])
  }
  await controller.close()

  const reopened = create()
  t.after(() => reopened.close())
  const after = await reopened.get('full')
  assert.equal(after.revision, 8)
  assert.equal(after.config.superviseUnlimited, true)
  assert.equal(after.config.autoRetryEnabled, true)
  assert.equal(after.config.workerFallbackMode, 'manual')
  assert.deepEqual(after.config.workerFallbackRoutes, [])
  assert.deepEqual((await reopened.get('whitelist')).config.workerFallbackRoutes, [])
})


test('workerAgentPreset and scenarioRoutingEntries[].agentPreset validate, trim, isolate, and persist', async (t) => {
  const facility = memoryFacility()
  let global = { workerAgentPreset: '  global-ptc  ' }
  const create = () => createSessionTools({ facility, globalConfigFor: () => global })
  const controller = create()
  t.after(() => controller.close())

  const before = await controller.get('A')
  assert.equal(before.config.workerAgentPreset, 'global-ptc')

  const descriptor = createSessionToolsDescriptors().find(({ method }) => method === 'setConfig')
  const patch = descriptor.parameters.find(({ name }) => name === 'config').codec.create().parse
  const result = descriptor.result.create().parse

  assert.deepEqual(patch({ workerAgentPreset: '  worker-ptc  ' }), { workerAgentPreset: 'worker-ptc' })
  assert.deepEqual(patch({ workerAgentPreset: '' }), { workerAgentPreset: '' })
  assert.deepEqual(
    patch({
      scenarioRoutingEntries: [
        { scenario: '批量', provider: 'p', model: 'm', agentPreset: '  ptc  ' },
        { scenario: '继承', provider: 'p', model: 'm2', agentPreset: '__inherit__' },
        { scenario: '跟随', provider: 'p', model: 'm3', agentPreset: '   ' },
      ],
    }),
    {
      scenarioRoutingEntries: [
        { scenario: '批量', provider: 'p', model: 'm', agentPreset: 'ptc' },
        { scenario: '继承', provider: 'p', model: 'm2', agentPreset: '__inherit__' },
        { scenario: '跟随', provider: 'p', model: 'm3' },
      ],
    },
  )

  for (const invalid of [null, undefined, 123, false, [], {}]) {
    assert.throws(() => patch({ workerAgentPreset: invalid }), /workerAgentPreset must be a string/)
    assert.equal(
      (await controller.setConfig('A', { workerAgentPreset: invalid }, before.revision)).error.code,
      'INVALID_ARGUMENT',
    )
  }

  const missingField = { ...before.config }
  delete missingField.workerAgentPreset
  assert.throws(() => result({ ...before, config: missingField }), TypeError)

  const saved = await controller.setConfig(
    'A',
    {
      workerAgentPreset: ' session-ptc ',
      scenarioRoutingEnabled: true,
      scenarioRoutingEntries: [
        { scenario: '批量', provider: 'p', model: 'm', agentPreset: ' worker-ptc ' },
        { scenario: '强继承', provider: 'p', model: 'm2', agentPreset: '__inherit__' },
      ],
    },
    before.revision,
  )
  assert.equal(saved.config.workerAgentPreset, 'session-ptc')
  assert.deepEqual(saved.config.scenarioRoutingEntries, [
    { scenario: '批量', provider: 'p', model: 'm', agentPreset: 'worker-ptc' },
    { scenario: '强继承', provider: 'p', model: 'm2', agentPreset: '__inherit__' },
  ])
  assert.equal(controller.resolveSessionConfig('B').workerAgentPreset, 'global-ptc')
  assert.deepEqual(result(saved), saved)

  const cleared = await controller.clear('A', saved.revision)
  assert.equal(cleared.config.workerAgentPreset, 'global-ptc')

  // Corrupt stored workerAgentPreset fails hydration safely
  const badRow = {
    sessionId: 'bad',
    revision: 3,
    updatedAt: 300,
    config: { ...defaultConfig(), workerAgentPreset: 99 },
  }
  const badFacility = memoryFacility({ rows: new Map([[encodeRecordKey('bad'), badRow]]) })
  const badController = createSessionTools({ facility: badFacility })
  t.after(() => badController.close())
  const badState = await badController.get('bad')
  assert.equal(badState.storageReady, false)
  assert.equal(
    (await badController.setConfig('bad', { workerAgentPreset: '' }, badState.revision)).error.code,
    'STORAGE_UNAVAILABLE',
  )
})

test('the live session default carries worktree management and its entry/exit pair', async (t) => {
  const policy = { mainAgentCollaborationEnabled: false }
  const tools = createSessionTools({ facility: memoryFacility(), globalConfigFor: () => policy })
  t.after(() => tools.close())
  await tools.get('root')
  const expected = [...DEFAULT_ALLOWED_TOOLS]
  assert.deepEqual(expected.slice(3, 6), ['worktree_manage', 'enter_worktree', 'exit_worktree'])
  for (const options of [
    { defaultAllowed: expected, catalog: [] },
    { defaultAllowed: expected, catalog: ['worktree_manage', 'enter_worktree', 'exit_worktree'] },
  ]) {
    assert.deepEqual(tools.resolveAllowedTools('root', options), expected)
  }
  // Collaboration adds the root's ordinary tools; the worktree entry pair stays in place.
  policy.mainAgentCollaborationEnabled = true
  const collaborating = tools.resolveAllowedTools('root', { defaultAllowed: expected, catalog: [] })
  assert.deepEqual(collaborating.slice(0, expected.length), expected)
  for (const name of COLLABORATION_TOOLS) assert.equal(collaborating.includes(name), true, name)
  for (const name of ['worktree_manage', 'enter_worktree', 'exit_worktree']) {
    assert.equal(collaborating.includes(name), true, name)
  }
})

test('strict tool catalog results accept only the exact lossless success or failure shape', () => {
  const valid = {
    catalog: ['delegate', 'read', 'web_search'],
    origins: [{ name: 'read', provider: 'dsh-tool-fs' }, { name: 'web_search', provider: 'dsh-tool-web' }],
    revision: 7,
  }
  const parsed = parseToolCatalogResult(valid)
  assert.deepEqual(parsed, valid)
  assert.notEqual(parsed, valid)
  assert.notEqual(parsed.catalog, valid.catalog)
  assert.notEqual(parsed.origins, valid.origins)
  assert.notEqual(parsed.origins[0], valid.origins[0])
  parsed.catalog.push('poison')
  parsed.origins[0].provider = 'poison'
  assert.deepEqual(valid, {
    catalog: ['delegate', 'read', 'web_search'],
    origins: [{ name: 'read', provider: 'dsh-tool-fs' }, { name: 'web_search', provider: 'dsh-tool-web' }],
    revision: 7,
  }, 'the codec returns fresh containers')
  assert.deepEqual(parseToolCatalogResult({ catalog: [], origins: [], revision: 0 }), {
    catalog: [], origins: [], revision: 0,
  })
  // A validated order is preserved; the reader owns sorting, the codec owns shape and uniqueness.
  assert.deepEqual(parseToolCatalogResult({ catalog: ['write', 'read'], origins: [], revision: Number.MAX_SAFE_INTEGER }), {
    catalog: ['write', 'read'], origins: [], revision: Number.MAX_SAFE_INTEGER,
  })
  const nullProtoOrigin = Object.assign(Object.create(null), { name: 'read', provider: 'dsh-tool-fs' })
  const nullProto = Object.assign(Object.create(null), {
    catalog: ['read'], origins: [nullProtoOrigin], revision: 1,
  })
  assert.deepEqual(parseToolCatalogResult(nullProto), {
    catalog: ['read'], origins: [{ name: 'read', provider: 'dsh-tool-fs' }], revision: 1,
  })
  const failure = { ok: false, error: { code: 'TOOL_CATALOG_UNAVAILABLE', message: 'Tool catalog is unavailable' } }
  assert.equal(parseToolCatalogResult(failure), failure)

  for (const value of [null, undefined, [], 'ok', 7, true, new Date(), new Map()]) {
    assert.throws(() => parseToolCatalogResult(value), TypeError, String(value))
  }
  for (const key of Object.keys(valid)) {
    const missing = { ...valid }
    delete missing[key]
    assert.throws(() => parseToolCatalogResult(missing), TypeError, 'missing ' + key)
  }
  assert.throws(() => parseToolCatalogResult({ ...valid, extra: true }), TypeError)
  assert.throws(() => parseToolCatalogResult({ ...valid, [Symbol('extra')]: true }), TypeError)
  for (const value of [
    {}, { ok: false }, { ok: false, error: null }, { ok: false, error: {} },
    { ok: false, error: { code: 'X' } }, { ok: false, error: { code: 'X', message: '' } },
    { ok: false, error: { code: ' ', message: 'message' } }, { ok: false, error: { code: 1, message: 'message' } },
    { ok: false, error: { code: 'X', message: ' ' } }, { ok: false, error: { code: 'X', message: 1 } },
    { ok: false, error: { code: 'X', message: 'message', extra: true } },
    { ok: true, error: { code: 'X', message: 'message' } },
  ]) {
    assert.throws(() => parseToolCatalogResult(value), TypeError)
  }
  for (const catalog of [
    null, 'read', {}, [1], [null], [undefined], [''], [' '], ['   '], ['read write'], [' read'], ['read '],
    ['read\twrite'], ['read\n'], ['read', 'read'], ['read', , 'write'],
  ]) {
    assert.throws(() => parseToolCatalogResult({ ...valid, catalog }), TypeError, String(catalog))
  }
  for (const origins of [
    null, {}, 'read', [null], [[]], [new Map()], [{ name: 'read' }], [{ provider: 'p' }],
    [{ name: 'read', provider: '' }], [{ name: 'read', provider: '   ' }], [{ name: '', provider: 'p' }],
    [{ name: '   ', provider: 'p' }], [{ name: 1, provider: 'p' }], [{ name: 'read', provider: 1 }],
    [{ name: 'read', provider: 'p', extra: true }], [{ name: 'read', provider: 'p' }, { name: 'read', provider: 'q' }],
  ]) {
    assert.throws(() => parseToolCatalogResult({ ...valid, origins }), TypeError, JSON.stringify(origins))
  }
  for (const revision of [-1, 1.5, '7', null, undefined, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseToolCatalogResult({ ...valid, revision }), TypeError, String(revision))
  }
})

test('strict session governance results accept and isolate a complete lossless payload', () => {
  const valid = sampleGovernance()
  const parsed = parseSessionGovernanceResult(valid)
  assert.deepEqual(parsed, valid)
  for (const key of ['counts', 'children', 'worktrees']) assert.notEqual(parsed[key], valid[key])
  for (const key of ['writeScope', 'worktree', 'activeRoute', 'routeSource']) assert.notEqual(parsed.children[0][key], valid.children[0][key])
  assert.notEqual(parsed.children[0].worktree.conflictFiles, valid.children[0].worktree.conflictFiles)
  assert.notEqual(parsed.worktrees[0], valid.worktrees[0])
  assert.notEqual(parsed.worktrees[0].conflictFiles, valid.worktrees[0].conflictFiles)
  parsed.counts.running = 99
  parsed.children[0].writeScope.push('poison')
  parsed.children[0].worktree.conflictFiles.push('poison')
  parsed.children[0].activeRoute.provider = 'poison'
  parsed.children[0].routeSource.kind = 'default'
  parsed.worktrees[0].conflictFiles.push('poison')
  assert.deepEqual(valid, sampleGovernance(), 'the codec returns fresh containers')

  const empty = sampleGovernance({ children: [], worktrees: [] })
  assert.deepEqual(parseSessionGovernanceResult(empty), empty)
  const failure = { ok: false, error: { code: 'GOVERNANCE_UNAVAILABLE', message: 'Session governance is unavailable' } }
  assert.equal(parseSessionGovernanceResult(failure), failure)

  // Every route-source kind and every reuse status is legal; nullable fields accept null.
  const baseChild = sampleGovernance().children[0]
  for (const kind of ['default', 'scenario', 'ad-hoc']) {
    for (const scenarioKey of [undefined, 'review']) {
      const routeSource = scenarioKey === undefined ? { kind } : { kind, scenarioKey }
      const child = { ...baseChild, routeSource }
      const payload = sampleGovernance({ children: [child], worktrees: [] })
      assert.deepEqual(parseSessionGovernanceResult(payload), payload, kind + '/' + String(scenarioKey))
    }
  }
  for (const reuseStatus of ['active', 'archived', 'retired', null]) {
    const payload = sampleGovernance({ children: [{ ...baseChild, reuseStatus }], worktrees: [] })
    assert.deepEqual(parseSessionGovernanceResult(payload), payload, String(reuseStatus))
  }
  const boundary = sampleGovernance()
  boundary.updatedAt = Number.MAX_SAFE_INTEGER
  boundary.counts = { running: Number.MAX_SAFE_INTEGER, ended: 0, activeLeases: Number.MAX_SAFE_INTEGER, worktreePendingReview: 0, worktreeTotal: Number.MAX_SAFE_INTEGER }
  boundary.children[0].retryCount = Number.MAX_SAFE_INTEGER
  boundary.children[0].maxRetries = Number.MAX_SAFE_INTEGER
  boundary.children[0].fallbackCount = Number.MAX_SAFE_INTEGER
  boundary.children[0].lastFailureStatus = Number.MAX_SAFE_INTEGER
  boundary.children[0].lastRetriedAt = Number.MAX_SAFE_INTEGER
  boundary.children[0].retiredAt = Number.MAX_SAFE_INTEGER
  assert.deepEqual(parseSessionGovernanceResult(boundary), boundary)

  // Active routes are normalized by parseSessionRoute; all other strings stay verbatim.
  const trimmed = parseSessionGovernanceResult(sampleGovernance({ children: [{
    ...baseChild, label: '', cwd: '', agentName: ' worker ', writeScope: [],
    activeRoute: { provider: ' p ', model: ' m ', reasoningEffort: ' HIGH ' },
  }] }))
  assert.deepEqual(trimmed.children[0].activeRoute, { provider: 'p', model: 'm', reasoningEffort: 'HIGH' })
  assert.equal(trimmed.children[0].label, '')
  assert.equal(trimmed.children[0].cwd, '')
  assert.equal(trimmed.children[0].agentName, ' worker ')
  const noEffort = parseSessionGovernanceResult(sampleGovernance({ children: [{
    ...baseChild, activeRoute: { provider: 'p', model: 'm', reasoningEffort: ' OFF ' },
  }] }))
  assert.deepEqual(noEffort.children[0].activeRoute, { provider: 'p', model: 'm' })
})

test('strict governance results reject malformed top-level fields, counts and worktrees', () => {
  const base = sampleGovernance()
  for (const value of [null, undefined, [], 'governance', 7, true, new Date(), new Map()]) {
    assert.throws(() => parseSessionGovernanceResult(value), TypeError, String(value))
  }
  for (const key of Object.keys(base)) {
    const missing = { ...base }
    delete missing[key]
    assert.throws(() => parseSessionGovernanceResult(missing), TypeError, 'missing ' + key)
  }
  assert.throws(() => parseSessionGovernanceResult({ ...base, extra: true }), TypeError)
  assert.throws(() => parseSessionGovernanceResult({ ...base, [Symbol('extra')]: true }), TypeError)
  for (const value of [
    {}, { ok: false }, { ok: false, error: null }, { ok: false, error: { code: 'X' } },
    { ok: false, error: { code: 'X', message: 'message', extra: true } },
    { ok: false, error: { code: '', message: 'message' } }, { ok: false, error: { code: 'X', message: ' ' } },
    { ok: true, error: { code: 'X', message: 'message' } },
  ]) {
    assert.throws(() => parseSessionGovernanceResult(value), TypeError)
  }

  for (const sessionId of ['', '   ', null, 1, {}, undefined]) {
    assert.throws(() => parseSessionGovernanceResult({ ...base, sessionId }), TypeError, String(sessionId))
  }
  for (const updatedAt of [-1, 1.5, '1700000000000', null, undefined, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseSessionGovernanceResult({ ...base, updatedAt }), TypeError, String(updatedAt))
  }
  for (const counts of [null, [], 'counts', 1, new Date(), undefined]) {
    assert.throws(() => parseSessionGovernanceResult({ ...base, counts }), TypeError, String(counts))
  }
  for (const key of Object.keys(base.counts)) {
    const missing = { ...base.counts }
    delete missing[key]
    assert.throws(() => parseSessionGovernanceResult({ ...base, counts: missing }), TypeError, 'missing counts.' + key)
    for (const bad of [-1, 1.5, '1', NaN, Infinity, null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => parseSessionGovernanceResult({ ...base, counts: { ...base.counts, [key]: bad } }), TypeError, key + '=' + String(bad))
    }
  }
  assert.throws(() => parseSessionGovernanceResult({ ...base, counts: { ...base.counts, extra: 0 } }), TypeError)
  for (const children of [null, {}, 'children', 1, undefined]) {
    assert.throws(() => parseSessionGovernanceResult({ ...base, children }), TypeError, String(children))
  }
  for (const worktrees of [null, {}, 'worktrees', 1, undefined]) {
    assert.throws(() => parseSessionGovernanceResult({ ...base, worktrees }), TypeError, String(worktrees))
  }

  const row = base.worktrees[0]
  assert.throws(() => parseSessionGovernanceResult({ ...base, worktrees: [null] }), TypeError)
  assert.throws(() => parseSessionGovernanceResult({ ...base, worktrees: [[]] }), TypeError)
  for (const key of Object.keys(row)) {
    const missing = { ...row }
    delete missing[key]
    assert.throws(() => parseSessionGovernanceResult({ ...base, worktrees: [missing] }), TypeError, 'missing worktree ' + key)
  }
  class WorktreeRow { constructor() { Object.assign(this, row) } }
  for (const bad of [
    { ...row, extra: true }, { ...row, [Symbol('extra')]: true }, new WorktreeRow(),
    { ...row, id: '' }, { ...row, id: ' ' }, { ...row, id: null }, { ...row, id: 1 },
    { ...row, state: '' }, { ...row, state: ' ' }, { ...row, state: null }, { ...row, state: 1 },
    { ...row, childId: 1 }, { ...row, childId: undefined }, { ...row, childId: {} },
    { ...row, branch: 1 }, { ...row, branch: undefined }, { ...row, branch: {} },
    { ...row, label: 1 }, { ...row, label: undefined }, { ...row, label: [] },
    { ...row, conflictFiles: null }, { ...row, conflictFiles: 'src/a.js' }, { ...row, conflictFiles: [1] },
    { ...row, conflictFiles: [null] }, { ...row, conflictFiles: [undefined] }, { ...row, conflictFiles: ['a', , 'b'] },
  ]) {
    assert.throws(() => parseSessionGovernanceResult({ ...base, worktrees: [bad] }), TypeError, JSON.stringify(bad))
  }
})

test('strict governance results reject every malformed child or worktree-summary field', () => {
  const base = sampleGovernance()
  const child = base.children[0]
  const withChild = (patch) => parseSessionGovernanceResult(sampleGovernance({ children: [{ ...child, ...patch }] }))
  for (const value of [null, [], 'child', 7, new Date(), new Map(), undefined]) {
    assert.throws(() => parseSessionGovernanceResult({ ...base, children: [value] }), TypeError, String(value))
  }
  for (const key of Object.keys(child)) {
    const missing = { ...child }
    delete missing[key]
    assert.throws(() => parseSessionGovernanceResult(sampleGovernance({ children: [missing] })), TypeError, 'missing child ' + key)
  }
  assert.throws(() => parseSessionGovernanceResult(sampleGovernance({ children: [{ ...child, extra: true }] })), TypeError)
  assert.throws(() => parseSessionGovernanceResult(sampleGovernance({ children: [{ ...child, [Symbol('extra')]: true }] })), TypeError)
  class ChildRecord { constructor() { Object.assign(this, child) } }
  assert.throws(() => parseSessionGovernanceResult(sampleGovernance({ children: [new ChildRecord()] })), TypeError)

  const invalid = {
    childId: ['', '   ', null, 1, undefined],
    agentName: ['', '   ', 1, {}, undefined],
    label: [1, {}, undefined, []],
    dispatchState: ['', '   ', null, 1, undefined],
    leaseState: ['', '   ', null, 1, undefined],
    readOnly: ['true', 0, 1, null, undefined],
    writeScope: ['src/**', null, {}, [1], [''], ['   '], [null], [undefined], ['src', , 'docs']],
    cwd: [1, {}, undefined, []],
    activeRoute: [
      'openai/gpt-5', [], { provider: 'p' }, { model: 'm' }, { provider: ' ', model: 'm' },
      { provider: 'p', model: '' }, { provider: 'p', model: '   ' }, { provider: 'p', model: 'm', extra: true },
      { provider: 'p', model: 'm', reasoningEffort: 1 }, { provider: 'p', model: 'm', reasoningEffort: null },
      { provider: 'p', model: 'm', reasoningEffort: undefined }, undefined,
    ],
    routeSource: [
      {}, 'default', [], { kind: 'other' }, { kind: 'DEFAULT' }, { kind: 1 }, { kind: null },
      { kind: 'default', extra: true }, { kind: 'default', scenarioKey: '' }, { kind: 'default', scenarioKey: '   ' },
      { kind: 'default', scenarioKey: 1 }, { kind: 'default', scenarioKey: undefined }, undefined,
    ],
    retryCount: [-1, 1.5, '0', NaN, Infinity, null, undefined, Number.MAX_SAFE_INTEGER + 1],
    maxRetries: [-1, 1.5, '2', NaN, Infinity, undefined, Number.MAX_SAFE_INTEGER + 1],
    fallbackCount: [-1, 1.5, '0', NaN, Infinity, null, undefined, Number.MAX_SAFE_INTEGER + 1],
    lastFailureCode: [1, {}, [], undefined],
    lastFailureStatus: [-1, 1.5, '503', NaN, Infinity, undefined, Number.MAX_SAFE_INTEGER + 1],
    lastTurnEndKind: [1, {}, [], undefined],
    lastCancelCause: [1, {}, [], undefined],
    lastRetryReason: [1, {}, [], undefined],
    lastRetriedAt: [-1, 1.5, '0', NaN, Infinity, undefined, Number.MAX_SAFE_INTEGER + 1],
    retiredAt: [-1, 1.5, '0', NaN, Infinity, undefined, Number.MAX_SAFE_INTEGER + 1],
    reuseStatus: ['ACTIVE', 'paused', '', 1, {}, undefined],
  }
  assert.deepEqual(Object.keys(invalid).sort(), [...Object.keys(child)].filter((key) => key !== 'worktree').sort())
  for (const [key, values] of Object.entries(invalid)) {
    for (const value of values) {
      assert.throws(() => withChild({ [key]: value }), TypeError, key + '=' + String(value))
    }
  }

  // Nullable fields accept null explicitly; only the documented union members are legal.
  assert.doesNotThrow(() => withChild({
    label: null, cwd: null, worktree: null, activeRoute: null, routeSource: null, maxRetries: null,
    lastFailureCode: null, lastFailureStatus: null, lastTurnEndKind: null, lastCancelCause: null,
    lastRetryReason: null, lastRetriedAt: null, retiredAt: null, reuseStatus: null,
  }))

  const worktree = child.worktree
  for (const key of Object.keys(worktree)) {
    const missing = { ...worktree }
    delete missing[key]
    assert.throws(() => withChild({ worktree: missing }), TypeError, 'missing worktree ' + key)
  }
  class WorktreeSummary { constructor() { Object.assign(this, worktree) } }
  for (const bad of [
    [], new WorktreeSummary(), { ...worktree, extra: true }, { ...worktree, [Symbol('extra')]: true },
    { ...worktree, id: '' }, { ...worktree, id: ' ' }, { ...worktree, id: null }, { ...worktree, id: 1 },
    { ...worktree, branch: 1 }, { ...worktree, branch: undefined }, { ...worktree, branch: {} },
    { ...worktree, state: '' }, { ...worktree, state: ' ' }, { ...worktree, state: null }, { ...worktree, state: 1 },
    { ...worktree, conflictFiles: null }, { ...worktree, conflictFiles: 'src/a.js' },
    { ...worktree, conflictFiles: [1] }, { ...worktree, conflictFiles: [null] }, { ...worktree, conflictFiles: [undefined] },
  ]) {
    assert.throws(() => withChild({ worktree: bad }), TypeError, JSON.stringify(bad))
  }
})

test('read-only catalog and governance extras are served by the Remote without a session for the global channel', async () => {
  const ctx = {}
  const services = new Map()
  const registered = new Map()
  ctx.get = (name) => name === 'typert' ? { register } : undefined
  ctx.provide = (name, service) => {
    services.set(name, service)
    return () => services.delete(name)
  }
  function register(contribution) {
    for (const descriptor of contribution.invocations) registered.set(descriptor.id, descriptor)
    return async () => registered.clear()
  }
  const controller = createSessionTools()
  const calls = []
  const catalog = {
    catalog: ['delegate', 'read', 'web_search'],
    origins: [{ name: 'read', provider: 'dsh-tool-fs' }, { name: 'web_search', provider: 'dsh-tool-web' }],
    revision: 4,
  }
  const governance = sampleGovernance()
  const extras = {
    getToolCatalog: (...args) => {
      calls.push(['catalog', args.length])
      return catalog
    },
    getSessionGovernance: (sessionId) => {
      calls.push(['governance', sessionId])
      return { ...sampleGovernance(), sessionId }
    },
  }
  const remote = mountSessionToolsRemote(ctx, controller, undefined, extras)
  assert.equal(remote.available, true)
  const service = services.get(SESSION_TOOLS_NAMESPACE)
  const getCatalog = registered.get(SESSION_TOOLS_PACKAGE + '/' + SESSION_TOOLS_NAMESPACE + '/' + TOOL_CATALOG_METHOD)
  const getGovernance = registered.get(SESSION_TOOLS_PACKAGE + '/' + SESSION_TOOLS_NAMESPACE + '/' + SESSION_GOVERNANCE_METHOD)
  assert.ok(getCatalog && getGovernance)
  assert.deepEqual(getCatalog.parameters, [])
  assert.equal(getCatalog.result.typeSymbol, 'OrchestratorToolCatalogResult')
  assert.equal(getGovernance.result.typeSymbol, 'OrchestratorSessionGovernanceResult')
  assert.deepEqual(getGovernance.parameters.map(({ name }) => name), ['sessionId'])

  const catalogResult = getCatalog.result.create().parse(await service.getToolCatalog())
  assert.deepEqual(catalogResult, catalog)
  const governanceResult = getGovernance.result.create().parse(await service.getSessionGovernance('session-B'))
  assert.deepEqual(governanceResult, { ...governance, sessionId: 'session-B' })
  assert.deepEqual(calls, [['catalog', 0], ['governance', 'session-B']])

  const invalidArgument = {
    ok: false, error: { code: 'INVALID_ARGUMENT', message: 'sessionId must be a non-empty string' },
  }
  for (const id of ['', '   ', null, undefined, 7, {}, []]) {
    const failure = await service.getSessionGovernance(id)
    assert.deepEqual(failure, invalidArgument, String(id))
    assert.deepEqual(getGovernance.result.create().parse(failure), invalidArgument)
  }
  // Invalid arguments never reach the governance provider; the global catalog channel takes no session at all.
  assert.deepEqual(calls, [['catalog', 0], ['governance', 'session-B']])
  assert.equal((await service.getToolCatalog()), catalog)
  assert.deepEqual(calls, [['catalog', 0], ['governance', 'session-B'], ['catalog', 0]])
  assert.equal(registered.size, createSessionToolsDescriptors().length)
  assert.equal(registered.size, 9)
  await remote.dispose()
  assert.equal(remote.available, false)
  assert.equal(services.size + registered.size, 0)
  await controller.close()
})

test('deleteWorktreeAfterMerge defaults off, hydrates older snapshots, rejects non-booleans and layers global with session overrides', async (t) => {
  // Older full snapshots predate the reusable-worktree switch: it must hydrate as false without rewriting disk.
  const legacy = legacyConfig(['delegate'])
  const rows = new Map([
    [encodeRecordKey('legacy'), { sessionId: 'legacy', config: legacy, revision: 4, updatedAt: 100 }],
    [encodeRecordKey('legacy12'), { sessionId: 'legacy12', config: (() => { const c = { ...legacy }; delete c.workerAgentPreset; return c })(), revision: 5, updatedAt: 100 }],
    [encodeRecordKey('legacy-whitelist'), { sessionId: 'legacy-whitelist', allowedTools: ['delegate'], revision: 6, updatedAt: 100 }],
  ])
  let global = { deleteWorktreeAfterMerge: false }
  const facility = memoryFacility({ rows })
  const controller = createSessionTools({ facility, globalConfigFor: () => global })
  t.after(() => controller.close())

  for (const id of ['legacy', 'legacy12', 'legacy-whitelist']) {
    const state = await controller.get(id)
    assert.equal(state.storageReady, true, id)
    assert.equal(state.config.deleteWorktreeAfterMerge, false, id)
    assert.equal(controller.resolveSessionConfig(id).deleteWorktreeAfterMerge, false, id)
  }
  assert.equal(Object.hasOwn(rows.get(encodeRecordKey('legacy')).config, 'deleteWorktreeAfterMerge'), false)

  // A live global default flows to fresh and whitelist-only sessions, while an older full
  // snapshot keeps the policy value it was written with (false) until explicitly changed.
  global = { deleteWorktreeAfterMerge: true }
  assert.equal(controller.resolveSessionConfig('legacy').deleteWorktreeAfterMerge, false)
  assert.equal((await controller.get('legacy')).config.deleteWorktreeAfterMerge, false)
  assert.equal(Object.hasOwn(rows.get(encodeRecordKey('legacy')).config, 'deleteWorktreeAfterMerge'), false)
  assert.equal(controller.resolveSessionConfig('other').deleteWorktreeAfterMerge, true)
  assert.equal((await controller.get('legacy-whitelist')).config.deleteWorktreeAfterMerge, true)

  // A session-level switch overrides the live global and persists; clearing it inherits the latest global again.
  const before = await controller.get('legacy')
  const saved = await controller.setConfig('legacy', { deleteWorktreeAfterMerge: false }, before.revision)
  assert.equal(saved.config.deleteWorktreeAfterMerge, false)
  assert.equal(facility.rows.get(encodeRecordKey('legacy')).config.deleteWorktreeAfterMerge, false)
  assert.equal(controller.resolveSessionConfig('legacy').deleteWorktreeAfterMerge, false)
  assert.equal(controller.resolveSessionConfig('other').deleteWorktreeAfterMerge, true)
  global = { deleteWorktreeAfterMerge: false }
  const enabled = await controller.setConfig('legacy', { deleteWorktreeAfterMerge: true }, saved.revision)
  assert.equal(enabled.config.deleteWorktreeAfterMerge, true)
  assert.equal(controller.resolveSessionConfig('other').deleteWorktreeAfterMerge, false)
  const cleared = await controller.clear('legacy', enabled.revision)
  assert.equal(cleared.config.deleteWorktreeAfterMerge, false)

  // Non-boolean values are rejected by direct parsing, RPC codecs, and the controller without touching state.
  const [get, setConfig] = createSessionToolsDescriptors()
  const parsePatch = setConfig.parameters[1].codec.create().parse
  const parseResult = get.result.create().parse
  for (const invalid of [null, undefined, 0, 1, 'false', 'true', [], {}]) {
    assert.throws(() => parsePatch({ deleteWorktreeAfterMerge: invalid }), TypeError, String(invalid))
    const rejected = await controller.setConfig('legacy', { deleteWorktreeAfterMerge: invalid }, cleared.revision)
    assert.equal(rejected.error.code, 'INVALID_ARGUMENT', String(invalid))
  }
  assert.throws(() => parseResult({ ...cleared, config: { ...cleared.config, deleteWorktreeAfterMerge: 'yes' } }), TypeError)
  assert.equal((await controller.get('legacy')).revision, cleared.revision)
})

test('immediateConfigApply defaults off, preserves older full snapshots, inherits live global on partial records, and validates booleans', async (t) => {
  const legacyFull = { ...defaultConfig(['delegate']) }
  delete legacyFull.immediateConfigApply
  const rows = new Map([
    [encodeRecordKey('legacy-full'), { sessionId: 'legacy-full', config: legacyFull, revision: 4, updatedAt: 100 }],
    [encodeRecordKey('legacy-whitelist'), { sessionId: 'legacy-whitelist', allowedTools: ['delegate'], revision: 5, updatedAt: 100 }],
  ])
  let global = { immediateConfigApply: false }
  const facility = memoryFacility({ rows })
  const controller = createSessionTools({ facility, globalConfigFor: () => global })
  t.after(() => controller.close())

  for (const id of ['legacy-full', 'legacy-whitelist', 'fresh']) {
    await controller.get(id)
    assert.equal(controller.resolveSessionConfig(id).immediateConfigApply, false, id)
  }
  global = { immediateConfigApply: true }
  assert.equal(controller.resolveSessionConfig('legacy-full').immediateConfigApply, false)
  assert.equal((await controller.get('legacy-full')).config.immediateConfigApply, false)
  assert.equal(controller.resolveSessionConfig('legacy-whitelist').immediateConfigApply, true)
  assert.equal(controller.resolveSessionConfig('fresh').immediateConfigApply, true)

  const before = await controller.get('legacy-full')
  const saved = await controller.setConfig('legacy-full', { immediateConfigApply: true }, before.revision)
  assert.equal(saved.config.immediateConfigApply, true)
  assert.equal(controller.resolveSessionConfig('legacy-full').immediateConfigApply, true)
  const cleared = await controller.clear('legacy-full', saved.revision)
  assert.equal(cleared.config.immediateConfigApply, true)

  for (const invalid of [null, undefined, 0, 1, 'true', [], {}]) {
    const rejected = await controller.setConfig('legacy-full', { immediateConfigApply: invalid }, cleared.revision)
    assert.equal(rejected.error.code, 'INVALID_ARGUMENT', String(invalid))
  }
})
