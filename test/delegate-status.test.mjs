import assert from 'node:assert/strict'
import test from 'node:test'
import { TOOL_GUIDANCE_SECTION_PREFIX } from '../lib/api.js'
import { DEFAULT_DELEGATE_STATUS_TOOL_NAME, createDelegateStatusTool, describeDelegateStatus } from '../lib/delegate-status.js'
import { toolGuidanceFor } from '../lib/rules.js'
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
  assert.deepEqual(Object.keys(tool.parameters), ['action', 'childId', 'includeCompleted', 'limit', 'writeScope', 'readOnly',
    'provider', 'model', 'reasoning_effort', 'retire'])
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
  for (const name of ['provider', 'model', 'reasoning_effort']) {
    assert.equal(tool.parameters[name].type, 'string')
    assert.match(tool.parameters[name].description, /仅 edit/)
    assert.match(tool.parameters[name].description, /query\/summary 必须省略/)
  }
  assert.equal(tool.parameters.retire.type, 'boolean')
  assert.match(tool.parameters.retire.description, /仅 edit/)
  assert.match(tool.parameters.retire.description, /query\/summary 必须省略/)
  assert.match(tool.parameters.retire.description, /worktree_manage/)
  assert.match(tool.description, /白名单/)
  assert.match(tool.description, /retire: true.*退出复用池/)
  assert.match(tool.description, /既有 Worktree 仍需显式用 worktree_manage/)
  assert.match(tool.parameters.readOnly.description, /不支持按此筛选/)
  assert.equal(tool.parameters.childId.type, 'string')
  assert.equal(tool.parameters.includeCompleted.type, 'boolean')
  assert.equal(tool.parameters.includeCompleted.default, true)
  assert.equal(tool.parameters.limit.type, 'integer')
  assert.equal(tool.parameters.limit.default, 20)
  assert.deepEqual(tool.parameters.limit.enum, Array.from({ length: 64 }, (_, index) => index + 1))
  assert.equal(createDelegateStatusTool({ timeline, toolName: 'check' }).name, 'check')
})

test('O1: delegate_status 附带静态 guidance，非标准工具名不附加', () => {
  const timeline = createDispatchTimeline()
  const tool = createDelegateStatusTool({ timeline })
  const guidance = tool.guidance
  const expected = toolGuidanceFor(DEFAULT_DELEGATE_STATUS_TOOL_NAME)
  assert.equal(guidance, expected)
  assert.equal(guidance.section, TOOL_GUIDANCE_SECTION_PREFIX + DEFAULT_DELEGATE_STATUS_TOOL_NAME)
  assert.equal(guidance.section, 'tool:delegate_status')
  assert.equal(guidance.order, 'TOOL_SUBAGENT')
  assert.equal(typeof guidance.text, 'string')
  assert.ok(guidance.text.trim().length > 0)
  assert.equal(typeof guidance.retirement, 'string')
  assert.ok(guidance.retirement.trim().length > 0)
  assert.ok(Object.isFrozen(guidance))
  const custom = createDelegateStatusTool({ timeline, toolName: 'check' })
  assert.equal(custom.name, 'check')
  assert.equal('guidance' in custom, false)
})

test('工具描述区分闲置下一轮编辑与运行中可写子代理实时增量扩展', () => {
  for (const childReusePolicy of [undefined, 'adaptive', 'strict', 'independent']) {
    const description = describeDelegateStatus({ childReusePolicy })
    assert.match(description, /闲置.*(下一轮配置|续跑)/)
    assert.match(description, /运行中的可写子代理.*实时增量扩展.*合并取并集.*不收窄.*冲突.*拒绝.*send_message.*补充/)
    assert.match(description, /运行中.*不支持.*readOnly/)
  }
  const tool = createDelegateStatusTool({ timeline: createDispatchTimeline() })
  assert.match(tool.description, /保存闲置子代理的下一轮配置（替换原范围或切为只读/)
  assert.match(tool.parameters.writeScope.description, /闲置子代理替换下一轮写路径/)
  assert.match(tool.parameters.writeScope.description, /运行中可写子代理实时增量扩展.*合并取并集.*不收窄.*冲突.*拒绝.*send_message.*补充/)
  assert.match(tool.parameters.writeScope.description, /切只读时省略或传空数组/)
  assert.match(tool.parameters.action.description, /运行中可写子代理实时增量扩展 writeScope/)
})

test('运行中实时扩域回执列出当前并集并提示紧接着用 send_message 补充要求', async () => {
  const signal = new AbortController().signal
  const calls = []
  const saved = {
    childId: 'child', parentId: ROOT.id, appliedLive: true, readOnly: false,
    writeScope: ['src/a.js', 'extra.js'], addedWriteScope: ['extra.js'], leaseId: 'lease-child',
  }
  const tool = createDelegateStatusTool({
    timeline: createUntouchableTimeline(),
    async editNextTurn(...args) { calls.push(args); return saved },
  })
  const result = await tool.execute({ action: 'edit', childId: ' child ', writeScope: ['extra.js'] }, { agent: ROOT, signal })
  assert.deepEqual(calls, [[ROOT, 'child', { writeScope: ['extra.js'], readOnly: undefined }, signal]])
  assert.deepEqual(result.details, { action: 'edit', ...saved })
  assert.equal(result.content[0].text,
    '已为运行中子代理 child 实时扩展写作用域（当前生效：src/a.js、extra.js）。请紧接着用 send_message 向该子代理补充新任务要求。')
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

test('edit 白名单换模型：规范化路由、透传 signal 并提示唤醒同一子代理', async () => {
  const calls = []
  const signal = new AbortController().signal
  const tool = createDelegateStatusTool({
    timeline: createUntouchableTimeline(),
    editNextTurn: () => assert.fail('只换模型不应写入下一轮写域配置'),
    retireChild: () => assert.fail('只换模型不应退役'),
    async switchModel(...args) {
      calls.push(args)
      return { activeRoute: args[2], switched: true }
    },
  })
  const result = await tool.execute({ action: 'edit', childId: ' child ', provider: ' p ', model: ' m ', reasoning_effort: ' High ' }, { agent: ROOT, signal })
  assert.deepEqual(calls, [[ROOT, 'child', { provider: 'p', model: 'm', reasoningEffort: 'High' }, signal]])
  assert.deepEqual(result.details, { action: 'edit', activeRoute: { provider: 'p', model: 'm', reasoningEffort: 'High' }, switched: true })
  assert.match(result.content[0].text, /切换为 p\/m/)
  assert.match(result.content[0].text, /send_message/)
  assert.equal(Object.hasOwn(result.details, 'ignoredParams'), false)
  for (const effort of [' off ', 'OFF', '   ']) {
    await tool.execute({ action: 'edit', childId: 'child', provider: 'p', model: 'm', reasoning_effort: effort }, { agent: ROOT })
    assert.deepEqual(calls.at(-1)[2], { provider: 'p', model: 'm' }, JSON.stringify(effort))
    assert.equal(Object.hasOwn(calls.at(-1)[2], 'reasoningEffort'), false)
  }
})

test('换模型必须成对提供非空 provider/model，并拒绝错误类型与缺失回调', async () => {
  for (const wrong of [{ provider: 1, model: 'm' }, { provider: 'p', model: 2 }, { provider: 'p', model: 'm', reasoning_effort: 3 }]) {
    const tool = createDelegateStatusTool({ timeline: createUntouchableTimeline(), switchModel: () => assert.fail('非法类型不能换模型') })
    await assert.rejects(() => tool.execute({ action: 'edit', childId: 'c', ...wrong }, { agent: ROOT }),
      new RegExp(`${Object.keys(wrong).find((key) => typeof wrong[key] !== 'string')} 必须是字符串`))
  }
  for (const partial of [{ provider: 'p' }, { model: 'm' }, { reasoning_effort: 'high' }, { provider: ' ', model: 'm' },
    { provider: 'p', model: '   ' }, { provider: '', model: 'm', reasoning_effort: 'high' }]) {
    const tool = createDelegateStatusTool({ timeline: createUntouchableTimeline(), switchModel: () => assert.fail('半空路由不能换模型') })
    await assert.rejects(() => tool.execute({ action: 'edit', childId: 'c', ...partial }, { agent: ROOT }),
      /切换模型必须成对提供非空字符串 provider 与 model/)
  }
  const missing = createDelegateStatusTool({ timeline: createUntouchableTimeline() })
  await assert.rejects(() => missing.execute({ action: 'edit', childId: 'c', provider: 'p', model: 'm' }, { agent: ROOT }),
    /当前环境不支持受控切换子代理模型/)
  await assert.rejects(() => missing.execute({ action: 'edit', childId: 'c' }, { agent: ROOT }),
    /edit 至少需要提供 writeScope 或 readOnly/)
  await assert.rejects(() => missing.execute({ action: 'edit', childId: 'c', retire: false }, { agent: ROOT }),
    /retire 仅支持传 true/)
})

test('edit 可在同一调用中保存写域配置并换模型，合并细节与回执', async () => {
  const order = []
  const signal = new AbortController().signal
  const tool = createDelegateStatusTool({
    timeline: createUntouchableTimeline(),
    async editNextTurn(...args) {
      order.push('write')
      assert.deepEqual(args, [ROOT, 'child', { writeScope: [' src/a.js '], readOnly: false }, signal])
      return { pendingNextTurn: { writeScope: [' src/a.js '], readOnly: false } }
    },
    async switchModel(...args) {
      order.push('switch')
      assert.deepEqual(args, [ROOT, 'child', { provider: 'p2', model: 'm2' }, signal])
      return { activeRoute: { provider: 'p2', model: 'm2' } }
    },
  })
  const result = await tool.execute({ action: 'edit', childId: ' child ', writeScope: [' src/a.js '], readOnly: false,
    provider: ' p2 ', model: ' m2 ', reasoning_effort: 'off' }, { agent: ROOT, signal })
  assert.deepEqual(order, ['write', 'switch'])
  assert.deepEqual(result.details, { action: 'edit', pendingNextTurn: { writeScope: [' src/a.js '], readOnly: false },
    activeRoute: { provider: 'p2', model: 'm2' } })
  assert.match(result.content[0].text, /^已保存 child 的下一轮配置，并将子代理模型切换为 p2\/m2。.*send_message/)
})

test('edit retire:true 调用退役回调并保留 Worktree 人工评审提醒', async () => {
  const calls = []
  const signal = new AbortController().signal
  const tool = createDelegateStatusTool({
    timeline: createUntouchableTimeline(),
    switchModel: () => assert.fail('退役不能换模型'),
    editNextTurn: () => assert.fail('退役不能写配置'),
    async retireChild(...args) {
      calls.push(args)
      return { retiredAt: 123, wasRunning: true, stoppedRunId: 'run-1' }
    },
  })
  const result = await tool.execute({ action: 'edit', childId: ' worker ', retire: true }, { agent: ROOT, signal })
  assert.deepEqual(calls, [[ROOT, 'worker', signal]])
  assert.deepEqual(result.details, { action: 'edit', childId: 'worker', retired: true, retiredAt: 123, wasRunning: true, stoppedRunId: 'run-1' })
  assert.match(result.content[0].text, /已退役 worker.*退出复用池.*delegate.*干净重派/)
  assert.match(result.content[0].text, /既有 Worktree 仍需显式调用 worktree_manage 评审或丢弃/)
  assert.equal(Object.hasOwn(result.details, 'ignoredParams'), false)
  const missing = createDelegateStatusTool({ timeline: createUntouchableTimeline() })
  await assert.rejects(() => missing.execute({ action: 'edit', childId: 'worker', retire: true }, { agent: ROOT }),
    /当前环境不支持退役子代理/)
  await assert.rejects(() => missing.execute({ action: 'edit', childId: 'worker', retire: 'true' }, { agent: ROOT }),
    /retire 必须是布尔值/)
})

test('edit retire:true surfaces the retained synced worktree and its explicit discard hint', async () => {
  const retainedWorktree = { id: 'wt-synced-7', state: 'synced', branch: 'dsh-wt/wt-synced-7' }
  const tool = createDelegateStatusTool({
    timeline: createUntouchableTimeline(),
    async retireChild() {
      return { childId: 'worker', parentId: ROOT.id, retiredAt: 456, retainedWorktree }
    },
  })
  const result = await tool.execute({ action: 'edit', childId: ' worker ', retire: true }, { agent: ROOT })
  assert.deepEqual(result.details, {
    action: 'edit', childId: 'worker', retired: true,
    parentId: ROOT.id, retiredAt: 456, retainedWorktree,
  })
  const text = result.content[0].text
  assert.match(text, /已退役 worker.*退出复用池/)
  assert.ok(text.includes('该子代理仍保留已同步工作树 wt-synced-7（state: synced），确认不再需要后可调用 worktree_manage(action: "discard", worktreeId: "wt-synced-7") 清理。'))
  assert.ok(text.split('\n').includes('该子代理仍保留已同步工作树 wt-synced-7（state: synced），确认不再需要后可调用 worktree_manage(action: "discard", worktreeId: "wt-synced-7") 清理。'))
})

test('edit retire:true omits the cleanup hint when no reusable worktree was retained', async () => {
  for (const retired of [
    { retiredAt: 1 },
    { retiredAt: 1, retainedWorktree: null },
    { retiredAt: 1, retainedWorktree: { state: 'merged', branch: null } },
  ]) {
    const tool = createDelegateStatusTool({
      timeline: createUntouchableTimeline(),
      async retireChild() { return retired },
    })
    const result = await tool.execute({ action: 'edit', childId: 'worker', retire: true }, { agent: ROOT })
    assert.doesNotMatch(result.content[0].text, /已同步工作树|state: synced|action: "discard"/)
    assert.match(result.content[0].text, /既有 Worktree 仍需显式调用 worktree_manage 评审或丢弃。/)
  }
})

test('edit retire:true 禁止与写配置或换模型参数混传，不触碰回调', async () => {
  const tool = createDelegateStatusTool({
    timeline: createUntouchableTimeline(),
    retireChild: () => assert.fail('混传不能退役'),
    switchModel: () => assert.fail('混传不能换模型'),
    editNextTurn: () => assert.fail('混传不能写配置'),
  })
  for (const extras of [{ writeScope: [] }, { readOnly: false }, { provider: 'p' }, { model: 'm' },
    { provider: 'p', model: 'm', reasoning_effort: 'high' }, { writeScope: ['a'], readOnly: true }]) {
    await assert.rejects(() => tool.execute({ action: 'edit', childId: 'worker', retire: true, ...extras }, { agent: ROOT }),
      /retire: true 不能与 .* 同时使用；请分两次调用 edit。/)
  }
})

test('query/summary/默认查询在触碰状态库前拒绝换模型与退役参数', async () => {
  for (const action of ['query', 'summary']) {
    for (const params of [{ provider: 'p' }, { model: 'm' }, { reasoning_effort: 'high' }, { retire: false }]) {
      const field = Object.keys(params)[0]
      const tool = createDelegateStatusTool({ timeline: createUntouchableTimeline(), switchModel: () => assert.fail('只读查询不能换模型'),
        retireChild: () => assert.fail('只读查询不能退役') })
      await assert.rejects(() => tool.execute({ action, ...params }, { agent: ROOT }), (error) => {
        assert.ok(error.message.includes(`action="${action}" 为只读查询，不接受仅用于 edit 的参数：${field}`))
        assert.match(error.message, /换模型或退役/)
        return true
      })
    }
    const tool = createDelegateStatusTool({ timeline: createUntouchableTimeline(), switchModel: () => assert.fail('不能在查询中换模型') })
    await assert.rejects(() => tool.execute({ action, retire: false, model: 'm', provider: 'p', reasoning_effort: '' }, { agent: ROOT }),
      /不接受仅用于 edit 的参数：provider、model、reasoning_effort、retire。.*换模型或退役子代理/)
  }
  const tool = createDelegateStatusTool({ timeline: createUntouchableTimeline(), switchModel: () => assert.fail('默认查询不能换模型') })
  await assert.rejects(() => tool.execute({ provider: 'p', model: 'm' }, { agent: ROOT }),
    /未指定 action（默认只读 query），不接受仅用于 edit 的参数：provider、model。.*换模型或退役子代理/)
})

test('query/summary 将退役标为 retired 且优先于 archived，旧归档仍保持 archived', async () => {
  const timeline = createDispatchTimeline({ now: () => 100 })
  timeline.hydrateEntries([
    { parentId: ROOT.id, childId: 'retired', dispatchState: 'ended', startedAt: 1, endedAt: 2, reuseExpiresAt: 3, updatedAt: 4, retiredAt: 4, label: '已退役' },
    { parentId: ROOT.id, childId: 'archived', dispatchState: 'ended', startedAt: 1, endedAt: 2, reuseExpiresAt: 3, updatedAt: 3, label: '旧归档' },
  ])
  const tool = createDelegateStatusTool({ timeline, now: () => 100 })
  for (const action of ['query', 'summary']) {
    const result = await tool.execute({ action }, { agent: ROOT })
    assert.equal(result.details.items.find(row => row.childId === 'retired').reuseStatus, 'retired')
    assert.equal(result.details.items.find(row => row.childId === 'archived').reuseStatus, 'archived')
    assert.doesNotMatch(result.content[0].text, /已闲置超时归档，不再复用，请新建子代理：retired(?:。|、|$)/)
    if (action === 'query') assert.match(result.content[0].text, /【retired】.*诊断：已退役，不再复用。/)
  }
})

test('fallbackWhitelistFor 仅给对应条目附加非空白名单，空值或回调异常不破坏查询', async () => {
  const { timeline } = makeFixture()
  const whitelist = [{ provider: ' p2 ', model: 'm2', reasoningEffort: 'low' }]
  const seen = []
  const tool = createDelegateStatusTool({ timeline, now: () => 100, fallbackWhitelistFor(parent, item) {
    assert.equal(parent, ROOT)
    seen.push(item.childId)
    if (item.childId === 'waiting') return whitelist
    if (item.childId === 'reader') throw new Error('broken whitelist source')
    return []
  } })
  const allowed = await tool.execute({ childId: 'waiting' }, { agent: ROOT })
  assert.deepEqual(allowed.details.items[0].fallbackWhitelist, whitelist)
  assert.notEqual(allowed.details.items[0].fallbackWhitelist, whitelist)
  assert.notEqual(allowed.details.items[0].fallbackWhitelist[0], whitelist[0])
  assert.equal(allowed.details.items[0].reuseStatus, undefined)
  for (const childId of ['reader', 'running']) {
    const result = await tool.execute({ childId }, { agent: ROOT })
    assert.equal(Object.hasOwn(result.details.items[0], 'fallbackWhitelist'), false)
  }
  assert.deepEqual(seen, ['waiting', 'reader', 'running'])
  const summary = await tool.execute({ action: 'summary', childId: 'waiting' }, { agent: ROOT })
  assert.deepEqual(summary.details.items[0].fallbackWhitelist, whitelist)
})

test('renderStatus 仅在存在诊断信息时追加精简后缀，旧输出保持原样', async () => {
  const { timeline } = makeFixture()
  const tool = createDelegateStatusTool({ timeline })
  const legacy = await tool.execute({ childId: 'running' }, { agent: ROOT })
  assert.doesNotMatch(legacy.content[0].text, /诊断：/)
  assert.match(legacy.content[0].text, /【running】任务 running：执行 running，租约 held。$/)
  timeline.recordDiagnostic({ parentId: ROOT.id, childId: 'running', activeRoute: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    retryCount: 2, maxRetries: 3, fallbackCount: 1, lastFailureCode: 'RATE_LIMIT', lastFailureStatus: 429,
    lastRetryReason: 'RATE_LIMIT', lastRetriedAt: 250, at: 260 })
  const diagnosed = await tool.execute({ childId: 'running' }, { agent: ROOT })
  assert.ok(diagnosed.content[0].text.includes(' 诊断：当前模型 p/m（推理强度 high）；同模型自动重试 2/3 次；自动回退 1 次；最近失败 RATE_LIMIT / HTTP 429；最近重试原因 RATE_LIMIT。'))
  assert.equal(diagnosed.details.items[0].activeRoute.model, 'm')
  assert.equal(diagnosed.details.items[0].lastFailureStatus, 429)
  timeline.recordDiagnostic({ parentId: ROOT.id, childId: 'running', activeRoute: null, retryCount: 0, maxRetries: null,
    fallbackCount: 0, lastFailureCode: null, lastFailureStatus: null, lastRetryReason: null, at: 270 })
  const cleared = await tool.execute({ childId: 'running' }, { agent: ROOT })
  assert.doesNotMatch(cleared.content[0].text, /诊断：/)
})
