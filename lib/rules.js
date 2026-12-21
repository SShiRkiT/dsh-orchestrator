/** Shared root policy. Tool guidance stays static; declarations only describe local contracts. */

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
    text: '独立任务用 delegate；异构任务可同轮多次调用，并行派发。',
    retirement: 'delegate 指引已退役，勿再调用。',
  }),
  [ORCHESTRATE_TOOL]: Object.freeze({
    section: `${TOOL_GUIDANCE_SECTION_PREFIX}${ORCHESTRATE_TOOL}`,
    order: 'TOOL_SUBAGENT',
    text: '大量重复性操作用 orchestrate 做多阶段流水线派发。',
    retirement: 'orchestrate 指引已退役，勿再调用。',
  }),
  [DELEGATE_STATUS_TOOL_NAME]: Object.freeze({
    section: `${TOOL_GUIDANCE_SECTION_PREFIX}${DELEGATE_STATUS_TOOL_NAME}`,
    order: 'TOOL_SUBAGENT',
    text: '需要核查交付证据或干预已有任务时用 delegate_status。',
    retirement: 'delegate_status 指引已退役，勿再调用。',
  }),
  [WORKTREE_MANAGE_TOOL]: Object.freeze({
    section: `${TOOL_GUIDANCE_SECTION_PREFIX}${WORKTREE_MANAGE_TOOL}`,
    order: 'TOOL_SUBAGENT',
    text:
      '使用时机：需要查看受管工作树列表、评审子代理工作树的变更，或在评审后显式合回、丢弃、清理工作树时，调用 worktree_manage（action: "list" / "inspect" / "merge" / "discard" / "prune"）。' +
      '关键边界：仅主代理可用；子代理的 Worktree 不会自动合回或丢弃，必须先评审再显式 merge 或 discard；' +
      '评审可只读进行：用 inspect 的 paths 过滤目标路径、offset 按 nextDiffOffset 分页无损续读差异、statOnly 只取统计与文件清单（不含差异正文），或直接只读工作树文件；合回、丢弃与清理统一走本工具；' +
      '合回前确认创建源仓库分支与当前工作目录仍匹配，冲突或来源漂移时先处理再重试；' +
      '大体积 diff 或多模块改动的审阅按情形路由表只读分流：路由表有匹配的审阅/验收子代理时直接按表派发；没有时先询问用户二选一：派发其他子代理只读审阅，或放行读取工具由主代理亲自审阅；' +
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
  '复杂协作先用 team_task_create 建立共享目标，派发时将 id 传入 team_task_id。任务板仅供对齐，不替代派发或写租约。'

export function teamTaskPromptNote(teamTaskId) {
  const id = JSON.stringify(teamTaskId)
  return `关联的共享目标（team_task_id）：${id}。` +
    `若 team_task_get 可用，先调用 team_task_get({ task_id: ${id} })，只读查看共享目标作为对齐参考。` +
    '除非任务明确要求更新进度，否则不要改写共享任务状态。若工具不可用或读取失败，按本提示中的完整自包含任务说明继续。'
}

/** Render the session's dispatch guidance. @param {object} options @returns {string} */
export function dispatchRule({ mainAgentCollaborationEnabled = false, childReusePolicy = 'adaptive' } = {}) {
  const reuse = childReusePolicy === 'independent'
    ? '独立模式下新建子代理，不用 send_message 唤醒已结算的子代理。'
    : (childReusePolicy === 'strict'
        ? '优先 send_message 复用闲置子代理，例外新建须填 allowNewReason。'
        : '相关任务可用 send_message 复用闲置子代理，无关任务直接新建。可主动换模，切换预设时新建。') +
      '闲置超时归档后不再复用。'
  return reuse + '独立任务同轮派发，按容量先安排 2–3 个子代理，按任务需要扩展。' +
    '派发或交接前在同一步正文向用户简述阶段结论与安排。' + (mainAgentCollaborationEnabled
      ? 'delegate 或续跑交接后只并行处理未委派的工作，避免重复执行和写入冲突；没有独立工作时结束本回合，等待完成通知。'
      : 'delegate 或续跑全部成功交接后立即结束本回合，等待完成通知。') +
    '勿轮询或要求子代理发消息汇报。'
}

/**
 * Build the rule text. `allowedTools` is the live whitelist the gate enforces; it is
 * consulted only for the conditional clauses and the empty-list reminder, never
 * rendered as a name list.
 */
export function mainAgentRule(allowedTools, options = {}) {
  const { readOnlyEnabled = true, mainAgentCollaborationEnabled, childReusePolicy, capacity } = options
  const allowed = [...new Set(allowedTools ?? [])]
  // No capacity (or an unusable one) renders the exact legacy text; a live reading adds one
  // compact sentence so a planning root does not over-dispatch past the shared budget.
  const capacityHint = formatSubagentCapacityHint(capacity)
  return (
    (mainAgentCollaborationEnabled ? '主代理协同执行。' : '主代理仅规划，执行工作默认交给子代理。') +
    '本轮工具表限定主代理可调用范围，监管限制优先。勿试探隐藏工具。' +
    dispatchRule(options) +
    (childReusePolicy === 'independent' ? '' : allowed.includes(DELEGATE_STATUS_TOOL_NAME)
      ? '改闲置子代理权限先用 delegate_status(edit) 更新。'
      : '复用时沿用当前写作用域和只读声明。') +
    (allowed.includes(ORCHESTRATE_TOOL) && !allowed.includes(DELEGATE_STATUS_TOOL_NAME)
      ? '批次通知后先核对已存成果，勿重做；需直接取结果时用前台。' : '') +
    '写任务每轮重取租约，冲突或锁树时停止，结束后释放租约。' +
    'subagent_fork / workflow 默认屏蔽。子代理无收尾中断时自动重试，期间勿重派；停止重试时按通知询问用户。' +
    '已授权任务在新会话或压缩后直接继续。Git 写任务默认独立 Worktree，不自动合回，' +
    (allowed.includes(WORKTREE_MANAGE_TOOL) ? '须用 worktree_manage 评审后显式合回或丢弃。' : '须评审后显式合回或丢弃。') +
    '主代理按情形路由表为 delegate、orchestrate 和各 stage 选模，本次用户指令优先。' +
    'provider/model 成对；续跑可单调 reasoning_effort。自动回退用配置列表。' +
    (allowed.includes(DELEGATE_TOOL) || allowed.includes(ORCHESTRATE_TOOL)
      ? 'agent_preset 省略走默认配置，inherit 继承主代理预设。cwd 相对当前目录，省略则继承。' : '') +
    (readOnlyEnabled
      ? '只读任务须显式传 readOnly: true，省略或留空 writeScope，明确禁止写入；无租约、不建树、无物理只读保护，与强制 worktree 互斥。'
      : '只读任务须提示用户开启「启用只读参数」（readOnlyEnabled）后重试，勿虚构 writeScope。') +
    '不要用 shared 或空写域代替只读声明。' +
    (allowed.includes(DELEGATE_STATUS_TOOL_NAME) ? '用 delegate_status(source) 核对用户原文。' : '') +
    'writeScope 协调租约，非 OS ACL；DSH 管理权限与审批。' +
    (allowed.length === 0 ? '当前主代理无可用工具（白名单为空）。' : '') +
    capacityHint +
    ' '
  )
}
