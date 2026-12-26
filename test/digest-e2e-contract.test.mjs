import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

import {
  DIGEST_MAX_DETAIL_CHARS, DIGEST_REMOTE_NAMESPACE, DIGEST_REMOTE_PACKAGE,
  buildDigestDetail, buildSessionDigest, createDigestRemoteDescriptors,
} from '../lib/digest-index.js'
import { apply, inject, name } from '../lib/digest-plugin.js'
import {
  SESSION_TOOLS_NAMESPACE, SESSION_TOOLS_PACKAGE,
  createSessionTools, createSessionToolsDescriptors, mountSessionToolsRemote,
} from '../lib/session-tools.js'

const clientSource = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/**
 * Load the generated client bundle in a VM with a minimal React shim.
 * @returns {object} The bundle's __test hooks, including descriptors and mountDigestRemote.
 */
function loadClientBundle() {
  let module
  const React = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) }
  const window = { __ModuleLoader__: { load(definition) {
    module = definition.factory((id) => {
      if (id === 'react') return React
      if (id === 'react-dom') return { createPortal: (node) => node }
      if (id === '@deepseek-ai/dsh-client-ui-primitives/client') return { MarkdownDelegateProvider: ({ children }) => children, MarkdownText: () => null }
      throw new Error(`unexpected module ${id}`)
    })
  } } }
  const runtime = vm.createContext({ window, setTimeout, clearTimeout, setInterval, clearInterval })
  vm.runInContext(clientSource, runtime)
  return module.__test
}

const client = loadClientBundle()

/**
 * Build an ordered parent-session event log with host-shaped messages.
 * @returns {object} Event builders plus the live event array.
 */
function eventLog() {
  const list = []
  let seq = 0
  let clock = 1000
  const stamp = (at) => at ?? (clock += 1)
  const push = (type, data, at) => {
    const event = { seq: ++seq, type, time: stamp(at), data }
    list.push(event)
    return event
  }
  return {
    list,
    turn(turn, at) {
      return push('turn/start', { turn }, at)
    },
    human(turn, text, at) {
      return push('user/message', {
        turn,
        message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
      }, at)
    },
    assistant(turn, text, at) {
      return push('assistant/message', {
        turn,
        message: { role: 'assistant', content: [{ type: 'text', text }] },
      }, at)
    },
    relay(turn, childId, sender, text, at) {
      return push('user/message', {
        turn,
        message: {
          role: 'user',
          source: { kind: 'agent-message', form: 'relay', senderSessionId: childId },
          content: [{ type: 'text', text: `Agent ${sender} sent a message: ` }, { type: 'text', text }],
        },
      }, at)
    },
    settle(turn, childId, sender, { status = 'completed', closing = '', omit = false, at } = {}) {
      const summary = `Background subagent ${sender} finished and will do no further work unless you send it more.`
      const content = [{ type: 'text', text: summary }]
      if (omit) content.push({ type: 'text', text: 'It sent you a message just before finishing, so its closing message is omitted.' })
      else content.push({ type: 'text', text: 'Its closing message:' }, { type: 'text', text: closing })
      return push('user/message', {
        turn,
        message: {
          role: 'user',
          source: { kind: 'subagent-settled', form: 'notice', summary, stopReason: status, senderSessionId: childId },
          content,
        },
      }, at)
    },
  }
}

/**
 * Mount the real digest plugin on a minimal host context.
 * @param {{ events?: object[], sessionId?: string, source?: object }} options Host services.
 * @returns {object} Captured registrations, provided services and the live host context.
 */
function createHost({ events = [], sessionId = 'parent-e2e', source } = {}) {
  const registrations = []
  const provided = new Map()
  const services = { sessions: { get(id) { return id === sessionId ? { log: events } : undefined } } }
  if (source !== undefined) services.orchestratorDigestSource = source
  const typert = { register(payload) { registrations.push(payload); return () => {} } }
  const ctx = {
    get(key) { return key === 'typert' ? typert : services[key] },
    provide(key, value) {
      provided.set(key, value)
      return () => { if (provided.get(key) === value) provided.delete(key) }
    },
    on() { return () => {} },
  }
  apply(ctx)
  return { ctx, registrations, provided, service: provided.get(DIGEST_REMOTE_NAMESPACE) }
}

/** @param {object[]} descriptors Remote descriptors. @returns {object[]} Only wire-visible metadata. */
function descriptorMetadata(descriptors) {
  return Array.from(descriptors, (descriptor) => ({
    id: descriptor.id,
    service: descriptor.service,
    namespace: descriptor.namespace,
    method: descriptor.method,
    invocation: { kind: descriptor.invocation.kind },
    parameters: Array.from(descriptor.parameters, (parameter) => ({
      name: parameter.name,
      wire: parameter.wire,
      source: parameter.source,
      codec: { mode: parameter.codec.mode, typeSymbol: parameter.codec.typeSymbol },
    })),
    result: { mode: descriptor.result.mode, typeSymbol: descriptor.result.typeSymbol },
  }))
}

/**
 * Thin in-memory transport: front input codec -> real service -> backend and front result codecs.
 * @param {object} host Result of createHost with the real registered service.
 * @returns {object} Bridge invoker and call evidence.
 */
function createBridge(host) {
  const frontDescriptors = Array.from(client.DIGEST_REMOTE_DESCRIPTORS)
  const backendDescriptors = Array.from(host.registrations[0].invocations)
  const calls = []
  const descriptorFor = (descriptors, method) => {
    const found = descriptors.find((entry) => entry.method === method)
    assert.ok(found, `missing descriptor for ${method}`)
    return found
  }
  async function invoke(method, input) {
    const front = descriptorFor(frontDescriptors, method)
    const backend = descriptorFor(backendDescriptors, method)
    const parsedInput = front.parameters[0].codec.create().parse(input)
    const wireInput = JSON.parse(JSON.stringify(parsedInput))
    calls.push({ stage: 'front-input', method, input: wireInput })
    const envelope = await host.service[method](wireInput)
    calls.push({ stage: 'backend-service', method, envelope })
    const backendParsed = backend.result.create().parse(JSON.parse(JSON.stringify(envelope)))
    const frontParsed = front.result.create().parse(JSON.parse(JSON.stringify(backendParsed)))
    calls.push({ stage: 'parsed', method, backendParsed, frontParsed })
    return { ok: true, value: frontParsed }
  }
  return { calls, invoke, frontDescriptors, backendDescriptors }
}

/**
 * Mount the real client remote against the in-memory bridge.
 * @param {object} bridge Bridge returned by createBridge.
 * @returns {object} The mounted remote plus lifecycle evidence.
 */
function mountFrontend(bridge) {
  const mounts = []
  let unmounted = 0
  let detached = 0
  const remote = client.mountDigestRemote({
    remote: {
      async $mount(spec) {
        mounts.push(spec)
        return () => { unmounted += 1 }
      },
    },
    inject(names, bind) {
      assert.deepEqual(Array.from(names), [`remote:${DIGEST_REMOTE_NAMESPACE}`])
      const orchestratorDigest = {
        listDigest: (input) => bridge.invoke('listDigest', input),
        getDigestDetail: (input) => bridge.invoke('getDigestDetail', input),
      }
      bind({ remote: { [DIGEST_REMOTE_NAMESPACE]: orchestratorDigest }, on() { return () => {} } })
      return { dispose() { detached += 1 } }
    },
  })
  return { remote, mounts, stats: () => ({ unmounted, detached }) }
}

/**
 * Wire a fresh host, bridge and client remote, disposing the remote after the test.
 * @param {object} t Node test context.
 * @param {object} options Host fixture options.
 * @returns {object} The full protocol rig.
 */
function createRig(t, options) {
  const host = createHost(options)
  const bridge = createBridge(host)
  const frontend = mountFrontend(bridge)
  t.after(() => frontend.remote.dispose())
  return { host, bridge, frontend, remote: frontend.remote }
}

/**
 * Host-shaped Typert registry from dsh-typert-registry: only `host` and `client` faces
 * exist, `${package}#${face}` is unique, and local endpoints and invocation ids are unique.
 * @returns {object} Registry plus live package, endpoint and contribution views.
 */
function createStrictTypertHost() {
  const packages = new Map()
  const endpoints = new Map()
  const invocationIds = new Map()
  function register(contribution) {
    const packageName = contribution.package
    const face = contribution.face
    if (typeof packageName !== 'string' || packageName.length === 0 || packageName.includes('#')) {
      throw new Error(`typert: invalid package name "${String(packageName)}" — must be nonempty and must not contain "#"`)
    }
    if (face !== 'host' && face !== 'client') {
      throw new Error(`typert: invalid face ${JSON.stringify(face)} — expected "host" or "client"`)
    }
    const key = `${packageName}#${face}`
    if (packages.has(key)) throw new Error(`typert: package face "${key}" is already registered`)
    const invocations = contribution.invocations ?? []
    const seenEndpoints = new Set()
    const seenIds = new Set()
    for (const descriptor of invocations) {
      const endpoint = `${descriptor.namespace}/${descriptor.method}`
      if (seenEndpoints.has(endpoint) || endpoints.has(endpoint)) throw new Error(`typert: local endpoint "${endpoint}" is already registered`)
      if (seenIds.has(descriptor.id) || invocationIds.has(descriptor.id)) throw new Error(`typert: local invocation id "${descriptor.id}" is already registered`)
      seenEndpoints.add(endpoint)
      seenIds.add(descriptor.id)
    }
    const owner = {}
    packages.set(key, { owner, contribution })
    for (const descriptor of invocations) {
      endpoints.set(`${descriptor.namespace}/${descriptor.method}`, owner)
      invocationIds.set(descriptor.id, owner)
    }
    return () => {
      if (packages.get(key)?.owner === owner) packages.delete(key)
      for (const descriptor of invocations) {
        const endpoint = `${descriptor.namespace}/${descriptor.method}`
        if (endpoints.get(endpoint) === owner) endpoints.delete(endpoint)
        if (invocationIds.get(descriptor.id) === owner) invocationIds.delete(descriptor.id)
      }
    }
  }
  return {
    register,
    packages: () => [...packages.keys()].sort(),
    endpoints: () => [...endpoints.keys()].sort(),
    contribution: (key) => packages.get(key)?.contribution,
  }
}

/**
 * Client Remote registry shaped like dsh-api-gateway `$mount`: a package mounts once and
 * a namespace method cannot be installed twice across callers.
 * @returns {object} Mount function plus live package and namespace views.
 */
function createStrictClientGateway() {
  const packages = new Map()
  const methodsByNamespace = new Map()
  async function $mount(contribution) {
    const packageName = contribution.package
    if (typeof packageName !== 'string' || packageName.length === 0 || packageName.includes('#')) {
      throw new Error(`typert: invalid Remote package name "${String(packageName)}"`)
    }
    if (packages.has(packageName)) throw new Error(`typert: Remote package "${packageName}" is already registered`)
    const pending = new Map()
    for (const descriptor of contribution.descriptors) {
      const methods = new Set(pending.get(descriptor.namespace) ?? methodsByNamespace.get(descriptor.namespace) ?? [])
      if (methods.has(descriptor.method)) throw new Error(`client api: contribution repeats method ${descriptor.namespace}/${descriptor.method}`)
      methods.add(descriptor.method)
      pending.set(descriptor.namespace, methods)
    }
    const owner = {}
    packages.set(packageName, { owner, contribution })
    for (const [namespace, methods] of pending) methodsByNamespace.set(namespace, methods)
    return async () => {
      if (packages.get(packageName)?.owner !== owner) return
      packages.delete(packageName)
      for (const descriptor of contribution.descriptors) {
        const methods = methodsByNamespace.get(descriptor.namespace)
        methods?.delete(descriptor.method)
        if (methods?.size === 0) methodsByNamespace.delete(descriptor.namespace)
      }
    }
  }
  return {
    $mount,
    packages: () => [...packages.keys()].sort(),
    namespaces: () => [...methodsByNamespace.keys()].sort(),
  }
}

/**
 * Minimal plugin context sharing one Typert registry and host service table.
 * @param {object} typert Shared Typert registry.
 * @param {Map<string, object>} services Host service table.
 * @param {string[]} warnings Collected logger warnings.
 * @param {Function[]} effects Collected effect disposers.
 * @returns {object} Plugin context.
 */
function createSharedPluginContext(typert, services, warnings, effects) {
  return {
    get(name) {
      if (name === 'typert') return typert
      return services.get(name)
    },
    provide(name, value) {
      if (services.has(name)) throw new Error(`service "${name}" has been registered`)
      services.set(name, value)
      return () => { if (services.get(name) === value) services.delete(name) }
    },
    effect(callback) {
      const cleanup = callback()
      effects.push(cleanup)
      return cleanup
    },
    logger: { warn(message) { warnings.push(String(message)) } },
  }
}

/** @param {string} method Remote method name. @returns {{ front: object, backend: object }} Both strict descriptors. */
function descriptorsFor(method) {
  const front = Array.from(client.DIGEST_REMOTE_DESCRIPTORS).find((entry) => entry.method === method)
  const backend = createDigestRemoteDescriptors().find((entry) => entry.method === method)
  assert.ok(front, `missing frontend descriptor ${method}`)
  assert.ok(backend, `missing backend descriptor ${method}`)
  return { front, backend }
}

test('R5 契约：前后端描述符元数据 100% 一致，apply 注册同一组 strict codecs', () => {
  const front = Array.from(client.DIGEST_REMOTE_DESCRIPTORS)
  const backend = createDigestRemoteDescriptors()
  const host = createHost()
  assert.equal(name, 'orchestrator-digest')
  assert.deepEqual(Array.from(inject), ['sessions', 'typert'])
  assert.equal(host.registrations.length, 1)
  const registration = host.registrations[0]
  assert.equal(registration.package, DIGEST_REMOTE_PACKAGE)
  assert.equal(registration.package, '@sshirkit/dsh-orchestrator/digest')
  assert.equal(registration.face, 'host')
  assert.deepEqual(registration.schemas, [])
  assert.deepEqual(registration.model, { services: [], events: [], objects: [] })
  const registered = registration.invocations
  const expected = [
    {
      id: 'orchestratorDigest.listDigest', service: 'orchestratorDigest', namespace: 'orchestratorDigest', method: 'listDigest',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'input', wire: 'input', source: 'json', codec: { mode: 'strict', typeSymbol: 'OrchestratorDigestListInput' } }],
      result: { mode: 'strict', typeSymbol: 'OrchestratorDigestListResult' },
    },
    {
      id: 'orchestratorDigest.getDigestDetail', service: 'orchestratorDigest', namespace: 'orchestratorDigest', method: 'getDigestDetail',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'input', wire: 'input', source: 'json', codec: { mode: 'strict', typeSymbol: 'OrchestratorDigestDetailInput' } }],
      result: { mode: 'strict', typeSymbol: 'OrchestratorDigestDetailResult' },
    },
  ]
  assert.deepEqual(descriptorMetadata(front), expected)
  assert.deepEqual(descriptorMetadata(backend), expected)
  assert.deepEqual(descriptorMetadata(registered), expected)
  for (const [index, descriptor] of front.entries()) {
    for (const other of [backend[index], registered[index]]) {
      assert.deepEqual(Object.keys(descriptor).sort(), Object.keys(other).sort())
      assert.deepEqual(Object.keys(descriptor.invocation).sort(), Object.keys(other.invocation).sort())
      assert.deepEqual(Object.keys(descriptor.parameters[0]).sort(), Object.keys(other.parameters[0]).sort())
      assert.deepEqual(Object.keys(descriptor.parameters[0].codec).sort(), Object.keys(other.parameters[0].codec).sort())
      assert.deepEqual(Object.keys(descriptor.result).sort(), Object.keys(other.result).sort())
      assert.equal(typeof other.parameters[0].codec.create, 'function')
      assert.equal(typeof other.result.create, 'function')
    }
  }
  assert.deepEqual(Object.keys(host.service).sort(), ['getDigestDetail', 'listDigest', 'typertRemote'])
  assert.equal(host.service.typertRemote.service, host.service)
  assert.equal(host.service.typertRemote.serviceKey, DIGEST_REMOTE_NAMESPACE)
})

test('R5 真实联调：纯真人对话覆盖有回复与尚无回复的 replyPreview/replyText 边界', async (t) => {
  const sessionId = 'human-session'
  const question = '请确认 R5 右侧栏的联调范围。'
  const answer = '先核对真实协议，再跑全量回归。'
  const pendingPrompt = '这条纯真人消息还没有主代理回复。'
  const log = eventLog()
  log.turn(1)
  log.human(1, question)
  log.assistant(1, answer)
  log.turn(2)
  log.human(2, pendingPrompt)
  const rig = createRig(t, { events: log.list, sessionId })

  const listed = await rig.remote.call('listDigest', { sessionId })
  const answered = {
    id: 'u:2', kind: 'user', seq: 2, timestampMs: 1002, turn: 1, title: '', subtitle: '',
    preview: question, replyPreview: answer,
  }
  const pending = {
    id: 'u:5', kind: 'user', seq: 5, timestampMs: 1005, turn: 2, title: '', subtitle: '',
    preview: pendingPrompt, replyPreview: '',
  }
  assert.deepEqual(listed, { ok: true, sessionId, headSeq: 5, hasOrchestrateSource: false, items: [answered, pending] })
  assert.deepEqual(listed, { ok: true, ...buildSessionDigest(log.list, { sessionId }) })
  assert.equal(typeof listed.items[1].replyPreview, 'string')
  assert.equal(listed.items[1].replyPreview, '')

  const answeredDetail = await rig.remote.call('getDigestDetail', { sessionId, itemId: 'u:2' })
  assert.deepEqual(answeredDetail, {
    ok: true,
    item: { ...answered, sourceText: question, replyText: answer, truncated: false },
  })
  const pendingDetail = await rig.remote.call('getDigestDetail', { sessionId, itemId: 'u:5' })
  assert.deepEqual(pendingDetail, {
    ok: true,
    item: { ...pending, sourceText: pendingPrompt, replyText: '', truncated: false },
  })
  assert.deepEqual(pendingDetail, {
    ok: true,
    item: buildDigestDetail(log.list, { sessionId, itemId: 'u:5' }),
  })
  assert.equal(typeof pendingDetail.item.replyText, 'string')
  assert.equal(pendingDetail.item.replyText, '')

  assert.deepEqual(rig.bridge.calls.map((call) => [call.method, call.stage]), [
    ['listDigest', 'front-input'], ['listDigest', 'backend-service'], ['listDigest', 'parsed'],
    ['getDigestDetail', 'front-input'], ['getDigestDetail', 'backend-service'], ['getDigestDetail', 'parsed'],
    ['getDigestDetail', 'front-input'], ['getDigestDetail', 'backend-service'], ['getDigestDetail', 'parsed'],
  ])
  for (const call of rig.bridge.calls.filter((entry) => entry.stage === 'parsed')) {
    assert.deepEqual(call.frontParsed, call.backendParsed)
  }
  assert.equal(rig.frontend.mounts.length, 1)
  assert.equal(rig.frontend.mounts[0].package, DIGEST_REMOTE_PACKAGE)
  assert.equal(rig.frontend.mounts[0].descriptors, client.DIGEST_REMOTE_DESCRIPTORS)
  await rig.remote.dispose()
  assert.deepEqual(rig.frontend.stats(), { unmounted: 1, detached: 1 })
})

test('R5 真实联调：正常 delegate 交付覆盖有 label/agentName 与无 label 边界', async (t) => {
  const sessionId = 'delegate-session'
  const prompt = '请并行核查前后端契约与全量回归。'
  const labeledClosing = '已完成描述符逐字段比对，结论一致。'
  const unlabeledClosing = '全量回归已执行完毕，没有失败用例。'
  const finalReply = '两项交付均已收到，结论通过。'
  const log = eventLog()
  log.turn(1)
  log.human(1, prompt)
  log.settle(1, 'child-labeled', 'worker-labeled', { closing: labeledClosing })
  log.settle(1, 'child-unlabeled', 'worker-unlabeled', { closing: unlabeledClosing })
  log.assistant(1, finalReply)
  const infoByChild = new Map([
    ['child-labeled', { agentName: '源码审计员', label: 'R5 契约核查' }],
    ['child-unlabeled', { agentName: '回归执行者' }],
  ])
  const sourceCalls = []
  const source = {
    async getDelegateInfo(childId) {
      sourceCalls.push(['getDelegateInfo', childId])
      return infoByChild.get(childId)
    },
    async listFinishedBatches(requested) {
      sourceCalls.push(['listFinishedBatches', requested])
      return []
    },
    async readBatchText(requested, batchId, options) {
      sourceCalls.push(['readBatchText', requested, batchId, options])
      return null
    },
  }
  const rig = createRig(t, { events: log.list, sessionId, source })

  const listed = await rig.remote.call('listDigest', { sessionId })
  const userItem = {
    id: 'u:2', kind: 'user', seq: 2, timestampMs: 1002, turn: 1, title: '', subtitle: '',
    preview: prompt, replyPreview: finalReply,
  }
  const labeled = {
    id: 'd:3', kind: 'delegate', seq: 3, timestampMs: 1003, turn: 1, title: '源码审计员', subtitle: 'R5 契约核查',
    childId: 'child-labeled', preview: labeledClosing, replyPreview: finalReply,
  }
  const unlabeled = {
    id: 'd:4', kind: 'delegate', seq: 4, timestampMs: 1004, turn: 1, title: '回归执行者', subtitle: '',
    childId: 'child-unlabeled', preview: unlabeledClosing, replyPreview: finalReply,
  }
  assert.deepEqual(listed, { ok: true, sessionId, headSeq: 5, hasOrchestrateSource: true, items: [userItem, labeled, unlabeled] })
  const lookup = (childId) => infoByChild.get(childId)
  assert.deepEqual(listed, {
    ok: true,
    ...buildSessionDigest(log.list, { sessionId, delegateLookup: lookup, batches: [], hasOrchestrateSource: true }),
  })
  assert.equal(Object.hasOwn(listed.items[1], 'hasOmittedClosing'), false)
  assert.equal(typeof listed.items[2].subtitle, 'string')
  assert.equal(listed.items[2].subtitle, '')

  const labeledDetail = await rig.remote.call('getDigestDetail', { sessionId, itemId: 'd:3' })
  assert.deepEqual(labeledDetail, {
    ok: true,
    item: { ...labeled, sourceText: labeledClosing, replyText: finalReply, truncated: false },
  })
  const unlabeledDetail = await rig.remote.call('getDigestDetail', { sessionId, itemId: 'd:4' })
  assert.deepEqual(unlabeledDetail, {
    ok: true,
    item: { ...unlabeled, sourceText: unlabeledClosing, replyText: finalReply, truncated: false },
  })
  assert.deepEqual(unlabeledDetail, {
    ok: true,
    item: buildDigestDetail(log.list, {
      sessionId, itemId: 'd:4', delegateLookup: lookup, batches: [], maxDetailChars: DIGEST_MAX_DETAIL_CHARS,
    }),
  })
  assert.equal(unlabeledDetail.item.subtitle, '')
  assert.equal(sourceCalls.filter(([kind]) => kind === 'getDelegateInfo').length, 6)
  assert.deepEqual(sourceCalls.filter(([kind]) => kind === 'getDelegateInfo').slice(0, 2), [
    ['getDelegateInfo', 'child-labeled'], ['getDelegateInfo', 'child-unlabeled'],
  ])
  assert.deepEqual(sourceCalls.filter(([kind]) => kind === 'listFinishedBatches'), [
    ['listFinishedBatches', sessionId], ['listFinishedBatches', sessionId], ['listFinishedBatches', sessionId],
  ])
  assert.equal(sourceCalls.some(([kind]) => kind === 'readBatchText'), false)
})

test('R5 真实联调：omitClosingText 向前配对 send_message 补齐正文并标记 hasOmittedClosing', async (t) => {
  const sessionId = 'omit-session'
  const prompt = '请巡检交付并回报关键发现。'
  const relayBody = '关键发现：R4 巡检已合并，全部断言通过。'
  const noiseBody = '其他发送者的正文不应进入本次交付。'
  const finalReply = '已收到巡检结果，交付正文完整。'
  const log = eventLog()
  log.turn(1)
  log.human(1, prompt)
  log.relay(1, 'child-omitted', '巡检工程师', relayBody)
  log.relay(1, 'child-noise', '其他代理', noiseBody)
  log.settle(1, 'child-omitted', '巡检工程师', { omit: true })
  log.assistant(1, finalReply)
  const infoByChild = new Map([['child-omitted', { agentName: '巡检工程师', label: 'R4/R5 巡检' }]])
  const sourceCalls = []
  const source = {
    async getDelegateInfo(childId) {
      sourceCalls.push(['getDelegateInfo', childId])
      return infoByChild.get(childId)
    },
    async listFinishedBatches(requested) {
      sourceCalls.push(['listFinishedBatches', requested])
      return []
    },
    async readBatchText(requested, batchId, options) {
      sourceCalls.push(['readBatchText', requested, batchId, options])
      return null
    },
  }
  const rig = createRig(t, { events: log.list, sessionId, source })

  const listed = await rig.remote.call('listDigest', { sessionId })
  const userItem = {
    id: 'u:2', kind: 'user', seq: 2, timestampMs: 1002, turn: 1, title: '', subtitle: '',
    preview: prompt, replyPreview: finalReply,
  }
  const delivery = {
    id: 'd:5', kind: 'delegate', seq: 5, timestampMs: 1005, turn: 1, title: '巡检工程师', subtitle: 'R4/R5 巡检',
    childId: 'child-omitted', preview: relayBody, replyPreview: finalReply, hasOmittedClosing: true,
  }
  assert.deepEqual(listed, { ok: true, sessionId, headSeq: 6, hasOrchestrateSource: true, items: [userItem, delivery] })
  const lookup = (childId) => infoByChild.get(childId)
  assert.deepEqual(listed, {
    ok: true,
    ...buildSessionDigest(log.list, { sessionId, delegateLookup: lookup, batches: [], hasOrchestrateSource: true }),
  })
  assert.equal(listed.items[1].hasOmittedClosing, true)

  const detail = await rig.remote.call('getDigestDetail', { sessionId, itemId: 'd:5' })
  assert.deepEqual(detail, {
    ok: true,
    item: { ...delivery, sourceText: relayBody, replyText: finalReply, truncated: false },
  })
  assert.deepEqual(detail, {
    ok: true,
    item: buildDigestDetail(log.list, {
      sessionId, itemId: 'd:5', delegateLookup: lookup, batches: [], maxDetailChars: DIGEST_MAX_DETAIL_CHARS,
    }),
  })
  assert.equal(detail.item.hasOmittedClosing, true)
  assert.equal(detail.item.sourceText, relayBody)
  assert.equal(detail.item.sourceText.includes('sent a message'), false)
  assert.equal(detail.item.sourceText.includes('closing message is omitted'), false)
  assert.equal(detail.item.sourceText.includes(noiseBody), false)
  assert.deepEqual(sourceCalls.filter(([kind]) => kind === 'getDelegateInfo'), [
    ['getDelegateInfo', 'child-omitted'], ['getDelegateInfo', 'child-omitted'],
  ])
  assert.equal(sourceCalls.some(([kind]) => kind === 'readBatchText'), false)
})

test('R5 真实联调：orchestrate 完成批次经 orchestratorDigestSource 列出并读取正文', async (t) => {
  const sessionId = 'batch-session'
  const prompt = '请汇总本批次成果。'
  const answer = '批次已完成，成果如下。'
  const batchBody = `批次成果正文：${'果'.repeat(220)}（完）`
  const log = eventLog()
  log.turn(1)
  log.human(1, prompt)
  log.assistant(1, answer)
  const rows = [
    { batchId: 'batch-completed', status: 'completed', itemCount: 2, stageCount: 1, createdAt: 2100, finishedAt: 2200, totalChars: batchBody.length },
    { batchId: 'batch-failed', status: 'failed', itemCount: 1, stageCount: 1, createdAt: 2050, finishedAt: 2150, preview: '失败批次不应出现' },
    { batchId: 'batch-interrupted', status: 'interrupted', itemCount: 1, stageCount: 1, createdAt: 2000, finishedAt: null, preview: '' },
  ]
  const sourceCalls = []
  const source = {
    async getDelegateInfo(childId) {
      sourceCalls.push(['getDelegateInfo', childId])
      return undefined
    },
    async listFinishedBatches(requested) {
      sourceCalls.push(['listFinishedBatches', requested])
      return requested === sessionId ? rows : []
    },
    async readBatchText(requested, batchId, { maxChars } = {}) {
      sourceCalls.push(['readBatchText', requested, batchId, maxChars])
      if (requested !== sessionId || batchId !== 'batch-completed') return null
      return {
        text: batchBody.slice(0, maxChars),
        truncated: batchBody.length > maxChars,
        meta: { batchId, status: 'completed' },
      }
    },
  }
  const rig = createRig(t, { events: log.list, sessionId, source })

  const listed = await rig.remote.call('listDigest', { sessionId })
  const userItem = {
    id: 'u:2', kind: 'user', seq: 2, timestampMs: 1002, turn: 1, title: '', subtitle: '',
    preview: prompt, replyPreview: answer,
  }
  const batch = {
    id: 'b:batch-completed', kind: 'orchestrate', seq: 0, timestampMs: 2200, turn: null,
    title: 'batch-completed', subtitle: 'completed · 2 items / 1 stages', batchId: 'batch-completed',
    preview: `${batchBody.slice(0, 159)}…`, replyPreview: '',
  }
  assert.deepEqual(listed, { ok: true, sessionId, headSeq: 3, hasOrchestrateSource: true, items: [userItem, batch] })
  assert.equal(listed.items.some((item) => item.id === 'b:batch-failed' || item.id === 'b:batch-interrupted'), false)

  const detail = await rig.remote.call('getDigestDetail', { sessionId, itemId: 'b:batch-completed' })
  assert.deepEqual(detail, {
    ok: true,
    item: { ...batch, sourceText: batchBody, replyText: '', truncated: false },
  })
  assert.equal(detail.item.sourceText.length, batchBody.length)
  assert.equal(detail.item.replyText, '')
  assert.equal(detail.item.truncated, false)
  assert.deepEqual(sourceCalls, [
    ['listFinishedBatches', sessionId],
    ['readBatchText', sessionId, 'batch-completed', 161],
    ['listFinishedBatches', sessionId],
    ['readBatchText', sessionId, 'batch-completed', DIGEST_MAX_DETAIL_CHARS + 1],
  ])
})

test('R5 真实联调：afterSeq 增量拉取在尾部主代理回复补全后按原 id 刷新', async (t) => {
  const sessionId = 'incremental-session'
  const firstPrompt = '第一轮：请先给出中间进展。'
  const firstAnswer = '第一轮最终答复。'
  const pendingPrompt = '第二轮：等待主代理补全最终回复。'
  const finalReply = '第二轮最终完整答复已补全。'
  const log = eventLog()
  log.turn(1)
  log.human(1, firstPrompt)
  log.assistant(1, firstAnswer)
  log.turn(2)
  log.human(2, pendingPrompt)
  const batchRow = {
    batchId: 'batch-incremental', status: 'completed', itemCount: 1, stageCount: 1,
    createdAt: 1050, finishedAt: 1060, preview: '批次成果已归档',
  }
  const sourceCalls = []
  const source = {
    async getDelegateInfo(childId) {
      sourceCalls.push(['getDelegateInfo', childId])
      return undefined
    },
    async listFinishedBatches(requested) {
      sourceCalls.push(['listFinishedBatches', requested])
      return requested === sessionId ? [batchRow] : []
    },
    async readBatchText(requested, batchId, { maxChars } = {}) {
      sourceCalls.push(['readBatchText', requested, batchId, maxChars])
      if (requested !== sessionId || batchId !== 'batch-incremental') return null
      const text = '批次成果已归档：完整正文。'
      return { text: text.slice(0, maxChars), truncated: false, meta: { batchId, status: 'completed' } }
    },
  }
  const rig = createRig(t, { events: log.list, sessionId, source })
  const first = {
    id: 'u:2', kind: 'user', seq: 2, timestampMs: 1002, turn: 1, title: '', subtitle: '',
    preview: firstPrompt, replyPreview: firstAnswer,
  }
  const pending = {
    id: 'u:5', kind: 'user', seq: 5, timestampMs: 1005, turn: 2, title: '', subtitle: '',
    preview: pendingPrompt, replyPreview: '',
  }
  const batch = {
    id: 'b:batch-incremental', kind: 'orchestrate', seq: 0, timestampMs: 1060, turn: null,
    title: 'batch-incremental', subtitle: 'completed · 1 items / 1 stages', batchId: 'batch-incremental',
    preview: '批次成果已归档', replyPreview: '',
  }

  const initial = await rig.remote.call('listDigest', { sessionId })
  assert.deepEqual(initial, { ok: true, sessionId, headSeq: 5, hasOrchestrateSource: true, items: [first, pending, batch] })
  assert.deepEqual(initial, {
    ok: true,
    ...buildSessionDigest(log.list, { sessionId, batches: [batchRow], hasOrchestrateSource: true }),
  })
  assert.equal(initial.items[1].replyPreview, '')

  log.assistant(2, finalReply)
  const refreshed = await rig.remote.call('listDigest', { sessionId, afterSeq: initial.headSeq })
  const updated = { ...pending, replyPreview: finalReply }
  assert.deepEqual(refreshed, { ok: true, sessionId, headSeq: 6, hasOrchestrateSource: true, items: [updated, batch] })
  assert.equal(refreshed.items[0].id, pending.id)
  assert.equal(refreshed.items[0].seq, pending.seq)
  assert.equal(refreshed.items[0].replyPreview, finalReply)

  const detail = await rig.remote.call('getDigestDetail', { sessionId, itemId: 'u:5' })
  assert.deepEqual(detail, {
    ok: true,
    item: { ...updated, sourceText: pendingPrompt, replyText: finalReply, truncated: false },
  })
  const merged = Array.from(client.mergeDigestItems(initial.items, refreshed.items))
  assert.deepEqual(Array.from(merged, (item) => item.id), ['u:2', 'u:5', 'b:batch-incremental'])
  assert.equal(merged.length, 3)
  assert.deepEqual(merged[1], updated)
  assert.deepEqual(merged[2], batch)

  const settled = await rig.remote.call('listDigest', { sessionId, afterSeq: refreshed.headSeq })
  assert.deepEqual(settled, { ok: true, sessionId, headSeq: 6, hasOrchestrateSource: true, items: [batch] })
  assert.deepEqual(rig.bridge.calls.filter((call) => call.stage === 'front-input').map((call) => [call.method, call.input]), [
    ['listDigest', { sessionId }],
    ['listDigest', { sessionId, afterSeq: 5 }],
    ['getDigestDetail', { sessionId, itemId: 'u:5' }],
    ['listDigest', { sessionId, afterSeq: 6 }],
  ])
  assert.deepEqual(sourceCalls.filter(([kind]) => kind === 'readBatchText'), [
    ['readBatchText', sessionId, 'batch-incremental', DIGEST_MAX_DETAIL_CHARS + 1],
  ])
})

test('R5 真实联调：错误 envelope 经前后端 strict 解析后由 mountDigestRemote 抛出原文', async (t) => {
  const sessionId = 'error-session'
  const log = eventLog()
  log.turn(1)
  log.human(1, '错误路径也遵守同一协议。')
  log.assistant(1, '收到。')
  const rig = createRig(t, { events: log.list, sessionId })

  await assert.rejects(rig.remote.call('listDigest', { sessionId: 'missing-session' }), /session log is unavailable/)
  await assert.rejects(rig.remote.call('getDigestDetail', { sessionId: 'missing-session', itemId: 'u:2' }), /session log is unavailable/)
  await assert.rejects(rig.remote.call('getDigestDetail', { sessionId, itemId: 'u:999' }), /digest item not found: u:999/)
  const envelopes = rig.bridge.calls.filter((call) => call.stage === 'backend-service').map((call) => call.envelope)
  assert.deepEqual(envelopes, [
    { ok: false, error: 'session log is unavailable' },
    { ok: false, error: 'session log is unavailable' },
    { ok: false, error: 'digest item not found: u:999' },
  ])
  const parsedCalls = rig.bridge.calls.filter((call) => call.stage === 'parsed')
  assert.equal(parsedCalls.length, 3)
  for (const [index, call] of parsedCalls.entries()) {
    assert.deepEqual(call.backendParsed, envelopes[index])
    assert.deepEqual(call.frontParsed, envelopes[index])
  }

  const invalidList = await rig.host.service.listDigest(null)
  const invalidAfter = await rig.host.service.listDigest({ sessionId, afterSeq: -1 })
  const invalidDetail = await rig.host.service.getDigestDetail({ sessionId })
  assert.deepEqual(invalidList, { ok: false, error: 'input must be an object' })
  assert.deepEqual(invalidAfter, { ok: false, error: 'afterSeq must be a non-negative finite number' })
  assert.deepEqual(invalidDetail, { ok: false, error: 'itemId must be a non-empty string' })
  for (const [method, envelope] of [['listDigest', invalidList], ['listDigest', invalidAfter], ['getDigestDetail', invalidDetail]]) {
    const { front, backend } = descriptorsFor(method)
    assert.deepEqual(backend.result.create().parse(envelope), envelope)
    assert.deepEqual(front.result.create().parse(envelope), envelope)
  }

  const callsBefore = rig.bridge.calls.length
  await assert.rejects(rig.remote.call('listDigest', { sessionId, unexpected: true }), /expected record/)
  await assert.rejects(rig.remote.call('listDigest', { sessionId, afterSeq: -1 }), /non-negative integer/)
  await assert.rejects(rig.remote.call('listDigest', { sessionId: '   ' }), /non-empty string/)
  await assert.rejects(rig.remote.call('getDigestDetail', { sessionId }), /expected record/)
  await assert.rejects(rig.remote.call('getDigestDetail', { sessionId, itemId: '' }), /non-empty string/)
  assert.equal(rig.bridge.calls.length, callsBefore)

  for (const method of ['listDigest', 'getDigestDetail']) {
    const { front, backend } = descriptorsFor(method)
    for (const malformed of [{ ok: false }, { ok: false, error: 42 }, { ok: false, error: null }, { ok: true }, { ok: 'false', error: 'x' }, null, [], 'error']) {
      assert.throws(() => backend.result.create().parse(malformed), `${method} backend must reject ${JSON.stringify(malformed)}`)
      assert.throws(() => front.result.create().parse(malformed), `${method} frontend must reject ${JSON.stringify(malformed)}`)
    }
  }
})

test('R5 回归：严格 package#face 注册表下 session-tools 与 digest 双双注册零冲突，前后端 E2E 正常', async () => {
  const typert = createStrictTypertHost()
  const services = new Map()
  const warnings = []
  const effects = []
  const sessionId = 'coexist-session'
  const log = eventLog()
  log.turn(1)
  log.human(1, '共存时也能读取摘要')
  log.assistant(1, '摘要可用。')
  services.set('sessions', { get(id) { return id === sessionId ? { log: log.list } : undefined } })

  const controller = createSessionTools()
  const sessionToolsRemote = mountSessionToolsRemote(createSharedPluginContext(typert, services, warnings, effects), controller)
  assert.equal(sessionToolsRemote.available, true)
  apply(createSharedPluginContext(typert, services, warnings, effects))
  assert.deepEqual(warnings, [])
  assert.deepEqual(typert.packages(), ['@sshirkit/dsh-orchestrator#host', '@sshirkit/dsh-orchestrator/digest#host'])
  const endpoints = typert.endpoints()
  assert.equal(endpoints.length, 11)
  const sessionEndpoints = createSessionToolsDescriptors().map((descriptor) => `${descriptor.namespace}/${descriptor.method}`).sort()
  assert.deepEqual(endpoints.filter((endpoint) => endpoint.startsWith(`${SESSION_TOOLS_NAMESPACE}/`)), sessionEndpoints)
  assert.deepEqual(endpoints.filter((endpoint) => endpoint.startsWith(`${DIGEST_REMOTE_NAMESPACE}/`)), [
    'orchestratorDigest/getDigestDetail', 'orchestratorDigest/listDigest',
  ])
  const digestKey = `${DIGEST_REMOTE_PACKAGE}#host`
  const digestContribution = typert.contribution(digestKey)
  assert.ok(digestContribution)
  assert.equal(digestContribution.face, 'host')
  assert.deepEqual(digestContribution.invocations.map((descriptor) => descriptor.id), [
    'orchestratorDigest.listDigest', 'orchestratorDigest.getDigestDetail',
  ])
  const digestService = services.get(DIGEST_REMOTE_NAMESPACE)
  const sessionService = services.get(SESSION_TOOLS_NAMESPACE)
  assert.equal(digestService.typertRemote.service, digestService)
  assert.equal(sessionService.typertRemote.service, sessionService)

  const duplicateServices = new Map([['sessions', services.get('sessions')]])
  const duplicateWarnings = []
  apply(createSharedPluginContext(typert, duplicateServices, duplicateWarnings, []))
  await Promise.resolve()
  assert.deepEqual([...duplicateServices.keys()], ['sessions'])
  assert.equal(duplicateWarnings.length, 1)
  assert.match(duplicateWarnings[0], /^orchestrator-digest: Typert Remote mount failed/)
  assert.match(duplicateWarnings[0], /package face "@sshirkit\/dsh-orchestrator\/digest#host" is already registered/)
  assert.deepEqual(typert.packages(), ['@sshirkit/dsh-orchestrator#host', '@sshirkit/dsh-orchestrator/digest#host'])

  const gateway = createStrictClientGateway()
  const sessionMounts = []
  const sessionRemote = client.mountSessionRemote({
    remote: {
      orchestratorSession: {
        async get(id) { return { ok: true, value: await sessionService.get(id) } },
      },
      $mount(contribution) {
        sessionMounts.push(contribution)
        return gateway.$mount(contribution)
      },
    },
  })
  const bridge = createBridge({ registrations: [digestContribution], service: digestService })
  const digestMounts = []
  const digestRemote = client.mountDigestRemote({
    remote: {
      $mount(contribution) {
        digestMounts.push(contribution)
        return gateway.$mount(contribution)
      },
    },
    inject(names, bind) {
      assert.deepEqual(Array.from(names), [`remote:${DIGEST_REMOTE_NAMESPACE}`])
      const orchestratorDigest = {
        listDigest: (input) => bridge.invoke('listDigest', input),
        getDigestDetail: (input) => bridge.invoke('getDigestDetail', input),
      }
      bind({ remote: { [DIGEST_REMOTE_NAMESPACE]: orchestratorDigest }, on() { return () => {} } })
      return { dispose() {} }
    },
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(sessionMounts.map((entry) => entry.package), [SESSION_TOOLS_PACKAGE])
  assert.deepEqual(digestMounts.map((entry) => entry.package), [DIGEST_REMOTE_PACKAGE])
  assert.notEqual(sessionMounts[0].package, digestMounts[0].package)
  assert.deepEqual(gateway.packages(), [SESSION_TOOLS_PACKAGE, DIGEST_REMOTE_PACKAGE])
  assert.deepEqual(gateway.namespaces(), ['orchestratorDigest', 'orchestratorSession'])

  const listed = await digestRemote.call('listDigest', { sessionId })
  assert.equal(listed.ok, true)
  assert.equal(listed.sessionId, sessionId)
  assert.equal(listed.hasOrchestrateSource, false)
  assert.deepEqual(listed.items, [{
    id: 'u:2', kind: 'user', seq: 2, timestampMs: 1002, turn: 1, title: '', subtitle: '',
    preview: '共存时也能读取摘要', replyPreview: '摘要可用。',
  }])
  const detail = await digestRemote.call('getDigestDetail', { sessionId, itemId: 'u:2' })
  assert.deepEqual(detail, {
    ok: true,
    item: {
      id: 'u:2', kind: 'user', seq: 2, timestampMs: 1002, turn: 1, title: '', subtitle: '',
      preview: '共存时也能读取摘要', replyPreview: '摘要可用。',
      sourceText: '共存时也能读取摘要', replyText: '摘要可用。', truncated: false,
    },
  })
  assert.deepEqual(bridge.calls.filter((call) => call.stage === 'parsed').map((call) => call.method), ['listDigest', 'getDigestDetail'])
  for (const call of bridge.calls.filter((entry) => entry.stage === 'parsed')) assert.deepEqual(call.frontParsed, call.backendParsed)
  const sessionState = await sessionRemote.call('get', 'A')
  assert.equal(sessionState.sessionId, 'A')

  await digestRemote.dispose()
  await sessionRemote.dispose()
  await sessionToolsRemote.dispose()
  await effects[0]()
  assert.deepEqual(gateway.packages(), [])
  assert.deepEqual(gateway.namespaces(), [])
  assert.deepEqual(typert.packages(), [])
  assert.equal(typert.endpoints().length, 0)
  assert.deepEqual([...services.keys()], ['sessions'])
  assert.deepEqual(warnings, [])
  await controller.close()
})
