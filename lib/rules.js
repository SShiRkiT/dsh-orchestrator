/** Shared root policy. Tool guidance stays static per locale; declarations only describe local contracts. */

import {
  DELEGATE_STATUS_TOOL_NAME,
  DELEGATE_TOOL,
  ORCHESTRATE_TOOL,
  TOOL_GUIDANCE_SECTION_PREFIX,
  WORKTREE_MANAGE_TOOL,
  formatSubagentCapacityHint,
} from './api.js'
import { isEnglish, resolveLocale } from './locale.js'

/** Bilingual lifecycle notices for dynamic system-prompt sections. */
const SECTION_LIFECYCLE_NOTICES = Object.freeze({
  zh: Object.freeze({
    rootRulesReplacement:
      '以下为更新后的编排根规则，完全取代此前会话中生效的旧版编排根规则；请以本节最新内容为准。',
    rootRulesRetirement:
      '此前会话中的编排根规则已退役，不再适用；后续请以当前系统提示、可用工具说明与用户指令为准。',
    scenarioRoutingReplacement:
      '以下为更新后的情形模型路由表，完全取代此前会话中的旧版情形模型路由表；请只按本节最新表格与本次用户指令选择路由。',
    scenarioRoutingRetirement:
      '此前会话中的情形模型路由表已退役，不再适用；请以当前系统提示、最新路由说明与用户明确指令为准。',
  }),
  en: Object.freeze({
    rootRulesReplacement:
      'The updated orchestrator root rules below completely supersede the earlier orchestrator root rules in this conversation; follow this latest section.',
    rootRulesRetirement:
      'The earlier orchestrator root rules in this conversation are retired and no longer apply; follow the current system prompt, available tool descriptions, and user instructions.',
    scenarioRoutingReplacement:
      'The updated scenario model-routing table below completely supersedes the earlier table in this conversation; select routes strictly from this latest table and the current user instructions.',
    scenarioRoutingRetirement:
      'The earlier scenario model-routing table in this conversation is retired and no longer applies; follow the current system prompt, latest routing instructions, and explicit user instructions.',
  }),
})

/**
 * Replacement and retirement notices for dynamic sections in the requested locale.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {{ rootRulesReplacement: string, rootRulesRetirement: string, scenarioRoutingReplacement: string, scenarioRoutingRetirement: string }}
 */
export function sectionLifecycleNotices(locale) {
  return SECTION_LIFECYCLE_NOTICES[resolveLocale(locale)]
}

/** Default Chinese replacement notice kept as a stable literal export. */
export const ROOT_RULES_REPLACEMENT = SECTION_LIFECYCLE_NOTICES.zh.rootRulesReplacement

/** Default Chinese retirement notice kept as a stable literal export. */
export const ROOT_RULES_RETIREMENT = SECTION_LIFECYCLE_NOTICES.zh.rootRulesRetirement

/** Default Chinese scenario-routing replacement notice kept as a stable literal export. */
export const SCENARIO_ROUTING_REPLACEMENT = SECTION_LIFECYCLE_NOTICES.zh.scenarioRoutingReplacement

/** Default Chinese scenario-routing retirement notice kept as a stable literal export. */
export const SCENARIO_ROUTING_RETIREMENT = SECTION_LIFECYCLE_NOTICES.zh.scenarioRoutingRetirement

const TOOL_GUIDANCE_BY_LOCALE = Object.freeze({
  zh: Object.freeze({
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
  }),
  en: Object.freeze({
    [DELEGATE_TOOL]: Object.freeze({
      section: `${TOOL_GUIDANCE_SECTION_PREFIX}${DELEGATE_TOOL}`,
      order: 'TOOL_SUBAGENT',
      text: 'Use delegate for independent tasks; heterogeneous tasks may be called multiple times in the same turn for parallel dispatch.',
      retirement: 'delegate guidance is retired; do not call delegate.',
    }),
    [ORCHESTRATE_TOOL]: Object.freeze({
      section: `${TOOL_GUIDANCE_SECTION_PREFIX}${ORCHESTRATE_TOOL}`,
      order: 'TOOL_SUBAGENT',
      text: 'Use orchestrate for repetitive multi-item work organized as multi-stage pipelines.',
      retirement: 'orchestrate guidance is retired; do not call orchestrate.',
    }),
    [DELEGATE_STATUS_TOOL_NAME]: Object.freeze({
      section: `${TOOL_GUIDANCE_SECTION_PREFIX}${DELEGATE_STATUS_TOOL_NAME}`,
      order: 'TOOL_SUBAGENT',
      text: 'Use delegate_status to inspect delivery evidence or intervene in existing tasks.',
      retirement: 'delegate_status guidance is retired; do not call delegate_status.',
    }),
    [WORKTREE_MANAGE_TOOL]: Object.freeze({
      section: `${TOOL_GUIDANCE_SECTION_PREFIX}${WORKTREE_MANAGE_TOOL}`,
      order: 'TOOL_SUBAGENT',
      text:
        'When to use: call worktree_manage (action: "list" / "inspect" / "merge" / "discard" / "prune") to list managed worktrees, review changes in subagent worktrees, or explicitly merge, discard, or prune worktrees after review. ' +
        'Boundaries: root agent only; subagent worktrees are never auto-merged or auto-discarded and must be reviewed before explicit merge or discard. ' +
        'Review is read-only: use inspect with paths to filter targets, offset with nextDiffOffset for lossless diff pagination, statOnly for summary and file list without diff body, or read worktree files directly; all merge, discard, and prune operations go through this tool. ' +
        'Before merging, verify that the source repository branch still matches the current workspace; resolve conflicts or source drift before retrying. ' +
        'For large diffs or multi-module reviews, route read-only review via the scenario routing table when a matching reviewer/verifier entry exists; otherwise ask the user to choose between dispatching a read-only review subagent or allowing read tools for the main agent to review directly. ' +
        'During iteration, merge keeps and aligns the worktree in place so the worker can be reused; when finishing final delivery, pass deleteAfterMerge: true or call discard to remove remaining synced worktrees and leave the workspace clean.',
      retirement: 'worktree_manage guidance is retired or unavailable; do not call worktree_manage and follow the current system prompt, available tools, and user instructions.',
    }),
  }),
})

/**
 * Static `defineTool.guidance` for one orchestrator-owned tool in the requested locale.
 * Each `(toolName, locale)` pair returns one frozen object so cache identity stays stable.
 *
 * @param {string} toolName Registered tool name.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {{ section: string, order: 'TOOL_SUBAGENT', text: string, retirement: string } | undefined}
 */
export function toolGuidanceFor(toolName, locale) {
  if (typeof toolName !== 'string') return undefined
  const table = TOOL_GUIDANCE_BY_LOCALE[resolveLocale(locale)]
  return Object.hasOwn(table, toolName) ? table[toolName] : undefined
}

/**
 * Live `defineTool.guidance` whose `text` and `retirement` getters resolve `getLocale` on every read.
 * Each call returns one frozen object with static `section`/`order` and stable reference identity.
 *
 * @param {string} toolName Registered tool name.
 * @param {unknown} [getLocale] Live locale getter (called with no subject), locale tag, or options bag.
 * @returns {{ section: string, order: 'TOOL_SUBAGENT', readonly text: string, readonly retirement: string } | undefined}
 */
export function liveToolGuidanceFor(toolName, getLocale) {
  const base = toolGuidanceFor(toolName, 'en')
  if (base === undefined) return undefined
  const readLocale = () => resolveLocale(typeof getLocale === 'function' ? getLocale() : getLocale)
  const live = {}
  Object.defineProperties(live, {
    section: { value: base.section, enumerable: true },
    order: { value: base.order, enumerable: true },
    text: { enumerable: true, get: () => toolGuidanceFor(toolName, readLocale()).text },
    retirement: { enumerable: true, get: () => toolGuidanceFor(toolName, readLocale()).retirement },
  })
  return Object.freeze(live)
}

export const TEAM_SHARED_GOAL_RULE =
  '复杂协作先用 team_task_create 建立共享目标，派发时将 id 传入 team_task_id。任务板仅供对齐，不替代派发或写租约。'

/**
 * Localized native Team shared-goal guidance.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string}
 */
export function teamSharedGoalRule(locale) {
  return isEnglish(locale)
    ? 'For complex collaboration, create a shared goal with team_task_create first and pass its id via team_task_id when dispatching. The task board is for alignment only and does not replace delegation or write leases.'
    : TEAM_SHARED_GOAL_RULE
}

/**
 * Build the shared-goal reference note injected into a worker prompt.
 * @param {string} teamTaskId Native Team task identifier.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string}
 */
export function teamTaskPromptNote(teamTaskId, locale) {
  const id = JSON.stringify(teamTaskId)
  if (isEnglish(locale)) {
    return `Linked shared goal (team_task_id): ${id}. ` +
      `If team_task_get is available, call team_task_get({ task_id: ${id} }) first to inspect the shared goal read-only for alignment. ` +
      'Do not mutate shared task state unless the task explicitly asks you to update progress. If the tool is unavailable or fails, continue using the self-contained task description in this prompt.'
  }
  return `关联的共享目标（team_task_id）：${id}。` +
    `若 team_task_get 可用，先调用 team_task_get({ task_id: ${id} })，只读查看共享目标作为对齐参考。` +
    '除非任务明确要求更新进度，否则不要改写共享任务状态。若工具不可用或读取失败，按本提示中的完整自包含任务说明继续。'
}

/**
 * Render the session's dispatch guidance.
 * @param {{ mainAgentCollaborationEnabled?: boolean, childReusePolicy?: string, locale?: unknown }} [options]
 * @returns {string}
 */
export function dispatchRule({ mainAgentCollaborationEnabled = false, childReusePolicy = 'adaptive', locale } = {}) {
  if (isEnglish(locale)) {
    const reuse = childReusePolicy === 'independent'
      ? 'In independent mode, start a new subagent instead of waking a settled subagent with send_message. '
      : (childReusePolicy === 'strict'
          ? 'Prefer send_message to reuse an idle subagent; creating a new one as an exception requires allowNewReason. '
          : 'Reuse an idle subagent with send_message for related work, or create a new one for unrelated work. You may proactively switch models; create a new subagent when switching presets. ') +
        'Subagents archived after idle timeout cannot be reused. '
    return reuse + 'Dispatch independent tasks in the same turn, starting with 2-3 subagents within capacity and scaling as needed. ' +
      'Before dispatching or handing off, briefly state the stage summary and plan to the user in the same step. ' + (mainAgentCollaborationEnabled
        ? 'After delegate or resume handoff, only work in parallel on undelegated tasks to avoid duplication and write conflicts; if no independent work remains, end this turn and wait for completion notices. '
        : 'Once all delegate or resume handoffs succeed, end this turn immediately and wait for completion notices. ') +
      'Do not poll or ask subagents to send status messages.'
  }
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
 * Build the root rule text. `allowedTools` is the live whitelist the gate enforces; it is
 * consulted only for the conditional clauses and the empty-list reminder, never rendered as a name list.
 * @param {Iterable<string> | undefined} allowedTools Allowed tool names.
 * @param {{ mainAgentCollaborationEnabled?: boolean, childReusePolicy?: string, capacity?: object | null, locale?: unknown }} [options]
 * @returns {string}
 */
export function mainAgentRule(allowedTools, options = {}) {
  const { mainAgentCollaborationEnabled, childReusePolicy, capacity, locale } = options
  const allowed = [...new Set(allowedTools ?? [])]
  const capacityHint = formatSubagentCapacityHint(capacity, locale)
  if (isEnglish(locale)) {
    return (
      (mainAgentCollaborationEnabled ? 'Main agent collaborates on execution. ' : 'Main agent plans and delegates execution to subagents by default. ') +
      'The current tool table bounds what the main agent may call, and supervision limits take precedence. Do not probe hidden tools. ' +
      dispatchRule(options) + ' ' +
      (childReusePolicy === 'independent' ? '' : allowed.includes(DELEGATE_STATUS_TOOL_NAME)
        ? 'Update an idle subagent permissions with delegate_status(edit) first. '
        : 'Reused subagents keep their current writeScope and readOnly declaration. ') +
      (allowed.includes(ORCHESTRATE_TOOL) && !allowed.includes(DELEGATE_STATUS_TOOL_NAME)
        ? 'After a batch completion notice, check saved results first instead of redoing work; use foreground mode when you need results directly. ' : '') +
      'Write tasks re-acquire leases each turn, stop on conflicts or locked worktrees, and release leases when done. ' +
      'Subagents that abort without a closing summary retry automatically; do not re-dispatch during retries, and ask the user as directed when retries stop. ' +
      'Resume already-authorized tasks directly after a new session or compaction. Git write tasks default to isolated worktrees that are never auto-merged, ' +
      (allowed.includes(WORKTREE_MANAGE_TOOL) ? 'and must be reviewed and explicitly merged or discarded with worktree_manage. ' : 'and must be reviewed before explicit merge or discard. ') +
      'Select models for delegate, orchestrate, and stages from the scenario routing table, with explicit instructions in the current user message taking precedence. ' +
      'Provide provider and model together; resumed subagents may adjust reasoning_effort alone. Automatic fallback uses the configured chain. ' +
      (allowed.includes(DELEGATE_TOOL) || allowed.includes(ORCHESTRATE_TOOL)
        ? 'Omit agent_preset to use the default setting, or pass inherit to inherit the main agent preset. cwd resolves relative to the current directory and inherits when omitted. ' : '') +
      'For read-only tasks, pass readOnly: true explicitly, omit or leave writeScope empty, and state no writes; read-only tasks take no lease or worktree, have no OS read-only lock, and conflict with forced worktree isolation. ' +
      'Do not use shared or an empty writeScope as a substitute for readOnly: true. ' +
      (allowed.includes(DELEGATE_STATUS_TOOL_NAME) ? 'Use delegate_status(source) to verify the user original message. ' : '') +
      'writeScope coordinates leases rather than OS ACLs; DSH manages permissions and approvals. ' +
      (allowed.length === 0 ? 'No tools are currently available to the main agent (whitelist is empty). ' : '') +
      (capacityHint ? `${capacityHint} ` : '')
    )
  }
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
    '子代理无收尾中断时自动重试，期间勿重派；停止重试时按通知询问用户。' +
    '已授权任务在新会话或压缩后直接继续。Git 写任务默认独立 Worktree，不自动合回，' +
    (allowed.includes(WORKTREE_MANAGE_TOOL) ? '须用 worktree_manage 评审后显式合回或丢弃。' : '须评审后显式合回或丢弃。') +
    '主代理按情形路由表为 delegate、orchestrate 和各 stage 选模，本次用户指令优先。' +
    'provider/model 成对；续跑可单调 reasoning_effort。自动回退用配置列表。' +
    (allowed.includes(DELEGATE_TOOL) || allowed.includes(ORCHESTRATE_TOOL)
      ? 'agent_preset 省略走默认配置，inherit 继承主代理预设。cwd 相对当前目录，省略则继承。' : '') +
    '只读任务须显式传 readOnly: true，省略或留空 writeScope，明确禁止写入；无租约、不建树、无物理只读保护，与强制 worktree 互斥。' +
    '不要用 shared 或空写域代替只读声明。' +
    (allowed.includes(DELEGATE_STATUS_TOOL_NAME) ? '用 delegate_status(source) 核对用户原文。' : '') +
    'writeScope 协调租约，非 OS ACL；DSH 管理权限与审批。' +
    (allowed.length === 0 ? '当前主代理无可用工具（白名单为空）。' : '') +
    capacityHint +
    ' '
  )
}
