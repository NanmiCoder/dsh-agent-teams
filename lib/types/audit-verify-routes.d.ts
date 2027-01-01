/** Authenticated read-only verification of the local team security audit hash chain. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Agent } from '@deepseek-ai/dsh-agent';
export declare const AUDIT_VERIFY_ROUTE_PATH = "/plugins/dsh-agent-teams/security/audit/verify";
export interface AuditVerifyRouteDeps {
    resolveTeamTarget(sessionId: string, teamId: string): Promise<{
        workspace: string;
        stateRoot: string;
        captain?: Agent;
    } | undefined>;
    warn(message: string): void;
}
export declare function createAuditVerifyRoute(deps: AuditVerifyRouteDeps): (req: IncomingMessage, res: ServerResponse, peer?: {
    readonly principal?: {
        readonly kind?: string;
    };
    readonly signal?: AbortSignal;
}) => Promise<void>;
