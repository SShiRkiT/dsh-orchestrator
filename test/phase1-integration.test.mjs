import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PEER_CONSULT_SOURCE_KIND } from '../lib/read-index.js'
import { SESSION_TOOLS_DOMAIN, SESSION_TOOLS_NAMESPACE, SESSION_TOOLS_TABLE } from '../lib/session-tools.js'
import { encodeRecordKey } from '../lib/state-store.js'
import { NATIVE_TEAM_TOOLS } from '../lib/tool-surface.js'

// Exercise the real plugin assembly; only the host-framework imports and services are fake.
const stubs = {
  '@deepseek-ai/schemastery': `
    const chain = () => Object.fromEntries(['default', 'volatile', 'description', 'min', 'max', 'step']
      .map((key) => [key, chain]))
    export default { object: chain, boolean: chain, string: chain, number: chain, array: chain }
  `,
  '@deepseek-ai/dsh-tools': 'export const defineTool = (spec) => spec',
  '@deepseek-ai/dsh-llm': `
    let next = 0
    export const createUserMessage = (input) => ({ id: String(++next), role: 'user', ...input })
  `,
}
const stubHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(stubs, specifier)) {
      return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
const { apply, DEFAULT_ALLOWED_TOOLS, SUPERVISE_SOURCE_KIND } = await import('../lib/index.js')
test.after(() => stubHook.deregister())

const finished = { stopReason: 'completed', output: [{ type: 'text', text: '完成' }] }
const put = (cwd, name, text = name) => writeFileSync(path.join(cwd, name), text)
const drain = () => new Promise((resolve) => setImmediate(resolve))
const hasConflict = (owner) => (error) => error?.code === 'write-scope-conflict' &&
  error.details.some((row) => row.owner === owner)

function harness(t, { onStart, onPrompt, team = NATIVE_TEAM_TOOLS, host = {}, config: overrides = {} } = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'dsh-phase1-'))
  const names = [...DEFAULT_ALLOWED_TOOLS, ...team, 'subagent_fork', 'workflow']
  const subscriptions = new Map()
  const toolSpecs = new Map()
  const liveAgents = new Map()
  const notices = []
  const prompts = []
  const starts = []
  const disposers = []
  const config = { superviseIntervalSeconds: 10, ...overrides }
  const guards = new Map()
  const removed = []
  const replacements = []
  const makeRoot = (id, { model, announce = true } = {}) => {
    const nextTurn = []
    const inbox = {
      nextTurn,
      nextStep: [],
      remove(messageId) {
        removed.push(messageId)
        const index = nextTurn.findIndex(({ id }) => id === messageId)
        if (index === -1) return false
        nextTurn.splice(index, 1)
        return true
      },
      replace(messageId, message) {
        replacements.push(messageId)
        const index = nextTurn.findIndex(({ id }) => id === messageId)
        if (index === -1) return false
        nextTurn[index] = message
        return true
      },
    }
    const agent = {
      id,
      cwd,
      inbox,
      model,
      session: { id, header: { cwd } },
      followup(message) { notices.push(message); inbox.nextTurn.push(message) },
      ctx: { tools: { guard: (fn) => { guards.set(id, fn) } } },
    }
    liveAgents.set(id, agent)
    if (announce) subscriptions.get('agent/created')?.({ agent })
    return agent
  }
  const parent = makeRoot('root')
  const exec = { agent: parent, signal: new AbortController().signal }
  // Modern DSH 0.3.0 tool registry: a scope-wide registration source plus the
  // visibility seam the host asks for an already-projected declaration.
  const registeredTools = () => names.map((name) => toolSpecs.get(name) ?? { name })
  const registry = {
    getAll: () => registeredTools(),
    get: (name) => registeredTools().find((tool) => tool.name === name),
  }
  const ctx = {
    ...host,
    tools: {
      register: (spec) => { toolSpecs.set(spec.name, spec) },
      names: () => ({ known: new Set(names) }),
      registrations: registry,
      registered: (name) => registry.get(name),
      getAll(scope, ...args) { return ctx.tools.registrations.getAll(scope, ...args) },
      get(name, scope) { return ctx.tools.registrations.get(name, scope) },
    },
    agents: { get: (id) => liveAgents.get(id), list: () => [...liveAgents.values()] },
    sessions: { get: (id) => liveAgents.get(id)?.session, flush: async () => true },
    sessionProjections: { stateOf: () => ({ 'next-turn': [], 'next-step': [] }) },
    effect: (setup) => disposers.push(setup()),
    on: (event, listener) => subscriptions.set(event, listener),
    logger: { info() {}, warn() {} },
    subagents: {
      resolveMaxDepth: () => 2,
      async startActivation(spec) {
        const id = `worker-${starts.length + 1}`
        const parentId = spec.parent.id
        const agent = {
          id,
          options: { subagentDepth: 1 },
          session: { id, log: [], header: { cwd, parentSession: parentId, delegationDepth: 1 } },
        }
        starts.push({ spec, agent })
        liveAgents.set(id, agent)
        subscriptions.get('subagent/start')({ id, runId: `${id}-first`, parentSessionId: spec.parent.id })
        const result = onStart?.(spec, id) ?? finished
        return { childId: id, result: spec.delivery === 'caller' ? Promise.resolve(result) : undefined }
      },
      async prompt(request) {
        prompts.push(request)
        await onPrompt?.(request)
        return { messageId: 'queued' }
      },
    },
  }
  ctx.get ??= (name) => ctx[name]
  apply(ctx, config)
  t.after(async () => {
    for (const dispose of disposers.reverse()) if (typeof dispose === 'function') await dispose()
    rmSync(cwd, { recursive: true, force: true })
  })
  const route = { provider: 'test', model: 'test' }
  const checkExecution = (execution) => {
    const agent = execution.agent
    const guard = guards.get(agent.id) ?? guards.get(agent.session.header.parentSession)
    assert.ok(guard, `no scoped guard for ${agent.id}`)
    return guard(execution)
  }
  let callSequence = 0
  const executionOf = (name, agent, args) => {
    const callId = `call-${++callSequence}`
    return { name, agent, callId, rootCallId: callId, token: Symbol('tool execution'),
      arguments: Object.freeze(structuredClone(args)), signal: exec.signal }
  }
  return {
    cwd, config, ctx, parent, starts, notices, prompts, toolSpecs, makeRoot, removed, replacements,
    event: (name, ...args) => subscriptions.get(name)?.(...args),
    check: (name, agent = parent, args = {}) => checkExecution(executionOf(name, agent, args)),
    checkPtc(agent, name, args = {}, outerArgs = {}) {
      // Model the rc.5 guard stages. The executor creates the SDK call only after the outer
      // check, and carries the outer token as its parent. This fixture runs no program.
      const outer = executionOf('run_code', agent, {
        code: `return await tools.${name}(${JSON.stringify(args)})`, description: '执行 SDK 工具', ...outerArgs,
      })
      const refusal = checkExecution(outer)
      if (refusal !== undefined) return { refusal, executions: [outer] }
      const nested = {
        ...executionOf(name, agent, args), rootCallId: outer.rootCallId, parent: outer.token,
        callId: `${outer.callId}:ptc:1`, schema: Object.freeze({ name }),
      }
      return { refusal: checkExecution(nested), executions: [outer, nested] }
    },
    definitions: (agent = parent) => ctx.tools.getAll(agent).map(({ name }) => name),
    delegate: (options, agent = parent) => toolSpecs.get('delegate').execute({
      ...route, prompt: '执行', description: '测试', ...options,
    }, { ...exec, agent }),
    status: async (options = {}, agent = parent) => (await toolSpecs.get('delegate_status').execute(options, { agent })).details,
    batch: (options) => toolSpecs.get('orchestrate').execute({ ...route, items: [1], stages: [{ name: 'stage', prompt: '执行' }], ...options }, exec),
    start: (id, runId) => subscriptions.get('subagent/start')({ id, runId, parentSessionId: parent.id }),
    end: (id, stopReason = 'completed', runId = `${id}-first`) => subscriptions.get('subagent/end')({ id, runId, stopReason, parentSessionId: parent.id }),
    dispose(agent) {
      liveAgents.delete(agent.id)
      subscriptions.get('agent/disposed')({ agent })
    },
    claim(kind, turn, agent = parent) {
      const queue = agent.inbox.nextTurn
      const index = queue.findIndex((message) => message.source.kind === kind)
      assert.notEqual(index, -1, `no queued ${kind} message`)
      const [message] = queue.splice(index, 1)
      subscriptions.get('agent/inbox/claimed')({ agent, message, turn })
      return message
    },
    preStep(messages, { turn = 1, step = 1, agent = parent, signal, next } = {}) {
      const decision = { kind: 'enter', messages }
      return subscriptions.get('agent/pre-step')({ agent, messages, turn, step, signal }, next ?? (async () => decision))
    },
    turnEnd(turn, agent = parent) {
      subscriptions.get('session/event')(agent.session, { type: 'turn/end', data: { turn } })
    },
  }
}

test('phase 1: installed gate and definitions follow native Team catalog and live switches', (t) => {
  const available = NATIVE_TEAM_TOOLS.slice(0, -1)
  const h = harness(t, { team: available })
  // A real plugin assembly offers the paired native worktree entry tools with management,
  // and the installed guard admits them through the shipped default whitelist.
  const worktreeEntry = ['worktree_manage', 'enter_worktree', 'exit_worktree']
  assert.deepEqual(DEFAULT_ALLOWED_TOOLS.slice(3, 6), worktreeEntry)
  for (const name of worktreeEntry) {
    assert.ok(h.definitions().includes(name), name)
    assert.equal(h.check(name), undefined, name)
  }
  for (const name of available) {
    assert.ok(h.definitions().includes(name), name)
    assert.equal(h.check(name), undefined)
  }
  const unavailable = NATIVE_TEAM_TOOLS.at(-1)
  assert.ok(!h.definitions().includes(unavailable))
  assert.match(h.check(unavailable), /not available/)
  for (const name of ['subagent_fork', 'workflow']) {
    assert.ok(!h.definitions().includes(name))
    assert.match(h.check(name), /ADR-0004 默认禁用/)
  }
  assert.doesNotMatch(h.ctx.tools.getAll(h.parent).find(({ name }) => name === 'delegate').description,
    /team_task_create|任务板/, 'the catalog alone does not enable Team mode')
  h.config.allowAgentTeam = false
  assert.ok(available.every((name) => !h.definitions().includes(name)))
  assert.match(h.check(available[0]), /allowAgentTeam: false/)
  h.config.allowedTools = [...available, 'workflow']
  assert.deepEqual(h.definitions(), ['workflow'])
  h.config.allowAgentTeam = true
  assert.deepEqual(h.definitions(), [...available, 'workflow'])
  h.config.allowedTools = []
  assert.deepEqual(h.definitions(), [])
})

function sessionStorage(rows = new Map()) {
  const domains = new Set()
  const documents = new Map()
  let remote
  function documentFor(spec) {
    let document = documents.get(spec.name)
    if (!document) {
      document = {
        tables: new Map(Object.keys(spec.tables).map((name) => [name,
          spec.name === SESSION_TOOLS_DOMAIN && name === SESSION_TOOLS_TABLE ? rows : new Map(),
        ])),
        global: structuredClone(spec.global?.initial),
      }
      documents.set(spec.name, document)
    }
    return document
  }
  const host = {
    provide(name, service) {
      assert.equal(name, SESSION_TOOLS_NAMESPACE)
      assert.equal(service.typertRemote.service, service)
      remote = service
      return () => { remote = undefined }
    },
    typert: { register: () => async () => {} },
    storageDomain: {
      async open(spec) {
        domains.add(spec.name)
        const document = documentFor(spec)
        let closed = false
        const checkOpen = () => assert.equal(closed, false, '不能在旧代 close 后继续读写')
        const table = (name) => {
          checkOpen()
          const stored = document.tables.get(name)
          if (!stored) throw new Error('domain declares no table: ' + name)
          return {
            get: (key) => { checkOpen(); return stored.get(key) },
            entries: () => { checkOpen(); return stored.entries() },
            keys: () => { checkOpen(); return stored.keys() },
            get size() { checkOpen(); return stored.size },
            async put(key, value) { checkOpen(); stored.set(key, value) },
            async delete(key) { checkOpen(); return stored.delete(key) },
            async deleteMany(keys) {
              checkOpen()
              let removed = 0
              for (const key of new Set(keys)) if (stored.delete(key)) removed += 1
              return removed
            },
          }
        }
        return {
          table,
          ...(spec.layout === 'single' ? { global: {
            get: () => { checkOpen(); return structuredClone(document.global) },
            async set(value) { checkOpen(); document.global = structuredClone(value) },
          } } : {}),
          async close() { checkOpen(); closed = true },
        }
      },
    },
  }
  return { host, domains, rows, get remote() { return remote } }
}

test('one session override drives declarations, delegate descriptions and direct or PTC guards', async (t) => {
  const storage = sessionStorage()
  const h = harness(t, { host: storage.host })
  const { remote, domains, rows } = storage
  const a = h.parent
  const b = h.makeRoot('B')
  const worker = { id: 'child', session: { id: 'child', header: { parentSession: a.id, delegationDepth: 1 } } }
  h.config.allowedTools = ['delegate', 'orchestrate']
  const shared = h.ctx.tools.getAll().find(({ name }) => name === 'delegate')
  const description = (agent) => h.ctx.tools.getAll(agent).find(({ name }) => name === 'delegate')?.description
  const base = await remote.get(a.session.id)
  assert.equal(base.storageReady, true)
  assert.deepEqual(base.allowedTools, ['delegate', 'orchestrate'])
  assert.deepEqual(domains, new Set(['dsh_orchestrator_state', SESSION_TOOLS_DOMAIN]))

  // The model-facing tool declaration may differ per session even as the registry object
  // stays stable; the description itself no longer enumerates the whitelist.
  const custom = await remote.set(a.session.id, ['delegate', 'workflow', NATIVE_TEAM_TOOLS[0]], base.revision)
  assert.deepEqual(h.definitions(a), ['delegate', NATIVE_TEAM_TOOLS[0], 'workflow'])
  assert.deepEqual(h.definitions(b), ['delegate', 'orchestrate'])
  assert.doesNotMatch(description(a), /delegate, workflow, team_task_create/)
  assert.doesNotMatch(description(b), /delegate, orchestrate/)
  assert.doesNotMatch(shared.description, /delegate, orchestrate/)
  assert.match(description(a), /本轮工具表限定主代理可调用范围/)
  assert.match(description(b), /本轮工具表限定主代理可调用范围/)
  assert.equal(h.ctx.tools.getAll().find(({ name }) => name === 'delegate'), shared)
  assert.equal(h.check('workflow', a), undefined)
  assert.match(h.check('workflow', b), /默认禁用/)
  assert.match(h.check('orchestrate', a), /not available/)
  assert.equal(h.check('orchestrate', b), undefined)

  const ptc = (agent, name) => h.checkPtc(agent, name).refusal
  assert.equal(ptc(a, 'workflow'), undefined)
  assert.match(ptc(b, 'workflow'), /默认禁用/)
  assert.match(ptc(a, 'orchestrate'), /not available/)
  assert.equal(ptc(b, 'orchestrate'), undefined)
  h.config.allowAgentTeam = false
  assert.ok(!h.definitions(a).includes(NATIVE_TEAM_TOOLS[0]))
  assert.match(h.check(NATIVE_TEAM_TOOLS[0], a), /allowAgentTeam: false/)
  assert.doesNotMatch(description(a), /team_task_create/)
  assert.ok(h.definitions(worker).includes('workflow'))
  assert.ok(!h.definitions(worker).includes('delegate'))
  assert.equal(h.check('workflow', worker), undefined)

  const empty = await remote.set(a.session.id, [], custom.revision)
  assert.deepEqual(h.definitions(a), [])
  assert.equal(description(a), undefined)
  assert.match(ptc(a, 'delegate'), /not available/)
  assert.deepEqual(h.definitions(b), ['delegate', 'orchestrate'])
  const sameAsGlobal = await remote.set(a.session.id, ['delegate', 'orchestrate'], empty.revision)
  assert.equal(sameAsGlobal.enabled, true)
  h.config.allowedTools = ['delegate']
  assert.deepEqual(h.definitions(a), ['delegate', 'orchestrate'])
  assert.deepEqual(h.definitions(b), ['delegate'])
  const cleared = await remote.clear(a.session.id, sameAsGlobal.revision)
  assert.equal(cleared.enabled, false)
  assert.deepEqual(h.definitions(a), ['delegate'])
  assert.deepEqual(h.config.allowedTools, ['delegate'])
  assert.equal(rows.size, 0)
})

test('the outer PTC guard leaves sandbox requests to DSH and still scans the program', (t) => {
  const h = harness(t, { config: { enabled: true, allowedTools: ['delegate'] } })
  for (const sandbox_permissions of ['workspace-write', 'danger-full-access']) {
    for (const justification of ['派发任务', '']) {
      const fields = { sandbox_permissions, justification }
      // This is the outer plugin decision, before DSH validates the pair or requests approval.
      assert.equal(h.check('run_code', h.parent, {
        code: 'return await tools.delegate({ description: "w", prompt: "p" })', description: '派发任务', ...fields,
      }), undefined)
      const { refusal, executions } = h.checkPtc(h.parent, 'delegate', {}, { ...fields, code: 'process.exit(0)' })
      assert.match(refusal, /cannot reach the Node\.js or host runtime \("process"\)/)
      assert.equal(executions.length, 1)
      const [outer] = executions
      assert.equal(outer.name, 'run_code')
      assert.equal(outer.rootCallId, outer.callId)
      assert.equal(Object.hasOwn(outer, 'parent'), false)
    }
  }
})

test('SDK executions with an outer parent token use the same root whitelist and Dispatch switch', (t) => {
  const h = harness(t, { team: ['working_directory'],
    config: { enabled: true, allowedTools: ['delegate', 'orchestrate', 'skill'] } })
  const permissions = { sandbox_permissions: 'workspace-write', justification: '执行 SDK 工具' }
  const dispatch = (name, args) => {
    const { refusal, executions } = h.checkPtc(h.parent, name, args, permissions)
    assert.equal(executions.length, 2, name)
    const [outer, nested] = executions
    assert.strictEqual(nested.agent, outer.agent)
    assert.equal(nested.parent, outer.token)
    assert.notEqual(nested.token, outer.token)
    assert.equal(nested.callId, `${outer.callId}:ptc:1`)
    assert.equal(nested.rootCallId, outer.rootCallId)
    assert.equal(nested.schema.name, name)
    return refusal
  }
  const delegate = { description: '实现调度配置表', prompt: '执行', cwd: '.', writeScope: ['**/'],
    isolation: 'worktree', allowNewReason: '独立实现' }
  const orchestrate = { items: [1], stages: [{ name: 'stage', prompt: '执行' }] }
  assert.equal(dispatch('delegate', delegate), undefined)
  assert.equal(dispatch('orchestrate', orchestrate), undefined)
  assert.equal(dispatch('skill', { name: 'rtree-workflow' }), undefined)
  assert.match(dispatch('working_directory', {}), /not in the current allowedTools whitelist/)
  h.config.allowedTools = ['delegate', 'orchestrate']
  assert.match(dispatch('skill', { name: 'rtree-workflow' }), /not in the current allowedTools whitelist/)
  h.config.enabled = false
  assert.equal(dispatch('working_directory', {}), undefined)
  for (const [name, args] of [['delegate', delegate], ['orchestrate', orchestrate]]) {
    assert.match(dispatch(name, args), /is disabled while dispatch mode is off/)
  }
})

test('a confirmed local Dispatch switch controls native and PTC read guards for that root only', async (t) => {
  const storage = sessionStorage()
  const h = harness(t, { host: storage.host, team: ['working_directory'],
    config: { enabled: true, allowedTools: ['delegate'], superviseEnabled: false } })
  const remote = storage.remote
  const session = h.parent.session
  const other = h.makeRoot('other')
  const global = await remote.get(session.id)
  const snapshot = await remote.setConfig(session.id, global.config, global.revision)
  const local = await remote.setConfig(session.id, { enabled: false }, snapshot.revision)
  assert.equal(local.enabled, true, 'Only for this session is active')
  assert.equal(local.config.enabled, false, 'Dispatch is off')
  const checkScope = (agent, dispatch) => {
    const { refusal, executions } = h.checkPtc(agent, 'working_directory', {}, {
      sandbox_permissions: 'workspace-write', justification: '读取当前工作目录',
    })
    assert.equal(executions.length, 2)
    const [outer, nested] = executions
    assert.strictEqual(nested.agent, agent)
    assert.equal(nested.parent, outer.token)
    const names = h.definitions(agent)
    assert.equal(names.includes('delegate'), dispatch)
    assert.equal(names.includes('working_directory'), !dispatch)
    if (dispatch) {
      assert.match(refusal, /not in the current allowedTools whitelist/)
      assert.match(h.check('working_directory', agent), /not in the current allowedTools whitelist/)
    } else {
      assert.equal(refusal, undefined)
      assert.equal(h.check('working_directory', agent), undefined)
      assert.match(h.checkPtc(agent, 'delegate').refusal, /is disabled while dispatch mode is off/)
    }
  }
  checkScope(h.parent, false)
  assert.equal((await remote.get(session.id)).config.enabled, false)
  assert.equal((await remote.get(other.session.id)).config.enabled, true)
  checkScope(other, true)
  await remote.clear(session.id, local.revision)
  checkScope(h.parent, true)
})

test('Team-off dispatch accepts the same optional fields with global and session settings', async (t) => {
  const storage = sessionStorage()
  const h = harness(t, {
    host: {
      ...storage.host,
      agentTeams: { isEnabled: () => false },
      // The official default subagent route is the only global route source.
      subagentModelSelection: { defaultRoute: () => ({ provider: 'test', model: 'panel' }) },
    },
    config: { enabled: true, readOnlyEnabled: true, superviseEnabled: false },
  })
  const remote = storage.remote
  const root = h.parent.session.id
  const initial = await remote.get(root)
  const specs = () => h.ctx.tools.getAll(h.parent).filter(({ name }) => ['delegate', 'orchestrate'].includes(name))
  const baseline = specs().map(({ parameters }) => parameters)
  for (const local of [false, true]) {
    if (local) await remote.setConfig(root, initial.config, initial.revision)
    const state = await remote.get(root)
    assert.equal(state.enabled, local)
    assert.equal(state.config.enabled, true)
    const projected = specs()
    assert.deepEqual(projected.map(({ name }) => name).sort(), ['delegate', 'orchestrate'])
    assert.deepEqual(projected.map(({ parameters }) => parameters), baseline)
    for (const { name, parameters, description } of projected) {
      assert.equal(parameters.team_task_id.type, 'string')
      assert.notEqual(parameters.team_task_id.required, true)
      const required = Object.keys(parameters).filter((key) => parameters[key].required === true).sort()
      assert.deepEqual(required, name === 'delegate' ? ['description', 'prompt'] : ['items', 'stages'])
      assert.doesNotMatch(description, /先用 team_task_create 建立共享目标/)
    }
    for (const options of [{}, { team_task_id: '' }]) {
      const args = { readOnly: true, provider: '', model: '', reasoning_effort: '', ...options }
      const start = h.starts.length
      await h.delegate(args)
      await h.batch(args)
      const launched = h.starts.slice(start)
      assert.equal(launched.length, 2)
      for (const { spec } of launched) {
        assert.deepEqual(spec.agentOptions, { provider: 'test', model: 'panel' })
        assert.doesNotMatch(spec.prompt[0].text, /team_task_id|team_task_get/)
      }
    }
  }
})

test('ADR-0009: native main model changes and cold legacy creation never select root models', async (t) => {
  const legacy = {
    sessionId: 'legacy', revision: 3, updatedAt: 100,
    config: { readOnlyEnabled: true },
  }
  const storage = sessionStorage(new Map([[encodeRecordKey(legacy.sessionId), legacy]]))
  let globalRoute = { provider: 'global', model: 'first' }
  const currentSelection = t.mock.fn(() => globalRoute)
  const mutate = t.mock.fn()
  const resolveCallConfig = t.mock.fn()
  const host = {
    ...storage.host, agentDefaultModel: { currentSelection, mutate }, llm: { resolveCallConfig },
  }
  const h = harness(t, { host })
  const selectors = Array.from({ length: 4 }, () => t.mock.fn())
  h.parent.model = { select: selectors[0] }
  const a = h.makeRoot('active', { model: { select: selectors[1] } })
  h.makeRoot('inherited', { model: { select: selectors[2] } })
  const before = await storage.remote.get(a.id)
  const pinned = await storage.remote.setConfig(a.id, { readOnlyEnabled: true }, before.revision)
  assert.equal(pinned.enabled, true)
  globalRoute = { provider: 'global', model: 'second' }
  for (const event of ['settings/document-updated', 'loader/volatile-update', 'settings/document-updated']) {
    await h.event(event, { name: 'agent-default-model' })
  }
  const resumed = h.makeRoot(legacy.sessionId, { model: { select: selectors[3] }, announce: false })
  await h.event('agent/created', { agent: resumed, source: 'resume' })
  const restored = await storage.remote.get(resumed.id)
  assert.equal(restored.storageReady, true)
  assert.equal(restored.config.readOnlyEnabled, true)
  const cleared = await storage.remote.clear(a.id, pinned.revision)
  assert.equal(cleared.enabled, false)
  await drain()
  for (const select of selectors) assert.equal(select.mock.callCount(), 0)
  assert.equal(currentSelection.mock.callCount(), 0)
  assert.equal(mutate.mock.callCount(), 0)
  assert.equal(resolveCallConfig.mock.callCount(), 0)
})

test('stored mainRoute and retired fields hydrate, stay in raw history on read, and are dropped by the next save without selecting root models', async (t) => {
  const workerRoute = { provider: 'worker', model: 'retained' }
  const legacy = {
    sessionId: 'legacy', revision: 3, updatedAt: 100,
    config: {
      mainRoute: { provider: 'retired', model: 'pinned' },
      retiredScenarioRoutes: [{ scenario: '旧场景', provider: 'retired', model: 'pinned' }],
      workerRoute, readOnlyEnabled: true, allowedTools: ['delegate'],
    },
  }
  const key = encodeRecordKey(legacy.sessionId)
  const stored = structuredClone(legacy)
  const storage = sessionStorage(new Map([[key, legacy]]))
  const currentSelection = t.mock.fn()
  const mutate = t.mock.fn()
  const resolveCallConfig = t.mock.fn()
  const host = {
    ...storage.host, agentDefaultModel: { currentSelection, mutate }, llm: { resolveCallConfig },
  }
  const h = harness(t, { host })
  const select = t.mock.fn()
  h.parent.model = { select }
  const resumed = h.makeRoot(legacy.sessionId, { model: { select }, announce: false })
  await h.event('agent/created', { agent: resumed, source: 'resume' })
  const restored = await storage.remote.get(resumed.id)
  assert.equal(restored.storageReady, true)
  assert.equal(restored.enabled, true)
  assert.equal(restored.revision, 3)
  assert.equal(restored.config.readOnlyEnabled, true)
  assert.deepEqual(restored.config.workerRoute, workerRoute)
  assert.deepEqual(restored.config.allowedTools, ['delegate'])
  assert.equal(Object.hasOwn(restored.config, 'mainRoute'), false)
  assert.equal(Object.hasOwn(restored.config, 'retiredScenarioRoutes'), false)
  assert.deepEqual(storage.rows.get(key), stored, 'reading leaves raw history untouched')
  for (const [field, patch] of [
    ['mainRoute', { mainRoute: null }],
    ['mainRoute', { readOnlyEnabled: false, mainRoute: { provider: 'retired', model: 'pinned' } }],
    ['retiredScenarioRoutes', { retiredScenarioRoutes: [] }],
  ]) {
    const rejected = await storage.remote.setConfig(resumed.id, patch, restored.revision)
    assert.equal(rejected.error.code, 'INVALID_ARGUMENT')
    assert.equal(rejected.error.message, `unknown config field: ${field}`)
    assert.deepEqual(storage.rows.get(key), stored, 'a rejected write leaves raw history untouched')
  }
  const saved = await storage.remote.setConfig(resumed.id, { superviseUnlimited: true }, restored.revision)
  assert.equal(saved.error, undefined)
  assert.equal(saved.storageReady, true)
  assert.equal(saved.enabled, true)
  assert.equal(saved.revision, 4)
  assert.equal(saved.config.superviseUnlimited, true)
  assert.equal(saved.config.readOnlyEnabled, true)
  assert.deepEqual(saved.config.workerRoute, workerRoute)
  assert.deepEqual(saved.config.allowedTools, ['delegate'])
  assert.equal(Object.hasOwn(saved.config, 'mainRoute'), false)
  assert.equal(Object.hasOwn(saved.config, 'retiredScenarioRoutes'), false)
  const persisted = storage.rows.get(key)
  assert.equal(persisted.revision, 4)
  assert.deepEqual(persisted.config, {
    workerRoute, readOnlyEnabled: true, allowedTools: ['delegate'], superviseUnlimited: true,
  })
  assert.equal(Object.hasOwn(persisted.config, 'mainRoute'), false)
  assert.equal(Object.hasOwn(persisted.config, 'retiredScenarioRoutes'), false)
  assert.deepEqual(await storage.remote.get(resumed.id), saved)
  await drain()
  for (const fn of [currentSelection, select, mutate, resolveCallConfig]) assert.equal(fn.mock.callCount(), 0)
})

test('ADR-0009: scenario prompts isolate session overrides and immediately inherit after clear', async (t) => {
  const storage = sessionStorage()
  const contexts = new Map()
  const globalEntries = [{ scenario: '全局调研', provider: 'global', model: 'research' }]
  const sessionEntries = [{ scenario: '会话实现', provider: 'session', model: 'build', reasoningEffort: 'high' }]
  const h = harness(t, {
    host: { ...storage.host, systemPrompt: {
      getContextOrder: () => 12,
      context(block) { contexts.set(block.name, block); return () => contexts.delete(block.name) },
    } },
    config: { scenarioRoutingEnabled: true, scenarioRoutingEntries: globalEntries },
  })
  const routing = contexts.get('orchestrator:scenario-model-routing')
  assert.equal(routing.order, 12)
  assert.equal(routing.interpolate, false)
  const a = h.parent
  const b = h.makeRoot('B')
  const before = await storage.remote.get(a.id)
  const promptFor = (agent) => routing.text({ agent })
  assert.match(promptFor(a), /全局调研 \| `global` \| `research`/)
  assert.equal(promptFor(a), promptFor(b))
  const scoped = await storage.remote.setConfig(a.id, {
    ...before.config, scenarioRoutingEnabled: true, scenarioRoutingEntries: sessionEntries,
  }, before.revision)
  assert.equal(scoped.enabled, true)
  assert.match(promptFor(a), /会话实现 \| `session` \| `build` \| `high`/)
  assert.doesNotMatch(promptFor(a), /全局调研/)
  assert.match(promptFor(b), /全局调研/)
  assert.doesNotMatch(promptFor(b), /会话实现/)
  assert.deepEqual(h.config.scenarioRoutingEntries, globalEntries)
  assert.deepEqual((await storage.remote.get(b.id)).config.scenarioRoutingEntries, globalEntries)
  const rows = [...storage.rows.values()]
  assert.deepEqual(rows.map(({ sessionId }) => sessionId), [a.id])
  assert.deepEqual(rows[0].config.scenarioRoutingEntries, sessionEntries)
  assert.ok(storage.domains.has(SESSION_TOOLS_DOMAIN))

  h.config.scenarioRoutingEntries = [{ scenario: '全局审查', provider: 'global', model: 'review' }]
  h.event('loader/volatile-update')
  assert.match(promptFor(a), /会话实现/)
  assert.match(promptFor(b), /全局审查/)
  h.config.scenarioRoutingEnabled = false
  assert.equal(promptFor(b), '')
  assert.match(promptFor(a), /会话实现/)
  h.config.scenarioRoutingEnabled = true
  const disabled = await storage.remote.setConfig(a.id, { scenarioRoutingEnabled: false }, scoped.revision)
  assert.equal(promptFor(a), '')
  assert.match(promptFor(b), /全局审查/)
  const cleared = await storage.remote.clear(a.id, disabled.revision)
  assert.equal(cleared.enabled, false)
  assert.match(promptFor(a), /全局审查/)
  assert.equal(promptFor(a), promptFor(b))
  assert.equal(storage.rows.size, 0)
})

test('read-only dispatch is declared by default and hidden again only when explicitly disabled', async (t) => {
  const h = harness(t)
  const declarations = () => h.ctx.tools.getAll(h.parent)
    .filter(({ name }) => name === 'delegate' || name === 'orchestrate')
  const assertSchema = (enabled) => {
    const definitions = declarations()
    assert.deepEqual(definitions.map(({ name }) => name).sort(), ['delegate', 'orchestrate'])
    for (const { name, parameters, description } of definitions) {
      assert.equal(Object.hasOwn(parameters.properties ?? parameters, 'readOnly'), enabled, name)
      if (name === 'delegate') {
        const oldSharedAdvice = /isolation: "shared"/
        assert.doesNotMatch(description, oldSharedAdvice)
        if (enabled) assert.match(description, /只读任务须显式传 readOnly: true.*不要用 shared 或空写域代替只读声明/)
        else assert.match(description, /开启.*readOnlyEnabled.*后重试.*不要用 shared 或空写域代替只读声明/)
      } else {
        assert.doesNotMatch(description, /主代理规则同 delegate|readOnlyEnabled|主代理仅规划/)
      }
    }
  }
  // Unconfigured means the B1 default: both tools expose readOnly and accept it.
  assertSchema(true)
  // Explicitly closing the switch restores the legacy hidden schema, guidance and refusal.
  h.config.readOnlyEnabled = false
  assertSchema(false)
  for (const invoke of [h.delegate, h.batch]) {
    await assert.rejects(invoke({ readOnly: true }), (error) => error?.code === 'write-scope-invalid' &&
      /readOnly 参数当前未启用.*开启「启用只读参数」（readOnlyEnabled）/.test(error.message) &&
      !/isolation:\s*"shared"/.test(error.message))
  }
  assert.equal(h.starts.length, 0)

  h.config.readOnlyEnabled = true
  assertSchema(true)
  const delegated = await h.delegate({ readOnly: true })
  assert.equal(delegated.subagentId, h.starts[0].agent.id)
  h.end(delegated.subagentId)
  await h.batch({ readOnly: true })
  assert.equal(h.starts[1].spec.delivery, 'caller')
})

test('phase 1: read-only delegate and batch leave the active writer lease untouched', async (t) => {
  const h = harness(t, { config: { readOnlyEnabled: true } })
  const writer = await h.delegate({ writeScope: ['allowed.txt'] })
  const reader = await h.delegate({ readOnly: true })
  assert.equal(reader.readOnly, true)
  assert.equal((await statusOf(h, reader.subagentId)).leaseState, 'none')
  assert.match(h.starts[1].spec.prompt[0].text, /不占写租约/)
  await assert.rejects(h.delegate({ readOnly: true, writeScope: ['allowed.txt'] }), /互斥/)
  await assert.rejects(h.batch({ readOnly: true, writeScope: ['allowed.txt'] }), /互斥/)
  await assert.rejects(h.delegate({ readOnly: 'true' }), /必须是布尔值/)
  assert.equal((await h.batch({ readOnly: true })).agentsStarted, 1)
  await assert.rejects(h.delegate({ writeScope: ['allowed.txt'] }), hasConflict(writer.subagentId))
  assert.equal((await h.delegate({ readOnly: true, writeScope: [] })).readOnly, true)
})

test('phase 1: retry reacquires before queueing and ignores stale lifecycle events', async (t) => {
  const h = harness(t)
  put(h.cwd, 'target.txt', 'before')
  const child = await h.delegate({ writeScope: ['target.txt'] })
  put(h.cwd, 'target.txt', 'first attempt')
  put(h.cwd, 'already-present.txt')
  h.end(child.subagentId, 'error')
  await drain()
  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0].childSessionId, child.subagentId)
  const retryAttempt = await statusOf(h, child.subagentId)
  assert.equal(retryAttempt.attemptSeq, 2)
  assert.equal(retryAttempt.runId, null)
  assert.equal(retryAttempt.dispatchState, 'running')
  assert.equal(retryAttempt.leaseState, 'held')
  assert.notEqual(retryAttempt.leaseId, child.writeScope.leaseId)
  h.start(child.subagentId, 'second-run')
  h.end(child.subagentId, 'error')
  // The exact old run id is already closed; delivery of the duplicate cannot touch the new lease.
  assert.equal(h.prompts.length, 1)
  await assert.rejects(h.delegate({ writeScope: ['target.txt'] }), hasConflict(child.subagentId))
  put(h.cwd, 'target.txt', 'second attempt')
  h.end(child.subagentId, 'completed', 'second-run')
  const retryResult = await statusOf(h, child.subagentId)
  assert.equal(retryResult.attemptSeq, 2)
  assert.equal(retryResult.runId, 'second-run')
  assert.equal(retryResult.leaseState, 'released')
  await h.delegate({ writeScope: ['target.txt'], allowNewReason: '验证结算后同一作用域可重新获取' })
})

test('phase 1: disposal before settlement allows a new writer, then retry conflict refuses to queue', async (t) => {
  const h = harness(t)
  const old = await h.delegate({ writeScope: ['target.txt'] })
  h.dispose(h.starts[0].agent)
  const current = await h.delegate({ writeScope: ['target.txt'] })
  h.end(old.subagentId, 'error')
  await drain()
  assert.equal(h.prompts.length, 0)
  const [notice] = h.notices.filter((message) => message.source.kind === 'orchestrator-retry')
  assert.match(notice.content[0].text, /无法把重试提示送到它：写作用域冲突/)
  assert.match(notice.content[0].text, /target\.txt/)
  assert.ok(notice.content[0].text.includes(current.subagentId))
  await assert.rejects(h.delegate({
    writeScope: ['target.txt'], allowNewReason: '验证独立新建仍受现有写租约约束',
  }), hasConflict(current.subagentId))
})

test('phase 1: unknown retry delivery retains protection and blocks duplicate delivery', async (t) => {
  const h = harness(t, { onPrompt() { throw new Error('host queue rejected') } })
  const original = await h.delegate({ writeScope: ['target.txt'] })
  h.end(original.subagentId, 'error')
  await drain()
  assert.equal(h.prompts.length, 1)
  assert.match(h.notices.find(({ source }) => source.kind === 'orchestrator-retry').content[0].text, /host queue rejected/)
  h.end(original.subagentId, 'error')
  await drain()
  assert.equal(h.prompts.length, 1)
  await assert.rejects(h.delegate({ writeScope: ['target.txt'] }), hasConflict(original.subagentId))
})

test('phase 1: a read-only retry remains lease-free even with a live writer', async (t) => {
  const h = harness(t, { config: { readOnlyEnabled: true } })
  const writer = await h.delegate({ writeScope: ['target.txt'] })
  const reader = await h.delegate({ readOnly: true })
  h.end(reader.subagentId, 'error')
  await drain()
  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0].childSessionId, reader.subagentId)
  assert.match(h.prompts[0].content[0].text, /不占写租约.*未提供逐子代理物理只读隔离/)
  await assert.rejects(h.delegate({ writeScope: ['target.txt'] }), hasConflict(writer.subagentId))
})

test('phase 1: the installed supervisor diagnoses a logged write outside the delegated scope', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const h = harness(t)
  await h.delegate({ writeScope: ['allowed.txt'] })
  h.starts[0].agent.session.log.push({
    seq: 1, time: Date.now(), type: 'tool/call',
    data: { name: 'write', arguments: { path: 'outside.txt', content: 'test' } },
  })
  t.mock.timers.tick(10_001)
  await drain()
  const [notice] = h.notices
  assert.equal(notice?.source.kind, 'orchestrator-supervision')
  assert.match(notice.content[0].text, /越界漂移.*outside\.txt/)
})

const settled = (childId, id = `settled-${childId}`) => ({
  id,
  role: 'user',
  content: [{ type: 'text', text: `原生结算：${childId}` }],
  source: { kind: 'subagent-settled', senderSessionId: childId },
})
const rowsFor = (messages, kind) => messages.filter((message) => message.source.kind === kind)
const supervisionFor = (h) => rowsFor(h.parent.inbox.nextTurn, SUPERVISE_SOURCE_KIND)
const statusOf = async (h, childId) => (await h.status({ childId })).items[0]

test('phase 1 T1: delegate_status isolates parent sessions and discloses the exact dispatch and lease state', async (t) => {
  const h = harness(t, { config: { readOnlyEnabled: true } })
  const other = h.makeRoot('another-root')
  const running = await h.delegate({ description: '根会话写入', writeScope: ['output.txt'] })
  const reader = await h.delegate({ readOnly: true })
  const foreign = await h.delegate({ description: '另一根会话私有任务', readOnly: true }, other)
  const child = h.starts[0].agent

  const active = await statusOf(h, running.subagentId)
  assert.equal(active.dispatchState, 'running')
  assert.equal(active.runId, `${child.id}-first`)
  assert.equal(active.leaseState, 'held')
  assert.equal(active.leaseId, running.writeScope.leaseId)
  assert.deepEqual(active.writeScope, ['output.txt'])
  const readOnly = await statusOf(h, reader.subagentId)
  assert.equal(readOnly.leaseState, 'none')
  assert.equal(readOnly.leaseId, null)

  h.end(child.id)
  const ended = await statusOf(h, child.id)
  assert.equal(ended.dispatchState, 'ended')
  assert.equal(ended.leaseState, 'released')
  assert.equal(ended.stopReason, 'completed')
  h.end(reader.subagentId)
  assert.equal((await statusOf(h, reader.subagentId)).leaseState, 'none')

  assert.ok(h.definitions().includes('delegate_status'))
  assert.equal(h.check('delegate_status'), undefined)
  assert.ok(!h.definitions(child).includes('delegate_status'))
  await assert.rejects(h.status({}, child), /仅限根代理调用/)
  assert.deepEqual((await h.status()).items.map(({ childId }) => childId).sort(), [child.id, reader.subagentId].sort())
  assert.equal((await h.status({ childId: foreign.subagentId })).total, 0)
  assert.equal((await h.status({ childId: child.id }, other)).total, 0)
  const otherStatus = await h.status({}, other)
  assert.equal(otherStatus.parentId, other.id)
  assert.deepEqual(otherStatus.items.map(({ childId }) => childId), [foreign.subagentId])
  await assert.rejects(h.status({ parentId: h.parent.id }, other), /不接受 parentId/)

  h.config.enabled = false
  for (const root of [h.parent, other]) {
    assert.ok(!h.definitions(root).includes('delegate_status'))
    assert.ok(h.check('delegate_status', root))
    await assert.rejects(h.status({}, root), /"delegate_status" is disabled while dispatch mode is off/)
  }
})

test('phase 1: native settlement is not rewritten and does not trigger another turn', async (t) => {
  const h = harness(t)
  const child = await h.delegate({ writeScope: ['result.txt'] })
  const native = settled(child.subagentId)
  h.end(child.subagentId)
  assert.deepEqual((await h.preStep([native])).messages, [native])
  assert.deepEqual(h.notices, [])
})

test('peer consultation follows session scope from tool results through child and root pre-step', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const storage = sessionStorage()
  const h = harness(t, { host: storage.host, config: { readOnlyEnabled: true } })
  const other = h.makeRoot('other-consult-parent')
  await h.delegate({ readOnly: true, isolation: 'shared' })
  await h.delegate({ readOnly: true, isolation: 'shared' })
  await h.delegate({ readOnly: true, isolation: 'shared' }, other)
  const [reader, peer, foreign] = h.starts.map(({ agent }) => agent)
  const user = { id: 'user-question', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续检查' }] }
  const observe = (agent, name, callId, args, value) =>
    h.event('tools/result', { agent, name, callId, arguments: args }, { value })
  const readFile = (agent, callId, path) => observe(agent, 'read', callId, { file_path: path, offset: 12 }, {
    lines: [{ number: 12, text: 'raw file text' }, { number: 13, text: 'more raw text' }],
  })
  const relay = (id, sender, text = '请概括已经读过的文件') => ({
    id,
    role: 'user',
    source: { kind: 'agent-message', form: 'relay', senderSessionId: sender.id },
    content: [{ type: 'text', text: `来自 ${sender.id}` }, { type: 'text', text }],
  })
  const recordRelay = (message, sender, target) => observe(sender, 'send_message', `send-${message.id}`, {
    agent: target.id,
  }, { messageId: message.id })
  const setConsult = async (agent, enabled) => {
    const current = await storage.remote.get(agent.id)
    const saved = await storage.remote.setConfig(agent.id, { peerReadOnlyConsultEnabled: enabled }, current.revision)
    assert.equal(saved.config.peerReadOnlyConsultEnabled, enabled)
  }

  const disabledRelay = relay('disabled-relay', peer)
  readFile(reader, 'read-while-disabled', 'notes/disabled.txt')
  recordRelay(disabledRelay, peer, reader)
  await drain()
  assert.deepEqual((await h.preStep([disabledRelay], { agent: reader })).messages, [disabledRelay])
  assert.deepEqual((await h.preStep([user, disabledRelay])).messages, [user, disabledRelay])

  await setConsult(h.parent, true)
  await setConsult(other, true)
  assert.deepEqual((await h.preStep([user], { agent: peer })).messages, [user], 'disabled reads were never collected')
  assert.deepEqual((await h.preStep([user, disabledRelay])).messages, [user, disabledRelay], 'disabled relays were never recorded')
  readFile(reader, 'read-highlight', 'docs/overview.md')
  readFile(reader, 'read-highlight', 'docs/duplicate.md')
  readFile(foreign, 'read-foreign', 'docs/foreign.md')
  observe(reader, 'glob', 'paths', { pattern: 'docs/*.md' }, { paths: ['docs/guide.md'] })
  observe(reader, 'grep', 'hits', { pattern: 'section' }, {
    matches: [{ path: 'docs/index.md', line: 27, text: 'raw grep excerpt' }],
  })
  const [original, summary] = (await h.preStep([user], { agent: peer })).messages
  assert.equal(original, user)
  assert.equal(summary.source.kind, PEER_CONSULT_SOURCE_KIND)
  const summaryText = summary.content[0].text
  assert.match(summaryText, /【平级已读索引】/)
  assert.ok(summaryText.includes(`ID "${reader.id}"，只读任务`))
  assert.match(summaryText, /"docs\/overview\.md"（已读第 12–13 行）/)
  assert.match(summaryText, /"docs\/guide\.md"（路径匹配）/)
  assert.match(summaryText, /"docs\/index\.md"（第 27 行命中）/)
  assert.doesNotMatch(summaryText, /duplicate|foreign|disabled|raw file text|raw grep excerpt/)
  assert.deepEqual((await h.preStep([user], { agent: peer })).messages, [user], 'unchanged summaries are injected once')

  const question = relay('consult-question', peer)
  recordRelay(question, peer, reader)
  const [request, reminder] = (await h.preStep([question], { agent: reader })).messages
  assert.equal(request, question)
  assert.equal(reminder.source.kind, PEER_CONSULT_SOURCE_KIND)
  assert.ok(reminder.content[0].text.includes(`用 send_message 向 "${peer.id}" 回复`))
  assert.match(reminder.content[0].text, /【平级只读咨询答复】/)
  const answer = relay('consult-answer', reader, '【平级只读咨询答复】已读第 12–13 行')
  recordRelay(answer, reader, peer)
  await drain()

  peer.session.log.push({ seq: 1, time: Date.now(), type: 'turn/start', data: {} })
  t.mock.timers.tick(10_001)
  await drain()
  const patrol = h.claim(SUPERVISE_SOURCE_KIND, 1)
  const nativeSettlement = settled('native-child')
  const normalMessages = [nativeSettlement, patrol, user]
  const decision = await h.preStep([answer, nativeSettlement, question, patrol, user])
  assert.equal(decision.kind, 'enter')
  assert.deepEqual(decision.messages, normalMessages)
  assert.deepEqual(await h.preStep([answer], { turn: 2 }), { kind: 'reject' })
  assert.deepEqual((await h.preStep([user, answer], { agent: other })).messages, [user, answer])

  await setConsult(h.parent, false)
  assert.deepEqual((await h.preStep([user, answer], { turn: 3 })).messages, [user, answer])
  assert.deepEqual((await h.preStep([question], { agent: reader })).messages, [question])
})

test('session patrol intervals, limits and unlimited mode update already running workers per parent', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const storage = sessionStorage()
  const h = harness(t, { host: storage.host, config: { superviseNotifyOnNoProgress: true } })
  const a = h.parent
  const b = h.makeRoot('other-patrol-parent')
  const savePatrol = async (agent, patch) => {
    const current = await storage.remote.get(agent.id)
    const saved = await storage.remote.setConfig(agent.id, patch, current.revision)
    assert.equal(saved.enabled, true)
    for (const [field, value] of Object.entries(patch)) assert.equal(saved.config[field], value, field)
  }
  await savePatrol(a, { superviseIntervalSeconds: 30, superviseMaxNoticesPerChild: 1 })
  await savePatrol(b, { superviseIntervalSeconds: 20, superviseMaxNoticesPerChild: 0, superviseUnlimited: true })
  const first = await h.delegate({ isolation: 'shared', writeScope: ['first.txt'] }, a)
  const second = await h.delegate({ isolation: 'shared', writeScope: ['second.txt'] }, b)
  await savePatrol(a, { superviseIntervalSeconds: 10 })

  const advance = async (seconds) => {
    for (let elapsed = 0; elapsed < seconds; elapsed += 5) {
      t.mock.timers.tick(5_000)
      await drain()
    }
  }
  const claimPatrol = (agent, turn, childId, expectedCount) => {
    const notice = h.claim(SUPERVISE_SOURCE_KIND, turn, agent)
    assert.deepEqual(notice.source.childIds, [childId])
    assert.ok(notice.content[0].text.startsWith(`【插件巡检｜第 ${expectedCount} 次】`))
    h.turnEnd(turn, agent)
  }
  await advance(5)
  assert.deepEqual(h.notices, [])
  await advance(5)
  claimPatrol(a, 1, first.subagentId, '1/1')
  assert.equal(h.notices.length, 1)
  assert.deepEqual(b.inbox.nextTurn, [])

  await advance(10)
  claimPatrol(b, 1, second.subagentId, '1')
  await advance(20)
  claimPatrol(b, 2, second.subagentId, '2')
  assert.equal(h.notices.length, 3)
  assert.deepEqual(a.inbox.nextTurn, [], 'the finite budget is exhausted')

  await savePatrol(a, { superviseUnlimited: true })
  await advance(5)
  claimPatrol(a, 2, first.subagentId, '2')
  assert.equal(h.notices.length, 4)
  assert.deepEqual(b.inbox.nextTurn, [])
  assert.equal(h.starts.length, 2, 'only the original workers ran')
})

test('phase 1: claimed patrols suppress the next tick and recompile without settled siblings', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const h = harness(t, { config: { readOnlyEnabled: true } })
  const runner = await h.delegate({ readOnly: true, description: '巡检触发项' })
  const sibling = await h.delegate({ readOnly: true, description: '同父安静项' })
  const tick = async () => { t.mock.timers.tick(10_001); await drain() }
  h.starts[0].agent.session.log.push({ seq: 1, time: Date.now(), type: 'turn/start', data: {} })
  await tick()
  const [initial] = supervisionFor(h)
  assert.deepEqual(initial.source.childIds, [runner.subagentId, sibling.subagentId])
  h.end(sibling.subagentId)
  await drain()
  const [updated] = supervisionFor(h)
  assert.equal(updated.id, initial.id)
  assert.deepEqual(h.replacements, [initial.id])
  assert.deepEqual(updated.source.childIds, [runner.subagentId])

  const claim = h.claim(SUPERVISE_SOURCE_KIND, 20)
  h.config.superviseNotifyOnNoProgress = true
  await tick()
  assert.deepEqual(supervisionFor(h), [], 'the claim protects the gap before pre-step')
  const decision = await h.preStep([claim], { turn: 20 })
  assert.equal(decision.kind, 'enter')
  assert.deepEqual(decision.messages[0].source.childIds, [runner.subagentId])
  await tick()
  assert.deepEqual(supervisionFor(h), [])
  h.end(runner.subagentId)
  h.turnEnd(20)
  await tick()
  assert.deepEqual(supervisionFor(h), [])
})
