/**
 * Per-agent control plane: targeted stop/reset, idempotent retry of failed or
 * cancelled work, and one stable control-read snapshot for the console and AI.
 * All durable mutations run under the same per-team lock as the scheduler.
 * @module dsh-agent-teams/agent-controls
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { drainMemberChildren } from './harness-compat.ts'
import { isCurrentMail } from './mailbox.ts'
import { deliverToMember } from './members.ts'
import { reviewAssigneeError } from './quality-gates.ts'
import type { TeamScheduler } from './scheduler.ts'
import {
  CAPTAIN_KEY,
  cancelUnfinishedTask,
  discardMailboxMessages,
  effectiveRuntimeControl,
  invalidateTaskAttempt,
  readMailbox,
  readTeam,
  readUnreadMailbox,
  unsatisfiedDependencies,
  withTeamLock,
  writeTeam,
} from './state.ts'
import {
  RuntimeControlError,
  controlRequestFingerprint,
  lookupControlReceipt,
  normalizeControlRequestId,
  recordControlReceipt,
  removeControlReceipt,
  updateControlReceiptResponse,
} from './control-receipts.ts'
import type {
  TaskStatus,
  TeamMember,
  TeamMessage,
  TeamRuntimeControlStatus,
  TeamState,
  TeamTask,
} from './types.ts'

export interface ControlDisabledReason {
  code: string
  message: string
}

export interface ControlCapability {
  eligible: boolean
  disabledReasons: ControlDisabledReason[]
}

export interface TaskRetryControl extends ControlCapability {
  taskId: string
  subject: string
  status: TaskStatus
  assignee?: string
  attempt: number
  attemptId?: string
  kind?: string
  dependencies: string[]
  unsatisfiedDependencies: string[]
}

export interface MemberRetryControl extends ControlCapability {
  eligibleTaskIds: string[]
}

export interface MemberControlView {
  memberName: string
  memberId: string
  role?: string
  status: 'idle' | 'working' | 'removed'
  stopping: boolean
  liveStatus: 'running' | 'idle' | 'absent'
  currentTaskId?: string
  stop: ControlCapability
  retry: MemberRetryControl
}

export interface MessageControlView {
  id: string
  from: string
  to: string
  content: string
  ts: number
  requestId?: string
  taskId?: string
  attemptId?: string
  deliveryState: MessageDeliveryState
  deliveredAt?: number
  readAt?: number
  discardedAt?: number
  deliveryClaimedAt?: number
}

export type MessageDeliveryState = 'queued' | 'sending' | 'delivered' | 'read' | 'discarded' | 'invalidated'

export interface AgentControlSnapshot {
  ok: true
  teamId: string
  teamName: string
  phase: 'staged' | 'running'
  runtime: {
    status: TeamRuntimeControlStatus
    revision: number
    epoch: number
    halted: boolean
    ownerRestarted: boolean
    pausedAt?: number
    activeMemberNames: string[]
  }
  members: MemberControlView[]
  tasks: TaskRetryControl[]
  messages: MessageControlView[]
  totalMessages: number
  truncatedMessages: boolean
}

export interface ControlRuntimeState {
  status: TeamRuntimeControlStatus
  revision: number
  epoch: number
}

export interface CancelledTaskControl {
  taskId: string
  subject: string
  previousStatus: 'pending' | 'claimed' | 'in_progress'
  previousAttempt: number
  previousAttemptId?: string
}

export interface StopMemberResult {
  ok: true
  teamId: string
  memberName: string
  requestId?: string
  replayed: boolean
  cancelledTasks: CancelledTaskControl[]
  cancelledCount: number
  discardedMessageIds: string[]
  interrupted: boolean
  notified: boolean
  runtime: ControlRuntimeState
}

export interface RetriedTaskSnapshot {
  taskId: string
  subject: string
  previousStatus: TaskStatus
  previousAttempt: number
  previousAttemptId?: string
  status: TaskStatus
  assignee: string
  attempt: number
  attemptId?: string
  started: boolean
}

export interface RetryTaskResult {
  ok: true
  teamId: string
  requestId?: string
  replayed: boolean
  task: RetriedTaskSnapshot
}

export interface SkippedRetryTask {
  taskId: string
  subject: string
  status: TaskStatus
  code: string
  message: string
}

export interface RetryMemberResult {
  ok: true
  teamId: string
  memberName: string
  requestId?: string
  replayed: boolean
  retried: RetriedTaskSnapshot[]
  skipped: SkippedRetryTask[]
  startedCount: number
}

function lockKey(stateRoot: string, teamId: string): string {
  return `team:${stateRoot}:${teamId}`
}

function runtimeSummary(team: TeamState): ControlRuntimeState {
  const control = effectiveRuntimeControl(team)
  return { status: control.status, revision: control.revision, epoch: control.epoch }
}

function reason(code: string, message: string): ControlDisabledReason {
  return { code, message }
}

/** Team-level gate shared by every retry eligibility decision. */
function teamRetryGate(team: TeamState, control = effectiveRuntimeControl(team)): ControlDisabledReason | undefined {
  if (team.phase === 'staged') return reason('team_staged', 'team is still staged; approve it before retrying work')
  if (team.halted === true) return reason('team_halted', 'team is halted; resume it before retrying work')
  if (control.status !== 'running' || control.ownerRestarted === true) {
    return reason('team_not_running', `team runtime is "${control.status}"; resume it before retrying work`)
  }
  return undefined
}

function memberStoppingReason(member: TeamMember): ControlDisabledReason | undefined {
  return member.stopping === true
    ? reason('member_stopping', `member "${member.name}" is stopping or being handed off; wait for that operation to finish`)
    : undefined
}

function taskAssigneeMember(team: TeamState, task: TeamTask): TeamMember | undefined {
  if (task.assignee === undefined || task.assignee === CAPTAIN_KEY) return undefined
  return team.members.find(member => member.name === task.assignee && member.status !== 'removed')
}

/** Reasons a concrete task cannot be retried right now (empty means eligible). */
export function taskRetryDisabledReasons(
  team: TeamState,
  task: TeamTask,
  control = effectiveRuntimeControl(team),
): ControlDisabledReason[] {
  const reasons: ControlDisabledReason[] = []
  const gate = teamRetryGate(team, control)
  if (gate !== undefined) reasons.push(gate)
  if (task.status === 'completed') reasons.push(reason('task_completed', `task "${task.id}" is completed and cannot be retried`))
  else if (task.status === 'claimed' || task.status === 'in_progress') reasons.push(reason('task_running', `task "${task.id}" is still running; stop it or wait for it to finish before retrying`))
  else if (task.status === 'pending') reasons.push(reason('task_pending', `task "${task.id}" is already pending and waiting to run`))
  if (task.reassigning === true) reasons.push(reason('task_reassigning', `task "${task.id}" is being reassigned`))
  if (task.assignee === undefined) {
    reasons.push(reason('assignee_missing', `task "${task.id}" has no member assignee to retry`))
  } else if (task.assignee === CAPTAIN_KEY) {
    reasons.push(reason('captain_assignee', `task "${task.id}" is assigned to the captain and cannot be retried as member work`))
  } else {
    const member = taskAssigneeMember(team, task)
    if (member === undefined) reasons.push(reason('assignee_unavailable', `assignee "${task.assignee}" for task "${task.id}" is not an active member`))
    else {
      const stopping = memberStoppingReason(member)
      if (stopping !== undefined) reasons.push(stopping)
    }
  }
  if (task.status === 'failed' || task.status === 'cancelled') {
    const unsatisfied = unsatisfiedDependencies(team.tasks, task.dependencies)
    if (unsatisfied.length > 0) reasons.push(reason('dependencies_unsatisfied', `task "${task.id}" still waits on unfinished dependencies: ${unsatisfied.join(', ')}`))
    if (typeof task.assignee === 'string' && task.kind === 'review') {
      const independence = reviewAssigneeError(team.tasks, task.reviewedTaskId, task.assignee)
      if (independence !== undefined) reasons.push(reason('quality_contract_violation', `task "${task.id}" cannot run under the review contract: ${independence}`))
    }
  }
  return reasons
}

function stopDisabledReasons(team: TeamState, member: TeamMember, liveStatus: 'running' | 'idle' | 'absent'): ControlDisabledReason[] {
  if (member.status === 'removed') return [reason('member_removed', `member "${member.name}" has been removed`)]
  const reasons: ControlDisabledReason[] = []
  if (team.phase === 'staged') reasons.push(reason('team_staged', 'team is still staged; discard or edit the draft instead'))
  if (team.halted === true) reasons.push(reason('team_halted', 'team is already halted'))
  const hasWork = team.tasks.some(task => task.assignee === member.name && !['completed', 'failed', 'cancelled'].includes(task.status))
  if (!hasWork && liveStatus !== 'running' && member.stopping !== true) {
    reasons.push(reason('no_unfinished_work', `member "${member.name}" has no unfinished work to stop`))
  }
  return reasons
}

/** Compute member-level retry capability from the same per-task rules. */
export function memberRetryDisabledReasons(
  team: TeamState,
  member: TeamMember,
  control = effectiveRuntimeControl(team),
): ControlDisabledReason[] {
  const reasons: ControlDisabledReason[] = []
  const gate = teamRetryGate(team, control)
  if (gate !== undefined) reasons.push(gate)
  if (member.status === 'removed') reasons.push(reason('member_removed', `member "${member.name}" has been removed`))
  const stopping = memberStoppingReason(member)
  if (stopping !== undefined) reasons.push(stopping)
  const eligibleTaskIds = team.tasks
    .filter(task => task.assignee === member.name && taskRetryDisabledReasons(team, task, control).length === 0)
    .map(task => task.id)
  if (eligibleTaskIds.length === 0) reasons.push(reason('no_retryable_tasks', `member "${member.name}" has no eligible failed or cancelled task`))
  return reasons
}

function messageDeliveryState(team: TeamState, message: TeamMessage): MessageDeliveryState {
  if (message.discardedAt !== undefined) return 'discarded'
  if (message.readAt !== undefined) return 'read'
  const scoped = message.attemptId !== undefined || message.sourceAttemptId !== undefined
  if (scoped && !isCurrentMail(team, message)) return 'invalidated'
  if (message.deliveredAt !== undefined) return 'delivered'
  if (message.deliveryClaimedAt !== undefined) return 'sending'
  return 'queued'
}

export interface AgentControlSnapshotInput {
  readonly ctx?: Context
  readonly stateRoot: string
  readonly teamId: string
  /** Maximum recent messages returned; default 100. */
  readonly messageLimit?: number
}

/**
 * Build the stable per-agent control snapshot. Pure read: eligibility is
 * derived from the same helpers stop/retry enforce, never from UI guesses.
 */
export async function buildAgentControlSnapshot(input: AgentControlSnapshotInput): Promise<AgentControlSnapshot> {
  const team = await readTeam(input.stateRoot, input.teamId)
  if (team === undefined) throw new RuntimeControlError(404, `team "${input.teamId}" not found`, undefined, 'team_not_found')
  const control = effectiveRuntimeControl(team)
  const liveStatus = (member: TeamMember): 'running' | 'idle' | 'absent' => {
    if (member.id === '') return 'absent'
    const live = input.ctx?.agents.get(member.id as SessionId)
    if (live === undefined) return 'absent'
    return live.status === 'running' ? 'running' : 'idle'
  }
  const members: MemberControlView[] = team.members.map(member => {
    const live = liveStatus(member)
    const stopReasons = stopDisabledReasons(team, member, live)
    const retryReasons = memberRetryDisabledReasons(team, member, control)
    const eligibleTaskIds = team.tasks
      .filter(task => task.assignee === member.name && taskRetryDisabledReasons(team, task, control).length === 0)
      .map(task => task.id)
    const current = team.tasks.find(task => task.assignee === member.name && (task.status === 'claimed' || task.status === 'in_progress'))
    return {
      memberName: member.name,
      memberId: member.id,
      ...member.role === undefined ? {} : { role: member.role },
      status: member.status,
      stopping: member.stopping === true,
      liveStatus: live,
      ...current === undefined ? {} : { currentTaskId: current.id },
      stop: { eligible: stopReasons.length === 0, disabledReasons: stopReasons },
      retry: { eligible: retryReasons.length === 0, disabledReasons: retryReasons, eligibleTaskIds },
    }
  })
  const tasks: TaskRetryControl[] = team.tasks.map(task => {
    const reasons = taskRetryDisabledReasons(team, task, control)
    return {
      taskId: task.id,
      subject: task.subject,
      status: task.status,
      ...task.assignee === undefined ? {} : { assignee: task.assignee },
      attempt: task.attempt ?? 0,
      ...task.attemptId === undefined ? {} : { attemptId: task.attemptId },
      ...task.kind === undefined ? {} : { kind: task.kind },
      dependencies: [...task.dependencies],
      unsatisfiedDependencies: unsatisfiedDependencies(team.tasks, task.dependencies),
      eligible: reasons.length === 0,
      disabledReasons: reasons,
    }
  })
  const recipients: string[] = [CAPTAIN_KEY]
  for (const member of team.members) {
    if (member.status !== 'removed' && !recipients.includes(member.name)) recipients.push(member.name)
  }
  const all: TeamMessage[] = []
  for (const recipient of recipients) {
    try {
      const messages = await readMailbox(input.stateRoot, team.id, recipient)
      all.push(...messages)
    } catch {
      // A malformed mailbox must not hide every other control surface.
    }
  }
  all.sort((left, right) => left.ts - right.ts || left.id.localeCompare(right.id))
  const limit = Math.max(1, Math.min(500, input.messageLimit ?? 100))
  const selected = all.slice(-limit)
  const messages: MessageControlView[] = selected.map(message => ({
    id: message.id,
    from: message.from,
    to: message.to,
    content: message.content,
    ts: message.ts,
    ...message.requestId === undefined ? {} : { requestId: message.requestId },
    ...message.taskId === undefined ? {} : { taskId: message.taskId },
    ...message.attemptId === undefined ? {} : { attemptId: message.attemptId },
    deliveryState: messageDeliveryState(team, message),
    ...message.deliveredAt === undefined ? {} : { deliveredAt: message.deliveredAt },
    ...message.readAt === undefined ? {} : { readAt: message.readAt },
    ...message.discardedAt === undefined ? {} : { discardedAt: message.discardedAt },
    ...message.deliveryClaimedAt === undefined ? {} : { deliveryClaimedAt: message.deliveryClaimedAt },
  }))
  return {
    ok: true,
    teamId: team.id,
    teamName: team.name,
    phase: team.phase === 'staged' ? 'staged' : 'running',
    runtime: {
      status: control.status,
      revision: control.revision,
      epoch: control.epoch,
      halted: team.halted === true,
      ownerRestarted: control.ownerRestarted === true,
      ...control.pausedAt === undefined ? {} : { pausedAt: control.pausedAt },
      activeMemberNames: control.status === 'partial' ? [...control.activeMemberNames ?? []] : [],
    },
    members,
    tasks,
    messages,
    totalMessages: all.length,
    truncatedMessages: all.length > messages.length,
  }
}

async function waitForIdleBounded(agent: Agent, timeoutMs = 5_000): Promise<void> {
  if (typeof agent.whenIdle !== 'function' || agent.status === 'idle') return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      agent.whenIdle(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export interface StopMemberInput {
  readonly ctx: Context
  readonly stateRoot: string
  readonly teamId: string
  readonly memberName: string
  /** Optional human reason, included in the revoked tasks' output. */
  readonly reason?: string
  readonly requestId?: string
  readonly captain?: Agent
  readonly attachCaptain?: (team: TeamState) => Promise<Agent | undefined>
  readonly signal?: AbortSignal
}

/**
 * Stop one chosen member's unfinished work: cancel its pending/claimed/in_progress
 * tasks, revoke their attempt ids, discard unread guidance, fence new dispatch via
 * stopping, interrupt a live turn, then leave the member idle and retryable.
 */
export async function stopTeamMember(input: StopMemberInput): Promise<StopMemberResult> {
  const memberName = input.memberName.trim()
  if (memberName === '' || memberName === CAPTAIN_KEY) {
    throw new RuntimeControlError(400, 'memberName must name a team member (not the captain)', undefined, 'invalid_member')
  }
  const requestId = normalizeControlRequestId(input.requestId)
  const reasonText = input.reason?.trim() || undefined
  const action = 'stop_member' as const
  const fingerprint = controlRequestFingerprint(action, { memberName, reason: reasonText ?? '' })
  const { ctx, stateRoot, teamId } = input
  let memberId = ''
  let captainSessionId = ''

  const prepared = await withTeamLock(lockKey(stateRoot, teamId), async () => {
    const fresh = await readTeam(stateRoot, teamId)
    if (fresh === undefined) throw new RuntimeControlError(404, `team "${teamId}" not found`, undefined, 'team_not_found')
    const replay = lookupControlReceipt(fresh, requestId, action, fingerprint)
    if (replay.kind === 'replay') return { replay: true as const, response: replay.response as StopMemberResult }
    if (fresh.phase === 'staged') throw new RuntimeControlError(409, 'team is still staged; discard or edit the draft instead', fresh.runtimeControl?.revision, 'team_staged')
    if (fresh.halted === true) throw new RuntimeControlError(409, 'team is already halted', fresh.runtimeControl?.revision, 'team_halted')
    const member = fresh.members.find(candidate => candidate.name === memberName && candidate.status !== 'removed')
    if (member === undefined) throw new RuntimeControlError(404, `active member "${memberName}" not found`, undefined, 'member_not_found')
    const control = effectiveRuntimeControl(fresh)
    if (control.revision !== fresh.runtimeControl?.revision && fresh.runtimeControl?.ownerId !== undefined) {
      // Stale process ownership is a read-time pause; stopping is still safe.
    }
    const open = fresh.tasks.filter(task => task.assignee === member.name
      && (task.status === 'pending' || task.status === 'claimed' || task.status === 'in_progress'))
    const cancelledTasks: CancelledTaskControl[] = []
    const now = Date.now()
    for (const task of open) {
      const previousStatus = task.status as 'pending' | 'claimed' | 'in_progress'
      cancelledTasks.push({
        taskId: task.id,
        subject: task.subject,
        previousStatus,
        previousAttempt: task.attempt ?? 0,
        ...task.attemptId === undefined ? {} : { previousAttemptId: task.attemptId },
      })
      cancelUnfinishedTask(task, reasonText ?? `Stopped for member "${member.name}" from the user control.`)
      delete task.retryAfter
    }
    const unread = await readUnreadMailbox(stateRoot, fresh.id, member.name)
    const discardedMessageIds = unread.map(message => message.id)
    if (discardedMessageIds.length > 0) await discardMailboxMessages(stateRoot, fresh.id, member.name, discardedMessageIds)
    member.stopping = true
    member.status = 'idle'
    // Revoke selective admission for this member while preserving other
    // selectively active teammates and the paused control state.
    const stored = fresh.runtimeControl
    if (stored !== undefined && stored.status === 'partial') {
      const active = stored.activeMemberNames ?? []
      const nextActive = active.filter(name => name !== member.name)
      const started = stored.resume?.startedMemberNames ?? []
      const nextStarted = started.filter(name => name !== member.name)
      if (nextActive.length !== active.length || nextStarted.length !== started.length) {
        fresh.runtimeControl = {
          ...stored,
          revision: stored.revision + 1,
          updatedAt: now,
          ...(nextActive.length === 0 ? {} : { activeMemberNames: nextActive }),
          ...(stored.resume === undefined ? {} : { resume: { ...stored.resume, startedMemberNames: nextStarted } }),
          ...(nextActive.length === 0 && stored.activeMemberNames !== undefined ? { activeMemberNames: [] } : {}),
        }
      }
    }
    memberId = member.id
    captainSessionId = fresh.captainSessionId
    const result: StopMemberResult = {
      ok: true,
      teamId: fresh.id,
      memberName: member.name,
      ...requestId === undefined ? {} : { requestId },
      replayed: false,
      cancelledTasks,
      cancelledCount: cancelledTasks.length,
      discardedMessageIds,
      interrupted: false,
      notified: false,
      runtime: runtimeSummary(fresh),
    }
    recordControlReceipt(fresh, action, requestId, fingerprint, result)
    await writeTeam(stateRoot, fresh)
    return { replay: false as const, result, team: structuredClone(fresh), memberId: member.id, captainSessionId: fresh.captainSessionId }
  })
  if (prepared.replay) return { ...prepared.response, replayed: true }

  let interrupted = false
  let notified = false
  try {
    let anchor = input.captain ?? ctx.agents.get(captainSessionId as SessionId)
    if (anchor === undefined && input.attachCaptain !== undefined) anchor = await input.attachCaptain(prepared.team)
    const live = memberId === '' ? undefined : ctx.agents.get(memberId as SessionId)
    if (live !== undefined) {
      const wasRunning = live.status === 'running'
      if (anchor !== undefined) {
        if (wasRunning) live.cancel({ kind: 'user' }, { keepInbox: true })
        await drainMemberChildren(ctx.subagents, anchor, [memberId as SessionId])
        const notice = `[AgentTeams control] The user stopped your unfinished work in team "${teamId}". Cancelled tasks: ${prepared.result.cancelledTasks.length === 0 ? 'none' : prepared.result.cancelledTasks.map(task => task.taskId).join(', ')}. Do not continue cancelled tasks; wait for a new assignment.`
        notified = await deliverToMember(ctx, anchor, memberId, notice, input.signal ?? new AbortController().signal, 'queue')
      } else {
        if (wasRunning) live.cancel({ kind: 'user' }, { keepInbox: true })
        await waitForIdleBounded(live)
      }
      interrupted = wasRunning
    }
  } catch (error: unknown) {
    await withTeamLock(lockKey(stateRoot, teamId), async () => {
      try {
        const fresh = await readTeam(stateRoot, teamId)
        if (fresh !== undefined) {
          removeControlReceipt(fresh, requestId)
          await writeTeam(stateRoot, fresh)
        }
      } catch {
        // Best effort: the provisional receipt is replayed only if cleanup itself fails.
      }
    })
    throw new RuntimeControlError(
      409,
      `unfinished work was revoked, but the member turn could not be interrupted: ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      'interrupt_failed',
      { teamId, memberName, cancelledTasks: prepared.result.cancelledTasks },
    )
  }

  const finalResult = await withTeamLock(lockKey(stateRoot, teamId), async () => {
    const fresh = await readTeam(stateRoot, teamId)
    if (fresh === undefined) throw new RuntimeControlError(404, `team "${teamId}" not found`, undefined, 'team_not_found')
    const member = fresh.members.find(candidate => candidate.name === memberName && candidate.status !== 'removed')
    if (member !== undefined) {
      delete member.stopping
      member.status = 'idle'
    }
    const result: StopMemberResult = {
      ...prepared.result,
      interrupted,
      notified,
      runtime: runtimeSummary(fresh),
      replayed: false,
    }
    updateControlReceiptResponse(fresh, requestId, result)
    await writeTeam(stateRoot, fresh)
    return result
  })
  return finalResult
}

interface RetryMutationResult {
  taskId: string
  memberName: string
  previousStatus: TaskStatus
  previousAttempt: number
  previousAttemptId?: string
}

interface RetryPreparation {
  readonly replayed?: never
  readonly team: TeamState
  readonly results: RetryMutationResult[]
  readonly skipped: SkippedRetryTask[]
  readonly initial: RetriedTaskSnapshot[]
  readonly memberNames: string[]
  readonly captainSessionId: string
}

function skippedFromTask(task: TeamTask, reasons: readonly ControlDisabledReason[]): SkippedRetryTask {
  const first = reasons[0]
  const all = reasons.map(item => item.code).join(', ')
  return {
    taskId: task.id,
    subject: task.subject,
    status: task.status,
    code: first?.code ?? 'not_retryable',
    message: reasons.map(item => item.message).join('; '),
    ...all === '' ? {} : {},
  }
}

function resetTaskForRetry(task: TeamTask, memberName: string): RetryMutationResult {
  const previousStatus = task.status
  const previousAttempt = task.attempt ?? 0
  const previousAttemptId = task.attemptId
  invalidateTaskAttempt(task, memberName, false)
  // A fresh execution owns all attempt artifacts; nothing from the failed or
  // stopped try may satisfy a verdict, finding, or retry budget check.
  delete task.retryCount
  delete task.retryReason
  delete task.retryCode
  delete task.retryAfter
  delete task.handoffFromMemberId
  delete task.handoffProgress
  delete task.reviewedAttempt
  return {
    taskId: task.id,
    memberName,
    previousStatus,
    previousAttempt,
    ...previousAttemptId === undefined ? {} : { previousAttemptId },
  }
}

function pendingSnapshot(team: TeamState, item: RetryMutationResult): RetriedTaskSnapshot {
  const task = team.tasks.find(candidate => candidate.id === item.taskId)
  return {
    taskId: item.taskId,
    subject: task?.subject ?? '',
    previousStatus: item.previousStatus,
    previousAttempt: item.previousAttempt,
    ...item.previousAttemptId === undefined ? {} : { previousAttemptId: item.previousAttemptId },
    status: task?.status ?? 'pending',
    assignee: item.memberName,
    attempt: task?.attempt ?? item.previousAttempt,
    ...task?.attemptId === undefined ? {} : { attemptId: task.attemptId },
    started: false,
  }
}

async function prepareRetry(input: {
  readonly stateRoot: string
  readonly teamId: string
  readonly action: 'retry_task' | 'retry_member'
  readonly requestId: string | undefined
  readonly fingerprint: string
  readonly memberName?: string
  readonly taskId?: string
}): Promise<{ readonly replay: true; readonly response: RetryTaskResult | RetryMemberResult } | ({ readonly replay: false } & RetryPreparation)> {
  const { stateRoot, teamId, action, requestId, fingerprint } = input
  return withTeamLock(lockKey(stateRoot, teamId), async () => {
    const fresh = await readTeam(stateRoot, teamId)
    if (fresh === undefined) throw new RuntimeControlError(404, `team "${teamId}" not found`, undefined, 'team_not_found')
    const replay = lookupControlReceipt(fresh, requestId, action, fingerprint)
    if (replay.kind === 'replay') return { replay: true as const, response: replay.response as RetryTaskResult | RetryMemberResult }
    const control = effectiveRuntimeControl(fresh)
    const gate = teamRetryGate(fresh, control)
    if (gate !== undefined) {
      const code = gate.code === 'team_staged' ? 'team_staged' : gate.code === 'team_halted' ? 'team_halted' : 'team_not_running'
      throw new RuntimeControlError(409, gate.message, control.revision, code, { teamId, runtimeStatus: control.status, ownerRestarted: control.ownerRestarted === true })
    }

    const eligible: RetryMutationResult[] = []
    const skipped: SkippedRetryTask[] = []
    const memberNames = new Set<string>()
    if (action === 'retry_task') {
      const task = fresh.tasks.find(candidate => candidate.id === input.taskId)
      if (task === undefined) throw new RuntimeControlError(404, `task "${input.taskId}" not found`, control.revision, 'task_not_found')
      const reasons = taskRetryDisabledReasons(fresh, task, control)
      if (reasons.length > 0) {
        const first = reasons[0]
        throw new RuntimeControlError(409, reasons.map(item => item.message).join('; '), control.revision, first?.code ?? 'task_not_retryable', {
          teamId, taskId: task.id, status: task.status, assignee: task.assignee ?? null, disabledReasons: reasons,
        })
      }
      eligible.push(resetTaskForRetry(task, task.assignee as string))
      memberNames.add(task.assignee as string)
    } else {
      const memberName = input.memberName as string
      const member = fresh.members.find(candidate => candidate.name === memberName && candidate.status !== 'removed')
      if (member === undefined) throw new RuntimeControlError(404, `active member "${memberName}" not found`, control.revision, 'member_not_found')
      const stopping = memberStoppingReason(member)
      if (stopping !== undefined) {
        throw new RuntimeControlError(409, stopping.message, control.revision, stopping.code, {
          teamId, memberName, disabledReasons: [stopping],
        })
      }
      const assigned = fresh.tasks.filter(task => task.assignee === member.name)
      for (const task of assigned) {
        const reasons = taskRetryDisabledReasons(fresh, task, control)
        if (reasons.length === 0) {
          eligible.push(resetTaskForRetry(task, member.name))
          memberNames.add(member.name)
        } else skipped.push(skippedFromTask(task, reasons))
      }
      if (eligible.length === 0) {
        throw new RuntimeControlError(409, `member "${member.name}" has no eligible failed or cancelled task`, control.revision, 'no_retryable_tasks', {
          teamId, memberName: member.name, skipped,
        })
      }
    }
    const initial = eligible.map(item => pendingSnapshot(fresh, item))
    let response: RetryTaskResult | RetryMemberResult
    if (action === 'retry_task') {
      const first = initial[0] as RetriedTaskSnapshot
      response = { ok: true, teamId: fresh.id, ...requestId === undefined ? {} : { requestId }, replayed: false, task: first }
    } else {
      response = {
        ok: true,
        teamId: fresh.id,
        memberName: input.memberName as string,
        ...requestId === undefined ? {} : { requestId },
        replayed: false,
        retried: initial,
        skipped,
        startedCount: 0,
      }
    }
    recordControlReceipt(fresh, action, requestId, fingerprint, response)
    await writeTeam(stateRoot, fresh)
    return {
      replay: false as const,
      team: structuredClone(fresh),
      results: eligible,
      skipped,
      initial,
      memberNames: [...memberNames],
      captainSessionId: fresh.captainSessionId,
    }
  })
}

async function finishRetry(input: {
  readonly ctx: Context
  readonly stateRoot: string
  readonly workspace: string
  readonly teamId: string
  readonly action: 'retry_task' | 'retry_member'
  readonly requestId: string | undefined
  readonly team: TeamState
  readonly captainSessionId: string
  readonly memberNames: string[]
  readonly results: RetryMutationResult[]
  readonly skipped: SkippedRetryTask[]
  readonly captain?: Agent
  readonly attachCaptain?: (team: TeamState) => Promise<Agent | undefined>
  readonly signal?: AbortSignal
  readonly scheduler?: TeamScheduler
}): Promise<{ snapshots: RetriedTaskSnapshot[]; startedCount: number; kickedMembers: string[] }> {
  const { ctx, stateRoot, teamId, scheduler } = input
  let anchor = input.captain ?? ctx.agents.get(input.captainSessionId as SessionId)
  if (anchor === undefined && input.attachCaptain !== undefined) anchor = await input.attachCaptain(input.team)
  const kickedMembers: string[] = []
  if (scheduler !== undefined && anchor !== undefined) {
    for (const memberName of input.memberNames) {
      input.signal?.throwIfAborted()
      await scheduler.kickMember(input.workspace, teamId, memberName, anchor)
      kickedMembers.push(memberName)
    }
  }
  const fresh = await readTeam(stateRoot, teamId)
  const snapshots = input.results.map(item => {
    const task = fresh?.tasks.find(candidate => candidate.id === item.taskId)
    const started = task !== undefined && (task.status === 'claimed' || task.status === 'in_progress')
      && task.attemptId !== undefined && task.attemptId !== item.previousAttemptId
    return {
      taskId: item.taskId,
      subject: task?.subject ?? '',
      previousStatus: item.previousStatus,
      previousAttempt: item.previousAttempt,
      ...item.previousAttemptId === undefined ? {} : { previousAttemptId: item.previousAttemptId },
      status: task?.status ?? 'pending',
      assignee: item.memberName,
      attempt: task?.attempt ?? item.previousAttempt,
      ...task?.attemptId === undefined ? {} : { attemptId: task.attemptId },
      started,
    }
  })
  const startedCount = snapshots.filter(item => item.started).length
  let response: RetryTaskResult | RetryMemberResult
  if (input.action === 'retry_task') {
    response = { ok: true, teamId, ...input.requestId === undefined ? {} : { requestId: input.requestId }, replayed: false, task: snapshots[0] as RetriedTaskSnapshot }
  } else {
    response = {
      ok: true, teamId, memberName: input.memberNames[0] as string, ...input.requestId === undefined ? {} : { requestId: input.requestId }, replayed: false,
      retried: snapshots, skipped: input.skipped, startedCount,
    }
  }
  await withTeamLock(lockKey(stateRoot, teamId), async () => {
    const latest = await readTeam(stateRoot, teamId)
    if (latest === undefined) return
    if (updateControlReceiptResponse(latest, input.requestId, response)) await writeTeam(stateRoot, latest)
  })
  return { snapshots, startedCount, kickedMembers }
}

export interface RetryTaskInput {
  readonly ctx: Context
  readonly scheduler?: TeamScheduler
  readonly stateRoot: string
  readonly workspace: string
  readonly teamId: string
  readonly taskId: string
  readonly reason?: string
  readonly requestId?: string
  readonly captain?: Agent
  readonly attachCaptain?: (team: TeamState) => Promise<Agent | undefined>
  readonly signal?: AbortSignal
}

/** Reset one eligible failed/cancelled task and kick its member for a fresh attempt. */
export async function retryTeamTask(input: RetryTaskInput): Promise<RetryTaskResult> {
  const taskId = input.taskId.trim()
  if (taskId === '') throw new RuntimeControlError(400, 'taskId is required', undefined, 'invalid_task')
  const requestId = normalizeControlRequestId(input.requestId)
  const reasonText = input.reason?.trim() || undefined
  const action = 'retry_task' as const
  const fingerprint = controlRequestFingerprint(action, { taskId, reason: reasonText ?? '' })
  const prepared = await prepareRetry({
    stateRoot: input.stateRoot, teamId: input.teamId, action, requestId, fingerprint, taskId,
  })
  if (prepared.replay) return { ...prepared.response, replayed: true } as RetryTaskResult
  const memberName = prepared.results[0]?.memberName as string
  const finished = await finishRetry({
    ctx: input.ctx, stateRoot: input.stateRoot, workspace: input.workspace, teamId: input.teamId, action, requestId,
    team: prepared.team, captainSessionId: prepared.captainSessionId, memberNames: [memberName], results: prepared.results,
    skipped: prepared.skipped, captain: input.captain, attachCaptain: input.attachCaptain, signal: input.signal, scheduler: input.scheduler,
  })
  return { ok: true, teamId: input.teamId, ...requestId === undefined ? {} : { requestId }, replayed: false, task: finished.snapshots[0] as RetriedTaskSnapshot }
}

export interface RetryMemberInput {
  readonly ctx: Context
  readonly scheduler?: TeamScheduler
  readonly stateRoot: string
  readonly workspace: string
  readonly teamId: string
  readonly memberName: string
  readonly reason?: string
  readonly requestId?: string
  readonly captain?: Agent
  readonly attachCaptain?: (team: TeamState) => Promise<Agent | undefined>
  readonly signal?: AbortSignal
}

/** Reset every currently eligible failed/cancelled task of one member, then kick once. */
export async function retryTeamMember(input: RetryMemberInput): Promise<RetryMemberResult> {
  const memberName = input.memberName.trim()
  if (memberName === '' || memberName === CAPTAIN_KEY) {
    throw new RuntimeControlError(400, 'memberName must name a team member (not the captain)', undefined, 'invalid_member')
  }
  const requestId = normalizeControlRequestId(input.requestId)
  const reasonText = input.reason?.trim() || undefined
  const action = 'retry_member' as const
  const fingerprint = controlRequestFingerprint(action, { memberName, reason: reasonText ?? '' })
  const prepared = await prepareRetry({
    stateRoot: input.stateRoot, teamId: input.teamId, action, requestId, fingerprint, memberName,
  })
  if (prepared.replay) return { ...prepared.response, replayed: true } as RetryMemberResult
  const finished = await finishRetry({
    ctx: input.ctx, stateRoot: input.stateRoot, workspace: input.workspace, teamId: input.teamId, action, requestId,
    team: prepared.team, captainSessionId: prepared.captainSessionId, memberNames: prepared.memberNames.length === 0 ? [memberName] : prepared.memberNames,
    results: prepared.results, skipped: prepared.skipped, captain: input.captain, attachCaptain: input.attachCaptain, signal: input.signal, scheduler: input.scheduler,
  })
  return {
    ok: true, teamId: input.teamId, memberName, ...requestId === undefined ? {} : { requestId }, replayed: false,
    retried: finished.snapshots, skipped: prepared.skipped, startedCount: finished.startedCount,
  }
}
