/**
 * Subagent supervision log adapters, message predicates, and pure safety helpers.
 *
 * This module owns the only knowledge of host log field names. It recognizes
 * plugin-authored supervision messages and host repeat-tool reminders, extracts
 * bounded evidence from tool calls and results, and normalizes configuration and
 * turn-end events. Every helper here is pure: no clocks, timers, host imports, or
 * shared mutable state. The stateful supervisor lives in `supervise.js`; progress
 * classification and notice rendering live in `supervision-progress.js`.
 */

import { posix } from 'node:path'
import { SCOPE_KIND, coversPath, isNormalizedScope, normalizeScope } from './write-scope.js'
import { isEnglish } from './locale.js'

/**
 * `source.kind` the wiring should put on the queued message, so a second notice
 * for the same parent can be recognized as already pending.
 */
export const SUPERVISE_SOURCE_KIND = 'orchestrator-supervision'
export const SUPERVISION_NORMAL_TEXT = '巡检：正常'
export const SUPERVISION_NORMAL_TEXT_EN = 'Supervision: OK'

/**
 * `source.kind` DSH 0.3.0 stamps on its own repeat-tool-reminder notices. A
 * signal carrying this kind is high-confidence loop evidence: it expedites the
 * next inspection without bypassing any parent, budget or enablement gate.
 */
export const REPEAT_TOOL_REMINDER_SOURCE_KIND = 'repeat-tool-reminder'

/**
 * Only plugin-authored supervision messages participate in a supervision turn.
 * @param {unknown} message Inbox or session message to inspect.
 * @returns {boolean} Whether the message source is plugin supervision.
 */
export function isSupervisionMessage(message) {
  return message?.source?.kind === SUPERVISE_SOURCE_KIND
}

/**
 * Prefer the complete id list, retaining the sender fallback for older notices.
 * @param {unknown} message Supervision message carrying source metadata.
 * @returns {string[]} Unique, non-empty child ids in declaration order.
 */
export function getSupervisionChildIds(message) {
  const source = message?.source
  const ids = Array.isArray(source?.childIds) ? source.childIds : [source?.senderSessionId]
  return [...new Set(ids.filter((id) => typeof id === 'string' && id.trim() !== ''))]
}

/**
 * Mixed inbox batches must retain the semantics of their ordinary messages.
 * @param {unknown} messages Candidate inbox batch.
 * @returns {boolean} Whether the batch is non-empty and entirely supervision messages.
 */
export function isPureSupervisionBatch(messages) {
  return Array.isArray(messages) && messages.length > 0 && messages.every((message) => isSupervisionMessage(message))
}

/**
 * Recognise a standalone declaration, never a sentence merely discussing it.
 * @param {unknown} assistantMessage Assistant message with text content parts.
 * @returns {boolean} Whether a text line is exactly the normal-declaration phrase.
 */
export function hasNormalDeclarationText(assistantMessage) {
  const content = assistantMessage?.content
  if (!Array.isArray(content)) return false
  const isDeclaration = (line) => {
    const cleaned = line.trim().replace(/^[*_`]+/, '').replace(/[*_`。.!！]+$/, '').trim()
    return cleaned === SUPERVISION_NORMAL_TEXT ||
      cleaned.toLowerCase() === SUPERVISION_NORMAL_TEXT_EN.toLowerCase()
  }
  return content.some((part) => {
    if (part?.type !== 'text' || typeof part.text !== 'string') return false
    return part.text.split(/\r?\n/).some(isDeclaration)
  })
}

/** Defaults, filled in by the module because config may be partial. */
export const DEFAULTS = Object.freeze({
  enabled: true,
  intervalSeconds: 600,
  maxNoticesPerChild: 3,
  unlimited: false,
  notifyOnNoProgress: false,
  repeatThreshold: 3,
  noticeMaxChars: 2000,
})

/** `lastText` excerpt is capped at 150 chars here, and a notice may shrink it further. */
export const LAST_TEXT_MAX = 150

/** Number of recent tool calls shown in the notice's compact tool trace. */
export const TOOL_TRACE_LIMIT = 7

/** Minimum quiet window before `stalled`, decoupled from short inspection intervals. */
export const MIN_STALLED_AFTER_MS = 180_000

/** Default delivery grace window protecting streaming or freshly written reports. */
export const DELIVERY_GRACE_MS = 75_000

/** Assistant text length treated as a substantial report tail for delivery grace. */
export const DELIVERY_LONG_TEXT_CHARS = 120

/**
 * Only the most recent tool calls are inspected for a loop. An old streak of
 * three identical calls should not keep warning forever after the child moved on.
 */
export const REPEAT_WINDOW = 20

/** Candidate per-child text lengths tried before dropping children from a notice. */
export const TEXT_LIMITS = [LAST_TEXT_MAX, 120, 90, 60, 40, 20, 0]

export const NOTICE_HINT = [
  '请对每个子代理做出以下其中一个决定，视情况而定（以上子代理均仍在运行且尚未交付报告，本回合已硬禁止调用 todo_write）：',
  'A) 方向正确（无需干预）：严禁调用任何工具，仅回复一行「巡检：正常」并立刻结束本回合；',
  'B) 跑偏或打转：禁止回复「巡检：正常」，请直接用调研工具或 send_message 纠偏；',
  'C) 需中止或换路：禁止回复「巡检：正常」，请先说明原因并用中断/控制或已有工具调整执行路线。',
]

export const NOTICE_HINT_EN = [
  'Choose one of the following decisions for each subagent above as the situation requires (all are still running and have not delivered a report; calling todo_write is strictly disabled in this turn):',
  'A) On track (no intervention needed): call NO tools; reply with only one line "Supervision: OK" and end this turn immediately;',
  'B) Off track or looping: do NOT reply "Supervision: OK"; steer directly with research tools or send_message;',
  'C) Needs aborting or rerouting: do NOT reply "Supervision: OK"; state the reason briefly and adjust its course with interrupt/control or existing tools.',
]

export const NOTICE_HINT_COLLAB = [
  '请对每个子代理做出以下其中一个决定，视情况而定（以上子代理均仍在运行且尚未交付报告，纯巡检回合已禁止调用 todo_write）：',
  'A) 方向正确（无需干预）：保持子代理继续运行；若你有未委派的独立协同工作请继续推进（此时禁止回复「巡检：正常」），若无其他工作请仅回复一行「巡检：正常」并结束本回合；',
  'B) 跑偏或打转：禁止回复「巡检：正常」，请直接用调研工具或 send_message 纠偏；',
  'C) 需中止或换路：禁止回复「巡检：正常」，请先说明原因并用中断/控制或已有工具调整执行路线。',
]

export const NOTICE_HINT_COLLAB_EN = [
  'Choose one of the following decisions for each subagent above as the situation requires (all are still running and have not delivered a report; calling todo_write is disabled during a pure supervision turn):',
  'A) On track (no intervention needed): let it keep running; continue your own unassigned collaborative work if any (do NOT reply "Supervision: OK" in that case), otherwise reply with only one line "Supervision: OK" and end this turn;',
  'B) Off track or looping: do NOT reply "Supervision: OK"; steer directly with research tools or send_message;',
  'C) Needs aborting or rerouting: do NOT reply "Supervision: OK"; state the reason briefly and adjust its course with interrupt/control or existing tools.',
]

/**
 * Supervision notice instruction block for the resolved locale.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @param {{ collaborative?: boolean }} [options] `collaborative: true` returns the main-agent collaboration variant.
 * @returns {string[]} Instruction lines.
 */
export function noticeHintFor(locale, { collaborative = false } = {}) {
  if (collaborative === true) return isEnglish(locale) ? NOTICE_HINT_COLLAB_EN : NOTICE_HINT_COLLAB
  return isEnglish(locale) ? NOTICE_HINT_EN : NOTICE_HINT
}

// ---------------------------------------------------------------------------
// Event adapters: the one place that knows the host field names.
// ---------------------------------------------------------------------------

/** `type` is what the session log uses today; `name` is accepted for older logs. */
export function eventName(event) {
  const name = event?.type ?? event?.name ?? event?.kind
  return typeof name === 'string' ? name : undefined
}

/** Event payload. Missing or non-object payloads read as an empty object. */
export function eventData(event) {
  const data = event?.data
  return data !== null && typeof data === 'object' ? data : {}
}

export function eventSeq(event) {
  return asNumber(event?.seq)
}

/** Milliseconds since the epoch. Accepts a number, a Date, or a parseable string. */
export function eventTime(event) {
  const time = event?.time
  const direct = asNumber(time)
  if (direct !== undefined) return direct
  if (time instanceof Date) {
    const ms = time.getTime()
    return Number.isFinite(ms) ? ms : undefined
  }
  if (typeof time === 'string') {
    const ms = Date.parse(time)
    return Number.isFinite(ms) ? ms : undefined
  }
  return undefined
}

export function asNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** The tool a `tool/call` names, if the event carries one. */
export function toolName(event) {
  const data = eventData(event)
  const name = data.name ?? data.toolName ?? data.tool
  return typeof name === 'string' && name !== '' ? name : undefined
}

/**
 * The arguments of a `tool/call`. The session log shape is not declared as a
 * stable API, so the common spellings are accepted; when none is present the
 * call is compared by its tool name alone.
 */
export function toolArgs(event) {
  const data = eventData(event)
  const keys = ['arguments', 'args', 'input', 'parameters', 'params', 'toolInput', 'tool_input']
  for (const key of keys) {
    if (data[key] !== undefined) return normalizeArgs(data[key])
  }
  return undefined
}

function normalizeArgs(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

export function toolSignature(event, name = toolName(event)) {
  return `${name}\u0000${stableKey(toolArgs(event) ?? null)}`
}

/** Stable string for an arbitrary JSON-ish value: object key order does not matter. */
function stableKey(value) {
  const seen = new WeakSet()
  const walk = (current) => {
    if (current === null) return 'null'
    const type = typeof current
    if (type === 'string') return JSON.stringify(current)
    if (type === 'number') return Number.isFinite(current) ? String(current) : JSON.stringify(String(current))
    if (type === 'boolean') return String(current)
    if (type === 'bigint') return `bigint:${current}`
    if (type === 'undefined') return 'undefined'
    if (type === 'function' || type === 'symbol') return `"${type}"`
    if (seen.has(current)) return '"[circular]"'
    seen.add(current)
    let text
    if (Array.isArray(current)) {
      text = `[${current.map(walk).join(',')}]`
    } else {
      const keys = Object.keys(current).sort()
      text = `{${keys.map((key) => `${JSON.stringify(key)}:${walk(current[key])}`).join(',')}}`
    }
    seen.delete(current)
    return text
  }
  try {
    return walk(value)
  } catch {
    return '"[unserializable]"'
  }
}

/**
 * Plain text out of an assistant message. Handles a string, a content array of
 * `{ type: 'text', text }` parts, and the `{ message: ... }` / `{ content: ... }`
 * wrappers the log may use. Non-text parts are ignored.
 */
function extractText(value, plainOnly = false) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    let text = ''
    for (const part of value) text += extractText(part, plainOnly)
    return text
  }
  if (value !== null && typeof value === 'object') {
    if (plainOnly && value.type !== undefined && value.type !== 'text') return ''
    if (typeof value.text === 'string') return value.text
    if (typeof value.content === 'string') return value.content
    if (Array.isArray(value.content)) return extractText(value.content, plainOnly)
    if (value.message !== undefined) return extractText(value.message, plainOnly)
    if (typeof value.delta === 'string') return value.delta
  }
  return ''
}

export function assistantText(event, plainOnly = false) {
  const data = eventData(event)
  for (const candidate of [data.message, data.text, data.content, data.delta]) {
    const text = extractText(candidate, plainOnly)
    if (text.trim() !== '') return text.trim()
  }
  return ''
}

/** First non-empty line of a notice, used when a host reminder has no summary. */
function firstLine(text) {
  if (typeof text !== 'string') return ''
  const trimmed = text.trim()
  return trimmed === '' ? '' : trimmed.split(/\r?\n/, 1)[0].trim()
}

/**
 * The source of a host repeat-tool reminder carried by a `user/message` event,
 * or undefined for every other message. Native logs wrap the user message in
 * `data.message`; some projections put its fields directly under `data`.
 */
export function hostRepeatReminder(event) {
  const data = eventData(event)
  const wrapped = data.message !== null && typeof data.message === 'object' ? data.message : undefined
  const messageSource = wrapped?.source?.kind === REPEAT_TOOL_REMINDER_SOURCE_KIND ? wrapped.source : undefined
  const dataSource = data.source?.kind === REPEAT_TOOL_REMINDER_SOURCE_KIND ? data.source : undefined
  const source = messageSource ?? dataSource
  if (source === undefined) return undefined
  const summary = typeof source.summary === 'string' && source.summary.trim() !== ''
    ? source.summary
    : extractText(data, true) || extractText(data)
  return { summary: firstLine(summary) }
}

/**
 * Collect the host's own repeat-tool reminders newer than `afterSeq`. Only
 * `user/message` events count; the latest non-empty summary is surfaced so a
 * notice can name exactly what the host observed.
 */
export function scanHostRepeatReminders(events, afterSeq) {
  const signals = { count: 0, lastSummary: undefined, evidence: [] }
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object') continue
    if (eventName(event) !== 'user/message') continue
    const reminder = hostRepeatReminder(event)
    if (reminder === undefined) continue
    const seq = eventSeq(event)
    if (afterSeq !== undefined && (seq === undefined || seq <= afterSeq)) continue
    signals.count += 1
    if (reminder.summary !== '') signals.lastSummary = reminder.summary
    remember(signals.evidence, { seq, source: REPEAT_TOOL_REMINDER_SOURCE_KIND, summary: reminder.summary },
      EVIDENCE_LIMIT)
  }
  return signals
}

/** Cut to `max` characters, ellipsis included in the limit. */
export function clip(text, max) {
  if (typeof text !== 'string' || max <= 0) return ''
  if (text.length <= max) return text
  if (max === 1) return '…'
  return `${text.slice(0, max - 1)}…`
}

/** Longest run of the same tool+arguments signature in the recent window. */
export function maxRepeatCount(signatures) {
  const recent = signatures.slice(-REPEAT_WINDOW)
  let best = 0
  let run = 0
  let previous
  for (const signature of recent) {
    if (signature === previous) {
      run += 1
    } else {
      run = 1
      previous = signature
    }
    if (run > best) best = run
  }
  return best
}

// ---------------------------------------------------------------------------
// Runtime semantics, not a protocol for the worker's final report.
// ---------------------------------------------------------------------------

export const DIAGNOSES = Object.freeze({
  scope_drift: ['high', '越界漂移'],
  error_loop: ['medium-high', '连续碰壁'],
  tool_loop: ['medium', '原地打转'],
  stalled: ['medium', '停滞无进展'],
  advancing: ['normal', '正常推进'],
})
export const DIAGNOSES_EN = Object.freeze({
  scope_drift: ['high', 'Scope drift'],
  error_loop: ['medium-high', 'Repeated errors'],
  tool_loop: ['medium', 'Tool loop'],
  stalled: ['medium', 'Stalled'],
  advancing: ['normal', 'Advancing'],
})
export const ERROR_WINDOW = 4
export const ERROR_STREAK_WINDOW = 20
export const ERROR_THRESHOLD = 3
export const HOTSPOT_WINDOW = 6
export const EVIDENCE_LIMIT = 4
const TARGET_KEYS = ['path', 'file_path', 'filePath', 'target', 'paths']
const EXPLICIT_OUTPUT_KEYS = ['output_path', 'outputPath', 'destination_path', 'destinationPath']
const OUTPUT_KEYS = [...EXPLICIT_OUTPUT_KEYS, 'destination', 'dest', 'to']
const WRITE_TOOL = /^(?:apply_patch|(?:write|edit|multi_edit|patch|delete|remove|create|append|replace|rename|move|copy)(?:_(?:file|files|directory|dir|text))?|mkdir|rmdir|file_(?:write|edit|patch|delete|move|copy))$/
const SHELL_TOOL = /^(?:bash|sh|shell|terminal|exec_command|run_command|powershell)$/
export const LOOKUP_TOOL = /^(?:read(?:_file)?|read_image|glob|grep|list(?:_files|_directory)?|search(?:_files)?|web_fetch|web_search)$/

export function toolLeaf(name) {
  return typeof name === 'string' ? name.split('__').at(-1).toLowerCase().replace(/-/g, '_') : ''
}

export function oneLine(text, size = 120) {
  return typeof text === 'string' ? clip(text.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').trim(), size) : ''
}

function literalTarget(value) {
  return typeof value === 'string' && value.trim() !== '' && !/[\u0000-\u001f]/.test(value)
}

function shellLiteral(token) {
  if (/^[<>&;|]/.test(token)) return undefined
  const target = token.replace(/^(['"])(.*)\1$/, '$2')
  if (!literalTarget(target) || /[$`*?'"%(){}]/.test(target) || /^~(?:[\\/]|$)/.test(target)) return undefined
  if (/^(?:\/dev\/|(?:nul|con|conout\$|conin\$)(?:[:.]|$))/i.test(target)) return undefined
  return target
}

/** Recognize literal redirections and simple write commands without evaluating shell text. */
function shellTargets(args) {
  const command = args?.command ?? args?.cmd
  if (typeof command !== 'string' || /[\r\n]|<<|\\[<>]/.test(command)) return { paths: [], changesDirectory: false }
  const tokens = command.match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s'"<>;&|]+)+|>>?|[<;&|]+/g) ?? []
  const changesDirectory = tokens.some((token) => /^(?:cd|pushd|popd|Set-Location)$/i.test(token))
  const paths = []
  for (let index = 0; index < tokens.length - 1; index += 1) {
    if (tokens[index] !== '>' && tokens[index] !== '>>') continue
    const target = shellLiteral(tokens[index + 1])
    if (target !== undefined) paths.push(target)
  }

  const [program, ...operands] = tokens
  // Do not guess option values, expansion, or destinations of compound commands.
  if (/^(?:touch|mkdir|rmdir|rm|mv|cp)$/.test(program) && operands.length > 0 &&
    operands.every((token) => !token.startsWith('-') && shellLiteral(token) !== undefined)) {
    if (program === 'cp' && operands.length === 2) paths.push(shellLiteral(operands.at(-1)))
    else if (program !== 'cp' && (program !== 'mv' || operands.length === 2)) {
      paths.push(...operands.map(shellLiteral))
    }
  }
  return { paths, changesDirectory }
}

export function writeIntent(name, args) {
  const leaf = toolLeaf(name)
  const writes = WRITE_TOOL.test(leaf)
  const keys = writes ? [...TARGET_KEYS, ...OUTPUT_KEYS] : EXPLICIT_OUTPUT_KEYS
  const targets = keys.flatMap((key) => [args?.[key]].flat()).filter(literalTarget)
  if (/^(?:move|rename)(?:_|$)|^file_move$/.test(leaf)) {
    targets.push(...[args?.source, args?.src, args?.from].filter(literalTarget))
  }
  if (leaf === 'apply_patch' || leaf === 'patch') {
    const patch = typeof args === 'string' ? args : args?.patch ?? args?.input
    if (typeof patch === 'string') {
      for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) {
        if (literalTarget(match[1].trim())) targets.push(match[1].trim())
      }
    }
  }
  const shell = SHELL_TOOL.test(leaf) ? shellTargets(args) : undefined
  if (shell) targets.push(...shell.paths)
  return {
    writes: writes || targets.length > 0,
    targets: [...new Set(targets)],
    changesDirectory: shell?.changesDirectory === true,
    workdir: shell ? args?.workdir ?? args?.cwd : undefined,
  }
}

function relativeKey(value, windows) {
  const path = posix.normalize(windows ? value.replace(/\\/g, '/') : value).replace(/\/$/, '')
  return windows ? path.toLowerCase() : path
}

const ROOTED_PATH = /^(?:[\\/]|[A-Za-z]:|~(?:[\\/]|$))/

export function commandCwd(workdir, cwd) {
  if (!literalTarget(workdir)) return cwd
  const resolved = normalizeScope(workdir, cwd).entries?.[0]?.path
  // The scope helper emits portable slash-separated UNC paths; restore the flavour for its cwd input.
  return resolved?.startsWith('//') ? resolved.replace(/\//g, '\\') : resolved ?? workdir
}

/** Unknown cwd or an unresolvable target is not evidence of a boundary violation. */
export function scopeCheck(writeScope, cwd) {
  const normalized = isNormalizedScope(writeScope) ? writeScope : normalizeScope(writeScope, cwd).entries
  if (normalized) {
    if (normalized.some(({ kind }) => kind === SCOPE_KIND.root)) return () => false
    return (target, targetCwd) => {
      const options = { cwd: targetCwd }
      return normalizeScope(target, options.cwd).ok && !coversPath(normalized, target, options)
    }
  }
  const entries = typeof writeScope === 'string' ? [writeScope] : writeScope
  if (cwd || !Array.isArray(entries) || entries.length === 0 || entries.some((entry) =>
    !literalTarget(entry) || ROOTED_PATH.test(entry) || /[*?]/.test(entry.replace(/[\\/]\*\*[\\/]*$/, ''))
  )) return () => false

  // Without a cwd, two relative paths still share a lexical coordinate system.
  return (target, targetCwd) => {
    if (targetCwd || ROOTED_PATH.test(target) || /[*?]/.test(target)) return false
    const windows = target.includes('\\') || entries.some((entry) => entry.includes('\\'))
    const key = relativeKey(target, windows)
    return !entries.some((entry) => {
      const dir = /[\\/](?:\*\*[\\/]*)?$/.test(entry)
      const base = relativeKey(entry.replace(/[\\/]\*\*[\\/]*$/, '') || '.', windows)
      if (base === key) return dir || !/[\\/]$/.test(target)
      if (!dir) return false
      if (base === '.') return key !== '..' && !key.startsWith('../')
      return key.startsWith(`${base}/`)
    })
  }
}

export function resultMarker(event, tool, locale) {
  const data = eventData(event)
  const blocks = [data, data.result, data.output, data.message, data.meta, data.result?.meta]
  const forced = eventName(event) === 'tool/error' || blocks.some((block) =>
    block?.isError === true || block?.is_error === true || block?.success === false || block?.ok === false ||
    Boolean(block?.error)
  )
  const knownLookupSuccess = !forced && LOOKUP_TOOL.test(toolLeaf(tool)) && blocks.some((block) =>
    block?.isError === false || block?.is_error === false || block?.success === true || block?.ok === true
  )
  for (const block of blocks) {
    const code = asNumber(block?.exitCode ?? block?.exit_code)
    if (code !== undefined && code !== 0) return `[exit code: ${code}]`
    // A successful read/search can legitimately return source code containing error markers.
    if (knownLookupSuccess) continue
    const text = extractText(block, true) || extractText(block?.output, true) || extractText(block?.stderr, true)
    for (const match of text.matchAll(/\[exit code:\s*(-?\d+)\s*\]/gi)) {
      if (Number(match[1]) !== 0) return `[exit code: ${match[1]}]`
    }
    const marker = text.match(/\b(?:ENOENT|EACCES|FAILED)\b|\b(?:[A-Za-z]+)?Error:/)
    if (marker) return marker[0]
  }
  if (forced) {
    const code = data.error?.code ?? data.result?.error?.code
    return typeof code === 'string' && /^[A-Z0-9_-]+$/.test(code)
      ? oneLine(code, 48)
      : isEnglish(locale) ? 'tool error marker' : '工具错误标记'
  }
  return undefined
}

export function callIdentity(data) {
  return data.callId ?? data.toolCallId ?? data.tool_call_id ?? data.message?.toolCallId ?? data.message?.source?.callId
}

export function remember(list, item, max) {
  if (list.length === max) list.shift()
  list.push(item)
}

export function trailingCount(items, matches) {
  let count = 0
  for (let index = items.length - 1; index >= 0 && matches(items[index]); index -= 1) count += 1
  return count
}
export function positiveInteger(value, fallback) {
  const number = asNumber(value)
  if (number === undefined || number <= 0) return fallback
  return Math.floor(number)
}

export function nonNegativeInteger(value, fallback) {
  const number = asNumber(value)
  if (number === undefined || number < 0) return fallback
  return Math.floor(number)
}
/**
 * Normalize supervision config with defaults; optional `stalledAfterMs` (> 0) and
 * `deliveryGraceMs` (>= 0) pass through only when explicitly provided.
 * @param {object} [config] Raw supervision config.
 * @returns {object} Normalized config.
 */
export function readConfig(config) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const stalledAfterMs = positiveNumber(source.stalledAfterMs, undefined)
  const graceNumber = asNumber(source.deliveryGraceMs)
  const deliveryGraceMs = graceNumber !== undefined && graceNumber >= 0 ? graceNumber : undefined
  return {
    enabled: source.enabled !== false,
    intervalSeconds: positiveNumber(source.intervalSeconds, DEFAULTS.intervalSeconds),
    maxNoticesPerChild: nonNegativeInteger(source.maxNoticesPerChild, DEFAULTS.maxNoticesPerChild),
    unlimited: source.unlimited === true,
    notifyOnNoProgress: source.notifyOnNoProgress === true,
    repeatThreshold: positiveInteger(source.repeatThreshold, DEFAULTS.repeatThreshold),
    noticeMaxChars: positiveInteger(source.noticeMaxChars, DEFAULTS.noticeMaxChars),
    ...(stalledAfterMs !== undefined && { stalledAfterMs }),
    ...(deliveryGraceMs !== undefined && { deliveryGraceMs }),
  }
}

export function positiveNumber(value, fallback) {
  const number = asNumber(value)
  if (number === undefined || number <= 0) return fallback
  return number
}

export function intervalMsOf(config) {
  return Math.max(1, Math.round(config.intervalSeconds * 1000))
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** First defined candidate, ignoring nullish values only. */
function firstDefined(...values) {
  for (const value of values) if (value !== undefined && value !== null) return value
  return undefined
}

function cancelCauseOf(value) {
  const cause = typeof value === 'string' ? value : value !== null && typeof value === 'object' ? value.kind : undefined
  return typeof cause === 'string' && cause !== '' ? cause : null
}

/**
 * Normalize one `turn/end` event to the diagnostics vocabulary. Native DSH logs
 * nest the reason under `data.reason` (`error.error` for failures, `reason.reason`
 * for cancellations); already-flattened projections put the same fields directly
 * on `data`. Both shapes yield the same five fields, null when absent.
 * @param {unknown} event Session `turn/end` event.
 * @returns {{ kind: string | null, code: string | null, status: number | null, cancelCause: string | null, message: string | null }}
 */
export function normalizeTurnEnd(event) {
  const data = eventData(event)
  const nested = data.reason !== null && typeof data.reason === 'object' && !Array.isArray(data.reason)
  const reason = nested ? data.reason : data
  const rawError = reason.error !== undefined ? reason.error : data.error
  const error = rawError !== null && typeof rawError === 'object' && !Array.isArray(rawError) ? rawError : undefined
  const kindValue = firstDefined(data.kind, reason.kind)
  const codeValue = firstDefined(reason.code, error?.code, data.code)
  const statusValue = firstDefined(reason.status, error?.status, data.status,
    reason.response?.status, error?.response?.status)
  const messageValue = firstDefined(reason.message, error?.message, data.message,
    typeof rawError === 'string' ? rawError : undefined)
  const status = asNumber(statusValue)
  // In the native shape the cancellation cause is `reason.reason`; a flattened
  // entry with both `kind` and a `reason` object keeps that object as the cause.
  const nestedCause = nested ? (data.kind !== undefined ? data.reason : data.reason.reason) : data.reason
  return {
    kind: typeof kindValue === 'string' ? kindValue : null,
    code: typeof codeValue === 'string' ? codeValue : null,
    status: status ?? null,
    cancelCause: cancelCauseOf(firstDefined(data.cancelCause, reason.cancelCause, nestedCause)),
    message: typeof messageValue === 'string' ? messageValue : null,
  }
}

/** The last `turn/end` in log order, normalized, or null when none exists. */
export function lastTurnEnd(events) {
  let last
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (eventName(event) === 'turn/end') last = event
  }
  return last === undefined ? null : normalizeTurnEnd(last)
}

/** Whether an event itself reports an error (e.g. `error`, `tool/error`, `session/error`). */
export function isErrorEvent(event) {
  const name = eventName(event)
  return typeof name === 'string' && /error/i.test(name)
}

/** Highest numeric seq in the log, never behind the cursor already reached. */
export function lastSeqOf(events, fallback = 0) {
  let lastSeq = asNumber(fallback) ?? 0
  for (const event of events) {
    const seq = eventSeq(event)
    if (seq !== undefined && seq > lastSeq) lastSeq = seq
  }
  return lastSeq
}
