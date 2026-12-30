/**
 * Pure team-control policy for the member inspector.
 *
 * These are the team-scoped pause/resume/halt routes. The inspector keeps
 * them clearly labelled as team actions and derives availability from the
 * same host snapshot rules as RuntimeControls. Per-member message, stop and
 * retry live separately in agent-controls.ts / AgentControls.tsx.
 * @module dsh-agent-teams/client/member-controls
 */
import { type ActivityRuntimeControlStatus, type ActivityTeam } from './activity-monitor.ts';
export type TeamControlAction = 'pause' | 'resume' | 'halt';
export type TeamControlReasonKey = 'member.control.reason.readOnly' | 'member.control.reason.historic' | 'member.control.reason.staged' | 'member.control.reason.stopped' | 'member.control.reason.paused' | 'member.control.reason.pausing' | 'member.control.reason.resuming' | 'member.control.reason.runningPause' | 'member.control.reason.runningResume' | 'member.control.reason.noActiveWork';
export interface TeamControlOption {
    readonly available: boolean;
    readonly reasonKey: TeamControlReasonKey | null;
}
export interface TeamControlAvailability {
    readonly status: ActivityRuntimeControlStatus;
    readonly pause: TeamControlOption;
    readonly resume: TeamControlOption;
    readonly halt: TeamControlOption;
}
export interface TeamControlViewOptions {
    readonly historic?: boolean;
    readonly readOnly?: boolean;
}
export interface TeamControlRequestOptions extends TeamControlViewOptions {
    readonly requestId?: string;
}
export interface PostTeamControlOptions extends TeamControlRequestOptions {
    readonly fetchImpl?: typeof fetch;
}
export interface TeamControlRequest {
    readonly url: string;
    readonly body: Readonly<Record<string, unknown>>;
}
/**
 * Mirror the host snapshot's runtime-control capability flags. A control is
 * still rendered when unavailable (disabled with an explanatory title) so the
 * inspector never suggests an action the host cannot perform right now.
 */
export declare function teamControlAvailability(team: Pick<ActivityTeam, 'phase' | 'halted' | 'runtimeControl' | 'members' | 'tasks'>, options?: TeamControlViewOptions): TeamControlAvailability;
/** Build the exact existing host request; never synthesizes an API route. */
export declare function buildTeamControlRequest(action: TeamControlAction, team: Pick<ActivityTeam, 'phase' | 'captainSessionId' | 'teamId' | 'halted' | 'runtimeControl' | 'members' | 'tasks'>, options?: TeamControlRequestOptions): TeamControlRequest;
/** One idempotency key for retries of the same resume epoch. */
export declare function newTeamControlRequestId(): string;
/** POST a supported team control and return the server JSON body. */
export declare function postTeamControl(action: TeamControlAction, team: Pick<ActivityTeam, 'phase' | 'captainSessionId' | 'teamId' | 'halted' | 'runtimeControl' | 'members' | 'tasks'>, options?: PostTeamControlOptions): Promise<Record<string, unknown>>;
/** Same impact counts as the console's stop-team confirmation. */
export declare function countUnfinishedTasks(team: Pick<ActivityTeam, 'tasks'>): number;
export declare function countWorkingMembers(team: Pick<ActivityTeam, 'members'>): number;
