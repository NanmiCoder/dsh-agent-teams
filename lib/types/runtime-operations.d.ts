import type { ToolsConfig } from './tools.ts';
import type { TeamMember, TeamState } from './types.ts';
import { type ResourceGovernorConfig, type GovernanceSnapshot, type GovernanceTickResult, type MemberOutcome, type BudgetActionProposal } from './resource-governor.ts';
import { type GitWorktreeEngineConfig, type WorktreeRecord, type WorktreeStatus, type RecoveryReport, type CheckpointResult, type IntegrationPlan, type IntegrationResult, type CleanupResult } from './worktree-isolation.ts';
import { type WorktreeWorkspaceBinding } from './workspace-identity.ts';
import { IntegrationQueue, type IntegrationQueueItem, type EnqueueIntegrationRequest, type ApproveIntegrationRequest, type IntegrationApproval, type AgentDiff, type PullRequestDraft, type IntegrationFaultHooks, type IntegrationCheckDefinition } from './integration-queue.ts';
import type { RepositoryLockOptions } from './worktree-isolation.ts';
export declare const OPERATIONS_SIDECAR_VERSION: 1;
export declare const OPERATIONS_GOVERNANCE_FILE = "operations-governance.json";
/** Plugin worktree settings. `enabled` defaults to false; an omitted `members` means all active members. */
/** Local review queue policy nested under worktrees.integration. Approval is always explicit. */
export interface RuntimeIntegrationConfig {
    readonly targetBranch?: string;
    readonly checks?: readonly IntegrationCheckDefinition[];
    readonly queueLock?: RepositoryLockOptions;
    readonly maxCheckOutputChars?: number;
    readonly faultHooks?: IntegrationFaultHooks;
}
export interface RuntimeWorktreesConfig extends Omit<GitWorktreeEngineConfig, 'repositoryRoot'> {
    readonly enabled?: boolean;
    /** Member display names selected for automatic provisioning. Omit to select every member when enabled; [] selects none. */
    readonly members?: readonly string[];
    /** Ordered approval queue settings. Defaults to targetBranch main and no checks. */
    readonly integration?: RuntimeIntegrationConfig;
}
export interface IntegrationRuntimeSnapshot {
    readonly enabled: boolean;
    readonly generatedAtMs: number;
    readonly items: readonly IntegrationQueueItem[];
}
export interface IntegrationItemInput extends OperationsWorkspaceInput {
    readonly itemId: string;
}
export interface IntegrationEnqueueInput extends OperationsWorkspaceInput, EnqueueIntegrationRequest {
}
export type IntegrationApproveInput = OperationsWorkspaceInput & Omit<ApproveIntegrationRequest, 'approver'> & {
    readonly itemId: string;
    readonly approver: string;
};
export interface IntegrationIntegrateInput extends IntegrationItemInput {
    readonly approvalId: string;
}
export interface IntegrationQueueView {
    readonly enabled: true;
    readonly queue: IntegrationQueue;
    readonly team: TeamState;
}
export interface RuntimeOperationsConfig {
    /** Plugin team-state directory name, relative to the primary workspace. */
    readonly stateDir?: string;
    readonly budgets?: ResourceGovernorConfig;
    readonly worktrees?: RuntimeWorktreesConfig;
    /** Periodic telemetry/tick interval. Default 2000 ms, minimum 50 ms. */
    readonly pollIntervalMs?: number;
}
export declare class RuntimeOperationsError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(code: string, message: string, status?: number, options?: ErrorOptions);
}
export interface MemberTokenTotals {
    readonly uncachedInputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
}
export interface RuntimeWorktreeCheckpointEvent {
    readonly teamId: string;
    readonly workspace: string;
    readonly worktreeId: string;
    readonly memberId: string;
    readonly commit: string;
    readonly committed: boolean;
}
export interface RuntimeOperationsDeps {
    /** Read live host token projections for one child session. Must not synthesize usage. */
    readonly readTokenTotals: (memberId: string) => Promise<MemberTokenTotals | undefined>;
    /** Stop only the member named by a governor action proposal. Assigned after runtime construction. */
    readonly stopMember?: (action: BudgetActionProposal, teamId: string, memberName: string, workspace: string) => Promise<void>;
    readonly warn?: (message: string) => void;
    readonly now?: () => number;
    /** Observe a successful worktree checkpoint; observers must never change or block its returned result. */
    readonly onWorktreeCheckpoint?: (event: RuntimeWorktreeCheckpointEvent) => void | Promise<void>;
}
export interface RuntimeEnforcementView {
    readonly intervalMs: number;
    readonly lastTickAtMs?: number;
    readonly lastTickError?: string;
    readonly executedActionIds: readonly string[];
    readonly actionErrors: Readonly<Record<string, string>>;
}
export interface BudgetRuntimeSnapshot {
    readonly configured: boolean;
    readonly generatedAtMs: number;
    readonly governance: GovernanceSnapshot;
    readonly enforcement: RuntimeEnforcementView;
}
export interface RuntimeWorktreeEntry {
    readonly record: WorktreeRecord;
    readonly memberName: string;
    readonly status: WorktreeStatus | null;
    readonly statusError?: {
        readonly code: string;
        readonly message: string;
    };
}
export interface WorktreeRuntimeSnapshot {
    readonly enabled: boolean;
    readonly selection: 'all' | 'explicit' | 'disabled';
    readonly selectedMembers: readonly string[];
    readonly entries: readonly RuntimeWorktreeEntry[];
    readonly recovery: RecoveryReport | null;
    readonly enabledInRepository: boolean;
}
export interface OperationsRuntimeSnapshot {
    readonly version: 1;
    readonly teamId: string;
    readonly generatedAtMs: number;
    readonly budgets: BudgetRuntimeSnapshot;
    readonly worktrees: WorktreeRuntimeSnapshot;
}
export interface OperationsWorkspaceInput {
    workspace: string;
    teamId: string;
}
export interface BudgetSnapshotInput extends OperationsWorkspaceInput {
    nowMs?: number;
}
export interface WorktreeSnapshotInput extends OperationsWorkspaceInput {
    includeRemoved?: boolean;
}
export interface WorktreeTargetInput extends OperationsWorkspaceInput {
    worktreeId?: string;
    memberName?: string;
}
export interface CheckpointWorktreeInput extends WorktreeTargetInput {
    message?: string;
}
export interface IntegrationPlanInput extends WorktreeTargetInput {
    target: string;
    expectedTargetCommit?: string;
}
export interface IntegrateWorktreeInput extends IntegrationPlanInput {
    message?: string;
}
export interface CleanupWorktreeInput extends WorktreeTargetInput {
    force?: boolean;
}
export interface TickGovernanceInput extends OperationsWorkspaceInput {
    nowMs?: number;
    enforce?: boolean;
}
/** Stable logical owner key for a selected member. The durable child session id is bound separately after spawn. */
export declare function worktreeOwnerKey(teamId: string, memberName: string): string;
/** Runtime coordinator; exported for direct contract tests in addition to the plugin runtime. */
export declare class RuntimeOperations {
    readonly config: RuntimeOperationsConfig;
    readonly intervalMs: number;
    private readonly deps;
    private readonly now;
    private readonly teams;
    private readonly loading;
    private readonly engines;
    private readonly recoveries;
    private timer;
    private polling;
    private disposed;
    readonly budgetsConfigured: boolean;
    readonly worktreesEnabled: boolean;
    constructor(config: RuntimeOperationsConfig, deps: RuntimeOperationsDeps);
    /** Start periodic telemetry polling and member-scoped budget enforcement. */
    start(): void;
    dispose(): void;
    private runtimeState;
    private teamInput;
    private stateRoot;
    private persist;
    private persistIfChanged;
    private isSelected;
    private openTaskFor;
    /** Register or reset a member's budget epoch when a dispatch/new attempt begins. */
    onMemberDispatch(workspaceInput: string, teamId: string, member: TeamMember, attemptId?: string): Promise<void>;
    /** Register the durable child id after the host spawns an isolated member. */
    onMemberSpawned(workspaceInput: string, teamId: string, member: TeamMember, attemptId?: string): Promise<void>;
    /** Translate genuine host liveness/turn transitions into heartbeat/progress or terminal settlement. */
    onMemberStatus(workspaceInput: string, teamId: string, memberId: string, status: 'running' | 'idle' | string): Promise<void>;
    /** Explicit stop/cancel control succeeded for this member. */
    onMemberSettled(workspaceInput: string, teamId: string, memberName: string, outcome: MemberOutcome): Promise<void>;
    private collectUsage;
    private pollState;
    /** Deterministic on-demand telemetry collection, tick and member-scoped enforcement. */
    tickGovernance(input: TickGovernanceInput): Promise<{
        governance: GovernanceTickResult;
        enforcedActionIds: readonly string[];
    }>;
    private pollAll;
    private hasGovernedMember;
    private enforcementView;
    /** Read-only budget view; never proposes or performs a stop. */
    budgetSnapshot(input: BudgetSnapshotInput): Promise<BudgetRuntimeSnapshot>;
    private engineFor;
    private bindRecovered;
    /** Provision/reuse a selected member's worktree. Unselected members keep the primary cwd. */
    ensureMemberWorktree(workspaceInput: string, team: TeamState, member: TeamMember): Promise<{
        record: WorktreeRecord;
        binding: WorktreeWorkspaceBinding;
    } | undefined>;
    /** Persist the host-allocated child session id in the durable workspace binding. */
    bindChildMember(workspaceInput: string, binding: WorktreeWorkspaceBinding, memberId: string): WorktreeWorkspaceBinding;
    private integrationFor;
    /** Only worktrees whose stable owner key belongs to this team are addressable through its routes. */
    private teamOwnsIntegrationOwner;
    private requireIntegrationItem;
    /** Team-scoped read-only queue inventory. Disabled worktrees report inert state without creating a queue. */
    integrationSnapshot(input: OperationsWorkspaceInput): Promise<IntegrationRuntimeSnapshot>;
    integrationGet(input: IntegrationItemInput): Promise<IntegrationQueueItem>;
    integrationDiff(input: IntegrationItemInput): Promise<AgentDiff>;
    integrationDraft(input: IntegrationItemInput): Promise<PullRequestDraft>;
    integrationEnqueue(input: IntegrationEnqueueInput): Promise<IntegrationQueueItem>;
    integrationRefresh(input: IntegrationItemInput): Promise<IntegrationQueueItem>;
    integrationWithdraw(input: IntegrationItemInput): Promise<IntegrationQueueItem>;
    /** Rebase the item onto the target on a throwaway worktree and run configured checks. Never mutates the primary checkout. */
    integrationPrepareProof(input: IntegrationItemInput): Promise<IntegrationQueueItem>;
    /** Explicit owner approval; the route supplies attribution, never the request body. */
    integrationApprove(input: IntegrationApproveInput): Promise<IntegrationApproval>;
    integrationIntegrate(input: IntegrationIntegrateInput): Promise<IntegrationQueueItem>;
    /** Read-only worktree inventory plus live statuses; never cleans or integrates. */
    worktreeSnapshot(input: WorktreeSnapshotInput): Promise<WorktreeRuntimeSnapshot>;
    /** Combined GUI/API snapshot for budgets, worktrees and recovery diagnostics. */
    operationsSnapshot(input: WorktreeSnapshotInput & {
        nowMs?: number;
    }): Promise<OperationsRuntimeSnapshot>;
    private targetedRecord;
    checkpointWorktree(input: CheckpointWorktreeInput): Promise<CheckpointResult>;
    prepareWorktreeIntegration(input: IntegrationPlanInput): Promise<IntegrationPlan>;
    integrateWorktree(input: IntegrateWorktreeInput): Promise<IntegrationResult>;
    cleanupWorktree(input: CleanupWorktreeInput): Promise<CleanupResult>;
    recoverWorktrees(input: OperationsWorkspaceInput): Promise<RecoveryReport>;
}
/** Build runtime operations from plugin ToolsConfig. Throws synchronously for invalid budgets/worktree options. */
export declare function createRuntimeOperations(config: ToolsConfig & {
    operationsConfig?: RuntimeOperationsConfig;
}, deps: RuntimeOperationsDeps): RuntimeOperations;
