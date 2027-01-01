/** Role-based member permission matrix for hardened AgentTeams security. Pure policy evaluation plus host-sandbox requirement derivation. */
import type { SecurityRiskClass } from './security-audit.ts'
import type { TeamSandboxMode } from './security-hardening-sandbox.ts'

export const ROLE_POLICY_VERSION = 1

export type RoleKey = 'lead' | 'implementer' | 'reviewer' | 'observer' | 'member'
export type RoleNetworkGrant = 'none' | 'allowlist' | 'any'
export type RoleProcessGrant = 'none' | 'confined' | 'any'
export type RoleFilesystemGrant = 'read' | 'write'
export type RoleSecretsGrant = 'none' | 'lease' | 'issue'

/** One role's enforceable permissions. `member` is the legacy baseline for members without a role description. */
export interface RoleGrant {
  /** 'all' or the exact risk classes this role may invoke. Anything else is denied before approval. */
  readonly tools: 'all' | readonly SecurityRiskClass[]
  readonly filesystem: RoleFilesystemGrant
  readonly network: RoleNetworkGrant
  readonly process: RoleProcessGrant
  readonly secrets: RoleSecretsGrant
}

export type RoleMatrix = Readonly<Record<RoleKey, RoleGrant>>

export interface RolePolicyConfig {
  /** Enforce the matrix in hardened mode. Defaults to true when rolePolicy is configured. */
  readonly enforce?: boolean
  /** Role key used for members whose role description is missing. Defaults to 'member' (legacy baseline). */
  readonly defaultRole?: RoleKey
  /** Role key used for unrecognized non-empty role descriptions. Defaults to 'observer' (least privilege). */
  readonly unknownRole?: RoleKey
  /** Per-role narrowing overrides merged over DEFAULT_ROLE_MATRIX. */
  readonly overrides?: Partial<Record<RoleKey, Partial<RoleGrant>>>
}
export interface ResolvedRolePolicy {
  readonly enforce: boolean
  readonly defaultRole: RoleKey
  readonly unknownRole: RoleKey
  readonly matrix: RoleMatrix
}

const ALL_RISKS: readonly SecurityRiskClass[] = ['read_only', 'coordination', 'network', 'filesystem_write', 'shell', 'unknown']

/**
 * Default matrix. Every non-read-only call in hardened mode still goes through the host
 * approval service; the matrix can only narrow what a role may even ask for.
 * - lead: orchestrates; may request any tool class, writes files, but network stays allowlist-governed and processes stay confined.
 * - implementer: reads, writes files and runs confined processes; no composite tools, no unknown tools.
 * - reviewer: read-only tools, confined shell for reproducible checks, no file writes, allowlist-only network, lease-only secrets.
 * - observer: read-only + coordination only; no network, process or secrets.
 * - member: legacy role-less baseline (all classes, approval still mandatory, active network policy still applies).
 */
export const DEFAULT_ROLE_MATRIX: RoleMatrix = {
  lead: { tools: 'all', filesystem: 'write', network: 'allowlist', process: 'confined', secrets: 'issue' },
  implementer: { tools: ['read_only', 'coordination', 'network', 'filesystem_write', 'shell'], filesystem: 'write', network: 'allowlist', process: 'confined', secrets: 'issue' },
  reviewer: { tools: ['read_only', 'coordination', 'network', 'shell'], filesystem: 'read', network: 'allowlist', process: 'confined', secrets: 'lease' },
  observer: { tools: ['read_only', 'coordination'], filesystem: 'read', network: 'none', process: 'none', secrets: 'none' },
  member: { tools: 'all', filesystem: 'write', network: 'any', process: 'any', secrets: 'issue' },
}

const ROLE_KEYS: readonly RoleKey[] = ['lead', 'implementer', 'reviewer', 'observer', 'member']
const RISK_VALUES: readonly SecurityRiskClass[] = ['read_only', 'coordination', 'shell', 'filesystem_write', 'network', 'code_execution', 'unknown']

function isRoleKey(value: unknown): value is RoleKey { return typeof value === 'string' && (ROLE_KEYS as readonly string[]).includes(value) }

function parseGrant(base: RoleGrant, patch: Partial<RoleGrant> | undefined, key: string): RoleGrant {
  if (patch === undefined) return base
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) throw new Error(`agent-teams: invalid security.rolePolicy.overrides.${key}; expected an object`)
  const allowedKeys = new Set(['tools', 'filesystem', 'network', 'process', 'secrets'])
  for (const field of Object.keys(patch)) if (!allowedKeys.has(field)) throw new Error(`agent-teams: unknown field security.rolePolicy.overrides.${key}.${field}`)
  let tools = base.tools
  if (patch.tools !== undefined) {
    if (patch.tools !== 'all') {
      if (!Array.isArray(patch.tools)) throw new Error(`agent-teams: security.rolePolicy.overrides.${key}.tools must be "all" or an array of risk classes`)
      for (const risk of patch.tools) if (!RISK_VALUES.includes(risk as SecurityRiskClass)) throw new Error(`agent-teams: invalid risk class in security.rolePolicy.overrides.${key}.tools`)
      tools = [...new Set(patch.tools)]
    } else tools = 'all'
  }
  // Overrides may only narrow relative to the default matrix: widening a role must be an explicit matrix replacement, not an override.
  if (!narrowsTools(tools, base.tools)) throw new Error(`agent-teams: security.rolePolicy.overrides.${key}.tools may only narrow the default role grant`)
  const filesystem = patch.filesystem ?? base.filesystem
  if (filesystem !== 'read' && filesystem !== 'write') throw new Error(`agent-teams: invalid security.rolePolicy.overrides.${key}.filesystem`)
  if (base.filesystem === 'read' && filesystem === 'write') throw new Error(`agent-teams: security.rolePolicy.overrides.${key}.filesystem may only narrow the default role grant`)
  const network = patch.network ?? base.network
  if (network !== 'none' && network !== 'allowlist' && network !== 'any') throw new Error(`agent-teams: invalid security.rolePolicy.overrides.${key}.network`)
  if (NETWORK_RANK[network] > NETWORK_RANK[base.network]) throw new Error(`agent-teams: security.rolePolicy.overrides.${key}.network may only narrow the default role grant`)
  const process = patch.process ?? base.process
  if (process !== 'none' && process !== 'confined' && process !== 'any') throw new Error(`agent-teams: invalid security.rolePolicy.overrides.${key}.process`)
  if (PROCESS_RANK[process] > PROCESS_RANK[base.process]) throw new Error(`agent-teams: security.rolePolicy.overrides.${key}.process may only narrow the default role grant`)
  const secrets = patch.secrets ?? base.secrets
  if (secrets !== 'none' && secrets !== 'lease' && secrets !== 'issue') throw new Error(`agent-teams: invalid security.rolePolicy.overrides.${key}.secrets`)
  if (SECRETS_RANK[secrets] > SECRETS_RANK[base.secrets]) throw new Error(`agent-teams: security.rolePolicy.overrides.${key}.secrets may only narrow the default role grant`)
  return { tools: tools === 'all' ? 'all' : tools as readonly SecurityRiskClass[], filesystem, network, process, secrets }
}

const NETWORK_RANK: Record<RoleNetworkGrant, number> = { none: 0, allowlist: 1, any: 2 }
const PROCESS_RANK: Record<RoleProcessGrant, number> = { none: 0, confined: 1, any: 2 }
const SECRETS_RANK: Record<RoleSecretsGrant, number> = { none: 0, lease: 1, issue: 2 }

function narrowsTools(next: 'all' | readonly SecurityRiskClass[], base: 'all' | readonly SecurityRiskClass[]): boolean {
  if (base === 'all') return true
  if (next === 'all') return false
  return next.every(risk => base.includes(risk))
}

/** Validate and resolve role policy configuration. Overrides may only narrow DEFAULT_ROLE_MATRIX. */
export function resolveRolePolicy(config: RolePolicyConfig | undefined): ResolvedRolePolicy {
  const enforce = config?.enforce ?? (config !== undefined)
  if (typeof enforce !== 'boolean') throw new Error('agent-teams: security.rolePolicy.enforce must be a boolean')
  const defaultRole = config?.defaultRole ?? 'member'
  if (!isRoleKey(defaultRole)) throw new Error('agent-teams: security.rolePolicy.defaultRole must be one of lead, implementer, reviewer, observer, member')
  const unknownRole = config?.unknownRole ?? 'observer'
  if (!isRoleKey(unknownRole)) throw new Error('agent-teams: security.rolePolicy.unknownRole must be one of lead, implementer, reviewer, observer, member')
  const overrides = config?.overrides ?? {}
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) throw new Error('agent-teams: security.rolePolicy.overrides must be an object')
  const matrix = {} as Record<RoleKey, RoleGrant>
  for (const key of ROLE_KEYS) {
    for (const supplied of Object.keys(overrides)) if (!isRoleKey(supplied)) throw new Error(`agent-teams: unknown role security.rolePolicy.overrides.${supplied}`)
    matrix[key] = parseGrant(DEFAULT_ROLE_MATRIX[key], overrides[key], key)
  }
  return { enforce, defaultRole, unknownRole, matrix }
}

export const DEFAULT_ROLE_POLICY: ResolvedRolePolicy = resolveRolePolicy({ enforce: true })

/**
 * Map a free-form team member role description to a matrix key.
 * Missing role -> defaultRole (legacy baseline). Recognized keywords pick the matching profile.
 * Any other non-empty description -> unknownRole (least privilege by default), never silently permissive.
 */
export function resolveMemberRoleKey(role: string | undefined, policy: ResolvedRolePolicy = DEFAULT_ROLE_POLICY): { readonly roleKey: RoleKey; readonly matched: 'missing' | 'keyword' | 'exact' | 'unknown'; readonly role?: string } {
  const raw = typeof role === 'string' ? role.trim().toLowerCase() : ''
  if (raw === '') return { roleKey: policy.defaultRole, matched: 'missing' }
  if (isRoleKey(raw)) return { roleKey: raw, matched: 'exact', role: role?.trim() }
  if (/(^|[^a-z])(lead|captain|orchestrat|coordinator|chief)([^a-z]|$)/.test(raw)) return { roleKey: 'lead', matched: 'keyword', role: role?.trim() }
  if (/(^|[^a-z])(reviewer?|audit(or|ing)?|qa|verifier|verification|tester|testing)([^a-z]|$)/.test(raw)) return { roleKey: 'reviewer', matched: 'keyword', role: role?.trim() }
  if (/(^|[^a-z])(observer?|researcher?|research|analyst|analysis|read[- ]?only)([^a-z]|$)/.test(raw)) return { roleKey: 'observer', matched: 'keyword', role: role?.trim() }
  if (/(^|[^a-z])(implement(er|or)?|engineer|developer|coder|programmer|builder|devops|platform)([^a-z]|$)/.test(raw)) return { roleKey: 'implementer', matched: 'keyword', role: role?.trim() }
  return { roleKey: policy.unknownRole, matched: 'unknown', role: role?.trim() }
}

export function roleGrantFor(role: string | undefined, policy: ResolvedRolePolicy = DEFAULT_ROLE_POLICY): { readonly roleKey: RoleKey; readonly matched: string; readonly role?: string; readonly grant: RoleGrant } {
  const resolved = resolveMemberRoleKey(role, policy)
  return { ...resolved, grant: policy.matrix[resolved.roleKey] }
}

export interface RoleToolEvaluation {
  readonly allowed: boolean
  readonly code?: 'AGENT_TEAMS_ROLE_DENIED'
  readonly reason?: string
  /** True when this call needs positively proven host confinement of process spawning. */
  readonly requiresConfinedProcess: boolean
}

/** Evaluate whether the member's role may invoke a tool of the given risk class. */
export function evaluateRoleToolAccess(input: { readonly memberName: string; readonly role?: string; readonly roleKey: RoleKey; readonly grant: RoleGrant; readonly risk: SecurityRiskClass; readonly toolName: string }): RoleToolEvaluation {
  const allowedByList = input.grant.tools === 'all' || input.grant.tools.includes(input.risk)
  const needsProcess = input.risk === 'shell' || input.risk === 'code_execution'
  const requiresConfinedProcess = needsProcess && input.grant.process === 'confined'
  if (input.grant.process === 'none' && needsProcess) {
    return { allowed: false, code: 'AGENT_TEAMS_ROLE_DENIED', reason: `AgentTeams role "${input.roleKey}" (member "${input.memberName}"${input.role ? `, role "${input.role}"` : ''}) may not use process-spawning tool "${input.toolName}" (${input.risk} risk): process permission is "none"`, requiresConfinedProcess: false }
  }
  if (!allowedByList) {
    return { allowed: false, code: 'AGENT_TEAMS_ROLE_DENIED', reason: `AgentTeams role "${input.roleKey}" (member "${input.memberName}"${input.role ? `, role "${input.role}"` : ''}) is not permitted to use tool "${input.toolName}" (${input.risk} risk): the role's tool grant does not include "${input.risk}"`, requiresConfinedProcess }
  }
  return { allowed: true, requiresConfinedProcess }
}

/** Network grant check. Returns a denial code/reason when the role forbids the egress attempt outright. */
export function evaluateRoleNetworkAccess(input: { readonly memberName: string; readonly roleKey: RoleKey; readonly grant: RoleGrant; readonly policyConfigured: boolean; readonly toolName: string }): { readonly allowed: boolean; readonly code?: 'AGENT_TEAMS_ROLE_DENIED'; readonly reason?: string } {
  if (input.grant.network === 'none') return { allowed: false, code: 'AGENT_TEAMS_ROLE_DENIED', reason: `AgentTeams role "${input.roleKey}" (member "${input.memberName}") has no network permission; "${input.toolName}" is denied` }
  if (input.grant.network === 'allowlist') {
    if (!input.policyConfigured) return { allowed: false, code: 'AGENT_TEAMS_ROLE_DENIED', reason: `AgentTeams role "${input.roleKey}" (member "${input.memberName}") may use network tools only under an explicit egress allowlist, but no network policy is configured; "${input.toolName}" is denied` }
  }
  return { allowed: true }
}

/** Effective OS sandbox member mode for a role: read-only roles can never get a writable member sandbox. */
export function effectiveMemberSandboxMode(configured: TeamSandboxMode, grant: RoleGrant | undefined): TeamSandboxMode {
  if (grant !== undefined && grant.filesystem === 'read') return 'read-only'
  return configured
}

export const ROLE_POLICY_LIMITATIONS: readonly string[] = [
  'The role matrix is enforced at the host tools/pre-execute boundary for role-bound team members. It cannot stop code already running inside a process; OS-level containment still depends on the host sandbox provider.',
  'process "confined" requires a positively reported host sandbox for every shell call in hardened mode; when the host cannot confine processes the call is denied (fail closed).',
  'network "allowlist" requires an explicit configured network policy and is still argument-inspection only (no DNS or packet filtering).',
  'Role descriptions are free-form; only recognized keywords map to profiles. Unrecognized descriptions fall back to the least-privilege observer profile unless configured otherwise. Members without any role keep the legacy member baseline.',
  'Membership and role text are trusted host-written team state; a compromised host or captain that can edit team state can change roles.',
]
