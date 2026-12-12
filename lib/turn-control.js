import { isDelegatedChild } from './gate.js'

/**
 * Track one model batch per root. DSH ORs successful conclusion flags, including
 * when a different call fails. Only the normal stopping hook may request repair.
 * @param {{resolve: Function, loadMessage: Function, warn: Function}} options
 */
export function createTurnControl({ resolve, loadMessage, warn }) {
  const batches = new WeakMap()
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
    if (enabled(agent)) batches.set(agent, { turn, failed: false, concluded: false })
  }

  function clear(agent) {
    batches.delete(agent)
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
    if (value?.kind === 'activation' && value.subagentId) conclude(exec)
  }

  async function deliver(exec, next) {
    if (!enabled(exec.agent)) return next()
    const receipt = await next()
    if (receipt?.isError !== true && (receipt?.isError === false || receipt?.value?.messageId)) {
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

  async function stopping({ agent, turn, signal }) {
    const batch = batches.get(agent)
    if (!batch?.failed || !batch.concluded || batch.turn !== turn || signal?.aborted) return
    batches.delete(agent)
    try {
      const createMessage = await loadMessage()
      if (signal?.aborted) return
      if (!createMessage || typeof agent.inject !== 'function') {
        warn('本批派发部分失败，宿主不支持自动补充纠错消息，请检查工具结果。')
        return
      }
      agent.inject(createMessage({
        content: [{ type: 'text', text: '本批工具存在失败或投递结果不明。仅处理失败项；已启动或投递不明的任务不得重复派发。' }],
        source: { kind: 'orchestrator-batch-repair', form: 'notice' },
      }))
    } catch (error) {
      warn(`派发纠错提示未送达：${error.message}`)
    }
  }

  return { begin, clear, transport, handoff, deliver, status, result, stopping }
}
