import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { BATCH_RESULTS_DOMAIN, createBatchResults } from '../lib/batch-results.js'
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
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrator-digest-source-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  return cwd
}

async function seedFinishedBatches(facility) {
  const base = Date.now()
  let clock = base
  const writer = createBatchResults({ facility, now: () => clock })
  await writer.open()
  clock = base + 100
  await writer.begin({ owner: 'root-session-a', batchId: 'batch-old', itemCount: 1, stageCount: 1 })
  clock = base + 500
  await writer.finish({
    owner: 'root-session-a', batchId: 'batch-old', status: 'completed',
    result: { results: [{ index: 0, output: 'old-result' }], errors: [] },
  })
  clock = base + 200
  await writer.begin({ owner: 'root-session-a', batchId: 'batch-new', itemCount: 2, stageCount: 1 })
  clock = base + 600
  await writer.finish({
    owner: 'root-session-a', batchId: 'batch-new', status: 'failed',
    result: { results: [{ index: 0, output: 'new-result-alpha-' + 'a'.repeat(24000) }, { index: 1, output: 'beta' }], errors: [{ index: 1, message: 'boom' }] },
  })
  clock = base + 300
  await writer.begin({ owner: 'root-session-a', batchId: 'batch-left-running', itemCount: 1, stageCount: 1 })
  clock = base + 400
  await writer.begin({ owner: 'root-session-b', batchId: 'batch-other-owner', itemCount: 1, stageCount: 1 })
  await writer.finish({
    owner: 'root-session-b', batchId: 'batch-other-owner', status: 'completed',
    result: { results: [{ index: 0, output: 'secret-other-owner' }], errors: [] },
  })
  await writer.close()
}

test('orchestratorDigestSource：随插件提供，listFinishedBatches 按完成时间列出本会话终态批次与预览', async (t) => {
  const cwd = tempDir(t)
  const facility = persistentFacility()
  await seedFinishedBatches(facility)
  const runtime = host(t, cwd, { storageDomain: facility })
  const plugin = runtime.mount()
  const service = runtime.provided.get('orchestratorDigestSource')
  assert.ok(service)
  assert.deepEqual(Object.keys(service).sort(), ['getDelegateInfo', 'listFinishedBatches', 'readBatchText'])

  const rows = await service.listFinishedBatches('root-session-a')
  assert.deepEqual(rows.map((row) => row.batchId), ['batch-left-running', 'batch-old', 'batch-new'])
  const [interrupted, old, fresh] = rows
  assert.equal(interrupted.status, 'interrupted')
  assert.equal(interrupted.totalChars, 0)
  assert.equal(interrupted.preview, '')
  assert.equal(old.status, 'completed')
  assert.equal(old.itemCount, 1)
  assert.equal(old.stageCount, 1)
  assert.equal(typeof old.createdAt, 'number')
  assert.equal(typeof old.finishedAt, 'number')
  assert.ok(old.totalChars > 0)
  assert.ok(old.preview.length > 0 && old.preview.length <= 200)
  assert.ok(JSON.stringify({ results: [{ index: 0, output: 'old-result' }], errors: [] }).startsWith(old.preview))
  assert.equal(fresh.status, 'failed')
  assert.ok(fresh.preview.length > 0 && fresh.preview.length <= 200)
  assert.ok(fresh.preview.includes('new-result-alpha-'))
  assert.equal(rows.some((row) => row.batchId === 'batch-other-owner'), false, '不泄露其他根会话的批次')
  assert.deepEqual((await service.listFinishedBatches('root-session-b')).map((row) => row.batchId), ['batch-other-owner'])
  assert.deepEqual(await service.listFinishedBatches('root-unknown'), [])
  assert.deepEqual(await service.listFinishedBatches(''), [])

  await plugin.dispose()
  assert.equal(runtime.provided.has('orchestratorDigestSource'), false, '卸载后释放服务')
  assert.deepEqual(await service.listFinishedBatches('root-session-a'), [], '关闭后的数据源安全返回空列表')
  assert.equal(await service.readBatchText('root-session-a', 'batch-old'), null)
})

test('readBatchText：分页拼接得到完整原文，maxChars 截断，未知或中断批次返回 null', async (t) => {
  const cwd = tempDir(t)
  const facility = persistentFacility()
  await seedFinishedBatches(facility)
  const runtime = host(t, cwd, { storageDomain: facility })
  runtime.mount()
  const service = runtime.provided.get('orchestratorDigestSource')

  const full = await service.readBatchText('root-session-a', 'batch-new')
  assert.ok(full)
  assert.equal(full.truncated, false)
  assert.equal(full.meta.batchId, 'batch-new')
  assert.equal(full.meta.status, 'failed')
  const parsed = JSON.parse(full.text)
  assert.equal(parsed.results.length, 2)
  assert.ok(full.text.length > 24000)
  assert.equal((await service.readBatchText('root-session-a', 'batch-new', { maxChars: 1000000 })).text, full.text)

  const paged = await service.readBatchText('root-session-a', 'batch-new', { maxChars: 20000 })
  assert.equal(paged.truncated, true)
  assert.ok(paged.text.length <= 20000 && paged.text.length >= 16000, '跨多个 read 分页拼接至预算')
  assert.ok(full.text.startsWith(paged.text))
  assert.equal(paged.meta.batchId, 'batch-new')

  const cut = await service.readBatchText('root-session-a', 'batch-new', { maxChars: 120 })
  assert.equal(cut.truncated, true)
  assert.ok(cut.text.length <= 120 && cut.text.length > 0)
  assert.ok(full.text.startsWith(cut.text))

  assert.equal(await service.readBatchText('root-session-a', 'batch-unknown'), null)
  assert.equal(await service.readBatchText('root-session-b', 'batch-new'), null, '跨根会话读取返回 null')
  assert.equal(await service.readBatchText('root-session-a', 'batch-left-running'), null, '中断批次没有最终正文')
  assert.equal(await service.readBatchText('', 'batch-new'), null)
  assert.equal(await service.readBatchText('root-session-a', 'batch-new', { maxChars: 0 }), null)
})

test('getDelegateInfo：实时与重启后的持久记录都返回显示名和任务标签', async (t) => {
  const cwd = tempDir(t)
  const facility = persistentFacility()
  const sessions = new Map()
  const runtime = host(t, cwd, { storageDomain: facility, sessions })
  const plugin = runtime.mount()
  const service = runtime.provided.get('orchestratorDigestSource')
  await plugin.delegate({ readOnly: true, description: '整理摘要标签' })
  const row = runtime.start()
  const live = service.getDelegateInfo(row.id)
  assert.ok(live)
  assert.equal(live.label, '整理摘要标签')
  assert.equal(typeof live.agentName, 'string')
  assert.ok(live.agentName.length > 0)
  assert.equal(service.getDelegateInfo('child-unknown'), null)
  assert.equal(service.getDelegateInfo(''), null)

  await runtime.end(row)
  await plugin.dispose()
  const runtime2 = host(t, cwd, { storageDomain: facility, sessions })
  const plugin2 = runtime2.mount()
  await plugin2.execute('delegate_status', { action: 'query' })
  const persisted = runtime2.provided.get('orchestratorDigestSource').getDelegateInfo(row.id)
  assert.equal(persisted.label, '整理摘要标签')
  assert.equal(persisted.agentName, live.agentName)
})

test('空态与不可读容错：无持久数据、域打开失败与内存模式都安全返回空值', async (t) => {
  const cwd = tempDir(t)
  const empty = host(t, cwd, { storageDomain: persistentFacility() })
  empty.mount()
  const emptySource = empty.provided.get('orchestratorDigestSource')
  assert.deepEqual(await emptySource.listFinishedBatches('root-session-a'), [])
  assert.equal(await emptySource.readBatchText('root-session-a', 'batch-absent'), null)

  const facility = persistentFacility()
  const failing = {
    async open(spec) {
      if (spec.name === BATCH_RESULTS_DOMAIN) throw new Error('batch domain unavailable')
      return facility.open(spec)
    },
  }
  const broken = host(t, cwd, { storageDomain: failing })
  broken.mount()
  const brokenSource = broken.provided.get('orchestratorDigestSource')
  assert.deepEqual(await brokenSource.listFinishedBatches('root-session-a'), [])
  assert.equal(await brokenSource.readBatchText('root-session-a', 'batch-absent'), null)

  const memory = host(t, cwd)
  memory.mount()
  const memorySource = memory.provided.get('orchestratorDigestSource')
  assert.deepEqual(await memorySource.listFinishedBatches('root-session-a'), [])
  assert.equal(await memorySource.readBatchText('root-session-a', 'batch-absent'), null)
  assert.equal(memorySource.getDelegateInfo('child-absent'), null)
})
