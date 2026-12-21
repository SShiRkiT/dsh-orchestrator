import assert from 'node:assert/strict'
import test from 'node:test'
import { ORCHESTRATION_KIND } from '../lib/api.js'
import {
  attachBatchDetails, buildBatchDetails, buildStageResultEntry, deriveBatchTerminal,
} from '../lib/orchestrate-batch-state.js'
import {
  assertStartHandle, resolveStageAgentPreset, stageSettlementOutcome,
} from '../lib/orchestrate-stage-helpers.js'

test('O8 helper: stage entries keep insertion order and optional field rules', () => {
  const stage = Object.assign(Object.create({ output: 'inherited' }), {
    itemIndex: 1, stageIndex: 2, childId: 'child-1', output: undefined,
  })
  const entry = buildStageResultEntry({ owner: 'owner-1', batchId: 'batch-1', stage, runSignal: { aborted: false } })
  assert.deepEqual(Object.keys(entry), ['owner', 'batchId', 'itemIndex', 'stageIndex', 'childId'])
  assert.equal(Object.hasOwn(entry, 'output'), false)
  const full = buildStageResultEntry({
    owner: 'owner-1',
    batchId: 'batch-1',
    stage: { itemIndex: 0, stageIndex: 1, childId: 'child-2', agentName: 'worker', output: null, error: 'boom' },
    runSignal: { aborted: false },
  })
  assert.deepEqual(Object.keys(full), ['owner', 'batchId', 'itemIndex', 'stageIndex', 'childId', 'agentName', 'output', 'error'])
  assert.equal(full.output, null)
  assert.equal(full.error, 'boom')
})

test('O8 helper: only fresh string failures observed after abort get the aborted prefix', () => {
  const build = (error, aborted) => buildStageResultEntry({
    owner: 'owner-1',
    batchId: 'batch-1',
    stage: { itemIndex: 0, stageIndex: 0, childId: 'child-1', error },
    runSignal: { aborted },
  })
  assert.equal(build('provider failed', true).error, 'aborted: provider failed')
  assert.equal(build('worker was ABORTED', true).error, 'worker was ABORTED')
  assert.equal(build('provider failed', false).error, 'provider failed')
  const structured = Object.assign(new Error('structured'), { code: 'E_WORKER' })
  assert.equal(build(structured, true).error, structured)
})

test('O8 helper: batch details always name the batch, keep key order, sort rows in place and omit falsy extras', () => {
  const rows = [
    { itemIndex: 2, id: 'late-a' },
    { itemIndex: 0, id: 'first' },
    { itemIndex: 2, id: 'late-b' },
  ]
  const fallback = { message: 'shared workspace' }
  const degraded = { code: 'jobs-unavailable' }
  const details = buildBatchDetails({
    batchId: 'batch-1', usedIsolation: true, rows, isolationFallback: fallback, degraded,
  })
  assert.deepEqual(Object.keys(details), ['batchId', 'worktrees', 'isolationFallback', 'backgroundDegraded'])
  assert.equal(details.worktrees, rows)
  assert.equal(details.isolationFallback, fallback)
  assert.equal(details.backgroundDegraded, degraded)
  assert.deepEqual(rows.map((row) => row.id), ['first', 'late-a', 'late-b'])
  const emptyRows = []
  const bare = buildBatchDetails({
    batchId: 'batch-1', usedIsolation: true, rows: emptyRows, isolationFallback: undefined, degraded: null,
  })
  assert.deepEqual(bare, { batchId: 'batch-1', worktrees: emptyRows })
  assert.equal(bare.worktrees, emptyRows)
  assert.deepEqual(Object.keys(bare), ['batchId', 'worktrees'])
  assert.deepEqual(buildBatchDetails({ batchId: 'batch-2', usedIsolation: false }), { batchId: 'batch-2' })
})

test('O8 helper: attaching details preserves the base identity when empty and never mutates it', () => {
  const base = { kind: ORCHESTRATION_KIND, details: 'original' }
  assert.equal(attachBatchDetails(base, {}), base)
  const attached = attachBatchDetails(base, { batchId: 'batch-1' })
  assert.deepEqual(attached, { kind: ORCHESTRATION_KIND, details: { batchId: 'batch-1' } })
  assert.equal(base.details, 'original')
  assert.deepEqual(Object.keys(attachBatchDetails({ kind: 'x' }, { batchId: 'batch-1' })), ['kind', 'details'])
})

test('O8 helper: terminal state distinguishes completed, aborted and failed runs', () => {
  const payload = { kind: ORCHESTRATION_KIND, agentsStarted: 1, results: ['ok'], errors: [] }
  const partial = { kind: ORCHESTRATION_KIND, agentsStarted: 1, results: [null], errors: [] }
  const plan = { items: ['a', 'b'] }
  const primary = new Error('primary')
  const storage = new Error('storage')
  const completed = deriveBatchTerminal({
    payload, partial, primaryError: undefined, storageError: undefined, aborted: true, plan,
  })
  assert.deepEqual(Object.keys(completed), ['base', 'completedRun', 'state', 'error'])
  assert.equal(completed.base, payload)
  assert.equal(completed.completedRun, true)
  assert.equal(completed.state, 'completed')
  assert.equal(completed.error, undefined)
  const aborted = deriveBatchTerminal({ payload, partial, primaryError: primary, storageError: storage, aborted: true, plan })
  assert.equal(aborted.base, payload)
  assert.equal(aborted.completedRun, false)
  assert.equal(aborted.state, 'aborted')
  assert.equal(aborted.error, primary)
  const storageOnly = deriveBatchTerminal({
    payload, partial, primaryError: undefined, storageError: storage, aborted: true, plan,
  })
  assert.equal(storageOnly.state, 'failed')
  assert.equal(storageOnly.error, storage)
  const partialOnly = deriveBatchTerminal({
    payload: undefined, partial, primaryError: undefined, storageError: undefined, aborted: false, plan,
  })
  assert.equal(partialOnly.base, partial)
  assert.equal(partialOnly.completedRun, false)
  assert.equal(partialOnly.state, 'failed')
  const fallback = deriveBatchTerminal({
    payload: undefined, partial: undefined, primaryError: undefined, storageError: storage, aborted: false, plan,
  })
  assert.deepEqual(Object.keys(fallback.base), ['kind', 'agentsStarted', 'results', 'errors'])
  assert.deepEqual(fallback.base, {
    kind: ORCHESTRATION_KIND, agentsStarted: 0, results: [null, null], errors: [],
  })
  assert.equal(fallback.state, 'failed')
  assert.equal(fallback.error, storage)
})

test('O8 helper: stage preset resolution inherits, resolves defaults and rejects resumed switches', () => {
  assert.equal(resolveStageAgentPreset({}, { preset: 'inherited' }, 'batch-default'), 'inherited')
  assert.equal(resolveStageAgentPreset({}, undefined, 'batch-default'), 'batch-default')
  assert.equal(resolveStageAgentPreset({ agentPreset: '  explicit  ' }, { preset: 'explicit' }, 'batch-default'), 'explicit')
  assert.equal(resolveStageAgentPreset({ agentPreset: 'inherit' }, undefined, 'batch-default'), undefined)
  assert.throws(
    () => resolveStageAgentPreset({ agentPreset: 'other' }, { preset: 'inherited' }, 'batch-default'),
    (error) => error instanceof Error && error.message === '切换启动预设请指定 reuse: false。',
  )
})

test('O8 helper: start receipts require a non-null object with a thenable result', () => {
  assert.equal(assertStartHandle({ result: Promise.resolve('ok') }), undefined)
  assert.equal(assertStartHandle({ result: { then() {} } }), undefined)
  for (const invalid of [null, undefined, {}, { result: undefined }, { result: 'text' }, () => {}]) {
    assert.throws(
      () => assertStartHandle(invalid),
      (error) => error instanceof Error && error.message === 'subagent startActivation did not return a result promise' && error.name === 'Error',
    )
  }
})

test('O8 helper: settlement outcomes keep their exact key sets and raw result', () => {
  const failure = new Error('stage failed')
  const raw = { text: 'raw' }
  const failed = stageSettlementOutcome({ failed: true, failure, output: 'ignored', rawResult: raw, itemIndex: 3, stageIndex: 4 })
  assert.deepEqual(Object.keys(failed), ['ok', 'error', 'rawResult', 'itemIndex', 'stageIndex'])
  assert.equal(failed.ok, false)
  assert.equal(failed.error, failure)
  assert.equal(failed.rawResult, raw)
  assert.equal(Object.hasOwn(failed, 'output'), false)
  const succeeded = stageSettlementOutcome({ failed: false, failure, output: null, rawResult: undefined, itemIndex: 0, stageIndex: 1 })
  assert.deepEqual(Object.keys(succeeded), ['ok', 'output', 'rawResult', 'itemIndex', 'stageIndex'])
  assert.equal(succeeded.ok, true)
  assert.equal(succeeded.output, null)
  assert.equal(Object.hasOwn(succeeded, 'rawResult'), true)
  assert.equal(succeeded.rawResult, undefined)
  assert.equal(Object.hasOwn(succeeded, 'error'), false)
})
