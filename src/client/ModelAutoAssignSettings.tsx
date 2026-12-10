/**
 * Model-pool auto-assignment settings page.
 *
 * Two seats render the same body:
 *  - the Plugins page's `plugins.row.config` seat for this bundle's `agent-teams`
 *    row (the page owner passes the Host config form), and
 *  - a dedicated `settings.section` page (one click from Settings) built from
 *    `ctx.configForms.get('agent-teams')`.
 *
 * The page edits the whole volatile `modelAutoAssign` block: the master switch,
 * the pool source (a provider dropdown), the capability-source mode (顶部「自动 /
 * 内置」), a per-model effort-ceiling table whose capability chips are read-only
 * (custom capabilities edit in a separate dialog, never inline), and an editable
 * tag → capability map. Writes go back through the settings service as path ops
 * and apply live (no plugin remount). Cost/speed tiers are gone: a model's tiers
 * come from its catalog `reasoningEfforts`, capped by its `maxEffort`.
 *
 * Slot contracts come from the Host packages as type-only imports: the Plugins
 * page contract (`@deepseek-ai/dsh-client-ui-plugin-manager/client`) and the
 * settings domain contract (`@deepseek-ai/dsh-client-ui-settings/client`). Both
 * are erased at compile time, so the client bundle keeps its purity gate (no
 * cross-plugin value import).
 */
import { useEffect, useMemo, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { AgentTeamsLocaleKey } from './locales.ts'
import css from './ModelAutoAssignSettings.module.css'

/** Host catalog route: built-in metadata, ceilings, tag map, efforts, modes. */
const CATALOG_URL = '/plugins/dsh-agent-teams/auto-assign'
/** Ordered fallback tier list, used when a model discloses no catalog efforts. */
const STANDARD_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

type CapabilityMode = 'auto' | 'builtin' | 'custom'
const CAPABILITY_MODES: readonly CapabilityMode[] = ['auto', 'builtin', 'custom']

interface ModelMeta {
  caps: string[]
  /** Effort ceiling: one of the model's catalog reasoningEfforts, or absent. */
  maxEffort?: string
}

/** One saved named configuration preset (配置方案). */
interface PresetValue {
  capabilityMode?: CapabilityMode
  metadata?: Record<string, ModelMeta>
  tagMap?: Record<string, string[]>
}

interface Catalog {
  defaults: Record<string, ModelMeta>
  general: ModelMeta
  defaultProviders: string[]
  providers: string[]
  tags: { tag: string; caps: string[] }[]
  /** Live pool models the recommender can actually pick. */
  pool?: { provider: string; model: string; reasoningEfforts?: string[] }[]
  /** Per-model catalog reasoningEfforts, keyed by exact model id. */
  reasoningEfforts?: Record<string, string[]>
  /** Built-in per-model effort ceilings (first-pass table). */
  defaultMaxEffort?: Record<string, string>
  /** Default task-kind/tag → required-effort map. */
  taskEffortMap?: Record<string, string[]>
  /** Default capability-source mode. */
  capabilityMode?: CapabilityMode
  capabilityModes?: CapabilityMode[]
  /** Built-in named presets. */
  defaultPresets?: Record<string, PresetValue>
  /** Ordered standard tier list. */
  efforts?: string[]
  /** Same sentinel the host recommender reports for diagnostics. */
  autoCapability?: string
}

interface ModelAutoAssignValue {
  enabled?: boolean
  poolProviders?: string[]
  capabilityMode?: CapabilityMode
  metadata?: Record<string, ModelMeta>
  tagMap?: Record<string, string[]>
  preset?: string
  presets?: Record<string, PresetValue>
}

interface Draft {
  enabled: boolean
  provider: string
  capabilityMode: CapabilityMode
  overrides: Record<string, ModelMeta>
  tagMap: Record<string, string[]>
  /** Active preset name ('' = no preset). */
  preset: string
  /** Saved presets (user overrides; built-ins live in the catalog). */
  presets: Record<string, PresetValue>
}

/** Custom-capability dialog state (one row at a time). */
interface DialogState {
  id: string
  capsText: string
  isNew: boolean
}

/** The settings form snapshot this page reads (host `ConfigFormSnapshot`). */
type Snapshot = ConfigFormSnapshot<Record<string, unknown>>
/** Normalized form: snapshot plus the path-op writer. */
interface GivenForm {
  state: Snapshot
  mutate: (ops: unknown, revision?: number) => Promise<boolean>
}
/** A live settings form from `ctx.configForms.get(...)`. */
export type ConfigFormLike = ConfigForm<Record<string, unknown>>

type Props = PropsLocale<'agentTeams'> & PluginConfigViewProps

const EMPTY_META: ModelMeta = { caps: ['general'] }

/** Value a row shows: user override, then built-in default, then the general row. */
function effectiveMeta(id: string, overrides: Record<string, ModelMeta>, catalog: Catalog | undefined): ModelMeta {
  return overrides[id] ?? catalog?.defaults[id] ?? catalog?.general ?? EMPTY_META
}

function readValue(value: Record<string, unknown> | undefined): ModelAutoAssignValue {
  const raw = value?.['modelAutoAssign']
  return raw !== null && typeof raw === 'object' ? raw as ModelAutoAssignValue : {}
}

function builtinTagMap(catalog: Catalog | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const { tag, caps } of catalog?.tags ?? []) out[tag] = [...caps]
  return out
}

/** Order a model's disclosed efforts weakest→strongest (standard tiers first). */
function orderEfforts(efforts: readonly string[] | undefined): string[] {
  if (!Array.isArray(efforts) || efforts.length === 0) return []
  const seen = new Set<string>()
  const list: string[] = []
  for (const effort of efforts) {
    if (typeof effort !== 'string') continue
    const trimmed = effort.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    list.push(trimmed)
  }
  return [...list].sort((left, right) => {
    const li = STANDARD_EFFORTS.indexOf(left)
    const ri = STANDARD_EFFORTS.indexOf(right)
    if (li >= 0 && ri >= 0) return li - ri
    if (li >= 0) return -1
    if (ri >= 0) return 1
    return 0
  })
}

/** The tier list a model's maxEffort dropdown offers (catalog efforts else standard). */
function effortsForModel(id: string, catalog: Catalog | undefined): string[] {
  const direct = catalog?.reasoningEfforts?.[id]
  if (Array.isArray(direct) && direct.length > 0) return orderEfforts(direct)
  const segment = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id
  const bySegment = catalog?.reasoningEfforts?.[segment]
  if (Array.isArray(bySegment) && bySegment.length > 0) return orderEfforts(bySegment)
  const standard = catalog?.efforts ?? STANDARD_EFFORTS
  return orderEfforts(standard)
}

/** The built-in ceiling a model's row shows (first-pass table by id or suffix). */
function defaultMaxEffortForModel(id: string, catalog: Catalog | undefined): string | undefined {
  const table = catalog?.defaultMaxEffort
  if (table === undefined) return undefined
  const direct = table[id]
  if (direct !== undefined) return direct
  const segment = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id
  return table[segment]
}

function parseOverrides(raw: Record<string, ModelMeta> | undefined): Record<string, ModelMeta> {
  const overrides: Record<string, ModelMeta> = {}
  for (const [id, meta] of Object.entries(raw ?? {})) {
    if (meta === null || typeof meta !== 'object') continue
    const caps = Array.isArray(meta.caps) ? meta.caps.filter((cap): cap is string => typeof cap === 'string') : []
    const maxEffort = typeof meta.maxEffort === 'string' && meta.maxEffort.trim() !== '' ? meta.maxEffort.trim() : undefined
    overrides[id] = { caps: caps.length === 0 ? ['general'] : caps, ...maxEffort === undefined ? {} : { maxEffort } }
  }
  return overrides
}

function parseTagMap(raw: Record<string, string[]> | undefined, catalog: Catalog | undefined): Record<string, string[]> {
  const custom = raw !== undefined && raw !== null && typeof raw === 'object' && Object.keys(raw).length > 0
  return custom
    ? Object.fromEntries(Object.entries(raw!).map(([tag, caps]) => [tag, Array.isArray(caps) ? caps.filter((cap): cap is string => typeof cap === 'string') : []]))
    : builtinTagMap(catalog)
}

function parsePresets(raw: Record<string, PresetValue> | undefined): Record<string, PresetValue> {
  const presets: Record<string, PresetValue> = {}
  for (const [name, preset] of Object.entries(raw ?? {})) {
    if (preset === null || typeof preset !== 'object') continue
    const trimmed = name.trim()
    if (trimmed === '') continue
    presets[trimmed] = {
      ...preset.capabilityMode === 'auto' || preset.capabilityMode === 'builtin' || preset.capabilityMode === 'custom'
        ? { capabilityMode: preset.capabilityMode }
        : {},
      ...preset.metadata === undefined ? {} : { metadata: parseOverrides(preset.metadata) },
      ...preset.tagMap === undefined ? {} : { tagMap: parseTagMap(preset.tagMap, undefined) },
    }
  }
  return presets
}

function draftOf(value: ModelAutoAssignValue, catalog: Catalog | undefined): Draft {
  const provider = Array.isArray(value.poolProviders) && typeof value.poolProviders[0] === 'string' ? value.poolProviders[0] : ''
  const capabilityMode: CapabilityMode = value.capabilityMode === 'auto'
    ? 'auto'
    : value.capabilityMode === 'custom' ? 'custom' : 'builtin'
  return {
    enabled: value.enabled === true,
    provider,
    capabilityMode,
    overrides: parseOverrides(value.metadata),
    tagMap: parseTagMap(value.tagMap, catalog),
    preset: typeof value.preset === 'string' ? value.preset.trim() : '',
    presets: parsePresets(value.presets),
  }
}

function serializeOverrides(overrides: Record<string, ModelMeta>): Record<string, ModelMeta> {
  const out: Record<string, ModelMeta> = {}
  for (const [id, meta] of Object.entries(overrides)) {
    const caps = meta.caps.map((cap) => cap.trim()).filter((cap) => cap !== '')
    const maxEffort = meta.maxEffort?.trim()
    out[id] = { caps: caps.length === 0 ? ['general'] : caps, ...maxEffort === undefined || maxEffort === '' ? {} : { maxEffort } }
  }
  return out
}

function serializeTagMap(tagMap: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const [tag, caps] of Object.entries(tagMap)) {
    const name = tag.trim().toLowerCase()
    if (name === '') continue
    const list = caps.map((cap) => cap.trim()).filter((cap) => cap !== '')
    if (list.length === 0) continue
    out[name] = list
  }
  return out
}

function serializePresets(presets: Record<string, PresetValue>): Record<string, PresetValue> {
  const out: Record<string, PresetValue> = {}
  for (const [name, preset] of Object.entries(presets)) {
    const key = name.trim()
    if (key === '') continue
    const entry: PresetValue = {}
    if (preset.capabilityMode !== undefined) entry.capabilityMode = preset.capabilityMode
    const metadata = serializeOverrides(preset.metadata ?? {})
    if (Object.keys(metadata).length > 0) entry.metadata = metadata
    const tagMap = preset.tagMap === undefined ? undefined : serializeTagMap(preset.tagMap)
    if (tagMap !== undefined && Object.keys(tagMap).length > 0) entry.tagMap = tagMap
    out[key] = entry
  }
  return out
}

function equalDraft(a: Draft, b: Draft): boolean {
  return a.enabled === b.enabled
    && a.provider === b.provider
    && a.capabilityMode === b.capabilityMode
    && a.preset === b.preset
    && JSON.stringify(serializeOverrides(a.overrides)) === JSON.stringify(serializeOverrides(b.overrides))
    && JSON.stringify(serializeTagMap(a.tagMap)) === JSON.stringify(serializeTagMap(b.tagMap))
    && JSON.stringify(serializePresets(a.presets)) === JSON.stringify(serializePresets(b.presets))
}

function equalJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Body shared by both seats; `form` is a normalized snapshot + writer. */
function AutoAssignSettingsBody({ t, form }: { t: (key: AgentTeamsLocaleKey) => string, form: GivenForm | undefined }) {
  const snapshot = form?.state
  const available = snapshot !== undefined && snapshot.status === 'ready'
  const writable = snapshot?.writable === true
  const revision = snapshot?.revision

  const [catalog, setCatalog] = useState<Catalog | undefined>(undefined)
  const current = useMemo(() => draftOf(readValue(snapshot?.value), catalog), [snapshot?.value, catalog])
  const [draft, setDraft] = useState<Draft>(current)
  const [savedDraft, setSavedDraft] = useState<Draft>(current)
  const [newTag, setNewTag] = useState('')
  const [newTagCaps, setNewTagCaps] = useState('')
  const [dialog, setDialog] = useState<DialogState | undefined>(undefined)
  const [presetName, setPresetName] = useState('')
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<'saved' | 'failed' | undefined>(undefined)

  const dirty = !equalDraft(draft, savedDraft)

  useEffect(() => {
    if (dirty) return
    setDraft(current)
    setSavedDraft(current)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-sync by revision/catalog only
  }, [revision, catalog])

  useEffect(() => {
    let alive = true
    fetch(CATALOG_URL)
      .then((response) => (response.ok ? response.json() as Promise<Catalog> : undefined))
      .then((data) => { if (alive && data !== undefined) setCatalog(data) })
      .catch(() => { /* reference data only */ })
    return () => { alive = false }
  }, [])

  const visibleIds = useMemo(() => {
    const ids = new Set<string>()
    for (const id of Object.keys(catalog?.defaults ?? {})) ids.add(id)
    // Live pool models are the ones the recommender can actually pick; list
    // them so editing a row has a real effect on routing.
    for (const model of catalog?.pool ?? []) {
      if (typeof model.model === 'string' && model.model.trim() !== '') ids.add(model.model.trim())
    }
    for (const id of Object.keys(draft.overrides)) ids.add(id)
    return [...ids].sort()
  }, [catalog, draft.overrides])

  const edit = (patch: Partial<Draft>): void => { setNotice(undefined); setDraft((value) => ({ ...value, ...patch })) }
  const editModel = (id: string, patch: Partial<ModelMeta>): void => {
    const next = { ...effectiveMeta(id, draft.overrides, catalog), ...patch }
    edit({ overrides: { ...draft.overrides, [id]: next } })
  }
  const removeModel = (id: string): void => { const next = { ...draft.overrides }; delete next[id]; edit({ overrides: next }) }

  const openEdit = (id: string): void => {
    const base = effectiveMeta(id, draft.overrides, catalog)
    setDialog({ id, capsText: base.caps.join(', '), isNew: false })
  }
  const openNew = (): void => setDialog({ id: '', capsText: '', isNew: true })
  const confirmDialog = (): void => {
    if (dialog === undefined) return
    const id = dialog.id.trim()
    if (id === '') return
    if (dialog.isNew && (draft.overrides[id] !== undefined || catalog?.defaults[id] !== undefined)) return
    const caps = dialog.capsText.split(',').map((cap) => cap.trim()).filter((cap) => cap !== '')
    const existing = draft.overrides[id] ?? effectiveMeta(id, draft.overrides, catalog)
    edit({ overrides: { ...draft.overrides, [id]: { ...existing, caps: caps.length === 0 ? ['general'] : caps } } })
    setDialog(undefined)
  }

  const editTag = (tag: string, caps: string): void => { edit({ tagMap: { ...draft.tagMap, [tag]: caps.split(',').map((cap) => cap.trim()) } }) }
  const removeTag = (tag: string): void => { const next = { ...draft.tagMap }; delete next[tag]; edit({ tagMap: next }) }
  const addTag = (): void => {
    const tag = newTag.trim().toLowerCase()
    if (tag === '' || draft.tagMap[tag] !== undefined) return
    const caps = newTagCaps.split(',').map((cap) => cap.trim()).filter((cap) => cap !== '')
    edit({ tagMap: { ...draft.tagMap, [tag]: caps.length === 0 ? ['general'] : caps } })
    setNewTag(''); setNewTagCaps('')
  }
  const discard = (): void => { setDraft(current); setSavedDraft(current); setNotice(undefined); setDialog(undefined); setPresetName('') }

  // Named configuration presets (配置方案): built-ins come from the catalog,
  // user-saved ones from the config. Selecting one loads its fields into the
  // draft; "保存为方案" snapshots the current draft under a name.
  const presetNames = useMemo(() => {
    const names = new Set<string>(Object.keys(catalog?.defaultPresets ?? {}))
    for (const name of Object.keys(draft.presets)) names.add(name)
    return [...names].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  }, [catalog, draft.presets])

  const applyPreset = (name: string): void => {
    const preset = name === '' ? undefined : (draft.presets[name] ?? catalog?.defaultPresets?.[name])
    if (preset === undefined) { edit({ preset: name }); return }
    edit({
      preset: name,
      ...preset.capabilityMode === undefined ? {} : { capabilityMode: preset.capabilityMode },
      ...preset.metadata === undefined ? {} : { overrides: parseOverrides(preset.metadata) },
      ...preset.tagMap === undefined ? {} : { tagMap: parseTagMap(preset.tagMap, catalog) },
    })
  }
  const savePreset = (): void => {
    const name = presetName.trim()
    if (name === '') return
    edit({
      preset: name,
      presets: {
        ...draft.presets,
        [name]: {
          capabilityMode: draft.capabilityMode,
          metadata: serializeOverrides(draft.overrides),
          tagMap: serializeTagMap(draft.tagMap),
        },
      },
    })
    setPresetName('')
  }
  const deletePreset = (): void => {
    const name = draft.preset
    if (name === '') return
    const next = { ...draft.presets }
    delete next[name]
    edit({ preset: '', presets: next })
  }

  const save = async (): Promise<void> => {
    if (form === undefined || !writable || saving) return
    setSaving(true)
    setNotice(undefined)
    const metadata = serializeOverrides(draft.overrides)
    const tagMap = serializeTagMap(draft.tagMap)
    const tagOverridden = !equalJson(tagMap, builtinTagMap(catalog))
    // An active preset (including a built-in one) wins at runtime, so mirror the
    // current draft into it on save; otherwise an edit would be shadowed.
    const presetsToWrite = serializePresets(draft.presets)
    if (draft.preset !== '') {
      presetsToWrite[draft.preset] = { capabilityMode: draft.capabilityMode, metadata, tagMap }
    }
    const ops = [
      { op: 'set' as const, path: ['modelAutoAssign', 'enabled'], value: draft.enabled },
      { op: 'set' as const, path: ['modelAutoAssign', 'capabilityMode'], value: draft.capabilityMode },
      draft.provider === ''
        ? { op: 'unset' as const, path: ['modelAutoAssign', 'poolProviders'] }
        : { op: 'set' as const, path: ['modelAutoAssign', 'poolProviders'], value: [draft.provider] },
      Object.keys(metadata).length === 0
        ? { op: 'unset' as const, path: ['modelAutoAssign', 'metadata'] }
        : { op: 'set' as const, path: ['modelAutoAssign', 'metadata'], value: metadata },
      tagOverridden
        ? { op: 'set' as const, path: ['modelAutoAssign', 'tagMap'], value: tagMap }
        : { op: 'unset' as const, path: ['modelAutoAssign', 'tagMap'] },
      draft.preset === ''
        ? { op: 'unset' as const, path: ['modelAutoAssign', 'preset'] }
        : { op: 'set' as const, path: ['modelAutoAssign', 'preset'], value: draft.preset },
      Object.keys(presetsToWrite).length === 0
        ? { op: 'unset' as const, path: ['modelAutoAssign', 'presets'] }
        : { op: 'set' as const, path: ['modelAutoAssign', 'presets'], value: presetsToWrite },
    ]
    try {
      // The host writer takes `SettingsPathOpView[]`; this page builds the same
      // set/unset path ops structurally, so the boundary cast is the only seam.
      const accepted = await form.mutate(ops, revision)
      if (accepted) { setSavedDraft(draft); setNotice('saved') } else setNotice('failed')
    } catch { setNotice('failed') }
    finally { setSaving(false) }
  }

  if (!available) {
    return (
      <div className={css.root}>
        <div className={css.header}>
          <h3 className={css.title}>{t('settings.autoAssign.title')}</h3>
          <p className={css.subtitle}>{t('settings.autoAssign.subtitle')}</p>
        </div>
        <p className={css.error}>{snapshot?.status === 'loading' ? t('settings.autoAssign.loading') : t('settings.autoAssign.unavailable')}</p>
      </div>
    )
  }

  const providers = catalog?.providers ?? catalog?.defaultProviders ?? ['magpie']
  const modes = catalog?.capabilityModes ?? CAPABILITY_MODES
  const tagEntries = Object.entries(draft.tagMap).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  return (
    <div className={css.root}>
      <div className={css.header}>
        <h3 className={css.title}>{t('settings.autoAssign.title')}</h3>
        <p className={css.subtitle}>{t('settings.autoAssign.subtitle')}</p>
      </div>

      <div className={css.card}>
        {!writable ? <p className={css.error}>{t('settings.autoAssign.readOnly')}</p> : null}

        <div className={css.toggleRow}>
          <div className={css.toggleCopy}>
            <span className={css.label}>{t('settings.autoAssign.enable')}</span>
            <p className={css.hint}>{t('settings.autoAssign.enableHint')}</p>
          </div>
          <button type="button" role="switch" aria-checked={draft.enabled} aria-label={t('settings.autoAssign.enable')}
            className={css.switch} data-on={draft.enabled} disabled={!writable} onClick={() => edit({ enabled: !draft.enabled })}>
            <span className={css.knob} />
          </button>
        </div>

        <div className={css.sectionHead}>
          <span className={css.sectionTitle}>{t('settings.autoAssign.capabilityMode')}</span>
          <p className={css.hint}>{t('settings.autoAssign.capabilityModeHint')}</p>
        </div>
        <div className={css.modeRow} role="group" aria-label={t('settings.autoAssign.capabilityMode')}>
          {modes.map((mode) => (
            <button type="button" key={mode} className={css.modeButton} data-on={draft.capabilityMode === mode}
              aria-pressed={draft.capabilityMode === mode} disabled={!writable}
              onClick={() => edit({ capabilityMode: mode })}>
              {mode === 'auto'
                ? t('settings.autoAssign.capModeAuto')
                : mode === 'custom'
                  ? t('settings.autoAssign.capModeCustom')
                  : t('settings.autoAssign.capModeBuiltin')}
            </button>
          ))}
        </div>

        <div className={css.sectionHead}>
          <span className={css.sectionTitle}>{t('settings.autoAssign.preset')}</span>
          <p className={css.hint}>{t('settings.autoAssign.presetHint')}</p>
        </div>
        <div className={css.addRow}>
          <select className={css.selectWide} value={draft.preset} disabled={!writable}
            aria-label={t('settings.autoAssign.preset')} onChange={(event) => applyPreset(event.target.value)}>
            <option value="">{t('settings.autoAssign.presetNone')}</option>
            {presetNames.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
          <input className={css.input} value={presetName} disabled={!writable}
            placeholder={t('settings.autoAssign.presetNamePlaceholder')}
            aria-label={t('settings.autoAssign.presetNamePlaceholder')}
            onChange={(event) => setPresetName(event.target.value)} />
          <button type="button" className={css.button} disabled={!writable || presetName.trim() === ''} onClick={savePreset}>
            {t('settings.autoAssign.presetSave')}
          </button>
          <button type="button" className={css.button} disabled={!writable || draft.preset === ''} onClick={deletePreset}>
            {t('settings.autoAssign.presetDelete')}
          </button>
        </div>

        <div className={css.sectionHead}>
          <span className={css.sectionTitle}>{t('settings.autoAssign.providers')}</span>
          <p className={css.hint}>{t('settings.autoAssign.providersHint')}</p>
        </div>
        <select className={css.selectWide} value={draft.provider} disabled={!writable}
          aria-label={t('settings.autoAssign.providers')} onChange={(event) => edit({ provider: event.target.value })}>
          <option value="">{t('settings.autoAssign.providersDefault')}</option>
          {providers.map((id) => <option key={id} value={id}>{id}</option>)}
        </select>

        <div className={css.sectionHead}>
          <span className={css.sectionTitle}>{t('settings.autoAssign.models')}</span>
          <p className={css.hint}>{t('settings.autoAssign.modelsHint')}</p>
        </div>
        <div className={css.tableWrap}>
          <table className={css.table}>
            <thead>
              <tr>
                <th>{t('settings.autoAssign.col.model')}</th>
                <th>{t('settings.autoAssign.col.caps')}</th>
                <th>{t('settings.autoAssign.col.maxEffort')}</th>
                <th aria-label={t('settings.autoAssign.col.actions')} />
              </tr>
            </thead>
            <tbody>
              {visibleIds.map((id) => {
                const overridden = draft.overrides[id] !== undefined
                const meta = effectiveMeta(id, draft.overrides, catalog)
                const effortOptions = effortsForModel(id, catalog)
                const defaultCap = defaultMaxEffortForModel(id, catalog)
                const capChips = meta.caps.length === 0 ? ['general'] : meta.caps
                return (
                  <tr key={id}>
                    <td>
                      <span className={css.modelId}>{id}</span>{' '}
                      <span className={overridden ? `${css.chip} ${css.chipOverride}` : css.chip}>
                        {overridden ? t('settings.autoAssign.override') : t('settings.autoAssign.builtin')}
                      </span>
                    </td>
                    <td>
                      <div className={css.capsChips}>
                        {capChips.map((cap) => <span key={cap} className={css.capChip}>{cap}</span>)}
                      </div>
                    </td>
                    <td>
                      <select className={css.select} value={meta.maxEffort ?? ''} disabled={!writable}
                        aria-label={`${id} ${t('settings.autoAssign.col.maxEffort')}`}
                        onChange={(event) => editModel(id, { maxEffort: event.target.value === '' ? undefined : event.target.value })}>
                        <option value="">{defaultCap === undefined ? t('settings.autoAssign.maxEffortDefault') : `${t('settings.autoAssign.maxEffortDefault')}${defaultCap === undefined ? '' : ` (${defaultCap})`}`}</option>
                        {effortOptions.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
                      </select>
                    </td>
                    <td>
                      <div className={css.rowActions}>
                        <button type="button" className={css.linkButton}
                          disabled={!writable || draft.capabilityMode !== 'custom'}
                          title={draft.capabilityMode === 'custom' ? undefined : t('settings.autoAssign.capModeHint')}
                          onClick={() => openEdit(id)}>{t('settings.autoAssign.customCaps')}</button>
                        {overridden ? (
                          <button type="button" className={css.linkButton} disabled={!writable}
                            onClick={() => removeModel(id)}>{t('settings.autoAssign.reset')}</button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div className={css.addRow}>
          <button type="button" className={css.button} disabled={!writable} onClick={openNew}>
            {t('settings.autoAssign.addModel')}
          </button>
        </div>
      </div>

      <div className={css.card}>
        <div className={css.sectionHead}>
          <span className={css.sectionTitle}>{t('settings.autoAssign.tags')}</span>
          <p className={css.hint}>{t('settings.autoAssign.tagsHint')}</p>
        </div>
        <div className={css.tableWrap}>
          <table className={css.table}>
            <thead>
              <tr>
                <th>{t('settings.autoAssign.col.tag')}</th>
                <th>{t('settings.autoAssign.col.caps')}</th>
                <th aria-label={t('settings.autoAssign.col.actions')} />
              </tr>
            </thead>
            <tbody>
              {tagEntries.map(([tag, caps]) => (
                <tr key={tag}>
                  <td><span className={css.tagName}>[{tag}]</span></td>
                  <td>
                    <input className={css.cellInput} value={caps.join(', ')} disabled={!writable}
                      aria-label={`${tag} ${t('settings.autoAssign.col.caps')}`}
                      onChange={(event) => editTag(tag, event.target.value)} />
                  </td>
                  <td>
                    <div className={css.rowActions}>
                      <button type="button" className={css.linkButton} disabled={!writable}
                        onClick={() => removeTag(tag)}>{t('settings.autoAssign.remove')}</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className={css.addRow}>
          <input className={css.input} value={newTag} disabled={!writable} placeholder={t('settings.autoAssign.tagPlaceholder')}
            aria-label={t('settings.autoAssign.tagPlaceholder')} onChange={(event) => setNewTag(event.target.value)} />
          <input className={css.input} value={newTagCaps} disabled={!writable} placeholder={t('settings.autoAssign.capsPlaceholder')}
            aria-label={t('settings.autoAssign.capsPlaceholder')} onChange={(event) => setNewTagCaps(event.target.value)} />
          <button type="button" className={css.button} disabled={!writable || newTag.trim() === ''} onClick={addTag}>
            {t('settings.autoAssign.addTag')}
          </button>
        </div>
      </div>

      {dialog !== undefined ? (
        <div className={css.dialogBackdrop} role="presentation" onClick={() => setDialog(undefined)}>
          <div className={css.dialog} role="dialog" aria-modal="true" aria-label={t('settings.autoAssign.customCaps')}
            onClick={(event) => event.stopPropagation()}>
            <h4 className={css.dialogTitle}>{t('settings.autoAssign.customCaps')}</h4>
            <label className={css.dialogLabel}>
              {t('settings.autoAssign.col.model')}
              <input className={css.input} value={dialog.id} disabled={!dialog.isNew || !writable}
                placeholder={t('settings.autoAssign.addModelPlaceholder')}
                aria-label={t('settings.autoAssign.addModelPlaceholder')}
                onChange={(event) => setDialog({ ...dialog, id: event.target.value })} />
            </label>
            <label className={css.dialogLabel}>
              {t('settings.autoAssign.col.caps')}
              <input className={css.input} value={dialog.capsText} disabled={!writable}
                placeholder={t('settings.autoAssign.capsPlaceholder')}
                aria-label={t('settings.autoAssign.col.caps')}
                onChange={(event) => setDialog({ ...dialog, capsText: event.target.value })} />
            </label>
            <div className={css.dialogActions}>
              <button type="button" className={css.button} onClick={() => setDialog(undefined)}>
                {t('settings.autoAssign.cancel')}
              </button>
              <button type="button" className={`${css.button} ${css.primary}`} disabled={!writable || dialog.id.trim() === ''}
                onClick={confirmDialog}>
                {t('settings.autoAssign.save')}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <div className={css.footer}>
        <p className={`${css.statusLine}${notice === 'failed' ? ` ${css.statusError}` : ''}`} role="status">
          {notice === 'failed' ? t('settings.autoAssign.saveFailed')
            : saving ? t('settings.autoAssign.saving')
              : notice === 'saved' ? t('settings.autoAssign.saved')
                : dirty ? t('settings.autoAssign.unsaved')
                  : ''}
        </p>
        <div className={css.actions}>
          <button type="button" className={css.button} disabled={!dirty || saving || !writable} onClick={discard}>
            {t('settings.autoAssign.discard')}
          </button>
          <button type="button" className={`${css.button} ${css.primary}`} disabled={!dirty || saving || !writable} onClick={() => void save()}>
            {saving ? t('settings.autoAssign.saving') : t('settings.autoAssign.save')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Plugins page row-config seat: the page owner passes `{ view, form }`. */
export function ModelAutoAssignSettings(props: Props) {
  if (props.view === 'summary') return <span>{props.t('settings.autoAssign.summary')}</span>
  const form = props.form === undefined
    ? undefined
    : {
      state: props.form.state,
      mutate: (ops: unknown, rev?: number) => props.form!.mutate(ops as never, rev),
    }
  return <AutoAssignSettingsBody t={props.t} form={form} />
}

/** Dedicated Settings section: bind the config form from `ctx.configForms`. */
export function AutoAssignSettingsSection(props: PropsLocale<'agentTeams'> & { form: ConfigFormLike }) {
  const [state, setState] = useState<Snapshot>(() => props.form.getSnapshot())
  useEffect(() => {
    setState(props.form.getSnapshot())
    return props.form.subscribe(() => setState(props.form.getSnapshot()))
  }, [props.form])
  const form = useMemo<GivenForm>(() => ({
    state,
    mutate: (ops: unknown, rev?: number) => props.form.mutate(ops as never, rev),
  }), [state, props.form])
  return <AutoAssignSettingsBody t={props.t} form={form} />
}
