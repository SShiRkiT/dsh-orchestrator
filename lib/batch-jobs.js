/**
 * Official host Job adapter for orchestration batches.
 *
 * Keeps the synchronous official `ctx.jobs` contract intact: `start(spec)` must
 * return the new job id synchronously and `run(handle)` must return
 * `{ cancel, done }` synchronously. This module only owns that adapter boundary;
 * orchestrate wiring, persistence and tools stay outside it.
 *
 * Each live `owner + batchId` maps to at most one official job. The task receives
 * its own AbortSignal; `done` waits for task cleanup and always resolves to a
 * JobOutcome with status `completed`, `killed` or `failed` (never rejects).
 * This map only rejects retries that reuse a live batchId. Duplicate submission of
 * one host call is suppressed earlier, before a new batchId exists, by orchestrate's
 * in-process bounded session + exec.callId ledger; this adapter keeps no
 * cross-process or persistent dedupe tombstone.
 * Degradation happens only when the service is absent or the official starter
 * rejects with JOB_CONTROLLER_UNAVAILABLE before `run(handle)` is invoked.
 *
 * @module @sshirkit/dsh-orchestrator/batch-jobs
 */

/** Official jobs.kind used for every orchestration batch. */
import { pickLocale, resolveLocale } from './locale.js'

export const ORCHESTRATE_JOB_KIND = 'orchestrate'

/** Per-job output budget passed to the official Job service. */
export const BATCH_JOB_OUTPUT_LIMIT_BYTES = 2048

const TERMINAL_STATUSES = new Set(['completed', 'killed', 'failed'])
const BATCH_JOBS_CLOSED = 'BATCH_JOBS_CLOSED'
const BATCH_JOB_ALREADY_ACTIVE = 'BATCH_JOB_ALREADY_ACTIVE'
const CONTROLLER_UNAVAILABLE = 'JOB_CONTROLLER_UNAVAILABLE'
const DISPOSE_REASON = 'plugin unloaded'
const DEFAULT_CANCEL_REASON = 'batch job cancelled'
const serviceMissingMessage = (locale) => pickLocale(
  locale,
  '官方后台 Job 不可用：缺少 ctx.jobs 服务或其 start/kill 能力，请改用前台路径执行批次。',
  'Official background Jobs are unavailable: missing ctx.jobs service or its start/kill capability. Run the batch on the foreground path instead.',
)

/**
 * @typedef {{ status: 'completed' | 'killed' | 'failed', detail?: string, result?: string, [key: string]: unknown }} JobOutcome
 * @typedef {{ id: string, append?: (text: string, options?: unknown) => void, updateProgress?: (line: string) => void }} OfficialJobHandle
 * @typedef {{ cancel: (reason?: unknown) => void, done: PromiseLike<JobOutcome> | Promise<JobOutcome> }} OfficialJobHooks
 * @typedef {{ owner: string, kind: string, label: string, outputLimitBytes: number, run: (handle: OfficialJobHandle) => OfficialJobHooks }} OfficialJobSpec
 * @typedef {{ start: (spec: OfficialJobSpec) => string, kill: (id: string, caller: string, reason?: string) => unknown }} OfficialJobService
 * @typedef {{ warn?: (...args: unknown[]) => void }} BatchJobsLogger
 * @typedef {{ owner: string, batchId: string, label?: string, task: (context: { jobId: string, signal: AbortSignal, handle: OfficialJobHandle }) => JobOutcome | Promise<JobOutcome> }} BatchJobStartInput
 * @typedef {{ started: true, jobId: string }} BatchJobStarted
 * @typedef {{ started: false, code: 'jobs-unavailable' | 'job-controller-unavailable', message: string }} BatchJobUnavailable
 * @typedef {{ outcome: 'requested', jobId: string, batchId: string, owner: string }} BatchJobCancelRequested
 * @typedef {{ outcome: 'not-found' }} BatchJobCancelNotFound
 */

/**
 * Convert any abort reason into an Error so tasks can read `signal.reason.message`.
 * @param {unknown} reason
 * @param {string} fallback
 * @returns {Error}
 */
function abortError(reason, fallback) {
  if (reason instanceof Error) return reason
  if (typeof reason === 'string' && reason.trim() !== '') return new Error(reason)
  if (reason && typeof reason === 'object' && typeof reason.message === 'string' && reason.message.trim() !== '') {
    return new Error(reason.message, { cause: reason })
  }
  return new Error(fallback)
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function messageOf(error) {
  if (error instanceof Error) return error.message || error.name || ''
  if (typeof error === 'string') return error
  try { return error === undefined ? '' : String(error) } catch { return '' }
}

/**
 * @param {unknown} error
 * @returns {JobOutcome}
 */
function failedOutcome(error, locale) {
  const detail = messageOf(error)
  return { status: 'failed', detail: detail.trim() === '' ? pickLocale(locale, '后台批次任务失败', 'batch task failed') : detail }
}

/**
 * Accept only the three official terminal statuses. Everything else settles as failed.
 * @param {unknown} value
 * @returns {JobOutcome}
 */
function normalizeOutcome(value, locale) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return {
      status: 'failed',
      detail: pickLocale(
        locale,
        '后台任务返回了无效的 JobOutcome；预期格式为 { status: completed | killed | failed }',
        'batch task returned an invalid JobOutcome; expected { status: completed | killed | failed }',
      ),
    }
  }
  const status = /** @type {{ status?: unknown }} */ (value).status
  if (typeof status !== 'string' || !TERMINAL_STATUSES.has(status)) {
    const shown = typeof status === 'string' ? ' ' + JSON.stringify(status) : ''
    return {
      status: 'failed',
      detail: pickLocale(
        locale,
        '后台任务返回了无效的 JobOutcome 状态' + shown + '；预期为 completed、killed 或 failed',
        'batch task returned an invalid JobOutcome status' + shown + '; expected completed, killed or failed',
      ),
    }
  }
  return /** @type {JobOutcome} */ (value)
}

/**
 * Create the official Job adapter for one plugin instance.
 *
 * @param {{ jobs?: OfficialJobService | (() => OfficialJobService | undefined), logger?: BatchJobsLogger, getLocale?: unknown, locale?: unknown }} [options]
 *   `jobs` may be the service or a getter (read on each start); `logger.warn` is best-effort only.
 * @returns {{
 *   start: (input: BatchJobStartInput) => Promise<BatchJobStarted | BatchJobUnavailable>,
 *   cancel: (owner: string, batchId: string, reason?: string) => BatchJobCancelRequested | BatchJobCancelNotFound,
 *   activeJob: (owner: string, batchId: string) => { owner: string, batchId: string, jobId: string } | undefined,
 *   lastUnavailable: () => BatchJobUnavailable | undefined,
 *   trackForeground: (run: { owner: string, batchId: string, controller: AbortController, done: PromiseLike<unknown> | Promise<unknown> | unknown }) => void,
 *   dispose: () => Promise<void>,
 * }}
 */
export function createBatchJobs(options = {}) {
  const { jobs, logger } = options ?? {}
  const localeInput = options?.getLocale ?? options?.locale
  const currentLocale = () => resolveLocale(localeInput)
  /** @type {Map<string, { owner: string, batchId: string, jobId: string, service: OfficialJobService, controller: AbortController, cancelRequested: boolean, done?: Promise<JobOutcome> }>} */
  const active = new Map()
  /** @type {Set<{ owner: string, batchId: string, controller: AbortController, settled: Promise<void> }>} */
  const foregrounds = new Set()
  /** @type {BatchJobUnavailable | undefined} */
  let unavailable
  let closed = false
  /** @type {Promise<void> | undefined} */
  let disposing

  /** @param {string} owner @param {string} batchId */
  const keyOf = (owner, batchId) => JSON.stringify([owner, batchId])

  /** @param {string} message @param {unknown} [detail] */
  function warn(message, detail) {
    try {
      if (logger && typeof logger.warn === 'function') logger.warn(message, detail)
    } catch {
      // Diagnostics must never change cancellation or cleanup behavior.
    }
  }

  /** @returns {OfficialJobService | undefined} */
  function resolveService() {
    const candidate = typeof jobs === 'function' ? jobs() : jobs
    if (!candidate || typeof candidate.start !== 'function' || typeof candidate.kill !== 'function') return undefined
    return candidate
  }

  /** @param {'jobs-unavailable' | 'job-controller-unavailable'} code @param {string} message @returns {BatchJobUnavailable} */
  function markUnavailable(code, message) {
    unavailable = Object.freeze({ started: false, code, message })
    return unavailable
  }

  /**
   * Abort a background task once, preserving the first cancellation reason.
   * @param {{ controller: AbortController }} record
   * @param {unknown} reason
   * @param {string} fallback
   */
  function abortRecord(record, reason, fallback) {
    if (record.controller.signal.aborted) return
    record.controller.abort(abortError(reason, fallback))
  }

  /** @param {{ owner: string, batchId: string, jobId: string }} entry @returns {BatchJobCancelRequested} */
  function requested(entry) {
    return { outcome: 'requested', jobId: entry.jobId, batchId: entry.batchId, owner: entry.owner }
  }

  /**
   * Request official cancellation at most once per live mapping. The local abort
   * is an idempotent safety net in case the official kill call races or throws.
   * @param {{ owner: string, batchId: string, jobId: string, service: OfficialJobService, controller: AbortController, cancelRequested: boolean }} entry
   * @param {string | undefined} reason
   * @returns {BatchJobCancelRequested}
   */
  function requestCancel(entry, reason) {
    if (entry.cancelRequested) return requested(entry)
    entry.cancelRequested = true
    try {
      entry.service.kill(entry.jobId, entry.owner, reason)
    } catch (error) {
      warn('batch job official kill failed; aborting locally', error)
    }
    abortRecord(entry, reason, DEFAULT_CANCEL_REASON)
    return requested(entry)
  }

  /**
   * Start one task as an official background Job. Resolves with a degradation
   * receipt only for an absent service or JOB_CONTROLLER_UNAVAILABLE before run.
   * All other starter failures reject once and never invoke the task again.
   * @param {BatchJobStartInput} input
   * @returns {Promise<BatchJobStarted | BatchJobUnavailable>}
   */
  async function start(input) {
    const loc = currentLocale()
    if (closed) {
      throw Object.assign(
        new Error(pickLocale(loc, '后台 Job 控制器已销毁', 'batch jobs controller is disposed')),
        { name: 'BatchJobsError', code: BATCH_JOBS_CLOSED },
      )
    }
    const { owner, batchId, label, task } = input ?? {}
    if (typeof owner !== 'string' || owner.trim() === '') {
      throw new TypeError(pickLocale(loc, 'batch-jobs start: owner 必须是非空字符串', 'batch-jobs start: owner must be a non-empty string'))
    }
    if (typeof batchId !== 'string' || batchId.trim() === '') {
      throw new TypeError(pickLocale(loc, 'batch-jobs start: batchId 必须是非空字符串', 'batch-jobs start: batchId must be a non-empty string'))
    }
    if (task === null || typeof task !== 'function') {
      throw new TypeError(pickLocale(loc, 'batch-jobs start: task 必须是函数', 'batch-jobs start: task must be a function'))
    }
    const jobLabel = label === undefined || label === null ? 'orchestrate ' + batchId : label
    if (typeof jobLabel !== 'string' || jobLabel.trim() === '') {
      throw new TypeError(pickLocale(loc, 'batch-jobs start: 提供 label 时必须是非空字符串', 'batch-jobs start: label must be a non-empty string when provided'))
    }
    const key = keyOf(owner, batchId)
    const existing = active.get(key)
    if (existing) {
      throw Object.assign(
        new Error(pickLocale(
          loc,
          '批次 ' + batchId + ' 已有正在运行的后台 Job ' + existing.jobId,
          'batch ' + batchId + ' already has active job ' + existing.jobId,
        )),
        { name: 'BatchJobsError', code: BATCH_JOB_ALREADY_ACTIVE },
      )
    }
    const service = resolveService()
    if (!service) return markUnavailable('jobs-unavailable', serviceMissingMessage(loc))

    /** @type {{ owner: string, batchId: string, jobId: string, service: OfficialJobService, controller: AbortController, cancelRequested: boolean, done?: Promise<JobOutcome> } | undefined} */
    let record
    /** @type {OfficialJobSpec} */
    const spec = {
      owner,
      kind: ORCHESTRATE_JOB_KIND,
      label: jobLabel,
      outputLimitBytes: BATCH_JOB_OUTPUT_LIMIT_BYTES,
      run(handle) {
        const controller = new AbortController()
        const jobId = handle.id
        const current = { owner, batchId, jobId, service, controller, cancelRequested: false }
        record = current
        active.set(key, current)
        // Defer the first task instruction until jobId is registered and hooks returned.
        const runLocale = currentLocale()
        const taskPromise = Promise.resolve().then(() => task({ jobId, signal: controller.signal, handle, locale: runLocale }))
        const done = (async () => {
          let outcome
          try {
            outcome = normalizeOutcome(await taskPromise, runLocale)
          } catch (error) {
            outcome = failedOutcome(error, runLocale)
          }
          if (active.get(key) === current) active.delete(key)
          return outcome
        })()
        current.done = done
        return {
          cancel(reason) { abortRecord(current, reason, DEFAULT_CANCEL_REASON) },
          done,
        }
      },
    }

    try {
      const jobId = service.start(spec)
      return { started: true, jobId }
    } catch (error) {
      if (record) {
        // run(handle) already started the producer: abort, await cleanup, then
        // surface the original failure. Never degrade or call jobs.start again.
        abortRecord(record, error, pickLocale(currentLocale(), '后台批次启动失败', 'batch job start failed'))
        try { await record.done } catch { /* done is guaranteed to resolve */ }
        throw error
      }
      if (error && typeof error === 'object' && error.code === CONTROLLER_UNAVAILABLE) {
        const detail = messageOf(error)
        const message = pickLocale(
          currentLocale(),
          '官方后台 Job 控制器不可用（JOB_CONTROLLER_UNAVAILABLE）' + (detail ? '：' + detail : '') + '；请改用前台路径执行批次。',
          'Official background Job controller is unavailable (JOB_CONTROLLER_UNAVAILABLE)' + (detail ? ': ' + detail : '') + '. Run the batch on the foreground path instead.',
        )
        return markUnavailable('job-controller-unavailable', message)
      }
      throw error
    }
  }

  /**
   * Cancel only the live mapping owned by this owner and batch.
   * @param {string} owner @param {string} batchId @param {string} [reason]
   * @returns {BatchJobCancelRequested | BatchJobCancelNotFound}
   */
  function cancel(owner, batchId, reason) {
    const entry = active.get(keyOf(owner, batchId))
    if (!entry) return { outcome: 'not-found' }
    return requestCancel(entry, reason)
  }

  /**
   * @param {string} owner @param {string} batchId
   * @returns {{ owner: string, batchId: string, jobId: string } | undefined}
   */
  function activeJob(owner, batchId) {
    const entry = active.get(keyOf(owner, batchId))
    return entry ? { owner: entry.owner, batchId: entry.batchId, jobId: entry.jobId } : undefined
  }

  /** @returns {BatchJobUnavailable | undefined} */
  function lastUnavailable() { return unavailable }

  /**
   * Track a foreground run so dispose can abort it and await its cleanup.
   * Rejections from `done` are logged and observed rather than left unhandled.
   * @param {{ owner: string, batchId: string, controller: AbortController, done: PromiseLike<unknown> | Promise<unknown> | unknown }} run
   */
  function trackForeground(run) {
    const { owner, batchId, controller, done } = run ?? {}
    if (!controller || typeof controller.abort !== 'function') {
      throw new TypeError(pickLocale(
        currentLocale(),
        'trackForeground: controller 必须是 AbortController',
        'trackForeground: controller must be an AbortController',
      ))
    }
    const tracked = { owner, batchId, controller }
    const settled = Promise.resolve(done).then(
      () => undefined,
      (error) => { warn('tracked foreground batch finished with an error', error) },
    ).finally(() => { foregrounds.delete(tracked) })
    tracked.settled = settled
    if (closed) {
      if (!controller.signal?.aborted) controller.abort(abortError(DISPOSE_REASON, DISPOSE_REASON))
      return
    }
    foregrounds.add(tracked)
  }

  /**
   * Idempotently stop accepting starts, cancel every active official job through
   * jobs.kill, abort tracked foreground runs, and resolve only after all cleanup.
   * @returns {Promise<void>}
   */
  function dispose() {
    if (disposing) return disposing
    closed = true
    const background = [...active.values()]
    const foreground = [...foregrounds]
    for (const entry of background) requestCancel(entry, DISPOSE_REASON)
    for (const item of foreground) {
      try {
        if (!item.controller.signal?.aborted) item.controller.abort(abortError(DISPOSE_REASON, DISPOSE_REASON))
      } catch (error) {
        warn('failed to abort tracked foreground batch during dispose', error)
      }
    }
    disposing = Promise.all([
      ...background.map((entry) => entry.done),
      ...foreground.map((item) => item.settled),
    ]).then(() => undefined, () => undefined)
    return disposing
  }

  return { start, cancel, activeJob, lastUnavailable, trackForeground, dispose }
}
