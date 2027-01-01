export declare const HUB_BASE = "/plugins/dsh-agent-teams";
export declare const INTEGRATION_ROUTE: string;
export declare const INSIGHTS_ROUTE: string;
export declare const AUDIT_VERIFY_ROUTE: string;
export declare const RECOVERY_ROUTE: string;
export declare const ROLLBACK_CONFIRMATION = "ROLLBACK_FILE_EFFECTS";
export type HubFetch = typeof fetch;
export interface HubScope {
    readonly sessionId: string;
    readonly teamId: string;
}
/** Recovery is scoped to the primary workspace by default; a bound worktree is selected by its exact runtime id. */
export interface RecoveryScope extends HubScope {
    readonly worktreeId?: string;
}
export declare const WORKTREE_SELECTOR_PATTERN: RegExp;
export declare function normalizeWorktreeSelector(input: string): {
    ok: true;
    value: string | null;
} | {
    ok: false;
};
export declare class HubRequestError extends Error {
    readonly code: string;
    readonly status: number;
    readonly itemId?: string;
    readonly raw?: Record<string, unknown>;
    constructor(code: string, message: string, status?: number, raw?: Record<string, unknown>, itemId?: string);
}
export declare function hubErrorCategory(error: unknown): 'unauthorized' | 'forbidden' | 'unavailable' | 'conflict' | 'not_found' | 'invalid' | 'network' | 'aborted' | 'failed';
export type QueueStatus = 'queued' | 'proof_ready' | 'conflicted' | 'checks_failed' | 'nothing_to_integrate' | 'approved' | 'stale' | 'integration_failed' | 'integrated' | 'withdrawn';
export interface ChangedFile {
    readonly status: string;
    readonly path: string;
}
export interface QueueCheck {
    readonly name: string;
    readonly command: string;
    readonly args: readonly string[];
    readonly status: 'passed' | 'failed';
    readonly exitCode: number | null;
    readonly durationMs: number;
    readonly output: string;
    readonly outputTruncated: boolean;
}
export interface QueueProof {
    readonly status: 'clean' | 'conflict' | 'checks_failed';
    readonly targetBranch: string;
    readonly targetCommit: string;
    readonly reviewedHead: string;
    readonly baseCommit: string;
    readonly revision: number;
    readonly diffDigest: string;
    readonly candidateCommit?: string;
    readonly candidateTree?: string;
    readonly strategy?: 'rebased' | 'up_to_date';
    readonly conflicts: readonly string[];
    readonly checks: readonly QueueCheck[];
    readonly preparedAt: string;
    readonly durationMs: number;
}
export interface QueueApproval {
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
export interface QueueIntegration {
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
export interface QueueItem {
    readonly version: 1;
    readonly id: string;
    readonly sequence: number;
    readonly agentId: string;
    readonly worktreeId: string;
    readonly worktreeBranch: string;
    readonly taskId?: string;
    readonly title: string;
    readonly baseCommit: string;
    readonly headCommit: string;
    readonly revision: number;
    readonly diffDigest: string;
    readonly changedFiles: readonly ChangedFile[];
    readonly status: QueueStatus;
    readonly proof?: QueueProof;
    readonly approval?: QueueApproval;
    readonly integration?: QueueIntegration;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly integratedAt?: string;
    readonly withdrawnAt?: string;
    readonly lastError?: string;
}
export interface QueueSnapshot {
    readonly enabled: boolean;
    readonly generatedAtMs: number;
    readonly items: readonly QueueItem[];
}
export interface AgentDiff {
    readonly itemId: string;
    readonly agentId: string;
    readonly baseCommit: string;
    readonly headCommit: string;
    readonly revision: number;
    readonly diff: string;
    readonly digest: string;
    readonly files: readonly ChangedFile[];
}
export interface DraftCheckSummary {
    readonly name: string;
    readonly status: 'passed' | 'failed';
    readonly exitCode: number | null;
    readonly durationMs: number;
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
        readonly checks: readonly DraftCheckSummary[];
    };
    readonly files: readonly ChangedFile[];
    readonly generatedAt: string;
    readonly networkCreated: false;
}
export declare function parseQueueItem(raw: unknown): QueueItem;
export declare function parseQueueSnapshot(raw: unknown): QueueSnapshot;
export declare function fetchIntegrationQueue(scope: HubScope, fetchImpl?: HubFetch, signal?: AbortSignal): Promise<QueueSnapshot>;
export declare function enqueueIntegration(scope: HubScope, input: {
    worktreeId: string;
    title: string;
    taskId?: string;
}, fetchImpl?: HubFetch): Promise<QueueItem>;
export declare function integrationItemAction(scope: HubScope, action: 'get' | 'refresh' | 'withdraw' | 'prepare_proof', itemId: string, fetchImpl?: HubFetch): Promise<QueueItem>;
export declare function fetchIntegrationDiff(scope: HubScope, itemId: string, fetchImpl?: HubFetch): Promise<AgentDiff>;
export declare function fetchIntegrationDraft(scope: HubScope, itemId: string, fetchImpl?: HubFetch): Promise<PullRequestDraft>;
export interface ApprovalBinding {
    readonly itemId: string;
    readonly expectedRevision: number;
    readonly expectedHead: string;
    readonly expectedBase: string;
    readonly expectedTargetCommit: string;
    readonly ttlMs?: number;
    readonly note?: string;
}
export declare function approvalBinding(item: QueueItem): ApprovalBinding | null;
export declare function approvalPayload(scope: HubScope, binding: ApprovalBinding): Record<string, unknown>;
export declare function approveIntegration(scope: HubScope, binding: ApprovalBinding, fetchImpl?: HubFetch): Promise<QueueApproval>;
export declare function integrateApproved(scope: HubScope, itemId: string, approvalId: string, fetchImpl?: HubFetch): Promise<QueueItem>;
export declare function shortCommit(commit: string | undefined | null, n?: number): string;
export interface InsightsCaveat {
    readonly code: string;
    readonly message: string;
}
export interface InsightsCost {
    readonly kind: string;
    readonly isBilled: false;
    readonly currency: string;
    readonly valueUsd: number | null;
    readonly exactUsd: string | null;
    readonly ratesConfigured: boolean;
    readonly complete: boolean;
    readonly lowerBound: boolean;
    readonly incompleteReasons: readonly string[];
    readonly unpricedTokens: number;
    readonly pricedTokens: number;
    readonly estimatedRequestCount: number;
    readonly actualRequestCount: number;
}
export interface InsightsTokens {
    readonly requestCount: number;
    readonly totalTokens: number;
    readonly unpricedTokens: number;
    readonly pricedTokens: number;
    readonly cost: InsightsCost;
}
export interface InsightsOutcomes {
    readonly completed: number;
    readonly failed: number;
    readonly cancelled: number;
    readonly incomplete: number;
}
export interface InsightsRetries {
    readonly traceRetryEvents: number;
    readonly snapshotRetrySignals: number;
    readonly observedRetrySignals: number;
    readonly retriesPerRun: number | null;
}
export interface InsightsApprovals {
    readonly approved: number;
    readonly denied: number;
    readonly expired: number;
    readonly pending: number;
    readonly other: number;
}
export interface InsightsMetrics {
    readonly runs: number;
    readonly outcomes: InsightsOutcomes;
    readonly completionRate: number | null;
    readonly taskCompletionRate: number | null;
    readonly wallMs: {
        readonly totalMs: number;
        readonly meanMs: number | null;
        readonly medianMs: number | null;
    };
    readonly retries: InsightsRetries;
    readonly approvals: InsightsApprovals;
    readonly tokens: InsightsTokens;
}
export interface InsightsTemplateCohort extends InsightsMetrics {
    readonly template: string;
    readonly meetsMinSamples: boolean;
    readonly caveats: readonly string[];
}
export interface InsightsRoleCohort extends InsightsMetrics {
    readonly role: string;
    readonly meetsMinSamples: boolean;
    readonly members: {
        readonly observations: number;
        readonly idle: number;
        readonly working: number;
        readonly removed: number;
    };
    readonly usageAttribution: {
        readonly attributedRequests: number;
        readonly unattributedTeamRequests: number;
    };
    readonly caveats: readonly string[];
}
export interface InsightsModelCohort extends InsightsMetrics {
    readonly model: string;
    readonly meetsMinSamples: boolean;
    readonly caveats: readonly string[];
}
export interface InsightsRecommendation {
    readonly id: string;
    readonly kind: string;
    readonly priority: string;
    readonly advisory: true;
    readonly requiresReview: true;
    readonly target: {
        readonly dimension: string;
        readonly label: string;
    };
    readonly summary: string;
    readonly evidence: {
        readonly runs: number;
        readonly completionRate: number | null;
        readonly other?: {
            readonly label: string;
            readonly runs: number;
            readonly completionRate: number | null;
        };
        readonly retries?: number;
        readonly deniedApprovals?: number;
        readonly expiredApprovals?: number;
        readonly meanWallMs?: number | null;
        readonly failedTasks?: number;
        readonly cancelledTasks?: number;
    };
    readonly caveats: readonly string[];
}
export interface InsightsReport {
    readonly schema: string;
    readonly version: number;
    readonly generatedAtMs: number;
    readonly readOnly: true;
    readonly advisoryOnly: true;
    readonly config: {
        readonly minSamples: number;
    };
    readonly summary: {
        readonly snapshotsSeen: number;
        readonly snapshotsIncluded: number;
        readonly runs: number;
        readonly completionRate: number | null;
        readonly taskCompletionRate: number | null;
        readonly tasks: {
            readonly total: number;
            readonly completed: number;
            readonly failed: number;
            readonly cancelled: number;
            readonly open: number;
        };
        readonly outcomes: InsightsOutcomes;
        readonly wallMs: InsightsMetrics['wallMs'];
        readonly retries: InsightsRetries;
        readonly approvals: InsightsApprovals;
        readonly tokens: InsightsTokens;
        readonly evidence: {
            readonly trace: {
                readonly seen: number;
                readonly countedForIncludedRuns: number;
                readonly ignoredUnmatchedOrExcluded: number;
                readonly rejected: number;
                readonly runsWithoutTrace: number;
            };
            readonly usage: {
                readonly provided: boolean;
                readonly requestsSeen: number;
                readonly requestsIncluded: number;
                readonly ignoredUnmatchedOrExcluded: number;
                readonly rejected: number;
                readonly duplicateRequests: number;
                readonly runsWithoutUsage: number;
            };
        };
    };
    readonly cohorts: {
        readonly templates: readonly InsightsTemplateCohort[];
        readonly roles: readonly InsightsRoleCohort[];
        readonly models: readonly InsightsModelCohort[];
    };
    readonly runs: readonly unknown[];
    readonly recommendations: readonly InsightsRecommendation[];
    readonly caveats: readonly InsightsCaveat[];
}
export interface InsightsEvidence {
    readonly tracing: {
        readonly enabled: boolean;
        readonly recordsScanned: number;
        readonly recordsUsed: number;
        readonly truncated: boolean;
    };
    readonly usage: {
        readonly enabled: boolean;
        readonly requestsUsed: number;
        readonly costNotice: string | null;
    };
    readonly ratesConfigured: boolean;
}
export interface InsightsSaveReceipt {
    readonly ok: true;
    readonly teamId: string;
    readonly archived: boolean;
    readonly readOnlySource: true;
    readonly advisoryOnly: true;
    readonly revision: number;
    readonly savedAtMs: number;
    readonly digest: {
        readonly algorithm: string;
        readonly value: string;
    };
    readonly bytes: number;
    readonly evidence: InsightsEvidence;
}
export type InsightsResult = {
    readonly kind: 'current';
    readonly report: InsightsReport;
    readonly evidence: InsightsEvidence;
    readonly archived: boolean;
    readonly generatedAtMs: number;
} | {
    readonly kind: 'stored';
    readonly report: InsightsReport;
    readonly revision: number;
    readonly savedAtMs: number;
    readonly digest: {
        readonly algorithm: string;
        readonly value: string;
    };
    readonly archived: boolean;
};
export declare function fetchInsights(scope: HubScope, options?: {
    view?: 'current' | 'stored';
    minSamples?: number;
}, fetchImpl?: HubFetch, signal?: AbortSignal): Promise<InsightsResult>;
export declare function snapshotInsights(scope: HubScope, minSamples?: number, fetchImpl?: HubFetch): Promise<InsightsSaveReceipt>;
export declare function formatRate(rate: number | null | undefined): string;
export declare function formatUsd(cost: Pick<InsightsCost, 'valueUsd' | 'exactUsd' | 'isBilled'>): string;
export interface AuditVerificationIssue {
    readonly code: string;
    readonly severity: 'tamper' | 'warning';
    readonly segment: string;
    readonly line?: number;
    readonly seq?: number;
    readonly detail: string;
}
export interface AuditHead {
    readonly seq?: number;
    readonly hash?: string;
    readonly count?: number;
}
export interface AuditVerification {
    readonly ok: boolean;
    readonly status: 'empty' | 'legacy' | 'intact' | 'tampered';
    readonly algorithm: string;
    readonly segments: number;
    readonly records: number;
    readonly chained: number;
    readonly unchained: number;
    readonly issues: readonly AuditVerificationIssue[];
    readonly note?: string;
    readonly head?: AuditHead;
    readonly anchorHead?: AuditHead;
}
export interface AuditVerificationEnvelope {
    readonly schema: 'agent-teams-security-audit-verification';
    readonly version: number;
    readonly generatedAtMs: number;
    readonly ok: boolean;
    readonly status: AuditVerification['status'];
    readonly algorithm: string;
    readonly verification: AuditVerification;
}
export declare function fetchAuditVerification(scope: HubScope, fetchImpl?: HubFetch, signal?: AbortSignal): Promise<AuditVerificationEnvelope>;
export type ReceiptStatus = 'pending' | 'committed' | 'unknown' | 'rolled_back';
export type ReceiptOperation = 'modify' | 'create' | 'delete';
export interface ReceiptImagePresent {
    readonly exists: true;
    readonly sha256: string;
    readonly size: number;
}
export interface ReceiptImageAbsent {
    readonly exists: false;
}
export type ReceiptImage = ReceiptImagePresent | ReceiptImageAbsent;
export interface RecoveryReceipt {
    readonly id: string;
    readonly operation: ReceiptOperation;
    readonly target: string;
    readonly status: ReceiptStatus;
    readonly preImage: ReceiptImage;
    readonly postImage?: ReceiptImage;
    readonly expectedPostImage?: ReceiptImage;
    readonly note?: string;
    readonly preparedAt: number;
    readonly updatedAt: number;
    readonly unknownReason?: string;
    readonly restoreCount: number;
    readonly restoreAvailable: boolean;
    readonly requiresForce: boolean;
}
export interface RecoveryClassification {
    readonly surface: string;
    readonly tracked: boolean;
    readonly reversible: boolean;
    readonly rollbackAvailable: boolean;
    readonly evidence: string;
    readonly reason: string;
}
export interface RecoveryBoundary {
    readonly trackedSurfaces: readonly string[];
    readonly nonReversibleSurfaces: readonly string[];
    readonly statement: string;
}
export interface RecoverySnapshot {
    readonly schema: 'agent-teams-recovery-snapshot';
    readonly version: number;
    readonly generatedAt: number;
    readonly teamId: string;
    readonly scope: {
        readonly kind: 'primary' | 'worktree';
        readonly worktreeId: string | null;
        readonly root?: string;
    };
    readonly journal: {
        readonly status: 'empty' | 'valid' | 'corrupt';
        readonly generation: number;
        readonly revisionDigest: string | null;
        readonly receiptCount: number;
        readonly pendingReceiptIds: readonly string[];
        readonly reason?: string;
    };
    readonly receipts: readonly RecoveryReceipt[];
    readonly unconfirmedReceiptIds: readonly string[];
    readonly checkpoint: {
        readonly status: string;
        readonly reason?: string;
        readonly generation?: number;
        readonly createdAt?: number;
    };
    readonly gitCheckpoints: {
        readonly status: 'empty' | 'valid' | 'unavailable';
        readonly reason?: string;
        readonly entries: readonly {
            readonly worktreeId: string;
            readonly commit: string;
            readonly committed: boolean;
            readonly recordedAt: number;
        }[];
    };
    readonly classifications: readonly RecoveryClassification[];
    readonly boundary: RecoveryBoundary;
    readonly managedTools: readonly string[];
    readonly hooksInstalled: boolean;
    readonly note?: string;
}
export interface RecoveryRollbackItem {
    readonly receiptId: string;
    readonly status: 'restored' | 'already_at_pre_image' | 'already_rolled_back' | 'refused';
    readonly changed: boolean;
    readonly code?: string;
    readonly message?: string;
}
export interface RecoveryRollbackResult {
    readonly schema: 'agent-teams-recovery-rollback-result';
    readonly version: number;
    readonly generatedAt: number;
    readonly ok: boolean;
    readonly status: 'completed' | 'not_found' | 'refused';
    readonly code?: string;
    readonly error?: string;
    readonly force: boolean;
    readonly results: readonly RecoveryRollbackItem[];
    readonly boundary: RecoveryBoundary;
}
export declare function fetchRecoverySnapshot(scope: RecoveryScope, fetchImpl?: HubFetch, signal?: AbortSignal): Promise<RecoverySnapshot>;
export declare function parseRollbackResult(raw: unknown): RecoveryRollbackResult;
export declare function selectableReceipt(receipt: RecoveryReceipt): boolean;
export declare function rollbackReceipts(scope: RecoveryScope, receiptIds: readonly string[], force: boolean, fetchImpl?: HubFetch): Promise<{
    httpStatus: number;
    result: RecoveryRollbackResult;
}>;
export declare function receiptBaseline(receipt: RecoveryReceipt): 'observed' | 'declared' | 'none';
export declare function receiptImageLabel(image: ReceiptImage | undefined): string;
