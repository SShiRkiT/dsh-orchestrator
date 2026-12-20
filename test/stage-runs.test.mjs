import assert from 'node:assert/strict'
import test from 'node:test'
import { createStageRuns } from '../lib/stage-runs.js'

const run = { id: 'item', parentSessionId: 'root', runId: 'next' }
const output = [{ type: 'text', text: 'answer' }]
const end = { ...run, stopReason: 'completed', lastAssistantMessage: output }

function fixture(select, selection) {
  const registry = createStageRuns(select)
  const controller = new AbortController()
  const parent = { id: 'root' }
  const interrupts = []
  const subagents = {
    sendMessage: async () => 'receipt',
    interrupt: (...args) => interrupts.push(args),
  }
  const previous = { childId: run.id, subagents, runs: new Set(['first']) }
  const spec = { parent, prompt: [], signal: controller.signal }
  const handle = registry.resume(previous, spec, selection)
  return { handle, subagents, controller, interrupts, observe: registry.observe, parent }
}

test('a receipt and unrelated events cannot complete a continuation', async () => {
  const { handle, subagents, observe } = fixture()
  handle.start(subagents)
  observe(end, true)
  observe({ ...run, parentSessionId: 'other' })
  observe({ ...run, runId: 'first' })
  assert.equal(handle.runId, undefined)
  observe(run)
  observe({ ...end, runId: 'other' }, true)
  observe({ ...end, id: 'other' }, true)
  observe({ ...end, parentSessionId: 'other' }, true)
  const later = new Promise((resolve) => setImmediate(() => resolve('pending')))
  assert.equal(await Promise.race([handle.result, later]), 'pending')
  observe(end, true)
  assert.deepEqual(await handle.result, { stopReason: 'completed', output })
  handle.dispose()
})

test('missing output and overlapping runs are explicit stage errors', async () => {
  for (const overlap of [false, true]) {
    const { handle, subagents, observe } = fixture()
    handle.start(subagents)
    observe(run)
    if (overlap) observe({ ...run, runId: 'second' })
    else observe({ ...run, stopReason: 'completed' }, true)
    await assert.rejects(handle.result, overlap ? /重叠/ : /未返回/)
    handle.dispose()
  }
})

test('host model rejection leaves the prior selection intact and never sends', async () => {
  const select = async () => { throw new Error('host rejected') }
  const { handle, subagents } = fixture(select, { provider: 'new', model: 'new' })
  let sent = false
  subagents.sendMessage = async () => { sent = true }
  handle.start(subagents)
  await assert.rejects(handle.result, /host rejected/)
  assert.equal(handle.selected, undefined)
  assert.equal(sent, false)
  handle.dispose()
})

test('cancellation interrupts only the owning continuation once', async () => {
  const { handle, subagents, observe, controller, interrupts, parent } = fixture()
  handle.start(subagents)
  observe(run)
  controller.abort()
  handle.dispose()
  handle.dispose()
  observe(end, true)
  assert.deepEqual(await handle.result, { stopReason: 'aborted' })
  assert.deepEqual(interrupts, [[run.id, { kind: 'ancestor', agent: parent }]])
})
