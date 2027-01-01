/** Role-based member permission matrix for hardened AgentTeams security. Pure policy evaluation plus host-sandbox requirement derivation. */
import type { SecurityRiskClass } from './security-audit.ts';
import type { TeamSandboxMode } from './security-hardening-sandbox.ts';
export declare const ROLE_POLICY_VERSION = 1;
export type RoleKey = 'lead' | 'implementer' | 'reviewer' | 'observer' | 'member';
export type RoleNetworkGrant = 'none' | 'allowlist' | 'any';
export type RoleProcessGrant = 'none' | 'confined' | 'any';
export type RoleFilesystemGrant = 'read' | 'write';
export type RoleSecretsGrant = 'none' | 'lease' | 'issue';
/** One role's enforceable permissions. `member` is the legacy baseline for members without a role description. */
export interface RoleGrant {
    /** 'all' or the exact risk classes this role may invoke. Anything else is denied before approval. */
    readonly tools: 'all' | readonly SecurityRiskClass[];
    readonly filesystem: RoleFilesystemGrant;
    readonly network: RoleNetworkGrant;
    readonly process: RoleProcessGrant;
    readonly secrets: RoleSecretsGrant;
}
export type RoleMatrix = Readonly<Record<RoleKey, RoleGrant>>;
export interface RolePolicyConfig {
    /** Enforce the matrix in hardened mode. Defaults to true when rolePolicy is configured. */
    readonly enforce?: boolean;
    /** Role key used for members whose role description is missing. Defaults to 'member' (legacy baseline). */
    readonly defaultRole?: RoleKey;
    /** Role key used for unrecognized non-empty role descriptions. Defaults to 'observer' (least privilege). */
    readonly unknownRole?: RoleKey;
    /** Per-role narrowing overrides merged over DEFAULT_ROLE_MATRIX. */
    readonly overrides?: Partial<Record<RoleKey, Partial<RoleGrant>>>;
}
export interface ResolvedRolePolicy {
    readonly enforce: boolean;
    readonly defaultRole: RoleKey;
    readonly unknownRole: RoleKey;
    readonly matrix: RoleMatrix;
}
/**
 * Default matrix. Every non-read-only call in hardened mode still goes through the host
 * approval service; the matrix can only narrow what a role may even ask for.
 * - lead: orchestrates; may request any tool class, writes files, but network stays allowlist-governed and processes stay confined.
 * - implementer: reads, writes files and runs confined processes; no composite tools, no unknown tools.
 * - reviewer: read-only tools, confined shell for reproducible checks, no file writes, allowlist-only network, lease-only secrets.
 * - observer: read-only + coordination only; no network, process or secrets.
 * - member: legacy role-less baseline (all classes, approval still mandatory, active network policy still applies).
 */
export declare const DEFAULT_ROLE_MATRIX: RoleMatrix;
/** Validate and resolve role policy configuration. Overrides may only narrow DEFAULT_ROLE_MATRIX. */
export declare function resolveRolePolicy(config: RolePolicyConfig | undefined): ResolvedRolePolicy;
export declare const DEFAULT_ROLE_POLICY: ResolvedRolePolicy;
/**
 * Map a free-form team member role description to a matrix key.
 * Missing role -> defaultRole (legacy baseline). Recognized keywords pick the matching profile.
 * Any other non-empty description -> unknownRole (least privilege by default), never silently permissive.
 */
export declare function resolveMemberRoleKey(role: string | undefined, policy?: ResolvedRolePolicy): {
    readonly roleKey: RoleKey;
    readonly matched: 'missing' | 'keyword' | 'exact' | 'unknown';
    readonly role?: string;
};
export declare function roleGrantFor(role: string | undefined, policy?: ResolvedRolePolicy): {
    readonly roleKey: RoleKey;
    readonly matched: string;
    readonly role?: string;
    readonly grant: RoleGrant;
};
export interface RoleToolEvaluation {
    readonly allowed: boolean;
    readonly code?: 'AGENT_TEAMS_ROLE_DENIED';
    readonly reason?: string;
    /** True when this call needs positively proven host confinement of process spawning. */
    readonly requiresConfinedProcess: boolean;
}
/** Evaluate whether the member's role may invoke a tool of the given risk class. */
export declare function evaluateRoleToolAccess(input: {
    readonly memberName: string;
    readonly role?: string;
    readonly roleKey: RoleKey;
    readonly grant: RoleGrant;
    readonly risk: SecurityRiskClass;
    readonly toolName: string;
}): RoleToolEvaluation;
/** Network grant check. Returns a denial code/reason when the role forbids the egress attempt outright. */
export declare function evaluateRoleNetworkAccess(input: {
    readonly memberName: string;
    readonly roleKey: RoleKey;
    readonly grant: RoleGrant;
    readonly policyConfigured: boolean;
    readonly toolName: string;
}): {
    readonly allowed: boolean;
    readonly code?: 'AGENT_TEAMS_ROLE_DENIED';
    readonly reason?: string;
};
/** Effective OS sandbox member mode for a role: read-only roles can never get a writable member sandbox. */
export declare function effectiveMemberSandboxMode(configured: TeamSandboxMode, grant: RoleGrant | undefined): TeamSandboxMode;
export declare const ROLE_POLICY_LIMITATIONS: readonly string[];
