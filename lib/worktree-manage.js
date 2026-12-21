import { WORKTREE_MANAGE_TOOL } from './api.js'
import { toolGuidanceFor } from './rules.js'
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

function readInspectPaths(value) {
  if (!Array.isArray(value)) throw new Error('paths 必须是字符串数组。')
  return value.map((item) => {
    if (typeof item !== 'string' || item.trim() === '') throw new Error('paths 中的每一项必须是非空字符串。')
    if (item.includes('\0')) throw new Error('paths 不能包含 NUL 字符。')
    if (item.startsWith('-')) throw new Error('paths 不能以 - 开头。')
    return item
  })
}

function readOptions(args, action) {
  const options = {}
  for (const [key, fallback] of Object.entries({
    list: { includeClosed: false },
    merge: { autoStageDirty: false },
    discard: { force: false },
    prune: { dryRun: false },
  }[action] ?? {})) {
    options[key] = args[key] === undefined ? fallback : args[key]
    if (typeof options[key] !== 'boolean') throw new Error(`${key} 必须是布尔值。`)
  }
  // deleteAfterMerge has a live host default instead of a static fallback. Only an
  // explicit boolean is read here; execute resolves an omitted value per dispatch.
  if (action === 'merge' && args.deleteAfterMerge !== undefined) {
    if (typeof args.deleteAfterMerge !== 'boolean') throw new Error('deleteAfterMerge 必须是布尔值。')
    options.deleteAfterMerge = args.deleteAfterMerge
  }
  if (action === 'inspect') {
    for (const [key, range] of Object.entries({ maxDiffChars: DIFF_LIMIT, maxCommits: COMMIT_LIMIT })) {
      const value = args[key] === undefined ? range.default : args[key]
      if (!Number.isInteger(value) || value < range.min || value > range.max) {
        throw new Error(`${key} 必须是 ${range.min}..${range.max} 之间的整数。`)
      }
      options[key] = value
    }
    // Keep the historical `{ maxDiffChars, maxCommits }` call shape unless a new
    // review option was explicitly requested.
    if (args.offset !== undefined) {
      if (!Number.isInteger(args.offset) || args.offset < 0) throw new Error('offset 必须是非负整数。')
      if (args.offset > 0) options.diffOffset = args.offset
    }
    if (args.statOnly !== undefined) {
      if (typeof args.statOnly !== 'boolean') throw new Error('statOnly 必须是布尔值。')
      if (args.statOnly) options.statOnly = true
    }
    if (args.paths !== undefined) options.paths = readInspectPaths(args.paths)
  }
  if (action === 'merge') {
    const { strategy = 'merge', commitMessage } = args
    if (!STRATEGIES.includes(strategy)) throw new Error('strategy 必须是 merge、squash 或 ff-only。')
    if (commitMessage !== undefined && typeof commitMessage !== 'string') {
      throw new Error('commitMessage 必须是字符串。')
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

function deliverySummary(action, record, result) {
  const label = `工作树 ${record.id}`
  const state = nextWorktreeState(record, action, result)
  if (!result.ok) {
    if (SOURCE_ANCHOR_CODES.has(result.code)) {
      return result.message ?? formatWorktreeError(result.code)
    }
    if (state === 'merge_conflict' && result.code === 'merge-conflict') {
      const files = result.conflictFiles ?? result.worktree?.conflictFiles ?? []
      const rollback = result.rollbackError ? '源仓自动回退失败，请立即核查源仓状态。' : ''
      return `${label} 合回发生冲突（${files.length} 个文件），未合回，保留现场供评审。${rollback}`
    }
    if (action === 'merge' && result.merged === true) {
      return `${label} 已合回，但清理失败：${result.message ?? '请检查工作树状态。'}\n` +
        '不要重复合并；请调用 worktree_manage(action: "discard", force: true) 清理残留目录或分支。'
    }
    if (action === 'merge' && result.code === 'worktree-already-closed' && result.message) return result.message
    return `${label} ${action === 'merge' ? '合回' : '丢弃'}未完成：${result.message ?? formatWorktreeError(result.code)}`
  }
  if (action === 'discard') return record.mergeCommit ? `${label} 已清理，交付物此前已合回。` : `${label} 已丢弃。`
  if (result.noop || result.merged === false) return `${label} 没有待合回的提交，工作树未关闭。`
  const commit = result.mergeCommit ?? result.worktree?.mergeCommit
  if (state === 'synced') {
    return `工作树 \`${record.id}\` 已合回（提交 \`${commit ?? ''}\`），并已原位对齐主线最新提交且保留可复用；继续迭代可直接用 \`send_message\` 唤醒原代理，最终交付收尾后请清理该工作树。`
  }
  return `${label} 已合回${commit ? `（提交 ${commit}）` : ''}。` + (result.cleaned === false
    ? '工作树仍保留；可调用 worktree_manage(action: "discard", force: true) 清理。' : '')
}

const LARGE_DIFF_CHARS = 24000
const LARGE_CHANGED_FILES = 8
/** Positive, read-only review routing hint shared by inspect output and settlement fingerprints. */
export const REVIEW_ROUTING_HINT =
  '审阅分流：改动量较大时，审阅可只读分流——情形路由表有匹配的审阅/验收子代理时直接按表派发为只读任务；' +
  '没有时先询问用户二选一：派发其他子代理只读审阅，或放行读取工具由主代理亲自审阅。'

function formatCommit(commit) {
  if (typeof commit === 'string') return commit ? `- ${commit}` : null
  if (commit === null || typeof commit !== 'object') return null
  const hash = commit.shortHash ?? commit.hash ?? ''
  const subject = commit.subject ?? ''
  const line = [hash, subject].filter((part) => typeof part === 'string' && part !== '').join(' ')
  return line ? `- ${line}` : null
}

function formatChangedFile(file) {
  const status = typeof file?.status === 'string' ? file.status : '?'
  const filename = typeof file?.path === 'string' ? file.path : ''
  const tracked = Number.isFinite(file?.added) || Number.isFinite(file?.deleted)
  const counts = tracked
    ? `（+${Number.isFinite(file.added) ? file.added : 0}/-${Number.isFinite(file.deleted) ? file.deleted : 0}）`
    : '（二进制）'
  return `- ${status} ${filename}${counts}`
}

function needsReviewRouting({ diffTotalChars, changedFiles, diffTruncated, paths }) {
  const filtered = Array.isArray(paths) && paths.length > 0
  return diffTotalChars > LARGE_DIFF_CHARS || changedFiles.length >= LARGE_CHANGED_FILES || (diffTruncated && !filtered)
}

function renderInspectFailure(record, result) {
  return `检查工作树 ${record.id} 失败：${result.message ?? formatWorktreeError(result.code)}`
}

/** Render everything the model can see; `render` exposes `content`, never raw details. */
function renderInspect(record, result, args = {}) {
  if (!result.ok) return renderInspectFailure(record, result)
  const headline = result.exists === false ? '目录已不存在。'
    : `新增提交 ${result.aheadCount ?? result.commits?.length ?? 0} 个` +
      `${result.dirty ? '，有未提交改动' : ''}${result.diffTruncated ? '，差异已截断' : ''}。`
  const header = `工作树 ${record.id}（分支 ${record.branch ?? '未知'}）：${headline}`
  if (result.exists === false) return header

  const lines = [header]
  const worktreePath = result.worktree?.worktreePath ?? record.worktreePath ?? null
  if (worktreePath) lines.push('', `工作树目录：${worktreePath}`)

  const commits = Array.isArray(result.commits) ? result.commits.map(formatCommit).filter(Boolean) : []
  if (commits.length > 0) lines.push('', `提交（${commits.length} 条）：`, ...commits)

  const changedFiles = Array.isArray(result.changedFiles) ? result.changedFiles : []
  const untracked = Array.isArray(result.untrackedFiles) ? result.untrackedFiles : []
  const staged = Array.isArray(result.stagedFiles) ? result.stagedFiles : []
  const unstaged = Array.isArray(result.unstagedFiles) ? result.unstagedFiles : []
  if (Array.isArray(result.changedFiles)) {
    const added = changedFiles.reduce((sum, file) => sum + (Number.isFinite(file?.added) ? file.added : 0), 0)
    const deleted = changedFiles.reduce((sum, file) => sum + (Number.isFinite(file?.deleted) ? file.deleted : 0), 0)
    lines.push('', `文件改动（${changedFiles.length} 个已跟踪文件，+${added}/-${deleted}）：`,
      ...changedFiles.map(formatChangedFile))
  }
  if (untracked.length > 0) lines.push(`未跟踪文件（${untracked.length} 个）：${untracked.join('、')}`)
  if (staged.length > 0) lines.push(`已暂存未提交：${staged.join('、')}`)
  if (unstaged.length > 0) lines.push(`未暂存改动：${unstaged.join('、')}`)
  const diffStat = typeof result.diffStat === 'string' ? result.diffStat.trimEnd() : ''
  if (diffStat) lines.push('', '差异统计：', diffStat)

  const statOnly = args?.statOnly === true
  const patch = typeof result.diffPatch === 'string' ? result.diffPatch : ''
  if (statOnly) {
    lines.push('', '差异正文：仅展示提交、统计与文件清单（statOnly），本次未生成差异正文。')
  } else if (patch) {
    lines.push('', '差异正文：', patch)
  }

  const nextOffset = Number.isInteger(result.nextDiffOffset) ? result.nextDiffOffset : null
  if (result.diffTruncated === true || nextOffset !== null) {
    const offset = Number.isInteger(result.diffOffset) && result.diffOffset >= 0 ? result.diffOffset : 0
    const end = offset + patch.length
    const total = Number.isFinite(result.diffTotalChars) ? `总字符数 ${result.diffTotalChars}` : '总字符数未知'
    const next = nextOffset !== null && nextOffset >= 0 ? `用 offset: ${nextOffset} 续读下一页` : '用更大的 offset 续读'
    const target = worktreePath ? `或直接读取工作树目录 ${worktreePath} 下的文件` : '或直接读取工作树目录下的文件'
    lines.push('', `分页续读：已展示字符区间 [${offset}, ${end})，${total}；各页按 offset 顺序拼接即可无损还原完整差异。` +
      `可用 paths 只查看指定路径的差异，${next}，${target}。`)
  }

  if (needsReviewRouting({
    diffTotalChars: Number.isFinite(result.diffTotalChars) ? result.diffTotalChars : 0,
    changedFiles, diffTruncated: result.diffTruncated === true, paths: args?.paths,
  })) lines.push('', REVIEW_ROUTING_HINT)
  return lines.join('\n')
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
  worktrees,
  timeline = null,
  toolName = WORKTREE_MANAGE_TOOL,
  isRootAgent,
  onClosed,
  defineTool = (definition) => definition,
  resolveWorkingDirectory,
  resolveDeleteAfterMerge,
} = {}) {
  const guidance = toolGuidanceFor(toolName)
  return defineTool({
    name: toolName,
    ...(guidance && { guidance }),
    description: '仅根代理可用：列出、检查、合回、丢弃或清理 Git 工作树。',
    parameters: {
      action: { type: 'string', enum: ACTIONS, required: true, description: '要执行的工作树操作。' },
      worktreeId: { type: 'string', description: '工作树 ID；inspect、merge、discard 需要此项或 childId。' },
      childId: { type: 'string', description: '子代理 ID；未提供 worktreeId 时用于定位工作树。' },
      includeClosed: { type: 'boolean', default: false, description: 'list 是否包含已合回或已丢弃的工作树。' },
      // The host's author schema does not support minimum/maximum; enforce ranges in execute.
      maxDiffChars: { type: 'integer', default: DIFF_LIMIT.default, description: 'inspect 返回的 diff 字符上限（1000..64000）。' },
      maxCommits: { type: 'integer', default: COMMIT_LIMIT.default, description: 'inspect 返回的提交条数上限（1..100）。' },
      paths: {
        type: 'array', items: { type: 'string' },
        description: 'inspect 可选：只查看这些相对路径的差异；每项为非空字符串，不含 NUL，且不以 - 开头。',
      },
      offset: { type: 'integer', default: 0, description: 'inspect 可选：差异正文起始字符偏移（非负整数），按 nextDiffOffset 分页续读。' },
      statOnly: { type: 'boolean', default: false, description: 'inspect 可选：只返回提交、统计与文件清单，跳过差异正文。' },
      strategy: { type: 'string', enum: STRATEGIES, default: 'merge', description: '合回策略。' },
      commitMessage: { type: 'string', description: '可选：用于合回或自动提交的消息。' },
      autoStageDirty: { type: 'boolean', default: false, description: 'merge 是否自动暂存并提交隔离目录中的未提交改动。' },
      deleteAfterMerge: { type: 'boolean', description: '成功合回后是否删除隔离目录及分支；省略时按当前调度设置决定（默认关闭以保留并原位对齐主线供直接复用，最终交付收尾时可显式传 true 清理）。' },
      force: { type: 'boolean', default: false, description: 'discard 是否强制丢弃未提交或未合回的工作。' },
      dryRun: { type: 'boolean', default: false, description: 'prune 是否仅预览孤立项，不执行删除。' },
    },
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
      if (typeof isRootAgent !== 'function' || isRootAgent(exec) !== true) {
        throw new Error(`仅根代理可调用 ${toolName}。`)
      }
      const parentId = exec?.agent?.id
      if (!isId(parentId)) throw new Error(`${toolName} 无法识别调用代理的会话 ID，拒绝操作。`)

      const { action, worktreeId, childId } = args ?? {}
      if (!ACTIONS.includes(action)) throw new Error('action 必须是 list、inspect、merge、discard 或 prune。')
      for (const [key, value] of Object.entries({ worktreeId, childId })) {
        if (value !== undefined && !isId(value)) throw new Error(`${key} 必须是非空字符串。`)
      }
      const options = readOptions(args, action)
      if (action === 'list') {
        const rows = await worktrees.list({ parentId, ...options })
        const owned = rows.filter((row) => row?.parentId === parentId &&
          (options.includeClosed || !CLOSED_STATES.has(row.state)))
        const text = [`当前会话有 ${owned.length} 棵工作树。`,
          ...owned.map((row) => `- ${row.id}：${row.state}（分支 ${row.branch ?? '未知'}）`)].join('\n')
        return toolResult(action, text, { ok: true, worktrees: owned, total: owned.length })
      }
      if (action === 'prune') {
        const repoRoot = dispatchCwd({}, exec, resolveWorkingDirectory)
        if (!repoRoot) throw new Error(`${toolName} 无法识别当前会话工作目录，拒绝清理。`)
        const result = await worktrees.prune({ repoRoot, ...options })
        const text = !result.ok ? `清理失败：${result.message ?? formatWorktreeError(result.code)}`
          : options.dryRun ? `清理预览：发现 ${result.orphans?.length ?? 0} 个孤立项，未执行删除。`
            : `清理完成：工作树 ${result.prunedWorktrees?.length ?? 0} 棵，分支 ${result.prunedBranches?.length ?? 0} 个，错误 ${result.errors?.length ?? 0} 项。`
        return toolResult(action, text, result)
      }

      const id = worktreeId || childId
      if (!id) throw new Error(`${action} 需要提供 worktreeId 或 childId。`)
      const record = await worktrees.getByWorktreeOrChild(id)
      if (!record) return toolResult(action, '未找到工作树记录。', { ok: false, code: 'worktree-not-found' })
      if (record.parentId && record.parentId !== parentId) throw new Error('拒绝访问不属于当前根代理的工作树。')

      let result
      if (action === 'merge') {
        const callerCwd = dispatchCwd({}, exec, resolveWorkingDirectory)
        // A truthy static schema default would make the host materialize `true` for
        // callers and hide the session's live cleanup policy. Resolve it here instead.
        const deleteAfterMerge = typeof args?.deleteAfterMerge === 'boolean' ? args.deleteAfterMerge
          : (typeof resolveDeleteAfterMerge === 'function' ? Boolean(resolveDeleteAfterMerge(exec)) : true)
        const keepReusable = !deleteAfterMerge && !record.batchId
        result = await worktrees.merge(record.id, {
          ...options, deleteAfterMerge, ...(keepReusable ? { keepReusable: true } : {}),
          ...(callerCwd ? { callerCwd } : {}),
        })
      } else {
        result = await worktrees[action](record.id, options)
      }
      if (action === 'inspect') {
        return toolResult(action, renderInspect(record, result, args), result)
      }
      syncDelivery(timeline, record, action, result)
      // A synced worktree remains bound and reusable, so it is not closed yet.
      const state = nextWorktreeState(record, action, result)
      if ((result.merged === true && state !== 'synced') || state === 'discarded') onClosed?.(record)
      return toolResult(action, deliverySummary(action, record, result), result)
    },
  })
}
