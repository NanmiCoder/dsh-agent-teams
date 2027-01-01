/**
 * Durable runtime control plane for AgentTeams:
 * - Soft pause (drains member activations while preserving tasks, attemptIds,
 *   durable mailboxes, and full conversation JSONL histories)
 * - Mid-pause model & reasoning effort switching for members and captain
 * - Idempotent explicit resume with partial-failure continuation receipts
 * - Direct human steering / selective member wake
 * - Manual context compaction via Harness's CompactionEngine
 * @module dsh-agent-teams/runtime-control
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { type MemberSelectionRuntime, type ModelSwitchRequest } from './members.ts';
import type { TeamScheduler } from './scheduler.ts';
import { type TeamRuntimeControlStatus, type TeamState } from './types.ts';
export { RuntimeControlError } from './control-error.ts';
/** Compute member names eligible to wake on Resume (open attempt OR ready pending work). */
export declare function computeResumeEligibleMembers(team: TeamState): string[];
export interface PauseTeamInput {
    readonly ctx: Context;
    readonly stateRoot: string;
    readonly teamId: string;
    readonly captain?: Agent;
    readonly expectedRevision?: number;
    readonly signal?: AbortSignal;
}
export interface PauseTeamResult {
    readonly ok: boolean;
    readonly teamId: string;
    readonly teamName: string;
    readonly status: TeamRuntimeControlStatus;
    readonly revision: number;
    readonly epoch: number;
    readonly pausedAt: number;
    readonly alreadyPaused: boolean;
    readonly memberErrors?: Readonly<Record<string, string>>;
}
/**
 * Soft-pause a running team without cancelling unfinished tasks or losing
 * member conversation histories.
 *
 * Uses `{ kind: 'user' }` cancellation on the captain (never `'disposed'`, so
 * Harness's optional `session-auto-resume` bundle will not wake a paused team
 * on restart) and drains active member activations (skipping `maintenance`
 * entries) so capacity slots are freed and cold `selectModel()` succeeds cleanly.
 */
export declare function pauseTeamWork(input: PauseTeamInput): Promise<PauseTeamResult>;
export interface MemberModelChangeInput extends ModelSwitchRequest {
    readonly memberName: string;
}
export interface SwitchTeamModelsInput {
    readonly ctx: Context;
    readonly selections: MemberSelectionRuntime;
    readonly stateRoot: string;
    readonly teamId: string;
    readonly captain?: Agent;
    readonly attachCaptain?: (team: TeamState) => Promise<Agent | undefined>;
    readonly expectedRevision?: number;
    readonly captainModel?: ModelSwitchRequest;
    readonly members?: readonly MemberModelChangeInput[];
    readonly signal?: AbortSignal;
}
export interface SwitchTeamModelsResult {
    readonly ok: true;
    readonly teamId: string;
    readonly revision: number;
    readonly captain?: {
        readonly provider: string;
        readonly model: string;
        readonly reasoningEffort?: string;
    };
    readonly members: readonly {
        readonly memberName: string;
        readonly provider: string;
        readonly model: string;
        readonly reasoningEffort?: string;
    }[];
}
/**
 * Switch captain and/or member models and reasoning efforts while a team is
 * durably paused (and zero non-maintenance members are actively running).
 */
export declare function switchTeamModels(input: SwitchTeamModelsInput): Promise<SwitchTeamModelsResult>;
export interface ResumeTeamInput {
    readonly ctx: Context;
    readonly scheduler: TeamScheduler;
    readonly dispatchMember: (captain: Agent, teamId: string, memberName: string, text: string, signal: AbortSignal, mode: 'queue' | 'steer', attemptId?: string) => Promise<boolean>;
    readonly stateRoot: string;
    readonly teamId: string;
    readonly captain?: Agent;
    readonly attachCaptain?: (team: TeamState) => Promise<Agent | undefined>;
    readonly expectedRevision?: number;
    readonly requestId?: string;
    readonly reason?: string;
    readonly inFlightResumes: Map<string, Promise<ResumeTeamResult>>;
    readonly signal?: AbortSignal;
    /** Runs under the team lock immediately before the resuming state is persisted. */
    readonly beforeResumeCommit?: (input: {
        readonly team: TeamState;
        readonly epoch: number;
        readonly revision: number;
    }) => Promise<void> | void;
    /** Runs after the initial resuming snapshot is durable; failures are logged, never roll back the resume. */
    readonly afterResumeCommit?: (input: {
        readonly team: TeamState;
        readonly epoch: number;
        readonly revision: number;
    }) => Promise<void> | void;
    /** Reconcile sidecar receipts for a resume whose team commit already landed (for example after a crash before finalization). Must be idempotent and must not wake members. */
    readonly afterAlreadyRunning?: (input: {
        readonly epoch: number;
        readonly revision: number;
    }) => Promise<void> | void;
}
export interface ResumeTeamResult {
    readonly ok: boolean;
    readonly teamId: string;
    readonly status: TeamRuntimeControlStatus | 'already_running';
    readonly revision: number;
    readonly epoch: number;
    readonly eligibleCount: number;
    readonly resumedMembers: readonly string[];
    readonly memberErrors?: Readonly<Record<string, string>>;
}
/**
 * Explicitly resume a paused, partial, restarted, or halted team.
 *
 * Idempotent by `requestId`, CAS-checked by `expectedRevision`, and safe across
 * partial failures: members recorded in `resume.startedMemberNames` are carried
 * forward on retry so they are never double-woken or double-billed.
 */
export declare function resumeTeamWork(input: ResumeTeamInput): Promise<ResumeTeamResult>;
export interface DirectMessageInput {
    readonly ctx: Context;
    readonly dispatchMember: ResumeTeamInput['dispatchMember'];
    readonly stateRoot: string;
    readonly teamId: string;
    readonly captain?: Agent;
    readonly attachCaptain?: (team: TeamState) => Promise<Agent | undefined>;
    readonly to: string;
    readonly content: string;
    /** Optional idempotency key; an exact retry replays the original receipt. */
    readonly requestId?: string;
    readonly signal?: AbortSignal;
}
/** Stable result of one direct-message request (also stored in its receipt). */
export interface DirectMessageResult {
    readonly ok: true;
    readonly messageId: string;
    readonly delivered: boolean;
    readonly selectiveWake: boolean;
    readonly requestId?: string;
    readonly deliveryState: 'delivered' | 'queued';
    readonly replayed?: boolean;
}
/**
 * Send direct human guidance from the UI to a specific member or the captain.
 * If sent to a member while paused, transitions runtime control to `partial`
 * (selective wake) so that member is admitted without bulk-resuming everyone.
 */
export declare function sendDirectTeamMessage(input: DirectMessageInput): Promise<DirectMessageResult>;
export interface CompactMemberInput {
    readonly ctx: Context;
    readonly selections?: MemberSelectionRuntime;
    readonly stateRoot: string;
    readonly teamId: string;
    readonly memberName: string;
    readonly attachCaptain?: (team: TeamState) => Promise<Agent | undefined>;
    readonly signal?: AbortSignal;
}
/**
 * Manually trigger Harness's `ctx.compaction.compactNow()` on an idle member
 * or captain session.
 *
 * Continuable subagents in DSH are automatically disposed on `idle`, so a
 * paused or idle member is normally cold (`ctx.agents.get(member.id) === undefined`).
 * For cold members, temporarily restores the session in maintenance mode via
 * `ctx.agents.resume()`, runs `compactNow()`, flushes durable session events,
 * and disposes the temporary handle cleanly.
 */
export declare function compactTeamSession(input: CompactMemberInput): Promise<{
    readonly ok: true;
    readonly compacted: boolean;
    readonly sessionId: string;
    readonly memberName: string;
}>;
/** Count non-terminal tasks left in the team. */
export declare function unfinishedTaskCount(team: TeamState): number;
