import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseSessionGovernanceResult, parseToolCatalogResult } from '../lib/session-tools.js'
import { REPEAT_TOOL_REMINDER_SOURCE_KIND } from '../lib/supervise.js'
import { ROOT_RULES_SECTION, SCENARIO_ROUTING_SECTION, disabledToolMessage } from '../lib/api.js'
import { allowGuard } from '../lib/gate.js'
import { HANDOFF_RECENCY_REMINDER, HANDOFF_RECENCY_REMINDER_COLLAB } from '../lib/turn-control.js'
import { ROOT_RULES_REPLACEMENT, ROOT_RULES_RETIREMENT } from '../lib/rules.js'
import { encodeRecordKey } from '../lib/state-store.js'
import { WriteScopeError } from '../lib/write-scope-tool.js'
import { createTurnConfigFreeze } from '../lib/turn-config-freeze.js'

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
  'read',
  'read_image',
  'run_code',
  'schedule_create',
  'search_context',
  'subagent',
  'update_goal',
  'web_fetch',
  'web_search',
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
    delegateInheritContextEnabled: false, immediateConfigApply: false, workerAgentPreset: '',
    workerReasoningEffort: '',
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
    immediateConfigApply: { get: () => state.immediateConfigApply },
    allowedTools: { get: () => state.allowed },
    allowedExternalCwdRoots: { get: () => state.allowedExternalCwdRoots },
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
  const nextStep = []
  const agent = {
    id,
    options: { provider: 'p', model: 'm', ...(depth === undefined ? {} : { subagentDepth: depth }) },
    session: { header },
    inbox: {
      nextStep,
      replace(targetId, replacement) {
        const idx = nextStep.findIndex((item) => item?.id === targetId)
        if (idx === -1) return false
        nextStep[idx] = replacement
        return true
      },
      remove(targetId) {
        const idx = nextStep.findIndex((item) => item?.id === targetId)
        if (idx === -1) return false
        nextStep.splice(idx, 1)
        return true
      },
    },
    inject(message) {
      nextStep.push(message)
    },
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

// ---------------------------------------------------------------------------
// turn config freeze: unit tests and real apply end-to-end tests
// ---------------------------------------------------------------------------

test('turn config freeze unit: snapshot copying, live fallback, end/forget/clear/size', () => {
  let liveConfig = {
    enabled: true, worktreeIsolationEnabled: true, mainAgentCollaborationEnabled: true,
    childReusePolicy: 'adaptive', delegateInheritContextEnabled: true,
    scenarioRoutingEnabled: true, scenarioRoutingEntries: [{ scenario: '原场景', provider: 'p', model: 'm', enabled: true, tags: ['a'] }],
    workerFallbackRoutes: [{ provider: 'fb', model: 'fm' }],
  }
  let liveAllowed = ['delegate', 'read']
  let liveSwitch = true
  let resolveCalls = 0
  let allowedCalls = 0
  let switchCalls = 0
  const subject = { id: 'freeze-unit-agent' }
  const freeze = createTurnConfigFreeze({
    resolve: () => { resolveCalls += 1; return liveConfig },
    allowed: () => { allowedCalls += 1; return liveAllowed },
    readDispatchEnabled: () => { switchCalls += 1; return liveSwitch },
  })

  // No snapshot: every read falls through to live values and never lazily freezes.
  assert.equal(freeze.size, 0)
  assert.equal(freeze.effectiveFor(subject), liveConfig)
  assert.equal(freeze.allowedFor(subject), liveAllowed)
  assert.equal(freeze.enabledFor(subject), true)
  assert.deepEqual(freeze.admissionFor(subject), { enabled: true })
  liveConfig = { ...liveConfig, childReusePolicy: 'strict' }
  assert.equal(freeze.effectiveFor(subject).childReusePolicy, 'strict')
  liveSwitch = false
  assert.equal(freeze.enabledFor(subject), false)
  assert.equal(freeze.size, 0, 'live fallback must not create a snapshot')
  assert.ok(resolveCalls > 0 && allowedCalls > 0 && switchCalls > 0)

  // begin rejects values without a usable id.
  for (const value of [undefined, null, '', {}]) assert.equal(freeze.begin(value), false)
  assert.equal(freeze.size, 0)

  liveConfig = {
    enabled: true, worktreeIsolationEnabled: true, mainAgentCollaborationEnabled: true,
    childReusePolicy: 'adaptive', delegateInheritContextEnabled: true,
    scenarioRoutingEnabled: true,
    scenarioRoutingEntries: [{ scenario: '原场景', provider: 'p', model: 'm', enabled: true, tags: ['a'] }],
    workerFallbackRoutes: [{ provider: 'fb', model: 'fm' }],
  }
  liveAllowed = ['delegate', 'read']
  liveSwitch = true
  assert.equal(freeze.begin(subject), true)
  assert.equal(freeze.size, 1)
  const snap = freeze.effectiveFor(subject)
  const takenAllowed = freeze.allowedFor(subject)
  assert.notEqual(snap, liveConfig)
  assert.deepEqual(snap, liveConfig)
  assert.notEqual(snap.scenarioRoutingEntries, liveConfig.scenarioRoutingEntries)
  assert.notEqual(snap.scenarioRoutingEntries[0], liveConfig.scenarioRoutingEntries[0])
  assert.notEqual(snap.scenarioRoutingEntries[0].tags, liveConfig.scenarioRoutingEntries[0].tags)
  assert.notEqual(takenAllowed, liveAllowed)
  assert.deepEqual(takenAllowed, ['delegate', 'read'])

  // Mutating the live config through the whole object, nested arrays and the allowed list
  // cannot leak into the frozen slice or its copies.
  liveConfig.enabled = false
  liveConfig.worktreeIsolationEnabled = false
  liveConfig.childReusePolicy = 'independent'
  liveConfig.scenarioRoutingEntries[0].model = 'mutated'
  liveConfig.scenarioRoutingEntries[0].tags.push('b')
  liveConfig.scenarioRoutingEntries.push({ scenario: '新场景', provider: 'n', model: 'n', enabled: true })
  liveAllowed.push('edit')
  liveSwitch = false
  assert.equal(snap.enabled, true)
  assert.equal(snap.worktreeIsolationEnabled, true)
  assert.equal(snap.childReusePolicy, 'adaptive')
  assert.equal(snap.scenarioRoutingEntries.length, 1)
  assert.equal(snap.scenarioRoutingEntries[0].model, 'm')
  assert.deepEqual(snap.scenarioRoutingEntries[0].tags, ['a'])
  assert.equal(freeze.effectiveFor(subject), snap)
  assert.deepEqual(freeze.allowedFor(subject), ['delegate', 'read'])
  assert.equal(freeze.enabledFor(subject), true)
  assert.equal(freeze.switchEnabledFor(subject), true)
  assert.deepEqual(freeze.admissionFor(subject), { enabled: true })

  assert.equal(freeze.end(subject.id), true)
  assert.equal(freeze.size, 0)
  assert.equal(freeze.end(subject.id), false)
  assert.equal(freeze.enabledFor(subject), false, 'after end fallback reads live switch')
  assert.equal(freeze.readOnlyFor, undefined)
  assert.deepEqual(freeze.allowedFor(subject), ['delegate', 'read', 'edit'])
  assert.equal(freeze.effectiveFor(subject).childReusePolicy, 'independent')

  assert.equal(freeze.begin(subject), true)
  assert.equal(freeze.size, 1)
  freeze.forget(subject.id)
  assert.equal(freeze.size, 0)
  assert.equal(freeze.begin(subject), true)
  assert.equal(freeze.begin({ id: 'another-agent' }), true)
  assert.equal(freeze.size, 2)
  freeze.clear()
  assert.equal(freeze.size, 0)
})

function promptSnapshotOf(sections, contexts, agent) {
  return [
    ...sections.map((definition) => ['section', definition.name, definition.order, definition.interpolate, definition.text({ agent })]),
    ...contexts.map((definition) => ['context', definition.name, definition.order, definition.interpolate, definition.text({ agent })]),
  ]
}

function startPromptHost(options = {}) {
  const sections = []
  const contexts = []
  const h = start(options, (harness) => {
    harness.ctx.systemPrompt = {
      getSectionOrder: (name) => name === 'TOOL_SUBAGENT' ? 3100 : undefined,
      getContextOrder: (name) => name === 'SUBAGENT_DELEGATION' ? 130 : undefined,
      section(definition) { sections.push(definition); return () => {} },
      context(definition) { contexts.push(definition); return () => {} },
    }
  })
  return { h, sections, contexts }
}

async function disposeHarness(h) {
  for (const effect of [...h.effects].toReversed()) await effect.dispose?.()
}

test('turn config freeze end-to-end: prompt, tool surface, descriptions, gate and admission hold the turn-start snapshot', async (t) => {
  const specs = []
  const host = startPromptHost({
    allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'read', 'glob'],
    subagents: {
      resolveMaxDepth: () => 1,
      capacityOf: () => ({ running: 0, limit: 4 }),
      getProvider: (name) => name === 'fork'
        ? { inheritsParentContext: true, capabilities: { agentOptions: true, depthLimit: true } }
        : undefined,
      async startActivation(spec) { specs.push(spec); return { childId: 'freeze-child-' + specs.length } },
    },
  })
  const { h, sections, contexts } = host
  t.after(() => disposeHarness(h))
  Object.assign(h.state, {
    mainAgentCollaborationEnabled: false,
    childReusePolicy: 'adaptive',
    delegateInheritContextEnabled: true,
    scenarioRoutingEnabled: true,
    scenarioRoutingEntries: [{ scenario: '初始场景', provider: 'initial-p', model: 'initial-m', reasoningEffort: 'high' }],
  })
  const rootRecord = fakeAgent({ id: 'root-turn-freeze', header: { cwd: process.cwd() } })
  const { agent, guards, restricted } = rootRecord
  await h.created({ agent, source: 'create' })

  const snap = () => promptSnapshotOf(sections, contexts, agent)
  const surface = () => h.ctx.tools.getAll(agent).map((tool) => ({ name: tool.name, description: tool.description }))
  const promptBefore = snap()
  const surfaceBefore = surface()
  const promptBeforeJson = JSON.stringify(promptBefore)
  assert.match(promptBeforeJson, /初始场景/)
  assert.match(promptBeforeJson, /主代理仅规划，执行工作默认交给子代理。/)
  assert.match(promptBeforeJson, /delegate/)
  assert.ok(surfaceBefore.some((tool) => tool.name === 'read'))
  const delegateBefore = surfaceBefore.find((tool) => tool.name === 'delegate')
  const orchestrateBefore = surfaceBefore.find((tool) => tool.name === 'orchestrate')
  assert.ok(delegateBefore.description.length > 0)
  assert.ok(orchestrateBefore.description.length > 0)
  assert.equal(guards.length, 1)
  assert.equal(guards[0]({ name: 'delegate' }), undefined)
  assert.equal(guards[0]({ name: 'read' }), undefined)

  const event = (type, data = {}) => h.handlers.get('session/event')(agent.session, { type, data })
  event('turn/start', { turn: 1 })

  // Mid-turn live flips cover every frozen field family.
  Object.assign(h.state, {
    enabled: false,
    allowed: ['todo_write'],
    readOnlyEnabled: false,
    mainAgentCollaborationEnabled: true,
    childReusePolicy: 'independent',
    delegateInheritContextEnabled: false,
    scenarioRoutingEnabled: false,
    scenarioRoutingEntries: [{ scenario: '中途场景', provider: 'mid-p', model: 'mid-m', enabled: true }],
  })

  assert.deepEqual(snap(), promptBefore, 'prompt sections and contexts stay on the turn-start snapshot')
  assert.deepEqual(surface(), surfaceBefore, 'tool list and descriptions stay on the turn-start snapshot')
  assert.equal(guards[0]({ name: 'delegate' }), undefined, 'the gate still allows a turn-start-allowed dispatch tool')
  assert.equal(guards[0]({ name: 'read' }), undefined, 'the gate still uses the turn-start allowed list')
  assert.deepEqual(restricted, [])

  // defineReadyTool still admits delegate because the frozen admission is enabled despite
  // the live switch now being off; this is a real successful delegate through the wrapper.
  const exec = { agent, signal: new AbortController().signal }
  const delegateTool = h.tools.find((tool) => tool.name === 'delegate')
  const launch = await delegateTool.execute(
    { description: 'frozen launch', prompt: 'do work', isolation: 'shared', writeScope: ['a.js'] }, exec)
  assert.equal(launch.subagentId, 'freeze-child-1')
  assert.equal(specs.length, 1)
  assert.equal(specs[0].provider, 'fork', 'delegate execution honors frozen delegateInheritContextEnabled=true')
  const orchestrateTool = h.tools.find((tool) => tool.name === 'orchestrate')
  let orchestrateError
  try { await orchestrateTool.execute({}, exec) } catch (error) { orchestrateError = error }
  assert.ok(orchestrateError, 'orchestrate still reached its own validation after frozen admission')
  assert.doesNotMatch(String(orchestrateError?.message ?? orchestrateError), /调度模式关闭时/, 'orchestrate does not see the live disabled switch')

  // A readOnly argument is still admitted by the frozen snapshot even when legacy readOnlyEnabled flips.
  // The live value has flipped to false, so this only passes through the admission layer.
  let readOnlyOutcome = 'not-run'
  try {
    await delegateTool.execute({ description: 'read only', prompt: 'inspect', readOnly: true, isolation: 'shared' }, exec)
    readOnlyOutcome = 'passed'
  } catch (error) { readOnlyOutcome = String(error?.message ?? error) }
  assert.equal(readOnlyOutcome, 'passed', 'readOnly stays admitted across legacy readOnlyEnabled flips')

  // Live evaluation after turn/end now reads the changed values; the snapshot is gone.
  event('turn/end', { turn: 1, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.notDeepEqual(snap(), promptBefore)
  h.state.enabled = true
  assert.match(JSON.stringify(snap()), /中途场景/)
  assert.doesNotMatch(JSON.stringify(snap()), /初始场景/)
  assert.match(JSON.stringify(snap()), /主代理协同执行/)
  assert.match(JSON.stringify(snap()), /独立模式/)
  assert.match(JSON.stringify(snap()), /只读任务须显式传 readOnly: true/)
  assert.equal(h.ctx.tools.getAll(agent).some((tool) => tool.name === 'delegate'), false, 'live allowed list now only todo_write')
  h.state.allowed = [...mod.DEFAULT_ALLOWED_TOOLS, 'read', 'glob']
  const delegateAfter = h.ctx.tools.getAll(agent).find((tool) => tool.name === 'delegate')
  assert.match(delegateAfter.description, /子代理看不到本会话。/)
})


test('turn config freeze high-risk: a turn started while disabled stays disabled after live enabled flips true', async (t) => {
  const host = startPromptHost({
    allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'read'],
    subagents: { resolveMaxDepth: () => 1, capacityOf: () => ({ running: 0, limit: 2 }) },
  })
  const { h, sections, contexts } = host
  t.after(() => disposeHarness(h))
  Object.assign(h.state, {
    enabled: false,
    scenarioRoutingEnabled: true,
    scenarioRoutingEntries: [{ scenario: '高危初始场景', provider: 'danger-p', model: 'danger-m', enabled: true }],
  })
  const { agent, guards } = fakeAgent({ id: 'root-disabled-start', header: { cwd: process.cwd() } })
  await h.created({ agent, source: 'create' })
  const event = (type, data = {}) => h.handlers.get('session/event')(agent.session, { type, data })
  event('turn/start', { turn: 1 })
  assert.equal(guards[0]({ name: 'delegate' }), disabledToolMessage('delegate'))
  h.state.enabled = true
  assert.equal(guards[0]({ name: 'delegate' }), disabledToolMessage('delegate'),
    'frozen false still denies after live enabled becomes true')
  const names = h.ctx.tools.getAll(agent).map((tool) => tool.name)
  assert.equal(names.includes('delegate'), false, 'surface still hides dispatch tools under the frozen false switch')
  assert.equal(contexts.find((definition) => definition.name === SCENARIO_ROUTING_SECTION).text({ agent }), '',
    'prompt still omits dispatch documents under the frozen false switch')
  await assert.rejects(
    async () => h.tools.find((tool) => tool.name === 'delegate').execute(
      { description: 'must stay blocked', prompt: 'work', isolation: 'shared', writeScope: ['a.js'] }, { agent }),
    (error) => error.message === disabledToolMessage('delegate'),
    'defineReadyTool still refuses after live enabled becomes true')
  event('turn/end', { turn: 1 })
  assert.equal(guards[0]({ name: 'delegate' }), undefined, 'after turn/end the live enabled=true takes effect')
  assert.equal(h.ctx.tools.getAll(agent).some((tool) => tool.name === 'delegate'), true)
  assert.match(String(contexts.find((definition) => definition.name === SCENARIO_ROUTING_SECTION).text({ agent })), /高危初始场景/)
})

test('without turn/start every read is live, matching pre-freeze behavior', async (t) => {
  const host = startPromptHost({
    allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'read'],
    subagents: { resolveMaxDepth: () => 1, capacityOf: () => ({ running: 0, limit: 2 }) },
  })
  const { h, sections, contexts } = host
  t.after(() => disposeHarness(h))
  Object.assign(h.state, {
    scenarioRoutingEnabled: true,
    scenarioRoutingEntries: [{ scenario: '无快照场景', provider: 'live-p', model: 'live-m', enabled: true }],
  })
  const { agent, guards } = fakeAgent({ id: 'root-live-read', header: { cwd: process.cwd() } })
  await h.created({ agent, source: 'create' })
  const snap = () => promptSnapshotOf(sections, contexts, agent)
  const routing = () => contexts.find((definition) => definition.name === SCENARIO_ROUTING_SECTION).text({ agent })
  assert.match(routing(), /无快照场景/)
  assert.equal(guards[0]({ name: 'delegate' }), undefined)
  assert.equal(h.ctx.tools.getAll(agent).some((tool) => tool.name === 'delegate'), true)

  h.state.enabled = false
  assert.equal(guards[0]({ name: 'delegate' }), disabledToolMessage('delegate'))
  assert.equal(routing(), '')
  assert.equal(h.ctx.tools.getAll(agent).some((tool) => tool.name === 'delegate'), false)
  h.state.enabled = true
  assert.equal(guards[0]({ name: 'delegate' }), undefined)
  assert.match(routing(), /无快照场景/)

  h.state.allowed = ['todo_write']
  assert.equal(h.ctx.tools.getAll(agent).some((tool) => tool.name === 'read'), false)
  assert.equal(h.ctx.tools.getAll(agent).some((tool) => tool.name === 'delegate'), false)
  h.state.allowed = [...mod.DEFAULT_ALLOWED_TOOLS, 'read']
  assert.equal(h.ctx.tools.getAll(agent).some((tool) => tool.name === 'delegate'), true)

  h.state.scenarioRoutingEntries = [{ scenario: '无快照新场景', provider: 'live-p', model: 'live-m2', enabled: true }]
  assert.match(routing(), /无快照新场景/)
  assert.doesNotMatch(routing(), /无快照场景/)
  assert.ok(JSON.stringify(snap()).includes('无快照新场景'))
})

test('inside a turn execution-time default route and fallback candidates still read the latest values', async (t) => {
  const specs = []
  const official = { defaultRoute: () => ({ provider: 'first-p', model: 'first-m' }) }
  const host = startPromptHost({
    allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'read'],
    subagents: {
      resolveMaxDepth: () => 1,
      async startActivation(spec) { specs.push(spec); return { childId: 'live-route-' + specs.length } },
    },
  })
  const { h } = host
  t.after(() => disposeHarness(h))
  h.ctx.get = (name) => name === 'subagentModelSelection' ? official : undefined
  Object.assign(h.state, {
    workerFallbackEnabled: true,
    workerFallbackMode: 'manual',
    workerFallbackRoutes: [{ provider: 'fb', model: 'fb-first' }],
  })
  const { agent } = fakeAgent({ id: 'root-live-route', header: { cwd: process.cwd() } })
  await h.created({ agent, source: 'create' })
  h.handlers.get('session/event')(agent.session, { type: 'turn/start', data: { turn: 1 } })
  official.defaultRoute = () => ({ provider: 'second-p', model: 'second-m' })
  const exec = { agent, signal: new AbortController().signal }
  const value = await h.tools.find((tool) => tool.name === 'delegate').execute(
    { description: 'live route', prompt: 'work', isolation: 'shared', writeScope: ['route.js'] }, exec)
  assert.equal(value.subagentId, 'live-route-1')
  assert.deepEqual(specs[0].agentOptions, { provider: 'second-p', model: 'second-m' },
    'delegate resolves its default route from live official selection during the turn')
  const status = h.tools.find((tool) => tool.name === 'delegate_status')
  const before = (await status.execute({ childId: value.subagentId }, exec)).details.items[0]
  assert.deepEqual(before.fallbackWhitelist, [{ provider: 'fb', model: 'fb-first' }])
  assert.deepEqual(before.activeRoute, { provider: 'second-p', model: 'second-m' })
  h.state.workerFallbackRoutes = [{ provider: 'fb', model: 'fb-second' }]
  const after = (await status.execute({ childId: value.subagentId }, exec)).details.items[0]
  assert.deepEqual(after.fallbackWhitelist, [{ provider: 'fb', model: 'fb-second' }],
    'fallback candidates are re-read live inside the turn')
})

test('switch notice: an enabled flip mid-turn is not consumed by the frozen turn; the next turn gets the accurate notice', async (t) => {
  const cases = [[true, false, /关闭/], [false, true, /开启/]]
  for (const [from, to, word] of cases) {
    const host = startPromptHost({
      enabled: from,
      allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'read'],
      subagents: { resolveMaxDepth: () => 1, capacityOf: () => ({ running: 0, limit: 2 }) },
    })
    const { h } = host
    t.after(() => disposeHarness(h))
    const { agent } = fakeAgent({ id: 'root-switch-' + from, header: { cwd: process.cwd() } })
    await h.created({ agent, source: 'create' })
    const event = (type, data = {}) => h.handlers.get('session/event')(agent.session, { type, data })
    const preStep = h.handlers.get('agent/pre-step')
    const step = async (turn) => {
      const message = { id: 'msg-' + turn, role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }
      const frame = { agent, turn, step: 1, messages: [message], signal: new AbortController().signal }
      return preStep(frame, async () => ({ kind: 'enter', messages: frame.messages }))
    }

    event('turn/start', { turn: 1 })
    h.state.enabled = to
    h.handlers.get('loader/volatile-update')()
    const first = await step(1)
    assert.equal(first.messages.length, 1, 'no contradictory switch notice is spliced in the same frozen turn')
    assert.equal(first.messages.some((message) => message?.source?.kind === mod.SWITCH_SOURCE_KIND), false)

    event('turn/end', { turn: 1, reason: { kind: 'completed' } })
    event('turn/start', { turn: 2 })
    const second = await step(2)
    assert.equal(second.messages.length, 2, 'the next turn receives exactly one switch notice')
    const notice = second.messages[1]
    assert.equal(notice.source.kind, mod.SWITCH_SOURCE_KIND)
    const text = notice.content[0].text
    assert.match(text, word)
    assert.match(text, /插件状态变更/)
    const third = await step(2)
    assert.equal(third.messages.some((message) => message?.source?.kind === mod.SWITCH_SOURCE_KIND), false,
      'the notice is consumed once')
    event('turn/end', { turn: 2, reason: { kind: 'completed' } })
  }
})

test('turn freeze snapshots end for completed, aborted and error turn ends', async (t) => {
  for (const kind of ['completed', 'aborted', 'error']) {
    const host = startPromptHost({
      allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'read'],
      subagents: { resolveMaxDepth: () => 1, capacityOf: () => ({ running: 0, limit: 2 }) },
    })
    const { h, sections, contexts } = host
    t.after(() => disposeHarness(h))
    Object.assign(h.state, {
      scenarioRoutingEnabled: true,
      scenarioRoutingEntries: [{ scenario: '结束前场景', provider: 'end-p', model: 'end-m', enabled: true }],
    })
    const { agent, guards } = fakeAgent({ id: 'root-end-' + kind, header: { cwd: process.cwd() } })
    await h.created({ agent, source: 'create' })
    const event = (type, data = {}) => h.handlers.get('session/event')(agent.session, { type, data })
    event('turn/start', { turn: 1 })
    h.state.enabled = false
    assert.match(JSON.stringify(promptSnapshotOf(sections, contexts, agent)), /结束前场景/)
    assert.equal(guards[0]({ name: 'delegate' }), undefined)
    event('turn/end', { turn: 1, reason: { kind } })
    assert.equal(guards[0]({ name: 'delegate' }), disabledToolMessage('delegate'))
    assert.doesNotMatch(JSON.stringify(promptSnapshotOf(sections, contexts, agent)), /结束前场景/)
    h.state.enabled = true
    assert.equal(guards[0]({ name: 'delegate' }), undefined, 'after turn/end the gate reads the live value again')
  }
})

test('unregisterRootAgent and plugin disposal clear the turn freeze snapshots', async (t) => {
  {
    const host = startPromptHost({
      allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'read'],
      subagents: { resolveMaxDepth: () => 1, capacityOf: () => ({ running: 0, limit: 2 }) },
    })
    const { h, sections, contexts } = host
    t.after(() => disposeHarness(h))
    Object.assign(h.state, {
      scenarioRoutingEnabled: true,
      scenarioRoutingEntries: [{ scenario: '注销前场景', provider: 'gone-p', model: 'gone-m', enabled: true }],
    })
    const { agent, guards } = fakeAgent({ id: 'root-unregister-freeze', header: { cwd: process.cwd() } })
    await h.created({ agent, source: 'create' })
    h.handlers.get('session/event')(agent.session, { type: 'turn/start', data: { turn: 1 } })
    h.state.enabled = false
    assert.match(JSON.stringify(promptSnapshotOf(sections, contexts, agent)), /注销前场景/)
    await h.handlers.get('agent/disposed')({ agent })
    assert.doesNotMatch(JSON.stringify(promptSnapshotOf(sections, contexts, agent)), /注销前场景/)
    assert.equal(guards.length, 0)
  }
  {
    const host = startPromptHost({
      allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'read'],
      subagents: { resolveMaxDepth: () => 1, capacityOf: () => ({ running: 0, limit: 2 }) },
    })
    const { h, sections, contexts } = host
    Object.assign(h.state, {
      scenarioRoutingEnabled: true,
      scenarioRoutingEntries: [{ scenario: '卸载前场景', provider: 'bye-p', model: 'bye-m', enabled: true }],
    })
    const { agent } = fakeAgent({ id: 'root-dispose-freeze', header: { cwd: process.cwd() } })
    await h.created({ agent, source: 'create' })
    h.handlers.get('session/event')(agent.session, { type: 'turn/start', data: { turn: 1 } })
    h.state.enabled = false
    assert.match(JSON.stringify(promptSnapshotOf(sections, contexts, agent)), /卸载前场景/)
    await disposeHarness(h)
    assert.doesNotMatch(JSON.stringify(promptSnapshotOf(sections, contexts, agent)), /卸载前场景/)
  }
})

test('readOnly admission is never gated by legacy readOnlyEnabled across turn boundaries', async (t) => {
  const specs = []
  const host = startPromptHost({
    allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'read'],
    subagents: {
      resolveMaxDepth: () => 1,
      capacityOf: () => ({ running: 0, limit: 2 }),
      async startActivation(spec) { specs.push(spec); return { childId: 'readonly-freeze-' + specs.length } },
    },
  })
  const { h, sections, contexts } = host
  t.after(() => disposeHarness(h))
  h.state.readOnlyEnabled = false
  const { agent } = fakeAgent({ id: 'root-readonly-freeze', header: { cwd: process.cwd() } })
  await h.created({ agent, source: 'create' })
  const event = (type, data = {}) => h.handlers.get('session/event')(agent.session, { type, data })
  event('turn/start', { turn: 1 })
  h.state.readOnlyEnabled = true
  const exec = { agent, signal: new AbortController().signal }
  const delegate = h.tools.find((tool) => tool.name === 'delegate')
  const firstResult = await delegate.execute({ description: 'read only', prompt: 'inspect', readOnly: true, isolation: 'shared' }, exec)
  assert.equal(firstResult.subagentId, 'readonly-freeze-1')
  const promptJson = JSON.stringify(promptSnapshotOf(sections, contexts, agent))
  assert.doesNotMatch(promptJson, /readOnlyEnabled/)
  assert.match(promptJson, /只读任务须显式传 readOnly: true/)
  event('turn/end', { turn: 1, reason: { kind: 'completed' } })
  h.state.readOnlyEnabled = false
  const result = await delegate.execute({ description: 'read only live', prompt: 'inspect', readOnly: true, isolation: 'shared' }, exec)
  assert.equal(result.subagentId, 'readonly-freeze-2')
})

test('Mode C closes Team allowedTools and policy execution leaks until turn/end', async (t) => {
  const specs = []
  const host = startPromptHost({
    allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'team_task_create', 'read'],
    surface: [...SURFACE_TOOLS, 'team_task_create'],
    subagents: {
      resolveMaxDepth: () => 1,
      capacityOf: () => ({ running: 0, limit: 2 }),
      getProvider: (name) => name === 'fork'
        ? { inheritsParentContext: true, capabilities: { agentOptions: true, depthLimit: true } }
        : undefined,
      async startActivation(spec) { specs.push(spec); return { childId: 'leak-check-' + specs.length } },
    },
  })
  const { h } = host
  t.after(() => disposeHarness(h))
  h.state.delegateInheritContextEnabled = false
  const { agent, guards } = fakeAgent({ id: 'root-freeze-leaks', header: { cwd: process.cwd() } })
  await h.created({ agent, source: 'create' })
  const event = (type, data = {}) => h.handlers.get('session/event')(agent.session, { type, data })

  assert.equal(h.ctx.tools.getAll(agent).some((tool) => tool.name === 'team_task_create'), true)
  assert.equal(guards[0]({ name: 'team_task_create' }), undefined)

  event('turn/start', { turn: 1 })
  h.state.allowed = [...mod.DEFAULT_ALLOWED_TOOLS, 'read']
  h.state.delegateInheritContextEnabled = true
  h.handlers.get('loader/volatile-update')()
  await new Promise((resolve) => setImmediate(resolve))

  // Mode C keeps allowedTools (including team_task_create) frozen in both tool surface and gate, and emits no nextStep notice.
  assert.equal(h.ctx.tools.getAll(agent).some((tool) => tool.name === 'team_task_create'), true)
  assert.equal(guards[0]({ name: 'team_task_create' }), undefined)
  assert.equal(agent.inbox.nextStep.length, 0)

  // Delegate execution also honors the frozen delegateInheritContextEnabled=false.
  const delegateTool = h.tools.find((tool) => tool.name === 'delegate')
  await delegateTool.execute(
    { description: 'frozen inherit', prompt: 'work', isolation: 'shared', writeScope: ['a.js'] },
    { agent, signal: new AbortController().signal },
  )
  assert.notEqual(specs[0].provider, 'fork', 'delegate execution honors frozen delegateInheritContextEnabled=false')

  event('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(h.ctx.tools.getAll(agent).some((tool) => tool.name === 'team_task_create'), false)
  assert.match(String(guards[0]({ name: 'team_task_create' })), /不在当前 allowedTools 白名单中/)
})

function createInlineJobService() {
  const records = new Map()
  let seq = 0
  return {
    start(spec) {
      seq += 1
      const id = `freeze-job-${seq}`
      const hooks = spec.run({ id, append() {}, updateProgress() {} })
      records.set(id, { spec, hooks })
      return id
    },
    kill(id, _caller, reason) {
      records.get(id)?.hooks?.cancel?.(reason)
    },
    async wait(id) {
      return await records.get(id)?.hooks?.done
    },
  }
}

test('Mode C freezes the collaboration receipt reminder for delegate and background orchestrate until turn/end', async (t) => {
  const jobService = createInlineJobService()
  const specs = []
  const h = start({
    allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'read'],
    subagents: {
      resolveMaxDepth: () => 1,
      capacityOf: () => ({ running: 0, limit: 2 }),
      async startActivation(spec) {
        specs.push(spec)
        return {
          childId: 'freeze-collab-' + specs.length,
          agentName: 'freeze-worker-' + specs.length,
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
          dispose: async () => {},
        }
      },
    },
  }, (harness) => {
    harness.ctx.jobs = jobService
  })
  t.after(() => disposeHarness(h))
  h.state.mainAgentCollaborationEnabled = false
  const { agent } = fakeAgent({ id: 'root-freeze-collab', header: { cwd: process.cwd() } })
  await h.created({ agent, source: 'create' })
  const event = (type, data = {}) => h.handlers.get('session/event')(agent.session, { type, data })
  const exec = { agent, signal: new AbortController().signal }
  const delegateTool = h.tools.find((tool) => tool.name === 'delegate')
  const orchestrateTool = h.tools.find((tool) => tool.name === 'orchestrate')
  const delegateText = async () => {
    const value = await delegateTool.execute({ description: 'collab', prompt: 'work', readOnly: true, isolation: 'shared' }, exec)
    return delegateTool.output.render({}, value)[0].text
  }
  const orchestrateText = async () => {
    const receipt = await orchestrateTool.execute({
      items: [1], stages: [{ name: 's', prompt: 'p' }], writeScope: ['collab-freeze.js'],
    }, exec)
    assert.equal(receipt.background, true)
    const text = orchestrateTool.output.render({}, receipt)[0].text
    await jobService.wait(receipt.jobId)
    return text
  }

  event('turn/start', { turn: 1 })
  // A live flip mid-turn must not change the frozen reminder.
  h.state.mainAgentCollaborationEnabled = true
  const delegateFrozen = await delegateText()
  assert.equal(delegateFrozen.endsWith(`\n${HANDOFF_RECENCY_REMINDER}`), true)
  assert.equal(delegateFrozen.includes('协同模式已开启'), false)
  const backgroundFrozen = await orchestrateText()
  assert.equal(backgroundFrozen.endsWith(`\n${HANDOFF_RECENCY_REMINDER}`), true)
  assert.equal(backgroundFrozen.includes('协同模式已开启'), false)

  // The next turn snapshots the live value and switches both receipts to collaboration mode.
  event('turn/end', { turn: 1, reason: { kind: 'completed' } })
  event('turn/start', { turn: 2 })
  const delegateNext = await delegateText()
  assert.equal(delegateNext.endsWith(`\n${HANDOFF_RECENCY_REMINDER_COLLAB}`), true)
  const backgroundNext = await orchestrateText()
  assert.equal(backgroundNext.endsWith(`\n${HANDOFF_RECENCY_REMINDER_COLLAB}`), true)
})

test('Mode A (immediateConfigApply=true) refreshes prompt/tool schema immediately and injects one coalesced next-step notice without duplicating switch notices', async (t) => {
  const host = startPromptHost({
    allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'read', 'glob'],
    subagents: { resolveMaxDepth: () => 1, capacityOf: () => ({ running: 0, limit: 4 }) },
  })
  const { h, sections, contexts } = host
  t.after(() => disposeHarness(h))
  Object.assign(h.state, {
    immediateConfigApply: true,
    scenarioRoutingEnabled: true,
    scenarioRoutingEntries: [{ scenario: '旧路由场景', provider: 'p1', model: 'm1', enabled: true }],
  })
  const { agent, guards } = fakeAgent({ id: 'root-mode-a', header: { cwd: process.cwd() } })
  await h.created({ agent, source: 'create' })
  const event = (type, data = {}) => h.handlers.get('session/event')(agent.session, { type, data })
  const preStep = h.handlers.get('agent/pre-step')
  const settle = () => new Promise((resolve) => setImmediate(resolve))

  // Idle change in Mode A does NOT inject nextStep.
  h.state.childReusePolicy = 'strict'
  h.handlers.get('loader/volatile-update')()
  await settle()
  assert.equal(agent.inbox.nextStep.length, 0)

  // Start turn 1 in Mode A: mid-turn changes take effect immediately.
  event('turn/start', { turn: 1 })
  h.state.allowed = [...mod.DEFAULT_ALLOWED_TOOLS, 'read']
  h.state.scenarioRoutingEntries = [{ scenario: '新即时场景', provider: 'p2', model: 'm2', enabled: true }]
  h.handlers.get('loader/volatile-update')()
  await settle()

  assert.match(JSON.stringify(promptSnapshotOf(sections, contexts, agent)), /新即时场景/)
  assert.equal(h.ctx.tools.getAll(agent).some((tool) => tool.name === 'glob'), false)
  assert.equal(agent.inbox.nextStep.length, 1)
  assert.equal(agent.inbox.nextStep[0].source.kind, mod.CONFIG_UPDATE_SOURCE_KIND)
  assert.match(agent.inbox.nextStep[0].content[0].text, /移除：glob/)
  assert.match(agent.inbox.nextStep[0].content[0].text, /情形模型路由表已更新/)

  // Flip enabled=false in the same step before nextStep is claimed: coalesces into the SAME slot.
  const slotId = agent.inbox.nextStep[0].id
  h.state.enabled = false
  h.handlers.get('loader/volatile-update')()
  await settle()
  assert.equal(agent.inbox.nextStep.length, 1)
  assert.equal(agent.inbox.nextStep[0].id, slotId)
  assert.match(agent.inbox.nextStep[0].content[0].text, /调度模式已切换为「关闭」/)
  assert.equal(guards[0]({ name: 'delegate' }), disabledToolMessage('delegate'))
  assert.equal(h.ctx.tools.getAll(agent).some((tool) => tool.name === 'delegate'), false)

  // Step 2 claims nextStep: createSwitchPreStep recognizes the immediate notice and adds NO duplicate SWITCH_SOURCE_KIND.
  const claimed = agent.inbox.nextStep.splice(0)
  const step2 = await preStep(
    { agent, turn: 1, step: 2, messages: claimed, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: claimed }),
  )
  assert.equal(step2.messages.length, 1)
  assert.equal(step2.messages[0].source.kind, mod.CONFIG_UPDATE_SOURCE_KIND)
  assert.equal(step2.messages.some((m) => m?.source?.kind === mod.SWITCH_SOURCE_KIND), false)

  // Turning dispatch back ON mid-turn and ending turn BEFORE step 3 claims it cleans nextStep and delivers SWITCH_SOURCE_KIND on turn 2.
  h.state.enabled = true
  h.handlers.get('loader/volatile-update')()
  await settle()
  assert.equal(agent.inbox.nextStep.length, 1)
  event('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(agent.inbox.nextStep.length, 0, 'unclaimed immediate notice is cleaned on turn/end')

  event('turn/start', { turn: 2 })
  const userMsg = { id: 'u2', role: 'user', content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } }
  const turn2 = await preStep(
    { agent, turn: 2, step: 1, messages: [userMsg], signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [userMsg] }),
  )
  assert.equal(turn2.messages.length, 2)
  assert.equal(turn2.messages[1].source.kind, mod.SWITCH_SOURCE_KIND)
  assert.match(turn2.messages[1].content[0].text, /调度模式已切换为「开启」/)
  event('turn/end', { turn: 2, reason: { kind: 'completed' } })
})

test('switching C -> A mid-turn releases freeze and injects next-step notice; switching A -> C mid-turn freezes remaining steps', async (t) => {
  const host = startPromptHost({
    allowed: [...mod.DEFAULT_ALLOWED_TOOLS, 'read'],
    subagents: { resolveMaxDepth: () => 1, capacityOf: () => ({ running: 0, limit: 2 }) },
  })
  const { h } = host
  t.after(() => disposeHarness(h))
  const { agent, guards } = fakeAgent({ id: 'root-mode-switch', header: { cwd: process.cwd() } })
  await h.created({ agent, source: 'create' })
  const event = (type, data = {}) => h.handlers.get('session/event')(agent.session, { type, data })
  const settle = () => new Promise((resolve) => setImmediate(resolve))

  // Start in Mode C (default).
  event('turn/start', { turn: 1 })
  h.state.enabled = false
  h.handlers.get('loader/volatile-update')()
  await settle()
  assert.equal(guards[0]({ name: 'delegate' }), undefined, 'still frozen under Mode C')
  assert.equal(agent.inbox.nextStep.length, 0)

  // Flip C -> A mid-turn: freeze releases immediately and nextStep gets the notice.
  h.state.immediateConfigApply = true
  h.handlers.get('loader/volatile-update')()
  await settle()
  assert.equal(guards[0]({ name: 'delegate' }), disabledToolMessage('delegate'))
  assert.equal(agent.inbox.nextStep.length, 1)
  assert.equal(agent.inbox.nextStep[0].source.kind, mod.CONFIG_UPDATE_SOURCE_KIND)

  // Flip A -> C mid-turn: freezes current state (enabled=false) for the rest of the turn.
  h.state.immediateConfigApply = false
  h.handlers.get('loader/volatile-update')()
  await settle()
  h.state.enabled = true
  h.handlers.get('loader/volatile-update')()
  await settle()
  assert.equal(guards[0]({ name: 'delegate' }), disabledToolMessage('delegate'), 're-frozen under Mode C')
  event('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(guards[0]({ name: 'delegate' }), undefined, 'turn/end restores live enabled=true')
})
