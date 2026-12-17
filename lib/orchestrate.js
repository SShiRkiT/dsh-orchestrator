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
import { assertDispatchPathsAllowed } from './cwd-policy.js'
import { teamTaskPromptNote, toolGuidanceFor } from './rules.js'
import { assertObjectSchema, isJsonValue, validateJsonSchemaValue } from './schema.js'
import {
  buildSpawnActivation, configValue, isDispatchEnabled, readAgentPresetOverride, readRoute,
  readRouteOverride, resolveEffectiveAgentPreset, validateRouteWithLlm, workerAgentPresetFromConfig,
} from './worker.js'
import { probeGitRepo } from './worktree.js'
import {
  WriteScopeError, dispatchCwd, formatWorktreeError, releaseWriteScope, writeScopeNotice,
} from './write-scope-tool.js'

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
])
const STAGE_KEYS = Object.freeze(['name', 'prompt', 'schema', 'provider', 'model', 'reasoning_effort', 'agent_preset'])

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
    if (typeof stage.name !== 'string' || stage.name.trim() === '') fail(`${at} requires a non-empty "name"`)
    if (typeof stage.prompt !== 'string' || stage.prompt.trim() === '') fail(`${at} requires a non-empty "prompt"`)
    if (stage.schema !== undefined) {
      try {
        assertObjectSchema(stage.schema, `${at}.schema`)
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error))
      }
    }
    const route = readRouteOverride(stage, `${ORCHESTRATE_TOOL}.stages[${index}]`)
    const stageAgentPreset = readAgentPresetOverride(stage, `${ORCHESTRATE_TOOL}.stages[${index}]`)
    return {
      name: stage.name,
      prompt: stage.prompt,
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
  if (stage.schema !== undefined) {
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

/**
 * Run the plan. Returns the unified result, or throws for a global failure
 * (abort, oversized result, an internal error outside per-item isolation).
 *
 * A writable batch's normalized `writeScope` is already leased by the caller and
 * reaches the worker prompts, not the result payload.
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

  const settleStage = async (batch, handle, result) => {
    await dispose(handle)
    if (batch && handle?.childId) {
      await stageTracking.stageEnded(batch, handle, result ?? { stopReason: signal.aborted ? 'aborted' : 'error' })
    }
  }

  const onAbort = () => {
    for (const handle of active) void dispose(handle)
  }
  if (signal.aborted) throw abortReason(signal)
  signal.addEventListener('abort', onAbort, { once: true })

  const runStage = async ({ stage, stageIndex, prompt, itemIndex, workspace }) => {
    let acquired = false
    let started
    const batch = workspace?.batch ?? sharedBatch
    let result
    try {
      if (!itemIsolation) {
        await limiter.acquire(signal)
        acquired = true
      }
      if (signal.aborted) throw abortReason(signal)
      const stageAgentPreset = resolveEffectiveAgentPreset({
        override: stage.agentPreset,
        defaultPreset: resolvedBatchAgentPreset,
      })
      const spec = buildSpawnActivation({
        cwd: workspace?.worktree.execCwd ?? cwd,
        prompt,
        label: `orchestrate ${stage.name} (item ${itemIndex + 1}/${items.length}, stage ${stageIndex + 1}/${stages.length})`,
        parent,
        route: stage.route ?? batchRoute ?? defaultRoute,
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
          const handle = await subagents.startActivation(spec)
          if (batch && handle?.childId) {
            try {
              await stageTracking.stageStarted(batch, handle, { itemIndex, stageIndex, label: spec.label })
            } catch (error) {
              await dispose(handle)
              throw error
            }
          }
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
          if (signal.aborted) await settleStage(batch, handle)
          else if (Object.hasOwn(outcome, 'error')) rejectStart(outcome.error)
          else acceptStart(handle)
        } catch (error) {
          rejectStart(error)
          if (!signal.aborted) await settleStage(batch, handle)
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
      agentsStarted += 1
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
      return readStageOutput(stage, result)
    } finally {
      try {
        if (started !== undefined) {
          active.delete(started)
          await settleStage(batch, started, result)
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
      if (itemIsolation) {
        await limiter.acquire(signal)
        acquired = true
        signal.throwIfAborted()
        workspace = itemIsolation.prepare(index)
        if (workspace.batch) await stageTracking.beforeLaunch(workspace.write)
      }
      for (; stageIndex < stages.length; stageIndex += 1) {
        if (signal.aborted) throw abortReason(signal)
        const stage = stages[stageIndex]
        const prompt = buildStagePrompt({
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
        output = await runStage({ stage, stageIndex, prompt, itemIndex: index, workspace })
        previous = { stageName: stage.name, output }
      }
      return { index, output, stopReason: 'completed' }
    } catch (error) {
      if (signal.aborted) throw abortReason(signal)
      errors.push({ index, stage: stages[stageIndex].name, stageIndex, message: messageOf(error) })
      return null
    } finally {
      try {
        if (workspace) {
          const finish = () => itemIsolation.finish(workspace, index)
          const pending = [...workspace.pendingStarts]
          if (pending.length && signal.aborted) itemIsolation.defer(Promise.all(pending), finish)
          else {
            await Promise.all(pending)
            await finish()
          }
        }
      } finally {
        if (acquired) limiter.release()
      }
    }
  }

  try {
    const settled = await Promise.allSettled(
      items.map(async (item, index) => {
        results[index] = await runItem(item, index)
      }),
    )
    if (signal.aborted) throw abortReason(signal)
    const rejected = settled.find((entry) => entry.status === 'rejected')
    if (rejected !== undefined) throw rejected.reason
  } finally {
    signal.removeEventListener('abort', onAbort)
    await Promise.all([...disposals.values()])
  }

  errors.sort((a, b) => a.index - b.index || a.stageIndex - b.stageIndex)
  const payload = {
    kind: ORCHESTRATION_KIND,
    agentsStarted,
    results,
    errors: errors.map(({ index, stage, message }) => ({ index, stage, message })),
  }
  const serialized = JSON.stringify(payload)
  if (serialized.length > LIMITS.serializedResultChars) {
    fail(
      `serialized result is ${serialized.length} characters, above the ${LIMITS.serializedResultChars} character limit; reduce items, stages or output size`,
    )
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


/**
 * Build the `orchestrate` batch tool definition.
 *
 * @param {object} options Host adapters and feature flags for one plugin instance.
 * @param {((exec: object) => (string | undefined | null)) | { get?: (session: object) => (string | undefined | null) }} [options.resolveWorkingDirectory]
 *   Optional live working-directory lookup service or function; forwarded to cwd resolution,
 *   worktree creation and write-scope authorization, and preferred over stale session headers.
 * @param {(exec: object) => Array<object>} [options.getUserMessages] Optional trusted user
 *   messages for the current execution context (2A user-message authorization source).
 * @param {(exec: object) => string[]} [options.getHostApprovedExternalRoots] Optional
 *   host-approved external roots for cross-workspace dispatch.
 * @param {(parent: object) => string[]} [options.getAllowedExternalCwdRoots] Optional
 *   configured external cwd roots for the calling parent.
 * @param {(parent: object, effective: object | undefined) => ({ provider: string, model: string, reasoningEffort?: string } | undefined)} [options.resolveDefaultRoute]
 *   Optional host default-route resolver, used when stages omit a route and there is no
 *   batch override or session worker route. Returning undefined follows the parent model.
 * @param {object | (() => (object | undefined))} [options.llm] Host LLM service, or a getter
 *   returning it, used to pre-flight every distinct non-empty route before any Worktree or
 *   batch write lease exists.
 * @returns {object} The orchestrate batch tool definition.
 */
export function createOrchestrateTool({
  defineTool, subagents, config, leases, worktrees, onWorktreeChild, onCleanupFailed,
  isWorktreeEnabled = () => true, resolveSessionConfig, getWorkspaceRoot,
  probeGitRepo: probeRepo = probeGitRepo,
  stageTracking, resolveWorkingDirectory, getUserMessages, getHostApprovedExternalRoots,
  getAllowedExternalCwdRoots,
  resolveDefaultRoute,
  llm,
}) {
  const globalReadOnly = () => configValue(config, 'readOnlyEnabled', false) === true
  const describeFor = (allowed, { enabled = isDispatchEnabled(config) } = {}) =>
    (enabled ? '主代理规则同 delegate。' : '') +
    '每个 item 独立顺序执行 stages，无全局屏障。阶段自动附带指令、原始 item 与上阶段输出，声明 schema 的阶段输出校验过的 JSON，否则为文本。' +
    '失败项为 null，见 errors。Git 写任务每 item 一树，同 item 各阶段复用，结束保留' +
    (allowed === undefined || allowed.includes('worktree_manage') ? '由 worktree_manage 评审。' : '待评审。') +
    '非 Git 则 shared 模式整批一租约，冲突立即失败。单任务用 delegate。'
  const descriptionOf = () => describeFor()

  const tool = defineTool({
    name: ORCHESTRATE_TOOL,
    description: descriptionOf(),
    guidance: toolGuidanceFor(ORCHESTRATE_TOOL),
    parameters: {
      cwd: {
        type: 'string',
        description: '初始工作目录，省略则继承，相对当前 cwd',
      },
      ...dispatchWriteParameters({ batch: true }),
      team_task_id: TEAM_TASK_ID_PARAMETER,
      items: {
        type: 'array',
        required: true,
        description: `JSON 条目数组（${LIMITS.items.min}–${LIMITS.items.max}），每项对应独立任务。`,
        items: { type: 'json' },
      },
      stages: {
        type: 'array',
        required: true,
        description:
          `顺序执行阶段（${LIMITS.stages.min}–${LIMITS.stages.max}），单阶段即扇出。` +
          '路由优先级：阶段覆盖 > 批次覆盖 > 面板 worker 路由。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: {
              type: 'string',
              required: true,
              description: '阶段名。',
            },
            prompt: {
              type: 'string',
              required: true,
              description: '阶段指令，自动附带原始条目与上阶段输出。',
            },
            schema: {
              type: 'object',
              additionalProperties: true,
              description:
                '可选对象根 JSON Schema，支持 type、properties、required、additionalProperties、items、enum、const、oneOf。',
            },
            provider: {
              type: 'string',
              description:
                '仅当用户显式点名时与 model 同传；优先于批次覆盖。',
            },
            model: {
              type: 'string',
              description:
                '与阶段 provider 同传；优先于批次覆盖。',
            },
            reasoning_effort: {
              type: 'string',
              description:
                '仅点名时随阶段 provider/model 同传；不继承后备路由。',
            },
            agent_preset: {
              type: 'string',
              description:
                '可选阶段 Agent Preset，优先于批次覆盖与默认配置；传 "inherit" 强制继承主代理。',
            },
          },
        },
      },
      maxConcurrency: {
        type: 'integer',
        description: `并发子代理上限（${LIMITS.maxConcurrency.min}–${LIMITS.maxConcurrency.max}，默认 ${LIMITS.maxConcurrency.default}）。`,
      },
      provider: {
        type: 'string',
        description:
          '仅当用户显式点名时与 model 同传；适用于无阶段覆盖的批次，省略走 worker 路由。',
      },
      model: {
        type: 'string',
        description:
          '与 provider 同传；适用于无阶段覆盖的批次，省略走 worker 路由。',
      },
      reasoning_effort: {
        type: 'string',
        description: '可选推理强度：仅当用户点名时才设置，须与 provider/model 同传。',
      },
      agent_preset: {
        type: 'string',
        description:
          '可选批次 Agent Preset，适用于无阶段覆盖的阶段，省略沿用默认配置；传 "inherit" 强制继承主代理。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', const: ORCHESTRATION_KIND },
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
      render: (_args, value) => [
        {
          type: 'text',
          text:
            `orchestration finished: ${value.results.filter((entry) => entry !== null).length}/${value.results.length} items, ` +
            `${value.errors.length} errors, ${value.agentsStarted} workers started` +
            (value.details?.worktrees?.length
              ? '\n请用 worktree_manage 逐项 inspect / merge / discard：\n' + value.details.worktrees.map((worktree) =>
                `item ${worktree.itemIndex + 1}：${worktree.worktreeId}（${worktree.branch}）`).join('\n')
              : '') +
            (value.details?.isolationFallback ? `\n已降级为共享工作区：${value.details.isolationFallback.message}` : ''),
        },
      ],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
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
      // Authorize the batch cwd and write scope before any worktree or lease exists, so a
      // refused shared dispatch never reaches the host as a raw out-of-workspace cwd.
      const workspaceRoot = dispatchWorkspaceRoot(exec, getWorkspaceRoot, resolveWorkingDirectory)
      const configuredRoots = getAllowedExternalCwdRoots?.(parent) ?? configValue(config, 'allowedExternalCwdRoots', [])
      assertDispatchPathsAllowed({
        workspaceRoot,
        targetCwd: plan.cwd,
        writeScopeEntries: checked.readOnly ? [] : checked.entries,
        configuredRoots,
        userMessages: getUserMessages?.(exec) ?? [],
        hostApprovedRoots: getHostApprovedExternalRoots?.(exec) ?? [],
        tool: ORCHESTRATE_TOOL,
      })
      // Read the panel route only when needed, before acquiring any lease or Worktree.
      const defaultRoute = batchRoute === undefined && plan.stages.some((stage) => stage.route === undefined)
        ? (effective?.workerRoute ??
          (resolveDefaultRoute ? resolveDefaultRoute(parent, effective) : readRoute(config)))
        : undefined
      const defaultAgentPreset = effective?.workerAgentPreset ?? workerAgentPresetFromConfig(config)
      const maxDepth = subagents.resolveMaxDepth(undefined)
      signal.throwIfAborted()
      // Pre-flight every distinct route this batch can use before any Worktree is created
      // or the batch write lease is claimed; a bad stage override refuses the whole batch.
      if (llm !== undefined && llm !== null) {
        const candidates = []
        const seen = new Set()
        for (const stage of plan.stages) {
          const candidate = stage.route ?? batchRoute ?? defaultRoute
          if (candidate === undefined || candidate === null) continue
          const key = `${candidate.provider}\0${candidate.model}\0${candidate.reasoningEffort ?? ''}`
          if (seen.has(key)) continue
          seen.add(key)
          candidates.push(candidate)
        }
        if (candidates.length > 0) {
          const llmService = typeof llm === 'function' ? llm() : llm
          for (const candidate of candidates) {
            const routeCheck = await validateRouteWithLlm(llmService, candidate, signal)
            if (!routeCheck.ok) {
              throw new WriteScopeError(routeCheck.code,
                `orchestrate 路由校验失败（${candidate.provider}/${candidate.model}）：${routeCheck.message}`,
                { tool: ORCHESTRATE_TOOL, route: candidate })
            }
          }
        }
      }
      const childId = nextBatchId(parent)
      let isolationFallback
      if (!checked.readOnly && (isolation.mode === 'worktree' ||
          (isolation.mode === 'auto' && worktrees && (effective?.worktreeIsolationEnabled ?? isWorktreeEnabled(parent))))) {
        const isolated = prepareItemIsolation({
          isolation, worktrees, args, exec, parent, checked, leases, batchId: childId, probeRepo, getWorkspaceRoot,
          onWorktreeChild, onCleanupFailed, stageTracking, resolveWorkingDirectory,
        })
        if (isolated.itemIsolation) {
          try {
            const result = await runOrchestration({
              plan, parent, batchRoute, defaultRoute, batchAgentPreset, defaultAgentPreset,
              maxDepth, subagents, signal, itemIsolation: isolated.itemIsolation, stageTracking,
            })
            const rows = isolated.rows.sort((left, right) => left.itemIndex - right.itemIndex)
            return {
              ...result,
              details: {
                worktrees: rows,
              },
            }
          } finally {
            isolated.disposeUnused()
          }
        }
        isolationFallback = isolated.isolationFallback
      }
      // Shared mode keeps the atomic batch lease and one owner across all stages.
      const write = prepareDispatchWrite({
        args, exec, parent, leases, childId, tool: ORCHESTRATE_TOOL, checked, resolveWorkingDirectory,
      })
      const sharedBatch = stageTracking ? newBatch(childId, parent, write) : undefined
      const sharedStarts = new Set()
      const finish = async () => {
        if (stageTracking?.isDisposing()) return
        if (!sharedBatch) releaseWriteScope(leases, write.lease)
        else if (stageTracking.canFinishBatch(sharedBatch)) await stageTracking.finishBatch(sharedBatch)
      }
      let result
      try {
        if (sharedBatch) await stageTracking.beforeLaunch(write)
        result = await runOrchestration({
          plan,
          parent,
          batchRoute,
          defaultRoute,
          batchAgentPreset,
          defaultAgentPreset,
          maxDepth,
          subagents,
          signal,
          writeScope: write.lease?.scope,
          stageTracking,
          sharedBatch,
          sharedStarts,
        })
      } finally {
        const pending = [...sharedStarts]
        if (pending.length && signal.aborted) {
          void Promise.all(pending).then(finish).catch((error) => onCleanupFailed?.(error))
        } else {
          await Promise.all(pending)
          await finish()
        }
      }
      return {
        ...result,
        ...(isolationFallback && { details: { isolationFallback } }),
      }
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
