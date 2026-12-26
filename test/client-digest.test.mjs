import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function loadClient(hooks = {}) {
  let mod
  const intervals = []
  const modules = {
    '@deepseek-ai/dsh-client-ui-primitives/client': {
      MarkdownDelegateProvider: ({ children, ...props }) => ({ type: 'dsh-markdown-delegate', props, children }),
      MarkdownText: props => ({ type: 'dsh-markdown-text', props, children: [] }),
    },
    ...(hooks.modules ?? {}),
  }
  const React = { ...hooks, createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) }
  const window = { __ModuleLoader__: { load(def) {
    mod = def.factory((id) => {
      if (id === 'react') return React
      if (id === 'react-dom') return { createPortal: (node) => node }
      if (Object.hasOwn(modules, id)) return modules[id]
      throw new Error(`unexpected module ${id}`)
    })
  } } }
  const runtime = vm.createContext({ window, setTimeout, clearTimeout,
    setInterval(fn, ms) { const timer = { fn, ms, cancelled: false }; intervals.push(timer); return timer },
    clearInterval(timer) { timer.cancelled = true },
  })
  vm.runInContext(source, runtime)
  return { api: mod.__test, intervals }
}
const { api, intervals } = loadClient()

function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return undefined
  if (Array.isArray(node)) return node.map(child => findNode(child, predicate)).find(Boolean)
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const match = findNode(child, predicate)
    if (match) return match
  }
  return undefined
}
function materializeComponents(node) {
  if (Array.isArray(node)) return node.map(materializeComponents)
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    return materializeComponents(node.type({ ...node.props, children: node.children }))
  }
  return { ...node, children: (node.children ?? []).map(materializeComponents) }
}
function hasNestedButton(node, insideButton = false) {
  if (Array.isArray(node)) return node.some(child => hasNestedButton(child, insideButton))
  if (!node || typeof node !== 'object') return false
  const isButton = node.type === 'button'
  if (insideButton && isButton) return true
  return (node.children ?? []).some(child => hasNestedButton(child, insideButton || isButton))
}
function item(id, seq, kind, title) {
  return { id, seq, kind, title, subtitle: title, preview: title, replyPreview: title }
}

test('digest descriptors validate one JSON input object and typed results', () => {
  const [list, detail] = api.DIGEST_REMOTE_DESCRIPTORS
  assert.deepEqual([list.method, detail.method], ['listDigest', 'getDigestDetail'])
  assert.equal(list.service, 'orchestratorDigest')
  assert.equal(list.invocation.kind, 'direct')
  assert.deepEqual([list.parameters.length, list.parameters[0].name, list.parameters[0].wire, list.parameters[0].source], [1, 'input', 'input', 'json'])
  assert.deepEqual([list.parameters[0].codec.typeSymbol, list.result.typeSymbol, detail.parameters[0].codec.typeSymbol, detail.result.typeSymbol], [
    'OrchestratorDigestListInput', 'OrchestratorDigestListResult', 'OrchestratorDigestDetailInput', 'OrchestratorDigestDetailResult',
  ])
  assert.deepEqual(list.parameters[0].codec.create().parse({ sessionId: 's1', afterSeq: 3 }), { sessionId: 's1', afterSeq: 3 })
  assert.throws(() => list.parameters[0].codec.create().parse({ sessionId: 's1', extra: true }), /expected record/)
  assert.throws(() => detail.parameters[0].codec.create().parse({ sessionId: 's1' }), /expected record/)
  assert.throws(() => list.parameters[0].codec.create().parse({ sessionId: 's1', afterSeq: -1 }), /non-negative integer/)
  const row = item('u1', 2, 'user', 'Prompt')
  const listed = { ok: true, sessionId: 's1', headSeq: 2, hasOrchestrateSource: false, items: [row] }
  assert.equal(list.result.create().parse(listed), listed)
  const detailedItem = { ...row, sourceText: 'Prompt body', replyText: 'Reply body' }
  assert.equal(detail.result.create().parse({ ok: true, item: detailedItem }).item, detailedItem)
  assert.throws(() => list.result.create().parse({ ok: true, sessionId: 's1', headSeq: 2, hasOrchestrateSource: false, items: [{}] }), /id must be a non-empty string/)
})

test('digest merge, search, counts and order stay stable', () => {
  const first = [item('a', 1, 'user', 'Alpha prompt'), item('b', 2, 'delegate', 'Beta work')]
  const merged = api.mergeDigestItems(first, [item('a', 3, 'user', 'Revised alpha'), item('c', 4, 'orchestrate', 'Gamma batch')])
  assert.deepEqual(Array.from(merged, ({ id, seq }) => [id, seq]), [['a', 3], ['b', 2], ['c', 4]])
  assert.equal(api.mergeDigestItems(merged, []), merged)
  const filtered = api.filterDigestItems(merged, 'ALPHA', 'all', false)
  assert.deepEqual(Array.from(filtered.visible, ({ id }) => id), ['a'])
  assert.deepEqual(JSON.parse(JSON.stringify(filtered.counts)), { all: 1, user: 1, delegate: 0, orchestrate: 0 })
  assert.deepEqual(Array.from(api.filterDigestItems(merged, '', 'all', true).visible, ({ seq }) => seq), [4, 3, 2])
})

test('digest groups user prompts and subagent deliveries by turn', () => {
  const entries = [
    { ...item('d1', 4, 'delegate', 'Worker A'), turn: 12, replyPreview: 'Shared reply' },
    { ...item('u1', 3, 'user', 'Prompt'), turn: 12, replyPreview: 'Shared reply' },
    { ...item('d2', 2, 'delegate', 'Worker B'), turn: 12, replyPreview: 'Shared reply' },
    { ...item('b1', 1, 'orchestrate', 'Batch'), turn: 12 },
    { ...item('u2', 5, 'user', 'Inserted prompt'), turn: 12, replyPreview: 'Shared reply' },
    { ...item('d4', 6, 'delegate', 'Worker C'), turn: 12, replyPreview: 'Shared reply' },
    item('d3', 0, 'delegate', 'Unlinked'),
  ]
  const groups = api.groupDigestItems(entries)
  assert.equal(groups.length, 3)
  assert.equal(groups[0].kind, 'turn')
  assert.deepEqual(Array.from(groups[0].userItems, row => row.id), ['u1', 'u2'])
  assert.deepEqual(Array.from(groups[0].delegates, row => row.id), ['d2', 'd1', 'd4'])
  assert.equal(groups[0].replyPreview, 'Shared reply')
  assert.deepEqual(Array.from(groups[0].entries, row => row.id), ['d2', 'u1', 'd1', 'u2', 'd4'])
  assert.equal(groups[0].replyItem.id, 'u2')
  assert.deepEqual(Array.from(groups.slice(1), group => group.items[0].id), ['b1', 'd3'])
  const delegateOnly = api.filterDigestItems(entries, '', 'delegate', true).visible
  assert.equal(api.groupDigestItems(delegateOnly)[0].userItems.length, 0)
})

test('digest merges a user prompt turn with subsequent subagent-main turns into one chronological task chain', () => {
  const entries = [
    { ...item('d27', 1, 'delegate', 'Early worker'), turn: 27, replyPreview: 'Early reply' },
    { ...item('u32', 2, 'user', 'Prompt 32'), turn: 32, replyPreview: 'Start 32' },
    { ...item('d34', 3, 'delegate', 'Worker 34'), turn: 34, replyPreview: 'Mid 34' },
    { ...item('d35', 4, 'delegate', 'Worker 35'), turn: 35, replyPreview: 'Final 35' },
    { ...item('u36', 5, 'user', 'Prompt 36'), turn: 36, replyPreview: 'Start 36' },
    { ...item('d37', 6, 'delegate', 'Worker 37'), turn: 37, replyPreview: 'Final 37' },
    { ...item('b1', 7, 'orchestrate', 'Batch'), turn: 38 },
  ]
  const newestVisible = api.filterDigestItems(entries, '', 'all', true).visible
  const newestBlocks = api.groupDigestChains(newestVisible, { allItems: entries, newest: true })
  assert.deepEqual(Array.from(newestBlocks, block => block.id), ['b1', 'chain:36', 'chain:32', 'chain:27'])
  assert.deepEqual(Array.from(newestBlocks[1].turns, group => group.turn), [36, 37])
  assert.deepEqual(Array.from(newestBlocks[2].turns, group => group.turn), [32, 34, 35])
  assert.deepEqual(Array.from(newestBlocks[3].turns, group => group.turn), [27])

  const oldestVisible = api.filterDigestItems(entries, '', 'all', false).visible
  const oldestBlocks = api.groupDigestChains(oldestVisible, { allItems: entries, newest: false })
  assert.deepEqual(Array.from(oldestBlocks, block => block.id), ['chain:27', 'chain:32', 'chain:36', 'b1'])
  assert.deepEqual(Array.from(oldestBlocks[1].turns, group => group.turn), [32, 34, 35])

  const delegateOnly = api.filterDigestItems(entries, '', 'delegate', true).visible
  const delegateBlocks = api.groupDigestChains(delegateOnly, { allItems: entries, newest: true })
  assert.deepEqual(Array.from(delegateBlocks, block => [block.id, Array.from(block.turns, group => group.turn)]), [
    ['chain:36', [37]],
    ['chain:32', [34, 35]],
    ['chain:27', [27]],
  ])
})

test('digest delegates GFM Markdown, including tables, to the DSH native renderer', () => {
  const markdown = '| Worker | Result |\n| --- | --- |\n| scout | ready |'
  const openFile = () => {}
  const tree = materializeComponents(api.DigestMarkdown({ value: markdown, t: key => key, openFile }))
  const renderer = findNode(tree, node => node.type === 'dsh-markdown-text')
  const delegate = findNode(tree, node => node.type === 'dsh-markdown-delegate')
  assert.equal(renderer.props.text, markdown)
  assert.equal(renderer.props.omitHtml, true)
  assert.equal(renderer.props.labels.code.copyLabel, 'digest.copy')
  assert.equal(renderer.props.labels.code.copiedLabel, 'digest.copied')
  assert.equal(renderer.props.labels.footnotes, 'digest.markdownFootnotes')
  assert.strictEqual(delegate.props.openFile, openFile)
})

test('digest file links resolve against the session and preserve line navigation', () => {
  const requires = [...new Set([...source.matchAll(/require\((['"])([^'"]+)\1\)/g)].map(match => match[2]))].sort()
  assert.deepEqual(requires, ['@deepseek-ai/dsh-client-ui-primitives/client', 'react', 'react-dom'])
  const opened = [], registered = []
  const { api: testApi } = loadClient()
  const sidebarRight = { openTabs: [], openResource(...args) { opened.push(JSON.parse(JSON.stringify(args))) } }
  const ctx = {
    locale: {},
    sessions: {
      binding: sessionId => sessionId === 's1'
        ? { session: { workingDirectory: () => '/workspace/s1' } }
        : sessionId === 'win'
          ? { session: { workingDirectory: () => 'D:\\AI workstation\\repo' } }
          : undefined,
    },
    slots: {
      inject(name, register) { return register() },
      register(spec, component) { registered.push({ spec, component }); return () => {} },
    },
  }
  const release = testApi.registerDigestTabs(ctx, { sidebarRight, sidebarRightTabs: { register: () => () => {} } }, () => {})
  const tab = registered.find(entry => entry.spec.name === 'sidebar.right.pane.tab')
  const injected = tab.spec.inject('s1')
  injected.openFile('src/task.ts', { line: 35 })
  injected.openFile('./src/other.ts')
  tab.spec.inject('win').openFile('src/client/10-digest-sidebar.js', { line: 12 })
  tab.spec.inject('s2').openFile('src/missing.ts')
  assert.deepEqual(opened, [
    ['dsh-resource://file/session/s1//workspace/s1/src/task.ts', { params: { line: 35 } }],
    ['dsh-resource://file/session/s1//workspace/s1/src/other.ts'],
    ['dsh-resource://file/session/win/D:/AI%20workstation/repo/src/client/10-digest-sidebar.js', { params: { line: 12 } }],
  ])
  assert.equal(testApi.digestFileAddress('s1', undefined, './src/rel.ts'), 'dsh-resource://file/session/s1/src/rel.ts')
  release()
  const { api: bareApi } = loadClient({ modules: { '@deepseek-ai/dsh-client-ui-primitives/client': null } })
  const fallback = bareApi.DigestMarkdown({ value: 'plain fallback', t: key => key })
  assert.equal(fallback.type, 'div')
  assert.deepEqual(fallback.children, ['plain fallback'])
})

test('digest polling sends an incremental cursor and stops cleanly', async () => {
  const calls = [], updates = []
  const stop = api.watchDigest(async (method, input) => {
    calls.push([method, { ...input }])
    return calls.length === 1 ? { sessionId: 's1', headSeq: 5, items: [item('a', 5, 'user', 'A')] } : { sessionId: 's1', headSeq: 6, items: [] }
  }, 's1', (state) => updates.push(state))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(intervals[0].ms, 4000)
  assert.deepEqual(calls[0], ['listDigest', { sessionId: 's1' }])
  await intervals[0].fn()
  assert.deepEqual(calls[1], ['listDigest', { sessionId: 's1', afterSeq: 5 }])
  assert.equal(updates.length, 1)
  stop()
  assert.equal(intervals[0].cancelled, true)
  await intervals[0].fn()
  assert.equal(calls.length, 2)
})

test('digest guide opens the pane and closes its settings panel', () => {
  const calls = [], tree = api.DigestGuide({ t: (key) => key, onOpenDigest: () => calls.push('open'), onClose: () => calls.push('close') })
  const button = findNode(tree, (node) => node.type === 'button')
  assert.ok(button)
  for (const [locale, title, guide] of [[api.zh, '调度原话与交付', /过滤巡检/], [api.en, 'Prompts & Deliveries', /Supervision/]]) {
    const view = api.DigestGuide({ t: key => locale[key] })
    assert.ok(JSON.stringify(view).includes(title))
    assert.match(JSON.stringify(view), guide)
    assert.equal(findNode(view, node => node.type === 'button'), undefined)
  }
  button.props.onClick()
  assert.deepEqual(calls, ['open', 'close'])
})

test('digest disable closes tabs before unregistering UI slots', async () => {
  let enabled = false
  const events = [], handlers = new Map(), effects = []
  const manager = { listPlugins: async () => [{ moduleName: '@sshirkit/dsh-orchestrator/digest', enabled }] }
  const sidebarRight = {
    openTabs: { getSnapshot: () => [{ kind: 'orchestrator-digest', sessionId: 's1', tabId: 't1' }, { kind: 'other', sessionId: 's1', tabId: 't2' }] },
    closeIn(sessionId, tabId) { events.push(['close', sessionId, tabId]) }, openTab(kind) { events.push(kind) },
  }
  const sidebarRightTabs = { register() { events.push('tab-register'); return () => events.push('tab-unregister') } }
  const registered = []
  const ctx = {
    on: (name, handler) => { handlers.set(name, handler); return () => handlers.delete(name) },
    remote: {
      $mount: async () => () => events.push('remote-unmount'),
      $on: (name, handler) => { handlers.set(name, handler); return () => handlers.delete(name) },
    },
    get: (name) => name === 'remote:pluginManager' ? manager : undefined,
    inject(names, callback) {
      if (names[0] === 'sidebarRightTabs') { callback({ sidebarRightTabs, sidebarRight, on: () => () => {} }); return { dispose() {} } }
      callback({ remote: { orchestratorDigest: {} }, on: () => () => {} })
      return { dispose() {} }
    },
    effect: (fn) => effects.push(fn),
    locale: { bind: () => (key) => key },
    slots: { inject(name, callback) { callback(); return () => events.push(['slot-release', name]) }, register: spec => registered.push([spec.name, spec.key, spec.locale]) },
  }
  const digest = api.mountDigestSidebar(ctx)
  const flush = () => new Promise(resolve => setImmediate(resolve))
  await flush()
  assert.equal(digest.read(), undefined)
  enabled = true
  handlers.get('plugin-manager/changed')()
  await flush()
  assert.equal(typeof digest.read(), 'function')
  await handlers.get('connection/reset')()
  digest.read()()
  assert.equal(events.at(-1), 'orchestrator-digest')
  assert.deepEqual(registered, [
    ['sidebar.right.pane.tab', '@sshirkit/dsh-orchestrator/digest-sidebar', 'orchestrator'],
    ['sidebar.right.pane.tab.title', '@sshirkit/dsh-orchestrator/digest-sidebar', 'orchestrator'],
  ])
  assert.equal(events.filter((event) => event === 'tab-register').length, 1)
  enabled = false
  handlers.get('plugin-manager/changed')()
  await flush()
  assert.deepEqual(events.filter((event) => Array.isArray(event) && event[0] === 'close'), [['close', 's1', 't1']])
  assert.ok(events.indexOf('tab-unregister') > events.findIndex((event) => Array.isArray(event) && event[0] === 'close'))
  assert.equal(digest.read(), undefined)
  await effects[0]()()
  assert.equal(events.at(-1), 'remote-unmount')
  assert.equal(handlers.size, 0)
})

test('digest Remote uses scoped service and unwraps host responses', async () => {
  const events = []
  const remote = api.mountDigestRemote({
    remote: {
      async $mount(spec) {
        assert.equal(spec.package, '@sshirkit/dsh-orchestrator/digest')
        assert.equal(spec.descriptors, api.DIGEST_REMOTE_DESCRIPTORS)
        return () => events.push('unmount')
      },
    },
    inject(names, bind) {
      assert.deepEqual([...names], ['remote:orchestratorDigest'])
      const orchestratorDigest = {
        listDigest: async input => ({ ok: true, value: { ok: true, sessionId: input.sessionId } }),
        getDigestDetail: async () => ({ ok: true, value: { ok: false, error: 'not found' } }),
      }
      bind({ remote: { orchestratorDigest }, on() {} })
      return { dispose: () => events.push('detach') }
    },
  })
  assert.equal((await remote.call('listDigest', { sessionId: 's' })).sessionId, 's')
  await assert.rejects(remote.call('getDigestDetail', { sessionId: 's', itemId: 'x' }), /not found/)
  await remote.dispose()
  assert.deepEqual(events, ['detach', 'unmount'])
})

test('inactive sessions ignore late list responses and recover from missing service', async () => {
  const { api, intervals } = loadClient()
  const updates = []
  let resolve
  let first = true
  const stop = api.watchDigest(async () => {
    if (first) {
      first = false
      throw new Error('service unavailable')
    }
    return new Promise(done => { resolve = done })
  }, 's', state => updates.push(state))
  await new Promise(done => setImmediate(done))
  assert.equal(updates[0].problem, 'digest.unavailable')
  const pending = intervals[0].fn()
  stop()
  resolve({ headSeq: 8, items: [] })
  await pending
  assert.equal(updates.length, 1)
})

function renderSession() {
  const slots = []
  let index = 0
  const { api, intervals } = loadClient({
    useRef(value) { return slots[index++] ??= { current: value } },
    useState(value) {
      const slot = slots[index++] ??= { value }
      return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
    },
    useEffect(effect, deps) {
      const slot = slots[index++] ??= {}
      if (slot.deps && deps.every((value, i) => slot.deps[i] === value)) return
      slot.cleanup?.()
      slot.deps = deps
      slot.cleanup = effect()
    },
  })
  const seen = []
  const row = { ...item('u1', 1, 'user', 'Prompt'), turn: 42, replyPreview: 'Main reply' }
  const insertedPrompt = { ...item('u2', 2, 'user', 'Inserted prompt'), turn: 42, replyPreview: 'Main reply' }
  const props = {
    sessionId: 'active', t: key => api.zh[key],
    async call(method, input) {
      seen.push([method, input.itemId])
      if (method === 'listDigest') return { headSeq: 2, items: [row, insertedPrompt] }
      const selected = input.itemId === insertedPrompt.id ? insertedPrompt : row
      return { item: { ...selected, sourceText: '# User text', replyText: '# Main reply' } }
    },
  }
  const render = (visible = true) => {
    index = 0
    const pane = api.DigestSidebarBody({ ...props, useTabInfo: () => ({ tab: { visible } }) })
    return pane.type(pane.props)
  }
  return { render, intervals, seen, dispose: () => slots.forEach(slot => slot.cleanup?.()) }
}

test('visible pane caches detail, locates via owner document and pauses when hidden', async () => {
  const { render, intervals, seen, dispose } = renderSession()
  const tick = () => new Promise(resolve => setImmediate(resolve))
  render(false)
  assert.equal(intervals.length, 0)
  render()
  await tick()
  const toggle = () => findNode(render(), node => 'aria-expanded' in node.props).props.onClick()
  toggle()
  render()
  await tick()
  const pane = materializeComponents(render())
  assert.equal(hasNestedButton(pane), false)
  assert.ok(findNode(pane, node => node.type === 'div' && node.props.style?.justifyItems === 'end'))
  assert.ok(findNode(pane, node => node.type === 'div' && node.props.style?.justifyItems === 'start'))
  assert.equal(JSON.stringify(pane).split('# User text').length - 1, 1)
  assert.equal(findNode(pane, node => node.type === 'h1'), undefined)
  const replyButton = findNode(pane, node => node.type === 'button' && node.props['aria-expanded'] === false && JSON.stringify(node.children).includes('Main reply'))
  assert.ok(replyButton)
  replyButton.props.onClick()
  render()
  await tick()
  const replyPane = materializeComponents(render())
  assert.equal(findNode(replyPane, node => node.type === 'dsh-markdown-text')?.props.text, '# Main reply')
  assert.ok(!JSON.stringify(replyPane).includes('# User text'))
  let target
  replyPane.props.ref.current = { ownerDocument: { querySelector(selector) {
    return { scrollIntoView: options => { target = [selector, options.block, options.behavior] } }
  } } }
  const locate = findNode(replyPane, node => node.children.includes('定位到主对话 #42'))
  locate.props.onClick()
  assert.deepEqual(target, ['[data-chat-turn="42"]', 'start', 'smooth'])
  toggle()
  toggle()
  render()
  assert.deepEqual(seen, [['listDigest', undefined], ['getDigestDetail', 'u1'], ['getDigestDetail', 'u2']])
  render(false)
  assert.equal(intervals[0].cancelled, true)
  dispose()
})

test('task-chain rendering uses blockquote rail accents, high-contrast prompt borders and safe delivery collapse', async () => {
  const slots = []
  let index = 0
  const { api } = loadClient({
    useRef(value) { return slots[index++] ??= { current: value } },
    useState(value) {
      const slot = slots[index++] ??= { value }
      return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
    },
    useEffect(effect, deps) {
      const slot = slots[index++] ??= {}
      if (slot.deps && deps.every((value, i) => slot.deps[i] === value)) return
      slot.cleanup?.()
      slot.deps = deps
      slot.cleanup = effect()
    },
  })
  const rows = [
    { ...item('u32', 1, 'user', 'Prompt 32'), turn: 32, replyPreview: 'Reply 32' },
    { ...item('d34', 2, 'delegate', 'Worker 34'), turn: 34, replyPreview: 'Reply 34' },
    { ...item('u36', 3, 'user', 'Prompt 36'), turn: 36, replyPreview: 'Reply 36' },
    { ...item('d37', 4, 'delegate', 'Worker 37'), turn: 37, replyPreview: 'Final 37' },
  ]
  const props = {
    sessionId: 'chain-ui', t: key => api.zh[key],
    async call(method, input) {
      if (method === 'listDigest') return { headSeq: 4, items: rows }
      const selected = rows.find(row => row.id === input.itemId)
      return { item: { ...selected, sourceText: `Source ${selected.id}`, replyText: `Reply ${selected.id}` } }
    },
  }
  const render = () => {
    index = 0
    const pane = api.DigestSidebarBody({ ...props, useTabInfo: () => ({ tab: { visible: true } }) })
    return materializeComponents(pane.type(pane.props))
  }
  const tick = () => new Promise(resolve => setImmediate(resolve))
  render()
  await tick()
  const pane = render()
  const articles = []
  const collect = node => {
    if (Array.isArray(node)) { node.forEach(collect); return }
    if (!node || typeof node !== 'object') return
    if (node.type === 'article' && node.props['data-digest-chain']) articles.push(node)
    ;(node.children ?? []).forEach(collect)
  }
  collect(pane)
  assert.equal(articles.length, 2)
  assert.deepEqual(Array.from(articles, node => node.props['data-digest-chain']), ['chain:36', 'chain:32'])
  assert.match(articles[0].props.style.borderLeft, /^3px solid var\(--dsw-alias-link/)
  assert.equal(articles[0].props.style.borderLeft, articles[1].props.style.borderLeft)
  assert.equal(articles[0].props.style.background, undefined)
  assert.equal(articles[0].props.style.borderRadius, undefined)
  const chain36Turns = articles[0].children.filter(node => node?.props?.['data-digest-turn'] != null)
  assert.deepEqual(Array.from(chain36Turns, node => node.props['data-digest-turn']), [36, 37])
  assert.equal(chain36Turns[0].props.style.borderTop, undefined)
  assert.match(chain36Turns[1].props.style.borderTop, /^1px dashed /)
  const promptButton = findNode(articles[0], node => node.type === 'button' && JSON.stringify(node.children).includes('Prompt 36'))
  assert.ok(promptButton)
  assert.match(promptButton.props.style.border, /^1\.5px solid .*--dsw-alias-link/)
  assert.match(promptButton.props.style.background, /--dsw-alias-link/)
  const deliveryToggle = findNode(articles[0], node => node.type === 'button' && JSON.stringify(node.children).includes('子代理交付 · 1'))
  assert.ok(deliveryToggle)
  deliveryToggle.props.onClick()
  const expandedPane = render()
  const workerButton = findNode(expandedPane, node => node.type === 'button' && JSON.stringify(node.children).includes('Worker 37'))
  assert.ok(workerButton)
  workerButton.props.onClick()
  render()
  await tick()
  const collapseToggle = findNode(render(), node => node.type === 'button' && JSON.stringify(node.children).includes('子代理交付 · 1'))
  collapseToggle.props.onClick()
  const collapsedPane = render()
  assert.equal(findNode(collapsedPane, node => node.type === 'button' && JSON.stringify(node.children).includes('Worker 37')), undefined)
  slots.forEach(slot => slot.cleanup?.())
})
