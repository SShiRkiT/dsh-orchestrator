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

/**
 * Normalize a reasoning-effort value from legacy config or a per-call override.
 *
 * Strings are trimmed. Blank values and the case-insensitive legacy value `off` mean
 * "unset" and become `undefined`, so historical presets never leak an unsupported
 * `reasoningEffort: 'off'` into a DSH 0.3.0 route. Any other string keeps its original
 * casing and is returned trimmed.
 *
 * @param {unknown} value - Raw effort value.
 * @returns {string | undefined} The trimmed effort, or `undefined` when unset.
 */
export function normalizeReasoningEffort(value) {
  if (typeof value !== 'string') return undefined
  const effort = value.trim()
  if (effort === '' || effort.toLowerCase() === 'off') return undefined
  return effort
}

/** Read provider, model and normalized effort once so route readers share one snapshot. */
function readWorkerRouteFields(config) {
  const provider = String(configValue(config, 'workerProvider', '')).trim()
  const model = String(configValue(config, 'workerModel', '')).trim()
  const effort = normalizeReasoningEffort(configValue(config, 'workerReasoningEffort', ''))
  return { provider, model, effort }
}

/**
 * The worker route from config, in the `AgentOptions` shape `startActivation` takes.
 *
 * A completely blank `(workerProvider, workerModel)` pair is the legal "follow the
 * parent model" setting and returns `undefined`, which callers translate into an
 * activation without `agentOptions`. A half-configured pair is still a configuration
 * error and throws the historical message.
 *
 * @param {object | null | undefined} config - Live or plain plugin config.
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined}
 * @throws {Error} When only one of `workerProvider` and `workerModel` is configured.
 */
export function readRoute(config) {
  const { provider, model, effort } = readWorkerRouteFields(config)
  if (provider === '' && model === '') return undefined
  if (provider === '' || model === '') {
    throw new Error('orchestrator: the worker route is not configured (set workerProvider and workerModel)')
  }
  return { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
}

/** Sentinel value indicating a scenario or call explicitly inherits the main agent's preset. */
export const INHERIT_AGENT_PRESET_SENTINEL = '__inherit__'

function isInheritPresetSentinel(value) {
  return value === 'inherit' || value === INHERIT_AGENT_PRESET_SENTINEL
}

export function workerRouteFromConfig(config) {
  const { provider, model, effort } = readWorkerRouteFields(config)
  if (provider === '' || model === '') return null
  // Changing the route without naming an effort lets the model resolve its own default,
  // so an empty or legacy `off` effort is simply left out rather than sent as a value.
  return { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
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
  const effort = normalizeReasoningEffort(stringArg(args, 'reasoning_effort', tool))
  // Normalize first: an effort that normalizes to unset (blank or legacy `off`) is the
  // same as an omitted one. A lone provider or model is still a half-specified route
  // and keeps throwing; only a complete provider+model pair can carry an effort.
  if (provider === '' && model === '' && effort === undefined) return undefined
  if (provider === '' || model === '') {
    throw new Error(`${tool}: "provider" and "model" must be given together to override the worker route`)
  }
  return { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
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
 * `agentOptions` is the route read from config or the explicit per-call override when the
 * user named one; either way at most one route reaches the host. When no route is set
 * (`undefined`/`null`, the legal "follow the parent model" state) the field is omitted
 * entirely so DSH 0.3.0 inherits the parent's route instead of rejecting an empty object.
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
    ...(route === undefined || route === null ? {} : { agentOptions: route }),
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
 * DSH 0.3.0 exposes `defaultRoute()`; `getDefaultModel()` is accepted as the documented
 * compatibility spelling. Property access itself may throw on a disposed service, which
 * is reported as "no reader available".
 *
 * @param {object | null | undefined} selection - Official subagent model-selection service.
 * @returns {(() => unknown) | undefined} Bound reader, or undefined when unavailable.
 */
function officialRouteReader(selection) {
  if (selection === null || selection === undefined) return undefined
  try {
    if (typeof selection.defaultRoute === 'function') return () => selection.defaultRoute()
    if (typeof selection.getDefaultModel === 'function') return () => selection.getDefaultModel()
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Resolve the default worker route with the official model-selection service ahead of the
 * plugin's legacy fields.
 *
 * Priority:
 * 1. A valid explicit `sessionRoute` (non-empty `provider` + `model`), keeping only its
 *    normalized `reasoningEffort`.
 * 2. The official `defaultRoute()` / `getDefaultModel()` when it names a non-empty pair;
 *    the plugin still owns the reasoning effort, so a non-empty normalized
 *    `workerReasoningEffort` is merged in.
 * 3. Official selection unavailable or its reader throwing: fall back to `readRoute(config)`.
 * 4. Official selection available but unset: return `undefined` (follow the parent model)
 *    unless `fallbackToPluginWhenOfficialUnset === true`, which opts into the plugin route
 *    for read-only deployments or failed migrations.
 *
 * @param {object} [options]
 * @param {object | null | undefined} [options.config] - Live or plain plugin config.
 * @param {object | null | undefined} [options.subagentModelSelection] - Official service.
 * @param {{ provider?: string, model?: string, reasoningEffort?: string } | null | undefined} [options.sessionRoute]
 * Per-session explicit default route, when one exists.
 * @param {boolean} [options.fallbackToPluginWhenOfficialUnset=false] - Explicit opt-in to
 * the legacy plugin route when the official setting is valid but unset.
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined}
 *   `undefined` means inherit the parent model; half-configured plugin fallbacks throw
 *   the same error as {@link readRoute}.
 */
export function resolveDefaultWorkerRoute({
  config,
  subagentModelSelection,
  sessionRoute,
  fallbackToPluginWhenOfficialUnset = false,
} = {}) {
  const explicit = routeFromFields(sessionRoute?.provider, sessionRoute?.model, sessionRoute?.reasoningEffort)
  if (explicit !== undefined) return explicit

  const readOfficial = officialRouteReader(subagentModelSelection)
  if (readOfficial === undefined) return readRoute(config)
  let official
  try {
    official = readOfficial()
  } catch {
    return readRoute(config)
  }
  const officialRoute = routeFromFields(official?.provider, official?.model)
  if (officialRoute !== undefined) {
    const effort = normalizeReasoningEffort(configValue(config, 'workerReasoningEffort', ''))
    return { provider: officialRoute.provider, model: officialRoute.model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
  }
  if (fallbackToPluginWhenOfficialUnset === true) return readRoute(config)
  return undefined
}

/**
 * One-shot, auditable migration of the legacy plugin worker route into the official
 * `subagent-model-selection-settings.defaultModel` field.
 *
 * The caller owns the durable `migrated` marker and the settings patch transport. This
 * helper never writes when already migrated, when the official service is unreadable,
 * when the official route is already present (it only records the marker) or when there
 * is no legacy route. A patch failure (read-only deployment, missing permission, absent
 * transport) is reported through `warn` and returned as a fallback result instead of
 * throwing, so startup can continue on the plugin's own fields.
 *
 * @param {object} [options]
 * @param {object | null | undefined} [options.config] - Live or plain plugin config.
 * @param {object | null | undefined} [options.subagentModelSelection] - Official service.
 * @param {(patch: Array<{ op: 'set', path: string[], value: { provider: string, model: string } }>) => unknown} [options.patchSettings]
 * Official settings patch transport, typically the revision-fenced `configForms` write.
 * @param {boolean} [options.migrated=false] - Durable marker from an earlier run.
 * @param {() => unknown} [options.markMigrated] - Persist the marker after a conclusive run.
 * @param {(...args: unknown[]) => unknown} [options.warn] - Warning sink for a failed patch.
 * @returns {Promise<{ status: 'already-migrated' | 'official-unavailable' | 'official-present' | 'nothing-to-migrate' | 'migrated' | 'failed', route?: object, fallbackToPlugin?: boolean, error?: unknown }>}
 */
export async function migrateLegacyWorkerRouteToOfficial({
  config,
  subagentModelSelection,
  patchSettings,
  migrated = false,
  markMigrated,
  warn,
} = {}) {
  if (migrated === true) return { status: 'already-migrated' }

  const readOfficial = officialRouteReader(subagentModelSelection)
  if (readOfficial === undefined) return { status: 'official-unavailable', fallbackToPlugin: true }
  let official
  try {
    official = readOfficial()
  } catch {
    return { status: 'official-unavailable', fallbackToPlugin: true }
  }
  const officialRoute = routeFromFields(official?.provider, official?.model)
  if (officialRoute !== undefined) {
    await markMigrated?.()
    return { status: 'official-present', route: officialRoute }
  }

  const legacyRoute = workerRouteFromConfig(config)
  if (legacyRoute === null) {
    await markMigrated?.()
    return { status: 'nothing-to-migrate' }
  }

  const value = { provider: legacyRoute.provider, model: legacyRoute.model }
  try {
    if (typeof patchSettings !== 'function') {
      throw new TypeError('orchestrator: no settings patch transport is available for the legacy worker route migration')
    }
    const patched = await patchSettings([{ op: 'set', path: ['defaultModel'], value }])
    if (patched === false || patched?.ok === false) {
      const rejection = patched?.error ?? patched?.reason
      throw rejection instanceof Error
        ? rejection
        : new Error(typeof rejection === 'string' && rejection !== '' ? rejection : 'orchestrator: the legacy worker route migration patch was rejected')
    }
  } catch (error) {
    warn?.('orchestrator: failed to migrate the legacy worker route to the official default model', error)
    return { status: 'failed', fallbackToPlugin: true, error }
  }
  await markMigrated?.()
  return { status: 'migrated', route: legacyRoute }
}

/**
 * Build the two writes required to switch explicitly back to "follow the parent model".
 * Unsetting the official default without clearing the legacy plugin fields would let the
 * old route reappear on the next fallback read, so both sides travel together.
 *
 * @returns {{ officialPatch: Array<{ op: 'unset', path: string[] }>, pluginPatch: { workerProvider: '', workerModel: '', workerReasoningEffort: '' } }}
 *   A fresh patch description on every call.
 */
export function buildClearDefaultRoutePatch() {
  return {
    officialPatch: [{ op: 'unset', path: ['defaultModel'] }],
    pluginPatch: { workerProvider: '', workerModel: '', workerReasoningEffort: '' },
  }
}

/** Throw the abort reason; never let an aborted validation look like a route verdict. */
function throwIfValidationAborted(signal) {
  if (!signal?.aborted) return
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
  if (signal.reason !== undefined) throw signal.reason
  const aborted = new Error('orchestrator: worker route validation was aborted')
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
export async function validateRouteWithLlm(llm, route, signal) {
  if (!route || typeof llm?.resolveCallConfig !== 'function') return { ok: true, skipped: true }
  throwIfValidationAborted(signal)
  try {
    const config = await llm.resolveCallConfig(route, signal)
    throwIfValidationAborted(signal)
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
