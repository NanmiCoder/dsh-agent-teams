/**
 * Pure view-model helpers for the compact AgentTeams dashboard:
 * error mapping, formatting, lifecycle phases, notification derivation and
 * report cost extraction. No React or DOM imports; unit-tested under Node.
 */

import type { ActivityMember, ActivityTask, ActivityTeam } from './activity-monitor.ts'
import type { AgentTeamsLocaleKey } from './locales.ts'
import type {
  DashboardCostBreakdown, DashboardReportResponse, DashboardRunReport, DashboardSearchType,
} from './dashboard-api.ts'

/** One console row as consumed by the dashboard model. */
export interface DashboardRow {
  readonly key: string
  readonly team: ActivityTeam
  readonly historic: boolean
}

/** Lifecycle state reported by the host for a team folder. */
export type DashboardLifecycleState = 'live' | 'archived' | 'trash' | 'purging'

export const NOTIFICATION_STORAGE_KEY = 'agent-teams:dashboard:notifications:v1'
export const DENSITY_STORAGE_KEY = 'agent-teams:dashboard:density:v1'
export const NATIVE_NOTIFICATION_STORAGE_KEY = 'agent-teams:dashboard:native:v1'

export const DASHBOARD_ERROR_CODES = [
  'unauthorized', 'forbidden', 'team_not_found', 'workspace_not_found', 'invalid_request',
  'confirmation_required', 'team_active', 'in_use_or_locked', 'conflict', 'illegal_state',
  'invalid_confirmation', 'preview_required', 'preview_expired', 'stale_preview', 'unsafe_path',
  'too_large', 'index_corrupt', 'team_state_invalid', 'purge_incomplete', 'partial_failure',
  'io_error', 'internal_error', 'storage_unavailable', 'not_in_trash', 'purge_in_progress',
  'invalid_team_id', 'invalid_name', 'invalid_retention_days', 'invalid_options',
  'report_invalid_input', 'report_limit', 'rate_limited', 'network_error', 'unavailable', 'unknown',
] as const

export type DashboardErrorCode = typeof DASHBOARD_ERROR_CODES[number]

const ERROR_CODE_SET: ReadonlySet<string> = new Set(DASHBOARD_ERROR_CODES)

/** Map any backend or transport error code to its localized dash.error.* key. */
export function dashboardErrorKey(code: string | undefined | null): AgentTeamsLocaleKey {
  const normalized = typeof code === 'string' ? code.trim().toLowerCase() : ''
  const candidate = ERROR_CODE_SET.has(normalized) ? normalized : 'unknown'
  return ('dash.error.' + candidate) as AgentTeamsLocaleKey
}

/** Map a purge preview refusal code to its localized explanation. */
export function purgeRefusalKey(code: string | undefined | null): AgentTeamsLocaleKey {
  if (code === 'team_active' || code === 'not_in_trash' || code === 'purge_in_progress') {
    return ('dash.lifecycle.purgeRefusal.' + code) as AgentTeamsLocaleKey
  }
  return 'dash.lifecycle.purgeRefusal.unknown'
}

export function normalizeLocale(locale: string | undefined | null): 'vi' | 'en' | 'zh' {
  const lower = (locale ?? 'vi').toLowerCase()
  if (lower.startsWith('zh')) return 'zh'
  if (lower.startsWith('en')) return 'en'
  return 'vi'
}

function intlLocale(locale: string | undefined | null): string {
  const normalized = normalizeLocale(locale)
  if (normalized === 'vi') return 'vi-VN'
  if (normalized === 'zh') return 'zh-CN'
  return 'en-US'
}

/** Format a non-negative count with locale-aware grouping. */
export function formatNumber(value: number | undefined | null, locale?: string | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  try {
    return new Intl.NumberFormat(intlLocale(locale)).format(value)
  } catch {
    return String(value)
  }
}

/** Human-readable byte size using locale-aware decimal mark. */
export function formatBytes(bytes: number | undefined | null, locale?: string | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1
  let formatted: string
  try {
    formatted = new Intl.NumberFormat(intlLocale(locale), { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)
  } catch {
    formatted = value.toFixed(digits)
  }
  const unitLabel = normalizeLocale(locale) === 'vi' && unit === 0 ? 'byte' : units[unit]
  return formatted + ' ' + unitLabel
}

/** Format a rate-card estimate. Returns null when no price could be computed. */
export function formatUsd(cost: { readonly usdExact?: string | null; readonly usdValue?: number | null; readonly currency?: string } | undefined | null, locale?: string | null): string | null {
  if (cost === undefined || cost === null) return null
  if (typeof cost.usdExact === 'string' && cost.usdExact !== '') {
    const exact = trimUsd(cost.usdExact)
    return '$' + exact
  }
  if (typeof cost.usdValue === 'number' && Number.isFinite(cost.usdValue)) {
    try {
      const digits = cost.usdValue !== 0 && Math.abs(cost.usdValue) < 0.01 ? 6 : 4
      return '$' + cost.usdValue.toLocaleString(intlLocale(locale), { minimumFractionDigits: 2, maximumFractionDigits: digits })
    } catch {
      return '$' + cost.usdValue.toFixed(4)
    }
  }
  return null
}

function trimUsd(exact: string): string {
  if (exact.includes('e') || exact.includes('E')) return exact
  if (!exact.includes('.')) return exact
  return exact.replace(/0{2,}$/, (zeros) => zeros.slice(0, 2))
}

/** Format an elapsed duration in compact human units. */
export function formatDuration(ms: number | undefined | null, locale?: string | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—'
  const normalized = normalizeLocale(locale)
  const units = normalized === 'vi'
    ? { s: 'giây', m: 'phút', h: 'giờ', d: 'ngày' }
    : normalized === 'zh'
      ? { s: '秒', m: '分钟', h: '小时', d: '天' }
      : { s: 's', m: 'min', h: 'h', d: 'd' }
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return (normalized === 'en' ? seconds + ' ' + units.s : seconds + ' ' + units.s)
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return minutes + ' ' + units.m
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return hours + ' ' + units.h + ' ' + (minutes % 60) + ' ' + units.m
  return Math.round(hours / 24) + ' ' + units.d
}

/** Format an epoch-ms or ISO timestamp as a locale-aware date/time. */
export function formatDateTime(value: number | string | undefined | null, locale?: string | null): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const date = typeof value === 'number' ? new Date(value) : new Date(value)
  if (Number.isNaN(date.getTime())) return undefined
  try {
    return new Intl.DateTimeFormat(intlLocale(locale), { dateStyle: 'short', timeStyle: 'short' }).format(date)
  } catch {
    return date.toISOString()
  }
}

/** Format relative elapsed time for "updated … ago" labels. */
export function formatRelative(atMs: number | undefined | null, nowMs: number, t: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string, locale?: string | null): string {
  if (typeof atMs !== 'number' || !Number.isFinite(atMs)) return '—'
  const diff = Math.max(0, nowMs - atMs)
  if (diff < 60_000) return t('dash.justNow')
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 60) return t('dash.updated', { time: minutes + (normalizeLocale(locale) === 'en' ? 'm' : '′') })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('dash.updated', { time: hours + 'h' })
  return t('dash.updated', { time: Math.floor(hours / 24) + 'd' })
}

export type DashboardPhase = 'running' | 'staged' | 'paused' | 'halted' | 'completed' | 'failed' | 'archived' | 'trash'

export function phaseLabelKey(phase: DashboardPhase): AgentTeamsLocaleKey {
  return ('dash.phase.' + phase) as AgentTeamsLocaleKey
}

export function lifecycleLabelKey(state: string | undefined): AgentTeamsLocaleKey {
  if (state === 'archived' || state === 'trash' || state === 'purging') return ('dash.lifecycle.state.' + state) as AgentTeamsLocaleKey
  return 'dash.lifecycle.state.live'
}

/** Derive the prominent status pill for a team card or overview header. */
export function teamPhase(team: ActivityTeam, lifecycleState?: string): DashboardPhase {
  if (lifecycleState === 'purging' || lifecycleState === 'trash') return 'trash'
  if (lifecycleState === 'archived') return 'archived'
  if (team.halted === true) return 'halted'
  const control = team.runtimeControl?.status
  if (control === 'paused' || control === 'pausing' || control === 'resuming' || control === 'partial') return 'paused'
  if (team.phase === 'staged' || team.planReviewState === 'awaiting_review' || team.planReviewState === 'awaiting_feedback') return 'staged'
  const tasks = team.tasks
  if (tasks.length > 0 && tasks.every(isTerminalTask)) {
    const failed = tasks.filter((task) => task.state === 'failed').length
    if (failed === 0) return 'completed'
    const anyCompleted = tasks.some((task) => task.state === 'completed')
    return anyCompleted || failed < tasks.length ? 'failed' : 'failed'
  }
  return 'running'
}

function isTerminalTask(task: ActivityTask): boolean {
  return task.state === 'completed' || task.state === 'failed' || task.state === 'cancelled'
}

export function taskCounts(tasks: readonly ActivityTask[]): { readonly total: number; readonly done: number; readonly active: number; readonly blocked: number; readonly failed: number; readonly cancelled: number; readonly open: number } {
  let done = 0, active = 0, blocked = 0, failed = 0, cancelled = 0, open = 0
  for (const task of tasks) {
    if (task.state === 'completed') done += 1
    else if (task.state === 'running' || task.state === 'claimed') active += 1
    else if (task.state === 'blocked') blocked += 1
    else if (task.state === 'failed') failed += 1
    else if (task.state === 'cancelled') cancelled += 1
    else open += 1
  }
  return { total: tasks.length, done, active, blocked, failed, cancelled, open }
}

const TASK_STATE_KEYS: ReadonlySet<string> = new Set(['blocked', 'open', 'claimed', 'running', 'completed', 'failed', 'cancelled', 'pending', 'in_progress', 'paused', 'halted', 'ready'])
const VERDICT_KEYS: ReadonlySet<string> = new Set(['pass', 'needs_revision', 'reject'])
const REPLAY_KIND_KEYS: ReadonlySet<string> = new Set(['task', 'attempt', 'decision', 'lifecycle', 'message', 'trace', 'error'])
const ORPHAN_KIND_KEYS: ReadonlySet<string> = new Set(['orphan_directory', 'orphan_file', 'unsafe_symlink', 'unreferenced_purge_residue', 'dangling_record'])

export function taskStateLabelKey(state: string): AgentTeamsLocaleKey {
  return ('dash.state.' + (TASK_STATE_KEYS.has(state) ? state : 'open')) as AgentTeamsLocaleKey
}

/** Localized task state for read-only summaries; unknown backend states remain visible verbatim. */
export function taskStateText(state: string, t: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string): string {
  return TASK_STATE_KEYS.has(state) ? t(taskStateLabelKey(state)) : state
}

/** Localized review verdicts (pass / needs revision / rejected); unknown values stay verbatim. */
export function verdictText(verdict: string, t: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string): string {
  return VERDICT_KEYS.has(verdict) ? t(('dash.verdict.' + verdict) as AgentTeamsLocaleKey) : verdict
}

/** Localized replay event kind pills; unknown future kinds stay verbatim. */
export function replayKindText(kind: string, t: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string): string {
  return REPLAY_KIND_KEYS.has(kind) ? t(('dash.logs.kind.' + kind) as AgentTeamsLocaleKey) : kind
}

/** Localized storage orphan kind pills; accept snake_case host kinds and legacy dashed aliases. */
export function orphanKindText(kind: string, t: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string): string {
  const normalized = kind.replace(/-/g, '_')
  return ORPHAN_KIND_KEYS.has(normalized) ? t(('dash.lifecycle.orphanKind.' + normalized) as AgentTeamsLocaleKey) : kind
}

export function searchTypeLabelKey(type: DashboardSearchType | string): AgentTeamsLocaleKey {
  if (type === 'team' || type === 'task' || type === 'message' || type === 'error') return ('dash.palette.type.' + type) as AgentTeamsLocaleKey
  return 'dash.palette.type.message'
}

export function taskStatusText(task: ActivityTask): string {
  return task.verdict !== undefined && task.verdict !== '' ? (task.verdictStale !== undefined ? task.status + ' · ' + task.verdict + ' (' + task.verdictStale + ')' : task.status + ' · ' + task.verdict) : task.status
}

export interface MemberTokenTotals {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly total: number
  readonly hasTelemetry: boolean
}

/** Sum recorded token telemetry for a member. Missing telemetry is reported as absent, never zero-priced. */
export function memberTokenTotals(member: ActivityMember): MemberTokenTotals {
  const usage = member.telemetry?.tokenUsage
  if (usage === undefined || usage === null) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, hasTelemetry: false }
  const input = num(usage.uncachedInputTokens)
  const output = num(usage.outputTokens)
  const cacheRead = num(usage.cacheReadTokens)
  const cacheWrite = num(usage.cacheWriteTokens)
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite, hasTelemetry: true }
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

export interface CostView {
  readonly requestCount: number
  readonly ratesConfigured: boolean
  readonly estimated: DashboardCostBreakdown
  readonly actual?: { readonly total: DashboardCostBreakdown; readonly host?: DashboardCostBreakdown; readonly provider?: DashboardCostBreakdown; readonly unverified?: DashboardCostBreakdown }
  readonly caveats: readonly { readonly code: string; readonly message: string }[]
  readonly costNotice?: string
}

/** Extract the report's usage section defensively; undefined when the host omitted it. */
export function reportCostView(response: DashboardReportResponse | undefined | null): CostView | undefined {
  const report: DashboardRunReport | undefined = response?.report
  const usage = report?.usage
  if (usage === undefined || usage === null || typeof usage !== 'object') return undefined
  if (usage.estimated === undefined || usage.estimated === null) return undefined
  return {
    requestCount: num(usage.requestCount),
    ratesConfigured: usage.ratesConfigured === true || usage.estimated.cost?.ratesConfigured === true,
    estimated: usage.estimated,
    actual: usage.actual,
    caveats: Array.isArray(usage.caveats) ? usage.caveats : [],
    costNotice: typeof usage.costNotice === 'string' ? usage.costNotice : undefined,
  }
}

/** True when any bucket has a concrete USD estimate to show. */
export function breakdownHasCost(breakdown: DashboardCostBreakdown | undefined | null): boolean {
  return breakdown !== undefined && breakdown !== null && formatUsd(breakdown.cost) !== null
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

export type NotificationGroup = 'attention' | 'completed'
export type NotificationKind = 'teamHalted' | 'teamPaused' | 'memberError' | 'taskFailed' | 'reviewChanges' | 'approval' | 'completed'

export interface DashboardNotification {
  readonly id: string
  readonly group: NotificationGroup
  readonly kind: NotificationKind
  readonly rowKey: string
  readonly teamId: string
  readonly teamName: string
  readonly workspace: string
  readonly titleKey: AgentTeamsLocaleKey
  readonly bodyKey: AgentTeamsLocaleKey
  readonly params: Readonly<Record<string, unknown>>
  readonly detail?: string
  readonly atMs: number
}

export interface CompletionRecord {
  readonly id: string
  readonly rowKey: string
  readonly teamId: string
  readonly teamName: string
  readonly workspace: string
  readonly atMs: number
  readonly tasks: number
  readonly total: number
  readonly failed: number
  readonly failedSubjects: readonly string[]
  readonly signature: string
}

export interface NotificationState {
  readonly version: 1
  readonly known: Readonly<Record<string, number>>
  readonly read: Readonly<Record<string, true>>
  readonly completions: readonly CompletionRecord[]
  readonly signatures: Readonly<Record<string, string>>
}

export function emptyNotificationState(): NotificationState {
  return { version: 1, known: {}, read: {}, completions: [], signatures: {} }
}

/** Parse a persisted notification state, returning undefined on corruption. */
export function parseNotificationState(raw: string | null | undefined): NotificationState | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined
  try {
    const value = JSON.parse(raw) as Partial<NotificationState> | null
    if (value === null || typeof value !== 'object' || value.version !== 1) return undefined
    const known: Record<string, number> = {}
    if (value.known !== null && typeof value.known === 'object') {
      for (const [key, at] of Object.entries(value.known)) if (typeof at === 'number' && Number.isFinite(at)) known[key] = at
    }
    const read: Record<string, true> = {}
    if (value.read !== null && typeof value.read === 'object') {
      for (const [key, at] of Object.entries(value.read)) if (at === true) read[key] = true
    }
    const signatures: Record<string, string> = {}
    if (value.signatures !== null && typeof value.signatures === 'object') {
      for (const [key, sig] of Object.entries(value.signatures)) if (typeof sig === 'string') signatures[key] = sig
    }
    const completions: CompletionRecord[] = []
    if (Array.isArray(value.completions)) {
      for (const item of value.completions) {
        if (item === null || typeof item !== 'object') continue
        const record = item as Partial<CompletionRecord>
        if (typeof record.id !== 'string' || typeof record.rowKey !== 'string' || typeof record.teamName !== 'string') continue
        completions.push({
          id: record.id, rowKey: record.rowKey, teamId: typeof record.teamId === 'string' ? record.teamId : '',
          teamName: record.teamName, workspace: typeof record.workspace === 'string' ? record.workspace : '',
          atMs: typeof record.atMs === 'number' && Number.isFinite(record.atMs) ? record.atMs : 0,
          tasks: typeof record.tasks === 'number' ? record.tasks : 0, total: typeof record.total === 'number' ? record.total : record.tasks ?? 0,
          failed: typeof record.failed === 'number' ? record.failed : 0,
          failedSubjects: Array.isArray(record.failedSubjects) ? record.failedSubjects.filter((s): s is string => typeof s === 'string') : [],
          signature: typeof record.signature === 'string' ? record.signature : '',
        })
      }
    }
    return { version: 1, known, read, completions, signatures }
  } catch {
    return undefined
  }
}

/** Derive every currently actionable notification for a row. */
export function activeNotificationsForRow(row: DashboardRow, lifecycleState: string | undefined, nowMs: number): readonly DashboardNotification[] {
  const { team } = row
  if (lifecycleState === 'trash' || lifecycleState === 'purging' || lifecycleState === 'archived') return []
  const out: DashboardNotification[] = []
  const base = { rowKey: row.key, teamId: team.teamId, teamName: team.name, workspace: team.workspace }
  if (team.halted === true) {
    out.push({ ...base, id: row.key + '|teamHalted', group: 'attention', kind: 'teamHalted', titleKey: 'dash.notif.teamHalted', bodyKey: 'dash.notif.teamHaltedBody', params: { team: team.name }, atMs: nowMs })
  }
  const control = team.runtimeControl
  if (control !== undefined && (control.status === 'paused' || control.status === 'partial')) {
    out.push({ ...base, id: row.key + '|teamPaused', group: 'attention', kind: 'teamPaused', titleKey: 'dash.notif.teamPaused', bodyKey: 'dash.notif.teamPausedBody', params: { team: team.name }, atMs: typeof control.pausedAt === 'number' ? control.pausedAt : nowMs })
  }
  for (const member of team.members) {
    const runtimeError = control?.memberErrors?.[member.name]
    const error = member.spawnError ?? member.lastError ?? (typeof runtimeError === 'string' ? runtimeError : undefined)
    if (error === undefined || error === '') continue
    out.push({ ...base, id: row.key + '|memberError|' + member.id, group: 'attention', kind: 'memberError', titleKey: 'dash.notif.memberError', bodyKey: 'dash.notif.memberErrorBody', params: { member: member.name, team: team.name }, detail: error, atMs: nowMs })
  }
  for (const task of team.tasks) {
    if (task.state === 'failed') {
      out.push({ ...base, id: row.key + '|taskFailed|' + task.id, group: 'attention', kind: 'taskFailed', titleKey: 'dash.notif.taskFailed', bodyKey: 'dash.notif.taskFailedBody', params: { task: task.subject, team: team.name }, detail: task.assignee, atMs: typeof task.updatedAt === 'number' ? task.updatedAt : nowMs })
    }
    if ((task.verdict === 'needs_revision' || task.verdict === 'reject') && task.state !== 'cancelled') {
      out.push({ ...base, id: row.key + '|reviewChanges|' + task.id, group: 'attention', kind: 'reviewChanges', titleKey: 'dash.notif.reviewChanges', bodyKey: 'dash.notif.reviewChangesBody', params: { task: task.subject, team: team.name }, atMs: typeof task.updatedAt === 'number' ? task.updatedAt : nowMs })
    }
  }
  if (team.phase === 'staged' || team.planReviewState === 'awaiting_review' || team.planReviewState === 'awaiting_feedback') {
    out.push({ ...base, id: row.key + '|approval|' + String(team.planReviewState ?? 'staged'), group: 'attention', kind: 'approval', titleKey: 'dash.notif.approval', bodyKey: 'dash.notif.approvalBody', params: { team: team.name }, atMs: nowMs })
  }
  out.sort((a, b) => b.atMs - a.atMs)
  return out
}

interface CompletionCandidate {
  readonly signature: string
  readonly row: DashboardRow
  readonly tasks: number
  readonly total: number
  readonly failed: number
  readonly failedSubjects: readonly string[]
}

function completionCandidate(row: DashboardRow): CompletionCandidate | undefined {
  const { team } = row
  if (row.historic) return undefined
  if (team.phase !== 'running' || team.halted === true) return undefined
  if (team.planReviewState === 'awaiting_review' || team.planReviewState === 'awaiting_feedback') return undefined
  const control = team.runtimeControl?.status
  if (control === 'paused' || control === 'pausing' || control === 'partial') return undefined
  const tasks = team.tasks
  if (tasks.length === 0 || !tasks.every(isTerminalTask)) return undefined
  const completed = tasks.filter((task) => task.state === 'completed').length
  const failedTasks = tasks.filter((task) => task.state === 'failed')
  const cancelled = tasks.filter((task) => task.state === 'cancelled').length
  if (completed === 0 && failedTasks.length === 0) return undefined
  const latest = tasks.reduce((max, task) => Math.max(max, typeof task.updatedAt === 'number' ? task.updatedAt : 0), 0)
  const signature = [tasks.length, completed, failedTasks.length, cancelled, latest].join(':')
  return { signature, row, tasks: completed, total: tasks.length, failed: failedTasks.length, failedSubjects: failedTasks.map((task) => task.subject) }
}

export interface NotificationReconcileResult {
  readonly state: NotificationState
  /** Currently active + persisted completion notifications, newest first. */
  readonly notifications: readonly DashboardNotification[]
  /** Signals first observed in this reconcile (empty on the baseline observation). */
  readonly fresh: readonly DashboardNotification[]
}

/**
 * Reconcile derived signals with the persisted notification ledger.
 * First observation establishes a baseline: existing problems are shown in the
 * panel but never pushed to the OS. Later observations surface only new ids or
 * a changed completion signature as fresh notifications.
 */
export function reconcileNotifications(
  previous: NotificationState | undefined,
  rows: readonly DashboardRow[],
  lifecycleByKey: Readonly<Record<string, string>> = {},
  nowMs: number = Date.now(),
  options: { readonly persistRead?: boolean } = {},
): NotificationReconcileResult {
  const baseline = previous === undefined
  const prev = previous ?? emptyNotificationState()
  const active: DashboardNotification[] = []
  for (const row of rows) {
    const lifecycleState = lifecycleByKey[row.key] ?? (row.historic ? 'archived' : undefined)
    active.push(...activeNotificationsForRow(row, lifecycleState, nowMs))
  }
  const fresh: DashboardNotification[] = []
  const known: Record<string, number> = {}
  for (const item of active) {
    known[item.id] = prev.known[item.id] ?? nowMs
    if (!baseline && prev.known[item.id] === undefined) fresh.push(item)
  }
  // Prune ledger entries that no longer describe live state (resolved problems clear).
  const read: Record<string, true> = {}
  for (const item of active) if (prev.read[item.id] === true) read[item.id] = true

  const candidates: CompletionCandidate[] = []
  for (const row of rows) {
    const candidate = completionCandidate(row)
    if (candidate !== undefined) candidates.push(candidate)
  }
  const signatures: Record<string, string> = {}
  const completions: CompletionRecord[] = prev.completions.filter((record) => rows.some((row) => row.key === record.rowKey))
  const seenCompletionIds = new Set(completions.map((record) => record.id))
  for (const candidate of candidates) {
    const { row, signature } = candidate
    const before = prev.signatures[row.key]
    signatures[row.key] = signature
    const id = row.key + '|completed|' + signature
    if (before === signature) continue
    if (!seenCompletionIds.has(id)) {
      const record: CompletionRecord = { id, rowKey: row.key, teamId: row.team.teamId, teamName: row.team.name, workspace: row.team.workspace, atMs: nowMs, tasks: candidate.tasks, total: candidate.total, failed: candidate.failed, failedSubjects: candidate.failedSubjects, signature }
      completions.push(record); seenCompletionIds.add(id)
      // Baseline digests stay in the panel only; first completion after the
      // baseline and every re-completion after resumed work notify natively.
      if (!baseline) fresh.push(completionNotification(record))
    }
  }
  const trimmed = completions.slice(-40)
  for (const record of trimmed) if (prev.read[record.id] === true) read[record.id] = true
  const notifications: DashboardNotification[] = [...active, ...trimmed.map(completionNotification)].sort((a, b) => b.atMs - a.atMs)
  return { state: { version: 1, known, read, completions: trimmed, signatures }, notifications, fresh }
}

function completionNotification(record: CompletionRecord): DashboardNotification {
  return {
    id: record.id, group: 'completed', kind: 'completed', rowKey: record.rowKey, teamId: record.teamId, teamName: record.teamName, workspace: record.workspace,
    titleKey: 'dash.notif.completed', bodyKey: 'dash.notif.completedDigest',
    // Keys match dash.notif.completedDigest ({completed}/{failed}/{open}); native and in-app
    // notifications share these params, so unresolved placeholders would leak to both.
    params: {
      team: record.teamName,
      completed: record.tasks,
      total: record.total,
      failed: record.failed,
      open: Math.max(0, record.total - record.tasks - record.failed),
      failedTasks: record.failedSubjects.join(', '),
    },
    atMs: record.atMs,
  }
}

/** Build the short localized completion digest line for a notification. */
export function notificationBody(notification: DashboardNotification, t: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string): string {
  return t(notification.bodyKey, notification.params)
}

export function markNotificationsRead(state: NotificationState, ids: Iterable<string>): NotificationState {
  const read: Record<string, true> = { ...state.read }
  for (const id of ids) read[id] = true
  return { ...state, read }
}

export function unreadNotifications(state: NotificationState, notifications: readonly DashboardNotification[]): readonly DashboardNotification[] {
  return notifications.filter((item) => state.read[item.id] !== true)
}

export function groupNotifications(notifications: readonly DashboardNotification[]): { readonly attention: readonly DashboardNotification[]; readonly completed: readonly DashboardNotification[] } {
  return {
    attention: notifications.filter((item) => item.group === 'attention'),
    completed: notifications.filter((item) => item.group === 'completed'),
  }
}
