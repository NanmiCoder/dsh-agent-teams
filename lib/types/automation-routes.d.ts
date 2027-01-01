/**
 * Authenticated owner routes for the durable automation runtime.
 * Mounted behind authenticatedWebRoutes in index.ts; handlers also fail closed
 * when invoked directly with an aborted or non-owner peer.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AutomationEngine } from './automation.ts';
import { type WebAdmittedPeer, type WebRouteHost } from './web-routes.ts';
export declare const AUTOMATION_ROUTE_PREFIX = "/plugins/dsh-agent-teams/automation";
export declare const AUTOMATION_ROUTE_PATHS: Readonly<{
    state: string;
    run: string;
    compare: string;
    events: string;
    actions: string;
}>;
export interface AutomationRouteTarget {
    workspace: string;
    stateRoot: string;
}
export interface AutomationRouteDeps {
    getEngine(stateRoot: string): AutomationEngine;
    resolveWorkspace(sessionId: string): Promise<AutomationRouteTarget | undefined> | AutomationRouteTarget | undefined;
    warn(message: string): void;
    actor?: string;
}
export declare function createAutomationStateRoute(deps: AutomationRouteDeps): (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
export declare function createAutomationRunRoute(deps: AutomationRouteDeps): (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
export declare function createAutomationCompareRoute(deps: AutomationRouteDeps): (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
export declare function createAutomationEventsRoute(deps: AutomationRouteDeps): (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
export declare function createAutomationActionsRoute(deps: AutomationRouteDeps): (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
export declare function createAutomationRoutes(deps: AutomationRouteDeps): Array<{
    kind: 'exact';
    path: string;
    handler: (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
}>;
export declare function registerAutomationRoutes(host: WebRouteHost, deps: AutomationRouteDeps): () => void;
