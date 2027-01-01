import { type TaskGraphAnalysis } from './team-graph.ts';
import type { SupervisionActionResult, SupervisionMember, SupervisionPriority, SupervisionSnapshot, SupervisionTask } from './supervision-api.ts';
import { type SupervisionTranslate } from './supervision-locales.ts';
export type SupervisionDisplayState = 'open' | 'blocked' | 'claimed' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export type SupervisionMemberStatus = 'working' | 'idle' | 'removed' | 'paused' | 'stopping' | 'unknown';
export type SupervisionReviewBadge = 'pending' | 'accepted' | 'rework';
export declare const UNASSIGNED_FILTER = "__unassigned__";
export declare const SUPERVISION_TERMINAL_STATES: ReadonlySet<SupervisionDisplayState>;
export declare const SUPERVISION_PRIORITIES: readonly SupervisionPriority[];
export declare const SUPERVISION_ZOOM_LEVELS: readonly number[];
export declare const DEFAULT_SUPERVISION_ZOOM_INDEX = 3;
export declare const SUPERVISION_NODE_WIDTH = 230;
export declare const SUPERVISION_NODE_HEIGHT = 116;
export interface SupervisionErrorInfo {
    readonly text: string;
    readonly code: string;
    readonly status: number;
    readonly isRevisionConflict: boolean;
}
export declare function supervisionErrorInfo(error: unknown, locale: string | undefined): SupervisionErrorInfo;
export declare function supervisionErrorText(error: unknown, locale: string | undefined): string;
export interface SupervisionRequestIds {
    /** Deterministic per action + payload + base revision; reused only for transport/server retries. */
    requestId(action: string, fields: Readonly<Record<string, unknown>>): string;
    /** Forget a receipt after success or a deterministic client-side refusal. */
    clear(action: string, fields: Readonly<Record<string, unknown>>): void;
    size(): number;
}
export declare function stableRequestFingerprint(action: string, fields: Readonly<Record<string, unknown>>): string;
export declare function createSupervisionRequestIds(makeId?: () => string): SupervisionRequestIds;
export declare function shouldRetainRequestId(error: unknown): boolean;
export declare function normalizeSnapshot(snapshot: SupervisionSnapshot): SupervisionSnapshot;
export declare function taskAssigneeName(task: SupervisionTask): string | undefined;
export declare function normalizeTaskState(task: SupervisionTask, readiness: SupervisionSnapshot['readiness'] | undefined): SupervisionDisplayState;
export declare function isTerminalDisplayState(state: SupervisionDisplayState): boolean;
export declare function normalizeSupervisionTasks(snapshot: SupervisionSnapshot): SupervisionTask[];
export declare function analyzeSupervisionGraph(snapshot: SupervisionSnapshot): TaskGraphAnalysis;
export declare function memberStatusOf(snapshot: SupervisionSnapshot, member: SupervisionMember): SupervisionMemberStatus;
export declare function memberIsActive(member: SupervisionMember, snapshot: SupervisionSnapshot): boolean;
export interface AssignableMember {
    readonly member: SupervisionMember;
    readonly name: string;
    readonly status: SupervisionMemberStatus;
    readonly busy: boolean;
    readonly available: boolean;
}
export declare function memberBusyWithTasks(snapshot: SupervisionSnapshot, name: string, exceptTaskId?: string): boolean;
/** Members that can own open work. Removed members and the captain are excluded. Current workload is reported for disable/explanation. */
export declare function assignableMembers(snapshot: SupervisionSnapshot, forTaskId?: string): AssignableMember[];
export declare function canPauseOrResume(member: SupervisionMember): boolean;
export declare function reviewBadge(task: SupervisionTask): SupervisionReviewBadge | undefined;
export declare function normalizeReviewState(task: SupervisionTask): 'pending' | 'accepted' | 'rework_requested' | undefined;
export declare function verdictAllowsAcceptance(task: SupervisionTask): boolean;
export declare function canAcceptTask(task: SupervisionTask): boolean;
export declare function canRequestRework(task: SupervisionTask): boolean;
export declare function canEditTaskResult(task: SupervisionTask): boolean;
export declare function canEditTaskPriority(task: SupervisionTask): boolean;
/** Subject, description, dependencies and review flag may change only before an attempt starts. */
export declare function canEditTaskContent(task: SupervisionTask): boolean;
export declare function canReassignTask(task: SupervisionTask): boolean;
export declare function canRevokeTask(task: SupervisionTask): boolean;
export declare function directDependents(tasks: readonly SupervisionTask[], taskId: string): SupervisionTask[];
export declare function canDeleteTask(snapshot: SupervisionSnapshot, task: SupervisionTask): boolean;
export declare function reviewArchiveCount(task: SupervisionTask): number;
export declare function defaultSelectedTask(tasks: readonly SupervisionTask[]): string | undefined;
export interface SupervisionFilters {
    readonly query: string;
    readonly state: string;
    readonly assignee: string;
    readonly criticalOnly: boolean;
}
export declare const EMPTY_SUPERVISION_FILTERS: SupervisionFilters;
export declare function hasActiveFilters(filters: SupervisionFilters): boolean;
export declare function filterSupervisionTasks(tasks: readonly SupervisionTask[], snapshot: SupervisionSnapshot, analysis: TaskGraphAnalysis, filters: SupervisionFilters): SupervisionTask[];
export declare function filterAssigneeOptions(tasks: readonly SupervisionTask[]): string[];
export interface DagPosition {
    readonly id: string;
    readonly level: number;
    readonly row: number;
    readonly x: number;
    readonly y: number;
}
export interface DagVisibleEdge {
    readonly from: string;
    readonly to: string;
    readonly critical: boolean;
    readonly path: string;
}
export interface DagLayout {
    readonly nodes: DagPosition[];
    readonly edges: DagVisibleEdge[];
    readonly width: number;
    readonly height: number;
}
/** Longest-path levels over the full graph so filtering does not make cards jump between columns. */
export declare function computeTaskLevels(tasks: readonly SupervisionTask[]): Map<string, number>;
export declare function edgePath(from: DagPosition, to: DagPosition): string;
export declare function computeDagLayout(allTasks: readonly SupervisionTask[], visibleTasks: readonly SupervisionTask[], analysis: TaskGraphAnalysis): DagLayout;
export declare function stateLabelKey(state: SupervisionDisplayState): string;
export declare function priorityText(priority: SupervisionPriority | undefined, tr: SupervisionTranslate): string;
export declare function verdictText(verdict: string | undefined, tr: SupervisionTranslate): string;
export declare function reviewBadgeText(badge: SupervisionReviewBadge, tr: SupervisionTranslate): string;
export declare function reviewStateText(task: SupervisionTask, tr: SupervisionTranslate): string;
export declare function memberStatusText(status: SupervisionMemberStatus, tr: SupervisionTranslate): string;
export declare function supervisionTime(ms: unknown, locale: string | undefined): string;
export type SupervisionTone = 'success' | 'info' | 'warn' | 'danger';
export interface SupervisionOutcome {
    readonly tone: SupervisionTone;
    readonly text: string;
    readonly detail?: string;
}
/** Success banners are derived only from the server's confirmed response fields. */
export declare function describedSupervisionOutcome(action: string, result: SupervisionActionResult, locale: string, tr: SupervisionTranslate): SupervisionOutcome;
/** After a refused action that may have partially changed server state, close the stale dialog and refetch. */
export declare function shouldCloseDialogAfterError(error: unknown): boolean;
/** Local field checks that mirror the documented limits without substituting for the server. */
export declare function validateRequired(value: string, max?: number): 'required' | 'tooLong' | undefined;
export declare function validateOptional(value: string, max: number): 'tooLong' | undefined;
export declare function normalizedLocale(locale: string | undefined): 'vi' | 'en' | 'zh';
export declare function supervisionMessageForLocale(locale: string | undefined, key: string, params?: Readonly<Record<string, string | number>>): string;
