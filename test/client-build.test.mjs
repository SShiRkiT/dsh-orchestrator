import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CLIENT_PARTS,
  GENERATED_HEADER,
  SESSION_CODECS_FILE,
  assembleClientSource,
  checkClientBundle,
  extractSessionCodecsInline,
  partMarker,
  writeClientBundle,
} from '../scripts/build-client.mjs'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientDir = path.join(rootDir, 'src', 'client')
const bundlePath = path.join(rootDir, 'lib', 'client.js')
const sharedPath = path.join(rootDir, SESSION_CODECS_FILE)
const scriptPath = path.join(rootDir, 'scripts', 'build-client.mjs')

/** Stage a throwaway checkout with every build input and the generator script. */
function stageTempRoot(t, prefix) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }))
  fs.cpSync(path.join(rootDir, 'src'), path.join(tempRoot, 'src'), { recursive: true })
  fs.mkdirSync(path.join(tempRoot, 'lib'), { recursive: true })
  fs.copyFileSync(sharedPath, path.join(tempRoot, SESSION_CODECS_FILE))
  fs.mkdirSync(path.join(tempRoot, 'scripts'), { recursive: true })
  fs.copyFileSync(scriptPath, path.join(tempRoot, 'scripts', 'build-client.mjs'))
  return tempRoot
}

test('the committed client bundle matches the assembled source byte for byte', () => {
  const expected = Buffer.from(assembleClientSource({ rootDir }), 'utf8')
  const actual = fs.readFileSync(bundlePath)
  assert.equal(Buffer.compare(expected, actual), 0, 'lib/client.js is stale; run npm run build:client')
  const check = checkClientBundle({ rootDir })
  assert.equal(check.ok, true)
  assert.equal(check.firstDifferenceLine, null)
  assert.equal(check.bundlePath, bundlePath)
})

test('the assembled bundle keeps the loader shell and one six-space marker per part', () => {
  const source = assembleClientSource({ rootDir })
  const lines = source.split('\n')
  assert.equal(GENERATED_HEADER, '// GENERATED FILE — DO NOT EDIT DIRECTLY. Edit src/client/*.js and run "npm run build:client"')
  assert.equal(lines[0], GENERATED_HEADER)
  assert.equal(lines[1], 'globalThis.window?.__ModuleLoader__?.load({')
  assert.equal(lines[2], "  id: '@sshirkit/dsh-orchestrator',")
  assert.equal(lines[3], '  factory: (load) => {')
  assert.equal(lines.at(-2), '})')
  assert.equal(lines.at(-1), '')
  const markers = lines.filter((line) => line.includes('[client-part:'))
  assert.deepEqual(markers, CLIENT_PARTS.map(partMarker))
  assert.equal(CLIENT_PARTS.length, 10)
  for (const part of CLIENT_PARTS) {
    assert.equal(partMarker(part), `      // === [client-part: ${part}] ===`)
  }
})

test('src/client contains exactly the ordered CLIENT_PARTS JavaScript files', () => {
  const actual = fs.readdirSync(clientDir, { recursive: true })
    .map((entry) => String(entry).split(path.sep).join('/'))
    .filter((entry) => entry.endsWith('.js'))
    .sort()
  assert.deepEqual(actual, [...CLIENT_PARTS].sort())
  assert.equal(new Set(CLIENT_PARTS).size, CLIENT_PARTS.length)
})

test('every client source part follows the color and transition policy', () => {
  for (const name of CLIENT_PARTS) {
    const source = fs.readFileSync(path.join(clientDir, name), 'utf8')
    assert.doesNotMatch(source, /#[0-9a-f]{6}\b|rgba?\(/i, `${name}: hard-coded color`)
    for (const [, value] of source.matchAll(/transition: '?([^';}]+)/g)) {
      for (const property of value.split(/,\s+(?=[a-z])/)) {
        assert.match(property, /^(?:opacity|transform|none)\b/, `${name}: disallowed transition ${property}`)
      }
    }
  }
})

test('the build CLI --check exits 0 for the committed bundle', () => {
  const result = spawnSync(process.execPath, [scriptPath, '--check'], { cwd: rootDir, encoding: 'utf8' })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`)
  assert.match(result.stdout, /up to date/i)
})

test('extractSessionCodecsInline reads one ordered marker pair and strips the Node-only export list', () => {
  const source = [
    '/** header */',
    '// @client-inline-begin',
    '',
    "const SHARED = 'value'",
    'function readShared() { return SHARED }',
    '// @client-inline-end',
    '',
    'export { SHARED, readShared }',
    '',
  ].join('\n')
  assert.equal(extractSessionCodecsInline(source, 'sample.js'),
    "\nconst SHARED = 'value'\nfunction readShared() { return SHARED }")
  const trimmedMarkers = [
    '  // @client-inline-begin  ',
    'const INDENTED = 1',
    '\t// @client-inline-end',
    'export { INDENTED }',
  ].join('\n')
  assert.equal(extractSessionCodecsInline(trimmedMarkers, 'sample.js'), 'const INDENTED = 1')
  const actual = fs.readFileSync(sharedPath, 'utf8')
  const body = extractSessionCodecsInline(actual, SESSION_CODECS_FILE)
  assert.match(body, /^\/\*\*/)
  assert.match(body, /function createSessionToolsDescriptors\(\) \{/)
  assert.doesNotMatch(body, /^\s*(?:import|export)\b/m)
  assert.doesNotMatch(body, /@client-inline-(?:begin|end)/)
  assert.match(body, /const SESSION_TOOLS_NAMESPACE = 'orchestratorSession'/)
})

test('extractSessionCodecsInline rejects missing, duplicated or misordered markers, ESM bodies, BOM and CR', () => {
  const file = 'lib/sample.js'
  const ok = ['// @client-inline-begin', 'const A = 1', '// @client-inline-end', 'export { A }'].join('\n')
  assert.equal(extractSessionCodecsInline(ok, file), 'const A = 1')
  assert.throws(() => extractSessionCodecsInline('const A = 1\n', file),
    /lib\/sample\.js must contain exactly one .*@client-inline-begin/)
  assert.throws(() => extractSessionCodecsInline(['// @client-inline-begin', 'const A = 1', 'export { A }'].join('\n'), file),
    /lib\/sample\.js must contain exactly one .*@client-inline-end/)
  assert.throws(() => extractSessionCodecsInline(['// @client-inline-begin', '// @client-inline-begin', '// @client-inline-end'].join('\n'), file),
    /@client-inline-begin line \(found 2\)/)
  assert.throws(() => extractSessionCodecsInline(['// @client-inline-begin', '// @client-inline-end', '// @client-inline-end'].join('\n'), file),
    /@client-inline-end line \(found 2\)/)
  assert.throws(() => extractSessionCodecsInline(['// @client-inline-end', '// @client-inline-begin'].join('\n'), file),
    /lib\/sample\.js must place .*@client-inline-begin before .*@client-inline-end/)
  assert.throws(() => extractSessionCodecsInline(['// @client-inline-begin', "import fs from 'node:fs'", '// @client-inline-end'].join('\n'), file),
    /lib\/sample\.js:2 must not contain top-level import\/export/)
  assert.throws(() => extractSessionCodecsInline(['// @client-inline-begin', 'const A = 1', '  export const B = 2', '// @client-inline-end'].join('\n'), file),
    /lib\/sample\.js:3 must not contain top-level import\/export/)
  assert.throws(() => extractSessionCodecsInline('\uFEFF' + ok, file), /must not start with a UTF-8 BOM/)
  assert.throws(() => extractSessionCodecsInline(ok.replace('\n', '\r\n'), file), /must use LF line endings/)
})

test('the generated bundle inlines the shared codecs once before the first part and has no ESM syntax', () => {
  const source = fs.readFileSync(bundlePath, 'utf8')
  const lines = source.split('\n')
  const firstPartLine = lines.indexOf(partMarker(CLIENT_PARTS[0]))
  assert.ok(firstPartLine > 0)
  const findUnique = (line) => {
    const hits = lines.map((entry, index) => (entry === line ? index : -1)).filter((index) => index >= 0)
    assert.equal(hits.length, 1, `expected exactly one ${JSON.stringify(line)}, found ${hits.length}`)
    return hits[0]
  }
  const strictLine = findUnique("      'use strict'")
  const parsersLine = findUnique('      const SESSION_CONFIG_PARSERS = Object.freeze({')
  const namespaceLine = findUnique("      const SESSION_TOOLS_NAMESPACE = 'orchestratorSession'")
  const descriptorLine = findUnique('      function createSessionToolsDescriptors() {')
  assert.ok(strictLine < namespaceLine && namespaceLine < parsersLine && parsersLine < descriptorLine)
  assert.ok(descriptorLine < firstPartLine)
  assert.deepEqual(lines.filter((line) => /^\s*(?:import|export)\b/.test(line)), [])
  assert.equal(source.includes('@client-inline-begin'), false)
  assert.equal(source.includes('@client-inline-end'), false)
  assert.equal(lines.filter((line) => line.includes('childReusePolicy must be strict, adaptive or independent')).length, 1)
  assert.equal(lines.filter((line) => line.includes('const MAX_WORKSPACE_ENTRIES = 64')).length, 1)
  assert.equal(lines.filter((line) => line.includes('const SESSION_TOOLS_NAMESPACE = ')).length, 1)
})

test('checkClientBundle reports the first drifted line and writeClientBundle repairs it', (t) => {
  const tempRoot = stageTempRoot(t, 'dsh-client-build-')
  const firstWrite = writeClientBundle({ rootDir: tempRoot })
  assert.equal(firstWrite.changed, true)
  assert.equal(firstWrite.bytes, Buffer.byteLength(assembleClientSource({ rootDir: tempRoot })))
  assert.equal(checkClientBundle({ rootDir: tempRoot }).ok, true)
  assert.equal(writeClientBundle({ rootDir: tempRoot }).changed, false)
  const target = path.join(tempRoot, 'lib', 'client.js')
  const lines = fs.readFileSync(target, 'utf8').split('\n')
  const lineIndex = lines.findIndex((line) => line.includes('const WORKER = {'))
  assert.ok(lineIndex > 0)
  lines[lineIndex] = lines[lineIndex].replace('{', '{ ')
  fs.writeFileSync(target, lines.join('\n'))
  const drift = checkClientBundle({ rootDir: tempRoot })
  assert.equal(drift.ok, false)
  assert.equal(drift.firstDifferenceLine, lineIndex + 1)
  assert.match(drift.message, new RegExp(`line ${lineIndex + 1}`))
  const cliCheck = spawnSync(process.execPath, [path.join(tempRoot, 'scripts', 'build-client.mjs'), '--check'], {
    cwd: tempRoot, encoding: 'utf8',
  })
  assert.equal(cliCheck.status, 1)
  assert.match(cliCheck.stderr, new RegExp(`line ${lineIndex + 1}`))
  const cliWrite = spawnSync(process.execPath, [path.join(tempRoot, 'scripts', 'build-client.mjs')], {
    cwd: tempRoot, encoding: 'utf8',
  })
  assert.equal(cliWrite.status, 0, cliWrite.stderr)
  assert.equal(checkClientBundle({ rootDir: tempRoot }).ok, true)
  assert.equal(Buffer.compare(fs.readFileSync(target), Buffer.from(assembleClientSource({ rootDir: tempRoot }))), 0)
})

test('changing lib/session-codecs.js drifts the bundle: --check exits 1 without writing and the build repairs it', (t) => {
  const tempRoot = stageTempRoot(t, 'dsh-client-build-shared-')
  const firstWrite = writeClientBundle({ rootDir: tempRoot })
  assert.equal(firstWrite.changed, true)
  assert.equal(checkClientBundle({ rootDir: tempRoot }).ok, true)
  const target = path.join(tempRoot, 'lib', 'client.js')
  const shared = path.join(tempRoot, SESSION_CODECS_FILE)
  const original = fs.readFileSync(shared, 'utf8')
  const marker = "const SESSION_TOOLS_NAMESPACE = 'orchestratorSession'"
  assert.equal(original.split(marker).length, 2)
  fs.writeFileSync(shared, original.replace(marker, "const SESSION_TOOLS_NAMESPACE = 'orchestratorSessionDrift'"))
  const builtBefore = fs.readFileSync(target)
  const drift = checkClientBundle({ rootDir: tempRoot })
  assert.equal(drift.ok, false)
  assert.equal(typeof drift.firstDifferenceLine, 'number')
  assert.match(drift.message, /lib\/session-codecs\.js/)
  assert.match(drift.message, new RegExp(`line ${drift.firstDifferenceLine}`))
  const cliCheck = spawnSync(process.execPath, [path.join(tempRoot, 'scripts', 'build-client.mjs'), '--check'], {
    cwd: tempRoot, encoding: 'utf8',
  })
  assert.equal(cliCheck.status, 1)
  assert.match(cliCheck.stderr, /lib\/session-codecs\.js/)
  assert.match(cliCheck.stderr, new RegExp(`line ${drift.firstDifferenceLine}`))
  assert.equal(Buffer.compare(fs.readFileSync(target), builtBefore), 0, '--check must not write lib/client.js')
  assert.equal(fs.readFileSync(target, 'utf8').includes('orchestratorSessionDrift'), false)
  const cliWrite = spawnSync(process.execPath, [path.join(tempRoot, 'scripts', 'build-client.mjs')], {
    cwd: tempRoot, encoding: 'utf8',
  })
  assert.equal(cliWrite.status, 0, cliWrite.stderr)
  assert.equal(checkClientBundle({ rootDir: tempRoot }).ok, true)
  const repaired = fs.readFileSync(target, 'utf8')
  assert.equal(repaired.includes("const SESSION_TOOLS_NAMESPACE = 'orchestratorSessionDrift'"), true)
  assert.equal(Buffer.compare(fs.readFileSync(target), Buffer.from(assembleClientSource({ rootDir: tempRoot }))), 0)
})
