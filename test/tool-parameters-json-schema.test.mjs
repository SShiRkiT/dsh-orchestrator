import assert from 'node:assert/strict'
import test from 'node:test'
import { createDelegateTool, delegateParameters } from '../lib/delegate.js'
import { createDelegateStatusTool, delegateStatusParameters } from '../lib/delegate-status.js'
import { createOrchestrateTool, orchestrateParameters } from '../lib/orchestrate.js'
import { createWorktreeManageTool, worktreeManageParameters } from '../lib/worktree-manage.js'
import { compileAuthorParameters } from '../lib/locale.js'
import { createBatchResults } from '../lib/batch-results.js'
import { installToolSurface } from '../lib/tool-surface.js'
import { validateJsonSchemaValue } from '../lib/schema.js'

// Self-contained model of the host `defineTool` parameter compilation contract:
// authors pass per-property `required: true` maps, and the host compiles them into
// standard JSON Schema `{ type: 'object', properties, required? }` objects.
function hostDefineTool(spec) {
  return {
    ...spec,
    parameters: compileAuthorParameters(spec.parameters),
    execute: async (args) => spec.execute(args, {}),
  }
}

const FORBIDDEN_TOP_LEVEL = ['readOnly', 'cwd', 'action', 'prompt', 'writeScope', 'items']

function assertStandardParameterSchema(schema, label) {
  assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema), label + ': must be object')
  assert.equal(schema.type, 'object', label + ': root type must be object')
  assert.ok(schema.properties && typeof schema.properties === 'object', label + ': must have properties')
  assert.ok(!Object.hasOwn(schema, 'required: true'), label)
  for (const forbidden of FORBIDDEN_TOP_LEVEL) {
    assert.equal(Object.hasOwn(schema, forbidden), false, `${label}: author field '${forbidden}' leaked to schema root`)
  }
  for (const [key, node] of Object.entries(schema.properties)) {
    assertStandardValueSchema(node, `${label}.properties.${key}`, true)
  }
  if (schema.required !== undefined) {
    assert.ok(Array.isArray(schema.required) && schema.required.every((k) => typeof k === 'string'), label + ': required must be string[]')
    for (const key of schema.required) assert.ok(Object.hasOwn(schema.properties, key), label + ': required key missing from properties: ' + key)
  }
}

function assertStandardValueSchema(node, label, allowPropRequired = true) {
  assert.ok(node && typeof node === 'object' && !Array.isArray(node), label + ': node must be object')
  if (!Object.hasOwn(node, 'oneOf')) {
    assert.ok(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(node.type) || node.type === undefined, `${label}: bad type ${node.type}`)
  } else {
    assert.ok(Array.isArray(node.oneOf) && node.oneOf.length >= 2, label + ': oneOf needs 2+ branches')
    for (let i = 0; i < node.oneOf.length; i += 1) assertStandardValueSchema(node.oneOf[i], `${label}.oneOf[${i}]`, false)
  }
  if (allowPropRequired && Object.hasOwn(node, 'required')) {
    assert.ok(Array.isArray(node.required), `${label}: JSON Schema 'required' must be an array, not boolean`)
  } else {
    assert.equal(Object.hasOwn(node, 'required') && node.required === true, false, `${label}: required:true leaked into JSON Schema`)
  }
  if (node.type === 'object') {
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      assertStandardValueSchema(child, `${label}.properties.${key}`)
      assert.notEqual(child.required, true, `${label}.properties.${key}: required:true leaked`)
    }
  }
  if (node.type === 'array' && node.items) assertStandardValueSchema(node.items, `${label}.items`)
}

function buildAll(compiling) {
  const defineTool = compiling ? hostDefineTool : (definition) => definition
  const delegate = createDelegateTool({
    defineTool, subagents: {}, config: { workerReasoningEffort: { get: () => '' } },
    resolveSessionConfig: () => ({ enabled: true }),
  })
  const status = createDelegateStatusTool({ defineTool, toolName: 'delegate_status' })
  const orchestrate = createOrchestrateTool({
    defineTool, subagents: {}, config: {}, results: createBatchResults(),
  })
  const worktree = createWorktreeManageTool({ defineTool, worktrees: {} })
  return { delegate, delegate_status: status, orchestrate, worktree_manage: worktree }
}

for (const compileParameters of [undefined, compileAuthorParameters]) {
  test(`host-compiled defineTool exposes standard JSON Schema on all 4 tools (explicit compileParameters=${Boolean(compileParameters)})`, () => {
    const defineTool = (spec) => hostDefineTool(spec)
    const tools = {
      delegate: createDelegateTool({ defineTool, compileParameters, subagents: {}, config: { workerReasoningEffort: { get: () => '' } }, resolveSessionConfig: () => ({ enabled: true }) }),
      delegate_status: createDelegateStatusTool({ defineTool, compileParameters, toolName: 'delegate_status' }),
      orchestrate: createOrchestrateTool({ defineTool, compileParameters, subagents: {}, config: {}, results: createBatchResults() }),
      worktree_manage: createWorktreeManageTool({ defineTool, compileParameters, worktrees: {} }),
    }
    for (const [name, tool] of Object.entries(tools)) {
      assertStandardParameterSchema(tool.parameters, `${name} default`)
      assertStandardParameterSchema(tool.parametersFor('zh'), `${name} zh`)
      assertStandardParameterSchema(tool.parametersFor('en'), `${name} en`)
      assert.equal(tool.parametersFor('zh'), tool.parametersFor('zh'), name + ': stable zh reference')
      assert.equal(tool.parametersFor('en'), tool.parametersFor('en'), name + ': stable en reference')
      assert.notEqual(tool.parametersFor('zh'), tool.parametersFor('en'), name + ': zh/en parameters differ')
    }
    assert.ok(tools.delegate.parameters.required.includes('prompt'), 'delegate prompt required')
    assert.ok(tools.delegate.parameters.required.includes('description'), 'delegate description required')
    assert.equal(tools.delegate.parameters.properties.readOnly.type, 'boolean')
    assert.ok(tools.worktree_manage.parameters.required.includes('action'), 'worktree action required')
  })
}

test('pure fallback compileAuthorParameters matches explicit compileParameters and deep structure', () => {
  const direct = buildAll(true)
  for (const [name, tool] of Object.entries(direct)) {
    assertStandardParameterSchema(tool.parametersFor('zh'), name + ' fallback zh')
    assertStandardParameterSchema(tool.parametersFor('en'), name + ' fallback en')
    const expectedZh = compileAuthorParameters(
      name === 'delegate' ? delegateParameters('zh') :
      name === 'delegate_status' ? delegateStatusParameters('zh') :
      name === 'orchestrate' ? orchestrateParameters('zh') : worktreeManageParameters('zh'),
    )
    assert.deepEqual(tool.parametersFor('zh'), expectedZh, name + ': fallback equals pure compiler')
  }
  // Nested stages in orchestrate must lift required into arrays and leave no required:true leaks.
  const orch = direct.orchestrate.parametersFor('zh')
  assert.deepEqual(orch.properties.items.items, {})
  const stageNode = orch.properties.stages.items
  assert.equal(stageNode.type, 'object')
  assert.ok(stageNode.required.includes('prompt'))
  assertStandardValueSchema(stageNode, 'orchestrate.stages.items')
  // Nested object without `properties` (e.g. additionalProperties: true) keeps no empty properties map.
  const freeForm = compileAuthorParameters({ extra: { type: 'object', additionalProperties: true } })
  assert.deepEqual(freeForm.properties.extra, { type: 'object', additionalProperties: true })
  assertStandardValueSchema(freeForm.properties.extra, 'freeForm.extra')
})

test('pass-through mock defineTool keeps author parameter map for legacy unit tests', () => {
  const legacy = buildAll(false)
  assert.equal(legacy.delegate.parameters.readOnly.default, false)
  assert.equal(legacy.delegate.parameters.type, undefined)
  assert.equal(legacy.delegate_status.parameters.readOnly.type, 'boolean')
  assert.equal(legacy.worktree_manage.parameters.action.type, 'string')
})

test('tool-surface projection returns compiled schema and stable reference per locale', () => {
  const tools = {
    delegate: createDelegateTool({ defineTool: hostDefineTool, subagents: {}, config: { workerReasoningEffort: { get: () => '' } }, resolveSessionConfig: () => ({ enabled: true }) }),
    delegate_status: createDelegateStatusTool({ defineTool: hostDefineTool, toolName: 'delegate_status' }),
    orchestrate: createOrchestrateTool({ defineTool: hostDefineTool, subagents: {}, config: {}, results: createBatchResults() }),
    worktree_manage: createWorktreeManageTool({ defineTool: hostDefineTool, worktrees: {} }),
  }
  const entries = new Map(Object.values(tools).map((t) => [t.name, t]))
  const mainAgent = { id: 'main', options: {}, session: { header: {} } }
  let lang = 'zh'
  const ts = {
    registered: (name) => entries.get(name),
    names: () => ({ known: new Set(['restricted']) }),
    registrations: { get: (name) => entries.get(name), getAll: () => [...entries.values()] },
    getAll: (scope) => ts.registrations.getAll(scope),
    get: (name) => entries.get(name),
  }
  installToolSurface({
    tools: ts,
    allowed: ['delegate', 'orchestrate', 'delegate_status', 'worktree_manage'],
    locale: () => lang,
  })
  for (const name of Object.keys(tools)) {
    const p = ts.registrations.get(name, mainAgent).parameters
    assertStandardParameterSchema(p, 'surface zh ' + name)
    assert.equal(ts.registrations.get(name, mainAgent).parameters, p, name + ': cached surface keeps parameters ref')
  }
  lang = 'en'
  for (const name of Object.keys(tools)) {
    const pEn = ts.registrations.get(name, mainAgent).parameters
    assertStandardParameterSchema(pEn, 'surface en ' + name)
    assert.notEqual(pEn, tools[name].parametersFor('zh'))
    assert.equal(pEn, tools[name].parametersFor('en'))
  }
})

test('compiled schema validates realistic arguments via schema validator', () => {
  const d = createDelegateTool({ defineTool: hostDefineTool, subagents: {}, config: { workerReasoningEffort: { get: () => '' } }, resolveSessionConfig: () => ({ enabled: true }) })
  const good = validateJsonSchemaValue(d.parameters, { prompt: 'hello', description: 'test', readOnly: true })
  assert.equal(good.length, 0, 'valid delegate args pass: ' + good.join('; '))
  const bad = validateJsonSchemaValue(d.parameters, { readOnly: 'yes' })
  assert.ok(bad.length > 0, 'missing required and bad boolean rejected')
})
