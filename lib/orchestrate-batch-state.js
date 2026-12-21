/**
 * Pure data shaping for durable orchestration batch results.
 *
 * These helpers only map in-memory values to the record, details and terminal summary
 * shapes used by `orchestrate.js`. Recording, finishing, progress and error decisions stay
 * with the caller, so no helper here performs I/O, catches or rewraps errors.
 *
 * @module @sshirkit/dsh-orchestrator/orchestrate-batch-state
 */

import { ORCHESTRATION_KIND } from './api.js'

/**
 * Build the ledger entry persisted for one settled stage.
 *
 * Insertion order is intentional: identity fields first, then optional `agentName`,
 * `output` and `error`. `output` is kept only when the stage owns a defined output value.
 * A string failure observed after abort gets the `aborted: ` prefix unless it already
 * mentions abort; non-string failures are kept as-is.
 *
 * @param {object} input
 * @param {string} input.owner
 * @param {string} input.batchId
 * @param {{ itemIndex: number, stageIndex: number, childId?: string, agentName?: string, output?: unknown, error?: unknown }} input.stage
 * @param {{ aborted: boolean }} input.runSignal
 * @returns {{ owner: string, batchId: string, itemIndex: number, stageIndex: number, childId?: string, agentName?: string, output?: unknown, error?: unknown }}
 */
export function buildStageResultEntry({ owner, batchId, stage, runSignal }) {
  const entry = {
    owner,
    batchId,
    itemIndex: stage.itemIndex,
    stageIndex: stage.stageIndex,
    childId: stage.childId,
    ...(stage.agentName === undefined ? {} : { agentName: stage.agentName }),
  }
  if (Object.hasOwn(stage, 'output') && stage.output !== undefined) entry.output = stage.output
  if (stage.error !== undefined) {
    entry.error = runSignal.aborted && typeof stage.error === 'string' && !/aborted/i.test(stage.error)
      ? `aborted: ${stage.error}`
      : stage.error
  }
  return entry
}

/**
 * Collect the `details` payload attached to a batch result.
 *
 * Keys are inserted in contract order: `batchId`, `worktrees`, `isolationFallback`,
 * `backgroundDegraded`. When included, worktree `rows` are sorted in place by
 * `itemIndex` and attached by reference.
 *
 * @param {object} input
 * @param {string} input.batchId
 * @param {boolean} input.usedIsolation
 * @param {Array<{ itemIndex: number }> | undefined} input.rows
 * @param {unknown} input.isolationFallback
 * @param {unknown} input.degraded
 * @returns {{ batchId: string, worktrees?: Array<{ itemIndex: number }>, isolationFallback?: unknown, backgroundDegraded?: unknown }}
 */
export function buildBatchDetails({ batchId, usedIsolation, rows, isolationFallback, degraded }) {
  const details = { batchId }
  if (usedIsolation && rows) {
    rows.sort((left, right) => left.itemIndex - right.itemIndex)
    details.worktrees = rows
  }
  if (isolationFallback) details.isolationFallback = isolationFallback
  if (degraded) details.backgroundDegraded = degraded
  return details
}

/**
 * Attach non-empty batch details to a result without mutating the base value.
 * Empty details leave the original base object untouched and return it by reference.
 * A non-empty `details` property overrides the base's `details` key via object spread.
 *
 * @param {object} base
 * @param {Record<string, unknown>} details
 * @returns {object}
 */
export function attachBatchDetails(base, details) {
  return Object.keys(details).length > 0 ? { ...base, details } : base
}

/**
 * Derive the terminal batch payload, status and error before `results.finish` runs.
 *
 * The base preserves caller identity: completed `payload` first, then a partial snapshot,
 * then an empty orchestration result sized from the plan. A run counts as completed only
 * when a payload exists and neither storage nor primary failure was seen. Aborted status
 * additionally requires a primary error while the captured abort flag is true.
 * `error` prefers the primary error over a storage error. Finishing may add its own
 * failure later without recomputing `state`.
 *
 * @param {object} input
 * @param {object | undefined} input.payload
 * @param {object | undefined} input.partial
 * @param {unknown} input.primaryError
 * @param {unknown} input.storageError
 * @param {boolean} input.aborted
 * @param {{ items: unknown[] }} input.plan
 * @returns {{ base: object, completedRun: boolean, state: 'completed' | 'aborted' | 'failed', error: unknown }}
 */
export function deriveBatchTerminal({ payload, partial, primaryError, storageError, aborted, plan }) {
  const base = payload ?? partial ?? {
    kind: ORCHESTRATION_KIND,
    agentsStarted: 0,
    results: new Array(plan.items.length).fill(null),
    errors: [],
  }
  const completedRun = payload !== undefined && storageError === undefined && primaryError === undefined
  const state = completedRun ? 'completed' : (primaryError !== undefined && aborted ? 'aborted' : 'failed')
  const error = primaryError ?? storageError
  return { base, completedRun, state, error }
}
