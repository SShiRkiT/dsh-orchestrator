import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DIGEST_MAX_DETAIL_CHARS, DIGEST_REMOTE_FACE, DIGEST_REMOTE_NAMESPACE, DIGEST_REMOTE_PACKAGE,
  buildDigestDetail, buildSessionDigest, createDigestRemoteDescriptors,
  parseDigestDetailInput, parseDigestDetailResult, parseDigestListInput, parseDigestListResult,
} from '../lib/digest-index.js'

let seq = 0
function turnStart(turn, time, explicitTurn = turn) {
  return { seq: ++seq, type: 'turn/start', time, data: { turn: explicitTurn } }
}
function human(turn, text, time, { source = { kind: 'user' }, content } = {}) {
  return {
    seq: ++seq, type: 'user/message', time,
    data: { turn, message: { role: 'user', source, content: content ?? [{ type: 'text', text }] } },
  }
}
function assistant(turn, content, time) {
  return {
    seq: ++seq, type: 'assistant/message', time,
    data: { turn, message: { role: 'assistant', content: Array.isArray(content) ? content : [{ type: 'text', text: content }] } },
  }
}
function notice(turn, source, content, time = 1000) {
  return {
    seq: ++seq, type: 'user/message', time,
    data: { turn, message: { role: 'user', source, content } },
  }
}
function relay(turn, childId, name, blocks, time = 1000) {
  return notice(turn,
    { kind: 'agent-message', form: 'relay', senderSessionId: childId },
    [{ type: 'text', text: `Agent ${name} sent a message: ` }, ...blocks.map((text) => ({ type: 'text', text }))], time)
}
function settlement(turn, childId, name, { status = 'completed', closing = [], omit = false, structured, diagnostic, time = 1000 } = {}) {
  const summary = `Background subagent ${name} finished and will do no further work unless you send it more.`
  const content = [{ type: 'text', text: summary }]
  if (omit) content.push({ type: 'text', text: 'It sent you a message just before finishing, so its closing message is omitted.' })
  else if (closing.length === 0) content.push({ type: 'text', text: 'It left no closing message.' })
  else content.push({ type: 'text', text: 'Its closing message:' }, ...closing.map((text) => ({ type: 'text', text })))
  if (structured !== undefined) content.push({ type: 'text', text: `Structured result: ${JSON.stringify(structured)}` })
  if (diagnostic !== undefined) content.push({ type: 'text', text: diagnostic })
  return notice(turn,
    { kind: 'subagent-settled', form: 'notice', summary, stopReason: status, senderSessionId: childId },
    content, time)
}

test('真人消息保留并配对最终可见回复，巡检、系统提醒与非真人转发全部过滤', () => {
  seq = 0
  const events = [
    turnStart(1, 1000),
    human(1, '请帮我检查发布状态', 1001),
    notice(1, { kind: 'orchestrator-supervision' }, [{ type: 'text', text: '巡检：请回复状态' }], 1002),
    notice(1, { kind: 'time-context' }, [{ type: 'text', text: '当前时间：2026-12-24' }], 1003),
    notice(1, { kind: 'repeat-tool-reminder' }, [{ type: 'text', text: '工具重复提醒' }], 1004),
    relay(1, 'child-x', 'worker-x', ['这是一条子代理转发消息，不是真人输入'], 1005),
    assistant(1, [{ type: 'reasoning', text: '内部思考不可见' }, { type: 'tool-call', name: 'read', args: {} }], 1006),
    assistant(1, [{ type: 'text', text: '  ' }, { type: 'text', text: '第一段最终回复' }, { type: 'tool_use', name: 'x' }, { type: 'text', text: '第二段最终回复' }], 1007),
    notice(1, { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent x was stopped before it finished.', stopReason: 'aborted', senderSessionId: 'child-x' }, [{ type: 'text', text: '失败交付不应出现' }], 1008),
  ]
  const digest = buildSessionDigest(events, { sessionId: 'parent-1' })
  assert.deepEqual(digest, {
    sessionId: 'parent-1', headSeq: 9, hasOrchestrateSource: false,
    items: [{
      id: 'u:2', kind: 'user', seq: 2, timestampMs: 1001, turn: 1, title: '', subtitle: '',
      preview: '请帮我检查发布状态', replyPreview: '第一段最终回复 第二段最终回复',
    }],
  })
  const detail = buildDigestDetail(events, { sessionId: 'parent-1', itemId: 'u:2' })
  assert.equal(detail.sourceText, '请帮我检查发布状态')
  assert.equal(detail.replyText, '第一段最终回复\n第二段最终回复')
  assert.equal(detail.truncated, false)
})

test('真人消息支持无 source 的字符串与多块 content，不把后续 system 文本拼入', () => {
  seq = 0
  const events = [
    turnStart(1, 2000),
    { seq: ++seq, type: 'user/message', time: 2001, data: { message: { role: 'user', content: '纯字符串真人输入' } } },
    human(1, '', 2002, { content: [{ type: 'text', text: '第一块' }, '第二块', { type: 'reasoning', text: '忽略' }, { type: 'text', text: '第三块' }] }),
    human(1, '', 2003, { source: { kind: 'user', form: 'notice' }, content: '带 form 的消息不是真人输入' }),
  ]
  const { items } = buildSessionDigest(events, { sessionId: 'parent-1' })
  assert.deepEqual(items.map((item) => [item.id, item.preview]), [['u:2', '纯字符串真人输入'], ['u:3', '第一块 第二块 第三块']])
})

test('delegate completed 正常提取 closing、保留结构化诊断，并按 lookup 命名且过滤未完成结算', () => {
  seq = 0
  const lookup = new Map([['child-a', { agentName: '调研专员', label: '资料核对' }]])
  const events = [
    turnStart(1, 3000),
    human(1, '并行调研并交付', 3001),
    settlement(1, 'child-a', 'worker-a', {
      closing: ['交付正文第一行：根因已定位', '第二行：验证全部通过'],
      structured: { ok: true, count: 3 }, diagnostic: '诊断：无异常', time: 3002,
    }),
    settlement(1, 'child-b', 'worker-b', { closing: ['第二个子代理的独立交付'], time: 3003 }),
    settlement(1, 'child-error', 'worker-error', { status: 'error', closing: ['失败产物不应出现'] }),
    settlement(1, 'child-aborted', 'worker-aborted', { status: 'aborted', closing: ['中止产物不应出现'] }),
    settlement(1, 'child-max', 'worker-max', { status: 'max-tokens', closing: ['截断产物不应出现'] }),
    settlement(1, 'child-refusal', 'worker-refusal', { status: 'refusal', closing: ['拒绝产物不应出现'] }),
    assistant(1, '本回合最终验收回复：两项已完成。', 3010),
  ]
  const digest = buildSessionDigest(events, { sessionId: 'parent-2', delegateLookup: (id) => lookup.get(id) })
  assert.equal(digest.headSeq, events.length)
  assert.deepEqual(digest.items.map((item) => item.id), ['u:2', 'd:3', 'd:4'])
  const first = digest.items.find((item) => item.id === 'd:3')
  assert.deepEqual(first, {
    id: 'd:3', kind: 'delegate', seq: 3, timestampMs: 3002, turn: 1, title: '调研专员', subtitle: '资料核对', childId: 'child-a',
    preview: '交付正文第一行：根因已定位 第二行：验证全部通过 Structured result: {"ok":true,"count":3} 诊断：无异常',
    replyPreview: '本回合最终验收回复：两项已完成。',
  })
  const second = digest.items.find((item) => item.id === 'd:4')
  assert.equal(second.title, 'worker-b')
  assert.equal(second.subtitle, '')
  assert.equal(second.childId, 'child-b')
  assert.equal(second.preview, '第二个子代理的独立交付')
  const detail = buildDigestDetail(events, { itemId: 'd:3', delegateLookup: (id) => lookup.get(id) })
  assert.equal(detail.sourceText, '交付正文第一行：根因已定位\n第二行：验证全部通过\nStructured result: {"ok":true,"count":3}\n诊断：无异常')
  assert.equal(detail.replyText, '本回合最终验收回复：两项已完成。')
  assert.equal(detail.truncated, false)
})

test('delegate 标题回退 childId，lookup 抛错或缺失不影响条目生成', () => {
  seq = 0
  const events = [
    turnStart(1, 3100),
    notice(1, { kind: 'subagent-settled', form: 'notice', stopReason: 'completed', senderSessionId: 'child-raw' },
      [{ type: 'text', text: 'Its closing message:' }, { type: 'text', text: '只有正文没有摘要' }], 3101),
  ]
  const digest = buildSessionDigest(events, { delegateLookup: () => { throw new Error('lookup down') } })
  assert.equal(digest.items.length, 1)
  assert.equal(digest.items[0].title, 'child-raw')
  assert.equal(digest.items[0].subtitle, '')
  assert.equal(digest.items[0].preview, '只有正文没有摘要')
  assert.equal(digest.items[0].replyPreview, '')
  assert.equal('hasOmittedClosing' in digest.items[0], false)
})

test('omitClosingText 向前配对最近同 sender 的 agent-message，剔除前缀与其他发送者', () => {
  seq = 0
  const oldMessage = '旧消息：不应采用'
  const report = `完整交付报告：${'证据与结论。'.repeat(40)}`
  const events = [
    turnStart(1, 4000),
    relay(1, 'child-a', 'worker-a', [oldMessage], 4001),
    relay(1, 'child-b', 'worker-b', ['别的子代理报告，不应采用'], 4002),
    relay(1, 'child-a', 'worker-a', [report], 4003),
    relay(1, 'child-b', 'worker-b', ['B 的最新消息，不应采用'], 4004),
    settlement(1, 'child-a', 'worker-a', { omit: true, structured: { done: true } }),
    assistant(1, '收到报告，已经验收。', 4005),
  ]
  const digest = buildSessionDigest(events, { sessionId: 'parent-3' })
  assert.deepEqual(digest.items.map((item) => item.id), ['d:6'])
  const item = digest.items[0]
  assert.equal(item.kind, 'delegate')
  assert.equal(item.title, 'worker-a')
  assert.equal(item.hasOmittedClosing, true)
  assert.equal(item.turn, 1)
  assert.equal(item.preview.length, 160)
  assert.ok(item.preview.endsWith('…'))
  assert.equal(item.replyPreview, '收到报告，已经验收。')
  const detail = buildDigestDetail(events, { itemId: 'd:6' })
  assert.equal(detail.sourceText, report)
  assert.equal(detail.sourceText.includes('Agent worker-a sent a message'), false)
  assert.equal(detail.sourceText.includes('omitted'), false)
  assert.equal(detail.sourceText.includes('Structured result'), false)
  assert.equal(detail.replyText, '收到报告，已经验收。')
  assert.equal(detail.hasOmittedClosing, true)
})

test('omitClosingText 无同 sender 历史消息时安全回退且标记省略', () => {
  seq = 0
  const events = [
    turnStart(1, 4100),
    relay(1, 'child-other', 'other', ['别人的报告'], 4101),
    settlement(1, 'child-a', 'worker-a', { omit: true, diagnostic: '诊断尾部' }),
  ]
  const digest = buildSessionDigest(events, {})
  assert.equal(digest.items.length, 1)
  assert.equal(digest.items[0].hasOmittedClosing, true)
  assert.equal(digest.items[0].preview, '诊断尾部')
})

test('orchestrate completed 批次合并去重，非 completed 与非法条目过滤，元数据与时间戳正确', () => {
  seq = 0
  const events = [
    turnStart(1, 1000),
    human(1, '请运行批次', 1001),
    assistant(1, '批次已调度', 1002),
  ]
  const batches = [
    { batchId: 'batch-b', status: 'completed', itemCount: 3, stageCount: 2, createdAt: 900, finishedAt: 1500, text: '批次B旧文本', preview: '批次B旧预览' },
    { batchId: 'batch-running', status: 'running', itemCount: 1, stageCount: 1, createdAt: 1100 },
    { batchId: 'batch-failed', status: 'failed', itemCount: 1, stageCount: 1, createdAt: 1100, finishedAt: 1300, text: '失败批次' },
    { batchId: 'batch-aborted', status: 'aborted', itemCount: 1, stageCount: 1, createdAt: 1100, finishedAt: 1300, text: '中止批次' },
    { batchId: 'batch-b', status: 'completed', itemCount: 3, stageCount: 2, createdAt: 900, finishedAt: 1600, text: '批次B最终更新文本', preview: '批次B更新预览' },
    { batchId: 'batch-c', status: 'completed', itemCount: 1, stageCount: 1, createdAt: 1200, text: '批次C文本' },
    { batchId: '', status: 'completed', itemCount: 1, stageCount: 1 },
    { batchId: 'batch-no-status', itemCount: 1, stageCount: 1, text: '缺状态' },
  ]
  const digest = buildSessionDigest(events, { sessionId: 'parent-4', batches })
  assert.deepEqual(digest.items.map((item) => item.id), ['u:2', 'b:batch-c', 'b:batch-b'])
  assert.equal(digest.hasOrchestrateSource, true)
  const batchB = digest.items.find((item) => item.id === 'b:batch-b')
  assert.deepEqual(batchB, {
    id: 'b:batch-b', kind: 'orchestrate', seq: 0, timestampMs: 1600, turn: null, title: 'batch-b',
    subtitle: 'completed · 3 items / 2 stages', batchId: 'batch-b', preview: '批次B更新预览', replyPreview: '',
  })
  const batchC = digest.items.find((item) => item.id === 'b:batch-c')
  assert.deepEqual(batchC, {
    id: 'b:batch-c', kind: 'orchestrate', seq: 0, timestampMs: 1200, turn: null, title: 'batch-c',
    subtitle: 'completed · 1 items / 1 stages', batchId: 'batch-c', preview: '批次C文本', replyPreview: '',
  })
  const detail = buildDigestDetail(events, { itemId: 'b:batch-b', batches })
  assert.equal(detail.sourceText, '批次B最终更新文本')
  assert.equal(detail.replyText, '')
  assert.equal(detail.truncated, false)
  assert.equal(buildSessionDigest(events, { batches: [] }).hasOrchestrateSource, false)
  assert.equal(buildSessionDigest(events, { batches }).hasOrchestrateSource, true)
  assert.equal(buildSessionDigest(events, { batches, hasOrchestrateSource: false }).hasOrchestrateSource, false)
})

test('缺少时间戳的事件按 seq 升序，批次缺省时间与预览回退稳定', () => {
  seq = 0
  const events = [
    { seq: ++seq, type: 'turn/start', data: { turn: 1 } },
    { seq: ++seq, type: 'user/message', data: { turn: 1, message: { role: 'user', content: '第一条' } } },
    { seq: ++seq, type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '答复一' }] } } },
    { seq: ++seq, type: 'turn/start', data: { turn: 2 } },
    { seq: ++seq, type: 'user/message', data: { turn: 2, message: { role: 'user', content: '第二条' } } },
  ]
  const batches = [{ batchId: 'no-time', status: 'completed', itemCount: 2, stageCount: 1, text: '无时间批次' }]
  const { items } = buildSessionDigest(events, { batches })
  assert.deepEqual(items.map((item) => [item.id, item.timestampMs]), [['b:no-time', null], ['u:2', null], ['u:5', null]])
  assert.equal(items[1].replyPreview, '答复一')
  assert.equal(items[2].replyPreview, '')
  assert.equal(items[0].subtitle, 'completed · 2 items / 1 stages')
  assert.equal(items[0].preview, '无时间批次')
  assert.deepEqual(buildSessionDigest([], { sessionId: 'empty' }), { sessionId: 'empty', headSeq: 0, hasOrchestrateSource: false, items: [] })
})

test('afterSeq 增量只返回新条目、全部 orchestrate 与尾部旧 turn 的 replyPreview 更新', () => {
  seq = 0
  const events = [
    turnStart(1, 100),
    human(1, '第一轮问题', 101),
    assistant(1, '第一轮最终答复', 102),
    turnStart(2, 200),
    human(2, '第二轮问题', 201),
    assistant(2, '第二轮阶段性答复', 202),
  ]
  const batches = [{ batchId: 'bg-1', status: 'completed', itemCount: 1, stageCount: 1, finishedAt: 300, text: '批次成果' }]
  const full = buildSessionDigest(events, { sessionId: 'incremental' })
  assert.deepEqual(full.items.map((item) => [item.id, item.replyPreview]), [['u:2', '第一轮最终答复'], ['u:5', '第二轮阶段性答复']])

  const after3 = buildSessionDigest(events, { sessionId: 'incremental', afterSeq: 3 })
  assert.deepEqual(after3.items.map((item) => item.id), ['u:5'])
  assert.equal(after3.headSeq, 6)
  assert.equal(after3.items[0].replyPreview, '第二轮阶段性答复')

  const after5 = buildSessionDigest(events, { sessionId: 'incremental', afterSeq: 5 })
  assert.deepEqual(after5.items.map((item) => item.id), ['u:5'])

  const after6 = buildSessionDigest(events, { sessionId: 'incremental', afterSeq: 6 })
  assert.deepEqual(after6.items, [])
  assert.equal(after6.headSeq, 6)

  const withBatch = buildSessionDigest(events, { sessionId: 'incremental', afterSeq: 6, batches })
  assert.deepEqual(withBatch.items.map((item) => item.id), ['b:bg-1'])
  assert.equal(withBatch.hasOrchestrateSource, true)

  events.push(assistant(2, '第二轮最终完整答复', 203))
  const tailUpdated = buildSessionDigest(events, { sessionId: 'incremental', afterSeq: 6, batches })
  assert.equal(tailUpdated.headSeq, 7)
  assert.deepEqual(tailUpdated.items.map((item) => [item.id, item.replyPreview]), [['u:5', '第二轮最终完整答复'], ['b:bg-1', '']])
  assert.equal(tailUpdated.items[0].seq, 5)
  assert.equal(tailUpdated.items[0].seq <= 6, true)

  const after7 = buildSessionDigest(events, { sessionId: 'incremental', afterSeq: 7 })
  assert.deepEqual(after7.items, [])
  const fresh = buildSessionDigest(events, { sessionId: 'incremental', afterSeq: 0 })
  assert.deepEqual(fresh.items.map((item) => item.id), ['u:2', 'u:5'])
})

test('增量比较同时覆盖旧条目 replyPreview 从空变为有值与从有值变为另一值', () => {
  seq = 0
  const pending = [turnStart(1, 10), human(1, '等待答复', 11)]
  assert.deepEqual(buildSessionDigest(pending, { afterSeq: 2 }).items, [])
  const partial = [...pending, assistant(1, '中间文本', 12)]
  assert.deepEqual(buildSessionDigest(partial, { afterSeq: 2 }).items.map((item) => [item.id, item.replyPreview]), [['u:2', '中间文本']])
  assert.deepEqual(buildSessionDigest(partial, { afterSeq: 3 }).items, [])
  const final = [...partial, assistant(1, '最终文本', 13)]
  assert.deepEqual(buildSessionDigest(final, { afterSeq: 3 }).items.map((item) => [item.id, item.replyPreview]), [['u:2', '最终文本']])
})

test('索引 preview 限制 160 字符，详情按字段独立截断并报告 truncated', () => {
  seq = 0
  const longPrompt = `提示${'甲'.repeat(180)}`
  const longReply = `答复${'乙'.repeat(180)}`
  const events = [turnStart(1, 10), human(1, longPrompt, 11), assistant(1, longReply, 12)]
  const [item] = buildSessionDigest(events).items
  assert.equal(item.preview.length, 160)
  assert.equal(item.preview, `${longPrompt.slice(0, 159)}…`)
  assert.equal(item.replyPreview.length, 160)
  assert.equal(item.replyPreview, `${longReply.slice(0, 159)}…`)

  const both = buildDigestDetail(events, { itemId: 'u:2', maxDetailChars: 20 })
  assert.equal(both.sourceText, longPrompt.slice(0, 20))
  assert.equal(both.replyText, longReply.slice(0, 20))
  assert.equal(both.truncated, true)

  const onlySource = buildDigestDetail(events, { itemId: 'u:2', maxDetailChars: 30 })
  assert.equal(onlySource.sourceText, longPrompt.slice(0, 30))
  assert.equal(onlySource.replyText, longReply.slice(0, 30))
  assert.equal(onlySource.truncated, true)

  seq = 0
  const shortEvents = [turnStart(1, 10), human(1, 'P'.repeat(30), 11), assistant(1, 'short', 12)]
  const onlyLongSource = buildDigestDetail(shortEvents, { itemId: 'u:2', maxDetailChars: 20 })
  assert.equal(onlyLongSource.sourceText, 'P'.repeat(20))
  assert.equal(onlyLongSource.replyText, 'short')
  assert.equal(onlyLongSource.truncated, true)

  seq = 0
  const exactEvents = [turnStart(1, 10), human(1, 'P'.repeat(20), 11), assistant(1, 'R'.repeat(20), 12)]
  const exact = buildDigestDetail(exactEvents, { itemId: 'u:2', maxDetailChars: 20 })
  assert.equal(exact.sourceText, 'P'.repeat(20))
  assert.equal(exact.replyText, 'R'.repeat(20))
  assert.equal(exact.truncated, false)

  const batches = [{ batchId: 'long-batch', status: 'completed', itemCount: 1, stageCount: 1, createdAt: 5, text: 'X'.repeat(45) }]
  const batchDetail = buildDigestDetail([], { itemId: 'b:long-batch', batches, maxDetailChars: 20 })
  assert.equal(batchDetail.sourceText, 'X'.repeat(20))
  assert.equal(batchDetail.replyText, '')
  assert.equal(batchDetail.truncated, true)
})

test('详情默认上限 120000 字符，逐字段独立截断，未知条目返回 null', () => {
  assert.equal(DIGEST_MAX_DETAIL_CHARS, 120000)
  seq = 0
  const source = 'S'.repeat(DIGEST_MAX_DETAIL_CHARS + 1)
  const reply = 'R'.repeat(DIGEST_MAX_DETAIL_CHARS + 1)
  const events = [turnStart(1, 1), human(1, source, 2), assistant(1, reply, 3)]
  const detail = buildDigestDetail(events, { itemId: 'u:2' })
  assert.equal(detail.sourceText.length, DIGEST_MAX_DETAIL_CHARS)
  assert.equal(detail.replyText.length, DIGEST_MAX_DETAIL_CHARS)
  assert.equal(detail.sourceText, 'S'.repeat(DIGEST_MAX_DETAIL_CHARS))
  assert.equal(detail.replyText, 'R'.repeat(DIGEST_MAX_DETAIL_CHARS))
  assert.equal(detail.truncated, true)
  assert.equal(detail.preview.length, 160)
  assert.equal(detail.replyPreview.length, 160)
  assert.equal(buildDigestDetail(events, { itemId: 'u:999' }), null)
  assert.equal(buildDigestDetail(events, {}), null)
})

test('远程常量与真实 Typert descriptors 符合 host strict codec 约定', () => {
  assert.equal(DIGEST_REMOTE_PACKAGE, '@sshirkit/dsh-orchestrator/digest')
  assert.equal(DIGEST_REMOTE_FACE, 'host')
  assert.notEqual(`${DIGEST_REMOTE_PACKAGE}#${DIGEST_REMOTE_FACE}`, '@sshirkit/dsh-orchestrator#host')
  assert.equal(DIGEST_REMOTE_NAMESPACE, 'orchestratorDigest')
  const descriptors = createDigestRemoteDescriptors()
  assert.equal(descriptors.length, 2)
  const [list, detail] = descriptors
  assert.deepEqual(descriptors.map((entry) => [entry.id, entry.service, entry.namespace, entry.method, entry.invocation]), [
    ['orchestratorDigest.listDigest', 'orchestratorDigest', 'orchestratorDigest', 'listDigest', { kind: 'direct' }],
    ['orchestratorDigest.getDigestDetail', 'orchestratorDigest', 'orchestratorDigest', 'getDigestDetail', { kind: 'direct' }],
  ])
  assert.deepEqual(list.parameters.map((p) => [p.name, p.wire, p.source]), [['input', 'input', 'json']])
  assert.deepEqual(detail.parameters.map((p) => [p.name, p.wire, p.source]), [['input', 'input', 'json']])
  assert.equal(list.parameters[0].codec.mode, 'strict')
  assert.equal(list.parameters[0].codec.typeSymbol, 'OrchestratorDigestListInput')
  assert.equal(list.result.mode, 'strict')
  assert.equal(list.result.typeSymbol, 'OrchestratorDigestListResult')
  assert.equal(detail.parameters[0].codec.typeSymbol, 'OrchestratorDigestDetailInput')
  assert.equal(detail.result.typeSymbol, 'OrchestratorDigestDetailResult')
  for (const descriptor of descriptors) {
    assert.equal(typeof descriptor.parameters[0].codec.create, 'function')
    assert.equal(typeof descriptor.parameters[0].codec.create().parse, 'function')
    assert.equal(typeof descriptor.result.create, 'function')
    assert.equal(typeof descriptor.result.create().parse, 'function')
  }
  assert.notEqual(createDigestRemoteDescriptors()[0], list)

  const input = { sessionId: 's1', afterSeq: 3 }
  assert.equal(parseDigestListInput(input), input)
  assert.equal(parseDigestDetailInput(input), input)
  const okList = { ok: true, sessionId: 's1', headSeq: 3, hasOrchestrateSource: false, items: [] }
  assert.equal(list.result.create().parse(okList), okList)
  assert.deepEqual(list.result.create().parse({ ok: false, error: 'bad input' }), { ok: false, error: 'bad input' })
  assert.equal(parseDigestListResult(okList), okList)
  assert.throws(() => list.result.create().parse({ ok: true, sessionId: 's1' }), /headSeq|hasOrchestrateSource|items/)
  assert.throws(() => list.result.create().parse({ ok: false }), /string error/)
  const okDetail = { ok: true, item: { id: 'u:2' } }
  assert.equal(detail.result.create().parse(okDetail), okDetail)
  assert.equal(parseDigestDetailResult({ ok: false, error: 'missing' }).error, 'missing')
  assert.throws(() => detail.result.create().parse({ ok: true }), /item must be an object/)
  assert.throws(() => detail.result.create().parse({ ok: false, error: 42 }), /string error/)
})
