import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SESSION_TOOLS_DOMAIN, SESSION_TOOLS_TABLE, createSessionTools,
} from '../lib/session-tools.js'
import { CONFIG_DEFAULTS } from '../lib/session-codecs.js'
import { encodeRecordKey } from '../lib/state-store.js'

/** Minimal host-compatible durable facility: rows survive close/reopen like the real table. */
function memoryFacility(rows = new Map()) {
  let opened = false
  return {
    rows,
    async open(spec) {
      assert.equal(spec.name, SESSION_TOOLS_DOMAIN)
      assert.equal(opened, false, 'one owner at a time')
      opened = true
      return {
        table(name) {
          assert.equal(name, SESSION_TOOLS_TABLE)
          return {
            entries: () => rows.entries(),
            async put(key, value) { rows.set(key, structuredClone(value)); return true },
            async delete(key) { return rows.delete(key) },
          }
        },
        async close() { opened = false },
      }
    },
  }
}

test('session tools omit readOnlyEnabled from defaults and effective config even if globalConfigFor still returns it', async (t) => {
  const facility = memoryFacility()
  const tools = createSessionTools({ facility, globalConfigFor: () => ({ readOnlyEnabled: false }) })
  t.after(() => tools.close())
  const initial = await tools.get('root-default')
  assert.equal(Object.hasOwn(initial.config, 'readOnlyEnabled'), false)
  assert.equal(initial.config.peerReadOnlyConsultEnabled, false)
  assert.equal(initial.config.worktreeIsolationEnabled, true, 'unrelated defaults are unchanged')
  const effective = tools.resolveSessionConfig('root-default')
  assert.equal(Object.hasOwn(effective, 'readOnlyEnabled'), false)
  assert.equal(effective.peerReadOnlyConsultEnabled, false)
  assert.equal(Object.hasOwn(CONFIG_DEFAULTS, 'readOnlyEnabled'), false)
})

test('session tools setConfig ignores readOnlyEnabled without failing and never writes it into persisted config', async (t) => {
  const facility = memoryFacility()
  const tools = createSessionTools({ facility })
  t.after(() => tools.close())
  const before = await tools.get('root-write')
  const saved = await tools.setConfig('root-write', { readOnlyEnabled: false, superviseUnlimited: true }, before.revision)
  assert.equal(saved.error, undefined, JSON.stringify(saved))
  assert.equal(Object.hasOwn(saved.config, 'readOnlyEnabled'), false)
  assert.equal(saved.config.superviseUnlimited, true)
  const row = facility.rows.get(encodeRecordKey('root-write'))
  assert.equal(Object.hasOwn(row.config, 'readOnlyEnabled'), false)
  assert.equal(tools.resolveSessionConfig('root-write').superviseUnlimited, true)

  const rejected = await tools.setConfig('root-write', { readOnlyEnabled: false, unknownOther: 1 }, saved.revision)
  assert.equal(rejected.error?.code, 'INVALID_ARGUMENT')
  assert.equal(rejected.error?.message, 'unknown config field: unknownOther')

  const nonBooleanLegacy = await tools.setConfig('root-write', { readOnlyEnabled: 'old-string', childReusePolicy: 'strict' }, saved.revision)
  assert.equal(nonBooleanLegacy.error, undefined, JSON.stringify(nonBooleanLegacy))
  assert.equal(nonBooleanLegacy.config.childReusePolicy, 'strict')
  assert.equal(Object.hasOwn(nonBooleanLegacy.config, 'readOnlyEnabled'), false)
  await tools.close()

  const reopened = createSessionTools({ facility })
  t.after(() => reopened.close())
  const again = await reopened.get('root-write')
  assert.equal(Object.hasOwn(again.config, 'readOnlyEnabled'), false)
  assert.equal(again.config.superviseUnlimited, true)
  assert.equal(again.config.childReusePolicy, 'strict')
})

test('session tools load legacy persisted snapshots and patches carrying readOnlyEnabled without throwing', async (t) => {
  const defaults = { ...CONFIG_DEFAULTS, allowedTools: ['delegate'] }

  const rows = new Map()
  const put = (sessionId, config, revision = 1) => rows.set(encodeRecordKey(sessionId), {
    sessionId, config, revision, updatedAt: 1700000000000 + revision,
  })
  put('legacy-whitelist-only', { allowedTools: ['delegate'] })
  put('legacy-whitelist-retired', { allowedTools: ['delegate', 'orchestrate'], readOnlyEnabled: false })
  put('legacy-full-retired', { ...defaults, readOnlyEnabled: false, peerReadOnlyConsultEnabled: true }, 4)
  put('legacy-partial-retired', { childReusePolicy: 'strict', readOnlyEnabled: true, mainRoute: { retired: true } }, 5)

  const tools = createSessionTools({ facility: memoryFacility(rows) })
  t.after(() => tools.close())
  const whitelistOnly = await tools.get('legacy-whitelist-only')
  assert.deepEqual(whitelistOnly.allowedTools, ['delegate'])
  assert.equal(Object.hasOwn(whitelistOnly.config, 'readOnlyEnabled'), false)
  assert.equal(whitelistOnly.config.peerReadOnlyConsultEnabled, false)

  const whitelistRetired = await tools.get('legacy-whitelist-retired')
  assert.deepEqual(whitelistRetired.allowedTools, ['delegate', 'orchestrate'])
  assert.equal(Object.hasOwn(whitelistRetired.config, 'readOnlyEnabled'), false)

  const fullRetired = await tools.get('legacy-full-retired')
  assert.equal(Object.hasOwn(fullRetired.config, 'readOnlyEnabled'), false)
  assert.equal(fullRetired.config.peerReadOnlyConsultEnabled, true, 'other saved fields stay intact')
  assert.deepEqual(fullRetired.allowedTools, ['delegate'])
  assert.equal(fullRetired.config.mainAgentCollaborationEnabled, false)
  assert.equal(Object.hasOwn(tools.resolveSessionConfig('legacy-full-retired'), 'readOnlyEnabled'), false)

  const partialRetired = await tools.get('legacy-partial-retired')
  assert.equal(partialRetired.config.childReusePolicy, 'strict')
  assert.equal(Object.hasOwn(partialRetired.config, 'readOnlyEnabled'), false)
  assert.equal(Object.hasOwn(partialRetired.config, 'mainRoute'), false)

  assert.equal(rows.get(encodeRecordKey('legacy-full-retired')).config.readOnlyEnabled, false, 'reads never rewrite disk history')
})
