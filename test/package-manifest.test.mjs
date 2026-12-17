import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
// DSH includes prereleases across patch versions. Exclude even the first 0.4.0 prerelease.
const hostRange = '>=0.3.0-rc.1 <0.4.0-0'

test('the manifest is the 2.0.0 release line for DSH 0.3.0-rc.1 and later', () => {
  assert.equal(manifest.version, '2.0.0')
  assert.equal(manifest.engines.dsh, hostRange)
})

test('peer dependencies are tightened to the DSH 0.3.0 line and Schemastery 3.20', () => {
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
