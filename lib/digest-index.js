/**
 * Pure digest indexing and detail extraction for the standalone Digest component.
 *
 * The timeline keeps three streams: trusted human prompts with the final reply of
 * their turn, completed delegate settlements (pairing an omitted closing with the
 * nearest earlier agent message from the same sender), and completed orchestrate
 * batches. Supervision, reminders, failed settlements and aborted work are filtered.
 * No host imports, clocks, timers, or shared mutable state live in this module.
 */

import { trustedUserMessageText } from './user-source.js'
import { asNumber, eventData, eventName, eventSeq, eventTime, oneLine } from './supervision-log.js'

// Host Typert accepts only the `host` and `client` faces, so the standalone component
// claims its own package subpath instead of sharing the main component's `#host` key.
export const DIGEST_REMOTE_PACKAGE = '@sshirkit/dsh-orchestrator/digest'
export const DIGEST_REMOTE_FACE = 'host'
export const DIGEST_REMOTE_NAMESPACE = 'orchestratorDigest'
export const DIGEST_MAX_DETAIL_CHARS = 120_000

const PREVIEW_CHARS = 160
const OMITTED_CLOSING = /closing message is omitted/i
const AGENT_PREFIX = /^\s*Agent\s+(.+?)\s+sent a message:[ \t]*(?:\r?\n)?/

/**
 * @typedef {Object} DigestIndexItem
 * @property {string} id Stable item id (`u:<seq>`, `d:<seq>` or `b:<batchId>`).
 * @property {'user' | 'delegate' | 'orchestrate'} kind Timeline stream.
 * @property {number} seq Source event sequence, or `0` for an orchestrate batch.
 * @property {number | null} timestampMs Event or batch timestamp in epoch milliseconds.
 * @property {number | null} turn Parent turn number, or `null` for a batch.
 * @property {string} title Delegate agent name or batch id; empty for a human prompt.
 * @property {string} subtitle Delegate label or batch status/count summary.
 * @property {string} [childId] Delegate child session id.
 * @property {string} [batchId] Orchestrate batch id.
 * @property {string} preview Single-line source preview capped at 160 characters.
 * @property {string} replyPreview Single-line final parent reply preview capped at 160 characters.
 * @property {boolean} [hasOmittedClosing] Present and true when the closing body came from the paired agent message.
 */

/**
 * @typedef {Object} DigestDetail
 * @property {string} id
 * @property {'user' | 'delegate' | 'orchestrate'} kind
 * @property {number} seq
 * @property {number | null} timestampMs
 * @property {number | null} turn
 * @property {string} title
 * @property {string} subtitle
 * @property {string} [childId]
 * @property {string} [batchId]
 * @property {string} preview
 * @property {string} replyPreview
 * @property {boolean} [hasOmittedClosing]
 * @property {string} sourceText Full prompt or delivery body (bounded by `maxDetailChars`).
 * @property {string} replyText Full final parent reply (bounded by `maxDetailChars`).
 * @property {boolean} truncated Whether either body field was truncated.
 */

/** @param {unknown} value Candidate plain object. @returns {boolean} Whether it is a non-array object. */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value Candidate turn number. @returns {number | null} Positive safe integer or null. */
function positiveTurn(value) {
  const parsed = asNumber(value)
  return parsed !== undefined && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

/** @param {unknown} value Candidate timestamp. @returns {number | null} Finite number or null. */
function finiteTime(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Extract text strings from host or plain content; non-text tool blocks are ignored.
 * @param {unknown} content Message content string, array of blocks, or single block.
 * @returns {string[]} Text fragments in order.
 */
function textParts(content) {
  if (typeof content === 'string') return [content]
  if (Array.isArray(content)) {
    const parts = []
    for (const block of content) {
      if (isObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
    return parts
  }
  if (isObject(content) && content.type === 'text' && typeof content.text === 'string') return [content.text]
  return []
}

/** @param {Record<string, unknown>} data Event payload. @returns {object} Message body or the payload itself. */
function eventMessage(data) {
  return isObject(data.message) ? data.message : data
}

/**
 * Final visible assistant text of one message. Tool-call-only messages yield an empty string.
 * @param {Record<string, unknown>} data `assistant/message` payload.
 * @returns {string} Non-empty joined visible text, or empty when there is none.
 */
function assistantReplyText(data) {
  if (typeof data.message === 'string') return data.message.trim()
  const parts = Array.isArray(data.message) ? textParts(data.message) : textParts(eventMessage(data).content ?? data.content)
  const visible = parts.filter((part) => part.trim() !== '')
  return visible.join('\n').trim()
}

/**
 * Advance the turn cursor from a `turn/start` event.
 * @param {{ currentTurn: number | null, maxTurn: number }} state Scan cursor.
 * @param {Record<string, unknown>} data Event payload.
 * @returns {number} Started turn number.
 */
function startTurn(state, data) {
  const turn = positiveTurn(data.turn) ?? state.maxTurn + 1
  state.currentTurn = turn
  state.maxTurn = Math.max(state.maxTurn, turn)
  return turn
}

/**
 * Resolve the active turn for an ordinary event, falling back to turn 1.
 * @param {{ currentTurn: number | null, maxTurn: number }} state Scan cursor.
 * @param {Record<string, unknown>} data Event payload.
 * @returns {number} Active turn number.
 */
function turnFor(state, data) {
  const explicit = positiveTurn(data.turn)
  if (explicit !== null) {
    state.currentTurn = explicit
    state.maxTurn = Math.max(state.maxTurn, explicit)
    return explicit
  }
  if (state.currentTurn === null) state.currentTurn = 1
  state.maxTurn = Math.max(state.maxTurn, state.currentTurn)
  return state.currentTurn
}

/** @param {string} text Settlement text. @returns {string} Agent name from a `Background subagent` summary. */
function summaryAgentName(text) {
  if (typeof text !== 'string') return ''
  const match = text.match(/^Background subagent\s+(.+?)\s+finished\b/i) ??
    text.match(/^Background subagent\s+(\S+)/i)
  return match === null ? '' : match[1].trim()
}

/**
 * Strip the host settlement summary and fixed labels while keeping the closing body.
 * @param {unknown} content Message content blocks or string.
 * @returns {string} Delivery body with outer blank space trimmed.
 */
function stripSettlementGuidance(content) {
  const joined = textParts(content).join('\n')
  const lines = joined.split(/\r?\n/)
  const kept = []
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim()
    if (index === 0 && /^Background subagent\b/.test(trimmed)) continue
    if (/^Its closing message:\s*$/i.test(trimmed)) continue
    if (/^It sent you a message just before finishing, so its closing message is omitted\.?$/i.test(trimmed)) continue
    if (/^It left no closing message\.?$/i.test(trimmed)) continue
    kept.push(lines[index])
  }
  return kept.join('\n').trim()
}

/**
 * Read an `agent-message` body and strip the host `Agent <name> sent a message:` prefix.
 * @param {string} text Joined agent message text.
 * @returns {{ name: string, body: string }} Sender name and complete message body.
 */
function readAgentMessage(text) {
  const match = text.match(AGENT_PREFIX)
  if (match === null) return { name: '', body: text.trim() }
  return { name: match[1].trim(), body: text.slice(match[0].length).trim() }
}

/**
 * Find the nearest earlier `agent-message` from the same child session.
 * @param {unknown[]} events Full ordered session log.
 * @param {number} beforeIndex Index of the settlement event.
 * @param {string} childId Sender session id.
 * @returns {string | undefined} Joined message text, or undefined when none exists.
 */
function precedingAgentMessage(events, beforeIndex, childId) {
  for (let index = beforeIndex - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (eventName(event) !== 'user/message') continue
    const data = eventData(event)
    const message = eventMessage(data)
    const source = message.source ?? data.source
    if (source?.kind !== 'agent-message' || source.senderSessionId !== childId) continue
    const text = textParts(message.content ?? data.content).join('\n')
    if (text.trim() !== '') return text
  }
  return undefined
}

/**
 * Read optional delegate metadata without letting a failing lookup break indexing.
 * @param {unknown} delegateLookup Optional `(childId) => info` callback.
 * @param {string} childId Delegate child session id.
 * @returns {Record<string, unknown> | undefined} Lookup metadata when present.
 */
function delegateInfo(delegateLookup, childId) {
  if (typeof delegateLookup !== 'function' || childId === '') return undefined
  try {
    const info = delegateLookup(childId)
    return isObject(info) ? info : undefined
  } catch {
    return undefined
  }
}

/**
 * Build a delegate digest entry from a completed `subagent-settled` message.
 * @param {Record<string, unknown>} event Source event.
 * @param {Record<string, unknown>} data Event payload.
 * @param {object} message Message body.
 * @param {object} source Settlement source metadata.
 * @param {number} index Event position for backwards pairing.
 * @param {unknown[]} events Full ordered session log.
 * @param {number} turn Active parent turn number.
 * @param {unknown} delegateLookup Optional metadata callback.
 * @returns {object} Internal delegate entry.
 */
function delegateEntry(event, data, message, source, index, events, turn, delegateLookup) {
  const content = message.content ?? data.content
  const fullText = textParts(content).join('\n')
  const omitted = OMITTED_CLOSING.test(fullText)
  const childId = typeof source.senderSessionId === 'string' ? source.senderSessionId : ''
  const info = delegateInfo(delegateLookup, childId)
  let agentName = typeof info?.agentName === 'string' ? info.agentName.trim() : ''
  if (agentName === '' && typeof info?.name === 'string') agentName = info.name.trim()
  if (agentName === '') agentName = summaryAgentName(source.summary) || summaryAgentName(fullText)
  const label = typeof info?.label === 'string' ? info.label.trim() : ''
  let sourceText = ''
  if (omitted && childId !== '') {
    const agentText = precedingAgentMessage(events, index, childId)
    if (agentText !== undefined) {
      const agent = readAgentMessage(agentText)
      sourceText = agent.body
      if (agentName === '') agentName = agent.name
    }
  }
  if (!omitted || sourceText === '') sourceText = stripSettlementGuidance(content)
  const seq = eventSeq(event) ?? 0
  return {
    id: `d:${seq}`,
    kind: 'delegate',
    seq,
    timestampMs: eventTime(event) ?? null,
    turn,
    title: agentName || childId || 'subagent',
    subtitle: label,
    childId,
    sourceText,
    preview: oneLine(sourceText, PREVIEW_CHARS),
    replyText: '',
    replyPreview: '',
    hasOmittedClosing: omitted,
  }
}

/**
 * Classify one `user/message` event as a trusted human prompt or completed delegate.
 * @param {Record<string, unknown>} event Source event.
 * @param {Record<string, unknown>} data Event payload.
 * @param {number} index Event position.
 * @param {unknown[]} events Full ordered log.
 * @param {number} turn Active parent turn number.
 * @param {unknown} delegateLookup Optional metadata callback.
 * @returns {object | null} Internal entry or null for filtered messages.
 */
function userEntry(event, data, index, events, turn, delegateLookup) {
  const message = eventMessage(data)
  const trusted = trustedUserMessageText(message)
  if (typeof trusted === 'string' && trusted.trim() !== '') {
    const seq = eventSeq(event) ?? 0
    return {
      id: `u:${seq}`,
      kind: 'user',
      seq,
      timestampMs: eventTime(event) ?? null,
      turn,
      title: '',
      subtitle: '',
      sourceText: trusted,
      preview: oneLine(trusted, PREVIEW_CHARS),
      replyText: '',
      replyPreview: '',
    }
  }
  const source = message.source ?? data.source
  if (source?.kind !== 'subagent-settled' || source.stopReason !== 'completed') return null
  return delegateEntry(event, data, message, source, index, events, turn, delegateLookup)
}

/**
 * Merge one completed orchestrate batch into an internal timeline entry.
 * @param {unknown} raw Batch descriptor from a digest source.
 * @returns {object | null} Internal entry or null when it is not a completed batch.
 */
function batchEntry(raw) {
  if (!isObject(raw) || typeof raw.batchId !== 'string' || raw.batchId.trim() === '') return null
  if (raw.status !== 'completed') return null
  const itemCount = finiteTime(raw.itemCount) ?? 0
  const stageCount = finiteTime(raw.stageCount) ?? 0
  const timestampMs = finiteTime(raw.finishedAt) ?? finiteTime(raw.createdAt)
  let sourceText = typeof raw.text === 'string' ? raw.text : ''
  if (sourceText === '' && typeof raw.preview === 'string') sourceText = raw.preview
  const preview = typeof raw.preview === 'string' && raw.preview.trim() !== '' ? raw.preview : sourceText
  return {
    id: `b:${raw.batchId}`,
    kind: 'orchestrate',
    seq: 0,
    timestampMs,
    turn: null,
    title: raw.batchId,
    subtitle: `${raw.status} · ${itemCount} items / ${stageCount} stages`,
    batchId: raw.batchId,
    sourceText,
    preview: oneLine(preview, PREVIEW_CHARS),
    replyText: '',
    replyPreview: '',
  }
}

/**
 * Scan session events into internal entries and final replies grouped by turn.
 * @param {unknown[]} events Ordered session log.
 * @param {unknown} delegateLookup Optional metadata callback.
 * @returns {{ entries: object[], replies: Map<number, string>, headSeq: number }} Scan result.
 */
function scanSession(events, delegateLookup) {
  const list = Array.isArray(events) ? events : []
  const entries = []
  const replies = new Map()
  const state = { currentTurn: null, maxTurn: 0, maxSeq: 0 }
  for (let index = 0; index < list.length; index += 1) {
    const event = list[index]
    if (!isObject(event)) continue
    const type = eventName(event)
    const data = eventData(event)
    const seq = eventSeq(event)
    if (seq !== undefined && seq > state.maxSeq) state.maxSeq = seq
    if (type === 'turn/start') {
      startTurn(state, data)
      continue
    }
    if (type === 'assistant/message') {
      const turn = turnFor(state, data)
      const reply = assistantReplyText(data)
      if (reply !== '') replies.set(turn, reply)
      continue
    }
    if (type === 'user/message') {
      const turn = turnFor(state, data)
      const entry = userEntry(event, data, index, list, turn, delegateLookup)
      if (entry !== null) entries.push(entry)
    }
  }
  return { entries, replies, headSeq: state.maxSeq }
}

/** @param {object} entry Internal entry. @returns {string} Sort key primary. */
function sortKey(entry) {
  return entry.timestampMs ?? entry.seq
}

/** @param {object} left Left entry. @param {object} right Right entry. @returns {number} Timeline order. */
function compareEntries(left, right) {
  return sortKey(left) - sortKey(right) || left.seq - right.seq || left.id.localeCompare(right.id)
}

/**
 * Build the complete internal timeline (session streams plus orchestrate batches).
 * @param {unknown[]} events Ordered session log.
 * @param {{ delegateLookup?: unknown, batches?: unknown, hasOrchestrateSource?: unknown }} options Merge options.
 * @returns {{ entries: object[], headSeq: number, hasOrchestrateSource: boolean }} Model.
 */
function buildModel(events, options = {}) {
  const scan = scanSession(events, options.delegateLookup)
  const entries = scan.entries.map((entry) => {
    const replyText = scan.replies.get(entry.turn) ?? ''
    return { ...entry, replyText, replyPreview: oneLine(replyText, PREVIEW_CHARS) }
  })
  const batches = Array.isArray(options.batches) ? options.batches : []
  const byId = new Map()
  for (const raw of batches) {
    const entry = batchEntry(raw)
    if (entry !== null) byId.set(entry.id, entry)
  }
  entries.push(...byId.values())
  entries.sort(compareEntries)
  const hasOrchestrateSource = options.hasOrchestrateSource === undefined
    ? batches.length > 0
    : options.hasOrchestrateSource === true
  return { entries, headSeq: scan.headSeq, hasOrchestrateSource }
}

/** @param {object} entry Internal entry. @returns {DigestIndexItem} Wire summary item. */
function summaryOf(entry) {
  const item = {
    id: entry.id,
    kind: entry.kind,
    seq: entry.seq,
    timestampMs: entry.timestampMs,
    turn: entry.turn,
    title: entry.title,
    subtitle: entry.subtitle,
  }
  if (entry.kind === 'delegate') item.childId = entry.childId
  if (entry.kind === 'orchestrate') item.batchId = entry.batchId
  item.preview = entry.preview
  item.replyPreview = entry.replyPreview
  if (entry.kind === 'delegate' && entry.hasOmittedClosing === true) item.hasOmittedClosing = true
  return item
}

/**
 * Filter the log to events up to and including one sequence number.
 * @param {unknown[]} events Full session log.
 * @param {number} afterSeq Inclusive upper bound.
 * @returns {unknown[]} Prefix used as the incremental baseline.
 */
function eventsUpTo(events, afterSeq) {
  if (!Array.isArray(events)) return []
  return events.filter((event) => {
    const seq = eventSeq(event)
    return seq === undefined || seq <= afterSeq
  })
}

/**
 * Build the session digest index, optionally filtered for incremental polling.
 * With `afterSeq > 0`, user/delegate entries appear when they are new (`seq > afterSeq`)
 * or when their turn's final reply preview changed since the prefix baseline. Every
 * completed orchestrate batch is returned so the client can merge by stable id.
 * @param {unknown[]} events Ordered parent session events.
 * @param {object} [options] Digest options.
 * @param {string} [options.sessionId] Session id echoed in the result.
 * @param {number} [options.afterSeq] Last seen sequence for incremental polling.
 * @param {(childId: string) => ({ agentName?: string, name?: string, label?: string } | undefined)} [options.delegateLookup] Optional delegate metadata lookup.
 * @param {Array<object>} [options.batches] Completed orchestrate batch descriptors.
 * @param {boolean} [options.hasOrchestrateSource] Explicit source availability flag.
 * @returns {{ sessionId: string, headSeq: number, hasOrchestrateSource: boolean, items: DigestIndexItem[] }} Digest index.
 */
export function buildSessionDigest(events, options = {}) {
  const model = buildModel(events, options)
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId : ''
  const afterSeq = options.afterSeq
  let entries = model.entries
  if (typeof afterSeq === 'number' && Number.isFinite(afterSeq) && afterSeq > 0) {
    const baseline = scanSession(eventsUpTo(events, afterSeq), options.delegateLookup)
    const previousPreviews = new Map(baseline.entries.map((entry) => {
      const reply = baseline.replies.get(entry.turn) ?? ''
      return [entry.id, oneLine(reply, PREVIEW_CHARS)]
    }))
    entries = entries.filter((entry) => {
      if (entry.kind === 'orchestrate') return true
      if (entry.seq > afterSeq) return true
      const previous = previousPreviews.get(entry.id)
      return previous !== undefined && previous !== entry.replyPreview
    })
  }
  return {
    sessionId,
    headSeq: model.headSeq,
    hasOrchestrateSource: model.hasOrchestrateSource,
    items: entries.map(summaryOf),
  }
}

/**
 * Build one detail view, truncating each body field independently to `maxDetailChars`.
 * @param {unknown[]} events Ordered parent session events.
 * @param {object} [options] Detail options.
 * @param {string} options.itemId Stable digest item id.
 * @param {string} [options.sessionId] Session id (accepted for symmetry with the index builder).
 * @param {(childId: string) => object | undefined} [options.delegateLookup] Optional delegate metadata lookup.
 * @param {Array<object>} [options.batches] Completed orchestrate batch descriptors.
 * @param {number} [options.maxDetailChars=120000] Per-field character cap.
 * @returns {DigestDetail | null} Detail view, or null when no item has this id.
 */
export function buildDigestDetail(events, options = {}) {
  if (typeof options.itemId !== 'string' || options.itemId === '') return null
  const model = buildModel(events, options)
  const entry = model.entries.find((candidate) => candidate.id === options.itemId)
  if (entry === undefined) return null
  const limit = Number.isSafeInteger(options.maxDetailChars) && options.maxDetailChars > 0
    ? options.maxDetailChars : DIGEST_MAX_DETAIL_CHARS
  const sourceText = truncate(entry.sourceText, limit)
  const replyText = truncate(entry.replyText, limit)
  return {
    ...summaryOf(entry),
    sourceText: sourceText.value,
    replyText: replyText.value,
    truncated: sourceText.truncated || replyText.truncated,
  }
}

/** @param {string} text Source text. @param {number} limit Positive character cap. @returns {{ value: string, truncated: boolean }} Bounded text. */
function truncate(text, limit) {
  const value = typeof text === 'string' ? text : ''
  if (value.length <= limit) return { value, truncated: false }
  return { value: value.slice(0, limit), truncated: true }
}

/**
 * Input parser for the single named `input` wire parameter. The service validates
 * shapes and returns `{ ok: false, error }` for malformed requests, so this codec
 * keeps JSON-safe values intact while Typert enforces transport JSON at the boundary.
 * @param {unknown} value Raw wire input.
 * @returns {unknown} The same value.
 */
export function parseDigestListInput(value) { return value }

/** @param {unknown} value Raw wire input. @returns {unknown} The same value. */
export function parseDigestDetailInput(value) { return value }

/** @param {unknown} value Candidate result. @returns {object} The validated list result. */
export function parseDigestListResult(value) {
  if (!isObject(value)) throw new TypeError('digest list result must be an object')
  if (value.ok === false) {
    if (typeof value.error !== 'string') throw new TypeError('digest list failure requires a string error')
    return value
  }
  if (value.ok !== true) throw new TypeError('digest list result ok must be boolean')
  if (typeof value.sessionId !== 'string') throw new TypeError('digest list sessionId must be a string')
  if (typeof value.headSeq !== 'number' || !Number.isFinite(value.headSeq)) throw new TypeError('digest list headSeq must be a number')
  if (typeof value.hasOrchestrateSource !== 'boolean') throw new TypeError('digest list hasOrchestrateSource must be boolean')
  if (!Array.isArray(value.items)) throw new TypeError('digest list items must be an array')
  return value
}

/** @param {unknown} value Candidate result. @returns {object} The validated detail result. */
export function parseDigestDetailResult(value) {
  if (!isObject(value)) throw new TypeError('digest detail result must be an object')
  if (value.ok === false) {
    if (typeof value.error !== 'string') throw new TypeError('digest detail failure requires a string error')
    return value
  }
  if (value.ok !== true) throw new TypeError('digest detail result ok must be boolean')
  if (!isObject(value.item)) throw new TypeError('digest detail item must be an object')
  return value
}

/** @param {string} typeSymbol Non-empty Typert symbol. @param {Function} parse Boundary parser. @returns {object} Strict codec. */
function codec(typeSymbol, parse) {
  return { mode: 'strict', typeSymbol, create: () => ({ parse }) }
}

/** @param {string} name Wire parameter name. @param {string} typeSymbol Typert symbol. @param {Function} parse Parser. @returns {object} JSON parameter descriptor. */
function parameter(name, typeSymbol, parse) {
  return { name, wire: name, source: 'json', codec: codec(typeSymbol, parse) }
}

/**
 * Build the two direct-invocation descriptors shared by host registration and clients.
 * Each method takes one `input` object parameter and returns a `{ ok, ... }` envelope.
 * @returns {object[]} Fresh Typert invocation descriptors for listDigest and getDigestDetail.
 */
export function createDigestRemoteDescriptors() {
  return [
    {
      id: `${DIGEST_REMOTE_NAMESPACE}.listDigest`,
      service: DIGEST_REMOTE_NAMESPACE,
      namespace: DIGEST_REMOTE_NAMESPACE,
      method: 'listDigest',
      invocation: { kind: 'direct' },
      parameters: [parameter('input', 'OrchestratorDigestListInput', parseDigestListInput)],
      result: codec('OrchestratorDigestListResult', parseDigestListResult),
    },
    {
      id: `${DIGEST_REMOTE_NAMESPACE}.getDigestDetail`,
      service: DIGEST_REMOTE_NAMESPACE,
      namespace: DIGEST_REMOTE_NAMESPACE,
      method: 'getDigestDetail',
      invocation: { kind: 'direct' },
      parameters: [parameter('input', 'OrchestratorDigestDetailInput', parseDigestDetailInput)],
      result: codec('OrchestratorDigestDetailResult', parseDigestDetailResult),
    },
  ]
}
