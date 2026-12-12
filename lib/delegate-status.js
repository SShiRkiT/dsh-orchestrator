import { renderDeliverySummary } from './delivery-summary.js'
import { isReuseArchived } from './reuse-policy.js'

export const DEFAULT_DELEGATE_STATUS_TOOL_NAME = 'delegate_status'

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 64

function renderStatus({ total, counts, items }) {
  const lines = [
    `委派状态：共 ${total} 条，本次显示 ${items.length} 条。`,
    `运行中 ${counts.running}，已结束 ${counts.ended}，工作树待评审 ${counts.worktreePendingReview}。`,
  ]
  if (items.length === 0) lines.push('当前会话没有符合条件的委派记录。')
  for (const { childId, agentName, label, dispatchState, leaseState, worktree, pendingNextTurn } of items) {
    const address = agentName ? `（${agentName}）` : ''
    const delivery = worktree ? ` [wt:${worktree.id} ${worktree.state}]` : ''
    lines.push(`【${childId}】${address}${label ?? '未命名任务'}：执行 ${dispatchState}，租约 ${leaseState}。` +
      delivery + (pendingNextTurn ? ' 下一轮配置待应用。' : ''))
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function annotateArchived(details, timeline, config, now, wakeActionFor) {
  const timeoutMinutes = config?.childReusePolicy === 'independent' ? 0 : config?.childIdleTimeoutMinutes
  const clock = { now: now(), timeoutMinutes }
  const items = details.items.map((item) => {
    const row = details.action === 'summary' ? timeline.get?.(details.parentId, item.childId) : item
    if (!isReuseArchived(row, clock)) return item
    const phase = item.evidence?.actionPhase ?? wakeActionFor?.(row)?.phase
    if (phase && phase !== 'done') return item
    return { ...item, reuseStatus: 'archived' }
  })
  return items.some((item, index) => item !== details.items[index]) ? { ...details, items } : details
}

/** Render status guidance for the current session. @param {object} options @returns {string} */
export function describeDelegateStatus({ childReusePolicy } = {}) {
  return '查询本根会话的委派、写租约和工作树状态（query / summary），勿轮询。query/summary 为只读查询，请勿传 writeScope 或 readOnly；' +
    (childReusePolicy === 'independent'
      ? '独立模式下不要用 edit 或 send_message 续跑已结算的子代理。'
      : 'edit 必填 childId，仅保存闲置子代理的下一轮配置，不算交接；保存后用 send_message 续跑。')
}

/**
 * 创建根会话委派工具：query/summary 只读，edit 仅保存下一轮配置。
 * 显式只读 action 可忽略无害编辑参数，并返回提示及 ignoredParams。
 */
export function createDelegateStatusTool({
  timeline, editNextTurn, wakeActionFor, toolName = DEFAULT_DELEGATE_STATUS_TOOL_NAME, isRootAgent,
  resolveSessionConfig, now = Date.now,
  defineTool = (definition) => definition,
} = {}) {
  return defineTool({
    name: toolName,
    description: describeDelegateStatus(),
    parameters: {
      action: { type: 'string', enum: ['query', 'summary', 'edit'], description: '默认 query。query 查状态，summary 按交付状态汇总证据，edit 保存闲置子代理下一轮配置。' },
      childId: { type: 'string', description: '子代理 ID；query/summary 可选用于精确查询，edit 必填。' },
      includeCompleted: { type: 'boolean', default: true, description: '[仅 query/summary] 是否包含执行已结束的子代理。' },
      limit: {
        type: 'integer',
        // The host author schema supports enum, not minimum/maximum.
        enum: Array.from({ length: MAX_LIMIT }, (_, index) => index + 1),
        default: DEFAULT_LIMIT,
        description: `[仅 query/summary] 最多返回条数（1..${MAX_LIMIT}，默认 ${DEFAULT_LIMIT}）。`,
      },
      writeScope: {
        type: 'array', items: { type: 'string' },
        description: '[仅 edit] 替换下一轮写路径，基于子代理执行目录；切换只读时省略或传空数组。query/summary 必须省略，勿传 []。',
      },
      readOnly: { type: 'boolean', description: '[仅 edit] 设置下一轮是否只读，省略沿用原设置。query/summary 必须省略，不支持按此筛选，勿传 true/false。' },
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
    async execute(args, exec) {
      const parent = exec?.agent
      // Never authorize against a caller-supplied parent id.
      const parentId = parent?.id
      if (typeof parentId !== 'string' || parentId.trim() === '') {
        throw new Error(`${toolName} 无法识别调用代理的会话 ID，拒绝操作。`)
      }
      if (isRootAgent !== undefined && (typeof isRootAgent !== 'function' || !isRootAgent(parent))) {
        throw new Error(`${toolName} 仅限根代理调用。`)
      }
      if (Object.hasOwn(args ?? {}, 'parentId')) {
        throw new Error(`${toolName} 不接受 parentId 参数，只能操作调用方自己的委派记录。`)
      }
      const { action = 'query', childId, includeCompleted = true, limit = DEFAULT_LIMIT, writeScope, readOnly } = args ?? {}
      if (childId !== undefined && (typeof childId !== 'string' || childId.trim() === '')) {
        throw new Error('childId 必须是非空字符串。')
      }
      if (action === 'edit') {
        if (!childId) throw new Error('edit 必须指定 childId。')
        if (readOnly === undefined && writeScope === undefined) throw new Error('edit 至少需要提供 writeScope 或 readOnly。')
        if (readOnly !== undefined && typeof readOnly !== 'boolean') throw new Error('readOnly 必须是布尔值。')
        if (writeScope !== undefined && !Array.isArray(writeScope)) throw new Error('writeScope 必须是路径数组。')
        if (!editNextTurn) throw new Error('当前环境不支持编辑委派配置。')
        const details = await editNextTurn(parent, childId.trim(), { writeScope, readOnly }, exec.signal)
        return {
          content: [{ type: 'text', text: `已保存 ${childId} 的下一轮配置。请用 send_message 唤醒同一子代理。` }],
          details: { action, ...details },
        }
      }
      if (action !== 'query' && action !== 'summary') throw new Error('action 必须是 query、summary 或 edit。')
      const explicitAction = args?.action !== undefined
      const providedEditParams = [readOnly !== undefined && 'readOnly', writeScope !== undefined && 'writeScope'].filter(Boolean)
      let ignoredParams = []
      if (providedEditParams.length > 0) {
        if (!explicitAction) {
          throw new Error(`未指定 action（默认只读 query），不接受仅用于 edit 的参数：${providedEditParams.join('、')}。若要查询，请移除 ${providedEditParams.join('、')}（不要传 false/true 或 []）后重试；若要修改子代理下一轮配置，请显式传入 action: "edit" 与 childId。`)
        }
        const harmlessReadOnly = readOnly === undefined || typeof readOnly === 'boolean'
        const harmlessWriteScope = writeScope === undefined || (Array.isArray(writeScope) && writeScope.length === 0)
        if (!harmlessReadOnly || !harmlessWriteScope) {
          throw new Error(`action="${action}" 为只读查询，不接受仅用于 edit 的参数：${providedEditParams.join('、')}。若要查询，请移除 ${providedEditParams.join('、')} 后重试；若要修改子代理下一轮配置，请改为 action: "edit" 并传入 childId。`)
        }
        ignoredParams = providedEditParams
      }
      if (typeof includeCompleted !== 'boolean') throw new Error('includeCompleted 必须是布尔值。')
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        throw new Error(`limit 必须是 1..${MAX_LIMIT} 之间的整数。`)
      }
      const result = action === 'summary'
        ? timeline.queryDelivery(parentId, { childId, includeCompleted, limit, wakeActionFor })
        : timeline.queryParent(parentId, { childId, includeCompleted, limit })
      const details = annotateArchived(result, timeline, resolveSessionConfig?.(parent), now, wakeActionFor)
      const content = action === 'summary' ? renderDeliverySummary(details) : renderStatus(details)
      const archived = details.items.filter((item) => item.reuseStatus === 'archived')
      if (archived.length) {
        content[0].text += `\n已闲置超时归档，不再复用，请新建子代理：${archived.map((item) => item.childId).join('、')}。`
      }
      if (ignoredParams.length === 0) return { content, details }
      content[0].text = `提示：action="${action}" 为只读查询，已忽略仅用于 edit 的参数（${ignoredParams.join('、')}）；未修改子代理配置，也未按 readOnly 筛选。下次查询请省略这些字段；如需修改下一轮配置，请改用 action: "edit"。\n${content[0].text}`
      return { content, details: { ...details, ignoredParams } }
    },
  })
}
