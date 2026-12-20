import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  MAX_FALLBACK_ROUTES,
  MAX_SCENARIO_ROUTING_ENTRIES,
  WORKSPACE_MODEL_FILE,
  WORKSPACE_MODEL_MARKER_RE,
  createWorkspaceModelRouting,
  createWorkspaceRoutingReader,
  formatScenarioRoutingPrompt,
  formatWorkspaceModelFile,
  formatWorkspaceRoutingPrompt,
  isScenarioEntryEnabled,
  migrateLegacyScenarioSwitch,
  parseFallbackRoute,
  parseFallbackRoutes,
  parseScenarioRoutingEntries,
  parseWorkspaceModelFile,
  parseWorkspaceRoutingConfig,
  parseWorkspaceRoutingEntry,
  parseWorkspaceRoutingResult,
  resolveBoundFallbackChain,
  resolveSessionWorkspaceRoot,
  sanitizeFallbackRoutes,
  sanitizeScenarioRoutingEntries,
} from '../lib/workspace-model-routing.js'

const entry = { scenario: '代码审查', provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' }
const config = { enabled: true, entries: [entry] }
const session = (id, cwd, header = {}) => ({ id, header: { cwd, ...header } })
const agent = (id, cwd, header) => ({ id, session: session(id, cwd, header) })
const newError = (code) => Object.assign(new Error(code), { code })

async function workspace(t) {
  const cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'orchestrator-routing-'))
  t.after(() => fs.promises.rm(cwd, { recursive: true, force: true }))
  return fs.promises.realpath(cwd)
}

function routeResult(sessionId, workspaceRoot = '', { enabled = false, entries = [], fileExists = false } = {}) {
  return { sessionId, available: workspaceRoot !== '', workspaceRoot, fileName: WORKSPACE_MODEL_FILE,
    fileExists, enabled, entries }
}

test('Markdown 往返保留各列的管道符、反斜线和可选推理强度', () => {
  const mixed = {
    enabled: true,
    entries: [
      { scenario: ' 审查 | 验证 ', provider: 'p|q', model: 'm\\|`1', reasoningEffort: ' high|auto ' },
      { scenario: '调研\r\n文档', provider: ' p ', model: ' `edge` ', reasoningEffort: ' ' },
      entry,
    ],
  }
  const text = formatWorkspaceModelFile(mixed)
  assert.equal(text.split('\n')[0], '<!-- dsh-orchestrator-model: enabled=true -->')
  assert.equal(WORKSPACE_MODEL_MARKER_RE.exec(text)?.[1], 'true')
  assert.ok(text.includes('# 工作区级模型指定（dsh-orchestrator）'))
  assert.ok(text.includes('| 使用场景 | provider | model | reasoning_effort |'))
  assert.ok(text.includes('审查 \\| 验证 | `p\\|q`'))
  assert.ok(text.includes('| - |'))
  assert.deepEqual(parseWorkspaceModelFile(text), parseWorkspaceRoutingConfig(mixed))
  assert.equal(parseWorkspaceModelFile(text).entries[1].scenario, '调研文档')
  const empty = { enabled: false, entries: [] }
  assert.deepEqual(parseWorkspaceModelFile(formatWorkspaceModelFile(empty)), empty)
})

test('手写无标记表格默认启用，跳过表头、分隔行和不完整行', () => {
  const manual = [
    '# 模型', '',
    '| 任务 | 提供方 | 模型 | 强度 |',
    '| :--- | ---: | :---: | --- |',
    '| 调研 \\| 分析 | `p` | `m` | `-` |',
    '| 实现 | p2 | m2 |',
    '| 缺提供方 |  | model | high |',
    '| 缺模型 | provider | | high |',
    '| | provider | model | high |',
    '| 无效 | 截断 |',
  ].join('\r\n')
  const expected = [
    { scenario: '调研 | 分析', provider: 'p', model: 'm' },
    { scenario: '实现', provider: 'p2', model: 'm2' },
  ]
  assert.deepEqual(parseWorkspaceModelFile(manual), { enabled: true, entries: expected })
  const marker = '\uFEFF<!-- dsh-orchestrator-model: enabled=false -->\r\n'
  assert.deepEqual(parseWorkspaceModelFile(marker + manual), { enabled: false, entries: expected })
})

test('严格编解码器检查精确字段、对象类型和条目上限', () => {
  const invalidEntries = [
    null, [], { ...entry, extra: true }, { ...entry, [Symbol('extra')]: true },
    { ...entry, scenario: ' \n ' }, { ...entry, provider: 1 }, { ...entry, model: '' },
    { ...entry, reasoningEffort: undefined }, Object.create(entry),
  ]
  for (const value of invalidEntries) assert.throws(() => parseWorkspaceRoutingEntry(value), TypeError)
  assert.deepEqual(parseWorkspaceRoutingEntry({ ...entry, reasoningEffort: '  ' }), {
    scenario: '代码审查', provider: 'provider-a', model: 'model-a',
  })
  for (const value of [
    null, [], { ...config, extra: true }, { ...config, enabled: 'true' }, { enabled: true },
    { ...config, entries: {} }, { ...config, entries: Array(1) },
    { ...config, entries: Array(65).fill(entry) }, Object.create(config),
  ]) assert.throws(() => parseWorkspaceRoutingConfig(value), TypeError)
  const state = routeResult('A', '/root', { ...config, fileExists: true })
  const unavailable = { ok: false, error: { code: 'WORKSPACE_UNAVAILABLE', message: 'missing' } }
  assert.deepEqual(parseWorkspaceRoutingResult(state), state)
  assert.deepEqual(parseWorkspaceRoutingResult(unavailable), unavailable)
  for (const value of [
    { ...state, sessionId: '' }, { ...state, available: 0 }, { ...state, fileName: 'AGENTS.md' },
    { ...state, workspaceRoot: null }, { ...state, entries: [null] }, { ...state, extra: 'x' },
    { ...unavailable, error: { code: 'e', message: '' } }, { ...unavailable, extra: true },
  ]) assert.throws(() => parseWorkspaceRoutingResult(value), TypeError)
})

test('提示词列出适用参数、用户优先级和默认路由', () => {
  assert.equal(formatWorkspaceRoutingPrompt(undefined), '')
  assert.equal(formatWorkspaceRoutingPrompt({ ...config, enabled: false }), '')
  assert.equal(formatWorkspaceRoutingPrompt({ ...config, entries: [] }), '')
  const prompt = formatWorkspaceRoutingPrompt(config)
  assert.match(prompt, /主代理按情形表.*各 stage.*主动换模同理/)
  assert.match(prompt, /当前用户消息显式指定的模型优先/)
  assert.match(prompt, /无匹配场景时，省略路由参数/)
  assert.match(prompt, /代码审查 \| `provider-a` \| `model-a` \| `high`/)
})

test('自定义情形路由严格校验数组与 64 项上限并返回独立规范化副本', () => {
  assert.equal(MAX_SCENARIO_ROUTING_ENTRIES, 64)
  const input = [
    { scenario: ' 调研\r\n文档 ', provider: ' p ', model: ' m ', reasoningEffort: ' high ' },
    { ...entry, reasoningEffort: ' ' },
  ]
  const expected = [
    { scenario: '调研文档', provider: 'p', model: 'm', reasoningEffort: 'high' },
    { scenario: entry.scenario, provider: entry.provider, model: entry.model },
  ]
  const parsed = parseScenarioRoutingEntries(input)
  assert.deepEqual(parsed, expected)
  assert.notEqual(parsed, input)
  assert.notEqual(parsed[0], input[0])
  input[0].model = 'changed'
  assert.deepEqual(parsed, expected)
  assert.deepEqual(parseScenarioRoutingEntries([]), [])
  assert.equal(parseScenarioRoutingEntries(Array(64).fill(entry)).length, 64)
  for (const value of [
    undefined, null, {}, '[]', Array(65).fill(entry), Array(1), [null],
    [{ ...entry, scenario: '' }], [{ ...entry, provider: 1 }],
    [{ ...entry, reasoningEffort: undefined }], [{ ...entry, extra: true }],
  ]) assert.throws(() => parseScenarioRoutingEntries(value), TypeError)
})

test('全局情形路由容错读取跳过损坏条目并只保留前 64 条合法记录', () => {
  for (const value of [undefined, null, {}, '[]', 1]) {
    assert.deepEqual(sanitizeScenarioRoutingEntries(value), [])
  }
  const valid = Array.from({ length: 65 }, (_, index) => ({
    ...entry, scenario: `场景${index}`, reasoningEffort: ' ',
  }))
  const input = [null, {}, { ...entry, provider: '' }, valid[0], ...Array(2), ...valid.slice(1)]
  const expected = valid.slice(0, 64).map(({ scenario, provider, model }) => ({ scenario, provider, model }))
  const sanitized = sanitizeScenarioRoutingEntries(input)
  assert.deepEqual(sanitized, expected)
  assert.notEqual(sanitized[0], valid[0])
  assert.deepEqual(sanitizeScenarioRoutingEntries([{ ...entry, reasoningEffort: ' high ' }]), [entry])
  assert.equal(valid[0].reasoningEffort, ' ', '容错读取不改写 profile')
})

test('自定义情形提示词按精确开关注入并复用工作区表格的转义规则', () => {
  for (const state of [
    undefined, null, {}, { ...config, enabled: false }, { ...config, enabled: 1 },
    { enabled: true }, { ...config, entries: null }, { ...config, entries: {} },
    { ...config, entries: [] },
  ]) assert.equal(formatScenarioRoutingPrompt(state), '')
  assert.equal(formatScenarioRoutingPrompt(config), [
    '子代理自定义情形模型指定（dsh-orchestrator）', '',
    '主代理按情形表为 delegate、orchestrate 和各 stage 选择 provider 和 model。主动换模同理。表中列出 reasoning_effort 时一并填入。',
    '当前用户消息显式指定的模型优先于本表。无匹配场景时，省略路由参数，使用默认子代理配置。', '',
    '| 使用场景 | provider | model | reasoning_effort |',
    '| --- | --- | --- | --- |',
    '| 代码审查 | `provider-a` | `model-a` | `high` |',
  ].join('\n'))
  const mixed = parseWorkspaceRoutingConfig({ enabled: true, entries: [
    { scenario: '审查 | 验证', provider: 'p|q', model: 'm\\|`1', reasoningEffort: 'high|auto' },
    { scenario: '默认', provider: 'p', model: 'm' },
  ] })
  const tableOf = (prompt) => prompt.slice(prompt.indexOf('| 使用场景 |'))
  assert.equal(tableOf(formatScenarioRoutingPrompt(mixed)), tableOf(formatWorkspaceRoutingPrompt(mixed)))
})

test('同步提示词使用文件元数据缓存，并刷新外部写入和删除', async (t) => {
  const cwd = await workspace(t)
  const filename = path.join(cwd, WORKSPACE_MODEL_FILE)
  const { readFileSync } = fs
  const reads = t.mock.method(fs, 'readFileSync', (...args) => readFileSync(...args))
  const readPrompt = createWorkspaceRoutingReader()
  assert.equal(readPrompt(undefined), '')
  assert.equal(readPrompt(filename), '')
  assert.equal(readPrompt(cwd), '')
  assert.equal(reads.mock.callCount(), 0)
  await fs.promises.writeFile(filename, formatWorkspaceModelFile(config))
  assert.match(readPrompt(cwd), /model-a/)
  assert.match(readPrompt(cwd), /model-a/)
  assert.equal(reads.mock.callCount(), 1)
  const updated = { ...config, entries: [{ ...entry, model: 'model-b' }] }
  await fs.promises.writeFile(filename, formatWorkspaceModelFile(updated))
  const now = new Date()
  await fs.promises.utimes(filename, now, new Date(now.getTime() + 2000))
  assert.match(readPrompt(cwd), /model-b/)
  assert.equal(reads.mock.callCount(), 2)
  await fs.promises.unlink(filename)
  assert.equal(readPrompt(cwd), '')
  await fs.promises.mkdir(filename)
  assert.equal(readPrompt(cwd), '')
})

test('先找代理，再找会话与历史查询，子代理优先采用根会话的工作区', async (t) => {
  const root = await workspace(t)
  const child = await workspace(t)
  const closed = []
  const ctx = {
    agents: new Map([
      ['live', agent('live', root)],
      ['child', agent('child', child, { delegationDepth: 1, rootSessionId: 'live' })],
      ['fork', agent('fork', child, { delegationDepth: 0, parentSession: 'live' })],
      ['invalid-live', agent('invalid-live', path.join(root, 'missing'))],
    ]),
    sessions: {
      async get(id) {
        if (id === 'live') return session(id, child)
        if (id === 'session' || id === 'invalid-live') return session(id, root)
        if (id === 'cold-child') return session(id, child, { delegationDepth: 1, rootSessionId: 'observe' })
        return undefined
      },
    },
    get(name) {
      if (name !== 'sessionQuery') return undefined
      return {
        async observeSession(id) {
          if (id !== 'observe') throw newError('SESSION_QUERY_SESSION_NOT_FOUND')
          return { header: { cwd: root }, [Symbol.dispose]() { closed.push(id) } }
        },
        readSession: (id) => id === 'read' ? session(id, root) : undefined,
        inspectSession: (id, inspect) => id === 'inspect' ? inspect(session(id, root)) : undefined,
      }
    },
  }
  for (const id of ['live', 'child', 'session', 'invalid-live', 'observe', 'read', 'inspect', 'cold-child']) {
    assert.equal(await resolveSessionWorkspaceRoot(ctx, id), root, id)
  }
  assert.deepEqual(closed, ['observe', 'observe'])
  assert.equal(await resolveSessionWorkspaceRoot(ctx, 'fork'), child)
  assert.equal(await resolveSessionWorkspaceRoot(ctx, 'missing'), undefined)
  const file = path.join(root, 'plain-file')
  await fs.promises.writeFile(file, '')
  const invalid = { sessions: new Map([
    ['file', session('file', file)], ['blank', session('blank', '  ')],
    ['missing', session('missing', path.join(root, 'missing'))],
  ]) }
  const routing = createWorkspaceModelRouting({ ctx: invalid })
  for (const id of ['file', 'blank', 'missing']) {
    assert.equal(await resolveSessionWorkspaceRoot(invalid, id), undefined)
    assert.deepEqual(await routing.get(id), routeResult(id))
    assert.equal((await routing.set(id, config)).error.code, 'WORKSPACE_UNAVAILABLE')
  }
})

test('控制器开关、写入和提示词跟随同一工作区文件', async (t) => {
  const cwd = await workspace(t)
  const filename = path.join(cwd, WORKSPACE_MODEL_FILE)
  const root = agent('A', cwd)
  const ctx = { agents: new Map([['A', root], ['B', agent('B', cwd)]]) }
  const routing = createWorkspaceModelRouting({ ctx })
  const disabled = { ...config, enabled: false }
  assert.deepEqual(await routing.get('A'), routeResult('A', cwd))
  assert.deepEqual(await routing.set('A', disabled), routeResult('A', cwd))
  await assert.rejects(fs.promises.stat(filename), { code: 'ENOENT' })
  assert.deepEqual(await routing.set('A', config), routeResult('A', cwd, { ...config, fileExists: true }))
  assert.deepEqual(await routing.get('B'), routeResult('B', cwd, { ...config, fileExists: true }))
  assert.match(await fs.promises.readFile(filename, 'utf8'), /enabled=true/)
  assert.match(routing.promptForAgent(root), /代码审查/)
  assert.deepEqual(await routing.set('A', disabled), routeResult('A', cwd, { ...disabled, fileExists: true }))
  assert.deepEqual(await routing.get('A'), routeResult('A', cwd, { ...disabled, fileExists: true }))
  assert.match(await fs.promises.readFile(filename, 'utf8'), /enabled=false/)
  assert.equal(routing.promptForAgent(root), '')
  assert.deepEqual(await routing.set('A', config), routeResult('A', cwd, { ...config, fileExists: true }))
  assert.match(routing.promptForAgent(root), /代码审查/)
  assert.equal((await routing.get(' ')).error.code, 'INVALID_ARGUMENT')
  assert.equal((await routing.set('', config)).error.code, 'INVALID_ARGUMENT')
  assert.equal((await routing.set('A', { ...config, extra: true })).error.code, 'INVALID_ARGUMENT')
})

test('相同规范化工作区的并发写入串行替换并清理临时文件', async (t) => {
  const cwd = await workspace(t)
  const otherSpelling = cwd + path.sep + '.'
  const routing = createWorkspaceModelRouting({ ctx: {
    agents: new Map([['A', agent('A', cwd)], ['B', agent('B', otherSpelling)]]),
  } })
  const { rename } = fs.promises
  let current = 0
  let maxCurrent = 0
  t.mock.method(fs.promises, 'rename', async (...args) => {
    current += 1
    maxCurrent = Math.max(maxCurrent, current)
    try {
      await new Promise((resolve) => setImmediate(resolve))
      await rename(...args)
    } finally {
      current -= 1
    }
  })
  const configs = Array.from({ length: 8 }, (_, index) => ({
    enabled: true, entries: [{ ...entry, model: 'm-' + index }],
  }))
  const results = await Promise.all(configs.map((next, index) => routing.set(index % 2 ? 'B' : 'A', next)))
  assert.deepEqual(results.map(({ entries }) => entries), configs.map(({ entries }) => entries))
  assert.equal(maxCurrent, 1)
  const currentState = await routing.get('A')
  assert.ok(configs.some(({ entries }) => entries[0].model === currentState.entries[0].model))
  assert.deepEqual(await fs.promises.readdir(cwd), [WORKSPACE_MODEL_FILE])
})

test('替换失败保留原内容，清理临时文件且允许后续写入', async (t) => {
  const cwd = await workspace(t)
  const root = agent('A', cwd)
  const routing = createWorkspaceModelRouting({ ctx: { agents: new Map([['A', root]]) } })
  const prior = await routing.set('A', config)
  const newer = { ...config, entries: [{ ...entry, model: 'next' }] }
  let code = 'EPERM'
  const rename = t.mock.method(fs.promises, 'rename', async () => { throw newError(code) })
  for (const failureCode of ['EPERM', 'EEXIST']) {
    code = failureCode
    assert.equal((await routing.set('A', newer)).error.code, 'WORKSPACE_WRITE_FAILED')
    assert.deepEqual(await routing.get('A'), prior)
    assert.deepEqual(await fs.promises.readdir(cwd), [WORKSPACE_MODEL_FILE])
  }
  rename.mock.restore()
  assert.deepEqual((await routing.set('A', newer)).entries, newer.entries)
})

async function loadPlugin() {
  const chain = `
    function chain() {
      const node = {}
      for (const method of ['default', 'volatile', 'min', 'max', 'step', 'description', 'describe']) {
        node[method] = () => node
      }
      return node
    }
    export default { boolean: chain, string: chain, number: chain, array: chain, object: chain }
  `
  const stubs = {
    '@deepseek-ai/schemastery': chain,
    '@deepseek-ai/dsh-tools': 'export function defineTool(spec) { return spec }',
  }
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (Object.hasOwn(stubs, specifier)) {
        return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
  try {
    return await import('../lib/index.js')
  } finally {
    hooks.deregister()
  }
}

test('插件从跨工作区全局配置及会话覆盖注入情形表，忽略旧磁盘提示词', async (t) => {
  const cwd = await workspace(t)
  const otherCwd = await workspace(t)
  const filename = path.join(cwd, WORKSPACE_MODEL_FILE)
  await fs.promises.writeFile(filename, formatWorkspaceModelFile(config))
  const { apply } = await loadPlugin()
  const root = agent('root', cwd)
  const other = agent('other', otherCwd)
  const child = agent('child', cwd, { delegationDepth: 1, rootSessionId: 'root' })
  const contexts = new Map()
  const cleanup = []
  let enabled = true
  let remote
  let toolNames = ['delegate', 'orchestrate']
  const options = {
    enabled: { get: () => enabled }, scenarioRoutingEnabled: false, scenarioRoutingEntries: [entry],
  }
  const ctx = {
    get(name) { return this[name] },
    agents: new Map([['root', root], ['other', other], ['child', child]]),
    sessions: new Map([[root.id, root.session], [other.id, other.session]]),
    sessionProjections: {},
    subagents: {},
    logger: { warn() {}, info() {} },
    tools: {
      register: () => () => {},
      getAll: () => toolNames.map((name) => ({ name })),
    },
    provide(name, service) {
      assert.equal(name, 'orchestratorSession')
      remote = service
      return () => { remote = undefined }
    },
    typert: { register: () => () => {} },
    storageDomain: {
      async open(spec) {
        const tables = new Map(Object.keys(spec.tables).map((name) => [name, new Map()]))
        let global = spec.global?.initial
        return {
          table(name) {
            const rows = tables.get(name)
            return {
              entries: () => rows.entries(),
              async put(key, value) { rows.set(key, value) },
              async delete(key) { return rows.delete(key) },
              async deleteMany(keys) { for (const key of keys) rows.delete(key) },
            }
          },
          global: { get: () => global, async set(value) { global = value } },
          async close() {},
        }
      },
    },
    effect(setup) { cleanup.push(setup()) },
    on() {},
    systemPrompt: {
      getContextOrder(name) {
        assert.equal(name, 'SUBAGENT_DELEGATION')
        return 12
      },
      context(block) {
        contexts.set(block.name, block)
        return () => contexts.delete(block.name)
      },
    },
  }
  t.after(async () => { for (const dispose of cleanup.reverse()) await dispose() })
  apply(ctx, options)
  assert.equal(contexts.has('orchestrator:workspace-model-routing'), false)
  const routing = contexts.get('orchestrator:scenario-model-routing')
  const base = contexts.get('orchestrator:root-dispatch-rule')
  assert.equal(routing.order, 12)
  assert.equal(routing.interpolate, false)
  const shared = base.text({ agent: root })
  assert.match(shared, /情形路由表.*provider\/model 成对/)
  const ptc = { agent: root, declarations: [{ name: 'run_code' }] }
  assert.equal(base.text({ agent: root, toolStep: ptc }), shared)
  assert.equal(base.text({ agent: root, toolStep: { ...ptc, agent: other } }), shared, '不借用其他代理的步骤')
  assert.equal(base.text({ agent: child, toolStep: ptc }), '', '子代理不接收根规则')
  assert.equal(routing.text({ agent: root }), '', '关闭情形开关时不读取旧工作区文件')
  options.scenarioRoutingEnabled = true
  assert.match(routing.text({ agent: root }), /代码审查 \| `provider-a` \| `model-a`/)
  assert.equal(routing.text({ agent: root }), routing.text({ agent: other }))
  toolNames = []
  assert.equal(base.text({ agent: root }), shared)
  const native = { agent: root, declarations: [{ name: 'delegate' }] }
  assert.equal(base.text({ agent: root, toolStep: native }), shared, '步骤快照不重复或撤销共享规则')
  ctx.tools.getAll = (scope) => scope === root ? native.declarations : []
  assert.equal(base.text({ agent: root }), shared, '没有步骤快照时规则仍稳定')
  assert.equal(routing.text({ agent: child }), '')
  assert.equal(routing.text({}), '')

  const before = await remote.get(root.id)
  const scoped = await remote.setConfig(root.id, {
    scenarioRoutingEnabled: true,
    scenarioRoutingEntries: [{ ...entry, scenario: '当前会话', model: 'session-model' }],
  }, before.revision)
  assert.equal(scoped.enabled, true)
  options.scenarioRoutingEntries = [{ ...entry, model: 'global-model' }]
  assert.match(routing.text({ agent: root }), /session-model/)
  assert.doesNotMatch(routing.text({ agent: root }), /global-model/)
  assert.match(routing.text({ agent: other }), /global-model/)
  options.scenarioRoutingEnabled = false
  assert.match(routing.text({ agent: root }), /session-model/)
  assert.equal(routing.text({ agent: other }), '')
  const cleared = await remote.clear(root.id, scoped.revision)
  assert.equal(cleared.enabled, false)
  assert.equal(routing.text({ agent: root }), '')
  options.scenarioRoutingEnabled = true
  assert.match(routing.text({ agent: root }), /global-model/)
  assert.doesNotMatch(routing.text({ agent: root }), /model-a/)

  options.scenarioRoutingEntries = [null, {}, { ...entry, model: 'valid-profile-model', reasoningEffort: ' ' }]
  assert.match(routing.text({ agent: root }), /valid-profile-model/)
  for (const damaged of [null, 'not an array', {}]) {
    options.scenarioRoutingEntries = damaged
    assert.equal(routing.text({ agent: root }), '')
  }
  options.scenarioRoutingEntries = [entry]
  enabled = false
  assert.equal(routing.text({ agent: root }), '')
})

test('scenario routing parses optional agentPreset and conditionally renders the 5th column', () => {
  assert.deepEqual(
    parseWorkspaceRoutingEntry({ ...entry, agentPreset: ' worker-ptc ' }),
    { ...entry, agentPreset: 'worker-ptc' },
  )
  assert.deepEqual(
    parseWorkspaceRoutingEntry({ ...entry, agentPreset: '  __inherit__  ' }),
    { ...entry, agentPreset: '__inherit__' },
  )
  assert.deepEqual(
    parseWorkspaceRoutingEntry({ ...entry, agentPreset: '   ' }),
    entry,
  )
  assert.throws(() => parseWorkspaceRoutingEntry({ ...entry, agentPreset: 123 }), TypeError)
  assert.throws(() => parseWorkspaceRoutingEntry({ ...entry, agentPreset: null }), TypeError)
  const tagged = parseWorkspaceRoutingEntry({ ...entry, scenarioLabel: ' UI only ' })
  assert.equal(tagged.scenarioLabel, 'UI only')
  assert.equal(formatScenarioRoutingPrompt({ enabled: true, entries: [tagged] }),
    formatScenarioRoutingPrompt({ enabled: true, entries: [entry] }))

  // All entries without agentPreset keep the exact 4-column table and guidance
  const withoutPreset = formatScenarioRoutingPrompt({
    enabled: true,
    entries: [
      { scenario: '审查', provider: 'p1', model: 'm1', reasoningEffort: 'high' },
      { scenario: '默认', provider: 'p2', model: 'm2' },
    ],
  })
  assert.equal(withoutPreset.includes('agent_preset'), false)
  assert.ok(withoutPreset.includes('| 使用场景 | provider | model | reasoning_effort |'))

  // Any entry with non-empty agentPreset adds the agent_preset column and guidance
  const withPreset = formatScenarioRoutingPrompt({
    enabled: true,
    entries: [
      { scenario: '便宜批量', provider: 'p1', model: 'm1', reasoningEffort: 'max', agentPreset: 'worker-ptc' },
      { scenario: '测试验收', provider: 'p2', model: 'm2', reasoningEffort: 'xhigh', agentPreset: '__inherit__' },
      { scenario: '常规开发', provider: 'p3', model: 'm3' },
    ],
  })
  assert.equal(withPreset, [
    '子代理自定义情形模型指定（dsh-orchestrator）',
    '',
    '主代理按情形表为 delegate、orchestrate 和各 stage 选择 provider 和 model。主动换模同理。表中列出 reasoning_effort 时一并填入。表中列出 agent_preset 时一并填入对应层的 agent_preset 参数。',
    '当前用户消息显式指定的模型优先于本表。无匹配场景时，省略路由参数，使用默认子代理配置。',
    '',
    '| 使用场景 | provider | model | reasoning_effort | agent_preset |',
    '| --- | --- | --- | --- | --- |',
    '| 便宜批量 | `p1` | `m1` | `max` | `worker-ptc` |',
    '| 测试验收 | `p2` | `m2` | `xhigh` | `inherit` |',
    '| 常规开发 | `p3` | `m3` | - | - |',
  ].join('\n'))

  // 5-column Markdown file round-trip preserves concrete presets, __inherit__, and omitted cells
  const fileConfig = {
    enabled: true,
    entries: [
      { scenario: '便宜批量', provider: 'p1', model: 'm1', reasoningEffort: 'max', agentPreset: 'worker-ptc' },
      { scenario: '强继承', provider: 'p2', model: 'm2', agentPreset: '__inherit__' },
      { scenario: '默认跟随', provider: 'p3', model: 'm3' },
    ],
  }
  const md = formatWorkspaceModelFile(fileConfig)
  assert.ok(md.includes('| 使用场景 | provider | model | reasoning_effort | agent_preset |'))
  assert.deepEqual(parseWorkspaceModelFile(md), fileConfig)

  // sanitizeScenarioRoutingEntries preserves valid agentPreset and skips invalid ones
  assert.deepEqual(
    sanitizeScenarioRoutingEntries([
      { ...entry, agentPreset: ' ptc ' },
      { ...entry, agentPreset: 123 },
      { ...entry, agentPreset: '__inherit__' },
    ]),
    [
      { ...entry, agentPreset: 'ptc' },
      { ...entry, agentPreset: '__inherit__' },
    ],
  )
})
test('resolveSessionWorkspaceRoot 优先实时 workingDirectory.get，空值回退旧 header 并支持注入', async (t) => {
  const stale = await workspace(t)
  const live = await workspace(t)
  const liveAgent = agent('live-agent', stale)
  const blankAgent = agent('blank-agent', stale)
  const seen = []
  const service = {
    get(value) {
      seen.push(value)
      if (value === liveAgent.session) return '  ' + live + '  '
      if (value === blankAgent.session) return '   '
      return undefined
    },
  }
  const ctx = {
    agents: new Map([['live-agent', liveAgent], ['blank-agent', blankAgent]]),
    get(name) {
      if (name === 'workingDirectory') return service
      return undefined
    },
  }
  assert.equal(await resolveSessionWorkspaceRoot(ctx, 'live-agent'), live)
  assert.equal(await resolveSessionWorkspaceRoot(ctx, 'blank-agent'), stale)
  assert.ok(seen.includes(liveAgent.session))
  const injectedRoot = await workspace(t)
  const only = { agents: new Map([['only', agent('only', stale)]]) }
  assert.equal(await resolveSessionWorkspaceRoot(only, 'only', { get: () => injectedRoot }), injectedRoot)
  const viaProperty = await workspace(t)
  assert.equal(await resolveSessionWorkspaceRoot({
    agents: only.agents,
    workspaceDirectory: { get: () => viaProperty },
  }, 'only'), viaProperty)
})

test('控制器 promptForAgent、get、set 透传实时 workingDirectory 并兼容 ctx.get 注入', async (t) => {
  const stale = await workspace(t)
  const live = await workspace(t)
  const liveAgent = agent('live', stale)
  const blankAgent = agent('fallback', stale)
  const service = {
    get(value) {
      if (value === liveAgent.session) return '  ' + live + '  '
      return '   '
    },
  }
  const ctx = { agents: new Map([['live', liveAgent], ['fallback', blankAgent]]) }
  const routing = createWorkspaceModelRouting({ ctx, workingDirectory: service })
  await fs.promises.writeFile(path.join(live, WORKSPACE_MODEL_FILE), formatWorkspaceModelFile(config))
  const staleConfig = { ...config, entries: [{ ...entry, model: 'stale-model' }] }
  await fs.promises.writeFile(path.join(stale, WORKSPACE_MODEL_FILE), formatWorkspaceModelFile(staleConfig))
  assert.match(routing.promptForAgent(liveAgent), /model-a/)
  assert.match(routing.promptForAgent(blankAgent), /stale-model/)
  assert.match(routing.promptForAgent(liveAgent, { get: () => stale }), /stale-model/)
  assert.deepEqual(await routing.get('live'),
    routeResult('live', live, { ...config, fileExists: true }))
  assert.deepEqual(await routing.get('fallback'),
    routeResult('fallback', stale, { ...staleConfig, fileExists: true }))
  const updated = { ...config, enabled: false }
  assert.deepEqual(await routing.set('live', updated),
    routeResult('live', live, { ...updated, fileExists: true }))
  assert.match(await fs.promises.readFile(path.join(live, WORKSPACE_MODEL_FILE), 'utf8'), /enabled=false/)

  const ctxLive = await workspace(t)
  await fs.promises.writeFile(path.join(ctxLive, WORKSPACE_MODEL_FILE), formatWorkspaceModelFile(config))
  const viaCtx = createWorkspaceModelRouting({ ctx: {
    agents: new Map([['live', liveAgent]]),
    get(name) {
      return name === 'workingDirectory' ? { get: () => ctxLive } : undefined
    },
  } })
  assert.match(viaCtx.promptForAgent(liveAgent), /model-a/)
  assert.deepEqual(await viaCtx.get('live'), routeResult('live', ctxLive, { ...config, fileExists: true }))
})

test('回退路由严格校验，只保留 provider/model/reasoningEffort 并规范化', () => {
  assert.equal(MAX_FALLBACK_ROUTES, 16)
  const input = { provider: ' p ', model: ' m ', reasoningEffort: ' High ', extra: true }
  assert.deepEqual(parseFallbackRoute({ provider: ' p ', model: ' m ', reasoningEffort: ' High ' }),
    { provider: 'p', model: 'm', reasoningEffort: 'High' })
  assert.deepEqual(parseFallbackRoute({ provider: 'p', model: 'm', reasoningEffort: 'off' }), { provider: 'p', model: 'm' })
  assert.deepEqual(parseFallbackRoute({ provider: 'p', model: 'm', reasoningEffort: ' OFF ' }), { provider: 'p', model: 'm' })
  assert.deepEqual(parseFallbackRoute({ provider: 'p', model: 'm', reasoningEffort: '  ' }), { provider: 'p', model: 'm' })
  assert.deepEqual(parseFallbackRoute({ provider: 'p', model: 'm', reasoningEffort: undefined }), { provider: 'p', model: 'm' })
  assert.equal(input.extra, true)
  for (const bad of [null, [], {}, { provider: 'p' }, { provider: ' ', model: 'm' }, { provider: 'p', model: '' },
    { ...input }, { provider: 'p', model: 'm', reasoningEffort: null },
    { provider: 'p', model: 'm', reasoningEffort: 1 }, Object.create({ provider: 'p', model: 'm' })]) {
    assert.throws(() => parseFallbackRoute(bad), TypeError, JSON.stringify(bad))
  }
  assert.deepEqual(parseFallbackRoutes([]), [])
  const sixteen = Array.from({ length: 16 }, (_, i) => ({ provider: ' p ', model: ` m${i} ` }))
  assert.equal(parseFallbackRoutes(sixteen).length, 16)
  assert.equal(parseFallbackRoutes(sixteen)[15].model, 'm15')
  for (const bad of [null, {}, 'x', sixteen.concat(sixteen[0])]) assert.throws(() => parseFallbackRoutes(bad), TypeError)
  assert.throws(() => parseFallbackRoutes([{ provider: 'p', model: '' }], 'chain'), /chain\[0\]\.model/)
})

test('容错回退链跳过损坏条目并在 16 条上限处停止', () => {
  assert.deepEqual(sanitizeFallbackRoutes(undefined), [])
  assert.deepEqual(sanitizeFallbackRoutes({ provider: 'p', model: 'm' }), [])
  const mixed = []
  for (let i = 0; i < 20; i += 1) mixed.push(null, { provider: 'p', model: `m${i}`, reasoningEffort: i === 0 ? 'off' : ' low ' })
  const routes = sanitizeFallbackRoutes(mixed)
  assert.equal(routes.length, 16)
  assert.deepEqual(routes[0], { provider: 'p', model: 'm0' })
  assert.deepEqual(routes[15], { provider: 'p', model: 'm15', reasoningEffort: 'low' })
})

test('单条路由的可选 enabled/fallbackRoutes 仅在显式提供时出现在结果中', () => {
  const base = { scenario: ' 审查 ', provider: ' p ', model: ' m ' }
  const plain = parseWorkspaceRoutingEntry(base)
  assert.deepEqual(plain, { scenario: '审查', provider: 'p', model: 'm' })
  assert.equal(Object.hasOwn(plain, 'enabled'), false)
  assert.equal(Object.hasOwn(plain, 'fallbackRoutes'), false)
  assert.deepEqual(parseWorkspaceRoutingEntry({ ...base, enabled: undefined, fallbackRoutes: undefined }), plain)
  assert.deepEqual(parseWorkspaceRoutingEntry({ ...plain, enabled: false }), { ...plain, enabled: false })
  assert.deepEqual(parseWorkspaceRoutingEntry({ ...plain, enabled: true }), { ...plain, enabled: true })
  assert.deepEqual(parseWorkspaceRoutingEntry({ ...plain, fallbackRoutes: [] }), { ...plain, fallbackRoutes: [] })
  const routes = [{ provider: ' p2 ', model: ' m2 ', reasoningEffort: ' low ' }]
  assert.deepEqual(parseWorkspaceRoutingEntry({ ...plain, fallbackRoutes: routes }),
    { ...plain, fallbackRoutes: [{ provider: 'p2', model: 'm2', reasoningEffort: 'low' }] })
  for (const enabled of ['false', 1, null]) assert.throws(() => parseWorkspaceRoutingEntry({ ...plain, enabled }), TypeError)
  for (const fallbackRoutes of [null, {}, 'x', [{ provider: 'p', model: 'm', extra: 1 }], sixteenOrMore()]) {
    assert.throws(() => parseWorkspaceRoutingEntry({ ...plain, fallbackRoutes }), TypeError)
  }
})

function sixteenOrMore() { return Array.from({ length: 17 }, () => ({ provider: 'p', model: 'm' })) }

test('migrateLegacyScenarioSwitch 无损迁移旧总开关，不修改输入也不丢条目', () => {
  const routes = [{ provider: 'p2', model: 'm2' }]
  const entries = [
    { ...entry },
    { ...entry, scenario: '保留启用', enabled: true },
    { ...entry, scenario: '保留禁用', enabled: false },
    { scenario: '带链', provider: 'p', model: 'm', agentPreset: 'preset', fallbackRoutes: routes },
  ]
  const migrated = migrateLegacyScenarioSwitch(entries, false)
  assert.equal(migrated.length, entries.length)
  assert.deepEqual(migrated.map((row) => row.scenario), entries.map((row) => row.scenario))
  assert.deepEqual(migrated[0], { ...entry, enabled: false })
  assert.equal(migrated[1].enabled, true)
  assert.equal(migrated[2].enabled, false)
  assert.deepEqual(migrated[3], { ...entries[3], enabled: false })
  for (let i = 0; i < entries.length; i += 1) assert.notEqual(migrated[i], entries[i])
  assert.equal(Object.hasOwn(entries[0], 'enabled'), false)
  assert.equal(Object.hasOwn(entries[3], 'enabled'), false)
  migrated[0].scenario = 'changed'
  assert.equal(entries[0].scenario, entry.scenario)
  const enabled = migrateLegacyScenarioSwitch(entries, true)
  assert.deepEqual(enabled[0], entry)
  assert.equal(Object.hasOwn(enabled[0], 'enabled'), false)
  assert.deepEqual(enabled[3], entries[3])
  for (let i = 0; i < entries.length; i += 1) assert.notEqual(enabled[i], entries[i])
})

test('isScenarioEntryEnabled 显式单条开关优先于总开关', () => {
  assert.equal(isScenarioEntryEnabled({ enabled: true }, false), true)
  assert.equal(isScenarioEntryEnabled({ enabled: false }, true), false)
  assert.equal(isScenarioEntryEnabled({}, false), false)
  assert.equal(isScenarioEntryEnabled({}, true), true)
  assert.equal(isScenarioEntryEnabled({ enabled: undefined }), true)
  assert.equal(isScenarioEntryEnabled({ enabled: 'false' }, false), false)
  assert.equal(isScenarioEntryEnabled(null), true)
  assert.equal(isScenarioEntryEnabled(undefined, false), false)
})

test('resolveBoundFallbackChain 区分关闭、默认、继承、独立定制与显式禁用', () => {
  const d1 = { provider: 'dp1', model: 'dm1', reasoningEffort: 'high' }
  const d2 = { provider: 'dp2', model: 'dm2' }
  const r1 = { provider: ' sp ', model: ' sm ', reasoningEffort: ' low ' }
  const r2 = { provider: 'sp2', model: 'sm2' }
  const defaults = [d1, { provider: '', model: 'bad' }, d2]
  assert.deepEqual(resolveBoundFallbackChain({ workerFallbackEnabled: false, sourceKind: 'default', defaultFallbackRoutes: defaults }),
    { enabled: false, mode: 'disabled', routes: [], matchedScenario: null })
  assert.deepEqual(resolveBoundFallbackChain({ workerFallbackEnabled: true, sourceKind: 'ad-hoc', defaultFallbackRoutes: defaults }),
    { enabled: true, mode: 'none', routes: [], matchedScenario: null })
  assert.deepEqual(resolveBoundFallbackChain({ workerFallbackEnabled: true, defaultFallbackRoutes: defaults }),
    { enabled: true, mode: 'default', routes: [d1, d2], matchedScenario: null })
  const entries = [
    { scenario: '审查', provider: 'p', model: 'm' },
    { scenario: 'review', scenarioLabel: ' 代码检查 ', provider: 'p', model: 'm' },
    { scenario: 'none', provider: 'p', model: 'm', fallbackRoutes: [] },
    { scenario: 'custom', provider: 'p', model: 'm', fallbackRoutes: [r1, { provider: ' ' }, r2] },
  ]
  const inherit = resolveBoundFallbackChain({ workerFallbackEnabled: true, sourceKind: 'scenario', scenarioKey: '  审查  ', entries, defaultFallbackRoutes: defaults })
  assert.deepEqual(inherit, { enabled: true, mode: 'inherit', routes: [d1, d2], matchedScenario: '审查' })
  assert.deepEqual(resolveBoundFallbackChain({ workerFallbackEnabled: true, sourceKind: 'scenario', scenarioKey: '代码检查', entries, defaultFallbackRoutes: defaults }),
    { enabled: true, mode: 'inherit', routes: [d1, d2], matchedScenario: 'review' })
  assert.deepEqual(resolveBoundFallbackChain({ workerFallbackEnabled: true, sourceKind: 'scenario', scenarioKey: 'missing', entries, defaultFallbackRoutes: defaults }),
    { enabled: true, mode: 'inherit', routes: [d1, d2], matchedScenario: null })
  assert.deepEqual(resolveBoundFallbackChain({ workerFallbackEnabled: true, sourceKind: 'scenario', scenarioKey: 'none', entries, defaultFallbackRoutes: defaults }),
    { enabled: true, mode: 'none', routes: [], matchedScenario: 'none' })
  const custom = resolveBoundFallbackChain({ workerFallbackEnabled: true, sourceKind: 'scenario', scenarioKey: ' custom ', entries, defaultFallbackRoutes: defaults })
  assert.deepEqual(custom, { enabled: true, mode: 'custom', matchedScenario: 'custom',
    routes: [{ provider: 'sp', model: 'sm', reasoningEffort: 'low' }, r2] })
  // 独立链只包含自身条目，绝不把默认链拼到前面或后面。
  assert.equal(custom.routes.some((route) => route.provider === 'dp1' || route.provider === 'dp2'), false)
  // 每次调用实时读取传入配置。
  const live = { workerFallbackEnabled: true, sourceKind: 'scenario', scenarioKey: '审查', entries: [{ ...entries[0], fallbackRoutes: [r2] }], defaultFallbackRoutes: defaults }
  assert.deepEqual(resolveBoundFallbackChain(live), { enabled: true, mode: 'custom', routes: [r2], matchedScenario: '审查' })
  live.entries[0].fallbackRoutes = []
  assert.equal(resolveBoundFallbackChain(live).mode, 'none')
  live.entries[0].fallbackRoutes = undefined
  assert.equal(resolveBoundFallbackChain(live).mode, 'inherit')
})

test('场景路由表按单条 enabled 过滤：禁用条目不渲染，显式启用可覆盖旧总开关', () => {
  const a = { scenario: '启用A', provider: 'pa', model: 'ma', enabled: true }
  const b = { scenario: '禁用B', provider: 'pb', model: 'mb', enabled: false }
  const c = { scenario: '跟随C', provider: 'pc', model: 'mc' }
  const off = formatScenarioRoutingPrompt({ enabled: false, entries: [a, b, c] })
  assert.match(off, /启用A/)
  assert.doesNotMatch(off, /禁用B|跟随C/)
  const on = formatScenarioRoutingPrompt({ enabled: true, entries: [a, b, c] })
  assert.match(on, /启用A/)
  assert.match(on, /跟随C/)
  assert.doesNotMatch(on, /禁用B/)
  assert.equal(formatScenarioRoutingPrompt({ enabled: true, entries: [b] }), '')
  assert.equal(formatScenarioRoutingPrompt({ enabled: false, entries: [c] }), '')
  assert.notEqual(formatWorkspaceRoutingPrompt({ enabled: true, entries: [a, b, c] }), '')
  assert.match(formatWorkspaceRoutingPrompt({ enabled: true, entries: [a, b, c] }), /启用A/)
})
