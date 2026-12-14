/**
 * Team recovery: repair repository binding and worktree without deleting the
 * team; tasks and team id are preserved.
 * @module dsh-agent-teams/team-recovery
 */
import type { TeamState, TeamTask } from './types.ts';
export interface RecoveryResult {
    ok: boolean;
    team: TeamState;
    repairs: string[];
    blockers: string[];
}
/**
 * Repair the team's repository binding.
 *
 * - Before any completed implementation/repair work exists, `baseRef` can be
 *   rebound to a new repository path / ref (rebind allowed).
 * - After completed implementation/repair work exists, rebinding `baseSha` is
 *   refused (preserve delivered work); only `worktreePath`/`branch` may be
 *   repointed to a repaired worktree.
 */
export declare function repairRepositoryBinding(team: TeamState, input: {
    repositoryPath?: string;
    baseRef?: string;
    worktreePath?: string;
    branch?: string;
}): Promise<RecoveryResult>;
/**
 * Repair one task's repository binding (worktree/branch repoint). Fails when
 * the task has completed implementation/repair work and baseSha would change.
 */
export declare function repairTaskRepository(task: TeamTask, input: {
    worktreePath?: string;
    branch?: string;
}): Promise<{
    ok: boolean;
    task: TeamTask;
    blockers: string[];
}>;
