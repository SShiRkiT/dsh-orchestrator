import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import {
  NATIVE_TEAM_TOOLS,
  installGate,
  resolveEffectiveAllowedTools,
} from '../lib/gate.js'
import { mainAgentRule } from '../lib/rules.js'
import { disabledToolMessage } from '../lib/api.js'
import { runCodeRefusal } from '../lib/run-code-guard.js'
import * as surface from '../lib/tool-surface.js'

const TEAM = ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']
const BASE = ['delegate', 'orchestrate']
const HOST = [...BASE, ...TEAM, 'subagent', 'run_code']

function setup(options = {}, names = HOST) {
  let guard
  const entries = names.map((name) => ({ name }))
  const byName = (name) => entries.find((entry) => entry.name === name)
  const tools = {
    registered: (name) => byName(name),
    registrations: {
      getAll: (_scope) => entries,
      get: (name, _scope) => byName(name),
    },
    getAll: (scope) => tools.registrations.getAll(scope),
    get: (name, scope) => tools.registrations.get(name, scope),
    guard(callback) {
      guard = callback
    },
  }
  const root = { ctx: { tools } }
  const child = { options: { subagentDepth: 1 } }
  const gate = installGate({ agent: root, ...options })
  assert.equal(gate.guardError, undefined)
  surface.installToolSurface({ tools, ...options })
  return {
    tools,
    root,
    child,
    guard,
    namesOf: (scope) => tools.registrations.getAll(scope).map(({ name }) => name),
  }
}

function assertWhitelistDenial(name, reason) {
  assert.ok(reason.includes(`“${name}”`), reason)
  assert.match(reason, /不在当前 allowedTools 白名单中/)
  assert.doesNotMatch(reason, /ADR-0004|默认禁用/)
}

test('原生兼容精确匹配宿主注册名，并由工具面重新导出共享定义', () => {
  assert.deepEqual(NATIVE_TEAM_TOOLS, TEAM)
  assert.equal(surface.NATIVE_TEAM_TOOLS, NATIVE_TEAM_TOOLS)
  assert.equal(surface.DEFAULT_BLOCKED_NATIVE_TOOLS, undefined)
  assert.equal(surface.resolveEffectiveAllowedTools, resolveEffectiveAllowedTools)
})

test('未传基础白名单时，独立工具面与守卫都只放行 Team 及 PTC 传输', () => {
  const { root, child, guard, namesOf } = setup()
  assert.deepEqual(namesOf(root), [...TEAM, 'run_code'])
  assert.deepEqual(namesOf(), HOST, '全局目录不受主代理限制')
  for (const name of BASE) assert.match(guard({ name }), /主代理当前不可调用/, name)
  for (const name of TEAM) {
    assert.equal(guard({ name }), undefined, name)
    assert.ok(namesOf(child).includes(name), name)
  }
  const older = setup({}, ['delegate', 'run_code'])
  assert.deepEqual(older.namesOf(older.root), ['run_code'])
  assert.deepEqual(resolveEffectiveAllowedTools(undefined, { defaults: BASE, availableTools: [] }), BASE)
  assert.deepEqual(resolveEffectiveAllowedTools(undefined, { defaults: BASE }), [...BASE, ...TEAM])
})

test('入口提供基础白名单时，工具面与守卫放行基础工具及宿主已注册的 Team 工具', () => {
  const defaults = surface.DEFAULT_ALLOWED_TOOLS
  assert.equal(defaults.length, 10)
  assert.ok(!defaults.includes('compress'))
  assert.ok(!defaults.includes('subagent'))
  const worktreeManageIndex = defaults.indexOf('delegate_status') + 1
  assert.equal(defaults[worktreeManageIndex], 'worktree_manage')
  assert.ok(worktreeManageIndex > defaults.indexOf('delegate_status'), 'worktree_manage stays after delegate_status')
  const enterIndex = defaults.indexOf('enter_worktree')
  const exitIndex = defaults.indexOf('exit_worktree')
  assert.ok(enterIndex > worktreeManageIndex, 'enter_worktree stays after worktree_manage')
  assert.equal(exitIndex, enterIndex + 1, 'enter_worktree and exit_worktree ship as an adjacent pair')
  const availableTools = [...defaults, TEAM[0], 'subagent', 'compress', 'run_code']
  const allowed = () => resolveEffectiveAllowedTools(undefined, { defaults, availableTools })
  const { root, guard, namesOf } = setup({ allowed }, availableTools)

  const expected = [...defaults, TEAM[0]]
  assert.deepEqual(allowed(), expected)
  assert.deepEqual(namesOf(root), [...expected, 'run_code'])
  assert.match(guard({ name: 'compress' }), /主代理当前不可调用/)
  assertWhitelistDenial('subagent', guard({ name: 'subagent' }))
  for (const name of expected) assert.equal(guard({ name }), undefined, name)
  for (const name of TEAM.slice(1)) assert.match(guard({ name }), /主代理当前不可调用/, name)
})

test('关闭调度后，根代理禁用四个调度与治理工具，子代理也不声明', () => {
  const { root, child, guard, namesOf } = setup(
    { allowed: [], enabled: () => false },
    [...new Set([...HOST, 'delegate', 'orchestrate', 'delegate_status', 'worktree_manage'])],
  )
  for (const name of ['delegate', 'orchestrate', 'delegate_status', 'worktree_manage']) {
    assert.ok(!namesOf(root).includes(name), name)
    assert.equal(guard({ name, agent: root }), disabledToolMessage(name), name)
    assert.ok(!namesOf(child).includes(name), name)
  }
})

test('调度规则说明写租约、默认独立树和显式评审，并按白名单提示管理工具', () => {
  const rule = mainAgentRule(surface.DEFAULT_ALLOWED_TOOLS)
  assert.match(rule, /Git 写任务默认独立 Worktree.*不自动合回/)
  assert.match(rule, /须用 worktree_manage 评审后显式合回或丢弃/)
  assert.match(rule, /无关任务直接新建/)
  assert.doesNotMatch(rule, /allowNewReason/)
  const strict = mainAgentRule(surface.DEFAULT_ALLOWED_TOOLS, { childReusePolicy: 'strict' })
  assert.match(strict, /优先 send_message 复用闲置子代理.*例外新建须填 allowNewReason/)
  assert.match(rule, /写任务每轮重取租约，冲突或锁树时停止，结束后释放租约/)
  assert.match(mainAgentRule([]), /须评审后显式合回或丢弃/)
  assert.doesNotMatch(mainAgentRule([]), /worktree_manage/, '不要求调用白名单之外的工具')
})

test('原生 Team 工具仅受 allowedTools 白名单控制，移出后走普通白名单拒绝且不限制子代理', () => {
  let allowed = [...BASE, ...TEAM]
  const { root, child, guard, namesOf } = setup({ allowed: () => allowed })
  assert.deepEqual(namesOf(root), [...BASE, ...TEAM, 'run_code'])
  allowed = [...BASE]
  assert.deepEqual(namesOf(root), [...BASE, 'run_code'])
  for (const name of TEAM) {
    assertWhitelistDenial(name, guard({ name }))
    assert.equal(guard({ name, agent: child }), undefined, name)
    assert.ok(namesOf(child).includes(name), name)
  }
  allowed = [...BASE, ...TEAM]
  assert.deepEqual(namesOf(root), [...BASE, ...TEAM, 'run_code'])
  assert.equal(guard({ name: TEAM[0] }), undefined)
})

test('subagent 不在默认白名单且走普通白名单拒绝；显式白名单和关闭调度仍可共存', () => {
  assert.deepEqual(
    resolveEffectiveAllowedTools(undefined, { defaults: surface.DEFAULT_ALLOWED_TOOLS, availableTools: HOST }),
    [...surface.DEFAULT_ALLOWED_TOOLS, ...TEAM],
  )
  assert.deepEqual(
    resolveEffectiveAllowedTools(undefined, { defaults: [...BASE, 'subagent'] }),
    [...BASE, 'subagent', ...TEAM],
  )
  let allowed
  let enabled = true
  const { root, child, guard, namesOf } = setup({ allowed: () => allowed, enabled: () => enabled })
  assert.ok(!namesOf(root).includes('subagent'))
  assertWhitelistDenial('subagent', guard({ name: 'subagent' }))
  assert.ok(namesOf(child).includes('subagent'))
  assert.equal(guard({ name: 'subagent', agent: child }), undefined, 'child guard stays unrestricted')
  allowed = [...BASE, 'subagent']
  assert.deepEqual(namesOf(root), [...BASE, 'subagent', 'run_code'])
  assert.equal(guard({ name: 'subagent' }), undefined)
  allowed = BASE
  enabled = false
  assert.ok(namesOf(root).includes('subagent'))
  assert.equal(guard({ name: 'subagent' }), undefined)
})

test('run_code 保留词法防护，嵌套执行仍以同一白名单守卫拦截', async () => {
  let allowed = resolveEffectiveAllowedTools(undefined, { defaults: BASE })
  const { root, guard } = setup({ allowed: () => allowed })
  const ran = []
  const parent = Symbol('模拟宿主 PTC 父调用')
  const tools = Object.fromEntries(HOST.map((name) => [name, (args) => {
    const denied = guard({ name, agent: root, parent, arguments: args })
    if (denied !== undefined) return { denied }
    ran.push(name)
    return { ok: true }
  }]))
  const execute = async (code, name) => {
    const denied = guard({ name: 'run_code', agent: root, arguments: { code } })
    if (denied !== undefined) return { denied }
    return runInNewContext(`(async () => { ${code} })()`, { tools, name })
  }
  assert.equal((await execute('return await tools.delegate({})')).ok, true)
  assert.equal((await execute('return await tools.team_task_list({})')).ok, true)
  assertWhitelistDenial('subagent', (await execute('return await tools.subagent({})')).denied)
  assertWhitelistDenial('subagent', (await execute('return await tools[name]({})', 'subagent')).denied)
  assert.equal((await execute('return process.pid')).denied, runCodeRefusal({ code: 'return process.pid' }, true))
  assert.deepEqual(ran, ['delegate', 'team_task_list'])

  allowed = [...allowed, 'run_code']
  assertWhitelistDenial('subagent', (await execute('return await tools[name]({})', 'subagent')).denied)
  allowed = [...allowed, 'subagent']
  assert.equal((await execute('return await tools[name]({})', 'subagent')).ok, true)
})

test('显式空白名单保留拒绝语义，以及 run_code 传输例外', () => {
  const allowed = resolveEffectiveAllowedTools([], { defaults: BASE })
  const { root, guard, namesOf } = setup({ allowed })
  assert.deepEqual(allowed, [])
  assert.deepEqual(namesOf(root), ['run_code'])
  for (const name of [...BASE, ...TEAM]) assert.match(guard({ name }), /主代理当前不可调用/, name)
  assert.equal(guard({ name: 'run_code', arguments: { code: 'return 1' } }), undefined)
})

function clientHelpers() {
  let exported
  const React = { createElement: () => {} }
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  runInNewContext(source, {
    window: {
      __ModuleLoader__: {
        load: ({ factory }) => {
          exported = factory((name) => {
            if (name === 'react') return React
            if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return { MarkdownDelegateProvider: ({ children }) => children, MarkdownText: () => null }
            throw new Error(`Unexpected client dependency: ${name}`)
          })
        },
      },
    },
  })
  return exported.__test
}

test('Web 客户端的工具副本与后端一致，已注册工具仅缺省启用 Team', () => {
  const client = clientHelpers()
  assert.deepEqual([...client.NATIVE_TEAM_TOOLS], NATIVE_TEAM_TOOLS)
  assert.equal(client.DEFAULT_BLOCKED_NATIVE_TOOLS, undefined)
  assert.equal(client.ALLOW_AGENT_TEAM_KEY, undefined)
  const toolCatalog = [...TEAM.slice(0, 2), 'subagent']
  const defaults = surface.DEFAULT_ALLOWED_TOOLS
  assert.deepEqual([...client.DEFAULT_ALLOWED_TOOLS], defaults)
  assert.equal(client.allowedSetOf({ toolCatalog }).has('subagent'), false)
  assert.equal(client.allowedSetOf({ allowedTools: [...defaults, 'subagent'] }).has('subagent'), true)
  assert.ok(TEAM.every((name) => !client.toolListOf({}).includes(name)))
  assert.ok(toolCatalog.every((name) => client.toolListOf({ toolCatalog }).includes(name)))
  for (const value of [
    {},
    { allowAgentTeam: false },
    { allowedTools: [] },
    { allowedTools: [...TEAM, 'subagent'] },
    { allowedTools: [...TEAM, 'subagent'], allowAgentTeam: false },
  ]) {
    const expected = resolveEffectiveAllowedTools(value.allowedTools, {
      defaults,
      availableTools: toolCatalog,
    })
    assert.deepEqual([...client.allowedSetOf({ ...value, toolCatalog })], expected)
  }
})

test('Web 复选框回到动态默认时不固定名单；可直接取消勾选 Team 工具', () => {
  const client = clientHelpers()
  const defaults = [...client.DEFAULT_ALLOWED_TOOLS]
  const toolCatalog = [...TEAM, 'subagent']
  const plain = (value) => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(client.allowOps([...defaults, ...TEAM], { toolCatalog })), [
    { op: 'unset', path: ['allowedTools'] },
  ])
  assert.deepEqual(plain(client.allowOps([...defaults, ...TEAM, 'subagent'], { toolCatalog })), [
    { op: 'set', path: ['allowedTools'], value: [...defaults, ...TEAM, 'subagent'] },
  ])
  assert.deepEqual(plain(client.allowOps(defaults, { allowAgentTeam: false, allowedTools: [...defaults, TEAM[0]], toolCatalog })), [
    { op: 'set', path: ['allowedTools'], value: defaults },
  ])
})
