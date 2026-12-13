import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DELEGATE_TOOL, buildActivation, createDelegateTool, languageNote, readAgentPresetOverride,
  readRoute, resolveEffectiveAgentPreset,
} from '../lib/delegate.js'
import {
  INHERIT_AGENT_PRESET_SENTINEL, buildForkActivation, buildSpawnActivation,
  workerAgentPresetFromConfig,
} from '../lib/worker.js'
import { mainAgentRule } from '../lib/rules.js'
import { isReuseCompatible } from '../lib/reuse-policy.js'
import { createStateStore } from '../lib/state-store.js'
import { createWriteLeases } from '../lib/write-lease.js'

const cfg = (provider, model, effort = '') => ({
  workerProvider: { get: () => provider },
  workerModel: { get: () => model },
  workerReasoningEffort: { get: () => effort },
})

/** An absolute declaration, so no test needs a `cwd` to resolve it. */
const SCOPE = ['C:/repo/src/a.js']

/** A fresh lease table per tool: the tool now refuses a dispatch that declares nothing. */
const leases = () => createWriteLeases()

test('readRoute returns provider and model, and omits an empty effort', () => {
  assert.deepEqual(readRoute(cfg('nexus-deepseek', 'deepseek-v4.1-flash')), {
    provider: 'nexus-deepseek',
    model: 'deepseek-v4.1-flash',
  })
})

test('readRoute carries a named effort and trims whitespace', () => {
  assert.deepEqual(readRoute(cfg(' nexus-claude ', ' claude-opus-5.5 ', ' high ')), {
    provider: 'nexus-claude',
    model: 'claude-opus-5.5',
    reasoningEffort: 'high',
  })
})

test('readRoute refuses an unconfigured route instead of inheriting the parent silently', () => {
  assert.throws(() => readRoute(cfg('', 'm')), /worker route is not configured/)
  assert.throws(() => readRoute(cfg('p', '  ')), /worker route is not configured/)
})

test('buildActivation shapes the spawn request with the route and parent delivery', () => {
  const parent = { id: 'main' }
  const signal = new AbortController().signal
  const route = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const spec = buildActivation({ args: { description: 'fix parser', prompt: 'do it' }, parent, route, maxDepth: 2, signal })
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.label, 'fix parser')
  assert.equal(spec.delivery, 'parent')
  assert.equal(spec.signal, signal)
  // DSH >= 0.2.2-rc.2 reads every field from the top level of the spec: there is no
  // `request` wrapper any more, and `name` is never set (the host assigns `agent-N`).
  assert.deepEqual(spec.prompt, [{ type: 'text', text: languageNote('do it') + 'do it' }])
  assert.equal(spec.parent, parent)
  assert.deepEqual(spec.agentOptions, route)
  assert.equal(spec.maxDepth, 2)
  assert.equal('cwd' in spec, false)
  assert.equal('request' in spec, false)
  assert.equal('name' in spec, false)
})

test('buildActivation passes cwd through and leaves out an undefined depth', () => {
  const spec = buildActivation({ args: { description: 'd', prompt: 'p', cwd: 'sub' }, parent: {}, route: {}, maxDepth: undefined })
  assert.equal(spec.cwd, 'sub')
  assert.equal('maxDepth' in spec, false)
  assert.equal('request' in spec, false)
})

test('the worker header asks for a final summary instead of a send_message report', () => {
  const header = languageNote('把这段代码重构一下')
  assert.match(header, /^用中文回复。/)
  assert.match(header, /完成任务时直接在回复中输出最终总结并结束本回合/)
  assert.match(header, /禁止调用 send_message 向父代理发送完成汇报/)
  assert.match(header, /主代理会自动接收你的收尾消息/)
  // The wording no longer depends on the request, so any prompt gets the same header.
  assert.equal(languageNote('do it'), header)
})

test('the tool is concurrency-safe, named delegate, and takes optional route overrides', () => {
  const tool = createDelegateTool({ defineTool: (d) => d, subagents: {}, config: cfg('p', 'm'), leases: leases() })
  assert.equal(tool.name, DELEGATE_TOOL)
  assert.equal(tool.isConcurrencySafe(), true)
  assert.deepEqual(Object.keys(tool.parameters).sort(), [
    'agent_preset',
    'allowNewReason',
    'cwd',
    'description',
    'isolation',
    'model',
    'prompt',
    'provider',
    'readOnly',
    'reasoning_effort',
    'team_task_id',
    'writeScope',
  ])
  // The author dialect spells requiredness per property, not as a `required` array.
  assert.equal(tool.parameters.prompt.required, true)
  assert.equal(tool.parameters.description.required, true)
  assert.equal('required' in tool.parameters.cwd, false)
  // The schema allows omission only because execute also supports explicit read-only mode.
  assert.equal('required' in tool.parameters.writeScope, false)
  assert.equal(tool.parameters.writeScope.type, 'array')
  assert.equal(tool.parameters.writeScope.items.type, 'string')
  assert.equal('default' in tool.parameters.writeScope, false)
  assert.equal(tool.parameters.readOnly.default, false)
  assert.match(tool.parameters.writeScope.description, /^写任务必填/)
  assert.match(tool.parameters.writeScope.description, /write-scope-conflict/)
  for (const key of ['provider', 'model', 'reasoning_effort', 'agent_preset']) {
    assert.equal('required' in tool.parameters[key], false)
  }
  assert.match(tool.parameters.provider.description, /仅当用户显式点名.*与 model 同传/)
  assert.match(tool.parameters.model.description, /与 provider 同传/)
  assert.match(tool.parameters.reasoning_effort.description, /仅当用户点名时才设置/)
})

test('execute rejects a missing prompt or description before touching the route', async () => {
  const tool = createDelegateTool({ defineTool: (d) => d, subagents: {}, config: cfg('p', 'm'), leases: leases() })
  await assert.rejects(
    () => tool.execute({ description: 'x', writeScope: SCOPE }, { agent: {} }),
    /non-empty prompt/,
  )
  await assert.rejects(
    () => tool.execute({ prompt: 'x', writeScope: SCOPE }, { agent: {} }),
    /non-empty description/,
  )
})

test('execute refuses a missing writeScope with write-scope-missing and starts nothing', async () => {
  let started = false
  const subagents = { resolveMaxDepth: () => 1, startActivation: async () => { started = true } }
  const tool = createDelegateTool({
    defineTool: (d) => d,
    subagents,
    config: cfg('p', 'm'),
    leases: leases(),
  })
  const exec = { agent: { id: 'main' }, signal: new AbortController().signal }
  for (const args of [
    { description: 'a', prompt: 'x' },
    { description: 'a', prompt: 'x', writeScope: null },
  ]) {
    await assert.rejects(
      () => tool.execute(args, exec),
      (error) => error?.code === 'write-scope-missing',
      JSON.stringify(args),
    )
  }
  assert.equal(started, false, 'no worker may start without a declaration')
})

test('execute refuses an empty or malformed writeScope without a lease or a worker', async () => {
  let started = false
  const subagents = { resolveMaxDepth: () => 1, startActivation: async () => { started = true } }
  const tool = createDelegateTool({
    defineTool: (d) => d,
    subagents,
    config: cfg('p', 'm'),
    leases: leases(),
  })
  const exec = { agent: { id: 'main' }, signal: new AbortController().signal }
  for (const writeScope of [[], ['ok.js', 42], { path: 'src/a.js' }]) {
    await assert.rejects(
      () => tool.execute({ description: 'a', prompt: 'x', writeScope }, exec),
      (error) => error?.code === 'write-scope-invalid',
      JSON.stringify(writeScope),
    )
  }
  assert.equal(started, false)
})

test('execute reads the route per call, so a changed route applies to the next delegation', async () => {
  const seen = []
  let route = ['nexus-deepseek', 'deepseek-v4.1-flash']
  const config = {
    workerProvider: { get: () => route[0] },
    workerModel: { get: () => route[1] },
    workerReasoningEffort: { get: () => '' },
  }
  const subagents = {
    resolveMaxDepth: () => 2,
    startActivation: async (spec) => {
      seen.push(spec.agentOptions)
      return { childId: 'child-' + seen.length }
    },
  }
  const tool = createDelegateTool({ defineTool: (d) => d, subagents, config, leases: leases() })
  const exec = { agent: { id: 'main' }, signal: new AbortController().signal }
  const first = await tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, exec)
  route = ['nexus-claude', 'claude-opus-5.5']
  await tool.execute({ description: 'b', prompt: 'y', writeScope: ['C:/repo/src/b.js'] }, exec)
  assert.equal(first.kind, 'activation')
  assert.equal(first.subagentId, 'child-1')
  assert.deepEqual(first.writeScope.scope, SCOPE)
  assert.equal(typeof first.writeScope.leaseId, 'string')
  assert.equal(seen[0].model, 'deepseek-v4.1-flash')
  assert.equal(seen[1].model, 'claude-opus-5.5')
})

test('execute fails loudly without a calling agent and does not start anything', async () => {
  let started = false
  const subagents = { resolveMaxDepth: () => 1, startActivation: async () => { started = true } }
  const tool = createDelegateTool({ defineTool: (d) => d, subagents, config: cfg('p', 'm'), leases: leases() })
  await assert.rejects(
    () => tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, { signal: new AbortController().signal }),
    /requires a calling agent/,
  )
  assert.equal(started, false)
})

test('an aborted signal stops execute before a worker is started', async () => {
  let started = false
  const subagents = { resolveMaxDepth: () => 1, startActivation: async () => { started = true } }
  const tool = createDelegateTool({ defineTool: (d) => d, subagents, config: cfg('p', 'm'), leases: leases() })
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    () => tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, { agent: {}, signal: ac.signal }),
  )
  assert.equal(started, false)
})

test('a successful start reports the child and its declared scope', async () => {
  const seen = []
  const started = { childId: 'child-9', result: Promise.resolve('done') }
  const subagents = { resolveMaxDepth: () => 1, startActivation: async () => started }
  const tool = createDelegateTool({
    defineTool: (d) => d,
    subagents,
    config: cfg('p', 'm'),
    leases: leases(),
    onStarted(parent, child, args) {
      seen.push({ parent, child, args })
    },
  })
  const exec = { agent: { id: 'main' }, signal: new AbortController().signal }
  const value = await tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, exec)
  assert.deepEqual(Object.keys(value).sort(), ['kind', 'subagentId', 'writeScope'])
  assert.equal(value.kind, 'activation')
  assert.equal(value.subagentId, 'child-9')
  assert.deepEqual(value.writeScope.scope, SCOPE)
  assert.equal(typeof value.writeScope.leaseId, 'string')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].parent, exec.agent)
  assert.equal(seen[0].child, started)
  assert.equal(seen[0].args.description, 'a')
})

test('strict auto probes non-Git isolation before matching; adaptive skips the probe', async () => {
  const exec = { agent: { id: 'parent', cwd: '/repo' }, signal: new AbortController().signal }
  const args = { description: 'new', prompt: 'task', writeScope: ['a.js'] }
  const config = { ...cfg('p', 'm'), childReusePolicy: 'strict' }
  const events = []
  const tool = createDelegateTool({
    defineTool: d => d, config, leases: leases(),
    subagents: { resolveMaxDepth: () => 1, startActivation: async () => ({ childId: 'new' }) },
    probeGitRepo(cwd) { events.push(cwd); return { isGit: false } },
    worktrees: { create() { events.push('create'); return { ok: false, code: 'not-git-repo' } } },
    listReusableChildren(parent, signal, profile) {
      events.push(profile.isolation)
      return [{ childId: 'old', agentName: 'agent-old' }]
    },
    onStarted(parent, child, started) { events.push(started.dispatchProfile.isolation) },
  })
  await assert.rejects(tool.execute(args, exec), { code: 'delegate-reuse-required' })
  assert.deepEqual(events.splice(0), ['/repo', 'shared'])
  config.childReusePolicy = 'adaptive'
  await tool.execute(args, exec)
  assert.deepEqual(events, ['create', 'shared'])
})

test('adaptive, independent and legacy defaults launch directly; strict checks the effective profile', async () => {
  const exec = { agent: { id: 'parent', cwd: '/repo' }, signal: new AbortController().signal }
  const args = {
    description: 'new', prompt: 'private', readOnly: true, cwd: './src/../lib',
    provider: 'other', model: 'other-model', agent_preset: 'ptc', team_task_id: ' task ',
  }
  const expected = {
    provider: 'other', model: 'other-model', reasoningEffort: null, agentPreset: 'ptc',
    contextMode: 'spawn', sourceCwd: '/repo/lib', isolation: 'shared', teamTaskId: 'task',
  }
  for (const policy of [undefined, 'adaptive', 'independent', 'strict']) {
    const events = []
    const tool = createDelegateTool({
      defineTool: (d) => d, config: cfg('p', 'm', 'high'),
      resolveSessionConfig: () => ({
        readOnlyEnabled: true, delegateInheritContextEnabled: true,
        ...(policy && { childReusePolicy: policy }),
      }),
      subagents: { resolveMaxDepth: () => 1, startActivation: async () => ({ childId: 'new' }) },
      listReusableChildren(parent, signal, profile) {
        assert.equal(parent, exec.agent)
        assert.equal(signal, exec.signal)
        assert.deepEqual(profile, expected)
        events.push('checked')
        return [{ childId: 'old', agentName: 'old-agent' }]
      },
      onStarted(_parent, _child, startedArgs) { events.push(startedArgs.dispatchProfile) },
      onHandoff(actual, value) { events.push(actual, value) },
    })
    await assert.rejects(tool.execute({ ...args, allowNewReason: ' ' }, exec), { code: 'delegate-invalid-new-reason' })
    if (policy === 'strict') {
      await assert.rejects(tool.execute(args, exec), { code: 'delegate-reuse-required' })
      assert.deepEqual(events.splice(0), ['checked'])
    }
    const value = await tool.execute(policy === 'strict' ? { ...args, allowNewReason: '独立任务' } : args, exec)
    assert.deepEqual(events, [expected, exec, value])
    assert.equal(events[1], exec)
    assert.equal(events[2], value)
  }
})

test('strict reuse requires durable matching evidence and uses the last end time, not updates', async () => {
  const profile = {
    provider: 'p', model: 'm', reasoningEffort: null, agentPreset: null,
    contextMode: 'spawn', sourceCwd: '/repo', isolation: 'shared', teamTaskId: null,
  }
  const store = createStateStore()
  await store.open()
  const legacy = { childId: 'old', endedAt: 100, updatedAt: 60_099, writeScope: ['old'] }
  await store.putDelegate(legacy)
  assert.deepEqual(store.getDelegate('old'), legacy)
  assert.equal(isReuseCompatible(store.getDelegate('old'), profile), false)
  await store.putDelegate({ ...legacy, dispatchProfile: { ...profile, prompt: 'secret' } })
  assert.deepEqual(store.getDelegate('old'), legacy)
  await store.putDelegate({ ...legacy, dispatchProfile: profile })
  const record = store.getDelegate('old')
  assert.deepEqual(record.dispatchProfile, profile)
  assert.equal(isReuseCompatible(record, profile, { now: 60_099, timeoutMinutes: 1 }), true)
  assert.equal(isReuseCompatible(record, profile, { now: 60_100, timeoutMinutes: 1 }), false)
  assert.equal(isReuseCompatible(record, profile, { now: 60_100, timeoutMinutes: 0 }), true)
  assert.equal(isReuseCompatible({ ...record, endedAt: null }, profile), false)
  for (const [key, value] of Object.entries({
    provider: 'q', model: 'n', reasoningEffort: 'high', agentPreset: 'ptc', contextMode: 'fork',
    sourceCwd: '/elsewhere', isolation: 'worktree', teamTaskId: 'other',
  })) assert.equal(isReuseCompatible(record, { ...profile, [key]: value }), false, key)
  await store.putWorktree({ id: 'wt', priorChildId: 'old' })
  assert.equal(store.getWorktree('wt').priorChildId, 'old')
  await store.close()
})

test('a broken onStarted cannot affect dispatch or its result', async () => {
  const subagents = { resolveMaxDepth: () => 1, startActivation: async () => ({ childId: 'child-1' }) }
  const exec = { agent: { id: 'main' }, signal: new AbortController().signal }
  const claim = { description: 'a', prompt: 'x', writeScope: SCOPE }

  const throwing = createDelegateTool({
    defineTool: (d) => d,
    subagents,
    config: cfg('p', 'm'),
    leases: leases(),
    onStarted() {
      throw new Error('supervision is broken')
    },
  })
  const thrown = await throwing.execute(claim, exec)
  assert.equal(thrown.subagentId, 'child-1')
  assert.deepEqual(thrown.writeScope.scope, SCOPE)

  // An async callback that rejects is also swallowed, so it cannot surface later.
  const rejecting = createDelegateTool({
    defineTool: (d) => d,
    subagents,
    config: cfg('p', 'm'),
    leases: leases(),
    onStarted: async () => {
      throw new Error('async supervision is broken')
    },
  })
  const rejected = await rejecting.execute(claim, exec)
  assert.equal(rejected.subagentId, 'child-1')
  assert.deepEqual(rejected.writeScope.scope, SCOPE)
  await new Promise((resolve) => setTimeout(resolve, 0))
})

const exec = () => ({ agent: { id: 'main' }, signal: new AbortController().signal })

/** A delegate tool whose subagent service records the route every worker starts on. */
function recordingTool(config) {
  const seen = []
  const subagents = {
    resolveMaxDepth: () => 1,
    startActivation: async (spec) => {
      seen.push(spec.agentOptions)
      return { childId: 'child-' + seen.length }
    },
  }
  return { seen, tool: createDelegateTool({ defineTool: (d) => d, subagents, config, leases: leases() }) }
}

test('without an override the configured route is used unchanged', async () => {
  const { seen, tool } = recordingTool(cfg('nexus-deepseek', 'deepseek-v4.1-flash', 'high'))
  await tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, exec())
  assert.deepEqual(seen, [
    { provider: 'nexus-deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
  ])
})

test('an explicit provider and model replace the configured route for that worker', async () => {
  // An empty configured route would throw if it were read, so the override must short-circuit it.
  const { seen, tool } = recordingTool(cfg('', ''))
  await tool.execute(
    { description: 'a', prompt: 'x', writeScope: SCOPE, provider: 'nexus-claude', model: 'claude-opus-5.5' },
    exec(),
  )
  assert.deepEqual(seen, [{ provider: 'nexus-claude', model: 'claude-opus-5.5' }])
})

test('provider and model must be given together, and nothing starts', async () => {
  const { seen, tool } = recordingTool(cfg('nexus-deepseek', 'deepseek-v4.1-flash'))
  for (const args of [
    { provider: 'nexus-claude' },
    { model: 'claude-opus-5.5' },
    { provider: 'nexus-claude', model: '  ' },
    { reasoning_effort: 'high' },
  ]) {
    await assert.rejects(
      () => tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE, ...args }, exec()),
      /"provider" and "model" must be given together/,
    )
    assert.equal(seen.length, 0, JSON.stringify(args))
  }
})

test('a non-string override field is refused instead of coerced', async () => {
  const { seen, tool } = recordingTool(cfg('p', 'm'))
  await assert.rejects(
    () => tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE, provider: 7, model: 'm' }, exec()),
    /"provider" must be a string/,
  )
  assert.equal(seen.length, 0)
})

test('reasoning_effort passes through with the override and is trimmed', async () => {
  const { seen, tool } = recordingTool(cfg('', ''))
  await tool.execute(
    {
      description: 'a',
      prompt: 'x',
      writeScope: SCOPE,
      provider: ' nexus-claude ',
      model: ' claude-opus-5.5 ',
      reasoning_effort: ' high ',
    },
    exec(),
  )
  assert.deepEqual(seen, [
    { provider: 'nexus-claude', model: 'claude-opus-5.5', reasoningEffort: 'high' },
  ])
})

test('the description keeps the main-agent rule and the execute contract, without a name list', () => {
  // The gate is an allow list, so the test drives it with a whitelist: every other tool
  // is blocked by not being named. The description no longer repeats those names.
  const allowed = ['delegate', 'orchestrate', 'delegate_status', 'todo_write']
  const tool = createDelegateTool({
    defineTool: (d) => d,
    subagents: {},
    config: cfg('p', 'm'),
    leases: leases(),
    allowedTools: allowed,
  })
  assert.equal(tool.description.startsWith(mainAgentRule(allowed)), true)
  // The whitelist is enforced, never enumerated: no name list and no canary leaks.
  const canary = 'canary_whitelist_tool_7f31'
  const longList = [...allowed, canary, 'read', 'edit', 'glob', 'grep', 'bash']
  assert.equal(tool.description.includes(allowed.join(', ')), false)
  assert.equal(tool.description.includes(canary), false)
  assert.equal(tool.describeFor(longList).includes(canary), false)
  assert.equal(mainAgentRule(longList).includes(canary), false)
  assert.equal(mainAgentRule(longList).includes(longList.join(', ')), false)
  assert.equal(tool.describeFor(longList).includes('主代理白名单'), false)
  // The planning-only rule, in one dense Chinese paragraph.
  assert.match(tool.description, /主代理仅规划/)
  assert.match(tool.description, /执行工作默认交给子代理/)
  assert.match(tool.description, /勿试探隐藏工具/)
  assert.match(tool.description, /相关任务可用 send_message.*无关任务直接新建/)
  assert.match(tool.describeFor(allowed, { childReusePolicy: 'strict' }), /优先 send_message.*allowNewReason/)
  assert.match(tool.describeFor(allowed, { childReusePolicy: 'independent' }), /独立模式下新建/)
  assert.match(tool.describeFor(allowed, { mainAgentCollaborationEnabled: true }), /主代理协同执行/)
  assert.match(tool.description, /写任务每轮重取租约，冲突或锁树时停止，结束后释放租约/)
  assert.match(tool.description, /已授权任务在新会话或压缩后直接继续/)
  assert.match(tool.description, /独立任务同轮派发，派发或交接前须在同一步正文向用户简述阶段结论与安排。整批成功交接后立即结束本回合，等待完成通知。勿轮询/)
  assert.ok(tool.description.indexOf('按任务相关性') < tool.description.indexOf('独立任务同轮派发'))
  // The retry contract.
  assert.match(tool.description, /子代理无收尾中断时插件会自动重试，期间勿重派/)
  assert.match(tool.description, /提示停止重试时按通知询问用户/)
  // The route override contract and removed clauses.
  assert.match(tool.description, /AGENTS\.md/)
  assert.match(tool.description, /路由默认省略，勿猜或沿用历史/)
  assert.match(tool.description, /当前指令优先且仅本次有效。provider\/model 成对，reasoning_effort 须点名并随该对/)
  assert.equal(tool.description.includes('run_code'), false)
  assert.equal(tool.description.includes('可直接调用 compress'), false)
  // Separator space between rule and body when enabled.
  assert.equal(tool.description.includes('。 Team 任务板只作对齐'), true)
  // The body's handoff contract.
  assert.match(tool.description, /prompt 须写清目标、允许修改的文件、验收命令与兜底方案。/)
  assert.match(tool.description, /只读调研.*isolation: "shared".*不得修改文件/)
  assert.match(tool.description, /立即返回子代理 ID 及宿主提供的 agentName，二者均可填 send_message\.agent。结束时自动通知/)
  assert.match(tool.description, /严禁要求子代理用 send_message 汇报/)
  assert.match(tool.description, /Worktree 不自动合回，须评审后显式合回或丢弃/)
  assert.match(tool.description, /多个独立任务在同一轮并发发起；同构批量请用 orchestrate/)
  assert.match(tool.parameters.provider.description, /AGENTS\.md/)
  for (const param of ['provider', 'model']) {
    const description = tool.parameters[param].description
    assert.match(description, /省略走 worker 路由/, param)
  }
})

test('the description only recommends delegate_status while it is on the live whitelist', () => {
  let allowed = ['delegate', 'delegate_status']
  const tool = createDelegateTool({
    defineTool: (definition) => definition,
    subagents: {},
    config: cfg('p', 'm'),
    leases: leases(),
    allowedTools: () => allowed,
  })

  assert.match(tool.description, /delegate_status\(edit\) 更新，再用 send_message 唤醒/)
  allowed = ['delegate']
  assert.doesNotMatch(tool.description, /delegate_status/)

  // The same registered tool follows another membership clause without re-registering.
  allowed = ['delegate', 'worktree_manage']
  assert.match(tool.description, /须用 worktree_manage 评审后显式合回或丢弃/)
  allowed = ['delegate']
  assert.match(tool.description, /须评审后显式合回或丢弃/)
})

test('a delegated child no longer sees this tool, so there is no worker variant', () => {
  // `lib/index.js` restricts the pair away from a child; the description is written for
  // the planner only and has no role-neutral twin.
  const tool = createDelegateTool({
    defineTool: (definition) => definition,
    subagents: {},
    config: cfg('p', 'm'),
    leases: leases(),
    allowedTools: ['delegate', 'orchestrate'],
  })
  assert.match(tool.description, /主代理仅规划/)
  assert.equal('workerText' in tool, false)
  assert.match(tool.parameters.provider.description, /仅当用户显式点名.*与 model 同传/)
  assert.match(tool.parameters.model.description, /与 provider 同传/)
})

test('when dispatch mode is off, delegate drops the main-agent rule and refuses execution', async () => {
  let enabled = false
  let started = false
  const leaseTable = leases()
  const subagents = {
    resolveMaxDepth: () => 1,
    startActivation: async () => {
      started = true
      return { childId: 'child-1' }
    },
  }
  const tool = createDelegateTool({
    defineTool: (d) => d,
    subagents,
    config: { ...cfg('p', 'm'), enabled: { get: () => enabled } },
    leases: leaseTable,
    allowedTools: ['delegate', 'orchestrate'],
  })

  assert.equal(tool.description.includes('主代理仅规划'), false)
  assert.match(tool.description, /^Team 任务板只作对齐。派发单个独立任务/)

  await assert.rejects(
    () => tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, exec()),
    /"delegate" is disabled while dispatch mode is off/,
  )
  assert.equal(started, false)
  assert.equal(leaseTable.size, 0)

  enabled = true
  assert.match(tool.description, /^主代理仅规划/)
})

test('agentPreset helpers resolve priority, inherit sentinels, and spawn vs fork specs', () => {
  assert.equal(INHERIT_AGENT_PRESET_SENTINEL, '__inherit__')
  assert.equal(workerAgentPresetFromConfig({}), '')
  assert.equal(workerAgentPresetFromConfig({ workerAgentPreset: '  worker-ptc  ' }), 'worker-ptc')
  assert.equal(workerAgentPresetFromConfig({ workerAgentPreset: { get: () => ' ptc ' } }), 'ptc')
  assert.equal(workerAgentPresetFromConfig({ workerAgentPreset: 123 }), '')

  assert.equal(readAgentPresetOverride({}, DELEGATE_TOOL), undefined)
  assert.equal(readAgentPresetOverride({ agent_preset: '   ' }, DELEGATE_TOOL), undefined)
  assert.equal(readAgentPresetOverride({ agent_preset: ' worker-ptc ' }, DELEGATE_TOOL), 'worker-ptc')
  assert.equal(readAgentPresetOverride({ agent_preset: 'inherit' }, DELEGATE_TOOL), 'inherit')
  assert.throws(() => readAgentPresetOverride({ agent_preset: 123 }, DELEGATE_TOOL), /"agent_preset" must be a string/)
  assert.throws(() => readAgentPresetOverride({ agent_preset: null }, DELEGATE_TOOL), /"agent_preset" must be a string/)

  assert.equal(resolveEffectiveAgentPreset({ override: 'worker-ptc', defaultPreset: 'ptc' }), 'worker-ptc')
  assert.equal(resolveEffectiveAgentPreset({ override: 'inherit', defaultPreset: 'ptc' }), undefined)
  assert.equal(resolveEffectiveAgentPreset({ override: '__inherit__', defaultPreset: 'ptc' }), undefined)
  assert.equal(resolveEffectiveAgentPreset({ override: undefined, defaultPreset: 'ptc' }), 'ptc')
  assert.equal(resolveEffectiveAgentPreset({ override: '', defaultPreset: 'ptc' }), 'ptc')
  assert.equal(resolveEffectiveAgentPreset({ override: undefined, defaultPreset: '__inherit__' }), undefined)
  assert.equal(resolveEffectiveAgentPreset({ override: undefined, defaultPreset: 'inherit' }), undefined)
  assert.equal(resolveEffectiveAgentPreset({ override: undefined, defaultPreset: '' }), undefined)

  const withPreset = buildSpawnActivation({
    prompt: 'p', label: 'l', parent: {}, route: { provider: 'p', model: 'm' }, agentPreset: ' worker-ptc ',
  })
  assert.equal(withPreset.provider, 'spawn')
  assert.equal(withPreset.agentPreset, 'worker-ptc')

  const withoutPreset = buildSpawnActivation({
    prompt: 'p', label: 'l', parent: {}, route: { provider: 'p', model: 'm' }, agentPreset: '',
  })
  assert.equal('agentPreset' in withoutPreset, false)

  const forkSpec = buildForkActivation({
    prompt: 'p', label: 'l', parent: {}, route: { provider: 'p', model: 'm' }, agentPreset: 'worker-ptc',
  })
  assert.equal(forkSpec.provider, 'fork')
  assert.equal('agentPreset' in forkSpec, false)
})

test('delegate resolves agent_preset > session workerAgentPreset > global config and supports inherit sentinel', async () => {
  const specs = []
  let globalPreset = 'global-ptc'
  let sessionConfig
  const leaseTable = leases()
  const subagents = {
    resolveMaxDepth: () => 2,
    startActivation: async (spec) => {
      specs.push(spec)
      return { childId: `child-${specs.length}` }
    },
  }
  const tool = createDelegateTool({
    defineTool: (d) => d,
    subagents,
    config: { ...cfg('p', 'm'), workerAgentPreset: { get: () => globalPreset } },
    resolveSessionConfig: () => sessionConfig,
    leases: leaseTable,
  })

  // 1. Falls back to global volatile config
  const r1 = await tool.execute({ description: 'd1', prompt: 'p1', writeScope: ['C:/repo/src/1.js'] }, exec())
  assert.equal(specs[0].agentPreset, 'global-ptc')
  assert.deepEqual(r1.details, { agentPreset: 'global-ptc' })

  // 2. Session override takes precedence over global (including empty string to inherit)
  sessionConfig = { enabled: true, workerAgentPreset: 'session-ptc' }
  const r2 = await tool.execute({ description: 'd2', prompt: 'p2', writeScope: ['C:/repo/src/2.js'] }, exec())
  assert.equal(specs[1].agentPreset, 'session-ptc')
  assert.deepEqual(r2.details, { agentPreset: 'session-ptc' })

  // 3. Explicit per-call agent_preset overrides session
  const r3 = await tool.execute(
    { description: 'd3', prompt: 'p3', writeScope: ['C:/repo/src/3.js'], agent_preset: 'call-ptc' },
    exec(),
  )
  assert.equal(specs[2].agentPreset, 'call-ptc')
  assert.deepEqual(r3.details, { agentPreset: 'call-ptc' })

  // 4. Explicit 'inherit' and '__inherit__' override session/global preset back to inheriting main agent
  const r4 = await tool.execute(
    { description: 'd4', prompt: 'p4', writeScope: ['C:/repo/src/4.js'], agent_preset: 'inherit' },
    exec(),
  )
  assert.equal('agentPreset' in specs[3], false)
  assert.equal('details' in r4, false)

  const r5 = await tool.execute(
    { description: 'd5', prompt: 'p5', writeScope: ['C:/repo/src/5.js'], agent_preset: '__inherit__' },
    exec(),
  )
  assert.equal('agentPreset' in specs[4], false)
  assert.equal('details' in r5, false)

  // 5. Session empty string overrides non-empty global preset back to inheriting main agent
  sessionConfig = { enabled: true, workerAgentPreset: '' }
  const r6 = await tool.execute({ description: 'd6', prompt: 'p6', writeScope: ['C:/repo/src/6.js'] }, exec())
  assert.equal('agentPreset' in specs[5], false)
  assert.equal('details' in r6, false)

  // 6. Non-string agent_preset is rejected before acquiring a lease
  const beforeLeases = leaseTable.size
  await assert.rejects(
    () => tool.execute({ description: 'd7', prompt: 'p7', writeScope: ['C:/repo/src/7.js'], agent_preset: 42 }, exec()),
    /"agent_preset" must be a string/,
  )
  assert.equal(leaseTable.size, beforeLeases)
  assert.equal(specs.length, 6)
})
