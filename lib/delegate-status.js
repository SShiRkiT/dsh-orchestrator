import { renderDeliverySummary } from './delivery-summary.js'
import { isReuseArchived, isRetired } from './reuse-policy.js'
import { toolGuidanceFor } from './rules.js'

export const DEFAULT_DELEGATE_STATUS_TOOL_NAME = 'delegate_status'

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 64
const CONTROL_PARAMETERS = ['provider', 'model', 'reasoning_effort', 'retire']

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
  const hasDiagnostic = Boolean(route) || retryCount > 0 || fallbackCount > 0 || Boolean(failureCode) || retired
  if (!hasDiagnostic) return ''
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
  const live = '对运行中的可写子代理仅传 writeScope 时实时增量扩展写作用域（自动与原范围合并取并集、不收窄，写租约冲突时拒绝，生效后用 send_message 补充新任务要求；运行中不支持切 readOnly，只读子代理也不能扩域）。'
  return '查询本根会话的委派、写租约和工作树状态（query / summary），勿轮询。query/summary 为只读查询，请勿传 writeScope 或 readOnly，也不接受 provider、model、reasoning_effort、retire 等仅用于 edit 的参数；' +
    (childReusePolicy === 'independent'
      ? '独立模式下不要用 edit 保存已结算（闲置）子代理的下一轮配置，也不要用 send_message 续跑它们；' + live
      : 'edit 必填 childId：仅传 writeScope / readOnly 时保存闲置子代理的下一轮配置（替换原范围或切为只读，不算交接，保存后用 send_message 续跑）；' + live +
        '传 provider + model（可带 reasoning_effort）时仅可切换至该子代理绑定回退白名单内的路由；传 retire: true 时退役该子代理并退出复用池（运行中先中断，既有 Worktree 仍需显式用 worktree_manage 评审或丢弃）。')
}

/**
 * 创建根会话委派工具：query/summary 只读，edit 保存下一轮配置、在白名单内换模型或退役。
 * 显式只读 action 可忽略无害编辑参数 writeScope / readOnly，并返回提示及 ignoredParams；
 * 受控换模型 / 退役等有副作用语义的 edit 参数在 query / summary 下直接拒绝。
 */
export function createDelegateStatusTool({
  timeline, editNextTurn, wakeActionFor, toolName = DEFAULT_DELEGATE_STATUS_TOOL_NAME, isRootAgent,
  resolveSessionConfig, now = Date.now,
  switchModel, retireChild, fallbackWhitelistFor, beforeWriteAndModelEdit,
  defineTool = (definition) => definition,
} = {}) {
  const guidance = toolGuidanceFor(toolName)
  return defineTool({
    name: toolName,
    ...(guidance && { guidance }),
    description: describeDelegateStatus(),
    parameters: {
      action: { type: 'string', enum: ['query', 'summary', 'edit'], description: '默认 query。query 查状态，summary 按交付状态汇总证据，edit 保存闲置子代理下一轮配置、对运行中可写子代理实时增量扩展 writeScope、在白名单内受控换模型或 retire: true 退役。' },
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
        description: '[仅 edit] 基于子代理执行目录：对闲置子代理替换下一轮写路径（切只读时省略或传空数组）；对运行中可写子代理实时增量扩展，自动与原生效范围合并取并集、不收窄，与其他写租约冲突时拒绝，生效后用 send_message 补充新任务要求。query/summary 必须省略，勿传 []。',
      },
      readOnly: { type: 'boolean', description: '[仅 edit] 设置下一轮是否只读，省略沿用原设置。query/summary 必须省略，不支持按此筛选，勿传 true/false。' },
      provider: { type: 'string', description: '[仅 edit] 受控换模型的目标 provider，必须与 model 成对提供，且目标必须在子代理绑定的回退白名单内；query/summary 必须省略。' },
      model: { type: 'string', description: '[仅 edit] 受控换模型的目标 model，必须与 provider 成对提供，且目标必须在子代理绑定的回退白名单内；query/summary 必须省略。' },
      reasoning_effort: { type: 'string', description: '[仅 edit] 换模型时可选的目标推理强度，去除首尾空白且 "off" 等价于省略；query/summary 必须省略。' },
      retire: { type: 'boolean', description: '[仅 edit] 传 true 退役该子代理并退出复用池（运行中先中断），不得与 writeScope、readOnly 或换模型参数混传；退役后既有 Worktree 仍需显式 worktree_manage 评审或丢弃；query/summary 必须省略。' },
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
      const {
        action = 'query', childId, includeCompleted = true, limit = DEFAULT_LIMIT,
        writeScope, readOnly, provider, model, reasoning_effort: reasoningEffort, retire,
      } = args ?? {}
      if (childId !== undefined && (typeof childId !== 'string' || childId.trim() === '')) {
        throw new Error('childId 必须是非空字符串。')
      }
      if (action === 'edit') {
        if (!childId) throw new Error('edit 必须指定 childId。')
        if (retire !== undefined && typeof retire !== 'boolean') throw new Error('retire 必须是布尔值。')
        if (provider !== undefined && typeof provider !== 'string') throw new Error('provider 必须是字符串。')
        if (model !== undefined && typeof model !== 'string') throw new Error('model 必须是字符串。')
        if (reasoningEffort !== undefined && typeof reasoningEffort !== 'string') throw new Error('reasoning_effort 必须是字符串。')
        if (readOnly !== undefined && typeof readOnly !== 'boolean') throw new Error('readOnly 必须是布尔值。')
        if (writeScope !== undefined && !Array.isArray(writeScope)) throw new Error('writeScope 必须是路径数组。')
        const trimmedChildId = childId.trim()
        if (retire === true) {
          const conflicts = [
            writeScope !== undefined && 'writeScope', readOnly !== undefined && 'readOnly',
            provider !== undefined && 'provider', model !== undefined && 'model',
            reasoningEffort !== undefined && 'reasoning_effort',
          ].filter(Boolean)
          if (conflicts.length > 0) {
            throw new Error(`retire: true 不能与 ${conflicts.join('、')} 同时使用；请分两次调用 edit。`)
          }
          if (typeof retireChild !== 'function') throw new Error('当前环境不支持退役子代理。')
          const retired = await retireChild(parent, trimmedChildId, exec.signal)
          const retainedHint = retired?.retainedWorktree?.id
            ? `\n该子代理仍保留已同步工作树 ${retired.retainedWorktree.id}（state: synced），确认不再需要后可调用 worktree_manage(action: "discard", worktreeId: "${retired.retainedWorktree.id}") 清理。`
            : ''
          return {
            content: [{ type: 'text', text: `已退役 ${trimmedChildId}，该子代理退出复用池，不再被复用，请改用 delegate 干净重派。既有 Worktree 仍需显式调用 worktree_manage 评审或丢弃。${retainedHint}` }],
            details: { action, childId: trimmedChildId, retired: true, ...(retired && typeof retired === 'object' ? retired : {}) },
          }
        }
        const wantsWrite = writeScope !== undefined || readOnly !== undefined
        const wantsSwitch = provider !== undefined || model !== undefined || reasoningEffort !== undefined
        if (!wantsWrite && !wantsSwitch) {
          if (retire === false) {
            throw new Error('retire 仅支持传 true 以退役子代理；如无需退役请省略 retire，并提供 writeScope、readOnly 或换模型参数。')
          }
          throw new Error('edit 至少需要提供 writeScope 或 readOnly。')
        }
        let route
        if (wantsSwitch) {
          if (typeof provider !== 'string' || provider.trim() === '' ||
              typeof model !== 'string' || model.trim() === '') {
            throw new Error('切换模型必须成对提供非空字符串 provider 与 model。')
          }
          if (typeof switchModel !== 'function') throw new Error('当前环境不支持受控切换子代理模型。')
          const effort = reasoningEffort === undefined ? '' : reasoningEffort.trim()
          route = {
            provider: provider.trim(), model: model.trim(),
            ...(effort !== '' && effort.toLowerCase() !== 'off' && { reasoningEffort: effort }),
          }
        }
        if (wantsWrite && typeof editNextTurn !== 'function') throw new Error('当前环境不支持编辑委派配置。')
        if (wantsWrite && wantsSwitch && typeof beforeWriteAndModelEdit === 'function') {
          beforeWriteAndModelEdit(parent, trimmedChildId, exec)
        }
        if (wantsWrite && !wantsSwitch) {
          const details = await editNextTurn(parent, childId.trim(), { writeScope, readOnly }, exec.signal)
          if (details?.appliedLive === true) {
            return {
              content: [{ type: 'text', text: `已为运行中子代理 ${trimmedChildId} 实时扩展写作用域（当前生效：${details.writeScope.join('、')}）。请紧接着用 send_message 向该子代理补充新任务要求。` }],
              details: { action, ...details },
            }
          }
          return {
            content: [{ type: 'text', text: `已保存 ${childId} 的下一轮配置。请用 send_message 唤醒同一子代理。` }],
            details: { action, ...details },
          }
        }
        if (!wantsWrite) {
          const switched = await switchModel(parent, trimmedChildId, route, exec.signal)
          return {
            content: [{ type: 'text', text: `已为 ${trimmedChildId} 将子代理模型切换为 ${route.provider}/${route.model}。请用 send_message 唤醒同一子代理继续任务。` }],
            details: { action, ...(switched && typeof switched === 'object' ? switched : {}) },
          }
        }
        const saved = await editNextTurn(parent, trimmedChildId, { writeScope, readOnly }, exec.signal)
        const switched = await switchModel(parent, trimmedChildId, route, exec.signal)
        if (saved?.appliedLive === true) {
          return {
            content: [{ type: 'text', text: `已为运行中子代理 ${trimmedChildId} 实时扩展写作用域（当前生效：${saved.writeScope.join('、')}）。请紧接着用 send_message 向该子代理补充新任务要求。` }],
            details: {
              action,
              ...(saved && typeof saved === 'object' ? saved : {}),
              ...(switched && typeof switched === 'object' ? switched : {}),
            },
          }
        }
        return {
          content: [{ type: 'text', text: `已保存 ${trimmedChildId} 的下一轮配置，并将子代理模型切换为 ${route.provider}/${route.model}。请用 send_message 唤醒同一子代理。` }],
          details: {
            action,
            ...(saved && typeof saved === 'object' ? saved : {}),
            ...(switched && typeof switched === 'object' ? switched : {}),
          },
        }
      }
      if (action !== 'query' && action !== 'summary') throw new Error('action 必须是 query、summary 或 edit。')
      const explicitAction = args?.action !== undefined
      const controlParams = CONTROL_PARAMETERS.filter((name) => args?.[name] !== undefined)
      if (controlParams.length > 0) {
        const fields = controlParams.join('、')
        if (!explicitAction) {
          throw new Error(`未指定 action（默认只读 query），不接受仅用于 edit 的参数：${fields}。若要查询，请移除 ${fields} 后重试；若要换模型或退役子代理，请显式传入 action: "edit" 与 childId。`)
        }
        throw new Error(`action="${action}" 为只读查询，不接受仅用于 edit 的参数：${fields}。若要查询，请移除 ${fields} 后重试；若要换模型或退役子代理，请改为 action: "edit" 并传入 childId。`)
      }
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
      const details = annotateItems(result, timeline, resolveSessionConfig?.(parent), now, wakeActionFor, parent, fallbackWhitelistFor)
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
