/** AgentTeams enforced member tool approvals, sandbox capability integration and audit hooks. */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { TeamState } from './types.ts';
import { type AuditVerificationResult, type SecurityAuditEvent, type SecurityRiskClass } from './security-audit.ts';
import { type NetworkPolicy, type NetworkPolicyInput } from './security-hardening-network.ts';
import { type HostSandboxAssessment, type HostSandboxRequirement, type SandboxCapabilitySnapshot, type TeamSandboxMode } from './security-hardening-sandbox.ts';
import { type IssueSecretLeaseRequest, type RegisterSecretReferenceRequest, type SecretLease, type SecretLeasePublicView, type SecretLeaseSummary, type SecretReference, type UseSecretLeaseRequest, type UseSecretLeaseResult } from './security-hardening-secrets.ts';
export type TeamSecurityMode = 'standard' | 'hardened';
export type { TeamSandboxMode, HostSandboxRequirement, SandboxCapabilitySnapshot } from './security-hardening-sandbox.ts';
export interface TeamSecurityConfig {
    mode?: TeamSecurityMode;
    memberSandbox?: TeamSandboxMode;
    /** Opt-in fail-closed host confinement requirement. Only valid in hardened mode. */
    requireHostSandbox?: HostSandboxRequirement;
    /** Opt-in egress allowlist metadata evaluated on network-classified member tool calls. */
    networkPolicy?: NetworkPolicyInput;
}
export interface ResolvedTeamSecurity {
    readonly mode: TeamSecurityMode;
    readonly memberSandbox: TeamSandboxMode;
    readonly requireHostSandbox?: HostSandboxRequirement;
    readonly networkPolicy?: NetworkPolicy;
}
export declare function parseTeamSecurityConfig(input: TeamSecurityConfig | undefined): ResolvedTeamSecurity;
export declare const DEFAULT_TEAM_SECURITY: ResolvedTeamSecurity;
/** Classify a tool for the hardened gate. Unknown tools are never assumed safe. */
export declare function classifyMemberTool(name: string): SecurityRiskClass;
export interface HardeningSnapshot {
    readonly version: 1;
    readonly requireHostSandbox: HostSandboxRequirement | null;
    readonly hostSandbox: HostSandboxAssessment;
    readonly previews: {
        readonly fileChanges: 'sanitized_unified_diff_within_bounds';
        readonly shell: 'bounded_redacted_command_with_risk_signals';
        readonly autoApproval: false;
        readonly note: string;
    };
    readonly auditIntegrity: AuditVerificationResult;
    readonly auditIntegrityNote: string;
}
export interface NetworkPolicySnapshot {
    readonly configured: boolean;
    readonly policy: NetworkPolicy | null;
    readonly enforcement: 'pre-execute-allowlist-for-network-classified-tools';
    readonly limitations: readonly string[];
}
export interface SecretsSnapshot extends SecretLeaseSummary {
    readonly scope: 'team';
    readonly status: 'ok' | 'error';
    readonly store: string;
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
    readonly hardening: HardeningSnapshot;
    readonly network: NetworkPolicySnapshot;
    readonly secrets: SecretsSnapshot;
    readonly limitations: readonly string[];
}
export interface TeamSecurityRuntime {
    readonly config: ResolvedTeamSecurity;
    bindTeam(stateRoot: string, team: TeamState): void;
    applyMemberSandbox(agent: Agent | undefined): boolean;
    /** Replace (or clear, with undefined) the egress allowlist used for network-classified member calls. */
    configureNetworkPolicy(policy: NetworkPolicyInput | undefined): NetworkPolicy | undefined;
    registerSecretReference(teamId: string, request: RegisterSecretReferenceRequest): SecretReference;
    issueSecretLease(teamId: string, request: IssueSecretLeaseRequest): SecretLease;
    useSecretLease(teamId: string, leaseId: string, request: UseSecretLeaseRequest): UseSecretLeaseResult;
    revokeSecretLease(teamId: string, leaseId: string, options?: {
        agentId?: string;
        now?: number;
    }): SecretLease;
    listSecretLeases(teamId: string, options?: {
        now?: number;
    }): {
        readonly references: readonly {
            id: string;
            name: string;
            provider: string;
            createdAt: string;
        }[];
        readonly leases: readonly SecretLeasePublicView[];
    };
    snapshot(input: {
        workspace: string;
        teamId: string;
        limit?: number;
        signal?: AbortSignal;
    }): Promise<SecuritySnapshot>;
}
/** Install the member pre/post-execute hooks and expose read-only capability/audit snapshots. */
export declare function installTeamSecurity(ctx: Context, config: ResolvedTeamSecurity, stateDir: string): TeamSecurityRuntime;
