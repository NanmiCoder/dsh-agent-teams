import type { TeamMember, TeamState, TeamSupervisionAuditEvent, TeamTask, TaskPriority } from './types.ts';
export declare const SUPERVISION_ACTIONS: readonly ["pause_member", "resume_member", "message_member", "add_task", "edit_task", "delete_task", "reassign_task", "revoke_task", "accept_task", "request_rework", "edit_task_result"];
export type SupervisionAction = typeof SUPERVISION_ACTIONS[number];
export declare const TASK_PRIORITIES: readonly TaskPriority[];
export declare const SUPERVISION_MAX_RECEIPTS = 100;
export declare const SUPERVISION_MAX_AUDIT = 250;
export declare const SUPERVISION_MAX_REWORK_HISTORY = 20;
export declare const SUPERVISION_MAX_EDITS = 20;
export declare const SUPERVISION_MAX_NOTE = 4000;
export declare const SUPERVISION_MAX_OUTPUT = 200000;
export declare const SUPERVISION_MAX_SUBJECT = 300;
export declare const SUPERVISION_MAX_DESCRIPTION = 8000;
export declare const SUPERVISION_MAX_DEPENDENCIES = 100;
export interface SupervisionMutationOptions {
    actor?: string;
    now?: number;
}
export interface SupervisionTaskEditOptions extends SupervisionMutationOptions {
    expectedRevision: number;
    requestId?: string;
    reason?: string;
}
export interface SupervisionActionResult {
    ok: true;
    action: SupervisionAction;
    teamId: string;
    revision: number;
    changed: boolean;
    replayed?: boolean;
    memberName?: string;
    taskId?: string;
    task?: TeamTask;
    paused?: boolean;
    quiescence?: 'pending' | 'quiescent' | 'error';
    shouldWake?: boolean;
    wakeMembers?: string[];
    deleted?: boolean;
    reviewState?: string;
}
export interface MemberActionInput {
    expectedRevision: number;
    requestId?: string;
    memberName: string;
    reason?: string;
}
export interface AddSupervisionTaskInput extends SupervisionTaskEditOptions {
    subject: string;
    description?: string;
    assignee?: string;
    dependencies?: string[];
    priority?: TaskPriority;
    requiresReview?: boolean;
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
export interface EditSupervisionTaskInput extends SupervisionTaskEditOptions {
    taskId: string;
    subject?: string;
    description?: string | null;
    priority?: TaskPriority;
    assignee?: string | null;
    dependencies?: string[];
    requiresReview?: boolean;
}
export interface DeleteSupervisionTaskInput extends SupervisionTaskEditOptions {
    taskId: string;
}
export interface ReviewSupervisionTaskInput extends SupervisionTaskEditOptions {
    taskId: string;
    note?: string;
    output?: string;
}
export interface SupervisionSnapshot {
    ok: true;
    teamId: string;
    revision: number;
    updatedAt?: number;
    phase: 'staged' | 'running';
    halted: boolean;
    members: Array<TeamMember & {
        paused: boolean;
        pausedAt?: number;
        pauseReason?: string;
        lastError?: string;
    }>;
    pausedMembers: string[];
    tasks: TeamTask[];
    readiness: Record<string, {
        ready: boolean;
        unsatisfiedDependencies: string[];
    }>;
    audit: TeamSupervisionAuditEvent[];
    runtimeControl?: TeamState['runtimeControl'];
}
export declare function supervisionRevision(team: Pick<TeamState, 'supervision'>): number;
/** Whether the supervisor has paused this member durably. */
export declare function isMemberSupervisionPaused(team: Pick<TeamState, 'supervision'>, memberName: string): boolean;
export declare function pausedSupervisionMembers(team: Pick<TeamState, 'supervision'>): string[];
export declare function supervisionFingerprint(action: SupervisionAction, payload: unknown): string;
export declare function getSupervisionSnapshot(stateRoot: string, teamId: string): Promise<SupervisionSnapshot>;
export interface PauseMemberResult extends SupervisionActionResult {
    quiescence: 'pending' | 'quiescent' | 'error';
}
export interface PauseMemberOptions {
    actor?: string;
    now?: number;
}
/** Durably mark one member paused and provisionally record quiescence as pending. */
export declare function beginPauseMember(stateRoot: string, teamId: string, input: MemberActionInput, options?: PauseMemberOptions): Promise<PauseMemberResult>;
export interface FinalizePauseInput {
    memberName: string;
    requestId?: string;
    ok: boolean;
    error?: string;
    now?: number;
}
export interface FinalizePauseResult {
    ok: boolean;
    teamId: string;
    memberName: string;
    revision: number;
    quiescence: 'quiescent' | 'error';
    updatedAt: number;
}
/** Record the result of draining a paused member's activation. Never drops the paused flag. */
export declare function finalizePauseMember(stateRoot: string, teamId: string, input: FinalizePauseInput): Promise<FinalizePauseResult>;
/** Resume one paused member. Only wakes it when runtime control admits it. */
export declare function resumeMember(stateRoot: string, teamId: string, input: MemberActionInput, options?: PauseMemberOptions): Promise<SupervisionActionResult>;
/** Record metadata-only audit for a direct human message routed through runtime control. */
export declare function recordSupervisionMessageAudit(stateRoot: string, teamId: string, input: {
    actor?: string;
    memberName: string;
    messageId: string;
    requestId?: string;
    now?: number;
}): Promise<{
    recorded: boolean;
    revision: number;
    auditId?: string;
}>;
/** Return a dependency cycle path when the graph cannot be topologically ordered. */
export declare function findDependencyCycle(tasks: readonly Pick<TeamTask, 'id' | 'dependencies'>[]): string[] | undefined;
/** Create a live task with human-selected priority and optional result-review gate. */
export declare function addSupervisionTask(stateRoot: string, teamId: string, input: AddSupervisionTaskInput, options?: PauseMemberOptions): Promise<SupervisionActionResult>;
/** Edit a pending task's live scheduling fields, or only the priority of an active task. */
export declare function editSupervisionTask(stateRoot: string, teamId: string, input: EditSupervisionTaskInput, options?: PauseMemberOptions): Promise<SupervisionActionResult>;
/** Delete a pending task that has never had a live attempt and has no dependents. */
export declare function deleteSupervisionTask(stateRoot: string, teamId: string, input: DeleteSupervisionTaskInput, options?: PauseMemberOptions): Promise<SupervisionActionResult>;
export interface ReassignmentOptions {
    actor?: string;
    now?: number;
}
export interface ReassignSupervisionInput {
    expectedRevision: number;
    requestId?: string;
    taskId: string;
    assignee?: string | null;
    unassign?: boolean;
    reason?: string;
    actor?: string;
}
export type ReassignmentAction = 'reassign_task' | 'revoke_task';
export interface ReassignmentPreparation extends SupervisionActionResult {
    action: ReassignmentAction;
    quiescence: 'pending' | 'quiescent' | 'error';
    taskId: string;
    target: string;
    previousAssignee?: string;
    previousMember?: TeamMember;
    handoffId: string;
    captainSessionId: string;
    reason?: string;
    resumed?: boolean;
    error?: string;
}
/**
 * First phase of revoke/reassign: invalidates the live attempt capability under
 * the team lock and returns the previous owner whose activation must be drained.
 */
export declare function prepareReassignTask(stateRoot: string, teamId: string, input: ReassignSupervisionInput, options?: ReassignmentOptions): Promise<ReassignmentPreparation>;
export interface FinalizeReassignmentInput {
    action: ReassignmentAction;
    taskId: string;
    handoffId: string;
    target: string;
    quiescent: boolean;
    error?: string;
    requestId?: string;
    reason?: string;
    actor?: string;
    now?: number;
}
/** Second phase: after the previous activation is drained, unblock the handoff or keep it quarantined. */
export declare function finalizeReassignTask(stateRoot: string, teamId: string, input: FinalizeReassignmentInput): Promise<ReassignmentPreparation>;
/** Accept a completed task result, releasing downstream tasks that were waiting on human review. */
export declare function acceptSupervisionTask(stateRoot: string, teamId: string, input: ReviewSupervisionTaskInput, options?: PauseMemberOptions): Promise<SupervisionActionResult>;
/**
 * Request rework of a completed result. The prior result is preserved in the
 * bounded humanReview.history before the attempt capability/result are cleared.
 */
export declare function requestTaskRework(stateRoot: string, teamId: string, input: ReviewSupervisionTaskInput, options?: PauseMemberOptions): Promise<SupervisionActionResult>;
/** Edit a completed result's text. The replaced text is archived with a hash; acceptance must be renewed. */
export declare function editSupervisionTaskResult(stateRoot: string, teamId: string, input: ReviewSupervisionTaskInput, options?: PauseMemberOptions): Promise<SupervisionActionResult>;
/** Unified dispatch for the captain tool and HTTP adapter. Callers must handle pause and reassign phases via the dedicated runtime wrapper. */
export declare function applySupervisionMutation(stateRoot: string, teamId: string, action: Exclude<SupervisionAction, 'pause_member' | 'message_member' | 'reassign_task' | 'revoke_task'>, input: Record<string, unknown>, options?: PauseMemberOptions): Promise<SupervisionActionResult>;
