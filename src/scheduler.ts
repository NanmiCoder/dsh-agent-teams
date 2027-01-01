/**
 * Event-driven shared task scheduler.
 *
 * Claude Code teammates keep polling the shared task list after a turn. DSH
 * continuable agents instead expose explicit idle/running edges, so this
 * scheduler closes the same loop without keeping a polling turn alive: every
 * idle edge and every task-graph mutation attempts one atomic claim and wakes
 * the selected durable member. A resident member that becomes idle while it
 * still owns an open attempt is parked: only an explicit captain reassignment
 * may rotate that capability. Automatic fresh attempts are limited to cold
 * recovery of an unobserved durable owner and configured backoff retries of
 * terminal transient member failures on the same task and member.
 * @module dsh-agent-teams/scheduler
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { join } from 'node:path'
import { deliverToMember, steerCaptainReport } from './members.ts'
import { nearestLiveLead } from './lineage.ts'
import { appendTeamEvent, captainSessionOf } from './events.ts'
import { isCurrentMail, mailboxPrompt } from './mailbox.ts'
import { canonicalTeamWorkspace } from './workspace-identity.ts'
import {
  appendMailbox,
  createMessage,
  readMailbox,
  markMailboxDelivered,
  discardMailboxMessages,
  beginTaskAttempt,
  CAPTAIN_KEY,
  claimMailboxDelivery,
  findTeamByParticipant,
  invalidateTaskAttempt,
  isTeamSuspended,
  readTeam,
  readPendingMailbox,
  releaseMailboxDelivery,
  reviewAssigneeError,
  unsatisfiedDependencies,
  withTeamLock,
  writeTeam,
} from './state.ts'
import { isMemberSupervisionPaused } from './human-supervision.ts'
import { contractStaleness, isVerdictKind, taskKindOf, verdictScopePatterns } from './quality-gates.ts'
import { digestWorkspacePaths, snapshotWorkspacePaths } from './artifacts.ts'
import type { TeamMember, TeamMessage, TeamState, TeamTask } from './types.ts'
import { activeTaskCount, resolveMaxConcurrentTasks } from './reliability.ts'

/** Per-dependency output cap in the assignment prompt. */
export const DEPENDENCY_OUTPUT_MAX_CHARS = 2_000
/** Combined dependency-output budget in the assignment prompt. */
export const DEPENDENCY_OUTPUTS_TOTAL_MAX_CHARS = 12_000

export interface SchedulerConfig {
  readonly stateDir: string
  readonly executionPrompt?: string
  readonly dispatch?: (captain: Agent, teamId: string, memberName: string, text: string, signal: AbortSignal, mode: 'queue' | 'steer', attemptId?: string) => Promise<boolean>
  /** Running-task cap; 0 keeps legacy unlimited behavior. */
  readonly maxConcurrentTasks?: number
  /** Observe genuine host running/idle transitions of a team member (used for budget heartbeats/progress/settlement, never synthesized). */
  readonly onMemberStatus?: (input: { workspace: string; teamId: string; memberId: string; status: 'running' | 'idle' }) => Promise<void> | void
}

export interface TeamScheduler {
  /** Try to give every genuinely idle/ready member one unit of ready work. */
  kickTeam(workspace: string, teamId: string, captain?: Agent): Promise<void>
  /** Try to flush fallback mail or give one member one ready task. */
  kickMember(workspace: string, teamId: string, memberName: string, captain?: Agent): Promise<void>
  /** Clear a parked open-attempt marker so an explicit resume can wake the member. */
  clearParkedAttempt(memberId: string): void
  /** Mark an already-resumed open attempt as owned so a post-resume kick never rotates its attemptId. */
  parkAttempt?(memberId: string, attemptId: string): void
}

/** One completed recursive dependency shown to the assignee. */
export interface DependencyOutput {
  readonly id: string
  readonly subject: string
  readonly profileSeedId?: string
  readonly output?: string
}

export interface DispatchTicket {
  readonly taskId: string
  readonly memberName: string
  readonly memberId: string
  readonly attempt: number
  readonly attemptId: string
  readonly previousAssignee?: string
  /** True when this ticket rotates an unobserved durable open attempt. */
  readonly recoveredOwned: boolean
  /** Original task generation, used to restore a failed automatic recovery. */
  readonly previousStatus?: 'claimed' | 'in_progress'
  readonly previousAttempt?: number
  readonly previousAttemptId?: string
  readonly previousResult?: Pick<TeamTask, 'output' | 'verdict' | 'findings' | 'changedPaths' | 'acceptanceResults' | 'commandsRun'>
  readonly handoffProgress?: TeamTask['handoffProgress']
  /** Automatic retry generation that produced this fresh attempt. */
  readonly retryCount?: number
  readonly retryCode?: string
  readonly retryReason?: string
  readonly subject: string
  readonly description?: string
  readonly teamDescription?: string
  readonly profileProtocol?: string
  readonly profileSeedId?: string
  readonly dependencyOutputs: readonly DependencyOutput[]
  readonly executionPrompt?: string
  readonly kind?: string
  readonly round?: number
  readonly objective?: string
  readonly inScope?: readonly string[]
  readonly outOfScope?: readonly string[]
  readonly acceptance?: readonly string[]
  readonly verify?: readonly string[]
  readonly reviewedTaskId?: string
  readonly findingSourceTaskIds?: readonly string[]
}

function taskProfileSeedId(task: TeamTask): string | undefined {
  const seed = task.profileSeedId?.trim()
  return seed === undefined || seed === '' ? undefined : seed
}

function teamProfileProtocol(team: TeamState): string | undefined {
  return team.profile?.protocol
}

/**
 * Recursively collect `status=completed` ancestors of `taskId` in topological
 * order (dependencies before dependents). Cycles stop that branch only.
 */
export function collectCompletedDependencyOutputs(
  tasks: readonly TeamTask[],
  taskId: string,
  warn?: (message: string) => void,
): DependencyOutput[] {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const ordered: TeamTask[] = []

  const walk = (id: string): void => {
    if (visiting.has(id)) {
      warn?.(`agent-teams: dependency cycle involving "${id}" while collecting outputs; stopping this branch`)
      return
    }
    if (visited.has(id)) return
    visiting.add(id)
    const task = byId.get(id)
    if (task !== undefined) {
      for (const dependency of task.dependencies) walk(dependency)
      if (id !== taskId) ordered.push(task)
    }
    visiting.delete(id)
    visited.add(id)
  }

  walk(taskId)
  return ordered
    .filter(task => task.status === 'completed')
    .map((task) => {
      const profileSeedId = taskProfileSeedId(task)
      return {
        id: task.id,
        subject: task.subject,
        ...profileSeedId === undefined ? {} : { profileSeedId },
        ...task.output === undefined ? {} : { output: task.output },
      }
    })
}

/** Format completed-dependency outputs with per-item and total truncation. */
export function formatDependencyOutputs(items: readonly DependencyOutput[]): string {
  if (items.length === 0) return '(none)'
  const formatted = items.map((item) => {
    const seed = item.profileSeedId === undefined ? '' : ` [${item.profileSeedId}]`
    const raw = item.output === undefined || item.output === ''
      ? '(no output recorded)'
      : item.output
    const truncated = raw.length > DEPENDENCY_OUTPUT_MAX_CHARS
    const body = truncated ? `${raw.slice(0, DEPENDENCY_OUTPUT_MAX_CHARS)} [truncated]` : raw
    return `- ${item.id}${seed} ${item.subject}:\n  ${body}`
  })
  let selected = formatted
  while (selected.length > 1 && selected.join('\n').length > DEPENDENCY_OUTPUTS_TOTAL_MAX_CHARS) {
    selected = selected.slice(1)
  }
  const last = selected[0]
  if (selected.length === 1 && last !== undefined && last.length > DEPENDENCY_OUTPUTS_TOTAL_MAX_CHARS) {
    selected = [`${last.slice(0, DEPENDENCY_OUTPUTS_TOTAL_MAX_CHARS)} [truncated]`]
  }
  return selected.join('\n')
}

function stateRootOf(workspace: string, config: SchedulerConfig): string {
  return join(workspace, config.stateDir)
}

function teamLockKey(stateRoot: string, teamId: string): string {
  return `team:${stateRoot}:${teamId}`
}

function liveCaptain(ctx: Context, captainSessionId: string, supplied?: Agent): Agent | undefined {
  if (supplied !== undefined && supplied.id === captainSessionId) return supplied
  return ctx.agents.get(captainSessionId as SessionId)
}

function liveMember(ctx: Context, member: TeamMember): Agent | undefined {
  return ctx.agents.get(member.id as SessionId)
}

function isMemberAvailable(ctx: Context, member: TeamMember): boolean {
  if (member.stopping === true) return false
  const live = liveMember(ctx, member)
  return live === undefined || live.status === 'idle'
}

function ownedOpenTask(tasks: readonly TeamTask[], memberName: string): TeamTask | undefined {
  return tasks.find(task => task.assignee === memberName
    && (task.status === 'claimed' || task.status === 'in_progress'))
}

function nextReadyTask(tasks: readonly TeamTask[], memberName: string): TeamTask | undefined {
  const ready = tasks.filter(task => task.status === 'pending'
    && task.reassigning !== true
    && unsatisfiedDependencies([...tasks], task.dependencies).length === 0
    && (task.kind !== 'review' || reviewAssigneeError(tasks, task.reviewedTaskId, memberName) === undefined))
  return ready.find(task => task.assignee === memberName)
    ?? ready.find(task => task.assignee === undefined)
}

export function assignmentPrompt(
  ticket: DispatchTicket,
  stateDir: string,
  teamId: string,
  workOrderWarnings: readonly string[] = [],
): string {
  const description = ticket.description === undefined ? '' : `\n\n${ticket.description}`
  const seed = ticket.profileSeedId === undefined ? '' : ` [${ticket.profileSeedId}]`
  const goal = ticket.teamDescription?.trim() || '(not provided)'
  const protocol = ticket.profileProtocol?.trim() || '(none)'
  const executionPrompt = ticket.executionPrompt?.trim()
  const kind = ticket.kind?.trim() || 'work'
  const progress = ticket.handoffProgress
  const retryNotice = ticket.retryCount === undefined || ticket.retryCount === 0
    ? ''
    : `\nAutomatic retry ${ticket.retryCount} (${ticket.retryCode ?? 'transient failure'}): ${ticket.retryReason ?? 'the previous attempt ended transiently'}. This is a fresh attempt of the same task. Re-read current state, claim the new attempt, and continue remaining work without repeating already recorded completion.\n`
  const staleWorkOrder = workOrderWarnings.length === 0
    ? ''
    : `\nBefore you edit anything: this auto-generated work order was derived from a workspace that has since changed.\n${workOrderWarnings.map((warning) => `- ${warning}`).join('\n')}\nRe-read the cited files first, locate the code by content anchor rather than by any position, and report a blocker instead of editing a target that no longer exists.\n`
  const contract = [
    `Kind: ${kind}${ticket.round === undefined ? '' : ` (round ${ticket.round})`}`,
    ticket.objective === undefined || ticket.objective === '' ? '' : `Objective: ${ticket.objective}`,
    ticket.inScope === undefined || ticket.inScope.length === 0 ? '' : `In scope: ${ticket.inScope.join(', ')}`,
    ticket.outOfScope === undefined || ticket.outOfScope.length === 0 ? '' : `Out of scope: ${ticket.outOfScope.join(', ')}`,
    ticket.acceptance === undefined || ticket.acceptance.length === 0 ? '' : `Acceptance: ${ticket.acceptance.join('; ')}`,
    ticket.verify === undefined || ticket.verify.length === 0 ? '' : `Verify: ${ticket.verify.join('; ')}`,
    ticket.reviewedTaskId === undefined ? '' : `Reviewed task: ${ticket.reviewedTaskId}`,
    ticket.findingSourceTaskIds === undefined || ticket.findingSourceTaskIds.length === 0 ? '' : `Fixes findings of: ${ticket.findingSourceTaskIds.join(', ')}`,
  ].filter((line) => line !== '').join('\n')
  const structuredCompletion = ['implementation', 'repair', 'verification', 'integration'].includes(kind)
    ? `
Structured completion payload (keep these arrays in contract order):
acceptanceResults: ${JSON.stringify((ticket.acceptance ?? []).map((criterion) => ({ criterion, status: 'passed', evidence: '<what proved it>' })))}
commandsRun: ${JSON.stringify((ticket.verify ?? []).map((command) => ({ command, status: 'passed', exitCode: 0, evidence: '<observed result>' })))}
${kind === 'implementation' || kind === 'repair' ? 'changedPaths: list the actual workspace-relative POSIX paths you changed.\n' : ''}`
    : ''
  return `AgentTeams automatic task assignment from the shared task list.

You are executing as configured member "${ticket.memberName}".
Do not start a teammate's assigned task.

Team goal:
${goal}

Profile protocol:
${protocol}
${executionPrompt === undefined || executionPrompt === '' ? '' : `
Execution guidance:
${executionPrompt}
`}
Completed dependency results:
${formatDependencyOutputs(ticket.dependencyOutputs)}

Task: ${ticket.taskId}${seed} — ${ticket.subject}${description}${progress === undefined ? '' : `\n\nPrevious worker ${progress.from}, attempt ${progress.attempt}, reported this progress. Verify it before continuing:\n${progress.text}\n`}
${staleWorkOrder}${contract === '' ? '' : `\nContract:\n${contract}\n`}
${structuredCompletion}
Attempt: ${ticket.attempt}
Attempt id: ${ticket.attemptId}
${retryNotice}

Call agent_teams_claim_task for ${ticket.taskId}; it will return this same attempt_id. Include attempt_id=${ticket.attemptId} in every agent_teams_update_task call. If it is rejected as stale, stop work because the task was reassigned. claimed cannot jump to completed. Mark in_progress first, then completed or failed. Include attempt_id on every update. Then send_message to captain with source_task_id and source_attempt_id and become idle.
When finishing: use status=completed only when the task's success criteria are satisfied; use status=failed when blocking findings or validation failures mean downstream work must not proceed; include a concise output in either case. Quality kinds must submit structured fields: review/requirements need verdict=pass to complete (needs_revision/reject must fail with findings); implementation/repair/verification/integration need acceptanceResults and commandsRun, while implementation/repair also need in-scope changedPaths. Use status values "passed" or "failed" inside those arrays. After the work and verification finish, call agent_teams_update_task immediately; do not wait for captain confirmation and do not continue exploring. Do not approve your own implementation. Mail is not a formal next review. Completed work must not be repeated to attach late evidence: call update_task on the original task with its attempt_id and acceptanceResults/commandsRun/evidence_note; supplements are append-only and cannot change its verdict. Treat the dependency results above as source material. Do not ignore them. Work only this task and only its in-scope paths in this turn.

State policy: ${stateDir}/${teamId}/ is read-only diagnostics; mutate team state only through agent_teams_* tools.`
}

/** Install one scheduler and its member activity observer. */
export function installTeamScheduler(ctx: Context, config: SchedulerConfig): TeamScheduler {
  const memberQueues = new Map<string, Promise<unknown>>()
  const maxConcurrentTasks = resolveMaxConcurrentTasks(config.maxConcurrentTasks)
  // One wake-up timer per member lane. The delay itself is durable on the task
  // (`retryAfter`), so replacing a scheduler or restarting never resets backoff.
  const retryTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; due: number }>()
  ctx.effect?.(() => () => {
    for (const entry of retryTimers.values()) clearTimeout(entry.timer)
    retryTimers.clear()
  }, 'agent-teams: retry wake timers')
  // An idle edge in this process proves that the resident member ended its
  // turn while the current attempt was still open. Remember that capability
  // even after Harness disposes the continuable AgentHandle: later status or
  // graph kicks must keep it parked. A cold process starts with an empty map,
  // so durable open attempts are still recovered after restart.
  const parkedAttempts = new Map<string, string>()

  const memberQueueKey = (stateRoot: string, teamId: string, memberName: string): string => (
    `${stateRoot}\u0000${teamId}\u0000${memberName}`
  )

  const serializeMember = async <T>(key: string, operation: () => Promise<T>): Promise<T> => {
    const previous = memberQueues.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.then(() => gate)
    memberQueues.set(key, tail)
    await previous
    try {
      return await operation()
    } finally {
      release()
      if (memberQueues.get(key) === tail) memberQueues.delete(key)
    }
  }

  const scheduleRetryWake = (key: string, wake: { workspace: string; teamId: string; memberName: string; due: number }): void => {
    const existing = retryTimers.get(key)
    if (existing !== undefined) {
      if (existing.due === wake.due) return
      clearTimeout(existing.timer)
    }
    // Node timers overflow above 2^31-1 ms; wake early and re-arm if the
    // configured delay is longer than that.
    const delay = Math.min(2_147_483_647, Math.max(0, wake.due - Date.now()))
    const timer = setTimeout(() => {
      if (retryTimers.get(key)?.timer !== timer) return
      retryTimers.delete(key)
      if (Date.now() < wake.due) {
        scheduleRetryWake(key, wake)
        return
      }
      void runtime.kickMember(wake.workspace, wake.teamId, wake.memberName).catch((error: unknown) => {
        ctx.logger.warn(`agent-teams: retry wake failed for ${wake.memberName}: ${String(error)}`)
      })
    }, delay)
    timer.unref?.()
    retryTimers.set(key, { timer, due: wake.due })
  }

  const runtime: TeamScheduler = {
    clearParkedAttempt(memberId) {
      if (memberId !== '') parkedAttempts.delete(memberId)
    },

    parkAttempt(memberId, attemptId) {
      if (memberId !== '' && attemptId !== '') parkedAttempts.set(memberId, attemptId)
    },

    async kickTeam(workspace, teamId, suppliedCaptain) {
      // Accept an alias-spelled captain/worktree cwd without creating a second state root or lock key.
      workspace = canonicalTeamWorkspace(workspace)
      const stateRoot = stateRootOf(workspace, config)
      const team = await readTeam(stateRoot, teamId)
      if (team === undefined || isTeamSuspended(team) || team.phase === 'staged') return
      const captain = liveCaptain(ctx, team.captainSessionId, suppliedCaptain)
      if (captain === undefined) return
      for (const member of team.members) {
        if (member.status === 'removed') continue
        await runtime.kickMember(workspace, teamId, member.name, captain)
      }
    },

    async kickMember(workspace, teamId, memberName, suppliedCaptain) {
      workspace = canonicalTeamWorkspace(workspace)
      const stateRoot = stateRootOf(workspace, config)
      const queueKey = memberQueueKey(stateRoot, teamId, memberName)
      await serializeMember(queueKey, async () => {
        let team = await readTeam(stateRoot, teamId)
        if (team === undefined || isTeamSuspended(team) || team.phase === 'staged') return
        let retryWake: { workspace: string; teamId: string; memberName: string; due: number } | undefined
        const captain = liveCaptain(ctx, team.captainSessionId, suppliedCaptain)
        if (captain === undefined) return
        let member = team.members.find(candidate => candidate.name === memberName && candidate.status !== 'removed')
        if (member === undefined || !isMemberAvailable(ctx, member)) return
        if (isMemberSupervisionPaused(team, memberName)) return

        // A mailbox-only fallback is real pending work. Deliver it before a
        // fresh task and acknowledge only after Harness accepts the follow-up.
        const unread = await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
          const fresh = await readTeam(stateRoot, team!.id)
          if (fresh === undefined) return []
          const pending = await readPendingMailbox(stateRoot, fresh.id, member!.name)
          await discardMailboxMessages(stateRoot, fresh.id, member!.name, pending.filter(message => !isCurrentMail(fresh, message)).map(message => message.id))
          const current = pending.filter(message => isCurrentMail(fresh, message))
          await claimMailboxDelivery(stateRoot, fresh.id, member!.name, current.map(message => message.id))
          return current
        })
        if (unread.length > 0) {
          const prompt = mailboxPrompt(team.id, member.name, unread)
          const signal = new AbortController().signal
          const accepted = config.dispatch === undefined
            ? await deliverToMember(ctx, captain, member.id, prompt, signal, 'steer')
            : await config.dispatch(captain, team.id, member.name, prompt, signal, 'steer')
          if (accepted) {
            await withTeamLock(teamLockKey(stateRoot, team.id), () => (
              markMailboxDelivered(stateRoot, team!.id, member!.name, unread.map(message => message.id))
            ))
          } else {
            await withTeamLock(teamLockKey(stateRoot, team.id), () => (
              releaseMailboxDelivery(stateRoot, team!.id, member!.name, unread.map(message => message.id))
            ))
          }
          return
        }

        const ticket = await withTeamLock(teamLockKey(stateRoot, team.id), async (): Promise<DispatchTicket | undefined> => {
          const fresh = await readTeam(stateRoot, team!.id)
          if (fresh === undefined || isTeamSuspended(fresh) || fresh.phase === 'staged') return undefined
          const currentMember = fresh.members.find(candidate => candidate.name === memberName && candidate.status !== 'removed')
          if (currentMember === undefined || !isMemberAvailable(ctx, currentMember)) return undefined
          if (isMemberSupervisionPaused(fresh, memberName)) return undefined
          const owned = ownedOpenTask(fresh.tasks, currentMember.name)
          // An idle edge observed by this scheduler parks the exact open
          // capability. Harness may dispose its AgentHandle after settlement,
          // so registry absence is not evidence that the owner was lost. Keep
          // the marker sticky across later kicks; only a durable attempt that
          // this process has not observed is eligible for one cold recovery.
          const parkedAttemptId = parkedAttempts.get(currentMember.id)
          const recoverOwned = owned !== undefined
            && (owned.attemptId === undefined || owned.attemptId !== parkedAttemptId)
          const task = recoverOwned ? owned : owned === undefined
            ? nextReadyTask(fresh.tasks, currentMember.name)
            : undefined
          if (task === undefined) {
            if (currentMember.status !== 'idle') {
              currentMember.status = 'idle'
              await writeTeam(stateRoot, fresh)
            }
            return undefined
          }
          if (!recoverOwned) {
            const now = Date.now()
            // Backoff gates a durable pending retry before it consumes any
            // attempt id. The timer resumes this same lane when the delay ends.
            if (task.retryAfter !== undefined && task.retryAfter > now) {
              retryWake = { workspace, teamId: fresh.id, memberName: currentMember.name, due: task.retryAfter }
              if (currentMember.status !== 'idle') {
                currentMember.status = 'idle'
                await writeTeam(stateRoot, fresh)
              }
              return undefined
            }
            // Recovering an already-owned durable attempt is not new
            // parallelism and must stay possible even when the cap shrank.
            // Fresh claims wait as pending until another task frees a slot.
            if (maxConcurrentTasks > 0 && activeTaskCount(fresh.tasks) >= maxConcurrentTasks) {
              if (currentMember.status !== 'idle') {
                currentMember.status = 'idle'
                await writeTeam(stateRoot, fresh)
              }
              return undefined
            }
          }
          const previousAssignee = task.assignee
          const previousStatus = recoverOwned ? task.status as 'claimed' | 'in_progress' : undefined
          const previousAttempt = recoverOwned ? task.attempt : undefined
          const previousAttemptId = recoverOwned ? task.attemptId : undefined
          const previousResult = recoverOwned ? {
            output: task.output, verdict: task.verdict, findings: task.findings,
            changedPaths: task.changedPaths, acceptanceResults: task.acceptanceResults, commandsRun: task.commandsRun,
          } : undefined
          const attemptId = beginTaskAttempt(task, currentMember.name)
          // A verdict must be able to say which revision was on disk when it
          // started, so a review that runs while someone else edits the tree
          // cannot later claim to have judged stable bytes (issue #161).
          if (isVerdictKind(taskKindOf(task))) {
            const scope = verdictScopePatterns(fresh, task)
            if (scope.length > 0) task.verdictStartSnapshot = snapshotWorkspacePaths(workspace, scope)
          }
          // A recovered generation is parked before delivery. This makes each
          // (member, attempt) recovery idempotent even if every status poll
          // sees a disposed handle. Fresh pending work remains unparked so a
          // genuinely lost first delivery can be recovered once.
          if (recoverOwned) parkedAttempts.set(currentMember.id, attemptId)
          else parkedAttempts.delete(currentMember.id)
          currentMember.status = 'working'
          await writeTeam(stateRoot, fresh)
          const profileSeedId = taskProfileSeedId(task)
          const protocol = teamProfileProtocol(fresh)
          return {
            taskId: task.id,
            memberName: currentMember.name,
            memberId: currentMember.id,
            attempt: task.attempt ?? 1,
            attemptId,
            ...task.retryCount === undefined ? {} : { retryCount: task.retryCount },
            ...task.retryCode === undefined ? {} : { retryCode: task.retryCode },
            ...task.retryReason === undefined ? {} : { retryReason: task.retryReason },
            previousAssignee,
            ...task.handoffProgress?.to === currentMember.name ? { handoffProgress: task.handoffProgress } : {},
            recoveredOwned: recoverOwned,
            ...previousResult === undefined ? {} : { previousResult },
            ...previousStatus === undefined ? {} : { previousStatus },
            ...previousAttempt === undefined ? {} : { previousAttempt },
            ...previousAttemptId === undefined ? {} : { previousAttemptId },
            subject: task.subject,
            description: task.description,
            teamDescription: fresh.description,
            ...protocol === undefined ? {} : { profileProtocol: protocol },
            ...profileSeedId === undefined ? {} : { profileSeedId },
            ...fresh.profile?.executionPrompt === undefined && config.executionPrompt === undefined
              ? {}
              : { executionPrompt: fresh.profile?.executionPrompt ?? config.executionPrompt },
            kind: task.kind ?? 'work',
            ...task.round === undefined ? {} : { round: task.round },
            ...task.objective === undefined ? {} : { objective: task.objective },
            ...task.inScope === undefined ? {} : { inScope: task.inScope },
            ...task.outOfScope === undefined ? {} : { outOfScope: task.outOfScope },
            ...task.acceptance === undefined ? {} : { acceptance: task.acceptance },
            ...task.verify === undefined ? {} : { verify: task.verify },
            ...task.reviewedTaskId === undefined ? {} : { reviewedTaskId: task.reviewedTaskId },
            ...task.findingSourceTaskIds === undefined ? {} : { findingSourceTaskIds: task.findingSourceTaskIds },
            dependencyOutputs: collectCompletedDependencyOutputs(
              fresh.tasks,
              task.id,
              (message) => ctx.logger.warn(message),
            ),
          }
        })
        if (retryWake !== undefined) {
          scheduleRetryWake(queueKey, retryWake)
          return
        }
        if (ticket === undefined) return

        const taskForWarning = team.tasks.find((item) => item.id === ticket.taskId)
        const workOrderStale = taskForWarning?.contractSnapshot === undefined
          ? []
          : contractStaleness(
            taskForWarning,
            digestWorkspacePaths(workspace, taskForWarning.contractSnapshot.artifacts.map((artifact) => artifact.path)),
          )
        const prompt = assignmentPrompt(ticket, config.stateDir, team.id, workOrderStale)
        const signal = new AbortController().signal
        const accepted = config.dispatch === undefined
          ? await deliverToMember(ctx, captain, ticket.memberId, prompt, signal)
          : await config.dispatch(captain, team.id, ticket.memberName, prompt, signal, 'queue', ticket.attemptId)
        if (accepted) return

        // Roll back only our exact failed dispatch. A concurrent captain
        // handoff has already changed the capability and wins.
        await withTeamLock(teamLockKey(stateRoot, team.id), async () => {
          const fresh = await readTeam(stateRoot, team!.id)
          if (fresh === undefined) return
          const task = fresh.tasks.find(candidate => candidate.id === ticket.taskId)
          if (task?.attemptId !== ticket.attemptId) return
          if (ticket.recoveredOwned && ticket.previousStatus !== undefined && ticket.previousAttemptId !== undefined) {
            // Recovery delivery failed. Restore the durable generation instead
            // of returning it to pending, then keep it parked so later status
            // kicks cannot spend an unbounded sequence of fresh attempts.
            task.status = ticket.previousStatus
            task.assignee = ticket.previousAssignee
            task.attempt = ticket.previousAttempt
            task.attemptId = ticket.previousAttemptId
            Object.assign(task, ticket.previousResult)
            parkedAttempts.set(ticket.memberId, ticket.previousAttemptId)
          } else {
            task.status = 'pending'
            task.assignee = ticket.previousAssignee
            task.attemptId = undefined
            parkedAttempts.delete(ticket.memberId)
          }
          task.handoffId = undefined
          task.reassigning = false
          task.updatedAt = Date.now()
          const currentMember = fresh.members.find(candidate => candidate.name === ticket.memberName)
          if (currentMember !== undefined && currentMember.status !== 'removed') currentMember.status = 'idle'
          await writeTeam(stateRoot, fresh)
        })
      })
    },
  }

  const notifyParkedAttempt = async (stateRoot: string, teamId: string, agent: Agent): Promise<void> => {
    const prepared = await withTeamLock(teamLockKey(stateRoot, teamId), async () => {
      const fresh = await readTeam(stateRoot, teamId)
      const current = fresh?.members.find(candidate => candidate.id === agent.id && candidate.status !== 'removed')
      if (fresh === undefined || current === undefined || current.status !== 'idle'
        || isTeamSuspended(fresh) || fresh.phase === 'staged' || current.stopping === true) return
      const owned = ownedOpenTask(fresh.tasks, current.name)
      if (owned?.attemptId === undefined || owned.attemptId !== parkedAttempts.get(agent.id)
        || owned.reassigning === true) return
      // Mail history, not the process-local park marker, dedupes notices
      // across acknowledgement, re-parking and scheduler replacement.
      const id = `parked-attempt:${JSON.stringify([current.id, owned.id, owned.attemptId])}`
      const inbox = await readMailbox(stateRoot, fresh.id, CAPTAIN_KEY)
      if (inbox.some(item => item.id === id)) return
      const content = `Member "${current.name}" is idle with open task ${owned.id}`
        + ` (attempt ${owned.attempt ?? 1}, attempt_id ${owned.attemptId}).`
        + ' Scheduling is parked; use agent_teams_reassign_task to resume.'
      const message: TeamMessage = {
        ...createMessage(current.name, CAPTAIN_KEY, content),
        id,
        sourceTaskId: owned.id,
        sourceAttemptId: owned.attemptId,
        sourceTaskStatus: owned.status,
        deliveryClaimedAt: Date.now(),
      }
      await appendMailbox(stateRoot, fresh.id, CAPTAIN_KEY, message)
      appendTeamEvent(ctx, captainSessionOf(ctx, fresh.captainSessionId, agent.session), 'agent-teams/message-sent', {
        teamId: fresh.id,
        messageId: message.id,
        from: current.name,
        to: CAPTAIN_KEY,
        content: message.content,
        ts: message.ts,
      })
      return { captainSessionId: fresh.captainSessionId, members: fresh.members, memberName: current.name, message }
    })
    // A steer may synchronously start a turn; all host calls stay outside the lock.
    if (prepared !== undefined) {
      const captain = nearestLiveLead(ctx, prepared)
      const delivered = captain !== undefined && steerCaptainReport(
        captain, prepared.memberName, prepared.message.content,
        mailboxPrompt(teamId, CAPTAIN_KEY, [prepared.message]),
      )
      await withTeamLock(teamLockKey(stateRoot, teamId), () => delivered
        ? markMailboxDelivered(stateRoot, teamId, CAPTAIN_KEY, [prepared.message.id])
        : releaseMailboxDelivery(stateRoot, teamId, CAPTAIN_KEY, [prepared.message.id]))
    }
  }

  const recordHostEventCursor = (fresh: TeamState, agent: Agent, status: AgentStatus): void => {
    fresh.lastHostEventCursor = {
      type: 'agent/status',
      memberId: agent.id,
      status,
      sequence: (fresh.lastHostEventCursor?.sequence ?? 0) + 1,
      consumedAt: Date.now(),
    }
  }

  const syncMemberStatus = async (agent: Agent, status: AgentStatus): Promise<void> => {
    // Isolated members run with their worktree as cwd; their team remains in the primary workspace.
    const workspace = canonicalTeamWorkspace(agent.session.header.cwd ?? process.cwd())
    const stateRoot = stateRootOf(workspace, config)
    const located = await findTeamByParticipant(stateRoot, agent.id)
    if (located === undefined) {
      parkedAttempts.delete(agent.id)
      return
    }
    if (located.captainSessionId === agent.id) {
      // Captain takeover is scoped to the captain's current turn. Unlike a
      // durable member, the captain has no scheduler lane that can resume an
      // abandoned attempt later. Returning unfinished captain-owned work to
      // the shared pool on the idle edge prevents it from becoming a
      // permanently parked `claimed` task after the captain answers, is
      // interrupted, or the user switches conversations.
      if (status === 'running') return
      let requeued = false
      await withTeamLock(teamLockKey(stateRoot, located.id), async () => {
        const fresh = await readTeam(stateRoot, located.id)
        if (fresh === undefined || fresh.captainSessionId !== agent.id || isTeamSuspended(fresh)) return
        for (const task of fresh.tasks) {
          if (task.assignee !== CAPTAIN_KEY
            || task.status === 'completed'
            || task.status === 'failed'
            || task.status === 'cancelled') continue
          invalidateTaskAttempt(task)
          task.reassigning = false
          requeued = true
        }
        recordHostEventCursor(fresh, agent, status)
        await writeTeam(stateRoot, fresh)
      })
      if (requeued) await runtime.kickTeam(workspace, located.id, agent)
      return
    }
    const member = located.members.find(candidate => candidate.id === agent.id && candidate.status !== 'removed')
    if (member === undefined) {
      parkedAttempts.delete(agent.id)
      return
    }
    await withTeamLock(teamLockKey(stateRoot, located.id), async () => {
      const fresh = await readTeam(stateRoot, located.id)
      const current = fresh?.members.find(candidate => candidate.id === agent.id && candidate.status !== 'removed')
      if (fresh === undefined || current === undefined) return
      recordHostEventCursor(fresh, agent, status)
      const next = status === 'running' ? 'working' : 'idle'
      // Guidance can wake the member without replacing its parked attempt.
      if (next === 'idle') {
        const owned = ownedOpenTask(fresh.tasks, current.name)
        if (owned?.attemptId === undefined) parkedAttempts.delete(agent.id)
        else parkedAttempts.set(agent.id, owned.attemptId)
      }
      if (next === 'working' && current.lastError !== undefined) {
        delete current.lastError
        current.status = next
      } else if (current.status !== next) current.status = next
      // The cursor advances even on an already-observed status edge.
      await writeTeam(stateRoot, fresh)
    })
    if (status === 'running' || status === 'idle') {
      try { await config.onMemberStatus?.({ workspace, teamId: located.id, memberId: agent.id, status }) }
      catch (error: unknown) { ctx.logger.warn('agent-teams: member lifecycle observation failed for ' + member.name + ': ' + String(error)) }
    }
    if (status === 'idle') {
      // A completed task releases a concurrency slot for any waiting member,
      // not just this one. Each member lane still serializes its own claims.
      await runtime.kickTeam(workspace, located.id)
      // Wait for the member lane before deciding whether its attempt stayed parked.
      await notifyParkedAttempt(stateRoot, located.id, agent)
    }
  }

  ctx.on('agent/status', ({ agent, status }) => {
    void syncMemberStatus(agent, status).catch((error: unknown) => {
      ctx.logger.warn(`agent-teams: member status scheduling failed for ${agent.id}: ${String(error)}`)
    })
  })

  return runtime
}
