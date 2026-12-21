/**
 * Compatibility facade for the shared session codec definitions.
 * Existing server callers keep importing these names here; the single implementation
 * lives in ./session-codecs.js and is also inlined into the Web client.
 */
export {
  POLICY_DEFAULTS, RECOVERY_DEFAULTS, FALLBACK_MODES, REUSE_POLICIES,
  CONFIG_DEFAULTS, CONFIG_FIELDS, isPlainObject, assertNonEmptyString,
  parseToolNames, parseSessionRoute, SESSION_CONFIG_PARSERS,
  parseSessionConfigPatch
} from './session-codecs.js'
