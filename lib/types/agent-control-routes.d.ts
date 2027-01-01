/**
 * Authenticated web handlers for per-agent controls (direct message, controls
 * snapshot, stop member, retry task, retry member). Kept separate from the
 * host plugin wiring so the exact handlers can be exercised through the real
 * WebRouteHost authentication wrapper in tests.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Agent } from '@deepseek-ai/dsh-agent';
export type ControlRouteTarget = {
    workspace: string;
    stateRoot: string;
    captain?: Agent;
};
export interface AgentControlRouteRuntime {
    sendDirectMessage(input: {
        workspace: string;
        teamId: string;
        captain?: Agent;
        to: string;
        content: string;
        requestId?: string;
        signal?: AbortSignal;
    }): Promise<unknown>;
    stopMember(input: {
        workspace: string;
        teamId: string;
        memberName: string;
        reason?: string;
        requestId?: string;
        captain?: Agent;
        signal?: AbortSignal;
    }): Promise<unknown>;
    retryTask(input: {
        workspace: string;
        teamId: string;
        taskId: string;
        reason?: string;
        requestId?: string;
        captain?: Agent;
        signal?: AbortSignal;
    }): Promise<unknown>;
    retryMember(input: {
        workspace: string;
        teamId: string;
        memberName: string;
        reason?: string;
        requestId?: string;
        captain?: Agent;
        signal?: AbortSignal;
    }): Promise<unknown>;
    agentControls(input: {
        workspace: string;
        teamId: string;
        messageLimit?: number;
    }): Promise<unknown>;
}
export interface AgentControlRoutesDeps {
    readonly runtime: AgentControlRouteRuntime;
    readonly resolveTeamTarget: (sessionId: string, teamId: string) => Promise<ControlRouteTarget | undefined>;
    readonly warn: (message: string) => void;
}
export interface AgentControlRoute {
    readonly path: string;
    readonly label: string;
    readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}
export declare const AGENT_CONTROL_ROUTE_PATHS: readonly ["/plugins/dsh-agent-teams/message", "/plugins/dsh-agent-teams/agent-controls", "/plugins/dsh-agent-teams/stop-member", "/plugins/dsh-agent-teams/retry-task", "/plugins/dsh-agent-teams/retry-member"];
export declare function createAgentControlRoutes(deps: AgentControlRoutesDeps): AgentControlRoute[];
