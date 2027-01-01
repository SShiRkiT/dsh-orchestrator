import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { register } from 'node:module'
import test from 'node:test'

import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  createHostLocaleResolver,
  currentLocaleScope,
  isEnglish,
  localizedSchema,
  normalizeLocale,
  pickLocale,
  readSettingsLocalePreference,
  resolveLocale,
  runWithLocale,
} from '../lib/locale.js'
import {
  DELEGATE_STATUS_TOOL_NAME,
  DELEGATE_TOOL,
  ORCHESTRATE_TOOL,
  ROOT_RULES_SECTION,
  SCENARIO_ROUTING_SECTION,
  WORKTREE_MANAGE_TOOL,
  disabledToolMessage,
  formatSubagentCapacityHint,
} from '../lib/api.js'
import {
  dispatchRule,
  mainAgentRule,
  sectionLifecycleNotices,
  teamSharedGoalRule,
  teamTaskPromptNote,
  toolGuidanceFor,
} from '../lib/rules.js'
import {
  allowGuard,
  supervisionNormalDenial,
  supervisionTodoDenial,
  supervisionWhitelistDenial,
} from '../lib/gate.js'
import { runCodeRefusal } from '../lib/run-code-guard.js'
import { languageNote, readAgentPresetOverride, readRouteOverride } from '../lib/worker.js'
import {
  createDelegateTool,
  delegateParameters,
  forkContextNotice,
  readOnlyNotice,
  teamTaskIdParameter,
  worktreePromptNote,
} from '../lib/delegate.js'
import { createOrchestrateTool, describeOrchestrate, orchestrateParameters } from '../lib/orchestrate.js'
import { createDelegateStatusTool } from '../lib/delegate-status.js'
import { createWorktreeManageTool } from '../lib/worktree-manage.js'
import { assertObjectSchema, validateJsonSchemaValue } from '../lib/schema.js'
import { delegateStatusParameters, describeDelegateStatus } from '../lib/delegate-status.js'
import { describeWorktreeManage, reviewRoutingHint, worktreeManageParameters } from '../lib/worktree-manage.js'
import { archivedNotice } from '../lib/idle-archive.js'
import { switchNoticeText } from '../lib/switch-notice.js'
import { diffPromptPolicy, formatImmediateConfigNotice } from '../lib/immediate-config-notice.js'
import { appendHandoffReminder, handoffRecencyReminder } from '../lib/turn-control.js'
import { SUPERVISION_NORMAL_TEXT_EN, hasNormalDeclarationText, noticeHintFor } from '../lib/supervision-log.js'
import { composeNotice } from '../lib/supervision-progress.js'
import { fallbackPromptText, retryFailedNotice, retryPromptText, unavailableNotice } from '../lib/retry.js'
import { restartReconcileNoticeText } from '../lib/reconcile.js'
import { formatDispatchDiagnostic } from '../lib/dispatch-diagnostics.js'
import { describeScope, normalizeScope, parseWriteScope } from '../lib/write-scope.js'
import { createWriteLeases, describeConflicts, describeLease, validateWriteScopeInput } from '../lib/write-lease.js'
import { formatWorktreeError, parseIsolation, writeScopeNotice } from '../lib/write-scope-tool.js'
import { createReadIndex } from '../lib/read-index.js'
import { createTurnConfigFreeze } from '../lib/turn-config-freeze.js'

const HAN = /[\u4e00-\u9fff]/
const assertNoChinese = (text, label) => {
  assert.equal(typeof text, 'string', `${label}: expected string`)
  assert.ok(text.trim().length > 0, `${label}: expected non-empty string`)
  assert.equal(HAN.test(text), false, `${label}: unexpected Chinese characters in English output: ${text}`)
}
const assertHasChinese = (text, label) => {
  assert.equal(typeof text, 'string', `${label}: expected string`)
  assert.equal(HAN.test(text), true, `${label}: expected Chinese output: ${text}`)
}

test('locale.js normalization, resolution priority, async scope and memoized schema', () => {
  assert.deepEqual(SUPPORTED_LOCALES, ['zh', 'en'])
  assert.equal(DEFAULT_LOCALE, 'zh')
  assert.equal(normalizeLocale('zh-CN'), 'zh')
  assert.equal(normalizeLocale('ZH_TW'), 'zh')
  assert.equal(normalizeLocale('en-US'), 'en')
  assert.equal(normalizeLocale('fr-FR'), 'en')
  assert.equal(normalizeLocale('auto'), undefined)
  assert.equal(normalizeLocale('system'), undefined)
  assert.equal(normalizeLocale('  '), undefined)
  assert.equal(normalizeLocale(null), undefined)

  assert.equal(resolveLocale(), 'zh')
  assert.equal(resolveLocale('en-GB'), 'en')
  assert.equal(resolveLocale(() => 'en'), 'en')
  assert.equal(resolveLocale({ locale: 'en' }), 'en')
  assert.equal(isEnglish('en'), true)
  assert.equal(isEnglish('zh'), false)
  assert.equal(pickLocale('zh', '中', 'EN'), '中')
  assert.equal(pickLocale('en', '中', 'EN'), 'EN')

  assert.equal(currentLocaleScope(), undefined)
  const scoped = runWithLocale('en', () => ({
    ambient: currentLocaleScope(),
    resolved: resolveLocale(),
    picked: pickLocale(undefined, '中', 'EN'),
    nested: runWithLocale('zh', () => resolveLocale()),
  }))
  assert.deepEqual(scoped, { ambient: 'en', resolved: 'en', picked: 'EN', nested: 'zh' })
  assert.equal(currentLocaleScope(), undefined)

  let builds = 0
  const schemaFor = localizedSchema((loc) => {
    builds += 1
    return { type: 'object', description: loc === 'en' ? 'English' : '中文' }
  })
  assert.equal(builds, 2)
  assert.strictEqual(schemaFor('zh'), schemaFor('zh-CN'))
  assert.strictEqual(schemaFor('en'), schemaFor('en-US'))
  assert.notStrictEqual(schemaFor('zh'), schemaFor('en'))

  let pref = 'en'
  let browser = 'zh-CN'
  const ctx = {
    get(name) {
      if (name !== 'settings') return undefined
      return { describe: () => [{ ns: 'locale', value: { preference: pref } }] }
    },
  }
  assert.deepEqual(readSettingsLocalePreference(ctx), { hasSettings: true, preference: 'en' })
  const resolveHost = createHostLocaleResolver(ctx, () => browser)
  assert.equal(resolveHost(), 'en')
  pref = 'auto'
  assert.equal(resolveHost(), 'zh')
  browser = 'en-US'
  assert.equal(resolveHost(), 'en')
  pref = 'zh-Hans'
  assert.equal(resolveHost(), 'zh')
  const bareResolver = createHostLocaleResolver({}, () => undefined)
  assert.equal(bareResolver(), 'zh')
})

test('locale/*.json metadata manifests ship valid zh and en entries without Chinese in en', async () => {
  const zh = JSON.parse(await readFile(new URL('../locale/zh.json', import.meta.url), 'utf8'))
  const en = JSON.parse(await readFile(new URL('../locale/en.json', import.meta.url), 'utf8'))
  assertHasChinese(zh.meta.title, 'locale/zh.json title')
  assertHasChinese(zh.meta.description, 'locale/zh.json description')
  assert.equal(zh.meta.detail, 'README.zh.md')
  assertNoChinese(en.meta.title, 'locale/en.json title')
  assertNoChinese(en.meta.description, 'locale/en.json description')
  assert.equal(en.meta.detail, 'README.md')
})

test('Issue #16 regression: delegate languageNote and notices follow active locale instead of hardcoding Chinese', async () => {
  const zhNote = languageNote('Fix the build', 'zh')
  const enNote = languageNote('Fix the build', 'en')
  assertHasChinese(zhNote, 'languageNote(zh)')
  assert.match(zhNote, /用中文回复/)
  assertNoChinese(enNote, 'languageNote(en)')
  assert.match(enNote, /Reply in English/i)
  assertNoChinese(readOnlyNotice('en'), 'readOnlyNotice(en)')
  assertNoChinese(forkContextNotice('en'), 'forkContextNotice(en)')
  assertNoChinese(worktreePromptNote({ execCwd: '/tmp/wt', branch: 'dsh-wt/1' }, 'en'), 'worktreePromptNote(en)')

  let activeLocale = 'en'
  const captured = []
  const tool = createDelegateTool({
    defineTool: (def) => def,
    getLocale: () => activeLocale,
    config: { enabled: true },
    subagents: {
      resolveMaxDepth: () => 1,
      async startActivation(spec) {
        captured.push(spec.prompt.map((b) => b.text).join(''))
        return { childId: 'child-1', name: 'worker-1' }
      },
    },
  })
  const parent = { id: 'root-1', options: { cwd: '/tmp/repo' }, session: { id: 'root-1' } }
  const signal = new AbortController().signal
  await tool.execute({ prompt: 'Inspect logs', description: 'inspect logs', readOnly: true }, { agent: parent, signal })
  assert.equal(captured.length, 1)
  assertNoChinese(captured[0], 'delegate en prompt')
  assert.match(captured[0], /Reply in English/i)
  assert.match(captured[0], /read-only/i)

  activeLocale = 'zh'
  await tool.execute({ prompt: '检查日志', description: '检查日志', readOnly: true }, { agent: parent, signal })
  assert.equal(captured.length, 2)
  assertHasChinese(captured[1], 'delegate zh prompt')
  assert.match(captured[1], /用中文回复/)
})

test('all core modules render English cleanly with zero Chinese leakage and Chinese cleanly by default', async () => {
  const samples = [
    ['disabledToolMessage', disabledToolMessage(DELEGATE_TOOL, 'zh'), disabledToolMessage(DELEGATE_TOOL, 'en')],
    ['capacityHint', formatSubagentCapacityHint({ running: 1, limit: 4 }, 'zh'), formatSubagentCapacityHint({ running: 1, limit: 4 }, 'en')],
    ['dispatchRule', dispatchRule({ locale: 'zh' }), dispatchRule({ locale: 'en' })],
    ['mainAgentRule', mainAgentRule(['delegate', 'read'], { locale: 'zh' }), mainAgentRule(['delegate', 'read'], { locale: 'en' })],
    ['teamSharedGoalRule', teamSharedGoalRule('zh'), teamSharedGoalRule('en')],
    ['teamTaskPromptNote', teamTaskPromptNote('task-1', 'zh'), teamTaskPromptNote('task-1', 'en')],
    ['lifecycle.rootRulesReplacement', sectionLifecycleNotices('zh').rootRulesReplacement, sectionLifecycleNotices('en').rootRulesReplacement],
    ['lifecycle.rootRulesRetirement', sectionLifecycleNotices('zh').rootRulesRetirement, sectionLifecycleNotices('en').rootRulesRetirement],
    ['lifecycle.scenarioReplacement', sectionLifecycleNotices('zh').scenarioRoutingReplacement, sectionLifecycleNotices('en').scenarioRoutingReplacement],
    ['lifecycle.scenarioRetirement', sectionLifecycleNotices('zh').scenarioRoutingRetirement, sectionLifecycleNotices('en').scenarioRoutingRetirement],
    ['guidance.delegate', toolGuidanceFor(DELEGATE_TOOL, 'zh').text, toolGuidanceFor(DELEGATE_TOOL, 'en').text],
    ['guidance.orchestrate', toolGuidanceFor(ORCHESTRATE_TOOL, 'zh').text, toolGuidanceFor(ORCHESTRATE_TOOL, 'en').text],
    ['guidance.delegate_status', toolGuidanceFor(DELEGATE_STATUS_TOOL_NAME, 'zh').text, toolGuidanceFor(DELEGATE_STATUS_TOOL_NAME, 'en').text],
    ['guidance.worktree_manage', toolGuidanceFor(WORKTREE_MANAGE_TOOL, 'zh').text, toolGuidanceFor(WORKTREE_MANAGE_TOOL, 'en').text],
    ['gate.allowGuard', allowGuard(['delegate'], { locale: 'zh' })({ name: 'read', arguments: {} }), allowGuard(['delegate'], { locale: 'en' })({ name: 'read', arguments: {} })],
    ['gate.supervisionTodo', supervisionTodoDenial('zh'), supervisionTodoDenial('en')],
    ['gate.supervisionNormal', supervisionNormalDenial('zh'), supervisionNormalDenial('en')],
    ['gate.supervisionWhitelist', supervisionWhitelistDenial('zh'), supervisionWhitelistDenial('en')],
    ['runCodeRefusal', runCodeRefusal({ code: 'import("fs")' }, true, 'zh'), runCodeRefusal({ code: 'import("fs")' }, true, 'en')],
    ['delegateParams', JSON.stringify(delegateParameters('zh')), JSON.stringify(delegateParameters('en'))],
    ['teamTaskIdParam', JSON.stringify(teamTaskIdParameter('zh')), JSON.stringify(teamTaskIdParameter('en'))],
    ['orchestrateDesc', describeOrchestrate([], { locale: 'zh' }), describeOrchestrate([], { locale: 'en' })],
    ['orchestrateParams', JSON.stringify(orchestrateParameters('zh')), JSON.stringify(orchestrateParameters('en'))],
    ['delegateStatusDesc', describeDelegateStatus({ locale: 'zh' }), describeDelegateStatus({ locale: 'en' })],
    ['delegateStatusParams', JSON.stringify(delegateStatusParameters('zh')), JSON.stringify(delegateStatusParameters('en'))],
    ['worktreeManageDesc', describeWorktreeManage({ locale: 'zh' }), describeWorktreeManage({ locale: 'en' })],
    ['worktreeManageParams', JSON.stringify(worktreeManageParameters('zh')), JSON.stringify(worktreeManageParameters('en'))],
    ['reviewRoutingHint', reviewRoutingHint('zh'), reviewRoutingHint('en')],
    ['archivedNotice', archivedNotice('zh'), archivedNotice('en')],
    ['switchNotice(on)', switchNoticeText(true, 'zh'), switchNoticeText(true, 'en')],
    ['switchNotice(off)', switchNoticeText(false, 'zh'), switchNoticeText(false, 'en')],
    ['handoffReminder', handoffRecencyReminder('zh'), handoffRecencyReminder('en')],
    ['handoffReminderCollab', handoffRecencyReminder('zh', { collaborative: true }), handoffRecencyReminder('en', { collaborative: true })],
    ['supervisionHint', noticeHintFor('zh').join('\n'), noticeHintFor('en').join('\n')],
    ['supervisionHintCollab', noticeHintFor('zh', { collaborative: true }).join('\n'), noticeHintFor('en', { collaborative: true }).join('\n')],
    ['retryPrompt', retryPromptText('c1', 1, 'zh'), retryPromptText('c1', 1, 'en')],
    ['fallbackPrompt', fallbackPromptText('c1', { provider: 'p', model: 'm' }, 1, 'zh'), fallbackPromptText('c1', { provider: 'p', model: 'm' }, 1, 'en')],
    ['unavailableNotice', unavailableNotice('c1', 3, 60_000, { locale: 'zh' }), unavailableNotice('c1', 3, 60_000, { locale: 'en' })],
    ['retryFailedNotice', retryFailedNotice('c1', 'network', 'zh'), retryFailedNotice('c1', 'network', 'en')],
    ['restartReconcileNotice', restartReconcileNoticeText({ counts: { interruptedChildren: 1, openWorktrees: 1 } }, 'zh'), restartReconcileNoticeText({ counts: { interruptedChildren: 1, openWorktrees: 1 } }, 'en')],
    ['dispatchDiagnostic', formatDispatchDiagnostic({ code: 'FS_SANDBOX_DENIED', paths: ['/a'], hostLayer: 'fs', mode: 'workspace-write', guidance: 'check path' }, 'zh'), formatDispatchDiagnostic({ code: 'FS_SANDBOX_DENIED', paths: ['/a'], hostLayer: 'fs', mode: 'workspace-write', guidance: 'check path' }, 'en')],
    ['writeScope.parse', parseWriteScope([], 'zh').message, parseWriteScope([], 'en').message],
    ['writeScope.normalize', normalizeScope([''], '/repo', 'zh').message, normalizeScope([''], '/repo', 'en').message],
    ['writeScope.describe', describeScope([], 'zh'), describeScope([], 'en')],
    ['writeLease.validate', validateWriteScopeInput({ readOnly: true, writeScope: ['a.js'], locale: 'zh' }).message, validateWriteScopeInput({ readOnly: true, writeScope: ['a.js'], locale: 'en' }).message],
    ['writeLease.describe', describeLease({ owner: 'c1', scope: ['a.js'] }, 'zh'), describeLease({ owner: 'c1', scope: ['a.js'] }, 'en')],
    ['writeLease.conflicts', describeConflicts([{ requested: 'a.js', held: 'a.js', owner: 'c1' }], { locale: 'zh' }), describeConflicts([{ requested: 'a.js', held: 'a.js', owner: 'c1' }], { locale: 'en' })],
    ['writeScopeTool.error', formatWorktreeError('worktree-child-locked', undefined, 'zh'), formatWorktreeError('worktree-child-locked', undefined, 'en')],
    ['writeScopeTool.isolation', parseIsolation('bogus', 'zh').message, parseIsolation('bogus', 'en').message],
    ['writeScopeTool.notice', writeScopeNotice(['src/a.js'], 'zh'), writeScopeNotice(['src/a.js'], 'en')],
  ]

  for (const [label, zhText, enText] of samples) {
    assertHasChinese(zhText, `${label} [zh]`)
    assertNoChinese(enText, `${label} [en]`)
    assert.notEqual(zhText, enText, `${label}: zh and en must differ`)
  }

  assert.equal(hasNormalDeclarationText({ content: [{ type: 'text', text: '巡检：正常' }] }), true)
  assert.equal(hasNormalDeclarationText({ content: [{ type: 'text', text: 'Supervision: OK' }] }), true)
  assertNoChinese(SUPERVISION_NORMAL_TEXT_EN, 'SUPERVISION_NORMAL_TEXT_EN')

  const supRow = [{ childId: 'c1', name: 'audit', startedAt: 10_000, summary: { status: 'active', lastTool: 'read', toolCalls: 3, elapsedMs: 10_000 } }]
  const supZh = composeNotice(supRow, { now: 20_000, index: 1, max: 3, locale: 'zh' })
  const supEn = composeNotice(supRow, { now: 20_000, index: 1, max: 3, locale: 'en' })
  assertHasChinese(supZh, 'composeNotice(zh)')
  assertNoChinese(supEn, 'composeNotice(en)')

  const beforePolicy = { enabled: true, mainAgentCollaborationEnabled: false, childReusePolicy: 'adaptive', delegateInheritContextEnabled: false, canInheritContext: false, worktreeIsolationEnabled: true, deleteWorktreeAfterMerge: false, allowedTools: ['delegate'], scenarioRoutingEnabled: false, scenarioRoutingEntries: [] }
  const afterPolicy = { enabled: true, mainAgentCollaborationEnabled: true, childReusePolicy: 'strict', delegateInheritContextEnabled: true, canInheritContext: true, worktreeIsolationEnabled: true, deleteWorktreeAfterMerge: false, allowedTools: ['delegate', 'read'], scenarioRoutingEnabled: false, scenarioRoutingEntries: [] }
  const changesZh = diffPromptPolicy(beforePolicy, afterPolicy, 'zh')
  const changesEn = diffPromptPolicy(beforePolicy, afterPolicy, 'en')
  assertHasChinese(formatImmediateConfigNotice(changesZh, afterPolicy, 'zh'), 'formatImmediateConfigNotice(zh)')
  assertNoChinese(formatImmediateConfigNotice(changesEn, afterPolicy, 'en'), 'formatImmediateConfigNotice(en)')

  const enReceipt = appendHandoffReminder({ isError: false, content: 'delivered' }, { locale: 'en' })
  assertNoChinese(enReceipt.content, 'appendHandoffReminder(en)')
  assert.match(enReceipt.content, /delegate_status/)

  assert.throws(() => readRouteOverride({ provider: 'p' }, 'delegate', 'en'), (err) => {
    assertNoChinese(err.message, 'readRouteOverride(en)')
    return /provider.*model/i.test(err.message)
  })
  assert.throws(() => readAgentPresetOverride({ agent_preset: 123 }, 'delegate', 'en'), (err) => {
    assertNoChinese(err.message, 'readAgentPresetOverride(en)')
    return /agent_preset/i.test(err.message)
  })
  assert.throws(() => assertObjectSchema({ type: 'string' }, 'schema', 'en'), (err) => {
    assertNoChinese(err.message, 'assertObjectSchema(en)')
    return /object/i.test(err.message)
  })
  const violationsEn = validateJsonSchemaValue({ type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] }, { n: 'bad' }, 'value', 'en')
  assert.ok(violationsEn.length > 0)
  for (const v of violationsEn) assertNoChinese(v, 'validateJsonSchemaValue(en)')

  const leasesEn = createWriteLeases({ locale: 'en' })
  const firstLease = leasesEn.acquire({ childId: 'c1', parentId: 'root-1', scope: ['a.js'], cwd: process.cwd() })
  assert.equal(firstLease.ok, true)
  const conflictLease = leasesEn.acquire({ childId: 'c2', parentId: 'root-1', scope: ['a.js'], cwd: process.cwd() })
  assert.equal(conflictLease.ok, false)
  assertNoChinese(conflictLease.message, 'writeLeases conflict(en)')

  const c1 = { id: 'c1', session: { header: { delegationDepth: 1, parentSession: 'root-1' } } }
  const c2 = { id: 'c2', session: { header: { delegationDepth: 1, parentSession: 'root-1' } } }
  const readIndexEn = createReadIndex({
    enabledFor: () => true,
    rootIdOf: () => 'root-1',
    nameOf: (agent) => agent.id,
    getAgent: (id) => (id === 'c1' ? c1 : id === 'c2' ? c2 : undefined),
    listAgents: () => [c1, c2],
    locale: 'en',
  })
  await readIndexEn.observe(
    { callId: 'call-1', name: 'read', agent: c1, arguments: { file_path: 'src/a.js' } },
    { value: { path: 'src/a.js', lines: [{ number: 1 }, { number: 5 }] } },
  )
  const consult = readIndexEn.prepare(
    c2,
    [{ source: { kind: 'agent-message', form: 'relay', senderSessionId: 'c1' }, content: [{ type: 'text', text: 'banner' }, { type: 'text', text: 'what did you read?' }] }],
  )
  assertNoChinese(consult.text, 'readIndex peer consult(en)')
  assert.match(consult.text, /\[Peer Read-Only Consult Reply\]/)
})

test('turn-config-freeze freezes locale mid-turn in Mode C and refreshes live in Mode A', () => {
  let liveLocale = 'zh'
  let immediate = false
  const freeze = createTurnConfigFreeze({
    resolve: () => ({ enabled: true, immediateConfigApply: immediate }),
    allowed: () => ['delegate'],
    readDispatchEnabled: () => true,
    readLocale: () => liveLocale,
    isImmediate: () => immediate,
  })
  const root = { id: 'root-freeze' }
  assert.equal(freeze.localeFor(root), 'zh')
  freeze.begin(root)
  liveLocale = 'en'
  assert.equal(freeze.localeFor(root), 'zh', 'Mode C freezes locale for the active turn')
  freeze.end(root)
  assert.equal(freeze.localeFor(root), 'en', 'after turn/end, locale updates to live value')

  immediate = true
  freeze.begin(root)
  liveLocale = 'zh'
  assert.equal(freeze.localeFor(root), 'zh', 'Mode A reads live locale mid-turn')
  freeze.end(root)
})

test('full plugin apply() switches prompts, tool schemas, guidance, gates and setClientLocale live between zh and en', async () => {
  const stubs = {
    '@deepseek-ai/schemastery': [
      'const chain = () => new Proxy(function () {}, {',
      '  get(_t, prop) {',
      '    if (prop === "then") return undefined',
      '    return () => chain()',
      '  },',
      '  apply() { return chain() },',
      '})',
      'export default chain()',
    ].join('\n'),
    '@deepseek-ai/dsh-tools': 'export const defineTool = (definition) => definition',
  }
  const loaderSource = `
    const stubs = ${JSON.stringify(stubs)}
    export async function resolve(specifier, context, nextResolve) {
      if (Object.hasOwn(stubs, specifier)) {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]) }
      }
      return nextResolve(specifier, context)
    }
  `
  register(`data:text/javascript,${encodeURIComponent(loaderSource)}`)
  const mod = await import(`../lib/index.js?locale-e2e=${Date.now()}`)

  let hostPref = 'auto'
  const services = new Map()
  const sections = []
  const contexts = []
  const listeners = new Map()
  const rawTools = []
  const surfaceFilters = []
  const toolsService = {
    register(def) { rawTools.push(def); return () => {} },
    filter(fn) { surfaceFilters.push(fn); return () => {} },
    getAll(agent) {
      return surfaceFilters.reduce((list, fn) => fn(list, agent), [...rawTools])
    },
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    tools: toolsService,
    systemPrompt: {
      section(def) { sections.push(def); return () => {} },
      context(def) { contexts.push(def); return () => {} },
    },
    get(name) {
      if (name === 'settings') {
        return { describe: () => [{ ns: 'locale', value: { preference: hostPref } }] }
      }
      if (name === 'typert') return { register: () => () => {} }
      return services.get(name)
    },
    provide(name, svc) { services.set(name, svc); return () => services.delete(name) },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => {}
    },
    effect(setup) { return setup() },
  }
  mod.apply(ctx, { enabled: true })

  const remote = services.get('orchestratorSession')
  assert.ok(remote && typeof remote.setClientLocale === 'function')

  const root = {
    id: 'root-e2e',
    options: { cwd: process.cwd() },
    session: { id: 'root-e2e', header: {} },
    ctx: {
      tools: {
        guards: [],
        guard(fn) { this.guards.push(fn); return () => {} },
      },
    },
  }
  for (const h of listeners.get('agent/created') ?? []) await h({ agent: root })

  // Browser locale fallback when host preference is auto
  const syncedEn = await remote.setClientLocale('en-US')
  assert.deepEqual(syncedEn, { locale: 'en' })

  const rulesSection = sections.find((s) => s.name === ROOT_RULES_SECTION)
  assert.ok(rulesSection)
  assertNoChinese(rulesSection.text({ agent: root }), 'e2e root-rules [en]')
  assertNoChinese(rulesSection.replacement, 'e2e root-rules.replacement [en]')
  assertNoChinese(rulesSection.retirement, 'e2e root-rules.retirement [en]')

  const enDecls = toolsService.getAll(root)
  for (const name of [DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL]) {
    const t = enDecls.find((d) => d.name === name)
    assert.ok(t, `expected ${name} in tool surface`)
    assertNoChinese(t.description, `e2e ${name}.description [en]`)
    assertNoChinese(JSON.stringify(t.parameters), `e2e ${name}.parameters [en]`)
    assertNoChinese(t.guidance.text, `e2e ${name}.guidance.text [en]`)
  }

  assert.ok(root.ctx.tools.guards.length >= 1, 'expected installed gate guard')
  const enDenial = root.ctx.tools.guards[0]({ name: 'read', arguments: {}, agent: root })
  assertNoChinese(enDenial, 'e2e gate denial [en]')

  const setHostPref = (next) => {
    hostPref = next
    for (const h of listeners.get('settings/document-updated') ?? []) h('locale', 1)
  }

  // Host settings preference overrides browser locale live via settings/document-updated
  setHostPref('zh-CN')
  assertHasChinese(rulesSection.text({ agent: root }), 'e2e root-rules [zh]')
  assertHasChinese(rulesSection.replacement, 'e2e root-rules.replacement [zh]')
  const zhDecls = toolsService.getAll(root)
  for (const name of [DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL]) {
    const t = zhDecls.find((d) => d.name === name)
    assertHasChinese(t.description, `e2e ${name}.description [zh]`)
    assertHasChinese(t.guidance.text, `e2e ${name}.guidance.text [zh]`)
  }
  const zhDenial = root.ctx.tools.guards[0]({ name: 'read', arguments: {}, agent: root })
  assertHasChinese(zhDenial, 'e2e gate denial [zh]')

  // Invalid setClientLocale payload returns structured INVALID_ARGUMENT failure
  const badLocale = await remote.setClientLocale('   ')
  assert.equal(badLocale.ok, false)
  assert.equal(badLocale.error.code, 'INVALID_ARGUMENT')

  // Simulate DSH ToolsService.register: it captured `const captured = tool.guidance` once at register time.
  // Now that the host locale is zh, verify captured guidance is Chinese; flip host locale to en and
  // re-evaluate that SAME captured reference without re-registering tools.
  const capturedGuidance = new Map(rawTools.map((tool) => [tool.name, tool.guidance]))
  for (const name of [DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL]) {
    const captured = capturedGuidance.get(name)
    assert.ok(captured, `registered ${name} with guidance`)
    assert.equal(typeof captured.text, 'string')
    assertHasChinese(captured.text, `captured ${name}.guidance.text [zh after registration]`)
    assert.strictEqual(captured, capturedGuidance.get(name))
  }
  setHostPref('en-US')
  for (const name of [DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL]) {
    const captured = capturedGuidance.get(name)
    assertNoChinese(captured.text, `captured ${name}.guidance.text [en live switch]`)
    assertNoChinese(captured.retirement, `captured ${name}.guidance.retirement [en live switch]`)
    assert.equal(captured.text, toolGuidanceFor(name, 'en').text)
    assert.equal(captured.section, `tool:${name}`)
  }
  setHostPref('zh-CN')
  for (const name of [DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL]) {
    assertHasChinese(capturedGuidance.get(name).text, `captured ${name}.guidance.text [zh restored]`)
  }
})

test('DSH guidanceText simulation: captured tool.guidance reference stays live across zh -> en -> zh for all 4 tool builders', () => {
  let liveHostLocale = 'zh'
  const getLocale = () => liveHostLocale
  const fakeResults = { open() {}, begin() {}, record() {}, finish() {} }
  const builders = [
    () => createDelegateTool({ defineTool: (d) => d, getLocale, subagents: {}, config: {} }),
    () => createOrchestrateTool({ defineTool: (d) => d, getLocale, results: fakeResults, config: {} }),
    () => createDelegateStatusTool({ defineTool: (d) => d, getLocale, timeline: {} }),
    () => createWorktreeManageTool({ defineTool: (d) => d, getLocale }),
  ]
  const captured = new Map()
  for (const build of builders) {
    const tool = build()
    assert.strictEqual(tool.guidance, tool.guidance, `${tool.name} guidance reference is stable`)
    assert.ok(Object.isFrozen(tool.guidance))
    captured.set(tool.name, tool.guidance) // captured ONCE at registration time
  }
  const guidanceText = (g) => (typeof g.text === 'string' ? g.text : g.text([g.section.slice('tool:'.length)]))
  for (const name of [DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL]) {
    assertHasChinese(guidanceText(captured.get(name)), `${name} [zh startup]`)
  }
  liveHostLocale = 'en'
  for (const name of [DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL]) {
    const text = guidanceText(captured.get(name))
    assertNoChinese(text, `${name} [en after startup locale switch]`)
    assertNoChinese(captured.get(name).retirement, `${name} retirement [en]`)
    assert.equal(text, toolGuidanceFor(name, 'en').text)
  }
  liveHostLocale = 'zh'
  for (const name of [DELEGATE_TOOL, ORCHESTRATE_TOOL, DELEGATE_STATUS_TOOL_NAME, WORKTREE_MANAGE_TOOL]) {
    assertHasChinese(guidanceText(captured.get(name)), `${name} [zh restored]`)
  }
})

test('createHostLocaleResolver caches settings.describe() and invalidates on locale / config-reload events (Issue #18)', () => {
  let pref = 'en-US'
  let describeCalls = 0
  const listeners = new Map()
  const emit = (event, ...args) => {
    for (const h of [...(listeners.get(event) ?? [])]) h(...args)
  }
  const ctx = {
    get(name) {
      if (name !== 'settings') return undefined
      return {
        describe() {
          describeCalls++
          // DSH settings.describe() can synchronously emit settings/document-updated on revision change;
          // self-emitted events during a read must not defeat the cache.
          emit('settings/document-updated', 'locale', describeCalls)
          return [{ ns: 'locale', value: { preference: pref } }]
        },
      }
    },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(handler)
      return () => listeners.get(event)?.delete(handler)
    },
  }

  const resolve = createHostLocaleResolver(ctx, () => 'zh')
  for (let i = 0; i < 200; i++) assert.equal(resolve(), 'en')
  assert.equal(describeCalls, 1, 'repeated reads hit in-memory cache without re-invoking settings.describe()')

  // Unrelated namespace update must not invalidate the locale cache
  pref = 'zh-CN'
  emit('settings/document-updated', 'model', 2)
  assert.equal(resolve(), 'en')
  assert.equal(describeCalls, 1)

  // Locale namespace update invalidates cache and picks up the new preference
  emit('settings/document-updated', 'locale', 3)
  assert.equal(resolve(), 'zh')
  assert.equal(describeCalls, 2)
  assert.equal(resolve(), 'zh')
  assert.equal(describeCalls, 2)

  // Full config reload invalidates cache as well
  pref = 'en-US'
  emit('app-boot/config-reload')
  assert.equal(resolve(), 'en')
  assert.equal(describeCalls, 3)

  // Disposal removes event listeners cleanly
  resolve.dispose()
  assert.equal(listeners.get('settings/document-updated')?.size ?? 0, 0)
  assert.equal(listeners.get('app-boot/config-reload')?.size ?? 0, 0)
})
