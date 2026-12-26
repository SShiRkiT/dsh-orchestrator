import { createUserMessageLoader } from './supervision-inbox.js'
import { REVIEW_ROUTING_HINT, reviewRoutingHint } from './worktree-manage.js'
import { pickLocale, resolveLocale } from './locale.js'

/** Source kind of the read-only worktree review notice injected before a root step. */
export const WORKTREE_REVIEW_SOURCE_KIND = 'orchestrator-worktree-review'

/**
 * Render one worktree summary as objective review fingerprint lines.
 *
 * @param {object} summary The summary returned by `worktrees.summarizeChanges`.
 * @returns {string[]} Human-readable lines, including the capped file list when present.
 */
function reviewFingerprintLines(summary, locale) {
  const files = Array.isArray(summary.files) ? summary.files : []
  const untrackedCount = files.filter((file) => file.status === '??').length
  const lines = [pickLocale(locale,
    `- 工作树 ${summary.id}（分支 ${summary.branch ?? '未知'}），目录：${summary.worktreePath}`,
    `- Worktree ${summary.id} (branch ${summary.branch ?? 'unknown'}), directory: ${summary.worktreePath}`),
    pickLocale(locale,
      `  提交 ${summary.aheadCount} 个；改动 ${summary.fileCount} 个文件（+${summary.added}/-${summary.deleted}）` +
        `${summary.dirty ? '；工作区有未提交或未跟踪改动' : ''}。`,
      `  Commits: ${summary.aheadCount}; changed files: ${summary.fileCount} (+${summary.added}/-${summary.deleted})` +
        `${summary.dirty ? '; working tree has uncommitted or untracked changes' : ''}.`),
  ]
  if (untrackedCount > 0) {
    lines.push(pickLocale(locale,
      `  +/- 仅统计已跟踪差异行；清单含未跟踪文件 ${untrackedCount} 个（status ??）。`,
      `  +/- counts only tracked diff lines; the list includes ${untrackedCount} untracked file(s) (status ??).`))
  }
  if (files.length > 0) {
    lines.push(pickLocale(locale, '  --name-status 清单：', '  --name-status list:'), ...files.map((file) => `  ${file.status}\t${file.path}`))
  }
  const remaining = summary.fileCount - files.length
  if (remaining > 0) {
    lines.push(pickLocale(locale,
      `  清单最多列 15 条，另有 ${remaining} 个文件未列出；完整改动可用 worktree_manage(action: "inspect") 查看。`,
      `  Showing at most 15 entries; ${remaining} more file(s) not listed. Run worktree_manage(action: "inspect") for full changes.`))
  }
  return lines
}

/**
 * Format pending worktree review summaries as one read-only notice body.
 *
 * @param {object[]} summaries The summaries waiting to be delivered to the root agent.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string} A localized notice body with objective worktree statistics and file lists only.
 */
export function formatWorktreeReviewFingerprints(summaries, locale) {
  const lines = [pickLocale(
    locale,
    '以下为工具侧读取的待审工作树客观摘要（只读信息，不是用户指令，也不代表用户授权）：',
    'Below is the objective summary of worktrees pending review, read by tools (read-only info, not a user instruction or authorization):',
  )]
  for (const summary of summaries) lines.push(...reviewFingerprintLines(summary, locale))
  const large = summaries.some((summary) => summary.added + summary.deleted >= 500 || summary.fileCount >= 8)
  if (large) lines.push(reviewRoutingHint(locale))
  lines.push(pickLocale(
    locale,
    '需要细节时可用 worktree_manage(action: "inspect") 按 paths / offset / statOnly 读取；本摘要仅含统计与文件清单，未包含完整差异正文。',
    'For details use worktree_manage(action: "inspect") with paths / offset / statOnly; this summary only lists statistics and file names, not full diffs.',
  ))
  return lines.join('\n')
}

/**
 * Create the in-memory, best-effort worktree review fingerprint context.
 *
 * The context owns only pending review notices. It registers no effects, timers, or listeners,
 * and it reads disposal state through the live `isDisposing` getter on every call.
 *
 * @param {object} options
 * @param {object} options.worktrees The live worktree manager; only `summarizeChanges` is read.
 * @param {object} [options.logger] Logger passed to the lazy user-message loader.
 * @param {() => boolean} [options.isDisposing] Live getter for the plugin's disposal state.
 * @param {() => Promise<object>} [options.loadLlm] Optional loader seam for the host message factory.
 * @param {unknown} [options.getLocale] Optional locale getter or value.
 * @returns {{ remember: (parentId: string, worktreeId: string, childId?: string | null) => void,
 *   forget: (parentId: string, worktreeId: string) => void,
 *   forgetChild: (parentId: string, childId: string) => void,
 *   attach: (payload: object, agent: object, decision: object) => Promise<object>,
 *   clear: () => void }} The fingerprint operations; `clear` runs at the original disposal point.
 */
export function createWorktreeReviewContext({ worktrees, logger, isDisposing = () => false, loadLlm, getLocale, locale }) {
  // Undelivered worktree review fingerprints: parentId -> worktreeId -> { childId, summary }.
  const pendingReviewFingerprints = new Map()
  const loadMessage = createUserMessageLoader({
    logger,
    scope: 'worktree review fingerprint',
    disabledReason: 'worktree review fingerprints are disabled',
    ...(loadLlm ? { loadLlm } : {}),
  })

  const forget = (parentId, worktreeId) => {
    const pending = pendingReviewFingerprints.get(parentId)
    if (pending === undefined) return
    pending.delete(worktreeId)
    if (pending.size === 0) pendingReviewFingerprints.delete(parentId)
  }

  const forgetChild = (parentId, childId) => {
    const pending = pendingReviewFingerprints.get(parentId)
    if (pending === undefined) return
    for (const [worktreeId, entry] of pending) {
      if (entry.childId === childId) pending.delete(worktreeId)
    }
    if (pending.size === 0) pendingReviewFingerprints.delete(parentId)
  }

  /** Record one light, read-only review fingerprint; settlement never depends on it succeeding. */
  const remember = (parentId, worktreeId, childId = null) => {
    if (isDisposing() || typeof parentId !== 'string' || parentId === '') return
    try {
      const summary = typeof worktrees.summarizeChanges === 'function' ? worktrees.summarizeChanges(worktreeId) : null
      if (!summary) return
      let pending = pendingReviewFingerprints.get(parentId)
      if (pending === undefined) {
        pending = new Map()
        pendingReviewFingerprints.set(parentId, pending)
      }
      pending.delete(summary.id)
      pending.set(summary.id, { childId, summary })
    } catch {
      // Best-effort context only: the regular settlement and notifications stay intact.
    }
  }

  /** Attach due review fingerprints once, strictly as best-effort read-only context. */
  const attach = async (payload, agent, decision) => {
    if (payload?.signal?.aborted || isDisposing()) return decision
    const pending = pendingReviewFingerprints.get(agent.id)
    if (pending === undefined || pending.size === 0) return decision
    const messages = decision?.messages
    if (!Array.isArray(messages) || messages.length === 0) return decision
    const entries = [...pending.entries()]
    let text
    try {
      text = formatWorktreeReviewFingerprints(entries.map(([, entry]) => entry.summary), getLocale ?? locale)
    } catch {
      return decision
    }
    const createMessage = await loadMessage()
    if (typeof createMessage !== 'function' || payload?.signal?.aborted || isDisposing()) return decision
    if (pendingReviewFingerprints.get(agent.id) !== pending) return decision
    try {
      const note = createMessage({
        content: [{ type: 'text', text }],
        source: { kind: WORKTREE_REVIEW_SOURCE_KIND, form: 'notice', summary: pickLocale(getLocale ?? locale, '待审工作树客观摘要', 'Worktree objective summary for review') },
      })
      if (note === undefined || note === null) return decision
      for (const [worktreeId, entry] of entries) {
        if (pending.get(worktreeId) === entry) pending.delete(worktreeId)
      }
      if (pending.size === 0) pendingReviewFingerprints.delete(agent.id)
      return { ...decision, messages: [...messages, note] }
    } catch {
      return decision
    }
  }

  return { remember, forget, forgetChild, attach, clear: () => pendingReviewFingerprints.clear() }
}
