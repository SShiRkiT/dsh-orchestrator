/**
 * Filter the DSH 0.3.0 registration source that native and PTC roots include.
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

import { DELEGATE_STATUS_TOOL_NAME, DELEGATE_TOOL, ORCHESTRATE_TOOL } from './api.js'
import { SURFACE, viewNames } from './catalog.js'
import { DISPATCH_MODE_TOOLS, isDelegatedChild, resolveEffectiveAllowedTools } from './gate.js'
import { dispatchWriteParameters } from './delegate.js'
import { TEAM_SHARED_GOAL_RULE, dispatchRule, mainAgentRule } from './rules.js'
import { describeDelegateStatus } from './delegate-status.js'
import { RUN_CODE_TOOL } from './run-code-guard.js'

export { COLLABORATION_TOOLS, DEFAULT_BLOCKED_NATIVE_TOOLS, NATIVE_TEAM_TOOLS, resolveEffectiveAllowedTools } from './gate.js'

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

/** Keep both author specs and the host's compiled JSON Schema consistent. */
function hideReadOnly(parameters, batch) {
  const properties = parameters?.properties ?? parameters
  if (!properties || !Object.hasOwn(properties, 'readOnly')) return parameters
  const { readOnly: _hidden, ...visible } = properties
  const schema = dispatchWriteParameters({ batch, readOnlyEnabled: false })
  for (const name of ['writeScope', 'isolation']) {
    if (visible[name]) visible[name] = { ...visible[name], description: schema[name].description }
  }
  return parameters.properties ? { ...parameters, properties: visible } : visible
}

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
 * `allowAgentTeam` gates Team tools for the main agent, and `isNativeTeamEnabled(scope)`
 * reads the host's root mode for guidance only. The call returns a disposer that restores
 * the original methods; a second install on the same
 * service hands back the first disposer instead of stacking wrappers.
 * @param {object} [options]
 * @param {(subject: object) => object} [options.resolveSessionConfig] Live dispatch policy.
 * @param {(subject: object) => boolean} [options.delegateInheritContextEnabled]
 * Read the current session's opt-in for delegate descriptions only.
 * @param {(scope: object) => Iterable<string> | string | null | undefined} [options.extraDeny]
 * Optional per-scope extra tool names to hide (e.g. a closing-report turn forbidding polling
 * and re-dispatch). Defaults to no extra names, leaving the surface unchanged.
 * @param {(scope: object) => ({ running: number | null, limit: number, available: number | null } | null | undefined)} [options.resolveCapacity]
 * Optional live subagent concurrency reading for the main agent's dispatch descriptions.
 * Nullish, malformed or throwing reads leave the legacy description unchanged.
 */
export function installToolSurface({
  tools,
  allowed,
  describeDelegate,
  describeOrchestrate,
  resolveSessionConfig,
  readOnlyEnabled,
  delegateInheritContextEnabled,
  resolveCapacity,
  allowAgentTeam = true,
  isNativeTeamEnabled = () => false,
  enabled = () => true,
  workerDeny = [DELEGATE_TOOL, ORCHESTRATE_TOOL],
  disabledDeny = DISPATCH_MODE_TOOLS,
  shadow = OFFICIAL_SHADOW,
  extraDeny,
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
  const liveAllowAgentTeam = typeof allowAgentTeam === 'function' ? allowAgentTeam : () => allowAgentTeam
  const deny = new Set([...ROOT_ONLY_TOOLS, ...(workerDeny ?? [])])
  const offDeny = new Set(disabledDeny ?? [])
  const pairs = (shadow ?? []).filter((entry) => Array.isArray(entry) && entry.length === 2)
  const NO_EXTRA = new Set()

  /**
   * Extra names denied for this scope. A string is one name; any other iterable is
   * expanded once per surface pass. An unreadable or throwing hook denies nothing rather
   * than breaking a model request.
   */
  const extraNamesFor = (scope) => {
    if (typeof extraDeny !== 'function') return NO_EXTRA
    try {
      const value = extraDeny(scope)
      if (value === undefined || value === null) return NO_EXTRA
      if (typeof value === 'string') return new Set([value])
      return new Set(value)
    } catch {
      return NO_EXTRA
    }
  }

  /**
   * Read one live concurrency reading for a main-agent scope. Missing, nullish, malformed
   * or throwing sources all degrade to no reading, so the legacy description is unchanged.
   */
  const capacityFor = (scope) => {
    if (typeof resolveCapacity !== 'function') return undefined
    try {
      const capacity = resolveCapacity(scope)
      return capacity !== null && typeof capacity === 'object' && !Array.isArray(capacity)
        ? capacity
        : undefined
    } catch {
      return undefined
    }
  }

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

  const mainSurface = (list, present, scope, extra) => {
    // The plugin entry supplies the shipped defaults via `allowed`; omitted values share the gate's empty base.
    const allowedForScope = resolveEffectiveAllowedTools(liveAllowed(scope), { allowAgentTeam: liveAllowAgentTeam() })
    const allow = new Set(allowedForScope)
    const shadowed = shadowedOf(present)
    const visible = list.filter((definition) => {
      const name = nameOf(definition)
      if (name === '') return true
      if (extra.has(name)) return false
      // `run_code` is the PTC transport: delegate/orchestrate are SDK functions inside it,
      // so dropping it would leave a PTC session with no way to delegate at all. A host in
      // native mode never lists it, and the argument guard still covers the escapes.
      if (name === RUN_CODE_TOOL) return true
      return allow.has(name) && !shadowed.has(name)
    })
    const visibleNames = new Set(visible.map(nameOf))
    // A registered tool is not necessarily admitted to this step. Use the filtered list,
    // not the catalog. Emit the guidance once, even when both dispatch tools are present.
    const teamGuideTool = visibleNames.has('team_task_create') && isNativeTeamEnabled(scope)
      ? (visibleNames.has(DELEGATE_TOOL) ? DELEGATE_TOOL : ORCHESTRATE_TOOL)
      : undefined
    const policy = resolveSessionConfig?.(scope)
    const allowReadOnly = policy?.readOnlyEnabled ?? readOnlyEnabled?.(scope)
    const capacity = capacityFor(scope)
    return visible.map((definition) => {
      const name = nameOf(definition)
      const batch = name === ORCHESTRATE_TOOL
      const status = name === DELEGATE_STATUS_TOOL_NAME && policy !== undefined
      if (!batch && !status && name !== DELEGATE_TOOL) return definition
      const describe = batch ? describeOrchestrate : describeDelegate
      if (!policy && !describe && name !== teamGuideTool && allowReadOnly !== false) return definition
      const options = {
        enabled: true,
        readOnlyEnabled: allowReadOnly,
        ...(capacity !== undefined && { capacity }),
        ...(policy && {
          mainAgentCollaborationEnabled: policy.mainAgentCollaborationEnabled,
          childReusePolicy: policy.childReusePolicy,
          childIdleTimeoutMinutes: policy.childIdleTimeoutMinutes,
        }),
        ...(!batch && !status && { delegateInheritContextEnabled:
          (delegateInheritContextEnabled?.(scope) ?? policy?.delegateInheritContextEnabled) === true }),
      }
      let description = status ? describeDelegateStatus(options) : describe?.(allowedForScope, options) ?? definition.description
      if (batch && (describe || policy) && !visibleNames.has(DELEGATE_TOOL)) {
        description = mainAgentRule(allowedForScope, options) + description
      } else if (policy && !status && (batch || !describe)) {
        description = dispatchRule(options) + description
      }
      if (name === teamGuideTool) description = `${description} ${TEAM_SHARED_GOAL_RULE}`
      let cache
      if (typeof scope === 'object') {
        cache = projections.get(scope)
        if (!cache) projections.set(scope, cache = new WeakMap())
        const previous = cache.get(definition)
        if (previous && previous.description === description && previous.allowReadOnly === allowReadOnly &&
          previous.parameters === definition.parameters) return previous.tool
      }
      const parameters = !status && allowReadOnly === false ? hideReadOnly(definition.parameters, batch) : definition.parameters
      const tool = Object.defineProperties(Object.create(Object.getPrototypeOf(definition)), {
        ...Object.getOwnPropertyDescriptors(definition),
        description: { value: description, enumerable: true, configurable: true },
        ...(parameters !== definition.parameters && {
          parameters: { value: parameters, enumerable: true, configurable: true },
        }),
      })
      cache?.set(definition, { description, allowReadOnly, parameters: definition.parameters, tool })
      return tool
    })
  }

  const workerSurface = (list, present, extra) => {
    const shadowed = shadowedOf(present)
    return list.filter((definition) => {
      const name = nameOf(definition)
      if (name === '') return true
      if (extra.has(name)) return false
      return !deny.has(name) && !shadowed.has(name)
    })
  }

  const filter = (service, scope, list) => {
    if (!Array.isArray(list)) return list
    // The context-global view feeds the Allowed Tools panel: it must stay complete.
    if (scope === undefined || scope === null) return list
    const extra = extraNamesFor(scope)
    const delegated = isDelegatedChild(scope)
    if (!enabled(scope)) {
      if (!delegated && offDeny.size === 0 && extra.size === 0) return list
      return list.filter((definition) => {
        const name = nameOf(definition)
        if (name === '') return true
        if (extra.has(name)) return false
        return !offDeny.has(name) && !(delegated && ROOT_ONLY_TOOLS.has(name))
      })
    }
    const present = presentNames(service, scope, list)
    return delegated ? workerSurface(list, present, extra) : mainSurface(list, present, scope, extra)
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

    // DSH 0.3.0 shapes. `target.registrations` is the scope-wide declaration source roots
    // include; `target.registered` is the raw reference `guidanceText()` compares against
    // the tool object it registered, while `registrations.get` feeds `ToolStep.declares`.
    // Keep those two answers separate: visibility-only for `registered`, projection for
    // `registrations.get`. Never call getAll (or a root lookup) from inside `registered`.
    const internal = source !== target && typeof target.registered === 'function'
    if (internal) {
      const owner = target
      const lookup = target.registered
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
        if (extraNamesFor(scope).has(name)) return false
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
          const allowedForScope = resolveEffectiveAllowedTools(liveAllowed(scope), { allowAgentTeam: liveAllowAgentTeam() })
          if (!allowedForScope.includes(name)) return false
        }
        return !shadowedByLookup(name, scope)
      }
      const registered = function (name, scope) {
        const tool = lookup.call(this ?? owner, name, scope)
        if (disposed || scope == null || !tool) return tool
        return visibleName(name, scope) ? tool : undefined
      }
      wrap(owner, 'registered', registered)

      /** Project through the same per-scope cache `getAll` uses, so identity matches. */
      const project = (name, scope) => {
        const projected = filter(source, scope, unfiltered(scope))
        return Array.isArray(projected) ? projected.find((entry) => nameOf(entry) === name) : undefined
      }
      if (typeof source.get === 'function') {
        const originalGet = source.get
        wrap(source, 'get', function (name, scope) {
          if (disposed || scope == null) return originalGet.call(this ?? source, name, scope)
          // The filtered registered lookup decides visibility; only a visible registration
          // gets its declaration-side projection, and an unprojected one is the raw object.
          const visible = registered.call(owner, name, scope)
          if (!visible) return undefined
          return project(name, scope)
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
