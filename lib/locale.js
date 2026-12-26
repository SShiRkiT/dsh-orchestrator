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
 * @param {object | null | undefined} ctx Host plugin context.
 * @param {(() => unknown) | string | undefined} [readBrowserLocale] Live browser locale reader.
 * @param {'zh' | 'en'} [fallback] Fallback when neither settings nor browser locale exists.
 * @returns {() => 'zh' | 'en'} Live locale reader.
 */
export function createHostLocaleResolver(ctx, readBrowserLocale, fallback = DEFAULT_LOCALE) {
  const defaultLocale = normalizeLocale(fallback) ?? DEFAULT_LOCALE
  return () => {
    const { hasSettings, preference } = readSettingsLocalePreference(ctx)
    if (preference !== undefined) return preference
    const rawBrowser = typeof readBrowserLocale === 'function' ? readBrowserLocale() : readBrowserLocale
    const browser = normalizeLocale(rawBrowser)
    if (browser !== undefined) return browser
    if (hasSettings) return normalizeLocale(systemLocale()) ?? 'en'
    return defaultLocale
  }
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
