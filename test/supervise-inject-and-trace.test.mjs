import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createSupervisor,
  MIN_STALLED_AFTER_MS,
  DELIVERY_GRACE_MS,
  TOOL_TRACE_LIMIT,
  LAST_TEXT_MAX,
} from '../lib/supervise.js'
import { readConfig } from '../lib/supervision-log.js'

const E = (seq, type, data = {}, time = seq) => ({ seq, type, data, time })
const call = (seq, name, args, time = seq) => E(seq, 'tool/call', { name, arguments: args }, time)

function harness({ config: configOverrides = {}, options = {} } = {}) {
  let clock = 1_000_000
  const config = {
    enabled: true,
    intervalSeconds: 600,
    maxNoticesPerChild: 5,
    unlimited: false,
    notifyOnNoProgress: true,
    repeatThreshold: 3,
    noticeMaxChars: 2000,
    ...configOverrides,
  }
  const events = new Map()
  const aliveChildren = new Set()
  const aliveParents = new Set()
  const deliveries = []
  const warnings = []

  const sup = createSupervisor({
    config,
    now: () => clock,
    isParentAlive: (parentId) => aliveParents.has(parentId),
    isChildAlive: (childId) => aliveChildren.has(childId),
    readEvents: (childId) => events.get(childId) ?? [],
    hasPendingNotice: () => false,
    deliver: async (parentId, text, childIds, meta) => {
      deliveries.push({ parentId, text, childIds: [...childIds], meta })
      return 'queued'
    },
    logger: { info() {}, warn: (message) => warnings.push(message) },
    ...options,
  })

  return {
    sup,
    config,
    events,
    deliveries,
    warnings,
    at: () => clock,
    advance: (ms) => { clock += ms },
    push: (childId, event) => {
      const list = events.get(childId) ?? []
      list.push(event)
      events.set(childId, list)
    },
    add: (childId, parentId = 'p1') => {
      aliveParents.add(parentId)
      aliveChildren.add(childId)
      sup.track({ childId, parentId, startedAt: clock })
    },
  }
}

test('constants and readConfig passthrough expose R4 knobs without altering default keys', () => {
  assert.equal(LAST_TEXT_MAX, 150)
  assert.equal(TOOL_TRACE_LIMIT, 7)
  assert.equal(MIN_STALLED_AFTER_MS, 180_000)
  assert.ok(DELIVERY_GRACE_MS >= 60_000 && DELIVERY_GRACE_MS <= 90_000)
  assert.equal(DELIVERY_GRACE_MS, 75_000)
  assert.deepEqual(Object.keys(readConfig({})).sort(), [
    'enabled', 'intervalSeconds', 'maxNoticesPerChild', 'noticeMaxChars',
    'notifyOnNoProgress', 'repeatThreshold', 'unlimited',
  ])
  const custom = readConfig({ intervalSeconds: 30, stalledAfterMs: 12_000, deliveryGraceMs: 0 })
  assert.equal(custom.stalledAfterMs, 12_000)
  assert.equal(custom.deliveryGraceMs, 0)
})

test('fixed-interval supervision keeps exact cadence without exponential backoff or health skip', async () => {
  const h = harness({ config: { intervalSeconds: 30, deliveryGraceMs: 0 } })
  h.add('c1')
  h.push('c1', E(1, 'turn/start', {}, h.at()))
  for (let cycle = 1; cycle <= 3; cycle += 1) {
    h.advance(29_999)
    await h.sup.tick()
    assert.equal(h.deliveries.length, cycle - 1, `not due before exact interval at cycle ${cycle}`)
    h.advance(1)
    await h.sup.tick()
    assert.equal(h.deliveries.length, cycle, `delivers on fixed interval boundary at cycle ${cycle}`)
    h.push('c1', E(cycle * 10, 'assistant/message', { text: `第 ${cycle} 段推进说明` }, h.at()))
  }
  assert.deepEqual(h.warnings, [])
})

test('stalledAfterMs uses max(intervalMs, 180s) floor by default and honors explicit override', async () => {
  const floored = harness({ config: { intervalSeconds: 10, deliveryGraceMs: 0 } })
  floored.add('c1')
  floored.push('c1', E(1, 'turn/start', {}, floored.at()))
  floored.advance(10_000)
  await floored.sup.tick()
  assert.equal(floored.deliveries.length, 1)
  assert.notEqual(floored.deliveries[0].meta.rows[0].semantic.status, 'stalled', '10s interval still respects 180s stalled floor')

  const explicit = harness({ config: { intervalSeconds: 10, stalledAfterMs: 10_000, deliveryGraceMs: 0 } })
  explicit.add('c1')
  explicit.push('c1', E(1, 'turn/start', {}, explicit.at()))
  explicit.advance(15_000)
  await explicit.sup.tick()
  assert.equal(explicit.deliveries.length, 1)
  assert.equal(explicit.deliveries[0].meta.rows[0].semantic.status, 'stalled', 'explicit stalledAfterMs overrides 180s floor')
})

test('delivery grace window defers stream progress past until and delivers after grace without budget loss', async () => {
  const h = harness({ config: { intervalSeconds: 30 } })
  h.add('c1')
  h.push('c1', E(1, 'turn/start', {}, h.at()))
  h.advance(25_000)
  h.push('c1', E(2, 'assistant/delta', { text: '正在流式撰写最终报告正文' }, h.at()))
  h.advance(5_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0, 'default 75s delivery grace defers due notice')

  h.advance(69_999)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 0, 'still inside postponed nextDueAt before grace.until')

  h.advance(1)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1, 'delivers once grace window expires')
  assert.match(h.deliveries[0].text, /第 1\/5 次/, 'grace deferral did not spend notice budget')
})

test('deliveryGraceMs is configurable (0 disables, 90s lengthens protection window)', async () => {
  const off = harness({ config: { intervalSeconds: 30, deliveryGraceMs: 0 } })
  off.add('c1')
  off.advance(25_000)
  off.push('c1', E(1, 'assistant/delta', { text: '刚输出的增量文本' }, off.at()))
  off.advance(5_000)
  await off.sup.tick()
  assert.equal(off.deliveries.length, 1, 'graceMs=0 disables deferral')

  const longGrace = harness({ config: { intervalSeconds: 30, deliveryGraceMs: 90_000 } })
  longGrace.add('c1')
  longGrace.advance(25_000)
  longGrace.push('c1', E(1, 'assistant/delta', { text: '刚输出的增量文本' }, longGrace.at()))
  longGrace.advance(75_000)
  await longGrace.sup.tick()
  assert.equal(longGrace.deliveries.length, 0, 'at 75s mark custom 90s grace is still active')
  longGrace.advance(15_000)
  await longGrace.sup.tick()
  assert.equal(longGrace.deliveries.length, 1, 'delivers once custom 90s grace expires')
})

test('delivery grace never suppresses actionable tool_loop diagnosis', async () => {
  const h = harness({ config: { intervalSeconds: 30, repeatThreshold: 3, deliveryGraceMs: 75_000 } })
  h.add('c1')
  for (let index = 1; index <= 3; index += 1) {
    h.push('c1', call(index, 'read', { path: 'same-file.js' }, h.at() + index * 1_000))
  }
  h.push('c1', E(10, 'assistant/delta', { text: '循环中夹带的流式文本' }, h.at() + 25_000))
  h.advance(30_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1, 'tool_loop is actionable and bypasses grace window')
  assert.equal(h.deliveries[0].meta.rows[0].semantic.status, 'tool_loop')
})

test('end-to-end notice carries recentTools trace and 150-char excerpt note', async () => {
  const h = harness({ config: { intervalSeconds: 30, deliveryGraceMs: 0 } })
  h.add('c1')
  const specs = [
    ['grep', { pattern: 'old-0' }],
    ['grep', { pattern: 'old-1' }],
    ['read', { path: 'src/alpha.js' }],
    ['write', { path: 'src/beta.js' }],
    ['bash', { command: 'node --test test/a.test.mjs && echo ok' }],
    ['run_code', { description: '汇总阶段产物' }],
    ['glob', { pattern: 'lib/*.js' }],
    ['edit', { file_path: 'src/gamma.js' }],
  ]
  specs.forEach(([name, args], index) => {
    h.push('c1', call(index + 1, name, args, h.at() + index * 100))
  })
  h.push('c1', E(20, 'assistant/message', { text: '结论：' + '详细调研内容'.repeat(60) }, h.at() + 1_000))
  h.advance(30_000)
  await h.sup.tick()
  assert.equal(h.deliveries.length, 1)
  const row = h.deliveries[0].meta.rows[0]
  assert.equal(row.recentTools.length, TOOL_TRACE_LIMIT)
  assert.equal(row.recentTools[0], 'grep old-1', 'oldest outside trailing 7 dropped')
  assert.equal(row.recentTools.at(-1), 'edit src/gamma.js')
  assert.match(h.deliveries[0].text, /最近工具轨迹/)
  assert.match(h.deliveries[0].text, /run_code 汇总阶段产物/)
  assert.match(h.deliveries[0].text, /仅最新文本前150字摘录，不代表最终成败/)
})
