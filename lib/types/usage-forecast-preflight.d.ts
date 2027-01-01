/**
 * Pure burn-rate forecast and preflight decision policy for AgentTeams v0.5.
 *
 * No I/O, clocks, timers or provider calls. Ledger state is supplied as a
 * plain snapshot by usage-budget-ledger.ts. USD figures are rate-card
 * projections from explicit rates, never billed amounts. Token projections
 * and projected USD use ceil at the displayed precision (integers / 6 dp)
 * so a forecast never understates forward spend by rounding.
 */
import type { BudgetState, TokenCategoryCounts, TokenCounts } from './resource-governor.ts';
import type { UsageAggregate, UsageBudgetReason, UsageScopeKind } from './usage-budget-ledger.ts';
export declare const USAGE_FORECAST_SCHEMA = "agent-teams-usage-forecast";
export declare const USAGE_FORECAST_VERSION = 1;
export declare const USAGE_PREFLIGHT_SCHEMA = "agent-teams-usage-preflight";
export declare const USAGE_PREFLIGHT_VERSION = 1;
export declare const USAGE_FORECAST_DEFAULT_WINDOW_MS = 86400000;
export declare const USAGE_FORECAST_DEFAULT_HORIZON_MS = 86400000;
export declare const USAGE_FORECAST_NOTICE = "Linear burn-rate projection from the recent accounting window. Forecasts are planning estimates, not measured future usage or billed amounts.";
export declare const USAGE_PREFLIGHT_NOTICE = "Advisory preflight decision from one locked ledger snapshot. The runtime must serialize admission and provider requests, and block on state_unavailable.";
export type UsageForecastErrorCode = 'invalid_options' | 'invalid_request';
export declare class UsageForecastError extends Error {
    readonly code: UsageForecastErrorCode;
    readonly field?: string;
    constructor(code: UsageForecastErrorCode, message: string, field?: string);
}
export interface UsageForecastOptions {
    /** Rolling historical accounting window; default 24h. */
    readonly windowMs?: number;
    /** Forward projection horizon for cumulative scopes; default 24h. Day caps use min(horizon, time left in the active UTC day). */
    readonly horizonMs?: number;
}
export interface NormalizedUsageForecastOptions {
    readonly windowMs: number;
    readonly horizonMs: number;
}
export declare function normalizeUsageForecastOptions(value: unknown): NormalizedUsageForecastOptions;
/** One request priced by the ledger at its stored rate scale. */
export interface UsageForecastRequest {
    readonly requestId: string;
    readonly teamId: string;
    readonly projectId: string | null;
    readonly memberId: string | null;
    readonly model: string;
    readonly source: 'estimate' | 'actual';
    readonly atMs: number;
    readonly day: string;
    readonly tokens: TokenCategoryCounts;
    readonly totalTokens: number;
    readonly pricedTokens: number;
    readonly unpricedTokens: number;
    readonly costExactUsd: string | null;
}
export interface UsageForecastModelRate {
    readonly model: string;
    readonly inputUsdPerMillion: string;
    readonly outputUsdPerMillion: string;
    readonly cacheReadUsdPerMillion: string | null;
    readonly cacheWriteUsdPerMillion: string | null;
}
export interface UsageForecastRule {
    readonly scope: UsageScopeKind;
    readonly id: string;
    readonly maxTokens: number | null;
    readonly maxCostUsd: number | null;
    readonly maxCostUsdExact: string | null;
    readonly warningRatio: number;
}
/** Normalized accounting snapshot used by both pure engines. Built by the ledger facade. */
export interface UsageForecastSnapshot {
    readonly nowMs: number;
    readonly activeDay: string;
    readonly ratesConfigured: boolean;
    readonly requests: readonly UsageForecastRequest[];
    readonly rates: readonly UsageForecastModelRate[];
    readonly rules: readonly UsageForecastRule[];
}
export type UsageForecastDimension = 'member' | 'team' | 'project' | 'day' | 'total';
export interface ProjectedCostEstimate {
    readonly kind: 'rate_card_estimate';
    readonly isBilled: false;
    readonly currency: 'USD';
    readonly exactUsd: string | null;
    readonly valueUsd: number | null;
    readonly complete: boolean;
    readonly lowerBound: boolean;
    readonly unpricedTokens: string;
}
export interface UsageForecastBucket {
    readonly dimension: UsageForecastDimension;
    /** null is the unattributed member/project bucket. */
    readonly key: string | null;
    readonly observed: UsageAggregate;
    readonly tokensPerHour: string;
    readonly costUsdPerHour: string | null;
    readonly projectedTokens: string;
    readonly projectedTokensValue: number | null;
    readonly projectedCost: ProjectedCostEstimate;
}
export interface UsageForecastCurrentMeasure {
    readonly tokens: number;
    readonly costUsdExact: string | null;
    readonly unpricedTokens: number;
    readonly estimatedRequestCount: number;
    readonly lowerBound: boolean;
}
export interface UsageForecastProjectedMeasure {
    readonly tokens: string;
    readonly costUsdExact: string | null;
    readonly unpricedTokens: string;
    readonly lowerBound: boolean;
}
export interface UsageForecastHeadroom {
    readonly scope: UsageScopeKind;
    readonly scopeId: string;
    readonly ruleId: string;
    readonly active: true;
    readonly horizonMs: number;
    readonly budget: {
        readonly maxTokens: number | null;
        readonly maxCostUsd: number | null;
        readonly maxCostUsdExact: string | null;
        readonly warningRatio: number;
    };
    readonly current: UsageForecastCurrentMeasure;
    readonly projectedAdditional: UsageForecastProjectedMeasure;
    readonly projected: UsageForecastProjectedMeasure;
    readonly currentState: BudgetState;
    readonly currentExhaustedReasons: readonly UsageBudgetReason[];
    readonly currentWarningReasons: readonly UsageBudgetReason[];
    readonly projectedState: BudgetState;
    readonly projectedExhaustedReasons: readonly UsageBudgetReason[];
    readonly projectedWarningReasons: readonly UsageBudgetReason[];
    /** Current cap minus current priced usage, clamped at zero. Strings preserve exact decimal/BigInt values. */
    readonly remainingBudget: {
        readonly tokens: string | null;
        readonly costUsdExact: string | null;
    };
    /** Cap minus projected total, clamped at zero. */
    readonly projectedRemainingBudget: {
        readonly tokens: string | null;
        readonly costUsdExact: string | null;
    };
    /** True when some current or recent tokens have no explicit rate; USD figures omit them. */
    readonly costLowerBound: boolean;
}
export interface UsageForecast {
    readonly schema: typeof USAGE_FORECAST_SCHEMA;
    readonly version: typeof USAGE_FORECAST_VERSION;
    readonly generatedAtMs: number;
    readonly activeDay: string;
    readonly windowMs: number;
    readonly horizonMs: number;
    readonly basis: string;
    readonly costNotice: string;
    readonly currency: 'USD';
    readonly groups: {
        readonly member: readonly UsageForecastBucket[];
        readonly team: readonly UsageForecastBucket[];
        readonly project: readonly UsageForecastBucket[];
        readonly day: readonly UsageForecastBucket[];
    };
    readonly totals: UsageForecastBucket;
    readonly scopes: readonly UsageForecastHeadroom[];
}
export declare function forecastUsage(snapshot: UsageForecastSnapshot, rawOptions?: UsageForecastOptions): UsageForecast;
export interface UsagePreflightRequest {
    readonly teamId: string;
    readonly projectId?: string | null;
    readonly memberId?: string | null;
    readonly model: string;
    /** Caller's conservative estimate for the one request about to be sent. Decision-only: never recorded as actual or estimated usage. */
    readonly requestTokens?: TokenCounts;
}
export interface NormalizedUsagePreflightRequest {
    readonly teamId: string;
    readonly projectId: string | null;
    readonly memberId: string | null;
    readonly model: string;
    readonly requestTokens: TokenCounts | null;
    readonly requestedTotalTokens: number;
}
export declare function normalizeUsagePreflightRequest(raw: unknown): NormalizedUsagePreflightRequest;
export type UsagePreflightVerdict = 'allow' | 'warn' | 'block';
export type UsagePreflightReasonCode = 'budget_exhausted' | 'request_exceeds_token_cap' | 'request_exceeds_cost_cap' | 'unpriceable_cost' | 'budget_warning' | 'projected_budget_exhausted' | 'projected_budget_warning' | 'state_unavailable';
export interface UsagePreflightReason {
    readonly code: UsagePreflightReasonCode;
    readonly scope: UsageScopeKind | null;
    readonly scopeId: string | null;
    readonly ruleId: string | null;
    readonly message: string;
}
export interface UsagePreflightRequestedView {
    readonly tokens: number;
    readonly pricedTokens: number;
    readonly unpricedTokens: number;
    readonly costUsdExact: string | null;
    /** null when the scope has no token cap; true when current usage plus the request estimate would exceed it. */
    readonly tokenCapExceeded: boolean | null;
    /** null when the scope has no cost cap; true when the priced subtotal alone exceeds it. */
    readonly costCapExceeded: boolean | null;
}
export interface UsagePreflightForecastView {
    readonly horizonMs: number;
    readonly projectedTokens: string;
    readonly projectedCostUsdExact: string | null;
    readonly projectedUnpricedTokens: string;
    readonly costLowerBound: boolean;
    readonly projectedState: BudgetState;
    readonly projectedExhaustedReasons: readonly UsageBudgetReason[];
    readonly projectedWarningReasons: readonly UsageBudgetReason[];
    readonly projectedRemainingBudget: {
        readonly tokens: string | null;
        readonly costUsdExact: string | null;
    };
}
export interface UsagePreflightScopeView {
    readonly scope: UsageScopeKind;
    readonly scopeId: string;
    readonly ruleId: string;
    readonly state: BudgetState;
    readonly exhaustedReasons: readonly UsageBudgetReason[];
    readonly warningReasons: readonly UsageBudgetReason[];
    /** Cap minus current usage, clamped at zero; null for an unbounded measure. */
    readonly remainingBudget: {
        readonly tokens: string | null;
        readonly costUsdExact: string | null;
    };
    readonly forecast: UsagePreflightForecastView;
    readonly requested?: UsagePreflightRequestedView;
}
export interface UsagePreflightDecision {
    readonly schema: typeof USAGE_PREFLIGHT_SCHEMA;
    readonly version: typeof USAGE_PREFLIGHT_VERSION;
    readonly verdict: UsagePreflightVerdict;
    readonly allowed: boolean;
    readonly code: UsagePreflightReasonCode | 'ok';
    readonly reasons: readonly UsagePreflightReason[];
    readonly evaluatedAtMs: number;
    readonly activeDay: string;
    readonly teamId: string;
    readonly projectId: string | null;
    readonly memberId: string | null;
    readonly model: string;
    readonly windowMs: number;
    readonly horizonMs: number;
    readonly basis: string;
    readonly costNotice: string;
    /** Smallest immediate headroom across applicable scopes. Cost figures are lower bounds when any scope has unpriced tokens. */
    readonly remainingBudget: {
        readonly tokens: string | null;
        readonly costUsdExact: string | null;
    };
    readonly scopes: readonly UsagePreflightScopeView[];
}
export declare function decideUsagePreflight(snapshot: UsageForecastSnapshot, rawRequest: UsagePreflightRequest, rawOptions?: UsageForecastOptions): UsagePreflightDecision;
/** Fail-closed decision used when durable state cannot be read, verified or locked. */
export declare function blockedUsagePreflight(request: UsagePreflightRequest, nowMs: number, options: UsageForecastOptions, detail: string): UsagePreflightDecision;
