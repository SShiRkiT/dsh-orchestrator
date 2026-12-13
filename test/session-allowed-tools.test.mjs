import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SESSION_TOOLS_DOMAIN,
  SESSION_TOOLS_NAMESPACE,
  SESSION_TOOLS_PACKAGE,
  SESSION_TOOLS_TABLE,
  createSessionTools,
  createSessionToolsDescriptors,
  mountSessionToolsRemote,
} from '../lib/session-tools.js'
import { COLLABORATION_TOOLS, NATIVE_TEAM_TOOLS } from '../lib/gate.js'
import { encodeRecordKey } from '../lib/state-store.js'

function defaultConfig(allowedTools = []) {
  return {
    ...legacyConfig(allowedTools),
    mainAgentCollaborationEnabled: false, childReusePolicy: 'adaptive', childIdleTimeoutMinutes: 5,
  }
}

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
      config.mainRoute = { retired: 'ignored' }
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
    assert.equal(Object.hasOwn(facility.rows.get(encodeRecordKey('old')).config, 'mainRoute'), false)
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

test('historical mainRoute is ignored on load and disappears from subsequent writes', async (t) => {
  const key = encodeRecordKey('legacy-root')
  const workerRoute = { provider: 'worker', model: 'retained' }
  const rows = new Map([[key, {
    sessionId: 'legacy-root', revision: 7, updatedAt: 100,
    config: { mainRoute: { obsolete: 'unvalidated' }, workerRoute, readOnlyEnabled: true, allowedTools: ['read'] },
  }]])
  const facility = memoryFacility({ rows })
  const controller = createSessionTools({ facility })
  t.after(() => controller.close())
  const state = await controller.get('legacy-root')
  assert.equal(state.storageReady, true)
  assert.equal(state.enabled, true)
  assert.equal(state.revision, 7)
  assert.deepEqual(state.config, { ...defaultConfig(['read']), workerRoute, readOnlyEnabled: true })
  assert.equal(Object.hasOwn(state.config, 'mainRoute'), false)
  assert.equal(Object.hasOwn(rows.get(key).config, 'mainRoute'), true, 'reading does not rewrite history')
  const saved = await controller.setConfig(state.sessionId, { superviseUnlimited: true }, state.revision)
  assert.equal(saved.revision, 8)
  assert.equal(Object.hasOwn(rows.get(key).config, 'mainRoute'), false)
  assert.deepEqual(rows.get(key).config.workerRoute, workerRoute)
  await controller.close()
  const reopened = createSessionTools({ facility })
  t.after(() => reopened.close())
  assert.deepEqual(await reopened.get(state.sessionId), saved)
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
  await controller.set('A', ['read', ...NATIVE_TEAM_TOOLS], initial.revision)
  assert.deepEqual(controller.resolveAllowedTools(a, options), ['read', ...NATIVE_TEAM_TOOLS])
  assert.deepEqual(controller.resolveAllowedTools(a, { ...options, allowAgentTeam: false }), ['read'])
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
  ])
  for (const descriptor of registered.values()) {
    assert.deepEqual(descriptor.invocation, { kind: 'direct' })
    const [session] = descriptor.parameters
    assert.deepEqual({ name: session.name, wire: session.wire, source: session.source }, {
      name: 'sessionId', wire: 'sessionId', source: 'json',
    })
    assert.equal(session.codec.acceptsUndefined, undefined)
    const codecs = [...descriptor.parameters.map(({ codec }) => codec), descriptor.result]
    assert.ok(codecs.every(({ mode, typeSymbol, create }) => mode === 'strict' && typeSymbol && typeof create === 'function'))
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
  const configCodec = setRouting.parameters[1].codec
  assert.equal(configCodec.typeSymbol, 'OrchestratorWorkspaceRoutingConfig')
  const config = configCodec.create().parse({ enabled: false, entries: routingState.entries })
  assert.throws(() => configCodec.create().parse({ ...config, unknown: true }), TypeError)
  assert.deepEqual(getRouting.result.create().parse(await service.getWorkspaceRouting('A')), routingState)
  assert.deepEqual(setRouting.result.create().parse(await service.setWorkspaceRouting('A', config)), {
    ...routingState, enabled: false,
  })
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
      defaultAllowed: ['delegate'], globalAllowed, allowAgentTeam: false,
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
      defaultAllowed: base, allowAgentTeam: false,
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
  assert.equal(Object.keys(hydrated.config).length, 16)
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
