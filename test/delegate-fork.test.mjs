import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { buildActivation, createDelegateTool } from '../lib/delegate.js'
import { createOrchestrateTool } from '../lib/orchestrate.js'
import { createBatchResults } from '../lib/batch-results.js'
import { buildSpawnActivation } from '../lib/worker.js'
import { createWriteLeases } from '../lib/write-lease.js'

const cwd = path.resolve('test/delegate-fork-fixture')
const scopePath = (base, file) => path.join(base, file).replace(/\\/g, '/')
const claim = { description: 'scoped task', prompt: '本轮仅修改 src/a.js 并验收。', writeScope: ['src/a.js'] }
const exec = () => ({
  agent: { id: 'parent', cwd, session: { header: { cwd } } },
  signal: new AbortController().signal,
})
const forkProvider = () => ({
  inheritsParentContext: true,
  capabilities: { agentOptions: true, depthLimit: true },
})

/** Record real tool and lease behavior while stubbing host activation and worktrees. */
function fixture(options = {}) {
  const events = []
  const specs = []
  const leases = createWriteLeases()
  const worktree = {
    id: 'wt-fork', branch: 'dsh-wt/fork',
    worktreePath: path.join(cwd, '.worktrees', 'fork'),
    execCwd: path.join(cwd, '.worktrees', 'fork'),
  }
  const subagents = {
    resolveMaxDepth: () => Object.hasOwn(options, 'maxDepth') ? options.maxDepth : 2,
    getProvider(name) {
      events.push(`provider:${name}`)
      return Object.hasOwn(options, 'provider') ? options.provider : forkProvider()
    },
    async startActivation(spec) {
      events.push('start')
      specs.push(spec)
      if (options.startError) throw options.startError
      return options.started ?? { childId: `child-${specs.length}`, name: `agent-${specs.length}` }
    },
  }
  if (options.noGetProvider) delete subagents.getProvider
  if (options.getProvider) subagents.getProvider = options.getProvider
  const config = { workerReasoningEffort: 'high', ...options.config }
  const persistence = {
    async beforeLaunch(write) {
      events.push('persist-launch')
      assert.equal(write.readOnly ? write.lease === null : leases.get(write.lease.leaseId) !== undefined, true)
      await options.beforeLaunch?.(write)
    },
    assertActive() {},
    isDisposing: () => false,
    async afterFailedLaunch(write) {
      events.push('persist-failure')
      assert.equal(leases.size, 0)
      assert.equal(write.worktree?.id, worktree.id)
    },
  }
  const tool = createDelegateTool({
    defineTool: (definition) => definition,
    subagents, config, leases, persistence,
    worktrees: {
      create() { events.push('create'); return { ok: true, worktree } },
      rebindChild(id, childId) { events.push(`rebind:${id}:${childId}`) },
      bindChild(id, childId) { events.push(`bind:${id}:${childId}`) },
      discard(id) { events.push(`discard:${id}`); return { ok: true } },
    },
    resolveSessionConfig: options.resolveSessionConfig,
    listReusableChildren: options.listReusableChildren,
    onStarted(_parent, _started, _args, write) {
      events.push('registered')
      options.onStarted?.(write)
    },
    ...(Object.hasOwn(options, 'allowedTools') ? { allowedTools: options.allowedTools } : {}),
  })
  return { tool, events, specs, leases, worktree, subagents, config }
}

for (const value of [undefined, false, null, 'true', 1]) {
  test(`inheritance is off unless the effective switch is strictly true: ${String(value)}`, async () => {
    const h = fixture({ config: { delegateInheritContextEnabled: value }, noGetProvider: true })
    await h.tool.execute({ ...claim, isolation: 'shared' }, exec())
    assert.equal(h.specs[0].provider, 'spawn')
    assert.doesNotMatch(h.specs[0].prompt[0].text, /你继承的父会话历史/)
    assert.equal(h.events.some((event) => event.startsWith('provider:')), false)
  })
}

test('the session switch and global volatile fallback are read for each new delegation', async () => {
  let global = true
  let session
  const h = fixture({
    config: { delegateInheritContextEnabled: { get: () => global } },
    resolveSessionConfig: () => session,
  })
  const dispatch = (file) => h.tool.execute({ ...claim, writeScope: [file], isolation: 'shared' }, exec())
  await dispatch('one.js')
  session = { delegateInheritContextEnabled: false }
  await dispatch('two.js')
  session = { delegateInheritContextEnabled: true }
  global = false
  await dispatch('three.js')
  session = {}
  await dispatch('four.js')
  assert.deepEqual(h.specs.map((spec) => spec.provider), ['fork', 'spawn', 'fork', 'spawn'])
  assert.deepEqual(h.events.filter((event) => event.startsWith('provider:')), ['provider:fork', 'provider:fork'])
})

test('an unreadable global switch falls back to spawn', async () => {
  const h = fixture({
    noGetProvider: true,
    config: { delegateInheritContextEnabled: { get() { throw new Error('unreadable') } } },
  })
  await h.tool.execute({ ...claim, isolation: 'shared' }, exec())
  assert.equal(h.specs[0].provider, 'spawn')
})

test('fork retains the selected model route, task cwd, parent delivery and isolated lease', async () => {
  let registered
  const h = fixture({
    config: { delegateInheritContextEnabled: true },
    onStarted: (write) => { registered = write },
  })
  const call = exec()
  const args = {
    ...claim, cwd, isolation: 'worktree', team_task_id: 'task-2',
    provider: 'explicit-model-provider', model: 'explicit-model', reasoning_effort: 'low',
  }
  const result = await h.tool.execute(args, call)
  const spec = h.specs[0]
  assert.equal(spec.provider, 'fork')
  assert.deepEqual(spec.agentOptions, {
    provider: 'explicit-model-provider', model: 'explicit-model', reasoningEffort: 'low',
  })
  assert.equal(spec.cwd, h.worktree.execCwd)
  assert.equal(spec.parent, call.agent)
  assert.equal(spec.signal, call.signal)
  assert.equal(spec.maxDepth, 2)
  assert.equal(spec.delivery, 'parent')
  assert.equal(spec.label, claim.description)
  assert.equal('seed' in spec, false, 'the plugin never copies session history')
  assert.equal('request' in spec, false)
  assert.match(spec.prompt[0].text, /本次派发前已记录的上下文（不含正在执行的当前步骤）/)
  assert.match(spec.prompt[0].text, /只执行本次 prompt 指定的目标，不续做历史中的其他任务/)
  assert.match(spec.prompt[0].text, /写入权限、只读约束与执行 cwd 由本次任务给定/)
  assert.match(spec.prompt[0].text, /独立 Worktree/)
  assert.match(spec.prompt[0].text, /task-2/)
  assert.ok(spec.prompt[0].text.includes(claim.prompt))
  assert.equal(result.subagentId, 'child-1')
  assert.equal(result.agentName, 'agent-1')
  assert.equal(result.worktree.execCwd, h.worktree.execCwd)
  assert.deepEqual(result.writeScope.scope, [scopePath(h.worktree.execCwd, 'src/a.js')])
  assert.equal(h.leases.list()[0].childId, result.subagentId)
  assert.equal(registered.cwd, h.worktree.execCwd)
  assert.deepEqual(h.events, [
    'provider:fork', 'create', 'persist-launch', 'start',
    'rebind:wt-fork:child-1', 'bind:wt-fork:child-1', 'registered',
  ])
})

test('fork uses the effective session route and resolves the current relative cwd', async () => {
  const workerRoute = { provider: 'session-provider', model: 'session-model' }
  const h = fixture({ resolveSessionConfig: () => ({ delegateInheritContextEnabled: true, workerRoute }) })
  await h.tool.execute({ ...claim, cwd: 'current-task', isolation: 'shared' }, exec())
  assert.deepEqual(h.specs[0].agentOptions, workerRoute)
  assert.equal(h.specs[0].cwd, `${cwd}/current-task`)
})

const unsupported = [
  ['missing lookup', { noGetProvider: true }],
  ['missing provider', { provider: undefined }],
  ['unknown inheritance', { provider: { capabilities: { agentOptions: true, depthLimit: true } } }],
  ['false inheritance', { provider: { ...forkProvider(), inheritsParentContext: false } }],
  ['non-boolean inheritance', { provider: { ...forkProvider(), inheritsParentContext: 'true' } }],
  ['unknown capabilities', { provider: { inheritsParentContext: true } }],
  ['unknown route support', { provider: { inheritsParentContext: true, capabilities: { depthLimit: true } } }],
  ['false route support', { provider: { ...forkProvider(), capabilities: { agentOptions: false, depthLimit: true } } }],
  ['non-boolean route support', { provider: { ...forkProvider(), capabilities: { agentOptions: 'true', depthLimit: true } } }],
  ['unknown depth support', { provider: { ...forkProvider(), capabilities: { agentOptions: true } } }],
  ['false depth support', { provider: { ...forkProvider(), capabilities: { agentOptions: true, depthLimit: false } } }],
  ['throwing lookup', { getProvider() { throw new Error('provider unavailable') } }],
]
for (const [name, options] of unsupported) {
  test(`fork refuses ${name} before worktree, lease, launch persistence or registration`, async () => {
    const h = fixture({ ...options, config: { delegateInheritContextEnabled: true } })
    await assert.rejects(() => h.tool.execute({ ...claim, isolation: 'worktree' }, exec()), (error) => {
      assert.equal(error.code, 'delegate-fork-unavailable')
      assert.match(error.message, /关闭继承.*disable/)
      return true
    })
    assert.equal(h.leases.size, 0)
    assert.equal(h.specs.length, 0)
    assert.deepEqual(h.events.filter((event) => !event.startsWith('provider:')), [])
  })
}

test('fork only requires depthLimit when a depth limit is present', async () => {
  const h = fixture({
    maxDepth: undefined,
    provider: { inheritsParentContext: true, capabilities: { agentOptions: true, outputSchema: false, agentPreset: false } },
    config: { delegateInheritContextEnabled: true },
  })
  await h.tool.execute({ ...claim, isolation: 'shared' }, exec())
  assert.equal(h.specs[0].provider, 'fork')
  assert.equal('maxDepth' in h.specs[0], false)
})

test('reuse takes priority over fork capability refusal and produces no launch side effects', async () => {
  const candidates = [{ childId: 'idle-child', agentName: 'agent-idle' }]
  const h = fixture({
    config: { delegateInheritContextEnabled: true, childReusePolicy: 'strict' }, provider: undefined,
    listReusableChildren: async () => candidates,
  })
  await assert.rejects(() => h.tool.execute(claim, exec()), (error) => {
    assert.equal(error.code, 'delegate-reuse-required')
    assert.deepEqual(error.details.candidates, candidates)
    return true
  })
  assert.deepEqual(h.events, [])
  assert.equal(h.leases.size, 0)
  await assert.rejects(
    () => h.tool.execute({ ...claim, allowNewReason: '原代理无法继续' }, exec()),
    (error) => error.code === 'delegate-fork-unavailable',
  )
  assert.deepEqual(h.events, ['provider:fork'])
})

test('read-only fork keeps the current cwd and read-only notice without a lease or worktree', async () => {
  const h = fixture({ config: { delegateInheritContextEnabled: true } })
  const result = await h.tool.execute({ description: 'review', prompt: '只读评审。', readOnly: true }, exec())
  assert.equal(result.readOnly, true)
  assert.equal(result.writeScope, undefined)
  assert.equal(h.leases.size, 0)
  assert.equal(h.events.includes('create'), false)
  assert.equal(h.specs[0].cwd, cwd)
  assert.equal(h.specs[0].provider, 'fork')
  assert.match(h.specs[0].prompt[0].text, /本任务仅限只读，不得写入文件/)
})

for (const failure of ['provider race', 'persistence failure', 'missing child id']) {
  test(`fork ${failure} uses the existing failed-launch cleanup`, async () => {
    const h = fixture({
      config: { delegateInheritContextEnabled: true },
      ...(failure === 'provider race' ? { startError: new Error('fork removed during launch') } : {}),
      ...(failure === 'persistence failure' ? { beforeLaunch() { throw new Error('persistence failed') } } : {}),
      ...(failure === 'missing child id' ? { started: {} } : {}),
    })
    await assert.rejects(() => h.tool.execute({ ...claim, isolation: 'worktree' }, exec()), /removed|persistence failed|未返回子代理 ID/)
    assert.equal(h.leases.size, 0)
    assert.deepEqual(h.events.slice(-2), ['discard:wt-fork', 'persist-failure'])
    assert.equal(h.events.includes('registered'), false)
  })
}

test('scoped and legacy descriptions use the live strict inheritance boolean', () => {
  for (const allowedTools of [undefined, ['delegate', 'send_message']]) {
    const h = fixture({ ...(allowedTools === undefined ? {} : { allowedTools }) })
    assert.match(h.tool.description, /子代理看不到本会话/)
    h.config.delegateInheritContextEnabled = true
    assert.match(h.tool.description, /本次派发前已记录的父会话历史（不含正在执行的当前步骤）/)
    assert.doesNotMatch(h.tool.description, /子代理看不到本会话/)
    assert.match(h.tool.describeFor(['delegate'], { delegateInheritContextEnabled: false }), /子代理看不到本会话/)
    assert.match(h.tool.describeFor(['delegate'], { delegateInheritContextEnabled: true }), /写入权限与执行 cwd 由本次任务给定/)
    assert.match(h.tool.describeFor(['delegate'], { delegateInheritContextEnabled: 'true' }), /子代理看不到本会话/)
    assert.match(h.tool.parameters.prompt.description, /完整任务说明.*本轮新信息.*允许修改的文件/)
  }
})

test('the spawn builder and orchestrate remain on spawn when delegate inheritance is enabled', async () => {
  assert.equal(buildSpawnActivation({ route: { provider: 'model-provider', model: 'model' } }).provider, 'spawn')
  assert.equal(buildActivation({ args: claim, parent: {}, route: {} }).provider, 'spawn')
  const specs = []
  const tool = createOrchestrateTool({
    defineTool: (definition) => definition,
    config: { delegateInheritContextEnabled: true },
    leases: createWriteLeases(),
    results: createBatchResults(),
    subagents: {
      resolveMaxDepth: () => 1,
      getProvider() { assert.fail('orchestrate must not inspect the fork provider') },
      async startActivation(spec) {
        specs.push(spec)
        return { childId: 'batch-1', result: Promise.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }) }
      },
    },
  })
  const result = await tool.execute({ cwd, writeScope: ['src/a.js'], items: [1], stages: [{ name: 'stage', prompt: 'process' }] }, exec())
  assert.equal(result.agentsStarted, 1)
  assert.equal(specs[0].provider, 'spawn')
  assert.equal(specs[0].delivery, 'caller')
})

test('delegate automatically downgrades fork to spawn when default workerAgentPreset is set', async () => {
  const h = fixture({
    noGetProvider: true,
    config: { delegateInheritContextEnabled: true, workerAgentPreset: 'worker-ptc' },
  })
  const result = await h.tool.execute({ ...claim, isolation: 'worktree' }, exec())
  assert.equal(h.specs[0].provider, 'spawn')
  assert.equal(h.specs[0].agentPreset, 'worker-ptc')
  assert.doesNotMatch(h.specs[0].prompt[0].text, /你继承的父会话历史/)
  assert.equal(h.events.some((event) => event.startsWith('provider:')), false)
  assert.equal(result.worktree.id, h.worktree.id)
  assert.deepEqual(result.details, {
    worktree: result.worktree,
    agentPreset: 'worker-ptc',
    forkDowngradedToSpawn: true,
  })
})

test('delegate automatically downgrades fork to spawn when per-call agent_preset is given, and keeps fork on inherit', async () => {
  const h = fixture({
    resolveSessionConfig: () => ({
      enabled: true,
      delegateInheritContextEnabled: true,
      workerAgentPreset: 'default-ptc',
    }),
  })

  // Per-call concrete preset downgrades to spawn without querying fork provider
  const r1 = await h.tool.execute({ ...claim, writeScope: ['src/a.js'], isolation: 'shared', agent_preset: 'ptc' }, exec())
  assert.equal(h.specs[0].provider, 'spawn')
  assert.equal(h.specs[0].agentPreset, 'ptc')
  assert.doesNotMatch(h.specs[0].prompt[0].text, /你继承的父会话历史/)
  assert.deepEqual(r1.details, { agentPreset: 'ptc', forkDowngradedToSpawn: true })
  assert.equal(h.events.filter((e) => e === 'provider:fork').length, 0)

  // Per-call "inherit" overrides default workerAgentPreset so fork stays active
  const r2 = await h.tool.execute({ ...claim, writeScope: ['src/b.js'], isolation: 'shared', agent_preset: 'inherit' }, exec())
  assert.equal(h.specs[1].provider, 'fork')
  assert.equal('agentPreset' in h.specs[1], false)
  assert.match(h.specs[1].prompt[0].text, /你继承的父会话历史/)
  assert.equal('details' in r2, false)
  assert.equal(h.events.filter((e) => e === 'provider:fork').length, 1)

  // buildActivation also enforces spawn when both inheritContext and agentPreset are passed
  const direct = buildActivation({
    args: claim, parent: {}, route: { provider: 'p', model: 'm' }, inheritContext: true, agentPreset: 'ptc',
  })
  assert.equal(direct.provider, 'spawn')
  assert.equal(direct.agentPreset, 'ptc')
  assert.doesNotMatch(direct.prompt[0].text, /你继承的父会话历史/)
})

test('subagent-fork-step: bilingual fork notices and descriptions reflect pre-dispatch history without claiming completed turns only', () => {
  const h = fixture({ config: { delegateInheritContextEnabled: true } })
  const zhDesc = h.tool.describeFor(['delegate'], { delegateInheritContextEnabled: true, locale: 'zh' })
  const enDesc = h.tool.describeFor(['delegate'], { delegateInheritContextEnabled: true, locale: 'en' })
  assert.match(zhDesc, /派发前已记录的父会话历史（不含正在执行的当前步骤）/)
  assert.doesNotMatch(zhDesc, /仅截至最近一个已结束轮次|看不到当前派发轮次/)
  assert.match(enDesc, /parent history recorded before dispatch \(excluding the active step\)/)
  assert.doesNotMatch(enDesc, /completed turn|excludes the current dispatch turn/i)
  const enAct = buildActivation({ args: claim, parent: {}, route: { provider: 'p', model: 'm' }, inheritContext: true, locale: 'en' })
  assert.equal(enAct.provider, 'fork')
  assert.match(enAct.prompt[0].text, /events recorded before this dispatch \(excluding the currently executing step\)/)
  assert.doesNotMatch(enAct.prompt[0].text, /completed turn|excludes the current dispatch turn/i)
})
