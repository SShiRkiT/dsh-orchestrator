import { pickLocale, resolveLocale } from './locale.js'

/** Pair a continuation with one new host run, never with the inbox receipt.
 * @param {Function} selectChildModel Host adapter for a complete model choice.
 * @param {unknown} [getLocale] Optional locale tag, getter, or `{ locale }` options bag.
 * @returns {object} A registry scoped to one plugin instance.
 */
export function createStageRuns(selectChildModel, getLocale) {
  const pending = new Map()

  function resume(previous, spec, selection) {
    const { childId, agentName } = previous
    const { parent, prompt, signal } = spec
    const loc = resolveLocale(getLocale)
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
        if (pending.has(childId)) {
          throw new Error(pickLocale(loc, '同一代理已有阶段待结算。', 'A stage for this agent is already pending settlement.'))
        }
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
    const loc = resolveLocale(getLocale)
    const { handle, previous } = slot
    if (previous.runs.has(info.runId)) return
    if (!end) {
      if (handle.runId && handle.runId !== info.runId) {
        slot.reject(new Error(pickLocale(loc, '阶段运行重叠，无法归属成果。', 'Overlapping stage runs make it impossible to attribute the output.')))
      }
      handle.runId ??= info.runId
      return
    }
    if (handle.runId !== info.runId) return
    previous.runs.add(info.runId)
    const output = info.lastAssistantMessage
    if (output == null && info.stopReason === 'completed') {
      return slot.reject(new Error(pickLocale(loc, '宿主未返回本阶段输出。', 'The host did not return output for this stage.')))
    }
    slot.resolve({ stopReason: info.stopReason, output })
  }

  return { resume, observe }
}
