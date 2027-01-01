import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { TOOL_GUIDANCE_SECTION_PREFIX, disabledToolMessage } from '../lib/api.js'
import {
  DELEGATE_TOOL, WRITE_SCOPE_TOOL_CODES, WriteScopeError, buildActivation, createDelegateTool, dispatchWorkspaceRoot,
  dispatchWriteParameters, languageNote, readAgentPresetOverride, resolveEffectiveAgentPreset,
} from '../lib/delegate.js'
import {
  INHERIT_AGENT_PRESET_SENTINEL, buildForkActivation, buildSpawnActivation,
  workerAgentPresetFromConfig,
} from '../lib/worker.js'
import { mainAgentRule, toolGuidanceFor } from '../lib/rules.js'
import { isReuseCompatible, normalizeSourceCwd } from '../lib/reuse-policy.js'
import { createStateStore } from '../lib/state-store.js'
import {
  HANDOFF_RECENCY_REMINDER, HANDOFF_RECENCY_REMINDER_COLLAB, HANDOFF_RECENCY_REMINDER_COLLAB_EN, handoffRecencyReminder,
} from '../lib/turn-control.js'
import { createWriteLeases } from '../lib/write-lease.js'

const cfg = (effort = '') => ({ workerReasoningEffort: { get: () => effort } })
/** Legacy plugin fields a profile may still carry; current code never reads them. */
const legacyCfg = (provider, model, effort = '') => ({
  ...cfg(effort),
  workerProvider: { get: () => provider },
  workerModel: { get: () => model },
})

/** An absolute declaration, so no test needs a `cwd` to resolve it. */
const SCOPE = ['C:/repo/src/a.js']

/** A fresh lease table per tool: the tool now refuses a dispatch that declares nothing. */
const leases = () => createWriteLeases()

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

test('dispatchWorkspaceRoot prefers the injected live resolver, then getWorkspaceRoot, then live exec fields', () => {
  const session = { header: { cwd: 'C:/stale-header' }, cwd: 'C:/stale-session' }
  const exec = {
    cwd: 'C:/exec-cwd',
    agent: { cwd: 'C:/agent-cwd', session },
    workingDirectory: { get: (target) => target === session ? '  C:/exec-live  ' : undefined },
  }
  const legacy = () => '  C:/legacy-root  '
  assert.equal(dispatchWorkspaceRoot(exec, legacy, () => '  C:/injected-live  '), 'C:/injected-live')
  let seenSession
  const service = { get: (target) => { seenSession = target; return '  C:/service-live  ' } }
  assert.equal(dispatchWorkspaceRoot(exec, legacy, service), 'C:/service-live')
  assert.equal(seenSession, session)
  assert.equal(dispatchWorkspaceRoot(exec, legacy, () => '   '), 'C:/legacy-root',
    'a blank or absent live answer falls through to the legacy root')
  assert.equal(dispatchWorkspaceRoot(exec, legacy, { get: () => { throw new Error('lookup broke') } }), 'C:/legacy-root')
  assert.equal(dispatchWorkspaceRoot(exec, legacy, () => { throw new Error('lookup broke') }), 'C:/legacy-root')
  assert.equal(dispatchWorkspaceRoot(exec, undefined, undefined), 'C:/exec-live',
    'without a resolver or legacy lookup, exec.workingDirectory.get wins over every snapshot')
  assert.equal(dispatchWorkspaceRoot(exec, () => '  ', undefined), 'C:/exec-live')
  assert.equal(dispatchWorkspaceRoot({ cwd: ' C:/only-exec ' }), 'C:/only-exec')
  assert.equal(dispatchWorkspaceRoot({ agent: { cwd: ' C:/only-agent ' } }), 'C:/only-agent')
  assert.equal(dispatchWorkspaceRoot({ agent: { session: { header: { cwd: ' C:/only-header ' } } } }), 'C:/only-header')
  assert.equal(dispatchWorkspaceRoot({ agent: { session: { cwd: ' C:/only-session ' } } }), 'C:/only-session')
  assert.equal(dispatchWorkspaceRoot({}, () => { throw new Error('lookup broke') }), null)
  assert.equal(dispatchWorkspaceRoot({}), null)
})

test('delegate prefers the live working directory over a stale header for shared cwd, scope and workspace authority', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delegate-live-cwd-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const live = fs.realpathSync.native(base)
  const stale = path.join(os.tmpdir(), 'dsh-delegate-stale-header-not-live')
  const starts = []
  const leases = createWriteLeases()
  const seenSessions = []
  const session = { header: { cwd: stale } }
  const exec = { agent: { id: 'main-live', session }, signal: new AbortController().signal }
  const service = { get(target) { seenSessions.push(target); return `  ${live}  ` } }
  const tool = createDelegateTool({
    defineTool: (definition) => definition,
    subagents: {
      resolveMaxDepth: () => 1,
      async startActivation(spec) { starts.push(spec); return { childId: 'live-child' } },
    },
    config: cfg(), leases, resolveWorkingDirectory: service, isWorktreeEnabled: () => false,
  })
  const result = await tool.execute({ description: 'live cwd', prompt: 'write', cwd: 'nested/writer', writeScope: ['out.txt'] }, exec)
  assert.equal(starts.length, 1)
  assert.ok(seenSessions.length >= 2, 'both workspace-root and cwd lookups consult the live service')
  assert.ok(seenSessions.every((value) => value === session), 'every live lookup receives the calling session')
  assert.equal(path.resolve(starts[0].cwd), path.join(live, 'nested', 'writer'))
  assert.equal(starts[0].cwd.includes(stale), false)
  assert.equal(result.subagentId, 'live-child')
  assert.equal(path.resolve(result.writeScope.scope[0]), path.join(live, 'nested', 'writer', 'out.txt'))
  assert.equal(leases.size, 1)
  assert.equal(path.resolve(leases.list()[0].scope[0]), path.join(live, 'nested', 'writer', 'out.txt'))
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
  const tool = createDelegateTool({ defineTool: (d) => d, subagents: {}, config: cfg(), leases: leases() })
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
  assert.match(tool.parameters.writeScope.description, /相对 cwd.*目录/)
  for (const key of ['provider', 'model', 'reasoning_effort', 'agent_preset']) {
    assert.equal('required' in tool.parameters[key], false)
  }
  assert.match(mainAgentRule(['delegate']), /情形路由表.*provider\/model 成对.*reasoning_effort/)
})

test('execute rejects a missing prompt or description before touching the route', async () => {
  const tool = createDelegateTool({ defineTool: (d) => d, subagents: {}, config: cfg(), leases: leases() })
  await assert.rejects(
    () => tool.execute({ description: 'x', writeScope: SCOPE }, { agent: {} }),
    /delegate 需要非空 prompt/,
  )
  await assert.rejects(
    () => tool.execute({ prompt: 'x', writeScope: SCOPE }, { agent: {} }),
    /delegate 需要非空 description/,
  )
})

test('execute refuses a missing writeScope with write-scope-missing and starts nothing', async () => {
  let started = false
  const subagents = { resolveMaxDepth: () => 1, startActivation: async () => { started = true } }
  const tool = createDelegateTool({
    defineTool: (d) => d,
    subagents,
    config: cfg(),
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
    config: cfg(),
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

test('execute resolves the default route per call, so a changed route applies to the next delegation', async () => {
  const seen = []
  let route = { provider: 'nexus-deepseek', model: 'deepseek-v4.1-flash' }
  const subagents = {
    resolveMaxDepth: () => 2,
    startActivation: async (spec) => {
      seen.push(spec.agentOptions)
      return { childId: 'child-' + seen.length }
    },
  }
  const tool = createDelegateTool({
    defineTool: (d) => d, subagents, config: cfg(), leases: leases(),
    resolveDefaultRoute: () => ({ ...route }),
  })
  // The merged A2 dispatch policy requires a workspace root; the mock workspace is
  // C:/repo, matching SCOPE.
  const exec = { agent: { id: 'main' }, signal: new AbortController().signal, cwd: 'C:/repo' }
  const first = await tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, exec)
  route = { provider: 'nexus-claude', model: 'claude-opus-5.5' }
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
  const tool = createDelegateTool({ defineTool: (d) => d, subagents, config: cfg(), leases: leases() })
  await assert.rejects(
    () => tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, { signal: new AbortController().signal }),
    /delegate 需要调用代理（exec\.agent 未定义）/,
  )
  assert.equal(started, false)
})

test('an aborted signal stops execute before a worker is started', async () => {
  let started = false
  const subagents = { resolveMaxDepth: () => 1, startActivation: async () => { started = true } }
  const tool = createDelegateTool({ defineTool: (d) => d, subagents, config: cfg(), leases: leases() })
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
    config: cfg(),
    leases: leases(),
    onStarted(parent, child, args) {
      seen.push({ parent, child, args })
    },
  })
  const exec = { agent: { id: 'main' }, signal: new AbortController().signal, cwd: 'C:/repo' }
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
  const config = { ...cfg(), childReusePolicy: 'strict' }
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
      defineTool: (d) => d, config: cfg('high'),
      resolveSessionConfig: () => ({
        delegateInheritContextEnabled: true,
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
  await store.close()
})

test('a broken onStarted cannot affect dispatch or its result', async () => {
  const subagents = { resolveMaxDepth: () => 1, startActivation: async () => ({ childId: 'child-1' }) }
  const exec = { agent: { id: 'main' }, signal: new AbortController().signal, cwd: 'C:/repo' }
  const claim = { description: 'a', prompt: 'x', writeScope: SCOPE }

  const throwing = createDelegateTool({
    defineTool: (d) => d,
    subagents,
    config: cfg(),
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
    config: cfg(),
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

// The merged A2 dispatch policy requires a workspace root; the mock workspace is
// C:/repo, matching SCOPE.
const exec = () => ({ agent: { id: 'main' }, signal: new AbortController().signal, cwd: 'C:/repo' })

/** A delegate tool whose subagent service records the route every worker starts on. */
function recordingTool(config, options = {}) {
  const seen = []
  const subagents = {
    resolveMaxDepth: () => 1,
    startActivation: async (spec) => {
      seen.push(spec.agentOptions)
      return { childId: 'child-' + seen.length }
    },
  }
  return { seen, tool: createDelegateTool({ defineTool: (d) => d, subagents, config, leases: leases(), ...options }) }
}

test('without an override the resolved default route is used unchanged, including the configured effort', async () => {
  const { seen, tool } = recordingTool(cfg('high'), {
    resolveDefaultRoute: () => ({ provider: 'nexus-deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }),
  })
  await tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, exec())
  assert.deepEqual(seen, [
    { provider: 'nexus-deepseek', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
  ])
})

test('an explicit provider and model replace the default route for that worker', async () => {
  // The default resolver must not be consulted when the call names its own route.
  const { seen, tool } = recordingTool(cfg(), {
    resolveDefaultRoute: () => { throw new Error('the override must skip the default resolver') },
  })
  await tool.execute(
    { description: 'a', prompt: 'x', writeScope: SCOPE, provider: 'nexus-claude', model: 'claude-opus-5.5' },
    exec(),
  )
  assert.deepEqual(seen, [{ provider: 'nexus-claude', model: 'claude-opus-5.5' }])
})

test('provider and model must be given together, and nothing starts', async () => {
  const { seen, tool } = recordingTool(cfg())
  for (const args of [
    { provider: 'nexus-claude' },
    { model: 'claude-opus-5.5' },
    { provider: 'nexus-claude', model: '  ' },
    { reasoning_effort: 'high' },
  ]) {
    await assert.rejects(
      () => tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE, ...args }, exec()),
      /必须同时提供 "provider" 和 "model"/,
    )
    assert.equal(seen.length, 0, JSON.stringify(args))
  }
})

test('a non-string override field is refused instead of coerced', async () => {
  const { seen, tool } = recordingTool(cfg())
  await assert.rejects(
    () => tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE, provider: 7, model: 'm' }, exec()),
    /delegate："provider" 提供时必须为字符串/,
  )
  assert.equal(seen.length, 0)
})

test('reasoning_effort passes through with the override and is trimmed', async () => {
  const { seen, tool } = recordingTool(cfg())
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
    config: cfg(),
    leases: leases(),
    allowedTools: allowed,
  })
  const rule = mainAgentRule(allowed)
  assert.doesNotMatch(tool.description, /主代理|写租约|路由/)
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
  assert.match(rule, /主代理仅规划/)
  assert.match(rule, /执行工作默认交给子代理/)
  assert.match(rule, /勿试探隐藏工具/)
  assert.match(rule, /相关任务可用 send_message.*无关任务直接新建/)
  assert.match(mainAgentRule(allowed, { childReusePolicy: 'strict' }), /优先 send_message.*allowNewReason/)
  assert.match(mainAgentRule(allowed, { childReusePolicy: 'independent' }), /独立模式下新建/)
  assert.match(mainAgentRule(allowed, { mainAgentCollaborationEnabled: true }), /主代理协同执行/)
  assert.match(rule, /写任务每轮重取租约，冲突或锁树时停止，结束后释放租约/)
  assert.match(rule, /已授权任务在新会话或压缩后直接继续/)
  assert.match(rule, /独立任务同轮派发.*派发或交接前在同一步正文向用户简述阶段结论与安排.*delegate 或续跑全部成功交接后立即结束本回合.*等待完成通知.*勿轮询/)
  assert.ok(rule.indexOf('相关任务可用') < rule.indexOf('独立任务同轮派发'))
  // The retry contract.
  assert.match(rule, /子代理无收尾中断时自动重试，期间勿重派/)
  assert.match(rule, /停止重试时按通知询问用户/)
  // The route override contract and removed clauses.
  assert.match(rule, /情形路由表.*各 stage 选模.*本次用户指令优先/)
  assert.match(rule, /provider\/model 成对.*自动回退用配置列表/)
  assert.equal(rule.includes('run_code'), false)
  assert.equal(rule.includes('可直接调用 compress'), false)
  assert.match(tool.parameters.prompt.description, /目标.*允许修改的文件.*验收命令.*兜底方案/)
  assert.match(rule, /只读任务须显式传 readOnly: true/)
  assert.doesNotMatch(rule, /readOnlyEnabled/)
  assert.doesNotMatch(rule, /isolation: "shared"/)
  assert.match(tool.description, /立即返回子代理 ID.*agentName.*均可填 send_message\.agent/)
  assert.match(rule, /勿轮询或要求子代理发消息汇报/)
  assert.match(rule, /Worktree.*不自动合回.*评审后显式合回或丢弃/)
  assert.match(tool.guidance.text, /独立任务用 delegate；异构任务可同轮多次调用，并行派发/)
})

test('only the root policy follows status and worktree availability', () => {
  const both = mainAgentRule(['delegate', 'delegate_status', 'worktree_manage'])
  assert.match(both, /改闲置子代理权限先用 delegate_status\(edit\) 更新/)
  assert.match(both, /须用 worktree_manage 评审后显式合回或丢弃/)
  const single = mainAgentRule(['delegate'])
  assert.doesNotMatch(single, /delegate_status|worktree_manage/)
  assert.match(single, /复用时沿用当前写作用域和只读声明/)
  assert.match(single, /须评审后显式合回或丢弃/)
})

test('a delegated child no longer sees this tool, so there is no worker variant', () => {
  // `lib/index.js` restricts the pair away from a child; the description is written for
  // the planner only and has no role-neutral twin.
  const tool = createDelegateTool({
    defineTool: (definition) => definition,
    subagents: {},
    config: cfg(),
    leases: leases(),
    allowedTools: ['delegate', 'orchestrate'],
  })
  assert.doesNotMatch(tool.description, /主代理仅规划/)
  assert.equal('workerText' in tool, false)
  assert.match(mainAgentRule(['delegate']), /provider\/model 成对/)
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
    config: { ...cfg(), enabled: { get: () => enabled } },
    leases: leaseTable,
    allowedTools: ['delegate', 'orchestrate'],
  })

  assert.equal(tool.description.includes('主代理仅规划'), false)
  assert.match(tool.description, /^子代理看不到本会话/)

  await assert.rejects(
    () => tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, exec()),
    (error) => error instanceof Error && error.message === disabledToolMessage('delegate'),
  )
  assert.equal(started, false)
  assert.equal(leaseTable.size, 0)

  enabled = true
  assert.doesNotMatch(tool.description, /主代理仅规划/)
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
  assert.throws(() => readAgentPresetOverride({ agent_preset: 123 }, DELEGATE_TOOL), /"agent_preset" 提供时必须为字符串/)
  assert.throws(() => readAgentPresetOverride({ agent_preset: null }, DELEGATE_TOOL), /"agent_preset" 提供时必须为字符串/)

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
    config: { ...cfg(), workerAgentPreset: { get: () => globalPreset } },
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
    /"agent_preset" 提供时必须为字符串/,
  )
  assert.equal(leaseTable.size, beforeLeases)
  assert.equal(specs.length, 6)
})

test('O1: delegate defines the static tool guidance contract', () => {
  const tool = createDelegateTool({ defineTool: (d) => d, subagents: {}, config: cfg(), leases: leases() })
  const guidance = tool.guidance
  const expected = toolGuidanceFor(DELEGATE_TOOL)
  assert.strictEqual(tool.guidance, guidance)
  assert.equal(guidance.text, expected.text)
  assert.equal(guidance.retirement, expected.retirement)
  assert.equal(guidance.section, TOOL_GUIDANCE_SECTION_PREFIX + DELEGATE_TOOL)
  assert.equal(guidance.section, 'tool:delegate')
  assert.equal(guidance.order, 'TOOL_SUBAGENT')
  assert.equal(typeof guidance.text, 'string')
  assert.ok(guidance.text.trim().length > 0)
  assert.equal(typeof guidance.retirement, 'string')
  assert.ok(guidance.retirement.trim().length > 0)
  assert.ok(Object.isFrozen(guidance))
})

test('O6: delegate declarations ignore live capacity and unrelated root policy', () => {
  const allowed = ['delegate', 'orchestrate', 'delegate_status', 'todo_write']
  const tool = createDelegateTool({
    defineTool: (d) => d, subagents: {}, config: cfg(), leases: leases(), allowedTools: allowed,
  })
  const capacity = { running: 2, limit: 5, available: 3 }
  assert.equal(tool.describeFor(allowed, { capacity }), tool.description)
  assert.equal(tool.describeFor(allowed).includes('子代理并发'), false)
  const combined = tool.describeFor(allowed, {
    capacity, childReusePolicy: 'strict', mainAgentCollaborationEnabled: true, enabled: true,
  })
  assert.equal(combined, tool.description)
  assert.doesNotMatch(combined, /主代理|子代理并发|allowNewReason/)
})

test('3A: an empty route follows the parent model with a paired-null profile, null activeRoute and default source', async () => {
  const specs = []
  const started = []
  let preflightCalls = 0
  let llmReads = 0
  const leaseTable = leases()
  const tool = createDelegateTool({
    defineTool: (d) => d,
    subagents: {
      resolveMaxDepth: () => 2,
      startActivation: async (spec) => {
        specs.push(spec)
        return { childId: 'follow-child' }
      },
    },
    config: cfg(),
    leases: leaseTable,
    isWorktreeEnabled: () => false,
    llm: () => {
      llmReads += 1
      return { async resolveCallConfig() { preflightCalls += 1; return {} } }
    },
    onStarted(_parent, _child, startedArgs) { started.push(startedArgs) },
  })
  const cwd = path.resolve('repo')
  const result = await tool.execute(
    { description: 'follow', prompt: 'x', writeScope: [path.join(cwd, 'src', 'a.js')] },
    { agent: { id: 'main', cwd }, signal: new AbortController().signal },
  )
  assert.equal(specs.length, 1)
  assert.equal('agentOptions' in specs[0], false)
  assert.equal(llmReads, 0, 'the llm getter is not consulted without a route')
  assert.equal(preflightCalls, 0, 'no route means nothing to pre-flight')
  assert.equal(started.length, 1)
  assert.equal(started[0].activeRoute, null)
  assert.deepEqual(started[0].routeSource, { kind: 'default' })
  assert.deepEqual(started[0].dispatchProfile, {
    provider: null,
    model: null,
    reasoningEffort: null,
    agentPreset: null,
    contextMode: 'spawn',
    sourceCwd: normalizeSourceCwd(cwd),
    isolation: 'shared',
    teamTaskId: null,
  })
  assert.equal(result.subagentId, 'follow-child')
  assert.equal(leaseTable.size, 1)
})

function routeSourceTool({ config = cfg(), effective, ...options } = {}) {
  const started = []
  const specs = []
  const tool = createDelegateTool({
    defineTool: (d) => d,
    subagents: {
      resolveMaxDepth: () => 1,
      startActivation: async (spec) => {
        specs.push(spec)
        return { childId: 'child-' + specs.length }
      },
    },
    config,
    leases: leases(),
    isWorktreeEnabled: () => false,
    ...(effective === undefined ? {} : { resolveSessionConfig: () => effective }),
    ...options,
    onStarted(_parent, _child, startedArgs) { started.push(startedArgs) },
  })
  return { tool, started, specs }
}

test('3A: routeSource reports scenario only for an enabled entry matching provider, model and normalized effort', async () => {
  const entries = [
    { scenario: '审查', provider: 'review-provider', model: 'review-model', reasoningEffort: ' high ', enabled: true },
    { scenario: '已停用', provider: 'disabled-provider', model: 'disabled-model', reasoningEffort: 'high', enabled: false },
    { scenario: '旧式关闭强度', provider: 'legacy-provider', model: 'legacy-model', reasoningEffort: 'off' },
    { scenario: '高强度', provider: 'effort-provider', model: 'effort-model', reasoningEffort: 'high' },
  ]
  {
    // An entry's own enabled:true wins over the global switch being off.
    const { tool, started, specs } = routeSourceTool({
      effective: { scenarioRoutingEntries: entries, scenarioRoutingEnabled: false },
    })
    await tool.execute({
      description: 'a', prompt: 'x', writeScope: SCOPE,
      provider: 'review-provider', model: 'review-model', reasoning_effort: 'high',
    }, exec())
    const expectedRoute = { provider: 'review-provider', model: 'review-model', reasoningEffort: 'high' }
    assert.deepEqual(started[0].routeSource, { kind: 'scenario', scenarioKey: '审查' })
    assert.deepEqual(started[0].activeRoute, expectedRoute)
    assert.deepEqual(specs[0].agentOptions, expectedRoute)
  }
  {
    // An entry's own enabled:false wins over the global switch being on.
    const { tool, started } = routeSourceTool({
      effective: { scenarioRoutingEntries: entries, scenarioRoutingEnabled: true },
    })
    await tool.execute({
      description: 'a', prompt: 'x', writeScope: SCOPE,
      provider: 'disabled-provider', model: 'disabled-model', reasoning_effort: 'high',
    }, exec())
    assert.deepEqual(started[0].routeSource, { kind: 'ad-hoc' })
    assert.deepEqual(started[0].activeRoute, {
      provider: 'disabled-provider', model: 'disabled-model', reasoningEffort: 'high',
    })
  }
  {
    // Legacy 'off' on the entry and an omitted override effort are the same unset value.
    const { tool, started, specs } = routeSourceTool({
      effective: { scenarioRoutingEntries: entries, scenarioRoutingEnabled: true },
    })
    await tool.execute({
      description: 'a', prompt: 'x', writeScope: SCOPE, provider: 'legacy-provider', model: 'legacy-model',
    }, exec())
    assert.deepEqual(started[0].routeSource, { kind: 'scenario', scenarioKey: '旧式关闭强度' })
    assert.deepEqual(started[0].activeRoute, { provider: 'legacy-provider', model: 'legacy-model' })
    assert.deepEqual(specs[0].agentOptions, { provider: 'legacy-provider', model: 'legacy-model' })
  }
  {
    // Entry effort 'high' does not match an omitted (or legacy 'off') override effort.
    const { tool, started } = routeSourceTool({
      effective: { scenarioRoutingEntries: entries, scenarioRoutingEnabled: true },
    })
    await tool.execute({
      description: 'a', prompt: 'x', writeScope: SCOPE,
      provider: 'effort-provider', model: 'effort-model', reasoning_effort: 'off',
    }, exec())
    assert.deepEqual(started[0].routeSource, { kind: 'ad-hoc' })
    assert.deepEqual(started[0].activeRoute, { provider: 'effort-provider', model: 'effort-model' })
  }
})

test('3A: routeSource reads config scenario entries without a session table, and a session table wins', async () => {
  {
    const config = {
      ...cfg(),
      scenarioRoutingEnabled: true,
      scenarioRoutingEntries: [{ scenario: '配置情景', provider: 'cfg-provider', model: 'cfg-model' }],
    }
    const { tool, started, specs } = routeSourceTool({ config })
    await tool.execute({
      description: 'a', prompt: 'x', writeScope: SCOPE, provider: 'cfg-provider', model: 'cfg-model',
    }, exec())
    assert.deepEqual(started[0].routeSource, { kind: 'scenario', scenarioKey: '配置情景' })
    assert.deepEqual(specs[0].agentOptions, { provider: 'cfg-provider', model: 'cfg-model' })
  }
  {
    const config = {
      ...cfg(),
      scenarioRoutingEnabled: false,
      scenarioRoutingEntries: [{ scenario: '配置情景', provider: 'cfg-provider', model: 'cfg-model' }],
    }
    const { tool, started } = routeSourceTool({ config })
    await tool.execute({
      description: 'a', prompt: 'x', writeScope: SCOPE, provider: 'cfg-provider', model: 'cfg-model',
    }, exec())
    assert.deepEqual(started[0].routeSource, { kind: 'ad-hoc' })
  }
  {
    const config = {
      ...cfg(),
      scenarioRoutingEnabled: true,
      scenarioRoutingEntries: [{ scenario: '旧配置情景', provider: 'both-provider', model: 'both-model' }],
    }
    const effective = {
      scenarioRoutingEnabled: true,
      scenarioRoutingEntries: [
        { scenario: '会话情景', provider: 'both-provider', model: 'both-model', enabled: true },
      ],
    }
    const { tool, started } = routeSourceTool({ config, effective })
    await tool.execute({
      description: 'a', prompt: 'x', writeScope: SCOPE, provider: 'both-provider', model: 'both-model',
    }, exec())
    assert.deepEqual(started[0].routeSource, { kind: 'scenario', scenarioKey: '会话情景' })
  }
})

test('3A: routeSource is default without an override and ad-hoc when no enabled entry matches', async () => {
  {
    const { tool, started, specs } = routeSourceTool({
      config: cfg('high'),
      resolveDefaultRoute: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }),
    })
    await tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, exec())
    assert.deepEqual(started[0].routeSource, { kind: 'default' })
    assert.deepEqual(started[0].activeRoute, { provider: 'p', model: 'm', reasoningEffort: 'high' })
    assert.deepEqual(specs[0].agentOptions, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  }
  {
    const effective = {
      scenarioRoutingEnabled: true,
      scenarioRoutingEntries: [
        { scenario: '审查', provider: 'p', model: 'm', reasoningEffort: 'high', enabled: true },
      ],
    }
    const { tool, started, specs } = routeSourceTool({ effective })
    await tool.execute({
      description: 'a', prompt: 'x', writeScope: SCOPE, provider: 'other', model: 'other-model',
    }, exec())
    assert.deepEqual(started[0].routeSource, { kind: 'ad-hoc' })
    assert.deepEqual(started[0].activeRoute, { provider: 'other', model: 'other-model' })
    assert.deepEqual(specs[0].agentOptions, { provider: 'other', model: 'other-model' })
  }
  {
    // Same provider/model, different effort: not an exact match for the entry.
    const effective = {
      scenarioRoutingEnabled: true,
      scenarioRoutingEntries: [
        { scenario: '审查', provider: 'p', model: 'm', reasoningEffort: 'high', enabled: true },
      ],
    }
    const { tool, started } = routeSourceTool({ effective })
    await tool.execute({
      description: 'a', prompt: 'x', writeScope: SCOPE, provider: 'p', model: 'm',
    }, exec())
    assert.deepEqual(started[0].routeSource, { kind: 'ad-hoc' })
    assert.deepEqual(started[0].activeRoute, { provider: 'p', model: 'm' })
  }
})

test('3A: delegate uses resolveDefaultRoute after override and session workerRoute and passes parent and effective', async () => {
  const official = { provider: 'official-provider', model: 'official-model', reasoningEffort: 'medium' }
  const sessionRoute = { provider: 'session-provider', model: 'session-model' }
  const captured = []
  const make = (effective) => {
    const specs = []
    const tool = createDelegateTool({
      defineTool: (d) => d,
      subagents: {
        resolveMaxDepth: () => 1,
        startActivation: async (spec) => {
          specs.push(spec)
          return { childId: 'child-' + specs.length }
        },
      },
      config: cfg(),
      leases: leases(),
      isWorktreeEnabled: () => false,
      resolveDefaultRoute(parent, effectiveArg) {
        captured.push({ parent, effective: effectiveArg })
        return official
      },
      ...(effective === undefined ? {} : { resolveSessionConfig: () => effective }),
    })
    return { tool, specs }
  }
  const parent = { id: 'main', cwd: path.resolve('repo') }
  const writeScope = [path.join(parent.cwd, 'src', 'a.js')]
  const signal = new AbortController().signal
  {
    const effective = { enabled: true }
    const { tool, specs } = make(effective)
    await tool.execute({ description: 'a', prompt: 'x', writeScope }, { agent: parent, signal })
    assert.equal(captured.length, 1)
    assert.equal(captured[0].parent, parent)
    assert.equal(captured[0].effective, effective)
    assert.deepEqual(specs[0].agentOptions, official)
  }
  {
    captured.length = 0
    const { tool, specs } = make({ workerRoute: sessionRoute })
    await tool.execute({ description: 'a', prompt: 'x', writeScope }, { agent: parent, signal })
    assert.equal(captured.length, 0)
    assert.deepEqual(specs[0].agentOptions, sessionRoute)
  }
  {
    captured.length = 0
    const { tool, specs } = make({ workerRoute: sessionRoute })
    await tool.execute({
      description: 'a', prompt: 'x', writeScope,
      provider: 'override-provider', model: 'override-model',
    }, { agent: parent, signal })
    assert.equal(captured.length, 0)
    assert.deepEqual(specs[0].agentOptions, { provider: 'override-provider', model: 'override-model' })
  }
})

test('3A: delegate follows the parent when resolveDefaultRoute returns undefined instead of reading legacy config', async () => {
  const specs = []
  const started = []
  const tool = createDelegateTool({
    defineTool: (d) => d,
    subagents: {
      resolveMaxDepth: () => 1,
      startActivation: async (spec) => {
        specs.push(spec)
        return { childId: 'official-unset' }
      },
    },
    config: legacyCfg('legacy-provider', 'legacy-model'),
    leases: leases(),
    isWorktreeEnabled: () => false,
    resolveDefaultRoute: () => undefined,
    onStarted(_parent, _child, startedArgs) { started.push(startedArgs) },
  })
  const result = await tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, exec())
  assert.equal(specs.length, 1)
  assert.equal('agentOptions' in specs[0], false)
  assert.equal(started[0].activeRoute, null)
  assert.deepEqual(started[0].routeSource, { kind: 'default' })
  assert.equal(started[0].dispatchProfile.provider, null)
  assert.equal(started[0].dispatchProfile.model, null)
  assert.equal(started[0].dispatchProfile.reasoningEffort, null)
  assert.equal(result.subagentId, 'official-unset')
})

test('3A: without resolveDefaultRoute residual legacy route fields are ignored and the child follows the parent', async () => {
  for (const config of [legacyCfg('provider-only', ''), legacyCfg('', 'model-only'), legacyCfg('legacy-provider', 'legacy-model', 'high')]) {
    const specs = []
    const started = []
    const tool = createDelegateTool({
      defineTool: (d) => d,
      subagents: {
        resolveMaxDepth: () => 1,
        startActivation: async (spec) => {
          specs.push(spec)
          return { childId: 'follow-parent' }
        },
      },
      config,
      leases: leases(),
      isWorktreeEnabled: () => false,
      onStarted(_parent, _child, startedArgs) { started.push(startedArgs) },
    })
    const result = await tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, exec())
    assert.equal(result.subagentId, 'follow-parent')
    assert.equal(specs.length, 1)
    assert.equal('agentOptions' in specs[0], false)
    assert.equal(started[0].activeRoute, null)
    assert.equal(started[0].dispatchProfile.provider, null)
    assert.equal(started[0].dispatchProfile.model, null)
  }
})

test('O2: delegate refuses an invalid route from llm.resolveCallConfig before any Worktree, lease or startActivation', async () => {
  const route = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  for (const isolation of ['worktree', 'shared']) {
    for (const form of ['service', 'getter']) {
      const label = isolation + '/' + form
      const attempted = []
      const seen = []
      const leaseTable = leases()
      const acquire = leaseTable.acquire
      leaseTable.acquire = (...args) => {
        attempted.push('lease')
        return acquire.apply(leaseTable, args)
      }
      const service = {
        async resolveCallConfig(givenRoute, signal) {
          seen.push({ route: givenRoute, signal })
          throw Object.assign(new Error('model is not served'), { code: 'MODEL_UNAVAILABLE' })
        },
      }
      let started = 0
      let notified = 0
      const tool = createDelegateTool({
        defineTool: (d) => d,
        subagents: {
          resolveMaxDepth: () => 1,
          startActivation: async () => {
            started += 1
            return { childId: 'never' }
        },
      },
      config: cfg('high'),
      resolveDefaultRoute: () => route,
      leases: leaseTable,
      worktrees: { create: () => { attempted.push('worktree'); return { ok: false, code: 'not-git-repo' } } },
      llm: form === 'getter' ? () => service : service,
        onStarted: () => { notified += 1 },
      })
      const call = exec()
      await assert.rejects(
        () => tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE, isolation }, call),
        (error) => {
          assert.ok(error instanceof WriteScopeError)
          assert.equal(error.code, 'MODEL_UNAVAILABLE')
          assert.equal(error.message, 'delegate 路由校验失败（p/m）：model is not served')
          assert.deepEqual(error.details, { tool: DELEGATE_TOOL, route })
          return true
        },
        label,
      )
      assert.deepEqual(attempted, [], label)
      assert.equal(started, 0, label)
      assert.equal(notified, 0, label)
      assert.equal(leaseTable.size, 0, label)
      assert.equal(seen.length, 1, label)
      assert.deepEqual(seen[0].route, route)
      assert.equal(seen[0].signal, call.signal)
    }
  }
})

test('O2: the delegate route pre-flight validates a per-call override instead of the configured route', async () => {
  const seen = []
  let leaseAttempts = 0
  const leaseTable = leases()
  const acquire = leaseTable.acquire
  leaseTable.acquire = (...args) => {
    leaseAttempts += 1
    return acquire.apply(leaseTable, args)
  }
  const tool = createDelegateTool({
    defineTool: (d) => d,
    subagents: {
      resolveMaxDepth: () => 1,
      startActivation: async () => {
        throw new Error('must not start')
      },
    },
    config: cfg(),
    leases: leaseTable,
    llm: {
      async resolveCallConfig(route) {
        seen.push(route)
        throw Object.assign(new Error('overridden route rejected'), { code: 'MODEL_UNAVAILABLE' })
      },
    },
  })
  await assert.rejects(
    () => tool.execute({
      description: 'a', prompt: 'x', writeScope: SCOPE,
      provider: 'override-provider', model: 'override-model',
    }, exec()),
    (error) => error?.code === 'MODEL_UNAVAILABLE' &&
      error.message === 'delegate 路由校验失败（override-provider/override-model）：overridden route rejected' &&
      error.details?.tool === DELEGATE_TOOL,
  )
  assert.deepEqual(seen, [{ provider: 'override-provider', model: 'override-model' }])
  assert.equal(leaseAttempts, 0)
})

test('O2: delegate refuses NO_ADAPTER from resolveCallConfig before any Worktree, lease or startActivation', async () => {
  const route = { provider: 'missing-provider', model: 'm' }
  for (const isolation of ['worktree', 'shared']) {
    const attempted = []
    const seen = []
    const leaseTable = leases()
    const acquire = leaseTable.acquire
    leaseTable.acquire = (...args) => {
      attempted.push('lease')
      return acquire.apply(leaseTable, args)
    }
    let started = 0
    let notified = 0
    const tool = createDelegateTool({
      defineTool: (d) => d,
      subagents: {
        resolveMaxDepth: () => 1,
        startActivation: async () => {
          started += 1
          return { childId: 'no-adapter-child' }
        },
      },
      config: cfg(),
      resolveDefaultRoute: () => ({ provider: 'missing-provider', model: 'm' }),
      leases: leaseTable,
      isWorktreeEnabled: () => true,
      worktrees: { create: () => { attempted.push('worktree'); return { ok: true, worktree: {} } } },
      llm: {
        async resolveCallConfig(givenRoute) {
          seen.push(givenRoute)
          throw Object.assign(new Error('no adapter registered yet'), { code: 'NO_ADAPTER' })
        },
      },
      onStarted: () => { notified += 1 },
    })
    await assert.rejects(
      () => tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE, isolation }, exec()),
      (error) => {
        assert.ok(error instanceof WriteScopeError)
        assert.equal(error.code, 'NO_ADAPTER')
        assert.equal(error.message, 'delegate 路由校验失败（missing-provider/m）：no adapter registered yet')
        assert.deepEqual(error.details, { tool: DELEGATE_TOOL, route })
        return true
      },
      isolation,
    )
    assert.deepEqual(seen, [route], isolation)
    assert.deepEqual(attempted, [], isolation)
    assert.equal(started, 0, isolation)
    assert.equal(notified, 0, isolation)
    assert.equal(leaseTable.size, 0, isolation)
  }
})

test('O2: delegate skips the route pre-flight when llm or its resolveCallConfig resolver is absent', async () => {
  for (const llm of [undefined, null, {}, { resolveCallConfig: 'not-a-function' }]) {
    const specs = []
    const started = []
    const leaseTable = leases()
    const tool = createDelegateTool({
      defineTool: (d) => d,
      subagents: {
        resolveMaxDepth: () => 1,
        startActivation: async (spec) => {
          specs.push(spec)
          return { childId: 'no-llm-child' }
        },
      },
      config: cfg(),
      resolveDefaultRoute: () => ({ provider: 'p', model: 'm' }),
      leases: leaseTable,
      isWorktreeEnabled: () => false,
      llm,
      onStarted(_parent, _child, startedArgs) { started.push(startedArgs) },
    })
    const result = await tool.execute({ description: 'a', prompt: 'x', writeScope: SCOPE }, exec())
    assert.equal(specs.length, 1)
    assert.deepEqual(specs[0].agentOptions, { provider: 'p', model: 'm' })
    assert.equal(result.subagentId, 'no-llm-child')
    assert.equal(leaseTable.size, 1)
    assert.deepEqual(started[0].activeRoute, { provider: 'p', model: 'm' })
    assert.deepEqual(started[0].routeSource, { kind: 'default' })
  }
})

test('delegate output.render ends every successful activation receipt with the handoff recency reminder', async () => {
  const { tool } = recordingTool(cfg())
  const args = { description: 'a', prompt: 'x', writeScope: SCOPE }
  const value = await tool.execute(args, exec())
  const rendered = tool.output.render(args, value)
  assert.equal(rendered.length, 1)
  assert.equal(rendered[0].type, 'text')
  assert.equal(rendered[0].text, `已启动子代理 child-1\n${HANDOFF_RECENCY_REMINDER}`)
  assert.equal(rendered[0].text.endsWith(`\n${HANDOFF_RECENCY_REMINDER}`), true)
  assert.equal(rendered[0].text.split(HANDOFF_RECENCY_REMINDER).length - 1, 1)
  // The renderer stays pure: the same value always yields the same single reminder.
  assert.deepEqual(tool.output.render(args, value), rendered)

  const withWorktree = tool.output.render(args, {
    ...value,
    worktree: { id: 'wt-1', branch: 'dsh-wt/child', path: '/tmp/wt', execCwd: '/tmp/wt/sub' },
  })
  assert.equal(withWorktree[0].text.endsWith(`\n${HANDOFF_RECENCY_REMINDER}`), true)
  assert.match(withWorktree[0].text, /完成后请用 worktree_manage 评审。\n提示：/)

  const withFallback = tool.output.render(args, {
    ...value,
    details: { isolationFallback: { message: 'fallback reason' } },
  })
  assert.equal(withFallback[0].text.endsWith(`\n${HANDOFF_RECENCY_REMINDER}`), true)
  assert.match(withFallback[0].text, /已降级为共享工作区：fallback reason\n提示：/)
})

test('delegate output.render switches reminders from global config, session override and locale', async () => {
  let globalCollab = false
  let sessionConfig
  let locale = 'zh'
  const subagents = { resolveMaxDepth: () => 1, startActivation: async () => ({ childId: 'collab-child' }) }
  const tool = createDelegateTool({
    defineTool: (d) => d,
    subagents,
    config: { ...cfg(), mainAgentCollaborationEnabled: { get: () => globalCollab } },
    resolveSessionConfig: () => sessionConfig,
    getLocale: () => locale,
    leases: leases(),
  })
  const args = { description: 'a', prompt: 'x', readOnly: true, isolation: 'shared' }
  const rendered = async () => {
    const value = await tool.execute(args, exec())
    return tool.output.render(args, value)[0].text
  }

  // Global off, zh: the original silent-turn reminder.
  let text = await rendered()
  assert.equal(text.endsWith(`\n${HANDOFF_RECENCY_REMINDER}`), true)
  assert.equal(text.includes('协同模式已开启'), false)

  // Global on, zh: collaboration reminder without the silent-turn phrase.
  globalCollab = true
  text = await rendered()
  assert.equal(text.endsWith(`\n${HANDOFF_RECENCY_REMINDER_COLLAB}`), true)
  assert.match(text, /提示：协同模式已开启，派发后可继续并行处理未委派的独立工作/)
  assert.equal(text.includes('直接结束本回合静默等待'), false)

  // Global on, en: English collaboration reminder.
  locale = 'en'
  text = await rendered()
  assert.equal(text.endsWith(`\n${HANDOFF_RECENCY_REMINDER_COLLAB_EN}`), true)
  assert.equal(text.includes('continue undelegated independent work in parallel'), true)
  assert.equal(text.includes('end this turn silently'), false)

  // Session override off beats the global switch.
  sessionConfig = { mainAgentCollaborationEnabled: false }
  text = await rendered()
  assert.equal(text.endsWith(`\n${handoffRecencyReminder('en')}`), true)
  assert.equal(text.includes('end this turn silently'), true)
  assert.equal(text.includes('Collaboration mode is enabled'), false)

  // Session override on enables collaboration while the global switch is off.
  globalCollab = false
  sessionConfig = { mainAgentCollaborationEnabled: true }
  for (const [tag, expected, forbidden] of [
    ['zh', HANDOFF_RECENCY_REMINDER_COLLAB, '直接结束本回合静默等待'],
    ['en', HANDOFF_RECENCY_REMINDER_COLLAB_EN, 'end this turn silently'],
  ]) {
    locale = tag
    text = await rendered()
    assert.equal(text.endsWith(`\n${expected}`), true, tag)
    assert.equal(text.includes(forbidden), false, tag)
  }
})

// ---- M13-60 A2 专项：delegate 派发链宿主沙箱诊断（只增强可信结构化宿主错误，其他错误原样透传） ----

test('M13-60 A2 delegate 派发链：结构化 rc.4 FS_SANDBOX_DENIED 补充具体路径、宿主层与操作指引，保留原码/cause 并释放租约', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delegate-diagnostic-')))
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const target = path.join(base, 'out file.txt')
  const cause = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
  const host = Object.assign(new Error('cannot write "' + target + '": file access denied under workspace-write mode'), { name: 'FsError', code: 'FS_SANDBOX_DENIED', cause })
  let attempts = 0
  const leaseTable = leases()
  const tool = createDelegateTool({
    defineTool: (definition) => definition,
    subagents: { resolveMaxDepth: () => 1, async startActivation() { attempts += 1; throw host } },
    config: cfg(), leases: leaseTable, getWorkspaceRoot: () => base, isWorktreeEnabled: () => false,
  })
  const exec = { agent: { id: 'diag-main', session: { header: { cwd: base } } }, signal: new AbortController().signal }
  await assert.rejects(
    () => tool.execute({ description: 'sandbox write', prompt: 'write', isolation: 'shared', writeScope: ['out file.txt'] }, exec),
    (error) => {
      assert.equal(error, host, 'the original structured error is annotated rather than replaced')
      assert.equal(error.name, 'FsError')
      assert.equal(error.code, 'FS_SANDBOX_DENIED')
      assert.equal(error.cause, cause, 'the original cause object is preserved')
      assert.ok(error.message.startsWith('cannot write "' + target + '": file access denied under workspace-write mode'), 'original host message stays first')
      for (const part of ['具体路径', '宿主层', '操作指引', 'dsh-fs-sandbox', 'workspace-write', target, '宿主沙箱权限与审批', 'writeScope']) {
        assert.ok(error.message.includes(part), 'diagnostic missing ' + part + ': ' + error.message)
      }
      return true
    },
  )
  assert.equal(attempts, 1)
  assert.equal(leaseTable.size, 0, 'the failed dispatch releases its reserved write lease')
  assert.equal(host.message.split('宿主层：').length - 1, 1)
})

test('M13-60 A2 delegate 派发链：宿主错误省略路径时回退到派发目标；read-only 模式保留原码并给出独立指引', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delegate-diagnostic-fallback-')))
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const target = path.join(base, 'fallback.txt')
  const make = (error) => {
    const leaseTable = leases()
    const tool = createDelegateTool({
      defineTool: (definition) => definition,
      subagents: { resolveMaxDepth: () => 1, async startActivation() { throw error } },
      config: cfg(), leases: leaseTable, getWorkspaceRoot: () => base, isWorktreeEnabled: () => false,
    })
    return { tool, leaseTable }
  }
  const exec = { agent: { id: 'diag-main', session: { header: { cwd: base } } }, signal: new AbortController().signal }
  const opaque = Object.assign(new Error('host sandbox refused the activation'), { code: 'FS_SANDBOX_DENIED' })
  const first = make(opaque)
  await assert.rejects(
    () => first.tool.execute({ description: 'fallback path', prompt: 'write', isolation: 'shared', writeScope: ['fallback.txt'] }, exec),
    (error) => {
      assert.equal(error, opaque)
      assert.equal(error.code, 'FS_SANDBOX_DENIED')
      // Normalized dispatch entries are portable forward-slash paths on every platform.
      assert.ok(error.message.includes('具体路径："' + target.replace(/\\/g, '/') + '"'), error.message)
      assert.ok(error.message.includes('宿主层：'))
      return true
    },
  )
  assert.equal(first.leaseTable.size, 0)
  const roTarget = path.join(base, 'readonly.txt')
  const roError = Object.assign(new Error('cannot write "' + roTarget + '": file access denied under read-only mode'), { name: 'FsError', code: 'FS_SANDBOX_DENIED', cause: new Error('ro inner') })
  const roCause = roError.cause
  const second = make(roError)
  await assert.rejects(
    () => second.tool.execute({ description: 'readonly', prompt: 'write', isolation: 'shared', writeScope: ['readonly.txt'] }, exec),
    (error) => {
      assert.equal(error, roError)
      assert.equal(error.code, 'FS_SANDBOX_DENIED')
      assert.equal(error.cause, roCause)
      assert.ok(error.message.includes(roTarget))
      assert.match(error.message, /read-only/)
      assert.match(error.message, /宿主沙箱权限与审批/)
      return true
    },
  )
  assert.equal(second.leaseTable.size, 0)
})

test('M13-60 A2 delegate 派发失败时，普通字符串、仅消息提及沙箱词、PTC CODE_RUN_FAILED 及其他宿主错误原样透传', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delegate-diagnostic-pass-')))
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const target = path.join(base, 'file.txt')
  const sentence = 'cannot write "' + target + '": file access denied under workspace-write mode'
  const inner = Object.assign(new Error(sentence), { code: 'FS_SANDBOX_DENIED' })
  const cases = [
    ['plain Error mentioning FS_SANDBOX_DENIED', new Error('FS_SANDBOX_DENIED: ' + sentence)],
    ['Error with only the rc.4 sentence', Object.assign(new Error(sentence), { name: 'Error' })],
    ['PTC CODE_RUN_FAILED with sandbox wording', Object.assign(new Error('run_code failed: FS_SANDBOX_DENIED ' + sentence), { code: 'CODE_RUN_FAILED' })],
    ['PTC CODE_RUN_FAILED wrapping a structured inner error as cause', Object.assign(new Error('PTC tool execution failed'), { code: 'CODE_RUN_FAILED', cause: inner })],
    ['plain object with CODE_RUN_FAILED', { code: 'CODE_RUN_FAILED', message: 'FS_SANDBOX_DENIED ' + sentence }],
    ['other structured host error', Object.assign(new Error('host busy'), { code: 'HOST_BUSY' })],
    ['bare string thrown', 'FS_SANDBOX_DENIED: ' + sentence],
  ]
  const exec = { agent: { id: 'diag-main', session: { header: { cwd: base } } }, signal: new AbortController().signal }
  for (const [label, thrown] of cases) {
    const leaseTable = leases()
    const tool = createDelegateTool({
      defineTool: (definition) => definition,
      subagents: { resolveMaxDepth: () => 1, async startActivation() { throw thrown } },
      config: cfg(), leases: leaseTable, getWorkspaceRoot: () => base, isWorktreeEnabled: () => false,
    })
    await assert.rejects(
      () => tool.execute({ description: 'passthrough', prompt: 'write', isolation: 'shared', writeScope: ['file.txt'] }, exec),
      (error) => {
        assert.equal(error, thrown, label + ': must pass through the exact thrown value')
        if (thrown instanceof Error) {
          assert.equal(error.message.includes('宿主层：'), false, label + ': no sandbox diagnostic may be appended')
          assert.equal(error.message.includes('操作指引：'), false, label + ': no guidance may be appended')
        }
        return true
      },
    )
    assert.equal(leaseTable.size, 0, label + ': failed dispatch still releases its lease')
  }
  assert.equal(inner.message, sentence, 'the inner PTC cause is not mutated either')
})

test('M13-60: both writeScope fields defer the full authorization boundary to the root rule', () => {
  const rule = mainAgentRule(['delegate', 'orchestrate'])
  for (const batch of [false, true]) {
    const { writeScope } = dispatchWriteParameters({ batch })
    assert.match(writeScope.description, /写任务必填.*相对 cwd.*目录/)
    assert.doesNotMatch(writeScope.description, /直接父目录|点名文件|OS ACL|问答/)
    assert.match(rule, /writeScope 协调租约.*DSH 管理权限与审批/)
  }
})
