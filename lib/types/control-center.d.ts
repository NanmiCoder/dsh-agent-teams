import { type TeamMessage, type TeamState } from './types.ts';
export declare const CONTROL_CENTER_SCHEMA = "agent-teams-control-center";
export declare const CONTROL_CENTER_VERSION = 1;
export declare const CONTROL_CENTER_STORE_FILE = "control-center.json";
export declare const MAX_THREADS = 200;
export declare const MAX_THREAD_MESSAGES = 1000;
export declare const MAX_NOTIFICATIONS = 500;
export declare const MAX_CONTROL_CENTER_RECEIPTS = 200;
export declare class ControlCenterError extends Error {
    readonly status: number;
    readonly code: string;
    readonly details?: Record<string, unknown>;
    constructor(status: number, code: string, message: string, details?: Record<string, unknown>);
}
export type ControlCenterTargetKind = 'member' | 'task';
export interface ControlCenterTarget {
    readonly kind: ControlCenterTargetKind;
    readonly id: string;
}
export interface ThreadDelivery {
    readonly recipient: string;
    readonly mailboxMessageId: string;
    state: 'queued' | 'delivered';
    queuedAt: number;
    deliveredAt?: number;
}
export interface ControlThreadMessage {
    readonly id: string;
    readonly threadId: string;
    readonly rootId: string;
    readonly replyTo: string | null;
    readonly sequence: number;
    readonly from: string;
    readonly content: string;
    readonly createdAt: number;
    deliveries: ThreadDelivery[];
}
export interface ThreadReadState {
    lastReadSequence: number;
    lastReadAt?: number;
}
export interface ControlThread {
    readonly id: string;
    readonly rootId: string;
    readonly title: string;
    readonly createdBy: string;
    readonly participants: string[];
    readonly createdAt: number;
    updatedAt: number;
    revision: number;
    nextSequence: number;
    messages: ControlThreadMessage[];
    reads: Record<string, ThreadReadState>;
}
export interface InstructionRevision {
    readonly revision: number;
    readonly target: ControlCenterTarget;
    /** Value before this staged revision in the revision chain. */
    readonly previous: string | null;
    readonly next: string;
    readonly reason: string;
    readonly editedBy: string;
    readonly editedAt: number;
    status: 'pending' | 'applying' | 'applied' | 'rejected';
    appliedAt?: number;
    appliedEpoch?: number;
    appliedBy?: string;
    rejectionReason?: string;
    readonly requestId?: string;
}
export interface InstructionRecord {
    readonly target: ControlCenterTarget;
    revisions: InstructionRevision[];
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
    readAt?: number;
}
export type ControlCenterReceiptAction = 'thread_create' | 'thread_reply' | 'instruction_edit';
export interface ControlCenterReceipt {
    readonly requestId: string;
    readonly action: ControlCenterReceiptAction;
    readonly fingerprint: string;
    readonly createdAt: number;
    response: unknown;
}
export interface ControlCenterStore {
    readonly schema: typeof CONTROL_CENTER_SCHEMA;
    readonly version: typeof CONTROL_CENTER_VERSION;
    readonly teamId: string;
    revision: number;
    threads: Record<string, ControlThread>;
    threadOrder: string[];
    instructions: Record<string, InstructionRecord>;
    notifications: ControlNotification[];
    receipts: ControlCenterReceipt[];
    /** Durable outbox: accepted in the store, not yet known to be appended to mailboxes. */
    outbox?: Record<string, TeamMessage>;
}
export interface ControlCenterDeps {
    readonly now?: () => number;
    /** Age after which a member-reported error on an open task counts as stalled. */
    readonly stalledAfterMs?: number;
    /** Optional best-effort live delivery after the durable mailbox append. */
    readonly deliverMailbox?: (input: {
        readonly teamId: string;
        readonly recipient: string;
        readonly message: TeamMessage;
    }) => Promise<boolean>;
    readonly isMemberLive?: (teamId: string, memberName: string) => boolean | Promise<boolean>;
    readonly onAudit?: (event: {
        readonly action: string;
        readonly teamId: string;
        readonly actor: string;
        readonly metadata: Record<string, unknown>;
    }) => void;
}
/** Remove credentials from free text before it is stored or shown in a feed. */
export declare function redactControlText(value: string): string;
export declare class ControlCenter {
    readonly stateRoot: string;
    readonly teamId: string;
    private readonly deps;
    constructor(stateRoot: string, teamId: string, deps?: ControlCenterDeps);
    private now;
    private lock;
    private file;
    private load;
    private save;
    private requireTeam;
    private audit;
    private receipt;
    private recordReceipt;
    private assertActor;
    /** Create a thread and durably append one mailbox record per recipient. */
    createThread(input: {
        readonly actor: string;
        readonly participants: readonly string[];
        readonly title?: string;
        readonly content: string;
        readonly requestId?: string;
        readonly deliver?: boolean;
    }): Promise<Record<string, unknown>>;
    /** Append a reply to every other thread participant, preserving sequence order. */
    replyToThread(input: {
        readonly threadId: string;
        readonly actor: string;
        readonly content: string;
        readonly replyTo?: string;
        readonly requestId?: string;
        readonly deliver?: boolean;
    }): Promise<Record<string, unknown>>;
    private planDeliveries;
    private deliverPending;
    /** Deliver any queued durable records (for example after resume or restart). */
    flushDeliveries(): Promise<void>;
    private threadView;
    private unreadCount;
    private readThreadResult;
    /** Read threads (redacted, ordered oldest-first) with participant read state. */
    listThreads(input?: {
        readonly participant?: string;
        readonly id?: string;
    }): Promise<Record<string, unknown>>;
    /** Mark everything up to the thread head read for one participant. */
    markThreadRead(input: {
        readonly threadId: string;
        readonly reader: string;
        readonly upToSequence?: number;
    }): Promise<Record<string, unknown>>;
    /** Stage a new executionPrompt or task description; never touches a running or terminal target. */
    editInstruction(input: {
        readonly target: ControlCenterTarget;
        readonly instruction: string;
        readonly reason: string;
        readonly editedBy: string;
        readonly requestId?: string;
        readonly expectedTeamRevision?: number;
    }): Promise<Record<string, unknown>>;
    /**
     * Apply staged revisions to an in-memory team at the resume commit boundary.
     * The caller owns the team lock and must persist the team only after this
     * resolves. Terminal tasks and removed members are rejected, never rewritten.
     */
    applyPendingInstructions(team: TeamState, input: {
        readonly epoch: number;
        readonly by: string;
        readonly atMs?: number;
    }): Promise<Record<string, unknown>[]>;
    /** Finalize durable instruction receipts after the resuming team snapshot committed. */
    finalizePendingInstructions(input: {
        readonly epoch: number;
        readonly by: string;
    }): Promise<Record<string, unknown>[]>;
    /** Instruction history, optionally for one target. */
    listInstructions(input?: {
        readonly target?: ControlCenterTarget;
    }): Promise<Record<string, unknown>>;
    /** Derive deduplicated notifications from durable team state; never copies raw errors or secrets. */
    syncNotifications(input?: {
        readonly stalledAfterMs?: number;
    }): Promise<Record<string, unknown>>;
    listNotifications(input?: {
        readonly type?: ControlNotificationType;
        readonly unreadOnly?: boolean;
    }): Promise<Record<string, unknown>>;
    markNotificationsRead(input: {
        readonly ids?: readonly string[];
        readonly all?: boolean;
    }): Promise<Record<string, unknown>>;
    /** Read-only aggregate for authenticated routes and tool callers. */
    snapshot(): Promise<Record<string, unknown>>;
}
