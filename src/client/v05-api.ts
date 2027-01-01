
/** Compare two recorded runs as JSON, a server view, markdown or an export bundle. */
export function fetchReportComparisonRender(sessionId: string, baselineTeamId: string, candidateTeamId: string, format: ReportFormat, options: { readonly baselineLabel?: string; readonly candidateLabel?: string; readonly asOf?: number; readonly signal?: AbortSignal; readonly fetchImpl?: V05Fetch } = {}): Promise<ReportRenderEnvelope> {
  const { signal, fetchImpl, ...rest } = options
  return requestDashboardJson<ReportRenderEnvelope>(reportCompareUrl(sessionId, baselineTeamId, candidateTeamId, rest) + '&format=' + encodeURIComponent(format), { signal, fetchImpl })
}
/** Workspace or cohort scorecards as JSON, a server view, markdown or an export bundle. */
export function fetchScorecardsRender(sessionId: string, format: ReportFormat, options: { readonly teamIds?: readonly string[]; readonly minSamples?: number; readonly asOf?: number; readonly signal?: AbortSignal; readonly fetchImpl?: V05Fetch } = {}): Promise<ReportRenderEnvelope> {
  const { signal, fetchImpl, ...rest } = options
  return requestDashboardJson<ReportRenderEnvelope>(scorecardsUrl(sessionId, rest) + '&format=' + encodeURIComponent(format), { signal, fetchImpl })
}
/**
 * Typed client for AgentTeams v0.5.0 shared workspace, replay exports, template v2,
 * reports, compare and scorecards. Same-origin authenticated host routes; pure module.
 */
import { DASHBOARD_API_BASE, DashboardApiError, buildDashboardUrl, requestDashboardJson, type DashboardRequestOptions } from './dashboard-api.ts'

export type V05Fetch = typeof fetch

function qs(path: string, query: Record<string, string | number | boolean | undefined>): string {
  return buildDashboardUrl(DASHBOARD_API_BASE + path, query)
}

// ---------------------------------------------------------------------------
// Shared workspace: notes, decisions, artifacts and handoff
// ---------------------------------------------------------------------------
export type SharedItemType = 'note' | 'decision'
export type SharedDecisionStatus = 'proposed' | 'accepted' | 'rejected' | 'superseded'
export interface SharedWorkspaceItem {
  readonly type: SharedItemType
  readonly id: string
  readonly title: string
  readonly body: string
  readonly snippet: string
  readonly revision: number
  readonly author: string
  readonly tags?: readonly string[]
  readonly status?: SharedDecisionStatus
  readonly taskId?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly redacted: boolean
  readonly decidedBy?: string
  readonly supersedes?: string
  readonly supersededBy?: string
}
export interface SharedWorkspaceResult {
  readonly schema: 'agent-teams-workspace-search'
  readonly version: 1
  readonly teamId: string
  readonly lifecycleState: string
  readonly readOnly: boolean
  readonly query: { readonly type?: string; readonly q?: string; readonly tag?: string; readonly taskId?: string; readonly author?: string; readonly status?: SharedDecisionStatus }
  readonly total: number
  readonly limit: number
  readonly offset: number
  readonly counts: { readonly notes: number; readonly decisions: number }
  readonly items: readonly SharedWorkspaceItem[]
}
export interface SharedWorkspaceQuery {
  readonly type?: 'all' | SharedItemType
  readonly q?: string
  readonly tag?: string
  readonly taskId?: string
  readonly author?: string
  readonly status?: SharedDecisionStatus
  readonly limit?: number
  readonly offset?: number
  readonly signal?: AbortSignal
  readonly fetchImpl?: V05Fetch
}
export type SharedArtifactKind = 'doc' | 'diff' | 'report' | 'image' | 'commit'
export interface SharedArtifactDownloadMeta {
  readonly fileName: string
  readonly mediaType: string
  readonly size: number
  readonly sha256: string
  readonly disposition: 'attachment'
  readonly nosniff: true
  readonly contentSecurityPolicy: string
}
export interface SharedArtifactCommit { readonly sha?: string; readonly message?: string; readonly repo?: string; readonly [key: string]: unknown }
export interface SharedArtifactSummary {
  readonly id: string
  readonly kind: SharedArtifactKind
  readonly title: string
  readonly description?: string
  readonly mediaType: string
  readonly size: number
  readonly sha256: string
  readonly fileName: string
  readonly author: string
  readonly taskId?: string
  readonly member?: string
  readonly createdAt: number
  readonly redacted: boolean
  readonly redactions: number
  readonly hasBlob: boolean
  readonly commit?: SharedArtifactCommit
  readonly download: SharedArtifactDownloadMeta
}
export type SharedArtifactPreview =
  | { readonly type: 'text'; readonly mediaType: string; readonly text: string; readonly truncated: boolean; readonly totalChars: number }
  | { readonly type: 'image'; readonly mediaType: string; readonly dataUrl: string; readonly truncated: false; readonly bytes: number }
  | { readonly type: 'image'; readonly mediaType: string; readonly omitted: true; readonly reason: string; readonly bytes: number }
  | { readonly type: 'none'; readonly mediaType: string; readonly reason: string; readonly bytes: number }
export interface SharedArtifactView extends SharedArtifactSummary { readonly preview: SharedArtifactPreview }
export interface SharedArtifactListResult {
  readonly schema: 'agent-teams-artifact-list'
  readonly version: 1
  readonly teamId: string
  readonly lifecycleState: string
  readonly readOnly: boolean
  readonly total: number
  readonly limit: number
  readonly offset: number
  readonly items: readonly SharedArtifactSummary[]
}
export interface SharedArtifactQuery {
  readonly kind?: SharedArtifactKind
  readonly taskId?: string
  readonly member?: string
  readonly q?: string
  readonly limit?: number
  readonly offset?: number
  readonly signal?: AbortSignal
  readonly fetchImpl?: V05Fetch
}
export type SharedActionName = 'note_add' | 'note_edit' | 'decision_add' | 'decision_edit' | 'artifact_add'
export interface SharedMutationResult { readonly teamId: string; readonly lifecycleState?: string; readonly workspaceRevision?: number; readonly artifactsRevision?: number; readonly note?: Record<string, unknown>; readonly decision?: Record<string, unknown>; readonly artifact?: SharedArtifactSummary; readonly duplicate?: boolean; readonly [key: string]: unknown }

export function sharedWorkspaceUrl(sessionId: string, teamId: string, query: SharedWorkspaceQuery = {}): string {
  const { fetchImpl: _f, signal: _s, ...rest } = query
  return qs('/shared/workspace', { sessionId, teamId, ...rest })
}
export function fetchSharedWorkspace(sessionId: string, teamId: string, query: SharedWorkspaceQuery = {}): Promise<SharedWorkspaceResult> {
  const { fetchImpl, signal } = query
  return requestDashboardJson<SharedWorkspaceResult>(sharedWorkspaceUrl(sessionId, teamId, query), { fetchImpl, signal })
}
export function sharedArtifactsUrl(sessionId: string, teamId: string, query: SharedArtifactQuery = {}): string {
  const { fetchImpl: _f, signal: _s, ...rest } = query
  return qs('/shared/artifacts', { sessionId, teamId, ...rest })
}
export function fetchSharedArtifacts(sessionId: string, teamId: string, query: SharedArtifactQuery = {}): Promise<SharedArtifactListResult> {
  const { fetchImpl, signal } = query
  return requestDashboardJson<SharedArtifactListResult>(sharedArtifactsUrl(sessionId, teamId, query), { fetchImpl, signal })
}
export function sharedArtifactUrl(sessionId: string, teamId: string, artifactId: string, download = false): string {
  return qs('/shared/artifact', { sessionId, teamId, artifactId, download: download ? 1 : undefined })
}
export function fetchSharedArtifact(sessionId: string, teamId: string, artifactId: string, opts: DashboardRequestOptions = {}): Promise<SharedArtifactView> {
  return requestDashboardJson<SharedArtifactView>(sharedArtifactUrl(sessionId, teamId, artifactId), opts)
}
/** Raw verified artifact bytes as a same-origin attachment. Caller creates and revokes an object URL. */
export async function fetchSharedArtifactDownload(sessionId: string, teamId: string, artifactId: string, fetchImpl: V05Fetch = fetch): Promise<{ readonly blob: Blob; readonly fileName: string; readonly contentType: string }> {
  const response = await fetchImpl(sharedArtifactUrl(sessionId, teamId, artifactId, true), { method: 'GET', credentials: 'same-origin', cache: 'no-store' })
  if (!response.ok) {
    let code = 'download_failed'
    try { const body = await response.json() as { code?: string }; if (typeof body.code === 'string') code = body.code } catch { /* opaque body */ }
    throw new DashboardApiError(code, response.status, 'Artifact download failed')
  }
  const disposition = response.headers.get('content-disposition') ?? ''
  const match = /filename="([^"]+)"/.exec(disposition)
  const fileName = match?.[1] !== undefined && !/[\/\\]|\.\./.test(match[1]) ? match[1] : 'artifact.bin'
  return { blob: await response.blob(), fileName, contentType: response.headers.get('content-type') ?? 'application/octet-stream' }
}
const SHARED_ACTIONS: ReadonlySet<SharedActionName> = new Set(['note_add', 'note_edit', 'decision_add', 'decision_edit', 'artifact_add'])
export function runSharedAction<T = SharedMutationResult>(sessionId: string, teamId: string, action: SharedActionName, fields: Record<string, unknown> = {}, opts: DashboardRequestOptions = {}): Promise<T> {
  if (!SHARED_ACTIONS.has(action) || typeof teamId !== 'string' || teamId.trim() === '') return Promise.reject(new DashboardApiError('invalid_request', 400, 'A valid shared action and teamId are required'))
  return requestDashboardJson<T>(DASHBOARD_API_BASE + '/shared/actions', { ...opts, method: 'POST', body: { ...fields, sessionId, teamId, action } })
}

// ---------------------------------------------------------------------------
// Replay paging and bounded exports
// ---------------------------------------------------------------------------
export type ReplayKind = 'task' | 'attempt' | 'decision' | 'lifecycle' | 'message' | 'trace'
export interface ReplayEventV05 {
  readonly id: string
  readonly at: number
  readonly kind: ReplayKind
  readonly action: string
  readonly summary: string
  readonly member?: string
  readonly taskId?: string
  readonly attempt?: number
  readonly data: Record<string, unknown>
}
export interface ReplayResultV05 {
  readonly schema: 'agent-teams-replay'
  readonly version: 1
  readonly teamId: string
  readonly teamName: string
  readonly lifecycleState: string
  readonly readOnly: boolean
  readonly generatedAt: number
  readonly filters: { readonly kinds: readonly ReplayKind[] | null; readonly from: number | null; readonly to: number | null; readonly taskId: string | null; readonly member: string | null; readonly q: string | null }
  readonly total: number
  readonly offset: number
  readonly limit: number
  readonly hasMore: boolean
  readonly events: readonly ReplayEventV05[]
  readonly counts: Readonly<Record<string, number>>
  readonly diagnostics: { readonly trace?: { readonly available?: boolean; readonly truncated?: boolean; readonly [key: string]: unknown }; readonly messages?: Record<string, unknown>; readonly workspace?: Record<string, unknown>; readonly lifecycleAudit?: Record<string, unknown>; readonly warnings?: readonly string[]; readonly [key: string]: unknown }
}
export interface ReplayQueryV05 {
  readonly kinds?: readonly ReplayKind[]
  readonly q?: string
  readonly from?: number
  readonly to?: number
  readonly taskId?: string
  readonly member?: string
  readonly limit?: number
  readonly offset?: number
  readonly signal?: AbortSignal
  readonly fetchImpl?: V05Fetch
}
export type ReplayExportFormat = 'json' | 'jsonl' | 'markdown'
export interface TextDownload { readonly text: string; readonly fileName: string; readonly contentType: string; readonly events?: number; readonly truncated?: boolean }
function parseAttachmentName(disposition: string, fallback: string): string {
  const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition)
  if (star?.[1] !== undefined) { try { const decoded = decodeURIComponent(star[1]); if (decoded !== '' && !/[\/\\]/.test(decoded)) return decoded } catch { /* fall through */ } }
  const plain = /filename="([^"]+)"/.exec(disposition)
  if (plain?.[1] !== undefined && !/[\/\\]/.test(plain[1])) return plain[1]
  return fallback
}
async function fetchText(path: string, opts: DashboardRequestOptions & { readonly fallbackName: string }): Promise<TextDownload> {
  const { fetchImpl = fetch, signal, fallbackName } = opts
  let response: Response
  try { response = await fetchImpl(path, { method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { accept: '*/*' }, ...(signal === undefined ? {} : { signal }) }) } catch (error) {
    if ((error as { name?: string } | undefined)?.name === 'AbortError') throw error
    throw new DashboardApiError('network_error', 0, 'Network request failed')
  }
  const text = await response.text()
  if (!response.ok) {
    let code = 'download_failed'; let message = 'Export failed'
    try { const body = JSON.parse(text) as { code?: unknown; error?: unknown }; if (typeof body.code === 'string') code = body.code; if (typeof body.error === 'string') message = body.error } catch { /* non JSON */ }
    throw new DashboardApiError(code, response.status, message)
  }
  const ev = response.headers.get('x-agent-teams-replay-events')
  return { text, fileName: parseAttachmentName(response.headers.get('content-disposition') ?? '', fallbackName), contentType: response.headers.get('content-type') ?? 'text/plain; charset=utf-8', ...(ev !== null && ev !== '' ? { events: Number(ev) } : {}), ...(response.headers.get('x-agent-teams-replay-truncated') !== null ? { truncated: response.headers.get('x-agent-teams-replay-truncated') === 'true' } : {}) }
}
export function replayQueryUrl(sessionId: string, teamId: string, query: ReplayQueryV05 & { readonly format?: 'page' | ReplayExportFormat } = {}): string {
  const { kinds, q: text, from, to, taskId, member, limit, offset, format } = query
  return qs('/shared/replay', { sessionId, teamId, format: format !== undefined && format !== 'page' ? format : undefined, kinds: kinds !== undefined && kinds.length > 0 ? kinds.join(',') : undefined, q: text, from, to, taskId, member, limit, offset })
}
export function fetchReplayPage(sessionId: string, teamId: string, query: ReplayQueryV05 = {}): Promise<ReplayResultV05> {
  const { fetchImpl, signal } = query
  const url = replayQueryUrl(sessionId, teamId, { ...query, ...(query.kinds?.length === 0 ? { kinds: undefined } : {}) })
  return requestDashboardJson<ReplayResultV05>(url, { fetchImpl, signal })
}
export function fetchReplayExport(sessionId: string, teamId: string, format: ReplayExportFormat, query: Omit<ReplayQueryV05, 'limit' | 'offset'> = {}): Promise<TextDownload> {
  // Exports are complete bounded documents: paging fields are never forwarded, even if an untyped caller supplies them.
  const { fetchImpl, signal, limit: _limit, offset: _offset, ...filters } = query as ReplayQueryV05
  const url = replayQueryUrl(sessionId, teamId, { ...filters, ...(filters.kinds?.length === 0 ? { kinds: undefined } : {}), format })
  return fetchText(url, { fetchImpl, signal, fallbackName: 'replay.' + (format === 'markdown' ? 'md' : format) })
}

// ---------------------------------------------------------------------------
// Reports: run view, comparison, scorecards and formatted exports
// ---------------------------------------------------------------------------
export type ReportFormat = 'json' | 'view' | 'markdown' | 'export'
export interface ReportDigest { readonly algorithm: 'sha256'; readonly value: string }
export interface ReportPdfDescriptor { readonly mediaType?: 'application/pdf'; readonly producedByEngine: false; readonly note: string }
export interface ReportRenderEnvelope {
  readonly ok: true
  readonly format: ReportFormat
  readonly kind: string
  readonly digest: ReportDigest
  readonly generatedAtMs: number
  readonly pdf: ReportPdfDescriptor
  readonly report?: unknown
  readonly view?: ReportViewDocument
  readonly markdown?: string
  readonly exports?: { readonly json: string; readonly markdown: string; readonly pdf: ReportPdfDescriptor; readonly digest?: ReportDigest }
}
export interface ReportMetadataEntry { readonly key: string; readonly label: string; readonly value: string }
export interface ReportTableColumn { readonly key: string; readonly label: string; readonly align: 'left' | 'right' }
export interface ReportViewTable { readonly columns: readonly ReportTableColumn[]; readonly rows: readonly (readonly (string | number | null)[])[] }
export interface ReportViewSection { readonly id: string; readonly heading: string; readonly paragraphs: readonly string[]; readonly bullets: readonly string[]; readonly table: ReportViewTable | null }
export interface ReportViewDocument {
  readonly schema: 'agent-teams-report-view'
  readonly version: number
  readonly kind: 'run' | 'comparison' | 'scorecards'
  readonly title: string
  readonly subtitle: string
  readonly notice: string
  readonly generatedAtMs: number
  readonly metadata: readonly ReportMetadataEntry[]
  readonly sections: readonly ReportViewSection[]
  readonly exports: { readonly markdown?: { readonly mediaType: string }; readonly json?: { readonly mediaType: string }; readonly pdf?: ReportPdfDescriptor }
}
export interface ReportMetricV05 { readonly key: string; readonly label: string; readonly unit: string; readonly direction: string; readonly baseline: number | null; readonly candidate: number | null; readonly delta: number | null; readonly assessment: string }
export interface ReportTaskChangeV05 { readonly taskId: string; readonly subject: string; readonly before: string; readonly after: string; readonly assessment: string }
export interface RunComparisonV05 { readonly schema: 'agent-teams-run-comparison'; readonly version: number; readonly notice: string; readonly generatedAtMs: number; readonly baseline: { readonly label: string; readonly report: unknown }; readonly candidate: { readonly label: string; readonly report: unknown }; readonly outcome: string; readonly taskComparability: { readonly comparable: boolean; readonly reason: string | null; readonly matched: number; readonly onlyBaseline: readonly string[]; readonly onlyCandidate: readonly string[]; readonly statusChanges: readonly ReportTaskChangeV05[] }; readonly metrics: readonly ReportMetricV05[]; readonly caveats: readonly string[] }
export interface ScorecardCohortV05 { readonly target: string; readonly samples: number; readonly completed: number; readonly failed: number; readonly completionRate: number; readonly retriedTasks: number; readonly retryRate: number; readonly totalTaskDurationMs: number; readonly meanTaskDurationMs: number; readonly sufficientSamples: boolean }
export interface ScorecardRecommendationV05 { readonly id: string; readonly scope: string; readonly target: string; readonly kind: string; readonly advisory: true; readonly requiresReview: true; readonly autoApply: false; readonly samples: number; readonly reason: string; readonly suggestedAction: string }
export interface ScorecardsV05 { readonly schema: 'agent-teams-scorecards'; readonly version: number; readonly notice: string; readonly generatedAtMs: number; readonly runCount: number; readonly terminalTaskCount: number; readonly minSamples: number; readonly thresholds: { readonly lowCompletionRate: number; readonly highRetryRate: number }; readonly cohorts: { readonly role: readonly ScorecardCohortV05[]; readonly model: readonly ScorecardCohortV05[]; readonly template: readonly ScorecardCohortV05[] }; readonly recommendations: readonly ScorecardRecommendationV05[]; readonly limitations: readonly string[] }
export interface ReportRunEnvelope extends ReportRenderEnvelope { readonly teamId: string; readonly lifecycleState: string; readonly report: unknown }
export interface ReportCompareEnvelope extends ReportRenderEnvelope { readonly baselineTeamId: string; readonly candidateTeamId: string; readonly baselineLifecycleState: string; readonly candidateLifecycleState: string; readonly baselineDigest: ReportDigest; readonly candidateDigest: ReportDigest; readonly report: RunComparisonV05 }
export interface ReportScorecardsEnvelope extends ReportRenderEnvelope { readonly teamIds: readonly string[]; readonly selectedByWorkspace: boolean; readonly discoveryTruncated: boolean; readonly lifecycleStates: Readonly<Record<string, string>>; readonly report: ScorecardsV05 }

export function reportFormatUrl(sessionId: string, teamId: string, format: ReportFormat, options: { readonly asOf?: number; readonly branch?: string } = {}): string {
  return qs('/reports/report', { sessionId, teamId, format, asOf: options.asOf, branch: options.branch })
}
export function fetchReportView(sessionId: string, teamId: string, options: { readonly asOf?: number; readonly branch?: string; readonly signal?: AbortSignal; readonly fetchImpl?: V05Fetch } = {}): Promise<ReportRenderEnvelope & { readonly view: ReportViewDocument }> {
  const { signal, fetchImpl, ...rest } = options
  return requestDashboardJson(reportFormatUrl(sessionId, teamId, 'view', rest), { signal, fetchImpl })
}
export function reportCompareUrl(sessionId: string, baselineTeamId: string, candidateTeamId: string, options: { readonly baselineLabel?: string; readonly candidateLabel?: string; readonly asOf?: number } = {}): string {
  return qs('/reports/compare', { sessionId, baselineTeamId, candidateTeamId, baselineLabel: options.baselineLabel, candidateLabel: options.candidateLabel, asOf: options.asOf })
}
export function fetchReportComparison(sessionId: string, baselineTeamId: string, candidateTeamId: string, options: { readonly baselineLabel?: string; readonly candidateLabel?: string; readonly asOf?: number; readonly signal?: AbortSignal; readonly fetchImpl?: V05Fetch } = {}): Promise<ReportCompareEnvelope> {
  const { signal, fetchImpl, ...rest } = options
  return requestDashboardJson<ReportCompareEnvelope>(reportCompareUrl(sessionId, baselineTeamId, candidateTeamId, rest), { signal, fetchImpl })
}
export function scorecardsUrl(sessionId: string, options: { readonly teamIds?: readonly string[]; readonly minSamples?: number; readonly asOf?: number } = {}): string {
  return qs('/reports/scorecards', { sessionId, teamIds: options.teamIds !== undefined && options.teamIds.length > 0 ? options.teamIds.join(',') : undefined, minSamples: options.minSamples, asOf: options.asOf })
}
export function fetchScorecards(sessionId: string, options: { readonly teamIds?: readonly string[]; readonly minSamples?: number; readonly asOf?: number; readonly signal?: AbortSignal; readonly fetchImpl?: V05Fetch } = {}): Promise<ReportScorecardsEnvelope> {
  const { signal, fetchImpl, ...rest } = options
  return requestDashboardJson<ReportScorecardsEnvelope>(scorecardsUrl(sessionId, rest), { signal, fetchImpl })
}
/** Fetch a deterministic report rendering or export bundle as JSON. */
export function fetchReportRender(sessionId: string, teamId: string, format: ReportFormat, opts: DashboardRequestOptions = {}): Promise<ReportRenderEnvelope> {
  return requestDashboardJson<ReportRenderEnvelope>(reportFormatUrl(sessionId, teamId, format), opts)
}

// ---------------------------------------------------------------------------
// Template studio v2
// ---------------------------------------------------------------------------
export type TemplateVariableTypeV2 = 'string' | 'number' | 'integer' | 'boolean' | 'enum'
export const VARIABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
export interface TemplateVariableV2 { name: string; type: TemplateVariableTypeV2; description?: string; required: boolean; default?: string; options?: string[]; pattern?: string; minLength?: number; maxLength?: number; min?: number; max?: number }
export interface TemplateMemberV2 { name: string; role?: string; provider?: string; model?: string; reasoning_effort?: string; executionPrompt?: string; fallback?: { provider: string; model: string }; tool_policy?: string; [key: string]: unknown }
export interface TemplateTaskV2 { id: string; subject: string; description?: string; assignee: string; dependencies: string[]; kind?: string; round?: number; objective?: string; inScope?: string[]; outOfScope?: string[]; acceptance?: string[]; verify?: string[]; deliverables?: string[]; nonGoals?: string[]; [key: string]: unknown }
export interface TemplateDefinitionV2 { goal: string; description?: string; protocol?: string; executionPrompt?: string; fallback?: { provider: string; model: string }; taskPlanning: 'captain' | 'seed'; reviewPolicy?: Record<string, unknown>; members: TemplateMemberV2[]; tasks: TemplateTaskV2[]; variables?: TemplateVariableV2[] }
export interface StoredTemplateV2 { id: string; name: string; builtin: boolean; readOnly: boolean; schemaVersion: number; version: number; createdAt?: string; updatedAt?: string; source?: string; definition: TemplateDefinitionV2 }
export interface TemplateVariableStateV2 { name: string; type: string; required: boolean; description?: string; provided: boolean; resolved: boolean; source: 'value' | 'default' | 'empty' | 'missing' | 'invalid'; value?: string; error?: string }
export interface TemplateRenderIssueV2 { code: string; variable?: string; path?: string; message?: string }
export interface TemplatePreviewV2 { definition: TemplateDefinitionV2; variables: TemplateVariableStateV2[]; unresolved: string[]; issues: TemplateRenderIssueV2[]; warnings?: unknown[]; ready: boolean; templateId?: string; name?: string; builtin?: boolean; readOnly?: boolean; version?: number }
export interface TemplateModelRateV2 { inputUsdPerMillion: number; outputUsdPerMillion: number; cacheReadUsdPerMillion?: number; cacheWriteUsdPerMillion?: number }
export interface TemplateAssumptionsV2 { inputTokensPerTaskLow: number; inputTokensPerTaskHigh: number; outputTokensPerTaskLow: number; outputTokensPerTaskHigh: number; minutesPerTaskLow: number; minutesPerTaskHigh: number }
export interface TemplateWaveV2 { index: number; taskIds: string[]; assignees: string[]; lowMinutes: number; highMinutes: number }
export interface TemplateEstimateV2 extends TemplatePreviewV2 {
  estimate: true; label: 'estimate'; basis: string
  agents: { count: number; members: { name: string; role: string | null; model: string | null; provider: string | null }[] }
  roles: { name: string; role: string | null; model: string | null; provider: string | null }[]
  models: { model: string | null; provider: string | null; count: number }[]
  tasks: { count: number; exact: boolean; byAssignee: Record<string, number>; byKind: Record<string, number>; reason?: string }
  waves: TemplateWaveV2[]
  time: { lowMinutes: number | null; highMinutes: number | null; byWave: TemplateWaveV2[]; note?: string; reason?: string }
  cost: { currency: 'USD'; complete: boolean; lowUsd: number | null; highUsd: number | null; pricedSubtotalUsd: { lowUsd: number; highUsd: number } | null; byModel: { model: string | null; provider: string | null; rateKey: string | null; tasks: number; priced: boolean; inputUsdPerMillion: number | null; outputUsdPerMillion: number | null; lowUsd: number | null; highUsd: number | null }[]; unpricedModels: string[]; note: string; reason?: string }
  assumptions: TemplateAssumptionsV2
}
export interface TemplateRevisionV2 { version: number; createdAt?: string; action: string; name: string; definition: TemplateDefinitionV2; digest: string; rollbackOf?: number; clonedFrom?: { templateId: string; version: number }; note?: string; builtin?: boolean }
export interface TemplateRevisionDiffV2 { templateId: string; fromVersion: number; toVersion: number; identical: boolean; changes: { path: string; kind: 'added' | 'removed' | 'changed'; before?: unknown; after?: unknown }[]; summary: { total: number; added: number; removed: number; changed: number }; from: TemplateRevisionV2; to: TemplateRevisionV2 }
export interface TemplatePackageV2 { kind: 'agent-teams-template'; packageVersion: 1; exportedAt: string; template: { schemaVersion: number; id: string; name: string; version: number; definition: TemplateDefinitionV2 }; redaction: { applied: boolean; fields: string[]; warning: string | null }; warnings: { code: string; message: string }[] }
export type TemplateCollisionMode = 'error' | 'rename' | 'overwrite' | 'skip'
export interface TemplateImportResultV2 { action: 'created' | 'updated' | 'renamed' | 'skipped'; collision: boolean; template: StoredTemplateV2; renamedFrom?: { name: string; id: string }; warnings: string[] }

export const TEMPLATE_V2_BASE = DASHBOARD_API_BASE + '/templates'
export function templateV2Url(id: string, suffix: string): string { return TEMPLATE_V2_BASE + '/' + encodeURIComponent(id) + (suffix === '' ? '' : '/' + suffix) }
export function listTemplatesV2(opts: DashboardRequestOptions = {}): Promise<{ readonly templates: readonly StoredTemplateV2[] }> {
  return requestDashboardJson(TEMPLATE_V2_BASE, opts)
}
export async function getTemplateV2(id: string, opts: DashboardRequestOptions = {}): Promise<StoredTemplateV2> {
  const body = await requestDashboardJson<{ readonly template: StoredTemplateV2 }>(templateV2Url(id, ''), opts)
  return body.template
}
export async function previewTemplateV2(id: string, variables: Record<string, unknown>, opts: DashboardRequestOptions = {}): Promise<TemplatePreviewV2> {
  const body = await requestDashboardJson<{ readonly preview: TemplatePreviewV2 }>(templateV2Url(id, 'preview'), { ...opts, method: 'POST', body: { variables } })
  return body.preview
}
export interface DryRunOptionsV2 { readonly variables?: Record<string, unknown>; readonly modelRates?: Record<string, TemplateModelRateV2>; readonly assumptions?: Partial<TemplateAssumptionsV2>; readonly signal?: AbortSignal; readonly fetchImpl?: V05Fetch }
export async function dryRunTemplateV2(id: string, options: DryRunOptionsV2 = {}, opts: DashboardRequestOptions = {}): Promise<TemplateEstimateV2> {
  const { variables, modelRates, assumptions, signal, fetchImpl } = options
  const body: Record<string, unknown> = {}
  if (variables !== undefined) body.variables = variables
  if (modelRates !== undefined) body.modelRates = modelRates
  if (assumptions !== undefined) body.assumptions = assumptions
  const result = await requestDashboardJson<{ readonly estimate: TemplateEstimateV2 }>(templateV2Url(id, 'dry-run'), { ...opts, ...(signal === undefined ? {} : { signal }), ...(fetchImpl === undefined ? {} : { fetchImpl }), method: 'POST', body })
  return result.estimate
}
export async function listTemplateRevisionsV2(id: string, opts: DashboardRequestOptions = {}): Promise<readonly TemplateRevisionV2[]> {
  const body = await requestDashboardJson<{ readonly templateId: string; readonly revisions: readonly TemplateRevisionV2[] }>(templateV2Url(id, 'revisions'), opts)
  return body.revisions
}
export async function getTemplateRevisionV2(id: string, version: number, opts: DashboardRequestOptions = {}): Promise<TemplateRevisionV2> {
  const body = await requestDashboardJson<{ readonly revision: TemplateRevisionV2 }>(templateV2Url(id, 'revisions/' + String(version)), opts)
  return body.revision
}
export async function diffTemplateRevisionsV2(id: string, from: number, to: number, opts: DashboardRequestOptions = {}): Promise<TemplateRevisionDiffV2> {
  const body = await requestDashboardJson<{ readonly diff: TemplateRevisionDiffV2 }>(templateV2Url(id, 'diff') + '?from=' + encodeURIComponent(String(from)) + '&to=' + encodeURIComponent(String(to)), opts)
  return body.diff
}
export async function exportTemplatePackageV2(id: string, opts: DashboardRequestOptions = {}): Promise<TemplatePackageV2> {
  const body = await requestDashboardJson<{ readonly package: TemplatePackageV2 }>(templateV2Url(id, 'export'), opts)
  return body.package
}
export async function importTemplatePackageV2(pkg: unknown, options: { readonly onCollision?: TemplateCollisionMode; readonly name?: string; readonly id?: string } = {}, opts: DashboardRequestOptions = {}): Promise<TemplateImportResultV2> {
  const body: Record<string, unknown> = { package: pkg }
  if (options.onCollision !== undefined) body.onCollision = options.onCollision
  if (options.name !== undefined && options.name.trim() !== '') body.name = options.name.trim()
  if (options.id !== undefined && options.id.trim() !== '') body.id = options.id.trim()
  const result = await requestDashboardJson<{ readonly result: TemplateImportResultV2 }>(TEMPLATE_V2_BASE + '/import', { ...opts, method: 'POST', body })
  return result.result
}
export async function rollbackTemplateV2(id: string, version: number, note?: string, opts: DashboardRequestOptions = {}): Promise<StoredTemplateV2> {
  const body: Record<string, unknown> = { version }
  if (note !== undefined && note.trim() !== '') body.note = note.trim()
  const result = await requestDashboardJson<{ readonly template: StoredTemplateV2; readonly rolledBack: true }>(templateV2Url(id, 'rollback'), { ...opts, method: 'POST', body })
  return result.template
}
/** Create a new custom template from an immutable historical revision (engine create; no history is copied). */
export async function cloneTemplateRevisionV2(id: string, version: number, options: { readonly name: string; readonly id?: string }, opts: DashboardRequestOptions = {}): Promise<StoredTemplateV2> {
  const name = options.name.trim()
  if (name === '') return Promise.reject(new DashboardApiError('invalid', 400, 'A clone name is required'))
  const revision = await getTemplateRevisionV2(id, version, opts)
  const body: Record<string, unknown> = { ...revision.definition, name }
  if (options.id !== undefined && options.id.trim() !== '') body.id = options.id.trim()
  const result = await requestDashboardJson<{ readonly template: StoredTemplateV2 }>(TEMPLATE_V2_BASE, { ...opts, method: 'POST', body })
  return result.template
}
/** Full replacement of a custom template (server validates the schema, graph and checkpoints). */
export async function saveTemplateV2(id: string | undefined, name: string, definition: TemplateDefinitionV2, opts: DashboardRequestOptions = {}): Promise<StoredTemplateV2> {
  const body: Record<string, unknown> = { ...definition, name }
  if (id !== undefined && id.trim() !== '') body.id = id.trim()
  const path = id !== undefined && id.trim() !== '' ? templateV2Url(id.trim(), '') : TEMPLATE_V2_BASE
  const result = await requestDashboardJson<{ readonly template: StoredTemplateV2 }>(path, { ...opts, method: id !== undefined && id.trim() !== '' ? 'PUT' : 'POST', body })
  return result.template
}
export { DashboardApiError }
