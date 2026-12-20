import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveLiveCwd } from '../lib/cwd-policy.js'
import { claimWriteScope, dispatchCwd } from '../lib/write-scope-tool.js'

test('resolveLiveCwd、dispatchCwd 与 claimWriteScope 优先使用实时工作目录', () => {
  const session = { header: { cwd: 'C:/stale-header' }, cwd: 'C:/stale-session' }
  let seenSession
  const liveService = {
    get(value) {
      seenSession = value
      return '  C:/live-tool  '
    },
  }
  const staleExec = {
    cwd: 'C:/exec-cwd',
    agent: { cwd: 'C:/agent-cwd', session },
  }
  assert.equal(resolveLiveCwd(staleExec, liveService), 'C:/live-tool')
  assert.equal(seenSession, session)
  assert.equal(resolveLiveCwd(staleExec, () => ' C:/live-function '), 'C:/live-function')
  const execService = {
    ...staleExec,
    workingDirectory: { get: (value) => value === session ? ' C:/exec-service ' : undefined },
  }
  assert.equal(resolveLiveCwd(execService), 'C:/exec-service')
  assert.equal(resolveLiveCwd(execService, { get: () => '   ' }), 'C:/exec-service')
  assert.equal(resolveLiveCwd({ cwd: ' C:/only-exec ' }), 'C:/only-exec')
  assert.equal(resolveLiveCwd({ agent: { cwd: ' C:/only-agent ' } }), 'C:/only-agent')
  assert.equal(resolveLiveCwd({ agent: { session: { header: { cwd: ' C:/only-header ' } } } }),
    'C:/only-header')
  assert.equal(resolveLiveCwd({ agent: { session: { cwd: ' C:/only-session ' } } }),
    'C:/only-session')
  assert.equal(resolveLiveCwd({}, { get: () => ' ' }), undefined)

  assert.equal(dispatchCwd({}, staleExec, liveService), 'C:/live-tool')
  assert.equal(dispatchCwd({ cwd: 'Child' }, staleExec, liveService), 'C:/live-tool/Child')
  assert.equal(dispatchCwd({ cwd: 'C:/absolute' }, staleExec, liveService), 'C:/absolute')
  assert.equal(dispatchCwd({}, execService), 'C:/exec-service')

  let acquired
  const leases = {
    acquire(input) {
      acquired = input
      return { ok: true, lease: { leaseId: 'lease-1', scope: input.entries.map((entry) => entry.path) } }
    },
  }
  const claim = claimWriteScope({
    args: { writeScope: ['src/a.js'] },
    exec: staleExec,
    parent: { id: 'parent' },
    leases,
    childId: 'child',
    resolveWorkingDirectory: liveService,
  })
  assert.equal(claim.leaseId, 'lease-1')
  assert.equal(acquired.entries[0].path, 'C:/live-tool/src/a.js')
  assert.deepEqual(claim.scope, ['C:/live-tool/src/a.js'])
})
