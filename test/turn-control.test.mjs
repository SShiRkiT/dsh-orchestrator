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

test('silent delegate handoff injects one summary notice per turn and resets after clear', async () => {
  const { turns, turn, exec, messages } = harness()
  turns.assistant(turn.agent, { turn: turn.turn, message: { content: [{ type: 'thinking', thinking: 'plan' }, { type: 'tool-call', name: 'delegate' }] } })
  const call1 = exec('delegate', 'd1')
  turns.handoff(call1, activation)
  turns.result(call1, { concludesTurn: true })
  await turns.stopping(turn)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].source.kind, 'orchestrator-handoff-summary')

  turns.begin({ ...turn, step: 2 }, [{ source: { kind: 'orchestrator-handoff-summary' } }])
  turns.assistant(turn.agent, { turn: turn.turn, message: { content: '   ' } })
  const call2 = exec('delegate', 'd2')
  turns.handoff(call2, activation)
  turns.result(call2, { concludesTurn: true })
  await turns.stopping(turn)
  assert.equal(messages.length, 1)

  turns.clear(turn.agent)
  const nextTurn = { turn: 3, agent: turn.agent }
  turns.begin({ ...nextTurn, step: 1 }, [])
  turns.assistant(turn.agent, { turn: 3, message: { content: [{ type: 'text', text: ' \n ' }] } })
  const call3 = exec('delegate', 'd3')
  turns.handoff(call3, activation)
  turns.result(call3, { concludesTurn: true })
  await turns.stopping(nextTurn)
  assert.equal(messages.length, 2)
  assert.equal(messages[1].source.kind, 'orchestrator-handoff-summary')
})

test('silent send_message handoff injects one summary notice at stopping', async () => {
  const { turns, turn, exec, messages } = harness()
  turns.assistant(turn.agent, { turn: turn.turn, message: { content: [{ type: 'thinking', thinking: 'wake child' }] } })
  const call = exec('send_message')
  await turns.deliver(call, async () => ({ isError: false, value: { messageId: 'm-1' } }))
  turns.result(call, { concludesTurn: true })
  await turns.stopping(turn)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].source.kind, 'orchestrator-handoff-summary')
})

test('delegate and send_message with visible text inject zero summary notices', async () => {
  for (const kind of ['delegate', 'send_message']) {
    const { turns, turn, exec, messages } = harness()
    turns.assistant(turn.agent, {
      turn: turn.turn,
      message: { content: [{ type: 'thinking', thinking: 't' }, { type: 'text', text: '已交接给子代理处理。' }] },
    })
    const call = exec(kind)
    if (kind === 'delegate') turns.handoff(call, activation)
    else await turns.deliver(call, async () => ({ isError: false, value: { messageId: 'm-2' } }))
    turns.result(call, { concludesTurn: true })
    await turns.stopping(turn)
    assert.equal(messages.length, 0)
  }
})

test('repeated delegate_status polling stop without visible text injects zero summary notices', async () => {
  const { turns, turn, exec, messages } = harness()
  const details = { counts: { running: 1 }, items: [{ runId: 'r1' }] }
  turns.status(exec('delegate_status', 's1'), { action: 'query' }, details)
  turns.begin({ ...turn, step: 2 }, [])
  turns.assistant(turn.agent, { turn: turn.turn, message: { content: [{ type: 'tool-call', name: 'delegate_status' }] } })
  const poll = exec('delegate_status', 's2')
  turns.status(poll, { action: 'query' }, details)
  turns.result(poll, { concludesTurn: true })
  await turns.stopping(turn)
  assert.equal(messages.length, 0)
})

test('mixed partial failure without visible text injects only batch-repair, never handoff-summary', async () => {
  const { turns, turn, exec, messages } = harness()
  turns.assistant(turn.agent, { turn: turn.turn, message: { content: [{ type: 'thinking', thinking: 'dispatch' }] } })
  const ok = exec('delegate', 'ok')
  turns.handoff(ok, activation)
  turns.result(ok, { concludesTurn: true })
  turns.result(exec('edit', 'fail'), { isError: true })
  await turns.stopping(turn)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].source.kind, 'orchestrator-batch-repair')
})

test('no handoff-summary when assistant event is absent or collaboration is enabled', async () => {
  const withoutAssistant = harness()
  const callA = withoutAssistant.exec('delegate')
  withoutAssistant.turns.handoff(callA, activation)
  withoutAssistant.turns.result(callA, { concludesTurn: true })
  await withoutAssistant.turns.stopping(withoutAssistant.turn)
  assert.equal(withoutAssistant.messages.length, 0)

  const collab = harness({ enabled: true, mainAgentCollaborationEnabled: true })
  collab.turns.assistant(collab.turn.agent, { turn: collab.turn.turn, message: { content: [{ type: 'thinking', thinking: 'x' }] } })
  const callB = collab.exec('delegate')
  collab.turns.handoff(callB, activation)
  collab.turns.result(callB, { concludesTurn: true })
  await collab.turns.stopping(collab.turn)
  assert.equal(collab.messages.length, 0)
})
