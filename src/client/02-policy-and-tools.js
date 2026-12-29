// ---- Default routes -------------------------------------------------------------------
// The official subagent model selection owns the default worker model. The plugin only
// stores its reasoning effort, which is read on every delegation.
const WORKER = {
  ns: NS,
  fields: { effort: 'workerReasoningEffort', clear: 'empty' },
}

const routeKey = (provider, model) => JSON.stringify([provider, model])

function parseRouteKey(key) {
  try {
    const v = JSON.parse(key)
    return Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'string'
      ? { provider: v[0], model: v[1] }
      : undefined
  } catch {
    return undefined
  }
}

/** Read a stored route out of a config section; absent fields read as empty. */
function routeOf(fields, value) {
  const get = (name) => (typeof value?.[name] === 'string' ? value[name] : '')
  return { provider: get(fields.provider), model: get(fields.model), effort: get(fields.effort) }
}

/** Set one effort, or clear it the way its field expects. No effort lets the model use its own default. */
function effortOp(fields, effort) {
  if (effort !== '') return { op: 'set', path: [fields.effort], value: effort }
  return fields.clear === 'empty'
    ? { op: 'set', path: [fields.effort], value: '' }
    : { op: 'unset', path: [fields.effort] }
}

/** Write a complete route; `fields.clear` says how an empty effort is stored. */
function routeOps(fields, route) {
  return [
    { op: 'set', path: [fields.provider], value: route.provider },
    { op: 'set', path: [fields.model], value: route.model },
    effortOp(fields, route.effort),
  ]
}

/** The catalog entry for a stored route, or undefined when it is not offered any more. */
function findModel(groups, route) {
  for (const group of groups) {
    if (group.id !== route.provider) continue
    const model = group.models.find((m) => m.id === route.model)
    if (model !== undefined) return model
  }
  return undefined
}

/**
 * Narrow the catalog to what a free-text query matches. A provider name matches every model it
 * offers; otherwise model ids and display names are matched. An empty query is the whole catalog.
 */
function filterGroups(groups, query) {
  const needle = query.trim().toLowerCase()
  if (needle === '') return groups
  const hit = (text) => text.toLowerCase().includes(needle)
  const matched = new Map()
  const kept = []
  for (const group of groups) {
    if (hit(group.id) || hit(group.name ?? '')) {
      kept.push(group)
      matched.set(group.id, group.models.length)
      continue
    }
    const models = group.models.filter((model) => hit(model.id) || hit(model.name ?? ''))
    if (models.length === 0) continue
    matched.set(group.id, models.length)
    kept.push(models.length === group.models.length ? group : { ...group, models })
  }
  return kept
}

/** How many models a catalog holds, for the match counter next to the filter. */
function countModels(groups) {
  return groups.reduce((total, group) => total + group.models.length, 0)
}

/** Write one route and confirm it landed. Returns an error message, or null on success. */
async function saveRoute(scope, fields, route, t) {
  const snapshot = scope.getSnapshot()
  if (snapshot.status !== 'ready' || !snapshot.writable) return t('route.readonly')
  try {
    await scope.mutate(routeOps(fields, route), snapshot.revision)
  } catch (reason) {
    // Not `instanceof Error`: remote failures can be plain { code, message } objects.
    return typeof reason?.message === 'string' && reason.message !== '' ? reason.message : t('route.saveFailed')
  }
  const stored = routeOf(fields, scope.getSnapshot().value)
  const landed =
    stored.provider === route.provider && stored.model === route.model && stored.effort === route.effort
  return landed ? null : t('route.saveFailed')
}

// ---- Supervision interval -------------------------------------------------------------
// The host stores `superviseIntervalSeconds` as a number with a schema default, so a
// missing value, a string, a fraction, or a number out of range all read as the default.

/** The stored interval when it is a valid integer, else the schema default of 600. */
function intervalOf(value) {
  const raw = value?.[INTERVAL.key]
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= INTERVAL.min && raw <= INTERVAL.max
    ? raw
    : INTERVAL.fallback
}

/**
 * Parse a typed interval. Trimmed text only: digits, no sign, no decimal point, no
 * exponent. An empty field means "back to the default", which is written as 600.
 */
function parseInterval(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return { ok: true, seconds: INTERVAL.fallback, empty: true }
  if (!/^[0-9]+$/.test(trimmed)) return { ok: false, empty: false }
  const seconds = Number(trimmed)
  if (!Number.isSafeInteger(seconds) || seconds < INTERVAL.min || seconds > INTERVAL.max) {
    return { ok: false, empty: false }
  }
  return { ok: true, seconds, empty: false }
}

// ---- Supervision notice count ---------------------------------------------------------
// `superviseMaxNoticesPerChild` caps how many patrol notices one child may trigger; 0
// turns patrol off entirely. `superviseUnlimited` overrides the cap and keeps checking
// until the child stops, delivers, or ends. Both are volatile host config fields.

/** The stored notice count when it is a valid integer in range, else the default of 3. */
function patrolCountOf(value) {
  const raw = value?.[PATROL_COUNT.key]
  return typeof raw === 'number' &&
    Number.isInteger(raw) &&
    raw >= PATROL_COUNT.min &&
    raw <= PATROL_COUNT.max
    ? raw
    : PATROL_COUNT.fallback
}

/** Whether unlimited patrol is switched on. Only a literal `true` counts. */
function unlimitedOf(value) {
  return value?.[PATROL_COUNT.unlimitedKey] === true
}

/**
 * Parse a typed notice count. Trimmed text only: digits, no sign, no decimal point.
 * An empty field means "back to the default", which is written as 3.
 */
function parsePatrolCount(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return { ok: true, count: PATROL_COUNT.fallback, empty: true }
  if (!/^[0-9]+$/.test(trimmed)) return { ok: false, empty: false }
  const count = Number(trimmed)
  if (!Number.isSafeInteger(count) || count < PATROL_COUNT.min || count > PATROL_COUNT.max) {
    return { ok: false, empty: false }
  }
  return { ok: true, count, empty: false }
}

// ---- Supervision thinking summary ----------------------------------------------------
// `superviseReasoningSummaryEnabled` gates live thinking excerpts; the cap
// `superviseReasoningSummaryMaxTokens` counts worst-case tokens for the thinking excerpt only.

/** The stored token cap when it is a valid integer in range, else the default of 200. */
function reasoningSummaryMaxTokensOf(value) {
  const raw = value?.[REASONING_SUMMARY.key]
  return typeof raw === 'number' &&
    Number.isInteger(raw) &&
    raw >= REASONING_SUMMARY.min &&
    raw <= REASONING_SUMMARY.max
    ? raw
    : REASONING_SUMMARY.fallback
}

/** Whether live thinking summaries are switched on. Only a literal `true` counts. */
function reasoningSummaryEnabledOf(value) {
  return value?.[REASONING_SUMMARY.enabledKey] === true
}

/**
 * Parse a typed token cap. Trimmed text only: digits, no sign, no decimal point.
 * An empty field means "back to the default", which is written as 200.
 */
function parseReasoningSummaryMaxTokens(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return { ok: true, tokens: REASONING_SUMMARY.fallback, empty: true }
  if (!/^[0-9]+$/.test(trimmed)) return { ok: false, empty: false }
  const tokens = Number(trimmed)
  if (!Number.isSafeInteger(tokens) || tokens < REASONING_SUMMARY.min || tokens > REASONING_SUMMARY.max) {
    return { ok: false, empty: false }
  }
  return { ok: true, tokens, empty: false }
}

// ---- Allowed tools --------------------------------------------------------------------
// The base whitelist mirrors DEFAULT_ALLOWED_TOOLS in lib/tool-surface.js. ADR-0004's
// optional Team tools and default-blocked native tools mirror lib/gate.js.
// Prefer the read-only Remote catalog; older hosts publish volatile config fields.
// Neither source changes the shipped whitelist or grants additional permissions.
const DEFAULT_ALLOWED_TOOLS = [
  'delegate',
  'orchestrate',
  'delegate_status',
  'worktree_manage',
  'enter_worktree',
  'exit_worktree',
  'send_message',
  'interrupt_agent',
  'todo_write',
  'ask_user_question',
]
const COLLABORATION_TOOLS = ['read', 'glob', 'grep', 'write', 'edit', 'bash', 'pwsh', 'apply_patch']
const COLLABORATION_ALIASES = [
  'ops_inspect_local_file', 'ops_read_files', 'ops_glob', 'ops_grep', 'ops_write_file',
  'ops_edit_file', 'ops_bash', 'ops_pwsh', 'ops_apply_patch',
]
const NATIVE_TEAM_TOOLS = [
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
]
/** The whitelist key the panel reads and writes. */
const ALLOW_KEY = 'allowedTools'
/** The read-only config field the host publishes the live catalog into. */
const CATALOG_KEY = 'toolCatalog'

/** A string array config field, tolerating a missing or oddly shaped value. */
function namesOf(value, key) {
  const raw = value?.[key]
  return Array.isArray(raw) ? raw.filter((name) => typeof name === 'string' && name !== '') : []
}

/**
 * The live catalog the server half published: every tool the running host offers,
 * including the ones other plugins and MCP servers registered. Absent (or empty) on
 * an older host or before the first publish, which leaves the shipped list alone.
 */
function catalogOf(value) {
  return namesOf(value, CATALOG_KEY)
}

/**
 * The catalog to render. A settings write commits the profile's raw value into every
 * volatile field the Loader was handed (lib/catalog.js), so for the instant between
 * that commit and the plugin publishing the catalog again the panel would read an
 * empty list and drop back to its shipped-name fallback. An empty read is never a real
 * catalog, so the last non-empty one stands in for it.
 */
function catalogFor(value, remembered) {
  const live = catalogOf(value)
  return live.length > 0 ? live : remembered ?? []
}

function shippedToolsOf(catalog, collaborate = false) {
  const team = NATIVE_TEAM_TOOLS.filter((name) => catalog.includes(name))
  const extra = collaborate ? [...COLLABORATION_TOOLS, ...COLLABORATION_ALIASES.filter((name) => catalog.includes(name))] : []
  return [...DEFAULT_ALLOWED_TOOLS, ...extra, ...team]
}

/**
 * The base whitelist and registered Team support come first. Other catalog or profile
 * names are listed alphabetically, including native tools a profile can opt in to.
 */
function toolListOf(value, catalog = catalogOf(value)) {
  const listed = shippedToolsOf(catalog)
  const seen = new Set(listed)
  const extras = new Set()
  for (const name of catalog) {
    if (seen.has(name)) continue
    extras.add(name)
  }
  for (const name of namesOf(value, ALLOW_KEY)) {
    if (seen.has(name)) continue
    extras.add(name)
  }
  return [...listed, ...[...extras].sort((a, b) => a.localeCompare(b))]
}

/**
 * Mirrors the host's resolveEffectiveAllowedTools() for the settings catalog. An
 * explicit array replaces the defaults (`[]` included).
 */
function allowedSetOf(value, catalog = catalogOf(value)) {
  if (!Array.isArray(value?.[ALLOW_KEY])) {
    return new Set(shippedToolsOf(catalog, value?.mainAgentCollaborationEnabled === true))
  }
  return new Set(namesOf(value, ALLOW_KEY))
}

/** Case-insensitive substring match on the tool name; an empty query keeps every row. */
function filterTools(names, query) {
  const needle = String(query ?? '').trim().toLowerCase()
  if (needle === '') return names
  return names.filter((name) => name.toLowerCase().includes(needle))
}

/**
 * A set equal to the current defaults clears the override.
 */
function allowOps(checked, value, catalog = catalogOf(value)) {
  const next = new Set(checked)
  const list = [...next]
  const defaults = shippedToolsOf(catalog, value?.mainAgentCollaborationEnabled === true)
  const isDefault = list.length === defaults.length && defaults.every((name) => next.has(name))
  return [isDefault ? { op: 'unset', path: [ALLOW_KEY] } : { op: 'set', path: [ALLOW_KEY], value: list }]
}

/** Back to the shipped list: the key cleared, so the schema default applies again. */
function resetAllowOps() {
  return [{ op: 'unset', path: [ALLOW_KEY] }]
}
