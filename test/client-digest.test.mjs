import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function loadClient(hooks = {}) {
  let mod
  const intervals = []
  const React = { ...hooks, createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) }
  const window = { __ModuleLoader__: { load(def) {
    mod = def.factory((id) => {
      if (id === 'react') return React
      if (id === 'react-dom') return { createPortal: (node) => node }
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
  const row = { ...item('u', 1, 'user', 'Prompt'), turn: 42 }
  const props = {
    sessionId: 'active', t: key => api.zh[key],
    async call(method, input) {
      seen.push([method, input.itemId])
      if (method === 'listDigest') return { headSeq: 1, items: [row] }
      return { item: { ...row, sourceText: 'Source', replyText: 'Reply' } }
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
  const pane = render()
  let target
  pane.props.ref.current = { ownerDocument: { querySelector(selector) {
    return { scrollIntoView: options => { target = [selector, options.block, options.behavior] } }
  } } }
  const locate = findNode(pane, node => node.children.includes('定位到主对话 #42'))
  locate.props.onClick()
  assert.deepEqual(target, ['[data-chat-turn="42"]', 'start', 'smooth'])
  toggle()
  toggle()
  render()
  assert.deepEqual(seen, [['listDigest', undefined], ['getDigestDetail', 'u']])
  render(false)
  assert.equal(intervals[0].cancelled, true)
  dispose()
})
