
const h = React.createElement
const panelBorder = '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))'
const popoverSurface = {
  boxSizing: 'border-box',
  borderRadius: '12px',
  border: panelBorder,
  background: 'var(--dsw-alias-bg-layer-2, Canvas)',
  color: 'var(--dsw-alias-label-primary, CanvasText)',
  boxShadow: '0 12px 32px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 30%, transparent)',
  fontSize: '12px',
}
const panelWidth = 734
const expandedPanelWidth = 734
const originExtraWidth = 176
// The wider left column extends left of the trigger while the tools stay
// to its right; both columns remain inside the viewport's safe margins.
const panelStyle = {
  ...popoverSurface,
  position: 'fixed',
  zIndex: 1090,
  width: `min(${panelWidth}px, calc(100vw - 16px))`,
  display: 'flex',
  alignItems: 'stretch',
  overflow: 'hidden',
  visibility: 'hidden',
}
const topInsetProbeStyle = {
  position: 'absolute',
  visibility: 'hidden',
  pointerEvents: 'none',
  width: 0,
  height: 'var(--dsh-frame-overlay-top, 0px)',
}
const headingRowStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }
const sessionSeparatorStyle = { borderTop: panelBorder, marginBlock: '2px' }
const moreOverlayStyle = {
  position: 'fixed',
  inset: 0,
  zIndex: 1110,
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: '16px',
  paddingTop: 'max(16px, calc(var(--dsh-frame-overlay-top, 0px) + 12px))',
  overflow: 'hidden',
  background: 'var(--dsw-alias-bg-mask-1, color-mix(in srgb, black 45%, transparent))',
  backdropFilter: 'var(--dsw-mask-blur, none)',
}
const morePanelStyle = {
  ...popoverSurface,
  width: 'min(100%, 400px)',
  height: 'auto',
  maxHeight: 'calc(100vh - var(--dsh-frame-overlay-top, 0px) - 32px)',
  minHeight: 0,
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  alignContent: 'start',
  gap: '12px',
  padding: '14px',
  overflowY: 'auto',
  overflowX: 'hidden',
  overscrollBehavior: 'contain',
  boxSizing: 'border-box',
}

// Host nodes may live in the parent document of an isolated script frame.
function docOf(node) {
  return node?.ownerDocument ?? globalThis.document
}

function winOf(node) {
  return docOf(node)?.defaultView ?? globalThis.window
}

function portalToBody(node, anchor) {
  const doc = docOf(anchor)
  if (node === null || typeof ReactDOM?.createPortal !== 'function' || !doc?.body) return node
  return ReactDOM.createPortal(node, doc.body)
}
const panelColumnStyle = {
  flex: '500 1 0px',
  minWidth: 0,
  minHeight: 0,
  padding: '12px',
  display: 'grid',
  // One column pinned to the column's own width: with the implicit `auto` track a vertical
  // scrollbar ate ~15px and the grid then overflowed sideways, which is what drew a
  // horizontal scrollbar along the bottom of the left column.
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: '8px',
  alignContent: 'start',
  boxSizing: 'border-box',
  // Only reachable under the `maxHeight` guard above, where the column is shorter than
  // its own grid content. Vertical only: the grid track above keeps the width in check.
  overflowY: 'auto',
  overflowX: 'hidden',
  // The divider is the original panel's own outline, kept as its right border.
  borderRight: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
}
const allowedColumnStyle = {
  flex: '232 1 0px',
  minWidth: 0,
  overflow: 'hidden auto',
  padding: '12px',
  display: 'flex',
  flexDirection: 'column',
  gap: '8px',
  minHeight: 0,
  boxSizing: 'border-box',
  // `contain: size` is the load-bearing part. The popover is a row flex box with an auto
  // height, so it sizes its cross axis from the children's intrinsic heights, and CSS
  // Flexbox §9.9.1 measures a column container's intrinsic main size from the children's
  // max-content contributions: neither `flex-basis: 0` nor `height: 0` stops fifty tool
  // rows from reporting ~1400px there. Size containment makes this column measure its
  // own height as 0 (padding only) during that pass, so the left column alone decides the
  // popover height; the stretch alignment then hands the column that exact height, and
  // the row stack inside scrolls.
  contain: 'size',
}
// The rows live in a card that mirrors the model dropdown: a search row on top and a
// scrolling option list under it.
//
// The card grows into whatever height the stretched column is given and never reports a
// content height of its own: `flex: 1 1 0px` (a definite basis, not a percentage, so it
// cannot degrade to `content` while the column's height is still indefinite) plus the
// size containment repeated here keep a fifty-tool catalog from stretching the popover.
const allowedListBoxStyle = {
  display: 'flex',
  flexDirection: 'column',
  gap: '4px',
  padding: '6px',
  borderRadius: '10px',
  border: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
  background: 'var(--dsw-alias-bg-layer-1, transparent)',
  flex: '1 1 0px',
  minHeight: '84px',
  boxSizing: 'border-box',
  contain: 'size',
}
const allowedListStyle = {
  display: 'grid',
  // One column pinned to the box's own width: an implicit `auto` track would be sized
  // by the longest unbreakable tool name and scroll the list sideways.
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: '2px',
  alignContent: 'start',
  // Same reasoning one level down: a zero pixel basis keeps the row stack out of the
  // card's intrinsic height, and the rows scroll inside it instead.
  flex: '1 1 0px',
  minHeight: 0,
  overflowY: 'auto',
  paddingRight: '2px',
  contain: 'size',
}
// One row per tool: the checkbox leads, so a long tool name can never push it out of
// the 232px column; the name then takes whatever width is left and ellipsises.
const allowedRowStyle = (allowed) => ({
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  padding: '4px 8px',
  borderRadius: '6px',
  cursor: 'pointer',
  fontWeight: allowed ? 600 : 400,
  // The row is a grid item with an automatic minimum size, which long content would
  // otherwise widen past the column; zero lets the name truncate instead.
  minWidth: 0,
})
const allowedNameStyle = {
  flex: '1 1 auto',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}
const allowedCheckboxStyle = (editable) => ({
  flex: 'none',
  margin: 0,
  cursor: editable ? 'pointer' : 'default',
  accentColor: 'var(--dsw-alias-brand-primary, currentColor)',
})
const ORIGIN_KEY = 'dsh-orchestrator:show-tool-origins'
function useOrigins() {
  const [show, setShow] = React.useState(() => {
    try { return detailModeStorage()?.getItem(ORIGIN_KEY) === '1' } catch { return false }
  })
  return [show, (checked) => {
    setShow(checked)
    try { detailModeStorage()?.setItem(ORIGIN_KEY, checked ? '1' : '0') } catch { /* Optional preference. */ }
  }]
}

function originToggle(t, checked, onChange) {
  return h('div', { style: { ...headingRowStyle, flexWrap: 'wrap' }, 'data-action': 'tool-origins' },
    h('span', null, t('allowed.origins')),
    h(EnableSwitch, { label: t('allowed.origins'), checked, onChange, disabled: false }))
}

function originMap(value, visible) {
  if (!visible || !Array.isArray(value?.toolOrigins) || !value.toolOrigins.length) return null
  const map = new Map()
  if (visible && Array.isArray(value?.toolOrigins)) {
    for (const row of value.toolOrigins) {
      if (typeof row?.name === 'string' && typeof row.provider === 'string' && row.provider.trim()) {
        map.set(row.name, row.provider.trim())
      }
    }
  }
  return map
}

function originLabel(origins, name, t) {
  const provider = origins ? origins.get(name) ?? t('allowed.unknown') : t('allowed.pending')
  return h('span', { title: provider, 'data-origin': name, style: {
    ...allowedNameStyle, flex: '0 1 44%', textAlign: 'right', marginInlineStart: 'auto',
    color: 'var(--dsw-alias-label-secondary, inherit)', fontWeight: 400, fontSize: '11px',
  } }, provider)
}
const resetLinkStyle = (enabled) => ({
  border: 'none',
  background: 'transparent',
  color: enabled ? 'var(--dsw-alias-link, var(--dsw-alias-brand-primary, currentColor))' : 'var(--dsw-alias-label-tertiary, inherit)',
  font: 'inherit',
  fontSize: '11px',
  padding: 0,
  cursor: enabled ? 'pointer' : 'default',
  flex: 'none',
})
// Follow the host's accent and border tokens in both themes.
// The accent follows the host's link token first: a host that only publishes a
// link colour still gets a readable ON track and focus ring.
const switchAccent = 'var(--dsw-alias-link, var(--dsw-alias-brand-primary, currentColor))'
const switchTrackStyle = (on, focused, disabled) => ({
  boxSizing: 'border-box',
  position: 'relative',
  display: 'block',
  width: '36px',
  height: '20px',
  padding: '2px',
  borderRadius: '999px',
  background: on
    ? switchAccent
    : 'var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 26%, transparent))',

  boxShadow: focused ? `0 0 0 2px ${switchAccent}` : 'none',
  opacity: disabled ? 0.5 : 1,
})

const switchKnobStyle = (on) => ({
  display: 'block',
  width: '16px',
  height: '16px',
  borderRadius: '50%',
  background: on
    ? 'var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-layer-1, Canvas))'
    : 'var(--dsw-alias-switch-thumb, var(--dsw-alias-bg-layer-1, Canvas))',
  boxShadow: '0 1px 2px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 35%, transparent), 0 0 0 1px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 14%, transparent)',
  transform: on ? 'translateX(16px)' : 'translateX(0)',
  transition: 'transform 160ms ease',
})
const selectStyle = {
  width: '100%',
  height: '28px',
  boxSizing: 'border-box',
  borderRadius: '8px',
  border: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
  background: 'var(--dsw-alias-bg-layer-1, transparent)',
  color: 'inherit',
  font: 'inherit',
  padding: '0 6px',
  colorScheme: 'light dark',
}
const behaviorRowStyle = { ...headingRowStyle, minWidth: 0, flexWrap: 'wrap' }
const behaviorControlStyle = { width: '12em', maxWidth: '100%', minWidth: 0, marginInlineStart: 'auto' }
const behaviorInputStyle = { ...selectStyle, ...behaviorControlStyle }
const optionThemeStyle = {
  background: 'var(--dsw-alias-bg-layer-2, Canvas)',
  color: 'var(--dsw-alias-label-primary, CanvasText)',
}
// The filter sits above the two rows; `colorScheme` keeps the native clear button theme-aware.
const searchStyle = {
  flex: 1,
  minWidth: 0,
  height: '28px',
  borderRadius: '8px',
  border: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
  background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 6%, transparent))',
  color: 'inherit',
  font: 'inherit',
  padding: '0 8px',
  boxSizing: 'border-box',
  colorScheme: 'light dark',
}

const modelButtonStyle = {
  width: '100%',
  boxSizing: 'border-box',
  minHeight: '28px',
  borderRadius: '8px',
  border: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
  background: 'var(--dsw-alias-bg-layer-1, transparent)',
  color: 'inherit',
  font: 'inherit',
  padding: '0 8px',
  cursor: 'pointer',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '6px',
  textAlign: 'left',
}
// The list hangs off the row button, so it paints above the effort select underneath.
// Positioned fixed: the popover that hosts it clips its children (`overflow: hidden`),
// so an absolutely positioned list would be cut off at the popover's edge. The
// placement is measured per open; this is the fallback for a host without a layout.
const dropdownStyle = {
  position: 'fixed',
  top: 'calc(100% + 4px)',
  left: 0,
  right: 0,
  // Above the docked composer's own menus, so a list portalled to the body still paints
  // over the panel that owns the row.
  zIndex: 1120,
  maxHeight: '260px',
  overflowY: 'auto',
  padding: '6px',
  borderRadius: '10px',
  border: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
  background: 'var(--dsw-alias-bg-layer-2, Canvas)',
  color: 'var(--dsw-alias-label-primary, CanvasText)',
  boxSizing: 'border-box',
  boxShadow: '0 12px 32px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 30%, transparent)',
  display: 'grid',
  gap: '2px',
}

/**
 * Where the model list opens, and how tall it may be.
 *
 * The list hangs off a row button inside a popover that itself sits above the
 * composer, so "always below" runs past the bottom of the window and hides its last
 * options. Given the button's viewport rect, open downward while the preferred height
 * fits there, flip upward when that side has more room, and cap the height to the
 * space that is really available so the list scrolls instead of being clipped. A
 * `null` rect (no layout, as in a unit test) leaves the caller on its static style.
 */
function popupPlacement(rect, viewportHeight, { gap = 4, margin = 8, preferred = 260, minimum = 80 } = {}) {
  const top = rect?.top
  const bottom = rect?.bottom
  if (!Number.isFinite(top) || !Number.isFinite(bottom) || !Number.isFinite(viewportHeight)) return null
  const below = viewportHeight - bottom - gap - margin
  const above = top - gap - margin
  const side = below >= preferred || below >= above ? 'down' : 'up'
  const room = side === 'down' ? below : above
  return {
    side,
    maxHeight: Math.max(Math.min(preferred, room), minimum),
    top: side === 'down' ? bottom + gap : 'auto',
    bottom: side === 'up' ? viewportHeight - top + gap : 'auto',
    left: rect.left,
    width: rect.width,
  }
}

/** Available height above the trigger, within the viewport's safe band. */
function panelRoom(triggerTop, viewportHeight, topSafe = 56) {
  if (![triggerTop, viewportHeight, topSafe].every(Number.isFinite)) return null
  return Math.max(0, Math.min(triggerTop - 8, viewportHeight - 8) - topSafe)
}

/** Position the panel around the trigger's divider, clamped to safe viewport edges. */
function panelPlacement(rect, viewportHeight, viewportWidth, topSafe = 56, panelHeight = 0, activeWidth = panelWidth) {
  if (![rect?.top, rect?.bottom, viewportHeight, topSafe].every(Number.isFinite)) return null
  const limit = viewportHeight - 8
  const spaceAbove = panelRoom(rect.top, viewportHeight, topSafe)
  const downTop = Math.max(topSafe, rect.bottom + 8)
  const spaceBelow = Math.max(0, limit - downTop)
  const side = spaceAbove >= 320 || spaceAbove >= spaceBelow ? 'up' : 'down'
  // The actual room also wins in tiny windows: a visual minimum would cross a safe edge.
  const maxHeight = side === 'up' ? spaceAbove : spaceBelow
  const height = panelHeight > 0 ? Math.min(panelHeight, maxHeight) : maxHeight
  const top = side === 'up' ? Math.max(topSafe, Math.min(rect.top - 8, limit) - height) : downTop
  const leftColumnWidth = Math.max(340, Math.min(activeWidth, panelWidth) - 234)
  const right = Number.isFinite(rect.right) ? rect.right : leftColumnWidth + 8
  const maxLeft = Number.isFinite(viewportWidth) ? Math.max(8, viewportWidth - activeWidth - 8) : Infinity
  const left = Math.min(Math.max(8, right - leftColumnWidth), maxLeft)
  return { side, top, left, maxHeight }
}

function panelStyleOf(placement, activeWidth = panelWidth) {
  const style = activeWidth === panelWidth ? panelStyle
    : { ...panelStyle, width: `min(${activeWidth}px, calc(100vw - 16px))` }
  if (placement === null) return style
  const { top, left, maxHeight } = placement
  return { ...style, top, left, maxHeight, visibility: maxHeight >= 2 ? 'visible' : 'hidden' }
}

function frameTopSafe(rect, probe, viewportHeight, activeWidth = panelWidth, anchor = probe) {
  const doc = docOf(anchor)
  const win = winOf(anchor)
  const styleOf = typeof win?.getComputedStyle === 'function' ? win.getComputedStyle.bind(win) : null
  const inset = styleOf && doc?.documentElement
    ? styleOf(doc.documentElement)?.getPropertyValue?.('--dsh-frame-overlay-top')?.trim() : ''
  // The host also publishes this token as calc(...); the browser resolves it on the probe.
  const token = /^\d+(?:\.\d+)?px$/.test(inset) ? Number.parseFloat(inset) : probe?.getBoundingClientRect?.().height
  let topSafe = Math.max(56, token || 0)
  const leftColumnWidth = Math.max(340, Math.min(activeWidth, panelWidth) - 234)
  const headers = doc?.querySelectorAll?.('header, [role="banner"], [data-conversation-header], [data-app-titlebar]') ?? []
  for (const header of headers) {
    const box = header.getBoundingClientRect()
    if (box.width <= 0 || box.height <= 0 || box.bottom <= 0 || box.top > topSafe || box.bottom >= viewportHeight ||
        box.right <= rect.right - leftColumnWidth || box.left >= rect.right + activeWidth - leftColumnWidth - 2) continue
    const style = styleOf?.(header)
    if (style?.visibility === 'hidden' || style?.visibility === 'collapse' || style?.opacity === '0') continue
    topSafe = Math.max(topSafe, box.bottom)
  }
  return topSafe
}

const useLayoutEffect = React.useLayoutEffect ?? React.useEffect

function usePanelPlacement(open, anchor, panel, probe, activeWidth = panelWidth, detailMode = DETAIL_MODE_DEFAULT) {
  const [placement, setPlacement] = React.useState(null)
  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null)
      return undefined
    }
    const trigger = anchor.current
    const win = winOf(trigger)
    if (!trigger?.getBoundingClientRect || !win) return undefined
    const measure = () => {
      const rect = trigger.getBoundingClientRect()
      const viewportHeight = win.innerHeight
      const topSafe = frameTopSafe(rect, probe.current, viewportHeight, activeWidth, trigger)
      const panelHeight = panel.current?.getBoundingClientRect?.().height
      const next = panelPlacement(rect, viewportHeight, win.innerWidth, topSafe, panelHeight, activeWidth)
      if (next === null) return
      setPlacement((current) => current !== null && Object.keys(next).every((key) => next[key] === current[key]) ? current : next)
    }
    measure()
    win.addEventListener?.('resize', measure)
    win.addEventListener?.('scroll', measure, true)
    const observer = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(measure) : null
    if (observer) {
      observer.observe(trigger)
      if (panel.current) observer.observe(panel.current)
      if (probe.current) observer.observe(probe.current)
    }
    return () => {
      win.removeEventListener?.('resize', measure)
      win.removeEventListener?.('scroll', measure, true)
      observer?.disconnect()
    }
    // The detail mode changes how tall the left column is, so the panel is measured again.
  }, [open, activeWidth, detailMode])
  return placement
}

/** The style for a measured placement, or the static fallback when there is none. */
function dropdownStyleOf(placement) {
  if (placement === null) return dropdownStyle
  return Object.assign({}, dropdownStyle, {
    top: placement.top,
    bottom: placement.bottom,
    left: placement.left,
    right: 'auto',
    width: placement.width,
    maxHeight: placement.maxHeight + 'px',
  })
}
/** A CustomSelect list: the shared dropdown, painted above the secondary modals. */
const customSelectListStyle = { ...dropdownStyle, zIndex: 1300 }
/** The measured CustomSelect list style, or the static fallback when there is no layout. */
function customSelectListStyleOf(placement) {
  if (placement === null) return customSelectListStyle
  return Object.assign({}, customSelectListStyle, {
    top: placement.top,
    bottom: placement.bottom,
    left: placement.left,
    right: 'auto',
    width: placement.width,
    maxHeight: placement.maxHeight + 'px',
  })
}
const HOVER_DETAIL_DELAY_MS = 260

// ---- Detail description modes -------------------------------------------------------
// Every option that ships a long explanation renders it in one of three modes. The mode
// lives in module state, so the conversation panel, the "more" dialog and the plugin
// detail page follow one switch at once.
/** The three display modes, in the order the toggle lists them. */
const DETAIL_MODES = ['minimal', 'tooltip', 'expanded']
/** The `localStorage` key the chosen mode is persisted under. */
const DETAIL_MODE_STORAGE_KEY = 'dsh-orchestrator:detail-mode'
/** The mode a fresh install starts in: no static description and no `?` at all. */
const DETAIL_MODE_DEFAULT = 'minimal'
/** The value a portalled hint bubble carries in `data-tooltip`. */
const HINT_TOOLTIP_ATTR = 'detail-hint'
/** The selector an outside-click test uses to keep a portalled bubble from closing its panel. */
const HINT_TOOLTIP_SELECTOR = '[data-tooltip="detail-hint"]'
/** The marker a CustomSelect puts on its trigger and on its portalled listbox. */
const CUSTOM_SELECT_SELECTOR = '[data-custom-select]'
/** How long a bubble outlives the pointer leaving its trigger, so moving into it never flickers. */
const HINT_CLOSE_GRACE_MS = 120
/** The widest a hint bubble may get, so a long description wraps instead of spanning the window. */
const HINT_TOOLTIP_MAX_WIDTH = 320

/** The host storage, or null where there is none (a unit test runtime, a locked-down host). */
function detailModeStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** @returns {string} The persisted mode, or the default when it is missing or unknown. */
function readStoredDetailMode() {
  try {
    const stored = detailModeStorage()?.getItem(DETAIL_MODE_STORAGE_KEY)
    return DETAIL_MODES.includes(stored) ? stored : DETAIL_MODE_DEFAULT
  } catch {
    return DETAIL_MODE_DEFAULT
  }
}

let detailMode = readStoredDetailMode()
/** Every mounted `useDetailMode` listener, so one switch moves every surface at once. */
const detailModeListeners = new Set()
/** How many hint bubbles are open; an open bubble owns Escape instead of its panel. */
let openHintTooltips = 0

/** Persist the mode, falling back to memory when the host storage refuses the write. */
function persistDetailMode(mode) {
  try {
    detailModeStorage()?.setItem(DETAIL_MODE_STORAGE_KEY, mode)
  } catch {
    // A full or disabled storage must never break the switch itself.
  }
}

/**
 * Move every mounted surface to `next` and remember it. An unknown or unchanged mode is a no-op.
 * @param {string} next One of `DETAIL_MODES`.
 * @returns {void}
 */
function setDetailMode(next) {
  if (!DETAIL_MODES.includes(next) || next === detailMode) return
  detailMode = next
  persistDetailMode(next)
  for (const listener of [...detailModeListeners]) listener()
}

/**
 * The shared detail-description mode: `[mode, setMode]`, kept in sync across surfaces.
 * @returns {[string, (next: string) => void]} The current mode and its setter.
 */
function useDetailMode() {
  const [, bump] = React.useReducer((count) => count + 1, 0)
  React.useEffect(() => {
    detailModeListeners.add(bump)
    return () => { detailModeListeners.delete(bump) }
  }, [])
  return [detailMode, setDetailMode]
}

/**
 * Reset the module-level mode for tests. Only exported through `exports.__test`.
 * @param {string} [mode] The mode to start from; defaults to `minimal`.
 * @returns {void}
 */
function resetDetailModeForTest(mode = DETAIL_MODE_DEFAULT) {
  detailMode = DETAIL_MODES.includes(mode) ? mode : DETAIL_MODE_DEFAULT
  try {
    detailModeStorage()?.removeItem(DETAIL_MODE_STORAGE_KEY)
  } catch {
    // Nothing to clear when the host has no usable storage.
  }
  for (const listener of [...detailModeListeners]) listener()
}

/** Words whose trailing period never ends a sentence. */
const HINT_ABBREVIATIONS = new Set([
  'e.g', 'i.e', 'etc', 'vs', 'cf', 'al', 'approx', 'no', 'mr', 'mrs', 'ms', 'dr', 'prof', 'inc', 'ltd', 'fig', 'st',
])
/** Opening quote characters and the closing character that ends the quoted run. */
const HINT_QUOTE_PAIRS = {
  '"': '"',
  "'": "'",
  '\u201c': '\u201d',
  '\u2018': '\u2019',
  '\u300c': '\u300d',
  '\u300e': '\u300f',
}

/**
 * Whether `char` opens a quoted run here. A straight quote inside a word is an apostrophe.
 * @param {string} before The text already consumed, without `char`.
 * @param {string} char The candidate quote character.
 * @returns {boolean}
 */
function opensHintQuote(before, char) {
  if (char !== '"' && char !== "'") return true
  const previous = before.slice(-1)
  return previous === '' || /[\s([{<\u2014\u2013]/.test(previous)
}

/**
 * Whether a period belongs to the token before it rather than ending a sentence.
 * Covers decimals and dotted identifiers (`1.5`, `index.js`), abbreviations (`e.g.`) and initials.
 * @param {string} before The text already consumed, without the period.
 * @param {string} next The character right after the period.
 * @returns {boolean}
 */
function isProtectedHintPeriod(before, next) {
  if (next !== '' && !/\s/.test(next)) return true
  const token = /([A-Za-z][A-Za-z.]*)$/.exec(before)?.[1] ?? ''
  if (token === '') return false
  if (HINT_ABBREVIATIONS.has(token.toLowerCase())) return true
  if (/^(?:[A-Za-z]\.)+[A-Za-z]$/.test(token)) return true
  return /^[A-Za-z]$/.test(token)
}

/**
 * Split one description into readable sentences.
 *
 * A sentence ends at `。`, `；`, `;` or at a period that is followed by whitespace or the end
 * of the text. Quoted runs (`isolation: "shared"`, `“允许平级询问”`), English abbreviations,
 * decimals and numeric ranges (`10–86400`, `0–20`) are never split.
 * @param {string} text The description to split.
 * @returns {string[]} The sentences, trimmed and in reading order.
 */
function splitHintSentences(text) {
  const source = typeof text === 'string' ? text : String(text ?? '')
  const sentences = []
  let current = ''
  let quote = null
  const push = () => {
    const trimmed = current.trim()
    if (trimmed !== '') sentences.push(trimmed)
    current = ''
  }
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    const next = source[index + 1] ?? ''
    if (quote !== null) {
      current += char
      if (char === quote) quote = null
      continue
    }
    if (Object.hasOwn(HINT_QUOTE_PAIRS, char) && opensHintQuote(current, char)) {
      quote = HINT_QUOTE_PAIRS[char]
      current += char
      continue
    }
    current += char
    if (char === '。' || char === '；' || char === ';') {
      push()
    } else if (char === '.' && !isProtectedHintPeriod(current.slice(0, -1), next)) {
      push()
    }
  }
  push()
  return sentences
}

// One sentence per line: the lead sentence carries the meaning, the rest stay quieter.
const formattedHintStyle = {
  display: 'grid',
  gap: '4px',
  minWidth: 0,
  boxSizing: 'border-box',
  fontSize: '12px',
  lineHeight: 1.48,
  overflowWrap: 'anywhere',
}
const hintLeadSentenceStyle = {
  color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
}
const hintDetailSentenceStyle = {
  color: 'var(--dsw-alias-label-tertiary, inherit)',
}

/**
 * Render a description as one sentence per line, lead sentence first.
 * @param {{ text: string, style?: Object<string, string | number> }} props
 * @returns {object | null} The formatted block, or null when there is nothing to show.
 */
function FormattedHint({ text, style }) {
  const sentences = splitHintSentences(text)
  if (sentences.length === 0) return null
  return h(
    'div',
    {
      'data-hint': 'formatted',
      style: style === undefined ? formattedHintStyle : { ...formattedHintStyle, ...style },
    },
    sentences.map((sentence, index) => h(
      'div',
      {
        key: index,
        'data-hint-sentence': index === 0 ? 'lead' : 'detail',
        style: index === 0 ? hintLeadSentenceStyle : hintDetailSentenceStyle,
      },
      sentence,
    )),
  )
}

/**
 * Place a hint bubble beside its trigger without crossing a viewport edge.
 *
 * The bubble opens below the trigger when the measured height fits there, otherwise on the
 * side with more room, and it is capped to that room so a long description scrolls instead
 * of being clipped. A null rect (a host without layout) leaves the caller on its static style.
 * @param {{ top: number, bottom: number, left: number } | null | undefined} rect
 * @param {number | undefined} viewportWidth
 * @param {number | undefined} viewportHeight
 * @param {{ gap?: number, margin?: number, maxWidth?: number, height?: number }} options
 * @returns {{ side: string, left: number, width: number, top: number | string,
 *   bottom: number | string, maxHeight: number } | null}
 */
function hintTooltipPlacement(rect, viewportWidth, viewportHeight, options = {}) {
  const { gap = 6, margin = 8, maxWidth = HINT_TOOLTIP_MAX_WIDTH, height = 0 } = options
  if (!rect || ![rect.top, rect.bottom, rect.left].every(Number.isFinite)) return null
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1024
  const vh = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 900
  const width = Math.max(96, Math.min(maxWidth, vw - margin * 2))
  const left = Math.min(Math.max(margin, rect.left), Math.max(margin, vw - width - margin))
  const below = Math.max(0, vh - rect.bottom - gap - margin)
  const above = Math.max(0, rect.top - gap - margin)
  const fitsDown = below >= height
  const fitsUp = above >= height
  const side = fitsDown || (!fitsUp && below >= above) ? 'down' : 'up'
  return {
    side,
    left,
    width,
    top: side === 'down' ? rect.bottom + gap : 'auto',
    bottom: side === 'up' ? vh - rect.top + gap : 'auto',
    maxHeight: Math.max(80, side === 'down' ? below : above),
  }
}

/** @param {object | null} placement @returns {Object<string, string | number>} Bubble styles. */
function hintBubbleStyleOf(placement) {
  const base = {
    position: 'fixed',
    zIndex: 1140,
    boxSizing: 'border-box',
    maxWidth: HINT_TOOLTIP_MAX_WIDTH + 'px',
    padding: '8px 10px',
    borderRadius: '10px',
    border: panelBorder,
    background: 'var(--dsw-alias-bg-layer-2, Canvas)',
    color: 'var(--dsw-alias-label-primary, CanvasText)',
    boxShadow: '0 12px 32px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 30%, transparent)',
    fontSize: '12px',
    overflowY: 'auto',
    overflowX: 'hidden',
    overscrollBehavior: 'contain',
  }
  if (placement === null) return { ...base, top: 0, left: 0, visibility: 'hidden' }
  return {
    ...base,
    top: placement.top,
    bottom: placement.bottom,
    left: placement.left,
    width: placement.width,
    maxHeight: placement.maxHeight,
  }
}

const hintTriggerStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flex: '0 0 auto',
  width: '15px',
  height: '15px',
  padding: 0,
  margin: 0,
  borderRadius: '50%',
  border: '1px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 26%, transparent))',
  background: 'transparent',
  color: 'var(--dsw-alias-label-tertiary, inherit)',
  font: 'inherit',
  fontSize: '10px',
  fontWeight: 600,
  lineHeight: 1,
  cursor: 'help',
}

let hintTooltipSeq = 0

/**
 * A compact `?` trigger that floats the full description in a body portal.
 *
 * Hover or keyboard focus opens the bubble; leaving the trigger or the bubble closes it after
 * a short grace period, so moving the pointer from one into the other never flickers. Escape
 * closes it at once.
 * @param {{ text: string, label?: string }} props `text` is the description, `label` its accessible name.
 * @returns {object} The trigger and, while open, the portalled bubble.
 */
function HintTooltip({ text, label }) {
  const [open, setOpen] = React.useState(false)
  const [placement, setPlacement] = React.useState(null)
  const trigger = React.useRef(null)
  const bubble = React.useRef(null)
  const closing = React.useRef(null)
  const hintId = React.useRef(null)
  if (hintId.current === null) hintId.current = 'dsh-orch-hint-' + (hintTooltipSeq += 1)

  const clearClosing = () => {
    if (closing.current === null) return
    clearTimeout(closing.current)
    closing.current = null
  }
  const show = () => {
    clearClosing()
    setOpen(true)
  }
  const hide = () => {
    clearClosing()
    setOpen(false)
  }
  const scheduleHide = () => {
    clearClosing()
    if (typeof setTimeout !== 'function') {
      hide()
      return
    }
    closing.current = setTimeout(() => {
      closing.current = null
      setOpen(false)
    }, HINT_CLOSE_GRACE_MS)
  }
  const inside = (node) => Boolean(node) &&
    (Boolean(trigger.current?.contains?.(node)) || Boolean(bubble.current?.contains?.(node)))
  const leave = (event) => {
    if (!inside(event?.relatedTarget)) scheduleHide()
  }

  React.useEffect(() => {
    if (!open) return undefined
    openHintTooltips += 1
    return () => { openHintTooltips -= 1 }
  }, [open])
  React.useEffect(() => () => clearClosing(), [])
  React.useEffect(() => {
    const doc = docOf(trigger.current)
    if (!open || !doc) return undefined
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      event.preventDefault?.()
      event.stopPropagation?.()
      hide()
    }
    doc?.addEventListener?.('keydown', onKeyDown, true)
    return () => doc?.removeEventListener?.('keydown', onKeyDown, true)
  }, [open])
  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null)
      return undefined
    }
    const node = trigger.current
    const win = winOf(node)
    if (!node?.getBoundingClientRect || !win) return undefined
    const measure = () => {
      const rect = node.getBoundingClientRect()
      const height = bubble.current?.getBoundingClientRect?.().height ?? 0
      const next = hintTooltipPlacement(rect, win.innerWidth, win.innerHeight, { height })
      if (next !== null) setPlacement(next)
    }
    measure()
    win.addEventListener?.('resize', measure)
    win.addEventListener?.('scroll', measure, true)
    return () => {
      win.removeEventListener?.('resize', measure)
      win.removeEventListener?.('scroll', measure, true)
    }
  }, [open, text])

  const bubbleNode = open ? h(
    'div',
    {
      ref: bubble,
      id: hintId.current,
      role: 'tooltip',
      'data-tooltip': HINT_TOOLTIP_ATTR,
      'data-side': placement?.side,
      className: 'dsh-orch-hint-bubble',
      style: hintBubbleStyleOf(placement),
      onMouseEnter: clearClosing,
      onMouseLeave: leave,
    },
    h(FormattedHint, { text }),
  ) : null

  return h(React.Fragment ?? 'div', null,
    h('button', {
      ref: trigger,
      type: 'button',
      className: 'dsh-orch-hint-trigger',
      'data-hint-trigger': 'true',
      'aria-label': label ?? text,
      'aria-describedby': open ? hintId.current : undefined,
      style: hintTriggerStyle,
      onMouseEnter: show,
      onMouseLeave: leave,
      onFocus: show,
      onBlur: hide,
      onClick: (event) => {
        event.preventDefault?.()
        return open ? hide() : show()
      },
    }, '?'),
    portalToBody(bubbleNode, trigger.current),
  )
}

const detailToggleStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  flexWrap: 'wrap',
  gap: '6px 8px',
  minWidth: 0,
}
const detailToggleLabelStyle = {
  fontSize: '11px',
  fontWeight: 500,
  lineHeight: 1.2,
  color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
  whiteSpace: 'nowrap',
}
const detailSegmentGroupStyle = {
  display: 'inline-grid',
  gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
  padding: '2px',
  gap: '2px',
  borderRadius: '8px',
  border: panelBorder,
  background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 4%, transparent))',
  boxSizing: 'border-box',
  flex: '0 0 auto',
  maxWidth: '100%',
}
const detailSegmentButtonStyle = (active) => ({
  height: '24px',
  padding: '0 10px',
  borderRadius: '6px',
  border: active ? '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 42%, transparent)' : '1px solid transparent',
  background: active ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 16%, transparent)' : 'transparent',
  color: active
    ? 'var(--dsw-alias-label-primary, inherit)'
    : 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
  font: 'inherit',
  fontSize: '11px',
  fontWeight: active ? 600 : 500,
  lineHeight: 1,
  whiteSpace: 'nowrap',
  cursor: 'pointer',
})

/**
 * The three-way detail-description switch every surface shares.
 * @param {{ t: (key: string) => string }} props
 * @returns {object} A labelled radio group that writes the shared mode.
 */
function DetailModeToggle({ t }) {
  const [mode, setMode] = useDetailMode()
  return h(
    'div',
    { 'data-detail-mode': mode, className: 'dsh-orch-detail-toggle', style: detailToggleStyle },
    h('span', { style: detailToggleLabelStyle }, t('detail.label')),
    h(
      'div',
      { role: 'radiogroup', 'aria-label': t('detail.group'), style: detailSegmentGroupStyle },
      DETAIL_MODES.map((candidate) => h('button', {
        key: candidate,
        type: 'button',
        role: 'radio',
        className: 'dsh-orch-segment-btn',
        'aria-checked': candidate === mode,
        'data-detail-mode-option': candidate,
        style: detailSegmentButtonStyle(candidate === mode),
        onClick: () => setMode(candidate),
      }, t('detail.' + candidate))),
    ),
  )
}

/**
 * Detect clipped text while tolerating one pixel of subpixel rounding.
 * @param {{ scrollWidth?: number, clientWidth?: number } | null | undefined} node
 * @returns {boolean} Whether the node has horizontally truncated text.
 */
function isTextTruncated(node) {
  return typeof node?.scrollWidth === 'number' &&
    typeof node?.clientWidth === 'number' && node.clientWidth > 0 &&
    node.scrollWidth > node.clientWidth + 1
}

/**
 * Place a single-line detail beside its row, preferring available right space.
 * @param {{ top: number, left: number, width?: number, right?: number,
 *   height?: number, bottom?: number } | null | undefined} rect
 * @param {number | undefined} viewportWidth Viewport width in CSS pixels.
 * @param {{ gap?: number, margin?: number, minPreferred?: number }} options
 * @returns {{ side: string, top: number, left: number | string,
 *   right: number | string, height: number, maxWidth: number } | null}
 */
function horizontalTooltipPlacement(
  rect, viewportWidth, { gap = 8, margin = 8, minPreferred = 180 } = {},
) {
  if (!rect || typeof rect.top !== 'number' || typeof rect.left !== 'number') return null
  const width = typeof rect.width === 'number' ? rect.width : 0
  const rightEdge = typeof rect.right === 'number' ? rect.right : rect.left + width
  const height = typeof rect.height === 'number' && rect.height > 0 ? rect.height
    : typeof rect.bottom === 'number' && rect.bottom > rect.top ? rect.bottom - rect.top : 28
  const vw = typeof viewportWidth === 'number' && viewportWidth > 0 ? viewportWidth : 1024
  const rightSpace = Math.max(0, vw - (rightEdge + gap) - margin)
  const leftSpace = Math.max(0, rect.left - gap - margin)
  if (rightSpace >= minPreferred || rightSpace >= leftSpace) {
    return {
      side: 'right', top: rect.top, left: rightEdge + gap, right: 'auto',
      height, maxWidth: Math.max(80, rightSpace),
    }
  }
  return {
    side: 'left', top: rect.top, left: 'auto',
    right: Math.max(margin, vw - rect.left + gap),
    height, maxWidth: Math.max(80, leftSpace),
  }
}

/**
 * Keep a horizontal detail fixed, single-line and exactly as tall as its row.
 * @param {{ top: number, left: number | string, right: number | string,
 *   height: number, maxWidth: number }} placement Measured horizontal position.
 * @returns {Object<string, string | number>} Non-interactive tooltip styles.
 */
function horizontalTooltipStyleOf(placement) {
  return {
    position: 'fixed',
    top: placement.top,
    left: placement.left,
    right: placement.right,
    height: placement.height + 'px',
    maxWidth: placement.maxWidth + 'px',
    zIndex: 1130,
    display: 'inline-flex',
    alignItems: 'center',
    padding: '0 10px',
    borderRadius: '8px',
    border: dropdownStyle.border,
    background: 'var(--dsw-alias-bg-layer-2, Canvas)',
    color: 'var(--dsw-alias-label-primary, CanvasText)',
    boxShadow: '0 12px 32px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 30%, transparent)',
    fontSize: '12px',
    lineHeight: 1,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    boxSizing: 'border-box',
    pointerEvents: 'none',
  }
}

const filterRowStyle = {
  display: 'flex',
  minWidth: 0,
  alignItems: 'center',
  gap: '6px',
  position: 'sticky',
  top: 0,
  background: 'var(--dsw-alias-bg-layer-2, Canvas)',
  paddingBottom: '4px',
}
const groupStyle = {
  padding: '6px 8px 2px',
  color: 'var(--dsw-alias-label-tertiary, inherit)',
  fontSize: '11px',
  fontWeight: 600,
}
const optionStyle = (active, selected) => ({
  border: 'none',
  borderRadius: '6px',
  padding: '5px 8px',
  font: 'inherit',
  textAlign: 'left',
  color: 'inherit',
  cursor: 'pointer',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontWeight: selected ? 600 : 400,
  background: selected
    ? 'var(--dsw-alias-button-ghost-active-fill, color-mix(in srgb, currentColor 12%, transparent))'
    : active
      ? 'var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent))'
      : 'transparent',
})

/** Re-render when a config scope changes, and return its current snapshot. */
function useScope(scope) {
  const [, bump] = React.useReducer((n) => n + 1, 0)
  React.useEffect(() => scope.subscribe(() => bump()), [scope])
  return scope.getSnapshot()
}

/** Subscribe to a host snapshot store without requiring a newer React API. */
function useExternalSnapshot(store) {
  const [, bump] = React.useReducer((n) => n + 1, 0)
  React.useEffect(() => {
    if (store === undefined || typeof store.subscribe !== 'function') return undefined
    return store.subscribe(() => bump())
  }, [store])
  return store !== undefined && typeof store.getSnapshot === 'function' ? store.getSnapshot() : undefined
}

/** Resolve a usable per-session host directory, or leave the caller on the RPC fallback. */
function resolveModelDirectory(modelDirectories, sessionId) {
  if (
    modelDirectories === undefined ||
    sessionId === undefined ||
    sessionId === null ||
    sessionId === '' ||
    typeof modelDirectories.directoryFor !== 'function'
  ) return undefined
  try {
    const directory = modelDirectories.directoryFor(sessionId)
    const store = directory?.store
    return store !== undefined && typeof store.subscribe === 'function' && typeof store.getSnapshot === 'function'
      ? directory
      : undefined
  } catch {
    return undefined
  }
}

/** Read host model-directory lifecycle and groups. */
function useModelDirectory(directory) {
  const snapshot = useExternalSnapshot(directory?.store)
  if (directory === undefined || snapshot === undefined) {
    return { groups: undefined, loading: false, error: null }
  }
  return {
    groups: Array.isArray(snapshot.groups) ? snapshot.groups : [],
    loading: snapshot.status === 'idle' || snapshot.status === 'loading',
    error: typeof snapshot.error === 'string' && snapshot.error !== '' ? snapshot.error : null,
  }
}

/**
 * The subagent check interval. Edits stay local until blur or Enter; invalid input is
 * rejected without writing and the shown value snaps back to the stored one. The panel's
 * effective config keeps the field in step with a value changed anywhere else.
 */
function SuperviseIntervalField({ config, editable, saveField, t, onValidityChange, onResetField }) {
  const [detailMode] = useDetailMode()
  const current = intervalOf(config)
  const [draft, setDraft] = React.useState(String(current))
  const [hint, setHint] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const alive = React.useRef(true)
  const shown = React.useRef(current)
  const draftMode = typeof onValidityChange === 'function'

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  // Follow the stored value when it changed somewhere else.
  React.useEffect(() => {
    if (shown.current === current) return
    shown.current = current
    setDraft(String(current))
  }, [current])
  // The warning is transient; a successful commit also clears it.
  React.useEffect(() => {
    if (hint === null || typeof setTimeout !== 'function') return undefined
    const timer = setTimeout(() => {
      if (alive.current) setHint(null)
    }, 4000)
    return () => clearTimeout(timer)
  }, [hint])

  const reject = (message) => {
    setHint(message)
    setDraft(String(current))
  }

  const commit = async () => {
    if (busy) return
    const parsed = parseInterval(draft)
    if (!parsed.ok) {
      if (draftMode) { onValidityChange(t('supervise.invalid')); setHint(t('supervise.invalid')); return }
      reject(t('supervise.invalid'))
      return
    }
    // Same value: no mutate, just put the field back in its canonical form.
    if (parsed.seconds === current) {
      setDraft(String(current))
      setHint(null)
      return
    }
    if (!editable) {
      reject(t('supervise.readonly'))
      return
    }
    setBusy(true)
    try {
      const failure = await saveField(INTERVAL.key, parsed.seconds, { reportError: false })
      if (!alive.current) return
      if (failure === null) setHint(null)
      else reject(failure)
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  return h(
    'div',
    { style: { display: 'grid', gap: '4px', minWidth: 0 } },
    h(
      'div',
      { style: behaviorRowStyle },
      h(
        'span',
        { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
        h('span', { style: { fontWeight: 600, minWidth: 0 } }, t('supervise.label')),
        detailMode === 'tooltip' ? h(HintTooltip, { text: t('supervise.hint'), label: t('supervise.label') }) : null,
      ),
      h('input', {
        // Plain text keeps non-numeric input observable: a number input sanitizes "abc"
        // to an empty value, which this field would then read as "use the default".
        type: 'text',
        inputMode: 'numeric',
        min: INTERVAL.min,
        max: INTERVAL.max,
        step: 1,
        value: draft,
        disabled: busy || !editable,
        'aria-label': t('supervise.label'),
        style: behaviorInputStyle,
        onChange: (event) => {
          const value = event.target.value
          setDraft(value)
          if (!draftMode) return
          const parsed = parseInterval(value)
          if (!parsed.ok) { onValidityChange(t('supervise.invalid')); setHint(t('supervise.invalid')); return }
          onValidityChange(null)
          setHint(null)
          void saveField(INTERVAL.key, parsed.seconds, { reportError: false })
        },
        onBlur: () => commit(),
        onKeyDown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            return commit()
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            if (draftMode && typeof onResetField === 'function') setDraft(String(onResetField(INTERVAL.key) ?? current))
            else setDraft(String(current))
            setHint(null)
            if (draftMode) onValidityChange(null)
          }
          return undefined
        },
      }),
    ),
    detailMode === 'expanded' ? h(FormattedHint, { text: t('supervise.hint') }) : null,
    hint === null ? null : h('div', { style: { color: errorColor }, role: 'alert' }, hint),
  )
}

/**
 * The subagent patrol notice count, plus the unlimited switch beside it. The count is
 * editable only while unlimited patrol is off; switching unlimited on locks the field
 * and keeps the patrol running until the child stops, delivers, or ends. Edits stay
 * local until blur or Enter, and invalid input is rejected without writing.
 */
function SuperviseCountField({ config, editable, saveField, t, onValidityChange, onResetField }) {
  const [detailMode] = useDetailMode()
  const current = patrolCountOf(config)
  const unlimited = unlimitedOf(config)
  const [draft, setDraft] = React.useState(String(current))
  const [hint, setHint] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const alive = React.useRef(true)
  const shown = React.useRef(current)
  const draftMode = typeof onValidityChange === 'function'

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  // Follow the stored value when it changed somewhere else.
  React.useEffect(() => {
    if (shown.current === current) return
    shown.current = current
    setDraft(String(current))
  }, [current])
  // The warning is transient; a successful commit also clears it.
  React.useEffect(() => {
    if (hint === null || typeof setTimeout !== 'function') return undefined
    const timer = setTimeout(() => {
      if (alive.current) setHint(null)
    }, 4000)
    return () => clearTimeout(timer)
  }, [hint])

  const reject = (message) => {
    setHint(message)
    setDraft(String(current))
  }

  const commit = async () => {
    if (busy || unlimited) return
    const parsed = parsePatrolCount(draft)
    if (!parsed.ok) {
      if (draftMode) { onValidityChange(t('supervise.countInvalid')); setHint(t('supervise.countInvalid')); return }
      reject(t('supervise.countInvalid'))
      return
    }
    // Same value: no mutate, just put the field back in its canonical form.
    if (parsed.count === current) {
      setDraft(String(current))
      setHint(null)
      return
    }
    if (!editable) {
      reject(t('supervise.readonly'))
      return
    }
    setBusy(true)
    try {
      const failure = await saveField(PATROL_COUNT.key, parsed.count, { reportError: false })
      if (!alive.current) return
      if (failure === null) setHint(null)
      else reject(failure)
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const toggleUnlimited = async (on) => {
    if (busy) return
    if (!editable) {
      setHint(t('supervise.readonly'))
      return
    }
    if (on && draftMode) { onValidityChange(null); setHint(null) }
    setBusy(true)
    try {
      const failure = await saveField(PATROL_COUNT.unlimitedKey, on, { reportError: false })
      if (!alive.current) return
      setHint(failure)
      // Turning unlimited on discards an uncommitted draft: the field is locked now.
      if (failure === null && on) setDraft(String(current))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  return h(
    'div',
    { style: { display: 'grid', gap: '4px', minWidth: 0 } },
    h('div', { style: behaviorRowStyle },
      h('span', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
        h('strong', null, t('supervise.countLabel')),
        detailMode === 'tooltip' ? h(HintTooltip, { text: t('supervise.countHint'), label: t('supervise.countLabel') }) : null,
      ),
      h('div', { style: { ...behaviorControlStyle, display: 'flex', alignItems: 'center', gap: '10px' } },
      h('input', {
        // Plain text keeps non-numeric input observable: a number input sanitizes "abc"
        // to an empty value, which this field would then read as "use the default".
        type: 'text',
        inputMode: 'numeric',
        min: PATROL_COUNT.min,
        max: PATROL_COUNT.max,
        step: 1,
        value: unlimited ? t('supervise.unlimitedValue') : draft,
        disabled: unlimited || busy || !editable,
        'aria-label': t('supervise.countLabel'),
        style: {
          ...selectStyle,
          flex: '1 1 0',
          minWidth: 0,
          opacity: unlimited ? 0.5 : 1,
          cursor: unlimited ? 'not-allowed' : undefined,
        },
        onChange: (event) => {
          const value = event.target.value
          setDraft(value)
          if (!draftMode || unlimited) return
          const parsed = parsePatrolCount(value)
          if (!parsed.ok) { onValidityChange(t('supervise.countInvalid')); setHint(t('supervise.countInvalid')); return }
          onValidityChange(null)
          setHint(null)
          void saveField(PATROL_COUNT.key, parsed.count, { reportError: false })
        },
        onBlur: () => commit(),
        onKeyDown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            return commit()
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            if (draftMode && typeof onResetField === 'function') setDraft(String(onResetField(PATROL_COUNT.key) ?? current))
            else setDraft(String(current))
            setHint(null)
            if (draftMode) onValidityChange(null)
          }
          return undefined
        },
      }),
        h(EnableSwitch, {
          checked: unlimited,
          disabled: busy || !editable,
          onChange: toggleUnlimited,
          label: t('supervise.unlimitedLabel'),
        }),
      ),
    ),
    detailMode === 'expanded' ? h(FormattedHint, { text: t('supervise.countHint') }) : null,
    hint === null ? null : h('div', { style: { color: errorColor }, role: 'alert' }, hint),
  )
}

/**
 * The live thinking summary switch and its worst-case token cap. The token input is
 * editable only while the switch is on; turning it off clears draft validation and
 * restores the stored value. Edits stay local until blur or Enter, and invalid input
 * is rejected without writing.
 */
function SuperviseReasoningField({ config, editable, saveField, t, onValidityChange, onResetField }) {
  const [detailMode] = useDetailMode()
  const current = reasoningSummaryMaxTokensOf(config)
  const enabled = reasoningSummaryEnabledOf(config)
  const [draft, setDraft] = React.useState(String(current))
  const [hint, setHint] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const alive = React.useRef(true)
  const shown = React.useRef(current)
  const draftMode = typeof onValidityChange === 'function'

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  // Follow the stored value when it changed somewhere else.
  React.useEffect(() => {
    if (shown.current === current) return
    shown.current = current
    setDraft(String(current))
  }, [current])
  // The warning is transient; a successful commit also clears it.
  React.useEffect(() => {
    if (hint === null || typeof setTimeout !== 'function') return undefined
    const timer = setTimeout(() => {
      if (alive.current) setHint(null)
    }, 4000)
    return () => clearTimeout(timer)
  }, [hint])

  const reject = (message) => {
    setHint(message)
    setDraft(String(current))
  }

  const commit = async () => {
    if (busy || !enabled) return
    const parsed = parseReasoningSummaryMaxTokens(draft)
    if (!parsed.ok) {
      if (draftMode) { onValidityChange(t('supervise.reasoningInvalid')); setHint(t('supervise.reasoningInvalid')); return }
      reject(t('supervise.reasoningInvalid'))
      return
    }
    // Same value: no mutate, just put the field back in its canonical form.
    if (parsed.tokens === current) {
      setDraft(String(current))
      setHint(null)
      return
    }
    if (!editable) {
      reject(t('supervise.readonly'))
      return
    }
    setBusy(true)
    try {
      const failure = await saveField(REASONING_SUMMARY.key, parsed.tokens, { reportError: false })
      if (!alive.current) return
      if (failure === null) setHint(null)
      else reject(failure)
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const toggleEnabled = async (on) => {
    if (busy) return
    if (!editable) {
      setHint(t('supervise.readonly'))
      return
    }
    if (!on && draftMode) { onValidityChange(null); setHint(null); setDraft(String(current)) }
    setBusy(true)
    try {
      const failure = await saveField(REASONING_SUMMARY.enabledKey, on, { reportError: false })
      if (!alive.current) return
      setHint(failure)
      if (failure === null && !on) setDraft(String(current))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  return h(
    'div',
    { style: { display: 'grid', gap: '4px', minWidth: 0 } },
    h('div', { style: behaviorRowStyle },
      h('span', { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
        h('strong', null, t('supervise.reasoningLabel')),
        detailMode === 'tooltip' ? h(HintTooltip, { text: t('supervise.reasoningHint'), label: t('supervise.reasoningLabel') }) : null,
      ),
      h('div', { style: { ...behaviorControlStyle, display: 'flex', alignItems: 'center', gap: '10px' } },
        h('input', {
          // Plain text keeps non-numeric input observable: a number input sanitizes "abc"
          // to an empty value, which this field would then read as "use the default".
          type: 'text',
          inputMode: 'numeric',
          min: REASONING_SUMMARY.min,
          max: REASONING_SUMMARY.max,
          step: 1,
          value: enabled ? draft : t('supervise.reasoningOffValue'),
          disabled: !enabled || busy || !editable,
          'aria-label': t('supervise.reasoningTokensLabel'),
          style: {
            ...selectStyle,
            flex: '1 1 0',
            minWidth: 0,
            opacity: enabled ? 1 : 0.5,
            cursor: enabled ? undefined : 'not-allowed',
          },
          onChange: (event) => {
            const value = event.target.value
            setDraft(value)
            if (!draftMode || !enabled) return
            const parsed = parseReasoningSummaryMaxTokens(value)
            if (!parsed.ok) { onValidityChange(t('supervise.reasoningInvalid')); setHint(t('supervise.reasoningInvalid')); return }
            onValidityChange(null)
            setHint(null)
            void saveField(REASONING_SUMMARY.key, parsed.tokens, { reportError: false })
          },
          onBlur: () => commit(),
          onKeyDown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              return commit()
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              if (draftMode && typeof onResetField === 'function') setDraft(String(onResetField(REASONING_SUMMARY.key) ?? current))
              else setDraft(String(current))
              setHint(null)
              if (draftMode) onValidityChange(null)
            }
            return undefined
          },
        }),
        h(EnableSwitch, {
          checked: enabled,
          disabled: busy || !editable,
          onChange: toggleEnabled,
          label: t('supervise.reasoningEnableLabel'),
        }),
      ),
    ),
    detailMode === 'expanded' ? h(FormattedHint, { text: t('supervise.reasoningHint') }) : null,
    hint === null ? null : h('div', { style: { color: errorColor }, role: 'alert' }, hint),
  )
}

/**
 * The dispatch switch. A real checkbox with role="switch" gives Space-to-toggle and
 * the platform focus semantics for free; Enter is handled explicitly because a native
 * checkbox ignores it. The track and knob are inline styles (this bundle ships no
 * stylesheet), so the focus ring is state-driven rather than a :focus-visible rule.
 */
function EnableSwitch({ checked, disabled, onChange, label }) {
  const [focused, setFocused] = React.useState(false)
  return h(
    'label',
    {
      style: {
        position: 'relative',
        display: 'inline-flex',
        flex: '0 0 auto',
        alignItems: 'center',
        cursor: disabled ? 'default' : 'pointer',
      },
    },
    h('input', {
      type: 'checkbox',
      role: 'switch',
      'aria-checked': checked ? 'true' : 'false',
      'aria-label': label,
      checked,
      disabled,
      style: {
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        margin: 0,
        opacity: 0,
        cursor: 'inherit',
      },
      onChange: (event) => onChange(event.target.checked),
      onKeyDown: (event) => {
        if (event.key !== 'Enter') return undefined
        event.preventDefault()
        if (!disabled) onChange(!checked)
        return undefined
      },
      onFocus: () => setFocused(true),
      onBlur: () => setFocused(false),
    }),
    h(
      'span',
      { 'aria-hidden': true, 'data-switch': checked ? 'on' : 'off', style: switchTrackStyle(checked, focused, disabled) },
      h('span', { style: switchKnobStyle(checked) }),
    ),
  )
}

function worktreeIsolationOf(config) {
  return config?.worktreeIsolationEnabled !== false
}

const hintStyle = {
  color: 'var(--dsw-alias-label-tertiary, inherit)',
  lineHeight: 1.3,
  boxSizing: 'border-box',
}
const alertStyle = {
  color: errorColor,
  boxSizing: 'border-box',
}
const moreFields = [
  ['mainAgentCollaborationEnabled', 'collaboration'],
  ['worktreeIsolationEnabled', 'worktreeIsolation'],
  ['deleteWorktreeAfterMerge', 'deleteWorktreeAfterMerge'],
  ['immediateConfigApply', 'immediateConfigApply'],
  ['delegateInheritContextEnabled', 'delegateInheritContext'],
  ['peerReadOnlyConsultEnabled', 'peerReadOnlyConsult'],
]

/**
 * A labelled switch with an optional long description.
 *
 * The description follows the shared detail mode: hidden in `minimal`, a `?` bubble in
 * `tooltip`, and one sentence per line under the label in `expanded`.
 * @param {{ checked: boolean, disabled: boolean, onChange: (on: boolean) => unknown,
 *   label: string, hint?: string, field: string }} props
 * @returns {object}
 */
function SettingSwitch({ checked, disabled, onChange, label, hint, field, badge }) {
  const [detailMode] = useDetailMode()
  const described = typeof hint === 'string' && hint.trim() !== ''
  return h(
    'div',
    {
      'data-setting': field,
      // The switch never shrinks, and the label block takes the rest: a zero minimum on
      // both keeps a long hint from widening the row past the left column.
      style: { display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 },
    },
    h(
      'div',
      { style: { display: 'grid', gap: '2px', flex: '1 1 auto', minWidth: 0 } },
      h(
        'span',
        { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
        h('span', { style: { fontWeight: 600, minWidth: 0 } }, label),
        badge ? h('span', { style: {
          flex: 'none', fontSize: '11px', padding: '1px 5px', borderRadius: '4px',
          background: 'color-mix(in srgb, var(--dsw-alias-label-warning, currentColor) 18%, transparent)',
        } }, badge) : null,
        described && detailMode === 'tooltip' ? h(HintTooltip, { text: hint, label }) : null,
      ),
      described && detailMode === 'expanded' ? h(FormattedHint, { text: hint }) : null,
    ),
    h(EnableSwitch, { checked, disabled, onChange, label }),
  )
}

const behaviorFields = new Set(['delegateInheritContextEnabled', 'peerReadOnlyConsultEnabled'])

function behaviorSummary(config, t) {
  const policy = config.childReusePolicy ?? 'adaptive'
  const name = t(policy === 'adaptive' ? 'reuse.short' : `reuse.${policy}`)
  const count = patrolCountOf(config)
  if (!unlimitedOf(config) && count === 0) return `${name} · ${t('behavior.off')}`
  return [name, fillTemplate(t('behavior.interval'), { n: intervalOf(config) }),
    unlimitedOf(config) ? t('behavior.unlimited') : fillTemplate(t('behavior.count'), { n: count })].join(' · ')
}

function ReuseSettings({ config, editable, saveField, t, configScope = 'page', onValidityChange }) {
  const [detailMode] = useDetailMode()
  const policy = config.childReusePolicy ?? 'adaptive'
  const minutes = config[IDLE.key] ?? IDLE.fallback
  const [expanded, setExpanded] = React.useState(false)
  const inDialog = configScope === 'dialog'
  const policyName = t(policy === 'adaptive' ? 'reuse.short' : `reuse.${policy}`)
  const [draft, setDraft] = React.useState(null)
  const [invalid, setInvalid] = React.useState(false)
  const disabled = !editable || policy === 'independent'
  const draftMode = typeof onValidityChange === 'function'
  React.useEffect(() => {
    if (!disabled || !draftMode) return
    setInvalid(false)
    setDraft(null)
    onValidityChange(null)
  }, [disabled])
  const commit = (event) => {
    const input = event.currentTarget
    const next = input.valueAsNumber
    const valid = Number.isInteger(next) && next >= IDLE.min && next <= IDLE.max
    setInvalid(!disabled && !valid)
    if (draftMode) {
      if (!disabled && !valid) { onValidityChange(t('reuse.invalid')); return }
      onValidityChange(null)
      setDraft(null)
      if (!disabled && valid && next !== minutes) return saveField(IDLE.key, next)
      return
    }
    setDraft(null)
    if (!disabled && valid && next !== minutes) return saveField(IDLE.key, next)
  }
  const timeoutHint = `${t('reuse.ttl')} ${t('reuse.hint')}`
  const policyHint = detailMode === 'tooltip'
    ? h(HintTooltip, { label: t('reuse.label'), text: t('reuse.guide') }) : null
  return h('div', { style: { display: 'grid', minWidth: 0, gap: '8px', gridColumn: '1 / -1' } },
    inDialog ? h('div', { style: { ...headingRowStyle, position: 'relative' } },
      h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
        h('strong', null, t('reuse.label')),
        policyHint ? h('span', { style: { display: 'inline-flex', position: 'relative', zIndex: 1 } }, policyHint) : null),
      h('button', {
        type: 'button', 'aria-expanded': expanded, 'data-action': 'toggle-reuse-policy',
        'aria-label': `${t('reuse.label')} · ${policyName}`,
        onClick: () => setExpanded(open => !open),
        style: { ...headingRowStyle, minWidth: 0, minHeight: '28px', padding: 0, border: 0,
          background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', textAlign: 'left' },
      }, h('span', { 'aria-hidden': true, style: { position: 'absolute', inset: 0 } }),
      h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '8px', textAlign: 'right' } },
        policyName, h('span', { 'aria-hidden': true, style: { fontSize: '1.3em', lineHeight: 1,
          transform: expanded ? 'rotate(90deg)' : 'none' } }, '›')))) : null,
    inDialog && detailMode === 'expanded' ? h(FormattedHint, { text: t('reuse.guide') }) : null,
    !inDialog || expanded ? h('fieldset', { 'aria-label': t('reuse.label'),
      style: { border: 0, margin: 0, padding: 0, minWidth: 0, color: 'inherit' } },
      inDialog ? null : h('legend', { style: { padding: 0, fontWeight: 600, marginBottom: '4px' } },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, t('reuse.label'), policyHint)),
      !inDialog && detailMode === 'expanded' ? h(FormattedHint, { text: t('reuse.guide') }) : null,
      ['adaptive', 'strict', 'independent'].map((key) => {
        const label = t(`reuse.${key}`)
        const text = t(`reuse.${key}.note`)
        return h('div', { key, style: {
          borderRadius: '7px', padding: '6px', overflowWrap: 'anywhere', whiteSpace: 'normal',
          background: policy === key ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 12%, transparent)' : 'transparent',
        } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0,
            flex: detailMode === 'tooltip' ? '0 1 auto' : 1, cursor: editable ? 'pointer' : 'default' } },
          h('input', {
            type: 'radio', name: `childReusePolicy-${configScope}`, value: key, checked: policy === key,
            disabled: !editable, style: allowedCheckboxStyle(editable),
            onChange: () => saveField('childReusePolicy', key),
          }), h('strong', null, label)),
          detailMode === 'tooltip' ? h(HintTooltip, { text, label }) : null),
        detailMode === 'expanded' ? h(FormattedHint, { text, style: { marginInlineStart: '20px' } }) : null)
      })) : null,
    h('div', { style: behaviorRowStyle },
      h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, h('strong', null, t('reuse.timeout')),
        detailMode === 'tooltip' ? h(HintTooltip, { text: timeoutHint, label: t('reuse.timeout') }) : null),
      h('input', {
        type: 'number', step: 1, min: IDLE.min, max: IDLE.max, disabled,
        'aria-label': t('reuse.timeout'),
        style: disabled ? { ...behaviorInputStyle, cursor: 'not-allowed', opacity: 0.5 } : behaviorInputStyle,
        value: disabled ? minutes : draft ?? minutes,
        onChange: (event) => {
          const value = event.target.value
          setDraft(value)
          if (!draftMode) return
          const next = Number(value)
          const valid = value.trim() !== '' && Number.isInteger(next) && next >= IDLE.min && next <= IDLE.max
          setInvalid(!disabled && !valid)
          if (disabled) return
          onValidityChange(valid ? null : t('reuse.invalid'))
          if (valid) void saveField(IDLE.key, next)
        }, onBlur: commit,
        onKeyDown: (event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
        },
      })),
    invalid && !disabled ? h('span', { role: 'alert', style: alertStyle }, t('reuse.invalid')) : null,
    detailMode === 'expanded' ? h(FormattedHint, { text: timeoutHint }) : null)
}

const workspaceTableRowStyle = {
  display: 'grid',
  boxSizing: 'border-box',
  gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr) 28px',
  alignItems: 'start',
  gap: '8px',
}
const scenarioButtonStyle = {
  ...modelButtonStyle,
  minWidth: 0,
  color: 'var(--dsw-alias-label-primary, inherit)',
}
const customScenarioStyle = {
  width: '100%',
  maxWidth: '100%',
  minWidth: 0,
  boxSizing: 'border-box',
  display: 'block',
  borderRadius: '8px',
  border: panelBorder,
  background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 6%, transparent))',
  color: 'var(--dsw-alias-label-primary, inherit)',
  font: 'inherit',
  lineHeight: '18px',
  padding: '4px 8px',
  resize: 'none',
  margin: 0,
}
const customScenarioLineHeight = 28

/**
 * Pick a preset id (or the empty id for a custom scenario) in a themed body portal.
 * @param {{ presets: { id: string, label: string }[], selected: string, disabled: boolean,
 *   onChange: (id: string) => unknown, listRef: { current: HTMLElement | null },
 *   t: (key: string) => string }} props
 */
function ScenarioPicker({ presets, selected, disabled, onChange, listRef, t }) {
  const [open, setOpen] = React.useState(false)
  const [active, setActive] = React.useState(0)
  const [placement, setPlacement] = React.useState(null)
  const [hoverDetail, setHoverDetail] = React.useState(null)
  const trigger = React.useRef(null)
  const triggerLabel = React.useRef(null)
  const hoverTimer = React.useRef(null)
  const list = React.useRef(null)
  const options = React.useRef([])
  const label = t('scenarioRouting.scenario')
  const items = [...presets, { id: '', label: t('scenarioRouting.custom') }]
  const selectedIndex = items.findIndex(({ id }) => id === selected)
  const initialIndex = selectedIndex === -1 ? items.length - 1 : selectedIndex
  let attachedList = null
  const bindList = (node) => {
    if (node !== null) {
      attachedList = node
      list.current = node
      listRef.current = node
    } else if (attachedList !== null) {
      if (listRef.current === attachedList) listRef.current = null
      if (list.current === attachedList) list.current = null
      attachedList = null
    }
  }

  const clearHoverDetail = () => {
    if (hoverTimer.current !== null) {
      clearTimeout(hoverTimer.current)
      hoverTimer.current = null
    }
    setHoverDetail(null)
  }
  const scheduleHoverDetail = (text, measureNode, anchorNode) => {
    clearHoverDetail()
    if (!text || !isTextTruncated(measureNode)) return
    hoverTimer.current = setTimeout(() => {
      hoverTimer.current = null
      if (!isTextTruncated(measureNode)) return
      const rect = (anchorNode ?? measureNode)?.getBoundingClientRect?.()
      const tipPlacement = horizontalTooltipPlacement(
        rect, winOf(anchorNode ?? measureNode)?.innerWidth ?? 1024,
      )
      if (tipPlacement !== null) setHoverDetail({ text, placement: tipPlacement })
    }, HOVER_DETAIL_DELAY_MS)
  }

  const show = (index) => {
    clearHoverDetail()
    setActive(index)
    setOpen(true)
  }
  const dismiss = (restoreFocus = false) => {
    clearHoverDetail()
    setOpen(false)
    if (restoreFocus) trigger.current?.focus?.({ preventScroll: true })
  }
  const choose = (id) => {
    dismiss(true)
    if (id !== selected) return onChange(id)
    return undefined
  }
  const focusOption = (index) => {
    const option = options.current[index]
    const box = list.current
    option?.focus?.({ preventScroll: true })
    if (!option || !box) return
    const top = option.offsetTop
    const bottom = top + option.offsetHeight
    if (top < box.scrollTop) box.scrollTop = top
    else if (bottom > box.scrollTop + box.clientHeight) {
      box.scrollTop = bottom - box.clientHeight
    }
  }
  const onKeyDown = (event) => {
    clearHoverDetail()
    const { key } = event
    if (key !== 'ArrowDown' && key !== 'ArrowUp' &&
        (!open || (key !== 'Escape' && key !== 'Enter'))) return undefined
    event.preventDefault()
    if (key === 'Escape') {
      event.stopPropagation()
      dismiss(true)
    } else if (key === 'Enter') {
      return choose(items[active].id)
    } else if (!open) {
      show(initialIndex)
    } else {
      const index = options.current.indexOf(event.target)
      const step = key === 'ArrowDown' ? 1 : -1
      const next = ((index < 0 ? active : index) + step + items.length) % items.length
      setActive(next)
      focusOption(next)
    }
    return undefined
  }

  useLayoutEffect(() => {
    if (!open) return undefined
    const win = winOf(trigger.current)
    if (!win) return undefined
    focusOption(active)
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
    if (!open) return undefined
    const outside = (event) => {
      if (contains(trigger, event.target) || contains(list, event.target)) return
      // A hint bubble is portalled to the body, so pressing inside it is not "outside".
      if (event.target?.closest?.(HINT_TOOLTIP_SELECTOR)) return
      dismiss()
    }
    doc?.addEventListener?.('pointerdown', outside, true)
    return () => doc?.removeEventListener?.('pointerdown', outside, true)
  }, [open])
  React.useEffect(() => clearHoverDetail, [open, disabled])
  React.useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  const listbox = open ? h('div', {
    ref: bindList,
    role: 'listbox',
    'aria-label': label,
    'data-side': placement?.side,
    style: dropdownStyleOf(placement),
    onKeyDown,
    onScroll: clearHoverDetail,
    onBlur: (event) => {
      if (!contains(list, event.relatedTarget) && !contains(trigger, event.relatedTarget)) dismiss()
    },
  }, items.flatMap(({ id, label: text }, index) => {
    const option = h('button', {
      key: id,
      ref: (node) => { options.current[index] = node },
      type: 'button',
      role: 'option',
      tabIndex: -1,
      'data-value': id,
      'aria-selected': id === selected,
      style: optionStyle(active === index, id === selected),
      onMouseEnter: (event) => {
        setActive(index)
        const node = options.current[index] ?? event?.currentTarget
        scheduleHoverDetail(text, node, node)
      },
      onMouseLeave: clearHoverDetail,
      onClick: () => choose(id),
    }, text)
    if (id === '' && presets.length > 0) {
      return [
        h('div', {
          key: '__custom_separator__',
          role: 'separator',
          style: { borderTop: panelBorder, marginBlock: '4px', marginInline: '4px' },
        }),
        option,
      ]
    }
    return [option]
  })) : null
  const hoverTooltip = hoverDetail ? h('div', {
    role: 'tooltip',
    'data-scenario-hover-detail': 'true',
    'data-side': hoverDetail.placement.side,
    style: horizontalTooltipStyleOf(hoverDetail.placement),
  }, hoverDetail.text) : null
  return h(React.Fragment ?? 'div', null,
    h('button', {
      ref: trigger,
      type: 'button',
      style: scenarioButtonStyle,
      disabled,
      'aria-haspopup': 'listbox',
      'aria-expanded': open,
      'aria-label': label,
      'data-value': selected,
      onKeyDown,
      onMouseEnter: () => {
        if (!open) scheduleHoverDetail(items[initialIndex].label, triggerLabel.current, trigger.current)
      },
      onMouseLeave: clearHoverDetail,
      onClick: () => {
        clearHoverDetail()
        return open ? dismiss() : show(initialIndex)
      },
    },
    h('span', { ref: triggerLabel, style: {
      minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
    } }, items[initialIndex].label),
    h('span', { 'aria-hidden': true, style: {
      color: 'var(--dsw-alias-label-tertiary, inherit)', flex: 'none',
    } }, open ? '▴' : '▾')),
    portalToBody(listbox, trigger.current),
    portalToBody(hoverTooltip, trigger.current),
  )
}

/**
 * Edit a single-line scenario with soft wrapping while focused.
 * @param {{ value: string, disabled: boolean, placeholder: string,
 *   onChange: (value: string) => unknown, onCommit: () => unknown }} props
 */
function CustomScenarioInput({ value, disabled, placeholder, onChange, onCommit }) {
  const [focused, setFocused] = React.useState(false)
  const field = React.useRef(null)
  const committing = React.useRef(false)
  const collapsedHeight = customScenarioLineHeight + 'px'
  const expand = (node) => {
    if (!node?.style) return
    node.style.height = '0px'
    const height = node.scrollHeight > 0 ? node.scrollHeight + 2 : 0
    node.style.height = Math.max(customScenarioLineHeight, height) + 'px'
  }
  const collapse = (node) => {
    setFocused(false)
    if (!node?.style) return
    node.style.height = collapsedHeight
    node.scrollTop = 0
    node.scrollLeft = 0
  }
  useLayoutEffect(() => {
    if (focused) expand(field.current)
  }, [focused, value])

  return h('textarea', {
    ref: field,
    rows: 1,
    value,
    disabled,
    placeholder,
    'aria-label': placeholder,
    'data-custom-scenario': 'true',
    'data-expanded': focused ? 'true' : 'false',
    style: {
      ...customScenarioStyle,
      height: collapsedHeight,
      ...(focused ? {
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
        overflowX: 'hidden',
        overflowY: 'hidden',
      } : {
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      }),
    },
    onFocus: () => setFocused(true),
    onChange: (event) => {
      const text = event.target.value
      const singleLine = text.replace(/[\r\n\u2028\u2029]+/g, ' ')
      if (focused && text === singleLine) expand(event.currentTarget ?? field.current)
      return onChange(singleLine)
    },
    onBlur: (event) => {
      collapse(event?.currentTarget ?? field.current)
      if (!committing.current) return onCommit()
      return undefined
    },
    onKeyDown: (event) => {
      const node = event.currentTarget ?? field.current
      if (event.key === 'Escape' && focused) {
        event.preventDefault()
        event.stopPropagation()
        node?.blur?.()
      } else if (event.key === 'Enter' && !event.nativeEvent?.isComposing) {
        event.preventDefault()
        committing.current = true
        try {
          const result = onCommit()
          collapse(node)
          node?.blur?.()
          return result
        } finally {
          committing.current = false
        }
      }
      return undefined
    },
  })
}
