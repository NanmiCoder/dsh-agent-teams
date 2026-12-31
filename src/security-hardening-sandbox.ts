/** Adapter over the installed DSH sandbox capability services. Capability description and fail-closed assessment only; no mock confinement is fabricated here. */

export type TeamSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type HostSandboxRequirement = 'confined' | 'full'
export type SandboxEnforcement = 'full' | 'partial'
export interface HostSandboxSurface { readonly sandbox?: unknown; readonly sandboxPolicy?: unknown; readonly fs?: { readonly sandboxMode?: unknown }; readonly shell?: { readonly sandboxMode?: unknown } }
export interface SandboxCapabilitySnapshot {
  readonly status: 'available' | 'unavailable' | 'error'
  readonly runner?: string
  readonly enforcement?: SandboxEnforcement
  readonly sandboxServiceMounted: boolean
  readonly sandboxPolicyServiceMounted: boolean
  readonly filesystemConfinementAvailable: boolean
  readonly shellConfinementAvailable: boolean
  readonly configuredMemberMode: TeamSandboxMode
  readonly guarantees: string
  readonly note: string
}
export interface SandboxDescribeService { describe?: (signal?: AbortSignal) => Promise<{ runner?: unknown; enforcement?: unknown } | undefined> }
export interface SandboxConfineService { confine?: (argv: readonly string[], policy: SandboxConfinePolicy, signal?: AbortSignal) => Promise<unknown> }
export interface SandboxConfinePolicy { readonly mode: 'read-only' | 'workspace-write'; readonly workspaceRoot: string; readonly additionalWritableRoots?: readonly string[]; readonly sessionId?: string }

export const SANDBOX_GUARANTEES = 'Host sandbox is filesystem-only in the same kernel/world; it does not isolate network, processes, syscalls, devices or credentials.'
export const SANDBOX_PROBE_NOTE = 'Backend description only (no functional OS execution probe); enforcement "partial" is not full isolation.'
export const WINDOWS_ACL_LIMITATIONS: readonly string[] = [
  'Windows sandbox enforcement is partial (windows-acl / WRITE_RESTRICTED): it restricts child-process writes and deletes to the workspace and a private temp directory; it is not read confinement and does not restrict network, processes or credentials.',
  'Windows ACL confinement has documented bypass boundaries: hard links alias file objects, and files ACLed by another AppContainer tool can remain unreadable.',
  'Workspace ACL grants are standing and survive provider disposal; only the temporary-directory grant is revoked. A failed Win32 confinement step fails closed inside the provider.',
]

/** Describe the host sandbox capability from the real mounted services. Never throws; errors are reported as status "error". */
export async function describeHostSandbox(surface: HostSandboxSurface, options: { configuredMemberMode: TeamSandboxMode; signal?: AbortSignal }): Promise<SandboxCapabilitySnapshot> {
  const sandbox = surface.sandbox as SandboxDescribeService | undefined
  const base = {
    sandboxServiceMounted: typeof sandbox?.describe === 'function',
    sandboxPolicyServiceMounted: surface.sandboxPolicy !== undefined,
    filesystemConfinementAvailable: surface.fs?.sandboxMode !== undefined,
    shellConfinementAvailable: surface.shell?.sandboxMode !== undefined,
    configuredMemberMode: options.configuredMemberMode,
    guarantees: SANDBOX_GUARANTEES,
    note: SANDBOX_PROBE_NOTE,
  }
  if (typeof sandbox?.describe !== 'function') return { status: 'unavailable', ...base }
  try {
    const desc = await sandbox.describe(options.signal)
    if (desc === undefined || desc === null) return { status: 'unavailable', ...base }
    const enforcement = desc.enforcement === 'full' || desc.enforcement === 'partial' ? desc.enforcement : undefined
    return { status: 'available', ...base, ...typeof desc.runner === 'string' ? { runner: desc.runner } : {}, ...enforcement === undefined ? {} : { enforcement } }
  } catch { return { status: 'error', ...base } }
}

export interface HostSandboxAssessment {
  readonly requirement: HostSandboxRequirement | null
  readonly satisfied: boolean
  readonly code: 'AGENT_TEAMS_SANDBOX_NOT_REQUIRED' | 'AGENT_TEAMS_SANDBOX_READY' | 'AGENT_TEAMS_SANDBOX_UNAVAILABLE' | 'AGENT_TEAMS_SANDBOX_SERVICE_MISSING' | 'AGENT_TEAMS_SANDBOX_MODE_UNSAFE' | 'AGENT_TEAMS_SANDBOX_PARTIAL_ENFORCEMENT'
  readonly reason: string
  readonly platform: string
  readonly runner?: string
  readonly enforcement?: SandboxEnforcement
  readonly windowsLimitations?: readonly string[]
}

/** Fail-closed assessment: a requirement is satisfied only with positive evidence of every enforcement surface. */
export function assessHostSandbox(snapshot: SandboxCapabilitySnapshot, requirement: HostSandboxRequirement | null | undefined, options: { configuredMemberMode?: TeamSandboxMode } = {}): HostSandboxAssessment {
  const mode = options.configuredMemberMode ?? snapshot.configuredMemberMode
  const platform = process.platform
  const describe = (code: HostSandboxAssessment['code'], satisfied: boolean, reason: string): HostSandboxAssessment => ({
    requirement: requirement ?? null, satisfied, code, reason, platform,
    ...snapshot.runner === undefined ? {} : { runner: snapshot.runner }, ...snapshot.enforcement === undefined ? {} : { enforcement: snapshot.enforcement },
    ...(platform === 'win32' || snapshot.runner === 'windows-acl') ? { windowsLimitations: WINDOWS_ACL_LIMITATIONS } : {},
  })
  if (requirement !== 'confined' && requirement !== 'full') return describe('AGENT_TEAMS_SANDBOX_NOT_REQUIRED', true, 'no host sandbox requirement is configured for this AgentTeams installation')
  if (mode === 'danger-full-access') return describe('AGENT_TEAMS_SANDBOX_MODE_UNSAFE', false, 'memberSandbox is danger-full-access; hardened confinement cannot be attested')
  if (!snapshot.sandboxServiceMounted || snapshot.status === 'unavailable') return describe('AGENT_TEAMS_SANDBOX_SERVICE_MISSING', false, snapshot.status === 'error' ? 'host sandbox describe() failed; confinement availability cannot be attested' : 'host sandbox service is not mounted or reports no backend; refusing to run members unconfined')
  if (snapshot.status !== 'available' || snapshot.runner === undefined || snapshot.runner === '' || snapshot.enforcement === undefined) return describe('AGENT_TEAMS_SANDBOX_SERVICE_MISSING', false, 'host sandbox backend description is incomplete; refusing to assume confinement')
  if (!snapshot.sandboxPolicyServiceMounted || !snapshot.filesystemConfinementAvailable || !snapshot.shellConfinementAvailable) return describe('AGENT_TEAMS_SANDBOX_SERVICE_MISSING', false, `required host confinement surfaces are not mounted (sandboxPolicy=${String(snapshot.sandboxPolicyServiceMounted)}, filesystem=${String(snapshot.filesystemConfinementAvailable)}, shell=${String(snapshot.shellConfinementAvailable)})`)
  if (requirement === 'full' && snapshot.enforcement !== 'full') return describe('AGENT_TEAMS_SANDBOX_PARTIAL_ENFORCEMENT', false, `host sandbox backend "${snapshot.runner}" provides only "${snapshot.enforcement}" enforcement; requirement "full" fails closed`)
  return describe('AGENT_TEAMS_SANDBOX_READY', true, `host sandbox backend "${snapshot.runner}" attests "${snapshot.enforcement}" enforcement for requirement "${requirement}"`)
}

export interface ConfinedMemberResult {
  readonly ok: boolean
  readonly code?: 'AGENT_TEAMS_SANDBOX_UNAVAILABLE' | 'AGENT_TEAMS_SANDBOX_REFUSED' | 'AGENT_TEAMS_SANDBOX_PARTIAL_ENFORCEMENT'
  readonly reason?: string
  readonly argv?: readonly string[]
  readonly enforcement?: SandboxEnforcement
  readonly runner?: string
  readonly denialSignatures?: readonly string[]
  readonly runnerFailureRules?: readonly unknown[]
  readonly assessment?: HostSandboxAssessment
}

/**
 * Ask the real host provider to confine an argv for a member. Returns wrapped argv only when confinement is positively
 * attested; every missing surface, refusal, provider error or unchanged argv fails closed without an unconfined fallback.
 */
export async function confineMemberArgv(surface: HostSandboxSurface, argv: readonly string[], policy: SandboxConfinePolicy, options: { requirement?: HostSandboxRequirement; configuredMemberMode?: TeamSandboxMode; signal?: AbortSignal } = {}): Promise<ConfinedMemberResult> {
  const requirement = options.requirement ?? 'confined'
  const mode = options.configuredMemberMode ?? 'workspace-write'
  const snapshot = await describeHostSandbox(surface, { configuredMemberMode: mode, ...options.signal === undefined ? {} : { signal: options.signal } })
  const assessment = assessHostSandbox(snapshot, requirement, { configuredMemberMode: mode })
  if (!assessment.satisfied) return { ok: false, code: 'AGENT_TEAMS_SANDBOX_UNAVAILABLE', reason: `${assessment.code}: ${assessment.reason}`, assessment }
  if (policy.mode !== 'read-only' && policy.mode !== 'workspace-write') return { ok: false, code: 'AGENT_TEAMS_SANDBOX_REFUSED', reason: 'member confinement only accepts read-only or workspace-write policies; danger-full-access is refused', assessment }
  if (typeof policy.workspaceRoot !== 'string' || policy.workspaceRoot.trim() === '') return { ok: false, code: 'AGENT_TEAMS_SANDBOX_REFUSED', reason: 'workspaceRoot is required for confinement', assessment }
  if (!Array.isArray(argv) || argv.length === 0 || argv.some(part => typeof part !== 'string')) return { ok: false, code: 'AGENT_TEAMS_SANDBOX_REFUSED', reason: 'argv must be a non-empty array of strings', assessment }
  const sandbox = surface.sandbox as SandboxConfineService | undefined
  if (typeof sandbox?.confine !== 'function') return { ok: false, code: 'AGENT_TEAMS_SANDBOX_UNAVAILABLE', reason: 'host sandbox provider does not expose confine(); cannot wrap member argv', assessment }
  let confined: unknown
  try { confined = await sandbox.confine(argv, policy, options.signal) } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, code: 'AGENT_TEAMS_SANDBOX_UNAVAILABLE', reason: `host sandbox confine() failed; no unconfined fallback is permitted: ${message.slice(0, 240)}`, assessment }
  }
  const result = confined as Record<string, unknown> | null
  if (result === null || typeof result !== 'object' || !Array.isArray(result.argv) || result.argv.some(part => typeof part !== 'string') || result.argv.length === 0) return { ok: false, code: 'AGENT_TEAMS_SANDBOX_UNAVAILABLE', reason: 'host sandbox confine() did not return a wrapped argv; failing closed', assessment }
  const wrapped = result.argv as string[]
  const identical = wrapped.length === argv.length && wrapped.every((part, index) => part === argv[index])
  if (identical) return { ok: false, code: 'AGENT_TEAMS_SANDBOX_UNAVAILABLE', reason: 'host sandbox confine() returned the original argv unchanged; refusing an unconfined passthrough', assessment }
  if (result.enforcement !== 'full' && result.enforcement !== 'partial') return { ok: false, code: 'AGENT_TEAMS_SANDBOX_UNAVAILABLE', reason: 'host sandbox confine() returned no valid enforcement attestation; failing closed', assessment }
  if (requirement === 'full' && result.enforcement !== 'full') return { ok: false, code: 'AGENT_TEAMS_SANDBOX_PARTIAL_ENFORCEMENT', reason: `host sandbox confined argv only at "${result.enforcement}" enforcement; requirement "full" fails closed`, assessment }
  const denialSignatures = Array.isArray(result.denialSignatures) && result.denialSignatures.every(item => typeof item === 'string') ? result.denialSignatures as string[] : undefined
  if (denialSignatures === undefined || !Array.isArray(result.runnerFailureRules)) return { ok: false, code: 'AGENT_TEAMS_SANDBOX_UNAVAILABLE', reason: 'host sandbox confine() did not return denial signatures and runner failure rules; cannot classify confined failures reliably', assessment }
  return { ok: true, argv: wrapped, enforcement: result.enforcement, denialSignatures, runnerFailureRules: result.runnerFailureRules as unknown[], ...snapshot.runner === undefined ? {} : { runner: snapshot.runner }, assessment }
}