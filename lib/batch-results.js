/**
 * Durable, bounded storage for orchestration batch results.
 *
 * Each batch belongs to one owner (the root session id) and one batchId. A batch
 * records one result per item and stage, then one final result shaped like
 * { results, errors, details, ... }. Payloads are serialized once and split into
 * small, bounded records; read() returns slices of that same JSON text so the
 * caller can concatenate pages without losing a single code unit.
 *
 * Storage uses the official storageDomain contract on a plugin-private domain
 * (BATCH_RESULTS_DOMAIN, per-record layout). Without a facility the same logic
 * runs against an in-memory backend. Every persisted value is bounded by
 * maxRecordChars measured on its JSON-serialized form, so escaping never pushes
 * a stored record or a read page over its budget.
 *
 * @module @loom/orchestrator/batch-results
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

const STATES = Object.freeze({ running: 'running', interrupted: 'interrupted', finished: 'finished', expired: 'expired' })
const DOMAIN_NAME_PATTERN = /^[a-z][a-z0-9_]*$/
const HASH_PATTERN = /^[A-Za-z0-9_-]{43}$/
const BATCH_KEY_PATTERN = /^b_[A-Za-z0-9_-]{43}$/
const MIN_PAGE_CHARS = 16
const MIN_RECORD_CHARS = 512
const CHUNK_RECORD_OVERHEAD = JSON.stringify({ v: 1, text: '' }).length
const STATE_STORE_DOMAIN = 'dsh_orchestrator_state'

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
const isCount = (value) => Number.isSafeInteger(value) && value >= 0
const isPositiveCount = (value) => Number.isSafeInteger(value) && value >= 1
const isTime = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0
const isNonEmptyText = (value) => typeof value === 'string' && value.trim() !== ''
const messageOf = (error) => (error instanceof Error ? error.message : String(error))
const cloneJson = (value) => JSON.parse(JSON.stringify(value))
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('base64url')
const escapedLength = (text) => JSON.stringify(text).length - 2

/** Stable, fixed-length, path-safe storage keys. Identity is verified against metadata on every access. */
const identityHash = (owner, batchId) => sha256(JSON.stringify([owner, batchId]))
const batchKeyOf = (hash) => 'b_' + hash
const stageKeyOf = (hash, itemIndex, stageIndex) => 's_' + hash + '_' + itemIndex + '_' + stageIndex
const stageTag = (itemIndex, stageIndex) => 's' + itemIndex + '_' + stageIndex
const chunkKeyOf = (hash, tag, sequence) => 'c_' + hash + '_' + tag + '_' + sequence

function parseBlob(raw, path) {
  if (!isPlainObject(raw)) throw new TypeError(path + ' must be a plain object')
  if (!isPositiveCount(raw.chunks)) throw new TypeError(path + '.chunks must be a positive safe integer')
  if (!isPositiveCount(raw.chars)) throw new TypeError(path + '.chars must be a positive safe integer')
  if (typeof raw.hash !== 'string' || !HASH_PATTERN.test(raw.hash)) throw new TypeError(path + '.hash must be a sha256 base64url digest')
  return { chunks: raw.chunks, chars: raw.chars, hash: raw.hash }
}

function parseBatchMeta(raw) {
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

function parseStageManifest(raw) {
  if (!isPlainObject(raw)) throw new TypeError('stage manifest must be a plain object')
  if (raw.v !== 1) throw new TypeError('stage manifest version must be 1')
  if (typeof raw.batchKey !== 'string' || !BATCH_KEY_PATTERN.test(raw.batchKey)) throw new TypeError('stage manifest batchKey is invalid')
  if (!isCount(raw.itemIndex) || !isCount(raw.stageIndex)) throw new TypeError('stage manifest indices must be non-negative safe integers')
  if (!isTime(raw.recordedAt)) throw new TypeError('stage manifest recordedAt must be a time')
  const blob = parseBlob(raw.blob, 'stage manifest blob')
  return { v: 1, batchKey: raw.batchKey, itemIndex: raw.itemIndex, stageIndex: raw.stageIndex, recordedAt: raw.recordedAt, blob }
}

function parseChunkRecord(raw) {
  if (!isPlainObject(raw) || raw.v !== 1 || typeof raw.text !== 'string' || raw.text.length === 0) {
    throw new TypeError('chunk record must be { v: 1, text: non-empty string }')
  }
  return { v: 1, text: raw.text }
}

/** End of one atomic token of JSON text: a complete escape sequence, a surrogate pair, or one code unit. */
function tokenEnd(text, index) {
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
function splitChunks(text, budget) {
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
function pageEnd(text, offset, limit) {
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

const oldestFirst = (left, right) => (left.meta.updatedAt - right.meta.updatedAt) ||
  (left.meta.createdAt - right.meta.createdAt) || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
const oldestTombstone = (entries) => entries.filter((entry) => entry.meta.state === STATES.expired).sort(oldestFirst)[0]

/**
 * Create one batch-results store. All six returned methods are awaitable; storage writes are serialized
 * in call order through one queue. Without a facility the store is a pure in-memory instance; when a
 * facility is supplied, open() failures reject explicitly and never fall back to memory.
 *
 * @param {{
 *   facility?: { open(spec: object): Promise<{ table(name: string): object, close(): Promise<void> }> } | null,
 *   logger?: { warn?: (message: string) => void } | null,
 *   now?: () => number,
 *   domainName?: string,
 *   ttlMs?: number,
 *   maxBatches?: number,
 *   maxItems?: number,
 *   maxStages?: number,
 *   maxRecordChars?: number,
 *   maxResultChars?: number,
 *   maxBatchChars?: number,
 *   maxPageChars?: number,
 * }} [options] - facility is ctx.get('storageDomain'); omit it for memory mode. now returns epoch milliseconds.
 * @returns {{
 *   open(): Promise<{ persistent: boolean, domainName: string | null, batches: number, interrupted: number, expired: number }>,
 *   begin(input: { owner: string, batchId: string, itemCount: number, stageCount: number, jobId?: string | null }): Promise<object>,
 *   record(input: { owner: string, batchId: string, itemIndex: number, stageIndex: number, childId: string, agentName?: string, output?: unknown, error?: unknown }): Promise<object>,
 *   finish(input: { owner: string, batchId: string, status: string, result: { results: unknown[], errors: unknown[], details?: unknown } }): Promise<object>,
 *   read(input: { owner: string, batchId: string, itemIndex?: number, stageIndex?: number, offset?: number, limit?: number }): Promise<object>,
 *   close(): Promise<void>,
 * }}
 */
export function createBatchResults(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createBatchResults options must be a plain object')
  const facility = options.facility === null ? undefined : options.facility
  const logger = options.logger
  const now = options.now === undefined ? Date.now : options.now
  const domainName = options.domainName === undefined ? BATCH_RESULTS_DOMAIN : options.domainName
  if (typeof now !== 'function') throw new TypeError('now must be a function returning epoch milliseconds')
  if (facility !== undefined && (typeof facility !== 'object' && typeof facility !== 'function' || typeof facility.open !== 'function')) {
    throw new TypeError('facility must be the storageDomain service exposing open(spec)')
  }
  if (typeof domainName !== 'string' || !DOMAIN_NAME_PATTERN.test(domainName)) {
    throw new TypeError('domainName must match /^[a-z][a-z0-9_]*$/')
  }
  if (domainName === STATE_STORE_DOMAIN) throw new TypeError('domainName must be a plugin-private domain, not the state store domain')
  const readOption = (name, fallback, minimum) => {
    const value = options[name] === undefined ? fallback : options[name]
    if (!Number.isSafeInteger(value) || value < minimum) throw new TypeError(name + ' must be a safe integer >= ' + minimum)
    return value
  }
  const ttlMs = readOption('ttlMs', BATCH_RESULTS_DEFAULTS.ttlMs, 0)
  const maxBatches = readOption('maxBatches', BATCH_RESULTS_DEFAULTS.maxBatches, 1)
  const maxItems = readOption('maxItems', BATCH_RESULTS_DEFAULTS.maxItems, 1)
  const maxStages = readOption('maxStages', BATCH_RESULTS_DEFAULTS.maxStages, 1)
  const maxRecordChars = readOption('maxRecordChars', BATCH_RESULTS_DEFAULTS.maxRecordChars, MIN_RECORD_CHARS)
  const maxResultChars = readOption('maxResultChars', BATCH_RESULTS_DEFAULTS.maxResultChars, 1)
  const maxBatchChars = readOption('maxBatchChars', BATCH_RESULTS_DEFAULTS.maxBatchChars, 1)
  const maxPageChars = readOption('maxPageChars', BATCH_RESULTS_DEFAULTS.maxPageChars, MIN_PAGE_CHARS)
  const chunkBudget = maxRecordChars - CHUNK_RECORD_OVERHEAD

  let backend
  let openPromise
  let closePromise
  let closing = false
  let chain = Promise.resolve()

  function warn(message) {
    try {
      logger?.warn?.('orchestrator: batch results: ' + message)
    } catch {
      // Logging must never turn a handled failure into a second failure.
    }
  }

  function currentTime() {
    let value
    try {
      value = now()
    } catch (error) {
      throw new BatchResultsError('INVALID_CLOCK', 'batch results clock failed: ' + messageOf(error), { cause: error })
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new BatchResultsError('INVALID_CLOCK', 'batch results clock must return a finite non-negative number')
    }
    return value
  }

  function expiryFrom(at) {
    const value = at + ttlMs
    if (!Number.isFinite(value) || value < 0) throw new BatchResultsError('INVALID_CLOCK', 'batch results expiry exceeds finite time')
    return value
  }

  function corrupt(message, details, cause) {
    return new BatchResultsError('CORRUPT_DATA', 'batch results data is corrupt: ' + message, { cause, details })
  }

  function wrapStorageError(error, operation, extra = {}) {
    if (error instanceof BatchResultsError) return error
    const code = error !== null && typeof error === 'object' && error.code === 'invalid-record' ? 'CORRUPT_DATA' : 'STORAGE_FAILURE'
    return new BatchResultsError(code, 'batch results storage ' + operation + ' failed: ' + messageOf(error), {
      cause: error,
      details: { operation, ...extra },
    })
  }

  function createMemoryBackend() {
    const tables = { batches: new Map(), stages: new Map(), chunks: new Map() }
    return {
      persistent: false,
      get(table, key) { return tables[table].get(key) },
      entries(table) { return [...tables[table].entries()] },
      async put(table, key, value) { tables[table].set(key, cloneJson(value)) },
      async deleteMany(table, keys) {
        let removed = 0
        for (const key of new Set(keys)) {
          if (tables[table].delete(key)) removed += 1
        }
        return removed
      },
      async close() {},
    }
  }

  function createPersistentBackend(domain) {
    const handle = (table) => domain.table(table)
    return {
      persistent: true,
      get(table, key) {
        try {
          return handle(table).get(key)
        } catch (error) {
          throw wrapStorageError(error, 'get', { table })
        }
      },
      entries(table) {
        try {
          return Array.from(handle(table).entries())
        } catch (error) {
          throw wrapStorageError(error, 'entries', { table })
        }
      },
      async put(table, key, value) {
        try {
          await handle(table).put(key, value)
        } catch (error) {
          throw wrapStorageError(error, 'put', { table })
        }
      },
      async deleteMany(table, keys) {
        if (keys.length === 0) return 0
        try {
          const target = handle(table)
          if (typeof target.deleteMany === 'function') return await target.deleteMany(keys)
          let removed = 0
          for (const key of keys) {
            if (await target.delete(key)) removed += 1
          }
          return removed
        } catch (error) {
          throw wrapStorageError(error, 'deleteMany', { table })
        }
      },
      async close() {
        try {
          await domain.close()
        } catch (error) {
          throw wrapStorageError(error, 'close')
        }
      },
    }
  }

  function makeSpec() {
    return {
      name: domainName,
      version: 1,
      layout: 'per-record',
      tables: {
        batches: { valueSchema: { parse: (raw) => parseBatchMeta(raw) } },
        stages: { valueSchema: { parse: (raw) => parseStageManifest(raw) } },
        chunks: { valueSchema: { parse: (raw) => parseChunkRecord(raw) } },
      },
    }
  }

  async function writeRecord(table, key, value) {
    const size = JSON.stringify(value).length
    if (size > maxRecordChars) {
      throw new BatchResultsError('LIMIT_EXCEEDED', 'batch results ' + table + ' record is ' + size + ' characters, above maxRecordChars ' + maxRecordChars, {
        details: { limit: 'maxRecordChars', record: table, size, max: maxRecordChars },
      })
    }
    await backend.put(table, key, value)
  }

  function readMeta(key) {
    const raw = backend.get('batches', key)
    if (raw === undefined) return undefined
    try {
      return parseBatchMeta(raw)
    } catch (error) {
      throw corrupt('stored batch metadata is invalid', { table: 'batches' }, error)
    }
  }

  function readStageManifest(key) {
    const raw = backend.get('stages', key)
    if (raw === undefined) return undefined
    try {
      return parseStageManifest(raw)
    } catch (error) {
      throw corrupt('stored stage manifest is invalid', { table: 'stages' }, error)
    }
  }

  function publicMeta(meta) {
    return {
      owner: meta.owner,
      batchId: meta.batchId,
      jobId: meta.jobId,
      itemCount: meta.itemCount,
      stageCount: meta.stageCount,
      state: meta.state,
      status: meta.status,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      finishedAt: meta.finishedAt,
      expiresAt: meta.expiresAt,
    }
  }

  function expiredError(meta) {
    return new BatchResultsError('BATCH_EXPIRED', 'batch ' + JSON.stringify(meta.batchId) + ' for owner ' + JSON.stringify(meta.owner) + ' expired at ' + meta.expiresAt, {
      details: { owner: meta.owner, batchId: meta.batchId, expiresAt: meta.expiresAt },
    })
  }

  function listMetas() {
    const entries = []
    for (const [key, raw] of backend.entries('batches')) {
      let meta
      try {
        meta = parseBatchMeta(raw)
      } catch (error) {
        throw corrupt('stored batch metadata is invalid', { table: 'batches' }, error)
      }
      const hash = identityHash(meta.owner, meta.batchId)
      if (key !== batchKeyOf(hash)) throw corrupt('batch metadata key does not match its owner and batchId', { table: 'batches' })
      entries.push({ key, hash, meta })
    }
    return entries
  }

  function loadOwnedMeta(owner, batchId) {
    const hash = identityHash(owner, batchId)
    const key = batchKeyOf(hash)
    const meta = readMeta(key)
    if (meta === undefined) {
      throw new BatchResultsError('BATCH_NOT_FOUND', 'no batch results for owner ' + JSON.stringify(owner) + ' and batch ' + JSON.stringify(batchId), {
        details: { owner, batchId },
      })
    }
    if (meta.owner !== owner || meta.batchId !== batchId) throw corrupt('batch metadata identity does not match its key', { table: 'batches' })
    return { hash, key, meta }
  }

  function assemble(hash, tag, blob) {
    const parts = []
    for (let index = 0; index < blob.chunks; index += 1) {
      const key = chunkKeyOf(hash, tag, index)
      const raw = backend.get('chunks', key)
      if (raw === undefined) throw corrupt('missing chunk ' + index + ' of ' + tag, { reason: 'missing-chunk', chunkIndex: index })
      let chunk
      try {
        chunk = parseChunkRecord(raw)
      } catch (error) {
        throw corrupt('invalid chunk ' + index + ' of ' + tag, { reason: 'invalid-chunk', chunkIndex: index }, error)
      }
      parts.push(chunk.text)
    }
    const text = parts.join('')
    if (text.length !== blob.chars) {
      throw corrupt('chunk length mismatch for ' + tag + ': expected ' + blob.chars + ', got ' + text.length, { reason: 'length-mismatch' })
    }
    if (sha256(text) !== blob.hash) throw corrupt('chunk digest mismatch for ' + tag, { reason: 'digest-mismatch' })
    return text
  }

  function splitBlob(text) {
    const hash = sha256(text)
    const pieces = splitChunks(text, chunkBudget)
    return { pieces, hash, blob: { chunks: pieces.length, chars: text.length, hash } }
  }

  async function rollbackChunks(keys) {
    if (keys.length === 0) return
    try {
      await backend.deleteMany('chunks', keys)
    } catch (error) {
      warn('cannot roll back ' + keys.length + ' uncommitted chunk(s): ' + messageOf(error))
    }
  }

  async function writeChunks(hash, tag, pieces) {
    const keys = []
    try {
      for (let index = 0; index < pieces.length; index += 1) {
        const key = chunkKeyOf(hash, tag, index)
        await writeRecord('chunks', key, { v: 1, text: pieces[index] })
        keys.push(key)
      }
    } catch (error) {
      await rollbackChunks(keys)
      throw error
    }
    return keys
  }

  async function reclaimPayload(hash) {
    const stagePrefix = 's_' + hash + '_'
    const chunkPrefix = 'c_' + hash + '_'
    const stageKeys = []
    for (const [key] of backend.entries('stages')) if (key.startsWith(stagePrefix)) stageKeys.push(key)
    const chunkKeys = []
    for (const [key] of backend.entries('chunks')) if (key.startsWith(chunkPrefix)) chunkKeys.push(key)
    if (stageKeys.length > 0) await backend.deleteMany('stages', stageKeys)
    if (chunkKeys.length > 0) await backend.deleteMany('chunks', chunkKeys)
  }

  async function expireMeta(hash, meta, at) {
    const tombstone = { ...meta, state: STATES.expired, result: null, updatedAt: at }
    await writeRecord('batches', batchKeyOf(hash), tombstone)
    await reclaimPayload(hash)
    return tombstone
  }

  async function collectGarbage() {
    const metas = listMetas()
    const live = new Map()
    for (const entry of metas) if (entry.meta.state !== STATES.expired) live.set(entry.key, entry)
    const referenced = new Set()
    for (const entry of live.values()) {
      if (entry.meta.result === null) continue
      for (let index = 0; index < entry.meta.result.chunks; index += 1) referenced.add(chunkKeyOf(entry.hash, 'f', index))
    }
    const garbageStages = []
    for (const [key, raw] of backend.entries('stages')) {
      let stage
      try {
        stage = parseStageManifest(raw)
      } catch (error) {
        throw corrupt('stored stage manifest is invalid', { table: 'stages' }, error)
      }
      const hash = stage.batchKey.slice(2)
      if (key !== stageKeyOf(hash, stage.itemIndex, stage.stageIndex)) throw corrupt('stage manifest key does not match its record', { table: 'stages' })
      const batch = live.get(stage.batchKey)
      if (batch === undefined || stage.itemIndex >= batch.meta.itemCount || stage.stageIndex >= batch.meta.stageCount) {
        garbageStages.push(key)
        continue
      }
      const tag = stageTag(stage.itemIndex, stage.stageIndex)
      for (let index = 0; index < stage.blob.chunks; index += 1) referenced.add(chunkKeyOf(hash, tag, index))
    }
    const garbageChunks = []
    for (const [key] of backend.entries('chunks')) if (!referenced.has(key)) garbageChunks.push(key)
    if (garbageStages.length > 0) await backend.deleteMany('stages', garbageStages)
    if (garbageChunks.length > 0) await backend.deleteMany('chunks', garbageChunks)
  }

  async function start() {
    if (facility === undefined) {
      backend = createMemoryBackend()
      return Object.freeze({ persistent: false, domainName: null, batches: 0, interrupted: 0, expired: 0 })
    }
    let domain
    try {
      domain = await facility.open(makeSpec())
    } catch (error) {
      throw wrapStorageError(error, 'open', { domain: domainName })
    }
    if (domain === null || typeof domain !== 'object' || typeof domain.table !== 'function' || typeof domain.close !== 'function') {
      try {
        await domain?.close?.()
      } catch {
        // The handle is unusable; there is nothing more to release.
      }
      throw new BatchResultsError('STORAGE_FAILURE', 'batch results storage open returned an invalid domain handle', {
        details: { operation: 'open', domain: domainName },
      })
    }
    backend = createPersistentBackend(domain)
    try {
      const at = currentTime()
      const entries = listMetas()
      let interrupted = 0
      let expired = 0
      for (const entry of entries) {
        if (entry.meta.state !== STATES.running) continue
        const next = { ...entry.meta, state: STATES.interrupted, updatedAt: at, expiresAt: expiryFrom(at) }
        await writeRecord('batches', entry.key, next)
        entry.meta = next
        interrupted += 1
      }
      for (const entry of entries) {
        if (entry.meta.state !== STATES.finished && entry.meta.state !== STATES.interrupted) continue
        if (entry.meta.expiresAt !== null && at >= entry.meta.expiresAt) {
          entry.meta = await expireMeta(entry.hash, entry.meta, at)
          expired += 1
        }
      }
      let remaining = entries
      if (remaining.length > maxBatches) {
        const excess = remaining.length - maxBatches
        const victims = remaining.filter((entry) => entry.meta.state === STATES.expired).sort(oldestFirst).slice(0, excess)
        if (victims.length > 0) {
          for (const victim of victims) await reclaimPayload(victim.hash)
          await backend.deleteMany('batches', victims.map((entry) => entry.key))
          const removed = new Set(victims.map((entry) => entry.key))
          remaining = remaining.filter((entry) => !removed.has(entry.key))
        }
      }
      await collectGarbage()
      return Object.freeze({ persistent: true, domainName, batches: remaining.length, interrupted, expired })
    } catch (error) {
      const failed = backend
      backend = undefined
      try {
        await failed.close()
      } catch (closeError) {
        warn('cannot release storage after failed open: ' + messageOf(closeError))
      }
      throw error
    }
  }

  function open() {
    if (closing || closePromise !== undefined) return Promise.reject(new BatchResultsError('STORE_CLOSED', 'batch results store is closed'))
    if (openPromise !== undefined) return openPromise
    openPromise = Promise.resolve().then(start)
    return openPromise
  }

  function close() {
    if (closePromise !== undefined) return closePromise
    closing = true
    closePromise = (async () => {
      if (openPromise !== undefined) {
        try {
          await openPromise
        } catch {
          // The open failure was already reported to open() and queued callers.
        }
      }
      await chain
      const current = backend
      backend = undefined
      if (current !== undefined) await current.close()
    })()
    return closePromise
  }

  function enqueue(job) {
    if (closing) return Promise.reject(new BatchResultsError('STORE_CLOSED', 'batch results store is closed'))
    if (openPromise === undefined) return Promise.reject(new BatchResultsError('STORE_NOT_OPEN', 'batch results store is not open'))
    const pending = chain.then(async () => {
      await openPromise
      return await job()
    })
    chain = pending.then(() => undefined, () => undefined)
    return pending
  }

  function requireIdentity(args, operation) {
    if (!isPlainObject(args)) throw new BatchResultsError('INVALID_ARGUMENT', operation + ' expects a plain options object')
    if (!isNonEmptyText(args.owner)) throw new BatchResultsError('INVALID_ARGUMENT', operation + ': owner must be a non-empty string')
    if (!isNonEmptyText(args.batchId)) throw new BatchResultsError('INVALID_ARGUMENT', operation + ': batchId must be a non-empty string')
    return { owner: args.owner, batchId: args.batchId }
  }

  /**
   * Create one running batch. A live duplicate (same owner and batchId) rejects with BATCH_EXISTS and
   * never resets or reruns stored work; an expired tombstone with the same identity may be replaced.
   * @param {{ owner: string, batchId: string, itemCount: number, stageCount: number, jobId?: string | null }} args
   * @returns {Promise<object>} lightweight metadata snapshot after the durable write.
   */
  async function begin(args) {
    const { owner, batchId } = requireIdentity(args, 'begin')
    const { itemCount, stageCount } = args
    if (!isPositiveCount(itemCount)) throw new BatchResultsError('INVALID_ARGUMENT', 'begin: itemCount must be a positive safe integer')
    if (!isPositiveCount(stageCount)) throw new BatchResultsError('INVALID_ARGUMENT', 'begin: stageCount must be a positive safe integer')
    if (itemCount > maxItems) {
      throw new BatchResultsError('LIMIT_EXCEEDED', 'begin: itemCount ' + itemCount + ' exceeds maxItems ' + maxItems, { details: { limit: 'maxItems', max: maxItems, value: itemCount } })
    }
    if (stageCount > maxStages) {
      throw new BatchResultsError('LIMIT_EXCEEDED', 'begin: stageCount ' + stageCount + ' exceeds maxStages ' + maxStages, { details: { limit: 'maxStages', max: maxStages, value: stageCount } })
    }
    const jobId = args.jobId === undefined || args.jobId === null ? null : args.jobId
    if (jobId !== null && !isNonEmptyText(jobId)) throw new BatchResultsError('INVALID_ARGUMENT', 'begin: jobId must be a non-empty string when present')
    return enqueue(async () => {
      const at = currentTime()
      const hash = identityHash(owner, batchId)
      const key = batchKeyOf(hash)
      let entries = listMetas()
      const existing = entries.find((entry) => entry.key === key)
      if (existing !== undefined) {
        const state = existing.meta.state
        const due = existing.meta.expiresAt !== null && at >= existing.meta.expiresAt
        if (state !== STATES.expired && !due) {
          throw new BatchResultsError('BATCH_EXISTS', 'batch ' + JSON.stringify(batchId) + ' already exists for owner ' + JSON.stringify(owner) + ' in state ' + state, {
            details: { owner, batchId, state },
          })
        }
        if (state === STATES.expired) await reclaimPayload(hash)
        else existing.meta = await expireMeta(hash, existing.meta, at)
      }
      for (const entry of entries) {
        if (entry.key === key) continue
        if ((entry.meta.state === STATES.finished || entry.meta.state === STATES.interrupted) &&
            entry.meta.expiresAt !== null && at >= entry.meta.expiresAt) {
          entry.meta = await expireMeta(entry.hash, entry.meta, at)
        }
      }
      if (existing === undefined) {
        while (entries.length >= maxBatches) {
          const victim = oldestTombstone(entries)
          if (victim === undefined) {
            throw new BatchResultsError('LIMIT_EXCEEDED', 'batch results store already holds ' + entries.length + ' batches (maxBatches ' + maxBatches + ')', {
              details: { limit: 'maxBatches', max: maxBatches, active: entries.filter((entry) => entry.meta.state !== STATES.expired).length },
            })
          }
          await reclaimPayload(victim.hash)
          await backend.deleteMany('batches', [victim.key])
          entries = entries.filter((entry) => entry.key !== victim.key)
        }
      } else if (entries.length > maxBatches) {
        const victims = entries.filter((entry) => entry.key !== key && entry.meta.state === STATES.expired).sort(oldestFirst).slice(0, entries.length - maxBatches)
        if (victims.length > 0) {
          for (const victim of victims) await reclaimPayload(victim.hash)
          await backend.deleteMany('batches', victims.map((entry) => entry.key))
          const removed = new Set(victims.map((entry) => entry.key))
          entries = entries.filter((entry) => !removed.has(entry.key))
        }
      }
      const meta = {
        v: 1, owner, batchId, jobId, itemCount, stageCount, state: STATES.running, status: null,
        createdAt: at, updatedAt: at, finishedAt: null, expiresAt: null, result: null,
      }
      await writeRecord('batches', key, meta)
      return publicMeta(meta)
    })
  }

  /**
   * Record one stage result for one item. The entry is committed only after every chunk and its manifest
   * are durable; failures roll back written chunks and reject explicitly. Duplicate item/stage pairs reject.
   * @param {{ owner: string, batchId: string, itemIndex: number, stageIndex: number, childId: string, agentName?: string, output?: unknown, error?: unknown }} args
   * @returns {Promise<object>} lightweight metadata snapshot of the owning batch.
   */
  async function record(args) {
    const { owner, batchId } = requireIdentity(args, 'record')
    const { itemIndex, stageIndex, childId, agentName } = args
    if (!isCount(itemIndex)) throw new BatchResultsError('INVALID_ARGUMENT', 'record: itemIndex must be a non-negative safe integer')
    if (!isCount(stageIndex)) throw new BatchResultsError('INVALID_ARGUMENT', 'record: stageIndex must be a non-negative safe integer')
    if (!isNonEmptyText(childId)) throw new BatchResultsError('INVALID_ARGUMENT', 'record: childId must be a non-empty string')
    if (agentName !== undefined && !isNonEmptyText(agentName)) throw new BatchResultsError('INVALID_ARGUMENT', 'record: agentName must be a non-empty string when present')
    const hasOutput = Object.hasOwn(args, 'output') && args.output !== undefined
    const hasError = Object.hasOwn(args, 'error') && args.error !== undefined
    if (hasOutput && !isJsonValue(args.output)) throw new BatchResultsError('INVALID_ARGUMENT', 'record: output must be a lossless JSON value')
    if (hasError && !isJsonValue(args.error)) throw new BatchResultsError('INVALID_ARGUMENT', 'record: error must be a lossless JSON value')
    const captured = { output: hasOutput ? cloneJson(args.output) : undefined, error: hasError ? cloneJson(args.error) : undefined }
    return enqueue(async () => {
      const at = currentTime()
      const { hash, key: batchKey, meta } = loadOwnedMeta(owner, batchId)
      if (meta.state === STATES.expired) throw expiredError(meta)
      if (meta.expiresAt !== null && at >= meta.expiresAt) {
        await expireMeta(hash, meta, at)
        throw expiredError(meta)
      }
      if (meta.state === STATES.finished) {
        throw new BatchResultsError('BATCH_FINISHED', 'batch ' + JSON.stringify(batchId) + ' is already finished', { details: { state: STATES.finished } })
      }
      if (meta.state === STATES.interrupted) {
        throw new BatchResultsError('BATCH_INTERRUPTED', 'batch ' + JSON.stringify(batchId) + ' was interrupted; completed stages are retained and it is not rerun', {
          details: { state: STATES.interrupted },
        })
      }
      if (meta.state !== STATES.running) throw corrupt('batch metadata has an unexpected state', { table: 'batches' })
      if (itemIndex >= meta.itemCount) {
        throw new BatchResultsError('INDEX_OUT_OF_RANGE', 'record: itemIndex ' + itemIndex + ' is outside 0..' + (meta.itemCount - 1), {
          details: { index: 'itemIndex', value: itemIndex, count: meta.itemCount },
        })
      }
      if (stageIndex >= meta.stageCount) {
        throw new BatchResultsError('INDEX_OUT_OF_RANGE', 'record: stageIndex ' + stageIndex + ' is outside 0..' + (meta.stageCount - 1), {
          details: { index: 'stageIndex', value: stageIndex, count: meta.stageCount },
        })
      }
      const entry = { itemIndex, stageIndex, childId }
      if (agentName !== undefined) entry.agentName = agentName
      if (hasOutput) entry.output = captured.output
      if (hasError) entry.error = captured.error
      entry.recordedAt = at
      const doc = JSON.stringify(entry)
      if (doc.length > maxResultChars) {
        throw new BatchResultsError('RESULT_TOO_LARGE', 'record: stage entry serializes to ' + doc.length + ' characters, above maxResultChars ' + maxResultChars, {
          details: { limit: 'maxResultChars', max: maxResultChars, actual: doc.length, view: 'stage' },
        })
      }
      const stageKey = stageKeyOf(hash, itemIndex, stageIndex)
      if (readStageManifest(stageKey) !== undefined) {
        throw new BatchResultsError('DUPLICATE_RECORD', 'record: stage ' + stageIndex + ' of item ' + itemIndex + ' is already recorded', {
          details: { itemIndex, stageIndex },
        })
      }
      let used = meta.result === null ? 0 : meta.result.chars
      for (let item = 0; item < meta.itemCount; item += 1) {
        for (let stage = 0; stage < meta.stageCount; stage += 1) {
          const existingStage = readStageManifest(stageKeyOf(hash, item, stage))
          if (existingStage !== undefined) used += existingStage.blob.chars
        }
      }
      if (used + doc.length > maxBatchChars) {
        throw new BatchResultsError('LIMIT_EXCEEDED', 'record: batch would hold ' + (used + doc.length) + ' serialized characters, above maxBatchChars ' + maxBatchChars, {
          details: { limit: 'maxBatchChars', max: maxBatchChars, used, requested: doc.length },
        })
      }
      const split = splitBlob(doc)
      const manifest = { v: 1, batchKey, itemIndex, stageIndex, recordedAt: at, blob: split.blob }
      const manifestSize = JSON.stringify(manifest).length
      if (manifestSize > maxRecordChars) {
        throw new BatchResultsError('LIMIT_EXCEEDED', 'record: stage manifest is ' + manifestSize + ' characters, above maxRecordChars ' + maxRecordChars, {
          details: { limit: 'maxRecordChars', record: 'stages', size: manifestSize, max: maxRecordChars },
        })
      }
      const keys = await writeChunks(hash, stageTag(itemIndex, stageIndex), split.pieces)
      try {
        await writeRecord('stages', stageKey, manifest)
      } catch (error) {
        await rollbackChunks(keys)
        throw error
      }
      return publicMeta(meta)
    })
  }

  /**
   * Commit the final { results, errors, details, ... } object for a running batch. The final result is
   * stored independently from stage entries. A finished or interrupted batch is immutable.
   * @param {{ owner: string, batchId: string, status: string, result: { results: unknown[], errors: unknown[], details?: unknown } }} args
   * @returns {Promise<object>} lightweight metadata snapshot with state finished.
   */
  async function finish(args) {
    const { owner, batchId } = requireIdentity(args, 'finish')
    const { status, result } = args
    if (!isNonEmptyText(status)) throw new BatchResultsError('INVALID_ARGUMENT', 'finish: status must be a non-empty string')
    if (!isJsonValue(result) || !isPlainObject(result)) throw new BatchResultsError('INVALID_ARGUMENT', 'finish: result must be a plain JSON object')
    if (!Array.isArray(result.results)) throw new BatchResultsError('INVALID_ARGUMENT', 'finish: result.results must be an array')
    if (!Array.isArray(result.errors)) throw new BatchResultsError('INVALID_ARGUMENT', 'finish: result.errors must be an array')
    const captured = cloneJson(result)
    return enqueue(async () => {
      const at = currentTime()
      const { hash, key, meta } = loadOwnedMeta(owner, batchId)
      if (meta.state === STATES.expired) throw expiredError(meta)
      if (meta.expiresAt !== null && at >= meta.expiresAt) {
        await expireMeta(hash, meta, at)
        throw expiredError(meta)
      }
      if (meta.state === STATES.finished) {
        throw new BatchResultsError('BATCH_FINISHED', 'batch ' + JSON.stringify(batchId) + ' is already finished', { details: { state: STATES.finished } })
      }
      if (meta.state === STATES.interrupted) {
        throw new BatchResultsError('BATCH_INTERRUPTED', 'batch ' + JSON.stringify(batchId) + ' was interrupted; it cannot be finished as if it had run', {
          details: { state: STATES.interrupted },
        })
      }
      if (meta.state !== STATES.running) throw corrupt('batch metadata has an unexpected state', { table: 'batches' })
      if (captured.results.length > meta.itemCount) {
        throw new BatchResultsError('INVALID_ARGUMENT', 'finish: result.results has ' + captured.results.length + ' entries, more than itemCount ' + meta.itemCount)
      }
      const doc = JSON.stringify(captured)
      if (doc.length > maxResultChars) {
        throw new BatchResultsError('RESULT_TOO_LARGE', 'finish: final result serializes to ' + doc.length + ' characters, above maxResultChars ' + maxResultChars, {
          details: { limit: 'maxResultChars', max: maxResultChars, actual: doc.length, view: 'final' },
        })
      }
      let used = 0
      for (let item = 0; item < meta.itemCount; item += 1) {
        for (let stage = 0; stage < meta.stageCount; stage += 1) {
          const existingStage = readStageManifest(stageKeyOf(hash, item, stage))
          if (existingStage !== undefined) used += existingStage.blob.chars
        }
      }
      if (used + doc.length > maxBatchChars) {
        throw new BatchResultsError('LIMIT_EXCEEDED', 'finish: batch would hold ' + (used + doc.length) + ' serialized characters, above maxBatchChars ' + maxBatchChars, {
          details: { limit: 'maxBatchChars', max: maxBatchChars, used, requested: doc.length },
        })
      }
      const split = splitBlob(doc)
      const nextMeta = {
        ...meta, state: STATES.finished, status, updatedAt: at, finishedAt: at, expiresAt: expiryFrom(at), result: split.blob,
      }
      const metaSize = JSON.stringify(nextMeta).length
      if (metaSize > maxRecordChars) {
        throw new BatchResultsError('LIMIT_EXCEEDED', 'finish: batch metadata is ' + metaSize + ' characters, above maxRecordChars ' + maxRecordChars, {
          details: { limit: 'maxRecordChars', record: 'batches', size: metaSize, max: maxRecordChars },
        })
      }
      const keys = await writeChunks(hash, 'f', split.pieces)
      try {
        await writeRecord('batches', key, nextMeta)
      } catch (error) {
        await rollbackChunks(keys)
        throw error
      }
      return publicMeta(nextMeta)
    })
  }

  /**
   * Read one logical JSON view as losslessly concatenable text fragments.
   *
   * Views: no index selects the final result as passed to finish; itemIndex alone selects the stored
   * final results[itemIndex] entry; stageIndex selects an array of recorded stage entries in item order;
   * itemIndex with stageIndex selects that single stage entry. Every response carries lightweight
   * identity/state metadata in meta. offset counts UTF-16 code units into the complete view JSON;
   * nextOffset is the next offset to request, or null when the view is complete. limit is clamped to
   * maxPageChars and bounds both text.length and its JSON-escaped length.
   *
   * @param {{ owner: string, batchId: string, itemIndex?: number, stageIndex?: number, offset?: number, limit?: number }} args
   * @returns {Promise<{ text: string, nextOffset: number | null, totalChars: number, offset: number, limit: number, view: 'final' | 'final-item' | 'stage' | 'stage-item', meta: object }>}
   */
  async function read(args) {
    const { owner, batchId } = requireIdentity(args, 'read')
    const { itemIndex, stageIndex } = args
    const offset = args.offset === undefined ? 0 : args.offset
    if (itemIndex !== undefined && !isCount(itemIndex)) throw new BatchResultsError('INVALID_ARGUMENT', 'read: itemIndex must be a non-negative safe integer when present')
    if (stageIndex !== undefined && !isCount(stageIndex)) throw new BatchResultsError('INVALID_ARGUMENT', 'read: stageIndex must be a non-negative safe integer when present')
    if (!isCount(offset)) throw new BatchResultsError('INVALID_ARGUMENT', 'read: offset must be a non-negative safe integer')
    let limit = maxPageChars
    if (args.limit !== undefined) {
      if (!Number.isSafeInteger(args.limit) || args.limit < 1) throw new BatchResultsError('INVALID_ARGUMENT', 'read: limit must be a positive safe integer')
      if (args.limit < MIN_PAGE_CHARS) throw new BatchResultsError('INVALID_ARGUMENT', 'read: limit must be at least ' + MIN_PAGE_CHARS)
      limit = Math.min(args.limit, maxPageChars)
    }
    return enqueue(async () => {
      const at = currentTime()
      const { hash, meta } = loadOwnedMeta(owner, batchId)
      if (meta.state === STATES.expired) throw expiredError(meta)
      if (meta.expiresAt !== null && at >= meta.expiresAt) {
        await expireMeta(hash, meta, at)
        throw expiredError(meta)
      }
      let doc
      let view
      if (stageIndex !== undefined) {
        if (stageIndex >= meta.stageCount) {
          throw new BatchResultsError('INDEX_OUT_OF_RANGE', 'read: stageIndex ' + stageIndex + ' is outside 0..' + (meta.stageCount - 1), {
            details: { index: 'stageIndex', value: stageIndex, count: meta.stageCount },
          })
        }
        if (itemIndex !== undefined) {
          if (itemIndex >= meta.itemCount) {
            throw new BatchResultsError('INDEX_OUT_OF_RANGE', 'read: itemIndex ' + itemIndex + ' is outside 0..' + (meta.itemCount - 1), {
              details: { index: 'itemIndex', value: itemIndex, count: meta.itemCount },
            })
          }
          const manifest = readStageManifest(stageKeyOf(hash, itemIndex, stageIndex))
          if (manifest === undefined) {
            throw new BatchResultsError('RECORD_NOT_FOUND', 'no stage record for item ' + itemIndex + ' stage ' + stageIndex, { details: { itemIndex, stageIndex } })
          }
          if (manifest.batchKey !== batchKeyOf(hash) || manifest.itemIndex !== itemIndex || manifest.stageIndex !== stageIndex) {
            throw corrupt('stage manifest identity does not match its key', { table: 'stages' })
          }
          doc = assemble(hash, stageTag(itemIndex, stageIndex), manifest.blob)
          view = 'stage-item'
        } else {
          const docs = []
          for (let item = 0; item < meta.itemCount; item += 1) {
            const manifest = readStageManifest(stageKeyOf(hash, item, stageIndex))
            if (manifest === undefined) continue
            if (manifest.batchKey !== batchKeyOf(hash) || manifest.itemIndex !== item || manifest.stageIndex !== stageIndex) {
              throw corrupt('stage manifest identity does not match its key', { table: 'stages' })
            }
            docs.push(assemble(hash, stageTag(item, stageIndex), manifest.blob))
          }
          if (docs.length === 0) {
            throw new BatchResultsError('RECORD_NOT_FOUND', 'no stage records exist for stage ' + stageIndex, { details: { stageIndex } })
          }
          doc = '[' + docs.join(',') + ']'
          view = 'stage'
        }
      } else {
        if (itemIndex !== undefined && itemIndex >= meta.itemCount) {
          throw new BatchResultsError('INDEX_OUT_OF_RANGE', 'read: itemIndex ' + itemIndex + ' is outside 0..' + (meta.itemCount - 1), {
            details: { index: 'itemIndex', value: itemIndex, count: meta.itemCount },
          })
        }
        if (meta.state !== STATES.finished) {
          throw new BatchResultsError('RESULT_NOT_AVAILABLE', 'batch ' + JSON.stringify(batchId) + ' has no final result in state ' + meta.state, {
            details: { state: meta.state },
          })
        }
        if (meta.result === null) throw corrupt('finished batch has no result manifest', { table: 'batches' })
        const full = assemble(hash, 'f', meta.result)
        if (itemIndex === undefined) {
          doc = full
          view = 'final'
        } else {
          let parsed
          try {
            parsed = JSON.parse(full)
          } catch (error) {
            throw corrupt('final result is not valid JSON', { reason: 'invalid-json' }, error)
          }
          if (!isPlainObject(parsed) || !Array.isArray(parsed.results)) throw corrupt('final result lacks a results array', { reason: 'invalid-result' })
          if (itemIndex >= parsed.results.length) {
            throw new BatchResultsError('RECORD_NOT_FOUND', 'final result has no entry for item ' + itemIndex, { details: { itemIndex, view: 'final-item' } })
          }
          const item = parsed.results[itemIndex]
          if (item === undefined) throw corrupt('final result contains a sparse results array', { reason: 'invalid-result' })
          doc = JSON.stringify(item)
          if (typeof doc !== 'string') throw corrupt('final result item is not JSON data', { reason: 'invalid-result' })
          view = 'final-item'
        }
      }
      if (offset > doc.length) {
        throw new BatchResultsError('OFFSET_OUT_OF_RANGE', 'read: offset ' + offset + ' is beyond totalChars ' + doc.length, {
          details: { offset, totalChars: doc.length },
        })
      }
      let text = ''
      let nextOffset = null
      if (offset < doc.length) {
        const end = pageEnd(doc, offset, limit)
        if (end <= offset) throw new BatchResultsError('INVALID_ARGUMENT', 'read: limit ' + limit + ' is too small for the next JSON token')
        text = doc.slice(offset, end)
        nextOffset = end < doc.length ? end : null
      }
      return { text, nextOffset, totalChars: doc.length, offset, limit, view, meta: publicMeta(meta) }
    })
  }

  return { open, begin, record, finish, read, close }
}
