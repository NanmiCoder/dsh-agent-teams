export const ROLE_POLICY_VERSION = 1;
const ALL_RISKS = ['read_only', 'coordination', 'network', 'filesystem_write', 'shell', 'unknown'];
/**
 * Default matrix. Every non-read-only call in hardened mode still goes through the host
 * approval service; the matrix can only narrow what a role may even ask for.
 * - lead: orchestrates; may request any tool class, writes files, but network stays allowlist-governed and processes stay confined.
 * - implementer: reads, writes files and runs confined processes; no composite tools, no unknown tools.
 * - reviewer: read-only tools, confined shell for reproducible checks, no file writes, allowlist-only network, lease-only secrets.
 * - observer: read-only + coordination only; no network, process or secrets.
 * - member: legacy role-less baseline (all classes, approval still mandatory, active network policy still applies).
 */
export const DEFAULT_ROLE_MATRIX = {
    lead: { tools: 'all', filesystem: 'write', network: 'allowlist', process: 'confined', secrets: 'issue' },
    implementer: { tools: ['read_only', 'coordination', 'network', 'filesystem_write', 'shell'], filesystem: 'write', network: 'allowlist', process: 'confined', secrets: 'issue' },
    reviewer: { tools: ['read_only', 'coordination', 'network', 'shell'], filesystem: 'read', network: 'allowlist', process: 'confined', secrets: 'lease' },
    observer: { tools: ['read_only', 'coordination'], filesystem: 'read', network: 'none', process: 'none', secrets: 'none' },
    member: { tools: 'all', filesystem: 'write', network: 'any', process: 'any', secrets: 'issue' },
};
const ROLE_KEYS = ['lead', 'implementer', 'reviewer', 'observer', 'member'];
const RISK_VALUES = ['read_only', 'coordination', 'shell', 'filesystem_write', 'network', 'code_execution', 'unknown'];
function isRoleKey(value) { return typeof value === 'string' && ROLE_KEYS.includes(value); }
function parseGrant(base, patch, key) {
    if (patch === undefined)
        return base;
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch))
        throw new Error(`agent-teams: invalid security.rolePolicy.overrides.${key}; expected an object`);
    const allowedKeys = new Set(['tools', 'filesystem', 'network', 'process', 'secrets']);
    for (const field of Object.keys(patch))
        if (!allowedKeys.has(field))
            throw new Error(`agent-teams: unknown field security.rolePolicy.overrides.${key}.${field}`);
    let tools = base.tools;
    if (patch.tools !== undefined) {
        if (patch.tools !== 'all') {
            if (!Array.isArray(patch.tools))
                throw new Error(`agent-teams: security.rolePolicy.overrides.${key}.tools must be "all" or an array of risk classes`);
            for (const risk of patch.tools)
                if (!RISK_VALUES.includes(risk))
                    throw new Error(`agent-teams: invalid risk class in security.rolePolicy.overrides.${key}.tools`);
            tools = [...new Set(patch.tools)];
        }
        else
            tools = 'all';
    }
    // Overrides may only narrow relative to the default matrix: widening a role must be an explicit matrix replacement, not an override.
    if (!narrowsTools(tools, base.tools))
        throw new Error(`agent-teams: security.rolePolicy.overrides.${key}.tools may only narrow the default role grant`);
    const filesystem = patch.filesystem ?? base.filesystem;
    if (filesystem !== 'read' && filesystem !== 'write')
        throw new Error(`agent-teams: invalid security.rolePolicy.overrides.${key}.filesystem`);
    if (base.filesystem === 'read' && filesystem === 'write')
        throw new Error(`agent-teams: security.rolePolicy.overrides.${key}.filesystem may only narrow the default role grant`);
    const network = patch.network ?? base.network;
    if (network !== 'none' && network !== 'allowlist' && network !== 'any')
        throw new Error(`agent-teams: invalid security.rolePolicy.overrides.${key}.network`);
    if (NETWORK_RANK[network] > NETWORK_RANK[base.network])
        throw new Error(`agent-teams: security.rolePolicy.overrides.${key}.network may only narrow the default role grant`);
    const process = patch.process ?? base.process;
    if (process !== 'none' && process !== 'confined' && process !== 'any')
        throw new Error(`agent-teams: invalid security.rolePolicy.overrides.${key}.process`);
    if (PROCESS_RANK[process] > PROCESS_RANK[base.process])
        throw new Error(`agent-teams: security.rolePolicy.overrides.${key}.process may only narrow the default role grant`);
    const secrets = patch.secrets ?? base.secrets;
    if (secrets !== 'none' && secrets !== 'lease' && secrets !== 'issue')
        throw new Error(`agent-teams: invalid security.rolePolicy.overrides.${key}.secrets`);
    if (SECRETS_RANK[secrets] > SECRETS_RANK[base.secrets])
        throw new Error(`agent-teams: security.rolePolicy.overrides.${key}.secrets may only narrow the default role grant`);
    return { tools: tools === 'all' ? 'all' : tools, filesystem, network, process, secrets };
}
const NETWORK_RANK = { none: 0, allowlist: 1, any: 2 };
const PROCESS_RANK = { none: 0, confined: 1, any: 2 };
const SECRETS_RANK = { none: 0, lease: 1, issue: 2 };
function narrowsTools(next, base) {
    if (base === 'all')
        return true;
    if (next === 'all')
        return false;
    return next.every(risk => base.includes(risk));
}
/** Validate and resolve role policy configuration. Overrides may only narrow DEFAULT_ROLE_MATRIX. */
export function resolveRolePolicy(config) {
    const enforce = config?.enforce ?? (config !== undefined);
    if (typeof enforce !== 'boolean')
        throw new Error('agent-teams: security.rolePolicy.enforce must be a boolean');
    const defaultRole = config?.defaultRole ?? 'member';
    if (!isRoleKey(defaultRole))
        throw new Error('agent-teams: security.rolePolicy.defaultRole must be one of lead, implementer, reviewer, observer, member');
    const unknownRole = config?.unknownRole ?? 'observer';
    if (!isRoleKey(unknownRole))
        throw new Error('agent-teams: security.rolePolicy.unknownRole must be one of lead, implementer, reviewer, observer, member');
    const overrides = config?.overrides ?? {};
    if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides))
        throw new Error('agent-teams: security.rolePolicy.overrides must be an object');
    const matrix = {};
    for (const key of ROLE_KEYS) {
        for (const supplied of Object.keys(overrides))
            if (!isRoleKey(supplied))
                throw new Error(`agent-teams: unknown role security.rolePolicy.overrides.${supplied}`);
        matrix[key] = parseGrant(DEFAULT_ROLE_MATRIX[key], overrides[key], key);
    }
    return { enforce, defaultRole, unknownRole, matrix };
}
export const DEFAULT_ROLE_POLICY = resolveRolePolicy({ enforce: true });
/**
 * Map a free-form team member role description to a matrix key.
 * Missing role -> defaultRole (legacy baseline). Recognized keywords pick the matching profile.
 * Any other non-empty description -> unknownRole (least privilege by default), never silently permissive.
 */
export function resolveMemberRoleKey(role, policy = DEFAULT_ROLE_POLICY) {
    const raw = typeof role === 'string' ? role.trim().toLowerCase() : '';
    if (raw === '')
        return { roleKey: policy.defaultRole, matched: 'missing' };
    if (isRoleKey(raw))
        return { roleKey: raw, matched: 'exact', role: role?.trim() };
    if (/(^|[^a-z])(lead|captain|orchestrat|coordinator|chief)([^a-z]|$)/.test(raw))
        return { roleKey: 'lead', matched: 'keyword', role: role?.trim() };
    if (/(^|[^a-z])(reviewer?|audit(or|ing)?|qa|verifier|verification|tester|testing)([^a-z]|$)/.test(raw))
        return { roleKey: 'reviewer', matched: 'keyword', role: role?.trim() };
    if (/(^|[^a-z])(observer?|researcher?|research|analyst|analysis|read[- ]?only)([^a-z]|$)/.test(raw))
        return { roleKey: 'observer', matched: 'keyword', role: role?.trim() };
    if (/(^|[^a-z])(implement(er|or)?|engineer|developer|coder|programmer|builder|devops|platform)([^a-z]|$)/.test(raw))
        return { roleKey: 'implementer', matched: 'keyword', role: role?.trim() };
    return { roleKey: policy.unknownRole, matched: 'unknown', role: role?.trim() };
}
export function roleGrantFor(role, policy = DEFAULT_ROLE_POLICY) {
    const resolved = resolveMemberRoleKey(role, policy);
    return { ...resolved, grant: policy.matrix[resolved.roleKey] };
}
/** Evaluate whether the member's role may invoke a tool of the given risk class. */
export function evaluateRoleToolAccess(input) {
    const allowedByList = input.grant.tools === 'all' || input.grant.tools.includes(input.risk);
    const needsProcess = input.risk === 'shell' || input.risk === 'code_execution';
    const requiresConfinedProcess = needsProcess && input.grant.process === 'confined';
    if (input.grant.process === 'none' && needsProcess) {
        return { allowed: false, code: 'AGENT_TEAMS_ROLE_DENIED', reason: `AgentTeams role "${input.roleKey}" (member "${input.memberName}"${input.role ? `, role "${input.role}"` : ''}) may not use process-spawning tool "${input.toolName}" (${input.risk} risk): process permission is "none"`, requiresConfinedProcess: false };
    }
    if (!allowedByList) {
        return { allowed: false, code: 'AGENT_TEAMS_ROLE_DENIED', reason: `AgentTeams role "${input.roleKey}" (member "${input.memberName}"${input.role ? `, role "${input.role}"` : ''}) is not permitted to use tool "${input.toolName}" (${input.risk} risk): the role's tool grant does not include "${input.risk}"`, requiresConfinedProcess };
    }
    return { allowed: true, requiresConfinedProcess };
}
/** Network grant check. Returns a denial code/reason when the role forbids the egress attempt outright. */
export function evaluateRoleNetworkAccess(input) {
    if (input.grant.network === 'none')
        return { allowed: false, code: 'AGENT_TEAMS_ROLE_DENIED', reason: `AgentTeams role "${input.roleKey}" (member "${input.memberName}") has no network permission; "${input.toolName}" is denied` };
    if (input.grant.network === 'allowlist') {
        if (!input.policyConfigured)
            return { allowed: false, code: 'AGENT_TEAMS_ROLE_DENIED', reason: `AgentTeams role "${input.roleKey}" (member "${input.memberName}") may use network tools only under an explicit egress allowlist, but no network policy is configured; "${input.toolName}" is denied` };
    }
    return { allowed: true };
}
/** Effective OS sandbox member mode for a role: read-only roles can never get a writable member sandbox. */
export function effectiveMemberSandboxMode(configured, grant) {
    if (grant !== undefined && grant.filesystem === 'read')
        return 'read-only';
    return configured;
}
export const ROLE_POLICY_LIMITATIONS = [
    'The role matrix is enforced at the host tools/pre-execute boundary for role-bound team members. It cannot stop code already running inside a process; OS-level containment still depends on the host sandbox provider.',
    'process "confined" requires a positively reported host sandbox for every shell call in hardened mode; when the host cannot confine processes the call is denied (fail closed).',
    'network "allowlist" requires an explicit configured network policy and is still argument-inspection only (no DNS or packet filtering).',
    'Role descriptions are free-form; only recognized keywords map to profiles. Unrecognized descriptions fall back to the least-privilege observer profile unless configured otherwise. Members without any role keep the legacy member baseline.',
    'Membership and role text are trusted host-written team state; a compromised host or captain that can edit team state can change roles.',
];
