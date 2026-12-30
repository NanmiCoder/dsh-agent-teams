/** Authenticated HTTP surface for runtime budgets, worktrees and guarded operations. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { AgentTeamsRuntime } from './tools.ts';
export declare const OPERATIONS_ROUTE_PATH = "/plugins/dsh-agent-teams/operations";
export interface OperationsRouteDeps {
    readonly runtime: Pick<AgentTeamsRuntime, 'operationsSnapshot' | 'checkpointWorktree' | 'prepareWorktreeIntegration' | 'integrateWorktree' | 'cleanupWorktree' | 'recoverWorktrees'>;
    resolveTeamTarget(sessionId: string, teamId: string): Promise<{
        workspace: string;
        stateRoot: string;
        captain?: Agent;
    } | undefined>;
    warn(message: string): void;
}
export declare function createOperationsRoute(deps: OperationsRouteDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
