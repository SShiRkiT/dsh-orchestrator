/** Pair a continuation with one new host run, never with the inbox receipt.
 * @param {Function} selectChildModel Host adapter for a complete model choice.
 * @returns {object} A registry scoped to one plugin instance.
 */
export function createStageRuns(selectChildModel) {
  const pending = new Map()

  function resume(previous, spec, selection) {
    const { childId, agentName } = previous
    const { parent, prompt, signal } = spec
    let finished = false
    let resolve, reject
    const outcome = new Promise((ok, fail) => { resolve = ok; reject = fail })
    const handle = {
      childId, agentName, reused: true,
      async deliver(subagents) {
        signal.throwIfAborted()
        if (selection) {
          await selectChildModel(parent, childId, selection, signal)
          handle.selected = selection
        }
        signal.throwIfAborted()
        if (pending.has(childId)) throw new Error('同一代理已有阶段待结算。')
        pending.set(childId, { handle, previous, parentId: parent.id, resolve, reject })
        const receipt = subagents.sendMessage(parent, childId, prompt, { signal })
        const [, result] = await Promise.all([receipt, outcome])
        return result
      },
      start(subagents) {
        handle.result = handle.deliver(subagents).finally(() => { finished = true })
      },
      dispose() {
        if (pending.get(childId)?.handle !== handle) return
        pending.delete(childId)
        if (!finished) {
          resolve({ stopReason: 'aborted' })
          if (signal.aborted) previous.subagents.interrupt?.(childId, { kind: 'ancestor', agent: parent })
        }
      },
    }
    return handle
  }

  function observe(info, end = false) {
    const slot = pending.get(info?.id)
    if (!slot || info.parentSessionId !== slot.parentId || !info.runId) return
    const { handle, previous } = slot
    if (previous.runs.has(info.runId)) return
    if (!end) {
      if (handle.runId && handle.runId !== info.runId) slot.reject(new Error('阶段运行重叠，无法归属成果。'))
      handle.runId ??= info.runId
      return
    }
    if (handle.runId !== info.runId) return
    previous.runs.add(info.runId)
    const output = info.lastAssistantMessage
    if (output == null && info.stopReason === 'completed') return slot.reject(new Error('宿主未返回本阶段输出。'))
    slot.resolve({ stopReason: info.stopReason, output })
  }

  return { resume, observe }
}
