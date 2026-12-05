/**
 * Shared worker plumbing for `delegate` and `orchestrate`. Dependency-free: the
 * host's `defineTool` is passed in by the caller, so the request shaping can be
 * tested without the DSH runtime.
 *
 * Both tools must read the route from the same config fields and build the same
 * `startActivation` spec; keeping that here is what prevents route drift.
 */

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

/** The worker route from config, in the `AgentOptions` shape `startActivation` takes. */
export function readRoute(config) {
  const route = workerRouteFromConfig(config)
  if (route === null) {
    throw new Error('orchestrator: the worker route is not configured (set workerProvider and workerModel)')
  }
  return route
}

/** Sentinel value indicating a scenario or call explicitly inherits the main agent's preset. */
export const INHERIT_AGENT_PRESET_SENTINEL = '__inherit__'

function isInheritPresetSentinel(value) {
  return value === 'inherit' || value === INHERIT_AGENT_PRESET_SENTINEL
}

export function workerRouteFromConfig(config) {
  const provider = String(configValue(config, 'workerProvider', '')).trim()
  const model = String(configValue(config, 'workerModel', '')).trim()
  if (provider === '' || model === '') return null
  const effort = String(configValue(config, 'workerReasoningEffort', '')).trim()
  // Changing the route without naming an effort lets the model resolve its own default,
  // so an empty effort is simply left out rather than sent as an empty string.
  return { provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) }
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
function stringArg(args, key, tool) {
  const value = args?.[key]
  if (value === undefined) return ''
  if (typeof value !== 'string') throw new Error(`${tool}: "${key}" must be a string when provided`)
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
export function readRouteOverride(args, tool) {
  const provider = stringArg(args, 'provider', tool)
  const model = stringArg(args, 'model', tool)
  const effort = stringArg(args, 'reasoning_effort', tool)
  if (provider === '' && model === '' && effort === '') return undefined
  if (provider === '' || model === '') {
    throw new Error(`${tool}: "provider" and "model" must be given together to override the worker route`)
  }
  return { provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) }
}

/**
 * Read an optional per-call `agent_preset` override from tool arguments.
 * Returns `undefined` when omitted or blank; throws if provided with a non-string type.
 * @param {Record<string, unknown> | undefined} args
 * @param {string} tool
 * @returns {string | undefined}
 */
export function readAgentPresetOverride(args, tool) {
  const preset = stringArg(args, 'agent_preset', tool)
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
 * Every worker is told to answer in Simplified Chinese. The instruction travels
 * with the current task for both fresh and forked children. The header also tells
 * the worker to end with its final summary rather than reporting back
 * through `send_message`: its closing message already reaches the parent.
 *
 * `prompt` is unused now that the wording no longer depends on the request; the
 * parameter stays so the exported signature and its callers are unchanged.
 */
export function languageNote(prompt) {
  return (
    '用中文回复。' +
    '完成任务时直接在回复中输出最终总结并结束本回合，' +
    '禁止调用 send_message 向父代理发送完成汇报，' +
    '主代理会自动接收你的收尾消息。\n\n'
  )
}

/**
 * The spec handed to `ctx.subagents.startActivation`.
 *
 * The host reads every field from the top level of the spec: DSH `>= 0.2.2-rc.2`
 * dropped the `request` wrapper, so `parent` / `prompt` / `agentOptions` / `cwd` /
 * `maxDepth` / `outputSchema` must sit beside `provider` and `label`. A nested
 * `request` object is not read at all — the host would silently fall back to the
 * parent's directory and depth — which is why nothing here is nested.
 *
 * `name` is deliberately never set: the host validates it against its own
 * `NAME_PATTERN`, and `label` is free-form human text ("fix parser", "orchestrate
 * extract (item 1/3, stage 1/2)") that can never pass. Omitting it lets the host
 * assign `agent-N`.
 *
 * `agentOptions` is the route read from config, or the explicit per-call override
 * when the user named one; either way exactly one route reaches the host.
 * `delivery` differs per tool: `delegate` answers the parent, `orchestrate`
 * answers the caller that is waiting for `run.result`.
 */
export function buildSpawnActivation({
  cwd,
  prompt,
  label,
  parent,
  route,
  maxDepth,
  signal,
  outputSchema,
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
    agentOptions: route,
    ...(maxDepth === undefined ? {} : { maxDepth }),
    ...(outputSchema === undefined ? {} : { outputSchema }),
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
