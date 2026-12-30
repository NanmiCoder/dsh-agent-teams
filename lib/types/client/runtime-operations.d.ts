/** Typed, read-only-first client for AgentTeams runtime operations and security snapshots. */
import type { AgentTeamsTranslate } from './locales.ts';
import type { AgentTeamsLocaleKey } from './locales.ts';
export declare const OPERATIONS_ROUTE = "/plugins/dsh-agent-teams/operations";
export declare const SECURITY_ROUTE = "/plugins/dsh-agent-teams/security";
export declare const OPERATIONS_POLL_MS = 5000;
export declare const SECURITY_POLL_MS = 10000;
export declare const INTEGRATION_TARGET_MAX_LENGTH = 256;
export type BudgetReason = 'token' | 'cost' | 'wall' | 'stalled';
export type BudgetState = 'ok' | 'warning' | 'exhausted';
export type MemberPhase = 'active' | 'completed' | 'failed' | 'cancelled';
export type OperationsErrorCode = string;
export interface BudgetLimits {
    readonly maxTokens: number | null;
    readonly maxCostUsd: number | null;
    readonly maxWallTimeMs: number | null;
    readonly stallTimeoutMs: number | null;
    readonly stallGraceMs: number;
    readonly warningRatio: number;
}
export interface BudgetCost {
    readonly kind: 'estimate';
    readonly estimatedUsd: number | null;
    readonly exactUsd: string | null;
    readonly limitUsd: number | null;
    readonly complete: boolean;
    readonly unpricedTokens: number;
}
export interface BudgetUsage {
    readonly totalTokens: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly models: readonly {
        readonly model: string;
        readonly totalTokens: number;
    }[];
    readonly eventCount: number;
    readonly duplicateEventsIgnored: number;
    readonly lastModel: string | null;
}
export interface BudgetTiming {
    readonly startedAtMs: number;
    readonly observedAtMs: number;
    readonly wallTimeMs: number;
    readonly lastProgressAtMs: number;
    readonly sinceLastProgressMs: number;
    readonly lastHeartbeatAtMs: number | null;
    readonly sinceLastHeartbeatMs: number | null;
    readonly terminalAtMs: number | null;
}
export interface MemberBudgetRecord {
    readonly memberId: string;
    readonly taskId: string | null;
    readonly phase: MemberPhase;
    readonly terminal: boolean;
    readonly epoch: number;
    readonly state: BudgetState;
    readonly reasons: readonly BudgetReason[];
    readonly exhaustedReasons: readonly BudgetReason[];
    readonly warningReasons: readonly BudgetReason[];
    readonly budget: BudgetLimits;
    readonly usage: BudgetUsage;
    readonly cost: BudgetCost;
    readonly timing: BudgetTiming;
}
export interface BudgetStopProposal {
    readonly id: string;
    readonly memberId: string;
    readonly taskId: string | null;
    readonly reasons: readonly BudgetReason[];
    readonly proposedAtMs: number;
}
export interface BudgetActionError {
    readonly id: string;
    readonly message: string;
}
export interface BudgetEnforcement {
    readonly intervalMs: number;
    readonly lastTickAtMs: number | null;
    readonly lastTickError: string | null;
    readonly executedActionIds: readonly string[];
    readonly actionErrors: readonly BudgetActionError[];
}
export interface BudgetsSnapshot {
    readonly configured: boolean;
    readonly generatedAtMs: number;
    readonly nowMs: number;
    readonly members: readonly MemberBudgetRecord[];
    readonly proposals: readonly BudgetStopProposal[];
    readonly summary: {
        readonly ok: number;
        readonly warning: number;
        readonly exhausted: number;
        readonly terminal: number;
    };
    readonly enforcement: BudgetEnforcement;
}
export type WorktreeRecordState = 'provisioning' | 'ready' | 'failed' | 'cleanup_pending' | 'removed';
export interface WorktreeIntegrationRecord {
    readonly at: string;
    readonly targetBranch: string;
    readonly previousTargetCommit: string;
    readonly sourceCommit: string;
    readonly newTargetCommit: string;
    readonly strategy: 'fast_forward' | 'merge';
}
export interface WorktreeRecordView {
    readonly id: string;
    readonly memberId: string;
    readonly name: string | null;
    readonly taskId: string | null;
    readonly branch: string;
    readonly baseCommit: string;
    readonly headCommit: string | null;
    readonly state: WorktreeRecordState;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly integrations: readonly WorktreeIntegrationRecord[];
    readonly lastError: string | null;
}
export interface WorktreeFileChangeView {
    readonly path: string;
    readonly staged: boolean;
    readonly unstaged: boolean;
    readonly untracked: boolean;
    readonly conflicted: boolean;
}
export interface WorktreeStatusView {
    readonly worktreeId: string;
    readonly branch: string;
    readonly headCommit: string;
    readonly aheadOfBase: number;
    readonly clean: boolean;
    readonly stagedCount: number;
    readonly unstagedCount: number;
    readonly untrackedCount: number;
    readonly conflicted: readonly string[];
    readonly changedFiles: readonly string[];
    readonly changes: readonly WorktreeFileChangeView[];
}
export interface WorktreeEntryView {
    readonly record: WorktreeRecordView;
    readonly memberName: string;
    readonly status: WorktreeStatusView | null;
    readonly statusErrorCode: string | null;
}
export interface WorktreeRecoveryView {
    readonly checkedAt: string;
    readonly entries: number;
    readonly issues: number;
}
export interface WorktreesSnapshot {
    readonly enabled: boolean;
    readonly enabledInRepository: boolean;
    readonly selection: 'all' | 'explicit' | 'disabled';
    readonly selectedMembers: readonly string[];
    readonly entries: readonly WorktreeEntryView[];
    readonly recovery: WorktreeRecoveryView | null;
}
export interface OperationsSnapshot {
    readonly version: 1;
    readonly teamId: string;
    readonly generatedAtMs: number;
    readonly budgets: BudgetsSnapshot;
    readonly worktrees: WorktreesSnapshot;
}
export type IntegrationPlanStatus = 'up_to_date' | 'fast_forward' | 'merge' | 'conflict';
export type IntegrationBlockReason = 'target_checked_out' | 'conflict';
export interface IntegrationPlanView {
    readonly worktreeId: string;
    readonly memberId: string;
    readonly sourceBranch: string;
    readonly sourceRef: string;
    readonly sourceCommit: string;
    readonly targetBranch: string;
    readonly targetRef: string;
    readonly targetCommit: string;
    readonly targetCheckedOut: boolean;
    readonly status: IntegrationPlanStatus;
    readonly conflicts: readonly string[];
    readonly fastForwardCommit: string | null;
    readonly applicable: boolean;
    readonly reason?: IntegrationBlockReason;
}
export interface IntegrationResultView extends IntegrationPlanView {
    readonly applied: boolean;
    readonly previousTargetCommit: string;
    readonly newTargetCommit?: string;
    readonly strategy?: 'fast_forward' | 'merge';
}
export type AuditEventType = 'tool_attempt' | 'tool_allowed' | 'tool_failed' | 'tool_denied' | 'approval_requested' | 'approval_allowed' | 'approval_rejected' | 'approval_cancelled' | 'approval_unavailable';
export type AuditRisk = 'read_only' | 'coordination' | 'shell' | 'filesystem_write' | 'network' | 'code_execution' | 'unknown';
/** Metadata-only projection of a host audit record. Identifiers and unknown fields are deliberately dropped. */
export interface AuditEventView {
    readonly ts: string;
    readonly type: AuditEventType;
    readonly mode: 'standard' | 'hardened' | null;
    readonly memberName: string;
    readonly tool: string;
    readonly risk: AuditRisk | null;
    readonly approvalRequired: boolean | null;
    readonly code: string;
    readonly reason: string;
}
export interface SandboxView {
    readonly status: 'available' | 'unavailable' | 'error';
    readonly runner: string;
    readonly enforcement: 'full' | 'partial' | null;
    readonly sandboxServiceMounted: boolean;
    readonly sandboxPolicyServiceMounted: boolean;
    readonly filesystemConfinementAvailable: boolean;
    readonly shellConfinementAvailable: boolean;
    readonly configuredMemberMode: 'read-only' | 'workspace-write' | 'danger-full-access';
    readonly guarantees: string;
    readonly note: string;
}
export interface SecurityAuditView {
    readonly retention: string;
    readonly events: readonly AuditEventView[];
    readonly stored: number;
    readonly truncated: boolean;
    readonly teamOnly: true;
}
export interface SecuritySnapshotView {
    readonly ok: true;
    readonly mode: 'standard' | 'hardened';
    readonly hardened: boolean;
    readonly sandbox: SandboxView;
    readonly audit: SecurityAuditView;
    readonly limitations: readonly string[];
}
/** Typed failure without raw server prose; only a bounded machine code and HTTP status cross the UI boundary. */
export declare class OperationsRequestError extends Error {
    readonly code: OperationsErrorCode;
    readonly status?: number;
    constructor(code: OperationsErrorCode, status?: number);
}
type FetchImpl = typeof fetch;
export declare function parseOperationsSnapshot(raw: unknown): OperationsSnapshot;
export declare function parseSecuritySnapshot(raw: unknown): SecuritySnapshotView;
export declare function fetchOperationsSnapshot(input: {
    readonly sessionId: string;
    readonly teamId: string;
    readonly fetchImpl?: FetchImpl;
}): Promise<OperationsSnapshot>;
export declare function fetchSecuritySnapshot(input: {
    readonly sessionId: string;
    readonly teamId: string;
    readonly limit?: number;
    readonly fetchImpl?: FetchImpl;
}): Promise<SecuritySnapshotView>;
export type OperationsActionInput = {
    readonly sessionId: string;
    readonly teamId: string;
    readonly worktreeId: string;
};
export declare function postPlanIntegration(input: OperationsActionInput & {
    readonly target: string;
    readonly fetchImpl?: FetchImpl;
}): Promise<IntegrationPlanView>;
/** Applies a previously reviewed plan pinned to its expected target commit. Never called from render. */
export declare function postIntegrateWorktree(input: OperationsActionInput & {
    readonly target: string;
    readonly expectedTargetCommit: string;
    readonly expected: IntegrationPlanView;
    readonly fetchImpl?: FetchImpl;
}): Promise<IntegrationResultView>;
export declare function asOperationsError(error: unknown): OperationsRequestError;
export declare function operationsErrorIsAmbiguous(code: OperationsErrorCode, status?: number): boolean;
export type IntegrationTargetProblem = 'targetRequired' | 'targetTooLong' | 'targetControlCharacters';
export declare function validateIntegrationTarget(value: string): IntegrationTargetProblem | null;
export declare function memberBudgetRecord(snapshot: BudgetsSnapshot | undefined, memberId: string): MemberBudgetRecord | undefined;
export declare function worktreeEntriesForMember(worktrees: WorktreesSnapshot | undefined, memberName: string): WorktreeEntryView[];
export declare function auditEventsForMember(events: readonly AuditEventView[], memberName: string): AuditEventView[];
export declare function operationErrorKey(code: string): AgentTeamsLocaleKey;
export declare function formatOperationsError(t: AgentTeamsTranslate, error: Pick<OperationsRequestError, 'code' | 'status'>): string;
export declare function budgetReasonKey(reason: BudgetReason): AgentTeamsLocaleKey;
export declare function budgetStateKey(state: BudgetState): AgentTeamsLocaleKey;
export declare function memberPhaseKey(phase: MemberPhase): AgentTeamsLocaleKey;
export declare function worktreeRecordStateKey(state: WorktreeRecordState): AgentTeamsLocaleKey;
export declare function auditTypeKey(type: AuditEventType): AgentTeamsLocaleKey;
export declare function auditRiskKey(risk: AuditRisk): AgentTeamsLocaleKey;
export declare function sandboxModeKey(mode: SandboxView['configuredMemberMode']): AgentTeamsLocaleKey;
export declare function planStatusKey(status: IntegrationPlanStatus): AgentTeamsLocaleKey;
export declare function strategyKey(strategy: 'fast_forward' | 'merge'): AgentTeamsLocaleKey;
/** Integer counts stay exact (no compact rounding) because they are compared with explicit budgets. */
export declare function formatOperationsCount(value: number): string;
export declare function formatOperationsDuration(ms: number): string;
export declare function formatOperationsTime(value: string | number | null | undefined): string;
/** Formats USD only for an explicit priced estimate; never turns an absent rate into $0. */
export declare function formatEstimatedUsd(cost: Pick<BudgetCost, 'estimatedUsd' | 'exactUsd'>): string | null;
/** Non-clamped percentage for a limit meter, or null when no finite positive limit exists. */
export declare function budgetPercent(used: number, limit: number | null): number | null;
export declare function sandboxWarningKind(sandbox: Pick<SandboxView, 'status' | 'enforcement' | 'configuredMemberMode'>): 'unavailable' | 'error' | 'partial' | 'danger' | 'none';
export {};
