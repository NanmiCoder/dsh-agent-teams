export declare const CONFLICT_WORKFLOW_VERSION = 1;
export declare const MAX_CONFLICT_TEXT_BYTES = 262144;
export type ConflictWorkflowErrorCode = 'CONFLICT_INVALID_REQUEST' | 'CONFLICT_SESSION_NOT_FOUND' | 'CONFLICT_SESSION_STATE' | 'CONFLICT_PATH_NOT_CONFLICTED' | 'CONFLICT_SIDE_UNAVAILABLE' | 'CONFLICT_BINARY_CONTENT' | 'CONFLICT_RESOLUTION_PENDING' | 'CONFLICT_GIT_FAILED' | 'CONFLICT_JOURNAL_UNAVAILABLE';
export declare class ConflictWorkflowError extends Error {
    readonly code: ConflictWorkflowErrorCode;
    constructor(code: ConflictWorkflowErrorCode, message: string);
}
export interface ConflictSide {
    readonly exists: boolean;
    readonly bytes: number;
    readonly binary: boolean;
    readonly truncated: boolean;
    readonly text?: string;
    readonly sha256?: string;
}
export interface ConflictFileInspection {
    readonly path: string;
    readonly ours: ConflictSide;
    readonly theirs: ConflictSide;
    readonly base: ConflictSide;
    readonly diff: string;
    readonly diffTruncated: boolean;
    readonly resolution?: ConflictResolution;
    readonly request?: AgentResolutionRequest;
}
export interface ConflictResolution {
    readonly choice: 'ours' | 'theirs' | 'base' | 'manual';
    readonly by: string;
    readonly at: string;
    readonly contentSha256: string;
    readonly agentId?: string;
}
export interface AgentResolutionRequest {
    readonly status: 'pending' | 'applied';
    readonly requestedBy: string;
    readonly requestedAt: string;
    readonly agentId?: string;
    readonly instruction?: string;
    readonly appliedBy?: string;
    readonly appliedAt?: string;
}
export interface ConflictSession {
    sessionId: string;
    version: 1;
    repositoryRoot: string;
    checkout: string;
    ours: string;
    theirs: string;
    mergeBase: string;
    primaryHeadAtStart: string;
    status: 'conflicted' | 'resolved' | 'committed';
    conflicts: string[];
    files: Readonly<Record<string, ConflictFileInspection>>;
    createdAt: string;
    updatedAt: string;
    commit?: string;
    committedBy?: string;
    commitMessage?: string;
}
export interface StartConflictInput {
    ours?: string;
    theirs: string;
    now?: number;
}
export interface CommitResolutionInput {
    by: string;
    message?: string;
    now?: number;
}
export interface IsolatedRebaseResult {
    readonly rebaseId: string;
    readonly status: 'conflict' | 'resolved' | 'rebased';
    readonly repositoryRoot: string;
    readonly checkout: string;
    readonly upstreamCommit: string;
    readonly originalHead: string;
    readonly mergeBase: string;
    readonly requestedBy: string;
    readonly continuedBy?: string;
    readonly conflicts: readonly string[];
    readonly files: Readonly<Record<string, ConflictFileInspection>>;
    readonly commit?: string;
    readonly primaryHeadAtStart: string;
    readonly primaryHeadUnchanged: boolean;
    readonly createdAt: string;
    readonly updatedAt: string;
}
interface ContinueRebaseInput {
    by: string;
    now?: number;
}
export interface ConflictWorkflowOptions {
    stateRoot: string;
    repositoryRoot: string;
    gitCommand?: string;
    timeoutMs?: number;
    journalDir?: string;
    journalRoot?: string;
}
export type SelectiveRestoreResult = {
    receiptId: string;
    target: string;
    operation: string;
    outcome: 'restored' | 'already_at_pre_image' | 'already_rolled_back';
    changed: boolean;
    receiptStatus: string;
};
export declare const CONFLICT_WORKFLOW_LIMITATIONS: readonly string[];
export declare class ConflictWorkflow {
    readonly stateRoot: string;
    readonly repositoryRoot: string;
    private readonly gitCommand;
    private readonly timeoutMs;
    private readonly journalDir;
    private readonly journalRoot;
    private readonly sessions;
    private readonly rebases;
    constructor(options: ConflictWorkflowOptions);
    private git;
    private requireGit;
    private resolveCommit;
    private requireSession;
    private clone;
    private requireAnySession;
    private requireRebase;
    private unmergedPaths;
    private rebaseResult;
    private finishRebaseCheckout;
    startMergeConflictSession(input: StartConflictInput): Promise<ConflictSession>;
    private readSide;
    private inspectConflictFile;
    getSession(sessionId: string): ConflictSession;
    listSessions(): readonly ConflictSession[];
    inspectConflict(sessionId: string, path: string): ConflictFileInspection;
    private setFile;
    private resolveWithContent;
    chooseConflictResolution(sessionId: string, input: {
        path: string;
        choice: 'ours' | 'theirs' | 'base' | 'manual';
        content?: string;
        by: string;
    }): ConflictSession;
    requestAgentResolution(sessionId: string, input: {
        path: string;
        requestedBy: string;
        agentId?: string;
        instruction?: string;
    }): ConflictSession;
    applyAgentResolution(sessionId: string, input: {
        path: string;
        agentId: string;
        content: string;
        by: string;
    }): ConflictSession;
    commitResolution(sessionId: string, input: CommitResolutionInput): ConflictSession;
    discardConflictSession(sessionId: string): {
        readonly sessionId: string;
        readonly removed: boolean;
        readonly primaryHeadUnchanged: boolean;
    };
    getRebase(rebaseId: string): IsolatedRebaseResult;
    listRebases(): readonly IsolatedRebaseResult[];
    /** Replay the reviewed theirs commits onto ours (the reviewed upstream) in a detached worktree only. The primary checkout, refs and remote are never written. */
    startIsolatedRebase(sessionId: string, input: {
        by: string;
        now?: number;
    }): Promise<IsolatedRebaseResult>;
    /** Continue an isolated rebase after every current conflict was resolved through the same owner/agent resolution APIs. May stop on the next conflict. */
    continueIsolatedRebase(rebaseId: string, input: ContinueRebaseInput): IsolatedRebaseResult;
    /** Abort an isolated rebase and remove only its detached worktree. Primary checkout and branch refs stay untouched. */
    discardIsolatedRebase(rebaseId: string): {
        readonly rebaseId: string;
        readonly removed: boolean;
        readonly primaryHeadUnchanged: boolean;
    };
    private withJournal;
    /** Read-only listing of journaled file effects eligible for selective inspection. */
    listJournaledEffects(): Promise<readonly {
        id: string;
        target: string;
        operation: string;
        status: string;
    }[]>;
    /** Restore only explicitly named journal receipts. Stops at the first refusal; earlier named restores remain journaled. */
    restoreSelectiveEffects(receiptIds: readonly string[], options?: {
        force?: boolean;
    }): Promise<{
        restored: SelectiveRestoreResult[];
        stoppedAt?: string;
        error?: string;
    }>;
    /** Journal and apply one explicit edit to an isolated checkout only; never the primary checkout. */
    editIsolatedFile(sessionId: string, input: {
        path: string;
        content: string;
        intent: string;
        by: string;
    }): Promise<{
        receiptId: string;
        path: string;
        sha256: string;
    }>;
}
export {};
