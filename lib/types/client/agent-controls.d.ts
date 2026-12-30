/**
 * Per-agent control contracts for the member inspector.
 *
 * Pure parsing, eligibility presentation, idempotency keys and localized
 * messages for the routes documented in agent-controls-contract.md.
 * Nothing here mutates on import/render; callers invoke the POST helpers only
 * from explicit user actions. Raw host error text and receipts are never
 * forwarded to the UI.
 */
import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts';
export declare const AGENT_CONTROLS_GET_URL = "/plugins/dsh-agent-teams/agent-controls";
export declare const AGENT_MESSAGE_URL = "/plugins/dsh-agent-teams/message";
export declare const AGENT_STOP_MEMBER_URL = "/plugins/dsh-agent-teams/stop-member";
export declare const AGENT_RETRY_MEMBER_URL = "/plugins/dsh-agent-teams/retry-member";
export declare const AGENT_CONTROLS_POLL_MS = 1500;
export declare const AGENT_CONTROL_MESSAGE_LIMIT = 100;
export type AgentRuntimeStatus = 'running' | 'pausing' | 'paused' | 'resuming' | 'partial';
export type AgentDeliveryState = 'queued' | 'sending' | 'delivered' | 'read' | 'discarded' | 'invalidated';
export type AgentMemberStatus = 'idle' | 'working' | 'removed';
export type AgentLiveStatus = 'running' | 'idle' | 'absent';
export type AgentControlAction = 'message' | 'stop' | 'retry';
/** Only stable reason codes are retained; host prose is never rendered. */
export interface AgentControlReason {
    readonly code: string;
}
export interface AgentControlMember {
    readonly memberName: string;
    readonly memberId: string;
    readonly role?: string;
    readonly status: AgentMemberStatus;
    readonly stopping: boolean;
    readonly liveStatus: AgentLiveStatus;
    readonly currentTaskId?: string;
    readonly stop: {
        readonly eligible: boolean;
        readonly disabledReasons: readonly AgentControlReason[];
    };
    readonly retry: {
        readonly eligible: boolean;
        readonly disabledReasons: readonly AgentControlReason[];
        readonly eligibleTaskIds: readonly string[];
    };
}
export interface AgentControlTask {
    readonly taskId: string;
    readonly subject: string;
    readonly status: string;
    readonly assignee?: string;
    readonly dependencies: readonly string[];
}
export interface AgentControlMessage {
    readonly id: string;
    readonly from: string;
    readonly to: string;
    readonly content: string;
    readonly ts: number;
    readonly deliveryState: AgentDeliveryState;
}
/** Sanitized read-only view of GET /agent-controls. Receipts/attempt ids are dropped. */
export interface AgentControlSnapshot {
    readonly teamId: string;
    readonly teamName: string;
    readonly phase: 'staged' | 'running';
    readonly runtime: {
        readonly status: AgentRuntimeStatus;
        readonly revision: number;
        readonly epoch: number;
        readonly halted: boolean;
        readonly ownerRestarted: boolean;
    };
    readonly members: readonly AgentControlMember[];
    readonly tasks: readonly AgentControlTask[];
    readonly messages: readonly AgentControlMessage[];
    readonly totalMessages: number;
    readonly truncatedMessages: boolean;
}
export interface AgentMessageResult {
    readonly messageId: string;
    readonly delivered: boolean;
    readonly selectiveWake: boolean;
    readonly deliveryState: 'delivered' | 'queued';
    readonly replayed: boolean;
}
export interface AgentStopResult {
    readonly teamId: string;
    readonly memberName: string;
    readonly replayed: boolean;
    readonly cancelledTasks: readonly {
        readonly taskId: string;
        readonly subject: string;
        readonly previousStatus: string;
    }[];
    readonly cancelledCount: number;
    readonly discardedCount: number;
    readonly interrupted: boolean;
    readonly notified: boolean;
    readonly runtime: {
        readonly status: AgentRuntimeStatus;
        readonly revision: number;
        readonly epoch: number;
    };
}
export interface AgentRetriedTask {
    readonly taskId: string;
    readonly subject: string;
    readonly previousStatus: string;
    readonly status: string;
    readonly assignee: string;
    readonly previousAttempt: number;
    readonly attempt: number;
    readonly started: boolean;
}
export interface AgentRetryResult {
    readonly teamId: string;
    readonly memberName: string;
    readonly replayed: boolean;
    readonly retried: readonly AgentRetriedTask[];
    readonly skipped: number;
    readonly startedCount: number;
}
/** Safe, localizable failure. Never stores arbitrary host prose or stack data. */
export declare class AgentControlRequestError extends Error {
    readonly code: string;
    readonly status?: number;
    readonly cancelledCount?: number;
    constructor(code: string, status?: number, cancelledCount?: number);
}
/** Validate and minimize the read-only host snapshot. Unknown shapes are rejected. */
export declare function parseAgentControlSnapshot(value: unknown): AgentControlSnapshot | undefined;
/** Convert an HTTP error envelope to a safe local code; raw legacy prose is classified, never shown. */
export declare function agentControlErrorFromResponse(status: number, body: unknown): AgentControlRequestError;
export declare function asAgentControlError(error: unknown): AgentControlRequestError;
type FetchLike = typeof fetch;
export declare function fetchAgentControlSnapshot(input: {
    readonly sessionId: string;
    readonly teamId: string;
    readonly memberName: string;
    readonly messageLimit?: number;
    readonly fetchImpl?: FetchLike;
}): Promise<AgentControlSnapshot>;
export declare function postAgentMessage(input: {
    readonly sessionId: string;
    readonly teamId: string;
    readonly memberName: string;
    readonly content: string;
    readonly requestId: string;
    readonly fetchImpl?: FetchLike;
}): Promise<AgentMessageResult>;
export declare function postAgentStop(input: {
    readonly sessionId: string;
    readonly teamId: string;
    readonly memberName: string;
    readonly requestId: string;
    readonly fetchImpl?: FetchLike;
}): Promise<AgentStopResult>;
export declare function postAgentRetry(input: {
    readonly sessionId: string;
    readonly teamId: string;
    readonly memberName: string;
    readonly requestId: string;
    readonly fetchImpl?: FetchLike;
}): Promise<AgentRetryResult>;
/** New key per user intent. Retries of one ambiguous/transient intent must reuse the returned key. */
export declare function newAgentControlRequestId(action: AgentControlAction): string;
export interface AgentActionAvailability {
    readonly available: boolean;
    readonly reasons: readonly string[];
}
/** Direct messages are accepted while running/paused/partial/resuming; staged, halted or removed targets are gated. */
export declare function agentMessageAvailability(snapshot: AgentControlSnapshot | undefined, memberName: string, liveTeam: {
    readonly phase: 'staged' | 'running';
    readonly halted?: boolean;
}): AgentActionAvailability;
/** Uses the host's stop eligibility, still gating missing/removed targets and a staged or halted team defensively. */
export declare function agentStopAvailability(snapshot: AgentControlSnapshot | undefined, memberName: string): AgentActionAvailability;
/** Uses the host's member retry eligibility and eligible task ids verbatim. */
export declare function agentRetryAvailability(snapshot: AgentControlSnapshot | undefined, memberName: string): AgentActionAvailability & {
    readonly eligibleTaskCount: number;
};
/** Task statuses the host cancels for a stop: pending, claimed and in progress only. */
export declare function countMemberUnfinishedTasks(snapshot: AgentControlSnapshot, memberName: string): number;
export declare function agentMemberState(snapshot: AgentControlSnapshot | undefined, memberName: string): {
    readonly working: boolean;
    readonly present: boolean;
};
export declare function agentReasonLocaleKey(code: string): AgentTeamsLocaleKey;
export declare function agentDeliveryLocaleKey(state: AgentDeliveryState): AgentTeamsLocaleKey;
export declare function formatAgentControlReasons(t: AgentTeamsTranslate, codes: readonly string[]): string;
/** Pluralized English and Chinese confirmation copy for the selected member only. */
export declare function formatAgentStopDescription(t: AgentTeamsTranslate, counts: {
    readonly name: string;
    readonly tasks: number;
    readonly working: boolean;
}): string;
export declare function formatAgentMessageResult(t: AgentTeamsTranslate, result: AgentMessageResult, name: string): string;
export declare function formatAgentStopResult(t: AgentTeamsTranslate, result: AgentStopResult, name: string): string;
export declare function formatAgentRetryResult(t: AgentTeamsTranslate, result: AgentRetryResult, name: string): string;
/** Localized, secret-free failure copy. interrupt_failed reports durable partial effects honestly. */
export declare function formatAgentControlError(t: AgentTeamsTranslate, error: AgentControlRequestError): string;
/** Delivery state for the existing member message feed, if this page of messages includes it. */
export declare function snapshotDeliveryState(snapshot: AgentControlSnapshot | undefined, messageId: string): AgentDeliveryState | undefined;
export {};
