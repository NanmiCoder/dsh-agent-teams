import type { TokenCategoryCounts } from './resource-governor.ts';
export declare const INSIGHTS_SCHEMA = "agent-teams-insights";
export declare const INSIGHTS_VERSION = 1;
export declare const INSIGHTS_RECORD_SCHEMA = "agent-teams-insights-record";
export declare const INSIGHTS_RECORD_VERSION = 1;
export declare const INSIGHTS_DEFAULT_MIN_SAMPLES = 5;
export declare const INSIGHTS_DEFAULT_MAX_RECORD_BYTES: number;
export declare const INSIGHTS_MAX_TIME_MS = 253402300799999;
export declare const INSIGHTS_COST_KIND = "rate_card_estimate";
export declare const INSIGHTS_COST_CURRENCY = "USD";
/** Heuristic advisory triggers. None of these values changes orchestration state. */
export declare const INSIGHTS_RECOMMENDATION_THRESHOLDS: Readonly<{
    /** Minimum completion-rate difference (best minus worst) for a model trial suggestion. */
    modelCompletionGap: 0.2;
    /** Role cohorts below this run completion rate receive a staffing review suggestion. */
    lowRoleCompletionRate: 0.75;
    /** Mean wall duration at or above this (30 minutes) may motivate a task-split review. */
    longRunMeanMs: number;
}>;
export type InsightsErrorCode = 'invalid_input' | 'invalid_config' | 'corrupt_store' | 'lock_timeout';
export declare class InsightsError extends Error {
    readonly code: InsightsErrorCode;
    readonly path?: string;
    constructor(code: InsightsErrorCode, message: string, path?: string);
}
export type InsightsOutcome = 'completed' | 'failed' | 'cancelled' | 'incomplete';
export type InsightsCostReason = 'estimated_usage' | 'unpriced_tokens' | 'no_explicit_rates';
export type InsightsRecommendationKind = 'model_switch' | 'role_staffing' | 'gate_review' | 'task_split';
export type InsightsRecommendationPriority = 'high' | 'medium' | 'low';
/** Redacted, length-bounded, user-facing label or fixed-vocabulary failure kind. */
export interface InsightsCaveat {
    readonly code: string;
    readonly message: string;
}
/** Same honesty fields as the usage ledger's rate-card estimate, computed for a scoped subset. */
export interface InsightsCostEvidence {
    readonly kind: typeof INSIGHTS_COST_KIND;
    /** Always false: rate-card arithmetic is never a bill. */
    readonly isBilled: false;
    readonly currency: typeof INSIGHTS_COST_CURRENCY;
    readonly valueUsd: number | null;
    readonly exactUsd: string | null;
    readonly ratesConfigured: boolean;
    readonly complete: boolean;
    readonly lowerBound: boolean;
    readonly incompleteReasons: readonly InsightsCostReason[];
    readonly unpricedTokens: number;
    readonly pricedTokens: number;
    readonly estimatedRequestCount: number;
    readonly actualRequestCount: number;
}
export interface InsightsTokenSummary {
    readonly requestCount: number;
    readonly actualRequestCount: number;
    readonly estimatedRequestCount: number;
    readonly totalTokens: number;
    readonly tokensByCategory: TokenCategoryCounts;
    readonly tokensFromActual: number;
    readonly tokensFromEstimate: number;
    readonly unpricedTokens: number;
    readonly pricedTokens: number;
    readonly cost: InsightsCostEvidence;
}
export interface InsightsOutcomeSummary {
    readonly completed: number;
    readonly failed: number;
    readonly cancelled: number;
    readonly incomplete: number;
}
export interface InsightsTaskCounts {
    readonly total: number;
    readonly completed: number;
    readonly failed: number;
    readonly cancelled: number;
    /** pending, claimed and in_progress tasks. */
    readonly open: number;
}
export interface InsightsWallSummary {
    readonly totalMs: number;
    /** Suppressed (null) below minSamples. */
    readonly meanMs: number | null;
    /** Suppressed (null) below minSamples. */
    readonly medianMs: number | null;
}
export interface InsightsRetrySummary {
    readonly traceRetryEvents: number;
    readonly snapshotRetrySignals: number;
    /** traceRetryEvents + snapshotRetrySignals; sources may describe the same retry. */
    readonly observedRetrySignals: number;
    /** observedRetrySignals / runs; suppressed below minSamples. */
    readonly retriesPerRun: number | null;
}
export interface InsightsApprovalSummary {
    readonly approved: number;
    readonly denied: number;
    readonly expired: number;
    readonly pending: number;
    readonly other: number;
}
export interface InsightsFailureKindCount {
    readonly kind: string;
    readonly count: number;
}
export interface InsightsCohortMetrics {
    readonly runs: number;
    readonly outcomes: InsightsOutcomeSummary;
    /** completed runs / runs; null below minSamples or when runs is zero. */
    readonly completionRate: number | null;
    readonly tasks: InsightsTaskCounts;
    /** completed tasks / total tasks; null below minSamples or when there are no tasks. */
    readonly taskCompletionRate: number | null;
    readonly wallMs: InsightsWallSummary;
    readonly retries: InsightsRetrySummary;
    readonly approvals: InsightsApprovalSummary;
    readonly failureKinds: readonly InsightsFailureKindCount[];
    readonly tokens: InsightsTokenSummary;
}
export interface InsightsTemplateCohort extends InsightsCohortMetrics {
    readonly template: string;
    readonly meetsMinSamples: boolean;
    readonly caveats: readonly string[];
}
export interface InsightsMemberSummary {
    /** Member-run observations across runs containing this role. Overlapping runs are counted per role. */
    readonly observations: number;
    readonly idle: number;
    readonly working: number;
    readonly removed: number;
}
export interface InsightsRoleCohort extends InsightsCohortMetrics {
    readonly role: string;
    readonly meetsMinSamples: boolean;
    readonly members: InsightsMemberSummary;
    /**
     * Ledger requests carry no member id. Requests are attributed to a role only
     * when their model maps to exactly one role among that run's member models.
     */
    readonly usageAttribution: {
        readonly attributedRequests: number;
        readonly unattributedTeamRequests: number;
    };
    readonly caveats: readonly string[];
}
export interface InsightsModelCohort extends InsightsCohortMetrics {
    readonly model: string;
    readonly meetsMinSamples: boolean;
    readonly caveats: readonly string[];
}
export interface InsightsCohorts {
    readonly templates: readonly InsightsTemplateCohort[];
    readonly roles: readonly InsightsRoleCohort[];
    readonly models: readonly InsightsModelCohort[];
}
export interface InsightsRunSummary {
    /** Stable opaque pseudonym: sha256 domain + raw teamId, first 16 hex chars. Not reversible encryption. */
    readonly runId: string;
    readonly template: string;
    readonly origin: 'archived' | 'live';
    readonly outcome: InsightsOutcome;
    readonly success: boolean;
    /** End = latest task updatedAt, clamped to createdAt on clock skew. Never negative. */
    readonly wallMs: number;
    readonly timestampSkew: boolean;
    readonly tasks: InsightsTaskCounts;
    readonly retries: InsightsRetrySummary;
    readonly approvals: InsightsApprovalSummary;
    readonly failureKinds: readonly InsightsFailureKindCount[];
    readonly tokens: InsightsTokenSummary;
    readonly traceEventCount: number;
    readonly usageRequestCount: number;
    readonly caveats: readonly string[];
}
export interface InsightsRecommendationEvidence {
    readonly runs: number;
    readonly completionRate: number | null;
    readonly other?: {
        readonly label: string;
        readonly runs: number;
        readonly completionRate: number | null;
    };
    readonly retries?: number;
    readonly deniedApprovals?: number;
    readonly expiredApprovals?: number;
    readonly meanWallMs?: number | null;
    readonly failedTasks?: number;
    readonly cancelledTasks?: number;
}
export interface InsightsRecommendation {
    /** Stable content-derived id; same evidence yields the same id across reports. */
    readonly id: string;
    readonly kind: InsightsRecommendationKind;
    readonly priority: InsightsRecommendationPriority;
    /** Always true: this is a suggestion, never an applied change. */
    readonly advisory: true;
    readonly requiresReview: true;
    readonly target: {
        readonly dimension: 'model' | 'role' | 'template';
        readonly label: string;
    };
    readonly summary: string;
    readonly evidence: InsightsRecommendationEvidence;
    readonly caveats: readonly string[];
}
export interface InsightsEvidenceCounts {
    readonly trace: {
        readonly seen: number;
        readonly countedForIncludedRuns: number;
        readonly ignoredUnmatchedOrExcluded: number;
        readonly rejected: number;
        readonly runsWithoutTrace: number;
    };
    readonly usage: {
        readonly provided: boolean;
        readonly requestsSeen: number;
        readonly requestsIncluded: number;
        readonly ignoredUnmatchedOrExcluded: number;
        readonly rejected: number;
        readonly duplicateRequests: number;
        readonly runsWithoutUsage: number;
        readonly roleAttributedRequests: number;
        readonly roleUnattributedRequests: number;
    };
}
export interface InsightsSummary {
    readonly snapshotsSeen: number;
    readonly snapshotsIncluded: number;
    readonly excluded: {
        readonly stagedOrEmpty: number;
        readonly inFlight: number;
        readonly malformed: number;
        readonly duplicateTeam: number;
    };
    readonly outcomes: InsightsOutcomeSummary;
    readonly runs: number;
    readonly completionRate: number | null;
    readonly tasks: InsightsTaskCounts;
    readonly taskCompletionRate: number | null;
    readonly wallMs: InsightsWallSummary;
    readonly retries: InsightsRetrySummary;
    readonly approvals: InsightsApprovalSummary;
    readonly failureKinds: readonly InsightsFailureKindCount[];
    readonly tokens: InsightsTokenSummary;
    readonly evidence: InsightsEvidenceCounts;
}
export interface InsightsReport {
    readonly schema: typeof INSIGHTS_SCHEMA;
    readonly version: typeof INSIGHTS_VERSION;
    readonly generatedAtMs: number;
    /** Always true: producing a report has no side effects on state. */
    readonly readOnly: true;
    /** Always true: recommendations never self-apply. */
    readonly advisoryOnly: true;
    readonly config: {
        readonly minSamples: number;
    };
    readonly summary: InsightsSummary;
    readonly cohorts: InsightsCohorts;
    readonly runs: readonly InsightsRunSummary[];
    readonly recommendations: readonly InsightsRecommendation[];
    readonly caveats: readonly InsightsCaveat[];
}
/** Minimal trace-event shape consumed here; TraceRecord/TraceEvent values are assignable. */
export interface InsightsTraceEventLike {
    readonly kind?: unknown;
    readonly teamId?: unknown;
    readonly memberId?: unknown;
    readonly model?: unknown;
    readonly errorCode?: unknown;
    readonly decision?: unknown;
    readonly at?: unknown;
    readonly status?: unknown;
}
/** Raw TeamState is accepted as a live snapshot; wrap archived snapshots with archived:true. */
export interface InsightsSnapshotEnvelope {
    readonly team: unknown;
    readonly archived?: boolean;
}
export interface InsightsInput {
    readonly snapshots: readonly unknown[];
    readonly traces?: readonly InsightsTraceEventLike[] | null;
    readonly usage?: unknown;
    /** Explicit per-model USD rates; required for scoped/global cost evidence. */
    readonly modelRates?: Readonly<Record<string, unknown>> | null;
    readonly minSamples?: number;
    /** Supply for reproducible serialized reports; defaults to Date.now(). */
    readonly generatedAtMs?: number;
}
export interface StoredInsightsRecord {
    readonly schema: typeof INSIGHTS_RECORD_SCHEMA;
    readonly version: typeof INSIGHTS_RECORD_VERSION;
    readonly revision: number;
    readonly savedAtMs: number;
    readonly digest: {
        readonly algorithm: 'sha256';
        readonly value: string;
    };
    readonly report: InsightsReport;
}
export interface InsightsStoreOptions {
    readonly dir: string;
    readonly maxRecordBytes?: number;
    readonly lockTimeoutMs?: number;
    readonly lockStaleMs?: number;
}
export interface InsightsSaveResult {
    readonly revision: number;
    readonly savedAtMs: number;
    readonly digest: {
        readonly algorithm: 'sha256';
        readonly value: string;
    };
    readonly bytes: number;
    readonly path: string;
}
/**
 * Build a deterministic, read-only insights report from caller-supplied data.
 * The same inputs and generatedAtMs produce byte-identical JSON. No file,
 * team, template, model, budget or gate is modified.
 */
export declare function buildTeamInsights(input: InsightsInput): InsightsReport;
/**
 * Serialize a report inside a versioned envelope. The digest covers the UTF-8
 * JSON of the report object itself and protects against truncation or edits.
 */
export declare function serializeInsightsRecord(report: InsightsReport, meta: {
    readonly revision: number;
    readonly savedAtMs: number;
}): string;
/** Strictly parse and verify a persisted insights envelope. Any damage is corrupt_store. */
export declare function parseInsightsRecord(input: string | Uint8Array): StoredInsightsRecord;
/**
 * Durable local store for the latest insights report. Saving increments a
 * positive revision under a cross-process lock and atomically replaces the
 * checksummed record. Reading never creates files or modifies state.
 */
export declare class InsightsStore {
    readonly dir: string;
    readonly filePath: string;
    private readonly lockPath;
    private readonly maxRecordBytes;
    private readonly lockTimeoutMs;
    private readonly lockStaleMs;
    constructor(options: InsightsStoreOptions);
    private readRecordText;
    /** Read and verify the stored envelope. Returns null only when no report has been saved. */
    readRecord(): Promise<StoredInsightsRecord | null>;
    /** Read the verified report, or null if none exists. Corrupt storage throws corrupt_store. */
    read(): Promise<InsightsReport | null>;
    /** Current persisted revision, or 0 when no report exists. */
    revision(): Promise<number>;
    /**
     * Persist a new latest report under the next revision. Refuses to overwrite
     * an existing corrupt record. If any step before the atomic rename fails, the
     * previous valid record remains in place.
     */
    save(report: InsightsReport, savedAtMs?: number): Promise<InsightsSaveResult>;
}
