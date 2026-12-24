import { userSource } from './user-source.js'

function isolationError(message) {
  const error = new Error(message)
  error.code = 'isolation-invalid'
  return error
}

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 64
const CONTROL_PARAMETERS = ['provider', 'model', 'reasoning_effort', 'retire', 'description']
const DEFAULT_PAGE_SIZE = 12000
const MIN_PAGE_SIZE = 16
const MAX_PAGE_SIZE = 16000
const RESULT_PARAMETERS = ['batchId', 'childId', 'turn', 'itemIndex', 'stageIndex', 'offset', 'pageSize']
const CANCEL_PARAMETERS = ['batchId', 'reason']
const BATCH_ONLY_PARAMETERS = ['batchId', 'itemIndex', 'stageIndex', 'offset', 'pageSize', 'turn', 'reason']
const STATUS_OTHER_PARAMETERS = ['childId', 'includeCompleted', 'limit', 'writeScope', 'readOnly', 'isolation', 'provider', 'model', 'reasoning_effort', 'retire', 'description']

const BATCH_ERROR_HINTS = {
  BATCH_NOT_FOUND: () => '未找到当前根会话的该批次成果（batchId 不存在、不属于当前根会话或已被清理）。',
  BATCH_EXPIRED: () => '该批次成果已过期，载荷已回收，无法读取。',
  RESULT_NOT_AVAILABLE: (error) => {
    const state = error.details?.state
    if (state === 'interrupted') {
      return '批次已中断（interrupted），不会自动复跑，最终结果不可用；可继续用 stageIndex 分阶段读取已保存的阶段成果，勿重做已完成的工作。'
    }
    if (state === 'running') {
      return '批次尚未完成（running），暂无最终结果；可先用 stageIndex 分阶段读取已保存的阶段成果，待其结束后再用 action: "result" 读取最终结果。'
    }
    return `暂无最终结果（state: ${state}）；可先用 stageIndex 分阶段读取已保存的阶段成果。`
  },
  OFFSET_OUT_OF_RANGE: () => 'offset 偏移超出该视图的 JSON 总长度；请从 0 或上一次 nextOffset 继续读取，勿重做整批。',
  RECORD_NOT_FOUND: () => '该视图暂无对应记录：阶段尚未写入，或最终结果未包含该项。',
  INDEX_OUT_OF_RANGE: () => 'itemIndex 或 stageIndex 超出批次声明的范围。',
  STORAGE_FAILURE: () => '批量成果存储不可用，未降级为内存模式。',
}

export function decorateBatchError(error) {
  if (error === null || typeof error !== 'object' || typeof error.code !== 'string') return error
  const code = error.code
  const original = typeof error.message === 'string' ? error.message : String(error)
  const causeMessage = typeof error.cause?.message === 'string' ? error.cause.message : ''
  const hint = Object.hasOwn(BATCH_ERROR_HINTS, code) ? BATCH_ERROR_HINTS[code](error) : ''
  let message = `[${code}] ${hint ? `${hint} ` : ''}${original}`
  if (causeMessage && !message.includes(causeMessage)) message += `（原因：${causeMessage}）`
  error.message = message
  return error
}

function assertOptionalNonEmptyString(value, message) {
  if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) throw new Error(message)
}

function assertOptionalNonNegInt(value, message) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new Error(message)
}

export function rejectBatchOnlyParams(action, args) {
  const provided = BATCH_ONLY_PARAMETERS.filter((name) => args?.[name] !== undefined)
  if (provided.length > 0) {
    throw new Error(`action="${action}" 不接受仅用于 result/cancel 的参数：${provided.join('、')}。`)
  }
}

function validateBatchActionArgs(action, args, allowed) {
  assertOptionalNonEmptyString(args?.childId, 'childId 必须是非空字符串。')
  const conflicts = [...new Set([...STATUS_OTHER_PARAMETERS, ...BATCH_ONLY_PARAMETERS])]
    .filter((name) => !allowed.includes(name) && args?.[name] !== undefined)
  if (conflicts.length > 0) {
    throw new Error(`action="${action}" 不接受其他 action 的参数：${conflicts.join('、')}；请只传 ${allowed.join('、')}。`)
  }
  if (typeof args?.batchId !== 'string' || args.batchId.trim() === '') {
    throw new Error(`action="${action}" 必须提供非空 batchId。`)
  }
}

function handleSource({ parent, args }) {
  if (args.turn !== undefined) throw new Error('turn 仅用于 action="result" 搭配 childId 读取子代理报告。')
  if (args.description !== undefined) throw new Error('action="source" 不接受仅用于 edit 的参数：description。')
  const { seq } = args
  if (seq !== undefined && !Number.isSafeInteger(seq)) throw new Error('seq 须为整数。')
  const source = userSource(parent.session, seq)
  const text = source ? JSON.stringify(source) : '当前会话缺少该用户原文。'
  return { content: [{ type: 'text', text }], details: { action: 'source', ...source } }
}

function validateResultActionArgs(args) {
  const conflicts = [...new Set([...STATUS_OTHER_PARAMETERS, ...BATCH_ONLY_PARAMETERS])]
    .filter((name) => !RESULT_PARAMETERS.includes(name) && args?.[name] !== undefined)
  if (conflicts.length > 0) {
    throw new Error(`action="result" 不接受其他 action 的参数：${conflicts.join('、')}；请只传 ${RESULT_PARAMETERS.join('、')}。`)
  }
  const { batchId, childId } = args ?? {}
  if (batchId !== undefined && childId !== undefined) {
    throw new Error('action="result" 的 batchId 与 childId 只能传其一：batchId 查 orchestrate 批次成果，childId 查 delegate 子代理多轮完整报告。')
  }
  if (batchId === undefined && childId === undefined) {
    throw new Error('action="result" 必须提供 batchId 或 childId：batchId 查 orchestrate 批次成果，childId 查 delegate 子代理多轮完整报告。')
  }
  if (batchId !== undefined) {
    if (typeof batchId !== 'string' || batchId.trim() === '') {
      throw new Error('action="result" 的 batchId 必须是非空字符串。')
    }
    if (args.turn !== undefined) throw new Error('turn 仅用于 action="result" 搭配 childId 读取子代理报告。')
    return { kind: 'batch', batchId: batchId.trim() }
  }
  if (typeof childId !== 'string' || childId.trim() === '') throw new Error('childId 必须是非空字符串。')
  if (args.itemIndex !== undefined || args.stageIndex !== undefined) {
    throw new Error('action="result" 搭配 childId 时不接受 itemIndex、stageIndex；请使用 turn、offset、pageSize。')
  }
  if (args.turn !== undefined && (!Number.isSafeInteger(args.turn) || args.turn < 1)) {
    throw new Error('turn 必须是从 1 开始的正整数。')
  }
  return { kind: 'child', childId: childId.trim() }
}

function validateResultPaging(args) {
  assertOptionalNonNegInt(args.offset, 'offset 必须是非负整数。')
  const { pageSize } = args
  if (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < MIN_PAGE_SIZE || pageSize > MAX_PAGE_SIZE)) {
    throw new Error(`pageSize 必须是 ${MIN_PAGE_SIZE}..${MAX_PAGE_SIZE} 之间的整数。`)
  }
  return { offset: args.offset ?? 0, pageSize: pageSize ?? DEFAULT_PAGE_SIZE }
}

async function handleResult({ parentId, batchOwner, args, deps, renderResultPage }) {
  const selector = validateResultActionArgs(args)
  if (selector.kind === 'child') {
    if (typeof deps.readChildResult !== 'function') {
      throw new Error('当前环境不支持读取子代理报告（未配置 readChildResult）。')
    }
    const paging = validateResultPaging(args)
    const report = await deps.readChildResult({
      parentId, childId: selector.childId, turn: args.turn, offset: paging.offset, pageSize: paging.pageSize,
    })
    return { content: [{ type: 'text', text: report.text }], details: report.details }
  }
  const { batchResults } = deps
  if (typeof batchResults?.open !== 'function' || typeof batchResults?.read !== 'function') {
    throw new Error('当前环境不支持读取批量成果（未配置 batchResults）。')
  }
  const { itemIndex, stageIndex } = args
  assertOptionalNonNegInt(itemIndex, 'itemIndex 必须是从 0 开始的非负整数。')
  assertOptionalNonNegInt(stageIndex, 'stageIndex 必须是从 0 开始的非负整数。')
  const paging = validateResultPaging(args)
  try {
    const opened = await batchResults.open()
    const page = await batchResults.read({
      owner: batchOwner,
      batchId: selector.batchId,
      itemIndex,
      stageIndex,
      offset: paging.offset,
      limit: paging.pageSize,
    })
    return renderResultPage({ batchId: selector.batchId, owner: batchOwner, opened, page })
  } catch (error) {
    throw decorateBatchError(error)
  }
}

async function handleCancel({ batchOwner, args, deps }) {
  validateBatchActionArgs('cancel', args, CANCEL_PARAMETERS)
  const { batchJobs } = deps
  if (typeof batchJobs?.cancel !== 'function') {
    throw new Error('当前环境不支持取消批量任务（未配置 batchJobs）。')
  }
  assertOptionalNonEmptyString(args.reason, 'reason 必须是非空字符串。')
  const trimmedBatchId = args.batchId.trim()
  const outcome = await batchJobs.cancel(batchOwner, trimmedBatchId, args.reason)
  if (outcome === null || typeof outcome !== 'object' || !['requested', 'not-found'].includes(outcome.outcome)) {
    throw new Error('无法确认取消结果：batchJobs.cancel 返回了无效的 outcome。')
  }
  const details = { ...outcome, action: 'cancel', owner: batchOwner, batchId: trimmedBatchId, outcome: outcome.outcome }
  const text = outcome.outcome === 'requested'
    ? `已请求取消批次 ${trimmedBatchId} 的活动 Job${outcome.jobId ? ' ' + outcome.jobId : ''}（outcome: requested）。取消不会删除已保存的阶段成果；请稍后用 delegate_status(action: "result", batchId: "${trimmedBatchId}") 分页读取已有成果，nextOffset 为 null 才表示读完，已保存内容不要重做。`
    : `未找到当前根会话中 batchId 为 ${trimmedBatchId} 的活动 Job（outcome: not-found），未请求取消；该批次可能已结束、已取消或不属于当前根会话。可用 delegate_status(action: "result", batchId: "${trimmedBatchId}") 分页查看已保存成果，不要重做已保存的工作。`
  return { content: [{ type: 'text', text }], details }
}

const EDIT_FIELD_CHECKS = [
  ['retire', (v) => typeof v === 'boolean', 'retire 必须是布尔值。'],
  ['provider', (v) => typeof v === 'string', 'provider 必须是字符串。'],
  ['model', (v) => typeof v === 'string', 'model 必须是字符串。'],
  ['reasoning_effort', (v) => typeof v === 'string', 'reasoning_effort 必须是字符串。'],
  ['readOnly', (v) => typeof v === 'boolean', 'readOnly 必须是布尔值。'],
  ['writeScope', (v) => Array.isArray(v), 'writeScope 必须是路径数组。'],
  ['isolation', (v) => v === 'auto' || v === 'shared' || v === 'worktree', 'isolation 必须为 auto、worktree 或 shared。'],
  ['description', (v) => typeof v === 'string' && v.trim() !== '', 'description 必须是非空字符串。'],
]

function parseSwitchRoute(provider, model, reasoningEffort) {
  const pair = provider !== undefined || model !== undefined
  if (pair && (!provider?.trim() || !model?.trim())) {
    throw new Error('切换模型必须成对提供非空字符串 provider 与 model。')
  }
  const effort = reasoningEffort === undefined ? '' : reasoningEffort.trim()
  return {
    ...(pair && { provider: provider.trim(), model: model.trim() }),
    ...(effort !== '' && effort.toLowerCase() !== 'off' && { reasoningEffort: effort }),
  }
}

async function handleEdit({ parent, args, exec, deps }) {
  assertOptionalNonEmptyString(args.childId, 'childId 必须是非空字符串。')
  rejectBatchOnlyParams('edit', args)
  const { childId, writeScope, readOnly, isolation, provider, model, reasoning_effort: reasoningEffort, retire, description } = args
  if (!childId) throw new Error('edit 必须指定 childId。')
  for (const [key, check, message] of EDIT_FIELD_CHECKS) {
    if (args[key] !== undefined && !check(args[key])) throw (key === 'isolation' ? isolationError(message) : new Error(message))
  }

  const trimmedChildId = childId.trim()
  if (retire === true) {
    const conflicts = ['writeScope', 'readOnly', 'isolation', 'provider', 'model', 'reasoning_effort', 'description']
      .filter((key) => args[key] !== undefined)
    if (conflicts.length > 0) {
      throw new Error(`retire: true 不能与 ${conflicts.join('、')} 同时使用；请分两次调用 edit。`)
    }
    if (typeof deps.retireChild !== 'function') throw new Error('当前环境不支持退役子代理。')
    const retired = await deps.retireChild(parent, trimmedChildId, exec.signal)
    const retainedHint = retired?.retainedWorktree?.id
      ? `\n该子代理仍保留已同步工作树 ${retired.retainedWorktree.id}（state: synced），确认不再需要后可调用 worktree_manage(action: "discard", worktreeId: "${retired.retainedWorktree.id}") 清理。`
      : ''
    return {
      content: [{ type: 'text', text: `已退役 ${trimmedChildId}，该子代理退出复用池，不再被复用，请改用 delegate 干净重派。既有 Worktree 仍需显式调用 worktree_manage 评审或丢弃。${retainedHint}` }],
      details: { action: 'edit', childId: trimmedChildId, retired: true, ...(retired && typeof retired === 'object' ? retired : {}) },
    }
  }

  const wantsWrite = writeScope !== undefined || readOnly !== undefined || isolation !== undefined
  const wantsSwitch = provider !== undefined || model !== undefined || reasoningEffort !== undefined
  const wantsRename = description !== undefined
  if (!wantsWrite && !wantsSwitch && !wantsRename) {
    throw new Error(retire === false
      ? 'retire 仅支持传 true 以退役子代理；如无需退役请省略 retire，并提供 writeScope、readOnly、description 或换模型参数。'
      : 'edit 至少需要提供 writeScope 或 readOnly，或单独用 description 更新任务名。')
  }

  const route = wantsSwitch ? parseSwitchRoute(provider, model, reasoningEffort) : undefined
  if (wantsSwitch && typeof deps.switchModel !== 'function') throw new Error('当前环境不支持受控切换子代理模型。')
  if (readOnly === true && isolation === 'worktree') {
    throw isolationError('只读任务不支持强制独立 Worktree：请省略 isolation 或使用 auto/shared。')
  }
  if (wantsWrite && typeof deps.editNextTurn !== 'function') throw new Error('当前环境不支持编辑委派配置。')
  if (wantsRename && typeof deps.renameDelegate !== 'function') throw new Error('当前环境不支持修改子代理任务名。')
  const newLabel = wantsRename ? description.trim() : ''
  // Rename first so a running child is refused before any write or model edit takes effect.
  const renamed = wantsRename ? await deps.renameDelegate(parent, trimmedChildId, newLabel, exec.signal) : null
  if (wantsWrite && wantsSwitch && typeof deps.beforeWriteAndModelEdit === 'function') {
    deps.beforeWriteAndModelEdit(parent, trimmedChildId, exec)
  }

  const editChanges = { writeScope, readOnly, ...(isolation !== undefined ? { isolation } : {}) }
  const saved = wantsWrite ? await deps.editNextTurn(parent, trimmedChildId, editChanges, exec.signal) : null
  const switched = wantsSwitch ? await deps.switchModel(parent, trimmedChildId, route, exec.signal) : null
  const savedDetails = saved && typeof saved === 'object'
    ? Object.fromEntries(Object.entries(saved).filter(([key]) => key !== 'note'))
    : saved
  const noteText = typeof saved?.note === 'string' && saved.note.trim() !== '' ? `${saved.note} ` : ''
  const details = {
    action: 'edit',
    ...(savedDetails && typeof savedDetails === 'object' ? savedDetails : {}),
    ...(switched && typeof switched === 'object' ? switched : {}),
    ...(wantsRename ? { label: newLabel, ...(renamed && typeof renamed === 'object' ? renamed : {}) } : {}),
  }

  if (saved?.appliedLive === true) {
    return {
      content: [{ type: 'text', text: `已为运行中子代理 ${trimmedChildId} 实时扩展写作用域（当前生效：${saved.writeScope.join('、')}）。请紧接着用 send_message 向该子代理补充新任务要求。` }],
      details: wantsSwitch || wantsRename ? details : { action: 'edit', ...saved },
    }
  }
  const renameSuffix = wantsRename ? `，并将任务名更新为「${newLabel}」` : ''
  if (wantsWrite && wantsSwitch) {
    return {
      content: [{ type: 'text', text: `已保存 ${trimmedChildId} 的下一轮配置，并将子代理模型切换为 ${switched.activeRoute.provider}/${switched.activeRoute.model}${renameSuffix}。${noteText}请用 send_message 唤醒同一子代理。` }],
      details,
    }
  }
  if (wantsSwitch) {
    return {
      content: [{ type: 'text', text: `已为 ${trimmedChildId} 将子代理模型切换为 ${switched.activeRoute.provider}/${switched.activeRoute.model}${renameSuffix}。请用 send_message 唤醒同一子代理继续任务。` }],
      details,
    }
  }
  if (wantsRename && !wantsWrite) {
    return {
      content: [{ type: 'text', text: `已将 ${trimmedChildId} 的任务名更新为「${newLabel}」。请用 send_message 唤醒同一子代理继续任务。` }],
      details,
    }
  }
  return {
    content: [{ type: 'text', text: `已保存 ${wantsRename ? trimmedChildId : childId} 的下一轮配置${renameSuffix}。${noteText}请用 send_message 唤醒同一子代理。` }],
    details: wantsRename ? details : { action: 'edit', ...savedDetails },
  }
}

function validateReadOnlyArgs(action, args) {
  const explicitAction = args?.action !== undefined
  const controlParams = CONTROL_PARAMETERS.filter((name) => args?.[name] !== undefined)
  if (controlParams.length > 0) {
    const fields = controlParams.join('、')
    throw new Error(explicitAction
      ? `action="${action}" 为只读查询，不接受仅用于 edit 的参数：${fields}。若要查询，请移除 ${fields} 后重试；若要换模型或退役子代理，或用 description 改任务名，请改为 action: "edit" 并传入 childId。`
      : `未指定 action（默认只读 query），不接受仅用于 edit 的参数：${fields}。若要查询，请移除 ${fields} 后重试；若要换模型或退役子代理，或用 description 改任务名，请显式传入 action: "edit" 与 childId。`)
  }

  const { readOnly, writeScope, isolation } = args
  const providedEditParams = [readOnly !== undefined && 'readOnly', writeScope !== undefined && 'writeScope', isolation !== undefined && 'isolation'].filter(Boolean)
  if (providedEditParams.length === 0) return []
  if (!explicitAction) {
    throw new Error(`未指定 action（默认只读 query），不接受仅用于 edit 的参数：${providedEditParams.join('、')}。若要查询，请移除 ${providedEditParams.join('、')}（不要传 false/true 或 []）后重试；若要修改子代理下一轮配置，请显式传入 action: "edit" 与 childId。`)
  }
  const harmlessReadOnly = readOnly === undefined || typeof readOnly === 'boolean'
  const harmlessWriteScope = writeScope === undefined || (Array.isArray(writeScope) && writeScope.length === 0)
  const harmlessIsolation = isolation === undefined || isolation === 'auto'
  if (!harmlessReadOnly || !harmlessWriteScope || !harmlessIsolation) {
    throw new Error(`action="${action}" 为只读查询，不接受仅用于 edit 的参数：${providedEditParams.join('、')}。若要查询，请移除 ${providedEditParams.join('、')} 后重试；若要修改子代理下一轮配置，请改为 action: "edit" 并传入 childId。`)
  }
  return providedEditParams
}

function handleQueryOrSummary({ parent, parentId, action, args, deps, annotateItems, renderDeliverySummary, renderStatus }) {
  assertOptionalNonEmptyString(args.childId, 'childId 必须是非空字符串。')
  rejectBatchOnlyParams(action, args)
  const ignoredParams = validateReadOnlyArgs(action, args)
  const { childId, includeCompleted = true, limit = DEFAULT_LIMIT } = args
  if (typeof includeCompleted !== 'boolean') throw new Error('includeCompleted 必须是布尔值。')
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new Error(`limit 必须是 1..${MAX_LIMIT} 之间的整数。`)
  }

  const { timeline, wakeActionFor, resolveSessionConfig, now, fallbackWhitelistFor } = deps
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
}

export const ACTION_HANDLERS = {
  source: handleSource,
  result: handleResult,
  cancel: handleCancel,
  edit: handleEdit,
  query: handleQueryOrSummary,
  summary: handleQueryOrSummary,
}
