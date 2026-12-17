import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { checkCollaborationWrite } from '../lib/collaboration.js'
import { createWriteLeases } from '../lib/write-lease.js'

function harness() {
  const cwd = process.cwd()
  const tree = { id: 'wt', repoRoot: cwd, worktreePath: path.join(cwd, 'wt') }
  const worktrees = { list: () => [tree] }
  const writeLeases = createWriteLeases()
  const warnings = []
  function check(name, args) {
    return checkCollaborationWrite({ name, arguments: args, agent: { cwd } }, {
      worktrees, writeLeases, warn: (message) => warnings.push(message),
    })
  }
  return { check, cwd, tree, writeLeases, warnings }
}

test('file tools respect shared leases and omit shell inference', () => {
  const { check, cwd, writeLeases } = harness()
  const claim = writeLeases.acquire({ parentId: 'root', childId: 'child', scope: ['locked/'], cwd })
  assert.equal(claim.ok, true)
  for (const name of ['edit', 'write', 'ops_write_file', 'ops_edit_file']) {
    assert.match(check(name, { file_path: 'locked/test.js' }), /租约冲突/)
    assert.equal(check(name, { file_path: 'free.js' }), undefined)
  }
  assert.equal(check('pwsh', { command: 'write locked/test.js' }), undefined)
  writeLeases.releaseChild('child')
  assert.equal(check('write', { file_path: 'locked/test.js' }), undefined)
})

test('worktree paths cannot be written or used as patch destinations', () => {
  const { check } = harness()
  assert.match(check('edit', { file_path: 'dir/../wt/a' }), /工作树/)
  for (const header of ['Add File', 'Delete File', 'Update File', 'Move to']) {
    const input = `*** Begin Patch\n*** Update File: free\n*** ${header}: wt/b\n*** End Patch`
    assert.match(check('apply_patch', { input }), /工作树/)
  }
  assert.match(check('ops_apply_patch', {}), /无法确认/)
})

test('logical overlap with isolated work warns without blocking', () => {
  const { check, writeLeases, tree, warnings } = harness()
  const input = { parentId: 'root', childId: 'child', scope: ['src/'], cwd: tree.worktreePath }
  assert.equal(writeLeases.acquire(input).ok, true)
  assert.equal(check('edit', { file_path: 'src/app.js' }), undefined)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /wt/)
})
test('协同写入实时 workingDirectory.get 覆盖旧 header 与执行上下文', () => {
  const cwd = process.cwd()
  const tree = { id: 'wt', repoRoot: cwd, worktreePath: path.join(cwd, 'wt') }
  const writeLeases = createWriteLeases()
  const session = { header: { cwd: tree.worktreePath } }
  const exec = {
    name: 'write',
    arguments: { file_path: 'free.js' },
    cwd: tree.worktreePath,
    agent: { cwd: tree.worktreePath, session },
  }
  let seenSession
  const live = {
    get(value) {
      seenSession = value
      return '  ' + cwd + '  '
    },
  }
  const options = {
    worktrees: { list: () => [tree] },
    writeLeases,
    warn: () => {},
  }
  assert.equal(checkCollaborationWrite(exec, { ...options, resolveWorkingDirectory: live }), undefined)
  assert.equal(seenSession, session)
  assert.match(checkCollaborationWrite(exec, options), /工作树/)

  let liveSeen
  const liveInTree = { get: () => tree.worktreePath }
  const staleAllowedExec = { ...exec, cwd, agent: { cwd, session: { header: { cwd } } } }
  assert.match(checkCollaborationWrite(staleAllowedExec, {
    ...options,
    resolveWorkingDirectory: liveInTree,
    warn: (message) => { liveSeen = message },
  }), /工作树/)
  assert.equal(liveSeen, undefined)
})
