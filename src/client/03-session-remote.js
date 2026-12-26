
// The Web ModuleLoader loads this factory as a script, not as ESM. The shared session
// codecs are inlined above from lib/session-codecs.js; these aliases keep the existing
// Remote names and injection key used by the mount below.
const SESSION_REMOTE_PACKAGE = SESSION_TOOLS_PACKAGE
const SESSION_REMOTE = SESSION_TOOLS_NAMESPACE
const SESSION_REMOTE_INJECT = 'remote:' + SESSION_TOOLS_NAMESPACE

function mountSessionRemote(ctx) {
  const unavailable = () => new Error('Session tools Remote is unavailable')
  let stopped = false
  let service
  let unmount
  let injectFiber
  let injectTimeout
  let closing
  let resolveReady, rejectReady
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const setup = Promise.resolve().then(async () => {
    if (stopped || typeof ctx.remote?.$mount !== 'function') throw unavailable()
    unmount = await ctx.remote.$mount({
      package: SESSION_REMOTE_PACKAGE,
      descriptors: createSessionToolsDescriptors(),
    })
    if (typeof unmount !== 'function') throw new Error('Session tools Remote registration was not confirmed')
    if (stopped) return
    if (typeof ctx.inject !== 'function') {
      service = typeof ctx.get === 'function' ? ctx.get(SESSION_REMOTE_INJECT) : ctx.remote?.[SESSION_REMOTE]
      if (!service) throw unavailable()
      resolveReady()
      return
    }

    injectTimeout = setTimeout(() => {
      rejectReady(new Error('Timed out waiting for Session tools Remote injection'))
    }, 5000)
    injectFiber = ctx.inject([SESSION_REMOTE_INJECT], (scopedCtx) => {
      if (stopped) return
      try {
        const injected = scopedCtx.remote[SESSION_REMOTE]
        if (!injected) throw unavailable()
        scopedCtx.on('dispose', () => {
          if (service === injected) service = undefined
        })
        service = injected
        // Cordis fibers are thenable. Wait for activation after the callback binds the service.
        void activation.then(resolveReady, rejectReady)
      } catch (error) {
        rejectReady(error)
      }
    })
  })
  const activation = setup.then(() => injectFiber)
  void activation.catch(rejectReady)
  void ready.then(() => clearTimeout(injectTimeout), () => dispose().catch(() => {}))

  function dispose() {
    if (closing) return closing
    stopped = true
    service = undefined
    clearTimeout(injectTimeout)
    rejectReady(unavailable())
    // Wait only for setup to acquire the handles. Activation may still be pending.
    closing = setup.catch(() => {}).then(async () => {
      try {
        await injectFiber?.dispose?.()
      } finally {
        if (typeof unmount === 'function') await unmount()
      }
    })
    return closing
  }

  return {
    async call(method, ...args) {
      await ready
      if (typeof service?.[method] !== 'function') throw unavailable()
      const { ok, value, error } = await service[method](...args)
      if (ok !== true) throw error ?? new Error('Session tools Remote call failed')
      if (value?.ok === false) throw value.error
      if (method !== TOOL_CATALOG_METHOD && method !== CLIENT_LOCALE_METHOD && value?.sessionId !== args[0]) {
        throw new Error('Session tools Remote returned a different session')
      }
      return value
    },
    dispose,
  }
}

// Share one request per observed session. Evict on the last unmount, including
// pending timers and listeners, so a late reply cannot reach a different panel.
function liveReader(ctx, load, events) {
  const records = new Map()
  const listen = (record, target, method, event, schedule) => {
    if (typeof target?.[method] !== 'function') return
    try {
      const release = target[method](event, schedule)
      if (typeof release === 'function') record.releases.push(release)
    } catch { /* The host may not expose this event. */ }
  }
  return {
    read: key => records.get(key)?.value,
    invalidate(key) {
      records.get(key)?.schedule()
    },
    subscribe(key, notify) {
      let record = records.get(key)
      if (!record) {
        record = { listeners: new Set(), releases: [] }
        records.set(key, record)
        const refresh = async () => {
          record.timer = undefined
          const token = record.token = {}
          let next
          try {
            const value = await load(key)
            if (value?.ok !== false) next = value
          } catch { /* Read-only enhancements are optional on older hosts. */ }
          if (records.get(key) !== record || record.token !== token) return
          record.value = next
          for (const listener of record.listeners) listener()
        }
        const schedule = () => {
          if (record.timer === undefined) record.timer = setTimeout(refresh, 180)
        }
        record.schedule = schedule
        for (const event of events) {
          listen(record, ctx.remote, '$on', event, schedule)
          listen(record, ctx, 'on', event, schedule)
        }
        if (!events.includes('connection/reset')) {
          listen(record, ctx, 'on', 'connection/reset', schedule)
        }
        void refresh()
      }
      record.listeners.add(notify)
      notify()
      return () => {
        record.listeners.delete(notify)
        if (record.listeners.size) return
        records.delete(key)
        clearTimeout(record.timer)
        for (const release of record.releases) release()
      }
    },
  }
}

function useLiveRead(reader, key) {
  const [, refresh] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    if (key) return reader?.subscribe(key, refresh)
  }, [reader, key])
  return key ? reader?.read(key) : undefined
}
