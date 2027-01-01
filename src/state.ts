/**
 * Team state persistence and pure team-logic rules.
 *
 * State lives on disk under `<workspace>/<stateDir>/<teamId>/`:
 * - `team.json` — the durable {@link TeamState} record
 * - `inbox/<agentKey>.jsonl` — one JSONL mailbox per agent (`captain` or a
 *   member name), mirroring the Claude Code AgentTeams mailbox layout
 *
 * All mutations run through an in-process per-team queue so read-modify-write
 * stays serial; `fs/promises` is used directly because the plugin owns this
 * bookkeeping (host-plane state, like session persistence) and the abstract
 * `fs` service offers no directory deletion.
 * @module dsh-agent-teams/state
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { MemberToolFilter } from './tool-policies.ts'
import {
  FINDING_SEVERITIES, REVIEW_VERDICTS, TASK_KINDS, TERMINAL_TASK_STATUSES,
  type ReviewFinding, type TaskStatus, type TeamControlReceipt, type TeamMember, type TeamMessage,
  type TeamProfileSnapshot, type TeamRuntimeControl, type TeamRuntimeControlStatus,
  type TeamRuntimeResumeState, type TeamState, type TeamTask,
} from './types.ts'
import { hasValidQualityTaskFields, isReviewPolicy, isValidFindingLine, normalizeBlankOptionalTaskFields } from './quality-gates.ts'
import { teamLeadMatch, type LeadIdentity } from './lineage.ts'
import { persistRecoveryCheckpoint } from './recovery-checkpoints.ts'

export {
  amendTaskContract,
  buildCoverageMatrix,
  canDeclareDelivery,
  classifyChangedPath,
  collectChangedPaths,
  defaultQualityDeliveryGraph,
  describeQualityLoop,
  evaluateQualityCompletion,
  hasValidQualityTaskFields,
  isQualityKind,
  isTaskRevision,
  isValidFindingLine,
  normalizeBlankOptionalTaskFields,
  normalizeSentinelNumericTaskFields,
  pathMatchesScope,
  planQualityFollowUp,
  qualityPlanningPrompt,
  resumeTeamState,
  reviewAssigneeError,
  sanitizeReviewAcceptance,
  sanitizeReviewObjective,
  taskKindOf,
  validateCreateTask,
} from './quality-gates.ts'
export type { ContractAmendmentInput } from './quality-gates.ts'

/** Mailbox key of the captain. */
export const CAPTAIN_KEY = 'captain'
/** A crashed live-delivery attempt becomes retryable after this interval. */
const MAILBOX_DELIVERY_LEASE_MS = 60_000
/** Durable deny-list for AgentTeams members that must never be resumed. */
const RETIRED_MEMBERS_FILE = 'retired-members.json'

/** Process-scoped runtime owner identifier; changes across host restarts. */
export const PROCESS_RUNTIME_OWNER_ID = randomUUID()

const RUNTIME_CONTROL_STATUSES: readonly TeamRuntimeControlStatus[] = ['running', 'pausing', 'paused', 'resuming', 'partial']

/**
 * Whether raw file bytes are empty or zero-filled (`\0`) as left by an unsynced
 * rename interrupted by power loss or OS crash.
 */
export function isZeroFilledContent(raw: string): boolean {
  if (raw.length === 0) return true
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code !== 0 && code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0xfeff) {
      return false
    }
  }
  return true
}

/** Error raised when a team state file is completely zero-filled or blank (power-loss signature). */
export class ZeroFilledTeamStateError extends Error {
  override readonly name = 'ZeroFilledTeamStateError'
}

/**
 * Quarantine a zero-filled `team.json` file into `team.json.zero-filled-<ts>`
 * so operators can diagnose a power-loss crash without losing evidence.
 * Non-blank corrupted files are never touched.
 */
export async function quarantineZeroFilledTeamFile(file: string): Promise<string | undefined> {
  try {
    const raw = await readFile(file, 'utf8')
    if (!isZeroFilledContent(raw)) return undefined
    const backup = `${file}.zero-filled-${Date.now()}`
    await rename(file, backup)
    return backup
  } catch {
    return undefined
  }
}

/** Initial durable runtime-control block stamped when a team enters `running`. */
export function initialRunningRuntimeControl(now = Date.now(), ownerId = PROCESS_RUNTIME_OWNER_ID): TeamRuntimeControl {
  return {
    status: 'running',
    revision: 0,
    epoch: 0,
    ownerId,
    updatedAt: now,
  }
}

/**
 * Whether a team had already finished all recorded tasks and settled idle
 * before a process restart. Finished teams have no in-flight work to pause on
 * restart, so a post-restart user follow-up to the captain can still reach
 * members without being treated as an interrupted mid-flight run.
 */
function isSettledCompletedTeam(
  team: Partial<Pick<TeamState, 'tasks' | 'members'>> | undefined,
): boolean {
  if (team === undefined || !Array.isArray(team.tasks) || team.tasks.length === 0) return false
  return team.tasks.every(task => TERMINAL_TASK_STATUSES.includes(task.status))
}

/** Whether a team is currently paused/pausing via the soft runtime-control plane. */
export function isTeamPaused(
  team: (Pick<TeamState, 'runtimeControl'> & Partial<Pick<TeamState, 'tasks' | 'members'>>) | undefined,
  ownerId = PROCESS_RUNTIME_OWNER_ID,
): boolean {
  const control = team?.runtimeControl
  if (control === undefined) return false
  if (control.status === 'pausing' || control.status === 'paused') return true
  // A team whose runtimeControl was owned by a previous process and was mid-flight
  // (running with unfinished work, resuming, or partially woken) stays paused on
  // restart until explicitly resumed, preventing silent token spend.
  if (control.ownerId !== '' && control.ownerId !== ownerId) {
    if (control.status === 'resuming' || control.status === 'partial') return true
    if (control.status === 'running' && !isSettledCompletedTeam(team)) return true
  }
  return false
}

/** Whether automatic bulk scheduling is currently suspended (halted, paused, or partial). */
export function isTeamSuspended(
  team: (Pick<TeamState, 'halted' | 'runtimeControl'> & Partial<Pick<TeamState, 'tasks' | 'members'>>) | undefined,
  ownerId = PROCESS_RUNTIME_OWNER_ID,
): boolean {
  return team?.halted === true || isTeamPaused(team, ownerId) || team?.runtimeControl?.status === 'partial'
}

/**
 * Whether a specific member is currently admitted to run a turn.
 * During `partial` state, bulk scheduling stays suspended while ONLY explicitly
 * selectively-woken members (`activeMemberNames`) or already-started partial-resume
 * members (`resume.startedMemberNames`) remain admitted.
 */
export function isMemberAdmitted(
  team: (Pick<TeamState, 'phase' | 'halted' | 'runtimeControl'> & Partial<Pick<TeamState, 'tasks' | 'members'>>) | undefined,
  memberName: string,
  ownerId = PROCESS_RUNTIME_OWNER_ID,
): boolean {
  if (team === undefined || team.halted === true || team.phase === 'staged') return false
  if (isTeamPaused(team, ownerId)) return false
  const control = team.runtimeControl
  if (control?.status === 'partial') {
    return control.activeMemberNames?.includes(memberName) === true
      || control.resume?.startedMemberNames.includes(memberName) === true
  }
  return true
}

/** Effective runtime control view accounting for process restart ownership. */
export function effectiveRuntimeControl(
  team: Pick<TeamState, 'phase' | 'halted' | 'runtimeControl' | 'createdAt'> & Partial<Pick<TeamState, 'tasks' | 'members'>>,
  ownerId = PROCESS_RUNTIME_OWNER_ID,
): TeamRuntimeControl & { readonly ownerRestarted?: boolean } {
  const existing = team.runtimeControl
  if (existing === undefined) {
    return {
      status: team.halted === true ? 'paused' : 'running',
      revision: 0,
      epoch: 0,
      ownerId,
      updatedAt: team.createdAt,
    }
  }
  if (existing.ownerId !== '' && existing.ownerId !== ownerId) {
    const restartedMidFlight = existing.status === 'pausing'
      || existing.status === 'resuming'
      || existing.status === 'partial'
      || (existing.status === 'running' && !isSettledCompletedTeam(team))
    if (restartedMidFlight) {
      return {
        ...existing,
        status: 'paused',
        ownerRestarted: true,
      }
    }
  }
  return existing
}

/** In-process per-team mutation queues (promise chains). */
const locks = new Map<string, Promise<unknown>>()

/**
 * Serialize mutations of one team across the whole process.
 * @param key - the team id (or any mutation scope).
 * @param fn - the mutation to run exclusively.
 * @returns the mutation's result.
 */
export async function withTeamLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const tail = previous.then(() => gate)
  locks.set(key, tail)
  await previous
  try {
    return await fn()
  } finally {
    release()
    // Drop this key's queue entry once we are still its tail, so settled
    // teams do not leave one resolved promise chained forever (the same
    // cleanup discipline as the scheduler's serializeMember). A successor
    // that already appended itself owns the map slot; keep its entry.
    if (locks.get(key) === tail) locks.delete(key)
  }
}

/**
 * Keys with an in-process lock queue (held or waiting), snapshot for
 * diagnostics and leak checks. The queue promises themselves stay private.
 */
export function teamLockQueueKeys(): readonly string[] {
  return [...locks.keys()]
}

/** Longest key emitted before truncating and appending a digest. */
const MAX_KEY_LENGTH = 48

/** Short stable digest, used to keep otherwise-colliding keys distinct. */
function keyDigest(name: string): string {
  return createHash('sha256').update(name).digest('hex').slice(0, 8)
}

/**
 * Fold a free-form name into a safe path/key segment.
 *
 * Unicode letters and digits survive, so CJK/Cyrillic/Greek names stay
 * distinct and readable; everything else — spaces, punctuation, path
 * separators, control characters — folds to `-`. An ASCII-only whitelist
 * mapped *every* non-Latin name onto one shared fallback, which silently
 * merged their mailboxes and rejected the second such member as a duplicate.
 *
 * A name with no letters or digits at all (pure emoji or punctuation) cannot
 * yield a readable key, so it gets a digest rather than a shared constant.
 * Over-long names are truncated with a digest appended, so names sharing a
 * long prefix stay distinct and the result stays within filesystem limits
 * (CJK costs 3 bytes per character in UTF-8).
 *
 * @param name - any user-supplied name.
 * @returns a non-empty key safe as a single path segment.
 */
export function sanitizeKey(name: string): string {
  const cleaned = name.normalize('NFC').trim().toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  if (cleaned === '') return `k-${keyDigest(name)}`
  const points = [...cleaned]
  if (points.length > MAX_KEY_LENGTH) {
    return `${points.slice(0, MAX_KEY_LENGTH).join('')}-${keyDigest(name)}`
  }
  return cleaned
}

/**
 * Whether `dependencies` are all satisfied (every named task exists and
 * completed) for the given task list.
 * @param tasks - the team's tasks.
 * @param dependencies - task ids the candidate depends on.
 * @returns the ids that are still unsatisfied, empty when claimable.
 */
export function isTaskResultAccepted(task: Pick<TeamTask, 'status' | 'humanReview'>): boolean {
  if (task.status !== 'completed') return false
  if (task.humanReview?.required === true && task.humanReview.state !== 'accepted') return false
  return true
}

export function unsatisfiedDependencies(tasks: TeamTask[], dependencies: string[]): string[] {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  return dependencies.filter((id) => {
    const task = byId.get(id)
    return task === undefined || !isTaskResultAccepted(task)
  })
}

/**
 * The allowed task status transitions, keyed by current status.
 * Terminal statuses have no outgoing transitions.
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  pending: ['claimed', 'cancelled'],
  claimed: ['in_progress', 'failed', 'cancelled'],
  in_progress: ['completed', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
}

/**
 * Validate one task status transition.
 * @param current - the task's current status.
 * @param next - the requested status.
 * @returns the transition error, or undefined when allowed.
 */
export function transitionError(current: TaskStatus, next: TaskStatus): string | undefined {
  if (current === next) return undefined
  if (!TASK_TRANSITIONS[current].includes(next)) {
    return `task status cannot move from "${current}" to "${next}"`
  }
  return undefined
}

/** Execution results belong to one attempt; a retry must produce its own evidence. */
function clearAttemptResult(task: TeamTask): void {
  task.output = undefined
  task.verdict = undefined
  task.findings = undefined
  task.changedPaths = undefined
  task.acceptanceResults = undefined
  task.commandsRun = undefined
}

/** Activate the task's current generation for one owner and return its capability id. */
export function activateTaskAttempt(task: TeamTask, assignee: string): string {
  const attemptId = randomUUID()
  task.status = 'claimed'
  task.assignee = assignee
  task.attemptId = attemptId
  task.handoffId = undefined
  task.reassigning = false
  // A dispatch consumes any due retry schedule; the retry budget stays on the
  // task so a restart or another transient failure cannot reset it.
  delete task.retryAfter
  clearAttemptResult(task)
  task.updatedAt = Date.now()
  return attemptId
}

/** Start a fresh task generation for one owner. */
export function beginTaskAttempt(task: TeamTask, assignee: string): string {
  task.attempt = (task.attempt ?? 0) + 1
  return activateTaskAttempt(task, assignee)
}

/**
 * Revoke the current worker immediately. Clearing its capability makes old
 * updates stale; a separate handoff generation serializes async quiescence.
 */
/** Cancel one unfinished task without returning it to the ready pool. */
export function cancelUnfinishedTask(task: TeamTask, output?: string): void {
  if (TERMINAL_TASK_STATUSES.includes(task.status)) return
  task.status = 'cancelled'
  task.attemptId = undefined
  task.handoffId = undefined
  task.reassigning = false
  if (output !== undefined) task.output = output
  task.updatedAt = Date.now()
}

export function invalidateTaskAttempt(
  task: TeamTask,
  nextAssignee?: string,
  reassigning = false,
): void {
  task.attemptId = undefined
  delete task.handoffProgress
  // Manual invalidation cancels a pending retry delay. The consumed automatic
  // retry count is history and deliberately survives reassignment.
  delete task.retryAfter
  task.handoffId = randomUUID()
  task.status = 'pending'
  task.assignee = nextAssignee
  task.reassigning = reassigning
  clearAttemptResult(task)
  task.updatedAt = Date.now()
}

/**
 * Create the team directory structure and the initial team record.
 * @param stateRoot - resolved absolute state root directory.
 * @param state - the initial team record.
 */
export async function createTeamDir(stateRoot: string, state: TeamState): Promise<void> {
  const dir = join(stateRoot, state.id)
  await mkdir(join(dir, 'inbox'), { recursive: true })
  await atomicWriteText(join(dir, 'team.json'), JSON.stringify(state, null, 2))
  await persistRecoveryCheckpoint(stateRoot, state)
}

/**
 * Read one team record; `undefined` when absent.
 * @param stateRoot - resolved absolute state root directory.
 * @param teamId - the team's sanitized id.
 */
export async function readTeam(stateRoot: string, teamId: string): Promise<TeamState | undefined> {
  const file = join(stateRoot, teamId, 'team.json')
  let unfencedRetries = 0
  const fencedDeadline = Date.now() + DEGRADED_READ_RETRY_BUDGET_MS
  for (;;) {
    let raw: string
    try {
      raw = await readFile(file, 'utf8')
    } catch (error: unknown) {
      if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined
      }
      throw error
    }
    try {
      return parseTeamStateText(raw, teamId)
    } catch (error: unknown) {
      // A degraded (direct-overwrite) commit truncates and rewrites the target
      // in place. Until it finishes, an unlocked reader may see empty,
      // zero-filled, truncated or otherwise invalid bytes. Wait while a writer
      // fence proves that window is live; never accept invalid bytes and never
      // wait without a bound. Two unfenced re-reads close the race where the
      // fence disappeared after the truncated bytes were sampled.
      if (await isDegradedStateWriteActive(file)) {
        const remaining = fencedDeadline - Date.now()
        if (remaining <= 0) throw error
        await sleep(Math.min(DEGRADED_READ_RETRY_DELAY_MS, remaining))
        continue
      }
      if (unfencedRetries >= DEGRADED_READ_UNFENCED_RETRIES) throw error
      unfencedRetries += 1
      await sleep(DEGRADED_READ_RETRY_DELAY_MS)
    }
  }
}

/**
 * Synchronously read one team record while a continuable child is being
 * composed. Harness requires child setup contributions to be synchronous;
 * this narrow boundary lets a cold-resumed member restore its durable model
 * selection before its first request can be published.
 * @param stateRoot - resolved absolute state root directory.
 * @param teamId - the team's sanitized id.
 * @returns the team record, or `undefined` when absent.
 */
export function readTeamSync(stateRoot: string, teamId: string): TeamState | undefined {
  const file = join(stateRoot, teamId, 'team.json')
  let unfencedRetries = 0
  const fencedDeadline = Date.now() + DEGRADED_READ_RETRY_BUDGET_MS
  for (;;) {
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch (error: unknown) {
      if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined
      }
      throw error
    }
    try {
      return parseTeamStateText(raw, teamId)
    } catch (error: unknown) {
      // Same fence-aware bounded observation as readTeam. The blocking pause is
      // used only while a degraded commit is live (or during the tiny unfenced
      // hand-off window); the filesystem write runs outside the JS event loop,
      // so a completed payload becomes visible on a later synchronous re-read.
      if (isDegradedStateWriteActiveSync(file)) {
        const remaining = fencedDeadline - Date.now()
        if (remaining <= 0) throw error
        sleepSync(Math.min(DEGRADED_READ_RETRY_DELAY_MS, remaining))
        continue
      }
      if (unfencedRetries >= DEGRADED_READ_UNFENCED_RETRIES) throw error
      unfencedRetries += 1
      sleepSync(DEGRADED_READ_RETRY_DELAY_MS)
    }
  }
}

/** Validate bytes read from `team.json`; corruption and torn-read signatures both fail closed. */
function parseTeamStateText(raw: string, teamId: string): TeamState {
  if (isZeroFilledContent(raw)) {
    throw new ZeroFilledTeamStateError(`zero-filled or empty AgentTeams state in team "${teamId}" (possible power-loss crash during write)`)
  }
  const value: unknown = JSON.parse(stripLeadingBom(raw))
  const team = coerceTeamState(value, teamId)
  if (team === undefined) {
    throw new Error(`invalid AgentTeams state in team "${teamId}": ${describeTeamStateDefect(value, teamId)}`)
  }
  return team
}

/** Pair a cancellation-sensitive team replacement with its live effect. */
interface TeamWriteCommit {
  signal: AbortSignal
  onCommit: () => void
}

/**
 * Persist one team record (inside the caller's lock).
 * @param stateRoot - resolved absolute state root directory.
 * @param state - the record to persist.
 * @param commit - gate and synchronous effect for a cancellation-sensitive replacement.
 */
export async function writeTeam(stateRoot: string, state: TeamState, commit?: TeamWriteCommit): Promise<void> {
  await atomicWriteText(join(stateRoot, state.id, 'team.json'), JSON.stringify(state, null, 2), commit)
  // A canceled guarded write was not installed: never synthesize a checkpoint for it.
  if (commit?.signal.aborted !== true) {
    // team.json is authoritative and already committed. A derived-sidecar I/O
    // failure must not make callers believe the committed state write failed;
    // the next write or explicit resume reconciles it from team.json.
    await persistRecoveryCheckpoint(stateRoot, state).catch(() => undefined)
  }
}

/** Read the durable set of member session ids retired by remove/delete. */
function parseRetiredMemberIds(raw: string): Set<string> {
  const parsed: unknown = JSON.parse(stripLeadingBom(raw))
  if (!Array.isArray(parsed) || parsed.some(value => typeof value !== 'string' || value === '')) {
    throw new Error('invalid AgentTeams retired member index')
  }
  return new Set(parsed)
}

/** Synchronous role hydration before the host's first prompt assembly. */
export function readRetiredMemberIdsSync(stateRoot: string): Set<string> {
  try { return parseRetiredMemberIds(readFileSync(join(stateRoot, RETIRED_MEMBERS_FILE), 'utf8')) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set()
    throw error
  }
}

export async function readRetiredMemberIds(stateRoot: string): Promise<Set<string>> {
  try {
    return parseRetiredMemberIds(await readFile(join(stateRoot, RETIRED_MEMBERS_FILE), 'utf8'))
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return new Set()
    }
    throw error
  }
}

/** Atomically add session ids to the durable retired-member deny-list. */
export async function recordRetiredMemberIds(stateRoot: string, memberIds: readonly string[]): Promise<void> {
  const additions = memberIds.filter(id => id !== '')
  if (additions.length === 0) return
  await withTeamLock(`retired-members:${stateRoot}`, async () => {
    const retired = await readRetiredMemberIds(stateRoot)
    for (const id of additions) retired.add(id)
    await mkdir(stateRoot, { recursive: true })
    await atomicWriteText(
      join(stateRoot, RETIRED_MEMBERS_FILE),
      `${JSON.stringify([...retired].sort(), null, 2)}\n`,
    )
  })
}

/**
 * Read one team record during workspace directory scans, automatically
 * quarantining a power-loss zero-filled `team.json` so one crashed team file
 * cannot brick discovery for the whole workspace. Non-blank corrupt JSON still
 * surfaces to the caller so corruption diagnostics are never silently hidden.
 */
export async function readTeamOrQuarantineZeroFilled(
  stateRoot: string,
  teamId: string,
  onQuarantine?: (backupPath: string) => void,
): Promise<TeamState | undefined> {
  try {
    return await readTeam(stateRoot, teamId)
  } catch (error: unknown) {
    if (error instanceof ZeroFilledTeamStateError) {
      const backup = await quarantineZeroFilledTeamFile(join(stateRoot, teamId, 'team.json'))
      if (backup !== undefined) onQuarantine?.(backup)
      return undefined
    }
    throw error
  }
}

/**
 * Find the team owned by one captain session (at most one per captain).
 * @param stateRoot - resolved absolute state root directory.
 * @param captainSessionId - the owning session id.
 * @param lead - durable lead identity of the calling session, when it may lead
 *   through a fork chain; omitted keeps the exact-id contract.
 * @returns the team record, or undefined when the captain leads no team.
 */
export async function findTeamByCaptain(
  stateRoot: string,
  captainSessionId: string,
  lead?: LeadIdentity,
): Promise<TeamState | undefined> {
  let entries
  try {
    entries = await readdir(stateRoot, { withFileTypes: true })
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
  let found: TeamState | undefined
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const team = await readTeamOrQuarantineZeroFilled(stateRoot, entry.name)
    if (team !== undefined && (team.captainSessionId === captainSessionId
      || (lead !== undefined && teamLeadMatch(team, lead)))) {
      if (found !== undefined && found.id !== team.id) {
        throw new Error(`captain session leads multiple active teams ("${found.id}", "${team.id}"); archive one before continuing`)
      }
      found = team
    }
  }
  return found
}

/**
 * Find the team in which one session is an active participant.
 * Captains match `captainSessionId` — including a lead session that inherited
 * it through a fork — and members match their durable child session id.
 * Removed members no longer have access to team-scoped tools.
 * @param stateRoot - resolved absolute state root directory.
 * @param agentSessionId - calling captain/member session id.
 * @param lead - durable lead identity of the calling session, when available.
 * @returns the team record, or undefined when the caller belongs to no team.
 */
export async function findTeamByParticipant(
  stateRoot: string,
  agentSessionId: string,
  lead?: LeadIdentity,
): Promise<TeamState | undefined> {
  let entries
  try {
    entries = await readdir(stateRoot, { withFileTypes: true })
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
  let found: TeamState | undefined
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const team = await readTeamOrQuarantineZeroFilled(stateRoot, entry.name)
    const participates = team !== undefined && (team.captainSessionId === agentSessionId
      || (lead !== undefined && teamLeadMatch(team, lead))
      || team.members.some((member) => member.id === agentSessionId && member.status !== 'removed'))
    if (participates && team !== undefined) {
      if (found !== undefined && found.id !== team.id) {
        throw new Error(`agent session belongs to multiple active teams ("${found.id}", "${team.id}"); the target team is ambiguous`)
      }
      found = team
    }
  }
  return found
}

/** Build a fresh message record. */
export function createMessage(from: string, to: string, content: string): TeamMessage {
  return { id: randomUUID(), from, to, content, ts: Date.now() }
}

/**
 * Append one message to an agent's mailbox (JSONL).
 * @param stateRoot - resolved absolute state root directory.
 * @param teamId - the team id.
 * @param agentKey - `captain` or a member name.
 * @param message - the message to append.
 */
export async function appendMailbox(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  message: TeamMessage,
): Promise<void> {
  const file = join(stateRoot, teamId, 'inbox', `${sanitizeKey(agentKey)}.jsonl`)
  await mkdir(join(stateRoot, teamId, 'inbox'), { recursive: true })
  let existing = ''
  try {
    existing = await readFile(file, 'utf8')
  } catch (error: unknown) {
    if (!(error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT')) {
      throw error
    }
  }
  const separator = existing !== '' && !existing.endsWith('\n') ? '\n' : ''
  await atomicWriteText(file, `${existing}${separator}${JSON.stringify(message)}\n`)
}

/**
 * Read one agent's whole mailbox, oldest first.
 * @param stateRoot - resolved absolute state root directory.
 * @param teamId - the team id.
 * @param agentKey - `captain` or a member name.
 * @param onMalformedLine - optional diagnostic hook; malformed records are
 * skipped so one manually damaged line cannot make the whole team unreadable.
 * @returns the messages, empty when the mailbox does not exist yet.
 */
export async function readMailbox(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  onMalformedLine?: (lineNumber: number, error: unknown) => void,
): Promise<TeamMessage[]> {
  const file = join(stateRoot, teamId, 'inbox', `${sanitizeKey(agentKey)}.jsonl`)
  try {
    const raw = await readFile(file, 'utf8')
    const messages: TeamMessage[] = []
    for (const [index, rawLine] of raw.split('\n').entries()) {
      const line = stripLeadingBom(rawLine)
      if (line.trim() === '') continue
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch {
        onMalformedLine?.(index + 1, new Error('invalid JSON'))
        continue
      }
      if (!isTeamMessage(value)) {
        onMalformedLine?.(index + 1, new Error('invalid message shape'))
        continue
      }
      messages.push(value)
    }
    return messages
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw error
  }
}

/** Read only messages that have not been acknowledged by their recipient. */
export async function readUnreadMailbox(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  onMalformedLine?: (lineNumber: number, error: unknown) => void,
): Promise<TeamMessage[]> {
  return (await readMailbox(stateRoot, teamId, agentKey, onMalformedLine))
    .filter(message => message.readAt === undefined && message.discardedAt === undefined)
}

/** Pending delivery is distinct from delivered-but-not-yet-read input. */
export async function readPendingMailbox(stateRoot: string, teamId: string, agentKey: string): Promise<TeamMessage[]> {
  const now = Date.now()
  return (await readUnreadMailbox(stateRoot, teamId, agentKey))
    .filter(message => message.deliveredAt === undefined
      && (message.deliveryClaimedAt === undefined
        || now - message.deliveryClaimedAt >= MAILBOX_DELIVERY_LEASE_MS))
}

async function mutateMailbox(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  messageIds: readonly string[],
  mutate: (message: TeamMessage) => TeamMessage,
): Promise<void> {
  if (messageIds.length === 0) return
  const file = join(stateRoot, teamId, 'inbox', `${sanitizeKey(agentKey)}.jsonl`)
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const selected = new Set(messageIds)
  const lines = raw.split('\n').map((rawLine) => {
    const line = stripLeadingBom(rawLine)
    if (line.trim() === '') return rawLine
    try {
      const value: unknown = JSON.parse(line)
      if (!isTeamMessage(value) || !selected.has(value.id)) return rawLine
      return JSON.stringify(mutate(value))
    } catch {
      return rawLine
    }
  })
  await atomicWriteText(file, lines.join('\n'))
}

/** Lease selected fallback messages to one delivery path. */
export async function claimMailboxDelivery(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  messageIds: readonly string[],
): Promise<void> {
  const now = Date.now()
  await mutateMailbox(stateRoot, teamId, agentKey, messageIds, message => ({
    ...message,
    deliveryClaimedAt: now,
  }))
}

/** Release a failed delivery lease so the scheduler can retry it later. */
export async function releaseMailboxDelivery(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  messageIds: readonly string[],
): Promise<void> {
  await mutateMailbox(stateRoot, teamId, agentKey, messageIds, (message) => {
    const { deliveryClaimedAt: _claimed, ...released } = message
    return released
  })
}

/**
 * Mark selected durable mailbox records delivered/read while preserving
 * malformed lines for diagnostics. Callers serialize this with the team lock.
 */
export async function acknowledgeMailbox(
  stateRoot: string,
  teamId: string,
  agentKey: string,
  messageIds: readonly string[],
): Promise<void> {
  const now = Date.now()
  await mutateMailbox(stateRoot, teamId, agentKey, messageIds, (message) => {
    const { deliveryClaimedAt: _claimed, ...rest } = message
    return {
      ...rest,
      deliveredAt: message.deliveredAt ?? now,
      readAt: message.readAt ?? now,
    }
  })
}

/** Acceptance by Harness is not evidence that a model step consumed input. */
export async function markMailboxDelivered(stateRoot: string, teamId: string, agentKey: string, ids: readonly string[]): Promise<void> {
  await mutateMailbox(stateRoot, teamId, agentKey, ids, (message) => {
    const { deliveryClaimedAt: _claimed, ...rest } = message
    return { ...rest, deliveredAt: message.deliveredAt ?? Date.now() }
  })
}

export async function discardMailboxMessages(stateRoot: string, teamId: string, agentKey: string, ids: readonly string[]): Promise<void> {
  await mutateMailbox(stateRoot, teamId, agentKey, ids, message => ({ ...message, discardedAt: message.discardedAt ?? Date.now() }))
}

/** Remove the optional UTF-8 BOM some editors prepend to JSON text. */
function stripLeadingBom(value: string): string {
  return value.charCodeAt(0) === 0xFEFF ? value.slice(1) : value
}

/** Rename attempts before falling back to a direct overwrite. */
const ATOMIC_RENAME_RETRIES = 3
/** Pause between rename attempts, giving a briefly-locking owner time to finish. */
const ATOMIC_RENAME_RETRY_DELAY_MS = 50
/**
 * Rename error codes worth retrying before the direct-write fallback. On
 * Windows, replacing an existing file whose target is momentarily held open
 * without FILE_SHARE_DELETE surfaces as EPERM (or EACCES/EBUSY variants);
 * EEXIST/ENOTEMPTY cover other "target busy" edge shapes.
 */
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST', 'ENOTEMPTY'])

function isRetryableRenameError(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && RETRYABLE_RENAME_CODES.has((error as NodeJS.ErrnoException).code ?? '')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Block only the calling thread; used by the synchronous cold-read boundary during a live degraded commit. */
function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * A direct-overwrite fallback truncates its target before rewriting it. Readers
 * inside this process are fenced by an in-memory token; a uniquely named
 * sibling marker extends the same fence to other processes sharing state.
 * Markers are written only on the degraded path and removed after it settles.
 */
interface DegradedWriteFence {
  key: string
  token: string
  marker: string
}

const DEGRADED_READ_RETRY_BUDGET_MS = 2000
const DEGRADED_READ_RETRY_DELAY_MS = 10
const DEGRADED_READ_UNFENCED_RETRIES = 2
const DEGRADED_FENCE_SUFFIX = '.fence'
const degradedWrites = new Map<string, Set<string>>()

function degradedWriteKey(file: string): string {
  const absolute = resolve(file)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function degradedMarkerPrefix(file: string): string {
  const digest = createHash('sha256').update(basename(file)).digest('hex').slice(0, 16)
  return '.degraded-write-' + digest + '-'
}

async function beginDegradedStateWrite(file: string): Promise<DegradedWriteFence> {
  const key = degradedWriteKey(file)
  const token = randomUUID()
  let active = degradedWrites.get(key)
  if (active === undefined) {
    active = new Set()
    degradedWrites.set(key, active)
  }
  active.add(token)
  const marker = join(dirname(file), degradedMarkerPrefix(file) + process.pid + '-' + token + DEGRADED_FENCE_SUFFIX)
  try {
    // 'wx' guarantees a fresh marker owned by this writer; the token makes the
    // name unique even when two writers race on the same target.
    await writeFile(marker, '', { encoding: 'utf8', flag: 'wx' })
  } catch {
    // The in-process fence above is already live. A marker failure only
    // narrows cross-process protection; it must not block the data write.
  }
  return { key, token, marker }
}

async function endDegradedStateWrite(fence: DegradedWriteFence): Promise<void> {
  try {
    await rm(fence.marker, { force: true })
  } catch {
    // A stale marker can only extend another reader's bounded wait; it never
    // makes invalid state acceptable.
  } finally {
    const active = degradedWrites.get(fence.key)
    active?.delete(fence.token)
    if (active?.size === 0) degradedWrites.delete(fence.key)
  }
}

function hasInProcessFence(file: string): boolean {
  return (degradedWrites.get(degradedWriteKey(file))?.size ?? 0) > 0
}

async function isDegradedStateWriteActive(file: string): Promise<boolean> {
  if (hasInProcessFence(file)) return true
  const prefix = degradedMarkerPrefix(file)
  try {
    const entries = await readdir(dirname(file))
    return entries.some(name => name.startsWith(prefix) && name.endsWith(DEGRADED_FENCE_SUFFIX))
  } catch {
    return false
  }
}

function isDegradedStateWriteActiveSync(file: string): boolean {
  if (hasInProcessFence(file)) return true
  const prefix = degradedMarkerPrefix(file)
  try {
    const entries = readdirSync(dirname(file))
    return entries.some(name => name.startsWith(prefix) && name.endsWith(DEGRADED_FENCE_SUFFIX))
  } catch {
    return false
  }
}

/** Filesystem primitives used by {@link replaceFileAtomicOrDirect}; injectable for tests. */
export interface AtomicReplacePrimitives {
  rename: (from: string, to: string) => Promise<void>
  writeFile: (file: string, content: string) => Promise<void>
  remove: (file: string) => Promise<void>
  /** Publish a reader-visible fence immediately before the in-place fallback write. */
  beginFallback?: () => Promise<void>
  /** Retire the fence after the fallback write has succeeded or failed. */
  endFallback?: () => Promise<void>
}

/** Tuning knobs for {@link replaceFileAtomicOrDirect} (defaults match production). */
export interface AtomicReplaceOptions {
  /** Rename attempts before the direct-write fallback (default 3). */
  retries?: number
  /** Delay between rename attempts in ms (default 50). */
  retryDelayMs?: number
}

/**
 * Replace `file` with `content`, preferring an atomic same-directory rename of
 * an already-written temp file.
 *
 * On Windows, `rename(tmp, file)` over an existing target throws EPERM while
 * any other process keeps the target open without FILE_SHARE_DELETE (editors,
 * indexers, antivirus scans, preview panes). By that point the payload has
 * already been fully written to the temp file, so a direct overwrite of the
 * target is a content-equivalent degraded path: retry the rename a few times
 * (transient locks clear quickly), then write the target in place. Every path
 * removes the temp file; when both the atomic rename and the direct write
 * fail, the combined error surfaces as an {@link AggregateError}.
 *
 * The in-place path is not atomic. Callers that own a reader protocol publish
 * `beginFallback`/`endFallback` fences around it; {@link atomicWriteText} does
 * so for every AgentTeams state file, and its readers wait (bounded) while a
 * degraded commit is live rather than accepting torn or zero-filled bytes.
 *
 * @returns nothing once the file has been replaced by one of the two paths.
 */
export async function replaceFileAtomicOrDirect(
  temporary: string,
  file: string,
  content: string,
  primitives: AtomicReplacePrimitives,
  options: AtomicReplaceOptions = {},
): Promise<void> {
  const retries = options.retries ?? ATOMIC_RENAME_RETRIES
  const retryDelayMs = options.retryDelayMs ?? ATOMIC_RENAME_RETRY_DELAY_MS
  for (let attempt = 0; ; attempt += 1) {
    try {
      await primitives.rename(temporary, file)
      return
    } catch (error: unknown) {
      if (isRetryableRenameError(error) && attempt < retries) {
        await sleep(retryDelayMs)
        continue
      }
      let fallbackError: unknown
      await primitives.beginFallback?.().catch(() => undefined)
      try {
        await primitives.writeFile(file, content)
      } catch (writeError: unknown) {
        fallbackError = writeError
      } finally {
        await primitives.remove(temporary).catch(() => undefined)
        await primitives.endFallback?.().catch(() => undefined)
      }
      if (fallbackError !== undefined) {
        throw new AggregateError(
          [error, fallbackError],
          `failed to replace "${file}" atomically (${String(error)}) or by direct write (${String(fallbackError)})`,
        )
      }
      return
    }
  }
}

/**
 * Atomically replace one UTF-8 state file from a same-directory temp file,
 * degrading to a direct overwrite when the atomic rename cannot proceed
 * (see {@link replaceFileAtomicOrDirect} for the Windows EPERM rationale).
 */
export async function atomicWriteText(file: string, content: string, commit?: TeamWriteCommit): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, 'utf8')
    if (commit?.signal.aborted !== true) {
      const handle = await open(temporary, 'r+')
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
    }
  } catch (error: unknown) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
  // Stage bytes asynchronously. Guarded callers install the file and apply
  // its live effect in the same JS turn, so abort can never leave a canceled
  // route visible to a synchronous cold read while the rename is pending.
  const remove = (path: string) => rm(path, { force: true })
  let effectFailure: { error: unknown } | undefined
  const commitIfActive = (replace: () => void): boolean => {
    if (commit?.signal.aborted) return false
    replace()
    // An effect failure is not a filesystem failure. Do not let the Windows
    // retry/direct overwrite run the effect again.
    try { commit?.onCommit() } catch (error) { effectFailure = { error } }
    return true
  }
  let fallbackFence: DegradedWriteFence | undefined
  try {
    await replaceFileAtomicOrDirect(temporary, file, content, {
      rename: commit === undefined ? (from, to) => rename(from, to) : async (from, to) => {
        if (!commitIfActive(() => renameSync(from, to))) await remove(from).catch(() => undefined)
      },
      writeFile: commit === undefined ? (target, payload) => writeFile(target, payload, 'utf8') : async (target, payload) => {
        commitIfActive(() => writeFileSync(target, payload, 'utf8'))
      },
      remove,
      beginFallback: async () => { fallbackFence = await beginDegradedStateWrite(file) },
      endFallback: async () => {
        const active = fallbackFence
        fallbackFence = undefined
        if (active !== undefined) await endDegradedStateWrite(active)
      },
    })
  } finally {
    // Defensive: a begin that succeeded before an unexpected throw must not
    // leave a live in-process fence behind. Normal paths retire it above.
    if (fallbackFence !== undefined) await endDegradedStateWrite(fallbackFence).catch(() => undefined)
  }
  if (effectFailure !== undefined) throw effectFailure.error
}

/** Whether a parsed JSON value is a plain record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value is an optional string. */
function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

export const HANDOFF_PROGRESS_LIMIT = 2048

function isOptionalHandoffProgress(value: unknown): boolean {
  return value === undefined || (isRecord(value)
    && typeof value['from'] === 'string' && value['from'].trim() !== ''
    && typeof value['to'] === 'string' && value['to'].trim() !== '' && value['to'] !== value['from']
    && Number.isSafeInteger(value['attempt']) && (value['attempt'] as number) >= 0
    && typeof value['text'] === 'string' && value['text'].trim() !== '' && value['text'].length <= HANDOFF_PROGRESS_LIMIT)
}

/** Whether a value is a non-empty (non-blank) string. */
function nonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** Whether a value is an absent or non-blank string (a persisted id/name). */
function isOptionalNonBlankString(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.trim() !== '')
}

/** Whether a value is a non-empty list of non-blank tool names. */
function isToolNameList(value: unknown): value is string[] {
  return Array.isArray(value)
    && value.length > 0
    && value.every(name => typeof name === 'string' && name.trim() !== '')
}

/**
 * Validate one persisted effective tool filter (#59). `deny` is part of the
 * contract and never empty (the captain-only deny list is always included); an
 * `allow` list, when present, is non-empty for the same reason. A wrong-typed
 * or empty list is rejected instead of being silently accepted at the durable
 * boundary — the same class of drift #188 fixed for team records.
 */
function isMemberToolFilter(value: unknown): value is MemberToolFilter {
  if (!isRecord(value)) return false
  const allow = value['allow']
  const deny = value['deny']
  if (allow !== undefined && !isToolNameList(allow)) return false
  return isToolNameList(deny)
}

/** Whether a value is a finite timestamp/counter number. */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** Durable fallback order: at most eight distinct, non-empty provider/model pairs. */
function isStoredFallbackChain(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 8) return false
  const seen = new Set<string>()
  for (const raw of value) {
    if (!isRecord(raw) || Object.keys(raw).some(key => key !== 'provider' && key !== 'model')) return false
    const provider = typeof raw['provider'] === 'string' ? raw['provider'].trim() : ''
    const model = typeof raw['model'] === 'string' ? raw['model'].trim() : ''
    if (provider === '' || model === '') return false
    const key = provider + '\u0000' + model
    if (seen.has(key)) return false
    seen.add(key)
  }
  return true
}

/** Validate one member record at the durable JSON boundary. */
function isTeamMember(value: unknown): value is TeamMember {
  if (!isRecord(value)) return false
  return typeof value['id'] === 'string'
    && typeof value['name'] === 'string'
    && value['name'].trim() !== ''
    && isOptionalString(value['role'])
    && (value['stopping'] === undefined || typeof value['stopping'] === 'boolean')
    && isOptionalString(value['provider'])
    && isOptionalString(value['model'])
    && isOptionalString(value['reasoningEffort'])
    && isOptionalString(value['activeProvider'])
    && isOptionalString(value['activeModel'])
    && isOptionalString(value['activeReasoningEffort'])
    && (value['routeSource'] === undefined || value['routeSource'] === 'fallback' || value['routeSource'] === 'manual')
    && (value['activeModelSwitchedAt'] === undefined || isFiniteNumber(value['activeModelSwitchedAt']))
    && isOptionalString(value['spawnError'])
    && isOptionalString(value['lastError'])
    && (value['executionPrompt'] === undefined || typeof value['executionPrompt'] === 'string')
    && (value['fallback'] === undefined || (isRecord(value['fallback']) && typeof value['fallback']['provider'] === 'string' && typeof value['fallback']['model'] === 'string'))
    && (value['fallbackChain'] === undefined || isStoredFallbackChain(value['fallbackChain']))
    && (value['fallbackPolicyRevision'] === undefined || (typeof value['fallbackPolicyRevision'] === 'number' && Number.isSafeInteger(value['fallbackPolicyRevision']) && value['fallbackPolicyRevision'] >= 0))
    && (value['fallbackActive'] === undefined || typeof value['fallbackActive'] === 'boolean')
    // A member without a policy keeps the legacy shape: both fields stay absent.
    && isOptionalNonBlankString(value['toolPolicy'])
    && (value['toolFilter'] === undefined || isMemberToolFilter(value['toolFilter']))
    && (value['runtimeSetup'] === undefined || (isRecord(value['runtimeSetup'])
      && typeof value['runtimeSetup']['persona'] === 'string'
      && isMemberToolFilter(value['runtimeSetup']['toolFilter'])))
    && isFiniteNumber(value['joinedAt'])
    && (value['status'] === 'idle' || value['status'] === 'working' || value['status'] === 'removed')
}

/** Validate one task record at the durable JSON boundary. */
function isTeamProfileSnapshot(value: unknown): value is TeamProfileSnapshot {
  return isRecord(value)
    && typeof value['name'] === 'string'
    && value['name'].trim() !== ''
    && isOptionalString(value['description'])
    && isOptionalString(value['protocol'])
    && (value['executionPrompt'] === undefined || typeof value['executionPrompt'] === 'string')
    && (value['fallback'] === undefined || (isRecord(value['fallback']) && typeof value['fallback']['provider'] === 'string' && typeof value['fallback']['model'] === 'string'))
    && (value['taskPlanning'] === undefined || value['taskPlanning'] === 'captain' || value['taskPlanning'] === 'seed')
    && (value['reviewPolicy'] === undefined || isReviewPolicy(value['reviewPolicy']))
}

function coerceProfileSnapshot(value: unknown): TeamProfileSnapshot | undefined {
  if (typeof value === 'string') {
    const name = value.trim()
    return name === '' ? undefined : { name }
  }
  if (!isRecord(value)) return undefined
  if (!isTeamProfileSnapshot(value)) return undefined
  return {
    name: value.name.trim(),
    ...value.description === undefined ? {} : { description: value.description },
    ...value.protocol === undefined ? {} : { protocol: value.protocol },
    ...value.taskPlanning === undefined ? {} : { taskPlanning: value.taskPlanning },
  }
}

function coerceTeamState(value: unknown, expectedId: string): TeamState | undefined {
  if (!isRecord(value)) return undefined
  if (value['profile'] !== undefined && !isTeamProfileSnapshot(value['profile']) && typeof value['profile'] !== 'string') {
    const next = { ...value }
    delete next['profile']
    value = next
  } else if (typeof value['profile'] === 'string') {
    const upgraded = coerceProfileSnapshot(value['profile'])
    value = upgraded === undefined
      ? (() => {
        const next = { ...value as Record<string, unknown> }
        delete next['profile']
        return next
      })()
      : { ...value, profile: upgraded }
  }
  if (!isRecord(value) || !Array.isArray(value['tasks'])) {
    return isTeamState(value, expectedId) ? value : undefined
  }
  const tasks = (value['tasks'] as unknown[]).map((task) => {
    if (!isRecord(task)) return task
    // Tolerate legacy dirty records instead of bricking the whole team on
    // reload: blank optional fields written by older builds (or by models that
    // materialize optionals as "") are normalized to omitted, matching the
    // profileSeedId handling below and the tool-input normalization. The same
    // pass drops out-of-contract numeric sentinels such as `line: -1`
    // (issue #188), so an already-written bad record self-heals on read.
    const cleaned = normalizeBlankOptionalTaskFields(task)
    if (cleaned['profileSeedId'] !== undefined && (typeof cleaned['profileSeedId'] !== 'string' || cleaned['profileSeedId'].trim() === '')) {
      const next = { ...cleaned }
      delete next['profileSeedId']
      return next
    }
    return cleaned
  })
  const coerced = { ...value, tasks }
  return isTeamState(coerced, expectedId) ? coerced : undefined
}

/**
 * Name the first durable defect in a record `coerceTeamState` rejected. Before
 * this, a rejected `team.json` surfaced only as
 * `invalid AgentTeams state in team "x"` — no task, no field, no value — while
 * every AgentTeams tool (read *and* write) failed at once, leaving an operator
 * to bisect the file by hand (issue #188). The detail is computed only on the
 * failure path, so the happy path keeps its existing cost.
 * @param raw - the parsed record as read from disk, before coercion.
 * @param expectedId - the team id the record was read for.
 * @returns a `task "t2": findings[0].line -1 must be ...` style detail.
 */
export function describeTeamStateDefect(raw: unknown, expectedId: string): string {
  if (!isRecord(raw)) return 'record must be a JSON object'
  if (!Array.isArray(raw['tasks'])) {
    return raw['tasks'] === undefined ? 'tasks is missing' : `tasks must be an array (got ${typeof raw['tasks']})`
  }
  const tasks = (raw['tasks'] as unknown[]).map((task) => isRecord(task) ? normalizeBlankOptionalTaskFields(task) : task)
  for (const [index, task] of tasks.entries()) {
    if (!isRecord(task)) return `tasks[${index}] must be an object`
    const label = typeof task['id'] === 'string' && task['id'] !== '' ? `task "${task['id'] as string}"` : `tasks[${index}]`
    const detail = describeTaskDefect(task)
    if (detail === undefined) continue
    return `${label}: ${detail}`
  }
  const ids = tasks.filter(isRecord).map((task) => task['id'])
  if (ids.some((id) => typeof id !== 'string' || id === '')) return 'a task id must be a non-empty string'
  const seen = new Set<string>()
  for (const id of ids as string[]) {
    if (seen.has(id)) return `task "${id}": duplicated task id`
    seen.add(id)
  }
  if (raw['id'] !== expectedId) return `id ${JSON.stringify(raw['id'])} must equal "${expectedId}"`
  if (typeof raw['name'] !== 'string' || raw['name'].trim() === '') return 'name must be a non-empty string'
  if (!isOptionalString(raw['description'])) return 'description must be a string'
  if (raw['profile'] !== undefined && !isTeamProfileSnapshot(raw['profile'])) return 'profile is not a valid profile snapshot'
  if (typeof raw['captainSessionId'] !== 'string' || raw['captainSessionId'] === '') return 'captainSessionId must be a non-empty string'
  if (!isFiniteNumber(raw['createdAt'])) return 'createdAt must be a finite number'
  if (!Array.isArray(raw['members'])) return 'members must be an array'
  const memberKeys = new Set<string>()
  const memberIds = new Set<string>()
  for (const [index, member] of (raw['members'] as unknown[]).entries()) {
    if (!isTeamMember(member)) return `members[${index}] is not a valid member record`
    const key = sanitizeKey(member.name)
    if (key === CAPTAIN_KEY) return `members[${index}]: name "${member.name}" is reserved for the captain`
    if (memberKeys.has(key)) return `members[${index}]: name "${member.name}" is already used by another member`
    memberKeys.add(key)
    if (member.id === '') continue
    if (memberIds.has(member.id)) return `members[${index}]: id "${member.id}" is duplicated`
    memberIds.add(member.id)
  }
  if (!Number.isSafeInteger(raw['taskSeq']) || (raw['taskSeq'] as number) < 0) return 'taskSeq must be an integer >= 0'
  if (raw['phase'] !== undefined && raw['phase'] !== 'staged' && raw['phase'] !== 'running') {
    return `phase ${JSON.stringify(raw['phase'])} must be "staged" or "running"`
  }
  if (raw['planReviewState'] !== undefined
    && raw['planReviewState'] !== 'awaiting_review'
    && raw['planReviewState'] !== 'awaiting_feedback') {
    return `planReviewState ${JSON.stringify(raw['planReviewState'])} is invalid`
  }
  for (const key of ['approvedAt', 'haltedAt'] as const) {
    if (raw[key] !== undefined && !isFiniteNumber(raw[key])) return `${key} must be a finite number`
  }
  if (raw['halted'] !== undefined && typeof raw['halted'] !== 'boolean') return 'halted must be a boolean'
  if (raw['runtimeControl'] !== undefined && !isTeamRuntimeControl(raw['runtimeControl'])) return 'runtimeControl is invalid'
  if (raw['reviewPolicy'] !== undefined && !isReviewPolicy(raw['reviewPolicy'])) return 'reviewPolicy is invalid'
  if (raw['escalated'] !== undefined && typeof raw['escalated'] !== 'boolean') return 'escalated must be a boolean'
  return 'record does not satisfy the durable team contract'
}

/** The first task-contract violation, or `undefined` when the task is valid. */
function describeTaskDefect(task: Record<string, unknown>): string | undefined {
  if (typeof task['id'] !== 'string') return 'id must be a string'
  if (!isOptionalString(task['profileSeedId'])) return 'profileSeedId must be a string'
  if (typeof task['profileSeedId'] === 'string' && task['profileSeedId'].trim() === '') return 'profileSeedId must not be blank'
  if (typeof task['subject'] !== 'string') return 'subject must be a string'
  if (!isOptionalString(task['description'])) return 'description must be a string'
  const statuses = ['pending', 'claimed', 'in_progress', 'completed', 'failed', 'cancelled']
  if (!statuses.includes(task['status'] as string)) return `status ${JSON.stringify(task['status'])} is invalid`
  if (!isOptionalString(task['assignee'])) return 'assignee must be a string'
  if (!Array.isArray(task['dependencies'])) return 'dependencies must be an array'
  if (!(task['dependencies'] as unknown[]).every((dependency) => typeof dependency === 'string')) return 'dependencies must contain only strings'
  if (!isOptionalString(task['output'])) return 'output must be a string'
  if (task['attempt'] !== undefined && !(Number.isSafeInteger(task['attempt']) && (task['attempt'] as number) >= 0)) {
    return `attempt ${JSON.stringify(task['attempt'])} must be an integer >= 0`
  }
  if (!isOptionalString(task['attemptId'])) return 'attemptId must be a string'
  if (!isOptionalString(task['handoffId'])) return 'handoffId must be a string'
  if (!isOptionalString(task['handoffFromMemberId'])) return 'handoffFromMemberId must be a string'
  if (!isOptionalHandoffProgress(task['handoffProgress'])) return 'handoffProgress is invalid'
  if (task['retryCount'] !== undefined && !(Number.isSafeInteger(task['retryCount']) && (task['retryCount'] as number) >= 0)) {
    return `retryCount ${JSON.stringify(task['retryCount'])} must be an integer >= 0`
  }
  if (task['retryAfter'] !== undefined && !(isFiniteNumber(task['retryAfter']) && task['retryAfter'] >= 0)) {
    return 'retryAfter must be a non-negative finite number'
  }
  if (!isOptionalString(task['retryCode'])) return 'retryCode must be a string'
  if (!isOptionalString(task['retryReason'])) return 'retryReason must be a string'
  if (task['reassigning'] !== undefined && typeof task['reassigning'] !== 'boolean') return 'reassigning must be a boolean'
  if (!isFiniteNumber(task['createdAt'])) return 'createdAt must be a finite number'
  if (!isFiniteNumber(task['updatedAt'])) return 'updatedAt must be a finite number'
  return describeQualityTaskDefect(task)
}

/** Mirror of `hasValidQualityTaskFields`, reporting the first failing field. */
function describeQualityTaskDefect(task: Record<string, unknown>): string | undefined {
  if (task['kind'] !== undefined && !(TASK_KINDS as readonly string[]).includes(task['kind'] as string)) {
    return `kind ${JSON.stringify(task['kind'])} is invalid`
  }
  if (task['verdict'] !== undefined && !(REVIEW_VERDICTS as readonly string[]).includes(task['verdict'] as string)) {
    return `verdict ${JSON.stringify(task['verdict'])} is invalid`
  }
  if (task['round'] !== undefined && !(Number.isSafeInteger(task['round']) && (task['round'] as number) >= 1)) {
    return `round ${JSON.stringify(task['round'])} must be an integer >= 1`
  }
  for (const key of ['objective', 'reviewedTaskId', 'sourceTaskId'] as const) {
    if (task[key] !== undefined && !nonemptyString(task[key])) return `${key} must be a non-empty string`
  }
  if (task['reviewedAttempt'] !== undefined
    && !(Number.isSafeInteger(task['reviewedAttempt']) && (task['reviewedAttempt'] as number) >= 0)) {
    return `reviewedAttempt ${JSON.stringify(task['reviewedAttempt'])} must be an integer >= 0`
  }
  const stringLists = ['inScope', 'outOfScope', 'acceptance', 'verify', 'deliverables', 'nonGoals', 'changedPaths', 'sourceFindingIds', 'coverageOf'] as const
  for (const key of stringLists) {
    const value = task[key]
    if (value === undefined) continue
    if (!Array.isArray(value)) return `${key} must be an array`
    const badIndex = (value as unknown[]).findIndex((item) => !nonemptyString(item))
    if (badIndex >= 0) return `${key}[${badIndex}] must be a non-empty string`
  }
  if (task['findings'] !== undefined) {
    const findings = task['findings']
    if (!Array.isArray(findings)) return 'findings must be an array'
    for (const [index, finding] of (findings as unknown[]).entries()) {
      const detail = describeFindingDefect(finding)
      if (detail !== undefined) return `findings[${index}].${detail}`
    }
    const ids = (findings as ReviewFinding[]).map((finding) => finding.id)
    if (new Set(ids).size !== ids.length) return 'findings ids must be unique'
  }
  if (task['acceptanceResults'] !== undefined) {
    const results = task['acceptanceResults']
    if (!Array.isArray(results)) return 'acceptanceResults must be an array'
    for (const [index, result] of (results as unknown[]).entries()) {
      if (!isRecord(result)) return `acceptanceResults[${index}] must be an object`
      if (!nonemptyString(result['criterion'])) return `acceptanceResults[${index}].criterion must be a non-empty string`
      if (result['status'] !== 'passed' && result['status'] !== 'failed') return `acceptanceResults[${index}].status must be "passed" or "failed"`
      if (result['evidence'] !== undefined && typeof result['evidence'] !== 'string') return `acceptanceResults[${index}].evidence must be a string`
    }
  }
  if (task['commandsRun'] !== undefined) {
    const commands = task['commandsRun']
    if (!Array.isArray(commands)) return 'commandsRun must be an array'
    for (const [index, command] of (commands as unknown[]).entries()) {
      if (!isRecord(command)) return `commandsRun[${index}] must be an object`
      if (!nonemptyString(command['command'])) return `commandsRun[${index}].command must be a non-empty string`
      if (command['status'] !== 'passed' && command['status'] !== 'failed') return `commandsRun[${index}].status must be "passed" or "failed"`
    }
  }
  return undefined
}

/** The first finding-contract violation, or `undefined` when the finding is valid. */
function describeFindingDefect(finding: unknown): string | undefined {
  if (!isRecord(finding)) return 'must be an object'
  if (!nonemptyString(finding['id'])) return 'id must be a non-empty string'
  if (!(FINDING_SEVERITIES as readonly string[]).includes(finding['severity'] as string)) {
    return `severity ${JSON.stringify(finding['severity'])} is invalid`
  }
  if (!nonemptyString(finding['problem'])) return 'problem must be a non-empty string'
  if (!nonemptyString(finding['requiredFix'])) return 'requiredFix must be a non-empty string'
  if (finding['file'] !== undefined && !nonemptyString(finding['file'])) return 'file must be a non-empty string'
  if (finding['line'] !== undefined && !isValidFindingLine(finding['line'])) {
    return `line ${JSON.stringify(finding['line'])} must be an integer >= 0 (omit it when there is no line number)`
  }
  if (finding['resolved'] !== undefined && typeof finding['resolved'] !== 'boolean') return 'resolved must be a boolean'
  return undefined
}
export function isTeamTask(value: unknown): value is TeamTask {
  if (!isRecord(value)) return false
  return typeof value['id'] === 'string'
    && isOptionalString(value['profileSeedId'])
    && (value['profileSeedId'] === undefined || value['profileSeedId'].trim() !== '')
    && typeof value['subject'] === 'string'
    && isOptionalString(value['description'])
    && (value['status'] === 'pending'
      || value['status'] === 'claimed'
      || value['status'] === 'in_progress'
      || value['status'] === 'completed'
      || value['status'] === 'failed'
      || value['status'] === 'cancelled')
    && isOptionalString(value['assignee'])
    && Array.isArray(value['dependencies'])
    && value['dependencies'].every((dependency) => typeof dependency === 'string')
    && isOptionalString(value['output'])
    && (value['attempt'] === undefined
      || (Number.isSafeInteger(value['attempt']) && (value['attempt'] as number) >= 0))
    && isOptionalString(value['attemptId'])
    && isOptionalString(value['handoffId'])
    && isOptionalString(value['handoffFromMemberId'])
    && isOptionalHandoffProgress(value['handoffProgress'])
    && (value['retryCount'] === undefined
      || (Number.isSafeInteger(value['retryCount']) && (value['retryCount'] as number) >= 0))
    && (value['retryAfter'] === undefined
      || (isFiniteNumber(value['retryAfter']) && value['retryAfter'] >= 0))
    && isOptionalString(value['retryCode'])
    && isOptionalString(value['retryReason'])
    && (value['reassigning'] === undefined || typeof value['reassigning'] === 'boolean')
    && isFiniteNumber(value['createdAt'])
    && isFiniteNumber(value['updatedAt'])
    && hasValidQualityTaskFields(value)
}

function isTeamRuntimeResumeState(value: unknown): value is TeamRuntimeResumeState {
  return isRecord(value)
    && typeof value['requestId'] === 'string' && value['requestId'].trim() !== ''
    && Number.isSafeInteger(value['epoch']) && (value['epoch'] as number) >= 0
    && isFiniteNumber(value['createdAt'])
    && Array.isArray(value['eligibleMemberNames']) && value['eligibleMemberNames'].every(item => typeof item === 'string')
    && Array.isArray(value['startedMemberNames']) && value['startedMemberNames'].every(item => typeof item === 'string')
    && (value['taskFencingTokens'] === undefined || (isRecord(value['taskFencingTokens']) && Object.entries(value['taskFencingTokens']).every(([taskId, fence]) => taskId !== '' && isRecord(fence)
      && typeof fence['attemptId'] === 'string' && fence['attemptId'] !== ''
      && typeof fence['token'] === 'string' && /^[A-Za-z0-9_-]{24,256}$/.test(fence['token']))))
}

function isTeamRuntimeControl(value: unknown): value is TeamRuntimeControl {
  if (!isRecord(value)) return false
  if (!RUNTIME_CONTROL_STATUSES.includes(value['status'] as TeamRuntimeControlStatus)) return false
  if (!Number.isSafeInteger(value['revision']) || (value['revision'] as number) < 0) return false
  if (!Number.isSafeInteger(value['epoch']) || (value['epoch'] as number) < 0) return false
  if (typeof value['ownerId'] !== 'string') return false
  if (!isFiniteNumber(value['updatedAt'])) return false
  if (value['pausedAt'] !== undefined && !isFiniteNumber(value['pausedAt'])) return false
  if (!isOptionalString(value['error'])) return false
  if (value['memberErrors'] !== undefined) {
    if (!isRecord(value['memberErrors'])) return false
    for (const entry of Object.values(value['memberErrors'])) {
      if (typeof entry !== 'string') return false
    }
  }
  if (value['activeMemberNames'] !== undefined) {
    if (!Array.isArray(value['activeMemberNames']) || !value['activeMemberNames'].every(item => typeof item === 'string')) {
      return false
    }
  }
  if (value['resume'] !== undefined && !isTeamRuntimeResumeState(value['resume'])) return false
  return true
}

function isTeamControlReceipt(value: unknown): value is TeamControlReceipt {
  if (!isRecord(value)) return false
  return typeof value['requestId'] === 'string' && value['requestId'] !== '' && value['requestId'].length <= 128
    && (value['action'] === 'message' || value['action'] === 'stop_member' || value['action'] === 'retry_task' || value['action'] === 'retry_member')
    && typeof value['fingerprint'] === 'string' && value['fingerprint'] !== ''
    && isFiniteNumber(value['createdAt'])
    && typeof value['response'] === 'string' && value['response'].length <= 32_768
}

/** Validate the full team record before it can participate in authorization. */
function isTeamState(value: unknown, expectedId: string): value is TeamState {
  if (!isRecord(value)) return false
  const validShape = value['id'] === expectedId
    && typeof value['name'] === 'string'
    && value['name'].trim() !== ''
    && isOptionalString(value['description'])
    && (value['profile'] === undefined || isTeamProfileSnapshot(value['profile']))
    && typeof value['captainSessionId'] === 'string'
    && value['captainSessionId'] !== ''
    && isFiniteNumber(value['createdAt'])
    && Array.isArray(value['members'])
    && value['members'].every(isTeamMember)
    && Array.isArray(value['tasks'])
    && value['tasks'].every(isTeamTask)
    && Number.isSafeInteger(value['taskSeq'])
    && (value['taskSeq'] as number) >= 0
    && (value['phase'] === undefined || value['phase'] === 'staged' || value['phase'] === 'running')
    && (value['planReviewState'] === undefined
      || value['planReviewState'] === 'awaiting_review'
      || value['planReviewState'] === 'awaiting_feedback')
    && (value['approvedAt'] === undefined || isFiniteNumber(value['approvedAt']))
    && (value['halted'] === undefined || typeof value['halted'] === 'boolean')
    && (value['haltedAt'] === undefined || isFiniteNumber(value['haltedAt']))
    && (value['runtimeControl'] === undefined || isTeamRuntimeControl(value['runtimeControl']))
    && (value['reviewPolicy'] === undefined || isReviewPolicy(value['reviewPolicy']))
    && (value['escalated'] === undefined || typeof value['escalated'] === 'boolean')
    && (value['controlReceipts'] === undefined
      || (Array.isArray(value['controlReceipts']) && value['controlReceipts'].length <= 100 && value['controlReceipts'].every(isTeamControlReceipt)))
    && (value['lastHostEventCursor'] === undefined || (isRecord(value['lastHostEventCursor'])
      && value['lastHostEventCursor']['type'] === 'agent/status'
      && typeof value['lastHostEventCursor']['memberId'] === 'string' && value['lastHostEventCursor']['memberId'] !== ''
      && typeof value['lastHostEventCursor']['status'] === 'string' && value['lastHostEventCursor']['status'] !== ''
      && Number.isSafeInteger(value['lastHostEventCursor']['sequence']) && (value['lastHostEventCursor']['sequence'] as number) >= 1
      && isFiniteNumber(value['lastHostEventCursor']['consumedAt'])))
  if (!validShape) return false

  const members = value['members'] as TeamMember[]
  const tasks = value['tasks'] as TeamTask[]
  const memberIds = new Set<string>()
  const memberKeys = new Set<string>()
  for (const member of members) {
    const key = sanitizeKey(member.name)
    if (key === CAPTAIN_KEY || memberKeys.has(key)) return false
    if (member.id !== '') {
      if (memberIds.has(member.id)) return false
      memberIds.add(member.id)
    }
    memberKeys.add(key)
  }
  const taskIds = new Set<string>()
  for (const task of tasks) {
    if (task.id === '' || taskIds.has(task.id)) return false
    taskIds.add(task.id)
  }
  return true
}

/** Validate a mailbox record so later rendering cannot crash on `{}`/`null`. */
function isTeamMessage(value: unknown): value is TeamMessage {
  if (!isRecord(value)) return false
  return typeof value['id'] === 'string'
    && typeof value['from'] === 'string'
    && typeof value['to'] === 'string'
    && typeof value['content'] === 'string'
    && isFiniteNumber(value['ts'])
    && (value['deliveryClaimedAt'] === undefined || isFiniteNumber(value['deliveryClaimedAt']))
    && (value['deliveredAt'] === undefined || isFiniteNumber(value['deliveredAt']))
    && (value['readAt'] === undefined || isFiniteNumber(value['readAt']))
    && (value['discardedAt'] === undefined || isFiniteNumber(value['discardedAt']))
    && (value['requestId'] === undefined || typeof value['requestId'] === 'string')
    && (value['taskId'] === undefined || typeof value['taskId'] === 'string')
    && (value['attemptId'] === undefined || typeof value['attemptId'] === 'string')
    && (value['sourceTaskId'] === undefined || typeof value['sourceTaskId'] === 'string')
    && (value['sourceAttemptId'] === undefined || typeof value['sourceAttemptId'] === 'string')
    && (value['sourceTaskStatus'] === undefined || ['pending', 'claimed', 'in_progress', 'completed', 'failed', 'cancelled'].includes(value['sourceTaskStatus'] as string))
}

/**
 * Remove a team's whole directory (members should be interrupted first).
 * @param stateRoot - resolved absolute state root directory.
 * @param teamId - the team id.
 */
export async function removeTeamDir(stateRoot: string, teamId: string): Promise<void> {
  await rm(join(stateRoot, teamId), { recursive: true, force: true })
}

/**
 * `rename` with the same transient retry policy as the state-file atomic
 * write, for paths (like archiving a whole team directory) where there is no
 * content-equivalent direct-write degradation on Windows. A short-lived
 * delete-sharing lock on any file below the renamed path is retried a few
 * times before the error propagates.
 * @param from - source path.
 * @param to - destination path.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error: unknown) {
      if (isRetryableRenameError(error) && attempt < ATOMIC_RENAME_RETRIES) {
        await sleep(ATOMIC_RENAME_RETRY_DELAY_MS)
        continue
      }
      throw error
    }
  }
}

/**
 * Archive a team instead of deleting it: the whole directory (team.json with
 * tasks and dependency graph, plus the mailboxes) moves under
 * `<stateRoot>/archive/<teamId>/` so later sessions can review how tasks were
 * planned and rebuild dependency relationships. The archive directory has no
 * team.json of its own, so the live activity scan skips it naturally.
 * @param stateRoot - resolved absolute state root directory.
 * @param teamId - the team id.
 */
export async function archiveTeamDir(stateRoot: string, teamId: string): Promise<void> {
  const archiveRoot = join(stateRoot, 'archive')
  await mkdir(archiveRoot, { recursive: true })
  const source = join(stateRoot, teamId)
  const target = join(archiveRoot, teamId)
  const previous = join(archiveRoot, `.${teamId}.previous-${randomUUID()}`)
  let displaced = false
  try {
    // The same Windows EPERM-on-rename applies at the directory boundary: a
    // delete-sharing violation on any file below `target` blocks the move, so
    // retry the transient-lock case before giving up.
    await renameWithRetry(target, previous)
    displaced = true
  } catch (error: unknown) {
    // Only ENOENT means there was nothing to displace; any other failure
    // (including a persistent EPERM lock) surfaces to the caller.
    if (!(error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT')) {
      throw error
    }
  }

  try {
    await renameWithRetry(source, target)
  } catch (error: unknown) {
    if (displaced) {
      try {
        await renameWithRetry(previous, target)
      } catch (restoreError: unknown) {
        throw new AggregateError(
          [error, restoreError],
          `failed to archive team "${teamId}" and restore its previous archive`,
        )
      }
    }
    throw error
  }

  // The new generation is authoritative. A failed cleanup only leaves a
  // hidden recovery directory, which archive discovery deliberately ignores.
  if (displaced) await rm(previous, { recursive: true, force: true }).catch(() => undefined)
}

/**
 * Read one archived team (already moved under `archive/`), or undefined when
 * it was never archived.
 * @param stateRoot - resolved absolute state root directory.
 * @param teamId - the team id.
 */
export async function readArchivedTeam(stateRoot: string, teamId: string): Promise<TeamState | undefined> {
  return readTeam(join(stateRoot, 'archive'), teamId)
}

/**
 * List every archived team id under the state root.
 * @param stateRoot - resolved absolute state root directory.
 * @returns the archived team ids, empty when the archive does not exist.
 */
export async function listArchivedTeamIds(stateRoot: string): Promise<string[]> {
  try {
    const entries = await readdir(join(stateRoot, 'archive'), { withFileTypes: true })
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw error
  }
}

// ── activity snapshot (server-side, like the Claude Code desktop watcher) ──

/** Visual task state for the activity panel. */
export type VisualTaskState = 'blocked' | 'open' | 'claimed' | 'running' | 'completed' | 'failed' | 'cancelled'

/**
 * The visual state of one task: `claimed` after assignment, `running` only
 * after the explicit in_progress update, `completed`
 * when done, `failed`/`cancelled` when terminal without success, `blocked`
 * while any dependency is unfinished, else `open`.
 */
export function taskVisualState(
  status: string,
  dependencies: readonly string[],
  tasks: readonly TeamTask[],
): VisualTaskState {
  if (status === 'completed') return 'completed'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  if (status === 'in_progress') return 'running'
  if (status === 'claimed') return 'claimed'
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const openDependency = dependencies.some((dependencyId) => {
    const dependency = byId.get(dependencyId)
    return dependency !== undefined && dependency.status !== 'completed'
  })
  return openDependency ? 'blocked' : 'open'
}

/**
 * Longest dependency path depth per task id (each depth = one lane column).
 */
export function taskDepthsById(tasks: readonly TeamTask[]): Map<string, number> {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const depths = new Map<string, number>()
  const visiting = new Set<string>()
  const depthOf = (taskId: string): number => {
    const cached = depths.get(taskId)
    if (cached !== undefined) return cached
    if (visiting.has(taskId)) return 0
    const task = byId.get(taskId)
    if (task === undefined) return 0
    visiting.add(taskId)
    const dependencies = task.dependencies
      .filter((dependencyId) => byId.has(dependencyId))
      .sort()
    const depth = dependencies.length === 0
      ? 0
      : 1 + Math.max(...dependencies.map(depthOf))
    visiting.delete(taskId)
    depths.set(taskId, depth)
    return depth
  }
  for (const task of tasks) depthOf(task.id)
  return depths
}
