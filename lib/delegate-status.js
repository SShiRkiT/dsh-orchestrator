import { renderDeliverySummary } from './delivery-summary.js'
import { isReuseArchived, isRetired } from './reuse-policy.js'
import { toolGuidanceFor } from './rules.js'
import { ACTION_HANDLERS, rejectBatchOnlyParams } from './delegate-status-actions.js'

export const DEFAULT_DELEGATE_STATUS_TOOL_NAME = 'delegate_status'

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 64

function renderResultPage({ batchId, owner, opened, page }) {
  const persistent = opened?.persistent === true
  const domainName = opened?.domainName ?? null
  const storage = persistent ? 'persistent' : 'memory'
  const nextOffset = page.nextOffset
  const next = nextOffset === null
    ? 'nextOffset: null（已读到末尾）'
    : 'nextOffset: ' + nextOffset + '（还有未读内容，请带同一 batchId 并以上一页的 nextOffset 作为 offset 继续调用 action: "result"）'
  const mode = persistent ? '持久化存储（domainName: ' + domainName + '）' : '内存模式（未启用持久化存储，服务重启后不保留）'
  const lines = [
    '批量成果 ' + batchId + ' · 视图 ' + page.view + ' · ' + mode + ' · 本页 offset ' + page.offset + ' / limit ' + page.limit + ' / totalChars ' + page.totalChars,
    '本页为原始 JSON 片段（text），逐页拼接后再 JSON.parse；' + next,
  ]
  if (nextOffset === null) lines.push('已读完该视图。失败项或部分结果不代表需要整体重做：先据已保存成果判断，仅确认缺失且符合门禁时才复用或重派，勿重做已保存工作。')
  lines.push('--- 原始 JSON 片段 ---', page.text, '--- 片段结束 ---', next)
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    details: {
      action: 'result', owner, batchId, text: page.text, meta: page.meta, view: page.view,
      storage, persistent, domainName, offset: page.offset, limit: page.limit,
      nextOffset, totalChars: page.totalChars, complete: nextOffset === null,
    },
  }
}

function formatRoute(route) {
  if (route === null || typeof route !== 'object') return ''
  const provider = typeof route.provider === 'string' ? route.provider.trim() : ''
  const model = typeof route.model === 'string' ? route.model.trim() : ''
  if (!provider || !model) return ''
  const effort = typeof route.reasoningEffort === 'string' && route.reasoningEffort.trim() !== ''
    ? `（推理强度 ${route.reasoningEffort.trim()}）` : ''
  return `${provider}/${model}${effort}`
}

// Only append diagnostics when there is something new to show, so legacy rows render exactly as before.
function diagnosticSuffix(item) {
  const route = formatRoute(item.activeRoute)
  const retryCount = Number.isFinite(item.retryCount) && item.retryCount > 0 ? item.retryCount : 0
  const fallbackCount = Number.isFinite(item.fallbackCount) && item.fallbackCount > 0 ? item.fallbackCount : 0
  const failureCode = typeof item.lastFailureCode === 'string' && item.lastFailureCode !== '' ? item.lastFailureCode : ''
  const retired = Number.isFinite(item.retiredAt) && item.retiredAt >= 0
  if (!route && retryCount === 0 && fallbackCount === 0 && !failureCode && !retired) return ''
  const parts = []
  if (route) parts.push(`当前模型 ${route}`)
  if (retryCount > 0) {
    const max = Number.isSafeInteger(item.maxRetries) && item.maxRetries >= 0 ? `/${item.maxRetries}` : ''
    parts.push(`同模型自动重试 ${retryCount}${max} 次`)
  }
  if (fallbackCount > 0) parts.push(`自动回退 ${fallbackCount} 次`)
  if (failureCode || Number.isFinite(item.lastFailureStatus)) {
    const failure = [failureCode, Number.isFinite(item.lastFailureStatus) ? `HTTP ${item.lastFailureStatus}` : '']
      .filter(Boolean).join(' / ')
    parts.push(`最近失败 ${failure}`)
  }
  if (retryCount > 0 && typeof item.lastRetryReason === 'string' && item.lastRetryReason !== '') {
    parts.push(`最近重试原因 ${item.lastRetryReason}`)
  }
  if (retired) parts.push('已退役，不再复用')
  return ` 诊断：${parts.join('；')}。`
}

function renderStatus({ total, counts, items }) {
  const lines = [
    `委派状态：共 ${total} 条，本次显示 ${items.length} 条。`,
    `运行中 ${counts.running}，已结束 ${counts.ended}，工作树待评审 ${counts.worktreePendingReview}。`,
  ]
  if (items.length === 0) lines.push('当前会话没有符合条件的委派记录。')
  for (const item of items) {
    const { childId, agentName, label, dispatchState, leaseState, worktree, pendingNextTurn } = item
    const address = agentName ? `（${agentName}）` : ''
    const delivery = worktree ? ` [wt:${worktree.id} ${worktree.state}]` : ''
    lines.push(`【${childId}】${address}${label ?? '未命名任务'}：执行 ${dispatchState}，租约 ${leaseState}。` +
      delivery + (pendingNextTurn ? ' 下一轮配置待应用。' : '') + diagnosticSuffix(item))
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function cloneRouteList(routes) {
  return routes.map((route) => route !== null && typeof route === 'object' && !Array.isArray(route)
    ? { ...route } : route)
}

/**
 * Annotate reuse state and (optionally) the bound fallback whitelist on query rows.
 * Retired wins over archived: a retired delegate never re-enters the reuse pool.
 */
function annotateItems(details, timeline, config, now, wakeActionFor, parent, fallbackWhitelistFor) {
  const timeoutMinutes = config?.childReusePolicy === 'independent' ? 0 : config?.childIdleTimeoutMinutes
  const clock = { now: now(), timeoutMinutes }
  const items = details.items.map((item) => {
    const row = details.action === 'summary' ? timeline.get?.(details.parentId, item.childId) : item
    let next = item
    if (isRetired(row) || isRetired(item)) {
      next = { ...next, reuseStatus: 'retired' }
    } else if (isReuseArchived(row, clock)) {
      const phase = item.evidence?.actionPhase ?? wakeActionFor?.(row)?.phase
      if (!phase || phase === 'done') next = { ...next, reuseStatus: 'archived' }
    }
    if (typeof fallbackWhitelistFor === 'function') {
      let candidates
      try {
        // Prefer the contextual (parent, item) contract; a one-argument callback
        // receives the annotated item, which is what most callers need.
        candidates = fallbackWhitelistFor.length >= 2
          ? fallbackWhitelistFor(parent, next)
          : fallbackWhitelistFor(next)
      } catch {
        candidates = undefined
      }
      if (Array.isArray(candidates) && candidates.length > 0) {
        next = { ...next, fallbackWhitelist: cloneRouteList(candidates) }
      }
    }
    return next
  })
  return items.some((item, index) => item !== details.items[index]) ? { ...details, items } : details
}

/** Render status guidance for the current session. @param {object} options @returns {string} */
export function describeDelegateStatus({ childReusePolicy } = {}) {
  return '仅限本根会话，按 action 选参，勿混传。完成、部分成功或中断通知后先用 result 收完已存成果，勿重做；仅确认缺失且符合门禁才补派。' +
    (childReusePolicy === 'independent' ? '独立模式禁止编辑闲置子代理。' : '保存闲置子代理下一轮配置不算交接，用 send_message 续跑。')
}

/**
 * 创建根会话委派工具：query/summary 只读，source 核对用户原文，edit 保存下一轮配置、主动换模型或退役。
 * 显式只读 action 可忽略无害编辑参数 writeScope / readOnly，并返回提示及 ignoredParams；
 * 受控换模型 / 退役等有副作用语义的 edit 参数在 query / summary 下直接拒绝。
 */
export function createDelegateStatusTool({
  timeline, editNextTurn, wakeActionFor, toolName = DEFAULT_DELEGATE_STATUS_TOOL_NAME, isRootAgent,
  resolveSessionConfig, now = Date.now,
  switchModel, retireChild, renameDelegate, fallbackWhitelistFor, beforeWriteAndModelEdit,
  batchResults, batchJobs, readChildResult,
  defineTool = (definition) => definition,
} = {}) {
  const deps = {
    timeline, editNextTurn, wakeActionFor, resolveSessionConfig, now,
    switchModel, retireChild, renameDelegate, fallbackWhitelistFor, beforeWriteAndModelEdit,
    batchResults, batchJobs, readChildResult,
  }
  const guidance = toolGuidanceFor(toolName)

  return defineTool({
    name: toolName,
    ...(guidance && { guidance }),
    description: describeDelegateStatus(),
    parameters: {
      action: { type: 'string', enum: ['query', 'summary', 'edit', 'result', 'cancel', 'source'], description: 'query 查状态/写租约/工作树；summary 汇总；edit 改配置；cancel 停活动 Job，保留成果。' },
      seq: { type: 'integer', description: 'source 核对原文，默认最新。' },
      childId: { type: 'string', description: 'query/summary 可选，edit 必填；result 与 batchId 二选一，读子代理多轮完整报告。' },
      includeCompleted: { type: 'boolean', default: true, description: '仅 query/summary。' },
      limit: {
        type: 'integer',
        // The host author schema supports enum, not minimum/maximum.
        enum: Array.from({ length: MAX_LIMIT }, (_, index) => index + 1),
        default: DEFAULT_LIMIT,
        description: '仅 query/summary。',
      },
      writeScope: {
        type: 'array', items: { type: 'string' },
        description: '仅 edit，相对其 cwd。闲置时替换下一轮范围，切只读时省略或传空数组。运行中仅可写子代理单传扩域，取并集不收窄，冲突则拒绝；send_message 补充。',
      },
      readOnly: { type: 'boolean', description: '仅 edit 闲置时设置，省略沿用；不能筛选。' },
      isolation: {
        type: 'string',
        enum: ['auto', 'worktree', 'shared'],
        description: '仅 edit 闲置：auto 按设置，shared 回源，worktree 复用或新建。',
      },
      provider: { type: 'string', description: '仅 edit 按情形表选模。' },
      model: { type: 'string', description: '仅 edit 换模。' },
      reasoning_effort: { type: 'string', description: '仅 edit，off 视为省略。' },
      description: { type: 'string', description: '仅 edit 闲置：更新任务名。' },
      retire: { type: 'boolean', description: '仅 edit，true 退出复用池；运行中先中断，不清理工作树，不与其他修改同传。' },
      batchId: { type: 'string', description: 'result/cancel 必填；与 childId 二选一，读批次成果。' },
      itemIndex: { type: 'integer', description: '仅 result+batchId，从 0 起。' },
      stageIndex: { type: 'integer', description: '仅 result+batchId。' },
      offset: { type: 'integer', description: '仅 result，从 0 开始，nextOffset 续读至 null。' },
      pageSize: { type: 'integer', description: '仅 result，16..16000，默认12000，不保证填满。' },
      turn: { type: 'integer', description: '仅 result+childId，从 1 起，默认最近轮。' },
      reason: { type: 'string', description: '仅 cancel。' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          content: {
            type: 'array', items: {
              type: 'object', additionalProperties: false,
              properties: { type: { type: 'string', const: 'text' }, text: { type: 'string' } },
            },
          },
          details: { type: 'object', additionalProperties: true },
        },
      },
      render: (_args, value) => value.content,
    },
    isConcurrencySafe: () => false,
    async execute(rawArgs, exec) {
      const parent = exec?.agent
      // Never authorize against a caller-supplied parent id.
      const parentId = parent?.id
      if (typeof parentId !== 'string' || parentId.trim() === '') {
        throw new Error(`${toolName} 无法识别调用代理的会话 ID，拒绝操作。`)
      }
      if (isRootAgent !== undefined && (typeof isRootAgent !== 'function' || !isRootAgent(parent))) {
        throw new Error(`${toolName} 仅限根代理调用。`)
      }
      const args = rawArgs ?? {}
      if (Object.hasOwn(args, 'parentId')) {
        throw new Error(`${toolName} 不接受 parentId 参数，只能操作调用方自己的委派记录。`)
      }
      // The stored batch is owned by the real caller's root session, never by an argument.
      const { action = 'query' } = args
      const handler = typeof action === 'string' && Object.hasOwn(ACTION_HANDLERS, action)
        ? ACTION_HANDLERS[action]
        : null
      if (!handler) {
        if (args.childId !== undefined && (typeof args.childId !== 'string' || args.childId.trim() === '')) {
          throw new Error('childId 必须是非空字符串。')
        }
        // Keep the existing validation precedence for an unknown action with batch-only arguments.
        rejectBatchOnlyParams(action, args)
        throw new Error('action 必须是 query、summary 或 edit；读取批量成果用 result，取消活动 Job 用 cancel。')
      }
      return handler({
        parent,
        parentId,
        batchOwner: parent.session?.id ?? parent.id,
        action,
        args,
        exec,
        deps,
        renderResultPage,
        renderDeliverySummary,
        renderStatus,
        annotateItems,
      })
    },
  })
}
