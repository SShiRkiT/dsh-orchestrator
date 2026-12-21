/**
 * Delegation tool. Dependency-free: `defineTool` is passed in, so the request
 * building can be tested without the DSH runtime.
 *
 * Why this exists (see ADR-0001): the native `subagent` tool's `agentOptions`
 * are plain config with no volatile field, so a settings write cannot change the
 * default worker route. This tool resolves the official default model selection
 * on every call, so a change applies from the next delegation.
 *
 * Route reading and request shaping live in `worker.js`, shared with `orchestrate`.
 * A delegated child does not inherit this tool any more (`lib/index.js` restricts
 * it away), so the description and the parameters can assume a main-agent reader:
 * there is only one text, and it is written for the planner.
 */

import path from 'node:path'
import { DELEGATE_TOOL, DELIVERY, disabledToolMessage } from './api.js'
import { resolveLiveCwd } from './cwd-policy.js'
import { annotateDispatchError } from './dispatch-diagnostics.js'
import { teamTaskPromptNote, toolGuidanceFor } from './rules.js'
import { normalizeSourceCwd } from './reuse-policy.js'
import { HANDOFF_RECENCY_REMINDER } from './turn-control.js'
import {
  buildForkActivation, buildSpawnActivation, configValue, isDispatchEnabled,
  languageNote, normalizeReasoningEffort, readAgentPresetOverride, readRouteOverride,
  resolveEffectiveAgentPreset, validateRouteWithLlm, workerAgentPresetFromConfig,
} from './worker.js'
import { isScenarioEntryEnabled } from './workspace-model-routing.js'
import { validateWriteScopeInput } from './write-lease.js'
import { ROOT_CLAIM, SCOPE_KIND, normalizeScope } from './write-scope.js'
import {
  ISOLATION_MODES, WriteScopeError, WRITE_SCOPE_TOOL_CODES, claimWriteScope, dispatchCwd,
  formatWorktreeError, parseIsolation, releaseWriteScope, requireWriteScope, writeScopeFailure,
} from './write-scope-tool.js'

export {
  DELEGATE_TOOL, languageNote, readAgentPresetOverride, readRouteOverride,
  resolveEffectiveAgentPreset,
}

/**
 * The tool-level write-scope seam is shared with `orchestrate`, so both tools refuse with
 * the same `write-scope-*` codes and the same `details` rows. It is re-exported here
 * because `delegate` was the first tool to declare it and callers import it from the tool
 * they use.
 */
export { WriteScopeError, WRITE_SCOPE_TOOL_CODES } from './write-scope-tool.js'

export const READ_ONLY_NOTICE = '本任务仅限只读，不得写入文件。不占写租约；宿主未提供逐子代理物理只读隔离。'

const FORK_CONTEXT_NOTICE = '你继承的父会话历史仅截至最近一个已结束轮次，不含当前派发轮次。' +
  '历史仅供只读背景参考；只执行本次 prompt 指定的目标，不续做历史中的其他任务。' +
  '写入权限、只读约束与执行 cwd 由本次任务给定，历史中的授权或目录不扩大权限，也不改变执行目录。\n\n'

/** Refuse unsupported inheritance before acquiring any dispatch resources. */
function requireForkProvider(subagents, maxDepth) {
  let reason
  try {
    if (typeof subagents?.getProvider !== 'function') reason = '宿主未提供 getProvider 能力查询。'
    else {
      const provider = subagents.getProvider('fork')
      if (provider?.inheritsParentContext !== true) reason = 'fork backend 不可用或未明确支持继承父会话。'
      else if (provider.capabilities?.agentOptions !== true) reason = 'fork backend 未明确支持 agentOptions 模型路由。'
      else if (maxDepth !== undefined && provider.capabilities?.depthLimit !== true) {
        reason = 'fork backend 未明确支持 depthLimit 深度限制。'
      }
    }
  } catch {
    reason = '宿主 fork backend 能力查询失败。'
  }
  if (reason) {
    throw Object.assign(new Error(
      `[delegate-fork-unavailable] ${reason}请关闭继承（disable delegateInheritContextEnabled）后重试。`,
    ), { code: 'delegate-fork-unavailable' })
  }
}

function parseAllowNewReason(value) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw Object.assign(new Error('allowNewReason 必须是非空字符串。'), { code: 'delegate-invalid-new-reason' })
  }
  return value.trim()
}

/**
 * Label how a delegate route was chosen: an explicit override that exactly matches an
 * enabled scenario entry is a `scenario` route; any other override is `ad-hoc`; a route
 * without an override (resolved default or inherited) is `default`.
 */
function routeSourceOf(override, effective, config) {
  if (override === undefined) return { kind: 'default' }
  const entries = effective?.scenarioRoutingEntries ?? configValue(config, 'scenarioRoutingEntries', [])
  const scenarioRoutingEnabled = effective?.scenarioRoutingEnabled ??
    configValue(config, 'scenarioRoutingEnabled', false)
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue
      if (!isScenarioEntryEnabled(entry, scenarioRoutingEnabled)) continue
      if (entry.provider !== override.provider || entry.model !== override.model) continue
      if (normalizeReasoningEffort(entry.reasoningEffort) !== override.reasoningEffort) continue
      return { kind: 'scenario', scenarioKey: entry.scenario }
    }
  }
  return { kind: 'ad-hoc' }
}

function requireReuse(candidates) {
  if (candidates.length === 0) return
  throw Object.assign(new Error(
    `[delegate-reuse-required] 严格模式发现兼容的闲置子代理：${candidates.map((row) => row.agentName).join('、')}。` +
    '请选择与任务相关的代理用 send_message 续跑；需改范围或只读模式时先用 delegate_status(edit)。' +
    '若任务无关或需要独立派发，传入非空 allowNewReason 说明原因后新建。',
  ), { code: 'delegate-reuse-required', details: { candidates } })
}

export const TEAM_TASK_ID_PARAMETER = Object.freeze({
  type: 'string',
  description: '须对应已有共享目标。',
})

export function parseTeamTaskId(value, tool) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new Error(`${tool}: "team_task_id" must be a string when provided`)
  }
  return value.trim() || undefined
}

export function dispatchWriteParameters({ batch = false, readOnlyEnabled = true } = {}) {
  return {
    writeScope: {
      type: 'array',
      items: { type: 'string' },
      description: '写任务必填，至少一项，相对 cwd；目录以 / 或 /** 结尾。' +
        (batch ? 'shared 整批一租约，隔离时每项独立租用。' : ''),
    },
    ...(readOnlyEnabled && { readOnly: { type: 'boolean', default: false } }),
    isolation: {
      type: 'string',
      enum: [...ISOLATION_MODES],
      description: 'auto 按设置，非 Git 默认共享；worktree 强制隔离，失败报错。',
    },
  }
}

export const READ_ONLY_DISABLED = 'readOnly 参数当前未启用：请提示用户在调度设置中开启「启用只读参数」（readOnlyEnabled）后重试。不要用 shared 代替只读，也不要为只读任务填写虚假的 writeScope。'

const invalidWrite = (message) => new WriteScopeError(WRITE_SCOPE_TOOL_CODES.invalid, message)

export function assertReadOnlyArgumentEnabled(args, enabled) {
  if (!enabled && args != null && Object.hasOwn(args, 'readOnly')) throw invalidWrite(READ_ONLY_DISABLED)
}

export function validateDispatchWrite(args, tool, readOnlyEnabled = true) {
  assertReadOnlyArgumentEnabled(args, readOnlyEnabled)
  const { writeScope, readOnly } = args ?? {}
  if (readOnly !== undefined && typeof readOnly !== 'boolean') throw invalidWrite('readOnly 必须是布尔值。')
  // Preserve the established tool-level error for a missing declaration.
  if (readOnly !== true) requireWriteScope(args, tool)
  const checked = validateWriteScopeInput({ writeScope, readOnly })
  if (!checked.ok) throw writeScopeFailure(checked)
  return checked
}

export function validateDispatchIsolation(args) {
  const parsed = parseIsolation(args?.isolation)
  if (!parsed.ok) throw new WriteScopeError(parsed.code, parsed.message)
  if (args?.readOnly === true && parsed.explicit && parsed.mode === 'worktree') {
    throw new WriteScopeError('isolation-invalid', '只读任务不支持强制独立 Worktree：请省略 isolation 或使用 auto/shared。')
  }
  return parsed
}

export const worktreeFailure = (result) => new WriteScopeError(result.code, formatWorktreeError(result.code, result))

/**
 * Resolve the live workspace root used for worktree placement.
 *
 * The host's live working-directory resolver wins over every snapshot on `exec`; a stale
 * `session.header.cwd` must never outrank it after a worktree switch. Order: the injected
 * resolver (function or `{ get(session) }` service), then `getWorkspaceRoot(exec)`, then the
 * live fields on `exec` (`workingDirectory.get`, `cwd`, agent cwd, header cwd, session cwd).
 *
 * @param {object} exec Tool execution context supplied by the host.
 * @param {(exec: object) => (string | undefined | null)} [getWorkspaceRoot] Legacy workspace root lookup.
 * @param {((exec: object) => (string | undefined | null)) | { get?: (session: object) => (string | undefined | null) }} [resolveWorkingDirectory] Live cwd resolver injected by the plugin.
 * @returns {string | null} Trimmed non-empty absolute root, or null when no root is known.
 */
export function dispatchWorkspaceRoot(exec, getWorkspaceRoot, resolveWorkingDirectory) {
  let resolved
  try {
    resolved = typeof resolveWorkingDirectory === 'function'
      ? resolveWorkingDirectory(exec)
      : resolveWorkingDirectory?.get?.(exec?.agent?.session)
  } catch {
    // A broken live lookup falls back to the host's declared workspace root.
  }
  if (typeof resolved === 'string' && resolved.trim() !== '') return resolved.trim()
  let declared
  try {
    declared = getWorkspaceRoot?.(exec)
  } catch {
    // An unavailable legacy root falls back to the live fields on the execution context.
  }
  if (typeof declared === 'string' && declared.trim() !== '') return declared.trim()
  const live = resolveLiveCwd(exec)
  return typeof live === 'string' && live.trim() !== '' ? live.trim() : null
}

export function worktreeDetails(worktree) {
  return { id: worktree.id, branch: worktree.branch, path: worktree.worktreePath, execCwd: worktree.execCwd }
}

export function worktreePromptNote(worktree) {
  return `你在独立 Worktree（分支 ${worktree.branch}）中工作，仅修改声明的作用域；请勿自行合并主分支。\n主代理会用 worktree_manage 评审、合回或丢弃交付。`
}

export async function discardEmptyWorktree(worktrees, worktree, onCleanupFailed) {
  try {
    const result = await worktrees.discard(worktree.id, { force: true, lockChild: false })
    if (!result.ok) onCleanupFailed?.(worktreeFailure(result))
  } catch (error) {
    onCleanupFailed?.(error)
  }
}

function relocateWriteScope(entries, sourceCwd) {
  const normalized = normalizeScope(entries, sourceCwd)
  if (!normalized.ok) throw writeScopeFailure(normalized)
  if (normalized.outsideWorkspace.length > 0) {
    throw invalidWrite(`独立 Worktree 的写作用域必须在源 cwd 内：${normalized.outsideWorkspace.join('、')}。`)
  }
  return normalized.entries.map((entry) => {
    if (entry.kind === SCOPE_KIND.root) return ROOT_CLAIM
    const relative = path.relative(sourceCwd, entry.path) || '.'
    return entry.kind === SCOPE_KIND.dir ? `${relative}/` : relative
  })
}

/**
 * Reserve the write lease and resolve the effective cwd for one delegate item or shared batch.
 *
 * @param {object} options Dispatch inputs already validated by the caller.
 * @param {object} options.args Original tool arguments.
 * @param {object} options.exec Host execution context carrying cwd and signal snapshots.
 * @param {object} options.parent Calling root agent.
 * @param {object} options.leases Shared write-lease table.
 * @param {string} options.childId Lease owner id for this child or batch item.
 * @param {string} options.tool Tool name used in lease diagnostics.
 * @param {object} options.checked Result of `validateDispatchWrite`.
 * @param {object} [options.worktree] Prepared worktree whose checkout overrides the source cwd.
 * @param {((exec: object) => (string | undefined | null)) | { get?: (session: object) => (string | undefined | null) }} [options.resolveWorkingDirectory]
 *   Optional live working-directory lookup service or function, forwarded to cwd resolution
 *   and lease acquisition.
 * @returns {object} Prepared write state: lease, normalized entries, cwd, writeScope, readOnly and optional worktree.
 */
export function prepareDispatchWrite({
  args, exec, parent, leases, childId, tool, checked, worktree, resolveWorkingDirectory,
}) {
  const sourceCwd = dispatchCwd(args, exec, resolveWorkingDirectory)
  const cwd = worktree?.execCwd ?? sourceCwd
  const readOnly = checked.readOnly
  const writeScope = readOnly ? [] : worktree
    ? relocateWriteScope(checked.entries, sourceCwd)
    : typeof args.writeScope === 'string' ? [args.writeScope] : [...args.writeScope]
  const leaseArgs = worktree ? { ...args, cwd, writeScope } : args
  const held = readOnly ? null : claimWriteScope({
    args: leaseArgs, exec, parent, leases, childId, tool, resolveWorkingDirectory,
  })
  const entries = held === null ? [] : leases.get?.(held.leaseId)?.entries ?? normalizeScope(writeScope, cwd).entries
  return { lease: held, entries, cwd, writeScope, readOnly, ...(worktree && { worktree }) }
}

/** The delegate spec: the prompt carries the task and delivery answers the parent. */
export function buildActivation({
  args, parent, route, maxDepth, signal, worktree, teamTaskId, inheritContext = false, cwd, agentPreset,
}) {
  const effectivePreset = resolveEffectiveAgentPreset({ override: agentPreset })
  const inherited = inheritContext === true && effectivePreset === undefined
  const build = inherited ? buildForkActivation : buildSpawnActivation
  return build({
    cwd: cwd ?? worktree?.execCwd ?? args.cwd,
    prompt: languageNote(args.prompt) + (inherited ? FORK_CONTEXT_NOTICE : '') + args.prompt +
      (args.readOnly === true ? `\n\n${READ_ONLY_NOTICE}` : '') +
      (worktree ? `\n\n${worktreePromptNote(worktree)}` : '') +
      (teamTaskId === undefined ? '' : `\n\n${teamTaskPromptNote(teamTaskId)}`),
    label: args.description,
    parent,
    route,
    maxDepth,
    signal,
    ...(effectivePreset === undefined ? {} : { agentPreset: effectivePreset }),
    delivery: DELIVERY.delegate,
  })
}

/**
 * Build the `delegate` tool definition.
 *
 * @param {object} options Host adapters and feature flags for one plugin instance.
 * @param {((exec: object) => (string | undefined | null)) | { get?: (session: object) => (string | undefined | null) }} [options.resolveWorkingDirectory]
 *   Optional live working-directory lookup service or function; forwarded to cwd resolution,
 *   worktree creation and write-scope coordination, and preferred over stale session headers.
 * @param {(parent: object, effective: object | undefined) => ({ provider: string, model: string, reasoningEffort?: string } | undefined)} [options.resolveDefaultRoute]
 *   Optional host default-route resolver, used only when no explicit override or session
 *   worker route exists. Returning undefined means the child follows the parent model.
 * @param {object | (() => (object | undefined))} [options.llm] Host LLM service, or a getter
 *   returning it, used to pre-flight a non-empty route before any Worktree or lease exists.
 * @returns {object} The delegate tool definition.
 */
export function createDelegateTool({
  defineTool,
  subagents,
  config,
  onStarted,
  onHandoff,
  leases,
  worktrees,
  probeGitRepo = worktrees?.probeGitRepo,
  isWorktreeEnabled = () => true,
  resolveSessionConfig,
  resolveTurnAdmission,
  getWorkspaceRoot,
  listReusableChildren,
  onCleanupFailed,
  persistence,
  resolveWorkingDirectory,
  resolveDefaultRoute,
  llm,
}) {
  const globalReadOnly = () => configValue(config, 'readOnlyEnabled', true) === true
  const globalInheritContext = () => configValue(config, 'delegateInheritContextEnabled', false) === true
  const describeFor = (_, { delegateInheritContextEnabled = globalInheritContext() } = {}) =>
    (delegateInheritContextEnabled === true
      ? '只继承截至最近一个已结束轮次的历史，看不到当前派发轮次；写入权限与执行 cwd 由本次任务给定。'
      : '子代理看不到本会话。') +
    '立即返回子代理 ID 和宿主提供的 agentName，均可填 send_message.agent。'
  const descriptionOf = () => describeFor()

  // A provisional id lets the lease be registered before the host names the child: the
  // conflict has to be refused before `startActivation` (AC1). `rebind` moves the same
  // lease to the real child id once the host has created it.
  let pending = 0
  const nextPendingChildId = (parent) => {
    pending += 1
    return `pending:${String(parent?.id ?? 'parent')}:${String(pending)}`
  }

  const tool = defineTool({
    name: DELEGATE_TOOL,
    description: descriptionOf(),
    guidance: toolGuidanceFor(DELEGATE_TOOL),
    parameters: {
      cwd: {
        type: 'string',
      },
      ...dispatchWriteParameters(),
      description: {
        type: 'string',
        required: true,
        description: '展示用，3–5 词。',
      },
      prompt: {
        type: 'string',
        required: true,
        description: '完整任务说明：目标、本轮新信息、允许修改的文件、验收命令与兜底方案。',
      },
      team_task_id: TEAM_TASK_ID_PARAMETER,
      allowNewReason: { type: 'string', description: '说明无法复用的原因，不能为空。' },
      provider: { type: 'string' },
      model: { type: 'string' },
      reasoning_effort: { type: 'string' },
      agent_preset: { type: 'string', description: '独立预设用 spawn，不继承历史。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', const: 'activation' },
          subagentId: { type: 'string' },
          agentName: { type: 'string' },
          readOnly: { type: 'boolean' },
          worktree: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' }, branch: { type: 'string' }, path: { type: 'string' }, execCwd: { type: 'string' },
            },
          },
          details: { type: 'object', additionalProperties: true },
          writeScope: {
            type: 'object',
            additionalProperties: false,
            properties: {
              leaseId: { type: 'string' },
              scope: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已启动子代理 ${value.subagentId}` +
          (value.agentName ? `（send_message.agent: ${value.agentName}）` : '') + (value.worktree
          ? `\n独立 Worktree ${value.worktree.id}（${value.worktree.branch}）：${value.worktree.path}；执行目录 ${value.worktree.execCwd}。完成后请用 worktree_manage 评审。`
          : value.details?.isolationFallback ? `\n已降级为共享工作区：${value.details.isolationFallback.message}` : '') +
          `\n${HANDOFF_RECENCY_REMINDER}`,
      }],
    },
    // Workers are independent by contract, so several may be started in one message.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec?.agent
      const effective = resolveSessionConfig?.(parent)
      const admission = resolveTurnAdmission?.(parent)
      if (!(admission?.enabled ?? effective?.enabled ?? isDispatchEnabled(config))) throw new Error(disabledToolMessage(DELEGATE_TOOL))
      if (!parent) throw new Error('delegate requires a calling agent (exec.agent was undefined)')
      const checked = validateDispatchWrite(args, DELEGATE_TOOL, admission?.readOnlyEnabled ?? effective?.readOnlyEnabled ?? globalReadOnly())
      const isolation = validateDispatchIsolation(args)
      if (typeof args?.prompt !== 'string' || args.prompt.trim() === '') throw new Error('delegate requires a non-empty prompt')
      if (typeof args?.description !== 'string' || args.description.trim() === '') throw new Error('delegate requires a non-empty description')
      const teamTaskId = parseTeamTaskId(args.team_task_id, DELEGATE_TOOL)
      const allowNewReason = parseAllowNewReason(args.allowNewReason)
      const workspaceRoot = dispatchWorkspaceRoot(exec, getWorkspaceRoot, resolveWorkingDirectory)
      const sourceCwd = dispatchCwd(args, exec, resolveWorkingDirectory)
      // An explicit per-call override wins; otherwise the session route or the official
      // default resolved at call time applies from this delegation on.
      const override = readRouteOverride(args, DELEGATE_TOOL)
      const route = override ?? effective?.workerRoute ??
        resolveDefaultRoute?.(parent, effective)
      const routeSource = routeSourceOf(override, effective, config)
      const effectiveAgentPreset = resolveEffectiveAgentPreset({
        override: readAgentPresetOverride(args, DELEGATE_TOOL),
        defaultPreset: effective?.workerAgentPreset ?? workerAgentPresetFromConfig(config),
      })
      const requestedInheritContext = (effective?.delegateInheritContextEnabled ??
        configValue(config, 'delegateInheritContextEnabled', false)) === true
      const forkDowngradedToSpawn = requestedInheritContext && effectiveAgentPreset !== undefined
      const inheritContext = requestedInheritContext && !forkDowngradedToSpawn
      const forced = isolation.mode === 'worktree'
      const wantsTree = !checked.readOnly && (forced ||
        (isolation.mode === 'auto' && (effective?.worktreeIsolationEnabled ?? isWorktreeEnabled(parent))))
      const profile = {
        provider: route?.provider ?? null, model: route?.model ?? null,
        reasoningEffort: route?.reasoningEffort ?? null,
        agentPreset: effectiveAgentPreset ?? null, contextMode: inheritContext ? 'fork' : 'spawn',
        sourceCwd: normalizeSourceCwd(sourceCwd), isolation: wantsTree ? 'worktree' : 'shared',
        teamTaskId: teamTaskId ?? null,
      }
      const policy = effective?.childReusePolicy ?? configValue(config, 'childReusePolicy', 'adaptive')
      if (policy === 'strict' && allowNewReason === undefined && listReusableChildren) {
        if (wantsTree && !forced) {
          try {
            const probe = await probeGitRepo?.(sourceCwd)
            if (!worktrees || probe?.isGit === false || probe?.reason === 'unborn-head') profile.isolation = 'shared'
          } catch {
            // Unverified isolation cannot block a new launch. Creation still owns fallback handling.
            profile.isolation = null
          }
        }
        requireReuse(await listReusableChildren(parent, exec.signal, profile))
      }
      exec.signal.throwIfAborted()
      // Pre-flight a named route before creating a Worktree or claiming a lease, so an
      // unusable model is refused with zero dispatch resources committed.
      if (route !== undefined && llm !== undefined && llm !== null) {
        const llmService = typeof llm === 'function' ? llm() : llm
        const routeCheck = await validateRouteWithLlm(llmService, route, exec.signal)
        if (!routeCheck.ok) {
          throw new WriteScopeError(routeCheck.code,
            `delegate 路由校验失败（${route.provider}/${route.model}）：${routeCheck.message}`,
            { tool: DELEGATE_TOOL, route })
        }
      }
      const maxDepth = subagents.resolveMaxDepth(undefined)
      if (inheritContext) requireForkProvider(subagents, maxDepth)
      let worktree
      let isolationFallback
      if (wantsTree) {
        if (!worktrees && forced) throw worktreeFailure({ code: 'worktree-create-failed', message: '工作树管理器不可用。' })
        if (worktrees) {
          const created = await worktrees.create({
            sourceCwd, workspaceRoot,
            label: args.description, parentId: parent.id ?? null,
          })
          if (created.ok) worktree = created.worktree
          else if (forced) throw worktreeFailure(created)
          else if (!['not-git-repo', 'unborn-head'].includes(created.code)) {
            isolationFallback = { code: created.code, message: formatWorktreeError(created.code, created) }
          }
        }
      }
      let write
      let handedOff = false
      let childStarted = false
      try {
        // Claim the execution checkout before the host can run the child.
        write = prepareDispatchWrite({
          args, exec, parent, leases, childId: nextPendingChildId(parent), tool: DELEGATE_TOOL, checked,
          worktree, resolveWorkingDirectory,
        })
        if (allowNewReason !== undefined) write.allowNewReason = allowNewReason
        const held = write.lease
        const spec = buildActivation({
          args, parent, route, maxDepth, signal: exec.signal, worktree, teamTaskId, inheritContext,
          ...((inheritContext || (args.cwd !== undefined && !worktree)) ? { cwd: write.cwd } : {}),
          ...(effectiveAgentPreset === undefined ? {} : { agentPreset: effectiveAgentPreset }),
        })
        if (persistence) {
          await persistence.beforeLaunch(write)
          persistence.assertActive()
          exec.signal.throwIfAborted()
        }
        const started = await subagents.startActivation(spec)
        const childId = started?.childId
        if (typeof childId !== 'string' || childId === '') {
          throw new Error('delegate: startActivation returned no child id')
        }
        childStarted = true
        const agentName = typeof started.name === 'string' && started.name.trim() && started.name !== childId
          ? started.name : undefined
        if (worktree) {
          worktrees.rebindChild(worktree.id, childId)
          worktrees.bindChild?.(worktree.id, childId)
        }
        let scope = held?.scope
        // `rebind` attaches a writable dispatch to the real child, never a read-only one.
        if (held !== null && typeof leases.rebind === 'function') {
          const rebound = leases.rebind(held.leaseId, { childId })
          if (!rebound.ok) {
            throw new WriteScopeError(WRITE_SCOPE_TOOL_CODES.invalid, rebound.message)
          }
          if (Array.isArray(rebound.lease?.scope)) scope = rebound.lease.scope
        }
        // From here on the child owns the lease: `subagent/end` and `agent/disposed` release
        // it, because the child outlives this tool call.
        handedOff = true
        const dispatchProfile = { ...profile, isolation: worktree ? 'worktree' : 'shared' }
        const startedArgs = { ...args, dispatchProfile, activeRoute: route ?? null, routeSource }
        // Supervision is best-effort: a missing or broken callback must neither fail the
        // dispatch nor change what the main agent receives back.
        if (persistence) {
          await onStarted?.(parent, started, startedArgs, write, agentName)
        } else {
          try {
            const notified = onStarted?.(parent, started, startedArgs, write, agentName)
            notified?.catch?.(() => {})
          } catch {
            // Standalone supervision is best-effort; it does not own dispatch durability.
          }
        }
        const isolated = worktree && worktreeDetails(worktree)
        const details = {
          ...(isolated && { worktree: isolated }),
          ...(isolationFallback && { isolationFallback }),
          ...(effectiveAgentPreset !== undefined && { agentPreset: effectiveAgentPreset }),
          ...(forkDowngradedToSpawn && { forkDowngradedToSpawn: true }),
        }
        const value = {
          kind: 'activation',
          subagentId: childId,
          ...(agentName && { agentName }),
          ...(held === null ? { readOnly: true } : { writeScope: { leaseId: held.leaseId, scope: [...scope] } }),
          ...(isolated && { worktree: isolated }),
          ...(Object.keys(details).length > 0 && { details }),
        }
        onHandoff?.(exec, value)
        return value
      } catch (error) {
        // Error-channel enrichment only: a trusted structured host denial (for example rc.4
        // FS_SANDBOX_DENIED) names its target/host layer/guidance. Any other thrown value is
        // returned by identity unchanged; ordinary conversation is never touched.
        const targets = []
        const addTarget = (value) => {
          if (typeof value === 'string' && value.trim() !== '' && !targets.includes(value)) targets.push(value)
        }
        for (const list of [write?.lease?.scope, write?.entries]) {
          if (!Array.isArray(list)) continue
          for (const item of list) addTarget(typeof item === 'string' ? item : item?.path)
        }
        throw annotateDispatchError(error, { tool: DELEGATE_TOOL, cwd: write?.cwd ?? args?.cwd, paths: targets })
      } finally {
        if (!handedOff && !childStarted && !persistence?.isDisposing()) {
          releaseWriteScope(leases, write?.lease)
          if (worktree) await discardEmptyWorktree(worktrees, worktree, onCleanupFailed)
          if (persistence) await persistence.afterFailedLaunch({ ...write, worktree })
        } else if (!handedOff && !persistence) {
          releaseWriteScope(leases, write?.lease)
        }
      }
    },
  })
  // Direct consumers keep a readable default. Request-scoped definitions supply their
  // resolved list explicitly rather than changing the registered tool's description.
  Object.defineProperties(tool, {
    description: { enumerable: true, configurable: true, get: descriptionOf },
    describeFor: { value: describeFor },
  })
  return tool
}
