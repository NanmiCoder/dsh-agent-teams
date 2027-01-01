/**
 * AgentTeams v0.4.0 ordered Git integration queue (pure Node module).
 *
 * Builds on GitWorktreeEngine: agents checkpoint in isolated worktrees, then
 * submit their clean, committed branch to this durable FIFO queue. Proof runs
 * a real rebase on a temporary branch/worktree and executes configured checks;
 * the primary checkout is never touched by proof. A human/coordinator explicit
 * approval is bound to the exact base/head/revision/target/proof. Integration
 * is the only method that fast-forwards the checked-out target branch, and it
 * refuses stale approvals or a dirty/diverged primary. PR drafts are local data
 * only: this module never invokes a network client or creates a remote PR.
 */
import { GitWorktreeEngine, type GitWorktreeEngineConfig, type RepositoryLockOptions } from './worktree-isolation.ts';
export declare const INTEGRATION_QUEUE_VERSION: 1;
export declare const DEFAULT_INTEGRATION_CHECK_OUTPUT_CHARS = 4000;
export type IntegrationQueueItemStatus = 'queued' | 'proof_ready' | 'conflicted' | 'checks_failed' | 'nothing_to_integrate' | 'approved' | 'stale' | 'integration_failed' | 'integrated' | 'withdrawn';
export type IntegrationProofStatus = 'clean' | 'conflict' | 'checks_failed';
export type IntegrationCheckStatus = 'passed' | 'failed';
export declare class IntegrationQueueError extends Error {
    readonly code: string;
    readonly itemId?: string;
    readonly details?: Readonly<Record<string, unknown>>;
    constructor(code: string, message: string, fields?: {
        itemId?: string;
        details?: Readonly<Record<string, unknown>>;
        cause?: unknown;
    });
}
export interface IntegrationCheckDefinition {
    /** Display name, single line. */
    readonly name: string;
    /** Executable, run without a shell in the proof worktree. */
    readonly command: string;
    readonly args?: readonly string[];
    readonly timeoutMs?: number;
}
export interface IntegrationCheckResult {
    readonly name: string;
    readonly command: string;
    readonly args: readonly string[];
    readonly status: IntegrationCheckStatus;
    readonly exitCode: number | null;
    readonly durationMs: number;
    /** Bounded tail of check stdout/stderr. Never included in PR draft markdown. */
    readonly output: string;
    readonly outputTruncated: boolean;
}
export interface ChangedFileEntry {
    readonly status: string;
    readonly path: string;
}
export interface IntegrationProof {
    readonly status: IntegrationProofStatus;
    readonly targetBranch: string;
    readonly targetCommit: string;
    readonly reviewedHead: string;
    readonly baseCommit: string;
    readonly revision: number;
    readonly diffDigest: string;
    readonly candidateCommit?: string;
    readonly candidateTree?: string;
    readonly candidateParent?: string;
    readonly strategy?: 'rebased' | 'up_to_date';
    readonly conflicts: readonly string[];
    readonly checks: readonly IntegrationCheckResult[];
    readonly preparedAt: string;
    readonly durationMs: number;
}
export interface IntegrationApproval {
    readonly approvalId: string;
    readonly itemId: string;
    readonly approver: string;
    readonly approvedAt: string;
    readonly expiresAt?: string;
    readonly note?: string;
    readonly revision: number;
    readonly baseCommit: string;
    readonly headCommit: string;
    readonly targetBranch: string;
    readonly targetCommit: string;
    readonly diffDigest: string;
    readonly candidateCommit: string;
    readonly candidateTree: string;
    readonly consumedAt?: string;
}
export interface IntegrationRecord {
    readonly approvalId: string;
    readonly integratedAt: string;
    readonly targetBranch: string;
    readonly targetRef: string;
    readonly previousTargetCommit: string;
    readonly newTargetCommit: string;
    readonly reviewedHead: string;
    readonly candidateTree: string;
    readonly strategy: 'fast_forward_rebased' | 'fast_forward_up_to_date';
}
export interface IntegrationQueueItem {
    readonly version: 1;
    readonly id: string;
    readonly sequence: number;
    /** Logical owner: the engine worktree's memberId. */
    readonly agentId: string;
    readonly worktreeId: string;
    readonly worktreeBranch: string;
    readonly taskId?: string;
    readonly title: string;
    readonly baseCommit: string;
    readonly headCommit: string;
    /** Incremented on every refresh; approvals bind this exact integer. */
    readonly revision: number;
    readonly diffDigest: string;
    readonly changedFiles: readonly ChangedFileEntry[];
    readonly status: IntegrationQueueItemStatus;
    readonly proof?: IntegrationProof;
    readonly approval?: IntegrationApproval;
    readonly integration?: IntegrationRecord;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly integratedAt?: string;
    readonly withdrawnAt?: string;
    readonly lastError?: string;
}
export interface PrimaryUpdateContext {
    readonly itemId: string;
    readonly targetBranch: string;
    readonly targetRef: string;
    readonly previousHead: string;
    readonly candidateCommit: string;
}
/** Trusted lifecycle seams for failure/rollback tests and embedders. They are never approvals. */
export interface IntegrationFaultHooks {
    readonly beforePrimaryUpdate?: (context: PrimaryUpdateContext) => void | Promise<void>;
    readonly afterPrimaryUpdate?: (context: PrimaryUpdateContext) => void | Promise<void>;
}
export interface IntegrationQueueOptions extends GitWorktreeEngineConfig {
    /** Existing local branch that integration fast-forwards. Default: 'main'. */
    readonly targetBranch?: string;
    /** Commands executed sequentially inside the proof worktree before approval is possible. */
    readonly checks?: readonly IntegrationCheckDefinition[];
    /** Lock policy for queue metadata; separate from <stateDir>/repository.lock. */
    readonly queueLock?: RepositoryLockOptions;
    readonly maxCheckOutputChars?: number;
    readonly faultHooks?: IntegrationFaultHooks;
}
export interface EnqueueIntegrationRequest {
    readonly worktreeId: string;
    readonly title: string;
    readonly taskId?: string;
}
export interface ApproveIntegrationRequest {
    readonly approver: string;
    readonly expectedRevision?: number;
    readonly expectedHead?: string;
    readonly expectedBase?: string;
    readonly expectedTargetCommit?: string;
    readonly ttlMs?: number;
    readonly note?: string;
}
export interface IntegrateApprovedRequest {
    readonly approvalId: string;
}
export interface AgentDiff {
    readonly itemId: string;
    readonly agentId: string;
    readonly baseCommit: string;
    readonly headCommit: string;
    readonly revision: number;
    readonly diff: string;
    readonly digest: string;
    readonly files: readonly ChangedFileEntry[];
}
export interface PullRequestDraft {
    readonly title: string;
    readonly body: string;
    readonly baseBranch: string;
    readonly headBranch: string;
    readonly itemId: string;
    readonly agentId: string;
    readonly revision: number;
    readonly baseCommit: string;
    readonly headCommit: string;
    readonly diffDigest: string;
    readonly taskIds: readonly string[];
    readonly taskLinks: readonly {
        readonly taskId: string;
        readonly url: string;
    }[];
    readonly testSummary: {
        readonly status: 'passed' | 'failed' | 'not_run';
        readonly checks: readonly {
            readonly name: string;
            readonly status: IntegrationCheckStatus;
            readonly exitCode: number | null;
            readonly durationMs: number;
        }[];
    };
    readonly files: readonly ChangedFileEntry[];
    readonly generatedAt: string;
    readonly networkCreated: false;
}
export interface ProcessQueueEntry {
    readonly itemId: string;
    readonly action: 'proof' | 'integrate' | 'blocked';
    readonly status: IntegrationQueueItemStatus;
    readonly code?: string;
}
export interface ProcessQueueReport {
    readonly status: 'complete' | 'blocked';
    readonly entries: readonly ProcessQueueEntry[];
    readonly pendingItemId?: string;
    readonly pendingStatus?: IntegrationQueueItemStatus;
    readonly reason?: string;
}
export declare class IntegrationQueue {
    /** The underlying worktree engine; use it to provision/checkpoint the isolated checkouts. */
    readonly engine: GitWorktreeEngine;
    private readonly options;
    private readonly targetRef;
    constructor(options: IntegrationQueueOptions);
    /** Initialize the underlying engine and return the repository-relative paths. */
    initialize(): Promise<void>;
    private runGitRaw;
    private gitOk;
    private committerEnv;
    private isoNow;
    private queueDir;
    private readState;
    private saveState;
    /** Serialize queue metadata transactions using a real cross-process lock file. Lock order is always queue lock -> repository lock. */
    private withQueueLocked;
    private loadStateReadOnly;
    private requireItem;
    private assertMutable;
    /** A proof candidate must be a non-empty linear commit range whose base is the approved target commit. */
    private candidateValid;
    private revParse;
    private dirtyLines;
    private currentBranch;
    private collectDiff;
    /**
     * Submit a clean, committed, ready worktree to the FIFO. Does not prove or
     * approve anything. Uncommitted/untracked work in the agent worktree is
     * refused so the reviewed head and diff are exact and reproducible.
     */
    enqueue(request: EnqueueIntegrationRequest): Promise<IntegrationQueueItem>;
    getItem(itemId: string): Promise<IntegrationQueueItem>;
    listItems(): Promise<IntegrationQueueItem[]>;
    /** Fresh diff of exactly the recorded captured base -> reviewed head commits. */
    getAgentDiff(itemId: string): Promise<AgentDiff>;
    /** Re-capture the agent's branch tip after new commits; increments revision and invalidates any proof/approval. */
    refresh(itemId: string): Promise<IntegrationQueueItem>;
    withdraw(itemId: string): Promise<IntegrationQueueItem>;
    private runProofCheck;
    /**
     * Rebase the reviewed head onto the current target commit on a throwaway
     * branch/worktree, run configured checks there, and remove the proof
     * artifacts. The primary checkout, index and target ref are never modified.
     * Holding the repository lock keeps cooperating engines out while git
     * worktree administration is manipulated; no approval is ever implied.
     */
    prepareProof(itemId: string): Promise<IntegrationQueueItem>;
    /** Explicitly approve the exact current proof. Never called automatically by proof or queue processing. */
    approve(itemId: string, request: ApproveIntegrationRequest): Promise<IntegrationApproval>;
    private invalidateApproval;
    /**
     * Apply an explicitly approved, clean proof by fast-forwarding the checked-out
     * target branch. Approval, target, source, revision, diff and proof are
     * revalidated under queue -> repository locks. Dirty/diverged primary is
     * refused without mutation. A failed update or a failing post-update seam is
     * rolled back with `git reset --hard <previousHead>` and verified.
     */
    integrate(itemId: string, request: IntegrateApprovedRequest): Promise<IntegrationQueueItem>;
    /**
     * Drive the FIFO. A queued head is proven automatically (never approved). The
     * first active item that is conflicted, failed, unapproved or stale is a
     * barrier: later items never jump ahead. Approved items are integrated one at
     * a time; after each integration the next item's old proof/approval becomes
     * stale by design, so it must be re-proven and explicitly re-approved.
     */
    processQueue(): Promise<ProcessQueueReport>;
    /** Build a local draft PR title/body, task links and test summary. Performs no network I/O. */
    buildPrDraft(itemId: string): Promise<PullRequestDraft>;
}
