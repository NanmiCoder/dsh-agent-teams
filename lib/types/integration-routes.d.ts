/** Authenticated HTTP surface for the local, explicitly approved integration queue. No route approves implicitly or talks to a remote forge. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { AgentTeamsRuntime } from './tools.ts';
export declare const INTEGRATION_ROUTE_PATH = "/plugins/dsh-agent-teams/integration-queue";
export interface IntegrationRoutePeer {
    readonly principal?: {
        readonly kind?: string;
    };
    readonly signal?: AbortSignal;
}
export interface IntegrationRouteDeps {
    readonly runtime: Pick<AgentTeamsRuntime, 'integrationSnapshot' | 'integrationEnqueue' | 'integrationGet' | 'integrationDiff' | 'integrationDraft' | 'integrationRefresh' | 'integrationWithdraw' | 'integrationPrepareProof' | 'integrationApprove' | 'integrationIntegrate'>;
    resolveTeamTarget(sessionId: string, teamId: string): Promise<{
        workspace: string;
        stateRoot: string;
        captain?: Agent;
    } | undefined>;
    warn(message: string): void;
}
/** Stable public error shape; raw check output and free-form internal details are intentionally not returned. */
export declare function integrationErrorResponse(error: unknown): {
    status: number;
    code: string;
    message: string;
    itemId?: string;
};
export declare function createIntegrationRoute(deps: IntegrationRouteDeps): (req: IncomingMessage, res: ServerResponse, peer?: IntegrationRoutePeer) => Promise<void>;
