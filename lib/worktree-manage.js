import { disabledToolMessage, WORKTREE_MANAGE_TOOL } from './api.js'
import { liveToolGuidanceFor } from './rules.js'
import { localizedSchema, localizedToolParameters, pickLocale, resolveLocale, runWithLocale } from './locale.js'
import { dispatchCwd, formatWorktreeError } from './write-scope-tool.js'

const ACTIONS = ['list', 'inspect', 'merge', 'discard', 'prune']
const STRATEGIES = ['merge', 'squash', 'ff-only']
const CLOSED_STATES = new Set(['merged', 'discarded'])
const DIFF_LIMIT = { min: 1000, max: 64000, default: 12000 }
const COMMIT_LIMIT = { min: 1, max: 100, default: 20 }
const isId = (value) => typeof value === 'string' && value.trim() !== ''
const SOURCE_ANCHOR_CODES = new Set([
  'source-branch-changed', 'source-cwd-mismatch', 'source-repo-missing', 'source-repo-mismatch',
])

function readInspectPaths(value, locale) {
  if (!Array.isArray(value)) throw new Error(pickLocale(locale, 'paths 必须是字符串数组。', 'paths must be an array of strings.'))
  return value.map((item) => {
    if (typeof item !== 'string' || item.trim() === '') throw new Error(pickLocale(locale, 'paths 中的每一项必须是非空字符串。', 'Every item in paths must be a non-empty string.'))
    if (item.includes('\0')) throw new Error(pickLocale(locale, 'paths 不能包含 NUL 字符。', 'paths must not contain NUL characters.'))
    if (item.startsWith('-')) throw new Error(pickLocale(locale, 'paths 不能以 - 开头。', 'paths entries must not start with -.'))
    return item
  })
}

function readOptions(args, action, locale) {
  const options = {}
  for (const [key, fallback] of Object.entries({
    list: { includeClosed: false },
    merge: { autoStageDirty: false },
    discard: { force: false },
    prune: { dryRun: false },
  }[action] ?? {})) {
    options[key] = args[key] === undefined ? fallback : args[key]
    if (typeof options[key] !== 'boolean') throw new Error(pickLocale(locale, `${key} 必须是布尔值。`, `${key} must be a boolean.`))
  }
  // deleteAfterMerge has a live host default instead of a static fallback. Only an
  // explicit boolean is read here; execute resolves an omitted value per dispatch.
  if (action === 'merge' && args.deleteAfterMerge !== undefined) {
    if (typeof args.deleteAfterMerge !== 'boolean') throw new Error(pickLocale(locale, 'deleteAfterMerge 必须是布尔值。', 'deleteAfterMerge must be a boolean.'))
    options.deleteAfterMerge = args.deleteAfterMerge
  }
  if (action === 'inspect') {
    for (const [key, range] of Object.entries({ maxDiffChars: DIFF_LIMIT, maxCommits: COMMIT_LIMIT })) {
      const value = args[key] === undefined ? range.default : args[key]
      if (!Number.isInteger(value) || value < range.min || value > range.max) {
        throw new Error(pickLocale(locale, `${key} 必须是 ${range.min}..${range.max} 之间的整数。`, `${key} must be an integer between ${range.min} and ${range.max}.`))
      }
      options[key] = value
    }
    // Keep the historical `{ maxDiffChars, maxCommits }` call shape unless a new
    // review option was explicitly requested.
    if (args.offset !== undefined) {
      if (!Number.isInteger(args.offset) || args.offset < 0) throw new Error(pickLocale(locale, 'offset 必须是非负整数。', 'offset must be a non-negative integer.'))
      if (args.offset > 0) options.diffOffset = args.offset
    }
    if (args.statOnly !== undefined) {
      if (typeof args.statOnly !== 'boolean') throw new Error(pickLocale(locale, 'statOnly 必须是布尔值。', 'statOnly must be a boolean.'))
      if (args.statOnly) options.statOnly = true
    }
    if (args.paths !== undefined) options.paths = readInspectPaths(args.paths, locale)
  }
  if (action === 'merge') {
    const { strategy = 'merge', commitMessage } = args
    if (!STRATEGIES.includes(strategy)) throw new Error(pickLocale(locale, 'strategy 必须是 merge、squash 或 ff-only。', 'strategy must be merge, squash, or ff-only.'))
    if (commitMessage !== undefined && typeof commitMessage !== 'string') {
      throw new Error(pickLocale(locale, 'commitMessage 必须是字符串。', 'commitMessage must be a string.'))
    }
    options.strategy = strategy
    if (commitMessage !== undefined) options.commitMessage = commitMessage
  }
  return options
}

function projectWorktreeRecord(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return record
  // The manager stores these persistence fields as non-enumerable own properties.
  // Preserve them on the tool receipt without changing the manager's record shape.
  return {
    ...record,
    ...(Object.hasOwn(record, 'childIds') && { childIds: record.childIds }),
    ...(Object.hasOwn(record, 'locked') && { locked: record.locked }),
  }
}

function toLosslessJsonValue(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? (value === 0 ? 0 : value) : null
  if (typeof value !== 'object' || ancestors.has(value)) return undefined

  ancestors.add(value)
  try {
    // Fill holes or unsupported elements with null; never shift array indices.
    if (Array.isArray(value)) {
      return Array.from({ length: value.length }, (_, index) =>
        Object.hasOwn(value, index) ? toLosslessJsonValue(value[index], ancestors) ?? null : null)
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return undefined
    // Copy only enumerable string keys, omitting unsupported values and back-edges.
    const entries = []
    for (const [key, entry] of Object.entries(value)) {
      const json = toLosslessJsonValue(entry, ancestors)
      if (json !== undefined) entries.push([key, json])
    }
    return Object.fromEntries(entries)
  } finally {
    ancestors.delete(value)
  }
}

function toolResult(action, text, payload) {
  const details = { ...payload, action, ok: payload.ok === true }
  if (action === 'list') details.worktrees = details.worktrees.map(projectWorktreeRecord)
  if (Object.hasOwn(details, 'worktree')) details.worktree = projectWorktreeRecord(details.worktree)
  return toLosslessJsonValue({ content: [{ type: 'text', text: String(text) }], details })
}

function nextWorktreeState(record, action, result) {
  if (result.worktree?.state) return result.worktree.state
  if (result.state) return result.state
  if (result.code === 'merge-conflict') return 'merge_conflict'
  if (result.code === 'worktree-cleanup-failed') return 'cleanup_failed'
  if (result.ok && !result.noop) {
    if (action === 'merge' && result.merged !== false) return 'merged'
    if (action === 'discard' && result.discarded !== false) return 'discarded'
  }
  return record.state
}

function syncDelivery(timeline, record, action, result) {
  if (!record.childId || typeof timeline?.recordWorktreeState !== 'function') return
  const state = nextWorktreeState(record, action, result)
  const mergeCommit = result.mergeCommit ?? result.worktree?.mergeCommit ?? record.mergeCommit ?? null
  timeline.recordWorktreeState(record.childId, {
    parentId: record.parentId, id: record.id,
    state,
    mergeCommit,
    conflictFiles: result.conflictFiles ?? result.worktree?.conflictFiles ?? record.conflictFiles ?? [],
    // A synced worktree is realigned and reusable, not locked. Other retained
    // merge records (including cleanup failures) stay visibly locked.
    locked: state !== 'synced' && (CLOSED_STATES.has(state) || (mergeCommit !== null && result.worktree?.cleaned === false)),
  })
}

function deliverySummary(action, record, result, locale) {
  const loc = resolveLocale(locale)
  const label = pickLocale(loc, `工作树 ${record.id}`, `Worktree ${record.id}`)
  const state = nextWorktreeState(record, action, result)
  if (!result.ok) {
    if (SOURCE_ANCHOR_CODES.has(result.code)) {
      return result.message ?? formatWorktreeError(result.code, undefined, loc)
    }
    if (state === 'merge_conflict' && result.code === 'merge-conflict') {
      const files = result.conflictFiles ?? result.worktree?.conflictFiles ?? []
      const rollback = result.rollbackError
        ? pickLocale(loc, '源仓自动回退失败，请立即核查源仓状态。', 'Automatic rollback of the source repository failed; check its state immediately. ')
        : ''
      return pickLocale(
        loc,
        `${label} 合回发生冲突（${files.length} 个文件），未合回，保留现场供评审。${rollback}`.trimEnd(),
        `${label} hit merge conflicts (${files.length} file(s)); nothing was merged and the scene is kept for review. ${rollback}`.trimEnd(),
      )
    }
    if (action === 'merge' && result.merged === true) {
      return pickLocale(
        loc,
        `${label} 已合回，但清理失败：${result.message ?? '请检查工作树状态。'}\n` +
          '不要重复合并；请调用 worktree_manage(action: "discard", force: true) 清理残留目录或分支。',
        `${label} was merged, but cleanup failed: ${result.message ?? 'check the worktree state.'}\n` +
          'Do not merge again; call worktree_manage(action: "discard", force: true) to clean up leftover directories or branches.',
      )
    }
    if (action === 'merge' && result.code === 'worktree-already-closed' && result.message) return result.message
    const verb = pickLocale(loc, action === 'merge' ? '合回' : '丢弃', action === 'merge' ? 'merge' : 'discard')
    return loc === 'en'
      ? `${label} ${verb} did not complete: ${result.message ?? formatWorktreeError(result.code, undefined, loc)}`
      : `${label} ${verb}未完成：${result.message ?? formatWorktreeError(result.code, undefined, loc)}`
  }
  if (action === 'discard') {
    return pickLocale(loc,
      record.mergeCommit ? `${label} 已清理，交付物此前已合回。` : `${label} 已丢弃。`,
      record.mergeCommit ? `${label} was cleaned up; its deliverables were already merged.` : `${label} was discarded.`)
  }
  if (result.noop || result.merged === false) {
    return pickLocale(loc, `${label} 没有待合回的提交，工作树未关闭。`, `${label} has no commits to merge; the worktree remains open.`)
  }
  const commit = result.mergeCommit ?? result.worktree?.mergeCommit
  if (state === 'synced') {
    return pickLocale(
      loc,
      `工作树 \`${record.id}\` 已合回（提交 \`${commit ?? ''}\`），并已原位对齐主线最新提交且保留可复用；继续迭代可直接用 \`send_message\` 唤醒原代理，最终交付收尾后请清理该工作树。`,
      `Worktree \`${record.id}\` was merged (commit \`${commit ?? ''}\`) and realigned in place to the latest mainline commit for reuse; to continue iterating, wake the original agent directly with \`send_message\`, and clean up this worktree after final delivery.`,
    )
  }
  return pickLocale(
    loc,
    `${label} 已合回${commit ? `（提交 ${commit}）` : ''}。` + (result.cleaned === false
      ? '工作树仍保留；可调用 worktree_manage(action: "discard", force: true) 清理。' : ''),
    `${label} merged${commit ? ` (commit ${commit})` : ''}.` + (result.cleaned === false
      ? ' The worktree is retained; call worktree_manage(action: "discard", force: true) to clean it up.' : ''),
  )
}

const LARGE_DIFF_CHARS = 24000
const LARGE_CHANGED_FILES = 8
/** Positive, read-only review routing hint in Simplified Chinese (default locale). */
export const REVIEW_ROUTING_HINT =
  '审阅分流：改动量较大时，审阅可只读分流——情形路由表有匹配的审阅/验收子代理时直接按表派发为只读任务；' +
  '没有时先询问用户二选一：派发其他子代理只读审阅，或放行读取工具由主代理亲自审阅。'

/**
 * Localized read-only review routing hint.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string} Review routing hint.
 */
export function reviewRoutingHint(locale) {
  return pickLocale(
    locale,
    REVIEW_ROUTING_HINT,
    'Review routing: for large changes, review can be split out read-only — when a matching review/acceptance child agent exists in the scenario routing table, dispatch it directly as a read-only task per the table; ' +
      'otherwise ask the user to choose between dispatching another child agent to review read-only or allowing read tools for the main agent to review personally.',
  )
}

function formatCommit(commit) {
  if (typeof commit === 'string') return commit ? `- ${commit}` : null
  if (commit === null || typeof commit !== 'object') return null
  const hash = commit.shortHash ?? commit.hash ?? ''
  const subject = commit.subject ?? ''
  const line = [hash, subject].filter((part) => typeof part === 'string' && part !== '').join(' ')
  return line ? `- ${line}` : null
}

function formatChangedFile(file, locale) {
  const status = typeof file?.status === 'string' ? file.status : '?'
  const filename = typeof file?.path === 'string' ? file.path : ''
  const tracked = Number.isFinite(file?.added) || Number.isFinite(file?.deleted)
  const plus = Number.isFinite(file?.added) ? file.added : 0
  const minus = Number.isFinite(file?.deleted) ? file.deleted : 0
  const counts = tracked
    ? pickLocale(locale, `（+${plus}/-${minus}）`, ` (+${plus}/-${minus})`)
    : pickLocale(locale, '（二进制）', ' (binary)')
  return `- ${status} ${filename}${counts}`
}

function needsReviewRouting({ diffTotalChars, changedFiles, diffTruncated, paths }) {
  const filtered = Array.isArray(paths) && paths.length > 0
  return diffTotalChars > LARGE_DIFF_CHARS || changedFiles.length >= LARGE_CHANGED_FILES || (diffTruncated && !filtered)
}

function renderInspectFailure(record, result, locale) {
  return pickLocale(
    locale,
    `检查工作树 ${record.id} 失败：${result.message ?? formatWorktreeError(result.code, undefined, locale)}`,
    `Failed to inspect worktree ${record.id}: ${result.message ?? formatWorktreeError(result.code, undefined, locale)}`,
  )
}

/** Render everything the model can see; `render` exposes `content`, never raw details. */
function renderInspect(record, result, args = {}, locale) {
  const loc = resolveLocale(locale)
  if (!result.ok) return renderInspectFailure(record, result, loc)
  const headline = result.exists === false ? pickLocale(loc, '目录已不存在。', 'Directory no longer exists.')
    : pickLocale(
      loc,
      `新增提交 ${result.aheadCount ?? result.commits?.length ?? 0} 个` +
        `${result.dirty ? '，有未提交改动' : ''}${result.diffTruncated ? '，差异已截断' : ''}。`,
      `${result.aheadCount ?? result.commits?.length ?? 0} new commit(s)` +
        `${result.dirty ? ', uncommitted changes present' : ''}${result.diffTruncated ? ', diff truncated' : ''}.`,
    )
  const branchLabel = pickLocale(loc, record.branch ?? '未知', record.branch ?? 'unknown')
  const header = pickLocale(loc, `工作树 ${record.id}（分支 ${branchLabel}）：${headline}`, `Worktree ${record.id} (branch ${branchLabel}): ${headline}`)
  if (result.exists === false) return header

  const lines = [header]
  const worktreePath = result.worktree?.worktreePath ?? record.worktreePath ?? null
  if (worktreePath) lines.push('', pickLocale(loc, `工作树目录：${worktreePath}`, `Worktree directory: ${worktreePath}`))

  const commits = Array.isArray(result.commits) ? result.commits.map(formatCommit).filter(Boolean) : []
  if (commits.length > 0) lines.push('', pickLocale(loc, `提交（${commits.length} 条）：`, `Commits (${commits.length}):`), ...commits)

  const changedFiles = Array.isArray(result.changedFiles) ? result.changedFiles : []
  const untracked = Array.isArray(result.untrackedFiles) ? result.untrackedFiles : []
  const staged = Array.isArray(result.stagedFiles) ? result.stagedFiles : []
  const unstaged = Array.isArray(result.unstagedFiles) ? result.unstagedFiles : []
  const listSep = pickLocale(loc, '、', ', ')
  if (Array.isArray(result.changedFiles)) {
    const added = changedFiles.reduce((sum, file) => sum + (Number.isFinite(file?.added) ? file.added : 0), 0)
    const deleted = changedFiles.reduce((sum, file) => sum + (Number.isFinite(file?.deleted) ? file.deleted : 0), 0)
    lines.push('', pickLocale(
      loc,
      `文件改动（${changedFiles.length} 个已跟踪文件，+${added}/-${deleted}）：`,
      `File changes (${changedFiles.length} tracked file(s), +${added}/-${deleted}):`,
    ), ...changedFiles.map((file) => formatChangedFile(file, loc)))
  }
  if (untracked.length > 0) lines.push(pickLocale(loc, `未跟踪文件（${untracked.length} 个）：${untracked.join(listSep)}`, `Untracked files (${untracked.length}): ${untracked.join(listSep)}`))
  if (staged.length > 0) lines.push(pickLocale(loc, `已暂存未提交：${staged.join(listSep)}`, `Staged, not committed: ${staged.join(listSep)}`))
  if (unstaged.length > 0) lines.push(pickLocale(loc, `未暂存改动：${unstaged.join(listSep)}`, `Unstaged changes: ${unstaged.join(listSep)}`))
  const diffStat = typeof result.diffStat === 'string' ? result.diffStat.trimEnd() : ''
  if (diffStat) lines.push('', pickLocale(loc, '差异统计：', 'Diff stat:'), diffStat)

  const statOnly = args?.statOnly === true
  const patch = typeof result.diffPatch === 'string' ? result.diffPatch : ''
  if (statOnly) {
    lines.push('', pickLocale(loc, '差异正文：仅展示提交、统计与文件清单（statOnly），本次未生成差异正文。', 'Diff body: showing only commits, stats, and file list (statOnly); no diff body was generated.'))
  } else if (patch) {
    lines.push('', pickLocale(loc, '差异正文：', 'Diff body:'), patch)
  }

  const nextOffset = Number.isInteger(result.nextDiffOffset) ? result.nextDiffOffset : null
  if (result.diffTruncated === true || nextOffset !== null) {
    const offset = Number.isInteger(result.diffOffset) && result.diffOffset >= 0 ? result.diffOffset : 0
    const end = offset + patch.length
    const total = Number.isFinite(result.diffTotalChars) ? pickLocale(loc, `总字符数 ${result.diffTotalChars}`, `total ${result.diffTotalChars} chars`) : pickLocale(loc, '总字符数未知', 'total char count unknown')
    const next = nextOffset !== null && nextOffset >= 0
      ? pickLocale(loc, `用 offset: ${nextOffset} 续读下一页`, `continue with offset: ${nextOffset}`)
      : pickLocale(loc, '用更大的 offset 续读', 'continue with a larger offset')
    const target = worktreePath
      ? pickLocale(loc, `或直接读取工作树目录 ${worktreePath} 下的文件`, `or read files directly under worktree directory ${worktreePath}`)
      : pickLocale(loc, '或直接读取工作树目录下的文件', 'or read files directly in the worktree directory')
    lines.push('', pickLocale(
      loc,
      `分页续读：已展示字符区间 [${offset}, ${end})，${total}；各页按 offset 顺序拼接即可无损还原完整差异。` +
        `可用 paths 只查看指定路径的差异，${next}，${target}。`,
      `Paged reading: showing character range [${offset}, ${end}), ${total}; concatenate pages in offset order to restore the full diff losslessly. ` +
        `Use paths to view only specific paths, ${next}, ${target}.`,
    ))
  }

  if (needsReviewRouting({
    diffTotalChars: Number.isFinite(result.diffTotalChars) ? result.diffTotalChars : 0,
    changedFiles, diffTruncated: result.diffTruncated === true, paths: args?.paths,
  })) lines.push('', reviewRoutingHint(loc))
  return lines.join('\n')
}

const selectWorktreeManageParameters = localizedSchema((locale) => ({
  action: { type: 'string', enum: ACTIONS, required: true, description: pickLocale(locale, '要执行的工作树操作。', 'Worktree operation to perform.') },
  worktreeId: { type: 'string', description: pickLocale(locale, '工作树 ID；inspect、merge、discard 需要此项或 childId。', 'Worktree ID; inspect, merge, and discard need this or childId.') },
  childId: { type: 'string', description: pickLocale(locale, '子代理 ID；未提供 worktreeId 时用于定位工作树。', 'Child agent ID; used to locate the worktree when worktreeId is omitted.') },
  includeClosed: { type: 'boolean', default: false, description: pickLocale(locale, 'list 是否包含已合回或已丢弃的工作树。', 'Whether list includes merged or discarded worktrees.') },
  // The host's author schema does not support minimum/maximum; enforce ranges in execute.
  maxDiffChars: { type: 'integer', default: DIFF_LIMIT.default, description: pickLocale(locale, 'inspect 返回的 diff 字符上限（1000..64000）。', 'Max diff characters returned by inspect (1000..64000).') },
  maxCommits: { type: 'integer', default: COMMIT_LIMIT.default, description: pickLocale(locale, 'inspect 返回的提交条数上限（1..100）。', 'Max commits returned by inspect (1..100).') },
  paths: {
    type: 'array', items: { type: 'string' },
    description: pickLocale(locale, 'inspect 可选：只查看这些相对路径的差异；每项为非空字符串，不含 NUL，且不以 - 开头。', 'Optional for inspect: view diffs only for these relative paths; each must be a non-empty string without NUL and not starting with -.'),
  },
  offset: { type: 'integer', default: 0, description: pickLocale(locale, 'inspect 可选：差异正文起始字符偏移（非负整数），按 nextDiffOffset 分页续读。', 'Optional for inspect: starting character offset of diff body (non-negative integer) for paged reading via nextDiffOffset.') },
  statOnly: { type: 'boolean', default: false, description: pickLocale(locale, 'inspect 可选：只返回提交、统计与文件清单，跳过差异正文。', 'Optional for inspect: return only commits, stats, and file list, skipping diff body.') },
  strategy: { type: 'string', enum: STRATEGIES, default: 'merge', description: pickLocale(locale, '合回策略。', 'Merge strategy.') },
  commitMessage: { type: 'string', description: pickLocale(locale, '可选：用于合回或自动提交的消息。', 'Optional commit message for merge or auto-commit.') },
  autoStageDirty: { type: 'boolean', default: false, description: pickLocale(locale, 'merge 是否自动暂存并提交隔离目录中的未提交改动。', 'Whether merge auto-stages and commits uncommitted changes in the isolated directory.') },
  deleteAfterMerge: { type: 'boolean', description: pickLocale(locale, '成功合回后是否删除隔离目录及分支；省略时按当前调度设置决定（默认关闭以保留并原位对齐主线供直接复用，最终交付收尾时可显式传 true 清理）。', 'Whether to delete the isolated directory and branch after a successful merge; when omitted, follows the current dispatch setting (default off: retain and realign in place to mainline for direct reuse; pass true explicitly for final delivery cleanup).') },
  force: { type: 'boolean', default: false, description: pickLocale(locale, 'discard 是否强制丢弃未提交或未合回的工作。', 'Whether discard force-drops uncommitted or unmerged work.') },
  dryRun: { type: 'boolean', default: false, description: pickLocale(locale, 'prune 是否仅预览孤立项，不执行删除。', 'Whether prune only previews orphans without deleting.') },
}))

/**
 * Localized `worktree_manage` parameter schema in the host author dialect.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {Record<string, object>} Frozen parameter map for the resolved locale.
 */
export function worktreeManageParameters(locale) {
  return selectWorktreeManageParameters(locale)
}

/**
 * Localized `worktree_manage` tool description.
 * @param {{ enabled?: boolean, locale?: unknown } | unknown} [options] Options bag or locale.
 * @returns {string} Localized tool description.
 */
export function describeWorktreeManage(options) {
  const opts = options !== null && typeof options === 'object' &&
    (typeof options !== 'function') && ('enabled' in options || 'locale' in options)
    ? options
    : { locale: options }
  if (opts.enabled === false) return disabledToolMessage(WORKTREE_MANAGE_TOOL, opts.locale)
  return pickLocale(
    opts.locale,
    '仅根代理可用：列出、检查、合回、丢弃或清理 Git 工作树。',
    'Root agent only: list, inspect, merge, discard, or prune Git worktrees.',
  )
}

/**
 * The root session reviews and disposes of managed worktrees; the manager owns Git I/O.
 *
 * @param {object} options
 * @param {object} options.worktrees - Worktree manager.
 * @param {object | null} [options.timeline] - Dispatch timeline receiving state updates.
 * @param {string} [options.toolName] - Registered tool name.
 * @param {(exec: object) => boolean} options.isRootAgent - Root-only authorization predicate.
 * @param {(record: object) => void} [options.onClosed] - Callback after a successful close.
 * @param {(definition: object) => object} [options.defineTool] - Optional host definition wrapper.
 * @param {unknown} [options.getLocale] - Optional locale value or getter; omitted values resolve ambient locale.
 * @param {unknown} [options.locale] - Optional explicit locale value.
 * @param {((exec: object) => string | undefined) | { get?: (session: object) => string | undefined }} [options.resolveWorkingDirectory]
 *   Optional live working-directory lookup service or function; preferred over the
 *   legacy execution/session cwd snapshots for merge and prune.
 * @param {(exec: object) => boolean | undefined} [options.resolveDeleteAfterMerge]
 *   Optional live merge-cleanup policy. When a merge omits `deleteAfterMerge`, its boolean
 *   result selects whether the worktree is retained and realigned in place for reuse; when
 *   the callback is absent the historical default (`true`) applies.
 * @returns {object} The worktree management tool definition.
 */
export function createWorktreeManageTool({
  compileParameters,
  worktrees,
  timeline = null,
  toolName = WORKTREE_MANAGE_TOOL,
  isRootAgent,
  onClosed,
  defineTool = (definition) => definition,
  resolveWorkingDirectory,
  resolveDeleteAfterMerge,
  getLocale,
  locale,
} = {}) {
  const currentLocale = () => resolveLocale(getLocale ?? locale)
  const initialAuthor = worktreeManageParameters(currentLocale())
  const guidance = toolName === WORKTREE_MANAGE_TOOL
    ? liveToolGuidanceFor(toolName, () => currentLocale())
    : undefined
  const describeFor = (options) => describeWorktreeManage({
    ...(options !== null && typeof options === 'object' ? options : { locale: options }),
    locale: resolveLocale(options?.locale ?? currentLocale()),
  })
  const tool = defineTool({
    name: toolName,
    ...(guidance ? { guidance } : {}),
    description: describeWorktreeManage({ locale: currentLocale() }),
    parameters: initialAuthor,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          content: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { type: { type: 'string', const: 'text' }, text: { type: 'string' } },
            },
          },
          details: {
            type: 'object',
            additionalProperties: true,
            properties: {
              action: { type: 'string', enum: ACTIONS },
              ok: { type: 'boolean' },
            },
          },
        },
      },
      render: (_args, value) => value.content,
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const loc = currentLocale()
      if (typeof isRootAgent !== 'function' || isRootAgent(exec) !== true) {
        throw new Error(pickLocale(loc, `仅根代理可调用 ${toolName}。`, `Only the root agent may call ${toolName}.`))
      }
      const parentId = exec?.agent?.id
      if (!isId(parentId)) throw new Error(pickLocale(loc, `${toolName} 无法识别调用代理的会话 ID，拒绝操作。`, `${toolName} cannot identify the calling agent session ID; refusing operation.`))

      const { action, worktreeId, childId } = args ?? {}
      if (!ACTIONS.includes(action)) throw new Error(pickLocale(loc, 'action 必须是 list、inspect、merge、discard 或 prune。', 'action must be list, inspect, merge, discard, or prune.'))
      for (const [key, value] of Object.entries({ worktreeId, childId })) {
        if (value !== undefined && !isId(value)) throw new Error(pickLocale(loc, `${key} 必须是非空字符串。`, `${key} must be a non-empty string.`))
      }
      const options = readOptions(args, action, loc)
      if (action === 'list') {
        const rows = await worktrees.list({ parentId, ...options })
        const owned = rows.filter((row) => row?.parentId === parentId &&
          (options.includeClosed || !CLOSED_STATES.has(row.state)))
        const text = [
          pickLocale(loc, `当前会话有 ${owned.length} 棵工作树。`, `Current session has ${owned.length} worktree(s).`),
          ...owned.map((row) => pickLocale(loc, `- ${row.id}：${row.state}（分支 ${row.branch ?? '未知'}）`, `- ${row.id}: ${row.state} (branch ${row.branch ?? 'unknown'})`)),
        ].join('\n')
        return toolResult(action, text, { ok: true, worktrees: owned, total: owned.length })
      }
      if (action === 'prune') {
        const repoRoot = dispatchCwd({}, exec, resolveWorkingDirectory)
        if (!repoRoot) throw new Error(pickLocale(loc, `${toolName} 无法识别当前会话工作目录，拒绝清理。`, `${toolName} cannot identify the current session working directory; refusing prune.`))
        const result = await runWithLocale(loc, () => worktrees.prune({ repoRoot, ...options }))
        const text = !result.ok
          ? pickLocale(loc, `清理失败：${result.message ?? formatWorktreeError(result.code, undefined, loc)}`, `Prune failed: ${result.message ?? formatWorktreeError(result.code, undefined, loc)}`)
          : options.dryRun
            ? pickLocale(loc, `清理预览：发现 ${result.orphans?.length ?? 0} 个孤立项，未执行删除。`, `Prune preview: found ${result.orphans?.length ?? 0} orphan(s); nothing deleted.`)
            : pickLocale(loc, `清理完成：工作树 ${result.prunedWorktrees?.length ?? 0} 棵，分支 ${result.prunedBranches?.length ?? 0} 个，错误 ${result.errors?.length ?? 0} 项。`, `Prune complete: ${result.prunedWorktrees?.length ?? 0} worktree(s), ${result.prunedBranches?.length ?? 0} branch(es), ${result.errors?.length ?? 0} error(s).`)
        return toolResult(action, text, result)
      }

      const id = worktreeId || childId
      if (!id) throw new Error(pickLocale(loc, `${action} 需要提供 worktreeId 或 childId。`, `${action} requires worktreeId or childId.`))
      const record = await worktrees.getByWorktreeOrChild(id)
      if (!record) {
        return toolResult(action, pickLocale(loc, '未找到工作树记录。', 'Worktree record not found.'), { ok: false, code: 'worktree-not-found' })
      }
      if (record.parentId && record.parentId !== parentId) {
        throw new Error(pickLocale(loc, '拒绝访问不属于当前根代理的工作树。', 'Refusing access to a worktree not owned by the current root agent.'))
      }

      let result
      if (action === 'merge') {
        const callerCwd = dispatchCwd({}, exec, resolveWorkingDirectory)
        // A truthy static schema default would make the host materialize `true` for
        // callers and hide the session's live cleanup policy. Resolve it here instead.
        const deleteAfterMerge = typeof args?.deleteAfterMerge === 'boolean' ? args.deleteAfterMerge
          : (typeof resolveDeleteAfterMerge === 'function' ? Boolean(resolveDeleteAfterMerge(exec)) : true)
        const keepReusable = !deleteAfterMerge && !record.batchId
        result = await runWithLocale(loc, () => worktrees.merge(record.id, {
          ...options, deleteAfterMerge, ...(keepReusable ? { keepReusable: true } : {}),
          ...(callerCwd ? { callerCwd } : {}),
        }))
      } else {
        result = await runWithLocale(loc, () => worktrees[action](record.id, options))
      }
      if (action === 'inspect') {
        return toolResult(action, renderInspect(record, result, args, loc), result)
      }
      syncDelivery(timeline, record, action, result)
      // A synced worktree remains bound and reusable, so it is not closed yet.
      const state = nextWorktreeState(record, action, result)
      if ((result.merged === true && state !== 'synced') || state === 'discarded') onClosed?.(record)
      return toolResult(action, deliverySummary(action, record, result, loc), result)
    },
  })
  const selectToolParameters = localizedToolParameters({
    authorSchemaFor: worktreeManageParameters,
    initialAuthor,
    initialCompiled: tool.parameters,
    compileParameters,
  })
  Object.defineProperties(tool, {
    description: { enumerable: true, configurable: true, get: () => describeWorktreeManage({ locale: currentLocale() }) },
    ...(guidance
      ? { guidance: { value: guidance, enumerable: true, configurable: true, writable: true } }
      : {}),
    parameters: { enumerable: true, configurable: true, get: () => selectToolParameters(currentLocale()) },
    describeFor: { value: describeFor },
    parametersFor: { value: selectToolParameters },
  })
  return tool
}
