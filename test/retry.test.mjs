import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyFailure,
  createRetry,
  createWakeupSuppressor,
  FAILURE_CLASSES,
  fallbackPromptText,
  MAX_RETRIES,
  retryFailedNotice,
  retryPromptText,
  RETRY_SOURCE_KIND,
  RETRY_WINDOW_MS,
  unavailableNotice,
} from '../lib/retry.js'

/** A policy wired to recorders, with an injectable clock. */
function harness({ windowMs = RETRY_WINDOW_MS, maxRetries = MAX_RETRIES, maxRecords, deliver, wake, logger, ...extra } = {}) {
  const clock = { now: 0 }
  const prompts = []
  const notices = []
  const warnings = []
  const retry = createRetry({
    deliverPrompt:
      deliver ??
      (async (parentId, childId, text) => {
        prompts.push({ parentId, childId, text })
      }),
    wakeParent:
      wake ??
      (async (parentId, text, childIds) => {
        notices.push({ parentId, text, childIds })
      }),
    logger: logger ?? { warn: (message) => warnings.push(message) },
    now: () => clock.now,
    windowMs,
    maxRetries,
    ...(maxRecords === undefined ? {} : { maxRecords }),
    ...extra,
  })
  return { retry, clock, prompts, notices, warnings }
}

/** The settlement a child that died before writing anything produces. */
const SILENT_FAILURE = { stopReason: 'error', output: [] }

test('the retry budget is the documented one', () => {
  assert.equal(RETRY_WINDOW_MS, 120000)
  assert.equal(MAX_RETRIES, 2)
  assert.equal(RETRY_SOURCE_KIND, 'orchestrator-retry')
})

test('an untracked child is never retried', async () => {
  const { retry, prompts } = harness()
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'untracked')
  assert.equal(prompts.length, 0)
})

test('a child that finished normally releases its record without a retry', async () => {
  const { retry, prompts, notices } = harness()
  assert.equal(retry.track('child-1', { parentId: 'parent-1', label: 'a task' }), true)
  assert.equal(retry.has('child-1'), true)
  assert.equal(await retry.settle('child-1', { stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }), 'settled')
  assert.equal(retry.has('child-1'), false)
  assert.equal(prompts.length, 0)
  assert.equal(notices.length, 0)
})

test('a silent failure is retried once, on the same child, with its own id in the prompt', async () => {
  const { retry, prompts } = harness()
  retry.track('child-1', { parentId: 'parent-1', label: 'a task' })
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].parentId, 'parent-1')
  assert.equal(prompts[0].childId, 'child-1')
  assert.match(prompts[0].text, /插件自动重试（第 1 次）/)
  assert.ok(prompts[0].text.includes('"child-1"'))
  assert.doesNotMatch(prompts[0].text, /用 send_message 把结论发给父代理/)
  assert.match(prompts[0].text, /主代理会自动接收你的收尾消息，无需额外调用 send_message 汇报/)
  // The record survives, so the next settlement is still actionable.
  assert.equal(retry.has('child-1'), true)
})

test('two fast failures exhaust the budget and the parent is asked, not retried again', async () => {
  const { retry, prompts, notices } = harness()
  retry.track('child-1', { parentId: 'parent-1', label: 'a task' })
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry')
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry')
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'unavailable')
  assert.equal(prompts.length, 2)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].parentId, 'parent-1')
  assert.deepEqual(notices[0].childIds, ['child-1'])
  assert.match(notices[0].text, /子代理 child-1/)
  assert.match(notices[0].text, /2 分钟内连续 3 次快速断联/)
  assert.match(notices[0].text, /按情形表选模.*换模后续跑.*退役后重新派发/)
  // The budget is spent: a fourth settlement does nothing at all.
  assert.equal(retry.has('child-1'), false)
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'untracked')
})

test('a run longer than the window resets the streak and earns fresh retries', async () => {
  const { retry, clock, prompts, notices } = harness()
  retry.track('child-1', { parentId: 'parent-1' })
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry')
  // The child then works for longer than the window before it dies again: the streak
  // restarts, so this failure is the first of a new one and buys a fresh pair of retries.
  clock.now = RETRY_WINDOW_MS + 1
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry')
  assert.match(prompts[1].text, /第 1 次/)
  // Two more fast failures inside the new window are still allowed.
  clock.now = RETRY_WINDOW_MS + 1000
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry')
  assert.match(prompts[2].text, /第 2 次/)
  clock.now = RETRY_WINDOW_MS + 2000
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'unavailable')
  assert.equal(prompts.length, 3)
  assert.equal(notices.length, 1)
  assert.match(notices[0].text, /3 次快速断联/)
})

test('a duplicated settlement event is ignored', async () => {
  const { retry, prompts } = harness()
  retry.track('child-1', { parentId: 'parent-1' })
  assert.equal(await retry.settle('child-1', SILENT_FAILURE, 'run-1'), 'retry')
  assert.equal(await retry.settle('child-1', SILENT_FAILURE, 'run-1'), 'duplicate')
  assert.equal(prompts.length, 1)
})

test('a retry prompt that cannot be delivered wakes the parent with the reason', async () => {
  // The message `deliverRetryPrompt` throws on a host without `subagents.prompt`
  // (lib/index.js); the policy only has to carry it to the parent verbatim.
  const reason = 'the host does not expose subagents.prompt'
  const { retry, notices, warnings } = harness({
    deliver: async () => {
      throw new Error(reason)
    },
  })
  retry.track('child-1', { parentId: 'parent-1' })
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry-failed')
  assert.equal(retry.has('child-1'), false)
  assert.equal(notices.length, 1)
  assert.match(notices[0].text, new RegExp(`无法把重试提示送到它：${reason}`))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /^orchestrator: retry: cannot wake subagent child-1: /)
})

test('a host without the prompt entry is reported, never thrown', async () => {
  const { retry, notices } = harness({ deliver: null })
  const bare = createRetry({ wakeParent: async (parentId, text, childIds) => notices.push({ parentId, text, childIds }) })
  assert.equal(bare.track('child-1', { parentId: 'parent-1' }), true)
  assert.equal(await bare.settle('child-1', SILENT_FAILURE), 'retry-failed')
  assert.equal(notices.length, 1)
  assert.match(notices[0].text, /宿主没有提供投递子代理提示的通道/)
  // The recorder harness is unaffected by the bare policy.
  assert.equal(retry.size, 0)
})

test('a parent that cannot be woken is not an exception', async () => {
  const { retry } = harness({
    wake: async () => {
      throw new Error('the main agent parent-1 is not live')
    },
  })
  retry.track('child-1', { parentId: 'parent-1' })
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry')
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry')
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'unavailable')
})

test('a missing wake adapter still settles the decision', async () => {
  const retry = createRetry({ deliverPrompt: async () => {} })
  retry.track('child-1', { parentId: 'parent-1' })
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry')
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry')
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'unavailable')
})

test('a logger that throws cannot change a decision', async () => {
  const retry = createRetry({
    deliverPrompt: async () => {
      throw new Error('nope')
    },
    logger: {
      warn: () => {
        throw new Error('the logger itself is broken')
      },
    },
  })
  retry.track('child-1', { parentId: 'parent-1' })
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry-failed')
})

test('tracking needs both ids, and the memory of children is bounded', () => {
  const { retry } = harness({ maxRecords: 4 })
  assert.equal(retry.track('child-1', {}), false)
  assert.equal(retry.track('', { parentId: 'parent-1' }), false)
  assert.equal(retry.track(undefined, { parentId: 'parent-1' }), false)
  for (let index = 0; index < 6; index += 1) {
    assert.equal(retry.track('child-' + String(index), { parentId: 'parent-1' }), true)
  }
  assert.equal(retry.size, 4)
  // The oldest records were evicted, so their settlements are no longer actionable.
  assert.equal(retry.has('child-0'), false)
  assert.equal(retry.has('child-5'), true)
  retry.forget('child-5')
  assert.equal(retry.has('child-5'), false)
})

test('the notices say what the main agent must ask the user', () => {
  assert.match(unavailableNotice('child-1', 3, RETRY_WINDOW_MS), /插件已停止自动重试，判定子代理模型可能不可用/)
  assert.match(unavailableNotice('child-1', 3, RETRY_WINDOW_MS), /按情形表选模/)
  assert.match(unavailableNotice('child-1', 3, 30000), /1 分钟内连续 3 次/)
  assert.match(retryFailedNotice('child-1', 'boom'), /请告知用户/)
  assert.match(retryPromptText('child-1', 2), /第 2 次/)
})

const D_CODES = ['AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'ACCOUNT_TOKEN_INVALID',
  'ACCOUNT_SIGN_IN_REQUIRED', 'CONTEXT_WINDOW_EXCEEDED', 'CONTENT_REFUSED', 'INVALID_REQUEST',
  'UNSUPPORTED_CONTENT', 'CLIENT_UPGRADE_REQUIRED']
const B_CODES = ['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'UNKNOWN_MODEL', 'MODEL_UNSUPPORTED',
  'UNSUPPORTED_REASONING_EFFORT', 'NO_ADAPTER', 'MODEL_UNAVAILABLE', 'INVALID_MODEL_CONTEXT',
  'INVALID_MODEL_MAX_TOKENS', 'INVALID_MODEL_REASONING']
const C_CODES = ['PI_AI_ERROR', 'STREAM_CLOSED', 'MALFORMED_RESPONSE', 'EMPTY_RESPONSE', 'TIMEOUT',
  'TRANSPORT', 'SERVER', 'INVALID_RESPONSE', 'UNKNOWN']

test('FAILURE_CLASSES 是冻结枚举，A/B/C/D 分类返回正确重试与回退许可', () => {
  assert.deepEqual(FAILURE_CLASSES, { A: 'A', B: 'B', C: 'C', D: 'D' })
  assert.equal(Object.isFrozen(FAILURE_CLASSES), true)
  for (const code of D_CODES) {
    const result = classifyFailure({ code })
    assert.equal(result.failureClass, 'D', code)
    assert.equal(result.retryableSameModel, false, code)
    assert.equal(result.fallbackEligible, false, code)
  }
  for (const status of [401, 403]) {
    const result = classifyFailure({ status })
    assert.deepEqual([result.failureClass, result.retryableSameModel, result.fallbackEligible, result.status], ['D', false, false, status])
  }
  for (const abort of [{ kind: 'aborted', cancelCause: 'user' }, { code: 'ABORTED', cancelCause: 'parent' },
    { stopReason: 'cancelled', cancelCause: 'user' }, { stopReason: 'aborted', cancelCause: 'parent' }]) {
    const result = classifyFailure(abort)
    assert.equal(result.failureClass, 'D', JSON.stringify(abort))
    assert.equal(result.retryableSameModel, false)
    assert.equal(result.fallbackEligible, false)
  }
  // D 严格优先于同载荷里的 B 状态与 A 完成标志。
  assert.equal(classifyFailure({ code: 'AUTH', status: 429, stopReason: 'completed' }).failureClass, 'D')
  for (const code of B_CODES) {
    const result = classifyFailure({ code })
    assert.equal(result.failureClass, 'B', code)
    assert.equal(result.retryableSameModel, false, code)
    assert.equal(result.fallbackEligible, true, code)
  }
  for (const status of [402, 429]) {
    const result = classifyFailure({ status })
    assert.deepEqual([result.failureClass, result.retryableSameModel, result.fallbackEligible, result.status], ['B', false, true, status])
  }
  for (const code of C_CODES) {
    const result = classifyFailure({ code })
    assert.equal(result.failureClass, 'C', code)
    assert.equal(result.retryableSameModel, true, code)
    assert.equal(result.fallbackEligible, true, code)
  }
  for (const status of [500, 502, 503, 599]) {
    const result = classifyFailure({ status })
    assert.equal(result.failureClass, 'C', String(status))
    assert.equal(result.retryableSameModel, true)
    assert.equal(result.fallbackEligible, true)
  }
  assert.equal(classifyFailure({ kind: 'interrupted' }).failureClass, 'C')
  assert.equal(classifyFailure({ stopReason: 'interrupted' }).failureClass, 'C')
  assert.equal(classifyFailure({ stopReason: 'error' }).failureClass, 'C')
  assert.equal(classifyFailure({ stopReason: 'error', output: [{ type: 'text', text: '  ' }] }).failureClass, 'C')
  const fallback = classifyFailure({})
  assert.equal(fallback.failureClass, 'C')
  assert.equal(fallback.retryableSameModel, true)
  assert.equal(fallback.fallbackEligible, true)
  assert.equal(classifyFailure({ kind: 'aborted', cancelCause: 'timeout' }).failureClass, 'C')
})

test('A 类覆盖正常完成与已交付可见收尾，显式错误或中断不误判为完成', () => {
  for (const input of [{ stopReason: 'completed' }, { kind: 'completed', stopReason: 'completed' },
    { output: [{ type: 'text', text: '已完成' }] }, { lastAssistantMessage: [{ type: 'text', text: 'done' }] }]) {
    const result = classifyFailure(input)
    assert.equal(result.failureClass, 'A', JSON.stringify(input))
    assert.equal(result.retryableSameModel, false)
    assert.equal(result.fallbackEligible, false)
  }
  for (const explicit of ['error', 'interrupted']) {
    assert.notEqual(classifyFailure({ kind: explicit, output: [{ type: 'text', text: 'partial' }] }).failureClass, 'A')
    assert.notEqual(classifyFailure({ stopReason: explicit, output: [{ type: 'text', text: 'partial' }] }).failureClass, 'A')
  }
  assert.notEqual(classifyFailure({ lastAssistantMessage: [{ type: 'image', text: 'not text' }] }).failureClass, 'A')
})

test('回退续做提示写明新模型、工作区进度与禁用 send_message 汇报', () => {
  const withEffort = fallbackPromptText('child-A', { provider: 'provider-b', model: 'model-b', reasoningEffort: 'high' }, 2)
  assert.match(withEffort, /自动回退（第 2 次）/)
  assert.match(withEffort, /provider-b\/model-b/)
  assert.match(withEffort, /推理强度 high/)
  assert.match(withEffort, /先检查工作区当前状态和进度/)
  assert.match(withEffort, /禁止调用 send_message 向主代理汇报/)
  assert.ok(withEffort.includes('"child-A"'))
  const plain = fallbackPromptText('child-A', { provider: 'p', model: 'm' }, 1)
  assert.match(plain, /第 1 次/)
  assert.match(plain, /p\/m/)
  assert.doesNotMatch(plain, /推理强度/)
})

test('unavailableNotice 保留旧三参数文案，并在升级选项中呈现诊断与白名单指引', () => {
  const legacy = unavailableNotice('child-1', 3, RETRY_WINDOW_MS)
  assert.match(legacy, /子代理 child-1/)
  assert.match(legacy, /2 分钟内连续 3 次快速断联/)
  assert.match(legacy, /failed before it finished \/ It left no closing message/)
  assert.match(legacy, /按情形表选模/)
  assert.doesNotMatch(legacy, /自动回退候选：|诊断：/)
  const candidates = [
    { provider: 'p2', model: 'm2', reasoningEffort: 'high' },
    { provider: ' p3 ', model: ' m3 ' },
    { provider: 'bad', model: '' }, null,
  ]
  const rich = unavailableNotice('child-1', 3, 120000, { failureCode: 'RATE_LIMIT', failureStatus: 429,
    fallbackCount: 2, reason: 'fallback:p1/m1', fallbackCandidates: candidates })
  assert.match(rich, /子代理 child-1/)
  assert.match(rich, /2 分钟内连续 3 次快速断联/)
  assert.match(rich, /诊断：失败代码：RATE_LIMIT；失败状态码：429；已自动回退 2 次；原因：fallback:p1\/m1。/)
  assert.match(rich, /自动回退候选：p2\/m2（reasoning_effort=high）、p3\/m3。/)
  assert.match(rich, /delegate_status\(action: "edit", childId: "child-1", provider, model\)/)
  assert.match(rich, /按情形表选模.*退役后重新派发/)
  const empty = unavailableNotice('child-1', 1, 30000, { failureCode: 'TIMEOUT', fallbackCount: 0, fallbackCandidates: [] })
  assert.match(empty, /1 分钟内连续 1 次/)
  assert.match(empty, /失败代码：TIMEOUT；已自动回退 0 次。/)
  assert.match(empty, /按情形表选模/)
  assert.doesNotMatch(empty, /自动回退候选：/)
})

test('track 记录初始路由绑定与全部计数字段，exportChildRecord 可完整观测', () => {
  const { retry, clock } = harness()
  clock.now = 50
  assert.equal(retry.track('child-1', { parentId: 'parent-1', label: '任务',
    activeRoute: { provider: ' p ', model: ' m ', reasoningEffort: 'off' },
    routeSource: { kind: 'scenario', scenarioKey: ' 审查 ' } }), true)
  assert.deepEqual(retry.exportChildRecord('child-1').records, [{
    childId: 'child-1', parentId: 'parent-1', label: '任务', attemptStartedAt: 50, retries: 0, fastFailures: 0,
    sameModelRetries: 0, fallbackCount: 0, activeRoute: { provider: 'p', model: 'm' },
    routeSource: { kind: 'scenario', scenarioKey: '审查' }, triedRoutes: [], lastTurnEnd: null,
    turnEndConsumed: false, lastFailureCode: null, lastFailureStatus: null, lastCancelCause: null,
    lastRetryReason: null, lastRetriedAt: null,
  }])
  assert.equal(retry.track('plain', { parentId: 'parent-1' }), true)
  const plain = retry.exportChildRecord('plain').records[0]
  assert.equal(plain.label, null)
  assert.equal(plain.activeRoute, null)
  assert.equal(plain.routeSource, null)
  assert.equal(retry.track('bad', { activeRoute: { provider: 'p', model: 'm' } }), false)
})

test('recordTurnEnd 只缓存受管子代理的规范化载荷并立即发布诊断', () => {
  const diagnostics = []
  const { retry, clock } = harness({ onDiagnostic: (childId, diagnostic) => diagnostics.push([childId, diagnostic]) })
  assert.equal(retry.recordTurnEnd('unknown', { kind: 'error', code: 'TIMEOUT' }), false)
  retry.track('child-1', { parentId: 'parent-1', activeRoute: { provider: 'p', model: 'm' }, routeSource: { kind: 'scenario', scenarioKey: '审查' } })
  clock.now = 40
  const payload = { kind: 'error', code: 'RATE_LIMIT', status: 429, cancelCause: 'parent', message: 'quota', ignored: true }
  assert.equal(retry.recordTurnEnd('child-1', payload), true)
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0][0], 'child-1')
  assert.deepEqual(diagnostics[0][1], {
    parentId: 'parent-1', childId: 'child-1', activeRoute: { provider: 'p', model: 'm' },
    routeSource: { kind: 'scenario', scenarioKey: '审查' }, lastTurnEndKind: 'error', lastFailureCode: 'RATE_LIMIT',
    lastFailureStatus: 429, lastCancelCause: 'parent', retryCount: 0, maxRetries: MAX_RETRIES,
    fallbackCount: 0, lastRetryReason: null, lastRetriedAt: null,
  })
  const record = retry.exportChildRecord('child-1').records[0]
  assert.deepEqual(record.lastTurnEnd, { kind: 'error', code: 'RATE_LIMIT', status: 429, cancelCause: 'parent', message: 'quota' })
  assert.equal(record.turnEndConsumed, false)
  assert.equal(Object.hasOwn(record.lastTurnEnd, 'ignored'), false)
})

test('handleRequestError 只授予有上限的零污染同模型重试，绝不交付提示或换模型', () => {
  const diagnostics = []
  const calls = { deliver: 0, select: 0 }
  const { retry, clock } = harness({
    onDiagnostic: (childId, diagnostic) => diagnostics.push([childId, diagnostic]),
    deliver: async () => { calls.deliver += 1 },
    selectModel: async () => { calls.select += 1; return true },
    resolvePolicy: () => ({ workerFallbackEnabled: true, workerFallbackMode: 'auto', fallbackRoutes: [{ provider: 'p2', model: 'm2' }] }),
  })
  assert.equal(retry.handleRequestError('child-1', { failure: { code: 'TIMEOUT' } }), undefined)
  retry.track('child-1', { parentId: 'parent-1', activeRoute: { provider: 'p1', model: 'm1' } })
  clock.now = 300
  assert.deepEqual(retry.handleRequestError('child-1', { failure: { code: 'TIMEOUT', status: 503 } }), { kind: 'retry' })
  assert.equal(diagnostics.length, 1)
  assert.deepEqual(diagnostics[0][1], { parentId: 'parent-1', childId: 'child-1', activeRoute: { provider: 'p1', model: 'm1' },
    routeSource: null, lastTurnEndKind: null, lastFailureCode: 'TIMEOUT', lastFailureStatus: 503, lastCancelCause: null,
    retryCount: 1, maxRetries: 2, fallbackCount: 0, lastRetryReason: 'TIMEOUT', lastRetriedAt: 300 })
  // B 类、D 类与正常完成均不授予同模型重试。
  for (const failure of [{ code: 'RATE_LIMIT' }, { code: 'AUTH' }, { status: 401 }, { stopReason: 'completed' }]) {
    assert.equal(retry.handleRequestError('child-1', { failure }), undefined, JSON.stringify(failure))
  }
  // 被取消的请求不再授予重试。
  assert.equal(retry.handleRequestError('child-1', { failure: { code: 'TRANSPORT' }, signal: { aborted: true } }), undefined)
  assert.deepEqual(retry.handleRequestError('child-1', { failure: { stopReason: 'error', output: [], status: 500 } }), { kind: 'retry' })
  assert.equal(retry.handleRequestError('child-1', { failure: { code: 'STREAM_CLOSED' } }), undefined)
  const record = retry.exportChildRecord('child-1').records[0]
  assert.equal(record.sameModelRetries, 2)
  assert.equal(record.retries, 2)
  assert.equal(record.fastFailures, 0)
  assert.equal(record.activeRoute.model, 'm1')
  assert.equal(record.lastFailureStatus, 500)
  assert.equal(record.lastRetryReason, 'HTTP_500')
  assert.equal(calls.deliver, 0)
  assert.equal(calls.select, 0)
  assert.equal(diagnostics.length, 2)
  assert.equal(retry.has('child-1'), true)
})

test('handleRequestError 动态读取开关与上限，retryPolicy 可覆盖且钳制 0..3', () => {
  const policy = { autoRetryEnabled: false, autoRetryMaxAttempts: 2 }
  const { retry, clock } = harness({ resolvePolicy: () => policy })
  retry.track('child-1', { parentId: 'parent-1' })
  assert.equal(retry.handleRequestError('child-1', { failure: { code: 'TIMEOUT' } }), undefined)
  policy.autoRetryEnabled = true
  policy.autoRetryMaxAttempts = 1
  assert.deepEqual(retry.handleRequestError('child-1', { failure: { code: 'TIMEOUT' } }), { kind: 'retry' })
  assert.equal(retry.handleRequestError('child-1', { failure: { code: 'TIMEOUT' } }), undefined)
  // 请求级 retryPolicy 可放宽本次上限，但不持久改策略。
  assert.deepEqual(retry.handleRequestError('child-1', { failure: { code: 'TRANSPORT' }, retryPolicy: { autoRetryMaxAttempts: 3 } }), { kind: 'retry' })
  assert.deepEqual(retry.handleRequestError('child-1', { failure: { code: 'TRANSPORT' }, retryPolicy: { autoRetryMaxAttempts: 99 } }), { kind: 'retry' })
  assert.equal(retry.handleRequestError('child-1', { failure: { code: 'TRANSPORT' }, retryPolicy: { autoRetryMaxAttempts: 99 } }), undefined)
  assert.equal(retry.exportChildRecord('child-1').records[0].sameModelRetries, 3)
  assert.equal(retry.handleRequestError('child-1', { failure: { code: 'TRANSPORT' }, retryPolicy: { autoRetryEnabled: false, autoRetryMaxAttempts: 3 } }), undefined)
  clock.now = 5
  const off = harness({ autoRetryEnabled: false })
  off.retry.track('child-1', { parentId: 'parent-1' })
  assert.equal(off.retry.handleRequestError('child-1', { failure: { code: 'TIMEOUT' } }), undefined)
  const zero = harness({ autoRetryMaxAttempts: 0 })
  zero.retry.track('child-1', { parentId: 'parent-1' })
  assert.equal(zero.retry.handleRequestError('child-1', { failure: { code: 'TIMEOUT' } }), undefined)
})

const FAILING_C = { stopReason: 'error', output: [], code: 'TIMEOUT', status: 504 }

test('Stage 1 同模型重试上限支持 0..3，耗尽后精确通知次数', async () => {
  for (const maxAttempts of [0, 1, 2, 3]) {
    const { retry, prompts, notices } = harness({ autoRetryMaxAttempts: maxAttempts })
    retry.track('child-1', { parentId: 'parent-1' })
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry', `max=${maxAttempts} attempt=${attempt}`)
      assert.match(prompts[attempt - 1].text, new RegExp(`插件自动重试（第 ${attempt} 次）`))
    }
    assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'unavailable', `max=${maxAttempts}`)
    assert.equal(prompts.length, maxAttempts)
    assert.equal(notices.length, 1)
    assert.match(notices[0].text, new RegExp(`${maxAttempts + 1} 次快速断联`))
    assert.equal(retry.has('child-1'), false)
  }
})

test('Stage 1 上限钳制 0..3，并兼容 legacy maxRetries 与显式上限', async () => {
  const cases = [
    [{ autoRetryMaxAttempts: 99 }, 3], [{ autoRetryMaxAttempts: -2 }, 0], [{ autoRetryMaxAttempts: 2.9 }, 2],
    [{ maxRetries: 1 }, 1], [{ maxRetries: 1, autoRetryMaxAttempts: 3 }, 3], [{ maxRetries: 3, autoRetryMaxAttempts: 1 }, 1],
  ]
  for (const [options, expected] of cases) {
    const { retry, prompts, notices } = harness(options)
    retry.track('child-1', { parentId: 'parent-1' })
    let retries = 0
    let outcome
    for (let call = 0; call < 5; call += 1) {
      outcome = await retry.settle('child-1', SILENT_FAILURE)
      if (outcome === 'retry') retries += 1
      else break
    }
    assert.equal(retries, expected, JSON.stringify(options))
    assert.equal(outcome, 'unavailable', JSON.stringify(options))
    assert.equal(prompts.length, expected)
    assert.equal(notices.length, 1)
  }
})

test('autoRetryEnabled:false 关闭 Stage 1 同模型重试，但仍可进入 Stage 2 自动回退', async () => {
  const selected = []
  const { retry, prompts, notices } = harness({
    autoRetryEnabled: false,
    resolvePolicy: () => ({ workerFallbackEnabled: true, workerFallbackMode: 'auto', fallbackRoutes: [{ provider: 'p2', model: 'm2' }] }),
    selectModel: async (...args) => { selected.push(args); return true },
  })
  retry.track('child-1', { parentId: 'parent-1', activeRoute: { provider: 'p1', model: 'm1' } })
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'fallback')
  assert.equal(prompts.length, 1)
  assert.match(prompts[0].text, /插件自动回退（第 1 次）/)
  assert.doesNotMatch(prompts[0].text, /插件自动重试/)
  assert.deepEqual(selected, [['parent-1', 'child-1', { provider: 'p2', model: 'm2' }]])
  assert.equal(notices.length, 0)
  assert.equal(retry.exportChildRecord('child-1').records[0].fallbackCount, 1)
})

test('动态策略在每次 settle 热生效：上限调整与开关切换无需重新 track', async () => {
  const diagnostics = []
  const policy = { autoRetryEnabled: true, autoRetryMaxAttempts: 1 }
  const { retry, clock, prompts, notices } = harness({ resolvePolicy: () => policy,
    onDiagnostic: (childId, diagnostic) => diagnostics.push([childId, diagnostic]) })
  retry.track('child-1', { parentId: 'parent-1', activeRoute: { provider: 'p', model: 'm' }, routeSource: { kind: 'default' } })
  clock.now = 100
  assert.equal(await retry.settle('child-1', FAILING_C), 'retry')
  assert.equal(diagnostics.length, 1)
  assert.deepEqual(diagnostics[0], ['child-1', {
    parentId: 'parent-1', childId: 'child-1', activeRoute: { provider: 'p', model: 'm' }, routeSource: { kind: 'default' },
    lastTurnEndKind: null, lastFailureCode: 'TIMEOUT', lastFailureStatus: 504, lastCancelCause: null,
    retryCount: 1, maxRetries: 1, fallbackCount: 0, lastRetryReason: 'TIMEOUT', lastRetriedAt: 100,
  }])
  policy.autoRetryMaxAttempts = 2
  clock.now = 200
  assert.equal(await retry.settle('child-1', FAILING_C), 'retry')
  assert.equal(prompts.length, 2)
  assert.match(prompts[1].text, /第 2 次/)
  assert.deepEqual([diagnostics[1][1].retryCount, diagnostics[1][1].maxRetries, diagnostics[1][1].lastRetriedAt], [2, 2, 200])
  policy.autoRetryMaxAttempts = 1
  clock.now = 300
  assert.equal(await retry.settle('child-1', FAILING_C), 'unavailable')
  assert.equal(prompts.length, 2)
  assert.equal(notices.length, 1)
  assert.match(notices[0].text, /3 次快速断联/)
  assert.match(notices[0].text, /失败代码：TIMEOUT；失败状态码：504；已自动回退 0 次；原因：TIMEOUT。/)
  assert.deepEqual([diagnostics[2][1].retryCount, diagnostics[2][1].maxRetries], [2, 1])
  policy.autoRetryEnabled = false
  policy.autoRetryMaxAttempts = 2
  retry.track('child-2', { parentId: 'parent-1' })
  clock.now = 400
  assert.equal(await retry.settle('child-2', FAILING_C), 'unavailable')
  assert.equal(prompts.length, 2)
  assert.equal(notices.length, 2)
  assert.match(notices[1].text, /1 次快速断联/)
  assert.deepEqual([diagnostics[3][1].retryCount, diagnostics[3][1].maxRetries], [0, 2])
  policy.autoRetryEnabled = true
  retry.track('child-3', { parentId: 'parent-1' })
  clock.now = 500
  assert.equal(await retry.settle('child-3', FAILING_C), 'retry')
  assert.equal(prompts.length, 3)
  assert.equal(notices.length, 2)
})

test('D 类结算绝不自动重试或自动回退，无论来自 failureInfo 还是缓存的 turn/end', async () => {
  let selectCalls = 0
  const policy = () => ({ workerFallbackEnabled: true, workerFallbackMode: 'auto', fallbackRoutes: [{ provider: 'p2', model: 'm2' }] })
  const diagnostics = []
  const first = harness({ resolvePolicy: policy, selectModel: async () => { selectCalls += 1; return true },
    onDiagnostic: (childId, diagnostic) => diagnostics.push([childId, diagnostic]) })
  first.retry.track('child-1', { parentId: 'parent-1', activeRoute: { provider: 'p1', model: 'm1' } })
  assert.equal(await first.retry.settle('child-1', SILENT_FAILURE, 'run-d', { code: 'AUTH', status: 401 }), 'terminal-no-retry')
  assert.equal(first.prompts.length, 0)
  assert.equal(first.notices.length, 0)
  assert.equal(selectCalls, 0)
  assert.equal(first.retry.has('child-1'), false)
  assert.equal(diagnostics.length, 1)
  assert.deepEqual(diagnostics[0], ['child-1', {
    parentId: 'parent-1', childId: 'child-1', activeRoute: { provider: 'p1', model: 'm1' }, routeSource: null,
    lastTurnEndKind: null, lastFailureCode: 'AUTH', lastFailureStatus: 401, lastCancelCause: null,
    retryCount: 0, maxRetries: 2, fallbackCount: 0, lastRetryReason: null, lastRetriedAt: null,
  }])

  const turnDiagnostics = []
  const second = harness({ resolvePolicy: policy, selectModel: async () => { selectCalls += 1; return true },
    onDiagnostic: (childId, diagnostic) => turnDiagnostics.push([childId, diagnostic]) })
  second.retry.track('child-2', { parentId: 'parent-2', activeRoute: { provider: 'p1', model: 'm1' } })
  second.retry.recordTurnEnd('child-2', { kind: 'error', code: 'CONTENT_REFUSED', status: 403, message: 'refused' })
  assert.equal(turnDiagnostics.length, 1)
  assert.equal(await second.retry.settle('child-2', SILENT_FAILURE), 'terminal-no-retry')
  assert.equal(second.prompts.length, 0)
  assert.equal(second.notices.length, 0)
  assert.equal(selectCalls, 0)
  assert.equal(second.retry.has('child-2'), false)
  assert.equal(turnDiagnostics.length, 2)
  assert.equal(turnDiagnostics[1][1].lastTurnEndKind, 'error')
  assert.equal(turnDiagnostics[1][1].lastFailureCode, 'CONTENT_REFUSED')
  assert.equal(turnDiagnostics[1][1].lastFailureStatus, 403)
  assert.equal(turnDiagnostics[1][1].retryCount, 0)
  assert.equal(turnDiagnostics[1][1].fallbackCount, 0)
})

test('A 类可见收尾直接结算，不触发同模型重试、自动回退或父代理通知', async () => {
  let selectCalls = 0
  const { retry, prompts, notices } = harness({
    resolvePolicy: () => ({ workerFallbackEnabled: true, workerFallbackMode: 'auto', fallbackRoutes: [{ provider: 'p2', model: 'm2' }] }),
    selectModel: async () => { selectCalls += 1; return true },
  })
  retry.track('child-1', { parentId: 'parent-1', activeRoute: { provider: 'p1', model: 'm1' } })
  assert.equal(await retry.settle('child-1', { output: [{ type: 'text', text: '任务已经完成' }] }), 'settled')
  assert.equal(retry.has('child-1'), false)
  assert.equal(prompts.length, 0)
  assert.equal(notices.length, 0)
  assert.equal(selectCalls, 0)
})

test('B 类跳过 Stage 1 直接自动回退，逐次过滤 active/tried 且候选耗尽后通知父代理', async () => {
  const policy = { workerFallbackEnabled: true, workerFallbackMode: 'auto', fallbackRoutes: [
    { provider: 'p2', model: 'm2', reasoningEffort: 'high' }, { provider: 'p3', model: 'm3' },
  ] }
  const selected = []
  const diagnostics = []
  const { retry, clock, prompts, notices, warnings } = harness({
    resolvePolicy: () => policy,
    selectModel: async (...args) => { selected.push(args); return { switched: true } },
    onDiagnostic: (childId, diagnostic) => diagnostics.push([childId, diagnostic]),
  })
  retry.track('child-1', { parentId: 'parent-1', activeRoute: { provider: 'p1', model: 'm1' }, routeSource: { kind: 'default' } })
  clock.now = 10
  assert.equal(await retry.settle('child-1', { stopReason: 'error', output: [], code: 'RATE_LIMIT', status: 429 }), 'fallback')
  assert.deepEqual(selected, [['parent-1', 'child-1', { provider: 'p2', model: 'm2', reasoningEffort: 'high' }]])
  assert.equal(prompts.length, 1)
  assert.match(prompts[0].text, /插件自动回退（第 1 次）/)
  assert.match(prompts[0].text, /p2\/m2（推理强度 high）/)
  assert.equal(prompts[0].childId, 'child-1')
  assert.equal(notices.length, 0)
  assert.equal(warnings.length, 0)
  assert.equal(diagnostics.length, 1)
  assert.deepEqual(diagnostics[0], ['child-1', { parentId: 'parent-1', childId: 'child-1',
    activeRoute: { provider: 'p2', model: 'm2', reasoningEffort: 'high' }, routeSource: { kind: 'default' },
    lastTurnEndKind: null, lastFailureCode: 'RATE_LIMIT', lastFailureStatus: 429, lastCancelCause: null,
    retryCount: 0, maxRetries: 2, fallbackCount: 1, lastRetryReason: 'fallback:p2/m2', lastRetriedAt: 10 }])
  let record = retry.exportChildRecord('child-1').records[0]
  assert.equal(record.fastFailures, 0)
  assert.equal(record.sameModelRetries, 0)
  assert.equal(record.retries, 0)
  assert.equal(record.lastRetryReason, 'fallback:p2/m2')
  assert.equal(record.lastRetriedAt, 10)
  assert.deepEqual(record.triedRoutes, [{ provider: 'p1', model: 'm1' }])

  clock.now = 20
  assert.equal(await retry.settle('child-1', { stopReason: 'error', output: [], code: 'RATE_LIMIT' }), 'fallback')
  assert.equal(selected.length, 2)
  assert.deepEqual(selected[1], ['parent-1', 'child-1', { provider: 'p3', model: 'm3' }])
  assert.equal(prompts.length, 2)
  assert.match(prompts[1].text, /插件自动回退（第 2 次）/)
  assert.match(prompts[1].text, /p3\/m3/)
  assert.equal(diagnostics.length, 2)
  assert.equal(diagnostics[1][1].fallbackCount, 2)
  assert.equal(diagnostics[1][1].activeRoute.model, 'm3')
  assert.equal(diagnostics[1][1].lastRetryReason, 'fallback:p3/m3')
  assert.equal(diagnostics[1][1].lastRetriedAt, 20)
  record = retry.exportChildRecord('child-1').records[0]
  assert.equal(record.fallbackCount, 2)
  assert.deepEqual(record.triedRoutes, [{ provider: 'p1', model: 'm1' },
    { provider: 'p2', model: 'm2', reasoningEffort: 'high' }])
  assert.deepEqual(record.activeRoute, { provider: 'p3', model: 'm3' })

  clock.now = 30
  assert.equal(await retry.settle('child-1', { stopReason: 'error', output: [], code: 'RATE_LIMIT' }), 'unavailable')
  assert.equal(selected.length, 2)
  assert.equal(prompts.length, 2)
  assert.equal(notices.length, 1)
  assert.equal(retry.has('child-1'), false)
  assert.match(notices[0].text, /已自动回退 2 次/)
  assert.match(notices[0].text, /失败代码：RATE_LIMIT/)
  assert.match(notices[0].text, /按情形表选模/)
  assert.doesNotMatch(notices[0].text, /自动回退候选：/)
  assert.equal(diagnostics.length, 3)
  assert.equal(diagnostics[2][1].fallbackCount, 2)
  assert.equal(diagnostics[2][1].activeRoute.model, 'm3')
})

test('自动回退按顺序尝试候选：selectModel 抛错或返回 false 记录 triedRoute、告警并继续下一个', async () => {
  const warnings = []
  const selected = []
  const active = { provider: 'p1', model: 'm1' }
  const bad1 = { provider: 'bad1', model: 'm1' }
  const bad2 = { provider: 'bad2', model: 'm2' }
  const good = { provider: 'p3', model: 'm3' }
  const { retry, prompts, notices } = harness({
    warn: (message) => warnings.push(message),
    resolvePolicy: () => ({ workerFallbackEnabled: true, workerFallbackMode: 'auto', fallbackRoutes: [active, bad1, bad2, good, good] }),
    selectModel: async (...args) => {
      selected.push(args)
      if (args[2].provider === 'bad1') throw new Error('model missing')
      if (args[2].provider === 'bad2') return false
      return { ok: true }
    },
  })
  retry.track('child-1', { parentId: 'parent-1', activeRoute: active })
  assert.equal(await retry.settle('child-1', { stopReason: 'error', output: [], code: 'MODEL_UNAVAILABLE' }), 'fallback')
  assert.deepEqual(selected, [['parent-1', 'child-1', bad1], ['parent-1', 'child-1', bad2], ['parent-1', 'child-1', good]])
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /^orchestrator: retry: cannot switch subagent child-1 to bad1\/m1: model missing$/)
  assert.match(warnings[1], /^orchestrator: retry: cannot switch subagent child-1 to bad2\/m2: model unavailable$/)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0].text, /p3\/m3/)
  assert.equal(notices.length, 0)
  const record = retry.exportChildRecord('child-1').records[0]
  assert.deepEqual(record.activeRoute, good)
  assert.equal(record.fallbackCount, 1)
  assert.deepEqual(record.triedRoutes, [bad1, bad2, active])
})

test('自动回退已成功切换但提示投递失败时清理记录、告警并唤醒父代理', async () => {
  const prompts = []
  let diagnostics = 0
  const { retry, notices, warnings } = harness({
    deliver: async (...args) => { prompts.push(args); throw new Error('fallback wake failed') },
    resolvePolicy: () => ({ workerFallbackEnabled: true, workerFallbackMode: 'auto', fallbackRoutes: [{ provider: 'p2', model: 'm2' }] }),
    selectModel: async () => true,
    onDiagnostic: () => { diagnostics += 1 },
  })
  retry.track('child-1', { parentId: 'parent-1', activeRoute: { provider: 'p1', model: 'm1' } })
  assert.equal(await retry.settle('child-1', { stopReason: 'error', output: [], code: 'QUOTA' }), 'retry-failed')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0][0], 'parent-1')
  assert.equal(prompts[0][1], 'child-1')
  assert.match(prompts[0][2], /插件自动回退（第 1 次）/)
  assert.equal(diagnostics, 1)
  assert.equal(notices.length, 1)
  assert.match(notices[0].text, /无法把重试提示送到它：fallback wake failed/)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /^orchestrator: retry: cannot wake subagent child-1 after fallback: fallback wake failed$/)
  assert.equal(retry.has('child-1'), false)
})

test('manual 模式不调用 selectModel，耗尽/禁用/缺少回调时通知保留可用的白名单候选', async () => {
  const policy = { workerFallbackEnabled: true, workerFallbackMode: 'manual', fallbackRoutes: [{ provider: 'p2', model: 'm2' }, { provider: 'p3', model: 'm3' }] }
  let selectCalls = 0
  const manual = harness({ resolvePolicy: () => policy, selectModel: async () => { selectCalls += 1; return true } })
  manual.retry.track('child-1', { parentId: 'parent-1', activeRoute: { provider: 'p1', model: 'm1' } })
  assert.equal(await manual.retry.settle('child-1', { stopReason: 'error', output: [], code: 'RATE_LIMIT', status: 429 }), 'unavailable')
  assert.equal(selectCalls, 0)
  assert.equal(manual.prompts.length, 0)
  assert.equal(manual.notices.length, 1)
  const manualNotice = manual.notices[0].text
  assert.match(manualNotice, /1 次快速断联/)
  assert.match(manualNotice, /失败代码：RATE_LIMIT；失败状态码：429；已自动回退 0 次；原因：RATE_LIMIT。/)
  assert.match(manualNotice, /自动回退候选：p2\/m2、p3\/m3。/)
  assert.match(manualNotice, /delegate_status\(action: "edit", childId: "child-1", provider, model\)/)
  assert.match(manualNotice, /按情形表选模.*退役后重新派发/)

  const disabled = harness({
    resolvePolicy: () => ({ workerFallbackEnabled: false, workerFallbackMode: 'auto', fallbackRoutes: [{ provider: 'p2', model: 'm2' }] }),
    selectModel: async () => assert.fail('回退总开关关闭时绝不能切换模型'),
  })
  disabled.retry.track('child-1', { parentId: 'parent-1', activeRoute: { provider: 'p1', model: 'm1' } })
  assert.equal(await disabled.retry.settle('child-1', { stopReason: 'error', output: [], code: 'QUOTA' }), 'unavailable')
  assert.equal(disabled.prompts.length, 0)
  assert.equal(disabled.notices.length, 1)
  assert.match(disabled.notices[0].text, /按情形表选模/)
  assert.doesNotMatch(disabled.notices[0].text, /p2\/m2/)

  const noSelect = harness({ resolvePolicy: () => ({ ...policy, workerFallbackMode: 'auto' }) })
  noSelect.retry.track('child-1', { parentId: 'parent-1', activeRoute: { provider: 'p1', model: 'm1' } })
  assert.equal(await noSelect.retry.settle('child-1', { stopReason: 'error', output: [], code: 'RATE_LIMIT' }), 'unavailable')
  assert.equal(noSelect.prompts.length, 0)
  assert.equal(noSelect.notices.length, 1)
  assert.match(noSelect.notices[0].text, /自动回退候选：p2\/m2、p3\/m3。/)

  const notices = []
  let selected = 0
  const noDeliver = createRetry({
    now: () => 0, wakeParent: async (...args) => { notices.push(args) },
    resolvePolicy: () => ({ workerFallbackEnabled: true, workerFallbackMode: 'auto', fallbackRoutes: [{ provider: 'p2', model: 'm2' }] }),
    selectModel: async () => { selected += 1; return true }, logger: { warn() {} },
  })
  noDeliver.track('child-1', { parentId: 'parent-1', activeRoute: { provider: 'p1', model: 'm1' } })
  assert.equal(await noDeliver.settle('child-1', { stopReason: 'error', output: [], code: 'RATE_LIMIT' }), 'unavailable')
  assert.equal(selected, 0)
  assert.equal(notices.length, 1)
  assert.match(notices[0][1], /自动回退候选：p2\/m2。/)
  assert.deepEqual(notices[0][2], ['child-1'])
})

test('Stage 1 耗尽后自动进入 Stage 2，切换成功重置快速失败与同模型预算', async () => {
  const policy = { autoRetryEnabled: true, autoRetryMaxAttempts: 1, workerFallbackEnabled: true,
    workerFallbackMode: 'auto', fallbackRoutes: [{ provider: 'p2', model: 'm2' }] }
  const selected = []
  const diagnostics = []
  const { retry, clock, prompts, notices } = harness({
    resolvePolicy: () => policy,
    selectModel: async (...args) => { selected.push(args); return true },
    onDiagnostic: (childId, diagnostic) => diagnostics.push(diagnostic),
  })
  retry.track('child-1', { parentId: 'parent-1', activeRoute: { provider: 'p1', model: 'm1' } })
  clock.now = 10
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry')
  assert.equal(prompts.length, 1)
  assert.equal(selected.length, 0)
  clock.now = 20
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'fallback')
  assert.equal(prompts.length, 2)
  assert.match(prompts[0].text, /插件自动重试（第 1 次）/)
  assert.match(prompts[1].text, /插件自动回退（第 1 次）/)
  assert.match(prompts[1].text, /p2\/m2/)
  assert.deepEqual(selected, [['parent-1', 'child-1', { provider: 'p2', model: 'm2' }]])
  assert.equal(notices.length, 0)
  let record = retry.exportChildRecord('child-1').records[0]
  assert.equal(record.fallbackCount, 1)
  assert.equal(record.fastFailures, 0)
  assert.equal(record.sameModelRetries, 0)
  assert.equal(record.attemptStartedAt, 20)
  assert.equal(record.activeRoute.model, 'm2')
  assert.equal(record.lastRetryReason, 'fallback:p2/m2')
  assert.equal(record.lastRetriedAt, 20)
  assert.equal(record.triedRoutes[0].model, 'm1')
  assert.equal(diagnostics.length, 2)
  assert.equal(diagnostics[1].fallbackCount, 1)
  assert.equal(diagnostics[1].retryCount, 1)
  assert.equal(diagnostics[1].maxRetries, 1)

  clock.now = 30
  assert.equal(await retry.settle('child-1', SILENT_FAILURE), 'retry')
  assert.equal(prompts.length, 3)
  assert.match(prompts[2].text, /插件自动重试（第 1 次）/)
  record = retry.exportChildRecord('child-1').records[0]
  assert.equal(record.fastFailures, 1)
  assert.equal(record.sameModelRetries, 1)
  assert.equal(record.retries, 2)
  assert.equal(record.activeRoute.model, 'm2')
  assert.equal(record.fallbackCount, 1)
  assert.equal(diagnostics.length, 3)
})

test('新诊断字段随 exportState/exportChildRecord/hydrateState 完整往返，旧记录缺失字段取安全默认', async () => {
  const persisted = {
    records: [{ childId: 'child-1', parentId: 'parent-1', label: '任务', attemptStartedAt: 100, retries: 2, fastFailures: 1,
      sameModelRetries: 2, fallbackCount: 1, activeRoute: { provider: 'p2', model: 'm2', reasoningEffort: 'high' },
      routeSource: { kind: 'scenario', scenarioKey: '审查' }, triedRoutes: [{ provider: 'p1', model: 'm1' }],
      lastTurnEnd: { kind: 'error', code: 'RATE_LIMIT', status: 429, cancelCause: 'parent', message: 'quota' },
      turnEndConsumed: false, lastFailureCode: 'RATE_LIMIT', lastFailureStatus: 429, lastCancelCause: 'parent',
      lastRetryReason: 'fallback:p1/m1', lastRetriedAt: 150 }],
    seenRuns: ['run-1'],
  }
  const { retry } = harness()
  assert.deepEqual(retry.hydrateState(persisted, { now: 200 }), { restored: 1, skipped: 0, restoredRuns: 1 })
  assert.deepEqual(retry.exportChildRecord('child-1').records[0], persisted.records[0])
  assert.deepEqual(retry.exportState(), persisted)
  assert.equal(await retry.settle('child-1', SILENT_FAILURE, 'run-1'), 'duplicate')
  assert.equal(retry.has('child-1'), true)

  const legacy = { records: [{ childId: 'legacy', parentId: 'parent-1', label: null, attemptStartedAt: 0, retries: 1, fastFailures: 1 }], seenRuns: [] }
  const fresh = harness()
  assert.deepEqual(fresh.retry.hydrateState(legacy, { now: 0 }), { restored: 1, skipped: 0, restoredRuns: 0 })
  assert.deepEqual(fresh.retry.exportChildRecord('legacy').records[0], {
    childId: 'legacy', parentId: 'parent-1', label: null, attemptStartedAt: 0, retries: 1, fastFailures: 1,
    sameModelRetries: 0, fallbackCount: 0, activeRoute: null, routeSource: null, triedRoutes: [], lastTurnEnd: null,
    turnEndConsumed: false, lastFailureCode: null, lastFailureStatus: null, lastCancelCause: null,
    lastRetryReason: null, lastRetriedAt: null,
  })
  // 旧持久化记录的计数仍然生效：这是本窗口第 2 次快速失败，默认上限 2 仍给一次重试。
  assert.equal(await fresh.retry.settle('legacy', SILENT_FAILURE), 'retry')
  assert.match(fresh.prompts[0].text, /插件自动重试（第 2 次）/)
})

const errorNotice = (childId, extra = {}) => ({
  role: 'user', content: `子代理 ${childId} 失败`,
  source: { kind: 'subagent-settled', stopReason: 'error', senderSessionId: childId, ...extra },
})
const runtimeMessage = { role: 'user', source: { kind: 'runtime-context' }, content: '运行时上下文' }

test('静默抑唤醒：同步 register，retry 成功时剔除失败通知、仅余 runtime-context 时抑制整轮', async () => {
  let resolveOutcome
  const outcome = new Promise((resolve) => { resolveOutcome = resolve })
  const clock = { now: 0 }
  const suppressor = createWakeupSuppressor({ now: () => clock.now, ttlMs: 1000 })
  assert.equal(suppressor.register('parent-1', 'child-1', outcome), true)
  assert.equal(suppressor.size, 1)
  const notice = errorNotice('child-1')
  const original = [notice, runtimeMessage]
  let finished = false
  const pending = suppressor.filterPreStep('parent-1', original).then((result) => { finished = true; return result })
  await Promise.resolve()
  assert.equal(finished, false, 'filterPreStep 必须等待同步登记的恢复结果')
  resolveOutcome('retry')
  const result = await pending
  assert.equal(result.suppressTurn, true)
  assert.deepEqual(result.suppressedChildIds, ['child-1'])
  assert.equal(result.messages.length, 1)
  assert.equal(result.messages[0], runtimeMessage)
  assert.equal(original.length, 2, '不得修改调用方传入的消息数组')
  assert.equal(suppressor.size, 0)
  const after = await suppressor.filterPreStep('parent-1', original)
  assert.equal(after.suppressTurn, false)
  assert.equal(after.messages, original)
  assert.deepEqual(after.suppressedChildIds, [])
})

test('静默抑唤醒：fallback 成功同样抑制，无剩余消息也抑制该轮，并兼容 source.childId 回退', async () => {
  const suppressor = createWakeupSuppressor()
  assert.equal(suppressor.register('parent-1', 'child-1', Promise.resolve('fallback')), true)
  const notice = errorNotice('child-1', { senderSessionId: undefined, childId: 'child-1' })
  delete notice.source.senderSessionId
  const result = await suppressor.filterPreStep('parent-1', [notice])
  assert.deepEqual(result, { suppressTurn: true, messages: [], suppressedChildIds: ['child-1'] })
  assert.equal(suppressor.size, 0)
})

test('静默抑唤醒：仅 retry/fallback 抑制，其余结果与异常原样保留失败通知', async () => {
  for (const outcome of ['retry-failed', 'unavailable', 'terminal-no-retry', 'settled', undefined, null, { value: 'retry' }]) {
    const suppressor = createWakeupSuppressor()
    suppressor.register('parent-1', 'child-1', Promise.resolve(outcome))
    const notice = errorNotice('child-1')
    const user = { role: 'user', content: '真实用户消息' }
    const result = await suppressor.filterPreStep('parent-1', [notice, user])
    assert.equal(result.suppressTurn, false, JSON.stringify(outcome))
    assert.deepEqual(result.suppressedChildIds, [], JSON.stringify(outcome))
    assert.equal(result.messages.length, 2)
    assert.equal(result.messages[0], notice)
    assert.equal(result.messages[1], user)
    assert.equal(suppressor.size, 0, '非成功结果也必须消费待决项')
  }
  let rejectOutcome
  const outcome = new Promise((_, reject) => { rejectOutcome = reject })
  const suppressor = createWakeupSuppressor()
  suppressor.register('parent-1', 'child-1', outcome)
  const notice = errorNotice('child-1')
  const filtering = suppressor.filterPreStep('parent-1', [notice])
  rejectOutcome(new Error('settlement failed'))
  const result = await filtering
  assert.equal(result.suppressTurn, false)
  assert.deepEqual(result.suppressedChildIds, [])
  assert.equal(result.messages.length, 1)
  assert.equal(result.messages[0], notice)
  assert.equal(suppressor.size, 0)
})

test('静默抑唤醒：同批真实用户消息保留且不抑制整轮，只移除成功恢复的失败通知', async () => {
  const suppressor = createWakeupSuppressor()
  suppressor.register('parent-1', 'child-1', Promise.resolve('retry'))
  const notice = errorNotice('child-1')
  const user = { role: 'user', content: '请继续处理另一个任务' }
  const original = [runtimeMessage, notice, user]
  const result = await suppressor.filterPreStep('parent-1', original)
  assert.equal(result.suppressTurn, false)
  assert.deepEqual(result.suppressedChildIds, ['child-1'])
  assert.equal(result.messages.length, 2)
  assert.equal(result.messages[0], runtimeMessage)
  assert.equal(result.messages[1], user)
  assert.notEqual(result.messages, original)
})

test('静默抑唤醒：多个子代理并发处理，只抑制 retry/fallback，保留耗尽者的通知', async () => {
  const suppressor = createWakeupSuppressor()
  suppressor.register('parent-1', 'retried', Promise.resolve('retry'))
  suppressor.register('parent-1', 'kept', Promise.resolve('unavailable'))
  const retried = errorNotice('retried')
  const kept = errorNotice('kept')
  const original = [retried, kept, runtimeMessage]
  const result = await suppressor.filterPreStep('parent-1', original)
  assert.equal(result.suppressTurn, false)
  assert.deepEqual(result.suppressedChildIds, ['retried'])
  assert.equal(result.messages.length, 2)
  assert.equal(result.messages[0], kept)
  assert.equal(result.messages[1], runtimeMessage)
  assert.equal(suppressor.size, 0)
})

test('静默抑唤醒：两个并发 filterPreStep 共享同一待决结果，两边都抑制且只消费一次', async () => {
  let resolveOutcome
  const outcome = new Promise((resolve) => { resolveOutcome = resolve })
  const suppressor = createWakeupSuppressor()
  suppressor.register('parent-1', 'child-1', outcome)
  const notice = errorNotice('child-1')
  const first = suppressor.filterPreStep('parent-1', [notice])
  const second = suppressor.filterPreStep('parent-1', [notice])
  await Promise.resolve()
  resolveOutcome('fallback')
  const [left, right] = await Promise.all([first, second])
  for (const result of [left, right]) {
    assert.equal(result.suppressTurn, true)
    assert.deepEqual(result.suppressedChildIds, ['child-1'])
    assert.deepEqual(result.messages, [])
  }
  assert.equal(suppressor.size, 0)
})

test('静默抑唤醒：只对匹配 parentId 的失败通知等待，其他通知不消费待决项', async () => {
  const suppressor = createWakeupSuppressor()
  suppressor.register('parent-1', 'child-1', Promise.resolve('retry'))
  const completed = { role: 'user', source: { kind: 'subagent-settled', stopReason: 'completed', senderSessionId: 'child-1' } }
  const first = await suppressor.filterPreStep('parent-1', [completed])
  assert.equal(first.messages[0], completed)
  assert.equal(first.suppressTurn, false)
  const otherChild = errorNotice('someone-else')
  const wrongParent = await suppressor.filterPreStep('parent-2', [otherChild])
  assert.equal(wrongParent.messages.length, 1)
  assert.equal(wrongParent.messages[0], otherChild)
  assert.equal(wrongParent.suppressTurn, false)
  assert.equal(suppressor.size, 1)
  const other = await suppressor.filterPreStep('parent-1', [otherChild])
  assert.equal(other.messages[0], otherChild)
  assert.equal(other.suppressTurn, false)
  assert.equal(suppressor.size, 1, '未引用的通知不得消费待决项')
  const retried = errorNotice('child-1')
  const result = await suppressor.filterPreStep('parent-1', [retried])
  assert.equal(result.suppressTurn, true)
  assert.equal(suppressor.size, 0)
})

test('静默抑唤醒：TTL 过期自动清理，clear 清理指定父或全部，非法登记被拒绝', async () => {
  const clock = { now: 0 }
  const suppressor = createWakeupSuppressor({ now: () => clock.now, ttlMs: 100 })
  assert.equal(suppressor.register('', 'c', Promise.resolve('retry')), false)
  assert.equal(suppressor.register('p', '', Promise.resolve('retry')), false)
  assert.equal(suppressor.size, 0)
  suppressor.register('p', 'c', Promise.resolve('retry'))
  suppressor.register('p', 'd', Promise.resolve('fallback'))
  suppressor.register('q', 'e', Promise.resolve('retry'))
  assert.equal(suppressor.size, 3)
  suppressor.register('p', 'c', Promise.resolve('unavailable'))
  assert.equal(suppressor.size, 3, '同一子代理覆盖登记而不是累加')
  suppressor.clear('p')
  assert.equal(suppressor.size, 1)
  const messages = [errorNotice('c')]
  const cleared = await suppressor.filterPreStep('p', messages)
  assert.equal(cleared.messages, messages)
  assert.equal(cleared.suppressTurn, false)
  suppressor.clear()
  assert.equal(suppressor.size, 0)
  clock.now = 0
  suppressor.register('p', 'c', Promise.resolve('retry'))
  clock.now = 99
  const alive = await suppressor.filterPreStep('p', [errorNotice('c')])
  assert.equal(alive.suppressTurn, true)
  assert.equal(suppressor.size, 0)
  clock.now = 0
  suppressor.register('p', 'c', Promise.resolve('retry'))
  clock.now = 100
  const expiredMessages = [errorNotice('c')]
  const expired = await suppressor.filterPreStep('p', expiredMessages)
  assert.equal(expired.suppressTurn, false)
  assert.equal(expired.messages, expiredMessages)
  assert.equal(suppressor.size, 0)
})

const abortedNotice = (childId, extra = {}) => ({
  role: 'user', content: `子代理 ${childId} 已中止`,
  source: { kind: 'subagent-settled', stopReason: 'aborted', senderSessionId: childId, ...extra },
})

test('静默抑唤醒 aborted：interrupted 与 user-aborted 抑制，keep 等结果原样保留', async () => {
  const aborted = createWakeupSuppressor()
  assert.equal(aborted.register('p', 'c1', Promise.resolve('interrupted'), { stopReason: 'aborted' }), true)
  const notice1 = abortedNotice('c1')
  assert.deepEqual(await aborted.filterPreStep('p', [notice1]),
    { suppressTurn: true, messages: [], suppressedChildIds: ['c1'] })
  assert.equal(aborted.size, 0)

  aborted.register('p', 'c2', Promise.resolve('user-aborted'), { stopReason: 'aborted' })
  assert.deepEqual(await aborted.filterPreStep('p', [abortedNotice('c2')]),
    { suppressTurn: true, messages: [], suppressedChildIds: ['c2'] })

  for (const outcome of ['keep', 'retry', 'fallback', 'settled', undefined, null]) {
    const suppressor = createWakeupSuppressor()
    suppressor.register('p', 'c3', Promise.resolve(outcome), { stopReason: 'aborted' })
    const kept = abortedNotice('c3')
    const result = await suppressor.filterPreStep('p', [kept])
    assert.equal(result.suppressTurn, false, String(outcome))
    assert.deepEqual(result.suppressedChildIds, [], String(outcome))
    assert.equal(result.messages[0], kept, String(outcome))
    assert.equal(suppressor.size, 0, '非抑制结果也必须消费待决项')
  }
})

test('静默抑唤醒 aborted：与 error 分桶隔离，互不串吞', async () => {
  const suppressor = createWakeupSuppressor()
  suppressor.register('p', 'c', Promise.resolve('interrupted'), { stopReason: 'aborted' })
  assert.equal(suppressor.register('p', 'c', Promise.resolve('retry'), { stopReason: 'error' }), true)
  assert.equal(suppressor.size, 2, '同子代理两种 stopReason 分别占桶')
  // error 通知只消费 error 桶，aborted 桶保持待决。
  const failed = errorNotice('c')
  const failedResult = await suppressor.filterPreStep('p', [failed])
  assert.equal(failedResult.suppressTurn, true)
  assert.equal(suppressor.size, 1)
  // aborted 通知只消费 aborted 桶。
  const aborted = abortedNotice('c')
  const abortedResult = await suppressor.filterPreStep('p', [aborted])
  assert.equal(abortedResult.suppressTurn, true)
  assert.equal(suppressor.size, 0)

  // error 桶的 outcome 不会抑制 aborted 通知，反之亦然。
  const crossed = createWakeupSuppressor()
  crossed.register('p', 'c', Promise.resolve('retry'), { stopReason: 'error' })
  const abortedOnly = abortedNotice('c')
  assert.equal((await crossed.filterPreStep('p', [abortedOnly])).suppressTurn, false)
  assert.equal(crossed.size, 1, '未引用的 aborted 通知不消费 error 桶')
  crossed.register('p', 'c', Promise.resolve('interrupted'), { stopReason: 'aborted' })
  const mixed = [errorNotice('c'), abortedNotice('c')]
  const mixedResult = await crossed.filterPreStep('p', mixed)
  assert.deepEqual(mixedResult, { suppressTurn: true, messages: [], suppressedChildIds: ['c'] })
})

test('静默抑唤醒 aborted：completed 与未知 stopReason 不拦截，同批真实用户消息仅剥离', async () => {
  const suppressor = createWakeupSuppressor()
  suppressor.register('p', 'c', Promise.resolve('interrupted'), { stopReason: 'aborted' })
  const completed = { role: 'user', source: { kind: 'subagent-settled', stopReason: 'completed', senderSessionId: 'c' } }
  const first = await suppressor.filterPreStep('p', [completed])
  assert.equal(first.suppressTurn, false)
  assert.equal(first.messages[0], completed)
  assert.equal(suppressor.size, 1, 'completed 竞态不消费 aborted 令牌')

  const aborted = abortedNotice('c')
  const user = { role: 'user', content: '暂停，先休息', source: { kind: 'user' } }
  const mixedResult = await suppressor.filterPreStep('p', [aborted, user, runtimeMessage])
  assert.equal(mixedResult.suppressTurn, false, '真实用户消息仍保留整轮')
  assert.deepEqual(mixedResult.suppressedChildIds, ['c'])
  assert.deepEqual(mixedResult.messages, [user, runtimeMessage])
  assert.equal(suppressor.size, 0)
})

test('静默抑唤醒 aborted：abortedTtlMs 独立 TTL，clearChild 清理指定或两类桶', async () => {
  const clock = { now: 0 }
  const suppressor = createWakeupSuppressor({ now: () => clock.now, ttlMs: 100, abortedTtlMs: 500 })
  suppressor.register('p', 'c', Promise.resolve('retry'), { stopReason: 'error' })
  suppressor.register('p', 'c', Promise.resolve('interrupted'), { stopReason: 'aborted' })
  clock.now = 150
  assert.equal(suppressor.size, 1, 'error 桶过期而 aborted 桶仍存活')
  assert.equal((await suppressor.filterPreStep('p', [abortedNotice('c')])).suppressTurn, true)
  assert.equal(suppressor.size, 0)

  clock.now = 0
  suppressor.register('p', 'c', Promise.resolve('retry'))
  suppressor.register('p', 'c', Promise.resolve('interrupted'), { stopReason: 'aborted' })
  assert.equal(suppressor.clearChild('p', 'c', 'aborted'), true)
  assert.equal(suppressor.size, 1, '指定 stopReason 仅清 aborted 桶')
  assert.equal(suppressor.clearChild('p', 'c'), true)
  assert.equal(suppressor.size, 0, '省略 stopReason 时清理两类桶并回收空 parent')
  assert.equal(suppressor.clearChild('p', 'missing'), false)
  assert.equal(suppressor.register('p', 'c', Promise.resolve('interrupted'), { stopReason: 'weird' }), false)

  // 默认 abortedTtlMs 比 ttlMs 更宽裕。
  const defaults = createWakeupSuppressor()
  defaults.register('p', 'c', Promise.resolve('interrupted'), { stopReason: 'aborted' })
  const defaultsClock = createWakeupSuppressor({ now: () => 58_000, ttlMs: 30_000, abortedTtlMs: 60_000 })
  defaultsClock.register('p', 'c', Promise.resolve('interrupted'), { stopReason: 'aborted' })
  assert.equal(defaultsClock.size, 1)
  clock.now = 58_000
  const stillAlive = createWakeupSuppressor({ now: () => 58_000 })
  stillAlive.register('p', 'c', Promise.resolve('interrupted'), { stopReason: 'aborted' })
  assert.equal(stillAlive.size, 1, '默认 aborted 令牌在 58s 仍存活')
  void defaults
})
