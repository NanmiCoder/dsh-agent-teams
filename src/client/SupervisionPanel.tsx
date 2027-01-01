/** Direct human supervision: live DAG, roster actions, direct messages and human review controls. Server-confirmed outcomes only. */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import css from './Supervision.module.css';
import { SupervisionGraph } from './SupervisionGraph.tsx';
import {
  fetchSupervisionState, runSupervisionAction,
  type SupervisionActionFields, type SupervisionActionName, type SupervisionActionResult,
  type SupervisionMember, type SupervisionPriority, type SupervisionSnapshot, type SupervisionTask,
} from './supervision-api.ts';
import {
  analyzeSupervisionGraph, assignableMembers, canAcceptTask, canDeleteTask, canEditTaskContent, canEditTaskPriority,
  canEditTaskResult, canPauseOrResume, canReassignTask, canRequestRework, canRevokeTask, createSupervisionRequestIds,
  defaultSelectedTask, describedSupervisionOutcome, directDependents, EMPTY_SUPERVISION_FILTERS,
  memberIsActive, memberStatusOf, memberStatusText, normalizeReviewState, normalizedLocale, normalizeSnapshot, normalizeSupervisionTasks, normalizeTaskState, reviewStateText,
  priorityText, reviewArchiveCount, reviewBadge, shouldCloseDialogAfterError, shouldRetainRequestId, supervisionErrorInfo,
  supervisionTime, taskAssigneeName, validateOptional, validateRequired, verdictAllowsAcceptance, verdictText,
  type SupervisionErrorInfo, type SupervisionTone, SUPERVISION_PRIORITIES,
} from './supervision-model.ts';
import { supervisionTranslator, type SupervisionTranslate } from './supervision-locales.ts';

const CAPTAIN_RECIPIENT = 'captain';
const MAX_SUBJECT = 300;
const MAX_DESCRIPTION = 8000;
const MAX_REASON = 2000;
const MAX_MESSAGE = 100000;
const MAX_NOTE = 4000;
const MAX_OUTPUT = 200000;

interface MemberDialog { kind: 'pause' | 'resume'; baseRevision: number; memberName: string; memberLabel: string; reason: string; }
interface ComposeDialog { kind: 'compose'; recipient: string; content: string; }
interface AddDialog { kind: 'add'; baseRevision: number; subject: string; description: string; assignee: string; dependencies: string[]; priority: SupervisionPriority; requiresReview: boolean; }
interface EditDialog { kind: 'edit'; baseRevision: number; taskId: string; priorityOnly: boolean; subject: string; description: string; priority: SupervisionPriority; dependencies: string[]; requiresReview: boolean; }
interface ConfirmDialog { kind: 'reassign' | 'revoke' | 'delete' | 'accept' | 'rework' | 'editResult'; baseRevision: number; taskId: string; task: SupervisionTask; assignee: string; reason: string; note: string; output: string; }
type SupervisionDialog = MemberDialog | ComposeDialog | AddDialog | EditDialog | ConfirmDialog;
type SupervisionDialogKind = SupervisionDialog['kind'];
interface SupervisionNotice { tone: SupervisionTone; error: boolean; text: string; detail?: string; }

const PRIORITY_TONE: Readonly<Record<SupervisionPriority, SupervisionTone>> = { low: 'info', normal: 'info', high: 'warn', urgent: 'danger' };
const STATE_TONE: Readonly<Record<string, SupervisionTone>> = { open: 'success', running: 'info', claimed: 'info', blocked: 'warn', completed: 'success', failed: 'danger', cancelled: 'info', unknown: 'info', paused: 'warn', stopping: 'warn', working: 'info', idle: 'info', removed: 'info', accepted: 'success', rework: 'danger', pending: 'warn' };

function resultTone(tone: SupervisionTone): SupervisionTone { return tone; }

function fieldErrorMessage(tr: SupervisionTranslate, code: 'required' | 'tooLong' | 'member' | 'target', max?: number): string {
  if (code === 'required') return tr('sup.validation.required');
  if (code === 'tooLong') return tr('sup.validation.tooLong', { max: max ?? 0 });
  if (code === 'member') return tr('sup.validation.member');
  return tr('sup.validation.target');
}
function requiredMessage(value: string, max: number, tr: SupervisionTranslate): string | undefined {
  const problem = validateRequired(value.trim(), max);
  return problem ? fieldErrorMessage(tr, problem, max) : undefined;
}
function optionalMessage(value: string, max: number, tr: SupervisionTranslate): string | undefined {
  const problem = validateOptional(value, max);
  return problem ? fieldErrorMessage(tr, problem, max) : undefined;
}
function positive(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) && value > 0; }
function resultRevision(result: SupervisionActionResult, fallback: number): number { return typeof result.revision === 'number' && Number.isFinite(result.revision) ? result.revision : fallback; }

/** Server outcomes update the revision and then refetch the authoritative snapshot; drafts never claim success locally. */
export function SupervisionPanel({ workspaceSessionId, teamId, locale, lifecycleState = 'live' }: {
  readonly workspaceSessionId?: string;
  readonly teamId: string;
  readonly locale: string;
  readonly lifecycleState?: string;
}) {
  const sessionId = typeof workspaceSessionId === 'string' ? workspaceSessionId.trim() : '';
  const canUse = sessionId !== '' && lifecycleState === 'live';
  const tr = useMemo(() => supervisionTranslator(locale), [locale]);
  const rawId = useId();
  const baseId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const titleId = 'sup-title-' + baseId;
  const dialogTitleId = 'sup-dialog-title-' + baseId;
  const fieldId = (name: string) => 'sup-dialog-' + baseId + '-' + name;
  const [snapshot, setSnapshot] = useState<SupervisionSnapshot | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(undefined);
  const [refreshError, setRefreshError] = useState<SupervisionErrorInfo | undefined>(undefined);
  const [selectedTaskId, setSelectedTaskId] = useState<string | undefined>(undefined);
  const [dialog, setDialog] = useState<SupervisionDialog | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Readonly<Record<string, string>>>({});
  const [dialogError, setDialogError] = useState<SupervisionErrorInfo | undefined>(undefined);
  const [notice, setNotice] = useState<SupervisionNotice | undefined>(undefined);
  const snapshotRef = useRef<SupervisionSnapshot | undefined>(undefined);
  const mountedRef = useRef(true);
  const loadRef = useRef<(() => Promise<void>) | undefined>(undefined);
  const seqRef = useRef(0);
  const inFlightRef = useRef(false);
  const requestIdsRef = useRef(createSupervisionRequestIds());
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const dialogErrorRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const focusOutcomeRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!canUse) {
      snapshotRef.current = undefined;
      setSnapshot(undefined);
      setLoading(false);
      setRefreshing(false);
      setLoadError(undefined);
      setRefreshError(undefined);
      setDialog(undefined);
      setNotice(undefined);
      setSelectedTaskId(undefined);
      return undefined;
    }
    let cancelled = false;
    const controller = new AbortController();
    seqRef.current += 1;
    inFlightRef.current = false;
    snapshotRef.current = undefined;
    setSnapshot(undefined);
    setLoading(true);
    setRefreshing(false);
    setLoadError(undefined);
    setRefreshError(undefined);
    setSelectedTaskId(undefined);
    setDialog(undefined);
    setNotice(undefined);
    setBusy(false);
    setDialogError(undefined);
    setFieldErrors({});
    requestIdsRef.current = createSupervisionRequestIds();

    const load = async (kind: 'initial' | 'manual' | 'auto'): Promise<void> => {
      if (cancelled) return;
      if (kind === 'auto' && inFlightRef.current) return;
      inFlightRef.current = true;
      const seq = ++seqRef.current;
      if (kind === 'manual') setRefreshing(true);
      try {
        const raw = await fetchSupervisionState(sessionId, teamId, { signal: controller.signal });
        if (cancelled || seq !== seqRef.current) return;
        const normalized = normalizeSnapshot(raw);
        snapshotRef.current = normalized;
        setSnapshot(normalized);
        setLoadError(undefined);
        setRefreshError(undefined);
      } catch (error: unknown) {
        if (cancelled || seq !== seqRef.current || controller.signal.aborted) return;
        if (snapshotRef.current !== undefined) setRefreshError(supervisionErrorInfo(error, locale));
        else setLoadError(error);
      } finally {
        if (!cancelled && seq === seqRef.current) {
          inFlightRef.current = false;
          setLoading(false);
          setRefreshing(false);
        }
      }
    };
    loadRef.current = () => load('manual');
    void load('initial');
    const timer = window.setInterval(() => { void load('auto'); }, 10000);
    const onFocus = () => { void load('auto'); };
    const onVisibility = () => { if (document.visibilityState === 'visible') void load('auto'); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      if (loadRef.current) loadRef.current = undefined;
    };
    // locale changes only the wording of errors; do not refetch on locale switch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canUse, sessionId, teamId]);

  const tasks = useMemo(() => (snapshot ? normalizeSupervisionTasks(snapshot) : []), [snapshot]);
  const analysis = useMemo(() => (snapshot ? analyzeSupervisionGraph(snapshot) : undefined), [snapshot]);

  useEffect(() => {
    if (!snapshot || tasks.length === 0) { if (selectedTaskId !== undefined) setSelectedTaskId(undefined); return; }
    if (selectedTaskId !== undefined && tasks.some(task => task.id === selectedTaskId)) return;
    setSelectedTaskId(defaultSelectedTask(tasks));
  }, [snapshot, tasks, selectedTaskId]);

  let dialogKey = '';
  if (dialog) {
    if (dialog.kind === 'compose') dialogKey = 'compose';
    else if (dialog.kind === 'add') dialogKey = 'add';
    else if (dialog.kind === 'edit') dialogKey = 'edit:' + dialog.taskId;
    else if (dialog.kind === 'pause' || dialog.kind === 'resume') dialogKey = dialog.kind + ':' + dialog.memberName;
    else dialogKey = dialog.kind + ':' + (dialog as ConfirmDialog).taskId;
  }

  useEffect(() => {
    if (dialog) return;
    const target = previousFocusRef.current;
    previousFocusRef.current = null;
    if (target && target.isConnected) target.focus();
  }, [dialogKey]);

  useEffect(() => {
    if (!dialog) return undefined;
    const timer = window.setTimeout(() => {
      const root = dialogRef.current;
      if (!root) return;
      const preferred = root.querySelector<HTMLElement>('[data-autofocus]') ?? root.querySelector<HTMLElement>('input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])');
      preferred?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [dialogKey]);

  useEffect(() => {
    if (dialogError && dialog) dialogErrorRef.current?.focus();
  }, [dialogError, dialog]);

  useEffect(() => {
    if (!notice || dialog || !focusOutcomeRef.current) return;
    focusOutcomeRef.current = false;
    panelRef.current?.querySelector<HTMLElement>('[data-sup-notice] button')?.focus();
  }, [notice, dialog]);

  function openDialog(next: SupervisionDialog, trigger?: HTMLElement | null): void {
    previousFocusRef.current = trigger ?? (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setFieldErrors({});
    setDialogError(undefined);
    setNotice(undefined);
    setDialog(next);
  }
  function closeDialog(): void {
    if (busy) return;
    setDialog(undefined);
    setFieldErrors({});
    setDialogError(undefined);
  }
  function updateDialog(patch: Readonly<Record<string, unknown>>): void {
    setDialogError(undefined);
    setDialog(previous => (previous ? ({ ...previous, ...patch } as SupervisionDialog) : previous));
  }
  function updateField(name: string, value: unknown): void {
    updateDialog({ [name]: value });
    setFieldErrors(previous => {
      if (!(name in previous)) return previous;
      const next = { ...previous };
      delete next[name];
      return next;
    });
  }
  function toggleDependency(id: string): void {
    setDialog(previous => {
      if (!previous || (previous.kind !== 'add' && previous.kind !== 'edit')) return previous;
      const exists = previous.dependencies.includes(id);
      const dependencies = exists ? previous.dependencies.filter(item => item !== id) : [...previous.dependencies, id];
      return { ...previous, dependencies };
    });
    setDialogError(undefined);
  }

  async function submitDialog(): Promise<void> {
    if (!dialog || busy || !snapshot) return;
    const errors: Record<string, string> = {};
    let action: SupervisionActionName = 'message_member';
    let fields: SupervisionActionFields = {};
    const collect = (name: string, message: string | undefined) => { if (message) errors[name] = message; };
    switch (dialog.kind) {
      case 'pause':
      case 'resume': {
        collect('reason', optionalMessage(dialog.reason, MAX_REASON, tr));
        action = dialog.kind === 'pause' ? 'pause_member' : 'resume_member';
        fields = { expectedRevision: dialog.baseRevision, memberName: dialog.memberName, ...(dialog.reason.trim() !== '' ? { reason: dialog.reason.trim() } : {}) };
        break;
      }
      case 'compose': {
        const known = dialog.recipient === CAPTAIN_RECIPIENT || snapshot.members.some(member => member.name === dialog.recipient && member.status !== 'removed');
        if (!known) collect('recipient', fieldErrorMessage(tr, 'member'));
        if (dialog.content.trim() === '') collect('content', fieldErrorMessage(tr, 'required'));
        else if (dialog.content.length > MAX_MESSAGE) collect('content', fieldErrorMessage(tr, 'tooLong', MAX_MESSAGE));
        action = 'message_member';
        fields = { memberName: dialog.recipient, content: dialog.content };
        break;
      }
      case 'add': {
        collect('subject', requiredMessage(dialog.subject, MAX_SUBJECT, tr));
        collect('description', optionalMessage(dialog.description, MAX_DESCRIPTION, tr));
        const eligible = assignableMembers(snapshot);
        if (dialog.assignee !== '' && !eligible.some(entry => entry.name === dialog.assignee && entry.available)) collect('assignee', fieldErrorMessage(tr, 'target'));
        action = 'add_task';
        fields = { expectedRevision: dialog.baseRevision, subject: dialog.subject.trim(), ...(dialog.description.trim() !== '' ? { description: dialog.description.trim() } : {}), ...(dialog.assignee !== '' ? { assignee: dialog.assignee } : {}), dependencies: [...dialog.dependencies], priority: dialog.priority, requiresReview: dialog.requiresReview };
        break;
      }
      case 'edit': {
        action = 'edit_task';
        if (dialog.priorityOnly) {
          fields = { expectedRevision: dialog.baseRevision, taskId: dialog.taskId, priority: dialog.priority };
        } else {
          collect('subject', requiredMessage(dialog.subject, MAX_SUBJECT, tr));
          collect('description', optionalMessage(dialog.description, MAX_DESCRIPTION, tr));
          fields = { expectedRevision: dialog.baseRevision, taskId: dialog.taskId, subject: dialog.subject.trim(), description: dialog.description.trim() !== '' ? dialog.description.trim() : null, priority: dialog.priority, dependencies: dialog.dependencies.filter(id => id !== dialog.taskId), requiresReview: dialog.requiresReview };
        }
        break;
      }
      case 'reassign': {
        const eligible = assignableMembers(snapshot, dialog.taskId).filter(entry => entry.available && entry.name !== taskAssigneeName(dialog.task));
        if (dialog.assignee === '' || !eligible.some(entry => entry.name === dialog.assignee)) collect('assignee', fieldErrorMessage(tr, 'target'));
        collect('reason', optionalMessage(dialog.reason, MAX_REASON, tr));
        action = 'reassign_task';
        fields = { expectedRevision: dialog.baseRevision, taskId: dialog.taskId, assignee: dialog.assignee, ...(dialog.reason.trim() !== '' ? { reason: dialog.reason.trim() } : {}) };
        break;
      }
      case 'revoke': {
        collect('reason', optionalMessage(dialog.reason, MAX_REASON, tr));
        action = 'revoke_task';
        fields = { expectedRevision: dialog.baseRevision, taskId: dialog.taskId, ...(dialog.reason.trim() !== '' ? { reason: dialog.reason.trim() } : {}) };
        break;
      }
      case 'delete': {
        collect('reason', optionalMessage(dialog.reason, MAX_REASON, tr));
        action = 'delete_task';
        fields = { expectedRevision: dialog.baseRevision, taskId: dialog.taskId, ...(dialog.reason.trim() !== '' ? { reason: dialog.reason.trim() } : {}) };
        break;
      }
      case 'accept': {
        collect('note', optionalMessage(dialog.note, MAX_NOTE, tr));
        action = 'accept_task';
        fields = { expectedRevision: dialog.baseRevision, taskId: dialog.taskId, ...(dialog.note.trim() !== '' ? { note: dialog.note.trim() } : {}) };
        break;
      }
      case 'rework': {
        collect('note', requiredMessage(dialog.note, MAX_NOTE, tr));
        action = 'request_rework';
        fields = { expectedRevision: dialog.baseRevision, taskId: dialog.taskId, note: dialog.note.trim() };
        break;
      }
      case 'editResult': {
        if (dialog.output.trim() === '') collect('output', fieldErrorMessage(tr, 'required'));
        else if (dialog.output.length > MAX_OUTPUT) collect('output', fieldErrorMessage(tr, 'tooLong', MAX_OUTPUT));
        collect('note', optionalMessage(dialog.note, MAX_NOTE, tr));
        action = 'edit_task_result';
        fields = { expectedRevision: dialog.baseRevision, taskId: dialog.taskId, output: dialog.output, ...(dialog.note.trim() !== '' ? { note: dialog.note.trim() } : {}) };
        break;
      }
      default: return;
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      window.setTimeout(() => dialogRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(), 0);
      return;
    }
    const requestId = requestIdsRef.current.requestId(action, fields as unknown as Readonly<Record<string, unknown>>);
    setBusy(true);
    setDialogError(undefined);
    setNotice(undefined);
    try {
      const result = await runSupervisionAction(sessionId, teamId, action, { ...fields, requestId });
      if (!mountedRef.current) return;
      requestIdsRef.current.clear(action, fields as unknown as Readonly<Record<string, unknown>>);
      const outcome = describedSupervisionOutcome(action, result, locale, tr);
      const nextRevision = resultRevision(result, dialog.kind !== 'compose' ? dialog.baseRevision : snapshot.revision);
      const addedTaskId = dialog.kind === 'add' && typeof result.taskId === 'string' ? result.taskId : undefined;
      if (dialog.kind === 'delete' && result.taskId === selectedTaskId) setSelectedTaskId(undefined);
      focusOutcomeRef.current = true;
      setDialog(undefined);
      setFieldErrors({});
      setBusy(false);
      setNotice({ tone: resultTone(outcome.tone), error: false, text: outcome.text, ...(outcome.detail ? { detail: outcome.detail } : {}) });
      snapshotRef.current = snapshotRef.current ? { ...snapshotRef.current, revision: nextRevision } : snapshotRef.current;
      setSnapshot(previous => (previous ? { ...previous, revision: nextRevision } : previous));
      const refresh = loadRef.current;
      if (refresh) await refresh();
      if (addedTaskId !== undefined && mountedRef.current) setSelectedTaskId(addedTaskId);
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      if (!shouldRetainRequestId(error)) requestIdsRef.current.clear(action, fields as unknown as Readonly<Record<string, unknown>>);
      const info = supervisionErrorInfo(error, locale);
      if (shouldCloseDialogAfterError(error)) {
        focusOutcomeRef.current = true;
        setDialog(undefined);
        setFieldErrors({});
        setNotice({ tone: 'danger', error: true, text: info.text, detail: tr('sup.errorMeta', { code: info.code, status: info.status }) });
        const refresh = loadRef.current;
        if (refresh) await refresh();
      } else {
        setDialogError(info);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  function renderMembers(): ReactNode {
    if (!snapshot) return null;
    const assignable = assignableMembers(snapshot);
    const title = 'sup-members-title-' + baseId;
    const canAct = snapshot.phase === 'running' && !busy;
    return (
      <section className={css.section} aria-labelledby={title} data-sup-members>
        <div className={css.sectionHead}>
          <div className={css.sectionIntro}>
            <h3 id={title} className={css.sectionTitle}>{tr('sup.members.title')}</h3>
            <p className={css.hint} data-sup-members-count>{tr('sup.members.count', { count: snapshot.members.length })}</p>
          </div>
          {canAct && (
            <div className={css.sectionActions}>
              <button type="button" className={css.primaryButton} data-sup-compose-open onClick={event => openDialog({ kind: 'compose', recipient: CAPTAIN_RECIPIENT, content: '' }, event.currentTarget)}>{tr('sup.composer.title')}</button>
            </div>
          )}
        </div>
        {snapshot.members.length === 0 ? <p className={css.emptyBox} data-sup-members-empty>{tr('sup.members.empty')}</p> : (
          <div className={css.membersGrid}>
            {snapshot.members.map(member => {
              const status = memberStatusOf(snapshot, member);
              const removed = status === 'removed';
              const canAssign = assignable.some(entry => entry.name === member.name && entry.available);
              const meta: string[] = [];
              if (typeof member.role === 'string' && member.role !== '') meta.push(tr('sup.members.role', { role: member.role }));
              const model = [member.provider, member.model].filter(part => typeof part === 'string' && part !== '').join(' / ');
              if (model !== '') meta.push(model);
              const failure = typeof member.lastError === 'string' && member.lastError !== '' ? member.lastError : (typeof member.spawnError === 'string' && member.spawnError !== '' ? member.spawnError : undefined);
              return (
                <article key={member.id || member.name} className={css.memberCard} data-sup-member={member.name} data-member-status={status} data-sup-member-id={member.id}>
                  <div className={css.memberHead}>
                    <strong className={css.memberName}>{member.name}</strong>
                    <span className={css.pill} data-tone={STATE_TONE[status] ?? 'info'} data-sup-member-status>{memberStatusText(status, tr)}</span>
                  </div>
                  {meta.length > 0 && <div className={css.memberMeta}>{meta.map((entry, index) => <span key={index}>{entry}</span>)}</div>}
                  {member.paused && (
                    <div className={css.memberPausedInfo}>
                      {typeof member.pausedAt === 'number' && <span>{tr('sup.members.pausedSince', { time: supervisionTime(member.pausedAt, locale) })}</span>}
                      {typeof member.pauseReason === 'string' && member.pauseReason !== '' && <span>{tr('sup.members.pauseReason', { reason: member.pauseReason })}</span>}
                    </div>
                  )}
                  {failure && <p className={css.memberError} data-sup-member-error>{tr('sup.members.lastError', { error: failure })}</p>}
                  {canAct && !removed && (
                    <div className={css.memberActions}>
                      {canPauseOrResume(member) && member.paused && (
                        <button type="button" className={css.secondaryButton} data-sup-member-resume={member.name} onClick={event => openDialog({ kind: 'resume', baseRevision: snapshot.revision, memberName: member.name, memberLabel: member.name, reason: '' }, event.currentTarget)}>{tr('sup.members.resume')}</button>
                      )}
                      {canPauseOrResume(member) && !member.paused && status !== 'stopping' && (
                        <button type="button" className={css.secondaryButton} data-sup-member-pause={member.name} onClick={event => openDialog({ kind: 'pause', baseRevision: snapshot.revision, memberName: member.name, memberLabel: member.name, reason: '' }, event.currentTarget)}>{tr('sup.members.pause')}</button>
                      )}
                      <button type="button" className={css.secondaryButton} data-sup-member-message={member.name} onClick={event => openDialog({ kind: 'compose', recipient: member.name, content: '' }, event.currentTarget)}>{tr('sup.members.message')}</button>
                      {canAssign && (
                        <button type="button" className={css.secondaryButton} data-sup-member-assign={member.name} onClick={event => openDialog({ kind: 'add', baseRevision: snapshot.revision, subject: '', description: '', assignee: member.name, dependencies: [], priority: 'normal', requiresReview: false }, event.currentTarget)}>{tr('sup.members.assign')}</button>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    );
  }

  function renderResult(task: SupervisionTask): ReactNode {
    const review = task.humanReview;
    const output = typeof task.output === 'string' ? task.output : '';
    const show = task.status === 'completed' || task.status === 'failed' || output !== '' || review !== undefined;
    if (!show) return null;
    const state = normalizeReviewState(task);
    const badge = reviewBadge(task);
    const required = review?.required === true;
    const dependents = directDependents(tasks, task.id);
    const dependentNames = dependents.map(entry => '#' + entry.id + ' ' + entry.subject).join(', ');
    const archiveCount = reviewArchiveCount(task);
    const edits = Array.isArray(review?.edits) ? review.edits : [];
    const archived = Array.isArray(review?.history) ? review.history : [];
    const hasMeta = review !== undefined && (state !== undefined || typeof review.reviewedAt === 'number' || typeof review.reviewer === 'string' || typeof review.reviewNote === 'string');
    return (
      <section className={css.resultSection} aria-label={tr('sup.resultSection.title')} data-sup-result data-review-state={state ?? 'none'}>
        <div className={css.resultHead}>
          <h4 className={css.resultTitle}>{tr('sup.resultSection.title')}</h4>
          <span className={css.pill} data-tone={state === 'accepted' ? 'success' : state === 'rework_requested' ? 'danger' : state === 'pending' ? 'warn' : 'info'} data-sup-review-state>{state ? tr('sup.review.' + state) : tr('sup.review.none')}</span>
        </div>
        {output === '' && !hasMeta && <p className={css.hint} data-sup-result-none>{tr('sup.resultSection.none')}</p>}
        {output !== '' && (
          <div className={css.detailBlock}>
            <span className={css.resultBodyLabel}>{tr('sup.resultSection.outputLabel')}</span>
            <pre className={css.outputPre} data-sup-output>{task.output}</pre>
          </div>
        )}
        {(typeof task.verdict === 'string' && task.verdict !== '') && (
          <div className={css.detailPills}>
            <span className={css.detailMuted}>{tr('sup.resultSection.verdict')}</span>
            <span className={css.pill} data-tone={task.verdict === 'pass' ? 'success' : task.verdict === 'needs_revision' ? 'warn' : 'danger'} data-sup-verdict={task.verdict}>{verdictText(task.verdict, tr)}</span>
          </div>
        )}
        {hasMeta && (
          <div className={css.resultMetaGrid}>
            {typeof review?.reviewedAt === 'number' && <div className={css.resultMetaItem}><span className={css.resultMetaLabel}>{tr('sup.resultSection.reviewedAt')}</span><span>{supervisionTime(review.reviewedAt, locale)}</span></div>}
            {typeof review?.reviewer === 'string' && review.reviewer !== '' && <div className={css.resultMetaItem}><span className={css.resultMetaLabel}>{tr('sup.resultSection.reviewer')}</span><span>{review.reviewer}</span></div>}
            {typeof review?.reviewNote === 'string' && review.reviewNote !== '' && <div className={css.resultMetaItem}><span className={css.resultMetaLabel}>{tr('sup.resultSection.reviewNote')}</span><span data-sup-review-note>{review.reviewNote}</span></div>}
            {typeof review?.editedAt === 'number' && <div className={css.resultMetaItem}><span className={css.resultMetaLabel}>{tr('sup.resultSection.edited', { time: supervisionTime(review.editedAt, locale), by: review.editedBy ?? '' })}</span></div>}
            {typeof review?.lastEditNote === 'string' && review.lastEditNote !== '' && <div className={css.resultMetaItem}><span>{tr('sup.resultSection.editNote', { note: review.lastEditNote })}</span></div>}
          </div>
        )}
        {archiveCount > 0 && (
          <details className={css.disclosure} data-sup-review-archive>
            <summary>{tr('sup.resultSection.history', { count: archiveCount })}</summary>
            <div className={css.archiveList}>
              {edits.map((edit, index) => (
                <div className={css.archiveItem} key={'edit-' + index} data-review-edit>
                  <div className={css.archiveMeta}>{supervisionTime(edit.at, locale)} · {edit.by}{typeof edit.previousVerdict === 'string' && edit.previousVerdict !== '' ? ' · ' + verdictText(edit.previousVerdict, tr) : ''}</div>
                  {typeof edit.note === 'string' && edit.note !== '' && <p className={css.hint}>{tr('sup.resultSection.editNote', { note: edit.note })}</p>}
                  <pre className={css.outputPre + ' ' + css.inline}>{edit.previousOutput}</pre>
                </div>
              ))}
              {archived.map((item, index) => (
                <div className={css.archiveItem} key={'history-' + index} data-review-history>
                  <div className={css.archiveMeta}>
                    {typeof item.archivedAt === 'number' ? tr('sup.resultSection.archivedAt', { time: supervisionTime(item.archivedAt, locale) }) : ''}
                    {typeof item.archivedBy === 'string' && item.archivedBy !== '' ? ' · ' + tr('sup.resultSection.archivedBy', { by: item.archivedBy }) : ''}
                    {typeof item.reason === 'string' && item.reason !== '' ? ' · ' + item.reason : ''}
                  </div>
                  {typeof item.verdict === 'string' && item.verdict !== '' && <div className={css.detailPills}><span className={css.pill} data-tone={item.verdict === 'pass' ? 'success' : 'warn'}>{verdictText(item.verdict, tr)}</span></div>}
                  {typeof item.note === 'string' && item.note !== '' && <p className={css.hint}>{item.note}</p>}
                  {typeof item.output === 'string' && <pre className={css.outputPre + ' ' + css.inline}>{item.output}</pre>}
                </div>
              ))}
            </div>
          </details>
        )}
        {required && state === 'accepted' && <p className={css.hint} data-sup-already-accepted>{tr('sup.resultSection.alreadyAccepted')}</p>}
        {required && state !== 'accepted' && !verdictAllowsAcceptance(task) && (
          <p className={css.acceptBlocked} role="note" data-sup-accept-blocked>{tr('sup.resultSection.acceptBlocked', { verdict: verdictText(task.verdict, tr) })}</p>
        )}
        {required && state !== 'accepted' && <p className={css.gateHint} data-sup-gate-hint>{tr('sup.resultSection.gateHint')}</p>}
        {required && (
          dependents.length > 0
            ? <p className={css.hint} data-sup-downstream>{tr(state === 'accepted' ? 'sup.resultSection.downstream' : 'sup.resultSection.downstreamPending', { tasks: dependentNames })}</p>
            : <p className={css.hint} data-sup-downstream>{tr('sup.resultSection.noDownstream')}</p>
        )}
      </section>
    );
  }

  function renderDetail(): ReactNode {
    if (!snapshot) return null;
    if (!selectedTaskId) return tasks.length > 0 ? null : <p className={css.hint} data-sup-detail-empty>{tr('sup.detail.placeholder')}</p>;
    const task = tasks.find(item => item.id === selectedTaskId);
    if (!task) return <p className={css.hint} data-sup-detail-empty>{tr('sup.detail.placeholder')}</p>;
    const state = normalizeTaskState(task, snapshot.readiness);
    const badge = reviewBadge(task);
    const assignee = taskAssigneeName(task);
    const priority = task.priority ?? 'normal';
    const dependents = directDependents(tasks, task.id);
    const running = snapshot.phase === 'running';
    const title = 'sup-detail-title-' + baseId;
    const showEdit = canEditTaskPriority(task);
    const showReassign = canReassignTask(task);
    const showRevoke = canRevokeTask(task);
    const showDelete = canDeleteTask(snapshot, task);
    const showAccept = task.status === 'completed' && canAcceptTask(task);
    const showRework = canRequestRework(task);
    const showEditResult = canEditTaskResult(task);
    const count = [showEdit, showReassign, showRevoke, showDelete, showAccept, showRework, showEditResult].filter(Boolean).length;
    const base = snapshot.revision;
    return (
      <section className={css.section} aria-labelledby={title} data-sup-detail={task.id} data-sup-detail-state={state}>
        <div className={css.detailTop}>
          <div className={css.detailHeading}>
            <h3 id={title} className={css.sectionTitle}>{tr('sup.detail.heading', { id: task.id })}</h3>
            <div className={css.detailSubject} data-sup-detail-subject>{task.subject}</div>
            <div className={css.detailPills}>
              <span className={css.pill} data-tone={STATE_TONE[state] ?? 'info'} data-sup-detail-status>{tr('sup.state.' + state)}</span>
              {badge && <span className={css.pill} data-tone={badge === 'accepted' ? 'success' : badge === 'rework' ? 'danger' : 'warn'} data-sup-detail-review={badge}>{reviewStateText(task, tr)}</span>}
              {task.reassigning && <span className={css.pill} data-tone="warn">{tr('sup.reassigning')}</span>}
            </div>
          </div>
        </div>
        <dl className={css.detailGrid}>
          <div className={css.detailItem}><dt>{tr('sup.detail.assignee')}</dt><dd data-sup-detail-assignee>{assignee ?? tr('sup.detail.unassigned')}</dd></div>
          <div className={css.detailItem}><dt>{tr('sup.detail.priority')}</dt><dd><span className={css.pill} data-tone={PRIORITY_TONE[priority] ?? 'info'} data-sup-detail-priority={priority}>{priorityText(priority, tr)}</span></dd></div>
          {typeof task.attempt === 'number' && <div className={css.detailItem}><dt>{tr('sup.detail.attempt', { attempt: task.attempt })}</dt><dd></dd></div>}
          {typeof task.updatedAt === 'number' && <div className={css.detailItem}><dt>{tr('sup.detail.updated', { time: supervisionTime(task.updatedAt, locale) })}</dt><dd></dd></div>}
        </dl>
        <div className={css.detailGrid}>
          <div className={css.detailBlock}>
            <span className={css.detailBlockTitle}>{tr('sup.detail.dependencies')}</span>
            {task.dependencies.length === 0 ? <span className={css.detailMuted}>{tr('sup.detail.none')}</span> : (
              <div className={css.depList}>{task.dependencies.map(id => { const dep = tasks.find(item => item.id === id); return <span className={css.depChip} key={id}>#{id}{dep ? ' · ' + dep.subject : ''}</span>; })}</div>
            )}
          </div>
          <div className={css.detailBlock}>
            <span className={css.detailBlockTitle}>{tr('sup.detail.dependents')}</span>
            {dependents.length === 0 ? <span className={css.detailMuted}>{tr('sup.detail.none')}</span> : (
              <div className={css.depList}>{dependents.map(dep => <span className={css.depChip} key={dep.id}>#{dep.id} · {dep.subject}</span>)}</div>
            )}
          </div>
        </div>
        <div className={css.detailBlock}>
          <span className={css.detailBlockTitle}>{tr('sup.detail.description')}</span>
          <p className={css.detailDescription}>{typeof task.description === 'string' && task.description.trim() !== '' ? task.description : tr('sup.detail.noDescription')}</p>
        </div>
        {task.reassigning && <p className={css.handoffNote} data-sup-handoff>{tr('sup.detail.handoff')}</p>}
        {running && (
          <div className={css.actionsWrap}>
            {count > 0 && (
              <div className={css.actionsRow} data-sup-actions>
                {showEdit && (
                  <button type="button" className={css.secondaryButton} data-sup-action="edit" data-priority-only={canEditTaskContent(task) ? 'false' : 'true'} onClick={event => openDialog({ kind: 'edit', baseRevision: base, taskId: task.id, priorityOnly: !canEditTaskContent(task), subject: task.subject, description: task.description ?? '', priority, dependencies: [...task.dependencies], requiresReview: task.requiresReview === true }, event.currentTarget)}>{tr(canEditTaskContent(task) ? 'sup.action.edit' : 'sup.action.editPriorityOnly')}</button>
                )}
                {showReassign && (
                  <button type="button" className={css.secondaryButton} data-sup-action="reassign" onClick={event => openDialog({ kind: 'reassign', baseRevision: base, taskId: task.id, task, assignee: '', reason: '', note: '', output: '' }, event.currentTarget)}>{tr(assignee ? 'sup.action.reassign' : 'sup.action.assign')}</button>
                )}
                {showRevoke && (
                  <button type="button" className={css.warnButton} data-sup-action="revoke" onClick={event => openDialog({ kind: 'revoke', baseRevision: base, taskId: task.id, task, assignee: '', reason: '', note: '', output: '' }, event.currentTarget)}>{tr('sup.action.revoke')}</button>
                )}
                {showAccept && (
                  <button type="button" className={css.successButton} data-sup-action="accept" onClick={event => openDialog({ kind: 'accept', baseRevision: base, taskId: task.id, task, assignee: '', reason: '', note: '', output: '' }, event.currentTarget)}>{tr('sup.action.accept')}</button>
                )}
                {showRework && (
                  <button type="button" className={css.warnButton} data-sup-action="rework" onClick={event => openDialog({ kind: 'rework', baseRevision: base, taskId: task.id, task, assignee: '', reason: '', note: '', output: '' }, event.currentTarget)}>{tr('sup.action.rework')}</button>
                )}
                {showEditResult && (
                  <button type="button" className={css.secondaryButton} data-sup-action="editResult" onClick={event => openDialog({ kind: 'editResult', baseRevision: base, taskId: task.id, task, assignee: '', reason: '', note: '', output: task.output ?? '' }, event.currentTarget)}>{tr('sup.action.editResult')}</button>
                )}
                {showDelete && (
                  <button type="button" className={css.dangerButton} data-sup-action="delete" onClick={event => openDialog({ kind: 'delete', baseRevision: base, taskId: task.id, task, assignee: '', reason: '', note: '', output: '' }, event.currentTarget)}>{tr('sup.action.delete')}</button>
                )}
              </div>
            )}
            {task.status === 'pending' && !task.reassigning && !showDelete && <p className={css.actionNote} data-sup-delete-disabled>{tr('sup.detail.deleteDisabled')}</p>}
            {!task.reassigning && canEditTaskContent(task) && <p className={css.actionNote}>{tr('sup.detail.pendingEditNote')}</p>}
            {!task.reassigning && !canEditTaskContent(task) && <p className={css.actionNote}>{tr('sup.detail.activeEditNote')}</p>}
            {count === 0 && <p className={css.actionNote} data-sup-no-actions>{tr('sup.detail.noActions')}</p>}
          </div>
        )}
        {renderResult(task)}
      </section>
    );
  }

  function renderDialog(): ReactNode {
    if (!dialog || !snapshot) return null;
    const kind = dialog.kind;
    let title = '';
    let body = '';
    let wide = false;
    let workingText = tr('sup.action.working');
    if (kind === 'pause') { title = tr('sup.memberPause.title', { name: dialog.memberLabel }); body = tr('sup.memberPause.body'); workingText = tr('sup.memberPause.working'); }
    else if (kind === 'resume') { title = tr('sup.memberResume.title', { name: dialog.memberLabel }); body = tr('sup.memberResume.body'); workingText = tr('sup.memberResume.working'); }
    else if (kind === 'compose') { title = tr('sup.composer.title'); body = tr('sup.composer.subtitle'); wide = true; workingText = tr('sup.composer.sending'); }
    else if (kind === 'add') { title = tr('sup.add.title'); body = tr('sup.add.effect'); wide = true; workingText = tr('sup.add.working'); }
    else if (kind === 'edit') { title = dialog.priorityOnly ? tr('sup.edit.priorityOnlyTitle', { id: dialog.taskId }) : tr('sup.edit.title', { id: dialog.taskId }); body = tr('sup.edit.effect'); wide = true; workingText = tr('sup.edit.working'); }
    else if (kind === 'reassign') { title = tr('sup.reassign.title', { id: dialog.taskId }); body = tr('sup.reassign.body'); wide = true; workingText = tr('sup.reassign.working'); }
    else if (kind === 'revoke') { title = tr('sup.revoke.title', { id: dialog.taskId }); body = tr('sup.revoke.body'); wide = true; workingText = tr('sup.revoke.working'); }
    else if (kind === 'delete') { title = tr('sup.delete.title', { id: dialog.taskId }); body = tr('sup.delete.body', { subject: dialog.task.subject }); wide = true; workingText = tr('sup.delete.working'); }
    else if (kind === 'accept') { title = tr('sup.accept.title', { id: dialog.taskId }); body = tr('sup.accept.body'); wide = true; workingText = tr('sup.accept.working'); }
    else if (kind === 'rework') { title = tr('sup.rework.title', { id: dialog.taskId }); body = tr('sup.rework.body'); wide = true; workingText = tr('sup.rework.working'); }
    else if (kind === 'editResult') { title = tr('sup.editResult.title', { id: dialog.taskId }); body = tr('sup.editResult.body'); wide = true; workingText = tr('sup.editResult.working'); }
    let submitLabel = workingText;
    if (!busy) {
      if (kind === 'pause') submitLabel = tr('sup.memberPause.confirm');
      else if (kind === 'resume') submitLabel = tr('sup.memberResume.confirm');
      else if (kind === 'compose') submitLabel = tr('sup.composer.send');
      else if (kind === 'add') submitLabel = tr('sup.action.addTask');
      else if (kind === 'edit') submitLabel = tr('sup.action.saveEdit');
      else if (kind === 'reassign') submitLabel = tr('sup.action.confirmReassign');
      else if (kind === 'revoke') submitLabel = tr('sup.action.confirmRevoke');
      else if (kind === 'delete') submitLabel = tr('sup.action.confirmDelete');
      else if (kind === 'accept') submitLabel = tr('sup.action.confirmAccept');
      else if (kind === 'rework') submitLabel = tr('sup.action.confirmRework');
      else if (kind === 'editResult') submitLabel = tr('sup.action.confirmEditResult');
    }
    const isTaskDialog = kind !== 'pause' && kind !== 'resume' && kind !== 'compose';
    const revisionMoved = isTaskDialog && dialog.baseRevision !== snapshot.revision;
    const reviewedTask = kind === 'accept' || kind === 'rework' || kind === 'editResult' ? dialog.task : undefined;
    const reviewWasAccepted = reviewedTask !== undefined && (normalizeReviewState(reviewedTask) === 'accepted' || typeof reviewedTask.humanReview?.reviewedAt === 'number');
    const fieldError = (name: string) => fieldErrors[name] ? <p id={fieldId(name + '-error')} className={css.fieldError} role="alert" data-sup-field-error={name}>{fieldErrors[name]}</p> : null;
    const invalid = (name: string): true | undefined => (fieldErrors[name] ? true : undefined);
    const describedBy = (name: string, hintName?: string) => [fieldErrors[name] ? fieldId(name + '-error') : '', hintName ? fieldId(hintName) : ''].filter(Boolean).join(' ') || undefined;
    function onDialogKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
      if (event.key === 'Escape') {
        if (busy) { event.preventDefault(); event.stopPropagation(); return; }
        event.preventDefault();
        event.stopPropagation();
        closeDialog();
        return;
      }
      if (event.key !== 'Tab') return;
      const root = dialogRef.current;
      if (!root) return;
      const focusable = Array.from(root.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])')).filter(element => element.getClientRects().length > 0);
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === root)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
    }
    const taskCandidates = (dialog.kind === 'add' || dialog.kind === 'edit') ? tasks.filter(task => dialog.kind !== 'edit' || task.id !== dialog.taskId) : [];
    const dialogWide = wide ? ' ' + css.dialogWide : '';
    return (
      <div className={css.scrim} data-sup-scrim onMouseDown={event => { if (event.target === event.currentTarget && !busy) closeDialog(); }}>
        <div ref={dialogRef} className={css.dialog + dialogWide} role="dialog" aria-modal="true" aria-labelledby={dialogTitleId} aria-describedby={fieldId('body')} aria-busy={busy} data-sup-dialog={kind} tabIndex={-1} onKeyDown={onDialogKeyDown}>
          <div className={css.dialogHead}>
            <h3 id={dialogTitleId} className={css.dialogTitle}>{title}</h3>
            <button type="button" className={css.dialogClose} aria-label={tr('sup.dialog.close')} data-dialog-close disabled={busy} onClick={closeDialog}>×</button>
          </div>
          <p id={fieldId('body')} className={css.dialogText}>{body}</p>
          {revisionMoved && (
            <div className={css.warningBox} data-sup-stale-revision role="alert">
              <p>{tr('sup.dialog.snapshotMoved', { current: snapshot.revision, base: dialog.baseRevision })}</p>
              <button type="button" className={css.secondaryButton} data-sup-review-fresh disabled={busy} onClick={closeDialog}>{tr('sup.dialog.reviewFresh')}</button>
            </div>
          )}
          {kind === 'rework' && reviewWasAccepted && <p className={css.warningBox} data-sup-accepted-warning>{tr('sup.rework.acceptedWarning')}</p>}
          {kind === 'editResult' && reviewWasAccepted && <p className={css.warningBox} data-sup-accepted-warning>{tr('sup.editResult.acceptedWarning')}</p>}
          {dialogError && (
            <div ref={dialogErrorRef} tabIndex={-1} className={css.errorBox} role="alert" data-sup-dialog-error>
              <strong className={css.errorTitle}>{dialogError.text}</strong>
              <span className={css.errorMeta}>{tr('sup.errorMeta', { code: dialogError.code, status: dialogError.status })}</span>
            </div>
          )}
          {Object.keys(fieldErrors).length > 0 && (
            <div className={css.errorBox} role="alert" data-sup-validation-summary>
              <strong className={css.errorTitle}>{tr('sup.localValidation')}</strong>
              <span className={css.errorMeta}>{tr('sup.dialog.noSuccessYet')}</span>
            </div>
          )}
          <form className={css.form} noValidate onSubmit={event => { event.preventDefault(); void submitDialog(); }}>
            <fieldset disabled={busy} className={css.fieldsetReset}>
              {kind === 'pause' || kind === 'resume' ? (
                <div className={css.formRow}>
                  <label className={css.label} htmlFor={fieldId('reason')}>{tr('sup.member.noteLabel')}</label>
                  <textarea data-autofocus id={fieldId('reason')} className={css.textarea} rows={3} value={dialog.reason} placeholder={tr('sup.member.notePlaceholder')} aria-invalid={invalid('reason')} aria-describedby={describedBy('reason', 'reason-hint')} onChange={event => updateField('reason', event.target.value)} />
                  {fieldError('reason')}
                  <p id={fieldId('reason-hint')} className={css.hint}>{tr('sup.member.noteHint')}</p>
                </div>
              ) : null}
              {kind === 'compose' ? (
                <>
                  <div className={css.formRow}>
                    <label className={css.label} htmlFor={fieldId('recipient')}>{tr('sup.composer.recipient')}</label>
                    <select id={fieldId('recipient')} className={css.select} value={dialog.recipient} aria-invalid={invalid('recipient')} aria-describedby={describedBy('recipient')} onChange={event => updateField('recipient', event.target.value)}>
                      <option value={CAPTAIN_RECIPIENT}>{tr('sup.composer.captain')}</option>
                      {snapshot.members.filter(member => member.status !== 'removed' || member.name === dialog.recipient).map(member => <option key={member.id || member.name} value={member.name}>{member.name}{member.status !== 'removed' && memberStatusOf(snapshot, member) === 'paused' ? ' · ' + tr('sup.member.status.paused') : ''}</option>)}
                    </select>
                    {fieldError('recipient')}
                  </div>
                  <div className={css.formRow}>
                    <label className={css.label} htmlFor={fieldId('content')}>{tr('sup.composer.messageLabel')}</label>
                    <textarea data-autofocus id={fieldId('content')} className={css.textarea} rows={7} value={dialog.content} placeholder={tr('sup.composer.placeholder')} aria-invalid={invalid('content')} aria-describedby={describedBy('content', 'content-hint')} onChange={event => updateField('content', event.target.value)} />
                    {fieldError('content')}
                    <p id={fieldId('content-hint')} className={css.hint}>{tr('sup.composer.hint')}</p>
                    <p className={css.dialogMeta} data-sup-message-count>{dialog.content.length.toLocaleString(locale)} / {MAX_MESSAGE.toLocaleString(locale)}</p>
                  </div>
                </>
              ) : null}
              {kind === 'add' || kind === 'edit' ? (
                <>
                  {kind === 'edit' && dialog.priorityOnly ? null : (
                    <>
                      <div className={css.formRow}>
                        <label className={css.label} htmlFor={fieldId('subject')}>{tr(kind === 'add' ? 'sup.add.subject' : 'sup.edit.subject')}</label>
                        <input data-autofocus id={fieldId('subject')} className={css.input} value={dialog.subject} placeholder={kind === 'add' ? tr('sup.add.subjectPlaceholder') : undefined} aria-invalid={invalid('subject')} aria-describedby={describedBy('subject')} onChange={event => updateField('subject', event.target.value)} />
                        {fieldError('subject')}
                      </div>
                      <div className={css.formRow}>
                        <label className={css.label} htmlFor={fieldId('description')}>{tr(kind === 'add' ? 'sup.add.description' : 'sup.edit.description')}</label>
                        <textarea id={fieldId('description')} className={css.textarea} rows={3} value={dialog.description} placeholder={kind === 'add' ? tr('sup.add.descriptionPlaceholder') : undefined} aria-invalid={invalid('description')} aria-describedby={describedBy('description')} onChange={event => updateField('description', event.target.value)} />
                        {fieldError('description')}
                      </div>
                    </>
                  )}
                  <div className={css.formRow}>
                    <label className={css.label} htmlFor={fieldId('priority')}>{tr('sup.edit.priority')}</label>
                    <select data-autofocus={dialog.kind === 'edit' && dialog.priorityOnly ? true : undefined} id={fieldId('priority')} className={css.select} value={dialog.priority} onChange={event => updateField('priority', event.target.value as SupervisionPriority)}>
                      {SUPERVISION_PRIORITIES.map(priority => <option key={priority} value={priority}>{priorityText(priority, tr)}</option>)}
                    </select>
                  </div>
                  {kind === 'add' ? (
                    <div className={css.formRow}>
                      <label className={css.label} htmlFor={fieldId('assignee')}>{tr('sup.add.assignee')}</label>
                      <select id={fieldId('assignee')} className={css.select} value={dialog.assignee} aria-invalid={invalid('assignee')} aria-describedby={describedBy('assignee')} onChange={event => updateField('assignee', event.target.value)}>
                        <option value="">{tr('sup.add.unassignedOption')}</option>
                        {assignableMembers(snapshot).filter(entry => entry.available).map(entry => <option key={entry.name} value={entry.name}>{tr('sup.member.optionReady', { name: entry.name })}</option>)}
                      </select>
                      {fieldError('assignee')}
                    </div>
                  ) : null}
                  {kind === 'edit' && dialog.priorityOnly ? <p className={css.hint} data-sup-priority-only>{tr('sup.detail.activeEditNote')}</p> : (
                    <>
                      <fieldset className={css.checksFieldset}>
                        <legend className={css.label}>{tr(kind === 'add' ? 'sup.add.dependencies' : 'sup.edit.dependencies')}</legend>
                        {taskCandidates.length === 0 ? <p className={css.hint}>{tr('sup.edit.noDependencies')}</p> : (
                          <div className={css.checksGrid}>
                            {taskCandidates.map(task => (
                              <label key={task.id} className={css.checkOption}>
                                <input type="checkbox" checked={dialog.dependencies.includes(task.id)} data-dialog-dependency={task.id} onChange={() => toggleDependency(task.id)} />
                                <span><strong>#{task.id}</strong> {task.subject}</span>
                              </label>
                            ))}
                          </div>
                        )}
                        <p className={css.hint}>{tr('sup.edit.dependenciesHint')}</p>
                      </fieldset>
                      <label className={css.checkOption}>
                        <input type="checkbox" checked={dialog.requiresReview} data-dialog-field="requiresReview" onChange={event => updateField('requiresReview', event.target.checked)} />
                        <span>{tr('sup.edit.requiresReview')}</span>
                      </label>
                      <p className={css.hint}>{tr('sup.edit.requiresReviewHint')}</p>
                    </>
                  )}
                </>
              ) : null}
              {kind === 'reassign' ? (
                <>
                  <p className={css.dialogMeta}>{taskAssigneeName(dialog.task) ? tr('sup.reassign.current', { name: taskAssigneeName(dialog.task) ?? '' }) : tr('sup.reassign.unassignedCurrent')}</p>
                  <div className={css.formRow}>
                    <label className={css.label} htmlFor={fieldId('assignee')}>{tr('sup.reassign.target')}</label>
                    {(() => { const eligible = assignableMembers(snapshot, dialog.taskId).filter(entry => entry.available && entry.name !== taskAssigneeName(dialog.task)); return eligible.length === 0 ? <p className={css.warningBox} data-sup-no-eligible>{tr('sup.reassign.noEligible')}</p> : (
                      <select data-autofocus id={fieldId('assignee')} className={css.select} value={dialog.assignee} aria-invalid={invalid('assignee')} aria-describedby={describedBy('assignee')} onChange={event => updateField('assignee', event.target.value)}>
                        <option value="">{tr('sup.reassign.choose')}</option>
                        {eligible.map(entry => <option key={entry.name} value={entry.name}>{tr('sup.member.optionReady', { name: entry.name })}</option>)}
                      </select>
                    ); })()}
                    {fieldError('assignee')}
                  </div>
                  <div className={css.formRow}>
                    <label className={css.label} htmlFor={fieldId('reason')}>{tr('sup.dialog.reasonLabel')}</label>
                    <textarea data-autofocus id={fieldId('reason')} className={css.textarea} rows={2} value={dialog.reason} placeholder={tr('sup.dialog.reasonPlaceholder')} aria-invalid={invalid('reason')} aria-describedby={describedBy('reason', 'reason-hint')} onChange={event => updateField('reason', event.target.value)} />
                    {fieldError('reason')}
                    <p id={fieldId('reason-hint')} className={css.hint}>{tr('sup.dialog.reasonHint')}</p>
                  </div>
                </>
              ) : null}
              {kind === 'revoke' || kind === 'delete' ? (
                <div className={css.formRow}>
                  <label className={css.label} htmlFor={fieldId('reason')}>{tr('sup.dialog.reasonLabel')}</label>
                  <textarea data-autofocus id={fieldId('reason')} className={css.textarea} rows={2} value={dialog.reason} placeholder={tr('sup.dialog.reasonPlaceholder')} aria-invalid={invalid('reason')} aria-describedby={describedBy('reason', 'reason-hint')} onChange={event => updateField('reason', event.target.value)} />
                  {fieldError('reason')}
                  <p id={fieldId('reason-hint')} className={css.hint}>{tr('sup.dialog.reasonHint')}</p>
                  {kind === 'delete' && <p className={css.warningBox}>{tr('sup.delete.body', { id: dialog.taskId, subject: dialog.task.subject })}</p>}
                </div>
              ) : null}
              {reviewedTask !== undefined && (
                <div className={css.dialogResultPreview} data-sup-dialog-result>
                  <div className={css.detailPills}>
                    <strong className={css.resultBodyLabel}>{tr('sup.resultSection.outputLabel')}</strong>
                    <span className={css.pill} data-tone={reviewedTask.verdict === 'pass' ? 'success' : reviewedTask.verdict === 'needs_revision' ? 'warn' : 'info'}>{reviewedTask.verdict ? verdictText(reviewedTask.verdict, tr) : tr('sup.review.none')}</span>
                    {typeof reviewedTask.humanReview?.reviewNote === 'string' && reviewedTask.humanReview.reviewNote !== '' && <span className={css.detailMuted}>{tr('sup.resultSection.reviewNote')}: {reviewedTask.humanReview.reviewNote}</span>}
                  </div>
                  <pre className={css.outputPre} data-sup-dialog-output>{typeof reviewedTask.output === 'string' ? reviewedTask.output : ''}</pre>
                </div>
              )}
              {kind === 'accept' ? (() => {
                const dependents = directDependents(tasks, dialog.taskId);
                return <p className={css.dialogEffect} data-sup-accept-effect>{dependents.length > 0 ? tr('sup.accept.effectDownstream', { tasks: dependents.map(item => '#' + item.id + ' ' + item.subject).join(', ') }) : tr('sup.accept.effectNoDownstream')}</p>;
              })() : null}
              {kind === 'accept' ? (
                <div className={css.formRow}>
                  <label className={css.label} htmlFor={fieldId('note')}>{tr('sup.accept.noteLabel')}</label>
                  <textarea data-autofocus id={fieldId('note')} className={css.textarea} rows={2} value={dialog.note} placeholder={tr('sup.accept.notePlaceholder')} aria-invalid={invalid('note')} aria-describedby={describedBy('note')} onChange={event => updateField('note', event.target.value)} />
                  {fieldError('note')}
                </div>
              ) : null}
              {kind === 'rework' ? (
                <div className={css.formRow}>
                  <label className={css.label} htmlFor={fieldId('note')}>{tr('sup.rework.noteLabel')}</label>
                  <textarea data-autofocus id={fieldId('note')} className={css.textarea} rows={4} value={dialog.note} placeholder={tr('sup.rework.notePlaceholder')} aria-invalid={invalid('note')} aria-describedby={describedBy('note', 'note-hint')} onChange={event => updateField('note', event.target.value)} />
                  {fieldError('note')}
                  <p id={fieldId('note-hint')} className={css.hint}>{tr('sup.rework.noteHint')}</p>
                </div>
              ) : null}
              {kind === 'editResult' ? (
                <>
                  <div className={css.formRow}>
                    <label className={css.label} htmlFor={fieldId('output')}>{tr('sup.editResult.outputLabel')}</label>
                    <textarea data-autofocus id={fieldId('output')} className={css.textarea + ' ' + css.textareaOutput} rows={10} value={dialog.output} placeholder={tr('sup.editResult.outputPlaceholder')} aria-invalid={invalid('output')} aria-describedby={describedBy('output', 'output-hint')} onChange={event => updateField('output', event.target.value)} />
                    {fieldError('output')}
                    <p id={fieldId('output-hint')} className={css.hint}>{tr('sup.editResult.outputHint')}</p>
                    <p className={css.dialogMeta} data-sup-output-count>{dialog.output.length.toLocaleString(locale)} / {MAX_OUTPUT.toLocaleString(locale)}</p>
                  </div>
                  <div className={css.formRow}>
                    <label className={css.label} htmlFor={fieldId('note')}>{tr('sup.editResult.noteLabel')}</label>
                    <textarea id={fieldId('note')} className={css.textarea} rows={2} value={dialog.note} placeholder={tr('sup.editResult.notePlaceholder')} aria-invalid={invalid('note')} aria-describedby={describedBy('note')} onChange={event => updateField('note', event.target.value)} />
                    {fieldError('note')}
                  </div>
                </>
              ) : null}
              {isTaskDialog && (
                <p className={css.dialogMeta} data-sup-cas-hint>{tr('sup.dialog.casHint', { revision: dialog.baseRevision })}</p>
              )}
              {busy && <p className={css.dialogStatus} role="status" data-sup-dialog-working>{workingText}</p>}
              {!busy && <p className={css.hint}>{tr('sup.dialog.noSuccessYet')}</p>}
            </fieldset>
            <div className={css.dialogActions}>
              <button type="button" className={css.secondaryButton} data-dialog-cancel disabled={busy} onClick={closeDialog}>{tr('common.cancel')}</button>
              <button type="submit" className={['revoke', 'delete', 'rework'].includes(kind) ? css.warnButton : ['accept'].includes(kind) ? css.successButton : css.primaryButton} data-dialog-submit disabled={busy} aria-busy={busy}>{submitLabel}</button>
            </div>
          </form>
        </div>
      </div>
    );
  }

  if (!canUse) {
    return (
      <section className={css.panel} aria-labelledby={titleId} data-sup-panel data-sup-state="unavailable">
        <div className={css.head}>
          <div className={css.headMain}>
            <div className={css.eyebrow}>{tr('sup.eyebrow')}</div>
            <h2 id={titleId} className={css.title}>{tr('sup.title')}</h2>
          </div>
        </div>
        <div className={css.emptyBox} data-sup-unavailable>
          <strong>{tr('sup.unavailable.title')}</strong>
          <span>{tr('sup.unavailable.body')}</span>
        </div>
      </section>
    );
  }
  if (!snapshot && loading) {
    return (
      <section className={css.panel} aria-labelledby={titleId} aria-busy="true" data-sup-panel data-sup-state="loading">
        <div className={css.head}>
          <div className={css.headMain}>
            <div className={css.eyebrow}>{tr('sup.eyebrow')}</div>
            <h2 id={titleId} className={css.title}>{tr('sup.title')}</h2>
            <p className={css.subtitle}>{tr('sup.subtitle')}</p>
          </div>
        </div>
        <div className={css.loading} role="status" data-sup-loading><span className={css.spinner} aria-hidden="true" />{tr('sup.loading')}</div>
      </section>
    );
  }
  if (!snapshot) {
    const info = supervisionErrorInfo(loadError, locale);
    return (
      <section className={css.panel} aria-labelledby={titleId} data-sup-panel data-sup-state="error">
        <div className={css.head}>
          <div className={css.headMain}>
            <div className={css.eyebrow}>{tr('sup.eyebrow')}</div>
            <h2 id={titleId} className={css.title}>{tr('sup.title')}</h2>
            <p className={css.subtitle}>{tr('sup.subtitle')}</p>
          </div>
        </div>
        <div className={css.errorBox} role="alert" data-sup-load-error>
          <strong className={css.errorTitle}>{tr('sup.loadError.title')}</strong>
          <p>{info.text}</p>
          <span className={css.errorMeta}>{tr('sup.errorMeta', { code: info.code, status: info.status })}</span>
          <div className={css.headTools}>
            <button type="button" className={css.secondaryButton} data-sup-retry disabled={refreshing} onClick={() => { const retry = loadRef.current; if (retry) void retry(); }}>{tr('sup.staleRetry')}</button>
          </div>
        </div>
      </section>
    );
  }
  const running = snapshot.phase === 'running';
  return (
    <section ref={panelRef} className={css.panel} aria-labelledby={titleId} aria-busy={busy || refreshing} data-sup-panel data-sup-state="ready" data-sup-phase={snapshot.phase} data-sup-revision={snapshot.revision} data-sup-locale={locale}>
      <div className={css.head}>
        <div className={css.headMain}>
          <div className={css.eyebrow}>{tr('sup.eyebrow')}</div>
          <h2 id={titleId} className={css.title}>{tr('sup.title')}</h2>
          <p className={css.subtitle}>{tr('sup.subtitle')}</p>
          <p className={css.hint}>{tr('sup.autoRefresh')}</p>
        </div>
        <div className={css.headTools}>
          <span className={css.revisionPill} data-sup-revision-label>{tr('sup.revision', { revision: snapshot.revision })}</span>
          {typeof snapshot.updatedAt === 'number' && <span className={css.updated} data-sup-updated>{tr('sup.updated', { time: supervisionTime(snapshot.updatedAt, locale) })}</span>}
          <button type="button" className={css.secondaryButton} data-sup-refresh disabled={refreshing || busy} onClick={() => { const refresh = loadRef.current; if (refresh) void refresh(); }}>{refreshing ? tr('sup.refreshing') : tr('sup.refresh')}</button>
        </div>
      </div>
      {snapshot.halted && <div className={css.banner} role="status" data-sup-banner="halted">{tr('sup.banner.halted')}</div>}
      {!running && <div className={css.banner} role="status" data-sup-banner="staged">{tr('sup.banner.staged')}</div>}
      {refreshError && (
        <div className={css.errorBox} role="alert" data-sup-refresh-error>
          <p>{tr('sup.staleError')}</p>
          <span className={css.errorMeta}>{tr('sup.errorMeta', { code: refreshError.code, status: refreshError.status })}</span>
          <div className={css.headTools}>
            <button type="button" className={css.secondaryButton} data-sup-retry disabled={refreshing} onClick={() => { const retry = loadRef.current; if (retry) void retry(); }}>{tr('sup.staleRetry')}</button>
          </div>
        </div>
      )}
      {notice && (
        <div className={css.notice} role={notice.error ? 'alert' : 'status'} data-tone={notice.tone} data-sup-notice data-notice-tone={notice.tone}>
          <div>
            <div className={css.noticeText}>{notice.text}</div>
            {notice.detail && <div className={css.noticeDetail}>{notice.detail}</div>}
          </div>
          <button type="button" className={css.noticeDismiss} aria-label={tr('common.dismiss')} data-sup-notice-dismiss onClick={() => setNotice(undefined)}>×</button>
        </div>
      )}
      {renderMembers()}
      <SupervisionGraph
        snapshot={snapshot}
        tasks={tasks}
        analysis={analysis!}
        locale={locale}
        tr={tr}
        selectedTaskId={selectedTaskId}
        onSelectTask={taskId => setSelectedTaskId(taskId)}
        onAddTask={trigger => {
          if (busy || !running) return;
          openDialog({ kind: 'add', baseRevision: snapshot.revision, subject: '', description: '', assignee: '', dependencies: [], priority: 'normal', requiresReview: false }, trigger);
        }}
        actionsDisabled={!running || busy}
      />
      {renderDetail()}
      {renderDialog()}
    </section>
  );
}
