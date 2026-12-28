/**
 * Team activity snapshot assembly for the activity panel.
 *
 * Server-side assembly mirrors the Claude Code desktop teamWatcher: read the
 * durable team files (the truth source) and enrich with live subagent
 * activity, so the panel always reflects the on-disk state even when a model
 * skipped a tool "ritual" (e.g. not calling update_task on completion).
 * @module dsh-agent-teams/snapshot
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isOfficialAgentTeamEnabled } from './harness-compat.ts'
import { currentCaptainModelRoute, effectiveMemberRoute, inspectColdCaptainModelRoute, memberActivity } from './members.ts'
import { canDeclareDelivery, describeQualityLoop, verdictAuditNotes } from './quality-gates.ts'
import { computeResumeEligibleMembers } from './runtime-control.ts'
import { readSessionTelemetry, type SessionTelemetry } from './telemetry.ts'
import { workspaceAuditor } from './workspace-audit-service.ts'
import {
  CAPTAIN_KEY, effectiveRuntimeControl, listArchivedTeamIds, readArchivedTeam,
  readMailbox, readTeamOrQuarantineZeroFilled, taskDepthsById, taskVisualState,
} from './state.ts'
import type { MemberStatus, TeamRuntimeControlStatus, TeamState, TeamTask } from './types.ts'

/** Visual task state for the activity panel. */
export type VisualTaskState = 'blocked' | 'open' | 'claimed' | 'running' | 'completed' | 'failed' | 'cancelled'

/** One member row of the activity snapshot. */
export interface TeamActivityMember {
  readonly id: string
  readonly name: string
  readonly role: string
  readonly provider: string
  readonly model: string
  readonly reasoningEffort: string
  readonly initialProvider?: string
  readonly initialModel?: string
  readonly routeSource?: 'fallback' | 'manual'
  readonly fallbackActive?: boolean
  readonly executionPrompt?: string
  readonly status: MemberStatus
  readonly activity: 'working' | 'idle' | 'unknown'
  readonly progress: number
  readonly done: number
  readonly total: number
  readonly currentTask: string
  readonly unread: number
  readonly lastError?: string
  readonly spawnError?: string
  readonly telemetry?: SessionTelemetry
}

/** One task row of the activity snapshot. */
export interface TeamActivityTask {
  readonly id: string
  readonly subject: string
  readonly description?: string
  readonly status: string
  readonly state: VisualTaskState
  readonly assignee: string
  readonly model: string
  readonly dependencies: readonly string[]
  readonly depth: number
  readonly kind?: string
  readonly round?: number
  readonly verdict?: string
  /**
   * Set when this task's verdict or auto-generated work order no longer
   * describes the current bytes; the panel must not render a bare pass badge.
   */
  readonly verdictStale?: string
  /** Durable last-write stamp; drives the finished-member ordering (issue #192). */
  readonly updatedAt: number
}

/** One captain-inbox preview row. */
export interface TeamActivityMessage {
  readonly from: string
  readonly content: string
}

/** One chronological communication-feed entry across captain & members. */
export interface TeamActivityFeedMessage {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly content: string
  readonly ts: number
  readonly taskId?: string
  readonly sourceTaskId?: string
  readonly read?: boolean
}

/** Snapshot view of the durable runtime-control plane. */
export interface TeamActivityRuntimeControl {
  readonly status: TeamRuntimeControlStatus
  readonly revision: number
  readonly epoch: number
  readonly pausedAt?: number
  readonly ownerRestarted?: boolean
  readonly error?: string
  readonly memberErrors?: Readonly<Record<string, string>>
  readonly resumeEligibleCount: number
}

/** The full panel payload for one team. */
export interface TeamActivitySnapshot {
  readonly workspace: string
  readonly teamId: string
  readonly name: string
  readonly description?: string
  readonly captainSessionId: string
  readonly captainModel?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  readonly captainTelemetry?: SessionTelemetry
  readonly phase: 'staged' | 'running'
  readonly planReviewState?: 'awaiting_review' | 'awaiting_feedback'
  readonly halted?: boolean
  readonly runtimeControl?: TeamActivityRuntimeControl
  readonly officialAgentTeamConflict?: boolean
  readonly members: readonly TeamActivityMember[]
  readonly tasks: readonly TeamActivityTask[]
  readonly messageCount: number
  readonly captainInbox: readonly TeamActivityMessage[]
  readonly messages?: readonly TeamActivityFeedMessage[]
  /** Present when the snapshot could audit the workspace bytes. */
  readonly loopState?: string
  readonly deliverable?: boolean
  readonly delivery?: { readonly ok: boolean; readonly blockers: readonly string[]; readonly warnings: readonly string[] }
}

/** Snapshot projection switches for live and archived teams. */
export interface TeamSnapshotOptions {
  /** Running panels omit the long text used only by the staging editor. */
  readonly summary?: boolean
  /** Historic review must retain members that were marked removed at shutdown. */
  readonly includeRemoved?: boolean
  /** Archived teams have no meaningful live activity after their sessions stop. */
  readonly historic?: boolean
  /**
   * Absolute workspace path of the owning workspace. When present, the snapshot
   * audits the current bytes behind every recorded verdict, so the panel and
   * the model-facing status tool cannot report different delivery verdicts.
   */
  readonly workspacePath?: string
}

/**
 * Cross-workspace data minimization for the aggregate `/state` read (audit
 * finding SEC-2). An unscoped request aggregates every registered workspace,
 * so the response keeps dashboard metadata but strips the fields that only a
 * team-scoped view needs: editor-only plan text (`executionPrompt`, task and
 * team `description`), member error bodies, and per-message content previews.
 * A request with an explicit `?session=` keeps full fidelity, because the
 * requesting panel demonstrably focuses that one team.
 */
export function redactCrossWorkspaceSnapshots(
  snapshots: readonly TeamActivitySnapshot[],
): TeamActivitySnapshot[] {
  return snapshots.map(team => ({
    ...team,
    ...team.description === undefined ? {} : { description: undefined },
    members: team.members.map(member => ({
      ...member,
      ...member.executionPrompt === undefined ? {} : { executionPrompt: undefined },
      ...member.lastError === undefined ? {} : { lastError: undefined },
      ...member.spawnError === undefined ? {} : { spawnError: undefined },
    })),
    tasks: team.tasks.map(task => ({
      ...task,
      ...task.description === undefined ? {} : { description: undefined },
    })),
    captainInbox: team.captainInbox.map(message => ({ from: message.from, content: '' })),
    ...team.messages === undefined ? {} : {
      messages: team.messages.map(message => ({ ...message, content: '' })),
    },
  }))
}

/** The current task of a member: its first unfinished owned task. */
function currentTaskOf(memberName: string, tasks: readonly TeamTask[]): string {
  for (const task of tasks) {
    if (task.status === 'in_progress' && task.assignee === memberName) return task.id
  }
  return ''
}

/** Compact `provider/model` route for the activity panel, or just the model. */
export function memberModelRoute(
  member: { provider?: string; model?: string; activeProvider?: string; activeModel?: string } | undefined,
): string {
  if (member === undefined) return ''
  const provider = member.activeProvider?.trim() || member.provider?.trim() || ''
  const model = member.activeModel?.trim() || member.model?.trim() || ''
  if (provider !== '' && model !== '') return `${provider}/${model}`
  return model
}

/**
 * Assemble one team snapshot from its durable files plus live activity.
 * @param ctx - the plugin context (injects `subagents`, used for activity).
 * @param stateRoot - resolved absolute state root of the owning workspace.
 * @param workspace - display name of the owning workspace.
 * @param state - the durable team record.
 * @returns the panel snapshot.
 */
export async function assembleTeamSnapshot(
  ctx: Context,
  stateRoot: string,
  workspace: string,
  state: TeamState,
  options: TeamSnapshotOptions = {},
): Promise<TeamActivitySnapshot> {
  const tasks = state.tasks
  const includePlanText = options.summary !== true || state.phase === 'staged' || options.historic === true
  const depths = taskDepthsById(tasks)
  const roster = options.includeRemoved === true
    ? state.members
    : state.members.filter((member) => member.status !== 'removed')
  const activity = options.historic === true
    ? new Map<string, 'running' | 'idle' | 'ready'>()
    : memberActivity(ctx, roster.map((member) => member.id))
  const unreadByMember = new Map<string, number>()
  const feedById = new Map<string, TeamActivityFeedMessage>()
  const addFeed = (items: Awaited<ReturnType<typeof readMailbox>>): void => {
    for (const item of items) {
      if (item.discardedAt !== undefined) continue
      if (feedById.has(item.id)) continue
      feedById.set(item.id, {
        id: item.id,
        from: item.from,
        to: item.to,
        content: item.content,
        ts: item.ts,
        ...item.taskId === undefined ? {} : { taskId: item.taskId },
        ...item.sourceTaskId === undefined ? {} : { sourceTaskId: item.sourceTaskId },
        ...item.readAt === undefined ? {} : { read: true },
      })
    }
  }
  for (const member of roster) {
    try {
      const all = await readMailbox(stateRoot, state.id, member.name)
      addFeed(all)
      unreadByMember.set(member.name, all.filter(item => item.readAt === undefined && item.discardedAt === undefined).length)
    } catch (error: unknown) {
      ctx.logger.warn(`agent-teams: mailbox read failed for ${member.name}: ${String(error)}`)
      unreadByMember.set(member.name, 0)
    }
  }
  const allowColdTelemetry = options.summary !== true || options.historic === true
  const memberTelemetryById = new Map<string, SessionTelemetry>()
  await Promise.all(roster.map(async (member) => {
    if (member.id === '') return
    const telemetry = await readSessionTelemetry(ctx, member.id, { allowCold: allowColdTelemetry })
    if (telemetry !== undefined) memberTelemetryById.set(member.id, telemetry)
  }))
  const captainAgent = options.historic === true ? undefined : ctx.agents.get(state.captainSessionId as SessionId)
  const captainModel = currentCaptainModelRoute(captainAgent)
    ?? (options.historic === true ? undefined : await inspectColdCaptainModelRoute(ctx, state.captainSessionId))
  const captainTelemetry = await readSessionTelemetry(ctx, state.captainSessionId, { allowCold: allowColdTelemetry })
  const officialAgentTeamConflict = options.historic === true ? false : isOfficialAgentTeamEnabled(ctx, captainAgent)

  const members: TeamActivityMember[] = roster.map((member) => {
    const owned = tasks.filter((task) => task.assignee === member.name)
    const done = owned.filter((task) => task.status === 'completed').length
    const route = effectiveMemberRoute(member)
    const initialProvider = member.provider?.trim() ?? ''
    const initialModel = member.model?.trim() ?? ''
    const routeDiffers = (initialProvider !== '' && initialProvider !== route.provider)
      || (initialModel !== '' && initialModel !== route.model)
    const telemetry = member.id !== '' ? memberTelemetryById.get(member.id) : undefined
    return {
      id: member.id,
      name: member.name,
      role: member.role ?? '',
      provider: route.provider,
      model: route.model,
      reasoningEffort: route.reasoningEffort ?? '',
      ...routeDiffers && initialProvider !== '' ? { initialProvider } : {},
      ...routeDiffers && initialModel !== '' ? { initialModel } : {},
      ...member.routeSource === undefined ? {} : { routeSource: member.routeSource },
      ...member.fallbackActive === true ? { fallbackActive: true } : {},
      ...includePlanText ? { executionPrompt: member.executionPrompt ?? '' } : {},
      status: member.status,
      activity: options.historic === true
        ? 'idle'
        : member.id !== ''
          ? (activity.get(member.id) === 'running'
              ? 'working'
              : activity.get(member.id) === 'idle' || activity.get(member.id) === 'ready'
                ? 'idle'
                : 'unknown')
          : 'idle',
      progress: owned.length === 0 ? 0 : Math.round((done / owned.length) * 100),
      done,
      total: owned.length,
      currentTask: currentTaskOf(member.name, tasks),
      unread: unreadByMember.get(member.name) ?? 0,
      ...member.lastError === undefined ? {} : { lastError: member.lastError },
      ...member.spawnError === undefined ? {} : { spawnError: member.spawnError },
      ...telemetry === undefined ? {} : { telemetry },
    }
  })
  let captainAll: Awaited<ReturnType<typeof readMailbox>> = []
  try {
    captainAll = await readMailbox(stateRoot, state.id, CAPTAIN_KEY)
    addFeed(captainAll)
  } catch (error: unknown) {
    ctx.logger.warn(`agent-teams: mailbox read failed for captain: ${String(error)}`)
  }
  const captainInbox = captainAll.filter(item => item.readAt === undefined && item.discardedAt === undefined)
  const feedLimit = options.summary === true ? 60 : 120
  const messages = [...feedById.values()]
    .sort((left, right) => left.ts - right.ts || left.id.localeCompare(right.id))
    .slice(-feedLimit)
  const control = state.phase === 'staged' || options.historic === true
    ? undefined
    : (() => {
      const effective = effectiveRuntimeControl(state)
      const resumeEligibleCount = computeResumeEligibleMembers(state).length
      return {
        status: effective.status,
        revision: effective.revision,
        epoch: effective.epoch,
        ...effective.pausedAt === undefined ? {} : { pausedAt: effective.pausedAt },
        ...effective.ownerRestarted === true ? { ownerRestarted: true } : {},
        ...effective.error === undefined ? {} : { error: effective.error },
        ...effective.memberErrors === undefined ? {} : { memberErrors: effective.memberErrors },
        resumeEligibleCount,
      } satisfies TeamActivityRuntimeControl
    })()
  // The panel must reach the same delivery conclusion as the status tool, so
  // it reads the same current bytes instead of trusting task records alone.
  const audit = options.workspacePath === undefined ? undefined : await workspaceAuditor(ctx).audit(options.workspacePath, state, stateRoot)
  const deliveryCheck = audit === undefined ? canDeclareDelivery(state) : canDeclareDelivery(state, audit)
  const loop = audit === undefined ? describeQualityLoop(state) : describeQualityLoop(state, audit)
  const staleById = new Map<string, string[]>()
  if (audit !== undefined) {
    for (const note of verdictAuditNotes(state, audit)) {
      staleById.set(note.taskId, [...staleById.get(note.taskId) ?? [], note.message])
    }
  }
  return {
    workspace,
    teamId: state.id,
    name: state.name,
    ...state.description !== undefined ? { description: state.description } : {},
    captainSessionId: state.captainSessionId,
    ...captainModel === undefined ? {} : { captainModel },
    ...captainTelemetry === undefined ? {} : { captainTelemetry },
    phase: state.phase ?? 'running',
    ...state.phase === 'staged'
      ? { planReviewState: state.planReviewState ?? 'awaiting_review' as const }
      : {},
    ...state.halted === true ? { halted: true } : {},
    ...control === undefined ? {} : { runtimeControl: control },
    ...officialAgentTeamConflict ? { officialAgentTeamConflict: true } : {},
    ...audit === undefined ? {} : {
      loopState: loop.state,
      deliverable: loop.deliverable,
      delivery: { ok: deliveryCheck.ok, blockers: [...deliveryCheck.blockers], warnings: [...deliveryCheck.warnings] },
    },
    members,
    tasks: tasks.map((task) => ({
      id: task.id,
      subject: task.subject,
      ...includePlanText ? { description: task.description ?? '' } : {},
      status: task.status,
      state: taskVisualState(task.status, task.dependencies, tasks),
      assignee: task.assignee ?? '',
      model: memberModelRoute(roster.find((member) => member.name === task.assignee)),
      dependencies: task.dependencies,
      depth: depths.get(task.id) ?? 0,
      ...task.kind === undefined ? {} : { kind: task.kind },
      ...task.round === undefined ? {} : { round: task.round },
      ...task.verdict === undefined ? {} : { verdict: task.verdict },
      ...staleById.get(task.id) === undefined ? {} : { verdictStale: (staleById.get(task.id) as string[]).join('; ') },
      updatedAt: task.updatedAt,
    })),
    messageCount: captainInbox.length
      + members.reduce((count, member) => count + member.unread, 0),
    captainInbox: captainInbox.slice(-5).map((message) => ({
      from: message.from,
      content: message.content,
    })),
    ...messages.length === 0 ? {} : { messages },
  }
}

/**
 * Collect live teams under the given workspace state roots.
 * @param ctx - the plugin context.
 * @param roots - `{ workspace, stateRoot }` pairs (resolved absolute roots).
 * @param captainSessionId - when present, assemble only the requested captain's teams.
 * @param summary - omit editor-only text from running teams.
 * @returns the snapshots in stable order (workspace, then team id).
 */
export async function collectTeamsActivity(
  ctx: Context,
  roots: readonly { workspace: string; stateRoot: string; workspacePath?: string }[],
  captainSessionId?: string,
  summary = false,
): Promise<TeamActivitySnapshot[]> {
  const snapshots: TeamActivitySnapshot[] = []
  for (const root of roots) {
    let entries
    try {
      entries = await readdir(root.stateRoot, { withFileTypes: true })
    } catch (error: unknown) {
      if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        continue
      }
      throw error
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      try {
        const state = await readTeamOrQuarantineZeroFilled(root.stateRoot, entry.name, (backup) => {
          ctx.logger.warn(`agent-teams: quarantined zero-filled team state "${entry.name}" in workspace "${root.workspace}" to ${backup}`)
        })
        if (state === undefined || (captainSessionId !== undefined && state.captainSessionId !== captainSessionId)) continue
        snapshots.push(await assembleTeamSnapshot(ctx, root.stateRoot, root.workspace, state, {
          summary,
          ...root.workspacePath === undefined ? {} : { workspacePath: root.workspacePath },
        }))
      } catch {
        ctx.logger.warn(`agent-teams: skipped unreadable team state "${entry.name}" in workspace "${root.workspace}"`)
      }
    }
  }
  return snapshots
}

/**
 * Collect archived teams under the given workspace state roots (the
 * `archive/` subdirectory of each state root). Used by the historic panel
 * path to restore full team detail after deletion.
 * @param ctx - the plugin context.
 * @param roots - `{ workspace, stateRoot }` pairs.
 * @param captainSessionId - when present, assemble only the requested captain's teams.
 * @returns the archived snapshots in stable order.
 */
export async function collectArchivedTeamsActivity(
  ctx: Context,
  roots: readonly { workspace: string; stateRoot: string }[],
  captainSessionId?: string,
): Promise<TeamActivitySnapshot[]> {
  const snapshots: TeamActivitySnapshot[] = []
  for (const root of roots) {
    for (const teamId of await listArchivedTeamIds(root.stateRoot)) {
      try {
        const state = await readArchivedTeam(root.stateRoot, teamId)
        if (state === undefined || (captainSessionId !== undefined && state.captainSessionId !== captainSessionId)) continue
        snapshots.push(await assembleTeamSnapshot(
          ctx,
          join(root.stateRoot, 'archive'),
          root.workspace,
          state,
          { includeRemoved: true, historic: true },
        ))
      } catch {
        ctx.logger.warn(`agent-teams: skipped unreadable archived team "${teamId}" in workspace "${root.workspace}"`)
      }
    }
  }
  return snapshots
}
