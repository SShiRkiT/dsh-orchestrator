import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DELEGATE_STATUS_TOOL_NAME,
  DELEGATE_TOOL,
  ORCHESTRATE_TOOL,
  WORKTREE_MANAGE_TOOL,
  formatSubagentCapacityHint,
} from '../lib/api.js'
import { DEFAULT_ALLOWED_TOOLS, OFFICIAL_SHADOW, installToolSurface } from '../lib/tool-surface.js'
import { collectCatalog } from '../lib/catalog.js'
import { mainAgentRule } from '../lib/rules.js'

/**
 * The live registration source a DSH 0.3.0 tools service exposes: every registered
 * definition, including scope-local tools such as `subagent` and the `ops_*` family.
 */
const HOST_SURFACE = [
  'read',
  'glob',
  'grep',
  'write',
  'edit',
  'bash',
  'ops_bash',
  'ops_edit_file',
  'ops_write_file',
  'subagent',
  'delegate',
  'orchestrate',
  DELEGATE_STATUS_TOOL_NAME,
  WORKTREE_MANAGE_TOOL,
  'send_message',
  'todo_write',
  'compress',
]

const ROOT_ONLY = [DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL]
const ALLOWED = ['delegate', 'orchestrate', ...ROOT_ONLY, 'send_message', 'todo_write', 'compress']

const mainAgent = { id: 'main', options: {}, session: { header: {} } }
const childAgent = { id: 'child', options: { subagentDepth: 1 }, session: { header: {} } }
const resumedChild = { id: 'resumed', options: {}, session: { header: { delegationDepth: 1 } } }

const namesOf = (list) => list.map((definition) => definition.name)
const CORDIS_ORIGINAL = Symbol.for('cordis.original')
const CORDIS_CALLER = Symbol.for('cordis.caller')
const SURFACE = Symbol.for('dsh-orchestrator.toolSurface')

/**
 * A fake DSH 0.3.0 tools service. `registered` is the raw per-name lookup used by
 * `guidanceText` (strict identity); `registrations` is the scope-wide declaration source;
 * `getAll` / `get` are the root-routed views the host derives from them.
 */
function registryTools({ names = HOST_SURFACE, raw = {}, result, view } = {}) {
  const entries = new Map(names.map((name) => [name, raw[name] ?? { name }]))
  for (const [name, definition] of Object.entries(raw)) {
    if (!entries.has(name)) entries.set(name, definition)
  }
  const calls = []
  const tools = {
    registered: (name) => entries.get(name),
    names: () => ({ known: new Set(['restricted']) }),
    registrations: {
      get: (name, state) => tools.registered(name, state),
      getAll: (state, ...args) => {
        calls.push([state, ...args])
        if (result !== undefined) return result
        return [...entries.values()]
      },
    },
    getAll: (state) => tools.registrations.getAll(state),
    get: (name, state) => tools.registrations.get(name, state),
  }
  if (view !== undefined) {
    tools.view = view
    tools.registrations.view = view
  }
  return { tools, entries, calls }
}

/** A lighter service with only getAll/get and no registered seam. */
function plainRegistry({ names = HOST_SURFACE, result } = {}) {
  const entries = names.map((name) => ({ name }))
  return {
    getAll: () => (result !== undefined ? result : entries),
    get: (name) => entries.find((entry) => entry.name === name),
  }
}

/** The Cordis 4.1.0 traced-service path for ordinary methods and symbols. */
function cordisTools(service, useContext = {}) {
  const shadow = (receiver) => new Proxy(receiver, {
    get(target, key, outer) {
      return key === 'ctx' ? useContext : Reflect.get(target, key, outer)
    },
    set(target, key, value, outer) {
      return key !== 'ctx' && Reflect.set(target, key, value, outer)
    },
  })
  // Cordis does not trap getOwnPropertyDescriptor, defineProperty, or deleteProperty.
  return new Proxy(service, {
    get(target, key, receiver) {
      if (key === CORDIS_ORIGINAL) return target
      if (key === CORDIS_CALLER || key === 'ctx') return useContext
      if (typeof key === 'symbol') return Reflect.get(target, key, receiver)
      let descriptor
      for (let owner = target; owner !== null && descriptor === undefined; owner = Object.getPrototypeOf(owner)) {
        descriptor = Object.getOwnPropertyDescriptor(owner, key)
      }
      const callReceiver = shadow(receiver)
      const value = descriptor && 'value' in descriptor ? descriptor.value : Reflect.get(target, key, callReceiver)
      if (typeof value !== 'function') return value
      return new Proxy(value, {
        apply(method, thisArg, args) {
          return Reflect.apply(method, thisArg === receiver ? callReceiver : thisArg, args)
        },
      })
    },
    set(target, key, value, receiver) {
      if (key === CORDIS_ORIGINAL || key === CORDIS_CALLER || key === 'ctx') return false
      if (typeof key === 'symbol') return Reflect.set(target, key, value, receiver)
      return Reflect.set(target, key, value, shadow(receiver))
    },
  })
}

test('a main agent is offered only the live whitelist, own-scope tools included', () => {
  const { tools } = registryTools()
  const dispose = installToolSurface({ tools, allowed: ALLOWED })
  const names = namesOf(tools.registrations.getAll(mainAgent))
  assert.deepEqual(names, ALLOWED)
  // Everything a `restrict` could never hide is gone as well.
  for (const name of ['ops_bash', 'ops_edit_file', 'ops_write_file', 'subagent', 'read', 'edit']) {
    assert.equal(names.includes(name), false, name)
  }
  dispose()
})

test('the ten shipped tools keep the worktree entry pair beside management and exclude compression and session history', () => {
  const expected = [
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
  ]
  const sessionHistory = [
    'session_search',
    'session_trace',
    'session_event_search',
    'session_event_read',
    'session_event_trace',
  ]
  const { tools } = registryTools({ names: [...expected, ...sessionHistory] })
  let allowed = DEFAULT_ALLOWED_TOOLS
  installToolSurface({ tools, allowed: () => allowed })
  assert.deepEqual(DEFAULT_ALLOWED_TOOLS, expected)
  assert.deepEqual(DEFAULT_ALLOWED_TOOLS.slice(3, 6), ['worktree_manage', 'enter_worktree', 'exit_worktree'])
  assert.deepEqual(namesOf(tools.registrations.getAll(mainAgent)), expected)
  for (const agent of [childAgent, resumedChild]) {
    const names = namesOf(tools.getAll(agent))
    for (const name of ROOT_ONLY) assert.equal(names.includes(name), false, name + ' on ' + agent.id)
  }

  allowed = [sessionHistory[3]]
  assert.deepEqual(namesOf(tools.registrations.getAll(mainAgent)), ['session_event_read'])
})

test('run_code survives the filter, because PTC delegates through it', () => {
  const { tools } = registryTools({ names: [...HOST_SURFACE, 'run_code'] })
  installToolSurface({ tools, allowed: ALLOWED })
  const names = namesOf(tools.registrations.getAll(mainAgent))
  assert.equal(names.includes('run_code'), true)
  assert.equal(names.includes('edit'), false)
})

test('the whitelist is read per call, so a panel write lands on the next request', () => {
  const { tools } = registryTools()
  let allowed = [...ALLOWED]
  installToolSurface({ tools, allowed: () => allowed })
  assert.equal(namesOf(tools.registrations.getAll(mainAgent)).includes('read'), false)

  allowed = [...ALLOWED, 'read']
  assert.equal(namesOf(tools.registrations.getAll(mainAgent)).includes('read'), true)

  allowed = []
  assert.deepEqual(namesOf(tools.registrations.getAll(mainAgent)), [])
})

test('switching off keeps host tools and hides all dispatch and governance tools', () => {
  const { tools } = registryTools()
  let on = false
  installToolSurface({ tools, allowed: ALLOWED, enabled: () => on })
  const expectedOff = HOST_SURFACE.filter((name) => ![DELEGATE_TOOL, ORCHESTRATE_TOOL, ...ROOT_ONLY].includes(name))
  const rootNames = namesOf(tools.registrations.getAll(mainAgent))
  assert.deepEqual(rootNames, expectedOff)
  for (const agent of [childAgent, resumedChild]) {
    assert.deepEqual(namesOf(tools.registrations.getAll(agent)), expectedOff)
  }
  assert.deepEqual(namesOf(tools.registrations.getAll()), HOST_SURFACE, 'the global catalog still includes all tools')

  on = true
  assert.deepEqual(namesOf(tools.registrations.getAll(mainAgent)), ALLOWED)
  const childNames = namesOf(tools.registrations.getAll(childAgent))
  for (const name of [DELEGATE_TOOL, ORCHESTRATE_TOOL, ...ROOT_ONLY]) {
    assert.equal(childNames.includes(name), false, name)
  }
})

test('custom disabledDeny overrides which names are hidden when the switch is off', () => {
  const { tools } = registryTools()
  installToolSurface({
    tools,
    allowed: ALLOWED,
    enabled: () => false,
    disabledDeny: ['delegate'],
  })
  const names = namesOf(tools.registrations.getAll(mainAgent))
  assert.equal(names.includes('delegate'), false)
  assert.equal(names.includes('orchestrate'), true)
  assert.equal(names.includes('read'), true)
})

test('the context-global view is never filtered, so the panel keeps a complete catalog', () => {
  const { tools } = registryTools()
  installToolSurface({ tools, allowed: ALLOWED })
  assert.deepEqual(namesOf(tools.registrations.getAll()), HOST_SURFACE)
  assert.deepEqual(namesOf(tools.registrations.getAll(undefined)), HOST_SURFACE)
  assert.deepEqual(namesOf(tools.registrations.getAll(null)), HOST_SURFACE)
})

test('a child loses the plugin pair and keeps the native and scope-local tools', () => {
  const { tools } = registryTools()
  installToolSurface({ tools, allowed: ALLOWED })
  for (const agent of [childAgent, resumedChild]) {
    const names = namesOf(tools.registrations.getAll(agent))
    assert.equal(names.includes(DELEGATE_TOOL), false)
    assert.equal(names.includes(ORCHESTRATE_TOOL), false)
    for (const name of ['subagent', 'ops_bash', 'ops_edit_file', 'ops_write_file', 'read', 'edit']) {
      assert.equal(names.includes(name), true, name + ' on ' + agent.id)
    }
  }
})

test('a child is masked even when the whitelist would have allowed the pair', () => {
  const { tools } = registryTools()
  installToolSurface({ tools, allowed: [...ALLOWED, 'delegate', 'orchestrate'] })
  const names = namesOf(tools.registrations.getAll(childAgent))
  assert.equal(names.includes('delegate'), false)
  assert.equal(names.includes('orchestrate'), false)
  assert.equal(names.includes('send_message'), true)
})

test('the leaked official tools are shadowed while their dsh-ops replacement exists', () => {
  const { tools } = registryTools({ names: [...HOST_SURFACE, 'ops_inspect_local_file', 'ops_glob', 'ops_grep'] })
  installToolSurface({ tools, allowed: ALLOWED })
  const names = namesOf(tools.registrations.getAll(childAgent))
  for (const [official, replacement] of OFFICIAL_SHADOW) {
    assert.equal(names.includes(official), false, official)
    assert.equal(names.includes(replacement), true, replacement)
    assert.equal(tools.registered(official, childAgent), undefined, official + ' raw lookup')
  }
})

test('the replacement is also read from the scope view, not only from the list', () => {
  const { tools } = registryTools({
    view: (scope) => ({ knownNames: new Set(scope === childAgent ? ['ops_inspect_local_file'] : []), visible: new Map() }),
  })
  installToolSurface({ tools, allowed: ALLOWED })
  const names = namesOf(tools.registrations.getAll(childAgent))
  assert.equal(names.includes('read'), false, 'read is shadowed through the view')
  assert.equal(names.includes('glob'), true, 'no ops_glob registered, so glob stays')
  assert.equal(tools.registered('read', childAgent), undefined, 'registered uses the same shadow rule')
  assert.equal(tools.registered('glob', childAgent)?.name, 'glob')
})

test('without dsh-ops a child keeps the official read/glob/grep', () => {
  const { tools } = registryTools()
  installToolSurface({ tools, allowed: ALLOWED })
  const names = namesOf(tools.registrations.getAll(childAgent))
  for (const name of ['read', 'glob', 'grep']) assert.equal(names.includes(name), true, name)
})

test('a main agent that checked an official tool still loses it to its replacement', () => {
  const { tools } = registryTools({ names: [...HOST_SURFACE, 'ops_inspect_local_file'] })
  installToolSurface({ tools, allowed: [...ALLOWED, 'read'] })
  const names = namesOf(tools.registrations.getAll(mainAgent))
  assert.equal(names.includes('read'), false)
  assert.equal(names.includes('ops_inspect_local_file'), false, 'not whitelisted')
})

test('custom deny and shadow lists are honoured', () => {
  const { tools } = registryTools()
  installToolSurface({
    tools,
    allowed: ALLOWED,
    workerDeny: ['compress'],
    shadow: [['edit', 'ops_edit_file']],
  })
  const names = namesOf(tools.registrations.getAll(childAgent))
  assert.equal(names.includes('compress'), false)
  assert.equal(names.includes('edit'), false, 'the custom shadow pair applies too')
  assert.equal(names.includes('delegate'), true, 'dispatch-tool defaults are replaced, not merged')
  for (const name of ROOT_ONLY) assert.equal(names.includes(name), false, name + ' is root-only')
})

test('context inheritance reaches only delegate descriptions for the current live scope', () => {
  const a = { id: 'A', session: { id: 'A', header: {} } }
  const b = { id: 'B', session: { id: 'B', header: {} } }
  const originals = [
    { name: DELEGATE_TOOL, description: 'global delegate', parameters: { prompt: { type: 'string' } } },
    { name: ORCHESTRATE_TOOL, description: 'global orchestrate', parameters: { items: { type: 'array' } } },
  ]
  const { tools } = registryTools({
    names: [DELEGATE_TOOL, ORCHESTRATE_TOOL],
    raw: { [DELEGATE_TOOL]: originals[0], [ORCHESTRATE_TOOL]: originals[1] },
  })
  const overrides = new Map([['A', false]])
  const reads = []
  const calls = { delegate: [], orchestrate: [] }
  let global = true
  let enabled = true
  const dispose = installToolSurface({
    tools,
    inlineRootRules: false,
    allowed: [DELEGATE_TOOL, ORCHESTRATE_TOOL],
    enabled: () => enabled,
    delegateInheritContextEnabled(scope) {
      reads.push(scope)
      return overrides.get(scope.session.id) ?? global
    },
    describeDelegate(allowed, options) {
      calls.delegate.push({ allowed, options })
      return options.delegateInheritContextEnabled ? 'inherits completed history' : 'requires complete prompt'
    },
    describeOrchestrate(allowed, options) {
      calls.orchestrate.push({ allowed, options })
      return 'unchanged orchestrate'
    },
  })
  const descriptions = (scope) => tools.registrations.getAll(scope).map(({ description }) => description)
  assert.deepEqual(descriptions(a), ['requires complete prompt', 'unchanged orchestrate'])
  assert.deepEqual(descriptions(b), ['inherits completed history', 'unchanged orchestrate'])
  assert.deepEqual(descriptions(a), ['requires complete prompt', 'unchanged orchestrate'])
  assert.deepEqual(reads, [a, b, a])
  assert.deepEqual(calls.delegate.map(({ options }) => options), [false, true, false].map((value) => ({
    enabled: true, delegateInheritContextEnabled: value,
  })))
  for (const { allowed, options } of calls.orchestrate) {
    assert.deepEqual(allowed, [DELEGATE_TOOL, ORCHESTRATE_TOOL])
    assert.deepEqual(options, { enabled: true })
  }
  global = false
  overrides.set('A', true)
  assert.deepEqual(descriptions(a), ['inherits completed history', 'unchanged orchestrate'])
  assert.deepEqual(descriptions(b), ['requires complete prompt', 'unchanged orchestrate'])
  assert.equal(tools.registrations.getAll(a)[0].parameters, originals[0].parameters)
  assert.deepEqual(tools.registrations.getAll(), originals)
  assert.equal(tools.registrations.getAll()[0], originals[0], 'global declarations retain their identity')
  assert.equal(originals[0].description, 'global delegate')
  assert.equal(originals[1].description, 'global orchestrate')
  const count = reads.length
  assert.deepEqual(tools.registrations.getAll(childAgent), [])
  assert.deepEqual(tools.registrations.getAll(resumedChild), [])
  enabled = false
  assert.deepEqual(tools.registrations.getAll(a), [])
  assert.equal(reads.length, count, 'global, child and disabled scopes do not read the setting')
  dispose()
})

test('delegate description options default to false and do not coerce truthy values', () => {
  for (const value of [undefined, null, 'true', 1, false, true]) {
    const { tools } = registryTools({ names: [DELEGATE_TOOL] })
    const dispose = installToolSurface({
      tools,
      inlineRootRules: false,
      allowed: [DELEGATE_TOOL],
      ...(value !== undefined && { delegateInheritContextEnabled: () => value }),
      describeDelegate(allowed, options) {
        assert.deepEqual(options, {
          enabled: true, delegateInheritContextEnabled: value === true,
        })
        return 'delegate'
      },
    })
    assert.equal(tools.registrations.getAll(mainAgent)[0].description, 'delegate')
    dispose()
  }
})

test('orchestrate-only descriptions never read or receive the delegate inheritance option', () => {
  const { tools } = registryTools({ names: [ORCHESTRATE_TOOL] })
  const dispose = installToolSurface({
    tools,
    allowed: [ORCHESTRATE_TOOL],
    delegateInheritContextEnabled() { assert.fail('orchestrate must not read this setting') },
    describeOrchestrate(allowed, options) {
      assert.deepEqual(options, { enabled: true })
      return 'orchestrate body'
    },
  })
  assert.match(tools.registrations.getAll(mainAgent)[0].description, /orchestrate body$/)
  dispose()
})

test('M13-59: tool descriptions never read or render live subagent capacity', () => {
  const { tools, entries } = registryTools({ names: [DELEGATE_TOOL, ORCHESTRATE_TOOL] })
  const scope = { id: 'capacity-root', options: {}, session: { header: {} } }
  const seen = { delegate: [], orchestrate: [], read: [] }
  const dispose = installToolSurface({
    tools,
    allowed: [DELEGATE_TOOL, ORCHESTRATE_TOOL],
    // The old option is deliberately obsolete: passing it must no longer project a reading.
    resolveCapacity(subject) {
      seen.read.push(subject)
      return { running: 1, limit: 4, available: 3 }
    },
    describeDelegate(allowed, options) {
      seen.delegate.push(options)
      return mainAgentRule(allowed, options)
    },
    describeOrchestrate(allowed, options) {
      seen.orchestrate.push(options)
      return `orchestrate ${mainAgentRule(allowed, options)}legacy body`
    },
  })
  const [delegate, orchestrate] = tools.registrations.getAll(scope)
  assert.equal(delegate.name, DELEGATE_TOOL)
  assert.equal(orchestrate.name, ORCHESTRATE_TOOL)
  assert.equal(Object.hasOwn(seen.delegate[0], 'capacity'), false)
  assert.equal(Object.hasOwn(seen.orchestrate[0], 'capacity'), false)
  assert.deepEqual(seen.delegate[0], { enabled: true, delegateInheritContextEnabled: false })
  assert.deepEqual(seen.orchestrate[0], { enabled: true })
  assert.match(delegate.description, /^主代理仅规划/)
  assert.match(orchestrate.description, /^orchestrate 主代理仅规划/)
  for (const tool of [delegate, orchestrate]) assert.doesNotMatch(tool.description, /子代理并发|并发上限/)
  assert.deepEqual(seen.read, [], 'projecting a declaration never polls the live capacity')
  assert.equal(tools.registered(DELEGATE_TOOL, scope), entries.get(DELEGATE_TOOL), 'registered keeps the raw host definition')
  assert.equal(tools.registrations.get(DELEGATE_TOOL, scope), delegate, 'get shares the projected declaration')
  dispose()
})

test('M13-59: an orchestrate-only projection does not consult or render live capacity', () => {
  const { tools } = registryTools({ names: [ORCHESTRATE_TOOL] })
  const scope = { id: 'orchestrate-only', options: {}, session: { header: {} } }
  let reads = 0
  const dispose = installToolSurface({
    tools,
    allowed: [ORCHESTRATE_TOOL],
    resolveCapacity: () => {
      reads += 1
      return { running: 1, limit: 4, available: 3 }
    },
    describeOrchestrate(allowed, options) {
      assert.equal(Object.hasOwn(options, 'capacity'), false)
      return 'orchestrate body'
    },
  })
  const [orchestrate] = tools.registrations.getAll(scope)
  assert.match(orchestrate.description, /^主代理仅规划/)
  assert.doesNotMatch(orchestrate.description, /子代理并发|并发上限/)
  assert.match(orchestrate.description, /orchestrate body$/)
  assert.equal(reads, 0)
  assert.equal(tools.registrations.get(ORCHESTRATE_TOOL, scope), orchestrate)
  dispose()
})

test('M13-59: only root capacity changes leave strict native and PTC references intact', () => {
  const { tools, entries } = registryTools({ names: [DELEGATE_TOOL, ORCHESTRATE_TOOL, 'read', 'run_code'] })
  const scope = { id: 'capacity-cache', options: {}, session: { header: {} } }
  let reading = { running: 1, limit: 4, available: 3 }
  let reads = 0
  const dispose = installToolSurface({
    tools,
    allowed: [DELEGATE_TOOL, ORCHESTRATE_TOOL, 'read', 'run_code'],
    resolveCapacity() {
      reads += 1
      if (reading === 'throw') throw new Error('capacity read failed')
      return reading
    },
    describeDelegate: (allowed, options) => mainAgentRule(allowed, options),
    describeOrchestrate: (allowed, options) => `orchestrate ${mainAgentRule(allowed, options)}body`,
  })
  // Capture the declarations first in one step. The two checks below are deliberately
  // stricter than a name lookup: `includes` models native ToolStep.declares by reference,
  // and the Map models PTC's stepBindings.get(name) === current check.
  const declarations = tools.registrations.getAll(scope)
  const bindings = new Map(declarations.map((definition) => [definition.name, definition]))
  const delegate = declarations.find(({ name }) => name === DELEGATE_TOOL)
  const orchestrate = declarations.find(({ name }) => name === ORCHESTRATE_TOOL)
  const assertReferences = (label) => {
    const fresh = tools.registrations.getAll(scope)
    assert.deepEqual(namesOf(fresh), declarations.map(({ name }) => name), label + ': the tool table does not change')
    for (const declared of declarations) {
      const fromGet = tools.registrations.get(declared.name, scope)
      const fromGetAll = fresh.find(({ name }) => name === declared.name)
      assert.equal(fromGet, declared, `${label}: get(${declared.name}) kept the declared reference`)
      assert.equal(fromGetAll, declared, `${label}: getAll kept the declared reference`)
      assert.equal(declarations.includes(fromGet), true, `${label}: native ToolStep.declares accepts get(${declared.name})`)
      assert.equal(declarations.includes(fromGetAll), true, `${label}: native ToolStep.declares accepts getAll(${declared.name})`)
      assert.equal(bindings.get(declared.name) === fromGet, true, `${label}: PTC binding matches get(${declared.name})`)
      assert.equal(bindings.get(declared.name) === fromGetAll, true, `${label}: PTC binding matches getAll(${declared.name})`)
    }
  }
  assertReferences('initial')
  const transitions = [
    ['running increases', { running: 2, limit: 4, available: 2 }],
    ['running decreases', { running: 0, limit: 4, available: 4 }],
    ['over budget', { running: 5, limit: 4 }],
    ['limit increases', { running: 2, limit: 6, available: 4 }],
    ['limit decreases', { running: 2, limit: 3, available: 1 }],
    ['running unknown', { running: null, limit: 3 }],
    ['limit only', { limit: 5 }],
    ['missing reading', null],
    ['undefined reading', undefined],
    ['empty reading', {}],
    ['zero limit', { running: 0, limit: 0 }],
    ['negative running', { running: -1, limit: 4 }],
    ['non-numeric running', { running: '1', limit: 4 }],
    ['non-object reading', 'unavailable'],
    ['array reading', []],
    ['throwing read', 'throw'],
  ]
  for (const [label, next] of transitions) {
    reading = next
    const readsBefore = reads
    assertReferences(label)
    assert.equal(reads, readsBefore, label + ': declaration lookups never read capacity')
  }
  assert.equal(reads, 0, 'an obsolete resolver is never called')
  assert.doesNotMatch(delegate.description, /子代理并发|并发上限/)
  assert.doesNotMatch(orchestrate.description, /子代理并发|并发上限/)
  assert.equal(entries.get(DELEGATE_TOOL).description, undefined, 'the registered host definition stays untouched')
  assert.equal(entries.get(ORCHESTRATE_TOOL).description, undefined, 'the registered host definition stays untouched')
  dispose()
})

test('M13-59: missing, invalid or throwing legacy capacity hooks cannot affect static projections', () => {
  const scope = { id: 'capacity-fallback', options: {}, session: { header: {} } }
  const cases = [
    ['omitted', undefined],
    ['valid but obsolete', () => ({ running: 1, limit: 4, available: 3 })],
    ['null', () => null],
    ['undefined', () => undefined],
    ['non-object', () => 'unavailable'],
    ['array', () => []],
    ['throwing', () => { throw new Error('capacity read failed') }],
  ]
  for (const [label, resolveCapacity] of cases) {
    const { tools } = registryTools({ names: [DELEGATE_TOOL, ORCHESTRATE_TOOL, 'edit'] })
    const seen = {}
    let reads = 0
    const dispose = installToolSurface({
      tools,
      allowed: [DELEGATE_TOOL, ORCHESTRATE_TOOL, 'edit'],
      ...(resolveCapacity !== undefined && {
        resolveCapacity(subject) { reads += 1; return resolveCapacity(subject) },
      }),
      describeDelegate(allowed, options) {
        seen.delegate = options
        return mainAgentRule(allowed, options)
      },
      describeOrchestrate(allowed, options) {
        seen.orchestrate = options
        return 'orchestrate legacy body'
      },
    })
    const list = tools.registrations.getAll(scope)
    assert.deepEqual(namesOf(list), [DELEGATE_TOOL, ORCHESTRATE_TOOL, 'edit'], label)
    const delegate = list.find(({ name }) => name === DELEGATE_TOOL)
    const orchestrate = list.find(({ name }) => name === ORCHESTRATE_TOOL)
    assert.equal(Object.hasOwn(seen.delegate, 'capacity'), false, label + ' delegate options')
    assert.equal(Object.hasOwn(seen.orchestrate, 'capacity'), false, label + ' orchestrate options')
    assert.deepEqual(seen.delegate, { enabled: true, delegateInheritContextEnabled: false }, label)
    assert.deepEqual(seen.orchestrate, { enabled: true }, label)
    assert.doesNotMatch(delegate.description, /子代理并发|并发上限/, label)
    assert.equal(orchestrate.description, 'orchestrate legacy body', label)
    assert.equal(tools.registered(DELEGATE_TOOL, scope)?.name, DELEGATE_TOOL, label + ' registered remains readable')
    assert.equal(tools.registrations.get(DELEGATE_TOOL, scope), delegate, label + ' get keeps projection identity')
    assert.equal(reads, 0, label + ': the legacy hook is never invoked')
    dispose()
  }
})

test('M13-59: real re-registration and permission changes still invalidate strict references', () => {
  const rawDelegate = { name: DELEGATE_TOOL, parameters: { properties: { readOnly: {}, prompt: {} } } }
  const rawOrchestrate = { name: ORCHESTRATE_TOOL, parameters: { properties: { readOnly: {}, items: {} } } }
  const { tools, entries } = registryTools({
    names: [DELEGATE_TOOL, ORCHESTRATE_TOOL, 'read'],
    raw: { [DELEGATE_TOOL]: rawDelegate, [ORCHESTRATE_TOOL]: rawOrchestrate },
  })
  const scope = { id: 'strict-negative-control', options: {}, session: { header: {} } }
  const policy = { mainAgentCollaborationEnabled: false, childReusePolicy: 'adaptive' }
  let allowed = [DELEGATE_TOOL, ORCHESTRATE_TOOL, 'read']
  const dispose = installToolSurface({
    tools,
    allowed: () => allowed,
    resolveSessionConfig: () => policy,
    describeDelegate: (list, options) => mainAgentRule(list, options),
    // Match real orchestrate/rule composition: the tool-surface prepends mainAgentRule only
    // when the descriptor omits the main-agent rule and delegate is not visible.
    describeOrchestrate: (list, options) => 'orchestrate static body' + (options.mainAgentCollaborationEnabled ? ' collaborative' : ' solo'),
  })
  const capture = () => {
    const declared = tools.registrations.getAll(scope)
    return {
      declared,
      bindings: new Map(declared.map((definition) => [definition.name, definition])),
      delegate: declared.find(({ name }) => name === DELEGATE_TOOL),
      orchestrate: declared.find(({ name }) => name === ORCHESTRATE_TOOL),
    }
  }
  const check = (step, label) => {
    for (const previous of step.declared) {
      const listed = tools.registrations.getAll(scope).find(({ name }) => name === previous.name)
      const got = tools.registrations.get(previous.name, scope)
      assert.equal(listed, step.bindings.get(previous.name), label + ': fresh declarations match the new step')
      assert.equal(got, listed, label + ': get matches fresh getAll')
      assert.equal(step.declared.includes(got), true, label + ': ToolStep.declares accepts get')
      assert.equal(step.bindings.get(previous.name) === got, true, label + ': PTC binding matches current')
    }
  }
  const first = capture()
  assert.deepEqual(first.declared.map(({ name }) => name), allowed)
  assert.equal(first.orchestrate.description, 'orchestrate static body solo')
  check(first, 'initial')
  policy.mainAgentCollaborationEnabled = true
  const restricted = capture()
  assert.notEqual(restricted.delegate, first.delegate, 'the collaboration policy rotates delegate')
  assert.notEqual(restricted.orchestrate, first.orchestrate, 'the collaboration policy rotates orchestrate')
  assert.equal(restricted.delegate.parameters.properties.readOnly !== undefined, true)
  assert.equal(restricted.orchestrate.parameters.properties.readOnly !== undefined, true)
  assert.equal(first.declared.includes(tools.registrations.get(DELEGATE_TOOL, scope)), false)
  assert.equal(first.bindings.get(DELEGATE_TOOL) === restricted.delegate, false)
  assert.equal(restricted.declared.includes(first.orchestrate), false)
  assert.equal(restricted.bindings.get(ORCHESTRATE_TOOL) === first.orchestrate, false)
  check(restricted, 'policy change')
  entries.set(DELEGATE_TOOL, { ...entries.get(DELEGATE_TOOL), marker: 're-registered' })
  const replaced = capture()
  assert.notEqual(replaced.delegate, restricted.delegate, 'real re-registration rotates delegate')
  assert.equal(replaced.delegate.marker, 're-registered')
  assert.equal(replaced.orchestrate, restricted.orchestrate, 'unrelated tools keep their projection')
  assert.equal(restricted.declared.includes(tools.registrations.get(DELEGATE_TOOL, scope)), false)
  assert.equal(restricted.bindings.get(DELEGATE_TOOL) === replaced.delegate, false)
  assert.equal(replaced.declared.includes(restricted.delegate), false)
  assert.equal(tools.registered(DELEGATE_TOOL, scope), entries.get(DELEGATE_TOOL))
  check(replaced, 're-registration')
  allowed = [ORCHESTRATE_TOOL, 'read']
  const orchestrateOnly = capture()
  assert.deepEqual(orchestrateOnly.declared.map(({ name }) => name), allowed)
  assert.equal(tools.registrations.get(DELEGATE_TOOL, scope), undefined)
  assert.equal(tools.registered(DELEGATE_TOOL, scope), undefined)
  // With delegate no longer visible, orchestrate gains the static root rule prefix.
  assert.notEqual(orchestrateOnly.orchestrate, replaced.orchestrate)
  assert.match(orchestrateOnly.orchestrate.description, /^主代理协同执行/)
  check(orchestrateOnly, 'delegate removed from whitelist')
  allowed = [DELEGATE_TOOL, ORCHESTRATE_TOOL, 'read']
  const restored = capture()
  // A transient visibility change does not drop the definition's projection cache.
  assert.equal(restored.delegate, replaced.delegate)
  assert.notEqual(restored.orchestrate, orchestrateOnly.orchestrate)
  assert.deepEqual(namesOf(restored.declared), allowed)
  check(restored, 'whitelist restored')
  dispose()
})

test('dispose restores the original methods and a second install is a no-op', () => {
  const { tools, calls } = registryTools()
  const original = tools.registrations.getAll
  const originalRegistered = tools.registered
  const originalGet = tools.registrations.get
  const dispose = installToolSurface({ tools, allowed: ALLOWED })
  assert.notEqual(tools.registrations.getAll, original)
  assert.notEqual(tools.registered, originalRegistered)
  assert.notEqual(tools.registrations.get, originalGet)

  const second = installToolSurface({ tools, allowed: ['edit'] })
  assert.equal(second, dispose, 'the second install hands back the first disposer')
  assert.equal(namesOf(tools.registrations.getAll(mainAgent)).includes('read'), false, 'one wrapper only')

  dispose()
  assert.equal(tools.registrations.getAll, original, 'the original method is back')
  assert.equal(tools.registered, originalRegistered)
  assert.equal(tools.registrations.get, originalGet)
  dispose()
  assert.equal(tools.registrations.getAll, original, 'a second dispose is harmless')
  assert.deepEqual(namesOf(tools.registrations.getAll(mainAgent)), HOST_SURFACE)
  const toolSet = {}
  tools.registrations.getAll(mainAgent, toolSet)
  assert.deepEqual(calls.at(-1), [mainAgent, toolSet], 'scope and extra args pass straight through')
})

test('Cordis proxies share one installation and restore the raw methods on dispose', () => {
  const { tools: service } = registryTools()
  const tools = cordisTools(service)
  const otherTools = cordisTools(service)
  const rawOriginal = service.registrations.getAll
  const rawRegistered = service.registered
  const originalDescriptor = Object.getOwnPropertyDescriptor(service.registrations, 'getAll')
  assert.notEqual(tools.registered, tools.registered, 'ordinary gets do not share identity')
  assert.equal(tools[CORDIS_ORIGINAL], service)

  const dispose = installToolSurface({ tools, allowed: ALLOWED })
  assert.notEqual(service.registrations.getAll, rawOriginal)
  assert.notEqual(service.registered, rawRegistered)
  assert.equal(tools[SURFACE], service[SURFACE], 'the installation symbol passes through')
  assert.equal(installToolSurface({ tools: otherTools, allowed: ['edit'] }), dispose)
  assert.deepEqual(namesOf(otherTools.registrations.getAll(mainAgent)), ALLOWED)

  dispose()
  assert.equal(service.registrations.getAll, rawOriginal)
  assert.equal(service.registered, rawRegistered)
  assert.deepEqual(Object.getOwnPropertyDescriptor(service.registrations, 'getAll'), originalDescriptor)
  assert.equal(Object.hasOwn(service, SURFACE), false)
  assert.deepEqual(namesOf(otherTools.registrations.getAll(mainAgent)), HOST_SURFACE)
})

test('Cordis hot reload restores all regular tools when dispatch is off and keeps child policy', () => {
  const { tools: service } = registryTools()
  const toolsA = cordisTools(service)
  const disposeA = installToolSurface({ tools: toolsA, allowed: ALLOWED, enabled: () => true })
  assert.deepEqual(namesOf(toolsA.registrations.getAll(mainAgent)), ALLOWED)
  disposeA()

  let on = false
  const toolsB = cordisTools(service)
  const disposeB = installToolSurface({ tools: toolsB, allowed: ['edit'], enabled: () => on })
  const rootOff = HOST_SURFACE.filter((name) => ![DELEGATE_TOOL, ORCHESTRATE_TOOL, ...ROOT_ONLY].includes(name))
  assert.deepEqual(namesOf(toolsB.registrations.getAll(mainAgent)), rootOff)
  for (const name of ['read', 'write', 'edit', 'bash', 'glob', 'grep']) {
    assert.ok(rootOff.includes(name), 'fixture contains the restored tool ' + name)
  }
  for (const agent of [childAgent, resumedChild]) {
    assert.deepEqual(namesOf(toolsB.registrations.getAll(agent)), rootOff)
  }

  on = true
  assert.deepEqual(namesOf(toolsB.registrations.getAll(mainAgent)), ['edit'])
  for (const agent of [childAgent, resumedChild]) {
    assert.deepEqual(namesOf(toolsB.registrations.getAll(agent)), rootOff)
  }
  disposeB()
})

test('three Cordis reloads keep the live caller and restore the inherited method without stacking', () => {
  const calls = []
  class Tools {
    getAll(scope, toolSet) {
      calls.push([this.ctx, scope, toolSet])
      return HOST_SURFACE.map((name) => ({ name }))
    }
  }
  const service = new Tools()
  const rawOriginal = Tools.prototype.getAll
  const toolSet = {}
  const reads = []

  for (const [cycle, allowed] of [['A', 'read'], ['B', 'write'], ['C', 'edit']]) {
    const context = { cycle }
    const tools = cordisTools(service, context)
    assert.equal(Object.getOwnPropertyDescriptor(tools, 'getAll'), undefined)
    const dispose = installToolSurface({ tools, allowed: () => { reads.push(cycle); return [allowed] } })
    const otherContext = { cycle, caller: 'host' }
    const callerTools = cordisTools(service, otherContext)
    assert.deepEqual(namesOf(callerTools.getAll(mainAgent, toolSet)), [allowed])
    assert.deepEqual(calls.at(-1), [otherContext, mainAgent, toolSet])
    assert.equal(calls.at(-1)[0], otherContext)
    dispose()
    assert.equal(Object.hasOwn(service, 'getAll'), false, 'no inherited-method shadow remains')
    assert.equal(service.getAll, rawOriginal)
    assert.equal(Object.hasOwn(service, SURFACE), false)
  }
  assert.deepEqual(reads, ['A', 'B', 'C'], 'no previous generation filters a request')
  assert.equal(calls.length, 3, 'one raw call per request')
})

test('disposing beneath a third-party Cordis patch preserves it and lets a later install run', () => {
  const { tools: service, calls } = registryTools()
  const tools = cordisTools(service)
  const rawList = service.registrations.getAll
  const disposeA = installToolSurface({ tools, allowed: ALLOWED })
  const previous = tools.registrations.getAll
  const thirdParty = function (scope, ...args) {
    return [...previous.call(this, scope, ...args), { name: 'third_party' }]
  }
  tools.registrations.getAll = thirdParty
  assert.equal(service.registrations.getAll, thirdParty, 'ordinary proxy writes reach the target')
  assert.deepEqual(namesOf(tools.registrations.getAll(mainAgent)), [...ALLOWED, 'third_party'])

  disposeA()
  assert.equal(service.registrations.getAll, thirdParty)
  assert.equal(Object.hasOwn(service, SURFACE), false)
  const toolSet = {}
  const thirdPartySurface = [...HOST_SURFACE, 'third_party']
  assert.deepEqual(namesOf(tools.registrations.getAll(mainAgent, toolSet)), thirdPartySurface)
  assert.deepEqual(calls.at(-1), [mainAgent, toolSet], 'the third-party wrapper reaches the raw list once')

  const disposeB = installToolSurface({ tools: cordisTools(service), allowed: ['edit', 'third_party'] })
  disposeA()
  assert.notEqual(service.registrations.getAll, thirdParty)
  assert.equal(tools[SURFACE]?.dispose, disposeB, 'the old disposer cannot clear the new owner')
  assert.deepEqual(namesOf(tools.registrations.getAll(mainAgent)), ['edit', 'third_party'])
  disposeB()
  assert.equal(service.registrations.getAll, thirdParty)
  assert.equal(Object.hasOwn(service, SURFACE), false)
  assert.deepEqual(namesOf(tools.registrations.getAll(mainAgent)), thirdPartySurface)

  // A third party can later restore its saved (now disposed) wrapper without reactivating it.
  tools.registrations.getAll = previous
  assert.deepEqual(namesOf(tools.registrations.getAll(mainAgent)), HOST_SURFACE)
  tools.registrations.getAll = rawList
})

test('a non-array result and a service without getAll are passed through safely', () => {
  const { tools } = registryTools({ result: { not: 'a list' } })
  installToolSurface({ tools, allowed: ALLOWED })
  assert.deepEqual(tools.registrations.getAll(mainAgent), { not: 'a list' })

  const empty = installToolSurface({ tools: undefined, allowed: ALLOWED })
  assert.equal(typeof empty, 'function')
  empty()
  const noMethod = installToolSurface({ tools: {}, allowed: ALLOWED })
  assert.equal(typeof noMethod, 'function')
  noMethod()
})

test('the removed 0.2.2 definitions() channel is no longer wrapped or treated as a registry', () => {
  const seen = []
  const definitions = (scope) => {
    seen.push(scope)
    return HOST_SURFACE.map((name) => ({ name }))
  }
  const tools = { definitions }
  const dispose = installToolSurface({ tools, allowed: ALLOWED })
  assert.equal(typeof dispose, 'function')
  assert.deepEqual(namesOf(tools.definitions(mainAgent)), HOST_SURFACE)
  assert.equal(tools.definitions, definitions, 'the legacy method is left untouched')
  assert.equal(Object.hasOwn(tools, SURFACE), false)
  assert.deepEqual(seen, [mainAgent])
  dispose()
})

test('an unreadable view never breaks the filter', () => {
  const { tools } = registryTools({
    view: () => {
      throw new Error('view is gone')
    },
  })
  installToolSurface({ tools, allowed: ALLOWED })
  assert.deepEqual(namesOf(tools.registrations.getAll(mainAgent)), ALLOWED)
  assert.equal(tools.registered('delegate', mainAgent)?.name, 'delegate')
})

test('definitions without a name survive the filter instead of crashing it', () => {
  const entries = [{ type: 'opaque' }, { name: 'edit' }, { name: 'todo_write' }]
  const tools = {
    getAll: () => entries,
    get: (name) => entries.find((entry) => entry.name === name),
  }
  installToolSurface({ tools, allowed: ALLOWED })
  assert.deepEqual(namesOf(tools.getAll(mainAgent)), [undefined, 'todo_write'])
})

test('O1: registered() returns the original definition for guidance while registrations.get returns the shared projection', () => {
  const rawDelegate = { name: DELEGATE_TOOL, description: 'raw delegate', parameters: { properties: { readOnly: {}, prompt: {} } } }
  const rawOrchestrate = { name: ORCHESTRATE_TOOL, description: 'raw orchestrate', parameters: { properties: { readOnly: {}, items: {} } } }
  const rawStatus = { name: DELEGATE_STATUS_TOOL_NAME, description: 'raw status', parameters: { properties: { readOnly: {}, action: {} } } }
  const { tools, entries } = registryTools({
    raw: { [DELEGATE_TOOL]: rawDelegate, [ORCHESTRATE_TOOL]: rawOrchestrate, [DELEGATE_STATUS_TOOL_NAME]: rawStatus },
  })
  const policy = { childReusePolicy: 'adaptive', mainAgentCollaborationEnabled: false }
  const dispose = installToolSurface({
    tools,
    allowed: ALLOWED,
    resolveSessionConfig: () => policy,
    describeDelegate: () => (policy.mainAgentCollaborationEnabled ? 'collab delegate' : 'scoped delegate'),
    describeOrchestrate: () => 'scoped orchestrate',
  })
  const step = tools.getAll(mainAgent)
  for (const name of [DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME]) {
    const raw = entries.get(name)
    const projected = step.find((entry) => entry.name === name)
    assert.ok(projected, name + ' is visible')
    assert.notEqual(projected, raw, name + ' declaration is a projected clone')
    assert.equal(tools.registered(name, mainAgent), raw, name + ' registered() keeps the exact host object')
    assert.equal(tools.registrations.get(name, mainAgent), projected, name + ' get matches getAll')
  }
  for (const entry of step) {
    assert.equal(tools.registrations.get(entry.name, mainAgent), entry, 'every declaration round-trips by identity')
  }
  assert.equal(tools.registered('edit', mainAgent), undefined, 'not whitelisted')
  assert.equal(tools.registered('edit', childAgent), entries.get('edit'), 'raw non-projected tool passes through')
  assert.equal(tools.registered('worktree_manage', childAgent), undefined, 'root-only is invisible')
  assert.equal(tools.registered('delegate', childAgent), undefined, 'delegated child is masked')

  const before = tools.registrations.get(DELEGATE_TOOL, mainAgent)
  policy.mainAgentCollaborationEnabled = true
  const after = tools.registrations.get(DELEGATE_TOOL, mainAgent)
  assert.notEqual(after, before, 'a policy change rotates the projection')
  assert.ok(after.parameters.properties.readOnly)
  assert.equal(after, tools.registrations.getAll(mainAgent).find((entry) => entry.name === DELEGATE_TOOL))
  assert.equal(tools.registered(DELEGATE_TOOL, mainAgent), rawDelegate, 'projection never leaks into registered()')

  entries.set(DELEGATE_TOOL, { ...rawDelegate })
  assert.equal(tools.registered(DELEGATE_TOOL, mainAgent), entries.get(DELEGATE_TOOL))
  assert.equal(
    tools.registrations.get(DELEGATE_TOOL, mainAgent),
    tools.registrations.getAll(mainAgent).find((entry) => entry.name === DELEGATE_TOOL),
  )
  dispose()
})

test('O1: registered() hides shadowed official tools without calling getAll', () => {
  const { tools, entries } = registryTools()
  entries.set('ops_inspect_local_file', { name: 'ops_inspect_local_file' })
  let getAllCalls = 0
  const baseGetAll = tools.registrations.getAll
  const counting = (scope, ...args) => {
    getAllCalls++
    return baseGetAll(scope, ...args)
  }
  tools.registrations.getAll = counting
  const dispose = installToolSurface({ tools, allowed: ALLOWED })
  assert.equal(getAllCalls, 0)
  assert.equal(tools.registered('read', childAgent), undefined, 'official read is shadowed by its ops replacement')
  assert.equal(tools.registered('glob', childAgent), entries.get('glob'), 'unshadowed official stays raw')
  assert.equal(getAllCalls, 0, 'registered() never re-enters getAll')
  assert.equal(tools.registrations.get('read', childAgent), undefined)
  assert.equal(getAllCalls, 0, 'hidden get also stays O(1)')
  const projected = tools.registrations.get('glob', childAgent)
  assert.equal(projected, entries.get('glob'))
  assert.equal(getAllCalls, 0, 'unprojected / child visible get stays O(1) without calling getAll')
  const delegateDecl = tools.registrations.get(DELEGATE_TOOL, mainAgent)
  assert.ok(delegateDecl)
  assert.equal(getAllCalls, 1, 'projected root tool get still runs projection pass')
  assert.equal(
    delegateDecl,
    tools.registrations.getAll(mainAgent).find((entry) => entry.name === DELEGATE_TOOL),
  )
  dispose()
  assert.equal(tools.registrations.getAll, counting)
})

test('registry lookup preserves step identity, not stale registrations or another session’s schema', () => {
  const { tools, entries } = registryTools()
  entries.set('delegate', { name: 'delegate', parameters: { properties: { readOnly: {} } } })
  let extraAllowed = false
  const other = { id: 'other', options: {} }
  const original = tools.registered
  const list = tools.registrations.getAll
  const dispose = installToolSurface({
    tools: cordisTools(tools),
    allowed: (agent) => (agent === other || extraAllowed ? ALLOWED : ALLOWED.filter((name) => name !== 'compress')),
    describeDelegate: (list) => (list.includes('compress') ? 'scoped plus compress' : 'scoped'),
  })
  assert.equal(installToolSurface({ tools }), dispose)
  const step = tools.getAll(mainAgent)
  const declared = step.find(({ name }) => name === 'delegate')
  for (const tool of step) assert.equal(tools.get(tool.name, mainAgent), tool)
  assert.equal(tools.get('edit', mainAgent), undefined)
  assert.equal(tools.registered('subagent', mainAgent), undefined)
  assert.equal(tools.get('delegate', resumedChild), undefined)
  assert.equal(tools.get('edit', childAgent), entries.get('edit'))
  assert.ok(declared.parameters.properties.readOnly)
  assert.equal(tools.get('compress', mainAgent), undefined)
  assert.notEqual(tools.get('compress', other), undefined)
  assert.ok(declared.description.endsWith(' scoped'))
  assert.ok(tools.get('delegate', other).description.endsWith('scoped plus compress'))
  assert.notEqual(tools.get('delegate', other), declared)
  assert.equal(tools.get('delegate', mainAgent), declared)
  assert.equal(tools.registered('delegate', mainAgent), entries.get('delegate'))
  extraAllowed = true
  const next = tools.get('delegate', mainAgent)
  assert.notEqual(next, declared)
  assert.ok(next.description.endsWith('scoped plus compress'))
  assert.ok(next.parameters.properties.readOnly)
  entries.set('delegate', { ...entries.get('delegate') })
  assert.notEqual(tools.get('delegate', mainAgent), next)
  entries.delete('delegate')
  assert.equal(tools.get('delegate', mainAgent), undefined)
  dispose()
  dispose()
  assert.equal(tools.registered, original)
  assert.equal(tools.registrations.getAll, list)
  assert.equal(tools.get('edit', mainAgent), entries.get('edit'))
})

test('PTC exposes only run_code while bindings follow live policy and the panel stays complete', () => {
  const { tools, entries } = registryTools()
  const sdk = tools.registrations
  tools.getAll = () => [{ name: 'run_code' }]
  let enabled = true
  const dispose = installToolSurface({ tools, allowed: ['delegate', 'read', 'ops_inspect_local_file'], enabled: () => enabled })
  const ctx = { tools, agents: { list: () => [mainAgent, childAgent] } }
  assert.deepEqual(namesOf(tools.getAll(mainAgent)), ['run_code'])
  assert.deepEqual(namesOf(sdk.getAll(mainAgent)), ['read', 'delegate'])
  entries.set('ops_inspect_local_file', { name: 'ops_inspect_local_file' })
  assert.deepEqual(namesOf(sdk.getAll(mainAgent)), ['delegate', 'ops_inspect_local_file'])
  assert.equal(sdk.get('read', mainAgent), undefined)
  assert.equal(sdk.get('worktree_manage', childAgent), undefined)
  assert.deepEqual(collectCatalog(ctx), [...entries.keys(), 'restricted'].sort())
  enabled = false
  assert.equal(sdk.get('delegate', mainAgent), undefined)
  assert.equal(sdk.get('edit', mainAgent), entries.get('edit'))
  dispose()
  assert.deepEqual(namesOf(sdk.getAll(mainAgent)), [...entries.keys()])
})

test('a plain registry restores both methods on failed installation or third-party wrapping', () => {
  const { tools } = registryTools()
  const registry = tools.registrations
  const original = registry.getAll
  const locked = { getAll: original }
  Object.defineProperty(locked, 'get', { value: registry.get })
  assert.throws(() => installToolSurface({ tools: locked }), TypeError)
  assert.equal(locked.getAll, original)
  const dispose = installToolSurface({ tools: registry, allowed: ['delegate'] })
  const masked = registry.getAll
  assert.deepEqual(namesOf(masked(mainAgent)), ['delegate'])
  const outer = (scope) => masked(scope)
  registry.getAll = outer
  dispose()
  assert.equal(registry.getAll, outer)
  assert.deepEqual(namesOf(outer(mainAgent)), HOST_SURFACE)
})

test('a lightweight getAll/get registry keeps get and getAll projection identity and live policy', () => {
  const tools = plainRegistry({ names: ['delegate', 'orchestrate', 'edit'] })
  let enabled = true
  const dispose = installToolSurface({
    tools,
    allowed: ['delegate', 'orchestrate', 'edit'],
    enabled: () => enabled,
    describeDelegate: () => 'delegate body',
    describeOrchestrate: () => 'orchestrate body',
  })
  const step = tools.getAll(mainAgent)
  assert.equal(step.length, 3)
  for (const entry of step) assert.equal(tools.get(entry.name, mainAgent), entry)
  assert.equal(tools.get('delegate', mainAgent), step[0])
  assert.equal(step[0], tools.getAll(mainAgent)[0], 'a new call keeps the same cached projection')
  enabled = false
  assert.equal(tools.get('delegate', mainAgent), undefined)
  assert.deepEqual(namesOf(tools.getAll(mainAgent)), ['edit'])
  assert.equal(tools.get('edit', mainAgent), tools.getAll(mainAgent)[0])
  dispose()
})

test('O1: registered() keeps the main run_code exception, whitelist gating and disabled-scope policy aligned with getAll', () => {
  const { tools, entries } = registryTools({ names: [...HOST_SURFACE, 'run_code'] })
  const rawRunCode = { name: 'run_code', description: 'PTC transport' }
  entries.set('run_code', rawRunCode)
  entries.set('team_task_create', { name: 'team_task_create', description: 'host Team creation' })
  let allowed = ['delegate', 'team_task_create']
  let enabled = true
  const dispose = installToolSurface({
    tools,
    allowed: () => allowed,
    enabled: () => enabled,
    shadow: [['run_code', 'ops_run_code']],
  })
  assert.equal(tools.registered('run_code', mainAgent), rawRunCode)
  assert.deepEqual(namesOf(tools.registrations.getAll(mainAgent)).sort(), ['delegate', 'run_code', 'team_task_create'])
  assert.equal(tools.registrations.get('run_code', mainAgent), rawRunCode)
  assert.equal(tools.registered('delegate', mainAgent), entries.get('delegate'))
  assert.equal(tools.registered('team_task_create', mainAgent), entries.get('team_task_create'))

  allowed = ['delegate']
  assert.equal(tools.registered('team_task_create', mainAgent), undefined)
  assert.equal(tools.registrations.get('team_task_create', mainAgent), undefined)
  assert.equal(namesOf(tools.registrations.getAll(mainAgent)).includes('team_task_create'), false)

  allowed = ['delegate', 'team_task_create']
  enabled = false
  assert.equal(tools.registered('delegate', mainAgent), undefined)
  assert.equal(tools.registered('run_code', mainAgent), rawRunCode)
  assert.equal(tools.registered('team_task_create', mainAgent), entries.get('team_task_create'))
  assert.equal(tools.registered('edit', mainAgent), entries.get('edit'))
  assert.equal(tools.registered('edit', childAgent), entries.get('edit'))
  assert.equal(tools.registered('worktree_manage', childAgent), undefined)
  assert.equal(tools.registrations.get('run_code', mainAgent), rawRunCode)
  dispose()
})

test('DSH 0.4.0 getRegistration() (prototype method) keeps registrations.get/getAll identity aligned for Native and PTC', () => {
  const entries = new Map([
    ['delegate', { name: 'delegate', description: 'raw delegate' }],
    ['orchestrate', { name: 'orchestrate', description: 'raw orchestrate' }],
    [DELEGATE_STATUS_TOOL_NAME, { name: DELEGATE_STATUS_TOOL_NAME, description: 'raw status' }],
    [WORKTREE_MANAGE_TOOL, { name: WORKTREE_MANAGE_TOOL, description: 'raw worktree' }],
    ['edit', { name: 'edit', description: 'raw edit' }],
  ])

  class Dsh040ToolsService {
    constructor() {
      this.registrations = {
        get: (name, scope) => this.getRegistration(name, scope),
        getAll: () => [...entries.values()],
      }
    }
    getRegistration(name) {
      return entries.get(name)
    }
    get(name, scope) {
      return this.registrations.get(name, scope)
    }
    getAll(scope) {
      return this.registrations.getAll(scope)
    }
  }

  const tools = new Dsh040ToolsService()
  const originalRootGet = tools.get
  let enabled = true
  const dispose = installToolSurface({
    tools,
    allowed: ['delegate', 'orchestrate', DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL],
    enabled: () => enabled,
    describeDelegate: () => 'projected delegate',
    describeOrchestrate: () => 'projected orchestrate',
    resolveSessionConfig: () => ({ childReusePolicy: 'reuse-first', delegateInheritContextEnabled: false }),
  })

  // Must not wrap ToolsService.prototype.get when getRegistration seam is present.
  assert.equal(Object.hasOwn(tools, 'get'), false)
  assert.equal(tools.get, originalRootGet)

  // Declared list and registrations.get must share strict object identity (ToolStep.declares & PTC binding).
  const declared = tools.registrations.getAll(mainAgent)
  assert.deepEqual(namesOf(declared), ['delegate', 'orchestrate', DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL])
  for (const entry of declared) {
    assert.equal(
      tools.registrations.get(entry.name, mainAgent),
      entry,
      `registrations.get(${entry.name}) must match registrations.getAll identity`,
    )
  }

  // Raw getRegistration keeps unprojected identity for guidanceText() and filters hidden names.
  assert.equal(tools.getRegistration('delegate', mainAgent), entries.get('delegate'))
  assert.equal(tools.getRegistration('orchestrate', mainAgent), entries.get('orchestrate'))
  assert.equal(tools.getRegistration(DELEGATE_STATUS_TOOL_NAME, mainAgent), entries.get(DELEGATE_STATUS_TOOL_NAME))
  assert.equal(tools.getRegistration(WORKTREE_MANAGE_TOOL, mainAgent), entries.get(WORKTREE_MANAGE_TOOL))
  assert.equal(tools.getRegistration('edit', mainAgent), undefined)
  assert.equal(tools.registrations.get('edit', mainAgent), undefined)

  // Child agent cannot see root-only or denied dispatch tools.
  assert.equal(tools.getRegistration('delegate', childAgent), undefined)
  assert.equal(tools.getRegistration(DELEGATE_STATUS_TOOL_NAME, childAgent), undefined)
  assert.equal(tools.getRegistration(WORKTREE_MANAGE_TOOL, childAgent), undefined)
  assert.equal(tools.getRegistration('edit', childAgent), entries.get('edit'))
  assert.equal(tools.registrations.get('edit', childAgent), entries.get('edit'))

  // Dispatch mode off hides orchestrator tools and exposes host tools.
  enabled = false
  assert.equal(tools.getRegistration('delegate', mainAgent), undefined)
  assert.equal(tools.registrations.get('delegate', mainAgent), undefined)
  assert.equal(tools.getRegistration('edit', mainAgent), entries.get('edit'))
  assert.equal(tools.registrations.get('edit', mainAgent), entries.get('edit'))

  // Dispose deletes the own shadow property so prototype.getRegistration and registrations restore cleanly.
  dispose()
  assert.equal(Object.hasOwn(tools, 'getRegistration'), false)
  assert.equal(tools.getRegistration, Dsh040ToolsService.prototype.getRegistration)
  assert.equal(tools.getRegistration('delegate', mainAgent), entries.get('delegate'))
  assert.equal(tools.registrations.get('delegate', mainAgent), entries.get('delegate'))
})

test('Issue #18: 200-tool registrations.get scan stays O(1) for non-projected tools and calls settings.describe() at most once', async () => {
  const { createHostLocaleResolver } = await import('../lib/locale.js')
  const entries = new Map([
    [DELEGATE_TOOL, { name: DELEGATE_TOOL, description: 'delegate' }],
    [ORCHESTRATE_TOOL, { name: ORCHESTRATE_TOOL, description: 'orchestrate' }],
    [DELEGATE_STATUS_TOOL_NAME, { name: DELEGATE_STATUS_TOOL_NAME, description: 'status' }],
    [WORKTREE_MANAGE_TOOL, { name: WORKTREE_MANAGE_TOOL, description: 'worktree' }],
  ])
  for (let i = 0; i < 200; i++) {
    const name = `mcp_tool_${i}`
    entries.set(name, { name, description: `tool ${i}` })
  }
  let getAllCalls = 0
  let describeCalls = 0
  const listeners = new Map()
  const hostCtx = {
    get(name) {
      if (name !== 'settings') return undefined
      return {
        describe() {
          describeCalls++
          return [{ ns: 'locale', value: { preference: 'zh-CN' } }]
        },
      }
    },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(handler)
      return () => listeners.get(event)?.delete(handler)
    },
  }
  const resolveLocale = createHostLocaleResolver(hostCtx)
  const registrations = {
    getAll() {
      getAllCalls++
      return [...entries.values()]
    },
    get(name) {
      return entries.get(name)
    },
  }
  const tools = {
    registrations,
    getRegistration(name) {
      return entries.get(name)
    },
  }

  let enabled = false
  const dispose = installToolSurface({
    tools,
    allowed: [DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL, 'mcp_tool_0'],
    enabled: () => enabled,
    disabledDeny: [DELEGATE_TOOL, ORCHESTRATE_TOOL],
    locale: resolveLocale,
    describeDelegate: () => 'delegate desc',
    describeOrchestrate: () => 'orchestrate desc',
  })

  // Closed mode: scanning all 200 non-projected tools + 2 projected tools must never call getAll()
  for (let i = 0; i < 200; i++) {
    const name = `mcp_tool_${i}`
    assert.equal(tools.registrations.get(name, mainAgent), entries.get(name))
  }
  assert.equal(getAllCalls, 0, 'closed non-projected gets do not scan getAll')
  assert.equal(describeCalls, 0, 'closed non-projected gets do not touch host locale')

  const closedStatus = tools.registrations.get(DELEGATE_STATUS_TOOL_NAME, mainAgent)
  const closedWorktree = tools.registrations.get(WORKTREE_MANAGE_TOOL, mainAgent)
  assert.equal(getAllCalls, 0, 'closed projected gets avoid full getAll scan')
  assert.equal(describeCalls, 1, 'settings.describe() is cached after first projected read')

  const closedAll = tools.registrations.getAll(mainAgent)
  assert.equal(closedAll.find((e) => e.name === DELEGATE_STATUS_TOOL_NAME), closedStatus)
  assert.equal(closedAll.find((e) => e.name === WORKTREE_MANAGE_TOOL), closedWorktree)
  assert.equal(describeCalls, 1, 'getAll reuses cached host locale')

  // Open mode: non-projected allowed tool & delegated child stay O(1), locale stays cached
  enabled = true
  const beforeOpenGetAll = getAllCalls
  assert.equal(tools.registrations.get('mcp_tool_0', mainAgent), entries.get('mcp_tool_0'))
  assert.equal(tools.registrations.get('mcp_tool_1', childAgent), entries.get('mcp_tool_1'))
  assert.equal(getAllCalls, beforeOpenGetAll, 'open non-projected and child gets stay O(1)')
  assert.ok(tools.registrations.get(DELEGATE_TOOL, mainAgent))
  assert.equal(describeCalls, 1, 'settings.describe() stays at 1 across closed + open scans')

  dispose()
  resolveLocale.dispose()
})

test('registrations.get O(1) fast path preserves inner plugin wrappers (e.g. rtree-bash swap/hide)', () => {
  const foregroundBash = { name: 'rtree-bash', mode: 'foreground' }
  const managedBash = { name: 'rtree-bash', mode: 'managed' }
  const nativeBash = { name: 'bash' }
  const entries = new Map([
    ['rtree-bash', foregroundBash],
    ['bash', nativeBash],
    [DELEGATE_STATUS_TOOL_NAME, { name: DELEGATE_STATUS_TOOL_NAME, description: 'status' }],
  ])
  let getAllCalls = 0
  const baseGet = (name) => entries.get(name)
  const baseGetAll = () => {
    getAllCalls++
    return [...entries.values()]
  }
  // Simulate a plugin like rtree-bash wrapping registrations.get/getAll before orchestrator mounts
  const registrations = {
    get(name) {
      if (name === 'bash') return undefined
      if (name === 'rtree-bash') return managedBash
      return baseGet(name)
    },
    getAll() {
      return baseGetAll().filter((t) => t.name !== 'bash').map((t) => (t === foregroundBash ? managedBash : t))
    },
  }
  const tools = {
    registrations,
    getRegistration(name) {
      return baseGet(name)
    },
  }
  const dispose = installToolSurface({
    tools,
    allowed: [DELEGATE_STATUS_TOOL_NAME, 'rtree-bash'],
    enabled: () => false,
    disabledDeny: [DELEGATE_TOOL, ORCHESTRATE_TOOL],
  })
  assert.equal(tools.registrations.get('rtree-bash', mainAgent), managedBash)
  assert.equal(tools.registrations.get('bash', mainAgent), undefined)
  assert.equal(getAllCalls, 0, 'preserves inner wrapper without triggering getAll')
  assert.equal(
    tools.registrations.get('rtree-bash', mainAgent),
    tools.registrations.getAll(mainAgent).find((t) => t.name === 'rtree-bash'),
  )
  dispose()
})
