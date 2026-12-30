/** AgentTeams enforced member tool approvals, sandbox capability integration and audit hooks. */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { TeamState } from './types.ts';
import { type SecurityAuditEvent, type SecurityRiskClass } from './security-audit.ts';
export type TeamSecurityMode = 'standard' | 'hardened';
export type TeamSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export interface TeamSecurityConfig {
    mode?: TeamSecurityMode;
    memberSandbox?: TeamSandboxMode;
}
export interface ResolvedTeamSecurity {
    readonly mode: TeamSecurityMode;
    readonly memberSandbox: TeamSandboxMode;
}
export declare function parseTeamSecurityConfig(input: TeamSecurityConfig | undefined): ResolvedTeamSecurity;
export declare const DEFAULT_TEAM_SECURITY: ResolvedTeamSecurity;
/** Classify a tool for the hardened gate. Unknown tools are never assumed safe. */
export declare function classifyMemberTool(name: string): SecurityRiskClass;
export interface SandboxCapabilitySnapshot {
    readonly status: 'available' | 'unavailable' | 'error';
    readonly runner?: string;
    readonly enforcement?: 'full' | 'partial';
    readonly sandboxServiceMounted: boolean;
    readonly sandboxPolicyServiceMounted: boolean;
    readonly filesystemConfinementAvailable: boolean;
    readonly shellConfinementAvailable: boolean;
    readonly configuredMemberMode: TeamSandboxMode;
    readonly guarantees: string;
    readonly note: string;
}
export interface SecuritySnapshot {
    readonly ok: true;
    readonly mode: TeamSecurityMode;
    readonly hardened: boolean;
    readonly sandbox: SandboxCapabilitySnapshot;
    readonly audit: {
        readonly retention: string;
        readonly events: readonly SecurityAuditEvent[];
        readonly stored: number;
        readonly truncated: boolean;
        readonly teamOnly: true;
    };
    readonly limitations: readonly string[];
}
export interface TeamSecurityRuntime {
    readonly config: ResolvedTeamSecurity;
    bindTeam(stateRoot: string, team: TeamState): void;
    applyMemberSandbox(agent: Agent | undefined): boolean;
    snapshot(input: {
        workspace: string;
        teamId: string;
        limit?: number;
        signal?: AbortSignal;
    }): Promise<SecuritySnapshot>;
}
/** Install the member pre/post-execute hooks and expose read-only capability/audit snapshots. */
export declare function installTeamSecurity(ctx: Context, config: ResolvedTeamSecurity, stateDir: string): TeamSecurityRuntime;
