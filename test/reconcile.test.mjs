import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createActionLedger,
  createRestartReconcilePreStep,
  evaluateWakeupGate,
  inspectHostChildState,
  inspectParentSettlementNotice,
  isAutoResumeMessage,
  makeParentNoticeActionKey,
  makeResumeActionKey,
  makeRetryActionKey,
  makeSettleActionKey,
  reconcileOnStartup,
  RESTART_RECONCILE_SOURCE_KIND,
  restartReconcileNoticeText,
} from '../lib/reconcile.js'
import { createWorktreeManager, isWorktreeLockedRecord } from '../lib/worktree.js'

const ids = { rootSessionId: 'root', parentId: 'parent', childId: 'child', attemptSeq: 2 }
const runId = 'run:4'
const settleKey = makeSettleActionKey({ ...ids, runId })
const resumeKey = makeResumeActionKey({ ...ids, interruptedRunId: runId })
const retryKey = makeRetryActionKey({ ...ids, failedRunId: runId })
const hostIdle = { presence: 'persisted-inactive', running: false, ownershipMismatch: false }
const turnEnd = (kind) => ({ type: 'turn/end', data: { reason: { kind } } })
const notFound = (code = 'SESSION_QUERY_SESSION_NOT_FOUND') => Object.assign(new Error('missing'), { code })
const nativeSource = (childId, stopReason) => ({ kind: 'subagent-settled', senderSessionId: childId, stopReason })
const emptyNotice = (checked) => ({ checked, delivered: false, via: null, messageId: null, stopReason: null, seq: null })

function observed(value, { id = 'child', signal } = {}) {
  const calls = []
  let disposed = 0
  const sessionQuery = {
    observeSession(sessionId, options) {
      assert.equal(sessionId, id)
      assert.equal(options.signal, signal)
      calls.push(sessionId)
      return Object.defineProperty(value, Symbol.dispose, {
        value() { disposed += 1 },
      })
    },
    readSession() { assert.fail('observeSession is available; must not call readSession') },
  }
  return { sessionQuery, calls, get disposed() { return disposed } }
}

test('四类幂等键区分根、子会话、运行和序号，并使用确定性缺省值', () => {
  assert.equal(settleKey, 'settle:root:child:run:4')
  assert.equal(resumeKey, 'resume:root:child:run:4')
  assert.equal(retryKey, 'retry:root:child:run:4:1')
  assert.equal(makeSettleActionKey({ parentId: 'p', childId: 'c', runId: '' }), 'settle:p:c:attempt-0')
  assert.equal(makeResumeActionKey({ childId: 'c', attemptSeq: 4 }), 'resume:unknown:c:attempt-4')
  assert.equal(makeRetryActionKey({ childId: 'c', retryOrdinal: 0 }), 'retry:unknown:c:attempt-0:0')
  assert.equal(makeParentNoticeActionKey({}), 'notice:unknown:unknown:generic:0')
  assert.equal(makeParentNoticeActionKey({ parentId: 'p', childId: 'c', kind: 'retry', seqOrId: 'msg' }),
    'notice:p:c:retry:msg')
})

test('账本提交 prepared → accepted → done，保留请求身份及写序', async () => {
  let time = 10
  const written = []
  const ledger = createActionLedger({ store: { putAction: (row) => written.push(row) }, now: () => time++ })
  assert.deepEqual(ledger.canInitiate(settleKey), { allowed: true, reason: 'new', record: null })
  assert.equal(ledger.hasProcessedRun('settle', { ...ids, runId }), false)
  const prepared = await ledger.prepare(settleKey, { ...ids, runId, detail: { offset: 1 } })
  assert.equal(prepared.ok, true)
  assert.equal(prepared.record.kind, 'settle')
  assert.match(prepared.record.requestId, /^req-[0-9a-f-]{36}$/)
  assert.equal(prepared.record.createdAt, 10)
  assert.equal(ledger.hasProcessedRun('settle', { ...ids, runId }), true)
  assert.equal(ledger.canInitiate(settleKey).reason, 'in-flight')
  assert.deepEqual(await ledger.prepare(settleKey), { ok: false, reason: 'in-flight', record: prepared.record })

  prepared.record.detail.offset = 99
  ledger.list()[0].detail.offset = 98
  ledger.canInitiate(settleKey).record.detail.offset = 97
  ledger.get(settleKey).detail.offset = 96
  written[0].detail.offset = 95
  assert.equal(ledger.get(settleKey).detail.offset, 1)

  const accepted = await ledger.markAccepted(settleKey, { requestId: 'not-the-request', messageId: 'msg' })
  assert.equal(accepted.requestId, prepared.record.requestId)
  assert.equal(accepted.messageId, 'msg')
  assert.equal(accepted.updatedAt, 11)
  assert.equal(ledger.canInitiate(settleKey).reason, 'already-accepted')
  assert.equal((await ledger.markUnknown(settleKey)).phase, 'accepted')
  await ledger.markDone(settleKey)
  assert.equal(ledger.canInitiate(settleKey).reason, 'already-done')
  assert.equal((await ledger.markAccepted(settleKey)).phase, 'done')
  assert.deepEqual(written.map((row) => row.phase), ['prepared', 'accepted', 'done'])
  assert.equal(await ledger.markDone('missing'), null)
})

test('unknown 默认禁止盲重发；显式允许后复用同一 requestId', async () => {
  const ledger = createActionLedger()
  const first = await ledger.prepare(resumeKey, { ...ids, interruptedRunId: runId, requestId: 'stable' })
  const unknown = await ledger.markUnknown(resumeKey, { detail: { reason: 'timeout' } })
  assert.equal(unknown.runId, runId)
  assert.equal(ledger.hasProcessedRun('resume', { ...ids, runId }), true)
  assert.equal(ledger.canInitiate(resumeKey).reason, 'delivery-unknown')
  assert.equal((await ledger.prepare(resumeKey)).ok, false)
  const restored = createActionLedger({ initialActions: ledger.list() })
  assert.deepEqual(restored.canInitiate(resumeKey, { allowRetryUnknown: true }), {
    allowed: true, reason: 'unknown-retry-allowed', record: unknown,
  })
  const again = await restored.prepare(resumeKey, { allowRetryUnknown: true, requestId: 'different' })
  assert.equal(again.ok, true)
  assert.equal(again.record.requestId, first.record.requestId)
  assert.equal(again.record.createdAt, first.record.createdAt)
  await restored.markDone(resumeKey)
  restored.hydrate([unknown])
  assert.equal(restored.canInitiate(resumeKey).reason, 'already-done')
  const second = createActionLedger()
  second.hydrate([unknown])
  await second.markDone(resumeKey)
  assert.equal(second.get(resumeKey).phase, 'done')
})

test('两次 prepare 并发时只允许一次，且必须等待落盘', async () => {
  const pending = Promise.withResolvers()
  const ledger = createActionLedger({ store: { putAction: () => pending.promise } })
  let ready = false
  const first = ledger.prepare(retryKey).then((result) => { ready = result.ok })
  assert.equal((await ledger.prepare(retryKey)).reason, 'in-flight')
  assert.equal(ready, false)
  pending.resolve(true)
  await first
  assert.equal(ready, true)
})

test('落盘抛错或拒绝写入时不授权任何投递，保留内存预留', async () => {
  const refused = createActionLedger({ store: { putAction: async () => false } })
  await assert.rejects(refused.prepare(resumeKey), /was not persisted/)
  assert.equal((await refused.prepare(resumeKey)).reason, 'in-flight')

  const broken = createActionLedger({ store: { putAction: async () => { throw new Error('io') } } })
  await assert.rejects(broken.prepare(retryKey), /io/)
  assert.equal((await broken.prepare(resumeKey)).reason, 'in-flight')
})

test('先取得在线运行态，不读取持久化观察；会话日志可补足游标', async () => {
  const host = await inspectHostChildState({
    childId: 'child',
    agents: { get: (id) => { assert.equal(id, 'child'); return { status: 'running' } } },
    sessions: { get: () => ({ log: [{ seq: 12 }] }) },
    sessionQuery: { observeSession: () => assert.fail('must not read historical events for a running child') },
  })
  assert.deepEqual(host, {
    childId: 'child', presence: 'live-running', alive: true, running: true, ownershipMismatch: false,
    lastTurnEndKind: null, headSeq: 12, evidenceSource: 'agents',
  })
})

test('在线闲置仍可补采证据并释放观察句柄；查询失效时保留在线事实', async () => {
  const signal = new AbortController().signal
  const observation = observed({ header: { parentSession: 'parent' }, events: [turnEnd('completed')] }, { signal })
  const agents = { get: () => ({ status: 'idle', headSeq: 8 }) }
  const host = await inspectHostChildState({ childId: 'child', agents, sessionQuery: observation.sessionQuery, signal })
  assert.equal(host.presence, 'live-idle')
  assert.equal(host.alive, true)
  assert.equal(host.running, false)
  assert.equal(host.lastTurnEndKind, 'completed')
  assert.equal(host.headSeq, 1)
  assert.equal(host.evidenceSource, 'agents+sessionQuery')
  assert.deepEqual(observation.calls, ['child'])
  assert.equal(observation.disposed, 1)

  for (const error of [new Error('io'), notFound()]) {
    const fallback = await inspectHostChildState({
      childId: 'child', agents, sessionQuery: { observeSession: () => { throw error } },
    })
    assert.equal(fallback.presence, 'live-idle')
    assert.equal(fallback.running, false)
    assert.equal(fallback.headSeq, 8)
    assert.equal(fallback.lastTurnEndKind, null)
    assert.equal(fallback.evidenceSource, 'agents')
  }
})

for (const lastTurnEndKind of ['completed', 'interrupted', 'aborted', null]) {
  test(`冷会话只读最后一条自身结束事件：${lastTurnEndKind ?? '无'}`, async () => {
    const ownEvents = lastTurnEndKind === null ? [{ type: 'turn/start' }] : [
      turnEnd('error'), { kind: 'turn/end', reason: { kind: lastTurnEndKind } }, { type: 'some/event' },
    ]
    const events = [turnEnd('completed'), ...ownEvents]
    const header = { parentSession: 'parent', rootSessionId: 'root' }
    const observation = observed({ session: header, inheritedEventCount: 1, events })
    const host = await inspectHostChildState({
      childId: 'child', expectedParentId: 'parent', expectedRootSessionId: 'root', sessionQuery: observation.sessionQuery,
    })
    assert.deepEqual(host, {
      childId: 'child', presence: 'persisted-inactive', alive: false, running: false, ownershipMismatch: false,
      lastTurnEndKind, headSeq: events.length, inheritedEventCount: 1, header, evidenceSource: 'sessionQuery',
    })
    assert.equal(observation.disposed, 1)
  })
}

test('无 observeSession 才回退 readSession，核对可证实的直接父与根归属', async () => {
  const sessionQuery = { async readSession(id) {
    assert.equal(id, 'child')
    return { header: { parentSession: 'parent', rootSessionId: 'root' }, events: [] }
  } }
  for (const [expectedParentId, expectedRootSessionId] of [['other', 'root'], ['parent', 'other']]) {
    const host = await inspectHostChildState({ childId: 'child', sessionQuery, expectedParentId, expectedRootSessionId })
    assert.equal(host.ownershipMismatch, true)
  }
})

test('明确不存在区别于查询不可用，持久探测不回退到其他接口', async () => {
  for (const code of ['SESSION_QUERY_SESSION_NOT_FOUND', 'SESSION_NOT_FOUND']) {
    const host = await inspectHostChildState({ childId: 'child', sessionQuery: {
      async observeSession() { throw notFound(code) },
      readSession: () => assert.fail('prior observation threw; readSession must not be used'),
    } })
    assert.equal(host.presence, 'not-found')
    assert.equal(host.alive, false)
    assert.equal(host.running, false)
    assert.equal(host.headSeq, 0)
  }
  for (const sessionQuery of [undefined, { readSession: () => null }]) {
    const host = await inspectHostChildState({ childId: 'child', sessionQuery })
    assert.equal(host.presence, 'unknown')
    assert.equal(host.running, null)
  }
})

test('取得观察句柄后解析日志异常，仍精确释放一次', async () => {
  const observation = observed({ get events() { throw new Error('malformed event log') } })
  const host = await inspectHostChildState({ childId: 'child', sessionQuery: observation.sessionQuery })
  assert.deepEqual(host, {
    childId: 'child', presence: 'unknown', alive: null, running: null, ownershipMismatch: false,
    lastTurnEndKind: null, headSeq: null, error: 'malformed event log', evidenceSource: 'unknown',
  })
  assert.equal(observation.disposed, 1)
})

test('观察成功后信号取消也释放句柄', async () => {
  const controller = new AbortController()
  let disposed = 0
  const host = await inspectHostChildState({ childId: 'child', signal: controller.signal, sessionQuery: {
    observeSession() {
      controller.abort()
      return { [Symbol.dispose]() { disposed += 1 } }
    },
  } })
  assert.equal(host.presence, 'unknown')
  assert.equal(disposed, 1)
})

test('父会话读取只命中指定子会话的原生 inbox 结算', async () => {
  const event = { type: 'agent/inbox/spliced', seq: 20, data: { inserted: [
    { id: 'mine', source: nativeSource('child', 'completed') },
    { id: 'foreign', source: nativeSource('other', 'error') },
  ] } }
  const observation = observed({ events: [event] }, { id: 'parent' })
  const result = await inspectParentSettlementNotice({ parentId: 'parent', childId: 'child', sessionQuery: observation.sessionQuery })
  assert.deepEqual(result, {
    checked: true, delivered: true, via: 'inbox', messageId: 'mine', stopReason: 'completed', seq: 20,
  })
  assert.equal(observation.disposed, 1)
})

test('兼容两种 user/message 结算格式并过滤继承和旧回合', async () => {
  const source = nativeSource('child', 'interrupted')
  const old = { type: 'user/message', data: { id: 'old', source } }
  const declared = { type: 'user/message', data: { messageId: 'new', source } }
  const nested = { type: 'user/message', data: { message: { id: 'nested', source } } }
  const inspect = (events, afterSeq, inheritedEventCount = 0) => inspectParentSettlementNotice({
    parentId: 'parent', childId: 'child', afterSeq, sessionQuery: { readSession: () => ({ events, inheritedEventCount }) },
  })
  assert.deepEqual(await inspect([old, nested], 1), {
    checked: true, delivered: true, via: 'user-message', messageId: 'nested', stopReason: 'interrupted', seq: 2,
  })
  assert.equal((await inspect([old, declared], 1)).messageId, 'new')
  assert.deepEqual(await inspect([old, declared], 2), emptyNotice(true))
  assert.deepEqual(await inspect([old], 0, 1), emptyNotice(true))
})

test('父会话不可查返回 unchecked，并释放解析失败的观察句柄', async () => {
  const observation = observed({ get inheritedEventCount() { throw new Error('unreadable') } }, { id: 'parent' })
  const result = await inspectParentSettlementNotice({ parentId: 'parent', childId: 'child', sessionQuery: observation.sessionQuery })
  assert.deepEqual(result, emptyNotice(false))
  assert.equal(observation.disposed, 1)
  assert.deepEqual(await inspectParentSettlementNotice({ parentId: 'parent', childId: 'child' }), emptyNotice(false))
})

function gate(kind, options = {}) {
  return evaluateWakeupGate({ ...ids, runId, kind, hostState: hostIdle, ...options })
}

test('唤醒门禁先核查回收锁、运行态、归属和存在性，再查账本', () => {
  const actionLedger = { canInitiate: () => assert.fail('host checks must precede action checks') }
  const running = { running: true, ownershipMismatch: true }
  assert.deepEqual(gate('retry', { hostState: running, worktrees: { isChildLocked: () => true }, actionLedger }),
    { allowed: false, reason: 'worktree-child-locked' })
  assert.equal(gate('resume', { hostState: running, actionLedger }).reason, 'already-running')
  assert.equal(gate('resume', { hostState: { presence: 'unknown' }, actionLedger }).reason, 'host-state-unverified')
  assert.equal(gate('resume', { hostState: { ...hostIdle, ownershipMismatch: true }, actionLedger }).reason, 'host-state-unverified')
  assert.equal(gate('resume', { hostState: { presence: 'not-found' }, actionLedger }).reason, 'child-not-found')
  assert.deepEqual(gate('resume'), { allowed: true, reason: 'ok', actionKey: resumeKey, resumeKey, retryKey: null })
  assert.deepEqual(gate('retry'), { allowed: true, reason: 'ok', actionKey: retryKey, resumeKey, retryKey })
})

for (const [first, second] of [['resume', 'retry'], ['retry', 'resume']]) {
  test(`并发 ${first} → ${second}：即使门检均先通过，实际预留仍互斥`, async () => {
    const actionLedger = createActionLedger()
    const firstGate = gate(first, { actionLedger })
    const secondGate = gate(second, { actionLedger })
    assert.equal(firstGate.allowed, true)
    assert.equal(secondGate.allowed, true)
    const firstWrite = actionLedger.prepare(firstGate.actionKey)
    assert.deepEqual(gate(second, { actionLedger }), { allowed: false, reason: 'in-flight' })
    const secondWrite = actionLedger.prepare(secondGate.actionKey)
    assert.equal((await firstWrite).ok, true)
    assert.equal((await secondWrite).ok, false)

    await actionLedger.markUnknown(firstGate.actionKey)
    assert.equal(gate(second, { actionLedger }).reason, 'delivery-unknown')
    assert.equal(gate(first, { actionLedger }).reason, 'delivery-unknown')
    const restarted = createActionLedger({ initialActions: actionLedger.list() })
    assert.equal(gate(second, { actionLedger: restarted }).reason, 'delivery-unknown')
    await actionLedger.markAccepted(firstGate.actionKey)
    assert.equal(gate(second, { actionLedger }).reason, 'already-accepted')
  })
}

const at = 100
const delegate = (childId, patch = {}) => ({
  ...ids, childId, runId, leaseId: `lease-${childId}`, dispatchState: 'running', auditState: 'pending', ...patch,
})
const lease = (childId, patch = {}) => ({
  leaseId: `lease-${childId}`, ownerKind: 'delegate', ownerId: childId, parentId: 'parent', expiresAt: at + 1, ...patch,
})

function startupAdapters(snapshot, { hostEvents = {}, online = {}, listedWorktrees } = {}) {
  const calls = []
  const updated = []
  const active = new Map()
  const opts = {
    snapshot, now: () => at,
    worktrees: {
      hydrateRecords: (rows) => calls.push(['worktrees', rows]),
      ...(listedWorktrees === undefined ? {} : {
        list: () => { calls.push(['worktrees-list']); return listedWorktrees },
      }),
    },
    leases: {
      hydrateLeases(rows, options) {
        calls.push(['leases', rows, options])
        const expiredLeaseIds = []
        for (const row of rows) {
          if (row.expiresAt <= options.now) expiredLeaseIds.push(row.leaseId)
          else active.set(row.leaseId, row)
        }
        return { expiredLeaseIds }
      },
      list: () => [...active.values()],
      get: (id) => active.get(id),
      release: (id) => { calls.push(['release', id]); active.delete(id) },
    },
    timeline: {
      hydrateEntries: (rows) => calls.push(['timeline', rows]),
      upsert: (row) => calls.push(['upsert', row.childId]),
    },
    retry: { hydrateState: (rows, options) => calls.push(['retry', rows, options]) },
    supervise: { hydrateCursor: (...args) => calls.push(['cursor', ...args]) },
    store: {
      async putDelegate(row) { updated.push(row); calls.push(['delegate', row.childId]) },
      async deleteLeases(idsToDelete) { calls.push(['delete-batch', idsToDelete]) },
      async deleteLease(id) { calls.push(['delete', id]) },
      putAction: () => assert.fail('startup readback must not mark actions settled from native markers'),
    },
    agents: { get: (id) => { calls.push(['probe-agent', id]); return online[id] } },
    sessionQuery: {
      observeSession(id) {
        calls.push(['observe', id])
        if (hostEvents[id] instanceof Error) throw hostEvents[id]
        if (!hostEvents[id]) throw notFound()
        return { ...hostEvents[id], [Symbol.dispose]() { calls.push(['dispose', id]) } }
      },
    },
    onReattachRunning: (row, host) => calls.push(['reattach', row.childId, host.presence]),
    onDelegateReconciled: (row, host, outcome) => calls.push(['outcome', row.childId, host.presence, outcome]),
  }
  return { opts, calls, updated, active }
}

test('热重载先水合保护层、重试和去重账本，再重挂运行中的会话与原巡检游标', async () => {
  const child = delegate('child', {
    watchCursor: { runId, lastSeq: 8 },
    retry: { records: [{ childId: 'child', retries: 1, fastFailures: 1, attemptStartedAt: 80 }], seenRuns: ['earlier-run'] },
  })
  const snapshot = {
    worktrees: [{ id: 'worktree-1', locked: true }], delegates: [child],
    leases: [lease('child'), lease('expired', { expiresAt: at })],
    actions: [{ key: settleKey, kind: 'settle', phase: 'done', runId }],
  }
  const { opts, calls, updated, active } = startupAdapters(snapshot, { online: { child: { status: 'running', headSeq: 14 } } })
  const ledger = createActionLedger()
  const { summary, actionLedger } = await reconcileOnStartup({ ...opts, actionLedger: ledger })
  assert.equal(actionLedger, ledger)
  assert.equal(actionLedger.hasProcessedRun('settle', { ...ids, runId }), true)
  assert.deepEqual(calls, [
    ['worktrees', snapshot.worktrees],
    ['leases', snapshot.leases, { now: at }],
    ['delete-batch', ['lease-expired']],
    ['timeline', snapshot.delegates],
    ['retry', { records: [{
      childId: 'child', parentId: 'parent', label: undefined, retries: 1, fastFailures: 1, attemptStartedAt: 80,
    }], seenRuns: [{ runId: 'earlier-run', childId: 'child' }, runId] }, { now: at }],
    ['probe-agent', 'child'],
    ['cursor', 'child', child.watchCursor, { currentRunId: runId, currentHeadSeq: 14, now: at }],
    ['reattach', 'child', 'live-running'],
  ])
  assert.deepEqual(summary, {
    reattachedRunning: 1, settledDuringOffline: 0, interruptedChildren: 0, lostChildren: 0,
    unknownChildren: 0, keptLeases: 1, releasedLeases: 0, expiredLeases: 1,
  })
  assert.deepEqual(updated, [])
  assert.deepEqual([...active.keys()], ['lease-child'])
})

test('冷重启按证据标注终态，历史审计 pending 不阻止释租或触发重发', async () => {
  const kinds = new Map([
    ['child', 'interrupted'], ['no-end', null], ['done', 'completed'], ['abort', 'aborted'],
    ['broken', 'error'], ['blocked', 'blocked'], ['exhausted', 'max-tokens'],
  ])
  const delegates = [...kinds.keys()].map((childId) => delegate(childId, { parentNoticeAfterSeq: 1 }))
  const snapshot = { delegates, leases: [...kinds.keys()].map((id) => lease(id)) }
  const observations = Object.fromEntries([...kinds].map(([id, kind]) => [id, {
    header: { parentSession: 'parent' },
    inheritedEventCount: 1,
    events: [turnEnd('completed'), ...(kind ? [turnEnd(kind)] : [])],
  }]))
  observations.parent = { events: [
    { type: 'user/message', data: { source: nativeSource('no-end', 'completed') } },
    { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'n', source: nativeSource('child', 'completed') }] } },
  ] }
  const { opts, calls, updated, active } = startupAdapters(snapshot, { hostEvents: observations, online: { abort: { status: 'idle' } } })
  const { summary } = await reconcileOnStartup(opts)
  assert.equal(summary.interruptedChildren, 2)
  assert.equal(summary.settledDuringOffline, 5)
  assert.equal(summary.releasedLeases, 7)
  assert.equal(summary.reattachedRunning, 0)
  assert.equal(active.size, 0)
  assert.deepEqual(updated.map(({ childId, dispatchState, stopReason }) => [childId, dispatchState, stopReason]), [
    ['child', 'interrupted', 'interrupted'], ['no-end', 'interrupted', 'interrupted'], ['done', 'completed', 'completed'],
    ['abort', 'aborted', 'aborted'], ['broken', 'failed', 'error'], ['blocked', 'failed', 'blocked'],
    ['exhausted', 'failed', 'max-tokens'],
  ])
  assert.ok(updated.every((row) => row.leaseState === 'released' && !Object.hasOwn(row, 'incomplete')))
  assert.ok(delegates.every((row) => row.auditState === 'pending'))
  assert.equal(updated[0].nativeNoticeDetected, true)
  assert.equal(updated[1].nativeNoticeDetected, undefined)
  assert.ok(calls.some((call) => call[0] === 'outcome' && call[1] === 'child' && call[3] === 'interrupted'))
  assert.ok(calls.some((call) => call[0] === 'outcome' && call[1] === 'done' && call[3] === 'settled-offline'))
  assert.equal(calls.filter((call) => call[0] === 'dispose').length, 14)
})

test('只在明确缺失时记 lost，查询不可用/报错和归属矛盾保持租约及原状态', async () => {
  const childIds = ['missing', 'corrupt', 'foreign']
  const snapshot = { delegates: childIds.map((id) => delegate(id)), leases: childIds.map((id) => lease(id)) }
  const { opts, calls, updated, active } = startupAdapters(snapshot, { hostEvents: {
    missing: notFound(), corrupt: new Error('bad read'), foreign: { header: { parentSession: 'other' }, events: [] },
  } })
  const summary = (await reconcileOnStartup(opts)).summary
  assert.equal(summary.lostChildren, 1)
  assert.equal(summary.unknownChildren, 2)
  assert.equal(summary.keptLeases, 2)
  assert.equal(updated.length, 1)
  assert.equal(updated[0].childId, 'missing')
  assert.equal(updated[0].dispatchState, 'lost')
  assert.equal(updated[0].leaseState, 'released')
  assert.deepEqual([...active.keys()], ['lease-corrupt', 'lease-foreign'])
  assert.deepEqual(calls.filter((call) => call[0] === 'release'), [['release', 'lease-missing']])

  const unavailable = startupAdapters(snapshot)
  const unavailableSummary = (await reconcileOnStartup({ ...unavailable.opts, sessionQuery: undefined })).summary
  assert.equal(unavailableSummary.keptLeases, 3)
  assert.equal(unavailableSummary.unknownChildren, 3)
  assert.equal(unavailable.updated.length, 0)
})

test('孤立租约只对明确停止或缺失释放；未知、运行、外部 owner 与归属冲突仍护锁', async () => {
  const leases = [lease('gone'), lease('inactive'), lease('busy'), lease('uncertain'), lease('other'),
    lease('batch', { ownerKind: 'orchestrate' })]
  const { opts, calls, active } = startupAdapters({ delegates: [], leases }, {
    online: { busy: { status: 'running' } },
    hostEvents: {
      inactive: { events: [turnEnd('completed')], header: { parentSession: 'parent' } },
      uncertain: new Error('unavailable'), other: { header: { parentSession: 'foreign' }, events: [] },
    },
  })
  const summary = (await reconcileOnStartup(opts)).summary
  assert.equal(summary.releasedLeases, 2)
  assert.equal(summary.keptLeases, 4)
  assert.deepEqual([...active.keys()], ['lease-busy', 'lease-uncertain', 'lease-other', 'lease-batch'])
  assert.ok(!calls.some((call) => call[1] === 'batch'))
})

test('终态无待办者不探测；矛盾的租约 owner 不会被委派或孤立检查释放', async () => {
  const snapshot = {
    delegates: [delegate('clean', { dispatchState: 'completed', auditState: 'passed', leaseId: null }), delegate('child')],
    leases: [lease('child', { ownerId: 'elsewhere' })],
  }
  const { opts, calls } = startupAdapters(snapshot)
  const summary = (await reconcileOnStartup(opts)).summary
  assert.equal(summary.keptLeases, 1)
  assert.equal(summary.unknownChildren, 1)
  assert.ok(!calls.some((call) => call[1] === 'clean' || call[1] === 'elsewhere'))
})

test('冷重启自愈：已终态且推进到新运行的过期唤醒被清空并标 done', async () => {
  const wakeKey = resumeKey // resume:root:child:run:4, reserved for the prior run
  const snapshot = {
    delegates: [delegate('child', { dispatchState: 'ended', leaseId: null, runId: 'run:5', wakeActionKey: wakeKey })],
    actions: [{ key: wakeKey, kind: 'resume', phase: 'accepted', runId, parentId: 'parent', childId: 'child', attemptSeq: 2 }],
  }
  const { opts, updated, calls } = startupAdapters(snapshot)
  const written = []
  const actionLedger = createActionLedger({ store: { putAction: (row) => written.push(row) } })
  const notified = []
  opts.onDelegateUpdated = (...args) => notified.push(args)
  await reconcileOnStartup({ ...opts, actionLedger })
  assert.equal(updated.length, 1, 'the healed terminal record is persisted once')
  const healed = updated[0]
  assert.equal(healed.wakeActionKey, null)
  assert.equal(healed.dispatchState, 'ended')
  assert.equal(healed.runId, 'run:5')
  assert.equal(healed.updatedAt, at)
  assert.deepEqual(calls.filter((call) => call[0] === 'delegate'), [['delegate', 'child']])
  assert.equal(calls.some((call) => call[0] === 'probe-agent' || call[0] === 'observe'), false,
    'a terminal record with no lease or checkout is not probed')
  assert.equal(notified.length, 1)
  assert.deepEqual(notified[0], [healed, null, 'stale-wakeup-cleared'])
  assert.equal(actionLedger.get(wakeKey).phase, 'done')
  assert.deepEqual(written.map((row) => [row.key, row.phase]), [[wakeKey, 'done']])
})

test('冷重启自愈：缺失或已终态的唤醒动作可清空，但运行未推进或非终态记录绝不自愈', async () => {
  // Missing wake action and done wake action are stale evidence too.
  for (const [label, action] of [
    ['missing', undefined],
    ['done', { key: resumeKey, kind: 'resume', phase: 'done', runId, parentId: 'parent', childId: 'child', attemptSeq: 2 }],
  ]) {
    const { opts, updated } = startupAdapters({
      delegates: [delegate('child', { dispatchState: 'ended', leaseId: null, runId: 'run:5', wakeActionKey: resumeKey })],
      actions: action ? [action] : [],
    })
    await reconcileOnStartup(opts)
    assert.equal(updated.length, 1, label)
    assert.equal(updated[0].wakeActionKey, null, label)
  }

  // Still accepted on the same run: no new run was observed, so keep the anti-reentry lock.
  const sameRun = {
    delegates: [delegate('child', { dispatchState: 'ended', leaseId: null, runId, wakeActionKey: resumeKey })],
    actions: [{ key: resumeKey, kind: 'resume', phase: 'accepted', runId, parentId: 'parent', childId: 'child', attemptSeq: 2 }],
  }
  for (const readOnly of [false, true]) {
    const { opts, updated, calls } = startupAdapters(sameRun)
    const actionLedger = createActionLedger({ store: { putAction: () => assert.fail('must not rewrite an accepted wake') } })
    const notified = []
    opts.onDelegateUpdated = (...args) => notified.push(args)
    await reconcileOnStartup({ ...opts, actionLedger, readOnly })
    assert.equal(updated.length, 0, 'unadvanced wake is never healed')
    assert.deepEqual(notified, [])
    assert.equal(calls.some((call) => call[0] === 'delegate'), false)
    assert.equal(actionLedger.get(resumeKey).phase, 'accepted')
  }

  // Non-terminal dispatch state is never healed, even when its run looks advanced.
  const active = startupAdapters({
    delegates: [delegate('child', { dispatchState: 'running', runId: 'run:5', wakeActionKey: resumeKey })],
    leases: [lease('child')],
    actions: [{ key: resumeKey, kind: 'resume', phase: 'accepted', runId, parentId: 'parent', childId: 'child', attemptSeq: 2 }],
  }, { online: { child: { status: 'running' } } })
  const activeLedger = createActionLedger({ store: { putAction: () => assert.fail('must not settle an active wake') } })
  await reconcileOnStartup({ ...active.opts, actionLedger: activeLedger })
  assert.equal(active.updated.length, 0)
  assert.equal(activeLedger.get(resumeKey).phase, 'accepted')
  assert.deepEqual(active.calls.filter((call) => call[0] === 'reattach'), [['reattach', 'child', 'live-running']])
})

test('按 ownerId 同样关联租约，避免孤立租约绕过委派的根归属检查', async () => {
  const snapshot = { delegates: [delegate('child', { leaseId: null })], leases: [lease('child')] }
  const { opts, calls, active, updated } = startupAdapters(snapshot, {
    hostEvents: { child: { header: { parentSession: 'parent', rootSessionId: 'different' }, events: [] } },
  })
  const { summary } = await reconcileOnStartup(opts)
  assert.equal(summary.unknownChildren, 1)
  assert.equal(summary.keptLeases, 1)
  assert.equal(updated.length, 0)
  assert.equal(active.size, 1)
  assert.deepEqual(calls.filter((call) => call[0] === 'observe'), [['observe', 'child']])
})

test('租约管理器不认可的过期记录不绕过其校验直接删除', async () => {
  const row = lease('orphan', { ownerKind: 'orchestrate', expiresAt: at })
  const deleted = []
  const { summary } = await reconcileOnStartup({
    snapshot: { leases: [row] }, now: () => at,
    leases: { hydrateLeases: () => ({ expiredLeaseIds: [] }) },
    store: { deleteLeases: (rows) => deleted.push(...rows) },
  })
  assert.equal(summary.expiredLeases, 0)
  assert.equal(summary.keptLeases, 1)
  assert.deepEqual(deleted, [])
})

function inactiveChild(parentId, kind = null) {
  return { header: { parentSession: parentId }, events: kind === null ? [] : [turnEnd(kind)] }
}

test('对账按父聚合五类受影响子代理并计入水合后的未关闭工作树，忽略无效父标识', async () => {
  const alpha = 'alpha-parent'
  const beta = '2'
  const gamma = '10'
  const delegates = [
    delegate('a-run', { parentId: alpha }),
    delegate('a-lost', { parentId: alpha }),
    delegate('a-int', { parentId: alpha }),
    delegate('a-settled', { parentId: alpha }),
    delegate('a-unknown', { parentId: alpha }),
    delegate('b-run-1', { parentId: beta }),
    delegate('b-run-2', { parentId: beta }),
    delegate('b-wake-unknown', { parentId: beta, wakeActionKey: 'retry:unresolved' }),
    delegate('b-lost', { parentId: beta }),
    delegate('inv-empty', { parentId: '', leaseId: null }),
    delegate('inv-number', { parentId: 42, leaseId: null }),
    delegate('inv-null', { parentId: null, leaseId: null }),
  ]
  const leases = [
    ...['a-run', 'a-lost', 'a-int', 'a-settled', 'a-unknown'].map((id) => lease(id, { parentId: alpha })),
    ...['b-run-1', 'b-run-2', 'b-wake-unknown', 'b-lost'].map((id) => lease(id, { parentId: beta })),
  ]
  const listedWorktrees = [
    { id: 'wt-active', parentId: alpha, state: 'active' },
    { id: 'wt-ready', parentId: alpha, state: 'ready_for_review' },
    { id: 'wt-merged', parentId: alpha, state: 'merged' },
    { id: 'wt-discarded', parentId: alpha, state: 'discarded' },
    { id: 'wt-archived', parentId: alpha, state: 'archived' },
    { id: 'wt-conflict', parentId: beta, state: 'merge_conflict' },
    { id: 'wt-cleanup', parentId: gamma, state: 'cleanup_failed' },
    { id: 'wt-inv-empty', parentId: '', state: 'active' },
    { id: 'wt-inv-number', parentId: 42, state: 'active' },
    { id: 'wt-inv-null', parentId: null, state: 'active' },
  ]
  const online = Object.fromEntries(['a-run', 'b-run-1', 'b-run-2', 'inv-empty', 'inv-number', 'inv-null']
    .map((id) => [id, { status: 'running', headSeq: 3 }]))
  const hostEvents = {
    'a-int': inactiveChild(alpha, 'interrupted'),
    'a-settled': inactiveChild(alpha, 'completed'),
    'a-unknown': new Error('unavailable'),
    'b-wake-unknown': inactiveChild(beta),
  }
  const { opts, calls } = startupAdapters({ delegates, leases, worktrees: listedWorktrees }, {
    hostEvents, online, listedWorktrees,
  })
  const result = await reconcileOnStartup(opts)
  assert.deepEqual(result.affectedParentIds, ['10', '2', 'alpha-parent'])
  assert.deepEqual(result.affectedParents, {
    [gamma]: {
      reattachedRunning: 0, settledDuringOffline: 0, interruptedChildren: 0, lostChildren: 0,
      unknownChildren: 0, openWorktrees: 1,
    },
    [beta]: {
      reattachedRunning: 2, settledDuringOffline: 0, interruptedChildren: 0, lostChildren: 1,
      unknownChildren: 1, openWorktrees: 1,
    },
    [alpha]: {
      reattachedRunning: 1, settledDuringOffline: 1, interruptedChildren: 1, lostChildren: 1,
      unknownChildren: 1, openWorktrees: 2,
    },
  })
  assert.equal(Object.getPrototypeOf(result.affectedParents), Object.prototype)
  assert.equal(Object.keys(result.affectedParents).length, 3)
  assert.deepEqual(result.summary, {
    reattachedRunning: 6, settledDuringOffline: 1, interruptedChildren: 1, lostChildren: 2,
    unknownChildren: 2, keptLeases: 5, releasedLeases: 4, expiredLeases: 0,
  })
  const names = calls.map((call) => call[0])
  for (const hydration of ['worktrees', 'leases', 'timeline', 'retry']) {
    assert.ok(names.indexOf('worktrees-list') > names.indexOf(hydration), hydration)
  }
})

test('受影响父映射把特殊键保存为普通对象的自有属性，不污染对象原型', async () => {
  const parentIds = ['__proto__', 'constructor', 'toString']
  const listedWorktrees = parentIds.map((parentId, index) => ({
    id: `wt-special-${index}`, parentId, state: 'active',
  }))
  const { opts } = startupAdapters({ worktrees: listedWorktrees }, { listedWorktrees })
  const result = await reconcileOnStartup(opts)
  assert.deepEqual(result.affectedParentIds, parentIds)
  assert.equal(Object.getPrototypeOf(result.affectedParents), Object.prototype)
  assert.equal(Object.keys(result.affectedParents).length, parentIds.length)
  for (const parentId of parentIds) {
    assert.equal(Object.hasOwn(result.affectedParents, parentId), true, parentId)
    assert.deepEqual(result.affectedParents[parentId], {
      reattachedRunning: 0, settledDuringOffline: 0, interruptedChildren: 0, lostChildren: 0,
      unknownChildren: 0, openWorktrees: 1,
    }, parentId)
  }
  assert.equal(Object.prototype.openWorktrees, undefined)
  assert.equal(({}).openWorktrees, undefined)
})

test('只读对账仍返回受影响父统计与未关闭工作树，且不写回或释租', async () => {
  const parent = 'readonly-parent'
  const delegates = ['ro-run', 'ro-unknown', 'ro-int', 'ro-done']
    .map((childId) => delegate(childId, { parentId: parent }))
  const leases = delegates.map((row) => lease(row.childId, { parentId: parent }))
  const listedWorktrees = [
    { id: 'wt-run', parentId: parent, state: 'active' },
    { id: 'wt-cleanup', parentId: parent, state: 'cleanup_failed' },
    { id: 'wt-merged', parentId: parent, state: 'merged' },
  ]
  const { opts, calls, updated, active } = startupAdapters({ delegates, leases, worktrees: listedWorktrees }, {
    online: { 'ro-run': { status: 'running', headSeq: 2 } },
    hostEvents: {
      'ro-unknown': new Error('unavailable'),
      'ro-int': inactiveChild(parent, 'interrupted'),
      'ro-done': inactiveChild(parent, 'completed'),
    },
    listedWorktrees,
  })
  const result = await reconcileOnStartup({ ...opts, readOnly: true })
  assert.deepEqual(result.affectedParentIds, [parent])
  assert.deepEqual(result.affectedParents, {
    [parent]: {
      reattachedRunning: 1, settledDuringOffline: 0, interruptedChildren: 0, lostChildren: 0,
      unknownChildren: 1, openWorktrees: 2,
    },
  })
  assert.equal(result.summary.reattachedRunning, 1)
  assert.equal(result.summary.unknownChildren, 1)
  assert.equal(result.summary.settledDuringOffline, 0)
  assert.equal(result.summary.interruptedChildren, 0)
  assert.equal(result.summary.releasedLeases, 0)
  assert.deepEqual(updated, [])
  assert.equal(active.size, 4)
  assert.equal(calls.filter((call) => call[0] === 'worktrees-list').length, 1)
})

test('保护层水合不完整时自动只读也附父统计，未验证回调只触发一次', async () => {
  const parent = 'auto-readonly-parent'
  const listedWorktrees = [{ id: 'wt-auto', parentId: parent, state: 'merge_conflict' }]
  const { opts, updated, active } = startupAdapters({
    delegates: [delegate('auto-run', { parentId: parent })],
    leases: [lease('auto-run', { parentId: parent })],
    worktrees: listedWorktrees,
  }, { online: { 'auto-run': { status: 'running', headSeq: 1 } }, listedWorktrees })
  const hydrate = opts.worktrees.hydrateRecords
  opts.worktrees.hydrateRecords = (rows) => { hydrate(rows); return { skipped: 1 } }
  let unverified = 0
  opts.onProtectionUnverified = () => { unverified += 1 }
  const result = await reconcileOnStartup(opts)
  assert.equal(unverified, 1)
  assert.deepEqual(result.affectedParentIds, [parent])
  assert.deepEqual(result.affectedParents, {
    [parent]: {
      reattachedRunning: 1, settledDuringOffline: 0, interruptedChildren: 0, lostChildren: 0,
      unknownChildren: 0, openWorktrees: 1,
    },
  })
  assert.deepEqual(updated, [])
  assert.equal(active.size, 1)
})

test('启动对账安全保留终态子代理的 synced 可复用工作树：不探测、不重审、不误删', async () => {
  const parent = 'synced-parent'
  const tree = {
    id: 'wt-synced', parentId: parent, childId: 'synced-child', state: 'synced',
    baseCommit: 'realigned-sha', mergeCommit: 'realigned-sha', lastMergeCommit: 'realigned-sha',
    cleaned: false, locked: false, updatedAt: at,
  }
  const manager = createWorktreeManager()
  assert.equal(manager.hydrateRecords([tree]).restored, 1)
  const snapshot = {
    worktrees: [tree],
    delegates: [delegate('synced-child', { parentId: parent, dispatchState: 'ended', leaseId: null, worktreeId: tree.id })],
    leases: [],
  }
  const { opts, calls, updated } = startupAdapters(snapshot, { listedWorktrees: manager.list() })
  opts.worktrees = {
    hydrateRecords: (rows) => manager.hydrateRecords(rows),
    list: () => manager.list(),
    get: (id) => manager.get(id),
  }
  const result = await reconcileOnStartup(opts)
  // A synced tree is neither an open checkout nor a pending review, so the parent is not flagged.
  assert.deepEqual(result.affectedParentIds, [])
  assert.deepEqual(result.affectedParents, {})
  assert.deepEqual(result.summary, {
    reattachedRunning: 0, settledDuringOffline: 0, interruptedChildren: 0, lostChildren: 0,
    unknownChildren: 0, keptLeases: 0, releasedLeases: 0, expiredLeases: 0,
  })
  assert.deepEqual(updated, [], 'no terminal rewrite or deletion is issued for the synced tree')
  assert.equal(calls.some((call) => call[0] === 'probe-agent' || call[0] === 'observe'), false,
    'a terminal child with no lease and a non-active checkout is skipped without host probing')
  const row = manager.get(tree.id)
  assert.equal(row.state, 'synced')
  assert.equal(row.mergeCommit, 'realigned-sha')
  assert.equal(row.cleaned, false)
  assert.equal(row.closedAt ?? null, null)
  assert.equal(isWorktreeLockedRecord(row), false, 'a pathless test row is not semantically locked')
  assert.equal(manager.list({ includeClosed: false }).length, 1, 'a synced tree stays visible for cleanup')
})
const restartDetail = {
  reattachedRunning: 2, settledDuringOffline: 3, interruptedChildren: 1, lostChildren: 4,
  unknownChildren: 5, openWorktrees: 6,
}

function rootAgent() {
  return { id: 'root-agent', session: { header: {} }, options: {} }
}

function restartPayload(overrides = {}) {
  return {
    agent: rootAgent(),
    step: 1,
    turn: 'turn-7',
    messages: [{ id: 'incoming-1', role: 'user', content: 'new request' }],
    ...overrides,
  }
}

function continuing(messages) {
  return { kind: 'continue', messages: messages ?? [{ id: 'previous-1', role: 'assistant', content: 'previous work' }] }
}

function autoResumeMessage(text = 'Previous children stopped. Continue them or delegate again.') {
  return { role: 'user', source: { kind: 'session-auto-resume' }, content: [{ type: 'text', text }] }
}

function restartHarness({ pending = true, logger } = {}) {
  const pendingParents = new Map(pending ? [['root-agent', true]] : [])
  const made = []
  const warned = []
  const counts = { load: 0, detail: 0, managed: 0, turn: 0 }
  const control = { turnArgs: null }
  control.detail = async () => restartDetail
  control.create = (input) => ({ role: 'user', ...input, hostCreated: true })
  control.managed = () => true
  control.active = () => false
  control.load = async () => ({
    createUserMessage: (input) => {
      made.push(input)
      return control.create(input)
    },
  })
  const options = {
    pendingParents,
    getParentDetail: async (id) => { counts.detail += 1; return control.detail(id) },
    hasManagedState: (id) => { counts.managed += 1; return control.managed(id) },
    loadLlm: async () => { counts.load += 1; return control.load() },
    logger: logger ?? { warn(message) { warned.push(message) } },
    supervisionTurnState: {
      isTurnActive(id, turn) {
        counts.turn += 1
        control.turnArgs = [id, turn]
        return control.active(id, turn)
      },
    },
  }
  const preStep = createRestartReconcilePreStep(options)
  return { pendingParents, made, warned, counts, control, options, preStep }
}

test('isAutoResumeMessage 只认自动续跑来源或文本指纹，兼容文本包装并忽略非文本部件', () => {
  assert.equal(isAutoResumeMessage({ source: { kind: 'session-auto-resume' } }), true)
  assert.equal(isAutoResumeMessage({ source: { kind: 'auto-resume' }, content: [] }), true)
  assert.equal(isAutoResumeMessage({ source: { kind: 'subagent-settled' }, content: 'ordinary' }), false)
  assert.equal(isAutoResumeMessage({ source: { kind: 42 }, content: 'ordinary' }), false)
  assert.equal(isAutoResumeMessage(null), false)
  assert.equal(isAutoResumeMessage('continue them or delegate again'), true)
  assert.equal(isAutoResumeMessage({ content: 'PLEASE Continue Them\n OR delegate again now' }), true)
  assert.equal(isAutoResumeMessage({ content: [
    { type: 'text', text: 'prefix' }, { type: 'text', text: 'Continue them or delegate again' },
  ] }), true)
  assert.equal(isAutoResumeMessage({ content: { type: 'text', text: 'continue them or delegate again' } }), true)
  assert.equal(isAutoResumeMessage({ content: { content: { type: 'text', text: 'continue them or delegate again' } } }), true)
  assert.equal(isAutoResumeMessage({ message: { source: { kind: 'session-auto-resume' }, content: [] } }), true)
  assert.equal(isAutoResumeMessage({ message: { content: { type: 'text', text: 'continue them or delegate again' } } }), true)
  assert.equal(isAutoResumeMessage({ content: { type: 'tool-result', text: 'continue them or delegate again' } }), false)
  assert.equal(isAutoResumeMessage({ content: [{ type: 'image', text: 'continue them or delegate again' }] }), false)
  assert.equal(isAutoResumeMessage({ content: [
    { type: 'text', text: 'ordinary' }, { type: 'image', text: 'continue them or delegate again' },
  ] }), false)
  assert.equal(isAutoResumeMessage({ content: 'ordinary user text' }), false)
})

test('重启提醒文案列出六类非零统计，缺省、零值与非数值回退通用指引', () => {
  const text = restartReconcileNoticeText(restartDetail)
  assert.match(text, /宿主或插件刚完成冷重启恢复/)
  assert.ok(text.includes('当前会话受影响统计：运行中重挂载 2 个、离线结算 3 个、中断 1 个、失联 4 个、未知待核实 5 个、未关闭工作树 6 个。'))
  for (const expected of [
    'delegate_status(action: "query")', 'worktree_manage(action: "list")', '5 分钟闲置归档', '锁树状态',
    '「实时状态」', '已锁树', '已归档的子代理', '续跑或重派历史子代理前', '核对未关闭工作树',
  ]) assert.ok(text.includes(expected), expected)
  const generic = restartReconcileNoticeText()
  assert.match(generic, /宿主或插件刚完成冷重启恢复/)
  assert.ok(generic.includes('delegate_status(action: "query")'))
  assert.ok(generic.includes('worktree_manage(action: "list")'))
  assert.equal(generic.includes('当前会话受影响统计'), false)
  assert.equal(restartReconcileNoticeText(null), generic)
  assert.equal(restartReconcileNoticeText({
    reattachedRunning: 0, settledDuringOffline: 0, interruptedChildren: 0, lostChildren: 0,
    unknownChildren: 0, openWorktrees: 0,
  }), generic)
  assert.equal(restartReconcileNoticeText({ reattachedRunning: -1, lostChildren: '4', openWorktrees: NaN }), generic)
  const partial = restartReconcileNoticeText({ ...restartDetail, reattachedRunning: 0, openWorktrees: 0 })
  assert.ok(partial.includes('当前会话受影响统计：离线结算 3 个、中断 1 个、失联 4 个、未知待核实 5 个。'))
  assert.equal(partial.includes('运行中重挂载 0 个'), false)
  assert.equal(partial.includes('未关闭工作树 0 个'), false)
})

test('重启协同 pre-step 先 await next，成功构造后追加带来源的宿主消息并消费 pending', async () => {
  const h = restartHarness()
  const decision = continuing([{ id: 'prior', role: 'assistant', content: 'previous' }])
  const payload = restartPayload({ step: 1, turn: 'turn-42' })
  let nextArgs
  const out = await h.preStep(payload, (...args) => { nextArgs = args; return decision })
  assert.deepEqual(nextArgs, [])
  assert.notEqual(out, decision)
  assert.equal(out.kind, 'continue')
  assert.equal(decision.messages.length, 1)
  assert.equal(out.messages.length, 2)
  assert.equal(out.messages[0], decision.messages[0])
  const expectedInput = {
    content: [{ type: 'text', text: restartReconcileNoticeText(restartDetail) }],
    source: { kind: 'orchestrator-restart-reconcile', form: 'notice', summary: '冷重启对账协同提醒' },
  }
  assert.equal(RESTART_RECONCILE_SOURCE_KIND, 'orchestrator-restart-reconcile')
  assert.deepEqual(h.made, [expectedInput])
  assert.deepEqual(out.messages[1], { role: 'user', ...expectedInput, hostCreated: true })
  assert.ok(out.messages[1].content[0].text.includes(
    '当前会话受影响统计：运行中重挂载 2 个、离线结算 3 个、中断 1 个、失联 4 个、未知待核实 5 个、未关闭工作树 6 个。'))
  assert.equal(h.pendingParents.has('root-agent'), false)
  assert.deepEqual(h.counts, { load: 1, detail: 1, managed: 0, turn: 1 })
  assert.deepEqual(h.control.turnArgs, ['root-agent', 'turn-42'])
  assert.deepEqual(h.warned, [])
})

test('重启协同 pre-step 支持 nextStep 接管并透传 payload 与 next，未接管时才调用默认 next', async () => {
  const h = restartHarness()
  const payload = restartPayload()
  const plainDecision = continuing([{ id: 'plain' }])
  let plainNextCalls = 0
  const plainNext = (...args) => { plainNextCalls += 1; return plainDecision }
  const chainedDecision = continuing([{ id: 'chained' }])
  let seen
  const preStep = createRestartReconcilePreStep({ ...h.options, nextStep: async (gotPayload, gotNext) => {
    seen = [gotPayload, gotNext]
    return chainedDecision
  } })
  const out = await preStep(payload, plainNext)
  assert.equal(plainNextCalls, 0)
  assert.equal(seen.length, 2)
  assert.equal(seen[0], payload)
  assert.equal(seen[1], plainNext)
  assert.notEqual(out, chainedDecision)
  assert.equal(out.messages[0].id, 'chained')
  assert.equal(out.messages.length, 2)
  assert.equal(out.messages[1].source.kind, RESTART_RECONCILE_SOURCE_KIND)
  assert.equal(plainDecision.messages.length, 1)
})

test('重启协同 pre-step 对拒绝、取消、无根代理与空步保留原决定且不消费 pending', async () => {
  const unchanged = async (label, { payload = restartPayload(), decision = continuing(), active } = {}) => {
    const h = restartHarness()
    if (active !== undefined) h.control.active = () => active
    const out = await h.preStep(payload, async () => decision)
    assert.equal(out, decision, label)
    assert.equal(h.counts.load, 0, label)
    assert.equal(h.made.length, 0, label)
    assert.equal(h.pendingParents.has('root-agent'), true, label)
    return h
  }
  await unchanged('decision reject', { decision: { kind: 'reject', messages: continuing().messages } })
  const controller = new AbortController()
  controller.abort()
  await unchanged('already aborted', { payload: restartPayload({ signal: controller.signal }) })
  const missing = restartPayload()
  delete missing.agent
  await unchanged('agent missing', { payload: missing })
  await unchanged('agent null', { payload: restartPayload({ agent: null }) })
  await unchanged('agent empty string', { payload: restartPayload({ agent: '' }) })
  await unchanged('agent zero', { payload: restartPayload({ agent: 0 }) })
  await unchanged('agent false', { payload: restartPayload({ agent: false }) })
  const parentLinked = rootAgent()
  parentLinked.session.header.parentSession = 'parent-session'
  await unchanged('parent session link', { payload: restartPayload({ agent: parentLinked }) })
  const nullParentLinked = rootAgent()
  nullParentLinked.session.header.parentSession = null
  await unchanged('null parent link is not root', { payload: restartPayload({ agent: nullParentLinked }) })
  const runtimeChild = rootAgent()
  runtimeChild.options.subagentDepth = 1
  await unchanged('runtime child depth', { payload: restartPayload({ agent: runtimeChild }) })
  const persistedChild = rootAgent()
  persistedChild.session.header.delegationDepth = 1
  await unchanged('persisted child depth', { payload: restartPayload({ agent: persistedChild }) })
  const active = await unchanged('active controlled turn', { active: true })
  assert.deepEqual(active.control.turnArgs, ['root-agent', 'turn-7'])
  await unchanged('messages missing', { decision: { kind: 'continue' } })
  await unchanged('messages not array', { decision: { kind: 'continue', messages: 'not-an-array' } })
  await unchanged('empty step 1 has no model request', {
    payload: restartPayload({ step: 1, messages: [] }), decision: continuing([]),
  })
  await unchanged('empty decision with incoming auto-resume', {
    payload: restartPayload({ step: 2, messages: [autoResumeMessage()] }), decision: continuing([]),
  })
  const beforeNotice = {
    role: 'user', source: { kind: RESTART_RECONCILE_SOURCE_KIND, form: 'notice', summary: 'prior' },
    content: [{ type: 'text', text: 'prior notice' }],
  }
  await unchanged('already appended by another hook', { decision: continuing([beforeNotice]) })
})
test('LLM 加载失败仅告警一次，告警器自身抛错也不破坏 step，pending 留待新 factory 恢复', async () => {
  const warnings = []
  const h = restartHarness({ logger: { warn(message) { warnings.push(message); throw new Error('logger broken') } } })
  h.control.load = async () => { throw new Error('llm unavailable') }
  const payload = restartPayload()
  const decision = continuing()
  const out = await h.preStep(payload, async () => decision)
  assert.equal(out, decision)
  assert.equal(h.pendingParents.has('root-agent'), true)
  assert.equal(h.made.length, 0)
  assert.deepEqual(h.counts, { load: 1, detail: 0, managed: 0, turn: 1 })
  assert.deepEqual(warnings, [
    'orchestrator: restart reconcile notice: cannot load @deepseek-ai/dsh-llm; notices are disabled: llm unavailable',
  ])
  assert.deepEqual(h.warned, [])
  const again = await h.preStep(payload, async () => decision)
  assert.equal(again, decision)
  assert.equal(h.counts.load, 1)
  assert.equal(warnings.length, 1)
  assert.equal(h.pendingParents.has('root-agent'), true)
  const made = []
  const recovery = createRestartReconcilePreStep({
    ...h.options,
    logger: { warn() { assert.fail('a healthy load must not warn') } },
    loadLlm: async () => ({ createUserMessage(input) { made.push(input); return { role: 'user', ...input } } }),
  })
  const recovered = await recovery(payload, async () => decision)
  assert.notEqual(recovered, decision)
  assert.equal(recovered.messages.length, 2)
  assert.equal(made.length, 1)
  assert.equal(h.pendingParents.has('root-agent'), false)
})

test('宿主包缺少 createUserMessage 时只告警一次并停用提醒，不消费 pending', async () => {
  const h = restartHarness()
  h.control.load = async () => ({})
  const payload = restartPayload()
  const decision = continuing()
  const out = await h.preStep(payload, async () => decision)
  assert.equal(out, decision)
  assert.equal(h.pendingParents.has('root-agent'), true)
  assert.equal(h.made.length, 0)
  assert.deepEqual(h.counts, { load: 1, detail: 0, managed: 0, turn: 1 })
  assert.deepEqual(h.warned, [
    'orchestrator: restart reconcile notice: @deepseek-ai/dsh-llm does not export createUserMessage; notices are disabled',
  ])
  await h.preStep(payload, async () => decision)
  assert.equal(h.counts.load, 1)
  assert.equal(h.warned.length, 1)
  assert.equal(h.pendingParents.has('root-agent'), true)
})

test('加载、详情读取或消息构造期间取消均不消费 pending；恢复后复用已缓存构造器', async () => {
  {
    const h = restartHarness()
    const controller = new AbortController()
    const payload = restartPayload({ signal: controller.signal })
    const decision = continuing()
    h.control.detail = async () => {
      controller.abort()
      return restartDetail
    }
    const first = await h.preStep(payload, async () => decision)
    assert.equal(first, decision)
    assert.equal(h.pendingParents.has('root-agent'), true)
    assert.equal(h.made.length, 0)
    assert.deepEqual(h.counts, { load: 1, detail: 1, managed: 0, turn: 1 })
    assert.deepEqual(h.warned, [])
    payload.signal = new AbortController().signal
    const recovered = await h.preStep(payload, async () => decision)
    assert.notEqual(recovered, decision)
    assert.equal(recovered.messages.length, 2)
    assert.equal(h.pendingParents.has('root-agent'), false)
    assert.equal(h.made.length, 1)
    assert.deepEqual(h.counts, { load: 1, detail: 2, managed: 0, turn: 2 })
  }
  {
    const h = restartHarness()
    const controller = new AbortController()
    const payload = restartPayload({ signal: controller.signal })
    const decision = continuing()
    h.control.load = async () => {
      controller.abort()
      return { createUserMessage: (input) => { h.made.push(input); return h.control.create(input) } }
    }
    const first = await h.preStep(payload, async () => decision)
    assert.equal(first, decision)
    assert.equal(h.pendingParents.has('root-agent'), true)
    assert.equal(h.made.length, 0)
    assert.deepEqual(h.counts, { load: 1, detail: 0, managed: 0, turn: 1 })
    assert.deepEqual(h.warned, [])
    payload.signal = new AbortController().signal
    const recovered = await h.preStep(payload, async () => decision)
    assert.notEqual(recovered, decision)
    assert.equal(recovered.messages.length, 2)
    assert.equal(h.pendingParents.has('root-agent'), false)
    assert.equal(h.made.length, 1)
    assert.deepEqual(h.counts, { load: 1, detail: 1, managed: 0, turn: 2 })
  }
  {
    const h = restartHarness()
    const controller = new AbortController()
    const payload = restartPayload({ signal: controller.signal })
    const decision = continuing()
    const originalCreate = h.control.create
    h.control.create = (input) => {
      controller.abort()
      return originalCreate(input)
    }
    const first = await h.preStep(payload, async () => decision)
    assert.equal(first, decision)
    assert.equal(h.pendingParents.has('root-agent'), true)
    assert.equal(h.made.length, 1)
    assert.equal(h.warned.length, 0)
    payload.signal = new AbortController().signal
    h.control.create = originalCreate
    const recovered = await h.preStep(payload, async () => decision)
    assert.notEqual(recovered, decision)
    assert.equal(recovered.messages.length, 2)
    assert.equal(h.pendingParents.has('root-agent'), false)
    assert.equal(h.made.length, 2)
    assert.deepEqual(h.counts, { load: 1, detail: 2, managed: 0, turn: 2 })
  }
})

test('详情查询抛错时保留 pending 并告警，下一轮查询恢复即可追加提醒且不重复加载', async () => {
  const h = restartHarness()
  const payload = restartPayload()
  const decision = continuing()
  h.control.detail = async () => { throw new Error('detail down') }
  const first = await h.preStep(payload, async () => decision)
  assert.equal(first, decision)
  assert.equal(h.pendingParents.has('root-agent'), true)
  assert.equal(h.made.length, 0)
  assert.deepEqual(h.counts, { load: 1, detail: 1, managed: 0, turn: 1 })
  assert.deepEqual(h.warned, [
    'orchestrator: main agent root-agent: cannot read restart reconcile detail: detail down',
  ])
  h.control.detail = async () => restartDetail
  const recovered = await h.preStep(payload, async () => decision)
  assert.notEqual(recovered, decision)
  assert.equal(h.pendingParents.has('root-agent'), false)
  assert.equal(h.made.length, 1)
  assert.equal(h.warned.length, 1)
  assert.deepEqual(h.counts, { load: 1, detail: 2, managed: 0, turn: 2 })
})

test('构造器抛错、返回 null 或空字符串均告警并保留 pending，修复后可重试成功', async () => {
  const h = restartHarness()
  const payload = restartPayload()
  const decision = continuing()
  const originalCreate = h.control.create
  let attempt = 0
  h.control.create = (input) => {
    attempt += 1
    if (attempt === 1) throw new Error('constructor exploded')
    if (attempt === 2) return null
    if (attempt === 3) return ''
    return originalCreate(input)
  }
  for (const [count, expected] of [
    [1, 'cannot build the restart reconcile notice: constructor exploded'],
    [2, 'restart reconcile notice was not created'],
    [3, 'restart reconcile notice was not created'],
  ]) {
    const out = await h.preStep(payload, async () => decision)
    assert.equal(out, decision)
    assert.equal(h.pendingParents.has('root-agent'), true)
    assert.equal(h.made.length, count)
    assert.equal(h.warned.length, count)
    assert.equal(h.warned[count - 1], `orchestrator: main agent root-agent: ${expected}`)
  }
  assert.deepEqual(h.counts, { load: 1, detail: 3, managed: 0, turn: 3 })
  const final = await h.preStep(payload, async () => decision)
  assert.notEqual(final, decision)
  assert.equal(final.messages.length, 2)
  assert.equal(h.pendingParents.has('root-agent'), false)
  assert.equal(h.made.length, 4)
  assert.equal(h.warned.length, 3)
  assert.deepEqual(h.counts, { load: 1, detail: 4, managed: 0, turn: 4 })
  const after = await h.preStep(payload, async () => decision)
  assert.equal(after, decision)
  assert.equal(h.made.length, 4)
  assert.deepEqual(h.counts, { load: 1, detail: 4, managed: 0, turn: 5 })
})

test('消费 pending 失败时告警并返回原决定，不把自动续跑记为已提醒', async () => {
  const h = restartHarness()
  const payload = restartPayload()
  const decision = continuing()
  h.pendingParents.delete = () => { throw new Error('delete broke') }
  const first = await h.preStep(payload, async () => decision)
  assert.equal(first, decision)
  assert.equal(h.pendingParents.has('root-agent'), true)
  assert.equal(h.made.length, 1)
  assert.deepEqual(h.warned, [
    'orchestrator: main agent root-agent: cannot consume the restart reconcile reminder: delete broke',
  ])
  delete h.pendingParents.delete
  const recovered = await h.preStep(payload, async () => decision)
  assert.notEqual(recovered, decision)
  assert.equal(recovered.messages.length, 2)
  assert.equal(h.pendingParents.has('root-agent'), false)
  assert.equal(h.made.length, 2)
  assert.equal(h.warned.length, 1)
})
test('自动续跑在构造失败后不记为已提醒，同 factory 重试成功且之后不再追加', async () => {
  const h = restartHarness({ pending: false })
  const payload = restartPayload({ step: 2, messages: [autoResumeMessage()] })
  const decision = continuing()
  h.control.detail = async () => { throw new Error('detail down') }
  const first = await h.preStep(payload, async () => decision)
  assert.equal(first, decision)
  assert.equal(h.pendingParents.size, 0)
  assert.equal(h.made.length, 0)
  assert.deepEqual(h.warned, [
    'orchestrator: main agent root-agent: cannot read restart reconcile detail: detail down',
  ])
  assert.deepEqual(h.counts, { load: 1, detail: 1, managed: 1, turn: 1 })
  h.control.detail = async () => restartDetail
  const retried = await h.preStep(payload, async () => decision)
  assert.notEqual(retried, decision)
  assert.equal(retried.messages.length, 2)
  assert.equal(retried.messages[1].source.kind, RESTART_RECONCILE_SOURCE_KIND)
  assert.equal(h.made.length, 1)
  assert.equal(h.warned.length, 1)
  assert.deepEqual(h.counts, { load: 1, detail: 2, managed: 2, turn: 2 })
  const settled = await h.preStep(payload, async () => decision)
  assert.equal(settled, decision)
  assert.equal(h.made.length, 1)
  assert.deepEqual(h.counts, { load: 1, detail: 2, managed: 2, turn: 3 })
})

test('自动续跑只对受管根代理生效，按 agent 每次 factory 去重，新 factory 重置', async () => {
  const h = restartHarness({ pending: false })
  const fingerprint = {
    role: 'user',
    content: [{ type: 'image', text: 'continue them or delegate again' }, { type: 'text', text: 'The previous children stopped. Continue them or delegate again.' }],
  }
  const payload = restartPayload({ step: 2, messages: [fingerprint] })
  const decision = continuing()
  h.control.managed = () => false
  const unmanaged = await h.preStep(payload, async () => decision)
  assert.equal(unmanaged, decision)
  assert.equal(h.pendingParents.size, 0)
  assert.equal(h.made.length, 0)
  assert.deepEqual(h.warned, [])
  assert.deepEqual(h.counts, { load: 0, detail: 0, managed: 1, turn: 1 })
  h.control.managed = () => true
  const first = await h.preStep(payload, async () => decision)
  assert.notEqual(first, decision)
  assert.equal(first.messages.length, 2)
  assert.equal(first.messages[1].source.kind, RESTART_RECONCILE_SOURCE_KIND)
  assert.equal(h.made.length, 1)
  assert.deepEqual(h.counts, { load: 1, detail: 1, managed: 2, turn: 2 })
  const duplicate = await h.preStep(payload, async () => decision)
  assert.equal(duplicate, decision)
  assert.equal(h.made.length, 1)
  assert.deepEqual(h.counts, { load: 1, detail: 1, managed: 2, turn: 3 })
  const payloadB = restartPayload({ agent: { ...rootAgent(), id: 'second-root' }, step: 2, messages: [fingerprint] })
  const secondAgent = await h.preStep(payloadB, async () => decision)
  assert.notEqual(secondAgent, decision)
  assert.equal(secondAgent.messages.length, 2)
  assert.equal(h.made.length, 2)
  assert.deepEqual(h.counts, { load: 1, detail: 2, managed: 3, turn: 4 })
  const freshFactory = createRestartReconcilePreStep({ ...h.options })
  const fresh = await freshFactory(payload, async () => decision)
  assert.notEqual(fresh, decision)
  assert.equal(fresh.messages.length, 2)
  assert.equal(h.made.length, 3)
  assert.deepEqual(h.counts, { load: 2, detail: 3, managed: 4, turn: 5 })
  assert.deepEqual(h.warned, [])
})

test('step 2 的空决定在无 incoming 消息时允许追加提醒，不被误判为无可处理的模型请求', async () => {
  const h = restartHarness()
  const payload = restartPayload({ step: 2, messages: [] })
  const decision = continuing([])
  const out = await h.preStep(payload, async () => decision)
  assert.notEqual(out, decision)
  assert.equal(out.messages.length, 1)
  assert.equal(out.messages[0].source.kind, RESTART_RECONCILE_SOURCE_KIND)
  assert.equal(h.pendingParents.has('root-agent'), false)
  assert.equal(h.made.length, 1)
  assert.deepEqual(h.counts, { load: 1, detail: 1, managed: 0, turn: 1 })
})
