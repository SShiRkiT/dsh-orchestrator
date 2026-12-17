import assert from 'node:assert/strict'
import test from 'node:test'
import { isDispatchProfile, isIdleExpired, isRetired, isReuseArchived, isReuseCompatible } from '../lib/reuse-policy.js'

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

const explicitProfile = {
  provider: 'p', model: 'm', reasoningEffort: 'high', agentPreset: null,
  contextMode: 'spawn', sourceCwd: '/repo', isolation: 'shared', teamTaskId: null,
}

test('3A 默认留空跟随父模型：仅成对 null 三元组合法，半空组合仍拒绝', () => {
  assert.equal(isDispatchProfile(explicitProfile), true)
  const follow = { ...explicitProfile, provider: null, model: null, reasoningEffort: null }
  assert.equal(isDispatchProfile(follow), true)
  for (const patch of [
    { provider: null, model: 'm', reasoningEffort: null },
    { provider: 'p', model: null, reasoningEffort: null },
    { provider: null, model: 'm', reasoningEffort: 'high' },
    { provider: '', model: null, reasoningEffort: null },
    { provider: 'p', model: ' ', reasoningEffort: null },
    { provider: undefined, model: undefined, reasoningEffort: undefined },
  ]) assert.equal(isDispatchProfile({ ...explicitProfile, ...patch }), false, JSON.stringify(patch))
})

test('isRetired 仅把有限且非负的 retiredAt 视为退役', () => {
  assert.equal(isRetired({ retiredAt: 0 }), true)
  assert.equal(isRetired({ retiredAt: 123 }), true)
  for (const record of [null, undefined, {}, { retiredAt: null }, { retiredAt: -1 }, { retiredAt: NaN },
    { retiredAt: Infinity }, { retiredAt: '123' }, { retiredAt: true }]) assert.equal(isRetired(record), false)
})

test('退役子代理即使其他条件全匹配也永久移出复用池', () => {
  const record = { endedAt: 100, dispatchState: 'ended', dispatchProfile: explicitProfile }
  const now = 200
  assert.equal(isReuseCompatible(record, explicitProfile, { now }), true)
  assert.equal(isReuseCompatible({ ...record, retiredAt: 50 }, explicitProfile, { now }), false)
  assert.equal(isReuseCompatible({ ...record, retiredAt: 0 }, explicitProfile, { now }), false)
  const follow = { ...explicitProfile, provider: null, model: null, reasoningEffort: null }
  assert.equal(isReuseCompatible({ ...record, dispatchProfile: follow }, follow, { now }), true)
})
