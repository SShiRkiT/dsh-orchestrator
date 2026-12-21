/**
 * Codec and cursor primitives for durable orchestration batch results.
 *
 * Defines the domain bounds, error type, record schemas, storage keys and the
 * token/page helpers that keep serialized records and read pages within budget.
 * batch-results.js owns the storage engine, batch lifecycle and write queue.
 *
 * @module @loom/orchestrator/batch-results-codec
 */
import { createHash } from 'node:crypto'
import { LIMITS } from './api.js'
import { isJsonValue } from './schema.js'

/** Plugin-private storageDomain name; never shared with the state store domain. */
export const BATCH_RESULTS_DOMAIN = 'dsh_orchestrator_batch_results'

/**
 * Default bounds. All character limits count UTF-16 code units, the same unit as
 * String.prototype.length and the slice offsets used by read().
 *
 * @type {Readonly<{
 *   ttlMs: number, maxBatches: number, maxItems: number, maxStages: number,
 *   maxRecordChars: number, maxResultChars: number, maxBatchChars: number, maxPageChars: number,
 * }>}
 */
export const BATCH_RESULTS_DEFAULTS = Object.freeze({
  /** Retention after a batch becomes finished or interrupted (7 days). */
  ttlMs: 7 * 24 * 60 * 60 * 1000,
  /** Maximum number of batch metadata records retained in the domain. */
  maxBatches: 128,
  /** Maximum declared itemCount for a new batch; defaults to the orchestrate limit. */
  maxItems: LIMITS.items.max,
  /** Maximum declared stageCount for a new batch; defaults to the orchestrate limit. */
  maxStages: LIMITS.stages.max,
  /** Hard bound for JSON.stringify(record).length of every value written to the domain. */
  maxRecordChars: 16384,
  /** Maximum serialized JSON length of one stage entry or one final result. */
  maxResultChars: 1000000,
  /** Maximum sum of serialized JSON lengths of all stage entries plus the final result in one batch. */
  maxBatchChars: 8000000,
  /** Maximum characters in one read page, counted both raw and after JSON escaping. */
  maxPageChars: 16000,
})

/** Stable error codes carried by BatchResultsError.code. */
export const BATCH_RESULTS_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  INVALID_CLOCK: 'INVALID_CLOCK',
  STORE_NOT_OPEN: 'STORE_NOT_OPEN',
  STORE_CLOSED: 'STORE_CLOSED',
  STORAGE_FAILURE: 'STORAGE_FAILURE',
  CORRUPT_DATA: 'CORRUPT_DATA',
  BATCH_NOT_FOUND: 'BATCH_NOT_FOUND',
  BATCH_EXISTS: 'BATCH_EXISTS',
  BATCH_EXPIRED: 'BATCH_EXPIRED',
  BATCH_INTERRUPTED: 'BATCH_INTERRUPTED',
  BATCH_FINISHED: 'BATCH_FINISHED',
  RESULT_NOT_AVAILABLE: 'RESULT_NOT_AVAILABLE',
  RESULT_TOO_LARGE: 'RESULT_TOO_LARGE',
  LIMIT_EXCEEDED: 'LIMIT_EXCEEDED',
  INDEX_OUT_OF_RANGE: 'INDEX_OUT_OF_RANGE',
  RECORD_NOT_FOUND: 'RECORD_NOT_FOUND',
  DUPLICATE_RECORD: 'DUPLICATE_RECORD',
  OFFSET_OUT_OF_RANGE: 'OFFSET_OUT_OF_RANGE',
})

/**
 * Error raised by batch-results operations. Callers branch on code, never on message text.
 * A storage failure keeps the original facility error in cause; details carries structured context.
 */
export class BatchResultsError extends Error {
  /**
   * @param {string} code - One of BATCH_RESULTS_ERROR_CODES.
   * @param {string} message - Human-readable explanation.
   * @param {{ cause?: unknown, details?: Record<string, unknown> }} [options] - Standard cause plus structured details.
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'BatchResultsError'
    this.code = code
    if (options.details !== undefined) this.details = options.details
  }
}

export const STATES = Object.freeze({ running: 'running', interrupted: 'interrupted', finished: 'finished', expired: 'expired' })
export const DOMAIN_NAME_PATTERN = /^[a-z][a-z0-9_]*$/
export const HASH_PATTERN = /^[A-Za-z0-9_-]{43}$/
export const BATCH_KEY_PATTERN = /^b_[A-Za-z0-9_-]{43}$/
export const MIN_PAGE_CHARS = 16
export const MIN_RECORD_CHARS = 512
export const CHUNK_RECORD_OVERHEAD = JSON.stringify({ v: 1, text: '' }).length
export const STATE_STORE_DOMAIN = 'dsh_orchestrator_state'

export const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
export const isCount = (value) => Number.isSafeInteger(value) && value >= 0
export const isPositiveCount = (value) => Number.isSafeInteger(value) && value >= 1
export const isTime = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0
export const isNonEmptyText = (value) => typeof value === 'string' && value.trim() !== ''
export const messageOf = (error) => (error instanceof Error ? error.message : String(error))
export const cloneJson = (value) => JSON.parse(JSON.stringify(value))
export const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('base64url')
export const escapedLength = (text) => JSON.stringify(text).length - 2

/** Stable, fixed-length, path-safe storage keys. Identity is verified against metadata on every access. */
export const identityHash = (owner, batchId) => sha256(JSON.stringify([owner, batchId]))
export const batchKeyOf = (hash) => 'b_' + hash
export const stageKeyOf = (hash, itemIndex, stageIndex) => 's_' + hash + '_' + itemIndex + '_' + stageIndex
export const stageTag = (itemIndex, stageIndex) => 's' + itemIndex + '_' + stageIndex
export const chunkKeyOf = (hash, tag, sequence) => 'c_' + hash + '_' + tag + '_' + sequence

export function parseBlob(raw, path) {
  if (!isPlainObject(raw)) throw new TypeError(path + ' must be a plain object')
  if (!isPositiveCount(raw.chunks)) throw new TypeError(path + '.chunks must be a positive safe integer')
  if (!isPositiveCount(raw.chars)) throw new TypeError(path + '.chars must be a positive safe integer')
  if (typeof raw.hash !== 'string' || !HASH_PATTERN.test(raw.hash)) throw new TypeError(path + '.hash must be a sha256 base64url digest')
  return { chunks: raw.chunks, chars: raw.chars, hash: raw.hash }
}

export function parseBatchMeta(raw) {
  if (!isPlainObject(raw)) throw new TypeError('batch metadata must be a plain object')
  if (raw.v !== 1) throw new TypeError('batch metadata version must be 1')
  if (!isNonEmptyText(raw.owner)) throw new TypeError('batch metadata owner must be a non-empty string')
  if (!isNonEmptyText(raw.batchId)) throw new TypeError('batch metadata batchId must be a non-empty string')
  if (!(raw.jobId === null || isNonEmptyText(raw.jobId))) throw new TypeError('batch metadata jobId must be null or a non-empty string')
  if (!isPositiveCount(raw.itemCount)) throw new TypeError('batch metadata itemCount must be a positive safe integer')
  if (!isPositiveCount(raw.stageCount)) throw new TypeError('batch metadata stageCount must be a positive safe integer')
  if (!Object.values(STATES).includes(raw.state)) throw new TypeError('batch metadata state is unknown')
  if (!(raw.status === null || isNonEmptyText(raw.status))) throw new TypeError('batch metadata status must be null or a non-empty string')
  if (!isTime(raw.createdAt) || !isTime(raw.updatedAt)) throw new TypeError('batch metadata timestamps must be finite non-negative numbers')
  if (!(raw.finishedAt === null || isTime(raw.finishedAt))) throw new TypeError('batch metadata finishedAt must be null or a time')
  if (!(raw.expiresAt === null || isTime(raw.expiresAt))) throw new TypeError('batch metadata expiresAt must be null or a time')
  const result = raw.result === null ? null : parseBlob(raw.result, 'batch metadata result')
  if (raw.state === STATES.running && (raw.status !== null || raw.finishedAt !== null || raw.expiresAt !== null || result !== null)) {
    throw new TypeError('running batch metadata must not carry terminal fields')
  }
  if (raw.state === STATES.interrupted && (raw.status !== null || raw.finishedAt !== null || !isTime(raw.expiresAt) || result !== null)) {
    throw new TypeError('interrupted batch metadata must carry only expiresAt')
  }
  if (raw.state === STATES.finished && (!isNonEmptyText(raw.status) || !isTime(raw.finishedAt) || !isTime(raw.expiresAt) || result === null)) {
    throw new TypeError('finished batch metadata requires status, finishedAt, expiresAt and result')
  }
  if (raw.state === STATES.expired && (result !== null || !isTime(raw.expiresAt))) {
    throw new TypeError('expired batch metadata must be a tombstone with expiresAt and no result')
  }
  return {
    v: 1,
    owner: raw.owner,
    batchId: raw.batchId,
    jobId: raw.jobId,
    itemCount: raw.itemCount,
    stageCount: raw.stageCount,
    state: raw.state,
    status: raw.status,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    finishedAt: raw.finishedAt,
    expiresAt: raw.expiresAt,
    result,
  }
}

export function parseStageManifest(raw) {
  if (!isPlainObject(raw)) throw new TypeError('stage manifest must be a plain object')
  if (raw.v !== 1) throw new TypeError('stage manifest version must be 1')
  if (typeof raw.batchKey !== 'string' || !BATCH_KEY_PATTERN.test(raw.batchKey)) throw new TypeError('stage manifest batchKey is invalid')
  if (!isCount(raw.itemIndex) || !isCount(raw.stageIndex)) throw new TypeError('stage manifest indices must be non-negative safe integers')
  if (!isTime(raw.recordedAt)) throw new TypeError('stage manifest recordedAt must be a time')
  const blob = parseBlob(raw.blob, 'stage manifest blob')
  return { v: 1, batchKey: raw.batchKey, itemIndex: raw.itemIndex, stageIndex: raw.stageIndex, recordedAt: raw.recordedAt, blob }
}

export function parseChunkRecord(raw) {
  if (!isPlainObject(raw) || raw.v !== 1 || typeof raw.text !== 'string' || raw.text.length === 0) {
    throw new TypeError('chunk record must be { v: 1, text: non-empty string }')
  }
  return { v: 1, text: raw.text }
}

/** End of one atomic token of JSON text: a complete escape sequence, a surrogate pair, or one code unit. */
export function tokenEnd(text, index) {
  const code = text.charCodeAt(index)
  if (code === 0x5c) return text.charCodeAt(index + 1) === 0x75 ? index + 6 : index + 2
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const low = text.charCodeAt(index + 1)
    if (low >= 0xdc00 && low <= 0xdfff) return index + 2
  }
  return index + 1
}

/**
 * Split JSON text into pieces whose serialized record (JSON.stringify of the chunk string) fits budget.
 * Boundaries never cut an escape sequence or a surrogate pair; escapedLength accounts for the doubling
 * JSON.stringify applies to quotes and backslashes.
 */
export function splitChunks(text, budget) {
  const pieces = []
  let start = 0
  while (start < text.length) {
    let end = start
    let cost = 0
    while (end < text.length) {
      const next = tokenEnd(text, end)
      const tokenCost = escapedLength(text.slice(end, next))
      if (cost + tokenCost > budget) break
      cost += tokenCost
      end = next
    }
    if (end === start) throw new RangeError('chunk budget is smaller than one JSON token')
    pieces.push(text.slice(start, end))
    start = end
  }
  return pieces
}

/** End offset of the largest page starting at offset that fits both raw and escaped length budgets. */
export function pageEnd(text, offset, limit) {
  let end = offset
  let raw = 0
  let escaped = 0
  while (end < text.length) {
    const next = tokenEnd(text, end)
    const tokenRaw = next - end
    const tokenEscaped = escapedLength(text.slice(end, next))
    if (raw + tokenRaw > limit || escaped + tokenEscaped > limit) break
    raw += tokenRaw
    escaped += tokenEscaped
    end = next
  }
  return end
}

export const oldestFirst = (left, right) => (left.meta.updatedAt - right.meta.updatedAt) ||
  (left.meta.createdAt - right.meta.createdAt) || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
export const oldestTombstone = (entries) => entries.filter((entry) => entry.meta.state === STATES.expired).sort(oldestFirst)[0]

