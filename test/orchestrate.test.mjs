import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { LIMITS, ORCHESTRATE_TOOL, TOOL_GUIDANCE_SECTION_PREFIX, disabledToolMessage } from '../lib/api.js'
import {
  ORCHESTRATE_CALL_DEDUPE_LIMIT,
  buildStagePrompt,
  collectText,
  createOrchestrateTool as createRealOrchestrateTool,
  parseOrchestrateArgs,
  readStageOutput,
  runOrchestration,
} from '../lib/orchestrate.js'
import { createWriteLeases } from '../lib/write-lease.js'
import { toolGuidanceFor } from '../lib/rules.js'
import { WRITE_SCOPE_TOOL_CODES, WriteScopeError } from '../lib/write-scope-tool.js'
import { createBatchResults } from '../lib/batch-results.js'
import { createDelegateStatusTool } from '../lib/delegate-status.js'
import {
  HANDOFF_RECENCY_REMINDER, HANDOFF_RECENCY_REMINDER_COLLAB, HANDOFF_RECENCY_REMINDER_COLLAB_EN, handoffRecencyReminder,
} from '../lib/turn-control.js'

const ROUTE = { provider: 'nexus-deepseek', model: 'deepseek-v4.1-flash' }
/** Test config hint: the official default route the fixture stands for. */
const DEFAULT_ROUTE = Symbol('test default route')
/**
 * Test config: only `workerReasoningEffort` is real plugin config. The provider/model pair
 * describes the official default route the host provides, injected as a resolver below.
 */
const cfg = (provider = ROUTE.provider, model = ROUTE.model, effort = '') => {
  const normalized = effort.trim().toLowerCase() === 'off' ? '' : effort.trim()
  const config = { workerReasoningEffort: { get: () => effort } }
  Object.defineProperty(config, DEFAULT_ROUTE, {
    value: provider === '' || model === '' ? undefined : {
      provider, model, ...(normalized === '' ? {} : { reasoningEffort: normalized }),
    },
  })
  return config
}
/** Build the tool; a fixture's official default route becomes its resolver unless a test overrides it. */
const createOrchestrateTool = (options) => {
  const hinted = options.config?.[DEFAULT_ROUTE]
  const withDefault = hinted === undefined || options.resolveDefaultRoute !== undefined
    ? options
    : { ...options, resolveDefaultRoute: () => ({ ...hinted }) }
  return createRealOrchestrateTool({ results: createBatchResults(), ...withDefault })
}
// The merged A2 dispatch policy requires a workspace root; the mock workspace is
// C:/repo, matching TEST_SCOPE. A missing-cwd case below passes its own bare exec.
const exec = (signal = new AbortController().signal) => ({ agent: { id: 'main' }, signal, cwd: 'C:/repo' })
/** An absolute declaration, so no batch in this file needs a `cwd` to resolve it. */
const TEST_SCOPE = ['C:/repo/src/test.js']
const tool = (
  config = cfg(),
  subagents = { resolveMaxDepth: () => 3, startActivation: async () => ({}) },
  leases = createWriteLeases(),
) => {
  const definition = createOrchestrateTool({
    defineTool: (d) => d, subagents, config, leases,
    // The merged A2 policy requires a workspace root for the mock C:/repo scope;
    // an explicit exec.cwd (the live-cwd route test) is its own root.
    getWorkspaceRoot: (runExec) => runExec?.cwd ?? 'C:/repo',
  })
  // `writeScope` is required now, so every batch call in this file carries one. The
  // missing-declaration case drives `createOrchestrateTool` directly instead.
  return {
    ...definition,
    execute: (args, runExec) => definition.execute({ writeScope: TEST_SCOPE, ...args }, runExec),
  }
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, timeoutMs = 1500) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition')
    await delay(5)
  }
}

/** Parse the item/stage numbers out of the activation label the tool builds. */
const itemOf = (spec) => Number(/item (\d+)\//.exec(spec.label)[1]) - 1
const stageOf = (spec) => Number(/stage (\d+)\//.exec(spec.label)[1]) - 1

/**
 * A subagent service whose handler runs one worker. `result` is a promise, as in
 * the host contract, so the tool's own maxConcurrency is what bounds live workers.
 */
function trackedSubagents(handler) {
  const calls = []
  const disposed = []
  let active = 0
  let maxActive = 0
  const subagents = {
    resolveMaxDepth: () => 3,
    async startActivation(spec) {
      const index = calls.length
      calls.push(spec)
      const result = (async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        try {
          return await handler(spec, index)
        } finally {
          active -= 1
        }
      })()
      return {
        childId: `child-${index + 1}`,
        agentName: `worker-${index + 1}`,
        result,
        dispose: async () => {
          disposed.push(index)
        },
      }
    },
  }
  return { subagents, calls, disposed, maxActive: () => maxActive }
}

const textResult = (text) => ({ output: [{ type: 'text', text }], stopReason: 'completed' })

test('createOrchestrateTool requires a complete batch results store synchronously', () => {
  const base = { defineTool: (d) => d, subagents: {}, config: cfg(), leases: createWriteLeases() }
  const isRequiredError = (error) => error instanceof TypeError &&
    error.message === 'createOrchestrateTool requires a batch results store (results)'
  assert.throws(() => createRealOrchestrateTool(base), isRequiredError)
  for (const results of [
    undefined,
    null,
    {},
    { open: 1, begin: () => {}, record: () => {}, finish: () => {} },
    { open: () => {}, begin: () => {}, record: () => {} },
    { open: () => {}, begin: () => {}, record: () => {}, finish: null },
  ]) {
    assert.throws(() => createRealOrchestrateTool({ ...base, results }), isRequiredError)
  }
  assert.doesNotThrow(() => createRealOrchestrateTool({ ...base, results: createBatchResults() }))
})

test('the tool is named orchestrate, takes optional route overrides and defaults maxConcurrency to 3', () => {
  const definition = tool()
  assert.match(definition.parameters.maxConcurrency.description, /1–16，默认 3/)
  assert.equal(parseOrchestrateArgs({ items: [1], stages: [{ name: 's', prompt: 'p' }], maxConcurrency: 16 }).maxConcurrency, 16)
  assert.equal(definition.name, ORCHESTRATE_TOOL)
  assert.equal(definition.isConcurrencySafe(), true)
  assert.deepEqual(Object.keys(definition.parameters).sort(), [
    'agent_preset',
    'background',
    'cwd',
    'isolation',
    'items',
    'maxConcurrency',
    'model',
    'provider',
    'readOnly',
    'reasoning_effort',
    'stages',
    'team_task_id',
    'writeScope',
  ])
  for (const key of ['provider', 'model', 'reasoning_effort']) {
    assert.equal('required' in definition.parameters[key], false)
  }
  for (const key of ['provider', 'model', 'reasoning_effort']) {
    assert.equal(definition.parameters[key].type, 'string')
    assert.equal(Object.hasOwn(definition.parameters[key], 'description'), false, 'pairing belongs to root policy')
  }
  const stageParams = definition.parameters.stages.items.properties
  for (const key of ['provider', 'model', 'reasoning_effort']) {
    assert.equal(stageParams[key].type, 'string')
    assert.equal('required' in stageParams[key], false)
  }
  assert.match(definition.parameters.stages.description, /阶段路由和预设优先于批次/)
  for (const key of ['provider', 'model']) {
    assert.equal(Object.hasOwn(stageParams[key], 'description'), false, 'stages already defines precedence')
  }
  assert.equal(stageParams.reuse.type, 'boolean')
  assert.equal('required' in definition.parameters.writeScope, false)
  assert.equal('default' in definition.parameters.writeScope, false)
  assert.equal(definition.parameters.writeScope.type, 'array')
  assert.equal(definition.parameters.writeScope.items.type, 'string')
  assert.equal(definition.parameters.readOnly.default, false)
  assert.match(definition.parameters.writeScope.description, /^写任务必填/)
  assert.match(definition.parameters.writeScope.description, /shared 整批一租约.*每项独立租用/)
  assert.deepEqual(
    parseOrchestrateArgs({ items: [1], stages: [{ name: 's', prompt: 'p' }], writeScope: ['src/a.js'] }),
    {
      cwd: undefined,
      items: [1],
      stages: [{ name: 's', prompt: 'p' }],
      maxConcurrency: 3,
      writeScope: ['src/a.js'],
      readOnly: false,
    },
  )
  assert.equal(parseOrchestrateArgs({ cwd: '  work  ', items: [1], stages: [{ name: 's', prompt: 'p' }] }).cwd, 'work')
  assert.equal(LIMITS.items.max, 64)
  assert.equal(LIMITS.stages.max, 8)
})

test('every worker uses the resolved default route, caller delivery and never receives outputSchema', async () => {
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }
  const { subagents, calls } = trackedSubagents(async (spec) =>
    textResult(stageOf(spec) === 1 ? '{"ok":true}' : 'done'))
  const definition = tool(cfg(), subagents)
  const cwd = path.resolve('repo')
  const result = await definition.execute(
    {
      cwd: 'work',
      writeScope: [path.join(cwd, 'src', 'test.js')],
      items: [{ id: 1 }, { id: 2 }],
      stages: [
        { name: 'first', prompt: 'do it' },
        { name: 'second', prompt: 'check it', schema },
      ],
    },
    // The relative `cwd` is resolved against the parent's directory for the scope.
    { ...exec(), cwd },
  )
  assert.equal(result.errors.length, 0)
  assert.deepEqual(result.results.map((entry) => entry.output), [{ ok: true }, { ok: true }])
  assert.equal(calls.length, 4)
  for (const spec of calls) {
    assert.equal(spec.provider, 'spawn')
    assert.equal(spec.delivery, 'caller')
    // DSH >= 0.2.2-rc.2 reads the spec flat: no `request` wrapper, no `name`.
    assert.deepEqual(spec.agentOptions, ROUTE)
    assert.deepEqual(spec.parent, { id: 'main' })
    assert.equal(spec.cwd, 'work')
    assert.equal(spec.maxDepth, 3)
    assert.equal(JSON.stringify(spec).includes('"provider":"nexus-deepseek"'), true)
    assert.equal('request' in spec, false)
    assert.equal('name' in spec, false)
    assert.equal('outputSchema' in spec, false)
    assert.equal(spec.prompt[0].text.includes('structured_output'), false)
  }
})

test('without a default route residual legacy fields are ignored and workers follow the parent', async () => {
  const { subagents, calls } = trackedSubagents(async () => textResult('x'))
  const definition = createRealOrchestrateTool({
    defineTool: (d) => d,
    subagents,
    results: createBatchResults(),
    config: {
      ...cfg(),
      workerProvider: { get: () => 'legacy-provider' },
      workerModel: { get: () => 'legacy-model' },
    },
    leases: createWriteLeases(),
    getWorkspaceRoot: () => 'C:/repo',
  })
  const result = await definition.execute({
    items: [1], stages: [{ name: 's', prompt: 'p' }], writeScope: TEST_SCOPE,
  }, exec())
  assert.equal(calls.length, 1)
  assert.equal('agentOptions' in calls[0], false)
  assert.equal(result.agentsStarted, 1)
})

test('invalid arguments and stage schemas fail globally before any worker starts', async () => {
  const stage = { name: 's', prompt: 'p' }
  const cases = [
    [{ stages: [stage] }, /"items" 必须是 JSON 数组/],
    [{ items: [], stages: [stage] }, /必须包含 1\.\.64 个条目/],
    [{ items: Array.from({ length: 65 }, (_, i) => i), stages: [stage] }, /必须包含 1\.\.64 个条目/],
    [{ items: [() => 1], stages: [stage] }, /第 1 个条目（索引 0）不是无损 JSON 值/],
    [{ items: [1], stages: [] }, /必须包含 1\.\.8 个阶段/],
    [{ items: [1], stages: Array.from({ length: 9 }, (_, i) => ({ name: `s${i}`, prompt: 'p' })) }, /必须包含 1\.\.8 个阶段/],
    [{ items: [1], stages: [{ name: '', prompt: 'p' }] }, /stage 1 需要提供非空 "name"/],
    [{ items: [1], stages: [{ name: 's' }] }, /stage 1 需要提供非空 "prompt"/],
    [{ items: [1], stages: [stage], maxConcurrency: 0 }, /maxConcurrency.*1\.\.16/],
    [{ items: [1], stages: [stage], maxConcurrency: 17 }, /maxConcurrency.*1\.\.16/],
    [{ items: [1], stages: [stage], maxConcurrency: 2.5 }, /maxConcurrency.*整数/],
    [{ items: [1], stages: [stage], cwd: 7 }, /"cwd" 必须是字符串/],
    [{ items: [1], stages: [stage], cwd: '' }, /"cwd" 时必须是非空字符串/],
    [{ items: [1], stages: [stage], cwd: '   ' }, /"cwd" 时必须是非空字符串/],
    [{ items: [1], stages: [stage], cwd: '\t\n' }, /"cwd" 时必须是非空字符串/],
    [{ items: [1], stages: [stage], extra: true }, /arguments 包含未知字段 "extra"/],
    [
      { items: [1], stages: [{ ...stage, provider: 'nexus-deepseek' }] },
      /orchestrate\.stages\[0\]：覆盖子代理模型路由时必须同时提供 "provider" 和 "model"/,
    ],
    [
      { items: [1], stages: [stage, { ...stage, model: 'deepseek-v4.1-flash' }], ...ROUTE },
      /orchestrate\.stages\[1\]：覆盖子代理模型路由时必须同时提供 "provider" 和 "model"/,
    ],
    [{ items: [1], stages: [{ ...stage, foo: true }] }, /stage 1 包含未知字段 "foo"/],
    // A batch is one write unit: per-stage scope is not part of the contract, and silently
    // accepting it would promise an isolation the first version does not provide.
    [{ items: [1], stages: [{ ...stage, writeScope: ['src/a.js'] }] }, /stage 1 包含未知字段 "writeScope"/],
    [{ items: [1], stages: [{ ...stage, schema: { type: 'array' } }] }, /不支持的阶段 schema.*必须为 "object"/],
    [{ items: [1], stages: [{ ...stage, schema: { type: 'object', nope: true } }] }, /nope 不是受支持的关键字/],
  ]
  for (const [args, pattern] of cases) {
    const { subagents, calls } = trackedSubagents(async () => textResult('x'))
    await assert.rejects(() => tool(cfg(), subagents).execute(args, exec()), pattern)
    assert.equal(calls.length, 0, JSON.stringify(args))
  }
})

test('24 items fan out within maxConcurrency and keep result order', async () => {
  const { subagents, calls, maxActive } = trackedSubagents(async (spec) => {
    await delay(10)
    return textResult(`item-${itemOf(spec) + 1}`)
  })
  const items = Array.from({ length: 24 }, (_, index) => ({ n: index }))
  const result = await tool(cfg(), subagents).execute(
    { items, stages: [{ name: 'one', prompt: 'p' }], maxConcurrency: 3 },
    exec(),
  )
  assert.equal(calls.length, 24)
  assert.equal(result.kind, 'orchestration')
  assert.equal(result.agentsStarted, 24)
  assert.equal(result.errors.length, 0)
  assert.equal(result.results.length, 24)
  result.results.forEach((entry, index) => {
    assert.equal(entry.index, index)
    assert.equal(entry.output, `item-${index + 1}`)
    assert.equal(entry.stopReason, 'completed')
  })
  assert.equal(maxActive() <= 3, true, `max active ${maxActive()}`)
  assert.equal(maxActive() >= 2, true, 'workers should overlap')
})

test('a pipeline has no global barrier and feeds the previous stage output forward', async () => {
  const events = []
  let releaseSlow
  const slowGate = new Promise((resolve) => {
    releaseSlow = resolve
  })
  const { subagents, calls } = trackedSubagents(async (spec) => {
    const item = itemOf(spec)
    const stage = stageOf(spec)
    if (item === 0 && stage === 0) {
      events.push('slow-start')
      await slowGate
      events.push('slow-end')
      return textResult('slow')
    }
    if (item === 1 && stage === 1) {
      events.push('fast-stage2')
      releaseSlow()
      return textResult('fast')
    }
    return textResult(`i${item}s${stage}`)
  })

  const running = tool(cfg(), subagents).execute(
    {
      items: [{ id: 'a' }, { id: 'b' }],
      stages: [
        { name: 'extract', prompt: 'Extract.' },
        { name: 'verify', prompt: 'Verify.' },
      ],
      maxConcurrency: 4,
    },
    exec(),
  )

  let barrier = false
  try {
    await waitUntil(() => events.includes('fast-stage2'))
  } catch {
    barrier = true
  } finally {
    releaseSlow()
  }
  const result = await running
  assert.equal(barrier, false, 'item 2 stage 2 must start before item 1 stage 1 finishes')
  assert.equal(events.indexOf('fast-stage2') < events.indexOf('slow-end'), true)

  const stage2 = calls.find((spec) => itemOf(spec) === 1 && stageOf(spec) === 1)
  assert.match(stage2.prompt[0].text, /Verify\./)
  assert.match(stage2.prompt[0].text, /"id":"b"/)
  assert.match(stage2.prompt[0].text, /上一阶段 "extract" 输出 \(JSON\):/)
  assert.match(stage2.prompt[0].text, /"i1s0"/)
  assert.equal(result.results[1].output, 'fast')
})

test('schema stages parse strict JSON text from completed workers and never pass outputSchema', async () => {
  const schema = { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'], additionalProperties: false }
  const { subagents, calls } = trackedSubagents(async () => ({
    output: [{ type: 'text', text: '{"ans' }, { type: 'text', text: 'wer":7}' }],
    stopReason: 'completed',
  }))
  const result = await tool(cfg(), subagents).execute(
    { items: [1], stages: [{ name: 's', prompt: 'p', schema }] },
    exec(),
  )
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.results[0].output, { answer: 7 })
  assert.equal('outputSchema' in calls[0], false)
  assert.equal(calls[0].prompt[0].text.includes(JSON.stringify(schema)), true)
  assert.equal(calls[0].prompt[0].text.includes('structured_output'), false)
  assert.match(calls[0].prompt[0].text, /本阶段只输出符合以下 JSON Schema 的严格 JSON 对象/)
  assert.match(calls[0].prompt[0].text, /不要解释、不要 Markdown、不要代码块/)
})

test('residual result.structured is ignored in favor of completed worker text', async () => {
  const schema = { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'], additionalProperties: false }
  const invalidStructured = trackedSubagents(async () => ({
    ...textResult('{"answer":7}'),
    structured: { answer: 'bad' },
  }))
  let result = await tool(cfg(), invalidStructured.subagents).execute(
    { items: [1], stages: [{ name: 's', prompt: 'p', schema }] },
    exec(),
  )
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.results[0].output, { answer: 7 })

  const conflictingStructured = trackedSubagents(async () => ({
    ...textResult('{"answer":7}'),
    structured: { answer: 42 },
  }))
  result = await tool(cfg(), conflictingStructured.subagents).execute(
    { items: [1], stages: [{ name: 's', prompt: 'p', schema }] },
    exec(),
  )
  assert.deepEqual(result.results[0].output, { answer: 7 })

  const emptyTextOnlyStructured = trackedSubagents(async () => ({
    output: [],
    stopReason: 'completed',
    structured: { answer: 42 },
  }))
  result = await tool(cfg(), emptyTextOnlyStructured.subagents).execute(
    { items: [1], stages: [{ name: 's', prompt: 'p', schema }] },
    exec(),
  )
  assert.equal(result.results[0], null)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0].message, /不是严格 JSON/)

  assert.equal(
    readStageOutput({}, { ...textResult('plain text'), structured: { answer: 42 } }),
    'plain text',
  )
})

test('stopReason other than completed is rejected even with strict JSON text or residual structured', async () => {
  const schema = { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'], additionalProperties: false }
  for (const stopReason of ['error', 'aborted', 'max-tokens', 'refusal', 'timeout', undefined]) {
    for (const withStructured of [false, true]) {
      const { subagents, calls } = trackedSubagents(async () => ({
        output: [{ type: 'text', text: '{"answer":7}' }],
        stopReason,
        ...(withStructured ? { structured: { answer: 7 } } : {}),
      }))
      const result = await tool(cfg(), subagents).execute(
        { items: [1], stages: [{ name: 's', prompt: 'p', schema }] },
        exec(),
      )
      assert.equal(result.results[0], null, `${stopReason} withStructured=${withStructured}`)
      assert.equal(result.errors.length, 1)
      assert.match(result.errors[0].message, /worker 在完成本阶段前以 .* 原因停止/)
      assert.equal(result.errors[0].message.includes(`"${String(stopReason)}"`), true)
      assert.equal('outputSchema' in calls[0], false)
    }
  }
  assert.throws(
    () => readStageOutput({ schema }, { ...textResult('{"answer":7}'), stopReason: 'error', structured: { answer: 7 } }),
    /以 "error" 原因停止/,
  )
})

test('completed schema stages reject non-JSON or schema-mismatched text without echoing worker text', async () => {
  const schema = { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'], additionalProperties: false }
  const cases = [
    ['ANSWER: 7', /不是严格 JSON/],
    ['{"answer":', /不是严格 JSON/],
    ['```json\n{"answer":7}\n```', /不是严格 JSON/],
    ['{"answer":7} trailing words', /不是严格 JSON/],
    ['', /不是严格 JSON/],
    ['null', /文本结果不符合本阶段 schema/],
    ['[7]', /文本结果不符合本阶段 schema/],
    ['{"answer":"seven"}', /文本结果不符合本阶段 schema/],
    ['{"nope":1}', /文本结果不符合本阶段 schema/],
    ['{"answer":7,"extra":1}', /文本结果不符合本阶段 schema/],
  ]
  for (const [text, pattern] of cases) {
    const { subagents } = trackedSubagents(async () => textResult(text))
    const result = await tool(cfg(), subagents).execute(
      { items: [1], stages: [{ name: 's', prompt: 'p', schema }] },
      exec(),
    )
    assert.equal(result.results[0], null, JSON.stringify(text))
    assert.equal(result.errors.length, 1, JSON.stringify(text))
    assert.match(result.errors[0].message, pattern)
    if (text !== '') {
      assert.equal(result.errors[0].message.includes(text), false, 'the worker text must not leak into the error')
    }
  }
})

test('non-JSON text or a schema mismatch fails that item', async () => {
  const schema = { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'], additionalProperties: false }
  const notJson = trackedSubagents(async () => textResult('not json'))
  let result = await tool(cfg(), notJson.subagents).execute(
    { items: [1], stages: [{ name: 's', prompt: 'p', schema }] },
    exec(),
  )
  assert.equal(result.results[0], null)
  assert.match(result.errors[0].message, /不是严格 JSON/)

  const mismatch = trackedSubagents(async () => textResult('{"answer":"x"}'))
  result = await tool(cfg(), mismatch.subagents).execute(
    { items: [1], stages: [{ name: 's', prompt: 'p', schema }] },
    exec(),
  )
  assert.equal(result.results[0], null)
  assert.match(result.errors[0].message, /文本结果不符合本阶段 schema/)
})

test('one failing item is isolated, later stages for it are skipped and order is kept', async () => {
  const { subagents, calls } = trackedSubagents(async (spec) => {
    if (itemOf(spec) === 1 && stageOf(spec) === 1) return { output: [], stopReason: 'error' }
    return textResult(`i${itemOf(spec)}s${stageOf(spec)}`)
  })
  const result = await tool(cfg(), subagents).execute(
    {
      items: ['a', 'b', 'c'],
      stages: [
        { name: 'first', prompt: 'p1' },
        { name: 'second', prompt: 'p2' },
        { name: 'third', prompt: 'p3' },
      ],
      maxConcurrency: 4,
    },
    exec(),
  )
  assert.equal(result.results[0].output, 'i0s2')
  assert.equal(result.results[1], null)
  assert.equal(result.results[2].output, 'i2s2')
  assert.deepEqual(result.errors, [
    { index: 1, stage: 'second', message: 'worker 在完成本阶段前以 "error" 原因停止' },
  ])
  // Item 1 stops after the failing stage: 3 first + 3 second + 2 third calls.
  assert.equal(calls.length, 8)
  assert.equal(calls.filter((spec) => itemOf(spec) === 1).length, 2)
  assert.equal(result.agentsStarted, 8)
})

test('a worker that fails to start is isolated like any other item failure', async () => {
  let starts = 0
  const subagents = {
    resolveMaxDepth: () => 3,
    async startActivation() {
      const index = starts
      starts += 1
      if (index === 1) throw new Error('spawn failed')
      return { childId: `child-${index}`, result: Promise.resolve(textResult('ok')), dispose: async () => {} }
    },
  }
  const result = await tool(cfg(), subagents).execute(
    { items: ['a', 'b', 'c'], stages: [{ name: 's', prompt: 'p' }], maxConcurrency: 1 },
    exec(),
  )
  assert.equal(result.results[0].output, 'ok')
  assert.equal(result.results[1], null)
  assert.equal(result.results[2].output, 'ok')
  assert.deepEqual(result.errors, [{ index: 1, stage: 's', message: 'spawn failed' }])
  assert.equal(result.agentsStarted, 2)
})

test('aborting stops new dispatch, clears running workers and rejects the call', async () => {
  const ac = new AbortController()
  const reason = new Error('stop now')
  const calls = []
  const disposed = []
  const subagents = {
    resolveMaxDepth: () => 3,
    async startActivation(spec) {
      const index = calls.length
      calls.push(spec)
      let settle
      const result = new Promise((resolve) => {
        settle = resolve
      })
      return {
        childId: `child-${index}`,
        result,
        dispose: async () => {
          disposed.push(index)
          settle({ output: [], stopReason: 'aborted' })
        },
      }
    },
  }
  const running = tool(cfg(), subagents).execute(
    { items: ['a', 'b', 'c'], stages: [{ name: 's', prompt: 'p' }], maxConcurrency: 1 },
    { agent: { id: 'main' }, signal: ac.signal },
  )
  await waitUntil(() => calls.length === 1)
  ac.abort(reason)
  await assert.rejects(() => running, (error) => error === reason)
  assert.equal(calls.length, 1, 'queued items must not start after the abort')
  assert.deepEqual(disposed, [0], 'the running worker must be disposed')
})

test('aborting rejects immediately while startActivation is still pending', async () => {
  const ac = new AbortController()
  const reason = new Error('stop now')
  const calls = []
  let releaseStart
  const subagents = {
    resolveMaxDepth: () => 3,
    startActivation(spec) {
      calls.push(spec)
      return new Promise((resolve) => {
        releaseStart = () => resolve({ childId: 'late', result: new Promise(() => {}), dispose: async () => {} })
      })
    },
  }
  const running = tool(cfg(), subagents).execute(
    { items: ['a'], stages: [{ name: 's', prompt: 'p' }] },
    { agent: { id: 'main' }, signal: ac.signal },
  )
  await waitUntil(() => calls.length === 1)
  ac.abort(reason)
  try {
    const outcome = await Promise.race([
      running.then(() => 'resolved', (error) => error),
      delay(200).then(() => 'still-pending'),
    ])
    assert.equal(outcome, reason, 'abort must not wait for a hanging startActivation')
  } finally {
    releaseStart()
  }
  assert.equal(calls.length, 1)
})

test('a handle that resolves after the abort is disposed and never dispatched', async () => {
  const ac = new AbortController()
  const calls = []
  const disposed = []
  let releaseStart
  const subagents = {
    resolveMaxDepth: () => 3,
    startActivation(spec) {
      calls.push(spec)
      return new Promise((resolve) => {
        releaseStart = () =>
          resolve({
            childId: 'late',
            // A late handle must not leave this rejection unhandled.
            result: Promise.reject(new Error('late worker failure')),
            dispose: async () => {
              disposed.push('late')
            },
          })
      })
    },
  }
  const running = tool(cfg(), subagents).execute(
    { items: ['a'], stages: [{ name: 's', prompt: 'p' }] },
    { agent: { id: 'main' }, signal: ac.signal },
  )
  await waitUntil(() => calls.length === 1)
  ac.abort(new Error('stop'))
  await assert.rejects(() => running, /stop/)
  assert.deepEqual(disposed, [], 'a start that is still pending has nothing to dispose')
  releaseStart()
  await waitUntil(() => disposed.length === 1)
  await delay(20)
  assert.equal(calls.length, 1, 'a late handle must not dispatch a new worker')
  assert.deepEqual(disposed, ['late'], 'the late handle is disposed exactly once')
})

test('a worker stopping with reason "aborted" is an item failure, not a call abort', async () => {
  const { subagents } = trackedSubagents(async (spec) =>
    itemOf(spec) === 0 ? { output: [], stopReason: 'aborted' } : textResult('fine'),
  )
  const result = await tool(cfg(), subagents).execute(
    { items: ['a', 'b'], stages: [{ name: 's', prompt: 'p' }] },
    exec(),
  )
  assert.equal(result.results[0], null)
  assert.equal(result.results[1].output, 'fine')
  assert.match(result.errors[0].message, /以 "aborted" 原因停止/)
})

test('an oversized serialized foreground result returns a compact receipt and stores the full result', async () => {
  const big = 'x'.repeat(LIMITS.serializedResultChars + 10)
  const results = createBatchResults()
  const { subagents } = trackedSubagents(async () => textResult(big))
  const definition = createOrchestrateTool({
    defineTool: (d) => d, subagents, config: cfg(), leases: createWriteLeases(), results,
    getWorkspaceRoot: () => 'C:/repo',
  })
  const receipt = await definition.execute({
    items: [1], stages: [{ name: 's', prompt: 'p' }], writeScope: TEST_SCOPE, background: false,
  }, exec())
  assert.equal(receipt.compact, true)
  assert.equal(receipt.background, false)
  assert.equal(receipt.status, 'completed')
  assert.match(receipt.batchId, /^batch-main-/)
  assert.equal('results' in receipt, false)
  assert.equal(JSON.stringify(receipt).includes(big), false)
  assert.ok(JSON.stringify(receipt).length < 2000)
  assert.match(receipt.hint, /delegate_status/)
  let offset = 0
  let text = ''
  let last
  do {
    last = await results.read({ owner: 'main', batchId: receipt.batchId, offset })
    text += last.text
    offset = last.nextOffset === null ? offset : last.nextOffset
  } while (last.nextOffset !== null)
  assert.equal(last.totalChars, text.length)
  const stored = JSON.parse(text)
  assert.deepEqual(stored, {
    kind: 'orchestration',
    agentsStarted: 1,
    results: [{ index: 0, output: big, stopReason: 'completed' }],
    errors: [],
    details: { batchId: receipt.batchId },
  })
})

test('execute refuses a missing agent or signal before starting a worker', async () => {
  const { subagents, calls } = trackedSubagents(async () => textResult('x'))
  await assert.rejects(
    () => tool(cfg(), subagents).execute({ items: [1], stages: [{ name: 's', prompt: 'p' }] }, { signal: new AbortController().signal }),
    /orchestrate 需要调用方代理/,
  )
  await assert.rejects(
    () => tool(cfg(), subagents).execute({ items: [1], stages: [{ name: 's', prompt: 'p' }] }, { agent: {} }),
    /orchestrate 需要取消信号/,
  )
  assert.equal(calls.length, 0)
})

test('stage prompts carry the instruction, the original item and the previous output', () => {
  const first = buildStagePrompt({
    stage: { name: 'extract', prompt: 'Extract facts.' },
    stageIndex: 0,
    stageCount: 2,
    item: { id: 'a', nested: [1, 2] },
    itemIndex: 0,
    itemCount: 2,
    writeScope: TEST_SCOPE,
  })
  assert.match(first, /^Extract facts\./)
  assert.match(first, /阶段 "extract"（1\/2），条目 1\/2。/)
  assert.match(first, /原始条目 \(JSON\):\n\{"id":"a","nested":\[1,2\]\}/)
  assert.match(first, /这是第一个阶段/)
  assert.equal(first.includes('上一阶段'), false)

  const second = buildStagePrompt({
    stage: { name: 'verify', prompt: 'Verify facts.' },
    stageIndex: 1,
    stageCount: 2,
    item: { id: 'a' },
    itemIndex: 0,
    itemCount: 2,
    previous: { stageName: 'extract', output: { facts: ['x'] } },
    writeScope: TEST_SCOPE,
  })
  assert.match(second, /上一阶段 "extract" 输出 \(JSON\):\n\{"facts":\["x"\]\}/)
  assert.match(second, /在此基础上继续/)

  // Schema stages always ask for strict JSON text with the full schema inline, on fresh and continued runs alike.
  assert.equal(first.includes('structured_output'), false)
  assert.equal(second.includes('structured_output'), false)
  const stageSchema = {
    type: 'object',
    properties: { label: { type: 'string' }, score: { type: 'integer' } },
    required: ['label', 'score'],
    additionalProperties: false,
  }
  for (const continuation of [false, true]) {
    const schemaPrompt = buildStagePrompt({
      stage: { name: 'classify', prompt: 'Classify.', schema: stageSchema },
      stageIndex: 0,
      stageCount: 1,
      item: { id: 'a' },
      itemIndex: 0,
      itemCount: 1,
      writeScope: TEST_SCOPE,
      continuation,
    })
    assert.equal(schemaPrompt.includes('structured_output'), false, `continuation=${continuation}`)
    assert.equal(schemaPrompt.includes(JSON.stringify(stageSchema)), true)
    assert.match(schemaPrompt, /本阶段只输出符合以下 JSON Schema 的严格 JSON 对象/)
    assert.match(schemaPrompt, /不要解释、不要 Markdown、不要代码块/)
    // The scope constraint is always the closing paragraph of the prompt.
    assert.match(schemaPrompt, /本批次的写作用域/)
    assert.match(schemaPrompt, /声明而非授权[^]*$/)
  }
})

test('readStageOutput handles text, a missing result, an empty result and text parts', () => {
  assert.equal(readStageOutput({}, { output: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }], stopReason: 'completed' }), 'ab')
  assert.equal(collectText('plain'), 'plain')
  assert.equal(collectText([{ type: 'text', text: 'x' }, { type: 'image' }]), 'x')
  assert.throws(() => readStageOutput({}, undefined), /worker 未返回结果/)
  assert.throws(() => readStageOutput({}, { output: [], stopReason: 'error' }), /以 "error" 原因停止/)
})

test('runOrchestration can be driven directly with a plan and a declared scope', async () => {
  const { subagents, calls } = trackedSubagents(async () => textResult('direct'))
  const result = await runOrchestration({
    plan: { cwd: undefined, items: [1], stages: [{ name: 's', prompt: 'p' }], maxConcurrency: 1 },
    parent: { id: 'main' },
    defaultRoute: ROUTE,
    maxDepth: 2,
    subagents,
    signal: new AbortController().signal,
    writeScope: TEST_SCOPE,
  })
  assert.deepEqual(calls[0].agentOptions, ROUTE)
  assert.deepEqual(result, {
    kind: 'orchestration',
    agentsStarted: 1,
    results: [{ index: 0, output: 'direct', stopReason: 'completed' }],
    errors: [],
  })
})

test('an explicit provider and model apply to every worker of the call and skip the default route', async () => {
  // The resolver would fail if consulted, so the override must short-circuit it.
  const { subagents, calls } = trackedSubagents(async () => textResult('done'))
  const result = await tool(cfg(), subagents, createWriteLeases(), () => {
    throw new Error('the override must skip the default resolver')
  }).execute(
    {
      provider: 'nexus-claude',
      model: 'claude-opus-5.5',
      items: [{ id: 1 }, { id: 2 }],
      stages: [{ name: 'one', prompt: 'p' }],
    },
    exec(),
  )
  assert.equal(calls.length, 2)
  for (const spec of calls) {
    assert.deepEqual(spec.agentOptions, { provider: 'nexus-claude', model: 'claude-opus-5.5' })
  }
  assert.equal(result.agentsStarted, 2)
  assert.equal(result.errors.length, 0)
})

test('multiple items use each whole stage route before the batch or panel route', async () => {
  const strong = { provider: 'strong-provider', model: 'strong-model', reasoningEffort: 'high' }
  const light = { provider: 'light-provider', model: 'light-model' }
  const panel = { ...ROUTE, reasoningEffort: 'medium' }
  const batch = { provider: 'batch-provider', model: 'batch-model' }
  const stages = [
    {
      name: 'reason',
      prompt: 'p',
      provider: ` ${strong.provider} `,
      model: strong.model,
      reasoning_effort: ' high ',
    },
    { name: 'fallback', prompt: 'p' },
    { name: 'summarize', prompt: 'p', ...light },
  ]

  for (const [override, fallbackRoute] of [
    [{ ...batch, reasoning_effort: 'low' }, { ...batch, reasoningEffort: 'low' }],
    [batch, batch],
    [{}, panel],
  ]) {
    const { subagents, calls } = trackedSubagents(async () => textResult('done'))
    const result = await tool(cfg(panel.provider, panel.model, panel.reasoningEffort), subagents).execute(
      { items: [1, 2], stages, ...override },
      exec(),
    )
    assert.equal(calls.length, 6)
    const expectedRoutes = [strong, fallbackRoute, light]
    for (const itemIndex of [0, 1]) {
      const itemRoutes = calls.filter((spec) => itemOf(spec) === itemIndex)
      assert.deepEqual(itemRoutes.map(stageOf), [0, 1, 2])
      assert.deepEqual(itemRoutes.map((spec) => spec.agentOptions), expectedRoutes)
    }
    assert.equal(result.agentsStarted, 6)
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.results, [
      { index: 0, output: 'done', stopReason: 'completed' },
      { index: 1, output: 'done', stopReason: 'completed' },
    ])
  }
})

test('all stages can override the route without reading an unconfigured panel', async () => {
  const route = { provider: 'stage-provider', model: 'stage-model' }
  const { subagents, calls } = trackedSubagents(async () => textResult('done'))
  const result = await tool({}, subagents).execute(
    {
      items: [1],
      stages: [
        { name: 'one', prompt: 'p', ...route },
        { name: 'two', prompt: 'p', ...route, reasoning_effort: 'high' },
      ],
    },
    exec(),
  )
  assert.equal(result.agentsStarted, 2)
  assert.deepEqual(calls.map((spec) => spec.agentOptions), [route, { ...route, reasoningEffort: 'high' }])
})

test('3A: without a default route workers follow the parent model and omit agentOptions', async () => {
  const { subagents, calls } = trackedSubagents(async () => textResult('done'))
  let preflightCalls = 0
  let llmReads = 0
  const definition = createOrchestrateTool({
    defineTool: (d) => d,
    subagents,
    config: cfg('', ''),
    leases: createWriteLeases(),
    llm: () => {
      llmReads += 1
      return { async resolveCallConfig() { preflightCalls += 1; return {} } }
    },
  })
  const result = await definition.execute({
    items: [1, 2],
    stages: [{ name: 'inherited', prompt: 'p' }],
    writeScope: TEST_SCOPE,
  }, exec())
  assert.equal(calls.length, 2)
  for (const spec of calls) {
    assert.equal('agentOptions' in spec, false)
    assert.equal(spec.provider, 'spawn')
  }
  assert.equal(llmReads, 0, 'the llm getter is not consulted when every stage follows the parent')
  assert.equal(preflightCalls, 0, 'nothing to pre-flight when every stage follows the parent')
  assert.equal(result.agentsStarted, 2)
  assert.deepEqual(result.errors, [])
})

test('3A: without a default route residual legacy fields are ignored and inherited stages follow the parent', async () => {
  for (const [label, legacy] of [
    ['provider only', { workerProvider: { get: () => 'panel-provider' }, workerModel: { get: () => '' } }],
    ['model only', { workerProvider: { get: () => '' }, workerModel: { get: () => 'panel-model' } }],
    ['complete legacy pair', { workerProvider: { get: () => 'legacy-provider' }, workerModel: { get: () => 'legacy-model' } }],
  ]) {
    const { subagents, calls } = trackedSubagents(async () => textResult('done'))
    const definition = createRealOrchestrateTool({
      defineTool: (d) => d,
      subagents,
      results: createBatchResults(),
      config: { ...cfg('high'), ...legacy },
      leases: createWriteLeases(),
      getWorkspaceRoot: () => 'C:/repo',
    })
    const result = await definition.execute({
      cwd: 'C:/repo',
      items: [1],
      isolation: 'shared',
      writeScope: TEST_SCOPE,
      stages: [
        { name: 'one', prompt: 'p', provider: 'stage-provider', model: 'stage-model' },
        { name: 'two', prompt: 'p' },
      ],
    }, exec())
    assert.equal(result.agentsStarted, 2, label)
    assert.deepEqual(calls.map((spec) => spec.agentOptions), [
      { provider: 'stage-provider', model: 'stage-model' },
      undefined,
    ], label)
  }
})

test('an invalid batch override is rejected even when all stages override the route', async () => {
  const { subagents, calls } = trackedSubagents(async () => textResult('done'))
  await assert.rejects(
    () => tool({}, subagents).execute({
      items: [1],
      stages: [{ name: 'one', prompt: 'p', provider: 'stage-provider', model: 'stage-model' }],
      provider: 'batch-provider',
    }, exec()),
    /^Error: orchestrate：覆盖子代理模型路由时必须同时提供 "provider" 和 "model"/,
  )
  assert.equal(calls.length, 0)
})

test('invalid stage route types and invalid reuse report the stage index without starting workers', async () => {
  const route = { provider: 'stage-provider', model: 'stage-model' }
  for (const [override, pattern] of [
    [{ ...route, provider: 7 }, /orchestrate\.stages\[1\]："provider" 提供时必须为字符串/],
    [{ ...route, model: null }, /orchestrate\.stages\[1\]："model" 提供时必须为字符串/],
    [{ ...route, reasoning_effort: false }, /orchestrate\.stages\[1\]："reasoning_effort" 提供时必须为字符串/],
    [{ reuse: 'no' }, /stage 2\.reuse 必须是布尔值/],
  ]) {
    const { subagents, calls } = trackedSubagents(async () => textResult('done'))
    await assert.rejects(
      () => tool(cfg(), subagents).execute({
        items: [1],
        stages: [
          { name: 'one', prompt: 'p', ...route },
          { name: 'two', prompt: 'p', ...override },
        ],
      }, exec()),
      pattern,
    )
    assert.equal(calls.length, 0, JSON.stringify(override))
  }
})

test('provider and model must be given together, and no worker starts', async () => {
  for (const args of [
    { provider: 'nexus-claude' },
    { model: 'claude-opus-5.5' },
    { provider: 'nexus-claude', model: '  ' },
    { reasoning_effort: 'high' },
  ]) {
    const { subagents, calls } = trackedSubagents(async () => textResult('x'))
    await assert.rejects(
      () =>
        tool(cfg('nexus-deepseek', 'deepseek-v4.1-flash'), subagents).execute(
          { items: [1], stages: [{ name: 's', prompt: 'p' }], ...args },
          exec(),
        ),
      /必须同时提供 "provider" 和 "model"/
    )
    assert.equal(calls.length, 0, JSON.stringify(args))
  }
})

test('a non-string override field is refused instead of coerced', async () => {
  const { subagents, calls } = trackedSubagents(async () => textResult('x'))
  await assert.rejects(
    () =>
      tool(cfg(), subagents).execute(
        { items: [1], stages: [{ name: 's', prompt: 'p' }], provider: 7, model: 'm' },
        exec(),
      ),
    /orchestrate："provider" 提供时必须为字符串/,
  )
  assert.equal(calls.length, 0)
})

test('reasoning_effort passes through with the override for every worker', async () => {
  const { subagents, calls } = trackedSubagents(async () => textResult('x'))
  await tool(cfg('', ''), subagents).execute(
    {
      provider: 'nexus-claude',
      model: 'claude-opus-5.5',
      reasoning_effort: 'high',
      items: [1],
      stages: [{ name: 's', prompt: 'p' }],
    },
    exec(),
  )
  assert.deepEqual(calls[0].agentOptions, {
    provider: 'nexus-claude',
    model: 'claude-opus-5.5',
    reasoningEffort: 'high',
  })
})

test('the description is a compact pipeline brief and does not repeat the main-agent rule', () => {
  // The rule and the whitelist are rendered by `delegate` only; this text points at them
  // and then describes the fan-out, so a main agent reads the long rule once.
  const definition = createOrchestrateTool({
    defineTool: (d) => d,
    subagents: {},
    config: cfg(),
    allowedTools: ['delegate', 'orchestrate', 'todo_write'],
  })
  assert.equal(definition.description.includes('主代理仅规划'), false)
  assert.equal(definition.description.includes('主代理白名单:'), false)
  assert.doesNotMatch(definition.description, /主代理规则同 delegate/)
  assert.match(definition.description, /^多阶段流水线：每个 item 独立顺序执行 stages/)
  assert.equal(definition.description.includes('大量重复性'), false, 'selection guidance stays in tool guidance, not the description')
  assert.match(definition.parameters.stages.description, /单阶段即扇出/)
  assert.match(definition.description, /无全局屏障/)
  const stage = definition.parameters.stages.items.properties
  assert.match(stage.prompt.description, /自动附带原始条目与上阶段输出/)
  assert.match(stage.schema.description, /JSON Schema.*校验阶段输出.*省略则输出文本/)
  assert.match(definition.description, /失败项为 null，见 errors/)
  assert.match(definition.parameters.maxConcurrency.description, /并发子代理上限/)
  assert.match(definition.parameters.writeScope.description, /写任务必填/)
  assert.match(definition.description, /每项复用代理.*Git 隔离时每项一树/)
  assert.match(definition.parameters.writeScope.description, /shared 整批一租约/)
  assert.match(definition.description, /后台返回 jobId 和 batchId，回执后可继续协调/)
  assert.match(definition.parameters.background.description, /默认 true.*false.*无后台能力.*前台等待.*降级/)
  assert.equal(definition.guidance.text, '大量重复性操作用 orchestrate 做多阶段流水线派发。')
  assert.doesNotMatch(definition.description + definition.guidance.text, /同构批量|单项任务|单个任务/)
  assert.equal(definition.description.includes('takes no provider or model parameters'), false)
})

test('the description has no worker variant and does not follow the live whitelist', () => {
  const bare = createOrchestrateTool({ defineTool: (x) => x, subagents: {}, config: cfg() })
  const listed = createOrchestrateTool({
    defineTool: (x) => x,
    subagents: {},
    config: cfg(),
    allowedTools: ['delegate', 'orchestrate'],
  })
  assert.equal(bare.description, listed.description)
  assert.match(bare.description, /每个 item 独立顺序执行 stages/)
  assert.equal(bare.parameters.items.required, true)
  assert.deepEqual(Object.keys(bare.parameters).sort(), [
    'agent_preset',
    'background',
    'cwd',
    'isolation',
    'items',
    'maxConcurrency',
    'model',
    'provider',
    'readOnly',
    'reasoning_effort',
    'stages',
    'team_task_id',
    'writeScope',
  ])
})

test('buildStagePrompt always appends the batch scope as a closing constraint', () => {
  const base = {
    stage: { name: 's', prompt: 'p' },
    stageIndex: 0,
    stageCount: 1,
    item: { a: 1 },
    itemIndex: 0,
    itemCount: 1,
  }
  const declared = buildStagePrompt({ ...base, writeScope: TEST_SCOPE })
  assert.match(declared, /本批次的写作用域/)
  assert.match(declared, /C:\/repo\/src\/test\.js/)
  assert.match(declared, /声明而非授权/)
  // The constraint is the last paragraph, after the item and the schema instructions.
  assert.match(declared, /声明而非授权[^]*$/)
  // Every batch declares a scope, so a direct caller without one breaks the contract.
  assert.throws(() => buildStagePrompt(base), TypeError)
  assert.throws(() => buildStagePrompt({ ...base, writeScope: [] }), TypeError)
})

test('a declared batch holds one lease from before the first worker until the last settles', async () => {
  const leases = createWriteLeases()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const seen = []
  const { subagents, calls } = trackedSubagents(async () => {
    seen.push(leases.size)
    await gate
    return textResult('done')
  })
  const running = tool(cfg(), subagents, leases).execute(
    {
      cwd: 'C:/repo',
      writeScope: ['src/a.js'],
      items: [1, 2],
      stages: [{ name: 's', prompt: 'p' }],
      maxConcurrency: 2,
    },
    exec(),
  )

  await waitUntil(() => calls.length === 2)
  assert.equal(leases.size, 1, 'the whole batch holds exactly one lease')
  const [lease] = leases.list()
  assert.equal(lease.scope[0], 'C:/repo/src/a.js')
  assert.equal(lease.childId.startsWith('batch-'), true, 'the owner is the aggregate batch id')
  assert.deepEqual(seen, [1, 1], 'both workers run under the batch lease')
  assert.equal(leases.size, 1, 'one item finishing never releases the batch')

  release()
  const result = await running
  assert.equal(result.agentsStarted, 2)
  assert.equal(leases.size, 0, 'settling the batch released the lease')
})

test('two overlapping batches: the second is refused and starts no worker', async () => {
  const leases = createWriteLeases()
  let releaseFirst
  const gate = new Promise((resolve) => {
    releaseFirst = resolve
  })
  const first = trackedSubagents(async () => {
    await gate
    return textResult('first')
  })
  const second = trackedSubagents(async () => textResult('second'))
  const claim = {
    cwd: 'C:/repo',
    writeScope: ['src/a.js'],
    items: [1],
    stages: [{ name: 's', prompt: 'p' }],
  }

  const running = tool(cfg(), first.subagents, leases).execute(claim, exec())
  await waitUntil(() => first.calls.length === 1)

  await assert.rejects(
    () => tool(cfg(), second.subagents, leases).execute(claim, exec()),
    (error) => {
      assert.equal(error.code, WRITE_SCOPE_TOOL_CODES.conflict)
      assert.match(error.message, /写作用域冲突/)
      assert.deepEqual(
        error.details.map(({ path, owner }) => [path, owner.startsWith('batch-')]),
        [['C:/repo/src/a.js', true]],
      )
      assert.equal('label' in error.details[0], true, 'label is present even when unknown')
      assert.equal(error.details[0].label, null)
      return true
    },
  )
  assert.equal(second.calls.length, 0, 'the refused batch started no worker')

  releaseFirst()
  const result = await running
  assert.equal(result.agentsStarted, 1)
  assert.equal(leases.size, 0)
})

test('an unusable declaration is refused before a lease exists or a worker starts', async () => {
  const leases = createWriteLeases()
  const { subagents, calls } = trackedSubagents(async () => textResult('x'))
  const definition = tool(cfg(), subagents, leases)
  const stages = [{ name: 's', prompt: 'p' }]
  const cases = [
    [[], 'C:/repo', WRITE_SCOPE_TOOL_CODES.invalid],
    [['ok.js', 42], 'C:/repo', WRITE_SCOPE_TOOL_CODES.invalid],
    [{ path: 'src/a.js' }, 'C:/repo', WRITE_SCOPE_TOOL_CODES.invalid],
    // A relative declaration with no `cwd` to resolve against is refused, not guessed.
    [['src/a.js'], undefined, WRITE_SCOPE_TOOL_CODES.cwdMissing],
  ]
  for (const [writeScope, cwd, code] of cases) {
    const runExec = cwd === undefined ? { agent: { id: 'main' }, signal: new AbortController().signal } : exec()
    await assert.rejects(
      () => definition.execute({ cwd, writeScope, items: [1], stages }, runExec),
      (error) => error?.code === code,
      JSON.stringify(writeScope),
    )
  }
  assert.equal(leases.size, 0)
  assert.equal(calls.length, 0)
})

test('an aborted batch still releases its lease', async () => {
  const leases = createWriteLeases()
  const controller = new AbortController()
  const { subagents, calls } = trackedSubagents(async () => new Promise(() => {}))
  const running = tool(cfg(), subagents, leases).execute(
    { cwd: 'C:/repo', writeScope: ['src/a.js'], items: [1], stages: [{ name: 's', prompt: 'p' }] },
    exec(controller.signal),
  )
  await waitUntil(() => calls.length === 1)
  assert.equal(leases.size, 1)

  controller.abort(new Error('user cancelled'))
  await assert.rejects(() => running, /user cancelled/)
  assert.equal(leases.size, 0, 'abort must not leak the batch lease')
})

test('an aborted batch retains its lease until every late activation receipt is disposed', async () => {
  const leases = createWriteLeases()
  const controller = new AbortController()
  const waiting = []
  const disposing = []
  const subagents = {
    resolveMaxDepth: () => 3,
    startActivation() {
      return new Promise((resolve) => waiting.push(resolve))
    },
  }
  const running = tool(cfg(), subagents, leases).execute(
    { cwd: 'C:/repo', writeScope: ['src/a.js'], items: [1, 2], maxConcurrency: 2, stages: [{ name: 's', prompt: 'p' }] },
    exec(controller.signal),
  )
  await waitUntil(() => waiting.length === 2)
  controller.abort(new Error('cancel late workers'))
  await assert.rejects(running, /cancel late workers/)
  assert.equal(leases.size, 1)
  for (const [index, receipt] of waiting.entries()) {
    receipt({
      childId: `late-${index}`,
      result: Promise.resolve(textResult('ignored')),
      dispose: () => new Promise((resolve) => disposing.push(resolve)),
    })
  }
  await waitUntil(() => disposing.length === 2)
  disposing[0]()
  await delay(0)
  assert.equal(leases.size, 1)
  disposing[1]()
  await waitUntil(() => leases.size === 0)
})

test('the declared scope reaches the worker prompt but never the result payload', async () => {
  const leases = createWriteLeases()
  const { subagents, calls } = trackedSubagents(async () => textResult('done'))
  const result = await tool(cfg(), subagents, leases).execute(
    {
      cwd: 'C:/repo',
      writeScope: ['src/a.js', 'src/b/'],
      items: [{ id: 'a' }],
      stages: [{ name: 's', prompt: 'p' }],
    },
    exec(),
  )

  const prompt = calls[0].prompt[0].text
  assert.match(prompt, /本批次的写作用域/)
  assert.match(prompt, /C:\/repo\/src\/a\.js/)
  assert.match(prompt, /C:\/repo\/src\/b/, 'a directory claim is named as its normalized path')
  assert.match(prompt, /"id":"a"/, 'the item still reaches the worker unchanged')

  // §6.7.2: the declaration is dispatch metadata, not part of the result channel.
  assert.deepEqual(Object.keys(result).sort(), ['agentsStarted', 'details', 'errors', 'kind', 'results'])
  assert.match(result.details.batchId, /^batch-main-/)
  assert.equal(JSON.stringify(result).includes('writeScope'), false)
  assert.equal(JSON.stringify(result).includes('src/a.js'), false)
  for (const entry of result.results) {
    assert.deepEqual(Object.keys(entry).sort(), ['index', 'output', 'stopReason'])
  }
})

test('a batch without writeScope is refused with write-scope-missing and starts no worker', async () => {
  const leases = createWriteLeases()
  const { subagents, calls } = trackedSubagents(async () => textResult('x'))
  const definition = createOrchestrateTool({ defineTool: (d) => d, subagents, config: cfg(), leases })
  for (const args of [
    { items: [1, 2], stages: [{ name: 's', prompt: 'p' }] },
    { items: [1], stages: [{ name: 's', prompt: 'p' }], writeScope: null },
  ]) {
    await assert.rejects(
      () => definition.execute(args, exec()),
      (error) => error?.code === WRITE_SCOPE_TOOL_CODES.missing,
      JSON.stringify(args),
    )
  }
  assert.equal(leases.size, 0, 'a refused batch claims nothing')
  assert.equal(calls.length, 0, 'a refused batch starts no worker')
})

test('when dispatch mode is off, orchestrate drops the main-agent rule lead and refuses execution', async () => {
  let enabled = false
  const leases = createWriteLeases()
  const { subagents, calls } = trackedSubagents(async () => textResult('x'))
  const definition = createOrchestrateTool({
    defineTool: (d) => d,
    subagents,
    config: { ...cfg(), enabled: { get: () => enabled } },
    leases,
  })

  assert.equal(definition.description.includes('主代理规则同 delegate'), false)
  assert.match(definition.description, /^多阶段流水线：每个 item 独立顺序执行 stages/)

  await assert.rejects(
    () =>
      definition.execute(
        { cwd: 'C:/repo', writeScope: ['src/a.js'], items: [1], stages: [{ name: 's', prompt: 'p' }] },
        exec(),
      ),
    (error) => error instanceof Error && error.message === disabledToolMessage('orchestrate'),
  )
  assert.equal(leases.size, 0)
  assert.equal(calls.length, 0)

  enabled = true
  assert.doesNotMatch(definition.description, /主代理规则同 delegate/)
})

test('orchestrate resolves agent_preset priority: stage > batch > session > global, including inherit sentinel', async () => {
  const leases = createWriteLeases()
  const { subagents, calls } = trackedSubagents(async () => textResult('ok'))
  let sessionConfig = { enabled: true, workerAgentPreset: 'session-ptc' }
  const definition = createOrchestrateTool({
    defineTool: (d) => d,
    subagents,
    config: { ...cfg(), workerAgentPreset: { get: () => 'global-ptc' } },
    resolveSessionConfig: () => sessionConfig,
    leases,
  })

  // Case 1: stage override > batch override > session default
  await definition.execute(
    {
      cwd: 'C:/repo',
      writeScope: ['src/a.js'],
      items: ['x'],
      agent_preset: 'batch-ptc',
      stages: [
        { name: 's1', prompt: 'p1' },
        { name: 's2', prompt: 'p2', agent_preset: 'stage-ptc' },
        { name: 's3', prompt: 'p3', agent_preset: 'inherit' },
      ],
    },
    exec(),
  )
  assert.equal(calls[0].agentPreset, 'batch-ptc')
  assert.equal(calls[1].agentPreset, 'stage-ptc')
  assert.equal('agentPreset' in calls[2], false)

  // Case 2: batch "inherit" overrides session default, while an explicit stage preset still applies
  calls.length = 0
  await definition.execute(
    {
      cwd: 'C:/repo',
      writeScope: ['src/b.js'],
      items: ['y'],
      agent_preset: 'inherit',
      stages: [
        { name: 's1', prompt: 'p1' },
        { name: 's2', prompt: 'p2', agent_preset: 'stage-only-ptc' },
      ],
    },
    exec(),
  )
  assert.equal('agentPreset' in calls[0], false)
  assert.equal(calls[1].agentPreset, 'stage-only-ptc')

  // Case 3: no batch override falls back to session default, stage "__inherit__" clears it
  calls.length = 0
  await definition.execute(
    {
      cwd: 'C:/repo',
      writeScope: ['src/c.js'],
      items: ['z'],
      stages: [
        { name: 's1', prompt: 'p1' },
        { name: 's2', prompt: 'p2', agent_preset: '__inherit__' },
      ],
    },
    exec(),
  )
  assert.equal(calls[0].agentPreset, 'session-ptc')
  assert.equal('agentPreset' in calls[1], false)

  // Case 4: without resolveSessionConfig falls back to global config
  calls.length = 0
  sessionConfig = undefined
  await definition.execute(
    {
      cwd: 'C:/repo',
      writeScope: ['src/d.js'],
      items: ['w'],
      stages: [{ name: 's1', prompt: 'p1' }],
    },
    exec(),
  )
  assert.equal(calls[0].agentPreset, 'global-ptc')

  // Case 5: non-string agent_preset at batch or stage level fails before starting workers
  calls.length = 0
  await assert.rejects(
    () => definition.execute(
      { cwd: 'C:/repo', writeScope: ['src/e.js'], items: ['k'], agent_preset: 123, stages: [{ name: 's', prompt: 'p' }] },
      exec(),
    ),
    /"agent_preset" 提供时必须为字符串/,
  )
  await assert.rejects(
    () => definition.execute(
      { cwd: 'C:/repo', writeScope: ['src/e.js'], items: ['k'], stages: [{ name: 's', prompt: 'p', agent_preset: false }] },
      exec(),
    ),
    /orchestrate\.stages\[0\]："agent_preset" 提供时必须为字符串/,
  )
  assert.equal(calls.length, 0)
  assert.equal(leases.size, 0)
})

test('orchestrate prefers the injected live working directory over a stale header when resolving batch scope', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orchestrate-live-cwd-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const live = fs.realpathSync.native(base)
  const stale = path.join(os.tmpdir(), 'dsh-orchestrate-stale-header-not-live')
  const session = { header: { cwd: stale } }
  const runExec = { agent: { id: 'main', session }, signal: new AbortController().signal }
  const seenSessions = []
  const { subagents, calls } = trackedSubagents(async () => textResult('done'))
  const leases = createWriteLeases()
  const definition = createOrchestrateTool({
    defineTool: (entry) => entry, subagents, config: cfg(), leases,
    resolveWorkingDirectory: { get(target) { seenSessions.push(target); return `  ${live}  ` } },
  })
  const result = await definition.execute({
    isolation: 'shared', cwd: 'work', writeScope: ['out.txt'], items: [1], stages: [{ name: 's', prompt: 'p' }],
  }, runExec)
  assert.equal(result.agentsStarted, 1)
  assert.equal(calls.length, 1)
  assert.ok(seenSessions.length >= 2, 'workspace-root and batch cwd lookups both consult the live service')
  assert.ok(seenSessions.every((value) => value === session), 'every resolver lookup receives the calling session')
  const prompt = calls[0].prompt.map((part) => part.text ?? '').join('\n')
  const fold = (value) => value.replace(/\\/g, '/').toLowerCase()
  assert.ok(prompt.includes('本批次的写作用域'), 'the worker prompt carries the leased scope')
  assert.ok(fold(prompt).includes(fold(path.join(live, 'work', 'out.txt'))), 'scope is resolved against the live directory')
  assert.equal(prompt.includes(stale), false)
  assert.equal(leases.size, 0, 'the settled shared batch releases its lease')
})

test('orchestrate passes external cwd to the host without scanning user history', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orchestrate-2a-allow-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const root = fs.realpathSync.native(base)
  const workspace = path.join(root, 'workspace')
  const external = path.join(root, 'external')
  const other = path.join(root, 'other')
  fs.mkdirSync(workspace); fs.mkdirSync(external); fs.mkdirSync(other)
  const externalJob = path.join(external, 'job')
  const runExec = { agent: { id: 'main', session: { header: { cwd: workspace } } }, signal: new AbortController().signal }
  const args = {
    isolation: 'shared', cwd: externalJob, writeScope: ['result.txt'], items: [1], stages: [{ name: 's', prompt: 'p' }],
  }
  const make = (options = {}, config = cfg()) => {
    const { subagents, calls } = trackedSubagents(async () => textResult('done'))
    const leases = createWriteLeases()
    const definition = createOrchestrateTool({ defineTool: (entry) => entry, subagents, config, leases, getWorkspaceRoot: () => workspace, ...options })
    return { definition, calls, leases }
  }
  const allowed = [
    ['default', make()],
    ['history', make({ getUserMessages: () => assert.fail('unexpected history scan') })],
  ]
  for (const [label, { definition, calls, leases }] of allowed) {
    const result = await definition.execute(args, runExec)
    assert.equal(result.agentsStarted, 1, `${label}: workers start`)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].cwd, externalJob, `${label}: the validated absolute cwd reaches the worker`)
    const prompt = calls[0].prompt.map((part) => part.text ?? '').join('\n').replace(/\\/g, '/').toLowerCase()
    assert.ok(prompt.includes(path.join(externalJob, 'result.txt').replace(/\\/g, '/').toLowerCase()), `${label}: write scope resolved`)
    assert.equal(leases.size, 0, `${label}: settled batch releases its lease`)
  }
})

test('O1: orchestrate defines the static tool guidance contract', () => {
  const definition = tool()
  const guidance = definition.guidance
  const expected = toolGuidanceFor(ORCHESTRATE_TOOL)
  assert.strictEqual(definition.guidance, guidance)
  assert.equal(guidance.text, expected.text)
  assert.equal(guidance.retirement, expected.retirement)
  assert.equal(guidance.section, TOOL_GUIDANCE_SECTION_PREFIX + ORCHESTRATE_TOOL)
  assert.equal(guidance.section, 'tool:orchestrate')
  assert.equal(guidance.order, 'TOOL_SUBAGENT')
  assert.equal(typeof guidance.text, 'string')
  assert.ok(guidance.text.trim().length > 0)
  assert.equal(typeof guidance.retirement, 'string')
  assert.ok(guidance.retirement.trim().length > 0)
  assert.ok(Object.isFrozen(guidance))
})

test('O2: an invalid stage override route is refused by llm.resolveCallConfig before any Worktree, lease or worker', async () => {
  const stageRoute = { provider: 'stage-provider', model: 'stage-model' }
  for (const isolation of ['worktree', 'shared']) {
    const { subagents, calls } = trackedSubagents(async () => textResult('done'))
    const attemptedWrites = []
    const leaseTable = createWriteLeases()
    const acquire = leaseTable.acquire
    leaseTable.acquire = (...args) => {
      attemptedWrites.push('lease')
      return acquire.apply(leaseTable, args)
    }
    const resolved = []
    const service = {
      async resolveCallConfig(route, signal) {
        resolved.push({ route, signal })
        if (route.provider === stageRoute.provider) {
          throw Object.assign(new Error('stage model denied'), { code: 'MODEL_UNAVAILABLE' })
        }
        return { model: route.model }
      },
    }
    const definition = createOrchestrateTool({
      defineTool: (d) => d,
      subagents,
      config: cfg(),
      llm: service,
      probeGitRepo: () => ({ isGit: true, headCommit: 'head' }),
      worktrees: { create: () => { attemptedWrites.push('worktree'); return { ok: false, code: 'worktree-create-failed' } } },
      leases: leaseTable,
    })
    const call = exec()
    await assert.rejects(
      () => definition.execute({
        cwd: 'C:/repo',
        items: [1, 2],
        stages: [
          { name: 'one', prompt: 'p', ...stageRoute },
          { name: 'two', prompt: 'p' },
          { name: 'again', prompt: 'p', ...stageRoute },
        ],
        isolation,
        writeScope: TEST_SCOPE,
      }, call),
      (error) => {
        assert.ok(error instanceof WriteScopeError)
        assert.equal(error.code, 'MODEL_UNAVAILABLE')
        assert.equal(error.message, 'orchestrate 路由校验失败（stage-provider/stage-model）：stage model denied')
        assert.deepEqual(error.details, { tool: ORCHESTRATE_TOOL, route: stageRoute })
        return true
      },
      isolation,
    )
    assert.deepEqual(resolved, [{ route: stageRoute, signal: call.signal }], isolation)
    assert.deepEqual(attemptedWrites, [], isolation)
    assert.equal(calls.length, 0, isolation)
  }
})

test('O2: a default route rejected after a valid stage route refuses the whole batch with zero side effects', async () => {
  for (const isolation of ['worktree', 'shared']) {
    const stageRoute = { provider: 'stage-provider', model: 'stage-model' }
    const { subagents, calls } = trackedSubagents(async () => textResult('done'))
    const attemptedWrites = []
    const leaseTable = createWriteLeases()
    const acquire = leaseTable.acquire
    leaseTable.acquire = (...args) => {
      attemptedWrites.push('lease')
      return acquire.apply(leaseTable, args)
    }
    const resolved = []
    const definition = createOrchestrateTool({
      defineTool: (d) => d,
      subagents,
      config: cfg(),
      llm: {
        async resolveCallConfig(route) {
          resolved.push(route)
          if (route.provider === ROUTE.provider) {
            throw Object.assign(new Error('panel model rejected'), { code: 'MODEL_UNAVAILABLE' })
          }
          return {}
        },
      },
      probeGitRepo: () => ({ isGit: true, headCommit: 'head' }),
      worktrees: { create: () => { attemptedWrites.push('worktree'); return { ok: false, code: 'worktree-create-failed' } } },
      leases: leaseTable,
    })
    await assert.rejects(
      () => definition.execute({
        cwd: 'C:/repo',
        items: [1],
        stages: [
          { name: 'one', prompt: 'p', ...stageRoute },
          { name: 'two', prompt: 'p' },
        ],
        isolation,
        writeScope: TEST_SCOPE,
      }, exec()),
      (error) => {
        assert.ok(error instanceof WriteScopeError)
        assert.equal(error.code, 'MODEL_UNAVAILABLE')
        assert.equal(error.message, 'orchestrate 路由校验失败（nexus-deepseek/deepseek-v4.1-flash）：panel model rejected')
        assert.deepEqual(error.details, { tool: ORCHESTRATE_TOOL, route: ROUTE })
        return true
      },
      isolation,
    )
    assert.deepEqual(resolved, [stageRoute, ROUTE], isolation)
    assert.deepEqual(attemptedWrites, [], isolation)
    assert.equal(calls.length, 0, isolation)
  }
})

test('O2: orchestrate pre-flights each distinct route once, supports an llm getter, and proceeds when valid', async () => {
  const high = { provider: 'p', model: 'm', reasoningEffort: 'high' }
  const low = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  const other = { provider: 'q', model: 'n' }
  const { subagents, calls } = trackedSubagents(async () => textResult('done'))
  const resolved = []
  const service = {
    async resolveCallConfig(route, signal) {
      resolved.push({ route, signal })
      return { model: route.model }
    },
  }
  let getterCalls = 0
  const definition = createOrchestrateTool({
    defineTool: (d) => d,
    subagents,
    config: cfg(),
    leases: createWriteLeases(),
    llm: () => {
      getterCalls += 1
      return service
    },
  })
  const call = exec()
  const result = await definition.execute({
    items: [1, 2],
    stages: [
      { name: 'high', prompt: 'p', provider: 'p', model: 'm', reasoning_effort: 'high' },
      { name: 'high-again', prompt: 'p', provider: 'p', model: 'm', reasoning_effort: 'high' },
      { name: 'low', prompt: 'p', provider: 'p', model: 'm', reasoning_effort: 'low' },
      { name: 'other', prompt: 'p', provider: 'q', model: 'n' },
      { name: 'panel', prompt: 'p' },
    ],
    writeScope: TEST_SCOPE,
  }, call)
  assert.equal(getterCalls, 1)
  assert.deepEqual(resolved.map((entry) => entry.route), [high, low, other, ROUTE])
  for (const entry of resolved) assert.equal(entry.signal, call.signal)
  assert.equal(calls.length, 10)
  assert.equal(result.agentsStarted, 10)
  assert.deepEqual(result.errors, [])
})

test('O2: NO_ADAPTER from llm.resolveCallConfig refuses orchestrate before any Worktree, lease or worker', async () => {
  for (const isolation of ['worktree', 'shared']) {
    const { subagents, calls } = trackedSubagents(async () => textResult('done'))
    const attemptedWrites = []
    const leaseTable = createWriteLeases()
    const acquire = leaseTable.acquire
    leaseTable.acquire = (...args) => {
      attemptedWrites.push('lease')
      return acquire.apply(leaseTable, args)
    }
    const seen = []
    const definition = createOrchestrateTool({
      defineTool: (d) => d,
      subagents,
      config: cfg(),
      leases: leaseTable,
      worktrees: { create: () => { attemptedWrites.push('worktree'); return { ok: false, code: 'worktree-create-failed' } } },
      llm: {
        async resolveCallConfig(route) {
          seen.push(route)
          throw Object.assign(new Error('no adapter registered yet'), { code: 'NO_ADAPTER' })
        },
      },
    })
    await assert.rejects(
      () => definition.execute({ items: [1], stages: [{ name: 's', prompt: 'p' }], isolation, writeScope: TEST_SCOPE }, exec()),
      (error) => {
        assert.ok(error instanceof WriteScopeError)
        assert.equal(error.code, 'NO_ADAPTER')
        assert.equal(error.message, `orchestrate 路由校验失败（${ROUTE.provider}/${ROUTE.model}）：no adapter registered yet`)
        assert.deepEqual(error.details, { tool: ORCHESTRATE_TOOL, route: ROUTE })
        return true
      },
      isolation,
    )
    assert.deepEqual(seen, [ROUTE], isolation)
    assert.deepEqual(attemptedWrites, [], isolation)
    assert.equal(calls.length, 0, isolation)
    assert.equal(leaseTable.size, 0, isolation)
  }
})

test('O2: orchestrate skips the route pre-flight when llm or its resolveCallConfig resolver is absent', async () => {
  for (const llm of [undefined, null, {}, { resolveCallConfig: 'not-a-function' }]) {
    const { subagents, calls } = trackedSubagents(async () => textResult('done'))
    const definition = createOrchestrateTool({
      defineTool: (d) => d,
      subagents,
      config: cfg(),
      leases: createWriteLeases(),
      llm,
    })
    const result = await definition.execute({
      items: [1],
      stages: [{ name: 's', prompt: 'p' }],
      writeScope: TEST_SCOPE,
    }, exec())
    assert.equal(calls.length, 1)
    assert.equal(result.agentsStarted, 1)
    assert.deepEqual(calls[0].agentOptions, ROUTE)
  }
})

test('3A: resolveDefaultRoute supplies the route when neither an override nor a session worker route exists', async () => {
  const effective = { enabled: true }
  const official = { provider: 'official-provider', model: 'official-model', reasoningEffort: 'medium' }
  const parent = { id: 'main-parent' }
  const resolverCalls = []
  const { subagents, calls } = trackedSubagents(async () => textResult('done'))
  const definition = createOrchestrateTool({
    defineTool: (d) => d,
    subagents,
    config: cfg('', ''),
    leases: createWriteLeases(),
    resolveSessionConfig: () => effective,
    getWorkspaceRoot: () => 'C:/repo',
    resolveDefaultRoute(givenParent, givenEffective) {
      resolverCalls.push({ parent: givenParent, effective: givenEffective })
      return official
    },
  })
  const result = await definition.execute({
    items: [1],
    stages: [{ name: 's', prompt: 'p' }],
    writeScope: TEST_SCOPE,
  }, { agent: parent, signal: new AbortController().signal })
  assert.equal(resolverCalls.length, 1)
  assert.equal(resolverCalls[0].parent, parent)
  assert.equal(resolverCalls[0].effective, effective)
  assert.deepEqual(calls[0].agentOptions, official)
  assert.equal(result.agentsStarted, 1)
})

test('3A: stage and batch overrides, then a session worker route, outrank resolveDefaultRoute', async () => {
  const sessionRoute = { provider: 'session-provider', model: 'session-model' }
  const batchRoute = { provider: 'batch-provider', model: 'batch-model' }
  const stageRoute = { provider: 'stage-provider', model: 'stage-model' }
  let resolverCalls = 0
  const resolver = () => {
    resolverCalls += 1
    return { provider: 'official-provider', model: 'official-model' }
  }
  {
    const { subagents, calls } = trackedSubagents(async () => textResult('done'))
    const definition = createOrchestrateTool({
      defineTool: (d) => d, subagents, config: cfg('', ''), leases: createWriteLeases(), resolveDefaultRoute: resolver,
    })
    await definition.execute({
      items: [1], stages: [{ name: 's', prompt: 'p', ...stageRoute }], writeScope: TEST_SCOPE,
    }, exec())
    assert.equal(resolverCalls, 0)
    assert.deepEqual(calls[0].agentOptions, stageRoute)
  }
  {
    const { subagents, calls } = trackedSubagents(async () => textResult('done'))
    const definition = createOrchestrateTool({
      defineTool: (d) => d, subagents, config: cfg('', ''), leases: createWriteLeases(), resolveDefaultRoute: resolver,
    })
    await definition.execute({
      items: [1], stages: [{ name: 's', prompt: 'p' }], ...batchRoute, writeScope: TEST_SCOPE,
    }, exec())
    assert.equal(resolverCalls, 0)
    assert.deepEqual(calls[0].agentOptions, batchRoute)
  }
  {
    const { subagents, calls } = trackedSubagents(async () => textResult('done'))
    const definition = createOrchestrateTool({
      defineTool: (d) => d, subagents, config: cfg('', ''), leases: createWriteLeases(),
      resolveSessionConfig: () => ({ workerRoute: sessionRoute }),
      resolveDefaultRoute: resolver,
    })
    await definition.execute({
      items: [1], stages: [{ name: 's', prompt: 'p' }], writeScope: TEST_SCOPE,
    }, exec())
    assert.equal(resolverCalls, 0)
    assert.deepEqual(calls[0].agentOptions, sessionRoute)
  }
})

test('3A: resolveDefaultRoute returning undefined leaves agentOptions out to follow the parent model', async () => {
  const { subagents, calls } = trackedSubagents(async () => textResult('done'))
  let resolverCalls = 0
  const definition = createOrchestrateTool({
    defineTool: (d) => d,
    subagents,
    config: {
      ...cfg(),
      workerProvider: { get: () => 'legacy-provider' },
      workerModel: { get: () => 'legacy-model' },
    },
    leases: createWriteLeases(),
    resolveDefaultRoute() {
      resolverCalls += 1
      return undefined
    },
  })
  const result = await definition.execute({
    items: [1],
    stages: [{ name: 's', prompt: 'p' }],
    writeScope: TEST_SCOPE,
  }, exec())
  assert.equal(resolverCalls, 1)
  assert.equal(calls.length, 1)
  assert.equal('agentOptions' in calls[0], false)
  assert.equal(result.agentsStarted, 1)
})

function createTracedBatchResults(log, base = createBatchResults()) {
  return {
    raw: base,
    open: async () => { log.push({ type: 'open' }); return base.open() },
    begin: async (args) => { log.push({ type: 'begin', args }); return base.begin(args) },
    record: async (args) => { log.push({ type: 'record', args }); return base.record(args) },
    finish: async (args) => { log.push({ type: 'finish', args }); return base.finish(args) },
    read: (args) => base.read(args),
    close: () => base.close(),
  }
}

function fakeStageTracking(log) {
  return {
    isDisposing: () => false,
    assertActive() {},
    async beforeLaunch() {},
    async stageStarted(batch, handle, stage) {
      log.push({ type: 'stageStarted', stage, batchId: batch.batchId, childId: handle.childId })
    },
    async stageEnded() {},
    canFinishBatch: () => true,
    async finishBatch() {},
  }
}

function createJobService({ failBefore, failAfterRun } = {}) {
  const calls = []
  const records = new Map()
  let seq = 0
  return {
    calls,
    records,
    start(spec) {
      calls.push(spec)
      if (failBefore) throw failBefore
      seq += 1
      const id = `orchestrate-job-${seq}`
      const entry = { id, spec, progress: [], appends: [], hooks: undefined, outcome: undefined, settled: false }
      const handle = {
        id,
        append(text, options) { entry.appends.push({ text, options }) },
        updateProgress(line) { entry.progress.push(line) },
      }
      const hooks = spec.run(handle)
      entry.returnedHooks = hooks !== null && typeof hooks === 'object' && typeof hooks.cancel === 'function' && hooks.done !== null && typeof hooks.done?.then === 'function'
      entry.hooks = hooks
      records.set(id, entry)
      entry.done = Promise.resolve(hooks.done).then((outcome) => { entry.outcome = outcome; entry.settled = true; return outcome })
      if (failAfterRun) throw failAfterRun
      return id
    },
    wait(id) { return records.get(id).done },
    kill(id, caller, reason) {
      const entry = records.get(id)
      if (!entry) throw Object.assign(new Error(`unknown job ${id}`), { code: 'JOB_NOT_FOUND' })
      if (caller !== entry.spec.owner) throw Object.assign(new Error('job belongs to another session'), { code: 'JOB_FOREIGN_SESSION' })
      entry.killCalls = (entry.killCalls ?? 0) + 1
      entry.killReason = reason
      if (entry.settled) return 'already-finished'
      entry.hooks.cancel(reason)
      return 'requested'
    },
  }
}

test('C1/D1 foreground small results stay compatible; every mode begins before launch, records each stage and finishes the same batch', async () => {
  for (const mode of ['shared', 'readOnly']) {
    const log = []
    const results = createTracedBatchResults(log)
    const { subagents, calls } = trackedSubagents(async (spec) => {
      log.push({ type: 'worker-start', itemIndex: itemOf(spec), stageIndex: stageOf(spec) })
      return textResult(`out-${itemOf(spec)}-${stageOf(spec)}`)
    })
    const definition = createOrchestrateTool({
      defineTool: (d) => d, subagents, config: cfg(), leases: createWriteLeases(), results,
      getWorkspaceRoot: () => 'C:/repo', stageTracking: fakeStageTracking(log),
    })
    const args = {
      cwd: 'C:/repo', items: ['a', 'b'], stages: [{ name: 'first', prompt: 'p1' }, { name: 'second', prompt: 'p2' }],
      maxConcurrency: 1, background: false, ...(mode === 'shared' ? { writeScope: [TEST_SCOPE[0]] } : { readOnly: true }),
    }
    const result = await definition.execute(args, exec())
    assert.deepEqual(Object.keys(result).sort(), ['agentsStarted', 'details', 'errors', 'kind', 'results'], mode)
    assert.deepEqual(result.results.map((entry) => entry.output), ['out-0-1', 'out-1-1'], mode)
    assert.equal(result.agentsStarted, 4, mode)
    const types = log.map((entry) => entry.type)
    assert.equal(types[0], 'open', mode)
    assert.equal(types[1], 'begin', mode)
    assert.ok(types.indexOf('begin') < types.indexOf('worker-start'), 'begin must commit before any worker starts')
    assert.equal(types.at(-1), 'finish', mode)
    const begin = log.find((entry) => entry.type === 'begin').args
    assert.equal(begin.owner, 'main', mode)
    assert.equal(begin.itemCount, 2, mode)
    assert.equal(begin.stageCount, 2, mode)
    assert.match(begin.batchId, /^batch-main-/, mode)
    assert.equal(begin.jobId, undefined, mode)
    assert.deepEqual(result.details, { batchId: begin.batchId }, mode + ': the small foreground result names its real batch without changing the old top-level fields')
    const smallText = definition.output.render(args, result)[0].text
    assert.match(smallText, /^orchestration 完成：2\/2 个条目，0 个错误，启动 4 个 worker/, mode)
    assert.ok(smallText.includes(begin.batchId), mode + ': ordinary rendering shows the actual batchId')
    assert.ok(smallText.includes(`delegate_status(action: "result", batchId: "${begin.batchId}", offset: 0)`), mode + ': ordinary rendering tells the caller how to pick up the saved result')
    assert.match(smallText, /取件/, mode)
    assert.match(smallText, /nextOffset/, mode)
    const records = log.filter((entry) => entry.type === 'record').map((entry) => entry.args)
    assert.deepEqual(records.map(({ itemIndex, stageIndex, output }) => [itemIndex, stageIndex, output]), [
      [0, 0, 'out-0-0'], [0, 1, 'out-0-1'], [1, 0, 'out-1-0'], [1, 1, 'out-1-1'],
    ], mode)
    for (const record of records) {
      assert.match(record.childId, /^child-\d+$/, mode)
      assert.match(record.agentName, /^worker-\d+$/, mode)
      assert.equal('error' in record, false, mode)
    }
    const started = log.filter((entry) => entry.type === 'stageStarted')
    assert.equal(started.length, 4, mode)
    for (const entry of started) {
      assert.equal(entry.batchId, begin.batchId, mode)
      assert.equal(entry.stage.background, false, mode)
      assert.equal(entry.stage.batchResultId, begin.batchId, mode)
      assert.equal(entry.stage.cwd, 'C:/repo', mode)
      assert.match(entry.stage.agentName, /^worker-\d+$/, mode)
      assert.match(entry.stage.label, /orchestrate /, mode)
      assert.equal(typeof entry.stage.itemIndex, 'number', mode)
      assert.equal(typeof entry.stage.stageIndex, 'number', mode)
    }
    const finish = log.find((entry) => entry.type === 'finish').args
    assert.equal(finish.owner, 'main', mode)
    assert.equal(finish.batchId, begin.batchId, mode)
    assert.equal(finish.status, 'completed', mode)
    assert.deepEqual(finish.result, result, mode)
    assert.equal(calls.length, 4, mode)
  }
})

test('D1 61396-character foreground result returns a compact recoverable receipt and pages back losslessly through delegate_status(result)', async () => {
  const big = 'x'.repeat(61396)
  const results = createBatchResults()
  const { subagents } = trackedSubagents(async () => textResult(big))
  const definition = createOrchestrateTool({
    defineTool: (d) => d, subagents, config: cfg(), leases: createWriteLeases(), results,
    getWorkspaceRoot: () => 'C:/repo',
  })
  const receipt = await definition.execute({
    cwd: 'C:/repo', writeScope: [TEST_SCOPE[0]], items: [1], stages: [{ name: 'broad', prompt: 'p' }], background: false,
  }, exec())
  assert.equal(receipt.compact, true)
  assert.equal(receipt.background, false)
  assert.equal(receipt.status, 'completed')
  assert.match(receipt.batchId, /^batch-main-/)
  assert.equal(receipt.storage, 'memory')
  assert.equal(receipt.persistent, false)
  assert.equal('results' in receipt, false, 'the oversized payload must not be returned inline')
  assert.equal(JSON.stringify(receipt).includes('x'.repeat(200)), false)
  assert.ok(JSON.stringify(receipt).length < 2000)
  assert.match(receipt.hint, /delegate_status/)
  assert.match(receipt.hint, /result/)
  assert.match(receipt.hint, /nextOffset/)
  assert.match(receipt.hint, /内存模式/)
  assert.equal(definition.output.render({}, receipt)[0].text.includes(receipt.batchId), true)
  const statusTool = createDelegateStatusTool({
    timeline: {}, isRootAgent: (agent) => agent?.id === 'main', batchResults: results,
  })
  let offset = 0
  let text = ''
  let pages = 0
  let last
  for (;;) {
    const page = await statusTool.execute({ action: 'result', batchId: receipt.batchId, offset, pageSize: 16000 }, { agent: exec().agent })
    pages += 1
    assert.equal(page.details.action, 'result')
    assert.equal(page.details.batchId, receipt.batchId)
    assert.equal(page.details.offset, offset)
    assert.equal(page.details.view, 'final')
    assert.equal(typeof page.details.text, 'string')
    assert.equal(page.details.text.length <= page.details.limit, true)
    assert.equal(page.details.text.length <= page.details.limit, true)
    assert.equal(page.content[0].text.includes(page.details.text), true, 'ordinary rendering must expose the raw page text')
    assert.equal(page.details.storage, 'memory')
    assert.match(page.content[0].text, /内存模式/)
    if (page.details.nextOffset === null) {
      assert.match(page.content[0].text, /nextOffset: null/)
    } else {
      assert.ok(page.details.nextOffset > offset)
      assert.equal(page.content[0].text.includes('nextOffset: ' + page.details.nextOffset), true)
    }
    text += page.details.text
    last = page
    if (page.details.nextOffset === null) break
    offset = page.details.nextOffset
    assert.ok(pages < 20, 'pagination must converge')
  }
  assert.ok(pages > 1, 'the oversized result must span pages')
  assert.equal(last.details.totalChars, text.length)
  assert.deepEqual(JSON.parse(text), {
    kind: 'orchestration',
    agentsStarted: 1,
    results: [{ index: 0, output: big, stopReason: 'completed' }],
    errors: [],
    details: { batchId: receipt.batchId },
  })
})

test('C1 default background returns jobId and batchId immediately without waiting for workers; progress and completion carry only status, batchId and pickup guidance', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const log = []
  const results = createTracedBatchResults(log)
  const calls = []
  const subagents = {
    resolveMaxDepth: () => 3,
    async startActivation(spec) {
      const index = calls.length
      calls.push(spec)
      const result = (async () => { await gate; return textResult('secret-worker-output-' + index) })()
      return { childId: `bg-child-${index + 1}`, agentName: `bg-worker-${index + 1}`, result, dispose: async () => {} }
    },
  }
  const service = createJobService()
  const stageTracking = fakeStageTracking(log)
  const definition = createOrchestrateTool({
    defineTool: (d) => d, subagents, config: cfg(), leases: createWriteLeases(), results, jobs: () => service,
    stageTracking, getWorkspaceRoot: () => 'C:/repo',
  })
  const ac = new AbortController()
  const running = definition.execute({
    cwd: 'C:/repo', writeScope: [TEST_SCOPE[0]], items: [1, 2], stages: [{ name: 's', prompt: 'p' }], maxConcurrency: 1,
  }, { ...exec(ac.signal), agent: { id: 'root-session' } })
  const receipt = await Promise.race([running, delay(300).then(() => ({ timeout: true }))])
  assert.equal(receipt.timeout, undefined, 'execute must return without waiting for the worker gate')
  assert.equal(receipt.background, true)
  assert.equal(receipt.status, 'running')
  assert.equal(receipt.compact, true)
  assert.equal(receipt.storage, 'memory')
  assert.equal(typeof receipt.jobId, 'string')
  assert.match(receipt.batchId, /^batch-root-session-/)
  assert.equal(service.calls.length, 1, 'one official jobs.start per batch')
  const spec = service.calls[0]
  assert.equal(spec.owner, 'root-session', 'the official job owner must be the real calling session id')
  assert.equal(spec.kind, 'orchestrate')
  assert.equal(spec.outputLimitBytes, 2048)
  assert.match(spec.label, new RegExp(receipt.batchId))
  const entry = service.records.get(receipt.jobId)
  assert.ok(entry, 'the returned jobId is the official registry id')
  assert.equal(entry.returnedHooks, true, 'run(handle) must synchronously return {cancel,done}')
  assert.equal(entry.settled, false)
  assert.match(receipt.hint, new RegExp(receipt.jobId))
  assert.match(receipt.hint, new RegExp(receipt.batchId))
  assert.match(receipt.hint, /delegate_status/)
  assert.match(receipt.hint, /result/)
  assert.equal(definition.output.render({}, receipt)[0].text.includes(receipt.batchId), true)
  // The turn that launched the background job ends; this must not cancel the independent batch.
  ac.abort(new Error('turn ended after background receipt'))
  await waitUntil(() => calls.length === 1)
  assert.equal(service.records.get(receipt.jobId).settled, false)
  assert.equal(entry.appends.length, 0, 'workers raw outputs must not be appended to the job ring')
  release()
  const outcome = await service.wait(receipt.jobId)
  assert.equal(outcome.status, 'completed')
  assert.match(outcome.result, new RegExp(receipt.batchId))
  assert.match(outcome.result, /completed/)
  assert.match(outcome.result, /delegate_status/)
  assert.match(outcome.result, /result/)
  assert.match(outcome.result, /nextOffset/)
  assert.equal(outcome.result.includes('secret-worker-output'), false)
  assert.ok(entry.progress.length >= 1, 'progress must come from real recorded stages')
  for (const line of entry.progress) assert.match(line, new RegExp(receipt.batchId))
  assert.equal(entry.progress.some((line) => line.includes('secret-worker-output')), false)
  const started = log.filter((item) => item.type === 'stageStarted')
  assert.equal(started.length, 2)
  for (const item of started) {
    assert.equal(item.stage.background, true)
    assert.equal(item.stage.batchResultId, receipt.batchId)
    assert.equal(item.stage.cwd, 'C:/repo')
    assert.match(item.stage.agentName, /^bg-worker-/)
    assert.equal(item.batchId, receipt.batchId)
  }
  const begin = log.find((item) => item.type === 'begin').args
  assert.equal(begin.owner, 'root-session')
  assert.equal(begin.batchId, receipt.batchId)
  assert.equal(begin.jobId, receipt.jobId)
  const finish = log.find((item) => item.type === 'finish').args
  assert.equal(finish.status, 'completed')
  assert.equal(finish.batchId, receipt.batchId)
  assert.deepEqual(finish.result.results.map((item) => item.output), ['secret-worker-output-0', 'secret-worker-output-1'])
})

test('background orchestrate receipts switch the closing reminder with collaboration config and locale', async () => {
  let globalCollab = false
  let sessionConfig
  let locale = 'zh'
  const results = createBatchResults()
  const { subagents } = trackedSubagents(async () => textResult('bg-ok'))
  const service = createJobService()
  const definition = createOrchestrateTool({
    defineTool: (d) => d, subagents,
    config: { ...cfg(), mainAgentCollaborationEnabled: { get: () => globalCollab } },
    resolveSessionConfig: () => sessionConfig,
    getLocale: () => locale,
    leases: createWriteLeases(), results, jobs: () => service, getWorkspaceRoot: () => 'C:/repo',
  })
  const args = { cwd: 'C:/repo', writeScope: [TEST_SCOPE[0]], items: [1], stages: [{ name: 's', prompt: 'p' }] }
  const background = async () => {
    const receipt = await definition.execute({ ...args }, exec())
    assert.equal(receipt.background, true)
    assert.equal(receipt.status, 'running')
    const text = definition.output.render({}, receipt)[0].text
    await service.wait(receipt.jobId)
    return { receipt, text }
  }

  // Global off, zh: factual header, legacy coordination wording removed, default reminder at the end.
  let { receipt, text } = await background()
  assert.match(text, new RegExp(`^orchestrate 已交给后台 Job ${receipt.jobId}，批次 ${receipt.batchId}（status: running）。`))
  assert.match(text, /默认后台执行，立即回执，不等待 worker/)
  assert.equal(text.includes('请继续其他协调'), false)
  assert.equal(text.split('勿轮询').length - 1, 1, 'only the reminder mentions polling')
  assert.equal(text.endsWith(`\n${HANDOFF_RECENCY_REMINDER}`), true)
  assert.equal(text.includes('协同模式已开启'), false)

  // Global on, zh: collaborative reminder.
  globalCollab = true
;({ receipt, text } = await background())
  assert.equal(text.endsWith(`\n${HANDOFF_RECENCY_REMINDER_COLLAB}`), true)
  assert.match(text, /派发后可继续并行处理未委派的独立工作/)
  assert.equal(text.includes('直接结束本回合静默等待'), false)

  // Global on, en: English header and collaboration reminder.
  locale = 'en'
;({ receipt, text } = await background())
  assert.match(text, new RegExp(`^orchestrate handed batch ${receipt.batchId} to background Job ${receipt.jobId} \\(status: running\\)\\.`))
  assert.equal(text.includes('continue other coordination'), false)
  assert.equal(text.includes('Do not poll'), true)
  assert.equal(text.endsWith(`\n${HANDOFF_RECENCY_REMINDER_COLLAB_EN}`), true)
  assert.equal(text.includes('end this turn silently'), false)
  assert.equal(text.includes('Collaboration mode is enabled'), true)

  // Session override off beats the global switch.
  sessionConfig = { mainAgentCollaborationEnabled: false }
;({ receipt, text } = await background())
  assert.equal(text.endsWith(`\n${handoffRecencyReminder('en')}`), true)
  assert.equal(text.includes('end this turn silently'), true)
  assert.equal(text.includes('Collaboration mode is enabled'), false)

  // Session override on enables collaboration while the global switch is off.
  globalCollab = false
  sessionConfig = { mainAgentCollaborationEnabled: true }
  locale = 'zh'
;({ receipt, text } = await background())
  assert.equal(text.endsWith(`\n${HANDOFF_RECENCY_REMINDER_COLLAB}`), true)
})

test('foreground orchestrate receipts never append a handoff recency reminder', async () => {
  let globalCollab = false
  let locale = 'zh'
  const results = createBatchResults()
  const small = createOrchestrateTool({
    defineTool: (d) => d,
    subagents: trackedSubagents(async () => textResult('small')).subagents,
    config: { ...cfg(), mainAgentCollaborationEnabled: { get: () => globalCollab } },
    getLocale: () => locale,
    leases: createWriteLeases(), results, getWorkspaceRoot: () => 'C:/repo',
  })
  const args = { cwd: 'C:/repo', writeScope: [TEST_SCOPE[0]], items: [1], stages: [{ name: 's', prompt: 'p' }], background: false }
  const normal = await small.execute({ ...args }, exec())
  for (const [tag, collab] of [['zh', false], ['en', true]]) {
    globalCollab = collab
    locale = tag
    const rendered = small.output.render({}, normal)[0].text
    for (const reminder of [
      HANDOFF_RECENCY_REMINDER, HANDOFF_RECENCY_REMINDER_COLLAB, HANDOFF_RECENCY_REMINDER_COLLAB_EN,
      handoffRecencyReminder('zh', { collaborative: true }), handoffRecencyReminder('en', { collaborative: true }),
    ]) assert.equal(rendered.includes(reminder), false, tag)
    assert.equal(rendered.includes('提示：'), false, tag)
    assert.equal(rendered.includes('Note:'), false, tag)
  }

  const compactTool = createOrchestrateTool({
    defineTool: (d) => d,
    subagents: trackedSubagents(async () => textResult('x'.repeat(61396))).subagents,
    config: { ...cfg(), mainAgentCollaborationEnabled: true },
    getLocale: () => 'zh',
    leases: createWriteLeases(), getWorkspaceRoot: () => 'C:/repo',
  })
  const compact = await compactTool.execute({ ...args }, exec())
  assert.equal(compact.compact, true)
  assert.equal(compact.background, false)
  const compactText = compactTool.output.render({}, compact)[0].text
  assert.equal(compactText.includes('提示：'), false)
  assert.equal(compactText.includes(HANDOFF_RECENCY_REMINDER), false)
  assert.equal(compactText.includes(HANDOFF_RECENCY_REMINDER_COLLAB), false)
})

test('C1 background:false stays foreground even when official jobs are present', async () => {
  const { subagents, calls } = trackedSubagents(async () => textResult('small'))
  const service = createJobService()
  const results = createBatchResults()
  const definition = createOrchestrateTool({
    defineTool: (d) => d, subagents, config: cfg(), leases: createWriteLeases(), results, jobs: () => service,
    getWorkspaceRoot: () => 'C:/repo',
  })
  const result = await definition.execute({
    cwd: 'C:/repo', writeScope: [TEST_SCOPE[0]], items: [1], stages: [{ name: 's', prompt: 'p' }], background: false,
  }, exec())
  assert.equal(service.calls.length, 0, 'foreground must not create a background Job')
  assert.equal(calls.length, 1)
  assert.equal(result.agentsStarted, 1)
  assert.deepEqual(Object.keys(result).sort(), ['agentsStarted', 'details', 'errors', 'kind', 'results'])
  assert.match(result.details.batchId, /^batch-main-/)
  const rendered = definition.output.render({}, result)[0].text
  assert.ok(rendered.includes(result.details.batchId), 'explicit foreground rendering names the batch')
  assert.match(rendered, /delegate_status\(action: "result"/)
  assert.match(rendered, /取件/)
})

test('C1 missing jobs or an explicitly unavailable controller degrades explicitly to foreground, never faking a job', async () => {
  const cases = [
    ['no service', () => undefined, 'jobs-unavailable'],
    ['no controller', () => createJobService({
      failBefore: Object.assign(new Error('background jobs unavailable: no job controller serves this agent'), { code: 'JOB_CONTROLLER_UNAVAILABLE' }),
    }), 'job-controller-unavailable'],
  ]
  for (const [label, resolver, code] of cases) {
    const log = []
    const results = createTracedBatchResults(log)
    const { subagents, calls } = trackedSubagents(async () => textResult('degraded-ok'))
    const service = resolver()
    const definition = createOrchestrateTool({
      defineTool: (d) => d, subagents, config: cfg(), leases: createWriteLeases(), results, jobs: () => service,
      getWorkspaceRoot: () => 'C:/repo', stageTracking: fakeStageTracking(log),
    })
    const result = await definition.execute({
      cwd: 'C:/repo', writeScope: [TEST_SCOPE[0]], items: [1], stages: [{ name: 's', prompt: 'p' }],
    }, exec())
    assert.equal(calls.length, 1, label + ': the foreground fallback runs once')
    assert.equal(result.agentsStarted, 1, label)
    assert.deepEqual(result.results[0].output, 'degraded-ok', label)
    const degraded = result.details?.backgroundDegraded
    assert.ok(degraded, label + ': degradation must be explicit')
    assert.equal(degraded.code, code, label)
    assert.equal(degraded.fallback, 'foreground', label)
    assert.match(degraded.message, /后台|Job|控制器/, label)
    const beginArgs = log.find((item) => item.type === 'begin').args
    assert.equal(result.details.batchId, beginArgs.batchId, label + ': a degraded small result also carries its real batchId')
    const rendered = definition.output.render({}, result)[0].text
    assert.match(rendered, /降级前台|已降级|降级为前台/, label)
    assert.ok(rendered.includes(beginArgs.batchId), label + ': degraded ordinary rendering names the batch')
    assert.ok(rendered.includes(`delegate_status(action: "result", batchId: "${beginArgs.batchId}", offset: 0)`), label + ': degraded rendering keeps the pickup hint')
    assert.match(rendered, /取件/, label)
    if (service) assert.equal(service.calls.length, 1, label + ': official start attempted only once')
    assert.equal(log.filter((item) => item.type === 'begin').length, 1, label + ': the foreground batch is recorded once')
    const final = JSON.parse((await results.read({ owner: 'main', batchId: log.find((item) => item.type === 'begin').args.batchId })).text)
    assert.equal(final.details.backgroundDegraded.code, code, label)
  }
})

test('C1 other official job start failures never rerun in foreground and respect the job limit', async () => {
  const limit = Object.assign(new Error('background job limit reached for this owner (limit: 10)'), { code: 'JOB_LIMIT_REACHED' })
  const cases = [
    ['limit', { failBefore: limit }, /JOB_LIMIT_REACHED|limit reached|上限/, 'JOB_LIMIT_REACHED'],
    ['generic before starter', { failBefore: new Error('host registry exploded') }, /host registry exploded/, undefined],
    ['failure after run', { failAfterRun: new Error('registry commit failed') }, /registry commit failed/, undefined],
  ]
  for (const [label, options, pattern, code] of cases) {
    const log = []
    const results = createTracedBatchResults(log)
    const { subagents, calls } = trackedSubagents(async () => textResult('must-not-run'))
    const service = createJobService(options)
    const definition = createOrchestrateTool({
      defineTool: (d) => d, subagents, config: cfg(), leases: createWriteLeases(), results, jobs: () => service,
      getWorkspaceRoot: () => 'C:/repo',
    })
    const error = await definition.execute({
      cwd: 'C:/repo', writeScope: [TEST_SCOPE[0]], items: [1], stages: [{ name: 's', prompt: 'p' }],
    }, exec()).then(() => null, (failure) => failure)
    assert.ok(error, label + ': start failure must reject the call')
    assert.match(error.message, pattern, label)
    if (code !== undefined) assert.equal(error.code, code, label)
    assert.equal(service.calls.length, 1, label + ': no retry or duplicate official start')
    assert.equal(calls.length, 0, label + ': no fallback foreground worker may start')
    assert.equal(log.filter((item) => item.type === 'begin').length, 0, label + ': no batch execution began')
  }
})

// ---- 62 batch results: direct runOrchestration stage records, abort cleanup and sandbox diagnostics ----

function stageLedger() {
  const started = []
  const ended = []
  const tracking = {
    assertActive() {},
    isDisposing: () => false,
    async beforeLaunch() {},
    async stageStarted(batch, handle, stage) {
      started.push({ batchId: batch.batchId, childId: handle.childId, stage })
    },
    async stageEnded(batch, handle, outcome) {
      ended.push({ batchId: batch.batchId, childId: handle.childId, outcome })
    },
    canFinishBatch: () => true,
    async finishBatch() {},
  }
  return { started, ended, tracking }
}

function directBatch(batchId) {
  return { batchId, parent: { id: 'main' }, write: { cwd: 'C:/repo' }, children: new Map(), inFlightStarts: 0 }
}

test('stage record: successful stages are saved and ended before the next stage is scheduled', async () => {
  const events = []
  const records = []
  const ledger = stageLedger()
  const { subagents, calls, disposed } = trackedSubagents(async (spec) => {
    const itemIndex = itemOf(spec)
    const stageIndex = stageOf(spec)
    events.push('start:' + itemIndex + ':' + stageIndex)
    return textResult('out-' + itemIndex + '-' + stageIndex)
  })
  const stageTracking = {
    ...ledger.tracking,
    async stageStarted(batch, handle, stage) {
      await ledger.tracking.stageStarted(batch, handle, stage)
      events.push('started:' + stage.itemIndex + ':' + stage.stageIndex)
    },
    async stageEnded(batch, handle, outcome) {
      await ledger.tracking.stageEnded(batch, handle, outcome)
      const started = ledger.started.find((entry) => entry.childId === handle.childId)
      events.push('ended:' + started.stage.itemIndex + ':' + started.stage.stageIndex)
    },
  }
  const result = await runOrchestration({
    plan: {
      cwd: 'C:/repo', items: ['a', 'b'],
      stages: [{ name: 'first', prompt: 'p1' }, { name: 'second', prompt: 'p2' }],
      maxConcurrency: 1, readOnly: true,
    },
    parent: { id: 'main' }, defaultRoute: ROUTE, maxDepth: 2, subagents,
    signal: new AbortController().signal,
    background: false, batchResultId: 'result-batch-1',
    sharedBatch: directBatch('local-batch-1'), stageTracking,
    onStageResult: async (record) => {
      events.push('saved:' + record.itemIndex + ':' + record.stageIndex)
      records.push(record)
      await delay(5)
    },
  })
  assert.deepEqual(events, [
    'start:0:0', 'started:0:0', 'saved:0:0', 'ended:0:0',
    'start:1:0', 'started:1:0', 'saved:1:0', 'ended:1:0',
    'start:0:1', 'started:0:1', 'saved:0:1', 'ended:0:1',
    'start:1:1', 'started:1:1', 'saved:1:1', 'ended:1:1',
  ])
  assert.equal(calls.length, 4)
  assert.deepEqual(records, [
    { itemIndex: 0, stageIndex: 0, childId: 'child-1', agentName: 'worker-1', output: 'out-0-0' },
    { itemIndex: 1, stageIndex: 0, childId: 'child-2', agentName: 'worker-2', output: 'out-1-0' },
    { itemIndex: 0, stageIndex: 1, childId: 'child-3', agentName: 'worker-3', output: 'out-0-1' },
    { itemIndex: 1, stageIndex: 1, childId: 'child-4', agentName: 'worker-4', output: 'out-1-1' },
  ])
  assert.deepEqual(ledger.started, calls.map((spec, index) => ({
    batchId: 'local-batch-1',
    childId: 'child-' + (index + 1),
    stage: {
      activeRoute: { provider: 'nexus-deepseek', model: 'deepseek-v4.1-flash' },
      itemIndex: itemOf(spec), stageIndex: stageOf(spec), label: spec.label,
      background: false, batchResultId: 'result-batch-1', cwd: 'C:/repo', agentName: 'worker-' + (index + 1),
    },
  })))
  assert.deepEqual(ledger.ended.map((entry) => entry.outcome), [
    { ok: true, stopReason: 'completed' },
    { ok: true, stopReason: 'completed' },
    { ok: true, stopReason: 'completed' },
    { ok: true, stopReason: 'completed' },
  ])
  assert.deepEqual(result.results.map((entry) => entry.output), ['out-0-1', 'out-1-1'])
  assert.equal(result.agentsStarted, 4)
  assert.deepEqual(result.errors, [])
  assert.equal(disposed.length, 4)
})

test('stage record: stageStarted cwd follows the lease-authorized write cwd, never the raw plan spelling', async () => {
  for (const { label, planCwd, authorizedCwd } of [
    ['omitted plan cwd', undefined, 'C:/repo'],
    ['relative plan cwd', 'work', 'C:/repo/work'],
  ]) {
    const ledger = stageLedger()
    const { subagents, calls } = trackedSubagents(async () => textResult('ok'))
    const batch = directBatch('cwd-batch')
    batch.write = { cwd: authorizedCwd }
    const plan = { items: ['a'], stages: [{ name: 'only', prompt: 'p' }], maxConcurrency: 1, readOnly: true }
    if (planCwd !== undefined) plan.cwd = planCwd
    const result = await runOrchestration({
      plan, parent: { id: 'main' }, defaultRoute: ROUTE, maxDepth: 2, subagents,
      signal: new AbortController().signal, sharedBatch: batch, stageTracking: ledger.tracking,
    })
    assert.equal(result.agentsStarted, 1, label)
    assert.equal(calls.length, 1, label)
    assert.equal(calls[0].cwd, planCwd, label + ': the host activation keeps the raw plan cwd spelling')
    assert.equal(ledger.started[0].stage.cwd, authorizedCwd, label + ': stageStarted records the lease-authorized cwd')
  }
})

test('stage record: worker failures, JSON parse failures and schema failures are saved as errors and never marked successful', async () => {
  const schema = { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'], additionalProperties: false }
  const records = []
  const ledger = stageLedger()
  const { subagents, calls, disposed } = trackedSubagents(async (spec) => {
    if (itemOf(spec) === 0) return textResult('not json')
    if (itemOf(spec) === 1) return { ...textResult('{"answer":"wrong"}'), structured: { answer: 99 } }
    if (itemOf(spec) === 2) throw new Error('worker exploded')
    return { output: [], stopReason: 'aborted' }
  })
  const result = await runOrchestration({
    plan: {
      cwd: 'C:/repo', items: ['parse', 'schema', 'reject', 'stopped'], maxConcurrency: 1, readOnly: true,
      stages: [{ name: 'only', prompt: 'p', schema }, { name: 'later', prompt: 'must not run' }],
    },
    parent: { id: 'main' }, defaultRoute: ROUTE, maxDepth: 2, subagents,
    signal: new AbortController().signal,
    sharedBatch: directBatch('local-batch-2'), stageTracking: ledger.tracking,
    onStageResult: async (record) => { records.push(record) },
  })
  assert.equal(calls.length, 4, 'a failed stage never schedules the next stage')
  for (const spec of calls) assert.equal('outputSchema' in spec, false)
  assert.equal(disposed.length, 4)
  assert.deepEqual(result.results, [null, null, null, null])
  assert.equal(result.agentsStarted, 4)
  assert.deepEqual(records.map((record) => [record.itemIndex, record.stageIndex, record.childId, record.agentName, 'output' in record, 'error' in record]), [
    [0, 0, 'child-1', 'worker-1', false, true],
    [1, 0, 'child-2', 'worker-2', false, true],
    [2, 0, 'child-3', 'worker-3', false, true],
    [3, 0, 'child-4', 'worker-4', false, true],
  ])
  assert.match(records[0].error, /不是严格 JSON/)
  assert.match(records[1].error, /文本结果不符合本阶段 schema/)
  assert.equal(records[2].error, 'worker exploded')
  assert.match(records[3].error, /以 "aborted" 原因停止/)
  assert.deepEqual(ledger.ended.map((entry) => entry.outcome), [
    { ok: false, stopReason: 'error', error: records[0].error },
    { ok: false, stopReason: 'error', error: records[1].error },
    { ok: false, stopReason: 'error', error: records[2].error },
    { ok: false, stopReason: 'aborted', error: records[3].error },
  ])
  assert.deepEqual(result.errors.map((entry) => entry.message), records.map((record) => record.error))
  assert.deepEqual(result.errors.map((entry) => entry.stage), ['only', 'only', 'only', 'only'])
  for (const entry of ledger.ended) assert.notEqual(entry.outcome.stopReason, 'completed')
})

test('stage record: abort saves an already-started stage as an aborted error before the call rejects', async () => {
  const records = []
  const ledger = stageLedger()
  let markSecondStarted
  const secondStarted = new Promise((resolve) => { markSecondStarted = resolve })
  const { subagents, calls, disposed } = trackedSubagents(async (spec) => {
    if (itemOf(spec) === 0 && stageOf(spec) === 0) return textResult('first-saved')
    markSecondStarted()
    return new Promise((resolve) => {
      const finish = () => resolve({ output: [], stopReason: 'aborted' })
      if (spec.signal.aborted) finish()
      else spec.signal.addEventListener('abort', finish, { once: true })
    })
  })
  const ac = new AbortController()
  const reason = new Error('batch aborted')
  const running = runOrchestration({
    plan: { cwd: 'C:/repo', items: ['one'], stages: [{ name: 'first', prompt: 'p1' }, { name: 'second', prompt: 'p2' }], maxConcurrency: 1, readOnly: true },
    parent: { id: 'main' }, defaultRoute: ROUTE, maxDepth: 2, subagents,
    signal: ac.signal, sharedBatch: directBatch('local-batch-3'), stageTracking: ledger.tracking,
    onStageResult: async (record) => { await delay(5); records.push(record) },
  })
  await secondStarted
  assert.equal(calls.length, 2)
  await waitUntil(() => ledger.started.length === 2)
  await delay(10)
  ac.abort(reason)
  await assert.rejects(running, (error) => error === reason)
  assert.equal(disposed.length, 2)
  assert.deepEqual(records, [
    { itemIndex: 0, stageIndex: 0, childId: 'child-1', agentName: 'worker-1', output: 'first-saved' },
    { itemIndex: 0, stageIndex: 1, childId: 'child-2', agentName: 'worker-2', error: 'batch aborted' },
  ])
  assert.deepEqual(ledger.ended.map((entry) => entry.outcome), [
    { ok: true, stopReason: 'completed' },
    { ok: false, stopReason: 'aborted', error: 'batch aborted' },
  ])
})

test('stage record abort: foreground rejects immediately and later records the late start after deferred disposal', async () => {
  let releaseStart
  let releaseDispose
  const startGate = new Promise((resolve) => { releaseStart = resolve })
  const disposeGate = new Promise((resolve) => { releaseDispose = resolve })
  const events = []
  const records = []
  const ledger = stageLedger()
  const sharedStarts = new Set()
  const subagents = {
    resolveMaxDepth: () => 3,
    async startActivation() {
      await startGate
      return {
        childId: 'late-child', agentName: 'late-worker',
        result: new Promise(() => {}),
        dispose: async () => { await disposeGate; events.push('disposed') },
      }
    },
  }
  const ac = new AbortController()
  const reason = new Error('foreground stop')
  const running = runOrchestration({
    plan: { cwd: 'C:/repo', items: ['one'], stages: [{ name: 'only', prompt: 'p' }], maxConcurrency: 1, readOnly: true },
    parent: { id: 'main' }, defaultRoute: ROUTE, maxDepth: 2, subagents, signal: ac.signal,
    background: false, batchResultId: 'late-result', sharedBatch: directBatch('late-batch'), sharedStarts,
    stageTracking: ledger.tracking,
    onStageResult: async (record) => { events.push('saved'); records.push(record) },
  })
  const outcome = running.then(() => ({ value: true }), (error) => ({ error }))
  await delay(10)
  ac.abort(reason)
  const early = await Promise.race([outcome, delay(80).then(() => null)])
  assert.ok(early !== null && early.error === reason, 'foreground rejects without waiting for the late start')
  assert.equal(sharedStarts.size, 1)
  assert.deepEqual(events, [])
  releaseStart()
  await delay(20)
  assert.equal(sharedStarts.size, 1, 'the deferred pending start still owns cleanup until disposal completes')
  assert.deepEqual(events, [])
  releaseDispose()
  await waitUntil(() => records.length === 1 && ledger.ended.length === 1 && sharedStarts.size === 0)
  assert.deepEqual(events, ['disposed', 'saved'])
  assert.deepEqual(records, [{ itemIndex: 0, stageIndex: 0, childId: 'late-child', agentName: 'late-worker', error: 'foreground stop' }])
  assert.deepEqual(ledger.ended[0].outcome, { ok: false, stopReason: 'aborted', error: 'foreground stop' })
  assert.deepEqual(ledger.started[0].stage, {
    activeRoute: { provider: 'nexus-deepseek', model: 'deepseek-v4.1-flash' },
    itemIndex: 0, stageIndex: 0, label: 'orchestrate only (item 1/1, stage 1/1)',
    background: false, batchResultId: 'late-result', cwd: 'C:/repo', agentName: 'late-worker',
  })
})

test('stage record abort: background waits for the late start, disposal, save and stage end before rejecting', async () => {
  let releaseStart
  let releaseDispose
  const startGate = new Promise((resolve) => { releaseStart = resolve })
  const disposeGate = new Promise((resolve) => { releaseDispose = resolve })
  const events = []
  const records = []
  const ledger = stageLedger()
  const sharedStarts = new Set()
  const subagents = {
    resolveMaxDepth: () => 3,
    async startActivation() {
      await startGate
      return {
        childId: 'late-child', agentName: 'late-worker',
        result: new Promise(() => {}),
        dispose: async () => { await disposeGate; events.push('disposed') },
      }
    },
  }
  const ac = new AbortController()
  const reason = new Error('background stop')
  const running = runOrchestration({
    plan: { cwd: 'C:/repo', items: ['one'], stages: [{ name: 'only', prompt: 'p' }], maxConcurrency: 1, readOnly: true },
    parent: { id: 'main' }, defaultRoute: ROUTE, maxDepth: 2, subagents, signal: ac.signal,
    background: true, batchResultId: 'late-result', sharedBatch: directBatch('late-batch-bg'), sharedStarts,
    stageTracking: ledger.tracking,
    onStageResult: async (record) => { events.push('saved'); records.push(record) },
  })
  let settled = false
  const outcome = running.then(() => ({ value: true }), (error) => ({ error })).finally(() => { settled = true })
  await delay(10)
  ac.abort(reason)
  await delay(30)
  assert.equal(settled, false, 'background must not settle while the late start is pending')
  assert.equal(sharedStarts.size, 1)
  releaseStart()
  await delay(20)
  assert.equal(settled, false, 'background must wait for disposal to finish')
  assert.deepEqual(events, [])
  releaseDispose()
  const finished = await outcome
  assert.equal(finished.error, reason)
  assert.equal(settled, true)
  assert.deepEqual(events, ['disposed', 'saved'])
  assert.deepEqual(records, [{ itemIndex: 0, stageIndex: 0, childId: 'late-child', agentName: 'late-worker', error: 'background stop' }])
  assert.deepEqual(ledger.ended[0].outcome, { ok: false, stopReason: 'aborted', error: 'background stop' })
  assert.equal(ledger.started[0].stage.background, true)
  assert.equal(sharedStarts.size, 0, 'the caller can finish immediately after the background call settles')
})

test('stage record abort: item isolation defers cleanup in foreground and awaits it in background', async () => {
  for (const background of [false, true]) {
    const label = background ? 'background' : 'foreground'
    let releaseStart
    let releaseDispose
    let releaseFinish
    const startGate = new Promise((resolve) => { releaseStart = resolve })
    const disposeGate = new Promise((resolve) => { releaseDispose = resolve })
    const finishGate = new Promise((resolve) => { releaseFinish = resolve })
    const events = []
    const records = []
    const ledger = stageLedger()
    const finished = []
    const batch = directBatch('iso-batch')
    const itemIsolation = {
      prepare() {
        return {
          worktree: { execCwd: 'C:/repo' },
          write: { cwd: 'C:/repo', writeScope: [TEST_SCOPE[0]], lease: { scope: [TEST_SCOPE[0]] }, entries: [{ path: TEST_SCOPE[0] }] },
          batch, started: false, pendingStarts: new Set(),
        }
      },
      bind() {},
      async finish(workspace, index) { await finishGate; events.push('finished'); finished.push(index) },
      defer(pending, finish) {
        events.push('deferred')
        void pending.then(finish).catch(() => { events.push('failed-finish') })
      },
    }
    const subagents = {
      resolveMaxDepth: () => 3,
      async startActivation() {
        await startGate
        return {
          childId: 'iso-late', agentName: 'iso-worker', result: new Promise(() => {}),
          dispose: async () => { await disposeGate; events.push('disposed') },
        }
      },
    }
    const ac = new AbortController()
    const reason = new Error(label + ' stop')
    const running = runOrchestration({
      plan: { cwd: 'C:/repo', items: ['one'], stages: [{ name: 'only', prompt: 'p' }], maxConcurrency: 1, readOnly: true },
      parent: { id: 'main' }, defaultRoute: ROUTE, maxDepth: 2, subagents, signal: ac.signal,
      itemIsolation, stageTracking: ledger.tracking, background,
      onStageResult: async (record) => { events.push('saved'); records.push(record) },
    })
    const outcome = running.then(() => ({ value: true }), (error) => ({ error }))
    const early = await Promise.race([outcome, delay(20).then(() => null)])
    assert.equal(early, null, label + ': the start is still pending before abort')
    ac.abort(reason)
    let settled = false
    void outcome.then(() => { settled = true })
    if (!background) {
      const earlyOutcome = await Promise.race([outcome, delay(100).then(() => null)])
      assert.ok(earlyOutcome !== null && earlyOutcome.error === reason, 'foreground rejects without waiting for deferred cleanup')
      await waitUntil(() => events.includes('deferred'))
    } else {
      await delay(40)
      assert.equal(settled, false, 'background waits for the late start and cleanup')
    }
    releaseStart()
    await delay(20)
    assert.equal(finished.length, 0)
    assert.equal(records.length, 0)
    releaseDispose()
    await delay(20)
    assert.equal(finished.length, 0, label + ': finish waits for its cleanup gate')
    assert.deepEqual(events.filter((event) => event === 'disposed' || event === 'saved'), ['disposed', 'saved'])
    releaseFinish()
    const final = await outcome
    assert.equal(final.error, reason)
    assert.deepEqual(finished, [0])
    assert.deepEqual(records, [{ itemIndex: 0, stageIndex: 0, childId: 'iso-late', agentName: 'iso-worker', error: reason.message }])
    assert.deepEqual(ledger.ended[0].outcome, { ok: false, stopReason: 'aborted', error: reason.message })
    assert.equal(events.includes('failed-finish'), false)
    assert.equal(events.indexOf('disposed') < events.indexOf('saved'), true)
    assert.equal(events.indexOf('saved') < events.indexOf('finished'), true)
    if (!background) assert.equal(events.indexOf('deferred') < events.indexOf('disposed'), true)
    else assert.equal(events.includes('deferred'), false)
  }
})

test('stage record: trusted sandbox denials are annotated with cwd and paths before errors become text; untrusted errors pass through', async () => {
  const target = 'C:/repo/src/out file.txt'
  const cause = Object.assign(new Error('EPERM'), { code: 'EPERM' })
  const trusted = Object.assign(new Error('file access denied'), { name: 'FsError', code: 'FS_SANDBOX_DENIED', mode: 'workspace-write', cause })
  const untrustedMessage = 'sandbox mentioned FS_SANDBOX_DENIED: cannot write "' + target + '": file access denied under workspace-write mode'
  const records = []
  const subagents = {
    resolveMaxDepth: () => 3,
    async startActivation(spec) {
      if (itemOf(spec) === 0) throw trusted
      throw new Error(untrustedMessage)
    },
  }
  const result = await runOrchestration({
    plan: {
      cwd: 'C:/repo', items: ['trusted', 'untrusted'], stages: [{ name: 'only', prompt: 'p' }],
      maxConcurrency: 1, writeScope: [target],
    },
    parent: { id: 'main' }, defaultRoute: ROUTE, maxDepth: 2, subagents, signal: new AbortController().signal,
    writeScope: [target], onStageResult: async (record) => { records.push(record) },
  })
  assert.deepEqual(records, [], 'a start failure without a handle is not a stage record')
  assert.deepEqual(result.results, [null, null])
  const message = result.errors[0].message
  assert.ok(message.startsWith('file access denied'), 'original host message stays first')
  for (const part of ['具体路径："' + target + '"', '宿主层：dsh-fs-sandbox', '操作指引', 'workspace-write', '宿主沙箱权限与审批']) {
    assert.ok(message.includes(part), 'diagnostic missing ' + part + ': ' + message)
  }
  assert.equal(message.split('宿主层：').length - 1, 1)
  assert.equal(message, trusted.message)
  assert.equal(trusted.message.split('宿主层：').length - 1, 1)
  assert.equal(trusted.code, 'FS_SANDBOX_DENIED')
  assert.equal(trusted.name, 'FsError')
  assert.equal(trusted.cause, cause)
  assert.equal(result.errors[1].message, untrustedMessage)
  assert.equal(result.errors[1].message.includes('[dispatch-diagnostic]'), false)
})

test('stage record: a trusted sandbox rejection from the worker is annotated once before the saved error, stage end and payload message', async () => {
  const target = 'D:/work/outside.txt'
  const cause = Object.assign(new Error('EPERM'), { code: 'EPERM' })
  const host = Object.assign(new Error('cannot write "' + target + '": file access denied under workspace-write mode'), { name: 'FsError', code: 'FS_SANDBOX_DENIED', cause })
  const records = []
  const ledger = stageLedger()
  const { subagents } = trackedSubagents(async () => { throw host })
  const result = await runOrchestration({
    plan: { cwd: 'C:/repo', items: [1], stages: [{ name: 'only', prompt: 'p' }], maxConcurrency: 1, readOnly: true },
    parent: { id: 'main' }, defaultRoute: ROUTE, maxDepth: 2, subagents, signal: new AbortController().signal,
    batchResultId: 'diag-result', sharedBatch: directBatch('diag-batch'), stageTracking: ledger.tracking,
    onStageResult: async (record) => { records.push(record) },
  })
  assert.equal(records.length, 1)
  const saved = records[0]
  assert.equal(saved.childId, 'child-1')
  assert.equal(saved.agentName, 'worker-1')
  assert.equal('output' in saved, false)
  assert.equal(saved.error, ledger.ended[0].outcome.error)
  assert.equal(saved.error, result.errors[0].message)
  assert.equal(saved.error, host.message)
  assert.deepEqual(ledger.ended[0].outcome, { ok: false, stopReason: 'error', error: saved.error })
  assert.ok(saved.error.startsWith('cannot write "' + target + '": file access denied under workspace-write mode'), 'original host message stays first')
  for (const part of ['具体路径："' + target + '"', '宿主层：dsh-fs-sandbox', '操作指引', 'workspace-write']) {
    assert.ok(saved.error.includes(part), 'diagnostic missing ' + part + ': ' + saved.error)
  }
  assert.equal(host.message.split('宿主层：').length - 1, 1)
  assert.equal(host.code, 'FS_SANDBOX_DENIED')
  assert.equal(host.cause, cause)
})

test('stage record: onStageResult keeps the complete oversized payload while low-level calls still enforce the serialized limit', async () => {
  const big = 'x'.repeat(61396)
  const records = []
  const plan = { cwd: 'C:/repo', items: [1], stages: [{ name: 'only', prompt: 'p' }], maxConcurrency: 1, readOnly: true }
  const { subagents } = trackedSubagents(async () => textResult(big))
  const result = await runOrchestration({
    plan, parent: { id: 'main' }, defaultRoute: ROUTE, maxDepth: 2, subagents, signal: new AbortController().signal,
    onStageResult: async (record) => { records.push(record) },
  })
  assert.equal(result.results[0].output, big)
  assert.ok(JSON.stringify(result).length > LIMITS.serializedResultChars)
  assert.equal(records.length, 1)
  assert.equal(records[0].output, big)
  const again = trackedSubagents(async () => textResult(big))
  await assert.rejects(
    () => runOrchestration({
      plan, parent: { id: 'main' }, defaultRoute: ROUTE, maxDepth: 2, subagents: again.subagents,
      signal: new AbortController().signal,
    }),
    /超过 50000 字符上限/,
  )
})

test('stage record: a rejected save fails the stage instead of reporting a successful stage end', async () => {
  const ledger = stageLedger()
  const records = []
  const { subagents, calls, disposed } = trackedSubagents(async () => textResult('unsaved-output'))
  const result = await runOrchestration({
    plan: { cwd: 'C:/repo', items: ['one'], stages: [{ name: 'first', prompt: 'p1' }, { name: 'second', prompt: 'p2' }], maxConcurrency: 1, readOnly: true },
    parent: { id: 'main' }, defaultRoute: ROUTE, maxDepth: 2, subagents, signal: new AbortController().signal,
    sharedBatch: directBatch('save-fail-batch'), stageTracking: ledger.tracking,
    onStageResult: async (record) => { records.push(record); throw new Error('disk full') },
  })
  assert.equal(calls.length, 1, 'the next stage is not scheduled after a failed save')
  assert.equal(disposed.length, 1)
  assert.equal(records.length, 1, 'a failed save is not retried as another stage record')
  assert.deepEqual(records.map((record) => record.output), ['unsaved-output'])
  assert.deepEqual(result.results, [null])
  assert.deepEqual(result.errors, [{ index: 0, stage: 'first', message: 'disk full' }])
  assert.deepEqual(ledger.ended.map((entry) => entry.outcome), [{ ok: false, stopReason: 'error', error: 'disk full' }])
})

const CALL_DEDUPE_TEST_LIMIT = ORCHESTRATE_CALL_DEDUPE_LIMIT

test('small foreground results always carry batch details and pickup guidance', async () => {
  const { subagents, calls } = trackedSubagents(async () => textResult('small'))
  const definition = createOrchestrateTool({
    defineTool: (entry) => entry, subagents, config: cfg(), leases: createWriteLeases(), getWorkspaceRoot: () => 'C:/repo',
  })
  const result = await definition.execute({
    items: [1], stages: [{ name: 's', prompt: 'p' }], writeScope: TEST_SCOPE, background: false,
  }, exec())
  assert.deepEqual(Object.keys(result).sort(), ['agentsStarted', 'details', 'errors', 'kind', 'results'])
  assert.match(result.details.batchId, /^batch-main-/)
  assert.equal(calls.length, 1)
  const text = definition.output.render({}, result)[0].text
  assert.ok(text.startsWith('orchestration 完成：1/1 个条目，0 个错误，启动 1 个 worker'))
  assert.ok(text.includes(result.details.batchId))
  assert.ok(text.includes('delegate_status(action: "result", batchId: "' + result.details.batchId + '", offset: 0)'))
  assert.match(text, /取件/)
})

test('C1 dedupe: a concurrent duplicate of one foreground host call shares one execution and receipt', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const log = []
  const results = createTracedBatchResults(log)
  const { subagents, calls } = trackedSubagents(async () => { await gate; return textResult('once') })
  const definition = createOrchestrateTool({
    defineTool: (entry) => entry, subagents, config: cfg(), leases: createWriteLeases(), results, getWorkspaceRoot: () => 'C:/repo',
  })
  const args = {
    cwd: 'C:/repo', writeScope: [TEST_SCOPE[0]], items: [1], stages: [{ name: 's', prompt: 'p' }], background: false,
  }
  const runExec = { ...exec(), callId: 'call-foreground-1', rootCallId: 'outer-foreground' }
  const first = definition.execute(args, runExec)
  const duplicate = definition.execute({ ...args }, { ...runExec, signal: new AbortController().signal })
  await delay(15)
  const beforeRelease = calls.length
  release()
  const [a, b] = await Promise.all([first, duplicate])
  assert.equal(beforeRelease, 1, 'the duplicate never starts a second worker while the original is in flight')
  assert.equal(calls.length, 1)
  assert.equal(a, b, 'both deliveries observe the same receipt')
  assert.equal(log.filter((entry) => entry.type === 'open').length, 1)
  assert.equal(log.filter((entry) => entry.type === 'begin').length, 1)
  assert.equal(log.filter((entry) => entry.type === 'finish').length, 1)
  const begin = log.find((entry) => entry.type === 'begin').args
  assert.equal(a.details.batchId, begin.batchId)
  assert.equal(definition.output.render(args, a)[0].text.includes(begin.batchId), true)
  const replay = await definition.execute(args, runExec)
  assert.equal(replay, a, 'a settled call replays its receipt instead of dispatching again')
  assert.equal(calls.length, 1)
})

test('C1 dedupe: repeated submissions of one background host call create one official Job and replay its running receipt', async () => {
  const log = []
  const results = createTracedBatchResults(log)
  const service = createJobService()
  const { subagents, calls } = trackedSubagents(async () => textResult('background-once'))
  const definition = createOrchestrateTool({
    defineTool: (entry) => entry, subagents, config: cfg(), leases: createWriteLeases(), results,
    jobs: () => service, getWorkspaceRoot: () => 'C:/repo', stageTracking: fakeStageTracking(log),
  })
  const args = { cwd: 'C:/repo', writeScope: [TEST_SCOPE[0]], items: [1], stages: [{ name: 's', prompt: 'p' }] }
  const runExec = { ...exec(), agent: { id: 'root-dedupe' }, callId: 'call-background-1', rootCallId: 'outer-background' }
  const [a, b] = await Promise.all([
    definition.execute(args, runExec),
    definition.execute({ ...args }, { ...runExec, signal: new AbortController().signal }),
  ])
  assert.equal(a, b)
  assert.equal(a.background, true)
  assert.equal(a.status, 'running')
  assert.equal(service.calls.length, 1, 'one official jobs.start for one host call')
  const outcome = await service.wait(a.jobId)
  assert.equal(outcome.status, 'completed')
  assert.equal(calls.length, 1)
  assert.equal(log.filter((entry) => entry.type === 'begin').length, 1)
  assert.equal(log.filter((entry) => entry.type === 'finish').length, 1)
  assert.equal(log.find((entry) => entry.type === 'begin').args.batchId, a.batchId)
  const replay = await definition.execute(args, runExec)
  assert.equal(replay, a, 'a settled background call replays the same running receipt')
  assert.equal(service.calls.length, 1)
  assert.equal(calls.length, 1)
})

test('C1 dedupe: identity is the per-call exec.callId inside its owning session, never rootCallId shared by PTC siblings', async () => {
  const results = createBatchResults()
  const { subagents, calls } = trackedSubagents(async () => textResult('sibling'))
  const definition = createOrchestrateTool({
    defineTool: (entry) => entry, subagents, config: cfg(), leases: createWriteLeases(), results, getWorkspaceRoot: () => 'C:/repo',
  })
  const args = {
    cwd: 'C:/repo', readOnly: true, items: [1], stages: [{ name: 's', prompt: 'p' }], background: false,
  }
  const session = { id: 'session-shared' }
  const agent = { id: 'root-ptc', session }
  const outerCallId = 'call-outer-ptc'
  const siblingOne = { agent, signal: new AbortController().signal, cwd: 'C:/repo', callId: outerCallId + ':ptc:1', rootCallId: outerCallId }
  const siblingTwo = { agent, signal: new AbortController().signal, cwd: 'C:/repo', callId: outerCallId + ':ptc:2', rootCallId: outerCallId }
  const [one, two] = await Promise.all([definition.execute(args, siblingOne), definition.execute(args, siblingTwo)])
  assert.equal(calls.length, 2, 'two PTC sub-calls sharing rootCallId are two distinct host calls')
  assert.notEqual(one.details.batchId, two.details.batchId)
  const clonedExec = { ...siblingOne, agent: { id: 'root-ptc', session: { id: 'session-shared' } } }
  assert.equal(await definition.execute(args, clonedExec), one, 'the same session id and callId are one identity across exec clones')
  assert.equal(calls.length, 2)
  const otherSession = { ...siblingOne, agent: { id: 'root-ptc', session: { id: 'session-other' } } }
  const foreign = await definition.execute(args, otherSession)
  assert.equal(calls.length, 3, 'the same callId in another session is a different call')
  assert.notEqual(foreign.details.batchId, one.details.batchId)
})

test('C1 dedupe: missing or blank exec.callId never guesses from identical arguments or rootCallId', async () => {
  const results = createBatchResults()
  const { subagents, calls } = trackedSubagents(async () => textResult('no-id'))
  const definition = createOrchestrateTool({
    defineTool: (entry) => entry, subagents, config: cfg(), leases: createWriteLeases(), results, getWorkspaceRoot: () => 'C:/repo',
  })
  const args = {
    cwd: 'C:/repo', writeScope: [TEST_SCOPE[0]], items: [1], stages: [{ name: 's', prompt: 'p' }], background: false,
  }
  const agent = { id: 'main' }
  const baseExec = { agent, signal: new AbortController().signal, cwd: 'C:/repo', rootCallId: 'root-only-id' }
  const first = await definition.execute(args, baseExec)
  const second = await definition.execute(args, baseExec)
  assert.equal(calls.length, 2, 'missing callId runs each submission; rootCallId is not a substitute')
  assert.notEqual(first.details.batchId, second.details.batchId)
  for (const blank of ['', '   ', 42, null]) {
    const before = calls.length
    const execWithBlank = { ...baseExec, callId: blank }
    await definition.execute(args, execWithBlank)
    await definition.execute(args, execWithBlank)
    assert.equal(calls.length, before + 2, 'blank/non-string callId ' + JSON.stringify(blank) + ' is not an identity')
  }
})

test('C1 dedupe ledger is bounded: the oldest settled call is released while recent calls still replay', async () => {
  const { subagents, calls } = trackedSubagents(async () => textResult('ok'))
  const results = createBatchResults({ maxBatches: CALL_DEDUPE_TEST_LIMIT + 10 })
  const definition = createOrchestrateTool({
    defineTool: (entry) => entry, subagents, config: cfg(), leases: createWriteLeases(), results, getWorkspaceRoot: () => 'C:/repo',
  })
  const agent = { id: 'main' }
  const run = (i) => definition.execute({
    items: [1], stages: [{ name: 's', prompt: 'p' }], writeScope: TEST_SCOPE,
  }, { agent, signal: new AbortController().signal, cwd: 'C:/repo', callId: 'bounded-' + i })
  for (let i = 0; i <= CALL_DEDUPE_TEST_LIMIT; i += 1) await run(i)
  assert.equal(calls.length, CALL_DEDUPE_TEST_LIMIT + 1)
  await run(CALL_DEDUPE_TEST_LIMIT)
  assert.equal(calls.length, CALL_DEDUPE_TEST_LIMIT + 1, 'the newest settled call stays cached')
  const evicted = await run(0)
  assert.equal(calls.length, CALL_DEDUPE_TEST_LIMIT + 2, 'the oldest settled entry was released after the bound')
  assert.equal(evicted.agentsStarted, 1)
  await run(CALL_DEDUPE_TEST_LIMIT)
  assert.equal(calls.length, CALL_DEDUPE_TEST_LIMIT + 2, 'memory remains bounded after old entries are released')
})

test('reused stages preflight only the inherited model and the requested effort before starting', async () => {
  const seen = []
  const selected = { provider: 'new', model: 'chosen' }
  const { calls, subagents } = trackedSubagents(async () => textResult('done'))
  const definition = createOrchestrateTool({
    defineTool: (d) => d, subagents, config: cfg(), leases: createWriteLeases(),
    stageTracking: { stageRuns: {} },
    resolveDefaultRoute() { throw new Error('unused default') },
    llm: {
      async resolveCallConfig(route) {
        seen.push(route)
        if (route.reasoningEffort === 'high') throw new Error('unsupported effort')
      },
    },
  })
  await assert.rejects(() => definition.execute({
    items: [1], writeScope: TEST_SCOPE, stages: [
      { name: 'first', prompt: 'p', ...selected },
      { name: 'same', prompt: 'p' },
      { name: 'effort', prompt: 'p', reasoning_effort: 'high' },
    ],
  }, exec()), /unsupported effort/)
  assert.deepEqual(seen, [selected, { ...selected, reasoningEffort: 'high' }])
  assert.equal(calls.length, 0)
})
