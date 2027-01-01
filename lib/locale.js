/**
 * Host locale resolution and bilingual (`zh` / `en`) formatting helpers.
 *
 * Follows the DSH host locale setting (`settings` namespace `locale`, field `preference`),
 * falling back to the connected browser's active locale and then the runtime system locale.
 * Pure helpers accept an explicit `locale` option/getter or inherit the active async scope
 * established by `runWithLocale`.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/** Supported plugin locales. */
export const SUPPORTED_LOCALES = Object.freeze(['zh', 'en'])

/** Deterministic fallback locale when no host settings or explicit locale is supplied. */
export const DEFAULT_LOCALE = 'zh'

const AUTO_VALUES = new Set(['', 'auto', 'system', 'default'])
const localeScope = new AsyncLocalStorage()

/**
 * Normalize any BCP 47 tag or host preference to `'zh' | 'en'`, or `undefined` when unset/auto.
 * @param {unknown} raw Raw locale tag or preference.
 * @returns {'zh' | 'en' | undefined} Normalized locale identifier.
 */
export function normalizeLocale(raw) {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.trim().toLowerCase()
  if (AUTO_VALUES.has(cleaned)) return undefined
  return cleaned.startsWith('zh') ? 'zh' : 'en'
}

/**
 * Read the current process/ICU locale safely.
 * @returns {string | undefined} System locale tag when available.
 */
export function systemLocale() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale
  } catch {
    return undefined
  }
}

/**
 * Read an optional Cordis service without triggering undeclared-property errors.
 * @param {object | null | undefined} ctx Host context.
 * @param {string} name Service key.
 * @returns {unknown} Service instance when available.
 */
function optionalService(ctx, name) {
  if (ctx === null || ctx === undefined || typeof ctx !== 'object') return undefined
  try {
    if (typeof ctx.get === 'function') {
      const service = ctx.get(name)
      if (service !== undefined) return service
    }
  } catch {
    // Ignore uninjected Cordis service lookups.
  }
  try {
    return Object.getOwnPropertyDescriptor(ctx, name)?.value
  } catch {
    return undefined
  }
}

/**
 * Read the DSH host `locale.preference` setting when the `settings` service is available.
 * @param {object | null | undefined} ctx Host plugin context.
 * @returns {{ hasSettings: boolean, preference: 'zh' | 'en' | undefined }}
 */
export function readSettingsLocalePreference(ctx) {
  const settings = optionalService(ctx, 'settings')
  if (typeof settings?.describe !== 'function') {
    return { hasSettings: false, preference: undefined }
  }
  try {
    const entries = settings.describe({ redactSecrets: true })
    if (!Array.isArray(entries)) return { hasSettings: true, preference: undefined }
    const entry = entries.find((item) => item?.ns === 'locale')
    return { hasSettings: true, preference: normalizeLocale(entry?.value?.preference) }
  } catch {
    return { hasSettings: true, preference: undefined }
  }
}

/**
 * Create a live locale resolver for one plugin instance.
 * Priority: host `settings.locale.preference` -> browser active locale -> system locale (when host
 * settings service exists) -> deterministic fallback.
 * When `ctx.on` is available, `settings.describe()` is cached in memory and invalidated on
 * `settings/document-updated` (namespace `locale`) and `app-boot/config-reload` so hot paths
 * never trigger repeated synchronous YAML/schema reads.
 * @param {object | null | undefined} ctx Host plugin context.
 * @param {(() => unknown) | string | undefined} [readBrowserLocale] Live browser locale reader.
 * @param {'zh' | 'en'} [fallback] Fallback when neither settings nor browser locale exists.
 * @returns {(() => 'zh' | 'en') & { invalidate: () => void, dispose: () => void }} Live locale reader.
 */
export function createHostLocaleResolver(ctx, readBrowserLocale, fallback = DEFAULT_LOCALE) {
  const defaultLocale = normalizeLocale(fallback) ?? DEFAULT_LOCALE
  const disposers = []
  let cache = null
  let reading = false
  let subscribed = false

  const invalidate = () => {
    if (!reading) cache = null
  }

  const subscribe = (event, handler) => {
    try {
      const handle = ctx.on(event, handler)
      if (typeof handle === 'function') disposers.push(handle)
      else if (typeof handle?.[Symbol.dispose] === 'function') disposers.push(() => handle[Symbol.dispose]())
      return true
    } catch {
      return false
    }
  }

  if (typeof ctx?.on === 'function') {
    const onDocumentUpdated = (ns) => {
      const targetNs = typeof ns === 'string' ? ns : ns?.ns
      if (targetNs === undefined || targetNs === 'locale') invalidate()
    }
    const onConfigReload = () => invalidate()
    subscribed = subscribe('settings/document-updated', onDocumentUpdated)
      && subscribe('app-boot/config-reload', onConfigReload)
  }

  const readCachedSettings = () => {
    if (!subscribed) return readSettingsLocalePreference(ctx)
    if (cache !== null) return cache
    reading = true
    try {
      const result = readSettingsLocalePreference(ctx)
      // Cache only once `settings` is mounted; an absent service lookup is O(1) and skips describe().
      if (result.hasSettings) cache = result
      return result
    } finally {
      reading = false
    }
  }

  const resolve = () => {
    const { hasSettings, preference } = readCachedSettings()
    if (preference !== undefined) return preference
    const rawBrowser = typeof readBrowserLocale === 'function' ? readBrowserLocale() : readBrowserLocale
    const browser = normalizeLocale(rawBrowser)
    if (browser !== undefined) return browser
    if (hasSettings) return normalizeLocale(systemLocale()) ?? 'en'
    return defaultLocale
  }

  resolve.invalidate = () => {
    cache = null
  }

  resolve.dispose = () => {
    cache = null
    subscribed = false
    while (disposers.length > 0) {
      try {
        disposers.pop()()
      } catch {
        // Ignore cleanup errors on already-disposed hosts.
      }
    }
  }

  return resolve
}

/**
 * Resolve an explicit locale string, getter, options bag, active async scope, or default.
 * @param {unknown} [input] Locale tag, `() => string`, or `{ locale }` options object.
 * @returns {'zh' | 'en'} Resolved locale.
 */
export function resolveLocale(input) {
  if (typeof input === 'function') {
    try {
      const value = normalizeLocale(input())
      if (value !== undefined) return value
    } catch {
      // Fall through to ambient scope.
    }
  } else if (typeof input === 'string') {
    const value = normalizeLocale(input)
    if (value !== undefined) return value
  } else if (input !== null && typeof input === 'object' && 'locale' in input) {
    return resolveLocale(input.locale)
  }
  return localeScope.getStore() ?? DEFAULT_LOCALE
}

/**
 * Whether the resolved locale is English.
 * @param {unknown} [locale] Explicit locale, getter, or options bag.
 * @returns {boolean}
 */
export function isEnglish(locale) {
  return resolveLocale(locale) === 'en'
}

/**
 * Select the Chinese or English variant according to the resolved locale.
 * @template T
 * @param {unknown} locale Explicit locale, getter, or options bag.
 * @param {T} zh Chinese variant.
 * @param {T} en English variant.
 * @returns {T}
 */
export function pickLocale(locale, zh, en) {
  return resolveLocale(locale) === 'en' ? en : zh
}

/**
 * Run a synchronous or asynchronous callback with an ambient locale scope.
 * @template T
 * @param {unknown} locale Locale tag or getter.
 * @param {() => T} fn Callback to run inside the scope.
 * @returns {T}
 */
export function runWithLocale(locale, fn) {
  return localeScope.run(resolveLocale(locale), fn)
}

/** Return the active async locale scope, or `undefined` outside `runWithLocale`. */
export function currentLocaleScope() {
  return localeScope.getStore()
}

/**
 * Memoize one frozen JSON Schema (or static descriptor) per supported locale.
 * Preserves object reference identity so `tool-surface` projection caching stays exact.
 * @template T
 * @param {(locale: 'zh' | 'en') => T} builder Pure builder receiving `'zh'` or `'en'`.
 * @returns {(locale?: unknown) => T} Cached selector by locale.
 */
export function localizedSchema(builder) {
  const cache = Object.freeze({
    zh: Object.freeze(builder('zh')),
    en: Object.freeze(builder('en')),
  })
  return (locale) => cache[resolveLocale(locale)]
}

const SCHEMA_ANNOTATION_KEYS = Object.freeze(['description', 'title', 'default', 'examples'])

function copySchemaAnnotations(input, target) {
  for (const key of SCHEMA_ANNOTATION_KEYS) {
    if (Object.hasOwn(input, key)) target[key] = input[key]
  }
}

function compileAuthorNode(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Author parameter schema nodes must be objects')
  }
  const node = {}
  if (Object.hasOwn(input, 'oneOf')) {
    node.oneOf = input.oneOf.map((branch) => compileAuthorNode(branch))
    copySchemaAnnotations(input, node)
    return node
  }
  const type = input.type
  if (type === 'json') {
    copySchemaAnnotations(input, node)
    return node
  }
  if (type === 'object') {
    node.type = 'object'
    copySchemaAnnotations(input, node)
    if (Object.hasOwn(input, 'additionalProperties')) node.additionalProperties = input.additionalProperties
    if (Object.hasOwn(input, 'properties')) {
      node.properties = {}
      const required = []
      for (const [key, child] of Object.entries(input.properties)) {
        node.properties[key] = compileAuthorNode(child)
        if (child && typeof child === 'object' && child.required === true) required.push(key)
      }
      if (required.length > 0) node.required = required
    }
    return node
  }
  if (type === 'array') {
    node.type = 'array'
    copySchemaAnnotations(input, node)
    if (Object.hasOwn(input, 'items')) node.items = compileAuthorNode(input.items)
    return node
  }
  node.type = type
  copySchemaAnnotations(input, node)
  if (Object.hasOwn(input, 'enum')) node.enum = Array.from(input.enum)
  if (Object.hasOwn(input, 'const')) node.const = input.const
  return node
}

function deepFreezeSchema(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreezeSchema(child)
    Object.freeze(value)
  }
  return value
}

/**
 * Compile an author parameter property map into a raw JSON Schema parameter object.
 * Mirrors `@deepseek-ai/dsh-tools` `parameterSchemaSpecToJsonSchema` for valid author specs.
 * @param {Record<string, object>} spec Author parameter property map.
 * @returns {object} Raw JSON Schema object schema (`type: "object"`, `properties`, optional `required`).
 */
export function compileAuthorParameters(spec) {
  const node = compileAuthorNode({ type: 'object', properties: spec })
  return deepFreezeSchema(node)
}

/**
 * Build a locale-stable parameter selector for `tool.parameters` and `tool.parametersFor`.
 * When the host `defineTool` compiles parameters (or `compileParameters` is supplied),
 * both `zh` and `en` variants are pre-compiled to raw JSON Schema and cached by reference
 * so `tool-surface` projection identity caching keeps working. Pass-through mocks keep
 * returning the original author parameter map untouched.
 * @param {object} options Selector inputs.
 * @param {(locale: 'zh' | 'en') => Record<string, object>} options.authorSchemaFor Author schema builder.
 * @param {object} options.initialAuthor Author schema passed into `defineTool`.
 * @param {object} [options.initialCompiled] `parameters` field returned by `defineTool`.
 * @param {(spec: Record<string, object>) => object} [options.compileParameters] Optional host parameter compiler.
 * @returns {(locale?: unknown) => object} Cached selector returning schemas for the resolved locale.
 */
export function localizedToolParameters({ authorSchemaFor, initialAuthor, initialCompiled, compileParameters }) {
  const hostCompiled = initialCompiled !== initialAuthor
    && initialCompiled !== null
    && typeof initialCompiled === 'object'
    && initialCompiled.type === 'object'
    && initialCompiled.properties !== null
    && typeof initialCompiled.properties === 'object'
  const explicitCompile = typeof compileParameters === 'function' ? compileParameters : undefined
  const shouldCompile = Boolean(hostCompiled || explicitCompile)
  const compile = explicitCompile
    ? (spec) => deepFreezeSchema(explicitCompile(spec))
    : compileAuthorParameters
  const cache = Object.freeze({
    zh: shouldCompile ? compile(authorSchemaFor('zh')) : authorSchemaFor('zh'),
    en: shouldCompile ? compile(authorSchemaFor('en')) : authorSchemaFor('en'),
  })
  return (locale) => cache[resolveLocale(locale)]
}
