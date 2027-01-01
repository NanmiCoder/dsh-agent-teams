/** Pure supervision state normalization, graph layout, review rules and error mapping. No React or DOM access. */
import { DashboardApiError } from './dashboard-api.ts';
import { analyzeTaskGraph, type TaskGraphAnalysis } from './team-graph.ts';
import type { SupervisionActionResult, SupervisionMember, SupervisionPriority, SupervisionSnapshot, SupervisionTask } from './supervision-api.ts';
import { normalizeSupervisionLocale, supervisionMessage, type SupervisionTranslate } from './supervision-locales.ts';
import { formatDateTime } from './v05-model.ts';

export type SupervisionDisplayState = 'open' | 'blocked' | 'claimed' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export type SupervisionMemberStatus = 'working' | 'idle' | 'removed' | 'paused' | 'stopping' | 'unknown';
export type SupervisionReviewBadge = 'pending' | 'accepted' | 'rework';
export const UNASSIGNED_FILTER = '__unassigned__';

export const SUPERVISION_TERMINAL_STATES: ReadonlySet<SupervisionDisplayState> = new Set(['completed', 'failed', 'cancelled']);
export const SUPERVISION_PRIORITIES: readonly SupervisionPriority[] = ['low', 'normal', 'high', 'urgent'];
export const SUPERVISION_ZOOM_LEVELS: readonly number[] = [0.5, 0.65, 0.8, 0.9, 1, 1.15, 1.3, 1.5];
export const DEFAULT_SUPERVISION_ZOOM_INDEX = 3;
export const SUPERVISION_NODE_WIDTH = 230;
export const SUPERVISION_NODE_HEIGHT = 116;

export interface SupervisionErrorInfo { readonly text: string; readonly code: string; readonly status: number; readonly isRevisionConflict: boolean; }

export function supervisionErrorInfo(error: unknown, locale: string | undefined): SupervisionErrorInfo {
  const rawCode = error instanceof DashboardApiError ? error.code : typeof (error as { code?: unknown } | null)?.code === 'string' ? String((error as { code: string }).code) : '';
  const rawStatus = error instanceof DashboardApiError ? error.status : typeof (error as { status?: unknown } | null)?.status === 'number' ? Number((error as { status: number }).status) : 0;
  let status = rawStatus;
  let code = rawCode;
  if (code === '' || code === 'unknown') {
    if (status === 0) code = 'network_error';
    else if (status === 400) code = 'invalid_request';
    else if (status === 401) code = 'unauthorized';
    else if (status === 403) code = 'forbidden';
    else if (status === 404) code = 'team_not_found';
    else if (status === 409) code = 'supervision_error';
    else if (status === 429 || status === 503 || status === 502 || status === 504) code = 'unavailable';
    else if (status >= 500) code = 'internal_error';
    else code = 'unknown';
  }
  if (status === 0 && code !== 'network_error') status = 0;
  const key = 'sup.error.' + code;
  const known = supervisionMessage(locale, key);
  const text = known === key ? supervisionMessage(locale, 'sup.error.unknown') : known;
  return { text, code, status: rawStatus, isRevisionConflict: code === 'supervision_revision_conflict' };
}

export function supervisionErrorText(error: unknown, locale: string | undefined): string { return supervisionErrorInfo(error, locale).text; }

export interface SupervisionRequestIds {
  /** Deterministic per action + payload + base revision; reused only for transport/server retries. */
  requestId(action: string, fields: Readonly<Record<string, unknown>>): string;
  /** Forget a receipt after success or a deterministic client-side refusal. */
  clear(action: string, fields: Readonly<Record<string, unknown>>): void;
  size(): number;
}

export function stableRequestFingerprint(action: string, fields: Readonly<Record<string, unknown>>): string {
  const seen = new WeakSet<object>();
  const stable = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value as object)) return '[circular]';
    seen.add(value as object);
    if (Array.isArray(value)) return value.map(stable);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) out[key] = stable(item);
    }
    return out;
  };
  return action + '|' + JSON.stringify(stable({ ...fields, requestId: undefined }));
}

export function createSupervisionRequestIds(makeId?: () => string): SupervisionRequestIds {
  const ids = new Map<string, string>();
  const generate = (): string => {
    const custom = makeId?.();
    if (typeof custom === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(custom)) return custom;
    const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return 'sup-' + cryptoApi.randomUUID();
    return 'sup-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 14);
  };
  return {
    requestId(action, fields) {
      const key = stableRequestFingerprint(action, fields);
      let id = ids.get(key);
      if (id === undefined) { id = generate(); ids.set(key, id); }
      return id;
    },
    clear(action, fields) { ids.delete(stableRequestFingerprint(action, fields)); },
    size() { return ids.size; },
  };
}

export function shouldRetainRequestId(error: unknown): boolean {
  if (!(error instanceof DashboardApiError)) return false;
  return error.status === 0 || error.status >= 500 || error.code === 'network_error' || error.code === 'internal_error' || error.code === 'unavailable';
}

export function normalizeSnapshot(snapshot: SupervisionSnapshot): SupervisionSnapshot {
  return {
    ...snapshot,
    revision: typeof snapshot.revision === 'number' && Number.isFinite(snapshot.revision) ? snapshot.revision : 0,
    members: Array.isArray(snapshot.members) ? snapshot.members : [],
    pausedMembers: Array.isArray(snapshot.pausedMembers) ? snapshot.pausedMembers : [],
    tasks: Array.isArray(snapshot.tasks) ? snapshot.tasks : [],
    readiness: snapshot.readiness && typeof snapshot.readiness === 'object' ? snapshot.readiness : {},
    audit: Array.isArray(snapshot.audit) ? snapshot.audit : [],
  };
}

export function taskAssigneeName(task: SupervisionTask): string | undefined {
  return typeof task.assignee === 'string' && task.assignee.trim() !== '' ? task.assignee.trim() : undefined;
}

export function normalizeTaskState(task: SupervisionTask, readiness: SupervisionSnapshot['readiness'] | undefined): SupervisionDisplayState {
  switch (task.status) {
    case 'pending': return readiness && readiness[task.id] && readiness[task.id]!.ready === true ? 'open' : 'blocked';
    case 'claimed': return 'claimed';
    case 'in_progress': return 'running';
    case 'completed': return 'completed';
    case 'failed': return 'failed';
    case 'cancelled': return 'cancelled';
    default: return 'unknown';
  }
}

export function isTerminalDisplayState(state: SupervisionDisplayState): boolean { return SUPERVISION_TERMINAL_STATES.has(state); }

export function normalizeSupervisionTasks(snapshot: SupervisionSnapshot): SupervisionTask[] {
  return snapshot.tasks.filter(task => task && typeof task.id === 'string' && task.id !== '').map(task => ({
    ...task,
    subject: typeof task.subject === 'string' ? task.subject : task.id,
    dependencies: Array.isArray(task.dependencies) ? task.dependencies.filter(dep => typeof dep === 'string' && dep !== '') : [],
  }));
}

export function analyzeSupervisionGraph(snapshot: SupervisionSnapshot): TaskGraphAnalysis {
  return analyzeTaskGraph(normalizeSupervisionTasks(snapshot).map(task => ({
    id: task.id,
    subject: task.subject,
    state: normalizeTaskState(task, snapshot.readiness),
    status: task.status,
    dependencies: task.dependencies,
    assignee: taskAssigneeName(task),
  })));
}

export function memberStatusOf(snapshot: SupervisionSnapshot, member: SupervisionMember): SupervisionMemberStatus {
  if (member.status === 'removed') return 'removed';
  if (member.paused === true || snapshot.pausedMembers.includes(member.name)) return 'paused';
  if (member.stopping === true) return 'stopping';
  if (member.status === 'working') return 'working';
  if (member.status === 'idle') return 'idle';
  return 'unknown';
}

export function memberIsActive(member: SupervisionMember, snapshot: SupervisionSnapshot): boolean {
  const status = memberStatusOf(snapshot, member);
  return status !== 'removed';
}

export interface AssignableMember { readonly member: SupervisionMember; readonly name: string; readonly status: SupervisionMemberStatus; readonly busy: boolean; readonly available: boolean; }

export function memberBusyWithTasks(snapshot: SupervisionSnapshot, name: string, exceptTaskId?: string): boolean {
  return snapshot.tasks.some(task => taskAssigneeName(task) === name && task.id !== exceptTaskId && (task.status === 'claimed' || task.status === 'in_progress'));
}

/** Members that can own open work. Removed members and the captain are excluded. Current workload is reported for disable/explanation. */
export function assignableMembers(snapshot: SupervisionSnapshot, forTaskId?: string): AssignableMember[] {
  return snapshot.members
    .filter(member => member && typeof member.name === 'string' && member.name !== '' && member.name !== 'captain' && memberStatusOf(snapshot, member) !== 'removed')
    .map(member => {
      const status = memberStatusOf(snapshot, member);
      const busy = memberBusyWithTasks(snapshot, member.name, forTaskId);
      return { member, name: member.name, status, busy, available: !busy && status !== 'paused' && status !== 'stopping' };
    });
}

export function canPauseOrResume(member: SupervisionMember): boolean { return member.status !== 'removed'; }

export function reviewBadge(task: SupervisionTask): SupervisionReviewBadge | undefined {
  const review = task.humanReview;
  if (review && review.state === 'rework_requested') return 'rework';
  if (review && review.state === 'accepted' && task.status === 'completed') return 'accepted';
  if (review && (review.required === true || review.state === 'pending')) return 'pending';
  return undefined;
}

export function normalizeReviewState(task: SupervisionTask): 'pending' | 'accepted' | 'rework_requested' | undefined {
  const state = task.humanReview?.state;
  if (state === 'pending' || state === 'accepted' || state === 'rework_requested') return state;
  if (task.humanReview?.required === true) return 'pending';
  return undefined;
}

export function verdictAllowsAcceptance(task: SupervisionTask): boolean {
  const verdict = typeof task.verdict === 'string' ? task.verdict.trim() : '';
  return verdict === '' || verdict === 'pass';
}

export function canAcceptTask(task: SupervisionTask): boolean {
  return task.status === 'completed' && normalizeReviewState(task) !== 'accepted' && verdictAllowsAcceptance(task);
}

export function canRequestRework(task: SupervisionTask): boolean { return task.status === 'completed'; }
export function canEditTaskResult(task: SupervisionTask): boolean { return task.status === 'completed'; }
export function canEditTaskPriority(task: SupervisionTask): boolean { return !task.reassigning; }
/** Subject, description, dependencies and review flag may change only before an attempt starts. */
export function canEditTaskContent(task: SupervisionTask): boolean { return !task.reassigning && task.status === 'pending'; }
export function canReassignTask(task: SupervisionTask): boolean { return !task.reassigning && (task.status === 'pending' || task.status === 'claimed' || task.status === 'in_progress'); }
export function canRevokeTask(task: SupervisionTask): boolean { return !task.reassigning && (task.status === 'claimed' || task.status === 'in_progress' || (task.status === 'pending' && taskAssigneeName(task) !== undefined)); }

export function directDependents(tasks: readonly SupervisionTask[], taskId: string): SupervisionTask[] {
  return tasks.filter(task => task.id !== taskId && task.dependencies.includes(taskId));
}

export function canDeleteTask(snapshot: SupervisionSnapshot, task: SupervisionTask): boolean {
  return task.status === 'pending' && !task.reassigning && !(typeof task.attemptId === 'string' && task.attemptId !== '') && directDependents(snapshot.tasks, task.id).length === 0;
}

export function reviewArchiveCount(task: SupervisionTask): number {
  return (Array.isArray(task.humanReview?.history) ? task.humanReview!.history!.length : 0) + (Array.isArray(task.humanReview?.edits) ? task.humanReview!.edits!.length : 0);
}

export function defaultSelectedTask(tasks: readonly SupervisionTask[]): string | undefined {
  const preferred = tasks.find(task => task.status === 'completed' && reviewBadge(task) === 'pending') ?? tasks.find(task => task.status === 'in_progress') ?? tasks.find(task => task.status === 'claimed') ?? tasks[0];
  return preferred?.id;
}

export interface SupervisionFilters { readonly query: string; readonly state: string; readonly assignee: string; readonly criticalOnly: boolean; }
export const EMPTY_SUPERVISION_FILTERS: SupervisionFilters = { query: '', state: '', assignee: '', criticalOnly: false };

export function hasActiveFilters(filters: SupervisionFilters): boolean {
  return filters.query.trim() !== '' || filters.state !== '' || filters.assignee !== '' || filters.criticalOnly;
}

export function filterSupervisionTasks(tasks: readonly SupervisionTask[], snapshot: SupervisionSnapshot, analysis: TaskGraphAnalysis, filters: SupervisionFilters): SupervisionTask[] {
  const query = filters.query.trim().toLowerCase();
  return tasks.filter(task => {
    const state = normalizeTaskState(task, snapshot.readiness);
    if (filters.state !== '' && state !== filters.state) return false;
    const assignee = taskAssigneeName(task);
    if (filters.assignee === UNASSIGNED_FILTER) { if (assignee !== undefined) return false; }
    else if (filters.assignee !== '' && assignee !== filters.assignee) return false;
    if (filters.criticalOnly && analysis.byId[task.id]?.onCriticalPath !== true) return false;
    if (query !== '') {
      const haystack = [task.id, task.subject, assignee ?? '', task.description ?? ''].join(' ').toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

export function filterAssigneeOptions(tasks: readonly SupervisionTask[]): string[] {
  const names = new Set<string>();
  for (const task of tasks) { const name = taskAssigneeName(task); if (name !== undefined) names.add(name); }
  return [...names].sort((a, b) => a.localeCompare(b));
}

export interface DagPosition { readonly id: string; readonly level: number; readonly row: number; readonly x: number; readonly y: number; }
export interface DagVisibleEdge { readonly from: string; readonly to: string; readonly critical: boolean; readonly path: string; }
export interface DagLayout { readonly nodes: DagPosition[]; readonly edges: DagVisibleEdge[]; readonly width: number; readonly height: number; }

/** Longest-path levels over the full graph so filtering does not make cards jump between columns. */
export function computeTaskLevels(tasks: readonly SupervisionTask[]): Map<string, number> {
  const levels = new Map<string, number>();
  const byId = new Map<string, SupervisionTask>();
  for (const task of tasks) { if (!byId.has(task.id)) { byId.set(task.id, task); levels.set(task.id, 0); } }
  const limit = Math.max(0, byId.size - 1);
  for (let pass = 0; pass < byId.size; pass += 1) {
    let changed = false;
    for (const task of byId.values()) {
      let level = levels.get(task.id) ?? 0;
      for (const dep of task.dependencies) {
        if (!byId.has(dep) || dep === task.id) continue;
        level = Math.max(level, (levels.get(dep) ?? 0) + 1);
      }
      const capped = Math.min(level, limit);
      if (capped !== (levels.get(task.id) ?? 0)) { levels.set(task.id, capped); changed = true; }
    }
    if (!changed) break;
  }
  return levels;
}

export function edgePath(from: DagPosition, to: DagPosition): string {
  const x1 = from.x + SUPERVISION_NODE_WIDTH;
  const y1 = from.y + SUPERVISION_NODE_HEIGHT / 2;
  const x2 = to.x;
  const y2 = to.y + SUPERVISION_NODE_HEIGHT / 2;
  const dx = Math.max(28, Math.abs(x2 - x1) * 0.5);
  return 'M ' + x1 + ' ' + y1 + ' C ' + (x1 + dx) + ' ' + y1 + ', ' + (x2 - dx) + ' ' + y2 + ', ' + x2 + ' ' + y2;
}

export function computeDagLayout(allTasks: readonly SupervisionTask[], visibleTasks: readonly SupervisionTask[], analysis: TaskGraphAnalysis): DagLayout {
  const levels = computeTaskLevels(allTasks);
  const byLevel = new Map<number, SupervisionTask[]>();
  for (const task of visibleTasks) {
    const level = levels.get(task.id) ?? 0;
    const list = byLevel.get(level) ?? [];
    list.push(task);
    byLevel.set(level, list);
  }
  const PAD_X = 20; const PAD_Y = 18; const GAP_X = 56; const GAP_Y = 22;
  const nodes: DagPosition[] = [];
  const position = new Map<string, DagPosition>();
  let maxLevel = 0; let maxRows = 0;
  for (const [level, list] of [...byLevel.entries()].sort((a, b) => a[0] - b[0])) {
    maxLevel = Math.max(maxLevel, level); maxRows = Math.max(maxRows, list.length);
    list.forEach((task, row) => {
      const pos: DagPosition = { id: task.id, level, row, x: PAD_X + level * (SUPERVISION_NODE_WIDTH + GAP_X), y: PAD_Y + row * (SUPERVISION_NODE_HEIGHT + GAP_Y) };
      nodes.push(pos); position.set(task.id, pos);
    });
  }
  if (nodes.length === 0) return { nodes, edges: [], width: 0, height: 0 };
  const criticalEdges = new Set(analysis.criticalEdges.map(edge => edge.from + '\u0000' + edge.to));
  const seenEdges = new Set<string>();
  const edges: DagVisibleEdge[] = [];
  for (const task of visibleTasks) {
    const to = position.get(task.id); if (!to) continue;
    for (const dep of task.dependencies) {
      const from = position.get(dep); if (!from) continue;
      const key = dep + '\u0000' + task.id; if (seenEdges.has(key)) continue; seenEdges.add(key);
      edges.push({ from: dep, to: task.id, critical: criticalEdges.has(key), path: edgePath(from, to) });
    }
  }
  return {
    nodes, edges,
    width: PAD_X * 2 + (maxLevel + 1) * SUPERVISION_NODE_WIDTH + maxLevel * GAP_X,
    height: PAD_Y * 2 + maxRows * SUPERVISION_NODE_HEIGHT + Math.max(0, maxRows - 1) * GAP_Y,
  };
}

export function stateLabelKey(state: SupervisionDisplayState): string { return 'sup.state.' + state; }
export function priorityText(priority: SupervisionPriority | undefined, tr: SupervisionTranslate): string {
  const value = priority ?? 'normal';
  const key = 'sup.priority.' + value; const text = tr(key); return text === key ? tr('sup.priority.normal') : text;
}
export function verdictText(verdict: string | undefined, tr: SupervisionTranslate): string {
  if (typeof verdict !== 'string' || verdict.trim() === '') return tr('sup.review.none');
  const key = 'sup.verdict.' + verdict.trim(); const text = tr(key); return text === key ? verdict : text;
}
export function reviewBadgeText(badge: SupervisionReviewBadge, tr: SupervisionTranslate): string { return tr('sup.graph.review.' + badge); }
export function reviewStateText(task: SupervisionTask, tr: SupervisionTranslate): string {
  const state = normalizeReviewState(task); return state === undefined ? tr('sup.review.none') : tr('sup.review.' + state);
}
export function memberStatusText(status: SupervisionMemberStatus, tr: SupervisionTranslate): string { return tr('sup.member.status.' + status); }

export function supervisionTime(ms: unknown, locale: string | undefined): string { return formatDateTime(ms, locale); }

export type SupervisionTone = 'success' | 'info' | 'warn' | 'danger';
export interface SupervisionOutcome { readonly tone: SupervisionTone; readonly text: string; readonly detail?: string; }

/** Success banners are derived only from the server's confirmed response fields. */
export function describedSupervisionOutcome(action: string, result: SupervisionActionResult, locale: string, tr: SupervisionTranslate): SupervisionOutcome {
  const revision = result.revision;
  const changed = result.changed !== false;
  if (action === 'message_member') {
    const name = result.memberName ?? '';
    const delivered = result.delivered === true && result.deliveryState !== 'queued';
    const lines: string[] = [tr(delivered ? 'sup.result.delivered' : 'sup.result.queued', { name, revision })];
    if (delivered && result.selectiveWake === true) lines.push(tr('sup.result.selectiveWake'));
    return { tone: delivered ? 'success' : 'warn', text: lines.join(' '), detail: deliveryDetail(result) };
  }
  if (!changed && action !== 'pause_member' && action !== 'resume_member') {
    const key = action === 'accept_task' ? 'sup.accept.already' : action === 'edit_task_result' ? 'sup.editResult.noChange' : action === 'reassign_task' ? 'sup.reassign.changedFalse' : action === 'revoke_task' ? 'sup.revoke.changedFalse' : action === 'delete_task' ? 'sup.delete.changedFalse' : action === 'request_rework' ? 'sup.rework.changedFalse' : 'sup.result.noChange';
    return { tone: 'info', text: action === 'accept_task' ? tr(key, { taskId: result.taskId ?? '', revision }) : tr(key, { revision }) };
  }
  const members = Array.isArray(result.wakeMembers) && result.wakeMembers.length > 0 ? result.wakeMembers.join(', ') : '';
  if (action === 'pause_member') {
    const name = result.memberName ?? '';
    if (result.quiescence === 'pending' || result.quiescence === 'error') return { tone: 'warn', text: tr('sup.result.pausePending', { name, revision }) };
    return { tone: 'success', text: tr('sup.result.pauseConfirmed', { name, revision }) };
  }
  if (action === 'resume_member') {
    const name = result.memberName ?? '';
    return { tone: 'success', text: tr('sup.result.resumed', { name, revision }), ...(members !== '' ? { detail: tr('sup.result.wake', { members }) } : {}) };
  }
  if (action === 'edit_task') return { tone: 'success', text: tr(canResultIsPriorityOnly(result) ? 'sup.edit.prioritySuccess' : 'sup.edit.success', { id: result.taskId ?? '', revision }) };
  if (action === 'add_task') return { tone: 'success', text: tr('sup.add.success', { id: result.taskId ?? '', revision }) };
  if (action === 'delete_task') return { tone: 'success', text: tr('sup.delete.success', { taskId: result.taskId ?? '', revision }) };
  if (action === 'reassign_task' || action === 'revoke_task') {
    const taskId = result.taskId ?? '';
    if (result.quiescence === 'pending' || result.quiescence === 'error') {
      return { tone: 'warn', text: tr(action === 'reassign_task' ? 'sup.reassign.pending' : 'sup.revoke.pending', { taskId, target: result.target ?? (typeof result.assignee === 'string' ? result.assignee : ''), revision }) };
    }
    const key = action === 'reassign_task' ? 'sup.reassign.success' : 'sup.revoke.success';
    return { tone: 'success', text: tr(key, { taskId, target: result.target ?? '', revision }), ...(members !== '' ? { detail: tr('sup.result.wake', { members }) } : {}) };
  }
  if (action === 'accept_task') return { tone: 'success', text: tr('sup.accept.success', { taskId: result.taskId ?? '', revision }), ...(members !== '' ? { detail: tr('sup.result.wake', { members }) } : {}) };
  if (action === 'request_rework') return { tone: 'success', text: tr('sup.rework.success', { taskId: result.taskId ?? '', revision }), ...(members !== '' ? { detail: tr('sup.result.wake', { members }) } : {}) };
  if (action === 'edit_task_result') return { tone: 'success', text: tr('sup.editResult.success', { taskId: result.taskId ?? '', revision }) };
  return { tone: 'success', text: tr('sup.result.noChange', { revision }) };
}

function canResultIsPriorityOnly(result: SupervisionActionResult): boolean {
  return Array.isArray(result.fields) && result.fields.length === 1 && result.fields[0] === 'priority';
}

function deliveryDetail(result: SupervisionActionResult): string | undefined {
  const bits: string[] = [];
  if (typeof result.messageId === 'string' && result.messageId !== '') bits.push('messageId=' + result.messageId);
  if (typeof result.revision === 'number') bits.push('revision=' + result.revision);
  return bits.length > 0 ? bits.join(' · ') : undefined;
}

/** After a refused action that may have partially changed server state, close the stale dialog and refetch. */
export function shouldCloseDialogAfterError(error: unknown): boolean {
  const code = error instanceof DashboardApiError ? error.code : '';
  return code === 'supervision_revision_conflict' || code === 'member_pause_incomplete' || code === 'member_reassign_incomplete' || code === 'idempotency_conflict';
}

/** Local field checks that mirror the documented limits without substituting for the server. */
export function validateRequired(value: string, max?: number): 'required' | 'tooLong' | undefined {
  if (typeof value !== 'string' || value.trim() === '') return 'required';
  if (max !== undefined && [...value].length > max) return 'tooLong';
  return undefined;
}

export function validateOptional(value: string, max: number): 'tooLong' | undefined {
  return [...value].length > max ? 'tooLong' : undefined;
}

export function normalizedLocale(locale: string | undefined): 'vi' | 'en' | 'zh' { return normalizeSupervisionLocale(locale); }
export function supervisionMessageForLocale(locale: string | undefined, key: string, params?: Readonly<Record<string, string | number>>): string { return supervisionMessage(locale, key, params); }
