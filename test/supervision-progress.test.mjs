import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LAST_TEXT_MAX,
  TEXT_LIMITS,
  TOOL_TRACE_LIMIT,
  DELIVERY_GRACE_MS,
  DELIVERY_LONG_TEXT_CHARS,
} from '../lib/supervision-log.js'
import { composeNotice, summarize, classifyProgress } from '../lib/supervise.js'
import {
  deliveryGraceWindow,
  formatToolTraceItem,
} from '../lib/supervision-progress.js'

const E = (seq, type, data = {}, time = seq * 1_000) => ({ seq, type, data, time })
const call = (seq, name, args, time) => E(seq, 'tool/call', { name, callId: `call-${seq}`, arguments: args }, time)
const result = (seq, callId, time) => E(seq, 'tool/result', { callId }, time)

test('LAST_TEXT_MAX is 150 and composeNotice tags the 150-char excerpt', () => {
  assert.equal(LAST_TEXT_MAX, 150)
  assert.equal(TEXT_LIMITS[0], 150)
  const longText = '交付正文'.repeat(80)
  const summary = summarize([E(1, 'assistant/message', { message: longText })])
  assert.equal(summary.lastText.length, 150)
  const text = composeNotice([{ childId: 'c1', kind: 'running', lastText: summary.lastText, semantic: { label: '正常推进' } }], { now: 10_000 })
  assert.match(text, /最后输出：/)
  assert.match(text, /\[仅最新文本前150字摘录，不代表最终成败\]/)
  assert.equal(text.includes('仅最新文本前300字摘录'), false)
})

test('TEXT_LIMITS shrink below 150 for tight maxChars budgets', () => {
  const rows = [1, 2, 3].map((n) => ({
    childId: `c${n}`, kind: 'running', lastText: '长'.repeat(400), toolCalls: 12,
    semantic: { label: '正常推进' }, recentTools: Array.from({ length: 7 }, (_, i) => `read src/module-${i}.js`),
  }))
  const text = composeNotice(rows, { maxChars: 900 })
  assert.equal(text.length <= 900, true, `compact notice stays within budget: ${text.length}`)
  assert.equal(text.includes('长'.repeat(150)), false)
})

test('TOOL_TRACE_LIMIT defaults to 7 and formatToolTraceItem distills targets cleanly', () => {
  assert.equal(TOOL_TRACE_LIMIT, 7)
  assert.equal(formatToolTraceItem('read', { file_path: 'lib/supervise.js', offset: 10 }), 'read lib/supervise.js')
  assert.equal(formatToolTraceItem('write', { path: 'src/a.js' }), 'write src/a.js')
  assert.equal(formatToolTraceItem('grep', { pattern: 'stalledAfterMs', path: 'lib' }), 'grep stalledAfterMs')
  assert.equal(formatToolTraceItem('glob', { pattern: 'test/**/*.mjs' }), 'glob test/**/*.mjs')
  assert.equal(formatToolTraceItem('bash', { command: 'npm run test && npm run lint\necho done' }), 'bash npm run test')
  assert.equal(formatToolTraceItem('bash', { command: 'git status --short | head -20' }), 'bash git status --short')
  assert.equal(formatToolTraceItem('run_code', { description: '读取巡检配置', code: 'const a = 1\nconst b = 2' }), 'run_code 读取巡检配置')
  assert.equal(formatToolTraceItem('run_code', { code: '\n  const files = await glob()\n' }), 'run_code const files = await glob()')
  assert.equal(formatToolTraceItem('send_message', { agent: 'worker-1', message: 'hi' }), 'send_message worker-1')
  assert.equal(formatToolTraceItem('read'), 'read')
  assert.equal(formatToolTraceItem(''), '')
  const longItem = formatToolTraceItem('read', { path: `src/${'very-long-directory/'.repeat(10)}file.js` })
  assert.equal(longItem.length <= 48, true)
})

test('summarize recentTools keeps only the last 7 calls and composeNotice renders compact trace', () => {
  const specs = [
    ['read', { path: 'f0.js' }],
    ['grep', { pattern: 'p1' }],
    ['glob', { pattern: '*.2' }],
    ['bash', { command: 'echo step-3 && ls' }],
    ['write', { path: 'dir/f4.js' }],
    ['edit', { path: 'dir/f5.js' }],
    ['read', { path: 'dir/f6.js' }],
    ['grep', { pattern: 'p7' }],
    ['run_code', { description: 'code-8' }],
    ['bash', { command: 'echo step-9 && ls' }],
  ]
  const events = specs.flatMap(([name, args], index) => {
    const seq = index * 2 + 1
    return [call(seq, name, args), result(seq + 1, `call-${seq}`)]
  })
  const summary = summarize(events, { now: 100_000 })
  assert.equal(summary.toolCalls, 10)
  assert.deepEqual(summary.recentTools, [
    'bash echo step-3',
    'write dir/f4.js',
    'edit dir/f5.js',
    'read dir/f6.js',
    'grep p7',
    'run_code code-8',
    'bash echo step-9',
  ])
  assert.equal(summary.recentTools.length, 7, 'trace takes at most TOOL_TRACE_LIMIT trailing entries')
  const traceEvents = specs.slice(-7).flatMap(([name, args], index) => [call(index * 2 + 1, name, args)])
  const seven = summarize(traceEvents, { now: 100_000 })
  assert.equal(seven.recentTools.length, 7)
  const text = composeNotice([{ childId: 'c1', kind: 'running', recentTools: seven.recentTools }], {})
  assert.match(text, /最近工具轨迹：/)
  const line = text.split('\n').find((row) => row.includes('最近工具轨迹：'))
  assert.equal(line.split(' → ').length, 7)
  assert.match(line, /bash echo step-9/)
  const noTrace = composeNotice([{ childId: 'c1', kind: 'running' }], {})
  assert.equal(noTrace.includes('最近工具轨迹'), false)
})

test('deliveryGraceWindow detects streaming delta and chunk events within graceMs', () => {
  assert.equal(DELIVERY_GRACE_MS, 75_000)
  assert.ok(DELIVERY_GRACE_MS >= 60_000 && DELIVERY_GRACE_MS <= 90_000)
  const now = 1_000_000
  const cases = [
    { type: 'assistant/delta', data: { delta: '正在撰写交付报告' } },
    { type: 'assistant/chunk', data: { chunk: '流式分片' } },
    { type: 'assistant/chunk', data: { chunk: { type: 'text', text: '对象分片文本' } } },
    { type: 'assistant/chunk', data: { text: '直接文本分片' } },
  ]
  for (const [index, item] of cases.entries()) {
    const window = deliveryGraceWindow([E(index + 1, item.type, item.data, now - 10_000)], { now, graceMs: DELIVERY_GRACE_MS })
    assert.equal(window.active, true, item.type + ' #' + index + ' should activate grace')
    assert.equal(window.until, now - 10_000 + DELIVERY_GRACE_MS)
    assert.equal(window.deltaUntil, window.until)
  }
  const expired = deliveryGraceWindow([E(1, 'assistant/delta', { delta: 'x' }, now - DELIVERY_GRACE_MS - 1)], { now })
  assert.equal(expired.active, false)
  const blank = deliveryGraceWindow([E(1, 'assistant/delta', { delta: '   ' }, now - 100)], { now })
  assert.equal(blank.lastDeltaAt, undefined)
  assert.equal(blank.active, false)
})

test('deliveryGraceWindow protects long reports only when no tool is in flight and honors graceMs override', () => {
  assert.equal(DELIVERY_LONG_TEXT_CHARS, 120)
  const now = 1_000_000
  const longReport = E(2, 'assistant/message', { message: '完整调研结论正文。'.repeat(40) }, now - 20_000)
  const base = deliveryGraceWindow([longReport], { now })
  assert.equal(base.active, true)
  assert.equal(base.textUntil, now - 20_000 + DELIVERY_GRACE_MS)
  assert.equal(base.inFlightTools, 0)

  const pendingCall = E(1, 'tool/call', { name: 'bash', callId: 'run-1', arguments: { command: 'npm test' } }, now - 25_000)
  const busyTool = deliveryGraceWindow([pendingCall, longReport], { now })
  assert.equal(busyTool.inFlightTools, 1)
  assert.equal(busyTool.textUntil, undefined)
  assert.equal(busyTool.active, false, 'long text with a running tool is not treated as report tail')

  const settledTool = E(3, 'tool/result', { callId: 'run-1' }, now - 15_000)
  const afterTool = deliveryGraceWindow([pendingCall, settledTool, longReport], { now })
  assert.equal(afterTool.inFlightTools, 0)
  assert.equal(afterTool.active, true)

  const shortText = deliveryGraceWindow([E(1, 'assistant/message', { message: '收到，继续检查中' }, now - 1_000)], { now })
  assert.equal(shortText.active, false)
  assert.equal(deliveryGraceWindow([longReport], { now, graceMs: 0 }).active, false)
  assert.equal(deliveryGraceWindow([longReport], { now, graceMs: 10_000 }).active, false, 'custom 10s window already elapsed at +20s')
  assert.equal(deliveryGraceWindow([longReport], { now, graceMs: 30_000 }).active, true)
})

test('classifyProgress counts non-empty streaming deltas as progress and ignores repeated stream text', () => {
  const start = 1_000_000
  const events = [E(1, 'turn/start', {}, start)]
  for (let i = 1; i <= 10; i += 1) {
    events.push(E(i + 1, 'assistant/delta', { delta: `正在撰写报告第 ${i} 节，补充实现细节。` }, start + i * 60_000))
  }
  const semantic = classifyProgress(events, { now: start + 10 * 60_000 + 30_000, startedAt: start, stalledAfterMs: 180_000 })
  assert.notEqual(semantic.status, 'stalled')
  assert.equal(semantic.status, 'advancing')

  const chunkLog = [
    E(1, 'assistant/chunk', { chunk: { type: 'text', text: '第一段' } }, start),
    E(2, 'assistant/chunk', { chunk: { type: 'text', text: '第二段' } }, start + 50_000),
    E(3, 'assistant/chunk', { chunk: { type: 'text', text: '第二段' } }, start + 110_000),
  ]
  const repeated = classifyProgress(chunkLog, { now: start + 115_000, startedAt: start - 10_000, stalledAfterMs: 60_000 })
  assert.equal(repeated.status, 'stalled', 'repeated stream snapshots without new text still go stalled after threshold')
})
