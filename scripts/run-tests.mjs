import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TEST_DIR = path.join(ROOT_DIR, 'test')
const TEST_FILE_PATTERN = /\.test\.m?js$/
const DEFAULT_CONCURRENCY = '4'

const CLIENT_TESTS = new Set([
  'client-build.test.mjs',
  'client-digest.test.mjs',
  'client-policy.test.mjs',
  'client.test.mjs',
  'digest-e2e-contract.test.mjs',
  'digest-index.test.mjs',
  'digest-plugin.test.mjs',
  'digest-source.test.mjs',
  'locale-i18n.test.mjs',
  'native-compat.test.js',
  'package-manifest.test.mjs',
])

const HEAVY_GIT_TESTS = new Set([
  'batch-reuse.test.mjs',
  'delegate-result-childid.test.mjs',
  'digest-source.test.mjs',
  'edit-isolation.test.mjs',
  'index.test.mjs',
  'phase2-worktree-integration.test.mjs',
  'phase3-persistence-reconcile.test.mjs',
  'worktree.test.mjs',
])

/** Select test files by mode (`all`, `fast`, or `client`). @returns {string[]} */
function selectTestFiles(mode) {
  const names = fs.readdirSync(TEST_DIR).filter(name => TEST_FILE_PATTERN.test(name)).sort()
  const picked = mode === 'client' ? names.filter(name => CLIENT_TESTS.has(name))
    : mode === 'fast' ? names.filter(name => !HEAVY_GIT_TESTS.has(name))
      : names
  return picked.map(name => path.join('test', name))
}

const rawArgs = process.argv.slice(2)
let mode = 'all'
const extraArgs = []
for (const arg of rawArgs) {
  if (arg === '--client') mode = 'client'
  else if (arg === '--fast') mode = 'fast'
  else extraArgs.push(arg)
}

const hasConcurrency = extraArgs.some(arg => arg === '--test-concurrency' || arg.startsWith('--test-concurrency='))
const nodeArgs = ['--test', ...(hasConcurrency ? [] : [`--test-concurrency=${DEFAULT_CONCURRENCY}`]), ...extraArgs, ...selectTestFiles(mode)]
const result = spawnSync(process.execPath, nodeArgs, { cwd: ROOT_DIR, stdio: 'inherit' })
process.exit(result.status ?? (result.signal ? 1 : 0))
