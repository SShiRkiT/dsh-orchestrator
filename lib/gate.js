/**
 * The main-agent gate: the execution-time half of the whitelist. Dependency-free, so the
 * whole gate can be tested without the DSH runtime.
 *
 * The gate is whitelist-driven: only the tools named by the live Allowed Tools list stay
 * available to a main agent. The model-facing half lives in `lib/tool-surface.js`, which
 * filters legacy definitions or the registry shared by native and PTC roots.
 * This module is what makes the whitelist real when the model asks
 * anyway: `tools.guard` runs before a tool body and refuses every name the list leaves out,
 * including the scope-local tools `tools.restrict` cannot hide (the native `subagent`, every
 * `ops_*` tool) and calls nested inside `run_code`.
 *
 * Why no `tools.restrict` here any more: every restriction (and every dispose) announces
 * `tools/change`, and `dsh-ops` reacts to that event by clearing its official
 * `read`/`glob`/`grep` shadows and re-installing them from an async retry queue. A main
 * agent's ~30 restrictions therefore fanned out into a mask storm, and a request assembled
 * in the window saw a table that gained and lost three tools — rewriting the cached prompt
 * prefix twice. The surface wrapper is event-free, so the guard is all that is left.
 *
 * The gate follows the dispatch switch instead of the moment an agent was created: it is
 * installed for every top-level agent and reads `enabled()` on each call, so turning the
 * switch on in an already open conversation takes effect at once.
 *
 * Every name is allow-listed, the two delegation tools included: the panel offers the whole
 * catalog, only the checked names stay callable, and the guard refuses exactly what the
 * whitelist leaves out.
 *
 * `cua_run_code` has one private binding, `cua`, scoped to its live execution token.
 * `run_code` is the general PTC transport: it is the one
 * tool a main agent may call directly, and dropping it would take `tools.delegate` with it.
 * An explicitly allowed transport passes this whitelist check. Otherwise the guard scans
 * the program for direct host-runtime access. DSH handles the outer sandbox request,
 * and the guard checks each nested `tools.*` call under its actual name.
 */

import { DELEGATE_STATUS_TOOL_NAME, DELEGATE_TOOL, ORCHESTRATE_TOOL, disabledToolMessage } from './api.js'
import { isEnglish, resolveLocale } from './locale.js'
import { RUN_CODE_TOOL, runCodeRefusal } from './run-code-guard.js'

export { DELEGATE_TOOL }

export const DISPATCH_MODE_TOOLS = Object.freeze([
  DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME, 'worktree_manage',
])
const DISPATCH_MODE_TOOL_SET = new Set(DISPATCH_MODE_TOOLS)
export const isDispatchTool = (name) => DISPATCH_MODE_TOOL_SET.has(name)

/** Optional host task board. These names do not register tools or create a separate board. */
export const NATIVE_TEAM_TOOLS = Object.freeze([
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
])

/** Standard tools available to collaborating roots without a custom whitelist. */
export const COLLABORATION_TOOLS = Object.freeze([
  'read', 'glob', 'grep', 'write', 'edit', 'bash', 'pwsh', 'apply_patch',
])
const COLLABORATION_ALIASES = [
  'ops_inspect_local_file', 'ops_read_files', 'ops_glob', 'ops_grep',
  'ops_write_file', 'ops_edit_file', 'ops_bash', 'ops_pwsh', 'ops_apply_patch',
]
const NATIVE_TEAM_TOOL_SET = new Set(NATIVE_TEAM_TOOLS)

export const SUPERVISION_TODO_DENIAL = '[dsh-orchestrator] 当前为定时巡检回合，已禁止调用 todo_write。子代理仍在运行，请勿推进主任务清单状态；如需纠偏请直接通过调研或 send_message / interrupt_agent 等方式处理，无需干预请仅回复「巡检：正常」。任务进度请在子代理交付结算（subagent-settled）或正常用户回合再更新。'
export const SUPERVISION_NORMAL_DENIAL = '[dsh-orchestrator] 本回合已输出「巡检：正常」确认无需干预，已锁定后续工具调用，请立即结束本回合，勿再调用任何工具。'
const SUPERVISION_TODO_DENIAL_EN = '[dsh-orchestrator] todo_write is disabled during this supervision turn. Subagents are still running; do not advance the main task list. Intervene with read/research or send_message / interrupt_agent if needed, or reply "Supervision: OK" when no action is needed. Update task progress after subagent delivery (subagent-settled) or in a normal user turn.'
const SUPERVISION_NORMAL_DENIAL_EN = '[dsh-orchestrator] This supervision turn already declared "Supervision: OK" (no intervention needed), so further tool calls are locked. End this turn now without calling any more tools.'
const SUPERVISION_WHITELIST_DENIAL_ZH = 'orchestrator: 当前巡检回合未允许该工具（不在 allowedTools 中）。请使用已放行工具处理现有子代理，或回复「巡检：正常」并结束本回合。'
const SUPERVISION_WHITELIST_DENIAL_EN = 'orchestrator: The requested tool is not in allowedTools for the current supervision turn. Use currently allowed tools to handle existing workers, or reply "Supervision: OK" and end the turn.'

/** Localized supervision todo_write denial text. */
export const supervisionTodoDenial = (locale) => (isEnglish(locale) ? SUPERVISION_TODO_DENIAL_EN : SUPERVISION_TODO_DENIAL)
/** Localized post-normal-declaration tool lock text. */
export const supervisionNormalDenial = (locale) => (isEnglish(locale) ? SUPERVISION_NORMAL_DENIAL_EN : SUPERVISION_NORMAL_DENIAL)
/** Localized supervision whitelist refusal text. */
export const supervisionWhitelistDenial = (locale) => (isEnglish(locale) ? SUPERVISION_WHITELIST_DENIAL_EN : SUPERVISION_WHITELIST_DENIAL_ZH)

/** Bind supervision restrictions to one root agent and one exact turn. */
export function createSupervisionTurnState() {
  const turns = new Map()
  const isTurnActive = (agentId, turn) => turns.has(agentId) && turns.get(agentId).turn === turn
  return {
    bindTurn(agentId, turn) {
      turns.set(agentId, { turn, normalDeclared: false })
    },
    markNormalDeclared(agentId, turn) {
      if (isTurnActive(agentId, turn)) turns.get(agentId).normalDeclared = true
    },
    isTurnActive,
    hasActiveParent: (agentId) => turns.has(agentId),
    clearTurn(agentId, turn) {
      if (isTurnActive(agentId, turn)) turns.delete(agentId)
    },
    clearAgent: (agentId) => turns.delete(agentId),
    checkTool(agentId, currentTurn, toolName, { whitelistMiss = false, locale } = {}) {
      const record = turns.get(agentId)
      if (record === undefined) return undefined
      if (currentTurn !== undefined && record.turn !== currentTurn) {
        turns.delete(agentId)
        return undefined
      }
      if (toolName === 'todo_write') return supervisionTodoDenial(locale)
      if (record.normalDeclared) return supervisionNormalDenial(locale)
      if (whitelistMiss) return supervisionWhitelistDenial(locale)
      return undefined
    },
  }
}

/**
 * Whether an agent is a delegated child. Mirrors the host's `delegationDepthOf`
 * (`Math.max(header.delegationDepth ?? 0, options.subagentDepth ?? 0)`): the
 * persisted session header is the authoritative, monotonic record, and it is the
 * only depth that survives a cold resume. A resumed child is rebuilt from options
 * holding just provider/model/effort, with no `subagentDepth`, so reading the live
 * options alone would misclassify it as the main agent; the runtime value may only
 * deepen the depth, never lower it. A dirty value (negative, fractional, NaN, a
 * string) is treated as absent instead of throwing, because a throw inside the
 * `agent/created` hook would break the host's announce path. A GUI fork is a new
 * root session — it has a `parentSession` but a depth of zero — so it is still
 * gated as a main agent, which is why the test is depth-based, not origin-based.
 */
export function isDelegatedChild(agent) {
  const runtime = agent?.options?.subagentDepth
  const persisted = agent?.session?.header?.delegationDepth
  const floor = Number.isSafeInteger(persisted) && persisted > 0 ? persisted : 0
  const live = Number.isSafeInteger(runtime) && runtime > 0 ? runtime : 0
  return Math.max(floor, live) > 0
}

/** Non-empty strings only, in first-seen order. */
function cleanNames(names) {
  const seen = new Set()
  for (const name of names ?? []) {
    if (typeof name === 'string' && name !== '') seen.add(name)
  }
  return [...seen]
}

/**
 * The effective allow list, read live by the gate.
 *
 * A whitelist is driven only by what it names, so it never merges the shipped default
 * with the profile's value: a profile that spells out `allowedTools` replaces the schema
 * default instead of extending it. `undefined`/`null` means "not configured yet" and falls
 * back to `defaults`; an array — the empty array included — is used as given, so unchecking
 * every box in the panel disables every tool instead of resurrecting the default. Duplicates
 * and non-string entries are dropped.
 */
export function effectiveAllowed(configured, defaults = []) {
  const source = configured === undefined || configured === null ? defaults : configured
  return cleanNames(source)
}

/**
 * Resolve the strict main-agent whitelist. A configured whitelist replaces the
 * shipped defaults, `[]` included; an unconfigured whitelist uses `defaults`.
 * A known catalog restricts default Team names to the tools the host actually offers.
 */
export function resolveEffectiveAllowedTools(
  configured,
  { defaults = [], availableTools, mainAgentCollaborationEnabled = false } = {},
) {
  if (typeof configured !== 'string' && typeof configured?.[Symbol.iterator] === 'function') {
    return effectiveAllowed(configured)
  }

  const available = availableTools === undefined ? undefined : new Set(availableTools)
  const team = NATIVE_TEAM_TOOLS.filter((name) => available?.has(name) ?? true)
  const base = effectiveAllowed(undefined, defaults).filter((name) => !NATIVE_TEAM_TOOL_SET.has(name))
  const extra = mainAgentCollaborationEnabled === true
    ? [...COLLABORATION_TOOLS, ...COLLABORATION_ALIASES.filter((name) => available?.has(name))] : []
  return [...new Set([...base, ...extra, ...team])]
}

/**
 * The tools a whitelist leaves out: every catalog name that is neither allowed nor the
 * reserved `run_code` transport. Kept as a pure helper (the panel and older callers use it);
 * the model-facing filter itself is `installToolSurface` in `lib/tool-surface.js`.
 */
export function hiddenTools(catalog, allowed) {
  const allowedSet = new Set(cleanNames(allowed))
  const hidden = []
  const seen = new Set()
  for (const name of catalog ?? []) {
    if (typeof name !== 'string' || name === '') continue
    if (name === RUN_CODE_TOOL || allowedSet.has(name) || seen.has(name)) continue
    seen.add(name)
    hidden.push(name)
  }
  return hidden
}

/**
 * The refusal for one tool outside the whitelist. One home for the text, so a name check
 * and the `run_code` argument check can never drift into two slightly different messages.
 */
function refusalFor(tool, locale) {
  if (isEnglish(locale)) {
    const prefix = `orchestrator: "${tool}" is not available to the main agent.`
    return `${prefix} It is not in the current allowedTools whitelist; use an allowed tool or hand off work with the delegate or orchestrate tools.`
  }
  const prefix = `orchestrator: 主代理当前不可调用“${tool}”。`
  return `${prefix}该工具不在当前 allowedTools 白名单中，请使用白名单内工具，或通过 delegate / orchestrate 委派子代理执行。`
}

/**
 * Build a whitelist guard predicate for a fixed list. Kept separate from `installGate`,
 * which reads its list per call.
 *
 * An allowed name passes untouched, `run_code` included. For implicit `run_code`
 * admission, only direct host identifiers in the program are refused. DSH handles the
 * sandbox fields. The PTC executor sends each SDK call back through the guard with the
 * same agent, so the gate applies the live policy to the nested tool's own name.
 */
export function allowGuard(allowed, options) {
  const allowedSet = new Set(resolveEffectiveAllowedTools(allowed, options))
  return (exec) => {
    const tool = exec?.name
    if (typeof tool !== 'string' || tool === '') return undefined
    if (allowedSet.has(tool)) return undefined
    if (tool === 'cua' && allowedSet.has('cua_run_code') && options?.isCuaBinding?.(exec)) return undefined
    if (tool === RUN_CODE_TOOL) return runCodeRefusal(exec?.arguments, true, options?.locale)
    return refusalFor(tool, options?.locale)
  }
}

/**
 * Install a switch-aware, whitelist-driven guard on one top-level agent.
 *
 * `allowed` and `enabled()` are read live; `allowed` accepts a plain array or a getter.
 * Nothing is restricted: the model-facing half is the
 * registry wrapper in `lib/tool-surface.js`, and this guard is what refuses a
 * call the model makes anyway — a hallucinated name, a scope-local tool such as `subagent`,
 * or a `run_code` program that would reach the host. A guard failure is reported, not
 * thrown: a broken gate must not break agent creation.
 */
export function installGate({ agent, allowed, enabled = () => true, checkSupervision, locale }) {
  const liveAllowed = typeof allowed === 'function' ? allowed : () => allowed
  const liveLocale = typeof locale === 'function' ? locale : () => resolveLocale(locale)
  // DSH passes the immediate parent's symbol by identity, independent of model-supplied arguments.
  const cuaPrograms = new Set()
  const isCuaBinding = (exec) => exec.agent === agent && cuaPrograms.has(exec.parent?.token)
  let guardError
  let guardDispose
  try {
    guardDispose = agent.ctx.tools.guard((exec) => {
      const tool = exec?.name
      if (typeof tool !== 'string' || tool === '') return undefined
      const caller = exec?.agent ?? agent
      if (isDelegatedChild(caller)) return undefined
      const loc = resolveLocale(liveLocale(caller))
      const supervisionDenial = checkSupervision?.(caller, tool, { locale: loc })
      if (typeof supervisionDenial === 'string' && supervisionDenial !== '') return supervisionDenial
      if (!enabled(caller)) {
        if (isDispatchTool(tool)) {
          return disabledToolMessage(tool, loc)
        }
        return undefined
      }
      const guard = allowGuard(liveAllowed(caller), { isCuaBinding, locale: loc })
      const refusal = guard(exec)
      if (refusal === undefined) return undefined
      return checkSupervision?.(caller, tool, { whitelistMiss: true, locale: loc }) ?? refusal
    })
  } catch (error) {
    guardError = error instanceof Error ? error.message : String(error)
  }
  return {
    allowed: resolveEffectiveAllowedTools(liveAllowed(agent)),
    guardError,
    /** Scope a host-approved CUA program to its body, including asynchronous SDK calls.
     * @param {{agent: object, token: symbol}} exec Host execution, never the tool arguments.
     * @param {() => Promise<unknown>} next Remaining execution pipeline.
     * @returns {Promise<unknown>} Unmodified host result.
     */
    async runCuaProgram(exec, next) {
      const { token } = exec
      if (exec.agent !== agent || typeof token !== 'symbol') return next()
      cuaPrograms.add(token)
      try {
        return await next()
      } finally {
        cuaPrograms.delete(token)
      }
    },
    /** Unregister the guard. A second call is a no-op. */
    dispose: () => {
      cuaPrograms.clear()
      if (typeof guardDispose === 'function') guardDispose()
    },
  }
}
