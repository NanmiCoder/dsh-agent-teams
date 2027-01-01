/**
 * Runtime operations integration for AgentTeams v0.3.0.
 *
 * Owns per-team ResourceGovernor instances with durable sidecars, cumulative
 * token telemetry deltas, member-scoped enforcement, and selected-member Git
 * worktrees through the guarded GitWorktreeEngine. It does not replace the
 * canonical recovery checkpoint or claim an OS sandbox.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AgentTeamsRuntime, ToolsConfig } from './tools.ts'
import type { TeamMember, TeamState } from './types.ts'
import { readTeam, sanitizeKey } from './state.ts'
import {
  ResourceGovernor, validateGovernorConfig,
  type ResourceGovernorConfig, type GovernanceSnapshot, type GovernanceTickResult,
  type MemberOutcome, type MemberBudgetStatus, type BudgetActionProposal,
  type SerializedGovernorState,
} from './resource-governor.ts'
import {
  GitWorktreeEngine, validateWorktreeConfig, WorktreeError,
  type GitWorktreeEngineConfig, type WorktreeRecord, type WorktreeStatus,
  type RecoveryReport, type CheckpointResult, type IntegrationPlan,
  type IntegrationResult, type CleanupResult,
} from './worktree-isolation.ts'
import { bindWorktreeWorkspace, canonicalTeamWorkspace, forgetWorktreeWorkspaceBinding, updateWorktreeBindingMember, type WorktreeWorkspaceBinding } from './workspace-identity.ts'
import {
  IntegrationQueue, IntegrationQueueError,
  type IntegrationQueueItem, type EnqueueIntegrationRequest, type ApproveIntegrationRequest,
  type IntegrationApproval, type AgentDiff, type PullRequestDraft,
  type IntegrationFaultHooks, type IntegrationCheckDefinition,
} from './integration-queue.ts'
import type { RepositoryLockOptions } from './worktree-isolation.ts'

export const OPERATIONS_SIDECAR_VERSION = 1 as const
export const OPERATIONS_GOVERNANCE_FILE = 'operations-governance.json'

/** Plugin worktree settings. `enabled` defaults to false; an omitted `members` means all active members. */
/** Local review queue policy nested under worktrees.integration. Approval is always explicit. */
export interface RuntimeIntegrationConfig {
  readonly targetBranch?: string
  readonly checks?: readonly IntegrationCheckDefinition[]
  readonly queueLock?: RepositoryLockOptions
  readonly maxCheckOutputChars?: number
  readonly faultHooks?: IntegrationFaultHooks
}

export interface RuntimeWorktreesConfig extends Omit<GitWorktreeEngineConfig, 'repositoryRoot'> {
  readonly enabled?: boolean
  /** Member display names selected for automatic provisioning. Omit to select every member when enabled; [] selects none. */
  readonly members?: readonly string[]
  /** Ordered approval queue settings. Defaults to targetBranch main and no checks. */
  readonly integration?: RuntimeIntegrationConfig
}

export interface IntegrationRuntimeSnapshot {
  readonly enabled: boolean
  readonly generatedAtMs: number
  readonly items: readonly IntegrationQueueItem[]
}
export interface IntegrationItemInput extends OperationsWorkspaceInput { readonly itemId: string }
export interface IntegrationEnqueueInput extends OperationsWorkspaceInput, EnqueueIntegrationRequest {}
export type IntegrationApproveInput = OperationsWorkspaceInput & Omit<ApproveIntegrationRequest, 'approver'> & { readonly itemId: string; readonly approver: string }
export interface IntegrationIntegrateInput extends IntegrationItemInput { readonly approvalId: string }
export interface IntegrationQueueView { readonly enabled: true; readonly queue: IntegrationQueue; readonly team: TeamState }

export interface RuntimeOperationsConfig {
  /** Plugin team-state directory name, relative to the primary workspace. */
  readonly stateDir?: string
  readonly budgets?: ResourceGovernorConfig
  readonly worktrees?: RuntimeWorktreesConfig
  /** Periodic telemetry/tick interval. Default 2000 ms, minimum 50 ms. */
  readonly pollIntervalMs?: number
}

export class RuntimeOperationsError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status = 409, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RuntimeOperationsError'
    this.code = code
    this.status = status
  }
}

export interface MemberTokenTotals {
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}

export interface RuntimeWorktreeCheckpointEvent {
  readonly teamId: string
  readonly workspace: string
  readonly worktreeId: string
  readonly memberId: string
  readonly commit: string
  readonly committed: boolean
}

export interface RuntimeOperationsDeps {
  /** Read live host token projections for one child session. Must not synthesize usage. */
  readonly readTokenTotals: (memberId: string) => Promise<MemberTokenTotals | undefined>
  /** Stop only the member named by a governor action proposal. Assigned after runtime construction. */
  readonly stopMember?: (action: BudgetActionProposal, teamId: string, memberName: string, workspace: string) => Promise<void>
  readonly warn?: (message: string) => void
  readonly now?: () => number
  /** Observe a successful worktree checkpoint; observers must never change or block its returned result. */
  readonly onWorktreeCheckpoint?: (event: RuntimeWorktreeCheckpointEvent) => void | Promise<void>
}

interface PersistedOperations {
  readonly version: typeof OPERATIONS_SIDECAR_VERSION
  readonly governor: SerializedGovernorState
  readonly telemetry: readonly { readonly memberId: string; readonly totals: MemberTokenTotals }[]
  readonly updatedAtMs: number
}

interface TeamOperationsState {
  readonly key: string
  readonly workspace: string
  readonly stateRoot: string
  readonly teamId: string
  readonly file: string
  readonly governor: ResourceGovernor
  readonly telemetry: Map<string, MemberTokenTotals>
  readonly executedActions: Set<string>
  readonly lastAttempts: Map<string, string>
  readonly actionErrors: Map<string, string>
  writeChain: Promise<void>
  lastPersistedFingerprint: string
  lastTickAtMs?: number
  lastTickError?: string
}

interface EngineState {
  readonly engine: GitWorktreeEngine
  readonly queue: IntegrationQueue
  recovery?: RecoveryReport
}

export interface RuntimeEnforcementView {
  readonly intervalMs: number
  readonly lastTickAtMs?: number
  readonly lastTickError?: string
  readonly executedActionIds: readonly string[]
  readonly actionErrors: Readonly<Record<string, string>>
}

export interface BudgetRuntimeSnapshot {
  readonly configured: boolean
  readonly generatedAtMs: number
  readonly governance: GovernanceSnapshot
  readonly enforcement: RuntimeEnforcementView
}

export interface RuntimeWorktreeEntry {
  readonly record: WorktreeRecord
  readonly memberName: string
  readonly status: WorktreeStatus | null
  readonly statusError?: { readonly code: string; readonly message: string }
}

export interface WorktreeRuntimeSnapshot {
  readonly enabled: boolean
  readonly selection: 'all' | 'explicit' | 'disabled'
  readonly selectedMembers: readonly string[]
  readonly entries: readonly RuntimeWorktreeEntry[]
  readonly recovery: RecoveryReport | null
  readonly enabledInRepository: boolean
}

export interface OperationsRuntimeSnapshot {
  readonly version: 1
  readonly teamId: string
  readonly generatedAtMs: number
  readonly budgets: BudgetRuntimeSnapshot
  readonly worktrees: WorktreeRuntimeSnapshot
}

export interface OperationsWorkspaceInput { workspace: string; teamId: string }
export interface BudgetSnapshotInput extends OperationsWorkspaceInput { nowMs?: number }
export interface WorktreeSnapshotInput extends OperationsWorkspaceInput { includeRemoved?: boolean }
export interface WorktreeTargetInput extends OperationsWorkspaceInput { worktreeId?: string; memberName?: string }
export interface CheckpointWorktreeInput extends WorktreeTargetInput { message?: string }
export interface IntegrationPlanInput extends WorktreeTargetInput { target: string; expectedTargetCommit?: string }
export interface IntegrateWorktreeInput extends IntegrationPlanInput { message?: string }
export interface CleanupWorktreeInput extends WorktreeTargetInput { force?: boolean }
export interface TickGovernanceInput extends OperationsWorkspaceInput { nowMs?: number; enforce?: boolean }

/** Stable logical owner key for a selected member. The durable child session id is bound separately after spawn. */
export function worktreeOwnerKey(teamId: string, memberName: string): string {
  return JSON.stringify([teamId, memberName])
}

function ownerFromKey(key: string): { teamId: string; memberName: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(key)
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') return { teamId: parsed[0], memberName: parsed[1] }
  } catch { /* not an AgentTeams logical member key */ }
  return undefined
}

function validateConfig(config: RuntimeOperationsConfig): void {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('runtime operations config must be an object')
  validateGovernorConfig(config.budgets ?? {})
  if (config.pollIntervalMs !== undefined && (typeof config.pollIntervalMs !== 'number' || !Number.isFinite(config.pollIntervalMs) || config.pollIntervalMs < 50 || config.pollIntervalMs > 3_600_000)) throw new TypeError('pollIntervalMs must be a finite number between 50 and 3600000')
  const worktrees = config.worktrees
  if (worktrees !== undefined) {
    if (worktrees === null || typeof worktrees !== 'object' || Array.isArray(worktrees)) throw new TypeError('worktrees must be an object')
    if (worktrees.enabled !== undefined && typeof worktrees.enabled !== 'boolean') throw new TypeError('worktrees.enabled must be a boolean')
    if (worktrees.members !== undefined && (!Array.isArray(worktrees.members) || worktrees.members.some(name => typeof name !== 'string' || name.trim() === ''))) throw new TypeError('worktrees.members must be an array of non-empty member names')
    const integration = worktrees.integration
    if (integration !== undefined) {
      if (integration === null || typeof integration !== 'object' || Array.isArray(integration)) throw new TypeError('worktrees.integration must be an object')
      try {
        const { enabled: _enabled, members: _members, integration: _integration, ...engineOptions } = worktrees
        // Constructor performs synchronous option validation only; it does not touch the repository.
        void new IntegrationQueue({ ...engineOptions, ...integration, repositoryRoot: process.cwd() })
      } catch (error: unknown) {
        if (error instanceof IntegrationQueueError) throw new TypeError('worktrees.integration.' + error.message)
        throw error
      }
    }
    // Validate all engine options now; repositoryRoot is resolved per primary workspace and substituted below. Engine options exclude the nested integration block.
    const { enabled: _ignoredEnabled, members: _ignoredMembers, integration: _ignoredIntegration, ...engineOnly } = worktrees
    validateWorktreeConfig({ ...engineOnly, repositoryRoot: process.cwd() })
  }
}

function totalsOf(value: MemberTokenTotals | undefined): MemberTokenTotals {
  return value ?? { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

function normalizeTotals(value: MemberTokenTotals): MemberTokenTotals {
  const clean = (n: number): number => Number.isSafeInteger(n) && n >= 0 ? n : 0
  return { uncachedInputTokens: clean(value.uncachedInputTokens), outputTokens: clean(value.outputTokens), cacheReadTokens: clean(value.cacheReadTokens), cacheWriteTokens: clean(value.cacheWriteTokens) }
}

function sameTotals(a: MemberTokenTotals, b: MemberTokenTotals): boolean {
  return a.uncachedInputTokens === b.uncachedInputTokens && a.outputTokens === b.outputTokens && a.cacheReadTokens === b.cacheReadTokens && a.cacheWriteTokens === b.cacheWriteTokens
}

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error) }

/** Runtime coordinator; exported for direct contract tests in addition to the plugin runtime. */
export class RuntimeOperations {
  readonly config: RuntimeOperationsConfig
  readonly intervalMs: number
  private readonly deps: RuntimeOperationsDeps
  private readonly now: () => number
  private readonly teams = new Map<string, TeamOperationsState>()
  private readonly loading = new Map<string, Promise<TeamOperationsState>>()
  private readonly engines = new Map<string, Promise<EngineState>>()
  private readonly recoveries = new Map<string, RecoveryReport | null>()
  private timer: ReturnType<typeof setInterval> | undefined
  private polling = false
  private disposed = false
  readonly budgetsConfigured: boolean
  readonly worktreesEnabled: boolean

  constructor(config: RuntimeOperationsConfig, deps: RuntimeOperationsDeps) {
    validateConfig(config)
    this.config = config
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
    this.intervalMs = config.pollIntervalMs ?? 2000
    this.budgetsConfigured = config.budgets !== undefined
    this.worktreesEnabled = config.worktrees?.enabled === true
  }

  /** Start periodic telemetry polling and member-scoped budget enforcement. */
  start(): void {
    if (this.disposed || this.timer !== undefined) return
    this.timer = setInterval(() => { void this.pollAll() }, this.intervalMs)
    this.timer.unref?.()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  private async runtimeState(stateRoot: string, workspace: string, teamId: string): Promise<TeamOperationsState> {
    const key = stateRoot + '\u0000' + sanitizeKey(teamId)
    const existing = this.teams.get(key)
    if (existing !== undefined) return existing
    const pending = this.loading.get(key)
    if (pending !== undefined) return pending
    const loading = (async (): Promise<TeamOperationsState> => {
      const file = join(stateRoot, sanitizeKey(teamId), OPERATIONS_GOVERNANCE_FILE)
      let governor: ResourceGovernor
      let telemetry = new Map<string, MemberTokenTotals>()
      let raw: string | undefined
      try { raw = await readFile(file, 'utf8') } catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (raw === undefined) {
        governor = new ResourceGovernor(this.config.budgets ?? {}, { nowMs: this.now() })
      } else {
        let parsed: PersistedOperations
        try { parsed = JSON.parse(raw) as PersistedOperations } catch (error: unknown) { throw new RuntimeOperationsError('governance_state_corrupt', 'Durable budget sidecar is not valid JSON; refusing to silently reset budgets', 409, { cause: error }) }
        if (parsed === null || typeof parsed !== 'object' || parsed.version !== OPERATIONS_SIDECAR_VERSION || parsed.governor === undefined) throw new RuntimeOperationsError('governance_state_corrupt', 'Durable budget sidecar has an unsupported shape', 409)
        try { governor = ResourceGovernor.restore(this.config.budgets ?? {}, parsed.governor) } catch (error: unknown) { throw new RuntimeOperationsError('governance_state_corrupt', 'Durable budget sidecar cannot be restored with this configuration: ' + errorText(error), 409, { cause: error }) }
        if (Array.isArray(parsed.telemetry)) {
          for (const entry of parsed.telemetry) if (entry !== null && typeof entry === 'object' && typeof entry.memberId === 'string' && entry.memberId !== '' && entry.totals !== undefined) telemetry.set(entry.memberId, normalizeTotals(entry.totals))
        }
      }
      const state: TeamOperationsState = { key, workspace, stateRoot, teamId, file, governor, telemetry, executedActions: new Set(), lastAttempts: new Map(), actionErrors: new Map(), writeChain: Promise.resolve(), lastPersistedFingerprint: JSON.stringify(governor.exportState()) }
      this.teams.set(key, state)
      return state
    })()
    this.loading.set(key, loading)
    try { return await loading } finally { this.loading.delete(key) }
  }

  private async teamInput(input: OperationsWorkspaceInput): Promise<{ workspace: string; stateRoot: string; team: TeamState }> {
    if (input === null || typeof input !== 'object') throw new RuntimeOperationsError('invalid_request', 'operations input must be an object', 400)
    if (typeof input.teamId !== 'string' || input.teamId.trim() === '') throw new RuntimeOperationsError('invalid_request', 'teamId is required', 400)
    if (typeof input.workspace !== 'string' || input.workspace.trim() === '') throw new RuntimeOperationsError('invalid_request', 'workspace is required', 400)
    const workspace = canonicalTeamWorkspace(input.workspace)
    const stateRoot = this.stateRoot(workspace)
    const teamId = sanitizeKey(input.teamId)
    const team = await readTeam(stateRoot, teamId)
    if (team === undefined) throw new RuntimeOperationsError('team_not_found', 'team not found', 404)
    return { workspace, stateRoot, team }
  }

  private stateRoot(workspace: string): string {
    return join(workspace, this.config.stateDir ?? '.agent-teams')
  }

  private async persist(state: TeamOperationsState): Promise<void> {
    const payload: PersistedOperations = {
      version: OPERATIONS_SIDECAR_VERSION,
      governor: state.governor.exportState(),
      telemetry: [...state.telemetry.entries()].map(([memberId, totals]) => ({ memberId, totals })),
      updatedAtMs: this.now(),
    }
    const fingerprint = JSON.stringify([payload.governor, payload.telemetry])
    const write = async (): Promise<void> => {
      await mkdir(dirname(state.file), { recursive: true })
      const temp = state.file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2)
      await writeFile(temp, JSON.stringify(payload) + '\n', 'utf8')
      await rename(temp, state.file)
      state.lastPersistedFingerprint = fingerprint
    }
    const next = state.writeChain.catch(() => undefined).then(write)
    state.writeChain = next
    await next
  }

  private async persistIfChanged(state: TeamOperationsState): Promise<void> {
    const fingerprint = JSON.stringify([state.governor.exportState(), [...state.telemetry.entries()].map(([memberId, totals]) => ({ memberId, totals }))])
    if (fingerprint !== state.lastPersistedFingerprint) await this.persist(state)
  }

  private isSelected(member: Pick<TeamMember, 'name'>): boolean {
    if (!this.worktreesEnabled) return false
    const selected = this.config.worktrees?.members
    return selected === undefined || selected.includes(member.name)
  }

  private openTaskFor(team: TeamState, memberName: string): TeamState['tasks'][number] | undefined {
    return team.tasks.find(task => task.assignee === memberName && (task.status === 'claimed' || task.status === 'in_progress'))
  }

  /** Register or reset a member's budget epoch when a dispatch/new attempt begins. */
  async onMemberDispatch(workspaceInput: string, teamId: string, member: TeamMember, attemptId?: string): Promise<void> {
    if (member.id === '') return
    const workspace = canonicalTeamWorkspace(workspaceInput)
    const stateRoot = this.stateRoot(workspace)
    const team = await readTeam(stateRoot, sanitizeKey(teamId))
    if (team === undefined) return
    const state = await this.runtimeState(stateRoot, workspace, team.id)
    const atMs = this.now()
    const task = this.openTaskFor(team, member.name)
    const taskId = task?.id
    const status = state.governor.getStatus(member.id)
    const lastAttempt = state.lastAttempts.get(member.id)
    let changed = false
    if (status === undefined) {
      state.governor.registerMember({ memberId: member.id, ...taskId === undefined ? {} : { taskId }, atMs })
      changed = true
    } else if (status.terminal || (attemptId !== undefined && lastAttempt !== undefined && lastAttempt !== attemptId) || (taskId !== undefined && status.taskId !== null && status.taskId !== taskId)) {
      state.governor.resetMember(member.id, { atMs, ...taskId === undefined ? {} : { taskId } })
      changed = true
    } else {
      const registered = state.governor.registerMember({ memberId: member.id, ...taskId === undefined ? {} : { taskId }, atMs })
      if (registered.taskId !== status.taskId) changed = true
    }
    if (attemptId !== undefined) state.lastAttempts.set(member.id, attemptId)
    if (changed) await this.persistIfChanged(state)
  }

  /** Register the durable child id after the host spawns an isolated member. */
  async onMemberSpawned(workspaceInput: string, teamId: string, member: TeamMember, attemptId?: string): Promise<void> {
    await this.onMemberDispatch(workspaceInput, teamId, member, attemptId)
  }

  /** Translate genuine host liveness/turn transitions into heartbeat/progress or terminal settlement. */
  async onMemberStatus(workspaceInput: string, teamId: string, memberId: string, status: 'running' | 'idle' | string): Promise<void> {
    const workspace = canonicalTeamWorkspace(workspaceInput)
    const stateRoot = this.stateRoot(workspace)
    const team = await readTeam(stateRoot, sanitizeKey(teamId))
    if (team === undefined) return
    const member = team.members.find(candidate => candidate.id === memberId && candidate.status !== 'removed')
    if (member === undefined) return
    const state = await this.runtimeState(stateRoot, workspace, team.id)
    const statusValue = state.governor.getStatus(memberId)
    if (statusValue === undefined || statusValue.terminal) return
    const atMs = this.now()
    const task = this.openTaskFor(team, member.name)
    const taskId = task?.id ?? statusValue.taskId ?? undefined
    let changed = false
    if (status === 'running') {
      const hb = state.governor.recordHeartbeat({ memberId, atMs, ...taskId === undefined ? {} : { taskId } })
      const progress = state.governor.recordProgress({ memberId, atMs, ...taskId === undefined ? {} : { taskId } })
      changed = hb.accepted || progress.accepted
    } else if (status === 'idle') {
      // An idle turn is not a failed member. If it still owns work, the attempt is parked and may be resumed in the same epoch; record the completed turn as progress. Only an idle member with no open task (or an explicit stop) is terminal.
      if (member.stopping === true) {
        const settled = state.governor.settleMember(memberId, 'cancelled', { atMs, ...taskId === undefined ? {} : { taskId } })
        changed = settled.accepted
      } else if (task === undefined) {
        const latest = team.tasks.filter(candidate => candidate.assignee === member.name).sort((a, b) => b.updatedAt - a.updatedAt)[0]
        const outcome: MemberOutcome = latest?.status === 'failed' ? 'failed' : latest?.status === 'cancelled' ? 'cancelled' : 'completed'
        const settled = state.governor.settleMember(memberId, outcome, { atMs, ...taskId === undefined ? {} : { taskId } })
        changed = settled.accepted
      } else {
        const progress = state.governor.recordProgress({ memberId, atMs, ...taskId === undefined ? {} : { taskId } })
        changed = progress.accepted
      }
    }
    if (changed) await this.persist(state)
  }

  /** Explicit stop/cancel control succeeded for this member. */
  async onMemberSettled(workspaceInput: string, teamId: string, memberName: string, outcome: MemberOutcome): Promise<void> {
    const workspace = canonicalTeamWorkspace(workspaceInput)
    const stateRoot = this.stateRoot(workspace)
    const team = await readTeam(stateRoot, sanitizeKey(teamId))
    if (team === undefined) return
    const member = team.members.find(candidate => candidate.name === memberName)
    if (member === undefined || member.id === '') return
    const state = await this.runtimeState(stateRoot, workspace, team.id)
    const settled = state.governor.settleMember(member.id, outcome, { atMs: this.now(), ...this.openTaskFor(team, member.name)?.id === undefined ? {} : { taskId: this.openTaskFor(team, member.name)?.id as string } })
    if (settled.accepted) await this.persist(state)
  }

  private async collectUsage(state: TeamOperationsState, team: TeamState): Promise<boolean> {
    let changed = false
    for (const member of team.members) {
      if (member.status === 'removed' || member.id === '') continue
      const status = state.governor.getStatus(member.id)
      if (status === undefined || status.terminal) continue
      let observed: MemberTokenTotals | undefined
      try { observed = await this.deps.readTokenTotals(member.id) } catch (error: unknown) { this.deps.warn?.('agent-teams: token telemetry unavailable for ' + member.name + ': ' + errorText(error)); continue }
      if (observed === undefined) continue
      const current = normalizeTotals(observed)
      const previous = state.telemetry.get(member.id)
      const base = totalsOf(previous)
      const reset = previous !== undefined && (current.uncachedInputTokens < base.uncachedInputTokens || current.outputTokens < base.outputTokens || current.cacheReadTokens < base.cacheReadTokens || current.cacheWriteTokens < base.cacheWriteTokens)
      const delta = reset ? current : {
        uncachedInputTokens: current.uncachedInputTokens - base.uncachedInputTokens,
        outputTokens: current.outputTokens - base.outputTokens,
        cacheReadTokens: current.cacheReadTokens - base.cacheReadTokens,
        cacheWriteTokens: current.cacheWriteTokens - base.cacheWriteTokens,
      }
      if (previous === undefined || !sameTotals(previous, current)) { state.telemetry.set(member.id, current); changed = true }
      const totalDelta = delta.uncachedInputTokens + delta.outputTokens + delta.cacheReadTokens + delta.cacheWriteTokens
      if (totalDelta <= 0) continue
      const model = member.activeModel || member.model || 'unknown'
      const id = 'telemetry:epoch-' + status.epoch + ':' + [base.uncachedInputTokens, base.outputTokens, base.cacheReadTokens, base.cacheWriteTokens].join('/') + '>' + [current.uncachedInputTokens, current.outputTokens, current.cacheReadTokens, current.cacheWriteTokens].join('/')
      const recorded = state.governor.recordUsage({ id, memberId: member.id, ...status.taskId === null ? {} : { taskId: status.taskId }, atMs: this.now(), model, tokens: { input: delta.uncachedInputTokens, output: delta.outputTokens, cacheRead: delta.cacheReadTokens, cacheWrite: delta.cacheWriteTokens } })
      if (recorded.accepted) changed = true
    }
    return changed
  }

  private async pollState(state: TeamOperationsState, team: TeamState, nowMs: number, enforce: boolean): Promise<{ tick: GovernanceTickResult; enforced: string[] }> {
    const workspace = state.workspace
    const telemetryChanged = await this.collectUsage(state, team)
    const tick = state.governor.tick(nowMs)
    state.lastTickAtMs = nowMs
    state.lastTickError = undefined
    await this.persistIfChanged(state)
    const enforced: string[] = []
    if (enforce) {
      for (const action of tick.actions) {
        if (state.executedActions.has(action.id)) continue
        state.executedActions.add(action.id)
        const member = team.members.find(candidate => candidate.id === action.target.memberId && candidate.status !== 'removed')
        if (member === undefined) {
          const settled = state.governor.settleMember(action.target.memberId, 'cancelled', { atMs: nowMs, ...action.target.taskId === null ? {} : { taskId: action.target.taskId } })
          if (settled.accepted) await this.persist(state)
          continue
        }
        try {
          if (this.deps.stopMember === undefined) throw new Error('member stop handler is not attached')
          await this.deps.stopMember(action, team.id, member.name, state.workspace)
          const settled = state.governor.settleMember(action.target.memberId, 'cancelled', { atMs: this.now(), ...action.target.taskId === null ? {} : { taskId: action.target.taskId } })
          if (settled.accepted) await this.persist(state)
          enforced.push(action.target.memberId)
        } catch (error: unknown) {
          state.actionErrors.set(action.id, errorText(error))
          this.deps.warn?.('agent-teams: budget stop failed for ' + member.name + ': ' + errorText(error))
          await this.persistIfChanged(state)
        }
      }
    }
    void telemetryChanged
    return { tick, enforced }
  }

  /** Deterministic on-demand telemetry collection, tick and member-scoped enforcement. */
  async tickGovernance(input: TickGovernanceInput): Promise<{ governance: GovernanceTickResult; enforcedActionIds: readonly string[] }> {
    if (input === null || typeof input !== 'object') throw new RuntimeOperationsError('invalid_request', 'tick input must be an object', 400)
    const { workspace, stateRoot, team } = await this.teamInput(input)
    if (input.nowMs !== undefined && (typeof input.nowMs !== 'number' || !Number.isFinite(input.nowMs) || input.nowMs < 0)) throw new RuntimeOperationsError('invalid_request', 'nowMs must be a non-negative finite number', 400)
    const state = await this.runtimeState(stateRoot, workspace, team.id)
    const result = await this.pollState(state, team, input.nowMs ?? this.now(), input.enforce !== false)
    return { governance: result.tick, enforcedActionIds: result.enforced }
  }

  private async pollAll(): Promise<void> {
    if (this.disposed || this.polling) return
    this.polling = true
    try {
      for (const state of [...this.teams.values()]) {
        if (state.governor.snapshot().members.length === 0) continue
        try {
          const team = await readTeam(state.stateRoot, state.teamId)
          if (team === undefined) continue
          if (!await this.hasGovernedMember(state, team)) continue
          await this.pollState(state, team, this.now(), true)
        } catch (error: unknown) {
          state.lastTickError = errorText(error)
          this.deps.warn?.('agent-teams: operations poll failed for ' + state.teamId + ': ' + errorText(error))
        }
      }
    } finally { this.polling = false }
    // Also collect usage for teams that have no governor state loaded yet only after a member was dispatched; dispatch loads them.
  }

  private async hasGovernedMember(state: TeamOperationsState, team: TeamState): Promise<boolean> {
    return state.governor.snapshot().members.some(member => !member.terminal && team.members.some(candidate => candidate.id === member.memberId && candidate.status !== 'removed'))
  }

  private enforcementView(state: TeamOperationsState): RuntimeEnforcementView {
    return { intervalMs: this.intervalMs, ...state.lastTickAtMs === undefined ? {} : { lastTickAtMs: state.lastTickAtMs }, ...state.lastTickError === undefined ? {} : { lastTickError: state.lastTickError }, executedActionIds: [...state.executedActions], actionErrors: Object.fromEntries(state.actionErrors) }
  }

  /** Read-only budget view; never proposes or performs a stop. */
  async budgetSnapshot(input: BudgetSnapshotInput): Promise<BudgetRuntimeSnapshot> {
    if (input === null || typeof input !== 'object') throw new RuntimeOperationsError('invalid_request', 'snapshot input must be an object', 400)
    if (input.nowMs !== undefined && (typeof input.nowMs !== 'number' || !Number.isFinite(input.nowMs) || input.nowMs < 0)) throw new RuntimeOperationsError('invalid_request', 'nowMs must be a non-negative finite number', 400)
    const { workspace, stateRoot, team } = await this.teamInput(input)
    const state = await this.runtimeState(stateRoot, workspace, team.id)
    const generatedAtMs = input.nowMs ?? this.now()
    return { configured: this.budgetsConfigured, generatedAtMs, governance: state.governor.snapshot(generatedAtMs), enforcement: this.enforcementView(state) }
  }

  private async engineFor(workspace: string): Promise<EngineState> {
    if (!this.worktreesEnabled) throw new RuntimeOperationsError('worktrees_disabled', 'Git worktrees are disabled in AgentTeams configuration', 409)
    const existing = this.engines.get(workspace)
    if (existing !== undefined) return existing
    const creation = (async (): Promise<EngineState> => {
      const worktreeSettings = this.config.worktrees as RuntimeWorktreesConfig
      const { enabled: _enabled, members: _members, integration, ...engineOptions } = worktreeSettings
      // The queue wraps the same guarded engine used for provisioning, so its
      // per-agent diff and proof operate on exactly the records this runtime creates.
      const queue = new IntegrationQueue({ ...engineOptions, ...integration, repositoryRoot: workspace })
      await queue.initialize()
      const engine = queue.engine
      const state: EngineState = { engine, queue }
      this.engines.set(workspace, Promise.resolve(state))
      try {
        state.recovery = await engine.recover()
        this.recoveries.set(workspace, state.recovery)
        await this.bindRecovered(workspace, engine)
      } catch (error: unknown) { this.deps.warn?.('agent-teams: worktree recovery failed for ' + workspace + ': ' + errorText(error)); throw error }
      return state
    })()
    this.engines.set(workspace, creation)
    try { return await creation } catch (error: unknown) { this.engines.delete(workspace); throw error }
  }

  private async bindRecovered(workspace: string, engine: GitWorktreeEngine): Promise<void> {
    // Include tombstones: recovery may finish a stored cleanup and delete the
    // checkout and its admin directory. Drop its cached cwd alias so a removed
    // worktree can never keep resolving as this primary workspace in-process.
    for (const record of await engine.listWorktrees({ includeRemoved: true })) {
      const owner = ownerFromKey(record.memberId)
      if (record.state === 'removed') { forgetWorktreeWorkspaceBinding(record.path); continue }
      if (owner === undefined || record.state !== 'ready') continue
      try { bindWorktreeWorkspace({ path: record.path, primaryWorkspace: workspace, teamId: owner.teamId, memberName: owner.memberName, worktreeId: record.id }) } catch (error: unknown) { this.deps.warn?.('agent-teams: could not bind recovered worktree ' + record.id + ': ' + errorText(error)) }
    }
  }

  /** Provision/reuse a selected member's worktree. Unselected members keep the primary cwd. */
  async ensureMemberWorktree(workspaceInput: string, team: TeamState, member: TeamMember): Promise<{ record: WorktreeRecord; binding: WorktreeWorkspaceBinding } | undefined> {
    if (!this.isSelected(member)) return undefined
    const workspace = canonicalTeamWorkspace(workspaceInput)
    const state = await this.engineFor(workspace)
    const owner = worktreeOwnerKey(team.id, member.name)
    const records = (await state.engine.listWorktrees({ includeRemoved: true })).filter(record => record.memberId === owner)
    const existing = [...records].reverse().find(record => record.state === 'ready')
    if (existing !== undefined) {
      const binding = bindWorktreeWorkspace({ path: existing.path, primaryWorkspace: workspace, teamId: team.id, memberName: member.name, worktreeId: existing.id, ...member.id === '' ? {} : { memberId: member.id } })
      return { record: existing, binding }
    }
    const retained = [...records].reverse().find(record => record.state !== 'removed')
    if (retained !== undefined) throw new RuntimeOperationsError('worktree_needs_attention', 'member ' + member.name + ' has retained worktree ' + retained.id + ' in state ' + retained.state + '; inspect it and recover or clean it explicitly before relaunch', 409)
    // An already-spawned child keeps the cwd chosen by the host at first start;
    // never provision a fresh checkout and then deliver the warm child to the primary cwd (or a deleted path). A cold resumed child reuses its durable ready record. Only a not-yet-spawned member may provision a new worktree.
    if (member.id !== '') throw new RuntimeOperationsError('member_worktree_missing', 'member ' + member.name + ' is already spawned but has no ready isolated worktree; retire it and dispatch a fresh member instead of reusing its host cwd', 409)
    const base = await state.engine.captureBaseCommit()
    const record = await state.engine.provisionWorktree({ memberId: owner, name: member.name, base, ...this.openTaskFor(team, member.name) === undefined ? {} : { taskId: this.openTaskFor(team, member.name)?.id as string } })
    const binding = bindWorktreeWorkspace({ path: record.path, primaryWorkspace: workspace, teamId: team.id, memberName: member.name, worktreeId: record.id })
    return { record, binding }
  }

  /** Persist the host-allocated child session id in the durable workspace binding. */
  bindChildMember(workspaceInput: string, binding: WorktreeWorkspaceBinding, memberId: string): WorktreeWorkspaceBinding {
    if (memberId.trim() === '') return binding
    return updateWorktreeBindingMember(binding, memberId)
  }

  private async integrationFor(input: OperationsWorkspaceInput): Promise<{ workspace: string; team: TeamState; queue: IntegrationQueue }> {
    const { workspace, team } = await this.teamInput(input)
    if (!this.worktreesEnabled) throw new RuntimeOperationsError('worktrees_disabled', 'Git worktrees are disabled in AgentTeams configuration', 409)
    const state = await this.engineFor(workspace)
    return { workspace, team, queue: state.queue }
  }

  /** Only worktrees whose stable owner key belongs to this team are addressable through its routes. */
  private teamOwnsIntegrationOwner(team: TeamState, ownerKey: string): boolean {
    if (typeof ownerKey !== 'string') return false
    const owner = ownerFromKey(ownerKey)
    return owner !== undefined && owner.teamId === team.id && team.members.some(member => member.name === owner.memberName)
  }

  private async requireIntegrationItem(queue: IntegrationQueue, team: TeamState, itemId: string): Promise<IntegrationQueueItem> {
    const item = await queue.getItem(itemId)
    if (!this.teamOwnsIntegrationOwner(team, item.agentId)) throw new RuntimeOperationsError('integration_not_found', 'integration item not found for this team', 404)
    return item
  }

  /** Team-scoped read-only queue inventory. Disabled worktrees report inert state without creating a queue. */
  async integrationSnapshot(input: OperationsWorkspaceInput): Promise<IntegrationRuntimeSnapshot> {
    const { workspace, team } = await this.teamInput(input)
    if (!this.worktreesEnabled) return { enabled: false, generatedAtMs: this.now(), items: [] }
    const state = await this.engineFor(workspace)
    const items = (await state.queue.listItems()).filter(item => this.teamOwnsIntegrationOwner(team, item.agentId))
    return { enabled: true, generatedAtMs: this.now(), items }
  }

  async integrationGet(input: IntegrationItemInput): Promise<IntegrationQueueItem> {
    const { team, queue } = await this.integrationFor(input)
    return this.requireIntegrationItem(queue, team, input.itemId)
  }

  async integrationDiff(input: IntegrationItemInput): Promise<AgentDiff> {
    const { team, queue } = await this.integrationFor(input)
    await this.requireIntegrationItem(queue, team, input.itemId)
    return queue.getAgentDiff(input.itemId)
  }

  async integrationDraft(input: IntegrationItemInput): Promise<PullRequestDraft> {
    const { team, queue } = await this.integrationFor(input)
    await this.requireIntegrationItem(queue, team, input.itemId)
    return queue.buildPrDraft(input.itemId)
  }

  async integrationEnqueue(input: IntegrationEnqueueInput): Promise<IntegrationQueueItem> {
    if (typeof input.worktreeId !== 'string' || input.worktreeId.trim() === '') throw new RuntimeOperationsError('invalid_request', 'worktreeId must be a non-empty string', 400)
    const { team, queue } = await this.integrationFor(input)
    const records = await queue.engine.listWorktrees({ includeRemoved: false })
    const record = records.find(candidate => candidate.id === input.worktreeId && this.teamOwnsIntegrationOwner(team, candidate.memberId))
    if (record === undefined) throw new RuntimeOperationsError('worktree_not_found', 'no matching worktree for this team', 404)
    if (input.taskId !== undefined && (typeof input.taskId !== 'string' || input.taskId.trim() === '' || !team.tasks.some(task => task.id === input.taskId))) {
      throw new RuntimeOperationsError('task_not_found', 'task not found for this team', 404)
    }
    // Enqueue never approves or merges; the queue validates cleanliness, ownership and ahead state.
    return queue.enqueue({ worktreeId: record.id, title: input.title, ...input.taskId === undefined ? {} : { taskId: input.taskId } })
  }

  async integrationRefresh(input: IntegrationItemInput): Promise<IntegrationQueueItem> {
    const { team, queue } = await this.integrationFor(input)
    await this.requireIntegrationItem(queue, team, input.itemId)
    return queue.refresh(input.itemId)
  }

  async integrationWithdraw(input: IntegrationItemInput): Promise<IntegrationQueueItem> {
    const { team, queue } = await this.integrationFor(input)
    await this.requireIntegrationItem(queue, team, input.itemId)
    return queue.withdraw(input.itemId)
  }

  /** Rebase the item onto the target on a throwaway worktree and run configured checks. Never mutates the primary checkout. */
  async integrationPrepareProof(input: IntegrationItemInput): Promise<IntegrationQueueItem> {
    const { team, queue } = await this.integrationFor(input)
    await this.requireIntegrationItem(queue, team, input.itemId)
    return queue.prepareProof(input.itemId)
  }

  /** Explicit owner approval; the route supplies attribution, never the request body. */
  async integrationApprove(input: IntegrationApproveInput): Promise<IntegrationApproval> {
    const { team, queue } = await this.integrationFor(input)
    await this.requireIntegrationItem(queue, team, input.itemId)
    const request: ApproveIntegrationRequest = {
      approver: input.approver,
      ...input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision },
      ...input.expectedHead === undefined ? {} : { expectedHead: input.expectedHead },
      ...input.expectedBase === undefined ? {} : { expectedBase: input.expectedBase },
      ...input.expectedTargetCommit === undefined ? {} : { expectedTargetCommit: input.expectedTargetCommit },
      ...input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs },
      ...input.note === undefined ? {} : { note: input.note },
    }
    return queue.approve(input.itemId, request)
  }

  async integrationIntegrate(input: IntegrationIntegrateInput): Promise<IntegrationQueueItem> {
    const { team, queue } = await this.integrationFor(input)
    await this.requireIntegrationItem(queue, team, input.itemId)
    return queue.integrate(input.itemId, { approvalId: input.approvalId })
  }

  /** Read-only worktree inventory plus live statuses; never cleans or integrates. */
  async worktreeSnapshot(input: WorktreeSnapshotInput): Promise<WorktreeRuntimeSnapshot> {
    const { workspace, team } = await this.teamInput(input)
    if (!this.worktreesEnabled) return { enabled: false, selection: 'disabled', selectedMembers: [], entries: [], recovery: null, enabledInRepository: false }
    const state = await this.engineFor(workspace)
    const records = await state.engine.listWorktrees({ includeRemoved: input.includeRemoved === true })
    const entries: RuntimeWorktreeEntry[] = []
    for (const record of records) {
      const owner = ownerFromKey(record.memberId)
      const memberName = owner?.memberName ?? record.name ?? ''
      let status: WorktreeStatus | null = null
      let statusError: { code: string; message: string } | undefined
      if (record.state === 'ready') {
        try { status = await state.engine.getStatus(record.id) } catch (error: unknown) { statusError = { code: error instanceof WorktreeError ? error.code : 'status_unavailable', message: errorText(error) } }
      }
      entries.push({ record, memberName, status, ...statusError === undefined ? {} : { statusError } })
    }
    const selected = this.config.worktrees?.members
    const selectedMembers = selected === undefined ? team.members.filter(member => member.status !== 'removed').map(member => member.name) : [...selected]
    return { enabled: true, selection: selected === undefined ? 'all' : 'explicit', selectedMembers, entries, recovery: this.recoveries.get(workspace) ?? null, enabledInRepository: true }
  }

  /** Combined GUI/API snapshot for budgets, worktrees and recovery diagnostics. */
  async operationsSnapshot(input: WorktreeSnapshotInput & { nowMs?: number }): Promise<OperationsRuntimeSnapshot> {
    const budgets = await this.budgetSnapshot(input)
    const worktrees = await this.worktreeSnapshot(input)
    return { version: 1, teamId: sanitizeKey(input.teamId), generatedAtMs: budgets.generatedAtMs, budgets, worktrees }
  }

  private async targetedRecord(input: WorktreeTargetInput): Promise<{ workspace: string; team: TeamState; engine: GitWorktreeEngine; record: WorktreeRecord }> {
    if (input === null || typeof input !== 'object') throw new RuntimeOperationsError('invalid_request', 'worktree input must be an object', 400)
    if (input.worktreeId !== undefined && input.memberName !== undefined) throw new RuntimeOperationsError('invalid_request', 'provide either worktreeId or memberName, not both', 400)
    if (input.worktreeId === undefined && input.memberName === undefined) throw new RuntimeOperationsError('invalid_request', 'worktreeId or memberName is required', 400)
    const { workspace, team } = await this.teamInput(input)
    const state = await this.engineFor(workspace)
    const records = await state.engine.listWorktrees({ includeRemoved: true })
    let record: WorktreeRecord | undefined
    if (input.worktreeId !== undefined) {
      if (typeof input.worktreeId !== 'string' || input.worktreeId.trim() === '') throw new RuntimeOperationsError('invalid_request', 'worktreeId must be a non-empty string', 400)
      record = records.find(candidate => candidate.id === input.worktreeId)
    } else {
      if (typeof input.memberName !== 'string' || input.memberName.trim() === '') throw new RuntimeOperationsError('invalid_request', 'memberName must be a non-empty string', 400)
      const member = team.members.find(candidate => candidate.name === input.memberName)
      if (member === undefined) throw new RuntimeOperationsError('member_not_found', 'member not found', 404)
      const owner = worktreeOwnerKey(team.id, member.name)
      record = [...records].reverse().find(candidate => candidate.memberId === owner && candidate.state !== 'removed')
    }
    if (record === undefined) throw new RuntimeOperationsError('worktree_not_found', 'no matching worktree for this team', 404)
    return { workspace, team, engine: state.engine, record }
  }

  async checkpointWorktree(input: CheckpointWorktreeInput): Promise<CheckpointResult> {
    if (input.message !== undefined && (typeof input.message !== 'string' || input.message.trim() === '')) throw new RuntimeOperationsError('invalid_request', 'message must be a non-empty string', 400)
    const { workspace, team, engine, record } = await this.targetedRecord(input)
    const result = await engine.checkpoint(record.id, input.message === undefined ? {} : { message: input.message })
    try {
      await this.deps.onWorktreeCheckpoint?.({ teamId: team.id, workspace, worktreeId: record.id, memberId: record.memberId, commit: result.commit, committed: result.committed })
    } catch (error: unknown) {
      this.deps.warn?.(`agent-teams: worktree checkpoint boundary was not recorded: ${errorText(error)}`)
    }
    return result
  }

  async prepareWorktreeIntegration(input: IntegrationPlanInput): Promise<IntegrationPlan> {
    if (typeof input.target !== 'string' || input.target.trim() === '') throw new RuntimeOperationsError('invalid_request', 'target branch is required', 400)
    if (input.expectedTargetCommit !== undefined && typeof input.expectedTargetCommit !== 'string') throw new RuntimeOperationsError('invalid_request', 'expectedTargetCommit must be a string', 400)
    const { engine, record } = await this.targetedRecord(input)
    return engine.prepareIntegration(record.id, { target: input.target, ...input.expectedTargetCommit === undefined ? {} : { expectedTargetCommit: input.expectedTargetCommit } })
  }

  async integrateWorktree(input: IntegrateWorktreeInput): Promise<IntegrationResult> {
    if (typeof input.target !== 'string' || input.target.trim() === '') throw new RuntimeOperationsError('invalid_request', 'target branch is required', 400)
    if (input.expectedTargetCommit !== undefined && typeof input.expectedTargetCommit !== 'string') throw new RuntimeOperationsError('invalid_request', 'expectedTargetCommit must be a string', 400)
    if (input.message !== undefined && (typeof input.message !== 'string' || input.message.trim() === '')) throw new RuntimeOperationsError('invalid_request', 'message must be a non-empty string', 400)
    const { engine, record } = await this.targetedRecord(input)
    return engine.integrate(record.id, { target: input.target, ...input.expectedTargetCommit === undefined ? {} : { expectedTargetCommit: input.expectedTargetCommit }, ...input.message === undefined ? {} : { message: input.message } })
  }

  async cleanupWorktree(input: CleanupWorktreeInput): Promise<CleanupResult> {
    if (input.force !== undefined && typeof input.force !== 'boolean') throw new RuntimeOperationsError('invalid_request', 'force must be a boolean', 400)
    const { team, engine, record } = await this.targetedRecord(input)
    const owner = ownerFromKey(record.memberId)
    const member = team.members.find(candidate => candidate.name === (owner?.memberName ?? record.name))
    // Idle is not enough: a warm member keeps its host cwd for a later task, and a
    // stopped-but-retained member can be retried. Removing its cwd underneath it would strand the next delivery. Explicit cleanup is allowed only after the member is removed (or before any child was spawned), with its work finished.
    const childExists = member !== undefined && member.id !== '' && member.status !== 'removed'
    if (childExists || (member !== undefined && (member.status === 'working' || this.openTaskFor(team, member.name) !== undefined))) throw new RuntimeOperationsError('member_active', 'finish the member\'s open task and remove the member before cleaning up its worktree; a warm or stopped-retained child keeps its cwd', 409)
    const result = await engine.cleanup(record.id, input.force === true ? { force: true } : {})
    if (result.removed) forgetWorktreeWorkspaceBinding(record.path)
    return result
  }

  async recoverWorktrees(input: OperationsWorkspaceInput): Promise<RecoveryReport> {
    const { workspace } = await this.teamInput(input)
    const state = await this.engineFor(workspace)
    const report = await state.engine.recover()
    state.recovery = report
    this.recoveries.set(workspace, report)
    await this.bindRecovered(workspace, state.engine)
    return report
  }
}

/** Build runtime operations from plugin ToolsConfig. Throws synchronously for invalid budgets/worktree options. */
export function createRuntimeOperations(config: ToolsConfig & { operationsConfig?: RuntimeOperationsConfig }, deps: RuntimeOperationsDeps): RuntimeOperations {
  const operations = config.operationsConfig ?? { budgets: config.budgets, ...config.worktrees === undefined ? {} : { worktrees: config.worktrees }, ...config.operations?.pollIntervalMs === undefined ? {} : { pollIntervalMs: config.operations.pollIntervalMs } }
  return new RuntimeOperations({ stateDir: config.stateDir, ...operations, ...config.operations?.pollIntervalMs === undefined ? {} : { pollIntervalMs: config.operations.pollIntervalMs } }, { ...deps, warn: deps.warn ?? ((message: string) => console.warn(message)) })
}
