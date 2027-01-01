import { IntegrationQueue, type IntegrationQueueItem, type IntegrationQueueOptions, type IntegrationApproval } from './integration-queue.js';
export declare const PROJECT_ROLLUP_VERSION = 1;
export type ProjectRollupErrorCode = 'ROLLUP_INVALID_REQUEST' | 'ROLLUP_NOT_INITIALIZED' | 'ROLLUP_STATE_CORRUPT';
export declare class ProjectRollupError extends Error {
    readonly code: ProjectRollupErrorCode;
    constructor(code: ProjectRollupErrorCode, message: string);
}
export interface ProjectRollupOptions extends IntegrationQueueOptions {
    readonly stateRoot: string;
    readonly integrationStateDir?: string;
    readonly worktreesRoot?: string;
}
export interface RollupRegistration {
    readonly worktreeId: string;
    readonly teamId: string;
    readonly memberId: string;
    readonly taskId?: string;
    readonly title: string;
    readonly branch: string;
    readonly path: string;
    readonly itemId?: string;
    readonly sequence?: number;
    readonly registeredAt: string;
}
export interface RollupApprovalInput {
    readonly approver: string;
    readonly approvalId?: string;
    readonly expectedRevision?: number;
    readonly ttlMs?: number;
    readonly note?: string;
}
export interface RollupEntry {
    readonly sequence: number;
    readonly itemId: string;
    readonly teamId: string;
    readonly memberId: string;
    readonly taskId?: string;
    readonly title: string;
    readonly worktreeId: string;
    readonly status: IntegrationQueueItem['status'];
    readonly revision: number;
    readonly headCommit: string;
    readonly integratedCommit?: string;
    readonly reason?: string;
    readonly details?: string;
}
export interface ProjectRollupReport {
    readonly targetBranch: string;
    readonly startedAt: string;
    readonly finishedAt: string;
    readonly entries: readonly RollupEntry[];
    readonly integratedItemIds: readonly string[];
    readonly blocked?: {
        readonly itemId: string;
        readonly teamId: string;
        readonly status: string;
        readonly reason: string;
        readonly details?: string;
    };
    readonly complete: boolean;
}
export interface ProjectRollupState {
    readonly version: 1;
    readonly registrations: Readonly<Record<string, {
        readonly teamId: string;
        readonly memberId: string;
        readonly title: string;
        readonly taskId?: string;
        readonly registeredAt: string;
    }>>;
}
export declare const PROJECT_ROLLUP_LIMITATIONS: readonly string[];
export declare class ProjectRollup {
    readonly stateRoot: string;
    readonly queue: IntegrationQueue;
    readonly targetBranch: string;
    private readonly registryFile;
    private initialized;
    private registrations;
    constructor(options: ProjectRollupOptions);
    private loadRegistry;
    private saveRegistry;
    initialize(): Promise<void>;
    private assertInitialized;
    /** Provision an isolated worktree for a team. This does not enqueue or integrate anything. */
    registerWorktree(input: {
        memberId: string;
        teamId?: string;
        title: string;
        taskId?: string;
        name?: string;
        base?: string;
        now?: number;
    }): Promise<RollupRegistration>;
    /** Enqueue one registered worktree after its team committed a clean contribution. No proof, approval or integration is performed here. */
    submitWorktree(worktreeId: string, input?: {
        title?: string;
        taskId?: string;
    }): Promise<RollupRegistration>;
    private identify;
    listRegistrations(): Promise<readonly RollupRegistration[]>;
    private entry;
    /** Observe ordered queue state without preparing proofs or changing approvals. */
    orderedEntries(): Promise<readonly RollupEntry[]>;
    /** Refresh one queued item after its team committed clean checkpoint(s) in the registered worktree. */
    refreshItem(itemId: string): Promise<RollupEntry>;
    /** Explicit owner approval for one proven item, delegated to IntegrationQueue.approve. */
    approveItem(itemId: string, input: RollupApprovalInput): Promise<IntegrationApproval>;
    /**
     * Advance the ordered roll-up. approvals maps itemId to explicit host approval.
     * Unapproved ready items block the roll-up without being approved implicitly.
     */
    rollUp(input?: {
        readonly approvals?: Readonly<Record<string, RollupApprovalInput>>;
        readonly continueOnBlocked?: boolean;
        readonly now?: number;
    }): Promise<ProjectRollupReport>;
    private entrySync;
}
