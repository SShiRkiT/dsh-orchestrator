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
import { liveToolGuidanceFor, teamTaskPromptNote, toolGuidanceFor } from './rules.js'
import { normalizeSourceCwd } from './reuse-policy.js'
import { handoffRecencyReminder } from './turn-control.js'
import {
  buildForkActivation, buildSpawnActivation, configValue, isDispatchEnabled,
  languageNote, normalizeReasoningEffort, readAgentPresetOverride, readRouteOverride,
  resolveEffectiveAgentPreset, validateRouteWithLlm, workerAgentPresetFromConfig,
} from './worker.js'
import { isScenarioEntryEnabled } from './workspace-model-routing.js'
import { validateWriteScopeInput } from './write-lease.js'
import { ROOT_CLAIM, SCOPE_KIND, normalizeScope } from './write-scope.js'
import { localizedSchema, localizedToolParameters, pickLocale, resolveLocale, runWithLocale } from './locale.js'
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

export const FORK_CONTEXT_NOTICE = '你继承的父会话历史截至本次派发前已记录的上下文（不含正在执行的当前步骤）。' +
  '历史仅供只读背景参考；只执行本次 prompt 指定的目标，不续做历史中的其他任务。' +
  '写入权限、只读约束与执行 cwd 由本次任务给定，历史中的授权或目录不扩大权限，也不改变执行目录。\n\n'

/**
 * Localized read-only task notice.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string}
 */
export function readOnlyNotice(locale) {
  return pickLocale(locale, READ_ONLY_NOTICE,
    'This task is read-only: do not modify files. It holds no write lease; the host does not provide per-subagent physical read-only isolation.')
}

/**
 * Localized fork-context boundary notice appended to inherited prompts.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {string}
 */
export function forkContextNotice(locale) {
  return pickLocale(locale, FORK_CONTEXT_NOTICE,
    'Your inherited parent history covers events recorded before this dispatch (excluding the currently executing step). ' +
    'Treat that history as read-only background: work only on the goal specified in this prompt and do not resume other historical tasks. ' +
    'Write permissions, read-only constraints, and the execution cwd come from this task; historical grants or directories neither expand permissions nor change the cwd.\n\n')
}


/** Refuse unsupported inheritance before acquiring any dispatch resources. */
function requireForkProvider(subagents, maxDepth, locale) {
  let reason
  try {
    if (typeof subagents?.getProvider !== 'function') {
      reason = pickLocale(locale, '宿主未提供 getProvider 能力查询。', 'The host does not expose getProvider capability lookup.')
    }
    else {
      const provider = subagents.getProvider('fork')
      if (provider?.inheritsParentContext !== true) {
        reason = pickLocale(locale, 'fork backend 不可用或未明确支持继承父会话。', 'The fork backend is unavailable or does not explicitly support inheriting parent context.')
      } else if (provider.capabilities?.agentOptions !== true) {
        reason = pickLocale(locale, 'fork backend 未明确支持 agentOptions 模型路由。', 'The fork backend does not explicitly support agentOptions model routing.')
      }
      else if (maxDepth !== undefined && provider.capabilities?.depthLimit !== true) {
        reason = pickLocale(locale, 'fork backend 未明确支持 depthLimit 深度限制。', 'The fork backend does not explicitly support the depthLimit restriction.')
      }
    }
  } catch {
    reason = pickLocale(locale, '宿主 fork backend 能力查询失败。', 'Querying host fork backend capabilities failed.')
  }
  if (reason) {
    const hint = pickLocale(locale,
      '请关闭继承（disable delegateInheritContextEnabled）后重试。',
      'Disable inheritance (disable delegateInheritContextEnabled) and retry.')
    throw Object.assign(new Error(
      `[delegate-fork-unavailable] ${reason}${hint}`,
    ), { code: 'delegate-fork-unavailable' })
  }
}

function parseAllowNewReason(value, locale) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw Object.assign(new Error(pickLocale(locale, 'allowNewReason 必须是非空字符串。', 'allowNewReason must be a non-empty string.')),
      { code: 'delegate-invalid-new-reason' })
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

function requireReuse(candidates, locale) {
  if (candidates.length === 0) return
  const names = candidates.map((row) => row.agentName).join(pickLocale(locale, '、', ', '))
  const message = pickLocale(locale,
    `[delegate-reuse-required] 严格模式发现兼容的闲置子代理：${names}。` +
      '请选择与任务相关的代理用 send_message 续跑；需改范围或只读模式时先用 delegate_status(edit)。' +
      '若任务无关或需要独立派发，传入非空 allowNewReason 说明原因后新建。',
    `[delegate-reuse-required] Strict mode found compatible idle subagents: ${names}. ` +
      'Reuse a task-related agent with send_message; use delegate_status(edit) first to change its scope or read-only mode. ' +
      'If the task is unrelated or needs an independent dispatch, pass a non-empty allowNewReason explaining why.')
  throw Object.assign(new Error(message), { code: 'delegate-reuse-required', details: { candidates } })
}

const buildTeamTaskIdParameter = (locale) => ({
  type: 'string',
  description: pickLocale(locale, '须填已有共享目标。', 'Existing shared goal id (required to link a shared goal).'),
})
export const TEAM_TASK_ID_PARAMETER = Object.freeze(buildTeamTaskIdParameter('zh'))

/**
 * Localized team_task_id parameter schema.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {{ type: string, description: string }}
 */
export function teamTaskIdParameter(locale) {
  return pickLocale(locale, TEAM_TASK_ID_PARAMETER, Object.freeze(buildTeamTaskIdParameter('en')))
}

export function parseTeamTaskId(value, tool, locale) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new Error(pickLocale(locale,
      `${tool}："team_task_id" 提供时必须为字符串。`,
      `${tool}: "team_task_id" must be a string when provided`))
  }
  return value.trim() || undefined
}

/**
 * Build write-scope parameters in the resolved locale.
 * @param {{ batch?: boolean, locale?: unknown }} [options]
 * @returns {object}
 */
export function dispatchWriteParameters({ batch = false, locale } = {}) {
  const loc = resolveLocale(locale)
  return {
    writeScope: {
      type: 'array',
      items: { type: 'string' },
      description: pickLocale(loc,
        '写任务必填至少一项，相对 cwd；目录以 / 或 /** 结尾。' + (batch ? 'shared 整批一租约，隔离时每项独立租用。' : ''),
        'Required for write tasks (at least one entry, relative to cwd); directories end with / or /**. ' +
          (batch ? 'With shared, the whole batch holds one lease; when isolated, each item leases independently.' : '')),
    },
    readOnly: { type: 'boolean', default: false },
    isolation: {
      type: 'string',
      enum: [...ISOLATION_MODES],
      description: pickLocale(loc,
        'auto 按设置，非 Git 共享；worktree 强制隔离，失败报错。',
        'auto follows settings and shares non-Git workspaces; worktree forces isolation and errors on failure.'),
    },
  }
}

const invalidWrite = (message) => new WriteScopeError(WRITE_SCOPE_TOOL_CODES.invalid, message)

export function validateDispatchWrite(args, tool, locale) {
  const { writeScope, readOnly } = args ?? {}
  if (readOnly !== undefined && typeof readOnly !== 'boolean') {
    throw invalidWrite(pickLocale(locale, 'readOnly 必须是布尔值。', 'readOnly must be a boolean.'))
  }
  // Preserve the established tool-level error for a missing declaration.
  if (readOnly !== true) requireWriteScope(args, tool, locale)
  const checked = validateWriteScopeInput({ writeScope, readOnly, locale })
  if (!checked.ok) throw writeScopeFailure(checked, locale)
  return checked
}

export function validateDispatchIsolation(args, locale) {
  const parsed = parseIsolation(args?.isolation, locale)
  if (!parsed.ok) throw new WriteScopeError(parsed.code, parsed.message)
  if (args?.readOnly === true && parsed.explicit && parsed.mode === 'worktree') {
    throw new WriteScopeError('isolation-invalid', pickLocale(locale,
      '只读任务不支持强制独立 Worktree：请省略 isolation 或使用 auto/shared。',
      'Read-only tasks do not support forced worktree isolation: omit isolation or use auto/shared.'))
  }
  return parsed
}

export const worktreeFailure = (result, locale) =>
  new WriteScopeError(result.code, formatWorktreeError(result.code, result, locale))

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

export function worktreePromptNote(worktree, locale) {
  return pickLocale(locale,
    `你在独立 Worktree（分支 ${worktree.branch}）中工作，仅修改声明的作用域；请勿自行合并主分支。\n主代理会用 worktree_manage 评审、合回或丢弃交付。`,
    `You are working in an isolated Worktree (branch ${worktree.branch}). Modify only your declared write scope and do not merge back to the main branch yourself.\nThe main agent will review, merge, or discard the worktree via worktree_manage.`)
}

export async function discardEmptyWorktree(worktrees, worktree, onCleanupFailed, locale) {
  try {
    const result = await worktrees.discard(worktree.id, { force: true, lockChild: false })
    if (!result.ok) onCleanupFailed?.(worktreeFailure(result, locale))
  } catch (error) {
    onCleanupFailed?.(error)
  }
}

function relocateWriteScope(entries, sourceCwd, locale) {
  const normalized = normalizeScope(entries, sourceCwd, locale)
  if (!normalized.ok) throw writeScopeFailure(normalized, locale)
  if (normalized.outsideWorkspace.length > 0) {
    throw invalidWrite(pickLocale(locale,
      `独立 Worktree 的写作用域必须在源 cwd 内：${normalized.outsideWorkspace.join('、')}。`,
      `Isolated Worktree writeScope must stay inside the source cwd: ${normalized.outsideWorkspace.join(', ')}.`))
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
  args, exec, parent, leases, childId, tool, checked, worktree, resolveWorkingDirectory, locale,
}) {
  const sourceCwd = dispatchCwd(args, exec, resolveWorkingDirectory)
  const cwd = worktree?.execCwd ?? sourceCwd
  const readOnly = checked.readOnly
  const writeScope = readOnly ? [] : worktree
    ? relocateWriteScope(checked.entries, sourceCwd, locale)
    : typeof args.writeScope === 'string' ? [args.writeScope] : [...args.writeScope]
  const leaseArgs = worktree ? { ...args, cwd, writeScope } : args
  const held = readOnly ? null : claimWriteScope({
    args: leaseArgs, exec, parent, leases, childId, tool, resolveWorkingDirectory, locale,
  })
  const entries = held === null ? [] : leases.get?.(held.leaseId)?.entries ?? normalizeScope(writeScope, cwd).entries
  return { lease: held, entries, cwd, writeScope, readOnly, ...(worktree && { worktree }) }
}

/** The delegate spec: the prompt carries the task and delivery answers the parent. */
export function buildActivation({
  args, parent, route, maxDepth, signal, worktree, teamTaskId, inheritContext = false, cwd, agentPreset, locale,
}) {
  const effectivePreset = resolveEffectiveAgentPreset({ override: agentPreset })
  const inherited = inheritContext === true && effectivePreset === undefined
  const build = inherited ? buildForkActivation : buildSpawnActivation
  const loc = resolveLocale(locale)
  return build({
    cwd: cwd ?? worktree?.execCwd ?? args.cwd,
    prompt: languageNote(args.prompt, loc) + (inherited ? forkContextNotice(loc) : '') + args.prompt +
      (args.readOnly === true ? `\n\n${readOnlyNotice(loc)}` : '') +
      (worktree ? `\n\n${worktreePromptNote(worktree, loc)}` : '') +
      (teamTaskId === undefined ? '' : `\n\n${teamTaskPromptNote(teamTaskId, loc)}`),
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
 * Build the frozen `delegate` parameter schema in the requested locale.
 * @type {(locale?: unknown) => Record<string, object>}
 */
export const delegateParameters = localizedSchema((locale) => ({
  cwd: {
    type: 'string',
  },
  ...dispatchWriteParameters({ locale }),
  description: {
    type: 'string',
    required: true,
    description: pickLocale(locale, '展示用，3–5 词。', 'Short display summary, 3–5 words.'),
  },
  prompt: {
    type: 'string',
    required: true,
    description: pickLocale(locale,
      '完整任务说明：目标、本轮新信息、允许修改的文件、验收命令与兜底方案。',
      'Self-contained task instructions: goal, new details from this turn, allowed files, verification command, and fallback plan.'),
  },
  team_task_id: teamTaskIdParameter(locale),
  allowNewReason: {
    type: 'string',
    description: pickLocale(locale, '说明无法复用原因，须非空。', 'Non-empty reason why an idle subagent cannot be reused.'),
  },
  provider: { type: 'string' },
  model: { type: 'string' },
  reasoning_effort: { type: 'string' },
  agent_preset: {
    type: 'string',
    description: pickLocale(locale, '独立预设用 spawn，无历史。', 'Independent preset uses spawn with no inherited history.'),
  },
}))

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
  compileParameters,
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
  getLocale,
}) {
  const globalInheritContext = () => configValue(config, 'delegateInheritContextEnabled', false) === true
  const describeFor = (_, { delegateInheritContextEnabled = globalInheritContext(), locale } = {}) => {
    const loc = resolveLocale(locale ?? getLocale)
    if (loc === 'en') {
      return (delegateInheritContextEnabled === true
        ? 'Inherits parent history recorded before dispatch (excluding the active step); write scope and cwd are set by this task. '
        : 'The subagent does not see this conversation. ') +
        'Immediately returns the subagent ID and host agentName; either can be passed to send_message.agent.'
    }
    return (delegateInheritContextEnabled === true
      ? '继承本次派发前已记录的父会话历史（不含正在执行的当前步骤）；写入权限与执行 cwd 由本次任务给定。'
      : '子代理看不到本会话。') +
      '立即返回子代理 ID 和宿主 agentName，均可填 send_message.agent。'
  }
  const descriptionOf = () => describeFor()
  const initialAuthor = delegateParameters(resolveLocale(getLocale))
  const renderMeta = new WeakMap()

  // A provisional id lets the lease be registered before the host names the child: the
  // conflict has to be refused before `startActivation` (AC1). `rebind` moves the same
  // lease to the real child id once the host has created it.
  let pending = 0
  const nextPendingChildId = (parent) => {
    pending += 1
    return `pending:${String(parent?.id ?? 'parent')}:${String(pending)}`
  }

  const liveGuidance = liveToolGuidanceFor(DELEGATE_TOOL, () => resolveLocale(typeof getLocale === 'function' ? getLocale() : getLocale))
  const tool = defineTool({
    name: DELEGATE_TOOL,
    description: descriptionOf(),
    guidance: liveGuidance,
    parameters: initialAuthor,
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
      render: (_args, value) => {
        const meta = renderMeta.get(value)
        const loc = meta?.locale ?? resolveLocale(getLocale)
        const collaborative = meta?.collaborative ?? (configValue(config, 'mainAgentCollaborationEnabled', false) === true)
        if (loc === 'en') {
          return [{
            type: 'text',
            text: `Started subagent ${value.subagentId}` +
              (value.agentName ? ` (send_message.agent: ${value.agentName})` : '') + (value.worktree
              ? `\nIsolated Worktree ${value.worktree.id} (${value.worktree.branch}): ${value.worktree.path}; execCwd ${value.worktree.execCwd}. Review via worktree_manage when done.`
              : value.details?.isolationFallback ? `\nFell back to shared workspace: ${value.details.isolationFallback.message}` : '') +
              `\n${handoffRecencyReminder(loc, { collaborative })}`,
          }]
        }
        return [{
          type: 'text',
          text: `已启动子代理 ${value.subagentId}` +
            (value.agentName ? `（send_message.agent: ${value.agentName}）` : '') + (value.worktree
            ? `\n独立 Worktree ${value.worktree.id}（${value.worktree.branch}）：${value.worktree.path}；执行目录 ${value.worktree.execCwd}。完成后请用 worktree_manage 评审。`
            : value.details?.isolationFallback ? `\n已降级为共享工作区：${value.details.isolationFallback.message}` : '') +
            `\n${handoffRecencyReminder(loc, { collaborative })}`,
        }]
      },
    },
    // Workers are independent by contract, so several may be started in one message.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec?.agent
      const loc = resolveLocale(typeof getLocale === 'function' ? getLocale(parent) : getLocale)
      return runWithLocale(loc, async () => {
      const effective = resolveSessionConfig?.(parent)
      const admission = resolveTurnAdmission?.(parent)
      if (!(admission?.enabled ?? effective?.enabled ?? isDispatchEnabled(config))) throw new Error(disabledToolMessage(DELEGATE_TOOL, loc))
      if (!parent) throw new Error(pickLocale(loc, 'delegate 需要调用代理（exec.agent 未定义）。', 'delegate requires a calling agent (exec.agent was undefined)'))
      const checked = validateDispatchWrite(args, DELEGATE_TOOL, loc)
      const isolation = validateDispatchIsolation(args, loc)
      if (typeof args?.prompt !== 'string' || args.prompt.trim() === '') throw new Error(pickLocale(loc, 'delegate 需要非空 prompt。', 'delegate requires a non-empty prompt'))
      if (typeof args?.description !== 'string' || args.description.trim() === '') throw new Error(pickLocale(loc, 'delegate 需要非空 description。', 'delegate requires a non-empty description'))
      const teamTaskId = parseTeamTaskId(args.team_task_id, DELEGATE_TOOL, loc)
      const allowNewReason = parseAllowNewReason(args.allowNewReason, loc)
      const workspaceRoot = dispatchWorkspaceRoot(exec, getWorkspaceRoot, resolveWorkingDirectory)
      const sourceCwd = dispatchCwd(args, exec, resolveWorkingDirectory)
      // An explicit per-call override wins; otherwise the session route or the official
      // default resolved at call time applies from this delegation on.
      const override = readRouteOverride(args, DELEGATE_TOOL, loc)
      const route = override ?? effective?.workerRoute ??
        resolveDefaultRoute?.(parent, effective)
      const routeSource = routeSourceOf(override, effective, config)
      const effectiveAgentPreset = resolveEffectiveAgentPreset({
        override: readAgentPresetOverride(args, DELEGATE_TOOL, loc),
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
        requireReuse(await listReusableChildren(parent, exec.signal, profile), loc)
      }
      exec.signal.throwIfAborted()
      // Pre-flight a named route before creating a Worktree or claiming a lease, so an
      // unusable model is refused with zero dispatch resources committed.
      if (route !== undefined && llm !== undefined && llm !== null) {
        const llmService = typeof llm === 'function' ? llm() : llm
        const routeCheck = await validateRouteWithLlm(llmService, route, exec.signal, loc)
        if (!routeCheck.ok) {
          throw new WriteScopeError(routeCheck.code,
            pickLocale(loc,
              `delegate 路由校验失败（${route.provider}/${route.model}）：${routeCheck.message}`,
              `delegate route validation failed (${route.provider}/${route.model}): ${routeCheck.message}`),
            { tool: DELEGATE_TOOL, route })
        }
      }
      const maxDepth = subagents.resolveMaxDepth(undefined)
      if (inheritContext) requireForkProvider(subagents, maxDepth, loc)
      let worktree
      let isolationFallback
      if (wantsTree) {
        if (!worktrees && forced) throw worktreeFailure({ code: 'worktree-create-failed', message: pickLocale(loc, '工作树管理器不可用。', 'Worktree manager is unavailable.') }, loc)
        if (worktrees) {
          const created = await worktrees.create({
            sourceCwd, workspaceRoot,
            label: args.description, parentId: parent.id ?? null,
          })
          if (created.ok) worktree = created.worktree
          else if (forced) throw worktreeFailure(created, loc)
          else if (!['not-git-repo', 'unborn-head'].includes(created.code)) {
            isolationFallback = { code: created.code, message: formatWorktreeError(created.code, created, loc) }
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
          worktree, resolveWorkingDirectory, locale: loc,
        })
        if (allowNewReason !== undefined) write.allowNewReason = allowNewReason
        const held = write.lease
        const spec = buildActivation({
          args, parent, route, maxDepth, signal: exec.signal, worktree, teamTaskId, inheritContext, locale: loc,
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
          throw new Error(pickLocale(loc, 'delegate：startActivation 未返回子代理 ID。', 'delegate: startActivation returned no child id'))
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
        const collaborative = (effective?.mainAgentCollaborationEnabled ??
          configValue(config, 'mainAgentCollaborationEnabled', false)) === true
        renderMeta.set(value, { locale: loc, collaborative })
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
          if (worktree) await discardEmptyWorktree(worktrees, worktree, onCleanupFailed, loc)
          if (persistence) await persistence.afterFailedLaunch({ ...write, worktree })
        } else if (!handedOff && !persistence) {
          releaseWriteScope(leases, write?.lease)
        }
      }
      })
    },
  })
  // Direct consumers keep a readable default. Request-scoped definitions supply their
  // resolved list explicitly rather than changing the registered tool's description.
  const selectToolParameters = localizedToolParameters({
    authorSchemaFor: delegateParameters,
    initialAuthor,
    initialCompiled: tool.parameters,
    compileParameters,
  })
  Object.defineProperties(tool, {
    description: { enumerable: true, configurable: true, get: descriptionOf },
    guidance: { value: liveGuidance, enumerable: true, configurable: true, writable: true },
    parameters: { enumerable: true, configurable: true, get: () => selectToolParameters(resolveLocale(getLocale)) },
    describeFor: { value: describeFor },
    parametersFor: { value: selectToolParameters },
    guidanceFor: { value: (locOverride) => toolGuidanceFor(DELEGATE_TOOL, resolveLocale(locOverride ?? getLocale)) },
  })
  return tool
}
