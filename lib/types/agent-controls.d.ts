/**
 * Per-agent control plane: targeted stop/reset, idempotent retry of failed or
 * cancelled work, and one stable control-read snapshot for the console and AI.
 * All durable mutations run under the same per-team lock as the scheduler.
 * @module dsh-agent-teams/agent-controls
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { TeamScheduler } from './scheduler.ts';
import type { TaskStatus, TeamMember, TeamRuntimeControlStatus, TeamState, TeamTask } from './types.ts';
export interface ControlDisabledReason {
    code: string;
    message: string;
}
export interface ControlCapability {
    eligible: boolean;
    disabledReasons: ControlDisabledReason[];
}
export interface TaskRetryControl extends ControlCapability {
    taskId: string;
    subject: string;
    status: TaskStatus;
    assignee?: string;
    attempt: number;
    attemptId?: string;
    kind?: string;
    dependencies: string[];
    unsatisfiedDependencies: string[];
}
export interface MemberRetryControl extends ControlCapability {
    eligibleTaskIds: string[];
}
export interface MemberControlView {
    memberName: string;
    memberId: string;
    role?: string;
    status: 'idle' | 'working' | 'removed';
    stopping: boolean;
    liveStatus: 'running' | 'idle' | 'absent';
    currentTaskId?: string;
    stop: ControlCapability;
    retry: MemberRetryControl;
}
export interface MessageControlView {
    id: string;
    from: string;
    to: string;
    content: string;
    ts: number;
    requestId?: string;
    taskId?: string;
    attemptId?: string;
    deliveryState: MessageDeliveryState;
    deliveredAt?: number;
    readAt?: number;
    discardedAt?: number;
    deliveryClaimedAt?: number;
}
export type MessageDeliveryState = 'queued' | 'sending' | 'delivered' | 'read' | 'discarded' | 'invalidated';
export interface AgentControlSnapshot {
    ok: true;
    teamId: string;
    teamName: string;
    phase: 'staged' | 'running';
    runtime: {
        status: TeamRuntimeControlStatus;
        revision: number;
        epoch: number;
        halted: boolean;
        ownerRestarted: boolean;
        pausedAt?: number;
        activeMemberNames: string[];
    };
    members: MemberControlView[];
    tasks: TaskRetryControl[];
    messages: MessageControlView[];
    totalMessages: number;
    truncatedMessages: boolean;
}
export interface ControlRuntimeState {
    status: TeamRuntimeControlStatus;
    revision: number;
    epoch: number;
}
export interface CancelledTaskControl {
    taskId: string;
    subject: string;
    previousStatus: 'pending' | 'claimed' | 'in_progress';
    previousAttempt: number;
    previousAttemptId?: string;
}
export interface StopMemberResult {
    ok: true;
    teamId: string;
    memberName: string;
    requestId?: string;
    replayed: boolean;
    cancelledTasks: CancelledTaskControl[];
    cancelledCount: number;
    discardedMessageIds: string[];
    interrupted: boolean;
    notified: boolean;
    runtime: ControlRuntimeState;
}
export interface RetriedTaskSnapshot {
    taskId: string;
    subject: string;
    previousStatus: TaskStatus;
    previousAttempt: number;
    previousAttemptId?: string;
    status: TaskStatus;
    assignee: string;
    attempt: number;
    attemptId?: string;
    started: boolean;
}
export interface RetryTaskResult {
    ok: true;
    teamId: string;
    requestId?: string;
    replayed: boolean;
    task: RetriedTaskSnapshot;
}
export interface SkippedRetryTask {
    taskId: string;
    subject: string;
    status: TaskStatus;
    code: string;
    message: string;
}
export interface RetryMemberResult {
    ok: true;
    teamId: string;
    memberName: string;
    requestId?: string;
    replayed: boolean;
    retried: RetriedTaskSnapshot[];
    skipped: SkippedRetryTask[];
    startedCount: number;
}
/** Reasons a concrete task cannot be retried right now (empty means eligible). */
export declare function taskRetryDisabledReasons(team: TeamState, task: TeamTask, control?: import("./types.ts").TeamRuntimeControl & {
    readonly ownerRestarted?: boolean;
}): ControlDisabledReason[];
/** Compute member-level retry capability from the same per-task rules. */
export declare function memberRetryDisabledReasons(team: TeamState, member: TeamMember, control?: import("./types.ts").TeamRuntimeControl & {
    readonly ownerRestarted?: boolean;
}): ControlDisabledReason[];
export interface AgentControlSnapshotInput {
    readonly ctx?: Context;
    readonly stateRoot: string;
    readonly teamId: string;
    /** Maximum recent messages returned; default 100. */
    readonly messageLimit?: number;
}
/**
 * Build the stable per-agent control snapshot. Pure read: eligibility is
 * derived from the same helpers stop/retry enforce, never from UI guesses.
 */
export declare function buildAgentControlSnapshot(input: AgentControlSnapshotInput): Promise<AgentControlSnapshot>;
export interface StopMemberInput {
    readonly ctx: Context;
    readonly stateRoot: string;
    readonly teamId: string;
    readonly memberName: string;
    /** Optional human reason, included in the revoked tasks' output. */
    readonly reason?: string;
    readonly requestId?: string;
    readonly captain?: Agent;
    readonly attachCaptain?: (team: TeamState) => Promise<Agent | undefined>;
    readonly signal?: AbortSignal;
}
/**
 * Stop one chosen member's unfinished work: cancel its pending/claimed/in_progress
 * tasks, revoke their attempt ids, discard unread guidance, fence new dispatch via
 * stopping, interrupt a live turn, then leave the member idle and retryable.
 */
export declare function stopTeamMember(input: StopMemberInput): Promise<StopMemberResult>;
export interface RetryTaskInput {
    readonly ctx: Context;
    readonly scheduler?: TeamScheduler;
    readonly stateRoot: string;
    readonly workspace: string;
    readonly teamId: string;
    readonly taskId: string;
    readonly reason?: string;
    readonly requestId?: string;
    readonly captain?: Agent;
    readonly attachCaptain?: (team: TeamState) => Promise<Agent | undefined>;
    readonly signal?: AbortSignal;
}
/** Reset one eligible failed/cancelled task and kick its member for a fresh attempt. */
export declare function retryTeamTask(input: RetryTaskInput): Promise<RetryTaskResult>;
export interface RetryMemberInput {
    readonly ctx: Context;
    readonly scheduler?: TeamScheduler;
    readonly stateRoot: string;
    readonly workspace: string;
    readonly teamId: string;
    readonly memberName: string;
    readonly reason?: string;
    readonly requestId?: string;
    readonly captain?: Agent;
    readonly attachCaptain?: (team: TeamState) => Promise<Agent | undefined>;
    readonly signal?: AbortSignal;
}
/** Reset every currently eligible failed/cancelled task of one member, then kick once. */
export declare function retryTeamMember(input: RetryMemberInput): Promise<RetryMemberResult>;
