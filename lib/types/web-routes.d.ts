import type { IncomingMessage, ServerResponse } from 'node:http';
/** Host-admitted peer passed by WebServer when route authentication runs upstream (0.2.3+). */
export interface WebAdmittedPeer {
    readonly principal?: {
        readonly kind?: string;
    };
    readonly signal?: AbortSignal;
}
/** Public WebServer route surface used by the plugin. */
export interface WebRouteHost {
    register(route: {
        kind: 'exact' | 'prefix';
        path: string;
        auth?: 'anonymous' | 'required' | 'deny';
        handler: (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => void | Promise<void>;
    }): () => void;
}
export interface BrowserRequestGate {
    requestRejection?: (request: IncomingMessage) => 401 | 403 | undefined;
    admit?: (request: IncomingMessage) => {
        readonly peer: WebAdmittedPeer;
    } | {
        readonly rejection: 401 | 403 | 503;
    };
}
export declare class RequestBodyError extends Error {
    readonly status: 400 | 413;
    constructor(message: string, status: 400 | 413);
}
/** Bound memory while draining oversized requests so the route can return 413. */
export declare function readJsonRequest(req: IncomingMessage, maxBytes?: number): Promise<Record<string, unknown>>;
/** Revalidate a current JSON representation across both identity and gzip delivery. */
export declare function writeJsonWithEtag(req: IncomingMessage, res: ServerResponse, body: string): void;
/**
 * SEC-1 defense in depth for mutating handlers: re-check the admitted peer at
 * the handler layer, so a future route registered outside the wrapper (or a
 * wrapper regression) cannot act on a client-supplied session id without the
 * strongest admission. `undefined` keeps the legacy gate model, whose
 * authorization is enforced by `resolveRequestRejection` before the handler.
 */
export declare function nonOwnerPeerRejection(peer: WebAdmittedPeer | undefined): 401 | 403 | undefined;
/**
 * Enforce browser request authentication across both Harness route-auth models:
 * - Harness 0.2.3+ enforces `auth: 'required'` inside WebServer and supplies the admitted `peer`.
 * - Harness <= 0.2.2-rc.5 delivers raw requests without `peer` and checks `connection.requestRejection(req)`.
 */
export declare function authenticatedWebRoutes(server: WebRouteHost, connection: () => BrowserRequestGate | undefined): WebRouteHost;
