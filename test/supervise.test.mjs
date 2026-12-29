import assert from 'node:assert/strict'
import test from 'node:test'
import {
  REPEAT_TOOL_REMINDER_SOURCE_KIND,
  SUPERVISE_SOURCE_KIND,
  SUPERVISION_NORMAL_TEXT,
  getSupervisionChildIds,
  hasNormalDeclarationText,
  isPureSupervisionBatch,
  isSupervisionMessage,
  composeNotice,
  createSupervisor,
  summarize,
} from '../lib/supervise.js'
import { noticeHintFor } from '../lib/supervision-log.js'

test('supervision helpers recognise only pure batches and normalise child ids', () => {
  const message = { source: { kind: SUPERVISE_SOURCE_KIND, childIds: ['c', '', 'c', null, 'd'], senderSessionId: 'old' } }
  assert.equal(isSupervisionMessage(message), true)
  assert.equal(isSupervisionMessage(undefined), false)
  assert.deepEqual(getSupervisionChildIds(message), ['c', 'd'])
  assert.deepEqual(getSupervisionChildIds({ source: { senderSessionId: 'legacy' } }), ['legacy'])
  assert.deepEqual(getSupervisionChildIds({ source: { childIds: [], senderSessionId: 'legacy' } }), [])
  assert.deepEqual(getSupervisionChildIds(undefined), [])
  assert.equal(isPureSupervisionBatch([message, message]), true)
  for (const kind of ['user', 'subagent-settled', 'orchestrator-retry']) {
    assert.equal(isPureSupervisionBatch([message, { source: { kind } }]), false)
  }
  for (const messages of [[], undefined, null, {}]) assert.equal(isPureSupervisionBatch(messages), false)
})

test('normal declaration accepts standalone Markdown lines but never discussion or non-text blocks', () => {
  assert.equal(SUPERVISION_NORMAL_TEXT, '巡检：正常')
  for (const text of ['巡检：正常', ' **巡检：正常**。 ', '_巡检：正常！_', '`巡检：正常`!', '说明\n巡检：正常\n结束']) {
    assert.equal(hasNormalDeclarationText({ content: [{ type: 'text', text }] }), true, text)
  }
  for (const text of ['当前巡检：正常，但需要继续检查', '报告中讨论巡检正常', '请回复「巡检：正常」', '巡检：正常？']) {
    assert.equal(hasNormalDeclarationText({ content: [{ type: 'text', text }] }), false, text)
  }
  assert.equal(hasNormalDeclarationText({ content: [{ type: 'tool_use', text: '巡检：正常' }] }), false)
  assert.equal(hasNormalDeclarationText({}), false)
})

test('supervisor forwards immutable rendering metadata and stale delivery spends no state', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])
  const seen = []
  h.opts.deliver = async (parentId, text, childIds, meta) => {
    seen.push({ text, childIds, meta })
    return seen.length === 1 ? 'stale' : 'queued'
  }
  h.advance(600_000)
  await h.sup.tick()
  await h.sup.tick()
  assert.equal(seen.length, 2, 'stale does not advance the deadline')
  assert.deepEqual(seen[0].meta.rows.map(({ childId }) => childId), ['c1'])
  assert.equal(seen[0].meta.composeMeta.index, 1)
  assert.equal(seen[1].meta.rows[0].toolCalls, 1, 'stale does not advance lastSeq')
  assert.match(seen[1].text, /第 1\/3 次/)
  assert.deepEqual(h.warnings, [])
})

const E = (seq, type, data = {}, time = seq) => ({ seq, type, data, time })
const call = (seq, name, args, time = seq) =>
  E(seq, 'tool/call', args === undefined ? { name } : { name, arguments: args }, time)

// ---------------------------------------------------------------------------
// summarize
// ---------------------------------------------------------------------------

test('summarize counts turns, steps, new tool calls and new events', () => {
  const events = [
    E(1, 'turn/start', {}, 1_000),
    E(2, 'step/start', {}, 1_100),
    call(3, 'read', { path: 'a' }, 1_200),
    E(4, 'tool/result', {}, 1_300),
    E(5, 'assistant/message', { message: 'hello' }, 1_400),
    E(6, 'step/start', {}, 1_500),
    call(7, 'grep', { pattern: 'x' }, 1_600),
    E(8, 'assistant/message', { message: 'done' }, 1_700),
  ]

  const summary = summarize(events, { sinceSeq: 3, now: 2_000, startedAt: 500 })
  assert.equal(summary.turns, 1)
  assert.equal(summary.steps, 2)
  assert.equal(summary.runMs, 1_500)
  assert.equal(summary.toolCalls, 1)
  assert.equal(summary.newEvents, 5)
  assert.equal(summary.lastTool, 'grep')
  assert.equal(summary.lastToolAt, 1_600)
  assert.equal(summary.lastText, 'done')
  assert.equal(summary.lastSeq, 8)
  assert.equal(summary.lastActivityAt, 1_700)
  assert.equal(summary.repeated, 1)
})

test('summarize reads assistant text from a string and from a content array', () => {
  const fromString = summarize([E(1, 'assistant/message', { message: 'plain text' })])
  assert.equal(fromString.lastText, 'plain text')

  const fromArray = summarize([
    E(1, 'assistant/message', {
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'hello ' },
          { type: 'tool_use', name: 'read' },
          { type: 'text', text: 'world' },
        ],
      },
    }),
  ])
  assert.equal(fromArray.lastText, 'hello world')

  const fromContent = summarize([
    E(1, 'assistant/message', { content: [{ type: 'text', text: 'via content' }] }),
  ])
  assert.equal(fromContent.lastText, 'via content')
})

test('summarize truncates lastText to about 150 characters', () => {
  const long = 'x'.repeat(600)
  const summary = summarize([E(1, 'assistant/message', { message: long })])
  assert.equal(summary.lastText.length, 150)
  assert.equal(summary.lastText.endsWith('…'), true)
})

test('summarize tolerates missing fields and malformed events', () => {
  const summary = summarize(
    [null, undefined, {}, { type: 'tool/call' }, { type: 'tool/call', data: 'nope' }, { type: 'assistant/message' }],
    { sinceSeq: 0, now: 10, startedAt: 0 },
  )
  assert.equal(summary.turns, 0)
  assert.equal(summary.steps, 0)
  assert.equal(summary.toolCalls, 0)
  assert.equal(summary.newEvents, 0)
  assert.equal(summary.lastSeq, 0)
  assert.equal(summary.lastText, '')
  assert.equal(summary.lastTool, undefined)
  assert.equal(summary.repeated, 0)
  assert.equal(summary.runMs, 10)
  assert.doesNotThrow(() => summarize(undefined))
  assert.doesNotThrow(() => summarize([], { now: undefined, startedAt: undefined }))
})

test('summarize detects a consecutive repeated tool call and ignores argument key order', () => {
  const summary = summarize([
    call(1, 'read', { path: 'a', limit: 2 }),
    call(2, 'read', { limit: 2, path: 'a' }),
    call(3, 'read', { path: 'a', limit: 2 }),
    call(4, 'read', { path: 'b', limit: 2 }),
  ])
  assert.equal(summary.repeated, 3)
  assert.equal(summary.toolCalls, 4)
})

test('summarize breaks a repeat streak when the arguments change', () => {
  const summary = summarize([call(1, 'read', { path: 'a' }), call(2, 'read', { path: 'a' }), call(3, 'read', { path: 'b' })])
  assert.equal(summary.repeated, 2)

  const inputShape = summarize([
    E(1, 'tool/call', { name: 'read', input: { path: 'a' } }),
    E(2, 'tool/call', { name: 'read', input: { path: 'a' } }),
    E(3, 'tool/call', { name: 'read', input: { path: 'a' } }),
  ])
  assert.equal(inputShape.repeated, 3)
})

// ---------------------------------------------------------------------------
// composeNotice
// ---------------------------------------------------------------------------

const NOW = 1_000_000
const row = (overrides = {}) => ({
  childId: 'c1',
  label: '修复登录',
  startedAt: NOW - (23 * 60 + 41) * 1000,
  turns: 2,
  steps: 5,
  toolCalls: 3,
  lastTool: 'read',
  lastText: '正在检查',
  repeated: 0,
  newEvents: 1,
  ...overrides,
})

test('composeNotice writes the required header, with and without a budget', () => {
  const capped = composeNotice([row()], { now: NOW, index: 2, max: 5 })
  assert.equal(
    capped.startsWith('【插件巡检｜第 2/5 次】以下内容由 dsh-orchestrator 自动生成，不是用户消息。'),
    true,
  )

  const unlimited = composeNotice([row()], { now: NOW, index: 2, max: 0 })
  assert.equal(
    unlimited.startsWith('【插件巡检｜第 2 次】以下内容由 dsh-orchestrator 自动生成，不是用户消息。'),
    true,
  )
  assert.equal(unlimited.includes('2/0'), false)
})

test('composeNotice lists id, label, duration, turns, steps, new tools and text', () => {
  const text = composeNotice([row()], { now: NOW, index: 1, max: 3 })
  assert.equal(text.includes('c1'), true)
  assert.equal(text.includes('修复登录'), true)
  assert.equal(text.includes('23m41s'), true)
  assert.equal(text.includes('轮次 2 ｜ 步骤 5'), true)
  assert.equal(text.includes('自上次巡检新增工具调用 3 次'), true)
  assert.equal(text.includes('最近工具：read'), true)
  assert.match(text, /仍在运行.*尚未交付/)
  assert.match(text, /最后输出：正在检查/)
  assert.match(text, /仅最新文本前150字摘录，不代表最终成败/)
  assert.equal(text.includes('delegate'), false)
  assert.match(text, /硬禁止调用 todo_write/)
  assert.match(text, /禁止回复「巡检：正常」/)
  assert.equal(text.includes('请对每个子代理做出以下其中一个决定，视情况而定'), true)
  assert.equal(text.includes('巡检：正常'), true)
})

test('noticeHintFor returns default and collaborative hints in both locales', () => {
  const zh = noticeHintFor('zh')
  const en = noticeHintFor('en')
  const zhCollab = noticeHintFor('zh', { collaborative: true })
  const enCollab = noticeHintFor('en', { collaborative: true })
  for (const hint of [zh, zhCollab]) {
    assert.equal(hint.length, 4)
    assert.match(hint[0], /请对每个子代理做出以下其中一个决定，视情况而定/)
    assert.match(hint[1], /^A\) /)
    assert.match(hint[2], /^B\) /)
    assert.match(hint[3], /^C\) /)
  }
  for (const hint of [en, enCollab]) {
    assert.equal(hint.length, 4)
    assert.match(hint[0], /^Choose one of the following decisions for each subagent above as the situation requires/)
    assert.match(hint[1], /^A\) /)
  }
  assert.equal(zh[0].includes('本回合已硬禁止调用 todo_write'), true)
  assert.equal(zh[1].includes('严禁调用任何工具'), true)
  assert.equal(zhCollab[0].includes('纯巡检回合已禁止调用 todo_write'), true)
  assert.equal(zhCollab[1].includes('严禁调用任何工具'), false)
  assert.equal(zhCollab[1].includes('未委派的独立协同工作'), true)
  assert.equal(en[1].includes('call NO tools'), true)
  assert.equal(enCollab[1].includes('call NO tools'), false)
  assert.equal(enCollab[1].includes('unassigned collaborative work'), true)
  assert.notDeepEqual(zh, zhCollab)
  assert.notDeepEqual(en, enCollab)
})

test('composeNotice switches to the collaboration hint only when collaborative is true', () => {
  const zhDefault = composeNotice([row()], { now: NOW, index: 1, max: 3, locale: 'zh' })
  const zhCollab = composeNotice([row()], { now: NOW, index: 1, max: 3, locale: 'zh', collaborative: true })
  assert.equal(zhDefault.includes(noticeHintFor('zh').join('\n')), true)
  assert.equal(zhCollab.includes(noticeHintFor('zh', { collaborative: true }).join('\n')), true)
  assert.equal(zhCollab.includes('严禁调用任何工具'), false)
  const enDefault = composeNotice([row()], { now: NOW, index: 1, max: 3, locale: 'en' })
  const enCollab = composeNotice([row()], { now: NOW, index: 1, max: 3, locale: 'en', collaborative: true })
  assert.equal(enDefault.includes(noticeHintFor('en').join('\n')), true)
  assert.equal(enCollab.includes(noticeHintFor('en', { collaborative: true }).join('\n')), true)
  assert.equal(enCollab.includes('call NO tools'), false)
})

test('createSupervisor renders the collaboration hint only when config.collaborative is true', async () => {
  const collab = harness({ config: { collaborative: true } })
  collab.add('c1')
  collab.events.set('c1', [call(1, 'read', { path: 'a' })])
  collab.advance(600_000)
  await collab.sup.tick()
  assert.equal(collab.deliveries.length, 1)
  assert.equal(collab.deliveries[0].meta.composeMeta.collaborative, true)
  assert.equal(collab.deliveries[0].text.includes(noticeHintFor('zh', { collaborative: true }).join('\n')), true)
  assert.equal(collab.deliveries[0].text.includes('严禁调用任何工具'), false)

  const plain = harness()
  plain.add('c1')
  plain.events.set('c1', [call(1, 'read', { path: 'a' })])
  plain.advance(600_000)
  await plain.sup.tick()
  assert.equal(plain.deliveries.length, 1)
  assert.equal(plain.deliveries[0].meta.composeMeta.collaborative, false)
  assert.equal(plain.deliveries[0].text.includes(noticeHintFor('zh').join('\n')), true)
  assert.equal(plain.deliveries[0].text.includes('严禁调用任何工具'), true)
})

test('composeNotice warns about a loop and marks a child with no new activity', () => {
  const text = composeNotice([row({ repeated: 4, newEvents: 0 })], { now: NOW, index: 1, max: 3 })
  assert.equal(text.includes('检测到同一工具调用连续重复 4 次，可能原地打转'), true)
  assert.equal(text.includes('（自上次巡检无新活动）'), true)

  const quiet = composeNotice([row({ repeated: 2, newEvents: 0 })], { now: NOW, index: 1, max: 3 })
  assert.equal(quiet.includes('可能原地打转'), false)
  assert.equal(quiet.includes('（自上次巡检无新活动）'), true)
})

test('composeNotice stays under maxChars by shortening text first, then dropping children', () => {
  const rows = [row({ childId: 'c1' }), row({ childId: 'c2' }), row({ childId: 'c3' })]
  for (const item of rows) item.lastText = 'y'.repeat(300)

  const text = composeNotice(rows, { now: NOW, index: 1, max: 3, maxChars: 280 })
  assert.equal(text.length <= 280, true)
  assert.match(text, /另有 \d+ 个子代理未列出/)
})

test('composeNotice keeps every child when only the summaries need shortening', () => {
  const rows = [row({ childId: 'c1' }), row({ childId: 'c2' })]
  for (const item of rows) item.lastText = 'z'.repeat(300)

  const text = composeNotice(rows, { now: NOW, index: 1, max: 3, maxChars: 850 })
  assert.equal(text.length <= 850, true)
  assert.equal(text.includes('c1'), true)
  assert.equal(text.includes('c2'), true)
  assert.equal(text.includes('另有 1 个子代理未列出'), false)
  assert.equal(text.includes('最后输出：'), true)
})

test('composeNotice trims display-only siblings before the trigger', () => {
  const rows = [
    row({ childId: 'sibling-1', kind: 'sibling', label: 'x'.repeat(300) }),
    row({ childId: 'trigger', kind: 'running', lastText: 'x'.repeat(300) }),
    row({ childId: 'sibling-2', kind: 'sibling', label: 'x'.repeat(300) }),
  ]
  const text = composeNotice(rows, { now: NOW, maxChars: 540 })

  assert.ok(text.length <= 540)
  assert.match(text, /子代理 trigger/)
  assert.match(text, /另有 2 个子代理未列出/)
  assert.doesNotMatch(text, /sibling-[12]/)
})

test('composeNotice hard-caps even a tiny maxChars', () => {
  const text = composeNotice([row()], { now: NOW, index: 1, max: 3, maxChars: 10 })
  assert.equal(text.length, 10)
})

// ---------------------------------------------------------------------------
// createSupervisor
// ---------------------------------------------------------------------------

function harness({ config: configOverrides = {} } = {}) {
  let clock = 1_000_000
  const config = {
    enabled: true,
    intervalSeconds: 600,
    maxNoticesPerChild: 3,
    unlimited: false,
    notifyOnNoProgress: false,
    repeatThreshold: 3,
    noticeMaxChars: 2000,
    ...configOverrides,
  }
  const events = new Map()
  const aliveChildren = new Set()
  const aliveParents = new Set()
  const pending = new Set()
  const deliveries = []
  const warnings = []

  const opts = {
    config,
    now: () => clock,
    isParentAlive: (parentId) => aliveParents.has(parentId),
    isChildAlive: (childId) => aliveChildren.has(childId),
    readEvents: (childId) => events.get(childId) ?? [],
    hasPendingNotice: (parentId) => pending.has(parentId),
    deliver: async (parentId, text, childIds, meta) => {
      deliveries.push({ parentId, text, childIds: [...childIds], meta })
      return 'queued'
    },
    logger: { info() {}, warn: (message) => warnings.push(message) },
  }

  const sup = createSupervisor(opts)

  const add = (childId, parentId = 'p1', label = 'task', startedAt = clock) => {
    aliveParents.add(parentId)
    aliveChildren.add(childId)
    sup.track({ childId, parentId, label, startedAt })
  }

  return {
    sup,
    config,
    opts,
    events,
    aliveChildren,
    aliveParents,
    pending,
    deliveries,
    warnings,
    at: () => clock,
    advance: (ms) => {
      clock += ms
    },
    setClock: (value) => {
      clock = value
    },
    add,
  }
}

test('correction suppresses an old loop without spending budget, but new failures still trigger', async () => {
  const h = harness()
  h.add('c1')
  const log = [1, 2, 3].map(seq => call(seq, 'read', { path: 'a' }))
  h.events.set('c1', log)
  assert.equal(h.sup.noteCorrection('c1', 3), true)
  for (let i = 0; i < 2; i++) {
    h.advance(600_000)
    await h.sup.tick()
  }
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.sup.exportCursor('c1').noticesSent, 0)
  log.push(...[4, 5, 6].map(seq => E(seq, 'tool/error', { name: 'read' })))
  h.advance(600_000)
  await h.sup.tick()
  assert.equal(h.deliveries[0].meta.rows[0].semantic.status, 'error_loop')
  assert.equal(h.sup.noteCorrection('c1', 6), true)
  log.push(E(7, 'tool/error', { name: 'read' }))
  h.advance(600_000)
  await h.sup.tick()
  assert.equal(h.deliveries[1].meta.rows[0].semantic.status, 'error_loop')
})

test('a corrected worker gets a progress window but can still stall', async () => {
  const h = harness({ config: { notifyOnNoProgress: true } })
  h.add('c1')
  h.sup.noteCorrection('c1', 1)
  h.advance(600_000)
  h.events.set('c1', [E(2, 'step/start', {}, h.at())])
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)
  h.advance(600_000)
  await h.sup.tick()
  assert.equal(h.deliveries[0].meta.rows[0].semantic.status, 'stalled')
})

test('new violations bypass grace and a new run never inherits a correction', async () => {
  const h = harness()
  h.add('c1')
  const track = runId => h.sup.track({ childId: 'c1', parentId: 'p1', runId, readOnly: true })
  track('one')
  assert.equal(h.sup.noteCorrection('c1', NaN), false)
  h.sup.noteCorrection('c1', 1)
  h.events.set('c1', [call(1, 'write', { path: 'a' }), call(2, 'write', { path: 'b' })])
  h.advance(600_000)
  await h.sup.tick()
  assert.equal(h.deliveries[0].meta.rows[0].semantic.status, 'scope_drift')
  h.sup.noteCorrection('c1', 2)
  track('two')
  h.advance(600_000)
  await h.sup.tick()
  assert.equal(h.deliveries[1].meta.rows[0].semantic.status, 'scope_drift')
})

test('SUPERVISE_SOURCE_KIND is the dedupe key the wiring will use', () => {
  assert.equal(SUPERVISE_SOURCE_KIND, 'orchestrator-supervision')
})

test('createSupervisor defaults to a 600 second (10 minute) interval', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])

  h.advance(10 * 60_000 - 1_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.sup.size(), 1)

  h.advance(1_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.deliveries[0].childIds[0], 'c1')
  assert.match(h.deliveries[0].text, /第 1\/3 次/)
})

test('createSupervisor does not notify before the deadline', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])

  h.advance(60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)
})

test('a finished child is forgotten without a notice', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])
  h.aliveChildren.delete('c1')

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.sup.size(), 0)
})

test('a vanished parent discards every child registered under it', async () => {
  const h = harness()
  h.add('c1', 'p1')
  h.add('c2', 'p1')
  h.aliveParents.delete('p1')

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.sup.size(), 0)
})

test('several due children of one parent merge into one deliver call', async () => {
  const h = harness()
  h.add('c1', 'p1', 'first')
  h.add('c2', 'p1', 'second')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])
  h.events.set('c2', [call(1, 'grep', { pattern: 'b' })])

  h.advance(10 * 60_000)
  await h.sup.tick()

  assert.equal(h.deliveries.length, 1)
  assert.deepEqual(h.deliveries[0].childIds, ['c1', 'c2'])
  assert.equal(h.deliveries[0].text.includes('c1'), true)
  assert.equal(h.deliveries[0].text.includes('c2'), true)
  assert.match(h.deliveries[0].text, /第 1\/3 次/)
})

test('staggered siblings share the notice and next deadline without spending sibling budget', async () => {
  const h = harness({ config: { intervalSeconds: 60, maxNoticesPerChild: 1 } })
  h.setClock(0)
  h.add('a', 'p1', 'first')
  h.events.set('a', [call(1, 'read', { path: 'a' })])
  h.setClock(3_000)
  h.add('b', 'p1', 'second')
  h.events.set('b', [call(1, 'grep', { pattern: 'b' }, 3_001)])

  h.setClock(60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
  const first = h.deliveries[0]
  assert.deepEqual(first.childIds, ['a', 'b'])
  assert.deepEqual(first.meta.rows.map(({ childId, kind }) => [childId, kind]), [
    ['a', 'running'], ['b', 'sibling'],
  ])
  assert.match(first.text, /子代理 a（仍在运行/)
  assert.match(first.text, /子代理 b（同行在跑，暂未到下一次巡检点）/)

  h.setClock(65_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)

  h.setClock(120_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 2)
  const second = h.deliveries[1]
  assert.deepEqual(second.childIds, ['b', 'a'])
  assert.match(second.text, /第 1\/1 次/)
  assert.match(second.text, /子代理 a（同行在跑，巡检预算已用完）/)
  assert.equal(second.meta.rows[0].toolCalls, 1, 'the sibling cursor was not advanced by mere display')
})

test('an active supervision turn delays the whole parent without spending budget', async () => {
  const h = harness({ config: { intervalSeconds: 60, maxNoticesPerChild: 1 } })
  let active = true
  h.opts.hasActiveSupervisionTurn = (parentId) => parentId === 'p1' && active
  h.add('a', 'p1', 'first', 0)
  h.add('b', 'p1', 'second', 3_000)
  h.events.set('a', [call(1, 'read', { path: 'a' })])
  h.events.set('b', [call(1, 'grep', { pattern: 'b' }, 3_001)])

  await h.sup.tick(60_000)
  assert.equal(h.deliveries.length, 0)
  active = false
  await h.sup.tick(65_000)
  assert.equal(h.deliveries.length, 0, 'the later sibling must not bypass the deferral')

  await h.sup.tick(120_000)
  assert.equal(h.deliveries.length, 1)
  assert.deepEqual(h.deliveries[0].childIds, ['a', 'b'])
  assert.match(h.deliveries[0].text, /第 1\/1 次/)
  assert.deepEqual(h.deliveries[0].meta.rows.map(({ kind, toolCalls }) => [kind, toolCalls]), [
    ['running', 1], ['running', 1],
  ])
})

test('a notice includes quiet running siblings but excludes settled siblings', async () => {
  const h = harness({ config: { intervalSeconds: 60 } })
  h.add('trigger', 'p1', 'working', 0)
  h.add('quiet', 'p1', 'waiting', 0)
  h.add('finished', 'p1', 'settled', 0)
  h.sup.forget('finished')
  h.events.set('trigger', [call(1, 'read', { path: 'a' })])

  await h.sup.tick(59_000)
  assert.equal(h.deliveries.length, 0)
  await h.sup.tick(60_000)
  assert.equal(h.deliveries.length, 1)
  const { text, childIds } = h.deliveries[0]
  assert.deepEqual(childIds, ['trigger', 'quiet'])
  assert.match(text, /子代理 quiet（同行在跑，本周期暂无新增工具调用）/)
  assert.match(text, /以上子代理均仍在运行/)
  assert.doesNotMatch(text, /finished/)
})

test('the per-child notice budget stops at three but keeps the child registered', async () => {
  const h = harness({ config: { notifyOnNoProgress: true } })
  h.add('c1')
  h.events.set('c1', [])

  for (let i = 0; i < 3; i += 1) {
    h.advance(10 * 60_000)
    await h.sup.tick()
  }
  assert.equal(h.deliveries.length, 3)
  assert.equal(h.sup.size(), 1)

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 3)
  // The spent budget must not forget the child: raising it mid-run has to resume
  // supervision of the worker that is still running.
  assert.equal(h.sup.size(), 1)

  h.config.maxNoticesPerChild = 5
  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 4)
  assert.match(h.deliveries[3].text, /第 4\/5 次/)
})

test('no new activity does not notify but still advances the deadline', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [])

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.sup.size(), 1)

  // New activity right now would be due if the deadline had not moved.
  h.events.set('c1', [call(1, 'read', { path: 'a' })])
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
})

test('a live loop notifies even when there are no new events', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [
    call(1, 'read', { path: 'a' }),
    call(2, 'read', { path: 'a' }),
    call(3, 'read', { path: 'a' }),
  ])

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.deliveries[0].text.includes('可能原地打转'), true)

  // lastSeq is now 3, so the second tick has no new events but still sees the loop.
  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 2)
  assert.equal(h.deliveries[1].text.includes('检测到同一工具调用连续重复 3 次'), true)
  assert.equal(h.deliveries[1].text.includes('（自上次巡检无新活动）'), true)
})

test('an already pending notice skips the parent without spending budget', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])
  h.pending.add('p1')

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.sup.size(), 1)

  // The skipped deadline moved one interval, so the same instant is not retried.
  h.pending.delete('p1')
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
  assert.match(h.deliveries[0].text, /第 1\/3 次/)
})

test("deliver returning 'parent-gone' drops every registration of that parent", async () => {
  const h = harness()
  let attempts = 0
  h.opts.deliver = async () => {
    attempts += 1
    return 'parent-gone'
  }
  h.add('c1', 'p1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(attempts, 1)
  assert.equal(h.sup.size(), 0)
})

test("deliver returning 'already-pending' skips the batch without spending budget", async () => {
  const h = harness()
  let attempts = 0
  h.opts.deliver = async (parentId, text) => {
    attempts += 1
    h.deliveries.push({ parentId, text })
    return 'already-pending'
  }
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(attempts, 1)
  assert.equal(h.sup.size(), 1)

  await h.sup.tick()
  assert.equal(attempts, 1)

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(attempts, 2)
  assert.match(h.deliveries[1].text, /第 1\/3 次/)
})

test('a throwing deliver is logged, spends no budget and retries next interval', async () => {
  const h = harness()
  let attempts = 0
  h.opts.deliver = async (parentId, text) => {
    attempts += 1
    if (attempts === 1) throw new Error('deliver blew up')
    h.deliveries.push({ parentId, text })
    return 'queued'
  }
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(attempts, 1)
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.sup.size(), 1)
  assert.equal(h.warnings.some((message) => message.includes('deliver blew up')), true)

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(attempts, 2)
  assert.equal(h.deliveries.length, 1)
  assert.match(h.deliveries[0].text, /第 1\/3 次/)
})

test('readEvents throwing only skips that one child', async () => {
  const h = harness()
  h.add('bad', 'p1')
  h.add('good', 'p1')
  h.events.set('good', [call(1, 'read', { path: 'a' })])
  h.opts.readEvents = (childId) => {
    if (childId === 'bad') throw new Error('cannot read bad')
    return h.events.get(childId) ?? []
  }

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
  assert.deepEqual(h.deliveries[0].childIds, ['good'])
  assert.equal(h.sup.size(), 2)
  assert.equal(h.warnings.some((message) => message.includes('cannot read bad')), true)
})

test('enabled=false does nothing at all, then resumes when re-enabled', async () => {
  const h = harness({ config: { enabled: false } })
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])

  h.advance(20 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.sup.size(), 1)

  h.config.enabled = true
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
})

test('shrinking the interval from 600 to 30 seconds applies on the very next tick', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])

  h.advance(60_000)
  h.config.intervalSeconds = 30
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
  assert.match(h.deliveries[0].text, /第 1\/3 次/)
})

test('the shortest allowed interval, 10 seconds, is honoured', async () => {
  const h = harness({ config: { intervalSeconds: 10 } })
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])

  h.advance(9_999)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)

  h.advance(1)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
})

test('growing the interval in config delays the next notice', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])

  h.advance(60_000)
  h.config.intervalSeconds = 1200
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)

  h.advance(19 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
})

test('a higher repeatThreshold suppresses the loop warning', async () => {
  const h = harness({ config: { repeatThreshold: 5 } })
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' }), call(2, 'read', { path: 'a' }), call(3, 'read', { path: 'a' })])

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.deliveries[0].text.includes('可能原地打转'), false)
})

test('maxNoticesPerChild=0 turns supervision off but keeps the registry', async () => {
  const h = harness({ config: { notifyOnNoProgress: true, maxNoticesPerChild: 0 } })
  h.add('c1')
  h.events.set('c1', [])

  for (let i = 0; i < 4; i += 1) {
    h.advance(10 * 60_000)
    await h.sup.tick()
  }
  assert.equal(h.deliveries.length, 0, 'a zero budget sends nothing')
  assert.equal(h.sup.size(), 1, 'the running child stays registered')

  // Raising the budget mid-run resumes supervision of that same child at once: the
  // deadline was left in the past, so no extra interval has to elapse.
  h.config.maxNoticesPerChild = 2
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
  assert.match(h.deliveries[0].text, /第 1\/2 次/)

  // And turning the unlimited switch on resumes it too, without a denominator.
  h.config.maxNoticesPerChild = 0
  h.config.unlimited = true
  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 2)
  assert.match(h.deliveries[1].text, /第 2 次/)
})

test('unlimited ignores the notice cap and keeps reporting until the child ends', async () => {
  const h = harness({ config: { unlimited: true, maxNoticesPerChild: 3 } })
  h.add('c1')
  h.events.set('c1', [])

  // notifyOnNoProgress stays false: unlimited alone must keep the notices coming.
  for (let i = 0; i < 6; i += 1) {
    h.advance(10 * 60_000)
    await h.sup.tick()
  }
  assert.equal(h.deliveries.length, 6)
  assert.equal(h.sup.size(), 1)
  assert.match(h.deliveries[0].text, /第 1 次/)
  assert.match(h.deliveries[5].text, /第 6 次/)
  assert.equal(h.deliveries[5].text.includes('/3'), false, 'no denominator when unlimited')
  assert.match(h.deliveries[5].text, /自上次巡检无新活动/)

  // A child that stops is forgotten, which is what ends an unlimited run.
  h.aliveChildren.delete('c1')
  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 6)
  assert.equal(h.sup.size(), 0)
})

test('unlimited overrides a zero budget', async () => {
  const h = harness({ config: { unlimited: true, maxNoticesPerChild: 0 } })
  h.add('c1')
  h.events.set('c1', [])

  for (let i = 0; i < 3; i += 1) {
    h.advance(10 * 60_000)
    await h.sup.tick()
  }
  assert.equal(h.deliveries.length, 3)
  assert.match(h.deliveries[2].text, /第 3 次/)
})

test('turning unlimited off restores the per-child budget', async () => {
  const h = harness({ config: { unlimited: true, maxNoticesPerChild: 2 } })
  h.add('c1')
  h.events.set('c1', [])

  for (let i = 0; i < 3; i += 1) {
    h.advance(10 * 60_000)
    await h.sup.tick()
  }
  assert.equal(h.deliveries.length, 3)

  h.config.unlimited = false
  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 3, 'the spent budget now applies again')
  assert.equal(h.sup.size(), 1, 'and the child is still registered')
})

test('two overlapping ticks produce only one notice', async () => {
  const h = harness()
  h.add('c1')
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  h.opts.readEvents = async () => {
    await gate
    return [call(1, 'read', { path: 'a' })]
  }

  h.advance(10 * 60_000)
  const first = h.sup.tick()
  const second = h.sup.tick()
  release()
  await Promise.all([first, second])

  assert.equal(h.deliveries.length, 1)
})

test('re-tracking a child keeps the notices already spent', async () => {
  const h = harness({ config: { notifyOnNoProgress: true } })
  h.add('c1')
  h.events.set('c1', [])

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)

  h.sup.track({ childId: 'c1', parentId: 'p1', label: 'again', startedAt: h.at() })
  assert.equal(h.sup.size(), 1)

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 2)
  assert.match(h.deliveries[1].text, /第 2\/3 次/)
})

test('a resumed child starts with a fresh notice budget', async () => {
  // The interrupt that ended the first run is not the child's fault, and the cold resume
  // creates the worker again: its three notices are available again.
  const h = harness({ config: { notifyOnNoProgress: true } })
  h.add('c1')
  h.events.set('c1', [])
  for (let round = 1; round <= 2; round += 1) {
    h.advance(10 * 60_000)
    await h.sup.tick()
    assert.match(h.deliveries[round - 1].text, new RegExp(`第 ${round}/3 次`))
  }
  // The interrupt releases the registration, exactly as the settled receipt does.
  h.sup.forget('c1')
  assert.equal(h.sup.size(), 0)

  h.sup.track({ childId: 'c1', parentId: 'p1', label: 'resumed', startedAt: h.at(), resumed: true, sinceSeq: 0 })
  assert.equal(h.sup.size(), 1)
  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 3)
  assert.match(h.deliveries[2].text, /第 1\/3 次/)
})

test('a resumed child does not report its pre-interrupt history as new activity', async () => {
  const h = harness()
  h.add('c1')
  // Three turns before the interrupt, all summarised by the notice the user already read.
  h.events.set('c1', [call(1, 'read', { path: 'a' }), call(2, 'edit', { path: 'b' }), call(3, 'bash', { cmd: 'ls' })])
  h.sup.track({ childId: 'c1', parentId: 'p1', label: 'slow', startedAt: h.at(), resumed: true, sinceSeq: 3 })

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0, 'old events are not progress')
  assert.equal(h.sup.size(), 1, 'the child stays registered')

  // Real progress after the resume is reported once, as the first notice of the new run.
  h.events.get('c1').push(call(4, 'read', { path: 'c' }))
  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
  assert.match(h.deliveries[0].text, /第 1\/3 次/)
  assert.match(h.deliveries[0].text, /read/)
})

test('a resumed track without a baseline falls back to the previous mark', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' }), call(2, 'read', { path: 'b' })])
  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)

  // Same child, resumed, with no head mark available (an unreadable log): the mark the
  // last notice reached is the safest baseline, so the two old events are not re-sent.
  h.sup.track({ childId: 'c1', parentId: 'p1', label: 'slow', startedAt: h.at(), resumed: true })
  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
})

test('has reports whether a child is registered', () => {
  const h = harness()
  assert.equal(h.sup.has('c1'), false)
  h.add('c1')
  assert.equal(h.sup.has('c1'), true)
  h.sup.forget('c1')
  assert.equal(h.sup.has('c1'), false)
})

test('forget is idempotent and size reports the registry', () => {
  const h = harness()
  h.add('c1')
  h.add('c2')
  assert.equal(h.sup.size(), 2)

  h.sup.forget('c1')
  assert.equal(h.sup.size(), 1)
  assert.doesNotThrow(() => h.sup.forget('c1'))
  assert.equal(h.sup.size(), 1)

  h.sup.forget('c2')
  assert.equal(h.sup.size(), 0)
})

test('a throwing liveness callback does not reject the tick', async () => {
  const h = harness()
  h.add('c1')
  h.opts.isChildAlive = () => {
    throw new Error('liveness blew up')
  }

  h.advance(10 * 60_000)
  await assert.doesNotReject(h.sup.tick())
  assert.equal(h.sup.size(), 1)
  assert.equal(h.warnings.some((message) => message.includes('liveness blew up')), true)
})

// ---------------------------------------------------------------------------
// Hybrid event-driven supervision and inactive-child diagnosis
// ---------------------------------------------------------------------------

const reminderEvent = (seq, summary, time = seq) => E(seq, 'user/message', {
  message: {
    role: 'user',
    source: { kind: REPEAT_TOOL_REMINDER_SOURCE_KIND, form: 'notice', summary },
    content: [{ type: 'text', text: `Repeated tool call detected: ${summary}` }],
  },
}, time)

test('an inactive child with an error turn/end is diagnosed without a running notice', async () => {
  const h = harness()
  const inactive = []
  h.opts.onChildInactive = (entry, diagnosis) => { inactive.push({ entry, diagnosis }) }
  h.add('c1', 'p1', '失败任务')
  h.events.set('c1', [
    E(1, 'turn/start', { turn: 1 }),
    E(2, 'assistant/message', { message: '正在执行' }),
    E(3, 'turn/end', {
      turn: 1,
      reason: { kind: 'error', error: { code: 'PI_AI_ERROR', status: 503, message: 'upstream reset' } },
    }),
  ])

  h.aliveChildren.delete('c1')
  h.advance(10 * 60_000)
  await h.sup.tick()

  assert.equal(h.deliveries.length, 0, 'an inactive child must never appear in a running notice')
  assert.equal(h.sup.size(), 0)
  assert.equal(inactive.length, 1)
  assert.equal(inactive[0].entry.childId, 'c1')
  assert.equal(inactive[0].entry.parentId, 'p1')
  assert.deepEqual(inactive[0].diagnosis, {
    childId: 'c1',
    parentId: 'p1',
    runId: null,
    turnEnd: { kind: 'error', code: 'PI_AI_ERROR', status: 503, cancelCause: null, message: 'upstream reset' },
    lastSeq: 3,
  })
  assert.deepEqual(h.warnings, [])
})

test('an aborted tail still diagnoses when the callback throws and siblings keep scanning', async () => {
  const h = harness()
  const inactive = []
  h.add('bad', 'p1', 'bad')
  h.add('good', 'p1', 'good')
  h.sup.track({ childId: 'bad', parentId: 'p1', label: 'bad', runId: 'run-7', startedAt: h.at() })
  h.events.set('bad', [
    E(1, 'turn/start', { turn: 1 }),
    E(2, 'turn/end', { turn: 1, kind: 'aborted', cancelCause: 'parent', message: 'stopped by parent' }),
  ])
  h.events.set('good', [call(1, 'read', { path: 'a' })])
  h.opts.onChildInactive = (entry, diagnosis) => {
    inactive.push({ entry, diagnosis })
    throw new Error('diagnosis hook exploded')
  }

  h.aliveChildren.delete('bad')
  h.advance(10 * 60_000)
  await assert.doesNotReject(h.sup.tick())

  assert.equal(inactive.length, 1)
  assert.equal(inactive[0].diagnosis.runId, 'run-7')
  assert.deepEqual(inactive[0].diagnosis.turnEnd, {
    kind: 'aborted', code: null, status: null, cancelCause: 'parent', message: 'stopped by parent',
  })
  assert.equal(h.sup.has('bad'), false)
  assert.equal(h.sup.has('good'), true)
  assert.equal(h.deliveries.length, 1)
  assert.deepEqual(h.deliveries[0].childIds, ['good'])
  assert.equal(h.deliveries[0].text.includes('bad'), false)
  assert.equal(h.warnings.some((message) => message.includes('diagnosis hook exploded')), true)
})

test('completed tails and absent or unreadable logs exit inactive children silently', async () => {
  const h = harness()
  const inactive = []
  h.opts.onChildInactive = (...args) => { inactive.push(args) }
  h.add('done', 'p1', 'done')
  h.events.set('done', [E(1, 'turn/start'), E(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } })])
  h.add('broken', 'p1', 'broken')
  h.events.set('broken', [E(1, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'PI_AI_ERROR' } } })])
  const readEvents = h.opts.readEvents
  h.opts.readEvents = (childId) => {
    if (childId === 'broken') throw new Error('cannot read broken log')
    return readEvents(childId)
  }
  h.aliveChildren.delete('done')
  h.aliveChildren.delete('broken')

  h.advance(10 * 60_000)
  await assert.doesNotReject(h.sup.tick())
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.sup.size(), 0)
  assert.equal(inactive.length, 0)
  assert.equal(h.warnings.some((message) => message.includes('cannot read broken log')), true)

  const h2 = harness()
  const inactive2 = []
  h2.opts.onChildInactive = (...args) => { inactive2.push(args) }
  delete h2.opts.readEvents
  h2.add('c1')
  h2.aliveChildren.delete('c1')
  h2.advance(10 * 60_000)
  await assert.doesNotReject(h2.sup.tick())
  assert.equal(h2.sup.size(), 0)
  assert.equal(h2.deliveries.length, 0)
  assert.equal(inactive2.length, 0)
  assert.deepEqual(h2.warnings, [])
})

test('an unconsumed error event diagnoses an inactive child, while a consumed one stays quiet', async () => {
  const h = harness()
  const inactive = []
  h.opts.onChildInactive = (entry, diagnosis) => { inactive.push(diagnosis) }
  h.add('fresh')
  h.events.set('fresh', [
    E(1, 'turn/start', { turn: 1 }),
    E(2, 'tool/error', { name: 'read', message: 'connection lost' }),
  ])
  h.aliveChildren.delete('fresh')

  h.advance(10 * 60_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.sup.size(), 0)
  assert.equal(inactive.length, 1)
  assert.deepEqual(inactive[0], { childId: 'fresh', parentId: 'p1', runId: null, turnEnd: null, lastSeq: 2 })

  const h2 = harness()
  const inactive2 = []
  h2.opts.onChildInactive = (entry, diagnosis) => { inactive2.push(diagnosis) }
  h2.add('seen')
  h2.events.set('seen', [
    E(1, 'turn/start'),
    E(2, 'tool/error', { name: 'read' }),
    E(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ])
  h2.advance(10 * 60_000)
  await h2.sup.tick()
  assert.equal(h2.deliveries.length, 1)
  assert.equal(h2.sup.exportCursor('seen').lastSeq, 3)
  h2.aliveChildren.delete('seen')
  h2.advance(10 * 60_000)
  await h2.sup.tick()
  assert.equal(inactive2.length, 0)
  assert.equal(h2.deliveries.length, 1)
  assert.equal(h2.sup.size(), 0)
})

test('notifySignal records the latest signal on the managed entry with its arrival time', async () => {
  const h = harness()
  const recorded = []
  h.opts.onChildInactive = (entry) => { recorded.push(entry.pendingSignal) }
  h.add('c1')
  h.events.set('c1', [
    reminderEvent(1, 'read × 3'),
    E(2, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'boom' } } }),
  ])
  h.advance(5_000)
  const signal = { kind: 'projection-change', projection: 'subagentTiming', urgent: false }
  assert.equal(h.sup.notifySignal('c1', signal), true)
  assert.equal(h.sup.exportCursor('c1').nextDueAt, 1_600_000, 'a non-urgent signal leaves the timer alone')
  h.aliveChildren.delete('c1')
  await h.sup.inspectNow('c1')
  assert.deepEqual(recorded, [{ ...signal, at: h.at() }])
})

test('notifySignal makes a host repeat reminder due at once for the next inspectNow', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [E(1, 'turn/start', { turn: 1 }), reminderEvent(2, 'read × 3')])
  h.advance(5_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0)

  assert.equal(h.sup.notifySignal('c1', { kind: REPEAT_TOOL_REMINDER_SOURCE_KIND, summary: 'read × 3' }), true)
  assert.equal(h.sup.exportCursor('c1').nextDueAt, h.at())
  await h.sup.inspectNow('c1')

  assert.equal(h.deliveries.length, 1)
  assert.deepEqual(h.deliveries[0].childIds, ['c1'])
  assert.match(h.deliveries[0].text, /语义诊断：\[原地打转\] 宿主重复工具调用提醒已触发（read × 3）/)
  assert.equal(h.deliveries[0].text.includes('检测到同一工具调用连续重复'), false)
  assert.equal(h.sup.exportCursor('c1').noticesSent, 1)
  assert.equal(h.sup.exportCursor('c1').nextDueAt, h.at() + 600_000)

  // The ordinary timer tick consumes the same advanced deadline without inspectNow.
  const h2 = harness()
  h2.add('c2')
  h2.events.set('c2', [reminderEvent(1, 'grep × 4')])
  h2.advance(5_000)
  assert.equal(h2.sup.notifySignal('c2', { kind: REPEAT_TOOL_REMINDER_SOURCE_KIND, summary: 'grep × 4' }), true)
  await h2.sup.tick()
  assert.equal(h2.deliveries.length, 1)
  assert.deepEqual(h2.deliveries[0].childIds, ['c2'])
  assert.match(h2.deliveries[0].text, /宿主重复工具调用提醒已触发（grep × 4）/)
})

test('inspectNow accepts an inline repeat signal and expedites only that managed child', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [reminderEvent(1, 'grep × 4')])
  h.advance(1_000)
  await h.sup.inspectNow('c1', { kind: REPEAT_TOOL_REMINDER_SOURCE_KIND, summary: 'grep × 4' })
  assert.equal(h.deliveries.length, 1)
  assert.match(h.deliveries[0].text, /宿主重复工具调用提醒已触发（grep × 4）/)

  const h2 = harness()
  h2.add('c2')
  h2.events.set('c2', [reminderEvent(1, 'bash × 5')])
  h2.advance(1_000)
  await h2.sup.inspectNow('c2', { signal: { urgent: true, kind: REPEAT_TOOL_REMINDER_SOURCE_KIND } })
  assert.equal(h2.deliveries.length, 1)
  assert.match(h2.deliveries[0].text, /宿主重复工具调用提醒已触发（bash × 5）/)
})

test('urgent signals are due immediately while non-urgent signals keep the cadence', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])
  h.advance(1_000)
  assert.equal(h.sup.notifySignal('c1', { kind: 'projection-changed', projection: 'subagentTiming' }), true)
  assert.equal(h.sup.exportCursor('c1').nextDueAt, 1_600_000)
  await h.sup.inspectNow('c1')
  assert.equal(h.deliveries.length, 0)

  assert.equal(h.sup.notifySignal('c1', { urgent: true, kind: 'projection-changed' }), true)
  assert.equal(h.sup.exportCursor('c1').nextDueAt, h.at())
  await h.sup.inspectNow('c1')
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.deliveries[0].meta.rows[0].semantic.status, 'advancing')

  // A longer interval configured before the signal arrives cannot postpone an urgent inspection.
  const shifted = harness({ config: { intervalSeconds: 300 } })
  shifted.add('c1')
  shifted.events.set('c1', [call(1, 'read', { path: 'a' })])
  shifted.config.intervalSeconds = 1200
  shifted.advance(1_000)
  assert.equal(shifted.sup.notifySignal('c1', { urgent: true }), true)
  await shifted.sup.inspectNow('c1')
  assert.equal(shifted.deliveries.length, 1)
  assert.equal(shifted.sup.exportCursor('c1').nextDueAt, shifted.at() + 1_200_000)
})

test('an urgent signal still obeys the notice budget and parent pending dedupe', async () => {
  const capped = harness({ config: { maxNoticesPerChild: 1 } })
  capped.add('c1')
  const log = [call(1, 'read', { path: 'a' })]
  capped.events.set('c1', log)
  capped.advance(10 * 60_000)
  await capped.sup.tick()
  assert.equal(capped.deliveries.length, 1)

  log.push(call(2, 'read', { path: 'b' }))
  capped.advance(1_000)
  assert.equal(capped.sup.notifySignal('c1', { urgent: true }), true)
  await capped.sup.inspectNow('c1')
  assert.equal(capped.deliveries.length, 1, 'a spent budget still refuses the urgent notice')
  assert.equal(capped.sup.exportCursor('c1').noticesSent, 1)
  assert.equal(capped.sup.size(), 1)

  const blocked = harness({ config: { intervalSeconds: 60 } })
  blocked.add('c1')
  blocked.events.set('c1', [call(1, 'read', { path: 'a' })])
  blocked.pending.add('p1')
  blocked.advance(1_000)
  assert.equal(blocked.sup.notifySignal('c1', { kind: REPEAT_TOOL_REMINDER_SOURCE_KIND, summary: 'read × 3' }), true)
  await blocked.sup.inspectNow('c1')
  assert.equal(blocked.deliveries.length, 0)
  assert.equal(blocked.sup.exportCursor('c1').noticesSent, 0)
  assert.ok(blocked.sup.exportCursor('c1').nextDueAt > blocked.at(), 'the deferred batch waits for the next interval')

  blocked.pending.delete('p1')
  assert.equal(blocked.sup.notifySignal('c1', { urgent: true }), true)
  await blocked.sup.inspectNow('c1')
  assert.equal(blocked.deliveries.length, 1)
  assert.equal(blocked.sup.exportCursor('c1').noticesSent, 1)
})

test('an urgent signal never bypasses enabled=false and is delivered once re-enabled', async () => {
  const h = harness({ config: { enabled: false } })
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' }), reminderEvent(2, 'read × 3')])
  h.advance(1_000)
  assert.equal(h.sup.notifySignal('c1', { urgent: true, kind: REPEAT_TOOL_REMINDER_SOURCE_KIND }), true)
  assert.equal(h.sup.exportCursor('c1').nextDueAt, h.at())
  await h.sup.inspectNow('c1')
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.sup.exportCursor('c1').noticesSent, 0)
  assert.equal(h.sup.has('c1'), true, 'a disabled registration stays addressable')

  h.config.enabled = true
  await h.sup.inspectNow('c1')
  assert.equal(h.deliveries.length, 1)
  assert.match(h.deliveries[0].text, /宿主重复工具调用提醒已触发（read × 3）/)
  assert.equal(h.sup.exportCursor('c1').noticesSent, 1)
})

test('notifySignal ignores unmanaged children without side effects', async () => {
  const h = harness()
  assert.equal(h.sup.notifySignal('ghost', { kind: REPEAT_TOOL_REMINDER_SOURCE_KIND, summary: 'read × 3', urgent: true }), false)
  assert.equal(h.sup.notifySignal(undefined, { urgent: true }), false)
  assert.equal(h.sup.notifySignal(null), false)
  assert.equal(h.sup.size(), 0)
  assert.equal(h.sup.has('ghost'), false)
  h.advance(1_000)
  await h.sup.inspectNow('ghost', { urgent: true })
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.warnings.length, 0)

  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])
  assert.equal(h.sup.notifySignal('ghost', { urgent: true }), false)
  await h.sup.inspectNow('ghost', { urgent: true })
  assert.equal(h.deliveries.length, 0)
  assert.equal(h.sup.has('ghost'), false)
  assert.equal(h.sup.exportCursor('c1').nextDueAt, h.at() + 600_000)
})

test('inspectNow waits for an in-flight tick and shares the serial scan queue', async () => {
  const h = harness()
  h.add('c1')
  h.events.set('c1', [call(1, 'read', { path: 'a' })])
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let calls = 0
  let active = 0
  let peak = 0
  h.opts.isParentAlive = async () => {
    calls += 1
    active += 1
    peak = Math.max(peak, active)
    try {
      if (calls === 1) await gate
      return true
    } finally {
      active -= 1
    }
  }
  h.advance(10 * 60_000)

  const first = h.sup.tick()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(calls, 1)
  h.events.get('c1').push(call(2, 'read', { path: 'b' }))
  assert.equal(h.sup.notifySignal('c1', { urgent: true }), true)
  const inspected = h.sup.inspectNow('c1')
  const overlapping = h.sup.tick()
  release()
  await Promise.all([first, inspected, overlapping])

  assert.equal(calls, 2, 'the queued inspection ran after the in-flight scan finished')
  assert.equal(peak, 1, 'two scans never overlapped')
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.sup.exportCursor('c1').noticesSent, 1)
})
