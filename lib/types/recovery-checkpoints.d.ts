import type { TeamState } from './types.ts';
export declare const RECOVERY_CHECKPOINT_SCHEMA = "agent-teams-recovery-checkpoint";
export declare const RECOVERY_CHECKPOINT_VERSION = 1;
export declare const RECOVERY_CHECKPOINT_FILE = "recovery-checkpoint.json";
export declare const RECOVERY_MAILBOX_LEASE_MS = 60000;
export declare const RECOVERY_CHECKPOINTS_KEPT = 2;
export type RecoveryCheckpointStatus = 'valid' | 'missing' | 'stale' | 'quarantined';
export interface RecoveryTaskProjection {
    taskId: string;
    status: string;
    assignee?: string;
    dependencies: string[];
    attempt: number;
    attemptId?: string;
    handoffId?: string;
    retrying: boolean;
    reassigning: boolean;
    retryCount?: number;
    retryAfter?: number;
    reviewedTaskId?: string;
    sourceTaskId?: string;
}
export interface RecoveryFrontier {
    /** All durable tasks with scheduling metadata only (no subjects, prompts, outputs, evidence or findings). */
    tasks: RecoveryTaskProjection[];
    readyTaskIds: string[];
    openAttemptTaskIds: string[];
    completedTaskIds: string[];
    cancelledTaskIds: string[];
}
export interface RecoveryMemberProjection {
    name: string;
    status: string;
    sessionId: string;
    continuationHandle: string | null;
    hasRuntimeSetup: boolean;
    stopping: boolean;
}
export interface RecoveryMailboxEntry {
    messageId: string;
    mailbox: string;
    to: string;
    state: 'queued' | 'claimed' | 'delivered' | 'read' | 'discarded';
    taskId?: string;
    attemptId?: string;
    sourceTaskId?: string;
    sourceAttemptId?: string;
    sourceTaskStatus?: string;
    /** Epoch ms after which a claimed lease is pending again. */
    leaseUntil?: number;
}
export interface RecoveryProjection {
    frontier: RecoveryFrontier;
    members: RecoveryMemberProjection[];
    mailboxLedger: RecoveryMailboxEntry[];
    lastConsumedHostEventCursor: TeamState['lastHostEventCursor'] | null;
}
export interface TeamRecoveryCheckpoint extends RecoveryProjection {
    schema: typeof RECOVERY_CHECKPOINT_SCHEMA;
    version: typeof RECOVERY_CHECKPOINT_VERSION;
    teamId: string;
    generation: number;
    createdAt: number;
    /** SHA-256 of the canonical projection (all fields except these envelope metadata fields). */
    projectionDigest: string;
}
export interface RecoveryCheckpointEnvelope {
    version: typeof RECOVERY_CHECKPOINT_VERSION;
    algorithm: 'sha256';
    checksum: string;
    checkpoint: TeamRecoveryCheckpoint;
}
export interface RecoveryInspection {
    status: RecoveryCheckpointStatus;
    path: string;
    checkpoint?: TeamRecoveryCheckpoint;
    quarantinePath?: string;
    reason?: string;
}
/** Deterministic JSON with recursively sorted object keys. */
export declare function canonicalCheckpointJson(value: unknown): string;
export declare function checkpointSha256(value: unknown): string;
/** Only delivery metadata is read; content is deliberately discarded here. */
export declare function readRecoveryMailboxLedger(stateRoot: string, teamId: string): Promise<RecoveryMailboxEntry[]>;
export declare function projectRecoveryTeam(team: TeamState, mailboxLedger: RecoveryMailboxEntry[]): RecoveryProjection;
export declare function checkpointPath(stateRoot: string, teamId: string): string;
/** Parse and verify checksum without touching a single byte on disk. */
export declare function parseRecoveryEnvelope(raw: string): {
    ok: true;
    envelope: RecoveryCheckpointEnvelope;
    checkpoint: TeamRecoveryCheckpoint;
} | {
    ok: false;
    reason: string;
};
/** Read-only shape check (no quarantine). Used by tests and diagnostics. */
export declare function readRecoveryCheckpoint(stateRoot: string, teamId: string): Promise<RecoveryInspection>;
/**
 * Seal and atomically persist a fresh checkpoint after team.json has committed.
 * Mailbox content and all prompts/results/secrets are projected away.
 */
export declare function persistRecoveryCheckpoint(stateRoot: string, team: TeamState): Promise<RecoveryInspection>;
/**
 * Validate, quarantine if needed, and return a checkpoint consistent with the
 * authoritative current team. Legacy/missing/stale metadata is synthesized from
 * team.json; only the sidecar is ever written or quarantined here.
 */
export declare function reconcileRecoveryCheckpoint(stateRoot: string, team: TeamState): Promise<RecoveryInspection>;
export declare function recoveryFileExists(path: string): Promise<boolean>;
