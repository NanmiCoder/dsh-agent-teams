/**
 * AgentTeams v0.4 team insights engine.
 *
 * Pure analysis over caller-supplied team snapshots (live TeamState values and
 * archived TeamState values), trace records and a usage-ledger report. This
 * module never reads or edits team state, templates, models, routes, budgets or
 * gates. Recommendations are deterministic advisory text only.
 *
 * Privacy: raw team ids, member ids/names, task ids/subjects/descriptions,
 * prompts, outputs, errors and free-form metadata never enter the report.
 * Reports contain only redacted/truncated labels, opaque hashed run ids,
 * numeric aggregates and fixed-vocabulary failure kinds.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { redactTraceString } from './trace-store.ts'
import { discardIncompleteLockFile, isLockContentionError, reclaimStaleLockFile, releaseOwnedLockFile, retryLockFilesystemOperation } from './file-lock.ts'
import type { TokenCategoryCounts } from './resource-governor.ts'

export const INSIGHTS_SCHEMA = 'agent-teams-insights'
export const INSIGHTS_VERSION = 1
export const INSIGHTS_RECORD_SCHEMA = 'agent-teams-insights-record'
export const INSIGHTS_RECORD_VERSION = 1
export const INSIGHTS_DEFAULT_MIN_SAMPLES = 5
export const INSIGHTS_DEFAULT_MAX_RECORD_BYTES = 16 * 1024 * 1024
export const INSIGHTS_MAX_TIME_MS = 253_402_300_799_999
export const INSIGHTS_COST_KIND = 'rate_card_estimate'
export const INSIGHTS_COST_CURRENCY = 'USD'

/** Heuristic advisory triggers. None of these values changes orchestration state. */
export const INSIGHTS_RECOMMENDATION_THRESHOLDS = Object.freeze({
  /** Minimum completion-rate difference (best minus worst) for a model trial suggestion. */
  modelCompletionGap: 0.2,
  /** Role cohorts below this run completion rate receive a staffing review suggestion. */
  lowRoleCompletionRate: 0.75,
  /** Mean wall duration at or above this (30 minutes) may motivate a task-split review. */
  longRunMeanMs: 30 * 60 * 1000,
})

export type InsightsErrorCode = 'invalid_input' | 'invalid_config' | 'corrupt_store' | 'lock_timeout'

export class InsightsError extends Error {
  readonly code: InsightsErrorCode
  readonly path?: string

  constructor(code: InsightsErrorCode, message: string, path?: string) {
    super(path === undefined ? message : path + ': ' + message)
    this.name = 'InsightsError'
    this.code = code
    if (path !== undefined) this.path = path
  }
}

export type InsightsOutcome = 'completed' | 'failed' | 'cancelled' | 'incomplete'
export type InsightsCostReason = 'estimated_usage' | 'unpriced_tokens' | 'no_explicit_rates'
export type InsightsRecommendationKind = 'model_switch' | 'role_staffing' | 'gate_review' | 'task_split'
export type InsightsRecommendationPriority = 'high' | 'medium' | 'low'

/** Redacted, length-bounded, user-facing label or fixed-vocabulary failure kind. */
export interface InsightsCaveat {
  readonly code: string
  readonly message: string
}

/** Same honesty fields as the usage ledger's rate-card estimate, computed for a scoped subset. */
export interface InsightsCostEvidence {
  readonly kind: typeof INSIGHTS_COST_KIND
  /** Always false: rate-card arithmetic is never a bill. */
  readonly isBilled: false
  readonly currency: typeof INSIGHTS_COST_CURRENCY
  readonly valueUsd: number | null
  readonly exactUsd: string | null
  readonly ratesConfigured: boolean
  readonly complete: boolean
  readonly lowerBound: boolean
  readonly incompleteReasons: readonly InsightsCostReason[]
  readonly unpricedTokens: number
  readonly pricedTokens: number
  readonly estimatedRequestCount: number
  readonly actualRequestCount: number
}

export interface InsightsTokenSummary {
  readonly requestCount: number
  readonly actualRequestCount: number
  readonly estimatedRequestCount: number
  readonly totalTokens: number
  readonly tokensByCategory: TokenCategoryCounts
  readonly tokensFromActual: number
  readonly tokensFromEstimate: number
  readonly unpricedTokens: number
  readonly pricedTokens: number
  readonly cost: InsightsCostEvidence
}

export interface InsightsOutcomeSummary {
  readonly completed: number
  readonly failed: number
  readonly cancelled: number
  readonly incomplete: number
}

export interface InsightsTaskCounts {
  readonly total: number
  readonly completed: number
  readonly failed: number
  readonly cancelled: number
  /** pending, claimed and in_progress tasks. */
  readonly open: number
}

export interface InsightsWallSummary {
  readonly totalMs: number
  /** Suppressed (null) below minSamples. */
  readonly meanMs: number | null
  /** Suppressed (null) below minSamples. */
  readonly medianMs: number | null
}

export interface InsightsRetrySummary {
  readonly traceRetryEvents: number
  readonly snapshotRetrySignals: number
  /** traceRetryEvents + snapshotRetrySignals; sources may describe the same retry. */
  readonly observedRetrySignals: number
  /** observedRetrySignals / runs; suppressed below minSamples. */
  readonly retriesPerRun: number | null
}

export interface InsightsApprovalSummary {
  readonly approved: number
  readonly denied: number
  readonly expired: number
  readonly pending: number
  readonly other: number
}

export interface InsightsFailureKindCount {
  readonly kind: string
  readonly count: number
}

export interface InsightsCohortMetrics {
  readonly runs: number
  readonly outcomes: InsightsOutcomeSummary
  /** completed runs / runs; null below minSamples or when runs is zero. */
  readonly completionRate: number | null
  readonly tasks: InsightsTaskCounts
  /** completed tasks / total tasks; null below minSamples or when there are no tasks. */
  readonly taskCompletionRate: number | null
  readonly wallMs: InsightsWallSummary
  readonly retries: InsightsRetrySummary
  readonly approvals: InsightsApprovalSummary
  readonly failureKinds: readonly InsightsFailureKindCount[]
  readonly tokens: InsightsTokenSummary
}

export interface InsightsTemplateCohort extends InsightsCohortMetrics {
  readonly template: string
  readonly meetsMinSamples: boolean
  readonly caveats: readonly string[]
}

export interface InsightsMemberSummary {
  /** Member-run observations across runs containing this role. Overlapping runs are counted per role. */
  readonly observations: number
  readonly idle: number
  readonly working: number
  readonly removed: number
}

export interface InsightsRoleCohort extends InsightsCohortMetrics {
  readonly role: string
  readonly meetsMinSamples: boolean
  readonly members: InsightsMemberSummary
  /**
   * Ledger requests carry no member id. Requests are attributed to a role only
   * when their model maps to exactly one role among that run's member models.
   */
  readonly usageAttribution: {
    readonly attributedRequests: number
    readonly unattributedTeamRequests: number
  }
  readonly caveats: readonly string[]
}

export interface InsightsModelCohort extends InsightsCohortMetrics {
  readonly model: string
  readonly meetsMinSamples: boolean
  readonly caveats: readonly string[]
}

export interface InsightsCohorts {
  readonly templates: readonly InsightsTemplateCohort[]
  readonly roles: readonly InsightsRoleCohort[]
  readonly models: readonly InsightsModelCohort[]
}

export interface InsightsRunSummary {
  /** Stable opaque pseudonym: sha256 domain + raw teamId, first 16 hex chars. Not reversible encryption. */
  readonly runId: string
  readonly template: string
  readonly origin: 'archived' | 'live'
  readonly outcome: InsightsOutcome
  readonly success: boolean
  /** End = latest task updatedAt, clamped to createdAt on clock skew. Never negative. */
  readonly wallMs: number
  readonly timestampSkew: boolean
  readonly tasks: InsightsTaskCounts
  readonly retries: InsightsRetrySummary
  readonly approvals: InsightsApprovalSummary
  readonly failureKinds: readonly InsightsFailureKindCount[]
  readonly tokens: InsightsTokenSummary
  readonly traceEventCount: number
  readonly usageRequestCount: number
  readonly caveats: readonly string[]
}

export interface InsightsRecommendationEvidence {
  readonly runs: number
  readonly completionRate: number | null
  readonly other?: {
    readonly label: string
    readonly runs: number
    readonly completionRate: number | null
  }
  readonly retries?: number
  readonly deniedApprovals?: number
  readonly expiredApprovals?: number
  readonly meanWallMs?: number | null
  readonly failedTasks?: number
  readonly cancelledTasks?: number
}

export interface InsightsRecommendation {
  /** Stable content-derived id; same evidence yields the same id across reports. */
  readonly id: string
  readonly kind: InsightsRecommendationKind
  readonly priority: InsightsRecommendationPriority
  /** Always true: this is a suggestion, never an applied change. */
  readonly advisory: true
  readonly requiresReview: true
  readonly target: {
    readonly dimension: 'model' | 'role' | 'template'
    readonly label: string
  }
  readonly summary: string
  readonly evidence: InsightsRecommendationEvidence
  readonly caveats: readonly string[]
}

export interface InsightsEvidenceCounts {
  readonly trace: {
    readonly seen: number
    readonly countedForIncludedRuns: number
    readonly ignoredUnmatchedOrExcluded: number
    readonly rejected: number
    readonly runsWithoutTrace: number
  }
  readonly usage: {
    readonly provided: boolean
    readonly requestsSeen: number
    readonly requestsIncluded: number
    readonly ignoredUnmatchedOrExcluded: number
    readonly rejected: number
    readonly duplicateRequests: number
    readonly runsWithoutUsage: number
    readonly roleAttributedRequests: number
    readonly roleUnattributedRequests: number
  }
}

export interface InsightsSummary {
  readonly snapshotsSeen: number
  readonly snapshotsIncluded: number
  readonly excluded: {
    readonly stagedOrEmpty: number
    readonly inFlight: number
    readonly malformed: number
    readonly duplicateTeam: number
  }
  readonly outcomes: InsightsOutcomeSummary
  readonly runs: number
  readonly completionRate: number | null
  readonly tasks: InsightsTaskCounts
  readonly taskCompletionRate: number | null
  readonly wallMs: InsightsWallSummary
  readonly retries: InsightsRetrySummary
  readonly approvals: InsightsApprovalSummary
  readonly failureKinds: readonly InsightsFailureKindCount[]
  readonly tokens: InsightsTokenSummary
  readonly evidence: InsightsEvidenceCounts
}

export interface InsightsReport {
  readonly schema: typeof INSIGHTS_SCHEMA
  readonly version: typeof INSIGHTS_VERSION
  readonly generatedAtMs: number
  /** Always true: producing a report has no side effects on state. */
  readonly readOnly: true
  /** Always true: recommendations never self-apply. */
  readonly advisoryOnly: true
  readonly config: { readonly minSamples: number }
  readonly summary: InsightsSummary
  readonly cohorts: InsightsCohorts
  readonly runs: readonly InsightsRunSummary[]
  readonly recommendations: readonly InsightsRecommendation[]
  readonly caveats: readonly InsightsCaveat[]
}

/** Minimal trace-event shape consumed here; TraceRecord/TraceEvent values are assignable. */
export interface InsightsTraceEventLike {
  readonly kind?: unknown
  readonly teamId?: unknown
  readonly memberId?: unknown
  readonly model?: unknown
  readonly errorCode?: unknown
  readonly decision?: unknown
  readonly at?: unknown
  readonly status?: unknown
}

/** Raw TeamState is accepted as a live snapshot; wrap archived snapshots with archived:true. */
export interface InsightsSnapshotEnvelope {
  readonly team: unknown
  readonly archived?: boolean
}

export interface InsightsInput {
  readonly snapshots: readonly unknown[]
  readonly traces?: readonly InsightsTraceEventLike[] | null
  readonly usage?: unknown
  /** Explicit per-model USD rates; required for scoped/global cost evidence. */
  readonly modelRates?: Readonly<Record<string, unknown>> | null
  readonly minSamples?: number
  /** Supply for reproducible serialized reports; defaults to Date.now(). */
  readonly generatedAtMs?: number
}

export interface StoredInsightsRecord {
  readonly schema: typeof INSIGHTS_RECORD_SCHEMA
  readonly version: typeof INSIGHTS_RECORD_VERSION
  readonly revision: number
  readonly savedAtMs: number
  readonly digest: { readonly algorithm: 'sha256'; readonly value: string }
  readonly report: InsightsReport
}

export interface InsightsStoreOptions {
  readonly dir: string
  readonly maxRecordBytes?: number
  readonly lockTimeoutMs?: number
  readonly lockStaleMs?: number
}

export interface InsightsSaveResult {
  readonly revision: number
  readonly savedAtMs: number
  readonly digest: { readonly algorithm: 'sha256'; readonly value: string }
  readonly bytes: number
  readonly path: string
}

// ---------------------------------------------------------------------------
// Small validation, formatting and redaction helpers
// ---------------------------------------------------------------------------

function fail(code: InsightsErrorCode, message: string, path?: string): never {
  throw new InsightsError(code, message, path)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPosSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isTimestamp(value: unknown): value is number {
  return isNonNegSafeInt(value) && value <= INSIGHTS_MAX_TIME_MS
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function safeAdd(a: number, b: number, what: string): number {
  const result = a + b
  if (!Number.isSafeInteger(result)) fail('invalid_input', 'numeric overflow while aggregating ' + what)
  return result
}

function roundRatio(numerator: number, denominator: number): number {
  return Math.round((numerator / denominator) * 1_000_000) / 1_000_000
}

function redactLabel(value: string, fallback: string, maxCodePoints: number): string {
  const redacted = redactTraceString(value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (redacted.length === 0) return fallback
  const chars = Array.from(redacted)
  if (chars.length <= maxCodePoints) return chars.join('')
  return chars.slice(0, maxCodePoints - 3).join('') + '...'
}

function formatPercent(rate: number): string {
  return (Math.round(rate * 1000) / 10).toString() + '%'
}

function formatDuration(ms: number): string {
  if (ms < 1000) return Math.round(ms).toString() + ' ms'
  const seconds = ms / 1000
  if (seconds < 60) return (Math.round(seconds * 10) / 10).toString() + ' s'
  const minutes = seconds / 60
  if (minutes < 60) return (Math.round(minutes * 10) / 10).toString() + ' min'
  return (Math.round((minutes / 60) * 10) / 10).toString() + ' h'
}

function pushCount(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1
}

function sortedCounts(record: Record<string, number>): InsightsFailureKindCount[] {
  return Object.keys(record)
    .map((kind) => ({ kind, count: record[kind] ?? 0 }))
    .filter((entry) => entry.count > 0)
    .sort((a, b) => b.count - a.count || compareText(a.kind, b.kind))
}

/**
 * Map an arbitrary error/retry code to a small fixed vocabulary. Raw codes can
 * contain private text or credentials, so they are never copied to the report.
 */
function classifyFailureCode(raw: unknown): string {
  if (typeof raw !== 'string') return 'other_error'
  const code = raw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  if (code.length === 0) return 'other_error'
  if (/rate_?limit|quota|too_many_requests|429/.test(code)) return 'rate_limit'
  if (/timeout|timed_?out|etimedout|deadline/.test(code)) return 'timeout'
  if (/unauthori|forbidden|auth|invalid_api_key|401|403/.test(code)) return 'auth'
  if (/approval|approve/.test(code)) return 'approval'
  if (/validat|schema|parse|malformed/.test(code)) return 'validation'
  if (/network|econn|socket|dns|fetch/.test(code)) return 'network'
  if (/cancel/.test(code)) return 'cancelled'
  if (/tool/.test(code)) return 'tool_error'
  if (/model|overload|provider|upstream|5\d\d/.test(code)) return 'model_error'
  return 'other_error'
}

const CAVEAT_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  no_eligible_runs: 'No completed, archived or otherwise eligible team runs were supplied; no rates or recommendations can be inferred.',
  small_samples: 'One or more cohorts are below minSamples. Their raw counts and token totals are shown, but derived rates and ranking means are withheld.',
  archived_incomplete_included: 'Archived runs with unfinished tasks are included as non-success outcomes; this reflects abandoned or interrupted work, not only clean completions.',
  missing_trace_evidence: 'Some included runs have no trace events. Trace stores are optional and may rotate, so retry, approval and failure-kind counts can be undercounts.',
  missing_usage_evidence: 'Some or all included runs have no usage-ledger requests. Token and cost totals cover recorded requests only.',
  estimated_usage_present: 'Some requests are estimates rather than actual usage. Costs include estimated tokens and are not a final actual-only amount.',
  cost_incomplete_or_unpriced: 'Cost evidence is incomplete or unpriced: it is a non-billed USD rate-card estimate and may be only a lower bound. Missing model/category rates or estimated usage are labeled per scope.',
  role_usage_unattributed: 'Some usage requests could not be attributed to a single role (shared, unknown or changed models). Role token/cost figures include attributed requests only and do not cover all team usage.',
  role_usage_attributed_only: 'Role token/cost figures are only the ledger requests whose model maps unambiguously to this role; other team requests are excluded.',
  cohorts_overlap_not_additive: 'Role and model cohorts overlap: the same run, tasks or tokens can appear in several cohorts. Do not sum cohort figures across dimensions.',
  retry_sources_may_overlap: 'Trace retry events and snapshot retry counters can describe the same retry. observedRetrySignals adds both sources and may double-count.',
  timestamp_skew_clamped: 'One or more runs ended before createdAt according to persisted timestamps; wall duration was clamped to zero rather than reported negative.',
  observational_not_causal: 'Cohort comparisons are observational over self-selected, often small samples and may be confounded by task difficulty, team mix, models or gate policy. They do not establish causation.',
})

const CAVEAT_ORDER: readonly string[] = Object.freeze([
  'no_eligible_runs',
  'small_samples',
  'archived_incomplete_included',
  'missing_trace_evidence',
  'missing_usage_evidence',
  'estimated_usage_present',
  'cost_incomplete_or_unpriced',
  'role_usage_unattributed',
  'role_usage_attributed_only',
  'cohorts_overlap_not_additive',
  'retry_sources_may_overlap',
  'timestamp_skew_clamped',
  'observational_not_causal',
])

function orderedCodes(codes: ReadonlySet<string>): string[] {
  const known = CAVEAT_ORDER.filter((code) => codes.has(code))
  const extra = Array.from(codes).filter((code) => !(code in CAVEAT_MESSAGES)).sort(compareText)
  return known.concat(extra)
}

function caveatObjects(codes: ReadonlySet<string>): InsightsCaveat[] {
  return orderedCodes(codes).map((code) => ({ code, message: CAVEAT_MESSAGES[code] ?? 'Additional caveat; see cohort evidence.' }))
}

// ---------------------------------------------------------------------------
// Exact rate-card pricing (BigInt fixed point, mirroring usage-budget-ledger)
// ---------------------------------------------------------------------------

interface DecimalValue {
  readonly units: bigint
  readonly scale: number
}

interface ParsedRate {
  readonly input: DecimalValue
  readonly output: DecimalValue
  readonly cacheRead?: DecimalValue
  readonly cacheWrite?: DecimalValue
}

interface ParsedRates {
  readonly rates: ReadonlyMap<string, ParsedRate>
  readonly costScale: number
  readonly configured: boolean
}

const DECIMAL_PATTERN = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i

function parseDecimalString(text: string): DecimalValue | undefined {
  const match = DECIMAL_PATTERN.exec(text)
  if (match === null) return undefined
  const whole = match[1] ?? '0'
  const fraction = match[2] ?? ''
  const exponent = match[3] === undefined ? 0 : Number(match[3])
  if (!Number.isSafeInteger(exponent)) return undefined
  let digits = whole + fraction
  let scale = fraction.length - exponent
  if (!Number.isSafeInteger(scale)) return undefined
  if (scale < 0) {
    digits += '0'.repeat(-scale)
    scale = 0
  }
  return { units: BigInt(digits), scale }
}

function formatUnits(units: bigint, scale: number): string {
  const digits = units.toString().padStart(scale + 1, '0')
  const whole = digits.slice(0, digits.length - scale)
  const fraction = digits.slice(digits.length - scale).replace(/0+$/, '')
  return fraction.length > 0 ? whole + '.' + fraction : whole
}

function requireRateNumber(value: unknown, path: string): DecimalValue {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail('invalid_input', 'model rate must be a finite non-negative number', path)
  }
  const parsed = parseDecimalString(value.toString())
  if (parsed === undefined) fail('invalid_input', 'model rate cannot be represented as a decimal', path)
  return parsed
}

const RATE_KEYS = new Set(['inputUsdPerMillion', 'outputUsdPerMillion', 'cacheReadUsdPerMillion', 'cacheWriteUsdPerMillion'])

function parseRates(input: unknown): ParsedRates {
  if (input === undefined || input === null) return { rates: new Map(), costScale: 6, configured: false }
  if (!isPlainObject(input)) fail('invalid_input', 'modelRates must be a plain object mapping model names to rates')
  const rates = new Map<string, ParsedRate>()
  let maxScale = 0
  for (const key of Object.keys(input).sort(compareText)) {
    if (key.length === 0) fail('invalid_input', 'model rate names must be non-empty', 'modelRates')
    const raw = input[key]
    if (!isPlainObject(raw)) fail('invalid_input', 'model rate must be a plain object', 'modelRates.' + key)
    for (const field of Object.keys(raw)) {
      if (!RATE_KEYS.has(field)) fail('invalid_input', 'unknown model rate field ' + JSON.stringify(field), 'modelRates.' + key)
    }
    const parsed: ParsedRate = {
      input: requireRateNumber(raw.inputUsdPerMillion, 'modelRates.' + key + '.inputUsdPerMillion'),
      output: requireRateNumber(raw.outputUsdPerMillion, 'modelRates.' + key + '.outputUsdPerMillion'),
    }
    const cacheRead = raw.cacheReadUsdPerMillion === undefined ? undefined : requireRateNumber(raw.cacheReadUsdPerMillion, 'modelRates.' + key + '.cacheReadUsdPerMillion')
    const cacheWrite = raw.cacheWriteUsdPerMillion === undefined ? undefined : requireRateNumber(raw.cacheWriteUsdPerMillion, 'modelRates.' + key + '.cacheWriteUsdPerMillion')
    const complete: ParsedRate = cacheRead === undefined
      ? (cacheWrite === undefined ? parsed : { ...parsed, cacheWrite })
      : (cacheWrite === undefined ? { ...parsed, cacheRead } : { ...parsed, cacheRead, cacheWrite })
    rates.set(key, complete)
    for (const value of [complete.input, complete.output, complete.cacheRead, complete.cacheWrite]) {
      if (value !== undefined && value.scale > maxScale) maxScale = value.scale
    }
  }
  return { rates, costScale: maxScale + 6, configured: rates.size > 0 }
}

const TOKEN_CATEGORIES: readonly (keyof TokenCategoryCounts)[] = ['input', 'output', 'cacheRead', 'cacheWrite']
const RATE_SCALE = 6
const POW10: readonly bigint[] = Array.from({ length: 400 }, (_, index) => 10n ** BigInt(index))

function pow10(exponent: number): bigint {
  if (exponent < 0) fail('invalid_input', 'negative fixed-point exponent')
  const cached = POW10[exponent]
  return cached !== undefined ? cached : 10n ** BigInt(exponent)
}

interface PricedRequest {
  readonly teamId: string
  readonly requestId: string
  readonly source: 'actual' | 'estimate'
  readonly model: string
  readonly modelLabel: string
  readonly atMs: number
  readonly tokens: TokenCategoryCounts
  readonly totalTokens: number
}

function priceRequests(requests: readonly PricedRequest[], rates: ParsedRates): InsightsTokenSummary {
  const tokensByCategory: TokenCategoryCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  let requestCount = 0
  let actualRequestCount = 0
  let estimatedRequestCount = 0
  let tokensFromActual = 0
  let tokensFromEstimate = 0
  let unpricedTokens = 0
  let pricedTokens = 0
  let costUnits = 0n
  for (const request of requests) {
    requestCount = safeAdd(requestCount, 1, 'request count')
    if (request.source === 'actual') {
      actualRequestCount = safeAdd(actualRequestCount, 1, 'actual request count')
      tokensFromActual = safeAdd(tokensFromActual, request.totalTokens, 'actual tokens')
    } else {
      estimatedRequestCount = safeAdd(estimatedRequestCount, 1, 'estimated request count')
      tokensFromEstimate = safeAdd(tokensFromEstimate, request.totalTokens, 'estimated tokens')
    }
    const rate = rates.rates.get(request.model)
    for (const category of TOKEN_CATEGORIES) {
      const count = request.tokens[category]
      tokensByCategory[category] = safeAdd(tokensByCategory[category], count, 'tokens by category')
      const rateValue = rate === undefined ? undefined : rate[category]
      if (rateValue === undefined) {
        unpricedTokens = safeAdd(unpricedTokens, count, 'unpriced tokens')
      } else {
        pricedTokens = safeAdd(pricedTokens, count, 'priced tokens')
        if (count > 0) {
          const exponent = rates.costScale - RATE_SCALE - rateValue.scale
          costUnits += BigInt(count) * rateValue.units * pow10(exponent)
        }
      }
    }
  }
  const totalTokens = safeAdd(safeAdd(tokensByCategory.input, tokensByCategory.output, 'total tokens'), safeAdd(tokensByCategory.cacheRead, tokensByCategory.cacheWrite, 'total tokens'), 'total tokens')
  if (totalTokens !== safeAdd(tokensFromActual, tokensFromEstimate, 'total tokens')) fail('invalid_input', 'token accounting invariant failed')
  const incompleteReasons: InsightsCostReason[] = []
  if (estimatedRequestCount > 0) incompleteReasons.push('estimated_usage')
  if (rates.configured && unpricedTokens > 0) incompleteReasons.push('unpriced_tokens')
  if (!rates.configured) incompleteReasons.push('no_explicit_rates')
  let exactUsd: string | null = null
  let valueUsd: number | null = null
  if (rates.configured) {
    exactUsd = formatUnits(costUnits, rates.costScale)
    const numeric = Number(exactUsd)
    if (Number.isFinite(numeric)) valueUsd = numeric
  }
  const lowerBound = rates.configured ? unpricedTokens > 0 : totalTokens > 0
  const complete = rates.configured && estimatedRequestCount === 0 && unpricedTokens === 0
  return {
    requestCount,
    actualRequestCount,
    estimatedRequestCount,
    totalTokens,
    tokensByCategory,
    tokensFromActual,
    tokensFromEstimate,
    unpricedTokens,
    pricedTokens,
    cost: {
      kind: INSIGHTS_COST_KIND,
      isBilled: false,
      currency: INSIGHTS_COST_CURRENCY,
      valueUsd,
      exactUsd,
      ratesConfigured: rates.configured,
      complete,
      lowerBound,
      incompleteReasons,
      unpricedTokens,
      pricedTokens,
      estimatedRequestCount,
      actualRequestCount,
    },
  }
}

// ---------------------------------------------------------------------------
// Input normalization: snapshots (live or archived), traces, usage requests
// ---------------------------------------------------------------------------

type RawTaskStatus = 'pending' | 'claimed' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
type RawMemberStatus = 'idle' | 'working' | 'removed'

interface NormalizedTask {
  readonly id: string
  readonly status: RawTaskStatus
  readonly createdAt: number
  readonly updatedAt: number
  readonly retrySignals: number
  readonly retryCode?: string
}

interface NormalizedMember {
  readonly id: string
  readonly role: string
  /** Raw model names configured on this member (model and activeModel); used for role attribution. */
  readonly models: readonly string[]
  readonly status: RawMemberStatus
}

interface NormalizedSnapshot {
  readonly teamId: string
  readonly origin: 'archived' | 'live'
  readonly archived: boolean
  readonly template: string
  readonly createdAt: number
  readonly tasks: readonly NormalizedTask[]
  readonly members: readonly NormalizedMember[]
}

type SnapshotRead = { readonly kind: 'snapshot'; readonly snapshot: NormalizedSnapshot }
  | { readonly kind: 'stagedOrEmpty' | 'inFlight' | 'malformed' }

const TASK_STATUSES = new Set<RawTaskStatus>(['pending', 'claimed', 'in_progress', 'completed', 'failed', 'cancelled'])
const MEMBER_STATUSES = new Set<RawMemberStatus>(['idle', 'working', 'removed'])
const TERMINAL_TASK_STATUSES = new Set<RawTaskStatus>(['completed', 'failed', 'cancelled'])

function readableId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return false
  }
  return true
}

function readSnapshot(input: unknown): SnapshotRead {
  if (!isPlainObject(input)) return { kind: 'malformed' }
  let rawTeam: unknown = input
  let archived = input.archived === true
  // Envelope: { team: TeamState, archived?: boolean }. Raw TeamState has members/tasks at top level.
  if (Object.prototype.hasOwnProperty.call(input, 'team') && !Object.prototype.hasOwnProperty.call(input, 'members') && !Object.prototype.hasOwnProperty.call(input, 'tasks')) {
    if (!isPlainObject(input.team)) return { kind: 'malformed' }
    if (input.archived !== undefined && typeof input.archived !== 'boolean') return { kind: 'malformed' }
    rawTeam = input.team
    archived = input.archived === true
  }
  if (!isPlainObject(rawTeam)) return { kind: 'malformed' }
  const raw = rawTeam
  if (!readableId(raw.id) || !isTimestamp(raw.createdAt)) return { kind: 'malformed' }
  if (raw.phase !== undefined && raw.phase !== 'staged' && raw.phase !== 'running') return { kind: 'malformed' }
  if (!Array.isArray(raw.members) || !Array.isArray(raw.tasks)) return { kind: 'malformed' }
  if (raw.phase === 'staged') return { kind: 'stagedOrEmpty' }

  let templateRaw = ''
  if (isPlainObject(raw.profile) && typeof raw.profile.name === 'string') templateRaw = raw.profile.name
  const template = redactLabel(templateRaw, 'custom', 64)

  const members: NormalizedMember[] = []
  const memberIds = new Set<string>()
  for (const rawMember of raw.members) {
    if (!isPlainObject(rawMember) || !readableId(rawMember.id)) return { kind: 'malformed' }
    if (memberIds.has(rawMember.id)) return { kind: 'malformed' }
    memberIds.add(rawMember.id)
    if (rawMember.role !== undefined && typeof rawMember.role !== 'string') return { kind: 'malformed' }
    if (typeof rawMember.status !== 'string' || !MEMBER_STATUSES.has(rawMember.status as RawMemberStatus)) return { kind: 'malformed' }
    const role = redactLabel(typeof rawMember.role === 'string' ? rawMember.role : '', 'unassigned', 64)
    const models: string[] = []
    for (const candidate of [rawMember.model, rawMember.activeModel]) {
      if (typeof candidate === 'string' && candidate.trim().length > 0 && !models.includes(candidate)) models.push(candidate)
    }
    members.push({ id: rawMember.id, role, models, status: rawMember.status as RawMemberStatus })
  }

  const tasks: NormalizedTask[] = []
  const taskIds = new Set<string>()
  for (const rawTask of raw.tasks) {
    if (!isPlainObject(rawTask) || !readableId(rawTask.id)) return { kind: 'malformed' }
    if (taskIds.has(rawTask.id)) return { kind: 'malformed' }
    taskIds.add(rawTask.id)
    if (typeof rawTask.status !== 'string' || !TASK_STATUSES.has(rawTask.status as RawTaskStatus)) return { kind: 'malformed' }
    if (!isTimestamp(rawTask.createdAt) || !isTimestamp(rawTask.updatedAt)) return { kind: 'malformed' }
    const retryCount = isNonNegSafeInt(rawTask.retryCount) ? rawTask.retryCount : 0
    const attempt = isPosSafeInt(rawTask.attempt) ? rawTask.attempt : 1
    const retrySignals = Math.max(retryCount, attempt - 1)
    const retryCode = typeof rawTask.retryCode === 'string' && rawTask.retryCode.trim().length > 0 ? rawTask.retryCode : undefined
    tasks.push({ id: rawTask.id, status: rawTask.status as RawTaskStatus, createdAt: rawTask.createdAt, updatedAt: rawTask.updatedAt, retrySignals, retryCode })
  }
  if (tasks.length === 0) return { kind: 'stagedOrEmpty' }

  const allCompleted = tasks.every((task) => task.status === 'completed')
  const allTerminal = tasks.every((task) => TERMINAL_TASK_STATUSES.has(task.status))
  const anyFailed = tasks.some((task) => task.status === 'failed')
  if (!allCompleted && !allTerminal && !archived) return { kind: 'inFlight' }

  return {
    kind: 'snapshot',
    snapshot: {
      teamId: raw.id,
      origin: archived ? 'archived' : 'live',
      archived,
      template,
      createdAt: raw.createdAt,
      tasks,
      members,
    },
  }
}

function snapshotSignature(snapshot: NormalizedSnapshot): string {
  return sha256Hex(JSON.stringify(snapshot))
}

function normalizeUsage(input: unknown): {
  readonly provided: boolean
  readonly requests: readonly PricedRequest[]
  readonly requestsSeen: number
  readonly rejected: number
  readonly duplicateRequests: number
} {
  if (input === undefined || input === null) return { provided: false, requests: [], requestsSeen: 0, rejected: 0, duplicateRequests: 0 }
  if (!isPlainObject(input)) fail('invalid_input', 'usage must be a usage-budget report object')
  if (input.schema !== 'agent-teams-usage-budget-report') fail('invalid_input', 'usage.schema is not a supported usage-budget report schema')
  if (input.version !== 1) fail('invalid_input', 'usage.version is not supported')
  if (!Array.isArray(input.requests)) fail('invalid_input', 'usage.requests must be an array')

  const requestsSeen = input.requests.length
  let rejected = 0
  let duplicateRequests = 0
  let byKey = new Map<string, PricedRequest>()
  const conflicts = new Set<string>()
  for (const raw of input.requests) {
    if (!isPlainObject(raw) || !readableId(raw.teamId) || !readableId(raw.requestId)) { rejected += 1; continue }
    if (raw.source !== 'actual' && raw.source !== 'estimate') { rejected += 1; continue }
    if (typeof raw.model !== 'string' || raw.model.trim().length === 0 || raw.model.length > 256) { rejected += 1; continue }
    if (!isTimestamp(raw.atMs) || !isPlainObject(raw.tokens)) { rejected += 1; continue }
    const t = raw.tokens
    if (!isNonNegSafeInt(t.input) || !isNonNegSafeInt(t.output) || !isNonNegSafeInt(t.cacheRead) || !isNonNegSafeInt(t.cacheWrite)) { rejected += 1; continue }
    const totalTokens = t.input + t.output + t.cacheRead + t.cacheWrite
    if (!Number.isSafeInteger(totalTokens) || raw.totalTokens !== totalTokens) { rejected += 1; continue }
    const atMs = raw.atMs
    const request: PricedRequest = {
      teamId: raw.teamId,
      requestId: raw.requestId,
      source: raw.source,
      model: raw.model,
      modelLabel: redactLabel(raw.model, 'unknown', 80),
      atMs,
      tokens: { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite },
      totalTokens,
    }
    const key = raw.teamId + '\u0000' + raw.requestId
    const existing = byKey.get(key)
    if (existing === undefined) {
      byKey.set(key, request)
    } else {
      duplicateRequests += 1
      const same = existing.source === request.source
        && existing.model === request.model
        && existing.atMs === request.atMs
        && existing.totalTokens === request.totalTokens
        && existing.tokens.input === request.tokens.input
        && existing.tokens.output === request.tokens.output
        && existing.tokens.cacheRead === request.tokens.cacheRead
        && existing.tokens.cacheWrite === request.tokens.cacheWrite
      if (!same) conflicts.add(key)
    }
  }
  if (conflicts.size > 0) {
    const clean = new Map<string, PricedRequest>()
    for (const [key, value] of byKey) {
      if (conflicts.has(key)) rejected += 1
      else clean.set(key, value)
    }
    byKey = clean
  }
  const requests = Array.from(byKey.values()).sort((a, b) =>
    a.atMs - b.atMs || compareText(a.teamId, b.teamId) || compareText(a.requestId, b.requestId))
  return { provided: true, requests, requestsSeen, rejected, duplicateRequests }
}

const TRACE_KINDS = new Set(['model', 'tool', 'approval', 'retry', 'task', 'status'])

interface InternalApprovals {
  approved: number
  denied: number
  expired: number
  pending: number
  other: number
}

interface InternalRunStats {
  traceEvents: number
  traceRetries: number
  approvals: InternalApprovals
  failureCounts: Record<string, number>
  observedModels: string[]
}

function newRunStats(tasks: readonly NormalizedTask[]): InternalRunStats {
  const failureCounts: Record<string, number> = {}
  for (const task of tasks) {
    if (task.status === 'failed') pushCount(failureCounts, 'task_failed')
    if (task.status === 'cancelled') pushCount(failureCounts, 'task_cancelled')
    if (task.retryCode !== undefined) pushCount(failureCounts, classifyFailureCode(task.retryCode))
  }
  return {
    traceEvents: 0,
    traceRetries: 0,
    approvals: { approved: 0, denied: 0, expired: 0, pending: 0, other: 0 },
    failureCounts,
    observedModels: [],
  }
}

/** Consume only fixed-vocabulary facts from traces. Raw ids/codes are never emitted. */
function consumeTraceEvent(event: unknown, stats: InternalRunStats): boolean {
  if (!isPlainObject(event)) return false
  if (typeof event.teamId !== 'string' || event.teamId.length === 0 || event.teamId.length > 256) return false
  if (typeof event.kind !== 'string' || !TRACE_KINDS.has(event.kind)) return false
  stats.traceEvents += 1
  if (event.kind === 'retry') {
    stats.traceRetries += 1
    if (typeof event.errorCode === 'string' && event.errorCode.trim().length > 0) {
      pushCount(stats.failureCounts, classifyFailureCode(event.errorCode))
    }
  } else if (event.kind === 'approval') {
    if (event.decision === 'approved') stats.approvals.approved += 1
    else if (event.decision === 'denied') {
      stats.approvals.denied += 1
      pushCount(stats.failureCounts, 'approval_denied')
    } else if (event.decision === 'expired') {
      stats.approvals.expired += 1
      pushCount(stats.failureCounts, 'approval_expired')
    } else if (event.decision === 'pending' || event.decision === undefined) stats.approvals.pending += 1
    else stats.approvals.other += 1
  } else if (event.kind === 'model') {
    if (typeof event.model === 'string' && event.model.trim().length > 0 && event.model.length <= 256) {
      if (!stats.observedModels.includes(event.model)) stats.observedModels.push(event.model)
    }
    if (event.status === 'error') {
      const code = typeof event.errorCode === 'string' && event.errorCode.trim().length > 0 ? classifyFailureCode(event.errorCode) : 'model_error'
      pushCount(stats.failureCounts, code)
    }
  } else if (event.status === 'error') {
    let fallback = 'other_error'
    if (event.kind === 'tool') fallback = 'tool_error'
    else if (event.kind === 'model') fallback = 'model_error'
    const code = typeof event.errorCode === 'string' && event.errorCode.trim().length > 0 ? classifyFailureCode(event.errorCode) : fallback
    pushCount(stats.failureCounts, code)
  }
  return true
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

interface ComputedRun {
  readonly snapshot: NormalizedSnapshot
  readonly runId: string
  readonly outcome: InsightsOutcome
  readonly success: boolean
  readonly wallMs: number
  readonly timestampSkew: boolean
  readonly tasks: InsightsTaskCounts
  readonly retries: InsightsRetrySummary
  readonly approvals: InsightsApprovalSummary
  readonly failureKinds: readonly InsightsFailureKindCount[]
  readonly tokens: InsightsTokenSummary
  readonly usageRequests: readonly PricedRequest[]
  readonly traceEventCount: number
  readonly snapshotRetrySignals: number
  readonly traceRetryEvents: number
  readonly traceObservedModels: readonly string[]
  readonly caveats: readonly string[]
}

function emptyOutcomes(): { completed: number; failed: number; cancelled: number; incomplete: number } {
  return { completed: 0, failed: 0, cancelled: 0, incomplete: 0 }
}

function makeRetries(traceRetryEvents: number, snapshotRetrySignals: number, runs: number, minSamples: number): InsightsRetrySummary {
  const observedRetrySignals = safeAdd(traceRetryEvents, snapshotRetrySignals, 'retry signals')
  return {
    traceRetryEvents,
    snapshotRetrySignals,
    observedRetrySignals,
    retriesPerRun: runs > 0 && runs >= minSamples ? roundRatio(observedRetrySignals, runs) : null,
  }
}

function tallyTasks(runs: readonly ComputedRun[]): InsightsTaskCounts {
  let total = 0
  let completed = 0
  let failed = 0
  let cancelled = 0
  let open = 0
  for (const run of runs) {
    total = safeAdd(total, run.tasks.total, 'task count')
    completed = safeAdd(completed, run.tasks.completed, 'completed tasks')
    failed = safeAdd(failed, run.tasks.failed, 'failed tasks')
    cancelled = safeAdd(cancelled, run.tasks.cancelled, 'cancelled tasks')
    open = safeAdd(open, run.tasks.open, 'open tasks')
  }
  return { total, completed, failed, cancelled, open }
}

function tallyOutcomes(runs: readonly ComputedRun[]): InsightsOutcomeSummary {
  const outcomes = emptyOutcomes()
  for (const run of runs) outcomes[run.outcome] += 1
  return outcomes
}

function tallyApprovals(runs: readonly ComputedRun[]): InsightsApprovalSummary {
  let approved = 0
  let denied = 0
  let expired = 0
  let pending = 0
  let other = 0
  for (const run of runs) {
    approved = safeAdd(approved, run.approvals.approved, 'approvals')
    denied = safeAdd(denied, run.approvals.denied, 'approvals')
    expired = safeAdd(expired, run.approvals.expired, 'approvals')
    pending = safeAdd(pending, run.approvals.pending, 'approvals')
    other = safeAdd(other, run.approvals.other, 'approvals')
  }
  return { approved, denied, expired, pending, other }
}

function tallyFailureKinds(runs: readonly ComputedRun[]): InsightsFailureKindCount[] {
  const counts: Record<string, number> = {}
  for (const run of runs) {
    for (const entry of run.failureKinds) counts[entry.kind] = safeAdd(counts[entry.kind] ?? 0, entry.count, 'failure kinds')
  }
  return sortedCounts(counts)
}

function tallyWall(runs: readonly ComputedRun[], minSamples: number): InsightsWallSummary {
  const durations = runs.map((run) => run.wallMs)
  let totalMs = 0
  for (const duration of durations) totalMs = safeAdd(totalMs, duration, 'wall duration')
  if (runs.length === 0 || runs.length < minSamples) return { totalMs, meanMs: null, medianMs: null }
  const sorted = durations.slice().sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  let median = sorted[middle] ?? 0
  if (sorted.length % 2 === 0) median = ((sorted[middle - 1] ?? 0) + median) / 2
  return { totalMs, meanMs: Math.round((totalMs / runs.length) * 1000) / 1000, medianMs: median }
}

function aggregateMetrics(runs: readonly ComputedRun[], requests: readonly PricedRequest[], rates: ParsedRates, minSamples: number): InsightsCohortMetrics {
  const outcomes = tallyOutcomes(runs)
  const tasks = tallyTasks(runs)
  const enough = runs.length >= minSamples && runs.length > 0
  let traceRetries = 0
  let snapshotRetries = 0
  for (const run of runs) {
    traceRetries = safeAdd(traceRetries, run.traceRetryEvents, 'trace retries')
    snapshotRetries = safeAdd(snapshotRetries, run.snapshotRetrySignals, 'snapshot retries')
  }
  return {
    runs: runs.length,
    outcomes,
    completionRate: enough ? roundRatio(outcomes.completed, runs.length) : null,
    tasks,
    taskCompletionRate: enough && tasks.total > 0 ? roundRatio(tasks.completed, tasks.total) : null,
    wallMs: tallyWall(runs, minSamples),
    retries: makeRetries(traceRetries, snapshotRetries, runs.length, minSamples),
    approvals: tallyApprovals(runs),
    failureKinds: tallyFailureKinds(runs),
    tokens: priceRequests(requests, rates),
  }
}

function cohortCaveats(runs: readonly ComputedRun[], metrics: InsightsCohortMetrics, minSamples: number, extra: readonly string[] = []): string[] {
  const codes = new Set<string>(extra)
  if (runs.length < minSamples) codes.add('small_samples')
  if (runs.some((run) => run.traceEventCount === 0)) codes.add('missing_trace_evidence')
  if (runs.some((run) => run.usageRequests.length === 0)) codes.add('missing_usage_evidence')
  if (metrics.tokens.estimatedRequestCount > 0) codes.add('estimated_usage_present')
  if (!metrics.tokens.cost.complete) codes.add('cost_incomplete_or_unpriced')
  return orderedCodes(codes)
}

function runCaveats(tokens: InsightsTokenSummary, traceEventCount: number, usageRequestCount: number, timestampSkew: boolean): string[] {
  const codes = new Set<string>()
  if (traceEventCount === 0) codes.add('missing_trace_evidence')
  if (usageRequestCount === 0) codes.add('missing_usage_evidence')
  if (tokens.estimatedRequestCount > 0) codes.add('estimated_usage_present')
  if (!tokens.cost.complete) codes.add('cost_incomplete_or_unpriced')
  if (timestampSkew) codes.add('timestamp_skew_clamped')
  return orderedCodes(codes)
}

interface RoleBucket {
  readonly runs: ComputedRun[]
  observations: number
  idle: number
  working: number
  removed: number
  readonly requests: PricedRequest[]
  teamRequestCount: number
}

function priorityRank(priority: InsightsRecommendationPriority): number {
  return priority === 'high' ? 0 : priority === 'medium' ? 1 : 2
}

function kindRank(kind: InsightsRecommendationKind): number {
  return kind === 'model_switch' ? 0 : kind === 'role_staffing' ? 1 : kind === 'gate_review' ? 2 : 3
}

function makeRecommendation(
  kind: InsightsRecommendationKind,
  priority: InsightsRecommendationPriority,
  target: InsightsRecommendation['target'],
  summary: string,
  evidence: InsightsRecommendationEvidence,
  caveats: readonly string[],
): InsightsRecommendation {
  const id = 'ins_' + sha256Hex(JSON.stringify({ kind, target, evidence })).slice(0, 16)
  return { id, kind, priority, advisory: true, requiresReview: true, target, summary, evidence, caveats: orderedCodes(new Set(caveats)) }
}

function buildRecommendations(
  templates: readonly InsightsTemplateCohort[],
  roles: readonly InsightsRoleCohort[],
  models: readonly InsightsModelCohort[],
): InsightsRecommendation[] {
  const recommendations: InsightsRecommendation[] = []
  const thresholds = INSIGHTS_RECOMMENDATION_THRESHOLDS

  // 1. Model trial suggestion: only qualifying cohorts, completion gap at least threshold.
  const comparableModels = models
    .filter((model) => model.meetsMinSamples && model.completionRate !== null)
    .slice()
    .sort((a, b) => {
      const byRate = (b.completionRate as number) - (a.completionRate as number)
      if (byRate !== 0) return byRate
      const byRetries = a.retries.observedRetrySignals - b.retries.observedRetrySignals
      if (byRetries !== 0) return byRetries
      const byRuns = b.runs - a.runs
      if (byRuns !== 0) return byRuns
      return compareText(a.model, b.model)
    })
  const bestModel = comparableModels[0]
  const worstModel = comparableModels[comparableModels.length - 1]
  if (bestModel !== undefined && worstModel !== undefined && bestModel.model !== worstModel.model
    && bestModel.completionRate !== null && worstModel.completionRate !== null) {
    const gap = bestModel.completionRate - worstModel.completionRate
    if (gap + 1e-12 >= thresholds.modelCompletionGap) {
      const evidence: InsightsRecommendationEvidence = {
        runs: worstModel.runs,
        completionRate: worstModel.completionRate,
        other: { label: bestModel.model, runs: bestModel.runs, completionRate: bestModel.completionRate },
        retries: worstModel.retries.observedRetrySignals,
      }
      const caveats = ['observational_not_causal']
      if (!bestModel.tokens.cost.complete || !worstModel.tokens.cost.complete) caveats.push('cost_incomplete_or_unpriced')
      const priority: InsightsRecommendationPriority = gap + 1e-12 >= 0.4 ? 'high' : 'medium'
      const summary = 'Advisory model review: "' + worstModel.model + '" completed ' + formatPercent(worstModel.completionRate)
        + ' of ' + worstModel.runs + ' runs versus ' + formatPercent(bestModel.completionRate) + ' for "' + bestModel.model
        + '" over ' + bestModel.runs + ' runs. Consider a bounded trial of "' + bestModel.model
        + '" on suitable tasks and compare completion and cost on your own workload before changing defaults.'
      recommendations.push(makeRecommendation('model_switch', priority, { dimension: 'model', label: worstModel.model }, summary, evidence, caveats))
    }
  }

  // 2. Role staffing/instruction review: low run completion in runs containing the role.
  for (const role of roles) {
    if (!role.meetsMinSamples || role.completionRate === null) continue
    if (role.completionRate + 1e-12 >= thresholds.lowRoleCompletionRate) continue
    const evidence: InsightsRecommendationEvidence = {
      runs: role.runs,
      completionRate: role.completionRate,
      retries: role.retries.observedRetrySignals,
      failedTasks: role.tasks.failed,
      cancelledTasks: role.tasks.cancelled,
    }
    const summary = 'Advisory role review: runs including role "' + role.role + '" completed ' + formatPercent(role.completionRate)
      + ' of the time across ' + role.runs + ' runs, with ' + role.retries.observedRetrySignals + ' observed retry signals and '
      + role.tasks.failed + ' failed tasks. Consider clarifying ownership, pairing, or adding support for this role; confirm task mix before changing staffing.'
    const priority: InsightsRecommendationPriority = role.completionRate + 1e-12 <= 0.5 ? 'high' : 'medium'
    recommendations.push(makeRecommendation('role_staffing', priority, { dimension: 'role', label: role.role }, summary, evidence, ['observational_not_causal']))
  }

  // 3. Gate review: denied or expired approvals observed in a qualifying template cohort.
  for (const template of templates) {
    if (!template.meetsMinSamples) continue
    const denied = template.approvals.denied
    const expired = template.approvals.expired
    if (denied + expired === 0) continue
    const evidence: InsightsRecommendationEvidence = {
      runs: template.runs,
      completionRate: template.completionRate,
      deniedApprovals: denied,
      expiredApprovals: expired,
    }
    const summary = 'Advisory gate review: template "' + template.template + '" recorded ' + denied + ' denied and ' + expired
      + ' expired approvals across ' + template.runs + ' runs. Consider reviewing approval criteria, pre-approval guidance, or wait thresholds for low-risk steps while keeping the gate in place.'
    recommendations.push(makeRecommendation('gate_review', 'medium', { dimension: 'template', label: template.template }, summary, evidence, ['observational_not_causal']))
  }

  // 4. Task split review: long qualifying runs that also show retries or failed/cancelled tasks.
  for (const template of templates) {
    if (!template.meetsMinSamples || template.wallMs.meanMs === null) continue
    if (template.wallMs.meanMs < thresholds.longRunMeanMs) continue
    const retries = template.retries.observedRetrySignals
    if (retries === 0 && template.tasks.failed === 0 && template.tasks.cancelled === 0) continue
    const evidence: InsightsRecommendationEvidence = {
      runs: template.runs,
      completionRate: template.completionRate,
      meanWallMs: template.wallMs.meanMs,
      retries,
      failedTasks: template.tasks.failed,
      cancelledTasks: template.tasks.cancelled,
    }
    const summary = 'Advisory task-split review: template "' + template.template + '" averaged ' + formatDuration(template.wallMs.meanMs)
      + ' wall time across ' + template.runs + ' runs with ' + retries + ' observed retry signals, ' + template.tasks.failed
      + ' failed tasks and ' + template.tasks.cancelled + ' cancelled tasks. Consider splitting large deliverables into smaller independently verifiable tasks.'
    recommendations.push(makeRecommendation('task_split', 'low', { dimension: 'template', label: template.template }, summary, evidence, ['observational_not_causal']))
  }

  return recommendations.sort((a, b) =>
    priorityRank(a.priority) - priorityRank(b.priority)
    || kindRank(a.kind) - kindRank(b.kind)
    || compareText(a.target.dimension, b.target.dimension)
    || compareText(a.target.label, b.target.label)
    || compareText(a.id, b.id))
}

// ---------------------------------------------------------------------------
// Pure analysis entry point
// ---------------------------------------------------------------------------

/**
 * Build a deterministic, read-only insights report from caller-supplied data.
 * The same inputs and generatedAtMs produce byte-identical JSON. No file,
 * team, template, model, budget or gate is modified.
 */
export function buildTeamInsights(input: InsightsInput): InsightsReport {
  if (!isPlainObject(input)) fail('invalid_input', 'insights input must be a plain object')
  if (!Array.isArray(input.snapshots)) fail('invalid_input', 'insights input snapshots must be an array')
  if (input.traces !== undefined && input.traces !== null && !Array.isArray(input.traces)) fail('invalid_input', 'insights input traces must be an array')
  let minSamples = INSIGHTS_DEFAULT_MIN_SAMPLES
  if (input.minSamples !== undefined) {
    if (!isPosSafeInt(input.minSamples)) fail('invalid_input', 'minSamples must be a positive safe integer')
    minSamples = input.minSamples
  }
  const generatedAtMs = input.generatedAtMs === undefined ? Date.now() : input.generatedAtMs
  if (!isTimestamp(generatedAtMs)) fail('invalid_input', 'generatedAtMs must be a safe non-negative epoch millisecond timestamp')
  const rates = parseRates(input.modelRates)
  const usage = normalizeUsage(input.usage)

  const snapshotsSeen = input.snapshots.length
  const excluded = { stagedOrEmpty: 0, inFlight: 0, malformed: 0, duplicateTeam: 0 }
  const candidates = new Map<string, NormalizedSnapshot[]>()
  for (const item of input.snapshots) {
    const read = readSnapshot(item)
    if (read.kind !== 'snapshot') {
      if (read.kind === 'stagedOrEmpty') excluded.stagedOrEmpty += 1
      else if (read.kind === 'inFlight') excluded.inFlight += 1
      else excluded.malformed += 1
      continue
    }
    const list = candidates.get(read.snapshot.teamId)
    if (list === undefined) candidates.set(read.snapshot.teamId, [read.snapshot])
    else list.push(read.snapshot)
  }
  const selected: NormalizedSnapshot[] = []
  for (const teamId of Array.from(candidates.keys()).sort(compareText)) {
    const list = candidates.get(teamId) ?? []
    const ranked = list.slice().sort((a, b) => {
      if (a.archived !== b.archived) return a.archived ? -1 : 1
      if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt
      return compareText(snapshotSignature(a), snapshotSignature(b))
    })
    const chosen = ranked[0]
    if (chosen !== undefined) selected.push(chosen)
    excluded.duplicateTeam += Math.max(0, list.length - 1)
  }

  // Forward trace events only to the selected (deduplicated) run for that teamId.
  const statsByTeam = new Map<string, InternalRunStats>()
  for (const snapshot of selected) statsByTeam.set(snapshot.teamId, newRunStats(snapshot.tasks))
  const traceEvents = input.traces ?? []
  let traceCounted = 0
  let traceIgnored = 0
  let traceRejected = 0
  for (const event of traceEvents) {
    let teamId: string | undefined
    if (isPlainObject(event) && typeof event.teamId === 'string') teamId = event.teamId
    const stats = teamId === undefined ? undefined : statsByTeam.get(teamId)
    if (stats === undefined) { traceIgnored += 1; continue }
    if (consumeTraceEvent(event, stats)) traceCounted += 1
    else traceRejected += 1
  }

  const requestsByTeam = new Map<string, PricedRequest[]>()
  let requestsIncluded = 0
  let requestsIgnored = 0
  for (const request of usage.requests) {
    if (!statsByTeam.has(request.teamId)) { requestsIgnored += 1; continue }
    let list = requestsByTeam.get(request.teamId)
    if (list === undefined) { list = []; requestsByTeam.set(request.teamId, list) }
    list.push(request)
    requestsIncluded += 1
  }

  const runs: ComputedRun[] = []
  for (const snapshot of selected) {
    const stats = statsByTeam.get(snapshot.teamId)
    if (stats === undefined) fail('invalid_input', 'internal run accounting mismatch')
    const runRequests = requestsByTeam.get(snapshot.teamId) ?? []
    const tokens = priceRequests(runRequests, rates)
    let completed = 0
    let failed = 0
    let cancelled = 0
    let open = 0
    let snapshotRetrySignals = 0
    let latestTaskUpdate = snapshot.tasks[0]?.updatedAt ?? snapshot.createdAt
    for (const task of snapshot.tasks) {
      if (task.status === 'completed') completed += 1
      else if (task.status === 'failed') failed += 1
      else if (task.status === 'cancelled') cancelled += 1
      else open += 1
      snapshotRetrySignals = safeAdd(snapshotRetrySignals, task.retrySignals, 'snapshot retry signals')
      if (task.updatedAt > latestTaskUpdate) latestTaskUpdate = task.updatedAt
    }
    const total = snapshot.tasks.length
    const allCompleted = completed === total
    const allTerminal = completed + failed + cancelled === total
    let outcome: InsightsOutcome
    if (allCompleted) outcome = 'completed'
    else if (allTerminal) outcome = failed > 0 ? 'failed' : 'cancelled'
    else if (failed > 0) outcome = 'failed'
    else outcome = 'incomplete'
    const timestampSkew = latestTaskUpdate < snapshot.createdAt
    const wallMs = timestampSkew ? 0 : latestTaskUpdate - snapshot.createdAt
    const runId = 'run-' + sha256Hex('agent-teams-insights-run-v1\u0000' + snapshot.teamId).slice(0, 16)
    const run: ComputedRun = {
      snapshot,
      runId,
      outcome,
      success: outcome === 'completed',
      wallMs,
      timestampSkew,
      tasks: { total, completed, failed, cancelled, open },
      retries: makeRetries(stats.traceRetries, snapshotRetrySignals, 1, minSamples),
      approvals: { ...stats.approvals },
      failureKinds: sortedCounts(stats.failureCounts),
      tokens,
      usageRequests: runRequests,
      traceEventCount: stats.traceEvents,
      snapshotRetrySignals,
      traceRetryEvents: stats.traceRetries,
      traceObservedModels: stats.observedModels.slice(),
      caveats: runCaveats(tokens, stats.traceEvents, runRequests.length, timestampSkew),
    }
    runs.push(run)
  }
  runs.sort((a, b) => compareText(a.runId, b.runId))

  const templateRuns = new Map<string, ComputedRun[]>()
  const roleBuckets = new Map<string, RoleBucket>()
  const modelRuns = new Map<string, ComputedRun[]>()
  const modelRequests = new Map<string, PricedRequest[]>()
  let totalRoleAttributed = 0

  for (const run of runs) {
    const snapshot = run.snapshot
    let templateList = templateRuns.get(snapshot.template)
    if (templateList === undefined) { templateList = []; templateRuns.set(snapshot.template, templateList) }
    templateList.push(run)

    const localRoles = new Map<string, { observations: number; idle: number; working: number; removed: number }>()
    const modelRoles = new Map<string, Set<string>>()
    for (const member of snapshot.members) {
      let current = localRoles.get(member.role)
      if (current === undefined) { current = { observations: 0, idle: 0, working: 0, removed: 0 }; localRoles.set(member.role, current) }
      current.observations += 1
      current[member.status] += 1
      for (const rawModel of member.models) {
        let rolesForModel = modelRoles.get(rawModel)
        if (rolesForModel === undefined) { rolesForModel = new Set(); modelRoles.set(rawModel, rolesForModel) }
        rolesForModel.add(member.role)
      }
    }
    for (const roleLabel of Array.from(localRoles.keys()).sort(compareText)) {
      const local = localRoles.get(roleLabel)
      if (local === undefined) continue
      let bucket = roleBuckets.get(roleLabel)
      if (bucket === undefined) {
        bucket = { runs: [], observations: 0, idle: 0, working: 0, removed: 0, requests: [], teamRequestCount: 0 }
        roleBuckets.set(roleLabel, bucket)
      }
      bucket.runs.push(run)
      bucket.observations += local.observations
      bucket.idle += local.idle
      bucket.working += local.working
      bucket.removed += local.removed
      bucket.teamRequestCount = safeAdd(bucket.teamRequestCount, run.usageRequests.length, 'role request count')
    }
    const attributed = new Map<string, PricedRequest[]>()
    for (const request of run.usageRequests) {
      const rolesForModel = modelRoles.get(request.model)
      const onlyRole = rolesForModel !== undefined && rolesForModel.size === 1 ? rolesForModel.values().next().value as string : undefined
      if (onlyRole === undefined) continue
      let roleRequestList = attributed.get(onlyRole)
      if (roleRequestList === undefined) { roleRequestList = []; attributed.set(onlyRole, roleRequestList) }
      roleRequestList.push(request)
    }
    for (const [roleLabel, list] of attributed) {
      const bucket = roleBuckets.get(roleLabel)
      if (bucket === undefined) continue
      for (const request of list) bucket.requests.push(request)
      totalRoleAttributed = safeAdd(totalRoleAttributed, list.length, 'role-attributed requests')
    }

    const runModelLabels = new Set<string>()
    for (const member of snapshot.members) {
      for (const rawModel of member.models) runModelLabels.add(redactLabel(rawModel, 'unknown', 80))
    }
    for (const request of run.usageRequests) runModelLabels.add(request.modelLabel)
    for (const rawModel of run.traceObservedModels) runModelLabels.add(redactLabel(rawModel, 'unknown', 80))
    for (const label of runModelLabels) {
      let list = modelRuns.get(label)
      if (list === undefined) { list = []; modelRuns.set(label, list) }
      list.push(run)
    }
    for (const request of run.usageRequests) {
      let list = modelRequests.get(request.modelLabel)
      if (list === undefined) { list = []; modelRequests.set(request.modelLabel, list) }
      list.push(request)
    }
  }

  const templates: InsightsTemplateCohort[] = Array.from(templateRuns.keys()).sort(compareText).map((label) => {
    const groupRuns = templateRuns.get(label) ?? []
    const groupRequests: PricedRequest[] = []
    for (const run of groupRuns) for (const request of run.usageRequests) groupRequests.push(request)
    const metrics = aggregateMetrics(groupRuns, groupRequests, rates, minSamples)
    return { template: label, meetsMinSamples: groupRuns.length >= minSamples, ...metrics, caveats: cohortCaveats(groupRuns, metrics, minSamples) }
  })

  const roles: InsightsRoleCohort[] = Array.from(roleBuckets.keys()).sort(compareText).map((label) => {
    const bucket = roleBuckets.get(label) as RoleBucket
    const metrics = aggregateMetrics(bucket.runs, bucket.requests, rates, minSamples)
    return {
      role: label,
      meetsMinSamples: bucket.runs.length >= minSamples,
      ...metrics,
      members: { observations: bucket.observations, idle: bucket.idle, working: bucket.working, removed: bucket.removed },
      usageAttribution: {
        attributedRequests: bucket.requests.length,
        unattributedTeamRequests: bucket.teamRequestCount - bucket.requests.length,
      },
      caveats: cohortCaveats(bucket.runs, metrics, minSamples, ['role_usage_attributed_only']),
    }
  })

  const models: InsightsModelCohort[] = Array.from(modelRuns.keys()).sort(compareText).map((label) => {
    const groupRuns = modelRuns.get(label) ?? []
    const metrics = aggregateMetrics(groupRuns, modelRequests.get(label) ?? [], rates, minSamples)
    return { model: label, meetsMinSamples: groupRuns.length >= minSamples, ...metrics, caveats: cohortCaveats(groupRuns, metrics, minSamples) }
  })

  const recommendations = buildRecommendations(templates, roles, models)

  const allRequests: PricedRequest[] = []
  for (const run of runs) for (const request of run.usageRequests) allRequests.push(request)
  const overall = aggregateMetrics(runs, allRequests, rates, minSamples)
  const runsWithoutTrace = runs.filter((run) => run.traceEventCount === 0).length
  const runsWithoutUsage = runs.filter((run) => run.usageRequests.length === 0).length

  const reportCaveats = new Set<string>()
  if (runs.length === 0) reportCaveats.add('no_eligible_runs')
  if (runs.length > 0 && (templates.some((c) => !c.meetsMinSamples) || roles.some((c) => !c.meetsMinSamples) || models.some((c) => !c.meetsMinSamples))) reportCaveats.add('small_samples')
  if (overall.outcomes.incomplete > 0) reportCaveats.add('archived_incomplete_included')
  if (runsWithoutTrace > 0) reportCaveats.add('missing_trace_evidence')
  if (runs.length > 0 && (usage.requests.length === 0 || runsWithoutUsage > 0)) reportCaveats.add('missing_usage_evidence')
  if (overall.tokens.estimatedRequestCount > 0) reportCaveats.add('estimated_usage_present')
  if (runs.length > 0 && !overall.tokens.cost.complete) reportCaveats.add('cost_incomplete_or_unpriced')
  const roleUnattributed = requestsIncluded - totalRoleAttributed
  if (roleUnattributed > 0) reportCaveats.add('role_usage_unattributed')
  if (roles.length > 0 || models.length > 0) reportCaveats.add('cohorts_overlap_not_additive')
  if (overall.retries.traceRetryEvents > 0 && overall.retries.snapshotRetrySignals > 0) reportCaveats.add('retry_sources_may_overlap')
  if (runs.some((run) => run.timestampSkew)) reportCaveats.add('timestamp_skew_clamped')
  if (runs.length > 0) reportCaveats.add('observational_not_causal')

  const summary: InsightsSummary = {
    snapshotsSeen,
    snapshotsIncluded: runs.length,
    excluded,
    outcomes: overall.outcomes,
    runs: overall.runs,
    completionRate: overall.completionRate,
    tasks: overall.tasks,
    taskCompletionRate: overall.taskCompletionRate,
    wallMs: overall.wallMs,
    retries: overall.retries,
    approvals: overall.approvals,
    failureKinds: overall.failureKinds,
    tokens: overall.tokens,
    evidence: {
      trace: {
        seen: traceEvents.length,
        countedForIncludedRuns: traceCounted,
        ignoredUnmatchedOrExcluded: traceIgnored,
        rejected: traceRejected,
        runsWithoutTrace,
      },
      usage: {
        provided: usage.provided,
        requestsSeen: usage.requestsSeen,
        requestsIncluded,
        ignoredUnmatchedOrExcluded: requestsIgnored,
        rejected: usage.rejected,
        duplicateRequests: usage.duplicateRequests,
        runsWithoutUsage,
        roleAttributedRequests: totalRoleAttributed,
        roleUnattributedRequests: roleUnattributed,
      },
    },
  }

  const runSummaries: InsightsRunSummary[] = runs.map((run) => ({
    runId: run.runId,
    template: run.snapshot.template,
    origin: run.snapshot.origin,
    outcome: run.outcome,
    success: run.success,
    wallMs: run.wallMs,
    timestampSkew: run.timestampSkew,
    tasks: run.tasks,
    retries: run.retries,
    approvals: run.approvals,
    failureKinds: run.failureKinds,
    tokens: run.tokens,
    traceEventCount: run.traceEventCount,
    usageRequestCount: run.usageRequests.length,
    caveats: run.caveats,
  }))

  return {
    schema: INSIGHTS_SCHEMA,
    version: INSIGHTS_VERSION,
    generatedAtMs,
    readOnly: true,
    advisoryOnly: true,
    config: { minSamples },
    summary,
    cohorts: { templates, roles, models },
    runs: runSummaries,
    recommendations,
    caveats: caveatObjects(reportCaveats),
  }
}

// ---------------------------------------------------------------------------
// Versioned, checksummed, read-only report persistence
// ---------------------------------------------------------------------------

function reportShapeProblem(report: unknown): string | null {
  if (!isPlainObject(report)) return 'insights report must be a plain object'
  if (report.schema !== INSIGHTS_SCHEMA) return 'unsupported insights report schema'
  if (report.version !== INSIGHTS_VERSION) return 'unsupported insights report version'
  if (!isTimestamp(report.generatedAtMs)) return 'insights report generatedAtMs is invalid'
  if (report.readOnly !== true || report.advisoryOnly !== true) return 'insights report must be marked readOnly and advisoryOnly'
  if (!isPlainObject(report.config) || !isPosSafeInt(report.config.minSamples)) return 'insights report config is invalid'
  if (!isPlainObject(report.summary)) return 'insights report summary is invalid'
  if (!isPlainObject(report.cohorts) || !Array.isArray(report.cohorts.templates) || !Array.isArray(report.cohorts.roles) || !Array.isArray(report.cohorts.models)) return 'insights report cohorts are invalid'
  if (!Array.isArray(report.runs) || !Array.isArray(report.recommendations) || !Array.isArray(report.caveats)) return 'insights report collections are invalid'
  return null
}

function requireReportForSave(report: unknown): asserts report is InsightsReport {
  const problem = reportShapeProblem(report)
  if (problem !== null) fail('invalid_input', problem)
}

/**
 * Serialize a report inside a versioned envelope. The digest covers the UTF-8
 * JSON of the report object itself and protects against truncation or edits.
 */
export function serializeInsightsRecord(report: InsightsReport, meta: { readonly revision: number; readonly savedAtMs: number }): string {
  requireReportForSave(report)
  if (!isPlainObject(meta) || !isPosSafeInt(meta.revision) || !isTimestamp(meta.savedAtMs)) {
    fail('invalid_input', 'insights record metadata requires a positive revision and a valid savedAtMs')
  }
  const digestValue = sha256Hex(JSON.stringify(report))
  const record: StoredInsightsRecord = {
    schema: INSIGHTS_RECORD_SCHEMA,
    version: INSIGHTS_RECORD_VERSION,
    revision: meta.revision,
    savedAtMs: meta.savedAtMs,
    digest: { algorithm: 'sha256', value: digestValue },
    report,
  }
  return JSON.stringify(record) + '\n'
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value).sort(compareText)
  return keys.length === expected.length && keys.every((key, index) => key === expected[index])
}

/** Strictly parse and verify a persisted insights envelope. Any damage is corrupt_store. */
export function parseInsightsRecord(input: string | Uint8Array): StoredInsightsRecord {
  let text: string
  if (typeof input === 'string') text = input
  else if (input instanceof Uint8Array) text = Buffer.from(input).toString('utf8')
  else fail('corrupt_store', 'insights record must be JSON text or bytes')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    fail('corrupt_store', 'insights record is not valid JSON (truncated or corrupt)')
  }
  if (!isPlainObject(parsed)) fail('corrupt_store', 'insights record must be a JSON object')
  if (!exactKeys(parsed, ['schema', 'version', 'revision', 'savedAtMs', 'digest', 'report'].sort(compareText))) {
    fail('corrupt_store', 'insights record envelope has missing or unexpected fields')
  }
  if (parsed.schema !== INSIGHTS_RECORD_SCHEMA) fail('corrupt_store', 'insights record schema mismatch')
  if (parsed.version !== INSIGHTS_RECORD_VERSION) fail('corrupt_store', 'unsupported insights record version')
  if (!isPosSafeInt(parsed.revision)) fail('corrupt_store', 'insights record revision must be a positive safe integer')
  if (!isTimestamp(parsed.savedAtMs)) fail('corrupt_store', 'insights record savedAtMs is invalid')
  if (!isPlainObject(parsed.digest) || !exactKeys(parsed.digest, ['algorithm', 'value'])) fail('corrupt_store', 'insights record digest is malformed')
  if (parsed.digest.algorithm !== 'sha256') fail('corrupt_store', 'unsupported insights record digest algorithm')
  if (typeof parsed.digest.value !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.digest.value)) fail('corrupt_store', 'insights record digest is malformed')
  const report = parsed.report
  const problem = reportShapeProblem(report)
  if (problem !== null) fail('corrupt_store', problem)
  const actual = sha256Hex(JSON.stringify(report))
  if (actual !== parsed.digest.value) fail('corrupt_store', 'insights record digest mismatch (corrupt or modified record)')
  return {
    schema: INSIGHTS_RECORD_SCHEMA,
    version: INSIGHTS_RECORD_VERSION,
    revision: parsed.revision,
    savedAtMs: parsed.savedAtMs,
    digest: { algorithm: 'sha256', value: parsed.digest.value },
    report: report as InsightsReport,
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((done) => { setTimeout(done, Math.max(0, ms)) })
}

async function releaseFileLock(lockPath: string, token: string): Promise<void> {
  // Only delete while the on-disk token still names this acquisition. Bounded
  // contention retries live in the shared helper; permanent I/O errors are not hidden.
  await releaseOwnedLockFile(lockPath, token)
}

async function acquireFileLock(lockPath: string, timeoutMs: number, staleMs: number): Promise<string> {
  const token = randomUUID()
  const started = Date.now()
  const deadline = started + timeoutMs
  let attempt = 0
  let observedLock = false
  for (;;) {
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(lockPath, 'wx')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST' && !isLockContentionError(error)) throw error
      let info: Awaited<ReturnType<typeof stat>>
      try {
        info = await retryLockFilesystemOperation(() => stat(lockPath), { deadline, maxAttempts: Number.MAX_SAFE_INTEGER, baseDelayMs: 2, maxDelayMs: 15 })
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError
        if (Date.now() >= deadline) {
          if (code === 'EEXIST' || observedLock) fail('lock_timeout', 'timed out waiting for insights store lock ' + lockPath)
          throw error
        }
        attempt += 1
        await delay(Math.min(50, 4 + attempt * 3))
        continue
      }
      observedLock = true
      if (Date.now() - info.mtimeMs > staleMs) {
        if (await reclaimStaleLockFile(lockPath, { staleMs, deadline })) continue
      }
      if (Date.now() - started >= timeoutMs) fail('lock_timeout', 'timed out waiting for insights store lock ' + lockPath)
      await delay(Math.min(50, 4 + attempt * 3))
      attempt += 1
      continue
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, at: Date.now() }) + '\n', 'utf8')
      await handle.sync()
      await handle.close()
    } catch (error) {
      try { await handle.close() } catch { /* already closing on failure */ }
      await discardIncompleteLockFile(lockPath)
      throw error
    }
    return token
  }
}

/**
 * Durable local store for the latest insights report. Saving increments a
 * positive revision under a cross-process lock and atomically replaces the
 * checksummed record. Reading never creates files or modifies state.
 */
export class InsightsStore {
  readonly dir: string
  readonly filePath: string
  private readonly lockPath: string
  private readonly maxRecordBytes: number
  private readonly lockTimeoutMs: number
  private readonly lockStaleMs: number

  constructor(options: InsightsStoreOptions) {
    if (!isPlainObject(options)) fail('invalid_config', 'InsightsStore options must be a plain object')
    if (typeof options.dir !== 'string' || options.dir.length === 0) fail('invalid_config', 'InsightsStore dir must be a non-empty string')
    const maxRecordBytes = options.maxRecordBytes ?? INSIGHTS_DEFAULT_MAX_RECORD_BYTES
    if (!isPosSafeInt(maxRecordBytes)) fail('invalid_config', 'maxRecordBytes must be a positive safe integer')
    const lockTimeoutMs = options.lockTimeoutMs ?? 10_000
    if (!isNonNegSafeInt(lockTimeoutMs)) fail('invalid_config', 'lockTimeoutMs must be a non-negative safe integer')
    const lockStaleMs = options.lockStaleMs ?? 30_000
    if (!isPosSafeInt(lockStaleMs) || lockStaleMs < 100) fail('invalid_config', 'lockStaleMs must be a safe integer of at least 100')
    this.dir = resolve(options.dir)
    this.filePath = join(this.dir, 'insights.json')
    this.lockPath = join(this.dir, '.insights.lock')
    this.maxRecordBytes = maxRecordBytes
    this.lockTimeoutMs = lockTimeoutMs
    this.lockStaleMs = lockStaleMs
  }

  private async readRecordText(): Promise<string | null> {
    let info
    try {
      info = await stat(this.filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    if (!info.isFile()) fail('corrupt_store', 'insights record path is not a regular file', this.filePath)
    if (info.size > this.maxRecordBytes) fail('corrupt_store', 'insights record exceeds maxRecordBytes (' + this.maxRecordBytes + ')', this.filePath)
    try {
      return await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  /** Read and verify the stored envelope. Returns null only when no report has been saved. */
  async readRecord(): Promise<StoredInsightsRecord | null> {
    const text = await this.readRecordText()
    if (text === null) return null
    try {
      return parseInsightsRecord(text)
    } catch (error) {
      if (error instanceof InsightsError) throw new InsightsError('corrupt_store', error.message, this.filePath)
      throw error
    }
  }

  /** Read the verified report, or null if none exists. Corrupt storage throws corrupt_store. */
  async read(): Promise<InsightsReport | null> {
    const record = await this.readRecord()
    return record === null ? null : record.report
  }

  /** Current persisted revision, or 0 when no report exists. */
  async revision(): Promise<number> {
    const record = await this.readRecord()
    return record === null ? 0 : record.revision
  }

  /**
   * Persist a new latest report under the next revision. Refuses to overwrite
   * an existing corrupt record. If any step before the atomic rename fails, the
   * previous valid record remains in place.
   */
  async save(report: InsightsReport, savedAtMs: number = Date.now()): Promise<InsightsSaveResult> {
    requireReportForSave(report)
    if (!isTimestamp(savedAtMs)) fail('invalid_input', 'savedAtMs must be a safe non-negative epoch millisecond timestamp')
    await mkdir(this.dir, { recursive: true })
    const token = await acquireFileLock(this.lockPath, this.lockTimeoutMs, this.lockStaleMs)
    try {
      const existingText = await this.readRecordText()
      let revision = 1
      if (existingText !== null) {
        let existing: StoredInsightsRecord
        try {
          existing = parseInsightsRecord(existingText)
        } catch (error) {
          if (error instanceof InsightsError) throw new InsightsError('corrupt_store', error.message, this.filePath)
          throw error
        }
        revision = existing.revision + 1
        if (!Number.isSafeInteger(revision)) fail('invalid_input', 'insights store revision exhausted')
      }
      const text = serializeInsightsRecord(report, { revision, savedAtMs })
      const bytes = Buffer.byteLength(text, 'utf8')
      if (bytes > this.maxRecordBytes) fail('invalid_input', 'serialized insights record exceeds maxRecordBytes (' + this.maxRecordBytes + ')')
      const digest = { algorithm: 'sha256' as const, value: sha256Hex(JSON.stringify(report)) }
      const tempPath = join(this.dir, '.insights.' + String(process.pid) + '.' + randomUUID() + '.tmp')
      let handle: Awaited<ReturnType<typeof open>> | undefined
      try {
        handle = await open(tempPath, 'wx')
        await handle.writeFile(text, 'utf8')
        await handle.sync()
        await handle.close()
        handle = undefined
        await rename(tempPath, this.filePath)
      } catch (error) {
        if (handle !== undefined) { try { await handle.close() } catch { /* already closed */ } }
        try { await unlink(tempPath) } catch { /* temp may not exist */ }
        throw error
      }
      return { revision, savedAtMs, digest, bytes, path: this.filePath }
    } finally {
      await releaseFileLock(this.lockPath, token)
    }
  }
}


