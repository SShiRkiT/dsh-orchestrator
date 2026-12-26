import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DELEGATE_STATUS_TOOL_NAME,
  DELEGATE_TOOL,
  ORCHESTRATE_TOOL,
  ROOT_RULES_SECTION,
  SCENARIO_ROUTING_SECTION,
  TOOL_GUIDANCE_SECTION_PREFIX,
  WORKTREE_MANAGE_TOOL,
  formatSubagentCapacityHint,
  readSubagentCapacity,
} from '../lib/api.js'
import {
  ROOT_RULES_REPLACEMENT,
  ROOT_RULES_RETIREMENT,
  SCENARIO_ROUTING_REPLACEMENT,
  SCENARIO_ROUTING_RETIREMENT,
  dispatchRule,
  liveToolGuidanceFor,
  mainAgentRule,
  toolGuidanceFor,
} from '../lib/rules.js'
import { createDelegateStatusTool } from '../lib/delegate-status.js'

const GUIDED_TOOLS = [DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL]
const INVALID_INTEGERS = [null, undefined, '', '3', true, false, {}, [], NaN, Infinity, -Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]

function observed(reading) {
  const calls = []
  const service = {
    capacityOf(caller) {
      calls.push(caller)
      if (reading instanceof Error) throw reading
      return reading
    },
  }
  return { service, calls }
}

test('public section names, tool names and the guidance prefix stay stable', () => {
  assert.equal(DELEGATE_TOOL, 'delegate')
  assert.equal(ORCHESTRATE_TOOL, 'orchestrate')
  assert.equal(DELEGATE_STATUS_TOOL_NAME, 'delegate_status')
  assert.equal(WORKTREE_MANAGE_TOOL, 'worktree_manage')
  assert.equal(ROOT_RULES_SECTION, 'orchestrator:root-rules')
  assert.equal(SCENARIO_ROUTING_SECTION, 'orchestrator:scenario-model-routing')
  assert.equal(TOOL_GUIDANCE_SECTION_PREFIX, 'tool:')
})

test('dynamic section lifecycle notices are distinct, non-empty literal text', () => {
  const notices = [ROOT_RULES_REPLACEMENT, ROOT_RULES_RETIREMENT, SCENARIO_ROUTING_REPLACEMENT, SCENARIO_ROUTING_RETIREMENT]
  for (const notice of notices) {
    assert.equal(typeof notice, 'string')
    assert.ok(notice.trim().length > 0)
    assert.equal(notice, notice.trim())
  }
  assert.equal(new Set(notices).size, 4)
  assert.match(ROOT_RULES_REPLACEMENT, /取代/)
  assert.match(ROOT_RULES_RETIREMENT, /退役/)
  assert.match(SCENARIO_ROUTING_REPLACEMENT, /取代/)
  assert.match(SCENARIO_ROUTING_RETIREMENT, /退役/)
})

test('toolGuidanceFor returns frozen complete guidance for the four orchestrator tools', () => {
  const seen = new Set()
  for (const name of GUIDED_TOOLS) {
    const guidance = toolGuidanceFor(name)
    assert.ok(guidance, name)
    assert.deepEqual(Object.keys(guidance).sort(), ['order', 'retirement', 'section', 'text'])
    assert.equal(guidance.section, TOOL_GUIDANCE_SECTION_PREFIX + name)
    assert.equal(guidance.order, 'TOOL_SUBAGENT')
    assert.equal(typeof guidance.text, 'string')
    assert.ok(guidance.text.trim().length > 0, name)
    assert.ok(guidance.text.includes(name), 'the text must say which tool it governs')
    assert.equal(typeof guidance.retirement, 'string')
    assert.ok(guidance.retirement.trim().length > 0, name)
    assert.ok(guidance.retirement.includes(name), 'retirement must name the retired tool')
    assert.ok(!seen.has(guidance.section), 'each tool needs its own section')
    seen.add(guidance.section)
    assert.ok(Object.isFrozen(guidance))
    assert.strictEqual(toolGuidanceFor(name), guidance, 'static guidance keeps a cache-friendly identity')
  }
  assert.equal(seen.size, GUIDED_TOOLS.length)
})

test('liveToolGuidanceFor keeps one frozen identity with live text/retirement getters and static section/order', () => {
  let locale = 'zh'
  for (const name of GUIDED_TOOLS) {
    const live = liveToolGuidanceFor(name, () => locale)
    assert.ok(Object.isFrozen(live))
    assert.deepEqual(Object.keys(live).sort(), ['order', 'retirement', 'section', 'text'])
    assert.equal(live.section, TOOL_GUIDANCE_SECTION_PREFIX + name)
    assert.equal(live.order, 'TOOL_SUBAGENT')
    assert.equal(live.text, toolGuidanceFor(name, 'zh').text)
    assert.match(live.text, /[\u4e00-\u9fff]/)
    locale = 'en'
    assert.equal(live.text, toolGuidanceFor(name, 'en').text)
    assert.equal(live.retirement, toolGuidanceFor(name, 'en').retirement)
    assert.doesNotMatch(live.text, /[\u4e00-\u9fff]/)
    locale = 'zh'
    assert.equal(live.text, toolGuidanceFor(name, 'zh').text)
  }
  assert.equal(liveToolGuidanceFor('unknown', () => locale), undefined)
  assert.equal(liveToolGuidanceFor(null), undefined)
})

test('toolGuidanceFor is undefined for unknown and non-string names', () => {
  for (const name of ['subagent', 'compress', 'delegate_status_extra', 'worktree-manage', '', ' tool:delegate', 'tool:orchestrate', '__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.equal(toolGuidanceFor(name), undefined, name)
  }
  for (const name of [undefined, null, 0, 1, true, {}, [], ['delegate'], Symbol('delegate')]) {
    assert.equal(toolGuidanceFor(name), undefined)
  }
})

test('readSubagentCapacity returns null for missing or unusable services', () => {
  for (const service of [undefined, null, {}, { capacityOf: null }, { maxActiveSubagents: undefined }]) {
    assert.equal(readSubagentCapacity(service, 'caller'), null)
  }
  for (const bad of INVALID_INTEGERS) {
    assert.equal(readSubagentCapacity({ maxActiveSubagents: bad }, 'caller'), null, String(bad))
  }
  assert.equal(readSubagentCapacity({ maxActiveSubagents() { throw new Error('not ready') } }, 'caller'), null)
  assert.equal(readSubagentCapacity({ get maxActiveSubagents() { throw new Error('not ready') } }, 'caller'), null)
})

test('readSubagentCapacity accepts a numeric or functional maxActiveSubagents getter and reports running as unknown', () => {
  assert.deepEqual(readSubagentCapacity({ maxActiveSubagents: 4 }, 'caller'), { running: null, limit: 4, available: null })
  assert.deepEqual(readSubagentCapacity({ maxActiveSubagents: 0 }, 'caller'), { running: null, limit: 0, available: null })
  assert.deepEqual(readSubagentCapacity(Object.defineProperty({}, 'maxActiveSubagents', { get: () => 6 }), 'caller'), {
    running: null, limit: 6, available: null,
  })
  const service = {
    maxActiveSubagents() {
      assert.equal(this, service, 'a functional getter must be called on the service')
      return 7
    },
  }
  assert.deepEqual(readSubagentCapacity(service, 'caller'), { running: null, limit: 7, available: null })
  for (const bad of [null, '7', NaN, Infinity, -1, 1.5]) {
    assert.equal(readSubagentCapacity({ maxActiveSubagents: () => bad }, 'caller'), null, String(bad))
  }
})

test('readSubagentCapacity prefers capacityOf(caller) and normalizes the occupied and available slots', () => {
  let fallbackRead = false
  const caller = { id: 'main-agent' }
  const { service, calls } = observed({ running: 2, limit: 5 })
  service.maxActiveSubagents = 99
  Object.defineProperty(service, 'maxActiveSubagents', {
    get() { fallbackRead = true; return 99 },
  })
  assert.deepEqual(readSubagentCapacity(service, caller), { running: 2, limit: 5, available: 3 })
  assert.deepEqual(calls, [caller])
  assert.equal(fallbackRead, false, 'the live observation must not read the fallback getter')
})

test('readSubagentCapacity recomputes available and clamps it at zero when all slots are occupied or over budget', () => {
  assert.deepEqual(readSubagentCapacity(observed({ running: 5, limit: 5, available: 99 }).service), {
    running: 5, limit: 5, available: 0,
  })
  assert.deepEqual(readSubagentCapacity(observed({ running: 8, limit: 5, available: 2 }).service), {
    running: 8, limit: 5, available: 0,
  })
  assert.deepEqual(readSubagentCapacity(observed({ running: 0, limit: 5 }).service), {
    running: 0, limit: 5, available: 5,
  })
  assert.deepEqual(readSubagentCapacity(observed({ running: 1, limit: 0 }).service), {
    running: 1, limit: 0, available: 0,
  })
})

test('readSubagentCapacity accepts an unknown running count from capacityOf and rejects malformed readings', () => {
  for (const running of [undefined, null]) {
    assert.deepEqual(readSubagentCapacity(observed({ running, limit: 3, available: 3 }).service), {
      running: null, limit: 3, available: null,
    }, 'an unknown occupied count cannot produce a remaining-slot claim')
  }
  for (const reading of [null, undefined, 4, '4', true, [], () => {}, new Error('bad')]) {
    assert.equal(readSubagentCapacity(observed(reading).service), null)
  }
  for (const limit of INVALID_INTEGERS) {
    assert.equal(readSubagentCapacity(observed({ running: 0, limit }).service), null, 'limit=' + String(limit))
  }
  for (const running of INVALID_INTEGERS.filter((value) => value !== null && value !== undefined)) {
    assert.equal(readSubagentCapacity(observed({ running, limit: 4 }).service), null, 'running=' + String(running))
  }
  assert.equal(readSubagentCapacity(observed(new Error('service failed')).service), null)
  const throwingGetter = {
    get capacityOf() { throw new Error('getter failed') },
    maxActiveSubagents: 4,
  }
  assert.equal(readSubagentCapacity(throwingGetter), null, 'a broken preferred reader does not fall through to a different reading')
})

test('formatSubagentCapacityHint renders the full capacity sentence with a recomputed remaining count', () => {
  assert.equal(formatSubagentCapacityHint({ running: 2, limit: 5, available: 3 }), '当前子代理并发容量 2/5（剩余 3），勿超额派发。')
  assert.equal(formatSubagentCapacityHint({ running: 0, limit: 5, available: 5 }), '当前子代理并发容量 0/5（剩余 5），勿超额派发。')
  assert.equal(formatSubagentCapacityHint({ running: 5, limit: 5 }), '当前子代理并发容量 5/5（剩余 0），勿超额派发。')
  assert.equal(formatSubagentCapacityHint({ running: 2, limit: 5, available: 99 }), '当前子代理并发容量 2/5（剩余 3），勿超额派发。')
  assert.equal(formatSubagentCapacityHint({ running: 8, limit: 5, available: 0 }), '当前子代理并发容量 8/5（剩余 0），勿超额派发。')
  assert.equal(formatSubagentCapacityHint({ running: 2, limit: 5, available: undefined }), '当前子代理并发容量 2/5（剩余 3），勿超额派发。')
  assert.equal(formatSubagentCapacityHint({ running: 2, limit: 5, available: null }), '当前子代理并发容量 2/5（剩余 3），勿超额派发。')
})

test('formatSubagentCapacityHint renders only the upper bound when the occupied count is unknown', () => {
  for (const capacity of [{ limit: 4 }, { limit: 4, running: null }, { limit: 4, running: undefined, available: null }, { limit: 4, running: null, available: 2 }]) {
    assert.equal(formatSubagentCapacityHint(capacity), '当前子代理并发上限 4，勿超额派发。')
  }
  assert.equal(formatSubagentCapacityHint({ limit: 1, running: null }), '当前子代理并发上限 1，勿超额派发。')
})

test('formatSubagentCapacityHint returns an empty hint for missing, unusable or contradictory readings', () => {
  for (const capacity of [undefined, null, '', '3', 3, true, [], () => {}, new Error('bad')]) {
    assert.equal(formatSubagentCapacityHint(capacity), '')
  }
  for (const limit of [undefined, null, '', '4', true, {}, [], NaN, Infinity, -Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 0]) {
    assert.equal(formatSubagentCapacityHint({ running: 0, limit }), '', 'limit=' + String(limit))
  }
  for (const running of ['2', true, {}, [], NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(formatSubagentCapacityHint({ running, limit: 4 }), '', 'running=' + String(running))
  }
  for (const available of ['2', true, {}, [], NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(formatSubagentCapacityHint({ running: 1, limit: 4, available }), '', 'available=' + String(available))
    assert.equal(formatSubagentCapacityHint({ running: null, limit: 4, available }), '', 'available=' + String(available))
  }
  assert.equal(formatSubagentCapacityHint({ limit: 0, running: 0 }), '')
  assert.equal(formatSubagentCapacityHint({ limit: 0 }), '')
})

test('mainAgentRule renders the legacy text unchanged when capacity is absent or unusable', () => {
  const allowed = ['delegate', DELEGATE_STATUS_TOOL_NAME, 'worktree_manage']
  const legacy = mainAgentRule(allowed)
  assert.equal(typeof legacy, 'string')
  assert.ok(legacy.endsWith(' '), 'the legacy rule ends with one trailing space')
  assert.ok(legacy.includes('当前子代理并发') === false)
  assert.equal(mainAgentRule(allowed, {}), legacy)
  for (const capacity of [undefined, null, '', '3', 3, true, [], {}, { limit: 0 }, { limit: 4, running: '2' }, { limit: 4, available: 'x' }, { limit: '4', running: 1 }]) {
    assert.equal(mainAgentRule(allowed, { capacity }), legacy, JSON.stringify(capacity))
  }
})

test('mainAgentRule inserts one capacity hint immediately before the trailing space', () => {
  const allowed = ['delegate', DELEGATE_STATUS_TOOL_NAME, 'worktree_manage']
  const legacy = mainAgentRule(allowed)
  const full = mainAgentRule(allowed, { capacity: { running: 2, limit: 5, available: 3 } })
  const fullHint = '当前子代理并发容量 2/5（剩余 3），勿超额派发。'
  assert.equal(full, legacy.slice(0, -1) + fullHint + ' ')
  assert.ok(full.endsWith(fullHint + ' '))
  assert.equal(full.split(fullHint).length, 2, 'the hint appears exactly once')

  const bound = mainAgentRule(allowed, { capacity: { limit: 4 } })
  const boundHint = '当前子代理并发上限 4，勿超额派发。'
  assert.equal(bound, legacy.slice(0, -1) + boundHint + ' ')
})

test('mainAgentRule can append the normalized live reading returned by readSubagentCapacity', () => {
  const allowed = ['delegate', 'orchestrate']
  const legacy = mainAgentRule(allowed)
  const capacity = readSubagentCapacity(observed({ running: 1, limit: 4 }).service, 'main')
  assert.deepEqual(capacity, { running: 1, limit: 4, available: 3 })
  const hint = formatSubagentCapacityHint(capacity)
  const rendered = mainAgentRule(allowed, { capacity })
  assert.equal(hint, '当前子代理并发容量 1/4（剩余 3），勿超额派发。')
  assert.equal(rendered, legacy.slice(0, -1) + hint + ' ')

  const upper = readSubagentCapacity({ maxActiveSubagents: 3 }, 'main')
  const upperRendered = mainAgentRule(allowed, { capacity: upper })
  assert.equal(upperRendered, legacy.slice(0, -1) + '当前子代理并发上限 3，勿超额派发。 ')
})

test('mainAgentRule capacity support leaves every existing conditional clause and mode intact', () => {
  const allowed = [DELEGATE_TOOL, DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL]
  const capacity = { running: 0, limit: 2 }
  const hint = formatSubagentCapacityHint(capacity)
  assert.equal(hint, '当前子代理并发容量 0/2（剩余 2），勿超额派发。')

  const planning = mainAgentRule(allowed, { capacity })
  assert.ok(planning.startsWith('主代理仅规划，执行工作默认交给子代理。'))
  assert.ok(planning.includes('先用 delegate_status(edit) 更新'))
  assert.ok(planning.includes('须用 worktree_manage 评审后显式合回或丢弃。'))
  assert.match(planning, /只读任务须显式传 readOnly: true/)
  assert.match(planning, /不要用 shared 或空写域代替只读声明/)
  assert.ok(!planning.includes('isolation: "shared"'))
  assert.ok(planning.includes('复用时沿用当前写作用域和只读声明。') === false)

  const collaborative = mainAgentRule([DELEGATE_TOOL], {
    capacity, mainAgentCollaborationEnabled: true, childReusePolicy: 'independent',
  })
  assert.ok(collaborative.startsWith('主代理协同执行。'))
  assert.ok(collaborative.includes('独立模式下新建子代理，不用 send_message 唤醒已结算的子代理。'))
  assert.ok(!collaborative.includes('delegate_status(edit)'))
  assert.ok(!collaborative.includes('复用时沿用当前写作用域和只读声明。'))
  assert.ok(!collaborative.includes('隔离') && !collaborative.includes('isolation: "shared"'))
  assert.ok(collaborative.includes('须评审后显式合回或丢弃。'))
  assert.ok(collaborative.includes('须用 worktree_manage 评审后显式合回或丢弃。') === false)
  assert.ok(collaborative.endsWith(hint + ' '))

  const empty = mainAgentRule([], { capacity })
  assert.ok(empty.includes('当前主代理无可用工具（白名单为空）。'))
  assert.ok(empty.endsWith(hint + ' '))
  assert.equal(mainAgentRule(), mainAgentRule([], {}))
  assert.equal(mainAgentRule(), mainAgentRule(null, { capacity: null }))
  assert.equal(mainAgentRule(), mainAgentRule(undefined, { capacity: { limit: -1 } }))
  assert.ok(mainAgentRule().includes('当前主代理无可用工具（白名单为空）。'))
})

test('worktree_manage 指引说明迭代期默认保留原位对齐，最终交付收尾需显式清理 synced 工作树', () => {
  const { text } = toolGuidanceFor(WORKTREE_MANAGE_TOOL)
  assert.match(text, /迭代期合回默认保留并原位对齐工作树/)
  assert.match(text, /全部目标完成、做最终交付收尾时/)
  assert.match(text, /显式传 deleteAfterMerge: true 或调用 discard 清理剩余 synced 工作树/)
  assert.match(text, /保证工作区干净/)
  // Existing boundaries stay present verbatim.
  assert.match(text, /必须先评审再显式 merge 或 discard/)
  assert.doesNotMatch(text, /不要直接操作内部工作树绕过本工具/)
  const rule = mainAgentRule(['delegate', WORKTREE_MANAGE_TOOL])
  assert.ok(rule.includes('须用 worktree_manage 评审后显式合回或丢弃。'))
  assert.equal(rule.includes('deleteAfterMerge'), false, 'the root rule stays concise; the detail lives in tool guidance')
})

test('worktree_manage 指引说明只读评审边界、分页无损失与按路由表的只读分流', () => {
  const { text } = toolGuidanceFor(WORKTREE_MANAGE_TOOL)
  assert.match(text, /评审可只读进行/)
  assert.match(text, /inspect 的 paths 过滤目标路径/)
  assert.match(text, /offset 按 nextDiffOffset 分页无损续读差异/)
  assert.match(text, /statOnly 只取统计与文件清单（不含差异正文）/)
  assert.match(text, /或直接只读工作树文件；合回、丢弃与清理统一走本工具/)
  assert.match(text, /按情形路由表只读分流/)
  assert.match(text, /有匹配的审阅\/验收子代理时直接按表派发/)
  assert.match(text, /没有时先询问用户二选一：派发其他子代理只读审阅，或放行读取工具由主代理亲自审阅/)
  assert.doesNotMatch(text, /不要直接操作内部工作树绕过本工具/)
  const rule = mainAgentRule(['delegate', WORKTREE_MANAGE_TOOL])
  assert.equal(/statOnly|nextDiffOffset|审阅\/验收子代理/.test(rule), false, 'the root rule stays free of tool parameter detail')
})

test('static guidance identifies each dispatch tool once without a second parameter manual', () => {
  for (const name of [DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME]) {
    const { text, retirement } = toolGuidanceFor(name)
    assert.equal(text.split('。').length, 2)
    assert.doesNotMatch(text, /writeScope|readOnly|batchId|nextOffset|provider|model|action|结束本回合/)
    assert.match(retirement, /退役.*勿再调用/)
    assert.ok(retirement.length <= 35)
  }
})

test('dispatch guidance separates independent parallel delegate work from repetitive multi-stage pipelines', () => {
  const delegate = toolGuidanceFor(DELEGATE_TOOL)
  const orchestrate = toolGuidanceFor(ORCHESTRATE_TOOL)
  assert.equal(delegate.text, '独立任务用 delegate；异构任务可同轮多次调用，并行派发。')
  assert.equal(orchestrate.text, '大量重复性操作用 orchestrate 做多阶段流水线派发。')
  assert.match(delegate.text, /独立任务用 delegate/)
  assert.match(delegate.text, /异构任务可同轮多次调用，并行派发/)
  assert.match(orchestrate.text, /大量重复性操作.*多阶段流水线派发/)
  assert.doesNotMatch(delegate.text + orchestrate.text, /同构|单项任务|单个任务|禁止|不得/)
  assert.doesNotMatch(delegate.text, /多阶段流水线|大量重复性操作/)
  assert.doesNotMatch(orchestrate.text, /独立任务|异构任务|同轮多次|并行/)
})

test('live expansion, saved results and cancellation live with their action, not in shared policy', () => {
  const { description, parameters } = createDelegateStatusTool()
  assert.match(parameters.writeScope.description, /运行中仅可写子代理.*取并集不收窄.*冲突则拒绝.*send_message 补充/)
  assert.match(parameters.readOnly.description, /仅 edit 闲置时/)
  assert.match(description, /完成、部分成功或中断通知后先用 result.*勿重做.*缺失且符合门禁/)
  assert.match(parameters.batchId.description, /result\/cancel 必填/)
  assert.match(parameters.offset.description, /nextOffset 续读至 null/)
  assert.match(parameters.action.description, /cancel 停活动 Job，保留成果/)
  assert.match(parameters.limit.description, /仅 query\/summary/)
  const rule = mainAgentRule(['delegate', 'orchestrate', 'delegate_status'])
  assert.match(rule, /先用 delegate_status\(edit\) 更新/)
  assert.doesNotMatch(rule + dispatchRule(), /取并集|batchId|nextOffset/)
  const batchOnly = mainAgentRule(['orchestrate'])
  assert.doesNotMatch(batchOnly, /delegate_status/)
  assert.match(batchOnly, /通知后先核对已存成果.*勿重做.*前台/)
})

test('root rule separates lease coordination from host permissions', () => {
  const cases = [
    ['default', mainAgentRule(['delegate', 'orchestrate', DELEGATE_STATUS_TOOL_NAME, 'worktree_manage'])],
    ['legacy-option-ignored', mainAgentRule(['delegate', 'orchestrate'], { readOnlyEnabled: false })],
    ['collaborative-independent', mainAgentRule(['delegate'], { mainAgentCollaborationEnabled: true, childReusePolicy: 'independent' })],
  ]
  for (const [label, rule] of cases) {
    assert.match(rule, /writeScope 协调租约，非 OS ACL/, label)
    assert.match(rule, /DSH 管理权限与审批/, label)
    assert.match(rule, /情形路由表.*各 stage 选模/, label)
    assert.doesNotMatch(rule, /最近 16|30 分钟|仅限点名文件/, label)
  }
})
