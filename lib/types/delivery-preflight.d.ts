/**
 * Preflight validation for delivery.
 *
 * Reports repository, worktree writability, remote access, GitHub auth and
 * model routes before a team starts or before delivery. Never throws: a failed
 * check becomes a blocker and `ok` is false only when a required check failed.
 * @module dsh-agent-teams/delivery-preflight
 */
import type { Context } from '@deepseek-ai/cordis';
import type { PreflightResult, TeamState } from './types.ts';
export interface PreflightOptions {
    workspace: string;
    remote?: string;
    createPr?: boolean;
    checkRemote?: boolean;
    checkModels?: boolean;
}
/**
 * Run preflight checks. Without git remotes / network the checks report the
 * state they can observe; missing remotes are skipped rather than failed so a
 * local worktree can still be committed and delivered offline.
 */
export declare function runTeamPreflight(ctx: Context | undefined, team: TeamState, options: PreflightOptions): Promise<PreflightResult>;
