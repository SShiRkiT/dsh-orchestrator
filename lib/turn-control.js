import { isDelegatedChild } from './gate.js'
import { pickLocale, resolveLocale } from './locale.js'

/** Recency reminder appended to successful handoff tool receipts. */
export const HANDOFF_RECENCY_REMINDER =
  '提示：若本批任务已全部派发，请简述已确认的交接安排后直接结束本回合静默等待完成通知；勿轮询 delegate_status。'

const HANDOFF_RECENCY_REMINDER_EN =
  'Note: Once all tasks in this batch have been dispatched, briefly summarize the confirmed handoff and end this turn silently to await completion notices; do not poll delegate_status.'

/** Recency reminder appended when main-agent collaboration mode is enabled. */
export const HANDOFF_RECENCY_REMINDER_COLLAB =
  '提示：协同模式已开启，派发后可继续并行处理未委派的独立工作（避免与子代理写域冲突）；若无其他独立工作再简述交接并结束本回合等待完成通知，勿轮询 delegate_status。'

/** Recency reminder appended when main-agent collaboration mode is enabled (English). */
export const HANDOFF_RECENCY_REMINDER_COLLAB_EN =
  'Note: Collaboration mode is enabled. After dispatch, you may continue undelegated independent work in parallel (avoiding write-scope conflicts with subagents); once no independent work remains, briefly summarize the handoff and end this turn to await completion notices. Do not poll delegate_status.'

/**
 * Localized recency reminder appended to accepted handoff receipts.
 * Accepts a locale value/getter/options bag, or a single `{ locale, collaborative }` object.
 * @param {unknown} [locale] Explicit locale, getter, or options bag; or the sole `{ locale, collaborative }` bag.
 * @param {{ collaborative?: boolean }} [options] Collaboration switch selects the collaborative reminder.
 * @returns {string}
 */
export function handoffRecencyReminder(locale, options) {
  const single = options === undefined && locale !== null && typeof locale === 'object'
  const bag = single ? locale : { locale, collaborative: options?.collaborative }
  if (bag.collaborative === true) {
    return pickLocale(bag.locale, HANDOFF_RECENCY_REMINDER_COLLAB, HANDOFF_RECENCY_REMINDER_COLLAB_EN)
  }
  return pickLocale(bag.locale, HANDOFF_RECENCY_REMINDER, HANDOFF_RECENCY_REMINDER_EN)
}

/** Executions whose successful send_message delivery carries the recency reminder. */
const remindedExecutions = new WeakSet()

/**
 * Whether deliver() accepted this execution's send_message receipt and attached the
 * handoff reminder. DSH 0.3.0 re-renders a successful tools/execute wrapper result
 * through the tool's own output.render, so tools/post-execute uses this marker to
 * project the reminder onto the canonical model-visible content.
 * @param {object} exec
 * @returns {boolean}
 */
export function isHandoffReminded(exec) {
  return Boolean(exec && typeof exec === 'object' && remindedExecutions.has(exec))
}

/**
 * Append the recency reminder to a successful handoff receipt without mutating it.
 * Text blocks are extended in place in a new array, keeping value, isError and every
 * other field from the original receipt. A receipt that already contains the reminder
 * is returned unchanged, so repeated projection is idempotent.
 * @param {object} receipt - tool receipt, normally `{ isError: false, value, content }`.
 * @param {string} [reminder] - sentence to append.
 * @returns {object} original receipt on failure or when already present; otherwise a shallow copy.
 */
export function appendHandoffReminder(receipt, reminder) {
  const isLocaleInput = reminder === undefined || reminder === null ||
    reminder === 'zh' || reminder === 'en' ||
    typeof reminder === 'function' || typeof reminder === 'object'
  const text = isLocaleInput ? handoffRecencyReminder(reminder) : reminder
  const alreadyPresent = (value) => value.includes(text) || value.includes(HANDOFF_RECENCY_REMINDER) ||
    value.includes(HANDOFF_RECENCY_REMINDER_EN) || value.includes(HANDOFF_RECENCY_REMINDER_COLLAB) ||
    value.includes(HANDOFF_RECENCY_REMINDER_COLLAB_EN)
  if (!receipt || typeof receipt !== 'object' || receipt.isError === true) return receipt
  const content = receipt.content
  if (typeof content === 'string') {
    if (alreadyPresent(content)) return receipt
    return { ...receipt, content: content === '' ? text : `${content}\n${text}` }
  }
  if (!Array.isArray(content)) {
    if (content === undefined || content === null) {
      return { ...receipt, content: [{ type: 'text', text: text }] }
    }
    return receipt
  }
  if (content.some((block) => block?.type === 'text' && typeof block?.text === 'string' && alreadyPresent(block.text))) {
    return receipt
  }
  const blocks = [...content]
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]
    if (block?.type === 'text' && typeof block?.text === 'string') {
      blocks[index] = { ...block, text: block.text === '' ? text : `${block.text}\n${text}` }
      return { ...receipt, content: blocks }
    }
  }
  blocks.push({ type: 'text', text: text })
  return { ...receipt, content: blocks }
}

/**
 * Track one model batch per root. DSH ORs successful conclusion flags, including
 * when a different call fails. Only the normal stopping hook may request repair.
 * Successful handoffs never conclude the turn: the reminder travels in the tool
 * receipt itself. Repeated identical delegate_status polling remains the only
 * plugin-requested conclusion.
 * @param {{resolve: Function, loadMessage: Function, warn: Function}} options
 */
export function createTurnControl({ resolve, loadMessage, warn, getLocale }) {
  const batches = new WeakMap()
  const polling = new WeakMap()
  const marked = new WeakSet()
  const transports = new WeakMap()
  let warned = false
  const localeOf = (agent) => resolveLocale(typeof getLocale === 'function' ? getLocale(agent) : getLocale)

  function enabled(agent) {
    if (!agent || isDelegatedChild(agent)) return false
    const config = resolve(agent)
    return config.enabled && !config.mainAgentCollaborationEnabled
  }

  function begin({ agent, turn, step }, messages) {
    if (!agent || isDelegatedChild(agent)) return
    batches.delete(agent)
    if (step === 1 || messages?.some((message) => message.source?.kind !== 'runtime-context')) polling.delete(agent)
    if (enabled(agent)) {
      batches.set(agent, { turn, failed: false, concluded: false, handoff: false })
    }
  }

  function clear(agent) {
    batches.delete(agent)
    polling.delete(agent)
    transports.delete(agent)
  }

  /**
   * Drop batch state when its turn ends, normally or abnormally.
   * @param {object} agent
   * @param {number | undefined} turn
   */
  function turnEnded(agent, turn) {
    if (turn === undefined || batches.get(agent)?.turn === turn) batches.delete(agent)
  }

  // Some SDK versions expose only the parent call identity, not the parent exec.
  async function transport(exec, next) {
    if (!enabled(exec.agent) || !exec.callId) return next()
    let active = transports.get(exec.agent)
    if (!active) transports.set(exec.agent, active = new Map())
    active.set(exec.callId, exec)
    try {
      return await next()
    } finally {
      active.delete(exec.callId)
    }
  }

  function mark(exec) {
    if (marked.has(exec)) return
    if (typeof exec.concludeTurn !== 'function') {
      if (!warned) warn(pickLocale(localeOf(exec.agent), '宿主缺少 concludeTurn，派发后降级为提示词等待。', 'Host lacks concludeTurn; falling back to prompt-level waiting after dispatch.'))
      warned = true
      return
    }
    exec.concludeTurn()
    marked.add(exec)
  }

  function conclude(exec) {
    if (!enabled(exec.agent) || exec.signal?.aborted) return
    mark(exec)
    const outer = transports.get(exec.agent)?.get(exec.rootCallId) ?? exec.parent
    if (outer && (!outer.agent || outer.agent === exec.agent)) mark(outer)
  }

  /**
   * Record a successful delegate handoff for the current batch. Kept as a stable
   * interface for callers; it no longer asks the host to conclude the turn.
   * @param {object} exec
   * @param {object} [value]
   */
  function handoff(exec, value) {
    if (value?.kind === 'activation' && value.subagentId) {
      const batch = batches.get(exec.agent)
      if (batch) batch.handoff = true
    }
  }

  async function deliver(exec, next) {
    if (!enabled(exec.agent)) return next()
    const receipt = await next()
    const batch = batches.get(exec.agent)
    if (receipt?.isError !== true && (receipt?.isError === false || receipt?.value?.messageId)) {
      if (batch) batch.handoff = true
      remindedExecutions.add(exec)
      return appendHandoffReminder(receipt, handoffRecencyReminder(localeOf(exec.agent)))
    }
    if (batch) batch.failed = true
    return receipt
  }

  function status(exec, args, details) {
    const agent = exec.agent
    if (!enabled(agent) || !['query', 'summary'].includes(args?.action ?? 'query') ||
        !details?.counts?.running || !batches.has(agent)) return
    // Preserve the first answer to an explicit query and any change in delivery evidence.
    const evidence = JSON.stringify([args?.childId, details.counts, details.items?.map((item) => {
      const row = item.evidence ?? item
      return [item.childId, item.state, row.runId, row.attemptSeq, row.dispatchState, row.leaseState,
        row.stopReason, row.endedAt, row.actionPhase, row.worktreeState ?? row.worktree?.state,
        row.mergeCommit ?? row.worktree?.mergeCommit]
    })])
    if (polling.get(agent) === evidence) conclude(exec)
    polling.set(agent, evidence)
  }

  function result(exec, outcome) {
    const batch = batches.get(exec.agent)
    if (!batch) return
    if (outcome?.isError) batch.failed = true
    if (marked.has(exec) && outcome?.concludesTurn === true) batch.concluded = true
    if (exec.name !== 'delegate_status' && exec.name !== 'run_code') polling.delete(exec.agent)
  }

  /**
   * Inject a host notice and report whether `agent.inject` was actually called.
   * Cancellation, an unsupported host, or a thrown error all return false.
   * @returns {Promise<boolean>}
   */
  async function injectNotice(agent, signal, { text, kind, unsupportedWarning, errorPrefix }) {
    try {
      const createMessage = await loadMessage()
      if (signal?.aborted) return false
      if (!createMessage || typeof agent.inject !== 'function') {
        warn(unsupportedWarning)
        return false
      }
      agent.inject(createMessage({
        content: [{ type: 'text', text }],
        source: { kind, form: 'notice' },
      }))
      return true
    } catch (error) {
      warn(`${errorPrefix}${error.message}`)
      return false
    }
  }

  async function stopping({ agent, turn, signal }) {
    const batch = batches.get(agent)
    if (!batch || !batch.concluded || batch.turn !== turn || signal?.aborted) return
    if (batch.failed) {
      batches.delete(agent)
      const loc = localeOf(agent)
      await injectNotice(agent, signal, {
        text: pickLocale(loc,
          '本批工具存在失败或投递结果不明。仅处理失败项；已启动或投递不明的任务不得重复派发。',
          'One or more tool calls in this batch failed or have uncertain delivery. Handle only the failed items; do not re-dispatch tasks that already started or have uncertain delivery.'),
        kind: 'orchestrator-batch-repair',
        unsupportedWarning: pickLocale(loc,
          '本批派发部分失败，宿主不支持自动补充纠错消息，请检查工具结果。',
          'Part of this dispatch batch failed and the host cannot inject a repair notice; inspect the tool results.'),
        errorPrefix: pickLocale(loc, '派发纠错提示未送达：', 'Failed to deliver dispatch repair notice: '),
      })
      return
    }
  }

  return { begin, clear, turnEnded, transport, handoff, deliver, status, result, stopping }
}
