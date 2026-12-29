import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import {
  SUPERVISE_SOURCE_KIND,
  REPEAT_TOOL_REMINDER_SOURCE_KIND,
} from '../lib/supervision-log.js'
import { RETRY_SOURCE_KIND } from '../lib/retry.js'
import { SUPERVISION_TODO_DENIAL, createSupervisionTurnState } from '../lib/gate.js'
import {
  isParentBusy,
  createSupervision,
  createSupervisionHooks,
  createSupervisionPreStep,
  createTodoSnapshotTracker,
} from '../lib/supervision-inbox.js'

function makeInboxMock() {
  const inbox = {
    nextTurn: [],
    nextStep: [],
    replaces: [],
    removes: [],
    replace(messageId, message) {
      for (const key of ['nextTurn', 'nextStep']) {
        const list = inbox[key]
        const index = list.findIndex((item) => item?.id === messageId)
        if (index === -1) continue
        inbox.replaces.push({ messageId, message })
        list.splice(index, 1, message)
        return true
      }
      return false
    },
    remove(messageId) {
      for (const key of ['nextTurn', 'nextStep']) {
        const list = inbox[key]
        const index = list.findIndex((item) => item?.id === messageId)
        if (index === -1) continue
        inbox.removes.push(messageId)
        list.splice(index, 1)
        return true
      }
      return false
    },
  }
  return inbox
}

function makeEnv({ mode = 'idle', children = ['c1', 'c2', 'c3'] } = {}) {
  let msgSeq = 0
  const inbox = makeInboxMock()
  const calls = { followup: [], inject: [], steer: [], flush: 0 }
  const parent = {
    id: 'p1',
    session: { id: 'p1' },
    inbox,
    status: mode === 'running' ? 'running' : 'idle',
    phase: { kind: mode },
    followup(message) { calls.followup.push(message); inbox.nextTurn.push(message) },
    inject(message) { calls.inject.push(message); inbox.nextStep.push(message) },
    steer(message) { calls.steer.push(message); inbox.nextStep.push(message) },
  }
  const agents = new Map([['p1', parent]])
  for (const id of children) agents.set(id, { id, status: 'running', session: { id } })
  const ctx = {
    agents: { get: (id) => agents.get(id), turnBoundaryOf: () => ({ lastTurn: 1 }) },
    sessions: {
      get: () => ({ log: [] }),
      flush: async () => { calls.flush += 1; return true },
    },
    sessionProjections: {
      snapshot: () => ({ values: { todos: [{ content: '任务', status: 'in_progress' }] } }),
      stateOf: () => undefined,
    },
  }
  const turnState = createSupervisionTurnState()
  const s = createSupervision({
    ctx,
    config: { superviseEnabled: true },
    logger: { warn: () => {} },
    loadLlm: async () => ({ createUserMessage: (input) => ({ ...input, id: input.id ?? `msg-${++msgSeq}` }) }),
    supervisionTurnState: turnState,
  })
  for (const id of children) {
    s.supervisor.track({ childId: id, parentId: 'p1', startedAt: Date.now() })
  }
  const setMode = (nextMode) => {
    parent.phase = { kind: nextMode }
    parent.status = nextMode === 'running' ? 'running' : 'idle'
  }
  return { s, ctx, parent, inbox, agents, calls, turnState, setMode }
}

test('isParentBusy recognizes running turn phases and falls back cleanly for idle/maintenance/unknown', () => {
  assert.equal(isParentBusy({ phase: { kind: 'running' }, status: 'running' }), true)
  assert.equal(isParentBusy({ phase: { kind: 'running' } }), true)
  assert.equal(isParentBusy({ phase: { kind: 'idle' }, status: 'idle' }), false)
  assert.equal(isParentBusy({ phase: { kind: 'maintenance' }, status: 'idle' }), false)
  assert.equal(isParentBusy({ status: 'running' }), true)
  assert.equal(isParentBusy({ status: 'idle' }), false)
  assert.equal(isParentBusy({ running: true }), true)
  assert.equal(isParentBusy({ running: false }), false)
  assert.equal(isParentBusy({ busy: true }), true)
  assert.equal(isParentBusy({ followup() {} }), false)
  assert.equal(isParentBusy({}), false)
  assert.equal(isParentBusy(null), false)
})

test('busy parent deliveries hitchhike via inject into next-step and overwrite one merged slot via inbox.replace', async () => {
  const { s, inbox, calls } = makeEnv({ mode: 'running' })
  const r1 = await s.deliver('p1', '第一批巡检', ['c1'])
  assert.equal(r1, 'queued')
  assert.equal(calls.followup.length, 0)
  assert.equal(calls.inject.length, 1)
  assert.equal(calls.steer.length, 0, 'never uses steer because steer would wake driver')
  assert.equal(inbox.nextTurn.length, 0)
  assert.equal(inbox.nextStep.length, 1)
  const slotId = inbox.nextStep[0].id
  assert.deepEqual(inbox.nextStep[0].source.childIds, ['c1'])
  assert.equal(s.hasPendingNotice('p1'), true)

  const r2 = await s.deliver('p1', '第二批巡检', ['c2'])
  assert.equal(r2, 'queued')
  assert.equal(calls.inject.length, 1, 'second delivery does not append another next-step item')
  assert.equal(inbox.nextStep.length, 1)
  assert.equal(inbox.nextStep[0].id, slotId, 'overwrites in place keeping slot identity')
  assert.equal(inbox.replaces.length, 1, 'uses parent.inbox.replace')
  assert.deepEqual(inbox.nextStep[0].source.childIds.slice().sort(), ['c1', 'c2'])
  assert.ok(s.pendingNoticeMeta.has(slotId))

  await s.deliver('p1', '第三批巡检', ['c1', 'c3'])
  assert.equal(inbox.nextStep.length, 1)
  assert.deepEqual(inbox.nextStep[0].source.childIds.slice().sort(), ['c1', 'c2', 'c3'])
  assert.equal(inbox.nextStep[0].content[0].text.includes('c2'), true)
  assert.equal(calls.flush >= 3, true)
})

test('idle, maintenance, unknown-state, and non-inject parents continue using followup; retry always uses followup', async () => {
  for (const mode of ['idle', 'maintenance']) {
    const { s, calls } = makeEnv({ mode })
    assert.equal(await s.deliver('p1', '定时巡检', ['c1']), 'queued')
    assert.equal(calls.followup.length, 1)
    assert.equal(calls.inject.length, 0)
  }
  const unknown = makeEnv({ mode: 'running' })
  delete unknown.parent.phase
  delete unknown.parent.status
  assert.equal(await unknown.s.deliver('p1', '未知态巡检', ['c1']), 'queued')
  assert.equal(unknown.calls.followup.length, 1, 'cannot confirm running state -> followup')
  assert.equal(unknown.calls.inject.length, 0)

  const noInject = makeEnv({ mode: 'running' })
  delete noInject.parent.inject
  assert.equal(await noInject.s.deliver('p1', '无 inject 宿主', ['c1']), 'queued')
  assert.equal(noInject.calls.followup.length, 1)

  const busyRetry = makeEnv({ mode: 'running' })
  assert.equal(await busyRetry.s.deliverRetry('p1', '重试提示', ['c1']), 'queued')
  assert.equal(busyRetry.calls.followup.length, 1)
  assert.equal(busyRetry.calls.inject.length, 0)
  assert.equal(busyRetry.inbox.nextTurn[0].source.kind, RETRY_SOURCE_KIND)
})

test('busy parent can transition back to idle and next delivery uses followup while nextStep stays intact', async () => {
  const { s, inbox, calls, setMode } = makeEnv({ mode: 'running' })
  await s.deliver('p1', '忙时搭车', ['c1'])
  assert.equal(inbox.nextStep.length, 1)
  setMode('idle')
  await s.deliver('p1', '空闲唤醒', ['c3'])
  assert.equal(calls.followup.length, 1)
  assert.equal(calls.inject.length, 1)
  assert.equal(inbox.nextTurn.length, 1)
  assert.equal(inbox.nextStep.length, 1)
  assert.equal(s.hasPendingNotice('p1'), true)
})

test('nextStep supervision notices are deduplicated, withdrawn on child settlement, and collapsed when multiple exist', async () => {
  const env = makeEnv({ mode: 'running' })
  const { s, inbox, agents, calls, parent } = env
  const hooks = createSupervisionHooks(s.supervisor, { scheduleReconcileInbox: s.scheduleReconcileInbox })
  hooks.onStarted(parent, { childId: 'c1' }, { description: '任务一' })
  hooks.onStarted(parent, { childId: 'c2' }, { description: '任务二' })

  await s.deliver('p1', '覆盖 c1', ['c1'])
  await s.deliver('p1', '覆盖 c1 c2', ['c1', 'c2'])
  assert.equal(inbox.nextStep.length, 1)
  assert.equal(s.hasPendingNotice('p1'), true)

  // c2 finishes and goes offline; hooks.forget triggers scheduled reconcile.
  agents.delete('c2')
  hooks.forget('c2')
  await yieldTurn()
  await yieldTurn()
  assert.equal(inbox.nextStep.length, 1, 'still-live c1 notice stays in nextStep')
  assert.deepEqual(inbox.nextStep[0].source.childIds, ['c1'])

  // c1 also finishes; nextStep notice is withdrawn completely.
  agents.delete('c1')
  hooks.forget('c1')
  await yieldTurn()
  await yieldTurn()
  assert.equal(inbox.nextStep.filter((m) => m?.source?.kind === SUPERVISE_SOURCE_KIND).length, 0)
  assert.equal(s.hasPendingNotice('p1'), false)

  // Legacy state: two supervision notes already sitting in nextStep get merged into <= 1.
  const legacyA = {
    id: 'legacy-a',
    content: [{ type: 'text', text: '旧纸条 A' }],
    source: { kind: SUPERVISE_SOURCE_KIND, senderSessionId: 'c2', childIds: ['c2'] },
  }
  const legacyB = {
    id: 'legacy-b',
    content: [{ type: 'text', text: '旧纸条 B' }],
    source: { kind: SUPERVISE_SOURCE_KIND, senderSessionId: 'c3', childIds: ['c3'] },
  }
  agents.set('c2', { id: 'c2', status: 'running', session: { id: 'c2' } })
  s.supervisor.track({ childId: 'c2', parentId: 'p1', startedAt: Date.now() })
  inbox.nextStep.push(legacyA, legacyB)
  assert.equal(s.hasPendingNotice('p1'), true)
  const injectsBefore = calls.inject.length
  s.scheduleReconcileInbox('p1')
  await yieldTurn()
  await yieldTurn()
  const remaining = inbox.nextStep.filter((m) => m?.source?.kind === SUPERVISE_SOURCE_KIND)
  assert.equal(remaining.length, 1, 'nextStep supervision notes collapse to one')
  assert.equal(remaining[0].id, 'legacy-a', 'merge overwrites the first nextStep notice slot in place')
  assert.deepEqual(remaining[0].source.childIds.slice().sort(), ['c2', 'c3'])
  assert.equal(calls.inject.length, injectsBefore, 'collapse merges via inbox.replace without extra inject')
})

function makePreStepRig(env) {
  const todoTracker = createTodoSnapshotTracker(env.ctx, { isRegistered: () => true })
  const stats = { restores: 0, binds: 0 }
  const origRestore = todoTracker.restore.bind(todoTracker)
  const origBind = todoTracker.bind.bind(todoTracker)
  todoTracker.restore = async (...args) => { stats.restores += 1; return origRestore(...args) }
  todoTracker.bind = (...args) => { stats.binds += 1; return origBind(...args) }
  const preStep = createSupervisionPreStep({
    ctx: env.ctx,
    config: { restoreTodoOnSupervision: true },
    supervisor: { has: (id) => env.agents.has(id) },
    supervisionTurnState: env.turnState,
    todoTracker,
    nextStep: async (p, next) => next(p),
    rebuildNotice: env.s.rebuildNotice,
    liveNoticeIds: (message, ids) => env.s.liveNoticeIds(message, ids, 'p1'),
  })
  const notice = {
    id: 'notice-hitch-1',
    content: [{ type: 'text', text: '巡检正文' }],
    source: { kind: SUPERVISE_SOURCE_KIND, childIds: ['c1'] },
  }
  const userMessage = {
    id: 'user-1',
    content: [{ type: 'text', text: '用户新指令' }],
    source: { kind: 'user' },
  }
  const invoke = (messages, extra = {}, next) => preStep(
    {
      agent: env.parent,
      turn: 1,
      step: 3,
      messages,
      signal: new AbortController().signal,
      ...extra,
    },
    next ?? (async (p) => ({ kind: 'enter', messages: p.messages })),
  )
  return { stats, invoke, notice, userMessage }
}

test('non-first-step hitchhiking never locks normal tools, never restores todos, and never rejects a running turn', async () => {
  const env = makeEnv({ mode: 'running' })
  const rig = makePreStepRig(env)

  // 1. Pure supervision note riding along a normal mid-turn step.
  const pureDecision = await rig.invoke([rig.notice], { step: 3 })
  assert.equal(pureDecision.kind, 'enter')
  assert.equal(env.turnState.checkTool('p1', 1, 'todo_write'), undefined, 'hitchhike does not bind supervision gate')
  assert.equal(env.turnState.isTurnActive('p1', 1), false)
  assert.equal(rig.stats.binds, 0)
  assert.equal(rig.stats.restores, 0)

  // 2. Mixed batch containing ordinary user message keeps normal semantics and tools unlocked.
  const mixedDecision = await rig.invoke([rig.notice, rig.userMessage], { step: 4 })
  assert.equal(mixedDecision.kind, 'enter')
  assert.equal(mixedDecision.messages.some((m) => m.id === 'user-1'), true)
  assert.equal(env.turnState.checkTool('p1', 1, 'todo_write'), undefined)

  // 3. Notice becomes stale during downstream next() -> enter with cleaned messages, never reject.
  const staleDecision = await rig.invoke([rig.notice], { step: 5 }, async (p) => {
    env.agents.delete('c1')
    return { kind: 'enter', messages: p.messages }
  })
  assert.equal(staleDecision.kind, 'enter', 'must not reject a mid-turn parent (host would end turn blocked)')
  assert.equal(staleDecision.messages.some((m) => m?.source?.kind === SUPERVISE_SOURCE_KIND), false)
  assert.equal(env.turnState.checkTool('p1', 1, 'todo_write'), undefined)
  assert.equal(rig.stats.restores, 0, 'hitchhiking stale notice never restores snapshots into parent turn')

  // 4. Stale-only batch already stale before pre-step on non-first step -> enter without notice.
  const staleUpfront = await rig.invoke([rig.notice], { step: 6 })
  assert.equal(staleUpfront.kind, 'enter')
  assert.equal(staleUpfront.messages.length, 0)
})

test('first-step pure supervision still binds todo gate and rejects stale-only first steps as before', async () => {
  const env = makeEnv({ mode: 'running' })
  const rig = makePreStepRig(env)
  const first = await rig.invoke([rig.notice], { step: 1, turn: 1 })
  assert.equal(first.kind, 'enter')
  assert.equal(env.turnState.checkTool('p1', 1, 'todo_write'), SUPERVISION_TODO_DENIAL)
  assert.equal(rig.stats.binds, 1)

  // Stale notice at first step still rejects a brand-new pure supervision turn.
  env.agents.delete('c1')
  const staleFirst = await rig.invoke([rig.notice], { step: 1, turn: 2 })
  assert.equal(staleFirst.kind, 'reject')
})

test('createSupervision patrol notices follow live getLocale switch and rebuildNotice preserves English', async () => {
  let current = 'zh'
  const env = makeEnv({ mode: 'idle' })
  let msgSeq = 0
  const events = [
    { type: 'turn/start', seq: 1, data: {} },
    { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'implementing parser' }] } } },
    { type: 'tool/call', seq: 3, data: { name: 'read', arguments: '{}' } },
  ]
  env.ctx.sessions.get = () => ({ log: events })
  const s = createSupervision({
    ctx: env.ctx,
    config: { superviseEnabled: true, superviseIntervalSeconds: 0.001, superviseUnlimited: true },
    logger: { warn: () => {} },
    getLocale: () => current,
    loadLlm: async () => ({ createUserMessage: (input) => ({ ...input, id: input.id ?? `i18n-${++msgSeq}` }) }),
  })
  const delivered = []
  env.parent.followup = (m) => { delivered.push(m); env.inbox.nextTurn.push(m) }
  env.parent.inject = (m) => { delivered.push(m); env.inbox.nextStep.push(m) }
  const waitPastInterval = () => new Promise((resolve) => setTimeout(resolve, 25))

  s.supervisor.track({ childId: 'c1', parentId: 'p1', startedAt: Date.now() - 10_000 })
  await waitPastInterval()
  await s.supervisor.inspectNow('c1', { urgent: true })
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].content[0].text, /[\u4e00-\u9fff]/)

  current = 'en'
  env.inbox.nextTurn.length = 0 // consume the zh notice so parent pending dedupe clears
  s.supervisor.forget('c1')
  s.supervisor.track({ childId: 'c1', parentId: 'p1', startedAt: Date.now() - 10_000 })
  await waitPastInterval()
  await s.supervisor.inspectNow('c1', { urgent: true })
  assert.equal(delivered.length, 2)
  const enText = delivered[1].content[0].text
  assert.match(enText, /\[Plugin supervision \| Check 1/)
  assert.match(enText, /Subagent/)
  assert.match(enText, /Running/)
  assert.match(enText, /A\) On track/)
  assert.doesNotMatch(enText, /[\u4e00-\u9fff]/)

  // Saved zh-era notice without composeMeta.locale recomposes in live English.
  const legacy = {
    id: 'legacy-zh-notice',
    content: [{ type: 'text', text: delivered[0].content[0].text }],
    source: { kind: SUPERVISE_SOURCE_KIND, senderSessionId: 'c1', childIds: ['c1'] },
  }
  s.pendingNoticeMeta.set(legacy.id, {
    parentId: 'p1',
    rowsByChildId: new Map([['c1', { childId: 'c1', label: 'parser', startedAt: Date.now() - 10_000 }]]),
    composeMeta: { now: Date.now(), index: 1, max: 3 },
  })
  const rebuilt = s.rebuildNotice(legacy, ['c1'], 'p1')
  assert.match(rebuilt.content[0].text, /\[Plugin supervision \| Check 1/)
  assert.match(rebuilt.content[0].text, /A\) On track/)
  assert.doesNotMatch(rebuilt.content[0].text, /[\u4e00-\u9fff]/)

  // No saved metadata: noticeMetaFor falls back to live log summaries in current locale.
  const fallbackRebuilt = s.rebuildNotice({ ...legacy, id: 'unknown-meta' }, ['c1'], 'p1')
  assert.doesNotMatch(fallbackRebuilt.content[0].text, /[\u4e00-\u9fff]/)
  s.supervisor.forget('c1')
})

test('createSupervision renders the collaboration hint from global or session mainAgentCollaborationEnabled', async () => {
  const env = makeEnv({ mode: 'idle' })
  let msgSeq = 0
  const events = [
    { type: 'turn/start', seq: 1, data: {} },
    { type: 'tool/call', seq: 2, data: { name: 'read', arguments: '{}' } },
  ]
  env.ctx.sessions.get = () => ({ log: events })
  const globalConfig = {
    superviseEnabled: true,
    superviseIntervalSeconds: 0.001,
    superviseUnlimited: true,
    mainAgentCollaborationEnabled: true,
  }
  let sessionConfig
  const s = createSupervision({
    ctx: env.ctx,
    config: globalConfig,
    resolveSessionConfig: () => sessionConfig,
    logger: { warn: () => {} },
    loadLlm: async () => ({ createUserMessage: (input) => ({ ...input, id: input.id ?? `collab-${++msgSeq}` }) }),
  })
  const delivered = []
  env.parent.followup = (m) => { delivered.push(m); env.inbox.nextTurn.push(m) }
  env.parent.inject = (m) => { delivered.push(m); env.inbox.nextStep.push(m) }
  const waitPastInterval = () => new Promise((resolve) => setTimeout(resolve, 25))
  const inspectFresh = async () => {
    env.inbox.nextTurn.length = 0
    s.supervisor.forget('c1')
    s.supervisor.track({ childId: 'c1', parentId: 'p1', startedAt: Date.now() - 10_000 })
    await waitPastInterval()
    await s.supervisor.inspectNow('c1', { urgent: true })
    return delivered[delivered.length - 1].content[0].text
  }

  // Global collaboration on.
  const globalOn = await inspectFresh()
  assert.equal(globalOn.includes('保持子代理继续运行'), true)
  assert.equal(globalOn.includes('严禁调用任何工具'), false)

  // Session override off beats the global switch.
  sessionConfig = { mainAgentCollaborationEnabled: false }
  const sessionOff = await inspectFresh()
  assert.equal(sessionOff.includes('严禁调用任何工具'), true)
  assert.equal(sessionOff.includes('保持子代理继续运行'), false)

  // Global off keeps the default hint.
  sessionConfig = undefined
  globalConfig.mainAgentCollaborationEnabled = false
  const globalOff = await inspectFresh()
  assert.equal(globalOff.includes('严禁调用任何工具'), true)
  assert.equal(globalOff.includes('保持子代理继续运行'), false)

  // Session override on enables collaboration even when the global switch is off.
  sessionConfig = { mainAgentCollaborationEnabled: true }
  const sessionOn = await inspectFresh()
  assert.equal(sessionOn.includes('保持子代理继续运行'), true)
  assert.equal(sessionOn.includes('严禁调用任何工具'), false)

  // Rebuilding without saved metadata falls back to the live collaborative config.
  const legacy = {
    id: 'legacy-collab',
    content: [{ type: 'text', text: globalOn }],
    source: { kind: SUPERVISE_SOURCE_KIND, senderSessionId: 'c1', childIds: ['c1'] },
  }
  const rebuilt = s.rebuildNotice({ ...legacy, id: 'unknown-collab-meta' }, ['c1'], 'p1')
  assert.equal(rebuilt.content[0].text.includes('保持子代理继续运行'), true)
  assert.equal(rebuilt.content[0].text.includes('严禁调用任何工具'), false)
  s.supervisor.forget('c1')
})
