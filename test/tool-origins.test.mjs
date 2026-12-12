import assert from 'node:assert/strict'
import test from 'node:test'
import { createCatalogPublisher, SURFACE } from '../lib/catalog.js'

const write = Symbol.for('cosmokit.volatile.write')
const context = name => ({ fiber: { entry: { options: { name, config: { token: 'private' } } } } })

function ref() {
  let value = []
  return { get: () => value, [write]: next => { value = next } }
}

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

function host(legacy = false) {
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
  if (legacy) service.view = scope => ({ knownNames: ['hidden'], visible: visible(scope) })
  const events = []
  const ctx = {
    tools: proxy(service, context('orchestrator')),
    agents: { list: () => [...layers.keys()] },
    emit: (...args) => events.push(args),
  }
  const config = { toolCatalog: ref(), toolOrigins: ref() }
  const original = service.register
  const publisher = createCatalogPublisher({ ctx, config })
  return { ctx, service, original, global, layers, config, events, publisher }
}

for (const legacy of [false, true]) {
  test(`registration identity survives ${legacy ? 'legacy views' : 'PTC roots'} and unload`, () => {
    const { service, original, layers, config, events, publisher } = host(legacy)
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
    publisher.publish()
    assert.deepEqual(config.toolCatalog.get(), ['hidden', 'local', 'lookup', 'unknown'])
    assert.deepEqual(config.toolOrigins.get(), [
      { name: 'local', provider: 'field-notes' }, { name: 'lookup', provider: 'field-notes' },
    ])
    const names = config.toolCatalog.get()
    unload()
    const remove = proxy(service, context('@example/replacement')).register({ name: 'lookup' })
    assert.equal(publisher.publish().changed, true)
    assert.equal(config.toolCatalog.get(), names)
    assert.equal(config.toolOrigins.get()[1].provider, 'replacement')
    publisher.publish()
    assert.equal(events.length, 2)
    config.toolOrigins[write]([])
    assert.equal(publisher.publish().changed, false)
    assert.equal(config.toolOrigins.get().length, 2)
    assert.equal(events.length, 3)
    remove()
    publisher.publish()
    assert.deepEqual(config.toolOrigins.get(), [{ name: 'local', provider: 'field-notes' }])
    publisher.dispose()
    assert.equal(service.register, original)
  })
}

test('unfiltered definitions, conflicting owners, private paths and missing metadata', () => {
  const { service, layers, config, publisher, global } = host()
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
  publisher.publish()
  assert.equal(config.toolCatalog.get().length, 10)
  assert.deepEqual(config.toolOrigins.get(), [
    { name: 'mcp__demo__other', provider: 'dsh-mcp-client' }, { name: 'mcp__demo__ping', provider: 'MCP:demo' },
  ])
  publisher.dispose()
})

test('neither the service context nor the last registrant owns an ambiguous definition', () => {
  const { service, layers, config, publisher } = host()
  const root = { id: 'root' }
  layers.set(root, new Map())
  service.register({ name: 'direct' })
  const shared = { name: 'shared' }
  proxy(service, context('first')).register(shared)
  proxy(service, context('second')).register(shared, root)
  publisher.publish()
  assert.deepEqual(config.toolOrigins.get(), [])
  publisher.dispose()
})

test('early registrations, origin chains and service ownership survive publisher reload', () => {
  const { ctx, service, publisher, config, global } = host()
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
  const reload = createCatalogPublisher({ ctx, config })
  reload.publish()
  const providers = () => Object.fromEntries(config.toolOrigins.get().map(({ name, provider }) => [name, provider]))
  assert.deepEqual(providers(), {
    custom: 'late', edit: 'late', read: 'third-party', send_message: 'dsh-tool-subagent-control',
    todo_write: 'dsh-tool-todo', pwsh: 'dsh-tool-pwsh-persistent',
    'mcp__server-1__ping': 'MCP:server-1', compress: 'billion-context', decompress: 'billion-context',
    acp_status: 'billion-context', acp_cache: 'billion-context', search_context: 'billion-context',
  })
  fibers.push({ state: 2, ...context('dsh-tool-pwsh').fiber })
  config.toolOrigins[write]([])
  reload.publish()
  assert.equal(providers().pwsh, undefined)
  assert.equal(providers().custom, 'late')
  reload.dispose()
})

test('preloaded third-party tools and hidden web names use exact registration contracts', () => {
  const { ctx, service, publisher, config, layers } = host()
  publisher.dispose()
  for (const name of ['unlag_refresh', 'video_search', 'weather', 'weather_extra', 'web_fetch']) {
    service.register({ name })
  }
  service.names = () => ({ known: new Set(['web_search', 'cache_search', 'unknown_hidden']) })
  const current = createCatalogPublisher({ ctx, config })
  current.publish()
  const providers = () => Object.fromEntries(config.toolOrigins.get().map(({ name, provider }) => [name, provider]))
  assert.deepEqual(providers(), {
    unlag_refresh: 'dsh-unlag', video_search: 'dsh-free-search', weather: 'dsh-free-search',
    cache_search: 'dsh-free-search', web_fetch: 'dsh-tool-web', web_search: 'dsh-tool-web',
  })
  const remove = proxy(service, context('@example/actual')).register({ name: 'web_search' })
  current.publish()
  assert.equal(providers().web_search, 'actual')
  const root = { id: 'root' }
  layers.set(root, new Map())
  proxy(service, context('other')).register({ name: 'web_search' }, root)
  current.publish()
  assert.equal(providers().web_search, undefined)
  remove()
  current.publish()
  assert.equal(providers().web_search, 'other')
  current.dispose()
})
