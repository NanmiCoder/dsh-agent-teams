/** Adapter over the installed DSH sandbox capability services. Capability description and fail-closed assessment only; no mock confinement is fabricated here. */
export type TeamSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type HostSandboxRequirement = 'confined' | 'full';
export type SandboxEnforcement = 'full' | 'partial';
export interface HostSandboxSurface {
    readonly sandbox?: unknown;
    readonly sandboxPolicy?: unknown;
    readonly fs?: {
        readonly sandboxMode?: unknown;
    };
    readonly shell?: {
        readonly sandboxMode?: unknown;
    };
}
export interface SandboxCapabilitySnapshot {
    readonly status: 'available' | 'unavailable' | 'error';
    readonly runner?: string;
    readonly enforcement?: SandboxEnforcement;
    readonly sandboxServiceMounted: boolean;
    readonly sandboxPolicyServiceMounted: boolean;
    readonly filesystemConfinementAvailable: boolean;
    readonly shellConfinementAvailable: boolean;
    readonly configuredMemberMode: TeamSandboxMode;
    readonly guarantees: string;
    readonly note: string;
}
export interface SandboxDescribeService {
    describe?: (signal?: AbortSignal) => Promise<{
        runner?: unknown;
        enforcement?: unknown;
    } | undefined>;
}
export interface SandboxConfineService {
    confine?: (argv: readonly string[], policy: SandboxConfinePolicy, signal?: AbortSignal) => Promise<unknown>;
}
export interface SandboxConfinePolicy {
    readonly mode: 'read-only' | 'workspace-write';
    readonly workspaceRoot: string;
    readonly additionalWritableRoots?: readonly string[];
    readonly sessionId?: string;
}
export declare const SANDBOX_GUARANTEES = "Host sandbox is filesystem-only in the same kernel/world; it does not isolate network, processes, syscalls, devices or credentials.";
export declare const SANDBOX_PROBE_NOTE = "Backend description only (no functional OS execution probe); enforcement \"partial\" is not full isolation.";
export declare const WINDOWS_ACL_LIMITATIONS: readonly string[];
/** Describe the host sandbox capability from the real mounted services. Never throws; errors are reported as status "error". */
export declare function describeHostSandbox(surface: HostSandboxSurface, options: {
    configuredMemberMode: TeamSandboxMode;
    signal?: AbortSignal;
}): Promise<SandboxCapabilitySnapshot>;
export interface HostSandboxAssessment {
    readonly requirement: HostSandboxRequirement | null;
    readonly satisfied: boolean;
    readonly code: 'AGENT_TEAMS_SANDBOX_NOT_REQUIRED' | 'AGENT_TEAMS_SANDBOX_READY' | 'AGENT_TEAMS_SANDBOX_UNAVAILABLE' | 'AGENT_TEAMS_SANDBOX_SERVICE_MISSING' | 'AGENT_TEAMS_SANDBOX_MODE_UNSAFE' | 'AGENT_TEAMS_SANDBOX_PARTIAL_ENFORCEMENT';
    readonly reason: string;
    readonly platform: string;
    readonly runner?: string;
    readonly enforcement?: SandboxEnforcement;
    readonly windowsLimitations?: readonly string[];
}
/** Fail-closed assessment: a requirement is satisfied only with positive evidence of every enforcement surface. */
export declare function assessHostSandbox(snapshot: SandboxCapabilitySnapshot, requirement: HostSandboxRequirement | null | undefined, options?: {
    configuredMemberMode?: TeamSandboxMode;
}): HostSandboxAssessment;
export interface ConfinedMemberResult {
    readonly ok: boolean;
    readonly code?: 'AGENT_TEAMS_SANDBOX_UNAVAILABLE' | 'AGENT_TEAMS_SANDBOX_REFUSED' | 'AGENT_TEAMS_SANDBOX_PARTIAL_ENFORCEMENT';
    readonly reason?: string;
    readonly argv?: readonly string[];
    readonly enforcement?: SandboxEnforcement;
    readonly runner?: string;
    readonly denialSignatures?: readonly string[];
    readonly runnerFailureRules?: readonly unknown[];
    readonly assessment?: HostSandboxAssessment;
}
/**
 * Ask the real host provider to confine an argv for a member. Returns wrapped argv only when confinement is positively
 * attested; every missing surface, refusal, provider error or unchanged argv fails closed without an unconfined fallback.
 */
export declare function confineMemberArgv(surface: HostSandboxSurface, argv: readonly string[], policy: SandboxConfinePolicy, options?: {
    requirement?: HostSandboxRequirement;
    configuredMemberMode?: TeamSandboxMode;
    signal?: AbortSignal;
}): Promise<ConfinedMemberResult>;
