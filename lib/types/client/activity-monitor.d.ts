/** Shared, demand-driven state for the AgentTeams browser monitor. */
/** Optional session telemetry mirrored from DSH projections. */
export interface ActivitySessionTelemetry {
    readonly tokenUsage?: {
        readonly uncachedInputTokens: number;
        readonly outputTokens: number;
        readonly cacheReadTokens: number;
        readonly cacheWriteTokens: number;
    };
    readonly contextPressure?: {
        readonly pressureTokens?: number;
        readonly projectedTokens?: number;
        readonly contextWindow?: number;
    };
    readonly stats?: {
        readonly turns: number;
        readonly steps: number;
        readonly llmMs: number;
        readonly toolMs: number;
        readonly ttftMs?: number;
        readonly ttftSteps?: number;
    };
    readonly retry?: {
        readonly active: boolean;
        readonly attempt?: number;
        readonly maxRetries?: number;
        readonly nextRetryAt?: number;
        readonly reason?: string;
    };
}
/** One member row of a host snapshot. */
export interface ActivityMember {
    readonly id: string;
    readonly name: string;
    readonly role: string;
    readonly provider?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly initialProvider?: string;
    readonly initialModel?: string;
    readonly routeSource?: 'fallback' | 'manual';
    readonly fallbackActive?: boolean;
    readonly executionPrompt?: string;
    readonly status?: 'idle' | 'working' | 'removed';
    readonly activity: 'working' | 'idle' | 'unknown';
    readonly progress: number;
    readonly done: number;
    readonly total: number;
    readonly currentTask: string;
    readonly unread: number;
    readonly lastError?: string;
    readonly spawnError?: string;
    readonly telemetry?: ActivitySessionTelemetry;
}
/** One task row of a host snapshot. */
export interface ActivityTask {
    readonly id: string;
    readonly subject: string;
    readonly description?: string;
    readonly status: string;
    readonly state: 'blocked' | 'open' | 'claimed' | 'running' | 'completed' | 'failed' | 'cancelled';
    readonly assignee: string;
    readonly model?: string;
    readonly dependencies: readonly string[];
    readonly depth: number;
    readonly kind?: string;
    readonly round?: number;
    readonly verdict?: string;
    /**
     * Server-side audit of this task's verdict against the current bytes. Set
     * when the recorded pass (or its generated work order) no longer describes
     * the workspace, so the panel cannot render a bare green verdict.
     */
    readonly verdictStale?: string;
    /** Durable last-write stamp; drives the finished-member ordering (issue #192). */
    readonly updatedAt?: number;
}
/** One captain-inbox preview row. */
export interface ActivityMessage {
    readonly from: string;
    readonly content: string;
}
/** One chronological team communication entry. */
export interface ActivityFeedMessage {
    readonly id: string;
    readonly from: string;
    readonly to: string;
    readonly content: string;
    readonly ts: number;
    readonly taskId?: string;
    readonly sourceTaskId?: string;
    readonly read?: boolean;
}
/** Durable runtime-control status mirrored from the host snapshot. */
export type ActivityRuntimeControlStatus = 'running' | 'pausing' | 'paused' | 'resuming' | 'partial';
export interface ActivityRuntimeControl {
    readonly status: ActivityRuntimeControlStatus;
    readonly revision: number;
    readonly epoch: number;
    readonly pausedAt?: number;
    readonly ownerRestarted?: boolean;
    readonly error?: string;
    readonly memberErrors?: Readonly<Record<string, string>>;
    readonly resumeEligibleCount: number;
}
/** One team snapshot (mirrors the host TeamActivitySnapshot). */
export interface ActivityTeam {
    readonly workspace: string;
    readonly teamId: string;
    readonly name: string;
    readonly description?: string;
    readonly captainSessionId: string;
    readonly captainModel?: {
        readonly provider: string;
        readonly model: string;
        readonly reasoningEffort?: string;
    };
    readonly captainTelemetry?: ActivitySessionTelemetry;
    readonly phase: 'staged' | 'running';
    readonly planReviewState?: 'awaiting_review' | 'awaiting_feedback';
    readonly halted?: boolean;
    readonly runtimeControl?: ActivityRuntimeControl;
    readonly officialAgentTeamConflict?: boolean;
    readonly members: readonly ActivityMember[];
    readonly tasks: readonly ActivityTask[];
    readonly messageCount: number;
    readonly captainInbox: readonly ActivityMessage[];
    readonly messages?: readonly ActivityFeedMessage[];
}
/** A successfully-created conversation card that currently needs updates. */
export interface ActivityMonitorTarget {
    readonly key: string;
    readonly sessionId: string;
    readonly teamId: string;
}
/** Latest shared response data for both the floater and conversation cards. */
export interface ActivitySnapshots {
    readonly teams: readonly ActivityTeam[];
    readonly archivedTeams: readonly ActivityTeam[];
}
/** Subscribe to the active monitor-target list (React external-store shape). */
export declare function subscribeActivityMonitorTargets(listener: () => void): () => void;
/** Read the stable active-target snapshot. */
export declare function getActivityMonitorTargetsSnapshot(): readonly ActivityMonitorTarget[];
/**
 * Register one successful AgentTeams card as a monitoring demand.
 *
 * The returned cleanup is reference-counted so multiple cards and React
 * StrictMode remounts cannot stop another card's monitor.
 */
export declare function monitorAgentTeam(sessionId: string, teamId: string): () => void;
/** Stop polling targets whose final archived snapshot has been captured. */
export declare function settleActivityMonitorTargets(keys: ReadonlySet<string>): void;
/** Subscribe to the shared live/archive snapshot. */
export declare function subscribeActivitySnapshots(listener: () => void): () => void;
/** Read the stable shared live/archive snapshot. */
export declare function getActivitySnapshotsSnapshot(): ActivitySnapshots;
/** Read the rows owned by one route and optional scope for ETag comparison. */
export declare function getPublishedActivityRows(field: keyof ActivitySnapshots, scope?: string): readonly ActivityTeam[] | undefined;
/** Which captain session scopes currently have authoritative live rows in the activity store. */
export interface ActivityLiveCoverage {
    readonly global: boolean;
    readonly scopes: ReadonlySet<string>;
}
/** Read which scopes have been freshly fetched into the shared activity store. */
export declare function getActivityLiveCoverage(): ActivityLiveCoverage;
/** Publish full state-route responses or replace the rows for just one captain. */
export declare function updateActivitySnapshots(update: Partial<ActivitySnapshots>, scope?: string): void;
/** Poll cadence for the live host snapshot route. */
export declare const ACTIVITY_POLL_MS = 1000;
/**
 * Low-frequency probe cadence while a cardless discovery session still owns
 * no team. The probe keeps the panel able to pick up a team created later in
 * that session (e.g. a run_code-wrapped agent_teams_create) without turning
 * every ordinary session into a one-second filesystem scan.
 */
export declare const ACTIVITY_PROBE_MS = 5000;
/** Host routes serving snapshots and runtime-control mutations. */
export declare const ACTIVITY_STATE_URL = "/plugins/dsh-agent-teams/state";
export declare const ACTIVITY_HALT_URL = "/plugins/dsh-agent-teams/halt";
export declare const ACTIVITY_PAUSE_URL = "/plugins/dsh-agent-teams/pause";
export declare const ACTIVITY_RESUME_URL = "/plugins/dsh-agent-teams/resume";
export declare const ACTIVITY_MEMBER_MODEL_URL = "/plugins/dsh-agent-teams/member-model";
export declare const ACTIVITY_MODELS_URL = "/plugins/dsh-agent-teams/models";
export declare const ACTIVITY_MESSAGE_URL = "/plugins/dsh-agent-teams/message";
export declare const ACTIVITY_REASSIGN_URL = "/plugins/dsh-agent-teams/reassign";
export declare const ACTIVITY_ARCHIVE_URL = "/plugins/dsh-agent-teams/archive";
export declare const ACTIVITY_COMPACT_URL = "/plugins/dsh-agent-teams/compact";
/** Trigger an immediate poll across mounted activity & console controllers. */
export declare function requestActivityRefresh(): void;
/** Subscribe to immediate refresh triggers (used by console and session pollers). */
export declare function subscribeActivityRefresh(listener: () => void): () => void;
interface ActivityFetchResponse {
    readonly ok: boolean;
    readonly status?: number;
    readonly headers?: {
        get(name: string): string | null;
    };
    json(): Promise<unknown>;
}
/** Injectable browser primitives used by the poll controller and its tests. */
export interface ActivityPollingRuntime {
    /** Connection health for views; never clears the last successful snapshot. */
    readonly onStatus?: (status: 'ready' | 'error') => void;
    /**
     * Current captain session to discover after a cold client/host restart.
     * This one-time scope restores teams whose older conversation log has no
     * AgentTeams card capable of registering an explicit monitor target.
     */
    readonly discoverySessionId?: string;
    readonly fetchState?: (url: string, init: {
        readonly cache: 'no-store';
        readonly signal: AbortSignal;
        readonly headers?: Readonly<Record<string, string>>;
    }) => Promise<ActivityFetchResponse>;
    readonly schedule?: (callback: () => void, intervalMs: number) => unknown;
    readonly cancel?: (timer: unknown) => void;
    readonly publishSnapshots?: (update: Partial<ActivitySnapshots>, scope?: string) => void;
    /** Read back the shared store when supplying a custom publisher for it. */
    readonly getPublishedRows?: typeof getPublishedActivityRows;
    readonly settleTargets?: (keys: ReadonlySet<string>) => void;
}
/** Handle returned by one current-session polling loop. */
export interface ActivityPollingController {
    /** The immediate first pass, exposed so offline verification can await it. */
    readonly firstTick: Promise<void>;
    /** Idempotently stop the timer and abort the current request. */
    stop(): void;
}
/**
 * Start the single polling loop for the current session's requested targets.
 *
 * With neither targets nor a discovery session this is deliberately inert.
 * Explicit card targets poll at the live cadence from the start. A discovery
 * session performs an immediate live+archive restore pass, then — while it
 * still owns no team — probes on a low-frequency cadence, so a team created
 * later in that session (e.g. a run_code-wrapped agent_teams_create) is
 * discovered without a manual reload, without turning every ordinary session
 * into a one-second filesystem scan. The moment a team for the discovery
 * session appears, the controller upgrades to the live one-second cadence for
 * the rest of its lifetime. The caller — the session view, which stops the
 * controller when the session is no longer current — bounds the lifetime, and
 * archive state is refreshed when a target or a previously discovered live
 * team disappears.
 */
export declare function startActivityPolling(monitorTargets: readonly ActivityMonitorTarget[], runtime?: ActivityPollingRuntime): ActivityPollingController;
export {};
