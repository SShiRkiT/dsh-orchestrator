import assert from 'node:assert/strict'
import test from 'node:test'
import * as catalogModule from '../lib/catalog.js'
import {
  CATALOG_KEY,
  catalogOf,
  collectCatalog,
  createCatalogPublisher,
  readCatalogSnapshot,
  SURFACE,
  viewNames,
} from '../lib/catalog.js'

/** The name-view shape `viewNames` reads: hidden names plus the visible map. */
function view(known, visible) {
  return { knownNames: new Set(known), visible: new Map((visible ?? known).map((name) => [name, { name }])) }
}

test('a view contributes the names it knows, hidden ones included, and its own visible ones', () => {
  const names = viewNames(view(['read', 'edit'], ['edit', 'subagent']))
  // `knownNames` keeps a name a restriction hid, so a denied tool can still be unchecked.
  assert.deepEqual(names.sort(), ['edit', 'read', 'subagent'])
  assert.deepEqual(viewNames(undefined), [])
  assert.deepEqual(viewNames(null), [])
  assert.deepEqual(viewNames({}), [])
})

test('the catalog merges every view into one sorted, de-duplicated list', () => {
  const merged = catalogOf([
    view(['read', 'edit']),
    view(['edit', 'mcp__github__ping'], ['edit', 'mcp__github__ping', 'subagent']),
    view(['read', '', 7]),
  ])
  assert.deepEqual(merged, ['edit', 'mcp__github__ping', 'read', 'subagent'])
  assert.deepEqual(catalogOf([]), [])
  assert.deepEqual(catalogOf(undefined), [])
})

test('collectCatalog unions the global registrations with every live root agent scope', () => {
  const seen = []
  const observed = []
  const rootA = {
    id: 'a',
    ctx: { tools: { registrations: { getAll: (scope) => { seen.push(scope); return [{ name: 'subagent' }] } } } },
  }
  const rootB = {
    id: 'b',
    ctx: { tools: { registrations: { getAll: (scope) => { seen.push(scope); return [{ name: 'ask_user_question' }] } } } },
  }
  const ctx = {
    tools: {
      names: () => ({ known: new Set(['run_code']) }),
      registrations: {
        getAll: (scope) => {
          seen.push(scope)
          return [{ name: 'read' }, { name: 'edit' }]
        },
      },
    },
    agents: { list: () => [rootA, rootB] },
  }
  assert.deepEqual(collectCatalog(ctx, (name) => observed.push(name)), [
    'ask_user_question', 'edit', 'read', 'run_code', 'subagent',
  ])
  // The scope is the agent itself, which is what registrations.getAll(scope) expects.
  assert.deepEqual(seen, [undefined, rootA, rootB])
  assert.deepEqual(observed, ['read', 'edit', 'subagent', 'ask_user_question'])
})

test('collectCatalog keeps only the roots when list() also returns delegated children', () => {
  // DSH 0.3 has no `agents.roots()`: `list()` returns every live agent, so the depth
  // test is what separates a main agent's scope from a worker's.
  const seen = []
  const root = {
    id: 'root',
    options: { provider: 'p', model: 'm' },
    session: { header: {} },
    ctx: {
      tools: { registrations: { getAll: (scope) => { seen.push(scope); return [{ name: 'subagent' }] } } },
    },
  }
  const liveChild = {
    id: 'child-live',
    options: { provider: 'p', model: 'm', subagentDepth: 1 },
    session: { header: {} },
    ctx: { tools: { registrations: { getAll: () => [{ name: 'ops_bash' }] } } },
  }
  // A cold-resumed child is rebuilt from options holding only the route: the persisted
  // header is the only depth left, which is why the filter reads both.
  const resumedChild = {
    id: 'child-resumed',
    options: { provider: 'p', model: 'm' },
    session: { header: { delegationDepth: 1 } },
    ctx: { tools: { registrations: { getAll: () => [{ name: 'ops_read_files' }] } } },
  }
  const ctx = {
    tools: { registrations: { getAll: (scope) => { seen.push(scope); return [{ name: 'read' }] } } },
    agents: { list: () => [root, liveChild, resumedChild] },
  }
  assert.deepEqual(collectCatalog(ctx), ['read', 'subagent'])
  assert.deepEqual(seen, [undefined, root], 'only the global scope and the root scope are read')
})

test('collectCatalog survives a missing or throwing registry, scope or agent list', () => {
  assert.deepEqual(collectCatalog(undefined), [])
  assert.deepEqual(collectCatalog({}), [])
  const throwing = {
    tools: {
      names: () => { throw new Error('no names') },
      registrations: { getAll: () => { throw new Error('no registry') } },
    },
    agents: { list: () => { throw new Error('no list') } },
  }
  assert.deepEqual(collectCatalog(throwing), [])
  const notAnArray = {
    tools: { registrations: { getAll: () => [{ name: 'read' }] } },
    agents: { list: () => undefined },
  }
  assert.deepEqual(collectCatalog(notAnArray), ['read'])
  const brokenRoot = {
    tools: { registrations: { getAll: () => [{ name: 'read' }] } },
    agents: {
      list: () => [{ id: 'broken', ctx: { tools: { registrations: { getAll: () => { throw new Error('gone') } } } } }],
    },
  }
  assert.deepEqual(collectCatalog(brokenRoot), ['read'])
})

test('collectCatalog reads unfiltered 0.3 registrations, hidden names, getAll fallback and the surface override', () => {
  const service = {
    names: (scope) => ({ known: new Set(scope === undefined ? ['hidden_global'] : ['hidden_root']) }),
    registrations: { getAll: (scope) => [{ name: scope === undefined ? 'registered_global' : 'registered_root' }] },
    getAll: () => [{ name: 'masked_root' }],
  }
  const root = { id: 'root', ctx: { tools: service } }
  assert.deepEqual(collectCatalog({ tools: service, agents: { list: () => [root] } }), [
    'hidden_global', 'hidden_root', 'registered_global', 'registered_root',
  ])
  // Without a registrations view, the public getAll is the definition source.
  const fallback = {
    names: () => ({ known: new Set(['hidden']) }),
    registrations: { getAll: () => undefined },
    getAll: () => [{ name: 'masked' }],
  }
  assert.deepEqual(collectCatalog({ tools: fallback }), ['hidden', 'masked'])
  // tool-surface's unfiltered reader outranks the masked public list.
  fallback[SURFACE] = { unfiltered: () => [{ name: 'unrestricted' }] }
  assert.deepEqual(collectCatalog({ tools: fallback }), ['hidden', 'unrestricted'])
})

test('collectCatalog never falls back to the removed 0.2.2 tools.view(scope) path', () => {
  let viewCalls = 0
  const legacyView = () => {
    viewCalls += 1
    return { knownNames: new Set(['legacy_hidden']), visible: new Map([['legacy_visible', { name: 'legacy_visible' }]]) }
  }
  assert.deepEqual(collectCatalog({ tools: { view: legacyView }, agents: { list: () => [] } }), [])
  const registered = { view: legacyView, registrations: { getAll: () => [{ name: 'read' }] } }
  assert.deepEqual(collectCatalog({ tools: registered, agents: { list: () => [] } }), ['read'])
  assert.equal(viewCalls, 0)
})

test('the catalog module exports only pure-read helpers and the in-memory publisher', () => {
  assert.deepEqual(Object.keys(catalogModule).sort(), [
    'CATALOG_KEY', 'SURFACE', 'catalogOf', 'collectCatalog', 'createCatalogPublisher',
    'readCatalogSnapshot', 'viewNames',
  ])
  assert.equal(CATALOG_KEY, 'toolCatalog', 'the pure-read key marker is kept for compatibility')
  assert.equal(typeof SURFACE, 'symbol')
})

/** A host-shaped ctx that records what the publisher announces. */
function fakeHost({ entry = 'orchestrator', names = ['read', 'delegate'] } = {}) {
  const events = []
  const ctx = {
    fiber: { entry: { id: `include:${entry}`, options: { id: entry } } },
    emit: (event, ...args) => events.push([event, ...args]),
    logger: { warn: (message) => events.push(['warn', message]) },
  }
  return { ctx, events, names, set: (next) => { names.splice(0, names.length, ...next) } }
}

test('publishing updates the in-memory snapshot and announces each real change once', () => {
  const host = fakeHost()
  const publisher = createCatalogPublisher({ ctx: host.ctx, collect: () => [...host.names].sort() })
  assert.deepEqual(publisher.snapshot(), { catalog: [], origins: [], revision: 0 })
  assert.deepEqual(publisher.publish(), { changed: true, names: ['delegate', 'read'] })
  assert.deepEqual(publisher.published(), ['delegate', 'read'])
  assert.deepEqual(publisher.snapshot(), { catalog: ['delegate', 'read'], origins: [], revision: 1 })
  assert.deepEqual(host.events, [['settings/document-updated', 'orchestrator', 1]])

  // The unchanged set publishes nothing at all: no announcement, no revision bump.
  assert.deepEqual(publisher.publish(), { changed: false, names: ['delegate', 'read'] })
  assert.deepEqual(publisher.snapshot(), { catalog: ['delegate', 'read'], origins: [], revision: 1 })
  assert.deepEqual(host.events, [['settings/document-updated', 'orchestrator', 1]])

  host.set(['read', 'mcp__demo__ping'])
  assert.deepEqual(publisher.publish(), { changed: true, names: ['mcp__demo__ping', 'read'] })
  assert.deepEqual(publisher.published(), ['mcp__demo__ping', 'read'])
  assert.deepEqual(publisher.snapshot(), { catalog: ['mcp__demo__ping', 'read'], origins: [], revision: 2 })
  assert.deepEqual(host.events.at(-1), ['settings/document-updated', 'orchestrator', 2])
  assert.equal(host.events.length, 2)
  assert.deepEqual(publisher.publish(), { changed: false, names: ['mcp__demo__ping', 'read'] })
  assert.equal(publisher.snapshot().revision, 2)
  assert.equal(host.events.length, 2)
})

test('legacy config and key options are ignored: no volatile reference is read or written', () => {
  const host = fakeHost()
  const accessed = []
  const trap = new Proxy({}, {
    get(_target, key) { accessed.push(String(key)); throw new Error('config must not be read') },
    set(_target, key) { accessed.push(String(key)); throw new Error('config must not be written') },
    has(_target, key) { accessed.push(String(key)); throw new Error('config must not be probed') },
  })
  const publisher = createCatalogPublisher({
    ctx: host.ctx, config: trap, key: CATALOG_KEY, collect: () => ['read'],
  })
  assert.deepEqual(publisher.publish(), { changed: true, names: ['read'] })
  assert.deepEqual(accessed, [], 'the publisher never touches a config object passed by an old caller')
  assert.deepEqual(publisher.snapshot(), { catalog: ['read'], origins: [], revision: 1 })
  assert.equal('writable' in publisher, false, 'the publisher has no config-writability state')
  assert.deepEqual(Object.keys(publisher).sort(), ['dispose', 'publish', 'published', 'schedule', 'snapshot'])
  assert.deepEqual(host.events, [['settings/document-updated', 'orchestrator', 1]])
  publisher.dispose()
})

test('the announced namespace is the plugin entry id, with a safe fallback', () => {
  const host = fakeHost({ entry: 'orchestrator-video' })
  const publisher = createCatalogPublisher({ ctx: host.ctx, collect: () => ['read'] })
  publisher.publish()
  assert.deepEqual(host.events[0], ['settings/document-updated', 'orchestrator-video', 1])

  const bare = fakeHost()
  bare.ctx.fiber = undefined
  const fallback = createCatalogPublisher({ ctx: bare.ctx, collect: () => ['read'] })
  fallback.publish()
  assert.deepEqual(bare.events[0], ['settings/document-updated', 'orchestrator', 1])
})

test('a throwing settings listener is reported and never breaks or rolls back a publish', () => {
  const warnings = []
  let names = ['read']
  const ctx = {
    fiber: { entry: { options: { id: 'orchestrator' } } },
    emit: () => { throw new Error('listener exploded') },
    logger: { warn: (message) => warnings.push(message) },
  }
  const publisher = createCatalogPublisher({ ctx, collect: () => [...names] })
  assert.deepEqual(publisher.publish(), { changed: true, names: ['read'] })
  assert.deepEqual(publisher.snapshot(), { catalog: ['read'], origins: [], revision: 1 })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /listener exploded/)
  names = ['write']
  assert.deepEqual(publisher.publish(), { changed: true, names: ['write'] })
  assert.deepEqual(publisher.snapshot(), { catalog: ['write'], origins: [], revision: 2 })
  assert.equal(warnings.length, 2)
  assert.deepEqual(publisher.publish(), { changed: false, names: ['write'] })
  assert.equal(warnings.length, 2, 'an unchanged read never reaches the listener again')
  const silent = createCatalogPublisher({ ctx: {}, collect: () => ['read'] })
  assert.deepEqual(silent.publish(), { changed: true, names: ['read'] })
  assert.deepEqual(silent.snapshot(), { catalog: ['read'], origins: [], revision: 1 })
})

test('an empty read is treated as a failed read, so the last catalog stays', () => {
  const host = fakeHost()
  let names = ['read']
  const publisher = createCatalogPublisher({ ctx: host.ctx, collect: () => names })
  assert.deepEqual(publisher.publish(), { changed: true, names: ['read'] })
  names = []
  assert.deepEqual(publisher.publish(), { changed: false, names: ['read'] })
  assert.deepEqual(publisher.published(), ['read'])
  assert.deepEqual(publisher.snapshot(), { catalog: ['read'], origins: [], revision: 1 })
  assert.equal(host.events.length, 1)
  names = ['write']
  assert.deepEqual(publisher.publish(), { changed: true, names: ['write'] })
  assert.deepEqual(publisher.snapshot(), { catalog: ['write'], origins: [], revision: 2 })
  assert.equal(host.events.length, 2)
})

test('a throwing read is reported, never thrown', () => {
  const host = fakeHost()
  const publisher = createCatalogPublisher({
    ctx: host.ctx,
    collect: () => {
      throw new Error('registry exploded')
    },
  })
  assert.deepEqual(publisher.publish(), { changed: false, names: [] })
  assert.deepEqual(publisher.snapshot(), { catalog: [], origins: [], revision: 0 })
  assert.equal(host.events.length, 1)
  assert.match(host.events[0][1], /registry exploded/)
})

test('a burst of changes is one debounced publish', async () => {
  const host = fakeHost()
  let reads = 0
  const publisher = createCatalogPublisher({
    ctx: host.ctx,
    debounceMs: 5,
    collect: () => {
      reads += 1
      return [...host.names].sort()
    },
  })
  publisher.schedule()
  publisher.schedule()
  publisher.schedule()
  assert.equal(reads, 0)
  assert.equal(host.events.length, 0)
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(reads, 1)
  assert.equal(host.events.length, 1)
  assert.deepEqual(host.events[0], ['settings/document-updated', 'orchestrator', 1])
  assert.deepEqual(publisher.snapshot(), { catalog: ['delegate', 'read'], origins: [], revision: 1 })
  publisher.dispose()
  assert.deepEqual(publisher.publish(), { changed: false, names: ['delegate', 'read'] })
})

test('dispose drops a pending read and a disposed publisher does nothing', async () => {
  const host = fakeHost()
  let reads = 0
  const publisher = createCatalogPublisher({
    ctx: host.ctx,
    debounceMs: 5,
    collect: () => {
      reads += 1
      return ['read']
    },
  })
  publisher.schedule()
  publisher.dispose()
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(reads, 0)
  assert.equal(host.events.length, 0)
  assert.deepEqual(publisher.snapshot(), { catalog: [], origins: [], revision: 0 })
  assert.deepEqual(publisher.publish(), { changed: false, names: [] })
  assert.equal(host.events.length, 0)
})

test('readCatalogSnapshot is a pure read of the sorted catalog and resolved origins', () => {
  const observed = []
  let registerCalls = 0
  const registrations = [
    { name: 'web_search' },
    { name: 'mcp__demo__ping' },
    { name: 'read', ctx: { fiber: { entry: { options: { name: '@deepseek-ai/dsh-tool-fs' } } } } },
    { name: 'third', origin: { ctx: { fiber: { entry: { options: { name: '@acme/field-notes' } } } } } },
    { name: 'unknown' },
  ]
  const tools = {
    register: () => { registerCalls += 1 },
    names: () => ({ known: new Set(['hidden_read']) }),
    registrations: { getAll: () => registrations },
  }
  const originalRegister = tools.register
  const ctx = {
    tools,
    agents: { list: () => [] },
    emit: () => { throw new Error('a read-only snapshot must not emit') },
  }
  const snapshot = readCatalogSnapshot(ctx, { observe: (name, tool) => observed.push([name, tool.name]) })
  assert.deepEqual(snapshot, {
    catalog: ['hidden_read', 'mcp__demo__ping', 'read', 'third', 'unknown', 'web_search'],
    origins: [
      { name: 'mcp__demo__ping', provider: 'MCP:demo' },
      { name: 'read', provider: 'dsh-tool-fs' },
      { name: 'third', provider: 'field-notes' },
      { name: 'web_search', provider: 'dsh-tool-web' },
    ],
  })
  assert.deepEqual(observed, [
    ['web_search', 'web_search'], ['mcp__demo__ping', 'mcp__demo__ping'], ['read', 'read'],
    ['third', 'third'], ['unknown', 'unknown'],
  ])
  assert.ok(snapshot.origins.every((item) =>
    Object.keys(item).join(',') === 'name,provider' && typeof item.name === 'string' && item.name !== '' &&
    typeof item.provider === 'string' && item.provider !== ''))
  assert.equal(tools.register, originalRegister, 'the snapshot never patches the registry')
  assert.equal(registerCalls, 0)

  // Each read returns fresh containers, so a caller cannot poison the next snapshot.
  snapshot.catalog.push('poison')
  snapshot.origins[0].provider = 'poison'
  const again = readCatalogSnapshot(ctx)
  assert.equal(again.catalog.includes('poison'), false)
  assert.deepEqual(again.origins[0], { name: 'mcp__demo__ping', provider: 'MCP:demo' })
  assert.deepEqual(readCatalogSnapshot(undefined), { catalog: [], origins: [] })
})

test('the publisher tracks live native registrations and origins for snapshot and announces changes', () => {
  const events = []
  const registered = new Map()
  const service = {
    register(tool) {
      registered.set(tool.name, tool)
      return () => registered.delete(tool.name)
    },
    registrations: { getAll: () => [...registered.values()] },
    names: () => ({ known: new Set() }),
  }
  const originalRegister = service.register
  const asPackage = (name) => new Proxy(service, {
    get(target, key, receiver) {
      if (key === Symbol.for('cordis.original')) return target
      if (key === Symbol.for('cordis.caller')) return { fiber: { entry: { options: { name } } } }
      return Reflect.get(target, key, receiver)
    },
  })
  const ctx = {
    tools: asPackage('orchestrator'),
    agents: { list: () => [] },
    logger: { warn: (message) => events.push(['warn', message]) },
    emit: (...args) => events.push(args),
  }
  // No config object at all: the catalog is runtime state, never a settings field.
  const publisher = createCatalogPublisher({ ctx })
  assert.deepEqual(publisher.snapshot(), { catalog: [], origins: [], revision: 0 })

  asPackage('@third-party/field-notes').register({ name: 'lookup' })
  assert.deepEqual(publisher.publish(), { changed: true, names: ['lookup'] })
  assert.deepEqual(publisher.snapshot(), {
    catalog: ['lookup'], origins: [{ name: 'lookup', provider: 'field-notes' }], revision: 1,
  })
  assert.deepEqual(publisher.published(), ['lookup'])
  // The pure reader shares the publisher's captured ownership without installing hooks.
  assert.deepEqual(readCatalogSnapshot(ctx), {
    catalog: ['lookup'], origins: [{ name: 'lookup', provider: 'field-notes' }],
  })
  assert.deepEqual(publisher.publish(), { changed: false, names: ['lookup'] })
  assert.equal(publisher.snapshot().revision, 1)

  asPackage('@acme/analytics').register({ name: 'stats' })
  assert.deepEqual(publisher.publish().changed, true)
  assert.deepEqual(publisher.snapshot(), {
    catalog: ['lookup', 'stats'],
    origins: [{ name: 'lookup', provider: 'field-notes' }, { name: 'stats', provider: 'analytics' }],
    revision: 2,
  })
  // The real in-memory change is announced so live readers pull the fresh snapshot.
  assert.deepEqual(events, [
    ['settings/document-updated', 'orchestrator', 1],
    ['settings/document-updated', 'orchestrator', 2],
  ])
  assert.equal(events.filter(([kind]) => kind === 'warn').length, 0)
  publisher.dispose()
  assert.equal(service.register, originalRegister)
})

test('snapshot revision advances only when the catalog or origins change', () => {
  const owner = (name) => ({ fiber: { entry: { options: { name } } } })
  let registrations = [
    { name: 'read', ctx: owner('dsh-tool-fs') },
    { name: 'web_search' },
    { name: 'mcp__demo__ping' },
  ]
  const ctx = {
    tools: { registrations: { getAll: () => registrations }, names: () => ({ known: new Set() }) },
    agents: { list: () => [] },
    emit: (...args) => events.push(args),
  }
  const events = []
  const publisher = createCatalogPublisher({ ctx })
  assert.deepEqual(publisher.snapshot(), { catalog: [], origins: [], revision: 0 })

  const names = ['mcp__demo__ping', 'read', 'web_search']
  const origins = [
    { name: 'mcp__demo__ping', provider: 'MCP:demo' },
    { name: 'read', provider: 'dsh-tool-fs' },
    { name: 'web_search', provider: 'dsh-tool-web' },
  ]
  assert.deepEqual(publisher.publish(), { changed: true, names })
  assert.deepEqual(publisher.snapshot(), { catalog: names, origins, revision: 1 })
  assert.deepEqual(events, [['settings/document-updated', 'orchestrator', 1]])

  // Snapshot containers are defensive copies of the in-memory state.
  const copy = publisher.snapshot()
  copy.catalog.push('poison')
  copy.origins[0].provider = 'poison'
  copy.origins.push({ name: 'poison', provider: 'poison' })
  assert.deepEqual(publisher.snapshot(), { catalog: names, origins, revision: 1 })

  assert.deepEqual(publisher.publish(), { changed: false, names })
  assert.equal(publisher.snapshot().revision, 1)
  assert.equal(events.length, 1)

  // Origins-only change: same catalog, new provider, so the revision still advances.
  registrations = [
    { name: 'read', ctx: owner('dsh-tool-reader') },
    { name: 'web_search' },
    { name: 'mcp__demo__ping' },
  ]
  assert.deepEqual(publisher.publish(), { changed: true, names })
  assert.deepEqual(publisher.snapshot().origins[1], { name: 'read', provider: 'dsh-tool-reader' })
  assert.equal(publisher.snapshot().revision, 2)
  assert.deepEqual(events[1], ['settings/document-updated', 'orchestrator', 2])
  assert.equal(events.length, 2)

  // Catalog-only change: a newly registered contract tool joins both lists.
  registrations = [...registrations, { name: 'todo_write' }]
  const grown = ['mcp__demo__ping', 'read', 'todo_write', 'web_search']
  assert.deepEqual(publisher.publish(), { changed: true, names: grown })
  assert.deepEqual(publisher.snapshot(), {
    catalog: grown,
    origins: [
      { name: 'mcp__demo__ping', provider: 'MCP:demo' },
      { name: 'read', provider: 'dsh-tool-reader' },
      { name: 'todo_write', provider: 'dsh-tool-todo' },
      { name: 'web_search', provider: 'dsh-tool-web' },
    ],
    revision: 3,
  })
  assert.equal(events.length, 3)
  assert.deepEqual(events[2], ['settings/document-updated', 'orchestrator', 3])

  // An unchanged re-read neither bumps the revision nor announces again.
  assert.deepEqual(publisher.publish(), { changed: false, names: grown })
  assert.equal(publisher.snapshot().revision, 3)
  assert.equal(events.length, 3)

  // A later origins-only change keeps advancing both the revision and the announced index.
  registrations = registrations.map((row) => row.name === 'read' ? { ...row, ctx: owner('dsh-tool-fs') } : row)
  assert.deepEqual(publisher.publish(), { changed: true, names: grown })
  assert.deepEqual(publisher.snapshot().origins[1], { name: 'read', provider: 'dsh-tool-fs' })
  assert.equal(publisher.snapshot().revision, 4)
  assert.equal(publisher.snapshot().catalog.length, grown.length)
  assert.deepEqual(events.at(-1), ['settings/document-updated', 'orchestrator', 4])
  assert.equal(events.length, 4)
  publisher.dispose()
})
