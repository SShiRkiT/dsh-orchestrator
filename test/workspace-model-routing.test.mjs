import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  WORKSPACE_MODEL_FILE,
  WORKSPACE_MODEL_MARKER_RE,
  createWorkspaceModelRouting,
  createWorkspaceRoutingReader,
  formatWorkspaceModelFile,
  formatWorkspaceRoutingPrompt,
  parseWorkspaceModelFile,
  parseWorkspaceRoutingConfig,
  parseWorkspaceRoutingEntry,
  parseWorkspaceRoutingResult,
  resolveSessionWorkspaceRoot,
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
  assert.match(prompt, /调用 delegate 或 orchestrate 前/)
  assert.match(prompt, /当前用户消息显式指定的模型优先/)
  assert.match(prompt, /无匹配场景时，省略路由参数/)
  assert.match(prompt, /代码审查 \| `provider-a` \| `model-a` \| `high`/)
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

test('插件只向开启调度的根代理注入路由表，即使派发工具已出现在工具表', async (t) => {
  const cwd = await workspace(t)
  const filename = path.join(cwd, WORKSPACE_MODEL_FILE)
  await fs.promises.writeFile(filename, formatWorkspaceModelFile(config))
  const { apply } = await loadPlugin()
  const root = agent('root', cwd)
  const child = agent('child', cwd, { delegationDepth: 1, rootSessionId: 'root' })
  const contexts = new Map()
  const cleanup = []
  let enabled = true
  let toolNames = ['delegate', 'orchestrate']
  const ctx = {
    get(name) { return name === 'systemPrompt' ? this.systemPrompt : undefined },
    agents: new Map([['root', root], ['child', child]]),
    sessions: new Map(),
    sessionProjections: {},
    subagents: {},
    tools: {
      register: () => () => {},
      definitions: () => toolNames.map((name) => ({ name })),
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
  apply(ctx, { enabled: { get: () => enabled } })
  const routing = contexts.get('orchestrator:workspace-model-routing')
  const base = contexts.get('orchestrator:root-dispatch-rule')
  assert.equal(routing.order, 12)
  assert.equal(routing.interpolate, false)
  assert.equal(base.text({ agent: root }), '', '派发工具已声明')
  assert.match(routing.text({ agent: root }), /代码审查 \| `provider-a` \| `model-a`/)
  toolNames = []
  assert.match(base.text({ agent: root }), /dsh-orchestrator-model\.md/)
  assert.match(routing.text({ agent: root }), /代码审查/)
  assert.equal(routing.text({ agent: child }), '')
  assert.equal(routing.text({}), '')
  enabled = false
  assert.equal(routing.text({ agent: root }), '')
})
