import assert from 'node:assert/strict'
import test from 'node:test'
import { mainAgentRule } from '../lib/rules.js'
import { COLLABORATION_TOOLS, DEFAULT_ALLOWED_TOOLS, installToolSurface } from '../lib/tool-surface.js'
import { createSessionTools, createSessionToolsDescriptors, parseSessionConfigPatch } from '../lib/session-tools.js'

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
  const tools = { definitions: () => [{ name: 'delegate' }] }
  const dispose = installToolSurface({
    tools, allowed: ['delegate'],
    resolveSessionConfig: () => ({ delegateInheritContextEnabled: true, workerAgentPreset: 'ptc' }),
    delegateInheritContextEnabled: () => false,
    describeDelegate: (_, options) => options.delegateInheritContextEnabled ? 'fork' : 'spawn',
  })
  assert.equal(tools.definitions({ id: 'root' })[0].description, 'spawn')
  dispose()
})

for (const method of ['definitions', 'getAll']) {
  test(`${method} keeps projection identity and refreshes dispatch and status guidance`, () => {
    const names = ['delegate', 'orchestrate', 'delegate_status']
    const entries = names.map((name) => ({ name, description: 'body' }))
    const tools = { [method]: () => entries, get: (name) => entries.find((item) => item.name === name) }
    const scope = { id: 'a' }
    const policy = { childReusePolicy: 'strict' }
    const dispose = installToolSurface({ tools, allowed: names, resolveSessionConfig: () => policy, describeDelegate: mainAgentRule })
    const initial = tools[method](scope)
    for (const [i, entry] of initial.entries()) {
      assert.equal(tools[method](scope)[i], entry)
      if (method === 'getAll') assert.equal(tools.get(entry.name, scope), entry)
    }
    assert.match(initial[0].description, /allowNewReason.*整批成功交接/)
    assert.match(initial[0].description, /闲置超时归档后不再复用/)
    assert.match(initial[2].description, /勿轮询.*不算交接/)
    policy.childReusePolicy = 'adaptive'
    policy.mainAgentCollaborationEnabled = true
    for (const item of tools[method](scope).slice(0, 2)) {
      assert.match(item.description, /无关任务直接新建.*避免重复执行/)
      assert.match(item.description, /路由或预设不同.*闲置超时归档后不再复用/)
      assert.match(item.description, /没有独立工作时结束本回合，等待完成通知/)
      assert.doesNotMatch(item.description, /allowNewReason|立即结束/)
    }
    policy.childReusePolicy = 'independent'
    for (const item of tools[method](scope)) assert.match(item.description, /独立模式.*已结算/)
    dispose()
  })
}
