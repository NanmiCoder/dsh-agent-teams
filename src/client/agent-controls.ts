/**
 * Per-agent control contracts for the member inspector.
 *
 * Pure parsing, eligibility presentation, idempotency keys and localized
 * messages for the routes documented in agent-controls-contract.md.
 * Nothing here mutates on import/render; callers invoke the POST helpers only
 * from explicit user actions. Raw host error text and receipts are never
 * forwarded to the UI.
 */
import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts'

export const AGENT_CONTROLS_GET_URL = '/plugins/dsh-agent-teams/agent-controls'
export const AGENT_MESSAGE_URL = '/plugins/dsh-agent-teams/message'
export const AGENT_STOP_MEMBER_URL = '/plugins/dsh-agent-teams/stop-member'
export const AGENT_RETRY_MEMBER_URL = '/plugins/dsh-agent-teams/retry-member'
export const AGENT_CONTROLS_POLL_MS = 1500
export const AGENT_CONTROL_MESSAGE_LIMIT = 100

export type AgentRuntimeStatus = 'running' | 'pausing' | 'paused' | 'resuming' | 'partial'
export type AgentDeliveryState = 'queued' | 'sending' | 'delivered' | 'read' | 'discarded' | 'invalidated'
export type AgentMemberStatus = 'idle' | 'working' | 'removed'
export type AgentLiveStatus = 'running' | 'idle' | 'absent'
export type AgentControlAction = 'message' | 'stop' | 'retry'

/** Only stable reason codes are retained; host prose is never rendered. */
export interface AgentControlReason { readonly code: string }
export interface AgentControlMember {
  readonly memberName: string
  readonly memberId: string
  readonly role?: string
  readonly status: AgentMemberStatus
  readonly stopping: boolean
  readonly liveStatus: AgentLiveStatus
  readonly currentTaskId?: string
  readonly stop: { readonly eligible: boolean; readonly disabledReasons: readonly AgentControlReason[] }
  readonly retry: { readonly eligible: boolean; readonly disabledReasons: readonly AgentControlReason[]; readonly eligibleTaskIds: readonly string[] }
}
export interface AgentControlTask {
  readonly taskId: string
  readonly subject: string
  readonly status: string
  readonly assignee?: string
  readonly dependencies: readonly string[]
}
export interface AgentControlMessage {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly content: string
  readonly ts: number
  readonly deliveryState: AgentDeliveryState
}
/** Sanitized read-only view of GET /agent-controls. Receipts/attempt ids are dropped. */
export interface AgentControlSnapshot {
  readonly teamId: string
  readonly teamName: string
  readonly phase: 'staged' | 'running'
  readonly runtime: { readonly status: AgentRuntimeStatus; readonly revision: number; readonly epoch: number; readonly halted: boolean; readonly ownerRestarted: boolean }
  readonly members: readonly AgentControlMember[]
  readonly tasks: readonly AgentControlTask[]
  readonly messages: readonly AgentControlMessage[]
  readonly totalMessages: number
  readonly truncatedMessages: boolean
}
export interface AgentMessageResult {
  readonly messageId: string
  readonly delivered: boolean
  readonly selectiveWake: boolean
  readonly deliveryState: 'delivered' | 'queued'
  readonly replayed: boolean
}
export interface AgentStopResult {
  readonly teamId: string
  readonly memberName: string
  readonly replayed: boolean
  readonly cancelledTasks: readonly { readonly taskId: string; readonly subject: string; readonly previousStatus: string }[]
  readonly cancelledCount: number
  readonly discardedCount: number
  readonly interrupted: boolean
  readonly notified: boolean
  readonly runtime: { readonly status: AgentRuntimeStatus; readonly revision: number; readonly epoch: number }
}
export interface AgentRetriedTask {
  readonly taskId: string
  readonly subject: string
  readonly previousStatus: string
  readonly status: string
  readonly assignee: string
  readonly previousAttempt: number
  readonly attempt: number
  readonly started: boolean
}
export interface AgentRetryResult {
  readonly teamId: string
  readonly memberName: string
  readonly replayed: boolean
  readonly retried: readonly AgentRetriedTask[]
  readonly skipped: number
  readonly startedCount: number
}
/** Safe, localizable failure. Never stores arbitrary host prose or stack data. */
export class AgentControlRequestError extends Error {
  readonly code: string
  readonly status?: number
  readonly cancelledCount?: number
  constructor(code: string, status?: number, cancelledCount?: number) {
    super(code)
    this.name = 'AgentControlRequestError'
    this.code = code
    if (status !== undefined) this.status = status
    if (cancelledCount !== undefined) this.cancelledCount = cancelledCount
  }
}

const DELIVERY_STATES: readonly AgentDeliveryState[] = ['queued', 'sending', 'delivered', 'read', 'discarded', 'invalidated']
const RUNTIME_STATUSES: readonly AgentRuntimeStatus[] = ['running', 'pausing', 'paused', 'resuming', 'partial']
const MEMBER_STATUSES: readonly AgentMemberStatus[] = ['idle', 'working', 'removed']
const LIVE_STATUSES: readonly AgentLiveStatus[] = ['running', 'idle', 'absent']
const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set(['invalid_request', 'invalid_request_id', 'invalid_reason', 'invalid_message_limit', 'invalid_member', 'invalid_task', 'team_not_found', 'team_staged', 'team_halted', 'team_not_running', 'member_not_found', 'member_stopping', 'member_removed', 'no_retryable_tasks', 'task_not_found', 'task_completed', 'task_running', 'task_pending', 'task_reassigning', 'assignee_missing', 'captain_assignee', 'assignee_unavailable', 'dependencies_unsatisfied', 'quality_contract_violation', 'idempotency_conflict', 'interrupt_failed', 'receipt_corrupt', 'internal_error'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}
function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
function booleanField(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key]
  return typeof value === 'boolean' ? value : undefined
}
function parseReasons(value: unknown): AgentControlReason[] | undefined {
  if (!Array.isArray(value)) return undefined
  const reasons: AgentControlReason[] = []
  for (const item of value) {
    if (!isRecord(item)) return undefined
    const code = stringField(item, 'code')
    if (code === undefined || code === '') return undefined
    reasons.push({ code })
  }
  return reasons
}
function parseStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) return undefined
  return [...value] as string[]
}

function parseSnapshotMember(value: unknown): AgentControlMember | undefined {
  if (!isRecord(value)) return undefined
  const memberName = stringField(value, 'memberName')
  const memberId = stringField(value, 'memberId')
  const status = stringField(value, 'status') as AgentMemberStatus | undefined
  const liveStatus = stringField(value, 'liveStatus') as AgentLiveStatus | undefined
  const stopping = booleanField(value, 'stopping')
  const stop = value['stop']
  const retry = value['retry']
  if (memberName === undefined || memberName === '' || memberId === undefined || stopping === undefined) return undefined
  if (status === undefined || !MEMBER_STATUSES.includes(status)) return undefined
  if (liveStatus === undefined || !LIVE_STATUSES.includes(liveStatus)) return undefined
  if (!isRecord(stop) || !isRecord(retry)) return undefined
  const stopEligible = booleanField(stop, 'eligible')
  const stopReasons = parseReasons(stop['disabledReasons'])
  const retryEligible = booleanField(retry, 'eligible')
  const retryReasons = parseReasons(retry['disabledReasons'])
  const retryIds = parseStringArray(retry['eligibleTaskIds'])
  if (stopEligible === undefined || stopReasons === undefined || retryEligible === undefined || retryReasons === undefined || retryIds === undefined) return undefined
  const role = stringField(value, 'role')
  const currentTaskId = stringField(value, 'currentTaskId')
  return {
    memberName, memberId, status, stopping, liveStatus, ...(role === undefined ? {} : { role }),
    ...(currentTaskId === undefined ? {} : { currentTaskId }),
    stop: { eligible: stopEligible, disabledReasons: stopReasons },
    retry: { eligible: retryEligible, disabledReasons: retryReasons, eligibleTaskIds: retryIds },
  }
}
function parseSnapshotTask(value: unknown): AgentControlTask | undefined {
  if (!isRecord(value)) return undefined
  const taskId = stringField(value, 'taskId')
  const subject = stringField(value, 'subject')
  const status = stringField(value, 'status')
  const assignee = stringField(value, 'assignee')
  const dependencies = parseStringArray(value['dependencies'])
  if (taskId === undefined || subject === undefined || status === undefined || dependencies === undefined) return undefined
  return { taskId, subject, status, dependencies, ...(assignee === undefined ? {} : { assignee }) }
}
function parseSnapshotMessage(value: unknown): AgentControlMessage | undefined {
  if (!isRecord(value)) return undefined
  const id = stringField(value, 'id')
  const from = stringField(value, 'from')
  const to = stringField(value, 'to')
  const content = stringField(value, 'content')
  const ts = numberField(value, 'ts')
  const deliveryState = stringField(value, 'deliveryState') as AgentDeliveryState | undefined
  if (id === undefined || from === undefined || to === undefined || content === undefined || ts === undefined) return undefined
  if (deliveryState === undefined || !DELIVERY_STATES.includes(deliveryState)) return undefined
  // requestId, attempt ids and delivery timestamps deliberately never enter UI state.
  return { id, from, to, content, ts, deliveryState }
}
/** Validate and minimize the read-only host snapshot. Unknown shapes are rejected. */
export function parseAgentControlSnapshot(value: unknown): AgentControlSnapshot | undefined {
  if (!isRecord(value) || value['ok'] !== true) return undefined
  const teamId = stringField(value, 'teamId')
  const teamName = stringField(value, 'teamName')
  const phase = stringField(value, 'phase')
  const runtime = value['runtime']
  if (teamId === undefined || teamId === '' || teamName === undefined || (phase !== 'staged' && phase !== 'running')) return undefined
  if (!isRecord(runtime)) return undefined
  const runtimeStatus = stringField(runtime, 'status') as AgentRuntimeStatus | undefined
  const revision = numberField(runtime, 'revision')
  const epoch = numberField(runtime, 'epoch')
  const halted = booleanField(runtime, 'halted')
  const ownerRestarted = booleanField(runtime, 'ownerRestarted')
  if (runtimeStatus === undefined || !RUNTIME_STATUSES.includes(runtimeStatus) || revision === undefined || epoch === undefined || halted === undefined || ownerRestarted === undefined) return undefined
  const membersRaw = value['members']
  const tasksRaw = value['tasks']
  const messagesRaw = value['messages']
  const totalMessages = numberField(value, 'totalMessages')
  const truncatedMessages = booleanField(value, 'truncatedMessages')
  if (!Array.isArray(membersRaw) || !Array.isArray(tasksRaw) || !Array.isArray(messagesRaw) || totalMessages === undefined || truncatedMessages === undefined) return undefined
  const members: AgentControlMember[] = []
  for (const raw of membersRaw) { const member = parseSnapshotMember(raw); if (member === undefined) return undefined; members.push(member) }
  const tasks: AgentControlTask[] = []
  for (const raw of tasksRaw) { const task = parseSnapshotTask(raw); if (task === undefined) return undefined; tasks.push(task) }
  const messages: AgentControlMessage[] = []
  for (const raw of messagesRaw) { const message = parseSnapshotMessage(raw); if (message === undefined) return undefined; messages.push(message) }
  return { teamId, teamName, phase, runtime: { status: runtimeStatus, revision, epoch, halted, ownerRestarted }, members, tasks, messages, totalMessages, truncatedMessages }
}
function parseMessageResult(value: unknown): AgentMessageResult | undefined {
  if (!isRecord(value) || value['ok'] !== true) return undefined
  const messageId = stringField(value, 'messageId')
  const delivered = booleanField(value, 'delivered')
  const selectiveWake = booleanField(value, 'selectiveWake')
  const deliveryState = stringField(value, 'deliveryState')
  const replayed = booleanField(value, 'replayed') ?? false
  if (messageId === undefined || messageId === '' || delivered === undefined || selectiveWake === undefined) return undefined
  if (deliveryState !== 'delivered' && deliveryState !== 'queued') return undefined
  // Never turn queued into delivered, or accept contradictory host data.
  if ((delivered && deliveryState !== 'delivered') || (!delivered && deliveryState !== 'queued')) return undefined
  return { messageId, delivered, selectiveWake, deliveryState, replayed }
}
function parseRuntimeSummary(value: unknown): { status: AgentRuntimeStatus; revision: number; epoch: number } | undefined {
  if (!isRecord(value)) return undefined
  const status = stringField(value, 'status') as AgentRuntimeStatus | undefined
  const revision = numberField(value, 'revision')
  const epoch = numberField(value, 'epoch')
  if (status === undefined || !RUNTIME_STATUSES.includes(status) || revision === undefined || epoch === undefined) return undefined
  return { status, revision, epoch }
}
function parseStopResult(value: unknown): AgentStopResult | undefined {
  if (!isRecord(value) || value['ok'] !== true) return undefined
  const teamId = stringField(value, 'teamId')
  const memberName = stringField(value, 'memberName')
  const replayed = booleanField(value, 'replayed')
  const cancelledRaw = value['cancelledTasks']
  const discardedRaw = value['discardedMessageIds']
  const cancelledCount = numberField(value, 'cancelledCount')
  const interrupted = booleanField(value, 'interrupted')
  const notified = booleanField(value, 'notified')
  const runtime = parseRuntimeSummary(value['runtime'])
  if (teamId === undefined || memberName === undefined || replayed === undefined || cancelledCount === undefined || interrupted === undefined || notified === undefined || runtime === undefined) return undefined
  if (!Array.isArray(cancelledRaw) || !Array.isArray(discardedRaw) || discardedRaw.some(item => typeof item !== 'string')) return undefined
  if (cancelledCount !== cancelledRaw.length) return undefined
  const cancelledTasks: { taskId: string; subject: string; previousStatus: string }[] = []
  for (const raw of cancelledRaw) {
    if (!isRecord(raw)) return undefined
    const taskId = stringField(raw, 'taskId')
    const subject = stringField(raw, 'subject')
    const previousStatus = stringField(raw, 'previousStatus')
    if (taskId === undefined || subject === undefined || previousStatus === undefined) return undefined
    cancelledTasks.push({ taskId, subject, previousStatus })
  }
  return { teamId, memberName, replayed, cancelledTasks, cancelledCount, discardedCount: discardedRaw.length, interrupted, notified, runtime }
}
function parseRetriedTask(value: unknown): AgentRetriedTask | undefined {
  if (!isRecord(value)) return undefined
  const taskId = stringField(value, 'taskId')
  const subject = stringField(value, 'subject')
  const previousStatus = stringField(value, 'previousStatus')
  const status = stringField(value, 'status')
  const assignee = stringField(value, 'assignee')
  const previousAttempt = numberField(value, 'previousAttempt')
  const attempt = numberField(value, 'attempt')
  const started = booleanField(value, 'started')
  if (taskId === undefined || subject === undefined || previousStatus === undefined || status === undefined || assignee === undefined || previousAttempt === undefined || attempt === undefined || started === undefined) return undefined
  // Attempt IDs and retry reasons are not needed for presentation and are dropped.
  return { taskId, subject, previousStatus, status, assignee, previousAttempt, attempt, started }
}
function parseRetryResult(value: unknown): AgentRetryResult | undefined {
  if (!isRecord(value) || value['ok'] !== true) return undefined
  const teamId = stringField(value, 'teamId')
  const memberName = stringField(value, 'memberName')
  const replayed = booleanField(value, 'replayed')
  const retriedRaw = value['retried']
  const skippedRaw = value['skipped']
  const startedCount = numberField(value, 'startedCount')
  if (teamId === undefined || memberName === undefined || replayed === undefined || startedCount === undefined || !Array.isArray(retriedRaw) || !Array.isArray(skippedRaw)) return undefined
  const retried: AgentRetriedTask[] = []
  for (const raw of retriedRaw) { const task = parseRetriedTask(raw); if (task === undefined) return undefined; retried.push(task) }
  if (startedCount < 0 || startedCount > retried.length || retried.filter(task => task.started).length !== startedCount) return undefined
  return { teamId, memberName, replayed, retried, skipped: skippedRaw.length, startedCount }
}

function classifyLegacyMessageError(status: number, prose: string): string {
  if (/cannot message members while team is still staged/i.test(prose)) return 'team_staged'
  if (/team is halted.*before messaging/i.test(prose)) return 'team_halted'
  if (/active member .* not found/i.test(prose)) return 'member_not_found'
  if (/team .* not found/i.test(prose)) return 'team_not_found'
  if (/requestId.*(must|invalid|non-empty)|invalid request id/i.test(prose)) return 'invalid_request_id'
  if (/recipient|non-empty .*content/i.test(prose)) return 'invalid_request'
  if (/idempotency|fingerprint/i.test(prose)) return 'idempotency_conflict'
  if (/receipt/i.test(prose)) return 'receipt_corrupt'
  if (/team .*staged/i.test(prose)) return 'team_staged'
  if (/team .*halted/i.test(prose)) return 'team_halted'
  if (/team .*(paused|not running|resume it)/i.test(prose)) return 'team_not_running'
  return status >= 500 ? 'internal_error' : 'http_error'
}
/** Convert an HTTP error envelope to a safe local code; raw legacy prose is classified, never shown. */
export function agentControlErrorFromResponse(status: number, body: unknown): AgentControlRequestError {
  if (isRecord(body)) {
    const code = stringField(body, 'code')
    if (code !== undefined && KNOWN_ERROR_CODES.has(code)) {
      let cancelledCount: number | undefined
      const details = body['details']
      if (code === 'interrupt_failed' && isRecord(details) && Array.isArray(details['cancelledTasks'])) cancelledCount = details['cancelledTasks'].length
      return new AgentControlRequestError(code, status, cancelledCount)
    }
    const prose = stringField(body, 'error')
    if (prose !== undefined) return new AgentControlRequestError(classifyLegacyMessageError(status, prose), status)
  }
  return new AgentControlRequestError(status >= 500 ? 'internal_error' : 'http_error', status)
}
export function asAgentControlError(error: unknown): AgentControlRequestError {
  return error instanceof AgentControlRequestError ? error : new AgentControlRequestError('invalid_response')
}
type FetchLike = typeof fetch
async function requestJson(url: string, init: RequestInit, fetchImpl: FetchLike): Promise<unknown> {
  let response: Response
  try { response = await fetchImpl(url, init) } catch { throw new AgentControlRequestError('network') }
  let body: unknown
  try { body = await response.json() } catch {
    if (!response.ok) throw new AgentControlRequestError(response.status >= 500 ? 'internal_error' : 'http_error', response.status)
    throw new AgentControlRequestError('invalid_response')
  }
  if (!response.ok) throw agentControlErrorFromResponse(response.status, body)
  return body
}

export async function fetchAgentControlSnapshot(input: { readonly sessionId: string; readonly teamId: string; readonly memberName: string; readonly messageLimit?: number; readonly fetchImpl?: FetchLike }): Promise<AgentControlSnapshot> {
  const query = new URLSearchParams({ sessionId: input.sessionId, teamId: input.teamId, messageLimit: String(input.messageLimit ?? AGENT_CONTROL_MESSAGE_LIMIT) })
  const body = await requestJson(AGENT_CONTROLS_GET_URL + '?' + query.toString(), { method: 'GET', cache: 'no-store', headers: { accept: 'application/json' } }, input.fetchImpl ?? fetch)
  const snapshot = parseAgentControlSnapshot(body)
  if (snapshot === undefined || snapshot.teamId !== input.teamId) throw new AgentControlRequestError('invalid_response')
  return snapshot
}
export async function postAgentMessage(input: { readonly sessionId: string; readonly teamId: string; readonly memberName: string; readonly content: string; readonly requestId: string; readonly fetchImpl?: FetchLike }): Promise<AgentMessageResult> {
  const body = await requestJson(AGENT_MESSAGE_URL, { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: input.sessionId, teamId: input.teamId, to: input.memberName, content: input.content, requestId: input.requestId }) }, input.fetchImpl ?? fetch)
  const result = parseMessageResult(body)
  if (result === undefined) throw new AgentControlRequestError('invalid_response')
  return result
}
export async function postAgentStop(input: { readonly sessionId: string; readonly teamId: string; readonly memberName: string; readonly requestId: string; readonly fetchImpl?: FetchLike }): Promise<AgentStopResult> {
  const body = await requestJson(AGENT_STOP_MEMBER_URL, { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: input.sessionId, teamId: input.teamId, memberName: input.memberName, requestId: input.requestId }) }, input.fetchImpl ?? fetch)
  const result = parseStopResult(body)
  if (result === undefined || result.teamId !== input.teamId || result.memberName !== input.memberName) throw new AgentControlRequestError('invalid_response')
  return result
}
export async function postAgentRetry(input: { readonly sessionId: string; readonly teamId: string; readonly memberName: string; readonly requestId: string; readonly fetchImpl?: FetchLike }): Promise<AgentRetryResult> {
  const body = await requestJson(AGENT_RETRY_MEMBER_URL, { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: input.sessionId, teamId: input.teamId, memberName: input.memberName, requestId: input.requestId }) }, input.fetchImpl ?? fetch)
  const result = parseRetryResult(body)
  if (result === undefined || result.teamId !== input.teamId || result.memberName !== input.memberName) throw new AgentControlRequestError('invalid_response')
  return result
}

let fallbackRequestSequence = 0
/** New key per user intent. Retries of one ambiguous/transient intent must reuse the returned key. */
export function newAgentControlRequestId(action: AgentControlAction): string {
  const source = globalThis.crypto
  const suffix = typeof source?.randomUUID === 'function'
    ? source.randomUUID()
    : Date.now().toString(36) + '-' + (++fallbackRequestSequence).toString(36) + '-' + Math.random().toString(36).slice(2, 12)
  return ('ui-' + action + '-' + suffix).slice(0, 128)
}

export interface AgentActionAvailability { readonly available: boolean; readonly reasons: readonly string[] }
function findSnapshotMember(snapshot: AgentControlSnapshot, memberName: string): AgentControlMember | undefined {
  return snapshot.members.find(member => member.memberName === memberName)
}
function uniqueReasons(reasons: readonly string[]): string[] { return [...new Set(reasons)] }
/** Direct messages are accepted while running/paused/partial/resuming; staged, halted or removed targets are gated. */
export function agentMessageAvailability(snapshot: AgentControlSnapshot | undefined, memberName: string, liveTeam: { readonly phase: 'staged' | 'running'; readonly halted?: boolean }): AgentActionAvailability {
  if (snapshot === undefined) return { available: false, reasons: ['snapshot_loading'] }
  const reasons: string[] = []
  if (snapshot.phase === 'staged' || liveTeam.phase === 'staged') reasons.push('team_staged')
  if (snapshot.runtime.halted || liveTeam.halted === true) reasons.push('team_halted')
  const member = findSnapshotMember(snapshot, memberName)
  if (member === undefined) reasons.push('member_missing')
  else { if (member.status === 'removed') reasons.push('member_removed'); if (member.stopping) reasons.push('member_stopping') }
  return { available: reasons.length === 0, reasons: uniqueReasons(reasons) }
}
/** Uses the host's stop eligibility, still gating missing/removed targets and a staged or halted team defensively. */
export function agentStopAvailability(snapshot: AgentControlSnapshot | undefined, memberName: string): AgentActionAvailability {
  if (snapshot === undefined) return { available: false, reasons: ['snapshot_loading'] }
  const reasons: string[] = []
  if (snapshot.phase === 'staged') reasons.push('team_staged')
  if (snapshot.runtime.halted) reasons.push('team_halted')
  const member = findSnapshotMember(snapshot, memberName)
  if (member === undefined) { reasons.push('member_missing'); return { available: false, reasons: uniqueReasons(reasons) } }
  for (const item of member.stop.disabledReasons) reasons.push(item.code)
  if (member.status === 'removed') reasons.push('member_removed')
  return { available: member.stop.eligible && reasons.length === 0 && member.status !== 'removed', reasons: uniqueReasons(reasons) }
}
/** Uses the host's member retry eligibility and eligible task ids verbatim. */
export function agentRetryAvailability(snapshot: AgentControlSnapshot | undefined, memberName: string): AgentActionAvailability & { readonly eligibleTaskCount: number } {
  if (snapshot === undefined) return { available: false, reasons: ['snapshot_loading'], eligibleTaskCount: 0 }
  const member = findSnapshotMember(snapshot, memberName)
  if (member === undefined) return { available: false, reasons: ['member_missing'], eligibleTaskCount: 0 }
  const reasons = member.retry.disabledReasons.map(item => item.code)
  if (member.status === 'removed') reasons.push('member_removed')
  if (member.stopping) reasons.push('member_stopping')
  if (snapshot.runtime.halted) reasons.push('team_halted')
  if (member.retry.eligibleTaskIds.length === 0) reasons.push('no_retryable_tasks')
  const unique = uniqueReasons(reasons)
  return { available: member.retry.eligible && unique.length === 0, reasons: unique, eligibleTaskCount: member.retry.eligibleTaskIds.length }
}
/** Task statuses the host cancels for a stop: pending, claimed and in progress only. */
export function countMemberUnfinishedTasks(snapshot: AgentControlSnapshot, memberName: string): number {
  return snapshot.tasks.filter(task => task.assignee === memberName && ['pending', 'claimed', 'in_progress'].includes(task.status)).length
}
export function agentMemberState(snapshot: AgentControlSnapshot | undefined, memberName: string): { readonly working: boolean; readonly present: boolean } {
  if (snapshot === undefined) return { working: false, present: false }
  const member = findSnapshotMember(snapshot, memberName)
  return { working: member?.liveStatus === 'running' && member.status !== 'removed', present: member !== undefined }
}
export function agentReasonLocaleKey(code: string): AgentTeamsLocaleKey {
  switch (code) {
    case 'team_staged': return 'agent.control.reason.team_staged'
    case 'team_halted': return 'agent.control.reason.team_halted'
    case 'team_not_running': return 'agent.control.reason.team_not_running'
    case 'member_removed': case 'member_not_found': return 'agent.control.reason.member_removed'
    case 'member_missing': return 'agent.control.reason.member_missing'
    case 'member_stopping': return 'agent.control.reason.member_stopping'
    case 'no_unfinished_work': return 'agent.control.reason.no_unfinished_work'
    case 'no_retryable_tasks': return 'agent.control.reason.no_retryable_tasks'
    case 'snapshot_loading': return 'agent.control.loading'
    default: return 'agent.control.reason.unknown'
  }
}
export function agentDeliveryLocaleKey(state: AgentDeliveryState): AgentTeamsLocaleKey {
  switch (state) {
    case 'queued': return 'agent.control.delivery.queued'
    case 'sending': return 'agent.control.delivery.sending'
    case 'delivered': return 'agent.control.delivery.delivered'
    case 'read': return 'agent.control.delivery.read'
    case 'discarded': return 'agent.control.delivery.discarded'
    case 'invalidated': return 'agent.control.delivery.invalidated'
  }
}
export function formatAgentControlReasons(t: AgentTeamsTranslate, codes: readonly string[]): string {
  const texts: string[] = []
  for (const code of codes) { const text = t(agentReasonLocaleKey(code)); if (!texts.includes(text)) texts.push(text) }
  return texts.join(' ')
}
/** Pluralized English and Chinese confirmation copy for the selected member only. */
export function formatAgentStopDescription(t: AgentTeamsTranslate, counts: { readonly name: string; readonly tasks: number; readonly working: boolean }): string {
  const taskKey: AgentTeamsLocaleKey = counts.tasks === 1 ? 'agent.control.stop.tasks.one' : 'agent.control.stop.tasks.other'
  const tasks = t(taskKey, { count: counts.tasks })
  return t(counts.working ? 'agent.control.stop.description.working' : 'agent.control.stop.description.idle', { name: counts.name, tasks })
}
export function formatAgentMessageResult(t: AgentTeamsTranslate, result: AgentMessageResult, name: string): string {
  const parts: string[] = [t(result.delivered ? 'agent.control.message.result.delivered' : 'agent.control.message.result.queued', { name })]
  if (result.selectiveWake) parts.push(t('agent.control.message.result.selectiveWake'))
  if (result.replayed) parts.push(t('agent.control.message.result.replayed'))
  return parts.join(' ')
}
export function formatAgentStopResult(t: AgentTeamsTranslate, result: AgentStopResult, name: string): string {
  const parts: string[] = []
  parts.push(result.cancelledCount === 0
    ? t('agent.control.stop.result.none', { name })
    : t(result.cancelledCount === 1 ? 'agent.control.stop.result.cancelled.one' : 'agent.control.stop.result.cancelled.other', { name, count: result.cancelledCount }))
  parts.push(t(result.interrupted ? 'agent.control.stop.result.interrupted' : 'agent.control.stop.result.notInterrupted'))
  parts.push(t(result.notified ? 'agent.control.stop.result.notified' : 'agent.control.stop.result.notNotified'))
  if (result.discardedCount > 0) parts.push(t(result.discardedCount === 1 ? 'agent.control.stop.result.discarded.one' : 'agent.control.stop.result.discarded.other', { count: result.discardedCount }))
  if (result.replayed) parts.push(t('agent.control.stop.result.replayed'))
  return parts.join(' ')
}
export function formatAgentRetryResult(t: AgentTeamsTranslate, result: AgentRetryResult, name: string): string {
  const parts: string[] = []
  const count = result.retried.length
  if (count > 0) parts.push(t(count === 1 ? 'agent.control.retry.result.reset.one' : 'agent.control.retry.result.reset.other', { name, count }))
  if (result.startedCount > 0) parts.push(t(result.startedCount === 1 ? 'agent.control.retry.result.started.one' : 'agent.control.retry.result.started.other', { count: result.startedCount }))
  const waiting = count - result.startedCount
  if (waiting > 0) parts.push(t(waiting === 1 ? 'agent.control.retry.result.waiting.one' : 'agent.control.retry.result.waiting.other', { count: waiting }))
  if (result.skipped > 0) parts.push(t(result.skipped === 1 ? 'agent.control.retry.result.skipped.one' : 'agent.control.retry.result.skipped.other', { count: result.skipped }))
  if (result.replayed) parts.push(t('agent.control.retry.result.replayed'))
  return parts.join(' ')
}
/** Localized, secret-free failure copy. interrupt_failed reports durable partial effects honestly. */
export function formatAgentControlError(t: AgentTeamsTranslate, error: AgentControlRequestError): string {
  switch (error.code) {
    case 'invalid_request': return t('agent.control.error.invalid_request')
    case 'invalid_request_id': return t('agent.control.error.invalid_request_id')
    case 'invalid_member': return t('agent.control.error.invalid_member')
    case 'team_not_found': return t('agent.control.error.team_not_found')
    case 'team_staged': return t('agent.control.error.team_staged')
    case 'team_halted': return t('agent.control.error.team_halted')
    case 'team_not_running': return t('agent.control.error.team_not_running')
    case 'member_not_found': return t('agent.control.error.member_not_found')
    case 'member_stopping': return t('agent.control.error.member_stopping')
    case 'member_removed': return t('agent.control.error.member_removed')
    case 'no_retryable_tasks': return t('agent.control.error.no_retryable_tasks')
    case 'idempotency_conflict': return t('agent.control.error.idempotency_conflict')
    case 'interrupt_failed': {
      const count = error.cancelledCount ?? 0
      return count > 0 ? t('agent.control.error.interrupt_failed.partial', { count }) : t('agent.control.error.interrupt_failed')
    }
    case 'receipt_corrupt': return t('agent.control.error.receipt_corrupt')
    case 'internal_error': return t('agent.control.error.internal_error')
    case 'network': return t('agent.control.error.network')
    case 'invalid_response': return t('agent.control.error.invalid_response')
    case 'http_error': return t('agent.control.error.http', { status: error.status ?? 0 })
    default: return t('agent.control.error.unknown', { status: error.status ?? 0 })
  }
}
/** Delivery state for the existing member message feed, if this page of messages includes it. */
export function snapshotDeliveryState(snapshot: AgentControlSnapshot | undefined, messageId: string): AgentDeliveryState | undefined {
  return snapshot?.messages.find(message => message.id === messageId)?.deliveryState
}
