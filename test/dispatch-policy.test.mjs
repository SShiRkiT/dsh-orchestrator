import assert from 'node:assert/strict'
import test from 'node:test'
import { mainAgentRule } from '../lib/rules.js'
import { COLLABORATION_TOOLS, DEFAULT_ALLOWED_TOOLS, installToolSurface } from '../lib/tool-surface.js'
import { createSessionTools, createSessionToolsDescriptors, parseSessionConfigPatch } from '../lib/session-tools.js'

/** Minimal DSH 0.3.0 tools service: raw registered lookup plus declaration registrations. */
function registryTools(entries) {
  const byName = (name) => entries.find((entry) => entry.name === name)
  const tools = {
    registered: (name) => byName(name),
    registrations: {
      getAll: (_scope) => entries,
      get: (name, _scope) => byName(name),
    },
    getAll: (scope) => tools.registrations.getAll(scope),
    get: (name, scope) => tools.registrations.get(name, scope),
  }
  return tools
}

test('policy snapshots validate bounds and upgrade legacy remote results', async () => {
  const state = await createSessionTools().get('root')
  const parse = createSessionToolsDescriptors()[0].result.create().parse
  const { mainAgentCollaborationEnabled, childReusePolicy, childIdleTimeoutMinutes, ...old } = state.config
  assert.deepEqual([mainAgentCollaborationEnabled, childReusePolicy, childIdleTimeoutMinutes], [false, 'adaptive', 5])
  assert.equal(old.delegateInheritContextEnabled, false)
  assert.equal(old.peerReadOnlyConsultEnabled, false)
  assert.match(mainAgentRule(['delegate']), /2–3 个子代理，按任务需要扩展/)
  const unlimited = { ...state.config, childIdleTimeoutMinutes: 0 }
  assert.deepEqual(parse({ ...state, config: unlimited }).config, unlimited)
  assert.deepEqual(parse({ ...state, config: old }), state)
  for (const patch of [
    { mainAgentCollaborationEnabled: 1 }, { childReusePolicy: 'other' },
    ...[-1, 0.5, 525601, Infinity, '1'].map((childIdleTimeoutMinutes) => ({ childIdleTimeoutMinutes })),
  ]) {
    assert.throws(() => parseSessionConfigPatch(patch), TypeError)
    assert.throws(() => parse({ ...state, config: { ...state.config, ...patch } }), TypeError)
  }
  assert.equal(parseSessionConfigPatch({ childIdleTimeoutMinutes: 525600 }).childIdleTimeoutMinutes, 525600)
})

test('collaboration inherits only default tools and registered aliases, preserving explicit lists', async (t) => {
  const rows = new Map()
  const facility = { open: () => ({ table: () => ({ entries: () => rows.entries(), put: (k, v) => rows.set(k, v) }), close() {} }) }
  const options = { defaultAllowed: DEFAULT_ALLOWED_TOOLS, catalog: ['ops_edit_file', 'unknown', 'workflow', 'compress'] }
  const tools = createSessionTools({ facility, globalAllowedFor: (id) => tools.resolveAllowedTools(id, options) })
  t.after(() => tools.close())
  const root = await tools.get('a')
  const active = await tools.setConfig('a', { mainAgentCollaborationEnabled: true }, root.revision)
  assert.deepEqual(active.allowedTools, [...DEFAULT_ALLOWED_TOOLS, ...COLLABORATION_TOOLS, 'ops_edit_file'])
  assert.deepEqual((await tools.get('b')).allowedTools, DEFAULT_ALLOWED_TOOLS)
  assert.equal(Object.hasOwn([...rows.values()][0].config, 'allowedTools'), false)
  for (const globalAllowed of [[], ['read'], ['compress'], DEFAULT_ALLOWED_TOOLS]) {
    assert.deepEqual(tools.resolveAllowedTools('a', { ...options, globalAllowed }), globalAllowed)
  }
  await tools.set('a', [], active.revision)
  assert.deepEqual(tools.resolveAllowedTools('a', options), [])
})

test('effective preset override wins over raw inheritance in delegate guidance', () => {
  const tools = registryTools([{ name: 'delegate' }])
  const dispose = installToolSurface({
    tools, allowed: ['delegate'], inlineRootRules: false,
    resolveSessionConfig: () => ({ delegateInheritContextEnabled: true, workerAgentPreset: 'ptc' }),
    delegateInheritContextEnabled: () => false,
    describeDelegate: (_, options) => options.delegateInheritContextEnabled ? 'fork' : 'spawn',
  })
  assert.equal(tools.registrations.getAll({ id: 'root' })[0].description, 'spawn')
  dispose()
})

test('DSH 0.3.0 registrations keep projection identity and refresh dispatch and status guidance', () => {
  const names = ['delegate', 'orchestrate', 'delegate_status']
  const entries = names.map((name) => ({ name, description: 'body' }))
  const tools = registryTools(entries)
  const scope = { id: 'a' }
  const policy = { childReusePolicy: 'strict' }
  const dispose = installToolSurface({ tools, allowed: names, resolveSessionConfig: () => policy })
  const initial = tools.registrations.getAll(scope)
  assert.deepEqual(initial.map(({ name }) => name), names)
  for (const [i, entry] of initial.entries()) {
    assert.equal(tools.registrations.getAll(scope)[i], entry)
    assert.equal(tools.registrations.get(entry.name, scope), entry)
    assert.equal(tools.getAll(scope)[i], entry)
    assert.equal(tools.get(entry.name, scope), entry)
    assert.equal(tools.registered(entry.name, scope), entries[i], 'registered() keeps the raw host definition')
  }
  assert.match(initial[0].description, /allowNewReason.*全部成功交接.*勿轮询/)
  assert.match(initial[0].description, /闲置超时归档后不再复用/)
  assert.match(initial[2].description, /不算交接/)
  policy.childReusePolicy = 'adaptive'
  policy.mainAgentCollaborationEnabled = true
  const adaptive = tools.registrations.getAll(scope)
  assert.notEqual(adaptive[0], initial[0])
  assert.equal(adaptive[1], initial[1])
  assert.equal(adaptive[2], initial[2])
  assert.match(adaptive[0].description, /无关任务直接新建.*避免重复执行/)
  assert.match(adaptive[0].description, /可主动换模，切换预设时新建.*闲置超时归档后不再复用/)
  assert.match(adaptive[0].description, /没有独立工作时结束本回合，等待完成通知/)
  assert.doesNotMatch(adaptive[0].description, /allowNewReason|立即结束/)
  policy.childReusePolicy = 'independent'
  const independent = tools.registrations.getAll(scope)
  assert.match(independent[0].description, /独立模式.*已结算/)
  assert.equal(independent[1], initial[1])
  assert.notEqual(independent[2], adaptive[2])
  assert.match(independent[2].description, /独立模式禁止编辑闲置/)
  for (const entry of independent.slice(1)) assert.doesNotMatch(entry.description, /勿轮询|主代理/)
  for (const entry of independent) assert.equal(tools.registrations.get(entry.name, scope), entry)
  assert.equal(tools.registered('delegate', scope), entries[0], 'policy changes never leak into the raw lookup')
  dispose()
  assert.deepEqual(tools.registrations.getAll(scope), entries, 'dispose restores the unwrapped declarations')
  assert.equal(tools.registrations.get('delegate', scope), entries[0])
})
