/** Authenticated recovery API: read-only file-effect snapshot and explicit, confirmed rollback. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type WebAdmittedPeer } from './web-routes.ts';
import { type RecoveryRuntime } from './recovery-hooks.ts';
export declare const RECOVERY_ROUTE_PATH = "/plugins/dsh-agent-teams/recovery";
export interface RecoveryRouteDeps {
    readonly recovery: Pick<RecoveryRuntime, 'recoverySnapshot' | 'rollback'>;
    resolveTeamTarget(sessionId: string, teamId: string): Promise<{
        readonly workspace: string;
        readonly stateRoot: string;
    } | undefined>;
    warn(message: string): void;
}
export declare function createRecoveryRoute(deps: RecoveryRouteDeps): (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => Promise<void>;
