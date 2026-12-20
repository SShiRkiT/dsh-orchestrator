import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseSessionGovernanceResult, parseToolCatalogResult } from '../lib/session-tools.js'
import { REPEAT_TOOL_REMINDER_SOURCE_KIND } from '../lib/supervise.js'
import { ROOT_RULES_SECTION, SCENARIO_ROUTING_SECTION } from '../lib/api.js'
import { allowGuard } from '../lib/gate.js'
import { HANDOFF_RECENCY_REMINDER } from '../lib/turn-control.js'
import {
  ROOT_RULES_REPLACEMENT, ROOT_RULES_RETIREMENT,
  SCENARIO_ROUTING_REPLACEMENT, SCENARIO_ROUTING_RETIREMENT,
} from '../lib/rules.js'
import { encodeRecordKey } from '../lib/state-store.js'
import { WriteScopeError } from '../lib/write-scope-tool.js'

/**
 * `lib/index.js` is the DSH plugin entry, and it imports three packages the host
 * supplies at runtime. Most assembly tests do not need those packages: stand-ins
 * let the real `apply` run and the real hook fire. The hook itself, `installGate`
 * and `isDelegatedChild` are the
 * production code; only the outer framework objects are fake.
 */
const dataUrl = (source) => 'data:text/javascript,' + encodeURIComponent(source)
// The catalog regression always checks the real entry through framework stand-ins.
// An installed Schema peer additionally exercises real parsing and its genuinely volatile fields.
const catalogSchemaEntry = new URL('../lib/index.js?catalog-schema', import.meta.url).href
let catalogSchemaPeerAvailable = false

const STUBS = {
  '@deepseek-ai/schemastery': `
    function chain(extra = {}) {
      const node = { ...extra }
      node.default = (value) => chain({ ...extra, defaultValue: value })
      node.volatile = () => chain({ ...extra, isVolatile: true })
      node.min = () => chain(extra)
      node.max = () => chain(extra)
      node.step = () => chain(extra)
      node.description = () => node
      node.describe = () => chain(extra)
      return node
    }
    const z = {
      boolean: () => chain(),
      string: () => chain(),
      number: () => chain(),
      array: (inner) => chain({ inner }),
      object: (fields) => chain({ fields }),
    }
    export default z
  `,
  '@deepseek-ai/dsh-tools': `
    export function defineTool(spec) { return spec }
  `,
  '@deepseek-ai/dsh-llm': `
    let seq = 0
    export function createUserMessage(input) {
      seq += 1
      return { id: 'stub-user-msg-' + seq, role: 'user', ...input }
    }
  `,
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/schemastery' && context.parentURL === catalogSchemaEntry) {
      try {
        const resolved = nextResolve(specifier, context)
        catalogSchemaPeerAvailable = true
        return resolved
      } catch (error) {
        if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
        return { url: dataUrl(STUBS[specifier]), shortCircuit: true }
      }
    }
    const stub = STUBS[specifier]
    if (stub !== undefined) return { url: dataUrl(stub), shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const mod = await import(new URL('../lib/index.js', import.meta.url).href)

/**
 * Every tool a host could register: the file/search/shell/web tools a main agent must not
 * touch, the native delegation tools, an MCP tool, and the `run_code` transport. The gate
 * hides all of them except the ones the whitelist names (and never `run_code`, which
 * `tools.restrict` refuses).
 */
const HOST_TOOLS = [
  'apply_patch',
  'bash',
  'create_goal',
  'decompress',
  'edit',
  'glob',
  'grep',
  'list_agents',
  'mcp__demo__ping',
  'ops_bash',
  'ops_read_files',
  'pwsh',
  'ralph',
  'read',
  'read_image',
  'run_code',
  'schedule_create',
  'search_context',
  'subagent',
  'update_goal',
  'web_fetch',
  'web_search',
  'workflow',
  ...mod.DEFAULT_ALLOWED_TOOLS,
]

/**
 * What `tools.definitions(scope)` hands back before the plugin wraps it: every name the
 * scope can see, global and scope-local alike. `run_code` is left out on purpose — a host
 * in native mode never lists the PTC transport, so the default surface models that; a test
 * that needs the PTC shape adds it explicitly.
 */
const SURFACE_TOOLS = HOST_TOOLS.filter((name) => name !== 'run_code')
const DISPATCH_TOOLS = ['delegate', 'orchestrate', 'delegate_status', 'worktree_manage']

/** The names one `definitions()` result carries. */
const namesOf = (list) => list.map((definition) => definition.name)

/** A minimal ctx: only the members `apply` touches, each recording what it got.
 *  `enabled` and the live `allowedTools` are mutable so a test can flip the switch or the
 *  whitelist after installation, the way a panel write does.
 */
function fakeCtx({
  enabled = true,
  allowed,
  agents,
  sessions,
  subagents,
  stateOf,
  snapshot,
  catalogNames,
  surface = SURFACE_TOOLS,
} = {}) {
  // The default surface is what a native-mode request sees; a test that names an explicit
  // catalog supplies exactly those registrations (used by the catalog publication tests).
  const knownNames = catalogNames ?? HOST_TOOLS
  const registryNames = catalogNames !== undefined ? catalogNames : surface
  const state = {
    enabled, allowed, worktreeIsolationEnabled: undefined, deleteWorktreeAfterMerge: undefined, readOnlyEnabled: false,
    allowedExternalCwdRoots: [],
    mainAgentCollaborationEnabled: false, childReusePolicy: 'adaptive', childIdleTimeoutMinutes: 5,
    delegateInheritContextEnabled: false, workerAgentPreset: '',
    workerProvider: '', workerModel: '', workerReasoningEffort: '',
    scenarioRoutingEnabled: false, scenarioRoutingEntries: [],
    autoRetryEnabled: true, autoRetryMaxAttempts: 2, workerFallbackEnabled: false,
    workerFallbackMode: 'manual', workerFallbackRoutes: [],
  }
  const tools = []
  // Modern DSH 0.3.0 registry: a scope-wide registration source plus the registered()
  // reference seam. Registered plugin tools replace their placeholder in the same slot.
  // A host keeps one raw definition per registration until it is explicitly replaced.
  // Reusing the placeholder here lets strict ToolStep.declares references be meaningful.
  const placeholders = new Map()
  const registryEntries = () => registryNames.map((name) => {
    const found = tools.find((tool) => tool.name === name)
    if (found !== undefined) return found
    if (!placeholders.has(name)) placeholders.set(name, { name })
    return placeholders.get(name)
  })
  const registry = {
    getAll: () => registryEntries(),
    get: (name) => registryEntries().find((tool) => tool.name === name),
  }
  const handlers = new Map()
  // The options each subscription was made with: a lifecycle edge of a child is dispatched
  // with the child's parent as carrier, so the retry listener has to be registered global.
  const handlerOptions = new Map()
  const effects = []
  const logs = { info: [], warn: [] }
  const emitted = []
  const ctx = {
    sessionProjections: { stateOf, snapshot },
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
      // The context-global catalog reads the known names; getAll(scope) is the one exit a
      // model request is built from. apply wraps the registration source, so a test reads
      // back exactly the declarations a main agent or a child would be offered.
      names: () => ({ known: new Set(knownNames) }),
      registrations: registry,
      registered: (name) => registry.get(name),
      getAll: (scope, ...args) => ctx.tools.registrations.getAll(scope, ...args),
      get: (name, scope) => ctx.tools.registrations.get(name, scope),
    },
    subagents: subagents ?? {},
    agents: agents ?? { get: () => undefined },
    sessions: sessions ?? { get: () => undefined, flush: async () => true },
    effect(fn, label) {
      const dispose = fn()
      effects.push({ label, dispose })
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    on(event, handler, options) {
      handlers.set(event, handler)
      handlerOptions.set(event, options)
    },
    logger: {
      info: (message) => logs.info.push(message),
      warn: (message) => logs.warn.push(message),
    },
    emit: (event, ...args) => emitted.push([event, ...args]),
  }
  const config = {
    enabled: { get: () => state.enabled },
    mainAgentCollaborationEnabled: { get: () => state.mainAgentCollaborationEnabled },
    childReusePolicy: { get: () => state.childReusePolicy },
    childIdleTimeoutMinutes: { get: () => state.childIdleTimeoutMinutes },
    worktreeIsolationEnabled: { get: () => state.worktreeIsolationEnabled },
    deleteWorktreeAfterMerge: { get: () => state.deleteWorktreeAfterMerge },
    readOnlyEnabled: { get: () => state.readOnlyEnabled },
    delegateInheritContextEnabled: { get: () => state.delegateInheritContextEnabled },
    allowedTools: { get: () => state.allowed },
    allowedExternalCwdRoots: { get: () => state.allowedExternalCwdRoots },
    workerProvider: { get: () => state.workerProvider },
    workerModel: { get: () => state.workerModel },
    workerReasoningEffort: { get: () => state.workerReasoningEffort },
    workerAgentPreset: { get: () => state.workerAgentPreset },
    scenarioRoutingEnabled: { get: () => state.scenarioRoutingEnabled },
    scenarioRoutingEntries: { get: () => state.scenarioRoutingEntries },
    autoRetryEnabled: { get: () => state.autoRetryEnabled },
    autoRetryMaxAttempts: { get: () => state.autoRetryMaxAttempts },
    workerFallbackEnabled: { get: () => state.workerFallbackEnabled },
    workerFallbackMode: { get: () => state.workerFallbackMode },
    workerFallbackRoutes: { get: () => state.workerFallbackRoutes },
    superviseEnabled: { get: () => true },
    superviseIntervalSeconds: { get: () => 600 },
    superviseMaxNoticesPerChild: { get: () => 3 },
    superviseUnlimited: { get: () => false },
    superviseNotifyOnNoProgress: { get: () => false },
  }
  return {
    ctx,
    config,
    state,
    tools,
    handlers,
    handlerOptions,
    effects,
    logs,
    emitted,
    catalogNames: knownNames,
  }
}

/**
 * A stand-in agent with its own tool registry. `restrict` only records calls — the plugin
 * is expected never to make one, which is what keeps `tools/change` quiet — and `guard`
 * hands back a disposer so the agent/disposed path is observable.
 */
function fakeAgent({ id = 'agent-1', depth, header = {} } = {}) {
  const restricted = []
  const guards = []
  const registered = []
  const agent = {
    id,
    options: { provider: 'p', model: 'm', ...(depth === undefined ? {} : { subagentDepth: depth }) },
    session: { header },
    ctx: {
      tools: {
        restrict({ deny }) {
          restricted.push(deny[0])
          return () => {}
        },
        guard(fn) {
          guards.push(fn)
          let live = true
          return () => {
            if (!live) return
            live = false
            const at = guards.indexOf(fn)
            if (at !== -1) guards.splice(at, 1)
          }
        },
        register(tool) {
          registered.push(tool)
          return () => {}
        },
      },
    },
  }
  return { agent, restricted, guards, registered }
}

/** Start the plugin and hand back its `agent/created` handler. */
function start(options, setup) {
  const harness = fakeCtx(options)
  // Tests of host-service wiring install the official services before apply, exactly as
  // the Loader does: the plugin reads them through ctx.get(...) or the ctx fallback.
  setup?.(harness)
  mod.apply(harness.ctx, harness.config)
  const created = harness.handlers.get('agent/created')
  assert.equal(typeof created, 'function', 'apply must subscribe to agent/created')
  return { ...harness, created }
}

/** Apply over the fake host with the minimal Typert seam so `orchestratorSession` is callable. */
function remoteHarness(options = {}) {
  const harness = fakeCtx(options)
  const services = new Map()
  harness.ctx.provide = (name, service) => {
    services.set(name, service)
    return () => services.delete(name)
  }
  harness.ctx.typert = { register: () => () => {} }
  mod.apply(harness.ctx, harness.config)
  return {
    ...harness, services, remote: services.get('orchestratorSession'),
    created: harness.handlers.get('agent/created'),
  }
}

test('a child with a persisted delegation depth is never gated', () => {
  // Regression: a cold-resumed child was gated as a main agent, losing every working
  // tool and keeping only delegate/orchestrate. Its depth lives in the session header.
  for (const { agent, restricted, guards } of [
    fakeAgent({ header: { delegationDepth: 1 } }),
    fakeAgent({ header: {}, depth: 1 }),
  ]) {
    const { created, ctx } = start()
    created({ agent, source: 'resume' })
    assert.deepEqual(restricted, [], 'a child triggers no restriction at all')
    assert.equal(guards.length, 0, 'no guard may be registered for a child')
    assert.equal(namesOf(ctx.tools.getAll(agent)).includes('read'), true, 'the child keeps its working tools')
  }
})

test('C6 cold restart: an affected root receives one orchestrator-restart-reconcile notice on its first valid pre-step', async (t) => {
  assert.equal(mod.RESTART_RECONCILE_SOURCE_KIND, 'orchestrator-restart-reconcile')
  const parentId = 'root-restart'
  const now = Date.now()
  const { harness: h } = storageHarness(t, {
    worktrees: [{ id: 'wt-restart-open', parentId, state: 'active', createdAt: now, updatedAt: now }],
  })
  await coldRestartDelay()
  assert.deepEqual(h.logs.warn.filter((line) => /恢复保护状态失败|state store|cannot open/.test(line)), [],
    'startup reconciliation must succeed for the seeded durable worktree')
  const root = fakeAgent({ id: parentId })
  await h.created({ agent: root.agent, source: 'resume' })

  const incoming = { id: 'restart-user-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续处理' }] }
  const frame = { agent: root.agent, turn: 1, step: 1, messages: [incoming], signal: new AbortController().signal }
  const first = await h.handlers.get('agent/pre-step')(frame, async () => ({ kind: 'enter', messages: frame.messages }))
  assert.equal(first.kind, 'enter')
  assert.equal(first.messages[0], incoming, 'the original user message stays first')
  const notices = first.messages.filter((message) => message?.source?.kind === mod.RESTART_RECONCILE_SOURCE_KIND)
  assert.equal(notices.length, 1, 'the affected root gets exactly one coordinated reminder')
  assert.equal(notices[0].role, 'user')
  assert.equal(notices[0].source.form, 'notice')
  assert.equal(notices[0].source.summary, '冷重启对账协同提醒')
  const text = notices[0].content.map((part) => part.text ?? '').join('\n')
  assert.match(text, /宿主或插件刚完成冷重启恢复/)
  assert.match(text, /当前会话受影响统计：未关闭工作树 1 个。/)
  assert.ok(text.includes('delegate_status(action: "query")'))
  assert.ok(text.includes('worktree_manage(action: "list")'))

  const secondFrame = {
    agent: root.agent, turn: 2, step: 1,
    messages: [{ id: 'restart-user-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '下一轮' }] }],
    signal: new AbortController().signal,
  }
  const second = await h.handlers.get('agent/pre-step')(secondFrame, async () => ({ kind: 'enter', messages: secondFrame.messages }))
  assert.equal(second.kind, 'enter')
  assert.equal(second.messages.filter((message) => message?.source?.kind === mod.RESTART_RECONCILE_SOURCE_KIND).length, 0,
    'the reminder is one-shot and does not repeat on the next valid step')
  assert.deepEqual(second.messages, secondFrame.messages)
})

test('C6 cold restart: a successful delegate_status query, summary or default action suppresses the reminder; failures and edit keep it pending', async (t) => {
  const cases = [
    { label: 'explicit query', action: 'query', mode: 'success', notices: 0 },
    { label: 'summary action', action: 'summary', mode: 'success', notices: 0 },
    { label: 'omitted action defaults to query', action: undefined, mode: 'success', notices: 0 },
    { label: 'failed query result', action: 'query', mode: 'failure', notices: 1 },
    { label: 'non-query edit action', action: 'edit', mode: 'other', notices: 1 },
  ]
  for (const [index, entry] of cases.entries()) {
    const parentId = `root-restart-query-${index}`
    const now = Date.now()
    const { harness: h } = storageHarness(t, {
      worktrees: [{ id: `wt-restart-query-${index}`, parentId, state: 'active', createdAt: now, updatedAt: now }],
    })
    await coldRestartDelay()
    const root = fakeAgent({ id: parentId })
    await h.created({ agent: root.agent, source: 'resume' })
    const exec = { agent: root.agent, signal: new AbortController().signal }
    const status = toolNamed(h, 'delegate_status')
    const args = entry.action === undefined ? {} : { action: entry.action }
    let result
    if (entry.mode === 'success') result = await status.execute(args, exec)
    else if (entry.mode === 'failure') result = { ...await status.execute({ action: 'query' }, exec), isError: true }
    else result = { kind: 'edit', details: { ok: true } }
    const call = { ...exec, name: 'delegate_status', arguments: args }
    h.handlers.get('tools/result')(call, result)

    const frame = {
      agent: root.agent, turn: 1, step: 1,
      messages: [{ id: `query-user-${index}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '查看状态' }] }],
      signal: new AbortController().signal,
    }
    const decision = await h.handlers.get('agent/pre-step')(frame, async () => ({ kind: 'enter', messages: frame.messages }))
    assert.equal(decision.kind, 'enter', entry.label)
    const notices = decision.messages.filter((message) => message?.source?.kind === mod.RESTART_RECONCILE_SOURCE_KIND)
    assert.equal(notices.length, entry.notices,
      `${entry.label}: expected ${entry.notices} coordinated reminder(s)`)
    if (entry.notices === 1) {
      assert.match(notices[0].content.map((part) => part.text ?? '').join('\n'), /未关闭工作树 1 个/)
    }
  }
})

test('C6 cold restart: dsh-session-auto-resume triggers the coordinated reminder only when managed state exists, and only once', async (t) => {
  const now = Date.now()
  const parentId = 'root-auto-resume'
  const settled = {
    childId: 'managed-settled-child', parentId, dispatchState: 'completed', stopReason: 'completed',
    label: 'settled task', readOnly: true, writeScope: [], startedAt: now - 1000, endedAt: now - 500,
    updatedAt: now - 500, attemptSeq: 1, runId: 'managed-run-1',
  }
  const { harness: h } = storageHarness(t, { delegates: [settled] })
  await coldRestartDelay()
  assert.deepEqual(h.logs.warn.filter((line) => /恢复保护状态失败|state store|cannot open/.test(line)), [],
    'the seeded terminal delegate hydrates without a startup error')
  const root = fakeAgent({ id: parentId })
  await h.created({ agent: root.agent, source: 'resume' })
  const autoResume = (suffix) => ({
    id: `dsh-auto-resume-${suffix}`, role: 'user', source: { kind: 'dsh-session-auto-resume' },
    content: [{ type: 'text', text: '继续之前未完成的任务' }],
  })
  const firstFrame = { agent: root.agent, turn: 1, step: 1, messages: [autoResume('first')], signal: new AbortController().signal }
  const first = await h.handlers.get('agent/pre-step')(firstFrame, async () => ({ kind: 'enter', messages: firstFrame.messages }))
  assert.equal(first.kind, 'enter')
  const notices = first.messages.filter((message) => message?.source?.kind === mod.RESTART_RECONCILE_SOURCE_KIND)
  assert.equal(notices.length, 1, 'a managed terminal delegate makes the auto-resume message eligible for the reminder')
  assert.equal(notices[0].role, 'user')
  assert.equal(notices[0].source.form, 'notice')
  const text = notices[0].content.map((part) => part.text ?? '').join('\n')
  assert.match(text, /宿主或插件刚完成冷重启恢复/)
  assert.ok(text.includes('delegate_status(action: "query")'))
  assert.equal(text.includes('当前会话受影响统计'), false, 'a settled terminal delegate alone is not an affected-parent statistic')

  const secondFrame = { agent: root.agent, turn: 2, step: 1, messages: [autoResume('second')], signal: new AbortController().signal }
  const second = await h.handlers.get('agent/pre-step')(secondFrame, async () => ({ kind: 'enter', messages: secondFrame.messages }))
  assert.equal(second.messages.filter((message) => message?.source?.kind === mod.RESTART_RECONCILE_SOURCE_KIND).length, 0,
    'a later auto-resume message does not repeat the coordinated reminder')

  // Without any managed delegate or worktree record there is nothing to coordinate.
  const { harness: bare } = storageHarness(t, {})
  await coldRestartDelay()
  const idleRoot = fakeAgent({ id: 'root-auto-resume-no-state' })
  await bare.created({ agent: idleRoot.agent, source: 'resume' })
  const bareFrame = { agent: idleRoot.agent, turn: 1, step: 1, messages: [autoResume('bare')], signal: new AbortController().signal }
  const bareDecision = await bare.handlers.get('agent/pre-step')(bareFrame, async () => ({ kind: 'enter', messages: bareFrame.messages }))
  assert.equal(bareDecision.messages.filter((message) => message?.source?.kind === mod.RESTART_RECONCILE_SOURCE_KIND).length, 0,
    'auto-resume without managed state must not produce a reminder')
})

test('a delegated child loses the delegation tools and keeps the native ones', () => {
  // Workers inherit the global table, so the surface drops the plugin's own pair — their
  // descriptions are written for a planner. The host's `subagent`, `workflow` and every
  // scope-local `ops_*` tool stay untouched: nothing is restricted.
  const { created, ctx } = start()
  const { agent, restricted, registered } = fakeAgent({ header: { delegationDepth: 1 } })
  created({ agent, source: 'resume' })
  const names = namesOf(ctx.tools.getAll(agent))
  assert.deepEqual(restricted, [], 'a child is masked by the surface, not by restrict')
  assert.deepEqual(registered, [], 'a child gets no scoped tool registration')
  assert.equal(names.includes('delegate'), false)
  assert.equal(names.includes('orchestrate'), false)
  for (const name of ['subagent', 'workflow', 'ops_bash', 'ops_read_files', 'read', 'edit']) {
    assert.equal(names.includes(name), true, name)
  }
})

test('a child is masked on its very first request, and no restriction is ever installed', () => {
  // The surface derives the deny list from the scope, so the first `preStep` assembly of a
  // new worker already lacks the pair: no window, no `tools/change`, no cache churn.
  const { created, ctx } = start()
  const { agent, restricted } = fakeAgent({ depth: 1 })
  created({ agent, source: 'create' })
  assert.equal(namesOf(ctx.tools.getAll(agent)).includes('delegate'), false)
  assert.equal(namesOf(ctx.tools.getAll(agent)).includes('orchestrate'), false)
  assert.deepEqual(restricted, [])
})

test('compact prompts: unrelated changes keep declarations stable; inheritance and read-only changes reproject', () => {
  const sections = []
  const { agent } = fakeAgent()
  const h = start({}, ({ ctx, state }) => {
    state.readOnlyEnabled = true
    ctx.systemPrompt = { section(def) { sections.push(def); return () => {} } }
  })
  const names = ['delegate', 'orchestrate', 'delegate_status']
  const snapshot = () => {
    const declarations = h.ctx.tools.getAll(agent)
    return names.map((name) => declarations.find((entry) => entry.name === name))
  }
  const root = () => sections.find(({ name }) => name === ROOT_RULES_SECTION).text({ agent })
  const initial = snapshot()
  const policy = root()
  const guidance = names.map((name) => h.ctx.tools.registered(name, agent).guidance)
  Object.assign(h.state, {
    childIdleTimeoutMinutes: 43, workerProvider: 'test-route', workerModel: 'other-worker',
    scenarioRoutingEnabled: true, scenarioRoutingEntries: [{ scenario: '审计', provider: 'audit', model: 'test' }],
  })
  assert.equal(root(), policy)
  snapshot().forEach((tool, i) => assert.strictEqual(tool, initial[i]))
  h.state.delegateInheritContextEnabled = true
  const inherited = snapshot()
  assert.notStrictEqual(inherited[0], initial[0])
  assert.notEqual(inherited[0].description, initial[0].description)
  assert.strictEqual(inherited[1], initial[1])
  assert.strictEqual(inherited[2], initial[2])
  h.state.readOnlyEnabled = false
  const off = snapshot()
  for (const i of [0, 1]) {
    assert.notStrictEqual(off[i], inherited[i])
    assert.ok(Object.hasOwn(inherited[i].parameters.properties ?? inherited[i].parameters, 'readOnly'))
    assert.equal(Object.hasOwn(off[i].parameters.properties ?? off[i].parameters, 'readOnly'), false)
  }
  assert.match(root(), /readOnlyEnabled/)
  names.forEach((name, i) => assert.strictEqual(h.ctx.tools.registered(name, agent).guidance, guidance[i]))
})

test('compact prompts: the registered dispatch surface separates independent parallel delegate calls from repetitive multi-stage pipelines', () => {
  const { agent } = fakeAgent()
  const h = start({}, ({ ctx, state }) => {
    state.readOnlyEnabled = true
    ctx.systemPrompt = { section() { return () => {} } }
  })
  const declarations = h.ctx.tools.getAll(agent)
  const orchestrate = declarations.find((entry) => entry.name === 'orchestrate')
  const delegateGuidance = h.ctx.tools.registered('delegate', agent).guidance
  const orchestrateGuidance = h.ctx.tools.registered('orchestrate', agent).guidance
  assert.equal(delegateGuidance.section, 'tool:delegate')
  assert.equal(orchestrateGuidance.section, 'tool:orchestrate')
  assert.equal(delegateGuidance.text, '独立任务用 delegate；异构任务可同轮多次调用，并行派发。')
  assert.equal(orchestrateGuidance.text, '大量重复性操作用 orchestrate 做多阶段流水线派发。')
  assert.doesNotMatch(delegateGuidance.text + orchestrateGuidance.text + orchestrate.description, /同构批量|单项任务|单个任务/)
  assert.match(orchestrate.description, /^多阶段流水线：/)
  assert.match(orchestrate.description, /每个 item 独立顺序执行 stages/)
  assert.match(orchestrate.description, /无全局屏障/)
  assert.match(orchestrate.description, /失败项为 null，见 errors/)
  assert.match(orchestrate.description, /每项复用代理.*Git 隔离时每项一树/)
  assert.match(orchestrate.description, /后台返回 jobId 和 batchId，回执后可继续协调/)
  assert.equal(orchestrate.description.includes('大量重复性'), false, 'the selection rule is stated by guidance, not repeated in the description')
  assert.match(JSON.stringify(orchestrate.parameters), /单阶段即扇出/, 'a single-stage fan-out stays legal')
  assert.equal(h.ctx.tools.registered('delegate_status', agent).guidance.text, '需要核查交付证据或干预已有任务时用 delegate_status。')
})

test('compact prompts: measure the actual three declarations and the root channel together', (t) => {
  const sections = []
  const { agent } = fakeAgent()
  const h = start({}, ({ ctx, state }) => {
    state.readOnlyEnabled = true
    ctx.systemPrompt = { section(def) { sections.push(def); return () => {} } }
  })
  const names = ['delegate', 'orchestrate', 'delegate_status']
  const declarations = h.ctx.tools.getAll(agent)
  const root = sections.find(({ name }) => name === ROOT_RULES_SECTION).text({ agent, toolStep: { agent, declarations } })
  const size = (text) => [Array.from(text).length, Buffer.byteLength(text)]
  const rows = {}
  let editable = root, guidance = '', full = root
  for (const name of names) {
    const tool = declarations.find((entry) => entry.name === name)
    const { description, parameters } = tool
    const text = h.ctx.tools.registered(name, agent).guidance.text
    let fields = ''
    const schema = JSON.stringify({ name, description, parameters }, (key, value) => {
      if (key === 'description' && typeof value === 'string' && value !== description) fields += value
      return value
    })
    rows[name] = { schema: size(schema), description: size(description), fields: size(fields), guidance: size(text) }
    editable += description + fields + text
    guidance += text
    full += schema + text
  }
  t.diagnostic(JSON.stringify({ ...rows, root: size(root), guidance: size(guidance), editable: size(editable), full: size(full) }))
  assert.ok(size(editable)[0] <= 2500, `editable text: ${size(editable)[0]}`)
  assert.ok(size(guidance)[0] <= 180)
  assert.ok(size(full)[0] <= 5200)
  // The clarified selection copy must stay inside both the original budgets above and
  // these tighter ceilings, so later edits cannot silently regrow the always-on prompt.
  assert.match(h.ctx.tools.registered('delegate', agent).guidance.text, /^独立任务用 delegate；异构任务可同轮多次调用，并行派发。$/)
  assert.match(h.ctx.tools.registered('orchestrate', agent).guidance.text, /^大量重复性操作用 orchestrate 做多阶段流水线派发。$/)
  assert.ok(size(guidance)[0] <= 100, `tightened guidance: ${size(guidance)[0]}`)
  assert.ok(size(editable)[0] <= 2200, `tightened editable text: ${size(editable)[0]}`)
  assert.ok(size(full)[0] <= 5000, `tightened total: ${size(full)[0]}`)
})

test('compact prompts: one shared policy for native, PTC, context-only and bare registries', () => {
  for (const channel of ['section', 'context', 'bare']) {
    const hooks = []
    const { agent } = fakeAgent()
    const h = start({ surface: [...SURFACE_TOOLS, 'run_code'] }, ({ ctx, state }) => {
      state.readOnlyEnabled = true
      if (channel !== 'bare') ctx.systemPrompt = { [channel](def) { hooks.push(def); return () => {} } }
    })
    const render = (scope, ptc) => {
      const entries = h.ctx.tools.registrations.getAll(scope)
      const declarations = ptc ? entries.filter(({ name }) => name === 'run_code') : entries
      const text = hooks.map((def) => def.text({ agent: scope, toolStep: { agent: scope, declarations } })).join('')
      const prompts = entries.map(({ name, description, parameters }) => [description, JSON.stringify(parameters), h.ctx.tools.registered(name, scope)?.guidance?.text].join('')).join('')
      return text + prompts
    }
    for (const allowed of [['delegate'], ['orchestrate'], ['delegate_status'], mod.DEFAULT_ALLOWED_TOOLS, []]) {
      h.state.allowed = allowed
      for (const ptc of [false, true]) {
        const all = render(agent, ptc)
        if (channel === 'bare' && !allowed.length) continue
        for (const clause of [/主代理仅规划/g, /非 OS ACL/g, /DSH 管理权限与审批/g, /勿轮询/g]) {
          assert.equal(all.match(clause)?.length, 1, `${channel} ${allowed} ${ptc} ${clause}`)
        }
        if (allowed.includes('delegate') || allowed.includes('orchestrate')) {
          for (const clause of [/inherit 继承主代理预设/g, /cwd 相对当前目录/g, /无物理只读保护/g, /provider\/model 成对/g]) {
            assert.equal(all.match(clause)?.length, 1, `${channel} ${allowed} ${ptc} ${clause}`)
          }
        }
        if (allowed.includes('delegate')) assert.match(all, /成功交接后立即结束本回合/)
        if (allowed.includes('orchestrate')) assert.match(all, /回执后可继续协调/)
        if (allowed.includes('delegate_status')) {
          assert.equal(all.match(/nextOffset/g)?.length, 1)
          assert.match(all, /nextOffset.*null/)
          assert.match(all, /勿重做/)
        } else assert.doesNotMatch(all, /delegate_status/)
      }
    }
    h.state.allowed = mod.DEFAULT_ALLOWED_TOOLS
    assert.doesNotMatch(render(fakeAgent({ depth: 1 }).agent, false), /非 OS ACL|主代理仅规划/)
    h.state.enabled = false
    assert.doesNotMatch(render(agent, true), /非 OS ACL|主代理仅规划/)
  }
})

test('a bare host exposes one scoped rule without per-agent registration', () => {
  const { created, ctx } = start()
  const { agent, registered } = fakeAgent()
  created({ agent, source: 'create' })
  assert.deepEqual(registered, [], 'the global pair is enough for a main agent')
  const delegate = ctx.tools.get('delegate', agent)
  const orchestrate = ctx.tools.get('orchestrate', agent)
  assert.match(delegate.description, /^主代理仅规划/)
  assert.doesNotMatch(orchestrate.description, /主代理/)
  assert.equal(orchestrate.description.includes(mod.DEFAULT_ALLOWED_TOOLS.join(', ')), false)
  assert.equal(orchestrate.description.includes('子代理无收尾中断'), false)
})

test('a panel write reaches the next request without a re-mask or a new registration', () => {
  const { created, ctx, state, tools } = start()
  const delegated = tools.length
  const main = fakeAgent()
  created({ agent: main.agent, source: 'create' })
  assert.deepEqual(namesOf(ctx.tools.getAll(main.agent)), mod.DEFAULT_ALLOWED_TOOLS)
  assert.deepEqual(main.restricted, [], 'the surface needs no restriction')

  state.allowed = [...mod.DEFAULT_ALLOWED_TOOLS, 'read']
  assert.equal(namesOf(ctx.tools.getAll(main.agent)).includes('read'), true)
  state.allowed = mod.DEFAULT_ALLOWED_TOOLS
  assert.equal(namesOf(ctx.tools.getAll(main.agent)).includes('read'), false)
  assert.equal(tools.length, delegated, 'a whitelist change registers nothing')
  assert.deepEqual(main.restricted, [], 'and still restricts nothing')
})

test('a main agent is guarded, and the surface carries only the shipped whitelist', () => {
  const { created, ctx } = start()
  const { agent, restricted, guards } = fakeAgent()
  created({ agent, source: 'create' })
  // No mask any more: every name the whitelist leaves out is filtered at definitions(),
  // own-scope tools such as `ops_bash` and the native `subagent` included.
  assert.deepEqual(restricted, [])
  assert.equal(guards.length, 1)
  assert.deepEqual(namesOf(ctx.tools.getAll(agent)), mod.DEFAULT_ALLOWED_TOOLS)
  for (const name of ['read', 'edit', 'ops_bash', 'ops_read_files', 'subagent', 'workflow']) {
    assert.equal(namesOf(ctx.tools.getAll(agent)).includes(name), false, name)
  }
  for (const name of mod.DEFAULT_ALLOWED_TOOLS) assert.equal(guards[0]({ name }), undefined, name)
  assert.match(guards[0]({ name: 'edit' }), /"edit" is not available to the main agent/)
  assert.match(guards[0]({ name: 'subagent' }), /"subagent" is not available to the main agent/)
})

test('the shipped whitelist contains ten planning, worktree and acceptance tools, and every other name is refused', () => {
  const shipped = mod.DEFAULT_ALLOWED_TOOLS
  assert.equal(shipped.length, 10)
  for (const name of [
    'delegate',
    'delegate_status',
    'worktree_manage',
    'enter_worktree',
    'exit_worktree',
    'orchestrate',
    'send_message',
    'interrupt_agent',
    'todo_write',
    'ask_user_question',
  ]) {
    assert.equal(shipped.includes(name), true, name)
    assert.equal(allowGuard(shipped)({ name }), undefined, name)
  }
  const worktreeManageIndex = shipped.indexOf('worktree_manage')
  const enterIndex = shipped.indexOf('enter_worktree')
  const exitIndex = shipped.indexOf('exit_worktree')
  assert.ok(enterIndex > worktreeManageIndex, 'enter_worktree follows the review tool')
  assert.equal(exitIndex, enterIndex + 1, 'enter_worktree and exit_worktree are an adjacent pair')
  for (const name of [
    'compress',
    'read',
    'edit',
    'write',
    'apply_patch',
    'grep',
    'glob',
    'bash',
    'pwsh',
    'ops_bash',
    'web_fetch',
    'web_search',
    'subagent',
    'workflow',
    'ralph',
    'decompress',
    'session_search',
    'session_trace',
    'session_event_search',
    'session_event_read',
    'session_event_trace',
    'search_context',
    'acp_status',
    'mcp_custom_tool',
    // `wait_agent` is a host tool the default whitelist deliberately leaves out: a main
    // agent must not block on a wait, it dispatches and is woken by the completion notice.
    'wait_agent',
  ]) {
    assert.equal(shipped.includes(name), false, name)
    assert.match(allowGuard(shipped)({ name }), /is not available to the main agent/, name)
  }
  assert.equal(shipped.includes('wait_agent'), false)

  const { created, ctx } = start()
  const { agent, guards } = fakeAgent()
  created({ agent, source: 'create' })
  const names = namesOf(ctx.tools.getAll(agent))
  assert.equal(names.includes('compress'), false, 'compress requires an explicit whitelist entry')
  for (const name of ['ops_bash', 'read', 'compress', 'decompress']) {
    assert.match(guards[0]({ name }), /is not available to the main agent/, name)
  }
  assert.equal(guards[0]({ name: 'delegate' }), undefined)
})

test('host manages external paths without a second plugin access list', () => {
  assert.equal(mod.Config.fields.allowedExternalCwdRoots, undefined)
})

test('index wiring: live workingDirectory overrides a stale header for delegate shared cwd and collaboration lease checks', async (t) => {
  const root = temporaryTree(t, 'dsh-index-live-delegate-')
  const workspace = path.join(root, 'workspace')
  const stale = path.join(root, 'stale')
  fs.mkdirSync(workspace); fs.mkdirSync(stale)
  const specs = []
  const h = start({ subagents: {
    resolveMaxDepth: () => 1,
    async startActivation(spec) { specs.push(spec); return { childId: 'live-delegate-child' } },
  } })
  const lookups = []
  h.ctx.workingDirectory = { get(session) { lookups.push(session); return `  ${workspace}  ` } }
  const exec = staleHeaderExec('root-live-delegate', stale)
  const result = await toolNamed(h, 'delegate').execute({ ...isolatedClaim, isolation: 'shared', cwd: 'nested', writeScope: ['out.txt'] }, exec)
  assert.equal(specs.length, 1)
  assert.ok(lookups.length >= 1)
  assert.ok(lookups.every((session) => session === exec.agent.session), 'the live service receives the calling session')
  assert.equal(path.resolve(specs[0].cwd), path.join(workspace, 'nested'), 'activation cwd uses the live directory, not header.cwd')
  assert.equal(path.resolve(result.writeScope.scope[0]), path.join(workspace, 'nested', 'out.txt'))
  assert.equal(specs[0].cwd.includes(stale), false)

  // The collaboration precheck resolves the relative edit against the same live directory,
  // sees the held lease there, and refuses the main agent's direct write.
  h.state.mainAgentCollaborationEnabled = true
  let nextCalled = false
  const decision = await h.handlers.get('tools/pre-execute')(
    { ...exec, name: 'edit', arguments: { file_path: 'nested/out.txt' } },
    async () => { nextCalled = true; return { kind: 'continue' } },
  )
  assert.equal(nextCalled, true)
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /协同写入与子代理写租约冲突|写租约/)
})

for (const mode of ['service', 'missing', 'lookup-error', 'start-error']) {
  test(`optional jobs: ${mode} never reads an uninjected ctx.jobs`, async (t) => {
    const cwd = temporaryTree(t, 'dsh-optional-jobs-')
    let starts = 0, activations = 0, lookups = 0, reads = 0
    let done
    const service = {
      start(spec) {
        starts++
        if (mode === 'start-error') throw new Error('job start failed')
        const id = 'official-job'
        done = spec.run({ id, append() {}, updateProgress() {} }).done
        return id
      },
      kill() {},
    }
    const h = start({ subagents: {
      resolveMaxDepth: () => 1,
      async startActivation() {
        activations++
        return {
          childId: 'worker', result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    } }, ({ ctx }) => {
      Object.defineProperty(ctx, 'jobs', { get() {
        reads++
        throw new Error('cannot get property "jobs" without inject')
      } })
      ctx.get = (name) => {
        if (name !== 'jobs') return undefined
        lookups++
        if (mode === 'lookup-error') throw new Error('job lookup failed')
        return mode === 'missing' ? undefined : service
      }
    })
    const exec = staleHeaderExec('jobs-root', cwd)
    const call = () => toolNamed(h, 'orchestrate').execute({
      isolation: 'shared', provider: 'p', model: 'm', writeScope: ['out.txt'],
      items: [1], stages: [{ name: 's', prompt: 'p' }],
    }, exec)
    if (mode.endsWith('-error')) {
      await assert.rejects(call, mode === 'lookup-error' ? /job lookup failed/ : /job start failed/)
      assert.equal(activations, 0)
    } else {
      const result = await call()
      if (mode === 'service') {
        assert.equal(result.background, true)
        assert.equal(result.jobId, 'official-job')
        await done
      } else {
        assert.equal(result.details.backgroundDegraded.code, 'jobs-unavailable')
        assert.equal(result.agentsStarted, 1)
      }
      assert.equal(activations, 1)
      const batchId = result.background ? result.batchId : result.details.batchId
      assert.ok(batchId)
      const page = await toolNamed(h, 'delegate_status').execute({ action: 'result', batchId }, exec)
      assert.equal(page.details.batchId, batchId)
      assert.match(page.details.text, /ok/)
    }
    assert.equal(reads, 0)
    assert.equal(lookups, 1)
    assert.equal(starts, mode === 'service' || mode === 'start-error' ? 1 : 0)
  })
}

test('index wiring: live workingDirectory overrides a stale header for the orchestrate shared batch scope', async (t) => {
  const root = temporaryTree(t, 'dsh-index-live-orchestrate-')
  const workspace = path.join(root, 'workspace')
  const stale = path.join(root, 'stale')
  fs.mkdirSync(workspace); fs.mkdirSync(stale)
  const specs = []
  const h = start({ subagents: {
    resolveMaxDepth: () => 1,
    async startActivation(spec) {
      specs.push(spec)
      return {
        childId: `live-batch-child-${specs.length}`,
        result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }),
        dispose: async () => {},
      }
    },
  } })
  const lookups = []
  h.ctx.workingDirectory = { get(session) { lookups.push(session); return `  ${workspace}  ` } }
  const exec = staleHeaderExec('root-live-orchestrate', stale)
  const result = await toolNamed(h, 'orchestrate').execute({
    isolation: 'shared', provider: 'p', model: 'm', cwd: 'nested', writeScope: ['out.txt'],
    items: [1], stages: [{ name: 's', prompt: 'p' }],
  }, exec)
  assert.equal(result.agentsStarted, 1)
  assert.equal(specs.length, 1)
  assert.ok(lookups.length >= 1)
  assert.ok(lookups.every((session) => session === exec.agent.session))
  const prompt = specs[0].prompt.map((part) => part.text ?? '').join('\n')
  const fold = (value) => value.replace(/\\/g, '/').toLowerCase()
  assert.ok(prompt.includes('本批次的写作用域'), 'worker prompt carries the leased scope')
  assert.ok(fold(prompt).includes(fold(path.join(workspace, 'nested', 'out.txt'))), 'scope comes from the live directory')
  assert.equal(fold(prompt).includes(fold(stale)), false, 'the stale header never defines the leased scope')
})

test('index wiring: worktree_manage prune resolves the live working directory before a stale header', async (t) => {
  const root = temporaryTree(t, 'dsh-index-live-manage-')
  const stale = path.join(root, 'stale')
  fs.mkdirSync(stale)
  const h = start()
  const lookups = []
  h.ctx.workingDirectory = { get(session) { lookups.push(session); return `  ${process.cwd()}  ` } }
  const exec = staleHeaderExec('root-live-manage', stale)
  const result = await toolNamed(h, 'worktree_manage').execute({ action: 'prune', dryRun: true }, exec)
  assert.ok(lookups.length >= 1)
  assert.ok(lookups.every((session) => session === exec.agent.session))
  assert.equal(result.details.action, 'prune')
  assert.notEqual(result.details.code, 'not-git-repo', 'the stale non-git header must not win over the live repo directory')
  if (result.details.ok === true) {
    assert.equal(result.details.dryRun, true)
    assert.equal(
      path.resolve(result.details.repoRoot).toLowerCase(),
      path.resolve(fs.realpathSync.native(process.cwd())).toLowerCase(),
    )
    assert.equal(Array.isArray(result.details.orphans), true)
  } else {
    // This sandbox forbids child-process Git from the test runner (spawnSync git EPERM).
    // The attempt itself proves the live directory was probed; the stale directory would
    // have produced not-git-repo without ever spawning Git.
    assert.equal(result.details.code, 'worktree-prune-failed')
    assert.match(String(result.details.message), /EPERM|EACCES|spawn/i)
  }
})

test('a resumed agent with a parentSession but no depth is gated and warns', () => {
  const { created, ctx, logs } = start()
  const { agent, restricted, guards } = fakeAgent({ id: 'cold-child', header: { parentSession: 'root-session' } })
  created({ agent, source: 'resume' })
  assert.deepEqual(restricted, [], 'the surface replaces the old mask entirely')
  assert.deepEqual(namesOf(ctx.tools.getAll(agent)), mod.DEFAULT_ALLOWED_TOOLS)
  assert.equal(guards.length, 1)
  assert.equal(logs.warn.length, 1)
  assert.match(logs.warn[0], /cold-child/)
  assert.match(logs.warn[0], /parentSession but no delegation depth/)
  // The warning must not leak the conversation itself.
  assert.equal(logs.warn[0].includes('root-session'), false)
})

test('the warning fires only for a resume that fell through the depth test', () => {
  // A normal creation is not a resume, and a resumed child does have a depth.
  const fresh = start()
  fresh.created({ agent: fakeAgent({ header: { parentSession: 'root' } }).agent, source: 'create' })
  assert.equal(fresh.logs.warn.length, 0)

  const resumedChild = start()
  resumedChild.created({ agent: fakeAgent({ header: { parentSession: 'root', delegationDepth: 1 } }).agent, source: 'resume' })
  assert.equal(resumedChild.logs.warn.length, 0)
})

test('the switch being off still installs the guard and restores host tools without dispatch or governance tools', () => {
  // The gate is installed even while dispatch mode is off, so flipping the switch on
  // in an open conversation takes effect without a restart; the info log follows the switch.
  const { created, ctx, state, logs, tools } = start({ enabled: false })
  const { agent, restricted, guards } = fakeAgent()
  const expectedOff = SURFACE_TOOLS.filter((name) => !DISPATCH_TOOLS.includes(name))
  const delegate = tools.find((tool) => tool.name === 'delegate')
  const orchestrate = tools.find((tool) => tool.name === 'orchestrate')
  created({ agent, source: 'create' })
  assert.deepEqual(restricted, [])
  assert.equal(guards.length, 1)
  assert.deepEqual(namesOf(ctx.tools.getAll(agent)), expectedOff, 'off restores host tools and hides dispatch and governance tools')
  assert.equal(delegate.description.includes('主代理仅规划'), false)
  assert.equal(orchestrate.description.includes('主代理规则同 delegate'), false)
  assert.equal(guards[0]({ name: 'edit' }), undefined)
  assert.match(guards[0]({ name: 'delegate' }), /"delegate" is disabled while dispatch mode is off/)
  assert.equal(logs.info.length, 0)
  assert.equal(logs.warn.length, 0)

  // Turning it on filters the next request even though nothing was re-installed.
  state.enabled = true
  assert.deepEqual(namesOf(ctx.tools.getAll(agent)), mod.DEFAULT_ALLOWED_TOOLS)
  assert.match(ctx.tools.get('delegate', agent).description, /^主代理仅规划/)
  assert.doesNotMatch(ctx.tools.get('orchestrate', agent).description, /主代理/)
  assert.deepEqual(restricted, [], 'still no restriction')
})

test('a whitelist written in the panel reaches an open conversation, live', () => {
  // The whitelist is read per call, so a panel write lands in a conversation that was
  // already open: checking `read` lets it through at once, unchecking `delegate` blocks it.
  const { created, state } = start()
  const { agent, guards } = fakeAgent()
  created({ agent, source: 'create' })
  assert.match(guards[0]({ name: 'read' }), /not available to the main agent/)
  assert.equal(guards[0]({ name: 'delegate' }), undefined)

  state.allowed = [...mod.DEFAULT_ALLOWED_TOOLS, 'read']
  assert.equal(guards[0]({ name: 'read' }), undefined)

  state.allowed = mod.DEFAULT_ALLOWED_TOOLS.filter((name) => name !== 'delegate')
  assert.match(guards[0]({ name: 'delegate' }), /"delegate" is not available to the main agent/)
  assert.equal(guards[0]({ name: 'orchestrate' }), undefined)

  // Unchecking every box disables every tool: an empty whitelist is not "use the default".
  state.allowed = []
  for (const name of ['delegate', 'orchestrate', 'compress', 'read']) {
    assert.match(guards[0]({ name }), /is not available to the main agent/, name)
  }
})

test('the rule never enumerates the live whitelist, for the default or a long custom list', () => {
  const sections = []
  const { ctx, state } = start({}, (h) => {
    h.ctx.systemPrompt = { section(def) { sections.push(def); return () => {} } }
  })
  const { agent } = fakeAgent()
  const rule = () => sections.find(({ name }) => name === ROOT_RULES_SECTION).text({ agent })
  const delegate = ctx.tools.get('delegate', agent)
  const orchestrate = ctx.tools.get('orchestrate', agent)
  const canary = 'canary_whitelist_tool_4d2e'
  const longList = [...mod.DEFAULT_ALLOWED_TOOLS, 'read', 'edit', 'glob', 'grep', canary]

  assert.equal(delegate.description.includes(mod.DEFAULT_ALLOWED_TOOLS.join(', ')), false)
  state.allowed = longList
  assert.equal(delegate.description.includes(canary), false)
  assert.equal(delegate.description.includes(longList.join(', ')), false)
  assert.equal(orchestrate.description.includes(canary), false)

  assert.doesNotMatch(rule(), new RegExp(canary))
  assert.ok(!rule().includes(longList.join(', ')))
  state.allowed = ['delegate', 'delegate_status']
  assert.match(rule(), /delegate_status\(edit\) 更新/)
  state.allowed = ['delegate']
  assert.doesNotMatch(rule(), /delegate_status\(edit\) 更新/)
  assert.match(rule(), /须评审后显式合回或丢弃/)
  assert.equal(ctx.tools.get('delegate', agent), delegate)
  state.allowed = []
  assert.match(rule(), /当前主代理无可用工具（白名单为空）。/)
  assert.doesNotMatch(rule(), /主代理白名单/)
})
/** Only the members supervision adapters use, with recording friendly defaults. */
function fakeSupervisionHost({ parents = new Map(), sessions = new Map(), stateOf, flush } = {}) {
  const logs = []
  const ctx = {
    agents: { get: (id) => parents.get(id) },
    sessions: {
      get: (id) => sessions.get(id),
      flush: flush ?? (async () => true),
    },
    sessionProjections: { stateOf },
    logger: { warn: (message) => logs.push(message) },
  }
  return { ctx, logs, parents, sessions }
}

test('apply installs a 5000 ms supervision timer and clears it when the effect unloads', () => {
  const timers = []
  const cleared = []
  const realSet = globalThis.setInterval
  const realClear = globalThis.clearInterval
  globalThis.setInterval = (fn, ms) => {
    const handle = { fn, ms, unref() {} }
    timers.push(handle)
    return handle
  }
  globalThis.clearInterval = (handle) => cleared.push(handle)
  try {
    const harness = start()
    // The scan period is fixed: a tick only compares clocks unless a child is due.
    assert.equal(timers.length, 1)
    assert.equal(timers[0].ms, 5000)
    const timerEffect = harness.effects.find(({ label }) => label === 'orchestrator: supervision timer')
    assert.ok(timerEffect, 'the timer must be owned by an effect')
    timerEffect.dispose()
    assert.deepEqual(cleared, [timers[0]])
  } finally {
    globalThis.setInterval = realSet
    globalThis.clearInterval = realClear
  }
})

test('onStarted tracks the child and forgets it once the receipt settles', async () => {
  const tracked = []
  const forgotten = []
  const hooks = mod.createSupervisionHooks({
    track: (entry) => tracked.push(entry),
    forget: (childId) => forgotten.push(childId),
  })

  const result = Promise.resolve('done')
  hooks.onStarted({ id: 'parent-1' }, { childId: 'child-1', result }, { description: '慢活' })
  assert.equal(tracked.length, 1)
  assert.equal(tracked[0].childId, 'child-1')
  assert.equal(tracked[0].parentId, 'parent-1')
  assert.equal(tracked[0].label, '慢活')
  assert.ok(tracked[0].startedAt > 0)
  await result
  await Promise.resolve()
  assert.deepEqual(forgotten, ['child-1'])

  // A rejected receipt is handled silently, never as an unhandled rejection.
  const failed = Promise.reject(new Error('boom'))
  hooks.onStarted({ id: 'parent-1' }, { childId: 'child-2', result: failed }, { description: '失败' })
  await failed.catch(() => {})
  await Promise.resolve()
  assert.deepEqual(forgotten, ['child-1', 'child-2'])
})

/** The supervisor surface the hooks touch, with real add/remove semantics. */
function recordingSupervisor() {
  const entries = new Map()
  const tracked = []
  return {
    entries,
    tracked,
    track: (entry) => {
      tracked.push(entry)
      entries.set(entry.childId, entry)
    },
    forget: (childId) => entries.delete(childId),
    has: (childId) => entries.has(childId),
  }
}

test('a cold-resumed worker is tracked again with the log head as its baseline', async () => {
  // Regression: interrupt settles the receipt, the receipt forgets the child, and the
  // send_message cold resume created it again without registering it — supervision was
  // silently lost for the rest of that worker's life.
  const registry = recordingSupervisor()
  const hooks = mod.createSupervisionHooks(registry, { headSeq: (childId) => (childId === 'child-1' ? 42 : 0) })
  let settle
  const result = new Promise((resolve) => {
    settle = resolve
  })
  hooks.onStarted({ id: 'parent-1' }, { childId: 'child-1', result }, { description: '慢活' })
  assert.equal(registry.entries.size, 1)

  settle('done')
  await result
  await Promise.resolve()
  assert.equal(registry.entries.size, 0, 'the settled receipt releases the child')

  hooks.onResumed({ id: 'child-1', session: { header: { parentSession: 'parent-1', delegationDepth: 1 } } })
  const entry = registry.entries.get('child-1')
  assert.ok(entry, 'the resumed worker must be supervised again')
  assert.equal(entry.parentId, 'parent-1', 'the dispatch record names the real parent')
  assert.equal(entry.label, '慢活', 'the task description survives the interrupt')
  assert.equal(entry.resumed, true)
  assert.equal(entry.sinceSeq, 42, 'pre-interrupt history is not reported as new')
  assert.ok(entry.startedAt > 0)
})

test('a resumed agent this plugin never dispatched stays unsupervised', () => {
  const registry = recordingSupervisor()
  const hooks = mod.createSupervisionHooks(registry, { headSeq: () => 7 })
  // The host's own subagent tool also creates delegated children; they never entered
  // supervision, so a resume of one must not start a notice timer on it.
  hooks.onResumed({ id: 'host-child', session: { header: { parentSession: 'parent-1', delegationDepth: 1 } } })
  assert.equal(registry.entries.size, 0)
  assert.equal(registry.tracked.length, 0)
})

test('a repeated resume event does not restart the clock', () => {
  const registry = recordingSupervisor()
  const hooks = mod.createSupervisionHooks(registry, { headSeq: () => 5 })
  hooks.onStarted({ id: 'p' }, { childId: 'c', result: null }, { description: 'job' })
  registry.forget('c')
  hooks.onResumed({ id: 'c' })
  const first = registry.entries.get('c')
  const count = registry.tracked.length

  hooks.onResumed({ id: 'c' })
  assert.equal(registry.tracked.length, count, 'no second registration')
  assert.equal(registry.entries.get('c'), first, 'the deadline and budget are untouched')
})

test('an unreadable log head falls back to the zero baseline and still tracks', () => {
  const registry = recordingSupervisor()
  const hooks = mod.createSupervisionHooks(registry, {
    headSeq: () => {
      throw new Error('session log unavailable')
    },
  })
  hooks.onStarted({ id: 'p' }, { childId: 'c', result: null }, { description: 'job' })
  registry.forget('c')
  assert.doesNotThrow(() => hooks.onResumed({ id: 'c' }))
  assert.equal(registry.entries.get('c').sinceSeq, 0)
})

test('the dispatch memory is bounded, so a very old worker is not re-armed', async () => {
  const registry = recordingSupervisor()
  const hooks = mod.createSupervisionHooks(registry, { headSeq: () => 0 })
  const total = 129
  for (let index = 0; index < total; index += 1) {
    hooks.onStarted({ id: 'p' }, { childId: `child-${index}`, result: null }, { description: 'job' })
  }
  // Every registration is released, as a batch of finished receipts would leave them.
  registry.entries.clear()
  // The oldest dispatch record is evicted; the newest is still remembered.
  hooks.onResumed({ id: 'child-0' })
  assert.equal(registry.entries.has('child-0'), false)
  hooks.onResumed({ id: `child-${total - 1}` })
  assert.equal(registry.entries.has(`child-${total - 1}`), true)
})

test('headSeq reads the highest seq in the child log, and 0 when it cannot', () => {
  const parent = { id: 'p', session: { id: 's' } }
  const child = { id: 'c', log: [{ seq: 3, type: 'x' }, { seq: 9, type: 'y' }, { type: 'no-seq' }] }
  const host = fakeSupervisionHost({
    parents: new Map([['p', parent]]),
    sessions: new Map([['c', child]]),
  })
  const supervision = mod.createSupervision({ ctx: host.ctx, config: {} })
  assert.equal(supervision.headSeq('c'), 9)
  // The baseline is a cold-resume detail; an unreadable log must never throw into the hook.
  assert.equal(supervision.headSeq('gone'), 0)
  assert.doesNotThrow(() => supervision.headSeq(undefined))
})

test('hasPendingNotice recognises its own source and tolerates a broken projection', () => {
  const parent = { id: 'p', session: { id: 's' } }
  const broken = fakeSupervisionHost({ parents: new Map([['p', parent]]) })
  const first = mod.createSupervision({ ctx: broken.ctx, config: {} })
  // The inbox state shape is not a public API: a failure is false, not a throw.
  assert.equal(first.hasPendingNotice('p'), false)
  assert.equal(first.hasPendingNotice('p'), false)
  assert.equal(broken.logs.filter((message) => /cannot read the parent inbox/.test(message)).length, 1)

  const good = fakeSupervisionHost({
    parents: new Map([['p', parent]]),
    stateOf: () => ({ 'next-turn': [{ source: { kind: mod.SUPERVISE_SOURCE_KIND } }], 'next-step': [] }),
  })
  const second = mod.createSupervision({ ctx: good.ctx, config: {} })
  assert.equal(second.hasPendingNotice('p'), true)

  const unrelated = fakeSupervisionHost({
    parents: new Map([['p', parent]]),
    stateOf: () => ({ 'next-turn': [{ source: { kind: 'schedule' } }], 'next-step': [] }),
  })
  assert.equal(mod.createSupervision({ ctx: unrelated.ctx, config: {} }).hasPendingNotice('p'), false)
})

test('deliver refuses an unknown parent and degrades safely when the llm import fails', async () => {
  const unknown = fakeSupervisionHost()
  const missing = mod.createSupervision({ ctx: unknown.ctx, config: {} })
  assert.equal(await missing.deliver('gone', 'text', ['child']), 'parent-gone')

  const parent = { id: 'p', session: {}, followup() {} }
  const host = fakeSupervisionHost({ parents: new Map([['p', parent]]) })
  let loads = 0
  const broken = mod.createSupervision({
    ctx: host.ctx,
    config: {},
    loadLlm: async () => {
      loads += 1
      throw new Error('package unavailable')
    },
  })
  // A missing host package must not throw, must not be retried every tick, and must
  // not consume the child's notice budget (the supervisor warns and reschedules).
  assert.equal(await broken.deliver('p', 'text', ['child']), 'unavailable')
  assert.equal(await broken.deliver('p', 'text', ['child']), 'unavailable')
  assert.equal(loads, 1)
  assert.equal(host.logs.filter((message) => /cannot load @deepseek-ai\/dsh-llm/.test(message)).length, 1)
})

test('deliver queues exactly one notice with followup, never steer', async () => {
  const calls = { followup: [], steer: 0, flush: [] }
  const parent = {
    id: 'p',
    session: { id: 'parent-session' },
    followup: (message) => calls.followup.push(message),
    steer: () => {
      calls.steer += 1
    },
  }
  const host = fakeSupervisionHost({
    parents: new Map([['p', parent]]),
    flush: async (session) => {
      calls.flush.push(session)
      return true
    },
  })
  host.parents.set('child-1', {})
  host.parents.set('child-2', {})
  const { deliver, supervisor } = mod.createSupervision({
    ctx: host.ctx,
    config: {},
    loadLlm: async () => ({ createUserMessage: (input) => input }),
  })
  for (const childId of ['child-1', 'child-2']) supervisor.track({ childId, parentId: 'p' })
  assert.equal(await deliver('p', '巡检正文', ['child-1', 'child-2']), 'queued')
  assert.equal(calls.followup.length, 1)
  assert.equal(calls.steer, 0)
  assert.equal(calls.followup[0].content[0].text, '巡检正文')
  assert.deepEqual(calls.followup[0].source, {
    kind: mod.SUPERVISE_SOURCE_KIND,
    form: 'notice',
    senderSessionId: 'child-1',
    childIds: ['child-1', 'child-2'],
  })
  assert.equal(calls.flush.length, 1)
})

test('liveConfig reads superviseUnlimited on every tick, so the panel switch applies at once', async () => {
  const state = { unlimited: false, max: 0 }
  const config = {
    superviseEnabled: { get: () => true },
    superviseIntervalSeconds: { get: () => 600 },
    superviseMaxNoticesPerChild: { get: () => state.max },
    superviseNotifyOnNoProgress: { get: () => false },
    superviseUnlimited: { get: () => state.unlimited },
  }
  const queued = []
  const parent = { id: 'p', session: { id: 'parent-session' }, followup: (message) => queued.push(message) }
  const child = { id: 'child-1', log: [] }
  const host = fakeSupervisionHost({
    parents: new Map([
      ['p', parent],
      ['child-1', child],
    ]),
    sessions: new Map([['child-1', child]]),
  })
  const supervision = mod.createSupervision({
    ctx: host.ctx,
    config,
    loadLlm: async () => ({ createUserMessage: (input) => input }),
  })
  const base = Date.now()
  supervision.supervisor.track({
    childId: 'child-1',
    parentId: 'p',
    label: '慢活',
    startedAt: base - 11 * 60_000,
  })

  // A zero budget with the unlimited switch off is "supervision off": nothing is sent,
  // but the running child stays registered.
  await supervision.supervisor.tick(base)
  assert.equal(queued.length, 0)
  assert.equal(supervision.supervisor.size(), 1)

  // Flipping the switch on the live config is enough: no rebuild, no re-dispatch.
  state.unlimited = true
  await supervision.supervisor.tick(base + 600_000)
  assert.equal(queued.length, 1)
  assert.match(queued[0].content[0].text, /第 1 次/)
  assert.equal(queued[0].content[0].text.includes('/0'), false)

  // Turning it back off restores the numeric budget, which is already spent.
  state.unlimited = false
  state.max = 1
  await supervision.supervisor.tick(base + 1_200_000)
  assert.equal(queued.length, 1)
  assert.equal(supervision.supervisor.size(), 1)
})

test('a panel write reaches every live main agent on its next request, not by re-masking', () => {
  const main = fakeAgent()
  const child = fakeAgent({ id: 'child-1', depth: 1 })
  // `agents.list()` returns every live agent; the catalog keeps only the roots, so the
  // delegated child (depth 1) must be filtered out by `isDelegatedChild`.
  const { created, ctx, state } = start({
    agents: { get: () => undefined, list: () => [main.agent, child.agent] },
  })
  created({ agent: main.agent, source: 'create' })
  created({ agent: child.agent, source: 'create' })
  assert.equal(namesOf(ctx.tools.getAll(main.agent)).includes('read'), false)
  assert.equal(
    namesOf(ctx.tools.getAll(child.agent)).includes('read'),
    true,
    'a child keeps its working tools',
  )

  // The panel checks `read`: allowedTools gains it and the next request sees it, live.
  state.allowed = [...mod.DEFAULT_ALLOWED_TOOLS, 'read']
  assert.equal(namesOf(ctx.tools.getAll(main.agent)).includes('read'), true)
  assert.equal(
    namesOf(ctx.tools.getAll(main.agent)).includes('ops_bash'),
    false,
    'every other name stays out',
  )
  assert.equal(
    namesOf(ctx.tools.getAll(child.agent)).includes('delegate'),
    false,
    'the child deny list never moves',
  )

  state.allowed = mod.DEFAULT_ALLOWED_TOOLS
  assert.equal(namesOf(ctx.tools.getAll(main.agent)).includes('read'), false)
  assert.deepEqual(main.restricted, [], 'no restriction was ever installed')
  assert.deepEqual(child.restricted, [])
})

test('the enable switch flips the surface and rules in the open session through the same live read', () => {
  const main = fakeAgent()
  const { created, ctx, handlers, state, tools } = start({
    agents: { get: () => undefined, list: () => [main.agent] },
  })
  const expectedOff = SURFACE_TOOLS.filter((name) => !DISPATCH_TOOLS.includes(name))
  const delegate = tools.find((tool) => tool.name === 'delegate')
  const orchestrate = tools.find((tool) => tool.name === 'orchestrate')
  created({ agent: main.agent, source: 'create' })
  const volatile = handlers.get('loader/volatile-update')
  assert.equal(typeof volatile, 'function', 'apply must subscribe to loader/volatile-update')
  assert.deepEqual(namesOf(ctx.tools.getAll(main.agent)), mod.DEFAULT_ALLOWED_TOOLS)
  assert.match(ctx.tools.get('delegate', main.agent).description, /^主代理仅规划/)
  assert.doesNotMatch(ctx.tools.get('orchestrate', main.agent).description, /主代理/)

  state.enabled = false
  volatile()
  assert.deepEqual(namesOf(ctx.tools.getAll(main.agent)), expectedOff, 'off restores host tools and hides dispatch and governance tools')
  assert.equal(delegate.description.includes('主代理仅规划'), false)
  assert.equal(orchestrate.description.includes('主代理规则同 delegate'), false)
  assert.equal(main.guards[0]({ name: 'edit' }), undefined, 'and lets regular host calls through')
  for (const name of DISPATCH_TOOLS) assert.match(main.guards[0]({ name }), /disabled while dispatch mode is off/, name)

  state.enabled = true
  volatile()
  assert.deepEqual(namesOf(ctx.tools.getAll(main.agent)), mod.DEFAULT_ALLOWED_TOOLS)
  assert.match(ctx.tools.get('delegate', main.agent).description, /^主代理仅规划/)
  assert.doesNotMatch(ctx.tools.get('orchestrate', main.agent).description, /主代理/)
  assert.match(main.guards[0]({ name: 'edit' }), /not available to the main agent/)
  assert.equal(main.guards[0]({ name: 'delegate' }), undefined)
})

test('CUA: only the live program on this root lends its permission to its private binding', async () => {
  const main = fakeAgent()
  const other = fakeAgent({ id: 'other' })
  const { created, ctx, handlers, state } = start({
    allowed: ['cua_run_code'], catalogNames: ['cua', 'cua_run_code', 'bash'],
  })
  for (const { agent } of [main, other]) created({ agent, source: 'create' })
  const execute = handlers.get('tools/execute')
  const guard = main.guards[0]
  const token = Symbol('dsh.tool.execution')
  const program = { agent: main.agent, name: 'cua_run_code', token }
  const nested = { agent: main.agent, name: 'cua', parent: { token } }
  const denied = /not available to the main agent/

  assert.deepEqual(namesOf(ctx.tools.getAll(main.agent)), ['cua_run_code'])
  assert.equal(guard(program), undefined)
  assert.match(guard(nested), denied)
  const result = await execute(program, async () => {
    await Promise.resolve()
    assert.equal(guard(nested), undefined)
    assert.match(guard({ ...nested, name: 'bash' }), denied)
    assert.match(guard({ ...nested, parent: undefined, arguments: { parent: { token } } }), denied)
    assert.match(guard({ ...nested, parent: { token: Symbol('dsh.tool.execution') } }), denied)
    assert.match(other.guards[0]({ ...nested, agent: other.agent }), denied)
    assert.match(guard({ ...nested, agent: other.agent }), denied)
    state.allowed = []
    assert.match(guard(program), denied)
    assert.match(guard(nested), denied, 'revocation takes effect within a running program')
    state.allowed = ['cua_run_code']
    return 'host result'
  })
  assert.equal(result, 'host result')
  assert.match(guard(nested), denied)
  state.enabled = false
  assert.equal(guard(nested), undefined)
})

test('CUA: ordinary PTC cannot lend access, concurrent transports clean up independently on error', async () => {
  const { agent, guards } = fakeAgent()
  const { created, handlers } = start({ allowed: ['run_code', 'cua_run_code'] })
  created({ agent, source: 'create' })
  const execute = handlers.get('tools/execute')
  const check = (token) => guards[0]({ agent, name: 'cua', parent: { token } })
  const a = Symbol('dsh.tool.execution')
  const b = Symbol('dsh.tool.execution')
  const denied = /not available to the main agent/
  await execute({ agent, name: 'run_code', token: a }, async () => {
    assert.match(check(a), denied)
    await execute({ agent, name: 'cua_run_code', token: b, parent: { token: a } }, async () => {
      assert.equal(check(b), undefined)
      assert.match(check(a), denied)
    })
  })
  for (const token of [undefined, 'not-a-host-token']) {
    await execute({ agent, name: 'cua_run_code', token }, async () => assert.match(check(token), denied))
  }
  await execute({ agent, name: 'cua_run_code', token: a }, async () => {
    await assert.rejects(execute({ agent, name: 'cua_run_code', token: b }, async () => {
      assert.equal(check(a), undefined)
      assert.equal(check(b), undefined)
      throw new Error('host cancelled')
    }), /host cancelled/)
    assert.match(check(b), denied)
    assert.equal(check(a), undefined)
  })
  assert.match(check(a), denied)
})

test('a disposed agent drops its guard, and a later write reinstalls nothing', () => {
  const main = fakeAgent()
  const live = [main.agent]
  const { created, handlers, state } = start({ agents: { get: () => undefined, list: () => live } })
  created({ agent: main.agent, source: 'create' })
  const volatile = handlers.get('loader/volatile-update')
  const disposed = handlers.get('agent/disposed')
  assert.equal(typeof disposed, 'function', 'apply must subscribe to agent/disposed')
  assert.equal(main.guards.length, 1)
  assert.deepEqual(main.restricted, [])

  disposed({ agent: main.agent })
  assert.equal(main.guards.length, 0, 'the guard is unregistered with the agent')

  // A later write with the agent gone has nothing to reinstall, and must not throw.
  live.length = 0
  state.allowed = [...mod.DEFAULT_ALLOWED_TOOLS, 'read']
  assert.doesNotThrow(() => volatile())
  assert.deepEqual(main.restricted, [])
})

test('an agent created before the plugin mounted is already covered by the surface', () => {
  // The wrapper reads the scope, not a registry of hooked agents: a missed creation hook
  // only means no guard for that agent, never an unfiltered request.
  const preExisting = fakeAgent({ id: 'pre-existing' })
  const { ctx, state } = start()
  assert.deepEqual(namesOf(ctx.tools.getAll(preExisting.agent)), mod.DEFAULT_ALLOWED_TOOLS)
  state.allowed = [...mod.DEFAULT_ALLOWED_TOOLS, 'read']
  assert.equal(namesOf(ctx.tools.getAll(preExisting.agent)).includes('read'), true)
})

test('a volatile write is never fatal, with or without a usable registry', () => {
  const { handlers } = start()
  const volatile = handlers.get('loader/volatile-update')
  assert.doesNotThrow(() => volatile())

  const broken = start({
    agents: {
      get: () => undefined,
      list: () => {
        throw new Error('registry gone')
      },
    },
  })
  assert.doesNotThrow(() => broken.handlers.get('loader/volatile-update')())
})

test('the surface is owned by one effect and hands the host method back on dispose', () => {
  const harness = start()
  const installed = harness.effects.find(({ label }) => label === 'orchestrator: tool surface')
  assert.equal(typeof installed?.dispose, 'function', 'apply must own the wrapper through an effect')
  const main = fakeAgent()
  assert.deepEqual(namesOf(harness.ctx.tools.getAll(main.agent)), mod.DEFAULT_ALLOWED_TOOLS)
  installed.dispose()
  assert.deepEqual(namesOf(harness.ctx.tools.getAll(main.agent)), SURFACE_TOOLS)
})

// ---- Automatic retry of a child that died without a closing message ---------------------

test('onStarted hands the dispatched child to the retry policy, and only for a real dispatch', () => {
  const tracked = []
  const retry = {
    track: (childId, record) => {
      tracked.push({ childId, ...record })
      return true
    },
  }
  const hooks = mod.createSupervisionHooks({ track() {}, forget() {} }, { retry })
  const result = Promise.resolve('done')
  hooks.onStarted({ id: 'parent-1' }, { childId: 'child-1', result }, { description: '慢活' })
  assert.deepEqual(tracked, [{ childId: 'child-1', parentId: 'parent-1', label: '慢活' }])
  // An event without the two ids is not a dispatch: nothing can be retried later.
  hooks.onStarted({}, { childId: 'child-2', result })
  hooks.onStarted({ id: 'parent-1' }, { result })
  assert.equal(tracked.length, 1)
})

test('a retry bookkeeping failure never breaks the dispatch', () => {
  const tracked = []
  const hooks = mod.createSupervisionHooks(
    { track: (entry) => tracked.push(entry), forget() {} },
    {
      retry: {
        track: () => {
          throw new Error('the policy is broken')
        },
      },
    },
  )
  assert.doesNotThrow(() => hooks.onStarted({ id: 'parent-1' }, { childId: 'child-1' }, {}))
  assert.equal(tracked.length, 1)
})

test('apply listens for the settlement edge globally, so a child-scoped emission reaches it', () => {
  const harness = start()
  const listener = harness.handlers.get('subagent/end')
  assert.equal(typeof listener, 'function', 'apply must subscribe to subagent/end')
  // The host dispatches this edge with the child's parent as carrier: a scoped listener is
  // filtered out, so the option is what makes the retry possible at all.
  assert.deepEqual(harness.handlerOptions.get('subagent/end'), { global: true })
  // A malformed event is ignored rather than thrown into the emitter.
  assert.doesNotThrow(() => listener(undefined))
  assert.doesNotThrow(() => listener({ id: '' }))
})

function gitFixture(t) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-phase2-integration-'))
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const cwd = fs.realpathSync.native(temporary)
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '--initial-branch=main')
  git('config', 'user.name', 'Phase 2 Test')
  git('config', 'user.email', 'phase2-test@example.invalid')
  git('config', 'core.autocrlf', 'false')
  fs.mkdirSync(path.join(cwd, 'nested'))
  fs.writeFileSync(path.join(cwd, 'nested', 'result.txt'), 'base\n')
  git('add', '.')
  git('commit', '-m', 'Initial')
  return { cwd, git }
}

const isolatedClaim = { description: 'write', prompt: 'write result', provider: 'p', model: 'm' }

function phase2Exec(cwd) {
  const { agent } = fakeAgent({ id: 'root', header: { cwd } })
  return { agent, signal: new AbortController().signal }
}

function toolNamed(harness, name) {
  const tool = harness.tools.find((entry) => entry.name === name)
  assert.ok(tool, `${name} must be registered`)
  return tool
}

/** A real temporary tree, removed with its junctions after the test. */
function temporaryTree(t, prefix) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return fs.realpathSync.native(base)
}

/** A root execution context whose session still carries a stale header cwd. */
function staleHeaderExec(id, stale) {
  const { agent, guards, restricted } = fakeAgent({ id, header: { cwd: stale } })
  return { agent, guards, restricted, signal: new AbortController().signal }
}

/**
 * Apply the real plugin over a fake storage domain seeded with durable rows. The open
 * facility mirrors the host contract used by the existing session Remote tests: table rows
 * are encoded keys and values are validated by the production record schemas.
 */
function storageHarness(t, seed = {}, { subagents, configure } = {}) {
  const harness = fakeCtx({ allowed: ['delegate', 'orchestrate', 'delegate_status'], subagents })
  const services = new Map()
  const facility = {
    async open(spec) {
      const tables = new Map(Object.keys(spec.tables).map((name) => [name, new Map()]))
      for (const table of ['worktrees', 'delegates', 'leases', 'actions']) {
        if (!spec.tables[table]) continue
        for (const row of seed[table] ?? []) {
          const parsed = spec.tables[table].valueSchema.parse(structuredClone(row))
          if (parsed.__corrupt === true) throw new Error(`invalid ${table} seed: ${JSON.stringify(row)}`)
          const keyField = table === 'worktrees' ? 'id' : table === 'actions' ? 'key' : table === 'leases' ? 'leaseId' : 'childId'
          tables.get(table).set(encodeRecordKey(parsed[keyField]), parsed)
        }
      }
      let global = structuredClone(spec.global?.initial)
      return {
        table(name) {
          const rows = tables.get(name)
          return {
            entries: () => rows.entries(),
            async put(key, value) {
              const parsed = spec.tables[name].valueSchema.parse(structuredClone(value))
              if (parsed.__corrupt === true) throw new Error(`invalid ${name} write`)
              rows.set(key, parsed)
            },
            async delete(key) { return rows.delete(key) },
          }
        },
        global: { get: () => global, async set(value) { global = value } },
        async close() {},
      }
    },
  }
  harness.ctx.get = (name) => name === 'storageDomain' ? facility : services.get(name)
  harness.ctx.provide = (name, service) => {
    services.set(name, service)
    return () => services.delete(name)
  }
  services.set('typert', { register: () => () => {} })
  configure?.(harness)
  mod.apply(harness.ctx, harness.config)
  t.after(async () => {
    for (const { dispose } of harness.effects.toReversed()) await dispose?.()
  })
  return { harness: { ...harness, created: harness.handlers.get('agent/created') }, services, facility }
}

const coldRestartDelay = () => new Promise((resolve) => setTimeout(resolve, 40))

function beforeMessage(harness, exec, target) {
  assert.deepEqual(harness.handlerOptions.get('tools/pre-execute'), { global: true })
  return harness.handlers.get('tools/pre-execute')({ ...exec, name: 'send_message', arguments: { agent: target } }, async () => ({ kind: 'continue' }))
}

test('dispatch control uses confirmed launches and running messages but independent mode blocks idle resume', async () => {
  assert.equal(mod.Config.fields.mainAgentCollaborationEnabled.defaultValue, false)
  assert.equal(mod.Config.fields.childReusePolicy.defaultValue, 'adaptive')
  assert.equal(mod.Config.fields.childIdleTimeoutMinutes.defaultValue, 5)
  assert.equal(mod.Config.fields.toolCatalog, undefined)
  assert.equal(mod.Config.fields.toolOrigins, undefined)
  const child = fakeAgent({ id: 'active-child', depth: 1 }).agent
  child.status = 'running'
  const h = start({ agents: new Map([[child.id, child]]), subagents: {
    resolveMaxDepth: () => 1, startActivation: async () => ({ childId: child.id }),
  } })
  h.state.childReusePolicy = 'independent'
  const exec = phase2Exec(process.cwd())
  let count = 0
  exec.concludeTurn = () => { count++ }
  const delegate = toolNamed(h, 'delegate')
  const delegateArgs = { ...isolatedClaim, isolation: 'shared', writeScope: ['a.js'] }
  const launched = await delegate.execute(delegateArgs, exec)
  assert.equal(count, 0, 'a successful delegate handoff no longer concludes the turn')
  const rendered = delegate.output.render(delegateArgs, launched)
  assert.equal(rendered[0].text.endsWith(`\n${HANDOFF_RECENCY_REMINDER}`), true,
    'delegate output.render carries the recency reminder at the end')
  const send = () => h.handlers.get('tools/execute')({ ...exec, name: 'send_message', arguments: { agent: child.id } },
    async () => ({ isError: false, value: { messageId: 'accepted' } }))
  const accepted = await send()
  assert.equal(count, 0, 'a successful send_message delivery no longer concludes the turn')
  assert.equal(accepted.isError, false)
  assert.deepEqual(accepted.value, { messageId: 'accepted' })
  assert.equal(accepted.content[0].text, HANDOFF_RECENCY_REMINDER)
  h.state.mainAgentCollaborationEnabled = true
  const collaborative = await send()
  assert.equal(count, 0)
  assert.equal(collaborative.content, undefined, 'collaboration mode leaves the receipt untouched')
  const preflight = (agent) => h.handlers.get('tools/pre-execute')({ agent, name: 'edit', arguments: { file_path: 'a.js' } },
    async () => ({ kind: 'continue' }))
  assert.equal((await preflight(exec.agent)).kind, 'deny')
  assert.equal((await preflight(child)).kind, 'continue')
  child.status = 'idle'
  await h.handlers.get('subagent/end')({ id: child.id, stopReason: 'completed' })
  assert.match((await beforeMessage(h, exec, child.id)).reason, /delegate-independent/)
  await assert.rejects(send(), /delegate-independent/)
  const edit = () => toolNamed(h, 'delegate_status').execute({
    action: 'edit', childId: child.id, writeScope: ['new.js'],
  }, exec)
  await assert.rejects(edit(), /delegate-independent|独立派发/)
  h.state.childReusePolicy = 'adaptive'
  await edit()
})

test('idle archive blocks manual wake by name and id and edit after timeout is disabled', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const child = fakeAgent({ id: 'idle-child', depth: 1 }).agent
  child.status = 'running'
  const h = start({ agents: new Map([[child.id, child]]), subagents: {
    resolveName: async () => child.id, resolveMaxDepth: () => 1, startActivation: async () => ({ childId: child.id }),
  } })
  h.state.childIdleTimeoutMinutes = undefined
  const exec = phase2Exec(process.cwd())
  await toolNamed(h, 'delegate').execute({ ...isolatedClaim, isolation: 'shared', writeScope: ['a.js'] }, exec)
  now += 120_000
  assert.notEqual((await beforeMessage(h, exec, child.id)).kind, 'deny')
  child.status = 'idle'
  await h.handlers.get('subagent/end')({ id: child.id, stopReason: 'completed' })
  now += 299_999
  assert.notEqual((await beforeMessage(h, exec, child.id)).kind, 'deny')
  now++
  h.state.childIdleTimeoutMinutes = 0
  h.handlers.get('loader/volatile-update')()
  assert.match((await beforeMessage(h, exec, 'alias')).reason, /delegate-archived/)
  await assert.rejects(h.handlers.get('tools/execute')({ ...exec, name: 'send_message', arguments: { agent: child.id } },
    () => assert.fail('no delivery')), /delegate-archived/)
  await assert.rejects(toolNamed(h, 'delegate_status').execute({ action: 'edit', childId: child.id,
    writeScope: ['new.js'] }, exec), /delegate-archived/)
})

test('idle archive recomputes deadlines on global updates without resetting idle time', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const child = fakeAgent({ id: 'deadline-child', depth: 1 }).agent
  child.status = 'idle'
  const h = start({ agents: new Map([[child.id, child]]), subagents: {
    resolveMaxDepth: () => 1, startActivation: async () => ({ childId: child.id }),
  } })
  const exec = phase2Exec(process.cwd())
  await toolNamed(h, 'delegate').execute({ ...isolatedClaim, isolation: 'shared', writeScope: ['scope.js'] }, exec)
  await h.handlers.get('subagent/end')({ id: child.id, stopReason: 'completed' })
  now += 70_000
  for (const minutes of [1, 3, 0]) {
    h.state.childIdleTimeoutMinutes = minutes
    h.handlers.get('loader/volatile-update')()
  }
  assert.match((await beforeMessage(h, exec, child.id)).reason, /delegate-archived/)
})

test('repeated polling conclusion with failed tools in the same batch receives one repair at normal turn stopping', async () => {
  const h = start({ subagents: {
    resolveMaxDepth: () => 1, startActivation: async () => ({ childId: 'mixed-child' }),
  } })
  const exec = phase2Exec(process.cwd())
  const inputs = []
  exec.agent.inject = (input) => inputs.push(input)
  const preStep = h.handlers.get('agent/pre-step')
  const firstFrame = { ...exec, turn: 7, step: 1, messages: [{ source: { kind: 'user' } }] }
  await preStep(firstFrame, async () => ({ kind: 'enter', messages: firstFrame.messages }))
  const conclusions = []
  const call = { ...exec, name: 'delegate', concludeTurn() { conclusions.push('delegate') } }
  await toolNamed(h, 'delegate').execute({ ...isolatedClaim, isolation: 'shared', writeScope: ['target'] }, call)
  h.handlers.get('tools/result')(call, { isError: false, concludesTurn: false })
  assert.deepEqual(conclusions, [], 'delegate success itself never concludes the turn')
  await h.handlers.get('agent/turn-stopping')(firstFrame)
  assert.equal(inputs.length, 0, 'a non-concluded successful handoff injects nothing')

  // The only remaining plugin-requested conclusion is two identical observations
  // of a running child. The failed edit shares the second step's batch with that poll.
  const status = toolNamed(h, 'delegate_status')
  const poll = (step) => ({ ...exec, name: 'delegate_status', callId: `poll-${step}`, concludeTurn() { conclusions.push(`poll-${step}`) } })
  const firstPoll = poll(1)
  const firstValue = await status.execute({ action: 'query' }, firstPoll)
  assert.equal(firstValue.details.counts.running, 1)
  h.handlers.get('tools/result')(firstPoll, { isError: false, concludesTurn: false })
  assert.deepEqual(conclusions, [])

  const secondFrame = { ...exec, turn: 7, step: 2, messages: [] }
  await preStep(secondFrame, async () => ({ kind: 'enter', messages: secondFrame.messages }))
  const secondPoll = poll(2)
  const secondValue = await status.execute({ action: 'query' }, secondPoll)
  assert.equal(secondValue.details.counts.running, 1)
  assert.deepEqual(conclusions, ['poll-2'])
  h.handlers.get('tools/result')(secondPoll, { isError: false, concludesTurn: true })
  h.handlers.get('tools/result')({ ...exec, name: 'edit' }, { isError: true })
  await h.handlers.get('agent/turn-stopping')(secondFrame)
  await h.handlers.get('agent/turn-stopping')(secondFrame)
  assert.equal(inputs.length, 1)
  assert.equal(inputs[0].source.kind, 'orchestrator-batch-repair')
})

test('both queryParent and delivery summary preserve a first query then stop unchanged polling', async () => {
  const h = start({ subagents: {
    resolveMaxDepth: () => 1, startActivation: async () => ({ childId: 'poll-child' }),
  } })
  const exec = phase2Exec(process.cwd())
  await toolNamed(h, 'delegate').execute({ ...isolatedClaim, isolation: 'shared', writeScope: ['b.js'] }, exec)
  const status = toolNamed(h, 'delegate_status')
  for (const action of ['query', 'summary']) {
    let count = 0
    for (const step of [1, 2]) {
      const messages = step === 1 ? [{ source: { kind: 'user' } }] : []
      await h.handlers.get('agent/pre-step')({ ...exec, turn: 1, step, messages }, async () => ({ kind: 'enter', messages }))
      const value = await status.execute({ action }, { ...exec, concludeTurn: () => { count++ } })
      assert.equal(value.details.counts.running, 1)
      assert.equal(count, step - 1)
    }
  }
})

test('context inheritance defaults off and the session Remote receives live global and local settings', async (t) => {
  assert.equal(mod.Config.fields.delegateInheritContextEnabled.defaultValue, false)
  const a = fakeAgent({ id: 'A' }).agent
  const b = fakeAgent({ id: 'B' }).agent
  a.session.id = a.id
  b.session.id = b.id
  const harness = fakeCtx({
    allowed: ['delegate', 'orchestrate'],
    agents: new Map([[a.id, a], [b.id, b]]),
    sessions: new Map([[a.id, a.session], [b.id, b.session]]),
  })
  const services = new Map()
  const facility = {
    async open(spec) {
      const tables = new Map(Object.keys(spec.tables).map((name) => [name, new Map()]))
      let global = structuredClone(spec.global?.initial)
      return {
        table(name) {
          const rows = tables.get(name)
          return {
            entries: () => rows.entries(),
            async put(key, value) { rows.set(key, spec.tables[name].valueSchema.parse(structuredClone(value))) },
            async delete(key) { return rows.delete(key) },
          }
        },
        global: { get: () => global, async set(value) { global = value } },
        async close() {},
      }
    },
  }
  harness.ctx.get = (name) => name === 'storageDomain' ? facility : services.get(name)
  harness.ctx.provide = (name, service) => {
    services.set(name, service)
    return () => services.delete(name)
  }
  services.set('typert', { register: () => () => {} })
  mod.apply(harness.ctx, harness.config)
  t.after(async () => {
    for (const { dispose } of harness.effects.toReversed()) await dispose?.()
  })
  const remote = services.get('orchestratorSession')
  assert.ok(remote)
  const initial = await remote.get(a.id)
  assert.equal(initial.config.delegateInheritContextEnabled, false)
  for (const value of ['true', 1, null, undefined]) {
    harness.state.delegateInheritContextEnabled = value
    assert.equal((await remote.get(a.id)).config.delegateInheritContextEnabled, false)
  }
  harness.state.delegateInheritContextEnabled = true
  const global = await remote.get(a.id)
  assert.equal(global.config.delegateInheritContextEnabled, true)
  const snapshot = await remote.setConfig(a.id, global.config, global.revision)
  assert.equal(snapshot.config.delegateInheritContextEnabled, true)
  const local = await remote.setConfig(a.id, { delegateInheritContextEnabled: false }, snapshot.revision)
  assert.equal(local.config.delegateInheritContextEnabled, false)
  assert.equal((await remote.get(b.id)).config.delegateInheritContextEnabled, true)
  const delegate = toolNamed(harness, 'delegate')
  const scoped = (scope, name) => harness.ctx.tools.getAll(scope).find((tool) => tool.name === name)
  const prefix = scoped(a, 'delegate').description.split('子代理看不到本会话。')[0]
  assert.match(prefix, /^主代理仅规划/)
  const describe = (value) => prefix + delegate.describeFor(['delegate', 'orchestrate'], {
    enabled: true, readOnlyEnabled: false, delegateInheritContextEnabled: value,
  })
  assert.equal(scoped(a, 'delegate').description, describe(false))
  assert.equal(scoped(b, 'delegate').description, describe(true))
  const batch = scoped(a, 'orchestrate').description
  assert.equal(scoped(b, 'orchestrate').description, batch)
  harness.state.delegateInheritContextEnabled = false
  assert.equal((await remote.get(b.id)).config.delegateInheritContextEnabled, false)
  assert.equal(scoped(b, 'delegate').description, describe(false))
  harness.state.delegateInheritContextEnabled = true
  const cleared = await remote.clear(a.id, local.revision)
  assert.equal(cleared.config.delegateInheritContextEnabled, true)
  assert.equal(scoped(a, 'delegate').description, describe(true))
  assert.equal(scoped(a, 'orchestrate').description, batch)
})

test('dispatch off hides and blocks all four tools, and descendants cannot govern worktrees', async () => {
  assert.equal(mod.Config.fields.worktreeIsolationEnabled.defaultValue, true)
  const harness = start({ enabled: false })
  const root = fakeAgent({ id: 'root' }).agent
  const child = fakeAgent({ id: 'child', depth: 1 }).agent
  for (const name of DISPATCH_TOOLS) {
    assert.equal(namesOf(harness.ctx.tools.getAll(root)).includes(name), false, name)
    assert.equal(namesOf(harness.ctx.tools.getAll(child)).includes(name), false, name)
    await assert.rejects(toolNamed(harness, name).execute({}, { agent: root }), /disabled while dispatch mode is off/, name)
  }
  harness.state.enabled = true
  const manage = toolNamed(harness, 'worktree_manage')
  assert.equal((await manage.execute({ action: 'list' }, { agent: root })).details.total, 0)
  await assert.rejects(manage.execute({ action: 'list' }, { agent: child }), /仅根代理/)
})

test('phase 2: a delegate closes its physical checkout for review and a reclaimed child cannot receive messages', async (t) => {
  const { cwd, git } = gitFixture(t)
  const exec = phase2Exec(cwd)
  const starts = []
  const harness = start({ subagents: {
    resolveMaxDepth: () => 1,
    async startActivation(spec) {
      starts.push(spec)
      fs.writeFileSync(path.join(spec.cwd, 'result.txt'), 'isolated\n')
      return { childId: `isolated-${starts.length}` }
    },
    async resolveName(agent, name, signal) {
      assert.equal(agent, exec.agent)
      assert.equal(signal, exec.signal)
      return name === 'worker-name' ? 'isolated-1' : name
    },
  } })
  const delegate = toolNamed(harness, 'delegate')
  const worktreeManage = toolNamed(harness, 'worktree_manage')
  const status = toolNamed(harness, 'delegate_status')
  const args = { ...isolatedClaim, cwd: 'nested', writeScope: [path.join(cwd, 'nested', 'result.txt')] }
  const first = await delegate.execute(args, exec)
  const second = await delegate.execute(args, exec)
  assert.deepEqual(first.worktree, first.details.worktree)
  assert.notEqual(first.worktree.path, second.worktree.path, 'the same relative scope may run in distinct trees')
  assert.equal(path.normalize(starts[0].cwd), path.join(first.worktree.path, 'nested'))
  assert.equal(path.normalize(first.writeScope.scope[0]), path.join(first.worktree.execCwd, 'result.txt'))
  assert.equal(git('status', '--porcelain'), '', 'the main workspace stays clean')
  const unsettled = await beforeMessage(harness, exec, 'worker-name')
  assert.equal(unsettled.kind, 'deny')
  assert.match(unsettled.reason, /原运行仍在结算/)

  harness.handlers.get('subagent/end')({ id: first.subagentId, stopReason: 'completed' })
  const entry = (await status.execute({ childId: first.subagentId }, exec)).details.items[0]
  assert.equal(entry.leaseState, 'released')
  assert.equal(entry.worktree.state, 'ready_for_review')
  const inspected = await worktreeManage.execute({ action: 'inspect', worktreeId: first.worktree.id }, exec)
  assert.equal(inspected.details.dirty, true)
  assert.equal(inspected.details.aheadCount, 0)

  const discarded = await worktreeManage.execute({ action: 'discard', worktreeId: first.worktree.id, force: true }, exec)
  assert.equal(discarded.details.ok, true)
  assert.equal(fs.existsSync(first.worktree.path), false)
  harness.state.enabled = false
  for (const target of [first.subagentId, 'worker-name']) {
    const decision = await beforeMessage(harness, exec, target)
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /worktree-child-locked/)
  }
  for (const { dispose } of harness.effects.toReversed()) dispose?.()
  assert.equal(fs.existsSync(second.worktree.path), true, 'plugin disposal preserves the pending delivery')
})

test('phase 2: items reuse their own checkout, retain failed-stage evidence, and lock every reclaimed stage', async (t) => {
  const { cwd, git } = gitFixture(t)
  const exec = phase2Exec(cwd)
  const stageIds = new Map()
  const harness = start({ subagents: {
    resolveMaxDepth: () => 1,
    async startActivation(spec) {
      const item = /item (\d+)/.exec(spec.label)[1]
      const stage = /stage (\d+)/.exec(spec.label)[1]
      const childId = `item-${item}-stage-${stage}`
      stageIds.set(childId, spec.cwd)
      fs.writeFileSync(path.join(spec.cwd, item === '2' ? 'unexpected.txt' : 'result.txt'), `stage ${stage}\n`)
      const failed = item === '2' && stage === '2'
      return {
        childId,
        result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: failed ? 'error' : 'completed' }),
        dispose: async () => {},
      }
    },
  } })
  const batch = toolNamed(harness, 'orchestrate')
  const manage = toolNamed(harness, 'worktree_manage')
  const result = await batch.execute({
    cwd: 'nested', writeScope: ['result.txt'], items: [1, 2], maxConcurrency: 2,
    stages: [{ name: 'first', prompt: 'write' }, { name: 'second', prompt: 'verify', reuse: false }], provider: 'p', model: 'm',
  }, exec)
  assert.equal(result.agentsStarted, 4)
  assert.equal(result.results[1], null)
  assert.equal(stageIds.get('item-1-stage-1'), stageIds.get('item-1-stage-2'))
  assert.equal(stageIds.get('item-2-stage-1'), stageIds.get('item-2-stage-2'))
  assert.notEqual(stageIds.get('item-1-stage-1'), stageIds.get('item-2-stage-1'))
  assert.equal(result.errors[0].index, 1)
  assert.match(batch.output.render({}, result)[0].text, /worktree_manage .*inspect \/ merge \/ discard/)
  const rows = (await manage.execute({ action: 'list' }, exec)).details.worktrees
  assert.equal(rows.length, 2)
  assert.ok(rows.every(({ state }) => state === 'ready_for_review'))
  assert.equal(git('status', '--porcelain'), '')
  const discard = await manage.execute({ action: 'discard', worktreeId: result.details.worktrees[0].worktreeId, force: true }, exec)
  assert.equal(discard.details.ok, true)
  for (const childId of ['item-1-stage-1', 'item-1-stage-2']) {
    assert.match((await beforeMessage(harness, exec, childId)).reason, /worktree-child-locked/)
  }
  const remaining = await beforeMessage(harness, exec, 'item-2-stage-1')
  assert.equal(remaining.kind, 'deny')
  assert.match(remaining.reason, /历史|绑定|当前阶段/)
})

test('phase 2: per-call isolation takes precedence over live configuration and rolls back failed launches', async (t) => {
  const { cwd, git } = gitFixture(t)
  const exec = phase2Exec(cwd)
  let launch = 'ok'
  let sequence = 0
  const harness = start({ subagents: {
    resolveMaxDepth: () => 1,
    async startActivation() {
      if (launch === 'throw') throw new Error('launch failed')
      if (launch === 'empty') return {}
      return {
        childId: `worker-${++sequence}`,
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }),
      }
    },
  } })
  const delegate = toolNamed(harness, 'delegate')
  const batch = toolNamed(harness, 'orchestrate')
  const args = { ...isolatedClaim, cwd: 'nested', writeScope: ['result.txt'] }
  const batchArgs = { cwd: 'nested', writeScope: args.writeScope, items: [1], stages: [{ name: 'first', prompt: 'write' }], provider: 'p', model: 'm' }
  harness.state.worktreeIsolationEnabled = false
  const shared = await delegate.execute(args, exec)
  assert.equal(shared.worktree, undefined)
  harness.handlers.get('subagent/end')({ id: shared.subagentId, stopReason: 'completed' })
  assert.equal((await batch.execute(batchArgs, exec)).details?.worktrees, undefined)
  assert.equal(git('worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length, 1)
  harness.state.readOnlyEnabled = true
  await assert.rejects(delegate.execute({ ...isolatedClaim, readOnly: true, isolation: 'worktree' }, exec), /只读任务/)
  await assert.rejects(batch.execute({ ...batchArgs, isolation: 'unsupported' }, exec), /isolation/)
  launch = 'throw'
  await assert.rejects(delegate.execute({ ...args, isolation: 'worktree', allowNewReason: '验证独立启动回滚' }, exec), /launch failed/)
  assert.equal(git('worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length, 1)
  launch = 'empty'
  const failedBatch = await batch.execute({ ...batchArgs, isolation: 'worktree' }, exec)
  assert.equal(failedBatch.agentsStarted, 0)
  assert.match(failedBatch.errors[0].message, /did not return a result promise/)
  assert.deepEqual(failedBatch.details.worktrees, [])
  assert.equal(git('worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length, 1)
  launch = 'ok'
  harness.state.worktreeIsolationEnabled = true
  assert.ok((await delegate.execute({ ...args, allowNewReason: '验证默认独立模式' }, exec)).worktree)
})

test('phase 2: a missing checkout blocks both manual delivery and automatic retry', async (t) => {
  const { cwd, git } = gitFixture(t)
  const exec = phase2Exec(cwd)
  const prompts = []
  const harness = start({ subagents: {
    resolveMaxDepth: () => 1,
    startActivation: async () => ({ childId: 'worker-missing' }),
    async prompt(request) { prompts.push(request) },
  } })
  const child = await toolNamed(harness, 'delegate').execute({ ...isolatedClaim, writeScope: ['nested/result.txt'] }, exec)
  assert.ok(child.worktree)
  // Simulate an external operator removing the registered worktree while its child is still active.
  git('worktree', 'remove', '--force', child.worktree.path)
  assert.equal(fs.existsSync(child.worktree.path), false)
  const decision = await beforeMessage(harness, exec, child.subagentId)
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /执行目录已缺失/)
  harness.handlers.get('subagent/end')({ id: child.subagentId, stopReason: 'error' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(prompts, [])
  assert.ok(harness.logs.warn.some((line) => /retry: cannot wake subagent worker-missing.*worktree-child-locked/.test(line)))
})

test('a delegate write lease blocks a second writer until the child settles', async () => {
  const started = []
  const harness = start({
    subagents: {
      resolveMaxDepth: () => 1,
      startActivation: async () => {
        const childId = `child-${started.length + 1}`
        started.push(childId)
        return { childId }
      },
    },
  })
  const tool = harness.tools.find(({ name }) => name === 'delegate')
  assert.equal(typeof tool?.execute, 'function', 'apply must register the delegate tool')
  const exec = { agent: { id: 'main-1' }, cwd: 'C:/repo', signal: new AbortController().signal }
  const claim = {
    description: 'edit',
    prompt: 'edit src/a.js',
    cwd: 'C:/repo',
    writeScope: ['src/a.js'],
    provider: 'p',
    model: 'm',
  }

  const first = await tool.execute(claim, exec)
  assert.equal(first.subagentId, 'child-1')
  assert.deepEqual(first.writeScope.scope, ['C:/repo/src/a.js'])
  await assert.rejects(
    () => tool.execute({ ...claim, description: 'overlap' }, exec),
    (error) => error?.code === 'write-scope-conflict',
  )
  assert.equal(started.length, 1, 'the overlapping dispatch never reached the host')

  harness.handlers.get('subagent/end')({ id: 'child-1', stopReason: 'completed' })
  const third = await tool.execute({ ...claim, description: 'after settle' }, exec)
  assert.equal(third.subagentId, 'child-2', 'settlement released the lease')
})

test('a disposed worker releases its write lease without a settlement edge', async () => {
  const started = []
  const harness = start({
    subagents: {
      resolveMaxDepth: () => 1,
      startActivation: async () => {
        const childId = `child-${started.length + 1}`
        started.push(childId)
        return { childId }
      },
    },
  })
  const tool = harness.tools.find(({ name }) => name === 'delegate')
  const exec = { agent: { id: 'main-1' }, cwd: 'C:/repo', signal: new AbortController().signal }
  const claim = {
    description: 'edit',
    prompt: 'edit src/a.js',
    cwd: 'C:/repo',
    writeScope: ['src/a.js'],
    provider: 'p',
    model: 'm',
  }

  const first = await tool.execute(claim, exec)
  const child = fakeAgent({ id: first.subagentId, depth: 1 })
  harness.handlers.get('agent/disposed')({ agent: child.agent })
  const next = await tool.execute({ ...claim, description: 'after dispose' }, exec)
  assert.equal(next.subagentId, 'child-2', 'disposal released the lease')
})

test('apply injects the one lease table into both tools, so delegate and orchestrate exclude each other', async () => {
  const started = []
  const harness = start({
    subagents: {
      resolveMaxDepth: () => 1,
      // `delegate` reads only the child id; a batch also reads the worker's result.
      startActivation: async (spec) => {
        const index = started.length
        started.push(spec)
        return {
          childId: `child-${index + 1}`,
          result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    },
  })
  const delegate = harness.tools.find(({ name }) => name === 'delegate')
  const orchestrate = harness.tools.find(({ name }) => name === 'orchestrate')
  assert.equal(typeof orchestrate?.execute, 'function', 'apply must register the orchestrate tool')
  const exec = { agent: { id: 'main-1' }, cwd: 'C:/repo', signal: new AbortController().signal }
  const claim = {
    description: 'edit',
    prompt: 'edit src/a.js',
    cwd: 'C:/repo',
    writeScope: ['src/a.js'],
    provider: 'p',
    model: 'm',
  }
  const batch = {
    cwd: 'C:/repo',
    writeScope: ['src/a.js'],
    items: [1],
    stages: [{ name: 's', prompt: 'p' }],
    provider: 'p',
    model: 'm',
  }

  const held = await delegate.execute(claim, exec)
  assert.equal(held.subagentId, 'child-1')
  await assert.rejects(
    () => orchestrate.execute(batch, exec),
    (error) =>
      error?.code === 'write-scope-conflict' &&
      error.details[0].path === 'C:/repo/src/a.js' &&
      error.details[0].owner === 'child-1',
  )
  assert.equal(started.length, 1, 'the refused batch never reached the host')

  harness.handlers.get('subagent/end')({ id: 'child-1', stopReason: 'completed' })
  const result = await orchestrate.execute(batch, exec)
  assert.equal(result.agentsStarted, 1, 'settlement released the delegate lease for the batch')
})

test('disposing the plugin clears the lease table', async () => {
  const started = []
  const harness = start({
    subagents: {
      resolveMaxDepth: () => 1,
      startActivation: async () => {
        const childId = `child-${started.length + 1}`
        started.push(childId)
        return { childId }
      },
    },
  })
  const tool = harness.tools.find(({ name }) => name === 'delegate')
  const exec = { agent: { id: 'main-1' }, cwd: 'C:/repo', signal: new AbortController().signal }
  const claim = {
    description: 'edit',
    prompt: 'edit src/a.js',
    cwd: 'C:/repo',
    writeScope: ['src/a.js'],
    provider: 'p',
    model: 'm',
  }

  await tool.execute(claim, exec)
  const installed = harness.effects.find(({ label }) => label === 'orchestrator: write leases')
  assert.equal(typeof installed?.dispose, 'function', 'apply must own the lease table through an effect')
  installed.dispose()
  const next = await tool.execute({ ...claim, description: 'after reload' }, exec)
  assert.equal(next.subagentId, 'child-2', 'a plugin reload drops the old table')
})

test('the retry prompt goes through subagents.prompt, as a queued turn of the child', async () => {
  const calls = []
  const deliverPrompt = mod.deliverRetryPrompt
  const host = {
    subagents: {
      prompt: async (request, signal) => {
        calls.push({ request, signal })
        return { messageId: 'msg-1' }
      },
    },
  }
  assert.equal(await deliverPrompt(host, 'parent-1', 'child-1', '继续'), 'msg-1')
  assert.equal(calls.length, 1)
  const { request, signal } = calls[0]
  // The host hard-codes `source.kind = 'user'` on this path, so the request carries no
  // source at all; `requestId` is what ends up in `source.rpcId` for tracing.
  assert.equal(typeof request.requestId, 'string')
  assert.match(request.requestId, /^[0-9a-f-]{36}$/)
  assert.equal(request.childSessionId, 'child-1')
  assert.equal(request.delivery, 'queue', 'a retry is a new turn, not a steer into a dead one')
  assert.deepEqual(request.content, [{ type: 'text', text: '继续' }])
  assert.equal(typeof signal?.aborted, 'boolean')
  // The parent is no longer part of the request: `prompt()` takes the child session only.
  assert.equal('parentSessionId' in request, false)
  assert.equal('source' in request, false)
})

test('the retry prompt refuses a host without subagents.prompt', async () => {
  await assert.rejects(
    mod.deliverRetryPrompt({ subagents: {} }, 'parent-1', 'child-1', '继续'),
    /does not expose subagents\.prompt/,
  )
  await assert.rejects(mod.deliverRetryPrompt({}, 'parent-1', 'child-1', '继续'), /does not expose subagents\.prompt/)
})

test('the retry notice has its own source kind, so it cannot mask a supervision notice', async () => {
  const queued = []
  const parent = { id: 'p', session: { id: 'parent-session' }, followup: (message) => queued.push(message) }
  const host = fakeSupervisionHost({ parents: new Map([['p', parent]]) })
  const supervision = mod.createSupervision({
    ctx: host.ctx,
    config: {},
    loadLlm: async () => ({ createUserMessage: (input) => input }),
  })
  assert.equal(await supervision.deliverRetry('p', '重试正文', ['child-1']), 'queued')
  assert.equal(queued.length, 1)
  assert.equal(queued[0].content[0].text, '重试正文')
  assert.deepEqual(queued[0].source, { kind: 'orchestrator-retry', form: 'notice', senderSessionId: 'child-1' })
  // The supervision notice keeps the kind `hasPendingNotice` looks for.
  host.parents.set('child-1', {})
  supervision.supervisor.track({ childId: 'child-1', parentId: 'p' })
  assert.equal(await supervision.deliver('p', '巡检正文', ['child-1']), 'queued')
  assert.deepEqual(queued[1].source, {
    kind: mod.SUPERVISE_SOURCE_KIND, form: 'notice', senderSessionId: 'child-1', childIds: ['child-1'],
  })
})

// ---- Live tool catalog -----------------------------------------------------------------

test('Config declares neither toolCatalog nor toolOrigins as fake volatile fields', async (t) => {
  assert.equal(mod.Config.fields.toolCatalog, undefined)
  assert.equal(mod.Config.fields.toolOrigins, undefined)
  assert.equal(Object.hasOwn(mod.Config.fields, 'toolCatalog'), false)
  assert.equal(Object.hasOwn(mod.Config.fields, 'toolOrigins'), false)
  assert.equal(Object.keys(mod.Config.fields).includes('toolCatalog'), false)
  assert.equal(Object.keys(mod.Config.fields).includes('toolOrigins'), false)
  t.diagnostic('toolCatalog Config: stub-level assertions executed; both fake fields are absent')

  const { Config } = await import(catalogSchemaEntry)
  if (!catalogSchemaPeerAvailable) {
    t.diagnostic('toolCatalog Config: optional Schemastery peer unavailable; test completed without skipping')
    return
  }
  assert.equal(Config.fields?.toolCatalog, undefined)
  assert.equal(Config.fields?.toolOrigins, undefined)
  assert.equal(Config.dict.toolCatalog, undefined)
  assert.equal(Config.dict.toolOrigins, undefined)
  const resolved = Config({})
  assert.equal(Object.hasOwn(resolved, 'toolCatalog'), false, 'the resolved config has no catalog field')
  assert.equal(Object.hasOwn(resolved, 'toolOrigins'), false, 'the resolved config has no origin field')
  t.diagnostic('toolCatalog Config: real Schemastery assertions executed; both fake fields are absent')
})

test('orchestratorSession.getToolCatalog pulls a fresh snapshot and tools/change advances revision and announces', async () => {
  const harness = remoteHarness({ catalogNames: ['read', 'delegate'] })
  const remote = harness.remote
  assert.ok(remote, 'the orchestratorSession Remote is mounted')
  const change = harness.handlers.get('tools/change')
  assert.equal(typeof change, 'function', 'apply must subscribe to tools/change')
  const first = await remote.getToolCatalog()
  assert.deepEqual(first, {
    catalog: ['delegate', 'read'],
    origins: [{ name: 'read', provider: 'dsh-tool-fs' }],
    revision: 1,
  })
  assert.deepEqual(parseToolCatalogResult(first), first)
  assert.deepEqual(harness.emitted, [['settings/document-updated', 'orchestrator', 1]])
  assert.equal(harness.logs.warn.length, 0)

  // Pulling again without a real change neither creates a new revision nor announces.
  assert.deepEqual(await remote.getToolCatalog(), first)
  assert.equal(harness.emitted.length, 1)

  // An unchanged tools/change burst publishes nothing: no announcement, no revision bump.
  change()
  change()
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(harness.emitted.length, 1)
  assert.deepEqual(await remote.getToolCatalog(), first)

  // A tool registered after apply appears on the very next pull, without a reload or restart.
  harness.catalogNames.push('mcp__demo__ping')
  const pulled = await remote.getToolCatalog()
  assert.deepEqual(pulled, {
    catalog: ['delegate', 'mcp__demo__ping', 'read'],
    origins: [{ name: 'mcp__demo__ping', provider: 'MCP:demo' }, { name: 'read', provider: 'dsh-tool-fs' }],
    revision: 2,
  })
  assert.deepEqual(parseToolCatalogResult(pulled), pulled)
  assert.deepEqual(harness.emitted, [
    ['settings/document-updated', 'orchestrator', 1],
    ['settings/document-updated', 'orchestrator', 2],
  ])

  // Another registration is picked up by the debounced tools/change refresh and announced.
  harness.catalogNames.push('web_search')
  change()
  change()
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(harness.emitted.length, 3)
  assert.deepEqual(harness.emitted[2], ['settings/document-updated', 'orchestrator', 3])
  const announced = await remote.getToolCatalog()
  assert.deepEqual(announced, {
    catalog: ['delegate', 'mcp__demo__ping', 'read', 'web_search'],
    origins: [
      { name: 'mcp__demo__ping', provider: 'MCP:demo' },
      { name: 'read', provider: 'dsh-tool-fs' },
      { name: 'web_search', provider: 'dsh-tool-web' },
    ],
    revision: 3,
  })
  assert.deepEqual(parseToolCatalogResult(announced), announced)
  assert.equal(harness.emitted.length, 3, 'an unchanged pull after the change is not announced again')

  // The RPC returns defensive copies: a caller cannot poison later snapshots.
  const copy = await remote.getToolCatalog()
  copy.catalog.push('poison')
  copy.origins[0].provider = 'poison'
  copy.revision = 999
  assert.deepEqual(await remote.getToolCatalog(), announced)
})

test('a settings write no longer resets or republishes the runtime tool catalog', async () => {
  const harness = remoteHarness({ catalogNames: ['read', 'delegate'] })
  assert.equal(Object.hasOwn(harness.config, 'toolCatalog'), false)
  assert.equal(Object.hasOwn(harness.config, 'toolOrigins'), false)
  const before = await harness.remote.getToolCatalog()
  assert.equal(before.revision, 1)
  assert.deepEqual(harness.emitted, [['settings/document-updated', 'orchestrator', 1]])
  const volatile = harness.handlers.get('loader/volatile-update')
  assert.equal(typeof volatile, 'function', 'apply still listens for real volatile settings writes')
  for (let index = 0; index < 2; index += 1) {
    assert.doesNotThrow(() => volatile())
    assert.deepEqual(await harness.remote.getToolCatalog(), before, 'no reset/restore cycle exists any more')
    assert.deepEqual(harness.emitted, [['settings/document-updated', 'orchestrator', 1]],
      'a settings write neither republishes nor announces the catalog')
  }
})

test('the published catalog includes tools a scope registers for a root agent', async () => {
  const scoped = {
    id: 'root',
    ctx: {
      tools: {
        names: () => ({ known: new Set(['subagent']) }),
        registrations: { getAll: () => [{ name: 'subagent' }] },
      },
    },
  }
  const harness = remoteHarness({
    catalogNames: ['read'],
    agents: { get: () => undefined, list: () => [scoped] },
  })
  assert.deepEqual(await harness.remote.getToolCatalog(), {
    catalog: ['read', 'subagent'],
    origins: [{ name: 'read', provider: 'dsh-tool-fs' }],
    revision: 1,
  })
})

test('deferred switch notice: volatile flip records per main agent and appends once on the next pre-step', async () => {
  const main = fakeAgent({ id: 'main-1' })
  const child = fakeAgent({ id: 'child-1', depth: 1, header: { delegationDepth: 1 } })
  const { created, handlers, handlerOptions, state } = start({ enabled: true })

  const preStep = handlers.get('agent/pre-step')
  assert.equal(typeof preStep, 'function', 'apply must subscribe to agent/pre-step')
  assert.deepEqual(handlerOptions.get('agent/pre-step'), { global: true })

  created({ agent: main.agent, source: 'create' })
  created({ agent: child.agent, source: 'create' })
  const volatile = handlers.get('loader/volatile-update')

  // Baseline only: no change was made, so the first step carries only the user prompt.
  const userMsg1 = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }
  const d1 = await preStep(
    { agent: main.agent, messages: [userMsg1], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [userMsg1] }),
  )
  assert.deepEqual(d1.messages, [userMsg1])

  // Flip dispatch mode off: nothing is pushed immediately; the notice rides with the next step.
  state.enabled = false
  volatile()

  const userMsg2 = { id: 'u2', role: 'user', content: [{ type: 'text', text: 'read file' }], source: { kind: 'user' } }
  const d2 = await preStep(
    { agent: main.agent, messages: [userMsg2], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [userMsg2] }),
  )
  assert.equal(d2.messages.length, 2)
  assert.equal(d2.messages[0], userMsg2)
  assert.equal(d2.messages[1].role, 'user')
  assert.equal(d2.messages[1].source.kind, mod.SWITCH_SOURCE_KIND)
  assert.equal(d2.messages[1].source.form, 'notice')
  assert.match(d2.messages[1].content[0].text, /关闭/)

  // Consumed once: the following step must not repeat the notice.
  const userMsg3 = { id: 'u3', role: 'user', content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } }
  const d3 = await preStep(
    { agent: main.agent, messages: [userMsg3], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [userMsg3] }),
  )
  assert.deepEqual(d3.messages, [userMsg3])

  // Flip back on, then round-trip before the next turn: no notice is emitted.
  state.enabled = true
  volatile()
  state.enabled = false
  volatile()
  const d4 = await preStep(
    { agent: main.agent, messages: [userMsg3], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [userMsg3] }),
  )
  assert.deepEqual(d4.messages, [userMsg3])

  // Children never receive switch notices.
  state.enabled = true
  volatile()
  const dChild = await preStep(
    { agent: child.agent, messages: [userMsg3], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [userMsg3] }),
  )
  assert.deepEqual(dChild.messages, [userMsg3])
})

test('deferred switch notice: enabling dispatch announces the revised delegate and orchestrate split', async () => {
  const main = fakeAgent({ id: 'main-switch-on' })
  const { created, handlers, state } = start({ enabled: false })
  const preStep = handlers.get('agent/pre-step')
  const volatile = handlers.get('loader/volatile-update')
  created({ agent: main.agent, source: 'create' })
  state.enabled = true
  volatile()
  const userMsg = { id: 'u-switch-on', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }
  const decision = await preStep(
    { agent: main.agent, messages: [userMsg], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [userMsg] }),
  )
  assert.equal(decision.messages.length, 2)
  const notice = decision.messages[1]
  assert.equal(notice.source.kind, mod.SWITCH_SOURCE_KIND)
  const text = notice.content[0].text
  assert.match(text, /开启/)
  assert.match(text, /只负责规划/)
  assert.match(text, /独立任务用 delegate/)
  assert.match(text, /异构任务可同轮多次调用[、，]并行派发/)
  assert.match(text, /大量重复性操作用 orchestrate 做多阶段流水线派发/)
  assert.doesNotMatch(text, /单个任务|单项任务|同构/)
  const nextMsg = { ...userMsg, id: 'u-switch-on-next' }
  const next = await preStep(
    { agent: main.agent, messages: [nextMsg], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [nextMsg] }),
  )
  assert.deepEqual(next.messages, [nextMsg], 'the switch notice is still delivered once')
})

test('deferred switch notice survives rejected, aborted, and empty steps, and clears on dispose', async () => {
  const main = fakeAgent({ id: 'main-2' })
  const { created, handlers, state } = start({ enabled: true })
  const preStep = handlers.get('agent/pre-step')
  const volatile = handlers.get('loader/volatile-update')
  const disposed = handlers.get('agent/disposed')

  created({ agent: main.agent, source: 'create' })
  state.enabled = false
  volatile()

  const userMsg = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }

  // Rejected step leaves the pending notice intact.
  const rejected = await preStep(
    { agent: main.agent, messages: [userMsg], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'reject', reason: 'blocked' }),
  )
  assert.deepEqual(rejected, { kind: 'reject', reason: 'blocked' })

  // Aborted step leaves the pending notice intact.
  const abortedController = new AbortController()
  abortedController.abort()
  const aborted = await preStep(
    { agent: main.agent, messages: [userMsg], step: 1, signal: abortedController.signal },
    async () => ({ kind: 'enter', messages: [userMsg] }),
  )
  assert.deepEqual(aborted.messages, [userMsg])

  // Step 1 with zero messages (no-op turn) leaves the pending notice intact.
  const emptyStep1 = await preStep(
    { agent: main.agent, messages: [], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.deepEqual(emptyStep1.messages, [])

  // Now a real step runs and receives the notice.
  const delivered = await preStep(
    { agent: main.agent, messages: [userMsg], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [userMsg] }),
  )
  assert.equal(delivered.messages.length, 2)
  assert.match(delivered.messages[1].content[0].text, /关闭/)

  // Flip again, then dispose: recreating the same id must start from a fresh baseline.
  state.enabled = true
  volatile()
  disposed({ agent: main.agent })
  created({ agent: main.agent, source: 'create' })
  const afterRecreate = await preStep(
    { agent: main.agent, messages: [userMsg], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [userMsg] }),
  )
  assert.deepEqual(afterRecreate.messages, [userMsg])
})

test('createSwitchPreStep degrades gracefully without dropping the notice when dsh-llm fails to load', async () => {
  const { createSwitchNotices } = await import('../lib/switch-notice.js')
  let enabled = true
  const notices = createSwitchNotices({ readEnabled: () => enabled })
  notices.observe('main-x')
  enabled = false
  notices.observe('main-x')

  const warnings = []
  let loads = 0
  const preStep = mod.createSwitchPreStep({
    switchNotices: notices,
    loadLlm: async () => {
      loads += 1
      throw new Error('llm missing')
    },
    logger: { warn: (msg) => warnings.push(msg) },
  })

  const agent = fakeAgent({ id: 'main-x' }).agent
  const userMsg = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }
  const first = await preStep(
    { agent, messages: [userMsg], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [userMsg] }),
  )
  const second = await preStep(
    { agent, messages: [userMsg], step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [userMsg] }),
  )
  assert.deepEqual(first.messages, [userMsg])
  assert.deepEqual(second.messages, [userMsg])
  assert.equal(loads, 1)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /cannot load @deepseek-ai\/dsh-llm/)
  assert.equal(notices.hasPending('main-x'), true)
})

/** A real inbox facade: mutations throw if called on the synchronous publish stack. */
function recordingInbox() {
  const removed = []
  const replaced = []
  const inbox = {
    nextTurn: [],
    nextStep: [],
    publishing: false,
    remove(id) {
      assert.equal(inbox.publishing, false)
      removed.push(id)
      for (const key of ['nextTurn', 'nextStep']) inbox[key] = inbox[key].filter((message) => message.id !== id)
    },
    replace(id, message) {
      assert.equal(inbox.publishing, false)
      replaced.push({ id, message })
      for (const key of ['nextTurn', 'nextStep']) {
        inbox[key] = inbox[key].map((current) => current.id === id ? message : current)
      }
    },
  }
  return { inbox, removed, replaced }
}

const supervisionMessage = (id, childIds) => ({
  id,
  role: 'user',
  content: [{ type: 'text', text: '巡检' }],
  source: { kind: mod.SUPERVISE_SOURCE_KIND, senderSessionId: childIds[0], childIds },
})

async function supervisionTurnHarness({ todos = [{ content: '任务', status: 'in_progress' }], enabled = true, copyEvents = false } = {}) {
  const main = fakeAgent({ id: 'main-supervision', header: { cwd: 'C:/repo' } })
  const live = new Map([[main.agent.id, main.agent]])
  const projection = { todos }
  const writes = []
  const boundary = { lastTurn: 1 }
  main.agent.session.id = main.agent.id
  main.agent.session.append = async (type, data) => {
    const event = { type, data: copyEvents ? structuredClone(data) : data }
    writes.push(event)
    projection.todos = event.data.todos
    harness.handlers.get('session/event')(main.agent.session, event)
    return event
  }
  const harness = start({
    enabled,
    allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'read', 'run_code'],
    agents: { get: (id) => live.get(id), turnBoundaryOf: () => boundary },
    snapshot: () => ({ values: { todos: projection.todos } }),
    subagents: {
      resolveMaxDepth: () => 1,
      startActivation: async () => {
        const childId = `worker-${live.size}`
        live.set(childId, fakeAgent({ id: childId, depth: 1 }).agent)
        return { childId }
      },
    },
  })
  harness.created({ agent: main.agent, source: 'create' })
  const delegate = harness.tools.find(({ name }) => name === 'delegate')
  const started = await delegate.execute({
    description: '任务', prompt: '执行', writeScope: ['C:/repo/task.js'], provider: 'p', model: 'm',
  }, { agent: main.agent, signal: new AbortController().signal })
  const message = supervisionMessage('notice-1', [started.subagentId])
  const preStep = (messages = [message], extra = {}, next) => harness.handlers.get('agent/pre-step')({
    agent: main.agent, turn: boundary.lastTurn, step: 1, messages,
    signal: new AbortController().signal, ...extra,
  }, next ?? (async () => ({ kind: 'enter', messages })))
  const event = (type, data) => harness.handlers.get('session/event')(main.agent.session, { type, data })
  return { ...harness, main, live, projection, writes, boundary, message, preStep, event, childId: started.subagentId }
}

test('public inbox buckets take precedence over deprecated projection access', () => {
  const parent = { id: 'p', session: {}, inbox: { nextTurn: [], nextStep: [supervisionMessage('n', ['c'])] } }
  const host = fakeSupervisionHost({
    parents: new Map([['p', parent]]),
    stateOf: () => { throw new Error('deprecated accessor must not run') },
  })
  const supervision = mod.createSupervision({ ctx: host.ctx, config: {} })
  assert.equal(supervision.hasPendingNotice('p'), true)
  parent.inbox.nextStep = []
  assert.equal(supervision.hasPendingNotice('p'), false)
  assert.deepEqual(host.logs, [])
})

test('delivery atomically drops a notice whose workers settle during the lazy import', async () => {
  const queued = []
  const parent = { id: 'p', session: {}, followup: (message) => queued.push(message) }
  const host = fakeSupervisionHost({ parents: new Map([['p', parent], ['c', {}]]) })
  let release
  const loaded = new Promise((resolve) => { release = resolve })
  const supervision = mod.createSupervision({ ctx: host.ctx, config: {}, loadLlm: () => loaded })
  supervision.supervisor.track({ childId: 'c', parentId: 'p' })
  const delivery = supervision.deliver('p', '旧正文', ['c'])
  supervision.supervisor.forget('c')
  release({ createUserMessage: (input) => ({ id: 'notice', ...input }) })
  assert.equal(await delivery, 'stale')
  assert.deepEqual(queued, [])
})

test('delivery recompiles a partial batch from saved rows and retains complete live ids', async () => {
  const queued = []
  const parent = { id: 'p', session: {}, followup: (message) => queued.push(message) }
  const host = fakeSupervisionHost({ parents: new Map([['p', parent], ['c1', {}], ['c2', {}]]) })
  const supervision = mod.createSupervision({
    ctx: host.ctx, config: {}, loadLlm: async () => ({ createUserMessage: (input) => ({ id: 'n', ...input }) }),
  })
  supervision.supervisor.track({ childId: 'c2', parentId: 'p' })
  const rows = [{ childId: 'c1', label: '已结算任务' }, { childId: 'c2', label: '剩余任务', lastText: '执行中' }]
  assert.equal(await supervision.deliver('p', '旧正文含c1', ['c1', 'c2'], { rows, composeMeta: { index: 2, max: 3 } }), 'queued')
  assert.deepEqual(queued[0].source.childIds, ['c2'])
  assert.match(queued[0].content[0].text, /剩余任务/)
  assert.equal(queued[0].content[0].text.includes('已结算任务'), false)
  assert.equal(supervision.pendingNoticeMeta.size, 1)
})

test('reconciliation is microtask deduplicated and replaces then removes notices across both inbox buckets', async () => {
  const { inbox, removed, replaced } = recordingInbox()
  const parent = { id: 'p', session: {}, inbox, followup: (message) => inbox.nextTurn.push(message) }
  const host = fakeSupervisionHost({ parents: new Map([['p', parent], ['c1', {}], ['c2', {}]]) })
  let seq = 0
  const supervision = mod.createSupervision({ ctx: host.ctx, config: {}, loadLlm: async () => ({
    createUserMessage: (input) => ({ id: `reconcile-${++seq}`, ...input }),
  }) })
  const hooks = mod.createSupervisionHooks(supervision.supervisor, { scheduleReconcileInbox: supervision.scheduleReconcileInbox })
  for (const childId of ['c1', 'c2']) hooks.onStarted(parent, { childId }, { description: `任务${childId}` })
  await supervision.deliver('p', '旧正文', ['c1', 'c2'], {
    rows: [{ childId: 'c1', label: '任务c1' }, { childId: 'c2', label: '任务c2' }], composeMeta: { index: 1, max: 3 },
  })
  inbox.nextStep.push(supervisionMessage('legacy', ['c1']))
  inbox.publishing = true
  hooks.forget('c1')
  hooks.forget('c1')
  assert.equal(replaced.length, 0)
  inbox.publishing = false
  await Promise.resolve()
  assert.equal(replaced.length, 1)
  assert.deepEqual(inbox.nextTurn[0].source.childIds, ['c2'])
  assert.match(inbox.nextTurn[0].content[0].text, /任务c2/)
  assert.equal(inbox.nextTurn[0].content[0].text.includes('任务c1'), false)
  assert.deepEqual(removed, ['legacy'])
  hooks.forget('c2')
  await Promise.resolve()
  assert.equal(inbox.nextTurn.length, 0)
  assert.equal(supervision.pendingNoticeMeta.size, 0)
})

test('reconciliation tolerates missing replace and purges metadata after inbox consumption', async () => {
  const { inbox } = recordingInbox()
  delete inbox.replace
  const parent = { id: 'p', session: {}, inbox, followup: (message) => inbox.nextTurn.push(message) }
  const host = fakeSupervisionHost({ parents: new Map([['p', parent], ['c1', {}], ['c2', {}]]) })
  const supervision = mod.createSupervision({ ctx: host.ctx, config: {} })
  for (const childId of ['c1', 'c2']) supervision.supervisor.track({ childId, parentId: 'p' })
  await supervision.deliver('p', '正文', ['c1', 'c2'])
  supervision.supervisor.forget('c1')
  supervision.scheduleReconcileInbox('p')
  await Promise.resolve()
  assert.equal(inbox.nextTurn.length, 1)
  inbox.nextTurn.length = 0
  supervision.scheduleReconcileInbox('p')
  await Promise.resolve()
  assert.equal(supervision.pendingNoticeMeta.size, 0)
})

test('a pure supervision turn blocks todo and locks every subsequent tool on the same assistant response', async () => {
  const h = await supervisionTurnHarness()
  await h.preStep()
  assert.match(h.main.guards[0]({ name: 'todo_write' }), /定时巡检回合/)
  for (const name of ['delegate', 'orchestrate', 'read', 'send_message', 'interrupt_agent']) {
    assert.equal(h.main.guards[0]({ name }), undefined, name)
  }
  h.event('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '**巡检：正常**。' }, { type: 'tool_use' }] } })
  for (const name of ['read', 'run_code', 'send_message']) assert.match(h.main.guards[0]({ name }), /锁定后续工具调用/)
  h.event('turn/end', { turn: 1 })
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
})

test('installed supervision gates forward whitelist misses and restore ordinary refusal after turn end', async () => {
  const h = await supervisionTurnHarness()
  h.state.allowed = mod.DEFAULT_ALLOWED_TOOLS
  await h.preStep()
  const guard = h.main.guards[0]
  assert.match(guard({ name: 'read' }), /current supervision turn/)
  assert.doesNotMatch(guard({ name: 'read' }), /delegate|orchestrate/)
  h.event('turn/end', { turn: 1 })
  assert.equal(guard({ name: 'read' }), allowGuard(mod.DEFAULT_ALLOWED_TOOLS)({ name: 'read' }))
})

test('long normal-report discussion and unrelated turn events never lock tools', async () => {
  const h = await supervisionTurnHarness()
  await h.preStep()
  h.event('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '本次巡检：正常，但还需调查' }] } })
  h.event('assistant/message', { turn: 0, message: { content: [{ type: 'text', text: '巡检：正常' }] } })
  h.event('turn/end', { turn: 0 })
  assert.equal(h.main.guards[0]({ name: 'read' }), undefined)
  assert.match(h.main.guards[0]({ name: 'todo_write' }), /定时巡检回合/)
  h.boundary.lastTurn = 2
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
})

test('mixed user, settlement and retry turns clear prior supervision bindings', async () => {
  for (const kind of ['user', 'subagent-settled', 'orchestrator-retry']) {
    const h = await supervisionTurnHarness()
    await h.preStep()
    h.boundary.lastTurn = 2
    const other = { id: kind, source: { kind } }
    await h.preStep([h.message, other])
    assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined, kind)
    h.event('assistant/message', { turn: 2, message: { content: [{ type: 'text', text: '巡检：正常' }] } })
    assert.equal(h.main.guards[0]({ name: 'read' }), undefined, kind)
  }
})

test('an entirely stale supervision batch restores UI todos and rejects before next or model entry', async () => {
  const h = await supervisionTurnHarness()
  h.handlers.get('subagent/end')({ id: h.childId, stopReason: 'completed' })
  h.projection.todos = null
  let entered = false
  const decision = await h.preStep(undefined, {}, async () => { entered = true; return { kind: 'enter', messages: [] } })
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(entered, false)
  assert.equal(h.writes.length, 1)
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
})

test('stale notices are removed after downstream entry while effective pure notices still bind', async () => {
  const h = await supervisionTurnHarness()
  const stale = supervisionMessage('stale', ['gone'])
  const decision = await h.preStep([stale, h.message])
  assert.deepEqual(decision.messages, [h.message])
  assert.match(h.main.guards[0]({ name: 'todo_write' }), /定时巡检回合/)
  h.boundary.lastTurn = 2
  const settled = { id: 'settled', source: { kind: 'subagent-settled' } }
  const mixed = await h.preStep([stale, settled])
  assert.deepEqual(mixed.messages, [settled])
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
})

test('rejected or aborted supervision does not leave a gate binding or restore todos', async () => {
  const h = await supervisionTurnHarness()
  h.projection.todos = null
  const rejected = await h.preStep(undefined, {}, async () => ({ kind: 'reject', reason: 'outer hook' }))
  assert.deepEqual(rejected, { kind: 'reject', reason: 'outer hook' })
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
  const controller = new AbortController()
  controller.abort()
  await h.preStep(undefined, { signal: controller.signal })
  assert.deepEqual(h.writes, [])
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
})

test('pending switch notices survive supervision and appear on the next normal turn', async () => {
  const h = await supervisionTurnHarness()
  h.state.enabled = false
  h.handlers.get('loader/volatile-update')()
  const decision = await h.preStep()
  assert.deepEqual(decision.messages, [h.message])
  assert.match(h.main.guards[0]({ name: 'todo_write' }), /定时巡检回合/)
  h.boundary.lastTurn = 2
  const normal = { id: 'user', source: { kind: 'user' } }
  const next = await h.preStep([normal])
  assert.equal(next.messages.length, 2)
  assert.equal(next.messages[1].source.kind, mod.SWITCH_SOURCE_KIND)
})

test('todo snapshots are deeply cloned and restored once only as UI state events', async () => {
  const todos = [{ content: '任务', status: 'in_progress', metadata: { value: 1 } }]
  const h = await supervisionTurnHarness({ todos })
  todos[0].metadata.value = 9
  h.projection.todos = null
  await h.preStep()
  assert.equal(h.writes.length, 1)
  assert.equal(h.writes[0].type, 'todo/write')
  assert.deepEqual(h.writes[0].data.todos, [{ content: '任务', status: 'in_progress', metadata: { value: 1 } }])
  assert.equal(h.writes[0].data.source.kind, 'orchestrator-todo-restoration')
  assert.equal(typeof h.writes[0].data.source.token, 'string')
  await h.preStep(undefined, { step: 2 })
  assert.equal(h.writes.length, 1)
})

test('empty todo writes and real new user input invalidate restoration eligibility', async () => {
  for (const mode of ['empty', 'user', 'initial-empty']) {
    const h = await supervisionTurnHarness(mode === 'initial-empty' ? { todos: [] } : {})
    if (mode === 'empty') h.event('todo/write', { todos: [] })
    if (mode === 'user') await h.preStep([{ id: 'user', source: { kind: 'user' } }, h.message])
    h.projection.todos = null
    h.boundary.lastTurn = 2
    await h.preStep()
    assert.deepEqual(h.writes, [], mode)
  }
})

test('todo writes refresh snapshots, while disabled restoration, newer boundaries and append errors remain safe', async () => {
  for (const mode of ['disabled', 'newer-turn', 'throw', 'already-present', 'missing-append']) {
    const h = await supervisionTurnHarness()
    h.event('todo/write', { todos: [{ content: '新任务', status: 'pending' }] })
    h.projection.todos = mode === 'already-present' ? [] : null
    if (mode === 'disabled') h.config.restoreTodoOnSupervision = false
    if (mode === 'missing-append') delete h.main.agent.session.append
    if (mode === 'throw') h.main.agent.session.append = async () => { throw new Error('append failed') }
    await assert.doesNotReject(h.preStep(undefined, mode === 'newer-turn' ? { turn: 0 } : {}))
    assert.deepEqual(h.writes, [], mode)
  }
  const h = await supervisionTurnHarness({ todos: [] })
  h.event('todo/write', { todos: [{ content: '新任务', status: 'pending' }] })
  h.projection.todos = null
  await h.preStep()
  assert.equal(h.writes[0].data.todos[0].content, '新任务')
})

test('disposal clears supervision binding and todo snapshots before recreating an agent', async () => {
  const h = await supervisionTurnHarness()
  await h.preStep()
  h.event('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '巡检：正常' }] } })
  h.handlers.get('agent/disposed')({ agent: h.main.agent })
  h.projection.todos = null
  h.created({ agent: h.main.agent, source: 'create' })
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
  await h.preStep()
  assert.deepEqual(h.writes, [])
})

test('a disposed worker makes consumed notices stale even if its agent is still in the registry', async () => {
  const h = await supervisionTurnHarness()
  h.handlers.get('agent/disposed')({ agent: h.live.get(h.childId) })
  assert.deepEqual(await h.preStep(), { kind: 'reject' })
})

test('a user turn invalidates an uninitialised tracker before a later supervision bind', () => {
  const session = {}
  const tracker = mod.createTodoSnapshotTracker({ sessionProjections: { snapshot: () => ({ values: { todos: [{ content: '旧任务' }] } }) } })
  tracker.invalidate(session)
  tracker.bind({ session })
  assert.equal(tracker.canRestore(session), false)
})

test('downstream failure releases the supervision binding and keeps todo UI untouched', async () => {
  const h = await supervisionTurnHarness()
  h.projection.todos = null
  await assert.rejects(h.preStep(undefined, {}, async () => { throw new Error('downstream failed') }), /downstream failed/)
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
  assert.deepEqual(h.writes, [])
})

test('partial notices are recreated with the host message factory and retain the original render timestamp', async () => {
  const { inbox } = recordingInbox()
  const parent = { id: 'p', session: {}, inbox, followup: (message) => inbox.nextTurn.push(message) }
  const host = fakeSupervisionHost({ parents: new Map([['p', parent], ['c1', {}], ['c2', {}]]) })
  let created = 0
  const supervision = mod.createSupervision({ ctx: host.ctx, config: {}, loadLlm: async () => ({
    createUserMessage: (input) => ({ id: `factory-${++created}`, role: 'user', hostField: true, ...input }),
  }) })
  for (const childId of ['c1', 'c2']) supervision.supervisor.track({ childId, parentId: 'p' })
  await supervision.deliver('p', '正文', ['c1', 'c2'], {
    rows: [{ childId: 'c1' }, { childId: 'c2', startedAt: 1_000, label: '保留' }],
    composeMeta: { now: 61_000, index: 2, max: 3 },
  })
  supervision.supervisor.forget('c1')
  supervision.scheduleReconcileInbox('p')
  await Promise.resolve()
  assert.equal(created, 2)
  assert.equal(inbox.nextTurn[0].hostField, true)
  assert.match(inbox.nextTurn[0].content[0].text, /第 2\/3 次/)
  assert.match(inbox.nextTurn[0].content[0].text, /已运行 1m00s/)
})

test('settling an old active worker still reconciles its parent after dispatch history eviction', () => {
  const parents = []
  const hooks = mod.createSupervisionHooks(recordingSupervisor(), {
    scheduleReconcileInbox: (parentId) => parents.push(parentId),
  })
  for (let i = 0; i < 129; i += 1) hooks.onStarted({ id: 'parent' }, { childId: `worker-${i}` }, {})
  hooks.forget('worker-0')
  assert.deepEqual(parents, ['parent'])
})

test('failed inbox replacement retains the original metadata and retries on the next reconciliation', async () => {
  const { inbox } = recordingInbox()
  const replace = inbox.replace
  inbox.replace = () => false
  const parent = { id: 'p', session: {}, inbox, followup: (message) => inbox.nextTurn.push(message) }
  const host = fakeSupervisionHost({ parents: new Map([['p', parent], ['c1', {}], ['c2', {}]]) })
  const supervision = mod.createSupervision({ ctx: host.ctx, config: {} })
  for (const childId of ['c1', 'c2']) supervision.supervisor.track({ childId, parentId: 'p' })
  await supervision.deliver('p', '正文', ['c1', 'c2'], {
    rows: [{ childId: 'c1' }, { childId: 'c2', label: '必须保留的任务名' }],
  })
  const originalId = inbox.nextTurn[0].id
  supervision.supervisor.forget('c1')
  supervision.scheduleReconcileInbox('p')
  await Promise.resolve()
  assert.equal(supervision.pendingNoticeMeta.has(originalId), true)
  inbox.replace = replace
  supervision.scheduleReconcileInbox('p')
  await Promise.resolve()
  assert.match(inbox.nextTurn[0].content[0].text, /必须保留的任务名/)
})

test('later supervision steps with no new inbox input continue and retain the same-turn gate', async () => {
  const h = await supervisionTurnHarness()
  await h.preStep()
  assert.deepEqual(await h.preStep([], { step: 2 }), { kind: 'enter', messages: [] })
  assert.match(h.main.guards[0]({ name: 'todo_write' }), /定时巡检回合/)
})

test('a surviving ordinary message keeps model entry when supervision settles downstream', async () => {
  const h = await supervisionTurnHarness()
  h.projection.todos = null
  const user = { id: 'real-user', source: { kind: 'user' } }
  const decision = await h.preStep(undefined, {}, async () => {
    h.handlers.get('subagent/end')({ id: h.childId, stopReason: 'completed' })
    return { kind: 'enter', messages: [h.message, user] }
  })
  assert.deepEqual(decision.messages, [user])
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
  assert.deepEqual(h.writes, [])
})

test('step-two user steering immediately releases supervision locks and invalidates old todo restoration', async () => {
  const h = await supervisionTurnHarness()
  await h.preStep()
  h.event('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '巡检：正常' }] } })
  const user = { id: 'steer', source: { kind: 'user' } }
  await h.preStep([user], { step: 2 })
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
  assert.equal(h.main.guards[0]({ name: 'read' }), undefined)
  h.projection.todos = null
  h.boundary.lastTurn = 2
  await h.preStep()
  assert.deepEqual(h.writes, [])
})

test('later-step settlement input releases a supervision binding without pretending to be user input', async () => {
  const h = await supervisionTurnHarness()
  await h.preStep()
  await h.preStep([{ id: 'settled', source: { kind: 'subagent-settled' } }], { step: 3 })
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
})

test('workers settling while downstream awaits reject the empty step and clear its binding', async () => {
  const h = await supervisionTurnHarness()
  h.projection.todos = null
  let release
  const downstream = new Promise((resolve) => { release = resolve })
  const pending = h.preStep(undefined, {}, () => downstream)
  await Promise.resolve()
  h.handlers.get('subagent/end')({ id: h.childId, stopReason: 'completed' })
  release({ kind: 'enter', messages: [h.message] })
  assert.deepEqual(await pending, { kind: 'reject' })
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
  assert.equal(h.writes.length, 1)
})

test('downstream retaining only runtime context after stale notice removal rejects without a model request', async () => {
  const h = await supervisionTurnHarness()
  const stale = supervisionMessage('stale', ['gone'])
  const user = { id: 'user', source: { kind: 'user' } }
  const time = { id: 'clock', source: { kind: 'runtime-context', form: 'time-context' } }
  h.projection.todos = null
  const decision = await h.preStep([stale, user], {}, async () => ({ kind: 'enter', messages: [stale, time] }))
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
  assert.deepEqual(h.writes, [], 'real input already invalidated the old snapshot')
})

test('runtime context alone after downstream settlement restores eligible todos then rejects', async () => {
  const h = await supervisionTurnHarness()
  h.projection.todos = null
  const time = { id: 'clock', source: { kind: 'time-context' } }
  const decision = await h.preStep(undefined, {}, async () => {
    h.handlers.get('subagent/end')({ id: h.childId, stopReason: 'completed' })
    return { kind: 'enter', messages: [h.message, time] }
  })
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
  assert.equal(h.writes.length, 1)
})

test('pre-existing roots receive one guard, initial todo snapshot and exact session event tracking', async () => {
  const main = fakeAgent({ id: 'existing-root', header: { cwd: 'C:/repo' } })
  const child = fakeAgent({ id: 'existing-child', depth: 1 })
  const live = new Map([[main.agent.id, main.agent], [child.agent.id, child.agent]])
  let todos = [{ content: '挂载前任务' }]
  let reads = 0
  const writes = []
  main.agent.session.append = async (type, data) => { writes.push({ type, data }); todos = data.todos }
  const h = start({
    agents: { get: (id) => live.get(id), list: () => [...live.values()], turnBoundaryOf: () => ({ lastTurn: 1 }) },
    snapshot: () => { reads += 1; return { values: { todos } } },
    subagents: { resolveMaxDepth: () => 1, startActivation: async () => ({ childId: child.agent.id }) },
  })
  assert.equal(main.guards.length, 1)
  assert.equal(child.guards.length, 0)
  assert.equal(reads, 1)
  h.created({ agent: main.agent })
  assert.equal(main.guards.length, 1, 'repeated registration is idempotent')
  assert.equal(reads, 1)
  const event = h.handlers.get('session/event')
  event(main.agent.session, { type: 'todo/write', data: { todos: [{ content: '根代理更新' }] } })
  event(child.agent.session, { type: 'todo/write', data: { todos: [{ content: '子代理清单' }] } })
  todos = null
  const message = supervisionMessage('stale-existing', ['gone'])
  assert.deepEqual(await h.handlers.get('agent/pre-step')({ agent: main.agent, turn: 1, step: 1, messages: [message] }, async () => ({ kind: 'enter', messages: [message] })), { kind: 'reject' })
  assert.equal(writes[0].data.todos[0].content, '根代理更新')
  const delegate = h.tools.find(({ name }) => name === 'delegate')
  await delegate.execute({
    description: '已有代理任务', prompt: '执行', writeScope: ['C:/repo/existing.js'], provider: 'p', model: 'm',
  }, { agent: main.agent, signal: new AbortController().signal })
  const liveMessage = supervisionMessage('live-existing', [child.agent.id])
  await h.handlers.get('agent/pre-step')({ agent: main.agent, turn: 1, step: 1, messages: [liveMessage] }, async () => ({ kind: 'enter', messages: [liveMessage] }))
  assert.match(main.guards[0]({ name: 'todo_write' }), /定时巡检回合/)
  event(main.agent.session, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '巡检：正常' }] } } })
  assert.match(main.guards[0]({ name: 'send_message' }), /锁定后续工具调用/)
})

test('failed inbox mutations automatically retry and stop after two rechecks', async () => {
  for (const operation of ['replace', 'remove']) {
    for (const permanent of [false, true]) {
      const { inbox } = recordingInbox()
      const original = inbox[operation]
      let attempts = 0
      inbox[operation] = (...args) => {
        attempts += 1
        if (permanent || attempts === 1) return false
        return original(...args)
      }
      const parent = { id: 'p', session: {}, inbox, followup: (message) => inbox.nextTurn.push(message) }
      const host = fakeSupervisionHost({ parents: new Map([['p', parent], ['c1', {}], ['c2', {}]]) })
      const s = mod.createSupervision({ ctx: host.ctx, config: {} })
      for (const childId of ['c1', 'c2']) s.supervisor.track({ childId, parentId: 'p' })
      await s.deliver('p', '旧正文', ['c1', 'c2'], { rows: [{ childId: 'c1' }, { childId: 'c2', label: '保留任务' }] })
      s.supervisor.forget('c1')
      if (operation === 'remove') s.supervisor.forget('c2')
      s.scheduleReconcileInbox('p')
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(attempts, permanent ? 3 : 2, `${operation}/${permanent}`)
      if (permanent) assert.equal(s.pendingNoticeMeta.size, 1)
      else if (operation === 'remove') assert.equal(inbox.nextTurn.length, 0)
      else assert.match(inbox.nextTurn[0].content[0].text, /保留任务/)
    }
  }
})

test('a failed inbox replacement rechecks the other bucket after a concurrent queue switch', async () => {
  const { inbox } = recordingInbox()
  const replace = inbox.replace
  let attempts = 0
  inbox.replace = (...args) => {
    attempts += 1
    if (attempts === 1) {
      inbox.nextStep.push(inbox.nextTurn.shift())
      return false
    }
    return replace(...args)
  }
  const parent = { id: 'p', session: {}, inbox, followup: (message) => inbox.nextTurn.push(message) }
  const host = fakeSupervisionHost({ parents: new Map([['p', parent], ['c1', {}], ['c2', {}]]) })
  const s = mod.createSupervision({ ctx: host.ctx, config: {} })
  for (const childId of ['c1', 'c2']) s.supervisor.track({ childId, parentId: 'p' })
  await s.deliver('p', '旧正文', ['c1', 'c2'], { rows: [{ childId: 'c1' }, { childId: 'c2', label: '保留任务' }] })
  s.supervisor.forget('c1')
  s.scheduleReconcileInbox('p')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(attempts, 2)
  assert.deepEqual(inbox.nextStep[0].source.childIds, ['c2'])
  assert.match(inbox.nextStep[0].content[0].text, /保留任务/)
})

test('a failed mutation racing inbox consumption safely drops metadata after bounded rechecks', async () => {
  const { inbox } = recordingInbox()
  const parent = { id: 'p', session: {}, inbox, followup: (message) => inbox.nextTurn.push(message) }
  const host = fakeSupervisionHost({ parents: new Map([['p', parent], ['c1', {}], ['c2', {}]]) })
  const s = mod.createSupervision({ ctx: host.ctx, config: {} })
  for (const childId of ['c1', 'c2']) s.supervisor.track({ childId, parentId: 'p' })
  await s.deliver('p', '旧正文', ['c1', 'c2'])
  inbox.replace = () => { inbox.nextTurn = []; return false }
  s.supervisor.forget('c1')
  s.scheduleReconcileInbox('p')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(s.pendingNoticeMeta.size, 0)
})

test('pre-step recompiles partially stale claimed notices before and after downstream waiting', async () => {
  for (const duringNext of [false, true]) {
    const h = await supervisionTurnHarness()
    h.live.set('other-worker', fakeAgent({ id: 'other-worker', depth: 1 }).agent)
    const { createSupervisionTurnState } = await import('../lib/gate.js')
    const s = mod.createSupervision({ ctx: h.ctx, config: h.config })
    for (const childId of [h.childId, 'other-worker']) s.supervisor.track({ childId, parentId: h.main.agent.id })
    const { inbox } = recordingInbox()
    h.main.agent.inbox = inbox
    h.main.agent.followup = (message) => inbox.nextTurn.push(message)
    await s.deliver(h.main.agent.id, '旧正文包含已结束任务', [h.childId, 'other-worker'], {
      rows: [{ childId: h.childId, label: '已结束任务' }, { childId: 'other-worker', label: '仍运行任务', startedAt: 1_000 }],
      composeMeta: { now: 61_000, index: 2, max: 3 },
    })
    const original = inbox.nextTurn.shift()
    const turnState = createSupervisionTurnState()
    const preStep = mod.createSupervisionPreStep({
      ctx: h.ctx, config: h.config, supervisor: s.supervisor, supervisionTurnState: turnState,
      todoTracker: mod.createTodoSnapshotTracker(h.ctx), rebuildNotice: s.rebuildNotice,
      nextStep: async (payload, next) => next(),
    })
    if (!duringNext) s.supervisor.forget(h.childId)
    const decision = await preStep({ agent: h.main.agent, step: 1, turn: 1, messages: [original] }, async () => {
      if (duringNext) s.supervisor.forget(h.childId)
      return { kind: 'enter', messages: [original] }
    })
    assert.deepEqual(decision.messages[0].source.childIds, ['other-worker'])
    assert.equal(decision.messages[0].content[0].text.includes('已结束任务'), false)
    assert.match(decision.messages[0].content[0].text, /仍运行任务/)
    assert.match(decision.messages[0].content[0].text, /已运行 1m00s/)
    assert.match(decision.messages[0].content[0].text, /第 2\/3 次/)
    assert.equal(decision.messages[0].id, original.id)
  }
})

/** Link real receipt settlement, inbox cleanup and pre-step metadata ownership. */
async function claimedNoticeHarness() {
  const { createSupervisionTurnState } = await import('../lib/gate.js')
  const { inbox } = recordingInbox()
  const parent = { id: 'p', session: {}, inbox, followup: (message) => inbox.nextTurn.push(message) }
  const host = fakeSupervisionHost({ parents: new Map([['p', parent], ['c1', {}], ['c2', {}]]) })
  const projection = { todos: [{ content: '原任务', status: 'in_progress' }] }
  const writes = []
  host.ctx.sessionProjections.snapshot = () => ({ values: { todos: projection.todos } })
  parent.session.append = async (type, data) => { writes.push({ type, data }); projection.todos = data.todos }
  const tracker = mod.createTodoSnapshotTracker(host.ctx)
  tracker.bind(parent)
  const supervision = mod.createSupervision({ ctx: host.ctx, config: {} })
  const hooks = mod.createSupervisionHooks(supervision.supervisor, {
    scheduleReconcileInbox: supervision.scheduleReconcileInbox,
  })
  let settle
  const receipt = new Promise((resolve) => { settle = resolve })
  hooks.onStarted(parent, { childId: 'c1', result: receipt }, { description: '已结束任务' })
  hooks.onStarted(parent, { childId: 'c2' }, { description: '仍运行任务' })
  await supervision.deliver('p', '旧正文包含已结束任务', ['c1', 'c2'], {
    rows: [{ childId: 'c1', label: '已结束任务' }, { childId: 'c2', label: '仍运行任务', startedAt: 1_000 }],
    composeMeta: { now: 61_000, index: 2, max: 3 },
  })
  const message = inbox.nextTurn.shift()
  const payload = { agent: parent, step: 1, turn: 1, messages: [message] }
  const run = ({ nextStep = async (input, next) => next(), restore = (...args) => tracker.restore(...args), extra = {} } = {}) =>
    mod.createSupervisionPreStep({
      ctx: host.ctx, config: {}, supervisor: supervision.supervisor,
      supervisionTurnState: createSupervisionTurnState(),
      todoTracker: { bind() {}, invalidate() {}, restore },
      rebuildNotice: supervision.rebuildNotice,
      retainNotices: supervision.retainNotices,
      nextStep,
    })({ ...payload, ...extra }, async () => ({ kind: 'enter', messages: [message] }))
  const settleAndClean = async () => {
    settle()
    await receipt
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(supervision.supervisor.has('c1'), false)
    assert.deepEqual(inbox.nextTurn, [])
  }
  return { ...supervision, host, hooks, parent, message, payload, run, settleAndClean, tracker, projection, writes }
}

function assertOriginalNotice(decision, message) {
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages[0].id, message.id)
  assert.deepEqual(decision.messages[0].source.childIds, ['c2'])
  assert.doesNotMatch(decision.messages[0].content[0].text, /已结束任务/)
  assert.match(decision.messages[0].content[0].text, /仍运行任务/)
  assert.match(decision.messages[0].content[0].text, /已运行 1m00s/)
  assert.match(decision.messages[0].content[0].text, /第 2\/3 次/)
}

test('claimed notice metadata survives receipt cleanup during downstream and todo awaits then releases', async () => {
  for (const phase of ['downstream', 'todo']) {
    const h = await claimedNoticeHarness()
    let entered
    let release
    const waiting = new Promise((resolve) => { entered = resolve })
    const blocked = new Promise((resolve) => { release = resolve })
    const pause = async () => { entered(); await blocked }
    if (phase === 'todo') {
      h.projection.todos = null
      const append = h.parent.session.append
      h.parent.session.append = async (...args) => { await pause(); return append(...args) }
    }
    const pending = h.run(phase === 'downstream' ? {
      nextStep: async (payload) => { await pause(); return { kind: 'enter', messages: payload.messages } },
    } : {})
    await waiting
    await h.settleAndClean()
    const retained = h.pendingNoticeMeta.has(h.message.id)
    release()
    const decision = await pending
    assert.equal(retained, true, phase)
    assertOriginalNotice(decision, h.message)
    assert.equal(h.pendingNoticeMeta.size, 0, `${phase}: finally releases consumed metadata`)
    assert.equal(h.writes.length, phase === 'todo' ? 1 : 0)
  }
})

test('claimed notice metadata releases on exception, rejection, abort and missing decision messages', async () => {
  for (const mode of ['throw', 'restore-throw', 'reject', 'abort', 'no-messages', 'stale']) {
    const h = await claimedNoticeHarness()
    const controller = new AbortController()
    const result = { kind: mode === 'reject' ? 'reject' : 'enter' }
    let retained
    const nextStep = async () => {
      await h.settleAndClean()
      retained = h.pendingNoticeMeta.has(h.message.id)
      if (mode === 'throw') throw new Error('metadata downstream failed')
      if (mode === 'abort') controller.abort()
      return mode === 'restore-throw' ? { kind: 'enter', messages: [h.message] } : result
    }
    if (mode === 'stale') {
      h.hooks.forget('c1')
      h.hooks.forget('c2')
    }
    const pending = h.run({
      nextStep, extra: { signal: controller.signal },
      restore: async () => { if (mode === 'restore-throw') throw new Error('metadata restoration failed') },
    })
    if (mode === 'throw') await assert.rejects(pending, /metadata downstream failed/)
    else if (mode === 'restore-throw') await assert.rejects(pending, /metadata restoration failed/)
    else assert.deepEqual(await pending, mode === 'stale' ? { kind: 'reject' } : result)
    if (mode !== 'stale') assert.equal(retained, true, mode)
    assert.equal(h.pendingNoticeMeta.size, 0, mode)
  }
})

test('reentrant pre-steps count metadata owners until the last downstream waiter finishes', async () => {
  const h = await claimedNoticeHarness()
  const releases = []
  const nextStep = async (payload) => {
    await new Promise((resolve) => { releases.push(resolve) })
    return { kind: 'enter', messages: payload.messages }
  }
  const first = h.run({ nextStep })
  const second = h.run({ nextStep })
  assert.equal(releases.length, 2)
  await h.settleAndClean()
  const retained = h.pendingNoticeMeta.has(h.message.id)
  releases[0]()
  const firstDecision = await first
  const afterFirst = h.pendingNoticeMeta.has(h.message.id)
  releases[1]()
  const secondDecision = await second
  assert.equal(retained, true)
  assert.equal(afterFirst, true, 'one completion must not release another in-flight owner')
  assertOriginalNotice(firstDecision, h.message)
  assertOriginalNotice(secondDecision, h.message)
  assert.equal(h.pendingNoticeMeta.size, 0)
})

test('claimed notice events bridge the pre-step window and release abandoned or duplicate claims', async () => {
  for (const mode of ['pre-step', 'turn-end', 'dispose']) {
    const h = await claimedNoticeHarness()
    const claim = { agent: h.parent, message: h.message, turn: 1 }
    h.claimNotice(claim)
    h.claimNotice(claim)
    await h.settleAndClean()
    assert.equal(h.pendingNoticeMeta.has(h.message.id), true, mode)
    if (mode === 'pre-step') assertOriginalNotice(await h.run(), h.message)
    else {
      h.releaseClaimedNotices(h.parent, mode === 'turn-end' ? 2 : undefined)
      if (mode === 'turn-end') {
        assert.equal(h.pendingNoticeMeta.has(h.message.id), true, 'another turn cannot release the claim')
        h.releaseClaimedNotices(h.parent, 1)
      }
    }
    assert.equal(h.pendingNoticeMeta.size, 0, mode)
  }
})

test('metadata cap preserves active notices and independent same-turn claim batches', async () => {
  const h = await claimedNoticeHarness()
  await h.deliver('p', '第二批通知', ['c2'], {
    rows: [{ childId: 'c2', label: '第二批任务' }], composeMeta: { now: 61_000, index: 3, max: 3 },
  })
  const second = h.parent.inbox.nextTurn.shift()
  h.claimNotice({ agent: h.parent, message: h.message, turn: 1 })
  h.claimNotice({ agent: h.parent, message: second, turn: 1 })
  const release = h.retainNotices(h.payload)
  release()
  assert.equal(h.pendingNoticeMeta.has(h.message.id), false)
  assert.equal(h.pendingNoticeMeta.has(second.id), true, 'a distinct claimed batch keeps its own owner')
  h.parent.inbox = undefined
  for (let index = 0; index < 257; index += 1) await h.deliver('p', '有界旧宿主通知', ['c2'])
  assert.equal(h.pendingNoticeMeta.size, 256)
  assert.equal(h.pendingNoticeMeta.has(second.id), true, 'the metadata cap cannot evict an active claim')
  h.releaseClaimedNotices(h.parent, 1)
  h.parent.inbox = { nextTurn: [], nextStep: [] }
  h.scheduleReconcileInbox('p')
  await Promise.resolve()
  assert.equal(h.pendingNoticeMeta.size, 0)
})

test('apply wires synchronous claimed notice protection before hooks cleanup and pre-step rebuilding', async () => {
  let scan
  const realSet = globalThis.setInterval
  globalThis.setInterval = (fn) => { scan = fn; return { unref() {} } }
  const main = fakeAgent({ id: 'claim-root', header: { cwd: 'C:/repo' } })
  const { inbox } = recordingInbox()
  main.agent.inbox = inbox
  main.agent.followup = (message) => inbox.nextTurn.push(message)
  const live = new Map([[main.agent.id, main.agent], ['c1', {}], ['c2', {}]])
  let settle
  const receipt = new Promise((resolve) => { settle = resolve })
  let nextChild = 0
  let harness
  try {
    harness = start({
      agents: { get: (id) => live.get(id) },
      sessions: { get: () => ({ log: [] }), flush: async () => true },
      subagents: {
        resolveMaxDepth: () => 1,
        startActivation: async () => ({ childId: `c${++nextChild}`, result: nextChild === 1 ? receipt : undefined }),
      },
    })
  } finally {
    globalThis.setInterval = realSet
  }
  harness.created({ agent: main.agent })
  harness.config.superviseNotifyOnNoProgress = true
  const realNow = Date.now
  try {
    Date.now = () => 1_000
    const delegate = harness.tools.find(({ name }) => name === 'delegate')
    for (const index of [1, 2]) await delegate.execute({
      description: `领取窗口任务${index}`, prompt: '执行', writeScope: [`C:/repo/claim${index}.js`], provider: 'p', model: 'm',
    }, { agent: main.agent, signal: new AbortController().signal })
    Date.now = () => 601_000
    scan()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(inbox.nextTurn.length, 1)
    const message = inbox.nextTurn.shift()
    const claimed = harness.handlers.get('agent/inbox/claimed')
    assert.equal(typeof claimed, 'function')
    assert.equal(harness.handlerOptions.get('agent/inbox/claimed')?.global, true)
    claimed({ agent: main.agent, message, turn: 1 })
    settle()
    await receipt
    await new Promise((resolve) => setImmediate(resolve))
    Date.now = () => 9_000_000
    const decision = await harness.handlers.get('agent/pre-step')({
      agent: main.agent, turn: 1, step: 1, messages: [message],
    }, async () => ({ kind: 'enter', messages: [message] }))
    assert.deepEqual(decision.messages[0].source.childIds, ['c2'])
    assert.match(decision.messages[0].content[0].text, /领取窗口任务2/)
    assert.match(decision.messages[0].content[0].text, /已运行 10m00s/)
    assert.match(decision.messages[0].content[0].text, /第 1\/3 次/)
  } finally {
    Date.now = realNow
  }
})

/** Hold the actual Todo append open so liveness changes happen after restoration starts. */
function blockTodoAppend(harness) {
  const append = harness.main.agent.session.append
  let started
  let release
  const entered = new Promise((resolve) => { started = resolve })
  const blocked = new Promise((resolve) => { release = resolve })
  harness.main.agent.session.append = async (...args) => {
    started()
    await blocked
    return append(...args)
  }
  return { entered, release }
}

/** Exercise the early stale branch while recording the exact downstream batch and restore calls. */
async function initialStaleRestorationHarness() {
  const h = await supervisionTurnHarness()
  const { createSupervisionTurnState } = await import('../lib/gate.js')
  const turnState = createSupervisionTurnState()
  const tracker = mod.createTodoSnapshotTracker(h.ctx)
  tracker.bind(h.main.agent)
  turnState.bindTurn(h.main.agent.id, 1)
  h.projection.todos = null
  const append = blockTodoAppend(h)
  const supervisor = mod.createSupervision({ ctx: h.ctx, config: h.config }).supervisor
  const messages = [h.message]
  const nextInputs = []
  let restoreCalls = 0
  const preStep = mod.createSupervisionPreStep({
    ctx: h.ctx, config: h.config, supervisor, supervisionTurnState: turnState,
    todoTracker: {
      ...tracker,
      restore: (...args) => { restoreCalls += 1; return tracker.restore(...args) },
    },
    nextStep: async (payload, next) => { nextInputs.push(payload.messages); return next() },
  })
  const run = (next = async () => ({ kind: 'enter', messages: nextInputs.at(-1) })) => preStep({
    agent: h.main.agent, step: 1, turn: 1, messages,
  }, next)
  return { ...h, append, supervisor, tracker, turnState, messages, nextInputs, run, restoreCalls: () => restoreCalls }
}

for (const kind of ['user', 'subagent-settled']) {
  test(`initially stale supervision preserves ${kind} arriving during todo restoration before next`, async () => {
    for (const invalidateDuringAppend of kind === 'user' ? [false, true] : [false]) {
      const h = await initialStaleRestorationHarness()
      const pending = h.run()
      await h.append.entered
      const ordinary = { id: `early-append-${kind}`, source: { kind } }
      h.messages.push(ordinary)
      if (invalidateDuringAppend) h.tracker.invalidate(h.main.agent.session)
      h.append.release()
      assert.deepEqual(await pending, { kind: 'enter', messages: [ordinary] })
      assert.deepEqual(h.nextInputs, [[ordinary]], 'next receives only the surviving ordinary input')
      assert.equal(h.turnState.isTurnActive(h.main.agent.id, 1), false)
      assert.equal(h.tracker.canRestore(h.main.agent.session), kind !== 'user')
      assert.equal(h.restoreCalls(), 1)
      assert.equal(h.writes.length, 1)
    }
  })
}

test('initially stale supervision rejects absent or auxiliary-only input after one restoration without next', async () => {
  for (const kind of [undefined, 'runtime-context', 'time-context']) {
    const h = await initialStaleRestorationHarness()
    const pending = h.run()
    await h.append.entered
    if (kind !== undefined) h.messages.push({ id: `early-append-${kind}`, source: { kind } })
    h.append.release()
    assert.deepEqual(await pending, { kind: 'reject' }, kind)
    assert.deepEqual(h.nextInputs, [], kind)
    assert.equal(h.turnState.isTurnActive(h.main.agent.id, 1), false, kind)
    assert.equal(h.restoreCalls(), 1, kind)
    assert.equal(h.writes.length, 1, kind)
  }
})

test('initially stale supervision reclassifies new live notices and restores only once across next', async () => {
  for (const mixed of [false, true]) {
    const h = await initialStaleRestorationHarness()
    const pending = h.run()
    await h.append.entered
    h.supervisor.track({ childId: h.childId, parentId: h.main.agent.id })
    const notice = supervisionMessage('new-live-notice', [h.childId])
    const ordinary = { id: 'new-settlement', source: { kind: 'subagent-settled' } }
    const expected = mixed ? [notice, ordinary] : [notice]
    h.messages.push(...expected)
    h.append.release()
    assert.deepEqual(await pending, { kind: 'enter', messages: expected })
    assert.deepEqual(h.nextInputs, [expected])
    assert.equal(h.turnState.isTurnActive(h.main.agent.id, 1), !mixed)
    assert.equal(h.restoreCalls(), 1, 'entry and downstream share a single restoration budget')
    assert.equal(h.writes.length, 1)
  }
})

test('ordinary input rescued before next preserves downstream continue and reject decisions', async () => {
  for (const kind of ['continue', 'reject']) {
    const h = await initialStaleRestorationHarness()
    const downstream = { kind, reason: 'downstream decision' }
    const pending = h.run(async () => downstream)
    await h.append.entered
    const user = { id: 'rescued-user', source: { kind: 'user' } }
    h.messages.push(user)
    h.append.release()
    assert.deepEqual(await pending, downstream)
    assert.deepEqual(h.nextInputs, [[user]])
    assert.equal(h.turnState.isTurnActive(h.main.agent.id, 1), false)
    assert.equal(h.tracker.canRestore(h.main.agent.session), false)
    assert.equal(h.restoreCalls(), 1)
  }
})

test('a concurrent user step keeps old todo eligibility invalid after an in-flight restoration', async () => {
  const h = await supervisionTurnHarness()
  h.projection.todos = null
  const append = blockTodoAppend(h)
  const pending = h.preStep()
  await append.entered
  const user = { id: 'concurrent-user', source: { kind: 'user' } }
  assert.deepEqual(await h.preStep([user], { step: 2 }), { kind: 'enter', messages: [user] })
  append.release()
  await pending
  assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined)
  h.projection.todos = null
  h.boundary.lastTurn = 2
  await h.preStep()
  assert.equal(h.writes.length, 1, 'the old restoration event must not requalify the invalidated snapshot')
})

test('deep-copied restoration events cannot requalify todos invalidated by a concurrent user step', async () => {
  const h = await supervisionTurnHarness({ copyEvents: true })
  h.projection.todos = null
  const append = blockTodoAppend(h)
  const pending = h.preStep()
  await append.entered
  const user = { id: 'copied-restoration-user', source: { kind: 'user' } }
  await h.preStep([user], { step: 2 })
  append.release()
  await pending
  assert.equal(h.writes.length, 1)
  h.projection.todos = null
  h.boundary.lastTurn = 2
  await h.preStep()
  assert.equal(h.writes.length, 1, 'the copied self event must not restore old task eligibility')
})

test('a legitimate same-content todo write during a pending restoration retains new eligibility', async () => {
  const todos = [{ content: '同样任务', status: 'in_progress' }]
  const h = await supervisionTurnHarness({ todos, copyEvents: true })
  h.projection.todos = null
  const append = blockTodoAppend(h)
  const pending = h.preStep()
  await append.entered
  await h.preStep([{ id: 'same-content-user', source: { kind: 'user' } }], { step: 2 })
  h.event('todo/write', { todos: structuredClone(todos) })
  append.release()
  await pending
  h.projection.todos = null
  h.boundary.lastTurn = 2
  await h.preStep()
  assert.equal(h.writes.length, 2, 'same content does not identify a self restoration event')
  assert.deepEqual(h.writes[1].data.todos, todos)
})

test('concurrent deep-copied restorations retain distinct origin tokens until each append settles', async () => {
  const h = await supervisionTurnHarness({ copyEvents: true })
  h.projection.todos = null
  const append = h.main.agent.session.append
  const releases = []
  let entered
  const waiting = new Promise((resolve) => { entered = resolve })
  h.main.agent.session.append = async (...args) => {
    await new Promise((resolve) => {
      releases.push(resolve)
      if (releases.length === 2) entered()
    })
    return append(...args)
  }
  const first = h.preStep()
  const second = h.preStep()
  await waiting
  await h.preStep([{ id: 'concurrent-copied-user', source: { kind: 'user' } }], { step: 2 })
  releases[0]()
  await first
  releases[1]()
  await second
  assert.equal(h.writes.length, 2)
  assert.notEqual(h.writes[0].data.source.token, h.writes[1].data.source.token)
  h.projection.todos = null
  h.boundary.lastTurn = 2
  await h.preStep()
  assert.equal(h.writes.length, 2, 'one settled append cannot release the other append origin')
})

test('unowned and already released restoration origins do not suppress legitimate todo writes', async () => {
  for (const mode of ['unknown', 'released']) {
    const h = await supervisionTurnHarness({ copyEvents: true })
    h.projection.todos = null
    await h.preStep()
    await h.preStep([{ id: `unowned-origin-${mode}`, source: { kind: 'user' } }], { step: 2 })
    const data = structuredClone(h.writes[0].data)
    if (mode === 'unknown') data.source.token = 'unowned-token'
    h.event('todo/write', data)
    h.projection.todos = null
    h.boundary.lastTurn = 2
    await h.preStep()
    assert.equal(h.writes.length, 2, mode)
  }
})

test('failed restoration releases its origin token before a later genuine todo write', async () => {
  for (const mode of ['throw', 'reject']) {
    const h = await supervisionTurnHarness({ copyEvents: true })
    let failedData
    h.projection.todos = null
    const append = h.main.agent.session.append
    h.main.agent.session.append = (type, data) => {
      failedData = structuredClone(data)
      if (mode === 'throw') throw new Error('pre-commit validation failed')
      return Promise.reject(new Error('append rejected'))
    }
    await h.preStep()
    assert.equal(h.writes.length, 0)
    await h.preStep([{ id: `failed-origin-${mode}`, source: { kind: 'user' } }], { step: 2 })
    h.event('todo/write', failedData)
    h.main.agent.session.append = append
    h.projection.todos = null
    h.boundary.lastTurn = 2
    await h.preStep()
    assert.equal(h.writes.length, 1, `${mode}: failed append must not leave its origin token owned`)
  }
})

test('workers settling while todo restoration awaits append reject and clear the supervision binding', async () => {
  for (const mode of ['settled', 'missing', 'runtime-context']) {
    const h = await supervisionTurnHarness()
    h.projection.todos = null
    const append = blockTodoAppend(h)
    const messages = [h.message]
    if (mode === 'runtime-context') messages.push({ id: 'clock', source: { kind: 'runtime-context' } })
    const pending = h.preStep(messages)
    await append.entered
    assert.match(h.main.guards[0]({ name: 'todo_write' }), /定时巡检回合/, mode)
    if (mode === 'missing') h.live.delete(h.childId)
    else h.handlers.get('subagent/end')({ id: h.childId, stopReason: 'completed' })
    append.release()
    assert.deepEqual(await pending, { kind: 'reject' }, mode)
    assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined, mode)
    assert.equal(h.writes.length, 1, 'the same step restores only once')
  }
})

test('ordinary messages arriving while todo restoration awaits append survive stale notice removal', async () => {
  for (const kind of ['user', 'subagent-settled']) {
    const h = await supervisionTurnHarness()
    h.projection.todos = null
    const messages = [h.message]
    const append = blockTodoAppend(h)
    const pending = h.preStep(undefined, {}, async () => ({ kind: 'enter', messages }))
    await append.entered
    const ordinary = { id: `during-append-${kind}`, source: { kind } }
    messages.push(ordinary)
    h.handlers.get('subagent/end')({ id: h.childId, stopReason: 'completed' })
    append.release()
    assert.deepEqual(await pending, { kind: 'enter', messages: [ordinary] }, kind)
    assert.equal(h.main.guards[0]({ name: 'todo_write' }), undefined, kind)
    assert.equal(h.writes.length, 1, kind)
  }
})

test('partial settlement while todo restoration awaits append recompiles live ids and saved rows', async () => {
  const h = await supervisionTurnHarness()
  h.live.set('other-worker', fakeAgent({ id: 'other-worker', depth: 1 }).agent)
  const { createSupervisionTurnState } = await import('../lib/gate.js')
  const s = mod.createSupervision({ ctx: h.ctx, config: h.config })
  for (const childId of [h.childId, 'other-worker']) s.supervisor.track({ childId, parentId: h.main.agent.id })
  const queued = []
  h.main.agent.followup = (message) => queued.push(message)
  await s.deliver(h.main.agent.id, '旧正文包含已结束任务', [h.childId, 'other-worker'], {
    rows: [{ childId: h.childId, label: '已结束任务' }, { childId: 'other-worker', label: '仍运行任务', startedAt: 1_000 }],
    composeMeta: { now: 61_000, index: 2, max: 3 },
  })
  const original = queued[0]
  const turnState = createSupervisionTurnState()
  const tracker = mod.createTodoSnapshotTracker(h.ctx)
  tracker.bind(h.main.agent)
  h.projection.todos = null
  const append = blockTodoAppend(h)
  const preStep = mod.createSupervisionPreStep({
    ctx: h.ctx, config: h.config, supervisor: s.supervisor, supervisionTurnState: turnState,
    todoTracker: tracker, rebuildNotice: s.rebuildNotice, nextStep: async (payload, next) => next(),
  })
  const pending = preStep({ agent: h.main.agent, step: 1, turn: 1, messages: [original] }, async () => ({
    kind: 'enter', messages: [original],
  }))
  await append.entered
  s.supervisor.forget(h.childId)
  append.release()
  const decision = await pending
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 1)
  assert.deepEqual(decision.messages[0].source.childIds, ['other-worker'])
  assert.equal(decision.messages[0].source.senderSessionId, 'other-worker')
  assert.equal(decision.messages[0].content[0].text.includes('已结束任务'), false)
  assert.match(decision.messages[0].content[0].text, /仍运行任务/)
  assert.match(decision.messages[0].content[0].text, /已运行 1m00s/)
  assert.match(decision.messages[0].content[0].text, /第 2\/3 次/)
  assert.equal(decision.messages[0].id, original.id)
  assert.equal(turnState.isTurnActive(h.main.agent.id, 1), true)
  assert.equal(h.writes.length, 1)
})

test('todo restoration refuses detached or replaced root instances while downstream waits', async () => {
  for (const mode of ['disposed', 'missing', 'replaced']) {
    const h = await supervisionTurnHarness()
    h.projection.todos = null
    await h.preStep(undefined, {}, async () => {
      if (mode === 'disposed') h.handlers.get('agent/disposed')({ agent: h.main.agent })
      if (mode === 'missing') h.live.delete(h.main.agent.id)
      if (mode === 'replaced') h.live.set(h.main.agent.id, { id: h.main.agent.id })
      return { kind: 'enter', messages: [h.message] }
    })
    assert.deepEqual(h.writes, [], mode)
  }
})

test('session event routing ignores child and foreign sessions and cleans roots on plugin disposal', async () => {
  const h = await supervisionTurnHarness()
  await h.preStep()
  const event = h.handlers.get('session/event')
  const normal = { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '巡检：正常' }] } } }
  event(h.live.get(h.childId).session, normal)
  event({ id: h.main.agent.id }, normal)
  assert.equal(h.main.guards[0]({ name: 'read' }), undefined)
  const cleanup = h.effects.find(({ label }) => label === 'orchestrator: root agents')
  assert.equal(typeof cleanup?.dispose, 'function')
  cleanup.dispose()
  assert.equal(h.main.guards.length, 0)
  h.event('todo/write', { todos: [{ content: '卸载后事件' }] })
  h.projection.todos = null
  await h.preStep()
  assert.deepEqual(h.writes, [])
})

test('todo tracker refuses unregistered roots even when the host has no agents.get method', async () => {
  const writes = []
  const agent = { id: 'root', session: { append: async (type, data) => writes.push({ type, data }) } }
  let registered = false
  const tracker = mod.createTodoSnapshotTracker({
    sessionProjections: { snapshot: () => ({ values: { todos: null } }) },
  }, { isRegistered: () => registered })
  tracker.record(agent.session, [{ content: '有效快照' }])
  await tracker.restore(agent, { turn: 1 }, {})
  assert.deepEqual(writes, [])
  registered = true
  await tracker.restore(agent, { turn: 1 }, {})
  assert.equal(writes.length, 1)
})

test('late disposal of a replaced root does not remove the new instance gate or session route', async () => {
  const h = await supervisionTurnHarness()
  const replacement = fakeAgent({ id: h.main.agent.id })
  h.live.set(replacement.agent.id, replacement.agent)
  h.created({ agent: replacement.agent })
  assert.equal(h.main.guards.length, 0)
  assert.equal(replacement.guards.length, 1)
  h.handlers.get('agent/disposed')({ agent: h.main.agent })
  assert.equal(replacement.guards.length, 1)
  h.handlers.get('session/event')(replacement.agent.session, { type: 'todo/write', data: { todos: [{ content: '新实例快照' }] } })
  h.handlers.get('session/event')(h.main.agent.session, { type: 'todo/write', data: { todos: [{ content: '旧实例事件' }] } })
  h.projection.todos = null
  const writes = []
  replacement.agent.session.append = async (type, data) => writes.push({ type, data })
  const stale = supervisionMessage('stale-after-replacement', ['gone'])
  await h.handlers.get('agent/pre-step')({ agent: replacement.agent, turn: 1, step: 1, messages: [stale] }, async () => ({ kind: 'enter', messages: [stale] }))
  assert.equal(writes[0].data.todos[0].content, '新实例快照')
})

test('todo tracker exposes explicit invalidate and forget without resurrecting empty lists', () => {
  const tracker = mod.createTodoSnapshotTracker({ sessionProjections: { snapshot: () => ({ values: { todos: [{ content: 'a' }] } }) } })
  const session = {}
  tracker.bind({ session })
  assert.equal(tracker.canRestore(session), true)
  tracker.invalidate(session)
  assert.equal(tracker.canRestore(session), false)
  tracker.record(session, [{ content: 'b' }])
  assert.equal(tracker.canRestore(session), true)
  tracker.record(session, [])
  assert.equal(tracker.canRestore(session), false)
  tracker.forget(session)
  assert.equal(tracker.canRestore(session), false)
})

test('workerAgentPreset config, session Remote, delegate description downgrade, and scenario prompt column integrate cleanly', async (t) => {
  assert.equal(mod.Config.fields.workerAgentPreset.defaultValue, '')
  assert.equal(mod.Config.fields.scenarioRoutingEntries.inner.fields.agentPreset.defaultValue, '')
  assert.equal(mod.Config.fields.scenarioRoutingEntries.inner.fields.scenarioLabel.defaultValue, '')

  const a = fakeAgent({ id: 'A' }).agent
  a.session.id = a.id
  const contexts = new Map()
  const harness = fakeCtx({
    allowed: ['delegate', 'orchestrate'],
    agents: new Map([[a.id, a]]),
    sessions: new Map([[a.id, a.session]]),
  })
  harness.ctx.systemPrompt = {
    context(entry) {
      contexts.set(entry.name, entry)
      return () => contexts.delete(entry.name)
    },
    getContextOrder: () => 50,
  }
  const services = new Map()
  const facility = {
    async open(spec) {
      const tables = new Map(Object.keys(spec.tables).map((name) => [name, new Map()]))
      let global = structuredClone(spec.global?.initial)
      return {
        table(name) {
          const rows = tables.get(name)
          return {
            entries: () => rows.entries(),
            async put(key, value) { rows.set(key, spec.tables[name].valueSchema.parse(structuredClone(value))) },
            async delete(key) { return rows.delete(key) },
          }
        },
        global: { get: () => global, async set(value) { global = value } },
        async close() {},
      }
    },
  }
  harness.ctx.get = (name) => name === 'storageDomain' ? facility : name === 'systemPrompt' ? harness.ctx.systemPrompt : services.get(name)
  harness.ctx.provide = (name, service) => {
    services.set(name, service)
    return () => services.delete(name)
  }
  services.set('typert', { register: () => () => {} })
  mod.apply(harness.ctx, harness.config)
  t.after(async () => {
    for (const { dispose } of harness.effects.toReversed()) await dispose?.()
  })

  const remote = services.get('orchestratorSession')
  const delegate = toolNamed(harness, 'delegate')
  const scoped = (scope, name) => harness.ctx.tools.getAll(scope).find((tool) => tool.name === name)
  const describe = (value) => delegate.describeFor(['delegate', 'orchestrate'], {
    enabled: true, readOnlyEnabled: false, delegateInheritContextEnabled: value,
  })

  // Fork description active when delegateInheritContextEnabled=true and workerAgentPreset=''
  harness.state.delegateInheritContextEnabled = true
  harness.state.workerAgentPreset = ''
  assert.equal(scoped(a, 'delegate').description, describe(true))

  // Setting global workerAgentPreset switches delegate description away from fork history notice
  harness.state.workerAgentPreset = 'worker-ptc'
  assert.equal((await remote.get(a.id)).config.workerAgentPreset, 'worker-ptc')
  assert.equal(scoped(a, 'delegate').description, describe(false))

  // Session override can restore '' (inherit main agent) so fork description returns
  const initial = await remote.get(a.id)
  const overridden = await remote.setConfig(a.id, {
    workerAgentPreset: '',
    scenarioRoutingEnabled: true,
    scenarioRoutingEntries: [
      { scenario: '批量处理', provider: 'p', model: 'm', reasoningEffort: 'max', agentPreset: 'worker-ptc' },
      { scenario: '验收', provider: 'p', model: 'm2', agentPreset: '__inherit__', scenarioLabel: 'QA-label' },
    ],
  }, initial.revision)
  assert.equal(overridden.config.workerAgentPreset, '')
  assert.equal(scoped(a, 'delegate').description, describe(true))

  const promptText = contexts.get('orchestrator:scenario-model-routing').text({ agent: a })
  assert.equal(overridden.config.scenarioRoutingEntries[1].scenarioLabel, 'QA-label')
  assert.doesNotMatch(promptText, /QA-label/)
  assert.match(promptText, /\| 使用场景 \| provider \| model \| reasoning_effort \| agent_preset \|/)
  assert.match(promptText, /\| 批量处理 \| `p` \| `m` \| `max` \| `worker-ptc` \|/)
  assert.match(promptText, /\| 验收 \| `p` \| `m2` \| - \| `inherit` \|/)
  assert.match(promptText, /表中列出 agent_preset 时一并填入对应层的 agent_preset 参数/)
})

test('agent/created synchronously reconciles forked child model selection against agent.options', async () => {
  const { created } = start()

  // Scenario 1a: forked child seeded with parent neon route, options requests minimax-m4 + xhigh
  const selectedA = []
  let activeA = { provider: 'magpie-anthropic', model: 'agy-cli/gemini-4-neon', reasoningEffort: 'high' }
  const { agent: childA } = fakeAgent({ id: 'child-fork-a', depth: 1 })
  childA.options = {
    provider: 'workbuddy',
    model: 'minimax-m4',
    reasoningEffort: 'xhigh',
    subagentDepth: 1,
  }
  childA.model = {
    current: () => activeA,
    select: (next) => {
      selectedA.push(next)
      activeA = next
    },
  }
  const pendingA = created({ agent: childA, source: 'create' })
  // Must run synchronously before any await so the child's first turn sees the selected route.
  assert.deepEqual(selectedA, [
    { provider: 'workbuddy', model: 'minimax-m4', reasoningEffort: 'xhigh' },
  ])
  assert.deepEqual(childA.model.current(), {
    provider: 'workbuddy',
    model: 'minimax-m4',
    reasoningEffort: 'xhigh',
  })
  await pendingA

  // Scenario 1b: forked child seeded with parent neon route, options requests hydrogen without effort
  const selectedB = []
  const { agent: childB } = fakeAgent({ id: 'child-fork-b', header: { delegationDepth: 1 } })
  childB.options = {
    provider: 'magpie-anthropic',
    model: 'agy-cli/gemini-4-hydrogen',
  }
  childB.model = {
    current: () => ({ provider: 'magpie-anthropic', model: 'agy-cli/gemini-4-neon', reasoningEffort: 'high' }),
    select: (next) => selectedB.push(next),
  }
  const pendingB = created({ agent: childB, source: 'create' })
  assert.deepEqual(selectedB, [
    { provider: 'magpie-anthropic', model: 'agy-cli/gemini-4-hydrogen' },
  ])
  assert.equal(Object.hasOwn(selectedB[0], 'reasoningEffort'), false)
  await pendingB
})

test('agent/created skips model.select for matching fork route, spawn child, and cold resume', async () => {
  const { created } = start()

  // Scenario 2: forked child options match parent seed model and reasoningEffort exactly
  const sameCalls = []
  const { agent: sameChild } = fakeAgent({ id: 'child-same', depth: 1 })
  sameChild.options = {
    provider: 'magpie-anthropic',
    model: 'agy-cli/gemini-4-neon',
    reasoningEffort: 'high',
    subagentDepth: 1,
  }
  sameChild.model = {
    current: () => ({ provider: 'magpie-anthropic', model: 'agy-cli/gemini-4-neon', reasoningEffort: 'high' }),
    select: (next) => sameCalls.push(next),
  }
  await created({ agent: sameChild, source: 'create' })
  assert.deepEqual(sameCalls, [])

  // Scenario 4: spawn child (no seed, current() falls back to agent.options)
  const spawnCalls = []
  const { agent: spawnChild } = fakeAgent({ id: 'child-spawn', depth: 1 })
  spawnChild.options = {
    provider: 'commandcode',
    model: 'deepseek/deepseek-v4.1-flash',
    reasoningEffort: 'max',
    subagentDepth: 1,
  }
  spawnChild.model = {
    current: () => ({
      provider: spawnChild.options.provider,
      model: spawnChild.options.model,
      reasoningEffort: spawnChild.options.reasoningEffort,
    }),
    select: (next) => spawnCalls.push(next),
  }
  await created({ agent: spawnChild, source: 'create' })
  assert.deepEqual(spawnCalls, [])

  // Scenario 5: cold resume (source === 'resume') must never overwrite persisted selection
  const resumeCalls = []
  const { agent: resumedChild } = fakeAgent({ id: 'child-resume', header: { delegationDepth: 1 } })
  resumedChild.options = {
    provider: 'workbuddy',
    model: 'minimax-m4',
    reasoningEffort: 'xhigh',
  }
  resumedChild.model = {
    current: () => ({ provider: 'magpie-anthropic', model: 'agy-cli/gemini-4-neon', reasoningEffort: 'high' }),
    select: (next) => resumeCalls.push(next),
  }
  await created({ agent: resumedChild, source: 'resume' })
  assert.deepEqual(resumeCalls, [])
})

test('agent/created reconciles forked child when only reasoningEffort differs', async () => {
  const { created } = start()

  // Scenario 3a: same provider/model, different target reasoningEffort
  const callsA = []
  const { agent: childA } = fakeAgent({ id: 'child-effort-change', depth: 1 })
  childA.options = {
    provider: 'magpie-responses',
    model: 'chu-codex/gpt-6.1-sol',
    reasoningEffort: 'xhigh',
    subagentDepth: 1,
  }
  childA.model = {
    current: () => ({ provider: 'magpie-responses', model: 'chu-codex/gpt-6.1-sol', reasoningEffort: 'high' }),
    select: (next) => callsA.push(next),
  }
  await created({ agent: childA, source: 'create' })
  assert.deepEqual(callsA, [
    { provider: 'magpie-responses', model: 'chu-codex/gpt-6.1-sol', reasoningEffort: 'xhigh' },
  ])

  // Scenario 3b: same provider/model, target omits reasoningEffort -> key must be omitted
  const callsB = []
  const { agent: childB } = fakeAgent({ id: 'child-effort-omit', depth: 1 })
  childB.options = {
    provider: 'magpie-responses',
    model: 'chu-codex/gpt-6.1-sol',
    subagentDepth: 1,
  }
  childB.model = {
    current: () => ({ provider: 'magpie-responses', model: 'chu-codex/gpt-6.1-sol', reasoningEffort: 'high' }),
    select: (next) => callsB.push(next),
  }
  await created({ agent: childB, source: 'create' })
  assert.deepEqual(callsB, [
    { provider: 'magpie-responses', model: 'chu-codex/gpt-6.1-sol' },
  ])
  assert.equal(Object.hasOwn(callsB[0], 'reasoningEffort'), false)

  // Scenario 3c: current omits reasoningEffort, target sets one
  const callsC = []
  const { agent: childC } = fakeAgent({ id: 'child-effort-add', depth: 1 })
  childC.options = {
    provider: 'magpie-responses',
    model: 'chu-codex/gpt-6.1-sol',
    reasoningEffort: 'max',
    subagentDepth: 1,
  }
  childC.model = {
    current: () => ({ provider: 'magpie-responses', model: 'chu-codex/gpt-6.1-sol' }),
    select: (next) => callsC.push(next),
  }
  await created({ agent: childC, source: 'create' })
  assert.deepEqual(callsC, [
    { provider: 'magpie-responses', model: 'chu-codex/gpt-6.1-sol', reasoningEffort: 'max' },
  ])
})

test('agent/created and syncDelegatedChildModel safely skip root agents, incomplete options, and warn on errors', async () => {
  const { created, logs } = start()

  // Scenario 6a: root agent (not a delegated child) is never touched
  const rootCalls = []
  const { agent: root } = fakeAgent({ id: 'root-main' })
  root.options = { provider: 'workbuddy', model: 'minimax-m4', reasoningEffort: 'xhigh' }
  root.model = {
    current: () => ({ provider: 'magpie-anthropic', model: 'agy-cli/gemini-4-neon', reasoningEffort: 'high' }),
    select: (next) => rootCalls.push(next),
  }
  await created({ agent: root, source: 'create' })
  assert.deepEqual(rootCalls, [])

  // Scenario 6b: delegated child missing provider or model is skipped
  const missingCalls = []
  for (const options of [
    { provider: '', model: 'minimax-m4', subagentDepth: 1 },
    { provider: 'workbuddy', model: '   ', subagentDepth: 1 },
    { subagentDepth: 1 },
  ]) {
    const { agent: child } = fakeAgent({ id: 'child-missing', depth: 1 })
    child.options = options
    child.model = {
      current: () => ({ provider: 'p', model: 'm' }),
      select: (next) => missingCalls.push(next),
    }
    await created({ agent: child, source: 'create' })
  }
  assert.deepEqual(missingCalls, [])

  // Scenario 6c: undefined current() or missing model API skips without error
  const emptyCurrentCalls = []
  const { agent: noCurrent } = fakeAgent({ id: 'child-no-current', depth: 1 })
  noCurrent.options = { provider: 'workbuddy', model: 'minimax-m4', subagentDepth: 1 }
  noCurrent.model = {
    current: () => undefined,
    select: (next) => emptyCurrentCalls.push(next),
  }
  await created({ agent: noCurrent, source: 'create' })
  assert.deepEqual(emptyCurrentCalls, [])
  assert.equal(mod.syncDelegatedChildModel({ id: 'child-no-model', options: { provider: 'p', model: 'm', subagentDepth: 1 } }), false)

  // Scenario 6d: model.select() throwing logs a warning and does not break agent/created
  const { agent: throwingSelect } = fakeAgent({ id: 'child-throw-select', depth: 1 })
  throwingSelect.options = { provider: 'workbuddy', model: 'minimax-m4', subagentDepth: 1 }
  throwingSelect.model = {
    current: () => ({ provider: 'magpie-anthropic', model: 'agy-cli/gemini-4-neon' }),
    select: () => { throw new Error('session closed') },
  }
  await assert.doesNotReject(() => created({ agent: throwingSelect, source: 'create' }))
  assert.equal(logs.warn.some((line) => line.includes('child-throw-select') && line.includes('session closed')), true)

  // Scenario 6e: model.current() throwing logs a warning and does not break agent/created
  const { agent: throwingCurrent } = fakeAgent({ id: 'child-throw-current', depth: 1 })
  throwingCurrent.options = { provider: 'workbuddy', model: 'minimax-m4', subagentDepth: 1 }
  throwingCurrent.model = {
    current: () => { throw new Error('projection unavailable') },
    select: () => { throw new Error('must not be called') },
  }
  await assert.doesNotReject(() => created({ agent: throwingCurrent, source: 'create' }))
  assert.equal(logs.warn.some((line) => line.includes('child-throw-current') && line.includes('projection unavailable')), true)
})

test('handoff receipts carry the recency reminder while the tool surface and system prompt stay stable and only repeated polling concludes', async () => {
  const sections = []
  const contexts = []
  const child = fakeAgent({ id: 'handoff-child', depth: 1 }).agent
  child.status = 'running'
  let seq = 0
  const h = start({
    agents: new Map([[child.id, child]]),
    subagents: {
      resolveMaxDepth: () => 1,
      resolveName: async (_parent, target) => target,
      startActivation: async () => ({ childId: 'handoff-child', runId: `run-${++seq}` }),
    },
  }, (harness) => {
    harness.ctx.systemPrompt = {
      getSectionOrder: (name) => name === 'TOOL_SUBAGENT' ? 3100 : undefined,
      getContextOrder: (name) => name === 'SUBAGENT_DELEGATION' ? 130 : undefined,
      section(definition) { sections.push(definition); return () => {} },
      context(definition) { contexts.push(definition); return () => {} },
    }
  })
  const { agent, guards, restricted, registered } = fakeAgent({ id: 'root-handoff', header: { cwd: process.cwd() } })
  const exec = { agent, signal: new AbortController().signal }
  const inputs = []
  const conclusions = []
  exec.concludeTurn = () => { conclusions.push('root') }
  exec.agent.inject = (input) => inputs.push(input)
  await h.created({ agent: exec.agent, source: 'create' })

  const preStep = h.handlers.get('agent/pre-step')
  const stopping = (frame) => h.handlers.get('agent/turn-stopping')(frame)
  const assistant = (turn, content) => h.handlers.get('session/event')(exec.agent.session, {
    type: 'assistant/message', data: { turn, message: { content } },
  })
  const promptSnapshot = () => [
    ...sections.map((definition) => ['section', definition.name, definition.order, definition.replacement, definition.retirement, definition.interpolate, definition.text({ agent: exec.agent })]),
    ...contexts.map((definition) => ['context', definition.name, definition.order, definition.interpolate, definition.text({ agent: exec.agent })]),
  ]
  const toolNames = () => h.ctx.tools.getAll(exec.agent).map(({ name }) => name)
  const governed = ['delegate', 'orchestrate', 'delegate_status', 'send_message']
  const surfaceBefore = toolNames()
  const promptBefore = promptSnapshot()
  const registeredBefore = h.tools.length
  const guardBefore = [...guards]
  for (const name of governed) assert.equal(surfaceBefore.includes(name), true, name)
  assert.equal(surfaceBefore.includes('worktree_manage'), true)
  assert.equal(surfaceBefore.includes('todo_write'), true)
  assert.deepEqual(promptBefore.map(([kind, name, order]) => [kind, name, order]), [
    ['section', ROOT_RULES_SECTION, 3101],
    ['section', SCENARIO_ROUTING_SECTION, 3102],
    ['context', 'orchestrator:child-write-scope-override', 130],
    ['context', 'orchestrator:root-capacity', 131],
  ])
  const postExecute = h.handlers.get('tools/post-execute')
  assert.equal(typeof postExecute, 'function')

  // Step 1: a silent successful delegate handoff carries its own reminder and leaves the turn open.
  const frame10 = { ...exec, turn: 10, step: 1, messages: [{ source: { kind: 'user' } }] }
  await preStep(frame10, async () => ({ kind: 'enter', messages: frame10.messages }))
  assistant(10, [{ type: 'thinking', thinking: 'dispatching' }, { type: 'tool-call', name: 'delegate' }])
  const delegateTool = toolNamed(h, 'delegate')
  const delegateArgs = { ...isolatedClaim, isolation: 'shared', writeScope: ['a.js'] }
  const launch = await delegateTool.execute(delegateArgs, exec)
  assert.equal(launch.subagentId, 'handoff-child')
  assert.deepEqual(conclusions, [], 'delegate success never calls concludeTurn')
  const delegateReceipt = delegateTool.output.render(delegateArgs, launch)
  assert.equal(delegateReceipt.length, 1)
  assert.equal(delegateReceipt[0].type, 'text')
  assert.equal(delegateReceipt[0].text, `已启动子代理 handoff-child\n${HANDOFF_RECENCY_REMINDER}`)
  assert.equal(delegateReceipt[0].text.endsWith(`\n${HANDOFF_RECENCY_REMINDER}`), true)
  h.handlers.get('tools/result')({ ...exec, name: 'delegate', callId: 'delegate-1' }, { isError: false, concludesTurn: false })
  await stopping(frame10)
  assert.deepEqual(inputs, [], 'a silent delegate handoff never injects orchestrator-handoff-summary')

  // Step 2: a successful send_message delivery with visible assistant text does the same.
  const frame11 = { ...exec, turn: 11, step: 1, messages: [{ source: { kind: 'user' } }] }
  await preStep(frame11, async () => ({ kind: 'enter', messages: frame11.messages }))
  assistant(11, [{ type: 'text', text: '已派发子代理处理。' }])
  const deliveredText = `message delivered to agent ${child.id}`
  const hostReceipt = { isError: false, value: { messageId: 'accepted-1' }, content: [{ type: 'text', text: deliveredText }] }
  const sendExec = { ...exec, name: 'send_message', arguments: { agent: child.id, message: '请继续处理。' } }
  const sent = await h.handlers.get('tools/execute')(sendExec, async () => hostReceipt)
  assert.deepEqual(conclusions, [], 'send_message success never calls concludeTurn')
  assert.notEqual(sent, hostReceipt)
  assert.equal(sent.isError, false)
  assert.equal(sent.value, hostReceipt.value)
  assert.equal(hostReceipt.content[0].text, deliveredText, 'the host receipt is not mutated')
  assert.equal(sent.content[0].text, `${deliveredText}\n${HANDOFF_RECENCY_REMINDER}`)
  h.handlers.get('tools/result')(sendExec, { isError: false, concludesTurn: false })
  await stopping(frame11)
  await stopping(frame11)
  assert.deepEqual(inputs, [], 'neither silent nor visible handoffs inject notices')

  // DSH 0.3.0 re-renders a successful tools/execute wrapper result through output.render.
  // tools/post-execute must restore the reminder on canonical content while the host
  // keeps its own isError, value and deferred additionalContexts unchanged.
  const deferred = { id: 'deferred-1', source: { kind: 'runtime-context' } }
  const canonical = {
    isError: false, value: sent.value, content: [{ type: 'text', text: deliveredText }], additionalContexts: [deferred],
  }
  const projected = await postExecute(sendExec, canonical, async () => ({ kind: 'accept' }))
  assert.equal(projected.kind, 'accept')
  assert.equal(Object.hasOwn(projected, 'value'), false, 'post-execute never replaces the messageId value')
  assert.equal(Object.hasOwn(projected, 'isError'), false)
  assert.equal(projected.content[0].text, `${deliveredText}\n${HANDOFF_RECENCY_REMINDER}`)
  assert.equal(projected.content[0].text.split(HANDOFF_RECENCY_REMINDER).length - 1, 1)
  assert.equal(canonical.content[0].text, deliveredText, 'canonical content is not mutated in place')
  assert.equal(canonical.isError, false)
  assert.equal(canonical.value.messageId, 'accepted-1')
  assert.deepEqual(canonical.additionalContexts, [deferred])
  const projectedAgain = await postExecute(sendExec, { ...canonical, content: projected.content }, async () => ({ kind: 'accept' }))
  assert.deepEqual(projectedAgain, { kind: 'accept' }, 'projection is idempotent')
  const blocked = { kind: 'block', feedback: [{ type: 'text', text: 'blocked downstream' }] }
  assert.equal(await postExecute(sendExec, canonical, async () => blocked), blocked, 'downstream block decisions stay untouched')
  assert.deepEqual(await postExecute({ ...sendExec, agent: child }, canonical, async () => ({ kind: 'accept' })), { kind: 'accept' },
    'an unmarked execution is not given the reminder')
  const replaced = { kind: 'accept', content: [{ type: 'text', text: 'replacement text' }] }
  const afterReplacement = await postExecute(sendExec, canonical, async () => replaced)
  assert.equal(afterReplacement.kind, 'accept')
  assert.equal(afterReplacement.content[0].text, `replacement text\n${HANDOFF_RECENCY_REMINDER}`)
  assert.equal(replaced.content[0].text, 'replacement text', 'a downstream content decision is not mutated')
  const emptyAccept = await postExecute(sendExec, canonical, async () => ({ kind: 'accept', content: undefined }))
  assert.equal(emptyAccept.content[0].text, `${deliveredText}\n${HANDOFF_RECENCY_REMINDER}`,
    'an undefined downstream content field keeps the canonical receipt text')

  // A failed delivery is neither marked nor extended by post-execute.
  const failedExec = { ...exec, name: 'send_message', arguments: { agent: child.id, message: 'x' } }
  const failedReceipt = { isError: true, content: [{ type: 'text', text: 'Error: delivery refused' }] }
  assert.equal(await h.handlers.get('tools/execute')(failedExec, async () => failedReceipt), failedReceipt)
  assert.deepEqual(await postExecute(failedExec, failedReceipt, async () => ({ kind: 'accept' })), { kind: 'accept' })

  // Neither handoff changed the tool table, the system prompt or any guard.
  assert.deepEqual(toolNames(), surfaceBefore, 'successful handoffs add or remove no tools')
  assert.deepEqual(promptSnapshot(), promptBefore, 'system prompt sections stay byte-for-byte identical')
  assert.equal(h.tools.length, registeredBefore, 'no registration or description re-render was triggered')
  assert.deepEqual(guards, guardBefore)
  assert.deepEqual(restricted, [])
  assert.deepEqual(registered, [])
  assert.equal(h.ctx.tools.registered('delegate')?.name, 'delegate')
  assert.equal(h.ctx.tools.registered('send_message')?.name, 'send_message')

  // tools/pre-execute no longer denies or forcibly concludes any post-handoff tool.
  const preExecute = h.handlers.get('tools/pre-execute')
  for (const name of governed) {
    let concluded = 0
    const decision = await preExecute(
      { ...exec, name, arguments: {}, concludeTurn() { concluded += 1 } },
      async () => ({ kind: 'continue' }),
    )
    assert.equal(decision.kind, 'continue', name)
    assert.equal(concluded, 0, name)
  }
  let allowedConcluded = 0
  const allowed = await preExecute(
    { ...exec, name: 'todo_write', arguments: {}, concludeTurn() { allowedConcluded += 1 } },
    async () => ({ kind: 'continue' }),
  )
  assert.equal(allowed.kind, 'continue', 'an ordinary tool stays allowed')
  assert.equal(allowedConcluded, 0, 'an ordinary tool is no longer concluded by a closing step')
  assert.deepEqual(conclusions, [])

  // Continuous identical delegate_status polling still calls concludeTurn on the
  // second observation through the real delegate_status wrapper.
  const pollFrame = { ...exec, turn: 12, step: 1, messages: [{ source: { kind: 'user' } }] }
  await preStep(pollFrame, async () => ({ kind: 'enter', messages: pollFrame.messages }))
  const status = toolNamed(h, 'delegate_status')
  const poll = (step) => ({ ...exec, name: 'delegate_status', callId: `poll-${step}`, concludeTurn() { conclusions.push(`poll-${step}`) } })
  const firstPoll = poll(1)
  const firstAnswer = await status.execute({ action: 'query' }, firstPoll)
  assert.equal(firstAnswer.details.counts.running, 1)
  h.handlers.get('tools/result')(firstPoll, { isError: false, concludesTurn: false })
  assert.deepEqual(conclusions, [])
  const pollFrame2 = { ...exec, turn: 12, step: 2, messages: [] }
  await preStep(pollFrame2, async () => ({ kind: 'enter', messages: pollFrame2.messages }))
  const secondPoll = poll(2)
  const secondAnswer = await status.execute({ action: 'query' }, secondPoll)
  assert.equal(secondAnswer.details.counts.running, 1)
  assert.deepEqual(conclusions, ['poll-2'], 'only repeated identical polling concludes the turn')
  h.handlers.get('tools/result')(secondPoll, { isError: false, concludesTurn: true })
  await stopping(pollFrame2)
  assert.deepEqual(inputs, [])
  assert.equal(inputs.some((input) => input?.source?.kind === 'orchestrator-handoff-summary'), false)
  assert.deepEqual(toolNames(), surfaceBefore)
  assert.deepEqual(promptSnapshot(), promptBefore)
})

test('shared tools pass external cwd to the host without inferring access from chat', async (t) => {
  const root = temporaryTree(t, 'dsh-index-2a-sources-')
  const workspace = path.join(root, 'workspace')
  const external = path.join(root, 'external')
  const unapproved = path.join(root, 'unapproved')
  const stale = path.join(root, 'stale')
  for (const directory of [workspace, external, unapproved, stale]) fs.mkdirSync(directory)
  const delegateSpecs = []
  const batchSpecs = []
  const subagents = {
    resolveMaxDepth: () => 1,
    async startActivation(spec) {
      if (typeof spec.label === 'string' && spec.label.startsWith('orchestrate ')) {
        batchSpecs.push(spec)
        return {
          childId: 'index-batch-' + batchSpecs.length,
          result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      }
      delegateSpecs.push(spec)
      return { childId: 'index-delegate-' + delegateSpecs.length }
    },
  }
  const h = start({ subagents })
  const lookups = []
  h.ctx.workingDirectory = { get(session) { lookups.push(session); return workspace } }
  const exec = staleHeaderExec('root-index-2a', stale)
  const delegate = toolNamed(h, 'delegate')
  const orchestrate = toolNamed(h, 'orchestrate')
  const task = (extra) => ({ ...isolatedClaim, isolation: 'shared', ...extra })
  const batchArgs = (extra) => ({
    isolation: 'shared', provider: 'p', model: 'm', items: [1], stages: [{ name: 's', prompt: 'p' }], ...extra,
  })
  await delegate.execute(task({ cwd: external, writeScope: ['inside.txt'] }), exec)
  const result = await orchestrate.execute(batchArgs({ cwd: external, writeScope: ['other.txt'] }), exec)
  assert.equal(result.errors.length, 0)
  assert.equal(delegateSpecs[0].cwd, external)
  assert.equal(batchSpecs[0].cwd, external)
  assert.ok(lookups.every((session) => session === exec.agent.session))
})

test('M13-59: root capacity uses only the dynamic official context; static prompt sections and tools stay stable', () => {
  const sections = []
  const contexts = []
  const root = fakeAgent({ id: 'root-m13-59', header: { cwd: process.cwd() } })
  const child = fakeAgent({ id: 'child-m13-59', depth: 1 }).agent
  const resumed = { id: 'resumed-m13-59', options: {}, session: { header: { delegationDepth: 1 } } }
  // `surface` explicitly includes run_code for PTC; the allowed list only governs admission.
  const allowed = [...mod.DEFAULT_ALLOWED_TOOLS]
  const observed = []
  let reading = { running: 1, limit: 3 }
  const h = start({
    allowed,
    surface: [...SURFACE_TOOLS, 'run_code'],
    subagents: {
      resolveMaxDepth: () => 1,
      capacityOf: (caller) => {
        observed.push(caller)
        if (reading === 'throw') throw new Error('capacity unavailable')
        return reading
      },
    },
  }, (harness) => {
    harness.ctx.systemPrompt = {
      getSectionOrder: (name) => name === 'TOOL_SUBAGENT' ? 3100 : undefined,
      getContextOrder: (name) => name === 'SUBAGENT_DELEGATION' ? 130 : undefined,
      section(definition) { sections.push(definition); return () => {} },
      context(definition) { contexts.push(definition); return () => {} },
    }
  })
  assert.deepEqual(sections.map(({ name, order }) => ({ name, order })), [
    { name: ROOT_RULES_SECTION, order: 3101 },
    { name: SCENARIO_ROUTING_SECTION, order: 3102 },
  ])
  assert.equal(ROOT_RULES_SECTION, 'orchestrator:root-rules')
  assert.equal(SCENARIO_ROUTING_SECTION, 'orchestrator:scenario-model-routing')
  const [rules, routing] = sections
  assert.equal(rules.replacement, ROOT_RULES_REPLACEMENT)
  assert.equal(rules.retirement, ROOT_RULES_RETIREMENT)
  assert.equal(routing.replacement, SCENARIO_ROUTING_REPLACEMENT)
  assert.equal(routing.retirement, SCENARIO_ROUTING_RETIREMENT)
  assert.equal(rules.interpolate, false)
  assert.equal(routing.interpolate, false)
  assert.equal(typeof rules.text, 'function')
  assert.equal(typeof routing.text, 'function')
  const capacityContext = contexts.find(({ name }) => name === 'orchestrator:root-capacity')
  assert.ok(capacityContext, 'root capacity has its own official context hook')
  assert.equal(capacityContext.order, 131, 'root capacity follows the existing dynamic child context')
  assert.equal(capacityContext.interpolate, false)
  const step = (agent, declarations) => ({ agent, declarations })
  const rootStep = () => step(root.agent, h.ctx.tools.getAll(root.agent))
  const hint = (text) => text.match(/当前子代理并发(?:容量|上限)[^\n]*?勿超额派发。/g) ?? []
  const tip = (text, expected) => {
    const found = hint(text)
    assert.deepEqual(found, [expected], 'the capacity hint is emitted exactly once: ' + text)
  }
  const staticTexts = [rootStep(), step(root.agent, [{ name: 'read' }]), step(child, [])]
  const assertStatic = (label) => {
    for (const toolStep of staticTexts) {
      for (const section of sections) assert.equal(hint(section.text({ agent: root.agent, toolStep })).length, 0, label + ': ' + section.name)
    }
    assert.equal(observed.length, 0, label + ': reading static sections, routing or tools never polls capacity')
  }
  // Native and PTC share a single policy section, independent of the tool table.
  const toolsBefore = h.ctx.tools.getAll(root.agent)
  assert.deepEqual(namesOf(toolsBefore), [...allowed, 'run_code'])
  const delegateBefore = toolsBefore.find(({ name }) => name === 'delegate')
  const orchestrateBefore = toolsBefore.find(({ name }) => name === 'orchestrate')
  assert.doesNotMatch(delegateBefore.description + orchestrateBefore.description, /主代理/)
  const policy = rules.text({ agent: root.agent })
  assert.match(policy, /^主代理仅规划/)
  assert.equal(rules.text({ agent: root.agent, toolStep: rootStep() }), policy)
  assert.equal(rules.text({ agent: root.agent, toolStep: { agent: child, declarations: [] } }), policy)
  assert.equal(rules.text({ agent: child, toolStep: rootStep() }), '')
  const fallbackText = rules.text({ agent: root.agent, toolStep: step(root.agent, [{ name: 'read' }]) })
  assert.match(fallbackText, /主代理仅规划，执行工作默认交给子代理。/)
  assert.equal(hint(fallbackText).length, 0, 'even the no-dispatch fallback root rule has no live capacity')
  assertStatic('initial')
  // Exercise the real plugin registry in the same step: capture declarations first, then
  // compare by reference against both native includes() and PTC Map lookup of get/getAll.
  const nativeDeclarations = h.ctx.tools.getAll(root.agent)
  const sdkDeclarations = h.ctx.tools.registrations.getAll(root.agent)
  assert.deepEqual(namesOf(sdkDeclarations), namesOf(nativeDeclarations))
  for (const declared of sdkDeclarations) assert.equal(nativeDeclarations.includes(declared), true)

  const projectedNames = new Set(['delegate', 'orchestrate', 'delegate_status'])
  const rawHostDeclarations = new Map(nativeDeclarations.filter(({ name }) => !projectedNames.has(name)).map((definition) => [definition.name, h.ctx.tools.registered(definition.name, root.agent)]))
  const ptcBindings = new Map(sdkDeclarations.map((definition) => [definition.name, definition]))
  const assertPluginReferences = (label) => {
    for (const declared of nativeDeclarations) {
      const fresh = h.ctx.tools.getAll(root.agent)
      const fromPlugin = fresh.find(({ name }) => name === declared.name)
      const fromSdk = h.ctx.tools.get(declared.name, root.agent)
      assert.equal(fromPlugin, ptcBindings.get(declared.name), label + ': native declaration kept')
      assert.equal(fromSdk, fromPlugin, label + ': plugin get shares the SDK declaration')
      assert.equal(nativeDeclarations.includes(fromPlugin), true, label + ': native includes(getAll)')
      assert.equal(nativeDeclarations.includes(fromSdk), true, label + ': native includes(get)')
      assert.equal(ptcBindings.get(declared.name) === fromPlugin, true, label + ': PTC binding === getAll')
      assert.equal(ptcBindings.get(declared.name) === fromSdk, true, label + ': PTC binding === get')
      const raw = h.ctx.tools.registered(declared.name, root.agent)
      assert.ok(raw, label + ': raw host lookup exists')
      assert.equal(raw === declared, !projectedNames.has(declared.name), label + ': registered passes raw only for unprojected declarations')
      if (!projectedNames.has(declared.name)) assert.equal(raw, declared, label + ': raw host definition is unchanged')
      if (!projectedNames.has(declared.name)) assert.equal(raw, rawHostDeclarations.get(declared.name), label + ': host raw definition survives')
      if (!projectedNames.has(declared.name)) assert.equal(nativeDeclarations.includes(raw), true, label + ': native includes(raw)')
    }
  }
  assertPluginReferences('captured tool step')
  // The PTC transport is the only declaration on its root ToolStep. The pre-existing
  // no-dispatch fallback emits the static root rule, not a second dynamic capacity hint.
  const ptcStep = step(root.agent, [{ name: 'run_code' }])
  const ptcRules = rules.text({ agent: root.agent, toolStep: ptcStep })
  assert.match(ptcRules, /主代理仅规划，执行工作默认交给子代理。/)
  observed.length = 0
  tip(ptcRules + capacityContext.text({ agent: root.agent, toolStep: ptcStep }), '当前子代理并发容量 1/3（剩余 2），勿超额派发。')
  assertPluginReferences('dynamic evaluation')
  assert.equal(observed.length, 1, 'only the capacity context polled; strict declaration lookups did not')
  const contextText = capacityContext.text({ agent: root.agent, toolStep: rootStep() })
  tip(rules.text({ agent: root.agent, toolStep: rootStep() }) + contextText, '当前子代理并发容量 1/3（剩余 2），勿超额派发。')
  assert.deepEqual(observed, [root.agent, root.agent], 'only the two capacity-context evaluations polled the root capacity')
  for (const [label, next, expected] of [
    ['running increases', { running: 2, limit: 3 }, '当前子代理并发容量 2/3（剩余 1），勿超额派发。'],
    ['running decreases', { running: 0, limit: 3 }, '当前子代理并发容量 0/3（剩余 3），勿超额派发。'],
    ['over budget', { running: 5, limit: 3 }, '当前子代理并发容量 5/3（剩余 0），勿超额派发。'],
    ['limit increases', { running: 2, limit: 6 }, '当前子代理并发容量 2/6（剩余 4），勿超额派发。'],
    ['running unknown', { running: null, limit: 6 }, '当前子代理并发上限 6，勿超额派发。'],
    ['bound only', { limit: 7 }, '当前子代理并发上限 7，勿超额派发。'],
    ['missing', null, ''],
    ['undefined', undefined, ''],
    ['empty object', {}, ''],
    ['zero limit', { running: 0, limit: 0 }, ''],
    ['negative running', { running: -1, limit: 3 }, ''],
    ['fractional running', { running: 1.5, limit: 3 }, ''],
    ['host available is normalized from running/limit', { running: 1, limit: 3, available: 'many' }, '当前子代理并发容量 1/3（剩余 2），勿超额派发。'],
    ['string reading', 'unavailable', ''],
    ['array reading', [], ''],
    ['throwing', 'throw', ''],
    ['recovered', { running: 1, limit: 3 }, '当前子代理并发容量 1/3（剩余 2），勿超额派发。'],
  ]) {
    reading = next
    observed.length = 0
    const text = capacityContext.text({ agent: root.agent, toolStep: rootStep() })
    if (expected) tip(text, expected)
    else assert.equal(text, '', label + ': no valid reading means no hint')
    assert.deepEqual(observed, [root.agent], label + ': the context reads once per evaluation')
    for (const section of sections) {
      assert.equal(hint(section.text({ agent: root.agent, toolStep: rootStep() })).length, 0, label + ': static section')
    }
    assert.equal(observed.length, 1, label + ': static sections never read capacity')
    const readsBeforeLookup = observed.length
    assertPluginReferences(label)
    assert.equal(observed.length, readsBeforeLookup, label + ': strict reference lookups do not read capacity')
    const after = h.ctx.tools.getAll(root.agent)
    assert.equal(after.find(({ name }) => name === 'delegate'), delegateBefore, label + ': delegate keeps its reference')
    assert.equal(after.find(({ name }) => name === 'orchestrate'), orchestrateBefore, label + ': orchestrate keeps its reference')
    assert.doesNotMatch(delegateBefore.description, /子代理并发|并发上限/, label)
    assert.doesNotMatch(orchestrateBefore.description, /子代理并发|并发上限/, label)
  }
  // Empty dispatch toolStep triggers the static fallback rule (opaque names are kept) while
  // delegate/orchestrate are not declared; this synthetic no-dispatch request has no hint.
  for (const labels of [['read'], ['read', 'unknown']]) {
    const text = rules.text({ agent: root.agent, toolStep: step(root.agent, labels.map((name) => ({ name }))) })
    assert.match(text, /主代理仅规划，执行工作默认交给子代理。/)
    assert.equal(hint(text).length, 0)
  }
  assert.equal(rules.text({ agent: root.agent, toolStep: rootStep() }), fallbackText)
  assert.match(fallbackText, /本轮工具表限定主代理可调用范围/)
  observed.length = 0
  assertStatic('after changes')
  reading = { running: 1, limit: 3 }
  for (const [agent, why] of [[child, 'delegated child'], [resumed, 'resumed managed child'], [undefined, 'missing agent'], [null, 'null agent']]) {
    assert.equal(capacityContext.text({ agent, toolStep: rootStep() }), '', why + ' has no root capacity hint')
  }
  assert.deepEqual(observed, [], 'non-root contexts do not poll capacity')
  h.state.enabled = false
  assert.equal(capacityContext.text({ agent: root.agent, toolStep: rootStep() }), '', 'disabled dispatch has no capacity hint')
  assert.equal(hint(rules.text({ agent: root.agent, toolStep: rootStep() })).length, 0)
  assert.equal(routing.text({ agent: root.agent }), '', 'disabled dispatch omits static routing too')
  h.state.enabled = true
  // Static scenario routing stays independent of live capacity and keeps its existing gating.
  assert.equal(routing.text({ agent: root.agent }), '')
  h.state.scenarioRoutingEnabled = true
  h.state.scenarioRoutingEntries = [
    { scenario: '重构', provider: 'sw', model: 'sw-m', reasoningEffort: 'high' },
    { scenario: '停用场景', provider: 'off', model: 'off-m', enabled: false },
  ]
  const routingText = routing.text({ agent: root.agent })
  assert.match(routingText, /子代理自定义情形模型指定（dsh-orchestrator）/)
  assert.match(routingText, /\| 重构 \| `sw` \| `sw-m` \| `high` \|/)
  assert.equal(routingText.includes('停用场景'), false, 'an explicitly disabled entry is omitted')
  assert.equal(hint(routingText).length, 0)
  h.state.scenarioRoutingEnabled = false
  h.state.scenarioRoutingEntries = [{ scenario: '显式开启', provider: 'on', model: 'on-m', enabled: true }]
  assert.match(routing.text({ agent: root.agent }), /\| 显式开启 \| `on` \| `on-m` \|/)
  assert.equal(routing.text({ agent: root.agent, toolStep: { agent: root.agent, declarations: [] } }).includes('显式开启'), true)
  assert.equal(routing.text({ agent: child }), '')
  assert.deepEqual(contexts.map(({ name, order }) => ({ name, order })), [
    { name: 'orchestrator:child-write-scope-override', order: 130 },
    { name: 'orchestrator:root-capacity', order: 131 },
  ])
  for (const definition of contexts) assert.equal(definition.interpolate, false)
  assert.equal(contexts[0].text({ agent: root.agent }), '')
  assert.equal(contexts[0].text({ agent: child }), '')
})

test('M13-59: context-only hosts keep static names and add exactly one root capacity context', () => {
  const contexts = []
  const root = fakeAgent({ id: 'root-p2c-legacy-context', header: { cwd: process.cwd() } })
  const child = fakeAgent({ id: 'child-p2c-legacy-context', depth: 1 }).agent
  let reading = { running: 2, limit: 4 }
  let unavailable = false
  const h = start({
    subagents: {
      resolveMaxDepth: () => 1,
      capacityOf: (caller) => {
        if (unavailable) throw new Error('capacity unavailable')
        return caller === root.agent ? reading : { running: 0, limit: 1 }
      },
    },
  }, (harness) => {
    harness.ctx.systemPrompt = {
      getContextOrder: (name) => name === 'SUBAGENT_DELEGATION' ? 55 : undefined,
      context(definition) { contexts.push(definition); return () => {} },
    }
  })
  assert.deepEqual(contexts.map(({ name, order }) => ({ name, order })), [
    { name: 'orchestrator:root-dispatch-rule', order: 55 },
    { name: 'orchestrator:scenario-model-routing', order: 55 },
    { name: 'orchestrator:root-capacity', order: 56 },
  ])
  for (const definition of contexts) assert.equal(definition.interpolate, false)
  const [rules, routing, capacity] = contexts
  const hint = (text) => text.match(/当前子代理并发(?:容量|上限)[^\n]*?勿超额派发。/g) ?? []
  const rootText = rules.text({ agent: root.agent, toolStep: { agent: root.agent, declarations: [{ name: 'read' }] } })
  assert.match(rootText, /主代理仅规划，执行工作默认交给子代理。/)
  assert.equal(hint(rootText).length, 0, 'the legacy root rule itself now stays cacheable')
  assert.deepEqual(hint(rootText + capacity.text({ agent: root.agent, toolStep: { agent: root.agent, declarations: [{ name: 'read' }] } })), [
    '当前子代理并发容量 2/4（剩余 2），勿超额派发。',
  ])
  reading = { running: 3, limit: 4 }
  assert.deepEqual(hint(rules.text({ agent: root.agent }) + capacity.text({ agent: root.agent })), [
    '当前子代理并发容量 3/4（剩余 1），勿超额派发。',
  ])
  reading = { running: 0, limit: 4 }
  assert.deepEqual(hint(rules.text({ agent: root.agent }) + capacity.text({ agent: root.agent })), [
    '当前子代理并发容量 0/4（剩余 4），勿超额派发。',
  ])
  for (const unavailable of [null, undefined, {}, { limit: 0 }, { running: -1, limit: 4 }, 'unavailable']) {
    reading = unavailable
    assert.equal(capacity.text({ agent: root.agent, toolStep: { agent: root.agent, declarations: [{ name: 'read' }] } }), '')
  }
  unavailable = true
  assert.equal(capacity.text({ agent: root.agent }), '', 'a throwing host read leaves the context empty')
  unavailable = false
  reading = { running: 2, limit: 4 }
  const resumed = { id: 'resumed-context-only', options: {}, session: { header: { delegationDepth: 1 } } }
  assert.equal(capacity.text({ agent: child }), '')
  assert.equal(capacity.text({ agent: resumed }), '')
  assert.equal(capacity.text({ agent: undefined }), '')
  assert.equal(capacity.text({ agent: null }), '')
  assert.equal(capacity.text({}), '')
  h.state.enabled = false
  assert.equal(capacity.text({ agent: root.agent }), '')
  assert.equal(rules.text({ agent: root.agent }), '')
  h.state.enabled = true
  h.state.scenarioRoutingEnabled = true
  h.state.scenarioRoutingEntries = [{ scenario: '审计', provider: 'audit', model: 'audit-m' }]
  assert.match(routing.text({ agent: root.agent }), /\| 审计 \| `audit` \| `audit-m` \|/)
  assert.equal(hint(routing.text({ agent: root.agent })).length, 0)
})

test('M13-59: root capacity context has a stable order when the host provides no context order lookup', () => {
  const contexts = []
  const root = fakeAgent({ id: 'root-no-order-lookup', header: { cwd: process.cwd() } })
  let reads = 0
  start({
    allowed: ['delegate'],
    subagents: { capacityOf: () => { reads += 1; return { running: 1, limit: 2 } } },
  }, (harness) => {
    harness.ctx.systemPrompt = {
      context(definition) { contexts.push(definition); return () => {} },
    }
  })
  assert.deepEqual(contexts.map(({ name, order }) => ({ name, order })), [
    { name: 'orchestrator:root-dispatch-rule', order: undefined },
    { name: 'orchestrator:scenario-model-routing', order: undefined },
    { name: 'orchestrator:root-capacity', order: 121 },
  ])
  assert.equal(contexts[2].interpolate, false)
  assert.equal(reads, 0, 'registering the dynamic context never polls capacity')
  assert.equal(contexts[2].text({ agent: root.agent }), '当前子代理并发容量 1/2（剩余 1），勿超额派发。')
  assert.equal(reads, 1)
  assert.match(contexts[0].text({ agent: root.agent }), /^主代理仅规划/)
  assert.equal(reads, 1, 'the static registration-order sample reads no capacity')
})

test('P2-2C 3A: official defaultRoute drives delegate and orchestrate; unset official follows the parent model', async () => {
  // Official defaultRoute present: both dispatch tools receive the official route (provider /
  // model from the official service, reasoning effort still owned by the plugin).
  {
    const specs = []
    const patches = []
    const official = { defaultRoute: () => ({ provider: 'official-p', model: 'official-m' }) }
    const h = start({
      subagents: {
        resolveMaxDepth: () => 1,
        async startActivation(spec) {
          specs.push(spec)
          return {
            childId: `route-official-${specs.length}`,
            result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }),
            dispose: async () => {},
          }
        },
      },
    }, (harness) => {
      harness.ctx.get = (name) => name === 'subagentModelSelection' ? official : undefined
      harness.ctx.settings = { patch: (...args) => { patches.push(args); return { ok: true } } }
    })
    h.state.workerReasoningEffort = 'high'
    const exec = phase2Exec(process.cwd())
    const delegateValue = await toolNamed(h, 'delegate').execute(
      { description: 'official default', prompt: 'do it', isolation: 'shared', writeScope: ['a.js'] }, exec)
    assert.equal(delegateValue.subagentId, 'route-official-1')
    assert.deepEqual(specs[0].agentOptions, { provider: 'official-p', model: 'official-m', reasoningEffort: 'high' })
    const batch = await toolNamed(h, 'orchestrate').execute(
      { isolation: 'shared', writeScope: ['b.js'], items: [1], stages: [{ name: 's', prompt: 'p' }] }, exec)
    assert.equal(batch.agentsStarted, 1)
    assert.equal(specs.length, 2)
    assert.deepEqual(specs[1].agentOptions, { provider: 'official-p', model: 'official-m', reasoningEffort: 'high' },
      'orchestrate receives the same official resolver')
    assert.equal(patches.length, 0, 'an already present official default never calls settings.patch')
  }

  // Official service present but defaultRoute() unset, plugin legacy route empty: follow the
  // parent model, i.e. the activation carries no agentOptions at all.
  {
    const specs = []
    const patches = []
    const official = { defaultRoute: () => undefined }
    const h = start({
      subagents: {
        resolveMaxDepth: () => 1,
        async startActivation(spec) { specs.push(spec); return { childId: `route-parent-${specs.length}` } },
      },
    }, (harness) => {
      harness.ctx.get = (name) => name === 'subagentModelSelection' ? official : undefined
      harness.ctx.settings = { patch: (...args) => { patches.push(args); return { ok: true } } }
    })
    const exec = phase2Exec(process.cwd())
    const value = await toolNamed(h, 'delegate').execute(
      { description: 'follow parent', prompt: 'do it', isolation: 'shared', writeScope: ['c.js'] }, exec)
    assert.equal(value.subagentId, 'route-parent-1')
    assert.equal(Object.hasOwn(specs[0], 'agentOptions'), false,
      'unset official with no legacy route means the child follows the parent model')
    assert.equal(patches.length, 0, 'nothing to migrate: settings stays untouched')
  }
})

test('P2-2C 3A: startup migrates the legacy worker route into official settings and persists one durable marker', async (t) => {
  const calls = []
  let officialRoute
  const official = { defaultRoute: () => officialRoute }
  const settings = {
    async patch(namespace, ops) {
      calls.push({ namespace, ops })
      const value = ops?.[0]?.value
      if (value !== undefined) officialRoute = { ...value }
      return { ok: true }
    },
  }
  const { harness: h, services, facility } = storageHarness(t, {})
  const opened = []
  const originalOpen = facility.open.bind(facility)
  facility.open = async (spec) => {
    const domain = await originalOpen(spec)
    // Other plugin sub-stores open their own domain; only the orchestrator state
    // domain declares the durable actions table.
    if (spec?.tables?.actions) opened.push(domain)
    return domain
  }
  services.set('subagentModelSelection', official)
  services.set('settings', settings)
  h.state.workerProvider = 'legacy-p'
  h.state.workerModel = 'legacy-m'
  await coldRestartDelay()

  assert.equal(calls.length, 1, 'the legacy route is patched exactly once at startup')
  assert.equal(calls[0].namespace, 'subagent-model-selection-settings')
  assert.deepEqual(calls[0].ops, [{ op: 'set', path: ['defaultModel'], value: { provider: 'legacy-p', model: 'legacy-m' } }])
  assert.deepEqual(officialRoute, { provider: 'legacy-p', model: 'legacy-m' })

  const rows = opened.flatMap((domain) => [...domain.table('actions').entries()].map(([encoded, value]) => ({ encoded, value })))
  const markers = rows.filter(({ value }) => value?.key === mod.OFFICIAL_ROUTE_MIGRATION_KEY)
  assert.equal(mod.OFFICIAL_ROUTE_MIGRATION_KEY, 'migration:official-default-model:v1')
  assert.equal(markers.length, 1, 'startup writes exactly one durable migration row')
  const marker = markers[0].value
  assert.equal(markers[0].encoded, encodeRecordKey(mod.OFFICIAL_ROUTE_MIGRATION_KEY))
  assert.equal(marker.kind, 'migration')
  assert.equal(marker.phase, 'done')
  assert.ok(Number.isFinite(marker.detail?.at))
  assert.equal(marker.createdAt, marker.detail.at)
  assert.equal(marker.updatedAt, marker.createdAt)
})

test('P2-2C 3A: a durable done marker makes the migration one-shot on later startups', async (t) => {
  const at = Date.now()
  const calls = []
  const official = { defaultRoute: () => undefined }
  const settings = { patch: async (...args) => { calls.push(args); return { ok: true } } }
  const { harness: h, services } = storageHarness(t, {
    actions: [{ key: mod.OFFICIAL_ROUTE_MIGRATION_KEY, kind: 'migration', phase: 'done', detail: { at }, createdAt: at, updatedAt: at }],
  })
  services.set('subagentModelSelection', official)
  services.set('settings', settings)
  h.state.workerProvider = 'legacy-p'
  h.state.workerModel = 'legacy-m'
  await coldRestartDelay()
  assert.equal(calls.length, 0, 'migrated=true from the actions table skips settings.patch on restart')
  assert.equal(h.logs.warn.some((line) => /failed to migrate the legacy worker route/.test(line)), false)
})

test('P2-2C 3A: DSH 0.3.0 settings.mutate migrates the legacy worker route at startup and releases the plugin fallback', async (t) => {
  const calls = []
  let officialRoute
  const specs = []
  const official = { defaultRoute: () => officialRoute }
  const settings = {
    async mutate(namespace, ops) {
      calls.push({ namespace, ops })
      const value = ops?.[0]?.value
      if (value !== undefined) officialRoute = { ...value }
      return true
    },
  }
  const subagents = {
    resolveMaxDepth: () => 1,
    async startActivation(spec) {
      specs.push(spec)
      return {
        childId: `route-mutate-${specs.length}`,
        result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }),
        dispose: async () => {},
      }
    },
  }
  const { harness: h, services, facility } = storageHarness(t, {}, { subagents })
  const opened = []
  const originalOpen = facility.open.bind(facility)
  facility.open = async (spec) => {
    const domain = await originalOpen(spec)
    if (spec?.tables?.actions) opened.push(domain)
    return domain
  }
  services.set('subagentModelSelection', official)
  services.set('settings', settings)
  h.state.workerProvider = 'legacy-p'
  h.state.workerModel = 'legacy-m'
  await coldRestartDelay()

  assert.equal(calls.length, 1, 'the legacy route is written exactly once at startup')
  assert.equal(calls[0].namespace, 'subagent-model-selection-settings')
  assert.deepEqual(calls[0].ops, [{ op: 'set', path: ['defaultModel'], value: { provider: 'legacy-p', model: 'legacy-m' } }])
  assert.deepEqual(officialRoute, { provider: 'legacy-p', model: 'legacy-m' })

  const rows = opened.flatMap((domain) => [...domain.table('actions').entries()].map(([encoded, value]) => ({ encoded, value })))
  const markers = rows.filter(({ value }) => value?.key === mod.OFFICIAL_ROUTE_MIGRATION_KEY)
  assert.equal(markers.length, 1, 'the successful mutate leaves exactly one durable marker')
  assert.equal(markers[0].encoded, encodeRecordKey(mod.OFFICIAL_ROUTE_MIGRATION_KEY))
  assert.equal(markers[0].value.kind, 'migration')
  assert.equal(markers[0].value.phase, 'done')
  assert.ok(Number.isFinite(markers[0].value.detail?.at))
  assert.equal(h.logs.warn.some((line) => /migrate|迁移|持久化失败/.test(line)), false,
    'a supported mutate transport neither warns nor falls back to the plugin route')

  // A settled migration clears the startup fallback. With the official default cleared
  // and only a half-written legacy pair left behind, an unsettled fallback would try to
  // read the legacy route and throw; a settled migration lets the child follow the parent.
  officialRoute = undefined
  h.state.workerModel = ''
  const exec = phase2Exec(process.cwd())
  const value = await toolNamed(h, 'delegate').execute(
    { description: 'after migration', prompt: 'do it', isolation: 'shared', writeScope: ['after-migration.js'] }, exec)
  assert.equal(value.subagentId, 'route-mutate-1')
  assert.equal(Object.hasOwn(specs[0], 'agentOptions'), false,
    'settled migration restores fallbackToPluginWhenOfficialUnset = false')
})

test('P2-2C 3A: settings and subagentModelSelection registered after apply retry the migration via ctx.inject and persist the marker', async (t) => {
  const calls = []
  let officialRoute
  const specs = []
  const official = { defaultRoute: () => officialRoute }
  const settings = {
    async mutate(namespace, ops) {
      calls.push({ namespace, ops })
      const value = ops?.[0]?.value
      if (value !== undefined) officialRoute = { ...value }
      return true
    },
  }
  const subagents = {
    resolveMaxDepth: () => 1,
    async startActivation(spec) {
      specs.push(spec)
      return {
        childId: `route-late-${specs.length}`,
        result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }),
        dispose: async () => {},
      }
    },
  }
  let injectDeps
  let injectCallback
  const { harness: h, services, facility } = storageHarness(t, {}, {
    subagents,
    configure(harness) {
      harness.ctx.inject = (deps, callback) => {
        injectDeps = deps
        injectCallback = callback
        return () => {}
      }
    },
  })
  const opened = []
  const originalOpen = facility.open.bind(facility)
  facility.open = async (spec) => {
    const domain = await originalOpen(spec)
    if (spec?.tables?.actions) opened.push(domain)
    return domain
  }
  const persistedMarkers = () => opened
    .flatMap((domain) => [...domain.table('actions').entries()].map(([encoded, value]) => ({ encoded, value })))
    .filter(({ value }) => value?.key === mod.OFFICIAL_ROUTE_MIGRATION_KEY)
  h.state.workerProvider = 'legacy-p'
  h.state.workerModel = 'legacy-m'
  await coldRestartDelay()

  assert.deepEqual(injectDeps, ['settings', 'subagentModelSelection'])
  assert.equal(typeof injectCallback, 'function', 'apply registers the optional late-injection hook')
  assert.equal(calls.length, 0, 'the first startup pass finds no official service and writes nothing')
  assert.equal(persistedMarkers().length, 0, 'no marker is stored before the host services become ready')

  // DSH may register these two services only after apply; the injection callback then
  // retries the migration once with the same real mutate transport.
  services.set('subagentModelSelection', official)
  services.set('settings', settings)
  injectCallback()
  injectCallback()
  await coldRestartDelay()

  assert.equal(calls.length, 1, 'concurrent late readiness callbacks never duplicate the migration')
  assert.equal(calls[0].namespace, 'subagent-model-selection-settings')
  assert.deepEqual(calls[0].ops, [{ op: 'set', path: ['defaultModel'], value: { provider: 'legacy-p', model: 'legacy-m' } }])
  assert.deepEqual(officialRoute, { provider: 'legacy-p', model: 'legacy-m' })
  const markers = persistedMarkers()
  assert.equal(markers.length, 1, 'the late retry persists one durable done marker')
  assert.equal(markers[0].encoded, encodeRecordKey(mod.OFFICIAL_ROUTE_MIGRATION_KEY))
  assert.equal(markers[0].value.kind, 'migration')
  assert.equal(markers[0].value.phase, 'done')
  assert.ok(Number.isFinite(markers[0].value.detail?.at))
  assert.equal(h.logs.warn.some((line) => /migrate|迁移|持久化失败/.test(line)), false,
    'a successful late retry neither warns nor falls back to the plugin route')

  injectCallback()
  await coldRestartDelay()
  assert.equal(calls.length, 1, 'a settled migration is never repeated by later injection callbacks')

  officialRoute = undefined
  h.state.workerModel = ''
  const exec = phase2Exec(process.cwd())
  const value = await toolNamed(h, 'delegate').execute(
    { description: 'after late migration', prompt: 'do it', isolation: 'shared', writeScope: ['after-late-migration.js'] }, exec)
  assert.equal(value.subagentId, 'route-late-1')
  assert.equal(Object.hasOwn(specs[0], 'agentOptions'), false,
    'settled late migration restores fallbackToPluginWhenOfficialUnset = false')
})

test('P2-2C 3A: a rejected or missing settings transport fails the migration safely and keeps the legacy route usable', async (t) => {
  for (const mode of ['rejected', 'missing']) {
    const specs = []
    const calls = []
    const official = { defaultRoute: () => undefined }
    const h = start({
      subagents: {
        resolveMaxDepth: () => 1,
        async startActivation(spec) { specs.push(spec); return { childId: `route-fallback-${specs.length}` } },
      },
    }, (harness) => {
      harness.ctx.get = (name) => name === 'subagentModelSelection' ? official : undefined
      harness.state.workerProvider = 'legacy-p'
      harness.state.workerModel = 'legacy-m'
      if (mode === 'rejected') {
        harness.ctx.settings = { patch: async (...args) => { calls.push(args); return { ok: false, error: 'settings are read-only' } } }
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(h.logs.warn.some((line) => /failed to migrate the legacy worker route/.test(line)), true, mode)
    if (mode === 'rejected') assert.equal(calls.length, 1, 'a rejected patch is attempted once')
    else assert.equal(h.ctx.settings, undefined, 'no settings transport is installed')

    const exec = phase2Exec(process.cwd())
    const value = await toolNamed(h, 'delegate').execute(
      { description: 'legacy fallback', prompt: 'do it', isolation: 'shared', writeScope: ['d.js'] }, exec)
    assert.equal(value.subagentId, 'route-fallback-1', mode)
    assert.deepEqual(specs[0].agentOptions, { provider: 'legacy-p', model: 'legacy-m' },
      mode + ': migration failure must not break delegation or lose the legacy plugin route')
  }
})

test('P2-2C O2: delegate preflight through ctx.llm.resolveCallConfig fails before any lease or activation side effect', async () => {
  const specs = []
  const llmCalls = []
  let unavailable = true
  const h = start({
    subagents: {
      resolveMaxDepth: () => 1,
      async startActivation(spec) { specs.push(spec); return { childId: `preflight-${specs.length}` } },
    },
  }, (harness) => {
    // Installed on ctx.llm (not ctx.get): this also covers the getLlm() fallback seam.
    harness.ctx.llm = {
      async resolveCallConfig(route, signal) {
        llmCalls.push({ route, signal })
        if (unavailable) {
          const error = new Error('模型未找到：' + route.provider + '/' + route.model)
          error.code = 'MODEL_NOT_FOUND'
          throw error
        }
        return { ok: true }
      },
    }
  })
  const delegate = toolNamed(h, 'delegate')
  const orchestrate = toolNamed(h, 'orchestrate')
  const status = toolNamed(h, 'delegate_status')
  const exec = phase2Exec(process.cwd())
  const task = { ...isolatedClaim, isolation: 'shared', writeScope: ['contended.js'] }

  await assert.rejects(delegate.execute(task, exec), (error) => {
    assert.equal(error?.code, 'MODEL_NOT_FOUND')
    assert.match(error.message, /delegate 路由校验失败（p\/m）：模型未找到：p\/m/)
    return true
  })
  assert.equal(llmCalls.length, 1, 'the named route is preflighted once through ctx.llm')
  assert.deepEqual(llmCalls[0].route, { provider: 'p', model: 'm' })
  assert.equal(llmCalls[0].signal, exec.signal)
  assert.equal(specs.length, 0, 'no subagent activation was started')
  const afterFailure = await status.execute({ action: 'query' }, exec)
  assert.equal(afterFailure.details.items.length, 0, 'no delegate timeline entry was published')

  // orchestrate shares the same llm preflight seam and must reject a bad batch route before
  // creating a batch id, claiming the shared scope or activating any stage.
  await assert.rejects(orchestrate.execute({
    isolation: 'shared', provider: 'p', model: 'm', writeScope: ['contended.js'],
    items: [1], stages: [{ name: 's', prompt: 'p' }],
  }, exec), (error) => {
    assert.equal(error?.code, 'MODEL_NOT_FOUND')
    assert.match(error.message, /orchestrate 路由校验失败（p\/m）：模型未找到：p\/m/)
    return true
  })
  assert.equal(llmCalls.length, 2, 'the batch route is preflighted once through ctx.llm')
  assert.deepEqual(llmCalls[1].route, { provider: 'p', model: 'm' })
  assert.equal(llmCalls[1].signal, exec.signal)
  assert.equal(specs.length, 0, 'no orchestrate stage was activated')
  assert.equal((await status.execute({ action: 'query' }, exec)).details.items.length, 0,
    'a refused batch did not publish a delegate timeline entry')

  // The same write scope can be claimed immediately: the failed preflight left no lease,
  // no pending child id and no in-flight retry record behind it.
  unavailable = false
  const value = await delegate.execute(task, exec)
  assert.equal(value.subagentId, 'preflight-1', 'the first real activation gets the first child id')
  assert.equal(llmCalls.length, 3)
  assert.equal(llmCalls[2].signal, exec.signal)
  assert.equal(specs.length, 1)
  assert.equal(specs[0].label, 'write')
  const afterSuccess = await status.execute({ action: 'query' }, exec)
  assert.deepEqual(afterSuccess.details.items.map((item) => item.childId), ['preflight-1'])
})

/** A live-ish root and its managed child for the 6A retry / wakeup-suppression integration seams. */
test('P2-2C config: recovery and fallback controls are volatile with safe defaults', () => {
  const fields = mod.Config.fields
  for (const [name, value] of Object.entries({
    autoRetryEnabled: true,
    autoRetryMaxAttempts: 2,
    workerFallbackEnabled: false,
    workerFallbackMode: 'manual',
  })) {
    assert.ok(fields[name], name + ' is declared')
    assert.deepEqual(fields[name].defaultValue, value, name + ' default')
    assert.equal(fields[name].isVolatile, true, name + ' must be live-reloadable')
  }
  assert.deepEqual(fields.workerFallbackRoutes.defaultValue, [])
  assert.equal(fields.workerFallbackRoutes.isVolatile, true)
  const entry = fields.scenarioRoutingEntries.inner.fields
  assert.equal(entry.enabled.defaultValue, true, 'a route entry is enabled unless explicitly switched off')
  assert.equal(entry.fallbackRoutes.defaultValue, undefined, 'omitted fallback routes inherit the global table')
})

function recoveryHarness({ parentId = 'p2c-root-recovery', childId = parentId + '-child', runId, promptError, state = {} } = {}) {
  const parent = fakeAgent({ id: parentId, header: { cwd: process.cwd() } })
  const inbox = []
  parent.agent.followup = (message) => inbox.push(message)
  const child = fakeAgent({ id: childId, depth: 1, header: { parentSession: parentId, rootSessionId: parentId } }).agent
  child.status = 'idle'
  child.session.id = childId
  const liveAgents = new Map([[parentId, parent.agent], [childId, child]])
  const specs = []
  const prompts = []
  const selectCalls = []
  const h = start({
    agents: { get: (id) => liveAgents.get(id), list: () => [...liveAgents.values()] },
    subagents: {
      resolveMaxDepth: () => 1,
      capacityOf: () => ({ running: 0, limit: 3 }),
      async startActivation(spec) {
        specs.push(spec)
        return { childId, ...(runId === undefined ? {} : { runId }) }
      },
      async prompt(request) {
        prompts.push(request)
        if (promptError !== undefined) throw promptError
        return { messageId: 'recovery-msg-' + prompts.length }
      },
      async selectModel(...args) { selectCalls.push(args); return { ok: true } },
    },
  }, (harness) => { Object.assign(harness.state, state) })
  return { h, parent, parentId, child, childId, liveAgents, specs, prompts, selectCalls, inbox }
}

function failedSettlementNotice(childId, id = 'p2c-failed-notice') {
  return {
    id, role: 'user',
    source: { kind: 'subagent-settled', form: 'notice', stopReason: 'error', senderSessionId: childId, childId },
    content: [{ type: 'text', text: '子代理异常结束：failed before it finished' }],
  }
}

test('P2-2C 6A: agent/request-error grants bounded same-model retry hints only for tracked children after next() declines', async () => {
  const r = recoveryHarness()
  await r.h.created({ agent: r.parent.agent, source: 'create' })
  const exec = { agent: r.parent.agent, signal: new AbortController().signal }
  const value = await toolNamed(r.h, 'delegate').execute(
    { description: 'flaky worker', prompt: 'work', isolation: 'shared', writeScope: ['retry-error.js'] }, exec)
  assert.equal(value.subagentId, r.childId)
  const handler = r.h.handlers.get('agent/request-error')
  assert.equal(typeof handler, 'function')
  assert.deepEqual(r.h.handlerOptions.get('agent/request-error'), { global: true })
  const call = (payload, next = async () => undefined) => handler(payload, next)

  // The host (or dsh-llm-retry) already answered the waterfall: pass its decision through.
  let nextCalls = 0
  const hostDecision = { kind: 'allow' }
  assert.equal(await call({ agent: r.child, failure: { code: 'STREAM_CLOSED', status: 503 } },
    async () => { nextCalls += 1; return hostDecision }), hostDecision)
  assert.equal(nextCalls, 1)

  // Only managed delegated children with a tracked retry record are eligible.
  const other = fakeAgent({ id: 'p2c-unmanaged-child', depth: 1 }).agent
  assert.equal(await call({ agent: other, failure: { code: 'STREAM_CLOSED' } }), undefined)
  assert.equal(await call({ agent: r.parent.agent, failure: { code: 'STREAM_CLOSED' } }), undefined)
  assert.equal(await call({ failure: { code: 'STREAM_CLOSED' } }), undefined)
  // D-class failures never consume the same-model budget.
  assert.equal(await call({ agent: r.child, failure: { code: 'AUTH', status: 401, message: 'invalid credentials' } }), undefined)
  assert.equal(await call({ agent: r.child, failure: { code: 'STREAM_CLOSED' }, signal: AbortSignal.abort() }), undefined)

  assert.deepEqual(await call({ agent: r.child, failure: { code: 'STREAM_CLOSED', status: 503, message: 'socket closed' }, signal: new AbortController().signal }), { kind: 'retry' })
  assert.deepEqual(await call({ agent: r.child, failure: { code: 'PI_AI_ERROR', status: 502 } }), { kind: 'retry' })
  assert.equal(await call({ agent: r.child, failure: { code: 'STREAM_CLOSED' } }), undefined,
    'the configured two-attempt same-model budget is now exhausted')
  assert.equal(r.selectCalls.length, 0, 'request-error handling never switches the model')
  assert.equal(r.prompts.length, 0, 'a request-error hint does not enqueue a prompt itself')
  assert.equal(r.inbox.length, 0)

  const item = (await toolNamed(r.h, 'delegate_status').execute({ childId: r.childId }, exec)).details.items[0]
  assert.equal(item.retryCount, 2)
  assert.equal(item.lastFailureCode, 'PI_AI_ERROR')
  assert.equal(item.lastFailureStatus, 502)
})

test('P2-2C 6A: a successful same-model retry suppresses only the failed notice and rejects the parent step', async () => {
  const r = recoveryHarness()
  await r.h.created({ agent: r.parent.agent, source: 'create' })
  const exec = { agent: r.parent.agent, signal: new AbortController().signal }
  await toolNamed(r.h, 'delegate').execute(
    { description: 'flaky worker', prompt: 'work', isolation: 'shared', writeScope: ['retry-suppress.js'] }, exec)
  const outcome = await r.h.handlers.get('subagent/end')({ id: r.childId, stopReason: 'error' })
  assert.equal(outcome, 'retry')
  assert.equal(r.prompts.length, 1, 'the same child receives one retry prompt')
  assert.equal(r.prompts[0].childSessionId, r.childId)
  assert.equal(r.prompts[0].delivery, 'queue')
  assert.match(r.prompts[0].content[0].text, /插件自动重试（第 1 次）/, 'the retry prompt is explicit')
  assert.equal(r.prompts[0].content[0].text.includes('插件自动回退'), false)
  assert.equal(r.selectCalls.length, 0, 'a same-model retry never calls subagents.selectModel')
  assert.equal(r.inbox.length, 0, 'a successful retry does not enqueue a failure notice for the parent')
  const item = (await toolNamed(r.h, 'delegate_status').execute({ childId: r.childId }, exec)).details.items[0]
  assert.equal(item.retryCount, 1)
  assert.equal(item.lastRetryReason, 'error-without-closing-text')

  const failedNotice = failedSettlementNotice(r.childId, 'p2c-failed-retry-notice')
  const frame = { agent: r.parent.agent, turn: 1, step: 1, messages: [failedNotice], signal: new AbortController().signal }
  let nextCalls = 0
  const decision = await r.h.handlers.get('agent/pre-step')(frame, async () => {
    nextCalls += 1
    return { kind: 'enter', messages: frame.messages }
  })
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(nextCalls, 0, 'neither downstream pre-step nor turns.begin runs for a suppressed retry turn')
  r.h.handlers.get('session/event')(r.parent.agent.session, { type: 'turn/end', data: { turn: 1 } })

  // The rejection is one-shot: the next real user turn still enters normally.
  const userMessage = { id: 'p2c-user-after-retry', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }
  const nextFrame = { agent: r.parent.agent, turn: 2, step: 1, messages: [userMessage], signal: new AbortController().signal }
  let secondNext = 0
  const second = await r.h.handlers.get('agent/pre-step')(nextFrame, async () => {
    secondNext += 1
    return { kind: 'enter', messages: nextFrame.messages }
  })
  assert.equal(second.kind, 'enter')
  assert.equal(secondNext, 1)
  assert.equal(second.messages.includes(userMessage), true)
})

test('P2-2C 6A: automatic fallback switches model, re-enqueues the child, and suppresses only the failed notice in a mixed user batch', async () => {
  const r = recoveryHarness({ state: {
    autoRetryEnabled: false, workerFallbackEnabled: true, workerFallbackMode: 'auto',
    workerFallbackRoutes: [{ provider: 'fb', model: 'fb-m', reasoningEffort: 'high' }],
  } })
  await r.h.created({ agent: r.parent.agent, source: 'create' })
  const exec = { agent: r.parent.agent, signal: new AbortController().signal }
  await toolNamed(r.h, 'delegate').execute(
    { description: 'fallback worker', prompt: 'work', isolation: 'shared', writeScope: ['fallback-mixed.js'] }, exec)
  const outcome = await r.h.handlers.get('subagent/end')({ id: r.childId, stopReason: 'error' })
  assert.equal(outcome, 'fallback')
  assert.equal(r.selectCalls.length, 1)
  assert.equal(r.selectCalls[0][0], r.childId)
  assert.deepEqual(r.selectCalls[0][1], { provider: 'fb', model: 'fb-m', reasoningEffort: 'high' })
  assert.deepEqual(r.selectCalls[0][2], { kind: 'ancestor', agent: r.parent.agent })
  assert.equal(typeof r.selectCalls[0][3]?.aborted, 'boolean', 'the plugin startup abort signal is forwarded')
  assert.equal(r.prompts.length, 1, 'the child is re-enqueued on the fallback route')
  assert.equal(r.prompts[0].childSessionId, r.childId)
  assert.match(r.prompts[0].content[0].text, /插件自动回退（第 1 次）/, 'the fallback prompt names the route switch')
  assert.equal(r.prompts[0].content[0].text.includes('fb/fb-m'), true)
  assert.equal(r.prompts[0].content[0].text.includes('推理强度 high'), true)
  assert.equal(r.inbox.length, 0, 'automatic fallback that delivered a prompt does not wake the parent')
  const item = (await toolNamed(r.h, 'delegate_status').execute({ childId: r.childId }, exec)).details.items[0]
  assert.deepEqual(item.activeRoute, { provider: 'fb', model: 'fb-m', reasoningEffort: 'high' })
  assert.equal(item.fallbackCount, 1)

  // Mixed batch: the failed child notice is dropped, but the real user message keeps the turn.
  const failedNotice = failedSettlementNotice(r.childId, 'p2c-failed-fallback-notice')
  const userNotice = { id: 'p2c-user-mixed', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续处理用户任务' }] }
  const frame = { agent: r.parent.agent, turn: 1, step: 1, messages: [userNotice, failedNotice], signal: new AbortController().signal }
  let nextCalls = 0
  const decision = await r.h.handlers.get('agent/pre-step')(frame, async () => {
    nextCalls += 1
    return { kind: 'enter', messages: [userNotice] }
  })
  assert.equal(nextCalls, 1, 'the user message is allowed to enter the downstream pre-step')
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.includes(userNotice), true, 'real user input is preserved')
  assert.equal(decision.messages.some((message) => message?.source?.kind === 'subagent-settled'), false,
    'the failed subagent-settled notice is not part of the forwarded batch')
  // The pending outcome was consumed by that mixed batch: redelivering it later is not suppressed.
  r.h.handlers.get('session/event')(r.parent.agent.session, { type: 'turn/end', data: { turn: 1 } })
  const laterFrame = { agent: r.parent.agent, turn: 2, step: 1, messages: [failedNotice], signal: new AbortController().signal }
  let laterNext = 0
  const later = await r.h.handlers.get('agent/pre-step')(laterFrame, async () => {
    laterNext += 1
    return { kind: 'enter', messages: [failedNotice] }
  })
  assert.equal(laterNext, 1, 'a consumed suppression entry no longer drops a later notice')
  assert.equal(later.kind, 'enter')
})

test('P2-2C 6A: when retry delivery fails the parent is woken and both the original and retry-failed notices stay visible', async () => {
  const promptError = new Error('subagent prompt rejected: host busy')
  const r = recoveryHarness({ promptError })
  await r.h.created({ agent: r.parent.agent, source: 'create' })
  const exec = { agent: r.parent.agent, signal: new AbortController().signal }
  await toolNamed(r.h, 'delegate').execute(
    { description: 'broken delivery worker', prompt: 'work', isolation: 'shared', writeScope: ['retry-failed.js'] }, exec)
  const outcome = await r.h.handlers.get('subagent/end')({ id: r.childId, stopReason: 'error' })
  assert.equal(outcome, 'retry-failed')
  assert.equal(r.prompts.length, 1, 'delivery was attempted once before failing')
  assert.equal(r.selectCalls.length, 0)
  assert.equal(r.inbox.length, 1, 'wakeParent enqueues a retry-failed notice via parent.followup')
  const retryNotice = r.inbox[0]
  assert.equal(retryNotice.role, 'user')
  assert.equal(retryNotice.source.kind, 'orchestrator-retry')
  assert.equal(retryNotice.source.senderSessionId, r.childId)
  assert.match(retryNotice.content[0].text, /插件重试｜子代理/, 'the delivered notice identifies the failed retry')
  assert.equal(retryNotice.content[0].text.includes('无法把重试提示送到它'), true)
  assert.equal(retryNotice.content[0].text.includes('host busy'), true, 'the delivery failure reason is reported')

  const failedNotice = failedSettlementNotice(r.childId, 'p2c-failed-launch-notice')
  const frame = { agent: r.parent.agent, turn: 1, step: 1, messages: [failedNotice, retryNotice], signal: new AbortController().signal }
  let nextCalls = 0
  const decision = await r.h.handlers.get('agent/pre-step')(frame, async () => {
    nextCalls += 1
    return { kind: 'enter', messages: frame.messages }
  })
  assert.equal(nextCalls, 1, 'a retry-failed outcome never silences the parent turn')
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.includes(failedNotice), true, 'the original failed child notice stays intact')
  assert.equal(decision.messages.includes(retryNotice), true, 'the retry-failed wake notice stays intact')
})

test('P2-2C 6A: D-class termination is never retried and keeps its failed notice unsuppressed at pre-step', async () => {
  const r = recoveryHarness()
  await r.h.created({ agent: r.parent.agent, source: 'create' })
  const exec = { agent: r.parent.agent, signal: new AbortController().signal }
  await toolNamed(r.h, 'delegate').execute(
    { description: 'terminal worker', prompt: 'work', isolation: 'shared', writeScope: ['terminal.js'] }, exec)

  // The child's own turn/end arrives before subagent/end: managedChildIdForSession resolves
  // it from the live child session and retry.recordTurnEnd caches kind/code/status/cancelCause.
  r.h.handlers.get('session/event')(r.child.session, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: 'invalid key' }, reason: { kind: 'auth' } } },
  })
  const beforeEnd = (await toolNamed(r.h, 'delegate_status').execute({ childId: r.childId }, exec)).details.items[0]
  assert.equal(beforeEnd.lastFailureCode, 'AUTH')
  assert.equal(beforeEnd.lastFailureStatus, 401)
  const outcome = await r.h.handlers.get('subagent/end')({ id: r.childId, stopReason: 'error' })
  assert.equal(outcome, 'terminal-no-retry')
  assert.equal(r.prompts.length, 0, 'a D-class failure is never re-enqueued on the same model')
  assert.equal(r.selectCalls.length, 0, 'a D-class failure is never switched to a fallback model')
  assert.equal(r.inbox.length, 0, 'no retry or fallback wake is enqueued for a deterministic failure')

  const failedNotice = failedSettlementNotice(r.childId, 'p2c-terminal-notice')
  const frame = { agent: r.parent.agent, turn: 1, step: 1, messages: [failedNotice], signal: new AbortController().signal }
  let nextCalls = 0
  const decision = await r.h.handlers.get('agent/pre-step')(frame, async () => {
    nextCalls += 1
    return { kind: 'enter', messages: frame.messages }
  })
  assert.equal(nextCalls, 1, 'a terminal failure never rejects the parent pre-step')
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.includes(failedNotice), true, 'the failure notice is preserved so the parent can explain it')
})

test('P2-2C 6A: an automatic fallback with only the failed child notice rejects the parent step', async () => {
  const r = recoveryHarness({ state: {
    autoRetryEnabled: false, workerFallbackEnabled: true, workerFallbackMode: 'auto',
    workerFallbackRoutes: [{ provider: 'fb', model: 'fb-pure' }],
  } })
  await r.h.created({ agent: r.parent.agent, source: 'create' })
  const exec = { agent: r.parent.agent, signal: new AbortController().signal }
  await toolNamed(r.h, 'delegate').execute(
    { description: 'pure fallback', prompt: 'work', isolation: 'shared', writeScope: ['fallback-pure.js'] }, exec)
  assert.equal(await r.h.handlers.get('subagent/end')({ id: r.childId, stopReason: 'error' }), 'fallback')
  assert.equal(r.selectCalls.length, 1)
  assert.deepEqual(r.selectCalls[0][1], { provider: 'fb', model: 'fb-pure' })
  assert.equal(r.prompts.length, 1)

  const failedNotice = failedSettlementNotice(r.childId, 'p2c-failed-pure-fallback')
  const frame = { agent: r.parent.agent, turn: 1, step: 1, messages: [failedNotice], signal: new AbortController().signal }
  let nextCalls = 0
  const decision = await r.h.handlers.get('agent/pre-step')(frame, async () => {
    nextCalls += 1
    return { kind: 'enter', messages: frame.messages }
  })
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(nextCalls, 0, 'fallback recovery suppresses the standalone false wake-up')
})

test('manual selection is independent of automatic fallback candidates', async () => {
  const r = recoveryHarness({ state: {
    workerFallbackEnabled: true, workerFallbackMode: 'manual',
    workerFallbackRoutes: [
      { provider: 'fb', model: 'fb-m', reasoningEffort: 'high' },
      { provider: 'fb', model: 'fb-m2' },
    ],
  } })
  await r.h.created({ agent: r.parent.agent, source: 'create' })
  const exec = { agent: r.parent.agent, signal: new AbortController().signal }
  const delegate = await toolNamed(r.h, 'delegate').execute(
    { description: 'switchable worker', prompt: 'work', isolation: 'shared', writeScope: ['switch.js'] }, exec)
  assert.equal(delegate.subagentId, r.childId)
  const status = toolNamed(r.h, 'delegate_status')
  assert.equal(await r.h.handlers.get('subagent/end')({ id: r.childId, stopReason: 'completed' }), 'settled')

  const initial = (await status.execute({ childId: r.childId }, exec)).details.items[0]
  assert.deepEqual(initial.fallbackWhitelist, [
    { provider: 'fb', model: 'fb-m', reasoningEffort: 'high' },
    { provider: 'fb', model: 'fb-m2' },
  ], 'an unset active route excludes nothing from the bound whitelist')

  const switched = await status.execute({ action: 'edit', childId: r.childId, provider: 'fb', model: 'fb-m', reasoning_effort: 'high' }, exec)
  assert.equal(r.selectCalls.length, 1)
  assert.equal(r.selectCalls[0][0], r.childId)
  assert.deepEqual(r.selectCalls[0][1], { provider: 'fb', model: 'fb-m', reasoningEffort: 'high' })
  assert.deepEqual(r.selectCalls[0][2], { kind: 'ancestor', agent: r.parent.agent })
  assert.equal(r.selectCalls[0][3], exec.signal)
  assert.equal(switched.details.action, 'edit')
  assert.equal(switched.details.childId, r.childId)
  assert.equal(switched.details.parentId, r.parent.agent.id)
  assert.deepEqual(switched.details.activeRoute, { provider: 'fb', model: 'fb-m', reasoningEffort: 'high' })
  assert.equal(switched.content[0].text.includes('fb/fb-m'), true)
  const afterFirst = (await status.execute({ childId: r.childId }, exec)).details.items[0]
  assert.deepEqual(afterFirst.activeRoute, { provider: 'fb', model: 'fb-m', reasoningEffort: 'high' })
  assert.deepEqual(afterFirst.fallbackWhitelist, [{ provider: 'fb', model: 'fb-m2' }],
    'the new active route is filtered out of the remaining candidates')
  assert.equal(afterFirst.lastFailureCode ?? null, null)

  // `off` normalizes to an omitted effort, so the effort-less fb-m2 candidate matches it.
  const second = await status.execute({ action: 'edit', childId: r.childId, provider: ' fb ', model: ' fb-m2 ', reasoning_effort: ' off ' }, exec)
  assert.equal(r.selectCalls.length, 2)
  assert.equal(r.selectCalls[1][0], r.childId)
  assert.deepEqual(r.selectCalls[1][1], { provider: 'fb', model: 'fb-m2' })
  assert.deepEqual(r.selectCalls[1][2], { kind: 'ancestor', agent: r.parent.agent })
  assert.equal(r.selectCalls[1][3], exec.signal)
  assert.deepEqual(second.details.activeRoute, { provider: 'fb', model: 'fb-m2' })
  const afterSecond = (await status.execute({ childId: r.childId }, exec)).details.items[0]
  assert.deepEqual(afterSecond.activeRoute, { provider: 'fb', model: 'fb-m2' })
  assert.deepEqual(afterSecond.fallbackWhitelist, [{ provider: 'fb', model: 'fb-m', reasoningEffort: 'high' }])
  await status.execute({ action: 'edit', childId: r.childId, provider: 'other', model: 'x' }, exec)
  await status.execute({ action: 'edit', childId: r.childId, reasoning_effort: 'high' }, exec)
  assert.deepEqual(r.selectCalls.at(-1)[1], { provider: 'other', model: 'x', reasoningEffort: 'high' })
  const last = (await status.execute({ childId: r.childId }, exec)).details.items[0]
  assert.deepEqual(last.fallbackWhitelist, initial.fallbackWhitelist)
})

test('P2-2C 7A: retire:true removes a settled child from reuse for good and blocks send_message and model edits', async () => {
  const r = recoveryHarness({ state: {
    workerFallbackEnabled: true, workerFallbackMode: 'manual',
    workerFallbackRoutes: [{ provider: 'fb', model: 'fb-m' }],
  } })
  await r.h.created({ agent: r.parent.agent, source: 'create' })
  const exec = { agent: r.parent.agent, signal: new AbortController().signal }
  const status = toolNamed(r.h, 'delegate_status')
  await toolNamed(r.h, 'delegate').execute(
    { description: 'retiring worker', prompt: 'work', isolation: 'shared', writeScope: ['retire.js'] }, exec)
  assert.equal(await r.h.handlers.get('subagent/end')({ id: r.childId, stopReason: 'completed' }), 'settled')

  const before = Date.now()
  const retired = await status.execute({ action: 'edit', childId: r.childId, retire: true }, exec)
  assert.equal(retired.details.retired, true)
  assert.equal(retired.details.childId, r.childId)
  assert.equal(retired.details.parentId, r.parent.agent.id)
  assert.ok(Number.isFinite(retired.details.retiredAt) && retired.details.retiredAt >= before)
  assert.equal(retired.content[0].text.includes('已退役'), true)
  const queried = (await status.execute({ childId: r.childId }, exec)).details.items[0]
  assert.equal(queried.retiredAt, retired.details.retiredAt)
  assert.equal(queried.reuseStatus, 'retired')

  // The retired child can no longer be woken or edited for another turn.
  const blocked = await beforeMessage(r.h, exec, r.childId)
  assert.equal(blocked.kind, 'deny')
  assert.match(blocked.reason, /该子代理已退役，不再复用，请新建子代理。/, 'send_message pre-execute refuses the retired child')
  let delivered = false
  await assert.rejects(r.h.handlers.get('tools/execute')(
    { ...exec, name: 'send_message', arguments: { agent: r.childId } },
    async () => { delivered = true; return { isError: false, value: { messageId: 'must-not-deliver' } } },
  ), /该子代理已退役，不再复用，请新建子代理。/, 'send_message execute refuses the retired child')
  assert.equal(delivered, false)
  await assert.rejects(status.execute({ action: 'edit', childId: r.childId, writeScope: ['next.js'] }, exec),
    /该子代理已退役，不再复用，请新建子代理。/, 'next-turn write-scope edits also refuse a retired child')
  await assert.rejects(status.execute({ action: 'edit', childId: r.childId, provider: 'fb', model: 'fb-m' }, exec),
    /该子代理已退役，不再复用，请新建子代理。/, 'the whitelist switch path refuses a retired child first')
  assert.equal(r.selectCalls.length, 0, 'a retired child never reaches subagents.selectModel')

  // Under strict reuse, the retired child must not count as a compatible idle candidate:
  // a fresh delegate is allowed and starts a brand-new activation.
  r.h.state.childReusePolicy = 'strict'
  r.h.ctx.subagents.startActivation = async (spec) => {
    r.specs.push(spec)
    return { childId: r.childId + '-replacement' }
  }
  const fresh = await toolNamed(r.h, 'delegate').execute(
    { description: 'fresh worker', prompt: 'work again', isolation: 'shared', writeScope: ['retire-fresh.js'] }, exec)
  assert.equal(fresh.subagentId, r.childId + '-replacement')
  assert.notEqual(fresh.subagentId, r.childId)
  assert.equal(r.specs.length, 2, 'the replacement is a new activation, not a reuse of the retired child')
})

// ---- Phase 3 Wave P3-2A: read-only session governance and U4 hybrid inspection ----------

const GOVERNANCE_CHILD_FIELDS = [
  'childId', 'agentName', 'label', 'dispatchState', 'leaseState', 'readOnly', 'writeScope', 'cwd',
  'worktree', 'activeRoute', 'routeSource', 'retryCount', 'maxRetries', 'fallbackCount',
  'lastFailureCode', 'lastFailureStatus', 'lastTurnEndKind', 'lastCancelCause', 'lastRetryReason',
  'lastRetriedAt', 'retiredAt', 'reuseStatus',
].sort()

test('orchestratorSession.getSessionGovernance projects seeded diagnostics, reuse states, worktrees and counts strictly', async (t) => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const parentId = 'gov-seeded-parent'
  const oldEnd = now - 10 * 60_000
  const rich = {
    childId: 'child-gov-rich', parentId, rootSessionId: parentId, agentName: 'alpha-worker',
    label: 'rich diagnostics', dispatchState: 'ended', leaseState: 'released', readOnly: false,
    writeScope: ['src/a.js', 'src/b.js'], cwd: 'C:\\repo\\gov', worktreeId: 'wt-gov-review',
    startedAt: now - 120_000, endedAt: now - 30_000, updatedAt: now - 30_000, attemptSeq: 1, runId: 'run-rich',
    activeRoute: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    routeSource: { kind: 'scenario', scenarioKey: 'batch' },
    retryCount: 2, maxRetries: 3, fallbackCount: 1,
    lastFailureCode: 'PI_AI_ERROR', lastFailureStatus: 502, lastTurnEndKind: 'error',
    lastCancelCause: 'upstream-reset', lastRetryReason: 'fallback:fb/fb-m', lastRetriedAt: now - 20_000,
  }
  const archived = {
    childId: 'child-gov-archived', parentId, rootSessionId: parentId, agentName: 'archived-reader',
    label: 'archived worker', dispatchState: 'ended', leaseState: 'none', readOnly: true, writeScope: [],
    cwd: '/read/only', worktreeId: 'wt-gov-conflict', startedAt: oldEnd - 5000, endedAt: oldEnd,
    updatedAt: oldEnd, attemptSeq: 1, runId: 'run-archived', maxRetries: 2, routeSource: { kind: 'default' },
  }
  const retired = {
    childId: 'child-gov-retired', parentId, rootSessionId: parentId,
    label: 'retired worker', dispatchState: 'ended', leaseState: 'released', readOnly: false,
    writeScope: ['only.txt'], worktreeId: 'wt-gov-cleanup', startedAt: oldEnd - 5000, endedAt: oldEnd,
    updatedAt: now - 1000, attemptSeq: 1, runId: 'run-retired', retiredAt: now - 1000,
    activeRoute: { provider: 'p2', model: 'm2' }, routeSource: { kind: 'ad-hoc' },
    retryCount: 1, maxRetries: 2,
  }
  const { harness: h, services } = storageHarness(t, {
    delegates: [rich, archived, retired],
    worktrees: [
      { id: 'wt-gov-merged', parentId, state: 'merged', branch: 'dsh-wt/gov-merged', label: 'already merged', createdAt: now - 1000, updatedAt: now - 1000 },
      { id: 'wt-gov-cleanup', parentId, childId: 'child-gov-retired', state: 'cleanup_failed', createdAt: now - 2000, updatedAt: now - 1000 },
      { id: 'wt-gov-conflict', parentId, childId: 'child-gov-archived', state: 'merge_conflict', branch: 'dsh-wt/gov-conflict', label: 'resolve conflicts', createdAt: now - 3000, updatedAt: now - 1000 },
      { id: 'wt-gov-review', parentId, childId: 'child-gov-rich', state: 'ready_for_review', branch: 'dsh-wt/gov-review', label: 'review changes', createdAt: now - 4000, updatedAt: now - 1000 },
      { id: 'wt-gov-other', parentId: 'another-parent', childId: 'another-child', state: 'ready_for_review', branch: 'dsh-wt/other', label: 'not ours', createdAt: now - 500, updatedAt: now - 500 },
    ],
  })
  await coldRestartDelay()
  const remote = services.get('orchestratorSession')
  assert.ok(remote, 'the orchestratorSession Remote is mounted')
  const governance = await remote.getSessionGovernance(parentId)
  assert.deepEqual(Object.keys(governance), ['sessionId', 'updatedAt', 'counts', 'children', 'worktrees'])
  assert.equal(governance.sessionId, parentId)
  assert.equal(governance.updatedAt, now)
  assert.deepEqual(Object.keys(governance.counts), ['running', 'ended', 'activeLeases', 'worktreePendingReview', 'worktreeTotal'])
  assert.deepEqual(governance.counts, {
    running: 0, ended: 3, activeLeases: 0, worktreePendingReview: 3, worktreeTotal: 4,
  })
  assert.equal(governance.children.length, 3)
  for (const child of governance.children) assert.deepEqual(Object.keys(child).sort(), GOVERNANCE_CHILD_FIELDS)
  const children = Object.fromEntries(governance.children.map((child) => [child.childId, child]))
  assert.deepEqual(children['child-gov-rich'], {
    childId: 'child-gov-rich', agentName: 'alpha-worker', label: 'rich diagnostics', dispatchState: 'ended',
    leaseState: 'released', readOnly: false, writeScope: ['src/a.js', 'src/b.js'], cwd: 'C:\\repo\\gov',
    worktree: { id: 'wt-gov-review', branch: 'dsh-wt/gov-review', state: 'ready_for_review', conflictFiles: [] },
    activeRoute: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    routeSource: { kind: 'scenario', scenarioKey: 'batch' },
    retryCount: 2, maxRetries: 3, fallbackCount: 1,
    lastFailureCode: 'PI_AI_ERROR', lastFailureStatus: 502, lastTurnEndKind: 'error',
    lastCancelCause: 'upstream-reset', lastRetryReason: 'fallback:fb/fb-m', lastRetriedAt: now - 20_000,
    retiredAt: null, reuseStatus: null,
  })
  assert.deepEqual(children['child-gov-archived'], {
    childId: 'child-gov-archived', agentName: 'archived-reader', label: 'archived worker', dispatchState: 'ended',
    leaseState: 'none', readOnly: true, writeScope: [], cwd: '/read/only',
    worktree: { id: 'wt-gov-conflict', branch: 'dsh-wt/gov-conflict', state: 'merge_conflict', conflictFiles: [] },
    activeRoute: null, routeSource: { kind: 'default' },
    retryCount: 0, maxRetries: 2, fallbackCount: 0,
    lastFailureCode: null, lastFailureStatus: null, lastTurnEndKind: null, lastCancelCause: null,
    lastRetryReason: null, lastRetriedAt: null, retiredAt: null, reuseStatus: 'archived',
  })
  assert.deepEqual(children['child-gov-retired'], {
    childId: 'child-gov-retired', agentName: null, label: 'retired worker', dispatchState: 'ended',
    leaseState: 'released', readOnly: false, writeScope: ['only.txt'], cwd: null,
    worktree: { id: 'wt-gov-cleanup', branch: null, state: 'cleanup_failed', conflictFiles: [] },
    activeRoute: { provider: 'p2', model: 'm2' }, routeSource: { kind: 'ad-hoc' },
    retryCount: 1, maxRetries: 2, fallbackCount: 0,
    lastFailureCode: null, lastFailureStatus: null, lastTurnEndKind: null, lastCancelCause: null,
    lastRetryReason: null, lastRetriedAt: null, retiredAt: now - 1000, reuseStatus: 'retired',
  })
  assert.equal(governance.worktrees.length, 4, 'closed rows of this session are included; other sessions are excluded')
  for (const tree of governance.worktrees) {
    assert.deepEqual(Object.keys(tree), ['id', 'childId', 'branch', 'state', 'label', 'conflictFiles'])
  }
  assert.deepEqual(governance.worktrees, [
    { id: 'wt-gov-merged', childId: null, branch: 'dsh-wt/gov-merged', state: 'merged', label: 'already merged', conflictFiles: [] },
    { id: 'wt-gov-cleanup', childId: 'child-gov-retired', branch: null, state: 'cleanup_failed', label: null, conflictFiles: [] },
    { id: 'wt-gov-conflict', childId: 'child-gov-archived', branch: 'dsh-wt/gov-conflict', state: 'merge_conflict', label: 'resolve conflicts', conflictFiles: [] },
    { id: 'wt-gov-review', childId: 'child-gov-rich', branch: 'dsh-wt/gov-review', state: 'ready_for_review', label: 'review changes', conflictFiles: [] },
  ])
  assert.deepEqual(parseSessionGovernanceResult(governance), governance)
  assert.equal(h.logs.warn.some((line) => /恢复保护状态失败|state store|cannot open/.test(line)), false)

  // A caller cannot poison later responses by mutating nested containers.
  const pristine = structuredClone(governance)
  governance.children[0].writeScope.push('poison')
  governance.children[0].worktree.conflictFiles.push('poison')
  governance.children[0].activeRoute.provider = 'poison'
  governance.worktrees[0].conflictFiles.push('poison')
  governance.counts.running = 99
  assert.deepEqual(await remote.getSessionGovernance(parentId), pristine)
  const fresh = await remote.getSessionGovernance(parentId)
  assert.deepEqual(fresh.counts, { running: 0, ended: 3, activeLeases: 0, worktreePendingReview: 3, worktreeTotal: 4 })
  assert.equal(fresh.children.some((child) => child.writeScope.includes('poison')), false)
  assert.equal(fresh.children.every((child) => child.worktree === null || child.worktree.conflictFiles.every((file) => file !== 'poison')), true)
  assert.equal(fresh.worktrees.every((tree) => tree.conflictFiles.every((file) => file !== 'poison')), true)
})

test('getSessionGovernance reflects live active leases, retry and fallback diagnostics, retirement and idle archive', async (t) => {
  let now = 1_900_000_000_000
  t.mock.method(Date, 'now', () => now)
  const parentId = 'gov-live-parent'
  const parent = fakeAgent({ id: parentId, header: { cwd: process.cwd() } })
  parent.agent.followup = () => {}
  const childSpecs = [
    ['gov-live-active', 'active governance worker', ['gov-active.js']],
    ['gov-live-retired', 'retired governance worker', ['gov-retire.js']],
    ['gov-live-archived', 'archived governance worker', ['gov-archive.js']],
    ['gov-live-fallback', 'fallback governance worker', ['gov-fallback.js']],
  ]
  const children = new Map()
  for (const [id] of childSpecs) {
    const child = fakeAgent({ id, depth: 1, header: { parentSession: parentId, rootSessionId: parentId } }).agent
    child.status = 'idle'
    child.session.id = id
    children.set(id, child)
  }
  const liveAgents = new Map([[parentId, parent.agent], ...children])
  let nextChild = 0
  const prompts = []
  const selectCalls = []
  const h = remoteHarness({
    agents: { get: (id) => liveAgents.get(id), list: () => [...liveAgents.values()] },
    subagents: {
      resolveMaxDepth: () => 1,
      capacityOf: () => ({ running: 0, limit: 5 }),
      async startActivation() {
        const [id] = childSpecs[nextChild]
        nextChild += 1
        return { childId: id, runId: 'run-' + id }
      },
      async prompt(request) { prompts.push(request); return { messageId: 'gov-prompt-' + prompts.length } },
      async selectModel(...args) { selectCalls.push(args); return { ok: true } },
    },
  })
  await h.created({ agent: parent.agent, source: 'create' })
  const remote = h.remote
  const delegate = toolNamed(h, 'delegate')
  const status = toolNamed(h, 'delegate_status')
  const exec = { agent: parent.agent, signal: new AbortController().signal }
  const start = async (description, writeScope, extra = {}) => {
    const value = await delegate.execute({ description, prompt: 'work', isolation: 'shared', writeScope, ...extra }, exec)
    return value.subagentId
  }
  h.state.scenarioRoutingEnabled = true
  h.state.scenarioRoutingEntries = [{ scenario: 'batch', provider: 'p', model: 'm', reasoningEffort: 'high' }]
  const activeId = await start('active governance worker', ['gov-active.js'], { provider: 'p', model: 'm', reasoning_effort: 'high' })
  assert.equal(activeId, 'gov-live-active')
  const activeDiagnosedAt = now

  // Two bounded same-model retry hints, then an error turn/end supplies kind/code/status/cancel cause.
  const requestError = h.handlers.get('agent/request-error')
  const decline = async () => undefined
  assert.deepEqual(await requestError({ agent: children.get(activeId), failure: { code: 'STREAM_CLOSED', status: 503, message: 'socket closed' }, signal: new AbortController().signal }, decline), { kind: 'retry' })
  assert.deepEqual(await requestError({ agent: children.get(activeId), failure: { code: 'PI_AI_ERROR', status: 502 } }, decline), { kind: 'retry' })
  h.handlers.get('session/event')(children.get(activeId).session, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: 'invalid key' }, reason: { kind: 'auth' } } },
  })

  const retiredId = await start('retired governance worker', ['gov-retire.js'])
  assert.equal(retiredId, 'gov-live-retired')
  assert.equal(await h.handlers.get('subagent/end')({ id: retiredId, stopReason: 'completed' }), 'settled')
  now += 1000
  const retired = await status.execute({ action: 'edit', childId: retiredId, retire: true }, exec)
  assert.equal(retired.details.retired, true)
  const retiredAt = retired.details.retiredAt
  assert.equal(retiredAt, now)

  const archivedId = await start('archived governance worker', ['gov-archive.js'])
  assert.equal(archivedId, 'gov-live-archived')
  assert.equal(await h.handlers.get('subagent/end')({ id: archivedId, stopReason: 'completed' }), 'settled')
  now += 6 * 60_000

  let governance = await remote.getSessionGovernance(parentId)
  assert.deepEqual(governance.counts, { running: 1, ended: 2, activeLeases: 1, worktreePendingReview: 0, worktreeTotal: 0 })
  assert.equal(governance.children.length, 3)
  assert.equal(governance.sessionId, parentId)
  assert.equal(governance.updatedAt, now)
  assert.deepEqual(parseSessionGovernanceResult(governance), governance)
  for (const child of governance.children) assert.deepEqual(Object.keys(child).sort(), GOVERNANCE_CHILD_FIELDS)
  const byId = (result) => Object.fromEntries(result.children.map((child) => [child.childId, child]))

  const active = byId(governance)[activeId]
  assert.equal(active.dispatchState, 'running')
  assert.equal(active.leaseState, 'held')
  assert.equal(active.readOnly, false)
  assert.equal(active.reuseStatus, 'active')
  assert.equal(active.worktree, null)
  assert.equal(active.retiredAt, null)
  assert.deepEqual(active.activeRoute, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.deepEqual(active.routeSource, { kind: 'scenario', scenarioKey: 'batch' })
  assert.equal(active.retryCount, 2)
  assert.equal(active.maxRetries, 2)
  assert.equal(active.fallbackCount, 0)
  assert.equal(active.lastFailureCode, 'AUTH')
  assert.equal(active.lastFailureStatus, 401)
  assert.equal(active.lastTurnEndKind, 'error')
  assert.equal(active.lastCancelCause, 'auth')
  assert.equal(typeof active.lastRetryReason, 'string')
  assert.equal(active.lastRetryReason.length > 0, true)
  assert.equal(active.lastRetriedAt, activeDiagnosedAt)
  assert.equal(active.writeScope.length, 1)
  assert.equal(path.basename(active.writeScope[0]), 'gov-active.js')
  assert.equal(typeof active.cwd, 'string')

  const archivedRow = byId(governance)[archivedId]
  assert.equal(archivedRow.dispatchState, 'ended')
  assert.equal(archivedRow.leaseState, 'released')
  assert.equal(archivedRow.retiredAt, null)
  assert.equal(archivedRow.reuseStatus, 'archived', 'the persisted idle deadline archives a settled child')
  assert.equal(archivedRow.activeRoute, null)

  const retiredRow = byId(governance)[retiredId]
  assert.equal(retiredRow.dispatchState, 'ended')
  assert.equal(retiredRow.retiredAt, retiredAt)
  assert.equal(retiredRow.reuseStatus, 'retired', 'retired wins over any archive state')
  assert.equal(typeof retiredRow.retiredAt, 'number')

  // A separate fallback-enabled child: auto fallback switches the model and re-enqueues it.
  h.state.autoRetryEnabled = false
  h.state.workerFallbackEnabled = true
  h.state.workerFallbackMode = 'auto'
  h.state.workerFallbackRoutes = [{ provider: 'fb', model: 'fb-m', reasoningEffort: 'high' }]
  const fallbackId = await start('fallback governance worker', ['gov-fallback.js'])
  assert.equal(fallbackId, 'gov-live-fallback')
  assert.equal(await h.handlers.get('subagent/end')({ id: fallbackId, stopReason: 'error' }), 'fallback')
  assert.equal(selectCalls.length, 1)
  assert.equal(prompts.length, 1)
  governance = await remote.getSessionGovernance(parentId)
  assert.deepEqual(parseSessionGovernanceResult(governance), governance)
  const fallbackRow = byId(governance)[fallbackId]
  assert.equal(fallbackRow.dispatchState, 'running')
  assert.equal(fallbackRow.reuseStatus, 'active')
  assert.deepEqual(fallbackRow.activeRoute, { provider: 'fb', model: 'fb-m', reasoningEffort: 'high' })
  assert.equal(fallbackRow.fallbackCount, 1)
  assert.equal(typeof fallbackRow.lastRetryReason, 'string')
  assert.equal(fallbackRow.lastRetryReason.startsWith('fallback:fb/fb-m'), true)
  assert.equal(typeof fallbackRow.retryCount, 'number')
  assert.deepEqual(governance.counts, { running: 2, ended: 2, activeLeases: 2, worktreePendingReview: 0, worktreeTotal: 0 })
  assert.equal(governance.updatedAt, now)
})

const waitForCondition = async (predicate, timeoutMs = 1500) => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return true
}

test('U4: a managed child repeat-tool-reminder session/event runs inspectNow immediately and wakes the parent', async () => {
  const r = recoveryHarness({ parentId: 'p2c-u4-reminder-root', childId: 'p2c-u4-reminder-child', runId: 'run-u4-reminder' })
  await r.h.created({ agent: r.parent.agent, source: 'create' })
  r.child.session.log = []
  r.h.ctx.sessions.get = (id) => id === r.childId ? r.child.session : undefined
  const exec = { agent: r.parent.agent, signal: new AbortController().signal }
  await toolNamed(r.h, 'delegate').execute(
    { description: 'loop worker', prompt: 'work', isolation: 'shared', writeScope: ['loop.js'] }, exec)
  assert.equal(r.inbox.length, 0, 'the default 600 s supervision interval has not elapsed')

  // Native DSH 0.3.0 shape: the reminder is a user/message wrapped in data.message with source.summary.
  const summary = 'read × 3 repeatedly'
  const reminder = {
    seq: 1,
    type: 'user/message',
    data: {
      message: {
        id: 'u4-host-reminder', role: 'user',
        source: { kind: REPEAT_TOOL_REMINDER_SOURCE_KIND, summary },
        content: [{ type: 'text', text: '宿主检测到重复工具调用，请停止重复读取。' }],
      },
    },
  }
  r.child.session.log.push(reminder)
  r.h.handlers.get('session/event')(r.child.session, reminder)

  assert.equal(await waitForCondition(() => r.inbox.length > 0), true, 'inspectNow wakes the parent without a timer tick')
  assert.equal(r.inbox.length, 1)
  const notice = r.inbox[0]
  assert.equal(notice.role, 'user')
  assert.equal(notice.source.kind, mod.SUPERVISE_SOURCE_KIND)
  assert.deepEqual(notice.source.childIds, [r.childId])
  const text = notice.content.map((part) => part.text ?? '').join('\n')
  assert.equal(text.includes(summary), true, 'the host reminder summary is surfaced to the parent')
  assert.match(text, /重复工具调用提醒|原地打转|读取/)
  assert.equal(r.prompts.length, 0, 'the reminder signal itself never enqueues a retry prompt')
})

test('U4: an abnormal turn/end of a dead managed child is backfilled into timeline and retry by onChildInactive', async () => {
  let scan
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = (fn) => {
    scan = fn
    return { unref() {} }
  }
  let r
  try {
    r = recoveryHarness({ parentId: 'p2c-u4-dead-root', childId: 'p2c-u4-dead-child', runId: 'run-u4-dead' })
  } finally {
    globalThis.setInterval = realSetInterval
  }
  assert.equal(typeof scan, 'function', 'apply installed the 5 s fallback scan')
  await r.h.created({ agent: r.parent.agent, source: 'create' })
  r.child.session.log = []
  r.h.ctx.sessions.get = (id) => id === r.childId ? r.child.session : undefined
  const exec = { agent: r.parent.agent, signal: new AbortController().signal }
  await toolNamed(r.h, 'delegate').execute(
    { description: 'dead worker', prompt: 'work', isolation: 'shared', writeScope: ['dead.js'] }, exec)

  // The child crashed with an auth-class error and is no longer alive. Nothing announced
  // this turn/end to the plugin: only the supervisor's inactive-child diagnosis reads it.
  r.child.session.log.push({
    seq: 7,
    type: 'turn/end',
    data: {
      turn: 1,
      reason: { kind: 'error', error: { code: 'AUTH', status: 401, message: 'invalid key' }, reason: { kind: 'upstream' } },
    },
  })
  r.liveAgents.delete(r.childId)
  await scan()

  const status = toolNamed(r.h, 'delegate_status')
  const before = (await status.execute({ childId: r.childId }, exec)).details.items[0]
  assert.equal(before.lastTurnEndKind, 'error', 'timeline receives the abnormal turn-end kind')
  assert.equal(before.lastFailureCode, 'AUTH')
  assert.equal(before.lastFailureStatus, 401)
  assert.equal(before.lastCancelCause, 'upstream')

  // The retry policy cached the very same turn/end: a D-class AUTH failure is terminal,
  // whereas an uncached bare stopReason "error" would have been retried as transient.
  const outcome = await r.h.handlers.get('subagent/end')({ id: r.childId, stopReason: 'error' })
  assert.equal(outcome, 'terminal-no-retry')
  assert.equal(r.prompts.length, 0, 'no automatic retry is enqueued for the cached deterministic failure')
  assert.equal(r.selectCalls.length, 0, 'no automatic fallback is attempted for the cached deterministic failure')
  assert.equal(r.inbox.length, 0, 'no failure or retry notice is generated for a terminal diagnosis')
  const after = (await status.execute({ childId: r.childId }, exec)).details.items[0]
  assert.equal(after.lastTurnEndKind, 'error')
  assert.equal(after.lastFailureCode, 'AUTH')
  assert.equal(after.lastFailureStatus, 401)
  assert.equal(after.lastCancelCause, 'upstream')
})


// P0-1 / P0-2 regressions run against a real storage-backed state store and the
// existing fake host seams. The in-memory domain mirrors the single-layout domain
// contract (tables, entries, put/delete, global) closely enough for the plugin's
// state-store adapter; rows are exposed so tests can assert durable fields directly.
function p0StorageFacility() {
  const tables = new Map()
  let global
  const rows = (name) => [...(tables.get(name)?.values() ?? [])]
  return {
    tables, rows,
    async open(spec) {
      for (const name of Object.keys(spec.tables)) if (!tables.has(name)) tables.set(name, new Map())
      if (global === undefined) global = structuredClone(spec.global.initial)
      let closed = false
      const checkOpen = () => assert.equal(closed, false, '存储域已关闭，不能继续读写')
      return {
        table(name) {
          const data = tables.get(name)
          return {
            entries: () => [...data.entries()],
            async put(key, value) {
              checkOpen()
              const parsed = spec.tables[name].valueSchema.parse(structuredClone(value))
              if (parsed.__corrupt === true) throw new Error('invalid ' + name + ' write')
              data.set(key, parsed)
            },
            async delete(key) { checkOpen(); return data.delete(key) },
            async deleteMany(keys) { checkOpen(); for (const key of keys) data.delete(key) },
          }
        },
        global: {
          get: () => structuredClone(global),
          async set(value) { checkOpen(); global = structuredClone(spec.global.schema.parse(value)) },
        },
        async close() { checkOpen(); closed = true },
      }
    },
  }
}

async function p0StorageHarness(t, options = {}) {
  const {
    state = {}, facility = p0StorageFacility(), parentId = 'p0-root', childId = 'p0-child',
    runId = 'run-1', childStatus = 'idle',
  } = options
  const parent = fakeAgent({ id: parentId, header: { cwd: process.cwd() } }).agent
  const inbox = []
  parent.followup = (message) => inbox.push(message)
  const child = fakeAgent({
    id: childId, depth: 1, header: { parentSession: parentId, rootSessionId: parentId },
  }).agent
  child.status = childStatus
  child.session.id = childId
  child.session.log = []
  const liveAgents = new Map([[parentId, parent], [childId, child]])
  const specs = []
  const prompts = []
  const selectCalls = []
  const subagents = {
    resolveMaxDepth: () => 1,
    capacityOf: () => ({ running: 0, limit: 4 }),
    async startActivation(spec) {
      specs.push(spec)
      child.status = 'running'
      return { childId, runId }
    },
    async prompt(request) {
      prompts.push(request)
      return { messageId: 'p0-prompt-' + prompts.length }
    },
    async selectModel(...args) { selectCalls.push(args); return { ok: true } },
    async resolveName(_parent, target) { return target },
  }
  const harness = fakeCtx({
    allowed: ['delegate', 'orchestrate', 'delegate_status'],
    agents: { get: (id) => liveAgents.get(id), list: () => [...liveAgents.values()] },
    sessions: { get: (id) => liveAgents.get(id)?.session, flush: async () => true },
    subagents,
  })
  const services = new Map()
  harness.ctx.get = (name) => name === 'storageDomain' ? facility : services.get(name)
  harness.ctx.provide = (name, service) => { services.set(name, service); return () => services.delete(name) }
  services.set('typert', { register: () => () => {} })
  Object.assign(harness.state, state)
  mod.apply(harness.ctx, harness.config)
  let disposal
  const dispose = () => disposal ??= (async () => {
    for (const effect of [...harness.effects].toReversed()) await effect.dispose?.()
  })()
  t.after(() => dispose())
  await coldRestartDelay()
  await harness.handlers.get('agent/created')({ agent: parent, source: 'create' })
  const exec = { agent: parent, signal: new AbortController().signal }
  const created = (payload) => harness.handlers.get('agent/created')(payload)
  const delegateStatus = () => toolNamed(harness, 'delegate_status')
  return {
    ...harness, parentId, childId, parent, child, liveAgents, inbox, services, facility, subagents,
    prompts, selectCalls, specs, exec, created, dispose, rows: (name) => facility.rows(name),
    delegateRow: () => facility.rows('delegates').find((row) => row.childId === childId),
    actionRow: (key) => facility.rows('actions').find((row) => row.key === key),
    delegate: (args = {}) => toolNamed(harness, 'delegate').execute({
      description: 'p0 storage worker', prompt: 'work', isolation: 'shared', writeScope: ['p0-output.txt'], ...args,
    }, exec),
    async start(nextRunId) {
      child.status = 'running'
      return harness.handlers.get('subagent/start')({ id: childId, parentSessionId: parentId, runId: nextRunId })
    },
    async end(endRunId, stopReason = 'completed') {
      child.status = 'idle'
      return harness.handlers.get('subagent/end')({ id: childId, parentSessionId: parentId, runId: endRunId, stopReason })
    },
    send(deliver) {
      return harness.handlers.get('tools/execute')(
        { ...exec, name: 'send_message', arguments: { agent: childId, message: '继续处理' } }, deliver)
    },
    preflight() { return beforeMessage(harness, exec, childId) },
    async status() { return (await delegateStatus().execute({ childId }, exec)).details },
    async summary() { return (await delegateStatus().execute({ action: 'summary' }, exec)).details },
    async edit(changes) {
      return (await delegateStatus().execute({ ...changes, action: 'edit', childId }, exec)).details
    },
  }
}

const P0_RESUME_RUN1 = 'resume:p0-root:p0-child:run-1'

test('P0-1 A: a completed run-2 end closes an accepted run-1 wake without a start event', async (t) => {
  const h = await p0StorageHarness(t)
  await h.delegate()
  assert.equal(await h.end('run-1', 'completed'), 'settled')
  const accepted = await h.send(async () => ({ isError: false, value: { messageId: 'p0-a-accepted' } }))
  assert.equal(accepted.value.messageId, 'p0-a-accepted')
  assert.equal(h.actionRow(P0_RESUME_RUN1).phase, 'accepted')
  assert.equal(h.delegateRow().wakeActionKey, P0_RESUME_RUN1)

  // The host sends only the end of the new run: the wake's start was never observed.
  await h.end('run-2', 'completed')
  const row = h.delegateRow()
  assert.equal(row.dispatchState, 'ended')
  assert.equal(row.runId, 'run-2')
  assert.equal(row.wakeActionKey, null)
  assert.equal(h.actionRow(P0_RESUME_RUN1).phase, 'done')
  const summary = await h.summary()
  assert.equal(summary.counts.awaitingRun, 0)
  assert.equal(summary.items.find((item) => item.childId === h.childId).state, 'ended')

  assert.equal((await h.preflight()).kind, 'continue')
  let delivered = 0
  const again = await h.send(async () => {
    delivered += 1
    return { isError: false, value: { messageId: 'p0-a-next-wake' } }
  })
  assert.equal(again.value.messageId, 'p0-a-next-wake')
  assert.equal(delivered, 1, 'a settled child can be woken again after the stale accepted wake is closed')
})

test('P0-1 B: a wake answered by subagent/start run-2 is marked done before delivery returns, then running corrections and later wakes pass', async (t) => {
  const h = await p0StorageHarness(t)
  await h.delegate()
  await h.end('run-1', 'completed')
  let observedDuringDeliver
  const first = await h.send(async () => {
    await h.start('run-2')
    observedDuringDeliver = {
      phase: h.actionRow(P0_RESUME_RUN1).phase,
      wakeActionKey: h.delegateRow().wakeActionKey,
      runId: h.delegateRow().runId,
    }
    return { isError: false, value: { messageId: 'p0-b-first-wake' } }
  })
  assert.equal(first.value.messageId, 'p0-b-first-wake')
  assert.deepEqual(observedDuringDeliver, { phase: 'done', wakeActionKey: null, runId: 'run-2' },
    'runStarted closes the wake while deliver is still on the stack')
  assert.equal(h.actionRow(P0_RESUME_RUN1).phase, 'done', 'the completed deliver must not overwrite done back to accepted')
  assert.equal(h.delegateRow().wakeActionKey, null)

  // The child is running now: a live correction is delivered without a new wake reservation.
  let corrections = 0
  const corrected = await h.send(async () => {
    corrections += 1
    return { isError: false, value: { messageId: 'p0-b-running-correction' } }
  })
  assert.equal(corrected.value.messageId, 'p0-b-running-correction')
  assert.equal(corrections, 1, 'a running child is never refused as in-flight')
  assert.equal(h.rows('actions').filter((action) => action.kind === 'resume').length, 1,
    'real-time correction while running does not create another durable wake')

  assert.equal(await h.end('run-2', 'completed'), 'settled')
  let after = 0
  const nextWake = await h.send(async () => {
    after += 1
    return { isError: false, value: { messageId: 'p0-b-next-wake' } }
  })
  assert.equal(nextWake.value.messageId, 'p0-b-next-wake')
  assert.equal(after, 1, 'after run-2 settles the child can be woken again')
})

test('P0-1 C: an accepted run-1 wake stays locked across an old duplicate end and a cold restart', async (t) => {
  const old = await p0StorageHarness(t)
  await old.delegate()
  await old.end('run-1', 'completed')
  let firstDelivered = 0
  const accepted = await old.send(async () => {
    firstDelivered += 1
    return { isError: false, value: { messageId: 'p0-c-accepted' } }
  })
  assert.equal(accepted.value.messageId, 'p0-c-accepted')
  assert.equal(firstDelivered, 1)
  assert.equal(old.actionRow(P0_RESUME_RUN1).phase, 'accepted')

  // A duplicate end of the old run cannot advance, settle, or unlock the accepted wake.
  await old.end('run-1', 'completed')
  assert.equal(old.actionRow(P0_RESUME_RUN1).phase, 'accepted')
  assert.equal(old.delegateRow().wakeActionKey, P0_RESUME_RUN1)
  const stale = old.delegateRow()
  assert.equal(stale.runId, null, 'the accepted wake has not yet been claimed by a host run')
  assert.equal(stale.dispatchState, 'running')
  await old.dispose()

  // Cold hydration loses the in-memory reservation, but the durable accepted action
  // still blocks a second wake of the very same run.
  const current = await p0StorageHarness(t, { facility: old.facility })
  assert.equal(current.actionRow(P0_RESUME_RUN1).phase, 'accepted')
  assert.equal(current.delegateRow().wakeActionKey, P0_RESUME_RUN1)
  const decision = await current.preflight()
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /already-accepted/)
  let delivered = 0
  await assert.rejects(current.send(async () => {
    delivered += 1
    return { isError: false, value: { messageId: 'p0-c-must-not-deliver' } }
  }), /already-accepted/)
  assert.equal(delivered, 0, 'a still-accepted wake never reaches the host a second time')
  assert.equal(current.actionRow(P0_RESUME_RUN1).phase, 'accepted')
})

test('P0-2 D (7A): selectModel hydrating an idle child with agent/created resume leaves a settled delegate ended and wakeable', async (t) => {
  const fallback = { provider: 'fb', model: 'fb-m' }
  const h = await p0StorageHarness(t, {
    state: { workerFallbackEnabled: true, workerFallbackMode: 'manual', workerFallbackRoutes: [fallback] },
  })
  await h.delegate()
  assert.equal(await h.end('run-1', 'completed'), 'settled')
  let idleResumes = 0
  h.subagents.selectModel = async (...args) => {
    h.selectCalls.push(args)
    idleResumes += 1
    await h.created({ agent: h.child, source: 'resume' })
    return { ok: true }
  }
  const edited = await h.edit({ provider: fallback.provider, model: fallback.model })
  assert.equal(idleResumes, 1)
  assert.equal(h.selectCalls.length, 1)
  assert.equal(h.selectCalls[0][0], h.childId)
  assert.deepEqual(h.selectCalls[0][1], fallback)
  assert.equal(edited.activeRoute.model, fallback.model)

  const row = h.delegateRow()
  assert.equal(row.dispatchState, 'ended')
  assert.equal(row.leaseState, 'released')
  assert.equal(row.wakeActionKey, null)
  assert.deepEqual(row.activeRoute, fallback)
  assert.equal(h.rows('actions').some((action) => action.kind === 'resume'), false,
    'the idle metadata hydration must not invent a resume action')

  assert.equal((await h.preflight()).kind, 'continue')
  let delivered = 0
  const receipt = await h.send(async () => {
    delivered += 1
    return { isError: false, value: { messageId: 'p0-d-wake' } }
  })
  assert.equal(receipt.value.messageId, 'p0-d-wake')
  assert.equal(delivered, 1, 'a model edit must not leave the delegate locked as in-flight')
})

test('P0-2 E (2C): automatic fallback survives idle selectModel hydration, switches the route, and suppresses the failed notice', async (t) => {
  const fallback = { provider: 'fb', model: 'fb-m' }
  const h = await p0StorageHarness(t, {
    state: { workerFallbackEnabled: true, workerFallbackMode: 'auto', workerFallbackRoutes: [fallback] },
  })
  await h.delegate()
  h.handlers.get('session/event')(h.child.session, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: 'rate limited' } } },
  })
  let idleResumes = 0
  h.subagents.selectModel = async (...args) => {
    h.selectCalls.push(args)
    idleResumes += 1
    await h.created({ agent: h.child, source: 'resume' })
    return { ok: true }
  }
  assert.equal(await h.end('run-1', 'error'), 'fallback')
  assert.equal(idleResumes, 1)
  assert.equal(h.selectCalls.length, 1)
  assert.equal(h.selectCalls[0][0], h.childId)
  assert.deepEqual(h.selectCalls[0][1], fallback)
  assert.equal(h.selectCalls[0][2].kind, 'ancestor')
  assert.equal(h.prompts.length, 1, 'the fallback prompt is delivered through ctx.subagents.prompt')
  assert.equal(h.prompts[0].childSessionId, h.childId)
  const promptText = h.prompts[0].content[0].text
  assert.match(promptText, /插件自动回退（第 1 次）/)
  assert.equal(promptText.includes('fb/fb-m'), true)

  const row = h.delegateRow()
  assert.deepEqual(row.activeRoute, fallback)
  assert.equal(row.fallbackCount, 1)
  const item = (await h.status()).items.find((entry) => entry.childId === h.childId)
  assert.deepEqual(item.activeRoute, fallback)
  assert.equal(item.fallbackCount, 1)

  const notice = failedSettlementNotice(h.childId, 'p0-e-failed-notice')
  const frame = { agent: h.parent, turn: 1, step: 1, messages: [notice], signal: new AbortController().signal }
  let nextCalls = 0
  const decision = await h.handlers.get('agent/pre-step')(frame, async () => {
    nextCalls += 1
    return { kind: 'enter', messages: frame.messages }
  })
  assert.deepEqual(decision, { kind: 'reject' }, 'a delivered automatic fallback silences the false parent wake-up')
  assert.equal(nextCalls, 0)
})

test('P0-2 F: a real host cold resume with a new runId or running status still enters resumeFromHost and takes a write lease', async (t) => {
  const variants = [
    { label: 'new runId', status: 'idle', payload: { source: 'resume', runId: 'run-2' } },
    { label: 'running status', status: 'running', payload: { source: 'resume' } },
  ]
  for (const [index, variant] of variants.entries()) {
    const parentId = 'p0-f-root-' + index
    const childId = 'p0-f-child-' + index
    const old = await p0StorageHarness(t, { parentId, childId })
    await old.delegate()
    await old.end('run-1', 'completed')
    await old.dispose()

    const current = await p0StorageHarness(t, {
      parentId, childId, facility: old.facility, childStatus: variant.status,
    })
    assert.equal(current.delegateRow().dispatchState, 'ended', variant.label)
    await current.created({ agent: current.child, ...variant.payload })
    const row = current.delegateRow()
    assert.equal(row.dispatchState, 'running', variant.label + ': resumeFromHost reopens the durable attempt')
    assert.equal(row.leaseState, 'held', variant.label + ': the resumed attempt holds its write lease')
    assert.equal(row.attemptSeq, 2, variant.label)
    const held = current.rows('leases').filter((lease) => lease.ownerId === childId)
    assert.equal(held.length, 1, variant.label + ': a durable write lease is persisted for the resumed child')
    assert.equal(held[0].parentId, parentId)
    if (variant.label === 'new runId') {
      assert.equal(row.runId, 'run-2')
      assert.equal(row.wakeActionKey, null)
      assert.equal(current.actionRow('resume:' + parentId + ':' + childId + ':run-1').phase, 'done')
    } else {
      assert.equal(row.wakeActionKey, 'resume:' + parentId + ':' + childId + ':run-1')
      assert.equal(current.actionRow(row.wakeActionKey).phase, 'accepted')
    }
  }
})

// ---- Reusable worktree after merge (Leaf W2) ----------------------------------------

const commitAllIn = (dir, message) => {
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
  execFileSync('git', ['commit', '-m', message, '--quiet'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
}
const gitIn = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

test('Leaf W2 config: deleteWorktreeAfterMerge is a volatile boolean that defaults off', () => {
  const fields = mod.Config.fields
  assert.ok(fields.deleteWorktreeAfterMerge, 'the switch is declared on the Config schema')
  assert.equal(fields.deleteWorktreeAfterMerge.defaultValue, false)
  assert.equal(fields.deleteWorktreeAfterMerge.isVolatile, true, 'the switch must be live-reloadable')
  // The historical isolation switch is unchanged beside it.
  assert.equal(fields.worktreeIsolationEnabled.defaultValue, true)
  assert.equal(fields.worktreeIsolationEnabled.isVolatile, true)
})

test('Leaf W2 wiring: omitted deleteAfterMerge follows the live session policy, defaults to sync-and-retain, and explicit true cleans up', async (t) => {
  const { cwd, git } = gitFixture(t)
  const exec = phase2Exec(cwd)
  const starts = []
  const harness = start({ subagents: {
    resolveMaxDepth: () => 1,
    async startActivation(spec) {
      starts.push(spec)
      fs.writeFileSync(path.join(spec.cwd, 'result.txt'), `turn ${starts.length}\n`)
      commitAllIn(spec.cwd, `turn ${starts.length}`)
      return { childId: `w2-worker-${starts.length}` }
    },
  } })
  harness.state.deleteWorktreeAfterMerge = undefined
  const delegate = toolNamed(harness, 'delegate')
  const manage = toolNamed(harness, 'worktree_manage')
  const status = toolNamed(harness, 'delegate_status')
  const args = { ...isolatedClaim, cwd: 'nested', writeScope: ['nested/result.txt'] }
  const runOne = async (description) => {
    const value = await delegate.execute({ ...args, description }, exec)
    assert.ok(value.worktree)
    harness.handlers.get('subagent/end')({ id: value.subagentId, stopReason: 'completed' })
    return value
  }

  // 1. Omitted deleteAfterMerge with the default policy (field absent => false): keep + sync.
  const first = await runOne('retain default')
  const merged = await manage.execute({ action: 'merge', worktreeId: first.worktree.id, strategy: 'squash' }, exec)
  assert.equal(merged.details.ok, true)
  assert.equal(merged.details.worktree.state, 'synced')
  assert.equal(merged.details.worktree.cleaned, false)
  assert.equal(fs.existsSync(first.worktree.path), true, 'the default keeps the checkout in place')
  assert.ok(git('branch', '--list', first.worktree.branch).includes(first.worktree.branch))
  assert.equal(git('rev-parse', 'HEAD'), gitIn(first.worktree.path, 'rev-parse', 'HEAD'))
  assert.equal(git('rev-parse', first.worktree.branch), gitIn(first.worktree.path, 'rev-parse', 'HEAD'))
  assert.equal(fs.readFileSync(path.join(cwd, 'nested', 'result.txt'), 'utf8'), 'turn 1\n')
  assert.match(merged.content[0].text, /原位对齐主线最新提交.*保留可复用/)
  assert.equal(fs.readFileSync(path.join(first.worktree.path, 'nested', 'result.txt'), 'utf8'), 'turn 1\n')

  // 2. A synced record survives later dispatches and is still counted as reusable, not closed.
  for (let index = 0; index < 4; index += 1) {
    await runOne(`filler ${index}`)
  }
  const list = await manage.execute({ action: 'list' }, exec)
  const listed = list.details.worktrees.find((row) => row.id === first.worktree.id)
  assert.equal(listed.state, 'synced')
  assert.equal(list.details.worktrees.filter((row) => row.state === 'synced').length, 1)
  assert.equal(git('status', '--porcelain'), '')

  // 3. Retiring the synced child reports its retained worktree and the discard hint.
  const retired = await status.execute({ action: 'edit', childId: first.subagentId, retire: true }, exec)
  assert.equal(retired.details.retired, true)
  assert.deepEqual(retired.details.retainedWorktree, { id: first.worktree.id, state: 'synced', branch: first.worktree.branch })
  assert.ok(retired.content[0].text.includes('该子代理仍保留已同步工作树 ' + first.worktree.id + '（state: synced），确认不再需要后可调用 worktree_manage(action: "discard", worktreeId: "' + first.worktree.id + '") 清理。'))
  const discarded = await manage.execute({ action: 'discard', worktreeId: first.worktree.id }, exec)
  assert.equal(discarded.details.ok, true)
  assert.equal(fs.existsSync(first.worktree.path), false)
  assert.equal(git('branch', '--list', first.worktree.branch), '')

  // 4. Explicit true always deletes, even while the session policy is off.
  const explicit = await runOne('explicit delete')
  // Full merge (not squash) so the merged branch is an ancestor of mainline HEAD and can be deleted cleanly.
  const gone = await manage.execute({ action: 'merge', worktreeId: explicit.worktree.id, strategy: 'merge', deleteAfterMerge: true }, exec)
  assert.equal(gone.details.ok, true, JSON.stringify(gone.details))
  assert.equal(gone.details.cleaned, true)
  assert.equal(gone.details.worktree.state, 'merged')
  assert.equal(fs.existsSync(explicit.worktree.path), false)
  assert.equal(git('branch', '--list', explicit.worktree.branch), '')

  // 5. Turning the session switch on makes an omitted deleteAfterMerge delete immediately.
  harness.state.deleteWorktreeAfterMerge = true
  const second = await runOne('auto cleanup')
  const auto = await manage.execute({ action: 'merge', worktreeId: second.worktree.id, strategy: 'merge' }, exec)
  assert.equal(auto.details.ok, true)
  assert.notEqual(auto.details.worktree.state, 'synced')
  assert.equal(auto.details.cleaned, true)
  assert.equal(fs.existsSync(second.worktree.path), false)
  assert.equal(git('branch', '--list', second.worktree.branch), '')

  // 6. Explicit false overrides an enabled switch and retains again; default off also retains.
  const overridden = await runOne('explicit retain')
  const keptWhileOn = await manage.execute({ action: 'merge', worktreeId: overridden.worktree.id, strategy: 'squash', deleteAfterMerge: false }, exec)
  assert.equal(keptWhileOn.details.worktree.state, 'synced')
  assert.equal(fs.existsSync(overridden.worktree.path), true)
  harness.state.deleteWorktreeAfterMerge = false
  const third = await runOne('retained again')
  const kept = await manage.execute({ action: 'merge', worktreeId: third.worktree.id, strategy: 'squash' }, exec)
  assert.equal(kept.details.worktree.state, 'synced')
  assert.equal(fs.existsSync(third.worktree.path), true)
})

test('Leaf W2 wiring: a synced worktree is realigned to mainline HEAD before send_message wakes the same child', async (t) => {
  const { cwd, git } = gitFixture(t)
  const exec = phase2Exec(cwd)
  const starts = []
  let childAgent
  let hostDeliveries = 0
  const subagents = {
    resolveMaxDepth: () => 1,
    async startActivation(spec) {
      starts.push(spec)
      childAgent = fakeAgent({ id: 'w2-reuse-1', depth: 1 }).agent
      return { childId: 'w2-reuse-1', runId: `run-${starts.length}` }
    },
    async resolveName() { return 'w2-reuse-1' },
  }
  const harness = start({ agents: { get: (id) => id === 'w2-reuse-1' ? childAgent : undefined }, subagents })
  await harness.created({ agent: exec.agent, source: 'create' })
  const delegate = toolNamed(harness, 'delegate')
  const manage = toolNamed(harness, 'worktree_manage')
  const args = { ...isolatedClaim, cwd: 'nested', writeScope: ['nested/result.txt'] }
  // Round 1: the child edits and commits inside its checkout, then settles for review.
  const first = await delegate.execute(args, exec)
  assert.equal(first.subagentId, 'w2-reuse-1')
  fs.writeFileSync(path.join(starts[0].cwd, 'result.txt'), 'round one\n')
  commitAllIn(starts[0].cwd, 'round one')
  await harness.handlers.get('subagent/end')({ id: 'w2-reuse-1', stopReason: 'completed' })
  const merged = await manage.execute({ action: 'merge', worktreeId: first.worktree.id, strategy: 'squash' }, exec)
  assert.equal(merged.details.ok, true)
  assert.equal(merged.details.worktree.state, 'synced')
  const synced = merged.details.worktree
  const afterMerge = git('rev-parse', 'HEAD')
  assert.equal(gitIn(first.worktree.path, 'rev-parse', 'HEAD'), afterMerge)

  // Mainline advances with an unrelated commit after the merge.
  fs.writeFileSync(path.join(cwd, 'main-advance.txt'), 'mainline advance\n')
  git('add', '--', 'main-advance.txt')
  git('commit', '-m', 'main-advance')
  const advanced = git('rev-parse', 'HEAD')
  assert.notEqual(advanced, afterMerge)
  assert.equal(gitIn(first.worktree.path, 'rev-parse', 'HEAD'), afterMerge, 'the tree is still at the old base until the wake')

  // The preflight still accepts the target: no recheckout and no worktree-child-locked.
  const preStep = await beforeMessage(harness, exec, 'w2-reuse-1')
  assert.notEqual(preStep?.kind, 'deny')

  // The main agent directly wakes the SAME child. Alignment happens before host delivery.
  let treeAtDelivery
  const result = await harness.handlers.get('tools/execute')(
    { ...exec, name: 'send_message', arguments: { agent: 'w2-reuse-1' } },
    async () => {
      hostDeliveries += 1
      treeAtDelivery = gitIn(first.worktree.path, 'rev-parse', 'HEAD')
      return { isError: false, value: { messageId: 'w2-resume-msg' } }
    },
  )
  assert.equal(result.isError, false)
  assert.equal(treeAtDelivery, advanced, 'the checkout was fast-forwarded before the host was asked to deliver')
  assert.equal(gitIn(first.worktree.path, 'rev-parse', 'HEAD'), advanced)
  assert.equal(git('rev-parse', first.worktree.branch), advanced, 'the original branch also moved in place to mainline HEAD')
  assert.equal(gitIn(first.worktree.path, 'status', '--porcelain'), '')
  assert.ok(fs.existsSync(path.join(first.worktree.path, 'main-advance.txt')), 'the retained tree now contains the mainline advance')
  assert.equal(fs.existsSync(first.worktree.path), true, 'the same directory was reused')
  assert.equal(starts.length, 1, 'no new activation or recheckout was needed')
  assert.equal(hostDeliveries, 1, 'the host received exactly one resume delivery for the same child')
  const managed = await manage.execute({ action: 'inspect', worktreeId: first.worktree.id }, exec)
  assert.equal(managed.details.worktree.state, 'synced')
  assert.equal(managed.details.worktree.baseCommit, advanced)
  assert.equal(managed.details.headCommit, advanced)
  assert.equal(synced.id, first.worktree.id)
})

test('Leaf W2 wiring: a dirty synced worktree refuses send_message before any lease or ledger write', async (t) => {
  const { cwd, git } = gitFixture(t)
  const exec = phase2Exec(cwd)
  const starts = []
  let delivered = 0
  const harness = start({ subagents: {
    resolveMaxDepth: () => 1,
    async startActivation(spec) { starts.push(spec); return { childId: 'w2-dirty-1', runId: 'run-1' } },
    async resolveName() { return 'w2-dirty-1' },
    async prompt() { delivered += 1; return { messageId: 'never' } },
  } })
  const delegate = toolNamed(harness, 'delegate')
  const manage = toolNamed(harness, 'worktree_manage')
  const status = toolNamed(harness, 'delegate_status')
  const first = await delegate.execute({ ...isolatedClaim, cwd: 'nested', writeScope: ['nested/result.txt'] }, exec)
  fs.writeFileSync(path.join(starts[0].cwd, 'result.txt'), 'committed work\n')
  commitAllIn(starts[0].cwd, 'committed work')
  await harness.handlers.get('subagent/end')({ id: 'w2-dirty-1', stopReason: 'completed' })
  const merged = await manage.execute({ action: 'merge', worktreeId: first.worktree.id, strategy: 'squash' }, exec)
  assert.equal(merged.details.worktree.state, 'synced')
  const snapshot = async () => ({
    status: JSON.stringify((await status.execute({ action: 'query' }, exec)).details),
    tree: JSON.stringify((await manage.execute({ action: 'list' }, exec)).details),
  })
  const before = await snapshot()
  // An accidental edit inside the retained checkout: the wake must refuse and never overwrite it.
  const dirtyFile = path.join(first.worktree.path, 'nested', 'result.txt')
  fs.writeFileSync(dirtyFile, 'uncommitted local work\n')
  const headBefore = gitIn(first.worktree.path, 'rev-parse', 'HEAD')
  await assert.rejects(
    harness.handlers.get('tools/execute')({ ...exec, name: 'send_message', arguments: { agent: 'w2-dirty-1' } },
      async () => { delivered += 1; return { isError: false, value: { messageId: 'never' } } }),
    /未提交改动|worktree-dirty/,
  )
  assert.equal(delivered, 0, 'the host is never asked to deliver')
  assert.equal(fs.readFileSync(dirtyFile, 'utf8'), 'uncommitted local work\n', 'dirty work is preserved untouched')
  assert.equal(gitIn(first.worktree.path, 'rev-parse', 'HEAD'), headBefore, 'HEAD was not moved')
  assert.equal(starts.length, 1, 'no new activation was created')
  assert.deepEqual(await snapshot(), before, 'no lease, action or timeline state changed')
  assert.equal(git('status', '--porcelain'), '', 'the mainline stays clean too')
})

/** Root + controllable host agents for live write-scope expansion integration tests. */
async function runningScopeHarness(t, { workspace = temporaryTree(t, 'dsh-live-scope-'), readOnlyEnabled = false } = {}) {
  const parentId = 'live-scope-root'
  const parent = fakeAgent({ id: parentId, header: { cwd: '/stale/header/not-the-live-root' } })
  parent.agent.followup = () => {}
  const liveAgents = new Map([[parentId, parent.agent]])
  const children = new Map()
  const ids = []
  const specs = []
  let prompts = 0
  const h = remoteHarness({
    agents: { get: (id) => liveAgents.get(id), list: () => [...liveAgents.values()] },
    subagents: {
      resolveMaxDepth: () => 1,
      capacityOf: () => ({ running: 0, limit: 16 }),
      async startActivation(spec) {
        const childId = `live-scope-child-${specs.length + 1}`
        const child = fakeAgent({ id: childId, depth: 1, header: { parentSession: parentId, rootSessionId: parentId } }).agent
        child.status = 'idle'
        child.session.id = childId
        liveAgents.set(childId, child)
        children.set(childId, child)
        ids.push(childId)
        specs.push(spec)
        return { childId, runId: `run-${childId}` }
      },
      async prompt() { prompts += 1; return { messageId: `live-scope-message-${prompts}` } },
      async selectModel() { return { ok: true } },
    },
  })
  // The live host directory service is authoritative; the fake parent header is stale.
  h.ctx.workingDirectory = { get: (session) => session === parent.agent.session ? workspace : undefined }
  h.state.readOnlyEnabled = readOnlyEnabled
  await h.created({ agent: parent.agent, source: 'create' })
  const exec = { agent: parent.agent, signal: new AbortController().signal }
  const start = (writeScope, extra = {}) => toolNamed(h, 'delegate').execute({
    description: 'live scope worker', prompt: 'work', isolation: 'shared', writeScope, ...extra,
  }, exec)
  return {
    h, parent, parentId, workspace, liveAgents, children, ids, specs, exec, start,
    prompts: () => prompts,
    delegate: toolNamed(h, 'delegate'), status: toolNamed(h, 'delegate_status'),
    query: async () => (await toolNamed(h, 'delegate_status').execute({ action: 'query' }, exec)).details.items,
    governance: () => h.remote.getSessionGovernance(parentId),
  }
}

test('运行中可写子代理 delegate_status edit 实时增量并集扩展写域；租约冲突拒绝、无关路径放行、independent 同样允许', async (t) => {
  const r = await runningScopeHarness(t)
  const started = await r.start(['src/a.js'])
  const childId = started.subagentId
  const leaseId = started.writeScope.leaseId
  assert.equal(typeof leaseId, 'string')

  const saved = await r.status.execute({ action: 'edit', childId, writeScope: ['extra.js'] }, r.exec)
  assert.deepEqual(saved.details, {
    action: 'edit', childId, parentId: r.parentId, appliedLive: true, readOnly: false,
    writeScope: ['src/a.js', 'extra.js'], addedWriteScope: ['extra.js'], leaseId,
  })
  assert.equal(saved.content[0].text,
    `已为运行中子代理 ${childId} 实时扩展写作用域（当前生效：src/a.js、extra.js）。请紧接着用 send_message 向该子代理补充新任务要求。`)

  // Timeline and the delegate_status query expose the union immediately.
  const liveRow = async () => (await r.query()).find((item) => item.childId === childId)
  let row = await liveRow()
  assert.deepEqual(row.writeScope, ['src/a.js', 'extra.js'])
  assert.equal(row.pendingNextTurn, null, 'a live expansion is effective now, not a queued next-turn edit')
  assert.equal(row.dispatchState, 'running')
  assert.equal(row.leaseState, 'held')
  let governance = await r.governance()
  let govRow = governance.children.find((item) => item.childId === childId)
  assert.deepEqual(govRow.writeScope, ['src/a.js', 'extra.js'])
  assert.equal(govRow.leaseState, 'held')
  assert.equal(govRow.dispatchState, 'running')
  assert.equal(governance.counts.activeLeases, 1)

  // Repeating only an old path never narrows the effective scope and reuses the lease id.
  const kept = await r.status.execute({ action: 'edit', childId, writeScope: ['src/a.js'] }, r.exec)
  assert.deepEqual(kept.details.writeScope, ['src/a.js', 'extra.js'])
  assert.deepEqual(kept.details.addedWriteScope, [])
  assert.equal(kept.details.leaseId, leaseId)
  const expandedAgain = await r.status.execute({ action: 'edit', childId, writeScope: ['third.js'] }, r.exec)
  assert.deepEqual(expandedAgain.details.writeScope, ['src/a.js', 'extra.js', 'third.js'])
  assert.deepEqual(expandedAgain.details.addedWriteScope, ['third.js'])
  assert.equal(expandedAgain.details.leaseId, leaseId)
  row = await liveRow()
  assert.deepEqual(row.writeScope, ['src/a.js', 'extra.js', 'third.js'])
  governance = await r.governance()
  govRow = governance.children.find((item) => item.childId === childId)
  assert.deepEqual(govRow.writeScope, ['src/a.js', 'extra.js', 'third.js'])

  // The expanded path is now held by the original writer: another dispatch conflicts.
  const beforeRefusal = r.specs.length
  await assert.rejects(
    () => r.start(['extra.js']),
    (error) => error?.code === 'write-scope-conflict' && error.details?.[0]?.owner === childId && /extra\.js/.test(error.message),
  )
  assert.equal(r.specs.length, beforeRefusal, 'the conflicting dispatch never reached startActivation')
  // A disjoint path remains dispatchable, proving the refusal is scoped to the union.
  const other = await r.start(['unrelated.js'])
  assert.equal(other.subagentId, r.ids[1])

  // Running expansion is allowed under independent mode; only idle next-turn editing is blocked there.
  r.h.state.childReusePolicy = 'independent'
  const independent = await r.status.execute({ action: 'edit', childId: other.subagentId, writeScope: ['unrelated-extra.js'] }, r.exec)
  assert.equal(independent.details.appliedLive, true)
  assert.deepEqual(independent.details.writeScope, ['unrelated.js', 'unrelated-extra.js'])
  assert.deepEqual(independent.details.addedWriteScope, ['unrelated-extra.js'])
  assert.equal(independent.details.leaseId, other.writeScope.leaseId)
  const independentRow = (await r.query()).find((item) => item.childId === other.subagentId)
  assert.deepEqual(independentRow.writeScope, ['unrelated.js', 'unrelated-extra.js'])
})

test('运行中扩域与另一运行中子代理写域冲突时原子拒绝，原租约与写域零污染', async (t) => {
  const r = await runningScopeHarness(t)
  const first = await r.start(['first.js'])
  const second = await r.start(['second.js'])
  const firstId = first.subagentId, secondId = second.subagentId
  const firstLeaseId = first.writeScope.leaseId, secondLeaseId = second.writeScope.leaseId
  const beforeQuery = await r.query()
  const beforeFirst = beforeQuery.find((item) => item.childId === firstId)
  const beforeSecond = beforeQuery.find((item) => item.childId === secondId)
  await assert.rejects(
    () => r.status.execute({ action: 'edit', childId: firstId, writeScope: ['first-extra.js', 'second.js'] }, r.exec),
    (error) => error?.code === 'write-scope-conflict' &&
      error.details?.some((row) => row.owner === secondId && /second\.js/.test(row.path)),
  )
  const rowOf = (items, id) => items.find((item) => item.childId === id)
  const afterRefusal = await r.query()
  for (const [id, before] of [[firstId, beforeFirst], [secondId, beforeSecond]]) {
    const after = rowOf(afterRefusal, id)
    assert.deepEqual(after.writeScope, before.writeScope)
    assert.equal(after.leaseId, before.leaseId)
    assert.equal(after.updatedAt, before.updatedAt, 'the refused edit left the timeline untouched')
    assert.equal(after.pendingNextTurn, null, 'conflicting live edits never queue a next-turn config')
  }
  assert.deepEqual(rowOf(afterRefusal, firstId).writeScope, ['first.js'])
  assert.deepEqual(rowOf(afterRefusal, secondId).writeScope, ['second.js'])
  let governance = await r.governance()
  assert.equal(governance.counts.activeLeases, 2)
  assert.deepEqual(rowOf(governance.children, firstId).writeScope, ['first.js'])
  assert.deepEqual(rowOf(governance.children, secondId).writeScope, ['second.js'])

  // Neither the refused new path nor the other writer's lease leaked into first's lease.
  const fresh = await r.start(['first-extra.js'])
  assert.equal(fresh.subagentId, r.ids[2])
  await assert.rejects(
    () => r.start(['first.js']),
    (error) => error?.code === 'write-scope-conflict' && error.details?.[0]?.owner === firstId,
  )
  // Both original leases keep their ids and can still be extended after the refusal.
  const firstExpanded = await r.status.execute({ action: 'edit', childId: firstId, writeScope: ['first-more.js'] }, r.exec)
  assert.equal(firstExpanded.details.leaseId, firstLeaseId)
  assert.deepEqual(firstExpanded.details.writeScope, ['first.js', 'first-more.js'])
  assert.deepEqual(firstExpanded.details.addedWriteScope, ['first-more.js'])
  const secondExpanded = await r.status.execute({ action: 'edit', childId: secondId, writeScope: ['second-extra.js'] }, r.exec)
  assert.equal(secondExpanded.details.leaseId, secondLeaseId)
  assert.deepEqual(secondExpanded.details.writeScope, ['second.js', 'second-extra.js'])
  governance = await r.governance()
  assert.equal(governance.counts.activeLeases, 3)
  assert.deepEqual(rowOf(governance.children, firstId).writeScope, ['first.js', 'first-more.js'])
  assert.deepEqual(rowOf(governance.children, secondId).writeScope, ['second.js', 'second-extra.js'])
})

test('运行中扩域跨目录维持单租约与冲突检测', async (t) => {
  const externalUser = temporaryTree(t, 'dsh-live-scope-user-')
  const externalConfigured = temporaryTree(t, 'dsh-live-scope-config-')
  const r = await runningScopeHarness(t)
  const started = await r.start(['safe.js'])
  const childId = started.subagentId
  const leaseId = started.writeScope.leaseId
  const userPath = path.join(externalUser, 'user-granted.js')
  const userGranted = await r.status.execute({ action: 'edit', childId, writeScope: [userPath] }, r.exec)
  assert.equal(userGranted.details.appliedLive, true)
  assert.deepEqual(userGranted.details.writeScope, ['safe.js', userPath])
  assert.deepEqual(userGranted.details.addedWriteScope, [userPath])
  assert.equal(userGranted.details.leaseId, leaseId)

  const configPath = path.join(externalConfigured, 'configured.js')
  const configured = await r.status.execute({ action: 'edit', childId, writeScope: [configPath] }, r.exec)
  assert.equal(configured.details.appliedLive, true)
  assert.deepEqual(configured.details.writeScope, ['safe.js', userPath, configPath])
  assert.deepEqual(configured.details.addedWriteScope, [configPath])
  assert.equal(configured.details.leaseId, leaseId)
  const governance = await r.governance()
  const row = governance.children.find((item) => item.childId === childId)
  assert.deepEqual(row.writeScope, ['safe.js', userPath, configPath])
  assert.equal(row.leaseState, 'held')
  assert.equal(governance.counts.activeLeases, 1)
  // The authorized external path is genuinely in the expanded lease table now.
  await assert.rejects(
    () => r.start([userPath]),
    (error) => error?.code === 'write-scope-conflict' && error.details?.[0]?.owner === childId,
  )
})

test('运行中扩域拒绝 readOnly 切换与只读子代理，零租约或写域副作用', async (t) => {
  const r = await runningScopeHarness(t)
  const writable = await r.start(['writable.js'])
  const writableId = writable.subagentId
  const leaseId = writable.writeScope.leaseId
  for (const changes of [
    { readOnly: true },
    { readOnly: false, writeScope: ['readonly-extra.js'] },
  ]) {
    await assert.rejects(
      () => r.status.execute({ action: 'edit', childId: writableId, ...changes }, r.exec),
      { message: '运行中的子代理不支持切换 readOnly，请待其结束后编辑或新建子代理。' },
    )
  }
  let row = (await r.query()).find((item) => item.childId === writableId)
  assert.deepEqual(row.writeScope, ['writable.js'])
  assert.equal(row.pendingNextTurn, null)
  let governance = await r.governance()
  assert.equal(governance.counts.activeLeases, 1)
  assert.deepEqual(governance.children.find((item) => item.childId === writableId).writeScope, ['writable.js'])
  // The rejected edit neither queued scoped paths nor mutated the lease: disjoint dispatch works, old lease id survives.
  const disjoint = await r.start(['readonly-extra.js'])
  assert.equal(disjoint.subagentId, r.ids[1])
  const expanded = await r.status.execute({ action: 'edit', childId: writableId, writeScope: ['writable-more.js'] }, r.exec)
  assert.equal(expanded.details.leaseId, leaseId)
  assert.deepEqual(expanded.details.writeScope, ['writable.js', 'writable-more.js'])

  // A genuinely read-only running child has no lease and cannot be given a write scope.
  r.h.state.readOnlyEnabled = true
  const reader = await r.delegate.execute({ description: 'reader', prompt: 'read only', isolation: 'shared', readOnly: true }, r.exec)
  assert.equal(reader.readOnly, true)
  const readerId = reader.subagentId
  await assert.rejects(
    () => r.status.execute({ action: 'edit', childId: readerId, writeScope: ['reader-extra.js'] }, r.exec),
    { message: '运行中的只读子代理不支持动态扩展 writeScope，请待其结束后编辑或新建子代理。' },
  )
  row = (await r.query()).find((item) => item.childId === readerId)
  assert.equal(row.readOnly, true)
  assert.deepEqual(row.writeScope, [])
  assert.equal(row.pendingNextTurn, null)
  governance = await r.governance()
  const readerRow = governance.children.find((item) => item.childId === readerId)
  assert.equal(readerRow.readOnly, true)
  assert.equal(readerRow.leaseState, 'none')
  assert.deepEqual(readerRow.writeScope, [])
  assert.equal(governance.counts.activeLeases, 2)
})

test('唤醒在途（wakeups）时运行中扩域请求被原门禁拒绝，不改写域且清理后仍可用', async (t) => {
  const r = await runningScopeHarness(t)
  const started = await r.start(['wake.js'])
  const childId = started.subagentId
  assert.equal(await r.h.handlers.get('subagent/end')({ id: childId, stopReason: 'completed' }), 'settled')
  let enteredResolve
  const entered = new Promise((resolve) => { enteredResolve = resolve })
  let releaseWake
  const delivery = new Promise((resolve) => { releaseWake = resolve })
  const pending = r.h.handlers.get('tools/execute')(
    { ...r.exec, name: 'send_message', arguments: { agent: childId } },
    () => { enteredResolve(); return delivery },
  )
  await entered
  await assert.rejects(
    () => r.status.execute({ action: 'edit', childId, writeScope: ['wake-extra.js'] }, r.exec),
    { message: '子代理尚未结算或正在唤醒，请稍后重试。' },
  )
  let row = (await r.query()).find((item) => item.childId === childId)
  assert.deepEqual(row.writeScope, ['wake.js'])
  assert.equal(row.pendingNextTurn, null)
  let governance = await r.governance()
  assert.deepEqual(governance.children.find((item) => item.childId === childId).writeScope, ['wake.js'])
  // Release the delivery as a refusal so performWake rolls the reservation back.
  releaseWake({ isError: true, value: { messageId: 'refused-wake' }, content: [{ type: 'text', text: 'refused' }] })
  await pending
  row = (await r.query()).find((item) => item.childId === childId)
  assert.deepEqual(row.writeScope, ['wake.js'])
  assert.equal(row.pendingNextTurn, null)
  // Once the reservation is gone the same child is editable again only through idle next-turn semantics.
  const idle = await r.status.execute({ action: 'edit', childId, writeScope: ['after-wake.js'] }, r.exec)
  assert.equal(idle.details.pendingNextTurn.readOnly, false)
  assert.deepEqual(idle.details.pendingNextTurn.writeScope, ['after-wake.js'])
  assert.equal(idle.details.appliedLive, undefined)
})

test('闲置子代理 delegate_status edit 保持原样：保存 pendingNextTurn、完整替换并支持切只读', async (t) => {
  const r = await runningScopeHarness(t)
  const started = await r.start(['old.js'])
  const childId = started.subagentId
  assert.equal(await r.h.handlers.get('subagent/end')({ id: childId, stopReason: 'completed' }), 'settled')
  const saved = await r.status.execute({ action: 'edit', childId, writeScope: ['replacement.js'] }, r.exec)
  assert.deepEqual(saved.details, {
    action: 'edit', childId, parentId: r.parentId,
    pendingNextTurn: { readOnly: false, writeScope: ['replacement.js'] },
  })
  assert.equal(saved.content[0].text, `已保存 ${childId} 的下一轮配置。请用 send_message 唤醒同一子代理。`)
  let row = (await r.query()).find((item) => item.childId === childId)
  assert.deepEqual(row.writeScope, ['old.js'], 'idle editing does not live-expand the effective scope')
  assert.deepEqual(row.pendingNextTurn, { readOnly: false, writeScope: ['replacement.js'] }, 'idle editing replaces, never unions with old.js')
  r.h.state.readOnlyEnabled = true
  const readOnly = await r.status.execute({ action: 'edit', childId, readOnly: true }, r.exec)
  assert.deepEqual(readOnly.details, {
    action: 'edit', childId, parentId: r.parentId,
    pendingNextTurn: { readOnly: true, writeScope: [] },
  })
  assert.equal(readOnly.content[0].text, `已保存 ${childId} 的下一轮配置。请用 send_message 唤醒同一子代理。`)
  row = (await r.query()).find((item) => item.childId === childId)
  assert.deepEqual(row.writeScope, ['old.js'])
  assert.deepEqual(row.pendingNextTurn, { readOnly: true, writeScope: [] })
})

async function storageRunningScopeHarness(t, { workspace, parentId, childId, seed = {} }) {
  const subagents = {
    resolveMaxDepth: () => 1,
    capacityOf: () => ({ running: 0, limit: 5 }),
    async startActivation() { return { childId, runId: `run-${childId}` } },
    async prompt() { return { messageId: 'persisted-live-scope-message' } },
    async selectModel() { return { ok: true } },
  }
  const { harness: h, services, facility } = storageHarness(t, seed, { subagents })
  const opened = []
  const originalOpen = facility.open.bind(facility)
  facility.open = async (spec) => {
    const domain = await originalOpen(spec)
    if (spec?.tables?.delegates && spec?.tables?.leases) opened.push(domain)
    return domain
  }
  services.set('workingDirectory', { get: () => workspace })
  await coldRestartDelay()
  const parent = fakeAgent({ id: parentId, header: { cwd: workspace } }).agent
  await h.created({ agent: parent, source: 'create' })
  const exec = { agent: parent, signal: new AbortController().signal }
  return { h, services, facility, opened, parent, exec }
}

test('运行中扩域同步持久化委派与租约行，并以更新后的并集冷恢复后继续扩展', async (t) => {
  const workspace = temporaryTree(t, 'dsh-live-scope-persist-')
  const parentId = 'live-persist-root', childId = 'live-persist-child'
  const first = await storageRunningScopeHarness(t, { workspace, parentId, childId })
  assert.equal(first.opened.length, 1, 'captured the orchestrator storage domain')
  const firstDomain = first.opened[0]
  const rowsOf = (domain, table) => [...domain.table(table).entries()].map(([, value]) => structuredClone(value))
  const delegate = toolNamed(first.h, 'delegate')
  const status = toolNamed(first.h, 'delegate_status')
  const started = await delegate.execute({
    description: 'persisted live worker', prompt: 'work', isolation: 'shared', writeScope: ['src/base.js'],
  }, first.exec)
  assert.equal(started.subagentId, childId)
  const leaseId = started.writeScope.leaseId
  let durable = rowsOf(firstDomain, 'delegates').find((row) => row.childId === childId)
  assert.ok(durable)
  assert.deepEqual(durable.writeScope, ['src/base.js'])
  assert.equal(durable.dispatchState, 'running')
  assert.equal(durable.pendingNextTurn, null)
  let durableLease = rowsOf(firstDomain, 'leases').find((row) => row.leaseId === leaseId)
  assert.ok(durableLease, 'the held lease is persisted with the live delegate')
  assert.equal(durableLease.ownerId, childId)

  const saved = await status.execute({ action: 'edit', childId, writeScope: ['extra.js'] }, first.exec)
  assert.equal(saved.details.appliedLive, true)
  assert.deepEqual(saved.details.writeScope, ['src/base.js', 'extra.js'])
  assert.equal(saved.details.leaseId, leaseId)
  // Durable delegate row and lease row both carry the live union, not only memory.
  durable = rowsOf(firstDomain, 'delegates').find((row) => row.childId === childId)
  assert.deepEqual(durable.writeScope, ['src/base.js', 'extra.js'])
  assert.equal(durable.leaseId, leaseId)
  assert.equal(durable.pendingNextTurn, null)
  assert.equal(durable.dispatchState, 'running')
  assert.equal(durable.leaseState, 'held')
  durableLease = rowsOf(firstDomain, 'leases').find((row) => row.leaseId === leaseId)
  assert.equal(durableLease.ownerId, childId)
  assert.deepEqual(durableLease.entries.map((entry) => path.basename(entry.path)).sort(), ['base.js', 'extra.js'])
  const remote1 = first.services.get('orchestratorSession')
  let governance = await remote1.getSessionGovernance(parentId)
  assert.deepEqual(governance.children.find((row) => row.childId === childId).writeScope, ['src/base.js', 'extra.js'])
  assert.equal(governance.counts.activeLeases, 1)

  // Cold recovery from only the durable rows reattaches the running delegate and its lease.
  const seeds = { delegates: rowsOf(firstDomain, 'delegates'), leases: rowsOf(firstDomain, 'leases') }
  const second = await storageRunningScopeHarness(t, { workspace, parentId, childId, seed: seeds })
  assert.equal(second.opened.length, 1, 'the restarted plugin reopened its durable domain')
  const secondDomain = second.opened[0]
  const remote2 = second.services.get('orchestratorSession')
  const status2 = toolNamed(second.h, 'delegate_status')
  governance = await remote2.getSessionGovernance(parentId)
  let restored = governance.children.find((row) => row.childId === childId)
  assert.equal(restored.dispatchState, 'running')
  assert.equal(restored.leaseState, 'held')
  assert.deepEqual(restored.writeScope, ['src/base.js', 'extra.js'])
  let restoredRows = rowsOf(secondDomain, 'delegates').filter((row) => row.childId === childId)
  assert.deepEqual(restoredRows[0].writeScope, ['src/base.js', 'extra.js'])

  const afterRestart = await status2.execute({ action: 'edit', childId, writeScope: ['post-restart.js'] }, second.exec)
  assert.equal(afterRestart.details.appliedLive, true)
  assert.equal(afterRestart.details.leaseId, leaseId, 'cold recovery kept the same live lease id')
  assert.deepEqual(afterRestart.details.writeScope, ['src/base.js', 'extra.js', 'post-restart.js'])
  assert.deepEqual(afterRestart.details.addedWriteScope, ['post-restart.js'])
  const queried = await status2.execute({ childId }, second.exec)
  const liveRow = queried.details.items.find((row) => row.childId === childId)
  assert.deepEqual(liveRow.writeScope, ['src/base.js', 'extra.js', 'post-restart.js'])
  assert.equal(liveRow.pendingNextTurn, null)
  governance = await remote2.getSessionGovernance(parentId)
  assert.deepEqual(governance.children.find((row) => row.childId === childId).writeScope, ['src/base.js', 'extra.js', 'post-restart.js'])
  restoredRows = rowsOf(secondDomain, 'delegates').filter((row) => row.childId === childId)
  assert.deepEqual(restoredRows[0].writeScope, ['src/base.js', 'extra.js', 'post-restart.js'])
  const restoredLease = rowsOf(secondDomain, 'leases').find((row) => row.leaseId === leaseId)
  assert.deepEqual(restoredLease.entries.map((entry) => path.basename(entry.path)).sort(), ['base.js', 'extra.js', 'post-restart.js'])
})

test('运行中同时传 writeScope 与模型切换在副作用前拒绝，原写域与租约不变', async (t) => {
  const r = await runningScopeHarness(t)
  const started = await r.start(['combo.js'])
  const childId = started.subagentId
  const leaseId = started.writeScope.leaseId
  const before = (await r.query()).find((item) => item.childId === childId)
  await assert.rejects(
    () => r.status.execute({ action: 'edit', childId, writeScope: ['combo-extra.js'], provider: 'p', model: 'm' }, r.exec),
    { message: '运行中的子代理仅支持实时增量扩展 writeScope，不支持同时切换模型，请待其结束后编辑或新建子代理。' },
  )
  const row = (await r.query()).find((item) => item.childId === childId)
  assert.deepEqual(row.writeScope, ['combo.js'])
  assert.equal(row.leaseId, leaseId)
  assert.equal(row.updatedAt, before.updatedAt)
  assert.equal(row.pendingNextTurn, null)
  // The refused combined request did not queue or lease combo-extra.js, and the original lease is intact.
  const disjoint = await r.start(['combo-extra.js'])
  assert.equal(disjoint.subagentId, r.ids[1])
  const expanded = await r.status.execute({ action: 'edit', childId, writeScope: ['combo-more.js'] }, r.exec)
  assert.equal(expanded.details.leaseId, leaseId)
  assert.deepEqual(expanded.details.writeScope, ['combo.js', 'combo-more.js'])
})

// ---- M13-60 A2 path authorization revalidation on reuse, delivery and expansion ----

test('闲置 edit 保存下一轮写域，唤醒时重新取租约', async (t) => {
  const r = await runningScopeHarness(t)
  const external = temporaryTree(t, 'dsh-idle-auth-')
  const file = path.join(external, 'granted.txt')
  const send = async (next) => r.h.handlers.get('tools/execute')(
    { ...r.exec, name: 'send_message', arguments: { agent: childId, message: '继续' } }, next)
  const started = await r.start(['old.js'])
  const childId = started.subagentId
  assert.equal(await r.h.handlers.get('subagent/end')({ id: childId, stopReason: 'completed' }), 'settled')

  const saved = await r.status.execute({ action: 'edit', childId, writeScope: [file] }, r.exec)
  assert.deepEqual(saved.details.pendingNextTurn, { readOnly: false, writeScope: [file] })
  let row = (await r.query()).find((item) => item.childId === childId)
  assert.deepEqual(row.writeScope, ['old.js'], 'idle edit still only queues the next turn')
  assert.deepEqual(row.pendingNextTurn, { readOnly: false, writeScope: [file] })
  let nextCalls = 0
  const hostReply = async () => { nextCalls += 1; return { isError: false, value: { messageId: 'idle-wake-' + nextCalls } } }
  const delivered = await send(hostReply)
  assert.equal(delivered.value.messageId, 'idle-wake-1')
  assert.equal(nextCalls, 1)
  row = (await r.query()).find((item) => item.childId === childId)
  assert.deepEqual(row.writeScope, [file], 'the next-turn scope became effective after revalidation')
  assert.equal(row.pendingNextTurn, null)
  assert.equal(row.dispatchState, 'running')
  assert.equal(row.leaseState, 'held')
  const governance = await r.governance()
  assert.equal(governance.counts.activeLeases, 1)
  assert.deepEqual(governance.children.find((item) => item.childId === childId).writeScope, [file])
})

test('运行中投递由宿主决定，已有错误原样透传', async (t) => {
  const r = await runningScopeHarness(t)
  const external = temporaryTree(t, 'dsh-running-auth-')
  const file = path.join(external, 'granted.txt')
  const send = (childId, next) => r.h.handlers.get('tools/execute')(
    { ...r.exec, name: 'send_message', arguments: { agent: childId, message: '继续' } }, next)

  const started = await r.start(['granted.txt'], { cwd: external })
  const childId = started.subagentId
  r.children.get(childId).status = 'running'
  assert.equal(path.resolve(r.specs[0].cwd), path.resolve(external))
  assert.equal(path.resolve(started.writeScope.scope[0]), path.resolve(file))
  let nextCalls = 0
  const accepted = await send(childId, async () => { nextCalls += 1; return { isError: false, value: { messageId: 'running-1' } } })
  assert.equal(accepted.value.messageId, 'running-1')
  assert.equal(nextCalls, 1)

  const hostError = Object.assign(new Error('host said cwd-outside-workspace'), { code: 'HOST_EXISTING_CODE', name: 'HostCwdError' })
  await assert.rejects(() => send(childId, async () => { nextCalls += 1; throw hostError }),
    (error) => error === hostError)
  assert.equal(nextCalls, 2)
})

test('外部单文件代理可在闲置时切换只读，下一轮清空写域', async (t) => {
  const r = await runningScopeHarness(t)
  const cwd = temporaryTree(t, 'dsh-idle-ro-')
  const { subagentId: childId } = await r.start(['granted.txt'], { cwd })
  await r.h.handlers.get('subagent/end')({ id: childId, stopReason: 'completed' })
  r.h.state.readOnlyEnabled = true
  const saved = await r.status.execute({ action: 'edit', childId, readOnly: true, writeScope: [] }, r.exec)
  assert.deepEqual(saved.details.pendingNextTurn, { readOnly: true, writeScope: [] })
  assert.equal((await r.governance()).counts.activeLeases, 0)
})

test('M13-60 合法工作树路径不被误报外部：根目录移动后仍按内部工作树复验 edit 与唤醒', async (t) => {
  const { cwd } = gitFixture(t)
  const r = await runningScopeHarness(t, { workspace: cwd })
  const started = await r.start(['result.js'], { isolation: 'worktree' })
  const childId = started.subagentId
  assert.ok(started.worktree && started.worktree.path, 'a real plugin-managed worktree was created')
  assert.equal(path.resolve(started.writeScope.scope[0]).startsWith(path.resolve(started.worktree.path)), true)
  assert.equal(await r.h.handlers.get('subagent/end')({ id: childId, stopReason: 'completed' }), 'settled')

  // The root's live working directory moves elsewhere. The recorded worktree stays a
  // legitimate plugin-managed internal checkout; it must not be treated as an unapproved
  // external path and must not need a new user grant.
  const movedRoot = temporaryTree(t, 'dsh-moved-root-')
  r.h.ctx.workingDirectory = { get: () => movedRoot }
  const saved = await r.status.execute({ action: 'edit', childId, writeScope: ['next.js'] }, r.exec)
  assert.deepEqual(saved.details.pendingNextTurn, { readOnly: false, writeScope: ['next.js'] })
  let row = (await r.query()).find((item) => item.childId === childId)
  assert.deepEqual(row.pendingNextTurn, { readOnly: false, writeScope: ['next.js'] })

  let delivered = 0
  const woken = await r.h.handlers.get('tools/execute')(
    { ...r.exec, name: 'send_message', arguments: { agent: childId, message: '继续' } },
    async () => { delivered += 1; return { isError: false, value: { messageId: 'worktree-auth-wake' } } },
  )
  assert.equal(woken.value.messageId, 'worktree-auth-wake')
  assert.equal(delivered, 1, 'the legitimate worktree scope woke without an external grant')
  row = (await r.query()).find((item) => item.childId === childId)
  assert.deepEqual(row.writeScope, ['next.js'])
  assert.equal(row.pendingNextTurn, null)
  assert.equal(row.leaseState, 'held')
  assert.equal(r.prompts(), 0, 'no fallback retry prompt was needed')
})

/**
 * A storageDomain double for host-assembly tests. Every named domain keeps its own tables,
 * open/close calls are recorded, and live handles are tracked so unload can be checked for leaks.
 */
function batchHostStorage() {
  const domains = new Map()
  const opened = []
  const closed = []
  const active = new Map()
  const live = (name) => active.get(name)?.size ?? 0
  return {
    opened, closed, active, live,
    async open(spec) {
      const name = spec.name
      opened.push(name)
      if (!domains.has(name)) {
        const tables = new Map()
        for (const table of Object.keys(spec.tables)) tables.set(table, new Map())
        domains.set(name, { tables, global: structuredClone(spec.global?.initial) })
      }
      const data = domains.get(name)
      let isClosed = false
      const checkOpen = () => assert.equal(isClosed, false, `存储域 ${name} 已关闭，不能继续读写`)
      const handle = {
        table(tableName) {
          checkOpen()
          const rows = data.tables.get(tableName)
          assert.ok(rows, `storage table ${tableName} must be declared in spec`)
          return {
            get(key) { checkOpen(); return rows.get(key) },
            entries() { checkOpen(); return [...rows.entries()] },
            async put(key, value) { checkOpen(); rows.set(key, structuredClone(value)) },
            async delete(key) { checkOpen(); return rows.delete(key) },
            async deleteMany(keys) {
              checkOpen()
              let removed = 0
              for (const key of keys) if (rows.delete(key)) removed += 1
              return removed
            },
          }
        },
        global: {
          get() { checkOpen(); return structuredClone(data.global) },
          async set(value) { checkOpen(); data.global = structuredClone(value) },
        },
        async close() {
          if (isClosed) return
          isClosed = true
          closed.push(name)
          const handles = active.get(name)
          handles?.delete(handle)
          if (handles?.size === 0) active.delete(name)
        },
      }
      if (!active.has(name)) active.set(name, new Set())
      active.get(name).add(handle)
      return handle
    },
  }
}

test('v2.0.2 host wiring: registered delegate_status uses batchResults and batchJobs in memory when no storage exists', async (t) => {
  const h = fakeCtx({ allowed: ['delegate', 'orchestrate', 'delegate_status'] })
  mod.apply(h.ctx, h.config)
  t.after(async () => { for (const effect of [...h.effects].toReversed()) await effect.dispose?.() })
  const root = fakeAgent({ id: 'memory-root-agent', header: { cwd: process.cwd() } }).agent
  root.session.id = 'memory-root-session'
  const exec = { agent: root, signal: new AbortController().signal }
  const status = toolNamed(h, 'delegate_status')
  const missing = await status.execute({ action: 'result', batchId: 'batch-absent' }, exec).then(() => null, (error) => error)
  assert.ok(missing, 'an unknown batch must reject')
  assert.equal(missing.code, 'BATCH_NOT_FOUND')
  assert.match(missing.message, /未找到当前根会话/)
  const cancelled = await status.execute({ action: 'cancel', batchId: 'batch-absent' }, exec)
  assert.equal(cancelled.details.action, 'cancel')
  assert.equal(cancelled.details.outcome, 'not-found')
  assert.equal(cancelled.details.owner, 'memory-root-session')
  assert.equal(cancelled.details.batchId, 'batch-absent')
})

test('v2.0.2 host wiring: registered delegate_status opens its private batch domain lazily, fences roots, reports absent cancel and closes on unload', async (t) => {
  const { createBatchResults, BATCH_RESULTS_DOMAIN } = await import('../lib/batch-results.js')
  const facility = batchHostStorage()
  const stateDomain = 'dsh_orchestrator_state'
  const writer = createBatchResults({ facility })
  await writer.open()
  await writer.begin({ owner: 'root-session-a', batchId: 'batch-root-a', itemCount: 1, stageCount: 1 })
  await writer.finish({
    owner: 'root-session-a', batchId: 'batch-root-a', status: 'completed',
    result: { results: [{ index: 0, output: 'root-a-only-payload', stopReason: 'completed' }], errors: [] },
  })
  await writer.close()
  assert.equal(facility.live(BATCH_RESULTS_DOMAIN), 0)
  const batchOpensBeforeApply = facility.opened.filter((name) => name === BATCH_RESULTS_DOMAIN).length

  const h = fakeCtx({ allowed: ['delegate', 'orchestrate', 'delegate_status'] })
  h.ctx.get = (name) => name === 'storageDomain' ? facility : undefined
  mod.apply(h.ctx, h.config)
  let disposal
  const dispose = () => disposal ??= (async () => {
    for (const effect of [...h.effects].toReversed()) await effect.dispose?.()
  })()
  t.after(() => dispose())

  const rootA = fakeAgent({ id: 'root-agent-a', header: { cwd: process.cwd() } }).agent
  rootA.session.id = 'root-session-a'
  const rootB = fakeAgent({ id: 'root-agent-b', header: { cwd: process.cwd() } }).agent
  rootB.session.id = 'root-session-b'
  const execOf = (agent) => ({ agent, signal: new AbortController().signal })
  const status = toolNamed(h, 'delegate_status')

  // The registered tool waits for startup recovery; a query opens only the state domain.
  await status.execute({ action: 'query', limit: 5 }, execOf(rootA))
  assert.equal(facility.live(stateDomain), 1)
  assert.equal(facility.live(BATCH_RESULTS_DOMAIN), 0, 'constructing the plugin and querying must not open the batch domain')
  assert.equal(facility.opened.filter((name) => name === BATCH_RESULTS_DOMAIN).length, batchOpensBeforeApply)

  const own = await status.execute({ action: 'result', batchId: 'batch-root-a' }, execOf(rootA))
  assert.equal(own.details.action, 'result')
  assert.equal(own.details.owner, 'root-session-a', 'ownership follows the real root session.id')
  assert.equal(own.details.batchId, 'batch-root-a')
  assert.equal(own.details.storage, 'persistent')
  assert.equal(own.details.persistent, true)
  assert.equal(own.details.domainName, BATCH_RESULTS_DOMAIN)
  assert.equal(JSON.parse(own.details.text).results[0].output, 'root-a-only-payload')
  assert.equal(facility.live(BATCH_RESULTS_DOMAIN), 1, 'the result call lazily opens the private batch domain')
  assert.equal(facility.opened.filter((name) => name === BATCH_RESULTS_DOMAIN).length, batchOpensBeforeApply + 1)
  assert.notEqual(BATCH_RESULTS_DOMAIN, stateDomain)

  const sameMissing = await status.execute({ action: 'result', batchId: 'batch-not-saved' }, execOf(rootA)).then(() => null, (error) => error)
  assert.ok(sameMissing, 'an unknown batch of the same root must be reported missing')
  assert.equal(sameMissing.code, 'BATCH_NOT_FOUND')
  assert.match(sameMissing.message, /未找到当前根会话/)

  for (const args of [
    { action: 'result', batchId: 'batch-root-a' },
    { action: 'result', batchId: 'batch-root-a', owner: 'root-session-a' },
  ]) {
    const crossed = await status.execute(args, execOf(rootB)).then(() => null, (error) => error)
    assert.ok(crossed, 'another root must not read root A batch results')
    assert.equal(crossed.code, 'BATCH_NOT_FOUND')
    assert.doesNotMatch(crossed.message, /root-a-only-payload/)
  }

  const cancelled = await status.execute({ action: 'cancel', batchId: 'batch-not-active' }, execOf(rootA))
  assert.equal(cancelled.details.action, 'cancel')
  assert.equal(cancelled.details.outcome, 'not-found')
  assert.equal(cancelled.details.owner, 'root-session-a')
  assert.equal(cancelled.details.batchId, 'batch-not-active')

  await dispose()
  assert.equal(facility.live(BATCH_RESULTS_DOMAIN), 0, 'unload must close the private batch domain')
  assert.equal(facility.live(stateDomain), 0, 'unload still closes the state domain')
  assert.equal([...facility.active.values()].reduce((count, handles) => count + handles.size, 0), 0, 'no storage handle leaks after unload')
  const afterUnload = await status.execute({ action: 'result', batchId: 'batch-root-a' }, execOf(rootA)).then(() => null, (error) => error)
  assert.ok(afterUnload, 'the registered tool must not operate after unload')
})
