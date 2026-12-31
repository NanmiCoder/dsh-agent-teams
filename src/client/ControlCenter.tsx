/**
 * Control-center collaboration surface: threaded chat, pause/edit/resume
 * instruction workflow, notifications and live member-route visibility.
 * Every change is confirmed by the server response and a fresh snapshot read.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import type { ActivityMember, ActivityTask, ActivityTeam } from './activity-monitor.ts';
import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts';
import {
  CONTROL_LIMITS, ControlCenterRequestError, controlErrorKey, conflictRevision, createIntentTracker, createThread,
  editInstruction, errorDetailsLabel, fetchControlLive, markNotificationsRead, markThreadRead, pauseTeam, replyToThread,
  resumeTeam, validateInstructionDraft, validateReplyDraft, validateThreadDraft, makeRequestId,
  type ControlLiveData, type ControlMessage, type ControlNotification, type ControlNotificationType, type ControlSnapshot,
  type ControlTarget, type ControlTargetKind, type ControlThread, type InstructionRevision,
} from './control-center-view.ts';
import theme from './ThemeTokens.module.css';
import css from './ControlCenter.module.css';

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const DEFAULT_FETCH: FetchLike = (input, init) => fetch(input, init);
const POLL_DEFAULT_MS = 4000;

export interface ControlCenterPanelProps {
  readonly sessionId: string;
  readonly teamId: string;
  readonly active: boolean;
  readonly t: AgentTeamsTranslate;
  readonly fetchImpl?: FetchLike;
  readonly pollMs?: number;
  /** Injection seam used by deterministic intent-id tests. */
  readonly requestIdFactory?: () => string;
}

type LoadStatus = 'idle' | 'loading' | 'ready' | 'stale' | 'error';
type Tone = 'success' | 'info' | 'error';
interface Feedback { readonly tone: Tone; readonly text: string; readonly code?: string; readonly detail?: string | null; /** Keep focus on the newly accepted message; its status is still announced by the live region. */ readonly keepMessageFocus?: boolean }
type ThreadFilter = 'all' | 'unread' | ControlNotificationType;
interface EditSelection { readonly kind: ControlTargetKind; readonly id: string }

function cx(...values: ReadonlyArray<string | false | null | undefined>): string { return values.filter(Boolean).join(' '); }
function formatTime(ms: number | undefined | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  try { return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(ms)); }
  catch { return new Date(ms).toISOString(); }
}
function excerpt(text: string, limit = 140): string { return text.length <= limit ? text : text.slice(0, limit - 1) + ''; }
function routeValue(provider: string | undefined, model: string | undefined): string {
  if (provider && model) return provider + ' / ' + model;
  return provider || model || '';
}
function actorLabel(t: AgentTeamsTranslate, actor: string): string {
  if (actor === 'user') return t('control.actor.user');
  if (actor === 'captain') return t('control.actor.captain');
  return actor;
}
function statusTone(status: string | undefined): string {
  if (status === 'running') return css.ccBadgeGood ?? '';
  if (status === 'paused' || status === 'partial') return css.ccBadgeWarn ?? '';
  if (status === 'pausing' || status === 'resuming') return css.ccBadgeAccent ?? '';
  return css.ccBadgeMuted ?? '';
}
const RUNTIME_STATUS_KEYS: Readonly<Record<string, AgentTeamsLocaleKey>> = {
  running: 'control.runtime.running', pausing: 'control.runtime.pausing', paused: 'control.runtime.paused',
  resuming: 'control.runtime.resuming', partial: 'control.runtime.partial',
};
function runtimeLabel(t: AgentTeamsTranslate, status: string): string {
  const key = RUNTIME_STATUS_KEYS[status];
  return key ? t(key) : status;
}
function instructionStatusLabel(t: AgentTeamsTranslate, status: InstructionRevision['status']): string {
  if (status === 'pending') return t('control.instruction.status_pending');
  if (status === 'applying') return t('control.instruction.status_applying');
  if (status === 'applied') return t('control.instruction.status_applied');
  return t('control.instruction.status_rejected');
}

function errorMessage(t: AgentTeamsTranslate, error: unknown): Feedback {
  const key = controlErrorKey(error);
  const code = error instanceof ControlCenterRequestError ? error.code : undefined;
  if (key === 'revision_conflict') {
    const revision = conflictRevision(error);
    if (revision !== null) return { tone: 'error', text: t('control.error.revision_conflict_current', { revision }), ...(code ? { code } : {}), detail: null };
  }
  return { tone: 'error', text: t(('control.error.' + key) as AgentTeamsLocaleKey), ...(code ? { code } : {}), detail: errorDetailsLabel(error) };
}
function validationMessage(t: AgentTeamsTranslate, issue: string | null): string | null {
  if (!issue) return null;
  return t(('control.validation.' + issue) as AgentTeamsLocaleKey);
}

export function ControlCenterPanel({ sessionId, teamId, active, t, fetchImpl, pollMs = POLL_DEFAULT_MS, requestIdFactory }: ControlCenterPanelProps) {
  const domId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fetchRef = useRef<FetchLike>(DEFAULT_FETCH);
  fetchRef.current = fetchImpl ?? DEFAULT_FETCH;
  const idFactoryRef = useRef<() => string>(requestIdFactory ?? (() => makeRequestId('ui')));
  idFactoryRef.current = requestIdFactory ?? (() => makeRequestId('ui'));
  const intentsRef = useRef(createIntentTracker(() => idFactoryRef.current()));
  const scope = useMemo(() => ({ sessionId, teamId }), [sessionId, teamId]);

  const [center, setCenter] = useState<ControlSnapshot | null>(null);
  const [team, setTeam] = useState<ActivityTeam | null>(null);
  const [status, setStatus] = useState<LoadStatus>(active && sessionId && teamId ? 'loading' : 'idle');
  const [loadError, setLoadError] = useState<unknown>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const feedbackRef = useRef<HTMLDivElement | null>(null);
  const reloadRef = useRef<() => Promise<ControlLiveData | null>>(async () => null);

  // Selection and drafts
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newParticipants, setNewParticipants] = useState<string[]>(['captain']);
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);
  const [replyFocusTick, setReplyFocusTick] = useState(0);
  const replyRef = useRef<HTMLTextAreaElement | null>(null);
  const messageRefs = useRef(new Map<string, HTMLDivElement>());

  const [busy, setBusy] = useState<string | null>(null);
  const [editSelection, setEditSelection] = useState<EditSelection | null>(null);
  const [editInstructionText, setEditInstructionText] = useState('');
  const [editReason, setEditReason] = useState('');
  const [prefillTick, setPrefillTick] = useState(0);
  const prefillKeyRef = useRef<string>('');
  const [resumeOpen, setResumeOpen] = useState(false);
  const [resumeTarget, setResumeTarget] = useState<{ revision: number; epoch: number } | null>(null);
  const [notificationFilter, setNotificationFilter] = useState<ThreadFilter>('all');

  const notify = useCallback((next: Feedback) => { setFeedback(next); setFocusTick((value) => value + 1); }, []);

  // Reset scope-local state when switching teams.
  useEffect(() => {
    setCenter(null); setTeam(null); setLoadError(null); setLastUpdated(null); setFeedback(null);
    setSelectedThreadId(null); setReplyTo(null); setReplyText(''); setNewTitle(''); setNewContent(''); setNewParticipants(['captain']);
    setEditSelection(null); setEditInstructionText(''); setEditReason(''); setResumeOpen(false); setResumeTarget(null);
    setNotificationFilter('all'); prefillKeyRef.current = '';
    intentsRef.current = createIntentTracker(() => idFactoryRef.current());
    setStatus(active && sessionId && teamId ? 'loading' : 'idle');
  }, [sessionId, teamId, active]);

  // Live polling with a single in-flight request, visibility pause and abort on cleanup.
  useEffect(() => {
    if (!active || !sessionId || !teamId) return;
    let disposed = false;
    const controller = new AbortController();
    let inFlight: Promise<ControlLiveData | null> | null = null;
    let again = false;
    const tick = (): Promise<ControlLiveData | null> => {
      if (disposed) return Promise.resolve(null);
      if (inFlight) { again = true; return inFlight; }
      inFlight = (async () => {
        try {
          const data = await fetchControlLive(scope, (input, init) => fetchRef.current(input, init), controller.signal);
          if (disposed) return null;
          setCenter(data.center); setTeam(data.team); setStatus('ready'); setLoadError(null); setLastUpdated(Date.now());
          return data;
        } catch (error) {
          if (disposed || (error instanceof ControlCenterRequestError && error.code === 'aborted')) return null;
          setLoadError(error);
          setStatus((previous) => previous === 'ready' || previous === 'stale' ? 'stale' : 'error');
          return null;
        } finally {
          inFlight = null;
          if (again && !disposed) { again = false; void tick(); }
        }
      })();
      return inFlight;
    };
    reloadRef.current = tick;
    void tick();
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') void tick(); }, Math.max(250, pollMs));
    const onVisibility = (): void => { if (document.visibilityState === 'visible') void tick(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true; controller.abort(); clearInterval(timer); document.removeEventListener('visibilitychange', onVisibility);
      reloadRef.current = async () => null;
    };
  }, [active, scope, pollMs]);

  useEffect(() => { if (focusTick > 0 && !feedback?.keepMessageFocus) feedbackRef.current?.focus(); }, [focusTick, feedback]);

  // Keep a valid selected thread, preferring the oldest when nothing is selected.
  useEffect(() => {
    if (!center) return;
    setSelectedThreadId((current) => current && center.threads.some((thread) => thread.id === current) ? current : center.threads[0]?.id ?? null);
  }, [center]);

  useEffect(() => { setReplyTo(null); setReplyText(''); }, [selectedThreadId]);

  useEffect(() => {
    if (!focusMessageId) return;
    const element = messageRefs.current.get(focusMessageId);
    if (element) {
      element.focus();
      if (typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'nearest' });
      setFocusMessageId(null);
    }
  }, [focusMessageId, center, selectedThreadId]);

  useEffect(() => { if (replyFocusTick > 0) replyRef.current?.focus(); }, [replyFocusTick]);

  const runtime = team?.runtimeControl;
  const runtimeStatus = runtime?.status ?? 'running';
  const canEdit = runtimeStatus === 'paused' || runtimeStatus === 'partial';
  const selectedThread = center?.threads.find((thread) => thread.id === selectedThreadId) ?? null;
  const members = useMemo(() => (team?.members ?? []).filter((member) => member.status !== 'removed'), [team]);
  const tasks = team?.tasks ?? [];
  const pendingInstructions = useMemo(() => {
    const out: { target: ControlTarget; revision: InstructionRevision }[] = [];
    for (const history of center?.instructions ?? []) for (const revision of history.revisions) if (revision.status === 'pending' || revision.status === 'applying') out.push({ target: history.target, revision });
    return out;
  }, [center]);

  const targetForSelection = useCallback((selection: EditSelection | null): { base: string; latestPending: InstructionRevision | null } => {
    if (!selection) return { base: '', latestPending: null };
    const history = center?.instructions.find((item) => item.target.kind === selection.kind && item.target.id === selection.id);
    const latestPending = history ? [...history.revisions].reverse().find((revision) => revision.status === 'pending' || revision.status === 'applying') ?? null : null;
    let base = '';
    if (selection.kind === 'member') base = team?.members.find((member) => member.name === selection.id)?.executionPrompt ?? '';
    else base = team?.tasks.find((task) => task.id === selection.id)?.description ?? '';
    return { base: base || latestPending?.previous || '', latestPending };
  }, [center, team]);

  // Prefill only when the target changes or our own accepted edit creates a new pending revision.
  useEffect(() => {
    if (!editSelection) { prefillKeyRef.current = ''; return; }
    const { base, latestPending } = targetForSelection(editSelection);
    const naturalKey = editSelection.kind + ':' + editSelection.id + ':' + base + ':' + (latestPending?.revision ?? '');
    const key = naturalKey + ':' + prefillTick;
    if (prefillKeyRef.current === key) return;
    prefillKeyRef.current = key;
    setEditInstructionText(latestPending?.next ?? base);
    setEditReason('');
  }, [editSelection, targetForSelection, prefillTick]);

  if (!active || !sessionId || !teamId) return null;

  const startFeedback = (): void => { setFeedback(null); };
  const onEditSelection = (key: string): void => {
    if (key === '') { setEditSelection(null); return; }
    const colon = key.indexOf(':');
    setEditSelection({ kind: key.slice(0, colon) as ControlTargetKind, id: key.slice(colon + 1) });
  };

  async function submitNewThread(): Promise<void> {
    const issue = validateThreadDraft({ participants: newParticipants, content: newContent, ...(newTitle.trim() ? { title: newTitle.trim() } : {}) });
    const invalid = validationMessage(t, issue);
    if (invalid) { notify({ tone: 'error', text: invalid }); return; }
    const title = newTitle.trim();
    const payload = JSON.stringify({ participants: newParticipants, content: newContent, title });
    const requestId = intentsRef.current.for('new-thread', payload);
    setBusy('new-thread'); startFeedback();
    try {
      const receipt = await createThread(scope, { participants: newParticipants, content: newContent, ...(title ? { title } : {}), requestId }, (input, init) => fetchRef.current(input, init));
      intentsRef.current.settle('new-thread');
      setNewTitle(''); setNewContent(''); setNewParticipants(['captain']);
      setSelectedThreadId(receipt.thread.id);
      const newest = receipt.thread.messages[receipt.thread.messages.length - 1];
      setFocusMessageId(newest?.id ?? null);
      await reloadRef.current();
      notify({ tone: 'success', text: receipt.replayed ? t('control.thread.create_replayed') : t('control.thread.create_accepted'), keepMessageFocus: true });
    } catch (error) { notify(errorMessage(t, error)); }
    finally { setBusy(null); }
  }

  async function submitReply(): Promise<void> {
    if (!selectedThread) return;
    const issue = validateReplyDraft(replyText);
    const invalid = validationMessage(t, issue);
    if (invalid) { notify({ tone: 'error', text: invalid }); return; }
    const payload = JSON.stringify({ threadId: selectedThread.id, replyTo: replyTo ?? '', content: replyText });
    const requestId = intentsRef.current.for('reply:' + selectedThread.id, payload);
    setBusy('reply'); startFeedback();
    try {
      const receipt = await replyToThread(scope, { threadId: selectedThread.id, content: replyText, ...(replyTo ? { replyTo } : {}), requestId }, (input, init) => fetchRef.current(input, init));
      intentsRef.current.settle('reply:' + selectedThread.id);
      setReplyText(''); setReplyTo(null);
      const newest = receipt.thread.messages[receipt.thread.messages.length - 1];
      setFocusMessageId(newest?.id ?? null);
      await reloadRef.current();
      notify({ tone: 'success', text: receipt.replayed ? t('control.thread.reply_replayed') : t('control.thread.reply_accepted'), keepMessageFocus: true });
    } catch (error) { notify(errorMessage(t, error)); }
    finally { setBusy(null); }
  }

  async function markRead(thread: ControlThread): Promise<void> {
    setBusy('read:' + thread.id); startFeedback();
    try {
      await markThreadRead(scope, thread.id, undefined, (input, init) => fetchRef.current(input, init));
      await reloadRef.current();
      notify({ tone: 'success', text: t('control.thread.read_confirmed') });
    } catch (error) { notify(errorMessage(t, error)); }
    finally { setBusy(null); }
  }

  async function submitInstruction(): Promise<void> {
    if (!editSelection) { notify({ tone: 'error', text: t('control.validation.target_required') }); return; }
    const issue = validateInstructionDraft({ instruction: editInstructionText, reason: editReason });
    const invalid = validationMessage(t, issue);
    if (invalid) { notify({ tone: 'error', text: invalid }); return; }
    const target: ControlTarget = { kind: editSelection.kind, id: editSelection.id };
    const payload = JSON.stringify({ target, instruction: editInstructionText, reason: editReason, expected: runtime?.revision ?? null });
    const requestId = intentsRef.current.for('instruction', payload);
    setBusy('instruction'); startFeedback();
    try {
      const receipt = await editInstruction(scope, { target, instruction: editInstructionText, reason: editReason, ...(runtime?.revision === undefined ? {} : { expectedTeamRevision: runtime.revision }), requestId }, (input, init) => fetchRef.current(input, init));
      intentsRef.current.settle('instruction');
      await reloadRef.current();
      setPrefillTick((value) => value + 1);
      notify({ tone: 'success', text: receipt.replayed ? t('control.instruction.accepted_replayed', { revision: receipt.revision.revision }) : t('control.instruction.accepted', { revision: receipt.revision.revision }) });
    } catch (error) { notify(errorMessage(t, error)); }
    finally { setBusy(null); }
  }

  async function requestPause(): Promise<void> {
    if (!runtime) return;
    setBusy('pause'); startFeedback();
    try {
      await pauseTeam(scope, runtime.revision, (input, init) => fetchRef.current(input, init));
      await reloadRef.current();
      notify({ tone: 'info', text: t('control.runtime.pause_requested') });
    } catch (error) { notify(errorMessage(t, error)); }
    finally { setBusy(null); }
  }

  function openResumeDialog(): void {
    if (!runtime) return;
    setResumeTarget({ revision: runtime.revision, epoch: runtime.epoch });
    setResumeOpen(true);
  }

  async function confirmResume(): Promise<void> {
    if (!resumeTarget) return;
    const payload = JSON.stringify({ resume: teamId, revision: resumeTarget.revision, epoch: resumeTarget.epoch, pending: pendingInstructions.map((item) => item.revision.revision) });
    const requestId = intentsRef.current.for('resume', payload);
    setBusy('resume'); startFeedback();
    try {
      await resumeTeam(scope, resumeTarget.revision, requestId, 'ui-control-center', (input, init) => fetchRef.current(input, init));
      intentsRef.current.settle('resume');
      const fresh = await reloadRef.current();
      setResumeOpen(false);
      if (fresh?.team.runtimeControl?.status === 'running') {
        notify({ tone: 'success', text: t('control.resume.confirmed', { epoch: fresh.team.runtimeControl.epoch }), });
      } else {
        notify({ tone: 'info', text: t('control.resume.pending_confirmation') });
      }
    } catch (error) { notify(errorMessage(t, error)); }
    finally { setBusy(null); }
  }

  async function markNotifications(which: { all: true } | { ids: readonly string[] }): Promise<void> {
    setBusy('notifications'); startFeedback();
    try {
      const receipt = await markNotificationsRead(scope, which, (input, init) => fetchRef.current(input, init));
      await reloadRef.current();
      notify({ tone: 'success', text: t('control.notification.read_receipt', { marked: receipt.marked, unread: receipt.unread }) });
    } catch (error) { notify(errorMessage(t, error)); }
    finally { setBusy(null); }
  }



  const stale = status === 'stale';
  const initialLoading = status === 'loading' && !center;
  const initialError = status === 'error' && !center;
  const visibleNotifications = useMemo(() => {
    const rows = center?.notifications ?? [];
    if (notificationFilter === 'all') return rows;
    if (notificationFilter === 'unread') return rows.filter((item) => item.readAt === undefined);
    return rows.filter((item) => item.type === notificationFilter);
  }, [center, notificationFilter]);
  const unreadNotifications = center?.unreadNotifications ?? 0;
  const selectedHistory = editSelection && center ? center.instructions.find((item) => item.target.kind === editSelection.kind && item.target.id === editSelection.id) : undefined;
  const selectedTarget = editSelection ? targetForSelection(editSelection) : null;
  const selectedMember = editSelection?.kind === 'member' ? team?.members.find((member) => member.name === editSelection.id) : undefined;
  const selectedTask = editSelection?.kind === 'task' ? team?.tasks.find((task) => task.id === editSelection.id) : undefined;

  return (
    <div className={css.cc} ref={rootRef} data-control-center data-control-status={status} aria-busy={initialLoading || busy !== null}>
      <header className={css.ccHead}>
        <div className={css.ccTitleGroup}>
          <span className={css.ccEyebrow}>{t('control.eyebrow')}</span>
          <h3 className={css.ccTitle}>{t('control.title')}</h3>
          <p className={css.ccSubtitle}>{t('control.subtitle')}</p>
        </div>
        <div className={css.ccSyncRow}>
          <span className={cx(css.ccSyncDot, stale && css.ccSyncDotStale)} aria-hidden="true" />
          <span role="status" aria-live="polite">{initialLoading ? t('control.loading') : stale ? t('control.stale_badge') : lastUpdated ? t('control.synced', { time: formatTime(lastUpdated) }) : t('control.connecting')}</span>
          <button type="button" className={cx(css.ccBtn, css.ccBtnGhost, css.ccBtnSmall)} onClick={() => { void reloadRef.current(); }} disabled={initialLoading || busy !== null}>{t('control.refresh')}</button>
        </div>
      </header>

      {initialLoading ? (
        <div className={css.ccLoading} role="status" aria-live="polite"><span className={css.ccSpinner} aria-hidden="true" /><span>{t('control.loading')}</span></div>
      ) : null}

      {initialError ? (
        <div className={css.ccNoticeError} role="alert" data-control-error-code={loadError instanceof ControlCenterRequestError ? loadError.code : 'request_failed'}>
          <strong>{t('control.load_failed_title')}</strong>
          <p>{errorMessage(t, loadError).text}</p>
          {loadError instanceof ControlCenterRequestError ? <code>{loadError.code}</code> : null}
          <div className={css.ccActions}><button type="button" className={cx(css.ccBtn, css.ccBtnPrimary)} onClick={() => { setStatus('loading'); void reloadRef.current(); }}>{t('control.retry')}</button></div>
        </div>
      ) : null}

      {stale ? (
        <div className={css.ccNoticeWarn} role="status" data-control-stale>
          <strong>{t('control.stale_title')}</strong>
          <span>{t('control.stale_body', { time: formatTime(lastUpdated) })}</span>
          <span className={css.ccErrorDetail}>{errorMessage(t, loadError).text}{loadError instanceof ControlCenterRequestError ? ' · ' + loadError.code : ''}</span>
          <button type="button" className={cx(css.ccBtn, css.ccBtnSmall)} onClick={() => { void reloadRef.current(); }} disabled={busy !== null}>{t('control.retry')}</button>
        </div>
      ) : null}

      {feedback ? (
        <div
          ref={feedbackRef}
          tabIndex={-1}
          className={cx(css.ccFeedback, feedback.tone === 'error' ? css.ccFeedbackError : feedback.tone === 'success' ? css.ccFeedbackSuccess : css.ccFeedbackInfo)}
          role={feedback.tone === 'error' ? 'alert' : 'status'}
          aria-live={feedback.tone === 'error' ? 'assertive' : 'polite'}
          data-control-feedback={feedback.tone}
          data-control-error-code={feedback.code}
        >
          <div className={css.ccFeedbackText}>
            <span>{feedback.text}</span>
            {feedback.code ? <code>{feedback.code}</code> : null}
            {feedback.detail ? <span className={css.ccErrorDetail}>{feedback.detail}</span> : null}
          </div>
          <button type="button" className={cx(css.ccBtn, css.ccBtnGhost, css.ccBtnSmall)} onClick={() => setFeedback(null)} aria-label={t('control.dismiss')}>{t('control.dismiss')}</button>
        </div>
      ) : null}

      {center && team ? (
        <>
          {/*  Live controller and member routes  */}
          <section className={css.ccSection} aria-labelledby={domId + '-runtime'}>
            <div className={css.ccSectionHead}>
              <div>
                <h4 id={domId + '-runtime'} className={css.ccSectionTitle}>{t('control.runtime.title')}</h4>
                <p className={css.ccSectionHint}>{t('control.runtime.hint')}</p>
              </div>
              <span className={cx(css.ccBadge, statusTone(runtimeStatus))} data-runtime-status={runtimeStatus}>{runtimeLabel(t, runtimeStatus)}</span>
            </div>
            <div className={css.ccRuntimeBar}>
              <div className={css.ccRuntimeMeta}>
                {runtime ? <span>{t('control.runtime.meta', { revision: runtime.revision, epoch: runtime.epoch })}</span> : <span>{t('control.runtime.no_snapshot')}</span>}
                {runtimeStatus === 'partial' ? <span>{t('control.runtime.partial_note')}</span> : null}
                {runtimeStatus === 'pausing' || runtimeStatus === 'resuming' ? <span>{t('control.runtime.transition_note')}</span> : null}
                {runtime?.error ? <span className={css.ccErrorDetail}>{t('control.runtime.error_reported')}</span> : null}
              </div>
              <div className={css.ccActions}>
                {runtime && runtimeStatus === 'running' ? (
                  <button type="button" className={cx(css.ccBtn, css.ccBtnDanger)} onClick={() => { void requestPause(); }} disabled={busy !== null} data-control-action="pause">{busy === 'pause' ? t('control.runtime.pausing_request') : t('control.runtime.pause')}</button>
                ) : null}
                {runtime && (runtimeStatus === 'paused' || runtimeStatus === 'partial') ? (
                  <button type="button" className={cx(css.ccBtn, css.ccBtnPrimary)} onClick={openResumeDialog} disabled={busy !== null} data-control-action="resume-open">{t('control.resume.open')}</button>
                ) : null}
              </div>
            </div>
            {!runtime ? <p className={css.ccHint}>{t('control.runtime.unavailable_hint')}</p> : null}
            {runtimeStatus === 'running' ? <p className={css.ccHint}>{t('control.runtime.edit_locked_hint')}</p> : null}

            <div className={css.ccRoutesBlock}>
              <h5 className={css.ccSubheading}>{t('control.routes.title')}</h5>
              <div className={css.ccFallbackNotice} role="note">{t('control.routes.fallback_unavailable')}</div>
              {members.length === 0 ? <p className={css.ccEmpty}>{t('control.routes.empty')}</p> : (
                <div className={css.ccCardGrid}>
                  {members.map((member) => <MemberRouteCard key={member.id} member={member} t={t} />)}
                </div>
              )}
            </div>
          </section>

          {/*  Instruction revisions  */}
          <section className={css.ccSection} aria-labelledby={domId + '-instructions'} data-control-section="instructions">
            <div className={css.ccSectionHead}>
              <div>
                <h4 id={domId + '-instructions'} className={css.ccSectionTitle}>{t('control.instruction.title')}</h4>
                <p className={css.ccSectionHint}>{t('control.instruction.hint')}</p>
              </div>
              <span className={cx(css.ccBadge, css.ccBadgeMuted)}>{t('control.instruction.pending_count', { count: pendingInstructions.length })}</span>
            </div>
            <div className={css.ccSplit}>
              <form className={css.ccForm} onSubmit={(event: FormEvent) => { event.preventDefault(); void submitInstruction(); }} noValidate>
                <div className={css.ccField}>
                  <label className={css.ccLabel} htmlFor={domId + '-target'}>{t('control.instruction.target')}</label>
                  <select id={domId + '-target'} className={css.ccSelect} value={editSelection ? editSelection.kind + ':' + editSelection.id : ''} onChange={(event) => onEditSelection(event.target.value)} disabled={!center}>
                    <option value="">{t('control.instruction.target_placeholder')}</option>
                    <optgroup label={t('control.instruction.target_members')}>
                      {members.map((member) => <option key={'m:' + member.id} value={'member:' + member.name}>{member.name}</option>)}
                    </optgroup>
                    <optgroup label={t('control.instruction.target_tasks')}>
                      {tasks.filter((task) => task.state !== 'completed' && task.state !== 'failed' && task.state !== 'cancelled').map((task) => <option key={'t:' + task.id} value={'task:' + task.id}>{task.id} · {excerpt(task.subject, 64)}</option>)}
                    </optgroup>
                  </select>
                </div>
                {editSelection ? (
                  <div className={css.ccCurrentBlock}>
                    <span className={css.ccRouteLabel}>{t('control.instruction.current_effective', { target: editSelection.kind === 'member' ? t('control.instruction.kind_member') : t('control.instruction.kind_task') })}</span>
                    <pre className={css.ccCodeBlock} data-control-effective-instruction>{selectedTarget?.base || t('control.instruction.current_empty')}</pre>
                    {selectedTask ? <span className={css.ccHint}>{t('control.instruction.task_status', { state: selectedTask.state, assignee: selectedTask.assignee || t('control.unassigned') })}</span> : null}
                    {selectedMember?.status === 'removed' ? <span className={css.ccHint}>{t('control.instruction.member_removed')}</span> : null}
                  </div>
                ) : null}
                <div className={css.ccField}>
                  <label className={css.ccLabel} htmlFor={domId + '-instruction'}>{t('control.instruction.field')}</label>
                  <textarea id={domId + '-instruction'} className={css.ccTextarea} rows={5} value={editInstructionText} onChange={(event) => setEditInstructionText(event.target.value)} disabled={!canEdit || busy !== null} aria-describedby={domId + '-instruction-hint'} />
                  <div className={css.ccHintRow}><span id={domId + '-instruction-hint'} className={css.ccHint}>{canEdit ? t('control.instruction.edit_hint') : t('control.instruction.paused_required')}</span><span className={cx(css.ccCount, editInstructionText.length > CONTROL_LIMITS.instruction && css.ccCountOver)}>{editInstructionText.length}/{CONTROL_LIMITS.instruction}</span></div>
                </div>
                <div className={css.ccField}>
                  <label className={css.ccLabel} htmlFor={domId + '-reason'}>{t('control.instruction.reason')}</label>
                  <input id={domId + '-reason'} className={css.ccInput} type="text" value={editReason} onChange={(event) => setEditReason(event.target.value)} disabled={!canEdit || busy !== null} maxLength={CONTROL_LIMITS.reason} autoComplete="off" />
                  <div className={css.ccHintRow}><span className={css.ccHint}>{t('control.instruction.reason_hint')}</span><span className={css.ccCount}>{editReason.length}/{CONTROL_LIMITS.reason}</span></div>
                </div>
                <div className={css.ccActions}>
                  <button type="submit" className={cx(css.ccBtn, css.ccBtnPrimary)} disabled={!canEdit || busy !== null || !editSelection} data-control-action="save-instruction">{busy === 'instruction' ? t('control.instruction.saving') : t('control.instruction.save')}</button>
                  <button type="button" className={cx(css.ccBtn, css.ccBtnGhost)} disabled={!canEdit || busy !== null || !editSelection} onClick={() => { setPrefillTick((value) => value + 1); setEditReason(''); }}>{t('control.instruction.reset')}</button>
                </div>
                <p className={css.ccNoticeInfo} role="note">{t('control.instruction.proposal_notice')}</p>
              </form>
              <div className={css.ccHistory} aria-live="off">
                <h5 className={css.ccSubheading}>{t('control.instruction.history')}</h5>
                {!editSelection ? <p className={css.ccEmpty}>{t('control.instruction.choose_target')}</p> : !selectedHistory || selectedHistory.revisions.length === 0 ? <p className={css.ccEmpty}>{t('control.instruction.no_history')}</p> : (
                  <ol className={css.ccRevisionList}>
                    {[...selectedHistory.revisions].reverse().map((revision) => <RevisionItem key={revision.revision} revision={revision} t={t} />)}
                  </ol>
                )}
                {pendingInstructions.length > 0 ? <p className={css.ccHint}>{t('control.instruction.pending_hint', { count: pendingInstructions.length })}</p> : null}
              </div>
            </div>
          </section>

          {/*  Threads  */}
          <section className={css.ccSection} aria-labelledby={domId + '-threads'} data-control-section="threads">
            <div className={css.ccSectionHead}>
              <div>
                <h4 id={domId + '-threads'} className={css.ccSectionTitle}>{t('control.threads.title')}</h4>
                <p className={css.ccSectionHint}>{t('control.threads.hint')}</p>
              </div>
              <span className={cx(css.ccBadge, css.ccBadgeMuted)}>{t('control.threads.count', { count: center.threads.length })}</span>
            </div>

            <form className={css.ccForm} onSubmit={(event: FormEvent) => { event.preventDefault(); void submitNewThread(); }} noValidate aria-labelledby={domId + '-new-title'}>
              <h5 id={domId + '-new-title'} className={css.ccSubheading}>{t('control.thread.new_title')}</h5>
              <div className={css.ccField}>
                <label className={css.ccLabel} htmlFor={domId + '-new-title-input'}>{t('control.thread.title_label')}</label>
                <input id={domId + '-new-title-input'} className={css.ccInput} type="text" value={newTitle} onChange={(event) => setNewTitle(event.target.value)} placeholder={t('control.thread.title_placeholder')} disabled={busy !== null} maxLength={CONTROL_LIMITS.title} autoComplete="off" />
                <span className={css.ccCount}>{newTitle.length}/{CONTROL_LIMITS.title}</span>
              </div>
              <fieldset className={css.ccFieldset}>
                <legend className={css.ccLabel}>{t('control.thread.participants')}</legend>
                <div className={css.ccCheckGrid}>
                  {['captain', ...members.map((member) => member.name)].filter((name, index, all) => all.indexOf(name) === index).map((name) => (
                    <label key={name} className={css.ccCheck}>
                      <input type="checkbox" checked={newParticipants.includes(name)} onChange={(event) => setNewParticipants((current) => event.target.checked ? (current.includes(name) ? current : [...current, name]) : current.filter((item) => item !== name))} disabled={busy !== null} />
                      <span>{actorLabel(t, name)}{name !== 'captain' ? <span className={css.ccCheckRole}>{t('control.thread.member_role')}</span> : null}</span>
                    </label>
                  ))}
                </div>
                <span className={css.ccHint}>{t('control.thread.participants_hint')}</span>
              </fieldset>
              <div className={css.ccField}>
                <label className={css.ccLabel} htmlFor={domId + '-new-content'}>{t('control.thread.message_label')}</label>
                <textarea id={domId + '-new-content'} className={css.ccTextarea} rows={3} value={newContent} onChange={(event) => setNewContent(event.target.value)} disabled={busy !== null} />
                <div className={css.ccHintRow}><span className={css.ccHint}>{t('control.thread.redaction_hint')}</span><span className={cx(css.ccCount, newContent.length > CONTROL_LIMITS.content && css.ccCountOver)}>{newContent.length}/{CONTROL_LIMITS.content}</span></div>
              </div>
              <div className={css.ccActions}><button type="submit" className={cx(css.ccBtn, css.ccBtnPrimary)} disabled={busy !== null} data-control-action="create-thread">{busy === 'new-thread' ? t('control.thread.creating') : t('control.thread.create')}</button><span className={css.ccHint}>{t('control.thread.acceptance_hint')}</span></div>
            </form>

            {center.threads.length === 0 ? <p className={css.ccEmpty}>{t('control.threads.empty')}</p> : (
              <div className={css.ccSplit}>
                <div className={css.ccThreadList} role="list" aria-label={t('control.threads.list_label')}>
                  {center.threads.map((thread) => {
                    const unread = thread.unread['user'] ?? 0;
                    const activeThread = thread.id === selectedThreadId;
                    return (
                      <button key={thread.id} type="button" role="listitem" className={cx(css.ccThreadButton, activeThread && css.ccThreadButtonActive)} aria-pressed={activeThread} onClick={() => setSelectedThreadId(thread.id)} data-control-thread-id={thread.id}>
                        <span className={css.ccThreadTitle}>{thread.title || thread.id}</span>
                        <span className={css.ccThreadMeta}><span>{t('control.threads.message_count', { count: thread.messages.length })}</span><span aria-hidden="true">·</span><span>{formatTime(thread.updatedAt)}</span></span>
                        <span className={css.ccThreadMeta}>{thread.participants.map((actor) => actorLabel(t, actor)).join(' · ')}</span>
                        {unread > 0 ? <span className={cx(css.ccBadge, css.ccBadgeAccent)} aria-label={t('control.threads.unread_aria', { count: unread })}>{t('control.threads.unread', { count: unread })}</span> : null}
                      </button>
                    );
                  })}
                </div>
                <div className={css.ccThreadBody} aria-labelledby={domId + '-selected-thread'}>
                  {!selectedThread ? <p className={css.ccEmpty}>{t('control.threads.select_empty')}</p> : (() => {
                    const thread = selectedThread;
                    const unread = thread.unread['user'] ?? 0;
                    const messagesById = new Map(thread.messages.map((message) => [message.id, message]));
                    const explicitTarget = replyTo ? messagesById.get(replyTo) : undefined;
                    return (
                      <>
                        <div className={css.ccComposerHead}>
                          <div>
                            <h5 id={domId + '-selected-thread'} className={css.ccSubheading}>{thread.title || thread.id}</h5>
                            <span className={css.ccHint}>{t('control.thread.participants_line', { names: thread.participants.map((actor) => actorLabel(t, actor)).join(', ') })}</span>
                          </div>
                          <button type="button" className={cx(css.ccBtn, css.ccBtnSmall)} onClick={() => { void markRead(thread); }} disabled={busy !== null || unread === 0} data-control-action="mark-thread-read">{busy === 'read:' + thread.id ? t('control.thread.marking_read') : unread > 0 ? t('control.thread.mark_read_count', { count: unread }) : t('control.thread.read_done')}</button>
                        </div>
                        <div className={css.ccMessages} role="log" aria-label={t('control.thread.messages_label')} aria-relevant="additions">
                          {thread.messages.map((message) => {
                            const quote = message.replyTo ? messagesById.get(message.replyTo) : undefined;
                            const own = message.from === 'user';
                            return (
                              <div key={message.id} ref={(element) => { if (element) messageRefs.current.set(message.id, element); else messageRefs.current.delete(message.id); }} tabIndex={-1} className={cx(css.ccMessage, own && css.ccMessageOwn, css.ccMessageFocus)} data-control-message-id={message.id} data-from={message.from} data-reply-to={message.replyTo ?? ''}>
                                <div className={css.ccMessageHead}>
                                  <span className={css.ccMessageAuthor}>{actorLabel(t, message.from)}{own ? <span className={css.ccMessageYou}>{t('control.thread.you')}</span> : null}</span>
                                  <span className={css.ccMessageTime}><span className={css.ccMessageSeq}>#{message.sequence}</span> {formatTime(message.createdAt)}</span>
                                </div>
                                {message.replyTo ? (
                                  <div className={css.ccReplyQuote} data-control-reply-quote>
                                    <span aria-hidden="true">↳ </span>{quote ? t('control.thread.reply_quote', { actor: actorLabel(t, quote.from), sequence: quote.sequence, excerpt: excerpt(quote.content) }) : t('control.thread.reply_quote_missing', { id: message.replyTo })}
                                  </div>
                                ) : null}
                                <div className={css.ccMessageContent}>{message.content}</div>
                                <div className={css.ccMessageFooter}>
                                  {message.deliveries.length > 0 ? message.deliveries.map((delivery) => (
                                    <span key={delivery.mailboxMessageId} className={cx(css.ccBadge, delivery.state === 'delivered' ? css.ccBadgeGood : css.ccBadgeWarn)} data-delivery-state={delivery.state} data-delivery-recipient={delivery.recipient}>{delivery.state === 'delivered' ? t('control.delivery.delivered', { recipient: actorLabel(t, delivery.recipient) }) : t('control.delivery.queued', { recipient: actorLabel(t, delivery.recipient) })}</span>
                                  )) : null}
                                  <button type="button" className={cx(css.ccBtn, css.ccBtnGhost, css.ccBtnSmall)} onClick={() => { setReplyTo(message.id); setReplyFocusTick((value) => value + 1); }} aria-label={t('control.thread.reply_to_aria', { actor: actorLabel(t, message.from), sequence: message.sequence })} data-control-action="reply-to">{t('control.thread.reply_to')}</button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                        <form className={css.ccComposer} onSubmit={(event: FormEvent) => { event.preventDefault(); void submitReply(); }} noValidate>
                          <div className={css.ccComposerHead}>
                            <label className={css.ccLabel} htmlFor={domId + '-reply'}>{t('control.thread.reply_label')}</label>
                            {explicitTarget ? <span className={css.ccComposerTarget}>{t('control.thread.replying_to', { actor: actorLabel(t, explicitTarget.from), sequence: explicitTarget.sequence, excerpt: excerpt(explicitTarget.content, 80) })} <button type="button" className={cx(css.ccBtn, css.ccBtnGhost, css.ccBtnSmall)} onClick={() => { setReplyTo(null); setReplyFocusTick((value) => value + 1); }}>{t('control.thread.reply_clear')}</button></span> : <span className={css.ccHint}>{t('control.thread.reply_default')}</span>}
                          </div>
                          <textarea ref={replyRef} id={domId + '-reply'} className={css.ccTextarea} rows={3} value={replyText} onChange={(event) => setReplyText(event.target.value)} disabled={busy !== null} />
                          <div className={css.ccHintRow}><span className={css.ccHint}>{t('control.thread.reply_hint')}</span><span className={cx(css.ccCount, replyText.length > CONTROL_LIMITS.content && css.ccCountOver)}>{replyText.length}/{CONTROL_LIMITS.content}</span></div>
                          <div className={css.ccActions}><button type="submit" className={cx(css.ccBtn, css.ccBtnPrimary)} disabled={busy !== null} data-control-action="send-reply">{busy === 'reply' ? t('control.thread.sending') : t('control.thread.send_reply')}</button></div>
                        </form>
                      </>
                    );
                  })()}
                </div>
              </div>
            )}
          </section>

          {/*  Notifications  */}
          <section className={css.ccSection} aria-labelledby={domId + '-notifications'} data-control-section="notifications">
            <div className={css.ccSectionHead}>
              <div>
                <h4 id={domId + '-notifications'} className={css.ccSectionTitle}>{t('control.notifications.title')}</h4>
                <p className={css.ccSectionHint}>{t('control.notifications.hint')}</p>
              </div>
              <span className={cx(css.ccBadge, unreadNotifications > 0 ? css.ccBadgeWarn : css.ccBadgeMuted)} data-unread-notifications={unreadNotifications}>{t('control.notifications.unread_count', { count: unreadNotifications })}</span>
            </div>
            <div className={css.ccFilters} role="group" aria-label={t('control.notifications.filter_label')}>
              {(['all', 'unread', 'task_completed', 'member_stalled', 'approval_required'] as ThreadFilter[]).map((filter) => (
                <button key={filter} type="button" className={cx(css.ccFilter, notificationFilter === filter && css.ccFilterActive)} aria-pressed={notificationFilter === filter} onClick={() => setNotificationFilter(filter)} data-notification-filter={filter}>{t(('control.notifications.filter_' + filter) as AgentTeamsLocaleKey)}</button>
              ))}
              <button type="button" className={cx(css.ccBtn, css.ccBtnSmall)} onClick={() => { void markNotifications({ all: true }); }} disabled={busy !== null || unreadNotifications === 0} data-control-action="mark-all-notifications">{busy === 'notifications' ? t('control.notifications.marking') : t('control.notifications.mark_all')}</button>
            </div>
            {visibleNotifications.length === 0 ? <p className={css.ccEmpty}>{notificationFilter === 'all' ? t('control.notifications.empty') : t('control.notifications.empty_filter')}</p> : (
              <ul className={css.ccNotifList}>
                {visibleNotifications.map((notification) => <NotificationItem key={notification.id} notification={notification} t={t} busy={busy !== null} onMark={(id) => { void markNotifications({ ids: [id] }); }} />)}
              </ul>
            )}
            <p className={css.ccHint}>{t('control.notifications.prose_note')}</p>
          </section>
        </>
      ) : null}

      <Modal
        open={resumeOpen && resumeTarget !== null}
        onClose={() => { if (busy !== 'resume') setResumeOpen(false); }}
        title={t('control.resume.title')}
        closeLabel={t('control.resume.cancel')}
        description={resumeTarget ? t('control.resume.body', { count: pendingInstructions.length, revision: resumeTarget.revision, epoch: resumeTarget.epoch }) : undefined}
        className={cx(css.ccModal, theme.porcelainScope)}
        footer={(
          <span className={cx(css.ccDialogActions, theme.porcelainScope)}>
            <button type="button" className={cx(css.ccBtn, css.ccBtnGhost)} onClick={() => { if (busy !== 'resume') setResumeOpen(false); }} disabled={busy === 'resume'} data-modal-autofocus data-control-action="resume-cancel">{t('control.resume.cancel')}</button>
            <button type="button" className={cx(css.ccBtn, css.ccBtnPrimary)} onClick={() => { void confirmResume(); }} disabled={busy !== null} data-control-action="resume-confirm">{busy === 'resume' ? t('control.resume.confirming') : t('control.resume.confirm')}</button>
          </span>
        )}
      >
        <div className={cx(css.ccDialogText, theme.porcelainScope)} data-control-dialog="resume" data-control-dialog-host="dsh-ui-primitives">
          <p>{t('control.resume.scope_notice')}</p>
          {pendingInstructions.length > 0 ? (
            <ul className={css.ccDialogList}>
              {pendingInstructions.map((item) => <li key={item.revision.revision + ':' + item.target.kind + ':' + item.target.id}><strong>{item.target.kind === 'member' ? t('control.instruction.kind_member') : t('control.instruction.kind_task')} {actorLabel(t, item.target.id)}</strong> · {t('control.resume.revision_label', { revision: item.revision.revision })} — {excerpt(item.revision.next, 120)}</li>)}
            </ul>
          ) : <p>{t('control.resume.no_pending')}</p>}
          <p>{t('control.resume.no_wake')}</p>
          {feedback?.tone === 'error' ? <div className={css.ccFeedbackError} role="alert"><span>{feedback.text}</span>{feedback.code ? <code>{feedback.code}</code> : null}</div> : null}
        </div>
      </Modal>
    </div>
  );
}

function MemberRouteCard({ member, t }: { member: ActivityMember; t: AgentTeamsTranslate }) {
  const primary = routeValue(member.initialProvider, member.initialModel);
  const effective = routeValue(member.provider, member.model);
  const activeEffort = member.reasoningEffort || '';
  const fallback = member.fallbackActive === true || member.routeSource === 'fallback';
  const manual = member.routeSource === 'manual';
  return (
    <article className={css.ccMemberCard} data-member-route={member.name} data-route-source={member.routeSource ?? 'primary'} data-fallback-active={fallback ? 'true' : 'false'}>
      <div className={css.ccMemberTop}>
        <div><strong className={css.ccMemberName}>{member.name}</strong><span className={css.ccMemberRole}>{member.role}</span></div>
        <span className={cx(css.ccBadge, fallback ? css.ccBadgeWarn : manual ? css.ccBadgeAccent : css.ccBadgeMuted)}>{fallback ? t('control.routes.source_fallback') : manual ? t('control.routes.source_manual') : t('control.routes.source_primary')}</span>
      </div>
      <dl className={css.ccRouteGrid}>
        <div><dt className={css.ccRouteLabel}>{t('control.routes.effective')}</dt><dd className={css.ccRouteValue} data-effective-model>{effective || t('control.routes.not_reported')}</dd></div>
        <div><dt className={css.ccRouteLabel}>{t('control.routes.requested_effort')}</dt><dd className={css.ccRouteValue}>{activeEffort || t('control.routes.not_set')}</dd></div>
        <div><dt className={css.ccRouteLabel}>{t('control.routes.initial')}</dt><dd className={css.ccRouteValue}>{primary || t('control.routes.not_reported')}</dd></div>
        <div><dt className={css.ccRouteLabel}>{t('control.routes.chain')}</dt><dd className={css.ccRouteValue}>{t('control.routes.chain_unavailable')}</dd></div>
      </dl>
      {fallback ? <p className={css.ccHint}>{t('control.routes.fallback_active_note')}</p> : null}
    </article>
  );
}

function RevisionItem({ revision, t }: { revision: InstructionRevision; t: AgentTeamsTranslate }) {
  return (
    <li className={css.ccRevision} data-revision={revision.revision} data-revision-status={revision.status}>
      <div className={css.ccRevisionHead}>
        <strong>{t('control.instruction.revision_number', { revision: revision.revision })}</strong>
        <span className={cx(css.ccBadge, revision.status === 'applied' ? css.ccBadgeGood : revision.status === 'rejected' ? css.ccBadgeBad : revision.status === 'applying' ? css.ccBadgeAccent : css.ccBadgeWarn)}>{instructionStatusLabel(t, revision.status)}</span>
        <span className={css.ccMessageTime}>{formatTime(revision.editedAt)} · {actorLabel(t, revision.editedBy)}</span>
      </div>
      <div className={css.ccRevisionBody}>
        <span className={css.ccRouteLabel}>{t('control.instruction.proposed')}</span>
        <pre className={css.ccCodeBlock}>{revision.next}</pre>
        {revision.previous && revision.previous !== revision.next ? <><span className={css.ccRouteLabel}>{t('control.instruction.previous')}</span><pre className={cx(css.ccCodeBlock, css.ccCodePrevious)}>{revision.previous}</pre></> : null}
        <div className={css.ccHint}>{t('control.instruction.reason_line', { reason: revision.reason })}</div>
        {revision.appliedAt !== undefined && revision.appliedEpoch !== undefined ? <div className={css.ccHint}>{t('control.instruction.applied_line', { time: formatTime(revision.appliedAt), epoch: revision.appliedEpoch })}</div> : null}
        {revision.status === 'applying' && revision.appliedEpoch !== undefined ? <div className={css.ccHint}>{t('control.instruction.applying_line', { epoch: revision.appliedEpoch })}</div> : null}
        {revision.rejectionReason ? <div className={css.ccErrorDetail}>{t('control.instruction.rejected_line', { reason: revision.rejectionReason })}</div> : null}
      </div>
    </li>
  );
}

function NotificationItem({ notification, t, busy, onMark }: { notification: ControlNotification; t: AgentTeamsTranslate; busy: boolean; onMark: (id: string) => void }) {
  const unread = notification.readAt === undefined;
  const typeLabel = notification.type === 'task_completed' ? t('control.notification.type_task_completed') : notification.type === 'member_stalled' ? t('control.notification.type_member_stalled') : t('control.notification.type_approval_required');
  return (
    <li className={cx(css.ccNotifItem, unread && css.ccNotifUnread)} data-notification-id={notification.id} data-notification-type={notification.type} data-notification-unread={unread ? 'true' : 'false'}>
      <div className={css.ccNotifMain}>
        <div className={css.ccNotifTop}>
          <span className={cx(css.ccBadge, unread ? css.ccBadgeAccent : css.ccBadgeMuted)}>{unread ? t('control.notification.unread') : t('control.notification.read')}</span>
          <span className={cx(css.ccBadge, css.ccBadgeMuted)}>{typeLabel}</span>
          <span className={css.ccMessageTime}>{formatTime(notification.createdAt)}</span>
        </div>
        <strong className={css.ccNotifTitle}>{notification.title}</strong>
        <p className={css.ccNotifSummary}>{notification.summary}</p>
      </div>
      {unread ? <button type="button" className={cx(css.ccBtn, css.ccBtnSmall)} onClick={() => onMark(notification.id)} disabled={busy} aria-label={t('control.notification.mark_one_aria', { title: notification.title })} data-control-action="mark-notification-read">{t('control.notification.mark_read')}</button> : null}
    </li>
  );
}
