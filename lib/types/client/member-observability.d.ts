/**
 * Host-reported member observability helpers.
 *
 * Every value shown by the console is read from the host snapshot: live
 * activity/control state, effective provider/model route, telemetry timing
 * (LLM + tool milliseconds) and recorded error fields. There is deliberately
 * no wall-clock uptime calculation because the snapshot carries no member
 * start timestamp.
 * @module dsh-agent-teams/client/member-observability
 */
import type { ActivityMember, ActivityTeam } from './activity-monitor.ts';
import type { AgentTeamsLocaleKey } from './locales.ts';
export type MemberLiveKind = 'working' | 'retrying' | 'resuming' | 'idle' | 'unknown' | 'paused' | 'halted' | 'staged' | 'removed' | 'historic' | 'discarded';
export type MemberLiveTone = 'active' | 'warn' | 'neutral' | 'error';
export interface MemberLiveStatus {
    readonly kind: MemberLiveKind;
    readonly tone: MemberLiveTone;
    readonly labelKey: AgentTeamsLocaleKey;
}
export interface MemberRuntimeTiming {
    readonly totalMs: number;
    readonly llmMs: number;
    readonly toolMs: number;
    readonly turns: number;
}
export type MemberErrorSource = 'last-error' | 'spawn-error' | 'control-error';
export interface MemberErrorInfo {
    readonly source: MemberErrorSource;
    readonly message: string;
}
/**
 * Resolve the live state a member row should show, using only host facts.
 * Team-level overlays (paused/stopped/resuming) take precedence because the
 * host keeps member.activity independent of runtimeControl.
 */
export declare function memberLiveStatus(team: Pick<ActivityTeam, 'phase' | 'halted' | 'runtimeControl'>, member: Pick<ActivityMember, 'status' | 'activity' | 'telemetry'>, historic?: boolean): MemberLiveStatus;
/**
 * Host telemetry execution timing: LLM plus tool milliseconds, not uptime.
 * Returns undefined when the host has not reported usable stats.
 */
export declare function memberRuntimeTiming(member: Pick<ActivityMember, 'telemetry'>): MemberRuntimeTiming | undefined;
/**
 * Remove common credential shapes from error text before it reaches the DOM.
 * The console only needs a short readable diagnostic, so whitespace is
 * collapsed and the result is bounded.
 */
export declare function redactSensitiveText(input: string, maxLength?: number): string;
/** First non-empty, redacted error reported for this member by the host. */
export declare function memberLatestError(team: Pick<ActivityTeam, 'runtimeControl'>, member: Pick<ActivityMember, 'name' | 'lastError' | 'spawnError'>): MemberErrorInfo | undefined;
