import assert from 'node:assert/strict'
import test from 'node:test'
import { isIdleExpired, isReuseArchived } from '../lib/reuse-policy.js'

test('archive honours the earlier of a persisted deadline and current policy', () => {
  const row = { endedAt: 100, reuseExpiresAt: 120_100, dispatchState: 'ended' }
  assert.equal(isReuseArchived(row, { now: 120_099 }), false)
  assert.equal(isReuseArchived(row, { now: 120_100 }), true)
  assert.equal(isReuseArchived(row, { now: 120_100, timeoutMinutes: 3 }), true)
  assert.equal(isReuseArchived(row, { now: 60_100, timeoutMinutes: 1 }), true)
  for (const patch of [{ endedAt: null }, { startedAt: 101 }, { attempt: {} }, { batchId: 'batch' },
    { dispatchState: 'running' }, { leaseState: 'held' }, { reuseExpiresAt: 100 }, { reuseExpiresAt: '300' }]) {
    assert.equal(isReuseArchived({ ...row, ...patch }, { now: 120_100 }), false)
  }
})

test('idle expiry needs a valid end time and a positive threshold', () => {
  const clock = { now: 60_100, timeoutMinutes: 1 }
  for (const time of [undefined, null, NaN, -1, Infinity, '0', 60_101, 101]) {
    assert.equal(isIdleExpired(time, clock), false)
  }
  assert.equal(isIdleExpired(100, clock), true)
  assert.equal(isIdleExpired(0, clock), true)
  assert.equal(isIdleExpired(0, { ...clock, timeoutMinutes: 0 }), false)
})
