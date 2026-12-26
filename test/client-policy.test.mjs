import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const react = {
  createElement: (tag, props, ...children) => ({ tag, props, children: children.flat() }),
  useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
  useReducer: () => [0, () => {}],
  useEffect() {},
}
let client
const runtime = vm.createContext({ window: { __ModuleLoader__: {
  load(definition) { client = definition.factory(() => react).__test },
} } })
vm.runInContext(fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), runtime)
const wire = (value) => vm.runInContext(`(${JSON.stringify(value)})`, runtime)
const t = (key) => client.zh[key]

test('default collaboration never broadens an explicit list or grants arbitrary tools', () => {
  const config = { mainAgentCollaborationEnabled: true, toolCatalog: ['ops_grep', 'mcp__extra'] }
  const allowed = client.allowedSetOf(config)
  for (const tool of ['ops_grep', 'edit', 'pwsh', 'read']) assert.ok(allowed.has(tool))
  for (const tool of ['compress', 'mcp__extra', 'ops_edit_file']) assert.ok(!allowed.has(tool))
  for (const allowedTools of [[], ['compress'], [...client.DEFAULT_ALLOWED_TOOLS]]) {
    assert.deepEqual([...client.allowedSetOf({ ...config, allowedTools })], allowedTools)
  }
})

test('the bundled default policy grants worktree entry and exit as a pair beside management', () => {
  const expected = [
    'delegate', 'orchestrate', 'delegate_status', 'worktree_manage',
    'enter_worktree', 'exit_worktree', 'send_message', 'interrupt_agent',
    'todo_write', 'ask_user_question',
  ]
  assert.deepEqual([...client.DEFAULT_ALLOWED_TOOLS], expected)
  assert.deepEqual([...client.DEFAULT_ALLOWED_TOOLS].slice(3, 6), ['worktree_manage', 'enter_worktree', 'exit_worktree'])
  // The effective default used by the settings panel contains both tools, not just the raw constant.
  for (const value of [{}, { mainAgentCollaborationEnabled: false }]) {
    const allowed = client.allowedSetOf(value)
    assert.deepEqual([...allowed], expected)
    assert.equal(allowed.has('enter_worktree'), true)
    assert.equal(allowed.has('exit_worktree'), true)
  }
  // Retired allowAgentTeam: false in stored settings is ignored; registered Team tools stay in the default set.
  assert.deepEqual(
    [...client.allowedSetOf({ allowAgentTeam: false, toolCatalog: ['team_task_create'] })],
    [...expected, 'team_task_create'],
  )
})

test('old full session snapshot gains typed policy defaults, patches stay strict', () => {
  const methods = client.createSessionToolsDescriptors()
  const parse = methods.find(({ method }) => method === 'setConfig').parameters[1].codec.create().parse
  const result = methods.find(({ method }) => method === 'get').result.create().parse
  const config = client.createGlobalSnapshot({ allowedTools: [] })
  const defaults = { mainAgentCollaborationEnabled: false, childReusePolicy: 'adaptive', childIdleTimeoutMinutes: 5 }
  for (const [key, value] of Object.entries(defaults)) assert.equal(config[key], value)
  assert.equal(client.createGlobalSnapshot({ childIdleTimeoutMinutes: 0 }).childIdleTimeoutMinutes, 0)
  for (const key of Object.keys(defaults)) delete config[key]
  const restored = result(wire({ config, sessionId: 'a', enabled: true, revision: 0, storageReady: true, allowedTools: [] }))
  assert.equal(parse(wire({ allowedTools: null })).allowedTools, null)
  assert.equal(parse(wire({ allowedTools: [] })).allowedTools.length, 0)
  const names = methods.find(({ method }) => method === 'set').parameters[1].codec.create().parse
  assert.throws(() => names(null), { name: 'TypeError' })
  assert.throws(() => result(wire({ ...restored, config: { ...restored.config, allowedTools: null } })), { name: 'TypeError' })
  for (const [key, value] of Object.entries(defaults)) assert.equal(restored.config[key], value)
  for (const value of [-1, 0.5, 525601, '1']) {
    assert.throws(() => parse(wire({ childIdleTimeoutMinutes: value })), { name: 'TypeError' })
  }
  assert.equal(parse(wire({ childIdleTimeoutMinutes: 525600 })).childIdleTimeoutMinutes, 525600)
  assert.throws(() => parse(wire({ childReusePolicy: 'off' })), { name: 'TypeError' })
  assert.throws(() => parse(wire({ toolOrigins: [] })), { name: 'TypeError' })
})

function elements(node) {
  if (!node?.tag) return []
  return [node, ...node.children.flatMap(elements)]
}

test('independent disables timeout without deleting it, other modes commit valid minutes', () => {
  const changes = []
  for (const policy of ['strict', 'adaptive', 'independent']) {
    const config = { childReusePolicy: policy, childIdleTimeoutMinutes: 15 }
    const view = client.ReuseSettings({ t, config, editable: true, saveField: (...args) => changes.push(args) })
    const inputs = elements(view).filter(node => node.tag === 'input')
    const radios = inputs.filter(node => node.props.type === 'radio')
    const input = inputs.find(node => node.props.type === 'number')
    assert.equal(radios.length, 3)
    assert.equal(radios.find(node => node.props.checked).props.value, policy)
    assert.equal(input.props.disabled, policy === 'independent')
    assert.equal(input.props.style.borderRadius, '8px')
    if (policy === 'independent') assert.equal(input.props.style.cursor, 'not-allowed')
    assert.equal(input.props.value, 15)
    input.props.onBlur({ currentTarget: { valueAsNumber: 31 } })
  }
  assert.deepEqual(changes, [['childIdleTimeoutMinutes', 31], ['childIdleTimeoutMinutes', 31]])
})

test('reuse and idle archive descriptions follow the shared display mode', (ctx) => {
  ctx.after(() => client.resetDetailModeForTest())
  assert.equal(t('detail.label'), '详细说明展示')
  assert.equal(t('reuse.timeout'), '子代理归档时限 (分)')
  assert.match(t('reuse.ttl'), /0 表示关闭/)
  for (const language of ['zh', 'en']) {
    const translate = (key) => client[language][key]
    const labels = ['adaptive', 'strict', 'independent', 'timeout'].map(key => translate(`reuse.${key}`))
    const notes = ['adaptive', 'strict', 'independent'].map(key => translate(`reuse.${key}.note`))
    const descriptions = [...notes, `${translate('reuse.ttl')} ${translate('reuse.hint')}`]
    for (const mode of ['minimal', 'tooltip', 'expanded']) {
      client.resetDetailModeForTest(mode)
      for (const configScope of ['dialog', 'page']) {
        const view = client.ReuseSettings({ config: {}, editable: true, t: translate, configScope })
        const nodes = elements(view)
        const visible = nodes.flatMap(node => node.children.filter(child => typeof child === 'string'))
        const collapsed = configScope === 'dialog'
        const shownLabels = [translate('reuse.label'), ...(collapsed ? labels.slice(-1) : labels)]
        const shownHints = [translate('reuse.guide'), ...(collapsed ? descriptions.slice(-1) : descriptions)]
        assert.equal(nodes.find(node => node.props?.type === 'number').props.value, 5)
        for (const label of shownLabels) assert.ok(visible.includes(label))
        if (collapsed) assert.ok(visible.includes(translate('reuse.short')))
        if (collapsed && mode === 'tooltip') {
          const [title, toggle] = view.children[0].children
          assert.equal(title.children[0].children[0], translate('reuse.label'))
          assert.equal(title.props.style.gap, '6px')
          assert.equal(elements(title.children[1]).find(node => node.tag === client.HintTooltip).props.text,
            translate('reuse.guide'))
          assert.equal(toggle.props['data-action'], 'toggle-reuse-policy')
          assert.ok(toggle.props['aria-label'].includes(translate('reuse.label')))
        }
        assert.equal(nodes.filter(node => node.props?.type === 'radio').length, collapsed ? 0 : 3)
        for (const note of [...notes, translate('reuse.ttl'), translate('reuse.hint')]) {
          assert.ok(!visible.join(' ').includes(note), 'descriptions must use the shared hint components')
        }
        const bubbles = nodes.filter(node => node.tag === client.HintTooltip)
        const inline = nodes.filter(node => node.tag === client.FormattedHint)
        assert.deepEqual(bubbles.map(node => node.props.label), mode === 'tooltip' ? shownLabels : [])
        assert.deepEqual(bubbles.map(node => node.props.text), mode === 'tooltip' ? shownHints : [])
        assert.deepEqual(inline.map(node => node.props.text), mode === 'expanded' ? shownHints : [])
        for (const label of nodes.filter(node => node.tag === 'label' || node.tag === 'button')) {
          assert.ok(!elements(label).some(node => node.tag === client.HintTooltip))
        }
      }
    }
  }
  assert.match(t('reuse.ttl'), /上次任务结束.*自动归档，不再复用/)
  assert.match(t('reuse.hint'), /30 分钟.*不会重新启用/)
  assert.doesNotMatch(t('reuse.hint'), /不探测/)
})

test('behavior summary reflects interval, unlimited checks, and disabled patrols', () => {
  const config = { superviseIntervalSeconds: 300, superviseUnlimited: true }
  assert.equal(client.behaviorSummary(config, t), '按需复用 · 每 300 秒巡检 · 不限次数')
  assert.equal(client.behaviorSummary({ childReusePolicy: 'strict', superviseMaxNoticesPerChild: 0 }, t), '优先复用 · 巡检已关闭')
})

test('testing badge stays visible in all three detail modes', () => {
  for (const mode of ['minimal', 'tooltip', 'expanded']) {
    client.resetDetailModeForTest(mode)
    const view = client.SettingSwitch({ field: 'mainAgentCollaborationEnabled', label: t('collaboration.label'),
      badge: t('collaboration.badge'), hint: t('collaboration.hint') })
    assert.equal(view.children[0].children[0].children[1].children[0], '测试中')
  }
  assert.match(t('collaboration.hint'), /默认关闭时仅通过「纯工具回执近因提醒」在工具返回结果末尾顺带提醒一句主代理交接后静默等待，没有其他额外拦截机制，不保证完全拦截主代理发散行为/)
  assert.match(t('collaboration.hint'), /不保证/)
  assert.match(t('collaboration.hint'), /不保证完全拦截主代理发散行为/)
  assert.match(t('collaboration.hint'), /开启后仍优先派发子代理，主代理也可按权限读写文件、执行命令/)
  assert.match(client.en['collaboration.hint'], /recency reminder/)
  assert.match(client.en['collaboration.hint'], /no guarantee/)
  assert.match(client.en['collaboration.hint'], /implemented purely via a recency reminder appended to the tool receipt/)
  assert.match(client.en['collaboration.hint'], /no other interception mechanism and no guarantee of completely blocking main-agent drift/)
  assert.equal(client.en['collaboration.hint'], 'When off (default), post-dispatch waiting is implemented purely via a recency reminder appended to the tool receipt, with no other interception mechanism and no guarantee of completely blocking main-agent drift. When enabled, delegation is still prioritized while the main agent may read, write, and run commands as permitted; collaboration may increase model costs and write conflicts without guaranteeing higher efficiency.')
  assert.match(t('peerReadOnlyConsult.hint'), /Token.*不保证/)
})

test('DOM-free script and motion stylesheet use optional host globals and GPU-safe properties', () => {
  assert.equal(client.docOf(null), undefined)
  const ownerDocument = { defaultView: {} }
  assert.equal(client.docOf({ ownerDocument }), ownerDocument)
  assert.equal(client.winOf({ ownerDocument }), ownerDocument.defaultView)
  assert.doesNotThrow(() => client.ensurePluginPageStyles())
  const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.doesNotThrow(() => vm.runInNewContext(source, {}))
  assert.match(client.MOTION_CSS, /prefers-reduced-motion: reduce/)
  assert.doesNotMatch(source, /#[0-9a-f]{6}\b|rgba?\(/i)
  for (const [, value] of source.matchAll(/transition: '?([^';}]+)/g)) {
    for (const property of value.split(/,\s+(?=[a-z])/)) assert.match(property, /^(?:opacity|transform|none)\b/)
  }
})
