/**
 * Authenticated direct-human supervision routes.
 * GET  /plugins/dsh-agent-teams/supervision/state?sessionId=&teamId=
 * POST /plugins/dsh-agent-teams/supervision/actions  (JSON only, no query)
 * Mount behind authenticatedWebRoutes; also fails closed on aborted/non-owner peers.
 * CSRF safety: state-changing requests require a JSON body; query strings are refused on POST.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebAdmittedPeer } from './web-routes.ts';
import type { AgentTeamsRuntime } from './tools.ts';
export declare const SUPERVISION_ROUTE_PREFIX = "/plugins/dsh-agent-teams/supervision";
export declare const SUPERVISION_STATE_PATH: string;
export declare const SUPERVISION_ACTIONS_PATH: string;
export declare const SUPERVISION_MAX_BODY_BYTES: number;
export type SupervisionRouteHandler = (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
export interface SupervisionRouteRegistration {
    kind: 'exact';
    path: string;
    handler: SupervisionRouteHandler;
}
export interface SupervisionRouteHost {
    register(route: SupervisionRouteRegistration): () => void;
}
export type SupervisionRuntime = Pick<AgentTeamsRuntime, 'supervisionState' | 'supervision'>;
export interface SupervisionRouteDeps {
    runtime: SupervisionRuntime;
    resolveTeamTarget(sessionId: string, teamId: string): Promise<{
        workspace: string;
        stateRoot: string;
    } | undefined> | {
        workspace: string;
        stateRoot: string;
    } | undefined;
    /** Attribution recorded by the host for authenticated owner actions; never accepted from the request body. */
    actor?: string;
    warn(message: string): void;
}
export declare function createSupervisionStateRoute(deps: SupervisionRouteDeps): SupervisionRouteHandler;
export declare function createSupervisionActionsRoute(deps: SupervisionRouteDeps): SupervisionRouteHandler;
export declare function createSupervisionRoutes(deps: SupervisionRouteDeps): SupervisionRouteRegistration[];
export declare function registerSupervisionRoutes(host: SupervisionRouteHost, deps: SupervisionRouteDeps): () => void;
