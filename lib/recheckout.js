import fs from 'node:fs'
import path from 'node:path'
import { ARCHIVED, archived } from './idle-archive.js'

const settled = new Set(['ended', 'completed', 'failed', 'aborted', 'interrupted'])
const refused = (code, message) => ({ ok: false, code, message })
const same = (left, right) => typeof left === 'string' && typeof right === 'string' &&
  path.isAbsolute(left) && path.isAbsolute(right) && path.relative(left, right) === ''

function sourceRoot(service, parent, tree, probeGitRepo) {
  const root = service.get(parent.session)
  if (!root || !path.isAbsolute(root) || service.host?.(parent.session) ||
      !tree.sourceCwd || !path.isAbsolute(tree.sourceCwd) || !tree.repoRoot || !path.isAbsolute(tree.repoRoot)) {
    throw new Error('无法确认本地工作区根目录。')
  }
  const workspace = fs.realpathSync.native(root)
  const relative = path.relative(workspace, tree.repoRoot)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ||
      !same(fs.realpathSync.native(tree.repoRoot), tree.repoRoot) ||
      !same(fs.realpathSync.native(tree.sourceCwd), path.join(tree.repoRoot, tree.subPath ?? '')) ||
      !same(probeGitRepo(tree.sourceCwd).repoRoot, tree.repoRoot)) {
    throw new Error('源仓与当前会话工作区不匹配。')
  }
  return workspace
}

function validateCheckout(tree, probeGitRepo) {
  const probe = probeGitRepo(tree.execCwd)
  if (!same(probe.repoRoot, tree.worktreePath) || probe.headBranch !== tree.branch ||
      probe.headCommit !== tree.baseCommit || !same(tree.execCwd, path.join(tree.worktreePath, tree.subPath))) {
    throw new Error('新树分支、基线或子目录无法确认。')
  }
}

function validateSettings(context, record, tree, config) {
  const next = { ...record, cwd: tree.execCwd, worktree: tree, worktreeId: tree.id }
  const current = context.nextTurnSettings({ ...next, pendingNextTurn: null })
  const pending = record.pendingNextTurn ? context.nextTurnSettings(next) : current
  if (pending.readOnly && !config.readOnlyEnabled) throw new Error('当前会话未启用 readOnly。')
  if (!context.writeLeases.check({ entries: pending.entries, readOnly: pending.readOnly }).ok) {
    throw new Error('新树写入范围与已有租约冲突。')
  }
  return { ...next, ...current, pendingNextTurn: record.pendingNextTurn
    ? { writeScope: pending.writeScope, readOnly: pending.readOnly } : null }
}

/**
 * Move a resident, settled direct child to a fresh checkout; never schedule a turn.
 * @param {string} childId Current child session ID.
 * @param {object} exec Host tool execution with root agent and cancellation signal.
 * @param {object} context Shared lifecycle, lease and persistence services.
 * @returns {Promise<object>} Worktree receipt or a closed refusal.
 */
export async function recheckout(childId, exec, context) {
  const { ctx, writes, pendingEdits, settlingChildren, sessionTools, wakeupRefusal, inspectChild,
    wakeIdentity, hydrateWrite, persistDelegate, writeLeases, worktrees, stateStore, timeline,
    assertActive, persist, switching } = context
  const { agent: parent, signal } = exec
  const parentId = parent.id
  assertActive()
  const row = stateStore.getDelegate(childId)
  const old = worktrees.getByChild(childId)
  const entry = timeline.get(parentId, childId)
  if (!old || !row || !entry || old.parentId !== parentId || row.parentId !== parentId ||
      (row.rootSessionId ?? parentId) !== parentId || row.batchId || old.batchId || entry.batchId ||
      old.childId !== childId || old.childIds.length !== 1 || old.state !== 'merged' || !old.mergeCommit ||
      !old.locked || row.worktreeId !== old.id || entry.worktree?.id !== old.id || !same(row.cwd, old.execCwd)) {
    return refused('recheckout-not-merged', '只能为当前根会话直接委派、已合回且仍绑定原树的非批次子代理换树。')
  }
  const record = writes.get(childId) ?? row
  const expired = () => context.isArchived?.(childId, record) ??
    archived({ ...record, ...entry }, sessionTools.resolveSessionConfig(parent))
  if (expired()) return refused('delegate-archived', ARCHIVED)
  if (wakeupRefusal(childId, record) || pendingEdits.has(childId) || switching.has(old.id)) {
    return refused('worktree-active', '子代理有未完成的投递或配置操作。')
  }
  const identity = wakeIdentity(childId, record)
  const live = ctx.agents?.get?.(childId)
  if (!live) return refused('child-not-live', '子代理已卸载，不能换树，请新建子代理。')
  let tree
  let writing = false
  let changed = false
  let service
  let workspaceRoot
  const check = () => {
    signal?.throwIfAborted()
    assertActive()
    const config = sessionTools.resolveSessionConfig(parent)
    if (expired()) throw new Error(ARCHIVED)
    if (config.childReusePolicy === 'independent') throw new Error('独立派发策略禁止换树复用。')
    const current = writes.get(childId) ?? record
    if (ctx.agents.get(childId) !== live || live.status !== 'idle' ||
        (live.phase && live.phase.kind !== 'idle') || live.inbox?.nextTurn?.length ||
        current.parentId !== parentId || current.batchId || current.attempt || current.runId !== identity.runId ||
        !settled.has(entry.dispatchState) || !settled.has(row.dispatchState) ||
        (current.worktree?.id ?? current.worktreeId) !== old.id || !same(current.cwd, old.execCwd) ||
        worktrees.getByChild(childId) !== old || settlingChildren.has(childId) ||
        writeLeases.exportLeases().some((lease) => lease.ownerId === childId) ||
        (tree && worktrees.get(tree.id) !== tree)) throw new Error('子代理并非空闲、已结算且无租约的原会话。')
    if (changed && (!same(service.get(live.session), tree.execCwd) || service.host?.(live.session) ||
        !same(service.get(parent.session), workspaceRoot) || service.host?.(parent.session) ||
        live.inbox?.nextStep?.some((message) => message.source?.kind !== 'working-directory'))) {
      throw new Error('宿主未确认新工作目录。')
    }
    return config
  }
  pendingEdits.add(childId)
  switching.add(old.id)
  try {
    service = ctx.get?.('workingDirectory') ?? ctx.workingDirectory
    if (typeof service?.set !== 'function' || typeof service.get !== 'function') {
      return refused('recheckout-unavailable', '宿主缺少 workingDirectory.set/get，拒绝换树。')
    }
    const host = await inspectChild(identity)
    if (host.presence !== 'live-idle' || host.running !== false || host.ownershipMismatch) {
      return refused('child-not-live', '无法确认驻留空闲子代理及其归属。')
    }
    const config = check()
    if (live.inbox?.nextStep?.length || service.host?.(live.session) || !same(service.get(live.session), old.execCwd)) {
      throw new Error('子代理仍有待处理消息，或原执行目录不匹配。')
    }
    workspaceRoot = sourceRoot(service, parent, old, worktrees.probeGitRepo)
    const created = worktrees.create({ sourceCwd: old.sourceCwd, workspaceRoot, parentId, label: old.label })
    if (!created.ok) return created
    tree = created.worktree
    switching.add(tree.id)
    const { oldRow, newRow, commit } = worktrees.prepareRecheckout(old, tree, childId)
    validateCheckout(tree, worktrees.probeGitRepo)
    const next = validateSettings(context, record, tree, config)
    const actual = await service.set(live, tree.execCwd, signal)
    changed = true
    if (!same(actual, tree.execCwd)) throw new Error('宿主返回的目录不匹配。')
    if (await ctx.sessions?.flush?.(live.session) === false) throw new Error('宿主未确认工作目录持久化。')
    check()
    validateCheckout(tree, worktrees.probeGitRepo)

    // Any interrupted write prefix leaves a locked checkout. Publish the unlocked row last.
    writing = true
    await persist(stateStore.putWorktree({ ...newRow, locked: true }))
    check()
    await persist(stateStore.putWorktree(oldRow))
    check()
    const patch = { cwd: tree.execCwd, worktreeId: tree.id, pendingNextTurn: next.pendingNextTurn,
      leaseId: null, leaseState: 'none', updatedAt: Math.max(Date.now(), entry.updatedAt) }
    await persistDelegate(childId, next, patch, entry)
    check()
    const saved = stateStore.getDelegate(childId)
    if (saved?.worktreeId !== tree.id || !same(saved.cwd, tree.execCwd)) throw new Error('委派换树写入未确认。')
    validateCheckout(tree, worktrees.probeGitRepo)
    await persist(stateStore.putWorktree(newRow))
    await stateStore.flush()
    check()
    validateCheckout(tree, worktrees.probeGitRepo)
    if (stateStore.getWorktree(tree.id)?.locked !== false || stateStore.getWorktree(old.id)?.priorChildId !== childId) {
      throw new Error('新旧工作树写入未确认。')
    }
    const worktree = commit()
    hydrateWrite(saved, { agent: live })
    timeline.hydrateEntries([{ ...entry, ...patch, worktree }])
    if (timeline.get(parentId, childId)?.worktree?.id !== tree.id) throw new Error('时间线换树未确认。')
    return { ok: true, childId, previousWorktreeId: old.id, worktree,
      message: `已切换到 ${tree.branch}（${tree.execCwd}），未启动子代理。请显式 send_message 续跑；已有进程不会迁移，请勿复用旧进程。` }
  } catch (error) {
    let detail = error.message
    if (writing) {
      const bound = worktrees.getByChild(childId)
      if (bound?.id === tree.id) {
        worktrees.hydrateRecords([{ ...bound, childIds: [childId], locked: true }])
      }
      try {
        const staged = stateStore.getWorktree(tree.id)
        if (staged) await persist(stateStore.putWorktree({ ...staged, locked: true }))
      } catch { detail += ' 持久锁定未确认，请人工核查。' }
      detail += ` 已停止换树，请检查 ${tree.id} 的登记和宿主目录。`
    } else if (tree) {
      try {
        if (!same(service.get(live.session), old.execCwd) || !worktrees.discardFresh(tree)) {
          detail += ` 新树 ${tree.id} 可能仍在使用或有改动，已保留。`
        }
      } catch { detail += ` 新树 ${tree.id} 清理未确认。` }
    }
    return refused('recheckout-failed', detail)
  } finally {
    switching.delete(old.id)
    if (tree) switching.delete(tree.id)
    pendingEdits.delete(childId)
  }
}
