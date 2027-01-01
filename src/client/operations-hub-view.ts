// Pure client contract for the v0.4 operations hub. No DOM, no host globals.
export const HUB_BASE = '/plugins/dsh-agent-teams'
export const INTEGRATION_ROUTE = HUB_BASE + '/integration-queue'
export const INSIGHTS_ROUTE = HUB_BASE + '/insights'
export const AUDIT_VERIFY_ROUTE = HUB_BASE + '/security/audit/verify'
export const RECOVERY_ROUTE = HUB_BASE + '/recovery'
export const ROLLBACK_CONFIRMATION = 'ROLLBACK_FILE_EFFECTS'
export type HubFetch = typeof fetch
export interface HubScope { readonly sessionId: string; readonly teamId: string }
/** Recovery is scoped to the primary workspace by default; a bound worktree is selected by its exact runtime id. */
export interface RecoveryScope extends HubScope { readonly worktreeId?: string }
export const WORKTREE_SELECTOR_PATTERN = /^wt-[a-z0-9]+-[0-9a-f]{12}$/
export function normalizeWorktreeSelector(input: string): { ok: true; value: string | null } | { ok: false } {
  const value = input.trim()
  if (value === '') return { ok: true, value: null }
  if (value.length > 128 || !WORKTREE_SELECTOR_PATTERN.test(value)) return { ok: false }
  return { ok: true, value }
}

export class HubRequestError extends Error {
  readonly code: string; readonly status: number; readonly itemId?: string; readonly raw?: Record<string, unknown>
  constructor(code: string, message: string, status = 0, raw?: Record<string, unknown>, itemId?: string) {
    super(message); this.name = 'HubRequestError'; this.code = code; this.status = status; this.raw = raw
    if (itemId !== undefined) this.itemId = itemId
  }
}
export function hubErrorCategory(error: unknown): 'unauthorized' | 'forbidden' | 'unavailable' | 'conflict' | 'not_found' | 'invalid' | 'network' | 'aborted' | 'failed' {
  const e = error instanceof HubRequestError ? error : undefined
  if (!e) return 'failed'
  if (e.code === 'aborted' || e.status === 401) return 'aborted'
  if (e.status === 403) return 'forbidden'
  if (e.status === 429 || e.status === 503) return 'unavailable'
  if (e.status === 409) return 'conflict'
  if (e.status === 404) return 'not_found'
  if (e.status === 400 || e.status === 422) return 'invalid'
  if (e.code === 'network_error') return 'network'
  if (e.status >= 500) return 'unavailable'
  return 'failed'
}
function isRecord(v: unknown): v is Record<string, unknown> { return typeof v === 'object' && v !== null && !Array.isArray(v) }
function isStr(v: unknown): v is string { return typeof v === 'string' }
function isNum(v: unknown): v is number { return typeof v === 'number' && Number.isFinite(v) }
function expect(ok: boolean, what: string): void { if (!ok) throw new HubRequestError('invalid_response', 'Malformed server response: ' + what, 0) }
function enc(scope: HubScope, extra: Record<string, string | undefined> = {}): string {
  const q = new URLSearchParams({ sessionId: scope.sessionId, teamId: scope.teamId })
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) q.set(k, v)
  return q.toString()
}
async function send(url: string, init: RequestInit, fetchImpl: HubFetch): Promise<{ status: number; raw: Record<string, unknown> }> {
  let response: Response
  try { response = await fetchImpl(url, init) } catch (cause) {
    if (cause instanceof Error && cause.name === 'AbortError') throw new HubRequestError('aborted', 'Request cancelled', 0)
    throw new HubRequestError('network_error', 'The operations service could not be reached', 0)
  }
  let parsed: unknown
  try { parsed = await response.json() } catch { parsed = null }
  if (!response.ok) {
    if (!isRecord(parsed)) throw new HubRequestError('http_' + response.status, 'Request failed with HTTP ' + response.status, response.status)
    const code = isStr(parsed.code) && /^[a-z][a-z0-9_]{0,63}$/.test(parsed.code) ? parsed.code : response.status === 409 ? 'conflict' : 'request_failed'
    throw new HubRequestError(code, isStr(parsed.error) ? parsed.error : 'Request failed', response.status, parsed, isStr(parsed.itemId) ? parsed.itemId : undefined)
  }
  expect(isRecord(parsed), 'JSON object')
  return { status: response.status, raw: parsed as Record<string, unknown> }
}
function jsonPost(body: Record<string, unknown>): RequestInit {
  return { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) }
}

// -------- Integration queue --------
export type QueueStatus = 'queued' | 'proof_ready' | 'conflicted' | 'checks_failed' | 'nothing_to_integrate' | 'approved' | 'stale' | 'integration_failed' | 'integrated' | 'withdrawn'
export interface ChangedFile { readonly status: string; readonly path: string }
export interface QueueCheck { readonly name: string; readonly command: string; readonly args: readonly string[]; readonly status: 'passed' | 'failed'; readonly exitCode: number | null; readonly durationMs: number; readonly output: string; readonly outputTruncated: boolean }
export interface QueueProof { readonly status: 'clean' | 'conflict' | 'checks_failed'; readonly targetBranch: string; readonly targetCommit: string; readonly reviewedHead: string; readonly baseCommit: string; readonly revision: number; readonly diffDigest: string; readonly candidateCommit?: string; readonly candidateTree?: string; readonly strategy?: 'rebased' | 'up_to_date'; readonly conflicts: readonly string[]; readonly checks: readonly QueueCheck[]; readonly preparedAt: string; readonly durationMs: number }
export interface QueueApproval { readonly approvalId: string; readonly itemId: string; readonly approver: string; readonly approvedAt: string; readonly expiresAt?: string; readonly note?: string; readonly revision: number; readonly baseCommit: string; readonly headCommit: string; readonly targetBranch: string; readonly targetCommit: string; readonly diffDigest: string; readonly candidateCommit: string; readonly candidateTree: string; readonly consumedAt?: string }
export interface QueueIntegration { readonly approvalId: string; readonly integratedAt: string; readonly targetBranch: string; readonly targetRef: string; readonly previousTargetCommit: string; readonly newTargetCommit: string; readonly reviewedHead: string; readonly candidateTree: string; readonly strategy: 'fast_forward_rebased' | 'fast_forward_up_to_date' }
export interface QueueItem { readonly version: 1; readonly id: string; readonly sequence: number; readonly agentId: string; readonly worktreeId: string; readonly worktreeBranch: string; readonly taskId?: string; readonly title: string; readonly baseCommit: string; readonly headCommit: string; readonly revision: number; readonly diffDigest: string; readonly changedFiles: readonly ChangedFile[]; readonly status: QueueStatus; readonly proof?: QueueProof; readonly approval?: QueueApproval; readonly integration?: QueueIntegration; readonly createdAt: string; readonly updatedAt: string; readonly integratedAt?: string; readonly withdrawnAt?: string; readonly lastError?: string }
export interface QueueSnapshot { readonly enabled: boolean; readonly generatedAtMs: number; readonly items: readonly QueueItem[] }
export interface AgentDiff { readonly itemId: string; readonly agentId: string; readonly baseCommit: string; readonly headCommit: string; readonly revision: number; readonly diff: string; readonly digest: string; readonly files: readonly ChangedFile[] }
export interface DraftCheckSummary { readonly name: string; readonly status: 'passed' | 'failed'; readonly exitCode: number | null; readonly durationMs: number }
export interface PullRequestDraft { readonly title: string; readonly body: string; readonly baseBranch: string; readonly headBranch: string; readonly itemId: string; readonly agentId: string; readonly revision: number; readonly baseCommit: string; readonly headCommit: string; readonly diffDigest: string; readonly taskIds: readonly string[]; readonly taskLinks: readonly { readonly taskId: string; readonly url: string }[]; readonly testSummary: { readonly status: 'passed' | 'failed' | 'not_run'; readonly checks: readonly DraftCheckSummary[] }; readonly files: readonly ChangedFile[]; readonly generatedAt: string; readonly networkCreated: false }
const STATUSES: readonly string[] = ['queued', 'proof_ready', 'conflicted', 'checks_failed', 'nothing_to_integrate', 'approved', 'stale', 'integration_failed', 'integrated', 'withdrawn']
function parseFiles(v: unknown, what: string): readonly ChangedFile[] { expect(Array.isArray(v), what); return v as ChangedFile[] }
export function parseQueueItem(raw: unknown): QueueItem {
  expect(isRecord(raw), 'queue item')
  const x = raw as Record<string, unknown>
  expect(isStr(x.id) && isStr(x.title) && isStr(x.agentId) && isStr(x.worktreeId) && isStr(x.worktreeBranch) && isNum(x.revision) && isStr(x.baseCommit) && isStr(x.headCommit) && isStr(x.diffDigest) && isStr(x.status) && STATUSES.includes(x.status), 'queue item fields')
  expect(Array.isArray(x.changedFiles), 'changedFiles')
  if (x.proof !== undefined) { expect(isRecord(x.proof) && Array.isArray((x.proof as Record<string, unknown>).checks) && Array.isArray((x.proof as Record<string, unknown>).conflicts), 'proof') }
  if (x.approval !== undefined) { expect(isRecord(x.approval) && isStr((x.approval as Record<string, unknown>).approvalId), 'approval') }
  return raw as unknown as QueueItem
}
export function parseQueueSnapshot(raw: unknown): QueueSnapshot { expect(isRecord(raw) && typeof raw.enabled === 'boolean' && isNum(raw.generatedAtMs) && Array.isArray(raw.items), 'queue snapshot'); const r = raw as Record<string, unknown>; return { enabled: r.enabled as boolean, generatedAtMs: r.generatedAtMs as number, items: (r.items as unknown[]).map(parseQueueItem) } }
export async function fetchIntegrationQueue(scope: HubScope, fetchImpl: HubFetch = fetch, signal?: AbortSignal): Promise<QueueSnapshot> {
  const r = await send(INTEGRATION_ROUTE + '?' + enc(scope), { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store', signal }, fetchImpl); return parseQueueSnapshot(r.raw)
}
function itemInput(scope: HubScope, itemId: string, action: string, extra: Record<string, unknown> = {}): RequestInit { return jsonPost({ sessionId: scope.sessionId, teamId: scope.teamId, action, itemId, ...extra }) }
export async function enqueueIntegration(scope: HubScope, input: { worktreeId: string; title: string; taskId?: string }, fetchImpl: HubFetch = fetch): Promise<QueueItem> {
  const payload: Record<string, unknown> = { sessionId: scope.sessionId, teamId: scope.teamId, action: 'enqueue', worktreeId: input.worktreeId, title: input.title }; if (input.taskId) payload.taskId = input.taskId
  return parseQueueItem((await send(INTEGRATION_ROUTE, jsonPost(payload), fetchImpl)).raw)
}
export async function integrationItemAction(scope: HubScope, action: 'get' | 'refresh' | 'withdraw' | 'prepare_proof', itemId: string, fetchImpl: HubFetch = fetch): Promise<QueueItem> { return parseQueueItem((await send(INTEGRATION_ROUTE, itemInput(scope, itemId, action), fetchImpl)).raw) }
export async function fetchIntegrationDiff(scope: HubScope, itemId: string, fetchImpl: HubFetch = fetch): Promise<AgentDiff> {
  const raw = (await send(INTEGRATION_ROUTE, itemInput(scope, itemId, 'diff'), fetchImpl)).raw
  expect(isStr(raw.itemId) && isStr(raw.agentId) && isNum(raw.revision) && isStr(raw.diff) && isStr(raw.digest) && Array.isArray(raw.files), 'agent diff'); return raw as unknown as AgentDiff
}
export async function fetchIntegrationDraft(scope: HubScope, itemId: string, fetchImpl: HubFetch = fetch): Promise<PullRequestDraft> {
  const raw = (await send(INTEGRATION_ROUTE, itemInput(scope, itemId, 'draft'), fetchImpl)).raw
  expect(isStr(raw.title) && isStr(raw.body) && isStr(raw.baseBranch) && isStr(raw.headBranch) && isStr(raw.itemId) && isStr(raw.headCommit) && isNum(raw.revision) && raw.networkCreated === false && isRecord(raw.testSummary) && Array.isArray(raw.files), 'draft PR'); return raw as unknown as PullRequestDraft
}
export interface ApprovalBinding { readonly itemId: string; readonly expectedRevision: number; readonly expectedHead: string; readonly expectedBase: string; readonly expectedTargetCommit: string; readonly ttlMs?: number; readonly note?: string }
export function approvalBinding(item: QueueItem): ApprovalBinding | null {
  if (item.status !== 'proof_ready' || item.proof === undefined || item.proof.status !== 'clean' || item.approval !== undefined) return null
  const p = item.proof; return { itemId: item.id, expectedRevision: item.revision, expectedHead: item.headCommit, expectedBase: item.baseCommit, expectedTargetCommit: p.targetCommit }
}
export function approvalPayload(scope: HubScope, binding: ApprovalBinding): Record<string, unknown> {
  const out: Record<string, unknown> = { sessionId: scope.sessionId, teamId: scope.teamId, action: 'approve', itemId: binding.itemId, expectedRevision: binding.expectedRevision, expectedHead: binding.expectedHead, expectedBase: binding.expectedBase, expectedTargetCommit: binding.expectedTargetCommit }
  if (binding.ttlMs !== undefined) out.ttlMs = binding.ttlMs; if (binding.note !== undefined && binding.note.trim() !== '') out.note = binding.note.trim(); return out
}
export async function approveIntegration(scope: HubScope, binding: ApprovalBinding, fetchImpl: HubFetch = fetch): Promise<QueueApproval> {
  const raw = (await send(INTEGRATION_ROUTE, jsonPost(approvalPayload(scope, binding)), fetchImpl)).raw
  expect(isStr(raw.approvalId) && isStr(raw.itemId) && isStr(raw.approver) && isNum(raw.revision) && isStr(raw.baseCommit) && isStr(raw.headCommit) && isStr(raw.targetCommit) && isStr(raw.candidateCommit) && isStr(raw.diffDigest) && isStr(raw.approvedAt), 'integration approval'); return raw as unknown as QueueApproval
}
export async function integrateApproved(scope: HubScope, itemId: string, approvalId: string, fetchImpl: HubFetch = fetch): Promise<QueueItem> {
  const raw = (await send(INTEGRATION_ROUTE, itemInput(scope, itemId, 'integrate', { approvalId }), fetchImpl)).raw
  const item = parseQueueItem(raw); expect(item.status === 'integrated' && item.integration !== undefined, 'integrated record'); return item
}
export function shortCommit(commit: string | undefined | null, n = 10): string { if (!commit) return '—'; return commit.length > n ? commit.slice(0, n) + '…' : commit }

// -------- Advisory insights --------
export interface InsightsCaveat { readonly code: string; readonly message: string }
export interface InsightsCost { readonly kind: string; readonly isBilled: false; readonly currency: string; readonly valueUsd: number | null; readonly exactUsd: string | null; readonly ratesConfigured: boolean; readonly complete: boolean; readonly lowerBound: boolean; readonly incompleteReasons: readonly string[]; readonly unpricedTokens: number; readonly pricedTokens: number; readonly estimatedRequestCount: number; readonly actualRequestCount: number }
export interface InsightsTokens { readonly requestCount: number; readonly totalTokens: number; readonly unpricedTokens: number; readonly pricedTokens: number; readonly cost: InsightsCost }
export interface InsightsOutcomes { readonly completed: number; readonly failed: number; readonly cancelled: number; readonly incomplete: number }
export interface InsightsRetries { readonly traceRetryEvents: number; readonly snapshotRetrySignals: number; readonly observedRetrySignals: number; readonly retriesPerRun: number | null }
export interface InsightsApprovals { readonly approved: number; readonly denied: number; readonly expired: number; readonly pending: number; readonly other: number }
export interface InsightsMetrics { readonly runs: number; readonly outcomes: InsightsOutcomes; readonly completionRate: number | null; readonly taskCompletionRate: number | null; readonly wallMs: { readonly totalMs: number; readonly meanMs: number | null; readonly medianMs: number | null }; readonly retries: InsightsRetries; readonly approvals: InsightsApprovals; readonly tokens: InsightsTokens }
export interface InsightsTemplateCohort extends InsightsMetrics { readonly template: string; readonly meetsMinSamples: boolean; readonly caveats: readonly string[] }
export interface InsightsRoleCohort extends InsightsMetrics { readonly role: string; readonly meetsMinSamples: boolean; readonly members: { readonly observations: number; readonly idle: number; readonly working: number; readonly removed: number }; readonly usageAttribution: { readonly attributedRequests: number; readonly unattributedTeamRequests: number }; readonly caveats: readonly string[] }
export interface InsightsModelCohort extends InsightsMetrics { readonly model: string; readonly meetsMinSamples: boolean; readonly caveats: readonly string[] }
export interface InsightsRecommendation { readonly id: string; readonly kind: string; readonly priority: string; readonly advisory: true; readonly requiresReview: true; readonly target: { readonly dimension: string; readonly label: string }; readonly summary: string; readonly evidence: { readonly runs: number; readonly completionRate: number | null; readonly other?: { readonly label: string; readonly runs: number; readonly completionRate: number | null }; readonly retries?: number; readonly deniedApprovals?: number; readonly expiredApprovals?: number; readonly meanWallMs?: number | null; readonly failedTasks?: number; readonly cancelledTasks?: number }; readonly caveats: readonly string[] }
export interface InsightsReport { readonly schema: string; readonly version: number; readonly generatedAtMs: number; readonly readOnly: true; readonly advisoryOnly: true; readonly config: { readonly minSamples: number }; readonly summary: { readonly snapshotsSeen: number; readonly snapshotsIncluded: number; readonly runs: number; readonly completionRate: number | null; readonly taskCompletionRate: number | null; readonly tasks: { readonly total: number; readonly completed: number; readonly failed: number; readonly cancelled: number; readonly open: number }; readonly outcomes: InsightsOutcomes; readonly wallMs: InsightsMetrics['wallMs']; readonly retries: InsightsRetries; readonly approvals: InsightsApprovals; readonly tokens: InsightsTokens; readonly evidence: { readonly trace: { readonly seen: number; readonly countedForIncludedRuns: number; readonly ignoredUnmatchedOrExcluded: number; readonly rejected: number; readonly runsWithoutTrace: number }; readonly usage: { readonly provided: boolean; readonly requestsSeen: number; readonly requestsIncluded: number; readonly ignoredUnmatchedOrExcluded: number; readonly rejected: number; readonly duplicateRequests: number; readonly runsWithoutUsage: number } } }; readonly cohorts: { readonly templates: readonly InsightsTemplateCohort[]; readonly roles: readonly InsightsRoleCohort[]; readonly models: readonly InsightsModelCohort[] }; readonly runs: readonly unknown[]; readonly recommendations: readonly InsightsRecommendation[]; readonly caveats: readonly InsightsCaveat[] }
export interface InsightsEvidence { readonly tracing: { readonly enabled: boolean; readonly recordsScanned: number; readonly recordsUsed: number; readonly truncated: boolean }; readonly usage: { readonly enabled: boolean; readonly requestsUsed: number; readonly costNotice: string | null }; readonly ratesConfigured: boolean }
export interface InsightsSaveReceipt { readonly ok: true; readonly teamId: string; readonly archived: boolean; readonly readOnlySource: true; readonly advisoryOnly: true; readonly revision: number; readonly savedAtMs: number; readonly digest: { readonly algorithm: string; readonly value: string }; readonly bytes: number; readonly evidence: InsightsEvidence }
export type InsightsResult = { readonly kind: 'current'; readonly report: InsightsReport; readonly evidence: InsightsEvidence; readonly archived: boolean; readonly generatedAtMs: number } | { readonly kind: 'stored'; readonly report: InsightsReport; readonly revision: number; readonly savedAtMs: number; readonly digest: { readonly algorithm: string; readonly value: string }; readonly archived: boolean }
function parseReport(raw: unknown): InsightsReport { expect(isRecord(raw) && isRecord(raw.summary) && isRecord(raw.config) && isRecord(raw.summary.outcomes) && isRecord(raw.summary.tokens) && isRecord(raw.summary.evidence) && isRecord(raw.cohorts) && Array.isArray(raw.cohorts.templates) && Array.isArray(raw.cohorts.roles) && Array.isArray(raw.cohorts.models) && Array.isArray(raw.recommendations) && Array.isArray(raw.caveats) && raw.advisoryOnly === true && raw.readOnly === true, 'insights report'); return raw as unknown as InsightsReport }
function parseEvidence(raw: unknown): InsightsEvidence { expect(isRecord(raw) && isRecord(raw.tracing) && isRecord(raw.usage) && typeof raw.ratesConfigured === 'boolean', 'insights evidence'); return raw as unknown as InsightsEvidence }
export async function fetchInsights(scope: HubScope, options: { view?: 'current' | 'stored'; minSamples?: number } = {}, fetchImpl: HubFetch = fetch, signal?: AbortSignal): Promise<InsightsResult> {
  const min = options.minSamples !== undefined && Number.isSafeInteger(options.minSamples) && options.minSamples > 0 ? String(options.minSamples) : undefined
  const { raw } = await send(INSIGHTS_ROUTE + '?' + enc(scope, { view: options.view ?? 'current', minSamples: min }), { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store', signal }, fetchImpl)
  if (options.view === 'stored') { expect(raw.schema === 'agent-teams-insights-stored' && isRecord(raw.record) && isNum(raw.record.revision) && isNum(raw.record.savedAtMs) && isRecord(raw.record.digest) && isStr(raw.record.digest.value), 'stored insights'); const rec = raw.record as Record<string, unknown>; return { kind: 'stored', report: parseReport(rec.report), revision: rec.revision as number, savedAtMs: rec.savedAtMs as number, digest: rec.digest as { algorithm: string; value: string }, archived: raw.archived !== false } }
  expect(raw.schema === 'agent-teams-insights-response' && isNum(raw.generatedAtMs), 'current insights'); return { kind: 'current', report: parseReport(raw.report), evidence: parseEvidence(raw.evidence), archived: raw.archived === true, generatedAtMs: raw.generatedAtMs as number }
}
export async function snapshotInsights(scope: HubScope, minSamples?: number, fetchImpl: HubFetch = fetch): Promise<InsightsSaveReceipt> {
  const payload: Record<string, unknown> = { sessionId: scope.sessionId, teamId: scope.teamId, action: 'snapshot' }; if (minSamples !== undefined) payload.minSamples = minSamples
  const raw = (await send(INSIGHTS_ROUTE, jsonPost(payload), fetchImpl)).raw
  expect(raw.ok === true && raw.schema === 'agent-teams-insights-snapshot' && isNum(raw.revision) && isNum(raw.savedAtMs) && isNum(raw.bytes) && isRecord(raw.digest) && isStr(raw.digest.value) && isStr(raw.teamId), 'insights snapshot receipt'); return raw as unknown as InsightsSaveReceipt
}
export function formatRate(rate: number | null | undefined): string { if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—'; return Math.round(rate * 1000) / 10 + '%' }
export function formatUsd(cost: Pick<InsightsCost, 'valueUsd' | 'exactUsd' | 'isBilled'>): string { if (cost.exactUsd !== null && cost.exactUsd !== undefined) return '$' + cost.exactUsd; if (cost.valueUsd === null) return '—'; return '$' + cost.valueUsd.toFixed(4) }

// -------- Audit chain verification --------
export interface AuditVerificationIssue { readonly code: string; readonly severity: 'tamper' | 'warning'; readonly segment: string; readonly line?: number; readonly seq?: number; readonly detail: string }
export interface AuditHead { readonly seq?: number; readonly hash?: string; readonly count?: number }
export interface AuditVerification { readonly ok: boolean; readonly status: 'empty' | 'legacy' | 'intact' | 'tampered'; readonly algorithm: string; readonly segments: number; readonly records: number; readonly chained: number; readonly unchained: number; readonly issues: readonly AuditVerificationIssue[]; readonly note?: string; readonly head?: AuditHead; readonly anchorHead?: AuditHead }
export interface AuditVerificationEnvelope { readonly schema: 'agent-teams-security-audit-verification'; readonly version: number; readonly generatedAtMs: number; readonly ok: boolean; readonly status: AuditVerification['status']; readonly algorithm: string; readonly verification: AuditVerification }
export async function fetchAuditVerification(scope: HubScope, fetchImpl: HubFetch = fetch, signal?: AbortSignal): Promise<AuditVerificationEnvelope> {
  const raw = (await send(AUDIT_VERIFY_ROUTE + '?' + enc(scope), { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store', signal }, fetchImpl)).raw
  expect(raw.schema === 'agent-teams-security-audit-verification' && typeof raw.ok === 'boolean' && isStr(raw.status) && isStr(raw.algorithm) && isNum(raw.generatedAtMs) && isRecord(raw.verification) && typeof raw.verification.ok === 'boolean' && isStr(raw.verification.status) && isStr(raw.verification.algorithm) && Array.isArray(raw.verification.issues) && isNum(raw.verification.segments) && isNum(raw.verification.records) && isNum(raw.verification.chained) && isNum(raw.verification.unchained), 'audit verification')
  return raw as unknown as AuditVerificationEnvelope
}

// -------- Recovery / rollback --------
export type ReceiptStatus = 'pending' | 'committed' | 'unknown' | 'rolled_back'
export type ReceiptOperation = 'modify' | 'create' | 'delete'
export interface ReceiptImagePresent { readonly exists: true; readonly sha256: string; readonly size: number }
export interface ReceiptImageAbsent { readonly exists: false }
export type ReceiptImage = ReceiptImagePresent | ReceiptImageAbsent
export interface RecoveryReceipt { readonly id: string; readonly operation: ReceiptOperation; readonly target: string; readonly status: ReceiptStatus; readonly preImage: ReceiptImage; readonly postImage?: ReceiptImage; readonly expectedPostImage?: ReceiptImage; readonly note?: string; readonly preparedAt: number; readonly updatedAt: number; readonly unknownReason?: string; readonly restoreCount: number; readonly restoreAvailable: boolean; readonly requiresForce: boolean }
export interface RecoveryClassification { readonly surface: string; readonly tracked: boolean; readonly reversible: boolean; readonly rollbackAvailable: boolean; readonly evidence: string; readonly reason: string }
export interface RecoveryBoundary { readonly trackedSurfaces: readonly string[]; readonly nonReversibleSurfaces: readonly string[]; readonly statement: string }
export interface RecoverySnapshot { readonly schema: 'agent-teams-recovery-snapshot'; readonly version: number; readonly generatedAt: number; readonly teamId: string; readonly scope: { readonly kind: 'primary' | 'worktree'; readonly worktreeId: string | null; readonly root?: string }; readonly journal: { readonly status: 'empty' | 'valid' | 'corrupt'; readonly generation: number; readonly revisionDigest: string | null; readonly receiptCount: number; readonly pendingReceiptIds: readonly string[]; readonly reason?: string }; readonly receipts: readonly RecoveryReceipt[]; readonly unconfirmedReceiptIds: readonly string[]; readonly checkpoint: { readonly status: string; readonly reason?: string; readonly generation?: number; readonly createdAt?: number }; readonly gitCheckpoints: { readonly status: 'empty' | 'valid' | 'unavailable'; readonly reason?: string; readonly entries: readonly { readonly worktreeId: string; readonly commit: string; readonly committed: boolean; readonly recordedAt: number }[] }; readonly classifications: readonly RecoveryClassification[]; readonly boundary: RecoveryBoundary; readonly managedTools: readonly string[]; readonly hooksInstalled: boolean; readonly note?: string }
export interface RecoveryRollbackItem { readonly receiptId: string; readonly status: 'restored' | 'already_at_pre_image' | 'already_rolled_back' | 'refused'; readonly changed: boolean; readonly code?: string; readonly message?: string }
export interface RecoveryRollbackResult { readonly schema: 'agent-teams-recovery-rollback-result'; readonly version: number; readonly generatedAt: number; readonly ok: boolean; readonly status: 'completed' | 'not_found' | 'refused'; readonly code?: string; readonly error?: string; readonly force: boolean; readonly results: readonly RecoveryRollbackItem[]; readonly boundary: RecoveryBoundary }
const RECEIPT_STATUSES: readonly string[] = ['pending', 'committed', 'unknown', 'rolled_back']
export async function fetchRecoverySnapshot(scope: RecoveryScope, fetchImpl: HubFetch = fetch, signal?: AbortSignal): Promise<RecoverySnapshot> {
  const raw = (await send(RECOVERY_ROUTE + '?' + enc(scope, { worktreeId: scope.worktreeId }), { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store', signal }, fetchImpl)).raw
  expect(raw.schema === 'agent-teams-recovery-snapshot' && isNum(raw.generatedAt) && isStr(raw.teamId) && raw.teamId === scope.teamId && isRecord(raw.scope) && (raw.scope.kind === 'primary' || raw.scope.kind === 'worktree') && isRecord(raw.journal) && Array.isArray(raw.receipts) && Array.isArray(raw.unconfirmedReceiptIds) && isRecord(raw.checkpoint) && isRecord(raw.gitCheckpoints) && Array.isArray(raw.gitCheckpoints.entries) && Array.isArray(raw.classifications) && isRecord(raw.boundary) && Array.isArray(raw.boundary.nonReversibleSurfaces) && typeof raw.hooksInstalled === 'boolean', 'recovery snapshot')
  const expectedWorktree = scope.worktreeId ?? null
  const scopeView = raw.scope as Record<string, unknown>
  expect(scopeView.kind === (expectedWorktree === null ? 'primary' : 'worktree') && scopeView.worktreeId === expectedWorktree, 'recovery scope binding')
  expect(scopeView.root === undefined || isStr(scopeView.root), 'recovery scope root')
  for (const receipt of raw.receipts as unknown[]) { expect(isRecord(receipt) && isStr(receipt.id) && isStr(receipt.target) && isStr(receipt.operation) && isStr(receipt.status) && RECEIPT_STATUSES.includes(receipt.status) && typeof receipt.restoreAvailable === 'boolean' && typeof receipt.requiresForce === 'boolean' && isRecord(receipt.preImage), 'recovery receipt') }
  return raw as unknown as RecoverySnapshot
}
export function parseRollbackResult(raw: unknown): RecoveryRollbackResult {
  expect(isRecord(raw) && raw.schema === 'agent-teams-recovery-rollback-result' && typeof raw.ok === 'boolean' && isStr(raw.status) && Array.isArray(raw.results) && isRecord(raw.boundary), 'rollback result')
  for (const item of (raw as Record<string, unknown>).results as unknown[]) { expect(isRecord(item) && isStr(item.receiptId) && isStr(item.status) && typeof item.changed === 'boolean', 'rollback item') }
  return raw as unknown as RecoveryRollbackResult
}
export function selectableReceipt(receipt: RecoveryReceipt): boolean { return receipt.restoreAvailable && receipt.status !== 'pending' && receipt.status !== 'rolled_back' }
export async function rollbackReceipts(scope: RecoveryScope, receiptIds: readonly string[], force: boolean, fetchImpl: HubFetch = fetch): Promise<{ httpStatus: number; result: RecoveryRollbackResult }> {
  let response: Response
  try { response = await fetchImpl(RECOVERY_ROUTE, jsonPost({ sessionId: scope.sessionId, teamId: scope.teamId, ...(scope.worktreeId === undefined ? {} : { worktreeId: scope.worktreeId }), action: 'rollback', confirm: ROLLBACK_CONFIRMATION, receiptIds: [...receiptIds], force: force === true })) } catch (cause) { if (cause instanceof Error && cause.name === 'AbortError') throw new HubRequestError('aborted', 'Request cancelled'); throw new HubRequestError('network_error', 'The recovery service could not be reached') }
  let body: unknown; try { body = await response.json() } catch { body = null }
  if (isRecord(body) && body.schema === 'agent-teams-recovery-rollback-result' && Array.isArray(body.results)) return { httpStatus: response.status, result: parseRollbackResult(body) }
  if (!response.ok) {
    const raw = isRecord(body) ? body : {}; const code = isStr(raw.code) ? raw.code : 'rollback_failed'; const status = response.status; throw new HubRequestError(code, isStr(raw.error) ? raw.error : 'Rollback was not accepted', status, raw)
  }
  throw new HubRequestError('invalid_response', 'Malformed rollback response')
}
export function receiptBaseline(receipt: RecoveryReceipt): 'observed' | 'declared' | 'none' { if (receipt.postImage !== undefined) return 'observed'; if (receipt.expectedPostImage !== undefined) return 'declared'; return 'none' }
export function receiptImageLabel(image: ReceiptImage | undefined): string { if (!image) return '—'; return image.exists ? image.size + ' B · ' + image.sha256.slice(0, 12) + '…' : 'absent'; }
