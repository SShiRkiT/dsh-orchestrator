import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
// DSH includes prereleases across patch versions. Exclude even the first 0.5.0 prerelease.
const hostRange = '>=0.4.0-alpha.1 <0.5.0-0'

test('the manifest declares version 2.1.2 and the supported DSH range', () => {
  assert.equal(manifest.version, '2.1.2')
  assert.equal(manifest.engines.dsh, hostRange)
})

test('peer dependencies are tightened to the DSH 0.4.0 line and Schemastery 3.20', () => {
  assert.deepEqual(manifest.peerDependencies, {
    '@deepseek-ai/schemastery': '>=3.20.0-alpha.1 <4.0.0',
    '@deepseek-ai/dsh-tools': hostRange,
    '@deepseek-ai/dsh-llm': hostRange,
  })
})

test('the manifest keeps the optional LLM peer and supports Node 22 and newer', () => {
  assert.deepEqual(manifest.peerDependenciesMeta, { '@deepseek-ai/dsh-llm': { optional: true } })
  assert.equal(manifest.peerDependenciesMeta['@deepseek-ai/dsh-llm'].optional, true)
  assert.equal(manifest.engines.node, '>=22')
})

test('the manifest exposes the standalone digest component beside the existing entries', () => {
  assert.deepEqual(manifest.exports, {
    '.': './lib/index.js',
    './client': './lib/client.js',
    './digest': './lib/digest-plugin.js',
    './locale/*.json': './locale/*.json',
    './package.json': './package.json',
  })
  assert.ok(manifest.files.includes('lib'))
  assert.ok(manifest.files.includes('locale'))
  assert.ok(manifest.files.includes('cordis.patch.yml'))
})

test('the cordis patch inserts the main plugin and standalone digest component', async () => {
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const lines = patch.replace(/\r\n/g, '\n').trimEnd().split('\n')
  assert.deepEqual(lines, [
    '- insert:',
    '    - id: orchestrator',
    '      name: "@sshirkit/dsh-orchestrator"',
    '    - id: orchestrator-digest',
    '      name: "@sshirkit/dsh-orchestrator/digest"',
  ])
})
