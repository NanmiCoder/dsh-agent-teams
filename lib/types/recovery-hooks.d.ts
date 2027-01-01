import type { Context } from '@deepseek-ai/cordis';
import { classifySideEffect, SIDE_EFFECT_JOURNAL_VERSION, SIDE_EFFECT_RECOVERY_BOUNDARY, type SideEffectClassification, type SideEffectFileOperation, type SideEffectReceipt } from './side-effect-journal.ts';
/** Directory (under the team state directory) holding the file pre-image journal. */
export declare const RECOVERY_JOURNAL_DIR = "side-effects";
/** Per-worktree journals live below the primary team's recovery directory, never inside a checkout. */
export declare const RECOVERY_WORKTREE_NAMESPACE = "worktrees";
/** Exact confirmation phrase required by the rollback API. Never defaulted server-side. */
export declare const RECOVERY_ROLLBACK_CONFIRMATION = "ROLLBACK_FILE_EFFECTS";
/** Surfaces whose effects this runtime actually observes and can journal. */
export declare const RECOVERY_MANAGED_TOOL_NAMES: readonly ["write", "edit", "apply_patch"];
export declare const RECOVERY_SNAPSHOT_SCHEMA = "agent-teams-recovery-snapshot";
export declare const RECOVERY_ROLLBACK_SCHEMA = "agent-teams-recovery-rollback-result";
export declare const RECOVERY_GIT_BOUNDARIES_FILE = "git-boundaries.json";
export declare const RECOVERY_GIT_BOUNDARIES_SCHEMA = "agent-teams-recovery-git-boundaries";
export declare const RECOVERY_GIT_BOUNDARIES_VERSION = 1;
export declare class RecoveryIntegrationError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export interface RecoveryRuntimeConfig {
    readonly stateDir: string;
    readonly maxRetainedBlobs?: number;
    readonly maxBlobBytes?: number;
    readonly maxPending?: number;
    /** Absolute metadata directory passed to the worktree engine as worktrees.stateDir. Omitted means <gitCommonDir>/agent-teams. */
    readonly worktreeStateDir?: string;
}
interface RecoveryContextLike {
    readonly logger: {
        warn(message: string): void;
    };
    on(event: string, listener: (...args: any[]) => any): unknown;
}
interface PlannedTarget {
    readonly operation: SideEffectFileOperation;
    readonly target: string;
}
/** Summary of a durable team recovery checkpoint. Never includes prompts, outputs or findings. */
export interface RecoveryCheckpointSummary {
    readonly status: 'valid' | 'missing' | 'stale' | 'quarantined' | 'unavailable';
    readonly reason?: string;
    readonly generation?: number;
    readonly createdAt?: number;
    readonly taskCount?: number;
    readonly readyTaskCount?: number;
    readonly openAttemptTaskCount?: number;
    readonly completedTaskCount?: number;
    readonly cancelledTaskCount?: number;
    readonly memberCount?: number;
    readonly mailboxEntryCount?: number;
    /** This API never mutates team state: no task is reopened and no attempt is resumed from a checkpoint. */
    readonly teamStateMutated: false;
}
export interface RecoveryReceiptView extends Omit<SideEffectReceipt, 'intentDigest'> {
    /** Whether a successful explicit rollback call currently exists for this receipt state. */
    readonly restoreAvailable: boolean;
    /** True when rollback must be called with force because the post-image baseline is absent. */
    readonly requiresForce: boolean;
}
export interface RecoverySnapshot {
    readonly schema: typeof RECOVERY_SNAPSHOT_SCHEMA;
    readonly version: typeof SIDE_EFFECT_JOURNAL_VERSION;
    readonly generatedAt: number;
    readonly teamId: string;
    /** Exact journal namespace this snapshot read. A worktree snapshot never includes primary or sibling-worktree receipts. */
    readonly scope: RecoveryScope;
    readonly journal: {
        readonly status: 'empty' | 'valid' | 'corrupt';
        readonly generation: number;
        readonly revisionDigest: string | null;
        readonly receiptCount: number;
        readonly pendingReceiptIds: readonly string[];
        readonly reason?: string;
    };
    readonly receipts: readonly RecoveryReceiptView[];
    /** Pending receipts whose effect outcome is unconfirmed until the post-execute hook settles them. */
    readonly unconfirmedReceiptIds: readonly string[];
    readonly checkpoint: RecoveryCheckpointSummary;
    /** Durable observations of successful worktree checkpoint calls, newest last. Never part of the file-effect journal. */
    readonly gitCheckpoints: RecoveryGitCheckpointSummary;
    readonly classifications: readonly SideEffectClassification[];
    readonly boundary: typeof SIDE_EFFECT_RECOVERY_BOUNDARY;
    readonly managedTools: readonly string[];
    readonly hooksInstalled: boolean;
    readonly note: string;
}
export interface RecoveryGitCheckpointBoundary {
    readonly worktreeId: string;
    readonly commit: string;
    readonly committed: boolean;
    readonly recordedAt: number;
}
export interface RecoveryGitCheckpointInput {
    readonly workspace: string;
    readonly teamId: string;
    readonly worktreeId: string;
    readonly commit: string;
    readonly committed: boolean;
    readonly recordedAt?: number;
}
export interface RecoveryGitCheckpointSummary {
    readonly status: 'empty' | 'valid' | 'unavailable';
    readonly reason?: string;
    readonly entries: readonly RecoveryGitCheckpointBoundary[];
}
export interface RecoveryRollbackItem {
    readonly receiptId: string;
    readonly status: 'restored' | 'already_at_pre_image' | 'already_rolled_back' | 'refused';
    readonly changed: boolean;
    readonly receipt?: SideEffectReceipt;
    readonly code?: string;
    readonly message?: string;
}
export interface RecoveryRollbackResult {
    readonly schema: typeof RECOVERY_ROLLBACK_SCHEMA;
    readonly version: typeof SIDE_EFFECT_JOURNAL_VERSION;
    readonly generatedAt: number;
    readonly ok: boolean;
    readonly scope: RecoveryScope;
    /** 'completed' when every requested receipt is at its recorded pre-image; 'not_found' or 'refused' otherwise. */
    readonly status: 'completed' | 'not_found' | 'refused';
    readonly code?: string;
    readonly error?: string;
    readonly force: boolean;
    readonly results: readonly RecoveryRollbackItem[];
    readonly boundary: typeof SIDE_EFFECT_RECOVERY_BOUNDARY;
}
export interface RecoveryScope {
    readonly kind: 'primary' | 'worktree';
    /** Durable worktree id for a worktree scope; null for the primary checkout. */
    readonly worktreeId: string | null;
    /** Canonical file-tree root against which this journal's root-relative pre-images are resolved. */
    readonly root: string;
}
/**
 * Extract the file mutations a managed tool call plans to perform. Only the
 * host's built-in write/edit/apply_patch argument shapes are understood; an
 * unrecognized shape is refused (never silently treated as journaled).
 */
export declare function planManagedFileMutations(toolName: string, args: unknown, workspaceRoot?: string): PlannedTarget[];
/**
 * Runtime integration for explicit file pre-image journaling.
 *
 * It hooks only the host's managed `write`, `edit` and `apply_patch` tools for
 * agents that are current participants of a team. Before such a call executes,
 * the target's current bytes are durably journaled as a pending receipt. After
 * the call, a non-error result commits the receipt and any error/missing result
 * marks it `unknown` (never silently restored). Shell, network and MCP effects
 * are not observed and cannot be restored by this runtime.
 */
export declare class RecoveryRuntime {
    private readonly ctx;
    readonly stateDir: string;
    readonly maxRetainedBlobs?: number;
    readonly maxBlobBytes?: number;
    readonly maxPending: number;
    /** Resolved worktree metadata root supplied by the worktree engine; undefined selects <gitCommonDir>/agent-teams. */
    readonly worktreeStateDir?: string;
    hooksInstalled: boolean;
    private readonly journals;
    private readonly pending;
    private readonly gitBoundaryWrites;
    private closed;
    constructor(ctx: RecoveryContextLike, config: RecoveryRuntimeConfig);
    private warn;
    /** Locate the primary checkout's Git top level and common directory without running Git or trusting a model-supplied path. */
    private gitLayout;
    private worktreeRecordsContext;
    private readRecoveryWorktreeRecord;
    private listRecoveryWorktreeRecords;
    /** Validate that a durable, ready engine record still owns the exact repository/checkout boundary we are about to use. */
    private verifyRecoveryWorktreeRecord;
    /** A member with a ready bound worktree must not silently write through the primary checkout instead. */
    private assertPrimaryNotSubstituted;
    /** Register tools/pre-execute and tools/post-execute hooks. Never throws for a missing hook. */
    install(): void;
    private resolveParticipant;
    private openJournal;
    private getJournal;
    private refreshJournal;
    private markUnknownWithRefresh;
    private prepareMutation;
    private settlePending;
    private checkpointSummary;
    private receiptView;
    private readGitBoundaryEntries;
    /**
     * Record an observation of a successful worktree checkpoint. This is a
     * durable audit annotation beside the journal, not a rollback instruction:
     * file rollback never rewrites Git history or moves a branch.
     */
    recordGitCheckpointBoundary(input: RecoveryGitCheckpointInput): Promise<RecoveryGitCheckpointBoundary>;
    private gitBoundarySummary;
    private recoveryScopeView;
    /** Resolve one exact journal namespace. A worktree scope must be a durable ready record owned by this team in this repository. */
    private resolveRecoveryScope;
    /** Read-only snapshot of file-effect receipts, the recovery checkpoint summary and the explicit non-reversible boundary. */
    recoverySnapshot(input: {
        stateRoot: string;
        workspace: string;
        teamId: string;
        worktreeId?: string;
    }): Promise<RecoverySnapshot>;
    /**
     * Explicit rollback of committed/unknown receipts. Never called implicitly.
     * Requires force to overwrite a target whose post-image baseline is unknown.
     */
    rollback(input: {
        stateRoot: string;
        workspace: string;
        teamId: string;
        receiptIds: readonly string[];
        force?: boolean;
        worktreeId?: string;
    }): Promise<RecoveryRollbackResult>;
    /** Close journals after marking any still-pending in-process receipts unknown. Never restores implicitly. */
    close(): Promise<void>;
}
/** Create the recovery runtime and install its hooks. Hook installation never throws. */
export declare function installRecoveryRuntime(ctx: Context, config: RecoveryRuntimeConfig): RecoveryRuntime;
export { classifySideEffect };
