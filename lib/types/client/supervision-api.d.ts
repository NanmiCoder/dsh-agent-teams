import { type DashboardRequestOptions } from './dashboard-api.ts';
export declare const SUPERVISION_BASE = "/plugins/dsh-agent-teams/supervision";
export type SupervisionActionName = 'pause_member' | 'resume_member' | 'message_member' | 'add_task' | 'edit_task' | 'delete_task' | 'reassign_task' | 'revoke_task' | 'accept_task' | 'request_rework' | 'edit_task_result';
export type SupervisionPhase = 'staged' | 'running';
export type SupervisionPriority = 'low' | 'normal' | 'high' | 'urgent';
export type SupervisionRawTaskStatus = 'pending' | 'claimed' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
export type SupervisionReviewState = 'pending' | 'accepted' | 'rework_requested';
export interface SupervisionResultSnapshot {
    output?: string;
    attempt?: number;
    verdict?: string;
    at?: number;
    reviewer?: string;
    note?: string;
    archivedAt?: number;
    archivedBy?: string;
    reason?: string;
    [key: string]: unknown;
}
export interface SupervisionResultEdit {
    at: number;
    by: string;
    previousOutput: string;
    previousOutputHash?: string;
    previousVerdict?: string;
    note?: string;
}
export interface SupervisionHumanReview {
    required: boolean;
    state?: SupervisionReviewState;
    reviewedAt?: number;
    reviewer?: string;
    reviewNote?: string;
    revision?: number;
    editedAt?: number;
    editedBy?: string;
    lastEditNote?: string;
    history?: SupervisionResultSnapshot[];
    edits?: SupervisionResultEdit[];
}
export interface SupervisionTask {
    id: string;
    subject: string;
    description?: string;
    status: SupervisionRawTaskStatus;
    assignee?: string;
    dependencies: string[];
    output?: string;
    attempt?: number;
    attemptId?: string;
    handoffId?: string;
    handoffFromMemberId?: string;
    retryCount?: number;
    reassigning?: boolean;
    kind?: string;
    round?: number;
    verdict?: string;
    findings?: unknown[];
    objective?: string;
    priority?: SupervisionPriority;
    requiresReview?: boolean;
    humanReview?: SupervisionHumanReview;
    createdAt?: number;
    updatedAt?: number;
    [key: string]: unknown;
}
export interface SupervisionMember {
    id: string;
    name: string;
    role?: string;
    provider?: string;
    model?: string;
    fallbackActive?: boolean;
    status?: 'idle' | 'working' | 'removed';
    stopping?: boolean;
    lastError?: string;
    spawnError?: string;
    paused: boolean;
    pausedAt?: number;
    pauseReason?: string;
    [key: string]: unknown;
}
export interface SupervisionReadiness {
    ready: boolean;
    unsatisfiedDependencies: string[];
}
export interface SupervisionAuditEvent {
    id?: string;
    at: number;
    action: string;
    actor: string;
    revision: number;
    teamId?: string;
    memberName?: string;
    taskId?: string;
    assignee?: string;
    fields?: string[];
    details?: Record<string, string | number | boolean>;
}
export interface SupervisionRuntimeControl {
    status?: 'running' | 'pausing' | 'paused' | 'resuming' | 'partial';
    revision?: number;
    epoch?: number;
    pausedAt?: number;
    activeMemberNames?: string[];
    memberErrors?: Record<string, string>;
    [key: string]: unknown;
}
export interface SupervisionSnapshot {
    ok: true;
    teamId: string;
    workspace?: string;
    revision: number;
    updatedAt?: number;
    phase: SupervisionPhase;
    halted: boolean;
    members: SupervisionMember[];
    pausedMembers: string[];
    tasks: SupervisionTask[];
    readiness: Record<string, SupervisionReadiness>;
    audit: SupervisionAuditEvent[];
    runtimeControl?: SupervisionRuntimeControl;
}
export interface SupervisionActionFields {
    expectedRevision?: number;
    requestId?: string;
    reason?: string;
    memberName?: string;
    content?: string;
    taskId?: string;
    subject?: string;
    description?: string | null;
    assignee?: string | null;
    dependencies?: string[];
    priority?: SupervisionPriority;
    requiresReview?: boolean;
    note?: string;
    output?: string;
    kind?: string;
    round?: number;
    objective?: string;
    inScope?: string[];
    outOfScope?: string[];
    acceptance?: string[];
    verify?: string[];
    deliverables?: string[];
    nonGoals?: string[];
    reviewedTaskId?: string;
    sourceTaskId?: string;
    sourceFindingIds?: string[];
    coverageOf?: string[];
}
export interface SupervisionActionResult {
    ok: true;
    action: SupervisionActionName;
    teamId: string;
    revision: number;
    changed: boolean;
    replayed?: boolean;
    requestId?: string;
    memberName?: string;
    memberId?: string;
    taskId?: string;
    task?: SupervisionTask;
    previousAssignee?: string;
    target?: string;
    paused?: boolean;
    quiescence?: 'pending' | 'quiescent' | 'error';
    shouldWake?: boolean;
    wakeMembers?: string[];
    deleted?: boolean;
    reviewState?: SupervisionReviewState;
    messageId?: string;
    delivered?: boolean;
    selectiveWake?: boolean;
    deliveryState?: 'delivered' | 'queued';
    handoffId?: string;
    error?: string;
    updatedAt?: number;
    fields?: string[];
    [key: string]: unknown;
}
export declare function supervisionUrl(pathname: string, query?: Record<string, string | undefined>): string;
export declare function fetchSupervisionState(sessionId: string, teamId: string, options?: DashboardRequestOptions): Promise<SupervisionSnapshot>;
export declare function runSupervisionAction(sessionId: string, teamId: string, action: SupervisionActionName, fields: SupervisionActionFields, options?: DashboardRequestOptions): Promise<SupervisionActionResult>;
