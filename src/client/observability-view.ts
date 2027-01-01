/** Typed, read-only client for AgentTeams runtime observability: redacted traces and the rate-card usage/budget report. */
import { redactSensitiveText } from './member-observability.ts'
import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts'

export const OBSERVABILITY_ROUTE = '/plugins/dsh-agent-teams/observability'
export const OBSERVABILITY_EXPORT_ROUTE = '/plugins/dsh-agent-teams/observability/export'
export const OBSERVABILITY_POLL_MS = 5_000
export const OBSERVABILITY_SCHEMA = 'agent-teams-runtime-observability'
export const OBSERVABILITY_VERSION = 1
export const TRACE_FILTER_TEXT_MAX = 256
export const TRACE_FILTER_LIST_MAX = 32

/** Kinds accepted by the HTTP route. ('budget' is intentionally not offered: the route rejects it.) */
export const TRACE_KINDS = ['model', 'tool', 'retry', 'approval', 'task', 'status'] as const
export type TraceKind = (typeof TRACE_KINDS)[number]
export const TRACE_STATUSES = ['ok', 'error', 'pending', 'cancelled', 'skipped'] as const
export type TraceStatus = (typeof TRACE_STATUSES)[number]
export const TRACE_TEXT_FIELDS = ['memberId', 'taskId', 'attemptId', 'requestId', 'spanId', 'parentSpanId'] as const
export type TraceTextField = (typeof TRACE_TEXT_FIELDS)[number]

export type BudgetHealthState = 'ok' | 'warning' | 'exhausted'
const HEALTH_STATES: readonly BudgetHealthState[] = ['ok', 'warning', 'exhausted']
export const USAGE_SOURCES = ['estimate', 'actual'] as const
export type UsageSource = (typeof USAGE_SOURCES)[number]
export const USAGE_ACTION_KINDS = ['notify', 'pause', 'stop', 'downgrade_model'] as const
export type UsageActionKind = (typeof USAGE_ACTION_KINDS)[number]
export const USAGE_SCOPE_KINDS = ['team', 'project', 'day'] as const
export type UsageScopeKind = (typeof USAGE_SCOPE_KINDS)[number]
export type UsageBudgetReason = 'token' | 'cost'
export type UsageIncompleteReason = 'estimated_usage' | 'unpriced_tokens' | 'no_explicit_rates'
const INCOMPLETE_REASONS: readonly UsageIncompleteReason[] = ['estimated_usage', 'unpriced_tokens', 'no_explicit_rates']

export interface ObservabilityScope { readonly sessionId: string; readonly teamId: string }
type FetchImpl = typeof fetch

/** Typed failure: only a bounded machine code and HTTP status cross the UI boundary; raw server prose is never rendered. */
export class ObservabilityRequestError extends Error {
  readonly code: string
  readonly status?: number
  constructor(code: string, status?: number, detail?: string) {
    super(detail ?? code)
    this.name = 'ObservabilityRequestError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}
export function asObservabilityError(error: unknown): ObservabilityRequestError {
  if (error instanceof ObservabilityRequestError) return error
  return new ObservabilityRequestError('invalid_response')
}

// ---------------------------------------------------------------------------
// Parsed, already-redacted view models
// ---------------------------------------------------------------------------

export interface TraceField { readonly key: string; readonly value: string }
export interface TraceRecordView {
  readonly seq: number
  readonly kind: TraceKind
  readonly status: TraceStatus
  readonly at: number
  readonly teamId: string
  readonly memberId: string | null
  readonly taskId: string | null
  readonly attemptId: string | null
  readonly requestId: string | null
  readonly spanId: string | null
  readonly parentSpanId: string | null
  readonly durationMs: number | null
  /** Kind-specific scalar fields (model/provider, toolName, decision, errorCode, ...). */
  readonly details: readonly TraceField[]
  /** Redacted metadata. Traces never carry prompt or output content. */
  readonly metadata: readonly TraceField[]
}
export interface TraceStoreDiagnosticsView {
  readonly segmentsScanned: number
  readonly linesScanned: number
  readonly corruptLines: number
  readonly oversizeLines: number
  readonly outOfOrderLines: number
}
export interface TracePageView {
  readonly enabled: boolean
  readonly records: readonly TraceRecordView[]
  readonly nextCursor: string | null
  readonly hasMore: boolean
  readonly diagnostics: TraceStoreDiagnosticsView
}
export interface TracePageResult extends TracePageView { readonly generatedAtMs: number; readonly stateRoot: string }

export interface BudgetSummaryView { readonly ok: number; readonly warning: number; readonly exhausted: number }
export interface UsageCostEstimateView {
  readonly kind: 'rate_card_estimate'
  readonly isBilled: false
  readonly currency: 'USD'
  readonly valueUsd: number | null
  readonly exactUsd: string | null
  readonly ratesConfigured: boolean
  readonly complete: boolean
  readonly lowerBound: boolean
  readonly incompleteReasons: readonly UsageIncompleteReason[]
  readonly unpricedTokens: number
  readonly pricedTokens: number
  readonly estimatedRequestCount: number
  readonly actualRequestCount: number
}
export interface TokenCountsView { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number }
export interface UsageAggregateView {
  readonly requestCount: number
  readonly actualRequestCount: number
  readonly estimatedRequestCount: number
  readonly totalTokens: number
  readonly tokensByCategory: TokenCountsView
  readonly tokensFromActual: number
  readonly tokensFromEstimate: number
  readonly unpricedTokens: number
  readonly pricedTokens: number
  readonly cost: UsageCostEstimateView
}
export interface UsageScopeBudgetView {
  readonly scope: UsageScopeKind
  readonly scopeId: string
  readonly ruleId: string
  readonly active: boolean
  readonly budget: { readonly maxTokens: number | null; readonly maxCostUsd: number | null; readonly maxCostUsdExact: string | null; readonly warningRatio: number }
  readonly state: BudgetHealthState
  readonly reasons: readonly UsageBudgetReason[]
  readonly exhaustedReasons: readonly UsageBudgetReason[]
  readonly warningReasons: readonly UsageBudgetReason[]
  readonly usage: UsageAggregateView
}
export interface UsageDayReportView { readonly day: string; readonly active: boolean; readonly usage: UsageAggregateView; readonly budget: UsageScopeBudgetView | null }
export interface UsageModelReportView { readonly model: string; readonly usage: UsageAggregateView }
export interface UsageRequestRecordView {
  readonly teamId: string
  readonly projectId: string | null
  readonly requestId: string
  readonly source: UsageSource
  readonly model: string
  readonly atMs: number
  readonly updatedAtMs: number
  readonly day: string
  readonly tokens: TokenCountsView
  readonly totalTokens: number
}
export interface UsageBudgetActionView {
  readonly id: string
  readonly kind: UsageActionKind
  readonly scope: UsageScopeKind
  readonly scopeId: string
  readonly ruleId: string
  readonly state: 'warning' | 'exhausted'
  readonly reasons: readonly UsageBudgetReason[]
  readonly evaluatedAtMs: number
  readonly suggestedModel: string | null
  readonly summary: string
}
export interface UsageReportView {
  readonly schema: 'agent-teams-usage-budget-report'
  readonly version: 1
  readonly generatedAtMs: number
  readonly requestedNowMs: number
  readonly clockAdjusted: boolean
  readonly activeDay: string
  readonly state: BudgetHealthState
  readonly summary: BudgetSummaryView
  readonly costNotice: string
  readonly totals: UsageAggregateView
  readonly activeScopes: readonly UsageScopeBudgetView[]
  readonly days: readonly UsageDayReportView[]
  readonly models: readonly UsageModelReportView[]
  readonly requests: readonly UsageRequestRecordView[]
  readonly actions: readonly UsageBudgetActionView[]
}
export type ObservabilityBudgetView =
  | { readonly enabled: false }
  | {
    readonly enabled: true
    readonly schema: 'agent-teams-runtime-observability'
    readonly version: 1
    readonly generatedAtMs: number
    readonly stateRoot: string
    readonly projectId: string
    readonly ledgerFile: string
    readonly report: UsageReportView
  }
export interface ObservabilityTracingView { readonly enabled: boolean; readonly dir: string }
export interface ObservabilityEvaluationView {
  readonly atMs: number
  readonly state: string
  readonly summary: BudgetSummaryView
  readonly actionIds: readonly string[]
}
export interface ObservabilityBudgetsView {
  readonly enabled: boolean
  readonly projectId: string
  readonly pollIntervalMs: number
  readonly running: boolean
  readonly lastPollAtMs: number | null
  readonly lastPollError: string | null
  readonly evaluations: Readonly<Record<string, ObservabilityEvaluationView>>
}
export interface ObservabilityDiagnosticView { readonly atMs: number; readonly code: string; readonly message: string; readonly stateRoot: string | null }
export interface ObservabilityNoticeView {
  readonly id: string
  readonly atMs: number
  readonly stateRoot: string
  readonly teamId: string
  readonly actionId: string
  readonly kind: UsageActionKind
  readonly budgetState: 'warning' | 'exhausted'
  readonly scope: UsageScopeKind
  readonly scopeId: string
  readonly ruleId: string
  readonly reasons: readonly UsageBudgetReason[]
  readonly summary: string
  readonly suggestedModel: string | null
}
export interface ObservabilityStatusView {
  readonly tracing: ObservabilityTracingView
  readonly budgets: ObservabilityBudgetsView
  readonly diagnostics: readonly ObservabilityDiagnosticView[]
  readonly notices: readonly ObservabilityNoticeView[]
}
export interface ObservabilityOverviewView {
  readonly schema: typeof OBSERVABILITY_SCHEMA
  readonly version: 1
  readonly generatedAtMs: number
  readonly teamId: string
  readonly stateRoot: string
  readonly status: ObservabilityStatusView
  readonly traces: TracePageView
  readonly budget: ObservabilityBudgetView
}
export interface ObservabilityStatusResult { readonly generatedAtMs: number; readonly stateRoot: string; readonly status: ObservabilityStatusView }
export interface ObservabilityBudgetResult { readonly generatedAtMs: number; readonly stateRoot: string; readonly budget: ObservabilityBudgetView }

// ---------------------------------------------------------------------------
// Strict parsers. Unknown extra fields are ignored for forward compatibility;
// known fields with the wrong shape reject the whole response as invalid_response.
// ---------------------------------------------------------------------------

type JsonRecord = Record<string, unknown>
function isRecord(value: unknown): value is JsonRecord { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function fail(detail: string): never { throw new ObservabilityRequestError('invalid_response', undefined, detail) }
function obj(value: unknown, what: string): JsonRecord { if (!isRecord(value)) fail(what + ' must be an object'); return value }
function arr(value: unknown, what: string): unknown[] { if (!Array.isArray(value)) fail(what + ' must be an array'); return value }
function bool(value: unknown, what: string): boolean { if (typeof value !== 'boolean') fail(what + ' must be a boolean'); return value }
function num(value: unknown, what: string): number { if (typeof value !== 'number' || !Number.isFinite(value)) fail(what + ' must be a finite number'); return value }
function nonNeg(value: unknown, what: string): number { const n = num(value, what); if (n < 0) fail(what + ' must not be negative'); return n }
function nonNegInt(value: unknown, what: string): number { const n = nonNeg(value, what); if (!Number.isSafeInteger(n)) fail(what + ' must be a safe integer'); return n }
function strictStr(value: unknown, what: string): string { if (typeof value !== 'string') fail(what + ' must be a string'); return value }
function clean(value: string, max: number): string { return redactSensitiveText(value, max) }
function idText(value: unknown, what: string, max = 256): string { return clean(strictStr(value, what), max) }
function optId(value: unknown, what: string, max = 256): string | null {
  if (value === undefined || value === null) return null
  const cleaned = idText(value, what, max)
  return cleaned === '' ? null : cleaned
}
function optClean(value: unknown, what: string, max: number): string | null {
  if (value === undefined || value === null) return null
  const cleaned = clean(strictStr(value, what), max)
  return cleaned === '' ? null : cleaned
}
function nullableNumber(value: unknown, what: string): number | null { return value === undefined || value === null ? null : nonNeg(value, what) }
function nullableInt(value: unknown, what: string): number | null { return value === undefined || value === null ? null : nonNegInt(value, what) }
function nullableStr(value: unknown, what: string): string | null { return value === undefined || value === null ? null : strictStr(value, what) }
function oneOf<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) fail(what + ' has an unsupported value')
  return value as T
}
function enumList<T extends string>(value: unknown, allowed: readonly T[], what: string): T[] {
  const seen = new Set<T>()
  const out: T[] = []
  for (const item of arr(value, what)) { const parsed = oneOf(item, allowed, what); if (!seen.has(parsed)) { seen.add(parsed); out.push(parsed) } }
  return out
}
function redactedList(value: unknown, what: string, max: number): string[] { return arr(value, what).map(item => clean(strictStr(item, what), max)) }

function parseMetadata(raw: unknown): TraceField[] {
  if (raw === undefined || raw === null) return []
  const record = obj(raw, 'trace metadata')
  const fields: TraceField[] = []
  for (const [key, value] of Object.entries(record)) {
    if (fields.length >= 128) break
    const cleanedKey = clean(key, 80) || '(unnamed)'
    if (typeof value === 'string') fields.push({ key: cleanedKey, value: clean(value, 240) })
    else if (typeof value === 'number' && Number.isFinite(value)) fields.push({ key: cleanedKey, value: String(value) })
    else if (typeof value === 'boolean') fields.push({ key: cleanedKey, value: String(value) })
    else if (value === null) fields.push({ key: cleanedKey, value: '—' })
    else fail('trace metadata values must be string, number, boolean or null')
  }
  return fields
}

const APPROVAL_DECISIONS = ['approved', 'denied', 'expired', 'pending'] as const

export function parseTraceRecord(raw: unknown): TraceRecordView {
  const r = obj(raw, 'trace record')
  const seq = nonNegInt(r['seq'], 'trace.seq')
  const at = nonNeg(r['at'], 'trace.at')
  const kind = oneOf(r['kind'], TRACE_KINDS, 'trace.kind')
  const status = oneOf(r['status'], TRACE_STATUSES, 'trace.status')
  const teamId = idText(r['teamId'], 'trace.teamId', 160)
  const durationMs = nullableNumber(r['durationMs'], 'trace.durationMs')
  const details: TraceField[] = []
  const add = (key: string, value: string): void => { const cleaned = clean(value, 160); if (cleaned !== '') details.push({ key, value: cleaned }) }
  switch (kind) {
    case 'model':
      if (r['model'] !== undefined && r['model'] !== null) add('model', strictStr(r['model'], 'trace.model'))
      if (r['provider'] !== undefined && r['provider'] !== null) add('provider', strictStr(r['provider'], 'trace.provider'))
      break
    case 'tool':
      if (r['toolName'] !== undefined && r['toolName'] !== null) add('toolName', strictStr(r['toolName'], 'trace.toolName'))
      break
    case 'approval':
      if (r['approvalId'] !== undefined && r['approvalId'] !== null) add('approvalId', strictStr(r['approvalId'], 'trace.approvalId'))
      if (r['decision'] !== undefined && r['decision'] !== null) add('decision', oneOf(r['decision'], APPROVAL_DECISIONS, 'trace.decision'))
      break
    case 'retry':
      if (r['retryIndex'] !== undefined && r['retryIndex'] !== null) add('retryIndex', String(nonNegInt(r['retryIndex'], 'trace.retryIndex')))
      if (r['errorCode'] !== undefined && r['errorCode'] !== null) add('errorCode', strictStr(r['errorCode'], 'trace.errorCode'))
      break
    case 'task':
      if (r['taskAction'] !== undefined && r['taskAction'] !== null) add('taskAction', strictStr(r['taskAction'], 'trace.taskAction'))
      break
    case 'status':
      if (r['state'] !== undefined && r['state'] !== null) add('state', strictStr(r['state'], 'trace.state'))
      break
  }
  return {
    seq, kind, status, at, teamId,
    memberId: optId(r['memberId'], 'trace.memberId'),
    taskId: optId(r['taskId'], 'trace.taskId'),
    attemptId: optId(r['attemptId'], 'trace.attemptId'),
    requestId: optId(r['requestId'], 'trace.requestId'),
    spanId: optId(r['spanId'], 'trace.spanId'),
    parentSpanId: optId(r['parentSpanId'], 'trace.parentSpanId'),
    durationMs,
    details,
    metadata: parseMetadata(r['metadata']),
  }
}

export function parseTraceDiagnostics(raw: unknown): TraceStoreDiagnosticsView {
  const r = obj(raw, 'traces.diagnostics')
  return {
    segmentsScanned: nonNegInt(r['segmentsScanned'], 'diagnostics.segmentsScanned'),
    linesScanned: nonNegInt(r['linesScanned'], 'diagnostics.linesScanned'),
    corruptLines: nonNegInt(r['corruptLines'], 'diagnostics.corruptLines'),
    oversizeLines: nonNegInt(r['oversizeLines'], 'diagnostics.oversizeLines'),
    outOfOrderLines: nonNegInt(r['outOfOrderLines'], 'diagnostics.outOfOrderLines'),
  }
}
export function parseTracePage(raw: unknown): TracePageView {
  const r = obj(raw, 'traces')
  return {
    enabled: bool(r['enabled'], 'traces.enabled'),
    records: arr(r['records'], 'traces.records').map(parseTraceRecord),
    nextCursor: nullableStr(r['nextCursor'], 'traces.nextCursor'),
    hasMore: bool(r['hasMore'], 'traces.hasMore'),
    diagnostics: parseTraceDiagnostics(r['diagnostics']),
  }
}

function parseSummary(raw: unknown, what: string): BudgetSummaryView {
  const r = obj(raw, what)
  return { ok: nonNegInt(r['ok'], what + '.ok'), warning: nonNegInt(r['warning'], what + '.warning'), exhausted: nonNegInt(r['exhausted'], what + '.exhausted') }
}
function parseTokenCounts(raw: unknown, what: string): TokenCountsView {
  const r = obj(raw, what)
  return { input: nonNegInt(r['input'], what + '.input'), output: nonNegInt(r['output'], what + '.output'), cacheRead: nonNegInt(r['cacheRead'], what + '.cacheRead'), cacheWrite: nonNegInt(r['cacheWrite'], what + '.cacheWrite') }
}
function parseCost(raw: unknown, what: string): UsageCostEstimateView {
  const r = obj(raw, what)
  if (r['kind'] !== 'rate_card_estimate') fail(what + '.kind must be rate_card_estimate')
  if (r['isBilled'] !== false) fail(what + '.isBilled must be false')
  if (r['currency'] !== 'USD') fail(what + '.currency must be USD')
  return {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD',
    valueUsd: r['valueUsd'] === null || r['valueUsd'] === undefined ? null : num(r['valueUsd'], what + '.valueUsd'),
    exactUsd: nullableStr(r['exactUsd'], what + '.exactUsd'),
    ratesConfigured: bool(r['ratesConfigured'], what + '.ratesConfigured'),
    complete: bool(r['complete'], what + '.complete'),
    lowerBound: bool(r['lowerBound'], what + '.lowerBound'),
    incompleteReasons: enumList(r['incompleteReasons'], INCOMPLETE_REASONS, what + '.incompleteReasons'),
    unpricedTokens: nonNegInt(r['unpricedTokens'], what + '.unpricedTokens'),
    pricedTokens: nonNegInt(r['pricedTokens'], what + '.pricedTokens'),
    estimatedRequestCount: nonNegInt(r['estimatedRequestCount'], what + '.estimatedRequestCount'),
    actualRequestCount: nonNegInt(r['actualRequestCount'], what + '.actualRequestCount'),
  }
}
function parseAggregate(raw: unknown, what: string): UsageAggregateView {
  const r = obj(raw, what)
  return {
    requestCount: nonNegInt(r['requestCount'], what + '.requestCount'),
    actualRequestCount: nonNegInt(r['actualRequestCount'], what + '.actualRequestCount'),
    estimatedRequestCount: nonNegInt(r['estimatedRequestCount'], what + '.estimatedRequestCount'),
    totalTokens: nonNegInt(r['totalTokens'], what + '.totalTokens'),
    tokensByCategory: parseTokenCounts(r['tokensByCategory'], what + '.tokensByCategory'),
    tokensFromActual: nonNegInt(r['tokensFromActual'], what + '.tokensFromActual'),
    tokensFromEstimate: nonNegInt(r['tokensFromEstimate'], what + '.tokensFromEstimate'),
    unpricedTokens: nonNegInt(r['unpricedTokens'], what + '.unpricedTokens'),
    pricedTokens: nonNegInt(r['pricedTokens'], what + '.pricedTokens'),
    cost: parseCost(r['cost'], what + '.cost'),
  }
}
const USAGE_BUDGET_REASONS: readonly UsageBudgetReason[] = ['token', 'cost']
function parseScopeBudget(raw: unknown, what: string): UsageScopeBudgetView {
  const r = obj(raw, what)
  const budgetRaw = obj(r['budget'], what + '.budget')
  const warningRatio = num(budgetRaw['warningRatio'], what + '.budget.warningRatio')
  if (warningRatio < 0 || warningRatio > 1) fail(what + '.budget.warningRatio is out of range')
  return {
    scope: oneOf(r['scope'], USAGE_SCOPE_KINDS, what + '.scope'),
    scopeId: idText(r['scopeId'], what + '.scopeId', 256),
    ruleId: idText(r['ruleId'], what + '.ruleId', 256),
    active: bool(r['active'], what + '.active'),
    budget: {
      maxTokens: nullableInt(budgetRaw['maxTokens'], what + '.budget.maxTokens'),
      maxCostUsd: nullableNumber(budgetRaw['maxCostUsd'], what + '.budget.maxCostUsd'),
      maxCostUsdExact: nullableStr(budgetRaw['maxCostUsdExact'], what + '.budget.maxCostUsdExact'),
      warningRatio,
    },
    state: oneOf(r['state'], HEALTH_STATES, what + '.state'),
    reasons: enumList(r['reasons'], USAGE_BUDGET_REASONS, what + '.reasons'),
    exhaustedReasons: enumList(r['exhaustedReasons'], USAGE_BUDGET_REASONS, what + '.exhaustedReasons'),
    warningReasons: enumList(r['warningReasons'], USAGE_BUDGET_REASONS, what + '.warningReasons'),
    usage: parseAggregate(r['usage'], what + '.usage'),
  }
}
export function parseUsageReport(raw: unknown): UsageReportView {
  const r = obj(raw, 'budget.report')
  if (r['schema'] !== 'agent-teams-usage-budget-report') fail('budget.report.schema mismatch')
  if (r['version'] !== 1) fail('budget.report.version unsupported')
  return {
    schema: 'agent-teams-usage-budget-report', version: 1,
    generatedAtMs: nonNeg(r['generatedAtMs'], 'report.generatedAtMs'),
    requestedNowMs: nonNeg(r['requestedNowMs'], 'report.requestedNowMs'),
    clockAdjusted: bool(r['clockAdjusted'], 'report.clockAdjusted'),
    activeDay: idText(r['activeDay'], 'report.activeDay', 32),
    state: oneOf(r['state'], HEALTH_STATES, 'report.state'),
    summary: parseSummary(r['summary'], 'report.summary'),
    costNotice: clean(strictStr(r['costNotice'], 'report.costNotice'), 320),
    totals: parseAggregate(r['totals'], 'report.totals'),
    activeScopes: arr(r['activeScopes'], 'report.activeScopes').map((item, i) => parseScopeBudget(item, 'report.activeScopes[' + i + ']')),
    days: arr(r['days'], 'report.days').map((item, i) => {
      const d = obj(item, 'report.days[' + i + ']')
      return {
        day: idText(d['day'], 'report.days.day', 32),
        active: bool(d['active'], 'report.days.active'),
        usage: parseAggregate(d['usage'], 'report.days.usage'),
        budget: d['budget'] === null || d['budget'] === undefined ? null : parseScopeBudget(d['budget'], 'report.days.budget'),
      }
    }),
    models: arr(r['models'], 'report.models').map((item, i) => {
      const m = obj(item, 'report.models[' + i + ']')
      return { model: idText(m['model'], 'report.models.model', 160), usage: parseAggregate(m['usage'], 'report.models.usage') }
    }),
    requests: arr(r['requests'], 'report.requests').map((item, i) => {
      const q = obj(item, 'report.requests[' + i + ']')
      return {
        teamId: idText(q['teamId'], 'report.requests.teamId', 160),
        projectId: optId(q['projectId'], 'report.requests.projectId', 160),
        requestId: idText(q['requestId'], 'report.requests.requestId', 160),
        source: oneOf(q['source'], USAGE_SOURCES, 'report.requests.source'),
        model: idText(q['model'], 'report.requests.model', 160),
        atMs: nonNeg(q['atMs'], 'report.requests.atMs'),
        updatedAtMs: nonNeg(q['updatedAtMs'], 'report.requests.updatedAtMs'),
        day: idText(q['day'], 'report.requests.day', 32),
        tokens: parseTokenCounts(q['tokens'], 'report.requests.tokens'),
        totalTokens: nonNegInt(q['totalTokens'], 'report.requests.totalTokens'),
      }
    }),
    actions: arr(r['actions'], 'report.actions').map((item, i) => {
      const a = obj(item, 'report.actions[' + i + ']')
      return {
        id: idText(a['id'], 'report.actions.id', 256),
        kind: oneOf(a['kind'], USAGE_ACTION_KINDS, 'report.actions.kind'),
        scope: oneOf(a['scope'], USAGE_SCOPE_KINDS, 'report.actions.scope'),
        scopeId: idText(a['scopeId'], 'report.actions.scopeId', 256),
        ruleId: idText(a['ruleId'], 'report.actions.ruleId', 256),
        state: oneOf(a['state'], ['warning', 'exhausted'] as const, 'report.actions.state'),
        reasons: enumList(a['reasons'], USAGE_BUDGET_REASONS, 'report.actions.reasons'),
        evaluatedAtMs: nonNeg(a['evaluatedAtMs'], 'report.actions.evaluatedAtMs'),
        suggestedModel: optClean(a['suggestedModel'], 'report.actions.suggestedModel', 160),
        summary: clean(strictStr(a['summary'], 'report.actions.summary'), 280),
      }
    }),
  }
}
export function parseBudgetView(raw: unknown): ObservabilityBudgetView {
  const r = obj(raw, 'budget')
  if (!bool(r['enabled'], 'budget.enabled')) return { enabled: false }
  // The wrapper reuses the runtime-observability envelope; the ledger schema lives on report.schema.
  if (r['schema'] !== OBSERVABILITY_SCHEMA) fail('budget.schema mismatch')
  if (r['version'] !== 1) fail('budget.version unsupported')
  return {
    enabled: true, schema: 'agent-teams-runtime-observability', version: 1,
    generatedAtMs: nonNeg(r['generatedAtMs'], 'budget.generatedAtMs'),
    stateRoot: idText(r['stateRoot'], 'budget.stateRoot', 512),
    projectId: idText(r['projectId'], 'budget.projectId', 160),
    ledgerFile: idText(r['ledgerFile'], 'budget.ledgerFile', 160),
    report: parseUsageReport(r['report']),
  }
}
export function parseStatusView(raw: unknown): ObservabilityStatusView {
  const r = obj(raw, 'status')
  const tracing = obj(r['tracing'], 'status.tracing')
  const budgets = obj(r['budgets'], 'status.budgets')
  const evaluationsRaw = obj(budgets['evaluations'], 'status.budgets.evaluations')
  const evaluations: Record<string, ObservabilityEvaluationView> = {}
  for (const [key, value] of Object.entries(evaluationsRaw)) {
    const e = obj(value, 'status.budgets.evaluations entry')
    evaluations[clean(key, 512)] = {
      atMs: nonNeg(e['atMs'], 'evaluation.atMs'),
      state: clean(strictStr(e['state'], 'evaluation.state'), 40),
      summary: parseSummary(e['summary'], 'evaluation.summary'),
      actionIds: redactedList(e['actionIds'], 'evaluation.actionIds', 256),
    }
  }
  return {
    tracing: { enabled: bool(tracing['enabled'], 'status.tracing.enabled'), dir: idText(tracing['dir'], 'status.tracing.dir', 512) },
    budgets: {
      enabled: bool(budgets['enabled'], 'status.budgets.enabled'),
      projectId: idText(budgets['projectId'], 'status.budgets.projectId', 160),
      pollIntervalMs: nonNeg(budgets['pollIntervalMs'], 'status.budgets.pollIntervalMs'),
      running: bool(budgets['running'], 'status.budgets.running'),
      lastPollAtMs: nullableNumber(budgets['lastPollAtMs'], 'status.budgets.lastPollAtMs'),
      lastPollError: optClean(budgets['lastPollError'], 'status.budgets.lastPollError', 280),
      evaluations,
    },
    diagnostics: arr(r['diagnostics'], 'status.diagnostics').map((item, i) => {
      const d = obj(item, 'status.diagnostics[' + i + ']')
      return {
        atMs: nonNeg(d['atMs'], 'diagnostic.atMs'),
        code: idText(d['code'], 'diagnostic.code', 64),
        message: clean(strictStr(d['message'], 'diagnostic.message'), 280),
        stateRoot: optId(d['stateRoot'], 'diagnostic.stateRoot', 512),
      }
    }),
    notices: arr(r['notices'], 'status.notices').map((item, i) => {
      const n = obj(item, 'status.notices[' + i + ']')
      return {
        id: idText(n['id'], 'notice.id', 256),
        atMs: nonNeg(n['atMs'], 'notice.atMs'),
        stateRoot: idText(n['stateRoot'], 'notice.stateRoot', 512),
        teamId: idText(n['teamId'], 'notice.teamId', 160),
        actionId: idText(n['actionId'], 'notice.actionId', 256),
        kind: oneOf(n['kind'], USAGE_ACTION_KINDS, 'notice.kind'),
        budgetState: oneOf(n['budgetState'], ['warning', 'exhausted'] as const, 'notice.budgetState'),
        scope: oneOf(n['scope'], USAGE_SCOPE_KINDS, 'notice.scope'),
        scopeId: idText(n['scopeId'], 'notice.scopeId', 256),
        ruleId: idText(n['ruleId'], 'notice.ruleId', 256),
        reasons: enumList(n['reasons'], USAGE_BUDGET_REASONS, 'notice.reasons'),
        summary: clean(strictStr(n['summary'], 'notice.summary'), 280),
        suggestedModel: optClean(n['suggestedModel'], 'notice.suggestedModel', 160),
      }
    }),
  }
}
interface ResponseBase { readonly schema: typeof OBSERVABILITY_SCHEMA; readonly version: 1; readonly generatedAtMs: number; readonly teamId: string; readonly stateRoot: string }
function parseBase(raw: unknown): { base: ResponseBase; record: JsonRecord } {
  const record = obj(raw, 'observability response')
  if (record['schema'] !== OBSERVABILITY_SCHEMA) fail('observability schema mismatch')
  if (record['version'] !== 1) fail('observability version unsupported')
  const base: ResponseBase = {
    schema: OBSERVABILITY_SCHEMA, version: 1,
    generatedAtMs: nonNeg(record['generatedAtMs'], 'generatedAtMs'),
    teamId: idText(record['teamId'], 'teamId', 160),
    stateRoot: idText(record['stateRoot'], 'stateRoot', 512),
  }
  return { base, record }
}
export function parseOverviewResponse(raw: unknown): ObservabilityOverviewView {
  const { base, record } = parseBase(raw)
  return { ...base, status: parseStatusView(record['status']), traces: parseTracePage(record['traces']), budget: parseBudgetView(record['budget']) }
}
export function parseTracesResponse(raw: unknown): TracePageResult {
  const { base, record } = parseBase(raw)
  return { generatedAtMs: base.generatedAtMs, stateRoot: base.stateRoot, ...parseTracePage(record['traces']) }
}
export function parseStatusResponse(raw: unknown): ObservabilityStatusResult {
  const { base, record } = parseBase(raw)
  return { generatedAtMs: base.generatedAtMs, stateRoot: base.stateRoot, status: parseStatusView(record['status']) }
}
export function parseBudgetResponse(raw: unknown): ObservabilityBudgetResult {
  const { base, record } = parseBase(raw)
  return { generatedAtMs: base.generatedAtMs, stateRoot: base.stateRoot, budget: parseBudgetView(record['budget']) }
}

// ---------------------------------------------------------------------------
// Trace filters (draft text -> validated filter -> query parameters)
// ---------------------------------------------------------------------------

export interface TraceFilter {
  readonly kinds: readonly TraceKind[]
  readonly statuses: readonly TraceStatus[]
  readonly memberId: string
  readonly taskId: string
  readonly attemptId: string
  readonly requestId: string
  readonly spanId: string
  readonly parentSpanId: string
  readonly from: number | null
  readonly to: number | null
}
export interface TraceFilterDraft {
  readonly kinds: readonly TraceKind[]
  readonly statuses: readonly TraceStatus[]
  readonly memberId: string
  readonly taskId: string
  readonly attemptId: string
  readonly requestId: string
  readonly spanId: string
  readonly parentSpanId: string
  /** datetime-local text (local time zone) or an ISO date-time; empty means unbounded. */
  readonly fromText: string
  readonly toText: string
}
export type TraceFilterIssue = 'fromInvalid' | 'toInvalid' | 'rangeInverted' | 'textTooLong'
export type TraceFilterValidation =
  | { readonly ok: true; readonly filter: TraceFilter }
  | { readonly ok: false; readonly issue: TraceFilterIssue; readonly field: TraceTextField | 'from' | 'to' }

export const EMPTY_TRACE_FILTER: TraceFilter = Object.freeze({
  kinds: [], statuses: [], memberId: '', taskId: '', attemptId: '', requestId: '', spanId: '', parentSpanId: '', from: null, to: null,
})
export const EMPTY_TRACE_DRAFT: TraceFilterDraft = Object.freeze({
  kinds: [], statuses: [], memberId: '', taskId: '', attemptId: '', requestId: '', spanId: '', parentSpanId: '', fromText: '', toText: '',
})

function pad2(value: number): string { return value < 10 ? '0' + String(value) : String(value) }
/** Format epoch ms as a datetime-local value in the browser's local time zone (minute precision). */
export function toLocalDateTimeInput(ms: number): string {
  const date = new Date(ms)
  if (!Number.isFinite(date.getTime())) return ''
  return String(date.getFullYear()) + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) + 'T' + pad2(date.getHours()) + ':' + pad2(date.getMinutes())
}
export function parseTimeBound(textValue: string): number | null | 'invalid' {
  const trimmed = textValue.trim()
  if (trimmed === '') return null
  const parsed = new Date(trimmed).getTime()
  if (!Number.isFinite(parsed) || parsed < 0) return 'invalid'
  return parsed
}
export function validateTraceDraft(draft: TraceFilterDraft): TraceFilterValidation {
  for (const field of TRACE_TEXT_FIELDS) {
    if (draft[field].trim().length > TRACE_FILTER_TEXT_MAX) return { ok: false, issue: 'textTooLong', field }
  }
  const from = parseTimeBound(draft.fromText)
  if (from === 'invalid') return { ok: false, issue: 'fromInvalid', field: 'from' }
  const to = parseTimeBound(draft.toText)
  if (to === 'invalid') return { ok: false, issue: 'toInvalid', field: 'to' }
  if (from !== null && to !== null && from > to) return { ok: false, issue: 'rangeInverted', field: 'to' }
  const filter: TraceFilter = {
    kinds: TRACE_KINDS.filter(kind => draft.kinds.includes(kind)).slice(0, TRACE_FILTER_LIST_MAX),
    statuses: TRACE_STATUSES.filter(status => draft.statuses.includes(status)).slice(0, TRACE_FILTER_LIST_MAX),
    memberId: draft.memberId.trim(), taskId: draft.taskId.trim(), attemptId: draft.attemptId.trim(),
    requestId: draft.requestId.trim(), spanId: draft.spanId.trim(), parentSpanId: draft.parentSpanId.trim(),
    from, to,
  }
  return { ok: true, filter }
}
export function filterToDraft(filter: TraceFilter): TraceFilterDraft {
  return {
    kinds: [...filter.kinds], statuses: [...filter.statuses],
    memberId: filter.memberId, taskId: filter.taskId, attemptId: filter.attemptId,
    requestId: filter.requestId, spanId: filter.spanId, parentSpanId: filter.parentSpanId,
    fromText: filter.from === null ? '' : toLocalDateTimeInput(filter.from),
    toText: filter.to === null ? '' : toLocalDateTimeInput(filter.to),
  }
}
export function toggleListValue<T>(values: readonly T[], value: T): T[] {
  return values.includes(value) ? values.filter(item => item !== value) : [...values, value]
}
export function hasActiveTraceFilters(filter: TraceFilter): boolean {
  return filter.kinds.length > 0 || filter.statuses.length > 0 || filter.from !== null || filter.to !== null
    || TRACE_TEXT_FIELDS.some(field => filter[field].trim() !== '')
}
/** Query params exactly as the route accepts them; empty values are omitted, never sent as blank filters. */
export function traceFilterParams(filter: TraceFilter): Record<string, string> {
  const params: Record<string, string> = {}
  if (filter.kinds.length > 0) params['kinds'] = TRACE_KINDS.filter(kind => filter.kinds.includes(kind)).join(',')
  if (filter.statuses.length > 0) params['statuses'] = TRACE_STATUSES.filter(status => filter.statuses.includes(status)).join(',')
  for (const field of TRACE_TEXT_FIELDS) {
    const value = filter[field].trim()
    if (value !== '') params[field] = value
  }
  if (filter.from !== null) params['from'] = String(filter.from)
  if (filter.to !== null) params['to'] = String(filter.to)
  return params
}
function search(path: string, params: Record<string, string>): string { return path + '?' + new URLSearchParams(params).toString() }
export function buildObservabilityUrl(scope: ObservabilityScope, view: 'overview' | 'status' | 'traces' | 'budget', options: { readonly filter?: TraceFilter; readonly cursor?: string | null } = {}): string {
  const params: Record<string, string> = { sessionId: scope.sessionId, teamId: scope.teamId, view }
  if (view === 'traces' && options.filter !== undefined) Object.assign(params, traceFilterParams(options.filter))
  if (view === 'traces' && typeof options.cursor === 'string' && options.cursor !== '') params['cursor'] = options.cursor
  return search(OBSERVABILITY_ROUTE, params)
}
export function buildObservabilityExportUrl(scope: ObservabilityScope, format: 'traces' | 'budget', filter?: TraceFilter): string {
  const params: Record<string, string> = { sessionId: scope.sessionId, teamId: scope.teamId, format }
  if (format === 'traces' && filter !== undefined) Object.assign(params, traceFilterParams(filter))
  return search(OBSERVABILITY_EXPORT_ROUTE, params)
}

// ---------------------------------------------------------------------------
// HTTP reads and downloads
// ---------------------------------------------------------------------------

const ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/
async function requestJson(url: string, fetchImpl: FetchImpl = fetch): Promise<unknown> {
  let response: Response
  try { response = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store' }) } catch { throw new ObservabilityRequestError('network') }
  const raw = await response.text().catch(() => '')
  let body: unknown = undefined
  if (raw !== '') { try { body = JSON.parse(raw) as unknown } catch { body = undefined } }
  if (!response.ok) {
    let code = 'http_error'
    if (isRecord(body) && typeof body['code'] === 'string' && ERROR_CODE_PATTERN.test(body['code'])) code = body['code']
    throw new ObservabilityRequestError(code, response.status)
  }
  if (body === undefined) throw new ObservabilityRequestError('invalid_response', response.status)
  return body
}
async function readExport(url: string, fetchImpl: FetchImpl = fetch): Promise<{ text: string; headers: Headers }> {
  let response: Response
  try { response = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store' }) } catch { throw new ObservabilityRequestError('network') }
  const raw = await response.text().catch(() => '')
  if (!response.ok) {
    let code = 'http_error'
    try { const body = JSON.parse(raw) as unknown; if (isRecord(body) && typeof body['code'] === 'string' && ERROR_CODE_PATTERN.test(body['code'])) code = body['code'] } catch { /* non-JSON error body */ }
    throw new ObservabilityRequestError(code, response.status)
  }
  try { JSON.parse(raw) } catch { throw new ObservabilityRequestError('invalid_response', response.status) }
  return { text: raw, headers: response.headers }
}
function exportFilename(headers: Headers, fallback: string): string {
  const disposition = headers.get('content-disposition') ?? ''
  const match = /filename="([^"]+)"/i.exec(disposition)
  const candidate = match?.[1] ?? ''
  return /^[A-Za-z0-9._-]{1,160}$/.test(candidate) && !candidate.startsWith('.') ? candidate : fallback
}
export interface TraceBundleExport { readonly filename: string; readonly text: string; readonly eventCount: number | null; readonly schemaVersion: string | null }
export interface BudgetReportExport { readonly filename: string; readonly text: string }

export async function fetchObservabilityOverview(input: ObservabilityScope & { readonly fetchImpl?: FetchImpl }): Promise<ObservabilityOverviewView> {
  return parseOverviewResponse(await requestJson(buildObservabilityUrl(input, 'overview'), input.fetchImpl))
}
export async function fetchObservabilityTraces(input: ObservabilityScope & { readonly filter?: TraceFilter; readonly cursor?: string | null; readonly fetchImpl?: FetchImpl }): Promise<TracePageResult> {
  return parseTracesResponse(await requestJson(buildObservabilityUrl(input, 'traces', { filter: input.filter, cursor: input.cursor ?? null }), input.fetchImpl))
}
export async function fetchTraceBundleExport(input: ObservabilityScope & { readonly filter?: TraceFilter; readonly fetchImpl?: FetchImpl }): Promise<TraceBundleExport> {
  const { text, headers } = await readExport(buildObservabilityExportUrl(input, 'traces', input.filter), input.fetchImpl)
  const countHeader = headers.get('x-agent-teams-trace-events')
  const count = countHeader !== null && /^\d{1,12}$/.test(countHeader.trim()) ? Number(countHeader.trim()) : null
  const schemaVersion = headers.get('x-agent-teams-trace-schema-version')
  return { filename: exportFilename(headers, 'agent-teams-trace-bundle.json'), text, eventCount: count, schemaVersion: schemaVersion === null ? null : schemaVersion.slice(0, 16) }
}
export async function fetchBudgetReportExport(input: ObservabilityScope & { readonly fetchImpl?: FetchImpl }): Promise<BudgetReportExport> {
  const { text, headers } = await readExport(buildObservabilityExportUrl(input, 'budget'), input.fetchImpl)
  return { filename: exportFilename(headers, 'agent-teams-budget-report.json'), text }
}
/** Trigger a client-side download of export text. Returns false outside a DOM (never throws). */
export function downloadTextFile(filename: string, text: string): boolean {
  if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false
  const safe = /^[A-Za-z0-9._-]{1,160}$/.test(filename) && !filename.startsWith('.') ? filename : 'agent-teams-export.json'
  const href = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }))
  try {
    const anchor = document.createElement('a')
    anchor.href = href
    anchor.download = safe
    anchor.rel = 'noopener'
    anchor.style.display = 'none'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } finally {
    if (typeof window !== 'undefined') window.setTimeout(() => { URL.revokeObjectURL(href) }, 1_000)
  }
  return true
}

// ---------------------------------------------------------------------------
// Strict vs rate-card display helpers (no computation of money, only formatting)
// ---------------------------------------------------------------------------

/** Absent rates stay "unavailable" — never rendered as $0. */
export function formatCostEstimate(cost: Pick<UsageCostEstimateView, 'valueUsd' | 'exactUsd'>): string | null {
  return formatUsdPair(cost.valueUsd, cost.exactUsd)
}
export function formatUsdPair(valueUsd: number | null, exactUsd: string | null): string | null {
  if (exactUsd !== null && /^\d+(\.\d+)?$/.test(exactUsd)) {
    const [whole = '0', fraction = ''] = exactUsd.split('.')
    const grouped = whole.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    const trimmed = fraction.replace(/0+$/, '')
    return '$' + grouped + (trimmed === '' ? '' : '.' + trimmed.slice(0, 12))
  }
  if (valueUsd === null || !Number.isFinite(valueUsd) || valueUsd < 0) return null
  return '$' + valueUsd.toFixed(8).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
}
/** Merge two seq-ordered pages, deduplicating by durable seq and keeping ascending order. */
export function mergeTraceRecords(base: readonly TraceRecordView[], appended: readonly TraceRecordView[]): TraceRecordView[] {
  const bySeq = new Map<number, TraceRecordView>()
  for (const record of base) bySeq.set(record.seq, record)
  for (const record of appended) if (!bySeq.has(record.seq)) bySeq.set(record.seq, record)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

const OBSERVABILITY_ERROR_KEYS: Readonly<Record<string, AgentTeamsLocaleKey>> = {
  network: 'obs.error.network', invalid_response: 'obs.error.invalid_response', http_error: 'obs.error.http_error',
  invalid_request: 'obs.error.invalid_request', invalid_query: 'obs.error.invalid_query', invalid_bundle: 'obs.error.invalid_bundle',
  team_not_found: 'obs.error.team_not_found', trace_export_unavailable: 'obs.error.trace_export_unavailable', budget_export_unavailable: 'obs.error.budget_export_unavailable',
  unauthorized: 'obs.error.unauthorized', forbidden: 'obs.error.forbidden', authentication_unavailable: 'obs.error.authentication_unavailable',
  lock_timeout: 'obs.error.lock_timeout', budget_lock_timeout: 'obs.error.budget_lock_timeout', budget_invalid_input: 'obs.error.budget_invalid_input',
  budget_invalid_state: 'obs.error.budget_invalid_state', budget_config_mismatch: 'obs.error.budget_config_mismatch',
  internal_error: 'obs.error.internal_error', method_not_allowed: 'obs.error.method_not_allowed',
  download_unavailable: 'obs.error.download_unavailable',
}
export function observabilityErrorKey(code: string): AgentTeamsLocaleKey {
  return OBSERVABILITY_ERROR_KEYS[code] ?? 'obs.error.generic'
}
export function formatObservabilityError(t: AgentTeamsTranslate, error: Pick<ObservabilityRequestError, 'code' | 'status'>): string {
  return t(observabilityErrorKey(error.code), { status: error.status === undefined ? '—' : String(error.status), code: error.code })
}
export function traceKindKey(kind: TraceKind): AgentTeamsLocaleKey { return ('obs.trace.kind.' + kind) as AgentTeamsLocaleKey }
export function traceStatusKey(status: TraceStatus): AgentTeamsLocaleKey { return ('obs.trace.status.' + status) as AgentTeamsLocaleKey }
export function healthStateKey(state: BudgetHealthState): AgentTeamsLocaleKey { return ('obs.budget.health.' + state) as AgentTeamsLocaleKey }
export function scopeKindKey(scope: UsageScopeKind): AgentTeamsLocaleKey { return ('obs.budget.scope.' + scope) as AgentTeamsLocaleKey }
export function usageSourceKey(source: UsageSource): AgentTeamsLocaleKey { return ('obs.budget.source.' + source) as AgentTeamsLocaleKey }
export function budgetReasonKey(reason: UsageBudgetReason): AgentTeamsLocaleKey { return ('obs.budget.reason.' + reason) as AgentTeamsLocaleKey }
export function incompleteReasonKey(reason: UsageIncompleteReason): AgentTeamsLocaleKey { return ('obs.budget.incomplete.' + reason) as AgentTeamsLocaleKey }
export function actionKindKey(kind: UsageActionKind): AgentTeamsLocaleKey { return ('obs.budget.actionKind.' + kind) as AgentTeamsLocaleKey }
const TRACE_METADATA_LABEL_KEYS: ReadonlySet<string> = new Set([
  'phase', 'usageSource', 'outputChars', 'estimatedInputTokens', 'estimatedOutputTokens', 'errorCode', 'decision', 'toolName', 'retryIndex',
  'delayMs', 'maxRetries', 'actionKind', 'budgetScope', 'budgetScopeId', 'budgetRuleId', 'budgetState', 'budgetReasons', 'detail',
  'suggestedModel', 'epoch', 'reason', 'taskStatus', 'assignee', 'verdict', 'retryCount', 'retryCode',
])
/** Localized labels exist for the contract's known metadata keys; unknown keys are rendered verbatim as text. */
export function traceMetaLabelKey(key: string): AgentTeamsLocaleKey | null {
  return TRACE_METADATA_LABEL_KEYS.has(key) ? (('obs.trace.meta.' + key) as AgentTeamsLocaleKey) : null
}
export function traceDetailLabelKey(key: string): AgentTeamsLocaleKey | null {
  switch (key) {
    case 'model': return 'obs.trace.field.model'
    case 'provider': return 'obs.trace.field.provider'
    case 'toolName': return 'obs.trace.field.toolName'
    case 'approvalId': return 'obs.trace.field.approvalId'
    case 'decision': return 'obs.trace.field.decision'
    case 'retryIndex': return 'obs.trace.field.retryIndex'
    case 'errorCode': return 'obs.trace.field.errorCode'
    case 'taskAction': return 'obs.trace.field.taskAction'
    case 'state': return 'obs.trace.field.state'
    default: return null
  }
}
