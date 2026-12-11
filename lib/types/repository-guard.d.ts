import type { RepositoryBase, TaskRepository, TeamState, TeamTask } from './types.ts';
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
export declare function worktreeRootFor(team: TeamState, task: TeamTask, root?: string): string;
/** Create or reattach one implementation branch at the exact verified base SHA. */
export declare function prepareTaskWorktree(team: TeamState, task: TeamTask, root?: string): Promise<TaskRepository>;
/** Reuse the implementation worktree for repair; reviewers/testers read the same bytes. */
export declare function inheritedTaskRepository(team: TeamState, task: TeamTask): TaskRepository | undefined;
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
