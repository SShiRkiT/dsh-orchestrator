import { randomUUID } from 'node:crypto'
import { LIMITS, ORCHESTRATE_TOOL, ORCHESTRATION_KIND, disabledToolMessage } from './api.js'
import {
  discardEmptyWorktree, dispatchWorkspaceRoot, dispatchWriteParameters,
  prepareDispatchWrite, teamTaskIdParameter, validateDispatchIsolation, validateDispatchWrite,
  worktreeDetails,
} from './delegate.js'
import { liveToolGuidanceFor } from './rules.js'
import { handoffRecencyReminder } from './turn-control.js'
import {
  configValue, isDispatchEnabled, readAgentPresetOverride, readRouteOverride,
  workerAgentPresetFromConfig,
} from './worker.js'
import { probeGitRepo } from './worktree.js'
import { createBatchJobs } from './batch-jobs.js'
import {
  attachBatchDetails, buildBatchDetails, buildStageResultEntry, deriveBatchTerminal,
} from './orchestrate-batch-state.js'
import { dispatchCwd, formatWorktreeError, releaseWriteScope } from './write-scope-tool.js'
import { isEnglish, localizedSchema, localizedToolParameters, pickLocale, resolveLocale } from './locale.js'
import {
  ORCHESTRATE_CALL_DEDUPE_LIMIT, fail, parseOrchestrateArgs, buildStagePrompt, collectText,
  readStageOutput, abortReason, messageOf, planStageRoutes, validateStageRoutes, runOrchestration,
} from './orchestrate-engine.js'

export { ORCHESTRATE_CALL_DEDUPE_LIMIT, parseOrchestrateArgs, buildStagePrompt, collectText, readStageOutput, runOrchestration }

/**
 * The aggregate owner id of one batch. A batch is one write unit, so the lease table
 * records it like a child: `batch-<parent>-<n>` is what `details[].owner` names and what
 * `release` frees at the end.
 *
 * The identity must also be unique against leases restored from an earlier process.
 */
function nextBatchId(parent) {
  return `batch-${String(parent?.id ?? 'parent')}-${randomUUID()}`
}

const newBatch = (batchId, parent, write) => ({
  batchId, parent, write, children: new Map(), inFlightStarts: 0,
})

function worktreeMessage(code, detail, locale) {
  if (!isEnglish(locale)) return formatWorktreeError(code, detail)
  const base = pickLocale(locale, '', 'Worktree operation failed')
  const labels = {
    'worktree-create-failed': 'Unable to create isolated Git worktree.',
    'worktree-child-locked': 'This subagent worktree has been reclaimed; dispatch a new subagent instead.',
    'source-repo-missing': 'The source directory of the worktree no longer exists.',
    'source-repo-mismatch': 'The source directory no longer matches the original Git repository.',
    'source-branch-changed': 'The source repository checked-out branch has changed; switch back before merging.',
    'source-cwd-mismatch': 'The current session working directory differs from the worktree source directory.',
  }
  const label = Object.hasOwn(labels, code) ? labels[code] : `${base.slice(0, -1)}${typeof code === 'string' && code !== '' ? ` (${code})` : ''}.`
  const reason = typeof detail === 'string' ? detail : detail?.message ?? detail?.reason
  return typeof reason === 'string' && reason.trim() !== '' && !/[\u4e00-\u9fff]/.test(reason)
    ? `${label} ${reason.trim()}` : label
}

function worktreeErrorOf(result, locale) {
  return Object.assign(new Error(worktreeMessage(result.code, result, locale)), { code: result.code })
}

async function prepareItemIsolation({
  isolation, worktrees, args, exec, parent, checked, leases, batchId, probeRepo, getWorkspaceRoot,
  onWorktreeChild, onCleanupFailed, stageTracking, resolveWorkingDirectory, locale,
}) {
  const loc = resolveLocale(locale)
  const sourceCwd = dispatchCwd(args, exec, resolveWorkingDirectory)
  const workspaceRoot = dispatchWorkspaceRoot(exec, getWorkspaceRoot, resolveWorkingDirectory)
  const forced = isolation.mode === 'worktree'
  const fallback = (result, quiet = false) => {
    if (forced) throw worktreeErrorOf(result, loc)
    return quiet ? {} : { isolationFallback: { code: result.code, message: worktreeMessage(result.code, result, loc) } }
  }
  if (!worktrees) {
    return fallback({
      code: 'worktree-create-failed',
      message: pickLocale(loc, '工作树管理器不可用。', 'Worktree manager is unavailable.'),
    })
  }
  let probe
  try {
    probe = await probeRepo(sourceCwd)
  } catch (error) {
    return fallback({ code: 'worktree-create-failed', message: messageOf(error) })
  }
  if (!probe.isGit || !probe.headCommit) return fallback({ code: probe.reason ?? 'not-git-repo' }, true)

  const create = (index) => worktrees.create({
    sourceCwd, workspaceRoot, label: `orchestrate item ${index + 1}`,
    parentId: parent.id ?? null, batchId, itemIndex: index,
  })
  // The first checkout doubles as the containment check. Once any worker can run,
  // no item may fall back to the main checkout.
  const first = await create(0)
  if (!first.ok) return fallback(first)
  let seed = first.worktree
  const rows = []
  return {
    rows,
    async disposeUnused() {
      if (seed && !stageTracking?.isDisposing()) await discardEmptyWorktree(worktrees, seed, onCleanupFailed)
    },
    itemIsolation: {
      async prepare(index) {
        const created = index === 0 ? { ok: true, worktree: seed } : await create(index)
        if (index === 0) seed = undefined
        if (!created.ok) throw worktreeErrorOf(created, loc)
        const worktree = created.worktree
        try {
          const write = prepareDispatchWrite({
            args, exec, parent, leases, childId: `${batchId}:item:${index}`, tool: ORCHESTRATE_TOOL,
            checked, worktree, resolveWorkingDirectory,
          })
          const batch = stageTracking ? newBatch(batchId, parent, write) : undefined
          return { worktree, write, batch, started: false, pendingStarts: new Set() }
        } catch (error) {
          await discardEmptyWorktree(worktrees, worktree, onCleanupFailed)
          throw error
        }
      },
      bind({ worktree }, handle) {
        const childId = handle.childId
        if (typeof childId !== 'string' || childId === '') return
        if (worktrees.get(worktree.id)?.childId !== childId) worktrees.rebindChild(worktree.id, childId)
        worktrees.bindChild?.(worktree.id, childId)
        onWorktreeChild?.(worktree, handle, parent)
      },
      async finish({ worktree, write, started, batch }, itemIndex) {
        if (stageTracking?.isDisposing() || (batch && !stageTracking.canFinishBatch(batch))) return
        try {
          if (!started) {
            await discardEmptyWorktree(worktrees, worktree, onCleanupFailed)
            return
          }
          worktrees.markReadyForReview(worktree.id)
          const { id: worktreeId, branch, path } = worktreeDetails(worktree)
          rows.push({ itemIndex, worktreeId, branch, path, state: "ready_for_review" })
        } finally {
          if (batch) await stageTracking.finishBatch(batch)
          else releaseWriteScope(leases, write.lease)
        }
      },
      defer(pending, finish) {
        void pending.then(finish).catch((error) => onCleanupFailed?.(error))
      },
    },
  }
}


/** Human-readable storage mode for receipts and pickup hints. */
function storageModeLabel(info, locale) {
  return pickLocale(
    locale,
    info.persistent ? `持久化存储（domainName: ${info.domainName ?? 'unknown'}）` : '内存模式（未启用持久化存储，服务重启后不保留）',
    info.persistent
      ? `persistent storage (domainName: ${info.domainName ?? 'unknown'})`
      : 'in-memory storage (persistence is disabled; results are not kept after a restart)',
  )
}

/** Pickup guidance for compact foreground receipts and official Job outcomes. Never includes worker output. */
function pickupHintFor({ batchId, state, storageLabel, ok, total, errorCount, message, locale }) {
  const loc = resolveLocale(locale)
  const en = isEnglish(loc)
  const counts = en
    ? `${ok}/${total} items completed` + (errorCount > 0 ? `, ${errorCount} failed` : '')
    : `${ok}/${total} 项完成` + (errorCount > 0 ? `，${errorCount} 项失败` : '')
  if (state === 'completed') {
    return en
      ? `Batch ${batchId} completed (completed, ${counts}). Full results are stored in ${storageLabel}. Call delegate_status(action: "result", batchId: "${batchId}", offset: 0) to page through them; if nextOffset is not null, pass the same batchId with offset: nextOffset until nextOffset is null. Do not redo saved stage or final results.`
      : `批次 ${batchId} 已完成（completed，${counts}），完整成果保存在${storageLabel}。请调用 delegate_status(action: "result", batchId: "${batchId}", offset: 0) 分页取件；若 nextOffset 不为 null，请带同一 batchId 并以该 nextOffset 作为 offset 继续读取至 nextOffset: null。已保存的阶段与最终成果勿重做。`
  }
  if (state === 'aborted') {
    return en
      ? `Batch ${batchId} was aborted (aborted, ${counts}). Saved stage and partial results remain in ${storageLabel} and will not be rerun automatically. Call delegate_status(action: "result", batchId: "${batchId}") to page through saved results (follow nextOffset until null; use stageIndex to inspect stages). Do not redo existing results; reuse or re-dispatch only confirmed gaps that pass the gates.`
      : `批次 ${batchId} 已取消（aborted，${counts}），已保存的阶段与部分成果保留在${storageLabel}，不会自动重跑。请调用 delegate_status(action: "result", batchId: "${batchId}") 分页查看已有成果（按 nextOffset 续读至 null，可用 stageIndex 查看各阶段）；已有成果不要重做，仅确认缺失且符合门禁时才复用或重派。`
  }
  return en
    ? `Batch ${batchId} failed (failed, ${counts})${message ? ': ' + message : ''}. Saved stage results remain in ${storageLabel}; call delegate_status(action: "result", batchId: "${batchId}") to page through them (follow nextOffset until null). Do not redo saved work; reuse or re-dispatch only confirmed gaps that pass the gates.`
    : `批次 ${batchId} 执行失败（failed，${counts}）${message ? '：' + message : ''}。已保存的阶段成果保留在${storageLabel}，请调用 delegate_status(action: "result", batchId: "${batchId}") 分页查看已有成果（按 nextOffset 续读至 null）；勿重做已保存工作，仅确认缺失且符合门禁时才复用或重派。`
}

function backgroundLaunchHint({ jobId, batchId, storageLabel, locale }) {
  return pickLocale(
    locale,
    `批次 ${batchId} 已在后台 Job ${jobId} 启动（默认后台执行，立即回执，不等待 worker）。成果保存在${storageLabel}。完成后用 delegate_status(action: "result", batchId: "${batchId}") 分页取件并按 nextOffset 续读到 null；取消用 delegate_status(action: "cancel", batchId: "${batchId}")。`,
    `Batch ${batchId} has started in background Job ${jobId} (background by default; returns immediately without waiting for workers). Results are saved in ${storageLabel}. When finished, fetch them with delegate_status(action: "result", batchId: "${batchId}") following nextOffset until null; cancel with delegate_status(action: "cancel", batchId: "${batchId}").`,
  )
}

function summarizeResult(result, fallbackTotal = 0) {
  const entries = Array.isArray(result?.results) ? result.results : []
  const total = entries.length || fallbackTotal
  return {
    ok: entries.filter((entry) => entry !== null).length,
    total,
    errorCount: Array.isArray(result?.errors) ? result.errors.length : 0,
  }
}

function updateJobProgress(handle, line) {
  try {
    if (handle && typeof handle.updateProgress === 'function') handle.updateProgress(line)
  } catch {
    // Progress display is best effort and must never change batch state.
  }
}

/** Ordinary foreground rendering of a saved batch still names its batch and pickup call. */
function foregroundPickupHint(batchId, locale) {
  return pickLocale(
    locale,
    `批次 ${batchId} 的成果已保存。请调用 delegate_status(action: "result", batchId: "${batchId}", offset: 0) 分页取件，并按 nextOffset 续读至 null；已保存成果勿重做。`,
    `Results for batch ${batchId} have been saved. Call delegate_status(action: "result", batchId: "${batchId}", offset: 0) to page through them and follow nextOffset until null; do not redo saved results.`,
  )
}

const buildOrchestrateParameters = (loc) => ({
  cwd: {
    type: 'string',
  },
  background: {
    type: 'boolean',
    description: pickLocale(
      loc,
      '默认 true；false 或宿主无后台能力时前台等待返回结果，降级会标明。',
      'Defaults to true; when false or background jobs are unavailable, runs in the foreground and reports the fallback.',
    ),
  },
  ...dispatchWriteParameters({ batch: true, locale: loc }),
  team_task_id: teamTaskIdParameter(loc),
  items: {
    type: 'array',
    required: true,
    description: pickLocale(loc, `${LIMITS.items.min}–${LIMITS.items.max} 项。`, `${LIMITS.items.min}-${LIMITS.items.max} items.`),
    items: { type: 'json' },
  },
  stages: {
    type: 'array',
    required: true,
    description: pickLocale(
      loc,
      `${LIMITS.stages.min}–${LIMITS.stages.max} 阶段，单阶段即扇出。阶段路由和预设优先于批次。`,
      `${LIMITS.stages.min}-${LIMITS.stages.max} stages; a single stage is a fan-out. Stage routes and presets override batch values.`,
    ),
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: {
          type: 'string',
          required: true,
        },
        prompt: {
          type: 'string',
          required: true,
          description: pickLocale(
            loc,
            '自动附带原始条目与上阶段输出。',
            'Stage instructions; the original item and previous stage output are appended automatically.',
          ),
        },
        schema: {
          type: 'object',
          additionalProperties: true,
          description: pickLocale(
            loc,
            '对象根 JSON Schema，校验阶段输出；省略则输出文本。',
            'Object-root JSON Schema used to validate stage output; returns text when omitted.',
          ),
        },
        provider: { type: 'string' },
        model: { type: 'string' },
        reuse: {
          type: 'boolean',
          description: pickLocale(loc, '默认沿用本条；false 新建。', 'Reuses the item\'s agent by default; false starts a new one.'),
        },
        reasoning_effort: { type: 'string' },
        agent_preset: { type: 'string' },
      },
    },
  },
  maxConcurrency: {
    type: 'integer',
    description: pickLocale(
      loc,
      `并发子代理上限（${LIMITS.maxConcurrency.min}–${LIMITS.maxConcurrency.max}，默认 ${LIMITS.maxConcurrency.default}）。`,
      `Maximum concurrent subagents (${LIMITS.maxConcurrency.min}-${LIMITS.maxConcurrency.max}, default ${LIMITS.maxConcurrency.default}).`,
    ),
  },
  provider: { type: 'string' },
  model: { type: 'string' },
  reasoning_effort: { type: 'string' },
  agent_preset: { type: 'string' },
})

const selectOrchestrateParameters = localizedSchema(buildOrchestrateParameters)

/**
 * Localized `orchestrate` parameter JSON Schema.
 * @param {unknown} [locale] Explicit locale, getter, or `{ locale }` options bag.
 * @returns {object} Frozen parameter schema for the resolved locale.
 */
export function orchestrateParameters(locale) {
  return selectOrchestrateParameters(locale)
}

/**
 * Build the full localized `orchestrate` tool description.
 * @param {string[]} [allowedTools] Allowed child tool names (accepted for describeFor compatibility).
 * @param {{ enabled?: boolean, locale?: unknown } | unknown} [options] Description options or locale.
 * @returns {string} Localized tool description.
 */
export function describeOrchestrate(allowedTools, options) {
  const opts = options !== null && typeof options === 'object' &&
    ('enabled' in options || 'locale' in options)
    ? options
    : { locale: options }
  if (opts.enabled === false) return disabledToolMessage(ORCHESTRATE_TOOL, opts.locale)
  const loc = resolveLocale(opts.locale)
  return pickLocale(
    loc,
    '多阶段流水线：每个 item 独立顺序执行 stages，无全局屏障。失败项为 null，见 errors。每项复用代理，Git 隔离时每项一树。' +
      '后台返回 jobId 和 batchId，回执后可继续协调。只读项传 readOnly: true，免写域与租约。',
    'Multi-stage pipeline: each item runs its stages sequentially and independently with no global barrier. ' +
      'Failed items are null and listed in errors. Each item reuses its agent, with one worktree per item under Git isolation. ' +
      'Background runs return jobId and batchId immediately so you can keep coordinating. Pass readOnly: true for read-only items to skip writeScope and leases.',
  )
}

/**
 * Host call identity for duplicate-submission suppression: the owning session/agent plus the
 * host's per-call `exec.callId`. `rootCallId` is deliberately ignored because it folds
 * several PTC sub-calls into one id. Calls without a usable id are never guessed from args.
 *
 * @param {object | undefined} exec Host execution context.
 * @returns {string | undefined} Ledger key, or undefined when this submission has no identity.
 */
function callIdentityKey(exec) {
  const callId = exec?.callId
  if (typeof callId !== 'string' || callId.trim() === '') return undefined
  const owner = exec?.agent?.session?.id ?? exec?.agent?.id
  if (typeof owner !== 'string' || owner.trim() === '') return undefined
  return JSON.stringify([owner, callId])
}

/**
 * Build the `orchestrate` batch tool definition.
 *
 * @param {object} options Host adapters and feature flags for one plugin instance.
 * @param {((exec: object) => (string | undefined | null)) | { get?: (session: object) => (string | undefined | null) }} [options.resolveWorkingDirectory]
 *   Optional live working-directory lookup service or function; forwarded to cwd resolution,
 *   worktree creation and lease coordination, preferred over stale session headers.
 * @param {(parent: object, effective: object | undefined) => ({ provider: string, model: string, reasoningEffort?: string } | undefined)} [options.resolveDefaultRoute]
 *   Optional host default-route resolver, used when stages omit a route and there is no
 *   batch override or session worker route. Returning undefined follows the parent model.
 * @param {object | (() => (object | undefined))} [options.llm] Host LLM service, or a getter
 *   returning it, used to pre-flight every distinct non-empty route before any Worktree or
 *   batch write lease exists.
 * @param {object} options.results Batch-results store (`createBatchResults`); required.
 * @param {object} [options.batchJobs] Shared official Job controller (`createBatchJobs`).
 * @param {object | (() => (object | undefined))} [options.jobs] Official Job service; used to
 *   build a controller when `batchJobs` is not injected.
 * @returns {object} The orchestrate batch tool definition.
 */
export function createOrchestrateTool({
  defineTool, compileParameters, subagents, config, leases, worktrees, onWorktreeChild, onCleanupFailed,
  isWorktreeEnabled = () => true, resolveSessionConfig, resolveTurnAdmission, getWorkspaceRoot,
  probeGitRepo: probeRepo = probeGitRepo,
  stageTracking, resolveWorkingDirectory,
  resolveDefaultRoute,
  llm,
  results, batchJobs, jobs, getLocale,
}) {
  if (!results || typeof results.open !== 'function' || typeof results.begin !== 'function' || typeof results.record !== 'function' || typeof results.finish !== 'function') {
    throw new TypeError('createOrchestrateTool requires a batch results store (results)')
  }
  const currentLocale = (subject) => resolveLocale(typeof getLocale === 'function' ? getLocale(subject) : getLocale)
  const renderMeta = new WeakMap()
  const initialAuthor = orchestrateParameters(currentLocale())
  const officialJobs = batchJobs ?? createBatchJobs({ jobs: jobs ?? (() => undefined), getLocale })
  /**
   * In-process receipts of orchestrate calls keyed by owning session/agent + host exec.callId.
   * The first submission registers a placeholder synchronously, so a concurrent or repeated
   * delivery of the same host call shares one execution and never allocates a second batch,
   * lease or official Job. This is not an arguments hash and never reads rootCallId. Scope is
   * this tool instance and process only; it does not survive a reload/restart or cover another
   * instance, and settled entries are released oldest-first beyond the bound.
   */
  const callReceipts = new Map()
  const trimCallReceipts = () => {
    if (callReceipts.size <= ORCHESTRATE_CALL_DEDUPE_LIMIT) return
    for (const [key, entry] of callReceipts) {
      if (callReceipts.size <= ORCHESTRATE_CALL_DEDUPE_LIMIT) break
      if (entry.settled) callReceipts.delete(key)
    }
  }
  const dedupeCall = (exec, start) => {
    const key = callIdentityKey(exec)
    if (key === undefined) return start()
    const existing = callReceipts.get(key)
    if (existing !== undefined) {
      callReceipts.delete(key)
      callReceipts.set(key, existing)
      return existing.promise
    }
    let resolveCall
    let rejectCall
    const promise = new Promise((resolve, reject) => { resolveCall = resolve; rejectCall = reject })
    const entry = { promise, settled: false }
    callReceipts.set(key, entry)
    let pending
    try {
      pending = start()
    } catch (error) {
      callReceipts.delete(key)
      rejectCall(error)
      return promise
    }
    const settle = () => {
      entry.settled = true
      // A call that just settled is the most recent receipt: renew its recency before
      // releasing the oldest settled entries so a slow concurrent call is not dropped
      // the instant it completes.
      if (callReceipts.get(key) === entry) {
        callReceipts.delete(key)
        callReceipts.set(key, entry)
      }
      trimCallReceipts()
    }
    Promise.resolve(pending).then(
      (value) => { settle(); resolveCall(value) },
      (error) => { settle(); rejectCall(error) },
    )
    trimCallReceipts()
    return promise
  }
  const describeFor = (_allowedTools, options) => describeOrchestrate(_allowedTools, {
    ...(options !== null && typeof options === 'object' ? options : {}),
    locale: options?.locale ?? currentLocale(),
  })
  const descriptionOf = () => describeFor(undefined, { locale: currentLocale() })

  const liveGuidance = liveToolGuidanceFor(ORCHESTRATE_TOOL, () => resolveLocale(typeof getLocale === 'function' ? getLocale() : getLocale))
  const tool = defineTool({
    name: ORCHESTRATE_TOOL,
    description: descriptionOf(),
    guidance: liveGuidance,
    parameters: initialAuthor,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', const: ORCHESTRATION_KIND },
          compact: { type: 'boolean' },
          background: { type: 'boolean' },
          status: { type: 'string' },
          batchId: { type: 'string' },
          jobId: { type: 'string' },
          storage: { type: 'string', enum: ['memory', 'persistent'] },
          persistent: { type: 'boolean' },
          domainName: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          hint: { type: 'string' },
          agentsStarted: { type: 'integer' },
          details: { type: 'object', additionalProperties: true },
          results: {
            type: 'array',
            items: {
              oneOf: [
                { type: 'null' },
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    index: { type: 'integer' },
                    output: { type: 'json' },
                    stopReason: { type: 'string' },
                  },
                },
              ],
            },
          },
          errors: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                index: { type: 'integer' },
                stage: { type: 'string' },
                message: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const meta = renderMeta.get(value)
        const loc = meta?.locale ?? currentLocale()
        const collaborative = meta?.collaborative ?? (configValue(config, 'mainAgentCollaborationEnabled', false) === true)
        const en = isEnglish(loc)
        const degraded = value.details?.backgroundDegraded
        const degradedText = degraded
          ? pickLocale(
              loc,
              `后台 Job 不可用，已降级为前台执行：${degraded.code}${degraded.message ? '（' + degraded.message + '）' : ''}`,
              `Background jobs are unavailable; fell back to foreground execution: ${degraded.code}${degraded.message ? ' (' + degraded.message + ')' : ''}`,
            )
          : ''
        // Small foreground results wired to results storage carry their real batch in
        // details.batchId; ordinary rendering must name it and how to pick the saved result up.
        const savedBatchId = typeof value.details?.batchId === 'string' && value.details.batchId.trim() !== ''
          ? value.details.batchId
          : undefined
        if (value.compact === true || value.background === true) {
          const lines = []
          if (value.background === true && value.jobId) {
            lines.push(en
              ? `orchestrate handed batch ${value.batchId} to background Job ${value.jobId} (status: ${value.status}).`
              : `orchestrate 已交给后台 Job ${value.jobId}，批次 ${value.batchId}（status: ${value.status}）。`)
          } else {
            lines.push(en
              ? `orchestrate foreground batch ${value.batchId} completed (status: ${value.status}); returning a compact receipt.`
              : `orchestrate 前台批次 ${value.batchId} 已完成（status: ${value.status}），返回紧凑回执。`)
          }
          if (value.hint) lines.push(value.hint)
          if (degradedText) lines.push(degradedText)
          if (value.background === true && value.jobId) lines.push(handoffRecencyReminder(loc, { collaborative }))
          return [{ type: 'text', text: lines.join('\n') }]
        }
        const finishedText = en
          ? `orchestration finished: ${value.results.filter((entry) => entry !== null).length}/${value.results.length} items, ` +
            `${value.errors.length} errors, ${value.agentsStarted} workers started`
          : `orchestration 完成：${value.results.filter((entry) => entry !== null).length}/${value.results.length} 个条目，` +
            `${value.errors.length} 个错误，启动 ${value.agentsStarted} 个 worker`
        return [
          {
            type: 'text',
            text:
              finishedText +
              (value.details?.worktrees?.length
                ? (en ? '\nUse worktree_manage to inspect / merge / discard each item:\n' : '\n请用 worktree_manage 逐项 inspect / merge / discard：\n') +
                  value.details.worktrees.map((worktree) =>
                    en
                      ? `item ${worktree.itemIndex + 1}: ${worktree.worktreeId} (${worktree.branch})`
                      : `item ${worktree.itemIndex + 1}：${worktree.worktreeId}（${worktree.branch}）`).join('\n')
                : '') +
              (value.details?.isolationFallback
                ? (en ? '\nFell back to shared workspace: ' : '\n已降级为共享工作区：') + value.details.isolationFallback.message
                : '') +
              (degradedText ? `\n${degradedText}` : '') +
              (savedBatchId === undefined ? '' : `\n${foregroundPickupHint(savedBatchId, loc)}`),
          },
        ]
      },
    },
    isConcurrencySafe: () => true,
    execute(args, exec) {
      return dedupeCall(exec, async () => {
      const parent = exec?.agent
      const loc = currentLocale(parent)
      const effective = resolveSessionConfig?.(parent)
      const collaborative = (effective?.mainAgentCollaborationEnabled ??
        configValue(config, 'mainAgentCollaborationEnabled', false)) === true
      const admission = resolveTurnAdmission?.(parent)
      if (!(admission?.enabled ?? effective?.enabled ?? isDispatchEnabled(config))) {
        throw new Error(disabledToolMessage(ORCHESTRATE_TOOL, loc))
      }
      if (!parent) {
        throw new Error(pickLocale(
          loc,
          'orchestrate 需要调用方代理（exec.agent 为 undefined）',
          'orchestrate requires a calling agent (exec.agent was undefined)',
        ))
      }
      const checked = validateDispatchWrite(args, ORCHESTRATE_TOOL, loc)
      const isolation = validateDispatchIsolation(args, loc)
      // Even if every stage overrides it, reject an invalid batch override.
      const batchRoute = readRouteOverride(args, ORCHESTRATE_TOOL, loc)
      const batchAgentPreset = readAgentPresetOverride(args, ORCHESTRATE_TOOL, loc)
      const plan = parseOrchestrateArgs(args, loc)
      const signal = exec.signal
      if (signal === undefined || typeof signal.throwIfAborted !== 'function') {
        throw new Error(pickLocale(
          loc,
          'orchestrate 需要取消信号（cancellation signal）',
          'orchestrate requires a cancellation signal',
        ))
      }
      signal.throwIfAborted()
      // Read the default once, only for a new identity without an explicit route.
      let initial = batchRoute ?? effective?.workerRoute
      const initialRoute = () => initial ??= resolveDefaultRoute?.(parent, effective)
      const stageRoutes = planStageRoutes(plan.stages, parent, initialRoute, stageTracking?.stageRuns, loc)
      const defaultAgentPreset = effective?.workerAgentPreset ?? workerAgentPresetFromConfig(config)
      const maxDepth = subagents.resolveMaxDepth(undefined)
      signal.throwIfAborted()
      await validateStageRoutes(stageRoutes, llm, signal, loc)
      const owner = parent.session?.id ?? parent.id
      const batchId = nextBatchId(parent)
      let opened
      try {
        opened = await results.open()
      } catch (error) {
        if (error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code !== '' &&
            !(typeof error.message === 'string' && error.message.includes(error.code))) {
          const wrapped = new Error(`[${error.code}] ${error.message ?? error.code}`, { cause: error })
          wrapped.code = error.code
          throw wrapped
        }
        throw error
      }
      const storage = opened?.persistent === true
        ? { storage: 'persistent', persistent: true, domainName: opened.domainName ?? null }
        : { storage: 'memory', persistent: false, domainName: null }
      const storageLabel = storageModeLabel(storage, loc)

      // The one execution path after pre-flight. Both official background jobs and foreground
      // runs call this exactly once: it opens the batch record before any worker and finishes it
      // with the same payload (including Worktree details) on completion, failure or abort.
      const runBatch = async ({ signal: runSignal, background: isBackground, jobId, handle, degraded }) => {
        let partial
        let storageError
        let savedStages = 0
        let payload
        let primaryError
        let aborted = false
        let began = false
        let usedIsolation = false
        let rows
        let isolationFallback
        const totalStages = plan.items.length * plan.stages.length

        const onStageResult = async (stage) => {
          const entry = buildStageResultEntry({ owner, batchId, stage, runSignal })
          try {
            await results.record(entry)
          } catch (error) {
            // A late activation receipt can settle after an aborted batch was already finished.
            // Its stage cannot be recorded anymore; cleanup must still release the batch lease.
            if (runSignal.aborted && error?.code === 'BATCH_FINISHED') return
            storageError ??= error
            throw error
          }
          savedStages += 1
          updateJobProgress(handle, isEnglish(loc)
            ? `Batch ${batchId}: saved ${savedStages}/${totalStages} stages (item ${stage.itemIndex + 1}/${plan.items.length}, stage ${stage.stageIndex + 1}/${plan.stages.length}${stage.error !== undefined ? ', failed' : ''})`
            : `批次 ${batchId}：已保存 ${savedStages}/${totalStages} 阶段（item ${stage.itemIndex + 1}/${plan.items.length}，stage ${stage.stageIndex + 1}/${plan.stages.length}${stage.error !== undefined ? '，失败' : ''}）`)
        }

        try {
          if (runSignal.aborted) throw abortReason(runSignal, loc)
          await results.begin({
            owner,
            batchId,
            itemCount: plan.items.length,
            stageCount: plan.stages.length,
            ...(jobId === undefined ? {} : { jobId }),
          })
          began = true
          const common = {
            plan, parent, stageRoutes, batchAgentPreset, defaultAgentPreset,
            maxDepth, subagents, signal: runSignal, stageTracking, background: isBackground,
            itemSlots: true, batchResultId: batchId, onStageResult, onPartialResult: (snapshot) => { partial = snapshot }, locale: loc,
          }
          const wantsIsolation = !checked.readOnly && (isolation.mode === 'worktree' ||
              (isolation.mode === 'auto' && worktrees && (effective?.worktreeIsolationEnabled ?? isWorktreeEnabled(parent))))
          let isolated
          if (wantsIsolation) {
            isolated = await prepareItemIsolation({
              isolation, worktrees, args, exec, parent, checked, leases, batchId, probeRepo, getWorkspaceRoot,
              onWorktreeChild, onCleanupFailed, stageTracking, resolveWorkingDirectory, locale: loc,
            })
            if (isolated.itemIsolation) {
              usedIsolation = true
              rows = isolated.rows
            } else {
              isolationFallback = isolated.isolationFallback
            }
          }
          if (usedIsolation) {
            try {
              payload = await runOrchestration({ ...common, itemIsolation: isolated.itemIsolation })
            } finally {
              await isolated.disposeUnused()
            }
          }
          if (!usedIsolation) {
            // Shared mode keeps the atomic batch lease and one owner across all stages.
            const write = prepareDispatchWrite({
              args, exec, parent, leases, childId: batchId, tool: ORCHESTRATE_TOOL, checked, resolveWorkingDirectory,
            })
            const sharedBatch = stageTracking ? newBatch(batchId, parent, write) : undefined
            const sharedStarts = new Set()
            const finish = async () => {
              if (stageTracking?.isDisposing()) return
              if (!sharedBatch) releaseWriteScope(leases, write.lease)
              else if (stageTracking.canFinishBatch(sharedBatch)) await stageTracking.finishBatch(sharedBatch)
            }
            try {
              if (sharedBatch) await stageTracking.beforeLaunch(write)
              payload = await runOrchestration({
                ...common,
                writeScope: write.lease?.scope,
                sharedBatch,
                sharedStarts,
              })
            } finally {
              const pending = [...sharedStarts]
              if (pending.length && runSignal.aborted) {
                void Promise.all(pending).then(finish).catch((error) => onCleanupFailed?.(error))
              } else {
                await Promise.all(pending)
                await finish()
              }
            }
          }
        } catch (error) {
          primaryError = error
          aborted = runSignal.aborted === true
        }

        const details = buildBatchDetails({ batchId, usedIsolation, rows, isolationFallback, degraded })

        if (!began) {
          return { ok: false, aborted, finished: false, error: primaryError, finishError: undefined, result: undefined, state: 'failed' }
        }
        const terminal = deriveBatchTerminal({ payload, partial, primaryError, storageError, aborted, plan })
        const { base, completedRun, state } = terminal
        const finalResult = attachBatchDetails(base, details)
        let error = terminal.error
        let finishError
        let finished = false
        try {
          await results.finish({ owner, batchId, status: state, result: finalResult })
          finished = true
        } catch (caught) {
          finishError = caught
          if (primaryError === undefined) error = caught
        }
        const ok = completedRun && finished
        if (ok) {
          const counts = summarizeResult(finalResult, plan.items.length)
          updateJobProgress(handle, isEnglish(loc)
            ? `Batch ${batchId}: completed (completed, ${counts.ok}/${counts.total} items, ${counts.errorCount} failed)`
            : `批次 ${batchId}：已完成（completed，${counts.ok}/${counts.total} 项，${counts.errorCount} 项失败）`)
        }
        return { ok, aborted: aborted && finished, finished, error, finishError, result: finalResult, state }
      }

      const runForeground = async ({ degraded } = {}) => {
        const controller = new AbortController()
        const abortFromCaller = () => {
          if (!controller.signal.aborted) controller.abort(abortReason(signal, loc))
        }
        if (signal.aborted) abortFromCaller()
        else signal.addEventListener('abort', abortFromCaller, { once: true })
        const done = (async () => {
          try {
            return await runBatch({ signal: controller.signal, background: false, handle: undefined, degraded })
          } finally {
            signal.removeEventListener('abort', abortFromCaller)
          }
        })()
        try {
          if (officialJobs && typeof officialJobs.trackForeground === 'function') {
            officialJobs.trackForeground({ owner, batchId, controller, done })
          }
        } catch {
          // Unload tracking is best effort here; it must not replace the foreground run's own result.
        }
        const outcome = await done
        if (!outcome.ok) throw outcome.error
        const finalResult = outcome.result
        if (JSON.stringify(finalResult).length <= LIMITS.serializedResultChars) return finalResult
        const counts = summarizeResult(finalResult, plan.items.length)
        const receipt = {
          kind: ORCHESTRATION_KIND,
          compact: true,
          background: false,
          status: 'completed',
          batchId,
          storage: storage.storage,
          persistent: storage.persistent,
          domainName: storage.domainName,
          hint: pickupHintFor({ batchId, state: 'completed', storageLabel, ...counts, locale: loc }),
        }
        const compactDetails = {}
        if (finalResult.details?.backgroundDegraded) compactDetails.backgroundDegraded = finalResult.details.backgroundDegraded
        if (finalResult.details?.isolationFallback) compactDetails.isolationFallback = finalResult.details.isolationFallback
        if (Object.keys(compactDetails).length > 0) receipt.details = compactDetails
        return receipt
      }

      const runBackgroundTask = async ({ jobId, handle, signal: jobSignal }) => {
        if (jobSignal.aborted) {
          return {
            status: 'killed',
            detail: pickLocale(loc, '后台批次在开始前已取消', 'background batch was cancelled before starting'),
          }
        }
        const outcome = await runBatch({ signal: jobSignal, background: true, jobId, handle })
        const counts = summarizeResult(outcome.result, plan.items.length)
        const detail = `orchestrate ${batchId}: ${outcome.ok ? 'completed' : outcome.state} (${counts.ok}/${counts.total} items, ${counts.errorCount} errors)`
        if (outcome.ok) {
          return { status: 'completed', detail, result: pickupHintFor({ batchId, state: 'completed', storageLabel, ...counts, locale: loc }) }
        }
        if (outcome.aborted && outcome.finished) {
          return { status: 'killed', detail, result: pickupHintFor({ batchId, state: 'aborted', storageLabel, ...counts, locale: loc }) }
        }
        const finishNote = outcome.finishError !== undefined && outcome.error !== outcome.finishError
          ? pickLocale(
              loc,
              `；保存终态失败：${messageOf(outcome.finishError)}`,
              `; failed to save terminal state: ${messageOf(outcome.finishError)}`,
            )
          : ''
        const message = (messageOf(outcome.error) || pickLocale(loc, 'orchestrate 批次执行失败', 'orchestrate batch failed')) + finishNote
        return {
          status: 'failed',
          detail: message,
          result: pickupHintFor({ batchId, state: 'failed', storageLabel, message, ...counts, locale: loc }),
        }
      }

      if (args.background !== false) {
        const started = await officialJobs.start({
          owner,
          batchId,
          label: `orchestrate ${batchId}`,
          task: runBackgroundTask,
        })
        if (started.started) {
          const receipt = {
            kind: ORCHESTRATION_KIND,
            compact: true,
            background: true,
            status: 'running',
            jobId: started.jobId,
            batchId,
            storage: storage.storage,
            persistent: storage.persistent,
            domainName: storage.domainName,
            hint: backgroundLaunchHint({ jobId: started.jobId, batchId, storageLabel, locale: loc }),
          }
          renderMeta.set(receipt, { locale: loc, collaborative })
          return receipt
        }
        const unavailable = officialJobs.lastUnavailable?.() ?? started
        const degraded = {
          code: started.code ?? unavailable.code ?? 'jobs-unavailable',
          fallback: 'foreground',
          message: started.message || unavailable.message || pickLocale(
            loc,
            '官方后台 Job 不可用，已降级为前台执行。',
            'Official background jobs are unavailable; fell back to foreground execution.',
          ),
        }
        return await runForeground({ degraded })
      }
      return await runForeground({})
      })
    },
  })
  // The host reads `description` while it builds a request; keep it a live getter for the
  // same reason as `delegate`, even though this text no longer depends on the whitelist.
  const selectToolParameters = localizedToolParameters({
    authorSchemaFor: orchestrateParameters,
    initialAuthor,
    initialCompiled: tool.parameters,
    compileParameters,
  })
  Object.defineProperties(tool, {
    description: { enumerable: true, configurable: true, get: descriptionOf },
    guidance: { value: liveGuidance, enumerable: true, configurable: true, writable: true },
    parameters: { enumerable: true, configurable: true, get: () => selectToolParameters(currentLocale()) },
    describeFor: { value: describeFor },
    parametersFor: { value: selectToolParameters },
  })
  return tool
}
