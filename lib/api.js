/**
 * Public names, result kind and numeric limits, kept in one place so the tools,
 * the gate and the tests cannot drift apart.
 *
 * Dependency-free on purpose: importing this file must stay cheap and safe from
 * pure unit tests.
 */

import { IDLE } from './session-codecs.js'
import { isEnglish } from './locale.js'

export const DELEGATE_TOOL = 'delegate'
export const ORCHESTRATE_TOOL = 'orchestrate'
export const DELEGATE_STATUS_TOOL_NAME = 'delegate_status'
export const WORKTREE_MANAGE_TOOL = 'worktree_manage'

/** Stable system-prompt section names, dynamic context names, and the shared prefix of `defineTool.guidance` sections. */
export const ROOT_RULES_SECTION = 'orchestrator:root-rules'
/** Dynamic system-prompt context name for the scenario model-routing table. */
export const SCENARIO_ROUTING_SECTION = 'orchestrator:scenario-model-routing'
export const TOOL_GUIDANCE_SECTION_PREFIX = 'tool:'

/**
 * Refusal message when a dispatch tool (`delegate` or `orchestrate`) is invoked
 * while dispatch mode (`config.enabled`) is turned off.
 * @param {string} tool Tool name.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string} Localized refusal text.
 */
export function disabledToolMessage(tool, locale) {
  return isEnglish(locale)
    ? `orchestrator: "${tool}" is disabled while dispatch mode is off. Execute the task directly with your regular tools instead of delegating.`
    : `orchestrator: 调度模式关闭时“${tool}”不可用。请直接使用常规工具完成任务，不要委派。`
}

/** The `kind` field of the unified orchestration result. */
export const ORCHESTRATION_KIND = 'orchestration'

/**
 * Where a started child delivers its result. `delegate` answers the parent agent
 * (the existing behaviour); `orchestrate` answers its caller, because the tool
 * itself waits for the result.
 */
export const DELIVERY = Object.freeze({
  delegate: 'parent',
  orchestrate: 'caller',
})

export const LIMITS = Object.freeze({
  /** One item per worker at the start of the fan-out. */
  items: Object.freeze({ min: 1, max: 64 }),
  /** A pipeline stage is one worker call per item. */
  stages: Object.freeze({ min: 1, max: 8 }),
  maxConcurrency: Object.freeze({ min: 1, max: 16, default: 3 }),
  childIdleTimeoutMinutes: Object.freeze({ min: IDLE.min, max: IDLE.max, default: IDLE.fallback }),
  /** A larger serialized result is an explicit error, never a silent truncation. */
  serializedResultChars: 50000,
})

/** A finite, non-negative, safe integer, or `null` for anything else. */
function capacityInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * Read the live subagent concurrency budget for one caller without reserving a slot.
 *
 * Prefers the host's per-tree observation (`subagents.capacityOf(caller)`), which reports
 * both the occupied slots and the current limit. Falls back to the configured maximum when
 * only that is exposed; the occupied count is then unknown (`running: null`). Accepts a
 * function or a plain numeric getter for the fallback, because DSH 0.3.0 exposes the latter.
 * Malformed fields, missing services and throwing reads all degrade to `null`.
 *
 * @param {{ capacityOf?: (caller: unknown) => unknown, maxActiveSubagents?: number | (() => number) } | null | undefined} subagents
 * Host subagent service.
 * @param {unknown} [caller] - Agent whose subagent tree is observed.
 * @returns {{ running: number | null, limit: number, available: number | null } | null}
 * Normalized capacity, or `null` when no trustworthy reading is available.
 */
export function readSubagentCapacity(subagents, caller) {
  try {
    if (subagents === undefined || subagents === null) return null
    if (typeof subagents.capacityOf === 'function') {
      const observed = subagents.capacityOf(caller)
      if (observed === null || typeof observed !== 'object') return null
      const limit = capacityInteger(observed.limit)
      if (limit === null) return null
      if (observed.running === undefined || observed.running === null) {
        return { running: null, limit, available: null }
      }
      const running = capacityInteger(observed.running)
      if (running === null) return null
      return { running, limit, available: Math.max(0, limit - running) }
    }
    const field = subagents.maxActiveSubagents
    const rawLimit = typeof field === 'function' ? field.call(subagents) : field
    const limit = capacityInteger(rawLimit)
    return limit === null ? null : { running: null, limit, available: null }
  } catch {
    return null
  }
}

/**
 * Render one normalized capacity reading as a compact dispatch hint in the active locale.
 *
 * @param {{ running?: number | null, limit?: number | null, available?: number | null } | null | undefined} capacity
 * Capacity object from {@link readSubagentCapacity} (or an equivalent value).
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string} A concise hint, or `''` when the reading is absent or unusable.
 */
export function formatSubagentCapacityHint(capacity, locale) {
  if (capacity === null || capacity === undefined || typeof capacity !== 'object') return ''
  const limit = capacityInteger(capacity.limit)
  if (limit === null || limit <= 0) return ''
  if (capacity.available !== undefined && capacity.available !== null && capacityInteger(capacity.available) === null) {
    return ''
  }
  const en = isEnglish(locale)
  if (capacity.running === undefined || capacity.running === null) {
    return en
      ? `Current subagent concurrency limit: ${limit}. Do not exceed it.`
      : `当前子代理并发上限 ${limit}，勿超额派发。`
  }
  const running = capacityInteger(capacity.running)
  if (running === null) return ''
  const available = Math.max(0, limit - running)
  return en
    ? `Current subagent capacity: ${running}/${limit} (${available} available). Do not exceed the limit.`
    : `当前子代理并发容量 ${running}/${limit}（剩余 ${available}），勿超额派发。`
}
