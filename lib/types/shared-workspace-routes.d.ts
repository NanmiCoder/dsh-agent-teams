/**
 * Authenticated shared-workspace, artifact, handoff and replay HTTP adapter for AgentTeams v0.5.0.
 *
 * The plugin backend wraps these handlers with authenticatedWebRoutes (owner gate) and
 * registers each returned route on the host server. Handlers also enforce the owner/aborted
 * checks themselves so a directly mounted handler fails closed. No central index.ts / tools.ts
 * wiring lives here, and no caller-supplied filesystem path is ever accepted over HTTP.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type WebAdmittedPeer } from './web-routes.ts';
export declare const SHARED_WORKSPACE_ROUTE_PREFIX = "/plugins/dsh-agent-teams/shared";
export declare const SHARED_WORKSPACE_ROUTE_PATH: string;
export declare const SHARED_ARTIFACTS_ROUTE_PATH: string;
export declare const SHARED_ARTIFACT_ROUTE_PATH: string;
export declare const SHARED_ARTIFACT_PREVIEW_ROUTE_PATH: string;
export declare const SHARED_HANDOFF_ROUTE_PATH: string;
export declare const SHARED_REPLAY_ROUTE_PATH: string;
export declare const SHARED_ACTIONS_ROUTE_PATH: string;
export type SharedWorkspaceRouteHandler = (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
export interface SharedWorkspaceRouteRegistration {
    kind: 'exact';
    path: string;
    handler: SharedWorkspaceRouteHandler;
}
export interface SharedWorkspaceRouteHost {
    register(route: SharedWorkspaceRouteRegistration): () => void;
}
/** Resolved workspace target. stateRoot is the absolute AgentTeams state directory (.agent-teams). */
export interface SharedWorkspaceTeamTarget {
    workspace: string;
    stateRoot: string;
}
export interface SharedWorkspaceRouteDeps {
    /**
     * Resolve a captain session's target. Must cover live, archived and trashed teams the
     * session may read, and must never resolve a team for a session that does not own it.
     */
    resolveTeamTarget(sessionId: string, teamId: string): Promise<SharedWorkspaceTeamTarget | undefined> | SharedWorkspaceTeamTarget | undefined;
    /** Injectable clock for tests; defaults to Date.now. */
    now?: number | (() => number);
    /** Fixed actor label for route-originated mutations and decisions. Default "owner-route". */
    actor?: string;
    warn(message: string): void;
}
/** GET /workspace?sessionId=&teamId=[&type=&q=&tag=&taskId=&author=&status=&limit=&offset=] — notes and decisions search (read-only, includes archived/trashed teams). */
export declare function createSharedWorkspaceRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler;
/** GET /artifacts?sessionId=&teamId=[&kind=&taskId=&member=&q=&limit=&offset=] — artifact registry listing without previews. */
export declare function createSharedArtifactsRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler;
/** GET /artifact?sessionId=&teamId=&artifactId=[&download=1] — artifact metadata with a safe preview, or the verified bytes as a hardened attachment download. */
export declare function createSharedArtifactRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler;
/** GET /artifact-preview?sessionId=&teamId=&artifactId= — bounded preview only (text excerpt, small image data URL, or an omission reason). */
export declare function createSharedArtifactPreviewRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler;
/** GET /handoff?sessionId=&teamId= — deterministic handoff summary (done, open, risks, next, workspace counts). */
export declare function createSharedHandoffRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler;
/** GET /replay?sessionId=&teamId=[&format=page|json|jsonl|markdown&kinds=&from=&to=&taskId=&member=&q=&limit=&offset=] — paged timeline or export download. */
export declare function createSharedReplayRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler;
/** POST /actions — note_add, note_edit, decision_add, decision_edit, artifact_add. All fields go in the JSON body. */
export declare function createSharedWorkspaceActionsRoute(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteHandler;
/** Build the seven exact-path shared-workspace routes for registration behind authenticatedWebRoutes. */
export declare function createSharedWorkspaceRoutes(deps: SharedWorkspaceRouteDeps): SharedWorkspaceRouteRegistration[];
/** Register all shared-workspace routes on a host server that is (or will be) wrapped by authenticatedWebRoutes. */
export declare function registerSharedWorkspaceRoutes(host: SharedWorkspaceRouteHost, deps: SharedWorkspaceRouteDeps): () => void;
