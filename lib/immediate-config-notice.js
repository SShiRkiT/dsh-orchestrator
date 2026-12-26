/**
 * Immediate mid-turn configuration change notices (Mode A).
 *
 * When `immediateConfigApply` is enabled and a root agent is actively running a turn,
 * changes to prompt- or tool-schema-visible configuration take effect on the very next
 * step instead of waiting for `turn/end`. This module diffs those visible fields against
 * the snapshot the agent last observed and maintains a single coalesced `next-step`
 * notice via `agent.inject` / `agent.inbox.replace` / `agent.inbox.remove`.
 */

import { switchNoticeText } from './switch-notice.js'
import { isEnglish, pickLocale, resolveLocale } from './locale.js'

/** Durable `source.kind` carried by immediate mid-turn configuration update notices. */
export const CONFIG_UPDATE_SOURCE_KIND = 'orchestrator-config-update'

const messageOf = (error) => (error instanceof Error ? error.message : String(error))

function createLazyMessageLoader(loadLlm, logger) {
  let warned = false
  let cached
  const warn = (message) => {
    try { logger?.warn?.(message) } catch {}
  }
  return async () => {
    if (warned) return undefined
    if (cached !== undefined) return cached
    let llm
    try {
      llm = await loadLlm()
    } catch (error) {
      warned = true
      warn(`orchestrator: immediate config notice: cannot load @deepseek-ai/dsh-llm; mid-turn config notices are disabled: ${messageOf(error)}`)
      return undefined
    }
    if (typeof llm?.createUserMessage !== 'function') {
      warned = true
      warn('orchestrator: immediate config notice: @deepseek-ai/dsh-llm does not export createUserMessage; mid-turn config notices are disabled')
      return undefined
    }
    cached = llm.createUserMessage
    return cached
  }
}

const onOff = (flag, locale) => isEnglish(locale) ? (flag ? 'ON' : 'OFF') : (flag ? '开启' : '关闭')

const REUSE_POLICY_LABELS = Object.freeze({
  zh: Object.freeze({
    strict: '严格复用（strict）',
    adaptive: '自适应复用（adaptive）',
    independent: '独立派发（independent）',
  }),
  en: Object.freeze({
    strict: 'strict reuse (strict)',
    adaptive: 'adaptive reuse (adaptive)',
    independent: 'independent dispatch (independent)',
  }),
})

/**
 * Test whether a message is an orchestrator immediate-config-update notice.
 * @param {unknown} message
 * @returns {boolean}
 */
export function isConfigUpdateMessage(message) {
  return message?.source?.kind === CONFIG_UPDATE_SOURCE_KIND
}

/**
 * Normalize the main-agent-visible policy fields that alter the system prompt, tool
 * schema, gate or main-agent execution rules.
 *
 * Backend operational knobs (`workerRoute`, `workerFallback*`, `autoRetry*`, `supervise*`,
 * `childIdleTimeoutMinutes`, `peerReadOnlyConsultEnabled`) do not enter the main agent's
 * prompt or tool schema and are intentionally omitted to avoid noisy mid-turn notices.
 *
 * @param {{
 *   config?: Record<string, unknown>,
 *   allowed?: Iterable<string>,
 *   canInheritContext?: boolean,
 * }} input
 * @returns {{
 *   enabled: boolean,
 *   allowedTools: string[],
 *   mainAgentCollaborationEnabled: boolean,
 *   childReusePolicy: string,
 *   worktreeIsolationEnabled: boolean,
 *   deleteWorktreeAfterMerge: boolean,
 *   delegateInheritContextEnabled: boolean,
 *   canInheritContext: boolean,
 *   scenarioRoutingEnabled: boolean,
 *   scenarioRoutingEntries: Array<{
 *     scenario: string,
 *     scenarioLabel: string,
 *     provider: string,
 *     model: string,
 *     reasoningEffort: string,
 *     agentPreset: string,
 *     enabled: boolean,
 *   }>,
 * }}
 */
export function extractPromptPolicySnapshot({
  config,
  allowed,
  canInheritContext,
} = {}) {
  const allowedTools = [...new Set(
    [...(allowed ?? [])].filter((name) => typeof name === 'string' && name !== ''),
  )].sort()
  const rawEntries = Array.isArray(config?.scenarioRoutingEntries) ? config.scenarioRoutingEntries : []
  const scenarioRoutingEntries = rawEntries.map((entry) => ({
    scenario: String(entry?.scenario ?? ''),
    scenarioLabel: String(entry?.scenarioLabel ?? ''),
    provider: String(entry?.provider ?? ''),
    model: String(entry?.model ?? ''),
    reasoningEffort: String(entry?.reasoningEffort ?? ''),
    agentPreset: String(entry?.agentPreset ?? ''),
    enabled: entry?.enabled !== false,
  }))
  const inheritFlag = config?.delegateInheritContextEnabled === true
  return {
    enabled: config?.enabled === true,
    allowedTools,
    mainAgentCollaborationEnabled: config?.mainAgentCollaborationEnabled === true,
    childReusePolicy: typeof config?.childReusePolicy === 'string' ? config.childReusePolicy : 'adaptive',
    worktreeIsolationEnabled: config?.worktreeIsolationEnabled !== false,
    deleteWorktreeAfterMerge: config?.deleteWorktreeAfterMerge === true,
    delegateInheritContextEnabled: inheritFlag,
    canInheritContext: typeof canInheritContext === 'boolean' ? canInheritContext : inheritFlag,
    scenarioRoutingEnabled: config?.scenarioRoutingEnabled === true,
    scenarioRoutingEntries,
  }
}

function sameList(left, right) {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

function formatAllowedDiff(previous, current, locale) {
  const prevSet = new Set(previous)
  const currSet = new Set(current)
  const added = current.filter((name) => !prevSet.has(name))
  const removed = previous.filter((name) => !currSet.has(name))
  const parts = []
  if (isEnglish(locale)) {
    if (added.length > 0) parts.push(`added: ${added.join(', ')}`)
    if (removed.length > 0) parts.push(`removed: ${removed.join(', ')}`)
    return parts.length > 0 ? `Main-agent tool whitelist updated (${parts.join('; ')})` : 'Main-agent tool whitelist updated'
  }
  if (added.length > 0) parts.push(`新增：${added.join(', ')}`)
  if (removed.length > 0) parts.push(`移除：${removed.join(', ')}`)
  return parts.length > 0 ? `主代理工具白名单已更新（${parts.join('；')}）` : '主代理工具白名单已更新'
}

/**
 * Compare two normalized prompt-policy snapshots and return structured change items.
 *
 * @param {ReturnType<typeof extractPromptPolicySnapshot> | undefined} previous
 * @param {ReturnType<typeof extractPromptPolicySnapshot>} current
 * @param {unknown} [locale]
 * @returns {Array<{ field: string, summary: string }>}
 */
export function diffPromptPolicy(previous, current, locale) {
  if (!previous || !current) return []
  const loc = resolveLocale(locale)
  const en = loc === 'en'
  const changes = []
  if (previous.enabled !== current.enabled) {
    changes.push({ field: 'enabled', summary: switchNoticeText(current.enabled, loc) })
  }
  if (!sameList(previous.allowedTools, current.allowedTools)) {
    changes.push({ field: 'allowedTools', summary: formatAllowedDiff(previous.allowedTools, current.allowedTools, loc) })
  }
  if (previous.mainAgentCollaborationEnabled !== current.mainAgentCollaborationEnabled) {
    changes.push({
      field: 'mainAgentCollaborationEnabled',
      summary: en
        ? `Main-agent collaboration is now ${onOff(current.mainAgentCollaborationEnabled, loc)}`
        : `主代理协同工作已切换为「${onOff(current.mainAgentCollaborationEnabled, loc)}」`,
    })
  }
  if (previous.childReusePolicy !== current.childReusePolicy) {
    const label = REUSE_POLICY_LABELS[loc][current.childReusePolicy] ?? current.childReusePolicy
    changes.push({
      field: 'childReusePolicy',
      summary: en
        ? `Subagent reuse policy is now ${label}`
        : `子代理复用策略已切换为「${label}」`,
    })
  }
  if (previous.worktreeIsolationEnabled !== current.worktreeIsolationEnabled) {
    changes.push({
      field: 'worktreeIsolationEnabled',
      summary: en
        ? `Worktree write isolation is now ${onOff(current.worktreeIsolationEnabled, loc)}`
        : `Worktree 写入隔离已切换为「${onOff(current.worktreeIsolationEnabled, loc)}」`,
    })
  }
  if (previous.deleteWorktreeAfterMerge !== current.deleteWorktreeAfterMerge) {
    changes.push({
      field: 'deleteWorktreeAfterMerge',
      summary: en
        ? `Auto-delete worktree after merge is now ${onOff(current.deleteWorktreeAfterMerge, loc)}`
        : `合回后自动删除工作树已切换为「${onOff(current.deleteWorktreeAfterMerge, loc)}」`,
    })
  }
  if (previous.delegateInheritContextEnabled !== current.delegateInheritContextEnabled ||
      previous.canInheritContext !== current.canInheritContext) {
    changes.push({
      field: 'delegateInheritContextEnabled',
      summary: en
        ? `Subagent context inheritance updated (switch: ${onOff(current.delegateInheritContextEnabled, loc)}, currently effective: ${onOff(current.canInheritContext, loc)})`
        : `子代理上下文继承已更新（开关：${onOff(current.delegateInheritContextEnabled, loc)}，当前可用：${onOff(current.canInheritContext, loc)}）`,
    })
  }
  const routingChanged = previous.scenarioRoutingEnabled !== current.scenarioRoutingEnabled ||
    JSON.stringify(previous.scenarioRoutingEntries) !== JSON.stringify(current.scenarioRoutingEntries)
  if (routingChanged) {
    const activeCount = current.scenarioRoutingEntries.filter((entry) => entry.enabled !== false).length
    changes.push({
      field: 'scenarioRouting',
      summary: en
        ? `Scenario model routing updated (${onOff(current.scenarioRoutingEnabled, loc)}, ${activeCount} active ${activeCount === 1 ? 'entry' : 'entries'})`
        : `情形模型路由表已更新（当前${onOff(current.scenarioRoutingEnabled, loc)}，启用 ${activeCount} 条）`,
    })
  }
  return changes
}

/**
 * Render the user-role notice injected into `next-step` when Mode A applies changes mid-turn.
 *
 * @param {Array<{ field: string, summary: string }>} changes
 * @param {ReturnType<typeof extractPromptPolicySnapshot>} current
 * @param {unknown} [locale]
 * @returns {string}
 */
export function formatImmediateConfigNotice(changes, current, locale) {
  const loc = resolveLocale(locale)
  const switchItem = changes.find((item) => item.field === 'enabled')
  const otherItems = changes.filter((item) => item.field !== 'enabled')
  const lines = [pickLocale(loc,
    '【插件配置已即时更新】当前已开启回合中立即应用模式，以下变更已在本步生效并刷新系统提示词与工具表：',
    '[Plugin configuration updated immediately] Mid-turn immediate apply is ON. The following changes take effect on this step with refreshed system prompt and tool surface:')]
  if (switchItem) lines.push(switchItem.summary)
  for (const item of otherItems) lines.push(`- ${item.summary}`)
  lines.push(pickLocale(loc,
    current.enabled
      ? '请立即按最新工具表、编排规则与路由配置继续当前步骤。'
      : '请立即按最新工具表与规则继续当前步骤。',
    current.enabled
      ? 'Continue this step immediately using the updated tool surface, orchestration rules, and routing configuration.'
      : 'Continue this step immediately using the updated tool surface and rules.'))
  return lines.join('\n')
}

function removeQueuedConfigNotices(agent) {
  const nextStep = Array.isArray(agent?.inbox?.nextStep) ? agent.inbox.nextStep : []
  if (typeof agent?.inbox?.remove !== 'function') return 0
  let removed = 0
  for (const item of nextStep.filter(isConfigUpdateMessage)) {
    if (agent.inbox.remove(item.id) !== false) removed += 1
  }
  return removed
}

function upsertNextStepNotice(agent, message) {
  const nextStep = Array.isArray(agent?.inbox?.nextStep) ? agent.inbox.nextStep : []
  const existing = nextStep.filter(isConfigUpdateMessage)
  if (existing.length === 0 || typeof agent?.inbox?.replace !== 'function') {
    agent.inject(message)
    return 'injected'
  }
  const target = existing[0]
  const rebuilt = { ...message, id: target.id ?? message.id }
  const replaced = agent.inbox.replace(target.id, rebuilt)
  if (replaced === false) {
    agent.inject(message)
    return 'injected'
  }
  for (const extra of existing.slice(1)) {
    if (typeof agent.inbox.remove !== 'function') break
    const stillQueued = Array.isArray(agent.inbox.nextStep) &&
      agent.inbox.nextStep.some((item) => item?.id === extra.id)
    if (stillQueued) agent.inbox.remove(extra.id)
  }
  return 'replaced'
}

/**
 * Coordinate Mode A mid-turn configuration change notices across root agents.
 *
 * Each agent maintains the policy baseline it last observed (at creation, turn start, or
 * step entry). When `immediateConfigApply` is on and the agent is mid-turn, rapid edits
 * coalesce into a single `next-step` slot; reverting back to the baseline removes the
 * unclaimed slot cleanly.
 *
 * @param {{
 *   readPolicy: (agent: object) => ReturnType<typeof extractPromptPolicySnapshot>,
 *   isImmediate: (agent: object) => boolean,
 *   isActiveTurn: (agent: object) => boolean,
 *   isSupervisionTurn?: (agent: object) => boolean,
 *   loadMessage?: () => Promise<((input: object) => object) | undefined>,
 *   loadLlm?: () => Promise<{ createUserMessage?: (input: object) => object }>,
 *   logger?: { warn?: (message: string) => void },
 *   isActive?: () => boolean,
 * }} deps
 */
export function createImmediateConfigNotices({
  readPolicy,
  isImmediate,
  isActiveTurn,
  isSupervisionTurn = () => false,
  loadMessage,
  loadLlm = () => import('@deepseek-ai/dsh-llm'),
  logger,
  isActive = () => true,
  getLocale,
}) {
  /** @type {Map<string, ReturnType<typeof extractPromptPolicySnapshot>>} */
  const baselines = new Map()
  /** @type {Map<string, Promise<void>>} */
  const pending = new Map()

  const loadCreator = typeof loadMessage === 'function'
    ? loadMessage
    : createLazyMessageLoader(loadLlm, logger)

  const warn = (message) => {
    try { logger?.warn?.(message) } catch {}
  }

  const safeReadPolicy = (agent) => {
    try {
      return readPolicy(agent)
    } catch (error) {
      warn(`orchestrator: immediate config notice: cannot read policy for ${agent?.id}: ${messageOf(error)}`)
      return undefined
    }
  }

  /** Seed initial baseline once when a root agent is registered. */
  const seed = (agent) => {
    const id = agent?.id
    if (typeof id !== 'string' || id === '' || baselines.has(id)) return
    const snapshot = safeReadPolicy(agent)
    if (snapshot !== undefined) baselines.set(id, snapshot)
  }

  /** Update the committed baseline whenever a turn starts or a normal step enters. */
  const recordStepBaseline = (agent) => {
    const id = agent?.id
    if (typeof id !== 'string' || id === '') return
    const snapshot = safeReadPolicy(agent)
    if (snapshot !== undefined) baselines.set(id, snapshot)
  }

  /** Remove any unclaimed immediate-config notice left in `nextStep` when a turn ends. */
  const onTurnEnded = (agent) => {
    if (!agent) return
    removeQueuedConfigNotices(agent)
  }

  const deliverNow = async (agent) => {
    const id = agent?.id
    if (typeof id !== 'string' || id === '' || !isActive()) return
    if (!isImmediate(agent) || !isActiveTurn(agent) || isSupervisionTurn(agent)) return
    const previous = baselines.get(id)
    const beforeAwait = safeReadPolicy(agent)
    if (!previous || !beforeAwait) return
    const initialChanges = diffPromptPolicy(previous, beforeAwait)
    if (initialChanges.length === 0) {
      removeQueuedConfigNotices(agent)
      return
    }
    if (typeof agent.inject !== 'function') return
    const createMessage = await loadCreator()
    if (!createMessage || !isActive() || !isImmediate(agent) || !isActiveTurn(agent) || isSupervisionTurn(agent)) {
      return
    }
    const committed = baselines.get(id)
    const current = safeReadPolicy(agent)
    if (!committed || !current) return
    const loc = resolveLocale(typeof getLocale === 'function' ? getLocale(agent) : getLocale)
    const changes = diffPromptPolicy(committed, current, loc)
    if (changes.length === 0) {
      removeQueuedConfigNotices(agent)
      return
    }
    try {
      const message = createMessage({
        content: [{ type: 'text', text: formatImmediateConfigNotice(changes, current, loc) }],
        source: {
          kind: CONFIG_UPDATE_SOURCE_KIND,
          form: 'notice',
          summary: pickLocale(loc, '配置已即时更新', 'Configuration updated immediately'),
          enabled: current.enabled,
          fields: changes.map((item) => item.field),
        },
      })
      upsertNextStepNotice(agent, message)
    } catch (error) {
      warn(`orchestrator: main agent ${id}: cannot inject immediate config notice: ${messageOf(error)}`)
    }
  }

  /**
   * Observe a configuration change for one root agent.
   * Returns the queued delivery promise when scheduled, or `undefined` when skipped.
   * @param {object} agent
   * @returns {Promise<void> | undefined}
   */
  const observe = (agent) => {
    const id = agent?.id
    if (typeof id !== 'string' || id === '' || !isActive()) return undefined
    if (!baselines.has(id)) seed(agent)
    if (!isImmediate(agent) || !isActiveTurn(agent) || isSupervisionTurn(agent)) return undefined
    const prior = pending.get(id) ?? Promise.resolve()
    const task = prior.then(() => deliverNow(agent)).finally(() => {
      if (pending.get(id) === task) pending.delete(id)
    })
    pending.set(id, task)
    return task
  }

  const forget = (agentId) => {
    baselines.delete(agentId)
    pending.delete(agentId)
  }

  const clear = () => {
    baselines.clear()
    pending.clear()
  }

  return {
    seed,
    recordStepBaseline,
    onTurnEnded,
    observe,
    forget,
    clear,
  }
}
