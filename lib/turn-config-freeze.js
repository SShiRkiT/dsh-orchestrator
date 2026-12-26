/**
 * Turn-boundary freeze of the effective session config.
 *
 * The settings panel writes session config as a live value. One turn must read one
 * consistent policy from its first step to its last, so the turn/start snapshot is the
 * only value policy readers see until turn/end removes it. Without a snapshot every
 * reader transparently falls back to the live read it used before. When Mode A
 * (`immediateConfigApply: true`) is active for an agent, freezing is bypassed so prompt,
 * tool schema and execution readers observe live updates immediately.
 */

import { resolveLocale } from './locale.js'

const keyOf = (subject) => (typeof subject === 'string' ? subject : subject?.id)

/** Copy the plain config values a turn may read, including nested routing entries. */
const snapshotConfig = (config) => (config === undefined || config === null ? config : structuredClone(config))

/** Prompt/schema-facing policy fields frozen for the duration of a Mode C turn. */
export const FROZEN_DISPATCH_POLICY_FIELDS = Object.freeze([
  'enabled',
  'mainAgentCollaborationEnabled',
  'childReusePolicy',
  'worktreeIsolationEnabled',
  'deleteWorktreeAfterMerge',
  'delegateInheritContextEnabled',
  'scenarioRoutingEnabled',
  'scenarioRoutingEntries',
  'allowedTools',
])

/**
 * Build a per-agent turn-boundary config freezer with optional immediate-apply bypass.
 * @param {{
 *   resolve: (subject: unknown) => Record<string, unknown> | undefined,
 *   allowed: (subject: unknown) => unknown[] | undefined,
 *   readDispatchEnabled: (subject: unknown) => boolean,
 *   readLocale?: (subject: unknown) => 'zh' | 'en',
 *   isImmediate?: (subject: unknown) => boolean,
 * }} deps
 */
export function createTurnConfigFreeze({
  resolve,
  allowed,
  readDispatchEnabled,
  readLocale = () => resolveLocale(),
  isImmediate,
}) {
  /** @type {Map<string, { config: object | undefined, allowed: unknown[], enabled: boolean, locale: 'zh' | 'en' }>} */
  const snapshots = new Map()
  /** @type {Set<string>} Agents currently between `turn/start` and `turn/end` (Mode A or C). */
  const activeTurns = new Set()

  const immediateFor = (subject) => {
    if (typeof isImmediate === 'function') return isImmediate(subject) === true
    return resolve(subject)?.immediateConfigApply === true
  }

  const find = (subject) => {
    const id = keyOf(subject)
    if (id === undefined) return undefined
    const snapshot = snapshots.get(id)
    if (snapshot === undefined) return undefined
    return immediateFor(subject) ? undefined : snapshot
  }

  const capture = (agent, id) => {
    const config = snapshotConfig(resolve(agent))
    snapshots.set(id, {
      config,
      allowed: [...(allowed(agent) ?? [])],
      enabled: config?.enabled === true,
      locale: resolveLocale(readLocale(agent)),
    })
  }

  function begin(agent) {
    const id = agent?.id
    if (typeof id !== 'string' || id === '') return false
    activeTurns.add(id)
    if (immediateFor(agent)) {
      snapshots.delete(id)
      return false
    }
    capture(agent, id)
    return true
  }

  /** Reconcile an active turn's freeze state when `immediateConfigApply` changes mid-turn. */
  function syncMode(agent) {
    const id = keyOf(agent)
    if (typeof id !== 'string' || id === '' || !activeTurns.has(id)) {
      return { released: false, captured: false }
    }
    if (immediateFor(agent)) {
      return { released: snapshots.delete(id), captured: false }
    }
    if (!snapshots.has(id)) {
      capture(agent, id)
      return { released: false, captured: true }
    }
    return { released: false, captured: false }
  }

  function end(agentId) {
    const id = keyOf(agentId)
    activeTurns.delete(id)
    const existed = snapshots.delete(id)
    return existed
  }

  function forget(agentId) {
    const id = keyOf(agentId)
    activeTurns.delete(id)
    snapshots.delete(id)
  }

  function clear() {
    activeTurns.clear()
    snapshots.clear()
  }

  function isInTurn(subject) {
    const id = keyOf(subject)
    return id !== undefined && activeTurns.has(id)
  }

  function effectiveFor(subject) {
    const snapshot = find(subject)
    return snapshot === undefined ? resolve(subject) : snapshot.config
  }

  /**
   * Merge live backend/ops settings with frozen prompt/policy fields for dispatch tools.
   * Keeps worker route, fallback chains, retry and supervision timers live while holding
   * prompt/schema-coupled policy fields steady until turn end in Mode C.
   */
  function dispatchConfigFor(subject) {
    const live = resolve(subject)
    const snapshot = find(subject)
    if (snapshot === undefined || snapshot.config === undefined || snapshot.config === null) return live
    if (live === undefined || live === null) return snapshot.config
    const merged = { ...live }
    for (const field of FROZEN_DISPATCH_POLICY_FIELDS) {
      if (Object.hasOwn(snapshot.config, field)) merged[field] = snapshot.config[field]
    }
    return merged
  }

  function allowedFor(subject) {
    const snapshot = find(subject)
    return snapshot === undefined ? allowed(subject) : snapshot.allowed
  }

  function enabledFor(subject) {
    const snapshot = find(subject)
    return snapshot === undefined ? readDispatchEnabled(subject) === true : snapshot.enabled
  }

  function localeFor(subject) {
    const snapshot = find(subject)
    return snapshot === undefined ? resolveLocale(readLocale(subject)) : snapshot.locale
  }

  function switchEnabledFor(subject) {
    return enabledFor(subject)
  }

  function admissionFor(subject) {
    const snapshot = find(subject)
    if (snapshot !== undefined) return { enabled: snapshot.enabled }
    const effective = resolve(subject)
    return { enabled: effective?.enabled === true }
  }

  return {
    begin,
    syncMode,
    end,
    forget,
    clear,
    isInTurn,
    effectiveFor,
    dispatchConfigFor,
    allowedFor,
    enabledFor,
    localeFor,
    switchEnabledFor,
    admissionFor,
    get size() { return snapshots.size },
  }
}
