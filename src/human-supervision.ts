/**
 * Direct human supervision: per-member pause/resume, live task-graph edits and
 * per-task result review. Durable state lives on TeamState.supervision under the
 * same per-team lock as team.json writes. Every mutation is compare-and-swap on
 * the supervision revision and supports an idempotent request id.
 */
import { createHash, randomUUID } from 'node:crypto'
import { RuntimeControlError } from './control-error.ts'
import { normalizeControlRequestId } from './control-receipts.ts'
import { CAPTAIN_KEY, HANDOFF_PROGRESS_LIMIT, discardMailboxMessages, invalidateTaskAttempt, readTeam, readUnreadMailbox, unsatisfiedDependencies, withTeamLock, writeTeam } from './state.ts'
import { validateCreateTask, reviewAssigneeError } from './quality-gates.ts'
import type { TaskKind, TeamHumanReview, TeamHumanResultEdit, TeamHumanResultSnapshot, TeamMember, TeamState, TeamSupervisionAuditEvent, TeamSupervisionMember, TeamSupervisionReceipt, TeamSupervisionState, TeamTask, TaskPriority } from './types.ts'

export const SUPERVISION_ACTIONS = ['pause_member', 'resume_member', 'message_member', 'add_task', 'edit_task', 'delete_task', 'reassign_task', 'revoke_task', 'accept_task', 'request_rework', 'edit_task_result'] as const
export type SupervisionAction = typeof SUPERVISION_ACTIONS[number]
export const TASK_PRIORITIES: readonly TaskPriority[] = ['low', 'normal', 'high', 'urgent']
export const SUPERVISION_MAX_RECEIPTS = 100
export const SUPERVISION_MAX_AUDIT = 250
export const SUPERVISION_MAX_REWORK_HISTORY = 20
export const SUPERVISION_MAX_EDITS = 20
export const SUPERVISION_MAX_NOTE = 4000
export const SUPERVISION_MAX_OUTPUT = 200000
export const SUPERVISION_MAX_SUBJECT = 300
export const SUPERVISION_MAX_DESCRIPTION = 8000
export const SUPERVISION_MAX_DEPENDENCIES = 100

export interface SupervisionMutationOptions {
  actor?: string
  now?: number
}
export interface SupervisionTaskEditOptions extends SupervisionMutationOptions {
  expectedRevision: number
  requestId?: string
  reason?: string
}
export interface SupervisionActionResult {
  ok: true
  action: SupervisionAction
  teamId: string
  revision: number
  changed: boolean
  replayed?: boolean
  memberName?: string
  taskId?: string
  task?: TeamTask
  paused?: boolean
  quiescence?: 'pending' | 'quiescent' | 'error'
  shouldWake?: boolean
  wakeMembers?: string[]
  deleted?: boolean
  reviewState?: string
}
export interface MemberActionInput { expectedRevision: number; requestId?: string; memberName: string; reason?: string }
export interface AddSupervisionTaskInput extends SupervisionTaskEditOptions {
  subject: string
  description?: string
  assignee?: string
  dependencies?: string[]
  priority?: TaskPriority
  requiresReview?: boolean
  kind?: string
  round?: number
  objective?: string
  inScope?: string[]
  outOfScope?: string[]
  acceptance?: string[]
  verify?: string[]
  deliverables?: string[]
  nonGoals?: string[]
  reviewedTaskId?: string
  sourceTaskId?: string
  sourceFindingIds?: string[]
  coverageOf?: string[]
}
export interface EditSupervisionTaskInput extends SupervisionTaskEditOptions {
  taskId: string
  subject?: string
  description?: string | null
  priority?: TaskPriority
  assignee?: string | null
  dependencies?: string[]
  requiresReview?: boolean
}
export interface DeleteSupervisionTaskInput extends SupervisionTaskEditOptions { taskId: string }
export interface ReviewSupervisionTaskInput extends SupervisionTaskEditOptions { taskId: string; note?: string; output?: string }
export interface SupervisionSnapshot {
  ok: true
  teamId: string
  revision: number
  updatedAt?: number
  phase: 'staged' | 'running'
  halted: boolean
  members: Array<TeamMember & { paused: boolean; pausedAt?: number; pauseReason?: string; lastError?: string }>
  pausedMembers: string[]
  tasks: TeamTask[]
  readiness: Record<string, { ready: boolean; unsatisfiedDependencies: string[] }>
  audit: TeamSupervisionAuditEvent[]
  runtimeControl?: TeamState['runtimeControl']
}

export function supervisionRevision(team: Pick<TeamState, 'supervision'>): number {
  const value = team.supervision?.revision
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function ensureSupervision(team: TeamState): TeamSupervisionState {
  if (team.supervision === undefined) team.supervision = { revision: 0, members: {}, updatedAt: 0 }
  if (team.supervision.members === undefined) team.supervision.members = {}
  return team.supervision
}

/** Whether the supervisor has paused this member durably. */
export function isMemberSupervisionPaused(team: Pick<TeamState, 'supervision'>, memberName: string): boolean {
  return team.supervision?.members?.[memberName]?.paused === true
}

export function pausedSupervisionMembers(team: Pick<TeamState, 'supervision'>): string[] {
  const members = team.supervision?.members ?? {}
  return Object.keys(members).filter(name => members[name]?.paused === true).sort()
}

function normalizeActor(value: string | undefined): string {
  const actor = typeof value === 'string' ? value.trim() : ''
  if (actor === '') return 'human'
  if (actor.length > 128 || /[\u0000-\u001f\u007f]/.test(actor)) throw new RuntimeControlError(400, 'actor must be at most 128 printable characters')
  return actor
}

function normalizeRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RuntimeControlError(400, 'expectedRevision must be a non-negative integer', undefined, 'invalid_revision')
  }
  return value
}

function assertSupervisionRevision(team: TeamState, expected: number): void {
  const current = supervisionRevision(team)
  if (current !== expected) {
    throw new RuntimeControlError(409, 'supervision state changed; refresh and retry with the current revision', current, 'supervision_revision_conflict', { currentRevision: current, expectedRevision: expected })
  }
}

function stablePayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stablePayload)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) sorted[key] = stablePayload(record[key])
    }
    return sorted
  }
  return value
}

export function supervisionFingerprint(action: SupervisionAction, payload: unknown): string {
  return createHash('sha256').update(JSON.stringify({ action, payload: stablePayload(payload) })).digest('hex')
}

function lockKey(stateRoot: string, teamId: string): string { return 'team:' + stateRoot + ':' + teamId }

function lookupReceipt(team: TeamState, requestId: string | undefined, action: SupervisionAction, fingerprint: string): { kind: 'miss' } | { kind: 'replay'; response: SupervisionActionResult } {
  if (requestId === undefined) return { kind: 'miss' }
  const receipts = team.supervision?.receipts ?? []
  for (let index = receipts.length - 1; index >= 0; index -= 1) {
    const receipt = receipts[index]
    if (receipt === undefined || receipt.requestId !== requestId) continue
    if (receipt.action !== action || receipt.fingerprint !== fingerprint) {
      throw new RuntimeControlError(409, 'requestId was already used for a different supervision request', supervisionRevision(team), 'idempotency_conflict', { requestId })
    }
    try {
      return { kind: 'replay', response: JSON.parse(receipt.response) as SupervisionActionResult }
    } catch {
      throw new RuntimeControlError(500, 'supervision receipt is corrupt', supervisionRevision(team), 'receipt_corrupt', { requestId })
    }
  }
  return { kind: 'miss' }
}

function storeReceipt(sup: TeamSupervisionState, requestId: string | undefined, action: SupervisionAction, fingerprint: string, now: number, response: SupervisionActionResult): void {
  if (requestId === undefined) return
  const receipts = (sup.receipts ?? []).filter(item => item.requestId !== requestId)
  receipts.push({ requestId, action, fingerprint, createdAt: now, response: JSON.stringify(response) })
  sup.receipts = receipts.slice(-SUPERVISION_MAX_RECEIPTS)
}

function updateReceiptResponse(team: TeamState, requestId: string | undefined, action: SupervisionAction, update: (prior: SupervisionActionResult) => SupervisionActionResult): SupervisionActionResult | undefined {
  if (requestId === undefined) return undefined
  const sup = ensureSupervision(team)
  const receipt = (sup.receipts ?? []).find(item => item.requestId === requestId && item.action === action)
  if (receipt === undefined) return undefined
  try {
    const next = update(JSON.parse(receipt.response) as SupervisionActionResult)
    receipt.response = JSON.stringify(next)
    return next
  } catch {
    throw new RuntimeControlError(500, 'supervision receipt is corrupt', supervisionRevision(team), 'receipt_corrupt', { requestId })
  }
}

function appendAudit(sup: TeamSupervisionState, event: TeamSupervisionAuditEvent): void {
  const audit = sup.audit ?? []
  audit.push(event)
  sup.audit = audit.slice(-SUPERVISION_MAX_AUDIT)
}

function bumpedRuntimeControl(team: TeamState, now: number, removeActive?: string): TeamState['runtimeControl'] {
  const control = team.runtimeControl
  if (control === undefined) return undefined
  const next = { ...control, revision: control.revision + 1, updatedAt: now }
  if (removeActive !== undefined && control.activeMemberNames !== undefined) {
    const active = control.activeMemberNames.filter(name => name !== removeActive)
    next.activeMemberNames = active
  }
  return next
}

function findActiveMember(team: TeamState, name: string): TeamMember {
  const member = team.members.find(candidate => candidate.name === name && candidate.status !== 'removed')
  if (member === undefined) throw new RuntimeControlError(404, 'active member not found', supervisionRevision(team), 'member_not_found', { memberName: name })
  return member
}

export async function getSupervisionSnapshot(stateRoot: string, teamId: string): Promise<SupervisionSnapshot> {
  const team = await readTeam(stateRoot, teamId)
  if (team === undefined) throw new RuntimeControlError(404, 'team not found', undefined, 'team_not_found', { teamId })
  const sup = team.supervision
  const readiness: SupervisionSnapshot['readiness'] = {}
  for (const task of team.tasks) {
    const pending = unsatisfiedDependencies(team.tasks, task.dependencies)
    readiness[task.id] = { ready: task.status === 'pending' && task.reassigning !== true && pending.length === 0, unsatisfiedDependencies: pending }
  }
  const members = team.members.map(member => {
    const record = sup?.members?.[member.name]
    return { ...member, paused: record?.paused === true, ...(record?.pausedAt === undefined ? {} : { pausedAt: record.pausedAt }), ...(record?.reason === undefined ? {} : { pauseReason: record.reason }), ...(record?.lastError === undefined ? {} : { lastError: record.lastError }) }
  })
  return {
    ok: true, teamId, revision: supervisionRevision(team),
    ...(sup?.updatedAt === undefined ? {} : { updatedAt: sup.updatedAt }),
    phase: team.phase ?? 'running', halted: team.halted === true, members,
    pausedMembers: pausedSupervisionMembers(team), tasks: structuredClone(team.tasks), readiness,
    audit: structuredClone(sup?.audit ?? []),
    ...(team.runtimeControl === undefined ? {} : { runtimeControl: structuredClone(team.runtimeControl) }),
  }
}

type MutationBody = (context: { team: TeamState; now: number; actor: string }) => Promise<Record<string, unknown> & { changed: boolean }> | (Record<string, unknown> & { changed: boolean })

async function runMutation<T extends SupervisionActionResult>(stateRoot: string, teamId: string, action: SupervisionAction, options: { expectedRevision: number; requestId?: string; actor?: string; now?: number }, payload: unknown, body: MutationBody): Promise<T> {
  const actor = normalizeActor(options.actor)
  const expectedRevision = normalizeRevision(options.expectedRevision)
  const requestId = normalizeControlRequestId(options.requestId)
  const fingerprint = supervisionFingerprint(action, payload)
  return withTeamLock(lockKey(stateRoot, teamId), async () => {
    const team = await readTeam(stateRoot, teamId)
    if (team === undefined) throw new RuntimeControlError(404, 'team not found', undefined, 'team_not_found', { teamId })
    const replay = lookupReceipt(team, requestId, action, fingerprint)
    if (replay.kind === 'replay') return { ...replay.response, replayed: true } as T
    if ((team.phase ?? 'running') === 'staged') throw new RuntimeControlError(409, 'team is staged; edit the staged plan instead of supervising live execution', undefined, 'team_staged')
    assertSupervisionRevision(team, expectedRevision)
    const now = options.now ?? Date.now()
    const built = await body({ team, now, actor })
    const changed = built.changed
    const nextRevision = changed ? expectedRevision + 1 : expectedRevision
    const sup = ensureSupervision(team)
    sup.updatedAt = now
    if (changed) {
      sup.revision = nextRevision
    }
    const response = { ok: true, action, teamId, revision: nextRevision, ...built } as unknown as T
    storeReceipt(sup, requestId, action, fingerprint, now, response)
    await writeTeam(stateRoot, team)
    return response
  })
}

function audit(enabled: boolean, sup: TeamSupervisionState, event: Omit<TeamSupervisionAuditEvent, 'at' | 'revision'> & { at: number; revision: number }): void {
  if (enabled) appendAudit(sup, event)
}

function validateText(value: unknown, name: string, max: number, required: boolean, transform: 'trim' | 'raw' = 'trim'): string | undefined {
  if (value === undefined) {
    if (required) throw new RuntimeControlError(400, name + ' is required', undefined, 'invalid_request')
    return undefined
  }
  if (value === null) {
    if (required) throw new RuntimeControlError(400, name + ' is required', undefined, 'invalid_request')
    return undefined
  }
  if (typeof value !== 'string') throw new RuntimeControlError(400, name + ' must be a string', undefined, 'invalid_request')
  if (value.length > max) throw new RuntimeControlError(400, name + ' exceeds ' + max + ' characters', undefined, 'invalid_request')
  const text = transform === 'trim' ? value.trim() : value
  if (required && text.trim() === '') throw new RuntimeControlError(400, name + ' must not be empty', undefined, 'invalid_request')
  return text
}

function validateNote(value: unknown, required: boolean): string | undefined {
  const note = validateText(value, 'note', SUPERVISION_MAX_NOTE, required)
  if (note !== undefined && /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(note)) throw new RuntimeControlError(400, 'note contains control characters', undefined, 'invalid_request')
  return note
}

function requireObjectRecord(value: unknown): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new RuntimeControlError(400, 'options must be an object', undefined, 'invalid_request')
}

export interface PauseMemberResult extends SupervisionActionResult { quiescence: 'pending' | 'quiescent' | 'error' }
export interface PauseMemberOptions { actor?: string; now?: number }

/** Durably mark one member paused and provisionally record quiescence as pending. */
export async function beginPauseMember(stateRoot: string, teamId: string, input: MemberActionInput, options: PauseMemberOptions = {}): Promise<PauseMemberResult> {
  requireObjectRecord(input)
  const memberName = validateText(input.memberName, 'memberName', 128, true)!
  const reason = validateText(input.reason, 'reason', 500, false)
  return runMutation<PauseMemberResult>(stateRoot, teamId, 'pause_member', { expectedRevision: input.expectedRevision, requestId: input.requestId, actor: options.actor, now: options.now }, { memberName, ...(reason === undefined ? {} : { reason }) }, ({ team, now, actor }) => {
    const member = findActiveMember(team, memberName)
    const sup = ensureSupervision(team)
    const existing = sup.members[memberName]
    if (existing?.paused === true) {
      return { changed: false, memberName, memberId: member.id, paused: true, quiescence: 'pending', shouldWake: false, wakeMembers: [] } as unknown as Record<string, unknown> & { changed: boolean }
    }
    const control = team.runtimeControl
    const readmitOnResume = control?.status === 'running' || (control?.status === 'partial' && (control.activeMemberNames ?? []).includes(memberName))
    sup.members[memberName] = {
      ...(existing ?? { paused: false, updatedAt: now }),
      paused: true, pausedAt: now, pausedBy: actor, ...(reason === undefined ? {} : { reason }), readmitOnResume, updatedAt: now,
    }
    delete sup.members[memberName]!.lastError
    team.runtimeControl = bumpedRuntimeControl(team, now, memberName)
    const nextRevision = supervisionRevision(team) + 1
    team.supervision!.revision = nextRevision
    audit(true, sup, { at: now, action: 'pause_member', actor, revision: nextRevision, teamId, memberName, fields: [] })
    return { changed: true, memberName, memberId: member.id, paused: true, quiescence: 'pending', shouldWake: false, wakeMembers: [] } as unknown as Record<string, unknown> & { changed: boolean }
  })
}

export interface FinalizePauseInput {
  memberName: string
  requestId?: string
  ok: boolean
  error?: string
  now?: number
}
export interface FinalizePauseResult {
  ok: boolean
  teamId: string
  memberName: string
  revision: number
  quiescence: 'quiescent' | 'error'
  updatedAt: number
}

/** Record the result of draining a paused member's activation. Never drops the paused flag. */
export async function finalizePauseMember(stateRoot: string, teamId: string, input: FinalizePauseInput): Promise<FinalizePauseResult> {
  const memberName = validateText(input.memberName, 'memberName', 128, true)!
  const requestId = input.requestId === undefined ? undefined : normalizeControlRequestId(input.requestId)
  const errorText = input.ok ? undefined : (input.error ?? 'member did not confirm pause').slice(0, 500)
  return withTeamLock(lockKey(stateRoot, teamId), async () => {
    const team = await readTeam(stateRoot, teamId)
    if (team === undefined) throw new RuntimeControlError(404, 'team not found', undefined, 'team_not_found', { teamId })
    const now = input.now ?? Date.now()
    const sup = ensureSupervision(team)
    const record: TeamSupervisionMember = sup.members[memberName] ?? { paused: true, pausedAt: now, updatedAt: now, readmitOnResume: false }
    sup.members[memberName] = { ...record, updatedAt: now }
    const member = team.members.find(candidate => candidate.name === memberName && candidate.status !== 'removed')
    if (input.ok) {
      delete sup.members[memberName]!.lastError
      if (member !== undefined) delete member.lastError
      if (member !== undefined && member.status === 'working') member.status = 'idle'
    } else {
      sup.members[memberName]!.lastError = errorText
      if (member !== undefined) member.lastError = errorText
    }
    sup.updatedAt = now
    updateReceiptResponse(team, requestId, 'pause_member', prior => ({ ...prior, quiescence: input.ok ? 'quiescent' : 'error' }))
    await writeTeam(stateRoot, team)
    return { ok: input.ok, teamId, memberName, revision: supervisionRevision(team), quiescence: input.ok ? 'quiescent' : 'error', updatedAt: now }
  })
}

/** Resume one paused member. Only wakes it when runtime control admits it. */
export async function resumeMember(stateRoot: string, teamId: string, input: MemberActionInput, options: PauseMemberOptions = {}): Promise<SupervisionActionResult> {
  requireObjectRecord(input)
  const memberName = validateText(input.memberName, 'memberName', 128, true)!
  const reason = validateText(input.reason, 'reason', 500, false)
  return runMutation<SupervisionActionResult>(stateRoot, teamId, 'resume_member', { expectedRevision: input.expectedRevision, requestId: input.requestId, actor: options.actor, now: options.now }, { memberName, ...(reason === undefined ? {} : { reason }) }, ({ team, now, actor }) => {
    const member = findActiveMember(team, memberName)
    const sup = ensureSupervision(team)
    const existing = sup.members[memberName]
    if (existing?.paused !== true) {
      return { changed: false, memberName, memberId: member.id, paused: false, shouldWake: false, wakeMembers: [] } as unknown as Record<string, unknown> & { changed: boolean }
    }
    const control = team.runtimeControl
    const readmit = existing.readmitOnResume === true
    let shouldWake = false
    if (control !== undefined) {
      const next = { ...control, revision: control.revision + 1, updatedAt: now }
      if (control.status === 'partial' && readmit) {
        next.activeMemberNames = [...new Set([...(control.activeMemberNames ?? []), memberName])]
        shouldWake = true
      } else if (control.status === 'running') {
        shouldWake = team.halted !== true
      } else if (control.status === 'partial') {
        next.activeMemberNames = (control.activeMemberNames ?? []).filter(name => name !== memberName)
        shouldWake = false
      }
      team.runtimeControl = next
    } else {
      shouldWake = team.halted !== true
    }
    sup.members[memberName] = {
      paused: false, pausedAt: existing.pausedAt, resumedAt: now, resumedBy: actor, readmitOnResume: false, updatedAt: now,
      ...(reason === undefined ? {} : { reason }),
    }
    const nextRevision = supervisionRevision(team) + 1
    team.supervision!.revision = nextRevision
    audit(true, sup, { at: now, action: 'resume_member', actor, revision: nextRevision, teamId, memberName, fields: [] })
    return { changed: true, memberName, memberId: member.id, paused: false, shouldWake, wakeMembers: shouldWake ? [memberName] : [] } as unknown as Record<string, unknown> & { changed: boolean }
  })
}

/** Record metadata-only audit for a direct human message routed through runtime control. */
export async function recordSupervisionMessageAudit(stateRoot: string, teamId: string, input: { actor?: string; memberName: string; messageId: string; requestId?: string; now?: number }): Promise<{ recorded: boolean; revision: number; auditId?: string }> {
  const actor = normalizeActor(input.actor)
  const memberName = validateText(input.memberName, 'memberName', 128, true)!
  const messageId = validateText(input.messageId, 'messageId', 200, true)!
  const requestId = input.requestId === undefined ? undefined : normalizeControlRequestId(input.requestId)
  return withTeamLock(lockKey(stateRoot, teamId), async () => {
    const team = await readTeam(stateRoot, teamId)
    if (team === undefined) throw new RuntimeControlError(404, 'team not found', undefined, 'team_not_found', { teamId })
    const sup = ensureSupervision(team)
    const existing = (sup.audit ?? []).find(event => event.action === 'message_member' && event.details?.messageId === messageId)
    if (existing !== undefined) return { recorded: false, revision: supervisionRevision(team), auditId: existing.id }
    const now = input.now ?? Date.now()
    const id = 'sup-' + now.toString(36) + '-' + randomUUID().slice(0, 8)
    appendAudit(sup, { id, at: now, action: 'message_member', actor, revision: supervisionRevision(team), teamId, memberName, fields: ['messageId'], details: { messageId, ...(requestId === undefined ? {} : { requestId }) } })
    await writeTeam(stateRoot, team)
    return { recorded: true, revision: supervisionRevision(team), auditId: id }
  })
}

function normalizeDependencies(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new RuntimeControlError(400, 'dependencies must be an array of task ids', undefined, 'invalid_request')
  if (value.length > SUPERVISION_MAX_DEPENDENCIES) throw new RuntimeControlError(400, 'too many dependencies', undefined, 'invalid_request')
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string') throw new RuntimeControlError(400, 'dependencies must be strings', undefined, 'invalid_request')
    const id = raw.trim()
    if (id === '' || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) throw new RuntimeControlError(400, 'invalid dependency id', undefined, 'invalid_request')
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

function validatePriority(value: unknown): TaskPriority {
  if (typeof value !== 'string' || !(TASK_PRIORITIES as readonly string[]).includes(value)) throw new RuntimeControlError(400, 'priority must be low, normal, high or urgent', undefined, 'invalid_request')
  return value as TaskPriority
}

function normalizeStringList(value: unknown, name: string, maxItems: number, maxLength: number): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > maxItems) throw new RuntimeControlError(400, name + ' must be an array of at most ' + maxItems + ' strings', undefined, 'invalid_request')
  const result: string[] = []
  for (const item of value) {
    const text = validateText(item, name + ' item', maxLength, true)
    if (text !== undefined) result.push(text)
  }
  return result
}

/** Return a dependency cycle path when the graph cannot be topologically ordered. */
export function findDependencyCycle(tasks: readonly Pick<TeamTask, 'id' | 'dependencies'>[]): string[] | undefined {
  const graph = new Map<string, readonly string[]>()
  for (const task of tasks) graph.set(task.id, task.dependencies)
  const state = new Map<string, 0 | 1 | 2>()
  const stack: string[] = []
  const visit = (id: string): string[] | undefined => {
    const color = state.get(id) ?? 0
    if (color === 2) return undefined
    if (color === 1) return [...stack.slice(stack.indexOf(id)), id]
    state.set(id, 1)
    stack.push(id)
    for (const dependency of graph.get(id) ?? []) {
      if (!graph.has(dependency)) continue
      const cycle = visit(dependency)
      if (cycle !== undefined) return cycle
    }
    stack.pop()
    state.set(id, 2)
    return undefined
  }
  for (const task of tasks) {
    const cycle = visit(task.id)
    if (cycle !== undefined) return cycle
  }
  return undefined
}

function activeAssignableMember(team: TeamState, name: string, allowCaptain = false): TeamMember {
  if (name === CAPTAIN_KEY) {
    if (allowCaptain) return undefined as unknown as TeamMember
    throw new RuntimeControlError(400, 'assign work to a team member; captain takeover requires a captain turn', supervisionRevision(team), 'invalid_assignee')
  }
  const member = team.members.find(candidate => candidate.name === name && candidate.status !== 'removed')
  if (member === undefined) throw new RuntimeControlError(404, 'active member "' + name + '" not found', supervisionRevision(team), 'member_not_found', { memberName: name })
  if (isMemberSupervisionPaused(team, name)) throw new RuntimeControlError(409, 'member "' + name + '" is paused; resume it before assigning work', supervisionRevision(team), 'member_paused', { memberName: name })
  if (member.stopping === true) throw new RuntimeControlError(409, 'member "' + name + '" is being handed off; wait for its previous work to drain', supervisionRevision(team), 'member_stopping', { memberName: name })
  return member
}

function wakeMembersFor(team: TeamState, taskIds: ReadonlySet<string>): string[] {
  if (team.halted === true) return []
  const names = new Set<string>()
  for (const task of team.tasks) {
    if (!taskIds.has(task.id) || task.status !== 'pending' || task.reassigning === true) continue
    if (unsatisfiedDependencies(team.tasks, task.dependencies).length > 0) continue
    if (task.assignee !== undefined) {
      const member = team.members.find(candidate => candidate.name === task.assignee && candidate.status !== 'removed')
      if (member !== undefined && member.stopping !== true && !isMemberSupervisionPaused(team, member.name)) names.add(member.name)
    } else {
      for (const member of team.members) {
        if (member.status !== 'removed' && member.stopping !== true && !isMemberSupervisionPaused(team, member.name)) names.add(member.name)
      }
    }
  }
  return [...names].sort()
}

function dependencyField(candidate: TeamTask): string[] { return [...candidate.dependencies] }

/** Create a live task with human-selected priority and optional result-review gate. */
export async function addSupervisionTask(stateRoot: string, teamId: string, input: AddSupervisionTaskInput, options: PauseMemberOptions = {}): Promise<SupervisionActionResult> {
  requireObjectRecord(input)
  return runMutation<SupervisionActionResult>(stateRoot, teamId, 'add_task', { expectedRevision: input.expectedRevision, requestId: input.requestId, actor: options.actor, now: options.now }, input, ({ team, now, actor }) => {
    if (team.halted === true) throw new RuntimeControlError(409, 'team is halted; resume it before adding tasks', supervisionRevision(team), 'team_halted')
    const subject = validateText(input.subject, 'subject', SUPERVISION_MAX_SUBJECT, true)!
    const description = validateText(input.description, 'description', SUPERVISION_MAX_DESCRIPTION, false)
    const priority = input.priority === undefined ? 'normal' : validatePriority(input.priority)
    const requiresReview = input.requiresReview === undefined ? false : input.requiresReview
    if (typeof requiresReview !== 'boolean') throw new RuntimeControlError(400, 'requiresReview must be a boolean', undefined, 'invalid_request')
    const kindInput = (input.kind === undefined ? 'work' : validateText(input.kind, 'kind', 32, true)!) as TaskKind
    const dependencies = normalizeDependencies(input.dependencies)
    const rawAssignee = validateText(input.assignee, 'assignee', 128, false)
    const assignee = rawAssignee === undefined || rawAssignee === '' ? undefined : rawAssignee
    if (assignee !== undefined) activeAssignableMember(team, assignee)
    for (const dependency of dependencies) {
      if (!team.tasks.some(task => task.id === dependency)) throw new RuntimeControlError(409, 'dependency "' + dependency + '" does not exist', supervisionRevision(team), 'task_dependency_unknown', { dependency })
    }
    if (typeof input.round !== 'undefined' && (typeof input.round !== 'number' || !Number.isSafeInteger(input.round) || input.round < 1)) throw new RuntimeControlError(400, 'round must be a positive integer', undefined, 'invalid_request')
    const optionalText = (value: unknown, name: string, max: number) => validateText(value, name, max, false)
    const objective = optionalText(input.objective, 'objective', 5000)
    const inScope = normalizeStringList(input.inScope, 'inScope', 100, 2000)
    const outOfScope = normalizeStringList(input.outOfScope, 'outOfScope', 100, 2000)
    const acceptance = normalizeStringList(input.acceptance, 'acceptance', 100, 2000)
    const verify = normalizeStringList(input.verify, 'verify', 100, 2000)
    const deliverables = normalizeStringList(input.deliverables, 'deliverables', 100, 2000)
    const nonGoals = normalizeStringList(input.nonGoals, 'nonGoals', 100, 2000)
    const sourceFindingIds = normalizeStringList(input.sourceFindingIds, 'sourceFindingIds', 100, 200)
    const coverageOf = normalizeStringList(input.coverageOf, 'coverageOf', 100, 500)
    const reviewedTaskId = optionalText(input.reviewedTaskId, 'reviewedTaskId', 128)
    const sourceTaskId = optionalText(input.sourceTaskId, 'sourceTaskId', 128)
    const validation = validateCreateTask(team, {
      subject, kind: kindInput, dependencies, ...(description === undefined ? {} : { description }), ...(assignee === undefined ? {} : { assignee }),
      ...(input.round === undefined ? {} : { round: input.round }), ...(objective === undefined ? {} : { objective }), ...(inScope === undefined ? {} : { inScope }),
      ...(outOfScope === undefined ? {} : { outOfScope }), ...(acceptance === undefined ? {} : { acceptance }), ...(verify === undefined ? {} : { verify }),
      ...(deliverables === undefined ? {} : { deliverables }), ...(nonGoals === undefined ? {} : { nonGoals }), ...(reviewedTaskId === undefined ? {} : { reviewedTaskId }),
      ...(sourceTaskId === undefined ? {} : { sourceTaskId }), ...(sourceFindingIds === undefined ? {} : { sourceFindingIds }), ...(coverageOf === undefined ? {} : { coverageOf }),
    } as never)
    if (!validation.ok) throw new RuntimeControlError(400, validation.error ?? 'task validation failed', supervisionRevision(team), 'task_validation_failed')
    let seq = team.taskSeq + 1
    while (team.tasks.some(task => task.id === 't' + seq)) seq += 1
    const id = 't' + seq
    const task: TeamTask = {
      id, subject, status: 'pending', dependencies, kind: kindInput, priority, createdAt: now, updatedAt: now,
      ...(description === undefined ? {} : { description }), ...(assignee === undefined ? {} : { assignee }),
      ...(input.round === undefined ? {} : { round: input.round }), ...(objective === undefined ? {} : { objective }), ...(inScope === undefined ? {} : { inScope }),
      ...(outOfScope === undefined ? {} : { outOfScope }), ...(acceptance === undefined ? {} : { acceptance }), ...(verify === undefined ? {} : { verify }),
      ...(deliverables === undefined ? {} : { deliverables }), ...(nonGoals === undefined ? {} : { nonGoals }), ...(reviewedTaskId === undefined ? {} : { reviewedTaskId }),
      ...(sourceTaskId === undefined ? {} : { sourceTaskId }), ...(sourceFindingIds === undefined ? {} : { sourceFindingIds }), ...(coverageOf === undefined ? {} : { coverageOf }),
      ...(requiresReview ? { humanReview: { required: true, state: 'pending' } } : {}),
    }
    const cycle = findDependencyCycle([...team.tasks, task])
    if (cycle !== undefined) throw new RuntimeControlError(409, 'task dependency cycle: ' + cycle.join(' -> '), supervisionRevision(team), 'task_cycle', { cycle: cycle.join(' -> ') })
    team.tasks.push(task)
    team.taskSeq = seq
    const sup = ensureSupervision(team)
    const nextRevision = supervisionRevision(team) + 1
    team.supervision!.revision = nextRevision
    const fields = ['subject', 'dependencies', 'priority', ...(assignee === undefined ? [] : ['assignee']), ...(description === undefined ? [] : ['description'])]
    audit(true, sup, { at: now, action: 'add_task', actor, revision: nextRevision, teamId, taskId: id, ...(assignee === undefined ? {} : { assignee }), fields, details: { kind: kindInput, priority, requiresReview, dependencyCount: dependencies.length } })
    const wakeMembers = wakeMembersFor(team, new Set([id]))
    return { changed: true, taskId: id, task: structuredClone(task), fields, wakeMembers } as unknown as Record<string, unknown> & { changed: boolean }
  })
}

/** Edit a pending task's live scheduling fields, or only the priority of an active task. */
export async function editSupervisionTask(stateRoot: string, teamId: string, input: EditSupervisionTaskInput, options: PauseMemberOptions = {}): Promise<SupervisionActionResult> {
  requireObjectRecord(input)
  const taskId = validateText(input.taskId, 'taskId', 128, true)!
  const payload: Record<string, unknown> = { taskId }
  for (const key of ['subject', 'description', 'priority', 'assignee', 'dependencies', 'requiresReview', 'reason'] as const) {
    if (input[key] !== undefined) payload[key] = input[key]
  }
  return runMutation<SupervisionActionResult>(stateRoot, teamId, 'edit_task', { expectedRevision: input.expectedRevision, requestId: input.requestId, actor: options.actor, now: options.now }, payload, ({ team, now, actor }) => {
    const task = team.tasks.find(candidate => candidate.id === taskId)
    if (task === undefined) throw new RuntimeControlError(404, 'task "' + taskId + '" not found', supervisionRevision(team), 'task_not_found', { taskId })
    const present = ['subject', 'description', 'priority', 'assignee', 'dependencies', 'requiresReview'].filter(key => (input as unknown as Record<string, unknown>)[key] !== undefined)
    if (present.length === 0) throw new RuntimeControlError(400, 'no task fields to edit', undefined, 'invalid_request')
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') throw new RuntimeControlError(409, 'task ' + taskId + ' is ' + task.status + ' and its result is preserved', supervisionRevision(team), 'task_immutable', { status: task.status })
    const active = task.status === 'claimed' || task.status === 'in_progress'
    if (active && present.some(key => key !== 'priority')) throw new RuntimeControlError(409, 'task ' + taskId + ' has a live attempt; pause or revoke the member before changing its assignment, dependencies or contract', supervisionRevision(team), 'task_active', { status: task.status })
    if (task.reassigning === true && present.some(key => key !== 'priority')) throw new RuntimeControlError(409, 'task ' + taskId + ' is being handed off; wait for reassignment to finish', supervisionRevision(team), 'task_reassigning')
    const before = { ...task, dependencies: [...task.dependencies] }
    const next = { ...task, dependencies: [...task.dependencies] }
    const changedFields: string[] = []
    if (input.priority !== undefined) {
      const priority = validatePriority(input.priority)
      if ((task.priority ?? 'normal') !== priority) { next.priority = priority; changedFields.push('priority') }
    }
    if (!active && task.reassigning !== true) {
      if (input.subject !== undefined) {
        const subject = validateText(input.subject, 'subject', SUPERVISION_MAX_SUBJECT, true)!
        if (subject !== task.subject) { next.subject = subject; changedFields.push('subject') }
      }
      if (input.description !== undefined) {
        const description = validateText(input.description, 'description', SUPERVISION_MAX_DESCRIPTION, false)
        if (description !== task.description) {
          if (description === undefined) delete next.description; else next.description = description
          changedFields.push('description')
        }
      }
      if (input.assignee !== undefined) {
        const raw = input.assignee === null ? undefined : validateText(input.assignee, 'assignee', 128, false)
        const assignee = raw === undefined || raw === '' ? undefined : raw
        if (assignee !== undefined) activeAssignableMember(team, assignee)
        if (assignee !== task.assignee) {
          if (assignee === undefined) delete next.assignee; else next.assignee = assignee
          changedFields.push('assignee')
        }
      }
      if (input.dependencies !== undefined) {
        const dependencies = normalizeDependencies(input.dependencies)
        if (dependencies.length !== task.dependencies.length || dependencies.some((dep, index) => task.dependencies[index] !== dep)) {
          next.dependencies = dependencies
          changedFields.push('dependencies')
        }
      }
      if (input.requiresReview !== undefined) {
        if (typeof input.requiresReview !== 'boolean') throw new RuntimeControlError(400, 'requiresReview must be a boolean', undefined, 'invalid_request')
        const wasRequired = task.humanReview?.required === true
        if (wasRequired !== input.requiresReview) {
          next.humanReview = { ...(task.humanReview ?? { required: false, state: 'pending' as const }), required: input.requiresReview }
          changedFields.push('requiresReview')
        }
      }
      if (changedFields.length > 0) {
        for (const dependency of next.dependencies) {
          if (dependency === taskId) throw new RuntimeControlError(409, 'a task cannot depend on itself', supervisionRevision(team), 'task_cycle', { cycle: taskId + ' -> ' + taskId })
          const upstream = team.tasks.find(candidate => candidate.id === dependency)
          if (upstream === undefined) throw new RuntimeControlError(409, 'dependency "' + dependency + '" does not exist', supervisionRevision(team), 'task_dependency_unknown', { dependency })
          if ((next.kind === 'review' || next.kind === 'repair') && (upstream.status === 'failed' || upstream.status === 'cancelled')) {
            throw new RuntimeControlError(409, 'dependency "' + dependency + '" is ' + upstream.status + ' and cannot feed a ' + next.kind + ' task', supervisionRevision(team), 'task_dependency_invalid', { dependency })
          }
        }
        const projected = team.tasks.map(candidate => candidate.id === taskId ? next : candidate)
        const cycle = findDependencyCycle(projected)
        if (cycle !== undefined) throw new RuntimeControlError(409, 'task dependency cycle: ' + cycle.join(' -> '), supervisionRevision(team), 'task_cycle', { cycle: cycle.join(' -> ') })
        const validation = validateCreateTask({ ...team, tasks: team.tasks.filter(candidate => candidate.id !== taskId) }, next as never)
        if (!validation.ok) throw new RuntimeControlError(400, validation.error ?? 'task validation failed', supervisionRevision(team), 'task_validation_failed')
        if (next.kind === 'review' && next.reviewedTaskId !== undefined) {
          const independence = reviewAssigneeError(projected, next.reviewedTaskId, next.assignee)
          if (independence !== undefined) throw new RuntimeControlError(409, independence, supervisionRevision(team), 'task_validation_failed')
        }
      }
    }
    if (changedFields.length === 0) return { changed: false, taskId, task: structuredClone(task), fields: [], wakeMembers: [] } as unknown as Record<string, unknown> & { changed: boolean }
    Object.assign(task, next)
    // Object.assign cannot remove an own property whose replacement is undefined; clear explicitly.
    if (next.description === undefined) delete task.description
    if (next.assignee === undefined) delete task.assignee
    task.updatedAt = now
    const sup = ensureSupervision(team)
    const nextRevision = supervisionRevision(team) + 1
    team.supervision!.revision = nextRevision
    audit(true, sup, { at: now, action: 'edit_task', actor, revision: nextRevision, teamId, taskId, ...(task.assignee === undefined ? {} : { assignee: task.assignee }), fields: changedFields, details: { priority: task.priority ?? 'normal' } })
    const wakeMembers = wakeMembersFor(team, new Set([taskId]))
    return { changed: true, taskId, task: structuredClone(task), fields: changedFields, wakeMembers } as unknown as Record<string, unknown> & { changed: boolean }
  })
}

/** Delete a pending task that has never had a live attempt and has no dependents. */
export async function deleteSupervisionTask(stateRoot: string, teamId: string, input: DeleteSupervisionTaskInput, options: PauseMemberOptions = {}): Promise<SupervisionActionResult> {
  requireObjectRecord(input)
  const taskId = validateText(input.taskId, 'taskId', 128, true)!
  return runMutation<SupervisionActionResult>(stateRoot, teamId, 'delete_task', { expectedRevision: input.expectedRevision, requestId: input.requestId, actor: options.actor, now: options.now }, { taskId }, ({ team, now, actor }) => {
    const task = team.tasks.find(candidate => candidate.id === taskId)
    if (task === undefined) throw new RuntimeControlError(404, 'task "' + taskId + '" not found', supervisionRevision(team), 'task_not_found', { taskId })
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') throw new RuntimeControlError(409, 'task ' + taskId + ' is ' + task.status + ' and its result is preserved', supervisionRevision(team), 'task_immutable', { status: task.status })
    if (task.status !== 'pending' || task.attemptId !== undefined) throw new RuntimeControlError(409, 'task ' + taskId + ' has a live or recorded attempt and cannot be deleted', supervisionRevision(team), 'task_active', { status: task.status })
    if (task.reassigning === true) throw new RuntimeControlError(409, 'task ' + taskId + ' is being handed off and cannot be deleted', supervisionRevision(team), 'task_reassigning')
    const dependents = team.tasks.filter(candidate => candidate.id !== taskId && candidate.dependencies.includes(taskId)).map(candidate => candidate.id)
    if (dependents.length > 0) throw new RuntimeControlError(409, 'task ' + taskId + ' is referenced by dependents: ' + dependents.join(', '), supervisionRevision(team), 'task_in_use', { dependents: dependents.join(',') })
    team.tasks = team.tasks.filter(candidate => candidate.id !== taskId)
    const sup = ensureSupervision(team)
    const nextRevision = supervisionRevision(team) + 1
    team.supervision!.revision = nextRevision
    audit(true, sup, { at: now, action: 'delete_task', actor, revision: nextRevision, teamId, taskId, fields: ['deleted'] })
    return { changed: true, taskId, deleted: true, fields: ['deleted'] } as unknown as Record<string, unknown> & { changed: boolean }
  })
}

export interface ReassignmentOptions { actor?: string; now?: number }
export interface ReassignSupervisionInput { expectedRevision: number; requestId?: string; taskId: string; assignee?: string | null; unassign?: boolean; reason?: string; actor?: string }
export type ReassignmentAction = 'reassign_task' | 'revoke_task'
export interface ReassignmentPreparation extends SupervisionActionResult {
  action: ReassignmentAction
  quiescence: 'pending' | 'quiescent' | 'error'
  taskId: string
  target: string
  previousAssignee?: string
  previousMember?: TeamMember
  handoffId: string
  captainSessionId: string
  reason?: string
  resumed?: boolean
  error?: string
}

/**
 * First phase of revoke/reassign: invalidates the live attempt capability under
 * the team lock and returns the previous owner whose activation must be drained.
 */
export async function prepareReassignTask(stateRoot: string, teamId: string, input: ReassignSupervisionInput, options: ReassignmentOptions = {}): Promise<ReassignmentPreparation> {
  requireObjectRecord(input)
  const actor = normalizeActor(options.actor ?? input.actor)
  const expectedRevision = normalizeRevision(input.expectedRevision)
  const requestId = normalizeControlRequestId(input.requestId)
  const taskId = validateText(input.taskId, 'taskId', 128, true)!
  const reason = validateText(input.reason, 'reason', 500, false)
  const rawAssignee = validateText(input.assignee, 'assignee', 128, false)
  const target = rawAssignee === undefined ? '' : rawAssignee
  if (input.unassign !== undefined && typeof input.unassign !== 'boolean') throw new RuntimeControlError(400, 'unassign must be a boolean', undefined, 'invalid_request')
  if (input.unassign === true && target !== '') throw new RuntimeControlError(400, 'unassign cannot be combined with a target assignee', undefined, 'invalid_request')
  if (input.unassign === true) { /* explicit revoke */ }
  const action: ReassignmentAction = target === '' ? 'revoke_task' : 'reassign_task'
  const payload = { taskId, target, ...(reason === undefined ? {} : { reason }) }
  const fingerprint = supervisionFingerprint(action, payload)
  return withTeamLock(lockKey(stateRoot, teamId), async () => {
    const team = await readTeam(stateRoot, teamId)
    if (team === undefined) throw new RuntimeControlError(404, 'team not found', undefined, 'team_not_found', { teamId })
    const replay = lookupReceipt(team, requestId, action, fingerprint)
    if (replay.kind === 'replay') return { ...(replay.response as ReassignmentPreparation), replayed: true }
    if ((team.phase ?? 'running') === 'staged') throw new RuntimeControlError(409, 'team is staged; edit the staged plan instead of supervising live execution', undefined, 'team_staged')
    assertSupervisionRevision(team, expectedRevision)
    const now = options.now ?? Date.now()
    const task = team.tasks.find(candidate => candidate.id === taskId)
    if (task === undefined) throw new RuntimeControlError(404, 'task "' + taskId + '" not found', expectedRevision, 'task_not_found', { taskId })
    const sup = ensureSupervision(team)
    const base = { ok: true as const, action, teamId, taskId, target, captainSessionId: team.captainSessionId, ...(reason === undefined ? {} : { reason }) }
    const store = (response: ReassignmentPreparation, bump: boolean): ReassignmentPreparation => {
      if (bump) { sup.revision = expectedRevision + 1; sup.updatedAt = now }
      storeReceipt(sup, requestId, action, fingerprint, now, response)
      return response
    }
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') throw new RuntimeControlError(409, 'task ' + taskId + ' is ' + task.status + '; finished results are preserved', expectedRevision, 'task_immutable', { status: task.status })
    if (task.reassigning === true) {
      const previous = team.members.find(member => member.id === task.handoffFromMemberId && member.stopping === true)
      if ((task.assignee ?? '') !== target || (previous === undefined && task.handoffFromMemberId !== undefined)) {
        throw new RuntimeControlError(409, 'task ' + taskId + ' is already being reassigned to another member', expectedRevision, 'task_reassigning', { taskId })
      }
      const response: ReassignmentPreparation = {
        ...base, revision: expectedRevision, changed: false, replayed: false, resumed: true, quiescence: 'pending', handoffId: task.handoffId ?? '',
        ...(task.assignee === undefined ? {} : { assignee: task.assignee }),
        ...(task.handoffFromMemberId === undefined ? {} : { previousMember: previous === undefined ? undefined : structuredClone(previous), previousAssignee: previous?.name ?? '' }),
      }
      if (response.previousMember === undefined) delete response.previousMember
      store(response, false)
      await writeTeam(stateRoot, team)
      return response
    }
    if (target !== '' && task.assignee === target) {
      const response: ReassignmentPreparation = { ...base, revision: expectedRevision, changed: false, replayed: false, quiescence: 'quiescent', handoffId: task.handoffId ?? '' }
      store(response, false)
      await writeTeam(stateRoot, team)
      return response
    }
    if (team.halted === true) throw new RuntimeControlError(409, 'team is halted; resume it before revoking or reassigning work', expectedRevision, 'team_halted')
    if (target !== '') {
      activeAssignableMember(team, target)
      const busy = team.tasks.find(candidate => candidate.id !== task.id && candidate.assignee === target && (candidate.status === 'claimed' || candidate.status === 'in_progress'))
      if (busy !== undefined) throw new RuntimeControlError(409, 'member "' + target + '" is busy with ' + busy.id, expectedRevision, 'member_busy', { memberName: target, taskId: busy.id })
      if (task.kind === 'review') {
        const independence = reviewAssigneeError(team.tasks, task.reviewedTaskId, target)
        if (independence !== undefined) throw new RuntimeControlError(409, independence, expectedRevision, 'task_validation_failed')
      }
    }
    const previousAssignee = task.assignee ?? ''
    const previousMember = (task.status !== 'claimed' && task.status !== 'in_progress') || task.assignee === undefined || task.assignee === CAPTAIN_KEY
      ? undefined
      : team.members.find(member => member.name === task.assignee && member.status !== 'removed')
    const progress = previousMember !== undefined && previousMember.name !== target ? task.output?.trim() : undefined
    invalidateTaskAttempt(task, target === '' ? undefined : target, true)
    if (progress && previousMember !== undefined) {
      const progressText = progress.length <= HANDOFF_PROGRESS_LIMIT ? progress : progress.slice(0, HANDOFF_PROGRESS_LIMIT - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…'
      task.handoffProgress = { from: previousMember.name, attempt: task.attempt ?? 0, to: target === '' ? 'unassigned' : target, text: progressText }
    }
    if (previousMember !== undefined) {
      previousMember.stopping = true
      task.handoffFromMemberId = previousMember.id
      const unread = await readUnreadMailbox(stateRoot, team.id, previousMember.name)
      await discardMailboxMessages(stateRoot, team.id, previousMember.name, unread.map(message => message.id))
    }
    const nextRevision = expectedRevision + 1
    const response: ReassignmentPreparation = {
      ...base, revision: nextRevision, changed: true, replayed: false, quiescence: 'pending', handoffId: task.handoffId ?? '', task: structuredClone(task),
      ...(previousAssignee === '' ? {} : { previousAssignee }), ...(previousMember === undefined ? {} : { previousMember: structuredClone(previousMember) }),
    }
    store(response, true)
    audit(true, sup, { at: now, action, actor, revision: nextRevision, teamId, taskId, ...(target === '' ? {} : { assignee: target }), fields: target === '' ? ['assignee', 'status'] : ['assignee', 'status', 'attemptId'], details: { previousAssignee, fromLiveAttempt: previousMember !== undefined } })
    await writeTeam(stateRoot, team)
    return response
  })
}

export interface FinalizeReassignmentInput {
  action: ReassignmentAction
  taskId: string
  handoffId: string
  target: string
  quiescent: boolean
  error?: string
  requestId?: string
  reason?: string
  actor?: string
  now?: number
}

/** Second phase: after the previous activation is drained, unblock the handoff or keep it quarantined. */
export async function finalizeReassignTask(stateRoot: string, teamId: string, input: FinalizeReassignmentInput): Promise<ReassignmentPreparation> {
  const requestId = input.requestId === undefined ? undefined : normalizeControlRequestId(input.requestId)
  const taskId = validateText(input.taskId, 'taskId', 128, true)!
  const handoffId = validateText(input.handoffId, 'handoffId', 128, true)!
  return withTeamLock(lockKey(stateRoot, teamId), async () => {
    const team = await readTeam(stateRoot, teamId)
    if (team === undefined) throw new RuntimeControlError(404, 'team not found', undefined, 'team_not_found', { teamId })
    const sup = ensureSupervision(team)
    const now = input.now ?? Date.now()
    const task = team.tasks.find(candidate => candidate.id === taskId)
    if (task === undefined) throw new RuntimeControlError(404, 'task "' + taskId + '" not found', supervisionRevision(team), 'task_not_found', { taskId })
    const stored = (sup.receipts ?? []).find(item => requestId !== undefined && item.requestId === requestId && item.action === input.action)
    if (stored !== undefined) {
      try {
        const prior = JSON.parse(stored.response) as ReassignmentPreparation
        if (prior.handoffId === handoffId && prior.quiescence === 'quiescent' && task.reassigning !== true) return prior
      } catch { /* handled below */ }
    }
    if (task.reassigning !== true || task.handoffId !== handoffId || (task.assignee ?? '') !== input.target) {
      throw new RuntimeControlError(409, 'task ' + taskId + ' changed during reassignment', supervisionRevision(team), 'task_handoff_conflict', { taskId })
    }
    const previous = team.members.find(member => member.id === task.handoffFromMemberId)
    const revision = supervisionRevision(team)
    let quiescence: 'quiescent' | 'error' = input.quiescent ? 'quiescent' : 'error'
    let errorText = input.quiescent ? undefined : (input.error ?? 'previous assignee did not confirm quiescence').slice(0, 500)
    if (input.quiescent) {
      task.reassigning = false
      delete task.handoffFromMemberId
      if (previous !== undefined) {
        delete previous.stopping
        delete previous.lastError
        if (previous.status === 'working') previous.status = 'idle'
      }
      const reason = (input.reason ?? '').trim()
      if (reason !== '') task.output = (input.action === 'revoke_task' ? 'Revoked: ' : 'Reassigned: ') + reason
      task.updatedAt = now
      appendAudit(sup, { id: 'sup-' + now.toString(36) + '-' + randomUUID().slice(0, 8), at: now, action: input.action, actor: normalizeActor(input.actor), revision, teamId, taskId, ...(input.target === '' ? {} : { assignee: input.target }), fields: ['handoffCompleted'], details: { resolved: true } })
    } else {
      if (previous !== undefined) previous.lastError = errorText
      appendAudit(sup, { id: 'sup-' + now.toString(36) + '-' + randomUUID().slice(0, 8), at: now, action: input.action, actor: normalizeActor(input.actor), revision, teamId, taskId, ...(input.target === '' ? {} : { assignee: input.target }), fields: ['handoffPending'], details: { resolved: false } })
    }
    sup.updatedAt = now
    const result: ReassignmentPreparation = {
      ok: true, action: input.action, teamId, revision, changed: true, replayed: false, quiescence, taskId, target: input.target, handoffId,
      captainSessionId: team.captainSessionId, task: structuredClone(task), ...(previous === undefined ? {} : { previousAssignee: previous.name, previousMember: structuredClone(previous) }),
      ...(input.reason === undefined ? {} : { reason: input.reason }), ...(errorText === undefined ? {} : { error: errorText }),
    }
    updateReceiptResponse(team, requestId, input.action, prior => ({ ...prior, quiescence, ...(errorText === undefined ? {} : { error: errorText }), task: structuredClone(task), ...(previous === undefined ? {} : { previousMember: structuredClone(previous) }) }))
    await writeTeam(stateRoot, team)
    return result
  })
}

/** Accept a completed task result, releasing downstream tasks that were waiting on human review. */
export async function acceptSupervisionTask(stateRoot: string, teamId: string, input: ReviewSupervisionTaskInput, options: PauseMemberOptions = {}): Promise<SupervisionActionResult> {
  requireObjectRecord(input)
  const taskId = validateText(input.taskId, 'taskId', 128, true)!
  const note = validateNote(input.note, false)
  const payload = { taskId, ...(note === undefined ? {} : { note }) }
  return runMutation<SupervisionActionResult>(stateRoot, teamId, 'accept_task', { expectedRevision: input.expectedRevision, requestId: input.requestId, actor: options.actor, now: options.now }, payload, ({ team, now, actor }) => {
    const task = team.tasks.find(candidate => candidate.id === taskId)
    if (task === undefined) throw new RuntimeControlError(404, 'task "' + taskId + '" not found', supervisionRevision(team), 'task_not_found', { taskId })
    if (task.status !== 'completed') throw new RuntimeControlError(409, 'task ' + taskId + ' is ' + task.status + '; only a completed result can be accepted', supervisionRevision(team), 'task_not_completed', { status: task.status })
    if (task.verdict !== undefined && task.verdict !== 'pass') throw new RuntimeControlError(409, 'task ' + taskId + ' has quality verdict "' + task.verdict + '"; request rework or repair instead of accepting it', supervisionRevision(team), 'quality_verdict_not_pass', { verdict: task.verdict })
    const hr = task.humanReview
    if (hr?.required === true && hr.state === 'accepted') return { changed: false, taskId, task: structuredClone(task), fields: [], reviewState: 'accepted', wakeMembers: [] } as unknown as Record<string, unknown> & { changed: boolean }
    const nextRevision = supervisionRevision(team) + 1
    const review: TeamHumanReview = { ...(hr ?? { required: true, state: 'pending' }), required: true, state: 'accepted', reviewedAt: now, reviewer: actor, revision: (hr?.revision ?? 0) + 1 }
    delete review.reviewNote
    if (note !== undefined) review.reviewNote = note
    task.humanReview = review
    // Human review metadata carries reviewedAt/editedAt. Keep task.updatedAt as the underlying work item's last transition
    // (completion time, handoff, rework) so reports, stall detection and archived completion times are not distorted.
    const sup = ensureSupervision(team)
    team.supervision!.revision = nextRevision
    // Accepting this result can release any pending dependent whose other dependencies were already satisfied.
    const releasedDependents = new Set(team.tasks.filter(candidate => candidate.dependencies.includes(taskId)).map(candidate => candidate.id))
    const wakeMembers = wakeMembersFor(team, releasedDependents)
    audit(true, sup, { at: now, action: 'accept_task', actor, revision: nextRevision, teamId, taskId, ...(task.assignee === undefined ? {} : { assignee: task.assignee }), fields: ['reviewState'], details: { state: 'accepted', releasedDownstream: wakeMembers.length > 0 } })
    return { changed: true, taskId, task: structuredClone(task), fields: ['reviewState'], reviewState: 'accepted', wakeMembers } as unknown as Record<string, unknown> & { changed: boolean }
  })
}

/**
 * Request rework of a completed result. The prior result is preserved in the
 * bounded humanReview.history before the attempt capability/result are cleared.
 */
export async function requestTaskRework(stateRoot: string, teamId: string, input: ReviewSupervisionTaskInput, options: PauseMemberOptions = {}): Promise<SupervisionActionResult> {
  requireObjectRecord(input)
  const taskId = validateText(input.taskId, 'taskId', 128, true)!
  const note = validateNote(input.note, true)!
  return runMutation<SupervisionActionResult>(stateRoot, teamId, 'request_rework', { expectedRevision: input.expectedRevision, requestId: input.requestId, actor: options.actor, now: options.now }, { taskId, note }, ({ team, now, actor }) => {
    const task = team.tasks.find(candidate => candidate.id === taskId)
    if (task === undefined) throw new RuntimeControlError(404, 'task "' + taskId + '" not found', supervisionRevision(team), 'task_not_found', { taskId })
    if (task.status !== 'completed') throw new RuntimeControlError(409, 'task ' + taskId + ' is ' + task.status + '; only a completed result can be sent back for rework', supervisionRevision(team), 'task_not_completed', { status: task.status })
    const hr = task.humanReview
    const snapshot: TeamHumanResultSnapshot = {
      ...(task.attempt === undefined ? {} : { attempt: task.attempt }), ...(task.attemptId === undefined ? {} : { attemptId: task.attemptId }),
      ...(task.output === undefined ? {} : { output: task.output }), ...(task.verdict === undefined ? {} : { verdict: task.verdict }),
      ...(task.findings === undefined ? {} : { findings: structuredClone(task.findings) }), ...(task.changedPaths === undefined ? {} : { changedPaths: [...task.changedPaths] }),
      ...(task.acceptanceResults === undefined ? {} : { acceptanceResults: structuredClone(task.acceptanceResults) }), ...(task.commandsRun === undefined ? {} : { commandsRun: structuredClone(task.commandsRun) }),
      completedAt: task.updatedAt, archivedAt: now, archivedBy: actor, reason: note,
    }
    const history = [...(hr?.history ?? []), snapshot].slice(-SUPERVISION_MAX_REWORK_HISTORY)
    const priorEdits = hr?.edits === undefined ? undefined : structuredClone(hr.edits)
    const nextReviewRevision = (hr?.revision ?? 0) + 1
    invalidateTaskAttempt(task, task.assignee, false)
    task.updatedAt = now
    task.humanReview = { required: true, state: 'rework_requested', reviewedAt: now, reviewer: actor, reviewNote: note, revision: nextReviewRevision, history, ...(priorEdits === undefined ? {} : { edits: priorEdits }) }
    const sup = ensureSupervision(team)
    const nextRevision = supervisionRevision(team) + 1
    team.supervision!.revision = nextRevision
    const wakeMembers = wakeMembersFor(team, new Set([taskId]))
    audit(true, sup, { at: now, action: 'request_rework', actor, revision: nextRevision, teamId, taskId, ...(task.assignee === undefined ? {} : { assignee: task.assignee }), fields: ['status', 'output', 'reviewState'], details: { state: 'rework_requested', archivedAttempt: task.attempt ?? 0, historyCount: history.length } })
    return { changed: true, taskId, task: structuredClone(task), fields: ['status', 'output', 'reviewState'], reviewState: 'rework_requested', wakeMembers } as unknown as Record<string, unknown> & { changed: boolean }
  })
}

/** Edit a completed result's text. The replaced text is archived with a hash; acceptance must be renewed. */
export async function editSupervisionTaskResult(stateRoot: string, teamId: string, input: ReviewSupervisionTaskInput, options: PauseMemberOptions = {}): Promise<SupervisionActionResult> {
  requireObjectRecord(input)
  const taskId = validateText(input.taskId, 'taskId', 128, true)!
  const output = validateText(input.output, 'output', SUPERVISION_MAX_OUTPUT, true, 'raw')!
  const note = validateNote(input.note, false)
  const payload = { taskId, outputHash: createHash('sha256').update(output).digest('hex'), ...(note === undefined ? {} : { note }) }
  return runMutation<SupervisionActionResult>(stateRoot, teamId, 'edit_task_result', { expectedRevision: input.expectedRevision, requestId: input.requestId, actor: options.actor, now: options.now }, payload, ({ team, now, actor }) => {
    const task = team.tasks.find(candidate => candidate.id === taskId)
    if (task === undefined) throw new RuntimeControlError(404, 'task "' + taskId + '" not found', supervisionRevision(team), 'task_not_found', { taskId })
    if (task.status !== 'completed') throw new RuntimeControlError(409, 'task ' + taskId + ' is ' + task.status + '; only a completed result can be edited', supervisionRevision(team), 'task_not_completed', { status: task.status })
    const hr = task.humanReview
    if (task.output === output && hr?.required === true && hr.state === 'pending') {
      return { changed: false, taskId, task: structuredClone(task), fields: [], reviewState: 'pending', wakeMembers: [] } as unknown as Record<string, unknown> & { changed: boolean }
    }
    const previousOutput = task.output ?? ''
    const previousOutputHash = createHash('sha256').update(previousOutput).digest('hex')
    const edit: TeamHumanResultEdit = { at: now, by: actor, previousOutput, previousOutputHash, ...(task.verdict === undefined ? {} : { previousVerdict: task.verdict }), ...(note === undefined ? {} : { note }) }
    const edits = [...(hr?.edits ?? []), edit].slice(-SUPERVISION_MAX_EDITS)
    const nextReviewRevision = (hr?.revision ?? 0) + 1
    task.output = output
    const review: TeamHumanReview = { ...(hr ?? { required: true, state: 'pending' }), required: true, state: 'pending', revision: nextReviewRevision, editedAt: now, editedBy: actor, edits }
    delete review.reviewedAt
    delete review.reviewer
    delete review.reviewNote
    delete review.lastEditNote
    if (note !== undefined) review.lastEditNote = note
    task.humanReview = review
    // The edit is stamped on humanReview.editedAt; leave the task's work-transition timestamp and completion evidence intact.
    const sup = ensureSupervision(team)
    const nextRevision = supervisionRevision(team) + 1
    team.supervision!.revision = nextRevision
    audit(true, sup, { at: now, action: 'edit_task_result', actor, revision: nextRevision, teamId, taskId, ...(task.assignee === undefined ? {} : { assignee: task.assignee }), fields: ['output', 'reviewState'], details: { state: 'pending', previousOutputHash, editCount: edits.length } })
    return { changed: true, taskId, task: structuredClone(task), fields: ['output', 'reviewState'], reviewState: 'pending', wakeMembers: [] } as unknown as Record<string, unknown> & { changed: boolean }
  })
}

/** Unified dispatch for the captain tool and HTTP adapter. Callers must handle pause and reassign phases via the dedicated runtime wrapper. */
export async function applySupervisionMutation(stateRoot: string, teamId: string, action: Exclude<SupervisionAction, 'pause_member' | 'message_member' | 'reassign_task' | 'revoke_task'>, input: Record<string, unknown>, options: PauseMemberOptions = {}): Promise<SupervisionActionResult> {
  const expectedRevision = normalizeRevision(input.expectedRevision)
  const requestId = input.requestId as string | undefined
  const base = { expectedRevision, ...(requestId === undefined ? {} : { requestId }), ...(typeof input.reason === 'string' ? { reason: input.reason } : {}) }
  switch (action) {
    case 'resume_member': return resumeMember(stateRoot, teamId, { ...base, memberName: input.memberName as string }, options)
    case 'add_task': return addSupervisionTask(stateRoot, teamId, { ...(input as unknown as AddSupervisionTaskInput), ...base }, options)
    case 'edit_task': return editSupervisionTask(stateRoot, teamId, { ...(input as unknown as EditSupervisionTaskInput), ...base }, options)
    case 'delete_task': return deleteSupervisionTask(stateRoot, teamId, { ...(input as unknown as DeleteSupervisionTaskInput), ...base }, options)
    case 'accept_task': return acceptSupervisionTask(stateRoot, teamId, { ...(input as unknown as ReviewSupervisionTaskInput), ...base }, options)
    case 'request_rework': return requestTaskRework(stateRoot, teamId, { ...(input as unknown as ReviewSupervisionTaskInput), ...base }, options)
    case 'edit_task_result': return editSupervisionTaskResult(stateRoot, teamId, { ...(input as unknown as ReviewSupervisionTaskInput), ...base }, options)
    default: throw new RuntimeControlError(400, 'unsupported supervision action', undefined, 'invalid_request')
  }
}
