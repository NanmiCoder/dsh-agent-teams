/**
 * Typed client for AgentTeams v0.5 host routes (search, lifecycle, reports, handoff, replay).
 * All routes are same-origin, authenticated by the host cookie, and answer JSON.
 * Pure module: no React/DOM imports so it is exercised directly by Node tests.
 */
export declare const DASHBOARD_API_BASE = "/plugins/dsh-agent-teams";
export type DashboardSearchType = 'team' | 'task' | 'message' | 'error';
export interface DashboardSearchItem {
    readonly type: DashboardSearchType;
    readonly teamId: string;
    readonly teamName: string;
    readonly lifecycleState: string;
    readonly id: string;
    readonly title: string;
    readonly snippet: string;
    readonly score: number;
    readonly matchedIn: readonly string[];
    readonly at?: string;
    readonly taskId?: string;
    readonly from?: string;
    readonly to?: string;
}
export interface DashboardSearchResponse {
    readonly ok: true;
    readonly totalMatched: number;
    readonly count: number;
    readonly hasMore: boolean;
    readonly truncated: boolean;
    readonly items: readonly DashboardSearchItem[];
    readonly diagnostics?: unknown;
}
export type LifecycleActionName = 'rename' | 'pin' | 'unpin' | 'archive' | 'trash' | 'restore' | 'purge_preview' | 'purge_confirm' | 'set_retention' | 'run_retention' | 'recover_purges';
export interface DashboardPurgeRefusal {
    readonly code: string;
    readonly message: string;
    readonly reasons?: readonly string[];
}
export interface DashboardPurgeCounts {
    readonly files: number;
    readonly bytes: number;
    readonly directories: number;
    readonly inboxFiles?: number;
    readonly tasks?: number;
    readonly members?: number;
    readonly [key: string]: number | undefined;
}
export interface DashboardPurgePreview {
    readonly ok: true;
    readonly teamId: string;
    readonly state: string;
    readonly eligible: boolean;
    readonly refusal?: DashboardPurgeRefusal;
    readonly token?: string;
    readonly expiresAt?: string;
    readonly teamName?: string;
    readonly counts: DashboardPurgeCounts;
    readonly paths?: readonly {
        readonly path: string;
        readonly relativePath?: string;
        readonly kind?: string;
        readonly bytes?: number;
    }[];
    readonly pathsTruncated?: boolean;
    readonly pathsTotalEntries?: number;
    readonly pinned?: boolean;
    readonly active?: boolean;
    readonly activeReasons?: readonly string[];
    readonly effects?: {
        readonly note?: string;
        readonly removesHistory?: boolean;
        readonly deletesData?: boolean;
        readonly templateKept?: boolean;
        readonly tombstoneKept?: boolean;
        readonly auditRemoved?: boolean;
        readonly hidingOnly?: boolean;
    };
    readonly [key: string]: unknown;
}
export interface DashboardPurgeResult {
    readonly ok: true;
    readonly action: 'purge';
    readonly teamId: string;
    readonly alreadyPurged?: boolean;
    readonly purgedAt?: string;
    readonly bytesFreed?: number;
    readonly files?: number;
    readonly directories?: number;
    readonly reason?: string;
    readonly [key: string]: unknown;
}
export interface DashboardMutationResult {
    readonly ok: true;
    readonly action: string;
    readonly changed?: boolean;
    readonly teamId?: string;
    readonly team?: Record<string, unknown>;
    readonly [key: string]: unknown;
}
export interface DashboardRetentionCandidate {
    readonly teamId: string;
    readonly name: string;
    readonly trashedAt?: string;
    readonly ageDays?: number;
    readonly bytes: number;
    readonly files?: number;
    readonly directories?: number;
    readonly truncated?: boolean;
}
export interface DashboardRetentionSelection {
    readonly retentionDays: number | null;
    readonly retentionMs?: number | null;
    readonly now?: string;
    readonly cutoff?: string | null;
    readonly configured: boolean;
    readonly candidates: readonly DashboardRetentionCandidate[];
    readonly skipped: {
        readonly pinned: readonly unknown[];
        readonly active: readonly unknown[];
        readonly notExpired: readonly unknown[];
    };
    readonly trashTeams?: number;
    readonly totalBytes?: number;
    readonly totalFiles?: number;
}
export interface DashboardRetentionResponse {
    readonly ok: true;
    readonly generatedAt?: string;
    readonly workspace?: string;
    readonly retentionDays: number | null;
    readonly policy: Record<string, unknown>;
    readonly selection: DashboardRetentionSelection;
}
export interface DashboardStorageTeam {
    readonly teamId: string;
    readonly name: string;
    readonly state: string;
    readonly bytes: number;
    readonly files: number;
    readonly directories: number;
    readonly truncated?: boolean;
    readonly relativePath?: string;
    readonly location?: string;
    readonly pinned?: boolean;
    readonly active?: boolean;
    readonly generation?: number;
    readonly templateId?: string;
    readonly archivedAt?: string;
    readonly trashedAt?: string;
    readonly purgeAfterAt?: string;
    readonly renameable?: boolean;
}
export interface DashboardStorageResponse {
    readonly ok?: true;
    readonly workspace?: string;
    readonly stateRoot?: string;
    readonly exists?: boolean;
    readonly generatedAt?: string;
    readonly retention?: {
        readonly retentionDays: number | null;
        readonly configured?: boolean;
        readonly updatedAt?: string;
    };
    readonly totals: {
        readonly bytes: number;
        readonly files: number;
        readonly directories: number;
        readonly teams: number;
        readonly liveTeams: number;
        readonly archivedTeams: number;
        readonly trashTeams: number;
        readonly purgingTeams: number;
        readonly pinnedTeams: number;
        readonly orphans: number;
        readonly truncated?: boolean;
        readonly metadataBytes?: number;
    };
    readonly teams: readonly DashboardStorageTeam[];
    readonly orphans: readonly {
        readonly kind: string;
        readonly relativePath: string;
        readonly reason?: string;
        readonly bytes?: number;
        readonly teamId?: string;
    }[];
    readonly shared?: readonly {
        readonly name: string;
        readonly relativePath?: string;
        readonly bytes: number;
        readonly files?: number;
        readonly directories?: number;
    }[];
}
export interface DashboardCostBreakdown {
    readonly requestCount: number;
    readonly tokens: {
        readonly input: number;
        readonly output: number;
        readonly cacheRead: number;
        readonly cacheWrite: number;
    };
    readonly totalTokens: number;
    readonly pricedTokens: number;
    readonly unpricedTokens: number;
    readonly cost: {
        readonly kind: 'rate_card_estimate';
        readonly isBilled: false;
        readonly currency: 'USD';
        readonly ratesConfigured: boolean;
        readonly usdExact: string | null;
        readonly usdValue: number | null;
        readonly complete: boolean;
        readonly lowerBound: boolean;
    };
}
export interface DashboardRunReport {
    readonly schema?: string;
    readonly run?: {
        readonly id?: string;
        readonly name?: string;
        readonly branch?: string | null;
        readonly template?: {
            readonly id?: string | null;
            readonly name?: string;
            readonly version?: string | null;
        };
        readonly objective?: string;
    };
    readonly status?: string;
    readonly timeline?: {
        readonly generatedAtMs?: number;
        readonly startedAtMs?: number;
        readonly endedAtMs?: number;
        readonly durationMs?: number;
    };
    readonly members?: {
        readonly counts?: Record<string, number>;
        readonly items?: readonly {
            readonly name: string;
            readonly role?: string;
            readonly model?: string;
            readonly provider?: string;
            readonly status?: string;
            readonly fallbackActive?: boolean;
            readonly hasRecordedError?: boolean;
        }[];
    };
    readonly tasks?: {
        readonly counts?: Record<string, number>;
    };
    readonly usage?: {
        readonly requestCount: number;
        readonly estimated: DashboardCostBreakdown;
        readonly actual: {
            readonly total: DashboardCostBreakdown;
            readonly host?: DashboardCostBreakdown;
            readonly provider?: DashboardCostBreakdown;
            readonly unverified?: DashboardCostBreakdown;
        };
        readonly ratesConfigured?: boolean;
        readonly costNotice?: string;
        readonly caveats?: readonly {
            readonly code: string;
            readonly message: string;
        }[];
    };
    readonly openRisks?: {
        readonly items?: readonly {
            readonly code?: string;
            readonly severity?: string;
            readonly message?: string;
        }[];
    };
    readonly nextSteps?: {
        readonly items?: readonly {
            readonly action?: string;
            readonly message?: string;
        }[];
    };
    readonly limitations?: readonly string[];
}
export interface DashboardReportResponse {
    readonly ok: true;
    readonly teamId: string;
    readonly lifecycleState?: string;
    readonly format?: string;
    readonly kind?: string;
    readonly digest?: {
        readonly algorithm: string;
        readonly value: string;
    };
    readonly generatedAtMs?: number;
    readonly report?: DashboardRunReport;
    readonly pdf?: {
        readonly producedByEngine: boolean;
        readonly note?: string;
    };
}
export interface DashboardHandoffTask {
    readonly id: string;
    readonly subject: string;
    readonly status: string;
    readonly assignee?: string;
    readonly attempt?: number;
    readonly verdict?: string;
    readonly updatedAt?: string;
    readonly blockers?: readonly string[];
    readonly ready?: boolean;
    readonly excerpt?: string;
}
export interface DashboardHandoff {
    readonly schema?: string;
    readonly teamId?: string;
    readonly teamName?: string;
    readonly generatedAt?: string;
    readonly lifecycleState?: string;
    readonly readOnly?: boolean;
    readonly done?: readonly DashboardHandoffTask[];
    readonly open?: readonly DashboardHandoffTask[];
    readonly risks?: readonly {
        readonly kind: string;
        readonly taskId?: string;
        readonly memberId?: string;
        readonly summary?: string;
    }[];
    readonly next?: readonly {
        readonly action: string;
        readonly target?: string;
        readonly reason?: string;
        readonly blockers?: readonly string[];
    }[];
    readonly counts?: Record<string, number>;
    readonly workspace?: {
        readonly available?: boolean;
        readonly notes?: number;
        readonly decisions?: number;
        readonly artifacts?: number;
        readonly workspaceRevision?: number;
        readonly artifactsRevision?: number;
    };
}
export interface DashboardReplayEvent {
    readonly id: string;
    readonly at: string;
    readonly kind: string;
    readonly action: string;
    readonly summary: string;
    readonly member?: string;
    readonly taskId?: string;
    readonly attempt?: number;
    readonly data?: Record<string, unknown>;
}
export interface DashboardReplayResponse {
    readonly schema?: string;
    readonly teamId?: string;
    readonly teamName?: string;
    readonly generatedAt?: string;
    readonly readOnly?: boolean;
    readonly total: number;
    readonly offset: number;
    readonly limit: number;
    readonly hasMore: boolean;
    readonly events: readonly DashboardReplayEvent[];
    readonly counts?: Record<string, number>;
    readonly diagnostics?: unknown;
}
export interface DashboardRequestOptions {
    readonly signal?: AbortSignal;
    readonly fetchImpl?: typeof fetch;
}
export declare class DashboardApiError extends Error {
    readonly code: string;
    readonly status: number;
    readonly details: unknown;
    constructor(code: string, status: number, message: string, details?: unknown);
}
/** Convert any thrown value into the stable code consumed by localized UI error mapping. */
export declare function dashboardErrorCode(error: unknown): string;
export declare function buildDashboardUrl(path: string, query?: Record<string, string | number | boolean | null | undefined>): string;
export declare function requestDashboardJson<T>(path: string, options?: DashboardRequestOptions & {
    readonly method?: 'GET' | 'POST' | 'PUT';
    readonly body?: unknown;
}): Promise<T>;
export declare function searchUrl(sessionId: string, q: string, options?: {
    readonly types?: readonly DashboardSearchType[];
    readonly teamId?: string;
    readonly limit?: number;
    readonly offset?: number;
}): string;
export declare function searchTeams(sessionId: string, q: string, options?: {
    readonly types?: readonly DashboardSearchType[];
    readonly teamId?: string;
    readonly limit?: number;
    readonly offset?: number;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: typeof fetch;
}): Promise<DashboardSearchResponse>;
export declare function fetchLifecycleTeam(sessionId: string, teamId: string, opts?: DashboardRequestOptions): Promise<{
    readonly ok: true;
    readonly team: Record<string, unknown>;
}>;
export declare function fetchStorage(sessionId: string, opts?: DashboardRequestOptions): Promise<DashboardStorageResponse>;
export declare function fetchRetention(sessionId: string, options?: {
    readonly teamId?: string;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: typeof fetch;
}): Promise<DashboardRetentionResponse>;
/** Team-scoped lifecycle actions must always name their target team. */
export declare const TEAM_SCOPED_LIFECYCLE_ACTIONS: ReadonlySet<LifecycleActionName>;
export declare function runLifecycleAction<T = DashboardMutationResult>(sessionId: string, action: LifecycleActionName, fields?: Record<string, unknown>, opts?: DashboardRequestOptions): Promise<T>;
export declare function reportUrl(sessionId: string, teamId: string, format?: 'json' | 'view' | 'markdown' | 'export'): string;
export declare function fetchReport(sessionId: string, teamId: string, opts?: DashboardRequestOptions): Promise<DashboardReportResponse>;
export declare function fetchHandoff(sessionId: string, teamId: string, opts?: DashboardRequestOptions): Promise<DashboardHandoff>;
export declare function replayUrl(sessionId: string, teamId: string, options?: {
    readonly kinds?: readonly string[];
    readonly q?: string;
    readonly limit?: number;
    readonly offset?: number;
    readonly taskId?: string;
    readonly member?: string;
    readonly from?: string;
    readonly to?: string;
}): string;
export declare function fetchReplay(sessionId: string, teamId: string, options?: {
    readonly kinds?: readonly string[];
    readonly q?: string;
    readonly limit?: number;
    readonly offset?: number;
    readonly taskId?: string;
    readonly member?: string;
    readonly from?: string;
    readonly to?: string;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: typeof fetch;
}): Promise<DashboardReplayResponse>;
/** Reads a lifecycle action error code from a refusal payload when present. */
export declare function purgeRefusalCode(preview: {
    readonly refusal?: {
        readonly code?: string;
    };
}): string | undefined;
