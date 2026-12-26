const DIGEST_NAMESPACE = 'orchestratorDigest'
const DIGEST_KIND = 'orchestrator-digest'
const DIGEST_ID = `${PACKAGE_NAME}/digest-sidebar`
const DIGEST_REMOTE_PACKAGE = `${PACKAGE_NAME}/digest`
const DIGEST_FILE_ADDRESS_PREFIX = 'dsh-resource://file/'
const DIGEST_KINDS = ['user', 'delegate', 'orchestrate']
const DIGEST_REMOTE_DESCRIPTORS = [digestDescriptor('listDigest', 'List'), digestDescriptor('getDigestDetail', 'Detail')]

function digestString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${name} must be a non-empty string`)
  return value
}
function digestInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative integer`)
  return value
}
function digestRecord(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    throw new TypeError(`expected record with fields ${keys.join(', ')}`)
  }
}
function parseDigestItem(item) {
  digestString(item?.id, 'id')
  digestInteger(item.seq, 'seq')
  if (item.turn != null) digestInteger(item.turn, 'turn')
  if (!DIGEST_KINDS.includes(item.kind) || (item.timestampMs != null && !Number.isFinite(item.timestampMs)) ||
      !['title', 'subtitle', 'preview', 'replyPreview'].every(key => typeof item[key] === 'string')) {
    throw new TypeError('Invalid digest item')
  }
}

/** Build a strict direct method descriptor with one JSON request object. @returns {object} */
function digestDescriptor(method, type) {
  const codec = (suffix, parse) => ({ mode: 'strict', typeSymbol: `OrchestratorDigest${type}${suffix}`, create: () => ({ parse }) })
  const detail = type === 'Detail'
  const input = codec('Input', value => {
    digestString(value?.sessionId, 'sessionId')
    const keys = detail ? ['sessionId', 'itemId'] : value.afterSeq === undefined ? ['sessionId'] : ['sessionId', 'afterSeq']
    digestRecord(value, keys)
    if (detail) digestString(value.itemId, 'itemId')
    if (!detail && value.afterSeq !== undefined) digestInteger(value.afterSeq, 'afterSeq')
    return value
  })
  const result = codec('Result', value => {
    if (value?.ok === false && typeof value.error === 'string') return value
    if (value?.ok !== true) throw new TypeError('Invalid digest result')
    if (detail) {
      parseDigestItem(value.item)
      if (typeof value.item.sourceText !== 'string' || typeof value.item.replyText !== 'string') throw new TypeError('Invalid digest detail')
    } else {
      digestString(value.sessionId, 'sessionId')
      digestInteger(value.headSeq, 'headSeq')
      if (typeof value.hasOrchestrateSource !== 'boolean' || !Array.isArray(value.items)) throw new TypeError('Invalid digest index')
      value.items.forEach(parseDigestItem)
    }
    return value
  })
  return { id: `${DIGEST_NAMESPACE}.${method}`, service: DIGEST_NAMESPACE, namespace: DIGEST_NAMESPACE, method,
    invocation: { kind: 'direct' }, parameters: [{ name: 'input', wire: 'input', source: 'json', codec: input }], result }
}

/** Mount and observe the independent digest Remote. @returns {object} */
function mountDigestRemote(ctx) {
  let stopped = false, service, unmount, injectFiber, closing, resolveReady, rejectReady, injectTimeout
  const unavailable = () => new Error('Digest Remote is unavailable')
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const setup = Promise.resolve().then(async () => {
    if (stopped || typeof ctx.remote?.$mount !== 'function') throw unavailable()
    unmount = await ctx.remote.$mount({ package: DIGEST_REMOTE_PACKAGE, descriptors: DIGEST_REMOTE_DESCRIPTORS })
    if (typeof unmount !== 'function') throw unavailable()
    if (stopped) return
    const serviceKey = `remote:${DIGEST_NAMESPACE}`
    if (typeof ctx.inject !== 'function') {
      service = typeof ctx.get === 'function' ? ctx.get(serviceKey) : ctx.remote?.[DIGEST_NAMESPACE]
      if (!service) throw unavailable()
      resolveReady()
      return
    }
    injectTimeout = setTimeout(() => rejectReady(unavailable()), 5000)
    injectFiber = ctx.inject([serviceKey], scoped => {
      if (stopped) return
      try {
        const injected = scoped.remote[DIGEST_NAMESPACE]
        if (!injected) throw unavailable()
        scoped.on('dispose', () => { if (service === injected) service = undefined })
        service = injected
        void activation.then(resolveReady, rejectReady)
      } catch (error) { rejectReady(error) }
    })
  })
  const activation = setup.then(() => injectFiber)
  void activation.catch(rejectReady)
  void ready.then(() => clearTimeout(injectTimeout), () => dispose().catch(() => {}))
  async function dispose() {
    if (closing) return closing
    stopped = true
    service = undefined
    clearTimeout(injectTimeout)
    rejectReady(unavailable())
    closing = setup.catch(() => {}).then(async () => {
      try { await injectFiber?.dispose?.() } finally { if (typeof unmount === 'function') await unmount() }
    })
    return closing
  }
  return {
    async call(method, input) {
      await ready
      if (typeof service?.[method] !== 'function') throw unavailable()
      const response = await service[method](input)
      if (response?.ok !== true) throw response?.error ?? new Error('Digest Remote call failed')
      if (response.value?.ok === false) throw new Error(response.value.error)
      const value = response.value
      const matches = method === 'listDigest' ? value.sessionId === input.sessionId : value.item?.id === input.itemId
      if (!matches) throw new Error('Digest Remote returned a different response')
      return value
    },
    dispose,
  }
}

/** Register the tab implementation and close open tabs before unregistering. @returns {Function} */
function registerDigestTabs(ctx, scope, call) {
  const { sidebarRightTabs, sidebarRight } = scope
  const t = ctx.locale.bind?.(NS) ?? (key => en[key])
  const title = () => t('digest.title')
  const unregister = sidebarRightTabs.register({ id: DIGEST_ID, kind: DIGEST_KIND, title, priority: 'extension', keepMounted: true,
    guide: [{ id: DIGEST_KIND, kind: DIGEST_KIND, order: 60, title, description: () => t('digest.description') }] })
  const releases = [
    ['sidebar.right.pane.tab', DigestSidebarBody],
    ['sidebar.right.pane.tab.title', DigestSidebarTitle],
  ].map(([name, component]) => ctx.slots.inject(name, () => ctx.slots.register({
    name, key: DIGEST_ID, locale: NS, inject: sessionId => ({
      sessionId, call,
      openFile: (path, options) => openDigestFile(ctx, sidebarRight, sessionId, path, options),
    }),
  }, component)))
  return () => {
    const tabs = sidebarRight.openTabs
    for (const tab of [...(tabs?.getSnapshot?.() ?? tabs ?? [])]) {
      if (tab.kind === DIGEST_KIND) sidebarRight.closeIn(tab.sessionId, tab.tabId)
    }
    unregister()
    for (const release of releases) release()
  }
}
function isWindowsPath(value) {
  return /^[A-Za-z]:[/\\]/.test(value) || value.startsWith('\\\\')
}
function resolveDigestPath(cwd, filePath) {
  if (filePath.startsWith('/') || isWindowsPath(filePath)) return filePath
  if (!cwd) return filePath
  const separator = isWindowsPath(cwd) && cwd.includes('\\') ? '\\' : '/'
  return `${cwd.replace(/[/\\]+$/, '')}${separator}${filePath.replace(/^(?:\.?[/\\])+/, '')}`
}
function encodeAddressSegment(segment) {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}
/** Build a DSH session file resource URI matching @deepseek-ai/dsh-util-workspace-path. @returns {string} */
function digestFileAddress(sessionId, cwd, filePath) {
  const resolved = resolveDigestPath(cwd, filePath)
  const normalized = resolved.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  const encodedPath = normalized.split('/').map(encodeAddressSegment).join('/')
  return `${DIGEST_FILE_ADDRESS_PREFIX}session/${encodeAddressSegment(sessionId)}/${encodedPath}`
}
function openDigestFile(ctx, sidebarRight, sessionId, path, options) {
  const session = ctx.sessions?.binding?.(sessionId)?.session
  if (!session || typeof sidebarRight?.openResource !== 'function') return
  const address = digestFileAddress(sessionId, session.workingDirectory?.(), path)
  if (options?.line === undefined) sidebarRight.openResource(address)
  else sidebarRight.openResource(address, { params: { line: options.line } })
}

/** Follow component enable changes and publish its optional settings action. @returns {object | undefined} */
function mountDigestSidebar(ctx) {
  if (typeof ctx.inject !== 'function') return undefined
  const listeners = new Set()
  let open, cleanup, fiber
  const publish = value => { open = value; for (const listener of listeners) listener() }
  const connect = scope => {
    const remote = mountDigestRemote(ctx)
    let release, disposed = false, version = 0
    const disable = () => {
      release?.()
      release = undefined
      publish(undefined)
    }
    const syncEnabled = async () => {
      const current = ++version
      let manager
      try { manager = ctx.get?.('remote:pluginManager') ?? ctx.remote?.pluginManager } catch { manager = undefined }
      let enabled = true
      if (typeof manager?.listPlugins === 'function') {
        try {
          const response = await manager.listPlugins()
          if (response?.ok === false) return
          const rows = response?.value ?? response
          if (Array.isArray(rows)) enabled = rows.find(row => row.moduleName === `${PACKAGE_NAME}/digest`)?.enabled !== false
        } catch { return }
      }
      if (disposed || current !== version) return
      if (!enabled) return disable()
      if (release) return
      release = registerDigestTabs(ctx, scope, remote.call)
      if (scope.sidebarRight.openTab) publish(() => scope.sidebarRight.openTab(DIGEST_KIND))
    }
    const changed = ctx.remote?.$on?.('plugin-manager/changed', syncEnabled)
    const reset = ctx.on?.('connection/reset', syncEnabled)
    const dispose = () => {
      if (disposed) return
      disposed = true; disable(); changed?.(); reset?.()
      return remote.dispose()
    }
    cleanup = dispose
    scope.on?.('dispose', dispose)
    void syncEnabled()
  }
  try { fiber = ctx.inject(['sidebarRightTabs', 'sidebarRight'], connect) } catch { return undefined }
  ctx.effect(() => async () => { await cleanup?.(); await fiber?.dispose?.() }, 'orchestrator: digest sidebar')
  return {
    read: () => open,
    subscribe(_key, notify) { listeners.add(notify); notify(); return () => listeners.delete(notify) },
  }
}

/** Merge new rows and revised previews by stable id. @returns {object[]} */
function mergeDigestItems(items, incoming) {
  if (!incoming.length) return items
  const merged = new Map(items.map(item => [item.id, item]))
  for (const item of incoming) merged.set(item.id, item)
  return [...merged.values()]
}
/** Search all visible text and calculate counts for each kind. @returns {object} */
function filterDigestItems(items, query, kind, newest) {
  const term = query.trim().toLowerCase()
  const counts = { all: 0, user: 0, delegate: 0, orchestrate: 0 }, visible = []
  for (const item of items) {
    if (!DIGEST_KINDS.includes(item.kind)) continue
    if (term && ![item.title, item.subtitle, item.childId, item.batchId, item.preview, item.replyPreview].some(value => value?.toLowerCase().includes(term))) continue
    counts.all++; counts[item.kind]++
    if (kind === 'all' || kind === item.kind) visible.push(item)
  }
  visible.sort((a, b) => newest ? b.seq - a.seq : a.seq - b.seq)
  return { visible, counts }
}
function groupDigestItems(items) {
  const groups = []
  const turns = new Map()
  for (const item of items) {
    if (item.kind === 'orchestrate' || item.turn == null) {
      groups.push({ id: item.id, kind: 'single', items: [item] })
      continue
    }
    let group = turns.get(item.turn)
    if (!group) {
      group = {
        id: `turn:${item.turn}`, kind: 'turn', turn: item.turn,
        userItems: [], delegates: [], entries: [], replyPreview: '', timestampMs: item.timestampMs,
      }
      turns.set(item.turn, group)
      groups.push(group)
    }
    group.entries.push(item)
    if (item.kind === 'user') group.userItems.push(item)
    if (item.kind === 'delegate') group.delegates.push(item)
    if (item.timestampMs != null && (group.timestampMs == null || item.timestampMs > group.timestampMs)) {
      group.timestampMs = item.timestampMs
    }
  }
  for (const group of turns.values()) {
    group.entries.sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id))
    group.userItems.sort((a, b) => a.seq - b.seq)
    group.delegates.sort((a, b) => a.seq - b.seq)
    const lastPrompt = group.userItems.at(-1)
    const latestReplyEntry = group.entries.reduce((latest, item) => (
      item.replyPreview ? item : latest
    ), undefined)
    group.replyItem = lastPrompt?.replyPreview ? lastPrompt : latestReplyEntry
    group.replyPreview = group.replyItem?.replyPreview ?? ''
  }
  return groups
}
/** Map each turn to the user-prompt turn anchoring its task chain. @returns {Map<number, number>} */
function buildDigestChainAnchors(items) {
  const userTurns = new Set()
  const allTurns = new Set()
  for (const item of items) {
    if (item.kind === 'orchestrate' || item.turn == null) continue
    allTurns.add(item.turn)
    if (item.kind === 'user') userTurns.add(item.turn)
  }
  const anchors = new Map()
  let activeAnchor = null
  for (const turn of [...allTurns].sort((a, b) => a - b)) {
    if (userTurns.has(turn)) activeAnchor = turn
    anchors.set(turn, activeAnchor ?? turn)
  }
  return anchors
}
/** Merge a user prompt turn with its follow-up subagent-main turns into one chronological task chain. @returns {object[]} */
function groupDigestChains(items, { allItems = items, newest = true } = {}) {
  const baseGroups = groupDigestItems(items)
  const anchors = buildDigestChainAnchors(allItems)
  const chains = new Map()
  const blocks = []
  for (const group of baseGroups) {
    if (group.kind !== 'turn') {
      const seq = group.items[0]?.seq ?? 0
      blocks.push({ ...group, minSeq: seq, maxSeq: seq })
      continue
    }
    const anchor = anchors.get(group.turn) ?? group.turn
    const groupMinSeq = group.entries[0]?.seq ?? 0
    const groupMaxSeq = group.entries.at(-1)?.seq ?? groupMinSeq
    let chain = chains.get(anchor)
    if (!chain) {
      chain = {
        id: `chain:${anchor}`, kind: 'chain', anchorTurn: anchor,
        turns: [], minSeq: groupMinSeq, maxSeq: groupMaxSeq,
      }
      chains.set(anchor, chain)
      blocks.push(chain)
    }
    chain.turns.push(group)
    chain.minSeq = Math.min(chain.minSeq, groupMinSeq)
    chain.maxSeq = Math.max(chain.maxSeq, groupMaxSeq)
  }
  for (const chain of chains.values()) chain.turns.sort((a, b) => a.turn - b.turn)
  blocks.sort((a, b) => newest ? b.maxSeq - a.maxSeq : a.minSeq - b.minSeq)
  return blocks
}
function DigestMarkdown({ value, t, openFile }) {
  if (!MarkdownText) return h('div', { style: { whiteSpace: 'pre-wrap' } }, value)
  const content = h(MarkdownText, {
    text: value, omitHtml: true,
    labels: { code: { copyLabel: t('digest.copy'), copiedLabel: t('digest.copied') }, footnotes: t('digest.markdownFootnotes') },
  })
  return MarkdownDelegateProvider ? h(MarkdownDelegateProvider, { openFile }, content) : content
}

/** Poll one visible session with a serialized, cancellable request loop. @returns {Function} */
function watchDigest(call, sessionId, notify) {
  let stopped = false, pending = false, headSeq, items = [], problem
  const refresh = async () => {
    if (pending || stopped) return
    pending = true
    try {
      const result = await call('listDigest', headSeq === undefined ? { sessionId } : { sessionId, afterSeq: headSeq })
      if (stopped) return
      const next = mergeDigestItems(items, result.items)
      if (headSeq === undefined || next !== items || problem) notify({ items: next })
      headSeq = result.headSeq; items = next; problem = undefined
    } catch (error) {
      if (stopped) return
      problem = /unavailable|not registered|unknown (method|service)|not found/i.test(error?.message ?? String(error)) ? 'digest.unavailable' : 'digest.error'
      notify({ items, problem })
    } finally { pending = false }
  }
  void refresh()
  const timer = setInterval(refresh, 4000)
  return () => { stopped = true; clearInterval(timer) }
}

/** More Settings feature hint; it never writes component state. @returns {object} */
function DigestGuide({ t, onOpenDigest, onClose }) {
  return h('section', { style: { display: 'grid', gap: '8px', marginTop: '10px', paddingTop: '10px', borderTop: '1px solid var(--dsw-alias-border-l1, currentColor)' } },
    h('div', { style: { display: 'grid', gap: '7px', borderRadius: '10px', padding: '11px 12px', background: 'var(--dsw-alias-bg-layer-2, transparent)', border: '1px solid var(--dsw-alias-border-l1, currentColor)' } },
      h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' } },
        h('strong', { style: { flex: 1, fontSize: '12px' } }, t('digest.title')),
        h('span', { style: { padding: '2px 7px', borderRadius: '999px', fontSize: '10px', color: 'var(--dsw-alias-label-secondary, inherit)', background: 'var(--dsw-alias-bg-layer-3, transparent)' } }, t('digest.component'))),
      h('div', { style: { fontSize: '11px', lineHeight: 1.55, color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('digest.guide')),
      typeof onOpenDigest === 'function' ? h('button', { type: 'button', onClick: () => { onOpenDigest(); onClose() }, style: digestButtonStyle }, t('digest.open')) : null))
}

const DIGEST_USER_ACCENT = 'var(--dsw-alias-link, var(--dsw-alias-brand-primary, currentColor))'
const DIGEST_CHAIN_ACCENT = DIGEST_USER_ACCENT
const digestTypeStyles = {
  user: { accent: 'var(--dsw-alias-brand-primary, currentColor)', label: 'digest.user' },
  delegate: { accent: 'var(--dsw-alias-state-success-primary, currentColor)', label: 'digest.delegate' },
  orchestrate: { accent: 'var(--dsw-alias-state-warning-primary, currentColor)', label: 'digest.orchestrate' },
}
const digestButtonStyle = { border: '1px solid var(--dsw-alias-border-l1, currentColor)', borderRadius: '7px', padding: '5px 8px', background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '11px', lineHeight: 1.2, cursor: 'pointer' }
const digestCardStyle = { display: 'grid', gap: '8px', padding: '10px 11px', borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l1, currentColor)', background: 'var(--dsw-alias-bg-layer-1, transparent)', minWidth: 0 }
function DigestIcon({ kind = 'thread', size = 14 }) {
  const paths = kind === 'search' ? [h('circle', { key: 'c', cx: 10.5, cy: 10.5, r: 5.5 }), h('path', { key: 'p', d: 'm15 15 4 4' })] : kind === 'refresh' ? [h('path', { key: 'p', d: 'M19 8a7 7 0 0 0-12-3L5 7M5 3v4h4M5 16a7 7 0 0 0 12 3l2-2m0 4v-4h-4' })] : [h('path', { key: 'a', d: 'M4 6h9M4 12h12M4 18h8' }), h('path', { key: 'b', d: 'm15 5 4 2-4 2M14 15l5 2-5 2' })]
  return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, ...paths)
}
function DigestSidebarTitle({ t }) {
  return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '7px', whiteSpace: 'nowrap', minWidth: 0 } }, h(DigestIcon), h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, t('digest.title')))
}
/** Keep polling, per-session detail cache and DOM lookup inside this mounted pane. */
function DigestSidebarBody({ sessionId, useTabInfo, t, call, openFile }) {
  const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : undefined
  const visible = tabInfo?.tab?.visible !== false
  return h(DigestSession, { key: sessionId, sessionId, visible, call, t, openFile })
}

function DigestSession({ sessionId, visible, call, t, openFile }) {
  const rootRef = React.useRef(null)
  const details = React.useRef(new Map())
  const timers = React.useRef(new Map())
  const [state, setState] = React.useState({ items: [] })
  const [query, setQuery] = React.useState('')
  const [kind, setKind] = React.useState('all')
  const [newest, setNewest] = React.useState(true)
  const [expanded, setExpanded] = React.useState()
  const [expandedReply, setExpandedReply] = React.useState()
  const [expandedDeliveries, setExpandedDeliveries] = React.useState()
  const [detail, setDetail] = React.useState()
  const [rawMarkdown, setRawMarkdown] = React.useState(false)
  const [busy, setBusy] = React.useState(true)
  const [refreshVersion, setRefreshVersion] = React.useState(0)
  const [copied, setCopied] = React.useState()
  const [missingTurn, setMissingTurn] = React.useState()
  const selectedId = expandedReply ?? expanded
  const selected = state.items.find(item => item.id === selectedId)
  React.useEffect(() => {
    if (!sessionId || !visible) return
    setBusy(true)
    return watchDigest(call, sessionId, next => {
      setState(next)
      setBusy(false)
    })
  }, [call, sessionId, visible, refreshVersion])
  React.useEffect(() => {
    if (!visible || !selected) return
    const itemId = selected.id
    const cached = details.current.get(itemId)
    if (cached?.index === selected) {
      setDetail(cached)
      return
    }
    let cancelled = false
    call('getDigestDetail', { sessionId, itemId }).then(result => {
      if (cancelled) return
      const entry = { index: selected, item: result.item }
      details.current.set(itemId, entry)
      setDetail(entry)
    }, () => {
      if (!cancelled) setDetail({ index: selected, error: true })
    })
    return () => { cancelled = true }
  }, [selected, expandedReply, visible, call, sessionId])
  React.useEffect(() => {
    const pending = timers.current
    return () => {
      for (const timer of pending.values()) clearTimeout(timer)
      pending.clear()
    }
  }, [])
  const later = (key, fn, delay) => {
    clearTimeout(timers.current.get(key))
    timers.current.set(key, setTimeout(fn, delay))
  }
  const filtered = filterDigestItems(state.items, query, kind, newest)
  const blocks = groupDigestChains(filtered.visible, { allItems: state.items, newest })
  const refresh = () => {
    details.current.clear()
    setExpanded(undefined)
    setExpandedReply(undefined)
    setDetail(undefined)
    setBusy(true)
    setRefreshVersion(value => value + 1)
  }
  const toggleDetail = item => {
    setExpandedReply(undefined)
    setExpanded(expanded === item.id ? undefined : item.id)
    setDetail(undefined)
    setMissingTurn(undefined)
  }
  const toggleReply = item => {
    setExpanded(undefined)
    setExpandedReply(expandedReply === item.id ? undefined : item.id)
    setDetail(undefined)
    setMissingTurn(undefined)
  }
  const copyText = async (key, value) => {
    const clipboard = winOf(rootRef.current)?.navigator?.clipboard
    try {
      await clipboard.writeText(value)
    } catch {
      if (!rootRef.current) return
      const doc = docOf(rootRef.current)
      const field = doc.createElement('textarea')
      try {
        field.value = value
        field.setAttribute('readonly', '')
        field.style.position = 'fixed'
        field.style.opacity = '0'
        doc.body.appendChild(field)
        field.select()
        if (!doc.execCommand('copy')) throw new Error('Clipboard unavailable')
      } catch {
        setCopied(`failed:${key}`)
        return
      } finally {
        field.remove()
      }
    }
    if (!rootRef.current) return
    setCopied(key)
    later('copy', () => setCopied(undefined), 1500)
  }
  const locate = turn => {
    const target = docOf(rootRef.current)?.querySelector(`[data-chat-turn="${turn}"]`)
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setMissingTurn(undefined)
      return
    }
    setMissingTurn(turn)
    later('locate', () => setMissingTurn(undefined), 3000)
  }
  const copyLabel = key => copied === key ? t('digest.copied') : copied === `failed:${key}` ? t('digest.copyFailed') : t('digest.copy')
  const onKeyDown = event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r') {
      event.preventDefault()
      refresh()
    }
  }
  return h('div', { ref: rootRef, onKeyDown, style: { height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0, gap: '9px', padding: '12px', boxSizing: 'border-box', color: 'var(--dsw-alias-label-primary, inherit)' } },
    h('div', { style: { display: 'grid', gap: '9px', flex: 'none', paddingBottom: '9px', borderBottom: '1px solid var(--dsw-alias-border-l1, currentColor)' } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flex: 1, minWidth: 0, padding: '7px 9px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1, currentColor)', background: 'var(--dsw-alias-bg-layer-1, transparent)' } },
          h(DigestIcon, { kind: 'search', size: 13 }),
          h('input', { type: 'search', value: query, onChange: event => setQuery(event.target.value), placeholder: t('digest.search'), 'aria-label': t('digest.search'), style: { width: '100%', minWidth: 0, border: 0, outline: 0, background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)', fontSize: '12px' } }),
          query ? h('button', { type: 'button', 'aria-label': t('digest.clear'), onClick: () => setQuery(''), style: { border: 0, background: 'transparent', color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '17px', lineHeight: 1, cursor: 'pointer' } }, '×') : null),
        h('button', { type: 'button', 'aria-label': t('digest.refresh'), title: t('digest.refresh'), onClick: refresh, style: { ...digestButtonStyle, display: 'grid', placeItems: 'center', width: '31px', height: '31px', padding: 0, opacity: busy ? 0.58 : 1 } }, h(DigestIcon, { kind: 'refresh', size: 14 }))),
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } }, ['all', ...DIGEST_KINDS].map(filter => {
        const active = kind === filter
        const text = filter === 'all' ? 'digest.all' : `digest.${filter}`
        const brand = 'var(--dsw-alias-brand-primary, currentColor)'
        return h('button', {
          key: filter, type: 'button', 'aria-pressed': active, onClick: () => setKind(filter),
          style: {
            display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '5px 8px',
            borderRadius: '999px', fontSize: '11px', cursor: 'pointer',
            border: active ? `1px solid color-mix(in srgb, ${brand} 45%, transparent)`
              : '1px solid var(--dsw-alias-border-l1, currentColor)',
            background: active ? `color-mix(in srgb, ${brand} 12%, transparent)`
              : 'var(--dsw-alias-bg-layer-1, transparent)',
            color: active ? brand : 'var(--dsw-alias-label-secondary, inherit)',
          },
        }, t(text), h('span', { style: { opacity: 0.72, fontSize: '10px' } }, filtered.counts[filter]))
      }))),
    h('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', display: 'grid', alignContent: 'start', gap: '8px', paddingRight: '1px' } },
      h('div', { style: { display: 'flex', justifyContent: 'flex-end' } }, h('button', { type: 'button', 'aria-pressed': newest, onClick: () => setNewest(value => !value), style: { ...digestButtonStyle, borderColor: 'transparent', background: 'transparent' } }, t(newest ? 'digest.newest' : 'digest.oldest'))),
      state.problem ? h('div', { role: 'status', style: { ...digestCardStyle, color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '12px', lineHeight: 1.55 } }, t(state.problem)) : null,
      !state.items.length && busy ? h('div', { style: { ...digestCardStyle, opacity: 0.7, fontSize: '12px' } }, t('digest.loading')) : null,
      !state.items.length && !busy && !state.problem ? h('div', { style: { padding: '28px 12px', textAlign: 'center', color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '12px' } }, t('digest.empty')) : null,
      state.items.length && !filtered.visible.length ? h('div', { style: { padding: '24px 10px', textAlign: 'center', color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '12px' } }, t('digest.noMatches'), h('div', { style: { marginTop: '8px' } }, h('button', { type: 'button', onClick: () => { setQuery(''); setKind('all') }, style: digestButtonStyle }, t('digest.reset')))) : null,
      blocks.map(block => block.kind === 'single' ? digestCard({
        item: block.items[0], t, toggleDetail, opened: expanded === block.items[0].id, detail,
        copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile,
      }) : digestChainCard({
        chain: block, t, toggleDetail, toggleReply, expanded, setExpanded, expandedReply, detail,
        expandedDeliveries, setExpandedDeliveries, copyText, copyLabel, locate, missingTurn,
        rawMarkdown, setRawMarkdown, openFile,
      }))))
}

const digestPreviewStyle = {
  display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
  overflow: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
  fontSize: '12px', lineHeight: 1.5,
}
const digestMetaStyle = { fontSize: '10px', color: 'var(--dsw-alias-label-tertiary, inherit)' }
const digestDivider = { paddingTop: '8px', borderTop: '1px solid var(--dsw-alias-border-l1, currentColor)' }
const digestTimelineStyle = {
  display: 'grid', gap: '10px', padding: '9px 0 12px 11px',
  borderLeft: `3px solid ${DIGEST_CHAIN_ACCENT}`, minWidth: 0,
}
const digestUserBubbleStyle = {
  display: 'grid', gap: '4px', maxWidth: '92%', minWidth: 0, padding: '8px 10px',
  border: `1.5px solid color-mix(in srgb, ${DIGEST_USER_ACCENT} 82%, transparent)`,
  borderRadius: '10px',
  background: `color-mix(in srgb, ${DIGEST_USER_ACCENT} 12%, transparent)`,
  color: 'inherit',
  textAlign: 'left', cursor: 'pointer',
}
const digestReplyBubbleStyle = {
  display: 'grid', gap: '5px', width: 'min(100%, 560px)', minWidth: 0, padding: '9px 10px',
  border: '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 24%, transparent)',
  borderRadius: '10px',
  background: 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 5%, transparent)',
  color: 'inherit', textAlign: 'left', cursor: 'pointer',
}

function digestTime(timestampMs) {
  return timestampMs == null ? null : new Date(timestampMs).toLocaleTimeString(
    undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
  )
}
function digestBadge(accent) {
  return { padding: '2px 6px', borderRadius: '999px', fontSize: '10px', background: `color-mix(in srgb, ${accent} 12%, transparent)`, color: accent }
}
function digestChainCard({
  chain, t, toggleDetail, toggleReply, expanded, setExpanded, expandedReply, detail,
  expandedDeliveries, setExpandedDeliveries, copyText, copyLabel, locate,
  missingTurn, rawMarkdown, setRawMarkdown, openFile,
}) {
  return h('article', {
    key: chain.id, 'data-digest-chain': chain.id, style: digestTimelineStyle,
  }, ...chain.turns.map((group, index) => digestTurnSection({
    group, index, t, toggleDetail, toggleReply, expanded, setExpanded, expandedReply, detail,
    expandedDeliveries, setExpandedDeliveries, copyText, copyLabel, locate,
    missingTurn, rawMarkdown, setRawMarkdown, openFile,
  })))
}
function digestTurnSection({
  group, index, t, toggleDetail, toggleReply, expanded, setExpanded, expandedReply, detail,
  expandedDeliveries, setExpandedDeliveries, copyText, copyLabel, locate,
  missingTurn, rawMarkdown, setRawMarkdown, openFile,
}) {
  const replyItem = group.replyItem
  const timeline = []
  let deliveriesAdded = false
  const timestamp = digestTime(group.timestampMs)
  const toggleDeliveries = () => {
    if (expandedDeliveries === group.id) {
      setExpandedDeliveries(undefined)
      if (group.delegates.some(item => item.id === expanded)) setExpanded(undefined)
      return
    }
    setExpandedDeliveries(group.id)
  }
  for (const item of group.entries) {
    if (item.kind === 'user') {
      timeline.push(digestUserMessage({ item, t, expanded, detail, toggleDetail, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown }))
    } else if (item.kind === 'delegate' && !deliveriesAdded) {
      timeline.push(digestDeliveryGroup({ group, t, expandedDeliveries, toggleDeliveries, expanded, detail, toggleDetail, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile }))
      deliveriesAdded = true
    }
  }
  const sectionStyle = index > 0 ? {
    display: 'grid', gap: '10px', minWidth: 0, paddingTop: '10px',
    borderTop: '1px dashed var(--dsw-alias-border-l1, currentColor)',
  } : { display: 'grid', gap: '10px', minWidth: 0 }
  return h('div', {
    key: group.id,
    'data-digest-turn': group.turn,
    style: sectionStyle,
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 } },
    h('span', { style: { ...digestMetaStyle, color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('digest.turn')),
    h('strong', { style: { flex: 1, minWidth: 0, fontSize: '12px' } }, `#${group.turn}`),
    timestamp ? h('time', { style: digestMetaStyle }, timestamp) : null),
  h('div', { style: { display: 'grid', gap: '8px', minWidth: 0 } }, ...timeline),
  replyItem && group.replyPreview ? digestMainReply({
    item: replyItem, preview: group.replyPreview, t, expandedReply, detail, toggleReply, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile,
  }) : null)
}
function digestUserMessage({
  item, t, expanded, detail, toggleDetail, copyText, copyLabel, locate,
  missingTurn, rawMarkdown, setRawMarkdown,
}) {
  const opened = expanded === item.id
  const timestamp = digestTime(item.timestampMs)
  return h('div', { key: item.id, style: { display: 'grid', justifyItems: 'end', gap: '4px', minWidth: 0 } },
    h('button', {
      type: 'button', 'aria-expanded': opened, onClick: () => toggleDetail(item),
      style: digestUserBubbleStyle,
    },
    h('span', { style: { display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '7px', ...digestMetaStyle } },
      h('span', { style: { color: DIGEST_USER_ACCENT, fontWeight: 600 } }, t('digest.user')), timestamp ? h('time', null, timestamp) : null),
    opened ? null : h('span', { style: digestPreviewStyle }, item.preview)),
    opened ? h(DigestEntryDetail, { item, detail, t, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, showReply: false, showSourceTitle: false }) : null)
}
function digestMainReply({
  item, preview, t, expandedReply, detail, toggleReply, copyText, copyLabel,
  locate, missingTurn, rawMarkdown, setRawMarkdown, openFile,
}) {
  const opened = expandedReply === item.id
  return h('div', { style: { display: 'grid', justifyItems: 'start', minWidth: 0 } },
    h('button', {
      type: 'button', 'aria-expanded': opened, onClick: () => toggleReply(item),
      style: digestReplyBubbleStyle,
    },
    h('span', { style: { ...digestMetaStyle, color: 'var(--dsw-alias-label-secondary, inherit)' } }, t('digest.agent')),
    opened ? null : h('span', { style: digestPreviewStyle }, preview)),
    opened ? h(DigestEntryDetail, { item, detail, t, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile, showSource: false, showReplyTitle: false }) : null)
}
function digestDeliveryGroup({
  group, t, expandedDeliveries, toggleDeliveries, expanded, detail,
  toggleDetail, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile,
}) {
  const opened = expandedDeliveries === group.id
  return h('div', { style: { display: 'grid', gap: '6px', minWidth: 0 } },
    h('button', { type: 'button', 'aria-expanded': opened, onClick: toggleDeliveries, style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', width: '100%', padding: '6px 8px', border: '1px dashed var(--dsw-alias-border-l1, currentColor)', borderRadius: '8px', background: 'transparent', color: 'var(--dsw-alias-label-secondary, inherit)', textAlign: 'left', cursor: 'pointer', fontSize: '11px' } },
      h('span', null, `${t('digest.deliveries')} · ${group.delegates.length}`), h('span', { 'aria-hidden': true }, opened ? '−' : '+')),
    opened ? group.delegates.map(item => digestDeliveryRow({
      item, t, expanded, detail, toggleDetail, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile,
    })) : null)
}
function digestDeliveryRow({ item, t, expanded, detail, toggleDetail, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile }) {
  const opened = expanded === item.id
  const timestamp = digestTime(item.timestampMs)
  return h('div', { key: item.id, style: { display: 'grid', gap: '6px', padding: '7px 8px', borderRadius: '7px', background: 'var(--dsw-alias-bg-layer-2, transparent)', minWidth: 0 } },
    h('button', { type: 'button', 'aria-expanded': opened, onClick: () => toggleDetail(item), style: { display: 'grid', gap: '4px', padding: 0, border: 0, textAlign: 'left', background: 'transparent', color: 'inherit', cursor: 'pointer' } },
      h('span', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '5px 8px' } },
        h('span', { style: digestBadge(digestTypeStyles.delegate.accent) }, t('digest.delegate')),
        h('strong', { style: { flex: 1, minWidth: 0, fontSize: '11px', overflowWrap: 'anywhere' } }, item.title || item.childId || t('digest.delegate')),
        timestamp ? h('time', { style: digestMetaStyle }, timestamp) : null),
      item.subtitle ? h('span', { style: { ...digestMetaStyle, overflowWrap: 'anywhere' } }, item.subtitle) : null,
      h('span', { style: { ...digestPreviewStyle, fontSize: '11px' } }, item.preview)),
      opened ? h(DigestEntryDetail, { item, detail, t, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile, showReply: false }) : null)
}
function digestCard({ item, t, toggleDetail, opened, detail, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile }) {
  const tone = digestTypeStyles[item.kind]
  const timestamp = digestTime(item.timestampMs)
  const primary = item.kind === 'user' ? t('digest.you')
    : item.kind === 'orchestrate' ? item.batchId?.slice(0, 12) || item.title
      : item.title || item.childId || t('digest.delegate')
  return h('article', { key: item.id, style: { ...digestCardStyle, borderLeft: `3px solid ${tone.accent}` } },
    h('button', {
      type: 'button', 'aria-expanded': opened, onClick: () => toggleDetail(item),
      style: {
        display: 'grid', gap: '7px', width: '100%', minWidth: 0, padding: 0, border: 0,
        textAlign: 'left', background: 'transparent', color: 'inherit', cursor: 'pointer',
      },
    },
    h('span', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '5px 8px' } },
      h('span', { style: digestBadge(tone.accent) }, t(tone.label)),
      h('strong', { style: { minWidth: 0, flex: 1, fontSize: '12px', overflowWrap: 'anywhere' } }, primary),
      item.turn == null ? null : h('span', { style: digestMetaStyle }, `#${item.turn}`),
      timestamp ? h('time', { style: digestMetaStyle }, timestamp) : null),
    h('span', { style: { ...digestMetaStyle, overflowWrap: 'anywhere' } }, item.subtitle),
    item.hasOmittedClosing ? h('span', {
      style: { ...digestBadge(digestTypeStyles.orchestrate.accent), justifySelf: 'start' },
    }, t('digest.recovered')) : null,
    opened ? null : h('span', { style: digestPreviewStyle }, item.preview),
    item.kind === 'orchestrate' && item.replyPreview && !opened ? h('span', { style: { ...digestDivider, display: 'grid', gap: '4px' } },
      h('span', { style: digestMetaStyle }, t('digest.agent')),
      h('span', { style: {
        ...digestPreviewStyle, fontSize: '11px', color: 'var(--dsw-alias-label-secondary, inherit)',
      } }, item.replyPreview)) : null),
    opened ? h('div', { style: { ...digestDivider, display: 'grid', gap: '9px' } },
      detail?.index !== item ? h('div', { style: digestMetaStyle }, t('digest.loading'))
        : detail.error ? h('div', { role: 'status', style: digestMetaStyle }, t('digest.detailError'))
        : h(DigestDetail, { item: detail.item, t, copyText, copyLabel, rawMarkdown, setRawMarkdown, openFile }),
      item.turn == null ? null : h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '7px' } },
        h('button', { type: 'button', onClick: () => locate(item.turn), style: digestButtonStyle },
          `${t('digest.locate')} #${item.turn}`),
        missingTurn === item.turn ? h('span', { role: 'status', style: digestMetaStyle }, t('digest.missing')) : null)
    ) : null)
}
function DigestEntryDetail({ item, detail, t, copyText, copyLabel, locate, missingTurn, rawMarkdown, setRawMarkdown, openFile, showSource = true, showReply = true, showSourceTitle = true, showReplyTitle = true }) {
  return h('div', { style: { display: 'grid', gap: '7px', paddingTop: '7px', borderTop: '1px solid var(--dsw-alias-border-l1, currentColor)' } },
    detail?.index !== item ? h('div', { style: digestMetaStyle }, t('digest.loading'))
      : detail.error ? h('div', { role: 'status', style: digestMetaStyle }, t('digest.detailError'))
        : h(DigestDetail, { item: detail.item, t, copyText, copyLabel, rawMarkdown, setRawMarkdown, openFile, showSource, showReply, showSourceTitle, showReplyTitle }),
    item.turn == null ? null : h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '7px' } },
      h('button', { type: 'button', onClick: () => locate(item.turn), style: digestButtonStyle }, `${t('digest.locate')} #${item.turn}`),
      missingTurn === item.turn ? h('span', { role: 'status', style: digestMetaStyle }, t('digest.missing')) : null))
}

function DigestDetail({ item, t, copyText, copyLabel, rawMarkdown, setRawMarkdown, openFile, showSource = true, showReply = true, showSourceTitle = true, showReplyTitle = true }) {
  const section = (title, value, suffix, showTitle = true) => {
    const key = `${item.id}:${suffix}`
    const markdown = suffix === 'reply' || (suffix === 'source' && item.kind !== 'user')
    return h('section', { key, style: { display: 'grid', gap: '6px' } },
      h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: showTitle ? 'space-between' : 'flex-end', gap: '8px' } },
        showTitle ? h('strong', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, inherit)' } }, t(title)) : null,
        h('span', { style: { display: 'flex', flexWrap: 'wrap', gap: '5px' } },
          markdown ? h('button', { type: 'button', 'aria-pressed': rawMarkdown, onClick: () => setRawMarkdown(value => !value), style: digestButtonStyle }, t(rawMarkdown ? 'digest.renderMarkdown' : 'digest.showRaw')) : null,
          h('button', { type: 'button', onClick: () => { void copyText(key, value) }, style: digestButtonStyle }, copyLabel(key)))),
      markdown && !rawMarkdown ? h(DigestMarkdown, { value, t, openFile })
        : h('div', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.55, fontSize: '12px' } }, value),
      item.truncated && suffix === 'source' ? h('div', { style: { color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: '10px' } }, t('digest.truncated')) : null)
  }
  return h('div', { style: { display: 'grid', gap: '10px' } },
    showSource ? section(item.kind === 'user' ? 'digest.source' : item.kind === 'orchestrate' ? 'digest.batch' : 'digest.delivery', item.sourceText, 'source', showSourceTitle) : null,
    item.replyText && showReply ? h('div', { style: { padding: '9px', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-2, transparent)' } }, section('digest.reply', item.replyText, 'reply', showReplyTitle)) : null)
}
