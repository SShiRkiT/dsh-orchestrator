import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { createSessionToolsDescriptors } from '../lib/session-tools.js'
import { CONFIG_FIELDS, MAX_FALLBACK_ROUTES, MAX_WORKSPACE_ENTRIES } from '../lib/session-codecs.js'
import { DEFAULT_ALLOWED_TOOLS as HOST_DEFAULT_ALLOWED_TOOLS } from '../lib/tool-surface.js'

const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

// A tiny hook runtime for one self-contained component: rendering is synchronous, state
// setters re-render, and effects run after each commit. Components render as plain trees.
let hookOwner = null

function sameDeps(a, b) {
  if (a === undefined || b === undefined || a.length !== b.length) return false
  return a.every((dep, i) => Object.is(dep, b[i]))
}

function useState(initial) {
  if (hookOwner === null) return [typeof initial === 'function' ? initial() : initial, () => {}]
  const owner = hookOwner
  const index = owner.index++
  if (!(index in owner.states)) owner.states[index] = typeof initial === 'function' ? initial() : initial
  return [
    owner.states[index],
    (next) => {
      const value = typeof next === 'function' ? next(owner.states[index]) : next
      if (Object.is(value, owner.states[index])) return
      owner.states[index] = value
      owner.dirty = true
      if (!owner.rendering) owner.render()
    },
  ]
}

function useReducer(reducer, initial) {
  if (hookOwner === null) return [initial, () => {}]
  const owner = hookOwner
  const index = owner.index++
  if (!(index in owner.states)) owner.states[index] = initial
  return [
    owner.states[index],
    (action) => {
      const value = reducer(owner.states[index], action)
      if (Object.is(value, owner.states[index])) return
      owner.states[index] = value
      owner.dirty = true
      if (!owner.rendering) owner.render()
    },
  ]
}

function useRef(initial) {
  if (hookOwner === null) return { current: initial }
  const owner = hookOwner
  const index = owner.index++
  if (!(index in owner.refs)) owner.refs[index] = { current: initial }
  return owner.refs[index]
}

const React = {
  useState,
  useReducer,
  useRef,
  useEffect: (fn, deps) => {
    if (hookOwner !== null) hookOwner.effects.push({ fn, deps })
  },
  createElement: (type, props, ...kids) => ({ type, props, kids }),
}

// The host loader registers `react-dom` beside `react`. Portals come back as ordinary nodes, so
// the same tree walker sees the list that landed in the body.
const portals = []
const ReactDOM = {
  createPortal: (node, target) => {
    portals.push({ node, target })
    return { type: 'portal', props: { target }, kids: [node] }
  },
}

/** Render a component with the hook runtime above; effects are committed after each pass. */
function mount(component, props) {
  const owner = { states: [], refs: [], effects: [], committed: [], index: 0, dirty: false, rendering: false, tree: null }
  const commitEffects = () => {
    const previous = owner.committed
    const next = owner.effects
    for (let i = 0; i < next.length; i += 1) {
      const old = previous[i]
      if (old !== undefined && sameDeps(old.deps, next[i].deps)) {
        next[i].cleanup = old.cleanup
        continue
      }
      if (typeof old?.cleanup === 'function') old.cleanup()
      const cleanup = next[i].fn()
      next[i].cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
    for (let i = next.length; i < previous.length; i += 1) {
      if (typeof previous[i]?.cleanup === 'function') previous[i].cleanup()
    }
    owner.committed = next
  }
  const render = () => {
    if (owner.rendering) {
      owner.dirty = true
      return owner.tree
    }
    owner.rendering = true
    try {
      for (let pass = 0; pass < 100; pass += 1) {
        owner.index = 0
        owner.dirty = false
        owner.effects = []
        hookOwner = owner
        try {
          owner.tree = component(props)
        } finally {
          hookOwner = null
        }
        commitEffects()
        if (!owner.dirty) break
      }
    } finally {
      owner.rendering = false
    }
    return owner.tree
  }
  owner.render = render
  render()
  return {
    get tree() {
      return owner.tree
    },
    update(patch) {
      props = { ...props, ...patch }
      render()
    },
    unmount() {
      for (const effect of owner.committed) {
        if (typeof effect?.cleanup === 'function') effect.cleanup()
      }
    },
  }
}

/** Every host element in a rendered tree. */
function nodes(tree, out = []) {
  if (tree === null || tree === undefined || typeof tree !== 'object') return out
  if (Array.isArray(tree)) {
    for (const child of tree) nodes(child, out)
    return out
  }
  out.push(tree)
  for (const child of tree.kids ?? []) nodes(child, out)
  return out
}

function problemAlert(picker) {
  const panel = nodes(picker.view.tree).find((node) => node.type === T.MoreSettingsPanel)
  return panel?.props?.problem ? { kids: [panel.props.problem] } : undefined
}

function openBehavior(picker) {
  nodes(picker.tree).find((node) => node.props?.['data-section'] === 'subagent-behavior').props.onClick()
}

function mountField(scope, component = T.SuperviseIntervalField) {
  const picker = mountPicker({ scopes: { worker: fakeScope(), orch: scope } })
  picker.open()
  openBehavior(picker.view)
  const behavior = mountPickerChild(picker.view, (node) => node.type === T.MoreSettingsPanel)
  const child = mountPickerChild(behavior, (node) => node.type === component)
  const view = {
    get tree() { return child.tree },
    unmount() { child.unmount(); behavior.unmount(); picker.view.unmount() },
  }
  return {
    view, picker,
    input: () => nodes(child.tree).find((node) => node.type === 'input'),
    toggle: () => nodes(child.tree).find((node) => node.type === T.EnableSwitch),
    alert: () => nodes(child.tree).find((node) => node.props?.role === 'alert') ?? nodes(picker.view.tree).find((node) => node.props?.role === 'alert') ?? problemAlert(picker),
    // Close the submenu: its close path flushes the shared draft, then reopen it.
    flush: async () => {
      const panel = nodes(picker.view.tree).find((node) => node.type === T.MoreSettingsPanel)
      if (!panel) return
      await panel.props.onClose()
      openBehavior(picker.view)
    },
  }
}

// Commit only the selected child. Pass fresh parent props before observing its output.
function mountPickerChild(parent, select) {
  const current = () => nodes(parent.tree).find(select)
  let props = current().props
  const child = mount(current().type, props)
  return {
    get tree() {
      const next = current().props
      if (next !== props) child.update(props = next)
      return child.tree
    },
    unmount: child.unmount,
  }
}

let mod
const timers = []
// A stand-in browser: the row measures its own box and the window height before it opens
// the model list, and listens for scroll and resize while it is open.
const fakeWindow = {
  __ModuleLoader__: {
    load: (def) => {
      mod = def.factory((id) => {
        if (id === 'react') return React
        if (id === 'react-dom') return ReactDOM
        if (id === '@deepseek-ai/dsh-client-ui-primitives/client') return { MarkdownDelegateProvider: ({ children }) => children, MarkdownText: () => null }
        throw new Error('unexpected require ' + id)
      })
    },
  },
  innerHeight: 900,
  listeners: [],
  addEventListener(type) {
    fakeWindow.listeners.push(type)
  },
  removeEventListener(type) {
    fakeWindow.listeners = fakeWindow.listeners.filter((entry) => entry !== type)
  },
}
// The portalled list needs a body to mount into, and the row's outside-click test registers a
// capture listener on the document: record both so tests can drive them.
const fakeDocument = {
  body: { nodeName: 'BODY' },
  listeners: [],
  addEventListener(type, fn, capture) {
    fakeDocument.listeners.push({ type, fn, capture })
  },
  removeEventListener(type, fn) {
    fakeDocument.listeners = fakeDocument.listeners.filter((entry) => entry.fn !== fn)
  },
}
/** Deliver one pointerdown to every live document listener. */
const pointerDown = (target) => {
  for (const entry of [...fakeDocument.listeners]) entry.fn({ target })
}
const clientRuntime = vm.createContext({
  window: fakeWindow,
  document: fakeDocument,
  // Warning and hover timers are advanced explicitly; cancellation must prevent firing.
  setTimeout: (fn, ms) => {
    const timer = { fn, ms, elapsed: 0, cancelled: false, fired: false }
    timers.push(timer)
    return timer
  },
  clearTimeout: (timer) => { if (timer) timer.cancelled = true },
})
vm.runInContext(src, clientRuntime)
const T = mod.__test
const t = (k) => k
const routeFields = { provider: 'provider', model: 'model', effort: 'reasoningEffort', clear: 'unset' }
// Values built inside the vm context have another Object.prototype; compare them as plain JSON.
const plain = (v) => JSON.parse(JSON.stringify(v))
const fromWire = (value) => vm.runInContext(
  `JSON.parse(${JSON.stringify(JSON.stringify(value))})`, clientRuntime,
)

test('route keys round-trip, including ids with slashes, and reject junk', () => {
  const key = T.routeKey('nexus-claude', 'claude/opus:5.5')
  assert.deepEqual(plain(T.parseRouteKey(key)), { provider: 'nexus-claude', model: 'claude/opus:5.5' })
  assert.equal(T.parseRouteKey('not json'), undefined)
  assert.equal(T.parseRouteKey('[1,2]'), undefined)
  assert.equal(T.parseRouteKey('{}'), undefined)
})

test('routeOf reads stored route fields and treats missing fields as empty', () => {
  assert.deepEqual(plain(T.routeOf(routeFields, { provider: 'p', model: 'm', reasoningEffort: 'high' })), {
    provider: 'p',
    model: 'm',
    effort: 'high',
  })
  assert.deepEqual(plain(T.routeOf(routeFields, { model: 'only-a-model' })), {
    provider: '',
    model: 'only-a-model',
    effort: '',
  })
  assert.deepEqual(plain(T.routeOf(routeFields, undefined)), { provider: '', model: '', effort: '' })
  // The worker name space only owns the reasoning effort; provider and model are official.
  assert.deepEqual(plain(T.WORKER.fields), { effort: 'workerReasoningEffort', clear: 'empty' })
})

test('routeOps sets provider and model, and sets or unsets the effort', () => {
  const emptyClear = { provider: 'p', model: 'm', effort: 'reasoningEffort', clear: 'empty' }
  assert.deepEqual(plain(T.routeOps(emptyClear, { provider: 'p', model: 'm', effort: 'high' })), [
    { op: 'set', path: ['p'], value: 'p' },
    { op: 'set', path: ['m'], value: 'm' },
    { op: 'set', path: ['reasoningEffort'], value: 'high' },
  ])
  const cleared = T.routeOps(routeFields, { provider: 'p', model: 'm', effort: '' })
  assert.deepEqual(plain(cleared[2]), { op: 'unset', path: ['reasoningEffort'] })
  assert.deepEqual(plain(T.effortOp(emptyClear, '')), { op: 'set', path: ['reasoningEffort'], value: '' })
  assert.deepEqual(plain(T.effortOp(T.WORKER.fields, 'low')), { op: 'set', path: ['workerReasoningEffort'], value: 'low' })
})

test('findModel matches provider and model together', () => {
  const groups = [
    { id: 'a', models: [{ id: 'x' }] },
    { id: 'b', models: [{ id: 'x', reasoning: { efforts: [] } }] },
  ]
  assert.equal(T.findModel(groups, { provider: 'b', model: 'x' }), groups[1].models[0])
  assert.equal(T.findModel(groups, { provider: 'a', model: 'nope' }), undefined)
  assert.equal(T.findModel(groups, { provider: 'zzz', model: 'x' }), undefined)
})

/** A fake config scope that applies set/unset ops to a plain object. */
function fakeScope({ writable = true, status = 'ready', reject, drop, inherited = {}, initial = {} } = {}) {
  let revision = 1
  let value = { ...initial }
  const calls = []
  const listeners = new Set()
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  return {
    calls,
    // `unset` only removes the user's override, so an inherited layer shows through again.
    getSnapshot: () => ({ status, writable, revision, value: { ...inherited, ...value } }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    mutate: async (ops, expected) => {
      calls.push({ ops, expected })
      if (reject) throw new Error(reject)
      const next = { ...value }
      for (const op of ops) {
        const key = op.path[0]
        if (drop === key) continue
        if (op.op === 'set') next[key] = op.value
        else delete next[key]
      }
      value = next
      revision += 1
      notify()
    },
    /** Simulate the same field changing elsewhere: another panel, the config file, the host. */
    externalSet: (patch) => {
      value = { ...value, ...patch }
      revision += 1
      notify()
    },
  }
}

test('saveRoute writes with the snapshot revision and reports success', async () => {
  const scope = fakeScope()
  const failure = await T.saveRoute(scope, routeFields, { provider: 'p', model: 'm', effort: 'high' }, t)
  assert.equal(failure, null)
  assert.equal(scope.calls[0].expected, 1)
  assert.deepEqual(plain(T.routeOf(routeFields, scope.getSnapshot().value)), { provider: 'p', model: 'm', effort: 'high' })
})

test('saveRoute clears a stored effort when the new choice is the model default', async () => {
  const scope = fakeScope()
  await T.saveRoute(scope, routeFields, { provider: 'p', model: 'm', effort: 'high' }, t)
  const failure = await T.saveRoute(scope, routeFields, { provider: 'p', model: 'm', effort: '' }, t)
  assert.equal(failure, null)
  assert.equal('reasoningEffort' in scope.getSnapshot().value, false)
})

test('clearing the subagent effort must beat the value the plugin bundle ships with', async () => {
  // The bundled patch ships workerReasoningEffort: high. Unsetting the override would
  // reveal that again, so the effort has to be stored as an explicit empty string.
  const scope = fakeScope({ inherited: { workerReasoningEffort: 'high' } })
  await scope.mutate([T.effortOp(T.WORKER.fields, '')], scope.getSnapshot().revision)
  assert.equal(plain(scope.getSnapshot().value).workerReasoningEffort, '')
  assert.deepEqual(plain(scope.calls[0].ops), [{ op: 'set', path: ['workerReasoningEffort'], value: '' }])
})

test('clearing an optional route effort removes the override, since that field has no empty value', async () => {
  const scope = fakeScope()
  await T.saveRoute(scope, routeFields, { provider: 'p', model: 'm', effort: 'high' }, t)
  assert.equal(await T.saveRoute(scope, routeFields, { provider: 'p', model: 'm', effort: '' }, t), null)
  assert.equal('reasoningEffort' in plain(scope.getSnapshot().value), false)
})

test('saveRoute refuses an unwritable or unready scope without calling mutate', async () => {
  for (const scope of [fakeScope({ writable: false }), fakeScope({ status: 'loading' })]) {
    assert.equal(await T.saveRoute(scope, routeFields, { provider: 'p', model: 'm', effort: '' }, t), 'route.readonly')
    assert.equal(scope.calls.length, 0)
  }
})

test('saveRoute surfaces a rejected write and a write that did not land', async () => {
  const rejected = fakeScope({ reject: 'settings changed since it was read' })
  assert.match(await T.saveRoute(rejected, routeFields, { provider: 'p', model: 'm', effort: '' }, t), /settings changed/)
  const dropped = fakeScope({ drop: 'model' })
  assert.equal(await T.saveRoute(dropped, routeFields, { provider: 'p', model: 'm', effort: '' }, t), 'route.saveFailed')
})

test('apply registers only the picker in input.right and keeps model catalog access', async () => {
  const regs = []
  const dictionaries = []
  const ctx = {
    effect: (fn) => fn(),
    locale: { register: (ns, translations) => dictionaries.push({ ns, translations }) },
    configForms: { get: (ns) => ({ ns }) },
    remote: { models: { catalog: async () => ({ ok: true, value: { groups: [] } }) } },
    slots: { inject: (_n, cb) => cb(), register: (opts, comp) => regs.push({ opts, comp }) },
  }
  mod.apply(ctx)
  assert.deepEqual(regs.map((r) => [r.opts.name, r.opts.id, r.opts.order, r.opts.key, r.opts.priority, r.opts.locale]), [
    ['conversation.input.right', 'orchestrator-route-picker', 11, undefined, undefined, 'orchestrator'],
    ['plugins.bundle.config', undefined, undefined, '@sshirkit/dsh-orchestrator', undefined, 'orchestrator'],
    ['plugins.row.config', undefined, undefined, '@sshirkit/dsh-orchestrator#orchestrator', undefined, 'orchestrator'],
    ['conversation.session.panel.activity.item.details', undefined, undefined, 'subagents', 10, 'orchestrator'],
    ['conversation.session.panel.environment.row', 'orchestrator-governance', 20, undefined, undefined, 'orchestrator'],
  ])
  assert.equal(regs[1].comp, regs[2].comp)
  // No unscoped alias: the row slot is keyed by `<bundle>#<rowId>` only.
  assert.equal(regs.filter((r) => r.opts.name === 'plugins.row.config').length, 1)
  for (const index of [1, 2]) {
    const injected = regs[index].opts.inject()
    assert.deepEqual(Object.keys(injected), ['scopes', 'orch', 'loadCatalog', 'loadAgentPresets'])
    assert.equal(injected.orch, injected.scopes.orch)
    assert.equal(injected.sessionId, undefined)
    assert.deepEqual(await injected.loadCatalog(), { ok: true, value: { groups: [] } })
  }
  const props = regs[0].opts.inject('S1')
  assert.deepEqual(Object.keys(props.scopes), ['worker', 'orch', 'official', 'toolCatalog'])
  assert.equal(props.scopes.official.ns, 'subagent-model-selection-settings')
  assert.deepEqual([props.scopes.worker.ns, props.scopes.orch.ns], ['orchestrator', 'orchestrator'])
  assert.deepEqual(dictionaries.map(({ ns }) => ns), ['orchestrator'])
  const { zh, en } = dictionaries[0].translations
  assert.equal(zh['route.worker'], '默认子代理')
  assert.equal(en['route.worker'], 'Default subagent')
  const allowedKeys = (dictionary) => Object.keys(dictionary).filter((key) => key.startsWith('allowed.')).sort()
  assert.deepEqual(allowedKeys(zh), allowedKeys(en))
  for (const key of allowedKeys(en)) {
    assert.ok(zh[key].trim(), `missing zh text for ${key}`)
    assert.ok(en[key].trim(), `missing en text for ${key}`)
  }
  assert.equal(zh['allowed.teamDisabled'], undefined)
  assert.equal(en['allowed.teamDisabled'], undefined)
  assert.equal(zh['allowed.nativeBlocked'], undefined)
  assert.equal(en['allowed.nativeBlocked'], undefined)
  assert.equal(regs[0].opts.locale, 'orchestrator')
  assert.deepEqual(await props.loadCatalog(), { ok: true, value: { groups: [] } })
  assert.deepEqual(plain(mod.inject), ['slots', 'locale', 'remote', 'remote:session', 'configForms'])
})

// DSH 0.4 keyed slots hold one winner per key and reject a duplicate entry at the same priority.
function createKeyedSlotCore() {
  const entries = new Map()
  const injected = new Map()
  let seq = 0
  const listOf = (name) => entries.get(name) ?? []
  const slots = {
    inject(name, callback) {
      const result = callback()
      injected.set(name, result)
      return result
    },
    register(options, component) {
      const { name, key, id, order } = options
      const priority = options.priority ?? 0
      const list = listOf(name)
      if (key !== undefined && list.some((entry) => entry.key === key && entry.priority === priority)) {
        throw new Error(`keyed slot ${name} already has an entry for key ${key} at priority ${priority}`)
      }
      const entry = { name, key, id, order, priority, component, seq: ++seq }
      entries.set(name, [...list, entry])
      return () => entries.set(name, listOf(name).filter((item) => item !== entry))
    },
  }
  const winner = (name) => listOf(name)
    .slice()
    .sort((a, b) => a.priority - b.priority || a.seq - b.seq)[0]
  return { slots, injected, entries, winner }
}

function applyOrchestratorSlots(core) {
  const ctx = {
    effect: (fn) => fn(),
    locale: { register() {} },
    configForms: { get: (ns) => ({ ns }) },
    remote: { models: { catalog: async () => ({ ok: true, value: { groups: [] } }) } },
    slots: core.slots,
  }
  mod.apply(ctx)
}

const DETAILS_SLOT = 'conversation.session.panel.activity.item.details'

function assertCoreSlotsAlive(core) {
  assert.equal(core.winner('conversation.input.right')?.id, 'orchestrator-route-picker')
  assert.equal(core.winner('plugins.bundle.config')?.key, '@sshirkit/dsh-orchestrator')
  assert.equal(core.winner('plugins.row.config')?.key, '@sshirkit/dsh-orchestrator#orchestrator')
  assert.equal(core.winner('conversation.session.panel.environment.row')?.id, 'orchestrator-governance')
}

test('Issue #17 A: a priority-0 details occupant loaded first keeps every core slot alive and hands over on dispose', () => {
  const core = createKeyedSlotCore()
  const OtherDetails = function OtherDetails() { return null }
  const releaseOther = core.slots.register({ name: DETAILS_SLOT, key: 'subagents', priority: 0 }, OtherDetails)
  applyOrchestratorSlots(core)
  assertCoreSlotsAlive(core)
  assert.equal(core.winner(DETAILS_SLOT).component, OtherDetails)
  assert.equal(core.winner(DETAILS_SLOT).priority, 0)
  const orchestratorDetails = core.entries.get(DETAILS_SLOT).find((entry) => entry.component !== OtherDetails)
  assert.equal(orchestratorDetails.priority, 10)
  releaseOther()
  assert.equal(core.winner(DETAILS_SLOT), orchestratorDetails)
  assertCoreSlotsAlive(core)
})

test('Issue #17 B: an orchestrator registered first yields to a later priority-0 occupant and resumes on dispose', () => {
  const core = createKeyedSlotCore()
  applyOrchestratorSlots(core)
  const orchestratorDetails = core.winner(DETAILS_SLOT)
  assert.equal(orchestratorDetails.priority, 10)
  const OtherDetails = function OtherDetails() { return null }
  const releaseOther = core.slots.register({ name: DETAILS_SLOT, key: 'subagents', priority: 0 }, OtherDetails)
  assert.equal(core.winner(DETAILS_SLOT).component, OtherDetails)
  assert.equal(core.winner(DETAILS_SLOT).priority, 0)
  assertCoreSlotsAlive(core)
  releaseOther()
  assert.equal(core.winner(DETAILS_SLOT), orchestratorDetails)
})

test('Issue #17 C: a taken priority 10 makes the orchestrator fall back to 20 and take over when 10 is released', () => {
  const core = createKeyedSlotCore()
  const OtherDetails = function OtherDetails() { return null }
  const releaseOther = core.slots.register({ name: DETAILS_SLOT, key: 'subagents', priority: 10 }, OtherDetails)
  applyOrchestratorSlots(core)
  assertCoreSlotsAlive(core)
  const orchestratorDetails = core.entries.get(DETAILS_SLOT).find((entry) => entry.component !== OtherDetails)
  assert.equal(orchestratorDetails.priority, 20)
  assert.equal(core.winner(DETAILS_SLOT).component, OtherDetails)
  releaseOther()
  assert.equal(core.winner(DETAILS_SLOT), orchestratorDetails)
})

test('Issue #17 D: when every fallback priority is taken the optional details slot degrades silently', () => {
  const core = createKeyedSlotCore()
  const releases = [10, 20, 30, 50, 100].map((priority) =>
    core.slots.register({ name: DETAILS_SLOT, key: 'subagents', priority }, () => null))
  applyOrchestratorSlots(core)
  assertCoreSlotsAlive(core)
  assert.equal(core.entries.get(DETAILS_SLOT).length, 5)
  assert.equal(core.winner(DETAILS_SLOT).priority, 10)
  const disposer = core.injected.get(DETAILS_SLOT)
  assert.equal(typeof disposer, 'function')
  assert.doesNotThrow(() => disposer())
  for (const release of releases) release()
})

test('all slots read the live models namespace and fail clearly without the official catalog', async () => {
  const slots = []
  let models
  const ctx = {
    effect: (fn) => fn(),
    locale: { register() {} },
    configForms: { get: (ns) => ({ ns }) },
    remote: { session: {} },
    get: (key) => key === 'remote:models' ? models : undefined,
    slots: { inject: (_name, cb) => cb(), register: (opts) => slots.push(opts) },
  }
  mod.apply(ctx)
  const loaders = slots.map(({ inject }) => inject('session').loadCatalog).filter(Boolean)
  assert.equal(loaders.length, 3)
  await assert.rejects(loaders[0](), /remote\.models\.catalog is unavailable/)
  const result = { ok: true, value: { groups: [{ id: 'modern' }] } }
  models = { catalog() { assert.equal(this, models); return result } }
  for (const load of loaders) assert.equal(await load(), result)
  models = { catalog() { throw new Error('catalog unavailable') } }
  await assert.rejects(loaders[1](), /catalog unavailable/)
  delete ctx.get
  ctx.remote.models = { catalog: () => result }
  assert.equal(await loaders[2](), result)
})

test('filterGroups matches provider names wholesale and model ids or names otherwise', () => {
  const groups = [
    {
      id: 'nexus-deepseek',
      name: 'Nexus DeepSeek',
      models: [
        { id: 'deepseek-v4.1-flash', name: 'Flash' },
        { id: 'deepseek-v4.1-pro', name: 'Pro' },
      ],
    },
    { id: 'nexus-claude', name: 'Nexus Claude', models: [{ id: 'claude/opus:5.5', name: 'Opus 5.5' }] },
  ]
  assert.equal(plain(T.filterGroups(groups, '   ')).length, 2)
  // A provider hit keeps every model that provider offers.
  const byProvider = plain(T.filterGroups(groups, 'claude'))
  assert.deepEqual(byProvider.map((g) => g.id), ['nexus-claude'])
  assert.equal(byProvider[0].models.length, 1)
  // A model hit keeps only the matching models and drops providers left empty.
  const byModel = plain(T.filterGroups(groups, 'PRO'))
  assert.deepEqual(byModel.map((g) => g.id), ['nexus-deepseek'])
  assert.deepEqual(byModel[0].models.map((m) => m.id), ['deepseek-v4.1-pro'])
  // Display names count too, and nothing matching is an empty catalog, not the full one.
  assert.deepEqual(plain(T.filterGroups(groups, 'opus')).map((g) => g.id), ['nexus-claude'])
  assert.deepEqual(plain(T.filterGroups(groups, 'zzz')), [])
})


test('countModels sums the models each provider offers', () => {
  assert.equal(T.countModels([]), 0)
  assert.equal(T.countModels([{ models: [{ id: 'a' }, { id: 'b' }] }, { models: [{ id: 'c' }] }]), 3)
})

test('the supervision interval field shows the stored value, or 600 when it is absent or malformed', () => {
  const cases = [
    [{}, '600'],
    [{ superviseIntervalSeconds: 1200 }, '1200'],
    [{ superviseIntervalSeconds: 0 }, '600'],
    [{ superviseIntervalSeconds: 'abc' }, '600'],
    [{ superviseIntervalSeconds: null }, '600'],
    [{ superviseIntervalSeconds: 12.5 }, '600'],
  ]
  for (const [initial, shown] of cases) {
    const field = mountField(fakeScope({ initial }))
    const input = field.input()
    assert.equal(input.props.value, shown)
    // Text plus a numeric keypad keeps "abc" observable; a number input would blank it.
    assert.equal(input.props.type, 'text')
    assert.equal(input.props.inputMode, 'numeric')
    assert.equal(input.props.min, 10)
    assert.equal(input.props.max, 86400)
    assert.equal(input.props.step, 1)
    assert.equal(input.props['aria-label'], 'supervise.label')
    field.view.unmount()
  }
})

test('invalid interval input is rejected, restored, and explained', async () => {
  for (const bad of ['9', '86401', '12.5', '1e3', 'abc']) {
    const scope = fakeScope({ initial: { superviseIntervalSeconds: 900 } })
    const field = mountField(scope)
    field.input().props.onChange({ target: { value: bad } })
    assert.equal(field.alert().kids[0], 'supervise.invalid', bad)
    await field.input().props.onBlur()
    assert.equal(scope.calls.length, 0, bad)
    assert.equal(field.input().props.value, bad, bad)
    assert.equal(field.alert().kids[0], 'supervise.invalid', bad)
    field.view.unmount()
  }
})

test('a valid interval is written on blur with the snapshot revision', async () => {
  const scope = fakeScope({ initial: { superviseIntervalSeconds: 600 } })
  const field = mountField(scope)
  field.input().props.onChange({ target: { value: ' 900 ' } })
  await field.input().props.onBlur()
  assert.equal(scope.calls.length, 0, 'the edit stays staged until the shared save')
  await field.flush()
  assert.equal(scope.calls.length, 1)
  assert.deepEqual(plain(scope.calls[0].ops), [{ op: 'set', path: ['superviseIntervalSeconds'], value: 900 }])
  assert.equal(scope.calls[0].expected, 1)
  assert.equal(scope.getSnapshot().value.superviseIntervalSeconds, 900)
  assert.equal(field.input().props.value, '900')
  assert.equal(field.alert(), undefined)
})

test('Enter also commits a valid interval', async () => {
  const scope = fakeScope({ initial: { superviseIntervalSeconds: 600 } })
  const field = mountField(scope)
  field.input().props.onChange({ target: { value: '1800' } })
  await field.input().props.onKeyDown({ key: 'Enter', preventDefault() {} })
  await field.flush()
  assert.deepEqual(plain(scope.calls[0].ops), [{ op: 'set', path: ['superviseIntervalSeconds'], value: 1800 }])
})

test('an empty interval writes the 600 default, since a number field cannot clear to an empty string', async () => {
  const scope = fakeScope({ initial: { superviseIntervalSeconds: 1200 } })
  const field = mountField(scope)
  field.input().props.onChange({ target: { value: '   ' } })
  await field.input().props.onBlur()
  assert.equal(scope.calls.length, 0)
  await field.flush()
  assert.equal(scope.calls.length, 1)
  assert.deepEqual(plain(scope.calls[0].ops), [{ op: 'set', path: ['superviseIntervalSeconds'], value: 600 }])
  assert.equal(field.input().props.value, '600')
})

test('an unchanged interval does not mutate the config', async () => {
  const scope = fakeScope({ initial: { superviseIntervalSeconds: 600 } })
  const field = mountField(scope)
  field.input().props.onChange({ target: { value: ' 600 ' } })
  await field.input().props.onBlur()
  assert.equal(scope.calls.length, 0)
  assert.equal(field.input().props.value, '600')
  assert.equal(field.alert(), undefined)
})

test('Escape abandons the edit and restores the stored interval', () => {
  const scope = fakeScope({ initial: { superviseIntervalSeconds: 600 } })
  const field = mountField(scope)
  field.input().props.onChange({ target: { value: '9000' } })
  field.input().props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.equal(scope.calls.length, 0)
  assert.equal(field.input().props.value, '600')
  assert.equal(field.alert(), undefined)
})

test('a rejected interval write is caught and shown without crashing', async () => {
  const scope = fakeScope({ reject: 'settings changed since it was read', initial: { superviseIntervalSeconds: 600 } })
  const field = mountField(scope)
  field.input().props.onChange({ target: { value: '900' } })
  await field.input().props.onBlur()
  await field.flush()
  assert.equal(scope.calls.length, 1)
  assert.equal(field.alert().kids[0], 'settings changed since it was read')
  assert.equal(field.input().props.value, '900')
})

test('the invalid-input hint disappears when its timer fires', async () => {
  const scope = fakeScope()
  const field = mountField(scope)
  field.input().props.onChange({ target: { value: '9' } })
  await field.input().props.onBlur()
  assert.ok(field.alert())
  const timer = timers[timers.length - 1]
  timer.fn()
  assert.equal(nodes(field.view.tree).find((node) => node.props?.role === 'alert'), undefined)
  assert.equal(field.alert().kids[0], 'supervise.invalid', 'the shared draft still blocks the invalid value')
})


test('the interval field follows a value changed elsewhere', () => {
  const scope = fakeScope({ initial: { superviseIntervalSeconds: 600 } })
  const field = mountField(scope)
  scope.externalSet({ superviseIntervalSeconds: 1200 })
  assert.equal(field.input().props.value, '1200')
})

// ---- The patrol notice count and the unlimited switch --------------------------------

const mountCountField = (scope) => mountField(scope, T.SuperviseCountField)

test('the patrol count field shows the stored value, or 3 when it is absent or malformed', () => {
  const cases = [
    [{}, '3'],
    [{ superviseMaxNoticesPerChild: 0 }, '0'],
    [{ superviseMaxNoticesPerChild: 1 }, '1'],
    [{ superviseMaxNoticesPerChild: 20 }, '20'],
    [{ superviseMaxNoticesPerChild: -1 }, '3'],
    [{ superviseMaxNoticesPerChild: 21 }, '3'],
    [{ superviseMaxNoticesPerChild: 12.5 }, '3'],
    [{ superviseMaxNoticesPerChild: '5' }, '3'],
    [{ superviseMaxNoticesPerChild: null }, '3'],
  ]
  for (const [initial, shown] of cases) {
    const field = mountCountField(fakeScope({ initial }))
    const input = field.input()
    assert.equal(input.props.value, shown, JSON.stringify(initial))
    // Text plus a numeric keypad keeps "abc" observable; a number input would blank it.
    assert.equal(input.props.type, 'text')
    assert.equal(input.props.inputMode, 'numeric')
    assert.equal(input.props.min, 0)
    assert.equal(input.props.max, 20)
    assert.equal(input.props.step, 1)
    assert.equal(input.props['aria-label'], 'supervise.countLabel')
    field.view.unmount()
  }
})

test('patrolCountOf and parsePatrolCount agree on the 0-20 range and the 3 default', () => {
  assert.equal(T.patrolCountOf(undefined), 3)
  assert.equal(T.patrolCountOf({ superviseMaxNoticesPerChild: 0 }), 0)
  assert.equal(T.patrolCountOf({ superviseMaxNoticesPerChild: 20 }), 20)
  assert.equal(T.patrolCountOf({ superviseMaxNoticesPerChild: 21 }), 3)
  assert.equal(T.patrolCountOf({ superviseMaxNoticesPerChild: -1 }), 3)
  assert.equal(T.patrolCountOf({ superviseMaxNoticesPerChild: 2.5 }), 3)
  assert.equal(T.patrolCountOf({ superviseMaxNoticesPerChild: '7' }), 3)
  assert.deepEqual(plain(T.parsePatrolCount('')), { ok: true, count: 3, empty: true })
  assert.deepEqual(plain(T.parsePatrolCount('   ')), { ok: true, count: 3, empty: true })
  assert.deepEqual(plain(T.parsePatrolCount(' 0 ')), { ok: true, count: 0, empty: false })
  assert.deepEqual(plain(T.parsePatrolCount('20')), { ok: true, count: 20, empty: false })
  for (const bad of ['-1', '21', 'abc', '1.5', '1e3', '+3']) {
    assert.deepEqual(plain(T.parsePatrolCount(bad)), { ok: false, empty: false }, bad)
  }
})

test('unlimitedOf only accepts a literal true', () => {
  assert.equal(T.unlimitedOf({ superviseUnlimited: true }), true)
  assert.equal(T.unlimitedOf({ superviseUnlimited: false }), false)
  assert.equal(T.unlimitedOf({ superviseUnlimited: 'true' }), false)
  assert.equal(T.unlimitedOf({}), false)
  assert.equal(T.unlimitedOf(undefined), false)
})

test('a valid patrol count, including 0, is written on blur with the snapshot revision', async () => {
  for (const [typed, stored] of [
    ['0', 0],
    ['1', 1],
    ['20', 20],
    [' 7 ', 7],
  ]) {
    const scope = fakeScope({ initial: { superviseMaxNoticesPerChild: 3 } })
    const field = mountCountField(scope)
    field.input().props.onChange({ target: { value: typed } })
    await field.input().props.onBlur()
    assert.equal(scope.calls.length, 0, typed)
    await field.flush()
    assert.equal(scope.calls.length, 1, typed)
    assert.deepEqual(plain(scope.calls[0].ops), [{ op: 'set', path: ['superviseMaxNoticesPerChild'], value: stored }])
    assert.equal(scope.calls[0].expected, 1)
    assert.equal(scope.getSnapshot().value.superviseMaxNoticesPerChild, stored)
    assert.equal(field.input().props.value, String(stored))
    assert.equal(field.alert(), undefined)
    field.view.unmount()
  }
})

test('Enter also commits a valid patrol count', async () => {
  const scope = fakeScope({ initial: { superviseMaxNoticesPerChild: 3 } })
  const field = mountCountField(scope)
  field.input().props.onChange({ target: { value: '0' } })
  await field.input().props.onKeyDown({ key: 'Enter', preventDefault() {} })
  await field.flush()
  assert.deepEqual(plain(scope.calls[0].ops), [{ op: 'set', path: ['superviseMaxNoticesPerChild'], value: 0 }])
})

test('an empty patrol count writes the 3 default', async () => {
  const scope = fakeScope({ initial: { superviseMaxNoticesPerChild: 9 } })
  const field = mountCountField(scope)
  field.input().props.onChange({ target: { value: '   ' } })
  await field.input().props.onBlur()
  assert.equal(scope.calls.length, 0)
  await field.flush()
  assert.equal(scope.calls.length, 1)
  assert.deepEqual(plain(scope.calls[0].ops), [{ op: 'set', path: ['superviseMaxNoticesPerChild'], value: 3 }])
  assert.equal(field.input().props.value, '3')
})

test('invalid patrol counts are rejected, restored, and explained', async () => {
  for (const bad of ['-1', '21', 'abc', '1.5']) {
    const scope = fakeScope({ initial: { superviseMaxNoticesPerChild: 5 } })
    const field = mountCountField(scope)
    field.input().props.onChange({ target: { value: bad } })
    assert.equal(field.alert().kids[0], 'supervise.countInvalid', bad)
    await field.input().props.onBlur()
    assert.equal(scope.calls.length, 0, bad)
    assert.equal(field.input().props.value, bad, bad)
    assert.equal(field.alert().kids[0], 'supervise.countInvalid', bad)
    field.view.unmount()
  }
})

test('an unchanged patrol count does not mutate the config', async () => {
  const scope = fakeScope({ initial: { superviseMaxNoticesPerChild: 3 } })
  const field = mountCountField(scope)
  field.input().props.onChange({ target: { value: ' 3 ' } })
  await field.input().props.onBlur()
  assert.equal(scope.calls.length, 0)
  assert.equal(field.input().props.value, '3')
  assert.equal(field.alert(), undefined)
})

test('Escape abandons the patrol count edit and restores the stored value', () => {
  const scope = fakeScope({ initial: { superviseMaxNoticesPerChild: 4 } })
  const field = mountCountField(scope)
  field.input().props.onChange({ target: { value: '11' } })
  field.input().props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.equal(scope.calls.length, 0)
  assert.equal(field.input().props.value, '4')
  assert.equal(field.alert(), undefined)
})

test('a rejected patrol count write is caught and shown without crashing', async () => {
  const scope = fakeScope({ reject: 'settings changed since it was read', initial: { superviseMaxNoticesPerChild: 3 } })
  const field = mountCountField(scope)
  field.input().props.onChange({ target: { value: '8' } })
  await field.input().props.onBlur()
  await field.flush()
  assert.equal(scope.calls.length, 1)
  assert.equal(field.alert().kids[0], 'settings changed since it was read')
  assert.equal(field.input().props.value, '8')
})

test('the patrol count field follows a value changed elsewhere', () => {
  const scope = fakeScope({ initial: { superviseMaxNoticesPerChild: 3 } })
  const field = mountCountField(scope)
  scope.externalSet({ superviseMaxNoticesPerChild: 12 })
  assert.equal(field.input().props.value, '12')
})

test('patrol count and switch together match the interval input column', (t) => {
  const interval = mountField(fakeScope())
  t.after(interval.view.unmount)
  const column = interval.input().props.style
  for (const superviseUnlimited of [false, true]) {
    const field = mountCountField(fakeScope({ initial: { superviseUnlimited } }))
    t.after(field.view.unmount)
    const input = field.input()
    const group = nodes(field.view.tree).find((node) => node.kids?.includes(input))
    assert.equal(group.kids[1], field.toggle())
    assert.equal(group.props.style.width, column.width)
    assert.equal(group.props.style.maxWidth, column.maxWidth)
    assert.equal(group.props.style.marginInlineStart, column.marginInlineStart)
    assert.equal(input.props.style.flex, '1 1 0')
    assert.equal(input.props.style.minWidth, 0)
  }
})

test('the unlimited switch reuses EnableSwitch and is labelled for the patrol count', () => {
  const field = mountCountField(fakeScope())
  const toggle = field.toggle()
  assert.ok(toggle)
  assert.equal(toggle.props.label, 'supervise.unlimitedLabel')
  assert.equal(toggle.props.checked, false)
  assert.equal(toggle.props.disabled, false)
  // The switch keeps its accessible label without a duplicate caption.
  const labels = nodes(field.view.tree).filter((node) => node.type === 'span' && node.kids?.[0] === 'supervise.unlimitedLabel')
  assert.equal(labels.length, 0)
})

test('toggling unlimited writes superviseUnlimited and locks the count field', async () => {
  const scope = fakeScope({ initial: { superviseMaxNoticesPerChild: 5 } })
  const field = mountCountField(scope)
  assert.equal(field.input().props.disabled, false)

  await field.toggle().props.onChange(true)
  await field.flush()
  assert.deepEqual(plain(scope.calls[0].ops), [{ op: 'set', path: ['superviseUnlimited'], value: true }])
  assert.equal(scope.calls[0].expected, 1)
  assert.equal(scope.getSnapshot().value.superviseUnlimited, true)
  assert.equal(field.toggle().props.checked, true)
  // Locked: the count can no longer be edited, and the field is visibly greyed out.
  assert.equal(field.input().props.disabled, true)
  assert.equal(field.input().props.style.opacity, 0.5)
  assert.equal(field.input().props.style.cursor, 'not-allowed')
  assert.equal(field.input().props.value, 'supervise.unlimitedValue')
  await field.input().props.onBlur()
  assert.equal(scope.calls.length, 1)
  assert.equal(field.alert(), undefined)

  await field.toggle().props.onChange(false)
  await field.flush()
  assert.deepEqual(plain(scope.calls[1].ops), [{ op: 'set', path: ['superviseUnlimited'], value: false }])
  assert.equal(field.toggle().props.checked, false)
  // Unlocked again, and the stored count is still there to edit.
  assert.equal(field.input().props.disabled, false)
  assert.equal(field.input().props.style.opacity, 1)
  assert.equal(field.input().props.value, '5')
})

test('a stored unlimited flag starts with the count field locked', () => {
  const scope = fakeScope({ initial: { superviseMaxNoticesPerChild: 7, superviseUnlimited: true } })
  const field = mountCountField(scope)
  assert.equal(field.toggle().props.checked, true)
  assert.equal(field.input().props.disabled, true)
  assert.equal(field.input().props.value, 'supervise.unlimitedValue')
  assert.equal(scope.getSnapshot().value.superviseMaxNoticesPerChild, 7)
})

test('turning unlimited on discards an uncommitted count draft', async () => {
  const scope = fakeScope({ initial: { superviseMaxNoticesPerChild: 6 } })
  const field = mountCountField(scope)
  field.input().props.onChange({ target: { value: '17' } })
  await field.toggle().props.onChange(true)
  assert.equal(field.input().props.value, 'supervise.unlimitedValue')
  assert.equal(scope.calls.length, 0)
  await field.flush()
  assert.deepEqual(plain(scope.calls[0].ops), [{ op: 'set', path: ['superviseUnlimited'], value: true }])
  await field.toggle().props.onChange(false)
  assert.equal(field.input().props.value, '6')
  assert.equal(scope.getSnapshot().value.superviseMaxNoticesPerChild, 6)
  await field.flush()
  assert.deepEqual(plain(scope.calls[1].ops), [{ op: 'set', path: ['superviseUnlimited'], value: false }])
})

test('a rejected unlimited write is reported and keeps the staged switch for retry', async () => {
  const scope = fakeScope({ reject: 'settings changed since it was read' })
  const field = mountCountField(scope)
  await field.toggle().props.onChange(true)
  await field.flush()
  assert.equal(scope.calls.length, 1)
  assert.equal(field.alert().kids[0], 'settings changed since it was read')
  assert.equal(field.toggle().props.checked, true)
  assert.equal(field.input().props.disabled, true)
})

test('a read-only scope disables both the count field and the unlimited switch', async () => {
  const scope = fakeScope({ writable: false })
  const field = mountCountField(scope)
  assert.equal(field.input().props.disabled, true)
  assert.equal(field.toggle().props.disabled, true)
  await field.toggle().props.onChange(true)
  assert.equal(scope.calls.length, 0)
  assert.equal(field.alert().kids[0], 'supervise.readonly')
})

test('the patrol count hint disappears when its timer fires', async () => {
  const scope = fakeScope({ initial: { superviseMaxNoticesPerChild: 3 } })
  const field = mountCountField(scope)
  field.input().props.onChange({ target: { value: '99' } })
  await field.input().props.onBlur()
  assert.ok(field.alert())
  const timer = timers[timers.length - 1]
  timer.fn()
  assert.equal(nodes(field.view.tree).find((node) => node.props?.role === 'alert'), undefined)
  assert.equal(field.alert().kids[0], 'supervise.countInvalid', 'the shared draft still blocks the invalid value')
})

// ---- The thinking summary switch and its token cap ----------------------------------

const mountReasoningField = (scope) => mountField(scope, T.SuperviseReasoningField)

test('reasoningSummaryEnabledOf, reasoningSummaryMaxTokensOf and parseReasoningSummaryMaxTokens agree on 1-2000 and 200', () => {
  assert.equal(T.reasoningSummaryEnabledOf({ superviseReasoningSummaryEnabled: true }), true)
  assert.equal(T.reasoningSummaryEnabledOf({ superviseReasoningSummaryEnabled: false }), false)
  assert.equal(T.reasoningSummaryEnabledOf({ superviseReasoningSummaryEnabled: 'true' }), false)
  assert.equal(T.reasoningSummaryEnabledOf({}), false)
  assert.equal(T.reasoningSummaryEnabledOf(undefined), false)
  assert.equal(T.reasoningSummaryMaxTokensOf(undefined), 200)
  assert.equal(T.reasoningSummaryMaxTokensOf({ superviseReasoningSummaryMaxTokens: 1 }), 1)
  assert.equal(T.reasoningSummaryMaxTokensOf({ superviseReasoningSummaryMaxTokens: 2000 }), 2000)
  assert.equal(T.reasoningSummaryMaxTokensOf({ superviseReasoningSummaryMaxTokens: 0 }), 200)
  assert.equal(T.reasoningSummaryMaxTokensOf({ superviseReasoningSummaryMaxTokens: 2001 }), 200)
  assert.equal(T.reasoningSummaryMaxTokensOf({ superviseReasoningSummaryMaxTokens: 12.5 }), 200)
  assert.equal(T.reasoningSummaryMaxTokensOf({ superviseReasoningSummaryMaxTokens: '80' }), 200)
  assert.equal(T.reasoningSummaryMaxTokensOf({ superviseReasoningSummaryMaxTokens: null }), 200)
  assert.deepEqual(plain(T.parseReasoningSummaryMaxTokens('')), { ok: true, tokens: 200, empty: true })
  assert.deepEqual(plain(T.parseReasoningSummaryMaxTokens('   ')), { ok: true, tokens: 200, empty: true })
  assert.deepEqual(plain(T.parseReasoningSummaryMaxTokens(' 1 ')), { ok: true, tokens: 1, empty: false })
  assert.deepEqual(plain(T.parseReasoningSummaryMaxTokens('2000')), { ok: true, tokens: 2000, empty: false })
  for (const bad of ['-1', '0', '2001', 'abc', '1.5', '1e3', '+3']) {
    assert.deepEqual(plain(T.parseReasoningSummaryMaxTokens(bad)), { ok: false, empty: false }, bad)
  }
})

test('the thinking summary field starts off with a locked token input and shared labels', () => {
  const field = mountReasoningField(fakeScope())
  const input = field.input()
  assert.equal(input.props.type, 'text')
  assert.equal(input.props.inputMode, 'numeric')
  assert.equal(input.props.min, 1)
  assert.equal(input.props.max, 2000)
  assert.equal(input.props.step, 1)
  assert.equal(input.props.value, 'supervise.reasoningOffValue')
  assert.equal(input.props.disabled, true)
  assert.equal(input.props['aria-label'], 'supervise.reasoningTokensLabel')
  assert.equal(input.props.style.opacity, 0.5)
  assert.equal(input.props.style.cursor, 'not-allowed')
  assert.equal(field.toggle().props.label, 'supervise.reasoningEnableLabel')
  assert.equal(field.toggle().props.checked, false)
})

test('enabling the thinking summary unlocks the token input and commits valid values', async () => {
  const scope = fakeScope({ initial: { superviseReasoningSummaryEnabled: false, superviseReasoningSummaryMaxTokens: 200 } })
  const field = mountReasoningField(scope)
  await field.toggle().props.onChange(true)
  await field.flush()
  assert.deepEqual(plain(scope.calls[0].ops), [{ op: 'set', path: ['superviseReasoningSummaryEnabled'], value: true }])
  assert.equal(field.toggle().props.checked, true)
  assert.equal(field.input().props.disabled, false)
  assert.equal(field.input().props.style.opacity, 1)
  assert.equal(field.input().props.value, '200')

  field.input().props.onChange({ target: { value: '1500' } })
  await field.input().props.onBlur()
  await field.flush()
  assert.deepEqual(plain(scope.calls[1].ops), [{ op: 'set', path: ['superviseReasoningSummaryMaxTokens'], value: 1500 }])
  assert.equal(field.input().props.value, '1500')
  assert.equal(field.alert(), undefined)
})

test('invalid thinking summary tokens are rejected and Escape restores the stored cap', async () => {
  for (const bad of ['0', '2001', 'abc', '1.5']) {
    const scope = fakeScope({ initial: { superviseReasoningSummaryEnabled: true, superviseReasoningSummaryMaxTokens: 300 } })
    const field = mountReasoningField(scope)
    field.input().props.onChange({ target: { value: bad } })
    assert.equal(field.alert().kids[0], 'supervise.reasoningInvalid', bad)
    await field.input().props.onBlur()
    assert.equal(scope.calls.length, 0, bad)
    assert.equal(field.input().props.value, bad, bad)
    field.input().props.onKeyDown({ key: 'Escape', preventDefault() {} })
    assert.equal(field.input().props.value, '300')
    assert.equal(field.alert(), undefined)
  }
})

test('turning the thinking summary off clears the invalid token draft and locks the input', async (test) => {
  const orch = fakeScope({ initial: { enabled: true, superviseReasoningSummaryEnabled: true, superviseReasoningSummaryMaxTokens: 200 } })
  const page = mountPluginPage({ orch })
  test.after(page.unmount)
  await flushPage()
  const saveButton = () => page.all().find((node) => node.props?.['data-action'] === 'plugin-page-save')
  const field = mountPickerChild(page.view, (node) => node.type === T.SuperviseReasoningField)
  test.after(field.unmount)
  const input = () => nodes(field.tree).find((node) => node.type === 'input')
  input().props.onChange({ target: { value: '9999' } })
  assert.equal(input().props.value, '9999')
  assert.equal(saveButton().props.disabled, false)
  saveButton().props.onClick()
  await flushPage(); await flushPage(); await flushPage()
  assert.equal(orch.calls.length, 0, 'invalid draft blocks the whole batch')
  assert.ok(page.all().some((node) => node.props?.role === 'alert' && node.kids?.includes('draft.invalid')))
  await nodes(field.tree).find((node) => node.type === T.EnableSwitch).props.onChange(false)
  await flushPage()
  assert.equal(nodes(field.tree).find((node) => node.props?.role === 'alert'), undefined)
  assert.equal(input().props.value, 'supervise.reasoningOffValue')
  assert.equal(input().props.disabled, true)
  assert.equal(saveButton().props.disabled, false)
  saveButton().props.onClick()
  await flushPage()
  await flushPage()
  await flushPage()
  assert.deepEqual(plain(orch.calls[0].ops), [{ op: 'set', path: ['superviseReasoningSummaryEnabled'], value: false }])
  assert.equal(orch.calls[0].ops.some((op) => op.path[0] === 'superviseReasoningSummaryMaxTokens'), false)
})

test('the thinking summary hint is exposed through tooltip and expanded modes', (test) => {
  for (const mode of ['tooltip', 'expanded']) {
    T.setDetailMode(mode)
    test.after(() => T.resetDetailModeForTest())
    const field = mountReasoningField(fakeScope())
    test.after(field.view.unmount)
    const hint = nodes(field.view.tree).find((node) => node.type === (mode === 'tooltip' ? T.HintTooltip : T.FormattedHint))
    assert.ok(hint, mode)
    assert.equal(hint.props.text, 'supervise.reasoningHint')
    if (mode === 'tooltip') assert.equal(hint.props.label, 'supervise.reasoningLabel')
  }
  assert.match(T.zh['supervise.reasoningHint'], /Token 上限/)
  assert.match(T.zh['supervise.reasoningHint'], /仅思考流字数/)
  assert.match(T.en['supervise.reasoningHint'], /token cap/)
  assert.match(T.en['supervise.reasoningHint'], /Range 1–2000, default 200/)
})

// ---- Worktree isolation -------------------------------------------------------------

function mountMoreSetting(scope, field, props = {}) {
  const panel = mountAllowed(scope, props)
  if (field === HISTORY_FIELD) openBehavior(panel.picker)
  else panel.more().props.onClick()
  const more = mountPickerChild(panel.picker, (node) => node.type === T.MoreSettingsPanel)
  const reopen = () => {
    if (field === HISTORY_FIELD) openBehavior(panel.picker)
    else panel.more().props.onClick()
  }
  const close = () => nodes(panel.picker.tree).find((node) => node.type === T.MoreSettingsPanel).props.onClose()
  return {
    panel,
    view: { unmount() { more.unmount(); panel.view.unmount() } },
    toggle: () => nodes(more.tree).find((node) => node.props?.field === field),
    alert: () => nodes(more.tree).find((node) => node.props?.role === 'alert'),
    close,
    flush: async () => { await close(); reopen() },
  }
}

const mountWorktreeIsolation = (scope) => mountMoreSetting(scope, 'worktreeIsolationEnabled')

test('the Worktree switch defaults on and persists boolean changes to the orchestrator scope', async () => {
  const scope = fakeScope()
  const field = mountWorktreeIsolation(scope)
  assert.equal(field.toggle().props.label, 'worktreeIsolation.label')
  assert.equal(field.toggle().props.checked, true)
  assert.equal(field.toggle().props.disabled, false)
  assert.equal(scope.calls.length, 0, 'a missing legacy field does not trigger a write')

  await field.toggle().props.onChange(false)
  assert.equal(scope.calls.length, 0, 'an edit stays in the draft until the panel closes')
  await field.flush()
  assert.deepEqual(plain(scope.calls[0]), {
    ops: [{ op: 'set', path: ['worktreeIsolationEnabled'], value: false }],
    expected: 1,
  })
  assert.equal(field.toggle().props.checked, false)
  assert.equal(scope.getSnapshot().value.worktreeIsolationEnabled, false)

  await field.toggle().props.onChange(true)
  await field.flush()
  assert.deepEqual(plain(scope.calls[1]), {
    ops: [{ op: 'set', path: ['worktreeIsolationEnabled'], value: true }],
    expected: 2,
  })
  assert.equal(field.toggle().props.checked, true)
  assert.equal(scope.getSnapshot().value.worktreeIsolationEnabled, true)
  assert.equal(field.alert(), undefined)
  field.view.unmount()
})

test('the Worktree switch honors stored false and never writes in a read-only form', async () => {
  const scope = fakeScope({ writable: false, initial: { worktreeIsolationEnabled: false } })
  const field = mountWorktreeIsolation(scope)
  assert.equal(field.toggle().props.checked, false)
  assert.equal(field.toggle().props.disabled, true)
  await field.toggle().props.onChange(true)
  assert.equal(scope.calls.length, 0)
  assert.equal(field.alert(), undefined)
  field.view.unmount()
})

test('an unpersisted Worktree switch change is reported and keeps the staged switch for retry', async () => {
  const scope = fakeScope({ drop: 'worktreeIsolationEnabled' })
  const field = mountWorktreeIsolation(scope)
  await field.toggle().props.onChange(false)
  assert.equal(field.toggle().props.checked, false, 'the draft previews the pending change')
  await field.close()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(field.panel.alert(), 'route.saveFailed')
  field.view.unmount()
})

// ---- Delegate history inheritance ---------------------------------------------------

const HISTORY_FIELD = 'delegateInheritContextEnabled'

const mountDelegateHistory = (scope, props) => mountMoreSetting(scope, HISTORY_FIELD, props)

test('delegate history defaults off and saves global changes with revisions and external refresh', async (test) => {
  const scope = fakeScope()
  const field = mountDelegateHistory(scope)
  test.after(field.view.unmount)
  assert.equal(field.toggle().props.checked, false)
  assert.equal(field.toggle().props.disabled, false)
  assert.equal(scope.calls.length, 0, 'missing legacy fields do not trigger a write')

  await field.toggle().props.onChange(true)
  await field.flush()
  assert.deepEqual(plain(scope.calls[0]), {
    ops: [{ op: 'set', path: [HISTORY_FIELD], value: true }], expected: 1,
  })
  assert.equal(field.toggle().props.checked, true)
  await field.toggle().props.onChange(false)
  await field.flush()
  assert.deepEqual(plain(scope.calls[1]), {
    ops: [{ op: 'set', path: [HISTORY_FIELD], value: false }], expected: 2,
  })
  assert.equal(field.toggle().props.checked, false)
  await field.close()
  scope.externalSet({ [HISTORY_FIELD]: true })
  openBehavior(field.panel.picker)
  assert.equal(field.toggle().props.checked, true)
  scope.externalSet({ [HISTORY_FIELD]: false })
  assert.equal(field.toggle().props.checked, false)
  assert.equal(field.alert(), undefined)
})

test('delegate history respects read-only settings and reports rejected or unpersisted changes', async (test) => {
  for (const options of [
    { writable: false, initial: { [HISTORY_FIELD]: true } },
    { reject: 'history setting could not be saved' },
    { drop: HISTORY_FIELD },
  ]) {
    const scope = fakeScope(options)
    const field = mountDelegateHistory(scope)
    test.after(field.view.unmount)
    const previous = field.toggle().props.checked
    assert.equal(field.toggle().props.disabled, options.writable === false)
    await field.toggle().props.onChange(!previous)
    if (options.writable === false) {
      assert.equal(field.toggle().props.checked, previous)
      assert.equal(scope.calls.length, 0)
      assert.equal(field.alert(), undefined)
    } else {
      assert.equal(field.toggle().props.checked, !previous, 'the failed draft keeps the attempted value')
      assert.equal(field.toggle().props.disabled, false)
      await field.close()
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(field.panel.alert(), options.reject ?? 'route.saveFailed', JSON.stringify(options))
    }
  }
})

test('delegate history never treats native tool catalog entries as backend fork capability', async (test) => {
  for (const toolCatalog of [[], ['subagent', 'compress']]) {
    const scope = fakeScope({ initial: { toolCatalog } })
    const field = mountDelegateHistory(scope)
    test.after(field.view.unmount)
    assert.equal(field.toggle().props.disabled, false)
    await field.toggle().props.onChange(true)
    assert.equal(field.toggle().props.checked, true)
    await field.flush()
    for (const name of toolCatalog) assert.equal(field.panel.box(name).props.checked, false)
    await field.toggle().props.onChange(false)
    assert.equal(field.toggle().props.checked, false)
    await field.flush()
    assert.deepEqual(scope.calls.map(({ ops }) => plain(ops[0].path)), [[HISTORY_FIELD], [HISTORY_FIELD]])
    assert.equal(Object.hasOwn(scope.getSnapshot().value, 'allowedTools'), false)
  }
})

test('delegate history uses the shared accessible Switch with bilingual history and provider notices', (test) => {
  const dictionaries = workspaceTranslations(test)
  for (const language of ['zh', 'en']) {
    const dictionary = dictionaries[language]
    const field = mountDelegateHistory(fakeScope(), { t: (key) => dictionary[key] ?? key })
    test.after(field.view.unmount)
    const setting = field.toggle()
    assert.equal(setting.props.label, dictionary['delegateInheritContext.label'])
    assert.equal(setting.props.hint, dictionary['delegateInheritContext.hint'])
    assert.match(setting.props.label, language === 'zh' ? /新建 delegate 子代理.*主会话历史/ : /new delegate subagents/i)
    assert.match(setting.props.hint, language === 'zh' ? /派发前已记录的父会话历史.*当前轮次已完成步骤/ : /parent history recorded before dispatch.*completed steps of the current turn/)
    assert.match(setting.props.hint, language === 'zh' ? /服务商.*增加首轮输入.*可能降低缓存命中率/ : /provider.*increases initial input.*may reduce cache hits/)
    assert.match(setting.props.hint, language === 'zh'
      ? /缓存输入收费.*即使命中缓存.*主会话历史越长.*首轮费用/
      : /charges for cached input.*longer main session.*cost.*first request.*cache hit/)
    assert.match(setting.props.hint, language === 'zh' ? /跨模型继承.*独立 Agent Preset.*spawn，不继承历史/ : /Cross-model inheritance.*independent Agent Preset.*spawn without history/)
    assert.match(setting.props.hint, language === 'zh' ? /拒绝新建.*关闭/ : /rejects creation.*turn this off/)
    const view = mount(setting.type, setting.props)
    test.after(view.unmount)
    const control = nodes(view.tree).find((node) => node.type === T.EnableSwitch)
    assert.ok(control, 'the history option uses the existing Switch')
    const switchView = mountSwitch(control.props)
    test.after(switchView.view.unmount)
    assert.equal(switchView.input().props['aria-label'], dictionary['delegateInheritContext.label'])
    assert.equal(switchView.input().props['aria-checked'], 'false')
  }
})

// ---- Allowed tools ------------------------------------------------------------------

// The bundled panel mirrors the host's shipped whitelist. Import the dependency-free
// definition without loading the host entry or extracting string literals from its source.

test('the bundled copy of the shipped whitelist matches the host constant', () => {
  assert.deepEqual(plain(T.DEFAULT_ALLOWED_TOOLS), HOST_DEFAULT_ALLOWED_TOOLS)
  assert.equal(HOST_DEFAULT_ALLOWED_TOOLS.length, 10)
  // The whitelist keeps planning, delegation and worktree governance, not general repo or session history tools.
  for (const name of [
    'delegate',
    'orchestrate',
    'delegate_status',
    'worktree_manage',
    'enter_worktree',
    'exit_worktree',
    'send_message',
    'interrupt_agent',
    'todo_write',
    'ask_user_question',
  ]) {
    assert.equal(HOST_DEFAULT_ALLOWED_TOOLS.includes(name), true, name)
  }
  // Entering and leaving a worktree are a paired capability beside worktree management,
  // in both the host whitelist and the bundled client copy.
  const worktreePair = ['worktree_manage', 'enter_worktree', 'exit_worktree']
  assert.deepEqual(HOST_DEFAULT_ALLOWED_TOOLS.slice(3, 6), worktreePair)
  assert.deepEqual(plain(T.DEFAULT_ALLOWED_TOOLS).slice(3, 6), worktreePair)
  for (const name of [
    'read',
    'edit',
    'write',
    'bash',
    'subagent',
    'compress',
    'decompress',
    'search_context',
    // `wait_agent` is deliberately not shipped: the main agent dispatches and is woken by
    // the completion notice instead of blocking on a wait.
    'wait_agent',
  ]) {
    assert.equal(HOST_DEFAULT_ALLOWED_TOOLS.includes(name), false, name)
  }
})

test('the rows start with the shipped whitelist, every box checked', () => {
  const shown = plain(T.toolListOf({}))
  assert.deepEqual(shown, HOST_DEFAULT_ALLOWED_TOOLS)
  // A host tool the whitelist omits is not a row until the host catalog names it.
  for (const name of ['read', 'edit', 'bash', 'subagent']) {
    assert.equal(shown.includes(name), false, name)
  }
  const withCatalog = plain(T.toolListOf({ toolCatalog: ['edit', 'read'] }))
  for (const name of ['edit', 'read']) assert.equal(withCatalog.includes(name), true, name)
})

test('config and catalog names join the rows as extras, after the shipped order and sorted', () => {
  const shown = plain(T.toolListOf({ allowedTools: ['zeta', 'alpha'], toolCatalog: ['read'] }))
  assert.deepEqual(shown.slice(0, HOST_DEFAULT_ALLOWED_TOOLS.length), HOST_DEFAULT_ALLOWED_TOOLS)
  assert.deepEqual(shown.slice(-3), ['alpha', 'read', 'zeta'])
  assert.equal(new Set(shown).size, shown.length)
  // A name a profile checked is offered like any other, whatever it is called.
  assert.equal(plain(T.toolListOf({ allowedTools: ['custom_tool'] })).includes('custom_tool'), true)
})

test('the live catalog from the host joins the rows, deduped and sorted after the shipped list', () => {
  const shown = plain(T.toolListOf({ toolCatalog: ['zeta', 'mcp__github__create_issue', 'edit', 'read'] }))
  // A catalog name the whitelist does not know becomes one extra row, once only.
  assert.equal(shown.filter((name) => name === 'edit').length, 1)
  assert.equal(shown.filter((name) => name === 'delegate').length, 1)
  assert.deepEqual(shown.slice(-4), ['edit', 'mcp__github__create_issue', 'read', 'zeta'])
  // A delegation tool the catalog names is a row like any other, once only.
  assert.equal(plain(T.toolListOf({ toolCatalog: ['delegate'] })).filter((name) => name === 'delegate').length, 1)
})

test('a tool the shipped whitelist never heard of is a row and defaults to disabled', () => {
  const catalog = { toolCatalog: ['mcp__demo__ping', 'ops_new'] }
  const shown = plain(T.toolListOf(catalog))
  assert.ok(shown.includes('mcp__demo__ping'))
  assert.ok(shown.includes('ops_new'))
  // Unchecked, i.e. not allowed: a tool another plugin adds is blocked until the user
  // checks it, which is what makes the whitelist a default-deny rule for new tools too.
  const allowed = T.allowedSetOf(catalog)
  assert.equal(allowed.has('mcp__demo__ping'), false)
  assert.equal(allowed.has('ops_new'), false)
  // Once checked, the panel writes the name and the row reads checked.
  const checked = T.allowedSetOf({ ...catalog, allowedTools: [...HOST_DEFAULT_ALLOWED_TOOLS, 'mcp__demo__ping'] })
  assert.equal(checked.has('mcp__demo__ping'), true)
})

test('an absent or empty catalog keeps the shipped rows', () => {
  const shipped = HOST_DEFAULT_ALLOWED_TOOLS
  assert.deepEqual(plain(T.toolListOf({ toolCatalog: [] })), shipped)
  assert.deepEqual(plain(T.toolListOf({ toolCatalog: 'not-a-list' })), shipped)
  assert.deepEqual(plain(T.toolListOf({})), shipped)
  assert.deepEqual(plain(T.toolListOf({ toolCatalog: undefined })), shipped)
  assert.deepEqual(plain(T.catalogOf({})), [])
  assert.deepEqual(plain(T.catalogOf({ toolCatalog: undefined })), [])
  // Junk entries are dropped instead of rendering as empty rows.
  assert.deepEqual(plain(T.catalogOf({ toolCatalog: ['b', '', 7, 'a'] })), ['b', 'a'])
  assert.equal(T.CATALOG_KEY, 'toolCatalog')
  assert.equal(T.ALLOW_KEY, 'allowedTools')
})

test('the default whitelist is the ten shipped tools, and nothing else is checked', () => {
  const shipped = T.allowedSetOf({})
  assert.equal(shipped.size, HOST_DEFAULT_ALLOWED_TOOLS.length)
  for (const name of HOST_DEFAULT_ALLOWED_TOOLS) assert.equal(shipped.has(name), true, name)
  // A tool outside the shipped list starts unchecked: a new plugin tool is disabled.
  assert.equal(shipped.has('read'), false)
  assert.equal(shipped.has('mcp__demo__ping'), false)

  // A catalog name is not an allowance: only the stored whitelist decides.
  const withCatalog = T.allowedSetOf({ toolCatalog: ['read', 'mcp__demo__ping', 'session_event_read'] })
  assert.equal(withCatalog.has('read'), false)
  assert.equal(withCatalog.has('session_event_read'), false)
  assert.equal(withCatalog.size, HOST_DEFAULT_ALLOWED_TOOLS.length)
})

test('an explicit whitelist replaces the default, the empty array included', () => {
  const narrowed = T.allowedSetOf({ allowedTools: ['delegate', 'orchestrate'] })
  assert.deepEqual([...narrowed].sort(), ['delegate', 'orchestrate'])
  assert.equal(narrowed.has('compress'), false)

  // Unchecking every box must disable every tool; falling back on the default here would
  // silently re-arm the main agent.
  assert.equal(T.allowedSetOf({ allowedTools: [] }).size, 0)

  // Junk entries are dropped rather than becoming a checked row nobody can see.
  assert.deepEqual([...T.allowedSetOf({ allowedTools: ['delegate', '', 7] })], ['delegate'])
  assert.equal(T.allowedSetOf({ allowedTools: 'not-a-list' }).size, HOST_DEFAULT_ALLOWED_TOOLS.length)
})

test('native subagent is unchecked by default, renders an ordinary enabled row and can be checked', async (t) => {
  assert.equal(T.DEFAULT_BLOCKED_NATIVE_TOOLS, undefined)
  assert.equal(T.allowedSetOf({ toolCatalog: ['subagent'] }).has('subagent'), false)
  assert.equal(T.allowedSetOf({ allowedTools: [...HOST_DEFAULT_ALLOWED_TOOLS, 'subagent'] }).has('subagent'), true)
  assert.deepEqual(plain(T.allowOps([...HOST_DEFAULT_ALLOWED_TOOLS, 'subagent'])), [
    { op: 'set', path: ['allowedTools'], value: [...HOST_DEFAULT_ALLOWED_TOOLS, 'subagent'] },
  ])

  const orch = fakeScope({
    initial: { allowedTools: ['subagent'], toolCatalog: ['subagent', ...T.NATIVE_TEAM_TOOLS] },
  })
  const page = mountPluginPage({ orch })
  await flushPage()
  const panel = mountPickerChild(page.view, (node) => node.type === T.PluginAllowedToolsPanel)
  t.after(() => { panel.unmount(); page.unmount() })
  const rowOf = (name) => nodes(panel.tree).find((node) => node.props?.['data-tool'] === name)
  const subagentRow = rowOf('subagent')
  assert.ok(subagentRow, 'subagent appears in the catalog rows')
  const input = nodes(subagentRow).find((node) => node.type === 'input')
  const label = nodes(subagentRow).find((node) => node.type === 'span')
  assert.equal(input.props.checked, true)
  assert.equal(input.props.disabled, false, 'subagent is not greyed out by the Team switch or a special block')
  assert.equal(label.props.title, 'subagent', 'subagent carries no special blocked hint')
})

test('checking exactly the ten shipped tools stores nothing, so the default applies again', () => {
  // The stored value is only the difference from the shipped whitelist: a full default set
  // is written as `unset`, so a later default change still reaches an untouched profile.
  assert.deepEqual(plain(T.allowOps(HOST_DEFAULT_ALLOWED_TOOLS)), [{ op: 'unset', path: ['allowedTools'] }])
  // Order and duplicates do not matter: the same set is the same default.
  assert.deepEqual(plain(T.allowOps([...HOST_DEFAULT_ALLOWED_TOOLS].reverse())), [
    { op: 'unset', path: ['allowedTools'] },
  ])
  assert.deepEqual(plain(T.allowOps([...HOST_DEFAULT_ALLOWED_TOOLS, 'delegate'])), [
    { op: 'unset', path: ['allowedTools'] },
  ])
})

test('a narrowed or widened whitelist is stored as one explicit list, deduped', () => {
  const narrowed = HOST_DEFAULT_ALLOWED_TOOLS.filter((name) => name !== 'todo_write')
  assert.deepEqual(plain(T.allowOps(narrowed)), [{ op: 'set', path: ['allowedTools'], value: narrowed }])

  // An added name joins the same list: there is no second key any more.
  assert.deepEqual(plain(T.allowOps([...HOST_DEFAULT_ALLOWED_TOOLS, 'read'])), [
    { op: 'set', path: ['allowedTools'], value: [...HOST_DEFAULT_ALLOWED_TOOLS, 'read'] },
  ])
  // Duplicates collapse, and the click order is what gets stored.
  assert.deepEqual(plain(T.allowOps(['read', 'read', 'delegate'])), [
    { op: 'set', path: ['allowedTools'], value: ['read', 'delegate'] },
  ])
  // Unchecking every box stores the empty list, which means "allow nothing at all".
  assert.deepEqual(plain(T.allowOps([])), [{ op: 'set', path: ['allowedTools'], value: [] }])
})

test('reset unsets the one key, so the shipped whitelist applies again', () => {
  assert.deepEqual(plain(T.resetAllowOps()), [{ op: 'unset', path: ['allowedTools'] }])
})

test('the search matches a case-insensitive substring of the tool name', () => {
  const names = ['edit', 'read', 'ops_bash', 'web_search']
  assert.deepEqual(plain(T.filterTools(names, '')), names)
  assert.deepEqual(plain(T.filterTools(names, '  ED ')), ['edit'])
  assert.deepEqual(plain(T.filterTools(names, 'ops')), ['ops_bash'])
  assert.deepEqual(plain(T.filterTools(names, 'SEARCH')), ['web_search'])
  assert.deepEqual(plain(T.filterTools(names, 'zzz')), [])
})

/** Mount the switch and expose the nodes the tests reach for. */
function mountSwitch(props) {
  const view = mount(T.EnableSwitch, {
    checked: false,
    disabled: false,
    onChange: () => {},
    label: 'route.enable',
    ...props,
  })
  const input = () => nodes(view.tree).find((node) => node.type === 'input')
  const track = () => nodes(view.tree).find((node) => node.props?.['data-switch'] !== undefined)
  return { view, input, track }
}

test('the switch is a role=switch checkbox with a real aria-checked state', () => {
  const off = mountSwitch({})
  assert.equal(off.input().props.type, 'checkbox')
  assert.equal(off.input().props.role, 'switch')
  assert.equal(off.input().props['aria-checked'], 'false')
  assert.equal(off.input().props.checked, false)
  assert.equal(off.input().props['aria-label'], 'route.enable')
  assert.equal(off.track().props['data-switch'], 'off')

  const on = mountSwitch({ checked: true })
  assert.equal(on.input().props['aria-checked'], 'true')
  assert.equal(on.track().props['data-switch'], 'on')
  assert.match(on.track().props.style.background, /--dsw-alias-brand-primary/)
  const knob = on.track().kids[0]
  assert.equal(knob.props.style.transform, 'translateX(16px)')
  assert.match(knob.props.style.transition, /transform/)
  assert.match(knob.props.style.boxShadow, /color-mix/)
  const offKnob = off.track().kids[0]
  assert.equal(offKnob.props.style.transform, 'translateX(0)')
  assert.equal(off.track().props.style.transition, undefined)
})

test('the switch is muted when off and accented when on, from theme tokens', () => {
  const off = mountSwitch({})
  assert.match(off.track().props.style.background, /--dsw-alias-border-l3/)
  const on = mountSwitch({ checked: true })
  assert.match(on.track().props.style.background, /--dsw-alias-brand-primary/)
  assert.equal(mountSwitch({ checked: true, disabled: true }).track().props.style.opacity, 0.5)
})

test('Enter toggles the switch, and a disabled switch ignores it', () => {
  const seen = []
  const off = mountSwitch({ onChange: (next) => seen.push(next) })
  off.input().props.onKeyDown({ key: 'Enter', preventDefault() {} })
  const on = mountSwitch({ checked: true, onChange: (next) => seen.push(next) })
  on.input().props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.deepEqual(seen, [true, false])
  off.input().props.onKeyDown({ key: 'a', preventDefault() {} })
  assert.deepEqual(seen, [true, false])
  const locked = mountSwitch({ disabled: true, onChange: (next) => seen.push(next) })
  locked.input().props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.deepEqual(seen, [true, false])
  // The native checkbox change path is untouched.
  off.input().props.onChange({ target: { checked: true } })
  assert.deepEqual(seen, [true, false, true])
})

test('the switch draws a focus ring only while focused', () => {
  const sw = mountSwitch({})
  assert.equal(sw.track().props.style.boxShadow, 'none')
  sw.input().props.onFocus()
  assert.match(sw.track().props.style.boxShadow, /0 0 0 2px/)
  sw.input().props.onBlur()
  assert.equal(sw.track().props.style.boxShadow, 'none')
})

/** Mount the allowed-tools column and expose the nodes the tests reach for. */
function mountAllowed(scope, props = {}, existingPicker) {
  const picker = existingPicker ?? mountPicker({
    sessionId: undefined, ...props,
    scopes: { worker: fakeScope(), orch: scope },
  }).view
  if (!existingPicker) picker.tree.kids[0].props.onClick()
  const child = mountPickerChild(picker, (node) => node.type === T.AllowedToolsPanel)
  const view = {
    get tree() { return child.tree },
    update: picker.update,
    unmount() { child.unmount(); picker.unmount() },
  }
  const rows = () => nodes(view.tree).filter((node) => node.type === 'label' && node.props?.['data-tool'])
  const box = (name) => rows().find((row) => row.props['data-tool'] === name).kids[0]
  const sessionRow = () => view.tree.kids[0]
  const session = () => {
    const control = nodes(sessionRow()).find((node) => node.type === T.EnableSwitch)
    return nodes(mountSwitch(control.props).view.tree).find((node) => node.props?.role === 'switch')
  }
  const alert = () => nodes(picker.tree).find((node) => node.props?.role === 'alert')?.kids[0]
    ?? nodes(view.tree).find((node) => node.props?.role === 'alert')?.kids[0]
  const search = () => nodes(view.tree).find((node) => node.props?.['data-search'] === 'allowed-tools')
  const button = () => view.tree.kids[2].kids[1]
  const more = () => nodes(sessionRow()).find((node) => node.props?.['data-action'] === 'more-settings')
  const text = () => nodes(view.tree).map((node) => node.kids?.[0]).filter((kid) => typeof kid === 'string')
  const flush = async () => {
    picker.tree.kids[0].props.onClick()
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { picker, view, rows, box, sessionRow, session, alert, search, button, more, text, flush }
}

test('the column is headed Allowed Tools and lists one checked row per shipped tool', () => {
  const panel = mountAllowed(fakeScope())
  assert.equal(panel.text().includes('allowed.title'), true)
  // The heading is literally "Allowed Tools" in the dictionary.
  const title = /'allowed\.title': '([^']+)'/.exec(src)?.[1]
  assert.equal(title, 'Allowed Tools')
  // The column is addressable, so a host layout can find it without guessing a class.
  assert.equal(panel.view.tree.props['data-panel'], 'allowed-tools')

  const rows = panel.rows()
  assert.equal(rows.length, HOST_DEFAULT_ALLOWED_TOOLS.length)
  const first = rows[0]
  assert.equal(first.kids[0].type, 'input')
  assert.equal(first.kids[1].type, 'span')
  assert.equal(first.kids[0].props.type, 'checkbox')
  // A checked box means "allowed for the main agent": the ten shipped tools start checked.
  assert.equal(first.kids[0].props.checked, true)
  assert.equal(first.kids[0].props.disabled, false)
  assert.deepEqual(rows.map((row) => row.props['data-tool']), HOST_DEFAULT_ALLOWED_TOOLS)

  // A host tool the whitelist does not cover is a row too, unchecked: a new plugin or MCP
  // tool is disabled by default instead of silently joining the main agent's kit.
  const withCatalog = mountAllowed(fakeScope({ initial: { toolCatalog: ['read', 'edit', 'mcp__demo__ping'] } }))
  const extra = withCatalog.rows().filter((row) => ['read', 'edit', 'mcp__demo__ping'].includes(row.props['data-tool']))
  assert.equal(extra.length, 3)
  for (const row of extra) {
    assert.equal(row.kids[0].type, 'input')
    assert.equal(row.kids[0].props.disabled, false)
    assert.equal(row.kids[0].props.checked, false, row.props['data-tool'])
  }
  // The search box sits above the list.
  assert.equal(panel.search().props.type, 'search')
})

test('every row leads with the checkbox so a long name cannot scroll it out of the column', () => {
  const panel = mountAllowed(
    fakeScope({ initial: { toolCatalog: ['mcp__a_very_long_server__a_very_long_tool_name_that_will_not_fit'] } }),
  )
  const rows = panel.rows()
  assert.ok(rows.length > 0)
  // The list is one column pinned to the container, not an `auto` track that a long name
  // would widen (and scroll) sideways.
  const list = nodes(panel.view.tree).find((node) => node.props?.role === 'group')
  assert.equal(list.props.style.display, 'grid')
  assert.equal(list.props.style.gridTemplateColumns, 'minmax(0, 1fr)')
  for (const row of rows) {
    // Checkbox first, name second: the reading order follows the visual order, so the box
    // stays inside the 232px column however long the name is.
    assert.equal(row.kids[0].type, 'input', row.props['data-tool'])
    assert.equal(row.kids[0].props.type, 'checkbox', row.props['data-tool'])
    assert.equal(row.kids[1].type, 'span', row.props['data-tool'])
    assert.equal(row.kids[1].kids[0], row.props['data-tool'])
    // The row cannot be widened past the column by its content, so nothing scrolls sideways.
    assert.equal(row.props.style.minWidth, 0)
    // The box never shrinks; the name absorbs the remaining width and truncates.
    assert.equal(row.kids[0].props.style.flex, 'none')
    assert.equal(row.kids[1].props.style.flex, '1 1 auto')
    assert.equal(row.kids[1].props.style.minWidth, 0)
    assert.equal(row.kids[1].props.style.overflow, 'hidden')
    assert.equal(row.kids[1].props.style.textOverflow, 'ellipsis')
  }
  // The long name keeps its full value in the tooltip instead of being cut in the markup.
  const long = rows.find((row) => row.props['data-tool'].startsWith('mcp__a_very_long'))
  assert.equal(long.kids[1].props.title, 'mcp__a_very_long_server__a_very_long_tool_name_that_will_not_fit')
})

test('the search narrows the rows case-insensitively and explains an empty result', () => {
  const panel = mountAllowed(
    fakeScope({ initial: { toolCatalog: ['proxy_status', 'edit', 'acp_status'] } }),
  )
  panel.search().props.onChange({ target: { value: 'STATUS' } })
  assert.deepEqual(
    panel.rows().map((row) => row.props['data-tool']),
    // The shipped `delegate_status` row comes first; the matching catalog extras remain sorted.
    ['delegate_status', 'acp_status', 'proxy_status'],
  )
  panel.search().props.onChange({ target: { value: 'zzz' } })
  assert.deepEqual(panel.rows(), [])
  assert.equal(panel.text().includes('allowed.empty'), true)
})

test('a tool published by another plugin is listed, searchable and unchecked', async () => {
  const scope = fakeScope({ initial: { toolCatalog: ['mcp__demo__ping', 'ops_new_tool'] } })
  const panel = mountAllowed(scope)
  panel.search().props.onChange({ target: { value: 'DEMO' } })
  const rows = panel.rows()
  assert.deepEqual(rows.map((row) => row.props['data-tool']), ['mcp__demo__ping'])
  assert.equal(rows[0].kids[0].props.type, 'checkbox')
  assert.equal(rows[0].kids[0].props.checked, false, 'a new tool starts disabled')

  // Checking it writes the name into the whitelist, on top of the ten shipped tools.
  await rows[0].kids[0].props.onChange({ target: { checked: true } })
  assert.equal(panel.rows()[0].kids[0].props.checked, true)
  assert.equal(scope.calls.length, 0, 'checking is staged until the panel closes')
  await panel.flush()
  assert.deepEqual(plain(scope.calls[0].ops), [
    { op: 'set', path: ['allowedTools'], value: [...HOST_DEFAULT_ALLOWED_TOOLS, 'mcp__demo__ping'] },
  ])
})

test('unchecking a shipped name drops it from the stored whitelist', async () => {
  const scope = fakeScope()
  const panel = mountAllowed(scope)
  const row = () => panel.rows().find((entry) => entry.props['data-tool'] === 'delegate')
  assert.equal(row().kids[0].props.checked, true)
  await row().kids[0].props.onChange({ target: { checked: false } })
  assert.equal(scope.calls.length, 0)
  assert.equal(row().kids[0].props.checked, false)
  await panel.flush()
  assert.equal(scope.calls.length, 1)
  assert.deepEqual(plain(scope.calls[0].ops), [
    { op: 'set', path: ['allowedTools'], value: HOST_DEFAULT_ALLOWED_TOOLS.filter((name) => name !== 'delegate') },
  ])
  assert.equal(scope.calls[0].expected, 1)
})

test('checking the last unchecked name restores the default instead of storing a list', async () => {
  // Re-checking everything must go back to `unset`, so the profile follows the shipped
  // whitelist again rather than pinning today's copy of it.
  const scope = fakeScope({ initial: { allowedTools: HOST_DEFAULT_ALLOWED_TOOLS.filter((name) => name !== 'todo_write') } })
  const panel = mountAllowed(scope)
  const row = panel.rows().find((entry) => entry.props['data-tool'] === 'todo_write')
  assert.equal(row.kids[0].props.checked, false)
  await row.kids[0].props.onChange({ target: { checked: true } })
  assert.equal(panel.rows().find((entry) => entry.props['data-tool'] === 'todo_write').kids[0].props.checked, true)
  await panel.flush()
  assert.deepEqual(plain(scope.calls[0].ops), [{ op: 'unset', path: ['allowedTools'] }])
})

test('a name a profile checked but the catalog does not list is still a row', async () => {
  const scope = fakeScope({ initial: { allowedTools: [...HOST_DEFAULT_ALLOWED_TOOLS, 'custom_tool'] } })
  const panel = mountAllowed(scope)
  const row = panel.rows().find((entry) => entry.props['data-tool'] === 'custom_tool')
  assert.ok(row, 'a checked name is listed even without a catalog entry')
  assert.equal(row.kids[0].props.checked, true)
  await row.kids[0].props.onChange({ target: { checked: false } })
  await panel.flush()
  assert.deepEqual(plain(scope.calls[0].ops), [{ op: 'unset', path: ['allowedTools'] }])
})

test('reset applies the ten shipped tools without granting compress', async () => {
  const scope = fakeScope({ initial: { allowedTools: ['delegate', 'compress'], toolCatalog: ['compress'] } })
  const panel = mountAllowed(scope)
  assert.equal(panel.button().kids[0], 'allowed.reset')
  assert.equal(panel.box('compress').props.checked, true)
  await panel.button().props.onClick()
  assert.equal(panel.box('compress').props.checked, false)
  await panel.flush()
  assert.deepEqual(plain(scope.calls[0].ops), plain(T.resetAllowOps()))
  assert.deepEqual(plain(T.resetAllowOps()), [{ op: 'unset', path: ['allowedTools'] }])
})

test('a read-only scope disables the boxes and never writes', async () => {
  const scope = fakeScope({ writable: false })
  const panel = mountAllowed(scope)
  const box = panel.rows().find((row) => row.props['data-tool'] === 'delegate').kids[0]
  assert.equal(box.props.disabled, true)
  assert.equal(panel.button().props.disabled, true)
  await panel.button().props.onClick()
  assert.equal(scope.calls.length, 0)
})

test('a rejected write is reported without dropping the stored state', async () => {
  const scope = fakeScope({ reject: 'settings changed since it was read' })
  const panel = mountAllowed(scope)
  const row = () => panel.rows().find((entry) => entry.props['data-tool'] === 'delegate')
  await row().kids[0].props.onChange({ target: { checked: false } })
  assert.equal(row().kids[0].props.checked, false, 'the failed draft keeps the attempted value')
  await panel.flush()
  assert.match(panel.alert(), /settings changed/)
})

const settleSessionPanel = () => new Promise((resolve) => setImmediate(resolve))
const sessionDefaults = (allowedTools = []) => ({
  enabled: true, worktreeIsolationEnabled: true, deleteWorktreeAfterMerge: false, delegateInheritContextEnabled: false, immediateConfigApply: false,
  peerReadOnlyConsultEnabled: false,
  mainAgentCollaborationEnabled: false, childReusePolicy: 'adaptive', childIdleTimeoutMinutes: 5,
  workerRoute: null, workerAgentPreset: '', scenarioRoutingEnabled: false, scenarioRoutingEntries: [],
  autoRetryEnabled: true, autoRetryMaxAttempts: 2,
  workerFallbackEnabled: false, workerFallbackMode: 'manual', workerFallbackRoutes: [],
  superviseIntervalSeconds: 600, superviseMaxNoticesPerChild: 3,
  superviseUnlimited: false, superviseReasoningSummaryEnabled: false, superviseReasoningSummaryMaxTokens: 200,
  allowedTools,
})
const sessionState = (sessionId, enabled, allowedTools = [], revision = 0, storageReady = true, patch = {}) => ({
  sessionId, enabled, allowedTools, config: { ...sessionDefaults(allowedTools), ...patch }, revision, storageReady,
})
const changeBox = (box, checked) => box.props.onChange({ target: { checked } })

const workspaceEntry = { scenario: 'Batch jobs', provider: 'provider', model: 'worker' }
function workspaceState(sessionId, patch = {}) {
  return {
    sessionId, available: true, workspaceRoot: '/workspace',
    fileName: 'dsh-orchestrator-model.md', fileExists: false, enabled: false, entries: [], ...patch,
  }
}

function deferredSessionResult() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const catalogResult = { catalog: ['live_tool'], origins: [{ name: 'live_tool', provider: 'Test MCP' }], revision: 1 }
function governanceResult(sessionId = 'S1') {
  const worktree = { id: 'wt1', branch: 'feature', state: 'ready_for_review', conflictFiles: ['a', 'b'] }
  return { sessionId, updatedAt: 1234,
    counts: { running: 1, ended: 0, activeLeases: 2, worktreePendingReview: 1, worktreeTotal: 1 },
    children: [{ childId: 'c1', agentName: 'builder', label: null, dispatchState: 'running', leaseState: 'active',
      readOnly: false, writeScope: ['lib/foo'], cwd: null, worktree,
      activeRoute: { provider: 'p', model: 'm', reasoningEffort: 'high' },
      routeSource: { kind: 'scenario', scenarioKey: 'build' }, retryCount: 1, maxRetries: 3, fallbackCount: 2,
      lastFailureCode: 'STREAM_INTERRUPTED', lastFailureStatus: 502, lastTurnEndKind: null, lastCancelCause: null,
      lastRetryReason: 'transient', lastRetriedAt: 1000, retiredAt: null, reuseStatus: 'active' }],
    worktrees: [{ ...worktree, childId: 'c1', label: null }],
  }
}

test('the slot mounts the strict session Remote before any call and releases it exactly once', async () => {
  const mounted = deferredSessionResult()
  const effects = []
  const registers = []
  let unmounted = 0
  const calls = []
  const ctx = {
    effect: (setup) => effects.push(setup()),
    configForms: { get: () => fakeScope() },
    locale: { register() {} },
    slots: { inject: (_name, callback) => callback(), register: (spec) => { registers.push(spec) } },
    remote: {
      $mount: (contribution) => {
        assert.equal(contribution.package, '@sshirkit/dsh-orchestrator')
        const expected = createSessionToolsDescriptors()
        assert.deepEqual(plain(contribution.descriptors), plain(expected))
        assert.deepEqual(plain(contribution.descriptors.map(({ method }) => method)), [
          'get', 'set', 'setConfig', 'clear', 'getWorkspaceRouting', 'setWorkspaceRouting',
          'getToolCatalog', 'getSessionGovernance', 'setClientLocale',
        ])
        for (const [i, descriptor] of expected.entries()) {
          const client = contribution.descriptors[i]
          const workspace = descriptor.method.endsWith('WorkspaceRouting')
          for (const [j, param] of descriptor.parameters.entries()) {
            const parse = client.parameters[j].codec.create().parse
            const sample = {
              sessionId: 'S1', allowedTools: ['a', 'a', 'b'], expectedRevision: 1,
              locale: 'en-US',
              config: workspace ? { enabled: true, entries: [workspaceEntry] }
                : { allowedTools: ['a', 'b'], peerReadOnlyConsultEnabled: false },
            }[param.name]
            assert.deepEqual(plain(parse(fromWire(sample))), plain(param.codec.create().parse(sample)))
            assert.throws(() => parse(undefined), { name: 'TypeError' })
          }
          const parse = client.result.create().parse
          const sample = descriptor.method === 'getToolCatalog' ? catalogResult
            : descriptor.method === 'getSessionGovernance' ? governanceResult()
              : descriptor.method === 'setClientLocale' ? { locale: 'en' }
              : workspace ? workspaceState('S1') : sessionState('S1', false)
          assert.deepEqual(plain(parse(fromWire(sample))), descriptor.result.create().parse(sample))
          assert.throws(() => parse(fromWire({ ...sample, unexpected: true })), { name: 'TypeError' })
          assert.throws(() => parse(fromWire({ ...sample, allowedTools: ['mismatch'] })), { name: 'TypeError' })
        }
        return mounted.promise
      },
      orchestratorSession: {
        get: async (id) => { calls.push(id); return { ok: true, value: sessionState(id, false) } },
      },
    },
  }
  mod.apply(ctx)
  const register = registers.find((spec) => spec.name === 'conversation.input.right')
  const { sessionRemote, sessionId } = register.inject('S1')
  assert.equal(sessionId, 'S1')
  const response = sessionRemote.call('get', sessionId)
  await settleSessionPanel()
  assert.deepEqual(calls, [])
  mounted.resolve(async () => { unmounted += 1 })
  assert.equal((await response).sessionId, 'S1')
  assert.deepEqual(calls, ['S1'])
  for (const dispose of effects) if (typeof dispose === 'function') await dispose()
  await sessionRemote.dispose()
  assert.equal(unmounted, 1)
  await assert.rejects(sessionRemote.call('get', 'S1'), /unavailable/)
  assert.deepEqual(calls, ['S1'])
})

test('session config codecs match the backend contract and reject main routes', () => {
  const client = Object.fromEntries(T.createSessionToolsDescriptors().map((item) => [item.method, item]))
  const server = Object.fromEntries(createSessionToolsDescriptors().map((item) => [item.method, item]))
  const dirty = { scenario: ' a' + String.fromCharCode(13, 10) + 'b' + String.fromCharCode(8232) + 'c ',
    provider: ' p ', model: ' m ', reasoningEffort: ' ', agentPreset: ' ' }
  const clean = { scenario: 'abc', provider: 'p', model: 'm' }
  const withPreset = { scenario: 'Batch', provider: 'p', model: 'm', agentPreset: ' worker-ptc ', scenarioLabel: ' QA\n ' }
  const cleanWithPreset = { scenario: 'Batch', provider: 'p', model: 'm', agentPreset: 'worker-ptc', scenarioLabel: 'QA' }
  const withOptional = { scenario: 'Review', provider: 'p', model: 'm', enabled: false, fallbackRoutes: [
    { provider: ' q ', model: ' n ', reasoningEffort: ' High ' },
    { provider: ' r ', model: ' s ', reasoningEffort: ' oFf ' },
  ] }
  const cleanWithOptional = { scenario: 'Review', provider: 'p', model: 'm', enabled: false, fallbackRoutes: [
    { provider: 'q', model: 'n', reasoningEffort: 'High' },
    { provider: 'r', model: 's' },
  ] }
  const dirtyRoutes = [
    { provider: ' p ', model: ' m ', reasoningEffort: ' OFF ' },
    { provider: ' q ', model: ' n ', reasoningEffort: ' High ' },
    { provider: ' r ', model: ' s ', reasoningEffort: '   ' },
  ]
  const cleanRoutes = [
    { provider: 'p', model: 'm' },
    { provider: 'q', model: 'n', reasoningEffort: 'High' },
    { provider: 'r', model: 's' },
  ]
  const fallbackRoute = { provider: 'provider', model: 'worker' }
  const valid = [
    [{ scenarioRoutingEnabled: true, scenarioRoutingEntries: [dirty, withPreset] },
      { scenarioRoutingEnabled: true, scenarioRoutingEntries: [clean, cleanWithPreset] }],
    [{ scenarioRoutingEnabled: false, scenarioRoutingEntries: Array(64).fill(workspaceEntry) },
      { scenarioRoutingEnabled: false, scenarioRoutingEntries: Array(64).fill(workspaceEntry) }],
    [{ workerAgentPreset: ' worker-ptc ' }, { workerAgentPreset: 'worker-ptc' }],
    [{ workerAgentPreset: '   ' }, { workerAgentPreset: '' }],
    [{ [HISTORY_FIELD]: true }, { [HISTORY_FIELD]: true }],
    [{ [HISTORY_FIELD]: false }, { [HISTORY_FIELD]: false }],
    [{ workerRoute: { provider: ' p ', model: ' m ', reasoningEffort: ' OFF ' } }, { workerRoute: { provider: 'p', model: 'm' } }],
    [{ workerRoute: { provider: 'p', model: 'm', reasoningEffort: ' High ' } },
      { workerRoute: { provider: 'p', model: 'm', reasoningEffort: 'High' } }],
    [{ workerRoute: null }, { workerRoute: null }],
    [{ autoRetryEnabled: false, autoRetryMaxAttempts: 0, workerFallbackEnabled: true, workerFallbackMode: 'auto' },
      { autoRetryEnabled: false, autoRetryMaxAttempts: 0, workerFallbackEnabled: true, workerFallbackMode: 'auto' }],
    [{ autoRetryEnabled: true, autoRetryMaxAttempts: 3 }, { autoRetryEnabled: true, autoRetryMaxAttempts: 3 }],
    [{ workerFallbackMode: 'manual' }, { workerFallbackMode: 'manual' }],
    [{ workerFallbackRoutes: dirtyRoutes }, { workerFallbackRoutes: cleanRoutes }],
    [{ workerFallbackRoutes: [{ provider: 'p', model: 'm', reasoningEffort: undefined }] },
      { workerFallbackRoutes: [{ provider: 'p', model: 'm' }] }],
    [{ workerFallbackRoutes: [] }, { workerFallbackRoutes: [] }],
    [{ workerFallbackRoutes: Array(16).fill(fallbackRoute) }, { workerFallbackRoutes: Array(16).fill(fallbackRoute) }],
    [{ scenarioRoutingEntries: [withOptional, { ...clean, enabled: true, fallbackRoutes: [] }] },
      { scenarioRoutingEntries: [cleanWithOptional, { ...clean, enabled: true, fallbackRoutes: [] }] }],
    [{ scenarioRoutingEntries: [{ ...clean, enabled: undefined, fallbackRoutes: undefined }] },
      { scenarioRoutingEntries: [clean] }],
    [sessionDefaults(), sessionDefaults()],
  ]
  const invalid = [
    { mainRoute: null }, { scenarioRoutingEnabled: 1 }, { scenarioRoutingEntries: {} },
    ...[null, 0, 1, false, [], {}].map((value) => ({ workerAgentPreset: value })),
    ...[null, 0, 1, 'false', [], {}].map((value) => ({ [HISTORY_FIELD]: value })),
    { scenarioRoutingEntries: Array(65).fill(workspaceEntry) },
    ...[null, { ...dirty, extra: true }, { ...dirty, provider: '' }, { ...dirty, reasoningEffort: 3 },
      { ...dirty, agentPreset: 42 }, { ...dirty, scenarioLabel: 42 }]
      .map((entry) => ({ scenarioRoutingEntries: [entry] })),
    { workerRoute: { provider: 'p', model: 'm', reasoningEffort: 3 } },
    { workerRoute: { provider: 'p', model: 'm', reasoningEffort: null } },
    { workerRoute: { provider: 'p', model: 'm', extra: true } },
    { workerRoute: { provider: ' ', model: 'm' } },
    ...[-1, 4, 1.5, '2', null, [], {}].map((value) => ({ autoRetryMaxAttempts: value })),
    ...['AUTO', 'manual ', '', null, 1, [], {}].map((value) => ({ workerFallbackMode: value })),
    ...[null, {}, 'routes', { provider: 'p', model: 'm' }].map((value) => ({ workerFallbackRoutes: value })),
    { workerFallbackRoutes: Array(17).fill(fallbackRoute) },
    ...[null, [], { provider: 'p' }, { provider: ' ', model: 'm' }, { ...workspaceEntry, extra: true },
      { provider: 'p', model: 'm', reasoningEffort: 3 }, { provider: 'p', model: 'm', reasoningEffort: null }]
      .map((route) => ({ workerFallbackRoutes: [route] })),
    ...['false', 1, null, {}, []].map((enabled) => ({ scenarioRoutingEntries: [{ ...clean, enabled }] })),
    ...[null, {}, 'routes', [null], [{ provider: 'p', model: 'm', extra: true }],
      [{ provider: ' ', model: 'm' }], [{ provider: 'p', model: 'm', reasoningEffort: 3 }],
      Array(17).fill({ provider: 'p', model: 'm' })]
      .map((fallbackRoutes) => ({ scenarioRoutingEntries: [{ ...clean, fallbackRoutes }] })),
  ]
  const parse = client.setConfig.parameters[1].codec.create().parse
  const serverParse = server.setConfig.parameters[1].codec.create().parse
  for (const [input, expected] of valid) {
    assert.deepEqual(plain(parse(fromWire(input))), expected)
    assert.deepEqual(serverParse(input), expected)
  }
  for (const input of invalid) {
    assert.throws(() => parse(fromWire(input)), { name: 'TypeError' })
    assert.throws(() => serverParse(input), TypeError)
  }
  for (const method of ['get', 'set', 'setConfig', 'clear']) {
    const clientParse = client[method].result.create().parse
    const backendParse = server[method].result.create().parse
    const input = sessionState('S1', true, [], 2, true, valid[0][0])
    assert.deepEqual(plain(clientParse(fromWire(input))), backendParse(input))
    for (const config of [Object.assign({}, input.config, { mainRoute: null }),
      Object.fromEntries(Object.entries(input.config).filter(([key]) => key !== 'scenarioRoutingEntries'))]) {
      assert.throws(() => clientParse(fromWire({ ...input, config })), { name: 'TypeError' })
      assert.throws(() => backendParse({ ...input, config }), TypeError)
    }
    for (const config of [
      Object.fromEntries(Object.entries(input.config).filter(([key]) => !RECOVERY_FIELDS.includes(key))),
      Object.fromEntries(Object.entries(input.config).filter(([key]) => !['mainAgentCollaborationEnabled', 'childReusePolicy', 'childIdleTimeoutMinutes'].includes(key))),
      Object.fromEntries(Object.entries(input.config).filter(([key]) => key !== 'childReusePolicy')),
    ]) {
      assert.deepEqual(plain(clientParse(fromWire({ ...input, config }))), backendParse({ ...input, config }))
    }
    for (const [key, value] of [['autoRetryEnabled', 1], ['autoRetryMaxAttempts', 9], ['workerFallbackEnabled', 'true'],
      ['workerFallbackMode', 'sometimes'], ['workerFallbackRoutes', {}], ['workerFallbackRoutes', [{ provider: 'p', model: 'm', extra: true }]]]) {
      const config = { ...input.config, [key]: value }
      assert.throws(() => clientParse(fromWire({ ...input, config })), { name: 'TypeError' })
      assert.throws(() => backendParse({ ...input, config }), TypeError)
    }
  }
})

const RECOVERY_FIELDS = ['autoRetryEnabled', 'autoRetryMaxAttempts', 'workerFallbackEnabled', 'workerFallbackMode', 'workerFallbackRoutes']

test('delegate history has a strict boolean codec and safe global defaults', () => {
  const descriptors = T.createSessionToolsDescriptors()
  const patchCodec = descriptors.find(({ method }) => method === 'setConfig').parameters[1].codec
  assert.equal(patchCodec.mode, 'strict')
  const parse = patchCodec.create().parse
  for (const value of [true, false]) {
    assert.deepEqual(plain(parse(fromWire({ [HISTORY_FIELD]: value }))), { [HISTORY_FIELD]: value })
    assert.equal(T.createGlobalSnapshot({ [HISTORY_FIELD]: value }).delegateInheritContextEnabled, value)
  }
  for (const value of [undefined, null, 0, 1, 'true', [], {}]) {
    const patch = fromWire({ [HISTORY_FIELD]: null })
    patch[HISTORY_FIELD] = value
    assert.throws(() => parse(patch), { name: 'TypeError' })
    assert.equal(T.createGlobalSnapshot({ [HISTORY_FIELD]: value }).delegateInheritContextEnabled, false)
  }
  assert.equal(T.createGlobalSnapshot(undefined).delegateInheritContextEnabled, false)
  for (const name of ['orchestrateInheritContextEnabled', 'sendMessageInheritContextEnabled', 'forkAvailable']) {
    assert.throws(() => parse(fromWire({ [name]: true })), { name: 'TypeError' })
  }
  const config = sessionDefaults()
  for (const descriptor of descriptors.filter(({ method }) => ['get', 'set', 'setConfig', 'clear'].includes(method))) {
    assert.equal(descriptor.result.mode, 'strict')
    const parseResult = descriptor.result.create().parse
    const value = sessionState('S1', true, [], 2, true, { [HISTORY_FIELD]: true })
    assert.equal(parseResult(fromWire(value)).config.delegateInheritContextEnabled, true)
    for (const invalidConfig of [
      { ...config, [HISTORY_FIELD]: 'false' },
      { ...config, forkAvailable: true },
      Object.fromEntries(Object.entries(config).filter(([name]) => name !== HISTORY_FIELD)),
    ]) {
      assert.throws(() => parseResult(fromWire({ ...value, config: invalidConfig })), { name: 'TypeError' })
    }
  }
})

test('global scenario snapshots normalize valid entries, skip malformed rows and cap at 64', () => {
  const dirty = { scenario: ' Batch' + String.fromCharCode(13, 10) + ' jobs ',
    provider: ' provider ', model: ' worker ', reasoningEffort: ' ' }
  const entries = [null, false, { ...dirty, extra: true }, { ...dirty, scenario: ' ' }, dirty,
    ...Array.from({ length: 70 }, (_, index) => ({ ...dirty, scenario: 'Row ' + index }))]
  const normalized = plain(T.scenarioEntriesOf({ scenarioRoutingEntries: entries }))
  assert.equal(normalized.length, 64)
  assert.deepEqual(normalized[0], { scenario: 'Batch jobs', provider: 'provider', model: 'worker' })
  assert.equal('reasoningEffort' in normalized[0], false)
  assert.deepEqual(plain(T.scenarioEntriesOf({ scenarioRoutingEntries: 'bad' })), [])
  assert.deepEqual(plain(T.scenarioEntriesOf(null)), [])
  const snapshot = plain(T.createGlobalSnapshot({ allowedTools: ['delegate'], scenarioRoutingEnabled: true,
    scenarioRoutingEntries: [dirty] }, { workerReasoningEffort: 'high' }, undefined,
  { value: { defaultModel: { provider: 'provider', model: 'worker' } } }))
  assert.deepEqual(Object.keys(snapshot).sort(), Object.keys(sessionDefaults()).sort())
  assert.deepEqual(snapshot.scenarioRoutingEntries, normalized.slice(0, 1))
  assert.deepEqual(snapshot.workerRoute, { provider: 'provider', model: 'worker', reasoningEffort: 'high' })
  assert.equal(snapshot.scenarioRoutingEnabled, true)
})


test('createGlobalSnapshot omits readOnlyEnabled and ignores legacy plugin values', () => {
  for (const plugin of [undefined, {}, { readOnlyEnabled: true }, { readOnlyEnabled: false }]) {
    const snapshot = T.createGlobalSnapshot(plugin)
    assert.equal(Object.hasOwn(snapshot, 'readOnlyEnabled'), false)
    assert.equal(snapshot.peerReadOnlyConsultEnabled, false)
  }
})

test('global recovery snapshots read defaults, sanitize routes, and isolate every copy', () => {
  const defaults = plain(T.createGlobalSnapshot(undefined))
  assert.equal(defaults.autoRetryEnabled, true)
  assert.equal(defaults.autoRetryMaxAttempts, 2)
  assert.equal(defaults.workerFallbackEnabled, false)
  assert.equal(defaults.workerFallbackMode, 'manual')
  assert.deepEqual(defaults.workerFallbackRoutes, [])

  const routes = [
    { provider: ' p ', model: ' m ', reasoningEffort: ' OFF ' },
    null,
    { provider: ' ', model: 'm' },
    { provider: ' q ', model: ' n ', reasoningEffort: ' high ' },
    ...Array.from({ length: 20 }, (_, index) => ({ provider: 'p' + index, model: 'm' + index })),
  ]
  const plugin = {
    autoRetryEnabled: false, autoRetryMaxAttempts: 3, workerFallbackEnabled: true,
    workerFallbackMode: 'auto', workerFallbackRoutes: routes,
  }
  const snapshot = plain(T.createGlobalSnapshot(plugin))
  assert.equal(snapshot.autoRetryEnabled, false)
  assert.equal(snapshot.autoRetryMaxAttempts, 3)
  assert.equal(snapshot.workerFallbackEnabled, true)
  assert.equal(snapshot.workerFallbackMode, 'auto')
  assert.equal(snapshot.workerFallbackRoutes.length, 16)
  assert.deepEqual(snapshot.workerFallbackRoutes.slice(0, 3), [
    { provider: 'p', model: 'm' },
    { provider: 'q', model: 'n', reasoningEffort: 'high' },
    { provider: 'p0', model: 'm0' },
  ])
  assert.deepEqual(snapshot.workerFallbackRoutes.at(-1), { provider: 'p13', model: 'm13' })

  const live = T.createGlobalSnapshot(plugin)
  const copy = T.createGlobalSnapshot(plugin)
  assert.notEqual(live.workerFallbackRoutes, copy.workerFallbackRoutes)
  assert.notEqual(live.workerFallbackRoutes[0], copy.workerFallbackRoutes[0])
  live.workerFallbackRoutes[0].model = 'mutated-live'
  live.workerFallbackRoutes.push({ provider: 'x', model: 'y' })
  copy.workerFallbackRoutes[1].model = 'mutated-copy'
  assert.equal(plugin.workerFallbackRoutes[0].model, ' m ')
  assert.equal(plugin.workerFallbackRoutes.length, 24)
  assert.equal(live.workerFallbackRoutes.length, 17)
  assert.equal(copy.workerFallbackRoutes.length, 16)
  assert.equal(copy.workerFallbackRoutes[0].model, 'm')
  assert.equal(copy.workerFallbackRoutes[2].model, 'm0')

  for (const value of [undefined, null, 0, 1, 'true', [], {}]) {
    assert.equal(T.createGlobalSnapshot({ autoRetryEnabled: value }).autoRetryEnabled, true)
    assert.equal(T.createGlobalSnapshot({ workerFallbackEnabled: value }).workerFallbackEnabled, false)
  }
  for (const value of [-1, 4, 1.5, '2', null, undefined]) {
    assert.equal(T.createGlobalSnapshot({ autoRetryMaxAttempts: value }).autoRetryMaxAttempts, 2)
  }
  for (const value of [0, 1, 2, 3]) {
    assert.equal(T.createGlobalSnapshot({ autoRetryMaxAttempts: value }).autoRetryMaxAttempts, value)
  }
  for (const value of ['AUTO', 'auto ', '', null, 1, undefined]) {
    assert.equal(T.createGlobalSnapshot({ workerFallbackMode: value }).workerFallbackMode, 'manual')
  }
  for (const value of [null, 'routes', { provider: 'p', model: 'm' }, 1]) {
    assert.deepEqual(plain(T.createGlobalSnapshot({ workerFallbackRoutes: value }).workerFallbackRoutes), [])
  }
  const official = { value: { defaultModel: { provider: 'p', model: 'm' } } }
  for (const effort of ['off', ' OFF ', '', '   ']) {
    assert.deepEqual(plain(T.createGlobalSnapshot(undefined, { workerReasoningEffort: effort }, undefined, official).workerRoute),
      { provider: 'p', model: 'm' })
  }
  assert.deepEqual(plain(T.createGlobalSnapshot(undefined, { workerReasoningEffort: ' High ' }, undefined,
    { value: { defaultModel: { provider: ' p ', model: ' m ' } } }).workerRoute),
  { provider: ' p ', model: ' m ', reasoningEffort: 'High' })
  // No complete official defaultModel means follow the parent; residual legacy worker fields are ignored.
  assert.equal(T.createGlobalSnapshot(undefined, {
    workerProvider: 'p', workerModel: 'm', workerReasoningEffort: 'high',
  }).workerRoute, null)
  assert.equal(T.createGlobalSnapshot(undefined, { workerReasoningEffort: 'high' }, undefined,
    { value: { defaultModel: { provider: 'p', model: '' } } }).workerRoute, null)
  assert.equal(T.createGlobalSnapshot(undefined, { workerProvider: 'p', workerModel: 'm' }, undefined,
    { value: { defaultModel: { provider: '', model: 'm' } } }).workerRoute, null)
})

test('global scenario snapshots keep optional entry switches and fallback chains', () => {
  const entries = [
    { scenario: ' Review ', provider: ' p ', model: ' m ', enabled: false, fallbackRoutes: [
      { provider: ' a ', model: ' b ', reasoningEffort: ' OFF ' },
      { provider: ' c ', model: ' d ', reasoningEffort: ' high ' },
    ] },
    { scenario: ' Legacy ', provider: ' q ', model: ' n ' },
    { scenario: ' Empty ', provider: ' r ', model: ' s ', enabled: true, fallbackRoutes: [] },
    { scenario: ' Broken ', provider: ' t ', model: ' u ', enabled: 'yes' },
    { scenario: ' Overflow ', provider: ' v ', model: ' w ', fallbackRoutes: Array(17).fill({ provider: 'p', model: 'm' }) },
  ]
  const expected = [
    { scenario: 'Review', provider: 'p', model: 'm', enabled: false, fallbackRoutes: [
      { provider: 'a', model: 'b' },
      { provider: 'c', model: 'd', reasoningEffort: 'high' },
    ] },
    { scenario: 'Legacy', provider: 'q', model: 'n' },
    { scenario: 'Empty', provider: 'r', model: 's', enabled: true, fallbackRoutes: [] },
  ]
  const normalized = plain(T.scenarioEntriesOf({ scenarioRoutingEntries: entries }))
  assert.deepEqual(normalized, expected)
  assert.equal('enabled' in normalized[1], false)
  assert.equal('fallbackRoutes' in normalized[1], false)

  const many = { scenario: 'Many', provider: 'p', model: 'm',
    fallbackRoutes: Array.from({ length: 20 }, (_, index) => ({ provider: 'p' + index, model: 'm' + index })) }
  const capped = plain(T.scenarioEntriesOf({ scenarioRoutingEntries: [many] }))
  assert.deepEqual(capped, [], 'an entry whose fallback chain exceeds 16 routes is skipped whole')

  const snapshotA = T.createGlobalSnapshot({ scenarioRoutingEntries: entries, allowedTools: ['delegate'] })
  const snapshotB = T.createGlobalSnapshot({ scenarioRoutingEntries: entries, allowedTools: ['delegate'] })
  assert.notEqual(snapshotA.scenarioRoutingEntries, snapshotB.scenarioRoutingEntries)
  assert.notEqual(snapshotA.scenarioRoutingEntries[0].fallbackRoutes, snapshotB.scenarioRoutingEntries[0].fallbackRoutes)
  assert.notEqual(snapshotA.scenarioRoutingEntries[0].fallbackRoutes[0], snapshotB.scenarioRoutingEntries[0].fallbackRoutes[0])
  snapshotA.scenarioRoutingEntries[0].enabled = true
  snapshotA.scenarioRoutingEntries[0].fallbackRoutes[0].model = 'mutated-a'
  snapshotA.scenarioRoutingEntries[0].fallbackRoutes.push({ provider: 'x', model: 'y' })
  assert.equal(snapshotB.scenarioRoutingEntries[0].enabled, false)
  assert.equal(snapshotB.scenarioRoutingEntries[0].fallbackRoutes.length, 2)
  assert.equal(snapshotB.scenarioRoutingEntries[0].fallbackRoutes[0].model, 'b')
  assert.equal(entries[0].enabled, false)
  assert.equal(entries[0].fallbackRoutes[0].model, ' b ')
  assert.equal(entries[0].fallbackRoutes.length, 2)
  assert.deepEqual(plain(snapshotB.scenarioRoutingEntries), expected)
})

test('generated client codecs use the server canonical error texts', () => {
  const descriptors = T.createSessionToolsDescriptors()
  const setConfig = descriptors.find(({ method }) => method === 'setConfig')
  assert.throws(() => setConfig.parameters[1].codec.create().parse(fromWire({ childReusePolicy: 'sometimes' })),
    { name: 'TypeError', message: 'childReusePolicy must be strict, adaptive or independent' })
  const recordMessage = `expected record with fields ${CONFIG_FIELDS.join(', ')}`
  assert.match(recordMessage,
    /^expected record with fields mainAgentCollaborationEnabled, childReusePolicy, childIdleTimeoutMinutes, deleteWorktreeAfterMerge, /)
  const incomplete = fromWire(sessionState('S1', true, [], 2, true))
  delete incomplete.config.enabled
  for (const method of ['get', 'set', 'setConfig', 'clear']) {
    const parse = descriptors.find((descriptor) => descriptor.method === method).result.create().parse
    assert.throws(() => parse(incomplete), { name: 'TypeError', message: recordMessage }, method)
  }
  const complete = fromWire(sessionState('S1', true, [], 2, true))
  complete.config.unexpected = true
  const parseGet = descriptors.find(({ method }) => method === 'get').result.create().parse
  assert.throws(() => parseGet(complete), { name: 'TypeError', message: recordMessage })
})

test('global scenario and fallback snapshots stop at capacity without touching trailing getters', () => {
  const withThrowingTail = (items) => {
    const array = [...items]
    Object.defineProperty(array, items.length, {
      enumerable: true,
      configurable: true,
      get() { throw new Error('tail getter must not be read') },
    })
    return array
  }
  // The trap is live: an uncapped read reaches the tail getter and fails loudly.
  const oneEntry = { scenario: 'Only', provider: 'provider', model: 'model' }
  const oneRoute = { provider: 'provider', model: 'model' }
  assert.throws(() => T.scenarioEntriesOf({ scenarioRoutingEntries: withThrowingTail([oneEntry]) }),
    /tail getter must not be read/)
  assert.throws(() => T.createGlobalSnapshot({ workerFallbackRoutes: withThrowingTail([oneRoute]) }),
    /tail getter must not be read/)
  const scenarioTail = withThrowingTail(Array.from({ length: MAX_WORKSPACE_ENTRIES }, (_, index) => ({
    scenario: 'Scenario ' + index, provider: 'provider', model: 'model',
  })))
  assert.equal(scenarioTail.length, MAX_WORKSPACE_ENTRIES + 1)
  const entries = T.scenarioEntriesOf({ scenarioRoutingEntries: scenarioTail })
  assert.equal(entries.length, MAX_WORKSPACE_ENTRIES)
  assert.equal(entries[MAX_WORKSPACE_ENTRIES - 1].scenario, 'Scenario ' + (MAX_WORKSPACE_ENTRIES - 1))
  const routeTail = withThrowingTail(Array.from({ length: MAX_FALLBACK_ROUTES }, (_, index) => ({
    provider: 'provider' + index, model: 'model' + index,
  })))
  assert.equal(routeTail.length, MAX_FALLBACK_ROUTES + 1)
  const snapshot = T.createGlobalSnapshot({ workerFallbackRoutes: routeTail })
  assert.equal(snapshot.workerFallbackRoutes.length, MAX_FALLBACK_ROUTES)
  assert.equal(snapshot.workerFallbackRoutes[MAX_FALLBACK_ROUTES - 1].provider, 'provider' + (MAX_FALLBACK_ROUTES - 1))
})


test('workspace Remote codecs match the backend for normalization and exact fields', () => {
  const client = Object.fromEntries(T.createSessionToolsDescriptors().map((item) => [item.method, item]))
  const server = Object.fromEntries(createSessionToolsDescriptors().map((item) => [item.method, item]))
  const config = (entry) => ({ enabled: true, entries: [entry] })
  const result = (entry) => workspaceState('S1', config(entry))
  const dirty = { scenario: ' a\r\nb\u2028c\u2029d ', provider: ' p ', model: ' m ', reasoningEffort: ' high ' }
  const clean = { scenario: 'abcd', provider: 'p', model: 'm', reasoningEffort: 'high' }
  const failure = { ok: false, error: { code: 'UNAVAILABLE', message: 'Missing workspace' } }
  const invalidEntries = [
    { ...dirty, unknown: true }, { ...dirty, scenario: ' \r\n\u2028\u2029 ' },
    { ...dirty, provider: '   ' }, { ...dirty, model: 1 }, { ...dirty, reasoningEffort: null },
    { scenario: 'valid scenario', model: 'm' }, null,
  ]
  const compare = (clientCodec, serverCodec, valid, invalid) => {
    const parse = clientCodec.create().parse
    const serverParse = serverCodec.create().parse
    for (const [wire, normalized] of valid) {
      assert.deepEqual(plain(parse(fromWire(wire))), normalized)
      assert.deepEqual(serverParse(wire), normalized)
    }
    for (const value of invalid) {
      assert.throws(() => serverParse(value), TypeError)
      assert.throws(() => parse(fromWire(value)), { name: 'TypeError' })
    }
    return parse
  }
  const parseConfig = compare(
    client.setWorkspaceRouting.parameters[1].codec, server.setWorkspaceRouting.parameters[1].codec,
    [[config(dirty), config(clean)],
      [config({ ...dirty, reasoningEffort: '  ' }), config({ scenario: 'abcd', provider: 'p', model: 'm' })],
      ...[64].map((count) => {
        const value = { enabled: true, entries: Array(count).fill(workspaceEntry) }
        return [value, value]
      })],
    [{ enabled: true, entries: Array(65).fill(workspaceEntry) }, { enabled: 1, entries: [] },
      { enabled: true, entries: {} }, { ...config(dirty), unknown: true }, ...invalidEntries.map(config)],
  )
  for (const method of ['getWorkspaceRouting', 'setWorkspaceRouting']) {
    const parseResult = compare(client[method].result, server[method].result,
      [[result(dirty), result(clean)], [failure, failure], [workspaceState('S1'), workspaceState('S1')]],
      [workspaceState(''), { ...result(dirty), fileName: 'AGENTS.md' }, { ...result(dirty), workspaceRoot: 3 },
        { ...result(dirty), available: 'true' }, { ...result(dirty), fileExists: null },
        { ...result(dirty), enabled: 1 }, { ...result(dirty), extra: true }, ...invalidEntries.map(result),
        { ...failure, extra: true }, { ...failure, error: { ...failure.error, extra: true } },
        { ...failure, error: { code: ' ', message: 'message' } },
        { ...failure, error: { code: 'CODE', message: ' ' } }],
    )
    const hiddenField = fromWire(failure)
    Object.defineProperty(hiddenField.error, 'hidden', { value: true })
    assert.throws(() => parseResult(hiddenField), { name: 'TypeError' })
  }
  const parseEntryWith = (alter) => {
    const value = fromWire(config(dirty))
    alter(value.entries[0])
    return parseConfig(value)
  }
  assert.throws(() => parseEntryWith((entry) => Object.setPrototypeOf(entry, {})), { name: 'TypeError' })
  assert.throws(() => parseEntryWith((entry) => { entry[Symbol('extra')] = 1 }), { name: 'TypeError' })
  assert.deepEqual(plain(parseEntryWith((entry) => Object.setPrototypeOf(entry, null))), config(clean))
})

function strictSessionCordis(service, { fiberDisposal = Promise.resolve(), scopeError } = {}) {
  const scope = fakeScope({ initial: { allowedTools: ['delegate'] } })
  const registration = deferredSessionResult()
  const activation = deferredSessionResult()
  const events = []
  const effects = []
  const entries = []
  let dictionaries, bind, disposeScope
  let registered = false
  const ctx = {
    effect: (setup) => effects.push(setup()),
    configForms: { get: () => scope },
    locale: { register: (_ns, translations) => { dictionaries = translations } },
    slots: {
      inject: (_name, callback) => callback(),
      register: (spec, component) => { entries.push({ spec, component }) },
    },
    get(name) {
      assert.ok(name === 'modelDirectories' || name === 'remote:models', name)
    },
    remote: {
      models: { catalog: async () => ({ ok: true, value: { groups: [] } }) },
      async $mount() {
        events.push('mount')
        await registration.promise
        registered = true
        return async () => {
          events.push('unmount')
          registered = false
        }
      },
      get orchestratorSession() {
        events.push('parent guard')
        throw new Error('cannot get property "remote.orchestratorSession" without inject')
      },
    },
    inject(names, callback) {
      assert.deepEqual(plain(names), ['remote:orchestratorSession'])
      assert.equal(registered, true)
      events.push('inject')
      bind = () => callback({
        remote: {
          get orchestratorSession() {
            assert.equal(registered, true)
            if (scopeError) throw scopeError
            events.push('bind')
            return service
          },
        },
        on(event, listener) {
          assert.equal(event, 'dispose')
          disposeScope = listener
        },
      })
      return {
        then: (resolve, reject) => activation.promise.then(resolve, reject),
        async dispose() {
          events.push('dispose inject')
          await fiberDisposal
          disposeScope?.()
          activation.resolve()
          events.push('disposed inject')
        },
      }
    },
  }
  mod.apply(ctx)
  const entry = entries.find((candidate) => candidate.spec.name === 'conversation.input.right')
  assert.equal(entry.spec.name, 'conversation.input.right')
  const props = entry.spec.inject('S1')
  return {
    scope, registration, activation, events,
    sessionRemote: props.sessionRemote,
    bind: () => bind(),
    loseScope: () => disposeScope(),
    dispose: () => effects.find((entry) => typeof entry === 'function')(),
    open(locale) {
      const t = (key) => dictionaries[locale][key]
      const view = mount(entry.component, { ...props, t })
      nodes(view.tree).find((node) => node.type === 'button').props.onClick()
      const panel = mountAllowed(scope, {}, view)
      return { ...panel, close: panel.view.unmount }
    },
  }
}

test('the desktop slot waits for the guarded Cordis injection and writes only to the session', async (context) => {
  const calls = []
  const fiberDisposal = deferredSessionResult()
  let rejectClear = true
  const host = strictSessionCordis({
    async get(id) {
      calls.push(['get', id])
      return { ok: true, value: sessionState(id, false, [], 4) }
    },
    async setConfig(id, config, revision) {
      calls.push(['setConfig', id, plain(config), revision])
      return { ok: true, value: sessionState(id, true, config.allowedTools, 5, true, config) }
    },
    async clear(id, revision) {
      calls.push(['clear', id, revision])
      if (rejectClear) return { ok: false, error: new Error('session clear refused') }
      return { ok: true, value: sessionState(id, false, [], 6) }
    },
  }, { fiberDisposal: fiberDisposal.promise })
  const panel = host.open('en')
  context.after(async () => {
    panel.close()
    host.registration.resolve()
    fiberDisposal.resolve()
    await host.dispose()
  })

  await settleSessionPanel()
  assert.deepEqual(host.events, ['mount'])
  assert.deepEqual(calls, [])
  assert.equal(panel.session().props.disabled, true)
  assert.equal(panel.alert(), undefined)
  host.registration.resolve()
  await settleSessionPanel()
  assert.deepEqual(host.events, ['mount', 'inject'])
  assert.deepEqual(calls, [])
  assert.equal(panel.session().props.disabled, true)
  assert.equal(panel.alert(), undefined)

  host.bind()
  await settleSessionPanel()
  assert.deepEqual(calls, [])
  assert.equal(panel.session().props.disabled, true)
  host.activation.resolve()
  await settleSessionPanel()
  assert.deepEqual(calls, [['get', 'S1']])
  assert.equal(panel.session().props.disabled, false)
  assert.equal(panel.session().props.checked, false)
  assert.equal(panel.alert(), undefined)

  const saving = changeBox(panel.session(), true)
  await saving
  assert.equal(panel.session().props.checked, true)
  await changeBox(panel.session(), false)
  await nodes(panel.picker.tree).find((node) => node.type === T.SessionClearConfirmDialog).props.onConfirm()
  assert.equal(panel.alert(), 'session clear refused')
  assert.equal(panel.session().props.checked, true)
  assert.deepEqual(host.scope.calls, [])
  rejectClear = false
  await changeBox(panel.session(), false)
  await nodes(panel.picker.tree).find((node) => node.type === T.SessionClearConfirmDialog).props.onConfirm()
  assert.equal(panel.alert(), undefined)
  assert.equal(panel.session().props.checked, false)
  assert.deepEqual(calls, [['get', 'S1'], ['setConfig', 'S1', sessionDefaults(['delegate']), 4], ['clear', 'S1', 5], ['clear', 'S1', 5]])
  assert.deepEqual(host.scope.calls, [])

  host.loseScope()
  await assert.rejects(host.sessionRemote.call('get', 'S1'), /Remote is unavailable/)
  const closing = host.dispose()
  assert.equal(host.dispose(), closing)
  await settleSessionPanel()
  assert.deepEqual(host.events, ['mount', 'inject', 'bind', 'dispose inject'])
  fiberDisposal.resolve()
  await closing
  await host.dispose()
  assert.deepEqual(host.events, ['mount', 'inject', 'bind', 'dispose inject', 'disposed inject', 'unmount'])
})

test('the session capsule uses the same switch and accessible labels in both locales', async (context) => {
  const host = strictSessionCordis({ async get(id) { return { ok: true, value: sessionState(id, false) } } })
  host.registration.resolve()
  await settleSessionPanel()
  host.bind()
  host.activation.resolve()
  context.after(host.dispose)
  for (const [locale, label, status] of [
    ['zh', '仅当前会话', '继承全局默认；编辑将修改全局设置。'],
    ['en', 'Only for this session', 'Inherits global defaults; edits change the global settings.'],
  ]) {
    T.resetDetailModeForTest()
    const panel = host.open(locale)
    const container = panel.sessionRow()
    assert.equal(container.type, 'div')
    // Minimal mode keeps the controls and the live loading state, and drops the description.
    const [row, loading, note] = container.kids
    assert.equal(loading.props.role, 'status')
    assert.equal(note, null, 'minimal mode shows no static description')
    assert.equal(row.type, 'div')
    assert.equal(row.props.style.display, 'flex')
    assert.equal(row.props.style.alignItems, 'center')
    assert.equal(row.props.style.justifyContent, 'space-between')
    assert.ok(row.props.style.gap)
    const [title, control, more] = row.kids
    assert.equal(title.type, 'span')
    assert.equal(title.kids[0], label)
    assert.equal(title.kids[1], null, 'minimal mode shows no ? trigger')
    assert.notEqual(row.props.style.flexWrap, 'wrap', 'the More button stays on the first line')
    assert.equal(title.props.style.overflowWrap, 'anywhere')
    assert.equal(more.type, 'button')
    assert.equal(more.kids[0], locale === 'en' ? 'More' : '更多')
    assert.equal(more.props.style.marginInlineStart, 'auto')
    assert.equal(more.props.style.alignSelf, 'flex-start')
    assert.equal(title.props.style.fontWeight, 600)
    assert.notEqual(title.props.style.fontStyle, 'italic')
    assert.equal(control.type, T.EnableSwitch)
    const switchView = mountSwitch(control.props)
    const rendered = switchView.view.tree
    assert.equal(rendered.type, 'label')
    const inlined = { ...container, kids: [{ ...row, kids: [title, rendered] }, loading, note] }
    assert.deepEqual(nodes(inlined).filter((node) => node.type === 'label'), [rendered])
    assert.equal(panel.session().props['aria-label'], label)
    assert.equal(switchView.track().props.style.borderRadius, '999px')
    await settleSessionPanel()
    assert.equal(panel.sessionRow().kids[1], null)

    // Expanded mode brings the description back, one sentence per line.
    T.setDetailMode('expanded')
    const expandedHint = nodes(panel.sessionRow()).find((node) => node.type === T.FormattedHint)
    assert.ok(expandedHint, 'expanded mode shows the description')
    const formatted = mount(T.FormattedHint, expandedHint.props).tree
    assert.equal(formatted.props['data-hint'], 'formatted')
    const lines = nodes(formatted).filter((node) => node.props?.['data-hint-sentence'] !== undefined)
      .map((line) => line.kids[0])
    assert.deepEqual(plain(lines), plain(T.splitHintSentences(status)))
    assert.equal(lines.join('').replace(/\s+/g, ''), status.replace(/\s+/g, ''))
    assert.deepEqual(nodes(formatted).filter((node) => node.props?.['data-hint-sentence'] !== undefined)
      .map((line) => line.props['data-hint-sentence']), ['lead', 'detail'])

    // Tooltip mode replaces the block with a single `?` beside the title.
    T.setDetailMode('tooltip')
    assert.equal(nodes(panel.sessionRow()).some((node) => node.type === T.FormattedHint), false)
    const tooltipNode = nodes(panel.sessionRow()).find((node) => node.type === T.HintTooltip)
    assert.ok(tooltipNode, 'tooltip mode renders the trigger component')
    const tooltip = mount(T.HintTooltip, tooltipNode.props)
    const trigger = nodes(tooltip.tree).find((node) => node.props?.['data-hint-trigger'] === 'true')
    assert.equal(trigger.type, 'button')
    assert.equal(trigger.kids[0], '?')
    assert.equal(trigger.props['aria-label'], label)
    tooltip.unmount()
    T.resetDetailModeForTest()
    panel.close()
  }
})

test('disposing during child injection settles pending requests and ignores a late callback', async () => {
  const host = strictSessionCordis({ get() { assert.fail('disposal must prevent the request') } })
  host.registration.resolve()
  const request = host.sessionRemote.call('get', 'S1')
  await settleSessionPanel()
  assert.deepEqual(host.events, ['mount', 'inject'])
  // The callback has bound the service, but the fork can still be activating at disposal.
  host.bind()
  await host.dispose()
  await assert.rejects(request, /Remote is unavailable/)
  host.bind()
  assert.deepEqual(host.events, ['mount', 'inject', 'bind', 'dispose inject', 'disposed inject', 'unmount'])
})

test('a failed scoped binding reports the error and releases both Cordis handles', async () => {
  const host = strictSessionCordis({}, { scopeError: new Error('scope rejected the service') })
  host.registration.resolve()
  const request = host.sessionRemote.call('get', 'S1')
  await settleSessionPanel()
  host.bind()
  await assert.rejects(request, /scope rejected the service/)
  await settleSessionPanel()
  assert.deepEqual(host.events, ['mount', 'inject', 'dispose inject', 'disposed inject', 'unmount'])
  await host.dispose()
})

test('a failed injection activation reports the error and releases both Cordis handles', async () => {
  const host = strictSessionCordis({})
  host.registration.resolve()
  const request = host.sessionRemote.call('get', 'S1')
  await settleSessionPanel()
  host.activation.reject(new Error('fiber activation failed'))
  await assert.rejects(request, /fiber activation failed/)
  await host.dispose()
  assert.deepEqual(host.events, ['mount', 'inject', 'dispose inject', 'disposed inject', 'unmount'])
})

test('an injection that never calls back times out and releases both Cordis handles', async () => {
  const host = strictSessionCordis({})
  host.registration.resolve()
  const request = host.sessionRemote.call('get', 'S1')
  const timerCount = timers.length
  await settleSessionPanel()
  const [timeout] = timers.slice(timerCount)
  assert.ok(timeout.ms > 0)
  timeout.fn()
  await assert.rejects(request, /Timed out waiting for Session tools Remote injection/)
  await host.dispose()
  assert.deepEqual(host.events, ['mount', 'inject', 'dispose inject', 'disposed inject', 'unmount'])
})

test('disposing during Remote registration still releases the returned asynchronous disposer', async () => {
  const mounted = deferredSessionResult()
  let released = 0
  const remote = T.mountSessionRemote({
    remote: { $mount: () => mounted.promise },
    inject() { assert.fail('disposal must prevent child injection') },
  })
  await Promise.resolve()
  const request = remote.call('get', 'S1')
  const closing = remote.dispose()
  assert.equal(remote.dispose(), closing)
  await assert.rejects(request, /Remote is unavailable/)
  assert.equal(released, 0)
  mounted.resolve(async () => { released += 1 })
  await closing
  assert.equal(released, 1)
})

test('a context without inject can look up the session Remote with get', async () => {
  const calls = []
  const remote = T.mountSessionRemote({
    remote: {
      async $mount() { return async () => {} },
      get orchestratorSession() { assert.fail('ctx.get should supply the service') },
    },
    get(name) {
      calls.push(name)
      return { async get(id) { return { ok: true, value: sessionState(id, false) } } }
    },
  })
  assert.equal((await remote.call('get', 'S1')).sessionId, 'S1')
  assert.deepEqual(calls, ['remote:orchestratorSession'])
  await remote.dispose()
})

test('session snapshots cover all fields and clear requires explicit confirmation', async (test) => {
  const initialEntry = { scenario: 'Global routing', provider: 'global', model: 'worker' }
  const defaults = {
    ...sessionDefaults(['delegate']), workerRoute: { provider: 'global', model: 'worker' },
    scenarioRoutingEnabled: true, scenarioRoutingEntries: [initialEntry], superviseIntervalSeconds: 1200,
    delegateInheritContextEnabled: true,
  }
  const scopes = {
    worker: fakeScope({ initial: { workerReasoningEffort: '' } }),
    official: fakeScope({ initial: { defaultModel: { provider: 'global', model: 'worker' } } }),
    orch: fakeScope({ initial: { allowedTools: ['delegate'], superviseIntervalSeconds: 1200,
      delegateInheritContextEnabled: true,
      scenarioRoutingEnabled: true, scenarioRoutingEntries: [initialEntry] } }),
  }
  Object.defineProperty(scopes, 'main', { get() { assert.fail('main model scope must not be read') } })
  let state = sessionState('A', false, [], 4)
  const calls = []
  const sessionRemote = { async call(method, ...args) {
    calls.push(plain([method, ...args]))
    if (method === 'get') return state
    assert.equal(args.at(-1), state.revision)
    if (method === 'clear') {
      state = sessionState('A', false, [], state.revision + 1)
      return state
    }
    assert.equal(method, 'setConfig')
    const config = { ...state.config, ...plain(args[1]) }
    if (config.allowedTools === null) config.allowedTools = scopes.orch.getSnapshot().value.allowedTools
    state = sessionState('A', true, config.allowedTools, state.revision + 1, true, config)
    return state
  } }
  const picker = mountPicker({ scopes, sessionId: 'A', sessionRemote })
  picker.open()
  const panel = mountAllowed(scopes.orch, {}, picker.view)
  test.after(panel.view.unmount)
  assert.equal(panel.session().props.disabled, true)
  await settleSessionPanel()
  assert.equal(panel.session().props.disabled, false)
  await changeBox(panel.session(), true)
  assert.equal(panel.session().props.checked, true)
  assert.deepEqual(state.config, defaults)
  assert.deepEqual(calls[1], ['setConfig', 'A', defaults, 4])
  assert.equal('mainRoute' in calls[1][2], false)

  const field = (name) => nodes(picker.view.tree).find((node) => node.props?.field === name)
  const worker = () => nodes(picker.view.tree).find((node) => node.type === T.RouteRow)
  const routing = () => nodes(picker.view.tree).find((node) => node.type === T.ScenarioRoutingSection).props.routing
  await field('enabled').props.onChange(false)
  await worker().props.onChange({ provider: 'session', model: 'worker', effort: 'high' })
  await routing().update(routing().rows[0].id, { scenario: 'Session routing', custom: true })
  assert.deepEqual(scopes.orch.calls, [])
  assert.equal(calls.length, 2, 'session edits stay in the shared draft')
  assert.equal(field('enabled').props.checked, false)
  assert.equal(worker().props.route.provider, 'session')
  assert.equal(routing().rows[0].scenario, 'Session routing')
  openBehavior(picker.view)
  const more = mountPickerChild(picker.view, (node) => node.type === T.MoreSettingsPanel)
  test.after(more.unmount)
  const interval = mountPickerChild(more, (node) => node.type === T.SuperviseIntervalField)
  const count = mountPickerChild(more, (node) => node.type === T.SuperviseCountField)
  test.after(interval.unmount)
  test.after(count.unmount)
  for (const [fieldView, value] of [[interval, '1800'], [count, '7']]) {
    const input = () => nodes(fieldView.tree).find((node) => node.type === 'input')
    input().props.onChange({ target: { value } })
    await input().props.onBlur()
  }
  await nodes(count.tree).find((node) => node.type === T.EnableSwitch).props.onChange(true)
  for (const [key, value] of [
    ['worktreeIsolationEnabled', false], [HISTORY_FIELD, false],
    ['peerReadOnlyConsultEnabled', true],
    ['mainAgentCollaborationEnabled', true],
  ]) {
    if (['worktreeIsolationEnabled', 'mainAgentCollaborationEnabled'].includes(key)) panel.more().props.onClick()
    else openBehavior(picker.view)
    await nodes(more.tree).find((node) => node.props?.field === key).props.onChange(value)
    assert.equal(nodes(more.tree).find((node) => node.props?.field === key).props.checked, value)
    assert.equal(calls.length, 2, 'each staged field waits for the shared save')
  }
  assert.equal(scopes.orch.getSnapshot().value.delegateInheritContextEnabled, true)
  openBehavior(picker.view)
  const reuse = mountPickerChild(more, (node) => node.type === T.ReuseSettings)
  test.after(reuse.unmount)
  const policyToggle = () => nodes(reuse.tree).find(node => node.props?.['data-action'] === 'toggle-reuse-policy')
  const radios = () => nodes(reuse.tree).filter(node => node.props?.type === 'radio')
  assert.equal(policyToggle().props['aria-expanded'], false)
  assert.equal(radios().length, 0)
  policyToggle().props.onClick()
  assert.equal(policyToggle().props['aria-expanded'], true)
  assert.equal(policyToggle().kids[1].kids[1].props.style.transform, 'rotate(90deg)')
  assert.equal(radios().length, 3)
  await nodes(reuse.tree).find((node) => node.props?.value === 'strict').props.onChange()
  assert.equal(calls.length, 2, 'the reuse policy joins the same draft')
  assert.equal(state.config.childReusePolicy, 'adaptive')
  policyToggle().props.onClick()
  assert.equal(policyToggle().kids[1].kids[0], 'reuse.strict')
  assert.equal(radios().length, 0)
  assert.equal(scopes.orch.calls.length, 0)
  await nodes(picker.view.tree).find((node) => node.type === T.MoreSettingsPanel).props.onClose()
  console.log('BIGBATCH ' + JSON.stringify(calls[2]))
  assert.equal(calls.length, 3, 'closing the subpanel flushes the whole draft once')
  await changeBox(panel.box('orchestrate'), true)
  const replacement = { ...initialEntry, scenario: 'Updated global routing' }
  scopes.orch.externalSet({ allowedTools: ['compress'], superviseIntervalSeconds: 2400,
    scenarioRoutingEntries: [replacement] })
  assert.equal(routing().rows[0].scenario, 'Session routing')
  await panel.button().props.onClick()
  assert.equal(calls.length, 3, 'the reset is still only staged')
  assert.equal(panel.rows().some((row) => row.props['data-tool'] === 'compress'), false)
  assert.equal(panel.box('delegate').props.checked, true)
  assert.equal(worker().props.route.provider, 'session')
  const confirmNode = () => nodes(picker.view.tree).find((node) => node.type === T.SessionClearConfirmDialog)
  const clearCalls = () => calls.filter(([method]) => method === 'clear')
  const mainOpen = () => nodes(picker.view.tree).some((node) => node.props?.['data-panel'] === 'orchestrator-settings')
  for (const cancel of ['button', 'Escape', 'backdrop', 'outside']) {
    await changeBox(panel.session(), false)
    assert.ok(confirmNode())
    assert.equal(clearCalls().length, 0)
    const dialog = mount(confirmNode().type, confirmNode().props)
    const overlay = dialog.tree.kids[0]
    assert.equal(dialog.tree.props.target, fakeDocument.body)
    assert.equal(overlay.props['data-overlay'], 'session-clear-confirm')
    const alert = nodes(dialog.tree).find((node) => node.props?.role === 'alertdialog')
    assert.equal(alert.props['aria-modal'], true)
    assert.equal(alert.props['aria-label'], 'allowed.sessionClearTitle')
    if (cancel === 'button') {
      nodes(dialog.tree).find((node) => node.props?.['data-action'] === 'cancel-clear-session').props.onClick()
    } else if (cancel === 'Escape') {
      fakeDocument.listeners.filter(({ type }) => type === 'keydown').at(-1).fn({
        key: 'Escape', preventDefault() {}, stopPropagation() {},
      })
    } else if (cancel === 'backdrop') {
      const backdrop = {}
      overlay.props.onClick({ target: backdrop, currentTarget: backdrop })
    } else pointerDown({})
    dialog.unmount()
    assert.equal(confirmNode(), undefined)
    assert.equal(panel.session().props.checked, true)
    assert.equal(clearCalls().length, 0)
    assert.equal(mainOpen(), true)
  }
  await changeBox(panel.session(), false)
  const dialog = mount(confirmNode().type, confirmNode().props)
  await nodes(dialog.tree).find((node) => node.props?.['data-action'] === 'confirm-clear-session').props.onClick()
  dialog.unmount()
  assert.equal(clearCalls().length, 1)
  assert.equal(panel.session().props.checked, false)
  assert.equal(confirmNode(), undefined)
  assert.equal(worker().props.route.provider, 'global')
  assert.equal(routing().rows[0].scenario, 'Updated global routing')
  openBehavior(picker.view)
  assert.equal(nodes(interval.tree).find((node) => node.type === 'input').props.value, '2400')
  assert.equal(nodes(more.tree).find((node) => node.props?.field === HISTORY_FIELD).props.checked, true)
  assert.deepEqual(scopes.orch.calls, [])
  assert.deepEqual(scopes.worker.calls, [])
  assert.equal(calls.some(([method]) => method.endsWith('WorkspaceRouting')), false)
})

test('legacy session history displays off and session patches and reopen refresh stay isolated', async (test) => {
  const scope = fakeScope({ initial: { [HISTORY_FIELD]: true } })
  let state = sessionState('legacy', true, [], 4)
  delete state.config[HISTORY_FIELD]
  const calls = []
  const sessionRemote = { async call(method, id, patch, revision) {
    calls.push(plain([method, id, patch ?? null, revision ?? null]))
    if (method === 'get') return state
    assert.equal(method, 'setConfig')
    assert.equal(revision, state.revision)
    state = sessionState(id, true, [], revision + 1, true, { ...state.config, ...plain(patch) })
    return state
  } }
  const field = mountDelegateHistory(scope, { sessionId: 'legacy', sessionRemote })
  test.after(field.view.unmount)
  await settleSessionPanel()
  assert.equal(field.toggle().props.checked, false)
  assert.equal(field.toggle().props.disabled, false)
  assert.equal(calls.length, 1, 'viewing a legacy value does not persist a migration')
  await field.toggle().props.onChange(true)
  assert.equal(calls.length, 1, 'a history toggle stays staged')
  await field.flush()
  assert.deepEqual(calls.at(-1), ['setConfig', 'legacy', { [HISTORY_FIELD]: true }, 4])
  await field.toggle().props.onChange(false)
  await field.flush()
  assert.deepEqual(calls.at(-1), ['setConfig', 'legacy', { [HISTORY_FIELD]: false }, 5])
  assert.equal(field.toggle().props.checked, false)
  assert.equal(scope.getSnapshot().value.delegateInheritContextEnabled, true)
  assert.deepEqual(scope.calls, [])

  field.close()
  field.panel.picker.tree.kids[0].props.onClick()
  state = sessionState('legacy', true, [], 7, true, { [HISTORY_FIELD]: true })
  field.panel.picker.tree.kids[0].props.onClick()
  await settleSessionPanel()
  openBehavior(field.panel.picker)
  assert.equal(field.toggle().props.checked, true)
  assert.equal(calls.at(-1)[0], 'get')
})

test('failed session history saves remain visible and the enabled option can still be turned off', async (test) => {
  const scope = fakeScope()
  let state = sessionState('A', true, [], 3, true, { [HISTORY_FIELD]: true })
  let reject = true
  const calls = []
  const sessionRemote = { async call(method, id, patch, revision) {
    if (method === 'get') return state
    calls.push(plain([method, id, patch, revision]))
    if (reject) throw new Error('Session history save rejected')
    state = sessionState(id, true, [], revision + 1, true, { ...state.config, ...plain(patch) })
    return state
  } }
  const field = mountDelegateHistory(scope, { sessionId: 'A', sessionRemote })
  test.after(field.view.unmount)
  await settleSessionPanel()
  await field.toggle().props.onChange(false)
  assert.equal(field.toggle().props.checked, false, 'a staged edit previews its attempted value')
  assert.equal(calls.length, 0, 'no immediate session write')
  await field.flush()
  assert.equal(field.toggle().props.checked, false, 'the failed draft stays visible')
  assert.equal(field.alert().kids[0], 'Session history save rejected')
  assert.equal(field.toggle().props.disabled, false)
  reject = false
  await field.toggle().props.onChange(false)
  await field.flush()
  assert.equal(field.toggle().props.checked, false)
  assert.equal(field.alert(), undefined)
  assert.deepEqual(calls, Array(2).fill(['setConfig', 'A', { [HISTORY_FIELD]: false }, 3]))
  assert.deepEqual(scope.calls, [])
})

test('the Dispatch switch displays the last confirmed session value while writes are pending', async (t) => {
  const snapshot = deferredSessionResult()
  const field = deferredSessionResult()
  const global = fakeScope()
  const calls = []
  const panel = mountAllowed(global, { sessionId: 'blank-A', sessionRemote: {
    async call(method, id, patch, revision) {
      if (method === 'get') return sessionState(id, false, [], 1)
      calls.push({ method, id, patch: plain(patch), revision })
      return calls.length === 1 ? snapshot.promise : field.promise
    },
  } })
  t.after(panel.view.unmount)
  const dispatch = () => nodes(panel.picker.tree).find((node) => node.props?.field === 'enabled').props
  await settleSessionPanel()
  const enabling = changeBox(panel.session(), true)
  await settleSessionPanel()
  assert.equal(panel.session().props.checked, false)
  assert.equal(dispatch().disabled, true)
  snapshot.resolve(sessionState('blank-A', true, [], 2, true, calls[0].patch))
  await enabling
  assert.equal(panel.session().props.checked, true)
  const disabling = dispatch().onChange(false)
  assert.equal(dispatch().checked, false, 'the staged draft previews the switch')
  assert.equal(dispatch().disabled, false)
  assert.equal(calls.length, 1, 'staging the switch does not write')
  await panel.flush()
  panel.picker.tree.kids[0].props.onClick()
  await settleSessionPanel()
  assert.deepEqual(calls[1], { method: 'setConfig', id: 'blank-A', patch: { enabled: false }, revision: 2 })
  assert.equal(dispatch().checked, false)
  assert.equal(dispatch().disabled, true)
  field.resolve(sessionState('blank-A', true, [], 3, true, { ...calls[0].patch, enabled: false }))
  await settleSessionPanel()
  assert.equal(dispatch().checked, false)
  assert.equal(dispatch().disabled, false)
  assert.deepEqual(global.calls, [])
})

test('unavailable session storage disables the session switch and preserves explicit global editing', async () => {
  const reject = new Error('session query failed')
  const mountFailure = T.mountSessionRemote({ remote: { $mount: async () => { throw new Error('mount refused') } } })
  for (const [sessionId, sessionRemote, message] of [
    ['', mountFailure, 'allowed.sessionMissing'],
    ['A', mountFailure, 'mount refused'],
    ['A', { call: async () => { throw reject } }, 'session query failed'],
    ['A', { call: async () => sessionState('A', false, [], 0, false) }, 'allowed.sessionStorage'],
  ]) {
    const scope = fakeScope()
    const panel = mountAllowed(scope, { sessionId, sessionRemote })
    await settleSessionPanel()
    assert.equal(panel.alert(), message)
    assert.equal(panel.session().props.disabled, true)
    assert.equal(panel.box('delegate').props.disabled, false)
    await changeBox(panel.session(), true)
    assert.equal(panel.session().props.checked, false)
    assert.deepEqual(scope.calls, [])
    await changeBox(panel.box('delegate'), false)
    assert.equal(scope.calls.length, 0, 'a session-unavailable doc still stages locally')
    await panel.flush()
    assert.equal(scope.calls.length, 1)
    panel.view.unmount()
  }
})

test('a failed session edit stays local, and a failed global mutate is reported', async () => {
  const scope = fakeScope()
  scope.mutate = async () => false
  const sessionRemote = { async call(method, id) {
    if (method === 'get') return sessionState(id, id === 'A', ['delegate'], 3)
    throw { code: 'STORAGE_WRITE_FAILED', message: 'disk refused' }
  } }
  const panel = mountAllowed(scope, { sessionId: 'A', sessionRemote })
  await settleSessionPanel()
  await changeBox(panel.box('delegate'), false)
  assert.equal(panel.alert(), undefined, 'the edit is only a draft yet')
  assert.equal(panel.box('delegate').props.checked, false, 'the draft previews the change')
  await panel.flush()
  assert.equal(panel.alert(), 'disk refused')
  panel.view.update({ sessionId: 'B' })
  panel.picker.tree.kids[0].props.onClick()
  await settleSessionPanel()
  assert.equal(panel.alert(), undefined)
  assert.equal(panel.box('delegate').props.checked, true)
  await changeBox(panel.box('delegate'), false)
  assert.equal(panel.box('delegate').props.checked, false)
  await panel.flush()
  assert.equal(panel.alert(), 'route.saveFailed')
})

test('late reads and writes cannot overwrite the new session loading, state or error', async () => {
  const slowA = deferredSessionResult()
  const slowBWrite = deferredSessionResult()
  const calls = []
  const sessionRemote = { async call(method, id) {
    calls.push([method, id])
    if (method === 'setConfig' && id === 'B') return slowBWrite.promise
    if (id === 'A') return slowA.promise
    if (id === 'B') return sessionState(id, true, ['compress'], 2)
    throw new Error('C unavailable')
  } }
  const scope = fakeScope()
  const panel = mountAllowed(scope, { sessionId: 'A', sessionRemote })
  await settleSessionPanel()
  panel.view.update({ sessionId: 'B' })
  await settleSessionPanel()
  assert.equal(panel.box('delegate').props.checked, false)
  assert.equal(panel.box('compress').props.checked, true)
  slowA.resolve(sessionState('A', true, ['delegate'], 9))
  await settleSessionPanel()
  assert.equal(panel.box('delegate').props.checked, false)
  changeBox(panel.box('compress'), false)
  assert.equal(panel.rows().some((row) => row.props['data-tool'] === 'compress'), false, 'the draft preview removes the extra allowed tool')
  await panel.flush()
  assert.deepEqual(calls[2], ['setConfig', 'B'])
  panel.view.update({ sessionId: 'C' })
  panel.picker.tree.kids[0].props.onClick()
  await settleSessionPanel()
  slowBWrite.reject(new Error('stale B error'))
  await settleSessionPanel()
  assert.equal(panel.alert(), 'C unavailable')
  assert.equal(panel.session().props.disabled, true)
  assert.deepEqual(calls, [
    ['get', 'A'], ['get', 'B'], ['setConfig', 'B'], ['get', 'C'],
  ])
  assert.deepEqual(scope.calls, [])
})

test('the main body portal keeps dispatch fields left and orders the right column by scope, heading and list', (t) => {
  T.resetDetailModeForTest()
  const panel = mountAllowed(fakeScope())
  t.after(panel.view.unmount)
  const portal = nodes(panel.picker.tree).find((node) => node.type === 'portal')
  assert.equal(portal.props.target, fakeDocument.body)
  const dialog = portal.kids[0]
  assert.equal(dialog.props['data-panel'], 'orchestrator-settings')
  const [left, right] = dialog.kids
  assert.equal(dialog.kids.length, 2)
  assert.match(left.props.style.borderRight, /^1px solid/)
  assert.equal(right.type, T.AllowedToolsPanel)
  assert.equal(nodes(left).find((node) => node.props?.field === 'enabled').props.label, 'route.enable')
  const routes = nodes(left).filter((node) => node.type === T.RouteRow)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].props.label, 'route.worker')
  assert.equal(routes[0].props.inline, true)
  const section = nodes(left).find((node) => node.type === T.ScenarioRoutingSection)
  const supervise = nodes(left).find((node) => node.props?.['data-section'] === 'subagent-behavior')
  assert.ok(left.kids.indexOf(routes[0]) < left.kids.indexOf(section))
  assert.ok(left.kids.indexOf(section) < left.kids.indexOf(supervise))
  assert.equal(left.kids.filter((node) => node?.props?.role === 'separator').length, 3)
  // The bottom of the left column: separator, the mode-dependent note, then the shared toggle.
  assert.equal(left.kids.at(-3)?.props?.role, 'separator')
  assert.equal(left.kids.at(-2), null, 'minimal mode drops the routing note')
  assert.equal(left.kids.at(-1).type, T.DetailModeToggle)
  // The same note reaches the worker row, where tooltip mode floats it beside the title.
  assert.equal(routes[0].props.hint, 'route.note')
  assert.equal(supervise.type, 'button')
  assert.equal(left.kids[left.kids.indexOf(supervise) - 1].kids[0], 'behavior.title')
  assert.equal(supervise.props.style.width, '100%')
  openBehavior(panel.picker)
  const behavior = mountPickerChild(panel.picker, (node) => node.type === T.MoreSettingsPanel)
  t.after(behavior.unmount)
  assert.equal(behavior.tree.kids[0].kids[0].props['data-panel'], 'subagent-behavior')
  const rows = behavior.tree.kids[0].kids[0].kids
  assert.equal(rows[1].props.role, 'separator')
  const fields = nodes(behavior.tree).filter(node => [T.ReuseSettings, T.SuperviseIntervalField, T.SuperviseCountField, T.SuperviseReasoningField].includes(node.type))
  assert.deepEqual(fields.map(node => node.type), [T.ReuseSettings, T.SuperviseIntervalField, T.SuperviseCountField, T.SuperviseReasoningField])
  assert.deepEqual(nodes(behavior.tree).flatMap((node) => node.props?.field ?? []),
    ['delegateInheritContextEnabled', 'peerReadOnlyConsultEnabled'])
  for (const component of [T.SuperviseIntervalField, T.SuperviseCountField, T.SuperviseReasoningField]) {
    const field = mountPickerChild(behavior, (node) => node.type === component)
    t.after(field.unmount)
    assert.equal(field.tree.props.style.minWidth, 0)
  }
  const [session, separator, heading, origins, list] = panel.view.tree.kids
  assert.equal(origins.props['data-action'], 'tool-origins')
  assert.equal(session.props['data-scope'], 'session-tools')
  assert.ok(nodes(session).includes(panel.more()))
  assert.equal(separator.props.role, 'separator')
  assert.equal(heading.kids[0].kids[0], 'allowed.title')
  assert.equal(heading.kids[1].kids[0], 'allowed.reset')
  assert.equal(list.kids[0], panel.search())
  assert.equal(list.kids[1].props.role, 'group')
})

test('cache results are bilingual, keyboard accessible and never write settings', (t) => {
  const dictionaries = workspaceTranslations(t)
  t.after(() => T.resetDetailModeForTest())
  for (const dictionary of [dictionaries.zh, dictionaries.en]) {
    for (const mode of ['minimal', 'tooltip', 'expanded']) {
      T.resetDetailModeForTest(mode)
      const view = mount(T.MoreSettingsPanel, {
        behavior: true, config: { childIdleTimeoutMinutes: 0 }, editable: false,
        t: key => dictionary[key], saveField: () => assert.fail('guide must be read-only'),
      })
      t.after(view.unmount)
      const dialog = () => view.tree.kids[0].kids[0]
      const toggle = () => nodes(dialog()).find(node => node.props?.['data-action'] === 'toggle-guide')
      assert.equal(toggle().kids[0], dictionary['guide.title'])
      assert.equal(toggle().props['aria-expanded'], false)
      assert.equal(dialog().kids[0].kids.at(-2), toggle())
      toggle().props.onClick()
      assert.equal(toggle().props['aria-expanded'], true)
      assert.equal(dialog().kids.at(-1).props.style.display, 'none')
      const guide = mountPickerChild(view, node => node.type?.name === 'CacheResults')
      t.after(guide.unmount)
      assert.equal(guide.tree.props.tabIndex, 0)
      assert.equal(guide.tree.props.style.overflowY, 'auto')
      const text = nodes(guide.tree).flatMap(node => node.kids).filter(kid => typeof kid === 'string')
      const tables = nodes(guide.tree).filter(node => node.type === 'table')
      assert.equal(tables.length, 1)
      const rows = nodes(tables[0]).filter(node => node.type === 'tr')
      const zh = dictionary === dictionaries.zh
      assert.equal(dictionary['guide.title'], zh ? '缓存实测' : 'Cache results')
      assert.equal(toggle().kids[0], dictionary['guide.close'])
      assert.equal(text[0], dictionary['guide.source'])
      assert.match(text[0], zh ? /中转站.*「优惠」组\(不降智\).*脱敏/ : /anonymized.*relay.*优惠.*discount/)
      assert.doesNotMatch(text.join(' '), /推荐说明|推荐值|Recommendations|Suggested/)
      assert.doesNotMatch(dictionary['reuse.ttl'] + dictionary['reuse.hint'], /不探测|does not detect/)
      assert.match(dictionary['guide.history'], zh ? /5 个.*14\.4 万/ : /Five.*144,000/)
      assert.deepEqual(rows.slice(1).map(row => row.kids.map(cell => cell.kids[0])), [
        [dictionary['guide.short'], '219', '84.40%'],
        [dictionary['guide.long'], '7', '0.56%'],
      ])
      assert.match(dictionary['guide.caveat'], zh ? /处理时间.*闲置.*7 次.*无法.*TTL/ : /processing time.*idle time.*7 requests.*too few.*TTL/)
      assert.match(dictionary['guide.timeout'], zh ? /归档时限.*TTL.*账单/ : /TTL.*archive timeout.*billing/)
      let previous = 0
      for (const key of ['sample', 'history', 'gap', 'caveat', 'timeout']) {
        const index = text.indexOf(dictionary[`guide.${key}`])
        assert.ok(index > previous, key)
        previous = index
      }
      assert.doesNotMatch(text.join(' '), /1,053|88\.75%|79\.28%|61\.67%/)
      assert.match(text[0], zh
        ? /主代理使用 Astra（xhigh），子代理均使用 Astra（low）。测试期间，主代理多次复用同一批子代理。$/
        : /Astra \(xhigh\).*Astra \(low\).*same subagents.*repeated/)
      assert.equal(text.at(-1), dictionary['guide.timeout'])
      let focused = false
      const controls = [{ focus: () => { focused = true } }, {}, guide.tree]
      dialog().props.onKeyDown({ key: 'Tab', target: guide.tree, currentTarget: { querySelectorAll: () => controls }, preventDefault() {} })
      assert.ok(focused)
      toggle().props.onClick()
      assert.equal(dialog().kids.at(-1).props.style.display, 'contents')
      assert.equal(nodes(dialog()).find(node => node.type === T.ReuseSettings).props.config.childIdleTimeoutMinutes, 0)
    }
  }
})

test('more settings has a centered body portal and dismisses independently by Escape and backdrop', (t) => {
  const panel = mountAllowed(fakeScope())
  t.after(panel.view.unmount)
  const main = () => nodes(panel.picker.tree).find((node) => node.props?.['data-panel'] === 'orchestrator-settings')
  const more = () => nodes(panel.picker.tree).find((node) => node.type === T.MoreSettingsPanel)
  assert.equal(more(), undefined)
  panel.more().props.onClick()
  assert.equal(panel.more().props['aria-expanded'], true)
  const sub = mount(more().type, more().props)
  t.after(sub.unmount)
  const overlay = sub.tree.kids[0]
  const dialog = overlay.kids[0]
  assert.equal(sub.tree.props.target, fakeDocument.body)
  assert.equal(overlay.props.style, T.moreOverlayStyle)
  assert.equal(dialog.props['data-panel'], 'more-settings')
  assert.equal(nodes(dialog).some(node => node.props?.['data-action'] === 'toggle-guide'), false)
  assert.equal(dialog.props['aria-modal'], true)
  assert.equal(dialog.props.style.width, 'min(100%, 400px)')
  assert.equal(nodes(dialog).some((node) => node.type === T.ScenarioRoutingSection), false)
  assert.deepEqual(nodes(dialog).flatMap((node) => node.props?.field ?? []), [
    'mainAgentCollaborationEnabled',
    'worktreeIsolationEnabled',
    'deleteWorktreeAfterMerge',
    'immediateConfigApply',
  ])
  const backdrop = {}
  overlay.props.onClick({ target: {}, currentTarget: backdrop })
  assert.ok(more())
  let consumed = 0
  const keydown = fakeDocument.listeners.filter(({ type }) => type === 'keydown').at(-1)
  keydown.fn({ key: 'Escape', preventDefault() { consumed++ }, stopPropagation() { consumed++ } })
  assert.equal(consumed, 2)
  assert.equal(more(), undefined)
  assert.ok(main())
  panel.more().props.onClick()
  const reopened = mount(more().type, more().props)
  t.after(reopened.unmount)
  reopened.tree.kids[0].props.onClick({ target: backdrop, currentTarget: backdrop })
  assert.equal(more(), undefined)
  assert.ok(main())
  assert.equal(panel.more().props['aria-expanded'], false)
})


// ---- Global and session scenario model routing ---------------------------------------------------

/** Global configuration fixture: workspace Remote methods are forbidden in the UI. */
function fakeScenarioRemote(initial = {}) {
  const scope = fakeScope({ initial: {
    scenarioRoutingEnabled: initial.enabled === true, scenarioRoutingEntries: initial.entries ?? [],
  } })
  return {
    scope,
    get calls() {
      return scope.calls.map(({ ops }) => ['mutate', 'orch', Object.fromEntries(ops.map(({ path, value }) => [
        path[0] === 'scenarioRoutingEnabled' ? 'enabled' : 'entries', plain(value),
      ]))])
    },
    async call(method, id) {
      assert.equal(method, 'get', 'scenario UI must not call workspace routing Remotes')
      return sessionState(id, false)
    },
  }
}

const workspaceGroups = [{
  id: 'provider',
  models: [
    { id: 'worker', name: 'Default worker' },
    { id: 'alternate', name: 'Alternate', reasoning: { efforts: ['low', 'high'] } },
  ],
}]

function mountScenarioSettings(test, props = {}) {
  const picker = mountPicker({
    scopes: {
      official: fakeScope({ initial: { defaultModel: { provider: 'provider', model: 'worker' } } }),
      worker: fakeScope({ initial: { workerReasoningEffort: '' } }),
      orch: props.sessionRemote?.scope ?? fakeScope(),
    },
    loadCatalog: async () => ({ ok: true, value: { groups: workspaceGroups } }),
    ...props,
  })
  test.after(picker.view.unmount)
  picker.open()
  const section = mountPickerChild(picker.view, (node) => node.type === T.ScenarioRoutingSection)
  test.after(section.unmount)
  const all = () => nodes(section.tree)
  const mainNode = () => nodes(picker.view.tree).find((node) => node.props?.['data-panel'] === 'orchestrator-settings')
  const summary = () => all().find((node) => node.props?.['data-action'] === 'scenario-routing-manage')
  const modalNode = () => nodes(picker.view.tree).find((node) => node.type === T.ScenarioRoutingModal)
  let modalView = null
  const openModal = () => {
    const wasClosed = !modalNode()
    if (wasClosed) {
      if (modalView) {
        modalView.unmount()
        modalView = null
      }
      summary().props.onClick()
    }
    if (!modalView) {
      modalView = mountPickerChild(picker.view, (node) => node.type === T.ScenarioRoutingModal)
      test.after(() => { if (modalView) modalView.unmount() })
    }
    const mall = () => nodes(modalView.tree)
    return {
      view: modalView,
      all: mall,
      overlay: () => modalView.tree.kids[0],
      dialog: () => mall().find((node) => node.props?.['data-panel'] === 'scenario-routing'),
      items: () => mall().filter((node) => node.props?.['data-row'] === 'scenario-routing-item'),
      switches: () => mall().filter(node => node.props?.field === 'scenarioEnabled'),
      defaults: () => mall().find(node => node.props?.['data-row'] === 'default-fallback'),
      add: () => mall().find((node) => node.props?.['data-row'] === 'scenario-routing-virtual'),
      quickChip: (id) => mall().find((node) => node.props?.['data-action'] === 'quick-add-preset' && node.props?.['data-preset-id'] === id),
      editor: () => mall().find((node) => node.props?.['data-section'] === 'scenario-editor'),
      segment: (kind) => mall().find((node) => node.props?.['data-segment'] === kind),
      presetChip: (id) => mall().find((node) => node.props?.['data-preset-choice'] === id),
      customInput: () => mall().find((node) => node.props?.['data-custom-scenario'] === 'true'),
      // The effort control is a CustomSelect component node, which carries `dataField`.
      effortSelect: () => mall().find((node) => node.props?.['data-field'] === 'scenario-effort' ||
        node.props?.dataField === 'scenario-effort'),
      presetSelect: () => mall().find((node) => node.props?.['data-field'] === 'scenario-agent-preset'),
      deleteButton: () => mall().find((node) => node.props?.['data-action'] === 'delete-scenario'),
      doneButton: () => mall().find((node) => node.props?.['data-action'] === 'scenario-routing-done'),
      closeButton: () => mall().find((node) => node.props?.['data-action'] === 'scenario-routing-close'),
      preview: () => mall().find((node) => node.props?.['data-preview'] === 'scenario-prompt-row'),
      forkNotice: () => mall().find((node) => node.props?.['data-notice'] === 'scenario-preset-fork'),
      validation: (kind) => mall().find((node) => node.props?.['data-validation'] === kind),
      status: (role) => mall().find((node) => node.props?.role === role)?.kids[0],
    }
  }
  return {
    picker, section, mainNode, summary, modalNode, openModal,
    dialog: mainNode,
    toggle: () => all().find((node) => node.props?.field === 'scenarioRoutingEnabled'),
    status: (role) => all().find((node) => node.props?.role === role)?.kids[0],
  }
}

function workspaceTranslations(test) {
  const cleanups = []
  let dictionaries
  mod.apply({
    effect: (setup) => cleanups.push(setup()),
    locale: { register: (_namespace, value) => { dictionaries = value } },
    slots: { inject() {} },
    configForms: { get: () => fakeScope() },
    remote: { $mount: async () => () => {}, orchestratorSession: {} },
  })
  test.after(async () => {
    for (const cleanup of cleanups) if (typeof cleanup === 'function') await cleanup()
  })
  return dictionaries
}

const rowControl = (row, type) => nodes(row).find((node) => node.type === type)
const scenarioTrigger = (tree) => nodes(tree).find((node) => node.props?.['aria-haspopup'] === 'listbox')
const scenarioList = (tree) => nodes(tree).find((node) => node.props?.role === 'listbox')
const scenarioOption = (tree, value) => nodes(scenarioList(tree)).find((node) => (
  node.props?.role === 'option' && node.props['data-value'] === value
))
const HOVER_SCENARIO_TEXT = 'Project refactoring, planning & architecture design'

/** Mount a measured scenario picker with a manually advanced, cancellation-aware clock. */
function mountScenarioHover(test, { left = 100, viewportWidth = 1024 } = {}) {
  const timerStart = timers.length
  const previousWidth = fakeWindow.innerWidth
  fakeWindow.innerWidth = viewportWidth
  const rect = { top: 100, bottom: 128, left, right: left + 180, width: 180, height: 28 }
  const optionRect = { ...rect, top: 132, bottom: 160 }
  const triggerNode = { getBoundingClientRect: () => rect }
  const triggerLabelNode = { scrollWidth: 420, clientWidth: 140 }
  const optionNode = {
    scrollWidth: 420, clientWidth: 180, getBoundingClientRect: () => optionRect,
  }
  const view = mount(T.ScenarioPicker, {
    presets: [{ id: 'refactor', label: HOVER_SCENARIO_TEXT }],
    selected: 'refactor', disabled: false, onChange() {}, listRef: { current: null }, t,
  })
  const trigger = () => scenarioTrigger(view.tree)
  const list = () => scenarioList(view.tree)
  const option = () => scenarioOption(view.tree, 'refactor')
  const tooltip = () => nodes(view.tree).find((node) => node.props?.role === 'tooltip')
  trigger().props.ref.current = triggerNode
  trigger().kids[0].props.ref.current = triggerLabelNode
  const open = () => {
    trigger().props.onClick()
    option().props.ref(optionNode)
  }
  const advance = (milliseconds) => {
    for (const timer of timers.slice(timerStart)) {
      if (timer.cancelled || timer.fired) continue
      timer.elapsed += milliseconds
      if (timer.elapsed < timer.ms) continue
      timer.fired = true
      timer.fn()
    }
  }
  test.after(() => {
    view.unmount()
    if (previousWidth === undefined) delete fakeWindow.innerWidth
    else fakeWindow.innerWidth = previousWidth
  })
  return { view, trigger, list, option, tooltip, open, advance, rect, optionRect, triggerLabelNode, optionNode }
}

function pickScenario(row, value) {
  const control = rowControl(row, T.ScenarioPicker)
  const view = mount(control.type, control.props)
  try {
    scenarioTrigger(view.tree).props.onClick()
    return scenarioOption(view.tree, value).props.onClick()
  } finally {
    view.unmount()
  }
}

function mountCustomScenario(panel, row, test) {
  const view = mountPickerChild(panel.section, (node) => node === rowControl(row(), T.CustomScenarioInput))
  test.after(view.unmount)
  return () => rowControl(view.tree, 'textarea')
}

const editScenario = (field, value) => field().props.onChange({ target: { value } })
const lastScenarioWrite = (remote) => remote.calls.at(-1)[2]

async function closeAndReopenScenario(panel) {
  await panel.openModal().doneButton().props.onClick()
  await settleSessionPanel()
  return panel.openModal()
}

async function seedScenario(panel) {
  const modal = panel.openModal()
  modal.quickChip('batch').props.onClick()
  await settleSessionPanel()
  await modal.doneButton().props.onClick()
  await settleSessionPanel()
}

test('scenario settings render compact summary bar and master-detail modal with bilingual instructions', async (test) => {
  const dictionaries = workspaceTranslations(test)
  const labels = (locale) => plain(T.workspacePresets((key) => dictionaries[locale][key])).map(({ label }) => label)
  assert.deepEqual(labels('zh'), [
    '便宜批量处理情形', '项目重构规划与架构设计情形', '复杂代码调试情形',
    '文档与文案撰写情形', '轻量只读检索情形', '测试与验收情形',
  ])
  assert.deepEqual(labels('en'), [
    'Cheap batch processing', 'Project refactoring, planning & architecture design', 'Complex debugging & root-cause analysis',
    'Documentation & writing', 'Lightweight read-only research', 'Testing & acceptance verification',
  ])
  const remote = fakeScenarioRemote()
  const panel = mountScenarioSettings(test, { sessionRemote: remote, t: (key) => dictionaries.zh[key] })
  assert.equal(panel.status('alert'), undefined)
  assert.equal(panel.toggle(), undefined)
  await settleSessionPanel()
  assert.deepEqual(remote.calls, [])
  assert.equal(panel.section.tree.props['data-section'], 'scenario-model-routing')
  assert.ok(nodes(panel.section.tree).some(node => node.kids?.includes('情形路由 & 回退路由')))
  assert.ok(nodes(panel.summary()).some(node => node.kids?.includes('未启用情形路由；全部子代理将走默认路由')))
  assert.equal(panel.dialog().props.style.width, 'min(734px, calc(100vw - 16px))')
  assert.equal(panel.summary().props['data-enabled'], 'false')
  assert.ok(panel.summary().props.style.opacity < 1)
  await seedScenario(panel)
  assert.equal(panel.dialog().props.style.width, 'min(734px, calc(100vw - 16px))')
  assert.equal(panel.summary().props['data-enabled'], 'true')
  assert.equal(panel.summary().props.style.opacity, 1)
  const summaryText = nodes(panel.summary()).find((node) => node.props?.['data-summary-text'] === 'true').kids[0]
  assert.equal(summaryText, 'Default worker')
  assert.equal(nodes(panel.summary()).find(node => node.props?.['data-row'] === 'scenario-summary').props.title,
    'Default worker · 模型默认 · 批量处理')
  assert.deepEqual(lastScenarioWrite(remote), {
    enabled: true, entries: [{ enabled: true, scenario: '便宜批量处理情形', provider: 'provider', model: 'worker' }],
  })
  const modal = panel.openModal()
  assert.equal(modal.dialog().props['aria-modal'], true)
  assert.equal(modal.dialog().props.style.width, 'min(820px, calc(100vw - 32px))')
  assert.equal(modal.items().length, 1)
  assert.equal(modal.segment('preset').props['aria-pressed'], true)
  assert.equal(modal.presetChip('batch').props['aria-pressed'], true)
  assert.equal(modal.add().type, 'button')
  assert.equal(modal.add().props.style.borderStyle, 'dashed')
  assert.equal(modal.add().kids[0].props['data-icon'], 'circled-plus')
  assert.equal(modal.add().kids[0].props.style.borderRadius, '50%')
  assert.equal(modal.add().kids[0].kids[0], '+')
  assert.equal(modal.add().kids[1], '添加适用情形…')
})

test('scenario header refreshes stale CSS and derives localized preset tags without saving them', async (test) => {
  const dictionaries = workspaceTranslations(test)
  const stale = { textContent: '/* before the scenario header */' }
  Object.assign(fakeDocument, {
    head: {}, createElement: () => ({}),
    getElementById: id => id === T.MOTION_STYLE_ID ? stale : null,
  })
  test.after(() => {
    delete fakeDocument.head
    delete fakeDocument.createElement
    delete fakeDocument.getElementById
  })
  const entry = { enabled: true, provider: 'provider', model: 'worker', scenario: 'Cheap batch processing' }
  const remote = fakeScenarioRemote({ enabled: true, entries: [entry] })
  const panel = mountScenarioSettings(test, { sessionRemote: remote, t: key => dictionaries.zh[key] })
  await settleSessionPanel()
  const modal = panel.openModal()
  const tag = () => modal.all().find(node => node.props?.['data-field'] === 'scenario-label')
  assert.equal(stale.textContent, T.MOTION_CSS)
  assert.equal(tag().props.readOnly, true)
  assert.equal(tag().props.value, '批量处理')
  assert.equal(tag().props.onBlur, undefined)
  assert.equal(modal.preview(), undefined)
  assert.equal(modal.all().some(node => node.kids?.[0] === '已保存情形'), false)
  assert.equal(modal.editor().kids[0].props.style.gridTemplateColumns, 'minmax(0, 1fr) min(22%, 104px)')
  for (const [id, expected] of Object.entries({ refactor: '重构规划', debug: '代码调试', writing: '文档撰写',
    research: '只读检索', verification: '测试验收' })) {
    await modal.presetChip(id).props.onClick()
    assert.equal(tag().props.value, expected)
    assert.equal(modal.items()[0].kids[0], dictionaries.zh['scenarioRouting.preset.' + id])
    await closeAndReopenScenario(panel)
    assert.deepEqual(lastScenarioWrite(remote).entries, [{ ...entry, scenario: dictionaries.zh['scenarioRouting.preset.' + id] }])
  }
  await modal.segment('custom').props.onClick()
  assert.equal(tag().props.readOnly, false)
  assert.equal(tag().props.value, '')
  assert.equal(modal.all().some(node => node.kids?.[0] === '已保存情形'), true)
  assert.equal(modal.all().some(node => node.kids?.[0] === '应用情形'), true)
})

test('presets, custom blur and Ctrl+Enter, model choices, and reasoning effort persist complete rows in modal', async (test) => {
  const remote = fakeScenarioRemote()
  const panel = mountScenarioSettings(test, { sessionRemote: remote })
  await settleSessionPanel()
  await seedScenario(panel)
  let modal = panel.openModal()
  await modal.presetChip('debug').props.onClick()
  modal = await closeAndReopenScenario(panel)
  assert.equal(lastScenarioWrite(remote).entries[0].scenario, 'scenarioRouting.preset.debug')
  await modal.segment('custom').props.onClick()
  modal = await closeAndReopenScenario(panel)
  assert.deepEqual(lastScenarioWrite(remote), { enabled: false, entries: [] })
  assert.equal(modal.validation('scenario').kids[0], 'scenarioRouting.customRequired')
  const callCount = remote.calls.length
  modal.customInput().props.onChange({ target: { value: '  Diagnose\nregressions  ' } })
  assert.equal(remote.calls.length, callCount)
  await modal.customInput().props.onBlur()
  modal = await closeAndReopenScenario(panel)
  assert.equal(lastScenarioWrite(remote).entries[0].scenario, 'Diagnose regressions')
  modal.customInput().props.onChange({ target: { value: 'Review regressions' } })
  let intercepted = false
  await modal.customInput().props.onKeyDown({ key: 'Enter', ctrlKey: true, preventDefault() { intercepted = true } })
  assert.equal(intercepted, true)
  const model = mountPickerChild(modal.view, (node) => node.type === T.RouteRow)
  test.after(model.unmount)
  const trigger = () => nodes(model.tree).find((node) => node.props?.['aria-haspopup'] === 'listbox')
  assert.equal(trigger().props['aria-label'], 'scenarioRouting.model')
  assert.equal(model.tree.kids[0], null)
  trigger().props.onClick()
  const alternative = nodes(model.tree).find((node) => node.props?.role === 'option' && node.kids[0] === 'Alternate')
  alternative.props.onClick()
  await settleSessionPanel()
  modal = await closeAndReopenScenario(panel)
  assert.deepEqual(lastScenarioWrite(remote).entries, [
    { enabled: true, scenario: 'Review regressions', provider: 'provider', model: 'alternate' },
  ])
  // The effort control is the shared CustomSelect, whose onChange takes the chosen value.
  await modal.effortSelect().props.onChange('high')
  modal = await closeAndReopenScenario(panel)
  assert.deepEqual(lastScenarioWrite(remote).entries, [
    { enabled: true, scenario: 'Review regressions', provider: 'provider', model: 'alternate', reasoningEffort: 'high' },
  ])
})

function mockScenarioLibrary(test) {
  const original = clientRuntime.localStorage
  const data = new Map()
  clientRuntime.localStorage = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  }
  test.after(() => {
    if (original === undefined) delete clientRuntime.localStorage
    else clientRuntime.localStorage = original
  })
  return data
}

test('saved scenarios only transfer description and label to the current route', async (test) => {
  const data = mockScenarioLibrary(test)
  const entry = { enabled: true, scenario: 'Only verify the result', provider: 'provider', model: 'worker',
    reasoningEffort: 'high', agentPreset: 'worker-ptc' }
  const target = { enabled: true, scenario: 'Another task', scenarioLabel: 'Old', provider: 'provider', model: 'alternate',
    reasoningEffort: 'low', agentPreset: '__inherit__' }
  const remote = fakeScenarioRemote({ enabled: true, entries: [entry, target] })
  const panel = mountScenarioSettings(test, { sessionRemote: remote })
  await settleSessionPanel()
  let modal = panel.openModal()
  const action = name => modal.all().find(node => node.props?.['data-action'] === name)
  const label = () => modal.all().find(node => node.props?.['data-field'] === 'scenario-label')
  label().props.onChange({ target: { value: 'QA' } })
  await label().props.onBlur()
  await closeAndReopenScenario(panel)
  assert.deepEqual(lastScenarioWrite(remote).entries, [{ ...entry, scenarioLabel: 'QA' }, target])
  assert.equal(modal.preview(), undefined)
  action('save-scenario-copy').props.onClick()
  assert.equal(action('save-scenario-copy').props.disabled, true)
  assert.deepEqual(JSON.parse(data.get('dsh-orchestrator:custom-scenarios:v1')),
    [{ scenario: entry.scenario, scenarioLabel: 'QA' }])
  assert.equal(action('toggle-scenario-library').props['aria-expanded'], false)
  await modal.deleteButton().props.onClick()
  await closeAndReopenScenario(panel)
  assert.deepEqual(lastScenarioWrite(remote).entries, [target])
  await modal.doneButton().props.onClick()
  modal = panel.openModal()
  const header = modal.editor().kids[0]
  assert.equal(header.props.style.display, 'grid')
  assert.equal(header.props.style.gridTemplateColumns, 'minmax(0, 1fr) min(30%, 140px) min(22%, 104px)')
  assert.equal(header.kids[1], action('save-scenario-copy'))
  assert.equal(header.kids[2], modal.deleteButton())
  assert.equal(header.kids[3].props['data-field'], 'scenario-type')
  assert.equal(header.kids[4].kids[0].kids[0], 'scenarioRouting.library')
  assert.equal(header.kids[4].kids[1], action('toggle-scenario-library'))
  assert.equal(action('toggle-scenario-library').kids[1].props.style.transform, 'rotate(0deg)')
  assert.ok(nodes(header.kids[5]).includes(label()))
  action('toggle-scenario-library').props.onClick()
  const list = modal.all().find(node => node.props?.['data-list'] === 'scenario-library')
  assert.equal(action('toggle-scenario-library').kids[1].props.style.transform, 'rotate(90deg)')
  assert.equal(action('toggle-scenario-library').props['aria-expanded'], true)
  assert.equal(list.props.style.left, 'calc(100% - min(30%, 140px) - 8px - min(22%, 104px))')
  assert.equal(list.props.style.right, 'auto')
  assert.match(T.MOTION_CSS, /@container \(max-width: 430px\) \{\s*\.dsh-orch-scenario-library \{ left: 0 !important;/)
  assert.equal(list.props.className, 'dsh-orch-scenario-library')
  assert.equal(list.props.style.width, 'min(228px, 100%)')
  assert.equal(list.props.style.gridRow, '2 / 5')
  assert.equal(list.props.style.overflowY, 'auto')
  assert.equal(list.props.style.overscrollBehavior, 'contain')
  await action('use-scenario-copy').props.onClick()
  await closeAndReopenScenario(panel)
  assert.equal(action('toggle-scenario-library').props['aria-expanded'], false)
  assert.deepEqual(lastScenarioWrite(remote).entries, [{ ...target, scenario: entry.scenario, scenarioLabel: 'QA' }])
  assert.equal(action('save-scenario-copy').props.disabled, true)
  assert.equal(label().props.value, 'QA')
  assert.equal(modal.customInput().props.value, entry.scenario)
  action('toggle-scenario-library').props.onClick()
  action('remove-scenario-copy').props.onClick()
  action('remove-scenario-copy').props.onClick()
  assert.equal(action('use-scenario-copy'), undefined)
  assert.equal(modal.items().length, 1)
  await modal.segment('preset').props.onClick()
  await closeAndReopenScenario(panel)
  assert.equal(label().props.readOnly, true)
  assert.equal(label().props.value, 'scenarioRouting.tag.batch')
  assert.equal(action('save-scenario-copy'), undefined)
  assert.equal(lastScenarioWrite(remote).entries[0].scenarioLabel, undefined)
  assert.equal(action('toggle-scenario-library'), undefined)
})

test('scenario editor keeps the multi-column header grid to its title and first field row', async (test) => {
  mockScenarioLibrary(test)
  const remote = fakeScenarioRemote({ enabled: true, entries: [
    { enabled: true, scenario: 'Only verify the result', provider: 'provider', model: 'worker' },
  ] })
  const panel = mountScenarioSettings(test, { sessionRemote: remote })
  await settleSessionPanel()
  const modal = panel.openModal()
  const editor = () => modal.editor()
  const header = () => editor().kids[0]
  const inHeader = node => nodes(header()).includes(node)
  const field = name => modal.all().find(node => node.props?.['data-field'] === name)
  const action = name => modal.all().find(node => node.props?.['data-action'] === name)
  const routeRow = () => modal.all().find(node => node.type === T.RouteRow)
  const presetSelect = () => modal.all().find(node => node.type === T.AgentPresetSelect)
  const fallback = () => modal.all().find(node => node.props?.['data-section'] === 'scenario-fallback')
  const library = () => modal.all().find(node => node.props?.['data-list'] === 'scenario-library')
  // Every editor block is a direct child of the single-column section, never a cell of the header grid.
  const assertDirectBlock = (index, markers) => {
    const block = editor().kids[index]
    assert.ok(block, `editor block ${index} must exist`)
    for (const marker of markers) {
      assert.ok(marker, `editor block ${index} marker must exist`)
      assert.ok(nodes(block).includes(marker), `editor block ${index} must contain its marker`)
      assert.equal(inHeader(marker), false, `header grid must not contain block ${index}`)
    }
    return block
  }

  // Custom row: three header columns carry the title, save/delete and the type/library/label cells.
  assert.equal(editor().props.style.gridTemplateColumns, 'minmax(0, 1fr)')
  assert.equal(editor().props.style.gridTemplateRows, 'repeat(4, auto)')
  assert.equal(editor().kids.length, 8)
  const customHeader = header()
  assert.equal(customHeader.props.className, 'dsh-orch-custom-header')
  assert.equal(customHeader.props.style.display, 'grid')
  assert.equal(customHeader.props.style.gridTemplateColumns, 'minmax(0, 1fr) min(30%, 140px) min(22%, 104px)')
  assert.equal(customHeader.kids.length, 6)
  assert.equal(customHeader.kids[0].type, 'span')
  assert.equal(customHeader.kids[0].kids[0], 'scenarioRouting.editing · #1')
  assert.equal(customHeader.kids[1], action('save-scenario-copy'))
  assert.equal(customHeader.kids[2], modal.deleteButton())
  assert.equal(customHeader.kids[3], field('scenario-type'))
  assert.equal(customHeader.kids[4].kids[1], action('toggle-scenario-library'))
  assert.equal(customHeader.kids[5].type, 'label')
  assert.ok(nodes(customHeader.kids[5]).includes(field('scenario-label')))
  assert.equal(editor().kids[1], null)
  assertDirectBlock(2, [modal.customInput()])
  assertDirectBlock(3, [routeRow()])
  assertDirectBlock(4, [modal.effortSelect(), presetSelect()])
  assert.equal(editor().kids[5], null)
  assert.equal(editor().kids[6], null)
  assert.equal(editor().kids[7], fallback())
  for (const marker of [modal.customInput(), routeRow(), modal.effortSelect(), presetSelect(), fallback()]) {
    assert.equal(inHeader(marker), false)
  }

  // The saved-copy dropdown anchors on the section grid, not inside the header cells.
  action('toggle-scenario-library').props.onClick()
  assert.ok(library())
  assert.equal(editor().kids[1], library())
  assert.equal(inHeader(library()), false)
  assert.equal(library().props.style.gridRow, '2 / 5')

  // A storage failure surfaces its alert as the next direct section child.
  const write = clientRuntime.localStorage.setItem
  clientRuntime.localStorage.setItem = () => { throw new Error('quota') }
  action('save-scenario-copy').props.onClick()
  clientRuntime.localStorage.setItem = write
  assert.equal(editor().kids[6].props.role, 'alert')
  assert.equal(editor().kids[6].kids[0], 'scenarioRouting.libraryError')
  assert.equal(inHeader(editor().kids[6]), false)

  // Preset row: two header columns keep the same six slots; save and the library trigger are null.
  await modal.segment('preset').props.onClick()
  assert.equal(editor().kids.length, 8)
  const presetHeader = header()
  assert.equal(presetHeader.props.className, undefined)
  assert.equal(presetHeader.props.style.display, 'grid')
  assert.equal(presetHeader.props.style.gridTemplateColumns, 'minmax(0, 1fr) min(22%, 104px)')
  assert.equal(presetHeader.kids.length, 6)
  assert.equal(presetHeader.kids[0].type, 'span')
  assert.equal(presetHeader.kids[0].kids[0], 'scenarioRouting.editing · #1')
  assert.equal(presetHeader.kids[1], null)
  assert.equal(presetHeader.kids[2], modal.deleteButton())
  assert.equal(presetHeader.kids[3], field('scenario-type'))
  assert.equal(presetHeader.kids[4], null)
  assert.equal(presetHeader.kids[5].type, 'label')
  assert.ok(nodes(presetHeader.kids[5]).includes(field('scenario-label')))
  assert.equal(action('save-scenario-copy'), undefined)
  assert.equal(action('toggle-scenario-library'), undefined)
  assert.equal(modal.customInput(), undefined)
  assert.equal(library(), undefined)
  assert.equal(editor().kids[1], null)
  assertDirectBlock(2, [modal.presetChip('debug')])
  assertDirectBlock(3, [routeRow()])
  assertDirectBlock(4, [modal.effortSelect(), presetSelect()])
  assert.equal(editor().kids[5], null)
  assert.equal(editor().kids[6], null)
  assert.equal(editor().kids[7], fallback())
  for (const marker of [modal.presetChip('debug'), routeRow(), modal.effortSelect(), presetSelect(), fallback()]) {
    assert.equal(inHeader(marker), false)
  }
})

test('legacy copies with different models collapse to a single template even at the route limit', async (test) => {
  const data = mockScenarioLibrary(test)
  const key = 'dsh-orchestrator:custom-scenarios:v1'
  const text = { scenario: 'Regression checks', scenarioLabel: 'QA' }
  data.set(key, JSON.stringify(['first', 'second'].map(model => ({ ...text, model, provider: 'old',
    reasoningEffort: 'high', agentPreset: 'old-preset' }))))
  const entries = Array.from({ length: 64 }, (_, id) => ({ enabled: true, scenario: `Task ${id}`, provider: 'p', model: 'm' }))
  const remote = fakeScenarioRemote({ enabled: true, entries })
  const panel = mountScenarioSettings(test, { sessionRemote: remote })
  await settleSessionPanel()
  const modal = panel.openModal()
  const action = name => modal.all().find(node => node.props?.['data-action'] === name)
  action('toggle-scenario-library').props.onClick()
  assert.equal(modal.all().filter(node => node.props?.['data-action'] === 'use-scenario-copy').length, 1)
  assert.equal(action('use-scenario-copy').props.disabled, false)
  await action('use-scenario-copy').props.onClick()
  await closeAndReopenScenario(panel)
  assert.deepEqual(lastScenarioWrite(remote).entries, [{ ...entries[0], ...text }, ...entries.slice(1)])
  modal.customInput().props.onChange({ target: { value: 'New description' } })
  action('save-scenario-copy').props.onClick()
  assert.deepEqual(JSON.parse(data.get(key)), [{ ...text, scenario: 'New description' }, text])
})

test('a draft can be copied without a model and storage failure never reports success', async (test) => {
  mockScenarioLibrary(test)
  const remote = fakeScenarioRemote()
  const panel = mountScenarioSettings(test, { sessionRemote: remote })
  await settleSessionPanel()
  const modal = panel.openModal()
  const action = name => modal.all().find(node => node.props?.['data-action'] === name)
  modal.add().props.onClick()
  await modal.segment('custom').props.onClick()
  assert.equal(action('save-scenario-copy').props.disabled, true)
  modal.customInput().props.onChange({ target: { value: 'Draft' } })
  const write = clientRuntime.localStorage.setItem
  clientRuntime.localStorage.setItem = () => { throw new Error('quota') }
  action('save-scenario-copy').props.onClick()
  assert.equal(modal.status('alert'), 'scenarioRouting.libraryError')
  assert.equal(action('save-scenario-copy').props.disabled, false)
  clientRuntime.localStorage.setItem = write
  action('save-scenario-copy').props.onClick()
  modal.customInput().props.onChange({ target: { value: 'Other draft' } })
  action('toggle-scenario-library').props.onClick()
  const before = remote.calls.length
  await action('use-scenario-copy').props.onClick()
  assert.equal(modal.items().length, 1)
  assert.equal(modal.customInput().props.value, 'Draft')
  assert.ok(modal.validation('model'))
  assert.equal(remote.calls.length, before)
})

test('the add button uses unused presets, keeps drafts, removes rows, and preserves drafts across disable/enable', async (test) => {
  const remote = fakeScenarioRemote()
  const panel = mountScenarioSettings(test, { sessionRemote: remote })
  await settleSessionPanel()
  await seedScenario(panel)
  let modal = panel.openModal()
  for (let i = 0; i < 6; i++) {
    modal.add().props.onClick()
    await settleSessionPanel()
  }
  assert.equal(modal.items().length, 7)
  // The 7th row is active and custom (all 6 presets are already used).
  assert.equal(modal.segment('custom').props['aria-pressed'], true)
  assert.equal(modal.customInput().props.value, '')
  assert.equal(modal.validation('model').kids[0], 'scenarioRouting.modelRequired')
  modal.customInput().props.onChange({ target: { value: 'Draft with no model' } })
  await modal.customInput().props.onBlur()
  modal = await closeAndReopenScenario(panel)
  assert.equal(lastScenarioWrite(remote).entries.length, 1)
  // Select the 2nd row (refactor) and assign a model.
  modal.items()[1].props.onClick()
  const routeNode = nodes(modal.view.tree).find((node) => node.type === T.RouteRow)
  await routeNode.props.onChange({ provider: 'provider', model: 'alternate', effort: '' })
  // Select the 1st row (batch) and delete it.
  modal.items()[0].props.onClick()
  assert.equal(modal.deleteButton().props['aria-label'], 'scenarioRouting.delete')
  await modal.deleteButton().props.onClick()
  modal = await closeAndReopenScenario(panel)
  const saved = lastScenarioWrite(remote).entries
  assert.deepEqual(saved, [{ enabled: true, scenario: 'scenarioRouting.preset.refactor', provider: 'provider', model: 'alternate' }])
  const ids = modal.items().map((item) => item.props.key)
  modal = await closeAndReopenScenario(panel)
  await panel.openModal().switches()[0].props.onChange(false)
  modal = await closeAndReopenScenario(panel)
  assert.equal(panel.dialog().props.style.width, 'min(734px, calc(100vw - 16px))')
  assert.equal(panel.summary().props['data-enabled'], 'false')
  assert.deepEqual(lastScenarioWrite(remote), { enabled: false, entries: [{ ...saved[0], enabled: false }] })
  await panel.openModal().switches()[0].props.onChange(true)
  modal = await closeAndReopenScenario(panel)
  assert.deepEqual(lastScenarioWrite(remote), { enabled: true, entries: saved })
  const reopened = panel.openModal()
  assert.deepEqual(reopened.items().map((item) => item.props.key), ids)
  reopened.items().at(-1).props.onClick()
  assert.equal(reopened.customInput().props.value, 'Draft with no model')
})

test('global scenario editing works without a session or workspace routing Remote', async (test) => {
  for (const sessionId of [undefined, 'S1']) {
    const remote = fakeScenarioRemote()
    const panel = mountScenarioSettings(test, { sessionId, sessionRemote: remote })
    await settleSessionPanel()
    assert.equal(panel.toggle(), undefined)
    await seedScenario(panel)
    assert.deepEqual(plain(remote.scope.calls[0].ops), [
      { op: 'set', path: ['scenarioRoutingEnabled'], value: true },
      { op: 'set', path: ['scenarioRoutingEntries'], value: [
        { enabled: true, scenario: 'scenarioRouting.preset.batch', provider: 'provider', model: 'worker' },
      ] },
    ])
    assert.equal(panel.status('alert'), undefined)
  }
})

/** Render the draft hook directly to exercise serialized saves independently of UI locks. */
function ScenarioDraft(props) {
  return T.useScenarioModelRouting(props)
}

const scenarioDraftProps = (patch = {}) => ({
  scopeKey: 'global', enabled: false, entries: [], workerRoute: { provider: 'provider', model: 'worker' },
  editable: true, onSave: async () => null, t, ...patch,
})

test('scenario saves serialize and preserve newer drafts after an earlier write and failed save', async (test) => {
  const first = deferredSessionResult()
  const writes = []
  const draft = mount(ScenarioDraft, scenarioDraftProps({ onSave: async (enabled, entries) => {
    writes.push(plain({ enabled, entries }))
    if (writes.length === 1) await first.promise
    if (writes.length === 2) return 'disk refused'
    draft.update({ enabled, entries })
    return null
  } }))
  test.after(draft.unmount)
  draft.tree.add('batch')
  const update = draft.tree.update(draft.tree.rows[0].id, { scenario: 'scenarioRouting.preset.research' })
  await settleSessionPanel()
  assert.equal(writes.length, 1)
  first.resolve()
  await update
  assert.deepEqual(writes.map(({ entries }) => entries[0].scenario), [
    'scenarioRouting.preset.batch', 'scenarioRouting.preset.research',
  ])
  assert.equal(draft.tree.problem, 'disk refused')
  assert.equal(draft.tree.rows[0].scenario, 'scenarioRouting.preset.research')
  await draft.tree.update(draft.tree.rows[0].id, { scenario: 'scenarioRouting.preset.debug' })
  assert.equal(writes[2].entries[0].scenario, 'scenarioRouting.preset.debug')
  assert.equal(draft.tree.problem, null)
})

test('scope changes discard drafts immediately and late writes cannot affect another scope', async (test) => {
  const oldWrite = deferredSessionResult()
  const initial = { scenario: 'A route', provider: 'provider', model: 'worker' }
  const draft = mount(ScenarioDraft, scenarioDraftProps({ scopeKey: 'session:A', enabled: true,
    entries: [initial], onSave: () => oldWrite.promise }))
  test.after(draft.unmount)
  const saving = draft.tree.update(draft.tree.rows[0].id, { scenario: 'Pending A' })
  await settleSessionPanel()
  draft.tree.add()
  assert.equal(draft.tree.rows.length, 2)
  draft.update({ scopeKey: 'session:B', entries: [{ ...initial, scenario: 'B route' }] })
  assert.deepEqual(plain(draft.tree.rows.map(({ scenario }) => scenario)), ['B route'])
  oldWrite.reject(new Error('stale A failure'))
  await saving
  assert.equal(draft.tree.problem, null)
  draft.tree.add()
  draft.update({ entries: [{ ...initial, scenario: 'External B route' }] })
  assert.deepEqual(plain(draft.tree.rows.map(({ scenario }) => scenario)), ['External B route'])
  draft.tree.add()
  draft.update({ scopeKey: 'global', entries: [{ ...initial, scenario: 'Global route' }] })
  assert.deepEqual(plain(draft.tree.rows.map(({ scenario }) => scenario)), ['Global route'])
  const last = draft.tree
  draft.unmount()
  await settleSessionPanel()
  assert.equal(draft.tree, last)
})

test('scenario sections show save errors and allow retry without losing the seeded route', async (test) => {
  const remote = fakeScenarioRemote()
  const original = remote.scope.mutate
  let reject = true
  remote.scope.mutate = async (...args) => {
    if (reject) throw new Error('global config refused')
    return original(...args)
  }
  const panel = mountScenarioSettings(test, { sessionRemote: remote })
  await settleSessionPanel()
  await seedScenario(panel)
  const alerts = () => nodes(panel.section.tree).concat(nodes(panel.picker.view.tree))
    .filter((node) => node.props?.role === 'alert')
  assert.equal(alerts().length, 1)
  assert.equal(alerts()[0].kids[0], 'global config refused')
  assert.equal(remote.calls.length, 0)
  reject = false
  const retry = panel.openModal()
  await retry.switches()[0].props.onChange(true)
  await retry.doneButton().props.onClick()
  assert.equal(alerts().length, 0)
  const modal = panel.openModal()
  assert.equal(modal.items().length, 1)
  assert.equal(lastScenarioWrite(remote).entries[0].model, 'worker')
})

test('global scenario writes that return false or fail confirmation show only one save-failure alert', async (test) => {
  for (const failure of ['returned false', 'unconfirmed write']) {
    const scope = fakeScope({ drop: 'scenarioRoutingEnabled' })
    if (failure === 'returned false') scope.mutate = async () => false
    const panel = mountScenarioSettings(test, {
      sessionId: undefined,
      scopes: {
        official: fakeScope({ initial: { defaultModel: { provider: 'provider', model: 'worker' } } }),
        worker: fakeScope({ initial: { workerReasoningEffort: '' } }),
        orch: scope,
      },
    })
    await settleSessionPanel()
    await seedScenario(panel)
    const alerts = nodes(panel.section.tree).concat(nodes(panel.picker.view.tree))
      .filter((node) => node.props?.role === 'alert')
    assert.equal(alerts.length, 1, failure)
    assert.equal(alerts[0].kids[0], 'route.saveFailed')
  }
})

test('scenario drafts stop at 64 rows and disabling preserves the last stored entries', async (test) => {
  const entries = Array.from({ length: 64 }, (_, index) => ({ ...workspaceEntry, scenario: 'Scenario ' + index }))
  const remote = fakeScenarioRemote({ enabled: true, entries })
  const panel = mountScenarioSettings(test, { sessionRemote: remote })
  await settleSessionPanel()
  const modal = panel.openModal()
  assert.equal(modal.items().length, 64)
  assert.equal(modal.add().props.disabled, true)
  modal.add().props.onClick()
  assert.equal(modal.items().length, 64)
  assert.ok(modal.all().some((node) => node.kids?.includes('scenarioRouting.limit')))
  const routing = () => nodes(panel.picker.view.tree).find((node) => node.type === T.ScenarioRoutingSection).props.routing
  await modal.switches()[0].props.onChange(false)
  await closeAndReopenScenario(panel)
  assert.deepEqual(lastScenarioWrite(remote).entries, entries.map((entry, i) => ({ ...entry, enabled: i !== 0 })))
  assert.equal(panel.summary().props['data-enabled'], 'true')
  assert.equal(routing().rows.length, 64)
  assert.equal(panel.openModal().items().length, 64)
})

test('More settings grows with its content and scrolls within the frame safe area', () => {
  const { moreOverlayStyle: overlay, morePanelStyle: panel } = T
  assert.deepEqual(plain(overlay), {
    position: 'fixed', inset: 0, zIndex: 1110, boxSizing: 'border-box', display: 'flex',
    alignItems: 'center', justifyContent: 'center', padding: '16px',
    paddingTop: 'max(16px, calc(var(--dsh-frame-overlay-top, 0px) + 12px))',
    overflow: 'hidden', background: 'var(--dsw-alias-bg-mask-1, color-mix(in srgb, black 45%, transparent))',
    backdropFilter: 'var(--dsw-mask-blur, none)',
  })
  assert.equal(panel.height, 'auto')
  assert.equal(panel.maxHeight, 'calc(100vh - var(--dsh-frame-overlay-top, 0px) - 32px)')
  assert.equal(panel.display, 'grid')
  assert.equal(panel.gridTemplateColumns, 'minmax(0, 1fr)')
  assert.equal(panel.alignContent, 'start')
  assert.equal(panel.gap, '12px')
  assert.equal(panel.padding, '14px')
  assert.equal(panel.overflowY, 'auto')
  assert.equal(panel.overflowX, 'hidden')
  assert.equal(panel.overscrollBehavior, 'contain')
  assert.equal(panel.boxSizing, 'border-box')
  assert.equal(panel.minHeight, 0)
})

test('scenario options use theme tokens and keyboard dismissal leaves the main panel open', async (test) => {
  const presets = T.workspacePresets(t)
  let selected = ''
  const picked = []
  const listRef = { current: null }
  const scenario = mount(T.ScenarioPicker, {
    presets,
    selected,
    disabled: false,
    listRef,
    onChange: (value) => {
      selected = value
      picked.push(value)
      scenario.update({ selected })
    },
    t,
  })
  test.after(scenario.unmount)
  const trigger = () => scenarioTrigger(scenario.tree)
  const list = () => scenarioList(scenario.tree)
  const style = trigger().props.style
  assert.equal(trigger().type, 'button')
  assert.equal(trigger().props.type, 'button')
  assert.equal(trigger().props['aria-label'], 'scenarioRouting.scenario')
  assert.equal(trigger().props['aria-expanded'], false)
  assert.equal(trigger().props['data-value'], '')
  assert.equal(style.width, '100%')
  assert.equal(style.boxSizing, 'border-box')
  assert.equal(style.minWidth, 0)
  assert.equal(style.borderRadius, '8px')
  assert.match(style.background, /--dsw-alias-bg-layer-1/)
  assert.match(style.color, /--dsw-alias-label-primary/)
  assert.equal(nodes(scenario.tree).some((node) => node.type === 'select'), false)

  let focused = 0
  trigger().props.ref.current = {
    getBoundingClientRect: () => ({ top: 820, bottom: 848, left: 120, width: 180 }),
    focus: () => { focused += 1 },
  }
  let consumed = 0
  const key = (name) => ({
    key: name, preventDefault() { consumed += 1 }, stopPropagation() { consumed += 1 },
  })
  trigger().props.onKeyDown(key('ArrowDown'))
  assert.equal(trigger().props['aria-expanded'], true)
  assert.equal(nodes(scenario.tree).find((node) => node.type === 'portal').props.target, fakeDocument.body)
  assert.equal(list().props['data-side'], 'up')
  assert.equal(list().props.style.width, 180)
  assert.equal(list().props.style.zIndex, 1120)
  assert.equal(list().props.style.boxSizing, 'border-box')
  assert.equal(list().props.style.background, 'var(--dsw-alias-bg-layer-2, Canvas)')
  assert.equal(list().props.style.color, 'var(--dsw-alias-label-primary, CanvasText)')
  const option = scenarioOption(scenario.tree, '')
  assert.equal(option.props['aria-selected'], true)
  const bindList = list().props.ref
  bindList({ contains: (target) => target === option })
  pointerDown(option)
  assert.ok(list())

  const escape = key('Escape')
  const beforeEscape = consumed
  list().props.onKeyDown(escape)
  bindList(null)
  assert.equal(consumed, beforeEscape + 2)
  assert.equal(list(), undefined)
  assert.equal(focused, 1)

  trigger().props.onClick()
  list().props.onKeyDown(key('ArrowDown'))
  list().props.onKeyDown(key('ArrowUp'))
  list().props.onKeyDown(key('ArrowUp'))
  await list().props.onKeyDown(key('Enter'))
  assert.equal(picked.at(-1), 'verification')
  assert.equal(trigger().props['data-value'], 'verification')
  trigger().props.onClick()
  pointerDown({})
  assert.equal(list(), undefined)
})

test('scenario hover details appear after the delay in a same-height horizontal body portal', (test) => {
  const picker = mountScenarioHover(test)
  picker.open()
  assert.equal(picker.list().props.style.width, 180)
  picker.option().props.onMouseEnter()
  assert.equal(timers.at(-1).ms, T.HOVER_DETAIL_DELAY_MS)
  assert.equal(picker.tooltip(), undefined)
  picker.advance(T.HOVER_DETAIL_DELAY_MS - 1)
  assert.equal(picker.tooltip(), undefined)
  picker.advance(1)
  const tooltip = picker.tooltip()
  assert.equal(tooltip.kids[0], HOVER_SCENARIO_TEXT)
  assert.equal(tooltip.props['data-scenario-hover-detail'], 'true')
  assert.equal(tooltip.props['data-side'], 'right')
  assert.equal(tooltip.props.style.left, picker.optionRect.right + 8)
  assert.equal(tooltip.props.style.top, picker.optionRect.top)
  assert.equal(tooltip.props.style.height, '28px')
  assert.equal(tooltip.props.style.whiteSpace, 'nowrap')
  assert.equal(tooltip.props.style.pointerEvents, 'none')
  const portal = nodes(picker.view.tree).find((node) => node.type === 'portal' && node.kids[0] === tooltip)
  assert.equal(portal.props.target, fakeDocument.body)
  assert.equal(picker.list().props.style.width, 180)
})

test('leaving scenario options cancels a pending hover and immediately hides a visible detail', (test) => {
  const picker = mountScenarioHover(test)
  picker.open()
  picker.option().props.onMouseEnter()
  const pending = timers.at(-1)
  picker.advance(T.HOVER_DETAIL_DELAY_MS - 1)
  picker.option().props.onMouseLeave()
  assert.equal(pending.cancelled, true)
  picker.advance(1)
  assert.equal(picker.tooltip(), undefined)
  picker.option().props.onMouseEnter()
  picker.advance(T.HOVER_DETAIL_DELAY_MS)
  assert.ok(picker.tooltip())
  picker.option().props.onMouseLeave()
  assert.equal(picker.tooltip(), undefined)
})

test('scenario hover ignores untruncated options and rechecks truncation after the delay', (test) => {
  const picker = mountScenarioHover(test)
  picker.open()
  for (const scrollWidth of [180, 181]) {
    picker.optionNode.scrollWidth = scrollWidth
    const count = timers.length
    picker.option().props.onMouseEnter()
    assert.equal(timers.length, count)
    picker.advance(T.HOVER_DETAIL_DELAY_MS)
    assert.equal(picker.tooltip(), undefined)
  }
  picker.optionNode.scrollWidth = 420
  picker.option().props.onMouseEnter()
  picker.optionNode.scrollWidth = 180
  picker.advance(T.HOVER_DETAIL_DELAY_MS)
  assert.equal(picker.tooltip(), undefined)
})

test('scenario hover falls back to the event node and flips left near the right viewport edge', (test) => {
  const picker = mountScenarioHover(test, { left: 840 })
  picker.open()
  picker.option().props.ref(null)
  picker.option().props.onMouseEnter({ currentTarget: picker.optionNode })
  picker.advance(T.HOVER_DETAIL_DELAY_MS)
  const tooltip = picker.tooltip()
  assert.equal(tooltip.props['data-side'], 'left')
  assert.equal(tooltip.props.style.left, 'auto')
  assert.equal(tooltip.props.style.right, 192)
  assert.equal(tooltip.props.style.top, picker.optionRect.top)
  assert.equal(tooltip.props.style.height, '28px')
  assert.equal(tooltip.kids[0], HOVER_SCENARIO_TEXT)
})

test('closed scenario triggers show full truncated labels and hide details on click or leave', (test) => {
  const picker = mountScenarioHover(test)
  assert.equal(nodes(picker.view.tree).some((node) => node.type === 'portal'), false)
  picker.trigger().props.onMouseEnter()
  picker.advance(T.HOVER_DETAIL_DELAY_MS - 1)
  assert.equal(picker.tooltip(), undefined)
  picker.advance(1)
  const tooltip = picker.tooltip()
  assert.equal(tooltip.kids[0], HOVER_SCENARIO_TEXT)
  assert.equal(tooltip.props.style.top, picker.rect.top)
  assert.equal(tooltip.props.style.left, picker.rect.right + 8)
  assert.equal(tooltip.props.style.height, '28px')
  assert.equal(tooltip.props.style.whiteSpace, 'nowrap')
  assert.equal(picker.list(), undefined)
  assert.equal(nodes(picker.view.tree).find((node) => node.type === 'portal').props.target, fakeDocument.body)
  picker.trigger().props.onClick()
  assert.ok(picker.list())
  assert.equal(picker.tooltip(), undefined)
  const count = timers.length
  picker.trigger().props.onMouseEnter()
  assert.equal(timers.length, count)
  picker.trigger().props.onClick()
  picker.trigger().props.onMouseEnter()
  picker.advance(T.HOVER_DETAIL_DELAY_MS)
  assert.ok(picker.tooltip())
  picker.trigger().props.onMouseLeave()
  assert.equal(picker.tooltip(), undefined)
  picker.trigger().props.onMouseEnter()
  const pending = timers.at(-1)
  picker.trigger().props.onMouseLeave()
  assert.equal(pending.cancelled, true)
  picker.advance(T.HOVER_DETAIL_DELAY_MS)
  assert.equal(picker.tooltip(), undefined)
  picker.triggerLabelNode.scrollWidth = picker.triggerLabelNode.clientWidth
  const beforeFittingLabel = timers.length
  picker.trigger().props.onMouseEnter()
  assert.equal(timers.length, beforeFittingLabel)
})

test('scenario scroll, keyboard, close, disable and unmount clear hover timers and visible details', (test) => {
  const picker = mountScenarioHover(test)
  picker.open()
  const clearActions = [
    () => picker.list().props.onScroll(),
    () => picker.list().props.onKeyDown({ key: 'Tab' }),
  ]
  for (const clear of clearActions) {
    picker.option().props.onMouseEnter()
    const pending = timers.at(-1)
    clear()
    assert.equal(pending.cancelled, true)
    picker.advance(T.HOVER_DETAIL_DELAY_MS)
    assert.equal(picker.tooltip(), undefined)
    picker.option().props.onMouseEnter()
    picker.advance(T.HOVER_DETAIL_DELAY_MS)
    assert.ok(picker.tooltip())
    clear()
    assert.equal(picker.tooltip(), undefined)
  }
  picker.option().props.onMouseEnter()
  picker.advance(T.HOVER_DETAIL_DELAY_MS)
  picker.trigger().props.onClick()
  assert.equal(picker.tooltip(), undefined)
  assert.equal(picker.list(), undefined)
  picker.open()
  picker.option().props.onMouseEnter()
  const beforeDisable = timers.at(-1)
  picker.view.update({ disabled: true })
  assert.equal(beforeDisable.cancelled, true)
  assert.equal(picker.list(), undefined)
  picker.advance(T.HOVER_DETAIL_DELAY_MS)
  assert.equal(picker.tooltip(), undefined)
  picker.view.update({ disabled: false })
  picker.open()
  picker.option().props.onMouseEnter()
  picker.advance(T.HOVER_DETAIL_DELAY_MS)
  picker.view.update({ disabled: true })
  assert.equal(picker.tooltip(), undefined)
  picker.view.update({ disabled: false })
  picker.open()
  picker.option().props.onMouseEnter()
  const beforeUnmount = timers.at(-1)
  picker.view.unmount()
  assert.equal(beforeUnmount.cancelled, true)
  picker.advance(T.HOVER_DETAIL_DELAY_MS)
  assert.equal(picker.tooltip(), undefined)
})

test('the default worker route places label, searchable model button and effort on one line', () => {
  const route = mount(T.RouteRow, {
    label: 'Subagent', inline: true, route: { provider: 'p', model: 'm', effort: 'high' },
    groups: [{ id: 'p', models: [{ id: 'm', reasoning: { efforts: [{ id: 'high' }] } }] }],
    disabled: false, onChange() {}, t,
  })
  assert.equal(route.tree.props['data-row'], 'worker-default-route')
  assert.equal(route.tree.props.style.display, 'grid')
  assert.equal(route.tree.props.style.gridTemplateColumns, 'auto minmax(0, 1fr) minmax(88px, 112px)')
  assert.equal(route.tree.props.style.alignItems, 'center')
  assert.equal(route.tree.props.style.gap, '8px')
  assert.equal(route.tree.kids[0].kids[0], 'Subagent')
  assert.equal(route.tree.kids[0].props.style.whiteSpace, 'nowrap')
  const model = rowControl(route.tree.kids[1], 'button')
  assert.equal(model.props.style.minWidth, 0)
  // The effort control is the shared CustomSelect, not a native <select>.
  assert.equal(route.tree.kids[2].type, T.CustomSelect)
  const effort = mountPickerChild(route, (node) => node.type === T.CustomSelect)
  const effortTrigger = () => nodes(effort.tree).find((node) => node.props?.['data-custom-select'] === 'trigger')
  assert.equal(effortTrigger().props['aria-haspopup'], 'listbox')
  assert.equal(effortTrigger().props['aria-expanded'], false)
  assert.equal(effortTrigger().props['aria-label'], 'Subagent · route.effort')
  assert.equal(effortTrigger().props['data-value'], 'high')
  assert.equal(effortTrigger().kids[0].kids[0], 'high')
  model.props.onClick()
  assert.equal(nodes(route.tree).find((node) => node.type === 'portal').props.target, fakeDocument.body)
  assert.ok(nodes(route.tree).find((node) => node.props?.type === 'search'))
  route.update({ groups: [{ id: 'p', models: [{ id: 'm' }] }] })
  assert.equal(route.tree.props.style.gridTemplateColumns, 'auto minmax(0, 1fr)')
  assert.equal(nodes(route.tree).find((node) => node.type === T.CustomSelect), undefined)
  effort.unmount()
  route.update({ inline: false, hideLabel: true })
  assert.equal(route.tree.props['data-row'], undefined)
  assert.equal(route.tree.kids[0], null)
  route.unmount()
})

test('the reasoning dropdown replaces the native select with a portalled, theme-aware listbox', () => {
  const changes = []
  const view = mount(T.RouteRow, {
    label: 'Worker', route: { provider: 'p', model: 'm', effort: '' },
    groups: [{ id: 'p', models: [{ id: 'm', reasoning: { efforts: [{ id: 'high' }] } }] }],
    disabled: false, onChange: (route) => changes.push(route), t,
  })
  const effort = mountPickerChild(view, (node) => node.type === T.CustomSelect)
  const trigger = () => nodes(effort.tree).find((node) => node.props?.['data-custom-select'] === 'trigger')
  const listbox = () => nodes(effort.tree).find((node) => node.props?.['data-custom-select'] === 'listbox')
  const options = () => nodes(effort.tree).filter((node) => node.props?.role === 'option')
  // A closed trigger keeps the native-select contract: a labelled button that owns a listbox.
  assert.equal(trigger().props.style.boxSizing, 'border-box')
  assert.equal(trigger().props['aria-expanded'], false)
  assert.equal(listbox(), undefined)
  trigger().props.onClick()
  assert.equal(listbox().props.role, 'listbox')
  assert.equal(listbox().props['aria-label'], 'Worker · route.effort')
  // The list is portalled to the body and must paint above the secondary modals.
  assert.equal(nodes(effort.tree).find((node) => node.type === 'portal').props.target, fakeDocument.body)
  assert.equal(listbox().props.style.zIndex, 1300)
  assert.deepEqual(options().map((node) => node.props['data-value']), ['', 'high'])
  assert.deepEqual(options().map((node) => node.props['aria-selected']), [true, false])
  for (const { props } of options()) {
    assert.equal(props.style.color, 'inherit')
    assert.match(props.style.background, /^var\(--dsw-alias-|^transparent$/)
  }
  assert.equal(options()[0].props.style.fontWeight, 600)
  // Arrow keys walk the enabled options and Enter chooses the active one.
  listbox().props.onKeyDown({ key: 'ArrowDown', preventDefault() {}, stopPropagation() {} })
  assert.equal(options()[1].props.style.background,
    'var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent))')
  listbox().props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
  assert.equal(changes.length, 1)
  assert.equal(changes[0].effort, 'high')
  assert.equal(trigger().props['aria-expanded'], false)
  // Escape closes the list and keeps the key to itself.
  trigger().props.onClick()
  assert.equal(trigger().props['aria-expanded'], true)
  const stopped = []
  listbox().props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation: () => stopped.push(true) })
  assert.deepEqual(stopped, [true])
  assert.equal(trigger().props['aria-expanded'], false)
  effort.unmount()
  view.unmount()
})

test('the custom textarea wraps on focus and saves each collapse only once', async (test) => {
  let value = 'Batch jobs'
  const committed = []
  const view = mount(T.CustomScenarioInput, {
    placeholder: 'scenarioRouting.customPlaceholder',
    value,
    disabled: false,
    onChange: (next) => {
      value = next
      view.update({ value })
    },
    onCommit: () => { committed.push(value) },
  })
  test.after(view.unmount)
  const field = () => view.tree
  const node = {
    dataset: { customScenario: 'true' },
    style: {}, scrollHeight: 0, scrollTop: 0, scrollLeft: 0,
    blur: () => field().props.onBlur({ currentTarget: node }),
  }
  const checkCollapsed = () => {
    assert.equal(field().props['data-expanded'], 'false')
    assert.equal(field().props.style.height, '28px')
    assert.equal(field().props.style.whiteSpace, 'nowrap')
    assert.equal(field().props.style.textOverflow, 'ellipsis')
  }
  assert.equal(field().props.rows, 1)
  checkCollapsed()
  field().props.ref.current = node
  field().props.onFocus()
  assert.equal(node.style.height, '28px')
  assert.equal(field().props['data-expanded'], 'true')
  assert.equal(field().props.style.whiteSpace, 'pre-wrap')
  assert.equal(field().props.style.overflowWrap, 'anywhere')

  node.scrollHeight = 58
  editScenario(field, 'Review\r\nlarge\u2028code\u2029changes')
  assert.equal(field().props.value, 'Review large code changes')
  assert.equal(node.style.height, '60px')
  assert.equal(committed.length, 0)
  node.scrollTop = 12
  node.scrollLeft = 18
  await node.blur()
  checkCollapsed()
  assert.equal(node.style.height, '28px')
  assert.equal(node.scrollTop, 0)
  assert.equal(node.scrollLeft, 0)
  assert.equal(committed.length, 1)
  assert.equal(committed[0], 'Review large code changes')

  field().props.onFocus()
  editScenario(field, 'Run regression tests')
  let prevented = 0
  const enter = { key: 'Enter', currentTarget: node, preventDefault() { prevented += 1 } }
  field().props.onKeyDown({ ...enter, nativeEvent: { isComposing: true } })
  assert.equal(prevented, 0)
  assert.equal(committed.length, 1)
  await field().props.onKeyDown(enter)
  checkCollapsed()
  assert.equal(prevented, 1)
  assert.equal(committed.length, 2)
  assert.equal(committed[1], 'Run regression tests')

  field().props.onFocus()
  const escape = {
    key: 'Escape', target: node, currentTarget: node,
    preventDefault() { prevented += 1 }, stopPropagation() { prevented += 1 },
  }
  field().props.onKeyDown(escape)
  checkCollapsed()
  assert.equal(prevented, 3)
})

test('scenario model portals inside the workbench modal dismiss in order: list -> modal -> main panel', async (test) => {
  const remote = fakeScenarioRemote({ enabled: true, entries: [workspaceEntry] })
  const panel = mountScenarioSettings(test, { sessionRemote: remote })
  await settleSessionPanel()
  const modal = panel.openModal()
  const model = mountPickerChild(modal.view, (node) => node.type === T.RouteRow)
  test.after(model.unmount)
  nodes(model.tree).find((node) => node.props?.['aria-haspopup'] === 'listbox').props.onClick()
  const list = () => nodes(model.tree).find((node) => node.props?.role === 'listbox')
  const option = nodes(list()).find((node) => node.props?.role === 'option')
  const listRef = list().props.ref
  listRef({ contains: (target) => target === option })
  assert.ok(list().props.style.zIndex > panel.mainNode().props.style.zIndex)
  assert.ok(list().props.style.zIndex > modal.overlay().props.style.zIndex)
  pointerDown(option)
  assert.ok(panel.mainNode())
  assert.ok(panel.modalNode())
  assert.ok(list())
  let consumed = 0
  const escape = {
    key: 'Escape', preventDefault() { consumed++ }, stopPropagation() { consumed++ },
  }
  const keydown = fakeDocument.listeners.filter(({ type }) => type === 'keydown').at(-1)
  keydown.fn(escape)
  assert.equal(consumed, 0)
  list().props.onKeyDown(escape)
  assert.equal(list(), undefined)
  listRef(null)
  assert.ok(panel.modalNode())
  assert.ok(panel.mainNode())
  keydown.fn(escape)
  assert.equal(panel.modalNode(), undefined)
  assert.ok(panel.mainNode())
  fakeDocument.listeners.filter(({ type }) => type === 'keydown').at(-1).fn(escape)
  assert.equal(panel.mainNode(), undefined)
})

test('a shared list ref retains the latest model list when another row unmounts', (test) => {
  const listRef = { current: null }
  const props = { label: 'worker', route: { provider: '', model: '', effort: '' }, groups: [], listRef, t }
  const first = mount(T.RouteRow, props)
  const second = mount(T.RouteRow, props)
  test.after(first.unmount)
  test.after(second.unmount)
  const attach = (view) => {
    nodes(view.tree).find((node) => node.props?.['aria-haspopup'] === 'listbox').props.onClick()
    return nodes(view.tree).find((node) => node.props?.role === 'listbox').props.ref
  }
  const bindFirst = attach(first)
  const firstList = {}
  const bindSecond = attach(second)
  const secondList = {}
  bindFirst(firstList)
  bindSecond(secondList)
  bindFirst(null)
  assert.equal(listRef.current, secondList)
  bindSecond(null)
  assert.equal(listRef.current, null)
})

// ---- The model list inside a clipped popover ------------------------------------------

test('catalogFor keeps the last non-empty catalog, because an empty read is a write in flight', () => {
  assert.deepEqual(plain(T.catalogFor({ toolCatalog: ['a', 'b'] }, ['stale'])), ['a', 'b'])
  // The Loader commits the profile's raw value on every settings write; for an unset key
  // that is undefined (or [] on an older host), and a real catalog is never empty.
  assert.deepEqual(plain(T.catalogFor({ toolCatalog: [] }, ['kept'])), ['kept'])
  assert.deepEqual(plain(T.catalogFor({ toolCatalog: undefined }, ['kept'])), ['kept'])
  assert.deepEqual(plain(T.catalogFor({}, ['kept'])), ['kept'])
  assert.deepEqual(plain(T.catalogFor({ toolCatalog: undefined }, undefined)), [])
  assert.deepEqual(plain(T.catalogFor({}, undefined)), [])
  // A remembered catalog never leaks into toolListOf on its own.
  assert.deepEqual(plain(T.toolListOf({ toolCatalog: [] }, ['mcp__demo__ping'])).slice(-1), ['mcp__demo__ping'])
})

test('a catalog that reads empty mid-write does not collapse the panel to the shipped rows', () => {
  const scope = fakeScope({ initial: { toolCatalog: ['mcp__demo__ping', 'read'] } })
  const panel = mountAllowed(scope)
  const names = () => panel.rows().map((row) => row.props['data-tool'])
  assert.ok(names().includes('mcp__demo__ping'))

  // The host's own settings write empties the field for an instant; the rows must survive it.
  for (const toolCatalog of [[], undefined]) {
    scope.externalSet({ toolCatalog })
    assert.ok(names().includes('mcp__demo__ping'))
    assert.ok(names().includes('delegate'))
  }

  // A genuinely different catalog still replaces the remembered one.
  scope.externalSet({ toolCatalog: ['ops_new'] })
  assert.ok(names().includes('ops_new'))
  assert.equal(names().includes('mcp__demo__ping'), false)
})

test('text truncation requires measured overflow beyond one pixel of subpixel tolerance', () => {
  assert.equal(T.HOVER_DETAIL_DELAY_MS, 260)
  for (const node of [
    undefined, null, {}, { scrollWidth: 200 }, { clientWidth: 100 },
    { scrollWidth: '200', clientWidth: 100 }, { scrollWidth: 200, clientWidth: '100' },
    { scrollWidth: 200, clientWidth: 0 }, { scrollWidth: 200, clientWidth: -1 },
    { scrollWidth: 100, clientWidth: 100 }, { scrollWidth: 100.5, clientWidth: 100 },
    { scrollWidth: 101, clientWidth: 100 },
  ]) assert.equal(T.isTextTruncated(node), false)
  assert.equal(T.isTextTruncated({ scrollWidth: 101.01, clientWidth: 100 }), true)
  assert.equal(T.isTextTruncated({ scrollWidth: 420, clientWidth: 180 }), true)
})

test('horizontal detail placement prefers the right and flips left without vertical expansion', () => {
  const rect = { top: 100, left: 100, right: 280, width: 180, height: 28 }
  const right = T.horizontalTooltipPlacement(rect, 1024)
  assert.deepEqual(plain(right), {
    side: 'right', top: 100, left: 288, right: 'auto', height: 28, maxWidth: 728,
  })
  const left = T.horizontalTooltipPlacement({ ...rect, left: 840, right: 1020 }, 1024)
  assert.deepEqual(plain(left), {
    side: 'left', top: 100, left: 'auto', right: 192, height: 28, maxWidth: 824,
  })
  // Enough space on the right takes priority even when the left has more room.
  assert.equal(T.horizontalTooltipPlacement({ top: 100, left: 500, width: 100 }, 1000).side, 'right')
  const tied = T.horizontalTooltipPlacement({ top: 100, left: 80, width: 120 }, 280)
  assert.equal(tied.side, 'right')
  assert.equal(tied.maxWidth, 80)
  const narrow = T.horizontalTooltipPlacement({ top: 100, left: 50, width: 200 }, 250)
  assert.equal(narrow.side, 'left')
  assert.equal(narrow.maxWidth, 80)
  assert.equal(T.horizontalTooltipPlacement(null, 1024), null)
  assert.equal(T.horizontalTooltipPlacement({}, 1024), null)
  assert.equal(T.horizontalTooltipPlacement({ top: 0, left: '0' }, 1024), null)
  for (const viewportWidth of [undefined, 0, -1, '1024']) {
    assert.deepEqual(plain(T.horizontalTooltipPlacement({ top: 12, left: 24 }, viewportWidth)), {
      side: 'right', top: 12, left: 32, right: 'auto', height: 28, maxWidth: 984,
    })
  }
  const bottomHeight = T.horizontalTooltipPlacement({ top: 12, left: 24, height: 0, bottom: 44 }, 1024)
  assert.equal(bottomHeight.height, 32)
  assert.equal(T.horizontalTooltipPlacement({ top: 12, left: 24, bottom: 10 }, 1024).height, 28)
  const custom = T.horizontalTooltipPlacement(
    { top: 5, left: 600, width: 100, bottom: 40 }, 1000,
    { gap: 12, margin: 16, minPreferred: 300 },
  )
  assert.deepEqual(plain(custom), {
    side: 'left', top: 5, left: 'auto', right: 412, height: 35, maxWidth: 572,
  })
})

test('horizontal detail styles stay fixed, single-line, row-height and non-interactive on both sides', () => {
  const rect = { top: 100, left: 100, right: 280, width: 180, height: 28 }
  for (const placement of [
    T.horizontalTooltipPlacement(rect, 1024),
    T.horizontalTooltipPlacement({ ...rect, left: 840, right: 1020 }, 1024),
  ]) {
    assert.deepEqual(plain(T.horizontalTooltipStyleOf(placement)), {
      position: 'fixed', top: rect.top, left: placement.left, right: placement.right,
      height: '28px', maxWidth: placement.maxWidth + 'px', zIndex: 1130,
      display: 'inline-flex', alignItems: 'center', padding: '0 10px', borderRadius: '8px',
      border: T.dropdownStyle.border, background: 'var(--dsw-alias-bg-layer-2, Canvas)',
      color: 'var(--dsw-alias-label-primary, CanvasText)', boxShadow: '0 12px 32px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 30%, transparent)',
      fontSize: '12px', lineHeight: 1, whiteSpace: 'nowrap', overflow: 'hidden',
      textOverflow: 'ellipsis', boxSizing: 'border-box', pointerEvents: 'none',
    })
  }
})

test('the model list opens on the side with room and caps its height to that room', () => {
  const rect = { top: 100, bottom: 134, left: 20, width: 300 }
  // Plenty of room below: open downward at the preferred height, aligned to the button.
  const down = plain(T.popupPlacement(rect, 900))
  assert.deepEqual(down, { side: 'down', maxHeight: 260, top: 138, bottom: 'auto', left: 20, width: 300 })

  // At the bottom of the window the room below is small, so it flips upward.
  const up = plain(T.popupPlacement({ top: 700, bottom: 734, left: 20, width: 300 }, 800))
  assert.equal(up.side, 'up')
  assert.equal(up.maxHeight, 260)
  assert.equal(up.top, 'auto')
  assert.equal(up.bottom, 104)

  // Tight on both sides: stay on the roomier side, shrink to it, and scroll inside.
  const tight = plain(T.popupPlacement({ top: 200, bottom: 240, left: 0, width: 200 }, 400))
  assert.equal(tight.side, 'up')
  assert.equal(tight.maxHeight, 188)
  assert.ok(tight.maxHeight < 260)

  // No layout to measure (a test host, a detached render): leave the caller on its own style.
  assert.equal(T.popupPlacement(null, 900), null)
  assert.equal(T.popupPlacement(rect, undefined), null)
  assert.equal(T.popupPlacement({ top: NaN, bottom: 10 }, 900), null)
  // The fallback keeps the list scrollable rather than open-ended.
  assert.equal(T.dropdownStyleOf(null).maxHeight, '260px')
  assert.equal(T.dropdownStyleOf(null).position, 'fixed')
  const placed = T.dropdownStyleOf(T.popupPlacement({ top: 700, bottom: 734, left: 8, width: 240 }, 800))
  assert.equal(placed.maxHeight, '260px')
  assert.equal(placed.bottom, 104)
  assert.equal(placed.right, 'auto')
  assert.equal(placed.width, 240)
})

/** Mount one model row, open its list, and expose what the tests read off it. */
function mountRow({ groups = [], route = { provider: '', model: '', effort: '' }, rect, viewport = 900 } = {}) {
  const changes = []
  fakeWindow.innerHeight = viewport
  const view = mount(T.RouteRow, {
    label: 'worker',
    route,
    groups,
    disabled: false,
    onChange: (next) => changes.push(next),
    t,
  })
  const all = () => nodes(view.tree)
  const trigger = () => all().find((node) => node.props?.['aria-haspopup'] === 'listbox')
  const listbox = () => all().find((node) => node.props?.role === 'listbox')
  const choices = () => all().filter((node) => node.props?.role === 'option')
  const open = () => {
    // The row measures its own box before the list paints; the harness has no layout
    // engine, so the anchor's ref is handed a rect the way React would hand it a node.
    const anchor = all().find((node) => node.props?.ref !== null && typeof node.props?.ref === 'object')
    if (anchor !== undefined && rect !== undefined) anchor.props.ref.current = { getBoundingClientRect: () => rect }
    trigger().props.onClick()
  }
  return { view, changes, trigger, listbox, choices, open }
}

const ROW_GROUPS = [
  {
    id: 'nexus-deepseek',
    name: 'Nexus DeepSeek',
    models: [
      { id: 'deepseek-v4.1-flash', name: 'Flash' },
      { id: 'deepseek-v4.1-pro', name: 'Pro' },
    ],
  },
  { id: 'nexus-claude', name: 'Nexus Claude', models: [{ id: 'claude/opus:5.5', name: 'Opus 5.5' }] },
]

test('the model list flips above the row and stays clickable at the bottom of the window', () => {
  const row = mountRow({
    groups: ROW_GROUPS,
    route: { provider: 'nexus-deepseek', model: 'deepseek-v4.1-pro', effort: '' },
    rect: { top: 700, bottom: 734, left: 40, width: 320 },
    viewport: 800,
  })
  assert.equal(row.listbox(), undefined, 'the list is closed until the row is clicked')
  row.open()

  const list = row.listbox()
  assert.ok(list, 'clicking the row opens the listbox')
  // Upward, because the window bottom leaves 58px below and 688px above.
  assert.equal(list.props['data-side'], 'up')
  assert.equal(list.props.style.position, 'fixed')
  assert.equal(list.props.style.bottom, 104)
  assert.equal(list.props.style.top, 'auto')
  assert.equal(list.props.style.maxHeight, '260px')
  // Capped and scrollable: the last option is reachable instead of clipped away.
  assert.equal(list.props.style.overflowY, 'auto')
  assert.equal(list.props.style.left, 40)
  assert.equal(list.props.style.width, 400)
  // Scroll and resize are watched while it is open, and released when it closes.
  assert.ok(fakeWindow.listeners.includes('resize'))
  assert.ok(fakeWindow.listeners.includes('scroll'))
  row.view.unmount()
  assert.deepEqual(fakeWindow.listeners, [])
})

test('model lists expand independently, wrap long names and fit the viewport', (ctx) => {
  const previousWidth = fakeWindow.innerWidth
  ctx.after(() => { fakeWindow.innerWidth = previousWidth })
  const name = 'provider/' + 'long-model-name'.repeat(8)
  const groups = [{ id: 'test', name, models: [{ id: 'model', name }] }]
  for (const [viewport, left, width, expectedLeft, expectedWidth] of [
    [907, 8, 210, 8, 400],
    [907, 680, 210, 499, 400],
    [320, 24, 210, 8, 304],
    [907, 40, 480, 40, 480],
  ]) {
    fakeWindow.innerWidth = viewport
    const row = mountRow({ groups, rect: { top: 80, bottom: 110, left, width } })
    row.open()
    const style = row.listbox().props.style
    assert.equal(row.trigger().props.style.width, '100%')
    assert.equal(style.left, expectedLeft)
    assert.equal(style.width, expectedWidth)
    assert.equal(style.overflowX, 'hidden')
    assert.equal(style.overflowY, 'auto')
    assert.equal(style.gridTemplateColumns, 'minmax(0, 1fr)')
    assert.equal(style.overflowWrap, 'anywhere')
    const choice = row.choices().at(-1)
    assert.equal(choice.kids[0], name)
    assert.equal(choice.props.style.whiteSpace, 'normal')
    assert.equal(choice.props.style.overflowWrap, 'anywhere')
    row.view.unmount()
  }
})

test('the last model in the list is a real choice, and it saves that model', () => {
  const row = mountRow({
    groups: ROW_GROUPS,
    route: { provider: 'nexus-deepseek', model: 'deepseek-v4.1-pro', effort: '' },
    rect: { top: 700, bottom: 734, left: 40, width: 320 },
    viewport: 800,
  })
  row.open()
  const choices = row.choices()
  // Unset, then three models: the last one is the final provider's only model.
  assert.equal(choices.length, 4)
  const last = choices.at(-1)
  assert.equal(last.kids[0], 'Opus 5.5')
  last.props.onClick()
  assert.deepEqual(plain(row.changes), [{ provider: 'nexus-claude', model: 'claude/opus:5.5', effort: '' }])
  assert.equal(row.listbox(), undefined, 'choosing closes the list')
})

test('a row with no measurable box still opens, on the static upward-or-downward style', () => {
  const row = mountRow({ groups: ROW_GROUPS })
  row.open()
  const list = row.listbox()
  assert.ok(list)
  // No rect was supplied, so no placement was measured and the element keeps the fallback.
  assert.equal(list.props['data-side'], undefined)
  assert.equal(list.props.style.position, 'fixed')
  assert.equal(list.props.style.maxHeight, '260px')
  assert.equal(row.choices().length, 4)
  row.view.unmount()
})

test('the open model list is portalled to the document body, not the composer subtree', () => {
  portals.length = 0
  const row = mountRow({
    groups: ROW_GROUPS,
    rect: { top: 120, bottom: 154, left: 40, width: 320 },
  })
  row.open()
  // The composer's ancestors are the containing block of a fixed child (`container-type` on the
  // row, `will-change: transform` on the seat), so the list has to leave that subtree entirely.
  assert.ok(portals.length >= 1, 'opening the list mounts it through a portal')
  assert.deepEqual(
    portals.map((entry) => entry.target),
    portals.map(() => fakeDocument.body),
  )
  const portal = nodes(row.view.tree).find((node) => node.type === 'portal')
  assert.ok(portal, 'the portal node stays in the rendered tree')
  const list = portal.kids[0]
  assert.equal(list.props.role, 'listbox')
  // The body has no fixed containing block, so the measured viewport rect applies as written.
  assert.equal(list.props.style.position, 'fixed')
  assert.equal(list.props.style.top, 158)
  assert.equal(list.props.style.left, 40)
  assert.equal(list.props.style.width, 400)
  const field = nodes(portal).find((node) => node.type === 'input')
  // The filter is focused from an effect with `preventScroll`; a plain `autoFocus` would make the
  // browser scroll the composer's scroll containers to reveal the field.
  assert.equal(field.props.autoFocus, undefined)
  assert.equal(typeof field.props.ref, 'object')
  row.view.unmount()
})

test('a click inside the portalled list keeps it open, a click outside closes it', () => {
  // Rows opened by earlier tests keep their listeners; start from a clean document.
  fakeDocument.listeners = []
  const row = mountRow({ groups: ROW_GROUPS })
  row.open()
  const list = row.listbox()
  const anchor = nodes(row.view.tree).find((node) => node.props?.style?.position === 'relative')
  const trigger = {}
  const inside = {}
  const elsewhere = {}
  anchor.props.ref.current = { contains: (target) => target === trigger }
  // The list lives under `document.body`, so `box.contains` is false for its own options. Without
  // the list's own ref the pointerdown capture would close it before the option click fired.
  list.props.ref({ contains: (target) => target === inside })
  pointerDown(inside)
  assert.ok(row.listbox(), 'a pointerdown inside the list leaves it open')
  pointerDown(trigger)
  assert.ok(row.listbox(), 'a pointerdown on the trigger leaves it open')
  pointerDown(elsewhere)
  assert.equal(row.listbox(), undefined, 'a pointerdown outside closes it')
  row.view.unmount()
  assert.deepEqual(fakeDocument.listeners, [], 'unmounting releases the document listener')
})

test('the list paints above the composer menus once it is portalled', () => {
  assert.equal(T.dropdownStyle.zIndex, 1120)
  assert.equal(T.dropdownStyleOf(null).zIndex, 1120)
})

test('the allowed-tools card fills the stretched column without reporting a content height', () => {
  // The popover is a row flex box with an auto height, so it takes its cross size from the
  // children's intrinsic heights. Flexbox §9.9.1 measures a column container's intrinsic main
  // size from its children's max-content contributions, where neither `flex-basis: 0` nor
  // `height: 0` hides a fifty-row stack: a host with that many tools reported ~1400px and the
  // popover was pushed through the top of the window. Size containment is what zeroes it.
  const column = T.allowedColumnStyle
  assert.equal(column.contain, 'size')
  assert.equal(column.flexDirection, 'column')
  assert.equal(column.flex, '232 1 0px')
  assert.equal(column.minHeight, 0)
  const card = T.allowedListBoxStyle
  assert.equal(card.contain, 'size')
  // A definite pixel basis, not a percentage: `0%` degrades to `content` while the column's
  // own height is still indefinite, which is exactly the measurement being defended against.
  assert.equal(card.flex, '1 1 0px')
  assert.equal(card.minHeight, '84px')
  assert.equal(card.height, undefined)
  assert.equal(card.maxHeight, undefined)
  const list = T.allowedListStyle
  assert.equal(list.contain, 'size')
  assert.equal(list.flex, '1 1 0px')
  assert.equal(list.minHeight, 0)
  assert.equal(list.overflowY, 'auto')
  // The stretch that hands the height down is what makes the three styles above add up.
  assert.equal(T.panelStyle.alignItems, 'stretch')
  // A short window still cannot push the popover past the viewport, and the left column then
  // scrolls instead of being clipped.
  assert.equal(T.panelStyle.visibility, 'hidden')
  assert.equal(T.panelColumnStyle.display, 'grid')
  assert.equal(T.panelColumnStyle.overflowY, 'auto')
})

test('panel styles stay hidden pending measurement and use the measured fixed bounds', () => {
  assert.equal(T.panelStyleOf(null), T.panelStyle)
  const measure = T.panelStyleOf({ top: 80, left: 16, maxHeight: 417 })
  assert.equal(measure.top, 80)
  assert.equal(measure.left, 16)
  assert.equal(measure.maxHeight, 417)
  assert.equal(measure.position, 'fixed')
  assert.equal(measure.display, 'flex')
  assert.equal(measure.alignItems, 'stretch')
  assert.equal(measure.visibility, 'visible')
  assert.equal(T.panelStyle.visibility, 'hidden')
})


function modelGroups(name) {
  return [{ id: 'provider', name: 'Provider', models: [{ id: name, name }] }]
}

function directoryForTest(initialGroups = modelGroups('old')) {
  let snapshot = { groups: initialGroups, status: 'ready', error: null }
  const listeners = new Set()
  const store = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return {
    directory: { store },
    push(next) {
      snapshot = { ...snapshot, ...next }
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

function mountPicker({ directory, loadCatalog = async () => ({ ok: true, value: { groups: [] } }),
  scopes = { worker: fakeScope(), orch: fakeScope() },
  ...props
} = {}) {
  const view = mount(T.RoutePicker, {
    t,
    scopes,
    orch: scopes.orch,
    sessionId: 'S1',
    modelDirectories: directory,
    loadCatalog,
    ...props,
  })
  const open = () => nodes(view.tree).find((node) => node.type === 'button').props.onClick()
  return { view, scopes, open }
}

async function flushRoutePicker(picker) {
  picker.open()
  await settleSessionPanel()
  picker.open()
  await settleSessionPanel()
}

test('modelDirectories renders its groups without calling the catalog RPC, updates the worker row, and unsubscribes', () => {
  const host = directoryForTest()
  let calls = 0
  const picker = mountPicker({
    directory: { directoryFor: () => host.directory },
    loadCatalog: async () => {
      calls += 1
      return { ok: true, value: { groups: modelGroups('rpc') } }
    },
  })
  picker.open()
  const rows = () => nodes(picker.view.tree).filter((node) => node.type === T.RouteRow)
  assert.equal(rows().length, 1)
  assert.equal(rows()[0].props.groups[0].models[0].id, 'old')
  assert.equal(calls, 0)
  host.push({ groups: modelGroups('new') })
  assert.equal(rows()[0].props.groups[0].models[0].id, 'new')
  assert.equal(host.listenerCount(), 1)
  picker.view.unmount()
  assert.equal(host.listenerCount(), 0)
})

test('missing modelDirectories reloads on each open and ignores late responses while retaining old groups on failure', async () => {
  const responses = []
  let calls = 0
  const picker = mountPicker({
    loadCatalog: () => {
      calls += 1
      return new Promise((resolve) => responses.push(resolve))
    },
  })
  picker.open()
  await Promise.resolve()
  const first = responses.shift()
  assert.equal(typeof first, 'function')
  first({ ok: true, value: { groups: modelGroups('old') } })
  await new Promise((resolve) => setImmediate(resolve))
  const trigger = () => nodes(picker.view.tree).find((node) => node.type === 'button')
  const models = () => nodes(picker.view.tree).filter((node) => node.type === T.RouteRow)[0].props.groups[0].models.map((model) => model.id)
  assert.equal(calls, 1)
  trigger().props.onClick()
  trigger().props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls, 2)
  const second = responses.shift()
  assert.equal(typeof second, 'function')
  second({ ok: true, value: { groups: modelGroups('new') } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(models().includes('new'))
  assert.equal(models().includes('old'), false)
  trigger().props.onClick()
  trigger().props.onClick()
  await new Promise((resolve) => setImmediate(resolve))
  const failed = responses.shift()
  assert.equal(typeof failed, 'function')
  failed({ ok: false })
  await Promise.resolve()
  await Promise.resolve()
  assert.ok(models().includes('new'))
  picker.view.unmount()
})

function mountPickerFromCordis({ directory, loadCatalog }) {
  const entries = []
  const config = fakeScope()
  mod.apply({
    effect: (fn) => fn(),
    locale: { register: () => {} },
    configForms: { get: (name) => { assert.equal(name, 'orchestrator'); return config } },
    remote: { models: { catalog: loadCatalog } },
    slots: {
      inject: (_name, callback) => callback(),
      register: (options, component) => { entries.push({ options, component }) },
    },
    get(name) {
      assert.ok(name === 'modelDirectories' || name === 'remote:models', name)
      return name === 'modelDirectories' ? directory : undefined
    },
    get modelDirectories() {
      throw new Error('cannot get property "modelDirectories" without inject')
    },
  })
  const entry = entries.find((candidate) => candidate.options.name === 'conversation.input.right')
  assert.equal(entry.options.name, 'conversation.input.right')
  const view = mount(entry.component, { t, ...entry.options.inject('S1') })
  const open = () => nodes(view.tree).find((node) => node.type === 'button').props.onClick()
  const modelIds = () => nodes(view.tree)
    .filter((node) => node.type === T.RouteRow)
    .map((row) => row.props.groups[0].models[0].id)
  return { view, open, modelIds }
}

test('Cordis optional lookup reaches the host model directory without reading the strict getter', () => {
  const host = directoryForTest()
  let rpcCalls = 0
  const picker = mountPickerFromCordis({
    directory: {
      directoryFor(sessionId) {
        assert.equal(sessionId, 'S1')
        return host.directory
      },
    },
    loadCatalog: async () => { rpcCalls += 1 },
  })
  picker.open()
  assert.deepEqual(picker.modelIds(), ['old'])
  host.push({ groups: modelGroups('new') })
  assert.deepEqual(picker.modelIds(), ['new'])
  assert.equal(rpcCalls, 0)
  assert.equal(host.listenerCount(), 1)
  picker.view.unmount()
  assert.equal(host.listenerCount(), 0)
})

test('Cordis optional lookup keeps the RPC fallback when the directory service is absent', async () => {
  let rpcCalls = 0
  const picker = mountPickerFromCordis({
    loadCatalog: async () => {
      rpcCalls += 1
      return { ok: true, value: { groups: modelGroups('rpc') } }
    },
  })
  assert.equal(rpcCalls, 0)
  picker.open()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(rpcCalls, 1)
  assert.deepEqual(picker.modelIds(), ['rpc'])
  picker.view.unmount()
})

test('the body portal respects the host top inset for centered and near-header triggers', (t) => {
  const viewportHeight = 900
  const topSafe = 92
  const root = {}
  const saved = { height: fakeWindow.innerHeight, width: fakeWindow.innerWidth, documentElement: fakeDocument.documentElement }
  fakeWindow.innerHeight = viewportHeight
  fakeWindow.innerWidth = 1200
  fakeDocument.documentElement = root
  fakeWindow.getComputedStyle = (element) => ({ getPropertyValue(name) {
    assert.equal(element, root)
    assert.equal(name, '--dsh-frame-overlay-top')
    return topSafe + 'px'
  } })
  t.after(() => {
    fakeWindow.innerHeight = saved.height
    fakeWindow.innerWidth = saved.width
    fakeDocument.documentElement = saved.documentElement
    delete fakeWindow.getComputedStyle
  })

  for (const [top, side] of [[493, 'up'], [44, 'down']]) {
    const picker = mountPicker({ sessionId: undefined })
    t.after(picker.view.unmount)
    const trigger = picker.view.tree.kids[0]
    trigger.props.ref.current = { getBoundingClientRect: () => ({ top, bottom: top + 34, right: 680 }) }
    picker.open()
    const portal = nodes(picker.view.tree).find((node) => node.type === 'portal')
    const dialog = portal.kids[0]
    assert.equal(portal.props.target, fakeDocument.body)
    assert.equal(dialog.props['data-side'], side)
    assert.equal(dialog.props.style.top, topSafe)
    assert.ok(dialog.props.style.top + dialog.props.style.maxHeight <= viewportHeight - 8)
    assert.equal(dialog.props.style.visibility, 'visible')
  }
  const tiny = T.panelPlacement({ top: 140, bottom: 174, right: 680 }, 240, 1200, topSafe)
  assert.equal(tiny.side, 'down')
  assert.equal(tiny.maxHeight, 50)
  assert.equal(tiny.top + tiny.maxHeight, 232)
  assert.equal(T.panelRoom(undefined, viewportHeight), null)
  // A vertical scrollbar must never turn into a sideways one in the left column.
  assert.equal(T.panelColumnStyle.gridTemplateColumns, 'minmax(0, 1fr)')
  assert.equal(T.panelColumnStyle.overflowX, 'hidden')
  assert.equal(T.panelColumnStyle.overflowY, 'auto')
  assert.equal(T.panelColumnStyle.gap, '8px')
})


test('frame headers affect the safe top only when they overlap the widened panel columns', (test) => {
  const saved = { width: fakeWindow.innerWidth, query: fakeDocument.querySelectorAll }
  fakeWindow.innerWidth = 1400
  test.after(() => {
    fakeWindow.innerWidth = saved.width
    if (saved.query === undefined) delete fakeDocument.querySelectorAll
    else fakeDocument.querySelectorAll = saved.query
  })
  const rect = { top: 700, bottom: 734, right: 900 }
  // The 500px left column reaches back to x=400, so only a header that still overlaps it (or
  // the 232px right column) can push the safe top down.
  for (const [left, right, expected] of [[200, 300, 56], [420, 460, 120], [1132, 1200, 56]]) {
    fakeDocument.querySelectorAll = () => [{
      getBoundingClientRect: () => ({ left, right, width: right - left, top: 0, bottom: 120, height: 120 }),
    }]
    const picker = mountPicker({ sessionId: undefined })
    nodes(picker.view.tree).find((node) => node.type === 'button').props.ref.current = {
      getBoundingClientRect: () => rect,
    }
    picker.open()
    const panel = nodes(picker.view.tree).find((node) => node.props?.['data-panel'] === 'orchestrator-settings')
    assert.equal(panel.props.style.top, expected)
    picker.view.unmount()
  }
})

test('734px panels grow left of the trigger, stay within viewport edges and keep their width on toggle', (test) => {
  assert.equal(T.panelStyle.width, 'min(734px, calc(100vw - 16px))')
  assert.equal(T.expandedPanelWidth, 734)
  assert.equal(T.panelColumnStyle.flex, '500 1 0px')
  const centered = { top: 700, bottom: 734, right: 900 }
  const original = T.panelPlacement(centered, 900, 1400, 56, 450, 574)
  const widened = T.panelPlacement(centered, 900, 1400, 56, 450)
  assert.equal(original.left, centered.right - 340)
  assert.equal(widened.left, centered.right - 500)
  assert.equal(widened.left, original.left - 160)
  assert.equal(widened.left + 500, original.left + 340)
  assert.equal(T.panelPlacement({ ...centered, right: undefined }, 900, 1400).left, 8)
  const rect = { top: 700, bottom: 734, right: 1180 }
  for (const viewport of [320, 574, 734, 740, 834, 1200, 1600]) {
    for (const right of [20, rect.right]) {
      const placement = T.panelPlacement({ ...rect, right }, 900, viewport, 56, 450)
      const style = T.panelStyleOf(placement)
      assert.ok(style.left >= 8)
      assert.ok(style.left + Math.min(734, viewport - 16) <= viewport - 8)
      assert.equal(style.width, 'min(734px, calc(100vw - 16px))')
    }
  }
  const oldWidth = fakeWindow.innerWidth
  fakeWindow.innerWidth = 1200
  test.after(() => { fakeWindow.innerWidth = oldWidth })
  const scope = fakeScope()
  const picker = mountPicker({ sessionId: undefined, scopes: { worker: fakeScope(), orch: scope } })
  test.after(picker.view.unmount)
  nodes(picker.view.tree).find((node) => node.type === 'button').props.ref.current = {
    getBoundingClientRect: () => rect,
  }
  picker.open()
  const panel = () => nodes(picker.view.tree).find((node) => node.props?.['data-panel'] === 'orchestrator-settings')
  const initial = { ...panel().props.style }
  assert.equal(initial.left, 458)
  scope.externalSet({ scenarioRoutingEnabled: true })
  assert.deepEqual(plain(panel().props.style), plain(initial))
  assert.equal(panel().kids[0].props.style.flex, '500 1 0px')
  scope.externalSet({ scenarioRoutingEnabled: false })
  assert.deepEqual(plain(panel().props.style), plain(initial))
  assert.equal(T.allowedColumnStyle.flex, '232 1 0px')
})

// ---- Agent Preset triad, compact summary bar & Master-Detail scenario workbench ------------------

const sampleAgentPresets = [
  { id: 'standard', isDefault: true, name: 'Standard', description: 'Native tool execution' },
  { id: 'worker-ptc', isDefault: false, name: 'Worker PTC', description: 'Code mode worker' },
  { id: 'broken-preset', isDefault: false, name: 'Broken', broken: 'missing plugin' },
]

test('default subagent renders 5:2:3 triad with Agent Preset persistence, PTC badge, broken option and fork notice', async (test) => {
  const orch = fakeScope({ initial: { delegateInheritContextEnabled: true, workerAgentPreset: '' } })
  const official = fakeScope({ initial: { defaultModel: { provider: 'provider', model: 'alternate' } } })
  const worker = fakeScope({ initial: { workerReasoningEffort: 'high' } })
  const picker = mountPicker({
    sessionId: undefined,
    scopes: { worker, official, orch },
    loadCatalog: async () => ({ ok: true, value: { groups: workspaceGroups } }),
    loadAgentPresets: async () => ({ ok: true, value: { presets: sampleAgentPresets } }),
  })
  test.after(picker.view.unmount)
  picker.open()
  await settleSessionPanel()

  const route = mountPickerChild(picker.view, (node) => node.type === T.RouteRow)
  test.after(route.unmount)
  assert.equal(route.tree.props['data-row'], 'worker-default-route')
  const triad = nodes(route.tree).find((node) => node.props?.['data-layout'] === 'worker-triad')
  // Equal outer tracks: the model button and the Agent Preset box share one width, so the
  // default subagent row lines up with the blocks below it in the left column.
  assert.equal(triad.props.style.gridTemplateColumns, 'minmax(0, 3fr) minmax(0, 2fr) minmax(0, 3fr)')
  for (const track of nodes(triad)) {
    if (track.props?.style?.display !== 'grid') continue
    assert.equal(track.props.style.minWidth, 0, 'no triad cell may widen the left column')
  }
  assert.equal(nodes(route.tree).find((node) => node.props?.['data-notice'] === 'worker-preset-fork'), undefined)

  const presetSelect = mountPickerChild(route, (node) => node.type === T.AgentPresetSelect)
  test.after(presetSelect.unmount)
  // The preset dropdown is the shared CustomSelect: open it and read its portalled options.
  const dropdown = mountPickerChild(presetSelect, (node) => node.type === T.CustomSelect)
  test.after(dropdown.unmount)
  const trigger = () => nodes(dropdown.tree).find((node) => node.props?.['data-custom-select'] === 'trigger')
  const options = () => nodes(dropdown.tree).filter((node) => node.props?.role === 'option')
  const pick = async (value) => {
    if (trigger().props['aria-expanded'] !== true) trigger().props.onClick()
    await options().find((opt) => opt.props['data-value'] === value).props.onClick()
  }
  trigger().props.onClick()
  assert.deepEqual(options().map((opt) => opt.props['data-value']), ['', 'standard', 'worker-ptc', 'broken-preset'])
  assert.equal(options()[3].props.disabled, true)
  assert.match(options()[3].kids[0], /route\.presetBroken/)
  assert.match(options()[2].kids[0], /PTC/)
  // A broken preset cannot be chosen.
  const before = orch.calls.length
  options()[3].props.onClick()
  assert.equal(orch.calls.length, before)

  // Select independent PTC preset -> writes globally, renders PTC badge and fork conflict notice.
  await pick('worker-ptc')
  assert.equal(orch.calls.length, 0)
  await flushRoutePicker(picker)
  assert.deepEqual(plain(orch.calls.at(-1).ops), [{ op: 'set', path: ['workerAgentPreset'], value: 'worker-ptc' }])
  assert.equal(orch.getSnapshot().value.workerAgentPreset, 'worker-ptc')
  assert.ok(nodes(route.tree).find((node) => node.type === T.PtcBadge))
  const notice = nodes(route.tree).find((node) => node.props?.['data-notice'] === 'worker-preset-fork')
  assert.equal(notice.kids[0], 'route.presetForkNotice')

  // Switching back to inherit clears the fork notice and badge.
  await pick('')
  assert.equal(orch.calls.length, 1)
  await flushRoutePicker(picker)
  assert.equal(orch.getSnapshot().value.workerAgentPreset, '')
  assert.equal(nodes(route.tree).find((node) => node.props?.['data-notice'] === 'worker-preset-fork'), undefined)
  assert.equal(nodes(route.tree).find((node) => node.type === T.PtcBadge), undefined)
})

test('apply wires ctx.remote.agentPresets.list gracefully and retains unknown saved preset IDs on failure', async (test) => {
  const cleanups = []
  let register
  mod.apply({
    effect: (setup) => cleanups.push(setup()),
    locale: { register() {} },
    slots: { inject: (_name, cb) => cb(), register: (spec) => { if (spec.name === 'conversation.input.right') register = spec } },
    configForms: { get: () => fakeScope() },
    remote: {
      $mount: async () => () => {},
      models: { catalog: async () => ({ ok: true, value: { groups: workspaceGroups } }) },
      agentPresets: { list: async () => ({ ok: true, value: { presets: sampleAgentPresets } }) },
    },
  })
  test.after(async () => {
    for (const cleanup of cleanups) if (typeof cleanup === 'function') await cleanup()
  })
  const props = register.inject('S1')
  const roster = await props.loadAgentPresets()
  assert.equal(roster.ok, true)
  assert.equal(roster.value.presets.length, 3)

  const orch = fakeScope({ initial: { workerAgentPreset: 'custom-ptc' } })
  const picker = mountPicker({
    sessionId: undefined,
    scopes: { worker: fakeScope(), orch },
    loadCatalog: async () => ({ ok: true, value: { groups: workspaceGroups } }),
    loadAgentPresets: async () => { throw new Error('remote unavailable') },
  })
  test.after(picker.view.unmount)
  picker.open()
  await settleSessionPanel()
  const route = mountPickerChild(picker.view, (node) => node.type === T.RouteRow)
  test.after(route.unmount)
  const select = mountPickerChild(route, (node) => node.type === T.AgentPresetSelect)
  test.after(select.unmount)
  const dropdown = mountPickerChild(select, (node) => node.type === T.CustomSelect)
  test.after(dropdown.unmount)
  const trigger = () => nodes(dropdown.tree).find((node) => node.props?.['data-custom-select'] === 'trigger')
  // An unknown saved id stays on the trigger and stays replaceable after the roster fails.
  assert.equal(select.tree.props.value, 'custom-ptc')
  assert.equal(trigger().props['data-value'], 'custom-ptc')
  trigger().props.onClick()
  const values = nodes(dropdown.tree).filter((node) => node.props?.role === 'option').map((opt) => opt.props['data-value'])
  assert.deepEqual(values, ['', 'custom-ptc'])
})

test('session mode persists workerAgentPreset via the 13-field session Remote', async (test) => {
  let state = sessionState('S1', true, ['delegate'], 3, true, {
    workerRoute: { provider: 'provider', model: 'worker' },
    workerAgentPreset: '',
    scenarioRoutingEnabled: true,
    scenarioRoutingEntries: [{ scenario: 'Batch', provider: 'provider', model: 'worker' }],
  })
  const calls = []
  const sessionRemote = {
    async call(method, ...args) {
      calls.push(plain([method, ...args]))
      if (method === 'get') return state
      assert.equal(method, 'setConfig')
      const config = { ...state.config, ...plain(args[1]) }
      state = sessionState('S1', true, config.allowedTools, state.revision + 1, true, config)
      return state
    },
  }
  const picker = mountPicker({
    sessionId: 'S1',
    sessionRemote,
    scopes: { worker: fakeScope(), orch: fakeScope() },
    loadCatalog: async () => ({ ok: true, value: { groups: workspaceGroups } }),
    loadAgentPresets: async () => ({ ok: true, value: { presets: sampleAgentPresets } }),
  })
  test.after(picker.view.unmount)
  picker.open()
  await settleSessionPanel()

  const route = mountPickerChild(picker.view, (node) => node.type === T.RouteRow)
  test.after(route.unmount)
  const select = mountPickerChild(route, (node) => node.type === T.AgentPresetSelect)
  test.after(select.unmount)
  const dropdown = mountPickerChild(select, (node) => node.type === T.CustomSelect)
  test.after(dropdown.unmount)
  nodes(dropdown.tree).find((node) => node.props?.['data-custom-select'] === 'trigger').props.onClick()
  const before = calls.length
  await nodes(dropdown.tree).find((node) => node.props?.role === 'option' &&
    node.props['data-value'] === 'worker-ptc').props.onClick()
  assert.equal(calls.length, before)
  await flushRoutePicker(picker)
  assert.deepEqual(calls.find((call) => call[0] === 'setConfig'), ['setConfig', 'S1', { workerAgentPreset: 'worker-ptc' }, 3])
  assert.equal(state.config.workerAgentPreset, 'worker-ptc')
})

test('master-detail scenario modal supports empty quick-chips, segmented toggle, agentPreset triad and fork notice', async (test) => {
  const orch = fakeScope({
    initial: {
      delegateInheritContextEnabled: true,
      workerAgentPreset: 'standard',
      scenarioRoutingEnabled: false,
      scenarioRoutingEntries: [],
    },
  })
  const remote = {
    scope: orch,
    get calls() {
      return orch.calls.map(({ ops }) => ['mutate', 'orch', Object.fromEntries(ops.map(({ path, value }) => [
        path[0] === 'scenarioRoutingEnabled' ? 'enabled' : 'entries', plain(value),
      ]))])
    },
    async call(method, id) {
      assert.equal(method, 'get')
      return sessionState(id, false)
    },
  }
  const panel = mountScenarioSettings(test, {
    sessionRemote: remote,
    loadAgentPresets: async () => ({ ok: true, value: { presets: sampleAgentPresets } }),
  })
  await settleSessionPanel()

  let focusedTrigger = 0
  panel.summary().props.ref.current = { focus: () => { focusedTrigger += 1 } }
  assert.equal(panel.summary().props['data-enabled'], 'false')
  assert.equal(panel.summary().props['aria-expanded'], false)
  let modal = panel.openModal()
  assert.equal(panel.summary().props['aria-expanded'], true)
  assert.equal(modal.all().find((node) => node.props?.['data-scope-badge'] === 'global')?.kids[0], 'scenarioRouting.scopeGlobal')
  assert.equal(modal.all().some(node => node.props?.['data-status-badge']), false)
  assert.equal(modal.all().filter((node) => node.props?.['data-action'] === 'quick-add-preset').length, 6)

  modal.quickChip('batch').props.onClick()
  await settleSessionPanel()
  assert.equal(modal.items().length, 1)
  assert.equal(modal.items()[0].props['aria-pressed'], true)
  assert.ok(modal.all().some(node => /^3px solid var\(--dsw-alias-link/.test(node.props?.style?.borderLeft)))
  assert.equal(modal.preview(), undefined)

  let presetSelect = mountPickerChild(modal.view, (node) => node.type === T.AgentPresetSelect)
  test.after(presetSelect.unmount)
  let dropdown = mountPickerChild(presetSelect, (node) => node.type === T.CustomSelect)
  test.after(dropdown.unmount)
  const bindPreset = () => {
    presetSelect = mountPickerChild(modal.view, (node) => node.type === T.AgentPresetSelect)
    test.after(presetSelect.unmount)
    dropdown = mountPickerChild(presetSelect, (node) => node.type === T.CustomSelect)
    test.after(dropdown.unmount)
  }
  const trigger = () => nodes(dropdown.tree).find((node) => node.props?.['data-custom-select'] === 'trigger')
  const pick = async (value) => {
    if (trigger().props['aria-expanded'] !== true) trigger().props.onClick()
    await nodes(dropdown.tree).find((opt) => opt.props?.role === 'option' &&
      opt.props['data-value'] === value).props.onClick()
  }
  const reopenModal = async () => {
    modal = await closeAndReopenScenario(panel)
    bindPreset()
  }
  assert.equal(modal.forkNotice(), undefined)
  await pick('worker-ptc')
  assert.equal(modal.forkNotice().kids[0], 'scenarioRouting.presetForkNotice')
  assert.equal(orch.calls.length, 0)
  await reopenModal()
  assert.equal(lastScenarioWrite(remote).entries[0].agentPreset, 'worker-ptc')

  await pick(T.INHERIT_AGENT_PRESET_SENTINEL)
  assert.equal(modal.forkNotice(), undefined)
  await reopenModal()
  assert.equal(lastScenarioWrite(remote).entries[0].agentPreset, T.INHERIT_AGENT_PRESET_SENTINEL)

  await pick('')
  await reopenModal()
  assert.equal('agentPreset' in lastScenarioWrite(remote).entries[0], false)

  const backdrop = {}
  modal.overlay().props.onClick({ target: {}, currentTarget: backdrop })
  assert.ok(panel.modalNode())
  modal.overlay().props.onClick({ target: backdrop, currentTarget: backdrop })
  assert.equal(panel.modalNode(), undefined)
  assert.ok(panel.mainNode())
  assert.equal(focusedTrigger, 4)
})

test('summary shows only active routes with individual effective PTC badges', (test) => {
  const rows = ['', '__inherit__', 'standard', 'worker-ptc', 'disabled'].map((agentPreset, id) => ({
    id, enabled: id !== 4, agentPreset, scenario: `Description ${id}`, scenarioLabel: id ? `Tag ${id}` : '',
    route: { provider: 'provider', model: 'worker', effort: 'high' },
  }))
  const view = mount(T.ScenarioRoutingSection, {
    routing: { rows, editable: true }, groups: workspaceGroups,
    agentPresets: sampleAgentPresets, defaultAgentPreset: 'worker-ptc', t: key => T.zh[key],
  })
  test.after(view.unmount)
  const lines = nodes(view.tree).filter(node => node.props?.['data-row'] === 'scenario-summary')
  assert.deepEqual(lines.map(line => line.props.title), [
    'Default worker (PTC) · high · Description 0', 'Default worker · high · Tag 1',
    'Default worker · high · Tag 2', 'Default worker (PTC) · high · Tag 3',
  ])
  assert.deepEqual(lines.map(line => nodes(line).some(node => node.type === T.PtcBadge)), [true, false, false, true])
  for (const line of lines) {
    assert.equal(line.props.style.gridTemplateColumns, 'min(10em, 34%) minmax(0, 1fr) min(10em, 34%)')
    const [model, effort, label] = line.kids
    assert.equal(model.props.style.minWidth, 0)
    assert.equal(effort.props.style.textAlign, 'center')
    assert.equal(effort.kids[0], 'high')
    assert.equal(label.props.style.textAlign, 'right')
    assert.equal(label.props.style.textOverflow, 'ellipsis')
    assert.equal(label.props.style.whiteSpace, 'nowrap')
  }
  assert.equal(lines[0].kids[2].kids[0], 'Description 0')
})

test('the summary bar and its section never let long model names widen the left column or push the management button', async (test) => {
  const longModels = [{
    id: 'provider',
    models: [
      { id: 'worker', name: 'DeepSeek V4.1 Pro Ultra Long Reasoning Model Identifier' },
      { id: 'alternate', name: 'Claude Opus 5.5 Extended Thinking Preview Build' },
      { id: 'third', name: 'Gemini 3 Pro Experimental Long Context Variant' },
    ],
  }]
  const remote = fakeScenarioRemote({
    enabled: true,
    entries: [
      { scenario: 'Batch jobs', provider: 'provider', model: 'worker' },
      { scenario: 'Refactor', provider: 'provider', model: 'alternate' },
      { scenario: 'Debug', provider: 'provider', model: 'third' },
    ],
  })
  const panel = mountScenarioSettings(test, {
    sessionRemote: remote,
    loadCatalog: async () => ({ ok: true, value: { groups: longModels } }),
  })
  await settleSessionPanel()

  // The section itself is one column pinned to its own width, so nothing inside it can widen
  // the left column and drag the heading above it out of view.
  const sectionStyle = panel.section.tree.props.style
  assert.equal(panel.section.tree.props['data-section'], 'scenario-model-routing')
  assert.equal(sectionStyle.display, 'grid')
  assert.equal(sectionStyle.gridTemplateColumns, 'minmax(0, 1fr)')
  assert.equal(sectionStyle.minWidth, 0)
  assert.equal(sectionStyle.width, '100%')

  const bar = panel.summary()
  assert.equal(bar.props.style.minWidth, 0)
  assert.equal(bar.props.style.maxWidth, '100%')
  assert.equal(bar.props.style.width, '100%')
  assert.equal(bar.props.style.overflow, 'hidden')

  // The text block takes a definite zero basis, so the trailing "管理 ›" is never pushed out.
  const [textBlock, manage] = bar.kids
  assert.equal(textBlock.props.style.flex, '1 1 0px')
  assert.equal(textBlock.props.style.minWidth, 0)
  assert.equal(textBlock.props.style.overflow, 'hidden')
  const summaryText = nodes(bar).find((node) => node.props?.['data-summary-text'] === 'true')
  assert.equal(summaryText.props.style.minWidth, 0)
  assert.equal(summaryText.props.style.overflow, 'hidden')
  assert.equal(summaryText.props.style.textOverflow, 'ellipsis')
  assert.equal(summaryText.props.style.whiteSpace, 'nowrap')
  assert.equal(manage.props.style.flex, 'none')
  assert.equal(nodes(bar).filter(node => node.props?.['data-row'] === 'scenario-summary').length, 3)
  assert.match(summaryText.kids[0], /DeepSeek V4\.1 Pro Ultra Long Reasoning Model Identifier/)

  assert.equal(panel.toggle(), undefined)
})

test('the left column is 500px wide, the default subagent triad is 3:2:3 and the patrol pair keeps one row', async (test) => {
  assert.equal(T.panelStyle.width, 'min(734px, calc(100vw - 16px))')
  assert.equal(T.expandedPanelWidth, 734)
  assert.equal(T.panelColumnStyle.flex, '500 1 0px')
  assert.equal(T.allowedColumnStyle.flex, '232 1 0px')

  const picker = mountPicker({
    sessionId: undefined,
    scopes: {
      official: fakeScope({ initial: { defaultModel: { provider: 'provider', model: 'alternate' } } }),
      worker: fakeScope({ initial: { workerReasoningEffort: '' } }),
      orch: fakeScope(),
    },
    loadCatalog: async () => ({ ok: true, value: { groups: workspaceGroups } }),
  })
  test.after(picker.view.unmount)
  picker.open()
  await settleSessionPanel()

  const left = nodes(picker.view.tree).find((node) => node.props?.['data-panel'] === 'orchestrator-settings').kids[0]
  assert.equal(left.props.style.flex, '500 1 0px')
  assert.equal(left.props.style.gridTemplateColumns, 'minmax(0, 1fr)')
  assert.equal(left.props.style.minWidth, 0)

  const route = mountPickerChild(picker.view, (node) => node.type === T.RouteRow)
  test.after(route.unmount)
  const triad = nodes(route.tree).find((node) => node.props?.['data-layout'] === 'worker-triad')
  assert.equal(triad.props.style.gridTemplateColumns, 'minmax(0, 3fr) minmax(0, 2fr) minmax(0, 3fr)')
  // The two outer tracks are equal, so the model box and the Agent Preset box share one width.
  const tracks = triad.props.style.gridTemplateColumns.match(/minmax\(0, (\d+(?:\.\d+)?)fr\)/g)
  assert.equal(tracks.length, 3)
  assert.equal(tracks[0], tracks[2])

  const supervise = nodes(left).find((node) => node.props?.['data-section'] === 'subagent-behavior')
  assert.equal(supervise.props.className, 'dsh-orch-summary-bar')
  assert.equal(supervise.props.style.borderRadius, '8px')
  assert.equal(supervise.kids[0].props.style.textOverflow, 'ellipsis')
  assert.equal(supervise.kids[1].kids[1].props.className, 'dsh-orch-summary-arrow')
})

test('the scenario modal narrows its list pane and shows only the scenario title and its switch', async (test) => {
  const remote = fakeScenarioRemote({
    enabled: true,
    entries: [
      { scenario: 'Batch jobs', provider: 'provider', model: 'worker', reasoningEffort: 'high', agentPreset: 'worker-ptc' },
      { scenario: 'A custom scenario description that is far too long to fit on one line', provider: 'provider', model: 'alternate' },
    ],
  })
  const panel = mountScenarioSettings(test, {
    sessionRemote: remote,
    loadAgentPresets: async () => ({ ok: true, value: { presets: sampleAgentPresets } }),
  })
  await settleSessionPanel()
  const modal = panel.openModal()

  const body = modal.all().find((node) => node.props?.style?.gridTemplateColumns?.startsWith('minmax(196px'))
  assert.ok(body, 'the modal body narrows the list pane')
  assert.equal(body.props.style.gridTemplateColumns, 'minmax(196px, 28%) minmax(0, 1fr)')

  const [first, second] = modal.items()
  assert.equal(modal.items().length, 2)
  for (const item of modal.items()) {
    assert.equal(item.props.style.textOverflow, 'ellipsis')
    assert.equal(item.props.style.minWidth, 0)
    assert.equal(item.props.style.overflow, 'hidden')
  }

  assert.deepEqual(first.kids, ['Batch jobs'])
  assert.equal(first.props.style.fontWeight, 600)
  assert.equal(second.props.style.fontWeight, 400)
  assert.equal(modal.switches().length, 2)
  assert.equal(modal.switches()[0].props.checked, true)
  assert.equal(nodes(first).some(node => node.type === T.PtcBadge), false)
})

test('an incomplete row keeps the scenario title and shows validation in its editor', async (test) => {
  const remote = fakeScenarioRemote({ enabled: true, entries: [] })
  const panel = mountScenarioSettings(test, { sessionRemote: remote })
  await settleSessionPanel()
  const modal = panel.openModal()
  modal.add().props.onClick()
  assert.equal(modal.items().length, 1)
  assert.deepEqual(modal.items()[0].kids, ['scenarioRouting.preset.batch'])
  assert.equal(modal.validation('model').kids[0], 'scenarioRouting.modelRequired')
})

test('the plugin page mounts through the registered slot with global scopes and no session', () => {
  const regs = []
  mod.apply({
    effect: (fn) => fn(),
    locale: { register() {} },
    configForms: { get: () => fakeScope() },
    remote: { models: { catalog: async () => ({ ok: true, value: { groups: modelGroups('rpc') } }) } },
    slots: { inject: (_n, cb) => cb(), register: (opts, comp) => regs.push({ opts, comp }) },
  })
  for (const name of ['plugins.bundle.config', 'plugins.row.config']) {
    const reg = regs.find((r) => r.opts.name === name)
    const injected = reg.opts.inject()
    const slot = reg.comp({ t, ...injected, view: 'page' })
    assert.equal(slot.type, T.PluginSettingsPage)
    const view = mount(slot.type, slot.props)
    const root = nodes(view.tree).find((node) => node.props?.['data-panel'] === 'orchestrator-plugin-settings')
    assert.ok(root, name)
    assert.equal(root.props['data-scope'], 'global')
    assert.equal(nodes(view.tree).some((node) => node.props?.sessionRemote !== undefined), false)
    view.unmount()
  }
})

// ---- Plugin detail page --------------------------------------------------------------------
// The page mounts through the registered slot component exactly as the host does: inject()
// supplies the two global scopes and the two loaders, and no session id ever reaches it.

const flushPage = () => new Promise((resolve) => setImmediate(resolve))

function mountPluginPage({
  worker = fakeScope(),
  official = fakeScope({ initial: { defaultModel: { provider: 'provider', model: 'rpc' } } }),
  orch = fakeScope(),
  loadCatalog = async () => ({ ok: true, value: { groups: modelGroups('rpc') } }),
  loadAgentPresets = async () => ({ ok: true, value: { presets: [{ id: 'reviewer', name: 'Reviewer' }] } }),
} = {}) {
  const scopes = { worker, official, orch }
  const view = mount(T.PluginSettingsPage, { t, scopes, orch, loadCatalog, loadAgentPresets })
  return {
    view,
    scopes,
    worker,
    official,
    orch,
    all: () => nodes(view.tree),
    root: () => nodes(view.tree).find((node) => node.props?.['data-panel'] === 'orchestrator-plugin-settings'),
    row: () => nodes(view.tree).find((node) => node.type === T.RouteRow),
    section: () => nodes(view.tree).find((node) => node.type === T.ScenarioRoutingSection),
    tools: () => nodes(view.tree).find((node) => node.type === T.PluginAllowedToolsPanel),
    switchFor: (field) => nodes(view.tree).find((node) => node.props?.field === field),
    unmount: () => view.unmount(),
  }
}

// The page hands its own components to the host as elements; rendering the ones that can hold a
// control of their own shows every switch the user can actually reach on this surface.
const PAGE_COMPONENTS = [
  T.PluginPageCard, T.SettingSwitch, T.EnableSwitch, T.ScenarioRoutingSection,
  T.PluginAllowedToolsPanel, T.SuperviseIntervalField, T.SuperviseCountField, T.SuperviseReasoningField, T.RouteRow,
]

function expandedNodes(tree, out = [], seen = new Set()) {
  for (const node of nodes(tree)) {
    out.push(node)
    if (typeof node.type !== 'function' || !PAGE_COMPONENTS.includes(node.type) || seen.has(node)) continue
    seen.add(node)
    let child
    try {
      child = mount(node.type, node.props)
    } catch {
      continue
    }
    expandedNodes(child.tree, out, seen)
    child.unmount()
  }
  return out
}

const HIDDEN_GLOBAL_FIELDS = [
  'superviseEnabled', 'superviseNotifyOnNoProgress', 'restoreTodoOnSupervision',
]

const styleValues = (list) => {
  const values = []
  for (const node of list) {
    const style = node.props?.style
    if (style === null || typeof style !== 'object') continue
    for (const value of Object.values(style)) if (typeof value === 'string') values.push(value)
  }
  return values
}

test('the slot answers the summary view with a localized one-liner and otherwise renders the page', () => {
  const props = { t, scopes: { worker: fakeScope(), orch: fakeScope() }, orch: fakeScope() }
  assert.equal(T.PluginSettingsSlot({ ...props, view: 'summary' }), 'pluginPage.summary')
  const page = T.PluginSettingsSlot({ ...props })
  assert.equal(page.type, T.PluginSettingsPage)
  assert.equal(T.PluginSettingsSlot({ ...props, view: 'page' }).type, T.PluginSettingsPage)
  for (const dictionary of [T.zh, T.en]) {
    for (const key of Object.keys(dictionary).filter((name) => name.startsWith('pluginPage.'))) {
      assert.ok(dictionary[key].trim(), key)
    }
  }
  assert.notEqual(T.zh['pluginPage.summary'], T.en['pluginPage.summary'])
  const zhKeys = Object.keys(T.zh).filter((key) => key.startsWith('pluginPage.')).sort()
  assert.deepEqual(zhKeys, Object.keys(T.en).filter((key) => key.startsWith('pluginPage.')).sort())
})

test('the plugin page lays out six cards with the five advanced switches inline and no session control', () => {
  const page = mountPluginPage()
  const root = page.root()
  assert.equal(root.props['data-scope'], 'global')
  assert.equal(root.props.className, 'dsh-orch-page')
  assert.deepEqual(page.all().filter((node) => node.type === T.PluginPageCard).map((node) => node.props.section),
    ['master', 'worker', 'scenario', 'supervise', 'advanced', 'allowed-tools'])

  const deep = expandedNodes(page.view.tree)
  assert.deepEqual(deep.filter((node) => node.props?.['data-setting'] !== undefined)
    .map((node) => node.props['data-setting']), [
    'enabled',
    'mainAgentCollaborationEnabled',
    'worktreeIsolationEnabled', 'deleteWorktreeAfterMerge', 'immediateConfigApply', 'delegateInheritContextEnabled', 'peerReadOnlyConsultEnabled',
  ])
  // The four backend-owned fields never get a control of their own anywhere on this surface.
  for (const hidden of HIDDEN_GLOBAL_FIELDS) {
    assert.equal(deep.some((node) => node.props?.['data-setting'] === hidden), false, hidden)
    assert.equal(deep.some((node) => node.props?.field === hidden), false, hidden)
    assert.equal(deep.some((node) => node.props?.section === hidden), false, hidden)
    assert.equal(deep.some((node) => node.props?.key === hidden), false, hidden)
  }
  // No session switch, no secondary dialog, no conversation-only column.
  assert.equal(deep.some((node) => node.props?.['data-scope'] === 'session-tools'), false)
  assert.equal(deep.some((node) => node.props?.['data-action'] === 'more-settings'), false)
  assert.equal(deep.some((node) => node.type === T.MoreSettingsPanel), false)
  assert.equal(deep.some((node) => node.type === T.AllowedToolsPanel), false)
  assert.equal(deep.some((node) => node.props?.sessionRemote !== undefined), false)
  assert.equal(page.all().some((node) => node.type === T.PluginAllowedToolsPanel), true)
  // The advanced switches sit inline on the page instead of behind the panel's "more" dialog.
  const advanced = page.all().find((node) => node.props?.['data-section'] === 'advanced-switches')
  assert.equal(advanced.props.className, 'dsh-orch-page-switches')
  assert.deepEqual(nodes(advanced).filter((node) => node.type === T.SettingSwitch).map((node) => node.props.field),
    plain(T.moreFields.map(([field]) => field)))
  for (const [, prefix] of T.moreFields) {
    assert.ok(T.zh[prefix + '.label'].trim())
    assert.ok(T.zh[prefix + '.hint'].trim())
    assert.ok(T.en[prefix + '.label'].trim())
    assert.ok(T.en[prefix + '.hint'].trim())
  }
  page.unmount()
})

test('the plugin page loads the model catalog and the agent presets without a session id', async () => {
  let catalogCalls = 0
  let presetCalls = 0
  const page = mountPluginPage({
    loadCatalog: async () => { catalogCalls += 1; return { ok: true, value: { groups: modelGroups('rpc') } } },
    loadAgentPresets: async () => {
      presetCalls += 1
      return { ok: true, value: { presets: [{ id: 'reviewer', name: 'Reviewer' }] } }
    },
  })
  await flushPage()
  await flushPage()
  // Both loaders run exactly once, and only after the page committed its first effects.
  assert.equal(catalogCalls, 1)
  assert.equal(presetCalls, 1)
  const row = page.row()
  assert.deepEqual(plain(row.props.groups), plain(modelGroups('rpc')))
  assert.deepEqual(plain(row.props.agentPresets), plain([{ id: 'reviewer', isDefault: false, name: 'Reviewer' }]))
  assert.equal(row.props.disabled, false)
  // A stored preset still renders before the roster lands, and stays after it does.
  assert.equal(page.all().some((node) => node.props?.sessionId !== undefined), false)
  page.unmount()
})

test('the plugin page degrades visibly when the catalog or the preset roster fails', async () => {
  const page = mountPluginPage({
    loadCatalog: async () => ({ ok: false }),
    loadAgentPresets: async () => { throw new Error('preset service down') },
  })
  await flushPage()
  await flushPage()
  const all = page.all()
  assert.ok(all.some((node) => node.props?.role === 'alert' && node.kids?.includes('route.catalogFailed')))
  assert.ok(all.some((node) => node.props?.role === 'status' && node.kids?.includes('pluginPage.presetsFailed')))
  // The page still renders its row and its tools block on a degraded catalog.
  assert.ok(page.row())
  assert.ok(page.tools())
  assert.deepEqual(plain(page.row().props.agentPresets), [])
  page.unmount()
})

test('global fields stage and save through one global batch', async () => {
  const worker = fakeScope()
  const official = fakeScope()
  const orch = fakeScope({ initial: { enabled: false, worktreeIsolationEnabled: false } })
  const page = mountPluginPage({ worker, official, orch })
  await flushPage()

  const saveButton = () => page.all().find((node) => node.props?.['data-action'] === 'plugin-page-save')
  const save = async () => {
    saveButton().props.onClick()
    await flushPage()
    await flushPage()
    await flushPage()
  }
  const assertNoWrites = () => {
    assert.equal(orch.calls.length, 0)
    assert.equal(official.calls.length, 0)
    assert.equal(worker.calls.length, 0)
  }

  // 1. master switch
  await page.switchFor('enabled').props.onChange(true)
  assert.equal(page.switchFor('enabled').props.checked, true)
  assert.equal(orch.getSnapshot().value.enabled, false)

  // 2-4. official default provider and model, with the worker-scoped reasoning effort
  await page.row().props.onChange({ provider: 'provider', model: 'rpc', effort: 'high' })
  assert.deepEqual(plain(page.row().props.route), { provider: 'provider', model: 'rpc', effort: 'high' })

  // 5. worker agent preset
  await page.row().props.onAgentPresetChange('reviewer')
  assert.equal(page.row().props.agentPreset, 'reviewer')

  // 6-7. The first enabled preset also turns on backend routing.
  page.section().props.routing.add('batch')
  await settleSessionPanel()
  assert.equal(page.section().props.routing.rows.length, 1)

  // 8. supervision interval
  const interval = mountPickerChild(page.view, (node) => node.type === T.SuperviseIntervalField)
  const intervalInput = () => nodes(interval.tree).find((node) => node.type === 'input')
  intervalInput().props.onChange({ target: { value: '900' } })
  await nodes(interval.tree).find((node) => node.type === 'input').props.onBlur()
  assert.equal(intervalInput().props.value, '900')

  // 9-10. patrol notice count and the unlimited switch
  const count = mountPickerChild(page.view, (node) => node.type === T.SuperviseCountField)
  const countInput = () => nodes(count.tree).find((node) => node.type === 'input')
  countInput().props.onChange({ target: { value: '7' } })
  await nodes(count.tree).find((node) => node.type === 'input').props.onBlur()
  assert.equal(countInput().props.value, '7')
  await nodes(count.tree).find((node) => node.type === T.EnableSwitch).props.onChange(true)
  assert.equal(nodes(count.tree).find((node) => node.type === 'input').props.disabled, true)
  interval.unmount()
  count.unmount()

  // 11-16. the six advanced switches, inline
  for (const [field] of T.moreFields) {
    await page.switchFor(field).props.onChange(true)
    assert.equal(page.switchFor(field).props.checked, true, field)
  }

  // 17. allowed tools stage a new explicit list (the reset path is checked after the batch).
  await page.tools().props.saveTools(['delegate'])

  // Nothing reached any scope while the whole page was being edited.
  assertNoWrites()
  assert.equal(saveButton().props.disabled, false)
  assert.equal(saveButton().props['data-state'], 'dirty')

  await save()
  assert.equal(orch.calls.length, 1)
  assert.equal(orch.calls[0].expected, 1)
  const ops = plain(orch.calls[0].ops)
  assert.deepEqual(ops.filter((op) => op.path[0] !== 'allowedTools'), [
    { op: 'set', path: ['enabled'], value: true },
    { op: 'set', path: ['worktreeIsolationEnabled'], value: true },
    { op: 'set', path: ['deleteWorktreeAfterMerge'], value: true },
    { op: 'set', path: ['peerReadOnlyConsultEnabled'], value: true },
    { op: 'set', path: ['mainAgentCollaborationEnabled'], value: true },
    { op: 'set', path: ['delegateInheritContextEnabled'], value: true },
    { op: 'set', path: ['immediateConfigApply'], value: true },
    { op: 'set', path: ['workerAgentPreset'], value: 'reviewer' },
    { op: 'set', path: ['scenarioRoutingEnabled'], value: true },
    { op: 'set', path: ['scenarioRoutingEntries'], value: [{ enabled: true, scenario: 'scenarioRouting.preset.batch', provider: 'provider', model: 'rpc', reasoningEffort: 'high' }] },
    { op: 'set', path: ['superviseIntervalSeconds'], value: 900 },
    { op: 'set', path: ['superviseUnlimited'], value: true },
  ])
  assert.deepEqual(ops.filter((op) => op.path[0] === 'allowedTools'), [
    { op: 'set', path: ['allowedTools'], value: ['delegate'] },
  ])
  assert.equal(ops.length, 13)
  assert.equal(ops.some((op) => op.path[0] === 'superviseMaxNoticesPerChild'), false)
  assert.deepEqual(plain(official.calls), [{
    ops: [{ op: 'set', path: ['defaultModel'], value: { provider: 'provider', model: 'rpc' } }], expected: 1,
  }])
  assert.deepEqual(plain(worker.calls), [{
    ops: [{ op: 'set', path: ['workerReasoningEffort'], value: 'high' }], expected: 1,
  }])
  const saved = orch.getSnapshot().value
  assert.equal(saved.enabled, true)
  assert.equal(saved.workerAgentPreset, 'reviewer')
  assert.equal(saved.scenarioRoutingEnabled, true)
  assert.equal(saved.superviseIntervalSeconds, 900)
  assert.equal(saved.superviseUnlimited, true)
  assert.deepEqual(plain(saved.allowedTools), ['delegate'])
  assert.equal(worker.getSnapshot().value.workerReasoningEffort, 'high')
  assert.equal('workerProvider' in worker.getSnapshot().value, false)
  assert.equal('workerModel' in worker.getSnapshot().value, false)
  assert.equal(official.getSnapshot().value.defaultModel.provider, 'provider')
  assert.equal(saveButton().props.disabled, true)

  // Resetting allowed tools is a new draft: one unset operation, revision-fenced.
  await page.tools().props.resetTools()
  assert.equal(saveButton().props.disabled, false)
  await save()
  assert.equal(orch.calls.length, 2)
  assert.deepEqual(plain(orch.calls[1]), { ops: [{ op: 'unset', path: ['allowedTools'] }], expected: 2 })

  // Every write landed on the two global scopes; no session Remote exists on this surface.
  assert.ok(worker.calls.length > 0)
  assert.ok(orch.calls.length > 0)
  assert.equal(page.all().some((node) => node.props?.sessionRemote !== undefined), false)
  page.unmount()
})

test('the plugin page reads the same global state the conversation panel reads', async () => {
  const official = fakeScope({ initial: { defaultModel: { provider: 'provider', model: 'rpc' } } })
  const worker = fakeScope({ initial: { workerReasoningEffort: 'high' } })
  const orch = fakeScope({
    initial: {
      enabled: true, worktreeIsolationEnabled: false, allowedTools: ['delegate'],
    },
  })
  const page = mountPluginPage({ worker, official, orch })
  await flushPage()
  const route = plain(page.row().props.route)
  assert.deepEqual(route, { provider: 'provider', model: 'rpc', effort: 'high' })
  assert.equal(page.switchFor('enabled').props.checked, true)
  assert.equal(page.all().some((node) => node.props?.['data-setting'] === 'readOnlyEnabled'), false)
  assert.equal(page.switchFor('worktreeIsolationEnabled').props.checked, false)
  assert.equal(page.switchFor('delegateInheritContextEnabled').props.checked, false)

  const picker = mountPicker({ scopes: { worker, official, orch }, sessionId: undefined })
  picker.open()
  const pickerRow = nodes(picker.view.tree).find((node) => node.type === T.RouteRow)
  assert.deepEqual(plain(pickerRow.props.route), route)
  // The panel keeps the advanced switches behind its dialog; the page shows them inline.
  const panelFields = nodes(picker.view.tree).map((node) => node.props?.field)
  for (const [field] of T.moreFields) assert.equal(panelFields.includes(field), false, field)
  picker.view.unmount()
  page.unmount()
})

test('the plugin allowed-tools block searches, counts and keeps Team rows writable even with legacy allowAgentTeam: false', async () => {
  // The host publishes its live tool catalog on the config; the Team tools only exist there.
  const orch = fakeScope({
    initial: { allowedTools: ['delegate'], allowAgentTeam: false, toolCatalog: [...T.NATIVE_TEAM_TOOLS] },
  })
  const page = mountPluginPage({ orch })
  await flushPage()
  const panel = mountPickerChild(page.view, (node) => node.type === T.PluginAllowedToolsPanel)
  const countText = () => nodes(panel.tree).find((node) => node.props?.['data-tools-count'] === 'true').kids[0]
  assert.equal(countText(), T.fillTemplate('pluginPage.toolsCount',
    { allowed: 1, visible: 14, total: 14 }))
  const search = nodes(panel.tree).find((node) => node.props?.['data-search'] === 'plugin-allowed-tools')
  assert.equal(search.props.type, 'search')
  search.props.onChange({ target: { value: 'deleg' } })
  const rows = () => nodes(panel.tree).filter((node) => node.props?.['data-tool'] !== undefined)
  assert.ok(rows().length >= 1)
  assert.ok(rows().every((node) => node.props['data-tool'].includes('deleg')))
  assert.equal(countText(), T.fillTemplate('pluginPage.toolsFiltered',
    { allowed: 1, visible: rows().length, total: 14 }))
  // Clearing the query brings the whole catalog back.
  search.props.onChange({ target: { value: '' } })
  assert.equal(rows().length, 14)
  assert.equal(countText(), T.fillTemplate('pluginPage.toolsCount', { allowed: 1, visible: 14, total: 14 }))
  // Team tools stay visible and writable because allowAgentTeam is retired.
  const teamRow = nodes(panel.tree).find((node) => T.NATIVE_TEAM_TOOLS.includes(node.props?.['data-tool']))
  assert.ok(teamRow)
  assert.equal(nodes(teamRow).find((node) => node.type === 'input').props.disabled, false)
  // The block carries no session switch and no secondary dialog trigger.
  assert.equal(nodes(panel.tree).some((node) => node.props?.['data-action'] === 'more-settings'), false)
  assert.equal(nodes(panel.tree).some((node) => node.props?.['data-scope'] === 'session-tools'), false)
  panel.unmount()
  page.unmount()
})

test('the plugin page stylesheet stays responsive, GPU-only and reduced-motion aware', () => {
  assert.match(T.PLUGIN_PAGE_CSS, /max-width: 960px/)
  assert.match(T.PLUGIN_PAGE_CSS, /margin: 0 auto/)
  assert.match(T.PLUGIN_PAGE_CSS, /@media \(max-width: 720px\)/)
  assert.match(T.PLUGIN_PAGE_CSS, /@media \(prefers-reduced-motion: reduce\)/)
  assert.match(T.PLUGIN_PAGE_CSS, /minmax\(0, 1fr\)/)
  assert.match(T.PLUGIN_PAGE_CSS, /repeat\(auto-fill, minmax\(min\(220px, 100%\), 1fr\)\)/)
  const transitions = [...T.PLUGIN_PAGE_CSS.matchAll(/transition:\s*([^;]+);/g)].map((match) => match[1])
  assert.ok(transitions.length > 0)
  for (const declaration of transitions) {
    if (declaration.includes('none')) continue
    assert.doesNotMatch(declaration, /\b(width|height|top|left|right|bottom|margin|padding|border|background|all)\b/)
    assert.match(declaration, /\b(transform|opacity)\b/)
  }
  assert.equal(T.PLUGIN_PAGE_STYLE_ID, 'dsh-orchestrator-plugin-page')
  // A card holds live controls and anchors the row's fixed dropdown, so it must never move:
  // no hover/active transform rule may come back.
  assert.doesNotMatch(T.PLUGIN_PAGE_CSS, /:hover/)
  assert.doesNotMatch(T.PLUGIN_PAGE_CSS, /:active/)
  assert.doesNotMatch(T.PLUGIN_PAGE_CSS, /translateY|scale\(/)
  assert.match(T.PLUGIN_PAGE_CSS, /\.dsh-orch-page-card \{ transition: opacity 160ms/)
})

test('the worker card titles the row once, and the row keeps its accessible labels', () => {
  const page = mountPluginPage()
  const row = page.row()
  assert.equal(row.props.hideLabel, true)
  assert.equal(row.props.label, 'route.worker')
  // The card heading is the only visible title; the row's own heading is suppressed.
  const card = page.all().find((node) => node.type === T.PluginPageCard && node.props.section === 'worker')
  assert.equal(card.props.title, 'pluginPage.section.worker')
  const rendered = mountPickerChild(page.view, (node) => node.type === T.RouteRow)
  assert.equal(nodes(rendered.tree).some((node) => node.kids?.[0] === 'route.worker' &&
    node.props?.style?.fontWeight === 600), false)
  // Hiding the visible title must not strip the row's accessible names.
  const labelled = nodes(rendered.tree).filter((node) => typeof node.props?.['aria-label'] === 'string')
  assert.ok(labelled.some((node) => node.props['aria-label'] === 'route.worker'))
  // The effort control is a CustomSelect: its accessible name lives on the trigger.
  const effort = mountPickerChild(rendered, (node) => node.type === T.CustomSelect)
  const effortTrigger = nodes(effort.tree).find((node) => node.props?.['data-custom-select'] === 'trigger')
  assert.equal(effortTrigger.props['aria-label'], 'route.worker · route.effort')
  assert.equal(effortTrigger.props['aria-haspopup'], 'listbox')
  effort.unmount()
  const preset = nodes(rendered.tree).find((node) => node.props?.dataField === 'worker-agent-preset')
  assert.equal(preset.props.ariaLabel, 'route.worker · route.presetLabel')
  // A fork conflict still shows its warning even though the title is suppressed.
  const forked = mount(T.RouteRow, { ...row.props, forkConflict: true })
  assert.ok(nodes(forked.tree).some((node) => node.props?.['data-notice'] === 'worker-preset-fork'))
  assert.equal(nodes(forked.tree).some((node) => node.kids?.[0] === 'route.worker'), false)
  forked.unmount()
  rendered.unmount()
  page.unmount()
})

test('the plugin page keeps every colour on host tokens and never sets its own width', async () => {
  const page = mountPluginPage()
  await flushPage()
  assert.equal(page.root().props.style, undefined)
  const tools = mountPickerChild(page.view, (node) => node.type === T.PluginAllowedToolsPanel)
  const values = [...styleValues(page.all()), ...styleValues(nodes(tools.tree))]
  assert.ok(values.some((value) => value.includes('--dsw-alias-')))
  for (const value of values) {
    if (!/#[0-9a-fA-F]{3,8}\b/.test(value)) continue
    assert.match(value, /--dsw-alias-/, value)
  }
  tools.unmount()
  page.unmount()
})

test('motion styles only animate GPU-friendly transform/opacity and respect prefers-reduced-motion', () => {
  assert.match(T.MOTION_CSS, /@media \(prefers-reduced-motion: reduce\)/)
  assert.match(T.MOTION_CSS, /animation: none !important/)
  assert.match(T.MOTION_CSS, /transition: none !important/)
  const transitions = [...T.MOTION_CSS.matchAll(/transition:\s*([^;]+);/g)].map((m) => m[1])
  assert.ok(transitions.length > 0)
  for (const decl of transitions) {
    if (decl === 'none !important') continue
    assert.doesNotMatch(decl, /\b(width|height|top|left|right|bottom|margin|padding|border|background|all)\b/)
    assert.match(decl, /\b(transform|opacity)\b/)
  }
})

// ---- Detail description modes: minimal / tooltip / expanded ------------------------------

test('splitHintSentences keeps abbreviations, quoted runs and numeric ranges inside one sentence', () => {
  assert.deepEqual(plain(T.splitHintSentences('第一句。第二句；')), ['第一句。', '第二句；'])
  assert.deepEqual(plain(T.splitHintSentences('Git 仓库中的写任务默认使用独立 Worktree。非 Git 工作区使用写租约。')), [
    'Git 仓库中的写任务默认使用独立 Worktree。',
    '非 Git 工作区使用写租约。',
  ])
  // An English abbreviation and a decimal number never end a sentence.
  assert.deepEqual(plain(T.splitHintSentences('Use e.g. the default model. Then delegate.')), [
    'Use e.g. the default model.',
    'Then delegate.',
  ])
  assert.deepEqual(plain(T.splitHintSentences('Version 1.5 is fine. Next one.')), ['Version 1.5 is fine.', 'Next one.'])
  assert.deepEqual(plain(T.splitHintSentences('Dr. Smith approves. Next.')), ['Dr. Smith approves.', 'Next.'])
  // A semicolon inside quotes stays inside its sentence.
  assert.deepEqual(plain(T.splitHintSentences('isolation: "shared; queued" 时排队；其余按条目隔离。')), [
    'isolation: "shared; queued" 时排队；',
    '其余按条目隔离。',
  ])
  // A numeric range keeps its own dash, and the sentence still splits on the full stop.
  assert.deepEqual(plain(T.splitHintSentences('范围 10–86400 秒；巡检 0–20 次。')), ['范围 10–86400 秒；', '巡检 0–20 次。'])
  assert.deepEqual(plain(T.splitHintSentences('no trailing punctuation')), ['no trailing punctuation'])
  assert.deepEqual(plain(T.splitHintSentences('')), [])
  assert.deepEqual(plain(T.splitHintSentences(null)), [])
})

test('the default minimal mode shows the control but no trigger and no standing description', (test) => {
  T.resetDetailModeForTest()
  test.after(() => T.resetDetailModeForTest())
  assert.equal(T.DETAIL_MODE_DEFAULT, 'minimal')
  const view = mount(T.SettingSwitch, {
    field: 'worktreeIsolationEnabled', checked: false, disabled: false, onChange: () => {},
    label: 'route.worktreeIsolation', hint: '第一句。第二句。',
  })
  const tree = nodes(view.tree)
  assert.ok(tree.some((node) => node.type === T.EnableSwitch), 'the switch itself stays')
  assert.equal(tree.some((node) => node.type === T.HintTooltip), false)
  assert.equal(tree.some((node) => node.type === T.FormattedHint), false)
  assert.equal(tree.some((node) => node.kids?.includes('?')), false)
  assert.equal(tree.some((node) => node.kids?.includes('第一句。')), false)
  // An unknown mode falls back to the default instead of rendering an empty mode.
  T.resetDetailModeForTest('nonsense')
  assert.equal(nodes(view.tree).some((node) => node.type === T.HintTooltip), false)
  view.unmount()
})

test('the tooltip mode opens a portalled bubble on hover and focus and never closes its panel', (test) => {
  T.resetDetailModeForTest('tooltip')
  test.after(() => T.resetDetailModeForTest())
  const view = mount(T.HintTooltip, { text: '第一句。第二句。', label: 'route.worker' })
  const trigger = () => nodes(view.tree).find((node) => node.props?.['data-hint-trigger'] === 'true')
  const bubble = () => nodes(view.tree).find((node) => node.props?.['data-tooltip'] === T.HINT_TOOLTIP_ATTR)
  assert.equal(trigger().kids[0], '?')
  assert.equal(trigger().props['aria-label'], 'route.worker')
  assert.equal(bubble(), undefined)

  trigger().props.onMouseEnter()
  assert.equal(bubble().props.role, 'tooltip')
  assert.equal(bubble().props.style.zIndex, 1140)
  assert.equal(bubble().props.style.maxWidth, T.HINT_TOOLTIP_MAX_WIDTH + 'px')
  assert.ok(nodes(view.tree).some((node) => node.type === T.FormattedHint), 'the bubble reuses the formatter')
  const portal = nodes(view.tree).find((node) => node.type === 'portal')
  assert.equal(portal.props.target, fakeDocument.body)
  assert.equal(trigger().props['aria-describedby'], bubble().props.id)

  // Escape closes the bubble itself.
  fakeDocument.listeners.filter(({ type }) => type === 'keydown').at(-1).fn({
    key: 'Escape', preventDefault() {}, stopPropagation() {},
  })
  assert.equal(bubble(), undefined)

  // Focus opens it again, and moving into the bubble cancels the close grace period.
  trigger().props.onFocus()
  assert.ok(bubble())
  trigger().props.onMouseLeave({ relatedTarget: null })
  const pending = timers[timers.length - 1]
  assert.equal(pending.ms, T.HINT_CLOSE_GRACE_MS)
  assert.ok(bubble(), 'the bubble stays open during the grace period')
  bubble().props.onMouseEnter()
  assert.equal(pending.cancelled, true)
  assert.ok(bubble())
  view.unmount()

  // A pointer press inside the portalled bubble is not an outside press for the panel.
  const picker = mountPicker({ sessionId: undefined })
  test.after(picker.view.unmount)
  picker.open()
  const panel = () => nodes(picker.view.tree).find((node) => node.props?.['data-panel'] === 'orchestrator-settings')
  assert.ok(panel())
  pointerDown({ closest: (selector) => (selector === '[data-tooltip="detail-hint"]' ? {} : null) })
  assert.ok(panel(), 'a press on the hint bubble keeps the panel open')
  pointerDown({})
  assert.equal(panel(), undefined)
})

test('the expanded mode drops the trigger and prints one sentence per line', (test) => {
  T.resetDetailModeForTest('expanded')
  test.after(() => T.resetDetailModeForTest())
  const view = mount(T.SettingSwitch, {
    field: 'worktreeIsolationEnabled', checked: false, disabled: false, onChange: () => {},
    label: 'route.worktreeIsolation', hint: '第一句。第二句。',
  })
  const tree = nodes(view.tree)
  assert.equal(tree.some((node) => node.type === T.HintTooltip), false)
  assert.equal(tree.some((node) => node.kids?.includes('?')), false)
  const hint = tree.find((node) => node.type === T.FormattedHint)
  assert.ok(hint, 'the description stays on the page')
  const box = mount(T.FormattedHint, hint.props).tree
  assert.equal(box.props['data-hint'], 'formatted')
  assert.equal(box.props.style.lineHeight, 1.48)
  assert.equal(box.props.style.gap, '4px')
  const lines = box.kids[0]
  assert.deepEqual(plain(lines.map((line) => line.kids[0])), ['第一句。', '第二句。'])
  assert.deepEqual(plain(lines.map((line) => line.props['data-hint-sentence'])), ['lead', 'detail'])
  assert.match(lines[0].props.style.color, /--dsw-alias-label-secondary/)
  assert.match(lines[1].props.style.color, /--dsw-alias-label-tertiary/)
  view.unmount()
})

test('one detail switch moves the conversation panel and the plugin page together and persists the choice', (test) => {
  const stored = new Map()
  const saved = clientRuntime.localStorage
  clientRuntime.localStorage = {
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => { stored.set(key, String(value)) },
    removeItem: (key) => { stored.delete(key) },
  }
  test.after(() => {
    if (saved === undefined) delete clientRuntime.localStorage
    else clientRuntime.localStorage = saved
    T.resetDetailModeForTest()
  })
  T.resetDetailModeForTest()

  const conversation = mount(T.SettingSwitch, {
    field: 'worktreeIsolationEnabled', checked: false, disabled: false, onChange: () => {},
    label: 'route.worktreeIsolation', hint: '第一句。第二句。',
  })
  const page = mount(T.PluginPageCard, {
    section: 'advanced', title: 'pluginPage.section.advanced', note: '第一句。第二句。', children: null,
  })
  const toggle = mount(T.DetailModeToggle, { t })
  test.after(() => { conversation.unmount(); page.unmount(); toggle.unmount() })

  const root = () => nodes(toggle.tree).find((node) => node.props?.['data-detail-mode'] !== undefined)
  const options = () => nodes(toggle.tree).filter((node) => node.props?.role === 'radio')
  const group = () => nodes(toggle.tree).find((node) => node.props?.role === 'radiogroup')
  assert.equal(group().props['aria-label'], 'detail.group')
  assert.deepEqual(plain(options().map((node) => node.props['data-detail-mode-option'])), [...T.DETAIL_MODES])
  assert.equal(root().props['data-detail-mode'], 'minimal')

  const click = (mode) => options().find((node) => node.props['data-detail-mode-option'] === mode).props.onClick()
  const has = (view, component) => nodes(view.tree).some((node) => node.type === component)

  click('tooltip')
  assert.equal(root().props['data-detail-mode'], 'tooltip')
  assert.equal(options().find((node) => node.props['data-detail-mode-option'] === 'tooltip').props['aria-checked'], true)
  assert.ok(has(conversation, T.HintTooltip) && has(page, T.HintTooltip), 'both surfaces grow a trigger')
  assert.equal(stored.get(T.DETAIL_MODE_STORAGE_KEY), 'tooltip')

  click('expanded')
  assert.equal(has(conversation, T.HintTooltip) || has(page, T.HintTooltip), false)
  assert.ok(has(conversation, T.FormattedHint) && has(page, T.FormattedHint), 'both surfaces print the description')
  assert.equal(stored.get(T.DETAIL_MODE_STORAGE_KEY), 'expanded')

  // An unknown mode is ignored rather than half-applied.
  T.setDetailMode('nonsense')
  assert.equal(root().props['data-detail-mode'], 'expanded')
})

test('switching the detail mode re-measures the panel placement', (test) => {
  T.resetDetailModeForTest()
  test.after(() => T.resetDetailModeForTest())
  const rect = { top: 700, bottom: 734, right: 900 }
  const picker = mountPicker({ sessionId: undefined })
  test.after(picker.view.unmount)
  picker.view.tree.kids[0].props.ref.current = { getBoundingClientRect: () => ({ ...rect }) }
  picker.open()
  const panel = () => nodes(picker.view.tree).find((node) => node.props?.['data-panel'] === 'orchestrator-settings')
  const first = panel().props.style.top
  assert.equal(typeof first, 'number')

  // Moving the trigger alone does not re-measure; only a mode change does.
  rect.top = 300
  rect.bottom = 334
  assert.equal(panel().props.style.top, first)
  T.setDetailMode('expanded')
  assert.notEqual(panel().props.style.top, first)
})
test('the plugin page header keeps one trigger and the worker card carries the route note', (test) => {
  T.resetDetailModeForTest('tooltip')
  const page = mountPluginPage()
  test.after(() => { page.unmount(); T.resetDetailModeForTest() })

  // One `?` for the whole header, carrying both notes as one bubble.
  const triggers = page.all().filter((node) => node.type === T.HintTooltip)
  assert.equal(triggers.length, 1)
  // The page's own translator returns the keys; the real copy is asserted through the dictionary.
  assert.equal(triggers[0].props.text, `${t('pluginPage.subtitle')} ${t('pluginPage.scopeNote')}`)
  assert.equal(triggers[0].props.label, 'pluginPage.title')
  const merged = `${T.zh['pluginPage.subtitle']} ${T.zh['pluginPage.scopeNote']}`
  // Both notes reach the bubble, each still broken at its own sentence boundaries.
  assert.deepEqual(plain(T.splitHintSentences(merged)), plain([
    ...T.splitHintSentences(T.zh['pluginPage.subtitle']),
    ...T.splitHintSentences(T.zh['pluginPage.scopeNote']),
  ]))
  assert.ok(T.splitHintSentences(merged).length >= 2, 'the bubble keeps the notes on separate lines')

  // The worker row hides its label, so the card supplies the note entry point.
  const card = page.all().find((node) => node.type === T.PluginPageCard && node.props.section === 'worker')
  assert.equal(card.props.note, 'route.note')
  const rendered = mount(T.PluginPageCard, card.props)
  assert.ok(nodes(rendered.tree).some((node) => node.type === T.HintTooltip))
  rendered.unmount()

  T.setDetailMode('expanded')
  const expandedCard = mount(T.PluginPageCard, card.props)
  assert.equal(nodes(expandedCard.tree).some((node) => node.type === T.HintTooltip), false)
  assert.ok(nodes(expandedCard.tree).some((node) => node.type === T.FormattedHint))
  expandedCard.unmount()

  T.setDetailMode('minimal')
  const minimalCard = mount(T.PluginPageCard, card.props)
  assert.equal(nodes(minimalCard.tree).some((node) => node.type === T.HintTooltip), false)
  assert.equal(nodes(minimalCard.tree).some((node) => node.type === T.FormattedHint), false)
  minimalCard.unmount()
})

test('origin preference expands only the whitelist and does not mutate permissions', (test) => {
  const provider = 'provider'.repeat(40)
  const scope = fakeScope({ initial: { toolOrigins: [{ name: 'delegate', provider }] } })
  const panel = mountAllowed(scope)
  test.after(panel.view.unmount)
  const dialog = () => nodes(panel.picker.tree).find((node) => node.props?.['data-panel'] === 'orchestrator-settings')
  const toggle = () => nodes(panel.view.tree).find((node) => node.props?.label === 'allowed.origins')
  const origin = (name) => nodes(panel.view.tree).find((node) => node.props?.['data-origin'] === name)
  const flex = dialog().kids[0].props.style.flex
  assert.equal(toggle().props.checked, false)
  assert.equal(origin('delegate'), undefined)
  toggle().props.onChange(true)
  assert.equal(dialog().props.style.width, 'min(910px, calc(100vw - 16px))')
  assert.equal(dialog().kids[0].props.style.flex, flex)
  assert.equal(origin('delegate').props.title, provider)
  assert.equal(origin('delegate').props.style.textOverflow, 'ellipsis')
  assert.equal(origin('delegate').props.style.textAlign, 'right')
  assert.equal(origin('orchestrate').props.title, 'allowed.unknown')
  scope.externalSet({ toolOrigins: [] })
  assert.equal(origin('delegate').props.title, 'allowed.pending')
  toggle().props.onChange(false)
  assert.equal(dialog().props.style.width, T.panelStyle.width)
  assert.deepEqual(scope.calls, [])
})

test('session activation copies explicit tool lists, never inferred collaboration defaults', async () => {
  for (const allowedTools of [undefined, [], [...HOST_DEFAULT_ALLOWED_TOOLS]]) {
    const initial = { mainAgentCollaborationEnabled: true, allowedTools }
    let saved
    const sessionRemote = { async call(method, id, patch) {
      if (method === 'get') return sessionState(id, false)
      saved = plain(patch)
      return sessionState(id, true, allowedTools ?? ['read'], 1, true, { mainAgentCollaborationEnabled: true })
    } }
    const panel = mountAllowed(fakeScope({ initial }), { sessionId: 'active', sessionRemote })
    await settleSessionPanel()
    await changeBox(panel.session(), true)
    assert.equal(saved.mainAgentCollaborationEnabled, true)
    assert.equal(Object.hasOwn(saved, 'allowedTools'), allowedTools !== undefined)
    assert.deepEqual(saved.allowedTools, allowedTools)
    await panel.button().props.onClick()
    assert.equal(panel.box('delegate').props.checked, true)
    assert.equal(panel.box('read').props.checked, true)
    await panel.flush()
    assert.deepEqual(saved, { allowedTools: null })
    panel.view.unmount()
  }
})

test('both read-only codecs reject missing and extra nested fields, malformed values and failures exactly like the server', () => {
  for (const [method, sample] of [['getToolCatalog', catalogResult], ['getSessionGovernance', governanceResult()]]) {
    const parsers = [T.createSessionToolsDescriptors(), createSessionToolsDescriptors()].map((methods, index) => {
      const descriptor = methods.find(entry => entry.method === method)
      assert.equal(descriptor.parameters.length, method === 'getToolCatalog' ? 0 : 1)
      const parse = descriptor.result.create().parse
      return value => plain(parse(index === 0 ? fromWire(value) : value))
    })
    const failure = { ok: false, error: { code: 'UNAVAILABLE', message: 'Not enabled' } }
    for (const parse of parsers) {
      assert.deepEqual(parse(sample), sample)
      assert.deepEqual(parse(failure), failure)
      const rejects = value => assert.throws(() => parse(value), { name: 'TypeError' })
      rejects({ ...failure, revision: 1 })
      rejects({ ok: false, error: { ...failure.error, code: '' } })
      rejects({ ok: false, error: { ...failure.error, extra: 1 } })
      if (method === 'getToolCatalog') {
        rejects({ ...sample, revision: -1 })
        rejects({ ...sample, catalog: ['bad name'] })
        rejects({ ...sample, catalog: ['a', 'a'] })
        rejects({ ...sample, origins: [...sample.origins, ...sample.origins] })
        rejects({ ...sample, origins: [{ name: 'a', provider: '' }] })
      } else {
        assert.deepEqual([sample.children[0], sample.worktrees[0], sample.counts].map(x => Object.keys(x).length), [22, 6, 5])
        rejects({ ...sample, updatedAt: 0.1 })
        rejects({ ...sample, sessionId: '' })
        for (const patch of [{ retryCount: -1 }, { reuseStatus: 'bad' }, { routeSource: { kind: 'test' } },
          { activeRoute: { provider: 'p', model: 'm', reasoningEffort: 1 } }, { writeScope: [''] }, { readOnly: 0 }]) {
          rejects({ ...sample, children: [{ ...sample.children[0], ...patch }] })
        }
      }
      const inspectRecord = (record, path = []) => {
        if (!record || typeof record !== 'object') return
        if (!Array.isArray(record)) {
          for (const key of [...Object.keys(record), 'unexpected']) {
            const copy = structuredClone(sample)
            const target = path.reduce((object, part) => object[part], copy)
            if (key === 'unexpected') target[key] = 1
            else delete target[key]
            if (key === 'reasoningEffort' || key === 'scenarioKey') parse(copy)
            else rejects(copy)
          }
        }
        for (const [key, value] of Object.entries(record)) inspectRecord(value, [...path, key])
      }
      inspectRecord(sample)
    }
  }
})

function registeredClient(test, service, scope = fakeScope()) {
  const slots = new Map(), listeners = new Map(), remoteListeners = new Map(), effects = []
  mod.apply({
    effect: setup => effects.push(setup()), locale: { register() {} },
    configForms: { get: name => name === 'orchestrator' ? scope : undefined },
    remote: { $mount: async () => () => {},
      $on(event, fn) { remoteListeners.set(event, fn); return () => remoteListeners.delete(event) },
      orchestratorSession: service,
      models: { catalog: async () => ({ ok: true, value: { groups: [] } }) } },
    slots: { inject: (_, setup) => setup(), register: (spec, component) => slots.set(spec.name, { spec, component }) },
    on(event, fn) { listeners.set(event, fn); return () => listeners.delete(event) },
  })
  test.after(async () => { for (const release of effects) if (typeof release === 'function') await release() })
  const render = (name, props = {}) => {
    const { spec, component } = slots.get('conversation.' + name)
    return mount(component, { ...spec.inject('S1'), t: key => T.zh[key], ...props })
  }
  return { render, listeners, remoteListeners }
}

// Read the delivered DL, not component internals: the visible text deliberately excludes
// aria-hidden abbreviations, while the sr-only full value mirrors dd.title.
function governanceDetailsOf(view) {
  const dl = view.tree
  assert.ok(dl, 'governance details should be present')
  assert.equal(dl.type, 'dl')
  const children = dl.kids.flat(Infinity)
  assert.equal(children.length % 2, 0)
  assert.ok(children.length > 0)
  const facts = []
  for (let index = 0; index < children.length; index += 2) {
    const label = children[index]
    const value = children[index + 1]
    assert.equal(label.type, 'dt')
    assert.equal(value.type, 'dd')
    assert.equal(label.kids.length, 1)
    assert.equal(typeof label.kids[0], 'string')
    assert.equal(value.kids[0].type, 'span')
    const visual = value.kids[0]
    const full = value.kids[1]
    assert.ok(value.kids.length === 1 || value.kids.length === 2)
    if (full) {
      assert.equal(full.type, 'span')
      assert.ok(Object.hasOwn(full.props, 'data-governance-full'))
      assert.equal(full.kids.length, 1)
      assert.equal(typeof full.kids[0], 'string')
      assert.equal(visual.props['aria-hidden'], 'true')
    } else {
      assert.equal(visual.props['aria-hidden'], undefined)
    }
    const visible = nodes(visual).flatMap(node => node.kids.filter(kid => typeof kid === 'string')).join('')
    assert.ok(visible.length > 0, label.kids[0])
    const fact = {
      label: label.kids[0], visible, title: value.props.title,
      accessible: full ? full.kids[0] : visible,
    }
    assert.equal(typeof fact.title, 'string')
    assert.ok(fact.title.length > 0)
    facts.push(fact)
  }
  return { tree: dl, children, facts, fact: label => facts.find(entry => entry.label === label) }
}

function assertCompactGovernanceStyle(details) {
  const dl = details.tree
  const style = dl.props.style
  assert.equal(style.display, 'grid')
  assert.equal(style.gridTemplateColumns, 'auto minmax(0, 1fr)')
  assert.equal(style.fontSize, '12px')
  assert.equal(style.lineHeight, 1.4)
  assert.equal(style.fontWeight, 400)
  assert.equal(style.columnGap, '8px')
  assert.equal(style.rowGap, '2px')
  assert.equal(style.width, '100%')
  assert.equal(style.minWidth, 0)
  assert.equal(style.maxWidth, '100%')
  assert.equal(style.overflow, 'hidden')
  assert.equal(style.whiteSpace, 'nowrap')
  assert.equal(style.overflowWrap, 'normal')
  assert.equal(style.wordBreak, 'normal')
  assert.equal(style.animation, undefined)
  assert.equal(style.transition, undefined)
  for (const node of nodes(dl)) {
    const css = node.props.style
    if (node === dl) continue
    assert.ok(css.fontWeight === undefined || css.fontWeight === 400, `${node.type} inherits or keeps regular weight`)
    assert.ok(css.lineHeight === undefined || css.lineHeight === 1.4, `${node.type} inherits or keeps 1.4 line height`)
    assert.ok(!['wordBreak', 'overflowWrap', 'wordWrap'].some(key => key in css), `${node.type} must not break words`)
    if (node.type === 'dt') {
      assert.equal(css.whiteSpace, 'nowrap')
      assert.equal(css.minWidth, undefined)
    }
    if (node.type === 'dd') {
      assert.equal(css.minWidth, 0)
      assert.equal(css.whiteSpace, 'nowrap')
      assert.equal(css.overflow, 'hidden')
    }
    if (node.type === 'span') {
      assert.ok(!css.animation && !css.transition)
      if (node.kids.some(kid => typeof kid === 'string')) {
        // Visible compact text clips once; the sr-only full-value span intentionally does not.
        if (Object.hasOwn(node.props, 'data-governance-full')) {
          assert.equal(css.clip, 'rect(0, 0, 0, 0)')
          continue
        }
        assert.equal(css.color, undefined, 'inherit the native text theme')
        assert.equal(css.whiteSpace, 'nowrap', JSON.stringify(node.kids))
        assert.equal(css.fontSize, undefined)
        if (css.maxWidth === '60%') {
          // Effort is capped on its own so it can never displace the model name or counters.
          assert.equal(css.flex, '0 0 auto')
          assert.equal(css.overflow, 'hidden')
          assert.equal(css.textOverflow, 'ellipsis')
        } else if (css.flex === '0 0 auto') {
          // Counters and separators must remain complete, not degrade to an ellipsis.
          assert.equal(css.overflow, undefined, JSON.stringify(node.kids))
          assert.equal(css.textOverflow, undefined, JSON.stringify(node.kids))
        } else {
          assert.equal(css.minWidth, 0, JSON.stringify(node.kids))
          assert.equal(css.textOverflow, 'ellipsis', JSON.stringify(node.kids))
          assert.equal(css.overflow, 'hidden', JSON.stringify(node.kids))
        }
      }
    }
  }
  // The flex value row shrinks its model but not the delimiter or effort.
  for (const node of details.children.filter(node => node.type === 'dd')) {
    const flex = node.kids[0]
    if (flex.props.style.display !== 'flex') continue
    assert.equal(flex.props.style.minWidth, 0)
    assert.equal(flex.props.style.overflow, 'hidden')
    for (const part of flex.kids) {
      if (part.kids[0] === ' · ') {
        assert.equal(part.props.style.flex, '0 0 auto')
        assert.equal(part.props.style.whiteSpace, 'nowrap')
      }
    }
  }
  for (const fact of details.facts) {
    assert.ok(fact.visible.length <= 100, `${fact.label} should stay compact`)
  }
}

test('the official governance slots share a request, refresh on activity and hide unmanaged or unavailable data', async test => {
  let response = governanceResult()
  const calls = []
  const { render, listeners } = registeredClient(test, { getSessionGovernance: async id => {
    calls.push(id)
    return { ok: true, value: response }
  } })
  const row = render('session.panel.environment.row')
  const details = render('session.panel.activity.item.details', { itemId: 'other' })
  assert.equal(row.tree, null)
  await settleSessionPanel()
  assert.deepEqual(calls, ['S1'])
  assert.equal(details.tree, null)
  assert.equal(row.tree.props['data-session-panel-row'], '')
  const [body] = row.tree.kids
  assert.equal(body.props['data-row-part'], 'body')
  assert.deepEqual(body.kids.map(x => x.props['data-row-part']), ['icon', 'content'])
  assert.equal(body.kids[0].props['aria-hidden'], 'true')
  assert.match(body.kids[1].kids[0], /活跃写租约 2 · 待评审 Worktree 1/)
  details.update({ itemId: 'c1' })
  let detail = governanceDetailsOf(details)
  assert.deepEqual(detail.facts.map(({ label, visible }) => [label, visible]), [
    ['当前模型', 'p/m · high'], ['路由来源', 'scenario · build'],
    ['Worktree', '待评审 · 2 项冲突'], ['写作用域', 'foo'],
    ['重试', '1 / 3 · 回退 2'], ['最近失败', 'STREAM_INTERRUPTED'], ['重试原因', 'transient'],
    ['上次重试', new Date(1000).toLocaleString()], ['复用状态', 'active'],
  ])
  for (const fact of detail.facts) assert.equal(fact.title, fact.accessible)
  response = governanceResult()
  response.children[0].readOnly = true
  Object.assign(response.counts, { activeLeases: 0, worktreePendingReview: 0 })
  const start = timers.length
  for (const key of ['settings/document-updated', 'api-session/activity', 'api-session/status']) listeners.get(key)()
  assert.equal(timers.length, start + 1)
  await timers.at(-1).fn()
  detail = governanceDetailsOf(details)
  assert.deepEqual(detail.fact('写作用域'), {
    ...detail.fact('写作用域'), label: '写作用域', visible: '只读', accessible: '只读\nlib/foo', title: 'lib/foo',
  })
  assert.ok(row.tree)
  response.counts.running = 0
  listeners.get('api-session/status')()
  await timers.at(-1).fn()
  assert.equal(row.tree, null)
  response = { ok: false, error: { code: 'UNAVAILABLE', message: 'disabled' } }
  listeners.get('api-session/activity')()
  await timers.at(-1).fn()
  assert.equal(details.tree, null)
  response = governanceResult('S2')
  details.update({ sessionId: 'S2' })
  await settleSessionPanel()
  assert.equal(calls.at(-1), 'S2')
  assert.ok(details.tree)
  row.unmount()
  details.unmount()
  assert.equal(listeners.size, 0)
})

test('Chinese narrow governance details keep long models and counters visible while collapsing paths', async (test) => {
  const response = governanceResult()
  const child = response.children[0]
  child.activeRoute = { provider: 'magpie', model: 'opendesign/deepseek-v4.1-flash-1214', reasoningEffort: 'max' }
  child.worktree = { ...child.worktree, state: 'ready_for_review', conflictFiles: [] }
  child.writeScope = Array.from({ length: 49 }, (_, index) => `.rtree/.misc/.releases/v0.8.${index + 1}.md`)
  Object.assign(child, {
    retryCount: 0, fallbackCount: 0, lastFailureCode: null, lastRetryReason: null, lastRetriedAt: null, reuseStatus: null,
  })
  const calls = []
  const { render } = registeredClient(test, { getSessionGovernance: async id => {
    calls.push(id)
    return { ok: true, value: response }
  } })
  const details = render('session.panel.activity.item.details', { itemId: 'c1' })
  await settleSessionPanel()
  try {
    const detail = governanceDetailsOf(details)
    assertCompactGovernanceStyle(detail)
    assert.deepEqual(detail.facts.map(({ label, visible }) => [label, visible]), [
      ['当前模型', 'deepseek-v4.1-flash-1214 · max'],
      ['路由来源', 'scenario · build'],
      ['Worktree', '待评审'],
      ['写作用域', '49 项'],
      ['重试', '0 / 3 · 回退 0'],
    ])
    const route = detail.fact('当前模型')
    assert.equal(route.title, 'magpie/opendesign/deepseek-v4.1-flash-1214 · max')
    assert.equal(route.accessible, route.title)
    const routeValue = detail.children.find(node => node.type === 'dd' && node.props.title === route.title)
    const [model, separator, effort] = routeValue.kids[0].kids
    assert.equal(routeValue.kids[0].props['aria-hidden'], 'true')
    assert.deepEqual([model.kids[0], separator.kids[0], effort.kids[0]], ['deepseek-v4.1-flash-1214', ' · ', 'max'])
    assert.equal(model.props.style.flex, '1 1 auto')
    assert.equal(model.props.style.minWidth, 0)
    assert.equal(separator.props.style.flex, '0 0 auto')
    assert.equal(effort.props.style.flex, '0 0 auto')
    assert.equal(effort.props['aria-hidden'], undefined)
    const scope = detail.fact('写作用域')
    const paths = child.writeScope.join('\n')
    assert.equal(scope.title, paths)
    assert.equal(scope.accessible, `49 项\n${paths}`)
    for (const path of child.writeScope) {
      assert.ok(scope.title.includes(path))
      assert.ok(scope.accessible.includes(path))
    }
    assert.ok(!detail.facts.some(fact => fact.label === 'Worktree' && fact.visible.includes('冲突')))
    assert.ok(!detail.facts.some(fact => fact.visible.includes('—')))
    for (const label of ['最近失败', '重试原因', '上次重试', '复用状态']) assert.equal(detail.fact(label), undefined)
    assert.deepEqual(calls, ['S1'])
  } finally { details.unmount() }
})

test('long governance routes show the last model segment in both languages and keep the full route', async (test) => {
  const cases = [
    { t: T.zh, label: '当前模型' },
    { t: T.en, label: 'Active model' },
  ]
  for (const sample of cases) {
    let response = governanceResult()
    const { render, listeners } = registeredClient(test, { getSessionGovernance: async () => ({ ok: true, value: response }) })
    const details = render('session.panel.activity.item.details', { itemId: 'c1', t: key => sample.t[key] })
    await settleSessionPanel()
    const refresh = async () => { listeners.get('api-session/activity')(); await timers.at(-1).fn() }
    const setRoute = async (provider, model, effort = 'max') => {
      response = governanceResult()
      response.children[0].activeRoute = { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
      await refresh()
      return governanceDetailsOf(details).fact(sample.label)
    }
    try {
      const provider = 'enterprise-gateway-west'
      // Multiple nested namespaces and trailing separators still lead with the final non-empty segment.
      for (const model of ['org/team/deepseek-v4.1-flash-1214', 'org/team/sub/deepseek-v4.1-flash-1214/']) {
        const fact = await setRoute(provider, model)
        const full = `${provider}/${model} · max`
        assert.equal(fact.visible, 'deepseek-v4.1-flash-1214 · max', model)
        assert.equal(fact.title, full, model)
        assert.equal(fact.accessible, full, model)
        assert.ok(!fact.visible.includes('org/team'), 'namespaces stay out of the compact model cell')
      }
      const bare = 'gpt-5.4-reasoning-preview-20261217'
      const noSlash = await setRoute(provider, bare)
      assert.equal(noSlash.visible, `${bare} · max`)
      assert.equal(noSlash.title, `${provider}/${bare} · max`)
      assert.equal(noSlash.accessible, noSlash.title)
      // A model made only of separators is not reduced to an empty label.
      for (const model of ['///', '\\']) {
        const fact = await setRoute(provider, model)
        const full = `${provider}/${model} · max`
        assert.equal(fact.visible, `${model} · max`, model)
        assert.equal(fact.title, full, model)
        assert.equal(fact.accessible, full, model)
      }
      // Routes within the compact limit still show the provider and all namespaces verbatim.
      const short = await setRoute('p', 'org/team/m', 'high')
      assert.equal(short.visible, 'p/org/team/m · high')
      assert.equal(short.title, short.visible)
      assert.equal(short.accessible, short.visible)
    } finally { details.unmount() }
  }
})

test('single-path and read-only scopes localize their short labels in both languages', async (test) => {
  const windowsPath = 'C:\\workspace\\packages\\orchestrator\\src\\client.ts'
  const posixPath = '/workspace/packages/orchestrator/src/server.ts'
  const cases = [
    { t: T.zh, ready: '待评审', conflict: '合并冲突 · 1 项冲突', short: 'p/m · high', basename: 'client.ts', readonly: '只读', retry: '1 / 3 · 回退 2' },
    { t: T.en, ready: 'Ready for review', conflict: 'Merge conflict · 1 conflict', short: 'p/m · high', basename: 'client.ts', readonly: 'Read only', retry: '1 / 3 · Fallbacks 2' },
  ]
  for (const sample of cases) {
    let response = governanceResult()
    const child = response.children[0]
    Object.assign(child, { writeScope: [windowsPath], worktree: { ...child.worktree, state: 'ready_for_review', conflictFiles: [] } })
    const calls = []
    const { render, listeners } = registeredClient(test, { getSessionGovernance: async id => {
      calls.push(id)
      return { ok: true, value: response }
    } })
    const details = render('session.panel.activity.item.details', { itemId: 'c1', t: key => sample.t[key] })
    await settleSessionPanel()
    const refresh = async () => { listeners.get('api-session/activity')(); await timers.at(-1).fn() }
    try {
      let detail = governanceDetailsOf(details)
      assertCompactGovernanceStyle(detail)
      assert.equal(detail.fact(sample.t['governance.route']).visible, sample.short)
      assert.equal(detail.fact(sample.t['governance.route']).title, sample.short)
      assert.equal(detail.fact('Worktree').visible, sample.ready)
      assert.equal(detail.fact('Worktree').accessible, sample.ready)
      const scope = detail.fact(sample.t['governance.scope'])
      assert.deepEqual([scope.visible, scope.title, scope.accessible], [sample.basename, windowsPath, windowsPath])
      assert.ok(!detail.facts.some(fact => fact.visible.includes('workspace')))
      assert.equal(detail.fact(sample.t['governance.retry']).visible, sample.retry)
      assert.equal(detail.fact(sample.t['governance.failure']).visible, 'STREAM_INTERRUPTED')
      assert.equal(detail.fact(sample.t['governance.reuse']).visible, 'active')
      assert.ok(detail.fact(sample.t['governance.time']).visible.length > 0)

      // A non-zero conflict count must remain readable in compact text in both languages.
      response = governanceResult()
      Object.assign(response.children[0], { writeScope: [windowsPath], worktree: { ...response.children[0].worktree, state: 'merge_conflict', conflictFiles: ['a'] } })
      await refresh()
      detail = governanceDetailsOf(details)
      assert.equal(detail.fact('Worktree').visible, sample.conflict)
      assert.equal(detail.fact('Worktree').title, sample.conflict)
      assert.equal(detail.fact('Worktree').accessible, sample.conflict)

      for (const paths of [[posixPath, windowsPath], []]) {
        response = governanceResult()
        const updated = response.children[0]
        Object.assign(updated, { readOnly: true, writeScope: paths })
        await refresh()
        detail = governanceDetailsOf(details)
        assertCompactGovernanceStyle(detail)
        const readOnly = detail.fact(sample.t['governance.scope'])
        assert.equal(readOnly.visible, sample.readonly)
        assert.equal(readOnly.title, paths.length ? paths.join('\n') : sample.readonly)
        assert.equal(readOnly.accessible, paths.length ? `${sample.readonly}\n${paths.join('\n')}` : sample.readonly)
        for (const path of paths) assert.ok(!detail.facts.some(fact => fact.visible.includes(path)))
      }
      assert.deepEqual(calls, ['S1', 'S1', 'S1', 'S1'])
    } finally { details.unmount() }
  }
})

test('English narrow governance details preserve zero counts, failures and unusual worktree states', async (test) => {
  const route = { provider: 'enterprise-gateway-west', model: 'openai/gpt-5.4-reasoning-preview-20261217', reasoningEffort: 'max' }
  const longFailure = 'UPSTREAM_GATEWAY_TIMEOUT_WITH_RETRY_EXHAUSTED_1789348200'
  let response = governanceResult()
  const child = response.children[0]
  Object.assign(child, {
    activeRoute: route,
    worktree: { ...child.worktree, state: 'merge_conflict', conflictFiles: ['src/a.ts', 'src/b.ts'] },
    retryCount: 0, maxRetries: null, fallbackCount: 0,
    lastFailureCode: longFailure, lastRetryReason: 'upstream-auth-refresh-loop', lastRetriedAt: 1000, reuseStatus: 'archived',
  })
  const { render, listeners } = registeredClient(test, { getSessionGovernance: async () => ({ ok: true, value: response }) })
  const details = render('session.panel.activity.item.details', { itemId: 'c1', t: key => T.en[key] })
  await settleSessionPanel()
  const refresh = async () => { listeners.get('api-session/status')(); await timers.at(-1).fn() }
  try {
    let detail = governanceDetailsOf(details)
    assertCompactGovernanceStyle(detail)
    assert.deepEqual(detail.facts.map(({ label, visible }) => [label, visible]), [
      ['Active model', 'gpt-5.4-reasoning-preview-20261217 · max'],
      ['Source', 'scenario · build'],
      ['Worktree', 'Merge conflict · 2 conflicts'],
      ['Write scope', 'foo'],
      ['Retries', '0 / — · Fallbacks 0'],
      ['Last failure', longFailure],
      ['Retry reason', 'upstream-auth-refresh-loop'],
      ['Last retry', new Date(1000).toLocaleString()],
      ['Reuse', 'archived'],
    ])
    assert.equal(detail.fact('Active model').title, `enterprise-gateway-west/${route.model} · max`)
    assert.equal(detail.fact('Active model').accessible, detail.fact('Active model').title)
    assert.equal(detail.fact('Last failure').title, longFailure)
    assert.equal(detail.fact('Last failure').accessible, longFailure)
    // Counts and delimiters are real, unhidden text, not reconstructed from the title.
    const valueOf = label => detail.children.find((node, index) => node.type === 'dd' && detail.children[index - 1].kids[0] === label)
    const retry = valueOf('Retries')
    assert.equal(retry.kids.length, 1)
    assert.equal(retry.kids[0].props['aria-hidden'], undefined)
    assert.deepEqual(retry.kids[0].kids.map(part => part.kids[0]), ['0 / —', ' · ', 'Fallbacks 0'])
    for (const part of retry.kids[0].kids) assert.equal(part.props['aria-hidden'], undefined)
    const worktree = valueOf('Worktree')
    assert.equal(worktree.kids.length, 1)
    assert.equal(worktree.kids[0].props['aria-hidden'], undefined)
    assert.deepEqual(worktree.kids[0].kids.map(part => part.kids[0]), ['Merge conflict', ' · ', '2 conflicts'])
    for (const part of worktree.kids[0].kids) assert.equal(part.props['aria-hidden'], undefined)
    // An unknown host state is shown verbatim, never replaced by a dash or dropped.
    response = governanceResult()
    Object.assign(response.children[0], { worktree: { ...response.children[0].worktree, state: 'custom_paused_requires_attention', conflictFiles: [] } })
    await refresh()
    detail = governanceDetailsOf(details)
    assert.equal(detail.fact('Worktree').visible, 'custom_paused_requires_attention')
    assert.equal(detail.fact('Worktree').title, 'custom_paused_requires_attention')
    assert.ok(!detail.fact('Worktree').visible.includes('conflict'))
    // Other locale-known abnormal states remain usable and singular counts are grammatical.
    response = governanceResult()
    Object.assign(response.children[0], { worktree: { ...response.children[0].worktree, state: 'cleanup_failed', conflictFiles: ['src/a.ts'] } })
    await refresh()
    detail = governanceDetailsOf(details)
    assert.equal(detail.fact('Worktree').visible, 'Cleanup failed · 1 conflict')
    // No worktree or route means no blank rows; actual retry and diagnostic values remain.
    response = governanceResult()
    Object.assign(response.children[0], { worktree: null, activeRoute: null })
    await refresh()
    detail = governanceDetailsOf(details)
    assert.equal(detail.fact('Worktree'), undefined)
    assert.equal(detail.fact('Active model'), undefined)
    assert.equal(detail.fact('Source').visible, 'scenario · build')
    assert.equal(detail.fact('Retries').visible, '1 / 3 · Fallbacks 2')
    assert.ok(!detail.facts.some(fact => fact.visible === '—'))
  } finally { details.unmount() }
})

test('governance detail labels exist in both shipped locales and the component never writes', () => {
  const keys = ['scopeCount', 'conflictOne', 'conflictMany', 'worktreeActive', 'worktreeReady', 'worktreeConflict', 'worktreeCleanupFailed', 'worktreeMerged', 'worktreeSynced', 'worktreeDiscarded']
  for (const key of keys) {
    assert.equal(typeof T.zh[`governance.${key}`], 'string', key)
    assert.equal(typeof T.en[`governance.${key}`], 'string', key)
  }
  assert.equal(T.fillTemplate(T.zh['governance.scopeCount'], { n: 49 }), '49 项')
  assert.equal(T.fillTemplate(T.en['governance.scopeCount'], { n: 49 }), '49 items')
  for (const [n, zh, en] of [[0, '', ''], [1, '', 'conflict'], [2, '', 'conflicts']]) assert.equal(T.fillTemplate(T.zh['governance.conflictOne'], { n }), `${n} 项冲突`)
  for (const [n, en] of [[1, '1 conflict'], [2, '2 conflicts']]) assert.equal(T.fillTemplate(T.en[n === 1 ? 'governance.conflictOne' : 'governance.conflictMany'], { n }), en)
})

test('allowed tools uses zero-argument live catalog, then falls back to legacy and built-ins', async test => {
  let value = catalogResult
  const calls = []
  const scope = fakeScope({ initial: { toolCatalog: ['legacy'], toolOrigins: [{ name: 'legacy', provider: 'old' }] } })
  const { render, listeners } = registeredClient(test, {
    get: async id => ({ ok: true, value: sessionState(id, false) }),
    getToolCatalog: async (...args) => { calls.push(args); return { ok: true, value } },
  }, scope)
  const picker = render('input.right')
  await settleSessionPanel()
  assert.equal(calls.length, 0)
  picker.tree.kids[0].props.onClick()
  const panel = mountAllowed(scope, {}, picker)
  const tools = () => nodes(picker.tree).find(n => n.type === T.AllowedToolsPanel).props
  await settleSessionPanel()
  assert.deepEqual(calls, [[]])
  assert.deepEqual(tools().pluginValue.toolOrigins, value.origins)
  assert.equal(panel.box('live_tool').props.checked, false)
  assert.ok(!panel.rows().some(row => row.props['data-tool'] === 'legacy'))
  value = { ok: false, error: { code: 'DOWN', message: 'offline' } }
  listeners.get('settings/document-updated')()
  await timers.at(-1).fn()
  assert.deepEqual(calls, [[], []])
  assert.equal(panel.box('legacy').props.checked, false)
  assert.equal(panel.box('delegate').props.checked, true)
  assert.equal(panel.alert(), undefined)
  panel.view.unmount()
  assert.equal(listeners.size, 0)
})

test('official defaultModel is live, revision fenced and residual legacy worker fields are ignored', async test => {
  const allowedModels = [{ provider: 'p', model: 'one' }]
  const official = fakeScope({ initial: { enabled: false, allowedModels } })
  const worker = fakeScope({ initial: { workerProvider: 'legacy', workerModel: 'old', workerReasoningEffort: 'high' } })
  const picker = mountPicker({ sessionId: undefined, scopes: { official, worker, orch: worker }, t: key => T.zh[key] })
  test.after(picker.view.unmount)
  picker.open()
  await settleSessionPanel()
  const row = () => nodes(picker.view.tree).find(n => n.type === T.RouteRow).props
  // A complete legacy plugin route never stands in for the official defaultModel.
  assert.deepEqual(plain(row().route), { provider: '', model: '', effort: '' })
  assert.equal(row().unsetLabel, '跟随父模型（默认）')
  official.externalSet({ defaultModel: allowedModels[0] })
  assert.deepEqual(plain(row().route), { ...allowedModels[0], effort: 'high' })
  await row().onChange({ provider: 'q', model: 'two', effort: 'low' })
  assert.deepEqual([official.calls.length, worker.calls.length], [0, 0])
  await flushRoutePicker(picker)
  assert.deepEqual(plain(official.calls[0]), { expected: 2, ops: [
    { op: 'set', path: ['defaultModel'], value: { provider: 'q', model: 'two' } },
  ] })
  assert.deepEqual(plain(worker.calls[0]), { expected: 1, ops: [
    { op: 'set', path: ['workerReasoningEffort'], value: 'low' },
  ] })
  await row().onChange({ provider: 'q', model: 'two', effort: '' })
  assert.equal(worker.calls.length, 1)
  await flushRoutePicker(picker)
  assert.equal(worker.getSnapshot().value.workerReasoningEffort, '')
  assert.equal(worker.calls.length, 2)
  assert.deepEqual(plain(worker.calls.at(-1).ops), [
    { op: 'set', path: ['workerReasoningEffort'], value: '' },
  ])
  await row().onChange({ provider: '', model: '', effort: '' })
  await flushRoutePicker(picker)
  assert.equal(official.calls.length, 2)
  assert.deepEqual(plain(official.calls.at(-1)), { expected: 3, ops: [{ op: 'unset', path: ['defaultModel'] }] })
  assert.deepEqual(official.getSnapshot().value, { enabled: false, allowedModels })
  assert.deepEqual(plain(row().route), { provider: '', model: '', effort: '' })
  // Neither following the parent nor changing effort rewrites the retired worker fields.
  assert.deepEqual(worker.getSnapshot().value, { workerProvider: 'legacy', workerModel: 'old', workerReasoningEffort: '' })
  assert.ok(worker.calls.every(call => call.ops.every(op => op.path[0] === 'workerReasoningEffort' && op.op === 'set')))
})
test('read-only or unavailable official settings never fall back to legacy worker fields', async test => {
  for (const options of [{ writable: false }, { status: 'loading' }]) {
    const worker = fakeScope({ initial: { workerProvider: 'p', workerModel: 'legacy', workerReasoningEffort: 'high' } })
    const official = fakeScope({ ...options, initial: { defaultModel: { provider: 'o', model: 'ignore' } } })
    const picker = mountPicker({ sessionId: undefined, scopes: { worker, official, orch: worker } })
    test.after(picker.view.unmount)
    picker.open()
    await settleSessionPanel()
    const row = nodes(picker.view.tree).find(n => n.type === T.RouteRow).props
    assert.equal(row.disabled, true)
    // A ready read-only official scope is displayed; an unready one follows the parent.
    assert.deepEqual(plain(row.route), options.writable === false
      ? { provider: 'o', model: 'ignore', effort: 'high' }
      : { provider: '', model: '', effort: '' })
    const failure = await row.onChange({ provider: 'p', model: 'new', effort: 'low' })
    assert.equal(failure, 'route.readonly')
    assert.deepEqual([official.calls.length, worker.calls.length], [0, 0])
    assert.deepEqual(worker.getSnapshot().value, { workerProvider: 'p', workerModel: 'legacy', workerReasoningEffort: 'high' })
  }
})
test('legacy disabled scenarios migrate per item, preserve labels and switch between three fallback states', async test => {
  const entries = [{ ...workspaceEntry, scenarioLabel: 'QA' }, { ...workspaceEntry, scenario: 'review' }]
  const remote = fakeScenarioRemote({ enabled: false, entries })
  const panel = mountScenarioSettings(test, { sessionRemote: remote })
  await settleSessionPanel()
  const summaries = () => nodes(panel.summary()).filter(n => n.props?.['data-row'] === 'scenario-summary')
  assert.equal(summaries().length, 0)
  let modal = panel.openModal()
  assert.deepEqual(modal.items().map(n => n.kids[0]), ['QA', 'review'])
  assert.deepEqual(modal.switches().map(n => n.props.checked), [false, false])
  await modal.switches()[0].props.onChange(true)
  modal = await closeAndReopenScenario(panel)
  assert.deepEqual(lastScenarioWrite(remote), { enabled: true, entries: entries.map((entry, i) => ({ ...entry, enabled: i === 0 })) })
  assert.equal(summaries().length, 1)
  const mode = value => modal.all().find(n => n.props?.['data-value'] === value)
  assert.equal(mode('inherit').props['aria-pressed'], true)
  await mode('custom').props.onClick()
  assert.equal(mode('custom').props['aria-pressed'], true)
  await modal.all().find(n => n.props?.label === 'fallback.add').props.onChange({ provider: 'x', model: 'backup', effort: 'high' })
  modal = await closeAndReopenScenario(panel)
  assert.deepEqual(lastScenarioWrite(remote).entries[0].fallbackRoutes, [{ provider: 'x', model: 'backup', reasoningEffort: 'high' }])
  await mode('none').props.onClick()
  modal = await closeAndReopenScenario(panel)
  assert.deepEqual(lastScenarioWrite(remote).entries[0].fallbackRoutes, [])
  await mode('inherit').props.onClick()
  modal = await closeAndReopenScenario(panel)
  assert.equal(Object.hasOwn(lastScenarioWrite(remote).entries[0], 'fallbackRoutes'), false)
  await modal.switches()[0].props.onChange(false)
  modal = await closeAndReopenScenario(panel)
  assert.equal(lastScenarioWrite(remote).enabled, false)
  assert.equal(summaries().length, 0)
})

test('two-step workbench saves retry limits, modes and ordered fallback routes without changing scenarios', async test => {
  const remote = fakeScenarioRemote()
  const panel = mountScenarioSettings(test, { sessionRemote: remote })
  await settleSessionPanel()
  let modal = panel.openModal()
  const flushDraft = async () => { modal = await closeAndReopenScenario(panel) }
  const value = () => remote.scope.getSnapshot().value
  const field = key => modal.all().find(n => n.props?.field === key || n.props?.['data-field'] === key || n.props?.dataField === key)
  const action = key => modal.all().find(n => n.props?.['data-action'] === 'fallback-' + key)
  const rows = () => modal.all().filter(n => n.type === T.RouteRow)
  assert.deepEqual(modal.all().filter(n => n.props?.['data-step']).map(n => n.props['data-step']), ['01', '02'])
  assert.equal(field('autoRetryEnabled').props.checked, true)
  await field('autoRetryEnabled').props.onChange(false)
  assert.equal(field('autoRetryMaxAttempts').props.disabled, true)
  await field('autoRetryEnabled').props.onChange(true)
  // The retry limit is a CustomSelect limited to the supported attempts.
  const retryRoot = { get tree() { return modal.view.tree } }
  const retry = mountPickerChild(retryRoot, (node) => node.props?.dataField === 'autoRetryMaxAttempts')
  test.after(retry.unmount)
  const retryTrigger = () => nodes(retry.tree).find((node) => node.props?.['data-custom-select'] === 'trigger')
  const retryOptions = () => nodes(retry.tree).filter((node) => node.props?.role === 'option')
  retryTrigger().props.onClick()
  assert.deepEqual(retryOptions().map((node) => node.props['data-value']), ['1', '2', '3'])
  await retryOptions().find((node) => node.props['data-value'] === '3').props.onClick()
  await flushDraft()
  assert.equal(value().autoRetryMaxAttempts, 3)
  // A stored limit the options no longer list still renders on the trigger and can be replaced.
  remote.scope.externalSet({ autoRetryMaxAttempts: 0 })
  assert.equal(retryTrigger().props['data-value'], '0')
  assert.equal(retryTrigger().kids[0].kids[0], '0')
  retryTrigger().props.onClick()
  await retryOptions().find((node) => node.props['data-value'] === '1').props.onClick()
  await flushDraft()
  assert.equal(value().autoRetryMaxAttempts, 1)
  // The default-fallback row is navigation only; the 02 card owns the fallback switch.
  assert.equal(nodes(modal.defaults()).some((node) => node.type === T.EnableSwitch), false)
  assert.equal(modal.all().filter((node) => node.props?.field === 'workerFallbackEnabled').length, 1)
  // The custom scenarios sit under their own restrained label, below the default row's separator.
  const customLabel = modal.all().find((node) => node.kids?.[0] === 'scenarioRouting.customScenarios')
  assert.ok(customLabel, 'the custom scenario list carries a micro label')
  assert.equal(customLabel.props.style.justifyContent, 'flex-start')
  const labelBlock = modal.all().find((node) => node.kids?.includes(customLabel))
  assert.equal(labelBlock.props.style.padding, '10px 12px 4px')
  const defaultRow = modal.defaults()
  const defaultNav = modal.all().find((node) => node.kids?.includes(defaultRow))
  const defaultBlock = modal.all().find((node) => node.kids?.includes(defaultNav))
  assert.equal(defaultBlock.props.style.padding, '6px 10px 8px')
  assert.equal(defaultBlock.props.style.borderBottom,
    '1px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent))')
  const scenarioList = modal.all().find((node) => node.props?.['data-list'] === 'scenario-routing-items')
  assert.equal(scenarioList.props.style.gap, '4px')
  assert.equal(scenarioList.props.style.padding, '0 10px 6px')
  await field('workerFallbackEnabled').props.onChange(true)
  await modal.all().find(n => n.props?.['data-value'] === 'auto').props.onClick()
  await flushDraft()
  assert.equal(value().workerFallbackEnabled, true)
  assert.equal(value().workerFallbackMode, 'auto')
  const a = { provider: 'p', model: 'a' }, b = { provider: 'p', model: 'b' }
  await rows().at(-1).props.onChange(a)
  await rows().at(-1).props.onChange(b)
  await rows()[0].props.onChange({ ...a, effort: 'low' })
  await action('down').props.onClick()
  await flushDraft()
  assert.deepEqual(plain(value().workerFallbackRoutes), [b, { ...a, reasoningEffort: 'low' }])
  await modal.all().filter(n => n.props?.['data-action'] === 'fallback-up')[1].props.onClick()
  await action('remove').props.onClick()
  await flushDraft()
  assert.deepEqual(plain(value().workerFallbackRoutes), [b])
  remote.scope.externalSet({ workerFallbackRoutes: Array(16).fill(a) })
  assert.equal(rows().length, 16)
  assert.equal(modal.all().some(n => n.props?.label === 'fallback.add'), false)
  assert.deepEqual(value().scenarioRoutingEntries, [])
})

test('session scope uses only setConfig for the model, retry settings and fallback chains', async test => {
  const official = fakeScope({ initial: { defaultModel: { provider: 'p', model: 'global' } } })
  const worker = fakeScope()
  let state = sessionState('S1', true, [], 4, true, { workerRoute: { provider: 'p', model: 'session' } })
  const calls = []
  const sessionRemote = { async call(method, id, patch, revision) {
    if (method === 'get') return state
    calls.push(plain([method, id, patch, revision]))
    state = { ...state, revision: revision + 1, config: { ...state.config, ...plain(patch) } }
    return state
  } }
  const panel = mountScenarioSettings(test, { sessionRemote, scopes: { official, worker, orch: worker } })
  await settleSessionPanel()
  const row = nodes(panel.picker.view.tree).find(n => n.type === T.RouteRow)
  assert.equal(row.props.route.model, 'session')
  const route = { provider: 'p', model: 'other' }
  await row.props.onChange(route)
  const modal = panel.openModal()
  await modal.all().find(n => n.props?.field === 'autoRetryEnabled').props.onChange(false)
  await modal.all().find(n => n.props?.label === 'fallback.add').props.onChange(route)
  assert.deepEqual(calls, [])
  await closeAndReopenScenario(panel)
  assert.deepEqual(calls, [
    ['setConfig', 'S1', { workerRoute: route, autoRetryEnabled: false, workerFallbackRoutes: [route] }, 4],
  ])
  assert.deepEqual([worker.calls, official.calls], [[], []])
})

test('isolated portals, frame inset, listeners and viewport follow the trigger owner document', async test => {
  const events = new Map()
  const listeners = { addEventListener(name, fn) { events.set(name, fn) }, removeEventListener(name) { events.delete(name) } }
  let measured = false
  const win = { ...listeners, innerWidth: 350, innerHeight: 420, getComputedStyle(node) {
    assert.equal(this, win)
    assert.equal(node, doc.documentElement)
    measured = true
    return { getPropertyValue(key) { assert.equal(key, '--dsh-frame-overlay-top'); return '88px' } }
  } }
  const doc = { ...listeners, body: {}, documentElement: {}, defaultView: win }
  const anchor = { ownerDocument: doc, getBoundingClientRect: () => ({ top: 350, bottom: 380, left: 30, right: 330, width: 300 }) }
  const row = mountRow({ groups: ROW_GROUPS })
  nodes(row.view.tree).find(n => n.props?.ref).props.ref.current = anchor
  row.open()
  assert.equal(portals.at(-1).target, doc.body)
  assert.equal(row.listbox().props.style.width, 334)
  assert.equal(row.listbox().props['data-side'], 'up')
  assert.deepEqual([...events.keys()].sort(), ['pointerdown', 'resize', 'scroll'])
  row.view.unmount()
  assert.equal(events.size, 0)
  const picker = mountPicker({ sessionId: undefined })
  picker.view.tree.kids[0].props.ref.current = anchor
  picker.open()
  await settleSessionPanel()
  assert.ok(measured)
  assert.equal(portals.at(-1).target, doc.body)
  assert.ok(events.has('keydown'))
  picker.view.unmount()
  assert.equal(events.size, 0)
})

// ---- Reusable worktree after merge -------------------------------------------------

test('deleteWorktreeAfterMerge is a strict boolean with off defaults and mirrors to the global snapshot', () => {
  const descriptors = T.createSessionToolsDescriptors()
  const patchCodec = descriptors.find(({ method }) => method === 'setConfig').parameters[1].codec
  assert.equal(patchCodec.mode, 'strict')
  const parse = patchCodec.create().parse
  const FIELD = 'deleteWorktreeAfterMerge'
  for (const value of [true, false]) {
    assert.deepEqual(plain(parse(fromWire({ [FIELD]: value }))), { [FIELD]: value })
    assert.equal(T.createGlobalSnapshot({ [FIELD]: value })[FIELD], value)
  }
  for (const value of [undefined, null, 0, 1, 'true', 'false', [], {}]) {
    const patch = fromWire({ [FIELD]: null })
    patch[FIELD] = value
    assert.throws(() => parse(patch), { name: 'TypeError' })
    assert.equal(T.createGlobalSnapshot({ [FIELD]: value })[FIELD], false)
  }
  assert.equal(T.createGlobalSnapshot(undefined)[FIELD], false)
  assert.equal(T.createGlobalSnapshot({})[FIELD], false)
  const config = sessionDefaults()
  const server = createSessionToolsDescriptors().find(({ method }) => method === 'setConfig').parameters[1].codec.create().parse
  for (const value of [true, false]) {
    assert.deepEqual(plain(parse(fromWire({ [FIELD]: value }))), server({ [FIELD]: value }))
  }
  for (const value of [null, 0, 'true', []]) {
    const patch = fromWire({ [FIELD]: null })
    patch[FIELD] = value
    assert.throws(() => parse(patch), { name: 'TypeError' })
    assert.throws(() => server({ [FIELD]: value }), TypeError)
  }
  // Result codecs on both sides hydrate a snapshot that predates the field as false.
  for (const method of ['get', 'set', 'setConfig', 'clear']) {
    const clientParse = Object.fromEntries(descriptors.map((d) => [d.method, d]))[method].result.create().parse
    const serverParse = Object.fromEntries(createSessionToolsDescriptors().map((d) => [d.method, d]))[method].result.create().parse
    const legacy = sessionState('S1', true, [], 2)
    delete legacy.config[FIELD]
    assert.equal(plain(clientParse(fromWire(legacy))).config[FIELD], false, method)
    assert.equal(serverParse(legacy).config[FIELD], false, method)
    for (const invalid of [null, 0, 'false', [], {}]) {
      assert.throws(() => clientParse(fromWire({ ...legacy, config: { ...config, [FIELD]: invalid } })), { name: 'TypeError' })
      assert.throws(() => serverParse({ ...legacy, config: { ...config, [FIELD]: invalid } }), TypeError)
    }
  }
})

test('the More dialog renders the delete-after-merge switch off by default and saves boolean changes globally', async (test) => {
  const scope = fakeScope()
  const field = mountMoreSetting(scope, 'deleteWorktreeAfterMerge')
  test.after(field.view.unmount)
  const toggle = () => field.toggle()
  assert.equal(toggle().props.field, 'deleteWorktreeAfterMerge')
  assert.equal(toggle().props.label, 'deleteWorktreeAfterMerge.label')
  assert.equal(toggle().props.hint, 'deleteWorktreeAfterMerge.hint')
  assert.equal(toggle().props.checked, false)
  assert.equal(toggle().props.disabled, false)
  assert.equal(scope.calls.length, 0, 'an omitted legacy switch reads as off without a write')
  assert.match(T.zh['deleteWorktreeAfterMerge.label'], /合回后自动删除工作树/)
  assert.match(T.en['deleteWorktreeAfterMerge.label'], /Delete worktree automatically after merge/)
  assert.match(T.zh['deleteWorktreeAfterMerge.hint'], /默认关闭.*原位对齐主线.*send_message.*最终收尾轮显式清理/)
  assert.match(T.en['deleteWorktreeAfterMerge.hint'], /Off by default.*realigns it in place to mainline HEAD.*send_message.*final delivery turn/)
  await toggle().props.onChange(true)
  assert.equal(scope.calls.length, 0)
  await field.flush()
  assert.deepEqual(plain(scope.calls[0]), { ops: [{ op: 'set', path: ['deleteWorktreeAfterMerge'], value: true }], expected: 1 })
  assert.equal(toggle().props.checked, true)
  await toggle().props.onChange(false)
  assert.equal(scope.calls.length, 1)
  await field.flush()
  assert.deepEqual(plain(scope.calls[1]), { ops: [{ op: 'set', path: ['deleteWorktreeAfterMerge'], value: false }], expected: 2 })
  assert.equal(toggle().props.checked, false)
  assert.equal(field.alert(), undefined)
})

test('the delete-after-merge switch honors stored values and read-only scopes and reports failed saves', async (test) => {
  for (const options of [
    { writable: false, initial: { deleteWorktreeAfterMerge: true } },
    { reject: 'delete-after-merge setting could not be saved' },
    { drop: 'deleteWorktreeAfterMerge' },
  ]) {
    const scope = fakeScope(options)
    const field = mountMoreSetting(scope, 'deleteWorktreeAfterMerge')
    test.after(field.view.unmount)
    const previous = field.toggle().props.checked
    assert.equal(previous, options.writable === false)
    assert.equal(field.toggle().props.disabled, options.writable === false)
    await field.toggle().props.onChange(!previous)
    if (options.writable === false) assert.equal(scope.calls.length, 0)
    await field.flush()
    if (options.writable === false) {
      assert.equal(field.toggle().props.checked, previous)
      assert.equal(scope.calls.length, 0)
      assert.equal(field.alert(), undefined)
    } else {
      assert.equal(field.toggle().props.checked, !previous)
      assert.equal(field.alert().kids[0], options.reject ?? 'route.saveFailed')
      assert.equal(field.toggle().props.disabled, false)
    }
  }
})

test('the delete-after-merge switch saves session-only patches when a session scope is open', async (test) => {
  const scope = fakeScope()
  let state = sessionState('legacy', true, [], 4)
  const calls = []
  const sessionRemote = { async call(method, id, patch, revision) {
    calls.push(plain([method, id, patch ?? null, revision ?? null]))
    if (method === 'get') return state
    assert.equal(method, 'setConfig')
    assert.equal(revision, state.revision)
    state = sessionState(id, true, [], revision + 1, true, { ...state.config, ...plain(patch) })
    return state
  } }
  const field = mountMoreSetting(scope, 'deleteWorktreeAfterMerge', { sessionId: 'legacy', sessionRemote })
  test.after(field.view.unmount)
  await settleSessionPanel()
  assert.equal(calls.length, 1, 'viewing a legacy value does not persist a migration')
  assert.equal(field.toggle().props.checked, false)
  await field.toggle().props.onChange(true)
  assert.equal(calls.length, 1)
  await field.flush()
  assert.deepEqual(calls.at(-1), ['setConfig', 'legacy', { deleteWorktreeAfterMerge: true }, 4])
  assert.equal(field.toggle().props.checked, true)
  await field.toggle().props.onChange(false)
  assert.equal(calls.length, 2)
  await field.flush()
  assert.deepEqual(calls.at(-1), ['setConfig', 'legacy', { deleteWorktreeAfterMerge: false }, 5])
  assert.equal(field.toggle().props.checked, false)
  assert.deepEqual(scope.calls, [], 'the global scope is never written while a session is open')
})

test('the governance row counts reusable synced worktrees and keeps the legacy text when none exist', async (test) => {
  const SETTLED = { activeLeases: 0, worktreePendingReview: 0, running: 0, ended: 0, worktreeTotal: 1 }
  let response = governanceResult()
  const { render, listeners } = registeredClient(test, { getSessionGovernance: async () => ({ ok: true, value: response }) })
  const row = render('session.panel.environment.row')
  const text = () => row.tree?.kids[0].kids[1].kids[0]
  const refresh = async () => { listeners.get('api-session/status')(); await timers.at(-1).fn() }
  await settleSessionPanel()
  assert.equal(text(), '活跃写租约 2 · 待评审 Worktree 1')

  // A synced tree counts as reusable and adds its segment; pending and lease counts stay visible.
  response = governanceResult()
  response.worktrees.push({ id: 'wt2', childId: 'c1', branch: 'reuse', state: 'synced', label: null, conflictFiles: [] })
  response.counts = { ...SETTLED, activeLeases: 2, worktreePendingReview: 1, running: 1, worktreeTotal: 2 }
  await refresh()
  assert.equal(text(), '活跃写租约 2 · 待评审 Worktree 1 · 可复用工作树 1')

  // Every other count at zero but a synced tree still keeps the row alive.
  response.counts = { ...SETTLED, worktreeTotal: 2 }
  await refresh()
  assert.ok(row.tree, 'a synced worktree alone keeps the row visible')
  assert.equal(text(), '活跃写租约 0 · 待评审 Worktree 0 · 可复用工作树 1')

  // Multiple synced trees are counted; non-synced rows never count.
  response = governanceResult()
  response.worktrees.push(
    { id: 'wt2', childId: 'c1', branch: 'reuse', state: 'synced', label: null, conflictFiles: [] },
    { id: 'wt3', childId: 'c2', branch: 'reuse-2', state: 'synced', label: null, conflictFiles: [] },
    { id: 'wt4', childId: 'c3', branch: 'old', state: 'merged', label: null, conflictFiles: [] },
  )
  response.counts = { ...SETTLED, activeLeases: 0, worktreePendingReview: 0, running: 0, worktreeTotal: 4 }
  await refresh()
  assert.equal(text(), '活跃写租约 0 · 待评审 Worktree 0 · 可复用工作树 2')

  // With syncedCount back at zero the row is hidden when idle and shows the original text otherwise.
  response.worktrees = [{ id: 'wt4', childId: 'c3', branch: 'old', state: 'merged', label: null, conflictFiles: [] }]
  await refresh()
  assert.equal(row.tree, null)
  response.counts = { ...SETTLED, activeLeases: 2, worktreePendingReview: 1, running: 1 }
  await refresh()
  assert.equal(text(), '活跃写租约 2 · 待评审 Worktree 1')
  row.unmount()
  assert.equal(listeners.size, 0)
})

test('an english governance row uses the localized reusable worktree label', async (test) => {
  const response = governanceResult()
  response.worktrees.push({ id: 'wt2', childId: 'c1', branch: 'reuse', state: 'synced', label: null, conflictFiles: [] })
  const { render } = registeredClient(test, { getSessionGovernance: async () => ({ ok: true, value: response }) })
  const row = render('session.panel.environment.row', { t: (key) => T.en[key] })
  await settleSessionPanel()
  assert.equal(row.tree.kids[0].kids[1].kids[0], 'Active write leases 2 · Worktrees for review 1 · Reusable worktrees 1')
  row.unmount()
})

test('governance liveReader refreshes via ctx.remote.$on, connection/reset, and missing hover item mount without looping', async (test) => {
  let response = governanceResult()
  let calls = 0
  const { render, listeners, remoteListeners } = registeredClient(test, {
    getSessionGovernance: async () => { calls++; return { ok: true, value: response } },
  })
  const row = render('session.panel.environment.row')
  await settleSessionPanel()
  assert.equal(calls, 1)
  for (const event of ['settings/document-updated', 'api-session/added', 'api-session/removed', 'api-session/activity', 'api-session/status']) {
    assert.equal(typeof remoteListeners.get(event), 'function', `remote.$on should subscribe to ${event}`)
  }
  assert.equal(typeof listeners.get('connection/reset'), 'function')

  // DSH 0.4.0 delivers api-session/added over ctx.remote.$on; newly added subagents appear after refresh.
  const childTwo = { ...governanceResult().children[0], childId: 'c2', activeRoute: { provider: 'p', model: 'm2', reasoningEffort: 'low' } }
  response = { ...governanceResult(), children: [...governanceResult().children, childTwo] }
  const beforeRemote = timers.length
  remoteListeners.get('api-session/added')()
  assert.equal(timers.length, beforeRemote + 1)
  await timers.at(-1).fn()
  assert.equal(calls, 2)
  const detailsTwo = render('session.panel.activity.item.details', { itemId: 'c2' })
  assert.equal(governanceDetailsOf(detailsTwo).fact('当前模型').visible, 'p/m2 · low')

  // Mounting a hover card for a brand-new item missing from the cached snapshot triggers one coalesced refresh.
  const childThree = { ...governanceResult().children[0], childId: 'c3', activeRoute: { provider: 'p', model: 'm3', reasoningEffort: 'max' } }
  response = { ...response, children: [...response.children, childThree] }
  const beforeMissing = timers.length
  const detailsThree = render('session.panel.activity.item.details', { itemId: 'c3' })
  assert.equal(detailsThree.tree, null)
  assert.equal(timers.length, beforeMissing + 1)
  await timers.at(-1).fn()
  assert.equal(calls, 3)
  assert.equal(governanceDetailsOf(detailsThree).fact('当前模型').visible, 'p/m3 · max')

  // An unmanaged item missing even after refresh must not trigger an infinite refresh loop.
  const beforeUnmanaged = timers.length
  const unmanaged = render('session.panel.activity.item.details', { itemId: 'native-child' })
  assert.equal(timers.length, beforeUnmanaged + 1)
  await timers.at(-1).fn()
  assert.equal(calls, 4)
  assert.equal(unmanaged.tree, null)
  assert.equal(timers.length, beforeUnmanaged + 1)

  // Reconnect resets also schedule a refresh.
  const beforeReset = timers.length
  listeners.get('connection/reset')()
  assert.equal(timers.length, beforeReset + 1)
  await timers.at(-1).fn()
  assert.equal(calls, 5)

  row.unmount()
  detailsTwo.unmount()
  detailsThree.unmount()
  unmanaged.unmount()
  assert.equal(listeners.size, 0)
  assert.equal(remoteListeners.size, 0)
})

test('failed global interval save shows only the inline behavior alert', async () => {
  const orch = fakeScope({ initial: { superviseIntervalSeconds: 900 } })
  let attempts = 0
  orch.mutate = async () => { attempts++; return false }
  const picker = mountPicker({ scopes: { worker: fakeScope(), orch }, sessionId: undefined })
  picker.open()
  openBehavior(picker.view)
  const more = mountPickerChild(picker.view, (node) => node.type === T.MoreSettingsPanel)
  const interval = mountPickerChild(more, (node) => node.type === T.SuperviseIntervalField)
  const input = () => nodes(interval.tree).find((node) => node.type === 'input')
  input().props.onChange({ target: { value: '180' } })
  await input().props.onBlur()
  await settleSessionPanel()
  assert.equal(attempts, 0)
  const closeMore = nodes(picker.view.tree).find((node) => node.type === T.MoreSettingsPanel).props.onClose
  await closeMore()
  await settleSessionPanel()
  assert.equal(attempts, 1)
  const alerts = (view) => nodes(view.tree).filter((node) => node.props?.role === 'alert').map((node) => node.kids[0])
  assert.deepEqual(alerts(picker.view), ['route.saveFailed'])
  interval.unmount()
  more.unmount()
  picker.view.unmount()
})

test('reduced motion stops the switch transition without moving the knob, and the switch follows host tokens', () => {
  const view = mount(T.EnableSwitch, { checked: true, disabled: false, onChange() {}, label: 'fallback.switch' })
  const track = nodes(view.tree).find((node) => node.props?.['data-switch'] === 'on')
  const knob = track.kids[0]
  // An ON switch keeps its knob at the far end: reduced motion only removes the transition.
  assert.equal(knob.props.style.transform, 'translateX(16px)')
  assert.equal(knob.props.style.transition, 'transform 160ms ease')
  assert.equal(knob.props.style.background, 'var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-layer-1, Canvas))')
  assert.equal(track.props.style.background, 'var(--dsw-alias-link, var(--dsw-alias-brand-primary, currentColor))')
  view.unmount()

  const reduced = T.MOTION_CSS.slice(T.MOTION_CSS.indexOf('@media (prefers-reduced-motion: reduce)'))
  assert.match(reduced, /\[data-switch\] > span \{ transition: none !important; \}/)
  assert.doesNotMatch(reduced, /\[data-switch\][^{]*\{[^}]*transform/)

  const focused = mount(T.EnableSwitch, { checked: false, disabled: false, onChange() {}, label: 'fallback.switch' })
  nodes(focused.tree).find((node) => node.type === 'input').props.onFocus()
  const ring = nodes(focused.tree).find((node) => node.props?.['data-switch'] === 'off')
  const offKnob = ring.kids[0]
  assert.equal(offKnob.props.style.transform, 'translateX(0)')
  assert.equal(offKnob.props.style.background, 'var(--dsw-alias-switch-thumb, var(--dsw-alias-bg-layer-1, Canvas))')
  assert.equal(ring.props.style.boxShadow,
    '0 0 0 2px var(--dsw-alias-link, var(--dsw-alias-brand-primary, currentColor))')
  focused.unmount()
})

test('the discard-and-switch-to-global confirmation uses the host error token for border and text', () => {
  const view = mount(T.SessionClearConfirmDialog, {
    anchor: null,
    overlayRef: { current: null },
    dialogRef: { current: null },
    onCancel() {},
    onConfirm() {},
    t: (key) => T.zh[key],
  })
  const confirm = nodes(view.tree).find((node) => node.props?.['data-action'] === 'confirm-clear-session')
  assert.equal(confirm.kids[0], '确认弃用并切回全局')
  assert.equal(confirm.props.style.borderColor,
    'var(--dsw-alias-state-error-primary, var(--dsw-alias-label-error, currentColor))')
  assert.equal(confirm.props.style.color,
    'var(--dsw-alias-state-error-primary, var(--dsw-alias-label-error, currentColor))')
  const cancel = nodes(view.tree).find((node) => node.props?.['data-action'] === 'cancel-clear-session')
  assert.equal(cancel.props.style.color, 'inherit')
  view.unmount()
})

test('a press or Escape inside a custom select never dismisses the surface that owns it', () => {
  const picker = mountPicker()
  picker.open()
  const open = () => nodes(picker.view.tree).some((node) => node.props?.['data-panel'] === 'orchestrator-settings')
  assert.equal(open(), true)
  // The listbox is portalled to the body, so the owning panel would see it as an outside press.
  pointerDown({ closest: (selector) => (selector === '[data-custom-select]' ? {} : null) })
  assert.equal(open(), true)
  const escape = fakeDocument.listeners.filter(({ type }) => type === 'keydown').at(-1).fn
  escape({ key: 'Escape', target: { closest: (selector) => (selector === '[data-custom-select]' ? {} : null) },
    preventDefault() {}, stopPropagation() {} })
  assert.equal(open(), true)
  pointerDown({})
  assert.equal(open(), false)
  picker.view.unmount()
})

test('the global default route follows the parent model unless a complete official defaultModel is stored', async test => {
  const official = fakeScope({ initial: { enabled: false, allowedModels: [] } })
  const worker = fakeScope({ initial: { workerProvider: 'legacy', workerModel: 'old', workerReasoningEffort: 'high' } })
  const picker = mountPicker({ sessionId: undefined, scopes: { official, worker, orch: worker }, t: key => T.zh[key] })
  test.after(picker.view.unmount)
  picker.open()
  await settleSessionPanel()
  const row = () => nodes(picker.view.tree).find(n => n.type === T.RouteRow).props
  // No official route: residual legacy plugin fields cannot supply one.
  assert.deepEqual(plain(row().route), { provider: '', model: '', effort: '' })
  assert.equal(row().unsetLabel, '跟随父模型（默认）')
  // A half-filled official defaultModel is not a route either.
  official.externalSet({ defaultModel: { provider: 'p', model: '' } })
  assert.deepEqual(plain(row().route), { provider: '', model: '', effort: '' })
  // A complete official defaultModel wins and keeps the plugin's reasoning effort.
  official.externalSet({ defaultModel: { provider: 'p', model: 'one' } })
  assert.deepEqual(plain(row().route), { provider: 'p', model: 'one', effort: 'high' })
  assert.equal(row().unsetLabel, '跟随父模型（默认）')
  // Clearing it returns to following the parent instead of restoring a legacy route.
  official.externalSet({ defaultModel: undefined })
  assert.deepEqual(plain(row().route), { provider: '', model: '', effort: '' })
  assert.deepEqual(worker.getSnapshot().value, { workerProvider: 'legacy', workerModel: 'old', workerReasoningEffort: 'high' })
})

test('2B regression: a plugin page multi-field edit stays staged and one save sends all ops in one mutate', async (test) => {
  const orch = fakeScope({ initial: { enabled: true, deleteWorktreeAfterMerge: false } })
  const page = mountPluginPage({ orch })
  test.after(page.unmount)
  await flushPage()
  const save = () => page.all().find((node) => node.props?.['data-action'] === 'plugin-page-save')
  assert.equal(save().props.disabled, true)
  await page.switchFor('enabled').props.onChange(false)
  await page.switchFor('deleteWorktreeAfterMerge').props.onChange(true)
  assert.equal(orch.calls.length, 0, 'page edits stay in the draft')
  assert.equal(page.switchFor('enabled').props.checked, false)
  assert.equal(save().props.disabled, false)
  assert.equal(save().props['data-state'], 'dirty')
  await save().props.onClick()
  await flushPage(); await flushPage(); await flushPage()
  assert.equal(orch.calls.length, 1)
  assert.deepEqual(plain(orch.calls[0].ops), [
    { op: 'set', path: ['enabled'], value: false },
    { op: 'set', path: ['deleteWorktreeAfterMerge'], value: true },
  ])
  assert.equal(orch.calls[0].expected, 1)
  assert.equal(orch.getSnapshot().value.enabled, false)
  assert.equal(orch.getSnapshot().value.deleteWorktreeAfterMerge, true)
  assert.equal(save().props.disabled, true)
})

test('2B regression: a global conversation-picker edit batch flushes once from a child close and the main close is idempotent', async (test) => {
  const orch = fakeScope({ initial: { enabled: true, worktreeIsolationEnabled: true, deleteWorktreeAfterMerge: false } })
  const picker = mountPicker({ scopes: { worker: fakeScope(), orch }, sessionId: undefined })
  picker.open(); await settleSessionPanel()
  const allowed = mountAllowed(orch, {}, picker.view)
  test.after(() => allowed.view.unmount())
  const mainField = (name) => nodes(picker.view.tree).find((node) => node.props?.field === name)
  await mainField('enabled').props.onChange(false)
  allowed.more().props.onClick()
  const more = mountPickerChild(picker.view, (node) => node.type === T.MoreSettingsPanel)
  const moreField = (name) => nodes(more.tree).find((node) => node.props?.field === name)
  await moreField('worktreeIsolationEnabled').props.onChange(false)
  await moreField('deleteWorktreeAfterMerge').props.onChange(true)
  assert.equal(orch.calls.length, 0, 'several controls still write nothing before close')
  await nodes(picker.view.tree).find((node) => node.type === T.MoreSettingsPanel).props.onClose()
  await settleSessionPanel(); await settleSessionPanel()
  assert.equal(orch.calls.length, 1, 'the child close sends one batch for every staged field')
  assert.deepEqual(plain(orch.calls[0].ops), [
    { op: 'set', path: ['enabled'], value: false },
    { op: 'set', path: ['worktreeIsolationEnabled'], value: false },
    { op: 'set', path: ['deleteWorktreeAfterMerge'], value: true },
  ])
  assert.equal(orch.calls[0].expected, 1)
  picker.open(); await settleSessionPanel(); await settleSessionPanel()
  assert.equal(orch.calls.length, 1, 'closing the main panel after the child flush writes nothing again')
  more.unmount()
})

test('2B regression: a session conversation-picker edit batch is one setConfig write for all staged fields', async (test) => {
  let state = sessionState('S1', true, ['delegate'], 4)
  const calls = []
  const sessionRemote = {
    async call(method, ...args) {
      calls.push(plain([method, ...args]))
      if (method === 'get') return state
      assert.equal(method, 'setConfig')
      const [, config, revision] = args
      assert.equal(revision, state.revision)
      state = sessionState('S1', true, state.allowedTools, state.revision + 1, true, plain(config))
      return state
    },
  }
  const picker = mountPicker({
    scopes: { worker: fakeScope(), orch: fakeScope(), official: fakeScope() },
    sessionId: 'S1', sessionRemote,
  })
  picker.open(); await settleSessionPanel(); await settleSessionPanel()
  const allowed = mountAllowed(fakeScope(), {}, picker.view)
  test.after(() => allowed.view.unmount())
  const writes = () => calls.filter((entry) => entry[0] === 'setConfig')
  const mainField = (name) => nodes(picker.view.tree).find((node) => node.props?.field === name)
  await mainField('enabled').props.onChange(false)
  allowed.more().props.onClick()
  const more = mountPickerChild(picker.view, (node) => node.type === T.MoreSettingsPanel)
  const moreField = (name) => nodes(more.tree).find((node) => node.props?.field === name)
  await moreField('worktreeIsolationEnabled').props.onChange(false)
  await moreField('deleteWorktreeAfterMerge').props.onChange(true)
  assert.equal(writes().length, 0)
  await nodes(picker.view.tree).find((node) => node.type === T.MoreSettingsPanel).props.onClose()
  await settleSessionPanel(); await settleSessionPanel()
  assert.equal(writes().length, 1)
  assert.deepEqual(plain(writes()[0][2]), {
    enabled: false, worktreeIsolationEnabled: false, deleteWorktreeAfterMerge: true,
  })
  assert.equal(writes()[0][3], 4)
  assert.equal(state.revision, 5)
  picker.open(); await settleSessionPanel(); await settleSessionPanel()
  assert.equal(writes().length, 1, 'the main close after a successful child flush is idempotent')
  more.unmount()
})

test('2B regression: clean opens and unchanged values write nothing; a failed draft auto-flushes on the next open', async (test) => {
  const orch = fakeScope({ initial: { enabled: true } })
  let attempts = 0
  let failFirst = true
  const original = orch.mutate
  orch.mutate = async (ops, expected) => {
    attempts++
    if (failFirst) { failFirst = false; return false }
    return original(ops, expected)
  }
  const picker = mountPicker({ scopes: { worker: fakeScope(), orch } })
  test.after(picker.view.unmount)
  const field = () => nodes(picker.view.tree).find((node) => node.props?.field === 'enabled')
  picker.open(); await settleSessionPanel(); await settleSessionPanel()
  picker.open(); await settleSessionPanel(); await settleSessionPanel()
  assert.equal(attempts, 0, 'a clean open and close never writes')
  picker.open(); await settleSessionPanel()
  await field().props.onChange(false)
  assert.equal(field().props.checked, false)
  await field().props.onChange(true)
  assert.equal(field().props.checked, true)
  picker.open(); await settleSessionPanel(); await settleSessionPanel()
  assert.equal(attempts, 0, 'reverting to the snapshot value clears the dirty patch')
  picker.open(); await settleSessionPanel()
  await field().props.onChange(false)
  picker.open(); await settleSessionPanel(); await settleSessionPanel(); await settleSessionPanel()
  assert.equal(attempts, 1)
  const alertText = () => nodes(picker.view.tree).find((node) => node.props?.role === 'alert')?.kids?.[0]
  assert.equal(alertText(), 'route.saveFailed')
  assert.equal(orch.getSnapshot().value.enabled, true)
  picker.open(); await settleSessionPanel(); await settleSessionPanel(); await settleSessionPanel()
  assert.equal(attempts, 2, 'opening the panel auto-flushes the stale dirty draft')
  assert.equal(orch.getSnapshot().value.enabled, false)
  assert.equal(orch.calls.length, 1)
  assert.equal(alertText(), undefined)
})

test('2B regression: changing to a session-only scope flushes the dirty global draft first and aborts on failure', async (test) => {
  const orch = fakeScope({ initial: { enabled: false } })
  let attempts = 0
  let failFirst = true
  const original = orch.mutate
  orch.mutate = async (ops, expected) => {
    attempts++
    if (failFirst) { failFirst = false; throw new Error('source flush failed') }
    return original(ops, expected)
  }
  const sessionCalls = []
  let state = sessionState('S1', false, [], 4)
  const sessionRemote = {
    async call(method, ...args) {
      sessionCalls.push(plain([method, ...args]))
      if (method === 'get') return state
      assert.equal(method, 'setConfig')
      state = sessionState('S1', true, state.allowedTools, state.revision + 1, true, plain(args[1]))
      return state
    },
  }
  const picker = mountPicker({ scopes: { worker: fakeScope(), orch }, sessionId: 'S1', sessionRemote })
  test.after(picker.view.unmount)
  picker.open(); await settleSessionPanel(); await settleSessionPanel()
  const panel = mountAllowed(orch, {}, picker.view)
  const setConfigs = () => sessionCalls.filter((entry) => entry[0] === 'setConfig')
  const field = () => nodes(picker.view.tree).find((node) => node.props?.field === 'enabled')
  await field().props.onChange(true)
  assert.equal(attempts, 0)
  await changeBox(panel.session(), true)
  await settleSessionPanel(); await settleSessionPanel()
  assert.equal(attempts, 1, 'the source scope is flushed before switching')
  assert.equal(setConfigs().length, 0, 'a failed source flush aborts the session switch')
  assert.equal(panel.session().props.checked, false)
  assert.equal(field().props.checked, true, 'the unsaved draft remains in the old scope')
  const alertText = () => nodes(picker.view.tree).find((node) => node.props?.role === 'alert')?.kids?.[0]
  assert.equal(alertText(), 'source flush failed')
  await changeBox(panel.session(), true)
  await settleSessionPanel(); await settleSessionPanel(); await settleSessionPanel()
  assert.equal(attempts, 2)
  assert.equal(setConfigs().length, 1, 'a successful retry flushes then switches')
  assert.equal(setConfigs()[0][3], 4)
  assert.equal(setConfigs()[0][2].enabled, true)
  assert.equal(panel.session().props.checked, true)
  assert.equal(orch.getSnapshot().value.enabled, true)
})

test('2B regression: an invalid numeric draft shows role=alert and blocks the whole plugin-page save', async (test) => {
  const orch = fakeScope({ initial: { enabled: true, superviseIntervalSeconds: 600 } })
  const page = mountPluginPage({ orch })
  test.after(page.unmount)
  await flushPage()
  const saveButton = () => page.all().find((node) => node.props?.['data-action'] === 'plugin-page-save')
  const save = async () => {
    saveButton().props.onClick()
    await flushPage(); await flushPage(); await flushPage()
  }
  await page.switchFor('enabled').props.onChange(false)
  const interval = mountPickerChild(page.view, (node) => node.type === T.SuperviseIntervalField)
  test.after(interval.unmount)
  const input = () => nodes(interval.tree).find((node) => node.type === 'input')
  input().props.onChange({ target: { value: 'not-a-number' } })
  assert.equal(input().props.value, 'not-a-number')
  assert.equal(nodes(interval.tree).find((node) => node.props?.role === 'alert')?.kids?.[0], 'supervise.invalid')
  assert.equal(saveButton().props.disabled, false)
  await save()
  assert.equal(orch.calls.length, 0, 'invalid numeric input blocks the entire batch')
  assert.ok(page.all().some((node) => node.props?.role === 'alert' && node.kids?.includes('draft.invalid')))
  assert.equal(input().props.value, 'not-a-number', 'the draft text is still there after the blocked save')
  input().props.onChange({ target: { value: '900' } })
  assert.equal(nodes(interval.tree).some((node) => node.props?.role === 'alert'), false)
  await save()
  assert.equal(orch.calls.length, 1)
  assert.deepEqual(plain(orch.calls[0].ops), [
    { op: 'set', path: ['enabled'], value: false },
    { op: 'set', path: ['superviseIntervalSeconds'], value: 900 },
  ])
  assert.equal(orch.calls[0].expected, 1)
  assert.equal(orch.getSnapshot().value.superviseIntervalSeconds, 900)
  assert.equal(saveButton().props.disabled, true)
})

test('2B regression: an external snapshot updates a clean draft and conflicts with a dirty one', async (test) => {
  const orch = fakeScope({ initial: { enabled: true, worktreeIsolationEnabled: false } })
  const page = mountPluginPage({ orch })
  test.after(page.unmount)
  await flushPage()
  assert.equal(page.switchFor('enabled').props.checked, true)
  orch.externalSet({ enabled: false, deleteWorktreeAfterMerge: true })
  await flushPage()
  assert.equal(page.switchFor('enabled').props.checked, false, 'a clean draft adopts the external snapshot')
  assert.equal(page.switchFor('deleteWorktreeAfterMerge').props.checked, true)
  assert.equal(orch.calls.length, 0)
  await page.switchFor('enabled').props.onChange(true)
  assert.equal(page.switchFor('enabled').props.checked, true)
  orch.externalSet({ worktreeIsolationEnabled: true })
  await flushPage()
  assert.equal(page.switchFor('enabled').props.checked, true, 'a dirty draft is kept')
  assert.equal(page.switchFor('worktreeIsolationEnabled').props.checked, false, 'an unrelated external field is not merged into the dirty draft')
  assert.ok(page.all().some((node) => node.props?.role === 'alert' && node.kids?.includes('draft.conflict')))
  page.all().find((node) => node.props?.['data-action'] === 'plugin-page-save').props.onClick()
  await flushPage(); await flushPage(); await flushPage()
  assert.equal(orch.calls.length, 0, 'a conflicted draft never writes against the stale base revision')
  assert.equal(page.switchFor('enabled').props.checked, true)
})

test('2B regression: DetailModeToggle changes immediately without touching or flushing a dirty draft', async (test) => {
  const stored = new Map()
  const saved = clientRuntime.localStorage
  clientRuntime.localStorage = {
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => { stored.set(key, String(value)) },
    removeItem: (key) => { stored.delete(key) },
  }
  T.resetDetailModeForTest()
  test.after(() => {
    if (saved === undefined) delete clientRuntime.localStorage
    else clientRuntime.localStorage = saved
    T.resetDetailModeForTest()
  })
  const orch = fakeScope({ initial: { enabled: true } })
  const page = mountPluginPage({ orch })
  test.after(page.unmount)
  await flushPage()
  await page.switchFor('enabled').props.onChange(false)
  const toggle = mountPickerChild(page.view, (node) => node.type === T.DetailModeToggle)
  test.after(toggle.unmount)
  const root = () => nodes(toggle.tree).find((node) => node.props?.['data-detail-mode'] !== undefined)
  const options = () => nodes(toggle.tree).filter((node) => node.props?.role === 'radio')
  assert.equal(root().props['data-detail-mode'], 'minimal')
  options().find((node) => node.props['data-detail-mode-option'] === 'expanded').props.onClick()
  assert.equal(root().props['data-detail-mode'], 'expanded')
  assert.equal(stored.get(T.DETAIL_MODE_STORAGE_KEY), 'expanded')
  assert.equal(orch.calls.length, 0, 'the local display preference never saves config')
  assert.equal(page.switchFor('enabled').props.checked, false, 'the dirty draft survives the toggle')
  assert.equal(page.all().find((node) => node.props?.['data-action'] === 'plugin-page-save').props.disabled, false)
})

test('2B regression: a partial plugin-page save adopts the saved snapshot so retry only writes the remaining scopes', async (test) => {
  const groups = [{ id: 'provider', name: 'Provider', models: [{ id: 'rpc', name: 'rpc' }, { id: 'next', name: 'Next' }] }]
  const worker = fakeScope({ initial: { workerReasoningEffort: 'low' } })
  const official = fakeScope({ initial: { defaultModel: { provider: 'provider', model: 'rpc' } } })
  const orch = fakeScope({ initial: { enabled: true } })
  let officialAttempts = 0
  const originalOfficialMutate = official.mutate
  official.mutate = async (ops, expected) => {
    officialAttempts += 1
    if (officialAttempts === 1) throw new Error('official unavailable')
    return originalOfficialMutate(ops, expected)
  }
  const page = mountPluginPage({ worker, official, orch, loadCatalog: async () => ({ ok: true, value: { groups } }) })
  test.after(page.unmount)
  await flushPage(); await flushPage()
  const saveButton = () => page.all().find((node) => node.props?.['data-action'] === 'plugin-page-save')
  const save = async () => {
    saveButton().props.onClick()
    await flushPage(); await flushPage(); await flushPage(); await flushPage(); await flushPage()
  }
  await page.switchFor('enabled').props.onChange(false)
  await page.row().props.onChange({ provider: 'provider', model: 'next', effort: 'high' })
  assert.equal(orch.calls.length, 0)
  assert.equal(official.calls.length, 0)
  assert.equal(worker.calls.length, 0)

  await save()
  assert.equal(orch.calls.length, 1)
  assert.deepEqual(plain(orch.calls[0].ops), [{ op: 'set', path: ['enabled'], value: false }])
  assert.equal(orch.calls[0].expected, 1)
  assert.equal(officialAttempts, 1)
  assert.equal(official.calls.length, 0)
  assert.equal(worker.calls.length, 0)
  assert.ok(page.all().some((node) => node.props?.role === 'alert' && node.kids?.includes('draft.partialSave')))
  assert.equal(saveButton().props.disabled, false, 'the unsaved remainder stays retryable')
  assert.equal(orch.getSnapshot().revision, 2)

  await save()
  assert.equal(orch.calls.length, 1, 'retry never repeats the already-persisted plugin mutation')
  assert.equal(officialAttempts, 2)
  assert.equal(official.calls.length, 1)
  assert.deepEqual(plain(official.calls[0]), {
    ops: [{ op: 'set', path: ['defaultModel'], value: { provider: 'provider', model: 'next' } }], expected: 1,
  })
  assert.equal(worker.calls.length, 1)
  assert.deepEqual(plain(worker.calls[0]), {
    ops: [{ op: 'set', path: ['workerReasoningEffort'], value: 'high' }], expected: 1,
  })
  assert.deepEqual(plain(official.getSnapshot().value.defaultModel), { provider: 'provider', model: 'next' })
  assert.equal(worker.getSnapshot().value.workerReasoningEffort, 'high')
  assert.equal(page.all().some((node) => node.props?.role === 'alert'), false)
  assert.equal(saveButton().props.disabled, true)
})

test('2B regression: a partial save that advanced official state retries only the failed worker effort', async (test) => {
  const groups = [{ id: 'provider', name: 'Provider', models: [{ id: 'rpc', name: 'rpc' }, { id: 'next', name: 'Next' }] }]
  const worker = fakeScope({ initial: { workerReasoningEffort: 'low' } })
  const official = fakeScope({ initial: { defaultModel: { provider: 'provider', model: 'rpc' } } })
  const orch = fakeScope({ initial: { enabled: true } })
  let workerAttempts = 0
  const originalWorkerMutate = worker.mutate
  worker.mutate = async (ops, expected) => {
    workerAttempts += 1
    if (workerAttempts === 1) throw new Error('worker unavailable')
    return originalWorkerMutate(ops, expected)
  }
  const page = mountPluginPage({ worker, official, orch, loadCatalog: async () => ({ ok: true, value: { groups } }) })
  test.after(page.unmount)
  await flushPage(); await flushPage()
  const saveButton = () => page.all().find((node) => node.props?.['data-action'] === 'plugin-page-save')
  const save = async () => {
    saveButton().props.onClick()
    await flushPage(); await flushPage(); await flushPage(); await flushPage(); await flushPage()
  }
  await page.switchFor('enabled').props.onChange(false)
  await page.row().props.onChange({ provider: 'provider', model: 'next', effort: 'high' })

  await save()
  assert.equal(orch.calls.length, 1)
  assert.equal(official.calls.length, 1)
  assert.equal(official.calls[0].expected, 1)
  assert.equal(official.getSnapshot().revision, 2)
  assert.equal(workerAttempts, 1)
  assert.equal(worker.calls.length, 0)
  assert.equal(worker.getSnapshot().revision, 1)
  assert.ok(page.all().some((node) => node.props?.role === 'alert' && node.kids?.includes('draft.partialSave')))
  assert.equal(saveButton().props.disabled, false, 'the unsaved effort remains retryable')

  await save()
  assert.equal(orch.calls.length, 1, 'retry never repeats the already-persisted plugin mutation')
  assert.equal(official.calls.length, 1, 'retry never repeats the already-persisted official mutation')
  assert.equal(workerAttempts, 2)
  assert.equal(worker.calls.length, 1)
  assert.deepEqual(plain(worker.calls[0]), {
    ops: [{ op: 'set', path: ['workerReasoningEffort'], value: 'high' }], expected: 1,
  })
  assert.equal(worker.getSnapshot().value.workerReasoningEffort, 'high')
  assert.equal(page.all().some((node) => node.props?.role === 'alert'), false)
  assert.equal(saveButton().props.disabled, true)
})

test('2B regression: unmounting an open session-mode RoutePicker flushes its session draft', async () => {
  let state = sessionState('S1', true, ['delegate'], 4)
  const calls = []
  const sessionRemote = {
    async call(method, ...args) {
      calls.push(plain([method, ...args]))
      if (method === 'get') return state
      assert.equal(method, 'setConfig')
      const [, config, revision] = args
      assert.equal(revision, state.revision)
      state = sessionState('S1', true, state.allowedTools, state.revision + 1, true, plain(config))
      return state
    },
  }
  const picker = mountPicker({
    scopes: { worker: fakeScope(), orch: fakeScope(), official: fakeScope() },
    sessionId: 'S1', sessionRemote,
  })
  picker.open(); await settleSessionPanel(); await settleSessionPanel()
  const writes = () => calls.filter((entry) => entry[0] === 'setConfig')
  await nodes(picker.view.tree).find((node) => node.props?.field === 'enabled').props.onChange(false)
  assert.equal(writes().length, 0)
  picker.view.unmount()
  await settleSessionPanel(); await settleSessionPanel(); await settleSessionPanel()
  assert.equal(writes().length, 1, 'the unmount effect sees the current session-scope flushDraft')
  assert.deepEqual(plain(writes()[0][2]), { enabled: false })
  assert.equal(writes()[0][3], 4)
  assert.equal(state.revision, 5)
})

test('2B regression: mainAgentCollaborationEnabled decides the allowedTools op and null-reset verification in one batch', () => {
  const collaborative = [...T.allowedSetOf({ mainAgentCollaborationEnabled: true }, [])]
  const ops = plain(T.globalDraftOps(
    { mainAgentCollaborationEnabled: false },
    { mainAgentCollaborationEnabled: true, allowedTools: collaborative },
    {},
    [],
  ))
  assert.deepEqual(ops, [
    { op: 'set', path: ['mainAgentCollaborationEnabled'], value: true },
    { op: 'unset', path: ['allowedTools'] },
  ])
  const snapshot = T.createGlobalSnapshot({ mainAgentCollaborationEnabled: false }, {}, [])
  const pluginValue = { mainAgentCollaborationEnabled: true }
  const expectedAfter = [...T.allowedSetOf({ ...pluginValue, allowedTools: null }, [])].sort()
  assert.notDeepEqual([...snapshot.allowedTools].sort(), expectedAfter, 'the old baseline is not the collaboration default')
  assert.equal(T.globalDraftPatchPersisted(
    pluginValue, {}, [], undefined, snapshot,
    { mainAgentCollaborationEnabled: true, allowedTools: null },
  ), true)
})

test('2B regression: Escape in plugin-page numeric fields clears their shared draft state', async (test) => {
  const orch = fakeScope({ initial: { enabled: true, superviseIntervalSeconds: 600, superviseMaxNoticesPerChild: 7 } })
  const page = mountPluginPage({ orch })
  test.after(page.unmount)
  await flushPage()
  const saveButton = () => page.all().find((node) => node.props?.['data-action'] === 'plugin-page-save')
  assert.equal(saveButton().props.disabled, true)

  const interval = mountPickerChild(page.view, (node) => node.type === T.SuperviseIntervalField)
  test.after(interval.unmount)
  const intervalInput = () => nodes(interval.tree).find((node) => node.type === 'input')
  intervalInput().props.onChange({ target: { value: '900' } })
  assert.equal(intervalInput().props.value, '900')
  assert.equal(saveButton().props.disabled, false)
  intervalInput().props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.equal(intervalInput().props.value, '600')
  assert.equal(saveButton().props.disabled, true, 'Escape clears the staged interval through draft.resetField')

  const count = mountPickerChild(page.view, (node) => node.type === T.SuperviseCountField)
  test.after(count.unmount)
  const countInput = () => nodes(count.tree).find((node) => node.type === 'input')
  countInput().props.onChange({ target: { value: '9' } })
  assert.equal(countInput().props.value, '9')
  assert.equal(saveButton().props.disabled, false)
  countInput().props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.equal(countInput().props.value, '7')
  assert.equal(saveButton().props.disabled, true, 'Escape clears the staged count through draft.resetField')
  assert.equal(orch.calls.length, 0)
})

test('2B regression: enabling session-only mode then turning off dispatch flushes via outside pointerdown and Escape', async (test) => {
  const orch = fakeScope({ initial: { enabled: true } })
  let state = sessionState('S1', false, [], 4)
  const calls = []
  const sessionRemote = {
    async call(method, ...args) {
      calls.push(plain([method, ...args]))
      if (method === 'get') return state
      assert.equal(method, 'setConfig')
      const [, config, revision] = args
      assert.equal(revision, state.revision)
      state = sessionState('S1', true, state.allowedTools, state.revision + 1, true, { ...(state.config ?? {}), ...plain(config) })
      return state
    },
  }
  const picker = mountPicker({ scopes: { worker: fakeScope(), orch, official: fakeScope() }, sessionId: 'S1', sessionRemote })
  test.after(picker.view.unmount)
  picker.open(); await settleSessionPanel(); await settleSessionPanel()
  const allowed = mountAllowed(orch, {}, picker.view)
  test.after(() => allowed.view.unmount())
  const setConfigs = () => calls.filter((entry) => entry[0] === 'setConfig')
  const field = () => nodes(picker.view.tree).find((node) => node.props?.field === 'enabled')
  await changeBox(allowed.session(), true)
  await settleSessionPanel(); await settleSessionPanel()
  assert.equal(setConfigs().length, 1)
  assert.equal(state.config.enabled, true)
  await field().props.onChange(false)
  assert.equal(setConfigs().length, 1, 'staging stays buffered until the panel closes')
  for (const entry of [...fakeDocument.listeners]) {
    if (entry.type === 'pointerdown') entry.fn({ target: {} })
  }
  await settleSessionPanel(); await settleSessionPanel(); await settleSessionPanel()
  assert.equal(setConfigs().length, 2, 'outside pointerdown flushes the active session draft')
  assert.deepEqual(plain(setConfigs()[1][2]), { enabled: false })
  assert.equal(setConfigs()[1][3], 5)
  assert.equal(state.config.enabled, false)

  picker.open(); await settleSessionPanel(); await settleSessionPanel()
  await field().props.onChange(true)
  for (const entry of [...fakeDocument.listeners]) {
    if (entry.type === 'keydown') entry.fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  }
  await settleSessionPanel(); await settleSessionPanel(); await settleSessionPanel()
  assert.equal(setConfigs().length, 3, 'Escape flushes the active session draft')
  assert.deepEqual(plain(setConfigs()[2][2]), { enabled: true })
  assert.equal(setConfigs()[2][3], 6)
})

test('2B regression: clearing session-only mode then editing shared dispatch flushes via outside pointerdown', async (test) => {
  const orch = fakeScope({ initial: { enabled: true } })
  let state = sessionState('S1', true, [], 4, true, { enabled: true })
  const sessionRemote = {
    async call(method) {
      if (method === 'get') return state
      if (method === 'clear') {
        state = sessionState('S1', false, [], state.revision + 1, true, null)
        return state
      }
      throw new Error('unexpected session write: ' + method)
    },
  }
  const picker = mountPicker({ scopes: { worker: fakeScope(), orch, official: fakeScope() }, sessionId: 'S1', sessionRemote })
  test.after(picker.view.unmount)
  picker.open(); await settleSessionPanel(); await settleSessionPanel()
  const allowed = mountAllowed(orch, {}, picker.view)
  test.after(() => allowed.view.unmount())
  await changeBox(allowed.session(), false)
  await settleSessionPanel()
  const confirm = nodes(picker.view.tree).find((node) => node.type === T.SessionClearConfirmDialog)
  assert.ok(confirm, 'disabling session-only mode opens the clear confirmation dialog')
  await confirm.props.onConfirm()
  await settleSessionPanel(); await settleSessionPanel()
  const field = () => nodes(picker.view.tree).find((node) => node.props?.field === 'enabled')
  await field().props.onChange(false)
  assert.equal(orch.getSnapshot().value.enabled, true, 'shared edit stays staged until close')
  for (const entry of [...fakeDocument.listeners]) {
    if (entry.type === 'pointerdown') entry.fn({ target: {} })
  }
  await settleSessionPanel(); await settleSessionPanel(); await settleSessionPanel()
  assert.equal(orch.getSnapshot().value.enabled, false, 'outside pointerdown flushes shared draft after clearing session scope')
})

test('2B regression: a failed session draft auto-flushes on next open without racing session get', async (test) => {
  let state = sessionState('S1', true, ['delegate'], 4, true, { enabled: true })
  let setAttempts = 0
  let failFirst = true
  const sessionRemote = {
    async call(method, ...args) {
      if (method === 'get') return state
      assert.equal(method, 'setConfig')
      setAttempts++
      if (failFirst) { failFirst = false; throw new Error('transient session failure') }
      const [, config, revision] = args
      assert.equal(revision, state.revision)
      state = sessionState('S1', true, state.allowedTools, state.revision + 1, true, { ...(state.config ?? {}), ...plain(config) })
      return state
    },
  }
  const picker = mountPicker({ scopes: { worker: fakeScope(), orch: fakeScope(), official: fakeScope() }, sessionId: 'S1', sessionRemote })
  test.after(picker.view.unmount)
  picker.open(); await settleSessionPanel(); await settleSessionPanel()
  const field = () => nodes(picker.view.tree).find((node) => node.props?.field === 'enabled')
  await field().props.onChange(false)
  picker.open(); await settleSessionPanel(); await settleSessionPanel(); await settleSessionPanel()
  assert.equal(setAttempts, 1)
  assert.equal(state.config.enabled, true)
  const alertText = () => nodes(picker.view.tree).find((node) => node.props?.role === 'alert')?.kids?.[0]
  assert.equal(alertText(), 'transient session failure')
  picker.open(); await settleSessionPanel(); await settleSessionPanel(); await settleSessionPanel()
  assert.equal(setAttempts, 2, 'reopening flushes the failed session draft before session get sets loading')
  assert.equal(state.config.enabled, false)
  assert.equal(state.revision, 5)
  assert.equal(alertText(), undefined)
})

test('immediateConfigApply is a strict boolean, hydrates legacy 21-field snapshots as false, and explains KV cache tradeoffs in the More dialog', async (test) => {
  const descriptors = T.createSessionToolsDescriptors()
  const patchParse = descriptors.find(({ method }) => method === 'setConfig').parameters[1].codec.create().parse
  const serverPatchParse = createSessionToolsDescriptors().find(({ method }) => method === 'setConfig').parameters[1].codec.create().parse
  for (const value of [true, false]) {
    assert.deepEqual(plain(patchParse(fromWire({ immediateConfigApply: value }))), { immediateConfigApply: value })
    assert.deepEqual(serverPatchParse({ immediateConfigApply: value }), { immediateConfigApply: value })
    assert.equal(T.createGlobalSnapshot({ immediateConfigApply: value }).immediateConfigApply, value)
  }
  for (const invalid of [null, 0, 'true', [], {}]) {
    assert.throws(() => patchParse(fromWire({ immediateConfigApply: invalid })), { name: 'TypeError' })
    assert.throws(() => serverPatchParse({ immediateConfigApply: invalid }), TypeError)
    assert.equal(T.createGlobalSnapshot({ immediateConfigApply: invalid }).immediateConfigApply, false)
  }
  for (const method of ['get', 'set', 'setConfig', 'clear']) {
    const clientResult = descriptors.find((d) => d.method === method).result.create().parse
    const serverResult = createSessionToolsDescriptors().find((d) => d.method === method).result.create().parse
    const legacy = sessionState('S1', true, [], 2)
    delete legacy.config.immediateConfigApply
    assert.equal(plain(clientResult(fromWire(legacy))).config.immediateConfigApply, false, method)
    assert.equal(serverResult(legacy).config.immediateConfigApply, false, method)
  }

  const scope = fakeScope()
  const field = mountMoreSetting(scope, 'immediateConfigApply')
  test.after(field.view.unmount)
  const toggle = () => field.toggle()
  assert.equal(toggle().props.field, 'immediateConfigApply')
  assert.equal(toggle().props.label, 'immediateConfigApply.label')
  assert.equal(toggle().props.hint, 'immediateConfigApply.hint')
  assert.equal(toggle().props.checked, false)
  assert.equal(toggle().props.badge, null, 'default Mode C shows no warning badge')
  assert.match(T.zh['immediateConfigApply.hint'], /系统提示词.*工具定义.*本轮结束.*缓存命中率.*KV 缓存命中率会立刻大幅下降/)
  assert.match(T.en['immediateConfigApply.hint'], /system prompt.*tool definitions.*turn ends.*cache hits.*KV cache hit rate drops sharply/i)
  assert.doesNotMatch(T.zh['immediateConfigApply.hint'] + T.zh['route.enableNote'], /[；;]/)
  assert.doesNotMatch(T.en['immediateConfigApply.hint'] + T.en['route.enableNote'], /[;；]/)
  assert.match(T.zh['route.enableNote'], /本轮结束.*运行中立即应用配置/)
  assert.match(T.en['route.enableNote'], /turn ends.*Apply changes mid-turn/)
  await toggle().props.onChange(true)
  assert.equal(toggle().props.checked, true)
  assert.equal(toggle().props.badge, 'immediateConfigApply.badge', 'Mode A displays KV cache drop warning badge')
  await field.flush()
  assert.deepEqual(plain(scope.calls[0]), { ops: [{ op: 'set', path: ['immediateConfigApply'], value: true }], expected: 1 })
  await toggle().props.onChange(false)
  assert.equal(toggle().props.badge, null)
  await field.flush()
  assert.deepEqual(plain(scope.calls[1]), { ops: [{ op: 'set', path: ['immediateConfigApply'], value: false }], expected: 2 })
})
