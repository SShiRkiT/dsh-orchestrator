const circledPlusStyle = {
  display: 'inline-grid',
  boxSizing: 'border-box',
  placeItems: 'center',
  flex: '0 0 auto',
  width: '16px',
  height: '16px',
  border: '1px solid currentColor',
  borderRadius: '50%',
  lineHeight: 1,
}
const MOTION_STYLE_ID = 'dsh-orchestrator-client-motion'
const MOTION_CSS = [
  '@keyframes dsh-orch-overlay-in { from { opacity: 0; } to { opacity: 1; } }',
  '@keyframes dsh-orch-hint-in { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: translateY(0); } }',
  '@keyframes dsh-orch-modal-in { from { opacity: 0; transform: scale(0.97); } to { opacity: 1; transform: scale(1); } }',
  '.dsh-orch-overlay { animation: dsh-orch-overlay-in 160ms cubic-bezier(0.2, 0, 0, 1) both; }',
  '.dsh-orch-modal { animation: dsh-orch-modal-in 180ms cubic-bezier(0.2, 0, 0, 1) both; }',
  '.dsh-orch-summary-bar { transition: opacity 150ms cubic-bezier(0.2, 0, 0, 1), transform 120ms cubic-bezier(0.2, 0, 0, 1); }',
  '.dsh-orch-hint-bubble { animation: dsh-orch-hint-in 140ms cubic-bezier(0.2, 0, 0, 1) both; }',
  '.dsh-orch-hint-trigger { transition: opacity 120ms cubic-bezier(0.2, 0, 0, 1), transform 120ms cubic-bezier(0.2, 0, 0, 1); }',
  '.dsh-orch-hint-trigger:hover, .dsh-orch-hint-trigger:focus-visible { opacity: 1; transform: scale(1.08); }',
  '.dsh-orch-summary-bar:hover { border-color: var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent)); }',
  '.dsh-orch-summary-bar:hover .dsh-orch-summary-arrow { transform: translateX(2px); }',
  '.dsh-orch-summary-bar:active { transform: scale(0.985); }',
  '.dsh-orch-copy-row:hover, .dsh-orch-copy-row:focus-within { background: var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 8%, transparent)); }',
  '@container (max-width: 430px) {',
  '  .dsh-orch-scenario-library { left: 0 !important; }',
  '  .dsh-orch-custom-header { grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr) !important; }',
  '  .dsh-orch-custom-header > :first-child, .dsh-orch-custom-header > [data-field="scenario-type"] { grid-column: 1 / -1; }',
  '  .dsh-orch-custom-header > button { white-space: normal !important; height: auto !important; min-height: 28px; overflow-wrap: anywhere; }',
  '}',
  '.dsh-orch-summary-arrow { display: inline-block; transition: transform 140ms cubic-bezier(0.2, 0, 0, 1); }',
  '.dsh-orch-list-row, .dsh-orch-segment-btn, .dsh-orch-preset-chip { transition: opacity 140ms cubic-bezier(0.2, 0, 0, 1), transform 120ms cubic-bezier(0.2, 0, 0, 1); }',
  '.dsh-orch-list-row:active, .dsh-orch-segment-btn:active, .dsh-orch-preset-chip:active { transform: scale(0.985); }',
  '@media (max-width: 640px) {',
  '  .dsh-orch-routing-body { grid-template-columns: minmax(0, 1fr) !important; grid-template-rows: minmax(140px, 36%) minmax(0, 1fr); overflow-y: auto !important; }',
  '}',
  '@media (prefers-reduced-motion: reduce) {',
  '  .dsh-orch-overlay, .dsh-orch-modal, .dsh-orch-hint-bubble { animation: none !important; }',
  // The knob is positioned by its own transform, so reduced motion only stops the easing
  // between the two ends and an ON switch keeps sitting at the right end of its track.
  '  [data-switch] > span { transition: none !important; }',
  '  .dsh-orch-summary-bar, .dsh-orch-summary-arrow, .dsh-orch-list-row, .dsh-orch-segment-btn, .dsh-orch-preset-chip, .dsh-orch-hint-trigger { transition: none !important; transform: none !important; }',
  '}',
].join('\n')

/**
 * Keep one current stylesheet per document. A no-op outside a browser host, so the same
 * components still render in a unit-test runtime that has no document head.
 * @param {string} id Element id of the style tag.
 * @param {string} css Stylesheet text.
 * @returns {void}
 */
function injectStyleSheet(id, css, node) {
  const doc = docOf(node)
  if (!doc || !doc.head || typeof doc.createElement !== 'function') return
  const existing = doc.getElementById?.(id)
  if (existing) {
    if (existing.textContent !== css) existing.textContent = css
    return
  }
  const style = doc.createElement('style')
  style.id = id
  style.textContent = css
  doc.head.appendChild?.(style)
}

/**
 * Inject GPU-only CSS transitions and reduced-motion rules once in a browser host.
 * @returns {void}
 */
function ensureMotionStyles(node) {
  injectStyleSheet(MOTION_STYLE_ID, MOTION_CSS, node)
}

// The plugin page needs breakpoints, which an inline style cannot express. Layout and the
// (GPU-only) card fade live in this one injected sheet; every colour stays on the host's
// `--dsw-alias-*` tokens in the inline styles beside it.
const PLUGIN_PAGE_STYLE_ID = 'dsh-orchestrator-plugin-page'
const PLUGIN_PAGE_CSS = [
  '.dsh-orch-page { box-sizing: border-box; width: 100%; max-width: 960px; margin: 0 auto; padding: 4px 0 16px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }',
  '.dsh-orch-page-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px 16px; align-items: start; }',
  '.dsh-orch-page-switches { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px 16px; align-items: start; }',
  // `min(220px, 100%)` keeps a narrow container from being forced wider than itself.
  '.dsh-orch-page-tools { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(220px, 100%), 1fr)); gap: 2px 10px; align-content: start; }',
  // The card carries live controls (selects, inputs, checkboxes) and anchors the row's
  // fixed dropdown, so it never moves: a hover/active transform would shake the whole card
  // on every click and shift that anchor. Only the opacity fade stays.
  '.dsh-orch-page-card { transition: opacity 160ms cubic-bezier(0.2, 0, 0, 1); }',
  '.dsh-orch-page-save { transition: opacity 140ms cubic-bezier(0.2, 0, 0, 1), transform 140ms cubic-bezier(0.2, 0, 0, 1); }',
  '@media (max-width: 720px) {',
  '  .dsh-orch-page { gap: 10px; }',
  '  .dsh-orch-page-grid, .dsh-orch-page-switches { grid-template-columns: minmax(0, 1fr); }',
  '}',
  '@media (prefers-reduced-motion: reduce) {',
  '  .dsh-orch-page-card { transition: none !important; transform: none !important; }',
  '  .dsh-orch-page-save { transition: none !important; transform: none !important; }',
  '}',
].join('\n')

/**
 * Inject the plugin page stylesheet (and the shared motion sheet) once in a browser host.
 * @returns {void}
 */
function ensurePluginPageStyles(node) {
  ensureMotionStyles(node)
  injectStyleSheet(PLUGIN_PAGE_STYLE_ID, PLUGIN_PAGE_CSS, node)
}

const subtleHairline = '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 8%, transparent))'
const mintAccent = switchAccent
const microLabelStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '6px',
  fontSize: '11px',
  lineHeight: 1.2,
  color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
  fontWeight: 500,
  whiteSpace: 'nowrap',
}
const ptcBadgeStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: '16px',
  padding: '0 5px',
  borderRadius: '999px',
  border: '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 42%, transparent)',
  background: 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 14%, transparent)',
  color: 'var(--dsw-alias-label-primary, inherit)',
  fontSize: '10px',
  fontWeight: 600,
  letterSpacing: '0.03em',
  lineHeight: 1,
  flex: 'none',
}
const scopeBadgeStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  height: '20px',
  padding: '0 8px',
  borderRadius: '999px',
  border: subtleHairline,
  background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 4%, transparent))',
  color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
  fontSize: '11px',
  fontWeight: 500,
  lineHeight: 1,
}
const forkNoticeStyle = {
  fontSize: '11px',
  lineHeight: 1.35,
  color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
  background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 4%, transparent))',
  border: subtleHairline,
  borderRadius: '6px',
  padding: '4px 8px',
}

function PtcBadge() {
  return h('span', { 'data-badge': 'ptc', style: ptcBadgeStyle }, 'PTC')
}

/**
 * Format one host preset entry as a readable option label.
 * @param {{ id: string, name?: string, description?: string, broken?: string }} preset
 * @param {(key: string) => string} t
 * @returns {string}
 */
function formatAgentPresetOptionLabel(preset, t) {
  const base = preset.name || preset.id
  const withPtc = isPtcPreset(preset) && !/ptc/i.test(base) ? `${base} (PTC)` : base
  return preset.broken ? `${withPtc} (${t('route.presetBroken')})` : withPtc
}

/**
 * Resolve display metadata for a stored agentPreset id against the live roster.
 * @param {string} id
 * @param {{ id: string, name?: string, description?: string, broken?: string }[]} presets
 * @returns {{ label: string, ptc: boolean }}
 */
function resolveAgentPresetDisplay(id, presets = []) {
  const found = presets.find((item) => item.id === id)
  if (found) return { label: found.name || found.id, ptc: isPtcPreset(found) }
  return { label: id, ptc: isPtcPreset(id) }
}

/**
 * A themed dropdown that replaces a native <select>: the host cannot theme a native
 * popup or its options, so every select here renders its own listbox.
 *
 * The list is portalled to the body (the popovers and modals that host these rows clip
 * their children), painted above the secondary modals, and flipped upward when the row
 * sits near the bottom of the window. Both the trigger and the list carry
 * `data-custom-select`, so a press or an Escape inside them never counts as an outside
 * press for the surface that owns the row.
 *
 * @param {{ value: string | number, options: { value: string, label: string, disabled?: boolean }[],
 *   disabled?: boolean, ariaLabel: string, dataField?: string, width?: string,
 *   opacity?: number, onChange: (value: string) => unknown }} props
 */
function CustomSelect({
  value, options = [], disabled = false, ariaLabel, dataField, width, opacity, onChange,
}) {
  const [open, setOpen] = React.useState(false)
  const [active, setActive] = React.useState(-1)
  const [placement, setPlacement] = React.useState(null)
  const trigger = React.useRef(null)
  const list = React.useRef(null)
  const optionNodes = React.useRef([])
  const current = String(value ?? '')
  const selectedIndex = options.findIndex((item) => item.value === current)
  const selected = selectedIndex >= 0 ? options[selectedIndex] : null
  const enabled = options.flatMap((item, index) => (item.disabled ? [] : [index]))
  const initialIndex = selectedIndex >= 0 && !options[selectedIndex].disabled
    ? selectedIndex
    : (enabled[0] ?? -1)
  // A stored value the options no longer list (an old retry limit, a retired effort)
  // stays readable on the trigger and can be replaced, instead of blanking the row.
  const triggerLabel = selected
    ? selected.label
    : current !== '' ? current : (options[0]?.label ?? '')

  const dismiss = (restoreFocus = false) => {
    setOpen(false)
    setActive(-1)
    if (restoreFocus) trigger.current?.focus?.({ preventScroll: true })
  }
  const show = (index = initialIndex) => {
    setActive(index)
    setOpen(true)
  }
  const choose = (index) => {
    const item = options[index]
    if (!item || item.disabled) return undefined
    dismiss(true)
    if (item.value === current) return undefined
    return onChange(item.value)
  }
  const step = (direction) => {
    if (enabled.length === 0) return undefined
    const at = enabled.indexOf(active)
    const next = at === -1
      ? (direction > 0 ? enabled[0] : enabled[enabled.length - 1])
      : enabled[(at + direction + enabled.length) % enabled.length]
    setActive(next)
    const node = optionNodes.current[next]
    const box = list.current
    node?.focus?.({ preventScroll: true })
    if (!node || !box) return undefined
    const top = node.offsetTop
    const bottom = top + node.offsetHeight
    if (top < box.scrollTop) box.scrollTop = top
    else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight
    return undefined
  }
  const onKeyDown = (event) => {
    const { key } = event
    if (key === 'Escape') {
      if (!open) return undefined
      event.preventDefault()
      event.stopPropagation()
      dismiss(true)
      return undefined
    }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      if (!open) show(key === 'ArrowDown' ? initialIndex : (enabled[enabled.length - 1] ?? initialIndex))
      else step(key === 'ArrowDown' ? 1 : -1)
      return undefined
    }
    if (key === 'Enter' || key === ' ') {
      if (!open) {
        event.preventDefault()
        show()
        return undefined
      }
      if (key === 'Enter' && active >= 0) {
        event.preventDefault()
        event.stopPropagation()
        choose(active)
      }
      return undefined
    }
    return undefined
  }

  useLayoutEffect(() => {
    if (!open) return undefined
    const win = winOf(trigger.current)
    if (!win) return undefined
    optionNodes.current[active >= 0 ? active : initialIndex]?.focus?.({ preventScroll: true })
    const measure = () => {
      const rect = trigger.current?.getBoundingClientRect?.()
      setPlacement(popupPlacement(rect, win.innerHeight, { minimum: 0 }))
    }
    measure()
    win.addEventListener?.('resize', measure)
    win.addEventListener?.('scroll', measure, true)
    return () => {
      win.removeEventListener?.('resize', measure)
      win.removeEventListener?.('scroll', measure, true)
    }
  }, [open])
  React.useEffect(() => {
    const doc = docOf(trigger.current)
    if (!open || !doc) return undefined
    const outside = (event) => {
      if (contains(trigger, event.target) || contains(list, event.target)) return
      // A hint bubble is portalled to the body, so pressing inside it is not "outside".
      if (event.target?.closest?.(HINT_TOOLTIP_SELECTOR)) return
      dismiss()
    }
    doc?.addEventListener?.('pointerdown', outside, true)
    return () => doc?.removeEventListener?.('pointerdown', outside, true)
  }, [open])
  React.useEffect(() => {
    if (disabled && open) dismiss()
  }, [disabled])

  const listbox = open ? h('div', {
    ref: list,
    role: 'listbox',
    'aria-label': ariaLabel,
    'data-custom-select': 'listbox',
    'data-side': placement?.side,
    style: customSelectListStyleOf(placement),
    onKeyDown,
    onBlur: (event) => {
      if (!contains(list, event.relatedTarget) && !contains(trigger, event.relatedTarget)) dismiss()
    },
  }, options.map((item, index) => h('button', {
    key: item.value,
    ref: (node) => { optionNodes.current[index] = node },
    type: 'button',
    role: 'option',
    tabIndex: -1,
    'data-value': item.value,
    'aria-selected': item.value === current,
    disabled: Boolean(item.disabled),
    style: optionStyle(active === index, item.value === current),
    onMouseEnter: () => { if (!item.disabled) setActive(index) },
    onClick: () => choose(index),
  }, item.label))) : null
  return h(React.Fragment ?? 'div', null,
    h('button', {
      ref: trigger,
      type: 'button',
      style: {
        ...modelButtonStyle,
        width: width ?? '100%',
        height: '28px',
        opacity: opacity ?? 1,
        cursor: disabled ? 'default' : 'pointer',
      },
      disabled,
      'aria-haspopup': 'listbox',
      'aria-expanded': open,
      'aria-label': ariaLabel,
      'data-custom-select': 'trigger',
      'data-field': dataField,
      'data-value': current,
      onKeyDown,
      onClick: () => (open ? dismiss() : show()),
    },
      h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, triggerLabel),
      h('span', { 'aria-hidden': true, style: { color: 'var(--dsw-alias-label-tertiary, inherit)', flex: 'none' } }, open ? '▴' : '▾')),
    portalToBody(listbox, trigger.current),
  )
}

/**
 * Theme-aware dropdown for default subagent or per-scenario agentPreset overrides.
 * @param {{ value: string, presets: object[], disabled: boolean, ariaLabel: string,
 *   dataField: string, includeFollowDefault?: boolean, onChange: (value: string) => unknown,
 *   t: (key: string) => string }} props
 */
function AgentPresetSelect({
  value, presets = [], disabled, ariaLabel, dataField, includeFollowDefault = false, onChange, t,
}) {
  const normalized = typeof value === 'string' ? value.trim() : ''
  const known = normalized === '' ||
    (includeFollowDefault && normalized === INHERIT_AGENT_PRESET_SENTINEL) ||
    presets.some((item) => item.id === normalized)
  const options = [
    ...(includeFollowDefault
      ? [
          { value: '', label: t('scenarioRouting.presetFollowDefault') },
          { value: INHERIT_AGENT_PRESET_SENTINEL, label: t('scenarioRouting.presetForceInherit') },
        ]
      : [{ value: '', label: t('route.presetInherit') }]),
    // A saved id the live roster no longer lists stays visible and replaceable.
    ...(!known && normalized !== ''
      ? [{ value: normalized,
          label: isPtcPreset(normalized) && !/ptc/i.test(normalized) ? `${normalized} (PTC)` : normalized }]
      : []),
    ...presets.map((preset) => ({
      value: preset.id,
      label: formatAgentPresetOptionLabel(preset, t),
      disabled: Boolean(preset.broken),
    })),
  ]
  return h(CustomSelect, { value: normalized, options, disabled, ariaLabel, dataField, onChange })
}
