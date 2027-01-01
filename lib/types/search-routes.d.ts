/**
 * Authenticated read-only global search route for the owner's command palette.
 * Mount behind authenticatedWebRoutes; also fails closed on aborted/non-owner peers.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebAdmittedPeer } from './web-routes.ts';
export declare const SEARCH_ROUTE_PATH = "/plugins/dsh-agent-teams/search";
export type SearchRouteHandler = (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
export interface SearchRouteRegistration {
    kind: 'exact';
    path: string;
    handler: SearchRouteHandler;
}
export interface SearchRouteHost {
    register(route: SearchRouteRegistration): () => void;
}
export interface SearchRouteDeps {
    resolveWorkspace(sessionId: string): Promise<{
        workspace: string;
        stateRoot: string;
    } | undefined> | {
        workspace: string;
        stateRoot: string;
    } | undefined;
    warn(message: string): void;
}
export declare function createSearchRoute(deps: SearchRouteDeps): SearchRouteHandler;
export declare function createSearchRoutes(deps: SearchRouteDeps): SearchRouteRegistration[];
export declare function registerSearchRoutes(host: SearchRouteHost, deps: SearchRouteDeps): () => void;
