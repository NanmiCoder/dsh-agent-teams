/**
 * Authenticated read-only HTTP surface for AgentTeams runtime observability:
 * correlation traces (query + canonical replay bundle export) and durable
 * usage/budget reports. All routes are GET; mutations are never exposed here.
 *
 * The route handlers are wrapped by authenticatedWebRoutes() in index.ts, so
 * every request is gated by the host principal before reaching this module.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type ObservabilityStatus, type RuntimeObservability } from './runtime-observability.ts';
export declare const OBSERVABILITY_ROUTE_PATH = "/plugins/dsh-agent-teams/observability";
export declare const OBSERVABILITY_EXPORT_ROUTE_PATH = "/plugins/dsh-agent-teams/observability/export";
export interface ObservabilityRouteTarget {
    readonly workspace: string;
    readonly stateRoot: string;
}
export interface ObservabilityRouteDeps {
    readonly observability: Pick<RuntimeObservability, 'status' | 'queryTraces' | 'exportTraces' | 'budgetReport' | 'exportBudgetReport'>;
    resolveTeamTarget(sessionId: string, teamId: string): Promise<ObservabilityRouteTarget | undefined> | ObservabilityRouteTarget | undefined;
    warn(message: string): void;
}
export declare function createObservabilityRoute(deps: ObservabilityRouteDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
export declare function createObservabilityExportRoute(deps: ObservabilityRouteDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
/** Convenience helper returning both handlers keyed by route path. */
export declare function createObservabilityRoutes(deps: ObservabilityRouteDeps): Record<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>;
export type { ObservabilityStatus };
