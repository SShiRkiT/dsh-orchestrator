import assert from 'node:assert/strict'
import test from 'node:test'
import { annotateDispatchError, diagnoseDispatchError, formatDispatchDiagnostic } from '../lib/dispatch-diagnostics.js'

const rc4Denied = (message, extra = {}) => Object.assign(new Error(message), { name: 'FsError', code: 'FS_SANDBOX_DENIED', ...extra })

test('M13-60 A2 诊断：可信结构化 rc.4 FS_SANDBOX_DENIED 给出具体路径、宿主层和操作指引，保留原码/cause', () => {
  const target = 'D:\\work dir\\nested\\target file.txt'
  const hostCause = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
  const original = rc4Denied('cannot write "' + target + '": file access denied under workspace-write mode', { cause: hostCause })
  const bare = original.message
  const diagnosis = diagnoseDispatchError(original, { cwd: 'D:\\work dir' })
  assert.ok(diagnosis, 'structured host denial must be diagnosed')
  assert.equal(diagnosis.kind, 'host-sandbox-denied')
  assert.equal(diagnosis.code, 'FS_SANDBOX_DENIED')
  assert.equal(diagnosis.path, target)
  assert.equal(diagnosis.mode, 'workspace-write')
  assert.match(diagnosis.hostLayer, /dsh-fs-sandbox/)
  assert.match(diagnosis.hostLayer, /宿主/)
  assert.match(diagnosis.guidance, /宿主沙箱权限与审批.*writeScope 只协调写入冲突/)
  assert.doesNotMatch(diagnosis.guidance, /可以绕过/)
  const text = formatDispatchDiagnostic(diagnosis)
  for (const label of ['原错误码', '具体路径', '宿主层', '操作指引', 'FS_SANDBOX_DENIED', 'dsh-fs-sandbox', target]) {
    assert.ok(text.includes(label), 'formatted diagnostic is missing ' + label)
  }

  const annotated = annotateDispatchError(original, { cwd: 'D:\\work dir' })
  assert.equal(annotated, original, 'a writable host error is annotated in place without losing identity')
  assert.equal(original.code, 'FS_SANDBOX_DENIED')
  assert.equal(original.name, 'FsError')
  assert.equal(original.cause, hostCause, 'the original cause object is preserved')
  assert.ok(original.message.startsWith(bare), 'original host message is retained first')
  for (const label of ['具体路径', '宿主层', '操作指引', 'dsh-fs-sandbox', target, 'workspace-write']) {
    assert.ok(original.message.includes(label), 'augmented error is missing ' + label)
  }
  const markerCount = original.message.split('宿主层：').length - 1
  assert.equal(markerCount, 1)
  annotateDispatchError(original, { cwd: 'D:\\work dir' })
  assert.equal(original.message.split('宿主层：').length - 1, 1, 'annotation is idempotent')
})

test('M13-60 A2 诊断：read-only 模式单独指引，缺少消息路径时用结构化字段或派发上下文，冻结错误降级包装仍保原码/cause', () => {
  const readOnly = rc4Denied('cannot write "D:\\ro\\a.txt": file access denied under read-only mode')
  const ro = diagnoseDispatchError(readOnly)
  assert.equal(ro.mode, 'read-only')
  assert.equal(ro.path, 'D:\\ro\\a.txt')
  assert.match(ro.guidance, /read-only/)
  assert.match(ro.guidance, /宿主沙箱权限与审批/)
  assert.match(ro.guidance, /D:\\ro\\a\.txt/)

  const structured = rc4Denied('opaque host refusal', { path: 'D:\\explicit\\from-field.txt' })
  assert.equal(diagnoseDispatchError(structured, { paths: ['D:\\context\\ignored.txt'] }).path, 'D:\\explicit\\from-field.txt')
  const contextual = rc4Denied('opaque host refusal without path')
  const fallback = diagnoseDispatchError(contextual, { cwd: 'D:\\ctx\\cwd', paths: ['D:\\ctx\\target.txt'] })
  assert.equal(fallback.path, 'D:\\ctx\\target.txt')
  assert.match(fallback.guidance, /D:\\ctx\\target\.txt/)
  assert.equal(diagnoseDispatchError(contextual, { cwd: 'D:\\ctx\\cwd' }).path, 'D:\\ctx\\cwd')

  const frozenCause = new Error('inner')
  const frozen = Object.freeze(rc4Denied('cannot write "D:\\frozen\\file.txt": file access denied under workspace-write mode', { cause: frozenCause }))
  const wrapped = annotateDispatchError(frozen)
  assert.notEqual(wrapped, frozen, 'a frozen error is wrapped instead of throwing')
  assert.equal(wrapped.code, 'FS_SANDBOX_DENIED')
  assert.equal(wrapped.name, 'FsError')
  assert.equal(wrapped.cause, frozenCause)
  assert.ok(wrapped.message.includes('D:\\frozen\\file.txt'))
  assert.ok(wrapped.message.includes('宿主层：'))
})

test('M13-60 A2 诊断：普通字符串、仅错误消息提及、PTC CODE_RUN_FAILED 与外层包裹均不作沙箱证据，原样透传', () => {
  const sentence = 'cannot write "D:\\x\\f.txt": file access denied under workspace-write mode'
  const cases = [
    'FS_SANDBOX_DENIED: ' + sentence,
    new Error('FS_SANDBOX_DENIED: ' + sentence),
    Object.assign(new Error(sentence), { name: 'Error' }),
    Object.assign(new Error(sentence), { code: 'CODE_RUN_FAILED' }),
    Object.assign(new Error('run_code failed: FS_SANDBOX_DENIED ' + sentence), { code: 'CODE_RUN_FAILED' }),
    Object.assign(new Error('PTC failed'), { code: 'CODE_RUN_FAILED', cause: rc4Denied(sentence) }),
    { message: 'FS_SANDBOX_DENIED', code: 'CODE_RUN_FAILED', path: 'D:\\x\\f.txt' },
    { message: 'FS_SANDBOX_DENIED: ' + sentence },
    null, undefined, 42, ['FS_SANDBOX_DENIED'],
  ]
  const context = { cwd: 'D:\\x', paths: ['D:\\x\\f.txt'] }
  for (const value of cases) {
    assert.equal(diagnoseDispatchError(value, context), null, 'must not treat as evidence: ' + String(value))
    const before = value instanceof Error ? value.message : undefined
    assert.equal(annotateDispatchError(value, context), value, 'must pass through unchanged')
    if (before !== undefined) assert.equal(value.message, before)
  }
})
