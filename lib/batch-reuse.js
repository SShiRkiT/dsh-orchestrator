const nonEmptyText = (value) => typeof value === 'string' && value.trim() !== ''
const errorMessage = (error) => error instanceof Error ? error.message : String(error)
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Classify one settled stage outcome. An explicit boolean ok always wins;
 * otherwise only stopReason === 'completed' without a non-null error succeeds.
 *
 * @param {unknown} result Stage result, normally { stopReason, ok?, error? }.
 * @returns {{ ok: boolean, stopReason: string | null }} Normalised stage outcome.
 */
export function classifyStageResult(result) {
  if (!isObject(result)) return { ok: false, stopReason: null }
  const stopReason = typeof result.stopReason === 'string' ? result.stopReason : null
  if (typeof result.ok === 'boolean') return { ok: result.ok, stopReason }
  const hasError = result.error !== undefined && result.error !== null
  return { ok: stopReason === 'completed' && !hasError, stopReason }
}
/**
 * Bind background stage lifecycle to the existing supervision supervisor.
 * Only an active background stage is registered, and only entries owned by
 * this patrol are ever forgotten. No timer is created here.
 *
 * @param {{
 *   track(entry: object): void, forget(childId: string): void, has(childId: string): boolean,
 * }} supervisor Existing supervision supervisor.
 * @param {{ warn?: (message: string) => void } | ((message: string) => void)} [logger] Optional warning sink for cleanup failures.
 * @returns {{
 *   register(stage: object, options: { background?: boolean, active?: boolean }): boolean,
 *   end(childId: string, runId?: string | null): boolean,
 *   clear(): number, has(childId: string): boolean, size(): number,
 * }} Patrol registrar; registration failures return false silently, forget failures warn and stay retryable.
 */
export function createStagePatrol(supervisor, logger = {}) {
  const owned = new Map()
  const warn = (message) => {
    try {
      if (typeof logger === 'function') logger(message)
      else if (isObject(logger) && typeof logger.warn === 'function') logger.warn(message)
    } catch {
      // A logger must never break lifecycle handling.
    }
  }

  function register(stage, options = {}) {
    try {
      if (!isObject(options) || options.background !== true || options.active !== true) return false
      if (!isObject(stage) || !nonEmptyText(stage.childId) || !nonEmptyText(stage.parentId)) return false
      if (!isObject(supervisor) || typeof supervisor.track !== 'function' || typeof supervisor.has !== 'function') return false
      // Never claim or overwrite another subsystem's real delegate registration.
      if (supervisor.has(stage.childId) === true && !owned.has(stage.childId)) return false
      supervisor.track(stage)
      if (supervisor.has(stage.childId) !== true) return false
      owned.set(stage.childId, nonEmptyText(stage.runId) ? stage.runId : null)
      return true
    } catch {
      return false
    }
  }

  function end(childId, runId) {
    if (typeof childId !== 'string' || !owned.has(childId)) return false
    if (arguments.length > 1 && runId !== undefined && owned.get(childId) !== runId) return false
    if (!isObject(supervisor) || typeof supervisor.forget !== 'function') {
      warn('orchestrator: batch stage patrol: cannot forget ' + childId + ': supervisor.forget is unavailable')
      return false
    }
    try {
      supervisor.forget(childId)
    } catch (error) {
      warn('orchestrator: batch stage patrol: forget(' + childId + ') failed: ' + errorMessage(error))
      return false
    }
    owned.delete(childId)
    return true
  }

  function clear() {
    let removed = 0
    for (const childId of [...owned.keys()]) {
      if (end(childId)) removed += 1
    }
    return removed
  }

  return {
    register,
    end,
    clear,
    has: (childId) => owned.has(childId),
    size: () => owned.size,
  }
}
