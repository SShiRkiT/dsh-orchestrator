function nonemptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Resolve the current live working directory for a tool execution.
 *
 * A host-supplied resolver service is preferred over stale execution snapshots and
 * session headers. The fallback order is: injected resolver, exec.workingDirectory,
 * exec.cwd, agent.cwd, session.header.cwd, session.cwd.
 *
 * @param {object} exec - Tool execution context carrying the live agent session.
 * @param {((exec: object) => string | undefined) | { get?: (session: object) => string | undefined }} [resolveWorkingDirectory]
 *   Optional live lookup function or host workingDirectory service.
 * @returns {string | undefined} Trimmed absolute directory, or undefined when none is known.
 */
export function resolveLiveCwd(exec, resolveWorkingDirectory) {
  const candidates = []
  try {
    candidates.push(typeof resolveWorkingDirectory === 'function'
      ? resolveWorkingDirectory(exec)
      : resolveWorkingDirectory?.get?.(exec?.agent?.session))
  } catch {
    // A failed optional host lookup falls through to the next source.
  }
  try {
    candidates.push(exec?.workingDirectory?.get?.(exec?.agent?.session))
  } catch {
    // The execution context may expose a service that rejects foreign sessions.
  }
  candidates.push(
    exec?.cwd,
    exec?.agent?.cwd,
    exec?.agent?.session?.header?.cwd,
    exec?.agent?.session?.cwd,
  )
  for (const candidate of candidates) {
    const value = nonemptyString(candidate)
    if (value !== undefined) return value
  }
  return undefined
}
