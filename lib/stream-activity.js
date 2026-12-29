/**
 * In-memory live stream activity tracker for DSH 0.4.0 `agent/assistant-stream`.
 *
 * DSH 0.4.0 never appends stream deltas to `session.log`; only attempt results land
 * there. The host emits every live frame on `agent/assistant-stream`, so this module
 * keeps one bounded snapshot per running child and formats concise bilingual summaries.
 * Reasoning, text, and tool-argument buffers carry independent limits so a long
 * reasoning stream can never inflate status output or patrol notice budgets.
 */

import { isEnglish } from './locale.js'
import { asNumber, clip, nonNegativeInteger, positiveNumber } from './supervision-log.js'

export const DEFAULT_REASONING_EXCERPT_TOKENS = 200
export const DEFAULT_TEXT_EXCERPT_CHARS = 90
export const DEFAULT_TOOL_TARGET_CHARS = 48
export const DEFAULT_REASONING_TAIL_CHARS = 8192
export const DEFAULT_TEXT_TAIL_CHARS = 400
export const DEFAULT_TOOL_ARGS_HEAD_CHARS = 400
export const DEFAULT_STREAM_STALE_MS = 180_000

const TOOL_TARGET_KEYS = ['path', 'file_path', 'filePath', 'target', 'command', 'description']
const PHASES = new Set(['reasoning', 'text', 'tool-call'])
const RECONNECTED_ZH = '已重连'
const RECONNECTED_EN = 'reconnected'
const AWAITING_ZH = '已重连并等待首包'
const AWAITING_EN = 'retry sent, awaiting first chunk'

function splitLimit(values) {
  const [primary, fallback] = values
  if (Number.isFinite(primary) && primary > 0) return Math.floor(primary)
  if (Number.isFinite(fallback) && fallback > 0) return Math.floor(fallback)
  return undefined
}

function keepTail(text, limit) {
  return text.length <= limit ? text : text.slice(-limit)
}

function keepHead(text, limit) {
  return text.length <= limit ? text : text.slice(0, limit)
}

function freshState(at) {
  return {
    active: true,
    attemptId: undefined,
    turn: undefined,
    step: undefined,
    startedAt: at,
    lastEventAt: at,
    lastChunkAt: undefined,
    lastTextChunkAt: undefined,
    endedAt: undefined,
    outcome: undefined,
    chunkCount: 0,
    reasoningChunks: 0,
    textChunks: 0,
    toolCallChunks: 0,
    reasoningChars: 0,
    textChars: 0,
    toolArgsChars: 0,
    phase: 'connecting',
    toolName: '',
    reasoningTail: '',
    textTail: '',
    toolArgsHead: '',
  }
}

/**
 * Create a bounded in-memory tracker keyed by child id.
 * @param {{ now?: () => number, maxTailChars?: number, maxReasoningTailChars?: number, maxTextTailChars?: number, maxToolArgsHeadChars?: number }} [options] Clock and independent buffer limits.
 * @returns {{ observeFrame: (childId: string, frame: object) => void, get: (childId: string) => object | undefined, forget: (childId: string) => void, clear: () => void }} Tracker instance.
 */
export function createStreamActivityTracker({
  now = () => Date.now(),
  maxTailChars,
  maxReasoningTailChars,
  maxTextTailChars,
  maxToolArgsHeadChars,
} = {}) {
  const records = new Map()
  const reasoningLimit = splitLimit([maxReasoningTailChars, maxTailChars]) ?? DEFAULT_REASONING_TAIL_CHARS
  const textLimit = splitLimit([maxTextTailChars, maxTailChars]) ?? DEFAULT_TEXT_TAIL_CHARS
  const toolArgsLimit = splitLimit([maxToolArgsHeadChars, maxTailChars]) ?? DEFAULT_TOOL_ARGS_HEAD_CHARS
  const clock = () => {
    try {
      const value = now()
      return Number.isFinite(value) ? value : Date.now()
    } catch {
      return Date.now()
    }
  }

  const stateForChunk = (childId, frame, at) => {
    const existing = records.get(childId)
    const sameAttempt = existing !== undefined && (
      existing.attemptId === undefined || frame.attemptId === undefined || existing.attemptId === frame.attemptId
    )
    if (sameAttempt) {
      existing.active = true
      return existing
    }
    const created = freshState(at)
    created.attemptId = frame.attemptId
    records.set(childId, created)
    return created
  }

  const observeStart = (childId, frame) => {
    const state = freshState(clock())
    state.attemptId = frame.attemptId
    state.turn = frame.turn
    state.step = frame.step
    records.set(childId, state)
  }

  const observeChunk = (childId, frame, at) => {
    const state = stateForChunk(childId, frame, at)
    state.chunkCount += 1
    state.lastEventAt = at
    state.lastChunkAt = at
    const chunk = frame.chunk
    if (chunk === null || typeof chunk !== 'object') return
    switch (chunk.type) {
      case 'block-start':
        if (PHASES.has(chunk.blockType)) state.phase = chunk.blockType
        if (chunk.blockType === 'tool-call') {
          state.toolArgsHead = ''
          state.toolName = ''
        }
        break
      case 'reasoning-delta': {
        state.phase = 'reasoning'
        state.reasoningChunks += 1
        const text = typeof chunk.text === 'string' ? chunk.text : ''
        state.reasoningChars += text.length
        if (text !== '') state.reasoningTail = keepTail(state.reasoningTail + text, reasoningLimit)
        break
      }
      case 'text-delta': {
        state.phase = 'text'
        state.textChunks += 1
        const text = typeof chunk.text === 'string' ? chunk.text : ''
        state.textChars += text.length
        if (text !== '') {
          if (text.trim() !== '') state.lastTextChunkAt = at
          state.textTail = keepTail(state.textTail + text, textLimit)
        }
        break
      }
      case 'tool-call-delta': {
        state.phase = 'tool-call'
        state.toolCallChunks += 1
        if (typeof chunk.name === 'string' && chunk.name !== '') state.toolName = chunk.name
        const delta = typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : ''
        state.toolArgsChars += delta.length
        if (delta !== '') state.toolArgsHead = keepHead(state.toolArgsHead + delta, toolArgsLimit)
        break
      }
      case 'usage':
      case 'finish':
        state.phase = 'finishing'
        break
      default:
        break
    }
  }

  const observeEnd = (childId, frame) => {
    const state = records.get(childId)
    if (state === undefined) return
    if (frame.attemptId !== undefined && state.attemptId !== undefined && frame.attemptId !== state.attemptId) return
    const at = clock()
    state.active = false
    state.endedAt = at
    state.lastEventAt = at
    state.outcome = frame.outcome?.kind ?? null
  }

  return {
    observeFrame(childId, frame) {
      if (typeof childId !== 'string' || childId === '') return
      if (frame === null || typeof frame !== 'object') return
      if (frame.type === 'start') observeStart(childId, frame)
      else if (frame.type === 'chunk') observeChunk(childId, frame, Number.isFinite(frame.time) ? frame.time : clock())
      else if (frame.type === 'end') observeEnd(childId, frame)
    },

    get(childId) {
      const state = records.get(childId)
      return state === undefined ? undefined : { ...state }
    },

    forget(childId) {
      records.delete(childId)
    },

    clear() {
      records.clear()
    },
  }
}

/**
 * Whether a live stream snapshot received chunks inside the stall window.
 * @param {object | null | undefined} snapshot Tracked stream snapshot.
 * @param {{ now?: number, stalledAfterMs?: number }} [options] Evaluation clock and patience.
 * @returns {boolean} True only for an active stream that is still fresh.
 */
export function isStreamFresh(snapshot, { now, stalledAfterMs } = {}) {
  if (snapshot === null || typeof snapshot !== 'object' || snapshot.active !== true) return false
  const at = asNumber(now)
  const streamAt = asNumber(snapshot.lastChunkAt) ?? asNumber(snapshot.startedAt)
  if (at === undefined || streamAt === undefined) return true
  const patience = positiveNumber(stalledAfterMs, DEFAULT_STREAM_STALE_MS)
  return at - streamAt < patience
}

/**
 * Format a millisecond age as a compact duration (`2s`, `3m45s`, `1h02m03s`).
 * @param {number} ms Millisecond span.
 * @returns {string} Compact duration label.
 */
export function formatStreamDuration(ms) {
  const totalSeconds = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, '0')}m${String(seconds).padStart(2, '0')}s`
  if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, '0')}s`
  return `${seconds}s`
}

function formatVolume(chars) {
  if (!Number.isFinite(chars) || chars < 1000) return String(Math.max(0, Math.floor(chars || 0)))
  const thousands = chars / 1000
  return `${thousands >= 10 ? Math.round(thousands) : Math.round(thousands * 10) / 10}k`
}

function tailExcerpt(text, limit) {
  if (typeof text !== 'string' || limit <= 0) return ''
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized === '') return ''
  if (normalized.length <= limit) return normalized
  return `…${normalized.slice(-limit)}`
}

const TOKEN_SEGMENT_PATTERN = /[A-Za-z0-9]+|\s+|[\s\S]/gu

function normalizedText(text) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
}

function segmentTokens(segment) {
  if (/^\s+$/.test(segment)) return 0
  if (/^[A-Za-z0-9]+$/.test(segment)) return Math.ceil(segment.length / 3)
  if (segment.codePointAt(0) > 0x7f) return 2 * [...segment].length
  return 1
}

function tokenSegments(normalized) {
  const segments = []
  for (const match of normalized.matchAll(TOKEN_SEGMENT_PATTERN)) {
    const text = match[0]
    segments.push({
      start: match.index,
      end: match.index + text.length,
      text,
      tokens: segmentTokens(text),
    })
  }
  return segments
}

/**
 * Conservative worst-case token estimate: every CJK/non-ASCII character costs 2 tokens,
 * ASCII letters and digits cost 1 token per 3 characters, ASCII punctuation costs 1 token
 * and whitespace costs nothing.
 * @param {unknown} text Raw text to estimate.
 * @returns {number} Estimated token count.
 */
export function estimateTokensWorstCase(text) {
  const normalized = normalizedText(text)
  if (normalized === '') return 0
  return tokenSegments(normalized).reduce((total, segment) => total + segment.tokens, 0)
}

/**
 * Keep the newest tail within a conservative token budget without splitting normal words.
 * A single oversized trailing ASCII word falls back to its last `maxTokens * 3` characters.
 * @param {unknown} text Raw text to excerpt.
 * @param {number} maxTokens Token budget; `<= 0` returns an empty string.
 * @returns {string} Normalized full text when within budget, else a `…`-prefixed tail.
 */
export function tailTokenExcerpt(text, maxTokens) {
  const limit = Number.isFinite(maxTokens) ? Math.floor(maxTokens) : 0
  if (limit <= 0) return ''
  const normalized = normalizedText(text)
  if (normalized === '') return ''
  const segments = tokenSegments(normalized)
  const total = segments.reduce((sum, segment) => sum + segment.tokens, 0)
  if (total <= limit) return normalized
  let used = 0
  let start
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index]
    if (segment.tokens === 0) continue
    if (used + segment.tokens > limit) break
    used += segment.tokens
    start = segment.start
  }
  if (start !== undefined) return `…${normalized.slice(start)}`
  const last = [...segments].reverse().find((segment) => segment.tokens > 0)
  if (last !== undefined && /^[A-Za-z0-9]+$/.test(last.text)) {
    return `…${last.text.slice(-limit * 3)}`
  }
  return ''
}

function captureTargetValue(head, key) {
  const pattern = new RegExp('"' + key + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)')
  const match = pattern.exec(head)
  if (match === null) return ''
  const raw = match[1].replace(/\\$/, '')
  try {
    return JSON.parse('"' + raw + '"')
  } catch {
    return raw.replace(/\\n/g, ' ').replace(/\\r/g, ' ').replace(/\\t/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
}

/**
 * Extract a compact target hint from partially streamed tool-call JSON arguments.
 * @param {unknown} toolArgsHead Leading fragment of accumulated argument JSON.
 * @param {number} [maxChars=48] Maximum characters kept from the first short value.
 * @returns {string} Single-line target hint, or `''` when no candidate key is complete enough.
 */
export function extractToolTargetHint(toolArgsHead, maxChars = DEFAULT_TOOL_TARGET_CHARS) {
  const limit = nonNegativeInteger(maxChars, DEFAULT_TOOL_TARGET_CHARS)
  if (limit === 0 || typeof toolArgsHead !== 'string' || toolArgsHead === '') return ''
  for (const key of TOOL_TARGET_KEYS) {
    const value = captureTargetValue(toolArgsHead, key)
    const hint = clip(value.replace(/\s+/g, ' ').trim(), limit)
    if (hint !== '') return hint
  }
  return ''
}

function reconnectPrefix(retriedAt, snapshot, lastChunkAt, startedAt, en) {
  if (retriedAt === undefined) return ''
  if (lastChunkAt !== undefined && lastChunkAt >= retriedAt) return en ? RECONNECTED_EN : RECONNECTED_ZH
  if (snapshot.active === true && lastChunkAt === undefined && startedAt !== undefined && startedAt >= retriedAt) {
    return en ? AWAITING_EN : AWAITING_ZH
  }
  return ''
}

function joinSummary(prefix, body, en) {
  if (prefix === '') return body
  return en ? `${prefix}; ${body}` : `${prefix}，${body}`
}

function thinkingExcerptSuffix(snapshot, limit, en) {
  const excerpt = tailTokenExcerpt(snapshot.reasoningTail, limit)
  if (excerpt === '') return ''
  return en ? `; thinking excerpt: "${excerpt}"` : `；思考摘录：「${excerpt}」`
}

function phaseSummary({ phase, snapshot, en, age, chunkCount, reasoningLimit, textLimit, targetLimit, awaiting }) {
  const chunks = en ? `${chunkCount} chunks` : `已收 ${chunkCount} 块`
  if (phase === 'connecting') {
    if (awaiting) return en ? `waited ${age}` : `已等待 ${age}`
    return en ? `awaiting first chunk (waited ${age})` : `等待首包（已等待 ${age}）`
  }
  if (phase === 'reasoning') {
    const reasoningChars = nonNegativeInteger(snapshot.reasoningChars, 0)
    const volume = reasoningChars >= 1000
      ? (en ? `${chunks} / ~${formatVolume(reasoningChars)} chars` : `${chunks} / 约 ${formatVolume(reasoningChars)} 字`)
      : chunks
    const suffix = thinkingExcerptSuffix(snapshot, reasoningLimit, en)
    return en ? `thinking (stream ${age} ago, ${volume}${suffix})` : `思考中（${age} 前收到流，${volume}${suffix}）`
  }
  if (phase === 'tool-call') {
    const name = typeof snapshot.toolName === 'string' && snapshot.toolName.trim() !== '' ? snapshot.toolName.trim() : ''
    const hint = targetLimit > 0 ? extractToolTargetHint(snapshot.toolArgsHead, targetLimit) : ''
    const suffix = hint === '' ? '' : (en ? `; target ${hint}` : `；目标 ${hint}`)
    const thinking = thinkingExcerptSuffix(snapshot, reasoningLimit, en)
    return en
      ? `generating tool arguments${name ? ` ${name}` : ''} (stream ${age} ago, ${chunks}${suffix}${thinking})`
      : `生成工具参数${name ? ` ${name}` : ''}（${age} 前收到流，${chunks}${suffix}${thinking}）`
  }
  if (phase === 'text') {
    const excerpt = tailExcerpt(snapshot.textTail, textLimit)
    const suffix = excerpt === '' ? '' : (en ? `; text excerpt: "${excerpt}"` : `；输出摘录：「${excerpt}」`)
    return en ? `streaming text (stream ${age} ago, ${chunks}${suffix})` : `流式输出中（${age} 前收到流，${chunks}${suffix}）`
  }
  if (phase === 'finishing') {
    return en ? `finishing response (stream ${age} ago)` : `收尾落盘中（${age} 前收到流）`
  }
  return en ? `streaming (stream ${age} ago, ${chunks})` : `流式处理中（${age} 前收到流，${chunks}）`
}

/**
 * Format one live stream snapshot as a compact single-line bilingual summary.
 * Reasoning excerpts use a conservative worst-case token budget; text and tool-target
 * excerpts keep independent character budgets.
 * @param {object | null | undefined} snapshot Tracked stream snapshot.
 * @param {{ now?: number, lastRetriedAt?: number, locale?: unknown, reasoningExcerptTokens?: number, reasoningExcerptChars?: number, textExcerptChars?: number, toolTargetChars?: number, excerptChars?: number }} [options] Formatting options; `reasoningExcerptTokens` takes precedence over legacy `reasoningExcerptChars` and `0` hides the excerpt.
 * @returns {string} Single-line stream summary, or `''` for an empty snapshot.
 */
export function formatStreamSummary(snapshot, {
  now,
  lastRetriedAt,
  locale,
  reasoningExcerptTokens,
  reasoningExcerptChars = DEFAULT_REASONING_EXCERPT_TOKENS,
  textExcerptChars,
  toolTargetChars = DEFAULT_TOOL_TARGET_CHARS,
  excerptChars,
} = {}) {
  if (snapshot === null || typeof snapshot !== 'object') return ''
  const en = isEnglish(locale)
  const at = asNumber(now) ?? Date.now()
  const startedAt = asNumber(snapshot.startedAt)
  const lastChunkAt = asNumber(snapshot.lastChunkAt)
  const lastEventAt = asNumber(snapshot.lastEventAt)
  const endedAt = asNumber(snapshot.endedAt)
  const retriedAt = asNumber(lastRetriedAt)
  const reasoningLimit = nonNegativeInteger(
    reasoningExcerptTokens ?? reasoningExcerptChars,
    DEFAULT_REASONING_EXCERPT_TOKENS,
  )
  const fallbackText = nonNegativeInteger(excerptChars, DEFAULT_TEXT_EXCERPT_CHARS)
  const textLimit = nonNegativeInteger(textExcerptChars, fallbackText)
  const targetLimit = nonNegativeInteger(toolTargetChars, DEFAULT_TOOL_TARGET_CHARS)
  const reconnect = reconnectPrefix(retriedAt, snapshot, lastChunkAt, startedAt, en)
  if (snapshot.active === false) {
    const reference = endedAt ?? lastEventAt ?? lastChunkAt ?? startedAt
    const endedAge = reference === undefined ? 0 : Math.max(0, at - reference)
    const body = en ? `stream ended (${formatStreamDuration(endedAge)} ago)` : `本步流已结束（${formatStreamDuration(endedAge)} 前）`
    return joinSummary(reconnect, body, en)
  }
  const phase = typeof snapshot.phase === 'string' ? snapshot.phase : 'connecting'
  const chunkCount = nonNegativeInteger(snapshot.chunkCount, 0)
  const streamAge = lastChunkAt !== undefined ? Math.max(0, at - lastChunkAt)
    : startedAt !== undefined ? Math.max(0, at - startedAt) : 0
  const age = formatStreamDuration(streamAge)
  const awaiting = reconnect === (en ? AWAITING_EN : AWAITING_ZH)
  const body = phaseSummary({
    phase, snapshot, en, age, chunkCount, reasoningLimit, textLimit, targetLimit, awaiting,
  })
  return joinSummary(reconnect, body, en)
}
