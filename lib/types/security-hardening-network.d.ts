export declare const NETWORK_POLICY_VERSION = 1;
export type NetworkScheme = 'https' | 'http';
export declare const NETWORK_POLICY_NOTE = "Allowlist evaluation inspects URLs exposed in parsed tool arguments before execution. It performs no DNS resolution, does not see hostname resolution results or raw sockets, and is not a packet filter or OS egress firewall: tools without inspectable URLs are denied unless explicitly listed in allowOpaqueTools. Wildcard entries never match IP literals or localhost.";
export interface NetworkPolicyInput {
    readonly allowedHosts?: readonly string[];
    readonly allowedSchemes?: readonly string[];
    readonly allowOpaqueTools?: readonly string[];
}
export interface NetworkPolicy {
    readonly version: 1;
    readonly defaultAction: 'deny';
    readonly allowedHosts: readonly string[];
    readonly allowedSchemes: readonly NetworkScheme[];
    readonly allowPrivateAddresses: boolean;
    readonly allowOpaqueTools: readonly string[];
    readonly note: string;
}
export interface NetworkTargetResult {
    readonly origin?: string;
    readonly scheme?: string;
    readonly host?: string;
    readonly port?: number;
    readonly verdict: 'allowed' | 'denied' | 'unparsed';
    readonly reason?: string;
}
export interface NetworkDecision {
    readonly allowed: boolean;
    readonly code?: 'AGENT_TEAMS_NETWORK_DENIED';
    readonly reason: string;
    readonly targets: readonly NetworkTargetResult[];
}
export interface NetworkEnforcementInput {
    readonly toolName: string;
    readonly arguments?: unknown;
}
export interface NetworkEnforcementDecision {
    readonly allowed: boolean;
    readonly code?: 'AGENT_TEAMS_NETWORK_DENIED';
    readonly reason: string;
    readonly targets: readonly NetworkTargetResult[];
}
/** Parse and validate operator-supplied egress allowlist metadata. Invalid entries throw; no insecure fallback is produced. */
export declare function parseNetworkPolicy(input?: NetworkPolicyInput): NetworkPolicy;
export declare function isPrivateOrSpecialAddress(host: string): boolean;
/** Evaluate one network-risk tool call against a policy. Every inspectable URL must match; uninspectable calls fail closed unless explicitly opaque-allowlisted. */
export declare function evaluateNetworkToolCall(policy: NetworkPolicy, toolName: string, args?: unknown): NetworkDecision;
/** Enforcement hook for hosts that own their own pre-execution pipeline. Returns a pure decision; it never performs the call. */
export declare function createNetworkEnforcementHook(policy: NetworkPolicy | undefined): (input: NetworkEnforcementInput) => NetworkEnforcementDecision;
export declare const NETWORK_POLICY_LIMITATIONS: readonly string[];
