import { isDelegatedChild } from './gate.js'

/** Check whether an assistant message contains non-empty visible text. */
function hasVisibleAssistantText(message) {
  const content = message?.content
  if (typeof content === 'string') return content.trim() !== ''
  if (!Array.isArray(content)) return false
  return content.some((part) => part?.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '')
}

/**
 * Track one model batch per root. DSH ORs successful conclusion flags, including
 * when a different call fails. Only the normal stopping hook may request repair.
 * @param {{resolve: Function, loadMessage: Function, warn: Function}} options
 */
export function createTurnControl({ resolve, loadMessage, warn }) {
  const batches = new WeakMap()
  const summarizedTurns = new WeakMap()
  const polling = new WeakMap()
  const marked = new WeakSet()
  const transports = new WeakMap()
  let warned = false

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
      batches.set(agent, {
        turn,
        failed: false,
        concluded: false,
        handoff: false,
        hasAssistantMessage: false,
        hasVisibleText: false,
      })
    }
  }

  function assistant(agent, data) {
    const batch = batches.get(agent)
    if (!batch || (data?.turn !== undefined && data.turn !== batch.turn)) return
    batch.hasAssistantMessage = true
    if (hasVisibleAssistantText(data?.message)) batch.hasVisibleText = true
  }

  function clear(agent) {
    batches.delete(agent)
    summarizedTurns.delete(agent)
    polling.delete(agent)
    transports.delete(agent)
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
      if (!warned) warn('宿主缺少 concludeTurn，派发后降级为提示词等待。')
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

  function handoff(exec, value) {
    if (value?.kind === 'activation' && value.subagentId) {
      const batch = batches.get(exec.agent)
      if (batch) batch.handoff = true
      conclude(exec)
    }
  }

  async function deliver(exec, next) {
    if (!enabled(exec.agent)) return next()
    const receipt = await next()
    if (receipt?.isError !== true && (receipt?.isError === false || receipt?.value?.messageId)) {
      const batch = batches.get(exec.agent)
      if (batch) batch.handoff = true
      conclude(exec)
      // An unchanged canonical result bypasses the host's success projection.
      // Re-project only an accepted delivery, retaining any deferred contexts.
      if (marked.has(exec)) return { ...receipt }
    } else {
      const batch = batches.get(exec.agent)
      if (batch) batch.failed = true
    }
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

  async function injectNotice(agent, signal, { text, kind, unsupportedWarning, errorPrefix }) {
    try {
      const createMessage = await loadMessage()
      if (signal?.aborted) return
      if (!createMessage || typeof agent.inject !== 'function') {
        warn(unsupportedWarning)
        return
      }
      agent.inject(createMessage({
        content: [{ type: 'text', text }],
        source: { kind, form: 'notice' },
      }))
    } catch (error) {
      warn(`${errorPrefix}：${error.message}`)
    }
  }

  async function stopping({ agent, turn, signal }) {
    const batch = batches.get(agent)
    if (!batch || !batch.concluded || batch.turn !== turn || signal?.aborted) return
    if (batch.failed) {
      batches.delete(agent)
      await injectNotice(agent, signal, {
        text: '本批工具存在失败或投递结果不明。仅处理失败项；已启动或投递不明的任务不得重复派发。',
        kind: 'orchestrator-batch-repair',
        unsupportedWarning: '本批派发部分失败，宿主不支持自动补充纠错消息，请检查工具结果。',
        errorPrefix: '派发纠错提示未送达',
      })
      return
    }
    if (enabled(agent) && batch.handoff && batch.hasAssistantMessage && !batch.hasVisibleText && summarizedTurns.get(agent) !== turn) {
      batches.delete(agent)
      summarizedTurns.set(agent, turn)
      await injectNotice(agent, signal, {
        text: '本批任务已成功交接，但上一步未向用户输出正文说明。请简明向用户汇报当前临时结论与已交接的任务安排后直接结束本回合；不要重复派发已启动任务或轮询状态。',
        kind: 'orchestrator-handoff-summary',
        unsupportedWarning: '本批任务静默交接，宿主不支持自动补充汇报提示。',
        errorPrefix: '交接汇报提示未送达',
      })
    }
  }

  return { begin, assistant, clear, transport, handoff, deliver, status, result, stopping }
}
