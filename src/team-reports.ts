/**
 * Deterministic, redacted run reports, run comparison and advisory scorecards.
 *
 * Pure domain engine: no clock, filesystem, network, provider calls or model
 * invocation. Callers supply a recorded TeamState-shaped snapshot and optional
 * usage/artifacts. Nothing in this module starts, stops or reconfigures a run.
 * Untrusted prose (outputs, prompts, errors, finding text, command output) is
 * never copied into a report. Only bounded labels and computed facts are used.
 */
import { redactTraceString } from './trace-store.ts'

export const RUN_REPORT_SCHEMA = 'agent-teams-run-report' as const
export const RUN_COMPARISON_SCHEMA = 'agent-teams-run-comparison' as const
export const TEAM_SCORECARDS_SCHEMA = 'agent-teams-scorecards' as const
export const TEAM_REPORT_VIEW_SCHEMA = 'agent-teams-report-view' as const
export const TEAM_REPORTS_VERSION = 1 as const

export const TEAM_REPORT_NOTICE = 'Factual digest of recorded team state. Derived risks and next steps are suggestions only; the engine never changes a run.'
export const TEAM_REPORT_COMPARISON_NOTICE = 'Observational comparison of two report snapshots. Differences are correlations, not causal attribution; inspect the underlying tasks and evidence before acting.'
export const TEAM_REPORT_COST_NOTICE = 'Token counts are recorded accounting. USD amounts are rate-card estimates from explicit per-model rates supplied at report time, never billed amounts. Actual usage without adapter provenance is unverified manual accounting.'
export const TEAM_SCORECARD_NOTICE = 'Advisory scorecards from recorded terminal task outcomes only. Small samples produce no recommendation. Recommendations are observational, not causal, never auto-applied and require human review.'
export const TEAM_SCORECARD_MIN_SAMPLES = 5
export const TEAM_SCORECARD_THRESHOLDS = Object.freeze({ lowCompletionRate: 0.75, highRetryRate: 0.25 })

export const TEAM_REPORT_LIMITS = Object.freeze({
  maxMembers: 100, maxTasks: 200, maxArtifacts: 100, maxCommits: 100, maxChangedPaths: 100,
  maxRisks: 100, maxNextSteps: 100, maxDependenciesShown: 16, maxScorecardRuns: 500,
  maxCohortsPerDimension: 100, rawTextHardLimit: 16384, maxTaskSubject: 160, maxObjective: 500,
  maxLabel: 120, maxId: 80, maxModel: 120, maxPath: 240, maxRateScale: 100,
})

export type TeamReportErrorCode = 'invalid_input' | 'limit'
export class TeamReportError extends Error {
  readonly code: TeamReportErrorCode
  readonly path?: string
  constructor(code: TeamReportErrorCode, message: string, path?: string) {
    super(message)
    this.name = 'TeamReportError'
    this.code = code
    if (path !== undefined) this.path = path
  }
}
function invalid(path: string, message: string): never {
  throw new TeamReportError('invalid_input', path + ': ' + message, path)
}
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
function record(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) invalid(path, 'must be a plain object')
  return value as Record<string, unknown>
}
function rejectUnknown(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(value).sort()) if (!allowed.includes(key)) invalid(path + '.' + key, 'is not a supported field')
}
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g
/** Redact recognizable secrets, collapse whitespace/control characters and bound length. */
export function sanitizeReportText(value: string, maxChars: number): string {
  const clean = redactTraceString(value).replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim()
  const chars = Array.from(clean)
  if (chars.length <= maxChars) return clean
  if (maxChars <= 1) return chars.slice(0, maxChars).join('')
  return chars.slice(0, maxChars - 1).join('').trimEnd() + '\u2026'
}
function rawString(value: unknown, path: string, opts: { nonEmpty?: boolean; maxRaw?: number } = {}): string {
  if (typeof value !== 'string') invalid(path, 'must be a string')
  if ((opts.nonEmpty ?? true) && value.trim().length === 0) invalid(path, 'must not be empty')
  const maxRaw = opts.maxRaw ?? TEAM_REPORT_LIMITS.rawTextHardLimit
  if (Array.from(value).length > maxRaw) invalid(path, 'exceeds the raw input text limit of ' + maxRaw + ' characters')
  return value
}
function text(value: unknown, path: string, max: number, fallback?: string, opts: { nonEmpty?: boolean; maxRaw?: number } = {}): string | undefined {
  if (value === undefined) {
    if (fallback !== undefined) return fallback
    invalid(path, 'is required')
  }
  const raw = rawString(value, path, opts)
  const clean = sanitizeReportText(raw, max)
  if (clean.length === 0) {
    if (fallback !== undefined) return fallback
    invalid(path, 'must contain visible text')
  }
  return clean
}
function optionalRaw(value: unknown, path: string, maxRaw?: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') invalid(path, 'must be a string when present')
  if (Array.from(value).length > (maxRaw ?? TEAM_REPORT_LIMITS.rawTextHardLimit)) invalid(path, 'exceeds the raw input text limit')
  return value.trim().length > 0 ? value : undefined
}
function timestamp(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(path, 'must be a non-negative safe integer timestamp in milliseconds')
  return value as number
}
function optionalTimestamp(value: unknown, path: string): number | undefined {
  if (value === undefined || value === null) return undefined
  return timestamp(value, path)
}
function nonNegativeInt(value: unknown, path: string, fallback?: number): number {
  if ((value === undefined || value === null) && fallback !== undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(path, 'must be a non-negative safe integer')
  return value as number
}
function checkedAdd(a: number, b: number, path: string): number {
  const sum = a + b
  if (!Number.isSafeInteger(sum)) invalid(path, 'exceeds the safe integer range')
  return sum
}
function array(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) invalid(path, 'must be an array')
  if (value.length > 100000) invalid(path, 'has too many entries')
  return value
}
function bounded<T>(items: readonly T[], max: number): { items: T[]; total: number; truncated: boolean } {
  return { items: items.slice(0, max), total: items.length, truncated: items.length > max }
}
function compareText(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0 }
function round6(value: number): number { return Math.round(value * 1e6) / 1e6 }

export type ReportTaskStatus = 'pending' | 'claimed' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
export type ReportMemberStatus = 'idle' | 'working' | 'removed'
export type ReportTaskKind = 'requirements' | 'implementation' | 'verification' | 'review' | 'repair' | 'integration' | 'work'
export type ReportVerdict = 'pass' | 'needs_revision' | 'reject'
export type ReportRunStatus = 'staged' | 'halted' | 'active' | 'blocked' | 'ready' | 'completed' | 'partial' | 'failed' | 'cancelled' | 'empty'
export type ReportSeverity = 'high' | 'medium' | 'low' | 'info'
export interface ReportTaskRef { readonly id: string; readonly subject: string; readonly status: ReportTaskStatus; readonly kind: ReportTaskKind | null; readonly assignee: string | null; readonly blocked: boolean; readonly blockingDependencies: readonly string[]; readonly blockingDependencyCount: number; readonly attempts: number; readonly retryCount: number; readonly retryScheduled: boolean; readonly retried: boolean; readonly verdict: ReportVerdict | null; readonly unresolvedFindings: number; readonly changedFileCount: number; readonly createdAtMs: number; readonly updatedAtMs: number; readonly durationMs: number }
export interface ReportMemberFact { readonly name: string; readonly role: string; readonly provider: string; readonly model: string; readonly status: ReportMemberStatus; readonly joinedAtMs: number; readonly fallbackActive: boolean; readonly hasRecordedError: boolean; readonly stopping: boolean }
export interface ReportRisk { readonly code: string; readonly severity: ReportSeverity; readonly target: { readonly type: 'run' | 'task' | 'member'; readonly id: string | null }; readonly message: string }
export interface ReportNextStep { readonly action: string; readonly priority: 'high' | 'normal' | 'low'; readonly target: { readonly type: 'run' | 'task' | 'member' | 'usage'; readonly id: string | null }; readonly message: string }
export interface ReportRetrySummary { readonly automaticScheduled: number; readonly extraAttempts: number; readonly tasksWithRetrySignals: number; readonly pendingScheduled: number }
export interface ReportCounts { readonly total: number; readonly pending: number; readonly claimed: number; readonly in_progress: number; readonly completed: number; readonly failed: number; readonly cancelled: number; readonly blocked: number; readonly ready: number; readonly open: number }
export interface ReportTeamInput {
  readonly id: string; readonly name: string; readonly description?: string; readonly createdAt: number
  readonly phase?: 'staged' | 'running'; readonly halted?: boolean; readonly haltedAt?: number; readonly escalated?: boolean
  readonly profile?: { readonly name?: string }
  readonly members?: readonly ReportMemberInput[]
  readonly tasks?: readonly ReportTaskInput[]
}
export interface ReportMemberInput { readonly name: string; readonly role?: string; readonly provider?: string; readonly model?: string; readonly activeProvider?: string; readonly activeModel?: string; readonly status: 'idle' | 'working' | 'removed'; readonly joinedAt: number; readonly fallbackActive?: boolean; readonly lastError?: string; readonly spawnError?: string; readonly stopping?: boolean }
export interface ReportFindingInput { readonly severity?: string; readonly resolved?: boolean }
export interface ReportTaskInput { readonly id: string; readonly subject: string; readonly status: ReportTaskStatus; readonly kind?: ReportTaskKind; readonly assignee?: string; readonly dependencies?: readonly string[]; readonly attempt?: number; readonly retryCount?: number; readonly retryAfter?: number; readonly verdict?: ReportVerdict; readonly findings?: readonly ReportFindingInput[]; readonly changedPaths?: readonly string[]; readonly createdAt: number; readonly updatedAt: number }
export interface ReportTemplateInput { readonly id?: string; readonly name: string; readonly version?: string }
export interface ReportCommitInput { readonly sha: string; readonly repo?: string; readonly message?: string; readonly summary?: string; readonly at?: number }
export interface ReportArtifactInput { readonly kind?: string; readonly title: string; readonly sha256?: string; readonly taskId?: string; readonly member?: string; readonly createdAt?: number; readonly commit?: ReportCommitInput }
export interface ReportModelRate { readonly inputUsdPerMillion: number; readonly outputUsdPerMillion: number; readonly cacheReadUsdPerMillion?: number; readonly cacheWriteUsdPerMillion?: number }
export interface ReportUsageProvenanceInput { readonly authority: 'host' | 'provider'; readonly event: string; readonly schemaVersion: 1 }
export interface ReportUsageRequestInput { readonly requestId: string; readonly teamId: string; readonly model: string; readonly source: 'estimate' | 'actual'; readonly atMs: number; readonly updatedAtMs?: number; readonly totalTokens?: number; readonly memberId?: string | null; readonly tokens: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number }; readonly provenance?: ReportUsageProvenanceInput }
export interface ReportUsageInput { readonly requests: readonly ReportUsageRequestInput[]; readonly rates?: Readonly<Record<string, ReportModelRate>> }
export interface ReportRunInput { readonly team: ReportTeamInput; readonly runId?: string; readonly branch?: string; readonly asOf?: number; readonly endedAt?: number; readonly template?: ReportTemplateInput; readonly artifacts?: readonly ReportArtifactInput[]; readonly commits?: readonly ReportCommitInput[]; readonly usage?: ReportUsageInput }

export interface ReportTokenCounts { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface ReportCostEstimate { readonly kind: 'rate_card_estimate'; readonly isBilled: false; readonly currency: 'USD'; readonly ratesConfigured: boolean; readonly usdExact: string | null; readonly usdValue: number | null; readonly complete: boolean; readonly lowerBound: boolean }
export interface ReportCostBreakdown { readonly requestCount: number; readonly tokens: ReportTokenCounts; readonly totalTokens: number; readonly pricedTokens: number; readonly unpricedTokens: number; readonly cost: ReportCostEstimate }
export interface ReportUsageSummary {
  readonly requestCount: number
  readonly estimated: ReportCostBreakdown
  readonly actual: { readonly total: ReportCostBreakdown; readonly host: ReportCostBreakdown; readonly provider: ReportCostBreakdown; readonly unverified: ReportCostBreakdown }
  readonly ratesConfigured: boolean
  readonly costNotice: string
  readonly caveats: readonly { readonly code: string; readonly message: string }[]
}
export interface ReportArtifactFact { readonly kind: string; readonly title: string; readonly sha256: string | null; readonly taskId: string | null; readonly member: string | null; readonly createdAtMs: number | null }
export interface ReportCommitFact { readonly sha: string; readonly repo: string | null; readonly summary: string | null; readonly atMs: number | null }
export interface ReportArtifactsSummary {
  readonly items: readonly ReportArtifactFact[]; readonly total: number; readonly truncated: boolean
  readonly commits: { readonly items: readonly ReportCommitFact[]; readonly total: number; readonly truncated: boolean }
  readonly changedPaths: { readonly items: readonly string[]; readonly total: number; readonly truncated: boolean }
}
export interface RunReport {
  readonly schema: typeof RUN_REPORT_SCHEMA; readonly version: typeof TEAM_REPORTS_VERSION
  readonly notice: string
  readonly run: { readonly id: string; readonly name: string; readonly branch: string | null; readonly template: { readonly id: string | null; readonly name: string; readonly version: string | null }; readonly objective: string }
  readonly status: ReportRunStatus
  readonly timeline: { readonly generatedAtMs: number; readonly startedAtMs: number; readonly endedAtMs: number; readonly endedAtSource: 'explicit' | 'last_activity' | 'as_of' | 'created_at'; readonly durationMs: number; readonly latestActivityAtMs: number; readonly clockSkewDetected: boolean }
  readonly team: { readonly halted: boolean; readonly escalated: boolean }
  readonly members: { readonly counts: { readonly total: number; readonly idle: number; readonly working: number; readonly removed: number; readonly withRecordedErrors: number }; readonly items: readonly ReportMemberFact[]; readonly total: number; readonly truncated: boolean }
  readonly tasks: { readonly counts: ReportCounts; readonly items: readonly ReportTaskRef[]; readonly total: number; readonly truncated: boolean }
  readonly retries: ReportRetrySummary
  readonly usage: ReportUsageSummary
  readonly artifacts: ReportArtifactsSummary
  readonly openRisks: { readonly items: readonly ReportRisk[]; readonly total: number; readonly truncated: boolean }
  readonly nextSteps: { readonly items: readonly ReportNextStep[]; readonly total: number; readonly truncated: boolean }
  readonly limitations: readonly string[]
}

interface DecimalRate { readonly digits: bigint; readonly scale: number }
function decimalRate(value: unknown, path: string): DecimalRate {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) invalid(path, 'must be a finite non-negative USD-per-million rate')
  if (value > 1000000) invalid(path, 'must not exceed 1000000 USD per million tokens')
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(value))
  if (match === null) invalid(path, 'is not a decimal number')
  const whole = match[1] ?? '0'
  const fraction = match[2] ?? ''
  const exponent = Number(match[3] ?? '0')
  let digits = BigInt(whole + fraction)
  let scale = fraction.length - exponent
  if (scale < 0) { digits = digits * 10n ** BigInt(-scale); scale = 0 }
  if (scale > TEAM_REPORT_LIMITS.maxRateScale) invalid(path, 'has too many fractional digits for report pricing')
  return { digits, scale }
}
interface MicroAccumulator { num: bigint; scale: number }
function newAccumulator(): MicroAccumulator { return { num: 0n, scale: 0 } }
function addMicro(acc: MicroAccumulator, tokens: number, rate: DecimalRate): void {
  if (tokens === 0) return
  if (rate.scale > acc.scale) { acc.num *= 10n ** BigInt(rate.scale - acc.scale); acc.scale = rate.scale }
  acc.num += BigInt(tokens) * rate.digits * 10n ** BigInt(acc.scale - rate.scale)
}
function formatMicros(micros: bigint): string {
  const negative = micros < 0n
  const abs = negative ? -micros : micros
  const whole = abs / 1000000n
  const fraction = (abs % 1000000n).toString().padStart(6, '0')
  return (negative ? '-' : '') + whole.toString() + '.' + fraction
}
function finalizeMicros(acc: MicroAccumulator): string {
  const denom = 10n ** BigInt(acc.scale)
  const rounded = (acc.num * 2n + denom) / (denom * 2n)
  return formatMicros(rounded)
}
interface RateTable { readonly configured: boolean; readonly rates: ReadonlyMap<string, NormalizedRate> }
interface NormalizedRate { readonly input: DecimalRate; readonly output: DecimalRate; readonly cacheRead: DecimalRate | null; readonly cacheWrite: DecimalRate | null }
const RATE_NUMBER_KEYS = ['inputUsdPerMillion', 'outputUsdPerMillion'] as const
const RATE_OPTIONAL_KEYS = ['cacheReadUsdPerMillion', 'cacheWriteUsdPerMillion'] as const
const RATE_ALL_KEYS = [...RATE_NUMBER_KEYS, ...RATE_OPTIONAL_KEYS] as const
function normalizeRates(raw: unknown): RateTable {
  if (raw === undefined) return { configured: false, rates: new Map() }
  const table = record(raw, 'usage.rates')
  const rates = new Map<string, NormalizedRate>()
  const keys = Object.keys(table).sort(compareText)
  if (keys.length > 1000) invalid('usage.rates', 'contains more than 1000 model rate entries')
  for (const model of keys) {
    const p = 'usage.rates.' + model
    if (model.trim().length === 0 || Array.from(model).length > 256 || /[\u0000-\u001f\u007f]/.test(model)) invalid(p, 'model key must be a non-empty printable string of at most 256 characters')
    const row = record(table[model], p)
    rejectUnknown(row, RATE_ALL_KEYS, p)
    for (const key of RATE_NUMBER_KEYS) if (row[key] === undefined) invalid(p + '.' + key, 'is required')
    const cacheRead = row.cacheReadUsdPerMillion === undefined || row.cacheReadUsdPerMillion === null ? null : decimalRate(row.cacheReadUsdPerMillion, p + '.cacheReadUsdPerMillion')
    const cacheWrite = row.cacheWriteUsdPerMillion === undefined || row.cacheWriteUsdPerMillion === null ? null : decimalRate(row.cacheWriteUsdPerMillion, p + '.cacheWriteUsdPerMillion')
    rates.set(model, { input: decimalRate(row.inputUsdPerMillion, p + '.inputUsdPerMillion'), output: decimalRate(row.outputUsdPerMillion, p + '.outputUsdPerMillion'), cacheRead, cacheWrite })
  }
  return { configured: rates.size > 0, rates }
}
interface BucketAccumulator { requestCount: number; tokens: ReportTokenCounts; totalTokens: number; pricedTokens: number; unpricedTokens: number; micro: MicroAccumulator }
function newBucket(): BucketAccumulator { return { requestCount: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, totalTokens: 0, pricedTokens: 0, unpricedTokens: 0, micro: newAccumulator() } }
const TOKEN_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const
function addRequestToBucket(bucket: BucketAccumulator, request: NormalizedUsageRequest, rates: RateTable): void {
  bucket.requestCount += 1
  for (const cat of TOKEN_KEYS) { bucket.tokens[cat] = checkedAdd(bucket.tokens[cat], request.tokens[cat], 'usage totals') }
  bucket.totalTokens = checkedAdd(bucket.totalTokens, request.totalTokens, 'usage totals')
  const modelRate = rates.rates.get(request.model)
  for (const cat of TOKEN_KEYS) {
    const count = request.tokens[cat]
    if (count === 0) continue
    const rate = modelRate === undefined ? undefined : modelRate[cat] === null ? undefined : modelRate[cat]
    if (rate === undefined) bucket.unpricedTokens = checkedAdd(bucket.unpricedTokens, count, 'usage totals')
    else { bucket.pricedTokens = checkedAdd(bucket.pricedTokens, count, 'usage totals'); addMicro(bucket.micro, count, rate as DecimalRate) }
  }
}
function finishBucket(bucket: BucketAccumulator, rates: RateTable): ReportCostBreakdown {
  const exact = rates.configured ? finalizeMicros(bucket.micro) : null
  return {
    requestCount: bucket.requestCount,
    tokens: { ...bucket.tokens },
    totalTokens: bucket.totalTokens,
    pricedTokens: bucket.pricedTokens,
    unpricedTokens: bucket.unpricedTokens,
    cost: { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', ratesConfigured: rates.configured, usdExact: exact, usdValue: exact === null ? null : Number(exact), complete: rates.configured && bucket.unpricedTokens === 0, lowerBound: bucket.unpricedTokens > 0 },
  }
}
interface NormalizedUsageRequest { readonly requestId: string; readonly model: string; readonly source: 'estimate' | 'actual'; readonly atMs: number; readonly updatedAtMs: number | null; readonly tokens: ReportTokenCounts; readonly totalTokens: number; readonly provenance: 'host' | 'provider' | null }
interface NormalizedUsage { readonly summary: ReportUsageSummary; readonly atMs: readonly number[]; readonly estimatedRequestCount: number }
function normalizeUsage(raw: unknown, teamId: string): NormalizedUsage {
  const rates = raw === undefined ? normalizeRates(undefined) : (() => { const u = record(raw, 'usage'); rejectUnknown(u, ['requests', 'rates'], 'usage'); return normalizeRates(u.rates) })()
  const rows = raw === undefined ? [] : array((record(raw, 'usage')).requests, 'usage.requests')
  const requests: NormalizedUsageRequest[] = []
  const seen = new Set<string>()
  for (let i = 0; i < rows.length; i += 1) {
    const p = 'usage.requests[' + i + ']'
    const r = record(rows[i], p)
    const requestId = rawString(r.requestId, p + '.requestId', { maxRaw: 256 })
    if (seen.has(requestId)) invalid(p + '.requestId', 'duplicates an earlier usage request id')
    seen.add(requestId)
    if (r.teamId !== teamId) invalid(p + '.teamId', 'does not match the report team id; filter ledger usage to this team before building its report')
    const model = rawString(r.model, p + '.model', { maxRaw: 256 })
    if (r.source !== 'estimate' && r.source !== 'actual') invalid(p + '.source', 'must be estimate or actual')
    const atMs = timestamp(r.atMs, p + '.atMs')
    const updatedAtMs = optionalTimestamp(r.updatedAtMs, p + '.updatedAtMs') ?? null
    const tokenRow = record(r.tokens, p + '.tokens')
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as ReportTokenCounts
    let totalTokens = 0
    for (const cat of TOKEN_KEYS) {
      const count = nonNegativeInt(tokenRow[cat], p + '.tokens.' + cat)
      ;(tokens as unknown as Record<string, number>)[cat] = count
      totalTokens = checkedAdd(totalTokens, count, p + '.tokens')
    }
    if (r.totalTokens !== undefined && r.totalTokens !== totalTokens) invalid(p + '.totalTokens', 'does not equal the sum of the four token categories')
    let provenance: 'host' | 'provider' | null = null
    if (r.provenance !== undefined) {
      if (r.source !== 'actual') invalid(p + '.provenance', 'is only accepted on actual usage records; estimates cannot carry accounting provenance')
      const pv = record(r.provenance, p + '.provenance')
      rejectUnknown(pv, ['authority', 'event', 'schemaVersion'], p + '.provenance')
      if (pv.authority !== 'host' && pv.authority !== 'provider') invalid(p + '.provenance.authority', 'must be host or provider')
      const event = rawString(pv.event, p + '.provenance.event', { maxRaw: 200 })
      if (/[\u0000-\u001f\u007f]/.test(event)) invalid(p + '.provenance.event', 'must not contain control characters')
      if (pv.schemaVersion !== 1) invalid(p + '.provenance.schemaVersion', 'must be 1')
      provenance = pv.authority
    }
    requests.push({ requestId, model, source: r.source, atMs, updatedAtMs, tokens, totalTokens, provenance })
  }
  const estimate = newBucket(); const actualTotal = newBucket(); const host = newBucket(); const provider = newBucket(); const unverified = newBucket()
  for (const request of requests) {
    if (request.source === 'estimate') addRequestToBucket(estimate, request, rates)
    else {
      addRequestToBucket(actualTotal, request, rates)
      if (request.provenance === 'host') addRequestToBucket(host, request, rates)
      else if (request.provenance === 'provider') addRequestToBucket(provider, request, rates)
      else addRequestToBucket(unverified, request, rates)
    }
  }
  const estimatedBreakdown = finishBucket(estimate, rates)
  const actualBreakdown = finishBucket(actualTotal, rates)
  const caveats: { code: string; message: string }[] = []
  const totalRequests = requests.length
  const totalTokens = checkedAdd(estimatedBreakdown.totalTokens, actualBreakdown.totalTokens, 'usage totals')
  const estimatedCount = estimatedBreakdown.requestCount
  const unverifiedCount = unverified.requestCount
  if (totalRequests === 0) caveats.push({ code: 'no_usage_records', message: 'No usage records were supplied for this run; token and cost facts are empty, not zero-billed.' })
  if (totalRequests > 0 && !rates.configured) caveats.push({ code: 'no_explicit_rates', message: 'No explicit model rates were supplied; USD cost cannot be estimated and remains null.' })
  if (estimatedCount > 0) caveats.push({ code: 'estimated_usage_unreconciled', message: estimatedCount + ' request(s) remain accounting estimates rather than recorded actual usage.' })
  if (unverifiedCount > 0) caveats.push({ code: 'actual_usage_without_provenance', message: unverifiedCount + ' actual record(s) have no host or provider provenance and are unverified manual accounting.' })
  const totalUnpriced = checkedAdd(estimatedBreakdown.unpricedTokens, actualBreakdown.unpricedTokens, 'usage totals')
  if (rates.configured && totalUnpriced > 0) caveats.push({ code: 'unpriced_tokens', message: totalUnpriced + ' token(s) have no explicit category rate and are excluded from USD estimates.' })
  const summary: ReportUsageSummary = {
    requestCount: totalRequests, estimated: estimatedBreakdown,
    actual: { total: actualBreakdown, host: finishBucket(host, rates), provider: finishBucket(provider, rates), unverified: finishBucket(unverified, rates) },
    ratesConfigured: rates.configured, costNotice: TEAM_REPORT_COST_NOTICE, caveats,
  }
  void totalTokens
  return { summary, atMs: requests.flatMap(r => r.updatedAtMs === null ? [r.atMs] : [r.atMs, r.updatedAtMs]), estimatedRequestCount: estimatedCount }
}

const TASK_STATUSES: readonly ReportTaskStatus[] = ['pending', 'claimed', 'in_progress', 'completed', 'failed', 'cancelled']
const TASK_KINDS: readonly ReportTaskKind[] = ['requirements', 'implementation', 'verification', 'review', 'repair', 'integration', 'work']
const MEMBER_STATUSES: readonly ReportMemberStatus[] = ['idle', 'working', 'removed']
const VERDICTS: readonly ReportVerdict[] = ['pass', 'needs_revision', 'reject']
function isTerminal(status: ReportTaskStatus): boolean { return status === 'completed' || status === 'failed' || status === 'cancelled' }
function isOpen(status: ReportTaskStatus): boolean { return status === 'pending' || status === 'claimed' || status === 'in_progress' }

interface NormalizedMember { readonly fact: ReportMemberFact; readonly rawName: string }
function normalizeMembers(raw: unknown): NormalizedMember[] {
  const rows = raw === undefined ? [] : array(raw, 'team.members')
  if (rows.length > 100000) invalid('team.members', 'has too many entries')
  const members: NormalizedMember[] = []
  const names = new Set<string>()
  for (let i = 0; i < rows.length; i += 1) {
    const p = 'team.members[' + i + ']'
    const m = record(rows[i], p)
    const rawName = rawString(m.name, p + '.name', { maxRaw: 256 })
    if (names.has(rawName)) invalid(p + '.name', 'duplicates an earlier member name')
    names.add(rawName)
    if (!MEMBER_STATUSES.includes(m.status as ReportMemberStatus)) invalid(p + '.status', 'must be idle, working or removed')
    const status = m.status as ReportMemberStatus
    const role = text(m.role, p + '.role', 64, 'unassigned', { nonEmpty: false, maxRaw: 2048 }) as string
    const rawProvider = optionalRaw(m.activeProvider, p + '.activeProvider', 2048) ?? optionalRaw(m.provider, p + '.provider', 2048)
    const rawModel = optionalRaw(m.activeModel, p + '.activeModel', 2048) ?? optionalRaw(m.model, p + '.model', 2048)
    const provider = rawProvider === undefined ? 'unknown' : sanitizeReportText(rawProvider, 64)
    const model = rawModel === undefined ? 'unknown' : sanitizeReportText(rawModel, TEAM_REPORT_LIMITS.maxModel)
    const joinedAtMs = timestamp(m.joinedAt, p + '.joinedAt')
    const hasRecordedError = optionalRaw(m.lastError, p + '.lastError', 8192) !== undefined || optionalRaw(m.spawnError, p + '.spawnError', 8192) !== undefined
    const fact: ReportMemberFact = { name: sanitizeReportText(rawName, TEAM_REPORT_LIMITS.maxId), role: role || 'unassigned', provider: provider || 'unknown', model: model || 'unknown', status, joinedAtMs, fallbackActive: m.fallbackActive === true, hasRecordedError, stopping: m.stopping === true }
    members.push({ fact, rawName })
  }
  members.sort((a, b) => compareText(a.fact.name, b.fact.name) || compareText(a.rawName, b.rawName))
  return members
}
interface NormalizedTask { readonly fact: ReportTaskRef; readonly rawId: string; readonly rawChangedPaths: readonly string[]; readonly changesRequested: boolean }
interface NormalizedTasks { readonly tasks: NormalizedTask[]; readonly counts: ReportCounts; readonly retries: ReportRetrySummary }
function normalizeTasks(raw: unknown): NormalizedTasks {
  const rows = raw === undefined ? [] : array(raw, 'team.tasks')
  if (rows.length > 100000) invalid('team.tasks', 'has too many entries')
  interface Interim { rawId: string; id: string; subject: string; status: ReportTaskStatus; kind: ReportTaskKind | null; rawAssignee: string | undefined; rawDeps: string[]; attempts: number; retryCount: number; retryAfter: number | undefined; verdict: ReportVerdict | null; unresolvedFindings: number; changesRequested: boolean; changedFileCount: number; rawChangedPaths: string[]; createdAtMs: number; updatedAtMs: number }
  const interim: Interim[] = []
  const rawIds = new Set<string>()
  for (let i = 0; i < rows.length; i += 1) {
    const p = 'team.tasks[' + i + ']'
    const t = record(rows[i], p)
    const rawId = rawString(t.id, p + '.id', { maxRaw: 256 })
    if (rawIds.has(rawId)) invalid(p + '.id', 'duplicates an earlier task id')
    rawIds.add(rawId)
    const subject = text(t.subject, p + '.subject', TEAM_REPORT_LIMITS.maxTaskSubject, undefined, { maxRaw: TEAM_REPORT_LIMITS.rawTextHardLimit }) as string
    if (!TASK_STATUSES.includes(t.status as ReportTaskStatus)) invalid(p + '.status', 'is not a supported task status')
    const status = t.status as ReportTaskStatus
    let kind: ReportTaskKind | null = null
    if (t.kind !== undefined && t.kind !== null) {
      if (!TASK_KINDS.includes(t.kind as ReportTaskKind)) invalid(p + '.kind', 'is not a supported task kind')
      kind = t.kind as ReportTaskKind
    }
    const rawAssignee = optionalRaw(t.assignee, p + '.assignee', 256)
    const rawDeps: string[] = []
    if (t.dependencies !== undefined) {
      const deps = array(t.dependencies, p + '.dependencies')
      if (deps.length > 256) invalid(p + '.dependencies', 'lists more than 256 dependencies')
      for (let d = 0; d < deps.length; d += 1) rawDeps.push(rawString(deps[d], p + '.dependencies[' + d + ']', { maxRaw: 256 }))
    }
    const attempts = nonNegativeInt(t.attempt, p + '.attempt', 0)
    const retryCount = nonNegativeInt(t.retryCount, p + '.retryCount', 0)
    const retryAfter = optionalTimestamp(t.retryAfter, p + '.retryAfter')
    let verdict: ReportVerdict | null = null
    if (t.verdict !== undefined && t.verdict !== null) {
      if (!VERDICTS.includes(t.verdict as ReportVerdict)) invalid(p + '.verdict', 'is not a supported verdict')
      verdict = t.verdict as ReportVerdict
    }
    let unresolvedFindings = 0
    if (t.findings !== undefined) {
      const findings = array(t.findings, p + '.findings')
      if (findings.length > 1000) invalid(p + '.findings', 'lists more than 1000 findings')
      for (let f = 0; f < findings.length; f += 1) {
        const finding = record(findings[f], p + '.findings[' + f + ']')
        if (finding.resolved !== undefined && typeof finding.resolved !== 'boolean') invalid(p + '.findings[' + f + '].resolved', 'must be a boolean when present')
        if (finding.resolved !== true) unresolvedFindings += 1
      }
    }
    const rawChangedPaths: string[] = []
    if (t.changedPaths !== undefined) {
      const changed = array(t.changedPaths, p + '.changedPaths')
      if (changed.length > 1000) invalid(p + '.changedPaths', 'lists more than 1000 changed paths')
      for (let c = 0; c < changed.length; c += 1) rawChangedPaths.push(rawString(changed[c], p + '.changedPaths[' + c + ']', { maxRaw: 2048 }))
    }
    const createdAtMs = timestamp(t.createdAt, p + '.createdAt')
    const updatedAtMs = timestamp(t.updatedAt, p + '.updatedAt')
    interim.push({ rawId, id: sanitizeReportText(rawId, TEAM_REPORT_LIMITS.maxId), subject, status, kind, rawAssignee, rawDeps, attempts, retryCount, retryAfter, verdict, unresolvedFindings, changesRequested: verdict === 'needs_revision' || verdict === 'reject', changedFileCount: new Set(rawChangedPaths.map(v => sanitizeReportText(v, TEAM_REPORT_LIMITS.maxPath))).size, rawChangedPaths, createdAtMs, updatedAtMs })
  }
  const statusById = new Map<string, ReportTaskStatus>()
  for (const row of interim) statusById.set(row.rawId, row.status)
  const counts = { total: interim.length, pending: 0, claimed: 0, in_progress: 0, completed: 0, failed: 0, cancelled: 0, blocked: 0, ready: 0, open: 0 }
  const retries = { automaticScheduled: 0, extraAttempts: 0, tasksWithRetrySignals: 0, pendingScheduled: 0 }
  const tasks: NormalizedTask[] = []
  for (const row of interim) {
    counts[row.status] += 1
    if (isOpen(row.status)) counts.open += 1
    retries.automaticScheduled += row.retryCount
    retries.extraAttempts += Math.max(0, row.attempts - 1)
    const retried = row.retryCount > 0 || row.attempts > 1
    if (retried) retries.tasksWithRetrySignals += 1
    const retryScheduled = row.retryCount > 0 && row.retryAfter !== undefined && !isTerminal(row.status)
    if (retryScheduled) retries.pendingScheduled += 1
    const unmet: string[] = []
    if (row.status === 'pending') for (const dep of row.rawDeps) { if (statusById.get(dep) !== 'completed' && !unmet.includes(dep)) unmet.push(dep) }
    const blocked = row.status === 'pending' && unmet.length > 0
    if (blocked) counts.blocked += 1
    if (row.status === 'pending' && !blocked) counts.ready += 1
    const blocking = unmet.map(id => sanitizeReportText(id, TEAM_REPORT_LIMITS.maxId)).sort(compareText)
    const fact: ReportTaskRef = {
      id: row.id, subject: row.subject, status: row.status, kind: row.kind, assignee: row.rawAssignee === undefined ? null : sanitizeReportText(row.rawAssignee, TEAM_REPORT_LIMITS.maxId),
      blocked, blockingDependencies: blocking.slice(0, TEAM_REPORT_LIMITS.maxDependenciesShown), blockingDependencyCount: blocking.length,
      attempts: row.attempts, retryCount: row.retryCount, retryScheduled, retried, verdict: row.verdict, unresolvedFindings: row.unresolvedFindings,
      changedFileCount: row.changedFileCount, createdAtMs: row.createdAtMs, updatedAtMs: row.updatedAtMs, durationMs: Math.max(0, row.updatedAtMs - row.createdAtMs),
    }
    tasks.push({ fact, rawId: row.rawId, rawChangedPaths: row.rawChangedPaths, changesRequested: row.changesRequested })
  }
  tasks.sort((a, b) => compareText(a.fact.id, b.fact.id) || compareText(a.rawId, b.rawId))
  return { tasks, counts: counts as ReportCounts, retries }
}

const SHA256_HEX = /^[0-9a-fA-F]{64}$/
const COMMIT_SHA_HEX = /^[0-9a-fA-F]{7,64}$/
function normalizeCommit(raw: unknown, path: string): ReportCommitFact {
  const c = record(raw, path)
  const rawSha = rawString(c.sha, path + '.sha', { maxRaw: 128 })
  if (!COMMIT_SHA_HEX.test(rawSha)) invalid(path + '.sha', 'must be a 7 to 64 character hexadecimal commit id')
  const repoRaw = optionalRaw(c.repo, path + '.repo', 2048)
  const repo = repoRaw === undefined ? null : sanitizeReportText(repoRaw, TEAM_REPORT_LIMITS.maxPath) || null
  const summaryRaw = optionalRaw(c.summary, path + '.summary', 8192) ?? optionalRaw(c.message, path + '.message', 8192)
  const summary = summaryRaw === undefined ? null : sanitizeReportText(summaryRaw, 160) || null
  const atMs = optionalTimestamp(c.at, path + '.at') ?? null
  return { sha: rawSha.toLowerCase(), repo, summary, atMs }
}
interface NormalizedArtifacts { readonly summary: ReportArtifactsSummary; readonly atMs: number[] }
function normalizeArtifacts(input: Record<string, unknown>, tasks: readonly NormalizedTask[]): NormalizedArtifacts {
  const rawArtifacts = input.artifacts === undefined ? [] : array(input.artifacts, 'artifacts')
  if (rawArtifacts.length > 10000) invalid('artifacts', 'lists more than 10000 artifacts')
  const facts: ReportArtifactFact[] = []
  const commitCandidates: ReportCommitFact[] = []
  const atMs: number[] = []
  for (let i = 0; i < rawArtifacts.length; i += 1) {
    const p = 'artifacts[' + i + ']'
    const a = record(rawArtifacts[i], p)
    const kind = text(a.kind, p + '.kind', 48, 'artifact', { nonEmpty: false, maxRaw: 2048 }) as string
    const title = text(a.title, p + '.title', TEAM_REPORT_LIMITS.maxLabel, undefined, { maxRaw: 8192 }) as string
    let sha256: string | null = null
    if (a.sha256 !== undefined && a.sha256 !== null) {
      const rawSha = rawString(a.sha256, p + '.sha256', { maxRaw: 128 })
      if (!SHA256_HEX.test(rawSha)) invalid(p + '.sha256', 'must be a 64 character hexadecimal SHA-256 digest')
      sha256 = rawSha.toLowerCase()
    }
    const taskRaw = optionalRaw(a.taskId, p + '.taskId', 256)
    const memberRaw = optionalRaw(a.member, p + '.member', 256)
    const createdAtMs = optionalTimestamp(a.createdAt, p + '.createdAt') ?? null
    if (createdAtMs !== null) atMs.push(createdAtMs)
    if (a.commit !== undefined && a.commit !== null) {
      const commit = normalizeCommit(a.commit, p + '.commit')
      commitCandidates.push(commit)
      if (commit.atMs !== null) atMs.push(commit.atMs)
    }
    facts.push({ kind: kind || 'artifact', title, sha256, taskId: taskRaw === undefined ? null : sanitizeReportText(taskRaw, TEAM_REPORT_LIMITS.maxId), member: memberRaw === undefined ? null : sanitizeReportText(memberRaw, TEAM_REPORT_LIMITS.maxId), createdAtMs })
  }
  const rawCommits = input.commits === undefined ? [] : array(input.commits, 'commits')
  if (rawCommits.length > 10000) invalid('commits', 'lists more than 10000 commits')
  for (let i = 0; i < rawCommits.length; i += 1) {
    const commit = normalizeCommit(rawCommits[i], 'commits[' + i + ']')
    commitCandidates.push(commit)
    if (commit.atMs !== null) atMs.push(commit.atMs)
  }
  facts.sort((a, b) => compareText(a.kind, b.kind) || compareText(a.title, b.title) || compareText(a.sha256 ?? '', b.sha256 ?? '') || compareText(a.member ?? '', b.member ?? '') || compareText(a.taskId ?? '', b.taskId ?? '') || (a.createdAtMs ?? -1) - (b.createdAtMs ?? -1))
  commitCandidates.sort((a, b) => compareText(a.sha, b.sha) || compareText(a.repo ?? '', b.repo ?? '') || compareText(a.summary ?? '', b.summary ?? '') || (a.atMs ?? -1) - (b.atMs ?? -1))
  const commits: ReportCommitFact[] = []
  const seenCommits = new Set<string>()
  for (const commit of commitCandidates) {
    const key = commit.sha + '\u0000' + (commit.repo ?? '')
    if (seenCommits.has(key)) continue
    seenCommits.add(key)
    commits.push(commit)
  }
  const changed = new Set<string>()
  for (const task of tasks) for (const rawPath of task.rawChangedPaths) changed.add(sanitizeReportText(rawPath, TEAM_REPORT_LIMITS.maxPath))
  const changedPaths = [...changed].filter(v => v.length > 0).sort(compareText)
  const artifactBound = bounded(facts, TEAM_REPORT_LIMITS.maxArtifacts)
  const commitBound = bounded(commits, TEAM_REPORT_LIMITS.maxCommits)
  const pathBound = bounded(changedPaths, TEAM_REPORT_LIMITS.maxChangedPaths)
  return { summary: { items: artifactBound.items, total: artifactBound.total, truncated: artifactBound.truncated, commits: commitBound, changedPaths: pathBound }, atMs }
}

const SEVERITY_RANK: Record<ReportSeverity, number> = { high: 0, medium: 1, low: 2, info: 3 }
const PRIORITY_RANK: Record<'high' | 'normal' | 'low', number> = { high: 0, normal: 1, low: 2 }
const RUN_INPUT_KEYS = ['team', 'runId', 'branch', 'asOf', 'endedAt', 'template', 'artifacts', 'commits', 'usage'] as const
const TERMINAL_RUN_STATUSES: readonly ReportRunStatus[] = ['completed', 'partial', 'failed', 'cancelled', 'empty']

/** Build a deterministic factual run report from caller-supplied recorded state. Performs no I/O and reads no clock. */
export function buildRunReport(rawInput: ReportRunInput): RunReport {
  const input = record(rawInput, 'input')
  rejectUnknown(input, RUN_INPUT_KEYS, 'input')
  const team = record(input.team, 'team')
  const rawTeamId = rawString(team.id, 'team.id', { maxRaw: 256 })
  const rawTeamName = rawString(team.name, 'team.name', { maxRaw: 4096 })
  const teamName = sanitizeReportText(rawTeamName, TEAM_REPORT_LIMITS.maxLabel)
  if (teamName.length === 0) invalid('team.name', 'must contain visible text after redaction and whitespace normalization')
  const createdAtMs = timestamp(team.createdAt, 'team.createdAt')
  let phase: 'staged' | 'running' | undefined
  if (team.phase !== undefined) { if (team.phase !== 'staged' && team.phase !== 'running') invalid('team.phase', 'must be staged or running when present'); phase = team.phase }
  let halted = false; let escalated = false
  if (team.halted !== undefined) { if (typeof team.halted !== 'boolean') invalid('team.halted', 'must be a boolean when present'); halted = team.halted }
  if (team.escalated !== undefined) { if (typeof team.escalated !== 'boolean') invalid('team.escalated', 'must be a boolean when present'); escalated = team.escalated }
  const haltedAtMs = optionalTimestamp(team.haltedAt, 'team.haltedAt')
  const members = normalizeMembers(team.members)
  const normalizedTasks = normalizeTasks(team.tasks)
  const tasks = normalizedTasks.tasks; const counts = normalizedTasks.counts
  const rawRunId = text(input.runId, 'runId', TEAM_REPORT_LIMITS.maxId, sanitizeReportText(rawTeamId, TEAM_REPORT_LIMITS.maxId), { maxRaw: 256 }) as string
  const rawObjective = optionalRaw(team.description, 'team.description')
  const objective = rawObjective === undefined ? '(no objective recorded)' : sanitizeReportText(rawObjective, TEAM_REPORT_LIMITS.maxObjective) || '(no objective recorded)'
  const rawBranch = optionalRaw(input.branch, 'branch', 2048)
  const branch = rawBranch === undefined ? null : sanitizeReportText(rawBranch, TEAM_REPORT_LIMITS.maxId) || null
  let template: { id: string | null; name: string; version: string | null }
  if (input.template !== undefined) {
    const tpl = record(input.template, 'template')
    rejectUnknown(tpl, ['id', 'name', 'version'], 'template')
    const name = text(tpl.name, 'template.name', TEAM_REPORT_LIMITS.maxLabel, undefined, { maxRaw: 2048 }) as string
    const id = optionalRaw(tpl.id, 'template.id', 256)
    const version = optionalRaw(tpl.version, 'template.version', 256)
    template = { id: id === undefined ? null : sanitizeReportText(id, TEAM_REPORT_LIMITS.maxId), name, version: version === undefined ? null : sanitizeReportText(version, 64) }
  } else {
    let fallbackName = 'custom'
    if (team.profile !== undefined && team.profile !== null) {
      const profile = record(team.profile, 'team.profile')
      const profileName = optionalRaw(profile.name, 'team.profile.name', 2048)
      if (profileName !== undefined) fallbackName = sanitizeReportText(profileName, TEAM_REPORT_LIMITS.maxLabel) || 'custom'
    }
    template = { id: null, name: fallbackName, version: null }
  }
  const artifacts = normalizeArtifacts(input, tasks)
  const usage = normalizeUsage(input.usage, rawTeamId)
  const asOfInput = optionalTimestamp(input.asOf, 'asOf')
  const endedInput = optionalTimestamp(input.endedAt, 'endedAt')
  if (endedInput !== undefined && endedInput < createdAtMs) invalid('endedAt', 'must not precede team.createdAt')
  let latest = createdAtMs
  if (haltedAtMs !== undefined && haltedAtMs > latest) latest = haltedAtMs
  for (const m of members) if (m.fact.joinedAtMs > latest) latest = m.fact.joinedAtMs
  for (const t of tasks) { if (t.fact.createdAtMs > latest) latest = t.fact.createdAtMs; if (t.fact.updatedAtMs > latest) latest = t.fact.updatedAtMs }
  for (const time of artifacts.atMs) if (time > latest) latest = time
  for (const time of usage.atMs) if (time > latest) latest = time
  const generatedAtMs = asOfInput ?? latest
  let status: ReportRunStatus
  if (phase === 'staged') status = 'staged'
  else if (halted) status = 'halted'
  else if (counts.open > 0) {
    if (counts.claimed + counts.in_progress > 0) status = 'active'
    else if (counts.pending > 0 && counts.blocked === counts.pending) status = 'blocked'
    else status = 'ready'
  } else if (counts.total === 0) status = 'empty'
  else if (counts.completed === counts.total) status = 'completed'
  else if (counts.completed > 0) status = 'partial'
  else if (counts.failed > 0) status = 'failed'
  else status = 'cancelled'
  const terminal = TERMINAL_RUN_STATUSES.includes(status)
  let endedAtMs: number; let endedAtSource: 'explicit' | 'last_activity' | 'as_of' | 'created_at'
  if (endedInput !== undefined) { endedAtMs = endedInput; endedAtSource = 'explicit' }
  else if (terminal) { endedAtMs = latest; endedAtSource = latest === createdAtMs ? 'created_at' : 'last_activity' }
  else { endedAtMs = Math.max(generatedAtMs, latest); endedAtSource = generatedAtMs >= latest ? 'as_of' : 'last_activity' }
  const durationMs = Math.max(0, endedAtMs - createdAtMs)
  const memberFacts = members.map(m => m.fact)
  const memberCounts = { total: memberFacts.length, idle: 0, working: 0, removed: 0, withRecordedErrors: 0 }
  for (const m of memberFacts) { memberCounts[m.status] += 1; if (m.status !== 'removed' && m.hasRecordedError) memberCounts.withRecordedErrors += 1 }
  const risks: ReportRisk[] = []
  const steps: { item: ReportNextStep; priority: 'high' | 'normal' | 'low' }[] = []
  const addRisk = (code: string, severity: ReportSeverity, target: ReportRisk['target'], message: string): void => { risks.push({ code, severity, target, message }) }
  const addStep = (action: string, priority: 'high' | 'normal' | 'low', target: ReportNextStep['target'], message: string): void => { steps.push({ item: { action, priority, target, message }, priority }) }
  if (phase === 'staged') { addRisk('awaiting_plan_approval', 'low', { type: 'run', id: rawRunId }, 'Run is staged and awaiting plan approval before execution.'); addStep('review_plan', 'high', { type: 'run', id: rawRunId }, 'Review the staged plan and approve it or request changes.') }
  if (halted) { addRisk('team_halted', 'high', { type: 'run', id: rawRunId }, 'Run is halted and will not advance until resumed or archived.'); addStep('resume_or_archive_run', 'high', { type: 'run', id: rawRunId }, 'Decide whether to resume the halted run or archive it.') }
  if (escalated) { addRisk('run_escalated', 'high', { type: 'run', id: rawRunId }, 'Run is escalated for human attention.'); addStep('resolve_escalation', 'high', { type: 'run', id: rawRunId }, 'Review the escalation and record a human decision.') }
  for (const m of memberFacts) {
    if (m.status === 'removed') continue
    if (m.hasRecordedError) { addRisk('member_recorded_error', 'medium', { type: 'member', id: m.name }, 'Member ' + JSON.stringify(m.name) + ' has a recorded error. Raw error text is intentionally omitted.'); addStep('resolve_member_error', 'normal', { type: 'member', id: m.name }, 'Inspect the recorded error for member ' + JSON.stringify(m.name) + ' and decide whether to retry, reassign or replace the member.') }
    if (m.stopping) addRisk('member_stopping', 'low', { type: 'member', id: m.name }, 'Member ' + JSON.stringify(m.name) + ' is stopping.')
  }
  const suppressTaskActions = phase === 'staged' || halted
  for (const task of tasks) {
    const f = task.fact
    if (f.status === 'failed') { addRisk('task_failed', 'high', { type: 'task', id: f.id }, 'Task ' + JSON.stringify(f.id) + ' is failed after ' + f.attempts + ' recorded attempt(s). Raw error text is intentionally omitted.'); addStep('review_failed_task', 'high', { type: 'task', id: f.id }, 'Inspect the evidence for failed task ' + JSON.stringify(f.id) + ' and decide whether to retry, reassign or cancel it.') }
    if (task.changesRequested) { addRisk('review_changes_requested', f.verdict === 'reject' ? 'high' : 'medium', { type: 'task', id: f.id }, 'Task ' + JSON.stringify(f.id) + ' recorded a ' + String(f.verdict) + ' verdict with ' + f.unresolvedFindings + ' unresolved finding(s). Raw finding text is intentionally omitted.'); addStep('address_review_findings', 'high', { type: 'task', id: f.id }, 'Address the recorded review verdict for task ' + JSON.stringify(f.id) + ' or record why it will not proceed.') }
    if (f.blocked) { addRisk('task_blocked', 'medium', { type: 'task', id: f.id }, 'Task ' + JSON.stringify(f.id) + ' is pending on ' + f.blockingDependencyCount + ' unmet dependency(ies).'); addStep('wait_for_dependencies', 'normal', { type: 'task', id: f.id }, 'Wait for the unmet dependencies of task ' + JSON.stringify(f.id) + ' or revise its plan.') }
    if (f.retryScheduled) addRisk('retry_scheduled', 'medium', { type: 'task', id: f.id }, 'Task ' + JSON.stringify(f.id) + ' has a recorded retry schedule and is not terminal yet.')
    if (f.status === 'cancelled') { addRisk('task_cancelled', 'low', { type: 'task', id: f.id }, 'Task ' + JSON.stringify(f.id) + ' was cancelled.'); addStep('review_cancelled_task', 'normal', { type: 'task', id: f.id }, 'Confirm that cancelled task ' + JSON.stringify(f.id) + ' was intentionally cancelled and whether its scope is still needed.') }
    if (!suppressTaskActions) {
      if (f.status === 'pending' && !f.blocked) addStep('claim_ready_task', 'normal', { type: 'task', id: f.id }, 'Task ' + JSON.stringify(f.id) + ' is pending and unblocked; ensure it is picked up by a member.')
      if (f.status === 'claimed' || f.status === 'in_progress') addStep('monitor_active_task', 'low', { type: 'task', id: f.id }, 'Task ' + JSON.stringify(f.id) + ' is ' + f.status + '; monitor completion or intervention needs.')
    }
  }
  if (usage.estimatedRequestCount > 0) addStep('reconcile_usage', 'low', { type: 'usage', id: null }, usage.estimatedRequestCount + ' usage request(s) still carry estimates; record reconciled actual usage when available.')
  if (!suppressTaskActions) {
    if (status === 'completed') addStep('review_and_close_run', 'high', { type: 'run', id: rawRunId }, 'All tasks are completed; review deliverables and close the run.')
    else if (status === 'empty') addStep('plan_tasks', 'normal', { type: 'run', id: rawRunId }, 'No tasks are recorded for this run; create or seed a plan.')
  }
  risks.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
  steps.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority])
  const riskBound = bounded(risks, TEAM_REPORT_LIMITS.maxRisks)
  const stepBound = bounded(steps.map(s => s.item), TEAM_REPORT_LIMITS.maxNextSteps)
  const memberBound = bounded(memberFacts, TEAM_REPORT_LIMITS.maxMembers)
  const taskBound = bounded(tasks.map(t => t.fact), TEAM_REPORT_LIMITS.maxTasks)
  const limitations: string[] = [
    'Raw prompts, member outputs, command output, finding text and error messages are deliberately omitted; only bounded, redacted labels, recorded facts and templated explanations are included.',
    'Redaction is pattern-based defense in depth, not a guarantee that every secret in free text is detected.',
    'Duration is derived from recorded timestamps: creation to explicit end, last recorded activity for terminal runs, or the supplied as-of time for non-terminal runs. It is elapsed run age, not active compute time.',
    'Cost USD figures are rate-card estimates from caller-supplied rates and are never billed amounts. Task counts and retries are taken from recorded fields, including all tasks even when the item list is truncated.',
  ]
  const omitted: string[] = []
  if (memberBound.truncated) omitted.push((memberBound.total - memberBound.items.length) + ' member(s)')
  if (taskBound.truncated) omitted.push((taskBound.total - taskBound.items.length) + ' task(s)')
  if (artifacts.summary.truncated) omitted.push((artifacts.summary.total - artifacts.summary.items.length) + ' artifact(s)')
  if (artifacts.summary.commits.truncated) omitted.push((artifacts.summary.commits.total - artifacts.summary.commits.items.length) + ' commit(s)')
  if (artifacts.summary.changedPaths.truncated) omitted.push((artifacts.summary.changedPaths.total - artifacts.summary.changedPaths.items.length) + ' changed path(s)')
  if (riskBound.truncated) omitted.push((riskBound.total - riskBound.items.length) + ' risk(s)')
  if (stepBound.truncated) omitted.push((stepBound.total - stepBound.items.length) + ' next step(s)')
  if (omitted.length > 0) limitations.push('Output bounds omitted ' + omitted.join(', ') + '; totals and truncation flags remain explicit.')
  if (latest > generatedAtMs) limitations.push('Recorded activity exists after the report as-of time; the timeline exposes this clock skew and duration was not allowed to go negative.')
  const report: RunReport = {
    schema: RUN_REPORT_SCHEMA, version: TEAM_REPORTS_VERSION, notice: TEAM_REPORT_NOTICE,
    run: { id: rawRunId, name: teamName, branch, template, objective },
    status, timeline: { generatedAtMs, startedAtMs: createdAtMs, endedAtMs, endedAtSource, durationMs, latestActivityAtMs: latest, clockSkewDetected: latest > generatedAtMs },
    team: { halted, escalated },
    members: { counts: memberCounts, items: memberBound.items, total: memberBound.total, truncated: memberBound.truncated },
    tasks: { counts, items: taskBound.items, total: taskBound.total, truncated: taskBound.truncated },
    retries: normalizedTasks.retries, usage: usage.summary, artifacts: artifacts.summary,
    openRisks: { items: riskBound.items, total: riskBound.total, truncated: riskBound.truncated },
    nextSteps: { items: stepBound.items, total: stepBound.total, truncated: stepBound.truncated }, limitations,
  }
  return report
}

export type ReportMetricDirection = 'higher_is_better' | 'lower_is_better' | 'neutral'
export type ReportMetricAssessment = 'improved' | 'regressed' | 'unchanged' | 'not_assessed' | 'not_comparable'
export interface ReportMetricComparison { readonly key: string; readonly label: string; readonly unit: 'count' | 'ms' | 'tokens' | 'usd'; readonly direction: ReportMetricDirection; readonly baseline: number | null; readonly candidate: number | null; readonly delta: number | null; readonly assessment: ReportMetricAssessment }
export interface ReportTaskStatusChange { readonly taskId: string; readonly subject: string; readonly before: ReportTaskStatus; readonly after: ReportTaskStatus; readonly assessment: 'improved' | 'regressed' | 'changed' }
export interface RunReportComparison {
  readonly schema: typeof RUN_COMPARISON_SCHEMA; readonly version: typeof TEAM_REPORTS_VERSION; readonly notice: string; readonly generatedAtMs: number
  readonly baseline: { readonly label: string; readonly report: RunReport }
  readonly candidate: { readonly label: string; readonly report: RunReport }
  readonly outcome: 'improved' | 'regressed' | 'mixed' | 'unchanged' | 'incomparable'
  readonly taskComparability: { readonly comparable: boolean; readonly reason: string | null; readonly matched: number; readonly onlyBaseline: readonly string[]; readonly onlyCandidate: readonly string[]; readonly statusChanges: readonly ReportTaskStatusChange[] }
  readonly metrics: readonly ReportMetricComparison[]
  readonly caveats: readonly string[]
}
export interface RunComparisonOptions { readonly baselineLabel?: string; readonly candidateLabel?: string }
const COMPARE_OPTION_KEYS = ['baselineLabel', 'candidateLabel'] as const

function assertComparableReport(value: unknown, path: string): asserts value is RunReport {
  if (!isRecord(value) || value.schema !== RUN_REPORT_SCHEMA || value.version !== TEAM_REPORTS_VERSION || !isRecord(value.run) || typeof value.run.id !== 'string' || typeof value.run.name !== 'string' || (value.run.branch !== undefined && value.run.branch !== null && typeof value.run.branch !== 'string') || !isRecord(value.tasks) || !Array.isArray(value.tasks.items) || typeof value.tasks.truncated !== 'boolean' || !isRecord(value.members) || !Array.isArray(value.members.items) || typeof value.members.truncated !== 'boolean' || !isRecord(value.timeline) || typeof value.timeline.generatedAtMs !== 'number' || typeof value.timeline.durationMs !== 'number' || !isRecord(value.retries) || !isRecord(value.usage)) invalid(path, 'must be a run report produced by buildRunReport')
}

/** Compare two already-built run reports. Never mutates either report. */
export function compareRunReports(baselineReport: RunReport, candidateReport: RunReport, options: RunComparisonOptions = {}): RunReportComparison {
  const opts = record(options, 'options')
  rejectUnknown(opts, COMPARE_OPTION_KEYS, 'options')
  assertComparableReport(baselineReport, 'baseline')
  assertComparableReport(candidateReport, 'candidate')
  const defaultLabel = (r: RunReport): string => r.run.branch ?? r.run.id
  const baselineLabel = opts.baselineLabel === undefined ? defaultLabel(baselineReport) : text(opts.baselineLabel, 'options.baselineLabel', TEAM_REPORT_LIMITS.maxId) as string
  const candidateLabel = opts.candidateLabel === undefined ? defaultLabel(candidateReport) : text(opts.candidateLabel, 'options.candidateLabel', TEAM_REPORT_LIMITS.maxId) as string
  const baseMap = new Map<string, ReportTaskRef>()
  const candMap = new Map<string, ReportTaskRef>()
  let collision = false
  for (const task of baselineReport.tasks.items) { if (baseMap.has(task.id)) collision = true; baseMap.set(task.id, task) }
  for (const task of candidateReport.tasks.items) { if (candMap.has(task.id)) collision = true; candMap.set(task.id, task) }
  const onlyBaseline: string[] = []
  const onlyCandidate: string[] = []
  const statusChanges: ReportTaskStatusChange[] = []
  let matched = 0
  for (const id of [...baseMap.keys()].sort(compareText)) {
    const before = baseMap.get(id) as ReportTaskRef; const after = candMap.get(id)
    if (after === undefined) { onlyBaseline.push(id); continue }
    matched += 1
    if (before.status === after.status) continue
    let assessment: ReportTaskStatusChange['assessment'] = 'changed'
    if (after.status === 'completed' && before.status !== 'completed') assessment = 'improved'
    else if (before.status === 'completed' && after.status !== 'completed') assessment = 'regressed'
    statusChanges.push({ taskId: id, subject: after.subject, before: before.status, after: after.status, assessment })
  }
  for (const id of [...candMap.keys()].sort(compareText)) if (!baseMap.has(id)) onlyCandidate.push(id)
  let comparabilityReason: string | null = null
  if (collision) comparabilityReason = 'Task ids collide after redaction or bounding; task-level comparison is not reliable.'
  else if (baselineReport.tasks.truncated || candidateReport.tasks.truncated) comparabilityReason = 'At least one report omitted tasks at its output bound; task sets cannot be confirmed identical.'
  else if (onlyBaseline.length > 0 || onlyCandidate.length > 0) comparabilityReason = 'The two reports contain different task id sets, so an overall better or worse verdict is not meaningful.'
  const comparable = comparabilityReason === null
  const metricRows: { key: string; label: string; unit: ReportMetricComparison['unit']; direction: ReportMetricDirection; baseline: number | null; candidate: number | null }[] = [
    { key: 'tasks.total', label: 'Recorded tasks', unit: 'count', direction: 'neutral', baseline: baselineReport.tasks.counts.total, candidate: candidateReport.tasks.counts.total },
    { key: 'tasks.completed', label: 'Completed tasks', unit: 'count', direction: 'higher_is_better', baseline: baselineReport.tasks.counts.completed, candidate: candidateReport.tasks.counts.completed },
    { key: 'tasks.failed', label: 'Failed tasks', unit: 'count', direction: 'lower_is_better', baseline: baselineReport.tasks.counts.failed, candidate: candidateReport.tasks.counts.failed },
    { key: 'tasks.blocked', label: 'Blocked pending tasks', unit: 'count', direction: 'lower_is_better', baseline: baselineReport.tasks.counts.blocked, candidate: candidateReport.tasks.counts.blocked },
    { key: 'tasks.cancelled', label: 'Cancelled tasks', unit: 'count', direction: 'neutral', baseline: baselineReport.tasks.counts.cancelled, candidate: candidateReport.tasks.counts.cancelled },
    { key: 'retries.automaticScheduled', label: 'Automatic retries scheduled', unit: 'count', direction: 'lower_is_better', baseline: baselineReport.retries.automaticScheduled, candidate: candidateReport.retries.automaticScheduled },
    { key: 'retries.extraAttempts', label: 'Extra attempts beyond the first', unit: 'count', direction: 'lower_is_better', baseline: baselineReport.retries.extraAttempts, candidate: candidateReport.retries.extraAttempts },
    { key: 'retries.tasksWithRetrySignals', label: 'Tasks with retry signals', unit: 'count', direction: 'lower_is_better', baseline: baselineReport.retries.tasksWithRetrySignals, candidate: candidateReport.retries.tasksWithRetrySignals },
    { key: 'duration.durationMs', label: 'Run duration (elapsed recorded age)', unit: 'ms', direction: 'lower_is_better', baseline: baselineReport.timeline.durationMs, candidate: candidateReport.timeline.durationMs },
    { key: 'members.total', label: 'Recorded members', unit: 'count', direction: 'neutral', baseline: baselineReport.members.counts.total, candidate: candidateReport.members.counts.total },
    { key: 'usage.totalTokens', label: 'Total tokens, estimated plus actual records', unit: 'tokens', direction: 'neutral', baseline: checkedAdd(baselineReport.usage.estimated.totalTokens, baselineReport.usage.actual.total.totalTokens, 'usage totals'), candidate: checkedAdd(candidateReport.usage.estimated.totalTokens, candidateReport.usage.actual.total.totalTokens, 'usage totals') },
    { key: 'usage.estimated.totalTokens', label: 'Tokens still recorded as estimates', unit: 'tokens', direction: 'neutral', baseline: baselineReport.usage.estimated.totalTokens, candidate: candidateReport.usage.estimated.totalTokens },
    { key: 'usage.actual.totalTokens', label: 'Tokens recorded as actual', unit: 'tokens', direction: 'neutral', baseline: baselineReport.usage.actual.total.totalTokens, candidate: candidateReport.usage.actual.total.totalTokens },
    { key: 'usage.estimated.costUsd', label: 'Estimated usage rate-card USD', unit: 'usd', direction: 'neutral', baseline: baselineReport.usage.estimated.cost.usdValue, candidate: candidateReport.usage.estimated.cost.usdValue },
    { key: 'usage.actual.costUsd', label: 'Actual usage rate-card USD', unit: 'usd', direction: 'neutral', baseline: baselineReport.usage.actual.total.cost.usdValue, candidate: candidateReport.usage.actual.total.cost.usdValue },
  ]
  const metrics: ReportMetricComparison[] = metricRows.map(row => {
    if (row.baseline === null || row.candidate === null) return { ...row, delta: null, assessment: 'not_comparable' as const }
    const delta = row.candidate - row.baseline
    let assessment: ReportMetricAssessment
    if (row.direction === 'neutral') assessment = 'not_assessed'
    else if (delta === 0) assessment = 'unchanged'
    else if (row.direction === 'higher_is_better') assessment = delta > 0 ? 'improved' : 'regressed'
    else assessment = delta < 0 ? 'improved' : 'regressed'
    return { ...row, delta, assessment }
  })
  let outcome: RunReportComparison['outcome']
  if (!comparable) outcome = 'incomparable'
  else {
    let improved = statusChanges.filter(c => c.assessment === 'improved').length + metrics.filter(m => m.assessment === 'improved').length
    let regressed = statusChanges.filter(c => c.assessment === 'regressed').length + metrics.filter(m => m.assessment === 'regressed').length
    outcome = improved > 0 && regressed > 0 ? 'mixed' : improved > 0 ? 'improved' : regressed > 0 ? 'regressed' : 'unchanged'
  }
  const caveats: string[] = [
    'Outcome labels describe observed differences only. They do not establish that a template, role, model, branch or other change caused the difference.',
    'Duration is elapsed recorded run age, not active compute time; compare runs with similar scope, pauses and approval waits.',
    'USD values are rate-card estimates from rates supplied to each report. Differences can reflect unpriced tokens, changed rates or missing actuals rather than real spend.',
  ]
  if (!comparable) caveats.push('Overall outcome is incomparable: ' + String(comparabilityReason))
  if (statusChanges.length > 0) caveats.push('Task status assessments only classify transitions into or out of completed; other transitions are recorded as changed without an overall better or worse claim.')
  return {
    schema: RUN_COMPARISON_SCHEMA, version: TEAM_REPORTS_VERSION, notice: TEAM_REPORT_COMPARISON_NOTICE, generatedAtMs: Math.max(baselineReport.timeline.generatedAtMs, candidateReport.timeline.generatedAtMs),
    baseline: { label: baselineLabel, report: baselineReport }, candidate: { label: candidateLabel, report: candidateReport }, outcome,
    taskComparability: { comparable, reason: comparabilityReason, matched, onlyBaseline, onlyCandidate, statusChanges }, metrics, caveats,
  }
}

export type ScorecardDimension = 'role' | 'model' | 'template'
export interface ScorecardCohort { readonly target: string; readonly samples: number; readonly completed: number; readonly failed: number; readonly completionRate: number; readonly retriedTasks: number; readonly retryRate: number; readonly totalTaskDurationMs: number; readonly meanTaskDurationMs: number; readonly sufficientSamples: boolean }
export interface ScorecardRecommendation { readonly id: string; readonly scope: ScorecardDimension; readonly target: string; readonly kind: 'review_low_completion' | 'review_retries'; readonly advisory: true; readonly requiresReview: true; readonly autoApply: false; readonly samples: number; readonly reason: string; readonly suggestedAction: string }
export interface TeamScorecardsReport { readonly schema: typeof TEAM_SCORECARDS_SCHEMA; readonly version: typeof TEAM_REPORTS_VERSION; readonly notice: string; readonly generatedAtMs: number; readonly runCount: number; readonly terminalTaskCount: number; readonly minSamples: number; readonly thresholds: { readonly lowCompletionRate: number; readonly highRetryRate: number }; readonly cohorts: { readonly role: readonly ScorecardCohort[]; readonly model: readonly ScorecardCohort[]; readonly template: readonly ScorecardCohort[] }; readonly recommendations: readonly ScorecardRecommendation[]; readonly limitations: readonly string[] }
export interface ScorecardOptions { readonly minSamples?: number }
interface MutableCohort { samples: number; completed: number; failed: number; retriedTasks: number; totalTaskDurationMs: number }
function addCohort(map: Map<string, MutableCohort>, target: string, task: ReportTaskRef): void {
  let c = map.get(target)
  if (c === undefined) { c = { samples: 0, completed: 0, failed: 0, retriedTasks: 0, totalTaskDurationMs: 0 }; map.set(target, c) }
  c.samples += 1
  if (task.status === 'completed') c.completed += 1
  if (task.status === 'failed') c.failed += 1
  if (task.retried === true) c.retriedTasks += 1
  if (Number.isSafeInteger(task.durationMs) && task.durationMs >= 0) c.totalTaskDurationMs = checkedAdd(c.totalTaskDurationMs, task.durationMs, 'scorecard duration')
}
/** Build role/model/template scorecards from terminal task outcomes in one or more reports. Advisory only: no template, configuration or run is changed. */
export function buildTeamScorecards(reports: readonly RunReport[], options: ScorecardOptions = {}): TeamScorecardsReport {
  if (!Array.isArray(reports)) invalid('reports', 'must be an array of run reports')
  if (reports.length === 0) invalid('reports', 'at least one run report is required')
  if (reports.length > TEAM_REPORT_LIMITS.maxScorecardRuns) throw new TeamReportError('limit', 'reports: at most ' + TEAM_REPORT_LIMITS.maxScorecardRuns + ' reports may be aggregated in one scorecard call', 'reports')
  const opts = record(options, 'options')
  rejectUnknown(opts, ['minSamples'], 'options')
  let minSamples = TEAM_SCORECARD_MIN_SAMPLES
  if (opts.minSamples !== undefined) { if (typeof opts.minSamples !== 'number' || !Number.isSafeInteger(opts.minSamples) || opts.minSamples < 1 || opts.minSamples > 100000) invalid('options.minSamples', 'must be a positive safe integer of at most 100000'); minSamples = opts.minSamples }
  const seenRuns = new Set<string>()
  for (let i = 0; i < reports.length; i += 1) {
    const r: unknown = reports[i]
    if (!isRecord(r) || r.schema !== RUN_REPORT_SCHEMA || r.version !== TEAM_REPORTS_VERSION) invalid('reports[' + i + ']', 'must be a run report produced by buildRunReport')
    const typed = r as unknown as RunReport
    if (!isRecord(typed.run) || typeof typed.run.id !== 'string' || !isRecord(typed.tasks) || !Array.isArray(typed.tasks.items) || !isRecord(typed.members) || !Array.isArray(typed.members.items) || typeof typed.timeline?.generatedAtMs !== 'number') invalid('reports[' + i + ']', 'has an invalid run report shape')
    if (seenRuns.has(typed.run.id)) invalid('reports[' + i + '].run.id', 'duplicates an earlier run id')
    seenRuns.add(typed.run.id)
  }
  const ordered = [...reports].sort((a, b) => compareText(a.run.id, b.run.id))
  const roles = new Map<string, MutableCohort>(); const models = new Map<string, MutableCohort>(); const templates = new Map<string, MutableCohort>()
  let generatedAtMs = 0; let terminalTaskCount = 0
  const limitations: string[] = [
    'Only tasks with status completed or failed contribute samples. Pending, claimed, in-progress and cancelled tasks are excluded.',
    'Role and model attribution joins the task assignee label to that report member list. Tasks with no assignee or an omitted/unknown member are grouped as unattributed.',
    'Completion and retry rates are observational descriptions of recorded tasks, not causal estimates of member, model or template quality; sample counts can be small and workloads differ.',
    'Recommendations are advisory text for human review only. This engine never changes templates, member configuration, routing or runs.',
  ]
  let anyTaskTruncated = false; let anyMemberTruncated = false
  for (const report of ordered) {
    if (report.timeline.generatedAtMs > generatedAtMs) generatedAtMs = report.timeline.generatedAtMs
    if (report.tasks.truncated) anyTaskTruncated = true
    if (report.members.truncated) anyMemberTruncated = true
    const members = new Map<string, ReportMemberFact>()
    for (const member of report.members.items) members.set(member.name, member)
    for (const task of report.tasks.items) {
      if (task.status !== 'completed' && task.status !== 'failed') continue
      terminalTaskCount += 1
      const member = task.assignee === null ? undefined : members.get(task.assignee)
      const role = member === undefined || member.role.length === 0 ? 'unattributed' : member.role
      const model = member === undefined || member.model.length === 0 ? 'unattributed' : member.model
      addCohort(roles, role, task); addCohort(models, model, task); addCohort(templates, report.run.template.name || 'custom', task)
    }
  }
  for (const [dimension, map] of [['role', roles], ['model', models], ['template', templates]] as const) {
    if (map.size > TEAM_REPORT_LIMITS.maxCohortsPerDimension) throw new TeamReportError('limit', 'cohorts.' + dimension + ': more than ' + TEAM_REPORT_LIMITS.maxCohortsPerDimension + ' distinct cohorts; narrow the report set', 'cohorts.' + dimension)
  }
  if (anyTaskTruncated) limitations.push('At least one report omitted tasks at its output bound; scorecards use only the reported task items and may undercount outcomes.')
  if (anyMemberTruncated) limitations.push('At least one report omitted members at its output bound; some assignees may be grouped as unattributed.')
  const recommendations: ScorecardRecommendation[] = []
  const finalize = (dimension: ScorecardDimension, map: Map<string, MutableCohort>): ScorecardCohort[] => {
    return [...map.keys()].sort(compareText).map(target => {
      const c = map.get(target) as MutableCohort
      const completionRate = round6(c.completed / c.samples); const retryRate = round6(c.retriedTasks / c.samples)
      const sufficientSamples = c.samples >= minSamples
      if (sufficientSamples && completionRate < TEAM_SCORECARD_THRESHOLDS.lowCompletionRate) recommendations.push({ id: dimension + ':review_low_completion:' + target, scope: dimension, target, kind: 'review_low_completion', advisory: true, requiresReview: true, autoApply: false, samples: c.samples, reason: 'Observed completion rate ' + completionRate.toFixed(4) + ' across ' + c.samples + ' terminal task sample(s) is below the advisory threshold ' + TEAM_SCORECARD_THRESHOLDS.lowCompletionRate + '.', suggestedAction: 'Review task clarity, workload fit and support for this cohort. Any change to templates, roles or model routing requires explicit human approval and validation.' })
      if (sufficientSamples && retryRate > TEAM_SCORECARD_THRESHOLDS.highRetryRate) recommendations.push({ id: dimension + ':review_retries:' + target, scope: dimension, target, kind: 'review_retries', advisory: true, requiresReview: true, autoApply: false, samples: c.samples, reason: 'Observed retry-signal rate ' + retryRate.toFixed(4) + ' across ' + c.samples + ' terminal task sample(s) is above the advisory threshold ' + TEAM_SCORECARD_THRESHOLDS.highRetryRate + '.', suggestedAction: 'Review why tasks needed extra attempts or recorded retries in this cohort. Any change to templates, roles or model routing requires explicit human approval and validation.' })
      return { target, samples: c.samples, completed: c.completed, failed: c.failed, completionRate, retriedTasks: c.retriedTasks, retryRate, totalTaskDurationMs: c.totalTaskDurationMs, meanTaskDurationMs: Math.round(c.totalTaskDurationMs / c.samples), sufficientSamples }
    })
  }
  const roleCohorts = finalize('role', roles); const modelCohorts = finalize('model', models); const templateCohorts = finalize('template', templates)
  return { schema: TEAM_SCORECARDS_SCHEMA, version: TEAM_REPORTS_VERSION, notice: TEAM_SCORECARD_NOTICE, generatedAtMs, runCount: ordered.length, terminalTaskCount, minSamples, thresholds: { lowCompletionRate: TEAM_SCORECARD_THRESHOLDS.lowCompletionRate, highRetryRate: TEAM_SCORECARD_THRESHOLDS.highRetryRate }, cohorts: { role: roleCohorts, model: modelCohorts, template: templateCohorts }, recommendations, limitations }
}

export type ReportDocumentKind = 'run' | 'comparison' | 'scorecards'
export interface ReportViewMetadataEntry { readonly key: string; readonly label: string; readonly value: string }
export interface ReportViewColumn { readonly key: string; readonly label: string; readonly align: 'left' | 'right' }
export interface ReportViewTable { readonly columns: readonly ReportViewColumn[]; readonly rows: readonly (readonly (string | number | null)[])[] }
export interface ReportViewSection { readonly id: string; readonly heading: string; readonly paragraphs: readonly string[]; readonly bullets: readonly string[]; readonly table: ReportViewTable | null }
export interface ReportViewDocument {
  readonly schema: typeof TEAM_REPORT_VIEW_SCHEMA; readonly version: typeof TEAM_REPORTS_VERSION; readonly kind: ReportDocumentKind
  readonly title: string; readonly subtitle: string; readonly notice: string; readonly generatedAtMs: number
  readonly metadata: readonly ReportViewMetadataEntry[]; readonly sections: readonly ReportViewSection[]
  readonly exports: { readonly markdown: { readonly mediaType: 'text/markdown'; readonly deterministic: true }; readonly json: { readonly mediaType: 'application/json'; readonly deterministic: true }; readonly pdf: { readonly mediaType: 'application/pdf'; readonly producedByEngine: false; readonly note: string } }
}
export type ReportDocument = RunReport | RunReportComparison | TeamScorecardsReport

function section(id: string, heading: string, paragraphs: readonly string[] = [], bullets: readonly string[] = [], table: ReportViewTable | null = null): ReportViewSection { return { id, heading, paragraphs, bullets, table } }
function textTable(columns: readonly { key: string; label: string; align?: 'left' | 'right' }[], rows: readonly (readonly (string | number | null)[])[]): ReportViewTable { return { columns: columns.map(c => ({ key: c.key, label: c.label, align: c.align ?? 'left' })), rows } }
function meta(key: string, label: string, value: string | number | null): ReportViewMetadataEntry { return { key, label, value: value === null ? 'not recorded' : String(value) } }
function reportKind(document: unknown): ReportDocumentKind {
  if (!isRecord(document)) invalid('document', 'must be a run report, comparison or scorecard object')
  if (document.version !== TEAM_REPORTS_VERSION) invalid('document.version', 'unsupported report version')
  if (document.schema === RUN_REPORT_SCHEMA) return 'run'
  if (document.schema === RUN_COMPARISON_SCHEMA) return 'comparison'
  if (document.schema === TEAM_SCORECARDS_SCHEMA) return 'scorecards'
  invalid('document.schema', 'is not a run report, comparison or scorecard schema'); throw new TeamReportError('invalid_input', 'unreachable', 'document')
}
function runUsageRow(scope: string, b: ReportCostBreakdown): (string | number | null)[] { return [scope, b.requestCount, b.totalTokens, b.pricedTokens, b.unpricedTokens, b.cost.usdExact ?? 'not priced', b.cost.ratesConfigured ? (b.cost.complete ? 'complete' : b.cost.lowerBound ? 'lower bound' : 'incomplete') : 'no rates configured'] }
function runView(report: RunReport): ReportViewDocument {
  const tasks = report.tasks; const members = report.members; const u = report.usage
  const exportBase = { markdown: { mediaType: 'text/markdown', deterministic: true }, json: { mediaType: 'application/json', deterministic: true } } as const
  return {
    schema: TEAM_REPORT_VIEW_SCHEMA, version: TEAM_REPORTS_VERSION, kind: 'run', title: 'Run report: ' + report.run.name, subtitle: report.run.id, notice: report.notice, generatedAtMs: report.timeline.generatedAtMs,
    metadata: [
      meta('runId', 'Run id', report.run.id), meta('status', 'Status', report.status), meta('objective', 'Objective', report.run.objective), meta('team', 'Team', report.run.name), meta('branch', 'Branch', report.run.branch), meta('template', 'Template', report.run.template.name + (report.run.template.version === null ? '' : ' (version ' + report.run.template.version + ')')),
      meta('generatedAtMs', 'Generated at (UTC ms)', report.timeline.generatedAtMs), meta('startedAtMs', 'Started at (UTC ms)', report.timeline.startedAtMs), meta('endedAtMs', 'Ended at (UTC ms)', report.timeline.endedAtMs), meta('endedAtSource', 'End time source', report.timeline.endedAtSource), meta('durationMs', 'Duration (elapsed recorded age, ms)', report.timeline.durationMs), meta('halted', 'Halted', report.team.halted ? 'yes' : 'no'), meta('escalated', 'Escalated', report.team.escalated ? 'yes' : 'no'),
    ],
    sections: [
      section('members', 'Members and roles', [], [], textTable([{ key: 'name', label: 'Member' }, { key: 'role', label: 'Role' }, { key: 'provider', label: 'Provider' }, { key: 'model', label: 'Model' }, { key: 'status', label: 'Status' }, { key: 'fallback', label: 'Fallback active' }, { key: 'flags', label: 'Flags' }], members.items.map(m => [m.name, m.role, m.provider, m.model, m.status, m.fallbackActive ? 'yes' : 'no', [m.hasRecordedError ? 'error recorded' : '', m.stopping ? 'stopping' : ''].filter(Boolean).join(', ') || 'none']))),
      section('tasks', 'Tasks', ['Completed: ' + tasks.counts.completed + ' of ' + tasks.counts.total + '. Blocked: ' + tasks.counts.blocked + '. Failed: ' + tasks.counts.failed + '. Cancelled: ' + tasks.counts.cancelled + '.'], [], textTable([{ key: 'id', label: 'Task' }, { key: 'subject', label: 'Subject' }, { key: 'status', label: 'Status' }, { key: 'kind', label: 'Kind' }, { key: 'assignee', label: 'Assignee' }, { key: 'attempts', label: 'Attempts', align: 'right' }, { key: 'retryCount', label: 'Scheduled retries', align: 'right' }, { key: 'blockingDependencies', label: 'Blocking dependencies' }, { key: 'verdict', label: 'Verdict' }, { key: 'unresolvedFindings', label: 'Unresolved findings', align: 'right' }, { key: 'changedFileCount', label: 'Changed files', align: 'right' }, { key: 'durationMs', label: 'Duration (ms)', align: 'right' }], tasks.items.map(t => [t.id, t.subject, t.status, t.kind ?? '', t.assignee ?? 'unassigned', t.attempts, t.retryCount, t.blockingDependencies.join(', '), t.verdict ?? '', t.unresolvedFindings, t.changedFileCount, t.durationMs]))),
      section('retries', 'Retries', [], ['Automatic retries scheduled: ' + report.retries.automaticScheduled + '.', 'Extra attempts beyond the first: ' + report.retries.extraAttempts + '.', 'Tasks with retry signals: ' + report.retries.tasksWithRetrySignals + '.', 'Pending scheduled retries: ' + report.retries.pendingScheduled + '.']),
      section('usage', 'Token and cost accounting', [u.costNotice], u.caveats.map(c => c.message), textTable([{ key: 'scope', label: 'Usage scope' }, { key: 'requests', label: 'Records', align: 'right' }, { key: 'totalTokens', label: 'Tokens', align: 'right' }, { key: 'pricedTokens', label: 'Priced tokens', align: 'right' }, { key: 'unpricedTokens', label: 'Unpriced tokens', align: 'right' }, { key: 'usd', label: 'Rate-card USD estimate' }, { key: 'completeness', label: 'Completeness' }], [runUsageRow('Estimated records', u.estimated), runUsageRow('Actual records (total)', u.actual.total), runUsageRow('Actual - host adapter', u.actual.host), runUsageRow('Actual - provider adapter', u.actual.provider), runUsageRow('Actual - unverified manual', u.actual.unverified)])),
      section('risks', 'Open risks', ['Derived from recorded facts; suggestions do not change the run.'], report.openRisks.items.map(r => r.severity.toUpperCase() + ' [' + r.code + '] ' + (r.target.id === null ? '' : '(' + r.target.type + ' ' + r.target.id + ') ') + r.message)),
      section('nextSteps', 'Suggested next steps', [], report.nextSteps.items.map(n => n.priority.toUpperCase() + ': ' + n.message + (n.target.id === null ? '' : ' (target: ' + n.target.type + ' ' + n.target.id + ')'))),
      section('artifacts', 'Artifacts, commits and changed paths', [], [
        ...report.artifacts.items.map(a => 'Artifact [' + a.kind + '] ' + a.title + (a.sha256 === null ? ' (no sha256 recorded)' : ' (sha256 ' + a.sha256 + ')')),
        ...report.artifacts.commits.items.map(c => 'Commit ' + c.sha + (c.repo === null ? '' : ' in ' + c.repo) + (c.summary === null ? '' : ': ' + c.summary)),
        ...report.artifacts.changedPaths.items.map(p => 'Changed path: ' + p),
      ]),
      section('limitations', 'Limitations', report.limitations),
    ], exports: exportBase as ReportViewDocument['exports'],
  }
}
function comparisonView(c: RunReportComparison): ReportViewDocument {
  const b = c.baseline; const k = c.candidate; const tc = c.taskComparability
  return {
    schema: TEAM_REPORT_VIEW_SCHEMA, version: TEAM_REPORTS_VERSION, kind: 'comparison', title: 'Run comparison', subtitle: b.label + ' compared with ' + k.label, notice: c.notice, generatedAtMs: c.generatedAtMs,
    metadata: [meta('baseline', 'Baseline', b.label), meta('candidate', 'Candidate', k.label), meta('outcome', 'Observed outcome', c.outcome), meta('comparable', 'Task sets comparable', tc.comparable ? 'yes' : 'no'), meta('matchedTasks', 'Matched tasks', tc.matched), meta('generatedAtMs', 'Generated at (UTC ms)', c.generatedAtMs)],
    sections: [
      section('comparability', 'Task-set comparability', [tc.reason ?? 'Task id sets and sampling bounds permit a descriptive overall comparison.'], [], textTable([{ key: 'group', label: 'Task group' }, { key: 'tasks', label: 'Tasks' }], [['Matched', tc.matched], ['Only in baseline', tc.onlyBaseline.join(', ') || 'none'], ['Only in candidate', tc.onlyCandidate.join(', ') || 'none']])),
      section('metrics', 'Metric deltas', ['Delta is candidate minus baseline. Neutral metrics are reported without a better or worse label.'], [], textTable([{ key: 'metric', label: 'Metric' }, { key: 'unit', label: 'Unit' }, { key: 'direction', label: 'Preferred direction' }, { key: 'baseline', label: 'Baseline', align: 'right' }, { key: 'candidate', label: 'Candidate', align: 'right' }, { key: 'delta', label: 'Delta', align: 'right' }, { key: 'assessment', label: 'Assessment' }], c.metrics.map(m => [m.label, m.unit, m.direction.replace(/_/g, ' '), m.baseline, m.candidate, m.delta, m.assessment.replace(/_/g, ' ')]))),
      section('statusChanges', 'Task status changes', tc.statusChanges.length === 0 ? ['No status changes among matched tasks.'] : [], [], tc.statusChanges.length === 0 ? null : textTable([{ key: 'taskId', label: 'Task' }, { key: 'subject', label: 'Subject' }, { key: 'before', label: 'Baseline status' }, { key: 'after', label: 'Candidate status' }, { key: 'assessment', label: 'Assessment' }], tc.statusChanges.map(t => [t.taskId, t.subject, t.before, t.after, t.assessment]))),
      section('caveats', 'Interpretation caveats', c.caveats),
    ], exports: { markdown: { mediaType: 'text/markdown', deterministic: true }, json: { mediaType: 'application/json', deterministic: true }, pdf: { mediaType: 'application/pdf', producedByEngine: false, note: 'Render this structured view in a client PDF exporter; this engine emits no PDF binary.' } },
  }
}
function scorecardsView(s: TeamScorecardsReport): ReportViewDocument {
  const cohortTable = (dimension: ScorecardDimension, cohorts: readonly ScorecardCohort[]): ReportViewSection => section('cohorts-' + dimension, dimension.charAt(0).toUpperCase() + dimension.slice(1) + ' scorecards', [], [], textTable([{ key: 'target', label: dimension.charAt(0).toUpperCase() + dimension.slice(1) }, { key: 'samples', label: 'Samples', align: 'right' }, { key: 'completed', label: 'Completed', align: 'right' }, { key: 'failed', label: 'Failed', align: 'right' }, { key: 'completionRate', label: 'Completion rate', align: 'right' }, { key: 'retriedTasks', label: 'Tasks with retry signals', align: 'right' }, { key: 'retryRate', label: 'Retry-signal rate', align: 'right' }, { key: 'meanTaskDurationMs', label: 'Mean task duration (ms)', align: 'right' }, { key: 'sufficientSamples', label: 'Sufficient samples' }], cohorts.map(c => [c.target, c.samples, c.completed, c.failed, c.completionRate, c.retriedTasks, c.retryRate, c.meanTaskDurationMs, c.sufficientSamples ? 'yes' : 'no'])))
  return {
    schema: TEAM_REPORT_VIEW_SCHEMA, version: TEAM_REPORTS_VERSION, kind: 'scorecards', title: 'Role, model and template scorecards', subtitle: s.runCount + ' run(s), ' + s.terminalTaskCount + ' terminal task(s)', notice: s.notice, generatedAtMs: s.generatedAtMs,
    metadata: [meta('runs', 'Aggregated runs', s.runCount), meta('terminalTasks', 'Terminal task samples', s.terminalTaskCount), meta('minSamples', 'Minimum samples for a recommendation', s.minSamples), meta('lowCompletionRate', 'Low completion threshold', s.thresholds.lowCompletionRate), meta('highRetryRate', 'High retry-signal threshold', s.thresholds.highRetryRate), meta('generatedAtMs', 'Generated at (UTC ms)', s.generatedAtMs)],
    sections: [
      cohortTable('role', s.cohorts.role), cohortTable('model', s.cohorts.model), cohortTable('template', s.cohorts.template),
      section('recommendations', 'Advisory recommendations for human review', ['Recommendations are advisory only. They never alter templates, routing, members or runs; approval is required before any change.'], s.recommendations.map(r => r.scope + ' ' + r.target + ' [' + r.kind + ', ' + r.samples + ' samples]: ' + r.reason + ' Suggested review: ' + r.suggestedAction)),
      section('limitations', 'Limitations', s.limitations),
    ], exports: { markdown: { mediaType: 'text/markdown', deterministic: true }, json: { mediaType: 'application/json', deterministic: true }, pdf: { mediaType: 'application/pdf', producedByEngine: false, note: 'Render this structured view in a client PDF exporter; this engine emits no PDF binary.' } },
  }
}
/** Build a redacted, bounded, frontend-oriented render model. PDF export is deliberately a client rendering concern; this engine never produces PDF bytes. */
export function buildReportView(document: ReportDocument): ReportViewDocument {
  const kind = reportKind(document)
  if (kind === 'run') return runView(document as RunReport)
  if (kind === 'comparison') return comparisonView(document as RunReportComparison)
  return scorecardsView(document as TeamScorecardsReport)
}
function markdownText(value: string): string { return value.replace(/([\\`*_[\]<>|#])/g, '\\$1') }
function markdownCell(value: string | number | null): string { return value === null ? 'not recorded' : markdownText(String(value)) }
function markdownTable(table: ReportViewTable): string[] {
  if (table.rows.length === 0) return ['_None recorded._']
  const out: string[] = []
  out.push('| ' + table.columns.map(c => markdownText(c.label)).join(' | ') + ' |')
  out.push('| ' + table.columns.map(c => c.align === 'right' ? '---:' : '---').join(' | ') + ' |')
  for (const row of table.rows) out.push('| ' + row.map(cell => markdownCell(cell)).join(' | ') + ' |')
  return out
}
/** Render a previously built view model as deterministic GitHub-flavored Markdown. All report text is escaped so recorded prompts or paths cannot inject Markdown or HTML. */
export function renderReportViewMarkdown(view: ReportViewDocument): string {
  if (!isRecord(view) || view.schema !== TEAM_REPORT_VIEW_SCHEMA || view.version !== TEAM_REPORTS_VERSION) invalid('view', 'must be a report view built by buildReportView')
  const lines: string[] = ['# ' + markdownText(view.title), '', '`' + String(view.subtitle).replace(/`/g, '') + '`', '', '> ' + markdownText(view.notice), '']
  if (view.metadata.length > 0) { lines.push('## Summary', ''); for (const entry of view.metadata) lines.push('- **' + markdownText(entry.label) + '**: ' + markdownText(entry.value)); lines.push('') }
  for (const s of view.sections) {
    lines.push('## ' + markdownText(s.heading), '')
    for (const p of s.paragraphs) lines.push(markdownText(p), '')
    if (s.bullets.length > 0) { for (const b of s.bullets) lines.push('- ' + markdownText(b)); lines.push('') }
    if (s.table !== null) { lines.push(...markdownTable(s.table), '') }
  }
  return lines.join('\n').replace(/\n+$/, '\n')
}
/** Deterministic pretty JSON export for a run report, comparison or scorecard. Pure: no clock, no filesystem, no network. */
export function renderReportJson(document: ReportDocument): string { reportKind(document); return JSON.stringify(document, null, 2) + '\n' }
/** Deterministic Markdown export for a run report, comparison or scorecard. */
export function renderReportMarkdown(document: ReportDocument): string { return renderReportViewMarkdown(buildReportView(document)) }
