/**
 * Deterministic server-side verification command runner.
 *
 * Runs declared `verify` commands inside the isolated worktree with live/prod
 * database and release credentials stripped, computes stdout/stderr SHA-256
 * digests, detects skipped or NOT_RUN mandatory tests, and caches clean-commit
 * passes by `(command, commitSha)`.
 * @module dsh-agent-teams/verify-runner
 */
import type { CommandResult } from './types.ts';
/** Strip live/prod DB and release credentials from verify subprocess env. */
export declare function sanitizeVerifyEnv(baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export interface VerifyRunnerOptions {
    headSha?: string;
    cleanWorktree?: boolean;
    priorRuns?: readonly CommandResult[];
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
}
/**
 * Execute mandatory verification commands server-side in the isolated worktree.
 * Cached clean-commit passes are reused without re-running on identical commits.
 */
export declare function runTaskVerifyCommands(worktreePath: string, commands: readonly string[], options?: VerifyRunnerOptions): Promise<CommandResult[]>;
