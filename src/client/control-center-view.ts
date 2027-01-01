/**
 * Typed HTTP and validation layer for the AgentTeams control center.
 *
 * Pure fetch helpers only: no React, DOM globals or module-level state. Every
 * mutation returns what the server acknowledged; nothing here fabricates a
 * successful receipt or an optimistic thread.
 */
import type { ActivityTeam } from './activity-monitor.ts';

export const CONTROL_CENTER_BASE = '/plugins/dsh-agent-teams/control-center';
export const CONTROL_RUNTIME_BASE = '/plugins/dsh-agent-teams';
export const CONTROL_LIMITS = Object.freeze({ content: 16000, title: 160, instruction: 20000, reason: 500 });

export interface ControlScope { readonly sessionId: string; readonly teamId: string }
export type DeliveryState = 'queued' | 'delivered';
export interface ControlDelivery {
  readonly recipient: string;
  readonly mailboxMessageId: string;
  readonly state: DeliveryState;
  readonly queuedAt: number;
  readonly deliveredAt?: number;
}
export interface ControlMessage {
  readonly id: string;
  readonly threadId: string;
  readonly rootId: string;
  readonly replyTo: string | null;
  readonly sequence: number;
  readonly from: string;
  readonly content: string;
  readonly createdAt: number;
  readonly deliveries: readonly ControlDelivery[];
}
export interface ControlReadCursor { readonly lastReadSequence: number; readonly lastReadAt?: number }
export interface ControlThread {
  readonly id: string;
  readonly rootId: string;
  readonly title: string;
  readonly createdBy: string;
  readonly participants: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly revision: number;
  readonly nextSequence: number;
  readonly messages: readonly ControlMessage[];
  readonly reads: Readonly<Record<string, ControlReadCursor>>;
  readonly unread: Readonly<Record<string, number>>;
}
export type ControlTargetKind = 'member' | 'task';
export interface ControlTarget { readonly kind: ControlTargetKind; readonly id: string }
export type InstructionStatus = 'pending' | 'applying' | 'applied' | 'rejected';
export interface InstructionRevision {
  readonly revision: number;
  readonly target: ControlTarget;
  readonly previous: string | null;
  readonly next: string;
  readonly reason: string;
  readonly editedBy: string;
  readonly editedAt: number;
  readonly status: InstructionStatus;
  readonly appliedAt?: number;
  readonly appliedEpoch?: number;
  readonly appliedBy?: string;
  readonly rejectionReason?: string;
  readonly requestId?: string;
}
export interface InstructionHistory { readonly target: ControlTarget; readonly revisions: readonly InstructionRevision[] }
export type ControlNotificationType = 'task_completed' | 'member_stalled' | 'approval_required';
export interface ControlNotification {
  readonly id: string;
  readonly type: ControlNotificationType;
  readonly entityId: string;
  readonly title: string;
  readonly summary: string;
  readonly createdAt: number;
  readonly dedupKey: string;
  readonly readAt?: number;
}
export interface ControlSnapshot {
  readonly revision: number;
  readonly threads: readonly ControlThread[];
  readonly unreadByParticipant: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly instructions: readonly InstructionHistory[];
  readonly notifications: readonly ControlNotification[];
  readonly unreadNotifications: number;
}
export interface ThreadReceipt {
  readonly thread: ControlThread;
  /** The server's durable acceptance marker. False means no wake was confirmed. */
  readonly delivered: boolean;
  readonly replayed: boolean;
  readonly requestId?: string;
}
export interface EditInstructionReceipt {
  readonly target: ControlTarget;
  readonly revision: InstructionRevision;
  readonly teamRuntimeRevision: number;
  readonly applied: boolean;
  readonly requestId?: string;
  readonly replayed?: boolean;
}
export interface NotificationReadReceipt { readonly marked: number; readonly unread: number }
export interface RuntimeControlReceipt { readonly status?: string; readonly raw: Readonly<Record<string, unknown>> }
export interface ControlLiveData { readonly center: ControlSnapshot; readonly team: ActivityTeam }

export type ControlErrorCode = string;
/** A normalized error from a control-center route or the transport. */
export class ControlCenterRequestError extends Error {
  readonly code: ControlErrorCode;
  readonly status: number | null;
  readonly details: Readonly<Record<string, unknown>>;
  readonly revision: number | null;
  constructor(code: ControlErrorCode, options: { status?: number | null; details?: Readonly<Record<string, unknown>>; revision?: number | null; cause?: unknown } = {}) {
    super(code, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ControlCenterRequestError';
    this.code = code;
    this.status = options.status ?? null;
    this.details = options.details ?? {};
    this.revision = options.revision ?? null;
  }
}

type JsonRecord = Record<string, unknown>;
function isRecord(value: unknown): value is JsonRecord { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function rec(value: unknown, label: string): JsonRecord {
  if (!isRecord(value)) throw new ControlCenterRequestError('invalid_response', { details: { field: label } });
  return value;
}
function str(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new ControlCenterRequestError('invalid_response', { details: { field: label } });
  return value;
}
function num(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new ControlCenterRequestError('invalid_response', { details: { field: label } });
  return value;
}
function int(value: unknown, label: string): number {
  const n = num(value, label);
  if (!Number.isInteger(n) || n < 0) throw new ControlCenterRequestError('invalid_response', { details: { field: label } });
  return n;
}
function optionalNum(value: unknown, label: string): number | undefined {
  return value === undefined || value === null ? undefined : num(value, label);
}
function optionalInt(value: unknown, label: string): number | undefined {
  return value === undefined || value === null ? undefined : int(value, label);
}
function optionalStr(value: unknown, label: string): string | undefined {
  return value === undefined || value === null ? undefined : str(value, label);
}
function arr(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new ControlCenterRequestError('invalid_response', { details: { field: label } });
  return value;
}
function strList(value: unknown, label: string): string[] { return arr(value, label).map((item, index) => str(item, label + '[' + index + ']')); }
function intMap(value: unknown, label: string): Record<string, number> {
  const source = rec(value, label);
  const out: Record<string, number> = {};
  for (const [key, n] of Object.entries(source)) out[key] = int(n, label + '.' + key);
  return out;
}

function requestIdOf(value: unknown): string | undefined { return optionalStr(value, 'requestId'); }
function parseTarget(value: unknown, label: string): ControlTarget {
  const target = rec(value, label);
  const kind = target['kind'];
  if (kind !== 'member' && kind !== 'task') throw new ControlCenterRequestError('invalid_response', { details: { field: label + '.kind' } });
  return { kind, id: str(target['id'], label + '.id') };
}
function parseDelivery(value: unknown, label: string): ControlDelivery {
  const item = rec(value, label);
  const state = item['state'];
  if (state !== 'queued' && state !== 'delivered') throw new ControlCenterRequestError('invalid_response', { details: { field: label + '.state' } });
  return {
    recipient: str(item['recipient'], label + '.recipient'),
    mailboxMessageId: str(item['mailboxMessageId'], label + '.mailboxMessageId'),
    state,
    queuedAt: num(item['queuedAt'], label + '.queuedAt'),
    ...(item['deliveredAt'] === undefined || item['deliveredAt'] === null ? {} : { deliveredAt: num(item['deliveredAt'], label + '.deliveredAt') }),
  };
}
function parseMessage(value: unknown, label: string, threadId: string): ControlMessage {
  const item = rec(value, label);
  const replyTo = item['replyTo'];
  if (replyTo !== null && typeof replyTo !== 'string') throw new ControlCenterRequestError('invalid_response', { details: { field: label + '.replyTo' } });
  return {
    id: str(item['id'], label + '.id'),
    threadId: optionalStr(item['threadId'], label + '.threadId') ?? threadId,
    rootId: optionalStr(item['rootId'], label + '.rootId') ?? '',
    replyTo,
    sequence: int(item['sequence'], label + '.sequence'),
    from: str(item['from'], label + '.from'),
    content: str(item['content'], label + '.content'),
    createdAt: num(item['createdAt'], label + '.createdAt'),
    deliveries: arr(item['deliveries'] ?? [], label + '.deliveries').map((d, index) => parseDelivery(d, label + '.deliveries[' + index + ']')),
  };
}
export function parseControlThread(value: unknown): ControlThread {
  const item = rec(value, 'thread');
  const id = str(item['id'], 'thread.id');
  const readsRaw = isRecord(item['reads']) ? item['reads'] : {};
  const reads: Record<string, ControlReadCursor> = {};
  for (const [actor, cursorRaw] of Object.entries(readsRaw)) {
    const cursor = rec(cursorRaw, 'thread.reads.' + actor);
    reads[actor] = { lastReadSequence: int(cursor['lastReadSequence'], 'thread.reads.' + actor + '.lastReadSequence'), ...(optionalNum(cursor['lastReadAt'], 'lastReadAt') === undefined ? {} : { lastReadAt: num(cursor['lastReadAt'], 'lastReadAt') }) };
  }
  const unreadRaw = isRecord(item['unread']) ? item['unread'] : {};
  return {
    id,
    rootId: str(item['rootId'], 'thread.rootId'),
    title: str(item['title'], 'thread.title'),
    createdBy: str(item['createdBy'], 'thread.createdBy'),
    participants: strList(item['participants'], 'thread.participants'),
    createdAt: num(item['createdAt'], 'thread.createdAt'),
    updatedAt: num(item['updatedAt'], 'thread.updatedAt'),
    revision: int(item['revision'], 'thread.revision'),
    nextSequence: int(item['nextSequence'], 'thread.nextSequence'),
    messages: arr(item['messages'], 'thread.messages').map((m, index) => parseMessage(m, 'thread.messages[' + index + ']', id)),
    reads,
    unread: intMap(unreadRaw, 'thread.unread'),
  };
}
export function parseInstructionRevision(value: unknown, label = 'revision'): InstructionRevision {
  const item = rec(value, label);
  const status = item['status'];
  if (status !== 'pending' && status !== 'applying' && status !== 'applied' && status !== 'rejected') throw new ControlCenterRequestError('invalid_response', { details: { field: label + '.status' } });
  const previous = item['previous'];
  if (previous !== null && typeof previous !== 'string') throw new ControlCenterRequestError('invalid_response', { details: { field: label + '.previous' } });
  const appliedAt = optionalNum(item['appliedAt'], label + '.appliedAt');
  const appliedEpoch = optionalInt(item['appliedEpoch'], label + '.appliedEpoch');
  const appliedBy = optionalStr(item['appliedBy'], label + '.appliedBy');
  const rejectionReason = optionalStr(item['rejectionReason'], label + '.rejectionReason');
  const requestId = requestIdOf(item['requestId']);
  return {
    revision: int(item['revision'], label + '.revision'),
    target: parseTarget(item['target'], label + '.target'),
    previous,
    next: str(item['next'], label + '.next'),
    reason: str(item['reason'], label + '.reason'),
    editedBy: str(item['editedBy'], label + '.editedBy'),
    editedAt: num(item['editedAt'], label + '.editedAt'),
    status,
    ...(appliedAt === undefined ? {} : { appliedAt }),
    ...(appliedEpoch === undefined ? {} : { appliedEpoch }),
    ...(appliedBy === undefined ? {} : { appliedBy }),
    ...(rejectionReason === undefined ? {} : { rejectionReason }),
    ...(requestId === undefined ? {} : { requestId }),
  };
}
function parseHistory(value: unknown, label: string): InstructionHistory {
  const item = rec(value, label);
  return { target: parseTarget(item['target'], label + '.target'), revisions: arr(item['revisions'], label + '.revisions').map((r, index) => parseInstructionRevision(r, label + '.revisions[' + index + ']')) };
}
function parseNotification(value: unknown, label: string): ControlNotification {
  const item = rec(value, label);
  const type = item['type'];
  if (type !== 'task_completed' && type !== 'member_stalled' && type !== 'approval_required') throw new ControlCenterRequestError('invalid_response', { details: { field: label + '.type' } });
  const readAt = optionalNum(item['readAt'], label + '.readAt');
  return { id: str(item['id'], label + '.id'), type, entityId: str(item['entityId'], label + '.entityId'), title: str(item['title'], label + '.title'), summary: str(item['summary'], label + '.summary'), createdAt: num(item['createdAt'], label + '.createdAt'), dedupKey: str(item['dedupKey'], label + '.dedupKey'), ...(readAt === undefined ? {} : { readAt }) };
}
export function parseControlSnapshot(value: unknown): ControlSnapshot {
  const raw = rec(value, 'snapshot');
  if (raw['ok'] !== undefined && raw['ok'] !== true) throw new ControlCenterRequestError('invalid_response', { details: { field: 'ok' } });
  const unreadByParticipant: Record<string, Record<string, number>> = {};
  for (const [threadId, counts] of Object.entries(rec(raw['unreadByParticipant'], 'unreadByParticipant'))) unreadByParticipant[threadId] = intMap(counts, 'unreadByParticipant.' + threadId);
  return {
    revision: int(raw['revision'], 'revision'),
    threads: arr(raw['threads'], 'threads').map(parseControlThread),
    unreadByParticipant,
    instructions: arr(raw['instructions'], 'instructions').map((h, index) => parseHistory(h, 'instructions[' + index + ']')),
    notifications: arr(raw['notifications'] ?? [], 'notifications').map((n, index) => parseNotification(n, 'notifications[' + index + ']')),
    unreadNotifications: int(raw['unreadNotifications'], 'unreadNotifications'),
  };
}

// ── ids, intents and validation ────────────────────────────────────────────
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export function isValidRequestId(value: string): boolean { return REQUEST_ID.test(value); }
export function makeRequestId(prefix = 'ui'): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 24) || 'ui';
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') return safePrefix + '-' + c.randomUUID();
  return safePrefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
}

export function validateThreadDraft(draft: { participants: readonly string[]; content: string; title?: string }): string | null {
  const participants = normalizeParticipants(draft.participants);
  if (participants.length === 0) return 'participants_required';
  if (participants.length > 32) return 'too_many_participants';
  if (draft.content.trim().length === 0) return 'content_required';
  if (draft.content.length > CONTROL_LIMITS.content) return 'content_too_long';
  if ((draft.title ?? '').length > CONTROL_LIMITS.title) return 'title_too_long';
  return null;
}
export function validateReplyDraft(content: string): string | null {
  if (content.trim().length === 0) return 'content_required';
  if (content.length > CONTROL_LIMITS.content) return 'content_too_long';
  return null;
}
export function validateInstructionDraft(draft: { instruction: string; reason: string }): string | null {
  if (draft.instruction.trim().length === 0) return 'instruction_required';
  if (draft.instruction.length > CONTROL_LIMITS.instruction) return 'instruction_too_long';
  if (draft.reason.trim().length === 0) return 'reason_required';
  if (draft.reason.length > CONTROL_LIMITS.reason) return 'reason_too_long';
  return null;
}
export function normalizeParticipants(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const actor = value.trim();
    if (actor.length > 0 && actor.length <= 128 && !out.includes(actor)) out.push(actor);
  }
  return out;
}

/** Remember the request id for one semantic payload; change the payload ⇒ new intent. */
export interface IntentTracker { for(kind: string, payload: string): string; settle(kind: string): void; peek(kind: string): string | null }
export function createIntentTracker(generator: () => string = makeRequestId): IntentTracker {
  const current = new Map<string, { payload: string; id: string }>();
  return {
    for(kind, payload) {
      const existing = current.get(kind);
      if (existing && existing.payload === payload) return existing.id;
      const id = generator();
      current.set(kind, { payload, id });
      return id;
    },
    settle(kind) { current.delete(kind); },
    peek(kind) { return current.get(kind)?.id ?? null; },
  };
}

// ── HTTP ───────────────────────────────────────────────────────────────────
function scopeQuery(scope: ControlScope): string { return new URLSearchParams({ sessionId: scope.sessionId, teamId: scope.teamId }).toString(); }
function targetBody(scope: ControlScope): JsonRecord { return { sessionId: scope.sessionId, teamId: scope.teamId }; }
function errorCodeForStatus(status: number): string {
  if (status === 400) return 'invalid_request';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  return 'request_failed';
}
function normalizeError(status: number, payload: unknown): ControlCenterRequestError {
  const body = isRecord(payload) ? payload : {};
  const rawCode = typeof body['code'] === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(body['code']) ? body['code'] : errorCodeForStatus(status);
  const details = isRecord(body['details']) ? body['details'] : {};
  const revision = typeof body['revision'] === 'number' && Number.isInteger(body['revision']) ? body['revision'] : null;
  return new ControlCenterRequestError(rawCode, { status, details, revision });
}
/** Shared normalized JSON request helper; fallback-policy routes use the same error envelope. */
export async function requestJson(fetchImpl: typeof fetch, url: string, init: RequestInit = {}): Promise<JsonRecord> {
  let response: Response;
  try {
    response = await fetchImpl(url, init);
  } catch (cause) {
    if (cause && typeof cause === 'object' && (cause as { name?: string }).name === 'AbortError') throw new ControlCenterRequestError('aborted', { cause });
    throw new ControlCenterRequestError('network_error', { cause });
  }
  let payload: unknown = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) throw normalizeError(response.status, payload);
  if (!isRecord(payload)) throw new ControlCenterRequestError('invalid_response', { status: response.status });
  if (payload['ok'] === false) throw normalizeError(response.status, payload);
  return payload;
}
async function getJson(fetchImpl: typeof fetch, path: string, query: string, signal?: AbortSignal): Promise<JsonRecord> {
  return requestJson(fetchImpl, path + '?' + query, { method: 'GET', cache: 'no-store', headers: { accept: 'application/json' }, ...(signal ? { signal } : {}) });
}
async function postJson(fetchImpl: typeof fetch, path: string, body: JsonRecord, signal?: AbortSignal): Promise<JsonRecord> {
  return requestJson(fetchImpl, path, { method: 'POST', cache: 'no-store', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export async function fetchControlSnapshot(scope: ControlScope, fetchImpl: FetchLike = fetch, signal?: AbortSignal): Promise<ControlSnapshot> {
  return parseControlSnapshot(await getJson(fetchImpl as typeof fetch, CONTROL_CENTER_BASE, scopeQuery(scope), signal));
}
/** Extract the live team for this scope from the existing /state response. */
export function teamFromState(payload: unknown, teamId: string): ActivityTeam {
  const raw = rec(payload, 'state');
  const rows = arr(raw['teams'] ?? [], 'teams').filter(isRecord);
  const row = rows.find((candidate) => candidate['teamId'] === teamId);
  if (!row) throw new ControlCenterRequestError('team_not_found', { status: 404 });
  if (!Array.isArray(row['members']) || !Array.isArray(row['tasks'])) throw new ControlCenterRequestError('invalid_response', { details: { field: 'team' } });
  return row as unknown as ActivityTeam;
}
export async function fetchTeamState(scope: ControlScope, fetchImpl: FetchLike = fetch, signal?: AbortSignal): Promise<ActivityTeam> {
  const query = new URLSearchParams({ session: scope.sessionId }).toString();
  const payload = await getJson(fetchImpl as typeof fetch, CONTROL_RUNTIME_BASE + '/state', query, signal);
  return teamFromState(payload, scope.teamId);
}
export async function fetchControlLive(scope: ControlScope, fetchImpl: FetchLike = fetch, signal?: AbortSignal): Promise<ControlLiveData> {
  const [center, team] = await Promise.all([fetchControlSnapshot(scope, fetchImpl, signal), fetchTeamState(scope, fetchImpl, signal)]);
  return { center, team };
}

export async function createThread(scope: ControlScope, input: { participants: readonly string[]; content: string; title?: string; requestId?: string }, fetchImpl: FetchLike = fetch): Promise<ThreadReceipt> {
  const raw = await postJson(fetchImpl as typeof fetch, CONTROL_CENTER_BASE + '/threads', { ...targetBody(scope), participants: normalizeParticipants(input.participants), content: input.content, ...(input.title ? { title: input.title } : {}), ...(input.requestId ? { requestId: input.requestId } : {}) });
  const requestId = requestIdOf(raw['requestId']);
  return { thread: parseControlThread(raw['thread']), delivered: raw['delivered'] === true, replayed: raw['replayed'] === true, ...(requestId ? { requestId } : {}) };
}
export async function replyToThread(scope: ControlScope, input: { threadId: string; content: string; replyTo?: string; requestId?: string }, fetchImpl: FetchLike = fetch): Promise<ThreadReceipt> {
  const raw = await postJson(fetchImpl as typeof fetch, CONTROL_CENTER_BASE + '/threads/reply', { ...targetBody(scope), threadId: input.threadId, content: input.content, ...(input.replyTo ? { replyTo: input.replyTo } : {}), ...(input.requestId ? { requestId: input.requestId } : {}) });
  const requestId = requestIdOf(raw['requestId']);
  return { thread: parseControlThread(raw['thread']), delivered: raw['delivered'] === true, replayed: raw['replayed'] === true, ...(requestId ? { requestId } : {}) };
}
export async function markThreadRead(scope: ControlScope, threadId: string, upToSequence?: number, fetchImpl: FetchLike = fetch): Promise<ControlThread> {
  const raw = await postJson(fetchImpl as typeof fetch, CONTROL_CENTER_BASE + '/threads/read', { ...targetBody(scope), threadId, ...(upToSequence === undefined ? {} : { upToSequence }) });
  return parseControlThread(raw['thread']);
}
export async function editInstruction(scope: ControlScope, input: { target: ControlTarget; instruction: string; reason: string; expectedTeamRevision?: number; requestId?: string }, fetchImpl: FetchLike = fetch): Promise<EditInstructionReceipt> {
  const raw = await postJson(fetchImpl as typeof fetch, CONTROL_CENTER_BASE + '/instructions', { ...targetBody(scope), target: { kind: input.target.kind, id: input.target.id }, instruction: input.instruction, reason: input.reason, ...(input.expectedTeamRevision === undefined ? {} : { expectedTeamRevision: input.expectedTeamRevision }), ...(input.requestId ? { requestId: input.requestId } : {}) });
  const requestId = requestIdOf(raw['requestId']);
  return { target: parseTarget(raw['target'], 'target'), revision: parseInstructionRevision(raw['revision']), teamRuntimeRevision: int(raw['teamRuntimeRevision'], 'teamRuntimeRevision'), applied: raw['applied'] === true, ...(requestId ? { requestId } : {}), ...(raw['replayed'] === true ? { replayed: true } : {}) };
}
export async function markNotificationsRead(scope: ControlScope, input: { all: true } | { ids: readonly string[] }, fetchImpl: FetchLike = fetch): Promise<NotificationReadReceipt> {
  const body: JsonRecord = { ...targetBody(scope) };
  if ('all' in input && input.all === true) body['all'] = true; else body['ids'] = 'ids' in input ? [...input.ids] : [];
  const raw = await postJson(fetchImpl as typeof fetch, CONTROL_CENTER_BASE + '/notifications/read', body);
  return { marked: int(raw['marked'], 'marked'), unread: int(raw['unread'], 'unread') };
}
export async function pauseTeam(scope: ControlScope, expectedRevision: number, fetchImpl: FetchLike = fetch): Promise<RuntimeControlReceipt> {
  return runtimeControl(scope, 'pause', { expectedRevision }, fetchImpl);
}
export async function resumeTeam(scope: ControlScope, expectedRevision: number, requestId: string, reason = 'ui-control-center', fetchImpl: FetchLike = fetch): Promise<RuntimeControlReceipt> {
  return runtimeControl(scope, 'resume', { expectedRevision, requestId, reason }, fetchImpl);
}
async function runtimeControl(scope: ControlScope, action: 'pause' | 'resume', body: JsonRecord, fetchImpl: FetchLike): Promise<RuntimeControlReceipt> {
  const raw = await postJson(fetchImpl as typeof fetch, CONTROL_RUNTIME_BASE + '/' + action, { sessionId: scope.sessionId, teamId: scope.teamId, ...body });
  return { ...(typeof raw['status'] === 'string' ? { status: raw['status'] } : {}), raw };
}

/** Map an error to the key suffix used by the localized control.error.* strings. */
export function controlErrorKey(error: unknown): string {
  if (!(error instanceof ControlCenterRequestError)) return 'request_failed';
  const known = new Set(['aborted','network_error','invalid_response','invalid_request','unauthorized','forbidden','not_found','conflict','rate_limited','request_failed','team_not_found','target_not_found','thread_not_found','actor_not_participant','team_not_paused','team_transitioning','revision_conflict','member_still_running','task_still_running','task_terminal','idempotency_conflict','capacity_exceeded','internal_error','already_running','not_paused','target_unavailable','member_not_available','members_still_running','team_not_paused','not_team_owner','state_not_found','control_center_corrupt']);
  return known.has(error.code) ? error.code : 'request_failed';
}
/** Extract a conflict's current revision from details or the envelope for a precise retry message. */
export function conflictRevision(error: unknown): number | null {
  if (!(error instanceof ControlCenterRequestError)) return null;
  for (const candidate of [error.details['currentRevision'], error.details['currentEpoch'], error.revision]) if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
  return null;
}
export function errorDetailsLabel(error: unknown): string | null {
  if (!(error instanceof ControlCenterRequestError)) return null;
  const keys = Object.keys(error.details).filter((key) => typeof error.details[key] === 'number' || typeof error.details[key] === 'string').sort();
  if (keys.length === 0) return null;
  return keys.slice(0, 3).map((key) => key + ': ' + String(error.details[key])).join(' · ');
}
