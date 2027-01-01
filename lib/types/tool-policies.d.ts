/**
 * Owner-declared, reusable per-member tool policies (#59).
 *
 * A deployment owner declares reusable policies under `toolPolicies`; a member
 * *selects* one by id (`tool_policy` on `agent_teams_add_member`, an inline
 * plan member, or a profile member row). The Captain model can therefore only
 * choose an existing policy — it can never submit raw allow/deny lists or
 * invent one at runtime.
 *
 * One pure resolver turns the selection into the immutable effective filter
 * that is persisted on the member (`toolPolicy` + `toolFilter`) and handed to
 * the existing `startContinuable({ toolFilter })` seam, which hides the named
 * tools from the child's schemas and rejects their execution. This is tool
 * visibility / invocation policy for global tools, not an OS sandbox.
 *
 * Invariants (issue #59):
 * 1. the captain-only deny list always applies and cannot be undone by a
 *    policy — the host intersects `allow` and `deny`, so a denied name never
 *    becomes visible again;
 * 2. the four member coordination tools stay available, and a policy may not
 *    deny them;
 * 3. an allow-list policy explicitly includes those coordination tools;
 * 4. the effective deny list is the union of the policy deny list and the
 *    captain-only deny list.
 * @module dsh-agent-teams/tool-policies
 */
/**
 * Deny names the lenient spawn retry may drop when the host reports them
 * unknown: exactly the built-in captain-only and depth entries (#163/#164).
 * Names an owner policy declares are never relaxed — a policy that the host
 * cannot apply must fail loud instead of silently applying a different one.
 */
export declare const BUILTIN_DENY_TOOLS: readonly string[];
/** One owner-declared reusable member tool policy. */
export interface MemberToolPolicy {
    /** Global tool names that stay visible; coordination tools are added automatically. */
    allow?: string[];
    /** Global tool names removed from visibility; captain-only tools are added automatically. */
    deny?: string[];
}
/** The immutable effective filter of one member. */
export interface MemberToolFilter {
    /** Visible global tools; absent means "no allow-list" (everything not denied stays). */
    allow?: string[];
    /** Removed global tools; never empty (the captain-only deny list is always included). */
    deny: string[];
}
/** How the running host resolves the depth entries; both fields are optional. */
export interface ToolPolicyContext {
    /** Member delegation depth cap; `0` denies the host delegation tools when they exist. */
    maxDepth?: number;
    /** Names the host's `tools.restrict()` would admit, or undefined without a registry view. */
    knownTools?: ReadonlySet<string>;
}
/** Trim, drop blanks, and de-duplicate names, preserving first-seen order. */
export declare function dedupeToolNames(names: readonly string[]): string[];
/**
 * Validate and normalize one declared policy. Empty policies and empty lists
 * are configuration mistakes: an `allow: []` policy would hide even the
 * coordination tools, and a policy with neither list restricts nothing.
 * Denying a required coordination tool is rejected for the same reason.
 * @param id - the policy id, used in error messages.
 * @param policy - the declared policy.
 * @returns the normalized policy (trimmed, de-duplicated, blanks dropped).
 */
export declare function normalizeToolPolicy(id: string, policy: MemberToolPolicy): MemberToolPolicy;
/**
 * Validate every configured policy once, at plugin mount, so a malformed
 * deployment config fails loud instead of at the first member creation.
 * @param raw - the configured `toolPolicies` map.
 * @returns normalized policies keyed by trimmed id.
 */
export declare function parseToolPolicies(raw: Record<string, MemberToolPolicy> | undefined | null): Record<string, MemberToolPolicy>;
/**
 * The policy behind one selected id, or `undefined` when this deployment no
 * longer declares it (a config change after the member was created). Used on
 * paths that must not fail a durable record merely because the owner edited
 * configuration; selection itself uses {@link requireToolPolicy}.
 * @param policies - normalized configured policies.
 * @param id - the selected policy id.
 * @returns the declared policy, or undefined.
 */
export declare function optionalToolPolicy(policies: Record<string, MemberToolPolicy>, id: string): MemberToolPolicy | undefined;
/**
 * The deny names one spawn may relax for a member that selected a policy.
 *
 * The built-in captain/depth entries keep the #163/#164 recovery path, but a
 * name the owner explicitly declared in the policy's own `deny` list is never
 * relaxable — even when it is also a built-in entry (`send_message` and
 * `subagent` are depth entries, and every captain-only name is a built-in
 * deny). Dropping such a name would spawn the member under a different policy
 * than the owner declared, which is contract drift rather than recovery.
 * @param policy - the member's selected policy, or undefined when the member
 *   selected none (or the id is no longer configured).
 * @param policySelected - whether the member selected a policy at all. A
 *   selected id whose policy is no longer configured relaxes nothing, so the
 *   member fails loud instead of spawning under an unknown filter.
 * @returns the deny names the lenient retry may drop.
 */
export declare function memberSpawnRelaxableDeny(policy: MemberToolPolicy | undefined, policySelected?: boolean): readonly string[];
/**
 * The policy behind one selected id. A model-facing selection may only name a
 * policy the deployment owner declared, so an unknown id is an error raised
 * before any member is persisted.
 * @param policies - normalized configured policies.
 * @param id - the selected policy id.
 * @returns the declared policy.
 */
export declare function requireToolPolicy(policies: Record<string, MemberToolPolicy>, id: string): MemberToolPolicy;
/**
 * Turn a selected policy (or no policy) into the immutable effective filter.
 *
 * Without `knownTools` the host's delegation names are forwarded verbatim, as
 * before #163: the spawn retry drops whatever the host reports unknown.
 * @param policy - the normalized policy, or undefined for the legacy behavior.
 * @param context - depth cap and the host's restrictable-name view.
 * @returns the effective filter handed to `startContinuable`.
 */
export declare function resolveMemberToolFilter(policy: MemberToolPolicy | undefined, context?: ToolPolicyContext): MemberToolFilter;
/** Built-in role preset ids. An owner policy with the same id overrides the preset. */
export declare const ROLE_TOOL_POLICY_PRESET_IDS: readonly ["reviewer", "tester", "coder"];
export type RoleToolPolicyPresetId = typeof ROLE_TOOL_POLICY_PRESET_IDS[number];
/**
 * Frozen built-in role presets. They reuse the ordinary allow-list resolver:
 * the four member coordination tools are added by the resolver, captain-only
 * tools cannot be re-admitted, and an explicit member policy always wins.
 * - reviewer: read-only inspection (no file writers and no shell).
 * - tester: inspection plus the native shell to run tests; no file writers.
 * - coder: workspace file inspection and editing (write/edit/apply_patch).
 *
 * These are model tool visibility/invocation policies, not an OS sandbox.
 * In particular a shell admitted to tester is arbitrary code execution and
 * is not prevented from writing files by this layer.
 */
export declare const ROLE_TOOL_POLICY_PRESETS: Readonly<Record<RoleToolPolicyPresetId, MemberToolPolicy>>;
/** Canonical built-in preset id for a role, matching only trimmed, case-folded exact names. */
export declare function roleToolPolicyPresetId(role: string | undefined): RoleToolPolicyPresetId | undefined;
/** Merge owner-declared policies over the built-ins; owner entries win by id. */
export declare function withRoleToolPolicyPresets(ownerPolicies?: Readonly<Record<string, MemberToolPolicy>>): Readonly<Record<string, MemberToolPolicy>>;
/**
 * Resolve one member's effective policy selection: an explicit id wins,
 * otherwise a canonical built-in role selects its preset. An unrecognised
 * role without an explicit id keeps the legacy unfiltered member behavior.
 */
export declare function resolveRoleToolPolicy(policies: Record<string, MemberToolPolicy>, requestedId: string | undefined, role: string | undefined): {
    id: string;
    policy: MemberToolPolicy;
} | undefined;
/** Optional allow-list names a spawn may relax only for an untouched built-in preset. */
export declare function memberSpawnRelaxableAllow(policies: Record<string, MemberToolPolicy>, id: string): readonly string[];
