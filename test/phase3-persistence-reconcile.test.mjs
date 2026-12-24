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
const defaults = { provider: 'test', model: 'test', writeScope: [target] }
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

function host(t, cwd, { storageDomain, queryMode = 'available', config = {} } = {}) {
  const handlers = new Map()
  const agents = new Map()
  const known = new Map()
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
        return undefined
      },
      get storage() { assert.fail('禁止读取 ctx.storage') },
      effect(setup) { disposers.push(setup()) },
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
      dispose, handler: (event) => installedHandlers.get(event),
      delegate: (args = {}, agent) => execute('delegate', { ...defaults, description: '完成写入', prompt: '执行任务', ...args }, agent),
      batch: (args = {}, agent) => execute('orchestrate', { ...defaults, ...plan, ...args }, agent),
      async manage(args) { return (await execute('worktree_manage', args)).details },
      async status(childId) { return (await execute('delegate_status', childId ? { childId } : {})).details },
      async summary(args = {}, agent) { return (await execute('delegate_status', { action: 'summary', ...args }, agent)).details },
      async edit(childId, changes, agent) {
        return (await execute('delegate_status', { ...changes, action: 'edit', childId }, agent)).details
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
    mount, start: (index = 0) => starts[index], starts, prompts, warnings, notices, observations, released, root,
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
    async end(row, stopReason = 'completed') {
      if (agents.has(row.id)) agents.get(row.id).status = 'idle'
      row.session.log.push({ type: 'turn/end', data: { reason: { kind: stopReason } } })
      await publish('subagent/end', childInfo(row, stopReason))
    },
    async resume(row) {
      const next = { ...row, runId: `${row.id}-run-2` }
      const agent = makeChild(next)
      agents.set(row.id, agent)
      await publish('agent/created', { agent, source: 'resume', runId: next.runId })
      await publish('subagent/start', childInfo(next))
      return next
    },
  }
}

const only = (rows) => { assert.equal(rows.length, 1); return rows[0] }
const statusRow = async (plugin, childId) => only((await plugin.status(childId)).items)


for (const cut of ['delegates', 'actions']) {
  test(`结算中断在 ${cut} 写入前，冷恢复验证同一运行后补齐 done`, async (t) => {
    let armed = false
    const facility = persistentFacility({ beforePut(table, row) {
      if (armed && table === cut && (row.dispatchState === 'ended' || row.phase === 'done')) {
        armed = false
        throw new Error('simulated write interruption')
      }
    } })
    const runtime = host(t, repository(t), { storageDomain: facility })
    const old = runtime.mount()
    await old.delegate({ isolation: 'shared' })
    const first = runtime.start()
    armed = true
    await runtime.end(first)
    assert.equal(only(facility.rows('actions')).phase, 'prepared')
    await old.dispose()
    runtime.coldStop(first, 'completed')
    const current = runtime.mount()
    assert.equal((await statusRow(current, first.id)).dispatchState, 'ended')
    assert.equal((await statusRow(current, first.id)).leaseState, 'released')
    assert.equal(facility.rows('leases').length, 0)
    assert.equal(only(facility.rows('actions')).phase, 'done')
    assert.equal(runtime.prompts.length, 0)
  })
}

test('65 个活动委派保持可查，最早委派结算与冷恢复使用同一组证据', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const old = runtime.mount()
  for (let i = 0; i < 65; i++) await old.delegate({ isolation: 'shared', writeScope: [`file-${i}`] })
  const first = runtime.start()
  const report = await old.status()
  assert.equal(report.items.length, 20)
  assert.equal(report.total, 65)
  assert.equal(report.counts.running, 65)
  assert.equal((await statusRow(old, first.id)).runId, first.runId)
  const summary = await old.summary({ limit: 1 })
  assert.equal(summary.counts.running, 65)
  assert.equal(summary.items.length, 1)
  assert.equal((await old.summary({ childId: first.id }, runtime.root('foreign-root'))).total, 0)
  await runtime.end(first)
  await runtime.end(first)
  const row = facility.rows('delegates').find(row => row.childId === first.id)
  assert.equal(row.dispatchState, 'ended')
  assert.equal(row.leaseState, 'released')
  assert.equal(facility.rows('leases').length, 64)
  assert.ok(!facility.rows('leases').some(lease => lease.leaseId === row.leaseId))
  const action = only(facility.rows('actions'))
  assert.deepEqual([action.kind, action.phase, action.runId], ['settle', 'done', first.runId])
  await old.dispose()
  runtime.coldStop(first)
  const current = runtime.mount()
  assert.equal((await current.status()).counts.running, 64)
  assert.equal((await statusRow(current, first.id)).leaseState, 'released')
  assert.equal((await current.summary({ childId: first.id })).items[0].state, 'ended')
  assert.equal(runtime.starts.length, 65)
  assert.deepEqual(facility.rows('actions'), [action])
})

test('热重载等待旧域关闭，延续巡检，并且只结算同一在跑委派一次', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility, config: { superviseNotifyOnNoProgress: true } })
  const timers = []
  const cleared = []
  let at = Date.now()
  t.mock.method(Date, 'now', () => at)
  t.mock.method(globalThis, 'setInterval', (tick) => { timers.push(tick); return tick })
  t.mock.method(globalThis, 'clearInterval', (tick) => cleared.push(tick))
  const old = runtime.mount()
  const active = await old.delegate({ isolation: 'worktree' })
  const row = runtime.start()
  fs.writeFileSync(path.join(active.worktree.execCwd, target), '派发之后的结果\n')
  row.session.log.push({ seq: 1, type: 'assistant/message', time: at, data: {} })
  at += 12_000
  await timers[0]()
  const previous = only(facility.rows('delegates')).watchCursor
  assert.equal(previous.runId, row.runId)
  assert.ok(previous.lastInspectionAt >= at)
  assert.equal(previous.noticesSent, 1)
  assert.equal(runtime.notices.length, 1)

  const allowClose = facility.holdClose()
  const closing = old.dispose()
  assert.deepEqual(cleared, [timers[0]])
  const current = runtime.mount()
  const listing = current.manage({ action: 'list' })
  try {
    await drain()
    assert.deepEqual(facility.calls, ['open'])
    assert.equal(fs.existsSync(active.worktree.path), true)
    assert.ok(git(cwd, 'branch', '--list', active.worktree.branch).includes(active.worktree.branch))
    await old.handler('subagent/end')({ id: row.id, runId: row.runId, stopReason: 'aborted' })
    await timers[0]()
  } finally {
    allowClose()
    await closing
  }
  assert.equal(only((await listing).worktrees).id, active.worktree.id)
  assert.deepEqual(facility.calls, ['open', 'close', 'open'])
  assert.equal(only(facility.rows('leases')).leaseId, active.writeScope.leaseId)
  const recovered = await statusRow(current, row.id)
  assert.equal(recovered.runId, row.runId)
  assert.equal(recovered.leaseState, 'held')
  assert.equal(recovered.dispatchState, 'running')
  assert.equal(recovered.worktree.state, 'active')
  assert.deepEqual(only(facility.rows('delegates')).watchCursor, previous)
  await timers[1]()
  assert.equal(runtime.notices.length, 1, '同一游标不能重复巡检')
  await runtime.end(row)
  await runtime.end(row)
  const settled = await statusRow(current, row.id)
  assert.equal(settled.leaseState, 'released')
  assert.equal(settled.worktree.state, 'ready_for_review')
  assert.equal(facility.rows('leases').length, 0)
  assert.equal(only(facility.rows('actions')).phase, 'done')
  assert.deepEqual(only(facility.rows('delegates')).retry.seenRuns, [row.runId])
  assert.equal(runtime.starts.length, 1)
})

test('打开新域前到达的真实 end 事件在恢复完成后仍可推进工作树审阅并释租', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility, queryMode: 'missing' })
  const old = runtime.mount()
  const active = await old.delegate({ isolation: 'worktree' })
  const allowClose = facility.holdClose()
  const closing = old.dispose()
  const current = runtime.mount()
  const end = runtime.end(runtime.start())
  allowClose()
  await Promise.all([closing, end])
  const settled = await statusRow(current, active.subagentId)
  assert.equal(settled.worktree.state, 'ready_for_review')
  assert.equal(settled.leaseState, 'released')
  assert.equal(facility.rows('leases').length, 0)
})

test('两阶段编排合回后，重启即刻拒绝全部历史阶段的 send_message', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const old = runtime.mount()
  runtime.onLaunch(async (row) => {
    fs.writeFileSync(path.join(row.cwd, target), `${row.id}\n`)
    git(row.cwd, 'add', '--', target)
    git(row.cwd, 'commit', '-m', row.id)
    return done
  })
  const batch = await old.batch({ isolation: 'worktree' })
  assert.equal(batch.agentsStarted, 2)
  const { worktreeId } = only(batch.details.worktrees)
  assert.equal((await old.summary()).counts.pendingReview, 2)
  assert.equal((await old.manage({ action: 'merge', worktreeId, strategy: 'ff-only' })).ok, true)
  const integrated = await old.summary()
  assert.equal(integrated.counts.merged, 2)
  assert.ok(integrated.items.every(item => item.evidence.mergeCommit === git(cwd, 'rev-parse', 'HEAD')))
  assert.equal(fs.readFileSync(path.join(cwd, target), 'utf8'), 'child-2\n')
  const tree = only(facility.rows('worktrees'))
  assert.equal(tree.locked, true)
  assert.deepEqual([...tree.childIds].sort(), ['child-1', 'child-2'])
  assert.ok(facility.rows('delegates').every((row) => !Object.hasOwn(row, 'items') && !Object.hasOwn(row, 'results')))
  await old.dispose()
  for (const row of runtime.starts) runtime.coldStop(row, 'completed')
  const current = runtime.mount()
  assert.equal((await current.summary()).counts.merged, 2)
  const results = await Promise.all(runtime.starts.map((row) => current.preMessage(row.id)))
  for (const refusal of results) {
    assert.equal(refusal.kind, 'deny')
    assert.match(refusal.reason, /worktree-child-locked/)
  }
  assert.equal(only((await current.manage({ action: 'list', includeClosed: true })).worktrees).state, 'merged')
  assert.equal(runtime.prompts.length, 0)
})

test('跨根共享路径互斥在重挂后立即生效，结算后允许另一根会话取得租约', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const rootB = runtime.root('root-b')
  const old = runtime.mount()
  const active = await old.delegate({ isolation: 'shared' })
  await old.dispose()
  const plugin = runtime.mount()
  await assert.rejects(plugin.delegate({ isolation: 'shared' }, rootB), { code: 'write-scope-conflict' })
  assert.equal(runtime.starts.length, 1)
  await runtime.end(runtime.start())
  const settled = await statusRow(plugin, active.subagentId)
  assert.equal(settled.dispatchState, 'ended')
  assert.equal(settled.leaseState, 'released')
  await plugin.delegate({ isolation: 'shared' }, rootB)
  assert.equal(runtime.starts.length, 2)
})

test('共享编排活跃阶段接回原批次租约，旧实例不得自动续跑下一阶段', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const rootB = runtime.root('root-b')
  const old = runtime.mount()
  const worker = deferred()
  const launched = deferred()
  runtime.onLaunch(() => { launched.resolve(); return worker.promise })
  let batchResult
  let batchError
  // 卸载旧实例会中止其前台批次；立即挂接拒绝处理，稍后断言中止原因，不让未处理拒绝掩盖租约断言。
  const batchSettled = old.batch({ isolation: 'shared' }).then(
    (value) => { batchResult = value },
    (error) => { batchError = error },
  )
  await launched.promise
  const row = runtime.start()
  t.after(() => worker.resolve(done))
  // The stage receipt runs independently of its completion.
  await drain()
  const lease = only(facility.rows('leases'))
  assert.equal(lease.ownerKind, 'batch')
  assert.equal(only(facility.rows('delegates')).leaseId, lease.leaseId)
  await old.dispose()
  const current = runtime.mount()
  await assert.rejects(current.delegate({ isolation: 'shared' }, rootB), { code: 'write-scope-conflict' })
  assert.equal((await statusRow(current, row.id)).leaseState, 'held')
  await runtime.end(row)
  worker.resolve(done)
  await batchSettled
  assert.equal(batchResult, undefined, '卸载旧实例后原前台批次不得成功返回')
  assert.equal(batchError?.message, 'plugin unloaded')
  assert.equal(runtime.starts.length, 1)
  assert.equal(facility.rows('leases').length, 0)
  assert.equal((await statusRow(current, row.id)).leaseState, 'released')
})

test('冷重启确认 interrupted 后封口并释放租约，观察句柄成对释放且不唤醒', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const old = runtime.mount()
  const active = await old.delegate({ isolation: 'shared' })
  await old.dispose()
  runtime.coldStop(runtime.start(), 'interrupted')
  const current = runtime.mount()
  const record = await statusRow(current, active.subagentId)
  assert.equal(record.dispatchState, 'ended')
  assert.equal(record.stopReason, 'interrupted')
  assert.equal(record.leaseState, 'released')
  assert.equal(facility.rows('leases').length, 0)
  assert.deepEqual(runtime.observations, [active.subagentId, 'root-a'])
  assert.deepEqual(runtime.released, runtime.observations)
  assert.equal(runtime.prompts.length, 0)
})

test('未知或矛盾归属保留活跃态及租约，不把查询失败当成冷停', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const old = runtime.mount()
  const active = await old.delegate({ isolation: 'shared' })
  await old.dispose()
  runtime.coldStop(runtime.start(), 'interrupted')
  const rootB = runtime.root('root-b')
  for (const mode of ['missing', 'throws', 'available']) {
    runtime.setQuery(mode)
    if (mode === 'available') runtime.start().session.header.parentSession = 'foreign'
    const current = runtime.mount()
    const row = await statusRow(current, active.subagentId)
    assert.equal(row.dispatchState, 'running', mode)
    assert.equal(row.leaseState, 'held', mode)
    await assert.rejects(current.delegate({ isolation: 'shared' }, rootB), { code: 'write-scope-conflict' })
    await current.dispose()
  }
  assert.equal(runtime.prompts.length, 0)
})

test('原生恢复保持单一运行代次；不确定投递重挂后拒绝盲重发', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const first = runtime.mount()
  const active = await first.delegate({ isolation: 'shared' })
  const row = runtime.start()
  await runtime.end(row)
  assert.equal((await first.preMessage(row.id)).kind, 'continue')
  assert.equal(facility.rows('actions').some((action) => action.kind === 'resume'), false)
  let resumed
  await first.sendMessage(row.name, async () => {
    assert.equal((await first.preMessage(row.id)).kind, 'deny')
    resumed = await runtime.resume(row)
    return { isError: false, value: { messageId: 'native-1' } }
  })
  assert.equal(runtime.prompts.length, 0)
  const native = facility.rows('actions').find((action) => action.kind === 'resume')
  assert.equal(native.phase, 'done')
  assert.equal(native.runId, row.runId)
  assert.equal((await statusRow(first, row.id)).runId, resumed.runId)

  runtime.onPrompt(() => { throw new Error('投递超时，无法确认是否送达') })
  await runtime.end(resumed, 'error')
  assert.equal(runtime.prompts.length, 1)
  const unknown = facility.rows('actions').find((action) => action.kind === 'retry')
  assert.equal(unknown.phase, 'unknown')
  assert.equal(runtime.prompts[0].requestId, unknown.requestId)
  await first.dispose()
  runtime.coldStop(row)
  const current = runtime.mount()
  const evidence = only((await current.summary()).items)
  assert.equal(evidence.state, 'deliveryUnknown')
  assert.equal(evidence.evidence.actionKey, unknown.key)
  assert.equal(evidence.evidence.requestId, unknown.requestId)
  const refusal = await current.preMessage(active.subagentId)
  assert.equal(refusal.kind, 'deny')
  await current.handler('subagent/end')({ id: row.id, parentSessionId: row.parent.id, runId: resumed.runId, stopReason: 'error' })
  assert.equal(runtime.prompts.length, 1)
})

for (const persistent of [false, true]) {
  test(`手工续跑在投递前重建共享写租约（持久化 ${persistent}）`, async (t) => {
    const cwd = repository(t)
    const facility = persistent ? persistentFacility() : undefined
    const runtime = host(t, cwd, { storageDomain: facility })
    const current = runtime.mount()
    const first = await current.delegate({ isolation: 'shared' })
    const row = runtime.start()
    assert.equal(first.agentName, row.name)
    fs.writeFileSync(path.join(cwd, target), '首轮改动\n')
    await runtime.end(row)
    const settled = await statusRow(current, row.id)
    assert.equal(settled.agentName, row.name)
    assert.equal(settled.leaseState, 'released')

    const overlapping = await current.delegate({ isolation: 'shared' }, runtime.root('root-b'))
    const mustNotDeliver = async () => assert.fail('冲突时不应进入原生工具')
    assert.equal((await current.preMessage(row.name)).kind, 'continue')
    await assert.rejects(current.sendMessage(row.name, mustNotDeliver), { code: 'write-scope-conflict' })
    assert.notEqual(overlapping.subagentId, row.id)
    await runtime.end(runtime.start(1))

    const deliveryError = { isError: true, error: { message: '宿主明确拒绝投递' } }
    assert.equal(await current.sendMessage(row.id, async () => deliveryError), deliveryError)
    const rolledBack = await statusRow(current, row.id)
    assert.equal(rolledBack.leaseState, 'released')
    assert.equal(rolledBack.attemptSeq, 1)
    if (facility) {
      assert.equal(facility.rows('leases').length, 0)
      assert.equal(facility.rows('actions').some((action) => action.kind === 'resume'), false)
    }

    let resumed
    await current.sendMessage(row.name, async () => {
      const currentAttempt = await statusRow(current, row.id)
      assert.equal(currentAttempt.leaseState, 'held')
      assert.equal(currentAttempt.attemptSeq, 2)
      await assert.rejects(current.sendMessage(row.id, mustNotDeliver), /in-flight/)
      await assert.rejects(current.delegate({ isolation: 'shared' }, runtime.root('root-c')), { code: 'write-scope-conflict' })
      resumed = await runtime.resume(row)
      fs.writeFileSync(path.join(cwd, target), '第二轮改动\n')
      return { isError: false, value: { messageId: 'manual-message' } }
    })
    await runtime.end(resumed)
    const finished = await statusRow(current, row.id)
    assert.equal(finished.leaseState, 'released')
    if (facility) {
      assert.equal(facility.rows('leases').length, 0)
      await current.dispose()
      const reloaded = runtime.mount()
      assert.equal((await statusRow(reloaded, row.id)).agentName, row.name)
    }
  })
}

test('无 storageDomain 和 sessionQuery 时兼容纯内存启动、结算和卸载', async (t) => {
  const cwd = repository(t)
  const runtime = host(t, cwd, { queryMode: 'missing' })
  const current = runtime.mount()
  assert.deepEqual(inject, ['sessionProjections', 'tools', 'subagents', 'agents', 'sessions'])
  const active = await current.delegate({ isolation: 'shared' })
  await runtime.end(runtime.start())
  const settled = await statusRow(current, active.subagentId)
  assert.equal(settled.dispatchState, 'ended')
  assert.equal(settled.leaseState, 'released')
  await assert.doesNotReject(current.dispose())
})

test('复用门禁阻止闲置子代理被绕过，例外理由进入状态与持久化记录', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility, config: { childReusePolicy: 'strict' } })
  const current = runtime.mount()
  const active = await current.delegate({ isolation: 'worktree' })
  const row = runtime.start()
  await runtime.end(row)
  const worktrees = facility.rows('worktrees')
  const delegates = facility.rows('delegates')
  assert.equal(only(delegates).dispatchProfile.isolation, 'worktree')
  assert.equal('prompt' in only(delegates).dispatchProfile, false)
  const refs = git(cwd, 'worktree', 'list', '--porcelain')
  assert.deepEqual(facility.rows('leases'), [])
  await assert.rejects(current.delegate({ isolation: 'worktree' }), (error) => {
    assert.equal(error.code, 'delegate-reuse-required')
    const candidate = only(error.details.candidates)
    assert.equal(candidate.childId, row.id)
    assert.equal(candidate.agentName, row.name)
    assert.equal(candidate.readOnly, false)
    assert.deepEqual(candidate.writeScope, [target])
    assert.equal(candidate.worktree.id, active.worktree.id)
    assert.equal(candidate.worktree.state, 'ready_for_review')
    return true
  })
  await assert.rejects(current.delegate({ isolation: 'worktree', allowNewReason: '  ' }), {
    code: 'delegate-invalid-new-reason',
  })
  assert.deepEqual(facility.rows('worktrees'), worktrees)
  assert.deepEqual(facility.rows('delegates'), delegates)
  assert.deepEqual(facility.rows('leases'), [])
  assert.equal(git(cwd, 'worktree', 'list', '--porcelain'), refs)
  assert.equal(runtime.starts.length, 1)

  const reason = '需要独立的审阅交付'
  const second = await current.delegate({ isolation: 'worktree', allowNewReason: reason })
  assert.equal(runtime.starts.length, 2)
  assert.notEqual(second.subagentId, active.subagentId)
  assert.equal(facility.rows('delegates').find(({ childId }) => childId === second.subagentId).allowNewReason, reason)
  assert.equal((await statusRow(current, second.subagentId)).allowNewReason, reason)
})

test('尚未收到激活回执的并发派发不会被当成可复用的闲置代理', async (t) => {
  const cwd = repository(t)
  const runtime = host(t, cwd)
  const current = runtime.mount()
  const entered = deferred()
  const release = deferred()
  runtime.beforeActivation(async (row) => {
    if (row.id === 'child-1') {
      entered.resolve()
      await release.promise
    }
  })
  const first = current.delegate({ isolation: 'shared' })
  try {
    await entered.promise
    const second = await current.delegate({ isolation: 'shared', writeScope: ['other.txt'] })
    assert.equal(second.subagentId, 'child-2')
  } finally {
    release.resolve()
    assert.equal((await first).subagentId, 'child-1')
  }
  assert.equal(runtime.starts.length, 2)
})

test('编辑校验跨根、运行中实时扩域与禁切只读、宿主仍活跃、旧只读配置忽略、冲突及已回收工作树', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  // Legacy plugin config carrying readOnlyEnabled: false is ignored.
  const runtime = host(t, cwd, { storageDomain: facility, config: { readOnlyEnabled: false } })
  const rootB = runtime.root('root-b')
  const current = runtime.mount()
  const first = await current.delegate({ isolation: 'shared' })
  const row = runtime.start()
  const next = { writeScope: ['other.txt'] }
  const original = only(facility.rows('leases'))
  await assert.rejects(current.edit(row.id, next, rootB), /只能编辑当前根会话直接委派/)
  await assert.rejects(current.edit(row.id, { readOnly: true }), /运行中的子代理不支持切换 readOnly/)
  assert.deepEqual(facility.rows('leases'), [original])
  const expanded = await current.edit(row.id, { writeScope: ['live-extra.txt'] })
  assert.equal(expanded.appliedLive, true)
  assert.deepEqual(expanded.writeScope, [target, 'live-extra.txt'])
  const expandedLease = only(facility.rows('leases'))
  assert.equal(expandedLease.leaseId, original.leaseId)
  assert.deepEqual(expandedLease.entries.map(({ path: entry }) => path.basename(entry)).toSorted(),
    [target, 'live-extra.txt'].toSorted())
  const liveRow = facility.rows('delegates').find(({ childId }) => childId === row.id)
  assert.deepEqual(liveRow.writeScope, [target, 'live-extra.txt'])
  await runtime.end(row)
  assert.deepEqual(facility.rows('leases'), [])
  runtime.activate(row)
  await assert.rejects(current.edit(row.id, next), /不处于可编辑的闲置状态/)
  runtime.pause(row)
  const switchedReadOnly = await current.edit(row.id, { readOnly: true })
  assert.deepEqual((await statusRow(current, row.id)).pendingNextTurn, { readOnly: true, writeScope: [] })
  const blocker = await current.delegate({ isolation: 'shared', ...next }, rootB)
  await assert.rejects(current.edit(row.id, { ...next, readOnly: false }), { code: 'write-scope-conflict' })
  assert.deepEqual((await statusRow(current, row.id)).pendingNextTurn, { readOnly: true, writeScope: [] })
  assert.equal(only(facility.rows('leases')).ownerId, blocker.subagentId)

  const isolated = await current.delegate({ isolation: 'worktree', allowNewReason: '验证回收后的编辑门禁' })
  const treeWorker = runtime.start(2)
  fs.writeFileSync(path.join(treeWorker.cwd, target), '交付\n')
  git(treeWorker.cwd, 'add', '--', target)
  git(treeWorker.cwd, 'commit', '-m', 'Delivery')
  await runtime.end(treeWorker)
  // This case covers an already-recycled worktree, so it opts into the explicit
  // cleanup path; the reusable default (kept and synced) is covered by the closed-loop tests.
  const merged = await current.manage({ action: 'merge', worktreeId: isolated.worktree.id, strategy: 'ff-only', deleteAfterMerge: true })
  assert.equal(merged.ok, true)
  assert.equal(merged.worktree.state, 'merged')
  await assert.rejects(current.edit(treeWorker.id, next), /worktree-child-locked/)
})

for (const scenario of [
  { name: '缩窄写域', first: [target, 'extra.txt'], next: [target] },
  { name: '扩充写域', first: [target], next: [target, 'extra.txt'] },
  { name: '写切只读', first: [target], next: [] },
  { name: '只读切写', first: [], next: [target] },
]) {
  test(`编辑与手工续跑事务：${scenario.name}`, async (t) => {
    const cwd = repository(t)
    const facility = persistentFacility()
    const runtime = host(t, cwd, { storageDomain: facility })
    const current = runtime.mount()
    const initialMode = { readOnly: scenario.first.length === 0, writeScope: scenario.first }
    const nextMode = { readOnly: scenario.next.length === 0, writeScope: scenario.next }
    await current.delegate({ isolation: 'shared', ...initialMode })
    const row = runtime.start()
    await runtime.end(row)
    const original = await statusRow(current, row.id)
    const edited = await current.edit(row.id, nextMode)
    const tree = scenario.name === '只读切写' ? only(facility.rows('worktrees')) : null
    const expectedPending = tree
      ? { ...nextMode, isolation: 'worktree', cwd: tree.execCwd, worktreeId: tree.id }
      : nextMode
    assert.deepEqual(edited, {
      action: 'edit', childId: row.id, parentId: 'root-a', pendingNextTurn: expectedPending,
    })
    const staged = await statusRow(current, row.id)
    assert.deepEqual(staged.pendingNextTurn, expectedPending)
    assert.deepEqual(staged.writeScope, initialMode.writeScope)
    assert.equal(staged.readOnly, initialMode.readOnly)
    assert.equal(staged.leaseId, original.leaseId)
    assert.deepEqual(facility.rows('leases'), [])
    assert.deepEqual(only(facility.rows('delegates')).pendingNextTurn, expectedPending)

    let resumed
    await current.sendMessage(row.name, async () => {
      const delivering = await statusRow(current, row.id)
      assert.deepEqual(delivering.writeScope, nextMode.writeScope)
      assert.equal(delivering.readOnly, nextMode.readOnly)
      assert.equal(delivering.pendingNextTurn ?? null, null)
      assert.equal(delivering.leaseState, nextMode.readOnly ? 'none' : 'held')
      if (nextMode.readOnly) {
        assert.deepEqual(facility.rows('leases'), [])
      } else {
        const entries = only(facility.rows('leases')).entries.map(({ path: entry }) => path.basename(entry))
        assert.deepEqual(entries.toSorted(), nextMode.writeScope.toSorted())
      }
      await assert.rejects(current.edit(row.id, nextMode), /尚未结算或正在唤醒/)
      resumed = await runtime.resume(row)
      return { isError: false, value: { messageId: 'edited-resume' } }
    })
    await runtime.end(resumed)
    assert.deepEqual(facility.rows('leases'), [])
    assert.equal((await statusRow(current, row.id)).attemptSeq, 2)
  })
}

test('冷恢复沿用待编辑配置；换租冲突及明确拒投保留配置，未知投递保留新租约', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const first = runtime.mount()
  await first.delegate({ isolation: 'shared' })
  const row = runtime.start()
  await runtime.end(row)
  const nextMode = { readOnly: false, writeScope: ['extra.txt'] }
  await first.edit(row.id, nextMode)
  await first.dispose()
  runtime.coldStop(row, 'completed')
  const current = runtime.mount()
  assert.deepEqual((await statusRow(current, row.id)).pendingNextTurn, nextMode)
  const other = runtime.root('root-b')
  await current.delegate({ isolation: 'shared', writeScope: nextMode.writeScope }, other)
  const blockerLease = only(facility.rows('leases'))
  const mustNotDeliver = async () => assert.fail('冲突或未知回执不能进入宿主投递')
  await assert.rejects(current.sendMessage(row.name, mustNotDeliver), { code: 'write-scope-conflict' })
  assert.deepEqual(facility.rows('leases'), [blockerLease])
  assert.deepEqual((await statusRow(current, row.id)).pendingNextTurn, nextMode)
  await runtime.end(runtime.start(1))

  const error = { isError: true, error: { message: '宿主明确拒投' } }
  assert.equal(await current.sendMessage(row.name, async () => error), error)
  const rolledBack = await statusRow(current, row.id)
  assert.equal(rolledBack.leaseState, 'released')
  assert.deepEqual(rolledBack.writeScope, [target])
  assert.deepEqual(rolledBack.pendingNextTurn, nextMode)
  assert.deepEqual(facility.rows('leases'), [])
  assert.equal(facility.rows('actions').some(({ kind }) => kind === 'resume'), false)

  await assert.rejects(current.sendMessage(row.name, async () => { throw new Error('宿主未返回投递回执') }), /宿主未返回/)
  assert.equal(only(facility.rows('actions').filter(({ kind }) => kind === 'resume')).phase, 'unknown')
  assert.equal(path.basename(only(only(facility.rows('leases')).entries).path), 'extra.txt')
  assert.equal((await statusRow(current, row.id)).pendingNextTurn ?? null, null)
  await assert.rejects(current.sendMessage(row.name, mustNotDeliver), /in-flight|unknown/)
})

test('冷重挂后自动重试沿用手工续跑已生效的写域', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const first = runtime.mount()
  await first.delegate({ isolation: 'shared' })
  const row = runtime.start()
  await runtime.end(row)
  await first.edit(row.id, { writeScope: ['edited.txt'] })
  let resumed
  await first.sendMessage(row.name, async () => {
    resumed = await runtime.resume(row)
    return { isError: false, value: { messageId: 'manual-edit' } }
  })
  await first.dispose()
  const current = runtime.mount()
  assert.deepEqual((await statusRow(current, row.id)).writeScope, ['edited.txt'])
  runtime.onPrompt(() => {
    const lease = only(facility.rows('leases'))
    assert.equal(lease.ownerId, row.id)
    assert.equal(path.basename(only(lease.entries).path), 'edited.txt')
    return { messageId: 'retry-edited' }
  })
  await runtime.end(resumed, 'error')
  assert.equal(only(runtime.prompts).childSessionId, row.id)
  const retried = await statusRow(current, row.id)
  assert.deepEqual(retried.writeScope, ['edited.txt'])
  assert.equal(retried.attemptSeq, 3)
  assert.equal(retried.leaseState, 'held')
})

test('冷重启自愈：已推进到 run-2 的终态委派清空历史 accepted 的 run-1 唤醒，动作标 done 且主代理可再次唤醒', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const first = runtime.mount()
  await first.delegate({ isolation: 'shared' })
  const row = runtime.start()
  await runtime.end(row)
  await first.dispose()
  runtime.coldStop(row, 'completed')

  // Reproduce the historical stuck shape: the delegate already settled on run-2 while
  // its durable wake action still reserves run-1 and remains accepted.
  const key = 'resume:root-a:' + row.id + ':run-1'
  const now = Date.now()
  const delegate = only(facility.rows('delegates'))
  assert.equal(delegate.wakeActionKey, null)
  facility.seed('delegates', {
    ...delegate, dispatchState: 'ended', leaseState: 'released', runId: row.id + '-run-2',
    wakeActionKey: key, endedAt: now, updatedAt: now,
  })
  facility.seed('actions', {
    key, kind: 'resume', phase: 'accepted', runId: row.runId, attemptSeq: 1,
    rootSessionId: 'root-a', parentId: 'root-a', childId: row.id,
    createdAt: now, updatedAt: now,
  })
  assert.equal(facility.rows('actions').find((action) => action.key === key).phase, 'accepted')

  const current = runtime.mount()
  const summary = await current.summary({ childId: row.id })
  assert.equal(summary.counts.awaitingRun, 0)
  assert.equal(summary.counts.ended, 1)
  assert.equal(summary.items[0].state, 'ended')
  const healed = only(facility.rows('delegates'))
  assert.equal(healed.wakeActionKey, null)
  assert.equal(healed.dispatchState, 'ended')
  assert.equal(healed.runId, row.id + '-run-2')
  assert.equal(facility.rows('actions').find((action) => action.key === key).phase, 'done')
  assert.deepEqual(facility.rows('leases'), [])
  assert.equal(runtime.warnings.some((line) => /恢复保护状态失败|无法结算/.test(line)), false)

  assert.equal((await current.preMessage(row.name)).kind, 'continue')
  const receipt = await current.sendMessage(row.name, async () => {
    const inFlight = await statusRow(current, row.id)
    assert.equal(inFlight.dispatchState, 'running')
    assert.equal(inFlight.leaseState, 'held')
    assert.equal(inFlight.attemptSeq, 2)
    assert.equal(inFlight.runId, null, 'the new wake has not been claimed by a host run yet')
    assert.equal(only(facility.rows('leases')).ownerId, row.id)
    return { isError: false, value: { messageId: 'p0-3-wake' } }
  })
  assert.equal(receipt.value.messageId, 'p0-3-wake')
  const wake = facility.rows('actions').find((action) => action.kind === 'resume' && action.runId === row.id + '-run-2')
  assert.equal(wake?.key, 'resume:root-a:' + row.id + ':' + row.id + '-run-2')
  assert.equal(wake.phase, 'accepted')
})

// ---- Leaf W2: real Git end-to-end closed loop for reusable worktrees ----------------

test('Leaf W2 真实 Git 闭环：默认合回保留 synced，主线前进后直接 send_message 原位对齐复用同一子代理，第二轮 merge+deleteAfterMerge 干净清理', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const current = runtime.mount()
  const first = await current.delegate({ isolation: 'worktree' })
  const row = runtime.start(0)
  assert.equal(first.subagentId, row.id)
  assert.equal(fs.existsSync(first.worktree.path), true)

  // Round 1: the child writes and commits inside its isolated checkout.
  fs.writeFileSync(path.join(row.cwd, target), '第一轮交付\n')
  git(row.cwd, 'add', '--', target)
  git(row.cwd, 'commit', '-m', 'Round one delivery')
  await runtime.end(row)
  const ready = await statusRow(current, row.id)
  assert.equal(ready.worktree.state, 'ready_for_review')
  assert.equal(ready.leaseState, 'released')

  // Default policy: session config omits the field => false => keep + sync in place.
  const merged = await current.manage({ action: 'merge', worktreeId: first.worktree.id, strategy: 'squash' })
  assert.equal(merged.ok, true, JSON.stringify(merged))
  assert.equal(merged.merged, true)
  assert.equal(merged.cleaned, false)
  const firstMain = git(cwd, 'rev-parse', 'HEAD')
  assert.equal(fs.readFileSync(path.join(cwd, target), 'utf8'), '第一轮交付\n')
  assert.equal(merged.worktree.state, 'synced')
  assert.equal(merged.worktree.cleaned, false)
  assert.equal(merged.worktree.baseCommit, firstMain)
  assert.equal(merged.worktree.mergeCommit, firstMain)
  assert.equal(fs.existsSync(first.worktree.path), true, 'the checkout directory is retained')
  assert.equal(git(cwd, 'rev-parse', first.worktree.branch), firstMain, 'the original branch is realigned to mainline HEAD')
  assert.equal(git(cwd, 'rev-parse', first.worktree.branch), git(row.cwd, 'rev-parse', 'HEAD'))
  assert.equal(git(row.cwd, 'branch', '--show-current'), first.worktree.branch)
  assert.equal(git(cwd, 'status', '--porcelain'), '')
  assert.equal(git(row.cwd, 'status', '--porcelain'), '')
  const inspectedSync = await current.manage({ action: 'inspect', worktreeId: first.worktree.id })
  assert.equal(inspectedSync.worktree.state, 'synced')
  assert.equal(inspectedSync.dirty, false)
  assert.equal(inspectedSync.aheadCount, 0)

  // Mainline advances with an unrelated commit after the merge.
  fs.writeFileSync(path.join(cwd, 'main-advance.txt'), 'mainline advance\n')
  git(cwd, 'add', '--', 'main-advance.txt')
  git(cwd, 'commit', '-m', 'main-advance')
  const mainAdvance = git(cwd, 'rev-parse', 'HEAD')
  assert.notEqual(mainAdvance, firstMain)
  assert.equal(git(row.cwd, 'rev-parse', 'HEAD'), firstMain, 'not synced until the wake happens')

  // Preflight no longer refuses the synced child: no worktree-child-locked.
  const pre = await current.preMessage(row.name)
  assert.equal(pre.kind, 'continue')
  assert.doesNotMatch(pre.reason ?? '', /worktree-child-locked/)

  // The main agent directly wakes the SAME child; alignment happens before host delivery.
  let headAtDelivery, baseAtDelivery
  let resumed
  let deliveries = 0
  const receipt = await current.sendMessage(row.name, async () => {
    deliveries += 1
    headAtDelivery = git(row.cwd, 'rev-parse', 'HEAD')
    baseAtDelivery = facility.rows('worktrees').find((tree) => tree.id === first.worktree.id).baseCommit
    resumed = await runtime.resume(row)
    return { isError: false, value: { messageId: 'w2-resume' } }
  })
  assert.equal(receipt.value.messageId, 'w2-resume')
  assert.equal(headAtDelivery, mainAdvance, 'syncToHead fast-forwarded the retained checkout before the host delivered')
  assert.equal(baseAtDelivery, mainAdvance, 'the synced base commit was persisted before delivery')
  assert.equal(git(row.cwd, 'rev-parse', 'HEAD'), mainAdvance)
  assert.equal(git(cwd, 'rev-parse', first.worktree.branch), mainAdvance, 'the original branch followed in place')
  assert.equal(git(row.cwd, 'status', '--porcelain'), '')
  assert.ok(fs.existsSync(path.join(row.cwd, 'main-advance.txt')), 'the retained tree now contains the mainline advance')
  assert.equal(runtime.starts.length, 1, 'same child resumed; no new activation')
  assert.equal(deliveries, 1, 'the host received exactly one resume delivery for the same child')
  assert.equal(resumed.runId, row.id + '-run-2')
  const active = await statusRow(current, row.id)
  assert.equal(active.childId, row.id)
  assert.equal(active.dispatchState, 'running')
  assert.equal(active.attemptSeq, 2)
  assert.equal(active.runId, row.id + '-run-2')
  assert.equal(active.worktree.state, 'active', 'the synced tree reopened in place when the child started')
  assert.equal(active.worktree.id, first.worktree.id)
  assert.equal(fs.existsSync(first.worktree.path), true)

  // Round 2: the child edits the now-current checkout and commits on top of main-advance.
  fs.writeFileSync(path.join(row.cwd, target), '第二轮交付\n')
  fs.writeFileSync(path.join(row.cwd, 'second-round.txt'), 'extra from round two\n')
  git(row.cwd, 'add', '--', target, 'second-round.txt')
  git(row.cwd, 'commit', '-m', 'Round two delivery')
  await runtime.end(resumed)
  const readyAgain = await statusRow(current, row.id)
  assert.equal(readyAgain.worktree.state, 'ready_for_review')
  assert.equal(readyAgain.leaseState, 'released')
  assert.equal(readyAgain.worktree.id, first.worktree.id)
  const beforeSecond = await current.manage({ action: 'inspect', worktreeId: first.worktree.id })
  assert.equal(beforeSecond.aheadCount, 1, 'round two is exactly one commit ahead of the realigned mainline base')
  assert.equal(beforeSecond.dirty, false)

  // Final cleanup: an explicit merge (not squash) + deleteAfterMerge: true deletes both directory and branch cleanly.
  const final = await current.manage({ action: 'merge', worktreeId: first.worktree.id, strategy: 'merge', deleteAfterMerge: true })
  assert.equal(final.ok, true, JSON.stringify(final))
  assert.equal(final.merged, true)
  assert.equal(final.cleaned, true)
  assert.equal(final.worktree.state, 'merged')
  assert.deepEqual(final.conflictFiles ?? [], [])
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), final.mergeCommit)
  assert.equal(git(cwd, 'rev-parse', 'HEAD^1'), mainAdvance, 'the second round merged on top of the advanced mainline, not the stale base')
  assert.equal(fs.readFileSync(path.join(cwd, target), 'utf8'), '第二轮交付\n')
  assert.equal(fs.readFileSync(path.join(cwd, 'second-round.txt'), 'utf8'), 'extra from round two\n')
  assert.equal(fs.readFileSync(path.join(cwd, 'main-advance.txt'), 'utf8'), 'mainline advance\n')
  assert.equal(fs.existsSync(first.worktree.path), false, 'the retained directory was deleted on final cleanup')
  assert.equal(git(cwd, 'branch', '--list', first.worktree.branch), '', 'the original branch was deleted on final cleanup')
  assert.equal(git(cwd, 'status', '--porcelain'), '')
})

test('Leaf W2 真实 Git 负例：synced 工作树被改脏后直接 send_message 被 worktree-dirty 拒绝且不建租约、不覆盖改动', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const current = runtime.mount()
  const first = await current.delegate({ isolation: 'worktree' })
  const row = runtime.start(0)
  fs.writeFileSync(path.join(row.cwd, target), '已提交交付\n')
  git(row.cwd, 'add', '--', target)
  git(row.cwd, 'commit', '-m', 'Committed delivery')
  await runtime.end(row)
  const merged = await current.manage({ action: 'merge', worktreeId: first.worktree.id, strategy: 'squash' })
  assert.equal(merged.ok, true, JSON.stringify(merged))
  assert.equal(merged.worktree.state, 'synced')
  const syncedHead = git(row.cwd, 'rev-parse', 'HEAD')
  const beforeStatus = await statusRow(current, row.id)
  const beforeTrees = facility.rows('worktrees')
  const beforeLeases = facility.rows('leases')
  const beforeActions = facility.rows('actions')
  assert.equal(beforeLeases.length, 0)

  // An accidental local edit inside the retained checkout: the wake must refuse and never overwrite it.
  fs.writeFileSync(path.join(row.cwd, target), '未提交的本地改动\n')
  fs.writeFileSync(path.join(row.cwd, 'scratch-untracked.txt'), '未跟踪草稿\n')
  let delivered = 0
  await assert.rejects(
    current.sendMessage(row.name, async () => { delivered += 1; return { isError: false, value: { messageId: 'never' } } }),
    (error) => /worktree-dirty|未提交改动/.test(String(error?.message ?? error)),
  )
  assert.equal(delivered, 0, 'the host was never asked to deliver')
  assert.equal(runtime.prompts.length, 0, 'no prompt reached the child')
  assert.equal(runtime.starts.length, 1, 'no new activation was created')
  assert.equal(fs.readFileSync(path.join(row.cwd, target), 'utf8'), '未提交的本地改动\n', 'the dirty edit is preserved untouched')
  assert.equal(fs.readFileSync(path.join(row.cwd, 'scratch-untracked.txt'), 'utf8'), '未跟踪草稿\n')
  assert.equal(git(row.cwd, 'rev-parse', 'HEAD'), syncedHead, 'HEAD was never moved')
  assert.deepEqual(git(row.cwd, 'status', '--porcelain').split('\n').sort(), ['M ' + target, '?? scratch-untracked.txt'].sort())
  assert.deepEqual(facility.rows('leases'), beforeLeases, 'no write lease was created')
  assert.deepEqual(facility.rows('worktrees'), beforeTrees, 'the synced worktree record is untouched')
  assert.deepEqual(facility.rows('actions'), beforeActions, 'no resume action was recorded')
  const afterStatus = await statusRow(current, row.id)
  assert.equal(afterStatus.dispatchState, beforeStatus.dispatchState)
  assert.equal(afterStatus.attemptSeq, beforeStatus.attemptSeq)
  assert.equal(afterStatus.leaseState, beforeStatus.leaseState)
  assert.equal(afterStatus.worktree.state, 'synced')
  const inspectedDirty = await current.manage({ action: 'inspect', worktreeId: first.worktree.id })
  assert.equal(inspectedDirty.dirty, true)
  assert.equal(inspectedDirty.worktree.state, 'synced')
  assert.equal(inspectedDirty.worktree.baseCommit, syncedHead)
})
