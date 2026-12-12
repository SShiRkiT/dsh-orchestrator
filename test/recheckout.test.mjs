import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createWorktreeManager } from '../lib/worktree.js'
import { createPersistentWorktreeTool } from '../lib/worktree-tool.js'
import { createDispatchTimeline } from '../lib/timeline.js'
import { createStateStore } from '../lib/state-store.js'
import { createWriteLeases } from '../lib/write-lease.js'
import { normalizeScope } from '../lib/write-scope.js'

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

function realCheckout(dir, worktrees, parentId, childId) {
  git(dir, 'init', '--initial-branch=main')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'user.email', 'test@example.invalid')
  git(dir, 'commit', '--allow-empty', '-m', 'initial')
  const { worktree } = worktrees.create({ sourceCwd: dir, workspaceRoot: dir, parentId, childId })
  fs.writeFileSync(path.join(worktree.execCwd, 'task'), 'one')
  git(worktree.execCwd, 'add', 'task')
  git(worktree.execCwd, 'commit', '-m', 'first')
  worktrees.markReadyForReview(worktree.id)
  const { worktree: old, ok } = worktrees.merge(worktree.id, { deleteAfterMerge: false })
  assert.equal(ok, true)
  git(dir, 'commit', '--allow-empty', '-m', 'latest')
  return old
}

function mockCheckout(dir, worktrees, parentId, childId) {
  const add = (id, state, owner) => {
    const cwd = path.join(dir, '.dsh-orchestrator', 'worktrees', id)
    fs.mkdirSync(cwd, { recursive: true })
    worktrees.hydrateRecords([{ id, state, parentId, childId: owner, sourceCwd: dir, subPath: '',
      repoRoot: dir, worktreePath: cwd, execCwd: cwd, branch: `dsh-wt/${id}`, baseCommit: 'a'.repeat(40),
      mergeCommit: owner ? 'b'.repeat(40) : null }])
    return worktrees.get(id)
  }
  const old = add('wt-old', 'merged', childId)
  worktrees.create = () => ({ ok: true, worktree: add('wt-new', 'active', null) })
  worktrees.probeGitRepo = (cwd) => ({ repoRoot: cwd, headBranch: 'dsh-wt/wt-new', headCommit: 'a'.repeat(40) })
  return old
}

async function fixture(t, checkout = realCheckout) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recheckout-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const worktrees = createWorktreeManager()
  const parentId = 'root'
  const childId = 'child'
  const old = checkout(dir, worktrees, parentId, childId)
  const stateStore = createStateStore()
  await stateStore.open()
  t.after(() => stateStore.close())
  await stateStore.putWorktree(worktrees.exportRecords()[0])
  const row = { parentId, childId, worktreeId: old.id, cwd: old.execCwd, writeScope: ['task'],
    pendingNextTurn: { readOnly: false, writeScope: ['next'] }, dispatchState: 'ended', leaseState: 'released' }
  await stateStore.putDelegate(row)
  const timeline = createDispatchTimeline()
  timeline.hydrateEntries([{ ...row, worktree: old }])
  const parent = { id: parentId, session: { cwd: dir } }
  const live = { id: childId, status: 'idle', phase: { kind: 'idle' }, session: { cwd: old.execCwd } }
  const service = { get: (session) => session.cwd, set: async (agent, cwd) => (agent.session.cwd = cwd) }
  const ctx = { agents: { get: () => live }, workingDirectory: service }
  const config = { childReusePolicy: 'adaptive' }
  const pendingEdits = new Set()
  const writes = new Map()
  const writeLeases = createWriteLeases()
  const context = {
    ctx, writes, pendingEdits, settlingChildren: new Set(), writeLeases,
    sessionTools: { resolveSessionConfig: () => config }, wakeupRefusal: (id) => pendingEdits.has(id),
    wakeIdentity: (id, record) => ({ childId: id, runId: record.runId }),
    inspectChild: async () => ({ presence: 'live-idle', running: false }),
    hydrateWrite: (saved) => writes.set(childId, { ...saved, worktree: worktrees.get(saved.worktreeId) }),
    persistDelegate: (id, record, patch) => stateStore.putDelegate({ ...row, ...patch }),
    nextTurnSettings(record) {
      const { writeScope } = record.pendingNextTurn ?? record
      const normalized = normalizeScope(writeScope, record.cwd)
      if (!normalized.ok || normalized.outsideWorkspace.length) throw new Error('outside')
      return { entries: normalized.entries, readOnly: false, writeScope }
    },
  }
  const tool = createPersistentWorktreeTool({ worktrees, stateStore, timeline, recheckoutContext: context,
    persist: async (op) => assert.equal(await op, true), assertActive() {}, isRootAgent: () => true,
    isWakePending: context.wakeupRefusal })
  const run = async (args = { childId, action: 'recheckout' }) => (await tool.execute(args, { agent: parent })).details
  return { worktrees, stateStore, timeline, config, live, ctx, parent, context, service, old, dir, run }
}

test('recheckout uses latest HEAD, retains delivery history and restores one binding', async (t) => {
  const { run, worktrees, old, stateStore, timeline, live, dir, context } = await fixture(t)
  const result = await run()
  assert.equal(result.ok, true, JSON.stringify(result))
  const tree = result.worktree
  assert.notEqual(tree.id, old.id)
  assert.notEqual(tree.execCwd, old.execCwd)
  assert.equal(tree.baseCommit, git(dir, 'rev-parse', 'HEAD'))
  assert.equal(tree.state, 'ready_for_review')
  assert.equal(live.session.cwd, tree.execCwd)
  assert.equal(timeline.get('root', 'child').worktree.id, tree.id)
  assert.equal(stateStore.getDelegate('child').cwd, tree.execCwd)
  assert.deepEqual(stateStore.getDelegate('child').pendingNextTurn.writeScope, ['next'])
  assert.equal(context.writeLeases.exportLeases().length, 0)
  assert.equal((await run()).ok, false)
  assert.equal((await run({ action: 'discard', worktreeId: old.id })).ok, true)
  assert.equal(worktrees.get(old.id).priorChildId, 'child')
  assert.equal(worktrees.get(old.id).mergeCommit, old.mergeCommit)
  assert.deepEqual(worktrees.get(old.id).childIds, [])
  assert.equal(worktrees.getByChild('child').id, tree.id)
  const restored = createWorktreeManager()
  assert.equal(restored.hydrateRecords(stateStore.listWorktrees().reverse()).skipped, 0)
  assert.equal(restored.getByWorktreeOrChild('child').id, tree.id)
  assert.equal(restored.isChildLocked('child').locked, false)
  assert.equal(restored.reopenForRetry(tree.id).state, 'active')
})

test('cold, independent, missing service, wrong root, pending and stale scope refuse', async (t) => {
  const { ctx, run, worktrees, old, live, config, service, parent, context, stateStore } = await fixture(t)
  ctx.agents.get = () => undefined
  assert.equal((await run()).code, 'child-not-live')
  ctx.agents.get = () => live
  config.childReusePolicy = 'independent'
  assert.equal((await run()).ok, false)
  config.childReusePolicy = 'adaptive'
  ctx.workingDirectory = undefined
  assert.equal((await run()).code, 'recheckout-unavailable')
  ctx.workingDirectory = service
  const root = parent.session.cwd
  parent.session.cwd = old.execCwd
  assert.equal((await run()).ok, false)
  parent.session.cwd = root
  context.pendingEdits.add('child')
  assert.equal((await run()).code, 'worktree-active')
  context.pendingEdits.clear()
  assert.equal(worktrees.list().length, 1)
  await stateStore.putDelegate({ ...stateStore.getDelegate('child'), pendingNextTurn: {
    writeScope: [path.join(old.execCwd, 'obsolete')], readOnly: false,
  } })
  assert.match((await run()).message, /outside/)
  assert.equal(worktrees.list({ includeClosed: false }).length, 0)
  assert.equal(worktrees.isChildLocked('child').locked, true)
})

test('concurrent switch and discard refuse; failed set only removes untouched tree', async (t) => {
  const { run, old, worktrees, service } = await fixture(t)
  service.set = async () => { throw new Error('denied') }
  const pending = run()
  assert.equal((await run()).code, 'worktree-active')
  assert.equal((await pending).ok, false)
  assert.equal(worktrees.list({ includeClosed: false }).length, 0)
  service.set = async (_, cwd) => {
    assert.equal((await run({ action: 'discard', worktreeId: old.id, force: true })).code, 'worktree-active')
    fs.writeFileSync(path.join(cwd, 'keep'), 'important')
    throw new Error('refused')
  }
  assert.equal((await run()).ok, false)
  const [retained] = worktrees.list({ includeClosed: false })
  assert.equal(fs.readFileSync(path.join(retained.execCwd, 'keep'), 'utf8'), 'important')
  assert.equal(worktrees.getByChild('child').id, old.id)
})

test('mock switch replaces the only binding and timeline without a wake', async (t) => {
  const { run, worktrees, stateStore, timeline, context, live } = await fixture(t, mockCheckout)
  const result = await run()
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(worktrees.getByChild('child').id, 'wt-new')
  assert.equal(timeline.get('root', 'child').worktree.id, 'wt-new')
  assert.equal(stateStore.getDelegate('child').cwd, live.session.cwd)
  assert.equal(context.pendingEdits.size, 0)
  assert.equal((await run()).ok, false)
  const restored = createWorktreeManager()
  assert.equal(restored.hydrateRecords(stateStore.listWorktrees()).skipped, 0)
  assert.equal(restored.getByChild('child').id, 'wt-new')
  assert.equal(restored.get('wt-old').priorChildId, 'child')
})

test('mock switch accepts a removed merged checkout but rejects maintenance and paths', async (t) => {
  const { run, old, live, dir } = await fixture(t, mockCheckout)
  assert.equal(old.execCwd, path.join(dir, '.dsh-orchestrator', 'worktrees', 'wt-old'))
  fs.rmdirSync(old.execCwd)
  await assert.rejects(run({ action: 'recheckout', childId: 'child', cwd: dir }), /不接受路径/)
  live.phase.kind = 'maintenance'
  assert.equal((await run()).ok, false)
  live.phase.kind = 'idle'
  assert.equal((await run()).ok, true)
  assert.equal(fs.existsSync(old.execCwd), false)
})

test('mock idle archive refuses before creating a new checkout', async (t) => {
  const { run, context, worktrees } = await fixture(t, mockCheckout)
  context.isArchived = () => true
  assert.match((await run()).message, /delegate-archived/)
  assert.equal(worktrees.list().length, 1)
})

test('mock false session flush keeps old binding locked', async (t) => {
  const { run, ctx, live, worktrees, old, stateStore } = await fixture(t, mockCheckout)
  ctx.sessions = { flush(session) { assert.equal(session, live.session); return false } }
  assert.match((await run()).message, /未确认工作目录持久化/)
  assert.equal(worktrees.isChildLocked('child').locked, true)
  assert.equal(stateStore.getDelegate('child').worktreeId, old.id)
})

test('mock switch refuses a host race after set', async (t) => {
  const { run, worktrees, service, live } = await fixture(t, mockCheckout)
  service.set = async (_, cwd) => {
    live.status = 'running'
    live.session.cwd = cwd
    return cwd
  }
  assert.equal((await run()).ok, false)
  assert.equal(worktrees.isChildLocked('child').locked, true)
})

test('mock hydration failure relocks in-memory and durable bindings', async (t) => {
  const { run, worktrees, stateStore, context } = await fixture(t, mockCheckout)
  context.hydrateWrite = () => { throw new Error('hydrate failed') }
  assert.match((await run()).message, /hydrate failed/)
  assert.equal(worktrees.isChildLocked('child').locked, true)
  assert.equal(stateStore.getWorktree('wt-new').locked, true)
})

test('mock failed delegate persistence keeps both live and restored bindings closed', async (t) => {
  const { run, worktrees, stateStore, context } = await fixture(t, mockCheckout)
  context.persistDelegate = async () => { throw new Error('write failed') }
  const result = await run()
  assert.match(result.message, /write failed/)
  assert.equal(worktrees.isChildLocked('child').locked, true)
  const restored = createWorktreeManager()
  restored.hydrateRecords(stateStore.listWorktrees())
  assert.equal(restored.isChildLocked('child').locked, true)
})
