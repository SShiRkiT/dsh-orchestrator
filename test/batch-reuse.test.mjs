import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createSupervisor } from '../lib/supervise.js'

// Real plugin entry, tools, hooks, leases and Git I/O. Only host services are simulated.
const stubs = {
  '@deepseek-ai/schemastery': `
    const chain = () => Object.fromEntries(['default', 'volatile', 'description', 'min', 'max', 'step']
      .map((key) => [key, chain]))
    export default { object: chain, boolean: chain, string: chain, number: chain, array: chain }
  `,
  '@deepseek-ai/dsh-tools': 'export const defineTool = (spec) => spec',
  '@deepseek-ai/dsh-llm': `
    let next = 0
    export const createUserMessage = (input) => ({ id: 'stub-message-' + (++next), role: 'user', ...input })
  `,
}
const importHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(stubs, specifier)) {
      return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
const { apply, DEFAULT_ALLOWED_TOOLS } = await import('../lib/index.js')
let reuse = null
let reuseError = null
try { reuse = await import('../lib/batch-reuse.js') } catch (error) { reuseError = error }
test.after(() => importHook.deregister())

const route = { provider: 'test', model: 'test' }
const completed = { stopReason: 'completed', output: [{ type: 'text', text: '完成' }] }
const drain = () => new Promise((resolve) => setImmediate(resolve))
async function settle() { for (let i = 0; i < 6; i += 1) await drain() }
async function waitFor(check, label = 'condition', timeout = 3000) {
  const startedAt = Date.now()
  while (!(await check())) {
    if (Date.now() - startedAt > timeout) throw new Error('timed out waiting for ' + label)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  }).trimEnd()
}
function put(cwd, name, text) {
  const filename = path.join(cwd, name)
  fs.mkdirSync(path.dirname(filename), { recursive: true })
  fs.writeFileSync(filename, text)
}
function initialize(cwd) {
  git(cwd, 'init', '--initial-branch=main')
  git(cwd, 'config', 'user.name', 'Batch Reuse Test')
  git(cwd, 'config', 'user.email', 'batch-reuse@example.invalid')
  git(cwd, 'config', 'core.autocrlf', 'false')
  git(cwd, 'config', 'core.hooksPath', '.git/hooks')
  git(cwd, 'config', 'commit.gpgsign', 'false')
  put(cwd, 'nested/result.txt', 'base\n')
  git(cwd, 'add', '.')
  git(cwd, 'commit', '-m', 'Initial')
}

// Durable in-process storageDomain stand-in: tables survive plugin disposal and re-open.
function createStorage() {
  const domains = new Map()
  const storage = { domains, failPut: null, puts: [] }
  storage.facility = {
    async open(spec) {
      let domain = domains.get(spec.name)
      if (!domain) {
        domain = { tables: new Map(Object.keys(spec.tables).map((name) => [name, new Map()])) }
        domains.set(spec.name, domain)
      }
      for (const [name, rows] of domain.tables) {
        if (!spec.tables[name]) throw new Error('storage domain opened with a different table set: ' + name)
      }
      let closed = false
      return {
        table(name) {
          const rows = domain.tables.get(name)
          if (!rows) throw new Error('unknown table ' + name)
          return {
            entries: () => rows.entries(),
            get: (key) => rows.get(key),
            async put(key, value) {
              if (closed) throw new Error('handle closed')
              if (storage.failPut) storage.failPut(spec.name, name, value)
              const parsed = spec.tables[name].valueSchema.parse(structuredClone(value))
              if (parsed.__corrupt === true) throw new Error(`invalid ${name} write`)
              rows.set(key, parsed)
              storage.puts.push({ domain: spec.name, table: name, value: parsed })
            },
            async delete(key) { return rows.delete(key) },
          }
        },
        global: { get: () => spec.global?.initial, async set() {} },
        async close() { closed = true },
      }
    },
  }
  storage.rows = (table) => [...(domains.get('dsh_orchestrator_state')?.tables.get(table)?.values() ?? [])]
  return storage
}

function toolNamed(host, name) {
  const tool = host.tools.find((entry) => entry.name === name)
  assert.ok(tool, `${name} must be registered`)
  return tool
}

function createHost(cwd, {
  config: overrides = {}, storage = null, hostSupportsContinuation = true, omitName = false, omitRunId = false,
  existing = [], runStage = null, jobs = false, delayedStart,
} = {}) {
  const hooks = new Map()
  const tools = []
  const disposers = []
  const starts = []
  const runs = []
  const deliveries = []
  const notices = []
  const warnings = []
  const names = new Map()
  const handles = new Map()
  const continuable = new Set()
  const agentsMap = new Map()
  const sessionsMap = new Map()
  const jobsList = []
  let jobSequence = 0
  let sequence = 0
  const parent = {
    id: 'root', cwd, status: 'idle', session: { header: { cwd } }, inbox: { nextTurn: [], nextStep: [] },
    ctx: { tools: { guard: () => () => {} } },
    followup(message) { notices.push(message) },
  }
  agentsMap.set('root', parent)
  const config = {
    enabled: true, mainAgentCollaborationEnabled: false, childReusePolicy: 'adaptive', childIdleTimeoutMinutes: 5,
    worktreeIsolationEnabled: true, deleteWorktreeAfterMerge: false, readOnlyEnabled: true,
    delegateInheritContextEnabled: false, allowedExternalCwdRoots: [],
    autoRetryEnabled: false, autoRetryMaxAttempts: 0, workerFallbackEnabled: false,
    superviseEnabled: true, superviseIntervalSeconds: 600, superviseMaxNoticesPerChild: 3,
    superviseUnlimited: false, superviseNotifyOnNoProgress: false,
    ...overrides,
  }
  const emit = async (event, payload) => {
    const handler = hooks.get(event)
    if (typeof handler === 'function') return await handler(payload)
    return undefined
  }
  const childRecord = (childId, name, childCwd, runId) => {
    const child = {
      id: childId, name, status: 'idle', options: { subagentDepth: 1 },
      session: { log: [], header: { cwd: childCwd, origin: 'subagent', parentSession: 'root', rootSessionId: 'root', runId } },
    }
    agentsMap.set(childId, child)
    sessionsMap.set(childId, child.session)
    if (name) names.set(name, childId)
    return child
  }
  for (const old of existing) {
    const child = childRecord(old.childId, old.name, old.cwd, old.runId)
    handles.set(old.childId, { child, runId: old.runId, done: true, deferred: { promise: Promise.resolve(completed), resolve() {} } })
    continuable.add(old.childId)
  }
  const ctx = {
    logger: { info() {}, warn: (message) => warnings.push(message) },
    effect: (setup) => { const dispose = setup(); disposers.push(dispose); return () => dispose?.() },
    on: (event, handler) => { hooks.set(event, handler) },
    get: (name) => name === 'storageDomain' && storage ? storage.facility : undefined,
    tools: {
      register: (spec) => { tools.push(spec); return () => {} },
      names: () => ({ known: new Set(DEFAULT_ALLOWED_TOOLS) }),
      getAll: () => DEFAULT_ALLOWED_TOOLS.map((name) => ({ name })),
    },
    agents: { get: (id) => agentsMap.get(id), list: () => [...agentsMap.values()] },
    sessions: { get: (id) => sessionsMap.get(id), flush: async () => true },
    sessionProjections: { stateOf: () => ({ 'next-turn': [], 'next-step': [] }) },
    subagents: {
      resolveMaxDepth: () => 2,
      resolveName: async (_caller, name) => names.get(name) ?? name,
      ...(hostSupportsContinuation && { sendMessage: async () => { throw new Error('plugin must deliver through the host tool continuation') } }),
      async prompt() { return { messageId: 'retry-prompt' } },
      async startActivation(spec) {
        sequence += 1
        const childId = `stage-${sequence}`
        const name = omitName ? undefined : `agent-${sequence}`
        const runId = omitRunId ? undefined : `${childId}/run-1`
        const childCwd = spec.cwd ?? cwd
        const child = childRecord(childId, name, childCwd, runId)
        child.status = 'running'
        let resolveResult
        let rejectResult
        const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject })
        const entry = { child, runId, done: false, deferred: { promise: result, resolve: resolveResult, reject: rejectResult } }
        handles.set(childId, entry)
        continuable.add(childId)
        const start = { spec, childId, name, runId, cwd: childCwd }
        starts.push(start)
        const emitStart = () => emit('subagent/start', {
          id: childId, ...(runId ? { runId } : {}), parentSessionId: 'root', provider: 'spawn', local: true,
        })
        const late = delayedStart === childId
        if (!late) await emitStart()
        if (runStage) {
          const ready = late ? new Promise((resolve) => setImmediate(resolve)).then(emitStart) : Promise.resolve()
          ready.then(() => runStage(start)).then(
            () => host.completeStage(childId).catch(() => {}),
            (error) => entry.deferred.reject(error),
          )
        }
        return {
          childId, ...(name ? { name } : {}), result,
          dispose: async () => {
            if (entry.done) return
            entry.done = true
            child.status = 'idle'
            await emit('subagent/end', { id: childId, ...(runId ? { runId } : {}), parentSessionId: 'root', stopReason: 'aborted' })
            entry.deferred.resolve({ stopReason: 'aborted', output: [] })
          },
        }
      },
    },
    ...(jobs && { jobs: {
      start(spec) {
        const id = `job-${++jobSequence}`
        const handle = { id, append() {}, updateProgress() {} }
        let resolveDone
        const done = new Promise((resolve) => { resolveDone = resolve })
        const job = { id, spec, handle, done, hooks: undefined, outcome: undefined }
        jobsList.push(job)
        const hooks = spec.run(handle)
        job.hooks = hooks
        Promise.resolve(hooks.done).then((outcome) => { job.outcome = outcome; resolveDone(outcome) })
        return id
      },
      kill(id, _caller, reason) {
        jobsList.find((job) => job.id === id)?.hooks?.cancel?.(reason)
      },
    } }),
  }
  apply(ctx, config)
  const nextRunNumber = new Map()
  async function nativeDeliver(exec) {
    if (typeof host.deliveryFault === 'function') {
      const fault = host.deliveryFault
      host.deliveryFault = null
      const outcome = await fault({ target: exec.arguments.agent, message: exec.arguments.message })
      if (outcome !== undefined) return outcome
    }
    const target = await ctx.subagents.resolveName(parent, exec.arguments.agent, exec.signal)
    const entry = handles.get(target)
    if (!entry) return { isError: true, content: [{ type: 'text', text: `unknown target ${target}` }] }
    if (entry.child.status === 'running' && !entry.done) {
      deliveries.push({ target, active: true, message: exec.arguments.message })
      return { isError: false, value: { messageId: `active-message-${deliveries.length}` } }
    }
    if (!continuable.has(target) || !hostSupportsContinuation) {
      return { isError: true, content: [{ type: 'text', text: 'CONTINUATION_UNAVAILABLE: target cannot continue' }] }
    }
    const runId = `${target}/run-${(nextRunNumber.get(target) ?? 1) + 1}`
    nextRunNumber.set(target, (nextRunNumber.get(target) ?? 1) + 1)
    entry.done = false
    entry.runId = runId
    entry.child.status = 'running'
    runs.push({ target, runId })
    await emit('subagent/start', { id: target, runId, parentSessionId: 'root', provider: 'spawn', local: true })
    deliveries.push({ target, active: false, runId, message: exec.arguments.message })
    return { isError: false, value: { messageId: `message-${deliveries.length}` } }
  }
  const exec = { agent: parent, signal: new AbortController().signal }
  const host = {
    cwd, config, ctx, parent, hooks, tools, starts, runs, deliveries, notices, warnings, handles, names, agentsMap,
    jobs: jobsList, deliveryFault: null,
    execute(name, args) { return toolNamed(host, name).execute(args, exec) },
    batch(args) { return host.execute('orchestrate', { ...route, ...args }) },
    delegate(args) { return host.execute('delegate', { ...route, description: '写入任务', prompt: '按作用域写入', ...args }) },
    manage(action, args = {}) { return host.execute('worktree_manage', { action, ...args }) },
    async status(childId) { return (await host.execute('delegate_status', childId ? { childId } : {})).details },
    async completeStage(childId, result = completed) {
      const entry = handles.get(childId)
      assert.ok(entry, `stage ${childId} exists`)
      if (entry.done) return
      entry.done = true
      entry.child.status = 'idle'
      await emit('subagent/end', { id: childId, ...(entry.runId ? { runId: entry.runId } : {}), parentSessionId: 'root', stopReason: result.stopReason ?? 'completed' })
      entry.deferred.resolve(result)
      await settle()
    },
    async completeRun(childId, stopReason = 'completed') {
      const entry = handles.get(childId)
      assert.ok(entry && !entry.done, `run for ${childId} is active`)
      entry.done = true
      entry.child.status = 'idle'
      await emit('subagent/end', { id: childId, runId: entry.runId, parentSessionId: 'root', stopReason })
      await settle()
    },
    preMessage(target, sender = parent) {
      return hooks.get('tools/pre-execute')({ agent: sender, signal: new AbortController().signal, name: 'send_message', arguments: { agent: target, message: '继续处理' } }, async () => ({ kind: 'continue' }))
    },
    send(target, sender = parent) {
      return hooks.get('tools/execute')({ agent: sender, signal: new AbortController().signal, name: 'send_message', arguments: { agent: target, message: '继续处理' } }, () => nativeDeliver({ agent: sender, signal: new AbortController().signal, name: 'send_message', arguments: { agent: target, message: '继续处理' } }))
    },
    async dispose() {
      while (disposers.length) {
        const dispose = disposers.pop()
        if (typeof dispose === 'function') await dispose()
      }
    },
  }
  return host
}

async function withRepo(run, options = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-batch-reuse-'))
  let host
  try {
    const cwd = fs.realpathSync.native(tempDir)
    if (options.repository !== false) initialize(cwd)
    host = createHost(cwd, options)
    if (options.storage) await settle()
    return await run(host, cwd)
  } finally {
    try { await host?.dispose() } finally { fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
  }
}

function assertRestored(actual, expected) {
  const { updatedAt, ...record } = actual
  const { updatedAt: before, ...original } = expected
  assert.deepEqual(record, original)
  assert.ok(updatedAt >= before)
}
test('batch stage outcome: explicit ok wins, otherwise only completed without error is successful', () => {
  assert.ok(reuse, String(reuseError))
  assert.equal(reuse.classifyStageResult({ stopReason: 'completed' }).ok, true)
  assert.equal(reuse.classifyStageResult({ stopReason: 'error' }).ok, false)
  assert.equal(reuse.classifyStageResult({ stopReason: 'aborted' }).ok, false)
  assert.equal(reuse.classifyStageResult({ stopReason: 'completed', ok: false, error: 'schema' }).ok, false)
  assert.equal(reuse.classifyStageResult({ stopReason: 'completed', error: 'invalid output' }).ok, false)
  assert.equal(reuse.classifyStageResult({ stopReason: 'error', ok: true }).ok, true)
  assert.equal(reuse.classifyStageResult(undefined).ok, false)
})

test('background stage patrol registers only active background stages and forgets them on end', async () => {
  assert.ok(reuse, String(reuseError))
  let clock = 1_000_000
  const events = new Map()
  const alive = new Set(['root', 'bg-1', 'fg-1', 'ended-1'])
  const deliveries = []
  const supervisor = createSupervisor({
    config: { enabled: true, intervalSeconds: 600, maxNoticesPerChild: 3, unlimited: false, notifyOnNoProgress: true },
    now: () => clock,
    isParentAlive: (id) => id === 'root',
    isChildAlive: (id) => alive.has(id),
    readEvents: (id) => events.get(id) ?? [],
    hasPendingNotice: () => false,
    deliver: async (parentId, text, childIds, meta) => { deliveries.push({ parentId, childIds, meta }); return 'queued' },
    logger: { warn() {} },
  })
  const warnings = []
  const patrol = reuse.createStagePatrol(supervisor, { warn: (message) => warnings.push(message) })
  const bg = { childId: 'bg-1', parentId: 'root', runId: 'run-bg', label: 'orchestrate first (item 1/1, stage 1/1)', startedAt: clock, readOnly: false, cwd: '/repo', writeScope: [{ path: '/repo/out.txt', kind: 'file' }] }
  assert.equal(patrol.register(bg, { background: false, active: true }), false)
  assert.equal(supervisor.has('bg-1'), false, 'foreground stages are never supervised')
  assert.equal(patrol.register({ ...bg, childId: 'fg-1', runId: 'run-fg' }, { background: true, active: false }), false, 'an already ended stage is never registered')
  assert.equal(supervisor.has('fg-1'), false)
  assert.equal(patrol.register(bg, { background: true, active: true }), true)
  assert.equal(supervisor.has('bg-1'), true)
  assert.equal(patrol.has('bg-1'), true)
  assert.equal(patrol.has('fg-1'), false)
  supervisor.track({ childId: 'delegate-1', parentId: 'root', label: 'delegate', startedAt: clock })
  assert.equal(patrol.end('delegate-1'), false, 'ending an untracked stage never forgets a real delegate')
  assert.equal(supervisor.has('delegate-1'), true)
  supervisor.forget('delegate-1')
  clock += 600_001
  await supervisor.tick(clock)
  assert.equal(deliveries.length, 1, 'the parent receives one patrol notice for the active background stage')
  assert.deepEqual(deliveries[0].childIds, ['bg-1'])
  const cursor = supervisor.exportCursor('bg-1')
  assert.equal(cursor.parentId, 'root')
  assert.equal(cursor.runId, 'run-bg')
  assert.equal(patrol.end('bg-1'), true)
  assert.equal(supervisor.has('bg-1'), false)
  assert.equal(patrol.end('bg-1'), false, 'ending is idempotent')
  clock += 600_001
  await supervisor.tick(clock)
  assert.equal(deliveries.length, 1, 'an ended stage is never inspected or notified again')
  assert.equal(patrol.register(bg, { background: true, active: true }), true)
  patrol.clear()
  assert.equal(supervisor.size(), 0)
  assert.equal(patrol.size(), 0)
  const broken = reuse.createStagePatrol({ track() { throw new Error('patrol down') }, forget() { throw new Error('patrol down') } }, { warn: (message) => warnings.push(message) })
  assert.equal(broken.register(bg, { background: true, active: true }), false)
  assert.equal(patrol.register(bg, { background: true, active: true }), true)
  assert.deepEqual(warnings, [])
})

// ---------------------------------------------------------------------------
// Real entry: apply() -> orchestrate -> stageTracking -> send_message hooks -> leases/store.
// ---------------------------------------------------------------------------
const writeBatchArgs = (cwd) => ({
  cwd, writeScope: ['nested/result.txt'], items: ['only item'],
  stages: [{ name: 'first', prompt: '修改结果文件' }],
})

test('batch reuse entry: a successful settled stage continues as the original agent with a fresh lease, then read-only and evidence survive', async (t) => {
  await withRepo(async (host, cwd) => {
    const batchPromise = host.batch(writeBatchArgs(cwd))
    await waitFor(() => host.starts.length === 1, 'first stage start')
    const { childId, name } = host.starts[0]
    await waitFor(async () => (await host.status(childId)).items?.[0]?.dispatchState === 'running', 'stage tracking start')
    await host.completeStage(childId, completed)
    const receipt = await batchPromise
    assert.equal(receipt.agentsStarted, 1)
    assert.deepEqual(receipt.errors, [])
    assert.ok(childId && name)
    const rowBefore = host.starts.length
    const before = (await host.status(childId)).items[0]
    assert.equal(before.leaseState, 'released')
    assert.equal(before.worktree.state, 'ready_for_review')
    const oldLease = before.leaseId
    const pre = await host.preMessage(name)
    assert.equal(pre.kind, 'continue', JSON.stringify(pre))
    const sent = await host.send(name)
    assert.notEqual(sent.isError, true, JSON.stringify(sent))
    assert.equal(host.runs.length, 1)
    assert.equal(host.runs[0].target, childId, 'the original child identity is reused, no replacement is launched')
    assert.equal(host.starts.length, rowBefore, 'send_message never calls startActivation again')
    assert.equal(host.deliveries.at(-1).runId, host.runs[0].runId)
    const running = (await host.status(childId)).items[0]
    assert.equal(running.dispatchState, 'running')
    assert.equal(running.leaseState, 'held')
    assert.notEqual(running.leaseId, oldLease, 'writes acquire a new lease for the original scope')
    await host.completeRun(childId, 'completed')
    const ended = (await host.status(childId)).items[0]
    assert.equal(ended.dispatchState, 'ended')
    assert.equal(ended.leaseState, 'released')
    assert.equal(ended.worktree.state, 'ready_for_review')
  })
})

test('storage-backed stage resumes with a fresh lease on the same identity', async () => {
  const storage = createStorage()
  await withRepo(async (host, cwd) => {
    const batchPromise = host.batch(writeBatchArgs(cwd))
    await waitFor(() => host.starts.length === 1, 'first stage start')
    const { childId, name, runId: originalRunId } = host.starts[0]
    await waitFor(async () => (await host.status(childId)).items?.[0]?.dispatchState === 'running', 'stage tracking start')
    await host.completeStage(childId, completed)
    const receipt = await batchPromise
    assert.deepEqual(receipt.errors, [])
    const persisted = () => storage.rows('delegates').find((row) => row.childId === childId)
    const before = persisted()
    assert.equal(before.batchStage.ok, true)
    assert.equal(before.batchStage.batchResultId, before.batchResultId)
    assert.equal(before.batchId, undefined)
    assert.equal(before.leaseState, 'released')
    const oldLease = before.leaseId
    assert.ok(oldLease)
    const pre = await host.preMessage(name)
    assert.equal(pre.kind, 'continue', JSON.stringify(pre))
    assert.deepEqual(persisted(), before)
    const sent = await host.send(name)
    assert.notEqual(sent.isError, true, JSON.stringify(sent))
    const running = persisted()
    assert.equal(running.leaseState, 'held')
    assert.notEqual(running.leaseId, oldLease, 'the persisted delegate holds a new lease')
    assert.equal(running.batchId, undefined)
    assert.equal(host.runs.length, 1)
    assert.equal(host.runs[0].target, childId, 'the original child identity receives the continuation')
    assert.equal(host.starts.length, 1, 'no replacement stage is launched')
    assert.notEqual(host.runs[0].runId, originalRunId)
    assert.equal(running.runId, host.runs[0].runId)
    await host.completeRun(childId, 'completed')
    const ended = persisted()
    assert.equal(ended.dispatchState, 'ended')
    assert.equal(ended.leaseState, 'released')
    assert.equal(ended.agentName, name)
    assert.equal(ended.batchResultId, before.batchResultId)
  }, { storage })
})

test('failed stage preserves evidence and can continue like an ordinary child', async () => {
  const storage = createStorage()
  await withRepo(async (host, cwd) => {
    const batchPromise = host.batch(writeBatchArgs(cwd))
    await waitFor(() => host.starts.length === 1, 'first stage start')
    const { childId, name } = host.starts[0]
    await waitFor(async () => (await host.status(childId)).items?.[0]?.dispatchState === 'running', 'stage tracking start')
    await host.completeStage(childId, { stopReason: 'error', output: [] })
    await batchPromise
    const row = storage.rows('delegates').find((entry) => entry.childId === childId)
    assert.equal(row.batchStage.ok, false)
    assert.equal(row.batchStage.batchResultId, row.batchResultId)
    assert.equal(Object.hasOwn(row, 'batchOrigin'), false)
    assert.equal(row.leaseState, 'released')
    assert.equal((await host.preMessage(name)).kind, 'continue')
    assert.notEqual((await host.send(name)).isError, true)
    assert.equal(host.runs[0].target, childId)
    await host.completeRun(childId, 'completed')
    assert.equal(host.starts.length, 1)
  }, { storage })
})

test('a settled stage can continue by child id without a display name', async () => {
  await withRepo(async (host, cwd) => {
    const batchPromise = host.batch(writeBatchArgs(cwd))
    await waitFor(() => host.starts.length === 1, 'first stage start')
    const { childId } = host.starts[0]
    await waitFor(async () => (await host.status(childId)).items?.[0]?.dispatchState === 'running', 'stage tracking start')
    await host.completeStage(childId, completed)
    await batchPromise
    const pre = await host.preMessage(childId)
    assert.equal(pre.kind, 'continue')
    assert.notEqual((await host.send(childId)).isError, true)
    assert.equal(host.runs[0].target, childId)
    await host.completeRun(childId, 'completed')
    assert.equal(host.starts.length, 1)
  }, { omitName: true })
})

// ---------------------------------------------------------------------------
// Integration acceptance: background read-only reuse, current-gate rechecks and rollback.
// ---------------------------------------------------------------------------

test('batch reuse entry: a background read-only stage completed under the root plugin is followed up by controlled send_message without re-dispatch', async () => {
  const storage = createStorage()
  await withRepo(async (host, cwd) => {
    assert.equal(typeof host.ctx.subagents.sendMessage, 'function', 'the rc.4 host exposes subagents.sendMessage')
    const receipt = await host.batch({
      cwd, readOnly: true, items: ['only item'], stages: [{ name: 'first', prompt: '只读取证' }], background: true,
    })
    assert.equal(receipt.background, true)
    assert.equal(receipt.status, 'running')
    assert.equal(typeof receipt.jobId, 'string')
    assert.equal(typeof receipt.batchId, 'string')
    await waitFor(() => host.starts.length === 1, 'background read-only stage start')
    const start = host.starts[0]
    const { childId, name, runId } = start
    await waitFor(async () => (await host.status(childId)).items?.[0]?.dispatchState === 'running', 'stage tracking start')
    assert.equal(start.spec.label, 'orchestrate first (item 1/1, stage 1/1)')
    const stored = () => storage.rows('delegates').find((row) => row.childId === childId)
    const live = stored()
    assert.equal(live.readOnly, true)
    assert.deepEqual(live.writeScope, [])
    assert.equal(live.worktreeId ?? null, null)
    assert.equal(live.leaseId ?? null, null)
    assert.equal(live.background, true)
    assert.equal(live.label, start.spec.label, 'the persisted stage name is the real orchestrate label')
    assert.equal(live.agentName, name, 'the persisted identity is the real activation receipt name')
    assert.equal(live.runId, runId)
    assert.equal(live.batchId, receipt.batchId)
    assert.equal(live.batchResultId, receipt.batchId)
    await host.completeStage(childId, completed)
    const outcome = await host.jobs[0].done
    assert.equal(outcome.status, 'completed', JSON.stringify(outcome))
    const before = stored()
    assert.equal(before.batchStage.ok, true)
    assert.equal(before.batchStage.background, true)
    assert.equal(before.batchStage.batchResultId, before.batchResultId)
    assert.equal(before.batchId, undefined)
    assert.equal(before.leaseState, 'none')
    assert.equal(before.leaseId ?? null, null)
    const pre = await host.preMessage(name)
    assert.equal(pre.kind, 'continue', JSON.stringify(pre))
    const sent = await host.send(name)
    assert.notEqual(sent.isError, true, JSON.stringify(sent))
    assert.equal(host.starts.length, 1, 'the follow-up never starts another stage')
    assert.equal(host.runs.length, 1)
    assert.equal(host.runs[0].target, childId)
    assert.equal(host.deliveries.length, 1)
    assert.equal(host.deliveries[0].active, false, 'the settled child is woken with a continuation, not an active steer')
    assert.equal(host.deliveries[0].message, '继续处理')
    const running = stored()
    assert.equal(running.dispatchState, 'running')
    assert.equal(running.readOnly, true)
    assert.deepEqual(running.writeScope, [])
    assert.equal(running.worktreeId ?? null, null)
    assert.equal(running.leaseId ?? null, null, 'read-only reuse acquires no write lease')
    assert.equal(running.leaseState, 'none')
    assert.equal(running.batchId, undefined)
    assert.equal(running.batchResultId, receipt.batchId)
    assert.equal(running.agentName, name)
    assert.equal(running.label, start.spec.label)
    await host.completeRun(childId, 'completed')
    const ended = stored()
    assert.equal(ended.dispatchState, 'ended')
    assert.equal(ended.readOnly, true)
    assert.equal(ended.agentName, name)
    assert.equal(ended.batchResultId, receipt.batchId)
    assert.equal(ended.leaseId ?? null, null)
  }, { storage, jobs: true })
})

test('native continuation refusal rolls back the ordinary lease', async () => {
  const storage = createStorage()
  await withRepo(async (host, cwd) => {
    assert.equal(host.ctx.subagents.sendMessage, undefined)
    const batchPromise = host.batch(writeBatchArgs(cwd))
    await waitFor(() => host.starts.length === 1, 'first stage start')
    const { childId, name } = host.starts[0]
    await waitFor(async () => (await host.status(childId)).items?.[0]?.dispatchState === 'running', 'stage tracking start')
    await host.completeStage(childId, completed)
    await batchPromise
    const stored = () => storage.rows('delegates').find((row) => row.childId === childId)
    const before = structuredClone(stored())
    assert.equal((await host.preMessage(name)).kind, 'continue')
    const reply = await host.send(name)
    assert.equal(reply.isError, true)
    assert.match(reply.content[0].text, /CONTINUATION_UNAVAILABLE/)
    assertRestored(stored(), before)
    assert.equal(host.runs.length, 0)
    assert.equal(host.deliveries.length, 0)
    assert.equal(host.starts.length, 1)
  }, { storage, hostSupportsContinuation: false })
})

test('batch reuse entry: cross-root refusal never echoes the batch identifier and leaves the origin untouched', async () => {
  const storage = createStorage()
  await withRepo(async (host, cwd) => {
    const batchPromise = host.batch(writeBatchArgs(cwd))
    await waitFor(() => host.starts.length === 1, 'first stage start')
    const { childId, name } = host.starts[0]
    await waitFor(async () => (await host.status(childId)).items?.[0]?.dispatchState === 'running', 'stage tracking start')
    await host.completeStage(childId, completed)
    await batchPromise
    const stored = () => storage.rows('delegates').find((row) => row.childId === childId)
    const before = structuredClone(stored())
    const otherRoot = { id: 'other-root', cwd, status: 'idle', session: { header: { cwd } }, options: {}, ctx: { tools: { guard: () => () => {} } } }
    const pre = await host.preMessage(name, otherRoot)
    assert.equal(pre.kind, 'deny')
    assert.match(pre.reason, /cross-root/)
    assert.ok(!pre.reason.includes(before.batchId), pre.reason)
    assert.ok(!pre.reason.includes(before.batchResultId), pre.reason)
    assert.doesNotMatch(pre.reason, /请新建/)
    await assert.rejects(host.send(name, otherRoot), (error) => {
      assert.match(error.message, /cross-root/)
      assert.ok(!error.message.includes(before.batchId), error.message)
      assert.ok(!error.message.includes(before.batchResultId), error.message)
      assert.doesNotMatch(error.message, /请新建/)
      return true
    })
    assert.deepEqual(stored(), before)
    assert.equal(host.runs.length, 0)
    assert.equal(host.deliveries.length, 0)
    assert.equal(host.starts.length, 1)
  }, { storage })
})

test('external cwd resumes without a plugin authorization cache', async () => {
  const storage = createStorage()
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-batch-reuse-external-'))
  try {
    await withRepo(async (host, cwd) => {
      const args = {
        cwd: external, writeScope: ['result.txt'], isolation: 'shared', items: ['only item'],
        stages: [{ name: 'first', prompt: '写入外部结果' }],
      }
      const batchPromise = host.batch(args)
      await waitFor(() => host.starts.length === 1, 'external stage start')
      const { childId, name } = host.starts[0]
      await waitFor(async () => (await host.status(childId)).items?.[0]?.dispatchState === 'running', 'stage tracking start')
      await host.completeStage(childId, completed)
      const receipt = await batchPromise
      assert.deepEqual(receipt.errors, [])
      const stored = () => storage.rows('delegates').find((row) => row.childId === childId)
      const before = structuredClone(stored())
      assert.equal(before.batchStage.ok, true)
      const sent = await host.send(name)
      assert.notEqual(sent.isError, true, JSON.stringify(sent))
      assert.equal(host.starts.length, 1)
      assert.equal(host.runs.length, 1)
      const running = stored()
      assert.equal(running.batchId, undefined)
      assert.equal(running.leaseState, 'held')
      assert.notEqual(running.leaseId, before.leaseId)
      await host.completeRun(childId, 'completed')
      const ended = stored()
      assert.equal(ended.leaseState, 'released')
      assert.equal(ended.batchResultId, before.batchResultId)
    }, { storage })
  } finally {
    fs.rmSync(external, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('batch reuse entry: a live lease conflict refuses before conversion and a later retry succeeds', async () => {
  const storage = createStorage()
  await withRepo(async (host, cwd) => {
    const args = { ...writeBatchArgs(cwd), isolation: 'shared' }
    const batchPromise = host.batch(args)
    await waitFor(() => host.starts.length === 1, 'first stage start')
    const { childId, name } = host.starts[0]
    await waitFor(async () => (await host.status(childId)).items?.[0]?.dispatchState === 'running', 'stage tracking start')
    await host.completeStage(childId, completed)
    await batchPromise
    const stored = () => storage.rows('delegates').find((row) => row.childId === childId)
    const before = structuredClone(stored())
    const holderPromise = host.batch({ ...args, items: ['holder item'] })
    await waitFor(() => host.starts.length === 2, 'lease holder start')
    const holder = host.starts[1]
    await waitFor(async () => (await host.status(holder.childId)).items?.[0]?.dispatchState === 'running', 'holder tracking start')
    await assert.rejects(host.send(name), (error) => {
      assert.equal(error.code, 'write-scope-conflict', error.message)
      assert.doesNotMatch(error.message, /请新建/)
      return true
    })
    assertRestored(stored(), before)
    assert.equal(host.runs.length, 0)
    assert.equal(host.deliveries.length, 0)
    assert.equal(host.starts.length, 2)
    await host.completeStage(holder.childId, completed)
    await holderPromise
    const sent = await host.send(name)
    assert.notEqual(sent.isError, true, JSON.stringify(sent))
    assert.equal(host.starts.length, 2)
    assert.equal(host.runs.length, 1)
    const running = stored()
    assert.equal(running.batchId, undefined)
    assert.equal(running.leaseState, 'held')
    assert.notEqual(running.leaseId, before.leaseId)
  }, { storage })
})

test('batch reuse entry: a known delivery refusal restores the origin and allows a later controlled follow-up', async () => {
  const storage = createStorage()
  await withRepo(async (host, cwd) => {
    const batchPromise = host.batch(writeBatchArgs(cwd))
    await waitFor(() => host.starts.length === 1, 'first stage start')
    const { childId, name } = host.starts[0]
    await waitFor(async () => (await host.status(childId)).items?.[0]?.dispatchState === 'running', 'stage tracking start')
    await host.completeStage(childId, completed)
    await batchPromise
    const stored = () => storage.rows('delegates').find((row) => row.childId === childId)
    const before = structuredClone(stored())
    host.deliveryFault = () => ({ isError: true, content: [{ type: 'text', text: 'HOST_REFUSED: known refusal' }] })
    const refused = await host.send(name)
    assert.equal(refused.isError, true, 'a host isError receipt is a known refusal, not an uncertain delivery')
    assertRestored(stored(), before)
    assert.equal(host.runs.length, 0)
    assert.equal(host.deliveries.length, 0)
    assert.equal(host.starts.length, 1)
    const sent = await host.send(name)
    assert.notEqual(sent.isError, true, JSON.stringify(sent))
    assert.equal(host.starts.length, 1, 'the retry continues the same child instead of dispatching again')
    assert.equal(host.runs.length, 1)
    assert.equal(host.runs[0].target, childId)
    const running = stored()
    assert.equal(running.batchId, undefined)
    assert.equal(running.leaseState, 'held')
    assert.notEqual(running.leaseId, before.leaseId)
  }, { storage })
})

test('batch reuse entry: an uncertain delivery keeps the admitted conversion and its in-flight dedup blocks a second send', async () => {
  const storage = createStorage()
  await withRepo(async (host, cwd) => {
    const batchPromise = host.batch(writeBatchArgs(cwd))
    await waitFor(() => host.starts.length === 1, 'first stage start')
    const { childId, name } = host.starts[0]
    await waitFor(async () => (await host.status(childId)).items?.[0]?.dispatchState === 'running', 'stage tracking start')
    await host.completeStage(childId, completed)
    await batchPromise
    const stored = () => storage.rows('delegates').find((row) => row.childId === childId)
    const before = structuredClone(stored())
    host.deliveryFault = () => { throw new Error('ambiguous delivery receipt after submit') }
    await assert.rejects(host.send(name), /ambiguous delivery receipt/)
    const uncertain = stored()
    assert.equal(uncertain.batchId, undefined, 'uncertain delivery does not roll back to the unconsumed origin')
    assert.equal(uncertain.batchResultId, before.batchResultId)
    assert.equal(uncertain.leaseState, 'held')
    assert.notEqual(uncertain.leaseId, before.leaseId)
    await assert.rejects(host.send(name), /in-flight|delivery-unknown|unknown/)
    assert.equal(host.starts.length, 1)
    assert.equal(host.runs.length, 0)
    assert.equal(host.deliveries.length, 0)
    assert.deepEqual(stored(), uncertain, 'the uncertain attempt remains admitted and deduplicated')
  }, { storage })
})

// ---------------------------------------------------------------------------
// D1 live defect: a shared batch omitting cwd persisted undefined cwd (and a
// relative explicit cwd persisted its raw spelling), so the relative writeScope
// could not be normalized on send_message. These cases enter through apply() ->
// orchestrate -> stageTracking -> storage-backed timeline -> send_message hooks.
// ---------------------------------------------------------------------------
async function readSavedStage(host, batchId, { itemIndex = 0, stageIndex = 0 } = {}) {
  let offset = 0
  let text = ''
  for (;;) {
    const page = await host.execute('delegate_status', { action: 'result', batchId, itemIndex, stageIndex, offset })
    assert.equal(page.details.view, 'stage-item')
    text += page.details.text
    if (page.details.nextOffset === null) break
    offset = page.details.nextOffset
  }
  return JSON.parse(text)
}

async function exerciseSharedStageCwd({ label, cwdKind, background }) {
  const storage = createStorage()
  await withRepo(async (host, cwd) => {
    const nested = path.join(cwd, 'nested')
    const base = { isolation: 'shared', items: ['only item'], stages: [{ name: 'first', prompt: '写入结果文件' }] }
    const args = cwdKind === 'omitted'
      ? { ...base, writeScope: ['nested/result.txt'] }
      : cwdKind === 'relative'
        ? { ...base, cwd: 'nested', writeScope: ['result.txt'] }
        : { ...base, cwd: nested, writeScope: ['result.txt'] }
    if (background !== undefined) args.background = background
    const expectBackground = background !== false
    const expectedCwd = cwdKind === 'omitted' ? cwd
      : cwdKind === 'relative' ? `${cwd.replace(/[\\/]+$/, '')}/nested` : nested
    const rawScope = args.writeScope
    const pending = host.batch(args)
    await waitFor(() => host.starts.length === 1, label + ': stage start')
    const start = host.starts[0]
    if (cwdKind === 'omitted') {
      assert.equal(Object.hasOwn(start.spec, 'cwd'), false, label + ': omitted cwd still inherits through the host activation')
    } else {
      assert.equal(start.spec.cwd, args.cwd, label + ': the host activation keeps the caller-supplied spelling')
    }
    await waitFor(async () => (await host.status(start.childId)).items?.[0]?.dispatchState === 'running', label + ': stage tracking start')
    const stored = () => storage.rows('delegates').find((row) => row.childId === start.childId)
    const live = stored()
    assert.ok(live, label + ': the stage row is persisted while running')
    assert.equal(live.cwd, expectedCwd, label + ': initial persisted row uses the lease-authorized absolute cwd')
    assert.deepEqual(live.writeScope, rawScope, label + ': raw relative write scope is preserved for normalization')
    const liveItem = (await host.status(start.childId)).items[0]
    assert.equal(liveItem.leaseState, 'held')
    assert.equal(liveItem.cwd, expectedCwd, label + ': backed timeline reports the same authorized cwd')
    await host.completeStage(start.childId, completed)
    const receipt = await pending
    let batchId
    if (expectBackground) {
      assert.equal(receipt.background, true, label + ': default background receipt')
      assert.equal(receipt.status, 'running')
      batchId = receipt.batchId
      assert.equal(host.jobs.length, 1, label + ': one official job')
      const outcome = await host.jobs[0].done
      assert.equal(outcome.status, 'completed', JSON.stringify(outcome))
    } else {
      assert.equal(host.jobs.length, 0, label + ': explicit foreground creates no job')
      assert.equal(receipt.agentsStarted, 1)
      assert.deepEqual(receipt.errors, [])
      batchId = receipt.details.batchId
    }
    assert.equal(typeof batchId, 'string', label + ': batchId')
    const before = stored()
    assert.equal(before.batchStage.ok, true, label + ': settled success')
    assert.equal(before.cwd, expectedCwd, label + ': settled row keeps the authorized cwd')
    assert.equal(before.leaseState, 'released')
    const oldLease = before.leaseId
    const recovered = await readSavedStage(host, batchId)
    assert.equal(recovered.childId, start.childId, label + ': the result stage view names the original child')
    const pre = await host.preMessage(recovered.childId)
    assert.equal(pre.kind, 'continue', label + ': ' + JSON.stringify(pre))
    const sent = await host.send(recovered.childId)
    assert.notEqual(sent.isError, true, label + ': ' + JSON.stringify(sent))
    assert.equal(host.starts.length, 1, label + ': continuation never starts another activation')
    assert.equal(host.runs.length, 1, label + ': the original child continues once')
    assert.equal(host.runs[0].target, start.childId)
    const running = stored()
    assert.equal(running.dispatchState, 'running')
    assert.equal(running.leaseState, 'held')
    assert.notEqual(running.leaseId, oldLease, label + ': fresh lease for the original scope')
    assert.equal(running.cwd, expectedCwd)
    assert.deepEqual(running.writeScope, rawScope)
    await host.completeRun(start.childId, 'completed')
    const ended = stored()
    assert.equal(ended.dispatchState, 'ended')
    assert.equal(ended.leaseState, 'released')
  }, { storage, jobs: true })
}

test('batch reuse cwd: shared default-background stage omitting cwd persists the authorized directory and resumes after result lookup', async () => {
  await exerciseSharedStageCwd({ label: 'omitted/default-background', cwdKind: 'omitted', background: undefined })
})

test('batch reuse cwd: shared foreground stage omitting cwd resumes the same child with a relative writeScope', async () => {
  await exerciseSharedStageCwd({ label: 'omitted/foreground', cwdKind: 'omitted', background: false })
})

for (const background of [false, true]) {
  const mode = background ? 'background' : 'foreground'
  test(`batch reuse cwd: explicit relative cwd (${mode}) persists the authorized absolute directory and resumes`, async () => {
    await exerciseSharedStageCwd({ label: `relative/${mode}`, cwdKind: 'relative', background })
  })
  test(`batch reuse cwd: explicit absolute cwd (${mode}) keeps the authorized directory and resumes`, async () => {
    await exerciseSharedStageCwd({ label: `absolute/${mode}`, cwdKind: 'absolute', background })
  })
}

test('batch reuse cwd: omitted cwd with a relative writeScope still refuses a live lease conflict before conversion', async () => {
  const storage = createStorage()
  await withRepo(async (host, cwd) => {
    const args = {
      isolation: 'shared', writeScope: ['nested/result.txt'], items: ['only item'],
      stages: [{ name: 'first', prompt: '写入结果文件' }],
    }
    const receipt = await host.batch(args)
    assert.equal(receipt.background, true)
    await waitFor(() => host.starts.length === 1, 'background stage start')
    const start = host.starts[0]
    await waitFor(async () => (await host.status(start.childId)).items?.[0]?.dispatchState === 'running', 'stage tracking start')
    await host.completeStage(start.childId, completed)
    assert.equal((await host.jobs[0].done).status, 'completed')
    const stored = () => storage.rows('delegates').find((row) => row.childId === start.childId)
    const before = structuredClone(stored())
    assert.equal(before.cwd, cwd)
    const holderPromise = host.batch({ ...args, background: false, items: ['holder item'] })
    await waitFor(() => host.starts.length === 2, 'lease holder start')
    const holder = host.starts[1]
    await waitFor(async () => (await host.status(holder.childId)).items?.[0]?.dispatchState === 'running', 'holder tracking start')
    const recovered = await readSavedStage(host, receipt.batchId)
    await assert.rejects(host.send(recovered.childId), (error) => {
      assert.equal(error.code, 'write-scope-conflict', error.message)
      assert.doesNotMatch(error.message, /请新建/)
      return true
    })
    assertRestored(stored(), before)
    assert.equal(host.runs.length, 0)
    assert.equal(host.deliveries.length, 0)
    assert.equal(host.starts.length, 2)
    await host.completeStage(holder.childId, completed)
    await holderPromise
    const sent = await host.send(recovered.childId)
    assert.notEqual(sent.isError, true, JSON.stringify(sent))
    assert.equal(host.starts.length, 2, 'the retry resumes the original child, never a new stage')
    assert.equal(host.runs.length, 1)
    assert.equal(host.runs[0].target, start.childId)
    const running = stored()
    assert.equal(running.cwd, cwd)
    assert.equal(running.leaseState, 'held')
    assert.notEqual(running.leaseId, before.leaseId)
    await host.completeRun(start.childId, 'completed')
  }, { storage, jobs: true })
})

test('relative external cwd keeps absolute lease coordinates across continuation', async () => {
  const storage = createStorage()
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-batch-reuse-external-rel-'))
  try {
    await withRepo(async (host, cwd) => {
      const relativeExternal = path.relative(cwd, external)
      assert.equal(path.isAbsolute(relativeExternal), false, 'the caller supplies a relative external cwd')
      const expectedCwd = `${cwd.replace(/[\\/]+$/, '')}/${relativeExternal.replace(/^[\\/]+/, '')}`
      const pending = host.batch({
        cwd: relativeExternal, writeScope: ['result.txt'], isolation: 'shared', items: ['only item'],
        stages: [{ name: 'first', prompt: '写入外部结果' }],
      })
      await waitFor(() => host.starts.length === 1, 'external relative stage start')
      const start = host.starts[0]
      assert.equal(start.spec.cwd, relativeExternal, 'the host activation keeps the relative spelling')
      await waitFor(async () => (await host.status(start.childId)).items?.[0]?.dispatchState === 'running', 'stage tracking start')
      const stored = () => storage.rows('delegates').find((row) => row.childId === start.childId)
      assert.equal(stored().cwd, expectedCwd, 'the persisted cwd is the absolute directory resolved for the lease')
      await host.completeStage(start.childId, completed)
      const receipt = await pending
      assert.deepEqual(receipt.errors, [])
      const before = structuredClone(stored())
      assert.equal(before.batchStage.ok, true)
      const batchId = receipt.details?.batchId ?? receipt.batchId
      const recovered = await readSavedStage(host, batchId)
      assert.equal(recovered.childId, start.childId)
      const sent = await host.send(recovered.childId)
      assert.notEqual(sent.isError, true, JSON.stringify(sent))
      assert.equal(host.starts.length, 1)
      assert.equal(host.runs.length, 1)
      const running = stored()
      assert.equal(running.cwd, expectedCwd)
      assert.equal(running.batchId, undefined)
      assert.equal(running.leaseState, 'held')
      assert.notEqual(running.leaseId, before.leaseId)
      await host.completeRun(start.childId, 'completed')
    }, { storage })
  } finally {
    fs.rmSync(external, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

for (const fresh of [false, true]) {
  test(`two items, three stages, fresh final=${fresh}: six results and only current bindings survive restart`, async () => {
    const storage = createStorage()
    await withRepo(async (host, cwd) => {
      const selections = []
      const deliveries = []
      const api = host.ctx.subagents
      api.selectModel = async (id, model, caller) => {
        assert.deepEqual(caller, { kind: 'ancestor', agent: host.parent })
        selections.push({ id, ...model })
      }
      api.sendMessage = async (parent, id, prompt) => {
        assert.equal(parent, host.parent)
        const n = deliveries.filter((entry) => entry.id === id).length + 2
        const info = { id, parentSessionId: parent.id, runId: `${id}/run-${n}` }
        deliveries.push({ id, prompt })
        const old = { ...info, runId: `${id}/run-1` }
        await host.hooks.get('subagent/start')(old)
        await host.hooks.get('subagent/end')({ ...old, stopReason: 'completed', lastAssistantMessage: [] })
        await host.hooks.get('subagent/start')(info)
        await host.hooks.get('subagent/end')({
          ...info, stopReason: 'completed',
          lastAssistantMessage: [{ type: 'text', text: JSON.stringify({ value: `${id}:${n}` }) }],
        })
        return `receipt-${id}-${n}`
      }
      const schema = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] }
      const result = await host.batch({
        background: false, items: ['A', 'B'], isolation: 'worktree', writeScope: ['nested/result.txt'],
        stages: [
          { name: 'first', prompt: 'begin' },
          { name: 'second', prompt: 'check', schema, provider: 'new', model: 'chosen', reasoning_effort: 'high' },
          { name: 'last', prompt: 'finish', ...(fresh ? { reuse: false } : { schema, reasoning_effort: 'low' }) },
        ],
      })
      assert.deepEqual(result.errors, [])
      assert.equal(host.starts.length, fresh ? 4 : 2)
      assert.equal(deliveries.length, fresh ? 2 : 4)
      assert.equal(selections.length, deliveries.length)
      const batchId = result.details?.batchId ?? result.batchId
      const all = new Set()
      const bindings = []
      for (const itemIndex of [0, 1]) {
        const [first, second, last] = await Promise.all([0, 1, 2].map((stageIndex) =>
          readSavedStage(host, batchId, { itemIndex, stageIndex })))
        assert.equal(first.output, '完成')
        assert.deepEqual(second.output, { value: `${first.childId}:2` })
        assert.equal(second.childId, first.childId)
        assert.equal(first.childId !== last.childId, fresh)
        assert.deepEqual(last.output, fresh ? '完成' : { value: `${first.childId}:3` })
        const routes = selections.filter((s) => s.id === first.childId)
        assert.deepEqual(routes.map((s) => s.reasoningEffort), fresh ? ['high'] : ['high', 'low'])
        assert.ok(routes.every((s) => s.provider === 'new' && s.model === 'chosen'))
        for (const row of [first, second, last]) all.add(row.childId)
        bindings.push({ first: first.childId, last: last.childId })
      }
      assert.equal(all.size, fresh ? 4 : 2)
      await host.dispose()
      const restarted = createHost(cwd, { storage, existing: host.starts })
      try {
        await settle()
        for (const { first, last } of bindings) {
          if (fresh) assert.match((await restarted.preMessage(first)).reason, /worktree-binding/)
          const decision = await restarted.preMessage(last)
          assert.notEqual(decision.kind, 'deny', decision.reason)
          const receipt = await restarted.send(last)
          assert.equal(receipt.isError, false, JSON.stringify(receipt))
          await restarted.completeRun(last)
        }
        assert.deepEqual(restarted.runs.map((r) => r.target), bindings.map((b) => b.last))
      } finally {
        await restarted.dispose()
      }
    }, { storage, runStage: async () => {}, delayedStart: 'stage-2' })
  })
}
