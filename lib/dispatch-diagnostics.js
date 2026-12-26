/**
 * Shared diagnostics for host-layer sandbox denials on dispatch chains (currently `delegate`;
 * designed for later unified use by `orchestrate`).
 *
 * Only a trusted, structured host error code is evidence: a non-array object whose own/
 * inherited `code` is in HOST_SANDBOX_DENIAL_CODES (rc.4 `dsh-fs-sandbox` throws an FsError
 * with `code: 'FS_SANDBOX_DENIED'`). Plain tool output strings, ordinary Error messages that
 * merely mention sandbox words, and the PTC wrapper code `CODE_RUN_FAILED` (even with a
 * structured sandbox error nested as its cause) are never treated as sandbox evidence and
 * pass through untouched. The host is not modified and ordinary model conversation is not
 * injected: only the thrown dispatch error returned to the caller/model is augmented.
 *
 * @module dispatch-diagnostics
 */

import { pickLocale, resolveLocale } from './locale.js'

/** Structured host error codes recognised as sandbox-denial evidence. */
export const HOST_SANDBOX_DENIAL_CODES = Object.freeze(['FS_SANDBOX_DENIED'])

/** Non-enumerable Symbol key under which an annotated error exposes its diagnosis object. */
export const DISPATCH_DIAGNOSTIC = Symbol.for('orchestrator.dispatchDiagnostic')

const HOST_LAYERS = Object.freeze({
  FS_SANDBOX_DENIED: {
    zh: 'dsh-fs-sandbox（宿主文件系统沙箱）',
    en: 'dsh-fs-sandbox (host filesystem sandbox)',
  },
})
const DENIAL_MESSAGE = /cannot write "([^"]+)": file access denied under (read-only|workspace-write|danger-full-access) mode/i
const KNOWN_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const PATH_FIELDS = ['path', 'targetPath', 'filePath', 'displayPath']
const diagnosed = new WeakSet()

function nonemptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function structuredPath(error) {
  for (const field of PATH_FIELDS) {
    const found = nonemptyString(error[field])
    if (found !== undefined) return found
  }
  for (const nested of [error.details, error.target, error.context, error.meta]) {
    if (nested === null || typeof nested !== 'object' || Array.isArray(nested)) continue
    for (const field of PATH_FIELDS) {
      const found = nonemptyString(nested[field])
      if (found !== undefined) return found
    }
  }
  return undefined
}

function contextPaths(context) {
  if (context === null || typeof context !== 'object' || Array.isArray(context)) return []
  const values = []
  const push = (value) => {
    const found = nonemptyString(value)
    if (found !== undefined && !values.includes(found)) values.push(found)
  }
  for (const field of ['paths', 'targets']) {
    if (Array.isArray(context[field])) for (const value of context[field]) push(value)
  }
  for (const field of ['path', 'targetPath', 'cwd', 'targetCwd']) push(context[field])
  return values
}

function structuredMode(error) {
  for (const value of [error.mode, error.sandboxMode, error.sandbox?.mode]) {
    if (typeof value === 'string' && KNOWN_MODES.has(value.toLowerCase())) return value.toLowerCase()
  }
  return null
}

function guidanceFor(path, mode, locale) {
  const en = pickLocale(locale, false, true)
  const target = path === null ? (en ? 'the target file' : '该目标文件') : '"' + path + '"'
  const boundary = mode
    ? (en ? `The host layer is currently in ${mode} mode. ` : `宿主层当前为 ${mode}。`)
    : ''
  return en
    ? `${boundary}Check host sandbox permissions and approvals for ${target}. writeScope only coordinates write conflicts.`
    : `${boundary}请核对 ${target} 的宿主沙箱权限与审批。writeScope 只协调写入冲突。`
}

/**
 * @typedef {object} DispatchDiagnosis
 * @property {'host-sandbox-denied'} kind - Stable diagnosis kind for dispatch presentation.
 * @property {string} code - The original structured host error code (kept unchanged on errors).
 * @property {string} hostLayer - Host package/layer that owns the denial, e.g. dsh-fs-sandbox.
 * @property {'read-only' | 'workspace-write' | 'danger-full-access' | null} mode - Host sandbox mode when known.
 * @property {string | null} path - Concrete target path from the structured error, its rc.4 message or the dispatch context.
 * @property {string} guidance - Model/user-facing next-step guidance that never suggests bypassing the host.
 */

/**
 * Diagnose one thrown dispatch error. Pure and read-only: never mutates the error or host.
 *
 * Trust boundary: only `error.code` in HOST_SANDBOX_DENIAL_CODES qualifies. Message text is
 * consulted exclusively to extract the concrete path/mode of an already-trusted rc.4
 * `cannot write "<path>": file access denied under <mode> mode` error; text never promotes
 * another error to sandbox evidence. `CODE_RUN_FAILED` and plain strings always return null.
 *
 * @param {unknown} error - Thrown value from a dispatch chain.
 * @param {{ cwd?: string, path?: string, paths?: string[], targets?: string[], locale?: unknown }} [context] - Dispatch
 *   targets used only as a fallback when the trusted host error carries no path; `paths` wins over `cwd`.
 * @param {unknown} [locale] - Optional explicit locale override (falls back to context.locale, ambient scope, default).
 * @returns {Readonly<DispatchDiagnosis> | null} Frozen diagnosis, or null when not a trusted structured denial.
 */
export function diagnoseDispatchError(error, context = {}, locale) {
  if (error === null || typeof error !== 'object' || Array.isArray(error)) return null
  const code = error.code
  if (typeof code !== 'string' || !HOST_SANDBOX_DENIAL_CODES.includes(code)) return null
  const loc = resolveLocale(locale ?? context?.locale)
  const message = typeof error.message === 'string' ? error.message : ''
  const parsed = DENIAL_MESSAGE.exec(message)
  const path = structuredPath(error) ?? nonemptyString(parsed?.[1]) ?? contextPaths(context)[0] ?? null
  const parsedMode = typeof parsed?.[2] === 'string' && KNOWN_MODES.has(parsed[2].toLowerCase()) ? parsed[2].toLowerCase() : null
  const mode = parsedMode ?? structuredMode(error)
  const hostLayer = HOST_LAYERS[code][loc]
  const guidance = guidanceFor(path, mode, loc)
  return Object.freeze({ kind: 'host-sandbox-denied', code, hostLayer, mode, path, guidance })
}

/**
 * Render a diagnosis as the model-facing multi-line diagnostic block appended to a dispatch
 * error. Labels are stable in the resolved locale (zh: 原错误码 / 具体路径 / 宿主层 / 操作指引).
 *
 * @param {DispatchDiagnosis} diagnosis - Value returned by diagnoseDispatchError.
 * @param {unknown} [locale] - Explicit locale tag, getter, or `{ locale }` bag.
 * @returns {string} Formatted diagnostic block (without a leading original message).
 */
export function formatDispatchDiagnostic(diagnosis, locale) {
  if (diagnosis === null || typeof diagnosis !== 'object') return ''
  const en = pickLocale(locale, false, true)
  const pathLine = diagnosis.path === null
    ? (en
      ? 'Target path: the host error did not provide a path; check the target file of this dispatch'
      : '具体路径：宿主错误未提供路径，请核对本次派发的目标文件')
    : (en ? 'Target path: "' : '具体路径："') + diagnosis.path + '"'
  const modeLine = diagnosis.mode === null || diagnosis.mode === undefined
    ? ''
    : (en ? '; mode ' : '；模式 ') + diagnosis.mode
  const lines = en
    ? [
        '[dispatch-diagnostic] Host sandbox denied a file write in the dispatch chain',
        '- Original error code: ' + diagnosis.code + ' (original code and cause preserved)',
        '- ' + pathLine,
        '- Host layer: ' + diagnosis.hostLayer + modeLine,
        '- Guidance: ' + diagnosis.guidance,
      ]
    : [
        '[dispatch-diagnostic] 宿主沙箱拒绝了派发链中的文件写入',
        '- 原错误码：' + diagnosis.code + '（原码与 cause 已保留）',
        '- ' + pathLine,
        '- 宿主层：' + diagnosis.hostLayer + modeLine,
        '- 操作指引：' + diagnosis.guidance,
      ]
  return lines.join('\n')
}

/**
 * Annotate an error thrown by a dispatch chain when (and only when) diagnoseDispatchError
 * returns a diagnosis. For the common writable Error this appends the formatted block to the
 * SAME error object's `message` (preserving identity, `name`, `code`, `cause`, and all other
 * fields) and is idempotent. A frozen/non-extensible error is wrapped in a new Error with the
 * same `name`/`code`, its original `cause` (or the original error when it had none), and the
 * original error's message first. Non-qualifying values are returned by identity untouched.
 *
 * @template T
 * @param {T} error - Thrown value from a dispatch chain.
 * @param {{ cwd?: string, path?: string, paths?: string[], targets?: string[], locale?: unknown }} [context] - Same fallback context as diagnoseDispatchError.
 * @param {unknown} [locale] - Optional explicit locale override.
 * @returns {T | Error} The annotated original/wrapper, or the untouched input.
 */
export function annotateDispatchError(error, context = {}, locale) {
  const loc = resolveLocale(locale ?? context?.locale)
  const diagnosis = diagnoseDispatchError(error, context, loc)
  if (diagnosis === null) return error
  if (diagnosed.has(error)) return error
  const addition = formatDispatchDiagnostic(diagnosis, loc)
  const originalMessage = typeof error.message === 'string' ? error.message : ''
  const augmented = originalMessage === '' ? addition : originalMessage + '\n' + addition
  try {
    Object.defineProperty(error, 'message', { value: augmented, writable: true, enumerable: false, configurable: true })
    if (originalMessage !== '' && typeof error.stack === 'string' && error.stack.includes(originalMessage)) {
      try { error.stack = error.stack.replace(originalMessage, augmented) } catch { /* stack display is best-effort */ }
    }
    try { Object.defineProperty(error, DISPATCH_DIAGNOSTIC, { value: diagnosis, enumerable: false, configurable: true }) } catch { /* diagnosis remains derivable */ }
    diagnosed.add(error)
    return error
  } catch {
    const wrapped = new Error(augmented)
    try { wrapped.name = typeof error.name === 'string' && error.name !== '' ? error.name : 'Error' } catch { /* keep Error */ }
    try { wrapped.code = error.code } catch { /* code stays on the cause */ }
    try { wrapped.cause = error.cause !== undefined ? error.cause : error } catch { /* keep default cause */ }
    try { Object.defineProperty(wrapped, DISPATCH_DIAGNOSTIC, { value: diagnosis, enumerable: false }) } catch { /* optional marker */ }
    diagnosed.add(wrapped)
    return wrapped
  }
}
