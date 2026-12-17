import assert from 'node:assert/strict'
import test from 'node:test'
import { createCatalogPublisher, SURFACE } from '../lib/catalog.js'

const context = name => ({ fiber: { entry: { options: { name, config: { token: 'private' } } } } })

// Cordis supplies the calling context via its traceable service proxy. The
// registration stores the definition itself without copying caller metadata.
function proxy(service, caller) {
  return new Proxy(service, {
    get(target, key, receiver) {
      if (key === Symbol.for('cordis.original')) return target
      if (key === Symbol.for('cordis.caller')) return caller
      return Reflect.get(target, key, receiver)
    },
  })
}

function providersOf(publisher) {
  return Object.fromEntries(publisher.snapshot().origins.map(({ name, provider }) => [name, provider]))
}

function host() {
  const global = new Map([['unknown', { name: 'unknown' }]])
  const layers = new Map()
  const visible = scope => new Map([...global, ...layers.get(scope) ?? []])
  const service = {
    ctx: context('@deepseek-ai/dsh-tools'),
    register(tool, scope) {
      const layer = layers.get(scope) ?? global
      if (layer.has(tool.name)) throw new Error('duplicate')
      layer.set(tool.name, tool)
      return () => layer.delete(tool.name)
    },
    getAll: () => [{ name: 'run_code' }],
    registrations: { getAll: scope => [...visible(scope).values()] },
    names: () => ({ known: new Set(['hidden']) }),
  }
  const events = []
  const ctx = {
    tools: proxy(service, context('orchestrator')),
    agents: { list: () => [...layers.keys()] },
    emit: (...args) => events.push(args),
  }
  const original = service.register
  // No config object, no volatile references: the publisher only tracks native registrations.
  const publisher = createCatalogPublisher({ ctx })
  return { ctx, service, original, global, layers, events, publisher }
}

test('registration identity survives PTC roots and unload', () => {
  const { service, original, layers, events, publisher } = host()
  const root = { id: 'root' }
  layers.set(root, new Map())
  const child = { id: 'child', options: { subagentDepth: 1 } }
  layers.set(child, new Map())
  const plugin = proxy(service, context('@third-party/field-notes'))
  const tool = Object.freeze({ name: 'lookup', arguments: { secret: 'private' } })
  const unload = plugin.register(tool)
  plugin.register({ name: 'child_only' }, child)
  plugin.register({ name: 'local' }, root)
  assert.throws(() => proxy(service, context('other')).register(tool), /duplicate/)
  assert.deepEqual(publisher.publish(), { changed: true, names: ['hidden', 'local', 'lookup', 'unknown'] })
  const names = ['hidden', 'local', 'lookup', 'unknown']
  assert.deepEqual(publisher.snapshot(), {
    catalog: names,
    origins: [
      { name: 'local', provider: 'field-notes' }, { name: 'lookup', provider: 'field-notes' },
    ],
    revision: 1,
  })
  assert.deepEqual(publisher.published(), names)
  assert.deepEqual(events, [['settings/document-updated', 'orchestrator', 1]])
  unload()
  const remove = proxy(service, context('@example/replacement')).register({ name: 'lookup' })
  assert.deepEqual(publisher.publish(), { changed: true, names })
  assert.deepEqual(publisher.snapshot(), {
    catalog: names,
    origins: [
      { name: 'local', provider: 'field-notes' }, { name: 'lookup', provider: 'replacement' },
    ],
    revision: 2,
  })
  assert.deepEqual(events.at(-1), ['settings/document-updated', 'orchestrator', 2])
  // An origins-only change was published; an unchanged re-read is silent.
  assert.deepEqual(publisher.publish(), { changed: false, names })
  assert.equal(publisher.snapshot().revision, 2)
  assert.equal(events.length, 2)
  remove()
  assert.deepEqual(publisher.publish(), { changed: true, names: ['hidden', 'local', 'unknown'] })
  assert.deepEqual(publisher.snapshot().origins, [{ name: 'local', provider: 'field-notes' }])
  assert.equal(publisher.snapshot().revision, 3)
  assert.deepEqual(events.at(-1), ['settings/document-updated', 'orchestrator', 3])
  publisher.dispose()
  assert.equal(service.register, original)
})

test('unfiltered definitions, conflicting owners, private paths and missing metadata', () => {
  const { service, layers, publisher, global } = host()
  service[SURFACE] = { unfiltered: service.registrations.getAll }
  service.registrations.getAll = () => []
  const root = { id: 'root' }
  layers.set(root, new Map())
  proxy(service, context('first')).register({ name: 'same' })
  proxy(service, context('second')).register({ name: 'same' }, root)
  for (const [i, name] of ['D:\\private\\plugin', '../private', 'https://host/?token=private', 'a --key'].entries()) {
    proxy(service, context(name)).register({ name: `unknown_${i}` })
  }
  global.set('mcp__demo__ping', { name: 'mcp__demo__ping' })
  global.set('broken', { name: 'broken', get ctx() { throw new Error('private') } })
  proxy(service, context('@deepseek-ai/dsh-mcp-client')).register({ name: 'mcp__demo__other' })
  assert.deepEqual(publisher.publish().changed, true)
  const snapshot = publisher.snapshot()
  assert.equal(snapshot.catalog.length, 10)
  assert.deepEqual(snapshot.catalog, [
    'broken', 'hidden', 'mcp__demo__other', 'mcp__demo__ping', 'same',
    'unknown', 'unknown_0', 'unknown_1', 'unknown_2', 'unknown_3',
  ])
  assert.deepEqual(snapshot.origins, [
    { name: 'mcp__demo__other', provider: 'dsh-mcp-client' }, { name: 'mcp__demo__ping', provider: 'MCP:demo' },
  ])
  assert.equal(snapshot.revision, 1)
  publisher.dispose()
})

test('neither the service context nor the last registrant owns an ambiguous definition', () => {
  const { service, layers, publisher } = host()
  const root = { id: 'root' }
  layers.set(root, new Map())
  service.register({ name: 'direct' })
  const shared = { name: 'shared' }
  proxy(service, context('first')).register(shared)
  proxy(service, context('second')).register(shared, root)
  assert.equal(publisher.publish().changed, true)
  assert.deepEqual(publisher.snapshot().origins, [])
  assert.ok(publisher.snapshot().catalog.includes('shared'))
  publisher.dispose()
})

test('early registrations, origin chains and service ownership survive publisher reload', () => {
  const { ctx, service, publisher, global } = host()
  const tool = { name: 'custom' }
  proxy(service, context('@third/late')).register(tool)
  publisher.dispose()
  for (const name of ['send_message', 'todo_write', 'compress', 'decompress', 'acp_status', 'acp_cache',
    'search_context', 'pwsh', 'mcp__server-1__ping', 'mcp__bad/secret__ping', 'team_task_fake']) {
    service.register({ name })
  }
  global.set('read', { name: 'read', origin: { ctx: context('third-party') } })
  global.set('edit', { name: 'edit', origin: tool })
  const cycle = { name: 'write' }
  cycle.origin = cycle
  global.set('write', cycle)
  const fibers = [{ state: 2, ...context('dsh-tool-pwsh-persistent').fiber }]
  ctx.registry = { values: () => [{ fibers }] }
  const reload = createCatalogPublisher({ ctx })
  assert.equal(reload.publish().changed, true)
  assert.deepEqual(providersOf(reload), {
    custom: 'late', edit: 'late', read: 'third-party', send_message: 'dsh-tool-subagent-control',
    todo_write: 'dsh-tool-todo', pwsh: 'dsh-tool-pwsh-persistent',
    'mcp__server-1__ping': 'MCP:server-1', compress: 'billion-context', decompress: 'billion-context',
    acp_status: 'billion-context', acp_cache: 'billion-context', search_context: 'billion-context',
  })
  const before = reload.snapshot()
  const namesBefore = [...before.catalog]
  // With both pwsh providers loaded the fallback is ambiguous, so its origin disappears.
  fibers.push({ state: 2, ...context('dsh-tool-pwsh').fiber })
  assert.deepEqual(reload.publish(), { changed: true, names: namesBefore })
  assert.equal(providersOf(reload).pwsh, undefined)
  assert.equal(providersOf(reload).custom, 'late')
  assert.equal(reload.snapshot().revision, before.revision + 1)
  reload.dispose()
})

test('preloaded third-party tools and hidden web names use exact registration contracts', () => {
  const { ctx, service, publisher, layers } = host()
  publisher.dispose()
  for (const name of ['unlag_refresh', 'video_search', 'weather', 'weather_extra', 'web_fetch']) {
    service.register({ name })
  }
  service.names = () => ({ known: new Set(['web_search', 'cache_search', 'unknown_hidden']) })
  const current = createCatalogPublisher({ ctx })
  assert.equal(current.publish().changed, true)
  assert.deepEqual(providersOf(current), {
    unlag_refresh: 'dsh-unlag', video_search: 'dsh-free-search', weather: 'dsh-free-search',
    cache_search: 'dsh-free-search', web_fetch: 'dsh-tool-web', web_search: 'dsh-tool-web',
  })
  for (const name of ['cache_search', 'unlag_refresh', 'unknown_hidden', 'video_search', 'weather', 'web_fetch']) {
    assert.ok(current.snapshot().catalog.includes(name), name + ' is present in the snapshot')
  }
  const remove = proxy(service, context('@example/actual')).register({ name: 'web_search' })
  assert.equal(current.publish().changed, true)
  assert.equal(providersOf(current).web_search, 'actual')
  const root = { id: 'root' }
  layers.set(root, new Map())
  proxy(service, context('other')).register({ name: 'web_search' }, root)
  assert.equal(current.publish().changed, true)
  assert.equal(providersOf(current).web_search, undefined)
  remove()
  assert.equal(current.publish().changed, true)
  assert.equal(providersOf(current).web_search, 'other')
  assert.equal(current.snapshot().revision, 4)
  current.dispose()
})

// Official tool packages in DSH 0.3.0: exact registered names to package mapping.
const OFFICIAL_TOOL_PACKAGES = {
  'dsh-tool-cordis': ['cordis_inspect'],
  'dsh-tool-document': ['document_render', 'document_convert', 'document_recalculate'],
  'dsh-tool-session-query': ['session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read'],
  'dsh-tool-session-control': ['session_send_message'],
  'dsh-tool-schedule': ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'],
  'dsh-tool-goal': ['get_goal', 'create_goal', 'update_goal'],
  'dsh-tool-ralph': ['ralph'],
  'dsh-tool-exec-host': ['list_host', 'change_host'],
  'dsh-tool-workflow': ['workflow'],
}

test('preloaded official DSH 0.3.0 tool packages backfill all 9 packages and 21 names into the snapshot', () => {
  const { ctx, service, publisher, events } = host()
  publisher.dispose()
  const expected = {}
  const names = []
  for (const [provider, provided] of Object.entries(OFFICIAL_TOOL_PACKAGES)) {
    for (const name of provided) {
      service.register({ name })
      expected[name] = provider
      names.push(name)
    }
  }
  assert.equal(Object.keys(OFFICIAL_TOOL_PACKAGES).length, 9)
  assert.equal(names.length, 21)
  const current = createCatalogPublisher({ ctx })
  assert.deepEqual(current.publish(), { changed: true, names: current.snapshot().catalog })
  const snapshot = current.snapshot()
  assert.equal(snapshot.catalog.length, 23, '21 official names plus the preloaded hidden and unknown markers')
  assert.deepEqual(snapshot.catalog, [...names, 'hidden', 'unknown'].sort())
  const providers = providersOf(current)
  assert.equal(Object.keys(providers).length, 21)
  assert.deepEqual(providers, expected)
  assert.equal(snapshot.revision, 1)
  assert.deepEqual(events, [['settings/document-updated', 'orchestrator', 1]])
  assert.deepEqual(current.publish(), { changed: false, names: snapshot.catalog })
  assert.equal(current.snapshot().revision, 1)
  assert.equal(events.length, 1)
  current.dispose()
})

test('the catalog publisher never falls back to the removed 0.2.2 view', () => {
  let viewCalls = 0
  const legacy = {
    ctx: context('orchestrator'),
    view: () => {
      viewCalls += 1
      return { knownNames: new Set(['legacy_hidden']), visible: new Map([['legacy_tool', { name: 'legacy_tool' }]]) }
    },
    getAll: () => [],
    names: () => ({ known: new Set() }),
  }
  const events = []
  const ctx = { tools: legacy, agents: { list: () => [] }, emit: (...args) => events.push(args) }
  const publisher = createCatalogPublisher({ ctx })
  assert.deepEqual(publisher.publish(), { changed: false, names: [] })
  assert.equal(viewCalls, 0)
  assert.deepEqual(publisher.snapshot(), { catalog: [], origins: [], revision: 0 })
  assert.deepEqual(events, [])
  publisher.dispose()
})
