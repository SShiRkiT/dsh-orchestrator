import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BATCH_RESULTS_DEFAULTS, BATCH_RESULTS_DOMAIN, BATCH_RESULTS_ERROR_CODES, BatchResultsError, createBatchResults,
} from '../lib/batch-results.js'

const SAFE_KEY = /^[a-zA-Z0-9_-]+$/
const clone = (value) => structuredClone(value)
const escapedLength = (text) => JSON.stringify(text).length - 2

/**
 * In-memory stand-in for the host storageDomain service. It follows the public
 * domain contract: open(spec) validates the spec and every stored record, each
 * table exposes synchronous reads plus durable puts/deletes, and close releases
 * the domain name. Values persist in a per-facility document across instances.
 */
function createFakeFacility() {
  const documents = new Map()
  const active = new Set()
  const calls = []
  const specs = []
  let hook = null

  function documentFor(name) {
    if (!documents.has(name)) documents.set(name, { tables: new Map() })
    return documents.get(name)
  }

  function validateSpec(spec) {
    assert.equal(typeof spec, 'object')
    assert.match(spec.name, /^[a-z][a-z0-9_]*$/)
    assert.equal(spec.version, 1)
    assert.equal(spec.layout, 'per-record')
    assert.equal(spec.global, undefined)
    assert.deepEqual(Object.keys(spec.tables).sort(), ['batches', 'chunks', 'stages'])
    for (const table of Object.values(spec.tables)) assert.equal(typeof table.valueSchema.parse, 'function')
  }

  const facility = {
    calls, specs, active, documents,
    setHook(fn) { hook = fn },
    resetHook() { hook = null },
    rawTable(table, name = BATCH_RESULTS_DOMAIN) {
      const document = documents.get(name)
      assert.ok(document, 'domain has no stored document: ' + name)
      return document.tables.get(table)
    },
    async open(spec) {
      if (hook) await hook('open', { spec })
      validateSpec(spec)
      if (active.has(spec.name)) {
        throw Object.assign(new Error('already-open: ' + spec.name), { code: 'already-open' })
      }
      active.add(spec.name)
      specs.push(spec)
      const document = documentFor(spec.name)
      for (const table of Object.keys(spec.tables)) {
        if (!document.tables.has(table)) document.tables.set(table, new Map())
      }
      const loaded = new Map()
      try {
        for (const [table, { valueSchema }] of Object.entries(spec.tables)) {
          const raw = document.tables.get(table)
          const values = new Map()
          for (const [key, value] of raw) {
            assert.match(key, SAFE_KEY)
            let parsed
            try {
              parsed = valueSchema.parse(clone(value))
            } catch (error) {
              throw Object.assign(new Error('invalid-record: ' + spec.name + '/' + table + '/' + key + ': ' + error.message), {
                code: 'invalid-record', cause: error,
              })
            }
            values.set(key, parsed)
          }
          loaded.set(table, values)
        }
      } catch (error) {
        active.delete(spec.name)
        throw error
      }
      let closed = false
      const assertOpen = () => {
        if (closed) throw Object.assign(new Error('domain closed: ' + spec.name), { code: 'closed' })
      }
      const handles = new Map()
      for (const table of Object.keys(spec.tables)) {
        const raw = document.tables.get(table)
        const values = loaded.get(table)
        const handle = {
          get(key) { assertOpen(); return values.get(key) },
          entries() { assertOpen(); return [...values.entries()][Symbol.iterator]() },
          keys() { assertOpen(); return [...values.keys()][Symbol.iterator]() },
          get size() { assertOpen(); return values.size },
          async put(key, value) {
            assertOpen()
            assert.match(key, SAFE_KEY)
            if (hook) await hook('put', { name: spec.name, table, key, value })
            assertOpen()
            const copy = clone(value)
            raw.set(key, copy)
            values.set(key, copy)
            calls.push({ op: 'put', table, key })
          },
          async delete(key) {
            assertOpen()
            assert.match(key, SAFE_KEY)
            if (hook) await hook('delete', { name: spec.name, table, key })
            assertOpen()
            const existed = values.delete(key)
            raw.delete(key)
            calls.push({ op: 'delete', table, key })
            return existed
          },
          async deleteMany(keys) {
            assertOpen()
            for (const key of keys) assert.match(key, SAFE_KEY)
            if (hook) await hook('deleteMany', { name: spec.name, table, keys: [...keys] })
            assertOpen()
            let removed = 0
            for (const key of new Set(keys)) {
              if (values.delete(key)) removed += 1
              raw.delete(key)
            }
            calls.push({ op: 'deleteMany', table, keys: [...keys] })
            return removed
          },
          async update(key, fn) {
            assertOpen()
            if (!values.has(key)) throw Object.assign(new Error('missing-key: ' + key), { code: 'missing-key' })
            const next = fn(values.get(key))
            await handle.put(key, next)
            return next
          },
        }
        handles.set(table, handle)
      }
      calls.push({ op: 'open', name: spec.name })
      return {
        name: spec.name,
        table(name) {
          assertOpen()
          const handle = handles.get(name)
          if (!handle) throw new Error('domain declares no table: ' + name)
          return handle
        },
        async close() {
          if (hook) await hook('close', { name: spec.name })
          if (closed) return
          closed = true
          active.delete(spec.name)
          calls.push({ op: 'close', name: spec.name })
        },
      }
    },
  }
  return facility
}

/** Read one logical view from offset 0 until nextOffset is null and verify page bounds. */
async function readAll(store, query, page = {}) {
  let offset = 0
  const pages = []
  for (;;) {
    const result = await store.read({ ...query, ...page, offset })
    pages.push(result)
    assert.equal(result.offset, offset)
    assert.ok(Number.isSafeInteger(result.limit) && result.limit >= 16)
    assert.ok(result.text.length <= result.limit)
    assert.ok(escapedLength(result.text) <= result.limit)
    assert.ok(result.text.isWellFormed())
    if (result.nextOffset === null) {
      assert.equal(offset + result.text.length, result.totalChars)
      break
    }
    assert.ok(Number.isSafeInteger(result.nextOffset))
    assert.ok(result.nextOffset > offset)
    assert.equal(result.nextOffset, offset + result.text.length)
    assert.ok(result.nextOffset < result.totalChars)
    offset = result.nextOffset
    assert.ok(pages.length < 10000, 'pagination did not converge')
  }
  const text = pages.map((entry) => entry.text).join('')
  assert.equal(text.length, pages.at(-1).totalChars)
  return { text, pages, last: pages.at(-1) }
}

test('内存模式：完整生命周期、文本与结构化结果、失败部分结果和可拼接分页', async () => {
  let clock = 1000
  const store = createBatchResults({ now: () => clock })
  const opening = store.open()
  assert.equal(typeof opening.then, 'function')
  const info = await opening
  assert.deepEqual(info, { persistent: false, domainName: null, batches: 0, interrupted: 0, expired: 0 })
  assert.equal(store.open(), opening)

  const owner = 'root-a'
  const batchId = 'batch-1'
  await assert.rejects(store.read({ owner, batchId }), { code: 'BATCH_NOT_FOUND' })
  const begun = await store.begin({ owner, batchId, itemCount: 2, stageCount: 2, jobId: 'job-1' })
  assert.deepEqual(begun, {
    owner, batchId, jobId: 'job-1', itemCount: 2, stageCount: 2, state: 'running', status: null,
    createdAt: 1000, updatedAt: 1000, finishedAt: null, expiresAt: null,
  })
  await assert.rejects(store.read({ owner, batchId }), (error) =>
    error instanceof BatchResultsError && error.code === 'RESULT_NOT_AVAILABLE' && error.details.state === 'running')

  const output0 = '第一项：你好，世界 🌍\n"quoted" \\ tail'
  const structured = { answer: 42, flags: [true, false, null], nested: { 键: '值', emoji: '🧪🚀' } }
  const failureOutput = { partial: ['已完成一部分'] }
  await store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'child-0-0', agentName: 'agent-1', output: output0 })
  await store.record({ owner, batchId, itemIndex: 0, stageIndex: 1, childId: 'child-0-1', agentName: 'agent-2', output: structured })
  await store.record({
    owner, batchId, itemIndex: 1, stageIndex: 0, childId: 'child-1-0', output: failureOutput,
    error: { message: '模型不可用', code: 'MODEL_UNAVAILABLE' },
  })
  clock = 1100
  await store.record({ owner, batchId, itemIndex: 1, stageIndex: 1, childId: 'child-1-1', error: 'timeout' })

  const stage0 = await readAll(store, { owner, batchId, stageIndex: 0 }, { limit: 24 })
  assert.equal(stage0.last.meta.state, 'running')
  assert.equal(stage0.last.view, 'stage')
  assert.ok(stage0.pages.length > 1)
  const rows0 = JSON.parse(stage0.text)
  assert.equal(rows0.length, 2)
  assert.deepEqual(rows0[0], {
    itemIndex: 0, stageIndex: 0, childId: 'child-0-0', agentName: 'agent-1', output: output0, recordedAt: 1000,
  })
  assert.deepEqual(rows0[1], {
    itemIndex: 1, stageIndex: 0, childId: 'child-1-0', output: failureOutput,
    error: { message: '模型不可用', code: 'MODEL_UNAVAILABLE' }, recordedAt: 1000,
  })

  const singleStage = await store.read({ owner, batchId, itemIndex: 0, stageIndex: 1 })
  assert.equal(singleStage.nextOffset, null)
  assert.equal(singleStage.view, 'stage-item')
  assert.deepEqual(JSON.parse(singleStage.text), {
    itemIndex: 0, stageIndex: 1, childId: 'child-0-1', agentName: 'agent-2', output: structured, recordedAt: 1000,
  })
  const secondStage = await store.read({ owner, batchId, itemIndex: 1, stageIndex: 1 })
  assert.deepEqual(JSON.parse(secondStage.text), {
    itemIndex: 1, stageIndex: 1, childId: 'child-1-1', error: 'timeout', recordedAt: 1100,
  })
  const stage1Only = await store.read({ owner, batchId, stageIndex: 1 })
  assert.equal(JSON.parse(stage1Only.text).length, 2)
  assert.equal(JSON.parse(stage1Only.text)[1].error, 'timeout')

  const finalResult = {
    kind: 'orchestration',
    agentsStarted: 4,
    results: [{ index: 0, output: output0, stopReason: 'completed' }, null],
    errors: [{ index: 1, stage: '校验', message: '超时', extra: { emoji: '⏱️' } }],
    details: {
      worktrees: [{ itemIndex: 0, worktreeId: 'wt-1', branch: 'feat/测试' }],
      isolationFallback: null,
      note: '保留 "引号" 与 \\ 反斜线',
    },
  }
  clock = 1200
  const finished = await store.finish({ owner, batchId, status: 'partial', result: finalResult })
  assert.equal(finished.state, 'finished')
  assert.equal(finished.status, 'partial')
  assert.equal(finished.createdAt, 1000)
  assert.equal(finished.updatedAt, 1200)
  assert.equal(finished.finishedAt, 1200)
  assert.equal(finished.expiresAt, 1200 + BATCH_RESULTS_DEFAULTS.ttlMs)

  const full = await readAll(store, { owner, batchId }, { limit: 23 })
  assert.equal(full.last.view, 'final')
  assert.equal(full.last.meta.state, 'finished')
  assert.equal(full.last.meta.status, 'partial')
  assert.ok(full.pages.length > 1)
  assert.equal(full.text, JSON.stringify(finalResult))
  assert.deepEqual(JSON.parse(full.text), finalResult)

  const item0 = await readAll(store, { owner, batchId, itemIndex: 0 }, { limit: 16 })
  assert.equal(item0.last.view, 'final-item')
  assert.equal(item0.text, JSON.stringify(finalResult.results[0]))
  assert.deepEqual(JSON.parse(item0.text), finalResult.results[0])
  const item1 = await store.read({ owner, batchId, itemIndex: 1 })
  assert.equal(item1.view, 'final-item')
  assert.equal(item1.text, 'null')
  assert.equal(item1.nextOffset, null)
  await assert.rejects(store.read({ owner, batchId, itemIndex: 2 }), (error) =>
    error.code === 'INDEX_OUT_OF_RANGE' && error.details.index === 'itemIndex')

  const whole = await store.read({ owner, batchId })
  assert.equal(whole.nextOffset, null)
  assert.equal(whole.text, full.text)
  assert.equal(whole.limit, BATCH_RESULTS_DEFAULTS.maxPageChars)

  const closing = store.close()
  assert.equal(store.close(), closing)
  await closing
  const closedCalls = [
    () => store.read({ owner, batchId }),
    () => store.begin({ owner, batchId: 'other', itemCount: 1, stageCount: 1 }),
    () => store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'x', output: 'x' }),
    () => store.finish({ owner, batchId, status: 'completed', result: finalResult }),
    () => store.open(),
  ]
  for (const call of closedCalls) await assert.rejects(call(), { code: 'STORE_CLOSED' })
})

test('61396 字符成果：分块有界持久化，重启后分页无损回收，完成项不复跑', async () => {
  const facility = createFakeFacility()
  let clock = 5000
  const options = { facility, now: () => clock }
  const store = createBatchResults(options)
  const info = await store.open()
  assert.deepEqual(info, { persistent: true, domainName: BATCH_RESULTS_DOMAIN, batches: 0, interrupted: 0, expired: 0 })
  assert.notEqual(BATCH_RESULTS_DOMAIN, 'dsh_orchestrator_state')
  const spec = facility.specs[0]
  assert.equal(spec.name, BATCH_RESULTS_DOMAIN)
  assert.equal(spec.version, 1)
  assert.equal(spec.layout, 'per-record')
  assert.deepEqual(Object.keys(spec.tables).sort(), ['batches', 'chunks', 'stages'])
  assert.equal(facility.active.size, 1)

  const owner = 'root-big'
  const batchId = 'batch-61396'
  await store.begin({ owner, batchId, itemCount: 1, stageCount: 1, jobId: 'job-big' })
  const big = '回'.repeat(61396)
  assert.equal(big.length, 61396)
  const structured = { summary: big, meta: { marker: 'BEGIN-61396-END', items: [1, 2, 3] } }
  await store.record({
    owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'child-big', agentName: 'agent-big', output: structured,
  })
  const finalResult = {
    kind: 'orchestration', agentsStarted: 1,
    results: [{ index: 0, output: structured, stopReason: 'completed' }],
    errors: [], details: { note: '61396 字符回收', worktrees: [] },
  }
  clock = 5100
  await store.finish({ owner, batchId, status: 'completed', result: finalResult })

  const raw = facility.documents.get(BATCH_RESULTS_DOMAIN).tables
  for (const table of ['batches', 'stages', 'chunks']) {
    const rows = raw.get(table)
    assert.ok(rows.size > 0, table + ' should hold records')
    for (const [key, value] of rows) {
      assert.match(key, SAFE_KEY)
      assert.ok(JSON.stringify(value).length <= BATCH_RESULTS_DEFAULTS.maxRecordChars,
        table + '/' + key + ' exceeds maxRecordChars: ' + JSON.stringify(value).length)
    }
  }
  const chunkRows = [...raw.get('chunks').values()]
  assert.ok(chunkRows.length > 4)
  const metaRows = [...raw.get('batches').values()]
  assert.equal(metaRows.length, 1)
  assert.ok(JSON.stringify(metaRows[0]).length < 1024, 'batch metadata stays lightweight')
  assert.equal(JSON.stringify(metaRows[0]).includes('回回回'), false, 'metadata must not embed the output payload')

  const stage = await readAll(store, { owner, batchId, stageIndex: 0 }, { limit: 4096 })
  assert.ok(stage.pages.length > 10)
  const parsedStage = JSON.parse(stage.text)
  assert.deepEqual(parsedStage, [{
    itemIndex: 0, stageIndex: 0, childId: 'child-big', agentName: 'agent-big', output: structured, recordedAt: 5000,
  }])
  assert.equal(parsedStage[0].output.summary.length, 61396)
  assert.equal(parsedStage[0].output.summary, big)

  const full = await readAll(store, { owner, batchId }, { limit: 4096 })
  assert.deepEqual(JSON.parse(full.text), finalResult)
  assert.equal(JSON.parse(full.text).results[0].output.summary.length, 61396)
  const item = await readAll(store, { owner, batchId, itemIndex: 0 }, { limit: 2048 })
  assert.deepEqual(JSON.parse(item.text), finalResult.results[0])

  await store.close()
  assert.equal(facility.active.size, 0)
  clock = 5200
  const reopened = createBatchResults(options)
  const info2 = await reopened.open()
  assert.deepEqual(info2, { persistent: true, domainName: BATCH_RESULTS_DOMAIN, batches: 1, interrupted: 0, expired: 0 })
  const again = await readAll(reopened, { owner, batchId }, { limit: 4096 })
  assert.equal(again.text, full.text)
  assert.equal(JSON.parse(again.text).results[0].output.summary, big)
  const stageAgain = await readAll(reopened, { owner, batchId, stageIndex: 0 }, { limit: 4096 })
  assert.equal(stageAgain.last.nextOffset, null)
  assert.equal(stageAgain.text, stage.text)
  assert.equal(JSON.parse(stageAgain.text).length, 1)
  assert.equal(JSON.parse(stageAgain.text)[0].output.summary.length, 61396)
  assert.equal(stageAgain.last.meta.state, 'finished')
  assert.equal(stageAgain.last.meta.status, 'completed')
  assert.equal(stageAgain.last.meta.finishedAt, 5100)
  assert.equal(stageAgain.last.meta.expiresAt, 5100 + BATCH_RESULTS_DEFAULTS.ttlMs)
  await assert.rejects(
    reopened.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'again', output: 'again' }),
    { code: 'BATCH_FINISHED' })
  await assert.rejects(reopened.finish({ owner, batchId, status: 'completed', result: finalResult }), { code: 'BATCH_FINISHED' })
  await reopened.close()
  assert.equal(facility.active.size, 0)
  assert.equal(facility.calls.filter((entry) => entry.op === 'close').length, 2)
})

test('转义后长度仍受限：引号、反斜线、控制字符、代理对与孤立代理均无损', async () => {
  const facility = createFakeFacility()
  const store = createBatchResults({
    facility, now: () => 200, maxRecordChars: 512, maxPageChars: 64, maxResultChars: 20000,
  })
  await store.open()
  const owner = 'root-escape'
  const batchId = 'batch-escape'
  await store.begin({ owner, batchId, itemCount: 1, stageCount: 1 })
  const tricky = '"\\\n\t\r\u0000\u0001\u001f\u007f/😀🧪中文\ud800"'
  const output = Array.from({ length: 80 }, () => tricky).join('')
  const childId = 'child-"\\-😀'
  await store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId, output })
  const finalResult = {
    kind: 'orchestration',
    results: [{ index: 0, output, stopReason: 'completed' }],
    errors: [],
    details: { text: '引号"反斜线\\换行\n😀\ud800' },
  }
  await store.finish({ owner, batchId, status: 'completed', result: finalResult })

  const raw = facility.documents.get(BATCH_RESULTS_DOMAIN).tables
  for (const table of ['batches', 'stages', 'chunks']) {
    for (const [key, value] of raw.get(table)) {
      assert.ok(JSON.stringify(value).length <= 512, table + '/' + key + ' exceeds 512 after serialization')
    }
  }
  const chunks = [...raw.get('chunks').values()]
  assert.ok(chunks.length > 10)
  assert.ok(chunks.some((chunk) => chunk.text.includes('\\')), 'chunks carry escaped JSON text')

  const stage = await readAll(store, { owner, batchId, stageIndex: 0 }, { limit: 64 })
  assert.ok(stage.pages.length > 10)
  const parsedStage = JSON.parse(stage.text)
  assert.equal(parsedStage.length, 1)
  assert.equal(parsedStage[0].output, output)
  assert.equal(parsedStage[0].childId, childId)
  assert.equal(parsedStage[0].recordedAt, 200)

  const full = await readAll(store, { owner, batchId }, { limit: 64 })
  assert.ok(full.pages.length > 10)
  assert.deepEqual(JSON.parse(full.text), finalResult)
  for (const page of full.pages) {
    assert.ok(page.text.length <= 64)
    assert.ok(escapedLength(page.text) <= 64)
    assert.ok(page.text.isWellFormed())
    assert.equal(page.limit, 64)
  }

  const clamped = await store.read({ owner, batchId, limit: 100000 })
  assert.equal(clamped.limit, 64)
  assert.ok(clamped.text.length <= 64)
  assert.ok(escapedLength(clamped.text) <= 64)
  assert.equal((await store.read({ owner, batchId })).limit, 64)
  await assert.rejects(store.read({ owner, batchId, limit: 15 }), { code: 'INVALID_ARGUMENT' })
  await store.close()
})

test('重启：保留完成项，把运行中批次标为 interrupted，保留已完成阶段且不复跑', async () => {
  const facility = createFakeFacility()
  let clock = 1000
  const options = { facility, now: () => clock, ttlMs: 2000 }
  const first = createBatchResults(options)
  await first.open()
  const owner = 'root-restart'
  await first.begin({ owner, batchId: 'done', itemCount: 1, stageCount: 1 })
  await first.record({ owner, batchId: 'done', itemIndex: 0, stageIndex: 0, childId: 'c-done', output: 'finished-output' })
  const doneResult = { results: [{ index: 0, output: 'finished-output', stopReason: 'completed' }], errors: [], details: { tag: 'done' } }
  await first.finish({ owner, batchId: 'done', status: 'completed', result: doneResult })
  await first.begin({ owner, batchId: 'live', itemCount: 2, stageCount: 2, jobId: 'job-live' })
  await first.record({ owner, batchId: 'live', itemIndex: 0, stageIndex: 0, childId: 'c-0-0', output: '阶段0完成' })
  await first.record({ owner, batchId: 'live', itemIndex: 1, stageIndex: 0, childId: 'c-1-0', error: '阶段0失败' })
  clock = 2000
  await first.close()
  assert.equal(facility.active.size, 0)

  const second = createBatchResults(options)
  const info = await second.open()
  assert.deepEqual(info, { persistent: true, domainName: BATCH_RESULTS_DOMAIN, batches: 2, interrupted: 1, expired: 0 })

  const done = await readAll(second, { owner, batchId: 'done' })
  assert.deepEqual(JSON.parse(done.text), doneResult)
  assert.equal(done.last.meta.state, 'finished')
  assert.equal(done.last.meta.finishedAt, 1000)

  const stage0 = await second.read({ owner, batchId: 'live', stageIndex: 0 })
  assert.equal(stage0.nextOffset, null)
  assert.equal(stage0.meta.state, 'interrupted')
  assert.equal(stage0.meta.updatedAt, 2000)
  assert.equal(stage0.meta.expiresAt, 4000)
  assert.equal(stage0.meta.status, null)
  assert.equal(stage0.meta.finishedAt, null)
  const rows = JSON.parse(stage0.text)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((row) => row.childId), ['c-0-0', 'c-1-0'])
  assert.equal(rows[1].error, '阶段0失败')
  await assert.rejects(second.read({ owner, batchId: 'live', stageIndex: 1 }), { code: 'RECORD_NOT_FOUND' })

  await assert.rejects(second.read({ owner, batchId: 'live' }), (error) =>
    error instanceof BatchResultsError && error.code === 'RESULT_NOT_AVAILABLE' && error.details.state === 'interrupted')
  await assert.rejects(second.read({ owner, batchId: 'live', itemIndex: 0 }), { code: 'RESULT_NOT_AVAILABLE' })
  await assert.rejects(
    second.record({ owner, batchId: 'live', itemIndex: 0, stageIndex: 1, childId: 'new', output: '不应写入' }),
    { code: 'BATCH_INTERRUPTED' })
  await assert.rejects(
    second.record({ owner, batchId: 'live', itemIndex: 0, stageIndex: 0, childId: 'new', output: '覆盖' }),
    { code: 'BATCH_INTERRUPTED' })
  await assert.rejects(
    second.finish({ owner, batchId: 'live', status: 'completed', result: { results: [], errors: [] } }),
    { code: 'BATCH_INTERRUPTED' })
  await assert.rejects(second.begin({ owner, batchId: 'live', itemCount: 2, stageCount: 2 }), (error) =>
    error.code === 'BATCH_EXISTS' && error.details.state === 'interrupted')
  assert.equal((await second.read({ owner, batchId: 'live', stageIndex: 0 })).text, stage0.text)
  await second.close()

  clock = 2100
  const third = createBatchResults(options)
  const info3 = await third.open()
  assert.equal(info3.interrupted, 0)
  assert.equal(info3.batches, 2)
  const still = await third.read({ owner, batchId: 'live', stageIndex: 0 })
  assert.equal(still.meta.state, 'interrupted')
  assert.equal(still.text, stage0.text)
  await third.close()
})

test('跨 owner 严格隔离：同名批次互不可见，越权读写不生效，Unicode 身份可用', async () => {
  const facility = createFakeFacility()
  const store = createBatchResults({ facility, now: () => 300 })
  await store.open()
  const batchId = 'shared-batch'
  await store.begin({ owner: 'root-a', batchId, itemCount: 1, stageCount: 1 })
  await store.begin({ owner: 'root-b', batchId, itemCount: 2, stageCount: 1 })
  await store.record({ owner: 'root-a', batchId, itemIndex: 0, stageIndex: 0, childId: 'a-child', output: 'A 的秘密' })
  await store.record({ owner: 'root-b', batchId, itemIndex: 0, stageIndex: 0, childId: 'b-child', output: 'B 的数据' })
  await store.record({ owner: 'root-b', batchId, itemIndex: 1, stageIndex: 0, childId: 'b-child-2', output: 'B2' })
  const resultA = { results: [{ index: 0, output: 'A 的秘密', stopReason: 'completed' }], errors: [], details: { owner: 'a' } }
  const resultB = {
    results: [{ index: 0, output: 'B 的数据', stopReason: 'completed' }, { index: 1, output: 'B2', stopReason: 'completed' }],
    errors: [], details: { owner: 'b' },
  }
  await store.finish({ owner: 'root-a', batchId, status: 'completed', result: resultA })
  await store.finish({ owner: 'root-b', batchId, status: 'completed', result: resultB })
  const a = await store.read({ owner: 'root-a', batchId })
  const b = await store.read({ owner: 'root-b', batchId })
  assert.deepEqual(JSON.parse(a.text), resultA)
  assert.deepEqual(JSON.parse(b.text), resultB)
  assert.equal(a.meta.owner, 'root-a')
  assert.equal(b.meta.owner, 'root-b')
  assert.equal(a.text.includes('B 的数据'), false)
  assert.equal(b.text.includes('A 的秘密'), false)
  const stageA = await store.read({ owner: 'root-a', batchId, stageIndex: 0 })
  assert.equal(JSON.parse(stageA.text).length, 1)
  assert.equal(JSON.parse(stageA.text)[0].childId, 'a-child')
  const stageB = await store.read({ owner: 'root-b', batchId, stageIndex: 0 })
  assert.equal(JSON.parse(stageB.text).length, 2)

  await store.begin({ owner: 'root-a', batchId: 'only-a', itemCount: 1, stageCount: 1 })
  await store.record({ owner: 'root-a', batchId: 'only-a', itemIndex: 0, stageIndex: 0, childId: 'only-child', output: '只属于 A' })
  const intrusions = [
    () => store.read({ owner: 'root-b', batchId: 'only-a' }),
    () => store.read({ owner: 'root-b', batchId: 'only-a', stageIndex: 0 }),
    () => store.read({ owner: 'root-b', batchId: 'only-a', itemIndex: 0, stageIndex: 0 }),
    () => store.record({ owner: 'root-b', batchId: 'only-a', itemIndex: 0, stageIndex: 0, childId: 'intruder', output: '越权' }),
    () => store.finish({ owner: 'root-b', batchId: 'only-a', status: 'completed', result: { results: [], errors: [] } }),
  ]
  for (const call of intrusions) await assert.rejects(call(), { code: 'BATCH_NOT_FOUND' })
  const onlyA = await store.read({ owner: 'root-a', batchId: 'only-a', stageIndex: 0 })
  assert.equal(onlyA.meta.state, 'running')
  assert.equal(JSON.parse(onlyA.text).length, 1)
  assert.equal(JSON.parse(onlyA.text)[0].childId, 'only-child')
  assert.equal(JSON.parse(onlyA.text)[0].output, '只属于 A')

  // 不同 owner 可以独立使用同一个 batchId，不会互相覆盖或串联。
  await store.begin({ owner: 'root-b', batchId: 'only-a', itemCount: 1, stageCount: 1 })
  await store.record({ owner: 'root-b', batchId: 'only-a', itemIndex: 0, stageIndex: 0, childId: 'b-own', output: 'B 自己的批次' })
  const ownB = await store.read({ owner: 'root-b', batchId: 'only-a', stageIndex: 0 })
  assert.equal(JSON.parse(ownB.text)[0].output, 'B 自己的批次')
  const stillA = await store.read({ owner: 'root-a', batchId: 'only-a', stageIndex: 0 })
  assert.equal(JSON.parse(stillA.text)[0].output, '只属于 A')

  const unicodeOwner = '根/🧪'
  const unicodeBatch = '批次-一'
  await store.begin({ owner: unicodeOwner, batchId: unicodeBatch, itemCount: 1, stageCount: 1 })
  await store.record({ owner: unicodeOwner, batchId: unicodeBatch, itemIndex: 0, stageIndex: 0, childId: '子-1', output: '隔离🔒' })
  await store.finish({ owner: unicodeOwner, batchId: unicodeBatch, status: 'completed', result: { results: [{ index: 0, output: '隔离🔒', stopReason: 'completed' }], errors: [] } })
  const unicodeRead = await store.read({ owner: unicodeOwner, batchId: unicodeBatch })
  assert.equal(unicodeRead.meta.owner, unicodeOwner)
  assert.equal(JSON.parse(unicodeRead.text).results[0].output, '隔离🔒')
  await assert.rejects(store.read({ owner: '根', batchId: unicodeBatch }), { code: 'BATCH_NOT_FOUND' })
  await store.close()
})

test('TTL：到期显式 BATCH_EXPIRED 并回收载荷，同身份可重新开始，容量压力下清理墓碑', async () => {
  const facility = createFakeFacility()
  let clock = 1000
  const store = createBatchResults({ facility, now: () => clock, ttlMs: 100, maxBatches: 1 })
  await store.open()
  const owner = 'root-ttl'
  await store.begin({ owner, batchId: 'b1', itemCount: 1, stageCount: 1 })
  await store.record({ owner, batchId: 'b1', itemIndex: 0, stageIndex: 0, childId: 'c1', output: '过期前' })
  const firstResult = { results: [{ index: 0, output: '过期前', stopReason: 'completed' }], errors: [], details: {} }
  await store.finish({ owner, batchId: 'b1', status: 'completed', result: firstResult })
  assert.ok(facility.rawTable('chunks').size > 0)
  assert.equal(facility.rawTable('stages').size, 1)

  clock = 1099
  const before = await store.read({ owner, batchId: 'b1' })
  assert.equal(before.meta.state, 'finished')
  assert.equal(before.meta.expiresAt, 1100)
  assert.deepEqual(JSON.parse(before.text), firstResult)

  clock = 1100
  await assert.rejects(store.read({ owner, batchId: 'b1' }), (error) => error.code === 'BATCH_EXPIRED' && error.details.expiresAt === 1100)
  assert.equal(facility.rawTable('chunks').size, 0)
  assert.equal(facility.rawTable('stages').size, 0)
  const tombstones = [...facility.rawTable('batches').values()]
  assert.equal(tombstones.length, 1)
  assert.equal(tombstones[0].state, 'expired')
  assert.equal(tombstones[0].result, null)
  assert.equal(tombstones[0].owner, owner)
  await assert.rejects(store.read({ owner, batchId: 'b1', stageIndex: 0 }), { code: 'BATCH_EXPIRED' })
  await assert.rejects(store.record({ owner, batchId: 'b1', itemIndex: 0, stageIndex: 0, childId: 'c', output: 'x' }), { code: 'BATCH_EXPIRED' })
  await assert.rejects(store.finish({ owner, batchId: 'b1', status: 'completed', result: { results: [], errors: [] } }), { code: 'BATCH_EXPIRED' })

  await store.begin({ owner, batchId: 'b1', itemCount: 1, stageCount: 1 })
  await assert.rejects(store.read({ owner, batchId: 'b1', stageIndex: 0 }), { code: 'RECORD_NOT_FOUND' })
  await store.record({ owner, batchId: 'b1', itemIndex: 0, stageIndex: 0, childId: 'c2', output: '新一轮' })
  const fresh = await store.read({ owner, batchId: 'b1', stageIndex: 0 })
  assert.equal(JSON.parse(fresh.text)[0].output, '新一轮')
  assert.equal(fresh.meta.state, 'running')
  assert.equal(fresh.meta.createdAt, 1100)
  await store.finish({ owner, batchId: 'b1', status: 'completed', result: { results: [{ index: 0, output: '新一轮', stopReason: 'completed' }], errors: [] } })
  await assert.rejects(store.begin({ owner, batchId: 'b2', itemCount: 1, stageCount: 1 }), (error) =>
    error.code === 'LIMIT_EXCEEDED' && error.details.limit === 'maxBatches')

  clock = 1200
  const b2 = await store.begin({ owner, batchId: 'b2', itemCount: 1, stageCount: 1 })
  assert.equal(b2.state, 'running')
  await assert.rejects(store.read({ owner, batchId: 'b1' }), { code: 'BATCH_NOT_FOUND' })
  assert.equal(facility.rawTable('chunks').size, 0)
  assert.equal(facility.rawTable('stages').size, 0)
  const rows = [...facility.rawTable('batches').values()]
  assert.equal(rows.length, 1)
  assert.equal(rows[0].batchId, 'b2')
  await store.close()

  // 运行中的批次不受 TTL 影响；重启转 interrupted 后才开始计时。
  const runningFacility = createFakeFacility()
  let runningClock = 5000
  const runningStore = createBatchResults({ facility: runningFacility, now: () => runningClock, ttlMs: 100 })
  await runningStore.open()
  await runningStore.begin({ owner: 'root-run', batchId: 'long', itemCount: 1, stageCount: 1 })
  await runningStore.record({ owner: 'root-run', batchId: 'long', itemIndex: 0, stageIndex: 0, childId: 'c', output: '还在运行' })
  runningClock = 99999
  const running = await runningStore.read({ owner: 'root-run', batchId: 'long', stageIndex: 0 })
  assert.equal(running.meta.state, 'running')
  assert.equal(running.meta.expiresAt, null)
  await runningStore.close()
})

test('上限显式拒绝：条目/阶段数量、单结果、批次累计、元数据记录与批次数，不截断也不丢已写数据', async () => {
  const facility = createFakeFacility()
  const store = createBatchResults({
    facility, now: () => 700, maxItems: 2, maxStages: 2, maxResultChars: 600, maxBatchChars: 500,
    maxRecordChars: 1024, maxBatches: 2, ttlMs: 1000, maxPageChars: 128,
  })
  await store.open()
  const owner = 'root-limits'

  await assert.rejects(store.begin({ owner: 'o'.repeat(1200), batchId: 'too-long', itemCount: 1, stageCount: 1 }), (error) =>
    error.code === 'LIMIT_EXCEEDED' && error.details.limit === 'maxRecordChars')
  assert.equal(facility.rawTable('batches').size, 0)

  for (const counts of [{ itemCount: 0, stageCount: 1 }, { itemCount: 1, stageCount: 0 }, { itemCount: 1.5, stageCount: 1 }, { itemCount: 1, stageCount: '1' }]) {
    await assert.rejects(store.begin({ owner, batchId: 'bad', ...counts }), { code: 'INVALID_ARGUMENT' })
  }
  await assert.rejects(store.begin({ owner, batchId: 'bad', itemCount: 3, stageCount: 1 }), (error) =>
    error.code === 'LIMIT_EXCEEDED' && error.details.limit === 'maxItems')
  await assert.rejects(store.begin({ owner, batchId: 'bad', itemCount: 1, stageCount: 3 }), (error) =>
    error.code === 'LIMIT_EXCEEDED' && error.details.limit === 'maxStages')
  assert.equal(facility.rawTable('batches').size, 0)

  await store.begin({ owner, batchId: 'b1', itemCount: 2, stageCount: 2 })
  await assert.rejects(store.record({ owner, batchId: 'b1', itemIndex: 2, stageIndex: 0, childId: 'c', output: 'x' }), (error) =>
    error.code === 'INDEX_OUT_OF_RANGE' && error.details.index === 'itemIndex')
  await assert.rejects(store.record({ owner, batchId: 'b1', itemIndex: 0, stageIndex: 2, childId: 'c', output: 'x' }), (error) =>
    error.code === 'INDEX_OUT_OF_RANGE' && error.details.index === 'stageIndex')
  await assert.rejects(store.record({ owner, batchId: 'b1', itemIndex: -1, stageIndex: 0, childId: 'c', output: 'x' }), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(store.read({ owner, batchId: 'b1', stageIndex: 0, offset: -1 }), { code: 'INVALID_ARGUMENT' })
  assert.equal(facility.rawTable('stages').size, 0)
  assert.equal(facility.rawTable('chunks').size, 0)

  await assert.rejects(store.record({ owner, batchId: 'b1', itemIndex: 0, stageIndex: 0, childId: 'c-big', output: 'x'.repeat(600) }), (error) =>
    error.code === 'RESULT_TOO_LARGE' && error.details.limit === 'maxResultChars' && error.details.max === 600)
  assert.equal(facility.rawTable('stages').size, 0)
  assert.equal(facility.rawTable('chunks').size, 0)

  const first = await store.record({ owner, batchId: 'b1', itemIndex: 0, stageIndex: 0, childId: 'c0', output: '第一段' })
  assert.equal(first.state, 'running')
  const firstRow = JSON.parse((await store.read({ owner, batchId: 'b1', stageIndex: 0 })).text)[0]
  const firstDoc = JSON.stringify(firstRow)
  const chunksAfterFirst = facility.rawTable('chunks').size
  const secondOutput = 'y'.repeat(450)
  assert.ok(JSON.stringify({ itemIndex: 0, stageIndex: 1, childId: 'c-second', output: secondOutput, recordedAt: 700 }).length <= 600)
  assert.ok(firstDoc.length + JSON.stringify({ itemIndex: 0, stageIndex: 1, childId: 'c-second', output: secondOutput, recordedAt: 700 }).length > 500)
  await assert.rejects(
    store.record({ owner, batchId: 'b1', itemIndex: 0, stageIndex: 1, childId: 'c-second', output: secondOutput }),
    (error) => error.code === 'LIMIT_EXCEEDED' && error.details.limit === 'maxBatchChars')
  assert.equal(facility.rawTable('chunks').size, chunksAfterFirst)
  assert.equal(facility.rawTable('stages').size, 1)
  const retained = await store.read({ owner, batchId: 'b1', stageIndex: 0 })
  assert.equal(JSON.parse(retained.text).length, 1)
  assert.equal(JSON.parse(retained.text)[0].output, '第一段')

  const tooBigResult = { results: [{ index: 0, output: 'z'.repeat(550), stopReason: 'completed' }], errors: [], details: {} }
  assert.ok(JSON.stringify(tooBigResult).length > 600)
  await assert.rejects(store.finish({ owner, batchId: 'b1', status: 'completed', result: tooBigResult }), (error) =>
    error.code === 'RESULT_TOO_LARGE' && error.details.limit === 'maxResultChars')
  assert.equal((await store.read({ owner, batchId: 'b1', stageIndex: 0 })).meta.state, 'running')

  const overBatch = { results: [{ index: 0, output: 'done', stopReason: 'completed' }], errors: [], details: { note: 'n'.repeat(380) } }
  const overDoc = JSON.stringify(overBatch)
  assert.ok(overDoc.length <= 600)
  assert.ok(overDoc.length + firstDoc.length > 500)
  await assert.rejects(store.finish({ owner, batchId: 'b1', status: 'completed', result: overBatch }), (error) =>
    error.code === 'LIMIT_EXCEEDED' && error.details.limit === 'maxBatchChars')
  assert.equal((await store.read({ owner, batchId: 'b1', stageIndex: 0 })).meta.state, 'running')
  await assert.rejects(store.read({ owner, batchId: 'b1' }), { code: 'RESULT_NOT_AVAILABLE' })

  const small = { results: [{ index: 0, output: 'done', stopReason: 'completed' }], errors: [], details: {} }
  const finished = await store.finish({ owner, batchId: 'b1', status: 'completed', result: small })
  assert.equal(finished.state, 'finished')
  assert.deepEqual(JSON.parse((await store.read({ owner, batchId: 'b1' })).text), small)

  const b2 = await store.begin({ owner, batchId: 'b2', itemCount: 1, stageCount: 1 })
  assert.equal(b2.state, 'running')
  await assert.rejects(store.begin({ owner, batchId: 'b3', itemCount: 1, stageCount: 1 }), (error) =>
    error.code === 'LIMIT_EXCEEDED' && error.details.limit === 'maxBatches')
  assert.deepEqual(JSON.parse((await store.read({ owner, batchId: 'b1' })).text), small)
  assert.equal((await store.read({ owner, batchId: 'b2', stageIndex: 0 }).catch((error) => error)).code, 'RECORD_NOT_FOUND')
  await store.close()
})

test('配置与导出：默认值、冻结常量、非法配置显式抛 TypeError', async () => {
  assert.equal(Object.isFrozen(BATCH_RESULTS_DEFAULTS), true)
  assert.equal(Object.isFrozen(BATCH_RESULTS_ERROR_CODES), true)
  assert.equal(BATCH_RESULTS_DEFAULTS.ttlMs, 7 * 24 * 60 * 60 * 1000)
  assert.equal(BATCH_RESULTS_DEFAULTS.maxItems, 64)
  assert.equal(BATCH_RESULTS_DEFAULTS.maxStages, 8)
  assert.equal(BATCH_RESULTS_DEFAULTS.maxBatches, 128)
  assert.equal(BATCH_RESULTS_DEFAULTS.maxRecordChars, 16384)
  assert.equal(BATCH_RESULTS_DEFAULTS.maxPageChars, 16000)
  assert.equal(BATCH_RESULTS_ERROR_CODES.STORAGE_FAILURE, 'STORAGE_FAILURE')
  assert.equal(typeof createBatchResults, 'function')
  assert.throws(() => createBatchResults({ facility: {} }), TypeError)
  assert.throws(() => createBatchResults({ maxPageChars: 15 }), TypeError)
  assert.throws(() => createBatchResults({ maxRecordChars: 511 }), TypeError)
  assert.throws(() => createBatchResults({ maxResultChars: 0 }), TypeError)
  assert.throws(() => createBatchResults({ maxBatchChars: 0 }), TypeError)
  assert.throws(() => createBatchResults({ maxBatches: 0 }), TypeError)
  assert.throws(() => createBatchResults({ maxItems: 0 }), TypeError)
  assert.throws(() => createBatchResults({ ttlMs: -1 }), TypeError)
  assert.throws(() => createBatchResults({ ttlMs: 1.5 }), TypeError)
  assert.throws(() => createBatchResults({ domainName: 'dsh_orchestrator_state' }), TypeError)
  assert.throws(() => createBatchResults({ domainName: 'Bad-Name' }), TypeError)
  assert.throws(() => createBatchResults({ now: 123 }), TypeError)
  assert.throws(() => createBatchResults(null), TypeError)
  const memory = createBatchResults()
  await memory.open()
  await memory.close()
})

test('生命周期与边界：未打开/关闭后、非法参数、缺失、重复、终态和偏移越界均显式报错', async () => {
  let clock = 400
  const store = createBatchResults({ now: () => clock })
  const owner = 'root-edge'
  const batchId = 'b-edge'
  await assert.rejects(store.begin({ owner, batchId, itemCount: 1, stageCount: 1 }), { code: 'STORE_NOT_OPEN' })
  await assert.rejects(store.read({ owner, batchId }), { code: 'STORE_NOT_OPEN' })
  await assert.rejects(store.finish({ owner, batchId, status: 'completed', result: { results: [], errors: [] } }), { code: 'STORE_NOT_OPEN' })
  await assert.rejects(store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'c', output: 'x' }), { code: 'STORE_NOT_OPEN' })
  await store.open()

  const invalidCalls = [
    () => store.begin(),
    () => store.begin(null),
    () => store.begin({ owner: '', batchId, itemCount: 1, stageCount: 1 }),
    () => store.begin({ owner, batchId: '', itemCount: 1, stageCount: 1 }),
    () => store.begin({ owner, batchId, itemCount: 1, stageCount: 1, jobId: '' }),
    () => store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: '', output: 'x' }),
    () => store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'c', output: () => {} }),
    () => store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'c', output: Number.NaN }),
    () => store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'c', error: { bad: new Date() } }),
    () => store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'c', output: undefined, error: undefined, agentName: 7 }),
    () => store.finish({ owner, batchId, status: '', result: { results: [], errors: [] } }),
    () => store.finish({ owner, batchId, status: 'completed', result: null }),
    () => store.finish({ owner, batchId, status: 'completed', result: { results: {}, errors: [] } }),
    () => store.finish({ owner, batchId, status: 'completed', result: { results: [], errors: null } }),
    () => store.finish({ owner, batchId, status: 'completed', result: { results: [], errors: [], bad: undefined } }),
    () => store.read({ owner, batchId, offset: -1 }),
    () => store.read({ owner, batchId, offset: 1.5 }),
    () => store.read({ owner, batchId, limit: 0 }),
    () => store.read({ owner, batchId, limit: 15 }),
    () => store.read({ owner, batchId, limit: 1.5 }),
    () => store.read({ owner, batchId, itemIndex: 1.5 }),
    () => store.read({ owner, batchId, stageIndex: '0' }),
    () => store.read(null),
  ]
  for (const call of invalidCalls) {
    await assert.rejects(call(), (error) => error instanceof BatchResultsError && error.code === 'INVALID_ARGUMENT')
  }
  for (const call of [
    () => store.read({ owner, batchId }),
    () => store.read({ owner, batchId, stageIndex: 0 }),
    () => store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'c', output: 'x' }),
    () => store.finish({ owner, batchId, status: 'completed', result: { results: [], errors: [] } }),
  ]) await assert.rejects(call(), { code: 'BATCH_NOT_FOUND' })

  await store.begin({ owner, batchId, itemCount: 2, stageCount: 2 })
  await assert.rejects(store.begin({ owner, batchId, itemCount: 1, stageCount: 1 }), { code: 'BATCH_EXISTS' })
  const recorded = await store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'c0', output: 'first' })
  assert.equal(recorded.state, 'running')
  await assert.rejects(store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'c-again', output: 'second' }), { code: 'DUPLICATE_RECORD' })
  const unchanged = JSON.parse((await store.read({ owner, batchId, itemIndex: 0, stageIndex: 0 })).text)
  assert.equal(unchanged.output, 'first')
  assert.equal(unchanged.childId, 'c0')
  await assert.rejects(store.read({ owner, batchId, stageIndex: 1 }), { code: 'RECORD_NOT_FOUND' })
  assert.equal(JSON.parse((await store.read({ owner, batchId, stageIndex: 0 })).text).length, 1)

  await assert.rejects(store.finish({ owner, batchId, status: 'completed', result: { results: [null, null, null], errors: [] } }), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(store.read({ owner, batchId }), (error) => error.code === 'RESULT_NOT_AVAILABLE' && error.details.state === 'running')
  const partial = { results: [{ index: 0, output: 'first', stopReason: 'completed' }], errors: [{ index: 1, stage: 's', message: 'failed' }] }
  const finished = await store.finish({ owner, batchId, status: 'partial', result: partial })
  assert.equal(finished.state, 'finished')
  await assert.rejects(store.finish({ owner, batchId, status: 'completed', result: partial }), { code: 'BATCH_FINISHED' })
  await assert.rejects(store.record({ owner, batchId, itemIndex: 1, stageIndex: 0, childId: 'late', output: 'late' }), { code: 'BATCH_FINISHED' })
  await assert.rejects(store.read({ owner, batchId, itemIndex: 1 }), { code: 'RECORD_NOT_FOUND' })
  assert.deepEqual(JSON.parse((await store.read({ owner, batchId, itemIndex: 0 })).text), partial.results[0])

  const full = await store.read({ owner, batchId })
  const total = full.totalChars
  const atEnd = await store.read({ owner, batchId, offset: total })
  assert.equal(atEnd.text, '')
  assert.equal(atEnd.nextOffset, null)
  assert.equal(atEnd.totalChars, total)
  await assert.rejects(store.read({ owner, batchId, offset: total + 1 }), { code: 'OFFSET_OUT_OF_RANGE' })
  const mid = Math.floor(total / 2)
  const suffix = await store.read({ owner, batchId, offset: mid, limit: 16 })
  assert.ok(suffix.text.length > 0)
  assert.equal(suffix.text, full.text.slice(mid, mid + suffix.text.length))
  assert.equal(suffix.nextOffset, mid + suffix.text.length < total ? mid + suffix.text.length : null)
  await store.close()
})

test('存储失败显式报错：打开失败不降级，块/清单/提交写入失败可回滚并重试成功', async () => {
  const offline = {
    async open() { throw new Error('backend offline') },
  }
  const failedOpen = createBatchResults({ facility: offline })
  await assert.rejects(failedOpen.open(), (error) =>
    error instanceof BatchResultsError && error.code === 'STORAGE_FAILURE' && error.cause?.message === 'backend offline')
  await failedOpen.close()

  const facility = createFakeFacility()
  let failure = null
  facility.setHook((op, info) => {
    if (failure !== null && failure(op, info)) {
      throw Object.assign(new Error('simulated disk failure'), { code: 'EIO' })
    }
  })
  const store = createBatchResults({ facility, now: () => 900 })
  await store.open()
  const owner = 'root-fail'
  const batchId = 'b-fail'
  await store.begin({ owner, batchId, itemCount: 1, stageCount: 2 })
  const bigOutput = 'A'.repeat(3000)

  failure = (op, info) => op === 'put' && info.table === 'chunks'
  await assert.rejects(store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'c0', output: bigOutput }), (error) =>
    error instanceof BatchResultsError && error.code === 'STORAGE_FAILURE' && error.cause?.message === 'simulated disk failure')
  assert.equal(facility.rawTable('stages').size, 0)
  assert.equal(facility.rawTable('chunks').size, 0)
  await assert.rejects(store.read({ owner, batchId, stageIndex: 0 }), { code: 'RECORD_NOT_FOUND' })

  failure = (op, info) => op === 'put' && info.table === 'stages'
  await assert.rejects(store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'c0', output: bigOutput }), { code: 'STORAGE_FAILURE' })
  assert.equal(facility.rawTable('stages').size, 0)
  assert.equal(facility.rawTable('chunks').size, 0)
  await assert.rejects(store.read({ owner, batchId, stageIndex: 0 }), { code: 'RECORD_NOT_FOUND' })

  failure = null
  await store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'c0', output: bigOutput })
  const okStage = await store.read({ owner, batchId, stageIndex: 0 })
  assert.equal(JSON.parse(okStage.text)[0].output.length, 3000)
  const chunksAfterStage = facility.rawTable('chunks').size
  assert.ok(chunksAfterStage > 0)

  const finalResult = { results: [{ index: 0, output: 'B'.repeat(3000), stopReason: 'completed' }], errors: [], details: {} }
  failure = (op, info) => op === 'put' && info.table === 'batches'
  await assert.rejects(store.finish({ owner, batchId, status: 'completed', result: finalResult }), { code: 'STORAGE_FAILURE' })
  assert.equal(facility.rawTable('chunks').size, chunksAfterStage)
  assert.equal(facility.rawTable('stages').size, 1)
  await assert.rejects(store.read({ owner, batchId }), (error) =>
    error.code === 'RESULT_NOT_AVAILABLE' && error.details.state === 'running')

  failure = null
  await store.finish({ owner, batchId, status: 'completed', result: finalResult })
  assert.deepEqual(JSON.parse((await store.read({ owner, batchId })).text), finalResult)
  await store.close()
  assert.equal(facility.active.size, 0)
})

test('损坏与缺失显式报错：缺块、篡改块仍阻断读取；打开跳过坏元数据并保留正常批次', async () => {
  const facility = createFakeFacility()
  const options = { facility, now: () => 1000 }
  const store = createBatchResults(options)
  await store.open()
  const owner = 'root-corrupt'
  const batchId = 'b-corrupt'
  await store.begin({ owner, batchId, itemCount: 1, stageCount: 1 })
  await store.record({ owner, batchId, itemIndex: 0, stageIndex: 0, childId: 'c0', output: 'X'.repeat(20000) })
  const result = { results: [{ index: 0, output: 'Y'.repeat(20000), stopReason: 'completed' }], errors: [], details: {} }
  await store.finish({ owner, batchId, status: 'completed', result })
  await store.close()

  const chunkTable = facility.rawTable('chunks')
  const stageChunkKey = [...chunkTable.keys()].find((key) => key.includes('_s0_0_'))
  assert.ok(stageChunkKey)
  chunkTable.delete(stageChunkKey)
  const reopened = createBatchResults(options)
  await reopened.open()
  await assert.rejects(reopened.read({ owner, batchId, stageIndex: 0 }), (error) =>
    error.code === 'CORRUPT_DATA' && error.details.reason === 'missing-chunk')
  const final = await readAll(reopened, { owner, batchId })
  assert.equal(JSON.parse(final.text).results[0].output.length, 20000)
  await reopened.close()

  const finalChunkKey = [...chunkTable.keys()].find((key) => key.includes('_f_'))
  assert.ok(finalChunkKey)
  const tampered = structuredClone(chunkTable.get(finalChunkKey))
  tampered.text = tampered.text.slice(0, -1) + '!'
  chunkTable.set(finalChunkKey, tampered)
  const third = createBatchResults(options)
  await third.open()
  await assert.rejects(third.read({ owner, batchId }), (error) =>
    error.code === 'CORRUPT_DATA' && (error.details.reason === 'digest-mismatch' || error.details.reason === 'length-mismatch'))
  await third.close()

  const tolerantFacility = createFakeFacility()
  const warnings = []
  const logger = { warn: (message) => warnings.push(message) }
  const seed = createBatchResults({ facility: tolerantFacility, now: () => 1 })
  await seed.open()
  const goodOwner = 'root-meta'
  await seed.begin({ owner: goodOwner, batchId: 'b-good', itemCount: 1, stageCount: 1 })
  await seed.record({ owner: goodOwner, batchId: 'b-good', itemIndex: 0, stageIndex: 0, childId: 'good-child', output: '正常阶段' })
  const goodResult = { results: [{ index: 0, output: '正常结果', stopReason: 'completed' }], errors: [], details: {} }
  await seed.finish({ owner: goodOwner, batchId: 'b-good', status: 'completed', result: goodResult })
  await seed.begin({ owner: 'root-meta', batchId: 'b-meta', itemCount: 1, stageCount: 1 })
  await seed.close()

  const metaRows = tolerantFacility.rawTable('batches')
  const badEntry = [...metaRows].find(([, value]) => value.batchId === 'b-meta')
  assert.ok(badEntry)
  metaRows.set(badEntry[0], { ...badEntry[1], itemCount: 0 })
  const broken = createBatchResults({ facility: tolerantFacility, now: () => 2, logger })
  const info = await broken.open()
  assert.equal(info.persistent, true)
  assert.equal(info.batches, 1)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /batch results/)
  assert.match(warnings[0], /batch metadata/)
  assert.match(warnings[0], /b_/)
  await assert.rejects(broken.read({ owner: 'root-meta', batchId: 'b-meta' }), (error) =>
    error instanceof BatchResultsError && error.code === 'CORRUPT_DATA')
  assert.deepEqual(JSON.parse((await broken.read({ owner: goodOwner, batchId: 'b-good' })).text), goodResult)
  assert.equal(JSON.parse((await broken.read({ owner: goodOwner, batchId: 'b-good', stageIndex: 0 })).text)[0].output, '正常阶段')
  await broken.begin({ owner: 'root-after', batchId: 'b-after', itemCount: 1, stageCount: 1 })
  await broken.record({ owner: 'root-after', batchId: 'b-after', itemIndex: 0, stageIndex: 0, childId: 'after-child', output: '新建正常' })
  assert.equal(JSON.parse((await broken.read({ owner: 'root-after', batchId: 'b-after', stageIndex: 0 })).text)[0].output, '新建正常')
  assert.equal(metaRows.get(badEntry[0]).itemCount, 0, 'corrupt metadata stays on disk for inspection')
  await broken.close()
  assert.equal(tolerantFacility.active.size, 0)
})

test('启动跳过损坏的阶段清单：告警并回收其孤儿块，正常批次与其他阶段仍可读写', async () => {
  const warnings = []
  const logger = { warn: (message) => warnings.push(message) }
  const facility = createFakeFacility()
  const seed = createBatchResults({ facility, now: () => 10 })
  await seed.open()
  await seed.begin({ owner: 'root-good', batchId: 'b-good', itemCount: 1, stageCount: 1 })
  await seed.record({ owner: 'root-good', batchId: 'b-good', itemIndex: 0, stageIndex: 0, childId: 'good-child', output: '正常阶段' })
  const goodResult = { results: [{ index: 0, output: '正常结果', stopReason: 'completed' }], errors: [], details: {} }
  await seed.finish({ owner: 'root-good', batchId: 'b-good', status: 'completed', result: goodResult })
  await seed.begin({ owner: 'root-bad', batchId: 'b-bad', itemCount: 1, stageCount: 2 })
  await seed.record({ owner: 'root-bad', batchId: 'b-bad', itemIndex: 0, stageIndex: 0, childId: 'bad-child', output: '损坏阶段' })
  await seed.record({ owner: 'root-bad', batchId: 'b-bad', itemIndex: 0, stageIndex: 1, childId: 'kept-child', output: '保留阶段' })
  await seed.close()

  const batchRows = facility.rawTable('batches')
  const stageRows = facility.rawTable('stages')
  const chunkRows = facility.rawTable('chunks')
  const badMetaKey = [...batchRows].find(([, value]) => value.batchId === 'b-bad')[0]
  const badHash = badMetaKey.slice(2)
  const corruptStageKey = 's_' + badHash + '_0_0'
  const keptStageKey = 's_' + badHash + '_0_1'
  assert.ok(stageRows.has(corruptStageKey))
  assert.ok(stageRows.has(keptStageKey))
  const orphanChunks = [...chunkRows.keys()].filter((key) => key.startsWith('c_' + badHash + '_s0_0_'))
  const keptChunks = [...chunkRows.keys()].filter((key) => key.startsWith('c_' + badHash + '_s0_1_'))
  assert.ok(orphanChunks.length > 0)
  assert.ok(keptChunks.length > 0)
  stageRows.set(corruptStageKey, { ...stageRows.get(corruptStageKey), blob: null })

  const reopened = createBatchResults({ facility, now: () => 20, logger })
  const info = await reopened.open()
  assert.equal(info.persistent, true)
  assert.equal(info.batches, 2)
  assert.equal(info.interrupted, 1)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /batch results/)
  assert.match(warnings[0], /stage manifest/)
  assert.ok(warnings[0].includes(corruptStageKey))
  for (const key of orphanChunks) assert.equal(chunkRows.has(key), false)
  for (const key of keptChunks) assert.equal(chunkRows.has(key), true)
  assert.equal(stageRows.has(corruptStageKey), true, 'corrupt manifest stays on disk for inspection')

  await assert.rejects(reopened.read({ owner: 'root-bad', batchId: 'b-bad', itemIndex: 0, stageIndex: 0 }), (error) =>
    error instanceof BatchResultsError && error.code === 'CORRUPT_DATA')
  assert.equal(JSON.parse((await reopened.read({ owner: 'root-bad', batchId: 'b-bad', itemIndex: 0, stageIndex: 1 })).text).output, '保留阶段')
  assert.deepEqual(JSON.parse((await reopened.read({ owner: 'root-good', batchId: 'b-good' })).text), goodResult)
  assert.equal(JSON.parse((await reopened.read({ owner: 'root-good', batchId: 'b-good', stageIndex: 0 })).text)[0].output, '正常阶段')
  await reopened.begin({ owner: 'root-after', batchId: 'b-after', itemCount: 1, stageCount: 1 })
  await reopened.record({ owner: 'root-after', batchId: 'b-after', itemIndex: 0, stageIndex: 0, childId: 'after-child', output: '新批次正常' })
  assert.equal(JSON.parse((await reopened.read({ owner: 'root-after', batchId: 'b-after', stageIndex: 0 })).text)[0].output, '新批次正常')
  await reopened.close()
  assert.equal(facility.active.size, 0)
})

test('启动跳过键不匹配的批次元数据与阶段清单：告警后继续，其他有效批次不受影响', async () => {
  const warnings = []
  const logger = { warn: (message) => warnings.push(message) }
  const facility = createFakeFacility()
  const seed = createBatchResults({ facility, now: () => 100 })
  await seed.open()
  await seed.begin({ owner: 'root-keep', batchId: 'b-keep', itemCount: 1, stageCount: 1 })
  await seed.record({ owner: 'root-keep', batchId: 'b-keep', itemIndex: 0, stageIndex: 0, childId: 'keep-child', output: '保留输出' })
  const keepResult = { results: [{ index: 0, output: '保留结果', stopReason: 'completed' }], errors: [], details: {} }
  await seed.finish({ owner: 'root-keep', batchId: 'b-keep', status: 'completed', result: keepResult })
  await seed.begin({ owner: 'root-moved', batchId: 'b-moved', itemCount: 1, stageCount: 1 })
  await seed.record({ owner: 'root-moved', batchId: 'b-moved', itemIndex: 0, stageIndex: 0, childId: 'moved-child', output: '被移走的元数据' })
  await seed.begin({ owner: 'root-staged', batchId: 'b-staged', itemCount: 1, stageCount: 1 })
  await seed.record({ owner: 'root-staged', batchId: 'b-staged', itemIndex: 0, stageIndex: 0, childId: 'staged-child', output: '被移走的清单' })
  await seed.close()

  const batchRows = facility.rawTable('batches')
  const stageRows = facility.rawTable('stages')
  const movedMetaKey = [...batchRows].find(([, value]) => value.batchId === 'b-moved')[0]
  const stagedMetaKey = [...batchRows].find(([, value]) => value.batchId === 'b-staged')[0]
  const wrongMetaKey = 'b_' + 'A'.repeat(43)
  assert.equal(batchRows.has(wrongMetaKey), false)
  batchRows.set(wrongMetaKey, batchRows.get(movedMetaKey))
  batchRows.delete(movedMetaKey)
  const stagedHash = stagedMetaKey.slice(2)
  const wrongStageKey = 's_' + stagedHash + '_1_0'
  stageRows.set(wrongStageKey, stageRows.get('s_' + stagedHash + '_0_0'))
  stageRows.delete('s_' + stagedHash + '_0_0')

  const reopened = createBatchResults({ facility, now: () => 200, logger })
  const info = await reopened.open()
  assert.equal(info.persistent, true)
  assert.equal(info.batches, 2)
  assert.equal(info.interrupted, 1)
  assert.equal(warnings.length, 2)
  assert.ok(warnings.some((message) => /batch metadata/.test(message) && /key does not match/.test(message)))
  assert.ok(warnings.some((message) => /stage manifest/.test(message) && /key does not match/.test(message)))
  assert.equal(batchRows.has(wrongMetaKey), true)
  assert.equal(stageRows.has(wrongStageKey), true)
  assert.deepEqual(JSON.parse((await reopened.read({ owner: 'root-keep', batchId: 'b-keep' })).text), keepResult)
  assert.equal(JSON.parse((await reopened.read({ owner: 'root-keep', batchId: 'b-keep', stageIndex: 0 })).text)[0].output, '保留输出')
  await reopened.begin({ owner: 'root-after', batchId: 'b-after', itemCount: 1, stageCount: 1 })
  await reopened.record({ owner: 'root-after', batchId: 'b-after', itemIndex: 0, stageIndex: 0, childId: 'after-child', output: '新批次正常' })
  assert.equal(JSON.parse((await reopened.read({ owner: 'root-after', batchId: 'b-after', stageIndex: 0 })).text)[0].output, '新批次正常')
  await reopened.close()
})

test('回滚失败只记录警告并留下可回收孤儿块，重开时 GC 回收且不误伤有效批次', async () => {
  const warnings = []
  const logger = { warn: (message) => warnings.push(message) }
  const facility = createFakeFacility()
  let sabotage = true
  facility.setHook((op, info) => {
    if (!sabotage) return
    if (op === 'put' && info.table === 'stages') throw new Error('manifest write failed')
    if (op === 'deleteMany' && info.table === 'chunks') throw new Error('rollback delete failed')
  })
  const store = createBatchResults({ facility, now: () => 50, logger })
  await store.open()
  const owner = 'root-orphan'
  await store.begin({ owner, batchId: 'b-orphan', itemCount: 1, stageCount: 1 })
  await assert.rejects(
    store.record({ owner, batchId: 'b-orphan', itemIndex: 0, stageIndex: 0, childId: 'c0', output: 'Z'.repeat(2000) }),
    (error) => error.code === 'STORAGE_FAILURE' && error.cause?.message === 'manifest write failed')
  assert.equal(facility.rawTable('stages').size, 0)
  assert.equal(facility.rawTable('chunks').size, 1)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /batch results/)
  assert.match(warnings[0], /roll back/i)
  sabotage = false
  facility.resetHook()
  await store.close()

  const reopened = createBatchResults({ facility, now: () => 60, logger })
  const info = await reopened.open()
  assert.equal(info.persistent, true)
  assert.equal(info.interrupted, 1)
  assert.equal(facility.rawTable('chunks').size, 0)
  await reopened.begin({ owner, batchId: 'b-after', itemCount: 1, stageCount: 1 })
  await reopened.record({ owner, batchId: 'b-after', itemIndex: 0, stageIndex: 0, childId: 'c1', output: '正常写入' })
  const healthy = await reopened.read({ owner, batchId: 'b-after', stageIndex: 0 })
  assert.equal(JSON.parse(healthy.text)[0].output, '正常写入')
  await reopened.close()
})

test('写入串行：并发 begin 只成功一次，并发 record 全部落盘，调用顺序决定 record 与 finish 的先后', async () => {
  const facility = createFakeFacility()
  const store = createBatchResults({ facility, now: () => 10 })
  await store.open()
  const owner = 'root-concurrent'
  const batchId = 'b-concurrent'
  const starts = await Promise.allSettled([
    store.begin({ owner, batchId, itemCount: 2, stageCount: 2 }),
    store.begin({ owner, batchId, itemCount: 2, stageCount: 2 }),
  ])
  assert.equal(starts.filter((entry) => entry.status === 'fulfilled').length, 1)
  const rejected = starts.find((entry) => entry.status === 'rejected')
  assert.equal(rejected.reason.code, 'BATCH_EXISTS')
  assert.equal(facility.calls.filter((entry) => entry.op === 'put' && entry.table === 'batches').length, 1)

  const writes = [0, 1].flatMap((item) => [0, 1].map((stage) =>
    store.record({ owner, batchId, itemIndex: item, stageIndex: stage, childId: 'c-' + item + '-' + stage, output: { item, stage } })))
  const settled = await Promise.all(writes)
  assert.equal(settled.length, 4)
  for (const meta of settled) assert.equal(meta.state, 'running')
  for (const stage of [0, 1]) {
    const page = await store.read({ owner, batchId, stageIndex: stage })
    const rows = JSON.parse(page.text)
    assert.deepEqual(rows.map((row) => row.childId), ['c-0-' + stage, 'c-1-' + stage])
    assert.deepEqual(rows.map((row) => row.output), [{ item: 0, stage }, { item: 1, stage }])
  }

  const ordered = 'b-order'
  await store.begin({ owner, batchId: ordered, itemCount: 1, stageCount: 2 })
  const recordPromise = store.record({ owner, batchId: ordered, itemIndex: 0, stageIndex: 0, childId: 'c-order', output: 'before finish' })
  const finishPromise = store.finish({ owner, batchId: ordered, status: 'completed', result: { results: [{ index: 0, output: 'before finish', stopReason: 'completed' }], errors: [] } })
  const [recorded, finished] = await Promise.all([recordPromise, finishPromise])
  assert.equal(recorded.state, 'running')
  assert.equal(finished.state, 'finished')
  assert.equal(JSON.parse((await store.read({ owner, batchId: ordered, stageIndex: 0 })).text)[0].output, 'before finish')
  const late = store.record({ owner, batchId: ordered, itemIndex: 0, stageIndex: 1, childId: 'late', output: 'late' })
  await assert.rejects(late, { code: 'BATCH_FINISHED' })

  await store.finish({
    owner, batchId, status: 'completed',
    result: { results: [{ index: 0, output: { item: 0, stage: 0 }, stopReason: 'completed' }, { index: 1, output: { item: 1, stage: 1 }, stopReason: 'completed' }], errors: [] },
  })
  const full = await store.read({ owner, batchId })
  assert.equal(JSON.parse(full.text).results.length, 2)
  await store.close()
})
