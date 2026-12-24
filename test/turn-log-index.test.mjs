import assert from 'node:assert/strict'
import test from 'node:test'

import { normalizeTurnEnd, lastTurnEnd } from '../lib/supervision-log.js'
import { readSessionEvents, inspectHostChildState } from '../lib/reconcile.js'
import {
  indexChildTurns,
  detectSwallowedReport,
  formatChildTurnIndex,
  formatChildTurnResult,
  fallbackTurnFromLastMessage,
} from '../lib/turn-log-index.js'

let seqCounter = 0
const nextSeq = () => ++seqCounter

function turnStart(turn) {
  return { type: 'turn/start', seq: nextSeq(), data: { turn } }
}

function userMessage(turn, kind, extra = {}) {
  const source = kind === undefined ? undefined : { kind, ...extra }
  return { type: 'user/message', seq: nextSeq(), data: { role: 'user', content: [{ type: 'text', text: '触发输入' }], source } }
}

function assistantMessage(turn, blocks) {
  return { type: 'assistant/message', seq: nextSeq(), data: { turn, message: { role: 'assistant', content: blocks } } }
}

function textAssistant(turn, text) {
  return assistantMessage(turn, [{ type: 'text', text }])
}

function toolCall(turn, name, args, callId) {
  return { type: 'tool/call', seq: nextSeq(), data: { turn, name, callId, arguments: args } }
}

function toolResult(turn, callId, isError = false) {
  return { type: 'tool/result', seq: nextSeq(), data: { turn, callId, isError } }
}

function turnEnd(turn, kind = 'completed') {
  return { type: 'turn/end', seq: nextSeq(), data: { turn, reason: { kind } } }
}

function collectAllPages(turns, options) {
  let offset = options.offset ?? 0
  let text = ''
  let lastDetails
  for (let guard = 0; guard < 1000; guard += 1) {
    const page = formatChildTurnResult(turns, { ...options, offset })
    text += page.text
    lastDetails = page.details
    if (page.details.nextOffset === null) {
      assert.equal(page.details.complete, true)
      return { text, details: lastDetails, pages: guard + 1 }
    }
    assert.equal(page.details.nextOffset > offset, true, 'nextOffset must advance')
    offset = page.details.nextOffset
  }
  assert.fail('pagination did not terminate')
}

test('经典吞报告痛点：第 4 轮 4000 字交付被第 5 轮「收到」覆盖后，索引点破并无损分页捞回', () => {
  seqCounter = 0
  const report = `【交付报告】\n${'第 4 轮子代理完整调研结论与修改明细。'.repeat(220)}`.slice(0, 4000)
  assert.equal(report.length, 4000)
  const events = [
    turnStart(4),
    userMessage(4, 'agent-message', { senderSessionId: 'parent-1' }),
    assistantMessage(4, [{ type: 'tool-call', name: 'read', arguments: '{}' }]),
    textAssistant(4, report),
    turnEnd(4),
    turnStart(5),
    userMessage(5, 'agent-message', { senderSessionId: 'parent-1' }),
    textAssistant(5, '收到'),
    turnEnd(5),
  ]
  const reversed = [...events].reverse()
  const turns = indexChildTurns(reversed, { parentId: 'parent-1' })
  assert.equal(turns.length, 2)
  assert.equal(turns[0].turn, 4)
  assert.equal(turns[0].closingText, report)
  assert.equal(turns[0].triggerKind, 'parent-message')
  assert.equal(turns[0].stopReason.kind, 'completed')
  assert.equal(turns[0].chars, 4000)
  assert.equal(turns[0].preview.startsWith('【交付报告】 第 4 轮'), true)
  assert.equal(/[\n\r\t]/.test(turns[0].preview) || /  /.test(turns[0].preview), false)
  assert.equal(turns[0].preview.length, 100)
  assert.equal(turns[1].closingText, '收到')
  assert.equal(turns[1].chars, 2)

  const swallowed = detectSwallowedReport(turns)
  assert.deepEqual(swallowed, { likelyTurn: 4, latestTurn: 5, likelyChars: 4000, latestChars: 2 })

  const index = formatChildTurnIndex(turns, { childId: 'child-1' })
  const firstLine = index.text.split('\n')[0]
  assert.match(firstLine, /第 4 轮/)
  assert.match(firstLine, /4000/)
  assert.match(firstLine, /delegate_status\(action: "result", childId: "child-1", turn: 4\)/)
  assert.equal(index.details.totalTurns, 2)
  assert.equal(index.details.turns.length, 2)
  assert.equal(index.details.turns[0].turn, 4)
  assert.deepEqual(index.details.swallowedReport, swallowed)

  const full = formatChildTurnResult(turns, { childId: 'child-1', turn: 4 })
  assert.equal(full.text.includes(report), true)
  assert.equal(full.details.nextOffset, null)
  assert.equal(full.details.closingText, report)

  const paged = collectAllPages(turns, { childId: 'child-1', turn: 4, pageSize: 900 })
  assert.ok(paged.pages > 1, '4000+ char document must span multiple small pages')
  assert.equal(paged.text.includes(report), true, 'concatenated pages keep the 4000-char report verbatim')
  assert.equal(paged.text, full.text, 'paged concatenation equals single-page full document')
})

test('omitClosingText 场景：第 3 轮仅用 send_message 发 3000 字正文也能完整入索引与捞回，且可识别后续吞报告', () => {
  seqCounter = 1000
  const body = `发送正文开始-${'子代理通过 send_message 交付的完整成果段落。'.repeat(160)}`.slice(0, 3000)
  assert.equal(body.length, 3000)
  const events = [
    turnStart(3),
    userMessage(3, 'orchestrator-supervision'),
    assistantMessage(3, [{ type: 'tool-call', name: 'send_message', id: 'call-send-3' }]),
    toolCall(3, 'send_message', JSON.stringify({ agent: 'parent-1', message: body }), 'call-send-3'),
    toolResult(3, 'call-send-3', false),
    assistantMessage(3, [{ type: 'tool-call', name: 'send_message' }]),
    turnEnd(3),
    turnStart(4),
    userMessage(4, 'agent-message'),
    textAssistant(4, '已收到提醒'),
    turnEnd(4),
  ]
  const turns = indexChildTurns(events)
  const t3 = turns.find((t) => t.turn === 3)
  assert.equal(t3.closingText, '')
  assert.equal(t3.hasSendMessage, true)
  assert.equal(t3.sentMessages.length, 1)
  assert.equal(t3.sentMessages[0].text, body)
  assert.equal(t3.sentMessages[0].to, 'parent-1')
  assert.equal(t3.sentMessages[0].callId, 'call-send-3')
  assert.equal(t3.sentMessages[0].isError, undefined)
  assert.equal(t3.chars, 3000)
  assert.equal(t3.preview.length <= 100, true)
  assert.match(t3.preview, /发送正文开始/)

  const swallowed = detectSwallowedReport(turns)
  assert.deepEqual(swallowed, { likelyTurn: 3, latestTurn: 4, likelyChars: 3000, latestChars: 5 })
  const index = formatChildTurnIndex(turns, { childId: 'child-omit' })
  assert.match(index.text.split('\n')[0], /turn: 3\)/)

  const result = formatChildTurnResult(turns, { childId: 'child-omit', turn: 3 })
  assert.equal(result.text.includes(body), true)
  assert.match(result.text, /send_message 正文/)
  assert.match(result.text, /无 assistant\/message 文本正文/)
})

test('assistant/message 中后续纯 tool-call 或空白文本不覆盖 closingText，多条 text 块无损拼接', () => {
  seqCounter = 2000
  const events = [
    turnStart(1),
    textAssistant(1, '第一段结论。'),
    assistantMessage(1, [{ type: 'tool-call', name: 'read' }]),
    assistantMessage(1, [{ type: 'text', text: '   \n  ' }]),
    assistantMessage(1, [{ type: 'text', text: '第二段' }, { type: 'tool-call', name: 'grep' }, { type: 'text', text: '补充' }]),
    assistantMessage(1, [{ type: 'tool-call', name: 'todo_write' }]),
    turnEnd(1),
    turnStart(2),
    toolCall(2, 'send_message', { agent: 'peer-a', message: '坏消息' }, 'c-err'),
    toolResult(2, 'c-err', true),
    toolCall(2, 'read', { path: 'a.js' }, 'c-read'),
    toolResult(2, 'c-read', true),
  ]
  const turns = indexChildTurns(events)
  assert.equal(turns[0].closingText, '第二段补充')
  assert.equal(turns[0].stopReason.kind, 'completed')
  assert.equal(turns[1].stopReason, null, 'unclosed turn has null stopReason')
  assert.equal(turns[1].sentMessages.length, 1, 'non-send_message tools are ignored')
  assert.equal(turns[1].sentMessages[0].isError, true)
})

test('triggerKind 按 data 直接挂载的 message.source 归类首位非 runtime 消息，并支持 turn 回退最近 turn/start', () => {
  seqCounter = 3000
  const events = [
    { type: 'turn/start', seq: nextSeq(), data: {} },
    userMessage(undefined, 'time-context'),
    userMessage(undefined, 'runtime-context'),
    userMessage(undefined, 'agent-message', { senderSessionId: 'parent-9' }),
    userMessage(undefined, 'orchestrator-supervision'),
    { type: 'turn/start', seq: nextSeq(), data: {} },
    userMessage(undefined, 'subagent-settled'),
    { type: 'turn/start', seq: nextSeq(), data: {} },
    userMessage(undefined, 'user'),
    { type: 'turn/start', seq: nextSeq(), data: {} },
    userMessage(undefined, undefined),
    { type: 'turn/start', seq: nextSeq(), data: {} },
    userMessage(undefined, 'custom-system-kind'),
    { type: 'turn/start', seq: nextSeq(), data: {} },
    userMessage(undefined, 'agent-message', { senderSessionId: 'peer-b' }),
  ]
  const turns = indexChildTurns(events, { parentId: 'parent-9' })
  assert.deepEqual(turns.map((t) => t.turn), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(turns.map((t) => t.triggerKind), ['parent-message', 'settlement', 'user', 'user', 'other', 'other'])

  const explicitTurn = [{
    type: 'user/message', seq: 10, data: { role: 'user', source: { kind: 'orchestrator-supervision' } },
  }]
  assert.equal(indexChildTurns(explicitTurn)[0].triggerKind, 'supervision')
})

test('detectSwallowedReport 在非 parent-message 触发或前轮无实质交付时不误报', () => {
  seqCounter = 4000
  const supervisionFollowUp = indexChildTurns([
    turnStart(1), textAssistant(1, '长'.repeat(500)), turnEnd(1),
    turnStart(2), userMessage(2, 'orchestrator-supervision'), textAssistant(2, '巡检：正常'), turnEnd(2),
  ])
  assert.equal(detectSwallowedReport(supervisionFollowUp), null)

  const tinyPrevious = indexChildTurns([
    turnStart(1), textAssistant(1, '短'), turnEnd(1),
    turnStart(2), userMessage(2, 'agent-message'), textAssistant(2, '收到'), turnEnd(2),
  ])
  assert.equal(detectSwallowedReport(tinyPrevious), null)
  assert.equal(detectSwallowedReport([]), null)
})

test('normalizeTurnEnd 导出且与 lastTurnEnd 行为一致', () => {
  const e = { type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { code: 'TIMEOUT', status: 504, message: 'boom' } } } }
  const normalized = normalizeTurnEnd(e)
  assert.deepEqual(normalized, { kind: 'error', code: 'TIMEOUT', status: 504, cancelCause: null, message: 'boom' })
  assert.deepEqual(lastTurnEnd([e]), normalized)
})

test('readSessionEvents：在线 sessions.get(id).log 优先直返，不走冷读', async () => {
  const log = [{ type: 'turn/start', seq: 1 }]
  const events = await readSessionEvents({
    sessionId: 'child-online',
    sessions: { get: (id) => { assert.equal(id, 'child-online'); return { log } } },
    sessionQuery: { observeSession: () => assert.fail('online log must bypass sessionQuery') },
  })
  assert.equal(events, log)

  const emptyOnline = await readSessionEvents({
    sessionId: 'child-empty',
    sessions: { get: () => ({ log: [] }) },
    sessionQuery: { readSession: () => assert.fail('empty live array is still a readable log') },
  })
  assert.deepEqual(emptyOnline, [])
})

test('readSessionEvents：冷读优先 observeSession 并在 finally 释放 Symbol.dispose', async () => {
  const signal = new AbortController().signal
  const events = [{ type: 'turn/end', seq: 2 }]
  let disposed = 0
  let observedArgs
  const result = await readSessionEvents({
    sessionId: 'child-cold',
    sessions: { get: () => undefined },
    signal,
    sessionQuery: {
      async observeSession(id, options) {
        observedArgs = [id, options]
        return { events, [Symbol.dispose]() { disposed += 1 } }
      },
      readSession() { assert.fail('observeSession takes precedence over readSession') },
    },
  })
  assert.equal(result, events)
  assert.deepEqual(observedArgs, ['child-cold', { signal }])
  assert.equal(disposed, 1)
})

test('readSessionEvents：无 observeSession 回退 readSession 并释放句柄；不可用与异常返回 null 且释放已得句柄', async () => {
  let disposed = 0
  const viaRead = await readSessionEvents({
    sessionId: 'child-ro',
    sessionQuery: {
      async readSession(id) {
        assert.equal(id, 'child-ro')
        return { events: [{ seq: 1 }], [Symbol.dispose]() { disposed += 1 } }
      },
    },
  })
  assert.deepEqual(viaRead, [{ seq: 1 }])
  assert.equal(disposed, 1)

  assert.equal(await readSessionEvents({ sessionId: 'x' }), null)
  assert.equal(await readSessionEvents({ sessionId: 'x', sessionQuery: {} }), null)
  assert.equal(await readSessionEvents({ sessionId: '' }), null)

  let throwDisposed = 0
  let readFallbackCalled = 0
  const failed = await readSessionEvents({
    sessionId: 'child-err',
    sessionQuery: {
      observeSession() {
        return {
          get events() { throw new Error('corrupt log') },
          [Symbol.dispose]() { throwDisposed += 1 },
        }
      },
      readSession() { readFallbackCalled += 1; return { events: [] } },
    },
  })
  assert.equal(failed, null)
  assert.equal(throwDisposed, 1)
  assert.equal(readFallbackCalled, 0, 'when observeSession exists and fails, readSession is not used')

  assert.equal(await readSessionEvents({
    sessionId: 'child-null', sessionQuery: { observeSession: async () => null },
  }), null)
})

test('readSessionEvents 与既有 inspectHostChildState 只读对账零回归共存', async () => {
  let disposed = 0
  const host = await inspectHostChildState({
    childId: 'child',
    sessionQuery: {
      observeSession: () => ({
        header: { parentSession: 'parent' },
        events: [{ type: 'turn/end', data: { reason: { kind: 'completed' } } }],
        [Symbol.dispose]() { disposed += 1 },
      }),
    },
  })
  assert.equal(host.presence, 'persisted-inactive')
  assert.equal(host.lastTurnEndKind, 'completed')
  assert.equal(disposed, 1)
})

test('formatChildTurnResult 分页边界：offset / pageSize(16..16000) / nextOffset 与非法 turn 清晰报错', () => {
  seqCounter = 5000
  const report = `R-${'0123456789abcdef'.repeat(200)}`
  const turns = indexChildTurns([
    turnStart(1), textAssistant(1, report), turnEnd(1),
    turnStart(2), userMessage(2, 'user'), textAssistant(2, '短结论'), turnEnd(2),
    turnStart(3), toolCall(3, 'read', { path: 'x' }, 'r-1'), turnEnd(3),
  ])

  const minPage = formatChildTurnResult(turns, { childId: 'c', turn: 1, pageSize: 16 })
  assert.equal(minPage.text.length, 16)
  assert.equal(minPage.details.offset, 0)
  assert.equal(minPage.details.nextOffset, 16)
  assert.equal(minPage.details.pageSize, 16)

  const maxPage = formatChildTurnResult(turns, { childId: 'c', turn: 1, pageSize: 16000 })
  assert.equal(maxPage.details.nextOffset, null)

  const full = formatChildTurnResult(turns, { childId: 'c', turn: 1 }).text
  const tinyPaged = collectAllPages(turns, { childId: 'c', turn: 1, pageSize: 16 })
  assert.equal(tinyPaged.text, full, 'every 16-char page concatenates back to exact document')
  assert.equal(tinyPaged.details.totalChars, full.length)

  const atEnd = formatChildTurnResult(turns, { childId: 'c', turn: 1, offset: full.length })
  assert.equal(atEnd.text, '')
  assert.equal(atEnd.details.nextOffset, null)
  assert.equal(atEnd.details.complete, true)

  for (const badSize of [15, 16001, 0, -5, 20.5, NaN, '120']) {
    assert.throws(
      () => formatChildTurnResult(turns, { childId: 'c', turn: 1, pageSize: badSize }),
      /16\.\.16000/,
      `pageSize ${String(badSize)} must be rejected`,
    )
  }
  for (const badOffset of [-1, 1.5, NaN, '0']) {
    assert.throws(() => formatChildTurnResult(turns, { childId: 'c', turn: 1, offset: badOffset }), /offset/)
  }
  assert.throws(
    () => formatChildTurnResult(turns, { childId: 'c', turn: 1, offset: full.length + 1 }),
    (error) => error.code === 'OFFSET_OUT_OF_RANGE' && /totalChars/.test(error.message),
  )

  assert.throws(
    () => formatChildTurnResult(turns, { childId: 'c', turn: 99 }),
    /未找到.*第 99 轮.*可用轮次.*1、2、3.*1\.\.3/s,
  )
  assert.throws(() => formatChildTurnResult(turns, { childId: 'c' }), /可用轮次/)
  assert.throws(() => formatChildTurnResult([], { childId: 'c', turn: 1 }), /无可用轮次/)

  const emptyTurnResult = formatChildTurnResult(turns, { childId: 'c', turn: 3 })
  assert.match(emptyTurnResult.text, /本轮无 assistant\/message 文本正文/)
  assert.match(emptyTurnResult.text, /本轮无非空 send_message 正文/)
})

test('formatChildTurnIndex limit 截取最近轮次；无吞报告时首行不输出误报提醒', () => {
  seqCounter = 6000
  const events = []
  for (let turn = 1; turn <= 25; turn += 1) {
    events.push(turnStart(turn), textAssistant(turn, `第 ${turn} 轮结论`), turnEnd(turn))
  }
  const turns = indexChildTurns(events)
  const index = formatChildTurnIndex(turns, { childId: 'c-limit', limit: 20 })
  assert.equal(index.details.totalTurns, 25)
  assert.equal(index.details.turns.length, 20)
  assert.equal(index.details.turns[0].turn, 6)
  assert.equal(index.details.swallowedReport, null)
  assert.equal(index.text.startsWith('提醒：'), false)
  assert.match(index.text, /第 25 轮/)
  assert.equal(formatChildTurnIndex([], { childId: 'empty' }).details.totalTurns, 0)
})

test('fallbackTurnFromLastMessage 支持字符串、消息对象与 content 块数组，可直接供格式化函数兜底', () => {
  const fromString = fallbackTurnFromLastMessage('内存中的最后交付正文')
  assert.equal(fromString.length, 1)
  assert.equal(fromString[0].closingText, '内存中的最后交付正文')

  const fromBlocks = fallbackTurnFromLastMessage([
    { type: 'text', text: '块一' }, { type: 'tool-call', name: 'read' }, { type: 'text', text: '块二' },
  ])
  assert.equal(fromBlocks[0].closingText, '块一块二')

  const fromMessage = fallbackTurnFromLastMessage({ role: 'assistant', content: [{ type: 'text', text: '消息对象正文' }] })
  const result = formatChildTurnResult(fromMessage, { childId: 'fallback-c', turn: 1 })
  assert.equal(result.text.includes('消息对象正文'), true)
  assert.equal(formatChildTurnIndex(fromMessage, { childId: 'fallback-c' }).details.totalTurns, 1)

  assert.deepEqual(fallbackTurnFromLastMessage([{ type: 'tool-call', name: 'read' }]), [])
  assert.deepEqual(fallbackTurnFromLastMessage(null), [])
  assert.deepEqual(fallbackTurnFromLastMessage(''), [])
})
