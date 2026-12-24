import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { BATCH_RESULTS_DOMAIN } from '../lib/batch-results.js'
import { encodeRecordKey } from '../lib/state-store.js'

const hostModules = {
  '@deepseek-ai/schemastery': `
    const chain = () => Object.fromEntries(['default', 'volatile', 'description', 'min', 'max', 'step']
      .map((key) => [key, chain]))
    export default { object: chain, boolean: chain, string: chain, number: chain, array: chain }
  `,
  '@deepseek-ai/dsh-tools': 'export const defineTool = (definition) => definition',
  '@deepseek-ai/dsh-llm': `
    let next = 0
    export const createUserMessage = (input) => ({ id: 'message-' + (++next), role: 'user', ...input })
  `,
}
const importHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = hostModules[specifier]
    return source ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
      : nextResolve(specifier, context)
  },
})
const { apply, DEFAULT_ALLOWED_TOOLS, inject } = await import('../lib/index.js')
test.after(() => importHook.deregister())

const target = 'result.txt'
const done = { stopReason: 'completed', output: [{ type: 'text', text: '已完成' }] }
const plan = { items: [{ id: 1 }], stages: [{ name: '准备', prompt: '准备' }, { name: '校验', prompt: '校验', reuse: false }] }
const defaults = { provider: 'test', model: 'test' }
const drain = () => new Promise((resolve) => setImmediate(resolve))

function deferred() {
  let resolve
  const promise = new Promise((finish) => { resolve = finish })
  return { promise, resolve }
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim()
}

function repository(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrator-phase3-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  git(cwd, 'init', '--initial-branch=main')
  git(cwd, 'config', 'user.name', 'Phase 3 Integration')
  git(cwd, 'config', 'user.email', 'phase3@example.invalid')
  git(cwd, 'config', 'core.hooksPath', '.git/hooks')
  git(cwd, 'config', 'commit.gpgsign', 'false')
  // Keep the merged fixture byte-for-byte stable on Windows checkouts.
  git(cwd, 'config', 'core.autocrlf', 'false')
  fs.writeFileSync(path.join(cwd, target), '初始内容\n')
  git(cwd, 'add', '--', target)
  git(cwd, 'commit', '-m', 'Initial')
  return cwd
}

const STATE_DOMAIN = 'dsh_orchestrator_state'
const STORAGE_CONTRACTS = {
  [STATE_DOMAIN]: { layout: 'single', tables: ['actions', 'delegates', 'leases', 'worktrees'] },
  [BATCH_RESULTS_DOMAIN]: { layout: 'per-record', tables: ['batches', 'chunks', 'stages'] },
}
const STORAGE_KEY_FIELDS = { delegates: 'childId', actions: 'key' }

function persistentFacility({ beforePut } = {}) {
  const documents = new Map()
  const calls = []
  const active = new Set()
  const closingGates = new Map()
  function ownerOf(name) {
    const owners = [...documents.entries()].filter(([, document]) => document.tables.has(name))
    assert.equal(owners.length, 1, '表必须且只能属于一个已打开的存储域：' + name)
    return owners[0]
  }
  function rows(name) {
    const [, document] = ownerOf(name)
    return [...document.tables.get(name).values()].map((value) => structuredClone(value))
  }
  return {
    rows, calls,
    /** Test-only: rewrite one durable state row while the domain is open. */
    seed(name, row) {
      const [domain, document] = ownerOf(name)
      assert.equal(domain, STATE_DOMAIN, '只允许改写状态域夹具：' + name)
      const keyField = STORAGE_KEY_FIELDS[name] ?? 'id'
      document.tables.get(name).set(encodeRecordKey(row[keyField]), structuredClone(row))
    },
    holdClose(name = STATE_DOMAIN) {
      assert.ok(Object.hasOwn(STORAGE_CONTRACTS, name), '未知存储域：' + name)
      const gate = deferred()
      closingGates.set(name, gate)
      return gate.resolve
    },
    async open(spec) {
      const contract = STORAGE_CONTRACTS[spec?.name]
      assert.ok(contract, '拒绝未知存储域：' + spec?.name)
      assert.equal(spec.version, 1)
      assert.equal(spec.layout, contract.layout)
      assert.deepEqual(Object.keys(spec.tables).sort(), contract.tables)
      for (const table of Object.values(spec.tables)) assert.equal(typeof table.valueSchema?.parse, 'function')
      if (contract.layout === 'single') assert.equal(typeof spec.global?.schema?.parse, 'function')
      else assert.equal(spec.global, undefined)
      assert.equal(active.has(spec.name), false, '同一存储域上一代未关闭，禁止双开：' + spec.name)
      active.add(spec.name)
      calls.push('open')
      if (!documents.has(spec.name)) {
        documents.set(spec.name, {
          global: structuredClone(spec.global?.initial),
          tables: new Map(Object.keys(spec.tables).map((name) => [name, new Map()])),
        })
      }
      const document = documents.get(spec.name)
      let closed = false
      const checkOpen = () => assert.equal(closed, false, '不能在旧代 close 后继续写入')
      return {
        table(name) {
          checkOpen()
          const table = document.tables.get(name)
          if (!table) throw new Error('domain declares no table: ' + name)
          const parse = spec.tables[name].valueSchema.parse
          return {
            get(key) {
              checkOpen()
              const raw = table.get(key)
              return raw === undefined ? undefined : parse(structuredClone(raw))
            },
            entries() {
              checkOpen()
              return [...table.entries()].map(([key, value]) => [key, parse(structuredClone(value))])[Symbol.iterator]()
            },
            keys() { checkOpen(); return [...table.keys()][Symbol.iterator]() },
            get size() { checkOpen(); return table.size },
            async put(key, value) { checkOpen(); beforePut?.(name, value); checkOpen(); table.set(key, structuredClone(value)) },
            async delete(key) { checkOpen(); return table.delete(key) },
            async deleteMany(keys) {
              checkOpen()
              let removed = 0
              for (const key of new Set(keys)) if (table.delete(key)) removed += 1
              return removed
            },
          }
        },
        ...(contract.layout === 'single' ? { global: {
          get() { checkOpen(); return spec.global.schema.parse(structuredClone(document.global)) },
          async set(value) { checkOpen(); document.global = structuredClone(value) },
        } } : {}),
        async close() {
          checkOpen()
          const gate = closingGates.get(spec.name)
          if (gate) await gate.promise
          closingGates.delete(spec.name)
          calls.push('close')
          closed = true
          active.delete(spec.name)
        },
      }
    },
  }
}

function host(t, cwd, { storageDomain, queryMode = 'available', config = {}, sessions } = {}) {
  const handlers = new Map()
  const provided = new Map()
  const agents = new Map()
  const known = sessions ?? new Map()
  const starts = []
  const prompts = []
  const notices = []
  const warnings = []
  const observations = []
  const released = []
  let onLaunch
  let beforeActivation
  let onPrompt
  const remove = (list, value) => list.splice(list.indexOf(value), 1)
  const sessionCwds = new WeakMap()
  const setCalls = []
  const resumeCounts = new Map()
  const workingDirectory = {
    get(session) { return sessionCwds.get(session) ?? session?.header?.cwd },
    async set(agent, dir, signal) {
      signal?.throwIfAborted?.()
      const from = workingDirectory.get(agent.session)
      sessionCwds.set(agent.session, dir)
      agent.cwd = dir
      agent.session.header.cwd = dir
      setCalls.push({ id: agent.id, from, to: dir })
    },
  }
  const publish = (event, data) => Promise.all((handlers.get(event) ?? []).map((handler) => handler(data)))
  const childInfo = (row, stopReason) => ({ id: row.id, parentSessionId: row.parent.id, runId: row.runId, stopReason })
  const makeChild = (row, status = 'running') => ({
    id: row.id, cwd: row.cwd, status, options: { subagentDepth: 1 }, session: row.session,
  })
  function root(id) {
    const agent = {
      id, cwd, session: { header: { cwd, rootSessionId: id }, log: [] }, inbox: { nextTurn: [], nextStep: [] },
      ctx: { tools: { guard: () => () => {} } },
      followup(message) { notices.push(message) },
    }
    agents.set(id, agent)
    known.set(id, agent.session)
    return agent
  }
  const parent = root('root-a')
  const service = {
    resolveMaxDepth: () => 2,
    resolveName: async (_parent, name) => starts.find((row) => row.name === name)?.id ?? name,
    async startActivation(spec) {
      const id = `child-${starts.length + 1}`
      const name = `agent-${starts.length + 1}`
      const row = { id, name, runId: `${id}-run-1`, parent: spec.parent, cwd: spec.cwd ?? cwd, label: spec.label }
      row.session = { header: { cwd: row.cwd, parentSession: row.parent.id, rootSessionId: row.parent.id }, log: [] }
      starts.push(row)
      known.set(id, row.session)
      agents.set(id, makeChild(row))
      if (beforeActivation) await beforeActivation(row)
      await publish('subagent/start', childInfo(row))
      const result = spec.delivery === 'caller' ? onLaunch?.(row, spec) ?? Promise.resolve(done) : deferred().promise
      return { childId: id, name, runId: row.runId, result, dispose: async () => {} }
    },
    async prompt(request) {
      prompts.push(request)
      return onPrompt ? await onPrompt(request) : { messageId: 'accepted' }
    },
  }
  const sessionQuery = {
    async observeSession(id) {
      observations.push(id)
      if (queryMode === 'throws') throw new Error('离线日志不可读')
      const session = known.get(id)
      if (!session) throw Object.assign(new Error('无会话'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      return {
        header: session.header, events: session.log,
        [Symbol.dispose]() { released.push(id) },
      }
    },
  }
  const mount = () => {
    const tools = new Map()
    const installedHandlers = new Map()
    const disposers = []
    const ctx = {
      get(name) {
        if (name === 'storageDomain') return storageDomain
        if (name === 'sessionQuery' && queryMode !== 'missing') return sessionQuery
        if (name === 'workingDirectory') return workingDirectory
        return undefined
      },
      get storage() { assert.fail('禁止读取 ctx.storage') },
      effect(setup) { disposers.push(setup()) },
      provide(name, service) {
        provided.set(name, service)
        return () => { if (provided.get(name) === service) provided.delete(name) }
      },
      logger: { info() {}, warn(message) { warnings.push(message) } },
      on(event, handler) {
        if (!handlers.has(event)) handlers.set(event, [])
        handlers.get(event).push(handler)
        installedHandlers.set(event, handler)
        return () => remove(handlers.get(event), handler)
      },
      tools: {
        register(spec) { tools.set(spec.name, spec); return () => tools.delete(spec.name) },
        names: () => ({ known: new Set(DEFAULT_ALLOWED_TOOLS) }),
        getAll: () => DEFAULT_ALLOWED_TOOLS.map((name) => ({ name })),
      },
      subagents: service,
      agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
      sessions: { get: (id) => agents.get(id)?.session, flush: async () => true },
      sessionProjections: { stateOf: () => ({ 'next-turn': [], 'next-step': [] }) },
    }
    apply(ctx, { superviseIntervalSeconds: 10, ...config })
    assert.equal(disposers.length, 1, 'Cordis 生命周期只注册一个 disposer')
    const dispose = disposers[0]
    t.after(dispose)
    const exec = (agent) => ({ agent, signal: new AbortController().signal })
    const execute = (name, args, agent = parent) => tools.get(name).execute(args, exec(agent))
    return {
      dispose, provided, handler: (event) => installedHandlers.get(event),
      delegate: (args = {}, agent) => execute('delegate', { ...defaults, description: '完成写入', prompt: '执行任务', ...args }, agent),
      batch: (args = {}, agent) => execute('orchestrate', { ...defaults, ...plan, ...args }, agent),
      async manage(args) { return (await execute('worktree_manage', args)).details },
      async status(childId) { return (await execute('delegate_status', childId ? { childId } : {})).details },
      async summary(args = {}, agent) { return (await execute('delegate_status', { action: 'summary', ...args }, agent)).details },
      execute,
      async editResult(childId, changes, agent) {
        return execute('delegate_status', { ...changes, action: 'edit', childId }, agent)
      },
      async edit(childId, changes, agent) {
        return (await execute('delegate_status', { ...changes, action: 'edit', childId }, agent)).details
      },
      async preStep(agent, messages) {
        const frame = { agent, turn: 1, step: 1, messages, signal: new AbortController().signal }
        return installedHandlers.get('agent/pre-step')(frame, async () => ({ kind: 'enter', messages: frame.messages }))
      },
      sendMessage(targetId, deliver) {
        return installedHandlers.get('tools/execute')(
          { ...exec(parent), name: 'send_message', arguments: { agent: targetId, message: '继续处理' } }, deliver,
        )
      },
      preMessage(targetId) {
        return installedHandlers.get('tools/pre-execute')({ ...exec(parent), name: 'send_message', arguments: { agent: targetId } },
          async () => ({ kind: 'continue' }))
      },
    }
  }
  return {
    mount, provided, start: (index = 0) => starts[index], starts, prompts, warnings, notices, observations, released, root, setCalls,
    agentOf: (id) => agents.get(id),
    setQuery(mode) { queryMode = mode },
    onLaunch(fn) { onLaunch = fn },
    beforeActivation(fn) { beforeActivation = fn },
    activate(row) { agents.get(row.id).status = 'running' },
    onPrompt(fn) { onPrompt = fn },
    coldStop(row, reason) {
      agents.delete(row.id)
      if (reason) row.session.log.push({ type: 'turn/end', data: { reason: { kind: reason } } })
    },
    pause(row) { agents.get(row.id).status = 'idle' },
    async end(row, stopReason = 'completed', extra = {}) {
      if (agents.has(row.id)) agents.get(row.id).status = 'idle'
      row.session.log.push({ type: 'turn/end', data: { reason: { kind: stopReason } } })
      await publish('subagent/end', { ...childInfo(row, stopReason), ...extra })
    },
    async resume(row) {
      const ordinal = (resumeCounts.get(row.id) ?? 1) + 1
      resumeCounts.set(row.id, ordinal)
      const next = { ...row, runId: `${row.id}-run-${ordinal}` }
      const agent = makeChild(next)
      agents.set(row.id, agent)
      await publish('agent/created', { agent, source: 'resume', runId: next.runId })
      await publish('subagent/start', childInfo(next))
      return next
    },
  }
}


const tempDir = (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrator-child-report-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  return cwd
}

let seq = 0
const ev = (type, data) => ({ type, seq: ++seq, data })

function turnEvents(turn, { text = '', send, trigger = 'agent-message' } = {}) {
  const events = [
    ev('turn/start', { turn }),
    ev('user/message', { turn, role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: trigger, senderSessionId: 'root-a' } }),
  ]
  if (send !== undefined) {
    const callId = 'call-send-' + turn
    events.push(ev('assistant/message', { turn, message: { role: 'assistant', content: [{ type: 'tool-call', name: 'send_message', id: callId }] } }))
    events.push(ev('tool/call', { turn, name: 'send_message', callId, arguments: JSON.stringify({ agent: 'root-a', message: send }) }))
    events.push(ev('tool/result', { turn, callId, isError: false }))
  }
  if (text !== '') events.push(ev('assistant/message', { turn, message: { role: 'assistant', content: [{ type: 'text', text }] } }))
  events.push(ev('turn/end', { turn, reason: { kind: 'completed' } }))
  return events
}

async function startDelegate(t, delegateArgs = { readOnly: true }) {
  const cwd = tempDir(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const plugin = runtime.mount()
  await plugin.delegate(delegateArgs)
  return { cwd, facility, runtime, plugin, row: runtime.start() }
}

test('result + childId：热会话按轮读取完整报告，省略 turn 取最近一轮，缺轮给出可用轮次', async (t) => {
  const { runtime, plugin, row } = await startDelegate(t)
  const reports = [1, 2, 3].map((turn) => '第 ' + turn + ' 轮完整报告：' + '调研结论与依据。'.repeat(40))
  for (const [index, report] of reports.entries()) row.session.log.push(...turnEvents(index + 1, { text: report }))
  await runtime.end(row)

  const before = runtime.observations.length
  const latest = await plugin.execute('delegate_status', { action: 'result', childId: row.id })
  assert.equal(latest.details.action, 'result')
  assert.equal(latest.details.childId, row.id)
  assert.equal(latest.details.turn, 3)
  assert.equal(latest.details.complete, true)
  assert.equal(latest.details.nextOffset, null)
  assert.ok(latest.content[0].text.includes(reports[2]))
  assert.match(latest.content[0].text, /【assistant\/message 收尾正文】/)
  assert.equal(runtime.observations.length, before, '热会话直接读取 live log')

  const first = await plugin.execute('delegate_status', { action: 'result', childId: row.id, turn: 1 })
  assert.equal(first.details.turn, 1)
  assert.ok(first.content[0].text.includes(reports[0]))
  assert.equal(first.content[0].text.includes(reports[2]), false)

  await assert.rejects(() => plugin.execute('delegate_status', { action: 'result', childId: row.id, turn: 99 }), /可用轮次：1、2、3/)
  await assert.rejects(() => plugin.execute('delegate_status', { action: 'result', childId: row.id, turn: 0 }), /turn 必须是从 1 开始的正整数/)
})

test('result + childId：冷重启后经持久归属与 sessionQuery 取回指定轮次，跨根拒绝', async (t) => {
  const cwd = tempDir(t)
  const facility = persistentFacility()
  const sessions = new Map()
  const runtime = host(t, cwd, { storageDomain: facility, sessions })
  const plugin = runtime.mount()
  await plugin.delegate({ readOnly: true, description: '冷读任务' })
  const row = runtime.start()
  const report = '冷会话报告：' + '跨重启仍可读取的正文。'.repeat(30)
  row.session.log.push(...turnEvents(1, { text: '第一轮' }), ...turnEvents(2, { text: report }))
  await runtime.end(row)
  await plugin.dispose()

  const runtime2 = host(t, cwd, { storageDomain: facility, sessions })
  const plugin2 = runtime2.mount()
  const result = await plugin2.execute('delegate_status', { action: 'result', childId: row.id, turn: 2 })
  assert.equal(result.details.turn, 2)
  assert.ok(result.content[0].text.includes(report))
  assert.ok(runtime2.observations.includes(row.id))
  assert.ok(runtime2.released.includes(row.id))

  const other = runtime2.root('root-b')
  await assert.rejects(() => plugin2.execute('delegate_status', { action: 'result', childId: row.id }, other), /未找到当前根会话直接委派的子代理/)
  await assert.rejects(() => plugin2.execute('delegate_status', { action: 'result', childId: 'child-unknown' }), /未找到当前根会话直接委派的子代理/)
})

test('吞报告：默认最新一轮是短回复时给出提醒，指定 turn 可无损读回长交付', async (t) => {
  const { runtime, plugin, row } = await startDelegate(t)
  const report = '【长报告】' + '完整调研内容。'.repeat(40)
  assert.ok(report.length >= 200)
  row.session.log.push(...turnEvents(4, { text: report }), ...turnEvents(5, { text: '收到' }))
  await runtime.end(row)

  const latest = await plugin.execute('delegate_status', { action: 'result', childId: row.id })
  assert.equal(latest.details.turn, 5)
  assert.match(latest.content[0].text, /^提醒：第 4 轮交付（\d+ 字）疑似被第 5 轮短回复/)
  assert.deepEqual(latest.details.swallowedReport, { likelyTurn: 4, latestTurn: 5, likelyChars: report.length, latestChars: 2 })
  assert.match(latest.details.notice, /turn: 4/)
  assert.equal(latest.details.text.includes('提醒：'), false, 'details.text 仍是当前页原始切片')

  const recovered = await plugin.execute('delegate_status', { action: 'result', childId: row.id, turn: 4 })
  assert.equal(recovered.details.turn, 4)
  assert.ok(recovered.content[0].text.includes(report))
  assert.equal(recovered.content[0].text.startsWith('提醒：'), false)
})

test('send_message 交付：收尾正文为空时仍按 turn 完整读回正文', async (t) => {
  const { runtime, plugin, row } = await startDelegate(t)
  const body = '通过 send_message 交付的完整报告：' + '详细结果。'.repeat(30)
  row.session.log.push(...turnEvents(3, { send: body }), ...turnEvents(4, { text: '收到' }))
  await runtime.end(row)

  const sent = await plugin.execute('delegate_status', { action: 'result', childId: row.id, turn: 3 })
  assert.equal(sent.details.hasSendMessage, true)
  assert.equal(sent.details.sentCount, 1)
  assert.ok(sent.content[0].text.includes(body))
  assert.match(sent.content[0].text, /【send_message 正文（共 1 条）】/)
  const latest = await plugin.execute('delegate_status', { action: 'result', childId: row.id })
  assert.match(latest.content[0].text, /^提醒：第 3 轮交付/)
})

test('result + childId：offset/pageSize 逐页拼接与整页一致，offset 越界报错', async (t) => {
  const { runtime, plugin, row } = await startDelegate(t)
  const report = '分页正文：' + '0123456789abcdef'.repeat(200)
  row.session.log.push(...turnEvents(2, { text: report }))
  await runtime.end(row)

  const full = await plugin.execute('delegate_status', { action: 'result', childId: row.id, turn: 2, pageSize: 16000 })
  let offset = 0
  let text = ''
  let pages = 0
  let last
  for (;;) {
    const page = await plugin.execute('delegate_status', { action: 'result', childId: row.id, turn: 2, offset, pageSize: 500 })
    assert.equal(page.content[0].text, page.details.text)
    text += page.details.text
    pages += 1
    last = page
    if (page.details.nextOffset === null) break
    assert.ok(page.details.nextOffset > offset, 'nextOffset 必须前进')
    offset = page.details.nextOffset
  }
  assert.ok(pages > 1, '长报告应分多页')
  assert.equal(text, full.details.text)
  assert.equal(last.details.complete, true)
  assert.ok(text.includes(report))
  await assert.rejects(() => plugin.execute('delegate_status', { action: 'result', childId: row.id, turn: 2, offset: full.details.totalChars + 1 }), /超出/)
  await assert.rejects(() => plugin.execute('delegate_status', { action: 'result', childId: row.id, turn: 2, pageSize: 15 }), /pageSize/)
})

test('无事件可读：回退到 subagent/end 缓存的最新回复；无缓存时明确报错', async (t) => {
  const { runtime, plugin, row } = await startDelegate(t)
  const message = '最后一轮直接回复：' + '没有事件日志时的回退正文。'.repeat(20)
  await runtime.end(row, 'completed', { lastAssistantMessage: [{ type: 'text', text: message }] })
  row.session.log.length = 0
  const result = await plugin.execute('delegate_status', { action: 'result', childId: row.id })
  assert.equal(result.details.turn, 1)
  assert.ok(result.content[0].text.includes(message))

  await plugin.delegate({ readOnly: true })
  const second = runtime.start(1)
  await runtime.end(second)
  second.session.log.length = 0
  await assert.rejects(() => plugin.execute('delegate_status', { action: 'result', childId: second.id }), /暂无可读取的报告/)
})

test('冷会话且 sessionQuery 不可读：回退到最近一次 subagent/end 的 lastAssistantMessage', async (t) => {
  const cwd = tempDir(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility, queryMode: 'throws' })
  const plugin = runtime.mount()
  await plugin.delegate({ readOnly: true })
  const row = runtime.start()
  const message = '离线日志不可读时的最后回复：' + '完整正文仍然可读。'.repeat(20)
  await runtime.end(row, 'completed', { lastAssistantMessage: { content: [{ type: 'text', text: message }] } })
  runtime.coldStop(row)
  const result = await plugin.execute('delegate_status', { action: 'result', childId: row.id })
  assert.equal(result.details.turn, 1)
  assert.ok(result.content[0].text.includes(message))
})

test('result 选择器：childId 与 batchId 互斥，childId 只接受报告分页参数', async (t) => {
  const { runtime, plugin, row } = await startDelegate(t)
  await runtime.end(row)
  for (const [args, pattern] of [
    [{ action: 'result' }, /必须提供 batchId 或 childId/],
    [{ action: 'result', childId: row.id, batchId: 'b-1' }, /只能传其一/],
    [{ action: 'result', childId: row.id, itemIndex: 0 }, /不接受 itemIndex、stageIndex/],
    [{ action: 'result', childId: row.id, stageIndex: 0 }, /不接受 itemIndex、stageIndex/],
    [{ action: 'result', childId: row.id, turn: 0 }, /turn 必须是从 1 开始的正整数/],
    [{ action: 'result', childId: row.id, pageSize: 15 }, /pageSize/],
    [{ action: 'result', childId: row.id, offset: -1 }, /offset/],
    [{ action: 'result', batchId: 'b-1', turn: 1 }, /turn 仅用于/],
    [{ action: 'query', childId: row.id, turn: 1 }, /仅用于 result\/cancel/],
  ]) {
    await assert.rejects(() => plugin.execute('delegate_status', args), pattern)
  }
})
