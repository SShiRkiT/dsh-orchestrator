/**
 * The JSON Schema subset accepted for a stage's `schema`, plus a small validator
 * for stage outputs.
 *
 * The host compiles tool *parameter* schemas with its own author-facing dialect
 * (per-property `required: true`). A stage schema is different: it is a plain JSON
 * Schema value passed through to the worker, so it accepts the documented subset
 * below. Both tree shapes are checked, so a bad stage schema fails the whole call
 * before any worker starts.
 *
 * Supported node shapes, recursively:
 * - `{ type: 'object', properties?, required?, additionalProperties? }`
 * - `{ type: 'array', items? }`
 * - `{ type: 'string' | 'number' | 'integer' | 'boolean' | 'null', enum?, const? }`
 * - `{ oneOf: [schema, ...] }` (two or more branches, no sibling constraints)
 * - annotation-only nodes (`description`, `title`, `default`, `examples`) accept any
 *   JSON value.
 * Unknown keywords are rejected rather than ignored: a silently ignored constraint
 * would make a stage look validated when it is not.
 */

import { pickLocale, resolveLocale } from './locale.js'

const TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']
const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null'])
const ANNOTATIONS = new Set(['description', 'title', 'default', 'examples'])
const KEYWORDS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
])
/** Constraints that would silently change the meaning of a `oneOf` node. */
const ONE_OF_SIBLINGS = ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const']

export class SchemaError extends Error {
  /**
   * @param {string[]} violations Schema violation messages.
   * @param {unknown} [locale] Explicit locale, getter, or options bag.
   */
  constructor(violations, locale) {
    super(pickLocale(locale, `不支持的阶段 schema: ${violations.join('; ')}`, `unsupported stage schema: ${violations.join('; ')}`))
    this.name = 'SchemaError'
    this.violations = violations
  }
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** The host's lossless-JSON boundary: finite numbers, no -0, dense arrays, plain records. */
export function isJsonValue(value, seen = new Set()) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (typeof value !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index) || !isJsonValue(value[index], seen)) return false
      }
      return true
    }
    if (!isPlainObject(value)) return false
    for (const key of Object.keys(value)) {
      if (!isJsonValue(value[key], seen)) return false
    }
    return true
  } finally {
    seen.delete(value)
  }
}

function scalarMatches(type, value) {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)
    case 'integer':
      return Number.isInteger(value) && !Object.is(value, -0)
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    default:
      return false
  }
}

function inspectNode(node, path, violations, seen, locale) {
  if (!isPlainObject(node)) {
    violations.push(pickLocale(locale, `${path} 必须是 schema 对象`, `${path} must be a schema object`))
    return
  }
  if (seen.has(node)) {
    violations.push(pickLocale(locale, `${path} 不能循环引用`, `${path} must not be circular`))
    return
  }
  seen.add(node)
  try {
    for (const key of Object.keys(node)) {
      if (!KEYWORDS.has(key) && !ANNOTATIONS.has(key)) {
        violations.push(pickLocale(locale, `${path}.${key} 不是受支持的关键字`, `${path}.${key} is not a supported keyword`))
      }
    }
    for (const annotation of ANNOTATIONS) {
      if (!Object.hasOwn(node, annotation)) continue
      if (!isJsonValue(node[annotation])) {
        violations.push(pickLocale(locale, `${path}.${annotation} 必须是无损 JSON 值`, `${path}.${annotation} must be a lossless JSON value`))
      } else if ((annotation === 'description' || annotation === 'title') && typeof node[annotation] !== 'string') {
        violations.push(pickLocale(locale, `${path}.${annotation} 必须是字符串`, `${path}.${annotation} must be a string`))
      }
    }

    const hasType = Object.hasOwn(node, 'type')
    const hasOneOf = Object.hasOwn(node, 'oneOf')

    if (hasType && hasOneOf) {
      violations.push(pickLocale(locale, `${path} 不能同时包含 "type" 和 "oneOf"`, `${path} cannot combine "type" and "oneOf"`))
      return
    }

    if (hasOneOf) {
      for (const key of ONE_OF_SIBLINGS) {
        if (Object.hasOwn(node, key)) {
          violations.push(pickLocale(locale, `${path}.${key} 不能与 "oneOf" 同级使用`, `${path}.${key} is not supported beside "oneOf"`))
        }
      }
      const branches = node.oneOf
      if (!Array.isArray(branches) || branches.length < 2) {
        violations.push(pickLocale(locale, `${path}.oneOf 必须是至少包含两个 schema 的数组`, `${path}.oneOf must be an array of at least two schemas`))
      } else {
        branches.forEach((branch, index) => inspectNode(branch, `${path}.oneOf[${index}]`, violations, seen, locale))
      }
      return
    }

    if (!hasType) {
      for (const key of ONE_OF_SIBLINGS) {
        if (Object.hasOwn(node, key)) {
          violations.push(pickLocale(locale, `${path}.${key} 需要配合 "type" 或 "oneOf" 使用`, `${path}.${key} is not supported without "type" or "oneOf"`))
        }
      }
      return
    }

    const type = node.type
    if (typeof type !== 'string' || !TYPES.includes(type)) {
      violations.push(pickLocale(locale, `${path}.type 必须是 ${TYPES.join(', ')} 之一`, `${path}.type must be one of ${TYPES.join(', ')}`))
      return
    }

    if (Object.hasOwn(node, 'properties') && type !== 'object') {
      violations.push(pickLocale(locale, `${path}.properties 仅支持用于 "object" 类型`, `${path}.properties is only supported on "object"`))
    }
    if (Object.hasOwn(node, 'required') && type !== 'object') {
      violations.push(pickLocale(locale, `${path}.required 仅支持用于 "object" 类型`, `${path}.required is only supported on "object"`))
    }
    if (Object.hasOwn(node, 'additionalProperties') && type !== 'object') {
      violations.push(pickLocale(locale, `${path}.additionalProperties 仅支持用于 "object" 类型`, `${path}.additionalProperties is only supported on "object"`))
    }
    if (Object.hasOwn(node, 'items') && type !== 'array') {
      violations.push(pickLocale(locale, `${path}.items 仅支持用于 "array" 类型`, `${path}.items is only supported on "array"`))
    }
    if (Object.hasOwn(node, 'enum') && !SCALAR_TYPES.has(type)) {
      violations.push(pickLocale(locale, `${path}.enum 仅支持用于标量类型`, `${path}.enum is only supported on scalar types`))
    }
    if (Object.hasOwn(node, 'const') && !SCALAR_TYPES.has(type)) {
      violations.push(pickLocale(locale, `${path}.const 仅支持用于标量类型`, `${path}.const is only supported on scalar types`))
    }

    if (type === 'object') {
      const properties = Object.hasOwn(node, 'properties') ? node.properties : undefined
      if (properties !== undefined) {
        if (!isPlainObject(properties)) {
          violations.push(pickLocale(locale, `${path}.properties 必须是由 schema 构成的对象`, `${path}.properties must be an object of schemas`))
        } else {
          for (const [name, child] of Object.entries(properties)) {
            inspectNode(child, `${path}.properties.${name}`, violations, seen, locale)
          }
        }
      }
      if (Object.hasOwn(node, 'required')) {
        const required = node.required
        if (!Array.isArray(required) || required.some((name) => typeof name !== 'string')) {
          violations.push(pickLocale(locale, `${path}.required 必须是字符串数组`, `${path}.required must be an array of strings`))
        } else {
          const declared = isPlainObject(properties) ? properties : {}
          for (const name of required) {
            if (!Object.hasOwn(declared, name)) {
              violations.push(pickLocale(locale, `${path}.required 引用了未在 properties 中声明的字段 "${name}"`, `${path}.required names "${name}" which is not declared in properties`))
            }
          }
        }
      }
      if (Object.hasOwn(node, 'additionalProperties') && typeof node.additionalProperties !== 'boolean') {
        violations.push(pickLocale(locale, `${path}.additionalProperties 必须是布尔值`, `${path}.additionalProperties must be a boolean`))
      }
    }

    if (type === 'array' && Object.hasOwn(node, 'items')) {
      inspectNode(node.items, `${path}.items`, violations, seen, locale)
    }

    if (SCALAR_TYPES.has(type)) {
      if (Object.hasOwn(node, 'enum')) {
        const allowed = node.enum
        if (!Array.isArray(allowed) || allowed.length === 0 || !allowed.every((value) => scalarMatches(type, value))) {
          violations.push(pickLocale(locale, `${path}.enum 必须是由 ${type} 值组成的非空数组`, `${path}.enum must be a non-empty array of ${type} values`))
        }
      }
      if (Object.hasOwn(node, 'const')) {
        const value = node.const
        if (!scalarMatches(type, value)) {
          violations.push(pickLocale(locale, `${path}.const 必须是 ${type} 类型的值`, `${path}.const must be a ${type} value`))
        } else if (Array.isArray(node.enum) && node.enum.every((entry) => scalarMatches(type, entry))) {
          if (!node.enum.includes(value)) {
            violations.push(pickLocale(locale, `${path}.const 的值也必须出现在 enum 中`, `${path}.const must also appear in enum`))
          }
        }
      }
    }
  } finally {
    seen.delete(node)
  }
}

/** Throw a `SchemaError` unless `schema` stays inside the supported subset. */
export function assertSupportedSchema(schema, path = 'schema', locale) {
  const loc = resolveLocale(locale)
  const violations = []
  inspectNode(schema, path, violations, new Set(), loc)
  if (violations.length > 0) throw new SchemaError(violations, loc)
  return schema
}

/** A stage schema must be object-rooted; text-only stages omit the schema entirely. */
export function assertObjectSchema(schema, path = 'schema', locale) {
  const loc = resolveLocale(locale)
  assertSupportedSchema(schema, path, loc)
  if (!isPlainObject(schema) || !Object.hasOwn(schema, 'type') || schema.type !== 'object') {
    throw new SchemaError([pickLocale(loc, `${path}.type 必须为 "object"`, `${path}.type must be "object"`)], loc)
  }
  return schema
}

function property(path, key) {
  return `${path}.${key}`
}

function checkValue(node, value, path, violations, locale) {
  if (!isPlainObject(node)) return

  const branches = node.oneOf
  if (Array.isArray(branches)) {
    let matches = 0
    for (const branch of branches) {
      if (validateJsonSchemaValue(branch, value, path, locale).length === 0) matches += 1
    }
    if (matches !== 1) {
      violations.push(pickLocale(locale, `${path} 必须恰好匹配一个 oneOf 分支（实际匹配 ${matches} 个）`, `${path} must match exactly one oneOf branch (matched ${matches})`))
    }
    return
  }

  const type = node.type
  if (typeof type !== 'string') return

  switch (type) {
    case 'object': {
      if (!isPlainObject(value)) {
        violations.push(pickLocale(locale, `${path} 必须是对象`, `${path} must be an object`))
        return
      }
      const properties = isPlainObject(node.properties) ? node.properties : {}
      for (const name of Array.isArray(node.required) ? node.required : []) {
        if (!Object.hasOwn(value, name) || value[name] === undefined) {
          violations.push(pickLocale(locale, `${path} 缺少必填属性 "${name}"`, `missing required property "${name}" at ${path}`))
        }
      }
      for (const [name, child] of Object.entries(properties)) {
        if (!Object.hasOwn(value, name) || value[name] === undefined) continue
        checkValue(child, value[name], property(path, name), violations, locale)
      }
      if (node.additionalProperties === false) {
        for (const name of Object.keys(value)) {
          if (!Object.hasOwn(properties, name)) {
            violations.push(pickLocale(locale, `${path} 包含未声明的属性 "${name}"（additionalProperties: false）`, `"${name}" is not a declared property (additionalProperties: false) at ${path}`))
          }
        }
      }
      return
    }
    case 'array': {
      if (!Array.isArray(value)) {
        violations.push(pickLocale(locale, `${path} 必须是数组`, `${path} must be an array`))
        return
      }
      if (Object.hasOwn(node, 'items')) {
        value.forEach((item, index) => checkValue(node.items, item, `${path}[${index}]`, violations, locale))
      }
      return
    }
    default:
      break
  }

  if (!scalarMatches(type, value)) {
    violations.push(pickLocale(locale, `${path} 必须是 ${type} 类型`, `${path} must be a ${type}`))
    return
  }
  if (Array.isArray(node.enum) && !node.enum.includes(value)) {
    violations.push(pickLocale(locale, `${path} 必须是 ${JSON.stringify(node.enum)} 之一`, `${path} must be one of ${JSON.stringify(node.enum)}`))
  }
  if (Object.hasOwn(node, 'const') && value !== node.const) {
    violations.push(pickLocale(locale, `${path} 必须等于 ${JSON.stringify(node.const)}`, `${path} must be ${JSON.stringify(node.const)}`))
  }
}

/**
 * Validate a value against a schema already accepted by `assertSupportedSchema`.
 * Returns human-readable violations in the resolved locale; an empty array means valid.
 * @param {object} schema Supported JSON Schema.
 * @param {unknown} value Value to validate.
 * @param {string} [path] Root display path.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 */
export function validateJsonSchemaValue(schema, value, path = 'value', locale) {
  const loc = resolveLocale(locale)
  const violations = []
  checkValue(schema, value, path, violations, loc)
  return violations
}
