import assert from 'node:assert/strict'
import test from 'node:test'
import { BATCH_RESULTS_DOMAIN, createBatchResults } from '../lib/batch-results.js'
import { BATCH_JOB_OUTPUT_LIMIT_BYTES, ORCHESTRATE_JOB_KIND, createBatchJobs } from '../lib/batch-jobs.js'
import { createDelegateStatusTool } from '../lib/delegate-status.js'
import { createOrchestrateTool } from '../lib/orchestrate.js'
import { createWriteLeases } from '../lib/write-lease.js'

const ROUTE = { provider: 'nexus-deepseek', model: 'deepseek-v4.1-flash' }
const cfg = () => ({
  workerProvider: { get: () => ROUTE.provider }, workerModel: { get: () => ROUTE.model },
  workerReasoningEffort: { get: () => '' },
})
const execFor = (id, signal = new AbortController().signal) => ({ agent: { id }, signal, cwd: 'C:/repo' })
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitUntil(predicate, timeoutMs = 1500) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await delay(5)
  }
}
async function waitSettled(entry, timeoutMs = 1500) {
  const started = Date.now()
  while (!entry.settled) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for job settlement')
    await delay(5)
  }
}

/** In-memory storageDomain stand-in with persistent per-domain documents across opens. */
function createFakeFacility({ failOpen } = {}) {
  const documents = new Map()
  const active = new Set()
  const opened = []
  const closed = []
  const calls = []
  return {
    documents, active, opened, closed, calls,
    async open(spec) {
      opened.push(spec.name)
      if (failOpen) {
        const error = await failOpen(spec)
        if (error) throw error
      }
      if (active.has(spec.name)) throw Object.assign(new Error('already-open: ' + spec.name), { code: 'already-open' })
      active.add(spec.name)
      if (!documents.has(spec.name)) documents.set(spec.name, { tables: new Map() })
      const document = documents.get(spec.name)
      const handles = new Map()
      for (const name of Object.keys(spec.tables)) {
        if (!document.tables.has(name)) document.tables.set(name, new Map())
        const raw = document.tables.get(name)
        const assertOpen = () => { if (!active.has(spec.name)) throw new Error('domain closed: ' + spec.name) }
        const handle = {
          get(key) { assertOpen(); return raw.get(key) },
          entries() { assertOpen(); return [...raw.entries()][Symbol.iterator]() },
          keys() { assertOpen(); return [...raw.keys()][Symbol.iterator]() },
          get size() { assertOpen(); return raw.size },
          async put(key, value) { assertOpen(); await delay(0); assertOpen(); raw.set(key, structuredClone(value)); calls.push({ op: 'put', table: name, key }) },
          async delete(key) { assertOpen(); const existed = raw.delete(key); calls.push({ op: 'delete', table: name, key }); return existed },
          async deleteMany(keys) { assertOpen(); let removed = 0; for (const key of new Set(keys)) if (raw.delete(key)) removed += 1; calls.push({ op: 'deleteMany', table: name, keys: [...keys] }); return removed },
          async update(key, fn) { assertOpen(); if (!raw.has(key)) throw new Error('missing key'); const next = fn(raw.get(key)); await handle.put(key, next); return next },
        }
        handles.set(name, handle)
      }
      let isClosed = false
      return {
        name: spec.name,
        table(name) { if (isClosed) throw new Error('domain closed: ' + spec.name); const handle = handles.get(name); if (!handle) throw new Error('no table ' + name); return handle },
        async close() { if (isClosed) return; isClosed = true; active.delete(spec.name); closed.push(spec.name) },
      }
    },
  }
}

/** Official ctx.jobs facade with the same synchronous start/run contract as LocalJobRegistry. */
function createJobService({ failBefore, failAfterRun } = {}) {
  const calls = []
  const records = new Map()
  let seq = 0
  return {
    calls, records,
    start(spec) {
      calls.push(spec)
      if (failBefore) throw failBefore
      seq += 1
      const id = `orchestrate-job-${seq}`
      const entry = { id, spec, progress: [], appends: [], hooks: undefined, outcome: undefined, settled: false, killCalls: 0 }
      const handle = {
        id,
        append(text, options) { entry.appends.push({ text, options }) },
        updateProgress(line) { entry.progress.push(line) },
      }
      const hooks = spec.run(handle)
      entry.hooks = hooks
      entry.returnedHooks = hooks !== null && typeof hooks === 'object' && typeof hooks.cancel === 'function' && hooks.done !== null && typeof hooks.done?.then === 'function'
      records.set(id, entry)
      entry.done = Promise.resolve(hooks.done).then((outcome) => { entry.outcome = outcome; entry.settled = true; return outcome })
      if (failAfterRun) throw failAfterRun
      return id
    },
    kill(id, caller, reason) {
      const entry = records.get(id)
      if (!entry) throw Object.assign(new Error('unknown job ' + id), { code: 'JOB_NOT_FOUND' })
      if (caller !== entry.spec.owner) throw Object.assign(new Error('job belongs to another session'), { code: 'JOB_FOREIGN_SESSION' })
      entry.killCalls += 1
      entry.killReason = reason
      if (entry.settled) return 'already-finished'
      entry.hooks.cancel(reason)
      return 'requested'
    },
    wait(id) { return records.get(id).done },
  }
}

test('batch-jobs start: official spec/owner/hooks, independent abort signal, asynchronous done waits cleanup and always resolves JobOutcome', async () => {
  const service = createJobService()
  const controller = createBatchJobs({ jobs: () => service })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let cleaned = false
  let seen
  const started = await controller.start({
    owner: 'owner-a', batchId: 'batch-one', label: 'orchestrate batch-one',
    task: async ({ jobId, signal, handle }) => {
      seen = { jobId, signal, handle }
      await gate
      await delay(10)
      cleaned = true
      return { status: 'completed', detail: 'full 1/1 items', result: 'compact batch-one receipt' }
    },
  })
  assert.equal(started.started, true)
  assert.equal(started.jobId, 'orchestrate-job-1')
  const spec = service.calls[0]
  assert.equal(spec.owner, 'owner-a')
  assert.equal(spec.kind, ORCHESTRATE_JOB_KIND)
  assert.equal(spec.kind, 'orchestrate')
  assert.equal(spec.label, 'orchestrate batch-one')
  assert.equal(spec.outputLimitBytes, BATCH_JOB_OUTPUT_LIMIT_BYTES)
  assert.equal(spec.outputLimitBytes, 2048)
  const entry = service.records.get(started.jobId)
  assert.equal(entry.returnedHooks, true, 'run(handle) must return {cancel,done} synchronously')
  assert.equal(entry.settled, false)
  assert.equal(seen.jobId, started.jobId)
  assert.equal(seen.signal.aborted, false)
  assert.equal(seen.handle.id, started.jobId)
  assert.deepEqual(controller.activeJob('owner-a', 'batch-one'), { owner: 'owner-a', batchId: 'batch-one', jobId: started.jobId })
  assert.equal(controller.activeJob('owner-b', 'batch-one'), undefined)
  release()
  const outcome = await entry.done
  assert.equal(cleaned, true, 'done resolves only after task cleanup has completed')
  assert.deepEqual(outcome, { status: 'completed', detail: 'full 1/1 items', result: 'compact batch-one receipt' })
  assert.equal(controller.activeJob('owner-a', 'batch-one'), undefined, 'settled mappings no longer cancel as active')
})

test('batch-jobs done never rejects: task throws and invalid outcomes settle as failed', async () => {
  const service = createJobService()
  const controller = createBatchJobs({ jobs: () => service })
  const thrown = await controller.start({ owner: 'o', batchId: 'batch-throw', task: async () => { throw new Error('exploded') } })
  const thrownOutcome = await service.wait(thrown.jobId)
  assert.equal(thrownOutcome.status, 'failed')
  assert.match(thrownOutcome.detail, /exploded/)
  const invalid = await controller.start({ owner: 'o', batchId: 'batch-invalid', task: async () => ({ status: 'almost' }) })
  const invalidOutcome = await service.wait(invalid.jobId)
  assert.equal(invalidOutcome.status, 'failed')
  assert.equal(typeof invalidOutcome.detail, 'string')
  assert.ok(invalidOutcome.detail.length > 0)
  const rejection = await controller.start({ owner: 'o', batchId: 'batch-reject', task: async () => Promise.reject(new Error('rejected task')) })
  const rejectionOutcome = await service.wait(rejection.jobId)
  assert.equal(rejectionOutcome.status, 'failed')
  assert.match(rejectionOutcome.detail, /rejected task/)
})

test('batch-jobs cancel is owner+batch mapped, uses official kill, is idempotent and never crosses owners', async () => {
  const service = createJobService()
  const controller = createBatchJobs({ jobs: () => service, logger: { warn() {} } })
  let cleanup = 0
  const pendingTask = async ({ signal }) => new Promise((resolve) => {
    if (signal.aborted) { resolve({ status: 'killed', detail: 'cancelled before wait' }); return }
    signal.addEventListener('abort', () => { cleanup += 1; resolve({ status: 'killed', detail: 'cancelled: ' + signal.reason.message }) }, { once: true })
  })
  const mine = await controller.start({ owner: 'owner-a', batchId: 'batch-mine', task: pendingTask })
  const other = await controller.start({ owner: 'owner-b', batchId: 'batch-other', task: pendingTask })
  assert.equal(service.calls[0].owner, 'owner-a')
  assert.equal(service.calls[1].owner, 'owner-b')
  const denied = controller.cancel('owner-b', 'batch-mine', 'steal')
  assert.equal(denied.outcome, 'not-found')
  assert.equal(service.records.get(mine.jobId).killCalls, 0, 'a foreign owner must never reach official kill')
  assert.equal(service.records.get(mine.jobId).hooks !== undefined, true)
  assert.equal(service.records.get(mine.jobId).settled, false)
  const first = controller.cancel('owner-a', 'batch-mine', 'user requested stop')
  assert.deepEqual(first, { outcome: 'requested', jobId: mine.jobId, batchId: 'batch-mine', owner: 'owner-a' })
  const second = controller.cancel('owner-a', 'batch-mine', 'again')
  assert.equal(second.outcome, 'requested', 'repeating cancel while settling is idempotent')
  assert.equal(service.records.get(mine.jobId).killCalls, 1, 'official kill called once for the live mapping')
  assert.equal(service.records.get(mine.jobId).killReason, 'user requested stop')
  const outcome = await service.wait(mine.jobId)
  assert.equal(outcome.status, 'killed')
  assert.match(outcome.detail, /cancelled: user requested stop/)
  assert.equal(cleanup, 1)
  assert.equal(service.records.get(other.jobId).settled, false, 'other owner batch keeps running')
  assert.equal(service.records.get(other.jobId).killCalls, 0)
  const after = controller.cancel('owner-a', 'batch-mine', 'late')
  assert.equal(after.outcome, 'not-found')
  assert.equal(controller.cancel('owner-a', 'batch-other').outcome, 'not-found')
})

test('batch-jobs start degrades only for absent service or explicit no-controller before the starter; all other failures reject without rerunning', async () => {
  let invoked = 0
  const missing = createBatchJobs({ jobs: () => undefined })
  assert.deepEqual(
    await missing.start({ owner: 'o', batchId: 'b', task: async () => { invoked += 1; return { status: 'completed' } } }),
    { started: false, code: 'jobs-unavailable', message: missing.lastUnavailable?.().message },
  )
  assert.equal(invoked, 0)
  assert.match(missing.lastUnavailable().message, /ctx\.jobs|官方|后台/)
  const noController = createJobService({ failBefore: Object.assign(new Error('background jobs unavailable: no job controller serves this agent'), { code: 'JOB_CONTROLLER_UNAVAILABLE' }) })
  const ctrl = createBatchJobs({ jobs: () => noController })
  const degraded = await ctrl.start({ owner: 'o', batchId: 'b', task: async () => { invoked += 1; return { status: 'completed' } } })
  assert.equal(degraded.started, false)
  assert.equal(degraded.code, 'job-controller-unavailable')
  assert.match(degraded.message, /控制器|controller/)
  assert.equal(noController.calls.length, 1)
  assert.equal(invoked, 0)
  for (const [code, message] of [['JOB_LIMIT_REACHED', 'background job limit reached for this owner (limit: 10)'], ['JOB_OWNER_NOT_LIVE', 'session has no live agent']]) {
    const failure = Object.assign(new Error(message), { code })
    const service = createJobService({ failBefore: failure })
    const controller = createBatchJobs({ jobs: service })
    const error = await controller.start({ owner: 'o', batchId: 'b', task: async () => { invoked += 1; return { status: 'completed' } } }).then(() => null, (reason) => reason)
    assert.ok(error)
    assert.equal(error.code, code)
    assert.equal(service.calls.length, 1)
    assert.equal(invoked, 0)
  }
  // A generic failure before run also must not degrade: only JOB_CONTROLLER_UNAVAILABLE with no starter invocation qualifies.
  const generic = createJobService({ failBefore: new Error('unexpected registry failure') })
  const genericCtrl = createBatchJobs({ jobs: generic })
  const genericError = await genericCtrl.start({ owner: 'o', batchId: 'b', task: async () => { invoked += 1; return { status: 'completed' } } }).then(() => null, (reason) => reason)
  assert.match(genericError.message, /unexpected registry failure/)
  assert.equal(generic.calls.length, 1)
  assert.equal(invoked, 0)
  // Failure after starter ran: abort and await cleanup, then reject; never retry.
  const after = createJobService({ failAfterRun: new Error('registry commit failed') })
  const afterCtrl = createBatchJobs({ jobs: after })
  let startedTask = 0
  let sawAbort = false
  const afterError = await afterCtrl.start({
    owner: 'o', batchId: 'after', task: async ({ signal }) => {
      startedTask += 1
      await new Promise((resolve) => { if (signal.aborted) { sawAbort = true; resolve(); return } signal.addEventListener('abort', () => { sawAbort = true; resolve() }, { once: true }) })
      return signal.aborted ? { status: 'killed', detail: 'registry commit failed' } : { status: 'completed' }
    },
  }).then(() => null, (reason) => reason)
  assert.match(afterError.message, /registry commit failed/)
  assert.equal(after.calls.length, 1, 'no retry through jobs.start')
  assert.equal(startedTask, 1, 'the already-started producer is not run a second time')
  assert.equal(sawAbort, true, 'post-starter failure aborts the started work')
  assert.equal(afterCtrl.activeJob('o', 'after'), undefined, 'cleanup completed before start rejected')
})

test('batch-jobs dispose cancels active official jobs and tracked foreground runs, waits cleanup and refuses new starts', async () => {
  const service = createJobService()
  const controller = createBatchJobs({ jobs: () => service })
  let releaseCleanup
  const cleanupGate = new Promise((resolve) => { releaseCleanup = resolve })
  let backgroundCleaned = false
  const started = await controller.start({
    owner: 'owner-x', batchId: 'batch-unload', task: async ({ signal }) => {
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      await cleanupGate
      backgroundCleaned = true
      return { status: 'killed', detail: 'unloading' }
    },
  })
  let foregroundCleaned = false
  const foregroundAbort = new AbortController()
  let releaseForeground
  const foregroundGate = new Promise((resolve) => { releaseForeground = resolve })
  const foregroundDone = (async () => { await foregroundGate; foregroundCleaned = true })()
  controller.trackForeground({ owner: 'owner-x', batchId: 'batch-fg', controller: foregroundAbort, done: foregroundDone })
  let disposed = false
  const disposing = controller.dispose().then(() => { disposed = true })
  await waitUntil(() => service.records.get(started.jobId).killCalls === 1)
  assert.equal(service.records.get(started.jobId).killReason, 'plugin unloaded')
  assert.equal(foregroundAbort.signal.aborted, true)
  await delay(20)
  assert.equal(disposed, false, 'dispose must await job cleanup, not just request cancellation')
  releaseCleanup()
  await delay(0)
  assert.equal(backgroundCleaned, true)
  assert.equal(disposed, false, 'a tracked foreground run still holds cleanup')
  releaseForeground()
  await disposing
  assert.equal(foregroundCleaned, true)
  const outcome = await service.wait(started.jobId)
  assert.equal(outcome.status, 'killed')
  assert.equal(controller.activeJob('owner-x', 'batch-unload'), undefined)
  const error = await controller.start({ owner: 'owner-x', batchId: 'batch-new', task: async () => ({ status: 'completed' }) }).then(() => null, (reason) => reason)
  assert.ok(error)
  assert.equal(error.code, 'BATCH_JOBS_CLOSED')
  assert.equal(service.calls.length, 1)
})

/** Minimal real-orchestrate subagents driven by an async handler. */
function trackedSubagents(handler) {
  const calls = []
  const disposed = []
  const itemOf = (spec) => Number(/item (\d+)\//.exec(spec.label)[1]) - 1
  const stageOf = (spec) => Number(/stage (\d+)\//.exec(spec.label)[1]) - 1
  return {
    calls, disposed, itemOf, stageOf,
    subagents: {
      resolveMaxDepth: () => 3,
      async startActivation(spec) {
        const index = calls.length
        calls.push(spec)
        const result = Promise.resolve().then(() => handler(spec, index))
        return { childId: `child-${index + 1}`, agentName: `worker-${index + 1}`, result, dispose: async () => { disposed.push(index) } }
      },
    },
  }
}
const textResult = (text) => ({ output: [{ type: 'text', text }], stopReason: 'completed' })

test('integration: delegate_status(cancel) kills only the same root official job, and saved completed stages remain retrievable after cancellation', async () => {
  const ROOT_A = { id: 'root-a' }
  const ROOT_B = { id: 'root-b' }
  const results = createBatchResults()
  const service = createJobService()
  const controller = createBatchJobs({ jobs: () => service })
  let calls
  const fake = trackedSubagents(async (spec, index) => {
    if (fake.stageOf(spec) === 0) return textResult('saved-first-stage-output')
    await new Promise((resolve) => spec.signal.addEventListener('abort', resolve, { once: true }))
    return { output: [], stopReason: 'aborted' }
  })
  calls = fake.calls
  const orchestrate = createOrchestrateTool({
    defineTool: (d) => d, subagents: fake.subagents, config: cfg(), leases: createWriteLeases(), getWorkspaceRoot: () => 'C:/repo',
    results, jobs: () => service, batchJobs: controller,
  })
  const receipt = await orchestrate.execute({
    cwd: 'C:/repo', items: ['only-item'], stages: [{ name: 'first', prompt: 'p1' }, { name: 'second', prompt: 'p2' }], readOnly: true,
  }, execFor(ROOT_A.id))
  assert.equal(receipt.background, true)
  await waitUntil(() => calls.length === 2)
  // Wait for the first stage record to be durably written before cancelling.
  let saved
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { saved = await results.read({ owner: ROOT_A.id, batchId: receipt.batchId, stageIndex: 0 }); break } catch (error) { if (error.code !== 'RECORD_NOT_FOUND') throw error; await delay(5) }
  }
  assert.ok(saved, 'the first stage must already be recorded')
  assert.match(saved.text, /saved-first-stage-output/)
  const roots = new Set([ROOT_A, ROOT_B])
  const status = createDelegateStatusTool({
    timeline: { queryParent() { assert.fail('result/cancel must never read the delegation timeline') }, queryDelivery() { assert.fail('result/cancel must never read the delegation timeline') } },
    isRootAgent: (agent) => roots.has(agent), batchResults: results, batchJobs: controller,
  })
  const denied = await status.execute({ action: 'cancel', batchId: receipt.batchId }, { agent: ROOT_B })
  assert.equal(denied.details.outcome, 'not-found')
  assert.equal(service.records.get(receipt.jobId).killCalls, 0, 'another root cannot cancel this mapped job')
  assert.equal(service.records.get(receipt.jobId).settled, false)
  const cancelled = await status.execute({ action: 'cancel', batchId: receipt.batchId }, { agent: ROOT_A })
  assert.equal(cancelled.details.outcome, 'requested')
  assert.equal(cancelled.details.jobId, receipt.jobId)
  assert.equal(cancelled.details.batchId, receipt.batchId)
  assert.equal(service.records.get(receipt.jobId).killCalls, 1)
  const outcome = await service.wait(receipt.jobId)
  assert.equal(outcome.status, 'killed')
  assert.match(outcome.result, new RegExp(receipt.batchId))
  assert.match(outcome.result, /delegate_status/)
  assert.match(outcome.result, /result/)
  assert.match(outcome.result, /不.*重做|不要.*重做|勿.*重做/)
  assert.equal(fake.disposed.length >= 2, true, 'all started workers were disposed before the job settled')
  assert.equal(controller.activeJob(ROOT_A.id, receipt.batchId), undefined)
  const finalRead = await status.execute({ action: 'result', batchId: receipt.batchId }, { agent: ROOT_A })
  assert.equal(finalRead.details.meta.state, 'finished')
  assert.equal(finalRead.details.meta.status, 'aborted')
  const savedFinal = JSON.parse(finalRead.details.text)
  assert.equal(savedFinal.results[0], null)
  const stageZero = await status.execute({ action: 'result', batchId: receipt.batchId, stageIndex: 0 }, { agent: ROOT_A })
  assert.match(stageZero.details.text, /saved-first-stage-output/)
  const stageOne = await status.execute({ action: 'result', batchId: receipt.batchId, stageIndex: 1 }, { agent: ROOT_A })
  assert.match(stageOne.details.text, /aborted/)
  const lateCancel = await status.execute({ action: 'cancel', batchId: receipt.batchId }, { agent: ROOT_A })
  assert.equal(lateCancel.details.outcome, 'not-found')
  assert.equal(service.records.get(receipt.jobId).killCalls, 1, 'settled job is not killed again')
})

test('integration: persistent private domain opens lazily once, survives restart for result pickup, marks running interrupted, and closes on unload without touching a state domain', async () => {
  const ROOT_P = { id: 'root-persist' }
  const facility = createFakeFacility()
  // Another domain on the same facility represents the original state store; batch code must never open or close it.
  const stateDomain = await facility.open({ name: 'dsh_orchestrator_state', version: 1, layout: 'per-record', tables: { records: {} }, global: {} })
  const store = createBatchResults({ facility })
  const controller = createBatchJobs({ jobs: () => undefined, logger: { warn() {} } })
  const fake = trackedSubagents(async () => textResult('persisted-output'))
  const orchestrate = createOrchestrateTool({
    defineTool: (d) => d, subagents: fake.subagents, config: cfg(), leases: createWriteLeases(), getWorkspaceRoot: () => 'C:/repo',
    results: store, batchJobs: controller, jobs: () => undefined,
  })
  assert.deepEqual(facility.opened, ['dsh_orchestrator_state'], 'construction must not open the batch domain')
  const first = await orchestrate.execute({
    cwd: 'C:/repo', items: [1], stages: [{ name: 'only', prompt: 'p' }], readOnly: true, background: false,
  }, execFor(ROOT_P.id))
  assert.equal(first.compact, undefined, 'a small foreground result stays compatible')
  assert.deepEqual(facility.opened, ['dsh_orchestrator_state', BATCH_RESULTS_DOMAIN], 'the private batch domain is opened lazily once per execution path')
  // results.open is called for each execution, but its idempotent promise shares one facility.open.
  const batchOpens = facility.opened.filter((name) => name === BATCH_RESULTS_DOMAIN).length
  assert.equal(batchOpens, 1, 'the private batch domain is opened exactly once')
  // A second batch on the same plugin instance reuses the already-open store.
  const big = 'q'.repeat(61396)
  const bigFake = trackedSubagents(async () => textResult(big))
  const bigOrchestrate = createOrchestrateTool({
    defineTool: (d) => d, subagents: bigFake.subagents, config: cfg(), leases: createWriteLeases(), getWorkspaceRoot: () => 'C:/repo',
    results: store, batchJobs: controller, jobs: () => undefined,
  })
  const bigReceipt = await bigOrchestrate.execute({
    cwd: 'C:/repo', items: [1], stages: [{ name: 'only', prompt: 'p' }], readOnly: true,
  }, execFor(ROOT_P.id))
  assert.equal(bigReceipt.compact, true, 'default background without a jobs service degrades to foreground; oversized receipt is compact')
  assert.equal(bigReceipt.storage, 'persistent')
  assert.equal(bigReceipt.persistent, true)
  assert.equal(bigReceipt.domainName, BATCH_RESULTS_DOMAIN)
  assert.equal(facility.opened.filter((name) => name === BATCH_RESULTS_DOMAIN).length, 1, 'reused after the first open')
  assert.equal(stateDomain.table('records').size, 0)
  // Simulated plugin unload: dispose controller (no active jobs here) then close its private store.
  await controller.dispose()
  await store.close()
  assert.equal(facility.active.has(BATCH_RESULTS_DOMAIN), false, 'unload closes the private domain')
  assert.equal(facility.active.has('dsh_orchestrator_state'), true, 'the original state store is untouched')
  assert.equal(facility.closed.includes('dsh_orchestrator_state'), false)
  stateDomain.table('records') // still open and usable
  await stateDomain.close()
  // Cold restart: new store/controller/tools over the same persisted facility.
  const store2 = createBatchResults({ facility })
  const controller2 = createBatchJobs({ jobs: () => undefined })
  const status2 = createDelegateStatusTool({ timeline: {}, isRootAgent: (agent) => agent?.id === ROOT_P.id, batchResults: store2, batchJobs: controller2 })
  let offset = 0
  let text = ''
  let firstPage
  for (;;) {
    const page = await status2.execute({ action: 'result', batchId: bigReceipt.batchId, offset, pageSize: 16000 }, { agent: ROOT_P })
    firstPage ??= page
    assert.equal(page.details.storage, 'persistent')
    assert.equal(page.details.persistent, true)
    assert.equal(page.details.domainName, BATCH_RESULTS_DOMAIN)
    assert.match(page.content[0].text, /持久/)
    assert.match(page.content[0].text, new RegExp(BATCH_RESULTS_DOMAIN))
    text += page.details.text
    if (page.details.nextOffset === null) break
    offset = page.details.nextOffset
  }
  assert.ok(firstPage.details.totalChars > 61396)
  const restored = JSON.parse(text)
  assert.equal(restored.results[0].output, big)
  assert.equal(facility.opened.filter((name) => name === BATCH_RESULTS_DOMAIN).length, 2, 'the new plugin instance opens the domain lazily once')
  // A batch left running by the old process reopens as interrupted: saved stages remain readable, final result is not fabricated.
  await store2.open()
  await store2.begin({ owner: ROOT_P.id, batchId: 'batch-interrupted', itemCount: 1, stageCount: 2 })
  await store2.record({ owner: ROOT_P.id, batchId: 'batch-interrupted', itemIndex: 0, stageIndex: 0, childId: 'old-child', output: 'survived restart' })
  await store2.close()
  const store3 = createBatchResults({ facility })
  const status3 = createDelegateStatusTool({ timeline: {}, isRootAgent: (agent) => agent?.id === ROOT_P.id, batchResults: store3 })
  const interruptedFinal = await status3.execute({ action: 'result', batchId: 'batch-interrupted' }, { agent: ROOT_P })
    .then(() => null, (error) => error)
  assert.ok(interruptedFinal)
  assert.equal(interruptedFinal.code, 'RESULT_NOT_AVAILABLE')
  assert.match(interruptedFinal.message, /interrupted|中断/)
  const interruptedStage = await status3.execute({ action: 'result', batchId: 'batch-interrupted', stageIndex: 0 }, { agent: ROOT_P })
  assert.match(interruptedStage.details.text, /survived restart/)
  assert.equal(interruptedStage.details.meta.state, 'interrupted')
  await store3.close()
})

test('integration: storageDomain open failure aborts before any official job or worker starts and never falls back to memory', async () => {
  const ROOT_F = { id: 'root-fail' }
  const facility = createFakeFacility({ failOpen: (spec) => spec.name === BATCH_RESULTS_DOMAIN ? new Error('private domain denied') : undefined })
  const store = createBatchResults({ facility })
  const service = createJobService()
  const controller = createBatchJobs({ jobs: () => service })
  const fake = trackedSubagents(async () => textResult('must not run'))
  const orchestrate = createOrchestrateTool({
    defineTool: (d) => d, subagents: fake.subagents, config: cfg(), leases: createWriteLeases(), getWorkspaceRoot: () => 'C:/repo',
    results: store, batchJobs: controller, jobs: () => service,
  })
  const error = await orchestrate.execute({
    cwd: 'C:/repo', items: [1], stages: [{ name: 's', prompt: 'p' }], readOnly: true,
  }, execFor(ROOT_F.id)).then(() => null, (failure) => failure)
  assert.ok(error, 'a broken storage domain must fail the call')
  assert.equal(error.code, 'STORAGE_FAILURE')
  assert.match(error.message, /STORAGE_FAILURE/)
  assert.match(error.message, /private domain denied/)
  assert.equal(service.calls.length, 0, 'no official job is started before storage is ready')
  assert.equal(fake.calls.length, 0, 'no worker runs without batch persistence')
  await assert.rejects(() => store.open(), (failure) => failure.code === 'STORAGE_FAILURE', 'memory fallback must not be substituted')
})
