/** Overview-first team dashboard: lifecycle actions, grouped notifications, native opt-in, command palette and shortcuts. */

import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import css from './TeamDashboard.module.css'
import type { ActivityTeam } from './activity-monitor.ts'
import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts'
import {
  dashboardErrorCode, fetchHandoff, fetchLifecycleTeam, fetchReport, purgeRefusalCode, runLifecycleAction, searchTeams,
  type DashboardHandoff, type DashboardPurgePreview, type DashboardPurgeResult, type DashboardReportResponse,
  type DashboardSearchItem, type DashboardSearchResponse,
} from './dashboard-api.ts'
import {
  DENSITY_STORAGE_KEY, NOTIFICATION_STORAGE_KEY, dashboardErrorKey, emptyNotificationState,
  formatBytes, formatDateTime, formatNumber, formatRelative, groupNotifications, markNotificationsRead,
  memberTokenTotals, notificationBody, parseNotificationState, phaseLabelKey, purgeRefusalKey, reconcileNotifications,
  searchTypeLabelKey, taskCounts, teamPhase, unreadNotifications, type DashboardNotification, type DashboardRow,
  type NotificationState,
} from './dashboard-model.ts'
import { nativeNotifier, nativeStatusLabelKey, pushNativeNotifications, type NativeNotificationStatus } from './dashboard-native.ts'
import {
  CostPanel, HandoffBrief, lifecycleTone, LogsPanel, MembersPanel, ReviewPanel, StorageDialog, TasksPanel,
  type TeamLifecycleView,
} from './DashboardPanels.tsx'
import { SharedWorkspacePanel } from './V05WorkspacePanel.tsx'
import { ReplayPanel } from './V05ReplayPanel.tsx'
import { ReportsPanel } from './V05ReportsPanel.tsx'
import { SupervisionPanel } from './SupervisionPanel.tsx'
import { SafetyCenter } from './SafetyCenter.tsx'

export type DashboardTab = 'overview' | 'members' | 'tasks' | 'review' | 'cost' | 'logs' | 'workspace' | 'replay' | 'reports' | 'supervise' | 'safety'
function lifecycleStateKey(state: string): AgentTeamsLocaleKey {
  if (state === 'archived') return 'dash.lifecycle.state.archived'
  if (state === 'trash') return 'dash.lifecycle.state.trash'
  if (state === 'purging') return 'dash.lifecycle.state.purging'
  return 'dash.lifecycle.state.live'
}
const TABS: readonly DashboardTab[] = ['overview', 'members', 'tasks', 'review', 'cost', 'logs', 'supervise', 'workspace', 'replay', 'reports', 'safety']
const TAB_KEYS: readonly AgentTeamsLocaleKey[] = ['dash.tab.overview', 'dash.tab.members', 'dash.tab.tasks', 'dash.tab.review', 'dash.tab.cost', 'dash.tab.logs', 'dash.tab.supervise', 'dash.tab.workspace', 'dash.tab.replay', 'dash.tab.reports', 'dash.tab.safety']
type Density = 'compact' | 'comfortable'

export interface TeamDashboardProps {
  readonly team: ActivityTeam
  readonly rowKey: string
  readonly rows: readonly DashboardRow[]
  readonly historic: boolean
  readonly readOnly: boolean
  readonly workspaceSessionId?: string
  readonly searchSessionId?: string
  readonly t: AgentTeamsTranslate
  readonly locale: string
  readonly onSelectRow: (row: DashboardRow) => void
  readonly onRefresh: () => void
  readonly onOpenMember: (memberSessionId: string) => void
  readonly advanced?: ReactNode
}

function readStorage(key: string): string | undefined {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage.getItem(key) ?? undefined } catch { return undefined }
}
function writeStorage(key: string, value: string): void {
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(key, value) } catch { /* storage is optional */ }
}
function persistNotifications(state: NotificationState): void {
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(NOTIFICATION_STORAGE_KEY, JSON.stringify(state)) } catch { /* best effort */ }
}

/* ------------------------------------------------------------- Lifecycle */

type ActionKind = 'rename' | 'archive' | 'trash' | 'restore'

function LifecycleDialog({ kind, currentName, t, busy, errorCode, onCancel, onConfirm }: {
  readonly kind: ActionKind
  readonly currentName: string
  readonly t: AgentTeamsTranslate
  readonly busy: boolean
  readonly errorCode?: string
  readonly onCancel: () => void
  readonly onConfirm: (fields: Record<string, unknown>) => void
}) {
  const [name, setName] = useState(currentName)
  const [reason, setReason] = useState('')
  const [localError, setLocalError] = useState<AgentTeamsLocaleKey | undefined>(undefined)
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => { if (kind === 'rename') inputRef.current?.focus() }, [kind])

  const submit = (): void => {
    if (kind === 'rename') {
      const trimmed = name.trim()
      if (trimmed === '') { setLocalError('dash.lifecycle.renameEmpty'); return }
      if (trimmed === currentName) { setLocalError('dash.lifecycle.renameSame'); return }
      setLocalError(undefined); onConfirm({ name: trimmed }); return
    }
    if (kind === 'trash') {
      const trimmed = reason.trim()
      onConfirm(trimmed === '' ? {} : { reason: trimmed }); return
    }
    onConfirm({})
  }
  const titleKey: AgentTeamsLocaleKey = kind === 'rename' ? 'dash.lifecycle.renameTitle' : kind === 'archive' ? 'dash.lifecycle.archiveTitle' : kind === 'trash' ? 'dash.lifecycle.trashTitle' : 'dash.lifecycle.restore'
  const noteKey: AgentTeamsLocaleKey | undefined = kind === 'archive' ? 'dash.lifecycle.archiveNote' : kind === 'trash' ? 'dash.lifecycle.trashNote' : kind === 'restore' ? 'dash.lifecycle.restoreNote' : undefined
  return (
    <div className={css.dialogScrim} role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onCancel() }}>
      <div className={css.dialog + ' ' + css.dialogNarrow} role="dialog" aria-modal="true" aria-labelledby="at-action-title" data-dialog={kind}>
        <div className={css.dialogHead}>
          <h2 id="at-action-title" className={css.dialogTitle}>{t(titleKey)}</h2>
          <button type="button" className={css.closeButton} onClick={onCancel} aria-label={t('dash.close')} disabled={busy}>✕</button>
        </div>
        <form className={css.dialogBody} onSubmit={(e) => { e.preventDefault(); submit() }}>
          {kind === 'rename' ? (
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('dash.lifecycle.renameLabel')}</span>
              <input ref={inputRef} className={css.input} value={name} onChange={(e) => { setName(e.target.value); setLocalError(undefined) }} aria-label={t('dash.lifecycle.renameLabel')} />
              <span className={css.sectionSub}>{t('dash.lifecycle.renameHint')}</span>
            </label>
          ) : noteKey !== undefined ? <p className={css.note}>{t(noteKey)}</p> : null}
          {kind === 'trash' && (
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('dash.lifecycle.trashReason')}</span>
              <textarea className={css.textarea} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} aria-label={t('dash.lifecycle.trashReason')} />
            </label>
          )}
          {localError !== undefined && <p className={css.errorText} role="alert">{t(localError)}</p>}
          {errorCode !== undefined && <p className={css.errorText} role="alert">{t('dash.lifecycle.mutationFailed', { error: t(dashboardErrorKey(errorCode)) })}</p>}
          <div className={css.dialogFoot}>
            <button type="button" className={css.button} onClick={onCancel} disabled={busy}>{t('dash.cancel')}</button>
            <button type="submit" className={(kind === 'trash' ? css.buttonDanger : css.buttonPrimary) + ' ' + css.button} disabled={busy}>
              {busy ? t('dash.lifecycle.mutating') : kind === 'rename' ? t('dash.lifecycle.rename') : kind === 'restore' ? t('dash.lifecycle.restore') : t('dash.confirm')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

function PurgeDialog({ sessionId, target, t, locale, onClose, onPurged }: {
  readonly sessionId: string
  readonly target: { readonly teamId: string; readonly teamName: string }
  readonly t: AgentTeamsTranslate
  readonly locale: string
  readonly onClose: () => void
  readonly onPurged: (result: DashboardPurgeResult) => void
}) {
  const [preview, setPreview] = useState<DashboardPurgePreview | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [errorCode, setErrorCode] = useState<string | undefined>(undefined)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<AgentTeamsLocaleKey | undefined>(undefined)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true); setErrorCode(undefined); setPreview(undefined); setAcknowledged(false)
    runLifecycleAction<DashboardPurgePreview>(sessionId, 'purge_preview', { teamId: target.teamId }).then((res) => {
      if (cancelled) return
      setPreview(res); setLoading(false)
    }).catch((error: unknown) => {
      if (cancelled) return
      setErrorCode(dashboardErrorCode(error)); setLoading(false)
    })
    return () => { cancelled = true }
  }, [sessionId, target.teamId, reload])

  const confirm = async (): Promise<void> => {
    if (!acknowledged) { setNotice('dash.lifecycle.purgeConfirmRequired'); return }
    const token = preview?.token
    if (token === undefined) { setNotice('dash.lifecycle.purgeExpired'); return }
    setBusy(true); setNotice(undefined); setErrorCode(undefined)
    try {
      const result = await runLifecycleAction<DashboardPurgeResult>(sessionId, 'purge_confirm', { teamId: target.teamId, token, confirm: true })
      onPurged(result)
    } catch (error) {
      const code = dashboardErrorCode(error)
      if (code === 'preview_expired' || code === 'stale_preview' || code === 'preview_required' || code === 'invalid_confirmation') {
        setNotice(code === 'stale_preview' ? 'dash.lifecycle.stale' : 'dash.lifecycle.purgeExpired')
        setReload((x) => x + 1)
      } else {
        setErrorCode(code)
      }
    } finally { setBusy(false) }
  }

  const refusal = preview !== undefined && preview.eligible !== true ? preview.refusal : undefined
  const refusalCode = purgeRefusalCode(preview ?? {}) ?? refusal?.code ?? 'unknown'
  const counts = preview?.counts
  const paths = preview?.paths ?? []
  const expiresAt = preview?.expiresAt
  return (
    <div className={css.dialogScrim} role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose() }}>
      <div className={css.dialog + ' ' + css.dialogWide} role="dialog" aria-modal="true" aria-labelledby="at-purge-title" data-dialog="purge">
        <div className={css.dialogHead}>
          <h2 id="at-purge-title" className={css.dialogTitle}>{t('dash.lifecycle.purgeTitle')} · {target.teamName}</h2>
          <button type="button" className={css.closeButton} onClick={onClose} aria-label={t('dash.close')} disabled={busy}>✕</button>
        </div>
        <div className={css.dialogBody}>
          {loading && <p className={css.muted} role="status">{t('dash.lifecycle.purgePreviewing')}</p>}
          {errorCode !== undefined && (
            <div className={css.banner + ' ' + css.bannerDanger} role="alert">
              <span>{t('dash.lifecycle.purgeFailed', { error: t(dashboardErrorKey(errorCode)) })}</span>
              <button type="button" className={css.button} onClick={() => setReload((x) => x + 1)}>{t('dash.retry')}</button>
            </div>
          )}
          {preview !== undefined && preview.eligible !== true && (
            <div className={css.banner + ' ' + css.bannerWarn} role="alert">
              {t('dash.lifecycle.purgeIneligible', { reason: t(purgeRefusalKey(refusalCode), { code: refusalCode }) })}
            </div>
          )}
          {preview !== undefined && preview.eligible === true && counts !== undefined && (
            <>
              <div className={css.resultBox + ' ' + css.resultBoxWarn}>
                <div className={css.listTitleLine}>
                  <strong>{t('dash.lifecycle.purgeCounts', { files: formatNumber(counts.files, locale), directories: formatNumber(counts.directories, locale), bytes: formatBytes(counts.bytes, locale) })}</strong>
                  <span className={css.dangerNote}>{t('dash.lifecycle.purgeEffectsNote')}</span>
                </div>
                <p className={css.muted}>{t('dash.lifecycle.purgeContents', { tasks: formatNumber(counts.tasks, locale), members: formatNumber(counts.members, locale), inbox: formatNumber(counts.inboxFiles, locale) })}</p>
              </div>
              {expiresAt !== undefined && <p className={css.muted}>{t('dash.lifecycle.purgeExpires', { time: formatDateTime(expiresAt, locale) ?? t('dash.lifecycle.timeUnknown') })}</p>}
              <h3 className={css.sectionTitle}>{t('dash.lifecycle.purgePaths')} · {formatNumber(preview.pathsTotalEntries ?? paths.length, locale)}</h3>
              <ul className={css.pathList}>
                {paths.slice(0, 60).map((p) => (
                  <li key={p.path} className={css.pathRow}><span className={css.mono}>{p.relativePath}</span><span className={css.muted}>{p.kind} · {formatBytes(p.bytes ?? 0, locale)}</span></li>
                ))}
              </ul>
              {(preview.pathsTruncated === true || (preview.pathsTotalEntries ?? 0) > paths.length) && (
                <p className={css.muted}>{t('dash.lifecycle.purgePathsMore', { count: formatNumber(Math.max(0, (preview.pathsTotalEntries ?? paths.length) - Math.min(60, paths.length)), locale) })}</p>
              )}
              <label className={css.checkbox}>
                <input className={css.checkboxInput} type="checkbox" checked={acknowledged} onChange={(e) => { setAcknowledged(e.target.checked); setNotice(undefined) }} disabled={busy} />
                <span>{t('dash.lifecycle.purgeConfirmLabel')}</span>
              </label>
              {notice !== undefined && <p className={css.errorText} role="alert">{t(notice)}</p>}
            </>
          )}
        </div>
        <div className={css.dialogFoot}>
          <button type="button" className={css.button} onClick={onClose} disabled={busy}>{t('dash.cancel')}</button>
          {preview !== undefined && preview.eligible === true && (
            <button type="button" className={css.buttonDanger + ' ' + css.button} onClick={() => { void confirm() }} disabled={busy || !acknowledged || loading}>
              {busy ? t('dash.lifecycle.mutating') : t('dash.lifecycle.purgeConfirmButton')}
            </button>
          )}
          {errorCode !== undefined && preview === undefined && (
            <button type="button" className={css.button} onClick={() => setReload((x) => x + 1)}>{t('dash.retry')}</button>
          )}
        </div>
      </div>
    </div>
  )
}

interface PaletteEntry {
  readonly id: string
  readonly group: string
  readonly title: string
  readonly hint?: string
  readonly run: () => void
}

/* --------------------------------------------------------------- Dashboard */

export function TeamDashboard({ team, rowKey, rows, historic, readOnly, workspaceSessionId, searchSessionId, t, locale, onSelectRow, onRefresh, onOpenMember, advanced }: TeamDashboardProps) {
  const [tab, setTab] = useState<DashboardTab>('overview')
  const [density, setDensity] = useState<Density>('compact')
  const [reloadKey, setReloadKey] = useState(0)
  const [storageRefresh, setStorageRefresh] = useState(0)

  const [lifecycle, setLifecycle] = useState<TeamLifecycleView | undefined>(undefined)
  const [lifecycleLoading, setLifecycleLoading] = useState(false)
  const [lifecycleError, setLifecycleError] = useState<string | undefined>(undefined)

  const [handoff, setHandoff] = useState<DashboardHandoff | undefined>(undefined)
  const [handoffLoading, setHandoffLoading] = useState(false)
  const [handoffError, setHandoffError] = useState<string | undefined>(undefined)

  const [report, setReport] = useState<DashboardReportResponse | undefined>(undefined)
  const [reportLoading, setReportLoading] = useState(false)
  const [reportError, setReportError] = useState<string | undefined>(undefined)

  const [notice, setNotice] = useState<{ readonly kind: 'success' | 'danger'; readonly text: string } | undefined>(undefined)
  const [busyAction, setBusyAction] = useState<string | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [actionDialog, setActionDialog] = useState<ActionKind | undefined>(undefined)

  const [notifOpen, setNotifOpen] = useState(false)
  const [storageOpen, setStorageOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [purgeTarget, setPurgeTarget] = useState<{ readonly teamId: string; readonly teamName: string } | undefined>(undefined)
  const [nativeStatus, setNativeStatus] = useState<NativeNotificationStatus>('off')

  const [hydrated, setHydrated] = useState(false)
  const [ledger, setLedger] = useState<NotificationState | null>(null)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<readonly DashboardSearchItem[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | undefined>(undefined)
  const [activeIndex, setActiveIndex] = useState(0)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const paletteInputRef = useRef<HTMLInputElement>(null)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  const teamId = team.teamId
  const searchSession = searchSessionId ?? workspaceSessionId ?? team.captainSessionId ?? ''

  /* Hydrate preferences and the persisted notification ledger after mount (SSR-safe). */
  useEffect(() => {
    const storedDensity = readStorage(DENSITY_STORAGE_KEY)
    if (storedDensity === 'comfortable' || storedDensity === 'compact') setDensity(storedDensity)
    const parsed = parseNotificationState(readStorage(NOTIFICATION_STORAGE_KEY))
    setLedger(parsed ?? null)
    setHydrated(true)
    const timer = setInterval(() => setNowMs(Date.now()), 30000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    const notifier = nativeNotifier()
    setNativeStatus(notifier.status())
    return notifier.subscribe(() => setNativeStatus(notifier.status()))
  }, [])

  /* Reset team-scoped data when switching teams. */
  useEffect(() => {
    setLifecycle(undefined); setLifecycleError(undefined); setHandoff(undefined); setHandoffError(undefined)
    setReport(undefined); setReportError(undefined); setActionError(undefined); setNotice(undefined); setActionDialog(undefined)
    setSearchError(undefined); setResults([])
  }, [teamId, rowKey])

  /* Lifecycle state for the selected team. */
  useEffect(() => {
    if (workspaceSessionId === undefined || workspaceSessionId === '') { setLifecycle(undefined); setLifecycleError(undefined); return }
    let cancelled = false
    const controller = new AbortController()
    setLifecycleLoading(true)
    fetchLifecycleTeam(workspaceSessionId, teamId, { signal: controller.signal }).then((res) => {
      if (cancelled) return
      setLifecycle(res.team as unknown as TeamLifecycleView); setLifecycleError(undefined)
    }).catch((error: unknown) => {
      if (cancelled || controller.signal.aborted) return
      setLifecycle(undefined); setLifecycleError(dashboardErrorCode(error))
    }).finally(() => { if (!cancelled) setLifecycleLoading(false) })
    return () => { cancelled = true; controller.abort() }
  }, [workspaceSessionId, teamId, reloadKey])

  /* Shared handoff/brief for overview and Review & Integration. */
  useEffect(() => {
    if (workspaceSessionId === undefined || workspaceSessionId === '') { setHandoff(undefined); return }
    let cancelled = false
    const controller = new AbortController()
    setHandoffLoading(true)
    fetchHandoff(workspaceSessionId, teamId, { signal: controller.signal }).then((res) => {
      if (cancelled) return
      setHandoff(res); setHandoffError(undefined)
    }).catch((error: unknown) => {
      if (cancelled || controller.signal.aborted) return
      setHandoffError(dashboardErrorCode(error))
    }).finally(() => { if (!cancelled) setHandoffLoading(false) })
    return () => { cancelled = true; controller.abort() }
  }, [workspaceSessionId, teamId, reloadKey])

  /* Recorded run report, loaded only when the Cost tab is opened. */
  useEffect(() => {
    if (tab !== 'cost' || workspaceSessionId === undefined || workspaceSessionId === '') return
    let cancelled = false
    const controller = new AbortController()
    setReportLoading(true)
    fetchReport(workspaceSessionId, teamId, { signal: controller.signal }).then((res) => {
      if (cancelled) return
      setReport(res); setReportError(undefined)
    }).catch((error: unknown) => {
      if (cancelled || controller.signal.aborted) return
      setReport(undefined); setReportError(dashboardErrorCode(error))
    }).finally(() => { if (!cancelled) setReportLoading(false) })
    return () => { cancelled = true; controller.abort() }
  }, [tab, workspaceSessionId, teamId, reloadKey])

  /* Reconcile derived alerts and completion digests against the persisted ledger. */
  const lifecycleByKey: Record<string, string> = lifecycle !== undefined && lifecycle.teamId === teamId ? { [rowKey]: lifecycle.state } : {}
  const reconciled = hydrated ? reconcileNotifications(ledger ?? undefined, rows, lifecycleByKey, nowMs) : undefined
  const notifications: readonly DashboardNotification[] = reconciled?.notifications ?? []
  const unread = unreadNotifications(ledger ?? emptyNotificationState(), notifications)
  const unreadIds = new Set(unread.map((n) => n.id))

  useEffect(() => {
    if (!hydrated) return
    const result = reconcileNotifications(ledger ?? undefined, rows, lifecycleByKey, Date.now())
    setLedger(result.state)
    persistNotifications(result.state)
    if (result.fresh.length > 0) {
      try { pushNativeNotifications(nativeNotifier(), result.fresh, (key, params) => t(key, params)) } catch { /* native delivery is optional */ }
    }
    // Intentionally keyed on rows/lifecycle/hydration; ledger is the previous snapshot consumed here, not a loop trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, rows, lifecycleByKey[teamId] ?? '', rowKey])

  /* Global keyboard shortcuts. */
  const closeTopLayer = (): boolean => {
    if (paletteOpen) { setPaletteOpen(false); return true }
    if (actionDialog !== undefined) { if (busyAction === undefined) setActionDialog(undefined); return true }
    if (purgeTarget !== undefined) { if (busyAction === undefined) setPurgeTarget(undefined); return true }
    if (shortcutsOpen) { setShortcutsOpen(false); return true }
    if (storageOpen) { setStorageOpen(false); return true }
    if (notifOpen) { setNotifOpen(false); return true }
    return false
  }
  const shortcutState = useRef({ closeTopLayer, density })
  shortcutState.current = { closeTopLayer, density }

  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null
      const editing = target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable === true)
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault(); setPaletteOpen((v) => !v); return
      }
      if (event.key === 'Escape') {
        if (shortcutState.current.closeTopLayer()) event.preventDefault()
        return
      }
      if (!event.altKey || event.ctrlKey || event.metaKey || editing) return
      const key = event.key.toLowerCase()
      if ((key >= '1' && key <= '9') || key === '0') {
        const next = TABS[key === '0' ? 9 : Number(key) - 1]
        if (next !== undefined) { event.preventDefault(); setTab(next) }
        return
      }
      if (key === 'd') { event.preventDefault(); setDensity((prev) => { const next = prev === 'compact' ? 'comfortable' : 'compact'; writeStorage(DENSITY_STORAGE_KEY, next); return next }) }
      else if (key === 'n') { event.preventDefault(); setNotifOpen((v) => !v) }
      else if (key === 'a') { event.preventDefault(); setTab('safety') }
      else if (key === 's') { event.preventDefault(); setStorageOpen(true) }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  const toggleDensity = (): void => { setDensity((prev) => { const next = prev === 'compact' ? 'comfortable' : 'compact'; writeStorage(DENSITY_STORAGE_KEY, next); return next }) }
  const refreshAll = (): void => { setReloadKey((x) => x + 1); onRefresh() }

  /* Palette lifecycle: reset state when opening and focus the search input. */
  useEffect(() => {
    if (paletteOpen) {
      setQuery(''); setResults([]); setSearchError(undefined); setActiveIndex(0)
      const timer = setTimeout(() => paletteInputRef.current?.focus(), 0)
      return () => clearTimeout(timer)
    }
    return undefined
  }, [paletteOpen])

  useEffect(() => { setActiveIndex(0) }, [query])

  /* Global backend search (debounced, abortable). */
  useEffect(() => {
    if (!paletteOpen) return undefined
    const q = query.trim()
    if (q === '' || searchSession === '') { setResults([]); setSearching(false); setSearchError(undefined); return undefined }
    const controller = new AbortController()
    setSearching(true); setSearchError(undefined)
    const timer = setTimeout(() => {
      searchTeams(searchSession, q, { limit: 20, signal: controller.signal }).then((res: DashboardSearchResponse) => {
        if (controller.signal.aborted) return
        setResults(res.items); setSearching(false)
      }).catch((error: unknown) => {
        if (controller.signal.aborted) return
        setSearchError(dashboardErrorCode(error)); setResults([]); setSearching(false)
      })
    }, 220)
    return () => { clearTimeout(timer); controller.abort() }
  }, [paletteOpen, query, searchSession])

  useEffect(() => () => undefined, [])

  const applyMutation = async (action: string, fields: Record<string, unknown>, successKey: AgentTeamsLocaleKey): Promise<boolean> => {
    if (workspaceSessionId === undefined || workspaceSessionId === '') { setActionError('workspace_not_found'); return false }
    setBusyAction(action); setActionError(undefined); setNotice(undefined)
    try {
      await runLifecycleAction(workspaceSessionId, action as Parameters<typeof runLifecycleAction>[1], { ...fields, teamId })
      setNotice({ kind: 'success', text: t(successKey) })
      setReloadKey((x) => x + 1); onRefresh()
      return true
    } catch (error) {
      setActionError(dashboardErrorCode(error)); return false
    } finally { setBusyAction(undefined) }
  }

  const submitDialog = (fields: Record<string, unknown>): void => {
    if (actionDialog === undefined) return
    const kind = actionDialog
    const successKey: AgentTeamsLocaleKey = kind === 'rename' ? 'dash.lifecycle.renamed' : kind === 'archive' ? 'dash.lifecycle.archiveDone' : kind === 'trash' ? 'dash.lifecycle.trashDone' : 'dash.lifecycle.restoreDone'
    void applyMutation(kind, fields, successKey).then((ok) => { if (ok) setActionDialog(undefined) })
  }

  const markRead = (ids: Iterable<string>): void => {
    const next = markNotificationsRead(ledger ?? emptyNotificationState(), ids)
    setLedger(next); persistNotifications(next)
  }

  const openNotification = (item: DashboardNotification): void => {
    markRead([item.id])
    const row = rows.find((r) => r.key === item.rowKey)
    if (row !== undefined) onSelectRow(row)
    if (item.kind === 'taskFailed' || item.kind === 'reviewChanges') setTab('review')
    setNotifOpen(false)
  }

  const closePalette = (): void => setPaletteOpen(false)

  const goToSearchItem = (item: DashboardSearchItem): void => {
    const row = rows.find((r) => r.team.teamId === item.teamId)
    if (row !== undefined) onSelectRow(row)
    if (item.type === 'task') setTab('tasks')
    else if (item.type === 'message') setTab('logs')
    else if (item.type === 'error') setTab('review')
    else setTab('overview')
    closePalette()
  }

  /* Command list built from current state. */
  const commands: PaletteEntry[] = []
  for (const row of rows) {
    commands.push({ id: 'team:' + row.key, group: t('dash.palette.group.teams'), title: row.team.name, hint: row.team.workspace, run: () => { onSelectRow(row); closePalette() } })
  }
  TABS.forEach((id, index) => {
    commands.push({ id: 'tab:' + id, group: t('dash.palette.group.tabs'), title: t(TAB_KEYS[index] ?? 'dash.tab.overview'), hint: 'Alt+' + (index === 9 ? '0' : index === 10 ? 'A' : index + 1), run: () => { setTab(id); closePalette() } })
  })
  if (workspaceSessionId !== undefined && workspaceSessionId !== '') {
    if (lifecycle !== undefined) {
      commands.push({ id: 'action:rename', group: t('dash.palette.group.actions'), title: t('dash.palette.cmd.rename'), run: () => { closePalette(); setActionDialog('rename') } })
      commands.push({ id: 'action:pin', group: t('dash.palette.group.actions'), title: t(lifecycle.pinned === true ? 'dash.palette.cmd.unpin' : 'dash.palette.cmd.pin'), run: () => { closePalette(); void applyMutation(lifecycle.pinned === true ? 'unpin' : 'pin', {}, lifecycle.pinned === true ? 'dash.lifecycle.unpinnedDone' : 'dash.lifecycle.pinnedDone') } })
      if (lifecycle.state === 'live') {
        commands.push({ id: 'action:archive', group: t('dash.palette.group.actions'), title: t('dash.palette.cmd.archive'), run: () => { closePalette(); if (lifecycle.active !== true) setActionDialog('archive') } })
        commands.push({ id: 'action:trash', group: t('dash.palette.group.actions'), title: t('dash.palette.cmd.trash'), run: () => { closePalette(); if (lifecycle.active !== true) setActionDialog('trash') } })
      } else {
        commands.push({ id: 'action:restore', group: t('dash.palette.group.actions'), title: t('dash.palette.cmd.restore'), run: () => { closePalette(); setActionDialog('restore') } })
      }
    }
    commands.push({ id: 'action:storage', group: t('dash.palette.group.actions'), title: t('dash.palette.cmd.storage'), run: () => { closePalette(); setStorageOpen(true) } })
  }
  commands.push({ id: 'action:notifications', group: t('dash.palette.group.actions'), title: t('dash.palette.cmd.notifications'), run: () => { closePalette(); setNotifOpen(true) } })
  commands.push({ id: 'view:density', group: t('dash.palette.group.view'), title: t('dash.palette.cmd.density'), hint: t(density === 'compact' ? 'dash.density.compact' : 'dash.density.comfortable'), run: () => { toggleDensity(); closePalette() } })
  commands.push({ id: 'help:shortcuts', group: t('dash.palette.group.help'), title: t('dash.palette.cmd.shortcuts'), run: () => { closePalette(); setShortcutsOpen(true) } })
  const trimmedQuery = query.trim().toLowerCase()
  const filteredCommands = trimmedQuery === '' ? commands : commands.filter((c) => c.title.toLowerCase().includes(trimmedQuery) || (c.hint ?? '').toLowerCase().includes(trimmedQuery))
  const searchEntries: PaletteEntry[] = results.map((item) => ({
    id: 'search:' + item.type + ':' + item.teamId + ':' + item.id,
    group: t('dash.palette.group.search'),
    title: item.title,
    hint: t(searchTypeLabelKey(item.type)) + ' · ' + item.teamName + (item.snippet !== '' ? ' · ' + item.snippet : ''),
    run: () => goToSearchItem(item),
  }))
  const paletteEntries: PaletteEntry[] = [...filteredCommands, ...searchEntries]
  const activeEntry = paletteEntries[activeIndex]

  const onPaletteKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') { event.preventDefault(); setActiveIndex((i) => paletteEntries.length === 0 ? 0 : (i + 1) % paletteEntries.length) }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setActiveIndex((i) => paletteEntries.length === 0 ? 0 : (i - 1 + paletteEntries.length) % paletteEntries.length) }
    else if (event.key === 'Enter') { event.preventDefault(); activeEntry?.run() }
  }

  const selectTab = (next: DashboardTab, focus = false): void => {
    setTab(next)
    if (focus) {
      const index = TABS.indexOf(next)
      tabRefs.current[index]?.focus()
    }
  }
  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void => {
    let nextIndex: number | undefined
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % TABS.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + TABS.length) % TABS.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = TABS.length - 1
    if (nextIndex === undefined) return
    event.preventDefault()
    const nextTab = TABS[nextIndex]
    if (nextTab !== undefined) selectTab(nextTab, true)
  }

  const phase = teamPhase(team, lifecycle?.state)
  const phaseTone = phase === 'running' ? 'running' : phase === 'staged' ? 'info' : phase === 'paused' ? 'warn' : phase === 'halted' || phase === 'failed' ? 'danger' : phase === 'completed' ? 'success' : 'neutral'
  const counts = taskCounts(team.tasks)
  const done = counts.done
  const total = counts.total
  const pct = total > 0 ? Math.round((done / total) * 100) : 0
  const workingMembers = team.members.filter((m) => m.activity === 'working' && m.status !== 'removed').length
  const risksCount = handoff?.risks?.length ?? 0
  const attentionCount = notifications.filter((n) => n.group === 'attention').length
  const groups = groupNotifications(notifications)
  const lifecycleState = lifecycle?.state
  const pinned = lifecycle?.pinned === true
  const activeRefusal = lifecycle?.active === true
  const activeReasons = (lifecycle?.activeReasons ?? []).filter((reason): reason is string => typeof reason === 'string' && reason.trim() !== '')
  const canMutate = workspaceSessionId !== undefined && workspaceSessionId !== '' && lifecycle !== undefined && lifecycle.state !== 'purging'
  const overviewDigestLine = handoff !== undefined
    ? t('dash.overview.digestLine', {
        completed: formatNumber(handoff.counts?.completed ?? done, locale),
        open: formatNumber(handoff.open?.length ?? Math.max(0, total - done - counts.failed - counts.cancelled), locale),
        risks: formatNumber(risksCount, locale),
      })
    : t('dash.overview.digestLine', { completed: formatNumber(done, locale), open: formatNumber(Math.max(0, total - done - counts.failed - counts.cancelled), locale), risks: formatNumber(risksCount, locale) })
  const workspaceSharedCount = handoff === undefined ? undefined : ['notes', 'decisions', 'artifacts'].reduce((sum, key) => sum + (Number.isFinite(Number(handoff.counts?.[key as 'notes' | 'decisions' | 'artifacts'])) ? Number(handoff.counts?.[key as 'notes' | 'decisions' | 'artifacts']) : 0), 0)
  const sharedSessionId = (workspaceSessionId !== undefined && workspaceSessionId !== '') ? workspaceSessionId : team.captainSessionId
  const tabCounts: Record<DashboardTab, string | undefined> = { overview: undefined, members: String(team.members.length), tasks: String(total), review: risksCount > 0 ? String(risksCount) : undefined, cost: undefined, logs: undefined, workspace: workspaceSharedCount === undefined || workspaceSharedCount === 0 ? undefined : String(workspaceSharedCount), replay: undefined, reports: undefined, supervise: undefined, safety: undefined }
  const tabAlert: Record<DashboardTab, boolean> = { overview: false, members: false, tasks: false, review: risksCount > 0, cost: false, logs: false, workspace: false, replay: false, reports: false, supervise: false, safety: false }
  const nativeHintKey = nativeStatusLabelKey(nativeStatus)
  const nativeToggleDisabled = nativeStatus === 'unsupported' || nativeStatus === 'denied' || nativeStatus === 'requesting'

  return (
    <div className={css.dashboard} data-density={density} data-team-id={teamId} data-dashboard="v05">
      <header className={css.hero} data-phase={phase}>
        <div className={css.heroTop}>
          <div className={css.heroMain}>
            <span className={css.eyebrow}>{t('dash.eyebrow')} · {team.workspace}</span>
            <div className={css.titleRow}>
              <h2 className={css.title}>{team.name}</h2>
              <span className={css.pill} data-tone={phaseTone}>{t(phaseLabelKey(phase))}</span>
              {lifecycle !== undefined && lifecycle.state !== 'live' && <span className={css.pill} data-tone={lifecycleTone(lifecycle.state)}>{t(lifecycleStateKey(lifecycle.state))}</span>}
              {pinned && <span className={css.pill} data-tone="info">{t('dash.pinned')}</span>}
              {readOnly && <span className={css.pill}>{t('dash.readOnly')}</span>}
            </div>
            <div className={css.metaRow}>
              <span className={css.metaItem}><span className={css.mono}>{teamId}</span></span>
              {team.captainModel !== undefined && <span className={css.metaItem}>{team.captainModel.provider}/{team.captainModel.model}</span>}
              <span className={css.metaItem}>{t('dash.tasksDone', { done: formatNumber(done, locale), total: formatNumber(total, locale) })}</span>
              {total > 0 && <span className={css.metaItem}>{pct}%</span>}
            </div>
          </div>
          <div className={css.heroActions}>
            <button type="button" className={css.button} data-action="notifications" onClick={() => setNotifOpen(true)} aria-label={t('dash.notif.open', { count: unread.length })}>
              <span aria-hidden>🔔</span> {t('dash.notif.title')}
              {unread.length > 0 && <span className={css.badge}>{unread.length}</span>}
            </button>
            <button type="button" className={css.button} data-action="palette" onClick={() => setPaletteOpen(true)} aria-label={t('dash.palette.open')}>
              <span aria-hidden>⌘</span> {t('dash.palette.label')} <kbd className={css.kbd}>Ctrl K</kbd>
            </button>
            <button type="button" className={css.button} data-action="storage" onClick={() => setStorageOpen(true)}>{t('dash.lifecycle.storage')}</button>
            <button type="button" className={css.button} data-action="density" onClick={toggleDensity} aria-pressed={density === 'comfortable'}>
              {t('dash.density.label')}: {t(density === 'compact' ? 'dash.density.compact' : 'dash.density.comfortable')}
            </button>
            <button type="button" className={css.button} data-action="refresh" onClick={refreshAll}>{t('dash.refresh')}</button>
          </div>
        </div>
        <div className={css.kpis}>
          <div className={css.kpi}>
            <span className={css.kpiLabel}>{t('dash.overview.progress')}</span>
            <span className={css.kpiValue}>{pct}%</span>
            <div className={css.progressWrap}>
              <div className={css.progressTrack} role="progressbar" aria-label={t('dash.overview.progress')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
                <div className={css.progressBar} style={{ width: pct + '%' }} />
              </div>
            </div>
            <span className={css.kpiHint}>{t('dash.tasksDone', { done: formatNumber(done, locale), total: formatNumber(total, locale) })}</span>
          </div>
          <div className={css.kpi}>
            <span className={css.kpiLabel}>{t('dash.tab.members')}</span>
            <span className={css.kpiValue}>{formatNumber(team.members.length, locale)}</span>
            <span className={css.kpiHint}>{formatNumber(workingMembers, locale)} · {t('dash.working')}</span>
          </div>
          <div className={css.kpi}>
            <span className={css.kpiLabel}>{t('dash.needsAttention')}</span>
            <span className={css.kpiValue}>{formatNumber(attentionCount, locale)}</span>
            <span className={css.kpiHint}>{t('dash.overview.risks')} · {formatNumber(risksCount, locale)}</span>
          </div>
        </div>
      </header>

      {(notice !== undefined || actionError !== undefined) && (
        <div className={css.banner + ' ' + (actionError !== undefined ? css.bannerDanger : css.bannerInfo)} role={actionError !== undefined ? 'alert' : 'status'} data-dashboard-banner>
          <span>{actionError !== undefined ? t('dash.lifecycle.mutationFailed', { error: t(dashboardErrorKey(actionError)) }) : notice?.text}</span>
          <button type="button" className={css.button} onClick={() => { setNotice(undefined); setActionError(undefined) }}>{t('dash.dismiss')}</button>
        </div>
      )}

      <div className={css.toolsRow} data-lifecycle-actions>
        <div className={css.inlineActions}>
          {lifecycleLoading && <span className={css.muted}><span className={css.spin} aria-hidden /> {t('dash.loadingDetails')}</span>}
          {lifecycleError !== undefined && lifecycleError !== 'team_not_found' && <span className={css.muted}>{t(dashboardErrorKey(lifecycleError))}</span>}
          {lifecycleError === 'team_not_found' && <span className={css.muted}>{t('dash.lifecycle.unknownTeam')}</span>}
          {lifecycle !== undefined && <span className={css.pill} data-tone={lifecycleTone(lifecycle.state)}>{t(lifecycleStateKey(lifecycle.state))}</span>}
          {canMutate && (
            <>
              {(lifecycle.state === 'live' || lifecycle.state === 'archived') && (
                <button type="button" className={css.button} data-lifecycle-action="rename" disabled={busyAction !== undefined} onClick={() => { setActionError(undefined); setActionDialog('rename') }}>{t('dash.lifecycle.rename')}</button>
              )}
              {(lifecycle.state === 'live') && (
                <>
                  <button type="button" className={css.button} data-lifecycle-action="pin" disabled={busyAction !== undefined} onClick={() => { void applyMutation(pinned ? 'unpin' : 'pin', {}, pinned ? 'dash.lifecycle.unpinnedDone' : 'dash.lifecycle.pinnedDone') }}>{t(pinned ? 'dash.lifecycle.unpin' : 'dash.lifecycle.pin')}</button>
                  <button type="button" className={css.button} data-lifecycle-action="archive" disabled={busyAction !== undefined || activeRefusal} title={activeRefusal ? t('dash.lifecycle.activeRefusal') : undefined} aria-describedby={activeRefusal ? 'at-lifecycle-refusal' : undefined} onClick={() => { setActionError(undefined); setActionDialog('archive') }}>{t('dash.lifecycle.archive')}</button>
                  <button type="button" className={css.button} data-lifecycle-action="trash" disabled={busyAction !== undefined || activeRefusal} title={activeRefusal ? t('dash.lifecycle.activeRefusal') : undefined} aria-describedby={activeRefusal ? 'at-lifecycle-refusal' : undefined} onClick={() => { setActionError(undefined); setActionDialog('trash') }}>{t('dash.lifecycle.trash')}</button>
                </>
              )}
              {(lifecycle.state === 'archived' || lifecycle.state === 'trash') && (
                <button type="button" className={css.button} data-lifecycle-action="restore" disabled={busyAction !== undefined} onClick={() => { setActionError(undefined); setActionDialog('restore') }}>{t('dash.lifecycle.restore')}</button>
              )}
            </>
          )}
          {workspaceSessionId === undefined || workspaceSessionId === '' ? <span className={css.muted}>{t('dash.overview.lifecycle')}: {t('dash.overview.notAvailable')}</span> : null}
        </div>
        {busyAction !== undefined && <span className={css.muted} role="status">{t('dash.lifecycle.mutating')}</span>}
      </div>
      {activeRefusal && (
        <div id="at-lifecycle-refusal" className={css.refusalNote} data-lifecycle-refusal>
          <span>{t('dash.lifecycle.activeRefusal')}</span>
          {activeReasons.length > 0 && <span className={css.refusalReasons}>{activeReasons.join(' · ')}</span>}
        </div>
      )}

      <div className={css.tabsRow}>
        <div className={css.tabs} role="tablist" aria-label={t('dash.tab.label')}>
          {TABS.map((id, index) => {
            const active = tab === id
            const count = tabCounts[id]
            return (
              <button key={id} ref={(el) => { tabRefs.current[index] = el }} type="button" role="tab" id={'at-tab-' + id}
                aria-selected={active} aria-controls={'at-panel-' + id} tabIndex={active ? 0 : -1}
                className={css.tab + (active ? ' ' + css.tabActive : '')} onClick={() => setTab(id)} onKeyDown={(e) => onTabKeyDown(e, index)}>
                {t(TAB_KEYS[index] ?? 'dash.tab.overview')}
                {count !== undefined && <span className={css.tabCount + (tabAlert[id] ? ' ' + css.tabCountAlert : '')}>{count}</span>}
              </button>
            )
          })}
        </div>
      </div>

      <div role="tabpanel" id={'at-panel-' + tab} aria-labelledby={'at-tab-' + tab} tabIndex={0}>
        {tab === 'overview' && (
          <div className={css.stack} data-panel="overview">
            <div className={css.twoCol}>
              <section className={css.card} aria-label={t('dash.overview.mission')}>
                <div className={css.sectionHead}>
                  <h3 className={css.sectionTitle}>{t('dash.overview.mission')}</h3>
                  {lifecycle !== undefined && <span className={css.pill} data-tone={lifecycleTone(lifecycle.state)}>{t(lifecycleStateKey(lifecycle.state))}</span>}
                </div>
                <p className={css.mission}>{team.description !== undefined && team.description.trim() !== '' ? team.description : t('dash.overview.missionEmpty')}</p>
                <div className={css.metaRow}>
                  <span className={css.metaItem}><span className={css.muted}>{t('dash.overview.workspace')}: </span><span className={css.mono}>{team.workspace}</span></span>
                  <span className={css.metaItem}><span className={css.muted}>{t('dash.overview.captain')}: </span><span className={css.mono}>{team.captainSessionId}</span></span>
                  {team.captainModel !== undefined && <span className={css.metaItem}><span className={css.muted}>{t('dash.overview.model')}: </span><span className={css.mono}>{team.captainModel.provider}/{team.captainModel.model}</span></span>}
                  {lifecycle?.templateId !== undefined && <span className={css.metaItem}><span className={css.muted}>{t('dash.overview.template')}: </span>{lifecycle.templateId}</span>}
                  {lifecycle?.createdAt !== undefined && <span className={css.metaItem}><span className={css.muted}>{t('dash.overview.started')}: </span>{formatDateTime(lifecycle.createdAt, locale) ?? lifecycle.createdAt}</span>}
                </div>
                {'runtimeControl' in team && team.runtimeControl !== undefined && team.runtimeControl.error !== undefined && (
                  <p className={css.errorText}>{team.runtimeControl.error}</p>
                )}
              </section>
              <section className={css.card} aria-label={t('dash.overview.digest')}>
                <div className={css.sectionHead}>
                  <h3 className={css.sectionTitle}>{t('dash.overview.digest')}</h3>
                  {handoffLoading && <span className={css.muted} role="status">{t('dash.loadingDetails')}</span>}
                </div>
                <p className={css.digest}>{overviewDigestLine}</p>
                {handoffError !== undefined && handoff === undefined && <p className={css.muted}>{t('dash.overview.handoffUnavailable', { error: t(dashboardErrorKey(handoffError)) })}</p>}
                <HandoffBrief handoff={handoff} t={t} />
              </section>
            </div>
            {advanced !== undefined && (
              <details className={css.disclosure} data-disclosure="advanced">
                <summary>{t('dash.overview.advanced')}</summary>
                <div className={css.advancedBody}>
                  <p className={css.sectionSub}>{t('dash.overview.advancedHint')}</p>
                  {advanced}
                </div>
              </details>
            )}
          </div>
        )}
        {tab === 'members' && <MembersPanel team={team} t={t} locale={locale} nowMs={nowMs} onOpenMember={onOpenMember} />}
        {tab === 'tasks' && <TasksPanel team={team} t={t} locale={locale} nowMs={nowMs} />}
        {tab === 'review' && <ReviewPanel handoff={handoff} loading={handoffLoading} errorCode={handoffError} onRetry={refreshAll} t={t} locale={locale} />}
        {tab === 'cost' && <CostPanel team={team} report={report} loading={reportLoading} errorCode={reportError} onRetry={refreshAll} t={t} locale={locale} />}
        {tab === 'logs' && <LogsPanel team={team} sessionId={sharedSessionId} t={t} locale={locale} nowMs={nowMs} />}
        {tab === 'workspace' && <div data-panel="workspace"><SharedWorkspacePanel workspaceSessionId={sharedSessionId} teamId={teamId} lifecycleState={lifecycle?.state ?? 'live'} locale={locale} handoffCounts={handoff?.counts === undefined ? undefined : { notes: handoff.counts.notes ?? 0, decisions: handoff.counts.decisions ?? 0, artifacts: handoff.counts.artifacts ?? 0 }} onOpenTask={(taskId) => { setTab('tasks'); setNotice({ kind: 'success', text: t('dash.workspace.taskHint', { task: taskId }) }) }} onOpenMemberName={(name) => { const member = team.members.find((item) => item.name === name); if (member !== undefined) onOpenMember(member.id) }} /></div>}
        {tab === 'replay' && <div data-panel="replay"><ReplayPanel workspaceSessionId={sharedSessionId} teamId={teamId} lifecycleState={lifecycle?.state ?? 'live'} locale={locale} /></div>}
        {tab === 'reports' && <div data-panel="reports"><ReportsPanel workspaceSessionId={sharedSessionId} teamId={teamId} teamName={team.name} lifecycleState={lifecycle?.state ?? 'live'} teams={rows.map((row) => ({ teamId: row.team.teamId, name: row.team.name }))} locale={locale} /></div>}
        {tab === 'supervise' && <div data-panel="supervise"><SupervisionPanel workspaceSessionId={sharedSessionId} teamId={teamId} locale={locale} lifecycleState={lifecycle?.state ?? 'live'} /></div>}
        {tab === 'safety' && <div data-panel="safety"><SafetyCenter workspaceSessionId={sharedSessionId} teamId={teamId} teamName={team.name} lifecycleState={lifecycle?.state ?? 'live'} locale={locale} members={team.members} /></div>}
      </div>

      {/* Notifications drawer */}
      {notifOpen && (
        <div className={css.drawerScrim} role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) setNotifOpen(false) }}>
          <aside className={css.drawer} role="dialog" aria-modal="true" aria-label={t('dash.notif.title')} data-drawer="notifications">
            <div className={css.drawerHead}>
              <h2 className={css.drawerTitle}>{t('dash.notif.title')} {unread.length > 0 && <span className={css.badge}>{unread.length}</span>}</h2>
              <div className={css.inlineActions}>
                {unread.length > 0 && <button type="button" className={css.button} data-notif-mark-all onClick={() => markRead(unread.map((n) => n.id))}>{t('dash.notif.markAllRead')}</button>}
                <button type="button" className={css.closeButton} onClick={() => setNotifOpen(false)} aria-label={t('dash.close')}>✕</button>
              </div>
            </div>
            <div className={css.drawerBody}>
              <div className={css.nativeBox}>
                <div className={css.nativeHead}>
                  <div>
                    <div className={css.nativeTitle}>{t('dash.notif.native.title')}</div>
                    <div className={css.nativeHint}>{t('dash.notif.native.hint')}</div>
                  </div>
                  <button type="button" role="switch" aria-checked={nativeStatus === 'on'} aria-label={t('dash.notif.native.title')} data-native-toggle
                    className={css.toggle + (nativeStatus === 'on' ? ' ' + css.toggleOn : '')} disabled={nativeToggleDisabled}
                    onClick={() => {
                      const notifier = nativeNotifier()
                      if (notifier.isEnabled()) { notifier.disable(); setNativeStatus(notifier.status()) }
                      else { setNativeStatus('requesting'); void notifier.enable().then((status) => setNativeStatus(status)).catch(() => setNativeStatus('failed')) }
                    }}>
                    <span className={css.toggleKnob} />
                  </button>
                </div>
                <p className={nativeStatus === 'on' ? css.successText : css.sectionSub} data-native-status={nativeStatus}>{t(nativeHintKey)}</p>
              </div>
              {notifications.length === 0 && <p className={css.empty}>{t('dash.notif.none')}</p>}
              {groups.attention.length > 0 && (
                <section aria-label={t('dash.notif.group.attention')}>
                  <h3 className={css.notifGroupTitle}>{t('dash.notif.group.attention')} · {groups.attention.length}</h3>
                  <ul className={css.list}>
                    {groups.attention.map((item) => {
                      const isUnread = unreadIds.has(item.id)
                      return (
                        <li key={item.id} className={css.notifItem + (isUnread ? ' ' + css.notifItemUnread : '')} data-notif-kind={item.kind}>
                          <span className={css.notifDot + ' ' + css.notifDotAlert} aria-hidden />
                          <div className={css.notifMain}>
                            <div className={css.notifTitleLine}>
                              <span className={css.notifTitle}>{t(item.titleKey, item.params)}</span>
                              {isUnread && <span className={css.unreadLabel}>{t('dash.notif.unread')}</span>}
                            </div>
                            <p className={css.notifBody}>{notificationBody(item, t)}</p>
                            {item.detail !== undefined && item.detail !== '' && <p className={css.muted + ' ' + css.clamp2}>{item.detail}</p>}
                            <div className={css.notifActions}>
                              <button type="button" className={css.button} onClick={() => openNotification(item)}>{t('dash.notif.openTeam')}</button>
                              {isUnread && <button type="button" className={css.button + ' ' + css.buttonQuiet} onClick={() => markRead([item.id])}>{t('dash.notif.markAllRead')}</button>}
                            </div>
                          </div>
                          <span className={css.notifTime}>{formatRelative(item.atMs, nowMs, t, locale)}</span>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              )}
              {groups.completed.length > 0 && (
                <section aria-label={t('dash.notif.group.completed')}>
                  <h3 className={css.notifGroupTitle}>{t('dash.notif.group.completed')} · {groups.completed.length}</h3>
                  <ul className={css.list}>
                    {groups.completed.map((item) => {
                      const isUnread = unreadIds.has(item.id)
                      return (
                        <li key={item.id} className={css.notifItem + (isUnread ? ' ' + css.notifItemUnread : '')} data-notif-kind={item.kind}>
                          <span className={css.notifDot + ' ' + css.notifDotDone} aria-hidden />
                          <div className={css.notifMain}>
                            <div className={css.notifTitleLine}>
                              <span className={css.notifTitle}>{t(item.titleKey, item.params)}</span>
                              {isUnread && <span className={css.unreadLabel}>{t('dash.notif.unread')}</span>}
                            </div>
                            <p className={css.notifBody}>{notificationBody(item, t)}</p>
                            <div className={css.notifActions}>
                              <button type="button" className={css.button} onClick={() => openNotification(item)}>{t('dash.notif.openTeam')}</button>
                              {isUnread && <button type="button" className={css.button + ' ' + css.buttonQuiet} onClick={() => markRead([item.id])}>{t('dash.notif.markAllRead')}</button>}
                            </div>
                          </div>
                          <span className={css.notifTime}>{formatRelative(item.atMs, nowMs, t, locale)}</span>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              )}
            </div>
          </aside>
        </div>
      )}

      {/* Storage & retention */}
      {storageOpen && workspaceSessionId !== undefined && workspaceSessionId !== '' && (
        <StorageDialog sessionId={workspaceSessionId} t={t} locale={locale} onClose={() => setStorageOpen(false)}
          onPurge={(targetTeamId, teamName) => { setPurgeTarget({ teamId: targetTeamId, teamName }) }}
          onOpenTeam={(targetId) => { const row = rows.find((r) => r.team.teamId === targetId); if (row !== undefined) onSelectRow(row) }}
          teams={rows.map((r) => ({ key: r.key, teamId: r.team.teamId, historic: r.historic }))}
          refreshKey={storageRefresh} onChanged={refreshAll} />
      )}

      {/* Command palette */}
      {paletteOpen && (
        <div className={css.paletteScrim} role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) closePalette() }}>
          <div className={css.palette} role="dialog" aria-modal="true" aria-label={t('dash.palette.label')} data-dialog="palette">
            <div className={css.paletteInputRow}>
              <input ref={paletteInputRef} className={css.paletteInput} type="text" role="combobox" aria-expanded="true" aria-autocomplete="list"
                aria-controls="at-palette-list" aria-activedescendant={activeEntry !== undefined ? 'at-palette-opt-' + activeIndex : undefined}
                aria-label={t('dash.palette.label')} placeholder={t('dash.palette.placeholder')} value={query}
                onChange={(e) => setQuery(e.target.value)} onKeyDown={onPaletteKeyDown} />
              <kbd className={css.kbd}>Esc</kbd>
            </div>
            <div className={css.paletteList} id="at-palette-list" role="listbox" aria-label={t('dash.palette.label')}>
              {searching && <p className={css.paletteEmpty} role="status"><span className={css.spin} aria-hidden /> {t('dash.palette.searching')}</p>}
              {paletteEntries.length === 0 && !searching && (
                <p className={css.paletteEmpty}>{trimmedQuery === '' ? t('dash.palette.searchHint') : t('dash.palette.noResults')}</p>
              )}
              {paletteEntries.map((entry, index) => {
                const previous = index > 0 ? paletteEntries[index - 1] : undefined
                const showGroup = previous === undefined || previous.group !== entry.group
                return (
                  <div key={entry.id} role="presentation">
                    {showGroup && <div className={css.paletteGroup} role="presentation">{entry.group}</div>}
                    <div id={'at-palette-opt-' + index} role="option" aria-selected={index === activeIndex}
                      className={css.paletteItem + (index === activeIndex ? ' ' + css.paletteItemActive : '')}
                      onMouseEnter={() => setActiveIndex(index)} onClick={() => entry.run()}>
                      <div className={css.paletteItemMain}>
                        <div className={css.paletteItemTitle}>{entry.title}</div>
                        {entry.hint !== undefined && entry.hint !== '' && <div className={css.paletteItemHint}>{entry.hint}</div>}
                      </div>
                      {entry.id.startsWith('search:') && <span className={css.paletteType}>{entry.group}</span>}
                    </div>
                  </div>
                )
              })}
              {searchError !== undefined && <p className={css.errorText} role="alert">{t('dash.palette.searchError', { error: t(dashboardErrorKey(searchError)) })}</p>}
            </div>
            <div className={css.paletteFoot}>
              <span>{t('dash.palette.hint')}</span>
              <span>{trimmedQuery === '' ? t('dash.palette.searchHint') : searchSession === '' ? t('dash.palette.searchHint') : t('dash.palette.searchKinds')}</span>
            </div>
          </div>
        </div>
      )}

      {/* Shortcuts help */}
      {shortcutsOpen && (
        <div className={css.dialogScrim} role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) setShortcutsOpen(false) }}>
          <div className={css.dialog + ' ' + css.dialogNarrow} role="dialog" aria-modal="true" aria-labelledby="at-shortcuts-title" data-dialog="shortcuts">
            <div className={css.dialogHead}>
              <h2 id="at-shortcuts-title" className={css.dialogTitle}>{t('dash.shortcuts.title')}</h2>
              <button type="button" className={css.closeButton} onClick={() => setShortcutsOpen(false)} aria-label={t('dash.close')}>✕</button>
            </div>
            <div className={css.dialogBody}>
              <table className={css.shortcutTable}>
                <tbody>
                  <tr><td>{t('dash.shortcuts.palette')}</td></tr>
                  <tr><td>{t('dash.shortcuts.tabs')}</td></tr>
                  <tr><td>{t('dash.shortcuts.density')}</td></tr>
                  <tr><td>{t('dash.shortcuts.notifications')}</td></tr>
                  <tr><td>{t('dash.shortcuts.storage')}</td></tr>
                  <tr><td>{t('dash.shortcuts.escape')}</td></tr>
                </tbody>
              </table>
              <p className={css.sectionSub}>{t('dash.shortcuts.mac')}</p>
            </div>
            <div className={css.dialogFoot}><button type="button" className={css.button} onClick={() => setShortcutsOpen(false)}>{t('dash.close')}</button></div>
          </div>
        </div>
      )}

      {actionDialog !== undefined && (
        <LifecycleDialog kind={actionDialog} currentName={lifecycle?.name ?? team.name} t={t} busy={busyAction !== undefined} errorCode={actionError} onCancel={() => { if (busyAction === undefined) { setActionDialog(undefined); setActionError(undefined) } }} onConfirm={submitDialog} />
      )}

      {purgeTarget !== undefined && workspaceSessionId !== undefined && workspaceSessionId !== '' && (
        <PurgeDialog sessionId={workspaceSessionId} target={purgeTarget} t={t} locale={locale}
          onClose={() => { if (busyAction === undefined) setPurgeTarget(undefined) }}
          onPurged={(result) => {
            const target = purgeTarget
            setPurgeTarget(undefined)
            setNotice({ kind: 'success', text: result.alreadyPurged === true ? t('dash.lifecycle.purgeAlready') : t('dash.lifecycle.purgeDone', { name: target.teamName, bytes: formatBytes(result.bytesFreed, locale) }) })
            setStorageRefresh((x) => x + 1); refreshAll()
          }} />
      )}
    </div>
  )
}

/** Helper used by tests and the console: how many member tokens are recorded locally. */
export function teamLocalTokens(team: ActivityTeam): number {
  return team.members.reduce((sum, member) => sum + memberTokenTotals(member).total, 0)
}
