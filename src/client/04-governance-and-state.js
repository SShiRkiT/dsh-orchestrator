
function GovernanceRow({ governance, sessionId, t }) {
  const data = useLiveRead(governance, sessionId)
  const counts = data?.counts
  const syncedCount = Array.isArray(data?.worktrees) ? data.worktrees.filter((w) => w?.state === 'synced').length : 0
  if (!counts || !(counts.activeLeases || counts.worktreePendingReview || counts.running || syncedCount > 0)) return null
  const base = `${t('governance.leases')} ${counts.activeLeases} · ${t('governance.pending')} ${counts.worktreePendingReview}`
  return h('div', { 'data-session-panel-row': '' },
    h('span', { 'data-row-part': 'body' },
      h('span', { 'data-row-part': 'icon', 'aria-hidden': 'true' },
        h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 },
          h('path', { d: 'M6 2h4v4H6zM2 10h4v4H2zM10 10h4v4h-4zM8 6v2M4 10V8h8v2' }))),
      h('span', { 'data-row-part': 'content' },
        syncedCount > 0 ? `${base} · ${t('governance.synced')} ${syncedCount}` : base)))
}

// The governance overlay sits inside a host popup whose width it must never request.
// Keep its compact typography and clipping local to this read-only detail list.
const GOVERNANCE_ROUTE_INLINE_MAX = 24
const GOVERNANCE_WORKTREE_LABEL_KEYS = {
  active: 'governance.worktreeActive', ready_for_review: 'governance.worktreeReady',
  merge_conflict: 'governance.worktreeConflict', cleanup_failed: 'governance.worktreeCleanupFailed',
  merged: 'governance.worktreeMerged', synced: 'governance.worktreeSynced',
  discarded: 'governance.worktreeDiscarded',
}
const governanceLabelStyle = {
  color: 'var(--dsw-alias-label-secondary, inherit)', fontWeight: 400, lineHeight: 1.4, whiteSpace: 'nowrap',
}
const governanceValueStyle = {
  margin: 0, minWidth: 0, maxWidth: '100%', overflow: 'hidden', fontWeight: 400, lineHeight: 1.4, whiteSpace: 'nowrap',
}
const governanceClipStyle = {
  display: 'block', minWidth: 0, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
}
const governanceCompoundStyle = {
  display: 'flex', alignItems: 'baseline', minWidth: 0, maxWidth: '100%', overflow: 'hidden', whiteSpace: 'nowrap',
}
const governanceFixedStyle = { flex: '0 0 auto', whiteSpace: 'nowrap' }
const governanceFlexibleStyle = { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
// Full values omitted from the compact visual text remain readable by assistive technology.
const governanceHiddenStyle = {
  position: 'absolute', width: '1px', height: '1px', padding: 0, margin: '-1px', overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap', border: 0,
}

/** Accept both Windows and POSIX separators without asking the host for its platform. */
function governanceBaseName(location) {
  return location.replace(/[\\/]+$/, '').split(/[\\/]+/).pop() || location
}

/** A fact's title is always its untruncated value; visible abbreviations get equivalent accessible text. */
function governanceValueNodes(fact) {
  const abbreviated = fact.accessible !== undefined
  const visual = fact.parts
    ? h('span', { 'aria-hidden': abbreviated ? 'true' : undefined, style: governanceCompoundStyle }, ...fact.parts)
    : h('span', { 'aria-hidden': abbreviated ? 'true' : undefined, style: governanceClipStyle }, fact.text)
  return abbreviated
    ? [visual, h('span', { key: 'accessible', 'data-governance-full': '', style: governanceHiddenStyle }, fact.accessible)]
    : [visual]
}

function GovernanceDetails({ governance, sessionId, itemId, t }) {
  const snapshot = useLiveRead(governance, sessionId)
  const child = snapshot?.children.find(row => row.childId === itemId)
  React.useEffect(() => {
    if (!sessionId || !itemId) return
    const current = governance?.read?.(sessionId)
    if (current && !current.children.some(row => row.childId === itemId)) {
      governance.invalidate?.(sessionId)
    }
  }, [governance, sessionId, itemId])
  if (!child) return null
  const { activeRoute: route, routeSource: source, worktree, writeScope, lastRetriedAt } = child
  const facts = []
  const add = (label, value) => {
    if (typeof value !== 'string' || value.trim() === '') return
    facts.push({ label, text: value })
  }
  if (route) {
    const inline = `${route.provider}/${route.model}`
    const full = [inline, route.reasoningEffort].filter(Boolean).join(' · ')
    if (inline.length <= GOVERNANCE_ROUTE_INLINE_MAX) add(t('governance.route'), full)
    else {
      // Long routes lead with the model itself; hide its namespaces but keep the full route.
      const visibleModel = governanceBaseName(route.model)
      facts.push({
        label: t('governance.route'),
        text: [visibleModel, route.reasoningEffort].filter(Boolean).join(' · '), full, accessible: full,
        parts: [
          h('span', { key: 'model', style: governanceFlexibleStyle }, visibleModel),
          ...(route.reasoningEffort ? [
            h('span', { key: 'separator', style: governanceFixedStyle }, ' · '),
            h('span', { key: 'effort', style: { ...governanceFixedStyle, maxWidth: '60%', overflow: 'hidden', textOverflow: 'ellipsis' } }, route.reasoningEffort),
          ] : []),
        ],
      })
    }
  }
  if (source) add(t('governance.source'), [source.kind, source.scenarioKey].filter(Boolean).join(' · '))
  if (worktree) {
    const state = Object.hasOwn(GOVERNANCE_WORKTREE_LABEL_KEYS, worktree.state)
      ? t(GOVERNANCE_WORKTREE_LABEL_KEYS[worktree.state]) : worktree.state
    const conflicts = Array.isArray(worktree.conflictFiles) ? worktree.conflictFiles.length : 0
    if (conflicts === 0) add('Worktree', state)
    else {
      const count = fillTemplate(t(conflicts === 1 ? 'governance.conflictOne' : 'governance.conflictMany'), { n: conflicts })
      facts.push({
        label: 'Worktree', text: `${state} · ${count}`,
        parts: [
          h('span', { key: 'state', style: governanceFlexibleStyle }, state),
          h('span', { key: 'separator', style: governanceFixedStyle }, ' · '),
          h('span', { key: 'conflicts', style: governanceFixedStyle }, count),
        ],
      })
    }
  }
  const scope = Array.isArray(writeScope) ? writeScope : []
  if (child.readOnly) {
    const readonly = t('governance.readonly')
    if (scope.length) {
      const paths = scope.join('\n')
      facts.push({ label: t('governance.scope'), text: readonly, full: paths, accessible: `${readonly}\n${paths}` })
    } else add(t('governance.scope'), readonly)
  } else if (scope.length === 1) {
    const location = scope[0]
    facts.push({ label: t('governance.scope'), text: governanceBaseName(location), full: location, accessible: location })
  } else if (scope.length > 1) {
    const count = fillTemplate(t('governance.scopeCount'), { n: scope.length })
    const paths = scope.join('\n')
    facts.push({ label: t('governance.scope'), text: count, full: paths, accessible: `${count}\n${paths}` })
  }
  // Keep retry and fallback counts visible at zero, as complete non-shrinking fields.
  const retry = `${child.retryCount} / ${child.maxRetries ?? '—'}`
  const fallback = `${t('governance.fallback')} ${child.fallbackCount}`
  facts.push({
    label: t('governance.retry'), text: `${retry} · ${fallback}`,
    parts: [
      h('span', { key: 'retry', style: governanceFixedStyle }, retry),
      h('span', { key: 'separator', style: governanceFixedStyle }, ' · '),
      h('span', { key: 'fallback', style: governanceFixedStyle }, fallback),
    ],
  })
  add(t('governance.failure'), child.lastFailureCode)
  add(t('governance.reason'), child.lastRetryReason)
  if (lastRetriedAt !== null && lastRetriedAt !== undefined) {
    add(t('governance.time'), new Date(lastRetriedAt).toLocaleString())
  }
  add(t('governance.reuse'), child.reuseStatus)
  return h('dl', { style: { margin: 0, display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)',
    columnGap: '8px', rowGap: '2px', width: '100%', minWidth: 0, maxWidth: '100%', boxSizing: 'border-box',
    overflow: 'hidden', fontSize: '12px', fontWeight: 400, lineHeight: 1.4,
    whiteSpace: 'nowrap', overflowWrap: 'normal', wordBreak: 'normal' } },
  facts.flatMap(fact => [
    h('dt', { key: fact.label, style: governanceLabelStyle }, fact.label),
    h('dd', { key: fact.label + ':value', title: fact.full ?? fact.text, style: governanceValueStyle },
      ...governanceValueNodes(fact)),
  ]))
}

function toSessionRoute({ provider, model, effort }) {
  if (!provider.trim() || !model.trim()) return null
  const reasoningEffort = normalizeReasoningEffort(effort)
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
}

function fromSessionRoute(route) {
  return { provider: route?.provider ?? '', model: route?.model ?? '', effort: route?.reasoningEffort ?? '' }
}

/**
 * Copy valid global scenario routes, ignoring malformed optional entries.
 * @param {unknown} plugin
 * @returns {{scenario: string, scenarioLabel?: string, provider: string, model: string, reasoningEffort?: string, agentPreset?: string, enabled?: boolean, fallbackRoutes?: {provider: string, model: string, reasoningEffort?: string}[]}[]}
 */
function scenarioEntriesOf(plugin) {
  if (!Array.isArray(plugin?.scenarioRoutingEntries)) return []
  const entries = []
  for (const item of plugin.scenarioRoutingEntries) {
    try {
      const entry = { ...item }
      // Spread nested routes into this realm too, so the strict plain-object codec
      // accepts config objects handed in from the host.
      if (Array.isArray(entry.fallbackRoutes)) {
        entry.fallbackRoutes = entry.fallbackRoutes.map((route) =>
          route !== null && typeof route === 'object' && !Array.isArray(route) ? { ...route } : route)
      }
      entries.push(parseWorkspaceRoutingEntry(entry))
    } catch {
      // A damaged optional route must not prevent editing the remaining settings.
    }
    if (entries.length === MAX_WORKSPACE_ENTRIES) break
  }
  return entries
}

/**
 * Copy valid global fallback routes, skipping malformed optional entries and
 * capping the chain at the same limit as the strict session config codec.
 * @param {unknown} plugin
 * @returns {{provider: string, model: string, reasoningEffort?: string}[]}
 */
function fallbackRoutesOf(plugin) {
  if (!Array.isArray(plugin?.workerFallbackRoutes)) return []
  const routes = []
  for (const item of plugin.workerFallbackRoutes) {
    try {
      routes.push(parseFallbackRoute({ ...item }))
    } catch {
      // A damaged optional route must not disable the rest of the fallback chain.
    }
    if (routes.length === MAX_FALLBACK_ROUTES) break
  }
  return routes
}

/**
 * Read the normalized default worker agentPreset from plugin configuration.
 * @param {object | undefined} plugin
 * @returns {string}
 */
function workerAgentPresetOf(plugin) {
  return typeof plugin?.[WORKER_AGENT_PRESET_KEY] === 'string'
    ? plugin[WORKER_AGENT_PRESET_KEY].trim()
    : ''
}

/**
 * Determine whether a preset entry or identifier represents a PTC preset.
 * @param {string | { id?: string, name?: string, description?: string } | undefined} preset
 * @returns {boolean}
 */
function isPtcPreset(preset) {
  if (typeof preset === 'string') return /ptc/i.test(preset)
  if (!preset || typeof preset !== 'object') return false
  return /ptc/i.test(preset.id ?? '') ||
    /ptc/i.test(preset.name ?? '') ||
    /\bptc\b|code\s*mode|run_code/i.test(preset.description ?? '')
}

/**
 * Return true when an agentPreset value selects an independent preset rather than inherit/follow.
 * @param {unknown} value
 * @returns {boolean}
 */
function isIndependentAgentPreset(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return trimmed !== '' && trimmed !== INHERIT_AGENT_PRESET_SENTINEL && trimmed !== 'inherit'
}

/**
 * Normalize the host `agentPresets.list()` response into a clean roster array.
 * @param {unknown} response
 * @returns {{ id: string, isDefault: boolean, name?: string, description?: string, broken?: string }[]}
 */
function normalizeAgentPresets(response) {
  if (response?.ok !== true || !Array.isArray(response.value?.presets)) return []
  const seen = new Set()
  const presets = []
  for (const item of response.value.presets) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue
    const id = item.id.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    presets.push({
      id,
      isDefault: item.isDefault === true,
      ...(typeof item.name === 'string' && item.name.trim() !== '' && { name: item.name.trim() }),
      ...(typeof item.description === 'string' && item.description.trim() !== '' && { description: item.description.trim() }),
      ...(typeof item.broken === 'string' && item.broken.trim() !== '' && { broken: item.broken.trim() }),
    })
  }
  return presets
}

/**
 * Load the available host agent presets while a surface is active. A failure clears the
 * roster and reports `failed`, so a surface that shows errors can say so while a stored
 * preset id still renders through `AgentPresetSelect`'s preserved option.
 * @param {(() => Promise<unknown>) | undefined} loadAgentPresets
 * @param {boolean} active Whether the roster should be fetched at all.
 * @returns {{ presets: { id: string, isDefault: boolean, name?: string, description?: string, broken?: string }[], failed: boolean }}
 */
function useAgentPresetRoster(loadAgentPresets, active) {
  const [roster, setRoster] = React.useState({ presets: [], failed: false })
  const loader = React.useRef(loadAgentPresets)
  loader.current = loadAgentPresets
  React.useEffect(() => {
    if (!active || typeof loader.current !== 'function') return undefined
    let live = true
    Promise.resolve()
      .then(() => loader.current())
      .then(
        (response) => {
          if (live) setRoster({ presets: normalizeAgentPresets(response), failed: false })
        },
        () => {
          if (live) setRoster({ presets: [], failed: true })
        },
      )
    return () => { live = false }
  }, [active])
  return roster
}

/**
 * Load the available host agent presets when the panel opens; fall back silently on failure.
 * @param {(() => Promise<unknown>) | undefined} loadAgentPresets
 * @param {boolean} open
 * @returns {{ id: string, isDefault: boolean, name?: string, description?: string, broken?: string }[]}
 */
function useAgentPresets(loadAgentPresets, open) {
  return useAgentPresetRoster(loadAgentPresets, open).presets
}

/**
 * Build the effective session snapshot from current plugin defaults.
 * @param {object | undefined} plugin
 * @param {object | undefined} worker
 * @param {string[]} catalog
 * @returns {object} Configuration accepted by the strict session Remote.
 */
/**
 * The global default worker route.
 *
 * Only an official defaultModel with both a provider and a model names a route; the
 * plugin's worker reasoning effort is merged in. An absent, empty or half-filled
 * official defaultModel means follow the parent model, while the stored effort stays
 * in the plugin config for the next official route.
 *
 * @param {object | undefined} worker - Worker plugin config value.
 * @param {{ value?: object } | undefined} official - Ready official settings snapshot.
 * @returns {object | null}
 */
function resolveGlobalWorkerRoute(worker, official) {
  const stored = official?.value?.defaultModel
  const provider = typeof stored?.provider === 'string' ? stored.provider : ''
  const model = typeof stored?.model === 'string' ? stored.model : ''
  const effort = typeof worker?.[WORKER.fields.effort] === 'string' ? worker[WORKER.fields.effort] : ''
  return toSessionRoute({ provider, model, effort })
}

function createGlobalSnapshot(plugin, worker, catalog = catalogOf(plugin), official) {
  const retryAttempts = plugin?.autoRetryMaxAttempts
  return {
    enabled: plugin?.enabled ?? true,
    worktreeIsolationEnabled: worktreeIsolationOf(plugin),
    deleteWorktreeAfterMerge: plugin?.deleteWorktreeAfterMerge === true,
    peerReadOnlyConsultEnabled: plugin?.peerReadOnlyConsultEnabled === true,
    mainAgentCollaborationEnabled: plugin?.mainAgentCollaborationEnabled === true,
    childReusePolicy: REUSE_POLICIES.includes(plugin?.childReusePolicy) ? plugin.childReusePolicy : 'adaptive',
    childIdleTimeoutMinutes: Number.isInteger(plugin?.[IDLE.key]) && plugin[IDLE.key] >= IDLE.min &&
      plugin[IDLE.key] <= IDLE.max ? plugin[IDLE.key] : IDLE.fallback,
    delegateInheritContextEnabled: plugin?.delegateInheritContextEnabled === true,
    immediateConfigApply: plugin?.immediateConfigApply === true,
    workerRoute: resolveGlobalWorkerRoute(worker, official),
    workerAgentPreset: workerAgentPresetOf(plugin),
    autoRetryEnabled: typeof plugin?.autoRetryEnabled === 'boolean'
      ? plugin.autoRetryEnabled : RECOVERY_DEFAULTS.autoRetryEnabled,
    autoRetryMaxAttempts: Number.isInteger(retryAttempts) && retryAttempts >= 0 && retryAttempts <= 3
      ? retryAttempts : RECOVERY_DEFAULTS.autoRetryMaxAttempts,
    workerFallbackEnabled: typeof plugin?.workerFallbackEnabled === 'boolean'
      ? plugin.workerFallbackEnabled : RECOVERY_DEFAULTS.workerFallbackEnabled,
    workerFallbackMode: FALLBACK_MODES.includes(plugin?.workerFallbackMode)
      ? plugin.workerFallbackMode : RECOVERY_DEFAULTS.workerFallbackMode,
    workerFallbackRoutes: fallbackRoutesOf(plugin),
    scenarioRoutingEnabled: plugin?.scenarioRoutingEnabled === true,
    scenarioRoutingEntries: scenarioEntriesOf(plugin),
    superviseIntervalSeconds: intervalOf(plugin),
    superviseMaxNoticesPerChild: patrolCountOf(plugin),
    superviseUnlimited: unlimitedOf(plugin),
    superviseReasoningSummaryEnabled: reasoningSummaryEnabledOf(plugin),
    superviseReasoningSummaryMaxTokens: reasoningSummaryMaxTokensOf(plugin),
    allowedTools: [...allowedSetOf(plugin, catalog)],
  }
}

function writable(snapshot) {
  return snapshot.status === 'ready' && snapshot.writable === true
}

// Reading accepts any ready official form so a read-only deployment still shows the
// configured default. Writing additionally requires a writable form with `mutate`.
function readySnapshot(scope) {
  try {
    const snapshot = scope?.getSnapshot?.()
    if (snapshot && snapshot.status === 'ready') return snapshot
  } catch { /* Optional service not available in this deployment. */ }
  return undefined
}

function officialSnapshot(scope) {
  const snapshot = readySnapshot(scope)
  return snapshot && writable(snapshot) && typeof scope.mutate === 'function' ? snapshot : undefined
}

function useOfficialModel(scope) {
  const [, refresh] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    try { return scope?.subscribe?.(refresh) } catch { return undefined }
  }, [scope])
  return readySnapshot(scope)
}

async function saveDefaultModel(scopes, route, t) {
  const official = officialSnapshot(scopes.official)
  if (!official) return t('route.readonly')
  const worker = scopes.worker.getSnapshot()
  if (!writable(worker)) return t('route.readonly')
  const { provider, model, effort } = route
  const follow = !provider || !model
  const operation = follow
    ? { op: 'unset', path: ['defaultModel'] }
    : { op: 'set', path: ['defaultModel'], value: { provider, model } }
  const result = await scopes.official.mutate([operation], official.revision)
  const saved = officialSnapshot(scopes.official)
  const actual = saved?.value?.defaultModel
  if (result === false || !saved || (follow ? actual !== undefined
    : actual?.provider !== provider || actual?.model !== model)) return t('route.saveFailed')
  const changes = [effortOp(WORKER.fields, follow ? '' : effort || '')]
  const ok = await scopes.worker.mutate(changes, worker.revision)
  const stored = scopes.worker.getSnapshot().value
  return ok !== false && changes.every(op => stored?.[op.path[0]] === op.value)
    ? null : t('route.saveFailed')
}

function useSessionConfig(sessionId, remote, open, t) {
  const active = React.useRef(null)
  const [view, setView] = React.useState(null)
  const scoped = remote !== undefined || sessionId !== undefined
  const validId = typeof sessionId === 'string' && sessionId.trim() !== ''
  const available = validId && Boolean(remote)
  const display = view?.sessionId === sessionId && view?.remote === remote ? view : null
  const state = display?.state
  const loading = available && (!display?.loaded || display.loading)
  const saving = display?.saving === true

  const render = (request) => {
    if (active.current === request && !request.closed) setView({ ...request })
  }
  React.useEffect(() => {
    const request = { sessionId, remote, loaded: false, loading: false, saving: false }
    active.current = request
    // An unmounting picker flushes its last draft after cleanup starts; keep the
    // captured request writable and only stop late view updates.
    return () => { request.closed = true }
  }, [sessionId, remote])
  React.useEffect(() => {
    if (!open || !available) return
    const request = active.current
    if (request.loading || request.saving) return
    request.loading = true
    request.problem = null
    render(request)
    Promise.resolve().then(() => remote.call('get', sessionId)).then((next) => {
      request.state = next
    }, (error) => {
      if (request.state) request.state = { ...request.state, storageReady: false }
      request.problem = error?.message || t('allowed.sessionFailed')
    }).finally(() => {
      request.loaded = true
      request.loading = false
      render(request)
    })
  }, [sessionId, remote, open])

  const write = async (method, config, expectedRevision) => {
    const request = active.current
    if (request?.sessionId !== sessionId || request?.remote !== remote ||
        request?.state?.storageReady !== true || request.loading || request.saving) return t('route.readonly')
    request.saving = true
    request.problem = null
    render(request)
    try {
      const revision = expectedRevision ?? request.state.revision
      request.state = method === 'clear'
        ? await remote.call('clear', sessionId, revision)
        : await remote.call('setConfig', sessionId, config, revision)
      return null
    } catch (error) {
      if (active.current === request && ['REVISION_CONFLICT', 'STORAGE_UNAVAILABLE', 'STORAGE_WRITE_FAILED'].includes(error?.code)) {
        try {
          request.state = await remote.call('get', sessionId)
        } catch {
          request.state = { ...request.state, storageReady: false }
        }
      }
      request.problem = error?.message || t('route.saveFailed')
      return request.problem
    } finally {
      request.saving = false
      render(request)
    }
  }
  const problem = display?.problem || (scoped && !validId ? t('allowed.sessionMissing')
    : scoped && !remote ? t('allowed.sessionFailed')
      : state?.storageReady === false ? t('allowed.sessionStorage') : null)
  return { state, loading, saving, problem, write }
}

const GLOBAL_DRAFT_FIELD_ORDER = [
  'enabled', 'worktreeIsolationEnabled', 'deleteWorktreeAfterMerge',
  'peerReadOnlyConsultEnabled', 'mainAgentCollaborationEnabled', 'childReusePolicy',
  'childIdleTimeoutMinutes', 'delegateInheritContextEnabled', 'immediateConfigApply', 'workerAgentPreset',
  'autoRetryEnabled', 'autoRetryMaxAttempts', 'workerFallbackEnabled', 'workerFallbackMode',
  'workerFallbackRoutes', 'scenarioRoutingEnabled', 'scenarioRoutingEntries',
  'superviseIntervalSeconds', 'superviseMaxNoticesPerChild', 'superviseUnlimited',
  'superviseReasoningSummaryEnabled', 'superviseReasoningSummaryMaxTokens', 'allowedTools',
]

function configDraftSignature(snapshot, revisions) {
  try { return JSON.stringify([snapshot ?? null, revisions ?? null]) } catch { return String(snapshot) }
}

function configDraftEqual(a, b) {
  try { return JSON.stringify(a) === JSON.stringify(b) } catch { return a === b }
}

function configDraftValue(key, value) {
  return key === 'allowedTools' && Array.isArray(value) ? value.slice() : value
}

function configDraftMatchesBaseline(key, next, baseline, defaultTools) {
  return configDraftEqual(next, baseline)
}

function configDraftAdoptPartial(c, result, submitted) {
  if (!result?.savedSnapshot) return false
  c.snapshot = result.savedSnapshot
  for (const key of Object.keys(c.patch)) {
    if (!configDraftEqual(c.patch[key], submitted[key])) continue
    const resetTools = key === ALLOW_KEY && c.patch[key] === null && Array.isArray(c.snapshot[key])
    if (resetTools || configDraftEqual(c.patch[key], c.snapshot[key])) delete c.patch[key]
  }
  c.revisions = { ...(c.revisions ?? {}), ...(result.nextRevisions ?? {}) }
  return true
}

/**
 * Shared editable-config draft. Every control only stages here; one flush commits the
 * complete patch captured against the snapshot/revisions the user saw.
 */
function useConfigDraft(options) {
  const latest = React.useRef(options)
  latest.current = options
  const control = React.useRef(null)
  if (!control.current) {
    control.current = {
      snapshot: options.snapshot ?? null,
      revisions: options.revisions ?? null,
      patch: {}, validationErrors: {}, conflict: null, problem: null, inFlightPromise: null,
      seenSignature: configDraftSignature(options.snapshot, options.revisions),
    }
  }
  const c = control.current
  const [, redraw] = React.useReducer((value) => value + 1, 0)
  const signature = configDraftSignature(options.snapshot, options.revisions)
  if (c.seenSignature !== signature && !c.inFlightPromise) {
    c.seenSignature = signature
    if (!Object.keys(c.patch).length && !Object.keys(c.validationErrors).length) {
      c.snapshot = options.snapshot ?? null
      c.revisions = options.revisions ?? null
      c.conflict = null
    } else {
      c.conflict = options.t('draft.conflict')
    }
  }

  const assign = (key, value) => {
    const next = configDraftValue(key, value)
    if (configDraftMatchesBaseline(key, next, c.snapshot?.[key], latest.current.defaultTools)) delete c.patch[key]
    else c.patch[key] = next
  }
  const stageField = (key, value) => {
    if (latest.current.editable === false) return latest.current.t('route.readonly')
    assign(key, key === WORKER_AGENT_PRESET_KEY && typeof value === 'string' ? value.trim() : value)
    if (key === 'superviseUnlimited' && value === true) {
      delete c.validationErrors['superviseMaxNoticesPerChild']
      delete c.patch['superviseMaxNoticesPerChild']
    }
    if (key === REASONING_SUMMARY.enabledKey && value === false) {
      delete c.validationErrors[REASONING_SUMMARY.key]
      delete c.patch[REASONING_SUMMARY.key]
    }
    c.problem = null
    redraw()
    return null
  }
  const stageTools = (tools) => stageField(ALLOW_KEY, Array.isArray(tools) ? tools.slice() : tools)
  const stageResetTools = () => stageField(ALLOW_KEY,
    Array.isArray(latest.current.resetToolsValue) ? latest.current.resetToolsValue.slice() : latest.current.resetToolsValue ?? null)
  const stageWorkerRoute = (route) => {
    const value = route ?? {}
    const next = toSessionRoute({
      provider: typeof value.provider === 'string' ? value.provider : '',
      model: typeof value.model === 'string' ? value.model : '',
      effort: value.effort ?? value.reasoningEffort ?? '',
    })
    return stageField('workerRoute', next)
  }
  const stageScenarioRouting = (enabled, entries) => {
    if (latest.current.editable === false) return latest.current.t('route.readonly')
    assign('scenarioRoutingEnabled', Boolean(enabled))
    assign('scenarioRoutingEntries', Array.isArray(entries) ? entries.slice() : entries ?? [])
    c.problem = null
    redraw()
    return null
  }
  const setFieldInvalid = (key, errorOrNull) => {
    if (typeof errorOrNull === 'string' && errorOrNull) c.validationErrors[key] = errorOrNull
    else delete c.validationErrors[key]
    redraw()
  }
  const resetField = (key) => {
    delete c.patch[key]
    delete c.validationErrors[key]
    c.problem = null
    redraw()
    return c.snapshot?.[key]
  }
  const flush = () => {
    if (c.inFlightPromise) return c.inFlightPromise
    const hasErrors = Object.keys(c.validationErrors).length > 0
    if (!Object.keys(c.patch).length && !hasErrors) return Promise.resolve(null)
    const now = latest.current
    if (hasErrors) {
      c.problem = now.t('draft.invalid')
      redraw()
      return Promise.resolve(c.problem)
    }
    if (now.editable === false) {
      c.problem = now.t('route.readonly')
      redraw()
      return Promise.resolve(c.problem)
    }
    if (c.conflict) {
      c.problem = c.conflict
      redraw()
      return Promise.resolve(c.problem)
    }
    const submitted = { ...c.patch }
    const baseSnapshot = c.snapshot
    const baseRevisions = c.revisions
    let finish
    const task = new Promise((resolve) => { finish = resolve })
    c.inFlightPromise = task
    redraw()
    ;(async () => {
      let outcome = null
      try {
        outcome = await now.commit({ snapshot: baseSnapshot, patch: submitted, revisions: baseRevisions })
      } catch (error) {
        outcome = error?.message || now.t('route.saveFailed')
      }
      const partial = outcome && typeof outcome === 'object' ? outcome : null
      const failure = partial ? String(partial.error || now.t('route.saveFailed')) : outcome
      if (failure) {
        c.problem = String(failure)
        if (partial && configDraftAdoptPartial(c, partial, submitted)) {
          c.seenSignature = configDraftSignature(c.snapshot, c.revisions)
        }
        return c.problem
      }
      c.problem = null
      c.conflict = null
      c.validationErrors = {}
      for (const key of Object.keys(c.patch)) {
        if (configDraftEqual(c.patch[key], submitted[key])) delete c.patch[key]
      }
      const nextSnapshot = { ...(c.snapshot ?? {}), ...submitted }
      if (submitted.allowedTools === null) nextSnapshot.allowedTools = [...(latest.current.defaultTools ?? [])]
      c.snapshot = nextSnapshot
      c.revisions = latest.current.revisions ?? c.revisions
      c.seenSignature = configDraftSignature(latest.current.snapshot, latest.current.revisions)
      return null
    })().then((result) => {
      if (c.inFlightPromise === task) c.inFlightPromise = null
      redraw()
      finish(result)
    })
    return task
  }
  const discard = () => {
    c.patch = {}
    c.validationErrors = {}
    c.conflict = null
    c.problem = null
    c.snapshot = latest.current.snapshot ?? null
    c.revisions = latest.current.revisions ?? null
    c.seenSignature = configDraftSignature(latest.current.snapshot, latest.current.revisions)
    redraw()
  }
  const patch = c.patch
  const preview = c.snapshot == null ? null : {
    ...c.snapshot,
    ...patch,
    ...(patch.allowedTools === null ? { allowedTools: [...(latest.current.defaultTools ?? [])] } : {}),
  }
  return {
    patch, preview, validationErrors: c.validationErrors, conflict: c.conflict, problem: c.problem,
    dirty: Object.keys(patch).length > 0, saving: Boolean(c.inFlightPromise), inFlightPromise: c.inFlightPromise,
    stageField, stageTools, stageResetTools, stageWorkerRoute, stageScenarioRouting, setFieldInvalid, resetField,
    flush, discard, saveField: stageField,
  }
}

function globalDraftOps(snapshot, patch, pluginValue, catalog) {
  const ops = []
  for (const key of GLOBAL_DRAFT_FIELD_ORDER) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue
    if (key === ALLOW_KEY) {
      if (patch.allowedTools === null) ops.push(...resetAllowOps())
      else ops.push(...allowOps(patch.allowedTools, {
        ...pluginValue, mainAgentCollaborationEnabled: patch.mainAgentCollaborationEnabled ?? snapshot.mainAgentCollaborationEnabled,
      }, catalog))
    } else {
      ops.push({ op: 'set', path: [key], value: patch[key] })
    }
  }
  return ops
}

function globalDraftPatchPersisted(pluginValue, workerValue, catalog, official, snapshot, patch) {
  const after = createGlobalSnapshot(pluginValue, workerValue, catalog, official)
  return Object.keys(patch).filter((key) => key !== 'workerRoute').every((key) => {
    if (key === ALLOW_KEY) {
      const expected = patch[key] === null
        ? [...allowedSetOf({ ...pluginValue, [ALLOW_KEY]: null }, catalog)].sort()
        : [...(patch[key] ?? snapshot[key])].sort()
      return configDraftEqual([...after[key]].sort(), expected)
    }
    return configDraftEqual(after[key], patch[key])
  })
}

function globalDraftRouteChange(snapshot, patch) {
  const before = fromSessionRoute(snapshot.workerRoute)
  const after = fromSessionRoute(patch.workerRoute)
  const follow = !after.provider || !after.model
  const effort = follow ? '' : after.effort
  return {
    officialChanged: before.provider !== after.provider || before.model !== after.model,
    officialOp: follow
      ? { op: 'unset', path: ['defaultModel'] }
      : { op: 'set', path: ['defaultModel'], value: { provider: after.provider, model: after.model } },
    effortChanged: before.effort !== effort,
    effort,
  }
}

const workspacePresetIds = ['batch', 'refactor', 'debug', 'writing', 'research', 'verification']
const workspacePresetKey = (id) => 'scenarioRouting.preset.' + id

/** @param {(key: string) => string} t @returns {{id: string, label: string}[]} */
function workspacePresets(t) {
  return workspacePresetIds.map((id) => ({ id, label: t(workspacePresetKey(id)) }))
}

function workspacePresetId(scenario, presets) {
  return presets.find(({ id, label }) => {
    const key = workspacePresetKey(id)
    return scenario === label || scenario === zh[key] || scenario === en[key]
  })?.id
}

function workspaceEntry({ scenario, route, agentPreset, scenarioLabel, enabled, fallbackRoutes }) {
  scenario = cleanWorkspaceScenario(scenario)
  const model = toSessionRoute(route)
  const preset = typeof agentPreset === 'string' ? agentPreset.trim() : ''
  const label = cleanWorkspaceScenario(scenarioLabel ?? '')
  return scenario && model ? {
    scenario, ...model, ...(preset && { agentPreset: preset }), ...(label && { scenarioLabel: label }),
    ...(typeof enabled === 'boolean' && { enabled }),
    ...(Array.isArray(fallbackRoutes) && { fallbackRoutes }),
  } : null
}

const SCENARIO_LIBRARY_KEY = 'dsh-orchestrator:custom-scenarios:v1'

// Templates carry text only. The current route owns all model settings.
function scenarioCopy(row) {
  return {
    scenario: cleanWorkspaceScenario(row.scenario),
    scenarioLabel: cleanWorkspaceScenario(row.scenarioLabel ?? ''),
  }
}

function readScenarioLibrary(storage) {
  const items = JSON.parse(storage.getItem(SCENARIO_LIBRARY_KEY) ?? '[]')
  if (!Array.isArray(items)) throw new TypeError('Invalid custom scenario library')
  const unique = new Map()
  for (const item of items) {
    if (typeof item?.scenario !== 'string' || typeof item.scenarioLabel !== 'string') {
      throw new TypeError('Invalid custom scenario library')
    }
    const copy = scenarioCopy(item)
    if (!copy.scenario) throw new TypeError('Empty custom scenario')
    unique.set(JSON.stringify(copy), copy)
  }
  return [...unique.values()]
}

// Derive preset tags at display time so they never turn presets into custom routes.
function scenarioTag(row, presets, t) {
  const id = row.custom ? undefined : workspacePresetId(row.scenario, presets)
  return id ? t('scenarioRouting.tag.' + id) : row.scenarioLabel?.trim() || ''
}

/**
 * Keep incomplete scenario drafts local and serialize saves within one scope.
 * @param {{scopeKey: string, enabled: boolean, entries: object[], workerRoute: object | null,
 *   editable: boolean, onSave: (enabled: boolean, entries: object[]) => Promise<string | null>,
 *   t: (key: string) => string}} options
 * @returns {object} Draft rows, save status and editing actions.
 */
function useScenarioModelRouting({ scopeKey, enabled, entries, workerRoute, editable, onSave, t }) {
  const active = React.useRef(null)
  const [, redraw] = React.useReducer((count) => count + 1, 0)
  const presets = workspacePresets(t)
  const signature = JSON.stringify([enabled, entries])
  const makeRows = (request) => entries.map((entry) => ({
    id: request.nextId++, scenario: entry.scenario,
    enabled: entry.enabled ?? enabled, fallbackRoutes: entry.fallbackRoutes,
    scenarioLabel: entry.scenarioLabel ?? '',
    custom: Boolean(entry.scenarioLabel) || workspacePresetId(entry.scenario, presets) === undefined,
    route: fromSessionRoute(entry),
    agentPreset: typeof entry.agentPreset === 'string' ? entry.agentPreset.trim() : '',
  }))
  if (active.current?.scopeKey !== scopeKey) {
    const request = { scopeKey, nextId: 0, signature, pending: null, problem: null }
    request.rows = makeRows(request)
    active.current = request
  }
  const request = active.current
  // Confirmed local writes preserve drafts; an external table replacement discards them.
  if (request.signature !== signature) {
    request.signature = signature
    if (request.savingSignature !== signature &&
        JSON.stringify(request.rows.map(workspaceEntry).filter(Boolean)) !== JSON.stringify(entries)) {
      request.rows = makeRows(request)
    }
  }

  request.editable = editable
  request.onSave = onSave
  const publish = () => { if (active.current === request) redraw() }
  React.useEffect(() => () => { active.current = null }, [])
  const save = () => {
    const nextEntries = request.rows.map(workspaceEntry).filter(Boolean)
    const nextEnabled = nextEntries.some(entry => entry.enabled !== false)
    const previous = request.pending ?? Promise.resolve()
    const task = previous.then(async () => {
      if (active.current !== request) return
      try {
        request.savingSignature = JSON.stringify([nextEnabled, nextEntries])
        const failure = await request.onSave(nextEnabled, nextEntries)
        if (failure) throw new Error(failure)
      } catch (error) {
        if (active.current === request) request.problem = error?.message || t('scenarioRouting.saveFailed')
      } finally {
        request.savingSignature = null
      }
    }).finally(() => {
      if (request.pending === task) request.pending = null
      publish()
    })
    request.pending = task
    request.problem = null
    publish()
    return task
  }
  const appendRow = (route, presetId) => {
    const explicit = typeof presetId === 'string' && presetId !== ''
      ? presets.find(({ id }) => id === presetId)
      : undefined
    const used = new Set(request.rows.map(({ scenario }) => workspacePresetId(scenario, presets)))
    const preset = explicit ?? presets.find(({ id }) => !used.has(id))
    const created = {
      id: request.nextId++,
      enabled: true,
      scenario: preset?.label ?? '',
      custom: !preset,
      route: fromSessionRoute(route),
      agentPreset: '',
    }
    request.rows = [...request.rows, created]
    return created
  }

  const add = (presetId) => {
    if (!request.editable || request.rows.length >= MAX_WORKSPACE_ENTRIES) return undefined
    const seededRoute = typeof presetId === 'string' && presetId !== '' ? workerRoute : undefined
    const created = appendRow(seededRoute, presetId)
    if (seededRoute && workspaceEntry(created)) {
      void save()
    } else {
      publish()
    }
    return created.id
  }
  const update = (id, change, persist = true) => {
    if (!request.editable || !request.rows.some((row) => row.id === id)) return undefined
    request.rows = request.rows.map((row) => row.id === id ? { ...row, ...change } : row)
    if (persist) return save()
    publish()
    return undefined
  }
  const remove = (id) => {
    if (!request.editable || !request.rows.some((row) => row.id === id)) return undefined
    request.rows = request.rows.filter((row) => row.id !== id)
    return save()
  }
  return {
    rows: request.rows, presets, editable,
    saving: Boolean(request.pending),
    problem: request.problem, add, update, remove, settle: () => request.pending ?? null,
  }
}
