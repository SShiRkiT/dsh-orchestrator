/**
 * Child session turn log index and per-turn lossless text extraction.
 *
 * Pure functions only: no host imports, clocks, timers, or shared mutable state.
 * Unlike the host `AssistantOutputFold` (which overwrites the previous turn's
 * closing text when a nudge opens a new turn with a tiny acknowledgement), this
 * index groups events by `turn`, never clears `closingText` on tool-call-only
 * assistant messages, and also captures `send_message` bodies (`omitClosingText`
 * safe). Consumed by `delegate_status(action: "result", childId, turn?)`.
 */

import {
  SUPERVISE_SOURCE_KIND,
  REPEAT_TOOL_REMINDER_SOURCE_KIND,
  asNumber,
  eventName,
  eventData,
  eventSeq,
  toolName,
  toolArgs,
  oneLine,
  callIdentity,
  normalizeTurnEnd,
} from './supervision-log.js'
import { isEnglish, pickLocale, resolveLocale } from './locale.js'

const DEFAULT_PAGE_SIZE = 12000
const MIN_PAGE_SIZE = 16
const MAX_PAGE_SIZE = 16000
const DEFAULT_LIMIT = 20
const PREVIEW_CHARS = 100

const INDEXED_EVENT_TYPES = new Set([
  'turn/start', 'user/message', 'assistant/message', 'tool/call', 'turn/end',
])

const RUNTIME_SOURCE_KINDS = new Set([
  'time-context', 'runtime-context', 'runtime', REPEAT_TOOL_REMINDER_SOURCE_KIND,
])

/**
 * @typedef {Object} ChildSentMessage
 * @property {string | null} to Recipient agent id when provided in arguments.
 * @property {string} text Verbatim non-empty `message` argument.
 * @property {string | null} callId Tool call identity used to match `tool/result`.
 * @property {boolean} [isError] Set to `true` when a matching tool result reports failure.
 */

/**
 * @typedef {Object} ChildTurnEntry
 * @property {number} turn Positive turn number.
 * @property {string} closingText Latest non-empty assistant text in this turn (verbatim).
 * @property {ChildSentMessage[]} sentMessages Non-empty `send_message` payloads sent in this turn.
 * @property {boolean} hasSendMessage Whether at least one non-empty `send_message` was recorded.
 * @property {'parent-message' | 'supervision' | 'settlement' | 'user' | 'other' | null} triggerKind
 *   Kind of the first non-runtime `user/message` in this turn, or `null` when none was seen.
 * @property {ReturnType<typeof normalizeTurnEnd> | null} stopReason Normalized `turn/end` reason, `null` if unclosed.
 * @property {number} chars Primary length metric: `max(closingText.length, lastSentText.length)`.
 * @property {string} preview Compact single-line preview of at most 100 characters.
 */

/**
 * Extract text from string or `{ type: 'text', text }` content blocks; ignores tool blocks.
 * @param {unknown} content Message `content` field.
 * @returns {string} Concatenated verbatim text.
 */
function textBlocksText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      text += block.text
    }
  }
  return text
}

/**
 * Read assistant closing text from `data.message.content` text blocks.
 * @param {Record<string, unknown>} data Event payload.
 * @returns {string} Concatenated text blocks (`''` when the message is tool-call only).
 */
function assistantClosingText(data) {
  const message = data.message !== null && typeof data.message === 'object' ? data.message : data
  return textBlocksText(message.content ?? data.content)
}

/**
 * Normalize a positive integer turn number.
 * @param {unknown} value Candidate turn value.
 * @returns {number | undefined} Positive safe integer or `undefined`.
 */
function positiveTurnNumber(value) {
  const num = asNumber(value)
  return num !== undefined && Number.isSafeInteger(num) && num > 0 ? num : undefined
}

/**
 * Resolve an event's turn number: prefer `data.turn`, else the latest `turn/start` turn.
 * @param {string | undefined} type Event name.
 * @param {Record<string, unknown>} data Event payload.
 * @param {{ currentTurn: number | null, maxTurn: number }} state Mutable scan cursor.
 * @returns {number} Resolved turn number.
 */
function turnNumberFor(type, data, state) {
  const explicit = positiveTurnNumber(data.turn)
  if (type === 'turn/start') {
    const turn = explicit ?? state.maxTurn + 1
    state.currentTurn = turn
    state.maxTurn = Math.max(state.maxTurn, turn)
    return turn
  }
  const turn = explicit ?? state.currentTurn ?? 1
  if (explicit !== undefined) state.currentTurn = turn
  state.maxTurn = Math.max(state.maxTurn, turn)
  return turn
}

/**
 * Get or create the accumulator for one turn.
 * @param {Map<number, ChildTurnEntry>} byTurn Turn map.
 * @param {number} turn Turn number.
 * @returns {ChildTurnEntry} Mutable turn accumulator.
 */
function ensureTurn(byTurn, turn) {
  let entry = byTurn.get(turn)
  if (entry === undefined) {
    entry = {
      turn,
      closingText: '',
      sentMessages: [],
      hasSendMessage: false,
      triggerKind: null,
      stopReason: null,
      chars: 0,
      preview: '',
    }
    byTurn.set(turn, entry)
  }
  return entry
}

/**
 * Classify a `user/message` source into a trigger kind; runtime context returns `null`.
 * @param {unknown} source Message `source` metadata.
 * @param {string | undefined} parentId Expected parent session id, if known.
 * @returns {ChildTurnEntry['triggerKind']} Trigger kind or `null` for runtime context.
 */
function triggerKindOf(source, parentId) {
  const kind = typeof source?.kind === 'string' ? source.kind : ''
  if (RUNTIME_SOURCE_KINDS.has(kind)) return null
  if (kind === 'agent-message') {
    const sender = typeof source?.senderSessionId === 'string' ? source.senderSessionId : ''
    if (parentId && sender !== '' && sender !== parentId) return 'other'
    return 'parent-message'
  }
  if (kind === SUPERVISE_SOURCE_KIND) return 'supervision'
  if (kind === 'subagent-settled') return 'settlement'
  if (kind === '' || kind === 'user') return 'user'
  return 'other'
}

/**
 * Record the first non-runtime user message source of a turn (`data` is the message).
 * @param {ChildTurnEntry} entry Turn accumulator.
 * @param {Record<string, unknown>} data Event payload (message object directly on `data`).
 * @param {string | undefined} parentId Expected parent session id.
 */
function observeUserMessage(entry, data, parentId) {
  if (entry.triggerKind !== null) return
  const source = data.source ?? data.message?.source
  const kind = triggerKindOf(source, parentId)
  if (kind !== null) entry.triggerKind = kind
}

/**
 * Normalize a tool call identity to a non-empty string or `null`.
 * @param {Record<string, unknown>} data Event payload.
 * @returns {string | null} Normalized call id.
 */
function normalizeCallId(data) {
  const id = callIdentity(data)
  if (typeof id === 'string' && id !== '') return id
  if (typeof id === 'number' && Number.isFinite(id)) return String(id)
  return null
}

/**
 * Record a non-empty `send_message` `tool/call` on its turn.
 * @param {ChildTurnEntry} entry Turn accumulator.
 * @param {unknown} event `tool/call` event.
 * @param {Record<string, unknown>} data Event payload.
 * @param {Map<string, ChildSentMessage>} callsById Lookup from call id to sent message.
 */
function observeToolCall(entry, event, data, callsById) {
  if (toolName(event) !== 'send_message') return
  const args = toolArgs(event)
  const params = args !== null && typeof args === 'object' ? args : {}
  const message = typeof params.message === 'string' ? params.message : ''
  if (message.trim() === '') return
  const to = typeof params.agent === 'string' && params.agent !== '' ? params.agent
    : typeof params.to === 'string' && params.to !== '' ? params.to : null
  const callId = normalizeCallId(data)
  const item = { to, text: message, callId }
  entry.sentMessages.push(item)
  entry.hasSendMessage = true
  if (callId !== null) callsById.set(callId, item)
}

/**
 * Whether a `tool/result` or `tool/error` event explicitly reports tool failure.
 * @param {unknown} event Tool result event.
 * @returns {boolean} `true` when flagged as an error.
 */
function isToolResultError(event) {
  if (eventName(event) === 'tool/error') return true
  const data = eventData(event)
  return data.isError === true || data.is_error === true ||
    data.result?.isError === true || data.result?.is_error === true ||
    data.message?.isError === true
}

/**
 * Mark the matching `send_message` entry `isError: true` when its result failed.
 * @param {unknown} event Tool result event.
 * @param {Map<string, ChildSentMessage>} callsById Lookup from call id to sent message.
 */
function observeToolResult(event, callsById) {
  if (!isToolResultError(event)) return
  const callId = normalizeCallId(eventData(event))
  if (callId === null) return
  const item = callsById.get(callId)
  if (item !== undefined) item.isError = true
}

/**
 * Compute derived `chars` and compact `preview` fields on a turn entry.
 * @param {ChildTurnEntry} entry Turn entry.
 * @returns {ChildTurnEntry} The same entry with `chars` and `preview` populated.
 */
function finalizeTurn(entry) {
  const lastSentText = entry.sentMessages.at(-1)?.text ?? ''
  entry.chars = Math.max(entry.closingText.length, lastSentText.length)
  const previewSource = entry.closingText.trim() !== '' ? entry.closingText : lastSentText
  entry.preview = oneLine(previewSource.replace(/\s+/g, ' ').trim(), PREVIEW_CHARS)
  return entry
}

/**
 * Build a per-turn index of a child's session log in one pass ordered by `seq`.
 *
 * @param {unknown[]} events Session log events (online `log` or `sessionQuery` events).
 * @param {{ parentId?: string }} [options] Optional parent session id to disambiguate `agent-message`.
 * @returns {ChildTurnEntry[]} Turn entries sorted by `turn` ascending.
 */
export function indexChildTurns(events, { parentId } = {}) {
  if (!Array.isArray(events) || events.length === 0) return []
  const ordered = events
    .filter((event) => event !== null && typeof event === 'object')
    .slice()
    .sort((a, b) => (eventSeq(a) ?? Number.MAX_SAFE_INTEGER) - (eventSeq(b) ?? Number.MAX_SAFE_INTEGER))
  const state = { byTurn: new Map(), currentTurn: null, maxTurn: 0, callsById: new Map() }

  for (const event of ordered) {
    const type = eventName(event)
    const data = eventData(event)
    if (type === 'tool/result' || type === 'tool/error') {
      observeToolResult(event, state.callsById)
      continue
    }
    if (!INDEXED_EVENT_TYPES.has(type)) continue
    const entry = ensureTurn(state.byTurn, turnNumberFor(type, data, state))
    if (type === 'assistant/message') {
      const text = assistantClosingText(data)
      if (text.trim() !== '') entry.closingText = text
    } else if (type === 'tool/call') {
      observeToolCall(entry, event, data, state.callsById)
    } else if (type === 'user/message') {
      observeUserMessage(entry, data, typeof parentId === 'string' ? parentId : undefined)
    } else if (type === 'turn/end') {
      entry.stopReason = normalizeTurnEnd(event)
    }
  }

  return [...state.byTurn.values()].sort((a, b) => a.turn - b.turn).map(finalizeTurn)
}

/**
 * Check whether a turn has substantive prior delivery worth recovering.
 * @param {ChildTurnEntry} turn Turn entry.
 * @returns {boolean} `true` when `chars >= 200` or a non-empty `send_message` exists.
 */
function hasSubstantiveDelivery(turn) {
  if (turn.chars >= 200) return true
  const sent = Array.isArray(turn.sentMessages) ? turn.sentMessages : []
  return turn.hasSendMessage === true || sent.some((item) => typeof item?.text === 'string' && item.text.trim() !== '')
}

/**
 * Detect the classic swallowed-report pattern: a substantial turn followed by a
 * short (`chars < 80`) reply triggered by a `'parent-message'`. Returns the most
 * recent matching adjacent pair, or `null`.
 *
 * @param {ChildTurnEntry[]} turns Turn entries produced by `indexChildTurns`.
 * @returns {{ likelyTurn: number, latestTurn: number, likelyChars: number, latestChars: number } | null}
 *   Suspected report turn and swallowing turn metadata, or `null` when not detected.
 */
export function detectSwallowedReport(turns) {
  if (!Array.isArray(turns) || turns.length < 2) return null
  for (let index = turns.length - 1; index >= 1; index -= 1) {
    const latest = turns[index]
    const likely = turns[index - 1]
    if (latest?.triggerKind !== 'parent-message' || !(latest.chars < 80)) continue
    if (hasSubstantiveDelivery(likely)) {
      return {
        likelyTurn: likely.turn,
        latestTurn: latest.turn,
        likelyChars: likely.chars,
        latestChars: latest.chars,
      }
    }
  }
  return null
}

/**
 * Build a compact structured summary of one turn for index `details.turns`.
 * @param {ChildTurnEntry} turn Turn entry.
 * @returns {{ turn: number, triggerKind: string | null, chars: number, hasSendMessage: boolean, stopReason: string | null, preview: string }}
 */
function summarizeTurn(turn) {
  return {
    turn: turn.turn,
    triggerKind: turn.triggerKind,
    chars: turn.chars,
    hasSendMessage: turn.hasSendMessage,
    stopReason: turn.stopReason?.kind ?? null,
    preview: turn.preview,
  }
}

/**
 * Format a compact multi-turn index with a top swallowed-report notice when present.
 *
 * @param {ChildTurnEntry[]} turns Turn entries produced by `indexChildTurns`.
 * @param {{ childId: string, limit?: number }} options Child id and max recent turns shown (default 20).
 * @returns {{ text: string, details: { childId: string | null, totalTurns: number, limit: number,
 *   turns: Array<object>, swallowedReport: ReturnType<typeof detectSwallowedReport> } }} Rendered text and details.
 */
export function formatChildTurnIndex(turns, { childId, limit = DEFAULT_LIMIT, locale } = {}) {
  const loc = resolveLocale(locale)
  const en = loc === 'en'
  const list = Array.isArray(turns) ? turns : []
  const normalizedLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_LIMIT
  const shown = list.slice(-normalizedLimit)
  const swallowedReport = detectSwallowedReport(list)
  const idLabel = typeof childId === 'string' && childId.trim() !== '' ? childId : 'unknown'
  const lines = []

  if (swallowedReport !== null) {
    lines.push(en
      ? `Note: Turn ${swallowedReport.likelyTurn} delivery (${swallowedReport.likelyChars} chars) may have been superseded by the short turn ${swallowedReport.latestTurn} reply ` +
        `(${swallowedReport.latestChars} chars, triggered by parent-message); read the full turn ${swallowedReport.likelyTurn} output via delegate_status(action: "result", childId: "${idLabel}", turn: ${swallowedReport.likelyTurn}).`
      : `提醒：第 ${swallowedReport.likelyTurn} 轮交付（${swallowedReport.likelyChars} 字）疑似被第 ${swallowedReport.latestTurn} 轮短回复` +
        `（${swallowedReport.latestChars} 字，parent-message 触发）覆盖；可用 delegate_status(action: "result", childId: "${idLabel}", turn: ${swallowedReport.likelyTurn}) 读取第 ${swallowedReport.likelyTurn} 轮完整原文。`)
  }
  if (en) {
    lines.push(
      `Subagent ${idLabel} turn index: ${list.length} total turn(s), showing ${shown.length} (ascending by turn).`,
      `Extract full output for a turn: delegate_status(action: "result", childId: "${idLabel}", turn: N).`,
    )
  } else {
    lines.push(
      `子代理 ${idLabel} 回合索引：共 ${list.length} 轮，显示 ${shown.length} 轮（按轮号升序）。`,
      `按轮提取完整原文：delegate_status(action: "result", childId: "${idLabel}", turn: N)。`,
    )
  }
  if (shown.length === 0) {
    lines.push(en ? '(No indexable turn records yet.)' : '（暂无可索引的回合记录。）')
  } else {
    for (const turn of shown) {
      const sentCount = Array.isArray(turn.sentMessages) ? turn.sentMessages.length : 0
      lines.push(en
        ? `Turn ${turn.turn} | trigger ${turn.triggerKind ?? 'unknown'} | body ${turn.chars} chars | ` +
          `send_message ${sentCount} | end ${turn.stopReason?.kind ?? 'open'} | ${turn.preview || '(no text preview)'}`
        : `第 ${turn.turn} 轮 | 触发 ${turn.triggerKind ?? 'unknown'} | 正文 ${turn.chars} 字 | ` +
          `send_message ${sentCount} 条 | 结束 ${turn.stopReason?.kind ?? '未闭合'} | ${turn.preview || '（无文本预览）'}`)
    }
  }

  return {
    text: lines.join('\n'),
    details: {
      childId: typeof childId === 'string' ? childId : null,
      totalTurns: list.length,
      limit: normalizedLimit,
      turns: shown.map(summarizeTurn),
      swallowedReport,
    },
  }
}

/**
 * Render the full sectioned original document for one turn.
 * @param {ChildTurnEntry} entry Target turn entry.
 * @returns {string} Complete lossless text containing both closing text and `send_message` bodies.
 */
function renderTurnDocument(entry, locale) {
  const en = isEnglish(locale)
  const closingBody = entry.closingText.trim() !== ''
    ? entry.closingText
    : (en ? '(No assistant/message text body in this turn)' : '（本轮无 assistant/message 文本正文）')
  const parts = [en
    ? `[assistant/message closing body]\n${closingBody}`
    : `【assistant/message 收尾正文】\n${closingBody}`]

  if (Array.isArray(entry.sentMessages) && entry.sentMessages.length > 0) {
    const blocks = entry.sentMessages.map((item, index) => {
      const meta = [`to=${item.to ?? 'null'}`, `callId=${item.callId ?? 'null'}`]
      if (item.isError === true) meta.push('isError=true')
      return `[send_message #${index + 1} | ${meta.join(' | ')}]\n${item.text}`
    })
    parts.push(en
      ? `[send_message bodies (${entry.sentMessages.length})]\n${blocks.join('\n\n')}`
      : `【send_message 正文（共 ${entry.sentMessages.length} 条）】\n${blocks.join('\n\n')}`)
  } else {
    parts.push(en
      ? '[send_message bodies]\n(No non-empty send_message bodies in this turn)'
      : '【send_message 正文】\n（本轮无非空 send_message 正文）')
  }
  return parts.join('\n\n')
}

/**
 * Describe available turns for a clear missing-turn error message.
 * @param {ChildTurnEntry[]} list Available turn entries.
 * @returns {string} Human-readable available turn range / list.
 */
function describeAvailableTurns(list, locale) {
  const en = isEnglish(locale)
  const numbers = list.map((t) => t?.turn).filter((n) => Number.isSafeInteger(n)).sort((a, b) => a - b)
  if (numbers.length === 0) return en ? '(no turns available; subagent has no recorded turns)' : '（无可用轮次，该子代理暂无回合记录）'
  const min = numbers[0]
  const max = numbers[numbers.length - 1]
  if (en) {
    if (numbers.length <= 20) return `${numbers.join(', ')} (${numbers.length} total, range ${min}..${max})`
    return `${min}..${max} (${numbers.length} total, recent: ${numbers.slice(-10).join(', ')})`
  }
  if (numbers.length <= 20) return `${numbers.join('、')}（共 ${numbers.length} 轮，范围 ${min}..${max}）`
  return `${min}..${max}（共 ${numbers.length} 轮，最近轮次：${numbers.slice(-10).join('、')}）`
}

/**
 * Extract one turn's full `closingText` and `send_message` bodies, paged with the
 * same `offset` / `pageSize` (16..16000, default 12000) / `nextOffset` contract as
 * `delegate_status(action: "result")`. Concatenating `text` pages from `offset: 0`
 * while following `details.nextOffset` until `null` reproduces the sectioned original.
 *
 * @param {ChildTurnEntry[]} turns Turn entries produced by `indexChildTurns`.
 * @param {{ childId: string, turn: number, offset?: number, pageSize?: number }} options Extraction and paging options.
 * @returns {{ text: string, details: object }} Page slice (`text`) and paging/extraction metadata (`details`).
 * @throws {Error} When `turn` is absent from `turns`, or `offset` / `pageSize` is invalid.
 */
export function formatChildTurnResult(turns, { childId, turn, offset = 0, pageSize = DEFAULT_PAGE_SIZE, locale } = {}) {
  const loc = resolveLocale(locale)
  const en = loc === 'en'
  if (!Number.isSafeInteger(pageSize) || pageSize < MIN_PAGE_SIZE || pageSize > MAX_PAGE_SIZE) {
    throw new Error(pickLocale(loc,
      `pageSize 必须是 ${MIN_PAGE_SIZE}..${MAX_PAGE_SIZE} 之间的整数。`,
      `pageSize must be an integer between ${MIN_PAGE_SIZE} and ${MAX_PAGE_SIZE}.`))
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error(pickLocale(loc, 'offset 必须是非负整数。', 'offset must be a non-negative integer.'))
  }

  const list = Array.isArray(turns) ? turns : []
  const entry = list.find((item) => item?.turn === turn)
  const idLabel = typeof childId === 'string' && childId.trim() !== '' ? childId : 'unknown'
  if (entry === undefined) {
    const swallowed = detectSwallowedReport(list)
    const hint = swallowed !== null
      ? (en
        ? ` (Note: turn ${swallowed.likelyTurn} may contain a superseded ${swallowed.likelyChars}-char report.)`
        : `（提示：第 ${swallowed.likelyTurn} 轮可能保存有被覆盖的 ${swallowed.likelyChars} 字报告。）`)
      : ''
    throw new Error(en
      ? `Turn ${String(turn)} was not found for subagent ${idLabel} (turn must be an existing integer turn number). ` +
        `Available turns: ${describeAvailableTurns(list, loc)}.${hint}`
      : `未找到子代理 ${idLabel} 的第 ${String(turn)} 轮记录（turn 须为存在的整数轮号）。` +
        `可用轮次：${describeAvailableTurns(list, loc)}。${hint}`)
  }

  const fullText = renderTurnDocument(entry, loc)
  const totalChars = fullText.length
  if (offset > totalChars) {
    throw Object.assign(
      new Error(pickLocale(loc,
        `offset ${offset} 超出第 ${entry.turn} 轮正文总长度 totalChars=${totalChars}；请从 0 或上一页 nextOffset 继续读取。`,
        `offset ${offset} exceeds turn ${entry.turn} total length totalChars=${totalChars}; resume from 0 or the previous nextOffset.`)),
      { code: 'OFFSET_OUT_OF_RANGE' },
    )
  }
  const end = Math.min(totalChars, offset + pageSize)
  const text = fullText.slice(offset, end)
  const nextOffset = end < totalChars ? end : null

  return {
    text,
    details: {
      action: 'result',
      childId: typeof childId === 'string' ? childId : null,
      turn: entry.turn,
      offset,
      pageSize,
      limit: pageSize,
      totalChars,
      nextOffset,
      complete: nextOffset === null,
      chars: entry.chars,
      closingChars: entry.closingText.length,
      hasSendMessage: entry.hasSendMessage,
      sentCount: Array.isArray(entry.sentMessages) ? entry.sentMessages.length : 0,
      closingText: entry.closingText,
      sentMessages: entry.sentMessages,
      text,
    },
  }
}

/**
 * Extract plain assistant text from an in-memory message, content-block array, or string.
 * @param {unknown} lastAssistantMessage Last assistant message in memory.
 * @returns {string} Verbatim text (empty string when absent).
 */
function fallbackMessageText(lastAssistantMessage) {
  if (typeof lastAssistantMessage === 'string') return lastAssistantMessage
  if (Array.isArray(lastAssistantMessage)) return textBlocksText(lastAssistantMessage)
  if (lastAssistantMessage === null || typeof lastAssistantMessage !== 'object') return ''
  if (lastAssistantMessage.content !== undefined) return textBlocksText(lastAssistantMessage.content)
  if (lastAssistantMessage.message !== undefined) return fallbackMessageText(lastAssistantMessage.message)
  if (typeof lastAssistantMessage.text === 'string') return lastAssistantMessage.text
  return ''
}

/**
 * Build a one-element `ChildTurnEntry[]` fallback from the last in-memory assistant
 * message when `sessionQuery` / session logs are unavailable, so callers can feed
 * the result directly into `formatChildTurnIndex` / `formatChildTurnResult`.
 * Returns `[]` when the message carries no non-empty text.
 *
 * @param {unknown} lastAssistantMessage Last assistant message, content blocks, or string.
 * @param {{ turn?: number }} [options] Optional known turn number (defaults to `message.turn` or `1`).
 * @returns {ChildTurnEntry[]} Zero or one synthetic turn entry.
 */
export function fallbackTurnFromLastMessage(lastAssistantMessage, { turn } = {}) {
  const text = fallbackMessageText(lastAssistantMessage)
  if (text.trim() === '') return []
  const turnNo = positiveTurnNumber(turn) ??
    positiveTurnNumber(lastAssistantMessage && typeof lastAssistantMessage === 'object' ? lastAssistantMessage.turn : undefined) ?? 1
  const entry = finalizeTurn({
    turn: turnNo,
    closingText: text,
    sentMessages: [],
    hasSendMessage: false,
    triggerKind: null,
    stopReason: null,
    chars: 0,
    preview: '',
  })
  return [entry]
}
