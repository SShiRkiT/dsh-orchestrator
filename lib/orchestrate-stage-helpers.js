/**
 * Pure stage start and settlement policies shared by the orchestration engine.
 *
 * This module depends only on the worker preset resolver. It does not import the engine,
 * so the engine can use these helpers without creating an import cycle. Error messages
 * and returned object shapes are part of the stage contract.
 *
 * @module @sshirkit/dsh-orchestrator/orchestrate-stage-helpers
 */

import { pickLocale } from './locale.js'
import { resolveEffectiveAgentPreset } from './worker.js'

/**
 * Choose the agent preset for one stage and enforce continuity for resumed workers.
 * A stage without its own preset keeps the prior activation's preset; otherwise the
 * batch/parent default resolution runs. Resuming with a different preset is rejected.
 *
 * @param {{ agentPreset?: string }} stage
 * @param {{ preset?: string } | undefined} prior
 * @param {string | undefined} resolvedBatchAgentPreset
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string | undefined}
 * @throws {Error} When a resumed stage would switch presets without an explicit new activation.
 */
export function resolveStageAgentPreset(stage, prior, resolvedBatchAgentPreset, locale) {
  const stageAgentPreset = stage.agentPreset === undefined && prior
    ? prior.preset
    : resolveEffectiveAgentPreset({ override: stage.agentPreset, defaultPreset: resolvedBatchAgentPreset })
  if (prior && prior.preset !== stageAgentPreset) {
    throw new Error(pickLocale(locale, '切换启动预设请指定 reuse: false。', 'To switch the agent preset, specify reuse: false.'))
  }
  return stageAgentPreset
}

/**
 * Assert that an activation receipt exposes a thenable result promise.
 * The handle itself must be a non-null object and may omit the promise until its
 * result is read; failures keep the host-facing message unchanged.
 *
 * @param {unknown} started
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {void}
 * @throws {Error} When the start receipt cannot be awaited as a result promise.
 */
export function assertStartHandle(started, locale) {
  if (
    started === null ||
    typeof started !== 'object' ||
    started.result === undefined ||
    typeof started.result.then !== 'function'
  ) {
    throw new Error(pickLocale(locale, 'subagent startActivation 未返回结果 Promise', 'subagent startActivation did not return a result promise'))
  }
}

/**
 * Build the settlement passed to the stage ledger for one started worker.
 * Failures carry the error and never an output; successes carry the read output and
 * never an error. `rawResult` is always present, including when it is undefined.
 *
 * @param {object} input
 * @param {boolean} input.failed
 * @param {unknown} input.failure
 * @param {unknown} input.output
 * @param {unknown} input.rawResult
 * @param {number} input.itemIndex
 * @param {number} input.stageIndex
 * @returns {{ ok: true, output: unknown, rawResult: unknown, itemIndex: number, stageIndex: number } | { ok: false, error: unknown, rawResult: unknown, itemIndex: number, stageIndex: number }}
 */
export function stageSettlementOutcome({ failed, failure, output, rawResult, itemIndex, stageIndex }) {
  return failed
    ? { ok: false, error: failure, rawResult, itemIndex, stageIndex }
    : { ok: true, output, rawResult, itemIndex, stageIndex }
}
