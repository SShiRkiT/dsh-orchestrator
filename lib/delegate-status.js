import { userSource } from './dispatch-authorization.js'
import { renderDeliverySummary } from './delivery-summary.js'
import { isReuseArchived, isRetired } from './reuse-policy.js'
import { toolGuidanceFor } from './rules.js'

export const DEFAULT_DELEGATE_STATUS_TOOL_NAME = 'delegate_status'

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 64
const CONTROL_PARAMETERS = ['provider', 'model', 'reasoning_effort', 'retire']
const DEFAULT_PAGE_SIZE = 12000
const MIN_PAGE_SIZE = 16
const MAX_PAGE_SIZE = 16000
const RESULT_PARAMETERS = ['batchId', 'itemIndex', 'stageIndex', 'offset', 'pageSize']
const CANCEL_PARAMETERS = ['batchId', 'reason']
const BATCH_ONLY_PARAMETERS = ['batchId', 'itemIndex', 'stageIndex', 'offset', 'pageSize', 'reason']
const STATUS_OTHER_PARAMETERS = ['childId', 'includeCompleted', 'limit', 'writeScope', 'readOnly', 'provider', 'model', 'reasoning_effort', 'retire']

// Keep the storage module's error code and details, and add actionable recovery wording for the model.
function decorateBatchError(error) {
  if (error === null || typeof error !== 'object' || typeof error.code !== 'string') return error
  const code = error.code
  const original = typeof error.message === 'string' ? error.message : String(error)
  const causeMessage = typeof error.cause?.message === 'string' ? error.cause.message : ''
  let hint = ''
  if (code === 'BATCH_NOT_FOUND') hint = '未找到当前根会话的该批次成果（batchId 不存在、不属于当前根会话或已被清理）。'
  else if (code === 'BATCH_EXPIRED') hint = '该批次成果已过期，载荷已回收，无法读取。'
  else if (code === 'RESULT_NOT_AVAILABLE') {
    const state = error.details?.state
    hint = state === 'interrupted'
      ? '批次已中断（interrupted），不会自动复跑，最终结果不可用；可继续用 stageIndex 分阶段读取已保存的阶段成果，勿重做已完成的工作。'
      : state === 'running'
        ? '批次尚未完成（running），暂无最终结果；可先用 stageIndex 分阶段读取已保存的阶段成果，待其结束后再用 action: "result" 读取最终结果。'
        : '暂无最终结果（state: ' + state + '）；可先用 stageIndex 分阶段读取已保存的阶段成果。'
  } else if (code === 'OFFSET_OUT_OF_RANGE') hint = 'offset 偏移超出该视图的 JSON 总长度；请从 0 或上一次 nextOffset 继续读取，勿重做整批。'
  else if (code === 'RECORD_NOT_FOUND') hint = '该视图暂无对应记录：阶段尚未写入，或最终结果未包含该项。'
  else if (code === 'INDEX_OUT_OF_RANGE') hint = 'itemIndex 或 stageIndex 超出批次声明的范围。'
  else if (code === 'STORAGE_FAILURE') hint = '批量成果存储不可用，未降级为内存模式。'
  let message = '[' + code + '] ' + (hint ? hint + ' ' : '') + original
  if (causeMessage && !message.includes(causeMessage)) message += '（原因：' + causeMessage + '）'
  error.message = message
  return error
}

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
  return '仅限本根会话，按 action 选参，勿混传。批次完成、部分成功或中断通知后先用 result 收完已存成果，勿重做；仅确认缺失且符合门禁才补派。' +
    (childReusePolicy === 'independent' ? '独立模式禁止编辑闲置子代理的下一轮配置。' : '保存闲置子代理下一轮配置不算交接，用 send_message 续跑。')
}

/**
 * 创建根会话委派工具：query/summary 只读，edit 保存下一轮配置、主动换模型或退役。
 * 显式只读 action 可忽略无害编辑参数 writeScope / readOnly，并返回提示及 ignoredParams；
 * 受控换模型 / 退役等有副作用语义的 edit 参数在 query / summary 下直接拒绝。
 */
export function createDelegateStatusTool({
  timeline, editNextTurn, wakeActionFor, toolName = DEFAULT_DELEGATE_STATUS_TOOL_NAME, isRootAgent,
  resolveSessionConfig, now = Date.now,
  switchModel, retireChild, fallbackWhitelistFor, beforeWriteAndModelEdit,
  batchResults, batchJobs,
  defineTool = (definition) => definition,
} = {}) {
  const guidance = toolGuidanceFor(toolName)
  return defineTool({
    name: toolName,
    ...(guidance && { guidance }),
    description: describeDelegateStatus(),
    parameters: {
      action: { type: 'string', enum: ['query', 'summary', 'edit', 'result', 'cancel', 'source'], description: '默认 query 查状态、写租约和工作树；summary 汇总交付证据；edit 调整子代理；cancel 停活动 Job，保留成果。' },
      seq: { type: 'integer', description: 'source 核对用户原文，省略取最新。' },
      childId: { type: 'string', description: 'query/summary 可选，edit 必填。' },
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
        description: '仅 edit，相对子代理 cwd。闲置时替换下一轮范围，切只读时省略或传空数组。运行中仅可写子代理能单传此项扩域，取并集不收窄，租约冲突则拒绝；成功后用 send_message 补充要求。',
      },
      readOnly: { type: 'boolean', description: '仅 edit 闲置时设置，省略沿用；不能筛选。' },
      provider: { type: 'string', description: '仅 edit，按情形表选模。' },
      model: { type: 'string', description: '仅 edit 换路由。' },
      reasoning_effort: { type: 'string', description: '仅 edit，off 视为省略。' },
      retire: { type: 'boolean', description: '仅 edit，true 退出复用池；运行中先中断，不清理工作树，不与其他修改同传。' },
      batchId: { type: 'string', description: 'result/cancel 必填。' },
      itemIndex: { type: 'integer', description: '仅 result，从 0 起，默认取最终阶段的该项。' },
      stageIndex: { type: 'integer', description: '仅 result，从 0 起，可与 itemIndex 组合。' },
      offset: { type: 'integer', description: '仅 result，JSON 片段从 0 开始，按 nextOffset 续读至 null。' },
      pageSize: { type: 'integer', description: '仅 result，16..16000，默认 12000，原文和转义后字符均受限，不保证填满。' },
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
      // The stored batch is owned by the real caller's root session, never by an argument.
      const batchOwner = parent.session?.id ?? parent.id
      const {
        action = 'query', childId, includeCompleted = true, limit = DEFAULT_LIMIT,
        writeScope, readOnly, provider, model, reasoning_effort: reasoningEffort, retire,
        batchId, itemIndex, stageIndex, offset, pageSize, reason,
      } = args ?? {}
      if (action === 'source') {
        const { seq } = args
        if (seq !== undefined && !Number.isSafeInteger(seq)) throw new Error('seq 须为整数。')
        const source = userSource(parent.session, seq)
        const text = source ? JSON.stringify(source) : '当前会话缺少该用户原文。'
        return { content: [{ type: 'text', text }], details: { action, ...source } }
      }
      if (childId !== undefined && (typeof childId !== 'string' || childId.trim() === '')) {
        throw new Error('childId 必须是非空字符串。')
      }
      if (action === 'result' || action === 'cancel') {
        const allowed = action === 'result' ? RESULT_PARAMETERS : CANCEL_PARAMETERS
        const conflicts = [...new Set([...STATUS_OTHER_PARAMETERS, ...BATCH_ONLY_PARAMETERS])]
          .filter((name) => !allowed.includes(name) && args?.[name] !== undefined)
        if (conflicts.length > 0) {
          throw new Error(`action="${action}" 不接受其他 action 的参数：${conflicts.join('、')}；请只传 ${allowed.join('、')}。`)
        }
        if (typeof batchId !== 'string' || batchId.trim() === '') {
          throw new Error(`action="${action}" 必须提供非空 batchId。`)
        }
        if (action === 'result') {
          if (typeof batchResults?.open !== 'function' || typeof batchResults?.read !== 'function') {
            throw new Error('当前环境不支持读取批量成果（未配置 batchResults）。')
          }
          if (itemIndex !== undefined && (!Number.isSafeInteger(itemIndex) || itemIndex < 0)) throw new Error('itemIndex 必须是从 0 开始的非负整数。')
          if (stageIndex !== undefined && (!Number.isSafeInteger(stageIndex) || stageIndex < 0)) throw new Error('stageIndex 必须是从 0 开始的非负整数。')
          if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) throw new Error('offset 必须是非负整数。')
          if (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < MIN_PAGE_SIZE || pageSize > MAX_PAGE_SIZE)) {
            throw new Error(`pageSize 必须是 ${MIN_PAGE_SIZE}..${MAX_PAGE_SIZE} 之间的整数。`)
          }
          const trimmedBatchId = batchId.trim()
          const startOffset = offset ?? 0
          try {
            const opened = await batchResults.open()
            // One page per call. The store bounds both raw and JSON-escaped length;
            // the tool must not refill or concatenate pages past that budget. Continue
            // strictly from the store's real nextOffset on the next call.
            const page = await batchResults.read({
              owner: batchOwner, batchId: trimmedBatchId, itemIndex, stageIndex,
              offset: startOffset, limit: pageSize ?? DEFAULT_PAGE_SIZE,
            })
            return renderResultPage({ batchId: trimmedBatchId, owner: batchOwner, opened, page })
          } catch (error) {
            throw decorateBatchError(error)
          }
        }
        if (typeof batchJobs?.cancel !== 'function') throw new Error('当前环境不支持取消批量任务（未配置 batchJobs）。')
        if (reason !== undefined && (typeof reason !== 'string' || reason.trim() === '')) throw new Error('reason 必须是非空字符串。')
        const outcome = await batchJobs.cancel(batchOwner, batchId.trim(), reason)
        if (outcome === null || typeof outcome !== 'object' || !['requested', 'not-found'].includes(outcome.outcome)) {
          throw new Error('无法确认取消结果：batchJobs.cancel 返回了无效的 outcome。')
        }
        const trimmedBatchId = batchId.trim()
        const details = { ...outcome, action: 'cancel', owner: batchOwner, batchId: trimmedBatchId, outcome: outcome.outcome }
        const text = outcome.outcome === 'requested'
          ? `已请求取消批次 ${trimmedBatchId} 的活动 Job${outcome.jobId ? ' ' + outcome.jobId : ''}（outcome: requested）。取消不会删除已保存的阶段成果；请稍后用 delegate_status(action: "result", batchId: "${trimmedBatchId}") 分页读取已有成果，nextOffset 为 null 才表示读完，已保存内容不要重做。`
          : `未找到当前根会话中 batchId 为 ${trimmedBatchId} 的活动 Job（outcome: not-found），未请求取消；该批次可能已结束、已取消或不属于当前根会话。可用 delegate_status(action: "result", batchId: "${trimmedBatchId}") 分页查看已保存成果，不要重做已保存的工作。`
        return { content: [{ type: 'text', text }], details }
      }
      const batchOnlyProvided = BATCH_ONLY_PARAMETERS.filter((name) => args?.[name] !== undefined)
      if (batchOnlyProvided.length > 0) {
        throw new Error(`action="${action}" 不接受仅用于 result/cancel 的参数：${batchOnlyProvided.join('、')}。`)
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
          const pair = provider !== undefined || model !== undefined
          if (pair && (!provider?.trim() || !model?.trim())) {
            throw new Error('切换模型必须成对提供非空字符串 provider 与 model。')
          }
          if (typeof switchModel !== 'function') throw new Error('当前环境不支持受控切换子代理模型。')
          const effort = reasoningEffort === undefined ? '' : reasoningEffort.trim()
          route = {
            ...(pair && { provider: provider.trim(), model: model.trim() }),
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
            content: [{ type: 'text', text: `已为 ${trimmedChildId} 将子代理模型切换为 ${switched.activeRoute.provider}/${switched.activeRoute.model}。请用 send_message 唤醒同一子代理继续任务。` }],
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
          content: [{ type: 'text', text: `已保存 ${trimmedChildId} 的下一轮配置，并将子代理模型切换为 ${switched.activeRoute.provider}/${switched.activeRoute.model}。请用 send_message 唤醒同一子代理。` }],
          details: {
            action,
            ...(saved && typeof saved === 'object' ? saved : {}),
            ...(switched && typeof switched === 'object' ? switched : {}),
          },
        }
      }
      if (action !== 'query' && action !== 'summary') throw new Error('action 必须是 query、summary 或 edit；读取批量成果用 result，取消活动 Job 用 cancel。')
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
