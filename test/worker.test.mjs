import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildClearDefaultRoutePatch,
  buildForkActivation,
  buildSpawnActivation,
  migrateLegacyWorkerRouteToOfficial,
  normalizeReasoningEffort,
  readRoute,
  readRouteOverride,
  resolveDefaultWorkerRoute,
  validateRouteWithLlm,
  workerRouteFromConfig,
} from '../lib/worker.js'

const ref = (value) => ({ get: () => value })
const cfg = (provider, model, effort = '') => ({
  workerProvider: ref(provider),
  workerModel: ref(model),
  workerReasoningEffort: ref(effort),
})
const ROUTE_ERROR = /^Error: orchestrator: the worker route is not configured \(set workerProvider and workerModel\)$/

function recorder(implementation) {
  const calls = []
  const fn = (...args) => {
    calls.push(args)
    return implementation?.(...args)
  }
  fn.calls = calls
  return fn
}

test('normalizeReasoningEffort trims strings and normalizes blank or case-insensitive off to undefined', () => {
  assert.equal(normalizeReasoningEffort(' high '), 'high')
  assert.equal(normalizeReasoningEffort('HIGH'), 'HIGH')
  assert.equal(normalizeReasoningEffort('minimal'), 'minimal')
  assert.equal(normalizeReasoningEffort('offline'), 'offline')
  for (const value of ['', '   ', 'off', 'OFF', ' Off ', '\tOff\n', undefined, null, 42, {}, ['high']]) {
    assert.equal(normalizeReasoningEffort(value), undefined, JSON.stringify(value))
  }
})

test('workerRouteFromConfig and readRoute omit a legacy off effort and trim the route', () => {
  assert.deepEqual(workerRouteFromConfig(cfg(' p ', ' m ', ' OFF ')), { provider: 'p', model: 'm' })
  assert.deepEqual(workerRouteFromConfig(cfg('p', 'm', ' high ')), { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.equal(workerRouteFromConfig(cfg('', '', 'high')), null)
  assert.equal(workerRouteFromConfig(cfg('p', '')), null)
  assert.equal(workerRouteFromConfig(cfg('', 'm')), null)

  assert.deepEqual(readRoute(cfg(' nexus ', ' model ', ' OFF ')), { provider: 'nexus', model: 'model' })
  assert.deepEqual(readRoute(cfg(' nexus ', ' model ', ' high ')), { provider: 'nexus', model: 'model', reasoningEffort: 'high' })
  assert.equal(readRoute(cfg('', '  ', 'high')), undefined, 'both fields blank means follow the parent')
  assert.equal(readRoute({}), undefined)
  assert.equal(readRoute(undefined), undefined)
})

test('readRoute keeps refusing half-configured routes with the historical message', () => {
  for (const config of [cfg('', 'm'), cfg('p', '  '), cfg('  ', 'm'), cfg('p', '')]) {
    assert.throws(() => readRoute(config), (error) => error instanceof Error && ROUTE_ERROR.test(String(error)))
  }
  const plain = { workerProvider: 'p', workerModel: '', workerReasoningEffort: '' }
  assert.throws(() => readRoute(plain), ROUTE_ERROR)
})

test('readRouteOverride normalizes off, keeps pair semantics and preserves half-route refusal', () => {
  const tool = 'delegate'
  assert.equal(readRouteOverride({}, tool), undefined)
  assert.equal(readRouteOverride({ reasoning_effort: 'off' }, tool), undefined, 'a lone off effort is the same as omitted')
  assert.equal(readRouteOverride({ reasoning_effort: ' OFF ' }, tool), undefined)
  assert.deepEqual(readRouteOverride({ provider: ' p ', model: ' m ', reasoning_effort: ' off ' }, tool), {
    provider: 'p', model: 'm',
  })
  assert.deepEqual(readRouteOverride({ provider: ' p ', model: ' m ', reasoning_effort: ' high ' }, tool), {
    provider: 'p', model: 'm', reasoningEffort: 'high',
  })
  assert.throws(() => readRouteOverride({ reasoning_effort: 'high' }, tool), /"provider" and "model" must be given together/)
  for (const args of [
    { provider: 'p' },
    { model: 'm' },
    { provider: 'p', reasoning_effort: 'off' },
    { model: 'm', reasoning_effort: 'off' },
  ]) {
    assert.throws(
      () => readRouteOverride(args, tool),
      /"provider" and "model" must be given together/,
      JSON.stringify(args),
    )
  }
  assert.throws(() => readRouteOverride({ provider: 7, model: 'm' }, tool), /"provider" must be a string/)
  assert.throws(() => readRouteOverride({ provider: 'p', model: 'm', reasoning_effort: 7 }, tool), /"reasoning_effort" must be a string/)
})

test('buildSpawnActivation omits agentOptions when no route is set and keeps an explicit route unchanged', () => {
  const explicit = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const withRoute = buildSpawnActivation({ prompt: 'p', label: 'l', parent: {}, route: explicit, delivery: 'parent' })
  assert.equal(withRoute.agentOptions, explicit)

  for (const route of [undefined, null]) {
    const inherited = buildSpawnActivation({ prompt: 'p', label: 'l', parent: {}, route, delivery: 'parent' })
    assert.equal(inherited.provider, 'spawn')
    assert.equal('agentOptions' in inherited, false, 'follow the parent model by omitting agentOptions')
    assert.deepEqual(inherited.prompt, [{ type: 'text', text: 'p' }])
  }
  const empty = buildSpawnActivation({ prompt: 'p', label: 'l', parent: {}, route: {}, delivery: 'parent' })
  assert.deepEqual(empty.agentOptions, {}, 'only nullish routes are omitted')
})

test('buildForkActivation omits agentOptions for an unset route and still drops agentPreset', () => {
  for (const route of [undefined, null]) {
    const spec = buildForkActivation({ prompt: 'p', label: 'l', parent: {}, route, agentPreset: 'ptc', delivery: 'parent' })
    assert.equal(spec.provider, 'fork')
    assert.equal('agentOptions' in spec, false)
    assert.equal('agentPreset' in spec, false)
  }
  const explicit = { provider: 'p', model: 'm' }
  const withRoute = buildForkActivation({ prompt: 'p', label: 'l', parent: {}, route: explicit, delivery: 'parent' })
  assert.equal(withRoute.provider, 'fork')
  assert.equal(withRoute.agentOptions, explicit)
})

test('resolveDefaultWorkerRoute gives a valid sessionRoute the highest priority and normalizes only its effort', () => {
  const config = cfg('legacy-p', 'legacy-m', 'high')
  const selection = { defaultRoute: () => ({ provider: 'official-p', model: 'official-m' }) }
  assert.deepEqual(resolveDefaultWorkerRoute({
    config, subagentModelSelection: selection,
    sessionRoute: { provider: ' session-p ', model: ' session-m ', reasoningEffort: ' OFF ' },
  }), { provider: 'session-p', model: 'session-m' }, 'session effort off is omitted and plugin effort is not merged')
  assert.deepEqual(resolveDefaultWorkerRoute({
    config, subagentModelSelection: selection,
    sessionRoute: { provider: 'session-p', model: 'session-m', reasoningEffort: ' low ' },
  }), { provider: 'session-p', model: 'session-m', reasoningEffort: 'low' })
  assert.deepEqual(resolveDefaultWorkerRoute({
    config: cfg('', ''), subagentModelSelection: selection,
    sessionRoute: { provider: 'session-p', model: 'session-m' },
  }), { provider: 'session-p', model: 'session-m' })
  assert.deepEqual(resolveDefaultWorkerRoute({
    config, subagentModelSelection: selection,
    sessionRoute: { provider: 'only-provider', model: '   ' },
  }), { provider: 'official-p', model: 'official-m', reasoningEffort: 'high' }, 'an invalid session route falls through')
})

test('resolveDefaultWorkerRoute uses the official default route and merges normalized plugin reasoning effort', () => {
  const selection = { defaultRoute: () => ({ provider: ' official-p ', model: ' official-m ' }) }
  assert.deepEqual(resolveDefaultWorkerRoute({ config: cfg('legacy-p', 'legacy-m', ' high '), subagentModelSelection: selection }), {
    provider: 'official-p', model: 'official-m', reasoningEffort: 'high',
  })
  assert.deepEqual(resolveDefaultWorkerRoute({ config: cfg('legacy-p', 'legacy-m', ' OFF '), subagentModelSelection: selection }), {
    provider: 'official-p', model: 'official-m',
  })
  assert.deepEqual(resolveDefaultWorkerRoute({ config: cfg('', ''), subagentModelSelection: selection }), {
    provider: 'official-p', model: 'official-m',
  })
  // A half-written legacy fallback is irrelevant while the official route is readable.
  assert.deepEqual(resolveDefaultWorkerRoute({
    config: cfg('legacy-only', '', ' low '), subagentModelSelection: selection,
  }), { provider: 'official-p', model: 'official-m', reasoningEffort: 'low' })

  const getterOnly = { getDefaultModel: () => ({ provider: 'getter-p', model: 'getter-m' }) }
  assert.deepEqual(resolveDefaultWorkerRoute({ config: cfg('', ''), subagentModelSelection: getterOnly }), {
    provider: 'getter-p', model: 'getter-m',
  })
  const both = {
    defaultRoute: () => ({ provider: 'preferred', model: 'preferred-m' }),
    getDefaultModel: () => ({ provider: 'fallback', model: 'fallback-m' }),
  }
  assert.deepEqual(resolveDefaultWorkerRoute({ config: cfg('', ''), subagentModelSelection: both }), {
    provider: 'preferred', model: 'preferred-m',
  })
})

test('resolveDefaultWorkerRoute falls back to readRoute when the official selection is unavailable or throws', () => {
  const config = cfg('plugin-p', 'plugin-m', 'high')
  const expected = { provider: 'plugin-p', model: 'plugin-m', reasoningEffort: 'high' }
  for (const selection of [
    undefined, null, {}, { defaultRoute: 'not-a-function' },
    { defaultRoute: () => { throw new Error('official service is gone') } },
    { getDefaultModel: () => { throw new Error('official getter failed') } },
    { get defaultRoute() { throw new Error('property read failed') } },
  ]) {
    assert.deepEqual(resolveDefaultWorkerRoute({ config, subagentModelSelection: selection }), expected)
  }
  assert.equal(resolveDefaultWorkerRoute({ config: cfg('', ''), subagentModelSelection: undefined }), undefined)
  assert.throws(() => resolveDefaultWorkerRoute({ config: cfg('p', ''), subagentModelSelection: undefined }), ROUTE_ERROR)
})

test('resolveDefaultWorkerRoute treats an available but unset official route as follow-parent unless plugin fallback is opted in', () => {
  const selection = { defaultRoute: () => undefined }
  const config = cfg('plugin-p', 'plugin-m', ' high ')
  assert.equal(resolveDefaultWorkerRoute({ config, subagentModelSelection: selection }), undefined)
  assert.equal(resolveDefaultWorkerRoute({ config, subagentModelSelection: selection, fallbackToPluginWhenOfficialUnset: 'yes' }), undefined)
  assert.deepEqual(resolveDefaultWorkerRoute({
    config, subagentModelSelection: selection, fallbackToPluginWhenOfficialUnset: true,
  }), { provider: 'plugin-p', model: 'plugin-m', reasoningEffort: 'high' })
  assert.equal(resolveDefaultWorkerRoute({
    config: cfg('', ''), subagentModelSelection: selection, fallbackToPluginWhenOfficialUnset: true,
  }), undefined)
  assert.throws(() => resolveDefaultWorkerRoute({
    config: cfg('plugin-p', ''), subagentModelSelection: selection, fallbackToPluginWhenOfficialUnset: true,
  }), ROUTE_ERROR)

  for (const empty of [undefined, null, {}, { provider: ' ', model: '' }, { provider: 'p', model: '' }]) {
    const reader = { defaultRoute: () => empty }
    assert.equal(resolveDefaultWorkerRoute({ config, subagentModelSelection: reader }), undefined, JSON.stringify(empty))
    assert.deepEqual(resolveDefaultWorkerRoute({
      config, subagentModelSelection: reader, fallbackToPluginWhenOfficialUnset: true,
    }), { provider: 'plugin-p', model: 'plugin-m', reasoningEffort: 'high' })
  }
  const getterUnset = { getDefaultModel: () => undefined }
  assert.equal(resolveDefaultWorkerRoute({ config, subagentModelSelection: getterUnset }), undefined)
  assert.deepEqual(resolveDefaultWorkerRoute({
    config, subagentModelSelection: getterUnset, fallbackToPluginWhenOfficialUnset: true,
  }), { provider: 'plugin-p', model: 'plugin-m', reasoningEffort: 'high' })
})

test('migrateLegacyWorkerRouteToOfficial returns already-migrated before touching any service', async () => {
  const patchSettings = recorder(async () => ({}))
  const markMigrated = recorder()
  const warn = recorder()
  const result = await migrateLegacyWorkerRouteToOfficial({
    config: cfg('p', 'm'), migrated: true, markMigrated, patchSettings, warn,
    subagentModelSelection: { defaultRoute: () => ({ provider: 'official', model: 'official' }) },
  })
  assert.deepEqual(result, { status: 'already-migrated' })
  assert.equal(patchSettings.calls.length, 0)
  assert.equal(markMigrated.calls.length, 0)
  assert.equal(warn.calls.length, 0)
})

test('migrateLegacyWorkerRouteToOfficial reports official-unavailable without writing or marking', async () => {
  for (const selection of [
    undefined, null, {}, { defaultRoute: 'nope' },
    { defaultRoute: () => { throw new Error('settings read failed') } },
    { get defaultRoute() { throw new Error('getter failed') } },
  ]) {
    const patchSettings = recorder(async () => ({}))
    const markMigrated = recorder()
    const warn = recorder()
    const result = await migrateLegacyWorkerRouteToOfficial({
      config: cfg('legacy-p', 'legacy-m'), subagentModelSelection: selection, patchSettings, markMigrated, warn,
    })
    assert.deepEqual(result, { status: 'official-unavailable', fallbackToPlugin: true })
    assert.equal(patchSettings.calls.length, 0)
    assert.equal(markMigrated.calls.length, 0)
    assert.equal(warn.calls.length, 0)
  }
})

test('migrateLegacyWorkerRouteToOfficial records official-present and returns the official route', async () => {
  const markMigrated = recorder()
  const patchSettings = recorder(async () => ({}))
  const warn = recorder()
  const result = await migrateLegacyWorkerRouteToOfficial({
    config: cfg('legacy-p', 'legacy-m', 'high'),
    subagentModelSelection: { defaultRoute: () => ({ provider: ' official-p ', model: ' official-m ' }) },
    patchSettings, markMigrated, warn,
  })
  assert.deepEqual(result, { status: 'official-present', route: { provider: 'official-p', model: 'official-m' } })
  assert.equal(markMigrated.calls.length, 1)
  assert.equal(patchSettings.calls.length, 0)
  assert.equal(warn.calls.length, 0)

  const viaGetter = await migrateLegacyWorkerRouteToOfficial({
    config: cfg('', ''), subagentModelSelection: { getDefaultModel: () => ({ provider: 'g-p', model: 'g-m' }) },
    patchSettings, markMigrated: recorder(), warn,
  })
  assert.deepEqual(viaGetter, { status: 'official-present', route: { provider: 'g-p', model: 'g-m' } })
})

test('migrateLegacyWorkerRouteToOfficial marks nothing-to-migrate when the legacy route is empty or half configured', async () => {
  for (const config of [cfg('', ''), cfg('', '', 'high'), cfg('legacy-only', ''), cfg('', 'legacy-only'), undefined]) {
    const markMigrated = recorder()
    const patchSettings = recorder(async () => ({}))
    const warn = recorder()
    const result = await migrateLegacyWorkerRouteToOfficial({
      config, subagentModelSelection: { defaultRoute: () => undefined }, patchSettings, markMigrated, warn,
    })
    assert.deepEqual(result, { status: 'nothing-to-migrate' })
    assert.equal(markMigrated.calls.length, 1)
    assert.equal(patchSettings.calls.length, 0)
    assert.equal(warn.calls.length, 0)
  }
})

test('migrateLegacyWorkerRouteToOfficial moves a legacy route into defaultModel once and returns it', async () => {
  const patchSettings = recorder(async () => ({ ok: true }))
  const markMigrated = recorder(async () => {})
  const warn = recorder()
  const result = await migrateLegacyWorkerRouteToOfficial({
    config: cfg(' legacy-p ', ' legacy-m ', ' high '),
    subagentModelSelection: { defaultRoute: () => undefined },
    patchSettings, markMigrated, warn,
  })
  assert.deepEqual(result, {
    status: 'migrated',
    route: { provider: 'legacy-p', model: 'legacy-m', reasoningEffort: 'high' },
  })
  assert.deepEqual(patchSettings.calls, [[[
    { op: 'set', path: ['defaultModel'], value: { provider: 'legacy-p', model: 'legacy-m' } },
  ]]])
  assert.equal(markMigrated.calls.length, 1)
  assert.equal(warn.calls.length, 0)

  const offPatch = recorder(async () => undefined)
  const offMark = recorder()
  const offResult = await migrateLegacyWorkerRouteToOfficial({
    config: cfg('p', 'm', ' OFF '),
    subagentModelSelection: { defaultRoute: () => undefined },
    patchSettings: offPatch, markMigrated: offMark, warn,
  })
  assert.deepEqual(offResult, { status: 'migrated', route: { provider: 'p', model: 'm' } })
  assert.deepEqual(offPatch.calls[0][0][0].value, { provider: 'p', model: 'm' })
  assert.equal(offMark.calls.length, 1)
})

test('migrateLegacyWorkerRouteToOfficial warns on read-only failure and falls back without throwing', async () => {
  const readOnly = Object.assign(new Error('settings are read-only'), { code: 'READ_ONLY' })
  const patchSettings = recorder(async () => { throw readOnly })
  const markMigrated = recorder()
  const warn = recorder()
  const result = await migrateLegacyWorkerRouteToOfficial({
    config: cfg('legacy-p', 'legacy-m', 'high'),
    subagentModelSelection: { defaultRoute: () => undefined },
    patchSettings, markMigrated, warn,
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.fallbackToPlugin, true)
  assert.equal(result.error, readOnly)
  assert.equal(markMigrated.calls.length, 0)
  assert.equal(warn.calls.length, 1)
  assert.match(String(warn.calls[0][0]), /failed to migrate/i)
  assert.equal(warn.calls[0][1], readOnly)

  const missingTransport = await migrateLegacyWorkerRouteToOfficial({
    config: cfg('legacy-p', 'legacy-m'),
    subagentModelSelection: { defaultRoute: () => undefined },
    markMigrated: recorder(),
    warn: recorder(),
  })
  assert.equal(missingTransport.status, 'failed')
  assert.equal(missingTransport.fallbackToPlugin, true)
  assert.ok(missingTransport.error instanceof TypeError)

  const rejected = await migrateLegacyWorkerRouteToOfficial({
    config: cfg('legacy-p', 'legacy-m'),
    subagentModelSelection: { defaultRoute: () => undefined },
    patchSettings: async () => ({ ok: false, error: 'permission denied' }),
    markMigrated: recorder(),
    warn: recorder(),
  })
  assert.equal(rejected.status, 'failed')
  assert.equal(rejected.error.message, 'permission denied')
})

test('buildClearDefaultRoutePatch returns fresh matching official and plugin cleanup patches', () => {
  const first = buildClearDefaultRoutePatch()
  assert.deepEqual(first, {
    officialPatch: [{ op: 'unset', path: ['defaultModel'] }],
    pluginPatch: { workerProvider: '', workerModel: '', workerReasoningEffort: '' },
  })
  const second = buildClearDefaultRoutePatch()
  assert.notEqual(first, second)
  assert.notEqual(first.officialPatch, second.officialPatch)
  assert.notEqual(first.pluginPatch, second.pluginPatch)
  first.officialPatch[0].op = 'mutated'
  first.pluginPatch.workerProvider = 'mutated'
  assert.deepEqual(second, {
    officialPatch: [{ op: 'unset', path: ['defaultModel'] }],
    pluginPatch: { workerProvider: '', workerModel: '', workerReasoningEffort: '' },
  })
})

test('validateRouteWithLlm skips an absent route or an absent resolver without calling it', async () => {
  const resolveCallConfig = recorder(async () => ({ provider: 'p', model: 'm' }))
  for (const route of [undefined, null]) {
    assert.deepEqual(await validateRouteWithLlm({ resolveCallConfig }, route), { ok: true, skipped: true })
  }
  assert.deepEqual(await validateRouteWithLlm(undefined, { provider: 'p', model: 'm' }), { ok: true, skipped: true })
  assert.deepEqual(await validateRouteWithLlm({ resolveCallConfig: 'not-a-function' }, { provider: 'p', model: 'm' }), { ok: true, skipped: true })
  assert.equal(resolveCallConfig.calls.length, 0)
})

test('validateRouteWithLlm returns the resolved config and passes the route and signal through', async () => {
  const route = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const signal = new AbortController().signal
  const resolved = { provider: 'p', model: 'm', reasoningEffort: 'high', maxTokens: 4096 }
  const resolveCallConfig = recorder(async (receivedRoute, receivedSignal) => {
    assert.equal(receivedRoute, route)
    assert.equal(receivedSignal, signal)
    return resolved
  })
  assert.deepEqual(await validateRouteWithLlm({ resolveCallConfig }, route, signal), { ok: true, config: resolved })
  assert.equal(resolveCallConfig.calls.length, 1)
})

test('validateRouteWithLlm rejects NO_ADAPTER and reports other failures with stable code and message', async () => {
  const route = { provider: 'p', model: 'm' }
  const noAdapter = Object.assign(new Error('no adapter registered for provider "p"'), { code: 'NO_ADAPTER' })
  assert.deepEqual(await validateRouteWithLlm({ resolveCallConfig: async () => { throw noAdapter } }, route), {
    ok: false, code: 'NO_ADAPTER', message: 'no adapter registered for provider "p"', error: noAdapter,
  })

  const denied = Object.assign(new Error('model is not available'), { code: 'MODEL_UNAVAILABLE' })
  assert.deepEqual(await validateRouteWithLlm({ resolveCallConfig: async () => { throw denied } }, route), {
    ok: false, code: 'MODEL_UNAVAILABLE', message: 'model is not available', error: denied,
  })
  const unsupported = Object.assign(new Error('bad effort'), { code: 'UNSUPPORTED_REASONING_EFFORT' })
  assert.deepEqual(await validateRouteWithLlm({ resolveCallConfig: async () => { throw unsupported } }, route), {
    ok: false, code: 'UNSUPPORTED_REASONING_EFFORT', message: 'bad effort', error: unsupported,
  })
  const plain = new Error('boom')
  assert.deepEqual(await validateRouteWithLlm({ resolveCallConfig: async () => { throw plain } }, route), {
    ok: false, code: 'MODEL_UNAVAILABLE', message: 'boom', error: plain,
  })
  const emptyCode = Object.assign(new Error('empty code'), { code: '' })
  assert.equal((await validateRouteWithLlm({ resolveCallConfig: async () => { throw emptyCode } }, route)).code, 'MODEL_UNAVAILABLE')
  const numericCode = Object.assign(new Error('numeric code'), { code: 401 })
  assert.equal((await validateRouteWithLlm({ resolveCallConfig: async () => { throw numericCode } }, route)).code, 'MODEL_UNAVAILABLE')
  assert.deepEqual(await validateRouteWithLlm({ resolveCallConfig: async () => { throw 'plain string' } }, route), {
    ok: false, code: 'MODEL_UNAVAILABLE', message: 'plain string', error: 'plain string',
  })
})

test('validateRouteWithLlm never swallows abort semantics', async () => {
  const route = { provider: 'p', model: 'm' }
  const preAborted = new AbortController()
  const preReason = new Error('already cancelled')
  preAborted.abort(preReason)
  const neverCalled = recorder(async () => ({ provider: 'p', model: 'm' }))
  await assert.rejects(() => validateRouteWithLlm({ resolveCallConfig: neverCalled }, route, preAborted.signal), (error) => error === preReason)
  assert.equal(neverCalled.calls.length, 0)

  const controller = new AbortController()
  const abortError = Object.assign(new Error('route lookup aborted'), { code: 'ABORT_ERR' })
  const throwsOnAbort = async () => {
    controller.abort(new Error('caller cancelled'))
    throw abortError
  }
  await assert.rejects(() => validateRouteWithLlm({ resolveCallConfig: throwsOnAbort }, route, controller.signal), (error) => error === abortError)

  const noAdapterAbort = new AbortController()
  const abortedNoAdapter = async () => {
    noAdapterAbort.abort(new Error('caller cancelled'))
    throw Object.assign(new Error('no adapter'), { code: 'NO_ADAPTER' })
  }
  await assert.rejects(
    () => validateRouteWithLlm({ resolveCallConfig: abortedNoAdapter }, route, noAdapterAbort.signal),
    (error) => error?.code === 'NO_ADAPTER',
  )

  const returnsAfterAbort = new AbortController()
  const abortReason = new Error('cancelled during resolution')
  const resolvesLate = async () => {
    returnsAfterAbort.abort(abortReason)
    return { provider: 'p', model: 'm' }
  }
  await assert.rejects(() => validateRouteWithLlm({ resolveCallConfig: resolvesLate }, route, returnsAfterAbort.signal), (error) => error === abortReason)
})
