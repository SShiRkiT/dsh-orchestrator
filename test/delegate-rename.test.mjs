import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createDelegateStatusTool } from '../lib/delegate-status.js'
import { createDispatchTimeline } from '../lib/timeline.js'
import { createSupervisor } from '../lib/supervise.js'
import { createRetry } from '../lib/retry.js'
import { encodeRecordKey } from '../lib/state-store.js'

const hostModules = {
  '@deepseek-ai/schemastery': [
    'const chain = () => Object.fromEntries(["default", "volatile", "description", "min", "max", "step"].map((key) => [key, chain]))',
    'export default { object: chain, boolean: chain, string: chain, number: chain, array: chain }',
  ].join('\n'),
  '@deepseek-ai/dsh-tools': 'export const defineTool = (definition) => definition',
  '@deepseek-ai/dsh-llm': [
    'let next = 0',
    'export const createUserMessage = (input) => ({ id: "message-" + (++next), role: "user", ...input })',
  ].join('\n'),
}
const importHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = hostModules[specifier]
    return source ? { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
      : nextResolve(specifier, context)
  },
})
const mod = await import('../lib/index.js')
test.after(() => importHook.deregister())

const ROOT = { id: 'root', session: { id: 'elsewhere' } }

function createUntouchableTimeline() {
  return new Proxy({}, {
    get() {
      assert.fail('非法或无权参数不得触碰状态库')
    },
  })
}

test('edit 单独传 description 时透传 signal、裁剪首尾空白并回显新任务名', async () => {
  const calls = []
  const signal = new AbortController().signal
  const tool = createDelegateStatusTool({
    timeline: createUntouchableTimeline(),
    editNextTurn: () => assert.fail('只改名不应写下一轮配置'),
    switchModel: () => assert.fail('只改名不应换模型'),
    retireChild: () => assert.fail('只改名不应退役'),
    async renameDelegate(...args) {
      calls.push(args)
      return { childId: 'child', parentId: ROOT.id, label: '新任务名' }
    },
  })
  const result = await tool.execute({ action: 'edit', childId: ' child ', description: '  新任务名  ' }, { agent: ROOT, signal })
  assert.deepEqual(calls, [[ROOT, 'child', '新任务名', signal]])
  assert.deepEqual(result.details, { action: 'edit', label: '新任务名', childId: 'child', parentId: ROOT.id })
  assert.match(result.content[0].text, /已将 child 的任务名更新为「新任务名」/)
  assert.match(result.content[0].text, /send_message/)
})

for (const changes of [
  { writeScope: ['src/a.js'] },
  { readOnly: true, writeScope: [] },
  { readOnly: false },
  { isolation: 'shared' },
  { isolation: 'auto' },
]) {
  test('edit 可将 description 与下一轮配置同传：' + JSON.stringify(changes), async () => {
    const order = []
    const signal = new AbortController().signal
    const saved = { pendingNextTurn: { ...changes } }
    const tool = createDelegateStatusTool({
      timeline: createUntouchableTimeline(),
      async renameDelegate(...args) {
        order.push(['rename', ...args])
        return { childId: 'child', parentId: ROOT.id, label: '新任务名' }
      },
      async editNextTurn(...args) {
        order.push(['write', ...args])
        return saved
      },
    })
    const result = await tool.execute({ action: 'edit', childId: ' child ', description: ' 新任务名 ', ...changes }, { agent: ROOT, signal })
    const expectedChanges = { writeScope: changes.writeScope, readOnly: changes.readOnly, ...(changes.isolation !== undefined ? { isolation: changes.isolation } : {}) }
    assert.deepEqual(order, [['rename', ROOT, 'child', '新任务名', signal], ['write', ROOT, 'child', expectedChanges, signal]])
    assert.equal(result.details.action, 'edit')
    assert.equal(result.details.label, '新任务名')
    assert.deepEqual(result.details.pendingNextTurn, saved.pendingNextTurn)
    assert.match(result.content[0].text, /^已保存 child 的下一轮配置，并将任务名更新为「新任务名」/)
    assert.match(result.content[0].text, /send_message/)
  })
}

test('edit 可将 description 与换模同传，并合并 activeRoute 与新任务名', async () => {
  const order = []
  const signal = new AbortController().signal
  const tool = createDelegateStatusTool({
    timeline: createUntouchableTimeline(),
    editNextTurn: () => assert.fail('只换模不应写下一轮写域配置'),
    async renameDelegate(...args) {
      order.push(['rename', ...args])
      return { childId: 'child', parentId: ROOT.id, label: '换模新名' }
    },
    async switchModel(...args) {
      order.push(['switch', ...args])
      return { activeRoute: args[2], switched: true }
    },
  })
  const result = await tool.execute({
    action: 'edit', childId: ' child ', description: ' 换模新名 ', provider: ' p2 ', model: ' m2 ', reasoning_effort: ' High ',
  }, { agent: ROOT, signal })
  assert.deepEqual(order, [
    ['rename', ROOT, 'child', '换模新名', signal],
    ['switch', ROOT, 'child', { provider: 'p2', model: 'm2', reasoningEffort: 'High' }, signal],
  ])
  assert.deepEqual(result.details, {
    action: 'edit', activeRoute: { provider: 'p2', model: 'm2', reasoningEffort: 'High' }, switched: true,
    label: '换模新名', childId: 'child', parentId: ROOT.id,
  })
  assert.match(result.content[0].text, /切换为 p2\/m2，并将任务名更新为「换模新名」/)
  assert.match(result.content[0].text, /send_message/)
})

test('edit 可将 description 与下一轮配置、换模三项同传并保留组合回执', async () => {
  const order = []
  const signal = new AbortController().signal
  const tool = createDelegateStatusTool({
    timeline: createUntouchableTimeline(),
    beforeWriteAndModelEdit(parent, childId, exec) {
      order.push(['precheck', parent, childId, exec.signal])
    },
    async renameDelegate(...args) {
      order.push(['rename', ...args])
      return { childId: 'child', parentId: ROOT.id, label: '全新任务' }
    },
    async editNextTurn(...args) {
      order.push(['write', ...args])
      return { pendingNextTurn: { readOnly: true, writeScope: [] }, note: '下一轮只读。' }
    },
    async switchModel(...args) {
      order.push(['switch', ...args])
      return { activeRoute: { provider: 'p2', model: 'm2' } }
    },
  })
  const result = await tool.execute({
    action: 'edit', childId: 'child', description: '全新任务', readOnly: true, writeScope: [], provider: 'p2', model: 'm2',
  }, { agent: ROOT, signal })
  assert.deepEqual(order, [
    ['rename', ROOT, 'child', '全新任务', signal],
    ['precheck', ROOT, 'child', signal],
    ['write', ROOT, 'child', { writeScope: [], readOnly: true }, signal],
    ['switch', ROOT, 'child', { provider: 'p2', model: 'm2' }, signal],
  ])
  assert.equal(result.details.label, '全新任务')
  assert.deepEqual(result.details.pendingNextTurn, { readOnly: true, writeScope: [] })
  assert.deepEqual(result.details.activeRoute, { provider: 'p2', model: 'm2' })
  assert.equal(result.content[0].text, '已保存 child 的下一轮配置，并将子代理模型切换为 p2/m2，并将任务名更新为「全新任务」。下一轮只读。 请用 send_message 唤醒同一子代理。')
})

test('edit 拒绝空串、纯空白与非字符串 description，且不触碰任何回调', async () => {
  for (const description of ['', '   ', '\t\n', 1, 0, null, true, false, {}, [], ['新名']]) {
    const tool = createDelegateStatusTool({
      timeline: createUntouchableTimeline(),
      renameDelegate: () => assert.fail('非法任务名不得改名'),
      editNextTurn: () => assert.fail('非法任务名不得写配置'),
      switchModel: () => assert.fail('非法任务名不得换模型'),
    })
    await assert.rejects(
      () => tool.execute({ action: 'edit', childId: 'child', description, writeScope: ['a.js'] }, { agent: ROOT }),
      /description 必须是非空字符串。/,
      JSON.stringify(description),
    )
  }
})

test('edit 缺少 renameDelegate 能力时明确拒绝；无编辑字段仍沿用原校验', async () => {
  const missing = createDelegateStatusTool({ timeline: createUntouchableTimeline() })
  await assert.rejects(() => missing.execute({ action: 'edit', childId: 'c', description: '新名' }, { agent: ROOT }),
    /当前环境不支持修改子代理任务名/)
  await assert.rejects(() => missing.execute({ action: 'edit', childId: 'c' }, { agent: ROOT }),
    /edit 至少需要提供 writeScope 或 readOnly/)
  await assert.rejects(() => missing.execute({ action: 'edit', childId: 'c', retire: false }, { agent: ROOT }),
    /retire 仅支持传 true/)
})

test('retire: true 与 description 不能同传，且不触碰回调', async () => {
  const tool = createDelegateStatusTool({
    timeline: createUntouchableTimeline(),
    renameDelegate: () => assert.fail('混传不能改名'),
    retireChild: () => assert.fail('混传不能退役'),
    editNextTurn: () => assert.fail('混传不能写配置'),
    switchModel: () => assert.fail('混传不能换模型'),
  })
  await assert.rejects(() => tool.execute({ action: 'edit', childId: 'worker', retire: true, description: '新名' }, { agent: ROOT }),
    /retire: true 不能与 description 同时使用；请分两次调用 edit。/)
  await assert.rejects(() => tool.execute({ action: 'edit', childId: 'worker', retire: true, description: '新名', writeScope: ['a.js'] }, { agent: ROOT }),
    /retire: true 不能与 writeScope、description 同时使用/)
})

test('query、summary、默认查询、result、cancel、source 混传 description 时在触碰状态前明确拒绝', async () => {
  for (const action of ['query', 'summary']) {
    const tool = createDelegateStatusTool({ timeline: createUntouchableTimeline() })
    await assert.rejects(() => tool.execute({ action, childId: 'child', description: '新名' }, { agent: ROOT }), (error) => {
      assert.ok(error.message.includes('action="' + action + '" 为只读查询，不接受仅用于 edit 的参数：description。'))
      assert.match(error.message, /换模型或退役/)
      assert.match(error.message, /改任务名/)
      return true
    })
  }
  const defaultQuery = createDelegateStatusTool({ timeline: createUntouchableTimeline() })
  await assert.rejects(() => defaultQuery.execute({ description: '新名' }, { agent: ROOT }), (error) => {
    assert.ok(error.message.includes('未指定 action（默认只读 query），不接受仅用于 edit 的参数：description。'))
    assert.match(error.message, /改任务名/)
    return true
  })
  const tool = createDelegateStatusTool({ timeline: createUntouchableTimeline() })
  await assert.rejects(() => tool.execute({ action: 'result', batchId: 'batch-1', description: '新名' }, { agent: ROOT }),
    /action="result" 不接受其他 action 的参数：description；请只传 batchId、childId、turn、itemIndex、stageIndex、offset、pageSize。/)
  await assert.rejects(() => tool.execute({ action: 'result', childId: 'child', description: '新名' }, { agent: ROOT }),
    /action="result" 不接受其他 action 的参数：description/)
  await assert.rejects(() => tool.execute({ action: 'cancel', batchId: 'batch-1', description: '新名' }, { agent: ROOT }),
    /action="cancel" 不接受其他 action 的参数：description；请只传 batchId、reason。/)
  await assert.rejects(() => tool.execute({ action: 'source', description: '新名' }, { agent: ROOT }),
    /action="source" 不接受仅用于 edit 的参数：description。/)
})

test('改名校验失败（如运行中）时不执行后续写配置、换模或预检', async () => {
  const order = []
  const tool = createDelegateStatusTool({
    timeline: createUntouchableTimeline(),
    beforeWriteAndModelEdit: () => { order.push('precheck') },
    async renameDelegate() {
      order.push('rename')
      throw new Error('运行中的子代理不支持修改任务名，请待其结束后编辑。')
    },
    editNextTurn: () => { order.push('write'); return {} },
    switchModel: () => { order.push('switch'); return {} },
  })
  await assert.rejects(
    () => tool.execute({ action: 'edit', childId: 'child', description: '新名', writeScope: ['a.js'], provider: 'p', model: 'm', isolation: 'shared' }, { agent: ROOT }),
    { message: '运行中的子代理不支持修改任务名，请待其结束后编辑。' },
  )
  assert.deepEqual(order, ['rename'])
})

test('timeline.recordRenamed 仅更新 label 与 updatedAt，诊断、状态与交付摘要即时反映新名', () => {
  let tick = 0
  const timeline = createDispatchTimeline({ now: () => ++tick })
  timeline.recordDispatched({ parentId: 'root', childId: 'worker', label: '旧任务', writeScope: ['a.js'], leaseId: 'lease-1', startedAt: 10, activeRoute: { provider: 'p', model: 'm' } })
  timeline.recordDiagnostic({ parentId: 'root', childId: 'worker', lastTurnEndKind: 'error', lastFailureCode: 'RATE_LIMIT', lastFailureStatus: 429, retryCount: 2, fallbackCount: 1, lastRetriedAt: 900, at: 20 })
  timeline.recordEnded({ childId: 'worker', parentId: 'root', stopReason: 'completed', at: 30 })
  const before = timeline.get('root', 'worker')
  assert.equal(timeline.recordRenamed({ parentId: 'root', childId: 'worker', label: '新任务名', at: 1000 }), true)
  const after = timeline.get('root', 'worker')
  assert.equal(after.label, '新任务名')
  assert.equal(after.updatedAt, 1000)
  assert.deepEqual({ ...after, label: before.label, updatedAt: before.updatedAt }, before)
  assert.equal(timeline.queryParent('root').items[0].label, '新任务名')
  const delivery = timeline.queryDelivery('root', { includeCompleted: true, limit: 20 }).items.find((item) => item.childId === 'worker')
  assert.equal(delivery.label, '新任务名')
  assert.equal(delivery.retryCount, 2)
  assert.equal(timeline.recordRenamed({ parentId: 'root', childId: 'missing', label: 'x', at: 1 }), false)
  assert.equal(timeline.recordRenamed({ parentId: 'root', childId: 'worker', label: undefined, at: 1001 }), true)
  assert.equal(timeline.get('root', 'worker').label, null)
})

test('supervise.relabel 就地更新巡检卡片任务名，不重置 deadline、noticesSent 与 startedAt', async () => {
  let clock = 1_000_000
  const deliveries = []
  const warnings = []
  const events = new Map()
  const sup = createSupervisor({
    config: { enabled: true, intervalSeconds: 600, maxNoticesPerChild: 3, unlimited: false, notifyOnNoProgress: false, repeatThreshold: 3, noticeMaxChars: 2000 },
    now: () => clock,
    isParentAlive: () => true,
    isChildAlive: () => true,
    readEvents: (childId) => events.get(childId) ?? [],
    hasPendingNotice: () => false,
    deliver: async (parentId, text, childIds, meta) => { deliveries.push({ parentId, text, childIds: [...childIds], meta }); return 'queued' },
    logger: { info() {}, warn: (message) => warnings.push(message) },
  })
  const call = (seq) => ({ seq, type: 'tool/call', data: { name: 'read', arguments: { path: 'a' } }, time: clock + seq })
  sup.track({ childId: 'c1', parentId: 'p1', label: '旧任务名', startedAt: clock })
  events.set('c1', [call(1)])
  clock += 600_000
  await sup.tick()
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].meta.rows[0].label, '旧任务名')
  const before = sup.exportCursor('c1')
  assert.equal(sup.relabel('c1', '新任务名'), true)
  assert.deepEqual(sup.exportCursor('c1'), before, 'deadline、预算与启动时间保持不变')
  assert.equal(sup.relabel('missing', 'x'), false)
  assert.equal(sup.relabel('c1', ''), false)
  events.get('c1').push(call(2), call(3))
  clock += 600_000
  await sup.tick()
  assert.equal(deliveries.length, 2)
  assert.equal(deliveries[1].meta.rows[0].label, '新任务名')
  assert.match(deliveries[1].text, /第 2\/3 次/)
  assert.equal(sup.exportCursor('c1').startedAt, before.startedAt)
  assert.equal(sup.exportCursor('c1').noticesSent, 2)
  assert.deepEqual(warnings, [])
})

test('retry.relabel 只更新标签，不重置重试计数、窗口起点或路由，并可随导出恢复', async () => {
  let now = 0
  const prompts = []
  const notices = []
  const warnings = []
  const retry = createRetry({
    deliverPrompt: async (parentId, childId, text) => { prompts.push({ parentId, childId, text }) },
    wakeParent: async (parentId, text, childIds) => { notices.push({ parentId, text, childIds }) },
    logger: { warn: (message) => warnings.push(message) },
    now: () => now,
    windowMs: 120000,
    maxRetries: 2,
    resolvePolicy: () => ({ autoRetryEnabled: true, autoRetryMaxAttempts: 2, workerFallbackEnabled: false }),
  })
  assert.equal(retry.track('child-1', { parentId: 'parent-1', label: '旧任务名', activeRoute: { provider: 'p', model: 'm' } }), true)
  const initial = retry.exportChildRecord('child-1').records[0]
  assert.equal(initial.label, '旧任务名')
  assert.equal(retry.relabel('child-1', '新任务名'), true)
  let row = retry.exportChildRecord('child-1').records[0]
  assert.equal(row.label, '新任务名')
  assert.equal(row.retries, initial.retries)
  assert.equal(row.fastFailures, initial.fastFailures)
  assert.equal(row.attemptStartedAt, initial.attemptStartedAt)
  assert.deepEqual(row.activeRoute, { provider: 'p', model: 'm' })
  assert.equal(retry.relabel('missing', 'x'), false)
  assert.equal(retry.relabel('child-1', ''), false)
  assert.equal(retry.exportChildRecord('child-1').records[0].label, '新任务名')

  now = 1000
  assert.equal(await retry.settle('child-1', { stopReason: 'error', output: [] }), 'retry')
  const afterFirstFailure = retry.exportChildRecord('child-1').records[0]
  assert.equal(afterFirstFailure.retries, 1)
  assert.equal(prompts.length, 1)
  assert.equal(retry.relabel('child-1', '重试中的新名'), true)
  row = retry.exportChildRecord('child-1').records[0]
  assert.equal(row.label, '重试中的新名')
  assert.equal(row.retries, 1, '改名不得把已消费的重试次数清零')
  assert.equal(row.attemptStartedAt, afterFirstFailure.attemptStartedAt)
  assert.equal(row.fastFailures, afterFirstFailure.fastFailures)
  assert.deepEqual(row.triedRoutes, afterFirstFailure.triedRoutes)

  const restored = createRetry({ now: () => now, deliverPrompt: async () => {}, wakeParent: async () => 'queued' })
  assert.equal(restored.hydrateState(retry.exportState()).restored, 1)
  assert.equal(restored.exportChildRecord('child-1').records[0].label, '重试中的新名')
  assert.equal(restored.exportChildRecord('child-1').records[0].retries, 1)
  assert.deepEqual(notices, [])
  assert.deepEqual(warnings, [])
})

// ---- 真实插件集成：delegate_status(edit) 改名、运行门禁、状态投影与重启持久化 ----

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
        restrict({ deny }) { restricted.push(deny[0]); return () => {} },
        guard(fn) {
          guards.push(fn)
          let live = true
          return () => { if (!live) return; live = false; const at = guards.indexOf(fn); if (at !== -1) guards.splice(at, 1) }
        },
        register(tool) { registered.push(tool); return () => {} },
      },
    },
  }
  return { agent, restricted, guards, registered }
}

const HOST_TOOLS = [...new Set([...mod.DEFAULT_ALLOWED_TOOLS, 'run_code', 'read', 'write', 'edit', 'glob', 'grep', 'bash', 'pwsh', 'ops_bash', 'ops_read_files', 'subagent', 'list_agents'])]

function fakeCtx({ enabled = true, allowed, agents, sessions, subagents } = {}) {
  const knownNames = HOST_TOOLS
  const registryNames = HOST_TOOLS.filter((name) => name !== 'run_code')
  const state = {
    enabled, allowed, worktreeIsolationEnabled: undefined, deleteWorktreeAfterMerge: undefined, readOnlyEnabled: false,
    allowedExternalCwdRoots: [], mainAgentCollaborationEnabled: false, childReusePolicy: 'adaptive', childIdleTimeoutMinutes: 5,
    delegateInheritContextEnabled: false, workerAgentPreset: '', workerReasoningEffort: '',
    scenarioRoutingEnabled: false, scenarioRoutingEntries: [],
    autoRetryEnabled: true, autoRetryMaxAttempts: 2, workerFallbackEnabled: false, workerFallbackMode: 'manual', workerFallbackRoutes: [],
    superviseIntervalSeconds: 600,
  }
  const tools = []
  const placeholders = new Map()
  const registryEntries = () => registryNames.map((name) => {
    const found = tools.find((tool) => tool.name === name)
    if (found !== undefined) return found
    if (!placeholders.has(name)) placeholders.set(name, { name })
    return placeholders.get(name)
  })
  const registry = { getAll: () => registryEntries(), get: (name) => registryEntries().find((tool) => tool.name === name) }
  const handlers = new Map()
  const handlerOptions = new Map()
  const effects = []
  const logs = { info: [], warn: [] }
  const emitted = []
  const services = new Map()
  const ctx = {
    tools: {
      register(tool) { tools.push(tool); return () => {} },
      names: () => ({ known: new Set(knownNames) }),
      registrations: registry,
      registered: (name) => registry.get(name),
      getAll: (scope, ...args) => ctx.tools.registrations.getAll(scope, ...args),
      get: (name, scope) => ctx.tools.registrations.get(name, scope),
    },
    subagents: subagents ?? {},
    agents: agents ?? { get: () => undefined },
    sessions: sessions ?? { get: () => undefined, flush: async () => true },
    effect(fn) {
      const dispose = fn()
      effects.push({ dispose })
      return () => { if (typeof dispose === 'function') dispose() }
    },
    on(event, handler, options) { handlers.set(event, handler); handlerOptions.set(event, options) },
    provide(name, service) { services.set(name, service); return () => services.delete(name) },
    typert: { register: () => () => {} },
    logger: { info: (message) => logs.info.push(message), warn: (message) => logs.warn.push(message) },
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
    superviseIntervalSeconds: { get: () => state.superviseIntervalSeconds },
    superviseMaxNoticesPerChild: { get: () => 3 },
    superviseUnlimited: { get: () => false },
    superviseNotifyOnNoProgress: { get: () => false },
  }
  return { ctx, config, state, tools, handlers, handlerOptions, effects, logs, emitted, services }
}

function start(options, setup) {
  const harness = fakeCtx(options)
  setup?.(harness)
  mod.apply(harness.ctx, harness.config)
  const created = harness.handlers.get('agent/created')
  assert.equal(typeof created, 'function', 'apply must subscribe to agent/created')
  return { ...harness, created }
}

function toolNamed(harness, name) {
  const tool = harness.tools.find((entry) => entry.name === name)
  assert.ok(tool, name + ' must be registered')
  return tool
}

function temporaryTree(t, prefix) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return fs.realpathSync.native(base)
}

const coldRestartDelay = () => new Promise((resolve) => setTimeout(resolve, 40))

function renameHarness({ state = {} } = {}) {
  const parentId = 'rename-root'
  const childId = 'rename-child'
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
      async startActivation(spec) { specs.push(spec); return { childId } },
      async prompt(request) { prompts.push(request); return { messageId: 'rename-msg-' + prompts.length } },
      async selectModel(...args) { selectCalls.push(args); return { ok: true } },
    },
  }, (harness) => { Object.assign(harness.state, state) })
  return { h, parent, parentId, child, childId, liveAgents, specs, prompts, selectCalls, inbox, exec: { agent: parent.agent, signal: new AbortController().signal } }
}

function storageHarness(t, seed = {}, { subagents, agents } = {}) {
  const harness = fakeCtx({ allowed: ['delegate', 'orchestrate', 'delegate_status'], subagents, agents })
  const opened = []
  const facility = {
    async open(spec) {
      const tables = new Map(Object.keys(spec.tables).map((name) => [name, new Map()]))
      for (const table of ['worktrees', 'delegates', 'leases', 'actions']) {
        if (!spec.tables[table]) continue
        for (const row of seed[table] ?? []) {
          const parsed = spec.tables[table].valueSchema.parse(structuredClone(row))
          const keyField = table === 'worktrees' ? 'id' : table === 'actions' ? 'key' : table === 'leases' ? 'leaseId' : 'childId'
          tables.get(table).set(encodeRecordKey(parsed[keyField]), parsed)
        }
      }
      let global = structuredClone(spec.global?.initial)
      const domain = {
        hasTable(name) { return tables.has(name) },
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
      if (tables.has('delegates')) opened.push(domain)
      return domain
    },
  }
  harness.ctx.get = (name) => name === 'storageDomain' ? facility : harness.services.get(name)
  mod.apply(harness.ctx, harness.config)
  t.after(async () => {
    for (const { dispose } of harness.effects.toReversed()) await dispose?.()
  })
  return { harness: { ...harness, created: harness.handlers.get('agent/created') }, services: harness.services, facility, opened }
}
async function storageRenameHarness(t, { workspace, parentId = 'rename-root', childId = 'rename-child', seed = {} }) {
  const parent = fakeAgent({ id: parentId, header: { cwd: workspace } })
  const child = fakeAgent({ id: childId, depth: 1, header: { parentSession: parentId, rootSessionId: parentId } }).agent
  const inbox = []
  parent.agent.followup = (message) => inbox.push(message)
  child.status = 'idle'
  child.session.id = childId
  const liveAgents = new Map([[parentId, parent.agent], [childId, child]])
  const launches = []
  const prompts = []
  const selectCalls = []
  const subagents = {
    resolveMaxDepth: () => 1,
    capacityOf: () => ({ running: 0, limit: 5 }),
    async startActivation(spec) {
      launches.push(spec)
      return { childId, runId: 'rename-run-' + launches.length }
    },
    async prompt(request) { prompts.push(request); return { messageId: 'rename-msg-' + prompts.length } },
    async selectModel(...args) { selectCalls.push(args); return { ok: true } },
  }
  const { harness: h, services, opened } = storageHarness(t, seed, {
    subagents,
    agents: { get: (id) => liveAgents.get(id), list: () => [...liveAgents.values()] },
  })
  services.set('workingDirectory', { get: () => workspace })
  await coldRestartDelay()
  await h.created({ agent: parent.agent, source: 'create' })
  const exec = { agent: parent.agent, signal: new AbortController().signal }
  return { h, parent, child, parentId, childId, services, opened, launches, prompts, selectCalls, inbox, exec }
}

const rowsOf = (domain, table) => [...domain.table(table).entries()].map(([, value]) => structuredClone(value))

test('真实插件：改名即时投影到 query、summary、getDelegateInfo、治理并持久化，重启后恢复新名', async (t) => {
  const workspace = temporaryTree(t, 'dsh-rename-persist-')
  const parentId = 'rename-persist-root'
  const childId = 'rename-persist-child'
  const first = await storageRenameHarness(t, { workspace, parentId, childId })
  assert.equal(typeof first.h.created, 'function')
  const delegate = toolNamed(first.h, 'delegate')
  const status = toolNamed(first.h, 'delegate_status')
  const started = await delegate.execute({ description: '旧任务名', prompt: 'work', isolation: 'shared', writeScope: ['rename.js'] }, first.exec)
  assert.equal(started.subagentId, childId)
  assert.equal(await first.h.handlers.get('subagent/end')({ id: childId, stopReason: 'completed' }), 'settled')
  const before = await status.execute({ action: 'query', childId }, first.exec)
  assert.equal(before.details.items[0].label, '旧任务名')

  const renamed = await status.execute({ action: 'edit', childId, description: '  重启后仍是新任务名  ' }, first.exec)
  assert.deepEqual(renamed.details, { action: 'edit', label: '重启后仍是新任务名', childId, parentId })
  assert.equal(renamed.content[0].text, '已将 ' + childId + ' 的任务名更新为「重启后仍是新任务名」。请用 send_message 唤醒同一子代理继续任务。')

  const queried = await status.execute({ action: 'query', childId }, first.exec)
  assert.equal(queried.details.items[0].label, '重启后仍是新任务名')
  assert.match(queried.content[0].text, /重启后仍是新任务名/)
  const summary = await status.execute({ action: 'summary', childId }, first.exec)
  assert.equal(summary.details.items[0].label, '重启后仍是新任务名')
  assert.match(summary.content[0].text, /重启后仍是新任务名/)
  const digest = first.services.get('orchestratorDigestSource')
  assert.equal(typeof digest.getDelegateInfo, 'function')
  assert.equal(digest.getDelegateInfo(childId).label, '重启后仍是新任务名')
  const remote = first.services.get('orchestratorSession')
  assert.ok(remote, 'orchestratorSession service must be provided')
  const governance = await remote.getSessionGovernance(parentId)
  assert.equal(governance.children.find((item) => item.childId === childId).label, '重启后仍是新任务名')

  const firstDomain = first.opened[0]
  const durable = rowsOf(firstDomain, 'delegates').find((row) => row.childId === childId)
  assert.equal(durable.label, '重启后仍是新任务名')
  assert.equal(durable.dispatchState, 'ended')
  assert.deepEqual(first.h.logs.warn, [])

  const seed = {}
  for (const table of ['worktrees', 'delegates', 'leases', 'actions']) {
    if (firstDomain.hasTable(table)) seed[table] = rowsOf(firstDomain, table)
  }
  const second = await storageRenameHarness(t, { workspace, parentId, childId, seed })
  const status2 = toolNamed(second.h, 'delegate_status')
  const restoredQuery = await status2.execute({ action: 'query', childId }, second.exec)
  assert.equal(restoredQuery.details.items[0].label, '重启后仍是新任务名')
  const restoredSummary = await status2.execute({ action: 'summary', childId }, second.exec)
  assert.equal(restoredSummary.details.items[0].label, '重启后仍是新任务名')
  assert.equal(second.services.get('orchestratorDigestSource').getDelegateInfo(childId).label, '重启后仍是新任务名')
  const restoredGovernance = await second.services.get('orchestratorSession').getSessionGovernance(parentId)
  assert.equal(restoredGovernance.children.find((item) => item.childId === childId).label, '重启后仍是新任务名')
  assert.equal(rowsOf(second.opened[0], 'delegates').find((row) => row.childId === childId).label, '重启后仍是新任务名')
  assert.deepEqual(second.h.logs.warn, [])
})

test('真实插件：运行中拒绝改名且不产生写域、模型或名称副作用，结束后可改名并唤醒继续', async (t) => {
  const workspace = temporaryTree(t, 'dsh-rename-running-')
  const first = await storageRenameHarness(t, { workspace, parentId: 'rename-gate-root', childId: 'rename-gate-child' })
  const parentId = first.parentId
  const childId = first.childId
  const delegate = toolNamed(first.h, 'delegate')
  const status = toolNamed(first.h, 'delegate_status')
  const started = await delegate.execute({ description: '运行前旧名', prompt: 'work', isolation: 'shared', writeScope: ['base.js'] }, first.exec)
  assert.equal(started.subagentId, childId)
  const running = await status.execute({ action: 'query', childId }, first.exec)
  const before = running.details.items[0]
  assert.equal(before.label, '运行前旧名')
  assert.equal(before.dispatchState, 'running')

  const blocked = '运行中的子代理不支持修改任务名，请待其结束后编辑。'
  await assert.rejects(() => status.execute({ action: 'edit', childId, description: '运行中改名' }, first.exec), { message: blocked })
  await assert.rejects(() => status.execute({
    action: 'edit', childId, description: '运行中改名', writeScope: ['extra.js'], provider: 'fb', model: 'fb-m',
  }, first.exec), { message: blocked })
  const after = (await status.execute({ action: 'query', childId }, first.exec)).details.items[0]
  assert.equal(after.label, '运行前旧名')
  assert.deepEqual(after.writeScope, before.writeScope)
  assert.equal(after.pendingNextTurn, null)
  assert.deepEqual(after.activeRoute, before.activeRoute)
  assert.equal(first.selectCalls.length, 0)
  assert.equal(first.services.get('orchestratorDigestSource').getDelegateInfo(childId).label, '运行前旧名')
  const governance = await first.services.get('orchestratorSession').getSessionGovernance(parentId)
  const governed = governance.children.find((item) => item.childId === childId)
  assert.equal(governed.label, '运行前旧名')
  assert.deepEqual(governed.writeScope, before.writeScope)
  assert.equal(rowsOf(first.opened[0], 'delegates').find((row) => row.childId === childId).label, '运行前旧名')

  assert.equal(await first.h.handlers.get('subagent/end')({ id: childId, stopReason: 'completed' }), 'settled')
  const renamed = await status.execute({ action: 'edit', childId, description: '结束后新名', isolation: 'shared', writeScope: ['next.js'], provider: 'fb', model: 'fb-m', reasoning_effort: 'high' }, first.exec)
  assert.equal(renamed.details.label, '结束后新名')
  assert.deepEqual(renamed.details.activeRoute, { provider: 'fb', model: 'fb-m', reasoningEffort: 'high' })
  assert.deepEqual(renamed.details.pendingNextTurn, { readOnly: false, writeScope: ['next.js'], isolation: 'shared', cwd: workspace, worktreeId: null })
  assert.match(renamed.content[0].text, /结束后新名/)
  assert.match(renamed.content[0].text, /fb\/fb-m/)
  const saved = await status.execute({ action: 'query', childId }, first.exec)
  assert.equal(saved.details.items[0].label, '结束后新名')
  assert.equal(saved.details.items[0].activeRoute.model, 'fb-m')
  assert.deepEqual(saved.details.items[0].pendingNextTurn.writeScope, ['next.js'])
  assert.equal(first.selectCalls.length, 1)

  const receipt = await first.h.handlers.get('tools/execute')(
    { ...first.exec, name: 'send_message', arguments: { agent: childId, message: '继续' } },
    async () => ({ isError: false, value: { messageId: 'wake-after-rename' } }),
  )
  assert.equal(receipt.isError, false)
  assert.equal(receipt.value.messageId, 'wake-after-rename')
  const woken = (await status.execute({ action: 'query', childId }, first.exec)).details.items[0]
  assert.equal(woken.label, '结束后新名')
  assert.equal(woken.dispatchState, 'running')
  assert.equal(woken.activeRoute.model, 'fb-m')
  assert.deepEqual(woken.writeScope, ['next.js'])
  assert.equal(woken.pendingNextTurn, null)
  assert.equal(first.services.get('orchestratorDigestSource').getDelegateInfo(childId).label, '结束后新名')
  const wokenGovernance = await first.services.get('orchestratorSession').getSessionGovernance(parentId)
  assert.equal(wokenGovernance.children.find((item) => item.childId === childId).label, '结束后新名')
  assert.equal(rowsOf(first.opened[0], 'delegates').find((row) => row.childId === childId).label, '结束后新名')
  await assert.rejects(() => status.execute({ action: 'edit', childId, description: '唤醒中再改名' }, first.exec), { message: blocked })
  assert.equal((await status.execute({ action: 'query', childId }, first.exec)).details.items[0].label, '结束后新名')
  assert.deepEqual(first.h.logs.warn, [])
})
