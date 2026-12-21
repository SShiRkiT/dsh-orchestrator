import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildForkActivation,
  buildSpawnActivation,
  normalizeReasoningEffort,
  readRouteOverride,
  resolveDefaultWorkerRoute,
  validateRouteWithLlm,
} from '../lib/worker.js'

const ref = (value) => ({ get: () => value })
const cfg = (effort = '') => ({ workerReasoningEffort: ref(effort) })
/** Legacy plugin config fields a profile may still carry; current code never reads them. */
const legacyCfg = (provider, model, effort = '') => ({
  workerProvider: ref(provider),
  workerModel: ref(model),
  workerReasoningEffort: ref(effort),
})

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
  const config = cfg('high')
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
    config: cfg(''), subagentModelSelection: selection,
    sessionRoute: { provider: 'session-p', model: 'session-m' },
  }), { provider: 'session-p', model: 'session-m' })
  assert.deepEqual(resolveDefaultWorkerRoute({
    config, subagentModelSelection: selection,
    sessionRoute: { provider: 'only-provider', model: '   ' },
  }), { provider: 'official-p', model: 'official-m', reasoningEffort: 'high' }, 'an invalid session route falls through')
})

test('resolveDefaultWorkerRoute uses the official defaultRoute and merges normalized plugin reasoning effort', () => {
  const selection = { defaultRoute: () => ({ provider: ' official-p ', model: ' official-m ' }) }
  assert.deepEqual(resolveDefaultWorkerRoute({ config: legacyCfg('legacy-p', 'legacy-m', ' high '), subagentModelSelection: selection }), {
    provider: 'official-p', model: 'official-m', reasoningEffort: 'high',
  })
  assert.deepEqual(resolveDefaultWorkerRoute({ config: legacyCfg('legacy-p', 'legacy-m', ' OFF '), subagentModelSelection: selection }), {
    provider: 'official-p', model: 'official-m',
  })
  assert.deepEqual(resolveDefaultWorkerRoute({ config: cfg(''), subagentModelSelection: selection }), {
    provider: 'official-p', model: 'official-m',
  })
  // Legacy provider/model fields and a half-written pair never compete with the official route.
  assert.deepEqual(resolveDefaultWorkerRoute({
    config: legacyCfg('legacy-only', '', ' low '), subagentModelSelection: selection,
  }), { provider: 'official-p', model: 'official-m', reasoningEffort: 'low' })

  const getterOnly = { getDefaultModel: () => ({ provider: 'getter-p', model: 'getter-m' }) }
  assert.equal(resolveDefaultWorkerRoute({ config: cfg('high'), subagentModelSelection: getterOnly }), undefined,
    'the removed getDefaultModel spelling is not an official reader')
  const both = {
    defaultRoute: () => ({ provider: 'preferred', model: 'preferred-m' }),
    getDefaultModel: () => ({ provider: 'fallback', model: 'fallback-m' }),
  }
  assert.deepEqual(resolveDefaultWorkerRoute({ config: cfg(''), subagentModelSelection: both }), {
    provider: 'preferred', model: 'preferred-m',
  })
})

test('resolveDefaultWorkerRoute follows the parent when the official selection is unavailable, throws, or is unset', () => {
  const config = legacyCfg('plugin-p', 'plugin-m', 'high')
  for (const selection of [
    undefined, null, {}, { defaultRoute: 'not-a-function' },
    { getDefaultModel: () => ({ provider: 'getter-p', model: 'getter-m' }) },
    { defaultRoute: () => { throw new Error('official service is gone') } },
    { getDefaultModel: () => { throw new Error('official getter failed') } },
    { get defaultRoute() { throw new Error('property read failed') } },
    { defaultRoute: () => undefined },
    { defaultRoute: () => null },
    { defaultRoute: () => ({}) },
    { defaultRoute: () => ({ provider: ' ', model: '' }) },
    { defaultRoute: () => ({ provider: 'p', model: '' }) },
  ]) {
    assert.equal(resolveDefaultWorkerRoute({ config, subagentModelSelection: selection }), undefined)
  }
  assert.equal(resolveDefaultWorkerRoute({ config, subagentModelSelection: undefined }), undefined)
  assert.equal(resolveDefaultWorkerRoute({ config: legacyCfg('only-p', ''), subagentModelSelection: undefined }), undefined,
    'a half-configured legacy pair no longer throws or selects a route')
  assert.equal(resolveDefaultWorkerRoute(), undefined)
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
