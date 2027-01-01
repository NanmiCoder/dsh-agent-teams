/** AgentTeams enforced member tool approvals, sandbox capability integration and audit hooks. */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { TeamState } from './types.ts';
import { type AuditVerificationResult, type ExportedAuditVerification, type ExportedSecurityAudit, type SecurityAuditEvent, type SecurityRiskClass } from './security-audit.ts';
import { type NetworkPolicy, type NetworkPolicyInput } from './security-hardening-network.ts';
import { type HostSandboxAssessment, type HostSandboxRequirement, type SandboxCapabilitySnapshot, type TeamSandboxMode } from './security-hardening-sandbox.ts';
import { type IssueSecretLeaseRequest, type RegisterSecretReferenceRequest, type SecretLease, type SecretLeasePublicView, type SecretLeaseSummary, type SecretReference, type UseSecretLeaseRequest, type UseSecretLeaseResult } from './security-hardening-secrets.ts';
import { type ResolvedRolePolicy, type RoleGrant, type RoleKey, type RolePolicyConfig } from './security-hardening-policy.ts';
import { type ExecutionSecretResult, type VaultKeyProvider, type VaultSecretMetadata } from './security-hardening-vault.ts';
import { type EmergencyState, type EmergencyStatus } from './security-hardening-emergency.ts';
export { exportSecurityAudit, verifyExportedAudit } from './security-audit.ts';
export type { ExportedAuditVerification, ExportedSecurityAudit } from './security-audit.ts';
export type { ExecutionSecretResult, VaultKeyProvider, VaultSecretMetadata } from './security-hardening-vault.ts';
export { createEnvVaultKeyProvider, createFileVaultKeyProvider, createMemoryVaultKeyProvider } from './security-hardening-vault.ts';
export type { EmergencyState, EmergencyStatus } from './security-hardening-emergency.ts';
export { DEFAULT_ROLE_MATRIX, resolveRolePolicy, roleGrantFor } from './security-hardening-policy.ts';
export type { RoleGrant, RoleKey, RoleMatrix, RolePolicyConfig } from './security-hardening-policy.ts';
export type TeamSecurityMode = 'standard' | 'hardened';
export type { TeamSandboxMode, HostSandboxRequirement, SandboxCapabilitySnapshot } from './security-hardening-sandbox.ts';
export interface TeamSecurityConfig {
    mode?: TeamSecurityMode;
    memberSandbox?: TeamSandboxMode;
    /** Opt-in fail-closed host confinement requirement. Only valid in hardened mode. */
    requireHostSandbox?: HostSandboxRequirement;
    /** Opt-in egress allowlist metadata evaluated on network-classified member tool calls. */
    networkPolicy?: NetworkPolicyInput;
    /** Hardened-only role permission matrix. When omitted, DEFAULT_ROLE_MATRIX applies to role-bearing members. */
    rolePolicy?: RolePolicyConfig;
}
export interface ResolvedTeamSecurity {
    readonly mode: TeamSecurityMode;
    readonly memberSandbox: TeamSandboxMode;
    readonly requireHostSandbox?: HostSandboxRequirement;
    readonly networkPolicy?: NetworkPolicy;
    readonly rolePolicy?: ResolvedRolePolicy;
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
    readonly rolePolicy: {
        readonly version: number;
        readonly enforced: boolean;
        readonly defaultRole: RoleKey;
        readonly unknownRole: RoleKey;
        readonly matrix: Readonly<Record<RoleKey, RoleGrant>>;
        readonly limitations: readonly string[];
    };
    readonly emergencyControl: {
        readonly stopped: boolean;
        readonly corrupt: boolean;
        readonly reason: string;
        readonly updatedAt?: string;
        readonly actor?: string;
        readonly generation?: number;
        readonly limitations: readonly string[];
    };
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
    readonly vault: {
        readonly keyConfigured: boolean;
        readonly keyId: string | null;
        readonly status: 'ok' | 'error';
        readonly store: string;
        readonly secrets: readonly VaultSecretMetadata[];
        readonly limitations: readonly string[];
    };
}
export interface SecuritySnapshot {
    readonly ok: true;
    readonly mode: TeamSecurityMode;
    readonly hardened: boolean;
    readonly sandbox: SandboxCapabilitySnapshot;
    readonly auditExport: {
        readonly exportApi: 'exportSecurityAudit';
        readonly verifyApi: 'verifyExportedAudit';
        readonly format: 'agent-teams-security-audit-export@1';
        readonly note: string;
    };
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
    /** Configure the encryption key provider used by the encrypted vault. Without one, vault operations fail closed. */
    configureVaultKey(keyProvider: VaultKeyProvider | undefined): void;
    putVaultSecret(teamId: string, request: {
        readonly name: string;
        readonly value: string;
        readonly now?: number;
    }): VaultSecretMetadata;
    listVaultSecrets(teamId: string): readonly VaultSecretMetadata[];
    deleteVaultSecret(teamId: string, name: string): number;
    /** Redeem a lease and run the consumer with plaintext only at the execution boundary; the returned value is scrubbed. */
    redeemSecretLease<T>(teamId: string, request: {
        readonly leaseId: string;
        readonly agentId: string;
        readonly taskId?: string;
        readonly now?: number;
    }, consumer: (value: string, info: {
        readonly name: string;
        readonly leaseId: string;
    }) => T | Promise<T>): Promise<ExecutionSecretResult<T>>;
    /** Redeem several leases into an environment map for a child process boundary; the map never leaves the consumer callback. */
    redeemSecretEnv<T>(teamId: string, request: {
        readonly agentId: string;
        readonly taskId?: string;
        readonly now?: number;
        readonly bindings: readonly {
            readonly leaseId: string;
            readonly envVar: string;
        }[];
    }, consumer: (env: Readonly<Record<string, string>>, info: {
        readonly names: readonly string[];
    }) => T | Promise<T>): Promise<ExecutionSecretResult<T>>;
    /** Durably stop a team: deny further member calls, abort in-flight calls/approvals and revoke active secret leases. */
    emergencyStop(teamId: string, options: {
        readonly reason: string;
        readonly actor?: string;
        readonly now?: number;
    }): EmergencyStopResult;
    clearEmergencyStop(teamId: string, options?: {
        readonly actor?: string;
        readonly reason?: string;
        readonly now?: number;
    }): EmergencyState;
    emergencyStatus(teamId: string): EmergencyStatus;
    /** Redacted, portable export of retained audit metadata for offline verification. */
    exportAudit(options?: {
        readonly teamId?: string;
        readonly limit?: number;
    }): ExportedSecurityAudit;
    verifyAuditExport(exported: unknown, options?: {
        readonly trustedHead?: {
            readonly seq: number;
            readonly hash: string;
        };
    }): ExportedAuditVerification;
    snapshot(input: {
        workspace: string;
        teamId: string;
        limit?: number;
        signal?: AbortSignal;
    }): Promise<SecuritySnapshot>;
}
export interface EmergencyStopResult {
    readonly ok: true;
    readonly teamId: string;
    readonly stopped: true;
    readonly stoppedAt: string;
    readonly generation: number;
    readonly reason: string;
    readonly revokedLeaseIds: readonly string[];
    readonly abortedInFlight: boolean;
    readonly auditRecorded: boolean;
}
/** Install the member pre/post-execute hooks and expose read-only capability/audit snapshots. */
export declare function installTeamSecurity(ctx: Context, config: ResolvedTeamSecurity, stateDir: string): TeamSecurityRuntime;
