import assert from 'node:assert/strict'
import test from 'node:test'
import { createTurnControl } from '../lib/turn-control.js'

const activation = { kind: 'activation', subagentId: 'child' }

function harness(config = { enabled: true }) {
  const messages = []
  const warnings = []
  const agent = { id: 'root', inject: (message) => messages.push(message) }
  const calls = []
  const exec = (name, callId = name) => ({ agent, name, callId, concludeTurn() { calls.push(this.callId) } })
  const turns = createTurnControl({
    resolve: () => config, loadMessage: async () => (message) => message, warn: (text) => warnings.push(text),
  })
  const turn = { turn: 2, agent }
  turns.begin({ ...turn, step: 1 }, [])
  return { turns, turn, exec, messages, warnings, calls }
}

test('each successful launch concludes once; no extra input on full success', async () => {
  const { turns, turn, exec, messages, calls } = harness()
  for (const id of ['a', 'b']) {
    const call = exec('delegate', id)
    turns.handoff(call, activation)
    turns.handoff(call, activation)
    turns.result(call, { concludesTurn: true })
  }
  await turns.stopping(turn)
  assert.deepEqual(calls, ['a', 'b'])
  assert.deepEqual(messages, [])
})

test('mixed batch injects one repair in either order; unrelated turns never receive it', async () => {
  for (const reversed of [false, true]) {
    const { turns, turn, exec, messages } = harness()
    const ok = exec('delegate')
    turns.handoff(ok, activation)
    const outcomes = [[ok, { concludesTurn: true }], [exec('edit'), { isError: true }]]
    for (const [call, outcome] of reversed ? outcomes.reverse() : outcomes) turns.result(call, outcome)
    await turns.stopping({ ...turn, turn: 3 })
    assert.equal(messages.length, 0)
    await turns.stopping(turn)
    await turns.stopping(turn)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].source.kind, 'orchestrator-batch-repair')
  }
})

test('accepted messages are reprojected; refusal and missing receipt do not conclude', async () => {
  const { turns, exec, calls } = harness()
  for (const outcome of [{ isError: true }, {}, undefined]) {
    assert.equal(await turns.deliver(exec('send_message'), async () => outcome), outcome)
  }
  const ok = { isError: false, value: { messageId: 'm' }, additionalContexts: [{ id: 'ctx' }] }
  const result = await turns.deliver(exec('send_message'), async () => ok)
  assert.deepEqual(result, ok)
  assert.notEqual(result, ok)
  assert.deepEqual(calls, ['send_message'])
})

test('nested PTC marks its owning transport, not a concurrent unrelated one', async () => {
  const { turns, exec, calls } = harness()
  await turns.transport(exec('run_code', 'a'), () => turns.transport(exec('run_code', 'b'), async () => {
    turns.handoff({ ...exec('delegate'), rootCallId: 'a' }, activation)
  }))
  assert.deepEqual(calls, ['delegate', 'a'])
  turns.handoff({ ...exec('delegate', 'nested'), parent: exec('run_code', 'parent') }, activation)
  assert.deepEqual(calls.slice(-2), ['nested', 'parent'])
})

test('no conclusion on disabled dispatch, collaboration, delegated child, failure or old host', () => {
  for (const config of [{ enabled: false }, { enabled: true, mainAgentCollaborationEnabled: true }]) {
    const { turns, calls, exec } = harness(config)
    turns.handoff(exec('delegate'), activation)
    assert.deepEqual(calls, [])
  }
  const { turns, exec, calls, warnings } = harness()
  turns.handoff({ ...exec('delegate'), agent: { options: { subagentDepth: 1 } } }, activation)
  turns.handoff(exec('delegate'), {})
  for (let i = 0; i < 2; i++) turns.handoff({ ...exec('delegate'), concludeTurn: undefined }, activation)
  assert.equal(warnings.length, 1)
  assert.deepEqual(calls, [])
})

test('unchanged running status stops polling; user input, settlement and new evidence grant a fresh query', () => {
  for (const action of ['query', 'summary']) {
    const { turns, exec, calls, turn } = harness()
    const details = { counts: { running: 1 }, items: [{ runId: 'r1' }] }
    const query = () => turns.status(exec('delegate_status'), { action }, details)
    query()
    for (const kind of ['user', 'subagent-settled']) {
      turns.begin({ ...turn, step: 2 }, [{ source: { kind } }])
      query()
    }
    details.items[0].runId = 'r2'
    query()
    turns.status(exec('delegate_status'), { action: 'edit' }, details)
    assert.deepEqual(calls, [])
    turns.begin({ ...turn, step: 3 }, [{ source: { kind: 'runtime-context' } }])
    query()
    assert.deepEqual(calls, ['delegate_status'])
  }
})
