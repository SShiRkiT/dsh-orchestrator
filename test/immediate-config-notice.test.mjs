import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CONFIG_UPDATE_SOURCE_KIND,
  createImmediateConfigNotices,
  diffPromptPolicy,
  extractPromptPolicySnapshot,
  formatImmediateConfigNotice,
  isConfigUpdateMessage,
} from '../lib/immediate-config-notice.js'

function makeFakeAgent(id = 'root-1') {
  const nextStep = []
  let injectCalls = 0
  let replaceCalls = 0
  let removeCalls = 0
  const agent = {
    id,
    inbox: {
      nextStep,
      replace(targetId, replacement) {
        replaceCalls += 1
        const idx = nextStep.findIndex((item) => item?.id === targetId)
        if (idx === -1) return false
        nextStep[idx] = replacement
        return true
      },
      remove(targetId) {
        removeCalls += 1
        const idx = nextStep.findIndex((item) => item?.id === targetId)
        if (idx === -1) return false
        nextStep.splice(idx, 1)
        return true
      },
    },
    inject(message) {
      injectCalls += 1
      nextStep.push(message)
    },
  }
  return { agent, nextStep, counts: () => ({ injectCalls, replaceCalls, removeCalls }) }
}

test('extractPromptPolicySnapshot and diffPromptPolicy track prompt/schema fields and ignore backend ops', () => {
  const base = extractPromptPolicySnapshot({
    config: {
      enabled: true,
      mainAgentCollaborationEnabled: false,
      childReusePolicy: 'adaptive',
      worktreeIsolationEnabled: true,
      deleteWorktreeAfterMerge: false,
      delegateInheritContextEnabled: false,
      scenarioRoutingEnabled: false,
      scenarioRoutingEntries: [],
      workerFallbackRoutes: [{ provider: 'a', model: 'm1' }],
      superviseIntervalSeconds: 600,
    },
    allowed: ['delegate', 'todo_write'],
  })
  const opsOnly = extractPromptPolicySnapshot({
    config: {
      enabled: true,
      mainAgentCollaborationEnabled: false,
      childReusePolicy: 'adaptive',
      worktreeIsolationEnabled: true,
      deleteWorktreeAfterMerge: false,
      delegateInheritContextEnabled: false,
      scenarioRoutingEnabled: false,
      scenarioRoutingEntries: [],
      workerFallbackRoutes: [{ provider: 'b', model: 'm2' }],
      superviseIntervalSeconds: 60,
    },
    allowed: ['todo_write', 'delegate'],
  })
  assert.deepEqual(diffPromptPolicy(base, opsOnly), [])

  const updated = extractPromptPolicySnapshot({
    config: {
      enabled: false,
      mainAgentCollaborationEnabled: true,
      childReusePolicy: 'independent',
      worktreeIsolationEnabled: false,
      deleteWorktreeAfterMerge: true,
      delegateInheritContextEnabled: true,
      scenarioRoutingEnabled: true,
      scenarioRoutingEntries: [{ scenario: 'review', provider: 'p', model: 'm', enabled: true }],
    },
    allowed: ['delegate', 'read'],
  })
  const changes = diffPromptPolicy(base, updated)
  assert.deepEqual(changes.map((c) => c.field), [
    'enabled',
    'allowedTools',
    'mainAgentCollaborationEnabled',
    'childReusePolicy',
    'worktreeIsolationEnabled',
    'deleteWorktreeAfterMerge',
    'delegateInheritContextEnabled',
    'scenarioRouting',
  ])
  const text = formatImmediateConfigNotice(changes, updated)
  assert.match(text, /插件配置已即时更新/)
  assert.match(text, /调度模式已切换为「关闭」/)
  assert.match(text, /新增：read/)
  assert.match(text, /移除：todo_write/)
})

test('createImmediateConfigNotices coalesces edits in one nextStep slot, removes on revert, and skips idle/supervision', async () => {
  let seq = 0
  let immediate = true
  let inTurn = false
  let supervision = false
  const state = {
    config: { enabled: true, childReusePolicy: 'adaptive', worktreeIsolationEnabled: true },
    allowed: ['delegate'],
  }
  const notices = createImmediateConfigNotices({
    readPolicy: () => extractPromptPolicySnapshot(state),
    isImmediate: () => immediate,
    isActiveTurn: () => inTurn,
    isSupervisionTurn: () => supervision,
    loadMessage: async () => (input) => ({ id: 'cfg-msg-' + (++seq), role: 'user', ...input }),
  })
  const { agent, nextStep, counts } = makeFakeAgent('root-a')
  notices.seed(agent)

  // Idle agent receives no nextStep injection.
  state.allowed = ['delegate', 'read']
  assert.equal(notices.observe(agent), undefined)
  assert.equal(nextStep.length, 0)

  // Active supervision turn is skipped.
  inTurn = true
  supervision = true
  assert.equal(notices.observe(agent), undefined)
  assert.equal(nextStep.length, 0)

  // Normal active turn injects one notice and replaces it in place on subsequent edits.
  supervision = false
  state.allowed = ['delegate']
  notices.recordStepBaseline(agent)
  state.allowed = ['delegate', 'read']
  await notices.observe(agent)
  assert.equal(nextStep.length, 1)
  assert.equal(isConfigUpdateMessage(nextStep[0]), true)
  assert.equal(nextStep[0].source.kind, CONFIG_UPDATE_SOURCE_KIND)
  const firstId = nextStep[0].id
  assert.match(nextStep[0].content[0].text, /新增：read/)

  state.config.childReusePolicy = 'independent'
  await notices.observe(agent)
  assert.equal(nextStep.length, 1)
  assert.equal(nextStep[0].id, firstId)
  assert.match(nextStep[0].content[0].text, /新增：read/)
  assert.match(nextStep[0].content[0].text, /独立派发/)
  assert.equal(counts().injectCalls, 1)
  assert.equal(counts().replaceCalls, 1)

  // Reverting back to the committed step baseline removes the unclaimed slot cleanly.
  state.allowed = ['delegate']
  state.config.childReusePolicy = 'adaptive'
  await notices.observe(agent)
  assert.equal(nextStep.length, 0)
  assert.equal(counts().removeCalls, 1)

  // Turn end cleans up any unclaimed immediate-config notice.
  state.config.worktreeIsolationEnabled = false
  await notices.observe(agent)
  assert.equal(nextStep.length, 1)
  notices.onTurnEnded(agent)
  assert.equal(nextStep.length, 0)
})

test('createImmediateConfigNotices degrades cleanly when loadLlm fails or agent lacks inject', async () => {
  const warnings = []
  const state = { config: { enabled: true }, allowed: ['delegate'] }
  const notices = createImmediateConfigNotices({
    readPolicy: () => extractPromptPolicySnapshot(state),
    isImmediate: () => true,
    isActiveTurn: () => true,
    loadLlm: async () => { throw new Error('missing dsh-llm') },
    logger: { warn: (msg) => warnings.push(msg) },
  })
  const noInjectAgent = { id: 'root-no-inject' }
  notices.seed(noInjectAgent)
  state.config.enabled = false
  await notices.observe(noInjectAgent)
  assert.equal(warnings.length, 0, 'agents without inject do not trigger loader warnings')

  const { agent, nextStep } = makeFakeAgent('root-broken-llm')
  state.config.enabled = true
  notices.seed(agent)
  state.config.enabled = false
  await notices.observe(agent)
  await notices.observe(agent)
  assert.equal(nextStep.length, 0)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /cannot load @deepseek-ai\/dsh-llm/)
})
