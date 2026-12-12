/**
 * The live tool catalog the Allowed Tools panel renders, and the candidate set the
 * gate hides from.
 *
 * A web client plugin cannot enumerate the Host's tools: the session remote exposes
 * session/model/skill methods only, and `configForms` exposes this plugin's own config.
 * The catalog therefore travels through that config: a volatile field the Host serves
 * through `settings.describe()` and every open web client mirrors. The plugin commits it
 * in memory — the same reference protocol the Loader uses for a volatile write — and then
 * announces `settings/document-updated`, the event the client-side settings mirror already
 * refreshes on.
 *
 * The catalog is the whole registered tool set, not a subset: the panel needs every name
 * to offer a complete Allowed Tools checklist, and the gate needs the same names to work
 * out which ones the whitelist leaves out. It is read-only and recomputed from the live
 * registry on every `tools/change`, so a plugin or MCP tool that registers later shows up
 * without a restart.
 *
 * Nothing here reaches the profile file: a settings edit writes only the paths it names,
 * and the panel only ever names `allowedTools`. Because the commit does not go through the
 * Loader, it also never emits `loader/volatile-update`, so refreshing the catalog cannot
 * reinstall every main agent's mask.
 */

import { isDelegatedChild } from './gate.js'

/** The config field that carries the catalog. */
export const CATALOG_KEY = 'toolCatalog'

/** Shared service marker for the active surface and its unfiltered catalog reader. */
export const SURFACE = Symbol.for('dsh-orchestrator.toolSurface')

/** The shared reference protocol a schemastery `.volatile()` field implements. */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** Whether a config field is a live volatile reference this plugin may commit. */
export function isVolatileRef(value) {
  if (typeof value !== 'object' || value === null) return false
  return typeof value.get === 'function' && typeof value[VOLATILE_WRITE] === 'function'
}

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
 * DSH `>= 0.2.2-rc.2` replaced `agents.roots()` with `agents.list()`, which returns every
 * live agent — delegated children included. A child's scope is not a main agent's surface,
 * so the list is filtered with `isDelegatedChild` (the same depth test the gate uses) to
 * keep exactly the roots. A registry that cannot be read at all contributes no scopes.
 * @param {object} ctx Host plugin context.
 * @param {(name: string, tool: object) => void} [observe] Inspect visible definitions during this read.
 * @returns {string[]} Sorted checklist names.
 */
export function collectCatalog(ctx, observe) {
  const views = []
  const collect = (tools, scope) => {
    if (typeof tools?.view === 'function') {
      const view = tools.view(scope)
      views.push(view)
      if (observe) for (const [name, tool] of view?.visible ?? []) observe(name, tool)
      return
    }
    // A PTC root lists only run_code. Read the registrations before the mask,
    // plus names the host knows but its own scope restrictions currently hide.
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

// Exact registration contracts in DSH 0.3.0-alpha.1 and verified plugins. Never infer ownership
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

function readCatalog(ctx, owners) {
  const providers = new Map()
  const names = collectCatalog(ctx, (name, tool) => {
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
    if (provider && provider !== conflict) origins.push({ name, provider })
  }
  return { names, origins }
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
 * and — only on a real change — commits the new snapshot and announces it. `schedule`
 * debounces a burst of `tools/change` events (a plugin load registers dozens of tools)
 * into one read, so neither a burst nor an unchanged set produces more than one event.
 * `dispose` drops a pending read, so a plugin reload leaves no timer behind.
 *
 * A host whose config field is not writable (an older host, a stand-in in a unit test) is
 * reported once and otherwise ignored: the panel then keeps its built-in fallback.
 */
export function createCatalogPublisher({ ctx, config, key = CATALOG_KEY, debounceMs = 150, collect, logger = ctx?.logger }) {
  const ref = config?.[key]
  const writable = isVolatileRef(ref)
  const originRef = config?.toolOrigins
  let owners = new WeakMap()
  const withOrigins = writable && isVolatileRef(originRef) && typeof collect !== 'function'
  let untrack
  if (withOrigins) {
    try {
      owners = registrationOwners(ctx?.tools)
      untrack = trackRegistrations(ctx?.tools, owners)
    } catch { /* Read-only service. */ }
  }
  const read = withOrigins ? () => readCatalog(ctx, owners) : () => ({
    names: typeof collect === 'function' ? collect() : collectCatalog(ctx), origins: [],
  })
  let published = []
  let publishedOrigins = []
  let announced = 0
  let timer
  let disposed = false
  let warned = false

  /** The settings namespace of this plugin entry: the id the profile gives the entry. */
  const namespace = () => {
    const entry = ctx?.fiber?.entry
    const id = entry?.options?.id ?? entry?.id
    return typeof id === 'string' && id !== '' ? id : 'orchestrator'
  }

  const same = (left, right) =>
    left.length === right.length && left.every((name, index) => name === right[index])

  /** Whether the committed reference still holds the catalog (it may have been reset). */
  const refHolds = (names) => {
    try {
      const current = ref.get()
      return Array.isArray(current) && same(current, names)
    } catch {
      return false
    }
  }

  /**
   * Read the registry and publish the catalog. A change of content is committed and
   * announced; an unchanged catalog only re-commits the value when a settings write
   * reset the reference (the Loader commits the profile's raw value into every volatile
   * field it was handed), because the panel would otherwise fall back to its built-in
   * copy after every checkbox click.
   */
  const publish = () => {
    if (disposed) return { changed: false, names: published }
    let names, origins
    try {
      const snapshot = read()
      names = snapshot.names
      origins = snapshot.origins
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
    const writeNames = namesChanged || (writable && !refHolds(names))
    let writeOrigins = originsChanged
    if (withOrigins && !writeOrigins) {
      try { writeOrigins = !sameOrigins(originRef.get(), origins) } catch { /* Optional field. */ }
    }
    if (!writeNames && !writeOrigins) return { changed: false, names: published }
    if (!writable) {
      // A host whose field is a plain value cannot be served; report it once and stop.
      published = names
      if (!warned) {
        warned = true
        warn(logger, 'orchestrator: the tool catalog is not publishable: the config field is not a volatile reference')
      }
      return { changed: contentChanged, names: published }
    }
    published = names
    try {
      if (writeNames) ref[VOLATILE_WRITE](names)
    } catch (error) {
      warn(logger, `orchestrator: cannot publish the tool catalog: ${error instanceof Error ? error.message : String(error)}`)
      return { changed: false, names: published }
    }
    if (writeOrigins) {
      try {
        originRef[VOLATILE_WRITE](origins)
        publishedOrigins = origins
      } catch {
        if (!writeNames) return { changed: false, names: published }
      }
    }
    announced += 1
    try {
      ctx?.emit?.('settings/document-updated', namespace(), announced)
    } catch (error) {
      warn(logger, `orchestrator: cannot announce the tool catalog: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { changed: contentChanged, names }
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

  return { publish, schedule, dispose, published: () => published, writable }
}
