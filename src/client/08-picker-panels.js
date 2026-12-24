
/** Render the static, anonymized guide without reading any session data.
 * @param {{t: (key: string) => string}} props Localized strings.
 * @returns {object} Keyboard-scrollable report.
 */
function CacheResults({ t }) {
  const table = { borderCollapse: 'collapse', width: '100%', fontVariantNumeric: 'tabular-nums' }
  const muted = { fontSize: '12px', fontWeight: 400, opacity: 0.76 }
  const cell = { padding: '6px 0 6px 10px', borderBottom: panelBorder, textAlign: 'end' }
  const firstCell = { ...cell, textAlign: 'start', paddingInline: 0 }
  const heading = { margin: 0, fontSize: '14px' }
  return h('article', {
    'aria-label': t('guide.title'), tabIndex: 0, 'data-guide': 'cache-results',
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '8px', minWidth: 0,
      overflowWrap: 'anywhere', letterSpacing: 'normal', fontSize: '13px', lineHeight: 1.45,
      paddingInlineEnd: '6px', overflowY: 'auto',
      maxHeight: 'min(65vh, 560px)', overscrollBehavior: 'contain' },
  },
  h('div', { style: muted }, t('guide.source')),
  h('h3', { style: heading }, t('guide.sample')),
  h('div', null, t('guide.history')),
  h('table', { style: table, 'aria-label': t('guide.gap') },
    h('thead', null, h('tr', null, ['gap', 'requests', 'hits'].map((key, index) =>
      h('th', { key, scope: 'col', style: index ? cell : firstCell }, t(`guide.${key}`))))),
    h('tbody', null, [['short', '219', '84.40%'], ['long', '7', '0.56%']].map(([key, count, rate]) =>
      h('tr', { key }, h('th', { scope: 'row', style: { ...firstCell, fontWeight: 400 } }, t(`guide.${key}`)),
        h('td', { style: cell }, count), h('td', { style: cell }, rate))))),
  h('div', { style: muted }, t('guide.caveat')),
  h('div', null, t('guide.timeout')))
}

function MoreSettingsPanel({
  anchor, overlayRef, dialogRef, onClose, config, editable, saveField, problem,
  onValidityChange, onResetField, t, behavior = false, onOpenDigest,
}) {
  const title = t(behavior ? 'behavior.title' : 'more.title')
  const panel = behavior ? 'subagent-behavior' : 'more-settings'
  const [guideOpen, setGuideOpen] = React.useState(false)
  const closeButton = React.useRef(null)
  React.useEffect(() => { closeButton.current?.focus?.({ preventScroll: true }) }, [])
  return portalToBody(h(
    'div',
    {
      ref: overlayRef,
      'data-overlay': panel,
      style: moreOverlayStyle,
      onClick: (event) => { if (event.target === event.currentTarget) onClose() },
    },
    h(
      'div',
      {
        ref: dialogRef,
        role: 'dialog',
        'aria-modal': true,
        'aria-label': title,
        'data-panel': panel,
        style: behavior ? { ...morePanelStyle, width: 'min(100%, 460px)' } : morePanelStyle,
        onKeyDown: (event) => {
          if (event.key !== 'Tab') return
          const controls = event.currentTarget.querySelectorAll(guideOpen
            ? 'button[data-action="toggle-guide"], button[data-action="close-settings"], [data-guide]'
            : 'button:enabled, input:enabled:not([type=radio]), input:enabled:checked[type=radio]')
          const last = controls[controls.length - 1]
          if (event.target === (event.shiftKey ? controls[0] : last)) {
            event.preventDefault()
            ;(event.shiftKey ? last : controls[0])?.focus()
          }
        },
      },
      h(
        'div',
        { style: headingRowStyle },
        h('strong', { style: { flex: 1, overflowWrap: 'anywhere' } }, title),
        behavior ? h('button', {
          type: 'button', 'data-action': 'toggle-guide', 'aria-expanded': guideOpen,
          style: guideOpen ? { ...baseStyle, ...onStyle } : baseStyle,
          onClick: () => setGuideOpen(open => !open),
        }, t(guideOpen ? 'guide.close' : 'guide.title')) : null,
        h('button', { ref: closeButton, type: 'button', 'data-action': 'close-settings', style: baseStyle, onClick: onClose,
          'aria-label': t('more.close') }, behavior ? '×' : t('more.close')),
      ),
      behavior ? h('div', { role: 'separator', style: sessionSeparatorStyle }) : null,
      guideOpen ? h(CacheResults, { t }) : null,
      h('div', { style: { display: guideOpen ? 'none' : 'contents' } },
      behavior ? h(ReuseSettings, { config, editable, saveField, t, configScope: 'dialog', onResetField,
        onValidityChange: (message) => onValidityChange?.('childIdleTimeoutMinutes', message) }) : null,
      behavior ? h(SuperviseIntervalField, { config, editable, saveField, t, onResetField,
        onValidityChange: (message) => onValidityChange?.('superviseIntervalSeconds', message) }) : null,
      behavior ? h(SuperviseCountField, { config, editable, saveField, t, onResetField,
        onValidityChange: (message) => onValidityChange?.('superviseMaxNoticesPerChild', message) }) : null,
      moreFields.filter(([field]) => behaviorFields.has(field) === behavior).map(([field, prefix]) => h(SettingSwitch, {
        key: field,
        badge: prefix === 'collaboration' ? t('collaboration.badge') : null,
        field,
        checked: config[field] === true,
        disabled: !editable,
        onChange: (checked) => saveField(field, checked),
        label: t(`${prefix}.label`),
        hint: t(`${prefix}.hint`),
      })),
      !behavior ? h(DigestGuide, { t, onOpenDigest, onClose }) : null,
      problem ? h('div', { role: 'alert', style: alertStyle }, problem) : null),
    ),
  ), anchor)
}

/**
 * Confirm discarding every session-only setting; cancellation is the default action.
 * @param {{overlayRef: object, dialogRef: object, onCancel: () => void,
 *   onConfirm: () => unknown, t: (key: string) => string}} props
 */
function SessionClearConfirmDialog({ anchor, overlayRef, dialogRef, onCancel, onConfirm, t }) {
  const cancelButton = React.useRef(null)
  React.useEffect(() => { cancelButton.current?.focus?.({ preventScroll: true }) }, [])
  return portalToBody(h('div', {
    ref: overlayRef,
    'data-overlay': 'session-clear-confirm',
    style: { ...moreOverlayStyle, zIndex: 1130 },
    onClick: (event) => { if (event.target === event.currentTarget) onCancel() },
  }, h('div', {
    ref: dialogRef,
    role: 'alertdialog',
    'aria-modal': true,
    'aria-label': t('allowed.sessionClearTitle'),
    'data-panel': 'session-clear-confirm',
    style: morePanelStyle,
    onKeyDown: (event) => {
      if (event.key !== 'Tab') return
      const buttons = event.currentTarget.querySelectorAll?.('button')
      if (!buttons?.length) return
      const first = buttons[0]
      const last = buttons[buttons.length - 1]
      if (event.shiftKey && event.target === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && event.target === last) {
        event.preventDefault()
        first.focus()
      }
    },
  },
  h('strong', null, t('allowed.sessionClearTitle')),
  h('div', { style: { lineHeight: 1.6 } }, t('allowed.sessionClearMessage')),
  h('div', { style: { display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: '8px' } },
    h('button', {
      ref: cancelButton, type: 'button', style: baseStyle,
      'data-action': 'cancel-clear-session', onClick: onCancel,
    }, t('allowed.sessionClearCancel')),
    h('button', {
      type: 'button', 'data-action': 'confirm-clear-session', onClick: onConfirm,
      style: { ...baseStyle, borderColor: errorColor, color: errorColor, fontWeight: 600 },
    }, t('allowed.sessionClearConfirm')),
  ))), anchor)
}

/**
 * Shared view state for the two allow-list editors. Both surfaces render the same
 * stored whitelist; only the write base differs: the conversation column edits the
 * session's stored list while a session is on, the plugin page edits the effective set.
 * @param {{ config: object, pluginValue: object, catalog: string[],
 *   saveTools: (tools: string[]) => unknown, storedBase?: boolean }} options
 */
function useAllowedToolsEditor({ config, pluginValue, catalog, saveTools, storedBase = false }) {
  const [query, setQuery] = React.useState('')
  const [detailMode] = useDetailMode()
  // Shipped order first, then the catalog/config extras alphabetically, so a row
  // keeps its place when the live catalog changes.
  const value = { ...pluginValue, [ALLOW_KEY]: config.allowedTools }
  const names = toolListOf(value, catalog)
  const allowed = allowedSetOf(value, catalog)
  const teamEnabled = pluginValue?.[ALLOW_AGENT_TEAM_KEY] !== false
  const visible = filterTools(names, query)
  const toggle = (name, on) => {
    // Preserve latent Team settings when ordinary checkboxes are edited; the
    // hard Team switch still filters what is shown and what the backend permits.
    const next = new Set(storedBase ? config.allowedTools : allowed)
    if (on) next.add(name)
    else next.delete(name)
    return saveTools([...next])
  }
  return { query, setQuery, detailMode, names, allowed, teamEnabled, visible, toggle }
}

/**
 * Disabled state and explanation for one tool row: a read-only panel disables every
 * checkbox, and the backend-owned Team switch additionally greys out Team tools.
 * @param {string} name
 * @param {{ editable: boolean, teamEnabled: boolean, t: (key: string) => string }} options
 */
function allowedToolRowState(name, { editable, teamEnabled, t }) {
  const teamDisabled = !teamEnabled && NATIVE_TEAM_TOOLS.includes(name)
  const hint = teamDisabled ? t('allowed.teamDisabled') : undefined
  return { disabled: !editable || teamDisabled, hint }
}

/**
 * Tool rows shared by both panels: an empty-result sentence or one checkbox row per
 * visible tool with its optional origin label. Returns ordinary VNodes/arrays, so
 * both panels keep their exact host element tree.
 * @param {{ view: object, editable: boolean, showOrigins: boolean, origins: Map|null,
 *   t: (key: string) => string }} options
 */
function renderAllowedToolList({ view, editable, showOrigins, origins, t }) {
  const { visible, allowed, teamEnabled, toggle } = view
  if (visible.length === 0) {
    return h(
      'div',
      { style: { padding: '6px 8px', color: 'var(--dsw-alias-label-tertiary, inherit)', lineHeight: 1.4 } },
      t('allowed.empty'),
    )
  }
  return visible.map((name) => {
    const { disabled, hint } = allowedToolRowState(name, { editable, teamEnabled, t })
    return h(
      'label',
      { key: name, style: allowedRowStyle(allowed.has(name)), 'data-tool': name },
      h('input', {
        type: 'checkbox',
        checked: allowed.has(name),
        disabled,
        'aria-label': name,
        style: allowedCheckboxStyle(!disabled),
        onChange: (event) => toggle(name, event.target.checked),
      }),
      h('span', { style: allowedNameStyle, title: hint === undefined ? name : `${name}: ${hint}` }, name),
      showOrigins ? originLabel(origins, name, t) : null,
    )
  })
}

/**
 * Search box shared by both panels; `searchName` keeps each surface's data attribute.
 * @param {{ t: (key: string) => string, query: string, setQuery: (query: string) => void,
 *   searchName: string }} options
 */
function renderAllowedToolsSearch({ t, query, setQuery, searchName }) {
  return h('input', {
    type: 'search',
    value: query,
    placeholder: t('allowed.search'),
    'aria-label': t('allowed.search'),
    'data-search': searchName,
    // `searchStyle` grows inside the dropdown's flex row; here it sits in a flex
    // column, so an explicit height keeps it a one-line box instead of stretching.
    style: Object.assign({}, searchStyle, { flex: 'none', height: '28px', width: '100%' }),
    onChange: (event) => setQuery(event.target.value),
  })
}

/**
 * Reset link shared by both panels. The plugin page tags its button with a
 * data-action; the conversation column keeps that attribute off.
 * @param {{ t: (key: string) => string, editable: boolean, resetTools: () => unknown, action?: string }} options
 */
function renderAllowedToolsReset({ t, editable, resetTools, action }) {
  return h('button', {
    type: 'button',
    ...(action === undefined ? {} : { 'data-action': action }),
    style: resetLinkStyle(editable),
    disabled: !editable,
    onClick: resetTools,
  }, t('allowed.reset'))
}

/**
 * Heading label for either allow-list editor, with its tooltip-mode explanation.
 * @param {{ t: (key: string) => string, detailMode: string, style: object }} options
 */
function renderAllowedToolsTitle({ t, detailMode, style }) {
  return h(
    'span',
    { style },
    t('allowed.title'),
    detailMode === 'tooltip' ? h(HintTooltip, { text: t('allowed.hint'), label: t('allowed.title') }) : null,
  )
}

/**
 * Expanded-mode explanation shown under either allow-list editor.
 * @param {{ t: (key: string) => string, detailMode: string }} options
 */
function renderAllowedToolsFooter({ t, detailMode }) {
  return detailMode === 'expanded' ? h(FormattedHint, { text: t('allowed.hint') }) : null
}

/**
 * The right-hand column: one checkbox per tool the host offers, searched by name.
 * Whitelist-driven — checked means the main agent may use the tool, and everything
 * else, including a tool some plugin or MCP server registers later, is blocked for it.
 * Every change writes the single allow key from the checkbox state, so the stored
 * config always describes exactly what the panel shows.
 */
function AllowedToolsPanel({
  showOrigins, setShowOrigins,
  t, config, pluginValue, catalog, editable, session, canChangeSession, onSessionChange,
  moreTrigger, moreOpen, onMore, saveTools, resetTools,
}) {
  const origins = originMap(pluginValue, showOrigins)
  const sessionEnabled = session.state?.enabled === true
  const sessionNote = t(sessionEnabled ? 'allowed.sessionOn' : 'allowed.sessionOff')
  const view = useAllowedToolsEditor({ config, pluginValue, catalog, saveTools, storedBase: sessionEnabled })

  return h(
    'div',
    { style: showOrigins ? { ...allowedColumnStyle, flex: `${232 + originExtraWidth} 1 0px` } : allowedColumnStyle,
      'data-panel': 'allowed-tools' },
    h(
      'div',
      { 'data-scope': 'session-tools', style: { display: 'grid', gap: '4px' } },
      h(
        'div',
        { style: headingRowStyle },
        h(
          'span',
          {
            style: {
              fontWeight: 600, minWidth: 0, whiteSpace: 'normal', overflowWrap: 'anywhere',
              display: 'flex', alignItems: 'center', gap: '6px',
            },
          },
          t('allowed.session'),
          view.detailMode === 'tooltip' ? h(HintTooltip, { text: sessionNote, label: t('allowed.session') }) : null,
        ),
        h(EnableSwitch, {
          checked: sessionEnabled,
          disabled: !canChangeSession,
          label: t('allowed.session'),
          onChange: onSessionChange,
        }),
        h('button', {
          ref: moreTrigger,
          type: 'button',
          'data-action': 'more-settings',
          'aria-haspopup': 'dialog',
          'aria-expanded': moreOpen,
          style: { ...baseStyle, flex: 'none', alignSelf: 'flex-start', marginInlineStart: 'auto', height: '24px' },
          onClick: onMore,
        }, t('more.button')),
      ),
      // The loading state is a live status, not a description, so it stays in every mode.
      session.loading ? h('span', { style: hintStyle, role: 'status' }, t('allowed.sessionLoading')) : null,
      view.detailMode === 'expanded' ? h(FormattedHint, { text: sessionNote }) : null,
      session.problem ? h('div', { role: 'alert', style: alertStyle }, session.problem) : null,
    ),
    h('div', { role: 'separator', style: sessionSeparatorStyle }),
    h(
      'div',
      { style: headingRowStyle },
      renderAllowedToolsTitle({ t, detailMode: view.detailMode,
        style: { fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } }),
      renderAllowedToolsReset({ t, editable, resetTools }),
    ),
    originToggle(t, showOrigins, setShowOrigins),
    h(
      'div',
      { style: allowedListBoxStyle },
      renderAllowedToolsSearch({ t, query: view.query, setQuery: view.setQuery, searchName: 'allowed-tools' }),
      h(
        'div',
        { style: allowedListStyle, role: 'group', 'aria-label': t('allowed.title') },
        renderAllowedToolList({ view, editable, showOrigins, origins, t }),
      ),
    ),
    renderAllowedToolsFooter({ t, detailMode: view.detailMode }),
  )
}

function contains(ref, target) {
  return Boolean(ref.current?.contains?.(target))
}

/**
 * Render a model picker with optional reasoning effort, inline for worker defaults.
 * @param {{label: string, hideLabel?: boolean, inline?: boolean, route: object, groups: object[],
 *   disabled: boolean, onChange: (route: object) => unknown, listRef?: object,
 *   t: (key: string) => string}} props
 */
function RouteRow({
  label, hideLabel = false, hideEffort = false, inline = false, route, groups, disabled,
  onChange, listRef, agentPreset, agentPresets, agentPresetDisabled = disabled,
  onAgentPresetChange, forkConflict = false, hint, t,
  unsetLabel = t('route.unset'), allowUnset = true,
}) {
  const [detailMode] = useDetailMode()
  const [open, setOpen] = React.useState(false)
  const [active, setActive] = React.useState(0)
  const [query, setQuery] = React.useState('')
  const [placement, setPlacement] = React.useState(null)
  const box = React.useRef(null)
  // Portalled to the body, the list is no longer a DOM descendant of `box`, so it needs a
  // ref of its own for the outside-click test and for scrolling itself.
  const listBox = React.useRef(null)
  let attachedList = null
  const bindListBox = (node) => {
    if (node !== null) {
      attachedList = node
      listBox.current = node
      if (listRef) listRef.current = node
    } else if (attachedList !== null) {
      if (listRef?.current === attachedList) listRef.current = null
      if (listBox.current === attachedList) listBox.current = null
      attachedList = null
    }
  }
  const searchInput = React.useRef(null)
  const options = React.useRef(new Map())
  const model = findModel(groups, route)
  const known = model !== undefined
  const key = route.provider !== '' && route.model !== '' ? routeKey(route.provider, route.model) : ''
  const efforts = model?.reasoning?.efforts ?? []
  // The title keeps its plain look until a `?` actually sits beside it.
  const hintBubble = typeof hint === 'string' && hint.trim() !== '' && detailMode === 'tooltip'
    ? h(HintTooltip, { text: hint, label })
    : null
  const titleStyle = hintBubble === null
    ? { fontWeight: 600, whiteSpace: 'nowrap' }
    : { fontWeight: 600, whiteSpace: 'nowrap', display: 'flex', alignItems: 'center', gap: '6px' }
  const visible = filterGroups(groups, query)
  const items = []
  if (!known && key !== '') items.push({ kind: 'unknown' })
  if (allowUnset) items.push({ kind: 'unset' })
  for (const group of visible) {
    items.push({ kind: 'group', group })
    for (const entry of group.models) items.push({ kind: 'model', provider: group.id, model: entry })
  }

  const dismiss = () => {
    setOpen(false)
    setActive(0)
  }
  const choose = (item) => {
    // A different model offers different efforts, so the stored effort is dropped.
    if (item.kind === 'unset') onChange({ provider: '', model: '', effort: '' })
    else if (item.kind === 'model') onChange({ provider: item.provider, model: item.model.id, effort: '' })
    dismiss()
  }
  // Group headers are plain text, so keyboard movement skips them.
  const move = (step) => {
    if (items.length === 0) return
    let next = active
    for (let hop = 0; hop < items.length; hop += 1) {
      next = (next + step + items.length) % items.length
      if (items[next].kind !== 'group') break
    }
    setActive(next)
  }

  React.useEffect(() => {
    setActive(0)
  }, [query])
  React.useEffect(() => {
    const doc = docOf(box.current)
    if (!open) return undefined
    const outside = (event) => {
      if (contains(box, event.target) || contains(listBox, event.target)) return
      // A hint bubble is portalled to the body, so pressing inside it is not "outside".
      if (event.target?.closest?.(HINT_TOOLTIP_SELECTOR)) return
      dismiss()
    }
    doc?.addEventListener?.('pointerdown', outside, true)
    return () => doc?.removeEventListener?.('pointerdown', outside, true)
  }, [open])
  // Anchor the list to the button and keep it inside the window: it opens upward when
  // there is more room above, and its height is capped to the room on that side so the
  // last option stays reachable by scrolling instead of being clipped by the popover.
  React.useEffect(() => {
    if (!open) {
      setPlacement(null)
      return undefined
    }
    const node = box.current
    const win = winOf(node)
    if (!node?.getBoundingClientRect || !win) return undefined
    const measure = () => {
      const next = popupPlacement(node.getBoundingClientRect(), win.innerHeight)
      if (next === null) return
      // Give model names more room without widening the route row itself.
      const margin = 8
      const viewport = win.innerWidth
      next.width = Math.max(400, next.width)
      if (Number.isFinite(viewport) && viewport > 0) {
        next.width = Math.min(next.width, Math.max(0, viewport - 2 * margin))
        next.left = Math.max(margin, Math.min(next.left, viewport - margin - next.width))
      }
      setPlacement(next)
    }
    measure()
    if (typeof win.addEventListener !== 'function') return undefined
    win.addEventListener('resize', measure)
    win.addEventListener('scroll', measure, true)
    return () => {
      win.removeEventListener?.('resize', measure)
      win.removeEventListener?.('scroll', measure, true)
    }
  }, [open])
  // Focus the filter without letting the browser scroll anything to reveal it: the docked
  // composer is a scroll container, and a plain `autoFocus` scrolls it to the field on the
  // first frame, which drags the whole panel up and to the left.
  React.useEffect(() => {
    if (!open) return
    const field = searchInput.current
    if (field !== null && field !== undefined && typeof field.focus === 'function') {
      field.focus({ preventScroll: true })
    }
  }, [open])
  // Keyboard movement can walk past the visible slice of a capped list. Only the list may
  // scroll itself: `scrollIntoView` also scrolls every ancestor scroll container, which
  // moves the composer's `scrollBody` / `viewArea` and clips the panel.
  React.useEffect(() => {
    if (!open) return
    const node = options.current.get(active)
    if (node === null || node === undefined) return
    const list = listBox.current
    const measurable =
      list !== null &&
      list !== undefined &&
      typeof list.scrollTop === 'number' &&
      typeof list.clientHeight === 'number' &&
      typeof node.offsetTop === 'number' &&
      typeof node.offsetHeight === 'number'
    if (measurable) {
      const top = node.offsetTop
      const bottom = top + node.offsetHeight
      if (top < list.scrollTop) list.scrollTop = top
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
      return
    }
    // A host without layout (a unit test stub) still gets the old nearest-edge behaviour.
    if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
  }, [open, active, query])
  const renderItem = (item, index) => {
    if (item.kind === 'group') {
      return h('div', { key: 'g:' + item.group.id, style: groupStyle }, item.group.name ?? item.group.id)
    }
    const isUnset = item.kind === 'unset'
    const isModel = item.kind === 'model'
    const itemKey = isUnset ? 'unset' : isModel ? routeKey(item.provider, item.model.id) : 'unknown'
    const selected = isUnset ? key === '' : isModel ? key === itemKey : true
    const text = isUnset ? unsetLabel : isModel ? item.model.name ?? item.model.id : key
    return h(
      'button',
      {
        key: itemKey,
        ref: (node) => {
          if (node === null || node === undefined) options.current.delete(index)
          else options.current.set(index, node)
        },
        type: 'button',
        role: 'option',
        'aria-selected': selected,
        style: {
          ...optionStyle(active === index, selected),
          whiteSpace: 'normal',
          overflowWrap: 'anywhere',
          textOverflow: 'clip',
        },
        onMouseEnter: () => setActive(index),
        onClick: () => choose(item),
      },
      text,
    )
  }
  // The host's composer ancestors declare `container-type` / `will-change: transform`, which
  // makes them the containing block of a `position: fixed` child: a list rendered in place
  // would be laid out from the composer's top-left corner instead of the viewport its
  // placement was measured against, and it would land far down and to the right. The body
  // has no such ancestor, so the measured rect applies as written.
  const listboxNode = open
    ? h(
        'div',
        {
          ref: bindListBox,
          style: {
            ...dropdownStyleOf(placement),
            gridTemplateColumns: 'minmax(0, 1fr)',
            gridAutoRows: 'max-content',
            overflowX: 'hidden',
            whiteSpace: 'normal',
            overflowWrap: 'anywhere',
          },
          role: 'listbox',
          'aria-label': label + ' · ' + t('route.search'),
          'data-side': placement?.side,
          onKeyDown: (event) => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            dismiss()
          },
        },
        h(
          'div',
          { style: filterRowStyle },
          h('input', {
            type: 'search',
            ref: searchInput,
            value: query,
            placeholder: t('route.search'),
            'aria-label': t('route.search'),
            style: searchStyle,
            onChange: (event) => setQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                move(1)
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                move(-1)
              } else if (event.key === 'Enter') {
                event.preventDefault()
                if (items[active] !== undefined && items[active].kind !== 'group') choose(items[active])
              }
            },
          }),
          h(
            'span',
            { style: { color: 'var(--dsw-alias-label-tertiary, inherit)', whiteSpace: 'nowrap' } },
            countModels(visible) + '/' + countModels(groups),
          ),
        ),
        items.length === 0
          ? h(
              'div',
              { style: { padding: '6px 8px', color: 'var(--dsw-alias-label-tertiary, inherit)', lineHeight: 1.4 } },
              t('route.noMatch') + ' · ' + t('route.noMatchHint'),
            )
          : items.map(renderItem),
      )
    : null
  const listbox = portalToBody(listboxNode, box.current)
  const modelField = h(
    'div',
    { ref: box, style: { position: 'relative', minWidth: 0 } },
    h(
      'button',
      {
        type: 'button',
        style: { ...modelButtonStyle, minWidth: 0 },
        disabled,
        'aria-haspopup': 'listbox',
        'aria-expanded': open,
        'aria-label': label,
        onClick: () => (open ? dismiss() : setOpen(true)),
      },
      h(
        'span',
        {
          style: {
            // A definite zero basis, so a long model name ellipsises instead of pushing the
            // caret out of the button in the narrower left column.
            flex: '1 1 0px',
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        },
        known
          ? model.name ?? route.model
          : route.model !== ''
            ? route.model
            : unsetLabel,
      ),
      h(
        'span',
        { style: { color: 'var(--dsw-alias-label-tertiary, inherit)', flex: 'none' } },
        open ? '▴' : '▾',
      ),
    ),
    listbox,
  )
  const effortSelect = hideEffort || efforts.length === 0
    ? null
    : h(CustomSelect, {
        value: route.effort ?? '',
        options: [{ value: '', label: t('route.effortDefault') },
          ...efforts.map((e) => ({ value: e.id, label: e.name ?? e.id }))],
        disabled,
        ariaLabel: label + ' · ' + t('route.effort'),
        dataField: 'route-effort',
        onChange: (value) => onChange({ ...route, effort: value }),
      })
  if (agentPreset !== undefined) {
    const presetInfo = isIndependentAgentPreset(agentPreset)
      ? resolveAgentPresetDisplay(agentPreset, agentPresets)
      : null
    return h(
      'div',
      {
        'data-row': 'worker-default-route',
        style: { display: 'grid', gap: '6px', minWidth: 0 },
      },
      // A surface that already titles the row (the plugin page's worker card) passes
      // hideLabel; the fork notice still shows, because it is a warning, not a title.
      hideLabel && !forkConflict
        ? null
        : h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
            hideLabel ? null : h('div', { style: titleStyle }, label, hintBubble),
            forkConflict
              ? h('span', {
                  'data-notice': 'worker-preset-fork',
                  style: {
                    fontSize: '11px',
                    lineHeight: 1.25,
                    color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
                  },
                }, t('route.presetForkNotice'))
              : null,
          ),
      h(
        'div',
        {
          'data-layout': 'worker-triad',
          style: {
            display: 'grid',
            // Model and Agent Preset share the same track, so the model button lines up
            // with the preset box below it and with the left column's other blocks.
            gridTemplateColumns: 'minmax(0, 3fr) minmax(0, 2fr) minmax(0, 3fr)',
            alignItems: 'end',
            gap: '8px',
            minWidth: 0,
          },
        },
        h(
          'div',
          { style: { display: 'grid', gap: '4px', minWidth: 0 } },
          h('span', { style: microLabelStyle }, t('route.modelLabel')),
          modelField,
        ),
        h(
          'div',
          { style: { display: 'grid', gap: '4px', minWidth: 0 } },
          h('span', { style: microLabelStyle }, t('route.effortLabel')),
          efforts.length === 0
            ? h(CustomSelect, {
                value: '',
                options: [{ value: '', label: t('route.effortNone') }],
                disabled: true,
                opacity: 0.6,
                ariaLabel: label + ' · ' + t('route.effort'),
                dataField: 'route-effort',
                onChange: () => undefined,
              })
            : effortSelect,
        ),
        h(
          'div',
          { style: { display: 'grid', gap: '4px', minWidth: 0 } },
          h(
            'span',
            { style: microLabelStyle },
            h('span', null, t('route.presetLabel')),
            presetInfo?.ptc ? h(PtcBadge) : null,
          ),
          h(AgentPresetSelect, {
            value: agentPreset,
            presets: agentPresets ?? [],
            disabled: agentPresetDisabled,
            ariaLabel: label + ' · ' + t('route.presetLabel'),
            dataField: 'worker-agent-preset',
            onChange: (value) => onAgentPresetChange?.(value),
            t,
          }),
        ),
      ),
    )
  }
  return h(
    'div',
    {
      'data-row': inline ? 'worker-default-route' : undefined,
      style: inline ? {
        display: 'grid',
        gridTemplateColumns: !hideEffort && efforts.length > 0 ? 'auto minmax(0, 1fr) minmax(88px, 112px)' : 'auto minmax(0, 1fr)',
        alignItems: 'center', gap: '8px', minWidth: 0,
      } : { display: 'grid', gap: '4px', minWidth: 0 },
    },
    hideLabel ? null : h('div', { style: titleStyle }, label, hintBubble),
    modelField,
    effortSelect,
  )
}
/** Render the subagent routes, supervision and tool settings for the active scope. */
function RoutePicker({
  t, scopes, orch, loadCatalog, loadAgentPresets, modelDirectories, sessionId, sessionRemote, digest,
}) {
  const [open, setOpen] = React.useState(false)
  const [moreOpen, setMoreOpen] = React.useState(false)
  const onOpenDigest = useLiveRead(digest, moreOpen === true)
  const [scenarioModalOpen, setScenarioModalOpen] = React.useState(false)
  const [confirmClearOpen, setConfirmClearOpen] = React.useState(false)
  const [switchError, setSwitchError] = React.useState(null)
  const anchor = React.useRef(null)
  const panel = React.useRef(null)
  const probe = React.useRef(null)
  const workerList = React.useRef(null)
  const scenarioList = React.useRef(null)
  const confirmClearOverlay = React.useRef(null)
  const confirmClearDialog = React.useRef(null)
  const moreTrigger = React.useRef(null)
  const behaviorTrigger = React.useRef(null)
  const moreOverlay = React.useRef(null)
  const moreDialog = React.useRef(null)
  const scenarioTrigger = React.useRef(null)
  const scenarioOverlay = React.useRef(null)
  const scenarioDialog = React.useRef(null)
  // Registered before useSessionConfig so unmount cleanup still reaches the live
  // session scope while its active request is available to accept the write.
  const flushDraftRef = React.useRef(null)
  React.useEffect(() => () => { void flushDraftRef.current?.() }, [])
  const session = useSessionConfig(sessionId, sessionRemote, open, t)
  const sessionEnabled = session.state?.enabled === true
  // The whole global read/write chain is shared with the plugin detail page; this
  // component only layers the per-session scope on top of it.
  const global = useGlobalSettings({
    t, scopes, orch, loadCatalog, loadAgentPresets, modelDirectories, sessionId,
    active: open, blocked: session.loading || session.saving,
  })
  const {
    worker, plugin, catalog, globalConfig, groups, catalogProblem, showLoading,
    modelsLoading, agentPresets, editing, globalConfigReady, saveError,
    clearSaveError, globalBusy, readGlobalConfig, saveField: saveGlobalField,
    resetTools: resetGlobalTools, saveTools: saveGlobalTools, saveWorkerRoute,
    saveScenarioRouting, officialAvailable, draft: globalDraft,
  } = global
  React.useEffect(() => {
    if (open) ensureMotionStyles(anchor.current)
  }, [open])
  const editable = (snapshot) => editing && (sessionEnabled ? session.state.storageReady : writable(snapshot))
  const pluginEditable = editable(plugin)
  const canChangeSession = editing && session.state?.storageReady === true && (sessionEnabled || globalConfigReady)
  const fieldScope = sessionEnabled ? `session:${sessionId}` : 'global'
  const sessionDraft = useConfigDraft({
    snapshot: session.state?.config ?? null,
    revisions: session.state?.revision ?? null,
    editable: pluginEditable && session.state?.storageReady === true,
    t,
    defaultTools: [...allowedSetOf({ ...plugin.value, [ALLOW_KEY]: null }, catalog)],
    resetToolsValue: null,
    commit: async ({ patch, revisions }) => (await session.write('setConfig', patch, revisions)) || null,
  })
  const draft = sessionEnabled ? sessionDraft : globalDraft
  const config = draft.preview
  const [showOrigins, setShowOrigins] = useOrigins()
  const activeWidth = panelWidth + (showOrigins ? originExtraWidth : 0)
  const [detailMode] = useDetailMode()
  const placement = usePanelPlacement(open, anchor, panel, probe, activeWidth, detailMode)

  const { mutatePlugin } = global

  // Session scope first: while "only this session" is on, every write goes to the
  // session Remote; otherwise the shared hook's global writer applies.
  const saveField = (key, value) => draft.stageField(key, value)

  const changeSession = async (on) => {
    if (!canChangeSession || globalBusy.current || on === sessionEnabled) return
    setSwitchError(null)
    clearSaveError()
    await Promise.resolve(scenarioRouting?.settle?.())
    const failure = await (sessionEnabled ? sessionDraft.flush() : globalDraft.flush())
    if (failure) {
      setSwitchError(failure)
      return
    }
    if (on) {
      const snapshot = readGlobalConfig()
      const pluginNow = orch.getSnapshot().value
      if (!Array.isArray(pluginNow?.[ALLOW_KEY])) delete snapshot.allowedTools
      else snapshot.allowedTools = namesOf(pluginNow, ALLOW_KEY)
      const writeFailure = await session.write('setConfig', snapshot)
      if (writeFailure) setSwitchError(writeFailure)
      return
    }
    setConfirmClearOpen(true)
  }
  const resetTools = () => draft.stageResetTools()
  const saveTools = (tools) => draft.stageTools(tools)
  const write = (route) => draft.stageWorkerRoute(route)
  const scenarioRouting = useScenarioModelRouting({
    scopeKey: fieldScope,
    enabled: config.scenarioRoutingEnabled,
    entries: config.scenarioRoutingEntries,
    workerRoute: config.workerRoute,
    editable: pluginEditable,
    onSave: (nextEnabled, nextEntries) => draft.stageScenarioRouting(nextEnabled, nextEntries),
    t,
  })
  const flushDraft = () => {
    const pending = scenarioRouting?.settle?.()
    return pending ? Promise.resolve(pending).then(() => draft.flush()) : draft.flush()
  }
  flushDraftRef.current = flushDraft
  React.useEffect(() => { setConfirmClearOpen(false); setSwitchError(null) }, [open, sessionId, sessionEnabled])

  const close = () => {
    setConfirmClearOpen(false)
    setScenarioModalOpen(false)
    setMoreOpen(false)
    setOpen(false)
    return flushDraftRef.current?.()
  }
  const closeMore = () => {
    setMoreOpen(false)
    const trigger = moreOpen === 'behavior' ? behaviorTrigger : moreTrigger
    trigger.current?.focus?.({ preventScroll: true })
    return flushDraftRef.current?.()
  }
  const closeScenarioModal = () => {
    setScenarioModalOpen(false)
    scenarioTrigger.current?.focus?.({ preventScroll: true })
    return flushDraftRef.current?.()
  }
  React.useEffect(() => {
    const doc = docOf(anchor.current)
    if (!open || !doc) return undefined
    const outside = (event) => {
      const target = event.target
      // A hint bubble is portalled to the body, so it is not inside any panel ref.
      if (target?.closest?.(HINT_TOOLTIP_SELECTOR)) return
      // A CustomSelect list is portalled to the body too: pressing one of its options
      // is a press inside the surface that owns the row, not an outside press.
      if (target?.closest?.(CUSTOM_SELECT_SELECTOR)) return
      const inside = [
        anchor, panel, workerList, scenarioList,
        moreTrigger, moreDialog, moreOverlay,
        scenarioTrigger, scenarioDialog, scenarioOverlay,
      ]
      if (confirmClearOpen) {
        if (!contains(confirmClearDialog, target) && !contains(confirmClearOverlay, target)) setConfirmClearOpen(false)
        return
      }
      if (inside.some((ref) => contains(ref, target))) return
      if (scenarioModalOpen) closeScenarioModal()
      else if (moreOpen) closeMore()
      else close()
    }
    const escape = (event) => {
      if (event.key !== 'Escape') return
      // An open CustomSelect owns Escape and closes itself.
      if (event.target?.closest?.(CUSTOM_SELECT_SELECTOR)) return
      // An open hint bubble owns Escape and closes itself.
      if (openHintTooltips > 0) return
      if (confirmClearOpen) {
        event.preventDefault()
        event.stopPropagation()
        setConfirmClearOpen(false)
        return
      }
      if (scenarioModalOpen) {
        if (scenarioList.current || scenarioDialog.current?.querySelector?.('[data-list="scenario-library"]')) return
        event.preventDefault()
        event.stopPropagation()
        closeScenarioModal()
        return
      }
      if (!moreOpen && (workerList.current || scenarioList.current ||
          event.target?.dataset?.customScenario === 'true' || event.target?.tagName === 'TEXTAREA' ||
          event.target?.type === 'text')) return
      event.preventDefault()
      event.stopPropagation()
      if (moreOpen) closeMore()
      else {
        close()
        anchor.current?.focus?.({ preventScroll: true })
      }
    }
    doc?.addEventListener?.('pointerdown', outside, true)
    doc?.addEventListener?.('keydown', escape, true)
    return () => {
      doc?.removeEventListener?.('pointerdown', outside, true)
      doc?.removeEventListener?.('keydown', escape, true)
    }
  }, [open, moreOpen, scenarioModalOpen, confirmClearOpen])

  const routeDisabled = !editable(worker) || groups === undefined || showLoading ||
    (!sessionEnabled && !officialAvailable)
  const modelRow = h(RouteRow, {
    key: 'worker:' + fieldScope,
    label: t('route.worker'),
    inline: true,
    route: fromSessionRoute(config.workerRoute),
    unsetLabel: t('route.follow'),
    groups: groups ?? [],
    disabled: routeDisabled,
    listRef: workerList,
    onChange: routeDisabled ? () => t('route.readonly') : write,
    agentPreset: config.workerAgentPreset ?? '',
    agentPresets,
    agentPresetDisabled: !pluginEditable,
    onAgentPresetChange: (value) => saveField(WORKER_AGENT_PRESET_KEY, value),
    forkConflict: config.delegateInheritContextEnabled === true && isIndependentAgentPreset(config.workerAgentPreset),
    hint: t(sessionEnabled ? 'route.sessionNote' : 'route.note'),
    t,
  })
  const draftProblem = draft.problem || draft.conflict || Object.values(draft.validationErrors).find(Boolean)
  return h(
    'span',
    { style: { display: 'inline-flex' } },
    h(
      'button',
      {
        ref: anchor,
        type: 'button',
        style: Object.assign({}, baseStyle, open ? onStyle : null),
        onClick: () => {
          if (open) close()
          else {
            void flushDraftRef.current?.()
            setOpen(true)
          }
        },
        title: t('route.title'),
        'aria-label': t('route.title'),
        'aria-haspopup': 'dialog',
        'aria-expanded': open,
      },
      h('span', null, t('route.button')),
    ),
    open ? h('span', { ref: probe, style: topInsetProbeStyle, 'aria-hidden': true }) : null,
    !open && draftProblem ? h('div', { style: alertStyle, role: 'alert' }, draftProblem) : null,
    open
      ? portalToBody(h(
          'div',
          {
            ref: panel,
            style: panelStyleOf(placement, activeWidth),
            role: 'dialog',
            'aria-label': t('route.title'),
            'data-panel': 'orchestrator-settings',
            'data-side': placement?.side,
          },
          h(
            'div',
            { style: { ...panelColumnStyle, flex: `${panelWidth - 234} 1 0px` } },
            h(SettingSwitch, {
              field: 'enabled',
              checked: config.enabled,
              disabled: !pluginEditable,
              onChange: (checked) => saveField('enabled', checked),
              label: t('route.enable'),
              hint: t('route.enableNote'),
            }),
            modelRow,
            h('div', { role: 'separator', style: sessionSeparatorStyle }),
            h(ScenarioRoutingSection, {
              routing: scenarioRouting,
              groups: groups ?? [],
              agentPresets,
              defaultAgentPreset: config.workerAgentPreset ?? '',
              sessionEnabled,
              manageTrigger: scenarioTrigger,
              modalOpen: scenarioModalOpen,
              onManage: () => {
                setMoreOpen(false)
                setScenarioModalOpen(true)
              },
              t,
            }),
            h('div', { role: 'separator', style: sessionSeparatorStyle }),
            showLoading ? h('div', null, t('route.loading')) : null,
            h('strong', null, t('behavior.title')),
            h('button', {
              ref: behaviorTrigger, type: 'button', 'data-section': 'subagent-behavior',
              className: 'dsh-orch-summary-bar', style: summaryBarStyle(true),
              'aria-haspopup': 'dialog', 'aria-expanded': moreOpen === 'behavior',
              onClick: () => { setScenarioModalOpen(false); setMoreOpen('behavior') },
            }, h('span', { 'data-summary-text': 'true', style: {
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0,
            } }, behaviorSummary(config, t)),
            h('span', { style: summaryActionStyle }, t('behavior.settings'),
              h('span', { className: 'dsh-orch-summary-arrow', 'aria-hidden': true }, '›'))),
            catalogProblem ? h('div', { style: alertStyle, role: 'alert' }, catalogProblem) : null,
            !moreOpen && !scenarioModalOpen && (draftProblem || saveError || switchError)
              ? h('div', { style: alertStyle, role: 'alert' }, draftProblem || saveError || switchError) : null,
            !sessionEnabled && (!writable(worker) || !writable(plugin))
              ? h('div', { style: hintStyle }, t('route.readonly'))
              : null,
            h('div', { role: 'separator', style: sessionSeparatorStyle }),
            detailMode === 'expanded'
              ? h(FormattedHint, { text: t(sessionEnabled ? 'route.sessionNote' : 'route.note') })
              : null,
            h(DetailModeToggle, { t }),
          ),
          h(AllowedToolsPanel, {
            showOrigins, setShowOrigins,
            key: sessionId,
            t,
            config,
            pluginValue: global.toolsValue,
            catalog,
            editable: pluginEditable,
            session,
            canChangeSession,
            onSessionChange: changeSession,
            moreTrigger,
            moreOpen: moreOpen === true,
            onMore: () => {
              setScenarioModalOpen(false)
              setMoreOpen(true)
            },
            saveTools,
            resetTools,
          }),
        ), anchor.current)
      : null,
    open && scenarioModalOpen
      ? h(ScenarioRoutingModal, {
          anchor: anchor.current, config, saveField,
          saveError: draftProblem || switchError || (sessionEnabled ? session.problem : saveError),
          overlayRef: scenarioOverlay,
          dialogRef: scenarioDialog,
          onClose: closeScenarioModal,
          routing: scenarioRouting,
          groups: groups ?? [],
          modelsLoading: groups === undefined || showLoading,
          scenarioList,
          agentPresets,
          delegateInheritContextEnabled: config.delegateInheritContextEnabled === true,
          sessionEnabled,
          t,
        })
      : null,
    open && moreOpen
      ? h(MoreSettingsPanel, {
          key: `${fieldScope}:${moreOpen}`,
          behavior: moreOpen === 'behavior',
          anchor: anchor.current,
          overlayRef: moreOverlay,
          dialogRef: moreDialog,
          onClose: closeMore,
          onOpenDigest,
          config,
          editable: pluginEditable,
          saveField, onValidityChange: draft.setFieldInvalid, onResetField: draft.resetField,
          problem: draftProblem || switchError || (sessionEnabled ? session.problem : saveError),
          t,
        })
      : null,
    open && confirmClearOpen ? h(SessionClearConfirmDialog, {
      anchor: anchor.current,
      overlayRef: confirmClearOverlay,
      dialogRef: confirmClearDialog,
      onCancel: () => setConfirmClearOpen(false),
      onConfirm: async () => {
        setConfirmClearOpen(false)
        const failure = await session.write('clear')
        if (failure) setSwitchError(failure)
      },
      t,
    }) : null,
  )
}

/**
 * The shared global-configuration chain behind both surfaces: the conversation panel and
 * the plugin detail page. It reads the two host config scopes, resolves the live tool
 * catalog and the model catalog, and serializes every global write through one busy guard
 * so a second edit cannot race the first.
 *
 * Session-only behaviour stays with the caller: this hook never touches a session Remote.
 *
 * @param {{ t: (key: string) => string, scopes: { worker: object, orch: object }, orch: object,
 *   loadCatalog?: () => Promise<unknown>, loadAgentPresets?: () => Promise<unknown>,
 *   modelDirectories?: object, sessionId?: string, active: boolean, blocked?: boolean }} options
 *   `active` gates the catalog and preset loads; `blocked` reports an outer busy state
 *   (a session read or write in flight) that must stop global writes.
 * @returns {object} Snapshots, derived global config, catalog state and global write helpers.
 */
function useGlobalSettings({
  t, scopes, orch, loadCatalog, loadAgentPresets, modelDirectories, sessionId, active,
  blocked = false,
}) {
  const [fallbackGroups, setFallbackGroups] = React.useState(undefined)
  const [catalogError, setCatalogError] = React.useState(null)
  const [saveError, setSaveError] = React.useState(null)
  const [globalSaving, setGlobalSaving] = React.useState(false)
  const globalBusy = React.useRef(false)
  const loader = React.useRef(loadCatalog)
  loader.current = loadCatalog
  const worker = useScope(scopes.worker)
  const plugin = useScope(orch)
  const rememberedCatalog = React.useRef([])
  const official = useOfficialModel(scopes.official)
  const live = useLiveRead(scopes.toolCatalog, active && 'tools')
  const legacyCatalog = catalogFor(plugin.value, rememberedCatalog.current)
  if (legacyCatalog.length) rememberedCatalog.current = legacyCatalog
  const catalog = live?.catalog ?? legacyCatalog
  const toolsValue = live ? { ...plugin.value, toolCatalog: live.catalog, toolOrigins: live.origins } : plugin.value
  const globalConfig = createGlobalSnapshot(plugin.value, worker.value, catalog, official)
  const editing = !blocked && !globalSaving
  const pluginEditable = editing && writable(plugin)
  const officialAvailable = officialSnapshot(scopes.official) !== undefined
  const globalConfigReady = [worker, plugin].every((snapshot) => snapshot.status === 'ready')
  const directory = resolveModelDirectory(modelDirectories, sessionId)
  const directoryState = useModelDirectory(directory)
  const usingDirectory = directory !== undefined
  const groups = usingDirectory ? directoryState.groups : fallbackGroups
  const catalogProblem = usingDirectory ? directoryState.error : catalogError
  const roster = useAgentPresetRoster(loadAgentPresets, active)
  // A host that offers no loader at all degrades to the shipped rows instead of an error.
  const presetsUnavailable = active && typeof loadAgentPresets !== 'function'

  const partialDraft = () => {
    const pluginNow = orch.getSnapshot()
    const workerNow = scopes.worker.getSnapshot()
    const officialNow = scopes.official?.getSnapshot?.()
    return {
      error: t('draft.partialSave'),
      savedSnapshot: createGlobalSnapshot(pluginNow.value, workerNow.value, catalog, officialNow),
      nextRevisions: { plugin: pluginNow.revision, worker: workerNow.revision, official: officialNow?.revision ?? null },
    }
  }
  const commitDraft = async ({ snapshot, patch, revisions }) => {
    const operations = globalDraftOps(snapshot, patch, plugin.value, catalog)
    let wrote = false
    if (operations.length) {
      const current = orch.getSnapshot()
      if (!writable(current)) return t('route.readonly')
      let ok
      try { ok = await orch.mutate(operations, revisions.plugin) } catch (error) { return error?.message || t('route.saveFailed') }
      const persisted = globalDraftPatchPersisted(orch.getSnapshot().value, scopes.worker.getSnapshot().value,
        catalog, officialSnapshot(scopes.official), snapshot, patch)
      if (ok === false || !persisted) return t('route.saveFailed')
      wrote = true
    }
    const routeChange = Object.prototype.hasOwnProperty.call(patch, 'workerRoute')
      ? globalDraftRouteChange(snapshot, patch) : null
    if (routeChange?.officialChanged) {
      const official = officialSnapshot(scopes.official)
      const revision = revisions.official ?? official?.revision
      if (!official || revision === undefined || revision === null || typeof scopes.official?.mutate !== 'function') {
        return wrote ? partialDraft() : t('route.readonly')
      }
      let result
      try { result = await scopes.official.mutate([routeChange.officialOp], revision) } catch (error) {
        return wrote ? partialDraft() : error?.message || t('route.saveFailed')
      }
      const saved = officialSnapshot(scopes.official)
      const actual = saved?.value?.defaultModel
      const follow = routeChange.officialOp.op === 'unset'
      const verified = result !== false && saved && (follow ? actual === undefined
        : actual?.provider === routeChange.officialOp.value.provider && actual?.model === routeChange.officialOp.value.model)
      if (!verified) return wrote ? partialDraft() : t('route.saveFailed')
      wrote = true
    }
    if (routeChange?.effortChanged) {
      const workerNow = scopes.worker.getSnapshot()
      if (!writable(workerNow)) return wrote ? partialDraft() : t('route.readonly')
      const change = effortOp(WORKER.fields, routeChange.effort)
      let ok
      try { ok = await scopes.worker.mutate([change], revisions.worker) } catch (error) {
        return wrote ? partialDraft() : error?.message || t('route.saveFailed')
      }
      const stored = scopes.worker.getSnapshot().value
      if (ok === false || stored?.[WORKER.fields.effort] !== routeChange.effort) {
        return wrote ? partialDraft() : t('route.saveFailed')
      }
    }
    return null
  }
  const draftDefaultTools = [...allowedSetOf({ ...plugin.value, [ALLOW_KEY]: null }, catalog)]
  const draft = useConfigDraft({
    snapshot: globalConfig,
    revisions: { plugin: plugin.revision, worker: worker.revision, official: official?.revision ?? null },
    editable: pluginEditable,
    t,
    defaultTools: draftDefaultTools,
    resetToolsValue: draftDefaultTools,
    commit: commitDraft,
  })

  React.useEffect(() => {
    if (usingDirectory || !active) return undefined
    let live = true
    setCatalogError(null)
    Promise.resolve().then(() => {
      if (typeof loader.current !== 'function') throw new Error('model catalog loader unavailable')
      return loader.current()
    }).then(
      (response) => {
        if (!live) return
        if (response?.ok === true && Array.isArray(response.value?.groups)) {
          setFallbackGroups(response.value.groups)
          return
        }
        setCatalogError(t('route.catalogFailed'))
      },
      () => {
        if (live) setCatalogError(t('route.catalogFailed'))
      },
    )
    return () => {
      live = false
    }
  }, [active, usingDirectory])

  const runGlobal = async (operation, fallbackMessage, { reportError = true } = {}) => {
    if (!editing || globalBusy.current) return t('route.readonly')
    globalBusy.current = true
    setGlobalSaving(true)
    setSaveError(null)
    try {
      const failure = await operation()
      if (reportError) setSaveError(failure)
      return failure
    } catch (error) {
      const failure = error?.message || fallbackMessage
      if (reportError) setSaveError(failure)
      return failure
    } finally {
      globalBusy.current = false
      setGlobalSaving(false)
    }
  }

  const mutatePlugin = (
    operations, confirm = () => true, failure = t('route.saveFailed'), options,
  ) => runGlobal(async () => {
    const current = orch.getSnapshot()
    if (!writable(current)) return t('route.readonly')
    const result = await orch.mutate(operations(current.value), current.revision)
    return result !== false && confirm(orch.getSnapshot().value) ? null : failure
  }, failure, options)

  const saveField = (key, value, options) => {
    if (!pluginEditable || globalBusy.current) return t('route.readonly')
    const normalized = key === WORKER_AGENT_PRESET_KEY && typeof value === 'string' ? value.trim() : value
    return mutatePlugin(
      () => [{ op: 'set', path: [key], value: normalized }],
      (current) => key === WORKER_AGENT_PRESET_KEY
        ? workerAgentPresetOf(current) === normalized
        : key === 'workerFallbackRoutes' ? JSON.stringify(current?.[key]) === JSON.stringify(normalized)
          : current?.[key] === normalized,
      t('route.saveFailed'),
      options,
    )
  }

  const readGlobalConfig = () => {
    const value = orch.getSnapshot().value
    return createGlobalSnapshot(value, scopes.worker.getSnapshot().value,
      live?.catalog ?? catalogFor(value, rememberedCatalog.current), officialSnapshot(scopes.official))
  }
  const resetTools = () => pluginEditable && mutatePlugin(resetAllowOps)
  const saveTools = (tools) => pluginEditable &&
    mutatePlugin((value) => allowOps(tools, value, live?.catalog ?? catalogFor(value, rememberedCatalog.current)))
  const saveWorkerRoute = (route) => {
    if (!editing || globalBusy.current) return undefined
    return runGlobal(() => saveDefaultModel(scopes, route, t), t('route.saveFailed'))
  }
  const saveScenarioRouting = (nextEnabled, nextEntries) => mutatePlugin(() => [
    { op: 'set', path: ['scenarioRoutingEnabled'], value: nextEnabled },
    { op: 'set', path: ['scenarioRoutingEntries'], value: nextEntries },
  ], (current) => current?.scenarioRoutingEnabled === nextEnabled,
  t('route.saveFailed'), { reportError: false })

  const showLoading = catalogProblem === null && (
    groups === undefined || (usingDirectory && directoryState.loading && groups.length === 0)
  )
  return {
    worker, plugin, toolsValue, catalog, globalConfig, groups, catalogProblem, showLoading,
    modelsLoading: groups === undefined || showLoading,
    agentPresets: roster.presets,
    presetsFailed: roster.failed || presetsUnavailable,
    editing: editing && !draft.saving, pluginEditable: pluginEditable && !draft.saving, globalConfigReady,
    officialAvailable,
    saving: globalSaving || draft.saving,
    saveError,
    clearSaveError: () => setSaveError(null),
    globalBusy,
    mutatePlugin, saveField, readGlobalConfig, resetTools, saveTools, saveWorkerRoute,
    saveScenarioRouting, draft,
  }
}

/** Fill `{name}` placeholders in a dictionary template; unknown names stay literal. */
function fillTemplate(template, values) {
  return typeof template === 'string'
    ? template.replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(values, name) ? String(values[name]) : match)
    : String(template)
}
