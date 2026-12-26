import { userSource } from './user-source.js'
import { pickLocale, resolveLocale } from './locale.js'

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
  BATCH_NOT_FOUND: (_error, locale) => pickLocale(locale,
    '未找到当前根会话的该批次成果（batchId 不存在、不属于当前根会话或已被清理）。',
    'Batch results not found for the current root session (batchId does not exist, belongs to another root session, or has been cleaned up).'),
  BATCH_EXPIRED: (_error, locale) => pickLocale(locale,
    '该批次成果已过期，载荷已回收，无法读取。',
    'This batch result has expired and its payload has been reclaimed; it can no longer be read.'),
  RESULT_NOT_AVAILABLE: (error, locale) => {
    const state = error.details?.state
    if (state === 'interrupted') {
      return pickLocale(locale,
        '批次已中断（interrupted），不会自动复跑，最终结果不可用；可继续用 stageIndex 分阶段读取已保存的阶段成果，勿重做已完成的工作。',
        'The batch was interrupted (interrupted) and will not re-run automatically; the final result is unavailable. Continue reading saved stage results by stageIndex, and do not redo completed work.')
    }
    if (state === 'running') {
      return pickLocale(locale,
        '批次尚未完成（running），暂无最终结果；可先用 stageIndex 分阶段读取已保存的阶段成果，待其结束后再用 action: "result" 读取最终结果。',
        'The batch is still running (running) and has no final result yet. Read saved stage results by stageIndex first, then read the final result with action: "result" once it finishes.')
    }
    return pickLocale(locale,
      `暂无最终结果（state: ${state}）；可先用 stageIndex 分阶段读取已保存的阶段成果。`,
      `Final result is not available yet (state: ${state}); read saved stage results by stageIndex first.`)
  },
  OFFSET_OUT_OF_RANGE: (_error, locale) => pickLocale(locale,
    'offset 偏移超出该视图的 JSON 总长度；请从 0 或上一次 nextOffset 继续读取，勿重做整批。',
    'offset exceeds the total JSON length of this view; resume from 0 or the previous nextOffset instead of redoing the batch.'),
  RECORD_NOT_FOUND: (_error, locale) => pickLocale(locale,
    '该视图暂无对应记录：阶段尚未写入，或最终结果未包含该项。',
    'No matching record in this view: the stage has not been written yet, or the final result does not include this item.'),
  INDEX_OUT_OF_RANGE: (_error, locale) => pickLocale(locale,
    'itemIndex 或 stageIndex 超出批次声明的范围。',
    'itemIndex or stageIndex is outside the range declared by the batch.'),
  STORAGE_FAILURE: (_error, locale) => pickLocale(locale,
    '批量成果存储不可用，未降级为内存模式。',
    'Batch result storage is unavailable; it did not fall back to memory mode.'),
}

/**
 * Attach localized recovery guidance and cause text to a batch result error.
 * @param {Error} error Original batch error.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {Error} The decorated error.
 */
export function decorateBatchError(error, locale) {
  if (error === null || typeof error !== 'object' || typeof error.code !== 'string') return error
  const loc = resolveLocale(locale)
  const code = error.code
  const original = typeof error.message === 'string' ? error.message : String(error)
  const causeMessage = typeof error.cause?.message === 'string' ? error.cause.message : ''
  const hint = Object.hasOwn(BATCH_ERROR_HINTS, code) ? BATCH_ERROR_HINTS[code](error, loc) : ''
  let message = `[${code}] ${hint ? `${hint} ` : ''}${original}`
  const causeSuffix = pickLocale(loc, `（原因：${causeMessage}）`, ` (cause: ${causeMessage})`)
  if (causeMessage && !message.includes(causeMessage)) message += causeSuffix
  error.message = message
  return error
}

function assertOptionalNonEmptyString(value, message) {
  if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) throw new Error(message)
}

function assertOptionalNonNegInt(value, message) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new Error(message)
}

/**
 * Reject result/cancel-only parameters on other actions.
 * @param {string} action Requested action.
 * @param {object} args Raw tool arguments.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 */
export function rejectBatchOnlyParams(action, args, locale) {
  const loc = resolveLocale(locale)
  const provided = BATCH_ONLY_PARAMETERS.filter((name) => args?.[name] !== undefined)
  if (provided.length > 0) {
    const sep = pickLocale(loc, '、', ', ')
    throw new Error(pickLocale(loc,
      `action="${action}" 不接受仅用于 result/cancel 的参数：${provided.join(sep)}。`,
      `action="${action}" does not accept result/cancel-only parameters: ${provided.join(sep)}.`))
  }
}

function validateBatchActionArgs(action, args, allowed, locale) {
  assertOptionalNonEmptyString(args?.childId, pickLocale(locale, 'childId 必须是非空字符串。', 'childId must be a non-empty string.'))
  const conflicts = [...new Set([...STATUS_OTHER_PARAMETERS, ...BATCH_ONLY_PARAMETERS])]
    .filter((name) => !allowed.includes(name) && args?.[name] !== undefined)
  const sep = pickLocale(locale, '、', ', ')
  if (conflicts.length > 0) {
    throw new Error(pickLocale(locale,
      `action="${action}" 不接受其他 action 的参数：${conflicts.join(sep)}；请只传 ${allowed.join(sep)}。`,
      `action="${action}" does not accept parameters from other actions: ${conflicts.join(sep)}; pass only ${allowed.join(sep)}.`))
  }
  if (typeof args?.batchId !== 'string' || args.batchId.trim() === '') {
    throw new Error(pickLocale(locale,
      `action="${action}" 必须提供非空 batchId。`,
      `action="${action}" requires a non-empty batchId.`))
  }
}

function handleSource({ parent, args, locale }) {
  if (args.turn !== undefined) throw new Error(pickLocale(locale,
    'turn 仅用于 action="result" 搭配 childId 读取子代理报告。',
    'turn is only used with action="result" and childId to read a delegate report.'))
  if (args.description !== undefined) throw new Error(pickLocale(locale,
    'action="source" 不接受仅用于 edit 的参数：description。',
    'action="source" does not accept the edit-only parameter: description.'))
  const { seq } = args
  if (seq !== undefined && !Number.isSafeInteger(seq)) throw new Error(pickLocale(locale, 'seq 须为整数。', 'seq must be an integer.'))
  const source = userSource(parent.session, seq)
  const missingText = pickLocale(locale, '当前会话缺少该用户原文。', 'The requested user message is not available in the current session.')
  const text = source ? JSON.stringify(source) : missingText
  return { content: [{ type: 'text', text }], details: { action: 'source', ...source } }
}

function validateResultActionArgs(args, locale) {
  const sep = pickLocale(locale, '、', ', ')
  const conflicts = [...new Set([...STATUS_OTHER_PARAMETERS, ...BATCH_ONLY_PARAMETERS])]
    .filter((name) => !RESULT_PARAMETERS.includes(name) && args?.[name] !== undefined)
  if (conflicts.length > 0) {
    throw new Error(pickLocale(locale,
      `action="result" 不接受其他 action 的参数：${conflicts.join(sep)}；请只传 ${RESULT_PARAMETERS.join(sep)}。`,
      `action="result" does not accept parameters from other actions: ${conflicts.join(sep)}; pass only ${RESULT_PARAMETERS.join(sep)}.`))
  }
  const { batchId, childId } = args ?? {}
  const usageZh = 'batchId 查 orchestrate 批次成果，childId 查 delegate 子代理多轮完整报告。'
  const usageEn = 'batchId reads orchestrate batch results, and childId reads multi-turn delegate reports.'
  if (batchId !== undefined && childId !== undefined) {
    throw new Error(pickLocale(locale,
      `action="result" 的 batchId 与 childId 只能传其一：${usageZh}`,
      `For action="result", pass either batchId or childId, not both: ${usageEn}`))
  }
  if (batchId === undefined && childId === undefined) {
    throw new Error(pickLocale(locale,
      `action="result" 必须提供 batchId 或 childId：${usageZh}`,
      `action="result" requires batchId or childId: ${usageEn}`))
  }
  if (batchId !== undefined) {
    if (typeof batchId !== 'string' || batchId.trim() === '') {
      throw new Error(pickLocale(locale, 'action="result" 的 batchId 必须是非空字符串。', 'action="result" batchId must be a non-empty string.'))
    }
    if (args.turn !== undefined) throw new Error(pickLocale(locale,
      'turn 仅用于 action="result" 搭配 childId 读取子代理报告。',
      'turn is only used with action="result" and childId to read a delegate report.'))
    return { kind: 'batch', batchId: batchId.trim() }
  }
  if (typeof childId !== 'string' || childId.trim() === '') {
    throw new Error(pickLocale(locale, 'childId 必须是非空字符串。', 'childId must be a non-empty string.'))
  }
  if (args.itemIndex !== undefined || args.stageIndex !== undefined) {
    throw new Error(pickLocale(locale,
      'action="result" 搭配 childId 时不接受 itemIndex、stageIndex；请使用 turn、offset、pageSize。',
      'action="result" with childId does not accept itemIndex or stageIndex; use turn, offset, and pageSize.'))
  }
  if (args.turn !== undefined && (!Number.isSafeInteger(args.turn) || args.turn < 1)) {
    throw new Error(pickLocale(locale, 'turn 必须是从 1 开始的正整数。', 'turn must be a positive integer starting from 1.'))
  }
  return { kind: 'child', childId: childId.trim() }
}

function validateResultPaging(args, locale) {
  assertOptionalNonNegInt(args.offset, pickLocale(locale, 'offset 必须是非负整数。', 'offset must be a non-negative integer.'))
  const { pageSize } = args
  if (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < MIN_PAGE_SIZE || pageSize > MAX_PAGE_SIZE)) {
    throw new Error(pickLocale(locale,
      `pageSize 必须是 ${MIN_PAGE_SIZE}..${MAX_PAGE_SIZE} 之间的整数。`,
      `pageSize must be an integer between ${MIN_PAGE_SIZE} and ${MAX_PAGE_SIZE}.`))
  }
  return { offset: args.offset ?? 0, pageSize: pageSize ?? DEFAULT_PAGE_SIZE }
}

async function handleResult({ parentId, batchOwner, args, deps, renderResultPage, locale }) {
  const selector = validateResultActionArgs(args, locale)
  if (selector.kind === 'child') {
    if (typeof deps.readChildResult !== 'function') {
      throw new Error(pickLocale(locale,
        '当前环境不支持读取子代理报告（未配置 readChildResult）。',
        'Reading delegate reports is not supported in this environment (readChildResult is not configured).'))
    }
    const paging = validateResultPaging(args, locale)
    const report = await deps.readChildResult({
      parentId, childId: selector.childId, turn: args.turn, offset: paging.offset, pageSize: paging.pageSize,
    })
    return { content: [{ type: 'text', text: report.text }], details: report.details }
  }
  const { batchResults } = deps
  if (typeof batchResults?.open !== 'function' || typeof batchResults?.read !== 'function') {
    throw new Error(pickLocale(locale,
      '当前环境不支持读取批量成果（未配置 batchResults）。',
      'Reading batch results is not supported in this environment (batchResults is not configured).'))
  }
  const { itemIndex, stageIndex } = args
  assertOptionalNonNegInt(itemIndex, pickLocale(locale, 'itemIndex 必须是从 0 开始的非负整数。', 'itemIndex must be a non-negative integer starting from 0.'))
  assertOptionalNonNegInt(stageIndex, pickLocale(locale, 'stageIndex 必须是从 0 开始的非负整数。', 'stageIndex must be a non-negative integer starting from 0.'))
  const paging = validateResultPaging(args, locale)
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
    return renderResultPage({ batchId: selector.batchId, owner: batchOwner, opened, page, locale })
  } catch (error) {
    throw decorateBatchError(error, locale)
  }
}

async function handleCancel({ batchOwner, args, deps, locale }) {
  validateBatchActionArgs('cancel', args, CANCEL_PARAMETERS, locale)
  const { batchJobs } = deps
  if (typeof batchJobs?.cancel !== 'function') {
    throw new Error(pickLocale(locale,
      '当前环境不支持取消批量任务（未配置 batchJobs）。',
      'Cancelling batch jobs is not supported in this environment (batchJobs is not configured).'))
  }
  assertOptionalNonEmptyString(args.reason, pickLocale(locale, 'reason 必须是非空字符串。', 'reason must be a non-empty string.'))
  const trimmedBatchId = args.batchId.trim()
  const outcome = await batchJobs.cancel(batchOwner, trimmedBatchId, args.reason)
  if (outcome === null || typeof outcome !== 'object' || !['requested', 'not-found'].includes(outcome.outcome)) {
    throw new Error(pickLocale(locale,
      '无法确认取消结果：batchJobs.cancel 返回了无效的 outcome。',
      'Cannot confirm cancellation outcome: batchJobs.cancel returned an invalid outcome.'))
  }
  const details = { ...outcome, action: 'cancel', owner: batchOwner, batchId: trimmedBatchId, outcome: outcome.outcome }
  const jobIdPart = outcome.jobId ? ' ' + outcome.jobId : ''
  const text = outcome.outcome === 'requested'
    ? pickLocale(locale,
      `已请求取消批次 ${trimmedBatchId} 的活动 Job${jobIdPart}（outcome: requested）。取消不会删除已保存的阶段成果；请稍后用 delegate_status(action: "result", batchId: "${trimmedBatchId}") 分页读取已有成果，nextOffset 为 null 才表示读完，已保存内容不要重做。`,
      `Cancellation requested for active Job(s) of batch ${trimmedBatchId}${jobIdPart} (outcome: requested). Cancelling does not delete saved stage results; read saved results later with delegate_status(action: "result", batchId: "${trimmedBatchId}") page by page until nextOffset is null, and do not redo saved work.`)
    : pickLocale(locale,
      `未找到当前根会话中 batchId 为 ${trimmedBatchId} 的活动 Job（outcome: not-found），未请求取消；该批次可能已结束、已取消或不属于当前根会话。可用 delegate_status(action: "result", batchId: "${trimmedBatchId}") 分页查看已保存成果，不要重做已保存的工作。`,
      `No active Job with batchId ${trimmedBatchId} was found in this root session (outcome: not-found), and no cancellation was requested; the batch may have finished, been cancelled, or belong to another root session. View saved results with delegate_status(action: "result", batchId: "${trimmedBatchId}") and do not redo saved work.`)
  return { content: [{ type: 'text', text }], details }
}

function editFieldChecks(locale) {
  return [
    ['retire', (v) => typeof v === 'boolean', pickLocale(locale, 'retire 必须是布尔值。', 'retire must be a boolean.')],
    ['provider', (v) => typeof v === 'string', pickLocale(locale, 'provider 必须是字符串。', 'provider must be a string.')],
    ['model', (v) => typeof v === 'string', pickLocale(locale, 'model 必须是字符串。', 'model must be a string.')],
    ['reasoning_effort', (v) => typeof v === 'string', pickLocale(locale, 'reasoning_effort 必须是字符串。', 'reasoning_effort must be a string.')],
    ['readOnly', (v) => typeof v === 'boolean', pickLocale(locale, 'readOnly 必须是布尔值。', 'readOnly must be a boolean.')],
    ['writeScope', (v) => Array.isArray(v), pickLocale(locale, 'writeScope 必须是路径数组。', 'writeScope must be an array of paths.')],
    ['isolation', (v) => v === 'auto' || v === 'shared' || v === 'worktree', pickLocale(locale, 'isolation 必须为 auto、worktree 或 shared。', 'isolation must be auto, worktree, or shared.')],
    ['description', (v) => typeof v === 'string' && v.trim() !== '', pickLocale(locale, 'description 必须是非空字符串。', 'description must be a non-empty string.')],
  ]
}

function parseSwitchRoute(provider, model, reasoningEffort, locale) {
  const pair = provider !== undefined || model !== undefined
  if (pair && (!provider?.trim() || !model?.trim())) {
    throw new Error(pickLocale(locale,
      '切换模型必须成对提供非空字符串 provider 与 model。',
      'Switching models requires non-empty string provider and model together.'))
  }
  const effort = reasoningEffort === undefined ? '' : reasoningEffort.trim()
  return {
    ...(pair && { provider: provider.trim(), model: model.trim() }),
    ...(effort !== '' && effort.toLowerCase() !== 'off' && { reasoningEffort: effort }),
  }
}

async function handleEdit({ parent, args, exec, deps, locale }) {
  assertOptionalNonEmptyString(args.childId, pickLocale(locale, 'childId 必须是非空字符串。', 'childId must be a non-empty string.'))
  rejectBatchOnlyParams('edit', args, locale)
  const { childId, writeScope, readOnly, isolation, provider, model, reasoning_effort: reasoningEffort, retire, description } = args
  if (!childId) throw new Error(pickLocale(locale, 'edit 必须指定 childId。', 'edit requires childId.'))
  for (const [key, check, message] of editFieldChecks(locale)) {
    if (args[key] !== undefined && !check(args[key])) throw (key === 'isolation' ? isolationError(message) : new Error(message))
  }

  const sep = pickLocale(locale, '、', ', ')
  const trimmedChildId = childId.trim()
  if (retire === true) {
    const conflicts = ['writeScope', 'readOnly', 'isolation', 'provider', 'model', 'reasoning_effort', 'description']
      .filter((key) => args[key] !== undefined)
    if (conflicts.length > 0) {
      throw new Error(pickLocale(locale,
        `retire: true 不能与 ${conflicts.join(sep)} 同时使用；请分两次调用 edit。`,
        `retire: true cannot be combined with ${conflicts.join(sep)}; call edit in two separate calls.`))
    }
    if (typeof deps.retireChild !== 'function') throw new Error(pickLocale(locale, '当前环境不支持退役子代理。', 'Retiring delegates is not supported in this environment.'))
    const retired = await deps.retireChild(parent, trimmedChildId, exec.signal)
    const retainedId = retired?.retainedWorktree?.id
    const retainedHint = retainedId
      ? pickLocale(locale,
        `\n该子代理仍保留已同步工作树 ${retainedId}（state: synced），确认不再需要后可调用 worktree_manage(action: "discard", worktreeId: "${retainedId}") 清理。`,
        `\nThis delegate still retains a synced worktree ${retainedId} (state: synced); once it is no longer needed, call worktree_manage(action: "discard", worktreeId: "${retainedId}") to clean it up.`)
      : ''
    const retiredText = pickLocale(locale,
      `已退役 ${trimmedChildId}，该子代理退出复用池，不再被复用，请改用 delegate 干净重派。既有 Worktree 仍需显式调用 worktree_manage 评审或丢弃。${retainedHint}`,
      `Retired ${trimmedChildId}; this delegate has left the reuse pool and will no longer be reused, so dispatch a fresh one with delegate instead. Existing worktrees still require explicit review or discard via worktree_manage.${retainedHint}`)
    return {
      content: [{ type: 'text', text: retiredText }],
      details: { action: 'edit', childId: trimmedChildId, retired: true, ...(retired && typeof retired === 'object' ? retired : {}) },
    }
  }

  const wantsWrite = writeScope !== undefined || readOnly !== undefined || isolation !== undefined
  const wantsSwitch = provider !== undefined || model !== undefined || reasoningEffort !== undefined
  const wantsRename = description !== undefined
  if (!wantsWrite && !wantsSwitch && !wantsRename) {
    throw new Error(retire === false
      ? pickLocale(locale,
        'retire 仅支持传 true 以退役子代理；如无需退役请省略 retire，并提供 writeScope、readOnly、description 或换模型参数。',
        'retire only supports true to retire a delegate; omit retire when not retiring, and provide writeScope, readOnly, description, or model-switch parameters.')
      : pickLocale(locale,
        'edit 至少需要提供 writeScope 或 readOnly，或单独用 description 更新任务名。',
        'edit requires at least writeScope or readOnly, or description alone to update the task name.'))
  }

  const route = wantsSwitch ? parseSwitchRoute(provider, model, reasoningEffort, locale) : undefined
  if (wantsSwitch && typeof deps.switchModel !== 'function') throw new Error(pickLocale(locale, '当前环境不支持受控切换子代理模型。', 'Controlled model switching for delegates is not supported in this environment.'))
  if (readOnly === true && isolation === 'worktree') {
    throw isolationError(pickLocale(locale,
      '只读任务不支持强制独立 Worktree：请省略 isolation 或使用 auto/shared。',
      'Read-only tasks do not support forcing an isolated worktree: omit isolation or use auto/shared.'))
  }
  if (wantsWrite && typeof deps.editNextTurn !== 'function') throw new Error(pickLocale(locale, '当前环境不支持编辑委派配置。', 'Editing delegation settings is not supported in this environment.'))
  if (wantsRename && typeof deps.renameDelegate !== 'function') throw new Error(pickLocale(locale, '当前环境不支持修改子代理任务名。', 'Renaming delegates is not supported in this environment.'))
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
    const liveText = pickLocale(locale,
      `已为运行中子代理 ${trimmedChildId} 实时扩展写作用域（当前生效：${saved.writeScope.join(sep)}）。请紧接着用 send_message 向该子代理补充新任务要求。`,
      `Expanded write scope live for running delegate ${trimmedChildId} (currently in effect: ${saved.writeScope.join(sep)}). Follow up immediately with send_message to give the delegate the new task requirements.`)
    return {
      content: [{ type: 'text', text: liveText }],
      details: wantsSwitch || wantsRename ? details : { action: 'edit', ...saved },
    }
  }
  const renameSuffix = wantsRename
    ? pickLocale(locale, `，并将任务名更新为「${newLabel}」`, `, with task name updated to "${newLabel}"`)
    : ''
  const modelRef = switched ? `${switched.activeRoute.provider}/${switched.activeRoute.model}` : ''
  if (wantsWrite && wantsSwitch) {
    const text = pickLocale(locale,
      `已保存 ${trimmedChildId} 的下一轮配置，并将子代理模型切换为 ${modelRef}${renameSuffix}。${noteText}请用 send_message 唤醒同一子代理。`,
      `Saved next-turn settings for ${trimmedChildId} and switched its model to ${modelRef}${renameSuffix}. ${noteText}Wake the same delegate with send_message.`)
    return { content: [{ type: 'text', text }], details }
  }
  if (wantsSwitch) {
    const text = pickLocale(locale,
      `已为 ${trimmedChildId} 将子代理模型切换为 ${modelRef}${renameSuffix}。请用 send_message 唤醒同一子代理继续任务。`,
      `Switched model of ${trimmedChildId} to ${modelRef}${renameSuffix}. Wake the same delegate with send_message to continue the task.`)
    return { content: [{ type: 'text', text }], details }
  }
  if (wantsRename && !wantsWrite) {
    const text = pickLocale(locale,
      `已将 ${trimmedChildId} 的任务名更新为「${newLabel}」。请用 send_message 唤醒同一子代理继续任务。`,
      `Updated task name of ${trimmedChildId} to "${newLabel}". Wake the same delegate with send_message to continue the task.`)
    return { content: [{ type: 'text', text }], details }
  }
  const targetLabel = wantsRename ? trimmedChildId : childId
  const text = pickLocale(locale,
    `已保存 ${targetLabel} 的下一轮配置${renameSuffix}。${noteText}请用 send_message 唤醒同一子代理。`,
    `Saved next-turn settings for ${targetLabel}${renameSuffix}. ${noteText}Wake the same delegate with send_message.`)
  return {
    content: [{ type: 'text', text }],
    details: wantsRename ? details : { action: 'edit', ...savedDetails },
  }
}

function validateReadOnlyArgs(action, args, locale) {
  const explicitAction = args?.action !== undefined
  const sep = pickLocale(locale, '、', ', ')
  const controlParams = CONTROL_PARAMETERS.filter((name) => args?.[name] !== undefined)
  if (controlParams.length > 0) {
    const fields = controlParams.join(sep)
    const message = explicitAction
      ? pickLocale(locale,
        `action="${action}" 为只读查询，不接受仅用于 edit 的参数：${fields}。若要查询，请移除 ${fields} 后重试；若要换模型或退役子代理，或用 description 改任务名，请改为 action: "edit" 并传入 childId。`,
        `action="${action}" is a read-only query and does not accept edit-only parameters: ${fields}. To query, remove ${fields} and retry; to switch models, retire a delegate, or rename via description, use action: "edit" with childId.`)
      : pickLocale(locale,
        `未指定 action（默认只读 query），不接受仅用于 edit 的参数：${fields}。若要查询，请移除 ${fields} 后重试；若要换模型或退役子代理，或用 description 改任务名，请显式传入 action: "edit" 与 childId。`,
        `No action was specified (defaults to read-only query), so edit-only parameters are not accepted: ${fields}. To query, remove ${fields} and retry; to switch models, retire a delegate, or rename via description, pass action: "edit" with childId.`)
    throw new Error(message)
  }

  const { readOnly, writeScope, isolation } = args
  const providedEditParams = [readOnly !== undefined && 'readOnly', writeScope !== undefined && 'writeScope', isolation !== undefined && 'isolation'].filter(Boolean)
  if (providedEditParams.length === 0) return []
  const fields = providedEditParams.join(sep)
  if (!explicitAction) {
    throw new Error(pickLocale(locale,
      `未指定 action（默认只读 query），不接受仅用于 edit 的参数：${fields}。若要查询，请移除 ${fields}（不要传 false/true 或 []）后重试；若要修改子代理下一轮配置，请显式传入 action: "edit" 与 childId。`,
      `No action was specified (defaults to read-only query), so edit-only parameters are not accepted: ${fields}. To query, remove ${fields} (do not pass false/true or []) and retry; to modify next-turn settings, pass action: "edit" with childId.`))
  }
  const harmlessReadOnly = readOnly === undefined || typeof readOnly === 'boolean'
  const harmlessWriteScope = writeScope === undefined || (Array.isArray(writeScope) && writeScope.length === 0)
  const harmlessIsolation = isolation === undefined || isolation === 'auto'
  if (!harmlessReadOnly || !harmlessWriteScope || !harmlessIsolation) {
    throw new Error(pickLocale(locale,
      `action="${action}" 为只读查询，不接受仅用于 edit 的参数：${fields}。若要查询，请移除 ${fields} 后重试；若要修改子代理下一轮配置，请改为 action: "edit" 并传入 childId。`,
      `action="${action}" is a read-only query and does not accept edit-only parameters: ${fields}. To query, remove ${fields} and retry; to modify next-turn settings, use action: "edit" with childId.`))
  }
  return providedEditParams
}

function handleQueryOrSummary({ parent, parentId, action, args, deps, annotateItems, renderDeliverySummary, renderStatus, locale }) {
  assertOptionalNonEmptyString(args.childId, pickLocale(locale, 'childId 必须是非空字符串。', 'childId must be a non-empty string.'))
  rejectBatchOnlyParams(action, args, locale)
  const ignoredParams = validateReadOnlyArgs(action, args, locale)
  const { childId, includeCompleted = true, limit = DEFAULT_LIMIT } = args
  if (typeof includeCompleted !== 'boolean') throw new Error(pickLocale(locale, 'includeCompleted 必须是布尔值。', 'includeCompleted must be a boolean.'))
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new Error(pickLocale(locale, `limit 必须是 1..${MAX_LIMIT} 之间的整数。`, `limit must be an integer between 1 and ${MAX_LIMIT}.`))
  }

  const { timeline, wakeActionFor, resolveSessionConfig, now, fallbackWhitelistFor } = deps
  const result = action === 'summary'
    ? timeline.queryDelivery(parentId, { childId, includeCompleted, limit, wakeActionFor })
    : timeline.queryParent(parentId, { childId, includeCompleted, limit })
  const details = annotateItems(result, timeline, resolveSessionConfig?.(parent), now, wakeActionFor, parent, fallbackWhitelistFor)
  const content = action === 'summary'
    ? renderDeliverySummary({ ...details, locale })
    : renderStatus({ ...details, locale })
  const archived = details.items.filter((item) => item.reuseStatus === 'archived')
  if (archived.length) {
    const ids = archived.map((item) => item.childId).join(pickLocale(locale, '、', ', '))
    content[0].text += pickLocale(locale,
      `\n已闲置超时归档，不再复用，请新建子代理：${ids}。`,
      `\nArchived after idle timeout and no longer reused; start new delegates instead: ${ids}.`)
  }
  if (ignoredParams.length === 0) return { content, details }
  const ignoredList = ignoredParams.join(pickLocale(locale, '、', ', '))
  const notice = pickLocale(locale,
    `提示：action="${action}" 为只读查询，已忽略仅用于 edit 的参数（${ignoredList}）；未修改子代理配置，也未按 readOnly 筛选。下次查询请省略这些字段；如需修改下一轮配置，请改用 action: "edit"。`,
    `Note: action="${action}" is a read-only query, so edit-only parameters (${ignoredList}) were ignored; no delegate settings were changed and results were not filtered by readOnly. Omit these fields in future queries, or use action: "edit" to modify next-turn settings.`)
  content[0].text = `${notice}\n${content[0].text}`
  return { content, details: { ...details, ignoredParams } }
}

/**
 * Localized action handlers for `delegate_status`.
 * Each handler receives a context bag including `locale` (resolved `'zh'` or `'en'`).
 */
export const ACTION_HANDLERS = {
  source: handleSource,
  result: handleResult,
  cancel: handleCancel,
  edit: handleEdit,
  query: handleQueryOrSummary,
  summary: handleQueryOrSummary,
}
