/**
 * Runtime observability integration for AgentTeams v0.4.
 *
 * Bridges two pure core modules into the live plugin runtime:
 * - TraceStore (bounded, redacted, replayable correlation traces)
 * - UsageBudgetLedger (durable scoped token/USD budgets with estimate->actual reconciliation)
 *
 * Design invariants:
 * - Observability never breaks tool or host hooks: every handler is wrapped and
 *   degraded conditions become diagnostics instead of thrown errors.
 * - Model/tool/approval/retry trace payloads store metadata only. Tool arguments,
 *   message content and user prompts are never persisted; only character counts
 *   used for conservative token estimates leave the in-memory session state.
 * - Budget actions are executed at most once per exhausted/warning action id and
 *   are journalled durably before the next action runs. The ledger is never reset
 *   by restarts, explicit team resume, or halt; a fresh action is only armed after
 *   an explicit resume moves a previously paused team back to "running".
 * - A ledger or journal fault fails closed: no action is executed and the state
 *   is left untouched for the operator.
 *
 * @module dsh-agent-teams/runtime-observability
 */
import { type InsightsReport } from './team-insights.ts';
import { type TraceEvent, type TraceEventStatus, type TraceExportFilter, type TraceMetadata, type TraceQueryFilter, type TraceQueryPage, type TraceRecord } from './trace-store.ts';
import { UsageBudgetLedgerError, USAGE_ACTION_KINDS, type UsageActionKind, type UsageBudgetAction, type UsageBudgetRule, type UsageLedgerConfig, type UsageReport, type UsageScopeBudgetView } from './usage-budget-ledger.ts';
export declare const OBSERVABILITY_SCHEMA = "agent-teams-runtime-observability";
export declare const OBSERVABILITY_VERSION = 1;
export declare const OBSERVABILITY_JOURNAL_SCHEMA = "agent-teams-usage-budget-action-journal";
export declare const OBSERVABILITY_JOURNAL_VERSION = 1;
export declare const OBSERVABILITY_LEDGER_FILE = "usage-budget-ledger.json";
export declare const OBSERVABILITY_JOURNAL_FILE = "usage-budget-actions.json";
export declare const OBSERVABILITY_DEFAULT_TRACES_DIR = "traces";
export declare const OBSERVABILITY_DEFAULT_PROJECT_ID = "default";
export declare const OBSERVABILITY_DEFAULT_POLL_INTERVAL_MS = 2000;
export declare const OBSERVABILITY_MIN_POLL_INTERVAL_MS = 200;
export declare const OBSERVABILITY_MAX_POLL_INTERVAL_MS = 3600000;
export declare const OBSERVABILITY_DEFAULT_ESTIMATE_CHARS_PER_TOKEN = 4;
export declare const OBSERVABILITY_MAX_ESTIMATE_CHARS_PER_TOKEN = 64;
export declare const OBSERVABILITY_MAX_ESTIMATE_CHARS = 20000000;
export declare const OBSERVABILITY_MAX_DIAGNOSTICS = 100;
export declare const OBSERVABILITY_MAX_NOTICES = 50;
export declare const OBSERVABILITY_MAX_SESSIONS = 1024;
export declare class ObservabilityConfigError extends Error {
    readonly code: "invalid_config";
    readonly field?: string;
    constructor(message: string, field?: string);
}
export interface ObservabilityTracesConfig {
    /** Tracing is opt-in; legacy teams without this block write no trace files. */
    readonly enabled?: boolean;
    /** Relative directory below each workspace state root; defaults to "traces". */
    readonly dir?: string;
    readonly maxSegmentBytes?: number;
    readonly maxSegments?: number;
    readonly maxEventBytes?: number;
    readonly maxQueryLimit?: number;
}
/** Plugin configuration block "observability" (validated; unknown keys rejected). */
export interface ObservabilityConfig {
    readonly traces?: ObservabilityTracesConfig;
    readonly budgets?: UsageLedgerConfig;
    /** Project identity used for "project" scoped budget rules in this workspace. */
    readonly projectId?: string;
    readonly pollIntervalMs?: number;
    /** Conservative characters-per-token divisor used only when the host exposes no actual usage. */
    readonly estimateCharsPerToken?: number;
}
export interface ResolvedObservabilityTracesConfig {
    readonly enabled: boolean;
    readonly dir: string;
    readonly maxSegmentBytes?: number;
    readonly maxSegments?: number;
    readonly maxEventBytes?: number;
    readonly maxQueryLimit?: number;
}
export interface ResolvedObservabilityConfig {
    readonly traces: ResolvedObservabilityTracesConfig;
    readonly budgets?: UsageLedgerConfig;
    readonly budgetsEnabled: boolean;
    readonly projectId: string;
    readonly pollIntervalMs: number;
    readonly estimateCharsPerToken: number;
}
/**
 * Validate the plugin "observability" config block. Undefined means "disabled"
 * and keeps the v0.3 behavior (no trace files, no usage ledger).
 */
export declare function normalizeObservabilityConfig(raw: unknown): ResolvedObservabilityConfig;
/** Alias used by plugin config parsing. */
export declare const parseObservabilityConfig: typeof normalizeObservabilityConfig;
export interface ObservabilityRootInput {
    readonly workspacePath: string;
    readonly stateRoot: string;
}
export interface ObservabilityActionOutcome {
    readonly applied: boolean;
    readonly detail?: string;
}
export interface ObservabilityActionContext {
    readonly workspacePath: string;
    readonly stateRoot: string;
    readonly teamId: string;
    readonly action: UsageBudgetAction;
}
export interface ObservabilityBudgetNotice {
    readonly id: string;
    readonly atMs: number;
    readonly stateRoot: string;
    readonly teamId: string;
    readonly actionId: string;
    readonly kind: UsageActionKind;
    readonly budgetState: 'warning' | 'exhausted';
    readonly scope: string;
    readonly scopeId: string;
    readonly ruleId: string;
    readonly reasons: readonly string[];
    readonly summary: string;
    readonly suggestedModel: string | null;
}
export interface ObservabilityDeps {
    readonly now?: () => number;
    /** Enumerate workspace state roots that hold team state; called on every poll/binding miss. */
    readonly listRoots: () => Promise<readonly ObservabilityRootInput[]> | readonly ObservabilityRootInput[];
    readonly projectIdForTeam?: (teamId: string) => string | undefined;
    readonly pauseTeam?: (context: ObservabilityActionContext) => Promise<ObservabilityActionOutcome>;
    readonly stopTeam?: (context: ObservabilityActionContext) => Promise<ObservabilityActionOutcome>;
    readonly downgradeModel?: (context: ObservabilityActionContext & {
        readonly model: string;
    }) => Promise<ObservabilityActionOutcome>;
    readonly notify?: (notice: ObservabilityBudgetNotice) => void | Promise<void>;
    readonly warn?: (message: string) => void;
}
export type ObservabilityDiagnosticCode = 'trace_append_failed' | 'trace_store_unavailable' | 'ledger_unavailable' | 'usage_record_failed' | 'usage_record_rejected' | 'journal_unavailable' | 'journal_corrupt' | 'poll_failed' | 'action_failed' | 'action_executor_unavailable' | 'notify_failed';
export interface ObservabilityDiagnostic {
    readonly atMs: number;
    readonly code: ObservabilityDiagnosticCode;
    readonly message: string;
    readonly stateRoot?: string;
}
export interface ObservabilityBudgetReport {
    readonly schema: typeof OBSERVABILITY_SCHEMA;
    readonly version: typeof OBSERVABILITY_VERSION;
    readonly generatedAtMs: number;
    readonly stateRoot: string;
    readonly projectId: string;
    readonly ledgerFile: string;
    readonly report: UsageReport;
}
export declare const MAX_INSIGHTS_TRACE_RECORDS = 10000;
export interface InsightsRuntimeResult {
    readonly report: InsightsReport;
    readonly evidence: {
        readonly tracing: {
            readonly enabled: boolean;
            readonly recordsScanned: number;
            readonly recordsUsed: number;
            readonly truncated: boolean;
        };
        readonly usage: {
            readonly enabled: boolean;
            readonly requestsUsed: number;
            readonly costNotice: string | null;
        };
        readonly ratesConfigured: boolean;
    };
}
export interface ObservabilityPollResult {
    readonly ran: boolean;
    readonly reason?: 'disabled' | 'poll_in_progress' | 'disposed';
    readonly atMs: number;
    readonly executedActionIds: readonly string[];
    readonly failures: readonly string[];
}
export interface ObservabilityStatus {
    readonly schema: typeof OBSERVABILITY_SCHEMA;
    readonly version: typeof OBSERVABILITY_VERSION;
    readonly generatedAtMs: number;
    readonly tracing: {
        readonly enabled: boolean;
        readonly dir: string;
    };
    readonly budgets: {
        readonly enabled: boolean;
        readonly projectId: string;
        readonly pollIntervalMs: number;
        readonly running: boolean;
        readonly lastPollAtMs: number | null;
        readonly lastPollError: string | null;
        readonly evaluations: Readonly<Record<string, {
            readonly atMs: number;
            readonly state: string;
            readonly summary: {
                readonly ok: number;
                readonly warning: number;
                readonly exhausted: number;
            };
            readonly actionIds: readonly string[];
        }>>;
    };
    readonly diagnostics: readonly ObservabilityDiagnostic[];
    readonly notices: readonly ObservabilityBudgetNotice[];
}
/** Deterministic request id shared by the estimate recorded at step start and its actual reconciliation. */
export declare function traceRequestIdForStep(sessionId: string, turn: number, step: number): string;
/** Conservative token estimate from observed character counts; never used when actual usage is available. */
export declare function estimateTokensFromChars(chars: number, charsPerToken: number): number;
export interface ObservabilitySessionBinding {
    readonly stateRoot: string;
    readonly teamId: string;
    readonly role: 'captain' | 'member';
    readonly memberId?: string;
    readonly taskId?: string;
    readonly attemptId?: string;
}
export declare class RuntimeObservability {
    readonly config: ResolvedObservabilityConfig;
    private readonly deps;
    private readonly traceStores;
    private readonly traceQueues;
    private readonly ledgers;
    private readonly ledgerOpens;
    private readonly journals;
    private readonly journalChains;
    private readonly sessionQueues;
    private readonly sessionState;
    private readonly bindingCache;
    private readonly evaluations;
    private readonly diagnostics;
    private readonly notices;
    private polling;
    private disposed;
    private timer;
    private lastPollAtMs;
    private lastPollError;
    constructor(config: ObservabilityConfig | ResolvedObservabilityConfig | undefined, deps: ObservabilityDeps);
    /** Start the durable budget enforcement poll loop (no-op when budgets are disabled). */
    start(): void;
    dispose(): void;
    private nowMs;
    private warn;
    private fault;
    private tracesDir;
    private getTraceStore;
    private getLedger;
    private appendTrace;
    /**
     * Append one pre-correlated trace event (used by plugin transitions). Never
     * throws; failures become diagnostics.
     */
    recordTrace(stateRoot: string, event: TraceEvent): void;
    private invalidateBindings;
    /** Public invalidation hook for callers that mutated team state directly. */
    invalidateTeam(stateRoot: string): void;
    private listRoots;
    private listTeams;
    private lookupBinding;
    private session;
    /**
     * Feed one host session event. Cheap synchronous pre-processing (character
     * counts / step bookkeeping) runs immediately; async correlation work is
     * serialized per session so ordering is preserved.
     */
    handleSessionEvent(sessionId: string, event: {
        readonly type?: unknown;
        readonly data?: unknown;
    }): void;
    private consumeStep;
    private processSessionEvent;
    private recordUsageForBinding;
    private onAssistantMessage;
    private onAssistantAttempt;
    private onTurnEnd;
    private onToolCall;
    private onToolResult;
    private onRetry;
    private approvalIdOf;
    private onApprovalAsked;
    private onApprovalDecided;
    /** Host agent/status hook: trace member/captain runtime status transitions for bound sessions. */
    noteAgentStatus(sessionId: string, status: string, atMs?: number): void;
    /** Host agent/request-error waterfall hook: trace provider request failures. */
    noteRequestError(sessionId: string, payload: Record<string, unknown>, phase?: 'request-error' | 'request-finish', atMs?: number): void;
    /**
     * Translate a durable AgentTeams session event (task/member/team lifecycle)
     * into correlated trace records. Message content and plan text are skipped.
     */
    recordTeamEvent(type: string, rawData: unknown, location: {
        readonly stateRoot: string;
        readonly atMs?: number;
    }): void;
    /** Append a correlated status trace for runtime transitions owned by the plugin (dispatch, spawn, settle, pause, resume, budget actions). */
    recordRuntimeStatus(input: {
        readonly stateRoot: string;
        readonly teamId: string;
        readonly action: string;
        readonly atMs?: number;
        readonly status?: TraceEventStatus;
        readonly memberId?: string;
        readonly memberName?: string;
        readonly taskId?: string;
        readonly attemptId?: string;
        readonly requestId?: string;
        readonly metadata?: TraceMetadata;
    }): void;
    /** Read-only budget gate for optional model fallback. Exhausted team/project/day scopes deny a route switch; unavailable budget state is deny-by-default. Evaluation never advances the ledger clock or records usage. */
    authorizeFallbackRoute(stateRoot: string, teamId: string, atMs?: number): Promise<{
        readonly allowed: boolean;
        readonly state: string;
        readonly reason?: string;
    }>;
    /** Execute a single durable budget evaluation/enforcement pass across all workspace state roots. */
    pollBudgets(atMs?: number): Promise<ObservabilityPollResult>;
    private pollRoot;
    private actionTargetsTeam;
    private executeAction;
    private buildNotice;
    private rememberNotice;
    private journalPath;
    private loadJournal;
    private saveJournal;
    /** Wait for all in-flight session handlers and trace appends (used by tests and graceful shutdown). */
    flush(): Promise<void>;
    status(atMs?: number): ObservabilityStatus;
    /** Query persisted trace records for one team target. Returns an empty page when tracing is disabled. */
    queryTraces(stateRoot: string, filter: TraceQueryFilter): Promise<TraceQueryPage & {
        readonly enabled: boolean;
    }>;
    /** Export a canonical replay bundle for one team target. Returns undefined when tracing is disabled. */
    exportTraces(stateRoot: string, filter: TraceExportFilter): Promise<{
        readonly text: string;
        readonly eventCount: number;
    } | undefined>;
    /** Read-only durable budget report for one workspace state root, or undefined when budgets are disabled. */
    budgetReport(stateRoot: string, atMs?: number): Promise<ObservabilityBudgetReport | undefined>;
    /** Build a read-only advisory insights report from retained traces, the durable usage report, explicit rates and caller-supplied team snapshots. Never saves a report or mutates team state. */
    buildInsights(stateRoot: string, input: {
        readonly snapshots: readonly unknown[];
        readonly teamIds: readonly string[];
        readonly minSamples?: number;
    }): Promise<InsightsRuntimeResult>;
    /** Canonical JSON export of the durable budget report, or undefined when budgets are disabled. */
    exportBudgetReport(stateRoot: string, atMs?: number): Promise<string | undefined>;
}
export { USAGE_ACTION_KINDS, UsageBudgetLedgerError };
export type { UsageBudgetRule, UsageReport, UsageScopeBudgetView, TraceQueryFilter, TraceExportFilter, TraceQueryPage, TraceRecord };
