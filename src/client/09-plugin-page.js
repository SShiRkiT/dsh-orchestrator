
// ---- Plugin detail page ----------------------------------------------------------------
// The native plugin detail page renders this inline, so the page is a flowing column of
// cards rather than a popover: it never positions itself, and every colour comes from the
// host's `--dsw-alias-*` tokens so light and dark themes both read correctly.
const pluginPageCardStyle = {
  boxSizing: 'border-box',
  display: 'grid',
  // One column pinned to the card's own width, so no long label or model name can widen
  // the card past the page and drag a horizontal scrollbar along with it.
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: '10px',
  padding: '14px 16px',
  borderRadius: '12px',
  border: subtleHairline,
  background: 'var(--dsw-alias-bg-layer-1, transparent)',
  color: 'var(--dsw-alias-label-primary, inherit)',
  minWidth: 0,
}
const pluginPageHeadingStyle = {
  display: 'flex',
  alignItems: 'baseline',
  justifyContent: 'space-between',
  flexWrap: 'wrap',
  gap: '4px 10px',
  minWidth: 0,
  fontSize: '12px',
  fontWeight: 600,
  letterSpacing: '0.01em',
  color: 'var(--dsw-alias-label-primary, inherit)',
}
const pluginPageCaptionStyle = {
  ...hintStyle,
  fontSize: '11px',
  minWidth: 0,
}
const pluginPageHeaderStyle = {
  display: 'grid',
  gap: '4px',
  minWidth: 0,
  padding: '0 2px',
}
const pluginPageTitleStyle = {
  fontSize: '15px',
  fontWeight: 600,
  letterSpacing: '-0.01em',
  lineHeight: 1.3,
  color: 'var(--dsw-alias-label-primary, inherit)',
  minWidth: 0,
}
const pluginPageSaveStyle = (highlighted, saving) => ({
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  minHeight: '28px', padding: '4px 12px', borderRadius: '8px',
  border: highlighted
    ? '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 42%, transparent)'
    : subtleHairline,
  background: highlighted
    ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, currentColor) 16%, transparent)'
    : 'var(--dsw-alias-fill-tertiary, transparent)',
  color: highlighted
    ? 'var(--dsw-alias-label-primary, inherit)'
    : 'var(--dsw-alias-label-tertiary, inherit)',
  fontSize: '12px', fontWeight: 600, lineHeight: 1.2,
  cursor: highlighted && !saving ? 'pointer' : 'default',
  opacity: highlighted ? (saving ? 0.7 : 1) : 0.55,
})

/**
 * One Bento card of the plugin page: a heading, an optional caption and its children.
 * @param {{ section: string, title: string, note?: string, children: unknown }} props
 */
function PluginPageCard({ section, title, note, children }) {
  const [detailMode] = useDetailMode()
  const described = typeof note === 'string' && note.trim() !== ''
  return h(
    'section',
    {
      'data-section': section,
      className: 'dsh-orch-page-card',
      style: pluginPageCardStyle,
    },
    h(
      'div',
      { style: pluginPageHeadingStyle },
      h(
        'span',
        { style: { minWidth: 0, overflowWrap: 'anywhere', display: 'flex', alignItems: 'center', gap: '6px' } },
        title,
        described && detailMode === 'tooltip' ? h(HintTooltip, { text: note, label: title }) : null,
      ),
    ),
    described && detailMode === 'expanded' ? h(FormattedHint, { text: note }) : null,
    children,
  )
}

/**
 * The plugin page's Allowed Tools block: the same whitelist logic as the conversation
 * column (`toolListOf` / `allowedSetOf` / `filterTools` / `allowOps` / `resetAllowOps`
 * and the read-only Team suppression), laid out as a multi-column grid instead of a
 * scrolling 232px column. It has no session switch and no "more" button: this page only
 * edits the global configuration.
 *
 * @param {{ t: (key: string) => string, config: object, pluginValue: object, catalog: string[],
 *   editable: boolean, saving: boolean, saveTools: (tools: string[]) => unknown,
 *   resetTools: () => unknown }} props
 */
function PluginAllowedToolsPanel({ t, config, pluginValue, catalog, editable, saving, saveTools, resetTools }) {
  const [showOrigins, setShowOrigins] = useOrigins()
  const origins = originMap(pluginValue, showOrigins)
  const view = useAllowedToolsEditor({ config, pluginValue, catalog, saveTools })
  const filtered = String(view.query ?? '').trim() !== ''
  const countText = fillTemplate(
    t(filtered ? 'pluginPage.toolsFiltered' : 'pluginPage.toolsCount'),
    { allowed: view.allowed.size, visible: view.visible.length, total: view.names.length },
  )
  return h(
    'div',
    {
      'data-panel': 'plugin-allowed-tools',
      style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '8px', minWidth: 0 },
    },
    h(
      'div',
      { style: { ...headingRowStyle, flexWrap: 'wrap', gap: '4px 10px' } },
      renderAllowedToolsTitle({ t, detailMode: view.detailMode,
        style: { fontWeight: 600, minWidth: 0, display: 'flex', alignItems: 'center', gap: '6px' } }),
      h('span', {
        'data-tools-count': 'true',
        'aria-live': 'polite',
        style: { ...pluginPageCaptionStyle, flex: '1 1 auto', textAlign: 'right' },
      }, countText),
      renderAllowedToolsReset({ t, editable, resetTools, action: 'reset-allowed-tools' }),
    ),
    originToggle(t, showOrigins, setShowOrigins),
    renderAllowedToolsSearch({ t, query: view.query, setQuery: view.setQuery, searchName: 'plugin-allowed-tools' }),
    h(
      'div',
      {
        className: 'dsh-orch-page-tools',
        style: showOrigins ? { gridTemplateColumns: 'minmax(0, 1fr)' } : undefined,
        role: 'group',
        'aria-label': t('allowed.title'),
      },
      renderAllowedToolList({ view, editable, showOrigins, origins, t }),
    ),
    renderAllowedToolsFooter({ t, detailMode: view.detailMode }),
    h('div', {
      'aria-live': 'polite',
      'data-save-status': saving ? 'saving' : 'idle',
      style: pluginPageCaptionStyle,
    }, saving ? t('pluginPage.toolsSaving') : ''),
  )
}

/**
 * The inline global-configuration page behind `plugins.bundle.config` and
 * `plugins.row.config`. It edits global fields only: the three backend-owned
 * fields (`superviseEnabled`, `superviseNotifyOnNoProgress`, `restoreTodoOnSupervision`)
 * have no control here, and the advanced switches are
 * laid out inline instead of behind the conversation panel's "more" dialog.
 *
 * There is no session in this surface: mounting loads the model catalog and the agent
 * preset roster through the shared hook and degrades to a visible hint when either fails.
 *
 * @param {{ t: (key: string) => string, scopes: { worker: object, orch: object }, orch: object,
 *   loadCatalog?: () => Promise<unknown>, loadAgentPresets?: () => Promise<unknown> }} props
 */
function PluginSettingsPage({ t, scopes, orch, loadCatalog, loadAgentPresets }) {
  const [detailMode] = useDetailMode()
  const [scenarioModalOpen, setScenarioModalOpen] = React.useState(false)
  const scenarioTrigger = React.useRef(null)
  const scenarioOverlay = React.useRef(null)
  const scenarioDialog = React.useRef(null)
  const scenarioList = React.useRef(null)
  const workerList = React.useRef(null)
  const global = useGlobalSettings({
    t, scopes, orch, loadCatalog, loadAgentPresets, active: true,
  })
  const {
    worker, plugin, catalog, groups, catalogProblem, showLoading,
    modelsLoading, agentPresets, presetsFailed, pluginEditable, globalConfigReady, saving,
    saveError, officialAvailable,
  } = global
  const draft = global.draft
  const config = draft.preview
  const saveField = (key, value) => draft.stageField(key, value)
  const saveTools = (tools) => draft.stageTools(tools)
  const resetTools = () => draft.stageResetTools()

  React.useEffect(() => {
    ensurePluginPageStyles(scenarioTrigger.current)
  }, [])

  const closeScenarioModal = () => {
    setScenarioModalOpen(false)
    scenarioTrigger.current?.focus?.({ preventScroll: true })
  }
  // The modal is a body portal, so it needs its own dismissal: Escape first, then a
  // pointer press outside of it. An open model list inside the modal keeps Escape.
  React.useEffect(() => {
    const doc = docOf(scenarioTrigger.current)
    if (!scenarioModalOpen || !doc) return undefined
    const outside = (event) => {
      const target = event.target
      // A CustomSelect list is portalled to the body: pressing one of its options is a
      // press inside this page's modal, not an outside press.
      if (target?.closest?.(CUSTOM_SELECT_SELECTOR)) return
      if (contains(scenarioTrigger, target) || contains(scenarioDialog, target) ||
          contains(scenarioOverlay, target) || contains(scenarioList, target)) return
      // A hint bubble is portalled to the body, so pressing inside it is not "outside".
      if (target?.closest?.(HINT_TOOLTIP_SELECTOR)) return
      closeScenarioModal()
    }
    const escape = (event) => {
      if (event.key !== 'Escape' || scenarioList.current || scenarioDialog.current?.querySelector?.('[data-list="scenario-library"]')) return
      // An open CustomSelect owns Escape and closes itself.
      if (event.target?.closest?.(CUSTOM_SELECT_SELECTOR)) return
      // An open hint bubble owns Escape and closes itself.
      if (openHintTooltips > 0) return
      event.preventDefault()
      event.stopPropagation()
      closeScenarioModal()
    }
    doc?.addEventListener?.('pointerdown', outside, true)
    doc?.addEventListener?.('keydown', escape, true)
    return () => {
      doc?.removeEventListener?.('pointerdown', outside, true)
      doc?.removeEventListener?.('keydown', escape, true)
    }
  }, [scenarioModalOpen])

  const scenarioRouting = useScenarioModelRouting({
    scopeKey: 'global',
    enabled: config.scenarioRoutingEnabled,
    entries: config.scenarioRoutingEntries,
    workerRoute: config.workerRoute,
    editable: pluginEditable,
    onSave: (nextEnabled, nextEntries) => draft.stageScenarioRouting(nextEnabled, nextEntries),
    t,
  })
  const readonly = !writable(worker) || !writable(plugin) || !officialAvailable
  const pageHasInvalid = Object.keys(draft.validationErrors).length > 0
  const pageHighlighted = (draft.dirty || pageHasInvalid) && pluginEditable
  const pageCanSave = pageHighlighted && !draft.saving
  const draftProblem = draft.problem || draft.conflict || Object.values(draft.validationErrors).find(Boolean) || saveError

  return h(
    'div',
    {
      className: 'dsh-orch-page',
      'data-panel': 'orchestrator-plugin-settings',
      'data-scope': 'global',
    },
    h(
      'header',
      { style: pluginPageHeaderStyle },
      h(
        'div',
        {
          style: {
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            flexWrap: 'wrap', gap: '6px 12px', minWidth: 0,
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },
          h('div', { style: pluginPageTitleStyle }, t('pluginPage.title')),
          // One trigger for the whole header: both notes are sentences, so the formatter
          // lays them out as two lines inside a single bubble instead of two crowded `?`.
          detailMode === 'tooltip'
            ? h(HintTooltip, {
              text: `${t('pluginPage.subtitle')} ${t('pluginPage.scopeNote')}`,
              label: t('pluginPage.title'),
            })
            : null,
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h(
            'button',
            {
              type: 'button', className: 'dsh-orch-page-save', 'data-action': 'plugin-page-save',
              'aria-label': t('pluginPage.save'), title: t('pluginPage.save'),
              'data-state': draft.saving ? 'saving' : pageHighlighted ? 'dirty' : 'clean',
              disabled: !pageCanSave,
              style: pluginPageSaveStyle(pageHighlighted, draft.saving),
              onClick: () => {
                const pending = scenarioRouting?.settle?.()
                void (pending ? Promise.resolve(pending).then(() => draft.flush()) : draft.flush())
              },
            },
            draft.saving ? t('pluginPage.saving') : t('pluginPage.save'),
          ),
          h(DetailModeToggle, { t }),
        ),
      ),
      detailMode === 'expanded' ? h(FormattedHint, { text: t('pluginPage.subtitle') }) : null,
      detailMode === 'expanded'
        ? h('div', { 'data-note': 'scope' }, h(FormattedHint, { text: t('pluginPage.scopeNote'), style: { fontSize: '11px' } }))
        : null,
    ),
    !globalConfigReady ? h('div', { style: hintStyle, role: 'status' }, t('pluginPage.loading')) : null,
    h(
      PluginPageCard,
      { section: 'master', title: t('pluginPage.section.master') },
      h(SettingSwitch, {
        field: 'enabled',
        checked: config.enabled,
        disabled: !pluginEditable,
        onChange: (checked) => saveField('enabled', checked),
        label: t('route.enable'),
        hint: t('route.enableNote'),
      }),
    ),
    h(
      PluginPageCard,
      // The row hides its own label, so the card carries the note that would otherwise
      // have had no entry point in the tooltip and expanded modes.
      { section: 'worker', title: t('pluginPage.section.worker'), note: t('route.note') },
      h(RouteRow, {
        key: 'worker:global',
        // The card already shows this title; the row keeps the label for its aria-labels.
        label: t('route.worker'),
        hideLabel: true,
        route: fromSessionRoute(config.workerRoute),
        unsetLabel: t('route.follow'),
        groups: groups ?? [],
        disabled: !writable(worker) || !pluginEditable || groups === undefined || showLoading ||
          !officialAvailable,
        listRef: workerList,
        onChange: (route) => draft.stageWorkerRoute(route),
        agentPreset: config.workerAgentPreset ?? '',
        agentPresets,
        agentPresetDisabled: !pluginEditable,
        onAgentPresetChange: (value) => draft.stageField(WORKER_AGENT_PRESET_KEY, value),
        forkConflict: config.delegateInheritContextEnabled === true &&
          isIndependentAgentPreset(config.workerAgentPreset),
        t,
      }),
      showLoading ? h('div', { style: hintStyle }, t('pluginPage.catalogLoading')) : null,
    ),
    h(
      PluginPageCard,
      { section: 'scenario', title: t('pluginPage.section.scenario') },
      h(ScenarioRoutingSection, {
        routing: scenarioRouting,
        groups: groups ?? [],
        agentPresets,
        defaultAgentPreset: config.workerAgentPreset ?? '',
        sessionEnabled: false,
        manageTrigger: scenarioTrigger,
        modalOpen: scenarioModalOpen,
        onManage: () => setScenarioModalOpen(true),
        t,
      }),
    ),
    h(
      PluginPageCard,
      { section: 'supervise', title: t('pluginPage.section.supervise') },
      h(
        'div',
        {
          'data-section': 'supervise-settings',
          className: 'dsh-orch-page-grid',
        },
        h(SuperviseIntervalField, { key: 'interval:global', config, editable: pluginEditable, saveField, t,
          onValidityChange: (message) => draft.setFieldInvalid('superviseIntervalSeconds', message),
          onResetField: draft.resetField }),
        h(SuperviseCountField, { key: 'count:global', config, editable: pluginEditable, saveField, t,
          onValidityChange: (message) => draft.setFieldInvalid('superviseMaxNoticesPerChild', message),
          onResetField: draft.resetField }),
        h(SuperviseReasoningField, { key: 'reasoning:global', config, editable: pluginEditable, saveField, t,
          onValidityChange: (message) => draft.setFieldInvalid('superviseReasoningSummaryMaxTokens', message),
          onResetField: draft.resetField }),
      ),
    ),
    h(
      PluginPageCard,
      {
        section: 'advanced',
        title: t('pluginPage.section.advanced'),
        note: t('pluginPage.advancedHint'),
      },
      h(
        'div',
        { 'data-section': 'advanced-switches', className: 'dsh-orch-page-switches' },
        moreFields.map(([field, prefix]) => h(SettingSwitch, {
          key: field,
          badge: prefix === 'collaboration'
            ? t('collaboration.badge')
            : prefix === 'immediateConfigApply' && config[field] === true
              ? t('immediateConfigApply.badge')
              : null,
          field,
          checked: config[field] === true,
          disabled: !pluginEditable,
          onChange: (checked) => saveField(field, checked),
          label: t(`${prefix}.label`),
          hint: t(`${prefix}.hint`),
        })),
        h(ReuseSettings, { config, editable: pluginEditable, saveField, t,
          onValidityChange: (message) => draft.setFieldInvalid('childIdleTimeoutMinutes', message) }),
      ),
    ),
    h(
      PluginPageCard,
      { section: 'allowed-tools', title: t('pluginPage.section.tools') },
      h(PluginAllowedToolsPanel, {
        t,
        config,
        pluginValue: global.toolsValue,
        catalog,
        editable: pluginEditable,
        saving,
        saveTools,
        resetTools,
      }),
    ),
    catalogProblem ? h('div', { style: alertStyle, role: 'alert' }, catalogProblem) : null,
    presetsFailed ? h('div', { style: hintStyle, role: 'status' }, t('pluginPage.presetsFailed')) : null,
    draftProblem ? h('div', { style: alertStyle, role: 'alert' }, draftProblem) : null,
    readonly ? h('div', { style: hintStyle }, t('pluginPage.readonly')) : null,
    scenarioModalOpen
      ? h(ScenarioRoutingModal, {
          anchor: scenarioTrigger.current, config, saveField, saveError: draftProblem,
          overlayRef: scenarioOverlay,
          dialogRef: scenarioDialog,
          onClose: closeScenarioModal,
          routing: scenarioRouting,
          groups: groups ?? [],
          modelsLoading,
          scenarioList,
          agentPresets,
          delegateInheritContextEnabled: config.delegateInheritContextEnabled === true,
          sessionEnabled: false,
          t,
        })
      : null,
  )
}

/**
 * The slot component both plugin config slots register. The host renders it twice: a
 * one-line summary under the plugin description (`view === 'summary'`) and the full
 * inline settings page (`view === 'page'`, the default).
 * @param {{ view?: 'summary' | 'page', t: (key: string) => string }} props
 * @returns {string | object} The summary text, or the settings page element.
 */
function PluginSettingsSlot(props) {
  return props?.view === 'summary' ? props.t('pluginPage.summary') : h(PluginSettingsPage, props)
}

/** Service names, not package names: these are the `ctx.*` members used below. */
const inject = ['slots', 'locale', 'remote', 'remote:session', 'configForms']

/** Fallback priorities for the single-winner keyed activity-details slot; 0 stays free for other plugins. */
const GOVERNANCE_DETAILS_FALLBACK_PRIORITIES = Object.freeze([10, 20, 30, 50, 100])

/**
 * Register an optional keyed slot component, stepping through fallback priorities when a priority is taken.
 * @param {{ register: (options: object, component: unknown) => unknown }} slots Host slot registry.
 * @param {object} options Slot registration options without `priority`.
 * @param {unknown} component Slot component.
 * @returns {unknown} Disposer from the winning registration, or a no-op when every fallback is taken.
 */
function registerOptionalKeyedSlot(slots, options, component) {
  for (const priority of GOVERNANCE_DETAILS_FALLBACK_PRIORITIES) {
    try {
      return slots.register({ ...options, priority }, component)
    } catch {
      // Another plugin holds this priority; try the next fallback.
    }
  }
  return () => {}
}

function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'orchestrator: dictionaries')
  const sessionRemote = mountSessionRemote(ctx)
  ctx.effect(() => sessionRemote.dispose, 'orchestrator: session tools Remote')
  // Sync the browser's resolved active language to the host plugin so system/auto locale tracks live.
  ctx.effect(() => {
    let sent
    let disposed = false
    const sync = () => {
      if (disposed) return
      const active = ctx.locale?.getSnapshot?.()?.active
      if (typeof active !== 'string' || active.trim() === '' || active === sent) return
      sent = active
      void sessionRemote.call(CLIENT_LOCALE_METHOD, active).catch(() => {
        if (sent === active) sent = undefined
      })
    }
    const unsubscribe = typeof ctx.locale?.subscribe === 'function' ? ctx.locale.subscribe(sync) : undefined
    sync()
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, 'orchestrator: browser locale sync')
  const digest = mountDigestSidebar(ctx)
  const scopes = { worker: ctx.configForms.get(WORKER.ns), orch: ctx.configForms.get(NS) }
  try { scopes.official = ctx.configForms.get('subagent-model-selection-settings') } catch { /* Optional form. */ }
  const settingsEvent = 'settings/document-updated'
  scopes.toolCatalog = liveReader(ctx, () => sessionRemote.call('getToolCatalog'), [settingsEvent])
  const governance = liveReader(ctx, id => sessionRemote.call('getSessionGovernance', id),
    [settingsEvent, 'api-session/added', 'api-session/removed', 'api-session/activity', 'api-session/status'])
  // DSH 0.3.x exposes the model catalog as remote.models.catalog().
  const loadCatalog = async () => {
    let models
    try {
      models = ctx.get?.('remote:models') ?? ctx.remote.models
    } catch {
      // Older Cordis contexts can reject a lookup of an undeclared namespace.
    }
    if (typeof models?.catalog !== 'function') throw new Error('remote.models.catalog is unavailable')
    return models.catalog()
  }
  const loadAgentPresets = () => {
    try {
      const remotePresets = typeof ctx.get === 'function'
        ? (ctx.get('remote:agentPresets') ?? ctx.remote?.agentPresets)
        : ctx.remote?.agentPresets
      if (typeof remotePresets?.list !== 'function') {
        return Promise.resolve({ ok: true, value: { presets: [] } })
      }
      return Promise.resolve(remotePresets.list())
    } catch {
      return Promise.resolve({ ok: true, value: { presets: [] } })
    }
  }
  ctx.slots.inject('conversation.input.right', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.right',
        id: 'orchestrator-route-picker',
        order: 11,
        locale: NS,
        inject: (sessionId) => ({
          scopes,
          orch: scopes.orch,
          loadCatalog,
          loadAgentPresets,
          sessionId,
          sessionRemote,
          digest,
          // Cordis property access can throw for undeclared services.
          modelDirectories: typeof ctx.get === 'function' ? ctx.get('modelDirectories') : ctx.modelDirectories,
        }),
      },
      RoutePicker,
    ),
  )
  // The plugin detail page has no session: both config slots get the global scopes, the
  // model catalog and the preset roster, and the component mounts them on its own.
  const pluginPageInject = () => ({
    scopes,
    orch: scopes.orch,
    loadCatalog,
    loadAgentPresets,
  })
  for (const [name, key] of [
    ['plugins.bundle.config', PACKAGE_NAME],
    ['plugins.row.config', ROW_CONFIG_KEY],
  ]) {
    ctx.slots.inject(name, () =>
      ctx.slots.register(
        { name, key, locale: NS, inject: pluginPageInject },
        PluginSettingsSlot,
      ),
    )
  }
  const governanceInject = sessionId => ({ sessionId, governance })
  ctx.slots.inject('conversation.session.panel.activity.item.details', () =>
    registerOptionalKeyedSlot(ctx.slots, {
      name: 'conversation.session.panel.activity.item.details',
      key: 'subagents',
      locale: NS,
      inject: governanceInject,
    }, GovernanceDetails))
  ctx.slots.inject('conversation.session.panel.environment.row', () =>
    ctx.slots.register({
      name: 'conversation.session.panel.environment.row',
      id: 'orchestrator-governance',
      order: 20,
      locale: NS,
      inject: governanceInject,
    }, GovernanceRow))
}

exports.apply = apply
exports.inject = inject
// Pure helpers, exposed so they can be tested without a browser.
exports.__test = {
  docOf, winOf,
  get DIGEST_REMOTE_DESCRIPTORS() { return DIGEST_REMOTE_DESCRIPTORS },
  mergeDigestItems, filterDigestItems, groupDigestItems, groupDigestChains, DigestMarkdown, digestFileAddress, openDigestFile, registerDigestTabs,
  watchDigest, mountDigestRemote, mountDigestSidebar,
  DigestGuide, DigestSidebarBody,
  // Detail description modes: module state, the formatter and the bubble.
  DETAIL_MODES,
  DETAIL_MODE_STORAGE_KEY,
  DETAIL_MODE_DEFAULT,
  HINT_TOOLTIP_ATTR,
  HINT_CLOSE_GRACE_MS,
  HINT_TOOLTIP_MAX_WIDTH,
  splitHintSentences,
  hintTooltipPlacement,
  hintBubbleStyleOf,
  useDetailMode,
  setDetailMode,
  resetDetailModeForTest,
  FormattedHint,
  HintTooltip,
  DetailModeToggle,
  WORKER,
  INTERVAL,
  DEFAULT_ALLOWED_TOOLS,
  NATIVE_TEAM_TOOLS,
  ALLOW_KEY,
  CATALOG_KEY,
  namesOf,
  catalogOf,
  catalogFor,
  toolListOf,
  popupPlacement,
  dropdownStyleOf,
  HOVER_DETAIL_DELAY_MS,
  isTextTruncated,
  horizontalTooltipPlacement,
  horizontalTooltipStyleOf,
  dropdownStyle,
  panelStyle,
  panelStyleOf,
  panelRoom,
  panelPlacement,
  panelColumnStyle,
  allowedColumnStyle,
  allowedListBoxStyle,
  allowedListStyle,
  RouteRow,
  allowedSetOf,
  filterTools,
  allowOps,
  resetAllowOps,
  EnableSwitch,
  SettingSwitch,
  INHERIT_AGENT_PRESET_SENTINEL,
  WORKER_AGENT_PRESET_KEY,
  MOTION_STYLE_ID,
  MOTION_CSS,
  workerAgentPresetOf,
  isPtcPreset,
  isIndependentAgentPreset,
  normalizeAgentPresets,
  PtcBadge,
  AgentPresetSelect,
  CustomSelect,
  customSelectListStyleOf,
  MoreSettingsPanel,
  ReuseSettings,
  behaviorSummary,
  ScenarioRoutingSection,
  ScenarioRoutingModal,
  SessionClearConfirmDialog,
  scenarioEntriesOf,
  expandedPanelWidth,
  useScenarioModelRouting,
  ScenarioPicker,
  CustomScenarioInput,
  moreOverlayStyle,
  morePanelStyle,
  workspacePresets,
  AllowedToolsPanel,
  createGlobalSnapshot,
  createSessionToolsDescriptors,
  mountSessionRemote,
  RoutePicker,
  routeKey,
  parseRouteKey,
  routeOf,
  routeOps,
  effortOp,
  findModel,
  filterGroups,
  countModels,
  saveRoute,
  intervalOf,
  parseInterval,
  SuperviseIntervalField,
  PATROL_COUNT,
  patrolCountOf,
  unlimitedOf,
  parsePatrolCount,
  SuperviseCountField,
  REASONING_SUMMARY,
  reasoningSummaryEnabledOf,
  reasoningSummaryMaxTokensOf,
  parseReasoningSummaryMaxTokens,
  SuperviseReasoningField,
  // Plugin detail page: the shared global chain and the inline settings surface.
  PACKAGE_NAME,
  ROW_CONFIG_KEY,
  NS,
  zh,
  en,
  PLUGIN_PAGE_STYLE_ID,
  PLUGIN_PAGE_CSS,
  moreFields,
  fillTemplate,
  injectStyleSheet,
  ensurePluginPageStyles,
  useAgentPresetRoster,
  useGlobalSettings,
  PluginPageCard,
  PluginAllowedToolsPanel,
  PluginSettingsPage,
  PluginSettingsSlot,
  useConfigDraft,
  globalDraftOps,
  globalDraftPatchPersisted,
  globalDraftRouteChange,
}
