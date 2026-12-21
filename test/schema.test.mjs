import assert from 'node:assert/strict'
import test from 'node:test'
import { createDelegateTool } from '../lib/delegate.js'
import { createOrchestrateTool } from '../lib/orchestrate.js'
import { createBatchResults } from '../lib/batch-results.js'
import { createWorktreeManageTool } from '../lib/worktree-manage.js'
import {
  SchemaError,
  assertObjectSchema,
  assertSupportedSchema,
  validateJsonSchemaValue,
} from '../lib/schema.js'

// Tool parameter/output schemas are authored in the host's value-schema DSL:
// per-property `required: true`, explicit `additionalProperties`, and the
// author-only `json` node for arbitrary JSON values. `required: [...]` arrays are
// a raw JSON Schema construct and are not accepted here.
const ANNOTATIONS = ['description', 'title', 'default', 'examples']
const ALLOWED = {
  json: ['type'],
  object: ['type', 'properties', 'additionalProperties'],
  array: ['type', 'items'],
  string: ['type', 'enum', 'const'],
  number: ['type', 'enum', 'const'],
  integer: ['type', 'enum', 'const'],
  boolean: ['type', 'enum', 'const'],
  null: ['type', 'enum', 'const'],
}

function walk(node, path, problems, property = false) {
  if (node === undefined || node === null) {
    problems.push(`${path}: schema is missing`)
    return
  }
  if (typeof node !== 'object' || Array.isArray(node)) {
    problems.push(`${path}: schema must be an object`)
    return
  }
  if (Object.hasOwn(node, 'oneOf')) {
    if ('type' in node) problems.push(`${path}: oneOf cannot be combined with type`)
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) problems.push(`${path}.oneOf needs at least two branches`)
    else node.oneOf.forEach((branch, index) => walk(branch, `${path}.oneOf[${index}]`, problems, false))
    return
  }
  const type = node.type
  const allowed = ALLOWED[type]
  if (allowed === undefined) {
    problems.push(`${path}: type ${String(type)} is not supported`)
    return
  }
  const keys = [...allowed, ...ANNOTATIONS, ...(property ? ['required'] : [])]
  for (const key of Object.keys(node)) {
    if (!keys.includes(key)) problems.push(`${path}.${key} is not supported on ${type}`)
  }
  if (property && Object.hasOwn(node, 'required') && node.required !== true) {
    problems.push(`${path}.required must be true when present`)
  }
  if (type === 'object') {
    if (typeof node.additionalProperties !== 'boolean') problems.push(`${path}.additionalProperties must be explicit`)
    for (const [name, child] of Object.entries(node.properties ?? {})) {
      walk(child, `${path}.properties.${name}`, problems, true)
    }
  } else if (type === 'array' && Object.hasOwn(node, 'items')) {
    walk(node.items, `${path}.items`, problems, false)
  }
}

/** Only the plugin-owned effort remains; the official route comes from the host service. */
const config = { workerReasoningEffort: { get: () => '' } }

function authorProblems(tool) {
  const problems = []
  walk({ type: 'object', additionalProperties: false, properties: tool.parameters }, 'parameters', problems)
  walk(tool.output.schema, 'schema', problems)
  return problems
}

// e0b80bf input contract. Strip annotations on schema nodes, never the input named `description`.
function parameterShapes(properties) {
  return Object.fromEntries(Object.entries(properties).map(([key, node]) => [key, shape(node)]))
  function shape({ description, properties, items, ...rest }) {
    if (properties) rest.properties = parameterShapes(properties)
    if (items) rest.items = shape(items)
    return rest
  }
}

test('both dispatch parameter schemas match the baseline apart from description text', () => {
  const string = { type: 'string' }
  const requiredString = { type: 'string', required: true }
  const routes = { provider: string, model: string, reasoning_effort: string, agent_preset: string }
  const common = {
    cwd: string, writeScope: { type: 'array', items: string }, readOnly: { type: 'boolean', default: false },
    isolation: { type: 'string', enum: ['auto', 'worktree', 'shared'] }, team_task_id: string, ...routes,
  }
  const deps = { defineTool: (d) => d, subagents: {}, config, results: createBatchResults() }
  assert.deepEqual(parameterShapes(createDelegateTool(deps).parameters), {
    ...common, description: requiredString, prompt: requiredString, allowNewReason: string,
  })
  assert.deepEqual(parameterShapes(createOrchestrateTool(deps).parameters), {
    ...common, background: { type: 'boolean' }, items: { type: 'array', required: true, items: { type: 'json' } },
    stages: { type: 'array', required: true, items: {
      type: 'object', additionalProperties: false, properties: {
        name: requiredString, prompt: requiredString, reuse: { type: 'boolean' }, schema: { type: 'object', additionalProperties: true }, ...routes,
      },
    } }, maxConcurrency: { type: 'integer' },
  })
})

function assertIsolationParameter(tool) {
  const isolation = tool.parameters.isolation
  assert.equal(isolation.type, 'string')
  assert.deepEqual(isolation.enum, ['auto', 'worktree', 'shared'])
  assert.match(isolation.description, /auto 按设置/)
  assert.equal('required' in isolation, false)
}

test('delegate schemas stay inside the host author dialect', () => {
  const tool = createDelegateTool({ defineTool: (d) => d, subagents: {}, config })
  assert.deepEqual(authorProblems(tool), [])
  assert.equal(tool.parameters.description.required, true)
  assert.equal(tool.parameters.prompt.required, true)
  assert.equal(tool.parameters.team_task_id.type, 'string')
  assert.equal('required' in tool.parameters.team_task_id, false)
  assert.equal('required' in tool.parameters.writeScope, false)
  assert.equal(tool.parameters.readOnly.type, 'boolean')
  assert.equal(tool.parameters.allowNewReason.type, 'string')
  assertIsolationParameter(tool)
  assert.equal('required' in tool.parameters.cwd, false)
  assert.equal(JSON.stringify(tool.parameters).includes('"required":['), false)
  assert.equal(JSON.stringify(tool.output.schema).includes('"required":['), false)
})

test('orchestrate schemas stay inside the host author dialect and expose the stated inputs', () => {
  const tool = createOrchestrateTool({ defineTool: (d) => d, subagents: {}, config, results: createBatchResults() })
  assert.deepEqual(authorProblems(tool), [])
  assert.deepEqual(Object.keys(tool.parameters).sort(), [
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
  assert.equal(tool.parameters.items.required, true)
  assert.equal(tool.parameters.background.type, 'boolean')
  assert.equal('required' in tool.parameters.background, false)
  assert.equal(tool.parameters.items.items.type, 'json')
  assert.equal(tool.parameters.stages.required, true)
  // Conditional requiredness is runtime-validated identically by both tools.
  assert.equal(tool.parameters.writeScope.type, 'array')
  assert.equal(tool.parameters.writeScope.items.type, 'string')
  assert.equal('required' in tool.parameters.writeScope, false)
  assert.equal(tool.parameters.readOnly.type, 'boolean')
  assertIsolationParameter(tool)
  assert.equal('default' in tool.parameters.writeScope, false)
  const stage = tool.parameters.stages.items
  assert.equal(stage.type, 'object')
  assert.deepEqual(Object.keys(stage.properties).sort(), [
    'agent_preset', 'model', 'name', 'prompt', 'provider', 'reasoning_effort', 'reuse', 'schema',
  ])
  assert.equal(stage.properties.name.required, true)
  assert.equal(stage.properties.prompt.required, true)
  assert.equal('required' in stage.properties.schema, false)
  // Issue #8 accepts the same optional route fields at the batch and stage levels.
  for (const properties of [tool.parameters, stage.properties]) {
    for (const key of ['provider', 'model', 'reasoning_effort', 'agent_preset']) {
      assert.equal(properties[key].type, 'string')
      assert.equal('required' in properties[key], false)
    }
  }
  assert.equal(tool.parameters.team_task_id.type, 'string')
  assert.equal('required' in tool.parameters.team_task_id, false)
  assert.equal(tool.isConcurrencySafe(), true)
})

test('worktree_manage schemas stay inside the host author dialect and expose review operations', () => {
  const tool = createWorktreeManageTool()
  assert.deepEqual(authorProblems(tool), [])
  assert.equal(tool.parameters.action.required, true)
  assert.deepEqual(tool.parameters.action.enum, ['list', 'inspect', 'merge', 'discard', 'prune'])
  assert.deepEqual(tool.parameters.strategy.enum, ['merge', 'squash', 'ff-only'])
  assert.equal(tool.parameters.force.default, false)
})

test('the raw stage-schema subset accepts object roots with the documented keywords', () => {
  const schema = {
    type: 'object',
    properties: {
      answer: { type: 'integer', enum: [1, 2, 3] },
      detail: { type: 'string', const: 'x' },
      tags: { type: 'array', items: { type: 'string' } },
      nested: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
        additionalProperties: false,
      },
      choice: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    },
    required: ['answer'],
    additionalProperties: false,
  }
  assert.deepEqual(assertObjectSchema(schema), schema)
  assert.deepEqual(validateJsonSchemaValue(schema, { answer: 1 }), [])
})

test('the raw stage-schema subset rejects shapes it would otherwise silently ignore', () => {
  // Root object-ness is enforced for stage schemas specifically.
  assert.throws(() => assertObjectSchema({ type: 'array', items: { type: 'string' } }), /type must be "object"/)
  const cases = [
    [{ properties: {} }, /properties is not supported without "type" or "oneOf"/],
    [{ type: 'object', 'x-unknown': true }, /x-unknown is not a supported keyword/],
    [{ type: 'object', properties: { a: { type: 'object' } }, required: ['a', 'b'] }, /required names "b"/],
    [{ type: 'object', properties: {}, additionalProperties: 'no' }, /additionalProperties must be a boolean/],
    [{ oneOf: [{ type: 'string' }] }, /at least two schemas/],
    [{ type: 'object', oneOf: [{ type: 'object' }, { type: 'null' }] }, /cannot combine/],
    [{ type: 'string', enum: [1] }, /enum must be a non-empty array of string values/],
    [{ type: 'string', default: undefined }, /default must be a lossless JSON value/],
    [{ type: 'string', examples: [() => 1] }, /examples must be a lossless JSON value/],
    [{ type: 'object', properties: {}, enum: [{}] }, /enum is only supported on scalar types/],
    [{ type: 'array', const: [] }, /const is only supported on scalar types/],
  ]
  for (const [schema, pattern] of cases) {
    assert.throws(() => assertSupportedSchema(schema), (error) => error instanceof SchemaError && pattern.test(error.message))
  }
})

test('validateJsonSchemaValue reports type, required and additionalProperties violations', () => {
  const schema = {
    type: 'object',
    properties: {
      answer: { type: 'integer' },
      mode: { type: 'string', enum: ['fast', 'slow'] },
    },
    required: ['answer'],
    additionalProperties: false,
  }
  assert.match(validateJsonSchemaValue(schema, { answer: 'x' }).join('\n'), /value\.answer must be a integer/)
  assert.match(validateJsonSchemaValue(schema, {}).join('\n'), /missing required property "answer"/)
  assert.match(validateJsonSchemaValue(schema, { answer: 1, mode: 'other' }).join('\n'), /must be one of/)
  assert.match(validateJsonSchemaValue(schema, { answer: 1, extra: true }).join('\n'), /not a declared property/)
})

test('oneOf requires exactly one matching branch', () => {
  const schema = { oneOf: [{ type: 'string' }, { type: 'integer' }] }
  assert.deepEqual(validateJsonSchemaValue(schema, 'x'), [])
  assert.deepEqual(validateJsonSchemaValue(schema, [], 'value'), ['value must match exactly one oneOf branch (matched 0)'])
  const overlapping = { oneOf: [{ type: 'integer' }, { type: 'number' }] }
  assert.match(validateJsonSchemaValue(overlapping, 1).join('\n'), /matched 2/)
})
