/**
 * Pure view-model helpers for the compact AgentTeams dashboard:
 * error mapping, formatting, lifecycle phases, notification derivation and
 * report cost extraction. No React or DOM imports; unit-tested under Node.
 */
import type { ActivityMember, ActivityTask, ActivityTeam } from './activity-monitor.ts';
import type { AgentTeamsLocaleKey } from './locales.ts';
import type { DashboardCostBreakdown, DashboardReportResponse, DashboardSearchType } from './dashboard-api.ts';
/** One console row as consumed by the dashboard model. */
export interface DashboardRow {
    readonly key: string;
    readonly team: ActivityTeam;
    readonly historic: boolean;
}
/** Lifecycle state reported by the host for a team folder. */
export type DashboardLifecycleState = 'live' | 'archived' | 'trash' | 'purging';
export declare const NOTIFICATION_STORAGE_KEY = "agent-teams:dashboard:notifications:v1";
export declare const DENSITY_STORAGE_KEY = "agent-teams:dashboard:density:v1";
export declare const NATIVE_NOTIFICATION_STORAGE_KEY = "agent-teams:dashboard:native:v1";
export declare const DASHBOARD_ERROR_CODES: readonly ["unauthorized", "forbidden", "team_not_found", "workspace_not_found", "invalid_request", "confirmation_required", "team_active", "in_use_or_locked", "conflict", "illegal_state", "invalid_confirmation", "preview_required", "preview_expired", "stale_preview", "unsafe_path", "too_large", "index_corrupt", "team_state_invalid", "purge_incomplete", "partial_failure", "io_error", "internal_error", "storage_unavailable", "not_in_trash", "purge_in_progress", "invalid_team_id", "invalid_name", "invalid_retention_days", "invalid_options", "report_invalid_input", "report_limit", "rate_limited", "network_error", "unavailable", "unknown"];
export type DashboardErrorCode = typeof DASHBOARD_ERROR_CODES[number];
/** Map any backend or transport error code to its localized dash.error.* key. */
export declare function dashboardErrorKey(code: string | undefined | null): AgentTeamsLocaleKey;
/** Map a purge preview refusal code to its localized explanation. */
export declare function purgeRefusalKey(code: string | undefined | null): AgentTeamsLocaleKey;
export declare function normalizeLocale(locale: string | undefined | null): 'vi' | 'en' | 'zh';
/** Format a non-negative count with locale-aware grouping. */
export declare function formatNumber(value: number | undefined | null, locale?: string | null): string;
/** Human-readable byte size using locale-aware decimal mark. */
export declare function formatBytes(bytes: number | undefined | null, locale?: string | null): string;
/** Format a rate-card estimate. Returns null when no price could be computed. */
export declare function formatUsd(cost: {
    readonly usdExact?: string | null;
    readonly usdValue?: number | null;
    readonly currency?: string;
} | undefined | null, locale?: string | null): string | null;
/** Format an elapsed duration in compact human units. */
export declare function formatDuration(ms: number | undefined | null, locale?: string | null): string;
/** Format an epoch-ms or ISO timestamp as a locale-aware date/time. */
export declare function formatDateTime(value: number | string | undefined | null, locale?: string | null): string | undefined;
/** Format relative elapsed time for "updated … ago" labels. */
export declare function formatRelative(atMs: number | undefined | null, nowMs: number, t: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string, locale?: string | null): string;
export type DashboardPhase = 'running' | 'staged' | 'paused' | 'halted' | 'completed' | 'failed' | 'archived' | 'trash';
export declare function phaseLabelKey(phase: DashboardPhase): AgentTeamsLocaleKey;
export declare function lifecycleLabelKey(state: string | undefined): AgentTeamsLocaleKey;
/** Derive the prominent status pill for a team card or overview header. */
export declare function teamPhase(team: ActivityTeam, lifecycleState?: string): DashboardPhase;
export declare function taskCounts(tasks: readonly ActivityTask[]): {
    readonly total: number;
    readonly done: number;
    readonly active: number;
    readonly blocked: number;
    readonly failed: number;
    readonly cancelled: number;
    readonly open: number;
};
export declare function taskStateLabelKey(state: string): AgentTeamsLocaleKey;
/** Localized task state for read-only summaries; unknown backend states remain visible verbatim. */
export declare function taskStateText(state: string, t: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string): string;
/** Localized review verdicts (pass / needs revision / rejected); unknown values stay verbatim. */
export declare function verdictText(verdict: string, t: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string): string;
/** Localized replay event kind pills; unknown future kinds stay verbatim. */
export declare function replayKindText(kind: string, t: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string): string;
/** Localized storage orphan kind pills; accept snake_case host kinds and legacy dashed aliases. */
export declare function orphanKindText(kind: string, t: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string): string;
export declare function searchTypeLabelKey(type: DashboardSearchType | string): AgentTeamsLocaleKey;
export declare function taskStatusText(task: ActivityTask): string;
export interface MemberTokenTotals {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly total: number;
    readonly hasTelemetry: boolean;
}
/** Sum recorded token telemetry for a member. Missing telemetry is reported as absent, never zero-priced. */
export declare function memberTokenTotals(member: ActivityMember): MemberTokenTotals;
export interface CostView {
    readonly requestCount: number;
    readonly ratesConfigured: boolean;
    readonly estimated: DashboardCostBreakdown;
    readonly actual?: {
        readonly total: DashboardCostBreakdown;
        readonly host?: DashboardCostBreakdown;
        readonly provider?: DashboardCostBreakdown;
        readonly unverified?: DashboardCostBreakdown;
    };
    readonly caveats: readonly {
        readonly code: string;
        readonly message: string;
    }[];
    readonly costNotice?: string;
}
/** Extract the report's usage section defensively; undefined when the host omitted it. */
export declare function reportCostView(response: DashboardReportResponse | undefined | null): CostView | undefined;
/** True when any bucket has a concrete USD estimate to show. */
export declare function breakdownHasCost(breakdown: DashboardCostBreakdown | undefined | null): boolean;
export type NotificationGroup = 'attention' | 'completed';
export type NotificationKind = 'teamHalted' | 'teamPaused' | 'memberError' | 'taskFailed' | 'reviewChanges' | 'approval' | 'completed';
export interface DashboardNotification {
    readonly id: string;
    readonly group: NotificationGroup;
    readonly kind: NotificationKind;
    readonly rowKey: string;
    readonly teamId: string;
    readonly teamName: string;
    readonly workspace: string;
    readonly titleKey: AgentTeamsLocaleKey;
    readonly bodyKey: AgentTeamsLocaleKey;
    readonly params: Readonly<Record<string, unknown>>;
    readonly detail?: string;
    readonly atMs: number;
}
export interface CompletionRecord {
    readonly id: string;
    readonly rowKey: string;
    readonly teamId: string;
    readonly teamName: string;
    readonly workspace: string;
    readonly atMs: number;
    readonly tasks: number;
    readonly total: number;
    readonly failed: number;
    readonly failedSubjects: readonly string[];
    readonly signature: string;
}
export interface NotificationState {
    readonly version: 1;
    readonly known: Readonly<Record<string, number>>;
    readonly read: Readonly<Record<string, true>>;
    readonly completions: readonly CompletionRecord[];
    readonly signatures: Readonly<Record<string, string>>;
}
export declare function emptyNotificationState(): NotificationState;
/** Parse a persisted notification state, returning undefined on corruption. */
export declare function parseNotificationState(raw: string | null | undefined): NotificationState | undefined;
/** Derive every currently actionable notification for a row. */
export declare function activeNotificationsForRow(row: DashboardRow, lifecycleState: string | undefined, nowMs: number): readonly DashboardNotification[];
export interface NotificationReconcileResult {
    readonly state: NotificationState;
    /** Currently active + persisted completion notifications, newest first. */
    readonly notifications: readonly DashboardNotification[];
    /** Signals first observed in this reconcile (empty on the baseline observation). */
    readonly fresh: readonly DashboardNotification[];
}
/**
 * Reconcile derived signals with the persisted notification ledger.
 * First observation establishes a baseline: existing problems are shown in the
 * panel but never pushed to the OS. Later observations surface only new ids or
 * a changed completion signature as fresh notifications.
 */
export declare function reconcileNotifications(previous: NotificationState | undefined, rows: readonly DashboardRow[], lifecycleByKey?: Readonly<Record<string, string>>, nowMs?: number, options?: {
    readonly persistRead?: boolean;
}): NotificationReconcileResult;
/** Build the short localized completion digest line for a notification. */
export declare function notificationBody(notification: DashboardNotification, t: (key: AgentTeamsLocaleKey, params?: Record<string, unknown>) => string): string;
export declare function markNotificationsRead(state: NotificationState, ids: Iterable<string>): NotificationState;
export declare function unreadNotifications(state: NotificationState, notifications: readonly DashboardNotification[]): readonly DashboardNotification[];
export declare function groupNotifications(notifications: readonly DashboardNotification[]): {
    readonly attention: readonly DashboardNotification[];
    readonly completed: readonly DashboardNotification[];
};
