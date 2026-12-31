import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * Control-center collaboration surface: threaded chat, pause/edit/resume
 * instruction workflow, notifications and live member-route visibility.
 * Every change is confirmed by the server response and a fresh snapshot read.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { CONTROL_LIMITS, ControlCenterRequestError, controlErrorKey, conflictRevision, createIntentTracker, createThread, editInstruction, errorDetailsLabel, fetchControlLive, markNotificationsRead, markThreadRead, pauseTeam, replyToThread, resumeTeam, validateInstructionDraft, validateReplyDraft, validateThreadDraft, makeRequestId, } from "./control-center-view.js";
import theme from './ThemeTokens.module.css';
import css from './ControlCenter.module.css';
const DEFAULT_FETCH = (input, init) => fetch(input, init);
const POLL_DEFAULT_MS = 4000;
function cx(...values) { return values.filter(Boolean).join(' '); }
function formatTime(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms))
        return '';
    try {
        return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(ms));
    }
    catch {
        return new Date(ms).toISOString();
    }
}
function excerpt(text, limit = 140) { return text.length <= limit ? text : text.slice(0, limit - 1) + ''; }
function routeValue(provider, model) {
    if (provider && model)
        return provider + ' / ' + model;
    return provider || model || '';
}
function actorLabel(t, actor) {
    if (actor === 'user')
        return t('control.actor.user');
    if (actor === 'captain')
        return t('control.actor.captain');
    return actor;
}
function statusTone(status) {
    if (status === 'running')
        return css.ccBadgeGood ?? '';
    if (status === 'paused' || status === 'partial')
        return css.ccBadgeWarn ?? '';
    if (status === 'pausing' || status === 'resuming')
        return css.ccBadgeAccent ?? '';
    return css.ccBadgeMuted ?? '';
}
const RUNTIME_STATUS_KEYS = {
    running: 'control.runtime.running', pausing: 'control.runtime.pausing', paused: 'control.runtime.paused',
    resuming: 'control.runtime.resuming', partial: 'control.runtime.partial',
};
function runtimeLabel(t, status) {
    const key = RUNTIME_STATUS_KEYS[status];
    return key ? t(key) : status;
}
function instructionStatusLabel(t, status) {
    if (status === 'pending')
        return t('control.instruction.status_pending');
    if (status === 'applying')
        return t('control.instruction.status_applying');
    if (status === 'applied')
        return t('control.instruction.status_applied');
    return t('control.instruction.status_rejected');
}
function errorMessage(t, error) {
    const key = controlErrorKey(error);
    const code = error instanceof ControlCenterRequestError ? error.code : undefined;
    if (key === 'revision_conflict') {
        const revision = conflictRevision(error);
        if (revision !== null)
            return { tone: 'error', text: t('control.error.revision_conflict_current', { revision }), ...(code ? { code } : {}), detail: null };
    }
    return { tone: 'error', text: t(('control.error.' + key)), ...(code ? { code } : {}), detail: errorDetailsLabel(error) };
}
function validationMessage(t, issue) {
    if (!issue)
        return null;
    return t(('control.validation.' + issue));
}
export function ControlCenterPanel({ sessionId, teamId, active, t, fetchImpl, pollMs = POLL_DEFAULT_MS, requestIdFactory }) {
    const domId = useId();
    const rootRef = useRef(null);
    const fetchRef = useRef(DEFAULT_FETCH);
    fetchRef.current = fetchImpl ?? DEFAULT_FETCH;
    const idFactoryRef = useRef(requestIdFactory ?? (() => makeRequestId('ui')));
    idFactoryRef.current = requestIdFactory ?? (() => makeRequestId('ui'));
    const intentsRef = useRef(createIntentTracker(() => idFactoryRef.current()));
    const scope = useMemo(() => ({ sessionId, teamId }), [sessionId, teamId]);
    const [center, setCenter] = useState(null);
    const [team, setTeam] = useState(null);
    const [status, setStatus] = useState(active && sessionId && teamId ? 'loading' : 'idle');
    const [loadError, setLoadError] = useState(null);
    const [lastUpdated, setLastUpdated] = useState(null);
    const [feedback, setFeedback] = useState(null);
    const [focusTick, setFocusTick] = useState(0);
    const feedbackRef = useRef(null);
    const reloadRef = useRef(async () => null);
    // Selection and drafts
    const [selectedThreadId, setSelectedThreadId] = useState(null);
    const [replyTo, setReplyTo] = useState(null);
    const [replyText, setReplyText] = useState('');
    const [newTitle, setNewTitle] = useState('');
    const [newContent, setNewContent] = useState('');
    const [newParticipants, setNewParticipants] = useState(['captain']);
    const [focusMessageId, setFocusMessageId] = useState(null);
    const [replyFocusTick, setReplyFocusTick] = useState(0);
    const replyRef = useRef(null);
    const messageRefs = useRef(new Map());
    const [busy, setBusy] = useState(null);
    const [editSelection, setEditSelection] = useState(null);
    const [editInstructionText, setEditInstructionText] = useState('');
    const [editReason, setEditReason] = useState('');
    const [prefillTick, setPrefillTick] = useState(0);
    const prefillKeyRef = useRef('');
    const [resumeOpen, setResumeOpen] = useState(false);
    const [resumeTarget, setResumeTarget] = useState(null);
    const [notificationFilter, setNotificationFilter] = useState('all');
    const notify = useCallback((next) => { setFeedback(next); setFocusTick((value) => value + 1); }, []);
    // Reset scope-local state when switching teams.
    useEffect(() => {
        setCenter(null);
        setTeam(null);
        setLoadError(null);
        setLastUpdated(null);
        setFeedback(null);
        setSelectedThreadId(null);
        setReplyTo(null);
        setReplyText('');
        setNewTitle('');
        setNewContent('');
        setNewParticipants(['captain']);
        setEditSelection(null);
        setEditInstructionText('');
        setEditReason('');
        setResumeOpen(false);
        setResumeTarget(null);
        setNotificationFilter('all');
        prefillKeyRef.current = '';
        intentsRef.current = createIntentTracker(() => idFactoryRef.current());
        setStatus(active && sessionId && teamId ? 'loading' : 'idle');
    }, [sessionId, teamId, active]);
    // Live polling with a single in-flight request, visibility pause and abort on cleanup.
    useEffect(() => {
        if (!active || !sessionId || !teamId)
            return;
        let disposed = false;
        const controller = new AbortController();
        let inFlight = null;
        let again = false;
        const tick = () => {
            if (disposed)
                return Promise.resolve(null);
            if (inFlight) {
                again = true;
                return inFlight;
            }
            inFlight = (async () => {
                try {
                    const data = await fetchControlLive(scope, (input, init) => fetchRef.current(input, init), controller.signal);
                    if (disposed)
                        return null;
                    setCenter(data.center);
                    setTeam(data.team);
                    setStatus('ready');
                    setLoadError(null);
                    setLastUpdated(Date.now());
                    return data;
                }
                catch (error) {
                    if (disposed || (error instanceof ControlCenterRequestError && error.code === 'aborted'))
                        return null;
                    setLoadError(error);
                    setStatus((previous) => previous === 'ready' || previous === 'stale' ? 'stale' : 'error');
                    return null;
                }
                finally {
                    inFlight = null;
                    if (again && !disposed) {
                        again = false;
                        void tick();
                    }
                }
            })();
            return inFlight;
        };
        reloadRef.current = tick;
        void tick();
        const timer = setInterval(() => { if (document.visibilityState !== 'hidden')
            void tick(); }, Math.max(250, pollMs));
        const onVisibility = () => { if (document.visibilityState === 'visible')
            void tick(); };
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            disposed = true;
            controller.abort();
            clearInterval(timer);
            document.removeEventListener('visibilitychange', onVisibility);
            reloadRef.current = async () => null;
        };
    }, [active, scope, pollMs]);
    useEffect(() => { if (focusTick > 0 && !feedback?.keepMessageFocus)
        feedbackRef.current?.focus(); }, [focusTick, feedback]);
    // Keep a valid selected thread, preferring the oldest when nothing is selected.
    useEffect(() => {
        if (!center)
            return;
        setSelectedThreadId((current) => current && center.threads.some((thread) => thread.id === current) ? current : center.threads[0]?.id ?? null);
    }, [center]);
    useEffect(() => { setReplyTo(null); setReplyText(''); }, [selectedThreadId]);
    useEffect(() => {
        if (!focusMessageId)
            return;
        const element = messageRefs.current.get(focusMessageId);
        if (element) {
            element.focus();
            if (typeof element.scrollIntoView === 'function')
                element.scrollIntoView({ block: 'nearest' });
            setFocusMessageId(null);
        }
    }, [focusMessageId, center, selectedThreadId]);
    useEffect(() => { if (replyFocusTick > 0)
        replyRef.current?.focus(); }, [replyFocusTick]);
    const runtime = team?.runtimeControl;
    const runtimeStatus = runtime?.status ?? 'running';
    const canEdit = runtimeStatus === 'paused' || runtimeStatus === 'partial';
    const selectedThread = center?.threads.find((thread) => thread.id === selectedThreadId) ?? null;
    const members = useMemo(() => (team?.members ?? []).filter((member) => member.status !== 'removed'), [team]);
    const tasks = team?.tasks ?? [];
    const pendingInstructions = useMemo(() => {
        const out = [];
        for (const history of center?.instructions ?? [])
            for (const revision of history.revisions)
                if (revision.status === 'pending' || revision.status === 'applying')
                    out.push({ target: history.target, revision });
        return out;
    }, [center]);
    const targetForSelection = useCallback((selection) => {
        if (!selection)
            return { base: '', latestPending: null };
        const history = center?.instructions.find((item) => item.target.kind === selection.kind && item.target.id === selection.id);
        const latestPending = history ? [...history.revisions].reverse().find((revision) => revision.status === 'pending' || revision.status === 'applying') ?? null : null;
        let base = '';
        if (selection.kind === 'member')
            base = team?.members.find((member) => member.name === selection.id)?.executionPrompt ?? '';
        else
            base = team?.tasks.find((task) => task.id === selection.id)?.description ?? '';
        return { base: base || latestPending?.previous || '', latestPending };
    }, [center, team]);
    // Prefill only when the target changes or our own accepted edit creates a new pending revision.
    useEffect(() => {
        if (!editSelection) {
            prefillKeyRef.current = '';
            return;
        }
        const { base, latestPending } = targetForSelection(editSelection);
        const naturalKey = editSelection.kind + ':' + editSelection.id + ':' + base + ':' + (latestPending?.revision ?? '');
        const key = naturalKey + ':' + prefillTick;
        if (prefillKeyRef.current === key)
            return;
        prefillKeyRef.current = key;
        setEditInstructionText(latestPending?.next ?? base);
        setEditReason('');
    }, [editSelection, targetForSelection, prefillTick]);
    if (!active || !sessionId || !teamId)
        return null;
    const startFeedback = () => { setFeedback(null); };
    const onEditSelection = (key) => {
        if (key === '') {
            setEditSelection(null);
            return;
        }
        const colon = key.indexOf(':');
        setEditSelection({ kind: key.slice(0, colon), id: key.slice(colon + 1) });
    };
    async function submitNewThread() {
        const issue = validateThreadDraft({ participants: newParticipants, content: newContent, ...(newTitle.trim() ? { title: newTitle.trim() } : {}) });
        const invalid = validationMessage(t, issue);
        if (invalid) {
            notify({ tone: 'error', text: invalid });
            return;
        }
        const title = newTitle.trim();
        const payload = JSON.stringify({ participants: newParticipants, content: newContent, title });
        const requestId = intentsRef.current.for('new-thread', payload);
        setBusy('new-thread');
        startFeedback();
        try {
            const receipt = await createThread(scope, { participants: newParticipants, content: newContent, ...(title ? { title } : {}), requestId }, (input, init) => fetchRef.current(input, init));
            intentsRef.current.settle('new-thread');
            setNewTitle('');
            setNewContent('');
            setNewParticipants(['captain']);
            setSelectedThreadId(receipt.thread.id);
            const newest = receipt.thread.messages[receipt.thread.messages.length - 1];
            setFocusMessageId(newest?.id ?? null);
            await reloadRef.current();
            notify({ tone: 'success', text: receipt.replayed ? t('control.thread.create_replayed') : t('control.thread.create_accepted'), keepMessageFocus: true });
        }
        catch (error) {
            notify(errorMessage(t, error));
        }
        finally {
            setBusy(null);
        }
    }
    async function submitReply() {
        if (!selectedThread)
            return;
        const issue = validateReplyDraft(replyText);
        const invalid = validationMessage(t, issue);
        if (invalid) {
            notify({ tone: 'error', text: invalid });
            return;
        }
        const payload = JSON.stringify({ threadId: selectedThread.id, replyTo: replyTo ?? '', content: replyText });
        const requestId = intentsRef.current.for('reply:' + selectedThread.id, payload);
        setBusy('reply');
        startFeedback();
        try {
            const receipt = await replyToThread(scope, { threadId: selectedThread.id, content: replyText, ...(replyTo ? { replyTo } : {}), requestId }, (input, init) => fetchRef.current(input, init));
            intentsRef.current.settle('reply:' + selectedThread.id);
            setReplyText('');
            setReplyTo(null);
            const newest = receipt.thread.messages[receipt.thread.messages.length - 1];
            setFocusMessageId(newest?.id ?? null);
            await reloadRef.current();
            notify({ tone: 'success', text: receipt.replayed ? t('control.thread.reply_replayed') : t('control.thread.reply_accepted'), keepMessageFocus: true });
        }
        catch (error) {
            notify(errorMessage(t, error));
        }
        finally {
            setBusy(null);
        }
    }
    async function markRead(thread) {
        setBusy('read:' + thread.id);
        startFeedback();
        try {
            await markThreadRead(scope, thread.id, undefined, (input, init) => fetchRef.current(input, init));
            await reloadRef.current();
            notify({ tone: 'success', text: t('control.thread.read_confirmed') });
        }
        catch (error) {
            notify(errorMessage(t, error));
        }
        finally {
            setBusy(null);
        }
    }
    async function submitInstruction() {
        if (!editSelection) {
            notify({ tone: 'error', text: t('control.validation.target_required') });
            return;
        }
        const issue = validateInstructionDraft({ instruction: editInstructionText, reason: editReason });
        const invalid = validationMessage(t, issue);
        if (invalid) {
            notify({ tone: 'error', text: invalid });
            return;
        }
        const target = { kind: editSelection.kind, id: editSelection.id };
        const payload = JSON.stringify({ target, instruction: editInstructionText, reason: editReason, expected: runtime?.revision ?? null });
        const requestId = intentsRef.current.for('instruction', payload);
        setBusy('instruction');
        startFeedback();
        try {
            const receipt = await editInstruction(scope, { target, instruction: editInstructionText, reason: editReason, ...(runtime?.revision === undefined ? {} : { expectedTeamRevision: runtime.revision }), requestId }, (input, init) => fetchRef.current(input, init));
            intentsRef.current.settle('instruction');
            await reloadRef.current();
            setPrefillTick((value) => value + 1);
            notify({ tone: 'success', text: receipt.replayed ? t('control.instruction.accepted_replayed', { revision: receipt.revision.revision }) : t('control.instruction.accepted', { revision: receipt.revision.revision }) });
        }
        catch (error) {
            notify(errorMessage(t, error));
        }
        finally {
            setBusy(null);
        }
    }
    async function requestPause() {
        if (!runtime)
            return;
        setBusy('pause');
        startFeedback();
        try {
            await pauseTeam(scope, runtime.revision, (input, init) => fetchRef.current(input, init));
            await reloadRef.current();
            notify({ tone: 'info', text: t('control.runtime.pause_requested') });
        }
        catch (error) {
            notify(errorMessage(t, error));
        }
        finally {
            setBusy(null);
        }
    }
    function openResumeDialog() {
        if (!runtime)
            return;
        setResumeTarget({ revision: runtime.revision, epoch: runtime.epoch });
        setResumeOpen(true);
    }
    async function confirmResume() {
        if (!resumeTarget)
            return;
        const payload = JSON.stringify({ resume: teamId, revision: resumeTarget.revision, epoch: resumeTarget.epoch, pending: pendingInstructions.map((item) => item.revision.revision) });
        const requestId = intentsRef.current.for('resume', payload);
        setBusy('resume');
        startFeedback();
        try {
            await resumeTeam(scope, resumeTarget.revision, requestId, 'ui-control-center', (input, init) => fetchRef.current(input, init));
            intentsRef.current.settle('resume');
            const fresh = await reloadRef.current();
            setResumeOpen(false);
            if (fresh?.team.runtimeControl?.status === 'running') {
                notify({ tone: 'success', text: t('control.resume.confirmed', { epoch: fresh.team.runtimeControl.epoch }), });
            }
            else {
                notify({ tone: 'info', text: t('control.resume.pending_confirmation') });
            }
        }
        catch (error) {
            notify(errorMessage(t, error));
        }
        finally {
            setBusy(null);
        }
    }
    async function markNotifications(which) {
        setBusy('notifications');
        startFeedback();
        try {
            const receipt = await markNotificationsRead(scope, which, (input, init) => fetchRef.current(input, init));
            await reloadRef.current();
            notify({ tone: 'success', text: t('control.notification.read_receipt', { marked: receipt.marked, unread: receipt.unread }) });
        }
        catch (error) {
            notify(errorMessage(t, error));
        }
        finally {
            setBusy(null);
        }
    }
    const stale = status === 'stale';
    const initialLoading = status === 'loading' && !center;
    const initialError = status === 'error' && !center;
    const visibleNotifications = useMemo(() => {
        const rows = center?.notifications ?? [];
        if (notificationFilter === 'all')
            return rows;
        if (notificationFilter === 'unread')
            return rows.filter((item) => item.readAt === undefined);
        return rows.filter((item) => item.type === notificationFilter);
    }, [center, notificationFilter]);
    const unreadNotifications = center?.unreadNotifications ?? 0;
    const selectedHistory = editSelection && center ? center.instructions.find((item) => item.target.kind === editSelection.kind && item.target.id === editSelection.id) : undefined;
    const selectedTarget = editSelection ? targetForSelection(editSelection) : null;
    const selectedMember = editSelection?.kind === 'member' ? team?.members.find((member) => member.name === editSelection.id) : undefined;
    const selectedTask = editSelection?.kind === 'task' ? team?.tasks.find((task) => task.id === editSelection.id) : undefined;
    return (_jsxs("div", { className: css.cc, ref: rootRef, "data-control-center": true, "data-control-status": status, "aria-busy": initialLoading || busy !== null, children: [_jsxs("header", { className: css.ccHead, children: [_jsxs("div", { className: css.ccTitleGroup, children: [_jsx("span", { className: css.ccEyebrow, children: t('control.eyebrow') }), _jsx("h3", { className: css.ccTitle, children: t('control.title') }), _jsx("p", { className: css.ccSubtitle, children: t('control.subtitle') })] }), _jsxs("div", { className: css.ccSyncRow, children: [_jsx("span", { className: cx(css.ccSyncDot, stale && css.ccSyncDotStale), "aria-hidden": "true" }), _jsx("span", { role: "status", "aria-live": "polite", children: initialLoading ? t('control.loading') : stale ? t('control.stale_badge') : lastUpdated ? t('control.synced', { time: formatTime(lastUpdated) }) : t('control.connecting') }), _jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnGhost, css.ccBtnSmall), onClick: () => { void reloadRef.current(); }, disabled: initialLoading || busy !== null, children: t('control.refresh') })] })] }), initialLoading ? (_jsxs("div", { className: css.ccLoading, role: "status", "aria-live": "polite", children: [_jsx("span", { className: css.ccSpinner, "aria-hidden": "true" }), _jsx("span", { children: t('control.loading') })] })) : null, initialError ? (_jsxs("div", { className: css.ccNoticeError, role: "alert", "data-control-error-code": loadError instanceof ControlCenterRequestError ? loadError.code : 'request_failed', children: [_jsx("strong", { children: t('control.load_failed_title') }), _jsx("p", { children: errorMessage(t, loadError).text }), loadError instanceof ControlCenterRequestError ? _jsx("code", { children: loadError.code }) : null, _jsx("div", { className: css.ccActions, children: _jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnPrimary), onClick: () => { setStatus('loading'); void reloadRef.current(); }, children: t('control.retry') }) })] })) : null, stale ? (_jsxs("div", { className: css.ccNoticeWarn, role: "status", "data-control-stale": true, children: [_jsx("strong", { children: t('control.stale_title') }), _jsx("span", { children: t('control.stale_body', { time: formatTime(lastUpdated) }) }), _jsxs("span", { className: css.ccErrorDetail, children: [errorMessage(t, loadError).text, loadError instanceof ControlCenterRequestError ? ' · ' + loadError.code : ''] }), _jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnSmall), onClick: () => { void reloadRef.current(); }, disabled: busy !== null, children: t('control.retry') })] })) : null, feedback ? (_jsxs("div", { ref: feedbackRef, tabIndex: -1, className: cx(css.ccFeedback, feedback.tone === 'error' ? css.ccFeedbackError : feedback.tone === 'success' ? css.ccFeedbackSuccess : css.ccFeedbackInfo), role: feedback.tone === 'error' ? 'alert' : 'status', "aria-live": feedback.tone === 'error' ? 'assertive' : 'polite', "data-control-feedback": feedback.tone, "data-control-error-code": feedback.code, children: [_jsxs("div", { className: css.ccFeedbackText, children: [_jsx("span", { children: feedback.text }), feedback.code ? _jsx("code", { children: feedback.code }) : null, feedback.detail ? _jsx("span", { className: css.ccErrorDetail, children: feedback.detail }) : null] }), _jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnGhost, css.ccBtnSmall), onClick: () => setFeedback(null), "aria-label": t('control.dismiss'), children: t('control.dismiss') })] })) : null, center && team ? (_jsxs(_Fragment, { children: [_jsxs("section", { className: css.ccSection, "aria-labelledby": domId + '-runtime', children: [_jsxs("div", { className: css.ccSectionHead, children: [_jsxs("div", { children: [_jsx("h4", { id: domId + '-runtime', className: css.ccSectionTitle, children: t('control.runtime.title') }), _jsx("p", { className: css.ccSectionHint, children: t('control.runtime.hint') })] }), _jsx("span", { className: cx(css.ccBadge, statusTone(runtimeStatus)), "data-runtime-status": runtimeStatus, children: runtimeLabel(t, runtimeStatus) })] }), _jsxs("div", { className: css.ccRuntimeBar, children: [_jsxs("div", { className: css.ccRuntimeMeta, children: [runtime ? _jsx("span", { children: t('control.runtime.meta', { revision: runtime.revision, epoch: runtime.epoch }) }) : _jsx("span", { children: t('control.runtime.no_snapshot') }), runtimeStatus === 'partial' ? _jsx("span", { children: t('control.runtime.partial_note') }) : null, runtimeStatus === 'pausing' || runtimeStatus === 'resuming' ? _jsx("span", { children: t('control.runtime.transition_note') }) : null, runtime?.error ? _jsx("span", { className: css.ccErrorDetail, children: t('control.runtime.error_reported') }) : null] }), _jsxs("div", { className: css.ccActions, children: [runtime && runtimeStatus === 'running' ? (_jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnDanger), onClick: () => { void requestPause(); }, disabled: busy !== null, "data-control-action": "pause", children: busy === 'pause' ? t('control.runtime.pausing_request') : t('control.runtime.pause') })) : null, runtime && (runtimeStatus === 'paused' || runtimeStatus === 'partial') ? (_jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnPrimary), onClick: openResumeDialog, disabled: busy !== null, "data-control-action": "resume-open", children: t('control.resume.open') })) : null] })] }), !runtime ? _jsx("p", { className: css.ccHint, children: t('control.runtime.unavailable_hint') }) : null, runtimeStatus === 'running' ? _jsx("p", { className: css.ccHint, children: t('control.runtime.edit_locked_hint') }) : null, _jsxs("div", { className: css.ccRoutesBlock, children: [_jsx("h5", { className: css.ccSubheading, children: t('control.routes.title') }), _jsx("div", { className: css.ccFallbackNotice, role: "note", children: t('control.routes.fallback_unavailable') }), members.length === 0 ? _jsx("p", { className: css.ccEmpty, children: t('control.routes.empty') }) : (_jsx("div", { className: css.ccCardGrid, children: members.map((member) => _jsx(MemberRouteCard, { member: member, t: t }, member.id)) }))] })] }), _jsxs("section", { className: css.ccSection, "aria-labelledby": domId + '-instructions', "data-control-section": "instructions", children: [_jsxs("div", { className: css.ccSectionHead, children: [_jsxs("div", { children: [_jsx("h4", { id: domId + '-instructions', className: css.ccSectionTitle, children: t('control.instruction.title') }), _jsx("p", { className: css.ccSectionHint, children: t('control.instruction.hint') })] }), _jsx("span", { className: cx(css.ccBadge, css.ccBadgeMuted), children: t('control.instruction.pending_count', { count: pendingInstructions.length }) })] }), _jsxs("div", { className: css.ccSplit, children: [_jsxs("form", { className: css.ccForm, onSubmit: (event) => { event.preventDefault(); void submitInstruction(); }, noValidate: true, children: [_jsxs("div", { className: css.ccField, children: [_jsx("label", { className: css.ccLabel, htmlFor: domId + '-target', children: t('control.instruction.target') }), _jsxs("select", { id: domId + '-target', className: css.ccSelect, value: editSelection ? editSelection.kind + ':' + editSelection.id : '', onChange: (event) => onEditSelection(event.target.value), disabled: !center, children: [_jsx("option", { value: "", children: t('control.instruction.target_placeholder') }), _jsx("optgroup", { label: t('control.instruction.target_members'), children: members.map((member) => _jsx("option", { value: 'member:' + member.name, children: member.name }, 'm:' + member.id)) }), _jsx("optgroup", { label: t('control.instruction.target_tasks'), children: tasks.filter((task) => task.state !== 'completed' && task.state !== 'failed' && task.state !== 'cancelled').map((task) => _jsxs("option", { value: 'task:' + task.id, children: [task.id, " \u00B7 ", excerpt(task.subject, 64)] }, 't:' + task.id)) })] })] }), editSelection ? (_jsxs("div", { className: css.ccCurrentBlock, children: [_jsx("span", { className: css.ccRouteLabel, children: t('control.instruction.current_effective', { target: editSelection.kind === 'member' ? t('control.instruction.kind_member') : t('control.instruction.kind_task') }) }), _jsx("pre", { className: css.ccCodeBlock, "data-control-effective-instruction": true, children: selectedTarget?.base || t('control.instruction.current_empty') }), selectedTask ? _jsx("span", { className: css.ccHint, children: t('control.instruction.task_status', { state: selectedTask.state, assignee: selectedTask.assignee || t('control.unassigned') }) }) : null, selectedMember?.status === 'removed' ? _jsx("span", { className: css.ccHint, children: t('control.instruction.member_removed') }) : null] })) : null, _jsxs("div", { className: css.ccField, children: [_jsx("label", { className: css.ccLabel, htmlFor: domId + '-instruction', children: t('control.instruction.field') }), _jsx("textarea", { id: domId + '-instruction', className: css.ccTextarea, rows: 5, value: editInstructionText, onChange: (event) => setEditInstructionText(event.target.value), disabled: !canEdit || busy !== null, "aria-describedby": domId + '-instruction-hint' }), _jsxs("div", { className: css.ccHintRow, children: [_jsx("span", { id: domId + '-instruction-hint', className: css.ccHint, children: canEdit ? t('control.instruction.edit_hint') : t('control.instruction.paused_required') }), _jsxs("span", { className: cx(css.ccCount, editInstructionText.length > CONTROL_LIMITS.instruction && css.ccCountOver), children: [editInstructionText.length, "/", CONTROL_LIMITS.instruction] })] })] }), _jsxs("div", { className: css.ccField, children: [_jsx("label", { className: css.ccLabel, htmlFor: domId + '-reason', children: t('control.instruction.reason') }), _jsx("input", { id: domId + '-reason', className: css.ccInput, type: "text", value: editReason, onChange: (event) => setEditReason(event.target.value), disabled: !canEdit || busy !== null, maxLength: CONTROL_LIMITS.reason, autoComplete: "off" }), _jsxs("div", { className: css.ccHintRow, children: [_jsx("span", { className: css.ccHint, children: t('control.instruction.reason_hint') }), _jsxs("span", { className: css.ccCount, children: [editReason.length, "/", CONTROL_LIMITS.reason] })] })] }), _jsxs("div", { className: css.ccActions, children: [_jsx("button", { type: "submit", className: cx(css.ccBtn, css.ccBtnPrimary), disabled: !canEdit || busy !== null || !editSelection, "data-control-action": "save-instruction", children: busy === 'instruction' ? t('control.instruction.saving') : t('control.instruction.save') }), _jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnGhost), disabled: !canEdit || busy !== null || !editSelection, onClick: () => { setPrefillTick((value) => value + 1); setEditReason(''); }, children: t('control.instruction.reset') })] }), _jsx("p", { className: css.ccNoticeInfo, role: "note", children: t('control.instruction.proposal_notice') })] }), _jsxs("div", { className: css.ccHistory, "aria-live": "off", children: [_jsx("h5", { className: css.ccSubheading, children: t('control.instruction.history') }), !editSelection ? _jsx("p", { className: css.ccEmpty, children: t('control.instruction.choose_target') }) : !selectedHistory || selectedHistory.revisions.length === 0 ? _jsx("p", { className: css.ccEmpty, children: t('control.instruction.no_history') }) : (_jsx("ol", { className: css.ccRevisionList, children: [...selectedHistory.revisions].reverse().map((revision) => _jsx(RevisionItem, { revision: revision, t: t }, revision.revision)) })), pendingInstructions.length > 0 ? _jsx("p", { className: css.ccHint, children: t('control.instruction.pending_hint', { count: pendingInstructions.length }) }) : null] })] })] }), _jsxs("section", { className: css.ccSection, "aria-labelledby": domId + '-threads', "data-control-section": "threads", children: [_jsxs("div", { className: css.ccSectionHead, children: [_jsxs("div", { children: [_jsx("h4", { id: domId + '-threads', className: css.ccSectionTitle, children: t('control.threads.title') }), _jsx("p", { className: css.ccSectionHint, children: t('control.threads.hint') })] }), _jsx("span", { className: cx(css.ccBadge, css.ccBadgeMuted), children: t('control.threads.count', { count: center.threads.length }) })] }), _jsxs("form", { className: css.ccForm, onSubmit: (event) => { event.preventDefault(); void submitNewThread(); }, noValidate: true, "aria-labelledby": domId + '-new-title', children: [_jsx("h5", { id: domId + '-new-title', className: css.ccSubheading, children: t('control.thread.new_title') }), _jsxs("div", { className: css.ccField, children: [_jsx("label", { className: css.ccLabel, htmlFor: domId + '-new-title-input', children: t('control.thread.title_label') }), _jsx("input", { id: domId + '-new-title-input', className: css.ccInput, type: "text", value: newTitle, onChange: (event) => setNewTitle(event.target.value), placeholder: t('control.thread.title_placeholder'), disabled: busy !== null, maxLength: CONTROL_LIMITS.title, autoComplete: "off" }), _jsxs("span", { className: css.ccCount, children: [newTitle.length, "/", CONTROL_LIMITS.title] })] }), _jsxs("fieldset", { className: css.ccFieldset, children: [_jsx("legend", { className: css.ccLabel, children: t('control.thread.participants') }), _jsx("div", { className: css.ccCheckGrid, children: ['captain', ...members.map((member) => member.name)].filter((name, index, all) => all.indexOf(name) === index).map((name) => (_jsxs("label", { className: css.ccCheck, children: [_jsx("input", { type: "checkbox", checked: newParticipants.includes(name), onChange: (event) => setNewParticipants((current) => event.target.checked ? (current.includes(name) ? current : [...current, name]) : current.filter((item) => item !== name)), disabled: busy !== null }), _jsxs("span", { children: [actorLabel(t, name), name !== 'captain' ? _jsx("span", { className: css.ccCheckRole, children: t('control.thread.member_role') }) : null] })] }, name))) }), _jsx("span", { className: css.ccHint, children: t('control.thread.participants_hint') })] }), _jsxs("div", { className: css.ccField, children: [_jsx("label", { className: css.ccLabel, htmlFor: domId + '-new-content', children: t('control.thread.message_label') }), _jsx("textarea", { id: domId + '-new-content', className: css.ccTextarea, rows: 3, value: newContent, onChange: (event) => setNewContent(event.target.value), disabled: busy !== null }), _jsxs("div", { className: css.ccHintRow, children: [_jsx("span", { className: css.ccHint, children: t('control.thread.redaction_hint') }), _jsxs("span", { className: cx(css.ccCount, newContent.length > CONTROL_LIMITS.content && css.ccCountOver), children: [newContent.length, "/", CONTROL_LIMITS.content] })] })] }), _jsxs("div", { className: css.ccActions, children: [_jsx("button", { type: "submit", className: cx(css.ccBtn, css.ccBtnPrimary), disabled: busy !== null, "data-control-action": "create-thread", children: busy === 'new-thread' ? t('control.thread.creating') : t('control.thread.create') }), _jsx("span", { className: css.ccHint, children: t('control.thread.acceptance_hint') })] })] }), center.threads.length === 0 ? _jsx("p", { className: css.ccEmpty, children: t('control.threads.empty') }) : (_jsxs("div", { className: css.ccSplit, children: [_jsx("div", { className: css.ccThreadList, role: "list", "aria-label": t('control.threads.list_label'), children: center.threads.map((thread) => {
                                            const unread = thread.unread['user'] ?? 0;
                                            const activeThread = thread.id === selectedThreadId;
                                            return (_jsxs("button", { type: "button", role: "listitem", className: cx(css.ccThreadButton, activeThread && css.ccThreadButtonActive), "aria-pressed": activeThread, onClick: () => setSelectedThreadId(thread.id), "data-control-thread-id": thread.id, children: [_jsx("span", { className: css.ccThreadTitle, children: thread.title || thread.id }), _jsxs("span", { className: css.ccThreadMeta, children: [_jsx("span", { children: t('control.threads.message_count', { count: thread.messages.length }) }), _jsx("span", { "aria-hidden": "true", children: "\u00B7" }), _jsx("span", { children: formatTime(thread.updatedAt) })] }), _jsx("span", { className: css.ccThreadMeta, children: thread.participants.map((actor) => actorLabel(t, actor)).join(' · ') }), unread > 0 ? _jsx("span", { className: cx(css.ccBadge, css.ccBadgeAccent), "aria-label": t('control.threads.unread_aria', { count: unread }), children: t('control.threads.unread', { count: unread }) }) : null] }, thread.id));
                                        }) }), _jsx("div", { className: css.ccThreadBody, "aria-labelledby": domId + '-selected-thread', children: !selectedThread ? _jsx("p", { className: css.ccEmpty, children: t('control.threads.select_empty') }) : (() => {
                                            const thread = selectedThread;
                                            const unread = thread.unread['user'] ?? 0;
                                            const messagesById = new Map(thread.messages.map((message) => [message.id, message]));
                                            const explicitTarget = replyTo ? messagesById.get(replyTo) : undefined;
                                            return (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.ccComposerHead, children: [_jsxs("div", { children: [_jsx("h5", { id: domId + '-selected-thread', className: css.ccSubheading, children: thread.title || thread.id }), _jsx("span", { className: css.ccHint, children: t('control.thread.participants_line', { names: thread.participants.map((actor) => actorLabel(t, actor)).join(', ') }) })] }), _jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnSmall), onClick: () => { void markRead(thread); }, disabled: busy !== null || unread === 0, "data-control-action": "mark-thread-read", children: busy === 'read:' + thread.id ? t('control.thread.marking_read') : unread > 0 ? t('control.thread.mark_read_count', { count: unread }) : t('control.thread.read_done') })] }), _jsx("div", { className: css.ccMessages, role: "log", "aria-label": t('control.thread.messages_label'), "aria-relevant": "additions", children: thread.messages.map((message) => {
                                                            const quote = message.replyTo ? messagesById.get(message.replyTo) : undefined;
                                                            const own = message.from === 'user';
                                                            return (_jsxs("div", { ref: (element) => { if (element)
                                                                    messageRefs.current.set(message.id, element);
                                                                else
                                                                    messageRefs.current.delete(message.id); }, tabIndex: -1, className: cx(css.ccMessage, own && css.ccMessageOwn, css.ccMessageFocus), "data-control-message-id": message.id, "data-from": message.from, "data-reply-to": message.replyTo ?? '', children: [_jsxs("div", { className: css.ccMessageHead, children: [_jsxs("span", { className: css.ccMessageAuthor, children: [actorLabel(t, message.from), own ? _jsx("span", { className: css.ccMessageYou, children: t('control.thread.you') }) : null] }), _jsxs("span", { className: css.ccMessageTime, children: [_jsxs("span", { className: css.ccMessageSeq, children: ["#", message.sequence] }), " ", formatTime(message.createdAt)] })] }), message.replyTo ? (_jsxs("div", { className: css.ccReplyQuote, "data-control-reply-quote": true, children: [_jsx("span", { "aria-hidden": "true", children: "\u21B3 " }), quote ? t('control.thread.reply_quote', { actor: actorLabel(t, quote.from), sequence: quote.sequence, excerpt: excerpt(quote.content) }) : t('control.thread.reply_quote_missing', { id: message.replyTo })] })) : null, _jsx("div", { className: css.ccMessageContent, children: message.content }), _jsxs("div", { className: css.ccMessageFooter, children: [message.deliveries.length > 0 ? message.deliveries.map((delivery) => (_jsx("span", { className: cx(css.ccBadge, delivery.state === 'delivered' ? css.ccBadgeGood : css.ccBadgeWarn), "data-delivery-state": delivery.state, "data-delivery-recipient": delivery.recipient, children: delivery.state === 'delivered' ? t('control.delivery.delivered', { recipient: actorLabel(t, delivery.recipient) }) : t('control.delivery.queued', { recipient: actorLabel(t, delivery.recipient) }) }, delivery.mailboxMessageId))) : null, _jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnGhost, css.ccBtnSmall), onClick: () => { setReplyTo(message.id); setReplyFocusTick((value) => value + 1); }, "aria-label": t('control.thread.reply_to_aria', { actor: actorLabel(t, message.from), sequence: message.sequence }), "data-control-action": "reply-to", children: t('control.thread.reply_to') })] })] }, message.id));
                                                        }) }), _jsxs("form", { className: css.ccComposer, onSubmit: (event) => { event.preventDefault(); void submitReply(); }, noValidate: true, children: [_jsxs("div", { className: css.ccComposerHead, children: [_jsx("label", { className: css.ccLabel, htmlFor: domId + '-reply', children: t('control.thread.reply_label') }), explicitTarget ? _jsxs("span", { className: css.ccComposerTarget, children: [t('control.thread.replying_to', { actor: actorLabel(t, explicitTarget.from), sequence: explicitTarget.sequence, excerpt: excerpt(explicitTarget.content, 80) }), " ", _jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnGhost, css.ccBtnSmall), onClick: () => { setReplyTo(null); setReplyFocusTick((value) => value + 1); }, children: t('control.thread.reply_clear') })] }) : _jsx("span", { className: css.ccHint, children: t('control.thread.reply_default') })] }), _jsx("textarea", { ref: replyRef, id: domId + '-reply', className: css.ccTextarea, rows: 3, value: replyText, onChange: (event) => setReplyText(event.target.value), disabled: busy !== null }), _jsxs("div", { className: css.ccHintRow, children: [_jsx("span", { className: css.ccHint, children: t('control.thread.reply_hint') }), _jsxs("span", { className: cx(css.ccCount, replyText.length > CONTROL_LIMITS.content && css.ccCountOver), children: [replyText.length, "/", CONTROL_LIMITS.content] })] }), _jsx("div", { className: css.ccActions, children: _jsx("button", { type: "submit", className: cx(css.ccBtn, css.ccBtnPrimary), disabled: busy !== null, "data-control-action": "send-reply", children: busy === 'reply' ? t('control.thread.sending') : t('control.thread.send_reply') }) })] })] }));
                                        })() })] }))] }), _jsxs("section", { className: css.ccSection, "aria-labelledby": domId + '-notifications', "data-control-section": "notifications", children: [_jsxs("div", { className: css.ccSectionHead, children: [_jsxs("div", { children: [_jsx("h4", { id: domId + '-notifications', className: css.ccSectionTitle, children: t('control.notifications.title') }), _jsx("p", { className: css.ccSectionHint, children: t('control.notifications.hint') })] }), _jsx("span", { className: cx(css.ccBadge, unreadNotifications > 0 ? css.ccBadgeWarn : css.ccBadgeMuted), "data-unread-notifications": unreadNotifications, children: t('control.notifications.unread_count', { count: unreadNotifications }) })] }), _jsxs("div", { className: css.ccFilters, role: "group", "aria-label": t('control.notifications.filter_label'), children: [['all', 'unread', 'task_completed', 'member_stalled', 'approval_required'].map((filter) => (_jsx("button", { type: "button", className: cx(css.ccFilter, notificationFilter === filter && css.ccFilterActive), "aria-pressed": notificationFilter === filter, onClick: () => setNotificationFilter(filter), "data-notification-filter": filter, children: t(('control.notifications.filter_' + filter)) }, filter))), _jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnSmall), onClick: () => { void markNotifications({ all: true }); }, disabled: busy !== null || unreadNotifications === 0, "data-control-action": "mark-all-notifications", children: busy === 'notifications' ? t('control.notifications.marking') : t('control.notifications.mark_all') })] }), visibleNotifications.length === 0 ? _jsx("p", { className: css.ccEmpty, children: notificationFilter === 'all' ? t('control.notifications.empty') : t('control.notifications.empty_filter') }) : (_jsx("ul", { className: css.ccNotifList, children: visibleNotifications.map((notification) => _jsx(NotificationItem, { notification: notification, t: t, busy: busy !== null, onMark: (id) => { void markNotifications({ ids: [id] }); } }, notification.id)) })), _jsx("p", { className: css.ccHint, children: t('control.notifications.prose_note') })] })] })) : null, _jsx(Modal, { open: resumeOpen && resumeTarget !== null, onClose: () => { if (busy !== 'resume')
                    setResumeOpen(false); }, title: t('control.resume.title'), closeLabel: t('control.resume.cancel'), description: resumeTarget ? t('control.resume.body', { count: pendingInstructions.length, revision: resumeTarget.revision, epoch: resumeTarget.epoch }) : undefined, className: cx(css.ccModal, theme.porcelainScope), footer: (_jsxs("span", { className: cx(css.ccDialogActions, theme.porcelainScope), children: [_jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnGhost), onClick: () => { if (busy !== 'resume')
                                setResumeOpen(false); }, disabled: busy === 'resume', "data-modal-autofocus": true, "data-control-action": "resume-cancel", children: t('control.resume.cancel') }), _jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnPrimary), onClick: () => { void confirmResume(); }, disabled: busy !== null, "data-control-action": "resume-confirm", children: busy === 'resume' ? t('control.resume.confirming') : t('control.resume.confirm') })] })), children: _jsxs("div", { className: cx(css.ccDialogText, theme.porcelainScope), "data-control-dialog": "resume", "data-control-dialog-host": "dsh-ui-primitives", children: [_jsx("p", { children: t('control.resume.scope_notice') }), pendingInstructions.length > 0 ? (_jsx("ul", { className: css.ccDialogList, children: pendingInstructions.map((item) => _jsxs("li", { children: [_jsxs("strong", { children: [item.target.kind === 'member' ? t('control.instruction.kind_member') : t('control.instruction.kind_task'), " ", actorLabel(t, item.target.id)] }), " \u00B7 ", t('control.resume.revision_label', { revision: item.revision.revision }), " \u2014 ", excerpt(item.revision.next, 120)] }, item.revision.revision + ':' + item.target.kind + ':' + item.target.id)) })) : _jsx("p", { children: t('control.resume.no_pending') }), _jsx("p", { children: t('control.resume.no_wake') }), feedback?.tone === 'error' ? _jsxs("div", { className: css.ccFeedbackError, role: "alert", children: [_jsx("span", { children: feedback.text }), feedback.code ? _jsx("code", { children: feedback.code }) : null] }) : null] }) })] }));
}
function MemberRouteCard({ member, t }) {
    const primary = routeValue(member.initialProvider, member.initialModel);
    const effective = routeValue(member.provider, member.model);
    const activeEffort = member.reasoningEffort || '';
    const fallback = member.fallbackActive === true || member.routeSource === 'fallback';
    const manual = member.routeSource === 'manual';
    return (_jsxs("article", { className: css.ccMemberCard, "data-member-route": member.name, "data-route-source": member.routeSource ?? 'primary', "data-fallback-active": fallback ? 'true' : 'false', children: [_jsxs("div", { className: css.ccMemberTop, children: [_jsxs("div", { children: [_jsx("strong", { className: css.ccMemberName, children: member.name }), _jsx("span", { className: css.ccMemberRole, children: member.role })] }), _jsx("span", { className: cx(css.ccBadge, fallback ? css.ccBadgeWarn : manual ? css.ccBadgeAccent : css.ccBadgeMuted), children: fallback ? t('control.routes.source_fallback') : manual ? t('control.routes.source_manual') : t('control.routes.source_primary') })] }), _jsxs("dl", { className: css.ccRouteGrid, children: [_jsxs("div", { children: [_jsx("dt", { className: css.ccRouteLabel, children: t('control.routes.effective') }), _jsx("dd", { className: css.ccRouteValue, "data-effective-model": true, children: effective || t('control.routes.not_reported') })] }), _jsxs("div", { children: [_jsx("dt", { className: css.ccRouteLabel, children: t('control.routes.requested_effort') }), _jsx("dd", { className: css.ccRouteValue, children: activeEffort || t('control.routes.not_set') })] }), _jsxs("div", { children: [_jsx("dt", { className: css.ccRouteLabel, children: t('control.routes.initial') }), _jsx("dd", { className: css.ccRouteValue, children: primary || t('control.routes.not_reported') })] }), _jsxs("div", { children: [_jsx("dt", { className: css.ccRouteLabel, children: t('control.routes.chain') }), _jsx("dd", { className: css.ccRouteValue, children: t('control.routes.chain_unavailable') })] })] }), fallback ? _jsx("p", { className: css.ccHint, children: t('control.routes.fallback_active_note') }) : null] }));
}
function RevisionItem({ revision, t }) {
    return (_jsxs("li", { className: css.ccRevision, "data-revision": revision.revision, "data-revision-status": revision.status, children: [_jsxs("div", { className: css.ccRevisionHead, children: [_jsx("strong", { children: t('control.instruction.revision_number', { revision: revision.revision }) }), _jsx("span", { className: cx(css.ccBadge, revision.status === 'applied' ? css.ccBadgeGood : revision.status === 'rejected' ? css.ccBadgeBad : revision.status === 'applying' ? css.ccBadgeAccent : css.ccBadgeWarn), children: instructionStatusLabel(t, revision.status) }), _jsxs("span", { className: css.ccMessageTime, children: [formatTime(revision.editedAt), " \u00B7 ", actorLabel(t, revision.editedBy)] })] }), _jsxs("div", { className: css.ccRevisionBody, children: [_jsx("span", { className: css.ccRouteLabel, children: t('control.instruction.proposed') }), _jsx("pre", { className: css.ccCodeBlock, children: revision.next }), revision.previous && revision.previous !== revision.next ? _jsxs(_Fragment, { children: [_jsx("span", { className: css.ccRouteLabel, children: t('control.instruction.previous') }), _jsx("pre", { className: cx(css.ccCodeBlock, css.ccCodePrevious), children: revision.previous })] }) : null, _jsx("div", { className: css.ccHint, children: t('control.instruction.reason_line', { reason: revision.reason }) }), revision.appliedAt !== undefined && revision.appliedEpoch !== undefined ? _jsx("div", { className: css.ccHint, children: t('control.instruction.applied_line', { time: formatTime(revision.appliedAt), epoch: revision.appliedEpoch }) }) : null, revision.status === 'applying' && revision.appliedEpoch !== undefined ? _jsx("div", { className: css.ccHint, children: t('control.instruction.applying_line', { epoch: revision.appliedEpoch }) }) : null, revision.rejectionReason ? _jsx("div", { className: css.ccErrorDetail, children: t('control.instruction.rejected_line', { reason: revision.rejectionReason }) }) : null] })] }));
}
function NotificationItem({ notification, t, busy, onMark }) {
    const unread = notification.readAt === undefined;
    const typeLabel = notification.type === 'task_completed' ? t('control.notification.type_task_completed') : notification.type === 'member_stalled' ? t('control.notification.type_member_stalled') : t('control.notification.type_approval_required');
    return (_jsxs("li", { className: cx(css.ccNotifItem, unread && css.ccNotifUnread), "data-notification-id": notification.id, "data-notification-type": notification.type, "data-notification-unread": unread ? 'true' : 'false', children: [_jsxs("div", { className: css.ccNotifMain, children: [_jsxs("div", { className: css.ccNotifTop, children: [_jsx("span", { className: cx(css.ccBadge, unread ? css.ccBadgeAccent : css.ccBadgeMuted), children: unread ? t('control.notification.unread') : t('control.notification.read') }), _jsx("span", { className: cx(css.ccBadge, css.ccBadgeMuted), children: typeLabel }), _jsx("span", { className: css.ccMessageTime, children: formatTime(notification.createdAt) })] }), _jsx("strong", { className: css.ccNotifTitle, children: notification.title }), _jsx("p", { className: css.ccNotifSummary, children: notification.summary })] }), unread ? _jsx("button", { type: "button", className: cx(css.ccBtn, css.ccBtnSmall), onClick: () => onMark(notification.id), disabled: busy, "aria-label": t('control.notification.mark_one_aria', { title: notification.title }), "data-control-action": "mark-notification-read", children: t('control.notification.mark_read') }) : null] }));
}
