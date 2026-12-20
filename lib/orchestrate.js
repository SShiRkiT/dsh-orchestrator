/**
 * Declarative fan-out / pipeline orchestration. Dependency-free: `defineTool` and
 * the subagent service are passed in, so scheduling and result shaping are unit
 * testable without the DSH runtime.
 *
 * One worker call per item and stage; stages of one item are strictly sequential,
 * different items are independent (no global stage barrier). Each worker uses its
 * stage's explicit route, the batch override, or the configured worker route, in
 * that order. Every worker uses `delivery: 'caller'` and, when the stage declares
 * one, `outputSchema`.
 *
 * A writable batch declares one top-level `writeScope`. In Git isolation each item
 * owns a checkout and lease across all its stages. Shared mode preserves the
 * atomic batch lease; a conflict starts no workers.
 */

import { randomUUID } from 'node:crypto'
import { DELIVERY, LIMITS, ORCHESTRATE_TOOL, ORCHESTRATION_KIND, disabledToolMessage } from './api.js'
import {
  READ_ONLY_NOTICE, TEAM_TASK_ID_PARAMETER, discardEmptyWorktree, dispatchWorkspaceRoot,
  dispatchWriteParameters, parseTeamTaskId, prepareDispatchWrite,
  validateDispatchIsolation, validateDispatchWrite, worktreeDetails,
  worktreeFailure, worktreePromptNote,
} from './delegate.js'
import { teamTaskPromptNote, toolGuidanceFor } from './rules.js'
import { assertObjectSchema, isJsonValue, validateJsonSchemaValue } from './schema.js'
import { annotateDispatchError } from './dispatch-diagnostics.js'
import {
  buildSpawnActivation, configValue, normalizeReasoningEffort, isDispatchEnabled, readAgentPresetOverride, readRoute,
  readRouteOverride, resolveEffectiveAgentPreset, validateRouteWithLlm, workerAgentPresetFromConfig,
} from './worker.js'
import { probeGitRepo } from './worktree.js'
import { createBatchJobs } from './batch-jobs.js'
import {
  WriteScopeError, dispatchCwd, formatWorktreeError, releaseWriteScope, writeScopeNotice,
} from './write-scope-tool.js'

/**
 * Upper bound on settled host-call receipts kept per orchestrate tool instance so repeated
 * delivery of one host call cannot dispatch the batch twice. Only settled entries are
 * released (oldest first); calls that are still in flight keep sharing their execution.
 * This ledger is in-process memory only: it does not survive a reload/restart and does
 * not deduplicate calls whose host id is absent, different or already evicted.
 */
export const ORCHESTRATE_CALL_DEDUPE_LIMIT = 256

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function fail(message) {
  throw new Error(`orchestrate: ${message}`)
}

function within(value, bounds) {
  return value >= bounds.min && value <= bounds.max
}

const ARGUMENT_KEYS = Object.freeze([
  'cwd',
  'items',
  'stages',
  'maxConcurrency',
  'provider',
  'model',
  'reasoning_effort',
  'agent_preset',
  'team_task_id',
  'writeScope',
  'readOnly',
  'isolation',
  'background',
])
const STAGE_KEYS = Object.freeze(['name', 'prompt', 'schema', 'reuse', 'provider', 'model', 'reasoning_effort', 'agent_preset'])

/**
 * Reject fields the tool does not implement. Silently ignoring a typo would run
 * workers with a different configuration than the caller believes.
 */
function rejectUnknownKeys(value, allowed, at) {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue
    fail(`${at} has unknown field "${key}" (allowed: ${allowed.join(', ')})`)
  }
}

/**
 * Validate and normalise `execute` arguments. Everything that can fail globally
 * (shape, unknown fields, limits, stage schema and route) fails here, before any worker starts.
 */
export function parseOrchestrateArgs(args) {
  if (!isPlainObject(args)) fail('arguments must be an object')
  rejectUnknownKeys(args, ARGUMENT_KEYS, 'arguments')
  const teamTaskId = parseTeamTaskId(args.team_task_id, ORCHESTRATE_TOOL)
  const agentPreset = readAgentPresetOverride(args, ORCHESTRATE_TOOL)

  if (!Array.isArray(args.items)) fail('"items" must be a JSON array')
  if (!within(args.items.length, LIMITS.items)) {
    fail(`"items" must contain ${LIMITS.items.min}..${LIMITS.items.max} entries (got ${args.items.length})`)
  }
  args.items.forEach((item, index) => {
    if (!isJsonValue(item)) fail(`item ${index + 1} is not a lossless JSON value`)
  })

  if (!Array.isArray(args.stages)) fail('"stages" must be an array')
  if (!within(args.stages.length, LIMITS.stages)) {
    fail(`"stages" must contain ${LIMITS.stages.min}..${LIMITS.stages.max} stages (got ${args.stages.length})`)
  }
  const stages = args.stages.map((stage, index) => {
    const at = `stage ${index + 1}`
    if (!isPlainObject(stage)) fail(`${at} must be an object`)
    rejectUnknownKeys(stage, STAGE_KEYS, at)
    if (stage.reuse !== undefined && typeof stage.reuse !== 'boolean') fail(`${at}.reuse must be boolean`)
    if (typeof stage.name !== 'string' || stage.name.trim() === '') fail(`${at} requires a non-empty "name"`)
    if (typeof stage.prompt !== 'string' || stage.prompt.trim() === '') fail(`${at} requires a non-empty "prompt"`)
    if (stage.schema !== undefined) {
      try {
        assertObjectSchema(stage.schema, `${at}.schema`)
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error))
      }
    }
    const effortOnly = !stage.provider && !stage.model && typeof stage.reasoning_effort === 'string'
      ? normalizeReasoningEffort(stage.reasoning_effort) : undefined
    const route = effortOnly ? undefined : readRouteOverride(stage, `${ORCHESTRATE_TOOL}.stages[${index}]`)
    const stageAgentPreset = readAgentPresetOverride(stage, `${ORCHESTRATE_TOOL}.stages[${index}]`)
    return {
      name: stage.name,
      prompt: stage.prompt,
      ...(stage.reuse === undefined ? {} : { reuse: stage.reuse }),
      ...(effortOnly && { effortOnly }),
      ...(stage.schema === undefined ? {} : { schema: stage.schema }),
      ...(route === undefined ? {} : { route }),
      ...(stageAgentPreset === undefined ? {} : { agentPreset: stageAgentPreset }),
    }
  })

  if (args.maxConcurrency !== undefined) {
    if (!Number.isInteger(args.maxConcurrency) || !within(args.maxConcurrency, LIMITS.maxConcurrency)) {
      fail(
        `"maxConcurrency" must be an integer in ${LIMITS.maxConcurrency.min}..${LIMITS.maxConcurrency.max} (got ${JSON.stringify(args.maxConcurrency)})`,
      )
    }
  }
  if (args.background !== undefined && typeof args.background !== 'boolean') {
    fail('"background" must be a boolean')
  }

  let cwd
  if (args.cwd !== undefined) {
    if (typeof args.cwd !== 'string') fail('"cwd" must be a string')
    cwd = args.cwd.trim()
    if (cwd === '') fail('"cwd" must be a non-empty string when provided')
  }

  // The dispatch layer validates write arguments before this parser runs.
  const { writeScope, readOnly } = args

  return {
    cwd,
    items: args.items,
    stages,
    maxConcurrency: args.maxConcurrency ?? LIMITS.maxConcurrency.default,
    writeScope,
    readOnly: readOnly === true,
    ...(agentPreset === undefined ? {} : { agentPreset }),
    ...(teamTaskId === undefined ? {} : { teamTaskId }),
  }
}

/**
 * A worker-visible prompt: stage instruction, original item and previous output.
 *
 * Every stage receives the batch's normalized scope or the explicit read-only constraint.
 */
export function buildStagePrompt({
  stage,
  stageIndex,
  stageCount,
  item,
  itemIndex,
  itemCount,
  previous,
  writeScope,
  readOnly,
  worktree,
  teamTaskId,
  continuation = false,
}) {
  const lines = [
    stage.prompt.trim(),
    '',
    '你在批处理任务中负责其中一个阶段，看不到父会话，所需信息都在下面。',
    '',
    `阶段 "${stage.name}"（${stageIndex + 1}/${stageCount}），条目 ${itemIndex + 1}/${itemCount}。`,
    '',
    '原始条目 (JSON):',
    JSON.stringify(item),
    '',
  ]
  if (previous === undefined) {
    lines.push('这是第一个阶段，请直接产出该条目在本阶段的结果。')
  } else {
    lines.push(`上一阶段 "${previous.stageName}" 输出 (JSON):`)
    lines.push(JSON.stringify(previous.output))
    lines.push('')
    lines.push('在此基础上继续，产出该条目在本阶段的结果。')
  }
  if (stage.schema !== undefined && continuation) {
    lines.push('', `本阶段只返回符合以下 schema 的严格 JSON 对象：${JSON.stringify(stage.schema)}`)
  } else if (stage.schema !== undefined) {
    lines.push('')
    lines.push(
      '本阶段返回一个 JSON 对象：优先调用一次 structured_output 工具，把最终对象传给它，不要用文本作答。',
    )
    lines.push(
      '若 structured_output 不可用，则只输出符合阶段 schema 的 JSON 对象，不要解释、不要 Markdown、不要代码块。',
    )
  }
  // Unlike a single delegation, a batch has no per-worker description carrying the
  // declaration, so the constraint always travels with the prompt.
  lines.push('')
  lines.push(readOnly ? READ_ONLY_NOTICE : writeScopeNotice(writeScope))
  if (worktree) lines.push('', worktreePromptNote(worktree))
  if (teamTaskId !== undefined) lines.push('', teamTaskPromptNote(teamTaskId))
  return lines.join('\n')
}

/** Text parts of a worker's content output, concatenated in order. */
export function collectText(output) {
  if (typeof output === 'string') return output
  if (!Array.isArray(output)) return ''
  let text = ''
  for (const part of output) {
    if (part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      text += part.text
    }
  }
  return text
}

/**
 * Turn one settled worker result into the stage output.
 *
 * `run.result.structured` is authoritative when present: an invalid structured
 * value fails the stage and is never replaced by the text.
 *
 * A schema stage may also be recovered from text. A host that never dispatches
 * `structured_output` ends a text answer as `error` even though the worker
 * finished, so for schema stages `completed` and `error` are both accepted; any
 * other stop reason (aborted, max-tokens, refusal, ...) is never recovered. The
 * concatenated text must be one strict JSON document that fully validates; the
 * text itself is never echoed, only the schema violations.
 */
export function readStageOutput(stage, result) {
  if (result === null || typeof result !== 'object') throw new Error('worker returned no result')
  const schema = stage.schema
  const recoverable = result.stopReason === 'completed' || (schema !== undefined && result.stopReason === 'error')
  if (!recoverable) {
    throw new Error(`worker stopped with reason "${String(result.stopReason)}" before finishing the stage`)
  }
  const text = collectText(result.output)

  if (schema === undefined) return text

  if (Object.hasOwn(result, 'structured') && result.structured !== undefined) {
    const violations = validateJsonSchemaValue(schema, result.structured)
    if (violations.length > 0) {
      throw new Error(`structured result does not match the stage schema: ${violations.join('; ')}`)
    }
    return result.structured
  }

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(
      'stage schema requires a structured result, but the worker returned text that is not strictly JSON (or no text)',
    )
  }
  const violations = validateJsonSchemaValue(schema, parsed)
  if (violations.length > 0) {
    throw new Error(`text result does not match the stage schema: ${violations.join('; ')}`)
  }
  return parsed
}

function abortReason(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  if (reason !== undefined) return new Error(String(reason))
  const error = new Error('orchestrate was aborted')
  error.name = 'AbortError'
  return error
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Bounded worker slots. A slot is held from just before `startActivation` until
 * the worker's result has been read and the child disposed, so the cap bounds
 * live workers rather than just calls in flight.
 */
function createLimiter(limit) {
  let active = 0
  const waiters = []
  return {
    get active() {
      return active
    },
    acquire(signal) {
      signal?.throwIfAborted()
      if (active < limit) {
        active += 1
        return Promise.resolve()
      }
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject, signal, onAbort: undefined }
        waiter.onAbort = () => {
          const at = waiters.indexOf(waiter)
          if (at !== -1) waiters.splice(at, 1)
          reject(abortReason(signal))
        }
        signal?.addEventListener('abort', waiter.onAbort, { once: true })
        waiters.push(waiter)
      })
    },
    release() {
      const waiter = waiters.shift()
      if (waiter === undefined) {
        active -= 1
        return
      }
      // The slot moves to the next waiter; `active` stays the same.
      waiter.signal?.removeEventListener('abort', waiter.onAbort)
      waiter.resolve()
    },
  }
}

/** Resolve routes once for both host validation and stage execution. */
function planStageRoutes(stages, parent, initial, reuse) {
  let current
  return stages.map((stage, index) => {
    const fresh = index === 0 || !reuse || stage.reuse === false
    current = stage.route ?? (fresh ? initial() : current)
    if (!stage.effortOnly) return current
    const base = current ?? parent.model?.current?.()
    if (!base?.provider || !base.model) throw new Error('调整强度需要当前模型或显式路由。')
    current = { provider: base.provider, model: base.model, reasoningEffort: stage.effortOnly }
    return current
  })
}

async function validateStageRoutes(routes, llm, signal) {
  if (!llm || !routes.some(Boolean)) return
  const service = typeof llm === 'function' ? llm() : llm
  const seen = new Set()
  for (const route of routes) {
    if (!route) continue
    const key = JSON.stringify([route.provider, route.model, route.reasoningEffort])
    if (seen.has(key)) continue
    seen.add(key)
    const check = await validateRouteWithLlm(service, route, signal)
    if (check.ok) continue
    throw new WriteScopeError(check.code,
      `orchestrate 路由校验失败（${route.provider}/${route.model}）：${check.message}`,
      { tool: ORCHESTRATE_TOOL, route })
  }
}

/**
 * Run the plan. Returns the unified result, or throws for a global failure
 * (abort, oversized result, an internal error outside per-item isolation).
 *
 * A writable batch's normalized `writeScope` is already leased by the caller and
 * reaches the worker prompts, not the result payload.
 *
 * `onStageResult` is awaited for every real handle (one with a `childId`) that succeeds,
 * fails, or is interrupted after starting, before the next stage is scheduled. Supplying it
 * hands full-payload storage to the caller (the historical serialized-size guard is skipped);
 * without it low-level calls keep that guard. `background` runs await late starts and their
 * cleanup on cancellation; foreground cancellation keeps the caller's deferred cleanup.
 *
 * `onPartialResult` (optional) receives the best available { kind, agentsStarted, results, errors }
 * snapshot after a global failure, including completed items and already-recorded errors, so the
 * caller can persist partial progress without changing the thrown error.
 */
export async function runOrchestration({
  plan,
  parent,
  batchRoute,
  defaultRoute,
  batchAgentPreset = plan?.agentPreset,
  defaultAgentPreset,
  maxDepth,
  subagents,
  signal,
  writeScope,
  itemIsolation,
  stageTracking,
  sharedBatch,
  sharedStarts,
  background = false,
  batchResultId,
  onStageResult,
  onPartialResult,
  itemSlots = false,
  stageRuns = stageTracking?.stageRuns,
  stageRoutes = planStageRoutes(plan.stages, parent, () => batchRoute ?? defaultRoute, stageRuns),
}) {
  const { cwd, items, stages, maxConcurrency, readOnly, teamTaskId } = plan
  const resolvedBatchAgentPreset = resolveEffectiveAgentPreset({
    override: batchAgentPreset,
    defaultPreset: defaultAgentPreset,
  })
  const limiter = createLimiter(maxConcurrency)
  const results = new Array(items.length).fill(null)
  const errors = []
  const active = new Set()
  const disposals = new Map()
  const settlements = new WeakMap()
  let agentsStarted = 0

  // A handle disposed before its result is read would otherwise leave a rejected
  // result promise unhandled; consume it best effort.
  const observeResult = (handle) => {
    const result = handle.result
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
      result.then(undefined, () => {})
    }
  }

  const dispose = (handle) => {
    if (handle === null || typeof handle !== 'object' || typeof handle.dispose !== 'function') {
      return Promise.resolve()
    }
    const known = disposals.get(handle)
    if (known !== undefined) return known
    // Disposal is best effort: a worker that already finished needs no cleanup,
    // and an abort must not be blocked by a failing teardown.
    const pending = Promise.resolve()
      .then(() => {
        observeResult(handle)
        return handle.dispose()
      })
      .catch(() => {})
    disposals.set(handle, pending)
    return pending
  }

  // Context for trusted host-denial diagnostics: the worker's effective cwd and the
  // batch's declared targets, never arbitrary worker text. Non-qualifying errors are
  // returned by annotateDispatchError unchanged.
  const diagnosticContext = (workspace) => {
    const paths = []
    const addPath = (value) => {
      if (typeof value === 'string' && value.trim() !== '' && !paths.includes(value)) paths.push(value)
    }
    const addPaths = (list) => {
      if (!Array.isArray(list)) return
      for (const entry of list) addPath(typeof entry === 'string' ? entry : entry?.path)
    }
    addPaths(workspace?.write?.lease?.scope)
    addPaths(workspace?.write?.entries)
    addPaths(workspace?.write?.writeScope)
    if (workspace === undefined) {
      addPaths(writeScope)
      addPaths(plan?.writeScope)
    }
    return { cwd: workspace?.worktree?.execCwd ?? workspace?.write?.cwd ?? cwd, paths }
  }

  const annotateError = (error, workspace) => annotateDispatchError(error, diagnosticContext(workspace))

  const settleStageOnce = async (batch, handle, outcome, workspace) => {
    await dispose(handle)
    const childId = typeof handle?.childId === 'string' && handle.childId.length > 0 ? handle.childId : undefined
    const agentName = typeof handle?.agentName === 'string' && handle.agentName !== '' ? handle.agentName : undefined
    const raw = outcome.rawResult !== null && typeof outcome.rawResult === 'object' ? outcome.rawResult : undefined
    let ok = outcome.ok === true
    let error = outcome.error
    let saveError
    if (childId !== undefined && typeof onStageResult === 'function') {
      if (ok) {
        try {
          await onStageResult({
            itemIndex: outcome.itemIndex, stageIndex: outcome.stageIndex, childId,
            ...(agentName === undefined ? {} : { agentName }),
            output: outcome.output,
          })
        } catch (caught) {
          ok = false
          saveError = caught
          error = caught
        }
      } else {
        error = annotateError(error, workspace)
        try {
          await onStageResult({
            itemIndex: outcome.itemIndex, stageIndex: outcome.stageIndex, childId,
            ...(agentName === undefined ? {} : { agentName }),
            error: messageOf(error),
          })
        } catch (caught) {
          saveError = caught
        }
      }
    }
    if (batch && handle?.childId) {
      let stopReason
      if (ok) stopReason = typeof raw?.stopReason === 'string' && raw.stopReason !== '' ? raw.stopReason : 'completed'
      else if (signal.aborted) stopReason = 'aborted'
      else if (typeof raw?.stopReason === 'string' && raw.stopReason !== '' && raw.stopReason !== 'completed') stopReason = raw.stopReason
      else stopReason = 'error'
      const message = ok ? undefined : (error === undefined ? undefined : messageOf(annotateError(error, workspace)))
      await stageTracking.stageEnded(batch, handle, {
        ok,
        stopReason,
        ...(message === undefined ? {} : { error: message }),
      })
    }
    if (saveError !== undefined) throw saveError
  }

  // A started handle is disposed, recorded and ended at most once, even when abort races
  // delivery through both the pending-start chain and runStage's finally.
  const settleStage = (batch, handle, outcome, workspace) => {
    if (handle === null || (typeof handle !== 'object' && typeof handle !== 'function')) {
      return settleStageOnce(batch, handle, outcome, workspace)
    }
    const known = settlements.get(handle)
    if (known !== undefined) return known
    const pending = settleStageOnce(batch, handle, outcome, workspace)
    settlements.set(handle, pending)
    return pending
  }

  const onAbort = () => {
    for (const handle of active) void dispose(handle)
  }
  if (signal.aborted) throw abortReason(signal)
  signal.addEventListener('abort', onAbort, { once: true })

  const identities = new Map()
  const runStage = async ({ stage, stageIndex, prompt, itemIndex, workspace, prior }) => {
    let acquired = false
    let started
    const batch = workspace?.batch ?? sharedBatch
    let result
    let failed = false
    let failure
    let stageOutput
    try {
      if (!itemIsolation && !itemSlots) {
        await limiter.acquire(signal)
        acquired = true
      }
      if (signal.aborted) throw abortReason(signal)
      const stageAgentPreset = stage.agentPreset === undefined && prior ? prior.preset : resolveEffectiveAgentPreset({
        override: stage.agentPreset, defaultPreset: resolvedBatchAgentPreset,
      })
      if (prior && prior.preset !== stageAgentPreset) throw new Error('切换启动预设请指定 reuse: false。')
      const route = stageRoutes[stageIndex]
      const spec = buildSpawnActivation({
        cwd: workspace?.worktree.execCwd ?? cwd,
        prompt,
        label: `orchestrate ${stage.name} (item ${itemIndex + 1}/${items.length}, stage ${stageIndex + 1}/${stages.length})`,
        parent,
        route,
        maxDepth,
        signal,
        outputSchema: stage.schema,
        ...(stageAgentPreset === undefined ? {} : { agentPreset: stageAgentPreset }),
        delivery: DELIVERY.orchestrate,
      })
      // Race the start itself against abort: a hanging startActivation must not
      // delay cancellation. A handle that only resolves after the abort is
      // disposed on arrival and is never dispatched.
      const startPromise = Promise.resolve().then(async () => {
        if (signal.aborted) throw abortReason(signal)
        stageTracking?.assertActive()
        if (batch) batch.inFlightStarts += 1
        try {
          const selection = stage.route || stage.effortOnly ? route : undefined
          const handle = prior ? stageRuns.resume(prior, spec, selection) : await subagents.startActivation(spec)
          if (batch && handle?.childId) {
            try {
              // The activation keeps the caller's cwd spelling (omitted cwd inherits in the host),
              // while the persisted stage and timeline must use the absolute directory that
              // prepareDispatchWrite resolved for this batch lease.
              await stageTracking.stageStarted(batch, handle, {
                itemIndex, stageIndex, label: spec.label, background, batchResultId,
                cwd: batch.write.cwd, agentName: handle.agentName,
                activeRoute: prior ? prior.route : route,
              })
            } catch (error) {
              await dispose(handle)
              throw error
            }
          }
          if (prior) handle.start(subagents)
          return handle
        } finally {
          if (batch) batch.inFlightStarts -= 1
        }
      })
      const settledStart = startPromise.then(
        (handle) => ({ handle }),
        (error) => ({ error }),
      )
      let acceptStart
      let rejectStart
      const receipt = new Promise((resolve, reject) => {
        acceptStart = resolve
        rejectStart = reject
      })
      const cancelStart = () => rejectStart(abortReason(signal))
      signal.addEventListener('abort', cancelStart, { once: true })
      if (signal.aborted) cancelStart()
      // Keep both item and shared leases until late receipts are disposed and recorded.
      const pending = settledStart.then(async (outcome) => {
        const { handle } = outcome
        signal.removeEventListener('abort', cancelStart)
        try {
          if (workspace && handle && typeof handle === 'object') {
            workspace.started ||= (typeof handle.childId === 'string' && handle.childId.length > 0) ||
              typeof handle.result?.then === 'function'
            if (workspace.started) itemIsolation.bind(workspace, handle)
          }
          if (signal.aborted) {
            await settleStage(batch, handle, { ok: false, error: abortReason(signal), itemIndex, stageIndex }, workspace)
          } else if (Object.hasOwn(outcome, 'error')) rejectStart(outcome.error)
          else acceptStart(handle)
        } catch (error) {
          rejectStart(error)
          if (!signal.aborted) await settleStage(batch, handle, { ok: false, error, itemIndex, stageIndex }, workspace)
          else throw error
        }
      })
      const pendingStarts = workspace?.pendingStarts ?? sharedStarts
      pendingStarts?.add(pending)
      void pending.finally(() => pendingStarts?.delete(pending)).catch(() => {})
      started = await receipt
      if (
        started === null ||
        typeof started !== 'object' ||
        started.result === undefined ||
        typeof started.result.then !== 'function'
      ) {
        throw new Error('subagent startActivation did not return a result promise')
      }
      if (signal.aborted) throw abortReason(signal)
      // Count only handles that are valid and not already aborted, so a late
      // start never appears in agentsStarted.
      if (!prior) agentsStarted += 1
      active.add(started)
      // Race the worker against the abort signal: cancellation must not wait for a
      // worker that ignores its own signal, and the handle is disposed in `finally`.
      result = await new Promise((resolve, reject) => {
        const onAbort = () => reject(abortReason(signal))
        signal.addEventListener('abort', onAbort, { once: true })
        started.result.then(
          (value) => {
            signal.removeEventListener('abort', onAbort)
            resolve(value)
          },
          (error) => {
            signal.removeEventListener('abort', onAbort)
            reject(error)
          },
        )
      })
      if (signal.aborted) throw abortReason(signal)
      stageOutput = readStageOutput(stage, result)
      if (stageRuns && started.childId) {
        const runs = prior?.runs ?? new Set()
        // Activation receipts can omit runId; the start event owns that identity.
        const runId = started.runId ?? batch?.children.get(started.childId)?.record.runId
        if (runId) runs.add(runId)
        identities.set(itemIndex, {
          childId: started.childId, agentName: started.agentName ?? started.name, runs, route, preset: stageAgentPreset, subagents,
        })
      }
      return stageOutput
    } catch (error) {
      failed = true
      failure = error
      throw error
    } finally {
      try {
        if (started !== undefined) {
          active.delete(started)
          await settleStage(batch, started, failed
            ? { ok: false, error: failure, rawResult: result, itemIndex, stageIndex }
            : { ok: true, output: stageOutput, rawResult: result, itemIndex, stageIndex }, workspace)
        }
      } finally {
        if (acquired) limiter.release()
      }
    }
  }

  const runItem = async (item, index) => {
    let acquired = false
    let workspace
    let previous
    let output
    let stageIndex = 0
    try {
      if (itemIsolation || itemSlots) {
        await limiter.acquire(signal)
        acquired = true
        signal.throwIfAborted()
      }
      if (itemIsolation) {
        workspace = itemIsolation.prepare(index)
        if (workspace.batch) await stageTracking.beforeLaunch(workspace.write)
      }
      for (; stageIndex < stages.length; stageIndex += 1) {
        if (signal.aborted) throw abortReason(signal)
        const stage = stages[stageIndex]
        const prior = stage.reuse === false ? undefined : identities.get(index)
        const prompt = buildStagePrompt({
          continuation: Boolean(prior),
          stage,
          stageIndex,
          stageCount: stages.length,
          item,
          itemIndex: index,
          itemCount: items.length,
          previous,
          writeScope: workspace?.write.writeScope ?? writeScope,
          readOnly,
          worktree: workspace?.worktree,
          teamTaskId,
        })
        output = await runStage({ stage, stageIndex, prompt, itemIndex: index, workspace, prior })
        previous = { stageName: stage.name, output }
      }
      return { index, output, stopReason: 'completed' }
    } catch (error) {
      if (signal.aborted) throw abortReason(signal)
      errors.push({ index, stage: stages[stageIndex].name, stageIndex, message: messageOf(annotateError(error, workspace)) })
      return null
    } finally {
      try {
        if (workspace) {
          const finish = () => itemIsolation.finish(workspace, index)
          const pending = [...workspace.pendingStarts]
          if (pending.length && signal.aborted) {
            if (background) {
              await Promise.allSettled(pending)
              await finish()
            } else {
              itemIsolation.defer(Promise.all(pending), finish)
            }
          } else {
            await Promise.all(pending)
            await finish()
          }
        }
      } finally {
        if (acquired) limiter.release()
      }
    }
  }

  let failure
  try {
    try {
      const settled = await Promise.allSettled(
        items.map(async (item, index) => {
          results[index] = await runItem(item, index)
        }),
      )
      if (signal.aborted) throw abortReason(signal)
      const rejected = settled.find((entry) => entry.status === 'rejected')
      if (rejected !== undefined) throw rejected.reason
    } catch (error) {
      failure = error
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    if (background) {
      // A background Job must not settle before late activation receipts were disposed,
      // recorded and ended. Foreground keeps the caller's deferred cleanup.
      const pending = [...(sharedStarts ?? [])]
      if (pending.length > 0) {
        await Promise.allSettled(pending)
        for (const entry of pending) sharedStarts.delete(entry)
      }
    }
    await Promise.all([...disposals.values()])
  }

  errors.sort((a, b) => a.index - b.index || a.stageIndex - b.stageIndex)
  const mappedErrors = errors.map(({ index, stage, message }) => ({ index, stage, message }))
  if (failure !== undefined) {
    try {
      onPartialResult?.({ kind: ORCHESTRATION_KIND, agentsStarted, results: [...results], errors: mappedErrors })
    } catch {
      // Observing partial progress must never replace the original failure.
    }
    throw failure
  }
  const payload = { kind: ORCHESTRATION_KIND, agentsStarted, results, errors: mappedErrors }
  if (typeof onStageResult !== 'function') {
    const serialized = JSON.stringify(payload)
    if (serialized.length > LIMITS.serializedResultChars) {
      fail(
        `serialized result is ${serialized.length} characters, above the ${LIMITS.serializedResultChars} character limit; reduce items, stages or output size`,
      )
    }
  }
  return payload
}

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

function prepareItemIsolation({
  isolation, worktrees, args, exec, parent, checked, leases, batchId, probeRepo, getWorkspaceRoot,
  onWorktreeChild, onCleanupFailed, stageTracking, resolveWorkingDirectory,
}) {
  const sourceCwd = dispatchCwd(args, exec, resolveWorkingDirectory)
  const workspaceRoot = dispatchWorkspaceRoot(exec, getWorkspaceRoot, resolveWorkingDirectory)
  const forced = isolation.mode === 'worktree'
  const fallback = (result, quiet = false) => {
    if (forced) throw worktreeFailure(result)
    return quiet ? {} : { isolationFallback: { code: result.code, message: formatWorktreeError(result.code, result) } }
  }
  if (!worktrees) return fallback({ code: 'worktree-create-failed', message: '工作树管理器不可用。' })
  let probe
  try {
    probe = probeRepo(sourceCwd)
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
  const first = create(0)
  if (!first.ok) return fallback(first)
  let seed = first.worktree
  const rows = []
  return {
    rows,
    disposeUnused() {
      if (seed && !stageTracking?.isDisposing()) discardEmptyWorktree(worktrees, seed, onCleanupFailed)
    },
    itemIsolation: {
      prepare(index) {
        const created = index === 0 ? { ok: true, worktree: seed } : create(index)
        if (index === 0) seed = undefined
        if (!created.ok) throw worktreeFailure(created)
        const worktree = created.worktree
        try {
          const write = prepareDispatchWrite({
            args, exec, parent, leases, childId: `${batchId}:item:${index}`, tool: ORCHESTRATE_TOOL,
            checked, worktree, resolveWorkingDirectory,
          })
          const batch = stageTracking ? newBatch(batchId, parent, write) : undefined
          return { worktree, write, batch, started: false, pendingStarts: new Set() }
        } catch (error) {
          discardEmptyWorktree(worktrees, worktree, onCleanupFailed)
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
            discardEmptyWorktree(worktrees, worktree, onCleanupFailed)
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
function storageModeLabel(info) {
  return info.persistent
    ? `持久化存储（domainName: ${info.domainName ?? 'unknown'}）`
    : '内存模式（未启用持久化存储，服务重启后不保留）'
}

/** Pickup guidance for compact foreground receipts and official Job outcomes. Never includes worker output. */
function pickupHintFor({ batchId, state, storageLabel, ok, total, errorCount, message }) {
  const counts = `${ok}/${total} 项完成` + (errorCount > 0 ? `，${errorCount} 项失败` : '')
  if (state === 'completed') {
    return `批次 ${batchId} 已完成（completed，${counts}），完整成果保存在${storageLabel}。请调用 delegate_status(action: "result", batchId: "${batchId}", offset: 0) 分页取件；若 nextOffset 不为 null，请带同一 batchId 并以该 nextOffset 作为 offset 继续读取至 nextOffset: null。已保存的阶段与最终成果勿重做。`
  }
  if (state === 'aborted') {
    return `批次 ${batchId} 已取消（aborted，${counts}），已保存的阶段与部分成果保留在${storageLabel}，不会自动重跑。请调用 delegate_status(action: "result", batchId: "${batchId}") 分页查看已有成果（按 nextOffset 续读至 null，可用 stageIndex 查看各阶段）；已有成果不要重做，仅确认缺失且符合门禁时才复用或重派。`
  }
  return `批次 ${batchId} 执行失败（failed，${counts}）${message ? '：' + message : ''}。已保存的阶段成果保留在${storageLabel}，请调用 delegate_status(action: "result", batchId: "${batchId}") 分页查看已有成果（按 nextOffset 续读至 null）；勿重做已保存工作，仅确认缺失且符合门禁时才复用或重派。`
}

function backgroundLaunchHint({ jobId, batchId, storageLabel }) {
  return `批次 ${batchId} 已在后台 Job ${jobId} 启动（默认后台执行，立即回执，不等待 worker；请继续其他协调，勿轮询）。成果保存在${storageLabel}。完成后用 delegate_status(action: "result", batchId: "${batchId}") 分页取件并按 nextOffset 续读到 null；取消用 delegate_status(action: "cancel", batchId: "${batchId}")。`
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
function foregroundPickupHint(batchId) {
  return `批次 ${batchId} 的成果已保存。请调用 delegate_status(action: "result", batchId: "${batchId}", offset: 0) 分页取件，并按 nextOffset 续读至 null；已保存成果勿重做。`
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
 * @param {object} [options.results] Batch-results store (`createBatchResults`). When absent,
 *   legacy unit fixtures keep the historical foreground-only, inline-result behavior.
 * @param {object} [options.batchJobs] Shared official Job controller (`createBatchJobs`).
 * @param {object | (() => (object | undefined))} [options.jobs] Official Job service; used to
 *   build a controller when `batchJobs` is not injected.
 * @returns {object} The orchestrate batch tool definition.
 */
export function createOrchestrateTool({
  defineTool, subagents, config, leases, worktrees, onWorktreeChild, onCleanupFailed,
  isWorktreeEnabled = () => true, resolveSessionConfig, getWorkspaceRoot,
  probeGitRepo: probeRepo = probeGitRepo,
  stageTracking, resolveWorkingDirectory,
  resolveDefaultRoute,
  llm,
  results, batchJobs, jobs,
}) {
  const globalReadOnly = () => configValue(config, 'readOnlyEnabled', true) === true
  const officialJobs = batchJobs ?? createBatchJobs({ jobs: jobs ?? (() => undefined) })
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
  const describeFor = () =>
    '多阶段流水线：每个 item 独立顺序执行 stages，无全局屏障。失败项为 null，见 errors。每项复用代理，Git 隔离时每项一树。' +
    '后台返回 jobId 和 batchId，回执后可继续协调。'
  const descriptionOf = () => describeFor()

  const tool = defineTool({
    name: ORCHESTRATE_TOOL,
    description: descriptionOf(),
    guidance: toolGuidanceFor(ORCHESTRATE_TOOL),
    parameters: {
      cwd: {
        type: 'string',
      },
      background: {
        type: 'boolean',
        description: '默认 true；false 或宿主无后台能力时前台等待并返回结果，降级会标明。',
      },
      ...dispatchWriteParameters({ batch: true }),
      team_task_id: TEAM_TASK_ID_PARAMETER,
      items: {
        type: 'array',
        required: true,
        description: `${LIMITS.items.min}–${LIMITS.items.max} 项。`,
        items: { type: 'json' },
      },
      stages: {
        type: 'array',
        required: true,
        description: `${LIMITS.stages.min}–${LIMITS.stages.max} 阶段，单阶段即扇出。阶段路由和预设优先于批次。`,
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
              description: '自动附带原始条目与上阶段输出。',
            },
            schema: {
              type: 'object',
              additionalProperties: true,
              description: '对象根 JSON Schema，校验阶段输出；省略则输出文本。',
            },
            provider: { type: 'string' },
            model: { type: 'string' },
            reuse: { type: 'boolean', description: '默认沿用本条代理；false 新建。' },
            reasoning_effort: { type: 'string' },
            agent_preset: { type: 'string' },
          },
        },
      },
      maxConcurrency: {
        type: 'integer',
        description: `并发子代理上限（${LIMITS.maxConcurrency.min}–${LIMITS.maxConcurrency.max}，默认 ${LIMITS.maxConcurrency.default}）。`,
      },
      provider: { type: 'string' },
      model: { type: 'string' },
      reasoning_effort: { type: 'string' },
      agent_preset: { type: 'string' },
    },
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
        const degraded = value.details?.backgroundDegraded
        const degradedText = degraded
          ? `后台 Job 不可用，已降级为前台执行：${degraded.code}${degraded.message ? '（' + degraded.message + '）' : ''}`
          : ''
        // Small foreground results wired to results storage carry their real batch in
        // details.batchId; ordinary rendering must name it and how to pick the saved result up.
        const savedBatchId = typeof value.details?.batchId === 'string' && value.details.batchId.trim() !== ''
          ? value.details.batchId
          : undefined
        if (value.compact === true || value.background === true) {
          const lines = []
          if (value.background === true && value.jobId) {
            lines.push(`orchestrate 已交给后台 Job ${value.jobId}，批次 ${value.batchId}（status: ${value.status}）。回执后请继续其他协调，勿轮询。`)
          } else {
            lines.push(`orchestrate 前台批次 ${value.batchId} 已完成（status: ${value.status}），返回紧凑回执。`)
          }
          if (value.hint) lines.push(value.hint)
          if (degradedText) lines.push(degradedText)
          return [{ type: 'text', text: lines.join('\n') }]
        }
        return [
          {
            type: 'text',
            text:
              `orchestration finished: ${value.results.filter((entry) => entry !== null).length}/${value.results.length} items, ` +
              `${value.errors.length} errors, ${value.agentsStarted} workers started` +
              (value.details?.worktrees?.length
                ? '\n请用 worktree_manage 逐项 inspect / merge / discard：\n' + value.details.worktrees.map((worktree) =>
                  `item ${worktree.itemIndex + 1}：${worktree.worktreeId}（${worktree.branch}）`).join('\n')
                : '') +
              (value.details?.isolationFallback ? `\n已降级为共享工作区：${value.details.isolationFallback.message}` : '') +
              (degradedText ? `\n${degradedText}` : '') +
              (savedBatchId === undefined ? '' : `\n${foregroundPickupHint(savedBatchId)}`),
          },
        ]
      },
    },
    isConcurrencySafe: () => true,
    execute(args, exec) {
      return dedupeCall(exec, async () => {
      const parent = exec?.agent
      const effective = resolveSessionConfig?.(parent)
      if (!(effective?.enabled ?? isDispatchEnabled(config))) throw new Error(disabledToolMessage(ORCHESTRATE_TOOL))
      if (!parent) throw new Error('orchestrate requires a calling agent (exec.agent was undefined)')
      const checked = validateDispatchWrite(args, ORCHESTRATE_TOOL, effective?.readOnlyEnabled ?? globalReadOnly())
      const isolation = validateDispatchIsolation(args)
      // Even if every stage overrides it, reject an invalid batch override.
      const batchRoute = readRouteOverride(args, ORCHESTRATE_TOOL)
      const batchAgentPreset = readAgentPresetOverride(args, ORCHESTRATE_TOOL)
      const plan = parseOrchestrateArgs(args)
      const signal = exec.signal
      if (signal === undefined || typeof signal.throwIfAborted !== 'function') {
        throw new Error('orchestrate requires a cancellation signal')
      }
      signal.throwIfAborted()
      // Read the default once, only for a new identity without an explicit route.
      let initial = batchRoute ?? effective?.workerRoute
      const initialRoute = () => initial ??= resolveDefaultRoute
        ? resolveDefaultRoute(parent, effective) : readRoute(config)
      const stageRoutes = planStageRoutes(plan.stages, parent, initialRoute, stageTracking?.stageRuns)
      const defaultAgentPreset = effective?.workerAgentPreset ?? workerAgentPresetFromConfig(config)
      const maxDepth = subagents.resolveMaxDepth(undefined)
      signal.throwIfAborted()
      await validateStageRoutes(stageRoutes, llm, signal)
      const owner = parent.session?.id ?? parent.id
      const batchId = nextBatchId(parent)
      const useResults = results !== undefined && results !== null && typeof results.begin === 'function'
      let opened
      if (useResults) {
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
      }
      const storage = opened?.persistent === true
        ? { storage: 'persistent', persistent: true, domainName: opened.domainName ?? null }
        : { storage: 'memory', persistent: false, domainName: null }
      const storageLabel = storageModeLabel(storage)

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

        const onStageResult = useResults ? async (stage) => {
          const entry = {
            owner,
            batchId,
            itemIndex: stage.itemIndex,
            stageIndex: stage.stageIndex,
            childId: stage.childId,
            ...(stage.agentName === undefined ? {} : { agentName: stage.agentName }),
          }
          if (Object.hasOwn(stage, 'output') && stage.output !== undefined) entry.output = stage.output
          if (stage.error !== undefined) {
            entry.error = runSignal.aborted && typeof stage.error === 'string' && !/aborted/i.test(stage.error)
              ? `aborted: ${stage.error}`
              : stage.error
          }
          try {
            await results.record(entry)
          } catch (error) {
            storageError ??= error
            throw error
          }
          savedStages += 1
          updateJobProgress(handle,
            `批次 ${batchId}：已保存 ${savedStages}/${totalStages} 阶段（item ${stage.itemIndex + 1}/${plan.items.length}，stage ${stage.stageIndex + 1}/${plan.stages.length}${stage.error !== undefined ? '，失败' : ''}）`)
        } : undefined

        try {
          if (runSignal.aborted) throw abortReason(runSignal)
          if (useResults) {
            await results.begin({
              owner,
              batchId,
              itemCount: plan.items.length,
              stageCount: plan.stages.length,
              ...(jobId === undefined ? {} : { jobId }),
            })
            began = true
          }
          const common = {
            plan, parent, stageRoutes, batchAgentPreset, defaultAgentPreset,
            maxDepth, subagents, signal: runSignal, stageTracking, background: isBackground,
            itemSlots: useResults,
            ...(useResults
              ? { batchResultId: batchId, onStageResult, onPartialResult: (snapshot) => { partial = snapshot } }
              : {}),
          }
          if (!checked.readOnly && (isolation.mode === 'worktree' ||
              (isolation.mode === 'auto' && worktrees && (effective?.worktreeIsolationEnabled ?? isWorktreeEnabled(parent))))) {
            const isolated = prepareItemIsolation({
              isolation, worktrees, args, exec, parent, checked, leases, batchId, probeRepo, getWorkspaceRoot,
              onWorktreeChild, onCleanupFailed, stageTracking, resolveWorkingDirectory,
            })
            if (isolated.itemIsolation) {
              usedIsolation = true
              rows = isolated.rows
              try {
                payload = await runOrchestration({ ...common, itemIsolation: isolated.itemIsolation })
              } finally {
                isolated.disposeUnused()
              }
            } else {
              isolationFallback = isolated.isolationFallback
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

        const details = {}
        if (useResults) details.batchId = batchId
        if (usedIsolation && rows) {
          rows.sort((left, right) => left.itemIndex - right.itemIndex)
          details.worktrees = rows
        }
        if (isolationFallback) details.isolationFallback = isolationFallback
        if (degraded) details.backgroundDegraded = degraded
        const withDetails = (base) => Object.keys(details).length > 0 ? { ...base, details } : base

        if (!useResults) {
          if (primaryError !== undefined) throw primaryError
          return { ok: true, result: withDetails(payload) }
        }
        if (!began) {
          return { ok: false, aborted, finished: false, error: primaryError, finishError: undefined, result: undefined, state: 'failed' }
        }
        const base = payload ?? partial ?? {
          kind: ORCHESTRATION_KIND,
          agentsStarted: 0,
          results: new Array(plan.items.length).fill(null),
          errors: [],
        }
        const finalResult = withDetails(base)
        const completedRun = payload !== undefined && storageError === undefined && primaryError === undefined
        const state = completedRun ? 'completed' : (primaryError !== undefined && aborted ? 'aborted' : 'failed')
        let error = primaryError ?? storageError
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
          updateJobProgress(handle, `批次 ${batchId}：已完成（completed，${counts.ok}/${counts.total} 项，${counts.errorCount} 项失败）`)
        }
        return { ok, aborted: aborted && finished, finished, error, finishError, result: finalResult, state }
      }

      const runForeground = async ({ degraded } = {}) => {
        const controller = new AbortController()
        const abortFromCaller = () => {
          if (!controller.signal.aborted) controller.abort(abortReason(signal))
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
        if (!useResults) return outcome.result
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
          hint: pickupHintFor({ batchId, state: 'completed', storageLabel, ...counts }),
        }
        const compactDetails = {}
        if (finalResult.details?.backgroundDegraded) compactDetails.backgroundDegraded = finalResult.details.backgroundDegraded
        if (finalResult.details?.isolationFallback) compactDetails.isolationFallback = finalResult.details.isolationFallback
        if (Object.keys(compactDetails).length > 0) receipt.details = compactDetails
        return receipt
      }

      if (useResults && args.background !== false) {
        const started = await officialJobs.start({
          owner,
          batchId,
          label: `orchestrate ${batchId}`,
          task: async ({ jobId, handle, signal: jobSignal }) => {
            if (jobSignal.aborted) return { status: 'killed', detail: '后台批次在开始前已取消' }
            const outcome = await runBatch({ signal: jobSignal, background: true, jobId, handle })
            const counts = summarizeResult(outcome.result, plan.items.length)
            const detail = `orchestrate ${batchId}: ${outcome.ok ? 'completed' : outcome.state} (${counts.ok}/${counts.total} items, ${counts.errorCount} errors)`
            if (outcome.ok) {
              return { status: 'completed', detail, result: pickupHintFor({ batchId, state: 'completed', storageLabel, ...counts }) }
            }
            if (outcome.aborted && outcome.finished) {
              return { status: 'killed', detail, result: pickupHintFor({ batchId, state: 'aborted', storageLabel, ...counts }) }
            }
            const finishNote = outcome.finishError !== undefined && outcome.error !== outcome.finishError
              ? `；保存终态失败：${messageOf(outcome.finishError)}` : ''
            const message = (messageOf(outcome.error) || 'orchestrate batch failed') + finishNote
            return {
              status: 'failed',
              detail: message,
              result: pickupHintFor({ batchId, state: 'failed', storageLabel, message, ...counts }),
            }
          },
        })
        if (started.started) {
          return {
            kind: ORCHESTRATION_KIND,
            compact: true,
            background: true,
            status: 'running',
            jobId: started.jobId,
            batchId,
            storage: storage.storage,
            persistent: storage.persistent,
            domainName: storage.domainName,
            hint: backgroundLaunchHint({ jobId: started.jobId, batchId, storageLabel }),
          }
        }
        const unavailable = officialJobs.lastUnavailable?.() ?? started
        const degraded = {
          code: started.code ?? unavailable.code ?? 'jobs-unavailable',
          fallback: 'foreground',
          message: started.message || unavailable.message || '官方后台 Job 不可用，已降级为前台执行。',
        }
        return await runForeground({ degraded })
      }
      return await runForeground({})
      })
    },
  })
  // The host reads `description` while it builds a request; keep it a live getter for the
  // same reason as `delegate`, even though this text no longer depends on the whitelist.
  Object.defineProperties(tool, {
    description: { enumerable: true, configurable: true, get: descriptionOf },
    describeFor: { value: describeFor },
  })
  return tool
}
