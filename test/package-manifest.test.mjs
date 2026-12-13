import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
// DSH includes prereleases across patch versions. Exclude even the first 0.4.0 prerelease.
const hostRange = '>=0.2.2-rc.2 <0.2.3-0 || >=0.2.3-alpha.1 <0.2.3-beta || >=0.3.0-0 <0.4.0-0'

test('peer dependencies support standalone and desktop package versions', () => {
  assert.equal(
    manifest.peerDependencies['@deepseek-ai/dsh-tools'],
    `>=0.0.1-rc.1 <0.1.0 || ${hostRange}`,
  )
  assert.equal(
    manifest.peerDependencies['@deepseek-ai/dsh-llm'],
    `>=0.0.1-rc.5 <0.1.0 || ${hostRange}`,
  )
})

test('the manifest keeps host compatibility and optional peer metadata strict', () => {
  assert.equal(manifest.peerDependencies['@deepseek-ai/schemastery'], '>=3.18.5 <4.0.0 || >=3.20.0-alpha.1 <3.20.0-beta')
  assert.deepEqual(manifest.peerDependenciesMeta['@deepseek-ai/dsh-llm'], { optional: true })
  assert.equal(manifest.engines.node, '>=22')
  assert.equal(manifest.engines.dsh, hostRange)
})
