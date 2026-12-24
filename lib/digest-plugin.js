/**
 * Standalone digest host component (`@sshirkit/dsh-orchestrator/digest`).
 *
 * Mounts the read-only `orchestratorDigest` Typert Remote without opening any
 * storage domain and without requiring the main orchestrator plugin. Batch data
 * comes from the optional `orchestratorDigestSource` service when present, falling
 * back to a best-effort read-only view of an already-open batch-results domain.
 */

import { readSessionEvents } from './reconcile.js'
import {
  BATCH_RESULTS_DOMAIN, STATES, batchKeyOf, chunkKeyOf, identityHash,
  parseBatchMeta, parseChunkRecord, sha256,
} from './batch-results-codec.js'
import {
  DIGEST_MAX_DETAIL_CHARS, DIGEST_REMOTE_FACE, DIGEST_REMOTE_NAMESPACE, DIGEST_REMOTE_PACKAGE,
  buildDigestDetail, buildSessionDigest, createDigestRemoteDescriptors,
} from './digest-index.js'
import { eventData, eventName, oneLine } from './supervision-log.js'

export const name = 'orchestrator-digest'
export const inject = ['sessions', 'typert']

const PREVIEW_READ_CHARS = 161
const BATCH_PREVIEW_CHARS = 160

/** @param {unknown} value Candidate value. @returns {boolean} Whether it is a non-array object. */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} error Thrown value. @returns {string} Message text. */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read an optional host service without making it a hard dependency.
 * @param {object} ctx Host plugin context.
 * @param {string} service Service key.
 * @returns {unknown} The service or undefined.
 */
function optionalService(ctx, service) {
  try {
    return ctx?.get?.(service) ?? ctx?.[service]
  } catch {
    return undefined
  }
}

/**
 * Validate `listDigest` input.
 * @param {unknown} input Wire request object.
 * @returns {{ ok: true, sessionId: string, afterSeq?: number } | { ok: false, error: string }} Check result.
 */
function validateListInput(input) {
  if (!isObject(input)) return { ok: false, error: 'input must be an object' }
  if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '') {
    return { ok: false, error: 'sessionId must be a non-empty string' }
  }
  if (input.afterSeq !== undefined &&
      (typeof input.afterSeq !== 'number' || !Number.isFinite(input.afterSeq) || input.afterSeq < 0)) {
    return { ok: false, error: 'afterSeq must be a non-negative finite number' }
  }
  return input.afterSeq === undefined
    ? { ok: true, sessionId: input.sessionId }
    : { ok: true, sessionId: input.sessionId, afterSeq: input.afterSeq }
}

/**
 * Validate `getDigestDetail` input.
 * @param {unknown} input Wire request object.
 * @returns {{ ok: true, sessionId: string, itemId: string } | { ok: false, error: string }} Check result.
 */
function validateDetailInput(input) {
  if (!isObject(input)) return { ok: false, error: 'input must be an object' }
  if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '') {
    return { ok: false, error: 'sessionId must be a non-empty string' }
  }
  if (typeof input.itemId !== 'string' || input.itemId.trim() === '') {
    return { ok: false, error: 'itemId must be a non-empty string' }
  }
  return { ok: true, sessionId: input.sessionId, itemId: input.itemId }
}

/**
 * Read a live or cold session log through the shared read-only adapter.
 * @param {object} ctx Host plugin context.
 * @param {string} sessionId Session id.
 * @returns {Promise<object[] | null>} Events or null when unavailable.
 */
async function readEvents(ctx, sessionId) {
  return readSessionEvents({
    sessions: optionalService(ctx, 'sessions'),
    sessionQuery: optionalService(ctx, 'sessionQuery'),
    sessionId,
  })
}

/**
 * Preload optional delegate metadata for completed settlements in the log.
 * @param {object} ctx Host plugin context.
 * @param {object[]} events Session events.
 * @returns {Promise<((childId: string) => object | undefined) | undefined>} Sync lookup for pure indexing.
 */
async function buildDelegateLookup(ctx, events) {
  const source = optionalService(ctx, 'orchestratorDigestSource')
  if (!isObject(source) || typeof source.getDelegateInfo !== 'function') return undefined
  const ids = new Set()
  for (const event of events) {
    if (eventName(event) !== 'user/message') continue
    const data = eventData(event)
    const message = isObject(data.message) ? data.message : data
    const from = message.source ?? data.source
    if (from?.kind === 'subagent-settled' && from.stopReason === 'completed' &&
        typeof from.senderSessionId === 'string' && from.senderSessionId !== '') {
      ids.add(from.senderSessionId)
    }
  }
  if (ids.size === 0) return undefined
  const infoByChild = new Map()
  for (const childId of ids) {
    try {
      const info = await source.getDelegateInfo(childId)
      if (info !== undefined && info !== null) infoByChild.set(childId, info)
    } catch {
      // Metadata enriches titles and labels; a lookup failure never hides a delivery.
    }
  }
  return (childId) => infoByChild.get(childId)
}

/**
 * Call the optional source's finished-batch listing.
 * @param {unknown} source Optional digest source service.
 * @param {string} sessionId Session id.
 * @returns {Promise<unknown[] | null>} Listed batches, or null when unavailable.
 */
async function listSourceBatches(source, sessionId) {
  if (!isObject(source) || typeof source.listFinishedBatches !== 'function') return null
  try {
    const listed = await source.listFinishedBatches(sessionId)
    if (Array.isArray(listed)) return listed
    if (isObject(listed) && Array.isArray(listed.batches)) return listed.batches
    return null
  } catch {
    return null
  }
}

/**
 * Keep the public batch fields and fill missing previews or detail text from the source.
 * @param {object} source Digest source service.
 * @param {string} sessionId Session id.
 * @param {unknown[]} listed Raw listed batches.
 * @param {{ maxChars: number, forDetail: boolean }} options Read mode.
 * @returns {Promise<object[]>} Normalized batch descriptors.
 */
async function enrichSourceBatches(source, sessionId, listed, { maxChars, forDetail }) {
  const batches = []
  for (const raw of listed) {
    if (!isObject(raw) || typeof raw.batchId !== 'string' || raw.batchId.trim() === '') continue
    if (raw.status !== 'completed') continue
    let text = typeof raw.text === 'string' ? raw.text : undefined
    let preview = typeof raw.preview === 'string' && raw.preview.trim() !== '' ? raw.preview : undefined
    const needRead = forDetail ? text === undefined : preview === undefined && text === undefined
    if (needRead && typeof source.readBatchText === 'function') {
      try {
        const read = await source.readBatchText(sessionId, raw.batchId, {
          maxChars: forDetail ? maxChars : PREVIEW_READ_CHARS,
        })
        if (typeof read === 'string') text = read
        else if (isObject(read) && typeof read.text === 'string') text = read.text
      } catch {
        // A missing text read leaves the preview-only item usable.
      }
    }
    if (preview === undefined && text !== undefined) preview = oneLine(text, BATCH_PREVIEW_CHARS)
    if (forDetail && text === undefined && preview !== undefined) text = preview
    batches.push({
      batchId: raw.batchId,
      status: raw.status,
      itemCount: raw.itemCount,
      stageCount: raw.stageCount,
      createdAt: raw.createdAt,
      finishedAt: raw.finishedAt,
      ...(text === undefined ? {} : { text }),
      ...(preview === undefined ? {} : { preview }),
    })
  }
  return batches
}

/**
 * Derive a compact fallback preview from a stored final batch result.
 * @param {unknown} parsed Parsed final result JSON.
 * @param {string} raw Raw final result JSON.
 * @returns {string} Single-line preview capped at 160 characters.
 */
function storedBatchPreview(parsed, raw) {
  if (isObject(parsed) && Array.isArray(parsed.results)) {
    for (const item of parsed.results) {
      if (item === null || item === undefined) continue
      let text
      if (typeof item === 'string') text = item
      else {
        try { text = JSON.stringify(item) } catch { text = undefined }
      }
      if (typeof text === 'string' && text.trim() !== '') return oneLine(text, BATCH_PREVIEW_CHARS)
    }
  }
  return oneLine(raw, BATCH_PREVIEW_CHARS)
}

/**
 * Read completed batches from an already-open batch-results domain without writing.
 * Any storage or integrity failure silently degrades to an empty list with source unavailable.
 * @param {object} ctx Host plugin context.
 * @param {string} sessionId Session id (batch owner).
 * @returns {{ batches: object[], hasOrchestrateSource: boolean }} Read-only batch view.
 */
function readStoredBatches(ctx, sessionId) {
  try {
    const storage = optionalService(ctx, 'storageDomain')
    const domain = storage?.get?.(BATCH_RESULTS_DOMAIN)
    if (!isObject(domain) || typeof domain.table !== 'function') {
      return { batches: [], hasOrchestrateSource: false }
    }
    const chunkTable = domain.table('chunks')
    const rows = Array.from(domain.table('batches').entries())
    const batches = []
    for (const [key, rawMeta] of rows) {
      const meta = parseBatchMeta(rawMeta)
      if (meta.owner !== sessionId || meta.state !== STATES.finished || meta.status !== 'completed' || meta.result === null) continue
      const hash = identityHash(meta.owner, meta.batchId)
      if (key !== batchKeyOf(hash)) continue
      const pieces = []
      for (let index = 0; index < meta.result.chunks; index += 1) {
        const chunk = parseChunkRecord(chunkTable.get(chunkKeyOf(hash, 'f', index)))
        pieces.push(chunk.text)
      }
      const rawText = pieces.join('')
      if (rawText.length !== meta.result.chars || sha256(rawText) !== meta.result.hash) {
        throw new Error('batch result integrity check failed')
      }
      const parsed = JSON.parse(rawText)
      const text = JSON.stringify(parsed, null, 2) ?? rawText
      batches.push({
        batchId: meta.batchId,
        status: meta.status,
        itemCount: meta.itemCount,
        stageCount: meta.stageCount,
        createdAt: meta.createdAt,
        finishedAt: meta.finishedAt,
        text,
        preview: storedBatchPreview(parsed, rawText),
      })
    }
    return { batches, hasOrchestrateSource: true }
  } catch {
    return { batches: [], hasOrchestrateSource: false }
  }
}

/**
 * Load orchestrate batches: optional source service first, read-only storage fallback second.
 * @param {object} ctx Host plugin context.
 * @param {string} sessionId Session id.
 * @param {{ forDetail: boolean }} options Read mode.
 * @returns {Promise<{ batches: object[], hasOrchestrateSource: boolean }>} Loaded batches and source flag.
 */
async function loadBatches(ctx, sessionId, { forDetail }) {
  const source = optionalService(ctx, 'orchestratorDigestSource')
  const listed = await listSourceBatches(source, sessionId)
  if (listed !== null) {
    const maxChars = forDetail ? DIGEST_MAX_DETAIL_CHARS + 1 : PREVIEW_READ_CHARS
    return { batches: await enrichSourceBatches(source, sessionId, listed, { maxChars, forDetail }), hasOrchestrateSource: true }
  }
  return readStoredBatches(ctx, sessionId)
}

/** @param {object} ctx Host plugin context. @returns {{ listDigest: Function, getDigestDetail: Function }} Remote service methods. */
function createDigestService(ctx) {
  async function listDigest(input) {
    try {
      const checked = validateListInput(input)
      if (!checked.ok) return checked
      const events = await readEvents(ctx, checked.sessionId)
      if (events === null) return { ok: false, error: 'session log is unavailable' }
      const delegateLookup = await buildDelegateLookup(ctx, events)
      const { batches, hasOrchestrateSource } = await loadBatches(ctx, checked.sessionId, { forDetail: false })
      const digest = buildSessionDigest(events, {
        sessionId: checked.sessionId,
        ...(checked.afterSeq === undefined ? {} : { afterSeq: checked.afterSeq }),
        delegateLookup, batches, hasOrchestrateSource,
      })
      return { ok: true, ...digest }
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
  }

  async function getDigestDetail(input) {
    try {
      const checked = validateDetailInput(input)
      if (!checked.ok) return checked
      const events = await readEvents(ctx, checked.sessionId)
      if (events === null) return { ok: false, error: 'session log is unavailable' }
      const delegateLookup = await buildDelegateLookup(ctx, events)
      const { batches } = await loadBatches(ctx, checked.sessionId, { forDetail: true })
      const detail = buildDigestDetail(events, {
        sessionId: checked.sessionId, itemId: checked.itemId, delegateLookup, batches,
        maxDetailChars: DIGEST_MAX_DETAIL_CHARS,
      })
      if (detail === null) return { ok: false, error: `digest item not found: ${checked.itemId}` }
      return { ok: true, item: detail }
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
  }

  return { listDigest, getDigestDetail }
}

/**
 * Emit a diagnostic warning without letting a logger failure affect the component.
 * @param {object} ctx Host plugin context.
 * @param {string} text Warning text.
 * @returns {void}
 */
function warn(ctx, text) {
  try {
    ctx?.logger?.warn?.(`orchestrator-digest: ${text}`)
  } catch {
    // A diagnostic logger must not break mount or release.
  }
}

/**
 * Mount the digest service and its Typert Remote on the context that owns them.
 * @param {object} ctx Host plugin context.
 * @returns {void}
 */
function mountRemote(ctx) {
  if (typeof ctx?.provide !== 'function') {
    warn(ctx, `register skipped: ctx.provide is unavailable (${DIGEST_REMOTE_PACKAGE}#${DIGEST_REMOTE_FACE})`)
    return
  }
  const typert = optionalService(ctx, 'typert')
  if (typeof typert?.register !== 'function') {
    warn(ctx, `register skipped: Typert is unavailable (${DIGEST_REMOTE_PACKAGE}#${DIGEST_REMOTE_FACE})`)
    return
  }
  const service = createDigestService(ctx)
  service.typertRemote = Object.freeze({
    service, serviceKey: DIGEST_REMOTE_NAMESPACE, namespace: DIGEST_REMOTE_NAMESPACE,
  })
  let unprovide
  let unregister
  let closing
  const release = async (label, disposer) => {
    try {
      await disposer?.()
    } catch (error) {
      warn(ctx, `cleanup failed for ${label}: ${errorMessage(error)}`)
    }
  }
  const dispose = () => {
    if (closing) return closing
    closing = Promise.all([
      release(`Typert Remote ${DIGEST_REMOTE_PACKAGE}#${DIGEST_REMOTE_FACE}`, unregister),
      release(`service ${DIGEST_REMOTE_NAMESPACE}`, unprovide),
    ]).then(() => undefined)
    return closing
  }
  try {
    unprovide = ctx.provide(DIGEST_REMOTE_NAMESPACE, service)
    unregister = typert.register({
      package: DIGEST_REMOTE_PACKAGE,
      face: DIGEST_REMOTE_FACE,
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: createDigestRemoteDescriptors(),
    })
  } catch (error) {
    warn(ctx, `Typert Remote mount failed (${DIGEST_REMOTE_PACKAGE}#${DIGEST_REMOTE_FACE}): ${errorMessage(error)}`)
    void dispose()
    return
  }
  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => () => dispose())
    else if (typeof ctx.on === 'function') ctx.on('dispose', () => dispose())
  } catch (error) {
    warn(ctx, `lifecycle cleanup registration failed (${DIGEST_REMOTE_PACKAGE}#${DIGEST_REMOTE_FACE}): ${errorMessage(error)}`)
    void dispose()
  }
}

/**
 * Mount the digest Remote once `sessions` and `typert` are ready.
 * Cordis waits for both declared services; a direct host that applies early with
 * `ctx.inject` gets the same mount when Typert becomes active.
 * @param {object} ctx Host plugin context.
 * @returns {void}
 */
export function apply(ctx) {
  if (typeof ctx?.inject === 'function' && typeof optionalService(ctx, 'typert')?.register !== 'function') {
    try {
      ctx.inject(['typert'], (scopedCtx) => { mountRemote(scopedCtx) })
    } catch (error) {
      warn(ctx, `cannot wait for Typert (${DIGEST_REMOTE_PACKAGE}#${DIGEST_REMOTE_FACE}): ${errorMessage(error)}`)
    }
    return
  }
  mountRemote(ctx)
}
