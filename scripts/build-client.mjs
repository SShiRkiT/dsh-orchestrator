/**
 * Zero-dependency generator for the prebuilt Web client bundle.
 *
 * The host loads lib/client.js as a classic script through the `__ModuleLoader__` protocol.
 * Maintainable sources live in src/client/*.js; this script wraps them in the original loader
 * shell, inlines the shared session codecs from lib/session-codecs.js and writes the single
 * entry file. Only Node.js built-ins are used.
 *
 * Usage:
 *   node scripts/build-client.mjs           write lib/client.js
 *   node scripts/build-client.mjs --check   verify lib/client.js without writing
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * First line of the generated bundle. It points maintainers at the editable sources.
 * @type {string}
 */
export const GENERATED_HEADER = '// GENERATED FILE — DO NOT EDIT DIRECTLY. Edit src/client/*.js and run "npm run build:client"'

/**
 * Ordered client source parts assembled into lib/client.js. The order is the declaration
 * order inside the shared factory closure, so entries must stay contiguous and unique.
 * @type {readonly string[]}
 */
export const CLIENT_PARTS = Object.freeze([
  '01-i18n.js',
  '02-policy-and-tools.js',
  '03-session-remote.js',
  '04-governance-and-state.js',
  '05-hints-and-fields.js',
  '06-styles-and-selects.js',
  '07-scenario-routing.js',
  '08-picker-panels.js',
  '09-plugin-page.js',
  '10-digest-sidebar.js',
])

/**
 * Shared dependency-free codec module inlined into the client factory before the first part.
 * It is not a `CLIENT_PARTS` entry and gets no `[client-part: ...]` marker.
 * @type {string}
 */
export const SESSION_CODECS_FILE = 'lib/session-codecs.js'

/**
 * Options shared by the public build helpers.
 * @typedef {object} ClientBuildOptions
 * @property {string} [rootDir] Repository root containing src/client/*.js, lib/session-codecs.js and lib/client.js.
 *   Defaults to the repository that contains this script.
 */

/**
 * Result of comparing lib/client.js with the assembled source.
 * @typedef {object} ClientCheckResult
 * @property {boolean} ok Whether lib/client.js matches the assembled source byte for byte.
 * @property {string} bundlePath Absolute path of the checked bundle.
 * @property {number | null} firstDifferenceLine 1-based first differing line, or null when equal.
 * @property {string} message Human-readable result suitable for CLI output.
 */

/**
 * Result of writing the generated bundle.
 * @typedef {object} ClientWriteResult
 * @property {string} bundlePath Absolute path of the generated bundle.
 * @property {number} bytes UTF-8 byte length of the assembled bundle.
 * @property {boolean} changed Whether the bundle on disk had to be written.
 */

/** Six-space indentation of every non-empty line inside the factory closure. */
const PART_INDENT = '      '
/** Line-comment markers that delimit the shared body inlined into the client factory. */
const INLINE_BEGIN = '// @client-inline-begin'
const INLINE_END = '// @client-inline-end'
/** Repository root used when callers omit rootDir. */
const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Original loader shell, lines 1-16 of the pre-modularization bundle. It keeps the
 * `__ModuleLoader__.load({ id, factory })` protocol and loads host-provided client modules.
 * The trailing empty entry preserves the blank line before the first client part.
 * @type {string}
 */
const CLIENT_SHELL_HEAD = [
  'globalThis.window?.__ModuleLoader__?.load({',
  "  id: '@sshirkit/dsh-orchestrator',",
  '  factory: (load) => {',
  '    const module = { exports: {} }',
  '    ;(function (module, exports, require) {',
  "      'use strict'",
  "      const React = require('react')",
  '      // Load DSH UI primitives when the web host provides them; minimal hosts degrade to plain text.',
  '      let MarkdownDelegateProvider = null',
  '      let MarkdownText = null',
  '      try {',
  "        const uiPrimitives = require('@deepseek-ai/dsh-client-ui-primitives/client')",
  '        MarkdownDelegateProvider = uiPrimitives?.MarkdownDelegateProvider ?? null',
  '        MarkdownText = uiPrimitives?.MarkdownText ?? null',
  '      } catch {',
  '        MarkdownDelegateProvider = null',
  '        MarkdownText = null',
  '      }',
  "      // The host's client module loader registers `react-dom` beside `react`; the guard keeps a",
  '      // host that does not from taking the whole bundle down (the list then renders in place).',
  '      let ReactDOM = null',
  '      try {',
  "        ReactDOM = require('react-dom')",
  '      } catch {',
  '        ReactDOM = null',
  '      }',
  '',
].join('\n') + '\n'

/**
 * Original loader tail, lines 7481-7484 of the pre-modularization bundle. It closes the inner
 * factory, returns module.exports and closes the `__ModuleLoader__.load` registration.
 * @type {string}
 */
const CLIENT_SHELL_TAIL = [
  '    })(module, module.exports, (id) => load(id))',
  '    return module.exports',
  '  },',
  '})',
].join('\n') + '\n'

/**
 * Build the six-space-indented section marker line for one client part.
 * @param {string} name Part file name, e.g. `01-i18n.js`.
 * @returns {string} Complete marker line including the six-space indentation.
 */
export function partMarker(name) {
  return `${PART_INDENT}// === [client-part: ${name}] ===`
}

/**
 * Extract the shared codec body between the inline markers of lib/session-codecs.js.
 *
 * Matching is line based: a marker line equals the marker after trimming. The source must
 * contain exactly one begin marker followed by exactly one end marker, must be UTF-8 without
 * a BOM and must use LF line endings. Lines inside the body may not start with a top-level
 * `import` or `export`; the Node-only export list after the end marker is never part of the body.
 *
 * @param {string} source UTF-8 source text of the shared module.
 * @param {string} [fileName] File name used in error messages.
 * @returns {string} Raw body lines between the markers, joined with `\n`.
 * @throws {Error} When the markers are missing, duplicated, misordered, or the body is not inline-safe.
 */
export function extractSessionCodecsInline(source, fileName = SESSION_CODECS_FILE) {
  if (typeof source !== 'string') throw new Error(`${fileName} must be a string`)
  if (source.charCodeAt(0) === 0xFEFF) throw new Error(`${fileName} must not start with a UTF-8 BOM`)
  if (source.includes('\r')) throw new Error(`${fileName} must use LF line endings`)
  const lines = source.split('\n')
  const begins = []
  const ends = []
  lines.forEach((line, index) => {
    const trimmed = line.trim()
    if (trimmed === INLINE_BEGIN) begins.push(index)
    if (trimmed === INLINE_END) ends.push(index)
  })
  if (begins.length !== 1) throw new Error(`${fileName} must contain exactly one ${INLINE_BEGIN} line (found ${begins.length})`)
  if (ends.length !== 1) throw new Error(`${fileName} must contain exactly one ${INLINE_END} line (found ${ends.length})`)
  const begin = begins[0]
  const end = ends[0]
  if (begin >= end) throw new Error(`${fileName} must place ${INLINE_BEGIN} before ${INLINE_END}`)
  const body = lines.slice(begin + 1, end)
  body.forEach((line, offset) => {
    if (/^\s*(?:import|export)\b/.test(line)) {
      throw new Error(`${fileName}:${begin + offset + 2} must not contain top-level import/export inside the inline markers`)
    }
  })
  return body.join('\n')
}

/** Indent every non-empty line by six spaces; empty lines stay empty. */
function indentLines(lines) {
  return lines.map((line) => (line.trim() === '' ? '' : PART_INDENT + line))
}

/**
 * Render one source part: its marker, then every non-empty line indented six spaces.
 * Empty lines stay empty so the generated bundle has no trailing whitespace.
 * @param {string} name Part file name.
 * @param {string} source UTF-8 LF source text of the part.
 * @returns {string} Generated section text ending with a newline.
 */
function renderPart(name, source) {
  if (source.charCodeAt(0) === 0xFEFF) throw new Error(`Client part ${name} must not start with a UTF-8 BOM`)
  if (source.includes('\r')) throw new Error(`Client part ${name} must use LF line endings`)
  const lines = source.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const indented = indentLines(lines)
  return `${partMarker(name)}\n${indented.join('\n')}\n`
}

/**
 * Render the shared codec body as an indented factory section without a part marker.
 * @param {string} source UTF-8 LF source text of lib/session-codecs.js.
 * @returns {string} Indented shared declarations ending with a newline.
 */
function renderSessionCodecs(source) {
  const lines = extractSessionCodecsInline(source, SESSION_CODECS_FILE).split('\n')
  return `${indentLines(lines).join('\n')}\n`
}

/**
 * Assemble the complete classic-script bundle from src/client/*.js and lib/session-codecs.js without writing it.
 * @param {ClientBuildOptions} [options] Repository root; defaults to this checkout.
 * @returns {string} Generated lib/client.js text with the header, markers and shell.
 */
export function assembleClientSource({ rootDir = DEFAULT_ROOT_DIR } = {}) {
  const sharedPath = path.join(rootDir, SESSION_CODECS_FILE)
  const shared = renderSessionCodecs(fs.readFileSync(sharedPath, 'utf8'))
  const parts = CLIENT_PARTS.map((name) => {
    const partPath = path.join(rootDir, 'src', 'client', name)
    return renderPart(name, fs.readFileSync(partPath, 'utf8'))
  }).join('')
  return `${GENERATED_HEADER}\n${CLIENT_SHELL_HEAD}${shared}${parts}${CLIENT_SHELL_TAIL}`
}

/**
 * Find the 1-based line containing the first differing byte.
 * @param {Buffer} expected Freshly assembled bundle bytes.
 * @param {Buffer} actual Bundle bytes read from disk.
 * @returns {number} First differing line number.
 */
function firstDifferingLine(expected, actual) {
  const common = Math.min(expected.length, actual.length)
  let offset = 0
  while (offset < common && expected[offset] === actual[offset]) offset += 1
  let line = 1
  for (let index = 0; index < offset; index += 1) {
    if (expected[index] === 0x0a) line += 1
  }
  return line
}

/**
 * Compare lib/client.js on disk with the freshly assembled source, byte for byte, without writing.
 * @param {ClientBuildOptions} [options] Repository root; defaults to this checkout.
 * @returns {ClientCheckResult} Match status and, on drift, the first differing line.
 */
export function checkClientBundle({ rootDir = DEFAULT_ROOT_DIR } = {}) {
  const expected = Buffer.from(assembleClientSource({ rootDir }), 'utf8')
  const bundlePath = path.join(rootDir, 'lib', 'client.js')
  let actual
  try {
    actual = fs.readFileSync(bundlePath)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return {
      ok: false, bundlePath, firstDifferenceLine: 1,
      message: 'lib/client.js is missing. Run "npm run build:client".',
    }
  }
  if (Buffer.compare(expected, actual) === 0) {
    return { ok: true, bundlePath, firstDifferenceLine: null, message: 'lib/client.js matches src/client/*.js and lib/session-codecs.js.' }
  }
  const line = firstDifferingLine(expected, actual)
  return {
    ok: false, bundlePath, firstDifferenceLine: line,
    message: `lib/client.js differs from src/client/*.js and lib/session-codecs.js at line ${line}. Run "npm run build:client".`,
  }
}

/**
 * Assemble src/client/*.js and lib/session-codecs.js and write lib/client.js when its bytes changed.
 * @param {ClientBuildOptions} [options] Repository root; defaults to this checkout.
 * @returns {ClientWriteResult} Written path, byte length and whether a write happened.
 */
export function writeClientBundle({ rootDir = DEFAULT_ROOT_DIR } = {}) {
  const expected = Buffer.from(assembleClientSource({ rootDir }), 'utf8')
  const bundlePath = path.join(rootDir, 'lib', 'client.js')
  let actual = null
  try {
    actual = fs.readFileSync(bundlePath)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const changed = actual === null || Buffer.compare(expected, actual) !== 0
  if (changed) {
    fs.mkdirSync(path.dirname(bundlePath), { recursive: true })
    fs.writeFileSync(bundlePath, expected)
  }
  return { bundlePath, bytes: expected.length, changed }
}

/**
 * Run the command line interface: no arguments writes, `--check` verifies without writing.
 * @param {string[]} argv Process arguments including node and script paths.
 * @returns {number} Process exit code: 0 on success, 1 on drift, 2 on invalid usage.
 */
function runCli(argv) {
  const args = argv.slice(2)
  if (args.length === 0) {
    const result = writeClientBundle()
    const shown = path.relative(process.cwd(), result.bundlePath) || result.bundlePath
    console.log(result.changed ? `Wrote ${shown} (${result.bytes} bytes).` : `${shown} is already up to date.`)
    return 0
  }
  if (args.length === 1 && args[0] === '--check') {
    const result = checkClientBundle()
    if (result.ok) {
      console.log('Client bundle is up to date.')
      return 0
    }
    console.error(`Client bundle drift: ${result.message}`)
    return 1
  }
  console.error('Usage: node scripts/build-client.mjs [--check]')
  return 2
}

/**
 * Detect whether this module was executed directly rather than imported by tests.
 * @returns {boolean} True when process.argv[1] resolves to this file.
 */
function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1])).href
      === pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href
  } catch {
    return false
  }
}

if (isMainModule()) process.exitCode = runCli(process.argv)
