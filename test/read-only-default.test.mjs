import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  READ_ONLY_DISABLED, READ_ONLY_NOTICE, createDelegateTool, dispatchWriteParameters,
} from '../lib/delegate.js'
import { createOrchestrateTool } from '../lib/orchestrate.js'
import { createBatchResults } from '../lib/batch-results.js'
import { mainAgentRule } from '../lib/rules.js'
import { createSessionTools } from '../lib/session-tools.js'
import { installToolSurface } from '../lib/tool-surface.js'
import { createWriteLeases } from '../lib/write-lease.js'

/** Mutable plain/volatile plugin fields; readOnlyEnabled is deliberately absent unless a case sets it. */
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

test('B1 delegate: explicit global or session false keeps readOnly disabled and rejects it', async (t) => {
  const cwd = workspace(t)
  for (const options of [
    { config: { readOnlyEnabled: false } },
    { config: { readOnlyEnabled: true }, resolveSessionConfig: () => ({ enabled: true, readOnlyEnabled: false }) },
  ]) {
    const h = delegateHarness(t, options)
    await assert.rejects(
      () => h.tool.execute({ description: 'audit', prompt: 'x', readOnly: true }, delegateExec(cwd)),
      (error) => error?.code === 'write-scope-invalid' && /readOnlyEnabled/.test(error.message) &&
        /开启/.test(error.message) && !/isolation:\s*"shared"/.test(error.message) && !/请使用.*shared/i.test(error.message),
    )
    assert.equal(h.starts.length, 0)
    assert.equal(h.leases.size, 0)
    assert.equal(h.creates(), 0)
  }
  const sessionOn = delegateHarness(t, {
    config: { readOnlyEnabled: false },
    resolveSessionConfig: () => ({ enabled: true, readOnlyEnabled: true }),
  })
  const value = await sessionOn.tool.execute({ description: 'audit', prompt: 'x', readOnly: true }, delegateExec(cwd))
  assert.equal(value.readOnly, true)
  assert.equal(sessionOn.leases.size, 0)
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

test('B1 orchestrate: readOnly conflicts, write declarations and explicit off remain enforced', async (t) => {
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
    const off = orchestrateHarness(t, options)
    await assert.rejects(
      () => off.tool.execute({ ...batch, readOnly: true }, orchestrateExec()),
      (error) => error?.code === 'write-scope-invalid' && /readOnlyEnabled/.test(error.message) && /开启/.test(error.message) &&
        !/isolation:\s*"shared"/.test(error.message),
    )
    assert.equal(off.starts.length, 0)
    assert.equal(off.leases.size, 0)
    assert.equal(off.creates(), 0)
  }
})

test('B1 guidance: enabled text asks for explicit readOnly true and disabled text points to the setting', () => {
  const enabledRule = mainAgentRule(['delegate', 'orchestrate'])
  assert.match(enabledRule, explicitReadOnly)
  assert.doesNotMatch(enabledRule, oldSharedAdvice)
  for (const batchMode of [false, true]) {
    const enabled = dispatchWriteParameters({ batch: batchMode })
    assert.match(enabled.writeScope.description, /写任务必填/)
    assert.match(enabledRule, /明确禁止写入.*无租约.*不建树.*无物理只读保护.*强制 worktree 互斥/)
    assert.deepEqual(enabled.readOnly, { type: 'boolean', default: false })
    for (const field of Object.values(enabled)) assert.doesNotMatch(field.description ?? '', explicitReadOnly)
    const disabled = dispatchWriteParameters({ batch: batchMode, readOnlyEnabled: false })
    assert.equal(Object.hasOwn(disabled, 'readOnly'), false)
    assert.match(disabled.writeScope.description, /^写任务必填/)
    assert.doesNotMatch(disabled.writeScope.description, /readOnlyEnabled/)
    assert.doesNotMatch(disabled.writeScope.description, oldSharedAdvice)
    assert.doesNotMatch(disabled.isolation.description, /isolation:\s*"shared"|只读调研/i)
  }
  const disabledRule = mainAgentRule(['delegate', 'orchestrate'], { readOnlyEnabled: false })
  assert.match(disabledRule, /readOnlyEnabled/)
  assert.match(disabledRule, /开启/)
  assert.doesNotMatch(disabledRule, /isolation:\s*"shared"|只读调研[^。]*isolation/i)
  assert.match(READ_ONLY_DISABLED, /readOnlyEnabled/)
  assert.match(READ_ONLY_DISABLED, /开启/)
  assert.doesNotMatch(READ_ONLY_DISABLED, /isolation:\s*"shared"|请使用.*shared/i)
})

test('B1 projection: default session policy exposes both tools and PTC references ignore peer consultation', () => {
  const session = createSessionTools({})
  const policy = { ...session.resolveSessionConfig('main-root') }
  assert.equal(policy.readOnlyEnabled, true, 'session defaults to read-only declarations on')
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
  const off = snapshot()
  for (const name of ['delegate', 'orchestrate']) {
    const definition = off.get(name)
    assert.notEqual(definition, second.get(name), `${name} rotates when read-only declarations actually change`)
    assert.equal(Object.hasOwn(propsOf(definition), 'readOnly'), false, `${name} hides readOnly when disabled`)
    assert.doesNotMatch(propsOf(definition).writeScope.description, /readOnlyEnabled/)
    assert.doesNotMatch(propsOf(definition).writeScope.description, oldSharedAdvice)
  }
  assert.match(off.get('delegate').description, /readOnlyEnabled/)
  assert.doesNotMatch(off.get('delegate').description, /isolation:\s*"shared"/)

  policy.peerReadOnlyConsultEnabled = false
  const offAgain = snapshot()
  for (const name of ['delegate', 'orchestrate']) {
    assert.equal(offAgain.get(name), off.get(name), `${name} explicit-off reference ignores peer consultation too`)
    assert.equal(Object.hasOwn(propsOf(offAgain.get(name)), 'readOnly'), false)
  }
  dispose()
})
