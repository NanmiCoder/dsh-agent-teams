/**
 * Durable scoped usage and budget ledger for AgentTeams v0.4.
 *
 * Pure policy plus an async durable facade. The policy layer never reads a
 * clock, starts timers or calls the host: every evaluation takes an explicit
 * nowMs. The facade performs local filesystem I/O only (locked, atomic
 * checkpoint replacement) and never executes a proposed action.
 *
 * Key rules:
 * - A request is identified by (teamId, requestId). Sources are 'estimate' or
 *   'actual' provider usage tokens. An actual replaces the matching estimate
 *   in place; totals are always recomputed from the one current record per
 *   request, so retries and duplicate reports cannot double count.
 * - A request's accounting timestamp and UTC day are fixed by the first
 *   accepted record. A later actual for the same request keeps that day (the
 *   request is not moved between daily caps) and records its own updatedAtMs.
 * - Token and cost caps exist on team, project and UTC-day scopes. Team and
 *   project usage is cumulative until the state is explicitly removed; day
 *   scopes are separate UTC calendar days. A day rule with id 'default'
 *   applies to every UTC day; a YYYY-MM-DD rule overrides it for that day.
 * - USD amounts are exact BigInt fixed-point calculations from explicit
 *   per-model rates only. They are rate-card estimates, never billed amounts.
 *   Estimates pending an actual and unpriced tokens are explicitly labelled
 *   incomplete; unpriceable amounts never invent a value.
 * - State is one checksummed JSON document replaced with fsync + rename under
 *   a per-file in-process queue and cross-process lock file. A corrupt or
 *   mismatched store fails closed and is never silently reset.
 */
import { type BudgetState, type ModelRate, type TokenCategoryCounts, type TokenCounts } from './resource-governor.ts';
import { type NormalizedActualUsage, type UsageActualProvenance } from './usage-adapters.ts';
import { type UsageForecast, type UsageForecastOptions, type UsagePreflightDecision, type UsagePreflightRequest } from './usage-forecast-preflight.ts';
export declare const USAGE_LEDGER_SCHEMA = "agent-teams-usage-budget-ledger";
export declare const USAGE_LEDGER_VERSION = 1;
export declare const USAGE_REPORT_SCHEMA = "agent-teams-usage-budget-report";
export declare const USAGE_REPORT_VERSION = 1;
export declare const USAGE_SOURCES: readonly ["estimate", "actual"];
export declare const USAGE_SCOPE_KINDS: readonly ["team", "project", "day"];
export declare const USAGE_ACTION_KINDS: readonly ["notify", "pause", "stop", "downgrade_model"];
export declare const USAGE_BUDGET_REASONS: readonly ["token", "cost"];
export declare const USAGE_INCOMPLETE_REASONS: readonly ["estimated_usage", "unpriced_tokens", "no_explicit_rates"];
export declare const USAGE_DEFAULT_LOCK_TIMEOUT_MS = 10000;
export declare const USAGE_DEFAULT_LOCK_STALE_MS = 30000;
export declare const USAGE_DEFAULT_DAY_RULE_ID = "default";
export declare const USAGE_COST_KIND = "rate_card_estimate";
export declare const USAGE_COST_NOTICE = "USD values are rate-card estimates calculated from explicit model rates and are never billed amounts.";
export declare const USAGE_MAX_ID_LENGTH = 160;
export declare const USAGE_MAX_MODEL_LENGTH = 160;
export type UsageSource = (typeof USAGE_SOURCES)[number];
export type UsageScopeKind = (typeof USAGE_SCOPE_KINDS)[number];
export type UsageActionKind = (typeof USAGE_ACTION_KINDS)[number];
export type UsageBudgetReason = (typeof USAGE_BUDGET_REASONS)[number];
export type UsageIncompleteReason = (typeof USAGE_INCOMPLETE_REASONS)[number];
export type UsageBudgetLedgerErrorCode = 'invalid_config' | 'invalid_event' | 'invalid_input' | 'invalid_state' | 'config_mismatch' | 'lock_timeout';
export interface UsageBudgetCaps {
    /** Maximum total tokens across all four categories. Positive safe integer, or null to disable. */
    readonly maxTokens?: number | null;
    /** Maximum rate-card estimated USD. Positive finite number; requires explicit modelRates, or null to disable. */
    readonly maxCostUsd?: number | null;
}
export interface UsageBudgetRule extends UsageBudgetCaps {
    readonly scope: UsageScopeKind;
    /** Team id, project id, or for day rules 'default' (every UTC day) or YYYY-MM-DD (that date only). */
    readonly id: string;
    /** Actions proposed at warning. Default ['notify']; normalized to canonical action order. */
    readonly onWarning?: readonly UsageActionKind[];
    /** Actions proposed at exhaustion. Default ['notify', 'pause']; normalized to canonical action order. */
    readonly onExhausted?: readonly UsageActionKind[];
    /** Suggested target model id for the downgrade_model action hook. Required when either action list includes downgrade_model. */
    readonly downgradeModel?: string | null;
}
export interface UsageLedgerConfig {
    readonly budgets?: readonly UsageBudgetRule[];
    readonly modelRates?: Readonly<Record<string, ModelRate>>;
    /** 0 < warningRatio < 1; default 0.8 from resource-governor. Applies to token and cost ratios. */
    readonly warningRatio?: number;
}
export interface UsageRecordInput {
    readonly requestId: string;
    readonly source: UsageSource;
    /** Model whose explicit rates price this request. An actual may name a different model than the estimate. */
    readonly model: string;
    /** Request timestamp (epoch ms). The first accepted record fixes the accounting timestamp and UTC day. */
    readonly atMs: number;
    readonly tokens: TokenCounts;
    readonly teamId: string;
    readonly projectId?: string | null;
    /** Optional member attribution used by member burn-rate groups. Estimates and actuals should carry the same member. */
    readonly memberId?: string | null;
}
/** Input to recordActual: usage must be an opaque observation minted by a trusted host/provider adapter. */
export interface UsageActualInput {
    readonly requestId: string;
    readonly model: string;
    readonly atMs: number;
    readonly teamId: string;
    readonly projectId?: string | null;
    readonly memberId?: string | null;
    readonly usage: NormalizedActualUsage;
}
export interface UsageRecordResult {
    readonly accepted: boolean;
    readonly duplicate: boolean;
    readonly code: 'recorded' | 'reconciled' | 'duplicate' | 'ignored' | 'conflict';
    readonly message?: string;
    readonly request: UsageRequestRecord;
}
export interface UsageRequestRecord {
    readonly teamId: string;
    readonly projectId: string | null;
    readonly requestId: string;
    readonly source: UsageSource;
    readonly model: string;
    /** Accounting timestamp fixed by the first accepted record. */
    readonly atMs: number;
    /** Timestamp of the latest accepted record (the actual when an estimate was reconciled). */
    readonly updatedAtMs: number;
    /** UTC calendar day YYYY-MM-DD derived from atMs. */
    readonly day: string;
    readonly tokens: TokenCategoryCounts;
    readonly totalTokens: number;
    /** Present only when the request carries member attribution; legacy records omit it. */
    readonly memberId?: string;
    /** Present only on actuals recorded from a normalized host/provider event; legacy/manual records omit it. */
    readonly provenance?: UsageActualProvenance;
}
export interface UsageCostEstimate {
    /** Always a rate-card estimate, never a provider invoice or billed amount. */
    readonly kind: typeof USAGE_COST_KIND;
    readonly isBilled: false;
    readonly currency: 'USD';
    /** Numeric form of exactUsd, or null when unavailable/unrepresentable as a finite number. */
    readonly valueUsd: number | null;
    /** Exact trimmed decimal USD string from fixed-point arithmetic, or null when no explicit model rates exist. */
    readonly exactUsd: string | null;
    readonly ratesConfigured: boolean;
    /** True only with explicit rates, every consumed token category priced, and no request still based on an estimate. */
    readonly complete: boolean;
    /** True when the USD figure omits unpriced tokens (a priced lower bound) or rates are absent while tokens exist. */
    readonly lowerBound: boolean;
    readonly incompleteReasons: readonly UsageIncompleteReason[];
    readonly unpricedTokens: number;
    readonly pricedTokens: number;
    readonly estimatedRequestCount: number;
    readonly actualRequestCount: number;
}
export interface UsageAggregate {
    readonly requestCount: number;
    readonly actualRequestCount: number;
    readonly estimatedRequestCount: number;
    readonly totalTokens: number;
    readonly tokensByCategory: TokenCategoryCounts;
    /** Tokens of requests whose current source is actual. */
    readonly tokensFromActual: number;
    /** Tokens of requests still carrying an estimate (awaiting an actual). */
    readonly tokensFromEstimate: number;
    readonly unpricedTokens: number;
    readonly pricedTokens: number;
    readonly cost: UsageCostEstimate;
}
export interface UsageScopeBudgetView {
    readonly scope: UsageScopeKind;
    /** Team id, project id, or the evaluated UTC day YYYY-MM-DD. */
    readonly scopeId: string;
    /** Rule id as configured; equals scopeId except day rules where 'default' can be the recurring rule. */
    readonly ruleId: string;
    /** True for scopes evaluated at nowMs (all team/project rules and the active day's effective rule). */
    readonly active: boolean;
    readonly budget: {
        readonly maxTokens: number | null;
        readonly maxCostUsd: number | null;
        readonly maxCostUsdExact: string | null;
        readonly warningRatio: number;
    };
    readonly state: BudgetState;
    /** Explains the current state: exhausted reasons when exhausted, warning reasons when warning, else empty. */
    readonly reasons: readonly UsageBudgetReason[];
    readonly exhaustedReasons: readonly UsageBudgetReason[];
    readonly warningReasons: readonly UsageBudgetReason[];
    readonly usage: UsageAggregate;
}
export interface UsageBudgetAction {
    /** Stable for the rule, evaluated scope/date, state and action kind; independent of tick time. */
    readonly id: string;
    readonly kind: UsageActionKind;
    readonly scope: UsageScopeKind;
    readonly scopeId: string;
    readonly ruleId: string;
    readonly state: 'warning' | 'exhausted';
    readonly reasons: readonly UsageBudgetReason[];
    readonly evaluatedAtMs: number;
    /** Suggested model for the downgrade_model hook, otherwise null. The ledger never switches a model itself. */
    readonly suggestedModel: string | null;
    readonly summary: string;
}
export interface UsageEvaluationSummary {
    readonly ok: number;
    readonly warning: number;
    readonly exhausted: number;
}
export interface UsageEvaluation {
    readonly requestedNowMs: number;
    readonly previousNowMs: number;
    readonly nowMs: number;
    readonly clockAdjusted: boolean;
    readonly activeDay: string;
    /** Worst state among active scopes; ok when no active budget exists. */
    readonly state: BudgetState;
    readonly summary: UsageEvaluationSummary;
    readonly scopes: readonly UsageScopeBudgetView[];
    readonly actions: readonly UsageBudgetAction[];
}
export interface UsageDayReport {
    readonly day: string;
    readonly active: boolean;
    readonly usage: UsageAggregate;
    /** Effective day-rule status for this date (specific date overrides 'default'), or null when no day rule applies. */
    readonly budget: UsageScopeBudgetView | null;
}
export interface UsageModelReport {
    readonly model: string;
    readonly usage: UsageAggregate;
}
export interface UsageReport {
    readonly schema: typeof USAGE_REPORT_SCHEMA;
    readonly version: typeof USAGE_REPORT_VERSION;
    /** Effective evaluation time (logical clock high-water mark), never a wall-clock read. */
    readonly generatedAtMs: number;
    readonly requestedNowMs: number;
    readonly clockAdjusted: boolean;
    readonly activeDay: string;
    readonly state: BudgetState;
    readonly summary: UsageEvaluationSummary;
    readonly costNotice: string;
    readonly totals: UsageAggregate;
    readonly activeScopes: readonly UsageScopeBudgetView[];
    readonly days: readonly UsageDayReport[];
    readonly models: readonly UsageModelReport[];
    readonly requests: readonly UsageRequestRecord[];
    readonly actions: readonly UsageBudgetAction[];
}
export interface UsageBudgetLedgerOptions {
    /** State file path. Segments do not apply: one checksummed JSON document holds the whole ledger. */
    readonly filePath: string;
    /** Required when creating a new store; optional on reopen and must then equal the persisted configuration. */
    readonly config?: UsageLedgerConfig;
    readonly lockTimeoutMs?: number;
    readonly lockStaleMs?: number;
}
export declare class UsageBudgetLedgerError extends Error {
    readonly code: UsageBudgetLedgerErrorCode;
    readonly path?: string;
    constructor(code: UsageBudgetLedgerErrorCode, message: string, path?: string);
}
/** UTC calendar day YYYY-MM-DD of a valid request timestamp. */
export declare function usageUtcDay(atMs: number): string;
declare function validateLedgerConfig(config: UsageLedgerConfig): void;
export { validateLedgerConfig };
export declare class UsageBudgetLedger {
    readonly filePath: string;
    private readonly lockPath;
    private readonly lockTimeoutMs;
    private readonly lockStaleMs;
    private constructor();
    static open(options: UsageBudgetLedgerOptions): Promise<UsageBudgetLedger>;
    private run;
    /** Record estimate or actual provider usage tokens. Invalid input throws invalid_event without mutation. */
    record(input: UsageRecordInput): Promise<UsageRecordResult>;
    /** Single locked pass shared by record() and recordActual(); provenance is persisted with the actual itself. */
    private recordValidated;
    /** Read-only deterministic evaluation at an explicit nowMs. Never mutates or advances the clock. */
    evaluate(nowMs: number): Promise<UsageEvaluation>;
    /**
     * Record actual usage normalized by a trusted host or provider adapter (src/usage-adapters.ts).
     * Bare usage counts are rejected: only an observation carrying adapter provenance is accepted here.
     * Estimates and legacy low-level record() entries remain non-observed and carry no provenance.
     */
    recordActual(input: UsageActualInput): Promise<UsageRecordResult>;
    /** Read-only burn-rate forecast over a locked ledger snapshot at an explicit nowMs. Never mutates the ledger or clock. */
    forecast(nowMs: number, options?: UsageForecastOptions): Promise<UsageForecast>;
    /**
     * Advisory preflight decision from one locked, read-only ledger snapshot.
     * Corrupt/unreadable/busy state fails closed with verdict block and code state_unavailable.
     * This method does not reserve budget: the runtime must serialize admission and record its estimate before dispatching a provider request.
     */
    preflight(request: UsagePreflightRequest, nowMs: number, options?: UsageForecastOptions): Promise<UsagePreflightDecision>;
    /** Deterministic evaluation that advances and persists the monotonic logical clock high-water mark. */
    tick(nowMs: number): Promise<UsageEvaluation>;
    /** Deterministic usage, budget and action report at an explicit nowMs. Read-only. */
    report(nowMs: number): Promise<UsageReport>;
    /** Canonical JSON report (single line plus trailing newline), byte-stable for the same ledger state and nowMs. */
    exportReport(nowMs: number): Promise<string>;
}
