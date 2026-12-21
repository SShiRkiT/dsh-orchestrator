/**
 * Turn-boundary freeze of the effective session config.
 *
 * The settings panel writes session config as a live value. One turn must read one
 * consistent policy from its first step to its last, so the turn/start snapshot is the
 * only value policy readers see until turn/end removes it. Without a snapshot every
 * reader transparently falls back to the live read it used before.
 */

const keyOf = (subject) => (typeof subject === 'string' ? subject : subject?.id)

/** Copy the plain config values a turn may read, including nested routing entries. */
const snapshotConfig = (config) => (config === undefined || config === null ? config : structuredClone(config))

export function createTurnConfigFreeze({ resolve, allowed, readDispatchEnabled }) {
  /** @type {Map<string, { config: object | undefined, allowed: unknown[], enabled: boolean }>} */
  const snapshots = new Map()

  const find = (subject) => {
    const id = keyOf(subject)
    return id === undefined ? undefined : snapshots.get(id)
  }

  function begin(agent) {
    const id = agent?.id
    if (typeof id !== 'string' || id === '') return false
    const config = snapshotConfig(resolve(agent))
    snapshots.set(id, {
      config,
      allowed: [...(allowed(agent) ?? [])],
      enabled: config?.enabled === true,
    })
    return true
  }

  function end(agentId) {
    const id = keyOf(agentId)
    const existed = snapshots.delete(id)
    return existed
  }

  function forget(agentId) {
    snapshots.delete(keyOf(agentId))
  }

  function clear() {
    snapshots.clear()
  }

  function effectiveFor(subject) {
    const snapshot = find(subject)
    return snapshot === undefined ? resolve(subject) : snapshot.config
  }

  function allowedFor(subject) {
    const snapshot = find(subject)
    return snapshot === undefined ? allowed(subject) : snapshot.allowed
  }

  function enabledFor(subject) {
    const snapshot = find(subject)
    return snapshot === undefined ? readDispatchEnabled(subject) === true : snapshot.enabled
  }

  function readOnlyFor(subject) {
    const snapshot = find(subject)
    if (snapshot !== undefined) return snapshot.config?.readOnlyEnabled === true
    return resolve(subject)?.readOnlyEnabled === true
  }

  function switchEnabledFor(subject) {
    return enabledFor(subject)
  }

  function admissionFor(subject) {
    const snapshot = find(subject)
    if (snapshot !== undefined) {
      return { enabled: snapshot.enabled, readOnlyEnabled: snapshot.config?.readOnlyEnabled === true }
    }
    const effective = resolve(subject)
    return { enabled: effective?.enabled === true, readOnlyEnabled: effective?.readOnlyEnabled === true }
  }

  return {
    begin,
    end,
    forget,
    clear,
    effectiveFor,
    allowedFor,
    enabledFor,
    readOnlyFor,
    switchEnabledFor,
    admissionFor,
    get size() { return snapshots.size },
  }
}
