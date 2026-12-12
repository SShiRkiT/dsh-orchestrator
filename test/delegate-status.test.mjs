import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_DELEGATE_STATUS_TOOL_NAME, createDelegateStatusTool } from '../lib/delegate-status.js'
import { createDispatchTimeline } from '../lib/timeline.js'

const ROOT = { id: 'root', session: { id: 'elsewhere' } }
const OTHER = { id: 'elsewhere' }
const CHILD = { id: 'child', parentId: 'root' }

function makeFixture() {
  let now = 0
  const timeline = createDispatchTimeline({ now: () => ++now })
  const dispatch = (childId, values = {}) => timeline.recordDispatched({
    parentId: ROOT.id, childId, label: `任务 ${childId}`, readOnly: false,
    writeScope: ['src/a.js'], leaseId: `lease-${childId}`,
    ...values,
  })
  dispatch('running')
  dispatch('waiting')
  timeline.recordEnded({ childId: 'waiting' })
  dispatch('settled')
  timeline.recordEnded({ childId: 'settled' })
  timeline.recordLeaseReleased({ childId: 'settled', leaseId: 'lease-settled' })
  dispatch('reader', { readOnly: true, leaseId: null, writeScope: [] })
  timeline.recordEnded({ childId: 'reader' })
  dispatch('private', { parentId: OTHER.id, label: '另一个父会话的私有任务' })
  return { timeline, dispatch }
}

test('query 与 summary 按结算时间标记闲置归档，不改变历史、交付分类或计数', async () => {
  const { timeline, dispatch } = makeFixture()
  dispatch('locked', { leaseId: null, worktree: { id: 'wt', state: 'ready_for_review' } })
  timeline.recordEnded({ childId: 'locked' })
  timeline.recordWorktreeState('locked', { locked: true, state: 'merged' })
  const ended = timeline.get(ROOT.id, 'settled').endedAt
  const original = timeline.queryParent(ROOT.id)
  const config = { childIdleTimeoutMinutes: 1 }
  let time = ended + 60_000
  const tool = createDelegateStatusTool({
    timeline, now: () => time,
    resolveSessionConfig(parent) { assert.equal(parent, ROOT); return config },
  })
  for (const action of ['query', 'summary']) {
    const query = () => tool.execute({ action }, { agent: ROOT })
    for (const policy of ['adaptive', 'strict']) {
      config.childReusePolicy = policy
      time = ended + 59_999
      const initial = await query()
      assert.doesNotMatch(initial.content[0].text, /超时归档/)
      time++
      const expired = await query()
      assert.deepEqual(expired.details.counts, initial.details.counts)
      assert.match(expired.content[0].text, /已闲置超时归档，不再复用，请新建子代理：settled/)
      assert.equal(expired.details.items.find(row => row.childId === 'settled').reuseStatus, 'archived')
      time += 1000
      const later = await query()
      for (const row of later.details.items) {
        if (['running', 'waiting'].includes(row.childId)) assert.equal(row.reuseStatus, undefined)
        if (row.childId === 'locked') {
          assert.equal(row.reuseStatus, 'archived')
          assert.equal(row.state ?? row.worktree.state, 'merged')
        }
      }
      time += 1000
      assert.deepEqual(await query(), later)
    }
    config.childReusePolicy = 'independent'
    assert.doesNotMatch((await query()).content[0].text, /超时归档/)
  }
  assert.deepEqual(timeline.queryParent(ROOT.id), original)
})

test('配置归零后仍展示持久化归档，但不误标唤醒中的代理', async () => {
  const timeline = createDispatchTimeline()
  timeline.hydrateEntries(['old', 'pending'].map(childId => ({
    parentId: ROOT.id, childId, dispatchState: 'ended', startedAt: 1, endedAt: 2, reuseExpiresAt: 3,
  })))
  const tool = createDelegateStatusTool({ timeline, now: () => 3,
    resolveSessionConfig: () => ({ childIdleTimeoutMinutes: 0 }),
    wakeActionFor: row => row.childId === 'pending' ? { phase: 'accepted' } : undefined,
  })
  for (const action of ['query', 'summary']) {
    const { details } = await tool.execute({ action }, { agent: ROOT })
    assert.deepEqual(details.items.filter(row => row.reuseStatus === 'archived').map(row => row.childId), ['old'])
  }
})

function createUntouchableTimeline() {
  return new Proxy({}, {
    get() {
      assert.fail('参数拒绝前不能触碰状态库')
    },
  })
}

test('工具定义可通过宿主构建函数，schema 不暴露 parentId', () => {
  const { timeline } = makeFixture()
  const registered = []
  const tool = createDelegateStatusTool({
    timeline,
    defineTool(definition) {
      registered.push(definition)
      return definition
    },
  })
  assert.deepEqual(registered, [tool])
  assert.equal(tool.name, DEFAULT_DELEGATE_STATUS_TOOL_NAME)
  assert.equal(tool.name, 'delegate_status')
  assert.match(tool.description, /查询.*写租约.*edit/)
  assert.equal(tool.isConcurrencySafe(), false)
  assert.deepEqual(Object.keys(tool.parameters), ['action', 'childId', 'includeCompleted', 'limit', 'writeScope', 'readOnly'])
  assert.match(tool.description, /query\/summary 为只读查询，请勿传 writeScope 或 readOnly/)
  assert.match(tool.description, /edit 必填 childId.*send_message/)
  assert.match(tool.parameters.action.description, /query 查状态.*summary.*edit.*闲置子代理下一轮配置/)
  assert.match(tool.parameters.childId.description, /query\/summary 可选.*edit 必填/)
  for (const name of ['includeCompleted', 'limit']) {
    assert.match(tool.parameters[name].description, /仅 query\/summary/)
  }
  for (const name of ['writeScope', 'readOnly']) {
    assert.match(tool.parameters[name].description, /仅 edit/)
    assert.match(tool.parameters[name].description, /query\/summary 必须省略/)
  }
  assert.match(tool.parameters.readOnly.description, /不支持按此筛选/)
  assert.equal(tool.parameters.childId.type, 'string')
  assert.equal(tool.parameters.includeCompleted.type, 'boolean')
  assert.equal(tool.parameters.includeCompleted.default, true)
  assert.equal(tool.parameters.limit.type, 'integer')
  assert.equal(tool.parameters.limit.default, 20)
  assert.deepEqual(tool.parameters.limit.enum, Array.from({ length: 64 }, (_, index) => index + 1))
  assert.equal(createDelegateStatusTool({ timeline, toolName: 'check' }).name, 'check')
})

test('返回中文总览、执行和租约状态和结构化详情', async () => {
  const { timeline } = makeFixture()
  const tool = createDelegateStatusTool({ timeline, isRootAgent: (agent) => agent === ROOT })
  const result = await tool.execute({}, { agent: ROOT })
  const [{ type, text }] = result.content
  assert.equal(type, 'text')
  assert.match(text, /委派状态：共 4 条，本次显示 4 条/)
  assert.match(text, /运行中 1，已结束 3，工作树待评审 0/)
  assert.match(text, /【running】任务 running：执行 running，租约 held/)
  assert.match(text, /【waiting】任务 waiting：执行 ended，租约 held/)
  assert.match(text, /【settled】任务 settled：执行 ended，租约 released/)
  assert.match(text, /【reader】任务 reader：执行 ended，租约 none/)
  assert.doesNotMatch(text, /另一个父会话的私有任务/)
  assert.deepEqual(tool.output.render({}, result), result.content)
  assert.deepEqual(result.details, timeline.queryParent(ROOT.id))
  result.details.items[0].label = '读者的修改'
  assert.notEqual(timeline.queryParent(ROOT.id).items[0].label, '读者的修改')
})

test('仅依据 exec.agent.id 查询，不会从参数或其他会话字段读取', async () => {
  const { timeline } = makeFixture()
  const tool = createDelegateStatusTool({ timeline })
  const hidden = await tool.execute({ childId: 'private' }, { agent: ROOT, parentId: OTHER.id })
  assert.equal(hidden.details.parentId, ROOT.id)
  assert.equal(hidden.details.total, 0)
  assert.deepEqual(hidden.details.items, [])
  assert.match(hidden.content[0].text, /当前会话没有符合条件/)
  assert.doesNotMatch(hidden.content[0].text, /另一个父会话的私有任务/)

  const own = await tool.execute({ childId: 'private' }, { agent: OTHER })
  assert.deepEqual(own.details.items.map(({ childId }) => childId), ['private'])
  await assert.rejects(
    () => tool.execute({ parentId: OTHER.id, childId: 'private' }, { agent: ROOT }),
    /不接受 parentId 参数/,
  )
})

test('拒绝子代理和缺失会话身份，且不触碰查询状态库', async () => {
  const callers = []
  const tool = createDelegateStatusTool({
    timeline: { queryParent: () => assert.fail('未经授权的调用不能触碰状态库') },
    isRootAgent(agent) {
      callers.push(agent)
      return agent === ROOT
    },
  })
  await assert.rejects(() => tool.execute({}, { agent: CHILD }), /仅限根代理调用/)
  await assert.rejects(() => tool.execute({}, undefined), /无法识别调用代理的会话 ID/)
  await assert.rejects(() => tool.execute({}, { agent: { session: { id: ROOT.id } } }), /无法识别调用代理的会话 ID/)
  assert.deepEqual(callers, [CHILD])
})

test('查询支持精确子代理、筛选未结束和限制输出条数', async () => {
  const { timeline } = makeFixture()
  const tool = createDelegateStatusTool({ timeline })
  const exec = { agent: ROOT }
  const limited = await tool.execute({ limit: 1 }, exec)
  assert.equal(limited.details.total, 4)
  assert.equal(limited.details.items.length, 1)
  assert.equal(limited.details.items[0].childId, 'running')
  const selected = await tool.execute({ childId: 'settled', limit: 64 }, exec)
  assert.deepEqual(selected.details.items.map(({ childId }) => childId), ['settled'])
  const running = await tool.execute({ includeCompleted: false }, exec)
  assert.equal(running.details.total, 1)
  assert.equal(running.details.counts.running, 1)
  assert.deepEqual(running.details.items.map(({ childId }) => childId), ['running'])
})

for (const action of [undefined, 'query', 'summary']) {
  test(`正常 ${action ?? '默认 query'} 不附加提示或 ignoredParams，保留 details 对象`, async () => {
    const { timeline } = makeFixture()
    const details = Object.freeze(action === 'summary'
      ? timeline.queryDelivery(ROOT.id, { includeCompleted: true, limit: 20 })
      : timeline.queryParent(ROOT.id))
    const tool = createDelegateStatusTool({ timeline: {
      queryParent: () => details,
      queryDelivery: () => details,
    } })
    const result = await tool.execute({ action }, { agent: ROOT })
    assert.deepEqual(Object.keys(result), ['content', 'details'])
    assert.equal(result.details, details)
    assert.equal(Object.hasOwn(result.details, 'ignoredParams'), false)
    assert.doesNotMatch(result.content[0].text, /^提示：/)
    assert.match(result.content[0].text, action === 'summary' ? /^交付摘要/ : /^委派状态/)
  })
}

for (const action of ['query', 'summary']) {
  const harmlessCases = [
    { extras: { readOnly: true }, ignoredParams: ['readOnly'] },
    { extras: { readOnly: false }, ignoredParams: ['readOnly'] },
    { extras: { writeScope: [] }, ignoredParams: ['writeScope'] },
    { extras: { readOnly: false, writeScope: [] }, ignoredParams: ['readOnly', 'writeScope'] },
    { extras: { readOnly: true, writeScope: [] }, ignoredParams: ['readOnly', 'writeScope'] },
  ]
  for (const { extras, ignoredParams } of harmlessCases) {
    test(`Issue #11：显式 ${action} 忽略无害误传 ${JSON.stringify(extras)} 并提示`, async () => {
      const { timeline } = makeFixture()
      const tool = createDelegateStatusTool({
        timeline,
        editNextTurn: () => assert.fail('只读查询不能修改下一轮配置'),
      })
      const queryArgs = action === 'summary' && extras.readOnly === true && extras.writeScope
        ? { action, limit: 1 }
        : { action }
      const baseline = await tool.execute(queryArgs, { agent: ROOT })
      const result = await tool.execute({ ...queryArgs, ...extras }, { agent: ROOT })
      const notice = `提示：action="${action}" 为只读查询，已忽略仅用于 edit 的参数（${ignoredParams.join('、')}）；未修改子代理配置，也未按 readOnly 筛选。下次查询请省略这些字段；如需修改下一轮配置，请改用 action: "edit"。`
      assert.equal(result.content[0].text, `${notice}\n${baseline.content[0].text}`)
      assert.deepEqual(result.details.ignoredParams, ignoredParams)
      assert.deepEqual(result.details, { ...baseline.details, ignoredParams })
      assert.equal(result.details.total, 4)
      assert.equal(result.details.items.length, queryArgs.limit ?? 4)
      assert.equal(Object.hasOwn(baseline.details, 'ignoredParams'), false)
      assert.deepEqual(tool.output.render({}, result), result.content)
    })
  }

  test(`显式 ${action} 的 ignoredParams 不写入 timeline 返回的 details`, async () => {
    const { timeline } = makeFixture()
    const details = Object.freeze(action === 'summary'
      ? timeline.queryDelivery(ROOT.id, { includeCompleted: true, limit: 20 })
      : timeline.queryParent(ROOT.id))
    const tool = createDelegateStatusTool({ timeline: {
      queryParent: () => details,
      queryDelivery: () => details,
    } })
    const result = await tool.execute({ action, readOnly: false }, { agent: ROOT })
    assert.notEqual(result.details, details)
    assert.deepEqual(result.details, { ...details, ignoredParams: ['readOnly'] })
    assert.equal(Object.hasOwn(details, 'ignoredParams'), false)
  })

  const invalidCases = [
    { writeScope: ['src/a.js'] },
    { readOnly: 'true' },
    { readOnly: null },
    { writeScope: 'src/a.js' },
    { writeScope: null },
    { readOnly: false, writeScope: ['src/a.js'] },
    { readOnly: 'true', writeScope: [] },
  ]
  for (const extras of invalidCases) {
    test(`显式 ${action} 在触碰 timeline 前拒绝 ${JSON.stringify(extras)} 并给出自愈指引`, async () => {
      const tool = createDelegateStatusTool({ timeline: createUntouchableTimeline() })
      const fields = ['readOnly', 'writeScope'].filter(name => Object.hasOwn(extras, name)).join('、')
      await assert.rejects(() => tool.execute({ action, ...extras }, { agent: ROOT }), (error) => {
        assert.equal(error.message, `action="${action}" 为只读查询，不接受仅用于 edit 的参数：${fields}。若要查询，请移除 ${fields} 后重试；若要修改子代理下一轮配置，请改为 action: "edit" 并传入 childId。`)
        return true
      })
    })
  }

  for (const invalid of [{ limit: 0 }, { includeCompleted: 'false' }]) {
    test(`显式 ${action} 忽略无害参数后仍在触碰 timeline 前校验 ${JSON.stringify(invalid)}`, async () => {
      const tool = createDelegateStatusTool({ timeline: createUntouchableTimeline() })
      await assert.rejects(
        () => tool.execute({ action, readOnly: false, ...invalid }, { agent: ROOT }),
        Object.hasOwn(invalid, 'limit') ? /limit 必须是 1\.\.64 之间的整数/ : /includeCompleted 必须是布尔值/,
      )
    })
  }
}

for (const args of [
  { readOnly: false },
  { readOnly: true },
  { writeScope: [] },
  { writeScope: ['src/a.js'] },
  { readOnly: true, writeScope: [] },
  { action: undefined, readOnly: false },
  { readOnly: 'true' },
  { readOnly: null },
  { writeScope: 'src/a.js' },
  { writeScope: null },
]) {
  test(`默认 query${Object.hasOwn(args, 'action') ? '（action 为 undefined）' : ''} 在触碰 timeline 前拒绝编辑参数 ${JSON.stringify(args)}`, async () => {
    const tool = createDelegateStatusTool({ timeline: createUntouchableTimeline() })
    const fields = ['readOnly', 'writeScope'].filter(name => Object.hasOwn(args, name)).join('、')
    await assert.rejects(() => tool.execute(args, { agent: ROOT }), (error) => {
      assert.equal(error.message, `未指定 action（默认只读 query），不接受仅用于 edit 的参数：${fields}。若要查询，请移除 ${fields}（不要传 false/true 或 []）后重试；若要修改子代理下一轮配置，请显式传入 action: "edit" 与 childId。`)
      return true
    })
  })
}

test('非法 action 不会进入只读参数容错或触碰 timeline', async () => {
  const tool = createDelegateStatusTool({ timeline: createUntouchableTimeline() })
  await assert.rejects(
    () => tool.execute({ action: 'other', readOnly: true, writeScope: [] }, { agent: ROOT }),
    /action 必须是 query、summary 或 edit/,
  )
})

for (const changes of [
  { writeScope: ['src/a.js'] },
  { readOnly: true, writeScope: [] },
  { readOnly: false },
]) {
  test(`edit 仍正常调用 editNextTurn：${JSON.stringify(changes)}`, async () => {
    const calls = []
    const signal = new AbortController().signal
    const saved = { childId: 'reader', pendingNextTurn: changes }
    const tool = createDelegateStatusTool({
      timeline: createUntouchableTimeline(),
      async editNextTurn(...args) {
        calls.push(args)
        return saved
      },
    })
    const result = await tool.execute({ action: 'edit', childId: ' reader ', ...changes }, { agent: ROOT, signal })
    assert.deepEqual(calls, [[ROOT, 'reader', { writeScope: changes.writeScope, readOnly: changes.readOnly }, signal]])
    assert.deepEqual(result.details, { action: 'edit', ...saved })
    assert.match(result.content[0].text, /^已保存.*下一轮配置.*send_message/)
    assert.equal(Object.hasOwn(result.details, 'ignoredParams'), false)
  })
}

test('执行端在触碰状态库前拒绝不符合 schema 的参数', async () => {
  const tool = createDelegateStatusTool({
    timeline: { queryParent: () => assert.fail('不合法的参数不能触碰状态库') },
  })
  const exec = { agent: ROOT }
  for (const limit of [0, 65, -1, 1.5, '20', null]) {
    await assert.rejects(() => tool.execute({ limit }, exec), /limit 必须是 1\.\.64 之间的整数/)
  }
  await assert.rejects(() => tool.execute({ childId: ' ' }, exec), /childId 必须是非空字符串/)
  await assert.rejects(() => tool.execute({ includeCompleted: 'false' }, exec), /includeCompleted 必须是布尔值/)
})

test('未传分页参数默认展示最近的 20 条，而总览不截断', async () => {
  const { timeline, dispatch } = makeFixture()
  for (let index = 1; index <= 25; index += 1) dispatch(`recent-${index}`)
  const tool = createDelegateStatusTool({ timeline })
  const result = await tool.execute(undefined, { agent: ROOT })
  assert.equal(result.details.total, 29)
  assert.equal(result.details.counts.running, 26)
  assert.equal(result.details.items.length, 20)
  assert.equal(result.details.items[0].childId, 'recent-25')
})

test('透出工作树交付摘要并在分页前统计待评审和冲突项', async () => {
  const { timeline, dispatch } = makeFixture()
  const states = ['ready_for_review', 'merge_conflict', 'merged', 'discarded', 'cleanup_failed', 'active']
  for (const state of states) {
    dispatch(state, { worktree: {
      id: `wt-${state}`, branch: `isolated/${state}`, path: `/repo/pool/${state}`,
      execCwd: '/internal-cwd', baseCommit: 'base',
    } })
    timeline.recordWorktreeState(state, { state, commits: 2, dirty: true, locked: state === 'merged',
      mergeCommit: 'merge', conflictFiles: ['src/a.js'] })
    if (state !== 'active') {
      timeline.recordEnded({ childId: state })
    }
  }
  const { execute } = createDelegateStatusTool({ timeline })
  const exec = { agent: ROOT }
  const limited = await execute({ limit: 1 }, exec)
  assert.equal(limited.details.total, 10)
  assert.equal(limited.details.items.length, 1)
  assert.equal(limited.details.counts.worktreePendingReview, 2)
  assert.match(limited.content[0].text, /工作树待评审 2/)
  const conflict = await execute({ childId: 'merge_conflict' }, exec)
  assert.deepEqual(conflict.details.items[0].worktree, {
    id: 'wt-merge_conflict', branch: 'isolated/merge_conflict', state: 'merge_conflict',
    locked: false, execCwd: '/internal-cwd', baseCommit: 'base', mergeCommit: 'merge', conflictFiles: ['src/a.js'], path: '/repo/pool/merge_conflict',
  })
  assert.match(conflict.content[0].text, /\[wt:wt-merge_conflict merge_conflict\]/)
  const merged = await execute({ childId: 'merged' }, exec)
  assert.equal(merged.details.items[0].worktree.locked, true)
  assert.equal(merged.details.counts.worktreePendingReview, 0)
  assert.equal((await execute({ includeCompleted: false }, exec)).details.counts.worktreePendingReview, 0)
  assert.equal((await execute({ childId: 'settled' }, exec)).details.items[0].worktree, null)
})
