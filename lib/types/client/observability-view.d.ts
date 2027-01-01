import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts';
export declare const OBSERVABILITY_ROUTE = "/plugins/dsh-agent-teams/observability";
export declare const OBSERVABILITY_EXPORT_ROUTE = "/plugins/dsh-agent-teams/observability/export";
export declare const OBSERVABILITY_POLL_MS = 5000;
export declare const OBSERVABILITY_SCHEMA = "agent-teams-runtime-observability";
export declare const OBSERVABILITY_VERSION = 1;
export declare const TRACE_FILTER_TEXT_MAX = 256;
export declare const TRACE_FILTER_LIST_MAX = 32;
/** Kinds accepted by the HTTP route. ('budget' is intentionally not offered: the route rejects it.) */
export declare const TRACE_KINDS: readonly ["model", "tool", "retry", "approval", "task", "status"];
export type TraceKind = (typeof TRACE_KINDS)[number];
export declare const TRACE_STATUSES: readonly ["ok", "error", "pending", "cancelled", "skipped"];
export type TraceStatus = (typeof TRACE_STATUSES)[number];
export declare const TRACE_TEXT_FIELDS: readonly ["memberId", "taskId", "attemptId", "requestId", "spanId", "parentSpanId"];
export type TraceTextField = (typeof TRACE_TEXT_FIELDS)[number];
export type BudgetHealthState = 'ok' | 'warning' | 'exhausted';
export declare const USAGE_SOURCES: readonly ["estimate", "actual"];
export type UsageSource = (typeof USAGE_SOURCES)[number];
export declare const USAGE_ACTION_KINDS: readonly ["notify", "pause", "stop", "downgrade_model"];
export type UsageActionKind = (typeof USAGE_ACTION_KINDS)[number];
export declare const USAGE_SCOPE_KINDS: readonly ["team", "project", "day"];
export type UsageScopeKind = (typeof USAGE_SCOPE_KINDS)[number];
export type UsageBudgetReason = 'token' | 'cost';
export type UsageIncompleteReason = 'estimated_usage' | 'unpriced_tokens' | 'no_explicit_rates';
export interface ObservabilityScope {
    readonly sessionId: string;
    readonly teamId: string;
}
type FetchImpl = typeof fetch;
/** Typed failure: only a bounded machine code and HTTP status cross the UI boundary; raw server prose is never rendered. */
export declare class ObservabilityRequestError extends Error {
    readonly code: string;
    readonly status?: number;
    constructor(code: string, status?: number, detail?: string);
}
export declare function asObservabilityError(error: unknown): ObservabilityRequestError;
export interface TraceField {
    readonly key: string;
    readonly value: string;
}
export interface TraceRecordView {
    readonly seq: number;
    readonly kind: TraceKind;
    readonly status: TraceStatus;
    readonly at: number;
    readonly teamId: string;
    readonly memberId: string | null;
    readonly taskId: string | null;
    readonly attemptId: string | null;
    readonly requestId: string | null;
    readonly spanId: string | null;
    readonly parentSpanId: string | null;
    readonly durationMs: number | null;
    /** Kind-specific scalar fields (model/provider, toolName, decision, errorCode, ...). */
    readonly details: readonly TraceField[];
    /** Redacted metadata. Traces never carry prompt or output content. */
    readonly metadata: readonly TraceField[];
}
export interface TraceStoreDiagnosticsView {
    readonly segmentsScanned: number;
    readonly linesScanned: number;
    readonly corruptLines: number;
    readonly oversizeLines: number;
    readonly outOfOrderLines: number;
}
export interface TracePageView {
    readonly enabled: boolean;
    readonly records: readonly TraceRecordView[];
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly diagnostics: TraceStoreDiagnosticsView;
}
export interface TracePageResult extends TracePageView {
    readonly generatedAtMs: number;
    readonly stateRoot: string;
}
export interface BudgetSummaryView {
    readonly ok: number;
    readonly warning: number;
    readonly exhausted: number;
}
export interface UsageCostEstimateView {
    readonly kind: 'rate_card_estimate';
    readonly isBilled: false;
    readonly currency: 'USD';
    readonly valueUsd: number | null;
    readonly exactUsd: string | null;
    readonly ratesConfigured: boolean;
    readonly complete: boolean;
    readonly lowerBound: boolean;
    readonly incompleteReasons: readonly UsageIncompleteReason[];
    readonly unpricedTokens: number;
    readonly pricedTokens: number;
    readonly estimatedRequestCount: number;
    readonly actualRequestCount: number;
}
export interface TokenCountsView {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
}
export interface UsageAggregateView {
    readonly requestCount: number;
    readonly actualRequestCount: number;
    readonly estimatedRequestCount: number;
    readonly totalTokens: number;
    readonly tokensByCategory: TokenCountsView;
    readonly tokensFromActual: number;
    readonly tokensFromEstimate: number;
    readonly unpricedTokens: number;
    readonly pricedTokens: number;
    readonly cost: UsageCostEstimateView;
}
export interface UsageScopeBudgetView {
    readonly scope: UsageScopeKind;
    readonly scopeId: string;
    readonly ruleId: string;
    readonly active: boolean;
    readonly budget: {
        readonly maxTokens: number | null;
        readonly maxCostUsd: number | null;
        readonly maxCostUsdExact: string | null;
        readonly warningRatio: number;
    };
    readonly state: BudgetHealthState;
    readonly reasons: readonly UsageBudgetReason[];
    readonly exhaustedReasons: readonly UsageBudgetReason[];
    readonly warningReasons: readonly UsageBudgetReason[];
    readonly usage: UsageAggregateView;
}
export interface UsageDayReportView {
    readonly day: string;
    readonly active: boolean;
    readonly usage: UsageAggregateView;
    readonly budget: UsageScopeBudgetView | null;
}
export interface UsageModelReportView {
    readonly model: string;
    readonly usage: UsageAggregateView;
}
export interface UsageRequestRecordView {
    readonly teamId: string;
    readonly projectId: string | null;
    readonly requestId: string;
    readonly source: UsageSource;
    readonly model: string;
    readonly atMs: number;
    readonly updatedAtMs: number;
    readonly day: string;
    readonly tokens: TokenCountsView;
    readonly totalTokens: number;
}
export interface UsageBudgetActionView {
    readonly id: string;
    readonly kind: UsageActionKind;
    readonly scope: UsageScopeKind;
    readonly scopeId: string;
    readonly ruleId: string;
    readonly state: 'warning' | 'exhausted';
    readonly reasons: readonly UsageBudgetReason[];
    readonly evaluatedAtMs: number;
    readonly suggestedModel: string | null;
    readonly summary: string;
}
export interface UsageReportView {
    readonly schema: 'agent-teams-usage-budget-report';
    readonly version: 1;
    readonly generatedAtMs: number;
    readonly requestedNowMs: number;
    readonly clockAdjusted: boolean;
    readonly activeDay: string;
    readonly state: BudgetHealthState;
    readonly summary: BudgetSummaryView;
    readonly costNotice: string;
    readonly totals: UsageAggregateView;
    readonly activeScopes: readonly UsageScopeBudgetView[];
    readonly days: readonly UsageDayReportView[];
    readonly models: readonly UsageModelReportView[];
    readonly requests: readonly UsageRequestRecordView[];
    readonly actions: readonly UsageBudgetActionView[];
}
export type ObservabilityBudgetView = {
    readonly enabled: false;
} | {
    readonly enabled: true;
    readonly schema: 'agent-teams-runtime-observability';
    readonly version: 1;
    readonly generatedAtMs: number;
    readonly stateRoot: string;
    readonly projectId: string;
    readonly ledgerFile: string;
    readonly report: UsageReportView;
};
export interface ObservabilityTracingView {
    readonly enabled: boolean;
    readonly dir: string;
}
export interface ObservabilityEvaluationView {
    readonly atMs: number;
    readonly state: string;
    readonly summary: BudgetSummaryView;
    readonly actionIds: readonly string[];
}
export interface ObservabilityBudgetsView {
    readonly enabled: boolean;
    readonly projectId: string;
    readonly pollIntervalMs: number;
    readonly running: boolean;
    readonly lastPollAtMs: number | null;
    readonly lastPollError: string | null;
    readonly evaluations: Readonly<Record<string, ObservabilityEvaluationView>>;
}
export interface ObservabilityDiagnosticView {
    readonly atMs: number;
    readonly code: string;
    readonly message: string;
    readonly stateRoot: string | null;
}
export interface ObservabilityNoticeView {
    readonly id: string;
    readonly atMs: number;
    readonly stateRoot: string;
    readonly teamId: string;
    readonly actionId: string;
    readonly kind: UsageActionKind;
    readonly budgetState: 'warning' | 'exhausted';
    readonly scope: UsageScopeKind;
    readonly scopeId: string;
    readonly ruleId: string;
    readonly reasons: readonly UsageBudgetReason[];
    readonly summary: string;
    readonly suggestedModel: string | null;
}
export interface ObservabilityStatusView {
    readonly tracing: ObservabilityTracingView;
    readonly budgets: ObservabilityBudgetsView;
    readonly diagnostics: readonly ObservabilityDiagnosticView[];
    readonly notices: readonly ObservabilityNoticeView[];
}
export interface ObservabilityOverviewView {
    readonly schema: typeof OBSERVABILITY_SCHEMA;
    readonly version: 1;
    readonly generatedAtMs: number;
    readonly teamId: string;
    readonly stateRoot: string;
    readonly status: ObservabilityStatusView;
    readonly traces: TracePageView;
    readonly budget: ObservabilityBudgetView;
}
export interface ObservabilityStatusResult {
    readonly generatedAtMs: number;
    readonly stateRoot: string;
    readonly status: ObservabilityStatusView;
}
export interface ObservabilityBudgetResult {
    readonly generatedAtMs: number;
    readonly stateRoot: string;
    readonly budget: ObservabilityBudgetView;
}
export declare function parseTraceRecord(raw: unknown): TraceRecordView;
export declare function parseTraceDiagnostics(raw: unknown): TraceStoreDiagnosticsView;
export declare function parseTracePage(raw: unknown): TracePageView;
export declare function parseUsageReport(raw: unknown): UsageReportView;
export declare function parseBudgetView(raw: unknown): ObservabilityBudgetView;
export declare function parseStatusView(raw: unknown): ObservabilityStatusView;
export declare function parseOverviewResponse(raw: unknown): ObservabilityOverviewView;
export declare function parseTracesResponse(raw: unknown): TracePageResult;
export declare function parseStatusResponse(raw: unknown): ObservabilityStatusResult;
export declare function parseBudgetResponse(raw: unknown): ObservabilityBudgetResult;
export interface TraceFilter {
    readonly kinds: readonly TraceKind[];
    readonly statuses: readonly TraceStatus[];
    readonly memberId: string;
    readonly taskId: string;
    readonly attemptId: string;
    readonly requestId: string;
    readonly spanId: string;
    readonly parentSpanId: string;
    readonly from: number | null;
    readonly to: number | null;
}
export interface TraceFilterDraft {
    readonly kinds: readonly TraceKind[];
    readonly statuses: readonly TraceStatus[];
    readonly memberId: string;
    readonly taskId: string;
    readonly attemptId: string;
    readonly requestId: string;
    readonly spanId: string;
    readonly parentSpanId: string;
    /** datetime-local text (local time zone) or an ISO date-time; empty means unbounded. */
    readonly fromText: string;
    readonly toText: string;
}
export type TraceFilterIssue = 'fromInvalid' | 'toInvalid' | 'rangeInverted' | 'textTooLong';
export type TraceFilterValidation = {
    readonly ok: true;
    readonly filter: TraceFilter;
} | {
    readonly ok: false;
    readonly issue: TraceFilterIssue;
    readonly field: TraceTextField | 'from' | 'to';
};
export declare const EMPTY_TRACE_FILTER: TraceFilter;
export declare const EMPTY_TRACE_DRAFT: TraceFilterDraft;
/** Format epoch ms as a datetime-local value in the browser's local time zone (minute precision). */
export declare function toLocalDateTimeInput(ms: number): string;
export declare function parseTimeBound(textValue: string): number | null | 'invalid';
export declare function validateTraceDraft(draft: TraceFilterDraft): TraceFilterValidation;
export declare function filterToDraft(filter: TraceFilter): TraceFilterDraft;
export declare function toggleListValue<T>(values: readonly T[], value: T): T[];
export declare function hasActiveTraceFilters(filter: TraceFilter): boolean;
/** Query params exactly as the route accepts them; empty values are omitted, never sent as blank filters. */
export declare function traceFilterParams(filter: TraceFilter): Record<string, string>;
export declare function buildObservabilityUrl(scope: ObservabilityScope, view: 'overview' | 'status' | 'traces' | 'budget', options?: {
    readonly filter?: TraceFilter;
    readonly cursor?: string | null;
}): string;
export declare function buildObservabilityExportUrl(scope: ObservabilityScope, format: 'traces' | 'budget', filter?: TraceFilter): string;
export interface TraceBundleExport {
    readonly filename: string;
    readonly text: string;
    readonly eventCount: number | null;
    readonly schemaVersion: string | null;
}
export interface BudgetReportExport {
    readonly filename: string;
    readonly text: string;
}
export declare function fetchObservabilityOverview(input: ObservabilityScope & {
    readonly fetchImpl?: FetchImpl;
}): Promise<ObservabilityOverviewView>;
export declare function fetchObservabilityTraces(input: ObservabilityScope & {
    readonly filter?: TraceFilter;
    readonly cursor?: string | null;
    readonly fetchImpl?: FetchImpl;
}): Promise<TracePageResult>;
export declare function fetchTraceBundleExport(input: ObservabilityScope & {
    readonly filter?: TraceFilter;
    readonly fetchImpl?: FetchImpl;
}): Promise<TraceBundleExport>;
export declare function fetchBudgetReportExport(input: ObservabilityScope & {
    readonly fetchImpl?: FetchImpl;
}): Promise<BudgetReportExport>;
/** Trigger a client-side download of export text. Returns false outside a DOM (never throws). */
export declare function downloadTextFile(filename: string, text: string): boolean;
/** Absent rates stay "unavailable" — never rendered as $0. */
export declare function formatCostEstimate(cost: Pick<UsageCostEstimateView, 'valueUsd' | 'exactUsd'>): string | null;
export declare function formatUsdPair(valueUsd: number | null, exactUsd: string | null): string | null;
/** Merge two seq-ordered pages, deduplicating by durable seq and keeping ascending order. */
export declare function mergeTraceRecords(base: readonly TraceRecordView[], appended: readonly TraceRecordView[]): TraceRecordView[];
export declare function observabilityErrorKey(code: string): AgentTeamsLocaleKey;
export declare function formatObservabilityError(t: AgentTeamsTranslate, error: Pick<ObservabilityRequestError, 'code' | 'status'>): string;
export declare function traceKindKey(kind: TraceKind): AgentTeamsLocaleKey;
export declare function traceStatusKey(status: TraceStatus): AgentTeamsLocaleKey;
export declare function healthStateKey(state: BudgetHealthState): AgentTeamsLocaleKey;
export declare function scopeKindKey(scope: UsageScopeKind): AgentTeamsLocaleKey;
export declare function usageSourceKey(source: UsageSource): AgentTeamsLocaleKey;
export declare function budgetReasonKey(reason: UsageBudgetReason): AgentTeamsLocaleKey;
export declare function incompleteReasonKey(reason: UsageIncompleteReason): AgentTeamsLocaleKey;
export declare function actionKindKey(kind: UsageActionKind): AgentTeamsLocaleKey;
/** Localized labels exist for the contract's known metadata keys; unknown keys are rendered verbatim as text. */
export declare function traceMetaLabelKey(key: string): AgentTeamsLocaleKey | null;
export declare function traceDetailLabelKey(key: string): AgentTeamsLocaleKey | null;
export {};
