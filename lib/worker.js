/**
 * Shared worker plumbing for `delegate` and `orchestrate`. Dependency-free: the
 * host's `defineTool` is passed in by the caller, so the request shaping can be
 * tested without the DSH runtime.
 *
* Both tools must read the route from the same config fields and build the same
 * `startActivation` spec; keeping the shared helpers here is what prevents route drift.
*/

import {
  normalizeReasoningEffort,
  INHERIT_AGENT_PRESET_SENTINEL,
} from './session-codecs.js'
import { isEnglish, pickLocale, resolveLocale } from './locale.js'

export { normalizeReasoningEffort, INHERIT_AGENT_PRESET_SENTINEL }

/**
 * Read the dispatch-mode switch (`config.enabled`) whether it is a volatile ref or
 * a plain value. Absent or unreadable fields default to `true` so partial configs keep
 * dispatch mode active unless explicitly turned off.
 */
export function isDispatchEnabled(config) {
  return configValue(config, 'enabled', true) !== false
}

/** Read a volatile config ref or a plain value. */
export function configValue(config, key, fallback) {
  try {
    const field = config?.[key]
    const value = typeof field?.get === 'function' ? field.get() : field
    return value ?? fallback
  } catch {
    return fallback
  }
}

function isInheritPresetSentinel(value) {
  return value === 'inherit' || value === INHERIT_AGENT_PRESET_SENTINEL
}

/**
 * Read the configured default subagent agentPreset from volatile or plain config.
 * Empty string means inheriting the main agent's preset.
 * @param {object | null | undefined} config
 * @returns {string}
 */
export function workerAgentPresetFromConfig(config) {
  const value = configValue(config, 'workerAgentPreset', '')
  return typeof value === 'string' ? value.trim() : ''
}

/** One optional string parameter, trimmed; a wrong type fails loudly. */
function stringArg(args, key, tool, locale) {
  const value = args?.[key]
  if (value === undefined) return ''
  if (typeof value !== 'string') {
    throw new Error(pickLocale(locale,
      `${tool}："${key}" 提供时必须为字符串。`,
      `${tool}: "${key}" must be a string when provided`))
  }
  return value.trim()
}

/**
 * A per-call route override, named like the native `subagent` tool's parameters.
 *
 * It exists for one case only: the user explicitly names a model for a specific
 * delegation. Provider and model belong together, so a half-specified override is
 * refused instead of silently falling back to the configured route. An omitted
 * effort leaves the route's own effort out, so the selected model resolves its
 * own default.
 */
export function readRouteOverride(args, tool, locale) {
  const provider = stringArg(args, 'provider', tool, locale)
  const model = stringArg(args, 'model', tool, locale)
  const effort = normalizeReasoningEffort(stringArg(args, 'reasoning_effort', tool, locale))
  // Normalize first: an effort that normalizes to unset (blank or legacy `off`) is the
  // same as an omitted one. A lone provider or model is still a half-specified route
  // and keeps throwing; only a complete provider+model pair can carry an effort.
  if (provider === '' && model === '' && effort === undefined) return undefined
  if (provider === '' || model === '') {
    throw new Error(pickLocale(locale,
      `${tool}：覆盖子代理模型路由时必须同时提供 "provider" 和 "model"。`,
      `${tool}: "provider" and "model" must be given together to override the worker route`))
  }
  return { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
}

/**
 * Read an optional per-call `agent_preset` override from tool arguments.
 * Returns `undefined` when omitted or blank; throws if provided with a non-string type.
 * @param {Record<string, unknown> | undefined} args
 * @param {string} tool
 * @param {unknown} [locale]
 * @returns {string | undefined}
 */
export function readAgentPresetOverride(args, tool, locale) {
  const preset = stringArg(args, 'agent_preset', tool, locale)
  return preset === '' ? undefined : preset
}

/**
 * Resolve the effective host `agentPreset` from a per-call override and a default preset.
 * Returns `undefined` when the subagent should inherit the main agent's preset.
 * @param {{ override?: string, defaultPreset?: string }} [options]
 * @returns {string | undefined}
 */
export function resolveEffectiveAgentPreset({ override, defaultPreset } = {}) {
  const explicit = typeof override === 'string' ? override.trim() : ''
  if (explicit !== '') {
    return isInheritPresetSentinel(explicit) ? undefined : explicit
  }
  const fallback = typeof defaultPreset === 'string' ? defaultPreset.trim() : ''
  if (fallback !== '' && !isInheritPresetSentinel(fallback)) {
    return fallback
  }
  return undefined
}

/**
 * Build the worker reply-language and closing-summary instruction for the resolved locale.
 * Accepts `(prompt, locale)` or `({ locale })`; falls back to the ambient locale scope.
 * @param {string | { locale?: unknown }} [prompt] Task prompt (unused) or options bag.
 * @param {unknown} [locale] Explicit locale or getter.
 * @returns {string}
 */
export function languageNote(prompt, locale) {
  const loc = resolveLocale(locale ?? (prompt !== null && typeof prompt === 'object' ? prompt.locale : undefined))
  if (isEnglish(loc)) {
    return (
      'Reply in English. ' +
      'When finished, output your final summary directly in your closing reply and end the turn. ' +
      'Do not call send_message to report completion to the parent agent; ' +
      'the parent receives your closing reply automatically.\n\n'
    )
  }
  return (
    '用中文回复。' +
    '完成任务时直接在回复中输出最终总结并结束本回合，' +
    '禁止调用 send_message 向父代理发送完成汇报，' +
    '主代理会自动接收你的收尾消息。\n\n'
  )
}

/**
 * Build the spec handed to `ctx.subagents.startActivation`.
 *
 * The host reads every field from the top level of the spec: DSH `>= 0.2.2-rc.2`
 * dropped the `request` wrapper, so `parent` / `prompt` / `agentOptions` / `cwd` /
 * `maxDepth` must sit beside `provider` and `label`. A nested `request` object
 * is not read at all — the host would silently fall back to the parent's
 * directory and depth — which is why nothing here is nested. Workers receive
 * plain-text prompts and return their final answer as text.
 *
 * `name` is deliberately never set: the host validates it against its own
 * `NAME_PATTERN`, and `label` is free-form human text ("fix parser", "orchestrate
 * extract (item 1/3, stage 1/2)") that can never pass. Omitting it lets the host
 * assign `agent-N`.
 *
 * `agentOptions` is the route resolved from the explicit per-call override, the session
 * route, or the official default model; at most one route reaches the host. When no route is set
 * (`undefined`/`null`, the legal "follow the parent model" state) the field is omitted
 * entirely so DSH 0.3.0 inherits the parent's route instead of rejecting an empty object.
 * `delivery` differs per tool: `delegate` answers the parent, `orchestrate`
 * answers the caller that is waiting for `run.result`.
 *
 * @param {object} options - Activation inputs.
 * @param {string} [options.cwd] - Child working directory; omitted to inherit.
 * @param {string} options.prompt - Task prompt text.
 * @param {string} options.label - Free-form human-readable activation label.
 * @param {object} options.parent - Parent agent reference from the host.
 * @param {{ provider: string, model: string, reasoningEffort?: string } | null} [options.route] - Resolved model route; null/undefined follows the parent model.
 * @param {number} [options.maxDepth] - Maximum child delegation depth.
 * @param {AbortSignal} options.signal - Cancellation signal for the worker.
 * @param {string} options.delivery - Result delivery channel (`caller` or host equivalent).
 * @param {string} [options.agentPreset] - Per-call agent preset override.
 * @returns {Record<string, unknown>} Flat activation spec for `startActivation`.
 */
export function buildSpawnActivation({
  cwd,
  prompt,
  label,
  parent,
  route,
  maxDepth,
  signal,
  delivery,
  agentPreset,
}) {
  const preset = resolveEffectiveAgentPreset({ override: agentPreset })
  return {
    provider: 'spawn',
    label,
    ...(cwd === undefined ? {} : { cwd }),
    prompt: [{ type: 'text', text: prompt }],
    parent,
    ...(route === undefined || route === null ? {} : { agentOptions: route }),
    ...(maxDepth === undefined ? {} : { maxDepth }),
    ...(preset === undefined ? {} : { agentPreset: preset }),
    signal,
    delivery,
  }
}

/**
 * Build a host fork activation while preserving the explicit worker model route.
 * Fork activations never carry `agentPreset` because DSH rejects independent presets on fork.
 * @param {Parameters<typeof buildSpawnActivation>[0]} options - Current task and route.
 * @returns {ReturnType<typeof buildSpawnActivation>} A host-owned fork activation.
 */
export function buildForkActivation(options) {
  const { agentPreset: _ignored, ...rest } = options ?? {}
  return { ...buildSpawnActivation(rest), provider: 'fork' }
}

/** A trimmed non-empty string, or `''` when the value is not a usable string. */
function routePart(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Build a normalized route from a provider/model pair; invalid or half pairs yield undefined. */
function routeFromFields(providerValue, modelValue, effortValue) {
  const provider = routePart(providerValue)
  const model = routePart(modelValue)
  if (provider === '' || model === '') return undefined
  const effort = normalizeReasoningEffort(effortValue)
  return { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
}

/**
 * Pick the official default-route reader without assuming a concrete service class.
 * DSH 0.3.0 exposes `defaultRoute()`. Property access itself may throw on a disposed
 * service, which is reported as "no reader available".
 *
 * @param {object | null | undefined} selection - Official subagent model-selection service.
 * @returns {(() => unknown) | undefined} Bound reader, or undefined when unavailable.
 */
function officialRouteReader(selection) {
  if (selection === null || selection === undefined) return undefined
  try {
    if (typeof selection.defaultRoute === 'function') return () => selection.defaultRoute()
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Resolve the default worker route from the official model-selection service.
 *
 * Priority:
 * 1. A valid explicit `sessionRoute` (non-empty `provider` + `model`), keeping only its
 *    normalized `reasoningEffort`.
 * 2. The official `defaultRoute()` when it names a non-empty pair;
 *    the plugin still owns the reasoning effort, so a non-empty normalized
 *    `workerReasoningEffort` is merged in.
 * 3. Official selection unavailable, its reader throwing, or its default unset: return
 *    `undefined` (follow the parent model).
 *
 * @param {object} [options]
 * @param {object | null | undefined} [options.config] - Live or plain plugin config.
 * @param {object | null | undefined} [options.subagentModelSelection] - Official service.
 * @param {{ provider?: string, model?: string, reasoningEffort?: string } | null | undefined} [options.sessionRoute]
 * Per-session explicit default route, when one exists.
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined}
 *   `undefined` means inherit the parent model.
 */
export function resolveDefaultWorkerRoute({
  config,
  subagentModelSelection,
  sessionRoute,
} = {}) {
  const explicit = routeFromFields(sessionRoute?.provider, sessionRoute?.model, sessionRoute?.reasoningEffort)
  if (explicit !== undefined) return explicit

  const readOfficial = officialRouteReader(subagentModelSelection)
  if (readOfficial === undefined) return undefined
  let official
  try {
    official = readOfficial()
  } catch {
    return undefined
  }
  const officialRoute = routeFromFields(official?.provider, official?.model)
  if (officialRoute !== undefined) {
    const effort = normalizeReasoningEffort(configValue(config, 'workerReasoningEffort', ''))
    return { provider: officialRoute.provider, model: officialRoute.model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
  }
  return undefined
}

/** Throw the abort reason; never let an aborted validation look like a route verdict. */
function throwIfValidationAborted(signal, locale) {
  if (!signal?.aborted) return
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
  if (signal.reason !== undefined) throw signal.reason
  const aborted = new Error(pickLocale(locale,
    'orchestrator：工作子代理路由校验已中止',
    'orchestrator: worker route validation was aborted'))
  aborted.name = 'AbortError'
  throw aborted
}

/**
 * Pre-flight a worker route against the host LLM service (`llm.resolveCallConfig`).
 *
 * Only a missing route or a host without the resolver is skipped as `ok`. Every rejection
 * from `resolveCallConfig` — including `NO_ADAPTER` for a provider with no registered
 * adapter — is returned as a structured failure with its stable `code` (or
 * `MODEL_UNAVAILABLE`), never thrown, so delegate/orchestrate can refuse the route with a
 * `WriteScopeError` before creating a Worktree or claiming a write lease. Aborts keep
 * their cancellation semantics and rethrow untouched.
 *
 * @param {object | null | undefined} llm - Host LLM service.
 * @param {{ provider: string, model: string, reasoningEffort?: string } | null | undefined} route - Candidate route.
 * @param {AbortSignal} [signal] - Optional cancellation signal.
 * @returns {Promise<{ ok: true, skipped?: boolean, code?: string, config?: unknown } | { ok: false, code: string, message: string, error: unknown }>}
 */
export async function validateRouteWithLlm(llm, route, signal, locale) {
  if (!route || typeof llm?.resolveCallConfig !== 'function') return { ok: true, skipped: true }
  throwIfValidationAborted(signal, locale)
  try {
    const config = await llm.resolveCallConfig(route, signal)
    throwIfValidationAborted(signal, locale)
    return { ok: true, config }
  } catch (error) {
    if (signal?.aborted) throw error
    return {
      ok: false,
      code: typeof error?.code === 'string' && error.code !== '' ? error.code : 'MODEL_UNAVAILABLE',
      message: error instanceof Error ? error.message : String(error),
      error,
    }
  }
}
