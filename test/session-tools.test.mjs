import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SESSION_TOOLS_DOMAIN, SESSION_TOOLS_TABLE, createSessionTools,
} from '../lib/session-tools.js'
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

test('B1 session tools default readOnlyEnabled to true while peer consultation stays off', async (t) => {
  const facility = memoryFacility()
  const tools = createSessionTools({ facility })
  t.after(() => tools.close())
  const initial = await tools.get('root-default')
  assert.equal(initial.config.readOnlyEnabled, true)
  assert.equal(initial.config.peerReadOnlyConsultEnabled, false)
  assert.equal(initial.config.worktreeIsolationEnabled, true, 'unrelated defaults are unchanged')
  assert.equal(tools.resolveSessionConfig('root-default').readOnlyEnabled, true)
  // A partial host reader must not turn the missing field into an implicit opt-out.
  const partial = createSessionTools({ facility: memoryFacility(), globalConfigFor: () => ({}) })
  t.after(() => partial.close())
  assert.equal((await partial.get('root-partial')).config.readOnlyEnabled, true)
})

test('B1 session tools preserve an explicit session off across persistence and reopening', async (t) => {
  const facility = memoryFacility()
  const tools = createSessionTools({ facility })
  t.after(() => tools.close())
  const before = await tools.get('root-off')
  assert.equal(before.config.readOnlyEnabled, true)
  const saved = await tools.setConfig('root-off', { readOnlyEnabled: false }, before.revision)
  assert.equal(saved.ok, undefined, JSON.stringify(saved))
  assert.equal(saved.config.readOnlyEnabled, false)
  assert.equal(saved.config.peerReadOnlyConsultEnabled, false)
  assert.equal(tools.resolveSessionConfig('root-off').readOnlyEnabled, false)
  assert.equal(facility.rows.get(encodeRecordKey('root-off')).config.readOnlyEnabled, false)
  await tools.close()

  const reopened = createSessionTools({ facility })
  t.after(() => reopened.close())
  const again = await reopened.get('root-off')
  assert.equal(again.config.readOnlyEnabled, false, 'stored false is not replaced by the new default')
  assert.equal(reopened.resolveSessionConfig('root-off').readOnlyEnabled, false)
  assert.equal(reopened.resolveSessionConfig('root-other').readOnlyEnabled, true, 'another session still uses the default')
})

test('B1 session tools load legacy snapshots without assuming the new default', async (t) => {
  const probe = createSessionTools({ facility: memoryFacility() })
  t.after(() => probe.close())
  const defaults = { ...(await probe.get('probe')).config, allowedTools: ['delegate'] }
  await probe.close()

  const rows = new Map()
  const put = (sessionId, config, revision = 1) => rows.set(encodeRecordKey(sessionId), {
    sessionId, config, revision, updatedAt: 1700000000000 + revision,
  })
  put('legacy-whitelist-only', { allowedTools: ['delegate'] })
  put('legacy-whitelist-off', { allowedTools: ['delegate', 'orchestrate'], readOnlyEnabled: false })
  const snapshotOff = { ...defaults, readOnlyEnabled: false, peerReadOnlyConsultEnabled: true }
  put('legacy-full-off', snapshotOff, 4)
  const snapshotMissing = { ...defaults }
  delete snapshotMissing.readOnlyEnabled
  put('legacy-full-missing', snapshotMissing, 5)
  const snapshotOn = { ...defaults, readOnlyEnabled: true }
  put('legacy-full-on', snapshotOn, 6)

  const tools = createSessionTools({ facility: memoryFacility(rows) })
  t.after(() => tools.close())
  const whitelistOnly = await tools.get('legacy-whitelist-only')
  assert.deepEqual(whitelistOnly.allowedTools, ['delegate'])
  assert.equal(whitelistOnly.config.readOnlyEnabled, true, 'an old whitelist-only record adopts the new default')
  assert.equal(whitelistOnly.config.peerReadOnlyConsultEnabled, false)

  const whitelistOff = await tools.get('legacy-whitelist-off')
  assert.deepEqual(whitelistOff.allowedTools, ['delegate', 'orchestrate'])
  assert.equal(whitelistOff.config.readOnlyEnabled, false, 'an explicit stored off survives')

  const fullOff = await tools.get('legacy-full-off')
  assert.equal(fullOff.config.readOnlyEnabled, false, 'an old full snapshot keeps its explicit off')
  assert.equal(fullOff.config.peerReadOnlyConsultEnabled, true, 'other saved fields stay intact')
  assert.deepEqual(fullOff.allowedTools, ['delegate'])
  assert.equal(fullOff.config.mainAgentCollaborationEnabled, false)

  const fullMissing = await tools.get('legacy-full-missing')
  assert.equal(fullMissing.config.readOnlyEnabled, true, 'a missing legacy field follows the new default')

  const fullOn = await tools.get('legacy-full-on')
  assert.equal(fullOn.config.readOnlyEnabled, true)
  assert.equal(tools.resolveSessionConfig('legacy-full-off').readOnlyEnabled, false)
  assert.equal(tools.resolveSessionConfig('legacy-whitelist-only').readOnlyEnabled, true)
})
