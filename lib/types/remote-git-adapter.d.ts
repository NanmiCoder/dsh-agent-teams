/**
 * Remote Git boundary for v0.5.0. It only pushes a named, isolated branch after
 * a recorded approval bound to the exact commit and resolved remote URL.
 * It never force-pushes, pushes tags, changes a default branch, or merges.
 */
export declare const REMOTE_GIT_VERSION: 1;
export type RemoteGitErrorCode = 'REMOTE_GIT_INVALID_REQUEST' | 'REMOTE_GIT_APPROVAL_REQUIRED' | 'REMOTE_GIT_APPROVAL_INVALID' | 'REMOTE_GIT_APPROVAL_EXPIRED' | 'REMOTE_GIT_BRANCH_PROTECTED' | 'REMOTE_GIT_BRANCH_NOT_ISOLATED' | 'REMOTE_GIT_REMOTE_MISMATCH' | 'REMOTE_GIT_APPROVAL_MISMATCH' | 'REMOTE_GIT_GIT_FAILED' | 'REMOTE_GIT_REMOTE_VERIFY_FAILED' | 'REMOTE_GIT_STATE_CORRUPT';
export declare class RemoteGitError extends Error {
    readonly code: RemoteGitErrorCode;
    constructor(code: RemoteGitErrorCode, message: string, options?: ErrorOptions);
}
export interface RemoteGitAdapterOptions {
    readonly stateRoot: string;
    readonly repositoryRoot?: string;
    readonly gitCommand?: string;
    readonly timeoutMs?: number;
    readonly protectedBranches?: readonly string[];
    readonly isolatedBranchPrefix?: string;
    readonly now?: () => number;
}
export interface PushApproval {
    readonly approvalId: string;
    readonly scope: 'push_isolated_branch';
    readonly repository: string;
    readonly remoteUrl: string;
    readonly remoteName: string;
    readonly branch: string;
    readonly commit: string;
    readonly approvedBy: string;
    readonly approvedAt: string;
    readonly expiresAt?: string;
    readonly requestId?: string;
    readonly fingerprint: string;
}
export interface RecordPushApprovalInput {
    readonly approvalId: string;
    readonly repository: string;
    readonly remoteUrl: string;
    readonly remoteName?: string;
    readonly branch: string;
    readonly commit: string;
    readonly approvedBy: string;
    readonly approvedAt: string;
    readonly expiresAt?: string;
    readonly requestId?: string;
}
export interface PushIsolatedBranchInput {
    readonly approvalId: string;
    readonly repositoryRoot?: string;
    readonly now?: number;
}
export interface PushIsolatedBranchResult {
    readonly approvalId: string;
    readonly branch: string;
    readonly commit: string;
    readonly remoteName: string;
    readonly remoteUrl: string;
    readonly alreadyPushed: boolean;
    readonly verified: true;
    readonly pushedAt: string;
    readonly primaryTouched: false;
}
export declare class RemoteGitAdapter {
    readonly stateRoot: string;
    private readonly stateFile;
    readonly repositoryRoot?: string;
    private readonly gitCommand;
    private readonly timeoutMs;
    private readonly protectedBranches;
    private readonly isolatedPrefix;
    private readonly clock;
    constructor(options: RemoteGitAdapterOptions);
    private read;
    getApproval(approvalId: string): PushApproval | undefined;
    listApprovals(): readonly PushApproval[];
    /** Host-only API. Recording an approval never talks to a remote. */
    recordApproval(input: RecordPushApprovalInput): PushApproval;
    private clockIso;
    private git;
    resolveRemoteUrl(repositoryRoot: string, remoteName?: string): Promise<string>;
    /** Push exactly one approved isolated branch; verify the remote ref afterwards. No ref is updated without a matching durable approval. */
    pushIsolatedBranch(input: PushIsolatedBranchInput): Promise<PushIsolatedBranchResult>;
    private verifyRemote;
    /** Read-only remote branch lookup for diagnostics and PR preconditions. */
    remoteBranchHead(branch: string, options?: {
        repositoryRoot?: string;
        remoteName?: string;
    }): Promise<string | undefined>;
}
export declare const REMOTE_GIT_LIMITATIONS: readonly string[];
