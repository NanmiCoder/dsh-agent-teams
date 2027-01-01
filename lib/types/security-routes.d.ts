/** Authenticated read-only member security and audit snapshot route. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentTeamsRuntime } from './tools.ts';
export declare const SECURITY_ROUTE_PATH = "/plugins/dsh-agent-teams/security";
export interface SecurityRouteDeps {
    readonly runtime: Pick<AgentTeamsRuntime, 'securitySnapshot'>;
    resolveTeamTarget(sessionId: string, teamId: string): Promise<{
        workspace: string;
        stateRoot: string;
    } | undefined>;
    warn(message: string): void;
}
export declare function createSecurityRoute(deps: SecurityRouteDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
