/** Owner-authenticated routes for runtime integration surfaces (security, usage, background control, read-only GitHub publications). */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type WebAdmittedPeer, type WebRouteHost } from './web-routes.ts';
import type { TeamSecurityRuntime } from './team-security.ts';
import type { RuntimeObservability } from './runtime-observability.ts';
import type { BackgroundSupervisor } from './background-supervisor.ts';
import type { GitHubConnector } from './github-connector.ts';
export declare const INTEGRATION_ROUTE_PREFIX = "/plugins/dsh-agent-teams/integration";
export declare const INTEGRATION_ACTIONS_PATH: string;
export interface IntegrationRouteTarget {
    workspace: string;
    stateRoot: string;
}
export interface IntegrationRouteDeps {
    readonly security?: TeamSecurityRuntime;
    readonly observability?: Pick<RuntimeObservability, 'config'>;
    resolveWorkspace(sessionId: string): Promise<IntegrationRouteTarget | undefined> | IntegrationRouteTarget | undefined;
    resolveTeamTarget(sessionId: string, teamId: string): Promise<IntegrationRouteTarget | undefined> | IntegrationRouteTarget | undefined;
    warn(message: string): void;
    readonly actor?: string;
    readonly now?: () => number;
    readonly supervisor?: (stateRoot: string) => BackgroundSupervisor;
    readonly connector?: (stateRoot: string, repository: {
        owner: string;
        name: string;
    }) => GitHubConnector;
}
export declare function createIntegrationActionsRoute(deps: IntegrationRouteDeps): (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
export declare function createIntegrationRoutes(deps: IntegrationRouteDeps): Array<{
    kind: 'exact';
    path: string;
    handler: (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
}>;
export declare function registerIntegrationRoutes(host: WebRouteHost, deps: IntegrationRouteDeps): () => void;
