/**
 * Authenticated read-only report routes (JSON view, Markdown and export
 * descriptors) over recorded team state. Mount behind authenticatedWebRoutes.
 * Handlers also fail closed on aborted/non-owner peers. Reports never mutate a
 * team, start work or call a model; PDF export is a descriptor only.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebAdmittedPeer } from './web-routes.ts';
import { type ReportDocument } from './team-reports.ts';
import type { UsageReport } from './usage-budget-ledger.ts';
export declare const REPORT_ROUTE_PREFIX = "/plugins/dsh-agent-teams/reports";
export declare const REPORT_RUN_ROUTE_PATH: string;
export declare const REPORT_COMPARE_ROUTE_PATH: string;
export declare const REPORT_SCORECARDS_ROUTE_PATH: string;
export type ReportRouteHandler = (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
export interface ReportRouteRegistration {
    kind: 'exact';
    path: string;
    handler: ReportRouteHandler;
}
export interface ReportRouteHost {
    register(route: ReportRouteRegistration): () => void;
}
export interface ReportRouteDeps {
    /** Resolve the owner workspace and its AgentTeams state root for a session; undefined when unknown. */
    resolveWorkspace(sessionId: string): Promise<{
        workspace: string;
        stateRoot: string;
    } | undefined> | {
        workspace: string;
        stateRoot: string;
    } | undefined;
    /** Optional recorded usage ledger reader (runtime.observability.budgetReport(stateRoot, atMs)?.report). */
    usageReport?(stateRoot: string, atMs: number): Promise<UsageReport | undefined> | UsageReport | undefined;
    now?: number | (() => number);
    warn(message: string): void;
}
export declare function createReportRunRoute(deps: ReportRouteDeps): ReportRouteHandler;
export declare function createReportCompareRoute(deps: ReportRouteDeps): ReportRouteHandler;
export declare function createReportScorecardsRoute(deps: ReportRouteDeps): ReportRouteHandler;
export declare function createReportRoutes(deps: ReportRouteDeps): ReportRouteRegistration[];
/** Register the authenticated report routes on a WebRouteHost; returns a disposer. */
export declare function registerReportRoutes(host: ReportRouteHost, deps: ReportRouteDeps): () => void;
export type { ReportDocument };
