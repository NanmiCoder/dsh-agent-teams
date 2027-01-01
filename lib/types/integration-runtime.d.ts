import type { TeamSecurityRuntime } from './team-security.ts';
import type { RuntimeObservability } from './runtime-observability.ts';
import { BackgroundSupervisor } from './background-supervisor.ts';
import { GitHubConnector } from './github-connector.ts';
export declare const INTEGRATION_ACTIONS: readonly ["security_snapshot", "network_set", "network_clear", "secret_register", "secret_issue_lease", "secret_revoke_lease", "secret_list_leases", "emergency_stop", "emergency_clear", "audit_export", "audit_verify", "usage_report", "usage_forecast", "usage_preflight", "usage_record_estimate", "usage_record_actual", "background_list", "background_inspect", "background_pause", "background_resume", "background_cancel", "background_stop", "background_ack_alert", "background_resolve_unknown", "background_watchdog", "github_publications"];
export type IntegrationAction = (typeof INTEGRATION_ACTIONS)[number];
export declare class IntegrationError extends Error {
    readonly status: number;
    readonly code: string;
    readonly details?: Record<string, unknown>;
    constructor(status: number, code: string, message: string, details?: Record<string, unknown>);
}
export interface RuntimeIntegrationDeps {
    /** Canonical workspace directory (not the state root). */
    readonly workspace: string;
    /** Canonical workspace state root (<workspace>/<stateDir>). */
    readonly stateRoot: string;
    readonly security?: TeamSecurityRuntime;
    readonly observability?: Pick<RuntimeObservability, 'config'>;
    readonly now?: () => number;
    /** Optional injected supervisor/connector factory for host adapters and tests. */
    readonly supervisor?: (stateRoot: string) => BackgroundSupervisor;
    readonly connector?: (stateRoot: string, repository: {
        owner: string;
        name: string;
    }) => GitHubConnector;
}
type Obj = Record<string, unknown>;
export declare class RuntimeIntegration {
    readonly deps: RuntimeIntegrationDeps;
    constructor(deps: RuntimeIntegrationDeps);
    private now;
    private requireSecurity;
    private liveTeam;
    /** The single canonical usage ledger path for this workspace. */
    usageFile(): string;
    private ledgerConfig;
    private openLedger;
    private withSupervisor;
    security(action: IntegrationAction, raw: Obj, actor: string): Promise<unknown>;
    usage(action: IntegrationAction, raw: Obj): Promise<unknown>;
    background(action: IntegrationAction, raw: Obj, actor: string, authorizeTeam: (teamId: string) => Promise<void>): Promise<unknown>;
    watchdog(raw: Obj): Promise<unknown>;
    githubPublications(raw: Obj): unknown;
}
export declare function integrationErrorPayload(error: unknown): {
    status: number;
    body: Record<string, unknown>;
} | undefined;
export {};
