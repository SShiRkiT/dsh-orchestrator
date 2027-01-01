/**
 * Filter the DSH registration source that native and PTC roots include.
 * Filtering only the selected root's getAll
 * would miss PTC bindings: that root declares just run_code.
 *
 * Complete, because `tools.restrict` only hides INHERITED (global) tools. A tool a plugin
 * registers in the agent's own scope — every `ops_*` tool, the native `subagent` — stays
 * visible unconditionally, and `restrict` throws `unknown global tool` for it.
 *
 * Quiet, because every `restrict`/dispose pair announces `tools/change`, and listeners
 * react by churning the table: `dsh-ops` clears the official `read`/`glob`/`grep` shadows
 * on that event and re-installs them from an async retry queue (25/100/400/1000 ms). A
 * request assembled inside that window saw the official tools, the next one saw them gone:
 * the table gained 3 and lost 3, the cached prompt prefix was rewritten twice, and the
 * conversation cache was lost with it.
 *
 * The wrapper reads the live whitelist (main agent) or a fixed deny list (delegated child)
 * at request time, so a panel write or a switch flip applies from the very next request
 * without a single event. It also shadows the official `read`/`glob`/`grep` as soon as
 * their `dsh-ops` replacement is registered — the state the async hide queue is heading to
 * — so the transient leak never reaches a request.
 */

import { DELEGATE_STATUS_TOOL_NAME, DELEGATE_TOOL, ORCHESTRATE_TOOL, WORKTREE_MANAGE_TOOL } from './api.js'
import { SURFACE, viewNames } from './catalog.js'
import { DISPATCH_MODE_TOOLS, isDelegatedChild, resolveEffectiveAllowedTools } from './gate.js'
import { resolveLocale } from './locale.js'
import { mainAgentRule, teamSharedGoalRule, toolGuidanceFor } from './rules.js'
import { describeDelegateStatus } from './delegate-status.js'
import { RUN_CODE_TOOL } from './run-code-guard.js'

export { COLLABORATION_TOOLS, NATIVE_TEAM_TOOLS, resolveEffectiveAllowedTools } from './gate.js'

/**
 * The shipped main-agent whitelist while dispatch mode is on. The Web client mirrors
 * this order. Delegation remains event-driven: use the completion notice, not `wait_agent`.
 */
export const DEFAULT_ALLOWED_TOOLS = [
  // Delegation, audit and worker control
  'delegate',
  'orchestrate',
  'delegate_status',
  'worktree_manage',
  'enter_worktree',
  'exit_worktree',
  'send_message',
  'interrupt_agent',
  // Planning and user clarification
  'todo_write',
  'ask_user_question',
]

/**
 * The official tool a `dsh-ops` replacement stands in for, used only when both are
 * registered. `bash`/`pwsh` are deliberately absent: whether `pwsh` is hidden is a user
 * setting (`hidePwsh`), not a rule, and the observed churn is limited to these three.
 */
export const OFFICIAL_SHADOW = Object.freeze([
  ['read', 'ops_inspect_local_file'],
  ['glob', 'ops_glob'],
  ['grep', 'ops_grep'],
])

// Cordis exports this as symbols.original. Use its global key without adding a dependency.
const CORDIS_ORIGINAL = Symbol.for('cordis.original')
const ROOT_ONLY_TOOLS = new Set([DELEGATE_STATUS_TOOL_NAME, 'worktree_manage'])
const CLOSED_PROJECTED_TOOLS = new Set([DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL])
const OPEN_PROJECTED_TOOLS = new Set([
  DELEGATE_TOOL,
  ORCHESTRATE_TOOL,
  DELEGATE_STATUS_TOOL_NAME,
  WORKTREE_MANAGE_TOOL,
])

/** A name a definition carries, or `''` for a shape this wrapper does not understand. */
function nameOf(definition) {
  const name = definition?.name
  return typeof name === 'string' ? name : ''
}

/**
 * Install a scope-aware filter without replacing the host's selected root.
 *
 * `allowed` is the live Allowed Tools whitelist (a plain array is accepted too), `enabled`
 * is the dispatch switch and `workerDeny` the names a delegated child must not see.
 * `delegate_status` and `worktree_manage` are root-only in either mode, including with a
 * custom deny list.
 * `isNativeTeamEnabled(scope)` reads the host's root mode for guidance only.
 * The call returns a disposer that restores
 * the original methods; a second install on the same
 * service hands back the first disposer instead of stacking wrappers.
 * @param {object} [options]
 * @param {(subject: object) => object} [options.resolveSessionConfig] Live dispatch policy.
 * @param {boolean} [options.inlineRootRules] Use one visible tool only when the host lacks prompt channels.
 * @param {(subject: object) => boolean} [options.delegateInheritContextEnabled]
 * Read the current session's opt-in for delegate descriptions only.
 * @param {(options: object) => string} [options.describeWorktreeManage] Dynamic worktree_manage description builder.
 * @param {(name: string, locale: 'zh' | 'en') => object | undefined} [options.parametersFor] Dynamic parameter schema builder.
 * @param {((subject: object) => 'zh' | 'en') | 'zh' | 'en'} [options.locale] Active or turn-frozen locale resolver.
 */
export function installToolSurface({
  tools,
  allowed,
  describeDelegate,
  describeOrchestrate,
  describeWorktreeManage,
  parametersFor,
  resolveSessionConfig,
  inlineRootRules = true,
  delegateInheritContextEnabled,
  isNativeTeamEnabled = () => false,
  enabled = () => true,
  locale,
  workerDeny = [DELEGATE_TOOL, ORCHESTRATE_TOOL],
  disabledDeny = DISPATCH_MODE_TOOLS,
  shadow = OFFICIAL_SHADOW,
} = {}) {
  // Cordis returns a new method proxy on every ordinary get. Patch the actual service so
  // neither the saved method nor the ownership check depends on the caller's context proxy.
  const target = tools?.[CORDIS_ORIGINAL] ?? tools
  if (target === undefined || target === null) return () => {}
  const installed = target[SURFACE]
  if (installed !== undefined) return installed.dispose

  const source = typeof target.registrations?.getAll === 'function' ? target.registrations : target
  const original = source.getAll
  if (typeof original !== 'function') return () => {}
  // ToolStep.declares checks reference equality. Keep one projection per scope
  // and original definition; replacing a registration must invalidate that identity.
  const projections = new WeakMap()
  const liveAllowed = typeof allowed === 'function' ? allowed : () => allowed
  const liveLocale = typeof locale === 'function' ? locale : () => resolveLocale(locale)
  const deny = new Set([...ROOT_ONLY_TOOLS, ...(workerDeny ?? [])])
  const offDeny = new Set(disabledDeny ?? [])
  const pairs = (shadow ?? []).filter((entry) => Array.isArray(entry) && entry.length === 2)

  /**
   * The names this request already carries, plus whatever the scope's registry view knows.
   * The list matters as much as the view: a replacement registered for this very request is
   * in the list even when the view is unreadable.
   */
  const presentNames = (service, scope, list) => {
    const present = new Set()
    for (const definition of list) {
      const name = nameOf(definition)
      if (name !== '') present.add(name)
    }
    try {
      const view = typeof service?.view === 'function' ? service.view(scope) : undefined
      for (const name of viewNames(view)) present.add(name)
    } catch {
      // An unreadable view leaves the list's own names; the filter still applies.
    }
    return present
  }

  /** Official names whose replacement is registered: hide them whatever the queue says. */
  const shadowedOf = (present) => {
    const hidden = new Set()
    for (const [official, replacement] of pairs) {
      if (present.has(replacement)) hidden.add(official)
    }
    return hidden
  }

  const mainSurface = (list, present, scope) => {
    // The plugin entry supplies the shipped defaults via `allowed`; omitted values share the gate's empty base.
    const allowedForScope = resolveEffectiveAllowedTools(liveAllowed(scope))
    const allow = new Set(allowedForScope)
    const shadowed = shadowedOf(present)
    const visible = list.filter((definition) => {
      const name = nameOf(definition)
      if (name === '') return true
      // `run_code` is the PTC transport: delegate/orchestrate are SDK functions inside it,
      // so dropping it would leave a PTC session with no way to delegate at all. A host in
      // native mode never lists it, and the argument guard still covers the escapes.
      if (name === RUN_CODE_TOOL) return true
      return allow.has(name) && !shadowed.has(name)
    })
    if (!visible.some((definition) => OPEN_PROJECTED_TOOLS.has(nameOf(definition)))) return visible
    const visibleNames = new Set(visible.map(nameOf))
    // A registered tool is not necessarily admitted to this step. Use the filtered list,
    // not the catalog. Emit the guidance once, even when both dispatch tools are present.
    const teamGuideTool = visibleNames.has('team_task_create') && isNativeTeamEnabled(scope)
      ? (visibleNames.has(DELEGATE_TOOL) ? DELEGATE_TOOL : ORCHESTRATE_TOOL)
      : undefined
    // Hosts without either prompt channel need one carrier, including status-only roots.
    const ruleTool = inlineRootRules && [DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME]
      .find((name) => visibleNames.has(name))
    const policy = resolveSessionConfig?.(scope)
    const loc = resolveLocale(liveLocale(scope))
    return visible.map((definition) => {
      const name = nameOf(definition)
      const batch = name === ORCHESTRATE_TOOL
      const status = name === DELEGATE_STATUS_TOOL_NAME && policy !== undefined
      const statusTool = name === DELEGATE_STATUS_TOOL_NAME
      const worktreeTool = name === WORKTREE_MANAGE_TOOL
      if (!batch && !statusTool && !worktreeTool && name !== DELEGATE_TOOL) return definition
      const describe = batch ? describeOrchestrate : (worktreeTool ? describeWorktreeManage : describeDelegate)
      const parameters = parametersFor?.(name, loc) ?? definition.parametersFor?.(loc) ?? definition.parameters
      const hasGuidance = 'guidance' in definition
      const guidance = hasGuidance
        ? (definition.guidanceFor?.(loc) ?? toolGuidanceFor(name, loc) ?? definition.guidance)
        : undefined
      const guidanceUnchanged = !hasGuidance || guidance === definition.guidance || guidance?.text === definition.guidance?.text
      if (!policy && !describe && !statusTool && !worktreeTool && name !== teamGuideTool &&
        parameters === definition.parameters && guidanceUnchanged) {
        return definition
      }
      const options = {
        enabled: true,
        ...(locale !== undefined ? { locale: loc } : {}),
        ...(policy && {
          mainAgentCollaborationEnabled: policy.mainAgentCollaborationEnabled,
          childReusePolicy: policy.childReusePolicy,
        }),
        ...(!batch && !statusTool && !worktreeTool && { delegateInheritContextEnabled:
          (delegateInheritContextEnabled?.(scope) ?? policy?.delegateInheritContextEnabled) === true }),
      }
      let description = status
        ? describeDelegateStatus(options)
        : statusTool
          ? (definition.describeFor?.(options) ?? (locale !== undefined ? describeDelegateStatus(options) : definition.description))
        : (worktreeTool
            ? (describeWorktreeManage ? describeWorktreeManage(options) : (definition.describeFor?.(options) ?? definition.description))
            : (describe?.(allowedForScope, options) ?? definition.description))
      if (name === ruleTool) description = mainAgentRule(allowedForScope, options) + description
      if (name === teamGuideTool) description = `${description} ${teamSharedGoalRule(loc)}`
      if (worktreeTool && loc === 'zh' && description === definition.description && parameters === definition.parameters && guidanceUnchanged) {
        return definition
      }
      let cache
      if (typeof scope === 'object') {
        cache = projections.get(scope)
        if (!cache) projections.set(scope, cache = new WeakMap())
        const previous = cache.get(definition)
        if (previous && previous.description === description && previous.parameters === parameters &&
          previous.guidance === guidance) return previous.tool
      }
      const tool = Object.defineProperties(Object.create(Object.getPrototypeOf(definition)), {
        ...Object.getOwnPropertyDescriptors(definition),
        description: { value: description, enumerable: true, configurable: true },
        parameters: { value: parameters, enumerable: true, configurable: true },
        ...(hasGuidance ? { guidance: { value: guidance, enumerable: true, configurable: true } } : {}),
      })
      cache?.set(definition, { description, parameters, guidance, tool })
      return tool
    })
  }

  /** Keep always-on root tools (`delegate_status`, `worktree_manage`) localized while dispatch is off. */
  const projectClosedRoot = (list, scope) => {
    if (!list.some((definition) => CLOSED_PROJECTED_TOOLS.has(nameOf(definition)))) return list
    const loc = resolveLocale(liveLocale(scope))
    const policy = resolveSessionConfig?.(scope)
    let changed = false
    const mapped = list.map((definition) => {
      const name = nameOf(definition)
      const statusTool = name === DELEGATE_STATUS_TOOL_NAME
      const worktreeTool = name === WORKTREE_MANAGE_TOOL
      if (!statusTool && !worktreeTool) return definition
      const options = {
        enabled: false,
        locale: loc,
        ...(policy && {
          mainAgentCollaborationEnabled: policy.mainAgentCollaborationEnabled,
          childReusePolicy: policy.childReusePolicy,
        }),
      }
      const description = statusTool
        ? (policy !== undefined ? describeDelegateStatus(options) : (definition.describeFor?.(options) ?? (locale !== undefined ? describeDelegateStatus(options) : definition.description)))
        : (describeWorktreeManage ? describeWorktreeManage(options) : (definition.describeFor?.(options) ?? definition.description))
      const parameters = parametersFor?.(name, loc) ?? definition.parametersFor?.(loc) ?? definition.parameters
      const hasGuidance = 'guidance' in definition
      const guidance = hasGuidance
        ? (definition.guidanceFor?.(loc) ?? toolGuidanceFor(name, loc) ?? definition.guidance)
        : undefined
      const guidanceUnchanged = !hasGuidance || guidance === definition.guidance || guidance?.text === definition.guidance?.text
      if (description === definition.description && parameters === definition.parameters && guidanceUnchanged) {
        return definition
      }
      changed = true
      let cache
      if (typeof scope === 'object') {
        cache = projections.get(scope)
        if (!cache) projections.set(scope, cache = new WeakMap())
        const previous = cache.get(definition)
        if (previous && previous.description === description && previous.parameters === parameters &&
          previous.guidance === guidance) return previous.tool
      }
      const tool = Object.defineProperties(Object.create(Object.getPrototypeOf(definition)), {
        ...Object.getOwnPropertyDescriptors(definition),
        description: { value: description, enumerable: true, configurable: true },
        parameters: { value: parameters, enumerable: true, configurable: true },
        ...(hasGuidance ? { guidance: { value: guidance, enumerable: true, configurable: true } } : {}),
      })
      cache?.set(definition, { description, parameters, guidance, tool })
      return tool
    })
    return changed ? mapped : list
  }

  const workerSurface = (list, present) => {
    const shadowed = shadowedOf(present)
    return list.filter((definition) => {
      const name = nameOf(definition)
      if (name === '') return true
      return !deny.has(name) && !shadowed.has(name)
    })
  }

  const filter = (service, scope, list) => {
    if (!Array.isArray(list)) return list
    // The context-global view feeds the Allowed Tools panel: it must stay complete.
    if (scope === undefined || scope === null) return list
    const delegated = isDelegatedChild(scope)
    if (!enabled(scope)) {
      const filtered = (!delegated && offDeny.size === 0) ? list : list.filter((definition) => {
        const name = nameOf(definition)
        if (name === '') return true
        return !offDeny.has(name) && !(delegated && ROOT_ONLY_TOOLS.has(name))
      })
      return delegated ? filtered : projectClosedRoot(filtered, scope)
    }
    const present = presentNames(service, scope, list)
    return delegated ? workerSurface(list, present) : mainSurface(list, present, scope)
  }

  let disposed = false
  const restore = []
  const wrap = (owner, key, method) => {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key)
    Object.defineProperty(owner, key, {
      value: method,
      configurable: descriptor?.configurable ?? true,
      enumerable: descriptor?.enumerable ?? true,
      writable: descriptor?.writable ?? true,
    })
    restore.push(() => {
      // A third party may still call this wrapper. Leave its outer method intact.
      if (Object.getOwnPropertyDescriptor(owner, key)?.value !== method) return
      if (descriptor === undefined) delete owner[key]
      else Object.defineProperty(owner, key, descriptor)
    })
  }
  const dispose = () => {
    if (disposed) return
    disposed = true
    try {
      for (const undo of restore.reverse()) undo()
    } finally {
      if (target[SURFACE]?.dispose === dispose) delete target[SURFACE]
    }
  }
  const unfiltered = (scope) => original.call(source, scope)
  try {
    wrap(source, 'getAll', function (scope, ...args) {
      const receiver = this ?? source
      const list = original.call(receiver, scope, ...args)
      return disposed ? list : filter(receiver, scope, list)
    })

    // DSH 0.4.0 renamed `ToolsService.registered` to `ToolsService.getRegistration`
    // (keep `registered` as fallback for legacy harnesses). `target.registrations` is
    // the scope-wide declaration source roots include; the raw registration lookup is
    // what `guidanceText()` compares against the tool object it registered, while
    // `registrations.get` feeds `ToolStep.declares` and PTC `binding()`.
    // Keep those two answers separate: visibility-only for raw lookup, projection for
    // `registrations.get`. Never call getAll (or a root lookup) from inside raw lookup.
    const rawLookupKey = source !== target
      ? (typeof target.getRegistration === 'function'
        ? 'getRegistration'
        : (typeof target.registered === 'function' ? 'registered' : undefined))
      : undefined
    if (rawLookupKey !== undefined) {
      const owner = target
      const lookup = target[rawLookupKey]
      const viewHas = (scope, name) => {
        try {
          const view = typeof source?.view === 'function' ? source.view(scope) : undefined
          return viewNames(view).includes(name)
        } catch {
          return false
        }
      }
      /** O(1) shadow test through the original, unwrapped lookup; never through getAll. */
      const shadowedByLookup = (name, scope) => {
        for (const [official, replacement] of pairs) {
          if (official !== name) continue
          if (lookup.call(owner, replacement, scope) !== undefined) return true
          if (viewHas(scope, replacement)) return true
        }
        return false
      }
      /** Pure name visibility; never clones, never reads a list. */
      const visibleName = (name, scope) => {
        // Unnamed registrations pass through the list filter untouched; keep that answer here too.
        if (typeof name !== 'string' || name === '') return true
        const delegated = isDelegatedChild(scope)
        if (!enabled(scope)) {
          if (offDeny.has(name)) return false
          if (delegated && ROOT_ONLY_TOOLS.has(name)) return false
          return true
        }
        if (delegated) {
          if (deny.has(name)) return false
        } else if (name === RUN_CODE_TOOL) {
          // Same PTC transport exception as mainSurface, taken before the shadow check.
          return true
        } else {
          const allowedForScope = resolveEffectiveAllowedTools(liveAllowed(scope))
          if (!allowedForScope.includes(name)) return false
        }
        return !shadowedByLookup(name, scope)
      }
      const rawLookup = function (name, scope) {
        const tool = lookup.call(this ?? owner, name, scope)
        if (disposed || scope == null || !tool) return tool
        return visibleName(name, scope) ? tool : undefined
      }
      wrap(owner, rawLookupKey, rawLookup)

      /** Project through the same per-scope cache `getAll` uses, so identity matches. */
      const project = (name, scope) => {
        const projected = filter(source, scope, unfiltered(scope))
        return Array.isArray(projected) ? projected.find((entry) => nameOf(entry) === name) : undefined
      }
      if (typeof source.get === 'function') {
        const originalGet = source.get
        wrap(source, 'get', function (name, scope) {
          if (disposed || scope == null) return originalGet.call(this ?? source, name, scope)
          if (!visibleName(name, scope)) return undefined
          // Delegate to the inner registrations.get chain (O(1)) so other plugins wrapping
          // `registrations.get` (e.g. shell replacement adapters) stay intact; only project
          // orchestrator-owned tools that need declaration-side rewrites.
          const visible = originalGet.call(this ?? source, name, scope)
          if (!visible) return undefined
          if (typeof name !== 'string' || name === '' || isDelegatedChild(scope)) return visible
          if (!enabled(scope)) {
            return CLOSED_PROJECTED_TOOLS.has(name) ? projectClosedRoot([visible], scope)[0] : visible
          }
          return OPEN_PROJECTED_TOOLS.has(name) ? project(name, scope) : visible
        })
      }
    } else if (typeof target.get === 'function') {
      // Lightweight `{ getAll, get }` registries without a `registered` seam. The lookup
      // still needs the full projection context for description-bearing tools, and the
      // shared cache guarantees `get(name, scope) === getAll(scope).find(name)`.
      const lookup = target.get
      wrap(target, 'get', function (name, scope) {
        const tool = lookup.call(this ?? target, name, scope)
        if (disposed || scope == null || !tool) return tool
        if (!enabled(scope) && typeof name === 'string' && name !== '') {
          if (offDeny.has(name)) return undefined
          if (isDelegatedChild(scope)) return ROOT_ONLY_TOOLS.has(name) ? undefined : tool
          return CLOSED_PROJECTED_TOOLS.has(name) ? projectClosedRoot([tool], scope)[0] : tool
        }
        const projected = filter(target, scope, unfiltered(scope))
        if (Array.isArray(projected)) {
          const found = projected.find((entry) => nameOf(entry) === name)
          if (found !== undefined) return found
        }
        // A get-only entry outside getAll's list keeps single-item visibility behavior.
        const single = filter(target, scope, [tool])
        return Array.isArray(single) ? single.find((entry) => nameOf(entry) === name) : single
      })
    }
    target[SURFACE] = { dispose, unfiltered }
  } catch (error) {
    dispose()
    throw error
  }
  return dispose
}
