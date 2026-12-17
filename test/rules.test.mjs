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
  mainAgentRule,
  toolGuidanceFor,
} from '../lib/rules.js'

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

test('toolGuidanceFor is undefined for unknown and non-string names', () => {
  for (const name of ['subagent', 'workflow', 'delegate_status_extra', 'worktree-manage', '', ' tool:delegate', 'tool:orchestrate', '__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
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
  assert.ok(planning.includes('显式传 isolation: "shared"'))
  assert.ok(planning.includes('复用时沿用当前写作用域和只读声明。') === false)

  const collaborative = mainAgentRule([DELEGATE_TOOL], {
    capacity, mainAgentCollaborationEnabled: true, readOnlyEnabled: true, childReusePolicy: 'independent',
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
  assert.match(text, /不要直接操作内部工作树绕过本工具/)
  const rule = mainAgentRule(['delegate', WORKTREE_MANAGE_TOOL])
  assert.ok(rule.includes('须用 worktree_manage 评审后显式合回或丢弃。'))
  assert.equal(rule.includes('deleteAfterMerge'), false, 'the root rule stays concise; the detail lives in tool guidance')
})

test('delegate_status 指引与派发规则说明运行中可写子代理实时增量扩写域并用 send_message 补充要求', () => {
  const { text } = toolGuidanceFor(DELEGATE_STATUS_TOOL_NAME)
  assert.match(text, /保存闲置子代理下一轮的写作用域与只读配置/)
  assert.match(text, /运行中可写子代理.*实时增量扩展.*writeScope/)
  assert.match(text, /合并取并集.*不收窄.*租约冲突时拒绝/)
  assert.match(text, /随后用 send_message 补充新任务要求/)
  assert.match(text, /运行中不支持切 readOnly/)
  for (const childReusePolicy of ['adaptive', 'strict', 'independent']) {
    const rule = dispatchRule({ childReusePolicy })
    assert.match(rule, /运行中可写子代理可直接用 delegate_status\(action: "edit", childId, writeScope\) 实时增量扩展写作用域/)
    assert.match(rule, /与原范围合并取并集、不收窄，租约冲突时拒绝/)
    assert.match(rule, /再用 send_message 补充要求/)
    assert.doesNotMatch(rule, /delegate_status\(edit\)/, 'existing mainAgentRule conditional regex stays untouched')
  }
  assert.doesNotMatch(dispatchRule({ delegateStatusAvailable: false }), /delegate_status/)
  const allowed = ['delegate', DELEGATE_STATUS_TOOL_NAME]
  const rule = mainAgentRule(allowed)
  assert.ok(rule.includes('先用 delegate_status(edit) 更新，再用 send_message 唤醒。'))
  assert.match(rule, /运行中可写子代理可直接用 delegate_status\(action: "edit", childId, writeScope\)/)
  assert.doesNotMatch(mainAgentRule(['delegate']), /delegate_status/, 'no recommendation when the status tool is not on the live whitelist')
})
