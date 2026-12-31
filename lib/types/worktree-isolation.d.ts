/**
 * AgentTeams v0.3.0 Git worktree isolation engine (pure Node module).
 *
 * This module never edits the primary checkout or its index. It provisions
 * plugin-owned branches and linked worktrees below a dedicated pool, exposes
 * status/diff/checkpoint helpers for those worktrees, prepares and applies
 * guarded ref-only integrations into an explicit local branch, and removes
 * only artifacts proven to belong to a recorded worktree.
 */
export declare const WORKTREE_RECORD_VERSION: 1;
export declare const WORKTREE_STATES: readonly ["provisioning", "ready", "failed", "cleanup_pending", "removed"];
export type WorktreeState = (typeof WORKTREE_STATES)[number];
export declare const DEFAULT_WORKTREE_BRANCH_PREFIX = "agent-teams";
export declare const DEFAULT_WORKTREE_TIMEOUT_MS = 60000;
export declare const DEFAULT_WORKTREE_MAX_OUTPUT_BYTES: number;
export declare const DEFAULT_WORKTREE_AUTHOR: Readonly<{
    name: "AgentTeams";
    email: "agent-teams@local";
}>;
/** Default attempt budget for the atomic Windows-safe record-file replace. */
export declare const DEFAULT_RECORD_REPLACE_MAX_ATTEMPTS = 24;
/** Nominal first backoff for a transient record replace failure, in milliseconds. */
export declare const DEFAULT_RECORD_REPLACE_BASE_DELAY_MS = 5;
/** Maximum nominal backoff between record replace attempts, in milliseconds. */
export declare const DEFAULT_RECORD_REPLACE_MAX_DELAY_MS = 100;
/** Error codes that may describe a transient Windows sharing/code collision on rename. */
export declare const RECORD_REPLACE_TRANSIENT_CODES: readonly string[];
export interface WorktreeAuthor {
    readonly name: string;
    readonly email: string;
}
/**
 * Bounded retry policy for the final atomic rename of a worktree record.
 * The hooks are trusted advanced/test seams; they never change the temp-file
 * write-then-rename protocol. `sleep` and `random` must be finite/fast and
 * `random` returns a number in [0, 1].
 */
export interface RecordReplacePolicy {
    readonly maxAttempts?: number;
    readonly baseDelayMs?: number;
    readonly maxDelayMs?: number;
    readonly rename?: (source: string, destination: string) => Promise<void>;
    readonly sleep?: (delayMs: number) => Promise<void>;
    readonly random?: () => number;
}
export interface WorktreeAuditEvent {
    /** ISO-8601 timestamp supplied by the engine clock. */
    readonly at: string;
    readonly action: string;
    readonly worktreeId?: string;
    readonly memberId?: string;
    readonly taskId?: string;
    readonly details: Readonly<Record<string, unknown>>;
}
export interface RepositoryLockOwnerOptions {
    readonly purpose?: string;
    readonly memberId?: string;
    readonly taskId?: string;
}
/** Policy for the shared repository mutation lock (one atomic lock file). */
export interface RepositoryLockOptions {
    /** Maximum time a contender waits before failing closed. Default 15000. */
    readonly acquireTimeoutMs?: number;
    /** Age since the last heartbeat at which a lock may be recovered. Default 30000. */
    readonly staleAfterMs?: number;
    /** Heartbeat period; must be shorter than staleAfterMs. Default min(5000, staleAfterMs / 3). */
    readonly heartbeatMs?: number;
    readonly pollMinMs?: number;
    readonly pollMaxMs?: number;
    /** Informational owner metadata; the opaque fencing token is generated per acquisition. */
    readonly owner?: RepositoryLockOwnerOptions;
}
interface NormalizedRepositoryLockOptions {
    readonly acquireTimeoutMs: number;
    readonly staleAfterMs: number;
    readonly heartbeatMs: number;
    readonly pollMinMs: number;
    readonly pollMaxMs: number;
    readonly owner?: RepositoryLockOwnerOptions;
}
export interface GitWorktreeEngineConfig {
    /** Absolute path of the user's checkout (a subdirectory is canonicalized to its top level). */
    readonly repositoryRoot: string;
    /** Absolute pool for linked checkouts. Default: <gitCommonDir>/agent-teams/worktrees. */
    readonly worktreesRoot?: string;
    /** Absolute metadata directory. Default: <gitCommonDir>/agent-teams. */
    readonly stateDir?: string;
    /** Git branch namespace owned by this engine. Default: 'agent-teams'. */
    readonly branchPrefix?: string;
    /** Git executable, or an absolute executable wrapper. Default: 'git'. Never run through a shell. */
    readonly gitCommand?: string;
    /** Fixed argv prefix before git arguments; intended for test/advanced executable wrappers. */
    readonly gitPrefixArgs?: readonly string[];
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
    /** Identity used for checkpoint and integration commits. */
    readonly author?: WorktreeAuthor;
    /** Best-effort observer in addition to the durable JSONL audit log. */
    readonly onAudit?: (event: WorktreeAuditEvent) => void | Promise<void>;
    /** Injectable clock in milliseconds for deterministic tests. */
    readonly now?: () => number;
    /** Bounded retry policy for transient sharing errors while replacing a record. */
    readonly recordReplace?: RecordReplacePolicy;
    /** Cross-process repository mutation lock policy. Default lock file: <stateDir>/repository.lock. */
    readonly repositoryLock?: RepositoryLockOptions;
}
interface NormalizedRecordReplacePolicy {
    readonly maxAttempts: number;
    readonly baseDelayMs: number;
    readonly maxDelayMs: number;
    readonly rename: (source: string, destination: string) => Promise<void>;
    readonly sleep: (delayMs: number) => Promise<void>;
    readonly random: () => number;
}
interface NormalizedWorktreeConfig {
    repositoryRoot: string;
    worktreesRoot?: string;
    stateDir?: string;
    branchPrefix: string;
    gitCommand: string;
    gitPrefixArgs: readonly string[];
    timeoutMs: number;
    maxOutputBytes: number;
    author: WorktreeAuthor;
    onAudit?: (event: WorktreeAuditEvent) => void | Promise<void>;
    now: () => number;
    recordReplace: NormalizedRecordReplacePolicy;
    repositoryLock: NormalizedRepositoryLockOptions;
}
export interface WorktreeCheckpoint {
    readonly commit: string;
    readonly at: string;
    readonly message: string;
}
export interface WorktreeIntegrationRecord {
    readonly at: string;
    readonly targetBranch: string;
    readonly targetRef: string;
    readonly previousTargetCommit: string;
    readonly sourceCommit: string;
    readonly newTargetCommit: string;
    readonly strategy: 'fast_forward' | 'merge';
}
export interface WorktreeCleanupRequest {
    readonly force: boolean;
    readonly at: string;
}
export interface WorktreeRecord {
    readonly version: typeof WORKTREE_RECORD_VERSION;
    readonly id: string;
    readonly memberId: string;
    readonly taskId?: string;
    readonly name?: string;
    readonly repositoryRoot: string;
    readonly gitCommonDir: string;
    readonly path: string;
    readonly branch: string;
    readonly branchRef: string;
    readonly branchPrefix: string;
    readonly baseCommit: string;
    readonly headCommit: string | null;
    readonly state: WorktreeState;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly checkpoints: readonly WorktreeCheckpoint[];
    readonly integrations: readonly WorktreeIntegrationRecord[];
    readonly cleanupRequested?: WorktreeCleanupRequest;
    readonly removedAt?: string;
    readonly rolledBackAt?: string;
    readonly lastError?: string;
}
export interface ProvisionWorktreeRequest {
    readonly memberId: string;
    readonly taskId?: string;
    /** Display-only metadata. Never used as a path, branch, or shell token. */
    readonly name?: string;
    /** Local commit-ish to resolve and capture. Default: current HEAD. */
    readonly base?: string;
}
export interface WorktreeFileChange {
    readonly path: string;
    readonly indexStatus: string;
    readonly workTreeStatus: string;
    readonly staged: boolean;
    readonly unstaged: boolean;
    readonly untracked: boolean;
    readonly conflicted: boolean;
}
export interface WorktreeStatus {
    readonly worktreeId: string;
    readonly memberId: string;
    readonly branch: string;
    readonly branchRef: string;
    readonly path: string;
    readonly repositoryRoot: string;
    readonly state: WorktreeState;
    readonly baseCommit: string;
    readonly headCommit: string;
    readonly aheadOfBase: number;
    readonly clean: boolean;
    readonly staged: readonly string[];
    readonly unstaged: readonly string[];
    readonly untracked: readonly string[];
    readonly conflicted: readonly string[];
    readonly changedFiles: readonly string[];
    readonly changes: readonly WorktreeFileChange[];
}
export interface ChangedFiles {
    readonly staged: readonly string[];
    readonly unstaged: readonly string[];
    readonly untracked: readonly string[];
    readonly conflicted: readonly string[];
    readonly all: readonly string[];
}
export interface DiffOptions {
    /** Diff the index rather than the working tree. */
    readonly staged?: boolean;
    /** Diff against the captured base commit instead of HEAD (includes committed work). */
    readonly base?: boolean;
    /** Unified context lines, integer 0..1000. Default: Git's default. */
    readonly contextLines?: number;
    /** Optional literal repository-relative pathspec, contained inside the worktree. */
    readonly path?: string;
}
export interface CheckpointOptions {
    readonly message?: string;
    readonly author?: Partial<WorktreeAuthor>;
}
export interface CheckpointResult {
    readonly worktreeId: string;
    readonly committed: boolean;
    readonly commit: string;
    readonly headCommit: string;
    readonly message?: string;
}
export interface IntegrationRequest {
    /** Explicit local branch name (or refs/heads/<name>). Must already exist. */
    readonly target: string;
    readonly message?: string;
    /** Optional pin obtained from a previous prepareIntegration targetCommit. */
    readonly expectedTargetCommit?: string;
}
export type IntegrationPlanStatus = 'up_to_date' | 'fast_forward' | 'merge' | 'conflict';
export type IntegrationBlockReason = 'target_checked_out' | 'conflict';
export interface IntegrationPlan {
    readonly worktreeId: string;
    readonly memberId: string;
    readonly sourceBranch: string;
    readonly sourceRef: string;
    readonly sourceCommit: string;
    readonly targetBranch: string;
    readonly targetRef: string;
    readonly targetCommit: string;
    readonly targetCheckedOut: boolean;
    readonly targetWorktreePath: string | null;
    readonly status: IntegrationPlanStatus;
    /** Conflicted paths reported by git merge-tree; empty unless status is conflict. */
    readonly conflicts: readonly string[];
    /** Tree written by git merge-tree for a clean non-fast-forward merge; otherwise null. */
    readonly mergeTree: string | null;
    /** Commit the target would point at for fast-forward, or source if up-to-date. */
    readonly fastForwardCommit: string | null;
    readonly applicable: boolean;
    readonly reason?: IntegrationBlockReason;
}
export interface IntegrationResult extends IntegrationPlan {
    readonly applied: boolean;
    readonly previousTargetCommit: string;
    readonly newTargetCommit?: string;
    readonly strategy?: 'fast_forward' | 'merge';
}
export interface CleanupOptions {
    readonly force?: boolean;
}
export interface CleanupResult {
    readonly worktreeId: string;
    readonly removed: boolean;
    readonly alreadyRemoved: boolean;
    readonly forced: boolean;
    readonly pathRemoved: boolean;
    readonly branchRemoved: boolean;
}
export interface RecoveryEntry {
    readonly worktreeId: string;
    readonly memberId: string;
    readonly stateBefore: WorktreeState;
    readonly stateAfter: WorktreeState;
    readonly action: string;
    readonly issues: readonly string[];
}
export interface RecoveryReport {
    readonly checkedAt: string;
    readonly entries: readonly RecoveryEntry[];
}
export interface AuditFilter {
    readonly worktreeId?: string;
    readonly action?: string;
    /** Return at most the last N matching events. */
    readonly limit?: number;
}
export interface ListWorktreesOptions {
    readonly includeRemoved?: boolean;
}
export declare class WorktreeError extends Error {
    readonly code: string;
    constructor(code: string, message: string, options?: ErrorOptions);
}
export declare class WorktreeConfigError extends WorktreeError {
    readonly path: string;
    constructor(pathName: string, message: string);
}
export declare class WorktreeInputError extends WorktreeError {
    readonly field: string;
    constructor(field: string, message: string);
}
export declare class WorktreeGitError extends WorktreeError {
    readonly command: readonly string[];
    readonly cwd: string;
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly timedOut: boolean;
    readonly aborted: boolean;
    readonly stdout: string;
    readonly stderr: string;
    constructor(message: string, fields: {
        command: readonly string[];
        cwd: string;
        exitCode: number | null;
        signal: string | null;
        timedOut: boolean;
        aborted: boolean;
        stdout: string;
        stderr: string;
        cause?: unknown;
    });
}
export declare class WorktreeNotFoundError extends WorktreeError {
    readonly worktreeId: string;
    constructor(worktreeId: string);
}
export declare class WorktreeStateError extends WorktreeError {
    readonly worktreeId?: string;
    constructor(code: string, message: string, worktreeId?: string, options?: ErrorOptions);
}
export declare class WorktreeOwnershipError extends WorktreeError {
    readonly worktreeId: string;
    constructor(code: string, message: string, worktreeId: string);
}
export declare class WorktreeDirtyError extends WorktreeError {
    readonly worktreeId: string;
    readonly status: WorktreeStatus;
    constructor(worktreeId: string, status: WorktreeStatus, action: string);
}
export declare class WorktreeUnmergedError extends WorktreeError {
    readonly worktreeId: string;
    readonly branch: string;
    readonly headCommit: string;
    readonly baseCommit: string;
    constructor(record: WorktreeRecord, headCommit: string);
}
export declare class WorktreeProvisionError extends WorktreeError {
    readonly worktreeId: string;
    readonly rolledBack: boolean;
    constructor(worktreeId: string, message: string, rolledBack: boolean, cause?: unknown);
}
export declare class WorktreeCleanupError extends WorktreeError {
    readonly worktreeId: string;
    constructor(worktreeId: string, message: string, cause?: unknown);
}
export declare class WorktreeIntegrationError extends WorktreeError {
    readonly worktreeId?: string;
    readonly target?: string;
    constructor(code: string, message: string, fields?: {
        worktreeId?: string;
        target?: string;
        cause?: unknown;
    });
}
/** The cross-process repository lock could not be acquired, was lost, or could not be released. */
export declare class RepositoryLockError extends WorktreeError {
    readonly lockFile?: string;
    readonly owner?: RepositoryLockOwner;
    constructor(code: string, message: string, fields?: {
        lockFile?: string;
        owner?: RepositoryLockOwner;
        cause?: unknown;
    });
}
/**
 * Replace a record file using its existing same-directory temp file. Only
 * sharing/code collisions on the atomic rename are retried; malformed paths,
 * I/O errors, missing files and corrupt metadata are never masked. The final
 * error is the original error after the bounded policy is exhausted.
 * Returns the number of rename attempts used.
 */
export declare function replaceFileWithRetry(source: string, destination: string, policy?: RecordReplacePolicy): Promise<number>;
/** Validate an engine configuration synchronously; filesystem/Git checks happen on initialize(). */
export declare function validateWorktreeConfig(config: GitWorktreeEngineConfig): void;
/** Derive the safe ASCII branch slug for a member id. The raw id is kept only in JSON metadata. */
export declare function worktreeMemberSlug(memberId: string): string;
export interface RepositoryLockOwner {
    readonly token: string;
    readonly pid: number;
    readonly hostname: string;
    readonly createdAt: string;
    readonly purpose?: string;
    readonly memberId?: string;
    readonly taskId?: string;
}
export interface RepositoryLockHandle {
    readonly lockFile: string;
    readonly token: string;
    readonly owner: RepositoryLockOwner;
    readonly acquiredAtMs: number;
    readonly waitedMs: number;
    /** Remove the lock only if this handle still owns it; otherwise throws REPOSITORY_LOCK_LOST. */
    release(): Promise<void>;
}
/**
 * Acquire a repository mutation lock using an atomic exclusive-create lock
 * file. The file holds an opaque fencing token and owner metadata. A live
 * owner renews the file mtime as a heartbeat; a contender only recovers a lock
 * whose heartbeat is older than staleAfterMs, by atomically renaming the
 * observed stale file and re-checking that it stayed stale. This is reliable
 * for cooperating processes on one local machine/filesystem; it is not a
 * distributed lease (no fencing at the storage layer, no clock-skew
 * tolerance across hosts, and NFS/SMB semantics are not claimed).
 */
export declare function acquireRepositoryLock(lockFile: string, options?: RepositoryLockOptions): Promise<RepositoryLockHandle>;
export declare class GitWorktreeEngine {
    /** Normalized, immutable configuration after validation. */
    readonly config: NormalizedWorktreeConfig;
    private readonly initPromise;
    private auditChain;
    private readonly auditFailureList;
    constructor(config: GitWorktreeEngineConfig);
    private nowMs;
    private isoNow;
    private ready;
    private initializeInternal;
    /** Resolve and initialize the Git repository and metadata directories. */
    initialize(): Promise<void>;
    /** Absolute paths resolved by the engine (available after initialize()). */
    getPaths(): Promise<{
        repositoryRoot: string;
        gitCommonDir: string;
        stateDir: string;
        poolRoot: string;
    }>;
    private runLocked;
    /**
     * Run a trusted repository-scoped mutation while holding the same exclusive
     * lock file used by every engine Git mutation. Do not call locking engine
     * methods from `operation` (the lock is not reentrant); use the result only
     * for work that must be atomic with respect to other cooperating engines.
     */
    withRepositoryLock<T>(purpose: string, operation: () => Promise<T>): Promise<T>;
    private git;
    private gitText;
    private revParseCommit;
    private branchExists;
    private readBranchOid;
    private isAncestor;
    private listRegisteredWorktrees;
    private authorEnv;
    /**
     * Read filter driver names from config and return environment overrides that
     * blank their clean/smudge/process commands (and mark them non-required)
     * without editing Git configuration. The effective configuration is read
     * with includes, and names are matched case-insensitively by section and
     * variable while preserving the subsection (driver name). Used before the
     * first worktree write and for every later content operation so untrusted
     * repository-configured filter programs are not run.
     */
    private filterOverrides;
    private audit;
    /** Errors contained while writing or observing audit events (audit is best-effort). */
    getAuditFailures(): readonly string[];
    /** Read durable audit events in append order after pending writes settle. */
    getAuditLog(filter?: AuditFilter): Promise<WorktreeAuditEvent[]>;
    private assertRecordIdShape;
    private recordFile;
    private writeRecord;
    private readRecord;
    private cloneRecord;
    private readAllRecords;
    /** Read the durable metadata record (including failed/removed tombstones). */
    getWorktree(id: string): Promise<WorktreeRecord>;
    /** List records; removed tombstones are hidden unless includeRemoved is true. */
    listWorktrees(options?: ListWorktreesOptions): Promise<WorktreeRecord[]>;
    /** Capture one local commit object name; pass it as base to provision members at the same starting point. */
    captureBaseCommit(revision?: string): Promise<string>;
    private assertRecordOwnership;
    private generateCandidate;
    /**
     * Create a fresh plugin-owned branch and linked worktree from a captured base.
     * The primary working tree and index are never modified. Failures attempt a
     * guarded rollback of only the artifacts created for this record.
     */
    provisionWorktree(request: ProvisionWorktreeRequest): Promise<WorktreeRecord>;
    private provisionWorktreeSerialized;
    private requireReadyRecord;
    private readStatus;
    /** Inspect tracked/untracked/conflicted state of a ready plugin-owned worktree. */
    getStatus(id: string): Promise<WorktreeStatus>;
    private getStatusSerialized;
    /** Flat lists of changed paths in a ready worktree. */
    listChangedFiles(id: string): Promise<ChangedFiles>;
    /**
     * Unified diff for tracked content. Untracked files are reported by
     * getStatus/listChangedFiles and are intentionally not read or executed.
     */
    getDiff(id: string, options?: DiffOptions): Promise<string>;
    /**
     * Stage every non-ignored change in the owned worktree and optionally create
     * a commit. A clean worktree is a no-op. Unresolved unmerged entries refuse
     * to commit rather than being auto-resolved by git add -A.
     */
    checkpoint(id: string, options?: CheckpointOptions): Promise<CheckpointResult>;
    private checkpointSerialized;
    private normalizeTarget;
    private mergeTree;
    /**
     * Read-only integration analysis of refs and worktree/index state. For a
     * clean non-fast-forward candidate git merge-tree may write an unreachable
     * tree to the object database, but no branch, index or working tree changes.
     * A target branch that is checked out is never mutated by this engine.
     */
    prepareIntegration(id: string, request: {
        target: string;
    }): Promise<IntegrationPlan>;
    private prepareIntegrationSerialized;
    /**
     * Apply a clean integration by atomically updating the explicit target
     * branch ref with compare-and-swap. The source worktree must be clean. A
     * checked-out target branch is refused; conflicts return applied:false and
     * leave every ref untouched.
     */
    integrate(id: string, request: IntegrationRequest): Promise<IntegrationResult>;
    private integrateSerialized;
    private planCleanup;
    private executeCleanup;
    private cleanupInternal;
    /**
     * Remove a plugin-owned worktree and its generated branch. Without force,
     * both the worktree must be clean and its branch commits must already be in
     * the captured base or a recorded integration target that still contains
     * them. Cleanup refuses any path/branch that is not proven plugin-owned.
     */
    cleanup(id: string, options?: CleanupOptions): Promise<CleanupResult>;
    private cleanupSerialized;
    /**
     * Reconcile durable records after a crash:
     *  - provisioning records with a clean, complete owned checkout are adopted as ready;
     *  - incomplete provisioning artifacts are rolled back only while the branch
     *    has no commits beyond its base, otherwise they are marked failed;
     *  - cleanup_pending records retry their recorded cleanup authorization;
     *  - ready records have their observed branch tip refreshed and health reported.
     * No uncommitted content of a ready worktree is ever overwritten or removed.
     */
    recover(): Promise<RecoveryReport>;
    private recoverSerialized;
    private rollbackInterrupted;
}
/** Convenience factory mirroring the class constructor. */
export declare function createGitWorktreeEngine(config: GitWorktreeEngineConfig): GitWorktreeEngine;
export {};
