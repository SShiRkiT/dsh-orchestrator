/**
 * The live tool catalog the Allowed Tools panel renders, and the candidate set the
 * gate hides from.
 *
 * A web client plugin cannot enumerate the Host's tools. The catalog is read through the
 * read-only `orchestratorSession.getToolCatalog` Remote: this module collects it from the
 * live registry, keeps an in-memory published snapshot with a monotonic revision, and
 * announces `settings/document-updated` when the content really changes. The client's
 * live reader already refreshes on that event and pulls the fresh snapshot from the Remote.
 *
 * The catalog is the whole registered tool set, not a subset: the panel needs every name
 * to offer a complete Allowed Tools checklist, and the gate needs the same names to work
 * out which ones the whitelist leaves out. It is read-only and recomputed from the live
 * registry on every `tools/change`, so a plugin or MCP tool that registers later shows up
 * without a restart.
 *
 * Nothing here reads or writes plugin config, and nothing here uses a volatile reference:
 * the catalog is runtime state, never a settings field. A real registration-owner map is
 * tracked natively and shared with `readCatalogSnapshot`.
 */

import { isDelegatedChild } from './gate.js'

/** Historic key name retained as a pure read-only marker; it is not a config field. */
export const CATALOG_KEY = 'toolCatalog'

/** Shared service marker for the active surface and its unfiltered catalog reader. */
export const SURFACE = Symbol.for('dsh-orchestrator.toolSurface')

/**
 * Every name one registry view knows. `knownNames` keeps the names a restriction
 * currently hides — a tool outside the whitelist must stay listable, otherwise the
 * panel could never offer it again — while `visible` adds the scope's own
 * registrations, which a restriction never masks.
 */
export function viewNames(view) {
  const names = new Set()
  if (view === undefined || view === null) return []
  for (const name of view.knownNames ?? []) names.add(name)
  const visible = view.visible
  if (visible !== undefined && visible !== null && typeof visible.keys === 'function') {
    for (const name of visible.keys()) names.add(name)
  }
  return [...names]
}

/** Sorted, de-duplicated union of every name the given views know. */
export function catalogOf(views) {
  const names = new Set()
  for (const view of views ?? []) {
    for (const name of viewNames(view)) {
      if (typeof name === 'string' && name !== '') names.add(name)
    }
  }
  return [...names].sort()
}

/**
 * The views that matter for the panel: the context-global one (every tool a plugin
 * registers at the top level, MCP tools included) plus each live root agent's, the only
 * place a preset tool or a scope-local tool such as the native `subagent` is visible.
 * One unreadable view never drops the others.
 *
 * DSH 0.3.0 has no `agents.roots()`: `agents.list()` returns every live agent —
 * delegated children included. A child's scope is not a main agent's surface, so the list
 * is filtered with `isDelegatedChild` (the same depth test the gate uses) to keep exactly
 * the roots. A registry that cannot be read at all contributes no scopes.
 * @param {object} ctx Host plugin context.
 * @param {(name: string, tool: object) => void} [observe] Inspect visible definitions during this read.
 * @returns {string[]} Sorted checklist names.
 */
export function collectCatalog(ctx, observe) {
  const views = []
  const collect = (tools, scope) => {
    // DSH 0.3.0-rc.1+ has no `tools.view(scope)`: read the unfiltered registrations
    // (or `getAll` when no registrations view exists) before the mask, plus names the
    // host knows but its own scope restrictions currently hide. A PTC root lists only
    // run_code.
    const service = tools?.[Symbol.for('cordis.original')] ?? tools
    const knownNames = service?.names?.(scope)?.known
    if (knownNames) views.push({ knownNames })
    const list = service?.[SURFACE]?.unfiltered?.(scope) ??
      service?.registrations?.getAll?.(scope) ?? service?.getAll?.(scope)
    if (Array.isArray(list)) {
      views.push({ knownNames: list.map((entry) => entry?.name) })
      if (observe) for (const tool of list) observe(tool?.name, tool)
    }
  }
  try { collect(ctx?.tools) } catch { /* The global root may not be mounted yet. */ }
  let roots = []
  try {
    const listed = ctx?.agents?.list?.() ?? []
    roots = Array.isArray(listed) ? listed.filter((agent) => !isDelegatedChild(agent)) : []
  } catch {
    roots = []
  }
  for (const agent of roots) {
    try {
      collect(agent?.ctx?.tools ?? ctx?.tools, agent)
    } catch {
      // A scope that is gone, or cannot be read, contributes nothing.
    }
  }
  return catalogOf(views)
}

// The loader imports options.name, which may also be a private file path or URL.
// Accept only a bare package specifier. Never inspect config or tool arguments.
function packageLabel(ctx) {
  try {
    const specifier = ctx?.fiber?.entry?.options?.name
    if (typeof specifier !== 'string' || specifier.length > 100) return
    return /^(?:@[a-z0-9][a-z0-9._-]*\/)?([a-z0-9][a-z0-9._-]{0,63})$/i.exec(specifier)?.[1]
  } catch { return undefined }
}

// Exact registration contracts in DSH 0.3.0-rc.1+ and verified plugins. Never infer ownership
// from a general tool prefix. Bash and PowerShell each have two providers.
const contracts = new Map(Object.entries({
  'dsh-unlag': ['unlag_refresh'],
  'dsh-free-search': [
    'free_search_test', 'platform_search', 'video_search', 'weather', 'advanced_search',
    'multi_search', 'research', 'cache_search', 'domain_search',
  ],
  // The registered web tools are independent of the selected search/fetch backend.
  'dsh-tool-web': ['web_fetch', 'web_search'],
  'dsh-tool-subagent-control': ['send_message', 'interrupt_agent', 'list_agents', 'wait_agent'],
  'dsh-tool-subagent': ['list_subagent_models'],
  'dsh-tool-agent-team': ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'],
  'dsh-tool-todo': ['todo_write'],
  'dsh-tool-ask-user': ['ask_user_question'],
  'dsh-tool-fs': ['read', 'write', 'apply_patch', 'edit', 'read_image'],
  'dsh-tool-fs-search': ['glob', 'grep'],
  'dsh-tool-jobs': ['job_output', 'job_list', 'job_kill'],
  'dsh-tool-terminal': ['terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list'],
  'dsh-terminal-panel': ['user_terminal_list', 'user_terminal_read'],
  'dsh-experimental-tool-worktree': ['enter_worktree', 'exit_worktree'],
  'dsh-tool-workspace-dependencies': ['load_workspace_dependencies'],
  'dsh-tool-present': ['present'],
  'dsh-tool-skill': ['skill'],
  // Official tool packages added in DSH 0.3.0-rc.1; these are their exact registered names.
  'dsh-tool-cordis': ['cordis_inspect'],
  'dsh-tool-document': ['document_render', 'document_convert', 'document_recalculate'],
  'dsh-tool-session-query': ['session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read'],
  'dsh-tool-session-control': ['session_send_message'],
  'dsh-tool-schedule': ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'],
  'dsh-tool-goal': ['get_goal', 'create_goal', 'update_goal'],
  'dsh-tool-ralph': ['ralph'],
  'dsh-tool-exec-host': ['list_host', 'change_host'],
  'dsh-tool-workflow': ['workflow'],
  'dsh-cua': ['cua_run_code'],
  'dsh-mcp-resources': ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'],
}).flatMap(([provider, names]) => names.map(name => [name, provider])))

function loadedPackages(ctx) {
  const packages = new Set()
  try {
    for (const runtime of ctx.registry.values()) {
      for (const fiber of runtime.fibers) {
        if (fiber.state === 2) packages.add(packageLabel({ fiber }))
      }
    }
  } catch { return new Set() }
  return packages
}

function fallbackProvider(name, packages, names) {
  if (contracts.has(name)) return contracts.get(name)
  if (name === 'pwsh' || name === 'bash') {
    const base = `dsh-tool-${name}`
    const matches = [base, `${base}-persistent`].filter(key => packages.has(key))
    return matches.length === 1 ? matches[0] : undefined
  }
  const mcp = /^mcp__([a-z0-9][-a-z0-9_]{0,62}?)__[a-z0-9][-a-z0-9_.]*$/i.exec(name)
  if (mcp) return `MCP:${mcp[1]}`
  const acp = ['compress', 'decompress', 'acp_status', 'acp_cache', 'search_context']
  if (acp.includes(name) && (packages.has('billion-context') || acp.every(key => names.has(key)))) {
    return 'billion-context'
  }
}

const ownerKey = Symbol.for('dsh-orchestrator.toolOwners')
const conflict = Symbol.for('dsh-orchestrator.toolOwnerConflict')

function registrationOwners(tools) {
  const target = tools?.[Symbol.for('cordis.original')] ?? tools
  if (!target) return new WeakMap()
  if (target[ownerKey] instanceof WeakMap) return target[ownerKey]
  const owners = new WeakMap()
  Object.defineProperty(target, ownerKey, { value: owners, configurable: true })
  return owners
}

function definitionProvider(tool, owners) {
  const seen = new Set()
  try {
    while (tool) {
      if (seen.has(tool) || seen.size >= 8) return conflict
      seen.add(tool)
      const provider = owners.get(tool) ?? packageLabel(tool.ctx)
      if (provider) return provider
      tool = tool.origin
    }
  } catch { return conflict }
}

// ToolsService retains the definition itself, not its registering fiber. Cordis
// supplies the caller on the method receiver only while register() runs.
function trackRegistrations(tools, owners) {
  const target = tools?.[Symbol.for('cordis.original')] ?? tools
  const register = target?.register
  if (typeof register !== 'function') return
  const descriptor = Object.getOwnPropertyDescriptor(target, 'register')
  if (descriptor && !('value' in descriptor)) return
  let active = true
  function tracked(tool, ...args) {
    const result = Reflect.apply(register, this, [tool, ...args])
    if (active) {
      try {
        const caller = this[Symbol.for('cordis.caller')] ?? (this !== target ? this.ctx : undefined)
        const provider = packageLabel(caller)
        if (provider) owners.set(tool, owners.has(tool) && owners.get(tool) !== provider ? conflict : provider)
      } catch { /* Optional provenance cannot affect a successful registration. */ }
    }
    return result
  }
  Object.defineProperty(target, 'register', {
    configurable: true, writable: true, ...descriptor, value: tracked,
  })
  return () => {
    active = false
    if (Object.getOwnPropertyDescriptor(target, 'register')?.value !== tracked) return
    if (descriptor) Object.defineProperty(target, 'register', descriptor)
    else delete target.register
  }
}

function readCatalog(ctx, owners, observe) {
  const providers = new Map()
  const names = collectCatalog(ctx, (name, tool) => {
    if (typeof observe === 'function') observe(name, tool)
    let provider = definitionProvider(tool, owners)
    // A single checklist row cannot distinguish conflicting scope owners.
    if (providers.has(name) && providers.get(name) !== provider) provider = conflict
    providers.set(name, provider)
  })
  const packages = loadedPackages(ctx)
  const known = new Set(names)
  const origins = []
  for (const name of names) {
    const provider = providers.get(name) ?? fallbackProvider(name, packages, known)
    if (typeof provider === 'string' && provider !== '' && provider !== conflict) {
      origins.push({ name, provider })
    }
  }
  origins.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return { names, origins }
}

/** The registration-owner map already attached to the tools service, if any. Never installs tracking. */
function existingOwners(tools) {
  try {
    const target = tools?.[Symbol.for('cordis.original')] ?? tools
    return target?.[ownerKey] instanceof WeakMap ? target[ownerKey] : new WeakMap()
  } catch {
    return new WeakMap()
  }
}

/**
 * Read the current host's tool catalog and known tool origins without touching config.
 *
 * This is the read-only view a Remote exposes directly: it needs no volatile field, never
 * writes config or emits a settings event, and never patches the registry's `register`.
 * An active publisher's registration-owner map is reused when present; otherwise origins
 * come from the definition chain and the built-in fallback contracts. `observe` receives
 * each visible definition during the same read, exactly as `collectCatalog` does.
 * @param {object} ctx Host plugin context.
 * @param {{ observe?: (name: string, tool: object) => void }} [options]
 * @returns {{ catalog: string[], origins: { name: string, provider: string }[] }}
 */
export function readCatalogSnapshot(ctx, { observe } = {}) {
  const { names, origins } = readCatalog(ctx, existingOwners(ctx?.tools), observe)
  return {
    catalog: [...names],
    origins: origins.map(({ name, provider }) => ({ name, provider })),
  }
}

function sameOrigins(left, right) {
  return Array.isArray(left) && left.length === right.length && right.every(({ name, provider }, index) =>
    left[index]?.name === name && left[index]?.provider === provider)
}

/** Report a failure without ever letting the report itself break the host. */
function warn(logger, message) {
  try {
    logger?.warn?.(message)
  } catch {
    // A logger must never break a refresh.
  }
}

/**
 * Keep the published catalog in step with the registry.
 *
 * `publish` reads the live views, compares the result with what is already published,
 * and — only on a real change of names or origins — updates the in-memory snapshot,
 * advances `revision` and `announced`, and emits `settings/document-updated` so open
 * clients pull the fresh snapshot through `getToolCatalog`. An unchanged read never
 * re-announces. `schedule` debounces a burst of `tools/change` events (a plugin load
 * registers dozens of tools) into one read, so neither a burst nor an unchanged set
 * produces more than one event. `dispose` drops a pending read and restores native
 * registration tracking, so a plugin reload leaves neither a timer nor a wrapper behind.
 *
 * The publisher never reads or writes plugin config: extra legacy options such as
 * `config` or `key` are simply ignored, and runtime catalogs are not settings fields.
 */
export function createCatalogPublisher({ ctx, debounceMs = 150, collect, logger = ctx?.logger }) {
  // Origins are a property of the live registry: track native registrations even though
  // there is no config field left to carry them.
  const nativeOrigins = typeof collect !== 'function'
  let owners = new WeakMap()
  let untrack
  if (nativeOrigins) {
    try {
      owners = registrationOwners(ctx?.tools)
      untrack = trackRegistrations(ctx?.tools, owners)
    } catch { /* Read-only service. */ }
  }
  const read = nativeOrigins ? () => readCatalog(ctx, owners) : () => ({
    names: typeof collect === 'function' ? collect() : collectCatalog(ctx), origins: [],
  })
  let published = []
  let publishedOrigins = []
  let revision = 0
  let announced = 0
  let timer
  let disposed = false

  /** The settings namespace of this plugin entry: the id the profile gives the entry. */
  const namespace = () => {
    const entry = ctx?.fiber?.entry
    const id = entry?.options?.id ?? entry?.id
    return typeof id === 'string' && id !== '' ? id : 'orchestrator'
  }

  const same = (left, right) =>
    left.length === right.length && left.every((name, index) => name === right[index])

  /**
   * Read the registry and refresh the in-memory snapshot. A change of names or origins
   * updates memory, advances `revision`, and announces `settings/document-updated` inside
   * a boundary that never lets a failing listener break the host. An unchanged read is
   * silent: no snapshot update, no revision bump, no duplicate announcement.
   */
  const publish = () => {
    if (disposed) return { changed: false, names: published }
    let names, origins
    try {
      const snapshot = read()
      names = snapshot.names
      origins = Array.isArray(snapshot.origins) ? snapshot.origins : []
    } catch (error) {
      warn(logger, `orchestrator: cannot read the tool catalog: ${error instanceof Error ? error.message : String(error)}`)
      return { changed: false, names: published }
    }
    // An empty read is a failed read, not an empty registry: keep the last catalog (or
    // nothing, which makes the panel fall back to its built-in copy).
    if (!Array.isArray(names) || names.length === 0) return { changed: false, names: published }
    const namesChanged = !same(published, names)
    const originsChanged = !sameOrigins(publishedOrigins, origins)
    const contentChanged = namesChanged || originsChanged
    if (!contentChanged) return { changed: false, names: published }
    published = names
    publishedOrigins = origins
    revision += 1
    announced += 1
    try {
      ctx?.emit?.('settings/document-updated', namespace(), announced)
    } catch (error) {
      warn(logger, `orchestrator: cannot announce the tool catalog: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { changed: true, names: published }
  }

  /** Debounce one refresh; a second call while one is pending costs nothing. */
  const schedule = () => {
    if (disposed || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      publish()
    }, debounceMs)
    if (typeof timer?.unref === 'function') timer.unref()
  }

  const dispose = () => {
    disposed = true
    untrack?.()
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  /** A defensive copy of the in-memory snapshot, independent of the published arrays. */
  const snapshot = () => ({
    catalog: [...published],
    origins: publishedOrigins.map((item) => ({ ...item })),
    revision,
  })

  return { publish, schedule, dispose, snapshot, published: () => published }
}
