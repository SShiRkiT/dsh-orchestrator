import assert from 'node:assert/strict'
import test from 'node:test'
import { userSource, trustedUserMessageText } from '../lib/dispatch-authorization.js'

test('source returns an original user event repeatedly regardless of age or position', () => {
  const log = Array.from({ length: 256 }, (_, seq) => ({
    type: 'user/message', seq, time: 1, data: { role: 'user', content: `原文 ${seq}` },
  }))
  log.push({ type: 'user/message', seq: 256, data: { role: 'user', source: { kind: 'tool' }, content: 'other' } })
  assert.deepEqual(userSource({ log }), { seq: 255, text: '原文 255' })
  for (let i = 0; i < 2; i++) assert.deepEqual(userSource({ log }, 0), { seq: 0, text: '原文 0' })
  assert.equal(userSource({ log }, 256), undefined)
  assert.equal(userSource({}, 0), undefined)
})

test('source distinguishes user text from tool, assistant and synthetic input', () => {
  const message = { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }
  assert.deepEqual(userSource({ deriveMessages: () => [message] }), { text: 'a\nb' })
  for (const role of ['tool', 'assistant', 'system']) {
    assert.equal(trustedUserMessageText({ ...message, role }), undefined)
  }
  const source = { kind: 'user', form: 'notice' }
  assert.equal(trustedUserMessageText({ ...message, source }), undefined)
})
