/**
 * Encapsulates wake reservation lookups and stale-wake reconciliation against
 * `wakeups` and `actionLedger`, flattening `settleChild` in `lib/index.js`.
 */
export function createWakeTracker({ wakeups, actionLedger }) {
  const inspectWake = (childId, record) => {
    const activeWake = wakeups.get(childId)
    const wakeKey = activeWake?.key ?? record?.wakeActionKey ?? null
    const wakeAction = wakeKey ? actionLedger.get(wakeKey) : null
    const wakeRunId = activeWake?.identity?.runId ?? wakeAction?.runId
    return { activeWake, wakeKey, wakeAction, wakeRunId }
  }

  /**
   * Decide whether a `subagent/end` event should be ignored or accepted as proof
   * that a reserved wake advanced to a newer run.
   */
  const classifyEndRun = (childId, record, runId) => {
    const { wakeKey, wakeRunId } = inspectWake(childId, record)
    if (wakeKey && (!runId || runId === wakeRunId)) return { ignore: true, isExpectedWakeRun: false }
    const isExpectedWakeRun = Boolean(wakeKey && runId && wakeRunId && runId !== wakeRunId && record.runId === wakeRunId)
    if (record.runId && runId && record.runId !== runId && !isExpectedWakeRun) {
      return { ignore: true, isExpectedWakeRun: false }
    }
    return { ignore: false, isExpectedWakeRun }
  }

  /**
   * Close a wake reservation whose `subagent/start` was missed once a newer run ends.
   * Returns `{ settled, wakeKey, wakeAction }` so the caller can mark the ledger done.
   */
  const closeStaleWake = (childId, record, settledRunId) => {
    const { activeWake, wakeKey, wakeAction, wakeRunId } = inspectWake(childId, record)
    const settled = Boolean(wakeKey) && (
      !wakeAction ||
      wakeAction.phase === 'done' ||
      Boolean(settledRunId && (!wakeRunId || settledRunId !== wakeRunId))
    )
    if (!settled) return { settled: false, wakeKey: null, wakeAction: null }
    if (activeWake && wakeups.get(childId) === activeWake) {
      activeWake.observed = true
      activeWake.completed = true
      record.attempt?.replacement?.commit?.()
      wakeups.delete(childId)
    }
    record.wakeActionKey = null
    return { settled: true, wakeKey, wakeAction }
  }

  return { inspectWake, classifyEndRun, closeStaleWake }
}
