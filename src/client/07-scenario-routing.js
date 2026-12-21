
function interpolateCount(template, count) {
  return typeof template === 'string' ? template.replace('{count}', String(count)) : String(count)
}

const summaryBarStyle = (enabled) => ({
  width: '100%',
  // A long model list must never widen the bar past the left column: the zero minimum
  // plus hidden overflow keep the bar inside the 500px column and let the text ellipsise.
  maxWidth: '100%',
  minWidth: 0,
  overflow: 'hidden',
  minHeight: '36px',
  boxSizing: 'border-box',
  padding: '7px 10px',
  borderRadius: '8px',
  border: subtleHairline,
  background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 3%, transparent))',
  boxShadow: 'inset 0 1px 0 color-mix(in srgb, currentColor 6%, transparent)',
  color: 'var(--dsw-alias-label-primary, inherit)',
  font: 'inherit',
  fontSize: '12px',
  lineHeight: 1.35,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '10px',
  textAlign: 'left',
  cursor: 'pointer',
  opacity: enabled ? 1 : 0.62,
})

const summaryActionStyle = {
  flex: 'none', display: 'inline-flex', alignItems: 'center', gap: '3px',
  color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
  fontWeight: 500,
}
const summaryClipStyle = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
// Equal outer tracks keep effort centered even when a model has no badge.
const summaryRowStyle = {
  display: 'grid', gridTemplateColumns: 'min(10em, 34%) minmax(0, 1fr) min(10em, 34%)',
  gap: '6px', minWidth: 0, alignItems: 'center',
}

/**
 * Render the compact left-column Scenario Routing block (switch + embedded summary bar).
 * @param {{routing: object, groups: object[], agentPresets?: object[], defaultAgentPreset?: string,
 *   sessionEnabled: boolean, manageTrigger?: object, modalOpen?: boolean,
 *   onManage?: () => void, t: (key: string) => string}} props
 */
function ScenarioRoutingSection({
  routing, groups = [], agentPresets = [], defaultAgentPreset = '',
  sessionEnabled, manageTrigger, modalOpen = false, onManage, t,
}) {
  const { rows, problem, presets = workspacePresets(t) } = routing
  const validRows = rows.filter(row => row.enabled !== false && workspaceEntry(row))
  const enabled = validRows.length > 0
  const summaryRows = validRows.map((row) => {
    const found = findModel(groups, row.route)
    const name = found?.name ?? row.route.model
    const preset = row.agentPreset === INHERIT_AGENT_PRESET_SENTINEL
      ? ''
      : (row.agentPreset || defaultAgentPreset)
    const ptc = isIndependentAgentPreset(preset) && resolveAgentPresetDisplay(preset, agentPresets).ptc
    const effort = found?.reasoning?.efforts?.find(item => item.id === row.route.effort)?.name ||
      row.route.effort || t('route.effortDefault')
    const label = scenarioTag(row, presets, t) || row.scenario
    return h('span', {
      key: row.id, 'data-row': 'scenario-summary', title: `${name}${ptc ? ' (PTC)' : ''} · ${effort} · ${label}`,
      style: summaryRowStyle,
    },
    h('span', { style: { display: 'flex', alignItems: 'center', minWidth: 0, gap: '6px', overflow: 'hidden' } },
      h('span', { 'data-summary-text': 'true', style: { ...summaryClipStyle, fontWeight: 600 } }, name),
      ptc ? h(PtcBadge) : null),
    h('span', { style: { ...summaryClipStyle, textAlign: 'center' } }, effort),
    h('span', { style: { ...summaryClipStyle, textAlign: 'right', color: summaryActionStyle.color } }, label))
  })
  const emptySummary = t('scenarioRouting.summaryEmptyOff')
  return h(
    'section',
    {
      'data-section': 'scenario-model-routing',
      style: {
        display: 'grid',
        // Keep long model names inside the available column.
        gridTemplateColumns: 'minmax(0, 1fr)',
        gap: '8px',
        minWidth: 0,
        width: '100%',
        boxSizing: 'border-box',
      },
    },
    h('strong', null, t('scenarioRouting.title')),
    !modalOpen && problem ? h('div', { role: 'alert', style: alertStyle }, problem) : null,
    h(
      'button',
      {
        ref: manageTrigger,
        type: 'button',
        className: 'dsh-orch-summary-bar',
        'data-action': 'scenario-routing-manage',
        'data-enabled': enabled ? 'true' : 'false',
        'aria-haspopup': 'dialog',
        'aria-expanded': modalOpen,
        style: summaryBarStyle(enabled),
        onClick: onManage,
      },
      h(
        'span',
        {
          style: {
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr)',
            gap: '5px',
            minWidth: 0,
            // A definite zero basis, not `auto`: `auto` would let the text's max-content
            // width win the free-space pass and push the trailing "管理 ›" out of the bar.
            flex: '1 1 0px',
            overflow: 'hidden',
          },
        },
        summaryRows.length ? summaryRows : h('span', { style: summaryClipStyle }, emptySummary),
      ),
      h(
        'span',
        { style: summaryActionStyle },
        t(enabled ? 'scenarioRouting.manage' : 'scenarioRouting.edit'),
        h('span', { className: 'dsh-orch-summary-arrow', 'aria-hidden': true }, '›'),
      ),
    ),
  )
}

const scenarioModalPanelStyle = {
  ...popoverSurface,
  width: 'min(820px, calc(100vw - 32px))',
  maxHeight: 'min(80vh, calc(100vh - var(--dsh-frame-overlay-top, 0px) - 32px))',
  minHeight: 'min(420px, 70vh)',
  display: 'flex',
  flexDirection: 'column',
  overflow: 'hidden',
  boxSizing: 'border-box',
  border: subtleHairline,
  boxShadow: '0 18px 48px color-mix(in srgb, var(--dsw-alias-bg-mask, currentColor) 42%, transparent), inset 0 1px 0 color-mix(in srgb, currentColor 6%, transparent)',
}
const scenarioModalHeaderStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '10px',
  padding: '12px 16px',
  borderBottom: subtleHairline,
  flex: 'none',
}
const scenarioModalBodyStyle = {
  display: 'grid',
  // A narrower list pane: the editor needs the width more than the scenario names do,
  // which stay readable because the rows truncate on one line.
  gridTemplateColumns: 'minmax(196px, 28%) minmax(0, 1fr)',
  flex: '1 1 auto',
  minHeight: 0,
  overflow: 'hidden',
}
const scenarioModalListPaneStyle = {
  display: 'flex',
  flexDirection: 'column',
  minWidth: 0,
  minHeight: 0,
  borderRight: subtleHairline,
  background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 2%, transparent))',
}
const scenarioModalEditorPaneStyle = {
  display: 'flex',
  flexDirection: 'column',
  gap: '12px',
  padding: '14px 16px',
  minWidth: 0,
  minHeight: 0,
  overflowY: 'auto',
  overflowX: 'hidden',
  overscrollBehavior: 'contain',
}
const scenarioModalFooterStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: '12px',
  padding: '10px 16px',
  borderTop: subtleHairline,
  flex: 'none',
}
const libraryColumn = 'min(30%, 140px)'
const tagColumn = 'min(22%, 104px)'
const headerGap = '8px'
const scenarioFieldStyle = {
  display: 'grid', gap: '6px', minWidth: 0, gridTemplateColumns: 'minmax(0, 1fr)',
}
const segmentedGroupStyle = {
  display: 'inline-grid',
  gridTemplateColumns: '1fr 1fr',
  padding: '2px',
  gap: '2px',
  borderRadius: '8px',
  border: subtleHairline,
  background: 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 4%, transparent))',
  width: '100%',
  maxWidth: '280px',
  boxSizing: 'border-box',
}
const segmentedButtonStyle = (active, disabled) => ({
  height: '26px',
  padding: '0 10px',
  borderRadius: '6px',
  border: active ? '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 42%, transparent)' : '1px solid transparent',
  background: active ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 16%, transparent)' : 'transparent',
  color: active ? 'var(--dsw-alias-label-primary, inherit)' : 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, inherit))',
  font: 'inherit',
  fontSize: '12px',
  fontWeight: active ? 600 : 500,
  cursor: disabled ? 'default' : 'pointer',
  opacity: disabled ? 0.55 : 1,
})
const presetChipStyle = (selected, disabled) => ({
  padding: '7px 10px',
  borderRadius: '8px',
  border: selected ? '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 52%, transparent)' : subtleHairline,
  background: selected
    ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 14%, transparent)'
    : 'var(--dsw-alias-fill-tertiary, color-mix(in srgb, currentColor 3%, transparent))',
  color: 'var(--dsw-alias-label-primary, inherit)',
  font: 'inherit',
  fontSize: '12px',
  fontWeight: selected ? 600 : 400,
  lineHeight: 1.3,
  textAlign: 'left',
  cursor: disabled ? 'default' : 'pointer',
  opacity: disabled ? 0.55 : 1,
  boxSizing: 'border-box',
})
const modalTextareaStyle = {
  width: '100%',
  minHeight: '84px',
  maxHeight: '180px',
  boxSizing: 'border-box',
  display: 'block',
  borderRadius: '8px',
  border: subtleHairline,
  background: 'var(--dsw-alias-bg-layer-1, color-mix(in srgb, currentColor 3%, transparent))',
  color: 'var(--dsw-alias-label-primary, inherit)',
  font: 'inherit',
  fontSize: '12px',
  lineHeight: 1.5,
  padding: '8px 10px',
  resize: 'vertical',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
}

const scenarioChainStyle = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '8px', minWidth: 0 }
const scenarioCardStyle = { ...scenarioChainStyle, border: subtleHairline, borderRadius: '10px', padding: '12px', gap: '10px' }

/** One scenario navigation row; the default-fallback row is navigation only because its switch lives in card 02.
 * @param {{ id: string|number, title: string, checked: boolean, selected: boolean, disabled: boolean,
 *   onSelect: (id: string|number) => void, onToggle: (enabled: boolean) => unknown }} options
 */
function renderScenarioNavigationItem({ id, title, checked, selected, disabled, onSelect, onToggle }) {
  const primary = id === 'default'
  return h('div', { key: id, style: { display: 'flex', alignItems: 'center', gap: '6px',
    paddingRight: '10px', minWidth: 0, borderLeft: `3px solid ${selected ? mintAccent : 'transparent'}`,
    background: selected ? `color-mix(in srgb, ${mintAccent} 10%, transparent)` : 'transparent' } },
    h('button', { type: 'button', className: 'dsh-orch-list-row', 'aria-pressed': selected,
      'data-row': primary ? 'default-fallback' : 'scenario-routing-item', 'data-row-id': String(id),
      title, onClick: () => onSelect(id),
      style: { ...summaryClipStyle, minWidth: 0, flex: 1, padding: '12px 8px', textAlign: 'left',
        font: 'inherit', fontWeight: selected || primary ? 600 : 400, color: 'inherit',
        background: 'transparent', border: 0, cursor: 'pointer' } }, title),
    // The default fallback row is navigation only: its switch lives in the 02 card,
    // so a click here selects the row and never toggles the fallback by accident.
    primary ? null : h(EnableSwitch, { label: title, field: 'scenarioEnabled', checked, disabled, onChange: onToggle }))
}

/** Saved scenario-library dropdown for the active custom scenario. Storage and focus stay in the modal.
 * @param {{ library: object[]|null, removeKey: string|null, disabled: boolean, libraryDisabled: boolean,
 *   menuRef: object, t: (key: string) => string, onUse: (copy: object) => unknown,
 *   onRemove: (copy: object) => unknown, onRemoveIntent: (key: string|null) => unknown }} options
 */
function renderScenarioLibraryMenu({ library, removeKey, disabled, libraryDisabled, menuRef, t, onUse, onRemove, onRemoveIntent }) {
  return h('div', {
    ref: menuRef, className: 'dsh-orch-scenario-library',
    'data-list': 'scenario-library', role: 'group', 'aria-label': t('scenarioRouting.library'),
    // Anchor between the type controls and the bottom of the effort/preset row.
    style: { ...dropdownStyle, position: 'absolute', gridRow: '2 / 5', gridColumn: '1',
      left: `calc(100% - ${libraryColumn} - ${headerGap} - ${tagColumn})`, right: 'auto',
      top: '-8px', width: 'min(228px, 100%)', maxHeight: 'calc(100% + 8px)',
      overflowX: 'hidden', overscrollBehavior: 'contain', gridTemplateColumns: 'minmax(0, 1fr)' },
    onKeyDown: event => {
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return
      const choices = [...event.currentTarget.querySelectorAll('[data-action="use-scenario-copy"]:enabled')]
      if (!choices.length) return
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      choices[(choices.indexOf(event.target) + step + choices.length) % choices.length].focus()
    },
  }, !library?.length ? h('span', { style: hintStyle }, t('scenarioRouting.emptyLibrary')) :
    library.map(copy => {
      const key = JSON.stringify(copy)
      const label = copy.scenarioLabel || t('scenarioRouting.emptyLabel')
      const confirm = removeKey === key
      const removeLabel = t(confirm ? 'scenarioRouting.confirmRemove' : 'scenarioRouting.removeCopy')
      return h('div', { key, className: 'dsh-orch-copy-row', style: { ...headingRowStyle, borderRadius: '6px', padding: '4px 6px' } },
        h('button', {
          type: 'button', 'data-action': 'use-scenario-copy', disabled,
          title: copy.scenario,
          style: { display: 'grid', gap: '2px', flex: 1, minWidth: 0, padding: '4px 0', textAlign: 'left',
            font: 'inherit', color: 'inherit', border: 0, background: 'transparent',
            opacity: disabled ? 0.5 : 1, cursor: disabled ? 'not-allowed' : 'pointer' },
          onClick: () => onUse(copy),
        }, h('strong', { style: summaryClipStyle }, label),
        h('span', { style: { ...hintStyle, ...summaryClipStyle } }, copy.scenario)),
        h('button', {
          type: 'button', 'data-action': 'remove-scenario-copy', disabled: libraryDisabled,
          title: removeLabel, 'aria-label': `${removeLabel} · ${label}`,
          style: { ...baseStyle, flex: 'none', padding: '0 6px', fontSize: '11px' },
          onClick: () => confirm ? onRemove(copy) : onRemoveIntent(key),
          onBlur: () => onRemoveIntent(null),
        }, confirm ? removeLabel : '×'))
    }))
}

/** First-run scenario list state: hint text plus one quick-add chip per built-in preset.
 * @param {{ presets: object[], disabled: boolean, atLimit: boolean, t: (key: string) => string,
 *   onAdd: (presetId?: string) => unknown }} options
 */
function renderScenarioEmptyState({ presets, disabled, atLimit, t, onAdd }) {
  return h(
    'div',
    { 'data-empty': 'scenario-routing', style: { padding: '14px 12px', display: 'grid', gap: '10px' } },
    h(
      'div',
      { style: { display: 'grid', gap: '4px' } },
      h('div', { style: { fontWeight: 600 } }, t('scenarioRouting.emptyTitle')),
      h('div', { style: hintStyle }, t('scenarioRouting.emptyHint')),
    ),
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
      presets.map((preset) => h('button', {
        key: preset.id,
        type: 'button',
        className: 'dsh-orch-preset-chip',
        'data-action': 'quick-add-preset',
        'data-preset-id': preset.id,
        disabled: disabled || atLimit,
        style: presetChipStyle(false, disabled || atLimit),
        onClick: () => onAdd(preset.id),
      }, '+ ' + preset.label)),
    ),
  )
}

/** Segmented fallback choices; selecting the active value again is a no-op.
 * @param {{ field: string, label: string, values: string[], active: string, disabled: boolean,
 *   t: (key: string) => string, onSelect: (value: string) => unknown }} options
 */
function renderScenarioFallbackChoices({ field, label, values, active, disabled, t, onSelect }) {
  return h('div', {
    role: 'group', 'aria-label': t(label), 'data-field': field,
    style: { ...segmentedGroupStyle, display: 'flex', flexWrap: 'wrap', width: 'auto', height: 'auto' },
  }, values.map(value => h('button', { key: value, type: 'button', 'aria-pressed': value === active,
    'data-value': value, className: 'dsh-orch-segment-btn', disabled,
    style: { ...segmentedButtonStyle(value === active, disabled), flex: '1 1 auto', whiteSpace: 'normal' },
    onClick: () => value === active ? undefined : onSelect(value),
  }, t('fallback.' + value))))
}

/** Numbered heading row for a default-fallback step card.
 * @param {{ number: string, title: string, control: unknown, t: (key: string) => string }} options
 */
function renderScenarioFallbackHeading({ number, title, control, t }) {
  return h('div', { style: { ...headingRowStyle, flexWrap: 'wrap' } },
    h('strong', null, h('span', { style: { ...scopeBadgeStyle, marginRight: '8px', fontVariantNumeric: 'tabular-nums' } }, number), t(title)),
    control)
}

/** Editable fallback chain shared by the 02 default card and a custom scenario; every mutation copies and commits.
 * @param {{ routes: object[], commit: (routes: object[]) => unknown, groups: object[], disabled: boolean,
 *   modelsLoading: boolean, scenarioList: object, t: (key: string) => string }} options
 */
function renderScenarioFallbackChain({ routes, commit, groups, disabled, modelsLoading, scenarioList, t }) {
  const atCapacity = routes.length >= MAX_FALLBACK_ROUTES
  const picker = (route, index) => h(RouteRow, {
    label: route ? `${t('fallback.switch')} ${index + 1}` : t('fallback.add'),
    route: fromSessionRoute(route), groups, listRef: scenarioList, t,
    disabled: disabled || modelsLoading, hideLabel: true, allowUnset: false, unsetLabel: t('fallback.add'),
    onChange: next => {
      const model = toSessionRoute(next)
      if (!model || index >= MAX_FALLBACK_ROUTES) return
      const copy = routes.slice()
      copy[index] = model
      return commit(copy)
    },
  })
  const action = (name, symbol, index, offset) => {
    const target = index + offset
    const label = `${t('fallback.' + name)} · ${routes[index].model}`
    return h('button', { type: 'button', 'aria-label': label, title: label, 'data-action': 'fallback-' + name,
      style: { ...baseStyle, padding: '0 6px', minWidth: '24px' },
      disabled: disabled || target < 0 || target >= routes.length,
      onClick: () => {
        const copy = routes.slice()
        const [item] = copy.splice(index, 1)
        if (offset) copy.splice(target, 0, item)
        return commit(copy)
      },
    }, symbol)
  }
  return h('div', { style: scenarioChainStyle, 'data-list': 'fallback-chain' },
    routes.length ? null : h('span', { style: hintStyle }, t('fallback.empty')),
    routes.map((route, index) => h('div', { key: index, 'data-row': 'fallback-route',
      style: { ...headingRowStyle, alignItems: 'flex-start', borderTop: subtleHairline, paddingTop: '8px', flexWrap: 'wrap' } },
      h('span', { style: { ...hintStyle, lineHeight: '28px' } }, String(index + 1).padStart(2, '0')),
      h('div', { style: { flex: '1 1 144px', minWidth: 0 } }, picker(route, index)),
      h('div', { style: { ...headingRowStyle, marginLeft: 'auto', gap: '3px' } },
        action('up', '↑', index, -1), action('down', '↓', index, 1), action('remove', '×', index, 0)))),
    atCapacity ? h('span', { style: hintStyle }, t('fallback.limit')) : picker(null, routes.length))
}

/** Default-fallback editor shown when no single scenario is selected; writes go straight to config fields.
 * @param {{ config: object, disabled: boolean, groups: object[], modelsLoading: boolean, scenarioList: object,
 *   saveField: (field: string, value: unknown) => unknown, t: (key: string) => string }} options
 */
function renderScenarioFallbackDefaults({ config, disabled, groups, modelsLoading, scenarioList, saveField, t }) {
  const defaults = config.workerFallbackRoutes ?? []
  return h('div', { 'data-section': 'default-fallback', style: scenarioChainStyle },
    h('section', { style: scenarioCardStyle, 'data-step': '01' },
      renderScenarioFallbackHeading({ number: '01', title: 'fallback.retry', t,
        control: h(EnableSwitch, { label: t('fallback.retry'), field: 'autoRetryEnabled',
          checked: config.autoRetryEnabled !== false, disabled, onChange: value => saveField('autoRetryEnabled', value) }) }),
      h('span', { style: hintStyle }, t('fallback.retryNote')),
      h('label', { style: headingRowStyle }, t('fallback.attempts'),
        h(CustomSelect, { value: String(config.autoRetryMaxAttempts ?? 2),
          options: [1, 2, 3].map(n => ({ value: String(n), label: String(n) })),
          disabled: disabled || config.autoRetryEnabled === false, width: '76px',
          ariaLabel: t('fallback.attempts'), dataField: 'autoRetryMaxAttempts',
          onChange: value => saveField('autoRetryMaxAttempts', Number(value)) }))),
    h('div', { style: { ...hintStyle, paddingInline: '14px' } }, '↓  ', t('fallback.next')),
    h('section', { style: scenarioCardStyle, 'data-step': '02' },
      renderScenarioFallbackHeading({ number: '02', title: 'fallback.switch', t,
        control: h(EnableSwitch, { label: t('fallback.switch'),
          field: 'workerFallbackEnabled', checked: config.workerFallbackEnabled, disabled,
          onChange: value => saveField('workerFallbackEnabled', value) }) }),
      renderScenarioFallbackChoices({ field: 'workerFallbackMode', label: 'fallback.mode', values: FALLBACK_MODES,
        active: config.workerFallbackMode, disabled, t, onSelect: mode => saveField('workerFallbackMode', mode) }),
      !config.workerFallbackEnabled ? h('span', { style: hintStyle }, t('fallback.off')) : null,
      renderScenarioFallbackChain({ routes: defaults, commit: routes => saveField('workerFallbackRoutes', routes),
        groups, disabled, modelsLoading, scenarioList, t })))
}

/** Per-scenario fallback card: inherit the default chain, edit a custom chain, or explicitly disable fallback.
 * @param {{ row: object, config: object, disabled: boolean, groups: object[], modelsLoading: boolean,
 *   scenarioList: object, t: (key: string) => string, onUpdate: (change: object, persist?: boolean) => unknown }} options
 */
function renderScenarioFallbackSection({ row, config, disabled, groups, modelsLoading, scenarioList, t, onUpdate }) {
  const routes = row.fallbackRoutes
  const defaults = config.workerFallbackRoutes ?? []
  const mode = row.customDraft || routes?.length ? 'custom' : routes ? 'none' : 'inherit'
  const commit = fallbackRoutes => onUpdate({ fallbackRoutes, customDraft: false })
  const summary = defaults.map(route => [route.model, route.reasoningEffort].filter(Boolean).join(' · ')).join(' → ')
  return h('section', { style: scenarioCardStyle, 'data-section': 'scenario-fallback' },
    h('strong', null, t('fallback.scenario')),
    renderScenarioFallbackChoices({ field: 'fallbackRoutes', label: 'fallback.scenario', values: ['inherit', 'custom', 'none'],
      active: mode, disabled, t,
      onSelect: value => {
        // Until the first model is chosen, keep a custom draft local: [] explicitly disables fallback.
        if (value === 'custom') return onUpdate({ customDraft: true }, false)
        return commit(value === 'none' ? [] : undefined)
      } }),
    mode === 'inherit' ? h('span', { style: { ...hintStyle, overflowWrap: 'anywhere' } },
      config.workerFallbackEnabled ? '' : t('fallback.off') + ' ', summary || t('fallback.empty')) : null,
    mode === 'custom' ? h('span', { style: hintStyle }, t('fallback.note')) : null,
    mode === 'custom' ? renderScenarioFallbackChain({ routes: routes ?? [], commit, groups, disabled, modelsLoading, scenarioList, t }) : null)
}

/** Scenario editor header frame: the title row (position, save-copy for custom rows, delete) and the three cells of the
 * first field row (type, library trigger, label). It closes the multi-column header grid; the definition, model,
 * selectors, notices and fallback card stay direct children of the single-column editor section.
 * @param {{ position: number, isCustom: boolean, savedCopy: boolean, libraryDisabled: boolean, scenarioMissing: boolean,
 *   disabled: boolean, t: (key: string) => string, onSaveCopy: () => unknown, onDelete: () => unknown,
 *   children: [typeField: unknown, libraryTrigger: unknown, labelField: unknown] }} options
 */
function renderScenarioEditorFrame({ position, isCustom, savedCopy, libraryDisabled, scenarioMissing, disabled, t, onSaveCopy, onDelete, children }) {
  return h(
    'div',
    { className: isCustom ? 'dsh-orch-custom-header' : undefined,
      style: { display: 'grid', gap: `12px ${headerGap}`, alignItems: 'center',
        gridTemplateColumns: isCustom
          ? `minmax(0, 1fr) ${libraryColumn} ${tagColumn}`
          : `minmax(0, 1fr) ${tagColumn}` } },
    h('span', { style: { fontWeight: 600, fontSize: '13px' } }, `${t('scenarioRouting.editing')} · #${position}`),
    isCustom ? h('button', {
      type: 'button', 'data-action': 'save-scenario-copy', disabled: libraryDisabled || scenarioMissing || savedCopy,
      style: { ...baseStyle, justifyContent: 'center', minHeight: '24px', height: 'auto',
        padding: '4px 6px', minWidth: 0, whiteSpace: 'normal' },
      onClick: () => onSaveCopy(),
    }, t(savedCopy ? 'scenarioRouting.copySaved' : 'scenarioRouting.saveCopy')) : null,
    h('button', {
      type: 'button',
      'data-action': 'delete-scenario',
      'aria-label': t('scenarioRouting.delete'),
      title: t('scenarioRouting.delete'),
      disabled,
      style: {
        ...baseStyle,
        justifyContent: 'center',
        minWidth: 0,
        height: '24px',
        padding: '0 10px',
        color: disabled ? 'var(--dsw-alias-label-tertiary, inherit)' : errorColor,
        borderColor: disabled ? undefined : 'color-mix(in srgb, currentColor 35%, transparent)',
      },
      onClick: () => onDelete(),
    }, t('scenarioRouting.delete')),
    ...children,
  )
}

/** Scenario-type segmented control: built-in preset chips or custom text.
 * @param {{ isCustom: boolean, disabled: boolean, t: (key: string) => string,
 *   onPreset: () => unknown, onCustom: () => unknown }} options
 */
function renderScenarioTypeField({ isCustom, disabled, t, onPreset, onCustom }) {
  return h(
    'div',
    { 'data-field': 'scenario-type', style: scenarioFieldStyle },
    h('span', { style: microLabelStyle }, t('scenarioRouting.typeLabel')),
    h(
      'div',
      { role: 'group', 'aria-label': t('scenarioRouting.typeLabel'), 'data-control': 'scenario-type-segment', style: segmentedGroupStyle },
      h('button', {
        type: 'button',
        className: 'dsh-orch-segment-btn',
        'data-segment': 'preset',
        'aria-pressed': !isCustom,
        disabled,
        style: segmentedButtonStyle(!isCustom, disabled),
        onClick: () => onPreset(),
      }, t('scenarioRouting.typePreset')),
      h('button', {
        type: 'button',
        className: 'dsh-orch-segment-btn',
        'data-segment': 'custom',
        'aria-pressed': isCustom,
        disabled,
        style: segmentedButtonStyle(isCustom, disabled),
        onClick: () => onCustom(),
      }, t('scenarioRouting.typeCustom')),
    ),
  )
}

/** Library dropdown trigger for custom scenarios; the modal keeps ownership of refs and keyboard focus.
 * @param {{ libraryOpen: boolean, libraryDisabled: boolean, triggerRef: object, t: (key: string) => string,
 *   onToggle: () => unknown, onKeyDown: (event: object) => unknown }} options
 */
function renderScenarioLibraryTrigger({ libraryOpen, libraryDisabled, triggerRef, t, onToggle, onKeyDown }) {
  return h('div', { style: scenarioFieldStyle },
    h('span', { style: microLabelStyle }, t('scenarioRouting.library')),
    h('button', {
      ref: triggerRef, type: 'button', 'data-action': 'toggle-scenario-library',
      'aria-expanded': libraryOpen, disabled: libraryDisabled,
      style: { ...modelButtonStyle, minWidth: 0, height: '32px', fontSize: '12px' },
      onClick: () => onToggle(),
      onKeyDown: event => onKeyDown(event),
    }, h('span', { style: summaryClipStyle }, t('scenarioRouting.apply')),
    h('span', { 'aria-hidden': true, style: { fontSize: '16px', lineHeight: 1,
      transform: libraryOpen ? 'rotate(90deg)' : 'rotate(0deg)' } }, '›')))
}

/** Scenario label input: a preset shows its localized tag read-only, a custom row edits its draft label.
 * @param {{ row: object, isCustom: boolean, presets: object[], disabled: boolean, t: (key: string) => string,
 *   onUpdate: (change: object, persist?: boolean) => unknown }} options
 */
function renderScenarioLabelField({ row, isCustom, presets, disabled, t, onUpdate }) {
  return h('label', { style: scenarioFieldStyle },
    h('span', { style: microLabelStyle }, t('scenarioRouting.label')),
    h('input', {
      type: 'text', size: 1, key: `label:${row.id}`, 'data-field': 'scenario-label',
      'aria-label': t('scenarioRouting.label'), disabled, readOnly: !isCustom,
      value: isCustom ? row.scenarioLabel ?? '' : scenarioTag(row, presets, t),
      style: { ...selectStyle, height: '32px', minWidth: 0 },
      onChange: isCustom ? event => onUpdate({ scenarioLabel: event.target.value }, false) : undefined,
      onBlur: isCustom ? () => onUpdate({}) : undefined,
      onKeyDown: event => {
        if (event.key === 'Enter' && !event.nativeEvent?.isComposing) event.currentTarget.blur()
      },
    }))
}

/** Scenario definition editor: a newline-normalizing textarea for custom text, or the preset chip grid.
 * @param {{ row: object, isCustom: boolean, matchedPresetId?: string, scenarioMissing: boolean, presets: object[],
 *   disabled: boolean, t: (key: string) => string, onUpdate: (change: object, persist?: boolean) => unknown }} options
 */
function renderScenarioDefinitionField({ row, isCustom, matchedPresetId, scenarioMissing, presets, disabled, t, onUpdate }) {
  if (isCustom) {
    return h(
      'div',
      { style: { display: 'grid', gap: '8px' } },
      h('span', { style: microLabelStyle }, t('scenarioRouting.customLabel')),
      h('textarea', {
        key: `custom:${row.id}`,
        rows: 4,
        value: row.scenario,
        disabled,
        placeholder: t('scenarioRouting.customPlaceholder'),
        'aria-label': t('scenarioRouting.customPlaceholder'),
        'data-custom-scenario': 'true',
        style: modalTextareaStyle,
        onChange: (event) => {
          const singleLine = event.target.value.replace(/[\r\n\u2028\u2029]+/g, ' ')
          return onUpdate({ scenario: singleLine, custom: true }, false)
        },
        onBlur: () => onUpdate({}),
        onKeyDown: (event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent?.isComposing) {
            event.preventDefault()
            return onUpdate({})
          }
          return undefined
        },
      }),
      scenarioMissing
        ? h('div', { 'data-validation': 'scenario', style: { ...alertStyle, fontSize: '11px' } },
            t('scenarioRouting.customRequired'))
        : null,
    )
  }
  return h(
    'div',
    { style: { display: 'grid', gap: '8px' } },
    h('span', { style: microLabelStyle }, t('scenarioRouting.presetLabel')),
    h(
      'div',
      {
        role: 'group',
        'aria-label': t('scenarioRouting.presetLabel'),
        style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '6px' },
      },
      presets.map((preset) => {
        const chosen = matchedPresetId === preset.id
        return h('button', {
          key: preset.id,
          type: 'button',
          className: 'dsh-orch-preset-chip',
          'data-preset-choice': preset.id,
          'aria-pressed': chosen,
          disabled,
          style: presetChipStyle(chosen, disabled),
          onClick: () => onUpdate({ scenario: preset.label, custom: false }),
        }, preset.label)
      }),
    ),
  )
}

/** Scenario model picker with the missing-model validation message.
 * @param {{ row: object, groups: object[], modelsLoading: boolean, modelMissing: boolean, disabled: boolean,
 *   scenarioList: object, t: (key: string) => string, onUpdate: (change: object, persist?: boolean) => unknown }} options
 */
function renderScenarioModelField({ row, groups, modelsLoading, modelMissing, disabled, scenarioList, t, onUpdate }) {
  return h(
    'div',
    { style: { display: 'grid', gap: '8px' } },
    h('span', { style: microLabelStyle }, t('scenarioRouting.model')),
    h(RouteRow, {
      key: `model:${row.id}`,
      label: t('scenarioRouting.model'),
      hideLabel: true,
      hideEffort: true,
      route: row.route,
      groups,
      disabled: disabled || modelsLoading,
      listRef: scenarioList,
      onChange: (route) => onUpdate({ route }),
      t,
    }),
    modelMissing
      ? h('div', { 'data-validation': 'model', style: { ...alertStyle, fontSize: '11px' } },
          t('scenarioRouting.modelRequired'))
      : null,
  )
}

/** Reasoning-effort selector for the active scenario route.
 * @param {{ row: object, efforts: object[], modelsLoading: boolean, disabled: boolean, t: (key: string) => string,
 *   onUpdate: (change: object, persist?: boolean) => unknown }} options
 */
function renderScenarioEffortField({ row, efforts, modelsLoading, disabled, t, onUpdate }) {
  return h(
    'div',
    { style: { display: 'grid', gap: '6px', minWidth: 0 } },
    h('span', { style: microLabelStyle }, t('route.effortLabel')),
    h(CustomSelect, {
      value: efforts.length === 0 ? '' : row.route.effort,
      options: efforts.length === 0
        ? [{ value: '', label: t('route.effortNone') }]
        : [{ value: '', label: t('route.effortDefault') },
          ...efforts.map((effort) => ({ value: effort.id, label: effort.name ?? effort.id }))],
      disabled: disabled || modelsLoading || efforts.length === 0,
      opacity: efforts.length === 0 ? 0.6 : 1,
      ariaLabel: t('scenarioRouting.model') + ' · ' + t('route.effort'),
      dataField: 'scenario-effort',
      onChange: (value) => onUpdate({ route: { ...row.route, effort: value } }),
    }),
  )
}

/** Agent-preset selector for the active scenario with its PTC badge.
 * @param {{ rowPreset: string, rowPresetDisplay: object|null, agentPresets: object[], disabled: boolean,
 *   t: (key: string) => string, onUpdate: (change: object, persist?: boolean) => unknown }} options
 */
function renderScenarioAgentPresetField({ rowPreset, rowPresetDisplay, agentPresets, disabled, t, onUpdate }) {
  return h(
    'div',
    { style: { display: 'grid', gap: '6px', minWidth: 0 } },
    h(
      'span',
      { style: microLabelStyle },
      h('span', null, t('scenarioRouting.agentPresetLabel')),
      rowPresetDisplay?.ptc ? h(PtcBadge) : null,
    ),
    h(AgentPresetSelect, {
      value: rowPreset,
      presets: agentPresets,
      disabled,
      ariaLabel: t('scenarioRouting.agentPresetLabel'),
      dataField: 'scenario-agent-preset',
      includeFollowDefault: true,
      onChange: (nextPreset) => onUpdate({ agentPreset: nextPreset }),
      t,
    }),
  )
}

/** Two-column effort and agent-preset row of the scenario editor.
 * @param {{ row: object, efforts: object[], modelsLoading: boolean, disabled: boolean, rowPreset: string,
 *   rowPresetDisplay: object|null, agentPresets: object[], t: (key: string) => string,
 *   onUpdate: (change: object, persist?: boolean) => unknown }} options
 */
function renderScenarioSelectors({ row, efforts, modelsLoading, disabled, rowPreset, rowPresetDisplay, agentPresets, t, onUpdate }) {
  return h(
    'div',
    { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '10px', alignItems: 'start' } },
    renderScenarioEffortField({ row, efforts, modelsLoading, disabled, t, onUpdate }),
    renderScenarioAgentPresetField({ rowPreset, rowPresetDisplay, agentPresets, disabled, t, onUpdate }),
  )
}

/** Scenario-routing dialog title row: modal title, scope badge and close button; the close ref stays in the modal.
 * @param {{ closeRef: object, sessionEnabled: boolean, t: (key: string) => string, onClose: () => unknown }} options
 */
function renderScenarioModalHeader({ closeRef, sessionEnabled, t, onClose }) {
  return h(
    'div',
    { style: scenarioModalHeaderStyle },
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
      h('strong', { style: { fontSize: '14px', letterSpacing: '-0.01em' } }, t('scenarioRouting.modalTitle')),
      h('span', { 'data-scope-badge': sessionEnabled ? 'session' : 'global', style: scopeBadgeStyle },
        t(sessionEnabled ? 'scenarioRouting.scopeSession' : 'scenarioRouting.scopeGlobal')),
    ),
    h('button', {
      ref: closeRef,
      type: 'button',
      'aria-label': t('scenarioRouting.close'),
      style: { ...baseStyle, height: '26px', padding: '0 10px' },
      onClick: onClose,
    }, '×'),
  )
}

/** Scenario-routing dialog footer: problem alert, hint, live save status and the done button.
 * @param {{ saving: boolean, problem?: string, saveError?: string, t: (key: string) => string,
 *   onClose: () => unknown }} options
 */
function renderScenarioModalFooter({ saving, problem, saveError, t, onClose }) {
  return h(
    'div',
    { style: scenarioModalFooterStyle },
    h(
      'div',
      { style: { display: 'grid', gap: '2px', minWidth: 0, flex: '1 1 auto' } },
      (problem || saveError) ? h('div', { role: 'alert', style: { ...alertStyle, fontSize: '11px' } }, problem || saveError) : null,
      h('span', { style: { ...hintStyle, fontSize: '11px' } }, t('scenarioRouting.footerHint')),
    ),
    h(
      'div',
      { style: { display: 'inline-flex', alignItems: 'center', gap: '10px', flex: 'none' } },
      h('span', {
        'aria-live': 'polite',
        'data-save-status': saving ? 'saving' : 'idle',
        style: { ...hintStyle, fontSize: '11px' },
      }, saving ? t('scenarioRouting.saving') : (!problem && !saveError ? t('scenarioRouting.saved') : '')),
      h('button', {
        type: 'button',
        'data-action': 'scenario-routing-done',
        style: {
          ...baseStyle,
          borderColor: 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 48%, transparent)',
          background: 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 16%, transparent)',
          fontWeight: 600,
          padding: '0 14px',
        },
        onClick: onClose,
      }, t('scenarioRouting.done')),
    ),
  )
}

/**
 * Master-detail workbench modal (Plan B) for managing custom scenario routes and per-scenario agentPreset.
 * Owns selection, the local scenario library, focus and close guards; every render-only
 * block is a stateless helper above, so the tree and hook order stay identical to the
 * original single-function version.
 * @param {{ anchor?: object, config?: object, saveField: (field: string, value: unknown) => unknown,
 *   saveError?: string, overlayRef: object, dialogRef: object, onClose: () => void, routing: object,
 *   groups?: object[], modelsLoading?: boolean, scenarioList: object, agentPresets?: object[],
 *   delegateInheritContextEnabled?: boolean, sessionEnabled?: boolean, t: (key: string) => string }} props
 */
function ScenarioRoutingModal({
  anchor, config = RECOVERY_DEFAULTS, saveField, saveError, overlayRef, dialogRef, onClose, routing, groups = [], modelsLoading = false,
  scenarioList, agentPresets = [],
  delegateInheritContextEnabled = false, sessionEnabled = false, t,
}) {
  const { rows, presets, problem, saving, add, update, remove } = routing
  const disabled = !routing.editable
  const atLimit = rows.length >= MAX_WORKSPACE_ENTRIES
  const closeButton = React.useRef(null)
  const pendingSelectId = React.useRef(null)
  const [selectedId, setSelectedId] = React.useState(() => rows[0]?.id ?? 'default')
  const [library, setLibrary] = React.useState(() => {
    const storage = detailModeStorage()
    try { return storage ? readScenarioLibrary(storage) : [] } catch { return null }
  })
  const [libraryOpen, setLibraryOpen] = React.useState(false)
  const [libraryError, setLibraryError] = React.useState(library === null)
  const [removeKey, setRemoveKey] = React.useState(null)
  const libraryTrigger = React.useRef(null)
  const libraryMenu = React.useRef(null)
  const closeLibrary = () => {
    setLibraryOpen(false)
    setRemoveKey(null)
  }
  const toggleLibrary = () => {
    if (libraryOpen) return closeLibrary()
    try {
      const storage = detailModeStorage()
      setLibrary(storage ? readScenarioLibrary(storage) : [])
      setLibraryError(false)
    } catch {
      setLibraryError(true)
    }
    setLibraryOpen(true)
  }

  // Blurring an editor starts a route write before the copy button receives its click.
  const libraryDisabled = disabled && !saving
  const changeLibrary = (copy, deleting = false) => {
    if (libraryDisabled) return
    try {
      const storage = detailModeStorage()
      // Re-read before editing, so a second open panel cannot erase newer copies.
      const key = JSON.stringify(copy)
      const next = readScenarioLibrary(storage).filter(item => JSON.stringify(item) !== key)
      if (!deleting) next.unshift(copy)
      storage.setItem(SCENARIO_LIBRARY_KEY, JSON.stringify(next))
      setLibrary(next)
      setLibraryOpen(deleting && next.length > 0)
      setRemoveKey(null)
      setLibraryError(false)
    } catch {
      setLibraryError(true)
    }
  }

  React.useEffect(() => {
    ensureMotionStyles(dialogRef.current ?? anchor)
    closeButton.current?.focus?.({ preventScroll: true })
  }, [])

  const activeIndex = rows.findIndex((row) => row.id === selectedId)
  if (pendingSelectId.current !== null && rows.some((row) => row.id === pendingSelectId.current)) {
    pendingSelectId.current = null
  }
  const effectiveIndex = selectedId === 'default' ? -1 : activeIndex >= 0 ? activeIndex : (rows.length > 0 ? 0 : -1)
  const activeRow = effectiveIndex >= 0 ? rows[effectiveIndex] : null

  React.useEffect(() => {
    const doc = docOf(dialogRef.current ?? anchor)
    if (!libraryOpen || !doc) return
    const outside = event => {
      if (event.target?.closest?.(CUSTOM_SELECT_SELECTOR)) return
      if (!contains(libraryMenu, event.target) && !contains(libraryTrigger, event.target)) closeLibrary()
    }
    const escape = event => {
      if (event.key !== 'Escape') return
      if (event.target?.closest?.(CUSTOM_SELECT_SELECTOR)) return
      event.preventDefault()
      event.stopPropagation()
      closeLibrary()
      libraryTrigger.current?.focus?.({ preventScroll: true })
    }
    doc?.addEventListener?.('pointerdown', outside, true)
    doc?.addEventListener?.('focusin', outside, true)
    doc?.addEventListener?.('keydown', escape, true)
    return () => {
      doc?.removeEventListener?.('pointerdown', outside, true)
      doc?.removeEventListener?.('focusin', outside, true)
      doc?.removeEventListener?.('keydown', escape, true)
    }
  }, [libraryOpen])
  React.useEffect(() => { closeLibrary() }, [activeRow?.id, activeRow?.custom])
  useLayoutEffect(() => {
    if (libraryOpen) libraryMenu.current?.querySelector?.('[data-action="use-scenario-copy"]')?.focus({ preventScroll: true })
  }, [libraryOpen])

  React.useEffect(() => {
    if (selectedId === 'default') return
    if (pendingSelectId.current !== null && pendingSelectId.current === selectedId) return
    if (activeIndex < 0 && rows.length > 0) setSelectedId(rows[0].id)
    else if (rows.length === 0 && selectedId !== null) setSelectedId('default')
  }, [activeIndex, rows.length, selectedId])

  const handleAdd = (presetId) => {
    const createdId = add(presetId)
    if (createdId !== undefined) {
      pendingSelectId.current = createdId
      setSelectedId(createdId)
    }
    return createdId
  }

  const handleRemove = (rowId) => {
    const idx = rows.findIndex((item) => item.id === rowId)
    const neighbor = rows[idx + 1] ?? rows[idx - 1] ?? null
    if (selectedId === rowId) setSelectedId(neighbor ? neighbor.id : 'default')
    return remove(rowId)
  }

  const navigation = (id, title, checked, onToggle) => renderScenarioNavigationItem({
    id, title, checked, disabled, selected: id === selectedId, onToggle,
    onSelect: (nextId) => { closeLibrary(); setSelectedId(nextId) },
  })
  const renderListItem = row => navigation(row.id,
    row.scenarioLabel?.trim() || row.scenario.trim() || t('scenarioRouting.unnamed'),
    row.enabled !== false, enabled => update(row.id, { enabled }))

  const renderLibrary = () => {
    if (!libraryOpen || !activeRow) return null
    return renderScenarioLibraryMenu({
      library, removeKey, disabled, libraryDisabled, menuRef: libraryMenu, t,
      onUse: (copy) => {
        closeLibrary()
        libraryTrigger.current?.focus?.({ preventScroll: true })
        return update(activeRow.id, { ...copy, custom: true }, Boolean(toSessionRoute(activeRow.route)))
      },
      onRemove: (copy) => changeLibrary(copy, true),
      onRemoveIntent: setRemoveKey,
    })
  }

  const renderEditor = () => {
    if (!activeRow) {
      return renderScenarioFallbackDefaults({ config, disabled, groups, modelsLoading, scenarioList, saveField, t })
    }
    const row = activeRow
    const onUpdate = (change, persist) => update(row.id, change, persist)
    const matchedPresetId = row.custom ? undefined : workspacePresetId(row.scenario, presets)
    const isCustom = row.custom || matchedPresetId === undefined
    const selectedModel = findModel(groups, row.route)
    const efforts = selectedModel?.reasoning?.efforts ?? []
    const scenarioMissing = cleanWorkspaceScenario(row.scenario) === ''
    const copy = isCustom ? scenarioCopy(row) : null
    const copyKey = JSON.stringify(copy)
    const savedCopy = Boolean(copy && library?.some(item => JSON.stringify(item) === copyKey))
    const modelMissing = !toSessionRoute(row.route)
    const rowPreset = row.agentPreset ?? ''
    const showForkConflict = delegateInheritContextEnabled && isIndependentAgentPreset(rowPreset)
    const rowPresetDisplay = isIndependentAgentPreset(rowPreset)
      ? resolveAgentPresetDisplay(rowPreset, agentPresets)
      : null

    const switchToPreset = () => {
      if (disabled || !isCustom) return
      const used = new Set(rows.filter((r) => r.id !== row.id).map((r) => workspacePresetId(r.scenario, presets)))
      const nextPreset = presets.find((item) => !used.has(item.id)) ?? presets[0]
      if (nextPreset) return update(row.id, { scenario: nextPreset.label, scenarioLabel: '', custom: false })
      return undefined
    }
    const switchToCustom = () => {
      if (disabled || isCustom) return
      return update(row.id, { scenario: '', custom: true })
    }
    const libraryKeyDown = event => {
      if (event.key !== 'ArrowDown') return
      event.preventDefault()
      if (!libraryOpen) toggleLibrary()
      else libraryMenu.current?.querySelector?.('[data-action="use-scenario-copy"]')?.focus()
    }

    return h(
      'div',
      { 'data-section': 'scenario-editor', style: { display: 'grid', gap: '12px', alignContent: 'start',
        position: 'relative', containerType: 'inline-size', gridTemplateColumns: 'minmax(0, 1fr)',
        gridTemplateRows: 'repeat(4, auto)' } },
      renderScenarioEditorFrame({
        position: effectiveIndex + 1, isCustom, savedCopy, libraryDisabled, scenarioMissing, disabled, t,
        onSaveCopy: () => changeLibrary(copy),
        onDelete: () => handleRemove(row.id),
        children: [
          renderScenarioTypeField({ isCustom, disabled, t, onPreset: switchToPreset, onCustom: switchToCustom }),
          isCustom ? renderScenarioLibraryTrigger({
            libraryOpen, libraryDisabled, triggerRef: libraryTrigger, t, onToggle: toggleLibrary, onKeyDown: libraryKeyDown,
          }) : null,
          renderScenarioLabelField({ row, isCustom, presets, disabled, t, onUpdate }),
        ],
      }),
      isCustom ? renderLibrary() : null,
      renderScenarioDefinitionField({ row, isCustom, matchedPresetId, scenarioMissing, presets, disabled, t, onUpdate }),
      renderScenarioModelField({ row, groups, modelsLoading, modelMissing, disabled, scenarioList, t, onUpdate }),
      renderScenarioSelectors({ row, efforts, modelsLoading, disabled, rowPreset, rowPresetDisplay, agentPresets, t, onUpdate }),
      showForkConflict ? h('div', { 'data-notice': 'scenario-preset-fork', style: forkNoticeStyle },
        t('scenarioRouting.presetForkNotice')) : null,
      isCustom && libraryError ? h('span', { role: 'alert', style: alertStyle }, t('scenarioRouting.libraryError')) : null,
      renderScenarioFallbackSection({ row, config, disabled, groups, modelsLoading, scenarioList, t, onUpdate }),
    )
  }

  return portalToBody(h(
    'div',
    {
      ref: overlayRef,
      className: 'dsh-orch-overlay',
      'data-overlay': 'scenario-routing',
      style: moreOverlayStyle,
      onClick: (event) => { if (event.target === event.currentTarget) onClose() },
    },
    h(
      'div',
      {
        ref: dialogRef,
        role: 'dialog',
        'aria-modal': true,
        'aria-label': t('scenarioRouting.modalTitle'),
        'data-panel': 'scenario-routing',
        className: 'dsh-orch-modal',
        style: scenarioModalPanelStyle,
      },
      renderScenarioModalHeader({ closeRef: closeButton, sessionEnabled, t, onClose }),
      h(
        'div',
        { className: 'dsh-orch-routing-body', style: scenarioModalBodyStyle },
        h(
          'div',
          { style: scenarioModalListPaneStyle },
          h('div', { style: { padding: '6px 10px 8px',
            borderBottom: '1px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent))' } },
            navigation('default', t('fallback.default'))),
          h('div', { style: { padding: '10px 12px 4px' } },
            h('span', { style: { ...microLabelStyle, justifyContent: 'flex-start' } },
              t('scenarioRouting.customScenarios'))),
          h(
            'div',
            {
              role: 'group',
              'aria-label': t('scenarioRouting.listHeading'),
              'data-list': 'scenario-routing-items',
              style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain',
                display: 'grid', gap: '4px', alignContent: 'start', padding: '0 10px 6px' },
            },
            rows.length === 0 ? renderScenarioEmptyState({ presets, disabled, atLimit, t, onAdd: handleAdd }) : rows.map(renderListItem),
          ),
          h(
            'div',
            { style: { padding: '10px 12px', borderTop: subtleHairline, display: 'grid', gap: '6px', flex: 'none' } },
            h(
              'button',
              {
                type: 'button',
                'data-row': 'scenario-routing-virtual',
                disabled: disabled || atLimit,
                style: { ...baseStyle, width: '100%', justifyContent: 'center', borderStyle: 'dashed', boxSizing: 'border-box' },
                onClick: () => handleAdd(),
              },
              h('span', { 'data-icon': 'circled-plus', 'aria-hidden': true, style: circledPlusStyle }, '+'),
              t('scenarioRouting.add'),
            ),
            atLimit ? h('div', { style: { ...hintStyle, fontSize: '11px' } }, t('scenarioRouting.limit')) : null,
          ),
        ),
        h('div', { style: scenarioModalEditorPaneStyle }, renderEditor()),
      ),
      renderScenarioModalFooter({ saving, problem, saveError, t, onClose }),
    ),
  ), anchor)
}
