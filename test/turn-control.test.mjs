import assert from 'node:assert/strict'
import test from 'node:test'
import * as turnControl from '../lib/turn-control.js'
import {
  HANDOFF_RECENCY_REMINDER,
  HANDOFF_RECENCY_REMINDER_COLLAB,
  HANDOFF_RECENCY_REMINDER_COLLAB_EN,
  appendHandoffReminder,
  createTurnControl,
  handoffRecencyReminder,
  isHandoffReminded,
} from '../lib/turn-control.js'

const activation = { kind: 'activation', subagentId: 'child' }
const REMINDER = '提示：若本批任务已全部派发，请简述已确认的交接安排后直接结束本回合静默等待完成通知；勿轮询 delegate_status。'
const REMINDER_EN = 'Note: Once all tasks in this batch have been dispatched, briefly summarize the confirmed handoff and end this turn silently to await completion notices; do not poll delegate_status.'
const COLLAB_REMINDER = '提示：协同模式已开启，派发后可继续并行处理未委派的独立工作（避免与子代理写域冲突）；若无其他独立工作再简述交接并结束本回合等待完成通知，勿轮询 delegate_status。'
const COLLAB_REMINDER_EN = 'Note: Collaboration mode is enabled. After dispatch, you may continue undelegated independent work in parallel (avoiding write-scope conflicts with subagents); once no independent work remains, briefly summarize the handoff and end this turn to await completion notices. Do not poll delegate_status.'
const MESSAGE_TEXT = 'message delivered to agent child-1'

function harness(config = { enabled: true }, { loadMessage } = {}) {
  const messages = []
  const warnings = []
  const agent = { id: 'root', inject: (message) => messages.push(message) }
  const calls = []
  const exec = (name, callId = name) => ({ agent, name, callId, concludeTurn() { calls.push(this.callId) } })
  const turns = createTurnControl({
    resolve: () => config,
    loadMessage: loadMessage ?? (async () => (message) => message),
    warn: (text) => warnings.push(text),
  })
  const turn = { turn: 2, agent }
  turns.begin({ ...turn, step: 1 }, [])
  return { turns, turn, exec, messages, warnings, calls }
}

test('exports the exact recency reminder and keeps only the lightweight turn-control interface', () => {
  assert.equal(HANDOFF_RECENCY_REMINDER, REMINDER)
  const { turns } = harness()
  assert.deepEqual(Object.keys(turns).sort(), [
    'begin', 'clear', 'deliver', 'handoff', 'result', 'status', 'stopping', 'transport', 'turnEnded',
  ])
  for (const removed of ['assistant', 'isClosingSummaryStep', 'blockedToolsForStep', 'guardClosingStep']) {
    assert.equal(turns[removed], undefined, removed)
  }
  for (const removed of ['HANDOFF_SUMMARY_SOURCE_KIND', 'CLOSING_SUMMARY_BLOCKED_TOOLS']) {
    assert.equal(removed in turnControl, false, removed)
  }
})

test('appendHandoffReminder appends to text content without mutating the original receipt', () => {
  const value = { messageId: 'm-1' }
  const contexts = [{ id: 'ctx-1' }]
  const originalBlock = { type: 'text', text: MESSAGE_TEXT, meta: 'kept' }
  const original = { isError: false, value, additionalContexts: contexts, content: [originalBlock] }
  const result = appendHandoffReminder(original)
  assert.notEqual(result, original)
  assert.equal(result.isError, false)
  assert.equal(result.value, value)
  assert.equal(result.additionalContexts, contexts)
  assert.equal(original.content[0], originalBlock)
  assert.equal(original.content[0].text, MESSAGE_TEXT)
  assert.equal(original.content.length, 1)
  assert.equal(result.content.length, 1)
  assert.notEqual(result.content[0], originalBlock)
  assert.equal(result.content[0].meta, 'kept')
  assert.equal(result.content[0].text, `${MESSAGE_TEXT}\n${REMINDER}`)
  assert.equal(result.content[0].text.endsWith(`\n${REMINDER}`), true)

  // Re-applying the helper is idempotent and never doubles the sentence.
  const again = appendHandoffReminder(result)
  assert.equal(again, result)
  assert.equal(JSON.stringify(again).split(REMINDER).length - 1, 1)
})

test('appendHandoffReminder handles missing, string, non-text and custom-reminder content', () => {
  const value = { messageId: 'm-2' }
  const missing = appendHandoffReminder({ isError: false, value })
  assert.deepEqual(missing.content, [{ type: 'text', text: REMINDER }])
  assert.equal(missing.value, value)

  const stringReceipt = { isError: false, value, content: MESSAGE_TEXT }
  const withString = appendHandoffReminder(stringReceipt)
  assert.equal(withString.content, `${MESSAGE_TEXT}\n${REMINDER}`)
  assert.equal(stringReceipt.content, MESSAGE_TEXT)
  assert.equal(appendHandoffReminder(withString), withString)

  const mixed = [{
    type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AA==' },
  }]
  const withImage = appendHandoffReminder({ isError: false, value, content: mixed })
  assert.equal(withImage.content.length, 2)
  assert.equal(withImage.content[0], mixed[0])
  assert.deepEqual(withImage.content[1], { type: 'text', text: REMINDER })
  assert.equal(mixed.length, 1)

  const custom = '自定义近因提醒。'
  const customResult = appendHandoffReminder({ isError: false, value, content: [{ type: 'text', text: 'ok' }] }, custom)
  assert.equal(customResult.content[0].text, `ok\n${custom}`)
  assert.equal(customResult.content[0].text.includes(REMINDER), false)

  // A reminder already present in any text block, or a failed receipt, is left alone.
  const present = { isError: false, value, content: [{ type: 'text', text: `first\n${REMINDER}` }, { type: 'text', text: 'tail' }] }
  assert.equal(appendHandoffReminder(present), present)
  const failed = { isError: true, value, content: [{ type: 'text', text: 'Error: denied' }] }
  assert.equal(appendHandoffReminder(failed), failed)
  assert.equal(appendHandoffReminder(undefined), undefined)
  assert.equal(appendHandoffReminder(null), null)
})

test('handoffRecencyReminder switches between default and collaboration variants in both call forms', () => {
  assert.equal(HANDOFF_RECENCY_REMINDER_COLLAB, COLLAB_REMINDER)
  assert.equal(HANDOFF_RECENCY_REMINDER_COLLAB_EN, COLLAB_REMINDER_EN)
  assert.equal(handoffRecencyReminder('zh'), REMINDER)
  assert.equal(handoffRecencyReminder('en'), REMINDER_EN)
  assert.equal(handoffRecencyReminder('zh', { collaborative: true }), COLLAB_REMINDER)
  assert.equal(handoffRecencyReminder('en', { collaborative: true }), COLLAB_REMINDER_EN)
  assert.equal(handoffRecencyReminder('zh', { collaborative: false }), REMINDER)
  assert.equal(handoffRecencyReminder('en', { collaborative: false }), REMINDER_EN)
  assert.equal(handoffRecencyReminder({ locale: 'zh', collaborative: true }), COLLAB_REMINDER)
  assert.equal(handoffRecencyReminder({ locale: 'en', collaborative: true }), COLLAB_REMINDER_EN)
  assert.equal(handoffRecencyReminder({ locale: 'en' }), REMINDER_EN)
  assert.equal(handoffRecencyReminder('zh', { collaborative: true }).includes('直接结束本回合静默等待'), false)
  assert.equal(handoffRecencyReminder('en', { collaborative: true }).includes('end this turn silently'), false)
})

test('appendHandoffReminder appends and de-duplicates collaboration reminders', () => {
  const collabEn = appendHandoffReminder({ isError: false, content: 'delivered' }, { locale: 'en', collaborative: true })
  assert.equal(collabEn.content, `delivered\n${COLLAB_REMINDER_EN}`)
  assert.equal(appendHandoffReminder(collabEn, { locale: 'en', collaborative: true }), collabEn)
  const collabZh = appendHandoffReminder({ isError: false, content: [{ type: 'text', text: '已送达' }] }, { locale: 'zh', collaborative: true })
  assert.equal(collabZh.content[0].text, `已送达\n${COLLAB_REMINDER}`)
  assert.equal(appendHandoffReminder(collabZh, { locale: 'zh', collaborative: true }), collabZh)
  // Any variant already present keeps the receipt unchanged.
  for (const content of [REMINDER, REMINDER_EN, COLLAB_REMINDER, COLLAB_REMINDER_EN]) {
    const present = { isError: false, content: `ok\n${content}` }
    assert.equal(appendHandoffReminder(present), present, content)
  }
})

test('deliver appends the reminder on success without calling concludeTurn or mutating the host receipt', async () => {
  for (const shape of ['isError-false', 'messageId-only']) {
    const h = harness()
    const { turns, turn, exec, messages, calls } = h
    const value = { messageId: 'm-success' }
    const contexts = [{ id: 'deferred-ctx' }]
    const ok = shape === 'isError-false'
      ? { isError: false, value, additionalContexts: contexts, content: [{ type: 'text', text: MESSAGE_TEXT }] }
      : { value, additionalContexts: contexts, content: [{ type: 'text', text: MESSAGE_TEXT }] }
    const call = exec('send_message', 'send-ok')
    const result = await turns.deliver(call, async () => ok)
    assert.deepEqual(calls, [], shape)
    assert.equal(isHandoffReminded(call), true, shape)
    assert.notEqual(result, ok, shape)
    assert.equal(result.isError, ok.isError, shape)
    assert.equal(result.value, value, shape)
    assert.equal(result.additionalContexts, contexts, shape)
    assert.equal(ok.content[0].text, MESSAGE_TEXT, shape)
    assert.equal(result.content[0].text, `${MESSAGE_TEXT}\n${REMINDER}`, shape)
    turns.result(call, { isError: false, concludesTurn: false })
    await turns.stopping(turn)
    assert.deepEqual(messages, [], shape)
    assert.equal(result.content[0].text.split(REMINDER).length - 1, 1, shape)
    assert.equal(result.content[0].text.endsWith(`\n${REMINDER}`), true, shape)
  }
})

test('deliver is idempotent when the receipt already carries the reminder', async () => {
  const { turns, exec, calls, messages, turn } = harness()
  const ok = { isError: false, value: { messageId: 'm-2' }, content: [{ type: 'text', text: `${MESSAGE_TEXT}\n${REMINDER}` }] }
  const call = exec('send_message', 'already')
  const result = await turns.deliver(call, async () => ok)
  assert.equal(result, ok)
  assert.equal(isHandoffReminded(call), true)
  assert.deepEqual(calls, [])
  assert.equal(result.content[0].text.split(REMINDER).length - 1, 1)
  await turns.stopping(turn)
  assert.deepEqual(messages, [])
})

test('deliver leaves failed, disabled, collaborative and delegated-child receipts untouched', async () => {
  // Failed and ambiguous receipts are returned as-is; failures mark the batch for repair.
  const failed = harness()
  for (const outcome of [
    { isError: true, content: [{ type: 'text', text: 'Error: denied' }], value: { messageId: 'ignored' } },
    {},
    undefined,
  ]) {
    const call = failed.exec('send_message', 'failed')
    assert.equal(await failed.turns.deliver(call, async () => outcome), outcome)
    assert.equal(isHandoffReminded(call), false)
  }
  assert.deepEqual(failed.calls, [])
  assert.equal(failed.messages.length, 0)

  for (const config of [
    { enabled: false },
    { enabled: true, mainAgentCollaborationEnabled: true },
  ]) {
    const h = harness(config)
    const ok = { isError: false, value: { messageId: 'm' }, content: [{ type: 'text', text: MESSAGE_TEXT }] }
    const call = h.exec('send_message', 'gated')
    assert.equal(await h.turns.deliver(call, async () => ok), ok)
    assert.equal(isHandoffReminded(call), false)
    assert.deepEqual(h.calls, [])
    await h.turns.stopping(h.turn)
    assert.deepEqual(h.messages, [])
  }

  const child = harness()
  const childExec = { ...child.exec('send_message', 'child'), agent: { options: { subagentDepth: 1 } } }
  const ok = { isError: false, value: { messageId: 'm' }, content: [{ type: 'text', text: MESSAGE_TEXT }] }
  assert.equal(await child.turns.deliver(childExec, async () => ok), ok)
  assert.equal(isHandoffReminded(childExec), false)
  assert.deepEqual(child.calls, [])
})

test('handoff and deliver success never conclude or inject a summary notice, in any step or after clear', async () => {
  for (const kind of ['delegate', 'send_message']) {
    for (const visible of [true, false]) {
      const { turns, turn, exec, messages, warnings, calls } = harness()
      const call = exec(kind, `${kind}-${visible}`)
      let result
      if (kind === 'delegate') {
        turns.handoff(call, activation)
        turns.handoff(call, activation)
      } else {
        result = await turns.deliver(call, async () => ({ isError: false, value: { messageId: 'm-1' }, content: [{ type: 'text', text: MESSAGE_TEXT }] }))
      }
      turns.result(call, { isError: false, concludesTurn: false })
      await turns.stopping(turn)
      await turns.stopping(turn)
      assert.deepEqual(calls, [], `${kind}/${visible}`)
      assert.deepEqual(messages, [], `${kind}/${visible}`)
      assert.deepEqual(warnings, [], `${kind}/${visible}`)
      if (kind === 'send_message') assert.equal(result.content[0].text.endsWith(REMINDER), true)

      // A later step or turn still has no closing step or hidden tools.
      turns.begin({ ...turn, step: 2 }, [])
      assert.equal(turns.isClosingSummaryStep, undefined)
      await turns.stopping(turn)
      assert.deepEqual(messages, [], `${kind}/${visible}/step2`)

      turns.clear(turn.agent)
      const next = { turn: 3, agent: turn.agent }
      turns.begin({ ...next, step: 1 }, [])
      const later = exec(kind, `${kind}-later`)
      if (kind === 'delegate') turns.handoff(later, activation)
      else await turns.deliver(later, async () => ({ isError: false, value: { messageId: 'm-2' }, content: [{ type: 'text', text: MESSAGE_TEXT }] }))
      turns.result(later, { isError: false, concludesTurn: false })
      await turns.stopping(next)
      assert.deepEqual(messages, [], `${kind}/${visible}/next`)
      assert.deepEqual(calls, [], `${kind}/${visible}/next`)
    }
  }
})

test('invalid handoffs, disabled modes, collaboration and delegated children remain inert without warnings', () => {
  for (const config of [{ enabled: false }, { enabled: true, mainAgentCollaborationEnabled: true }]) {
    const { turns, calls, exec } = harness(config)
    turns.handoff(exec('delegate'), activation)
    assert.deepEqual(calls, [])
  }
  const { turns, exec, calls, warnings } = harness()
  turns.handoff({ ...exec('delegate'), agent: { options: { subagentDepth: 1 } } }, activation)
  turns.handoff(exec('delegate'), {})
  for (let i = 0; i < 2; i++) turns.handoff({ ...exec('delegate'), concludeTurn: undefined }, activation)
  assert.equal(warnings.length, 0)
  assert.deepEqual(calls, [])
})

test('a missing host concludeTurn warns once only when repeated polling actually needs it', () => {
  const { turns, exec, warnings, calls } = harness()
  const noop = exec('delegate', 'handoff-without-host')
  delete noop.concludeTurn
  turns.handoff(noop, activation)
  assert.deepEqual(warnings, [])
  const poll = { ...exec('delegate_status', 'poll'), concludeTurn: undefined }
  const details = { counts: { running: 1 }, items: [{ runId: 'r1' }] }
  turns.status(poll, { action: 'query' }, details)
  assert.deepEqual(warnings, [])
  turns.status(poll, { action: 'query' }, details)
  turns.status(poll, { action: 'query' }, details)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /宿主缺少 concludeTurn/)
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

test('repeated polling through a PTC transport concludes the poll and its owning transport only', async () => {
  const { turns, exec, calls } = harness()
  const details = { counts: { running: 1 }, items: [{ runId: 'r1' }] }
  const outerA = exec('run_code', 'a')
  const outerB = exec('run_code', 'b')
  const pollExec = { ...exec('delegate_status', 'poll'), rootCallId: 'a' }
  const result = await turns.transport(outerA, () => turns.transport(outerB, async () => {
    turns.status(pollExec, { action: 'query' }, details)
    assert.deepEqual(calls, [], 'the first identical observation is still allowed')
    turns.status(pollExec, { action: 'query' }, details)
    assert.deepEqual(calls, ['poll', 'a'])
    return 'completed'
  }))
  assert.equal(result, 'completed')
  assert.deepEqual(calls, ['poll', 'a'], 'the unrelated concurrent transport stays untouched')

  // The explicit parent fallback covers hosts that do not expose the outer call id.
  const parent = exec('run_code', 'parent')
  const nested = { ...exec('delegate_status', 'nested'), parent }
  turns.status(nested, { action: 'query' }, details)
  turns.status(nested, { action: 'query' }, details)
  assert.deepEqual(calls, ['poll', 'a', 'nested', 'parent'])
})

test('repeated polling inside PTC can conclude the turn and still surface batch repair for partial failures', async () => {
  const { turns, turn, exec, calls, messages } = harness()
  const details = { counts: { running: 1 }, items: [{ runId: 'r1' }] }
  const outer = exec('run_code', 'ptc')
  const pollExec = { ...exec('delegate_status', 'ptc-poll'), rootCallId: 'ptc' }
  await turns.transport(outer, async () => {
    turns.status(pollExec, { action: 'query' }, details)
    turns.status(pollExec, { action: 'query' }, details)
    turns.result(exec('edit', 'failed-edit'), { isError: true })
    turns.result(pollExec, { isError: false, concludesTurn: true })
  })
  assert.deepEqual(calls, ['ptc-poll', 'ptc'])
  await turns.stopping({ ...turn, turn: 3 })
  assert.equal(messages.length, 0)
  await turns.stopping(turn)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].source.kind, 'orchestrator-batch-repair')
  await turns.stopping(turn)
  assert.equal(messages.length, 1)
})

test('mixed batch injects one repair in either order; unrelated turns never receive it', async () => {
  for (const reversed of [false, true]) {
    const { turns, turn, exec, messages, calls } = harness()
    const details = { counts: { running: 1 }, items: [{ runId: 'r1' }] }
    turns.status(exec('delegate_status', 'probe'), { action: 'query' }, details)
    const poll = exec('delegate_status', 'repeat')
    turns.status(poll, { action: 'query' }, details)
    assert.deepEqual(calls, ['repeat'])
    const failed = exec('edit', 'failed-edit')
    const outcomes = [[poll, { isError: false, concludesTurn: true }], [failed, { isError: true }]]
    for (const [call, outcome] of reversed ? outcomes.reverse() : outcomes) turns.result(call, outcome)
    await turns.stopping({ ...turn, turn: 3 })
    assert.equal(messages.length, 0)
    await turns.stopping(turn)
    await turns.stopping(turn)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].source.kind, 'orchestrator-batch-repair')
  }
})

test('a concluded batch without failure injects nothing, and turnEnded cleanup is scoped to its turn', async () => {
  const clean = harness()
  const details = { counts: { running: 1 }, items: [{ runId: 'r1' }] }
  clean.turns.status(clean.exec('delegate_status', 'p1'), { action: 'query' }, details)
  const poll = clean.exec('delegate_status', 'p2')
  clean.turns.status(poll, { action: 'query' }, details)
  clean.turns.result(poll, { isError: false, concludesTurn: true })
  await clean.turns.stopping(clean.turn)
  assert.deepEqual(clean.messages, [])

  // A mismatched turn end keeps the current batch, so repeated polling still concludes.
  const mismatched = harness()
  mismatched.turns.turnEnded(mismatched.turn.agent, mismatched.turn.turn + 1)
  mismatched.turns.status(mismatched.exec('delegate_status', 'm1'), { action: 'query' }, details)
  mismatched.turns.status(mismatched.exec('delegate_status', 'm2'), { action: 'query' }, details)
  assert.deepEqual(mismatched.calls, ['m2'])

  // A matching or undefined turn end drops the batch; later polls are inert.
  for (const ending of [2, undefined]) {
    const ended = harness()
    ended.turns.turnEnded(ended.turn.agent, ending)
    ended.turns.status(ended.exec('delegate_status', 'e1'), { action: 'query' }, details)
    ended.turns.status(ended.exec('delegate_status', 'e2'), { action: 'query' }, details)
    assert.deepEqual(ended.calls, [])
  }
})

test('batch-repair injection failures degrade with a warning and never throw into stopping', async () => {
  const pending = harness({ enabled: true }, { loadMessage: async () => { throw new Error('loader unavailable') } })
  const details = { counts: { running: 1 }, items: [{ runId: 'r1' }] }
  pending.turns.status(pending.exec('delegate_status', 'p1'), { action: 'query' }, details)
  const poll = pending.exec('delegate_status', 'p2')
  pending.turns.status(poll, { action: 'query' }, details)
  pending.turns.result(poll, { isError: false, concludesTurn: true })
  pending.turns.result(pending.exec('edit', 'bad'), { isError: true })
  await pending.turns.stopping(pending.turn)
  assert.deepEqual(pending.messages, [])
  assert.equal(pending.warnings.includes('派发纠错提示未送达：loader unavailable'), true)
})
