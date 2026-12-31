/** Authenticated owner routes for message threads, staged instruction edits and notifications. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type ControlCenter } from './control-center.ts';
import { type FallbackPolicySnapshot, type MemberFallbackPolicyView } from './fallback-policy.ts';
export declare const CONTROL_CENTER_ROUTE_PATH = "/plugins/dsh-agent-teams/control-center";
export declare const CONTROL_CENTER_ROUTE_PATHS: {
    readonly snapshot: "/plugins/dsh-agent-teams/control-center";
    readonly threads: string;
    readonly reply: string;
    readonly read: string;
    readonly instructions: string;
    readonly notifications: string;
    readonly notificationsRead: string;
    readonly fallback: string;
};
export interface ControlCenterRouteTarget {
    readonly workspace: string;
    readonly stateRoot: string;
}
export interface ControlCenterRouteDeps {
    resolveTeamTarget(sessionId: string, teamId: string): Promise<ControlCenterRouteTarget | undefined> | ControlCenterRouteTarget | undefined;
    controlCenter(target: ControlCenterRouteTarget, teamId: string): ControlCenter;
    /** Optional fallback policy API; when omitted the fallback route is not registered (legacy seven-route surface). */
    fallbackPolicy?: {
        list(input: {
            readonly workspace: string;
            readonly teamId: string;
        }): Promise<FallbackPolicySnapshot>;
        update(input: {
            readonly workspace: string;
            readonly teamId: string;
            readonly memberId: string;
            readonly revision: string;
            readonly fallbackChain: readonly unknown[];
        }): Promise<MemberFallbackPolicyView>;
    };
    warn(message: string): void;
}
export interface ControlCenterRoute {
    readonly path: string;
    readonly label: string;
    readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
}
export declare function createControlCenterRoutes(deps: ControlCenterRouteDeps): ControlCenterRoute[];
