import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { RuntimeObservability } from './runtime-observability.ts';
export declare const INSIGHTS_ROUTE_PATH = "/plugins/dsh-agent-teams/insights";
export interface InsightsRoutePeer {
    readonly principal?: {
        readonly kind?: string;
    };
    readonly signal?: AbortSignal;
}
export interface InsightsRouteDeps {
    readonly observability: RuntimeObservability;
    resolveTeamTarget(sessionId: string, teamId: string): Promise<{
        workspace: string;
        stateRoot: string;
        captain?: Agent;
    } | undefined>;
    warn(message: string): void;
}
/** Per-team directory prevents one team's stored report from being served under another team's scope. */
export declare function insightsStoreDir(stateRoot: string, teamId: string): string;
export declare function insightsErrorResponse(error: unknown): {
    status: number;
    code: string;
    message: string;
};
export declare function createInsightsRoute(deps: InsightsRouteDeps): (req: IncomingMessage, res: ServerResponse, peer?: InsightsRoutePeer) => Promise<void>;
