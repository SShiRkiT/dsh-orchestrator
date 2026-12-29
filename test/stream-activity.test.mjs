import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  DEFAULT_REASONING_EXCERPT_TOKENS,
  DEFAULT_REASONING_TAIL_CHARS,
  DEFAULT_TEXT_EXCERPT_CHARS,
  DEFAULT_TEXT_TAIL_CHARS,
  DEFAULT_TOOL_ARGS_HEAD_CHARS,
  DEFAULT_TOOL_TARGET_CHARS,
  createStreamActivityTracker,
  estimateTokensWorstCase,
  extractToolTargetHint,
  formatStreamSummary,
  tailTokenExcerpt,
} from '../lib/stream-activity.js'
import {
  classifyProgress,
  composeNotice,
  deliveryGraceWindow,
  summarize,
} from '../lib/supervision-progress.js'
import { createDelegateStatusTool } from '../lib/delegate-status.js'
import { createSupervisor } from '../lib/supervise.js'
import { createDispatchTimeline } from '../lib/timeline.js'

const E = (seq, type, data = {}, time = seq * 1_000) => ({ seq, type, data, time })
const frameStart = (attemptId, { turn = 1, step = 1 } = {}) => ({ type: 'start', attemptId, revision: 1, turn, step })
const frameChunk = (attemptId, index, chunk, time) => ({ type: 'chunk', attemptId, revision: 1, index, time, chunk })
const frameEnd = (attemptId, index, outcome) => ({ type: 'end', attemptId, revision: 1, index, ...(outcome && { outcome }) })

const STUBS = {
  '@deepseek-ai/schemastery': `
    const chain = () => Object.fromEntries(['default', 'volatile', 'description', 'min', 'max', 'step']
      .map((key) => [key, chain]))
    export default { object: chain, boolean: chain, string: chain, number: chain, array: chain }
  `,
  '@deepseek-ai/dsh-tools': 'export const defineTool = (spec) => spec',
  '@deepseek-ai/dsh-llm': `
    let next = 0
    export const createUserMessage = (input) => ({ id: String(++next), role: 'user', ...input })
  `,
}
const stubHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(STUBS, specifier)) {
      return { url: 'data:text/javascript,' + encodeURIComponent(STUBS[specifier]), shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
const { apply, DEFAULT_ALLOWED_TOOLS } = await import('../lib/index.js')
test.after(() => stubHook.deregister())

test('tracker records start, reasoning, tool-call, text, finish and end frames', () => {
  let clock = 1_000
  const tracker = createStreamActivityTracker({ now: () => clock })
  tracker.observeFrame('c1', frameStart('attempt-1', { turn: 2, step: 3 }))
  let snap = tracker.get('c1')
  assert.equal(snap.active, true)
  assert.equal(snap.attemptId, 'attempt-1')
  assert.equal(snap.turn, 2)
  assert.equal(snap.step, 3)
  assert.equal(snap.startedAt, 1_000)
  assert.equal(snap.lastEventAt, 1_000)
  assert.equal(snap.lastChunkAt, undefined)
  assert.equal(snap.lastTextChunkAt, undefined)
  assert.equal(snap.phase, 'connecting')
  assert.equal(snap.chunkCount, 0)
  assert.equal(snap.toolName, '')
  assert.equal(snap.reasoningTail, '')
  assert.equal(snap.textTail, '')
  assert.equal(snap.toolArgsHead, '')

  tracker.observeFrame('c1', frameChunk('attempt-1', 0, { type: 'block-start', index: 0, blockType: 'reasoning' }, 1_500))
  tracker.observeFrame('c1', frameChunk('attempt-1', 1, { type: 'reasoning-delta', index: 0, text: '思'.repeat(300) }, 1_600))
  snap = tracker.get('c1')
  assert.equal(snap.phase, 'reasoning')
  assert.equal(snap.reasoningChunks, 1)
  assert.equal(snap.reasoningChars, 300)
  assert.equal(snap.reasoningTail.length, 300)
  assert.equal(snap.reasoningTail, '思'.repeat(300))
  assert.equal(snap.lastChunkAt, 1_600)

  tracker.observeFrame('c1', frameChunk('attempt-1', 2, { type: 'block-start', index: 1, blockType: 'tool-call' }, 1_700))
  tracker.observeFrame('c1', frameChunk('attempt-1', 3, {
    type: 'tool-call-delta', index: 1, id: 'call-1', name: 'read',
    argumentsDelta: '{"path":"lib/supervise.js","offset":10}',
  }, 1_800))
  snap = tracker.get('c1')
  assert.equal(snap.phase, 'tool-call')
  assert.equal(snap.toolCallChunks, 1)
  assert.equal(snap.toolName, 'read')
  assert.equal(snap.toolArgsHead, '{"path":"lib/supervise.js","offset":10}')
  assert.equal(extractToolTargetHint(snap.toolArgsHead), 'lib/supervise.js')

  tracker.observeFrame('c1', frameChunk('attempt-1', 4, { type: 'block-start', index: 2, blockType: 'text' }, 1_900))
  tracker.observeFrame('c1', frameChunk('attempt-1', 5, { type: 'text-delta', index: 2, text: '正在整理结论' }, 2_000))
  snap = tracker.get('c1')
  assert.equal(snap.phase, 'text')
  assert.equal(snap.textChunks, 1)
  assert.equal(snap.textChars, 6)
  assert.equal(snap.lastTextChunkAt, 2_000)
  assert.equal(snap.textTail, '正在整理结论')
  assert.equal(snap.chunkCount, 6)

  tracker.observeFrame('c1', frameChunk('attempt-1', 6, { type: 'finish' }, 2_100))
  assert.equal(tracker.get('c1').phase, 'finishing')
  tracker.observeFrame('c1', frameEnd('other-attempt', 7, { kind: 'completed' }))
  assert.equal(tracker.get('c1').active, true, 'mismatched attempt end is ignored')

  clock = 2_200
  tracker.observeFrame('c1', frameEnd('attempt-1', 8, { kind: 'completed' }))
  snap = tracker.get('c1')
  assert.equal(snap.active, false)
  assert.equal(snap.endedAt, 2_200)
  assert.equal(snap.lastEventAt, 2_200)
  assert.equal(snap.outcome, 'completed')
  assert.equal(tracker.get('missing'), undefined)

  tracker.forget('c1')
  assert.equal(tracker.get('c1'), undefined)
  tracker.observeFrame('c2', frameStart('attempt-2'))
  tracker.clear()
  assert.equal(tracker.get('c2'), undefined)
})

test('tracker keeps independent buffer limits and legacy maxTailChars fallback', () => {
  const tracker = createStreamActivityTracker({
    maxReasoningTailChars: 10,
    maxTextTailChars: 20,
    maxToolArgsHeadChars: 30,
    now: () => 100,
  })
  tracker.observeFrame('c1', frameStart('a1'))
  tracker.observeFrame('c1', frameChunk('a1', 0, { type: 'reasoning-delta', index: 0, text: 'r'.repeat(50) }, 101))
  tracker.observeFrame('c1', frameChunk('a1', 1, { type: 'text-delta', index: 1, text: 't'.repeat(50) }, 102))
  tracker.observeFrame('c1', frameChunk('a1', 2, { type: 'tool-call-delta', index: 2, id: 'x', name: 'write', argumentsDelta: 'a'.repeat(50) }, 103))
  const snap = tracker.get('c1')
  assert.equal(snap.reasoningTail.length, 10)
  assert.equal(snap.textTail.length, 20)
  assert.equal(snap.toolArgsHead.length, 30)
  assert.equal(snap.reasoningChars, 50)
  assert.equal(snap.textChars, 50)
  assert.equal(snap.toolArgsChars, 50)

  const legacy = createStreamActivityTracker({ maxTailChars: 12, now: () => 200 })
  legacy.observeFrame('c1', frameStart('a2'))
  legacy.observeFrame('c1', frameChunk('a2', 0, { type: 'reasoning-delta', index: 0, text: 'r'.repeat(40) }, 201))
  legacy.observeFrame('c1', frameChunk('a2', 1, { type: 'text-delta', index: 1, text: 't'.repeat(40) }, 202))
  legacy.observeFrame('c1', frameChunk('a2', 2, { type: 'tool-call-delta', index: 2, id: 'x', argumentsDelta: 'a'.repeat(40) }, 203))
  const legacySnap = legacy.get('c1')
  assert.equal(legacySnap.reasoningTail.length, 12)
  assert.equal(legacySnap.textTail.length, 12)
  assert.equal(legacySnap.toolArgsHead.length, 12)
})

test('tracker falls back to a fresh state on chunk without start or after attempt change', () => {
  let clock = 5_000
  const tracker = createStreamActivityTracker({ now: () => clock })
  tracker.observeFrame('c1', frameChunk('attempt-x', 0, { type: 'reasoning-delta', index: 0, text: '无头流' }, 4_000))
  let snap = tracker.get('c1')
  assert.equal(snap.active, true)
  assert.equal(snap.attemptId, 'attempt-x')
  assert.equal(snap.startedAt, 4_000)
  assert.equal(snap.phase, 'reasoning')
  assert.equal(snap.chunkCount, 1)
  tracker.observeFrame('c1', frameChunk('attempt-y', 1, { type: 'text-delta', index: 0, text: '新尝试' }, 4_500))
  snap = tracker.get('c1')
  assert.equal(snap.attemptId, 'attempt-y')
  assert.equal(snap.chunkCount, 1, 'attempt change resets counters')
  assert.equal(snap.phase, 'text')
  assert.equal(snap.reasoningTail, '')
  tracker.observeFrame('c1', frameEnd('attempt-y', 2, { kind: 'error' }))
  assert.equal(tracker.get('c1').active, false)
  assert.equal(tracker.get('c1').outcome, 'error')
  tracker.observeFrame('c1', null)
  tracker.observeFrame('', frameStart('ignored'))
  assert.equal(tracker.get(''), undefined)
})

test('extractToolTargetHint distills partial JSON values with a 48-char cap', () => {
  assert.equal(extractToolTargetHint('{"path":"lib/supervise.js","offset":10}'), 'lib/supervise.js')
  assert.equal(extractToolTargetHint('{"file_path":"src/app.js"}'), 'src/app.js')
  assert.equal(extractToolTargetHint('{"filePath":"src/alt.js"}'), 'src/alt.js')
  assert.equal(extractToolTargetHint('{"target":"main.go"}'), 'main.go')
  assert.equal(extractToolTargetHint('{"command":"npm run test && npm run lint"}'), 'npm run test && npm run lint')
  assert.equal(extractToolTargetHint('{"description":"读取巡检配置","code":"x"}'), '读取巡检配置')
  assert.equal(extractToolTargetHint('{"file_path":"src/deep/file.js'), 'src/deep/file.js')
  assert.equal(extractToolTargetHint('{"description":"desc","path":"p.js"}'), 'p.js')
  assert.equal(extractToolTargetHint('{"path":"D:\\\\work\\\\a.js"}'), 'D:\\work\\a.js')
  assert.equal(extractToolTargetHint('{"offset":10}'), '')
  assert.equal(extractToolTargetHint(''), '')
  assert.equal(extractToolTargetHint(42), '')
  const longHint = extractToolTargetHint('{"path":"' + 'a'.repeat(120) + '"}')
  assert.equal(longHint.length, DEFAULT_TOOL_TARGET_CHARS)
})

test('formatStreamSummary renders reconnect states and every phase in both locales', () => {
  const now = 1_000_000
  assert.equal(formatStreamSummary(undefined), '')
  assert.equal(formatStreamSummary(null), '')
  const tracker = createStreamActivityTracker({ now: () => now })
  tracker.observeFrame('c1', frameStart('attempt-1'))
  assert.equal(formatStreamSummary(tracker.get('c1'), { now: now + 1_000, locale: 'zh' }), '等待首包（已等待 1s）')
  assert.equal(formatStreamSummary(tracker.get('c1'), { now: now + 1_000, locale: 'en' }), 'awaiting first chunk (waited 1s)')
  tracker.observeFrame('c1', frameChunk('attempt-1', 0, { type: 'reasoning-delta', index: 0, text: '深入分析重试链路' }, now - 2_000))
  const reasoning = tracker.get('c1')
  assert.equal(
    formatStreamSummary(reasoning, { now, locale: 'zh', lastRetriedAt: now - 5_000 }),
    '已重连，思考中（2s 前收到流，已收 1 块；思考摘录：「深入分析重试链路」）',
  )
  assert.equal(
    formatStreamSummary(reasoning, { now, locale: 'en', lastRetriedAt: now - 5_000 }),
    'reconnected; thinking (stream 2s ago, 1 chunks; thinking excerpt: "深入分析重试链路")',
  )
  assert.equal(
    formatStreamSummary(reasoning, { now, locale: 'zh', lastRetriedAt: now - 1_000 }),
    '思考中（2s 前收到流，已收 1 块；思考摘录：「深入分析重试链路」）',
    'chunks older than the last retry are not marked reconnected',
  )

  const waitingTracker = createStreamActivityTracker({ now: () => now })
  waitingTracker.observeFrame('c2', frameStart('attempt-2'))
  assert.equal(
    formatStreamSummary(waitingTracker.get('c2'), { now: now + 1_000, locale: 'zh', lastRetriedAt: now }),
    '已重连并等待首包，已等待 1s',
  )
  assert.equal(
    formatStreamSummary(waitingTracker.get('c2'), { now: now + 1_000, locale: 'en', lastRetriedAt: now }),
    'retry sent, awaiting first chunk; waited 1s',
  )

  tracker.observeFrame('c1', frameChunk('attempt-1', 1, { type: 'block-start', index: 1, blockType: 'tool-call' }, now - 1_000))
  tracker.observeFrame('c1', frameChunk('attempt-1', 2, {
    type: 'tool-call-delta', index: 1, id: 'call-1', name: 'edit',
    argumentsDelta: '{"file_path":"lib/supervision-progress.js"}',
  }, now - 1_000))
  const tool = tracker.get('c1')
  assert.equal(
    formatStreamSummary(tool, { now, locale: 'zh' }),
    '生成工具参数 edit（1s 前收到流，已收 3 块；目标 lib/supervision-progress.js；思考摘录：「深入分析重试链路」）',
  )
  assert.match(
    formatStreamSummary(tool, { now, locale: 'en' }),
    /^generating tool arguments edit \(stream 1s ago, 3 chunks; target lib\/supervision-progress\.js; thinking excerpt: "深入分析重试链路"\)$/,
  )

  tracker.observeFrame('c1', frameChunk('attempt-1', 3, { type: 'block-start', index: 2, blockType: 'text' }, now - 500))
  tracker.observeFrame('c1', frameChunk('attempt-1', 4, { type: 'text-delta', index: 2, text: '最终交付正文内容' }, now - 500))
  assert.equal(
    formatStreamSummary(tracker.get('c1'), { now, locale: 'zh' }),
    '流式输出中（0s 前收到流，已收 5 块；输出摘录：「最终交付正文内容」）',
  )
  tracker.observeFrame('c1', frameChunk('attempt-1', 5, { type: 'finish' }, now - 200))
  assert.equal(formatStreamSummary(tracker.get('c1'), { now, locale: 'zh' }), '收尾落盘中（0s 前收到流）')
  assert.equal(formatStreamSummary(tracker.get('c1'), { now, locale: 'en' }), 'finishing response (stream 0s ago)')
  tracker.observeFrame('c1', frameEnd('attempt-1', 6, { kind: 'completed' }))
  assert.equal(formatStreamSummary(tracker.get('c1'), { now: now + 2_000, locale: 'zh' }), '本步流已结束（2s 前）')
  assert.equal(formatStreamSummary(tracker.get('c1'), { now: now + 2_000, locale: 'en' }), 'stream ended (2s ago)')
})

test('long reasoning stream keeps bounded memory and independent excerpt budgets', () => {
  const base = 2_000_000
  let clock = base
  const tracker = createStreamActivityTracker({ now: () => clock })
  tracker.observeFrame('c1', frameStart('attempt-1'))
  const chunk = '思考'.repeat(50)
  for (let i = 0; i < 500; i += 1) {
    clock = base + (i + 1) * 10
    tracker.observeFrame('c1', frameChunk('attempt-1', i, { type: 'reasoning-delta', index: 0, text: chunk }, clock))
  }
  const snap = tracker.get('c1')
  assert.equal(snap.reasoningChars, 50_000)
  assert.equal(snap.reasoningTail.length, DEFAULT_REASONING_TAIL_CHARS)
  assert.equal(snap.reasoningChunks, 500)

  const now = clock + 2_000
  const summary = formatStreamSummary(snap, { now, locale: 'zh' })
  assert.match(summary, /思考中（2s 前收到流，已收 500 块 \/ 约 50k 字；思考摘录：「…/)
  const excerpt = summary.match(/思考摘录：「…([^」]*)」/)[1]
  assert.equal(excerpt.length, DEFAULT_REASONING_EXCERPT_TOKENS / 2)
  assert.equal(excerpt.length, 100)

  const hidden = formatStreamSummary(snap, { now, locale: 'zh', reasoningExcerptTokens: 0 })
  assert.equal(hidden.includes('思考摘录'), false)
  assert.match(hidden, /思考中（2s 前收到流，已收 500 块 \/ 约 50k 字）/)
  const short = formatStreamSummary(snap, { now, locale: 'zh', reasoningExcerptTokens: 24 })
  assert.equal(short.match(/思考摘录：「…([^」]*)」/)[1].length, 12)
  const legacyShort = formatStreamSummary(snap, { now, locale: 'zh', reasoningExcerptChars: 24 })
  assert.equal(legacyShort.match(/思考摘录：「…([^」]*)」/)[1].length, 12)

  tracker.observeFrame('c1', frameChunk('attempt-1', 500, { type: 'block-start', index: 1, blockType: 'text' }, clock + 10))
  tracker.observeFrame('c1', frameChunk('attempt-1', 501, { type: 'text-delta', index: 1, text: '正文'.repeat(60) }, clock + 20))
  const textSnap = tracker.get('c1')
  const textSummary = formatStreamSummary(textSnap, { now, locale: 'zh', reasoningExcerptChars: 0, textExcerptChars: 20 })
  assert.equal(textSummary.includes('思考摘录'), false)
  assert.match(textSummary, /流式输出中（/)
  const textExcerpt = textSummary.match(/输出摘录：「…?([^」]*)」/)[1]
  assert.equal(textExcerpt.length, 20)
  const defaultText = formatStreamSummary(textSnap, { now, locale: 'zh', reasoningExcerptChars: 0 })
  assert.equal(defaultText.match(/输出摘录：「…?([^」]*)」/)[1].length, DEFAULT_TEXT_EXCERPT_CHARS)
})

test('estimateTokensWorstCase and tailTokenExcerpt follow worst-case token rules', () => {
  assert.equal(estimateTokensWorstCase(''), 0)
  assert.equal(estimateTokensWorstCase('   '), 0)
  assert.equal(estimateTokensWorstCase('你好'), 4)
  assert.equal(estimateTokensWorstCase('hello'), 2)
  assert.equal(estimateTokensWorstCase('abc'), 1)
  assert.equal(estimateTokensWorstCase('hello world'), 4)
  assert.equal(estimateTokensWorstCase('a,b'), 3)
  assert.equal(estimateTokensWorstCase('你好 world!'), 7)
  assert.equal(estimateTokensWorstCase('😀'), 2)
  assert.equal(tailTokenExcerpt('hello world', 4), 'hello world')
  assert.equal(tailTokenExcerpt('hello world', 3), '…world')
  assert.equal(tailTokenExcerpt('hello world', 0), '')
  assert.equal(tailTokenExcerpt('   ', 10), '')
  const chinese = '甲乙丙丁戊己庚辛壬癸'
  assert.equal(tailTokenExcerpt(chinese, 6), '…辛壬癸')
  assert.equal(tailTokenExcerpt(chinese, 20), chinese)
  assert.equal(tailTokenExcerpt('前缀 prefix-target 中文单词', 10), '…target 中文单词')
  assert.equal(tailTokenExcerpt('one two three', 1), '…ree')
  const wordTail = tailTokenExcerpt('a'.repeat(300), 5)
  assert.equal(wordTail, `…${'a'.repeat(15)}`)
  assert.ok(estimateTokensWorstCase(wordTail.slice(1)) <= 5)
  const tracker = createStreamActivityTracker({ now: () => 1_000 })
  tracker.observeFrame('big', frameStart('attempt-1'))
  const chunk = 'word '.repeat(100)
  for (let i = 0; i < 100; i += 1) {
    tracker.observeFrame('big', frameChunk('attempt-1', i, { type: 'reasoning-delta', index: 0, text: chunk }, 1_000 + i))
  }
  const snap = tracker.get('big')
  assert.equal(snap.reasoningChars, 50_000)
  assert.equal(snap.reasoningTail.length, DEFAULT_REASONING_TAIL_CHARS)
  assert.ok(DEFAULT_REASONING_TAIL_CHARS >= 2000 * 3)
  const bigTail = tailTokenExcerpt(snap.reasoningTail, 2000)
  assert.ok(bigTail.startsWith('…'))
  assert.ok(estimateTokensWorstCase(bigTail.slice(1)) <= 2000)
  assert.ok(bigTail.length > 500, '2000-token English excerpt keeps hundreds of words')
})

test('agent-32 reproduction: 3m31s reasoning + 20KB tool args without new session.log stays advancing', () => {
  const t0 = 1_000_000
  const retryAt = t0 + 3_000
  const tracker = createStreamActivityTracker({ now: () => retryAt })
  const childId = 'agent-32'
  tracker.observeFrame(childId, frameStart('attempt-2'))
  const chunks = [{ type: 'block-start', index: 0, blockType: 'reasoning' }]
  for (let i = 0; i < 699; i += 1) {
    chunks.push({ type: 'reasoning-delta', index: 0, text: `第${i}段推理：检查重试与流式可观测链路。` })
  }
  chunks.push({ type: 'block-start', index: 1, blockType: 'tool-call' })
  const payload = 'x'.repeat(1024)
  for (let i = 0; i < 20; i += 1) {
    const argumentsDelta = i === 0 ? `{"file_path":"lib/supervise.js","content":"${payload}` : payload
    chunks.push({ type: 'tool-call-delta', index: 1, id: 'call-1', ...(i === 0 && { name: 'write' }), argumentsDelta })
  }
  assert.equal(chunks.length, 721)
  const firstAt = retryAt + 100
  const lastAt = retryAt + 211_000
  chunks.forEach((chunk, i) => {
    const time = i === chunks.length - 1
      ? lastAt
      : firstAt + Math.round(i * ((lastAt - firstAt) / (chunks.length - 1)))
    tracker.observeFrame(childId, frameChunk('attempt-2', i, chunk, time))
  })
  const snapshot = tracker.get(childId)
  assert.equal(snapshot.chunkCount, 721)
  assert.equal(snapshot.phase, 'tool-call')
  assert.equal(snapshot.toolName, 'write')
  assert.ok(snapshot.toolArgsChars >= 20_000)
  assert.equal(extractToolTargetHint(snapshot.toolArgsHead), 'lib/supervise.js')

  const events = [
    E(1, 'turn/start', {}, t0),
    E(2, 'step/start', { turn: 1, step: 1 }, t0 + 100),
    E(3, 'assistant/attempt', { attemptId: 'attempt-1', error: { code: 'PI_AI_ERROR' } }, t0 + 2_900),
  ]
  const inspectedAt = lastAt + 2_000
  const summary = summarize(events, {
    sinceSeq: 3,
    now: inspectedAt,
    startedAt: t0,
    elapsedMs: inspectedAt - t0,
    stalledAfterMs: 180_000,
    streamActivity: snapshot,
    locale: 'zh',
  })
  assert.equal(summary.newEvents, 0)
  assert.equal(summary.semantic.status, 'advancing')
  assert.notEqual(summary.semantic.status, 'stalled')
  assert.equal(summary.streamActivity, snapshot)
  assert.equal(classifyProgress(events, {
    sinceSeq: 3, now: inspectedAt, startedAt: t0, elapsedMs: inspectedAt - t0,
    stalledAfterMs: 180_000, streamActivity: snapshot,
  }).status, 'advancing')

  const row = {
    childId, kind: 'running', label: '修复重试与流式可观测', startedAt: t0,
    turns: 1, steps: 1, toolCalls: 0, lastTool: undefined, repeated: 0,
    lastText: '', newEvents: 0, semantic: summary.semantic, recentTools: [],
    streamActivity: snapshot, lastRetriedAt: retryAt,
  }
  const notice = composeNotice([row], { now: inspectedAt, index: 1, max: 3, locale: 'zh' })
  assert.match(notice, /实时流态：已重连，生成工具参数 write（2s 前收到流，已收 721 块/)
  assert.match(notice, /目标 lib\/supervise\.js/)
  assert.match(notice, /思考摘录：「…/)
  assert.equal(notice.includes('（自上次巡检无新活动）'), false)
  assert.equal(notice.includes('停滞无进展'), false)
})

test('stalled stream is still diagnosed as stalled once silence exceeds patience', () => {
  const t0 = 2_000_000
  let clock = t0
  const tracker = createStreamActivityTracker({ now: () => clock })
  tracker.observeFrame('c1', frameStart('attempt-1'))
  for (let i = 0; i < 5; i += 1) {
    clock = t0 + 1_000 * (i + 1)
    tracker.observeFrame('c1', frameChunk('attempt-1', i, { type: 'reasoning-delta', index: 0, text: '思考' }, clock))
  }
  const snapshot = tracker.get('c1')
  const events = [E(1, 'step/start', {}, t0)]
  const inspectedAt = clock + 300_000
  const stalled = summarize(events, {
    sinceSeq: 1,
    now: inspectedAt,
    startedAt: t0,
    elapsedMs: 300_000,
    stalledAfterMs: 180_000,
    streamActivity: snapshot,
  })
  assert.equal(stalled.semantic.status, 'stalled')
  assert.ok(stalled.semantic.evidence[0].idleMs >= 180_000)
  assert.equal(stalled.semantic.evidence[0].lastProgressAt, clock)
  const direct = classifyProgress(events, {
    sinceSeq: 1, now: inspectedAt, startedAt: t0, elapsedMs: 60_000,
    stalledAfterMs: 180_000, streamActivity: snapshot,
  })
  assert.equal(direct.status, 'stalled')
})

test('only text-delta extends delivery grace; reasoning and tool args never do', () => {
  const now = 5_000_000
  const tracker = createStreamActivityTracker({ now: () => now })
  tracker.observeFrame('reason', frameStart('attempt-1'))
  tracker.observeFrame('reason', frameChunk('attempt-1', 0, { type: 'reasoning-delta', index: 0, text: '长思考' }, now - 10_000))
  const reasoningWindow = deliveryGraceWindow([], { now, streamActivity: tracker.get('reason') })
  assert.equal(reasoningWindow.active, false)
  assert.equal(reasoningWindow.lastDeltaAt, undefined)

  tracker.observeFrame('tool', frameStart('attempt-2'))
  tracker.observeFrame('tool', frameChunk('attempt-2', 0, {
    type: 'tool-call-delta', index: 0, id: 'call-1', name: 'write', argumentsDelta: '{"path":"a.js"}',
  }, now - 10_000))
  const toolWindow = deliveryGraceWindow([], { now, streamActivity: tracker.get('tool') })
  assert.equal(toolWindow.active, false)
  assert.equal(toolWindow.lastDeltaAt, undefined)

  tracker.observeFrame('text', frameStart('attempt-3'))
  tracker.observeFrame('text', frameChunk('attempt-3', 0, { type: 'text-delta', index: 0, text: '   ' }, now - 30_000))
  assert.equal(tracker.get('text').lastTextChunkAt, undefined, 'blank text deltas do not extend grace')
  tracker.observeFrame('text', frameChunk('attempt-3', 1, { type: 'text-delta', index: 0, text: '正文输出' }, now - 10_000))
  const textSnapshot = tracker.get('text')
  const textWindow = deliveryGraceWindow([], { now, streamActivity: textSnapshot })
  assert.equal(textWindow.active, true)
  assert.equal(textWindow.lastDeltaAt, now - 10_000)
  assert.equal(textWindow.deltaUntil, now - 10_000 + 75_000)
  assert.equal(textWindow.until, now - 10_000 + 75_000)
  assert.equal(deliveryGraceWindow([], { now, graceMs: 0, streamActivity: textSnapshot }).active, false)
})

test('retry boundary log events reset the stall baseline', () => {
  const now = 3_000_000
  for (const type of ['assistant/attempt', 'llm/retry', 'llm/retry-started']) {
    const events = [E(1, type, {}, now - 1_000)]
    const summary = summarize(events, { now, startedAt: now - 600_000, stalledAfterMs: 180_000, sinceSeq: 0 })
    assert.equal(summary.semantic.status, 'advancing', type)
  }
  const fresh = summarize([E(1, 'step/start', {}, now - 1_000)], { now, startedAt: now - 600_000, stalledAfterMs: 180_000 })
  assert.equal(Object.hasOwn(fresh, 'streamActivity'), false)
})

function streamFixture() {
  const now = 1_800_000_000_000
  const retriedAt = now - 225_000
  const timeline = createDispatchTimeline({ now: () => now })
  timeline.recordDispatched({
    parentId: 'root', childId: 'worker-1', label: '修复重试脉动', readOnly: true, writeScope: [], startedAt: now - 300_000,
  })
  timeline.recordDiagnostic({
    parentId: 'root', childId: 'worker-1',
    activeRoute: { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' },
    retryCount: 1, maxRetries: 1, fallbackCount: 0,
    lastFailureCode: 'PI_AI_ERROR', lastRetryReason: 'PI_AI_ERROR', lastRetriedAt: retriedAt, at: retriedAt,
  })
  const tracker = createStreamActivityTracker({ now: () => now })
  tracker.observeFrame('worker-1', frameStart('attempt-2'))
  tracker.observeFrame('worker-1', frameChunk('attempt-2', 0, { type: 'block-start', index: 0, blockType: 'reasoning' }, retriedAt + 100_000))
  tracker.observeFrame('worker-1', frameChunk('attempt-2', 1, { type: 'reasoning-delta', index: 0, text: '重新连接后继续思考关键链路' }, now - 2_500))
  tracker.observeFrame('worker-1', frameChunk('attempt-2', 2, { type: 'reasoning-delta', index: 0, text: '并整理修复方案' }, now - 2_000))
  return { now, retriedAt, timeline, tracker }
}

test('delegate_status shows retry age, reconnect state and stream excerpt in both locales', async () => {
  const { now, timeline, tracker } = streamFixture()
  const root = { id: 'root' }
  const getStreamActivity = (childId) => childId === 'worker-1' ? tracker.get(childId) : undefined
  const zhTool = createDelegateStatusTool({ timeline, now: () => now, getStreamActivity, getLocale: () => 'zh' })
  const zh = await zhTool.execute({ childId: 'worker-1' }, { agent: root })
  const zhText = zh.content[0].text
  assert.ok(zhText.includes('同模型自动重试 1/1 次（3m45s 前）'))
  assert.ok(zhText.includes('最近失败 PI_AI_ERROR'))
  assert.ok(zhText.includes('流态：已重连，思考中（2s 前收到流，已收 3 块；思考摘录：「重新连接后继续思考关键链路并整理修复方案」）'))
  assert.equal(zh.details.items[0].streamActivity.phase, 'reasoning')
  assert.equal(zh.details.items[0].streamActivity.active, true)

  const enTool = createDelegateStatusTool({ timeline, now: () => now, getStreamActivity, getLocale: () => 'en' })
  const en = await enTool.execute({ childId: 'worker-1' }, { agent: root })
  const enText = en.content[0].text
  assert.ok(enText.includes('same-model auto-retries 1/1 (3m45s ago)'))
  assert.ok(enText.includes('last failure PI_AI_ERROR'))
  assert.ok(enText.includes('stream: reconnected; thinking (stream 2s ago, 3 chunks; thinking excerpt: "重新连接后继续思考关键链路并整理修复方案")'))

  const legacyTool = createDelegateStatusTool({ timeline, now: () => now, getLocale: () => 'zh' })
  const legacy = await legacyTool.execute({ childId: 'worker-1' }, { agent: root })
  assert.ok(legacy.content[0].text.includes('同模型自动重试 1/1 次（3m45s 前）'))
  assert.equal(legacy.content[0].text.includes('流态：'), false)
  assert.equal(legacy.details.items[0].streamActivity, undefined)
})

test('delegate_status shows tool target hints and waiting-first-chunk reconnect state', async () => {
  const now = 1_800_000_000_000
  const retriedAt = now - 10_000
  const timeline = createDispatchTimeline({ now: () => now })
  timeline.recordDispatched({ parentId: 'root', childId: 'worker-2', label: '工具参数流式', readOnly: true, writeScope: [], startedAt: now - 20_000 })
  timeline.recordDiagnostic({
    parentId: 'root', childId: 'worker-2', retryCount: 1, maxRetries: 2,
    lastFailureCode: 'STREAM_INTERRUPTED', lastRetriedAt: retriedAt, at: retriedAt,
  })
  const tracker = createStreamActivityTracker({ now: () => now })
  tracker.observeFrame('worker-2', frameStart('attempt-3'))
  tracker.observeFrame('worker-2', frameChunk('attempt-3', 0, { type: 'block-start', index: 0, blockType: 'tool-call' }, now - 1_000))
  tracker.observeFrame('worker-2', frameChunk('attempt-3', 1, {
    type: 'tool-call-delta', index: 0, id: 'call-2', name: 'edit',
    argumentsDelta: '{"file_path":"lib/supervision-progress.js","old_string":"a"}',
  }, now - 1_000))
  const tool = createDelegateStatusTool({
    timeline, now: () => now, getStreamActivity: (childId) => tracker.get(childId), getLocale: () => 'zh',
  })
  const result = await tool.execute({ childId: 'worker-2' }, { agent: { id: 'root' } })
  const text = result.content[0].text
  assert.ok(text.includes('同模型自动重试 1/2 次（10s 前）'))
  assert.ok(text.includes('流态：已重连，生成工具参数 edit（1s 前收到流，已收 2 块；目标 lib/supervision-progress.js）'))

  const waitingTracker = createStreamActivityTracker({ now: () => now })
  waitingTracker.observeFrame('worker-3', frameStart('attempt-4'))
  const waiting = formatStreamSummary(waitingTracker.get('worker-3'), { now: now + 1_000, locale: 'zh', lastRetriedAt: now })
  assert.equal(waiting, '已重连并等待首包，已等待 1s')
})

test('composeNotice degrades reasoning excerpt before text, trace, target and diagnosis', () => {
  const now = 6_000_000
  const tracker = createStreamActivityTracker({ now: () => now })
  tracker.observeFrame('c1', frameStart('attempt-1'))
  tracker.observeFrame('c1', frameChunk('attempt-1', 0, { type: 'reasoning-delta', index: 0, text: '思'.repeat(1200) }, now - 1_000))
  tracker.observeFrame('c1', frameChunk('attempt-1', 1, { type: 'block-start', index: 1, blockType: 'tool-call' }, now - 500))
  tracker.observeFrame('c1', frameChunk('attempt-1', 2, {
    type: 'tool-call-delta', index: 1, id: 'call-3', name: 'write',
    argumentsDelta: '{"path":"lib/stream-activity.js","content":"body"}',
  }, now - 500))
  const snapshot = tracker.get('c1')
  const lastText = '正文摘录'.repeat(40).slice(0, 150)
  const row = {
    childId: 'c1', kind: 'running', label: '长思考任务', startedAt: now - 60_000,
    turns: 1, steps: 2, toolCalls: 1, lastTool: 'write', repeated: 0,
    lastText, newEvents: 1,
    semantic: { status: 'error_loop', label: '连续碰壁', reason: '连续失败' },
    recentTools: ['read lib/a.js', 'edit lib/b.js'],
    streamActivity: snapshot,
  }
  const full = composeNotice([row], { now, maxChars: 10_000, locale: 'zh' })
  assert.match(full, /思考摘录：「…/)
  assert.match(full, /目标 lib\/stream-activity\.js/)
  assert.ok(full.includes(lastText))
  assert.ok(full.includes('最近工具轨迹：read lib/a.js → edit lib/b.js'))
  assert.ok(full.includes('语义诊断：[连续碰壁] 连续失败'))

  const noReasoning = composeNotice([row], { now, maxChars: 10_000, locale: 'zh', reasoningExcerptChars: 0 })
  assert.equal(noReasoning.includes('思考摘录'), false)
  assert.match(noReasoning, /实时流态：生成工具参数 write（/)
  assert.ok(noReasoning.length < full.length)
  const tight = noReasoning.length + 5
  const shrunk = composeNotice([row], { now, maxChars: tight, locale: 'zh' })
  assert.ok(shrunk.length <= tight, `notice stays within ${tight} chars: ${shrunk.length}`)
  assert.ok(shrunk.includes(lastText), '150-char text excerpt is preserved before reasoning is kept')
  assert.ok(shrunk.includes('目标 lib/stream-activity.js'))
  assert.ok(shrunk.includes('最近工具轨迹：read lib/a.js → edit lib/b.js'))
  assert.ok(shrunk.includes('语义诊断：[连续碰壁] 连续失败'))
  assert.ok(shrunk.includes('实时流态：生成工具参数 write（'))
  const hardCap = composeNotice([row], { now, maxChars: 200, locale: 'zh' })
  assert.ok(hardCap.length <= 200)
})

const finished = { stopReason: 'completed', output: [{ type: 'text', text: '完成' }] }
const drain = () => new Promise((resolve) => setImmediate(resolve))

function harness(t, overrides = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'dsh-stream-activity-'))
  const names = [...DEFAULT_ALLOWED_TOOLS, 'subagent']
  const subscriptions = new Map()
  const toolSpecs = new Map()
  const liveAgents = new Map()
  const notices = []
  const prompts = []
  const starts = []
  const disposers = []
  const config = { superviseIntervalSeconds: 10, ...overrides }
  const guards = new Map()
  const makeRoot = (id) => {
    const nextTurn = []
    const inbox = { nextTurn, nextStep: [], remove: () => false, replace: () => false }
    const agent = {
      id, cwd, inbox, session: { id, header: { cwd } },
      followup(message) { notices.push(message); inbox.nextTurn.push(message) },
      ctx: { tools: { guard: (fn) => { guards.set(id, fn) } } },
    }
    liveAgents.set(id, agent)
    subscriptions.get('agent/created')?.({ agent })
    return agent
  }
  const parent = makeRoot('root')
  const exec = { agent: parent, signal: new AbortController().signal }
  const registeredTools = () => names.map((name) => toolSpecs.get(name) ?? { name })
  const registry = {
    getAll: () => registeredTools(),
    get: (name) => registeredTools().find((tool) => tool.name === name),
  }
  const ctx = {
    tools: {
      register: (spec) => { toolSpecs.set(spec.name, spec) },
      names: () => ({ known: new Set(names) }),
      registrations: registry,
      registered: (name) => registry.get(name),
      getAll(scope, ...args) { return ctx.tools.registrations.getAll(scope, ...args) },
      get(name, scope) { return ctx.tools.registrations.get(name, scope) },
    },
    agents: { get: (id) => liveAgents.get(id), list: () => [...liveAgents.values()] },
    sessions: { get: (id) => liveAgents.get(id)?.session, flush: async () => true },
    sessionProjections: { stateOf: () => ({ 'next-turn': [], 'next-step': [] }) },
    effect: (setup) => disposers.push(setup()),
    on: (event, listener) => subscriptions.set(event, listener),
    logger: { info() {}, warn() {} },
    subagents: {
      resolveMaxDepth: () => 2,
      async startActivation(spec) {
        const id = `worker-${starts.length + 1}`
        const parentId = spec.parent.id
        const agent = {
          id,
          options: { subagentDepth: 1 },
          session: { id, log: [], header: { cwd, parentSession: parentId, delegationDepth: 1 } },
        }
        starts.push({ spec, agent })
        liveAgents.set(id, agent)
        subscriptions.get('subagent/start')({ id, runId: `${id}-first`, parentSessionId: spec.parent.id })
        return { childId: id, result: spec.delivery === 'caller' ? Promise.resolve(finished) : undefined }
      },
      async prompt(request) { prompts.push(request); return { messageId: 'queued' } },
    },
  }
  ctx.get ??= (name) => ctx[name]
  apply(ctx, config)
  t.after(async () => {
    for (const dispose of disposers.reverse()) if (typeof dispose === 'function') await dispose()
    rmSync(cwd, { recursive: true, force: true })
  })
  return {
    parent, starts, notices, prompts, toolSpecs, config,
    event: (name, ...args) => subscriptions.get(name)?.(...args),
    delegate: (options = {}) => toolSpecs.get('delegate').execute({
      provider: 'test', model: 'test', prompt: '执行', description: '流式测试', ...options,
    }, { ...exec }),
    status: (args = {}) => toolSpecs.get('delegate_status').execute(args, { agent: parent }),
    end: (id, stopReason = 'completed', runId = `${id}-first`) =>
      subscriptions.get('subagent/end')({ id, runId, stopReason, parentSessionId: parent.id }),
    dispose(agent) {
      liveAgents.delete(agent.id)
      subscriptions.get('agent/disposed')({ agent })
    },
  }
}

test('plugin assembly streams live activity into delegate_status and supervision, then cleans up', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const h = harness(t, { superviseNotifyOnNoProgress: true, superviseReasoningSummaryEnabled: true })
  const child = await h.delegate({ readOnly: true })
  const childId = child.subagentId
  const childAgent = h.starts[0].agent
  const startedAt = Date.now()
  h.event('agent/assistant-stream', { agent: childAgent, frame: frameStart('attempt-1') })
  h.event('agent/assistant-stream', {
    agent: childAgent,
    frame: frameChunk('attempt-1', 0, { type: 'block-start', index: 0, blockType: 'reasoning' }, startedAt + 100),
  })
  h.event('agent/assistant-stream', {
    agent: childAgent,
    frame: frameChunk('attempt-1', 1, { type: 'reasoning-delta', index: 0, text: '正在推理巡检链路' }, startedAt + 200),
  })
  h.event('agent/assistant-stream', { agent: h.parent, frame: frameStart('root-attempt') })
  h.event('agent/assistant-stream', {
    agent: { id: 'stranger', options: { subagentDepth: 1 } },
    frame: frameStart('stranger-attempt'),
  })
  h.event('agent/assistant-stream', { agent: childAgent, frame: null })

  const status = await h.status({ childId })
  assert.match(status.content[0].text, /流态：思考中（/)
  assert.match(status.content[0].text, /思考摘录：「正在推理巡检链路」/)
  assert.equal(status.details.items[0].streamActivity.phase, 'reasoning')
  assert.equal((await h.status()).content[0].text.includes('stranger'), false)

  t.mock.timers.tick(10_001)
  await drain()
  assert.equal(h.notices.length, 1)
  const noticeText = h.notices[0].content[0].text
  assert.match(noticeText, /实时流态：思考中（/)
  assert.match(noticeText, /思考摘录：「正在推理巡检链路」/)
  assert.equal(noticeText.includes('（自上次巡检无新活动）'), false)

  h.end(childId)
  await drain()
  const afterEnd = await h.status({ childId })
  assert.equal(afterEnd.content[0].text.includes('流态：'), false)
  assert.equal(afterEnd.details.items[0].streamActivity, undefined)

  const second = await h.delegate({ readOnly: true, description: '第二个流式测试' })
  const secondId = second.subagentId
  const secondAgent = h.starts[1].agent
  h.event('agent/assistant-stream', { agent: secondAgent, frame: frameStart('attempt-2') })
  h.event('agent/assistant-stream', {
    agent: secondAgent,
    frame: frameChunk('attempt-2', 0, { type: 'reasoning-delta', index: 0, text: '第二个子代理在思考' }, Date.now()),
  })
  assert.match((await h.status({ childId: secondId })).content[0].text, /流态：/)
  h.dispose(secondAgent)
  await drain()
  const afterDispose = await h.status({ childId: secondId })
  assert.equal(afterDispose.content[0].text.includes('流态：'), false)
  assert.equal(afterDispose.details.items[0]?.streamActivity, undefined)
})

test('thinking summary config gates delegate_status and supervision excerpts while keeping stall protection', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const h = harness(t, { superviseNotifyOnNoProgress: true })
  const child = await h.delegate({ readOnly: true })
  const childId = child.subagentId
  const childAgent = h.starts[0].agent
  const startedAt = Date.now()
  h.event('agent/assistant-stream', { agent: childAgent, frame: frameStart('attempt-1') })
  h.event('agent/assistant-stream', {
    agent: childAgent,
    frame: frameChunk('attempt-1', 0, { type: 'block-start', index: 0, blockType: 'reasoning' }, startedAt + 100),
  })
  h.event('agent/assistant-stream', {
    agent: childAgent,
    frame: frameChunk('attempt-1', 1, { type: 'reasoning-delta', index: 0, text: '甲乙丙丁戊己庚辛壬癸 alpha beta' }, startedAt + 200),
  })

  // Default off: live phase and freshness stay visible without the thinking text.
  const statusOff = await h.status({ childId })
  assert.match(statusOff.content[0].text, /流态：思考中（/)
  assert.equal(statusOff.content[0].text.includes('思考摘录'), false)
  assert.equal(statusOff.details.items[0].streamActivity.phase, 'reasoning')

  t.mock.timers.tick(10_001)
  await drain()
  assert.equal(h.notices.length, 1)
  const noticeOff = h.notices[0].content[0].text
  assert.match(noticeOff, /实时流态：思考中（/)
  assert.equal(noticeOff.includes('思考摘录'), false)
  assert.equal(noticeOff.includes('（自上次巡检无新活动）'), false)
  assert.equal(noticeOff.includes('停滞无进展'), false)

  // On with a 12-token cap: both surfaces keep exactly the newest 12 worst-case tokens.
  h.config.superviseReasoningSummaryEnabled = true
  h.config.superviseReasoningSummaryMaxTokens = 12
  assert.equal(estimateTokensWorstCase('庚辛壬癸 alpha beta'), 12)
  const statusOn = await h.status({ childId })
  assert.ok(statusOn.content[0].text.includes('思考摘录：「…庚辛壬癸 alpha beta」'))

  h.parent.inbox.nextTurn.length = 0
  t.mock.timers.tick(10_001)
  await drain()
  assert.equal(h.notices.length, 2)
  assert.ok(h.notices[1].content[0].text.includes('思考摘录：「…庚辛壬癸 alpha beta」'))

  // Off again hides the excerpt while keeping the live stream indicator.
  h.config.superviseReasoningSummaryEnabled = false
  const statusOffAgain = await h.status({ childId })
  assert.equal(statusOffAgain.content[0].text.includes('思考摘录'), false)
  assert.match(statusOffAgain.content[0].text, /流态：思考中（/)
})

test('supervision marks reconnected only during the current retrying step', async () => {
  const t0 = 4_000_000
  let clock = t0
  const events = [
    E(1, 'step/start', { turn: 1, step: 1 }, t0 + 100),
    E(2, 'assistant/attempt', { attemptId: 'attempt-1', error: { code: 'PI_AI_ERROR' } }, t0 + 10_000),
  ]
  const tracker = createStreamActivityTracker({ now: () => clock })
  clock = t0 + 15_000
  tracker.observeFrame('c1', frameStart('attempt-2'))
  tracker.observeFrame('c1', frameChunk('attempt-2', 0, {
    type: 'reasoning-delta', index: 0, text: '重试后继续思考',
  }, t0 + 16_000))
  const deliveries = []
  const supervisor = createSupervisor({
    config: {
      enabled: true, intervalSeconds: 60, maxNoticesPerChild: 3, unlimited: false,
      notifyOnNoProgress: false, repeatThreshold: 3, noticeMaxChars: 2000,
      reasoningSummaryEnabled: true, reasoningSummaryMaxTokens: 200,
    },
    now: () => clock,
    isParentAlive: () => true,
    isChildAlive: () => true,
    readEvents: () => events,
    hasPendingNotice: () => false,
    deliver: async (parentId, text, childIds, meta) => {
      deliveries.push({ parentId, text, childIds, meta })
      return 'queued'
    },
    getStreamActivity: (childId) => childId === 'c1' ? tracker.get(childId) : undefined,
  })
  supervisor.track({ childId: 'c1', parentId: 'p1', label: '重试恢复任务', startedAt: t0 })
  clock = t0 + 60_000
  await supervisor.tick()
  assert.equal(deliveries.length, 1)
  assert.match(deliveries[0].text, /实时流态：已重连，思考中（44s 前收到流，已收 1 块；思考摘录：「重试后继续思考」）/)
  assert.equal(deliveries[0].meta.rows[0].lastRetriedAt, t0 + 10_000)

  events.push(
    E(3, 'assistant/message', { message: '第一步完成' }, t0 + 17_000),
    E(4, 'step/start', { turn: 1, step: 2 }, t0 + 18_000),
  )
  clock = t0 + 118_500
  tracker.observeFrame('c1', frameStart('attempt-3'))
  tracker.observeFrame('c1', frameChunk('attempt-3', 0, {
    type: 'reasoning-delta', index: 0, text: '下一步正常推理',
  }, t0 + 119_000))
  clock = t0 + 120_000
  await supervisor.tick()
  assert.equal(deliveries.length, 2)
  assert.match(deliveries[1].text, /实时流态：思考中（1s 前收到流，已收 1 块；思考摘录：「下一步正常推理」）/)
  assert.equal(deliveries[1].text.includes('已重连'), false)
  assert.equal(deliveries[1].meta.rows[0].lastRetriedAt, undefined)
})
