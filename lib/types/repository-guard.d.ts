import { type DeliveryAudit } from './quality-gates.ts';
import type { RepositoryBase, TaskRepository, TeamState, TeamTask } from './types.ts';
import type { DeliveryRecord, DeliveryScope } from './types.ts';
export interface RepositoryAudit {
    ok: boolean;
    blockers: string[];
    baseSha: string;
    headSha: string;
    commitCount: number;
    actualChangedPaths: string[];
}
/** DSH runtime/state/configuration must never become customer-repository content. */
export declare function isDshInfrastructurePath(path: string): boolean;
/**
 * Resolve a base ref to a full commit without trusting a member-supplied SHA.
 * The repository root and captain workspace offset are retained so declarations
 * remain workspace-relative even when the captain starts in a subdirectory.
 */
export declare function resolveRepositoryBase(workspace: string, baseRef: string): Promise<RepositoryBase>;
/**
 * Resolve the git worktree root of `repositoryPath` and `baseRef^{commit}` to a
 * full 40-char SHA. When `workspace` is inside the root, `workspaceRelative` is
 * the relative POSIX path; otherwise it is `''`. This lets a team bind a
 * repository the captain's session workspace is not inside.
 */
export declare function resolveRepositoryBaseAt(repositoryPath: string, baseRef: string, workspace: string): Promise<RepositoryBase>;
export declare function worktreeRootFor(team: TeamState, task: TeamTask, root?: string): string;
/** Create or reattach one implementation branch at the exact verified base SHA. */
export declare function prepareTaskWorktree(team: TeamState, task: TeamTask, root?: string): Promise<TaskRepository>;
/** Reuse the implementation worktree for repair; reviewers/testers read the same bytes. */
export declare function inheritedTaskRepository(team: TeamState, task: TeamTask): TaskRepository | undefined;
/** Single source of truth for auditing/verdict binding: isolated worktree first, workspace fallback. */
export declare function resolveAuditRoot(workspace: string, team: TeamState, task?: TeamTask): string;
/** Pure declaration/diff/scope comparison, shared by completion and delivery. */
export declare function compareRepositoryChanges(repository: TaskRepository, actualRepoPaths: readonly string[], declaredWorkspacePaths: readonly string[], inScope?: readonly string[], outOfScope?: readonly string[]): {
    blockers: string[];
    actualChangedPaths: string[];
};
/**
 * Compute committed + staged + unstaged + untracked changes against baseSha.
 * No report text, declared commit count, or artifact digest is trusted as a
 * substitute for this server-side Git query.
 */
export declare function auditTaskWorktree(task: TeamTask, declaredWorkspacePaths?: readonly string[]): Promise<RepositoryAudit>;
/**
 * Bind an isolated worktree when the team has a verified base.
 * Repair and review reuse the source task's worktree; implementation creates one.
 * Teams without `repository` are unchanged.
 */
export declare function ensureTaskWorktree(team: TeamState, task: TeamTask): Promise<void>;
/** Re-audit every completed implementation/repair before claiming delivery. */
export declare function auditTeamRepositories(team: TeamState): Promise<string[]>;
export interface DeliveryRepositoryVerification {
    ok: boolean;
    blockers: string[];
    baseSha?: string;
    headSha?: string;
    branch?: string;
    worktreeRoot?: string;
    commitCount: number;
    clean: boolean;
    changedPaths: string[];
}
export declare function verifyDeliveryRepository(task: TeamTask, options?: {
    expectedHeadSha?: string;
    requireCommits?: boolean;
    cleanRequired?: boolean;
}): Promise<DeliveryRepositoryVerification>;
export interface DeliverTeamWorktreeOptions {
    taskId?: string;
    expectedHeadSha?: string;
    remote?: string;
    baseBranch?: string;
    title?: string;
    body?: string;
    dryRun?: boolean;
    createPr?: boolean;
    scope?: DeliveryScope;
    phase?: string;
    taskIds?: string[];
    preflight?: boolean;
    auditFor?: (task: TeamTask) => Promise<DeliveryAudit>;
    onDeliveryRecord?: (record: DeliveryRecord) => Promise<void>;
    priorRecords?: readonly DeliveryRecord[];
}
export interface DeliverTeamWorktreeTargetResult {
    taskId: string;
    branch?: string;
    headSha?: string;
    baseSha?: string;
    commitCount: number;
    changedPaths: string[];
    status: 'blocked' | 'ready' | 'delivered';
    pushed: boolean;
    prUrl?: string;
    blockers: string[];
}
export interface DeliverTeamWorktreeResult {
    ok: boolean;
    status: 'blocked' | 'ready' | 'delivered' | 'partial';
    blockers: string[];
    warnings: string[];
    baseRef?: string;
    baseSha?: string;
    branch?: string;
    headSha?: string;
    worktreeRoot?: string;
    commitCount: number;
    changedPaths: string[];
    pushed?: boolean;
    prUrl?: string;
    targets: DeliverTeamWorktreeTargetResult[];
}
/**
 * Single controlled delivery path for AgentTeams.
 * Verifies delivery gates, repository audits, commit/base ancestry, and
 * review-to-commit binding before pushing only the audited worktree commit.
 */
export declare function deliverTeamWorktree(team: TeamState, audit: DeliveryAudit, options?: DeliverTeamWorktreeOptions): Promise<DeliverTeamWorktreeResult>;
