/**
 * Typed client for AgentTeams v0.5 host routes (search, lifecycle, reports, handoff, replay).
 * All routes are same-origin, authenticated by the host cookie, and answer JSON.
 * Pure module: no React/DOM imports so it is exercised directly by Node tests.
 */

export const DASHBOARD_API_BASE = '/plugins/dsh-agent-teams'

export type DashboardSearchType = 'team' | 'task' | 'message' | 'error'

export interface DashboardSearchItem {
  readonly type: DashboardSearchType
  readonly teamId: string
  readonly teamName: string
  readonly lifecycleState: string
  readonly id: string
  readonly title: string
  readonly snippet: string
  readonly score: number
  readonly matchedIn: readonly string[]
  readonly at?: string
  readonly taskId?: string
  readonly from?: string
  readonly to?: string
}

export interface DashboardSearchResponse {
  readonly ok: true
  readonly totalMatched: number
  readonly count: number
  readonly hasMore: boolean
  readonly truncated: boolean
  readonly items: readonly DashboardSearchItem[]
  readonly diagnostics?: unknown
}

export type LifecycleActionName =
  | 'rename' | 'pin' | 'unpin' | 'archive' | 'trash' | 'restore'
  | 'purge_preview' | 'purge_confirm' | 'set_retention' | 'run_retention' | 'recover_purges'

export interface DashboardPurgeRefusal {
  readonly code: string
  readonly message: string
  readonly reasons?: readonly string[]
}

export interface DashboardPurgeCounts {
  readonly files: number
  readonly bytes: number
  readonly directories: number
  readonly inboxFiles?: number
  readonly tasks?: number
  readonly members?: number
  readonly [key: string]: number | undefined
}

export interface DashboardPurgePreview {
  readonly ok: true
  readonly teamId: string
  readonly state: string
  readonly eligible: boolean
  readonly refusal?: DashboardPurgeRefusal
  readonly token?: string
  readonly expiresAt?: string
  readonly teamName?: string
  readonly counts: DashboardPurgeCounts
  readonly paths?: readonly { readonly path: string; readonly relativePath?: string; readonly kind?: string; readonly bytes?: number }[]
  readonly pathsTruncated?: boolean
  readonly pathsTotalEntries?: number
  readonly pinned?: boolean
  readonly active?: boolean
  readonly activeReasons?: readonly string[]
  readonly effects?: { readonly note?: string; readonly removesHistory?: boolean; readonly deletesData?: boolean; readonly templateKept?: boolean; readonly tombstoneKept?: boolean; readonly auditRemoved?: boolean; readonly hidingOnly?: boolean }
  readonly [key: string]: unknown
}

export interface DashboardPurgeResult {
  readonly ok: true
  readonly action: 'purge'
  readonly teamId: string
  readonly alreadyPurged?: boolean
  readonly purgedAt?: string
  readonly bytesFreed?: number
  readonly files?: number
  readonly directories?: number
  readonly reason?: string
  readonly [key: string]: unknown
}

export interface DashboardMutationResult {
  readonly ok: true
  readonly action: string
  readonly changed?: boolean
  readonly teamId?: string
  readonly team?: Record<string, unknown>
  readonly [key: string]: unknown
}

export interface DashboardRetentionCandidate {
  readonly teamId: string
  readonly name: string
  readonly trashedAt?: string
  readonly ageDays?: number
  readonly bytes: number
  readonly files?: number
  readonly directories?: number
  readonly truncated?: boolean
}

export interface DashboardRetentionSelection {
  readonly retentionDays: number | null
  readonly retentionMs?: number | null
  readonly now?: string
  readonly cutoff?: string | null
  readonly configured: boolean
  readonly candidates: readonly DashboardRetentionCandidate[]
  readonly skipped: { readonly pinned: readonly unknown[]; readonly active: readonly unknown[]; readonly notExpired: readonly unknown[] }
  readonly trashTeams?: number
  readonly totalBytes?: number
  readonly totalFiles?: number
}

export interface DashboardRetentionResponse {
  readonly ok: true
  readonly generatedAt?: string
  readonly workspace?: string
  readonly retentionDays: number | null
  readonly policy: Record<string, unknown>
  readonly selection: DashboardRetentionSelection
}

export interface DashboardStorageTeam {
  readonly teamId: string
  readonly name: string
  readonly state: string
  readonly bytes: number
  readonly files: number
  readonly directories: number
  readonly truncated?: boolean
  readonly relativePath?: string
  readonly location?: string
  readonly pinned?: boolean
  readonly active?: boolean
  readonly generation?: number
  readonly templateId?: string
  readonly archivedAt?: string
  readonly trashedAt?: string
  readonly purgeAfterAt?: string
  readonly renameable?: boolean
}

export interface DashboardStorageResponse {
  readonly ok?: true
  readonly workspace?: string
  readonly stateRoot?: string
  readonly exists?: boolean
  readonly generatedAt?: string
  readonly retention?: { readonly retentionDays: number | null; readonly configured?: boolean; readonly updatedAt?: string }
  readonly totals: {
    readonly bytes: number
    readonly files: number
    readonly directories: number
    readonly teams: number
    readonly liveTeams: number
    readonly archivedTeams: number
    readonly trashTeams: number
    readonly purgingTeams: number
    readonly pinnedTeams: number
    readonly orphans: number
    readonly truncated?: boolean
    readonly metadataBytes?: number
  }
  readonly teams: readonly DashboardStorageTeam[]
  readonly orphans: readonly { readonly kind: string; readonly relativePath: string; readonly reason?: string; readonly bytes?: number; readonly teamId?: string }[]
  readonly shared?: readonly { readonly name: string; readonly relativePath?: string; readonly bytes: number; readonly files?: number; readonly directories?: number }[]
}

export interface DashboardCostBreakdown {
  readonly requestCount: number
  readonly tokens: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number }
  readonly totalTokens: number
  readonly pricedTokens: number
  readonly unpricedTokens: number
  readonly cost: {
    readonly kind: 'rate_card_estimate'
    readonly isBilled: false
    readonly currency: 'USD'
    readonly ratesConfigured: boolean
    readonly usdExact: string | null
    readonly usdValue: number | null
    readonly complete: boolean
    readonly lowerBound: boolean
  }
}

export interface DashboardRunReport {
  readonly schema?: string
  readonly run?: { readonly id?: string; readonly name?: string; readonly branch?: string | null; readonly template?: { readonly id?: string | null; readonly name?: string; readonly version?: string | null }; readonly objective?: string }
  readonly status?: string
  readonly timeline?: { readonly generatedAtMs?: number; readonly startedAtMs?: number; readonly endedAtMs?: number; readonly durationMs?: number }
  readonly members?: { readonly counts?: Record<string, number>; readonly items?: readonly { readonly name: string; readonly role?: string; readonly model?: string; readonly provider?: string; readonly status?: string; readonly fallbackActive?: boolean; readonly hasRecordedError?: boolean }[] }
  readonly tasks?: { readonly counts?: Record<string, number> }
  readonly usage?: {
    readonly requestCount: number
    readonly estimated: DashboardCostBreakdown
    readonly actual: { readonly total: DashboardCostBreakdown; readonly host?: DashboardCostBreakdown; readonly provider?: DashboardCostBreakdown; readonly unverified?: DashboardCostBreakdown }
    readonly ratesConfigured?: boolean
    readonly costNotice?: string
    readonly caveats?: readonly { readonly code: string; readonly message: string }[]
  }
  readonly openRisks?: { readonly items?: readonly { readonly code?: string; readonly severity?: string; readonly message?: string }[] }
  readonly nextSteps?: { readonly items?: readonly { readonly action?: string; readonly message?: string }[] }
  readonly limitations?: readonly string[]
}

export interface DashboardReportResponse {
  readonly ok: true
  readonly teamId: string
  readonly lifecycleState?: string
  readonly format?: string
  readonly kind?: string
  readonly digest?: { readonly algorithm: string; readonly value: string }
  readonly generatedAtMs?: number
  readonly report?: DashboardRunReport
  readonly pdf?: { readonly producedByEngine: boolean; readonly note?: string }
}

export interface DashboardHandoffTask {
  readonly id: string
  readonly subject: string
  readonly status: string
  readonly assignee?: string
  readonly attempt?: number
  readonly verdict?: string
  readonly updatedAt?: string
  readonly blockers?: readonly string[]
  readonly ready?: boolean
  readonly excerpt?: string
}

export interface DashboardHandoff {
  readonly schema?: string
  readonly teamId?: string
  readonly teamName?: string
  readonly generatedAt?: string
  readonly lifecycleState?: string
  readonly readOnly?: boolean
  readonly done?: readonly DashboardHandoffTask[]
  readonly open?: readonly DashboardHandoffTask[]
  readonly risks?: readonly { readonly kind: string; readonly taskId?: string; readonly memberId?: string; readonly summary?: string }[]
  readonly next?: readonly { readonly action: string; readonly target?: string; readonly reason?: string; readonly blockers?: readonly string[] }[]
  readonly counts?: Record<string, number>
  readonly workspace?: { readonly available?: boolean; readonly notes?: number; readonly decisions?: number; readonly artifacts?: number; readonly workspaceRevision?: number; readonly artifactsRevision?: number }
}

export interface DashboardReplayEvent {
  readonly id: string
  readonly at: string
  readonly kind: string
  readonly action: string
  readonly summary: string
  readonly member?: string
  readonly taskId?: string
  readonly attempt?: number
  readonly data?: Record<string, unknown>
}

export interface DashboardReplayResponse {
  readonly schema?: string
  readonly teamId?: string
  readonly teamName?: string
  readonly generatedAt?: string
  readonly readOnly?: boolean
  readonly total: number
  readonly offset: number
  readonly limit: number
  readonly hasMore: boolean
  readonly events: readonly DashboardReplayEvent[]
  readonly counts?: Record<string, number>
  readonly diagnostics?: unknown
}

export interface DashboardRequestOptions {
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
}

export class DashboardApiError extends Error {
  readonly code: string
  readonly status: number
  readonly details: unknown

  constructor(code: string, status: number, message: string, details?: unknown) {
    super(message)
    this.name = 'DashboardApiError'
    this.code = code
    this.status = status
    this.details = details
  }
}

/** Convert any thrown value into the stable code consumed by localized UI error mapping. */
export function dashboardErrorCode(error: unknown): string {
  if (error instanceof DashboardApiError) return error.code
  if (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  return 'unknown'
}

export function buildDashboardUrl(path: string, query: Record<string, string | number | boolean | null | undefined> = {}): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    const text = String(value)
    if (text === '') continue
    params.set(key, text)
  }
  const qs = params.toString()
  const normalized = path.startsWith('/') ? path : '/' + path
  return qs === '' ? normalized : normalized + '?' + qs
}

function fallbackCode(status: number): string {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'team_not_found'
  if (status === 408) return 'network_error'
  if (status === 409) return 'conflict'
  if (status === 410) return 'preview_expired'
  if (status === 413) return 'too_large'
  if (status === 422) return 'invalid_request'
  if (status === 423) return 'in_use_or_locked'
  if (status === 428) return 'preview_required'
  if (status === 429) return 'rate_limited'
  if (status === 503) return 'unavailable'
  if (status >= 500) return 'internal_error'
  return 'unknown'
}

export async function requestDashboardJson<T>(
  path: string,
  options: DashboardRequestOptions & { readonly method?: 'GET' | 'POST' | 'PUT'; readonly body?: unknown } = {},
): Promise<T> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new DashboardApiError('network_error', 0, 'fetch is unavailable')
  let response: Response
  try {
    const init: RequestInit = { method: options.method ?? 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } }
    if (options.signal !== undefined) init.signal = options.signal
    if (options.body !== undefined) {
      init.body = JSON.stringify(options.body)
      init.headers = { accept: 'application/json', 'content-type': 'application/json' }
    }
    response = await fetchImpl(path, init)
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError') throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new DashboardApiError('network_error', 0, message)
  }
  let text = ''
  try {
    text = await response.text()
  } catch {
    text = ''
  }
  let payload: unknown = undefined
  if (text !== '') {
    try {
      payload = JSON.parse(text)
    } catch {
      if (response.ok) throw new DashboardApiError('unknown', response.status, 'invalid JSON response')
    }
  }
  const record = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>
  if (!response.ok || record.ok === false) {
    const code = typeof record.code === 'string' && record.code !== '' ? record.code : fallbackCode(response.status)
    const message = typeof record.error === 'string' ? record.error : (typeof record.message === 'string' ? record.message : 'Request failed')
    throw new DashboardApiError(code, response.status, message, payload)
  }
  if (payload === undefined) throw new DashboardApiError('unknown', response.status, 'empty response')
  return payload as T
}

export function searchUrl(sessionId: string, q: string, options: { readonly types?: readonly DashboardSearchType[]; readonly teamId?: string; readonly limit?: number; readonly offset?: number } = {}): string {
  return buildDashboardUrl(DASHBOARD_API_BASE + '/search', {
    sessionId, q,
    types: options.types !== undefined && options.types.length > 0 ? options.types.join(',') : undefined,
    teamId: options.teamId, limit: options.limit, offset: options.offset,
  })
}

export function searchTeams(sessionId: string, q: string, options: { readonly types?: readonly DashboardSearchType[]; readonly teamId?: string; readonly limit?: number; readonly offset?: number; readonly signal?: AbortSignal; readonly fetchImpl?: typeof fetch } = {}): Promise<DashboardSearchResponse> {
  const { signal, fetchImpl, ...query } = options
  return requestDashboardJson<DashboardSearchResponse>(searchUrl(sessionId, q, query), { signal, fetchImpl })
}

export function fetchLifecycleTeam(sessionId: string, teamId: string, opts: DashboardRequestOptions = {}): Promise<{ readonly ok: true; readonly team: Record<string, unknown> }> {
  return requestDashboardJson(buildDashboardUrl(DASHBOARD_API_BASE + '/lifecycle/team', { sessionId, teamId }), opts)
}

export function fetchStorage(sessionId: string, opts: DashboardRequestOptions = {}): Promise<DashboardStorageResponse> {
  return requestDashboardJson(buildDashboardUrl(DASHBOARD_API_BASE + '/lifecycle/storage', { sessionId }), opts)
}

export function fetchRetention(sessionId: string, options: { readonly teamId?: string; readonly signal?: AbortSignal; readonly fetchImpl?: typeof fetch } = {}): Promise<DashboardRetentionResponse> {
  const { teamId, signal, fetchImpl } = options
  return requestDashboardJson(buildDashboardUrl(DASHBOARD_API_BASE + '/lifecycle/retention', { sessionId, teamId }), { signal, fetchImpl })
}

/** Team-scoped lifecycle actions must always name their target team. */
export const TEAM_SCOPED_LIFECYCLE_ACTIONS: ReadonlySet<LifecycleActionName> = new Set<LifecycleActionName>([
  'rename', 'pin', 'unpin', 'archive', 'trash', 'restore', 'purge_preview', 'purge_confirm',
])

export function runLifecycleAction<T = DashboardMutationResult>(
  sessionId: string,
  action: LifecycleActionName,
  fields: Record<string, unknown> = {},
  opts: DashboardRequestOptions = {},
): Promise<T> {
  // Fail closed in the client: a team mutation without a target team used to
  // reach the host as team_not_found. Keep the invariant next to the request.
  if (TEAM_SCOPED_LIFECYCLE_ACTIONS.has(action) && (typeof fields.teamId !== 'string' || fields.teamId.trim() === '')) {
    return Promise.reject(new DashboardApiError('invalid_request', 400, 'Lifecycle action ' + action + ' requires a non-empty teamId'))
  }
  return requestDashboardJson<T>(DASHBOARD_API_BASE + '/lifecycle/actions', {
    ...opts, method: 'POST', body: { ...fields, sessionId, action },
  })
}

export function reportUrl(sessionId: string, teamId: string, format: 'json' | 'view' | 'markdown' | 'export' = 'json'): string {
  return buildDashboardUrl(DASHBOARD_API_BASE + '/reports/report', { sessionId, teamId, format })
}

export function fetchReport(sessionId: string, teamId: string, opts: DashboardRequestOptions = {}): Promise<DashboardReportResponse> {
  return requestDashboardJson(reportUrl(sessionId, teamId, 'json'), opts)
}

export function fetchHandoff(sessionId: string, teamId: string, opts: DashboardRequestOptions = {}): Promise<DashboardHandoff> {
  return requestDashboardJson(buildDashboardUrl(DASHBOARD_API_BASE + '/shared/handoff', { sessionId, teamId }), opts)
}

export function replayUrl(sessionId: string, teamId: string, options: { readonly kinds?: readonly string[]; readonly q?: string; readonly limit?: number; readonly offset?: number; readonly taskId?: string; readonly member?: string; readonly from?: string; readonly to?: string } = {}): string {
  return buildDashboardUrl(DASHBOARD_API_BASE + '/shared/replay', {
    sessionId, teamId,
    kinds: options.kinds !== undefined && options.kinds.length > 0 ? options.kinds.join(',') : undefined,
    q: options.q, limit: options.limit, offset: options.offset, taskId: options.taskId, member: options.member, from: options.from, to: options.to,
  })
}

export function fetchReplay(sessionId: string, teamId: string, options: { readonly kinds?: readonly string[]; readonly q?: string; readonly limit?: number; readonly offset?: number; readonly taskId?: string; readonly member?: string; readonly from?: string; readonly to?: string; readonly signal?: AbortSignal; readonly fetchImpl?: typeof fetch } = {}): Promise<DashboardReplayResponse> {
  const { signal, fetchImpl, ...query } = options
  return requestDashboardJson(replayUrl(sessionId, teamId, query), { signal, fetchImpl })
}

/** Reads a lifecycle action error code from a refusal payload when present. */
export function purgeRefusalCode(preview: { readonly refusal?: { readonly code?: string } }): string | undefined {
  const code = preview.refusal?.code
  return typeof code === 'string' && code !== '' ? code : undefined
}
