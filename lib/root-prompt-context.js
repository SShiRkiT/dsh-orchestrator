import { ROOT_RULES_SECTION, SCENARIO_ROUTING_SECTION, formatSubagentCapacityHint, readSubagentCapacity } from './api.js'
import { readOnlyNotice } from './delegate.js'
import { isEnglish, resolveLocale } from './locale.js'
import { mainAgentRule, sectionLifecycleNotices } from './rules.js'
import { formatScenarioRoutingPrompt } from './workspace-model-routing.js'
import { writeScopeNotice } from './write-scope-tool.js'

/**
 * Register the root agent's prompt rules, dynamic capacity, scenario routing, and the
 * delegated child's write-scope override through the entry's `own(...)` ownership helper.
 *
 * Named sections and legacy context-only hosts keep their exact names, orders, and fallback
 * branches. Every text callback resolves the live agent, config, writes, and timeline on call;
 * this function registers no effects, listeners, timers, or storage of its own.
 *
 * @param {object} options
 * @param {object} options.ctx Cordis context providing `systemPrompt` and `subagents`.
 * @param {(setup: () => unknown, label: string) => unknown} options.own Entry ownership helper preserving registration order.
 * @param {(subject: object) => boolean} options.dispatchEnabled Live dispatch-enabled predicate for the agent.
 * @param {(subject: object) => string[]} options.allowedToolsFor Live root whitelist resolver.
 * @param {object} options.sessionTools Live session-tools controller used to resolve the effective config.
 * @param {(subject: object) => object} [options.resolveSessionConfig] Config resolver for the prompt text; the entry passes its turn snapshot.
 * @param {Map<string, object>} options.writes Live in-memory write records, read only.
 * @param {object} options.timeline Live dispatch timeline used to check the attempt sequence.
 * @param {(agent: unknown) => boolean} options.isDelegatedChild Pure predicate distinguishing delegated children from roots.
 * @param {(subject: unknown) => 'zh' | 'en'} [options.localeFor] Live or turn-frozen locale resolver.
 * @returns {{ rootRuleContext: object }} The same host prompt context, for inline-surface detection.
 */
export function registerRootPromptContext({
  ctx, own, dispatchEnabled, allowedToolsFor, sessionTools,
  resolveSessionConfig = sessionTools.resolveSessionConfig,
  writes, timeline, isDelegatedChild, localeFor = () => resolveLocale(),
}) {
  const rootRuleContext = ctx.get?.('systemPrompt') ?? ctx.systemPrompt
  // O1: the root governance rule is a named system-prompt section. The scenario routing
  // table and the delegated-child write-scope override stay contexts: they are dynamic
  // per attempt or per turn and must not be committed as cacheable sections.
  const rootRulesText = ({ agent }) => {
    if (!agent || !dispatchEnabled(agent) || isDelegatedChild(agent)) return ''
    return mainAgentRule(allowedToolsFor(agent), { ...resolveSessionConfig(agent), locale: localeFor(agent) })
  }
  // Live capacity is an observation for the root's next dispatch, never part of the
  // cacheable root rules or a scoped tool declaration. Keep it in a dynamic context;
  // non-roots and disabled dispatch never poll the host capacity source.
  const rootCapacityText = ({ agent }) => {
    if (!agent || !dispatchEnabled(agent) || isDelegatedChild(agent)) return ''
    try {
      return formatSubagentCapacityHint(readSubagentCapacity(ctx.subagents, agent), localeFor(agent))
    } catch {
      return ''
    }
  }
  const scenarioRoutingText = ({ agent }) => {
    if (!agent || !dispatchEnabled(agent) || isDelegatedChild(agent)) return ''
    const effective = resolveSessionConfig(agent)
    return formatScenarioRoutingPrompt({
      enabled: effective.scenarioRoutingEnabled, entries: effective.scenarioRoutingEntries,
    }, localeFor(agent))
  }
  const childWriteScopeText = ({ agent }) => {
    if (!agent || !dispatchEnabled(agent) || !isDelegatedChild(agent)) return ''
    const record = writes.get(agent.id)
    const current = record && timeline.get(record.parentId, agent.id)
    if (!record?.attempt || !current || current.attemptSeq < 2) return ''
    const scope = record.attempt.lease?.scope
    const loc = localeFor(agent)
    const prefix = isEnglish(loc)
      ? 'This turn delegation configuration overrides write restrictions from earlier tasks.'
      : '本轮委派配置覆盖历史任务中的写入限制。'
    if (record.readOnly) {
      return `${prefix}\n${readOnlyNotice(loc)}`
    }
    return scope?.length ? `${prefix}\n${writeScopeNotice(scope, loc)}` : ''
  }
  if (typeof rootRuleContext?.section === 'function') {
    const sectionBase = rootRuleContext.getSectionOrder?.('TOOL_SUBAGENT')
    const sectionOrder = Number.isFinite(sectionBase) ? sectionBase : 2800
    const contextBase = rootRuleContext.getContextOrder?.('SUBAGENT_DELEGATION')
    const contextOrder = Number.isFinite(contextBase) ? contextBase : 120
    own(() => rootRuleContext.section({
      name: ROOT_RULES_SECTION,
      order: sectionOrder + 1,
      get replacement() { return sectionLifecycleNotices(localeFor()).rootRulesReplacement },
      get retirement() { return sectionLifecycleNotices(localeFor()).rootRulesRetirement },
      interpolate: false,
      text: rootRulesText,
    }), 'orchestrator: root rules section')
    if (typeof rootRuleContext.context === 'function') {
      own(() => rootRuleContext.context({
        name: 'orchestrator:child-write-scope-override',
        order: contextOrder,
        interpolate: false,
        text: childWriteScopeText,
      }), 'orchestrator: child write-scope override')
    }
  } else if (typeof rootRuleContext?.context === 'function') {
    // Lightweight hosts without named sections keep the original context names.
    own(() => rootRuleContext.context({
      name: 'orchestrator:root-dispatch-rule',
      order: rootRuleContext.getContextOrder?.('SUBAGENT_DELEGATION'),
      interpolate: false,
      text: rootRulesText,
    }), 'orchestrator: root dispatch rule')
    own(() => rootRuleContext.context({
      name: 'orchestrator:scenario-model-routing',
      order: rootRuleContext.getContextOrder?.('SUBAGENT_DELEGATION'),
      interpolate: false,
      text: scenarioRoutingText,
    }), 'orchestrator: scenario model routing')
  }
  if (typeof rootRuleContext?.context === 'function') {
    const contextBase = rootRuleContext.getContextOrder?.('SUBAGENT_DELEGATION')
    own(() => rootRuleContext.context({
      name: 'orchestrator:root-capacity',
      order: Number.isFinite(contextBase) ? contextBase + 1 : 121,
      interpolate: false,
      text: rootCapacityText,
    }), 'orchestrator: root capacity')
  }
  if (typeof rootRuleContext?.section === 'function' && typeof rootRuleContext?.context === 'function') {
    const contextBase = rootRuleContext.getContextOrder?.('SUBAGENT_DELEGATION')
    own(() => rootRuleContext.context({
      name: SCENARIO_ROUTING_SECTION,
      order: Number.isFinite(contextBase) ? contextBase + 2 : 122,
      interpolate: false,
      text: scenarioRoutingText,
    }), 'orchestrator: scenario model routing context')
  }

  return { rootRuleContext }
}
