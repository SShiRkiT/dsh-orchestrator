import assert from 'node:assert/strict'
import test from 'node:test'
import { createDispatchTimeline } from '../lib/timeline.js'

const dispatch = (timeline, childId, fields = {}) => timeline.recordDispatched({
  parentId: 'root', childId, label: '编辑文件', writeScope: ['src/a.js'], cwd: '/repo',
  leaseId: 'lease-1', ...fields,
})

const itemIds = (result) => result.items.map(({ childId }) => childId)

function makeTimeline(options = {}) {
  let tick = 0
  return createDispatchTimeline({ now: () => ++tick, ...options })
}

test('归档期限随时间线恢复，下一次尝试不继承旧期限', () => {
  const timeline = makeTimeline()
  dispatch(timeline, 'worker')
  timeline.recordEnded({ childId: 'worker', at: 2, reuseExpiresAt: 100 })
  const restored = makeTimeline()
  restored.hydrateEntries([timeline.get('root', 'worker')])
  assert.equal(restored.get('root', 'worker').reuseExpiresAt, 100)
  restored.recordRetry({ childId: 'worker', parentId: 'root', startedAt: 3 })
  restored.recordEnded({ childId: 'worker', at: 4 })
  assert.equal(restored.get('root', 'worker').reuseExpiresAt, undefined)
})

test('登记派发并分别记录运行、销毁、结束和租约释放', () => {
  const timeline = makeTimeline()
  assert.equal(dispatch(timeline, 'worker', { startedAt: 10 }), true)
  assert.deepEqual(timeline.get('root', 'worker'), {
    childId: 'worker', parentId: 'root', label: '编辑文件', readOnly: false,
    writeScope: ['src/a.js'], cwd: '/repo', attemptSeq: 1, runId: null,
    dispatchState: 'running', leaseState: 'held', leaseId: 'lease-1',
    startedAt: 10, endedAt: null, disposedAt: null, releasedAt: null,
    updatedAt: 10, stopReason: null, worktree: null, pendingNextTurn: null,
    activeRoute: null, routeSource: null, lastTurnEndKind: null, lastFailureCode: null,
    lastFailureStatus: null, lastCancelCause: null, retryCount: 0, maxRetries: null,
    fallbackCount: 0, lastRetryReason: null, lastRetriedAt: null, retiredAt: null,
  })
  assert.equal(timeline.recordRunStarted({ childId: 'worker', parentId: 'root', runId: 'run-1' }), true)
  assert.equal(timeline.recordDisposed({ childId: 'worker', at: 11 }), true)
  const disposed = timeline.get('root', 'worker')
  assert.equal(disposed.disposedAt, 11)
  assert.equal(disposed.dispatchState, 'running')
  assert.equal(disposed.leaseState, 'held')
  assert.equal(disposed.endedAt, null)
  timeline.recordEnded({ childId: 'worker', runId: 'run-1', stopReason: 'completed', at: 12 })
  timeline.recordLeaseReleased({ childId: 'worker', leaseId: 'lease-1', at: 14 })
  const ended = timeline.get('root', 'worker')
  assert.equal(ended.runId, 'run-1')
  assert.equal(ended.stopReason, 'completed')
  assert.equal(ended.dispatchState, 'ended')
  assert.equal(ended.leaseState, 'released')
  assert.equal(ended.endedAt, 12)
  assert.equal(ended.releasedAt, 14)
  assert.equal(ended.updatedAt, 14)
})

test('重试重置尝试字段，并拒绝过期运行和租约事件', () => {
  const timeline = makeTimeline()
  dispatch(timeline, 'worker')
  timeline.recordRunStarted({ childId: 'worker', runId: 'run-1', parentId: 'root' })
  timeline.recordDisposed({ childId: 'worker', at: 3 })
  timeline.recordEnded({ childId: 'worker', runId: 'run-1', stopReason: 'error', at: 4 })
  timeline.recordLeaseReleased({ childId: 'worker', leaseId: 'lease-1', at: 6 })

  assert.equal(timeline.recordRetry({ childId: 'worker', leaseId: 'lease-2', startedAt: 20 }), true)
  const retry = timeline.get('root', 'worker')
  assert.equal(retry.attemptSeq, 2)
  assert.equal(retry.label, '编辑文件')
  assert.deepEqual(retry.writeScope, ['src/a.js'])
  assert.equal(retry.startedAt, 20)
  assert.equal(retry.leaseId, 'lease-2')
  assert.equal(retry.leaseState, 'held')
  assert.equal(retry.dispatchState, 'running')
  for (const field of ['runId', 'endedAt', 'disposedAt', 'releasedAt', 'stopReason', 'pendingNextTurn']) {
    assert.equal(retry[field], null, field)
  }
  timeline.recordRunStarted({ childId: 'worker', runId: 'run-2', parentId: 'root' })
  const before = timeline.get('root', 'worker')
  assert.equal(timeline.recordRunStarted({ childId: 'worker', runId: 'run-1', parentId: 'root' }), false)
  assert.equal(timeline.recordEnded({ childId: 'worker', runId: 'run-1', stopReason: 'completed' }), false)
  assert.equal(timeline.recordLeaseReleased({ childId: 'worker', leaseId: 'lease-1' }), false)
  assert.deepEqual(timeline.get('root', 'worker'), before)
})

test('同一父会话重复登记刷新元数据，而只有重试增加尝试序号', () => {
  const timeline = makeTimeline()
  dispatch(timeline, 'worker')
  timeline.recordRetry({ childId: 'worker', readOnly: true })
  assert.equal(timeline.get('root', 'worker').leaseState, 'none')
  dispatch(timeline, 'worker', { label: '刷新任务', readOnly: true, leaseId: null })
  const entry = timeline.get('root', 'worker')
  assert.equal(entry.attemptSeq, 2)
  assert.equal(entry.label, '刷新任务')
  assert.equal(entry.leaseState, 'none')
  assert.equal(timeline.queryParent('root').total, 1)
})

test('跨父精确查询不可见，同名子代理的无归属写入不猜测', () => {
  const timeline = makeTimeline()
  dispatch(timeline, 'same')
  dispatch(timeline, 'same', { parentId: 'other', label: '其他父会话' })
  dispatch(timeline, 'private', { parentId: 'other' })
  assert.equal(timeline.get('root', 'private'), null)
  assert.deepEqual(itemIds(timeline.queryParent('root', { childId: 'private' })), [])
  assert.equal(timeline.recordRunStarted({ parentId: 'other', childId: 'same', runId: 'other-run' }), true)
  assert.equal(timeline.recordEnded({ childId: 'same', runId: 'other-run' }), false)
  assert.equal(timeline.recordEnded({ parentId: 'unknown', childId: 'private' }), false)
  assert.equal(timeline.get('other', 'same').runId, 'other-run')
  assert.equal(timeline.get('root', 'same').runId, null)
  assert.deepEqual(itemIds(timeline.queryParent('root')), ['same'])
})

test('父会话内优先淘汰已结束且没有保护条件的最旧记录', () => {
  const timeline = makeTimeline({ maxPerParent: 3 })
  dispatch(timeline, 'older-active')
  dispatch(timeline, 'pending', { worktree: { id: 'wt-open' } })
  timeline.recordEnded({ childId: 'pending' })
  dispatch(timeline, 'completed', {})
  timeline.recordEnded({ childId: 'completed' })
  dispatch(timeline, 'new-active')
  assert.equal(timeline.get('root', 'completed'), null)
  assert.deepEqual(itemIds(timeline.queryParent('root')), ['new-active', 'older-active', 'pending'])

  dispatch(timeline, 'newer-active')
  assert.equal(timeline.queryParent('root').counts.running, 3)
  assert.equal(timeline.get('root', 'older-active').dispatchState, 'running')
  assert.equal(timeline.recordDisposed({ childId: 'older-active' }), true)
})

test('父桶超限时仍保留每个活动父会话', () => {
  const timeline = makeTimeline({ maxParents: 2 })
  dispatch(timeline, 'first', { parentId: 'one' })
  dispatch(timeline, 'second', { parentId: 'two' })
  timeline.recordRunStarted({ parentId: 'one', childId: 'first', runId: 'run' })
  dispatch(timeline, 'third', { parentId: 'three' })
  assert.equal(timeline.get('two', 'second').dispatchState, 'running')
  assert.equal(timeline.recordDisposed({ childId: 'second' }), true)
  assert.equal(timeline.get('one', 'first').runId, 'run')
  assert.equal(timeline.queryParent('three').total, 1)
})

test('查询按优先级和更新时间排序，分页前统计', () => {
  const timeline = makeTimeline()
  dispatch(timeline, 'running')
  dispatch(timeline, 'pending')
  timeline.recordEnded({ childId: 'pending' })
  dispatch(timeline, 'failed')
  timeline.recordEnded({ childId: 'failed' })
  dispatch(timeline, 'passed')
  timeline.recordEnded({ childId: 'passed' })
  dispatch(timeline, 'unmanaged', {})
  timeline.recordEnded({ childId: 'unmanaged' })
  dispatch(timeline, 'elsewhere', { parentId: 'other' })

  const report = timeline.queryParent('root', { limit: 2 })
  assert.equal(report.total, 5)
  assert.deepEqual(report.counts, {
    running: 1, ended: 4, worktreePendingReview: 0,
  })
  assert.deepEqual(itemIds(report), ['running', 'unmanaged'])
  assert.deepEqual(itemIds(timeline.queryParent('root', { includeCompleted: false })), ['running'])
  assert.deepEqual(itemIds(timeline.queryParent('root', { childId: 'passed' })), ['passed'])
})

test('旧写入确认只能释放自身版本，即使两个事件同毫秒到达', () => {
  const rows = new Map()
  const timeline = makeTimeline({ now: () => 42, backing: {
    get: (id) => rows.get(id), list: () => [...rows.values()],
  } })
  dispatch(timeline, 'worker')
  const running = timeline.get('root', 'worker')
  const firstAck = timeline.checkpoint('root', 'worker')
  timeline.recordEnded({ parentId: 'root', childId: 'worker', runId: 'one' })
  const ended = timeline.get('root', 'worker')
  const lastAck = timeline.checkpoint('root', 'worker')
  rows.set('worker', running)
  firstAck()
  assert.equal(timeline.queryParent('root').counts.ended, 1)
  assert.equal(timeline.get('root', 'worker').runId, 'one')
  rows.set('worker', ended)
  lastAck()
  assert.equal(timeline.exportEntries().length, 0)
  assert.equal(timeline.queryParent('root').counts.ended, 1)
  assert.equal(timeline.get('other', 'worker'), null)
})

const WORKTREE = {
  id: 'wt-1', path: '/repo/worktrees/wt-1', execCwd: '/repo/worktrees/wt-1/src',
  branch: 'isolated/wt-1', baseCommit: 'base-commit',
}

test('工作树登记只保留约定字段，评审状态可渐进更新', () => {
  const timeline = makeTimeline()
  const input = { ...WORKTREE, ignored: true, state: 'merged', locked: true }
  dispatch(timeline, 'worker', { worktree: input })
  input.path = '/modified'
  const first = timeline.get('root', 'worker')
  assert.deepEqual(first.worktree, {
    ...WORKTREE, state: 'active', mergeCommit: null, conflictFiles: [], locked: false,
  })
  assert.equal(timeline.recordWorktreeState('worker', { id: 'stale-id', state: 'merged' }), false)
  assert.equal(timeline.recordWorktreeState('unknown', { id: WORKTREE.id, state: 'merged' }), false)
  timeline.recordEnded({ childId: 'worker' })
  assert.equal(timeline.recordWorktreeState('worker', { id: WORKTREE.id, state: 'ready_for_review' }), true)
  const files = ['src/a.js']
  timeline.recordWorktreeState('worker', { state: 'merge_conflict', conflictFiles: files })
  files.push('不应记录的外部修改')
  const snapshot = timeline.get('root', 'worker')
  assert.equal(snapshot.worktree.state, 'merge_conflict')
  assert.deepEqual(snapshot.worktree.conflictFiles, ['src/a.js'])
  snapshot.worktree.conflictFiles.push('读取时修改')
  assert.deepEqual(timeline.get('root', 'worker').worktree.conflictFiles, ['src/a.js'])
  timeline.recordWorktreeState('worker', { state: 'merged', mergeCommit: 'integrated', conflictFiles: [], locked: true })
  assert.deepEqual(timeline.get('root', 'worker').worktree, {
    ...WORKTREE, state: 'merged', mergeCommit: 'integrated', conflictFiles: [], locked: true,
  })
})

test('synced 工作树状态可记录与往返，且不计入 worktreePendingReview', () => {
  const timeline = makeTimeline()
  dispatch(timeline, 'synced-worker', { worktree: WORKTREE })
  timeline.recordEnded({ childId: 'synced-worker' })
  assert.equal(timeline.recordWorktreeState('synced-worker', {
    id: WORKTREE.id, state: 'synced', mergeCommit: 'realigned-sha', conflictFiles: [], locked: false,
  }), true)
  assert.equal(timeline.get('root', 'synced-worker').worktree.state, 'synced')
  dispatch(timeline, 'review-worker', { worktree: { ...WORKTREE, id: 'wt-2' } })
  timeline.recordEnded({ childId: 'review-worker' })
  timeline.recordWorktreeState('review-worker', { id: 'wt-2', state: 'ready_for_review' })
  dispatch(timeline, 'conflict-worker', { worktree: { ...WORKTREE, id: 'wt-3' } })
  timeline.recordEnded({ childId: 'conflict-worker' })
  timeline.recordWorktreeState('conflict-worker', { id: 'wt-3', state: 'merge_conflict' })
  const report = timeline.queryParent('root')
  assert.equal(report.counts.worktreePendingReview, 2, 'only ready_for_review and merge_conflict need review')
  assert.equal(report.items.find(({ childId }) => childId === 'synced-worker').worktree.state, 'synced')

  const restored = makeTimeline()
  assert.equal(restored.hydrateEntries(JSON.parse(JSON.stringify(timeline.exportEntries()))).restored, 3)
  assert.deepEqual(restored.get('root', 'synced-worker').worktree, {
    ...WORKTREE, state: 'synced', mergeCommit: 'realigned-sha', conflictFiles: [], locked: false,
    commits: 0, dirty: false,
  })
  assert.equal(restored.queryParent('root').counts.worktreePendingReview, 2)
})

test('派发可携带模型路由与重试预算，未传时保持旧默认', () => {
  const timeline = makeTimeline()
  const route = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const source = { kind: 'scenario', scenarioKey: '审查' }
  dispatch(timeline, 'worker', { activeRoute: route, routeSource: source, maxRetries: 3 })
  route.model = 'mutated'
  source.scenarioKey = 'mutated'
  const entry = timeline.get('root', 'worker')
  assert.deepEqual(entry.activeRoute, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  assert.deepEqual(entry.routeSource, { kind: 'scenario', scenarioKey: '审查' })
  assert.equal(entry.maxRetries, 3)
  assert.equal(entry.retryCount, 0)
  assert.equal(entry.fallbackCount, 0)
})

test('recordDiagnostic 只做增量更新、隔离路由对象并刷新更新时间', () => {
  const timeline = makeTimeline()
  dispatch(timeline, 'worker')
  const route = { provider: 'p', model: 'm' }
  assert.equal(timeline.recordDiagnostic({ parentId: 'root', childId: 'worker', activeRoute: route,
    routeSource: { kind: 'default' }, lastTurnEndKind: 'error', lastFailureCode: 'TIMEOUT',
    lastFailureStatus: 503, lastCancelCause: 'parent', retryCount: 1, maxRetries: 3,
    fallbackCount: 0, lastRetryReason: 'TIMEOUT', lastRetriedAt: 400, at: 500 }), true)
  route.model = 'mutated'
  let entry = timeline.get('root', 'worker')
  assert.deepEqual(entry.activeRoute, { provider: 'p', model: 'm' })
  assert.equal(entry.lastFailureCode, 'TIMEOUT')
  assert.equal(entry.updatedAt, 500)
  assert.equal(timeline.recordDiagnostic({ parentId: 'root', childId: 'worker', lastFailureCode: null, fallbackCount: 2, at: 600 }), true)
  entry = timeline.get('root', 'worker')
  assert.equal(entry.lastFailureCode, null)
  assert.equal(entry.lastFailureStatus, 503)
  assert.equal(entry.activeRoute.model, 'm')
  assert.equal(entry.fallbackCount, 2)
  assert.equal(timeline.recordDiagnostic({ parentId: 'root', childId: 'missing', retryCount: 9 }), false)
})

test('recordRetired 写入退役时间、作废待应用配置并被后续重试保留', () => {
  const timeline = makeTimeline()
  dispatch(timeline, 'worker', { activeRoute: { provider: 'p', model: 'm' }, maxRetries: 2 })
  timeline.recordRetry({ childId: 'worker', parentId: 'root', pendingNextTurn: { writeScope: ['x'] } })
  assert.deepEqual(timeline.get('root', 'worker').pendingNextTurn, { writeScope: ['x'] })
  assert.equal(timeline.recordRetired({ parentId: 'root', childId: 'worker', at: 77 }), true)
  let entry = timeline.get('root', 'worker')
  assert.equal(entry.retiredAt, 77)
  assert.equal(entry.pendingNextTurn, null)
  timeline.recordRetry({ childId: 'worker', parentId: 'root', startedAt: 80 })
  entry = timeline.get('root', 'worker')
  assert.equal(entry.retiredAt, 77)
  assert.equal(entry.activeRoute.model, 'm')
  assert.equal(entry.maxRetries, 2)
  assert.equal(timeline.recordRetired({ parentId: 'root', childId: 'missing' }), false)
})

test('recordScopeExpanded 更新生效写域与更新时间，保留其他字段并返回新记录', () => {
  const timeline = makeTimeline()
  dispatch(timeline, 'worker', { startedAt: 10, activeRoute: { provider: 'p', model: 'm' }, maxRetries: 2 })
  timeline.recordRunStarted({ childId: 'worker', parentId: 'root', runId: 'run-1' })
  timeline.recordDiagnostic({ parentId: 'root', childId: 'worker', retryCount: 2, at: 20 })
  const before = timeline.get('root', 'worker')
  const returned = timeline.recordScopeExpanded({
    parentId: 'root', childId: 'worker', writeScope: ['src/a.js', 'extra.js'], at: 30,
  })
  const expected = { ...before, writeScope: ['src/a.js', 'extra.js'], updatedAt: 30 }
  assert.deepEqual(returned, expected)
  assert.deepEqual(timeline.get('root', 'worker'), expected)
  assert.equal(timeline.recordScopeExpanded({ parentId: 'root', childId: 'missing', writeScope: ['x.js'], at: 40 }), undefined)
  assert.equal(timeline.recordScopeExpanded({ parentId: 'other', childId: 'worker', writeScope: ['x.js'], at: 40 }), undefined)
  const source = ['only.js']
  const copied = timeline.recordScopeExpanded({ parentId: 'root', childId: 'worker', writeScope: source, at: 50 })
  source.push('poison.js')
  copied.writeScope.push('poison-return.js')
  assert.deepEqual(timeline.get('root', 'worker').writeScope, ['only.js'])
})
test('诊断字段随导出恢复往返，并同时透出查询与交付摘要', () => {
  const timeline = makeTimeline()
  dispatch(timeline, 'worker', { activeRoute: { provider: 'p', model: 'm' }, routeSource: { kind: 'default' }, maxRetries: 3 })
  timeline.recordDiagnostic({ parentId: 'root', childId: 'worker', lastTurnEndKind: 'error',
    lastFailureCode: 'RATE_LIMIT', lastFailureStatus: 429, lastCancelCause: 'parent', retryCount: 2,
    fallbackCount: 1, lastRetryReason: 'RATE_LIMIT', lastRetriedAt: 900, at: 1000 })
  timeline.recordRetired({ parentId: 'root', childId: 'worker', at: 1100 })
  const restored = makeTimeline()
  assert.equal(restored.hydrateEntries(JSON.parse(JSON.stringify(timeline.exportEntries()))).restored, 1)
  const entry = restored.get('root', 'worker')
  for (const [key, value] of Object.entries({ retryCount: 2, fallbackCount: 1, lastRetriedAt: 900, retiredAt: 1100,
    maxRetries: 3, lastFailureCode: 'RATE_LIMIT', lastFailureStatus: 429, lastTurnEndKind: 'error', lastRetryReason: 'RATE_LIMIT' })) {
    assert.equal(entry[key], value, key)
  }
  const parentItem = restored.queryParent('root').items[0]
  const deliveryItem = restored.queryDelivery('root', { includeCompleted: true, limit: 20 }).items.find((item) => item.childId === 'worker')
  for (const item of [parentItem, deliveryItem]) {
    assert.equal(item.lastFailureCode, 'RATE_LIMIT')
    assert.equal(item.lastFailureStatus, 429)
    assert.equal(item.retryCount, 2)
    assert.equal(item.retiredAt, 1100)
    assert.deepEqual(item.activeRoute, { provider: 'p', model: 'm' })
  }
})

test('旧持久化记录缺少诊断字段时恢复为安全默认值', () => {
  const timeline = makeTimeline()
  timeline.hydrateEntries([{ parentId: 'root', childId: 'legacy', dispatchState: 'ended', startedAt: 10, endedAt: 20 }])
  const entry = timeline.get('root', 'legacy')
  for (const key of ['activeRoute', 'routeSource', 'lastTurnEndKind', 'lastFailureCode', 'lastFailureStatus',
    'lastCancelCause', 'maxRetries', 'lastRetryReason', 'lastRetriedAt', 'retiredAt']) {
    assert.equal(entry[key], null, key)
  }
  assert.equal(entry.retryCount, 0)
  assert.equal(entry.fallbackCount, 0)
})
