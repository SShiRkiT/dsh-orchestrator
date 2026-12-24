import assert from 'node:assert/strict'
import test from 'node:test'

import { apply, inject, name } from '../lib/digest-plugin.js'
import { DIGEST_REMOTE_FACE, DIGEST_REMOTE_NAMESPACE, DIGEST_REMOTE_PACKAGE, createDigestRemoteDescriptors } from '../lib/digest-index.js'
import { BATCH_RESULTS_DOMAIN, STATES, batchKeyOf, chunkKeyOf, identityHash, sha256 } from '../lib/batch-results-codec.js'

function createContext(services = {}, options = {}) {
  const { withTypert = true, withProvide = true, withOn = true, withEffect = false } = options
  const provided = new Map()
  const registrations = []
  const listeners = []
  const effects = []
  const warnings = []
  const counts = { unregister: 0, unprovide: 0 }
  const typert = withTypert ? {
    register(payload) {
      if (options.registerError) throw new Error('register failed')
      registrations.push(payload)
      return () => {
        counts.unregister += 1
        if (options.unregisterError) throw new Error('unregister failed')
      }
    },
  } : undefined
  const ctx = {
    get(key) {
      if (key === 'typert') return typert
      const entry = services[key]
      if (entry && typeof entry === 'object' && entry.throws) throw new Error('service lookup failed')
      return entry
    },
    logger: { warn(message) { warnings.push(String(message)) } },
  }
  if (withProvide) {
    ctx.provide = (key, value) => {
      provided.set(key, value)
      return () => {
        counts.unprovide += 1
        if (provided.get(key) === value) provided.delete(key)
        if (options.unprovideError) throw new Error('unprovide failed')
      }
    }
  }
  if (withOn) {
    ctx.on = (event, handler) => {
      if (event === 'dispose') listeners.push(handler)
      return () => {}
    }
  }
  if (withEffect) {
    ctx.effect = (callback) => {
      effects.push(callback())
      return () => {}
    }
  }
  return { ctx, provided, registrations, listeners, effects, counts, typert, warnings }
}

function mount(services = {}, options = {}) {
  const host = createContext(services, options)
  apply(host.ctx)
  return { ...host, service: host.provided.get(DIGEST_REMOTE_NAMESPACE) }
}

function events(...list) {
  let seq = 0
  const next = (type, time, data) => ({ seq: ++seq, type, time, data })
  return {
    finish: () => list,
    turn: (turn, time) => { list.push(next('turn/start', time, { turn })) },
    human: (turn, text, time) => {
      list.push(next('user/message', time, { turn, message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } }))
    },
    assistant: (turn, text, time) => {
      list.push(next('assistant/message', time, { turn, message: { role: 'assistant', content: [{ type: 'text', text }] } }))
    },
    relay: (turn, childId, sender, text, time) => {
      list.push(next('user/message', time, {
        turn,
        message: { role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: childId }, content: [{ type: 'text', text: `Agent ${sender} sent a message: ` }, { type: 'text', text }] },
      }))
    },
    settlement: (turn, childId, sender, { status = 'completed', closing = [''], omit = false, time = 1000 } = {}) => {
      const summary = `Background subagent ${sender} finished and will do no further work unless you send it more.`
      const content = [{ type: 'text', text: summary }]
      if (omit) content.push({ type: 'text', text: 'It sent you a message just before finishing, so its closing message is omitted.' })
      else content.push({ type: 'text', text: 'Its closing message:' }, ...closing.map((text) => ({ type: 'text', text })))
      list.push(next('user/message', time, {
        turn,
        message: { role: 'user', source: { kind: 'subagent-settled', form: 'notice', summary, stopReason: status, senderSessionId: childId }, content },
      }))
    },
  }
}

function liveSessions(map) {
  return { get(id) { return map[id] ? { log: map[id] } : undefined } }
}

function createStorage(owner, { failOn } = {}) {
  const tables = { batches: new Map(), chunks: new Map(), stages: new Map() }
  const calls = []
  const table = (tableName) => ({
    get(key) {
      calls.push(['get', tableName, key])
      if (failOn === `${tableName}.get`) throw new Error('storage get failed')
      return tables[tableName].get(key)
    },
    entries() {
      calls.push(['entries', tableName])
      if (failOn === `${tableName}.entries`) throw new Error('storage entries failed')
      return tables[tableName].entries()
    },
    put() { throw new Error('digest must not write storage') },
    deleteMany() { throw new Error('digest must not delete storage') },
  })
  const storageDomain = {
    get(domainName) {
      calls.push(['storage.get', domainName])
      if (domainName !== BATCH_RESULTS_DOMAIN) return undefined
      return { table }
    },
  }
  function addBatch({ owner: batchOwner = owner, batchId, status = 'completed', result, createdAt = 1100, finishedAt = 1200, itemCount = 2, stageCount = 1 }) {
    const raw = typeof result === 'string' ? result : JSON.stringify(result)
    const hash = identityHash(batchOwner, batchId)
    const half = Math.floor(raw.length / 2)
    const pieces = raw.length > 1 ? [raw.slice(0, half), raw.slice(half)] : [raw]
    const meta = {
      v: 1, owner: batchOwner, batchId, jobId: `job-${batchId}`, itemCount, stageCount,
      state: STATES.finished, status, createdAt, updatedAt: finishedAt, finishedAt, expiresAt: finishedAt + 100000,
      result: { chunks: pieces.length, chars: raw.length, hash: sha256(raw) },
    }
    const key = batchKeyOf(hash)
    tables.batches.set(key, meta)
    const chunkKeys = []
    pieces.forEach((text, index) => {
      const chunkKey = chunkKeyOf(hash, 'f', index)
      chunkKeys.push(chunkKey)
      tables.chunks.set(chunkKey, { v: 1, text })
    })
    return { key, chunkKeys, raw, meta }
  }
  return { storageDomain, tables, calls, addBatch }
}

test('apply 挂载真实 Typert Remote、live session 端到端、dispose 幂等释放', async () => {
  const log = events()
  log.turn(1, 1000)
  log.human(1, '请总结这次发布', 1001)
  const toolOnly = { seq: 3, type: 'assistant/message', time: 1002, data: { turn: 1, message: { role: 'assistant', content: [{ type: 'tool-call', name: 'read', args: {} }] } } }
  const list = log.finish()
  list.push(toolOnly)
  list.push({ seq: 4, type: 'assistant/message', time: 1003, data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '发布成功，全部验证通过。' }] } } })
  const host = mount({ sessions: liveSessions({ 'live-parent': list }) })
  const { service, registrations, provided, counts } = host
  assert.equal(name, 'orchestrator-digest')
  assert.deepEqual(inject, ['sessions', 'typert'])
  assert.equal(registrations.length, 1)
  const payload = registrations[0]
  assert.equal(payload.package, DIGEST_REMOTE_PACKAGE)
  assert.equal(payload.package, '@sshirkit/dsh-orchestrator/digest')
  assert.equal(payload.face, DIGEST_REMOTE_FACE)
  assert.equal(payload.face, 'host')
  assert.equal(host.warnings.length, 0)
  assert.deepEqual(payload.schemas, [])
  assert.deepEqual(payload.model, { services: [], events: [], objects: [] })
  assert.deepEqual(payload.invocations.map((d) => [d.id, d.method, d.parameters[0].name, d.parameters[0].codec.typeSymbol, d.result.typeSymbol]), [
    ['orchestratorDigest.listDigest', 'listDigest', 'input', 'OrchestratorDigestListInput', 'OrchestratorDigestListResult'],
    ['orchestratorDigest.getDigestDetail', 'getDigestDetail', 'input', 'OrchestratorDigestDetailInput', 'OrchestratorDigestDetailResult'],
  ])
  assert.equal(payload.invocations.length, createDigestRemoteDescriptors().length)
  assert.equal(provided.get(DIGEST_REMOTE_NAMESPACE), service)
  assert.equal(service.typertRemote.service, service)
  assert.equal(service.typertRemote.serviceKey, DIGEST_REMOTE_NAMESPACE)
  assert.equal(service.typertRemote.namespace, DIGEST_REMOTE_NAMESPACE)
  assert.equal(Object.isFrozen(service.typertRemote), true)

  const listInvocation = payload.invocations.find((entry) => entry.method === 'listDigest')
  const listInput = listInvocation.parameters[0].codec.create().parse({ sessionId: 'live-parent' })
  const listResult = listInvocation.result.create().parse(await service.listDigest(listInput))
  assert.deepEqual(listResult, {
    ok: true, sessionId: 'live-parent', headSeq: 4, hasOrchestrateSource: false,
    items: [{
      id: 'u:2', kind: 'user', seq: 2, timestampMs: 1001, turn: 1, title: '', subtitle: '',
      preview: '请总结这次发布', replyPreview: '发布成功，全部验证通过。',
    }],
  })
  const afterDone = await service.listDigest({ sessionId: 'live-parent', afterSeq: 4 })
  assert.deepEqual(afterDone, { ok: true, sessionId: 'live-parent', headSeq: 4, hasOrchestrateSource: false, items: [] })

  const detailInvocation = payload.invocations.find((entry) => entry.method === 'getDigestDetail')
  const detailInput = detailInvocation.parameters[0].codec.create().parse({ sessionId: 'live-parent', itemId: 'u:2' })
  const detailResult = detailInvocation.result.create().parse(await service.getDigestDetail(detailInput))
  assert.deepEqual(detailResult, {
    ok: true,
    item: {
      id: 'u:2', kind: 'user', seq: 2, timestampMs: 1001, turn: 1, title: '', subtitle: '',
      preview: '请总结这次发布', replyPreview: '发布成功，全部验证通过。',
      sourceText: '请总结这次发布', replyText: '发布成功，全部验证通过。', truncated: false,
    },
  })
  assert.deepEqual(await service.getDigestDetail({ sessionId: 'live-parent', itemId: 'u:999' }), { ok: false, error: 'digest item not found: u:999' })

  assert.equal(host.listeners.length, 1)
  await host.listeners[0]()
  assert.equal(provided.has(DIGEST_REMOTE_NAMESPACE), false)
  assert.deepEqual(counts, { unregister: 1, unprovide: 1 })
  await Promise.all([host.listeners[0](), host.listeners[0]()])
  assert.deepEqual(counts, { unregister: 1, unprovide: 1 })
})

test('冷 sessionQuery 经 observeSession 读取并释放 observation', async () => {
  const log = events()
  log.turn(1, 2000)
  log.human(1, '冷会话里的问题', 2001)
  log.assistant(1, '冷会话最终回答', 2002)
  const list = log.finish()
  const observed = []
  let disposed = 0
  const sessionQuery = {
    async observeSession(sessionId) {
      observed.push(sessionId)
      return { events: list, [Symbol.dispose]() { disposed += 1 } }
    },
    async readSession() { throw new Error('observeSession should be preferred') },
  }
  const { service } = mount({ sessionQuery })
  const result = await service.listDigest({ sessionId: 'cold-parent' })
  assert.deepEqual(result, {
    ok: true, sessionId: 'cold-parent', headSeq: 3, hasOrchestrateSource: false,
    items: [{
      id: 'u:2', kind: 'user', seq: 2, timestampMs: 2001, turn: 1, title: '', subtitle: '',
      preview: '冷会话里的问题', replyPreview: '冷会话最终回答',
    }],
  })
  assert.deepEqual(observed, ['cold-parent'])
  assert.equal(disposed, 1)
  const detail = await service.getDigestDetail({ sessionId: 'cold-parent', itemId: 'u:2' })
  assert.deepEqual(detail, {
    ok: true,
    item: {
      id: 'u:2', kind: 'user', seq: 2, timestampMs: 2001, turn: 1, title: '', subtitle: '',
      preview: '冷会话里的问题', replyPreview: '冷会话最终回答',
      sourceText: '冷会话里的问题', replyText: '冷会话最终回答', truncated: false,
    },
  })
  assert.equal(disposed, 2)
})

test('冷 sessionQuery 兼容 readSession 数组返回，并在不可用时返回 ok:false', async () => {
  const log = events()
  log.turn(1, 2100)
  log.human(1, '只用 readSession 的冷日志', 2101)
  const sessionQuery = {
    async readSession(sessionId) {
      if (sessionId !== 'cold-legacy') {
        const error = new Error('session not found')
        error.code = 'SESSION_NOT_FOUND'
        throw error
      }
      return log.finish()
    },
  }
  const host = mount({ sessionQuery })
  const result = await host.service.listDigest({ sessionId: 'cold-legacy' })
  assert.equal(result.ok, true)
  assert.equal(result.items[0].replyPreview, '')
  assert.deepEqual(await host.service.listDigest({ sessionId: 'no-such-session' }), { ok: false, error: 'session log is unavailable' })
  assert.deepEqual(await host.service.getDigestDetail({ sessionId: 'no-such-session', itemId: 'u:1' }), { ok: false, error: 'session log is unavailable' })
  const broken = mount({ sessionQuery: { async observeSession() { throw new Error('session backend down') } } })
  assert.deepEqual(await broken.service.listDigest({ sessionId: 'broken' }), { ok: false, error: 'session log is unavailable' })
})

test('orchestratorDigestSource 优先：异步元数据、omit 配对、批次预览与详情分页上限', async () => {
  const log = events()
  const report = `审计报告正文：${'证'.repeat(200)}`
  const batchText = `批次成果正文：${'果'.repeat(200)}`
  log.turn(1, 1000)
  log.human(1, '请并行审计', 1001)
  log.relay(1, 'child-a', 'worker-a', report, 1002)
  log.settlement(1, 'child-a', 'worker-a', { omit: true, time: 1003 })
  log.settlement(1, 'child-fail', 'worker-fail', { status: 'error', time: 1004 })
  log.assistant(1, '审计已完成，附最终回复。', 1005)
  const list = log.finish()
  const calls = []
  let storageLookedUp = 0
  const source = {
    async listFinishedBatches(sessionId) {
      calls.push(['list', sessionId])
      return [
        { batchId: 'batch-src', status: 'completed', itemCount: 2, stageCount: 1, createdAt: 1100, finishedAt: 1200 },
        { batchId: 'batch-failed', status: 'failed', itemCount: 1, stageCount: 1, createdAt: 1000, finishedAt: 1101, preview: '失败批次' },
        { batchId: 'batch-interrupted', status: 'interrupted', itemCount: 1, stageCount: 1, createdAt: 1000, finishedAt: null, preview: '' },
      ]
    },
    async readBatchText(sessionId, batchId, { maxChars }) {
      calls.push(['read', sessionId, batchId, maxChars])
      if (batchId !== 'batch-src') return undefined
      return maxChars === 161 ? batchText : `${batchText}\n完整尾注：详情可见。`
    },
    async getDelegateInfo(childId) {
      calls.push(['info', childId])
      if (childId === 'child-a') return { agentName: '源码审计员', label: 'R5 调研' }
      throw new Error('unknown delegate')
    },
  }
  const storageDomain = { get() { storageLookedUp += 1; throw new Error('storage must not be consulted while source works') } }
  const { service } = mount({ sessions: liveSessions({ 'source-parent': list }), orchestratorDigestSource: source, storageDomain })
  const result = await service.listDigest({ sessionId: 'source-parent' })
  assert.equal(result.ok, true)
  assert.equal(result.sessionId, 'source-parent')
  assert.equal(result.headSeq, 6)
  assert.equal(result.hasOrchestrateSource, true)
  assert.deepEqual(result.items.map((item) => item.id), ['u:2', 'd:4', 'b:batch-src'])
  const delegate = result.items[1]
  assert.equal(delegate.title, '源码审计员')
  assert.equal(delegate.subtitle, 'R5 调研')
  assert.equal(delegate.hasOmittedClosing, true)
  assert.equal(delegate.preview, `${report.slice(0, 159)}…`)
  assert.equal(delegate.replyPreview, '审计已完成，附最终回复。')
  const batch = result.items[2]
  assert.deepEqual(batch, {
    id: 'b:batch-src', kind: 'orchestrate', seq: 0, timestampMs: 1200, turn: null, title: 'batch-src',
    subtitle: 'completed · 2 items / 1 stages', batchId: 'batch-src', preview: `${batchText.slice(0, 159)}…`, replyPreview: '',
  })
  assert.equal(storageLookedUp, 0)
  assert.deepEqual(calls.filter((call) => call[0] === 'info'), [['info', 'child-a']])
  assert.deepEqual(calls.filter((call) => call[0] === 'list'), [['list', 'source-parent']])
  assert.equal(calls.some((call) => call[0] === 'read' && call[3] === 161), true)
  assert.equal(calls.filter((call) => call[0] === 'read').every((call) => call[2] === 'batch-src'), true)

  const detail = await service.getDigestDetail({ sessionId: 'source-parent', itemId: 'b:batch-src' })
  assert.equal(detail.ok, true)
  assert.equal(detail.item.batchId, 'batch-src')
  assert.equal(detail.item.sourceText, `${batchText}\n完整尾注：详情可见。`)
  assert.equal(detail.item.replyText, '')
  assert.equal(detail.item.truncated, false)
  assert.equal(calls.some((call) => call[0] === 'read' && call[2] === 'batch-src' && call[3] === 120001), true)
  const delegateDetail = await service.getDigestDetail({ sessionId: 'source-parent', itemId: 'd:4' })
  assert.equal(delegateDetail.ok, true)
  assert.equal(delegateDetail.item.title, '源码审计员')
  assert.equal(delegateDetail.item.sourceText, report)
  assert.equal(delegateDetail.item.replyText, '审计已完成，附最终回复。')
  assert.equal(delegateDetail.item.truncated, false)
  assert.equal(storageLookedUp, 0)
})

test('orchestratorDigestSource 返回对象包装与 readBatchText 的 {text} 形态也可读取', async () => {
  const log = events()
  log.turn(1, 10)
  log.human(1, '查看批次', 11)
  log.assistant(1, '已完成', 12)
  const source = {
    async listFinishedBatches() {
      return { batches: [{ batchId: 'wrapped', status: 'completed', itemCount: 1, stageCount: 1, createdAt: 20, finishedAt: 21, preview: '对象包装预览' }] }
    },
    async readBatchText() { return { text: '详情文本来自对象字段' } },
  }
  const { service } = mount({ sessions: liveSessions({ 'wrapped-parent': log.finish() }), orchestratorDigestSource: source })
  const listed = await service.listDigest({ sessionId: 'wrapped-parent' })
  assert.equal(listed.ok, true)
  assert.equal(listed.hasOrchestrateSource, true)
  assert.equal(listed.items.at(-1).preview, '对象包装预览')
  const detail = await service.getDigestDetail({ sessionId: 'wrapped-parent', itemId: 'b:wrapped' })
  assert.equal(detail.ok, true)
  assert.equal(detail.item.sourceText, '详情文本来自对象字段')
})

test('无主插件时只读 storageDomain 降级：校验重组已完成批次、过滤其他 owner 与未完成状态', async () => {
  const log = events()
  log.turn(1, 1000)
  log.human(1, '请读取既有批次', 1001)
  log.assistant(1, '批次结果已保存。', 1002)
  const storage = createStorage('storage-parent')
  const resultDocument = { kind: 'orchestrate', agentsStarted: 2, results: ['第一项已完成', '第二项结果'], errors: [], details: [] }
  const stored = storage.addBatch({ batchId: 'stored-ok', result: resultDocument, itemCount: 2, stageCount: 1, createdAt: 1100, finishedAt: 1200 })
  const failed = storage.addBatch({ batchId: 'stored-failed', result: { kind: 'orchestrate', results: ['失败批次'] }, status: 'failed', createdAt: 1100, finishedAt: 1201 })
  const aborted = storage.addBatch({ batchId: 'stored-aborted', result: { kind: 'orchestrate', results: ['中止批次'] }, status: 'aborted', createdAt: 1100, finishedAt: 1202 })
  const foreign = storage.addBatch({ owner: 'other-owner', batchId: 'stored-foreign', result: { kind: 'orchestrate', results: ['别的会话'] } })
  assert.ok(failed.key && aborted.key && foreign.key)
  const { service } = mount({ sessions: liveSessions({ 'storage-parent': log.finish() }), storageDomain: storage.storageDomain })
  const listed = await service.listDigest({ sessionId: 'storage-parent' })
  assert.equal(listed.ok, true)
  assert.equal(listed.hasOrchestrateSource, true)
  assert.deepEqual(listed.items.map((item) => item.id), ['u:2', 'b:stored-ok'])
  assert.deepEqual(listed.items[1], {
    id: 'b:stored-ok', kind: 'orchestrate', seq: 0, timestampMs: 1200, turn: null, title: 'stored-ok',
    subtitle: 'completed · 2 items / 1 stages', batchId: 'stored-ok', preview: '第一项已完成', replyPreview: '',
  })
  const detail = await service.getDigestDetail({ sessionId: 'storage-parent', itemId: 'b:stored-ok' })
  assert.equal(detail.ok, true)
  assert.equal(detail.item.sourceText, JSON.stringify(resultDocument, null, 2))
  assert.equal(detail.item.replyText, '')
  assert.equal(detail.item.truncated, false)
  assert.equal(detail.item.batchId, 'stored-ok')
  const kinds = new Set(storage.calls.map((call) => call[0]))
  assert.deepEqual([...kinds].sort(), ['entries', 'get', 'storage.get'])
  assert.ok(storage.calls.some((call) => call[0] === 'storage.get' && call[1] === BATCH_RESULTS_DOMAIN))
  assert.ok(storage.calls.some((call) => call[0] === 'get' && call[1] === 'chunks' && stored.chunkKeys.includes(call[2])))
})

test('storage 与 source 的任何故障静默降级为空批次并标记来源不可用', async () => {
  const log = events()
  log.turn(1, 10)
  log.human(1, '普通消息仍可读', 11)
  log.assistant(1, '普通回复', 12)
  const list = () => log.finish()

  const noStorage = mount({ sessions: liveSessions({ parent: list() }) })
  const baseline = await noStorage.service.listDigest({ sessionId: 'parent' })
  assert.equal(baseline.ok, true)
  assert.equal(baseline.hasOrchestrateSource, false)
  assert.deepEqual(baseline.items.map((item) => item.id), ['u:2'])

  const thrownStorage = { get() { throw new Error('storage offline') } }
  const throwing = mount({ sessions: liveSessions({ parent: list() }), storageDomain: thrownStorage })
  const fromThrow = await throwing.service.listDigest({ sessionId: 'parent' })
  assert.equal(fromThrow.ok, true)
  assert.equal(fromThrow.hasOrchestrateSource, false)
  assert.deepEqual(fromThrow.items, baseline.items)

  const failingTable = createStorage('parent', { failOn: 'batches.entries' })
  const entriesBroken = mount({ sessions: liveSessions({ parent: list() }), storageDomain: failingTable.storageDomain })
  const fromEntries = await entriesBroken.service.listDigest({ sessionId: 'parent' })
  assert.equal(fromEntries.ok, true)
  assert.equal(fromEntries.hasOrchestrateSource, false)
  assert.deepEqual(fromEntries.items, baseline.items)

  const corrupt = createStorage('parent')
  const brokenBatch = corrupt.addBatch({ batchId: 'corrupt', result: { results: ['完整内容'] } })
  corrupt.tables.chunks.delete(brokenBatch.chunkKeys.at(-1))
  const corruptedHost = mount({ sessions: liveSessions({ parent: list() }), storageDomain: corrupt.storageDomain })
  const fromCorrupt = await corruptedHost.service.listDigest({ sessionId: 'parent' })
  assert.equal(fromCorrupt.ok, true)
  assert.equal(fromCorrupt.hasOrchestrateSource, false)
  assert.deepEqual(fromCorrupt.items, baseline.items)

  const tampered = createStorage('parent')
  const tamperedBatch = tampered.addBatch({ batchId: 'tampered', result: { results: ['原始内容'] } })
  tampered.tables.chunks.set(tamperedBatch.chunkKeys[0], { v: 1, text: '篡改内容' })
  const tamperedHost = mount({ sessions: liveSessions({ parent: list() }), storageDomain: tampered.storageDomain })
  const fromTampered = await tamperedHost.service.listDigest({ sessionId: 'parent' })
  assert.equal(fromTampered.ok, true)
  assert.equal(fromTampered.hasOrchestrateSource, false)
  assert.deepEqual(fromTampered.items, baseline.items)

  const sourceDown = mount({
    sessions: liveSessions({ parent: list() }),
    orchestratorDigestSource: { async listFinishedBatches() { throw new Error('source offline') } },
  })
  const fromSourceDown = await sourceDown.service.listDigest({ sessionId: 'parent' })
  assert.equal(fromSourceDown.ok, true)
  assert.equal(fromSourceDown.hasOrchestrateSource, false)
  assert.deepEqual(fromSourceDown.items, baseline.items)

  const sourceEmpty = mount({
    sessions: liveSessions({ parent: list() }),
    orchestratorDigestSource: { async listFinishedBatches() { return [] } },
  })
  const empty = await sourceEmpty.service.listDigest({ sessionId: 'parent' })
  assert.equal(empty.ok, true)
  assert.equal(empty.hasOrchestrateSource, true)
  assert.deepEqual(empty.items, baseline.items)

  const readFails = mount({
    sessions: liveSessions({ parent: list() }),
    orchestratorDigestSource: {
      async listFinishedBatches() { return [{ batchId: 'preview-only', status: 'completed', itemCount: 1, stageCount: 1, createdAt: 20, finishedAt: 21, preview: '已有摘要' }] },
      async readBatchText() { throw new Error('read failed') },
    },
  })
  const previewOnly = await readFails.service.listDigest({ sessionId: 'parent' })
  assert.equal(previewOnly.ok, true)
  assert.equal(previewOnly.hasOrchestrateSource, true)
  assert.equal(previewOnly.items.at(-1).id, 'b:preview-only')
  assert.equal(previewOnly.items.at(-1).preview, '已有摘要')
  const previewDetail = await readFails.service.getDigestDetail({ sessionId: 'parent', itemId: 'b:preview-only' })
  assert.equal(previewDetail.ok, true)
  assert.equal(previewDetail.item.sourceText, '已有摘要')
})

test('无效参数返回结构化 ok:false 错误，不抛异常也不触碰日志', async () => {
  const log = events()
  log.turn(1, 10)
  log.human(1, '有效消息', 11)
  const observed = []
  const sessionQuery = { async observeSession(id) { observed.push(id); return { events: log.finish() } } }
  const { service } = mount({ sessionQuery })
  for (const bad of [undefined, null, [], 'x', 42, true]) {
    assert.deepEqual(await service.listDigest(bad), { ok: false, error: 'input must be an object' })
    assert.deepEqual(await service.getDigestDetail(bad), { ok: false, error: 'input must be an object' })
  }
  for (const bad of [undefined, null, '', '   ', 42, {}, []]) {
    const res = await service.listDigest({ sessionId: bad })
    assert.equal(res.ok, false)
    assert.match(res.error, /sessionId/)
  }
  for (const bad of [-1, -Infinity, Infinity, NaN, '3', null, {}, true, []]) {
    const res = await service.listDigest({ sessionId: 's', afterSeq: bad })
    assert.equal(res.ok, false)
    assert.match(res.error, /afterSeq/)
  }
  for (const bad of [undefined, null, '', '   ', 42, {}, []]) {
    const res = await service.getDigestDetail({ sessionId: bad, itemId: 'u:2' })
    assert.equal(res.ok, false)
    assert.match(res.error, /sessionId/)
  }
  for (const bad of [undefined, null, '', '   ', 42, {}, []]) {
    const res = await service.getDigestDetail({ sessionId: 's', itemId: bad })
    assert.equal(res.ok, false)
    assert.match(res.error, /itemId/)
  }
  assert.deepEqual(observed, [])
  const ok = await service.listDigest({ sessionId: 'valid', afterSeq: 0 })
  assert.equal(ok.ok, true)
  assert.equal(ok.items.length, 1)
  assert.deepEqual(observed, ['valid'])
})

test('typert 晚于 sessions 就绪时自动注册 orchestratorDigest 与 Typert Remote，并在子 fiber 卸载时释放', async () => {
  const log = events()
  log.turn(1, 1000)
  log.human(1, '晚到的 Typert 也要能读到日志', 1001)
  log.assistant(1, '已注册并可用', 1002)
  const registrations = []
  const injections = []
  const childProvided = new Map()
  const childEffects = []
  const counts = { unregister: 0, unprovide: 0 }
  const warnings = []
  let storageLookups = 0
  const services = {
    sessions: liveSessions({ 'late-parent': log.finish() }),
    orchestratorDigestSource: { async listFinishedBatches() { return [] } },
    storageDomain: { get() { storageLookups += 1; throw new Error('mount must not open or read storage') } },
  }
  let typert
  const ctx = {
    get(key) { return key === 'typert' ? typert : services[key] },
    logger: { warn(message) { warnings.push(String(message)) } },
    inject(names, callback) {
      const fiber = { names: Array.from(names), callback, disposed: false }
      injections.push(fiber)
      return { dispose() { fiber.disposed = true } }
    },
  }
  apply(ctx)
  assert.deepEqual(inject, ['sessions', 'typert'])
  assert.equal(injections.length, 1)
  assert.deepEqual(injections[0].names, ['typert'])
  assert.equal(injections[0].disposed, false)
  assert.equal(registrations.length, 0)
  assert.equal(childProvided.size, 0)
  assert.deepEqual(warnings, [])

  typert = {
    register(payload) {
      registrations.push(payload)
      return () => { counts.unregister += 1 }
    },
  }
  const scopedCtx = {
    get(key) { return key === 'typert' ? typert : services[key] },
    provide(key, value) {
      childProvided.set(key, value)
      return () => {
        counts.unprovide += 1
        if (childProvided.get(key) === value) childProvided.delete(key)
      }
    },
    effect(callback) {
      const cleanup = callback()
      childEffects.push(cleanup)
      return cleanup
    },
    logger: ctx.logger,
  }
  injections[0].callback(scopedCtx)
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].package, DIGEST_REMOTE_PACKAGE)
  assert.equal(registrations[0].face, 'host')
  assert.deepEqual(registrations[0].invocations.map((entry) => entry.id), [
    'orchestratorDigest.listDigest', 'orchestratorDigest.getDigestDetail',
  ])
  const service = childProvided.get(DIGEST_REMOTE_NAMESPACE)
  assert.equal(service.typertRemote.service, service)
  assert.equal(service.typertRemote.serviceKey, DIGEST_REMOTE_NAMESPACE)
  assert.equal(childEffects.length, 1)
  assert.equal(typeof childEffects[0], 'function')
  assert.deepEqual(warnings, [])
  assert.equal(storageLookups, 0)

  const listed = await service.listDigest({ sessionId: 'late-parent' })
  assert.equal(listed.ok, true)
  assert.equal(listed.hasOrchestrateSource, true)
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0].preview, '晚到的 Typert 也要能读到日志')
  assert.equal(storageLookups, 0)

  await childEffects[0]()
  assert.deepEqual(counts, { unregister: 1, unprovide: 1 })
  assert.equal(childProvided.has(DIGEST_REMOTE_NAMESPACE), false)
  await childEffects[0]()
  assert.deepEqual(counts, { unregister: 1, unprovide: 1 })
  assert.deepEqual(warnings, [])
})

test('apply 在缺依赖或注册失败时安全退出并记录警告，effect 兜底可释放且清理错误可诊断', async () => {
  assert.doesNotThrow(() => apply({}))
  const noTypert = createContext({}, { withTypert: false })
  apply(noTypert.ctx)
  assert.equal(noTypert.provided.size, 0)
  assert.equal(noTypert.listeners.length, 0)
  assert.equal(noTypert.warnings.length, 1)
  assert.match(noTypert.warnings[0], /^orchestrator-digest: register skipped: Typert is unavailable \(@sshirkit\/dsh-orchestrator\/digest#host\)$/)
  const noProvide = createContext({}, { withProvide: false })
  apply(noProvide.ctx)
  assert.equal(noProvide.registrations.length, 0)
  assert.equal(noProvide.warnings.length, 1)
  assert.match(noProvide.warnings[0], /ctx\.provide is unavailable/)

  const registerFails = createContext({}, { registerError: true })
  apply(registerFails.ctx)
  await Promise.resolve()
  assert.equal(registerFails.provided.size, 0)
  assert.equal(registerFails.counts.unprovide, 1)
  assert.equal(registerFails.listeners.length, 0)
  assert.equal(registerFails.warnings.length, 1)
  assert.match(registerFails.warnings[0], /^orchestrator-digest: Typert Remote mount failed \(@sshirkit\/dsh-orchestrator\/digest#host\): register failed$/)

  const effectHost = createContext({}, { withOn: false, withEffect: true })
  apply(effectHost.ctx)
  assert.equal(effectHost.effects.length, 1)
  assert.equal(typeof effectHost.effects[0], 'function')
  assert.equal(effectHost.provided.has(DIGEST_REMOTE_NAMESPACE), true)
  await effectHost.effects[0]()
  assert.equal(effectHost.provided.has(DIGEST_REMOTE_NAMESPACE), false)
  assert.deepEqual(effectHost.counts, { unregister: 1, unprovide: 1 })
  await effectHost.effects[0]()
  assert.deepEqual(effectHost.counts, { unregister: 1, unprovide: 1 })
  assert.deepEqual(effectHost.warnings, [])

  const cleanupErrors = createContext({}, { unregisterError: true, unprovideError: true })
  apply(cleanupErrors.ctx)
  await cleanupErrors.listeners[0]()
  assert.deepEqual(cleanupErrors.counts, { unregister: 1, unprovide: 1 })
  assert.equal(cleanupErrors.provided.size, 0)
  assert.equal(cleanupErrors.warnings.length, 2)
  assert.equal(cleanupErrors.warnings.some((message) => message.includes('unregister failed')), true)
  assert.equal(cleanupErrors.warnings.some((message) => message.includes('unprovide failed')), true)
})
