/**
 * Authenticated lifecycle HTTP adapter for AgentTeams v0.5.0.
 *
 * The plugin backend wraps these handlers with authenticatedWebRoutes (owner
 * gate) and registers each returned route on the host server. Handlers also
 * enforce the owner/aborted checks themselves so a directly mounted handler
 * fails closed. No central index.ts / tools.ts wiring lives here.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type WebAdmittedPeer } from './web-routes.ts';
export declare const LIFECYCLE_ROUTE_PREFIX = "/plugins/dsh-agent-teams/lifecycle";
export declare const LIFECYCLE_TEAM_ROUTE_PATH: string;
export declare const LIFECYCLE_STORAGE_ROUTE_PATH: string;
export declare const LIFECYCLE_RETENTION_ROUTE_PATH: string;
export declare const LIFECYCLE_ACTIONS_ROUTE_PATH: string;
export type LifecycleRouteHandler = (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
export interface LifecycleRouteRegistration {
    kind: 'exact';
    path: string;
    handler: LifecycleRouteHandler;
}
export interface LifecycleRouteHost {
    register(route: LifecycleRouteRegistration): () => void;
}
/** Resolved workspace target. stateRoot is the absolute AgentTeams state directory (.agent-teams). */
export interface LifecycleTeamTarget {
    workspace: string;
    stateRoot: string;
}
export interface LifecycleRouteDeps {
    /**
     * Resolve a captain session's target. Must cover live, archived, trashed and
     * pending-purge (journal/tombstone only) teams the session may manage, and
     * must never resolve a team for a session that does not own it.
     */
    resolveTeamTarget(sessionId: string, teamId: string): Promise<LifecycleTeamTarget | undefined>;
    /** Resolve the workspace for workspace-level operations (storage, retention). */
    resolveWorkspace?(sessionId: string): Promise<LifecycleTeamTarget | undefined>;
    /** Optional live runtime activity check (running sessions/turns). */
    isTeamActive?(teamId: string, stateRoot: string): boolean | Promise<boolean>;
    /** Injectable clock for tests; defaults to Date.now. */
    now?: number | (() => number);
    /** Fixed audit actor label for route-originated mutations. Default "owner-route". */
    actor?: string;
    warn(message: string): void;
}
/** GET /team?sessionId=&teamId= — lifecycle view of one team (live, archived, trashed or purging). */
export declare function createLifecycleTeamRoute(deps: LifecycleRouteDeps): LifecycleRouteHandler;
/** GET /storage?sessionId= — read-only workspace storage dashboard (teams, shared entries, orphans). */
export declare function createLifecycleStorageRoute(deps: LifecycleRouteDeps): LifecycleRouteHandler;
/** GET /retention?sessionId=&teamId= (teamId optional) — read-only stored policy and dry-run candidate selection. */
export declare function createLifecycleRetentionRoute(deps: LifecycleRouteDeps): LifecycleRouteHandler;
/** POST /actions — rename, pin, unpin, archive, trash, restore, purge_preview, purge_confirm, set_retention, run_retention, recover_purges. */
export declare function createLifecycleActionsRoute(deps: LifecycleRouteDeps): LifecycleRouteHandler;
/** Build the four exact-path lifecycle routes for registration behind authenticatedWebRoutes. */
export declare function createLifecycleRoutes(deps: LifecycleRouteDeps): LifecycleRouteRegistration[];
/** Register all lifecycle routes on a host server that is (or will be) wrapped by authenticatedWebRoutes. */
export declare function registerLifecycleRoutes(host: LifecycleRouteHost, deps: LifecycleRouteDeps): () => void;
