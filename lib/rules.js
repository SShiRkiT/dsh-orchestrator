/**
 * The main-agent rule, rendered into the opening of `delegate`'s description. It
 * lives apart from `gate.js` so the prompt and the enforcement read from the same
 * allow list and cannot drift, but the text does not enumerate that list: spelling
 * out every allowed tool would lengthen the tool schema carried by every request and
 * duplicate what the gate and the tool surface already enforce. Only membership
 * checks (whether `delegate_status` or `worktree_manage` is present) and the empty
 * list case change a clause.
 *
 * The text is Chinese and deliberately dense: it is carried in the tool schema of
 * every request, so each sentence has to earn its tokens. `orchestrate` does not
 * repeat it, and a delegated child no longer sees either tool at all (it keeps the
 * native `subagent` and `workflow`), so the rule can assume a main-agent reader.
 */

import {
  DELEGATE_STATUS_TOOL_NAME,
  DELEGATE_TOOL,
  ORCHESTRATE_TOOL,
  TOOL_GUIDANCE_SECTION_PREFIX,
  WORKTREE_MANAGE_TOOL,
  formatSubagentCapacityHint,
} from './api.js'

/**
 * Replacement notices for the dynamic system-prompt sections. DSH keeps a committed
 * section's text in the conversation prefix; when a later assembly changes that text,
 * the replacement notice tells the model the earlier wording is superseded. Literal,
 * non-empty text is required by `ctx.systemPrompt.section()`, and it stays static so the
 * section body keeps a cache-friendly prefix.
 */
export const ROOT_RULES_REPLACEMENT =
  '以下为更新后的编排根规则，完全取代此前会话中生效的旧版编排根规则；请以本节最新内容为准。'

/** Retirement notice rendered when the orchestrator root-rules section is removed. */
export const ROOT_RULES_RETIREMENT =
  '此前会话中的编排根规则已退役，不再适用；后续请以当前系统提示、可用工具说明与用户指令为准。'

/** Replacement notice for a changed scenario model-routing table. */
export const SCENARIO_ROUTING_REPLACEMENT =
  '以下为更新后的情形模型路由表，完全取代此前会话中的旧版情形模型路由表；请只按本节最新表格与本次用户指令选择路由。'

/** Retirement notice rendered when the scenario model-routing section is removed. */
export const SCENARIO_ROUTING_RETIREMENT =
  '此前会话中的情形模型路由表已退役，不再适用；请以当前系统提示、最新路由说明与用户明确指令为准。'

const TOOL_GUIDANCE = Object.freeze({
  [DELEGATE_TOOL]: Object.freeze({
    section: `${TOOL_GUIDANCE_SECTION_PREFIX}${DELEGATE_TOOL}`,
    order: 'TOOL_SUBAGENT',
    text:
      '使用时机：需要把一个边界清晰、可独立验收的任务交给单个子代理，并在其完成后收到通知时，调用 delegate；必须提供 description、prompt 与 writeScope。' +
      '关键边界：一次 delegate 只启动一个子代理，需要并行、分批或多阶段流水线时改用 orchestrate；' +
      '路由默认留空即跟随父模型，仅在本次用户指令、AGENTS.md 或情形路由表明示时成对填写 provider/model，reasoning_effort 须点名并随该对携带；' +
      '派发后结束本回合等待完成通知，勿轮询 delegate_status，也不要求子代理用 send_message 汇报；' +
      '子代理无收尾中断时插件会自动重试，期间勿重派；写任务默认在独立 Git Worktree 中执行，不自动合回，须评审后用 worktree_manage 显式合回或丢弃。',
    retirement: 'delegate 的工具指引已退役或当前不可用；不要再调用 delegate，请以当前系统提示、可用工具和用户指令为准。',
  }),
  [ORCHESTRATE_TOOL]: Object.freeze({
    section: `${TOOL_GUIDANCE_SECTION_PREFIX}${ORCHESTRATE_TOOL}`,
    order: 'TOOL_SUBAGENT',
    text:
      '使用时机：需要把多个条目并行扇出、按多阶段流水线执行并汇总结构化结果时，调用 orchestrate；必须提供 writeScope、items 与 stages。' +
      '关键边界：orchestrate 会等待并直接返回各 worker 的结果，不要再等待完成通知，也不轮询；单任务用 delegate；' +
      '整批共享写作用域并按声明判重，各阶段可按需覆盖路由，未覆盖时跟随默认路由或父模型；' +
      '路由仅在明确指定时成对填写 provider/model 并携带点名的 reasoning_effort，默认留空即跟随父模型；' +
      '遵守子代理并发上限，勿超额派发；写任务默认在独立 Worktree 中执行，不自动合回，须评审后显式合回或丢弃。',
    retirement: 'orchestrate 的工具指引已退役或当前不可用；不要再调用 orchestrate，请以当前系统提示、可用工具和用户指令为准。',
  }),
  [DELEGATE_STATUS_TOOL_NAME]: Object.freeze({
    section: `${TOOL_GUIDANCE_SECTION_PREFIX}${DELEGATE_STATUS_TOOL_NAME}`,
    order: 'TOOL_SUBAGENT',
    text:
      '使用时机：主代理需要按需查询受管子代理的状态与诊断、按交付状态汇总证据（action: "query" / "summary"），通过 action: "edit" 保存闲置子代理下一轮的写作用域与只读配置，或对运行中可写子代理实时增量扩展 writeScope 时，调用 delegate_status。' +
      '关键边界：仅主代理可用，不是轮询接口；派发或交接后应结束回合等待完成通知，切勿反复查询；' +
      'action: "edit" 必填 childId：闲置子代理保存下一轮配置（替换或切只读）不算交接，保存后用原生 send_message 续跑；运行中可写子代理直接传 writeScope 实时增量扩展（与原范围合并取并集、不收窄，租约冲突时拒绝），随后用 send_message 补充新任务要求，运行中不支持切 readOnly；不要用它绕过写租约或工作树评审。',
    retirement: 'delegate_status 的工具指引已退役或当前不可用；不要再调用 delegate_status，请以当前系统提示、可用工具和用户指令为准。',
  }),
  [WORKTREE_MANAGE_TOOL]: Object.freeze({
    section: `${TOOL_GUIDANCE_SECTION_PREFIX}${WORKTREE_MANAGE_TOOL}`,
    order: 'TOOL_SUBAGENT',
    text:
      '使用时机：需要查看受管工作树列表、评审子代理工作树的变更，或在评审后显式合回、丢弃、清理或重新检出工作树时，调用 worktree_manage（action: "list" / "inspect" / "merge" / "discard" / "prune" / "recheckout"）。' +
      '关键边界：仅主代理可用；子代理的 Worktree 不会自动合回或丢弃，必须先评审再显式 merge 或 discard；' +
      '合回前确认创建源仓库分支与当前工作目录仍匹配，冲突或来源漂移时先处理再重试；不要直接操作内部工作树绕过本工具；' +
      '迭代期合回默认保留并原位对齐工作树，可直接复用原代理继续迭代；全部目标完成、做最终交付收尾时，显式传 deleteAfterMerge: true 或调用 discard 清理剩余 synced 工作树，保证工作区干净。',
    retirement: 'worktree_manage 的工具指引已退役或当前不可用；不要再调用 worktree_manage，请以当前系统提示、可用工具和用户指令为准。',
  }),
})

/**
 * Static `defineTool.guidance` for one orchestrator-owned tool. The text is independent of
 * session state so DSH can render it from a cached prompt prefix. Unknown names have no
 * guidance (`undefined`), letting callers pass the result straight through.
 *
 * @param {string} toolName - Registered tool name.
 * @returns {{ section: string, order: 'TOOL_SUBAGENT', text: string, retirement: string } | undefined}
 */
export function toolGuidanceFor(toolName) {
  return typeof toolName === 'string' && Object.hasOwn(TOOL_GUIDANCE, toolName) ? TOOL_GUIDANCE[toolName] : undefined
}

export const TEAM_SHARED_GOAL_RULE =
  '复杂多步或需多子代理协同的任务，先用 team_task_create 建立共享目标，将返回的 id（任务 ID）作为 team_task_id 传给 delegate 或 orchestrate。' +
  '共享目标只用于对齐，仍由 delegate / orchestrate 派发并管理写租约；任务说明必须自包含。'

export function teamTaskPromptNote(teamTaskId) {
  const id = JSON.stringify(teamTaskId)
  return `关联的共享目标（team_task_id）：${id}。` +
    `若 team_task_get 可用，先调用 team_task_get({ task_id: ${id} })，只读查看共享目标作为对齐参考。` +
    '除非任务明确要求更新进度，否则不要改写共享任务状态。若工具不可用或读取失败，按本提示中的完整自包含任务说明继续。'
}

/** Render the session's dispatch guidance. @param {object} options @returns {string} */
export function dispatchRule({ mainAgentCollaborationEnabled = false, childReusePolicy = 'adaptive', delegateStatusAvailable = true } = {}) {
  const reuse = childReusePolicy === 'independent'
    ? '独立模式下新建子代理，不用 send_message 唤醒已结算的子代理。'
    : childReusePolicy === 'strict'
      ? '优先 send_message 复用已有闲置子代理。确需新建时用 allowNewReason 说明无法复用的原因。'
      : '按任务相关性选择：相关任务可用 send_message 复用闲置子代理，无关任务直接新建。' +
        '路由或预设不同应新建子代理。'
  const archive = childReusePolicy === 'independent' ? '' : '闲置超时归档后不再复用，返工也须新建子代理。'
  return reuse + archive + '需并行时优先安排 2–3 个子代理，按任务需要扩展。' + (mainAgentCollaborationEnabled
    ? '独立任务优先同轮派发。主代理可并行处理未委派的工作，避免重复执行和写入冲突。没有独立工作时结束本回合，等待完成通知。'
    : '独立任务同轮派发，派发或交接前须在同一步正文向用户简述阶段结论与安排。整批成功交接后立即结束本回合，等待完成通知。') +
    '勿轮询状态或要求子代理发消息汇报。' + (delegateStatusAvailable
    ? '运行中可写子代理可直接用 delegate_status(action: "edit", childId, writeScope) 实时增量扩展写作用域（与原范围合并取并集、不收窄，租约冲突时拒绝），再用 send_message 补充要求。'
    : '')
}

/**
 * Build the rule text. `allowedTools` is the live whitelist the gate enforces; it is
 * consulted only for the conditional clauses and the empty-list reminder, never
 * rendered as a name list.
 */
export function mainAgentRule(allowedTools, options = {}) {
  const { readOnlyEnabled = false, mainAgentCollaborationEnabled, childReusePolicy, capacity } = options
  const allowed = [...new Set(allowedTools ?? [])]
  // No capacity (or an unusable one) renders the exact legacy text; a live reading adds one
  // compact sentence so a planning root does not over-dispatch past the shared budget.
  const capacityHint = formatSubagentCapacityHint(capacity)
  return (
    (mainAgentCollaborationEnabled ? '主代理协同执行。' : '主代理仅规划，执行工作默认交给子代理。') +
    '本轮工具表限定主代理可调用范围，监管限制优先。勿试探隐藏工具。' +
    dispatchRule({ ...options, delegateStatusAvailable: allowed.includes(DELEGATE_STATUS_TOOL_NAME) }) +
    (childReusePolicy === 'independent' ? '' : allowed.includes(DELEGATE_STATUS_TOOL_NAME)
      ? `改子代理写范围或只读时先用 ${DELEGATE_STATUS_TOOL_NAME}(edit) 更新，再用 send_message 唤醒。`
      : '复用时沿用当前写作用域和只读声明。') +
    '写任务每轮重取租约，冲突或锁树时停止，结束后释放租约。' +
    '子代理无收尾中断时插件会自动重试，期间勿重派；提示停止重试时按通知询问用户。' +
    '已授权任务在新会话或压缩后直接继续。写任务默认在独立 Git Worktree 中执行，Worktree 不自动合回，' +
    (allowed.includes('worktree_manage') ? '须用 worktree_manage 评审后显式合回或丢弃。' : '须评审后显式合回或丢弃。') +
    '路由默认省略，勿猜或沿用历史。仅按本次用户指令、AGENTS.md 或面板子代理情形路由表中明示值填写，当前指令优先且仅本次有效。' +
    'provider/model 成对，reasoning_effort 须点名并随该对。' +
    (readOnlyEnabled ? '' : '只读调研或检索无需代码隔离时，显式传 isolation: "shared"，并在任务描述和边界中要求不得修改文件，避免创建无用 Worktree。') +
    (allowed.length === 0 ? '当前主代理无可用工具（白名单为空）。' : '') +
    capacityHint +
    ' '
  )
}
