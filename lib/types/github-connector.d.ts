import { RemoteGitAdapter } from './remote-git-adapter.ts';
export declare const GITHUB_CONNECTOR_VERSION: 1;
export declare const GITHUB_PUBLICATION_SCOPE: "push_isolated_branch_and_open_draft_pr";
export type GitHubErrorCode = 'GITHUB_INVALID_REQUEST' | 'GITHUB_API_ERROR' | 'GITHUB_API_RESPONSE_INVALID' | 'GITHUB_PUBLICATION_NOT_FOUND' | 'GITHUB_APPROVAL_REQUIRED' | 'GITHUB_APPROVAL_MISMATCH' | 'GITHUB_APPROVAL_EXPIRED' | 'GITHUB_PUBLICATION_INTEGRITY' | 'GITHUB_PUBLICATION_STATE' | 'GITHUB_GIT_REQUIRED' | 'GITHUB_GIT_FAILED' | 'GITHUB_BRANCH_HEAD_MISMATCH' | 'GITHUB_PUBLICATION_UNCERTAIN' | 'GITHUB_STATE_CORRUPT' | 'GITHUB_WEBHOOK_SIGNATURE_INVALID' | 'GITHUB_WEBHOOK_INVALID';
export declare class GitHubConnectorError extends Error {
    readonly code: GitHubErrorCode;
    constructor(code: GitHubErrorCode, message: string, options?: ErrorOptions);
}
export interface GitHubRepository {
    readonly owner: string;
    readonly name: string;
}
export interface GitHubProviderOptions {
    readonly apiBaseUrl?: string;
    readonly token?: string;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
}
export declare function validateGitHubBranch(value: unknown, field?: string): string;
export interface GitHubIssue {
    readonly number: number;
    readonly title: string;
    readonly body: string;
    readonly state: string;
    readonly user: string;
    readonly assignees: readonly string[];
    readonly labels: readonly string[];
    readonly updatedAt: string;
}
export interface GitHubComment {
    readonly id: number;
    readonly issueNumber: number;
    readonly body: string;
    readonly author: string;
    readonly createdAt: string;
    readonly updatedAt: string;
}
export interface GitHubPullRequestResult {
    readonly number: number;
    readonly url: string;
    readonly nodeId?: string;
    readonly draft: boolean;
    readonly state: string;
    readonly headRef: string;
    readonly baseRef: string;
    readonly headSha?: string;
    readonly body: string;
    readonly title: string;
}
/** Minimal authenticated GitHub REST transport. Tokens stay in memory and are never persisted or placed in errors. */
export declare class GitHubRestProvider {
    readonly repository: GitHubRepository;
    private readonly apiBaseUrl;
    private readonly token?;
    private readonly fetchImpl;
    private readonly timeoutMs;
    constructor(repository: GitHubRepository, options?: GitHubProviderOptions);
    get configuredApiBaseUrl(): string;
    private request;
    private basePath;
    getBranchHead(branch: string): Promise<string | undefined>;
    findOpenPullRequests(headBranch: string, baseBranch: string): Promise<GitHubPullRequestResult[]>;
    getPullRequest(number: number): Promise<GitHubPullRequestResult>;
    createDraftPullRequest(input: {
        title: string;
        body: string;
        baseBranch: string;
        headBranch: string;
    }): Promise<GitHubPullRequestResult>;
    listAssignedIssues(input: {
        assignee: string;
        since?: string;
        perPage?: number;
    }): Promise<GitHubIssue[]>;
    listIssueComments(issueNumber: number, since?: string): Promise<GitHubComment[]>;
}
export interface PublicationApproval {
    readonly approvalId: string;
    readonly approvedBy: string;
    readonly approvedAt: string;
    readonly expiresAt?: string;
    readonly scope: typeof GITHUB_PUBLICATION_SCOPE;
}
export interface DraftPublicationRequest {
    readonly requestId?: string;
    readonly teamId?: string;
    readonly worktreeId?: string;
    readonly itemId?: string;
    readonly revision?: number;
    readonly diffDigest?: string;
    readonly repository: GitHubRepository;
    readonly baseBranch: string;
    readonly headBranch: string;
    readonly commitSha: string;
    readonly title: string;
    readonly body: string;
    readonly taskIds?: readonly string[];
    readonly taskLinks?: readonly {
        readonly taskId: string;
        readonly url?: string;
    }[];
    readonly now?: number;
}
export type PublicationStatus = 'awaiting_approval' | 'approved' | 'published' | 'uncertain';
export interface StoredPublicationRequest {
    requestId: string;
    teamId?: string;
    worktreeId?: string;
    itemId?: string;
    revision?: number;
    diffDigest?: string;
    repository: GitHubRepository;
    baseBranch: string;
    headBranch: string;
    commitSha: string;
    title: string;
    body: string;
    taskIds: string[];
    taskLinks: {
        taskId: string;
        url: string;
    }[];
    fingerprint: string;
    marker: string;
    status: PublicationStatus;
    approval?: PublicationApproval;
    createdAt: string;
    updatedAt: string;
    attempts: number;
    lastError?: string;
    pullRequest?: GitHubPullRequestResult & {
        linkedAt: string;
    };
    publishedAt?: string;
}
export interface PublicationStateFile {
    version: 1;
    requests: StoredPublicationRequest[];
}
export interface ApprovePublicationInput {
    requestId: string;
    approvalId: string;
    approvedBy: string;
    approvedAt?: string;
    expiresAt?: string;
    scope: string;
}
export interface PublishDraftPullRequestInput {
    requestId: string;
    approvalId: string;
    now?: number;
}
export interface PublishDraftPullRequestResult {
    request: StoredPublicationRequest;
    pullRequest: GitHubPullRequestResult;
    push: {
        branch: string;
        commit: string;
        alreadyPushed: boolean;
        verified: true;
    };
    created: boolean;
    merged: false;
}
/** Durable approval gate + draft-PR connector. A request is inert until an owner approval is recorded. */
export declare class GitHubConnector {
    readonly stateRoot: string;
    readonly provider: GitHubRestProvider;
    readonly git?: RemoteGitAdapter;
    readonly apiBaseUrl: string;
    readonly repository: GitHubRepository;
    private readonly stateFile;
    private readonly remoteUrl;
    private readonly remoteName;
    private readonly clock;
    constructor(options: {
        stateRoot: string;
        repository: GitHubRepository;
        token?: string;
        apiBaseUrl?: string;
        fetchImpl?: typeof fetch;
        timeoutMs?: number;
        git?: RemoteGitAdapter;
        remoteUrl?: string;
        remoteName?: string;
        now?: () => number;
    });
    private now;
    private read;
    private save;
    getPublication(requestId: string): StoredPublicationRequest | undefined;
    listPublications(): readonly StoredPublicationRequest[];
    /** Prepare an inert draft request. This performs no network or Git operation. */ createDraftPullRequest(value: DraftPublicationRequest): StoredPublicationRequest;
    private require;
    private assertIntegrity;
    /** Record explicit owner approval. This is a host-side attestation, not a remote login. */ approvePublication(input: ApprovePublicationInput): StoredPublicationRequest;
    private reconcile;
    /** Push (only with adapter), verify the remote head, then open exactly one draft PR. Never merges. */ publishDraftPullRequest(input: PublishDraftPullRequestInput): Promise<PublishDraftPullRequestResult>;
    private requireGit;
    private gitRepositoryRoot;
    private acceptPublished;
}
export type GitHubTriggerKind = 'issue_assigned' | 'issue_comment';
export interface GitHubTriggerEvent {
    readonly eventId: string;
    readonly kind: GitHubTriggerKind;
    readonly repository: string;
    readonly issueNumber: number;
    readonly issueTitle?: string;
    readonly actor: string;
    readonly assignedTo: string;
    readonly body: string;
    readonly createdAt: string;
    readonly trust: 'github-webhook-hmac-sha256' | 'github-authenticated-poll';
    readonly untrustedContent: true;
}
export declare function verifyGitHubWebhookSignature(rawBody: string | Buffer, signatureHeader: string | undefined, secret: string): boolean;
export interface WebhookGateOptions {
    readonly secret: string;
    readonly allowedActors: readonly string[];
    readonly expectedRepository: string;
    readonly botLogin: string;
    readonly rawBody: string | Buffer;
    readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}
/** Verify HMAC over exact raw bytes, then gate actor/repository/assignment. Unsupported deliveries return undefined. */
export declare function parseGitHubWebhook(options: WebhookGateOptions): GitHubTriggerEvent | undefined;
export interface PollTriggerOptions {
    readonly botLogin: string;
    readonly allowedActors: readonly string[];
    readonly since?: string;
}
/** Poll assigned issues and their comments through the authenticated API. Only allowlisted human actors yield triggers. */
export declare function pollGitHubTriggerEvents(provider: GitHubRestProvider, options: PollTriggerOptions): Promise<GitHubTriggerEvent[]>;
export interface TriggerInboxState {
    version: 1;
    accepted: readonly GitHubTriggerEvent[];
    processedIds: readonly string[];
    lastPollAt?: string;
}
/** Durable dedupe inbox. Trigger bodies are untrusted data and never executed here. */
export declare class GitHubTriggerInbox {
    private readonly file;
    private readonly maxEvents;
    constructor(stateRoot: string, options?: {
        maxEvents?: number;
    });
    read(): TriggerInboxState;
    ingest(events: readonly GitHubTriggerEvent[], at?: string): {
        accepted: readonly GitHubTriggerEvent[];
        duplicates: number;
    };
    list(): readonly GitHubTriggerEvent[];
}
export declare const GITHUB_CONNECTOR_LIMITATIONS: readonly string[];
