/**
 * Typed HTTP and validation layer for the AgentTeams control center.
 *
 * Pure fetch helpers only: no React, DOM globals or module-level state. Every
 * mutation returns what the server acknowledged; nothing here fabricates a
 * successful receipt or an optimistic thread.
 */
import type { ActivityTeam } from './activity-monitor.ts';
export declare const CONTROL_CENTER_BASE = "/plugins/dsh-agent-teams/control-center";
export declare const CONTROL_RUNTIME_BASE = "/plugins/dsh-agent-teams";
export declare const CONTROL_LIMITS: Readonly<{
    content: 16000;
    title: 160;
    instruction: 20000;
    reason: 500;
}>;
export interface ControlScope {
    readonly sessionId: string;
    readonly teamId: string;
}
export type DeliveryState = 'queued' | 'delivered';
export interface ControlDelivery {
    readonly recipient: string;
    readonly mailboxMessageId: string;
    readonly state: DeliveryState;
    readonly queuedAt: number;
    readonly deliveredAt?: number;
}
export interface ControlMessage {
    readonly id: string;
    readonly threadId: string;
    readonly rootId: string;
    readonly replyTo: string | null;
    readonly sequence: number;
    readonly from: string;
    readonly content: string;
    readonly createdAt: number;
    readonly deliveries: readonly ControlDelivery[];
}
export interface ControlReadCursor {
    readonly lastReadSequence: number;
    readonly lastReadAt?: number;
}
export interface ControlThread {
    readonly id: string;
    readonly rootId: string;
    readonly title: string;
    readonly createdBy: string;
    readonly participants: readonly string[];
    readonly createdAt: number;
    readonly updatedAt: number;
    readonly revision: number;
    readonly nextSequence: number;
    readonly messages: readonly ControlMessage[];
    readonly reads: Readonly<Record<string, ControlReadCursor>>;
    readonly unread: Readonly<Record<string, number>>;
}
export type ControlTargetKind = 'member' | 'task';
export interface ControlTarget {
    readonly kind: ControlTargetKind;
    readonly id: string;
}
export type InstructionStatus = 'pending' | 'applying' | 'applied' | 'rejected';
export interface InstructionRevision {
    readonly revision: number;
    readonly target: ControlTarget;
    readonly previous: string | null;
    readonly next: string;
    readonly reason: string;
    readonly editedBy: string;
    readonly editedAt: number;
    readonly status: InstructionStatus;
    readonly appliedAt?: number;
    readonly appliedEpoch?: number;
    readonly appliedBy?: string;
    readonly rejectionReason?: string;
    readonly requestId?: string;
}
export interface InstructionHistory {
    readonly target: ControlTarget;
    readonly revisions: readonly InstructionRevision[];
}
export type ControlNotificationType = 'task_completed' | 'member_stalled' | 'approval_required';
export interface ControlNotification {
    readonly id: string;
    readonly type: ControlNotificationType;
    readonly entityId: string;
    readonly title: string;
    readonly summary: string;
    readonly createdAt: number;
    readonly dedupKey: string;
    readonly readAt?: number;
}
export interface ControlSnapshot {
    readonly revision: number;
    readonly threads: readonly ControlThread[];
    readonly unreadByParticipant: Readonly<Record<string, Readonly<Record<string, number>>>>;
    readonly instructions: readonly InstructionHistory[];
    readonly notifications: readonly ControlNotification[];
    readonly unreadNotifications: number;
}
export interface ThreadReceipt {
    readonly thread: ControlThread;
    /** The server's durable acceptance marker. False means no wake was confirmed. */
    readonly delivered: boolean;
    readonly replayed: boolean;
    readonly requestId?: string;
}
export interface EditInstructionReceipt {
    readonly target: ControlTarget;
    readonly revision: InstructionRevision;
    readonly teamRuntimeRevision: number;
    readonly applied: boolean;
    readonly requestId?: string;
    readonly replayed?: boolean;
}
export interface NotificationReadReceipt {
    readonly marked: number;
    readonly unread: number;
}
export interface RuntimeControlReceipt {
    readonly status?: string;
    readonly raw: Readonly<Record<string, unknown>>;
}
export interface ControlLiveData {
    readonly center: ControlSnapshot;
    readonly team: ActivityTeam;
}
export type ControlErrorCode = string;
/** A normalized error from a control-center route or the transport. */
export declare class ControlCenterRequestError extends Error {
    readonly code: ControlErrorCode;
    readonly status: number | null;
    readonly details: Readonly<Record<string, unknown>>;
    readonly revision: number | null;
    constructor(code: ControlErrorCode, options?: {
        status?: number | null;
        details?: Readonly<Record<string, unknown>>;
        revision?: number | null;
        cause?: unknown;
    });
}
type JsonRecord = Record<string, unknown>;
export declare function parseControlThread(value: unknown): ControlThread;
export declare function parseInstructionRevision(value: unknown, label?: string): InstructionRevision;
export declare function parseControlSnapshot(value: unknown): ControlSnapshot;
export declare function isValidRequestId(value: string): boolean;
export declare function makeRequestId(prefix?: string): string;
export declare function validateThreadDraft(draft: {
    participants: readonly string[];
    content: string;
    title?: string;
}): string | null;
export declare function validateReplyDraft(content: string): string | null;
export declare function validateInstructionDraft(draft: {
    instruction: string;
    reason: string;
}): string | null;
export declare function normalizeParticipants(values: readonly string[]): string[];
/** Remember the request id for one semantic payload; change the payload ⇒ new intent. */
export interface IntentTracker {
    for(kind: string, payload: string): string;
    settle(kind: string): void;
    peek(kind: string): string | null;
}
export declare function createIntentTracker(generator?: () => string): IntentTracker;
/** Shared normalized JSON request helper; fallback-policy routes use the same error envelope. */
export declare function requestJson(fetchImpl: typeof fetch, url: string, init?: RequestInit): Promise<JsonRecord>;
type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export declare function fetchControlSnapshot(scope: ControlScope, fetchImpl?: FetchLike, signal?: AbortSignal): Promise<ControlSnapshot>;
/** Extract the live team for this scope from the existing /state response. */
export declare function teamFromState(payload: unknown, teamId: string): ActivityTeam;
export declare function fetchTeamState(scope: ControlScope, fetchImpl?: FetchLike, signal?: AbortSignal): Promise<ActivityTeam>;
export declare function fetchControlLive(scope: ControlScope, fetchImpl?: FetchLike, signal?: AbortSignal): Promise<ControlLiveData>;
export declare function createThread(scope: ControlScope, input: {
    participants: readonly string[];
    content: string;
    title?: string;
    requestId?: string;
}, fetchImpl?: FetchLike): Promise<ThreadReceipt>;
export declare function replyToThread(scope: ControlScope, input: {
    threadId: string;
    content: string;
    replyTo?: string;
    requestId?: string;
}, fetchImpl?: FetchLike): Promise<ThreadReceipt>;
export declare function markThreadRead(scope: ControlScope, threadId: string, upToSequence?: number, fetchImpl?: FetchLike): Promise<ControlThread>;
export declare function editInstruction(scope: ControlScope, input: {
    target: ControlTarget;
    instruction: string;
    reason: string;
    expectedTeamRevision?: number;
    requestId?: string;
}, fetchImpl?: FetchLike): Promise<EditInstructionReceipt>;
export declare function markNotificationsRead(scope: ControlScope, input: {
    all: true;
} | {
    ids: readonly string[];
}, fetchImpl?: FetchLike): Promise<NotificationReadReceipt>;
export declare function pauseTeam(scope: ControlScope, expectedRevision: number, fetchImpl?: FetchLike): Promise<RuntimeControlReceipt>;
export declare function resumeTeam(scope: ControlScope, expectedRevision: number, requestId: string, reason?: string, fetchImpl?: FetchLike): Promise<RuntimeControlReceipt>;
/** Map an error to the key suffix used by the localized control.error.* strings. */
export declare function controlErrorKey(error: unknown): string;
/** Extract a conflict's current revision from details or the envelope for a precise retry message. */
export declare function conflictRevision(error: unknown): number | null;
export declare function errorDetailsLabel(error: unknown): string | null;
export {};
