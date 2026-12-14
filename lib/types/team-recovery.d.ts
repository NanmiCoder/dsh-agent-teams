/**
 * Team recovery: repair repository binding and worktree without deleting the
 * team; tasks and team id are preserved.
 * @module dsh-agent-teams/team-recovery
 */
import type { PreflightCheck, TeamState } from './types.ts';
export interface RecoveryRequest {
    reason: string;
    baseRef?: string;
    repositoryPath?: string;
    recreateWorktrees?: boolean;
    repairSessions?: boolean;
    resetDelivery?: boolean;
    dryRun?: boolean;
}
export interface RecoveryResult {
    ok: boolean;
    teamId: string;
    changed: string[];
    blockers: string[];
    checks: PreflightCheck[];
}
/**
 * Full team recovery: rebind repository, recreate worktrees, repair sessions,
 * and/or reset delivery state — without ever deleting or archiving the team.
 *
 * Recovery deps are injected so this module stays testable without a real
 * Captain/scheduler.
 */
export interface RecoveryDeps {
    readTeam: (stateRoot: string, teamId: string) => Promise<TeamState | undefined>;
    writeTeam: (stateRoot: string, state: TeamState) => Promise<void>;
    emitEvent: (event: {
        type: string;
        [key: string]: unknown;
    }) => Promise<void>;
    git?: (root: string, args: readonly string[]) => Promise<string>;
}
export declare function recoverTeam(deps: RecoveryDeps, stateRoot: string, team: TeamState, request: RecoveryRequest): Promise<RecoveryResult>;
/**
 * Rebinding: refuse base_ref change when completed implementation/repair work
 * exists; otherwise update path/branch/worktreeReference. Returns `team` with
 * updated repository.
 */
export declare function repairRepositoryBinding(team: TeamState, request: {
    repositoryPath?: string;
    baseRef?: string;
    worktreePath?: string;
    branch?: string;
}): {
    ok: boolean;
    blockers: string[];
    repairs: string[];
    team: TeamState;
};
/**
 * Rebind a single task's repository when the team-level base changed but the
 * task is not completed.
 */
export declare function repairTaskRepository(team: TeamState, taskId: string): {
    ok: boolean;
    blockers: string[];
    team: TeamState;
};
