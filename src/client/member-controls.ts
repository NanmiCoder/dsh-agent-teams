/**
 * Pure team-control policy for the member inspector.
 *
 * These are the team-scoped pause/resume/halt routes. The inspector keeps
 * them clearly labelled as team actions and derives availability from the
 * same host snapshot rules as RuntimeControls. Per-member message, stop and
 * retry live separately in agent-controls.ts / AgentControls.tsx.
 * @module dsh-agent-teams/client/member-controls
 */

import {
  ACTIVITY_HALT_URL,
  ACTIVITY_PAUSE_URL,
  ACTIVITY_RESUME_URL,
  type ActivityRuntimeControlStatus,
  type ActivityTeam,
} from './activity-monitor.ts'
import { teamIsActive } from './activity-model.ts'
import { effectiveControlStatus } from './team-running.ts'
import { redactSensitiveText } from './member-observability.ts'

export type TeamControlAction = 'pause' | 'resume' | 'halt'

export type TeamControlReasonKey =
  | 'member.control.reason.readOnly'
  | 'member.control.reason.historic'
  | 'member.control.reason.staged'
  | 'member.control.reason.stopped'
  | 'member.control.reason.paused'
  | 'member.control.reason.pausing'
  | 'member.control.reason.resuming'
  | 'member.control.reason.runningPause'
  | 'member.control.reason.runningResume'
  | 'member.control.reason.noActiveWork'

export interface TeamControlOption {
  readonly available: boolean
  readonly reasonKey: TeamControlReasonKey | null
}

export interface TeamControlAvailability {
  readonly status: ActivityRuntimeControlStatus
  readonly pause: TeamControlOption
  readonly resume: TeamControlOption
  readonly halt: TeamControlOption
}

export interface TeamControlViewOptions {
  readonly historic?: boolean
  readonly readOnly?: boolean
}

export interface TeamControlRequestOptions extends TeamControlViewOptions {
  readonly requestId?: string
}

export interface PostTeamControlOptions extends TeamControlRequestOptions {
  readonly fetchImpl?: typeof fetch
}

export interface TeamControlRequest {
  readonly url: string
  readonly body: Readonly<Record<string, unknown>>
}

function option(reasonKey: TeamControlReasonKey | null): TeamControlOption {
  return { available: reasonKey === null, reasonKey }
}

/**
 * Mirror the host snapshot's runtime-control capability flags. A control is
 * still rendered when unavailable (disabled with an explanatory title) so the
 * inspector never suggests an action the host cannot perform right now.
 */
export function teamControlAvailability(
  team: Pick<ActivityTeam, 'phase' | 'halted' | 'runtimeControl' | 'members' | 'tasks'>,
  options: TeamControlViewOptions = {},
): TeamControlAvailability {
  const status = effectiveControlStatus(team)
  const blocked: TeamControlReasonKey | null = options.readOnly === true
    ? 'member.control.reason.readOnly'
    : options.historic === true
      ? 'member.control.reason.historic'
      : team.phase !== 'running'
        ? 'member.control.reason.staged'
        : null

  let pauseReason: TeamControlReasonKey | null = blocked
  if (pauseReason === null) {
    if (team.halted === true) pauseReason = 'member.control.reason.stopped'
    else if (status === 'pausing') pauseReason = 'member.control.reason.pausing'
    else if (status === 'paused') pauseReason = 'member.control.reason.paused'
    else if (status === 'resuming') pauseReason = 'member.control.reason.resuming'
    else if (status !== 'running' && status !== 'partial') pauseReason = 'member.control.reason.runningPause'
  }

  let resumeReason: TeamControlReasonKey | null = blocked
  if (resumeReason === null) {
    if (status === 'resuming') resumeReason = 'member.control.reason.resuming'
    else if (status === 'pausing') resumeReason = 'member.control.reason.pausing'
    else if (!(team.halted === true || status === 'paused' || status === 'partial')) {
      resumeReason = 'member.control.reason.runningResume'
    }
  }

  let haltReason: TeamControlReasonKey | null = blocked
  if (haltReason === null) {
    if (team.halted === true) haltReason = 'member.control.reason.stopped'
    else if (status === 'paused' || status === 'pausing') haltReason = 'member.control.reason.paused'
    else if (!teamIsActive(team)) haltReason = 'member.control.reason.noActiveWork'
  }

  return { status, pause: option(pauseReason), resume: option(resumeReason), halt: option(haltReason) }
}

/** Build the exact existing host request; never synthesizes an API route. */
export function buildTeamControlRequest(
  action: TeamControlAction,
  team: Pick<ActivityTeam, 'phase' | 'captainSessionId' | 'teamId' | 'halted' | 'runtimeControl' | 'members' | 'tasks'>,
  options: TeamControlRequestOptions = {},
): TeamControlRequest {
  const availability = teamControlAvailability(team, options)
  if (!availability[action].available) throw new Error(`Team control is not available: ${action}`)
  const base = { sessionId: team.captainSessionId, teamId: team.teamId }
  const expectedRevision = team.runtimeControl?.revision ?? 0
  if (action === 'pause') {
    return { url: ACTIVITY_PAUSE_URL, body: { ...base, expectedRevision } }
  }
  if (action === 'halt') return { url: ACTIVITY_HALT_URL, body: base }
  const requestId = options.requestId?.trim() ?? ''
  if (requestId === '') throw new Error('Resume requires a non-empty requestId')
  return { url: ACTIVITY_RESUME_URL, body: { ...base, expectedRevision, requestId } }
}

/** One idempotency key for retries of the same resume epoch. */
export function newTeamControlRequestId(): string {
  const cryptoApi = globalThis.crypto
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID()
  const random = Math.random().toString(36).slice(2, 12)
  return `at-${Date.now().toString(36)}-${random}`
}

/** POST a supported team control and return the server JSON body. */
export async function postTeamControl(
  action: TeamControlAction,
  team: Pick<ActivityTeam, 'phase' | 'captainSessionId' | 'teamId' | 'halted' | 'runtimeControl' | 'members' | 'tasks'>,
  options: PostTeamControlOptions = {},
): Promise<Record<string, unknown>> {
  const request = buildTeamControlRequest(action, team, options)
  const doFetch = options.fetchImpl ?? fetch
  let response: Response
  try {
    response = await doFetch(request.url, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request.body),
    })
  } catch (error: unknown) {
    throw new Error(redactSensitiveText(error instanceof Error ? error.message : String(error), 220))
  }
  const body = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok) {
    const raw = typeof body['error'] === 'string' && body['error'].trim() !== ''
      ? body['error']
      : `HTTP ${response.status}`
    throw new Error(redactSensitiveText(raw, 240))
  }
  return body
}

/** Same impact counts as the console's stop-team confirmation. */
export function countUnfinishedTasks(team: Pick<ActivityTeam, 'tasks'>): number {
  return team.tasks.filter((task) => (
    task.status !== 'completed' && task.status !== 'failed' && task.status !== 'cancelled'
  )).length
}

export function countWorkingMembers(team: Pick<ActivityTeam, 'members'>): number {
  return team.members.filter((member) => member.status !== 'removed' && member.activity === 'working').length
}
