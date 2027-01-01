/**
 * The `agent_teams_*` model-facing tools.
 *
 * The captain (the agent that created the team) orchestrates: members are
 * continuable subagents it spawns and wakes. Members share the same tools and
 * drive their own task state, mirroring the Claude Code AgentTeams flow:
 * create team → add members → create tasks with dependencies → claim/assign →
 * work → report → status → delete.
 * @module dsh-agent-teams/tools
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { RuntimeObservability, type ObservabilityConfig } from './runtime-observability.ts';
import { ControlCenter } from './control-center.ts';
import { type FallbackPolicySnapshot, type MemberFallbackPolicyView } from './fallback-policy.ts';
import { type DirectMessageResult, type MemberModelChangeInput, type PauseTeamResult, type ResumeTeamResult, type SwitchTeamModelsResult } from './runtime-control.ts';
import type { ModelSwitchRequest } from './members.ts';
import { type MemberToolPolicy } from './tool-policies.ts';
import type { ArtifactSnapshot, TaskPriority } from './types.ts';
import { type TeamState, type TeamTask } from './types.ts';
import type { TeamTemplateView } from './team-templates.ts';
import { type AgentControlSnapshot, type RetryMemberResult, type RetryTaskResult, type StopMemberResult } from './agent-controls.ts';
import { type SecuritySnapshot, type TeamSecurityConfig, type TeamSecurityRuntime } from './team-security.ts';
import { type RecoveryRuntime } from './recovery-hooks.ts';
import { type SupervisionAction, type SupervisionActionResult, type SupervisionSnapshot } from './human-supervision.ts';
import { type BudgetSnapshotInput, type CheckpointWorktreeInput, type CleanupWorktreeInput, type IntegrationPlanInput, type IntegrateWorktreeInput, type IntegrationRuntimeSnapshot, type IntegrationItemInput, type IntegrationEnqueueInput, type IntegrationApproveInput, type IntegrationIntegrateInput, type OperationsRuntimeSnapshot, type RuntimeOperationsConfig, type RuntimeWorktreesConfig } from './runtime-operations.ts';
import type { AgentDiff, IntegrationApproval, IntegrationQueueItem, PullRequestDraft } from './integration-queue.ts';
import type { ResourceGovernorConfig } from './resource-governor.ts';
import type { CheckpointResult, CleanupResult, IntegrationPlan, IntegrationResult, RecoveryReport } from './worktree-isolation.ts';
export { steerCaptainReport } from './members.ts';
/** Resolved plugin config consumed by the tools. */
export interface ToolsConfig {
    /** State directory name under the captain's workspace. */
    stateDir: string;
    /** Member subagent provider name. */
    memberProvider: string;
    /** Optional member model override. */
    memberModel?: string;
    /** Optional member LLM provider, paired with `memberModel` (issue #189). */
    memberLlmProvider?: string;
    /** Prompt injected into member personas and assignments. */
    executionPrompt?: string;
    /** Plugin fallback route. */
    fallback?: import('./profiles.ts').TeamModelFallbackConfig;
    /** Member delegation depth cap. */
    memberMaxDepth?: number;
    /** Team size cap (members). */
    maxMembers: number;
    /** Bounded automatic retries after a terminal transient member failure. */
    maxTaskRetries?: number;
    /** Exponential backoff initial delay in milliseconds. */
    retryBaseDelayMs?: number;
    /** Maximum delay for one retry in milliseconds. */
    retryMaxDelayMs?: number;
    /** Running-task cap; 0 keeps legacy unlimited behavior. */
    maxConcurrentTasks?: number;
    /** Named team profiles from the active DSH profile. */
    profiles: Record<string, import('./profiles.ts').TeamProfileConfig>;
    /** Owner-declared reusable member tool policies, keyed by policy id (#59). */
    toolPolicies: Record<string, MemberToolPolicy>;
    /** Optional override for the persistent template store file (defaults to `<DSH_HOME>/agent-teams/templates.json`). */
    templateStorePath?: string;
    /** Member tool security mode and sandbox preference. Defaults to standard (legacy policy filters only). */
    security?: TeamSecurityConfig;
    /** Optional per-team/member resource budgets. Omitted means unlimited and observational only. */
    budgets?: ResourceGovernorConfig;
    /** Optional selected-member Git worktree isolation. Omitted/disabled keeps the primary checkout. */
    worktrees?: RuntimeWorktreesConfig;
    /** Operations polling settings; defaults to 2000 ms. */
    operations?: RuntimeOperationsConfig;
    /** v0.4 runtime observability: correlated traces and durable team/project/day usage budgets. Disabled by default. */
    observability?: ObservabilityConfig;
}
/** Browser/UI mutations allowed while a plan is waiting for approval. */
export type StagedPlanMutation = {
    action: 'update_member';
    memberName: string;
    role?: string | null;
    provider: string;
    model: string;
    reasoningEffort?: string | null;
    executionPrompt?: string | null;
    /** Selected tool-policy id; an empty string clears it back to no policy. */
    toolPolicy?: string;
} | {
    action: 'update_task';
    taskId: string;
    subject: string;
    description?: string | null;
    assignee?: string | null;
    dependencies: string[];
} | {
    action: 'add_task';
    subject: string;
    description?: string | null;
    assignee?: string | null;
    dependencies: string[];
} | {
    action: 'remove_task';
    taskId: string;
} | {
    action: 'remove_member';
    memberName: string;
};
/** Runtime bridge shared by model-facing tools and the Web staging/control surfaces. */
export interface AgentTeamsRuntime {
    isPendingMember(agent: Agent): boolean;
    updateStagedPlan(captain: Agent, teamId: string, mutation: StagedPlanMutation, signal?: AbortSignal): Promise<TeamState>;
    updateStagedPlanBatch(captain: Agent, teamId: string, mutations: readonly StagedPlanMutation[], signal?: AbortSignal): Promise<TeamState>;
    approveStagedTeam(captain: Agent, teamId: string, signal?: AbortSignal): Promise<{
        teamId: string;
        members: number;
        tasks: number;
    }>;
    continueStagedPlanning(captain: Agent, teamId: string): Promise<{
        teamId: string;
        alreadyWaiting: boolean;
    }>;
    discardStagedTeam(captain: Agent, teamId: string): Promise<{
        teamId: string;
    }>;
    pauseTeam(input: {
        workspace: string;
        teamId: string;
        captain?: Agent;
        expectedRevision?: number;
        signal?: AbortSignal;
    }): Promise<PauseTeamResult>;
    resumeTeam(input: {
        workspace: string;
        teamId: string;
        captain?: Agent;
        expectedRevision?: number;
        requestId?: string;
        reason?: string;
        signal?: AbortSignal;
    }): Promise<ResumeTeamResult>;
    switchModels(input: {
        workspace: string;
        teamId: string;
        captain?: Agent;
        expectedRevision?: number;
        captainModel?: ModelSwitchRequest;
        members?: readonly MemberModelChangeInput[];
        signal?: AbortSignal;
    }): Promise<SwitchTeamModelsResult>;
    sendDirectMessage(input: {
        workspace: string;
        teamId: string;
        captain?: Agent;
        to: string;
        content: string;
        requestId?: string;
        signal?: AbortSignal;
    }): Promise<DirectMessageResult>;
    /** Durable per-member pause state, task readiness including human review, and bounded metadata audit. */
    supervisionState(input: {
        workspace: string;
        teamId: string;
    }): Promise<SupervisionSnapshot>;
    /** Human supervision mutations. Actor is attributed by the authenticated calling surface, never by free-form input content. */
    supervision(input: SupervisionRuntimeInput): Promise<SupervisionRuntimeResult>;
    stopMember(input: StopMemberRuntimeInput): Promise<StopMemberResult>;
    retryTask(input: RetryTaskRuntimeInput): Promise<RetryTaskResult>;
    retryMember(input: RetryMemberRuntimeInput): Promise<RetryMemberResult>;
    agentControls(input: {
        workspace: string;
        teamId: string;
        messageLimit?: number;
    }): Promise<AgentControlSnapshot>;
    compactMember(input: {
        workspace: string;
        teamId: string;
        memberName: string;
        signal?: AbortSignal;
    }): Promise<{
        readonly ok: true;
        readonly compacted: boolean;
        readonly sessionId: string;
        readonly memberName: string;
    }>;
    reassignTask(input: {
        workspace: string;
        teamId: string;
        captain?: Agent;
        taskId: string;
        assignee: string;
        reason?: string;
        signal?: AbortSignal;
    }): Promise<{
        readonly ok: true;
        readonly taskId: string;
        readonly previousAssignee: string;
        readonly assignee: string;
        readonly status: string;
    }>;
    archiveTeam(input: {
        workspace: string;
        teamId: string;
        captain?: Agent;
        signal?: AbortSignal;
    }): Promise<{
        readonly ok: true;
        readonly teamId: string;
        readonly teamName: string;
    }>;
    /** Stage a team from a stored template for the live captain. Always staged: never approves or starts work. */
    stageTeamFromTemplate(input: StageTeamFromTemplateInput): Promise<TemplateStageResult>;
    /** Save the team led by `captain` (staged or live) as a new custom template, stripping runtime IDs/status and secrets. */
    snapshotTeamTemplate(input: {
        captain: Agent;
        teamId: string;
        name?: string;
        goal?: string;
    }): Promise<TeamTemplateView>;
    /** Live team security runtime shared with member tool hooks. Routing and ownership checks belong to the caller. */
    readonly security: TeamSecurityRuntime;
    /** Read-only security mode, probed sandbox capabilities and bounded redacted team audit trail. */
    securitySnapshot(input: {
        workspace: string;
        teamId: string;
        limit?: number;
        signal?: AbortSignal;
    }): Promise<SecuritySnapshot>;
    /** Read-only budget/worktree state for a team. Never ticks or enforces. */
    operationsSnapshot(input: BudgetSnapshotInput & {
        includeRemoved?: boolean;
    }): Promise<OperationsRuntimeSnapshot>;
    checkpointWorktree(input: CheckpointWorktreeInput): Promise<CheckpointResult>;
    prepareWorktreeIntegration(input: IntegrationPlanInput): Promise<IntegrationPlan>;
    integrateWorktree(input: IntegrateWorktreeInput): Promise<IntegrationResult>;
    cleanupWorktree(input: CleanupWorktreeInput): Promise<CleanupResult>;
    recoverWorktrees(input: {
        workspace: string;
        teamId: string;
    }): Promise<RecoveryReport>;
    /** Team-scoped local review queue: explicit proof, approval and integration only. */
    integrationSnapshot(input: {
        workspace: string;
        teamId: string;
    }): Promise<IntegrationRuntimeSnapshot>;
    integrationEnqueue(input: IntegrationEnqueueInput): Promise<IntegrationQueueItem>;
    integrationGet(input: IntegrationItemInput): Promise<IntegrationQueueItem>;
    integrationDiff(input: IntegrationItemInput): Promise<AgentDiff>;
    integrationDraft(input: IntegrationItemInput): Promise<PullRequestDraft>;
    integrationRefresh(input: IntegrationItemInput): Promise<IntegrationQueueItem>;
    integrationWithdraw(input: IntegrationItemInput): Promise<IntegrationQueueItem>;
    integrationPrepareProof(input: IntegrationItemInput): Promise<IntegrationQueueItem>;
    integrationApprove(input: IntegrationApproveInput): Promise<IntegrationApproval>;
    integrationIntegrate(input: IntegrationIntegrateInput): Promise<IntegrationQueueItem>;
    /** Runtime trace and scoped usage-budget surface used by the authenticated observability routes. */
    readonly observability: RuntimeObservability;
    /** File-effect pre-image journal hooks, read-only recovery snapshot and explicit rollback engine. */
    readonly recovery: RecoveryRuntime;
    /** Durable threads, instruction revisions and notifications for one team in this workspace. */
    controlCenter(input: {
        readonly workspace: string;
        readonly teamId: string;
    }): ControlCenter;
    /** Owner-scoped read of each active member's configured and effective fallback policy. */
    fallbackPolicies(input: {
        readonly workspace: string;
        readonly teamId: string;
    }): Promise<FallbackPolicySnapshot>;
    /** Compare-and-swap a complete fallback chain ([] clears legacy and ordered policy), applying it live when resident. */
    updateMemberFallbackPolicy(input: {
        readonly workspace: string;
        readonly teamId: string;
        readonly memberId: string;
        readonly revision: string;
        readonly fallbackChain: readonly unknown[];
    }): Promise<MemberFallbackPolicyView>;
}
/** Input accepted by the runtime supervision dispatcher; routes and tools normalize fields before calling. */
export interface SupervisionRuntimeInput {
    workspace: string;
    teamId: string;
    captain?: Agent;
    actor?: string;
    action: SupervisionAction;
    expectedRevision?: number;
    requestId?: string;
    memberName?: string;
    reason?: string;
    content?: string;
    taskId?: string;
    subject?: string;
    description?: string | null;
    assignee?: string | null;
    dependencies?: string[];
    priority?: TaskPriority;
    requiresReview?: boolean;
    unassign?: boolean;
    note?: string;
    output?: string;
    kind?: string;
    round?: number;
    objective?: string;
    inScope?: string[];
    outOfScope?: string[];
    acceptance?: string[];
    verify?: string[];
    deliverables?: string[];
    nonGoals?: string[];
    reviewedTaskId?: string;
    sourceTaskId?: string;
    sourceFindingIds?: string[];
    coverageOf?: string[];
    signal?: AbortSignal;
}
/** Supervision mutation response, optionally enriched with the durable direct-message receipt. */
export type SupervisionRuntimeResult = SupervisionActionResult & {
    memberId?: string;
    updatedAt?: number;
    messageId?: string;
    delivered?: boolean;
    selectiveWake?: boolean;
    deliveryState?: string;
    target?: string;
    handoffId?: string;
    previousAssignee?: string;
};
export interface StopMemberRuntimeInput {
    workspace: string;
    teamId: string;
    memberName: string;
    reason?: string;
    requestId?: string;
    captain?: Agent;
    signal?: AbortSignal;
}
export interface RetryTaskRuntimeInput {
    workspace: string;
    teamId: string;
    taskId: string;
    reason?: string;
    requestId?: string;
    captain?: Agent;
    signal?: AbortSignal;
}
export interface RetryMemberRuntimeInput {
    workspace: string;
    teamId: string;
    memberName: string;
    reason?: string;
    requestId?: string;
    captain?: Agent;
    signal?: AbortSignal;
}
/** Input for staging a stored template as a new draft team. */
export interface StageTeamFromTemplateInput {
    captain: Agent;
    templateId: string;
    /** Optional team name override; defaults to the template name. */
    name?: string;
    /** Optional goal/description override; defaults to the template definition goal. */
    description?: string;
    /** Optional declared template variable values (validated by the template engine). */
    variables?: unknown;
    signal?: AbortSignal;
}
/** Result of staging a team from a template. The plan always awaits explicit user approval. */
export interface TemplateStageResult {
    teamId: string;
    teamName: string;
    templateId: string;
    templateVersion: number;
    phase: 'staged';
    members: number;
    tasks: number;
}
export declare function haltTeamWork(input: {
    ctx: Context;
    stateRoot: string;
    teamId: string;
    captain: Agent;
    signal?: AbortSignal;
}): Promise<{
    teamName: string;
    captainSessionId: string;
    cancelledTasks: number;
    alreadyHalted: boolean;
}>;
/** Web approval has no tool result in the captain's conversation. */
export declare function stagedPlanApprovedContext(teamName: string): string;
/** Context queued after the human rejects a staged plan. */
export declare function stagedPlanDiscardContext(teamName: string): string;
/** Model-facing continuation that turns the review UI back into a conversation. */
export declare function stagedPlanFeedbackContext(teamName: string): string;
/**
 * Register every `agent_teams_*` tool into the shared tools registry.
 * @param ctx - the plugin context (injects `tools`).
 * @param config - resolved tool config.
 */
export declare function registerAgentTeamsTools(ctx: Context, config: ToolsConfig): AgentTeamsRuntime;
export declare function applyQualityFollowUp(team: TeamState, closed: TeamTask, snapshotPaths?: (paths: readonly string[]) => ArtifactSnapshot, pathExists?: (path: string) => boolean): {
    created: TeamTask[];
    escalated: boolean;
    reason?: string;
    excludedFindings?: string[];
};
