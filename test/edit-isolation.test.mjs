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
    mount, start: (index = 0) => starts[index], starts, prompts, warnings, notices, observations, released, root, setCalls,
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
    async end(row, stopReason = 'completed') {
      if (agents.has(row.id)) agents.get(row.id).status = 'idle'
      row.session.log.push({ type: 'turn/end', data: { reason: { kind: stopReason } } })
      await publish('subagent/end', childInfo(row, stopReason))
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

const only = (rows) => { assert.equal(rows.length, 1); return rows[0] }
const statusRow = async (plugin, childId) => only((await plugin.status(childId)).items)
const userMessage = () => ({ id: 'follow-up', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续处理' }] })
const cwdNotice = (decision) => decision.messages.find((item) => item?.source?.kind === 'orchestrator-cwd-change')
const pathUnder = (child, parent) => path.resolve(child).toLowerCase().startsWith(path.resolve(parent).toLowerCase())
const resumeWithin = async (runtime, plugin, row, messageId) => {
  let resumed
  await plugin.sendMessage(row.name, async () => {
    resumed = await runtime.resume(row)
    return { isError: false, value: { messageId } }
  })
  return resumed
}

test('readOnly 切回可写：会话默认隔离为 worktree 时自动分配并切换目录', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const plugin = runtime.mount()
  await plugin.delegate({ readOnly: true })
  const row = runtime.start()
  await runtime.end(row)

  const result = await plugin.editResult(row.id, { readOnly: false, writeScope: [target] })
  const tree = only(facility.rows('worktrees'))
  const pending = result.details.pendingNextTurn
  assert.equal(pending.readOnly, false)
  assert.equal(pending.isolation, 'worktree')
  assert.equal(pending.worktreeId, tree.id)
  assert.equal(pending.cwd, tree.execCwd)
  assert.deepEqual(pending.writeScope, [target])
  assert.match(result.content[0].text, /按会话默认分配独立工作树/)
  assert.ok(result.content[0].text.includes(tree.id))

  const resumed = await resumeWithin(runtime, plugin, row, 'auto-worktree')
  assert.equal(runtime.setCalls.length, 1)
  assert.equal(runtime.setCalls[0].to, tree.execCwd)
  const held = only(facility.rows('leases'))
  assert.deepEqual(held.entries.map((entry) => path.basename(entry.path)), [target])
  assert.ok(held.entries.every((entry) => pathUnder(entry.path, tree.execCwd)))
  assert.equal(only(facility.rows('worktrees')).state, 'active')

  const agent = runtime.agentOf(row.id)
  const decision = await plugin.preStep(agent, [userMessage()])
  assert.equal(decision.kind, 'enter')
  const notice = cwdNotice(decision)
  assert.ok(notice)
  assert.ok(notice.content[0].text.includes(tree.execCwd))
  assert.match(notice.content[0].text, /当前工作目录已切换至/)
  assert.equal(cwdNotice(await plugin.preStep(agent, [userMessage()])), undefined)

  await runtime.end(resumed)
  assert.equal(facility.rows('leases').length, 0)
  assert.equal((await statusRow(plugin, row.id)).dispatchState, 'ended')
})

test('readOnly 切回可写：会话关闭 worktreeIsolationEnabled 时留在源目录', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility, config: { worktreeIsolationEnabled: false } })
  const plugin = runtime.mount()
  await plugin.delegate({ readOnly: true })
  const row = runtime.start()
  await runtime.end(row)

  const edited = await plugin.edit(row.id, { readOnly: false, writeScope: [target] })
  assert.deepEqual(edited.pendingNextTurn, { readOnly: false, writeScope: [target] })
  assert.equal(facility.rows('worktrees').length, 0)
  const resumed = await resumeWithin(runtime, plugin, row, 'stay-shared')
  assert.equal(runtime.setCalls.length, 0)
  const lease = only(facility.rows('leases'))
  assert.deepEqual(lease.entries.map((entry) => path.basename(entry.path)), [target])
  assert.ok(lease.entries.every((entry) => pathUnder(entry.path, cwd)))
  await runtime.end(resumed)
  assert.equal(facility.rows('leases').length, 0)
})

test('非 Git 目录：显式切换 worktree 明确报错，只读切回可写沿用 shared', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrator-edit-plain-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const plugin = runtime.mount()
  await plugin.delegate({ readOnly: true })
  const row = runtime.start()
  await runtime.end(row)

  await assert.rejects(plugin.edit(row.id, { isolation: 'worktree' }), (error) => {
    assert.equal(error.code, 'not-git-repo')
    assert.match(error.message, /当前目录不在 Git 仓库中/)
    return true
  })
  assert.equal((await statusRow(plugin, row.id)).pendingNextTurn ?? null, null)
  assert.equal(facility.rows('worktrees').length, 0)

  const edited = await plugin.edit(row.id, { readOnly: false, writeScope: [target] })
  assert.equal(edited.pendingNextTurn.readOnly, false)
  assert.equal(edited.pendingNextTurn.worktreeId ?? null, null)
  assert.equal(edited.pendingNextTurn.isolation ?? 'shared', 'shared')
  assert.equal(facility.rows('worktrees').length, 0)
})

test('edit isolation 校验：只读互斥、retire 冲突、运行中与 query 拒绝', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const plugin = runtime.mount()
  await plugin.delegate({ readOnly: true })
  const row = runtime.start()
  await assert.rejects(plugin.edit(row.id, { isolation: 'shared' }), /运行中的子代理不支持切换 isolation/)
  await runtime.end(row)

  await assert.rejects(plugin.edit(row.id, { readOnly: true, isolation: 'worktree' }), (error) => {
    assert.equal(error.code, 'isolation-invalid')
    assert.match(error.message, /只读任务不支持强制独立 Worktree/)
    return true
  })
  await assert.rejects(plugin.edit(row.id, { retire: true, isolation: 'shared' }), /retire: true 不能与 isolation 同时使用/)
  await assert.rejects(plugin.edit(row.id, { isolation: 'elsewhere' }), (error) => error?.code === 'isolation-invalid')
  await assert.rejects(plugin.execute('delegate_status', { childId: row.id, isolation: 'shared' }), /未指定 action/)
  await assert.rejects(plugin.edit(row.id, { retire: true, readOnly: true, isolation: 'worktree' }), /不能与/)
  const state = await statusRow(plugin, row.id)
  assert.equal(state.pendingNextTurn ?? null, null)
  assert.equal(facility.rows('worktrees').length, 0)
  assert.equal(facility.rows('leases').length, 0)
})

test('可写工作树切只读：下一轮回源目录，未合回工作树保留且仍可管理', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const plugin = runtime.mount()
  const active = await plugin.delegate({ isolation: 'worktree', writeScope: [target] })
  const row = runtime.start()
  const tree = only(facility.rows('worktrees'))
  assert.equal(active.worktree.id, tree.id)
  fs.writeFileSync(path.join(tree.execCwd, target), '未合回交付\n')
  await runtime.end(row)

  const result = await plugin.editResult(row.id, { readOnly: true })
  const pending = result.details.pendingNextTurn
  assert.equal(pending.readOnly, true)
  assert.equal(pending.isolation, 'shared')
  assert.equal(pending.worktreeId, null)
  assert.equal(pending.cwd, cwd)
  assert.deepEqual(pending.writeScope, [])
  assert.ok(result.content[0].text.includes(tree.id))
  assert.match(result.content[0].text, /保留在 worktree_manage/)

  const listing = await plugin.manage({ action: 'list' })
  assert.equal(listing.worktrees.find((item) => item.id === tree.id)?.state, 'ready_for_review')
  assert.equal((await plugin.manage({ action: 'inspect', worktreeId: tree.id })).ok, true)
  assert.equal(fs.existsSync(tree.worktreePath), true)
  assert.notEqual(git(tree.execCwd, 'status', '--porcelain'), '')

  const resumed = await resumeWithin(runtime, plugin, row, 'to-readonly')
  assert.equal(runtime.setCalls.at(-1).to, cwd)
  assert.equal(facility.rows('leases').length, 0)
  const decision = await plugin.preStep(runtime.agentOf(row.id), [userMessage()])
  assert.equal(decision.kind, 'enter')
  assert.ok(cwdNotice(decision).content[0].text.includes(cwd))

  await runtime.end(resumed)
  const after = await statusRow(plugin, row.id)
  assert.equal(after.readOnly, true)
  assert.equal(after.worktree ?? null, null)
  const closed = await plugin.manage({ action: 'list', includeClosed: true })
  assert.equal(closed.worktrees.find((item) => item.id === tree.id)?.state, 'ready_for_review')
  assert.equal(fs.existsSync(tree.worktreePath), true)
  assert.equal(fs.existsSync(path.join(tree.execCwd, target)), true)
})

test('冷重启续跑：激活前切换到目标工作目录并重验写租约，注入一次目录提示', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const first = runtime.mount()
  await first.delegate({ isolation: 'shared', writeScope: [target] })
  const row = runtime.start()
  await runtime.end(row)
  const edited = await first.edit(row.id, { isolation: 'worktree' })
  const tree = only(facility.rows('worktrees'))
  assert.equal(edited.pendingNextTurn.worktreeId, tree.id)
  assert.equal(edited.pendingNextTurn.cwd, tree.execCwd)

  await first.dispose()
  runtime.coldStop(row, 'completed')
  const current = runtime.mount()
  assert.equal(runtime.setCalls.length, 0)

  let resumed
  await current.sendMessage(row.name, async () => {
    const waking = await statusRow(current, row.id)
    assert.equal(waking.leaseState, 'held')
    assert.equal(runtime.setCalls.length, 0)
    const held = only(facility.rows('leases'))
    assert.equal(path.basename(held.entries[0].path), target)
    assert.ok(held.entries.every((entry) => pathUnder(entry.path, tree.execCwd)))
    resumed = await runtime.resume(row)
    return { isError: false, value: { messageId: 'cold-worktree' } }
  })
  assert.equal(runtime.setCalls.length, 0)
  const decision = await current.preStep(runtime.agentOf(row.id), [userMessage()])
  assert.equal(decision.kind, 'enter')
  assert.equal(runtime.setCalls.length, 1)
  assert.equal(runtime.setCalls[0].to, tree.execCwd)
  const notice = cwdNotice(decision)
  assert.ok(notice)
  assert.ok(notice.content[0].text.includes(tree.execCwd))
  assert.match(notice.content[0].text, /cd/)
  await runtime.end(resumed)
  assert.equal(facility.rows('leases').length, 0)
  assert.equal(only(facility.rows('delegates')).worktreeId, tree.id)
})

test('shared 与 worktree 双向切换保留旧树，健康树复用，清理后同一子代理绑定新树', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const plugin = runtime.mount()
  await plugin.delegate({ isolation: 'shared', writeScope: [target] })
  const row = runtime.start(0)
  await runtime.end(row)

  const toTree = await plugin.editResult(row.id, { isolation: 'worktree' })
  const treeA = toTree.details.pendingNextTurn.worktreeId
  assert.ok(treeA)
  assert.match(toTree.content[0].text, /新建独立工作树/)
  assert.ok(toTree.content[0].text.includes(treeA))
  let resumed = await resumeWithin(runtime, plugin, row, 'tree-a')
  await runtime.end(resumed)

  const treeRow = only(facility.rows('worktrees'))
  assert.equal(treeRow.id, treeA)
  assert.equal(treeRow.childId, row.id)
  assert.equal(runtime.setCalls.at(-1).to, treeRow.execCwd)
  fs.writeFileSync(path.join(treeRow.execCwd, target), '未合回交付\n')
  assert.notEqual(git(treeRow.execCwd, 'status', '--porcelain'), '')

  const toShared = await plugin.editResult(row.id, { isolation: 'shared' })
  assert.equal(toShared.details.pendingNextTurn.isolation, 'shared')
  assert.equal(toShared.details.pendingNextTurn.worktreeId, null)
  assert.equal(toShared.details.pendingNextTurn.cwd, cwd)
  assert.ok(toShared.content[0].text.includes(treeA))
  assert.match(toShared.content[0].text, /保留在 worktree_manage/)
  assert.equal((await plugin.manage({ action: 'inspect', worktreeId: treeA })).ok, true)
  assert.equal(fs.existsSync(treeRow.worktreePath), true)
  assert.equal(fs.existsSync(path.join(treeRow.execCwd, target)), true)

  resumed = await resumeWithin(runtime, plugin, row, 'shared-again')
  await runtime.end(resumed)
  assert.equal(runtime.setCalls.at(-1).to, cwd)
  assert.equal(fs.existsSync(treeRow.worktreePath), true)
  assert.equal((await plugin.manage({ action: 'list' })).worktrees.some((item) => item.id === treeA), true)

  const reused = await plugin.editResult(row.id, { isolation: 'worktree' })
  assert.equal(reused.details.pendingNextTurn.worktreeId, treeA)
  assert.match(reused.content[0].text, /复用原独立工作树/)
  resumed = await resumeWithin(runtime, plugin, row, 'tree-a-reused')
  await runtime.end(resumed)
  assert.equal(only(facility.rows('worktrees')).id, treeA)

  await plugin.edit(row.id, { isolation: 'shared' })
  resumed = await resumeWithin(runtime, plugin, row, 'shared-before-discard')
  await runtime.end(resumed)
  const discarded = await plugin.manage({ action: 'discard', worktreeId: treeA, force: true })
  assert.equal(discarded.ok, true)
  assert.equal(fs.existsSync(treeRow.worktreePath), false)

  const fresh = await plugin.editResult(row.id, { isolation: 'worktree' })
  const treeB = fresh.details.pendingNextTurn.worktreeId
  assert.ok(treeB)
  assert.notEqual(treeB, treeA)
  assert.match(fresh.content[0].text, /新建独立工作树/)
  resumed = await resumeWithin(runtime, plugin, row, 'tree-b')
  const treeBRow = facility.rows('worktrees').find((item) => item.id === treeB)
  assert.equal(runtime.setCalls.at(-1).to, treeBRow.execCwd)
  await runtime.end(resumed)
  assert.equal(only(facility.rows('delegates')).worktreeId, treeB)
  assert.equal(facility.rows('worktrees').find((item) => item.id === treeA).state, 'discarded')
})

test('跨目录切换按目标 cwd 重新校验写租约：目标目录冲突时拒绝并保留原配置', async (t) => {
  const cwd = repository(t)
  const facility = persistentFacility()
  const runtime = host(t, cwd, { storageDomain: facility })
  const plugin = runtime.mount()
  await plugin.delegate({ isolation: 'worktree', writeScope: [target] })
  const row = runtime.start(0)
  const tree = only(facility.rows('worktrees'))
  await runtime.end(row)

  const other = runtime.root('root-b')
  await plugin.delegate({ isolation: 'shared', writeScope: [target] }, other)
  const blocker = runtime.start(1)
  await assert.rejects(plugin.edit(row.id, { isolation: 'shared' }), (error) => error?.code === 'write-scope-conflict')
  const untouched = await statusRow(plugin, row.id)
  assert.equal(untouched.pendingNextTurn ?? null, null)
  assert.equal(untouched.worktree.id, tree.id)
  assert.equal(only(facility.rows('worktrees')).state, 'ready_for_review')

  await runtime.end(blocker)
  const edited = await plugin.edit(row.id, { isolation: 'shared' })
  assert.equal(edited.pendingNextTurn.isolation, 'shared')
  assert.equal(edited.pendingNextTurn.worktreeId, null)
  assert.equal(edited.pendingNextTurn.cwd, cwd)
})
