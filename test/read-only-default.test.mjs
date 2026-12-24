import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  READ_ONLY_NOTICE, createDelegateTool, dispatchWriteParameters,
} from '../lib/delegate.js'
import { createOrchestrateTool } from '../lib/orchestrate.js'
import { createBatchResults } from '../lib/batch-results.js'
import { mainAgentRule } from '../lib/rules.js'
import { createSessionTools } from '../lib/session-tools.js'
import { installToolSurface } from '../lib/tool-surface.js'
import { createWriteLeases } from '../lib/write-lease.js'

/** Mutable plain/volatile plugin fields; legacy readOnlyEnabled entries only verify the retired key is ignored. */
const pluginCfg = (extra = {}) => ({
  workerReasoningEffort: { get: () => '' },
  ...extra,
})

const propsOf = (definition) => definition.parameters.properties ?? definition.parameters
const explicitReadOnly = /显式传 readOnly:\s*true/
const oldSharedAdvice = /只读调研[^。]*isolation: "shared"|只读调研请使用 shared/i

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b1-read-only-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return fs.realpathSync.native(dir)
}

function delegateHarness(t, { config = {}, resolveSessionConfig, isWorktreeEnabled = () => true } = {}) {
  const starts = []
  const leases = createWriteLeases()
  let creates = 0
  const tool = createDelegateTool({
    defineTool: (definition) => definition,
    subagents: {
      resolveMaxDepth: () => 2,
      async startActivation(spec) { starts.push(spec); return { childId: `child-${starts.length}` } },
    },
    config: pluginCfg(config),
    leases,
    resolveSessionConfig,
    isWorktreeEnabled,
    worktrees: { create() { creates += 1; return { ok: false, code: 'not-git-repo' } } },
  })
  return { tool, starts, leases, creates: () => creates }
}

const delegateExec = (cwd) => ({ agent: { id: 'main-root', cwd }, signal: new AbortController().signal })

function orchestrateHarness(t, { config = {}, resolveSessionConfig, isWorktreeEnabled = () => true } = {}) {
  const starts = []
  const leases = createWriteLeases()
  let creates = 0
  const subagents = {
    resolveMaxDepth: () => 2,
    async startActivation(spec) {
      starts.push(spec)
      return {
        childId: `child-${starts.length}`,
        result: Promise.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }),
      }
    },
  }
  const tool = createOrchestrateTool({
    defineTool: (definition) => definition,
    subagents,
    config: pluginCfg(config),
    leases,
    results: createBatchResults(),
    resolveSessionConfig,
    isWorktreeEnabled,
    worktrees: { create() { creates += 1; return { ok: false, code: 'not-git-repo' } } },
  })
  return { tool, starts, leases, creates: () => creates }
}

const batch = { items: [1], stages: [{ name: 'audit', prompt: 'report findings only' }] }
const orchestrateExec = (cwd) => ({
  agent: { id: 'main-root', ...(cwd && { cwd }) }, signal: new AbortController().signal,
})

test('B1 delegate: default explicit readOnly true needs no write scope, lease or worktree', async (t) => {
  const cwd = workspace(t)
  const h = delegateHarness(t)
  for (const scope of [undefined, []]) {
    const args = { description: 'audit', prompt: 'read files only', readOnly: true, ...(scope && { writeScope: scope }) }
    const value = await h.tool.execute(args, delegateExec(cwd))
    assert.equal(value.kind, 'activation')
    assert.equal(value.readOnly, true)
    assert.equal(Object.hasOwn(value, 'writeScope'), false)
    assert.equal(Object.hasOwn(value, 'worktree'), false)
  }
  assert.equal(h.starts.length, 2)
  for (const spec of h.starts) {
    assert.match(JSON.stringify(spec.prompt), new RegExp(READ_ONLY_NOTICE))
  }
  assert.equal(h.leases.size, 0, 'read-only dispatch never reserves a write lease')
  assert.equal(h.creates(), 0, 'read-only dispatch never creates a worktree')
})

test('B1 delegate: readOnly true conflicts with a non-empty write scope and forced worktree', async (t) => {
  const cwd = workspace(t)
  const h = delegateHarness(t)
  await assert.rejects(
    () => h.tool.execute({ description: 'audit', prompt: 'x', readOnly: true, writeScope: ['src/a.js'] }, delegateExec(cwd)),
    (error) => error?.code === 'write-scope-invalid' && /互斥/.test(error.message),
  )
  await assert.rejects(
    () => h.tool.execute({ description: 'audit', prompt: 'x', readOnly: true, isolation: 'worktree' }, delegateExec(cwd)),
    (error) => error?.code === 'isolation-invalid',
  )
  assert.equal(h.starts.length, 0)
  assert.equal(h.leases.size, 0)
  assert.equal(h.creates(), 0)
})

test('B1 delegate: default on never weakens write declarations or turns shared writes read-only', async (t) => {
  const cwd = workspace(t)
  const h = delegateHarness(t, { isWorktreeEnabled: () => false })
  for (const [args, code] of [
    [{ description: 'edit', prompt: 'x' }, 'write-scope-missing'],
    [{ description: 'edit', prompt: 'x', writeScope: null }, 'write-scope-missing'],
    [{ description: 'edit', prompt: 'x', writeScope: [] }, 'write-scope-invalid'],
    [{ description: 'edit', prompt: 'x', readOnly: false }, 'write-scope-missing'],
    [{ description: 'edit', prompt: 'x', isolation: 'shared' }, 'write-scope-missing'],
  ]) {
    await assert.rejects(() => h.tool.execute(args, delegateExec(cwd)), (error) => error?.code === code, JSON.stringify(args))
  }
  assert.equal(h.starts.length, 0)
  assert.equal(h.leases.size, 0)
  const written = await h.tool.execute({ description: 'edit', prompt: 'write', writeScope: ['src/a.js'] }, delegateExec(cwd))
  assert.equal(typeof written.writeScope.leaseId, 'string')
  assert.equal(Object.hasOwn(written, 'readOnly'), false)
  assert.equal(h.leases.size, 1)
  assert.equal(h.starts.length, 1)
})

test('delegate: legacy readOnlyEnabled false in plugin config or session state is ignored and readOnly stays enabled', async (t) => {
  const cwd = workspace(t)
  for (const options of [
    { config: { readOnlyEnabled: false } },
    { config: { readOnlyEnabled: true }, resolveSessionConfig: () => ({ enabled: true, readOnlyEnabled: false }) },
  ]) {
    const h = delegateHarness(t, options)
    const value = await h.tool.execute({ description: 'audit', prompt: 'x', readOnly: true }, delegateExec(cwd))
    assert.equal(value.readOnly, true)
    assert.equal(Object.hasOwn(value, 'worktree'), false)
    assert.equal(h.starts.length, 1)
    assert.equal(h.leases.size, 0)
    assert.equal(h.creates(), 0)
  }
  const writeRequired = delegateHarness(t, { config: { readOnlyEnabled: false } })
  await assert.rejects(
    () => writeRequired.tool.execute({ description: 'edit', prompt: 'x', readOnly: false }, delegateExec(cwd)),
    (error) => error?.code === 'write-scope-missing',
  )
  assert.equal(writeRequired.starts.length, 0)
})

test('B1 orchestrate: default explicit readOnly true needs no write scope, lease or worktree', async (t) => {
  const h = orchestrateHarness(t)
  for (const scope of [undefined, []]) {
    const value = await h.tool.execute({ ...batch, readOnly: true, ...(scope && { writeScope: scope }) }, orchestrateExec())
    assert.equal(value.agentsStarted, 1)
    assert.ok(value.results[0], 'the read-only item completes')
  }
  assert.equal(h.starts.length, 2)
  for (const spec of h.starts) assert.ok(JSON.stringify(spec.prompt).includes(READ_ONLY_NOTICE))
  assert.equal(h.leases.size, 0)
  assert.equal(h.creates(), 0)
})

test('B1 orchestrate: readOnly conflicts and write declarations remain enforced while legacy readOnlyEnabled is ignored', async (t) => {
  const on = orchestrateHarness(t)
  await assert.rejects(
    () => on.tool.execute({ ...batch, readOnly: true, writeScope: ['src/a.js'] }, orchestrateExec()),
    (error) => error?.code === 'write-scope-invalid' && /互斥/.test(error.message),
  )
  for (const [args, code] of [
    [batch, 'write-scope-missing'],
    [{ ...batch, writeScope: [] }, 'write-scope-invalid'],
    [{ ...batch, isolation: 'shared' }, 'write-scope-missing'],
  ]) {
    await assert.rejects(() => on.tool.execute(args, orchestrateExec()), (error) => error?.code === code, JSON.stringify(args))
  }
  assert.equal(on.starts.length, 0)
  assert.equal(on.leases.size, 0)
  assert.equal(on.creates(), 0)

  const cwd = workspace(t)
  const sharedWrite = orchestrateHarness(t, { isWorktreeEnabled: () => false })
  const written = await sharedWrite.tool.execute({ ...batch, writeScope: ['src/a.js'] }, orchestrateExec(cwd))
  assert.ok(written.results[0])
  assert.equal(sharedWrite.starts.length, 1)
  assert.match(JSON.stringify(written), /agentsStarted/)

  for (const options of [
    { config: { readOnlyEnabled: false } },
    { config: { readOnlyEnabled: true }, resolveSessionConfig: () => ({ enabled: true, readOnlyEnabled: false }) },
  ]) {
    const legacyOff = orchestrateHarness(t, options)
    const value = await legacyOff.tool.execute({ ...batch, readOnly: true }, orchestrateExec())
    assert.equal(value.agentsStarted, 1)
    assert.equal(legacyOff.starts.length, 1)
    assert.equal(legacyOff.leases.size, 0)
    assert.equal(legacyOff.creates(), 0)
  }
})

test('B1 guidance: rule and parameters always describe explicit readOnly true and never mention readOnlyEnabled', () => {
  const enabledRule = mainAgentRule(['delegate', 'orchestrate'])
  assert.match(enabledRule, explicitReadOnly)
  assert.doesNotMatch(enabledRule, oldSharedAdvice)
  assert.doesNotMatch(enabledRule, /readOnlyEnabled/)
  for (const batchMode of [false, true]) {
    const enabled = dispatchWriteParameters({ batch: batchMode })
    assert.match(enabled.writeScope.description, /写任务必填/)
    assert.match(enabledRule, /明确禁止写入.*无租约.*不建树.*无物理只读保护.*强制 worktree 互斥/)
    assert.deepEqual(enabled.readOnly, { type: 'boolean', default: false })
    for (const field of Object.values(enabled)) assert.doesNotMatch(field.description ?? '', explicitReadOnly)
    assert.deepEqual(dispatchWriteParameters({ batch: batchMode, readOnlyEnabled: false }), enabled)
  }
  assert.equal(mainAgentRule(['delegate', 'orchestrate'], { readOnlyEnabled: false }), enabledRule)
})

test('B1 projection: default session policy exposes both tools and PTC references ignore peer consultation', () => {
  const session = createSessionTools({})
  const policy = { ...session.resolveSessionConfig('main-root') }
  assert.equal(Object.hasOwn(policy, 'readOnlyEnabled'), false, 'session config no longer carries readOnlyEnabled')
  assert.equal(Object.hasOwn(session.resolveSessionConfig('main-root'), 'readOnlyEnabled'), false)
  assert.equal(policy.peerReadOnlyConsultEnabled, false, 'peer consultation stays an independent opt-in')
  const delegate = createDelegateTool({
    defineTool: (definition) => definition, subagents: {}, config: pluginCfg(), leases: createWriteLeases(),
  })
  const orchestrate = createOrchestrateTool({
    defineTool: (definition) => definition, subagents: {}, config: pluginCfg(), leases: createWriteLeases(), results: createBatchResults(),
  })
  const entries = new Map([['delegate', delegate], ['orchestrate', orchestrate]])
  const tools = { getAll: () => [...entries.values()], get: (name) => entries.get(name) }
  const dispose = installToolSurface({
    tools,
    allowed: ['delegate', 'orchestrate'],
    resolveSessionConfig: () => policy,
    describeDelegate: delegate.describeFor,
    describeOrchestrate: orchestrate.describeFor,
  })
  const scope = { id: 'main-root' }
  const snapshot = () => new Map(tools.getAll(scope).map((definition) => [definition.name, definition]))
  const first = snapshot()
  for (const name of ['delegate', 'orchestrate']) {
    const definition = first.get(name)
    assert.ok(Object.hasOwn(propsOf(definition), 'readOnly'), `${name} exposes readOnly by default`)
    assert.doesNotMatch(propsOf(definition).writeScope.description, explicitReadOnly)
    assert.equal(tools.get(name, scope), definition, `${name} get shares the PTC declaration reference`)
  }
  assert.match(first.get('delegate').description, explicitReadOnly)
  assert.doesNotMatch(first.get('delegate').description, oldSharedAdvice)

  policy.peerReadOnlyConsultEnabled = true
  const second = snapshot()
  for (const name of ['delegate', 'orchestrate']) {
    assert.equal(second.get(name), first.get(name), `${name} keeps the strict reference when only peer consultation changes`)
    assert.equal(tools.get(name, scope), first.get(name), `${name} PTC binding stays current`)
    assert.ok(Object.hasOwn(propsOf(second.get(name)), 'readOnly'), `${name} stays readable without peer consultation`)
  }
  assert.equal(second.get('delegate').description, first.get('delegate').description)

  policy.readOnlyEnabled = false
  const afterLegacyKey = snapshot()
  policy.peerReadOnlyConsultEnabled = false
  const afterPeerToggle = snapshot()
  for (const name of ['delegate', 'orchestrate']) {
    assert.equal(afterLegacyKey.get(name), second.get(name), `${name} ignores retired policy readOnlyEnabled`)
    assert.equal(afterPeerToggle.get(name), first.get(name), `${name} keeps stable reference across peer toggles`)
    assert.ok(Object.hasOwn(propsOf(afterLegacyKey.get(name)), 'readOnly'), `${name} always keeps readOnly in schema`)
    assert.doesNotMatch(afterLegacyKey.get(name).description, /readOnlyEnabled/)
  }
  dispose()
})
