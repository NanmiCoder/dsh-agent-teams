import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Direct human supervision: live DAG, roster actions, direct messages and human review controls. Server-confirmed outcomes only. */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import css from './Supervision.module.css';
import { SupervisionGraph } from "./SupervisionGraph.js";
import { fetchSupervisionState, runSupervisionAction, } from "./supervision-api.js";
import { analyzeSupervisionGraph, assignableMembers, canAcceptTask, canDeleteTask, canEditTaskContent, canEditTaskPriority, canEditTaskResult, canPauseOrResume, canReassignTask, canRequestRework, canRevokeTask, createSupervisionRequestIds, defaultSelectedTask, describedSupervisionOutcome, directDependents, memberStatusOf, memberStatusText, normalizeReviewState, normalizeSnapshot, normalizeSupervisionTasks, normalizeTaskState, reviewStateText, priorityText, reviewArchiveCount, reviewBadge, shouldCloseDialogAfterError, shouldRetainRequestId, supervisionErrorInfo, supervisionTime, taskAssigneeName, validateOptional, validateRequired, verdictAllowsAcceptance, verdictText, SUPERVISION_PRIORITIES, } from "./supervision-model.js";
import { supervisionTranslator } from "./supervision-locales.js";
const CAPTAIN_RECIPIENT = 'captain';
const MAX_SUBJECT = 300;
const MAX_DESCRIPTION = 8000;
const MAX_REASON = 2000;
const MAX_MESSAGE = 100000;
const MAX_NOTE = 4000;
const MAX_OUTPUT = 200000;
const PRIORITY_TONE = { low: 'info', normal: 'info', high: 'warn', urgent: 'danger' };
const STATE_TONE = { open: 'success', running: 'info', claimed: 'info', blocked: 'warn', completed: 'success', failed: 'danger', cancelled: 'info', unknown: 'info', paused: 'warn', stopping: 'warn', working: 'info', idle: 'info', removed: 'info', accepted: 'success', rework: 'danger', pending: 'warn' };
function resultTone(tone) { return tone; }
function fieldErrorMessage(tr, code, max) {
    if (code === 'required')
        return tr('sup.validation.required');
    if (code === 'tooLong')
        return tr('sup.validation.tooLong', { max: max ?? 0 });
    if (code === 'member')
        return tr('sup.validation.member');
    return tr('sup.validation.target');
}
function requiredMessage(value, max, tr) {
    const problem = validateRequired(value.trim(), max);
    return problem ? fieldErrorMessage(tr, problem, max) : undefined;
}
function optionalMessage(value, max, tr) {
    const problem = validateOptional(value, max);
    return problem ? fieldErrorMessage(tr, problem, max) : undefined;
}
function positive(value) { return typeof value === 'number' && Number.isFinite(value) && value > 0; }
function resultRevision(result, fallback) { return typeof result.revision === 'number' && Number.isFinite(result.revision) ? result.revision : fallback; }
/** Server outcomes update the revision and then refetch the authoritative snapshot; drafts never claim success locally. */
export function SupervisionPanel({ workspaceSessionId, teamId, locale, lifecycleState = 'live' }) {
    const sessionId = typeof workspaceSessionId === 'string' ? workspaceSessionId.trim() : '';
    const canUse = sessionId !== '' && lifecycleState === 'live';
    const tr = useMemo(() => supervisionTranslator(locale), [locale]);
    const rawId = useId();
    const baseId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
    const titleId = 'sup-title-' + baseId;
    const dialogTitleId = 'sup-dialog-title-' + baseId;
    const fieldId = (name) => 'sup-dialog-' + baseId + '-' + name;
    const [snapshot, setSnapshot] = useState(undefined);
    const [loading, setLoading] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [loadError, setLoadError] = useState(undefined);
    const [refreshError, setRefreshError] = useState(undefined);
    const [selectedTaskId, setSelectedTaskId] = useState(undefined);
    const [dialog, setDialog] = useState(undefined);
    const [busy, setBusy] = useState(false);
    const [fieldErrors, setFieldErrors] = useState({});
    const [dialogError, setDialogError] = useState(undefined);
    const [notice, setNotice] = useState(undefined);
    const snapshotRef = useRef(undefined);
    const mountedRef = useRef(true);
    const loadRef = useRef(undefined);
    const seqRef = useRef(0);
    const inFlightRef = useRef(false);
    const requestIdsRef = useRef(createSupervisionRequestIds());
    const previousFocusRef = useRef(null);
    const dialogRef = useRef(null);
    const dialogErrorRef = useRef(null);
    const panelRef = useRef(null);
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
        const load = async (kind) => {
            if (cancelled)
                return;
            if (kind === 'auto' && inFlightRef.current)
                return;
            inFlightRef.current = true;
            const seq = ++seqRef.current;
            if (kind === 'manual')
                setRefreshing(true);
            try {
                const raw = await fetchSupervisionState(sessionId, teamId, { signal: controller.signal });
                if (cancelled || seq !== seqRef.current)
                    return;
                const normalized = normalizeSnapshot(raw);
                snapshotRef.current = normalized;
                setSnapshot(normalized);
                setLoadError(undefined);
                setRefreshError(undefined);
            }
            catch (error) {
                if (cancelled || seq !== seqRef.current || controller.signal.aborted)
                    return;
                if (snapshotRef.current !== undefined)
                    setRefreshError(supervisionErrorInfo(error, locale));
                else
                    setLoadError(error);
            }
            finally {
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
        const onVisibility = () => { if (document.visibilityState === 'visible')
            void load('auto'); };
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            cancelled = true;
            controller.abort();
            window.clearInterval(timer);
            window.removeEventListener('focus', onFocus);
            document.removeEventListener('visibilitychange', onVisibility);
            if (loadRef.current)
                loadRef.current = undefined;
        };
        // locale changes only the wording of errors; do not refetch on locale switch.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [canUse, sessionId, teamId]);
    const tasks = useMemo(() => (snapshot ? normalizeSupervisionTasks(snapshot) : []), [snapshot]);
    const analysis = useMemo(() => (snapshot ? analyzeSupervisionGraph(snapshot) : undefined), [snapshot]);
    useEffect(() => {
        if (!snapshot || tasks.length === 0) {
            if (selectedTaskId !== undefined)
                setSelectedTaskId(undefined);
            return;
        }
        if (selectedTaskId !== undefined && tasks.some(task => task.id === selectedTaskId))
            return;
        setSelectedTaskId(defaultSelectedTask(tasks));
    }, [snapshot, tasks, selectedTaskId]);
    let dialogKey = '';
    if (dialog) {
        if (dialog.kind === 'compose')
            dialogKey = 'compose';
        else if (dialog.kind === 'add')
            dialogKey = 'add';
        else if (dialog.kind === 'edit')
            dialogKey = 'edit:' + dialog.taskId;
        else if (dialog.kind === 'pause' || dialog.kind === 'resume')
            dialogKey = dialog.kind + ':' + dialog.memberName;
        else
            dialogKey = dialog.kind + ':' + dialog.taskId;
    }
    useEffect(() => {
        if (dialog)
            return;
        const target = previousFocusRef.current;
        previousFocusRef.current = null;
        if (target && target.isConnected)
            target.focus();
    }, [dialogKey]);
    useEffect(() => {
        if (!dialog)
            return undefined;
        const timer = window.setTimeout(() => {
            const root = dialogRef.current;
            if (!root)
                return;
            const preferred = root.querySelector('[data-autofocus]') ?? root.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])');
            preferred?.focus();
        }, 0);
        return () => window.clearTimeout(timer);
    }, [dialogKey]);
    useEffect(() => {
        if (dialogError && dialog)
            dialogErrorRef.current?.focus();
    }, [dialogError, dialog]);
    useEffect(() => {
        if (!notice || dialog || !focusOutcomeRef.current)
            return;
        focusOutcomeRef.current = false;
        panelRef.current?.querySelector('[data-sup-notice] button')?.focus();
    }, [notice, dialog]);
    function openDialog(next, trigger) {
        previousFocusRef.current = trigger ?? (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null);
        setFieldErrors({});
        setDialogError(undefined);
        setNotice(undefined);
        setDialog(next);
    }
    function closeDialog() {
        if (busy)
            return;
        setDialog(undefined);
        setFieldErrors({});
        setDialogError(undefined);
    }
    function updateDialog(patch) {
        setDialogError(undefined);
        setDialog(previous => (previous ? { ...previous, ...patch } : previous));
    }
    function updateField(name, value) {
        updateDialog({ [name]: value });
        setFieldErrors(previous => {
            if (!(name in previous))
                return previous;
            const next = { ...previous };
            delete next[name];
            return next;
        });
    }
    function toggleDependency(id) {
        setDialog(previous => {
            if (!previous || (previous.kind !== 'add' && previous.kind !== 'edit'))
                return previous;
            const exists = previous.dependencies.includes(id);
            const dependencies = exists ? previous.dependencies.filter(item => item !== id) : [...previous.dependencies, id];
            return { ...previous, dependencies };
        });
        setDialogError(undefined);
    }
    async function submitDialog() {
        if (!dialog || busy || !snapshot)
            return;
        const errors = {};
        let action = 'message_member';
        let fields = {};
        const collect = (name, message) => { if (message)
            errors[name] = message; };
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
                if (!known)
                    collect('recipient', fieldErrorMessage(tr, 'member'));
                if (dialog.content.trim() === '')
                    collect('content', fieldErrorMessage(tr, 'required'));
                else if (dialog.content.length > MAX_MESSAGE)
                    collect('content', fieldErrorMessage(tr, 'tooLong', MAX_MESSAGE));
                action = 'message_member';
                fields = { memberName: dialog.recipient, content: dialog.content };
                break;
            }
            case 'add': {
                collect('subject', requiredMessage(dialog.subject, MAX_SUBJECT, tr));
                collect('description', optionalMessage(dialog.description, MAX_DESCRIPTION, tr));
                const eligible = assignableMembers(snapshot);
                if (dialog.assignee !== '' && !eligible.some(entry => entry.name === dialog.assignee && entry.available))
                    collect('assignee', fieldErrorMessage(tr, 'target'));
                action = 'add_task';
                fields = { expectedRevision: dialog.baseRevision, subject: dialog.subject.trim(), ...(dialog.description.trim() !== '' ? { description: dialog.description.trim() } : {}), ...(dialog.assignee !== '' ? { assignee: dialog.assignee } : {}), dependencies: [...dialog.dependencies], priority: dialog.priority, requiresReview: dialog.requiresReview };
                break;
            }
            case 'edit': {
                action = 'edit_task';
                if (dialog.priorityOnly) {
                    fields = { expectedRevision: dialog.baseRevision, taskId: dialog.taskId, priority: dialog.priority };
                }
                else {
                    collect('subject', requiredMessage(dialog.subject, MAX_SUBJECT, tr));
                    collect('description', optionalMessage(dialog.description, MAX_DESCRIPTION, tr));
                    fields = { expectedRevision: dialog.baseRevision, taskId: dialog.taskId, subject: dialog.subject.trim(), description: dialog.description.trim() !== '' ? dialog.description.trim() : null, priority: dialog.priority, dependencies: dialog.dependencies.filter(id => id !== dialog.taskId), requiresReview: dialog.requiresReview };
                }
                break;
            }
            case 'reassign': {
                const eligible = assignableMembers(snapshot, dialog.taskId).filter(entry => entry.available && entry.name !== taskAssigneeName(dialog.task));
                if (dialog.assignee === '' || !eligible.some(entry => entry.name === dialog.assignee))
                    collect('assignee', fieldErrorMessage(tr, 'target'));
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
                if (dialog.output.trim() === '')
                    collect('output', fieldErrorMessage(tr, 'required'));
                else if (dialog.output.length > MAX_OUTPUT)
                    collect('output', fieldErrorMessage(tr, 'tooLong', MAX_OUTPUT));
                collect('note', optionalMessage(dialog.note, MAX_NOTE, tr));
                action = 'edit_task_result';
                fields = { expectedRevision: dialog.baseRevision, taskId: dialog.taskId, output: dialog.output, ...(dialog.note.trim() !== '' ? { note: dialog.note.trim() } : {}) };
                break;
            }
            default: return;
        }
        if (Object.keys(errors).length > 0) {
            setFieldErrors(errors);
            window.setTimeout(() => dialogRef.current?.querySelector('[aria-invalid="true"]')?.focus(), 0);
            return;
        }
        const requestId = requestIdsRef.current.requestId(action, fields);
        setBusy(true);
        setDialogError(undefined);
        setNotice(undefined);
        try {
            const result = await runSupervisionAction(sessionId, teamId, action, { ...fields, requestId });
            if (!mountedRef.current)
                return;
            requestIdsRef.current.clear(action, fields);
            const outcome = describedSupervisionOutcome(action, result, locale, tr);
            const nextRevision = resultRevision(result, dialog.kind !== 'compose' ? dialog.baseRevision : snapshot.revision);
            const addedTaskId = dialog.kind === 'add' && typeof result.taskId === 'string' ? result.taskId : undefined;
            if (dialog.kind === 'delete' && result.taskId === selectedTaskId)
                setSelectedTaskId(undefined);
            focusOutcomeRef.current = true;
            setDialog(undefined);
            setFieldErrors({});
            setBusy(false);
            setNotice({ tone: resultTone(outcome.tone), error: false, text: outcome.text, ...(outcome.detail ? { detail: outcome.detail } : {}) });
            snapshotRef.current = snapshotRef.current ? { ...snapshotRef.current, revision: nextRevision } : snapshotRef.current;
            setSnapshot(previous => (previous ? { ...previous, revision: nextRevision } : previous));
            const refresh = loadRef.current;
            if (refresh)
                await refresh();
            if (addedTaskId !== undefined && mountedRef.current)
                setSelectedTaskId(addedTaskId);
        }
        catch (error) {
            if (!mountedRef.current)
                return;
            if (!shouldRetainRequestId(error))
                requestIdsRef.current.clear(action, fields);
            const info = supervisionErrorInfo(error, locale);
            if (shouldCloseDialogAfterError(error)) {
                focusOutcomeRef.current = true;
                setDialog(undefined);
                setFieldErrors({});
                setNotice({ tone: 'danger', error: true, text: info.text, detail: tr('sup.errorMeta', { code: info.code, status: info.status }) });
                const refresh = loadRef.current;
                if (refresh)
                    await refresh();
            }
            else {
                setDialogError(info);
            }
        }
        finally {
            if (mountedRef.current)
                setBusy(false);
        }
    }
    function renderMembers() {
        if (!snapshot)
            return null;
        const assignable = assignableMembers(snapshot);
        const title = 'sup-members-title-' + baseId;
        const canAct = snapshot.phase === 'running' && !busy;
        return (_jsxs("section", { className: css.section, "aria-labelledby": title, "data-sup-members": true, children: [_jsxs("div", { className: css.sectionHead, children: [_jsxs("div", { className: css.sectionIntro, children: [_jsx("h3", { id: title, className: css.sectionTitle, children: tr('sup.members.title') }), _jsx("p", { className: css.hint, "data-sup-members-count": true, children: tr('sup.members.count', { count: snapshot.members.length }) })] }), canAct && (_jsx("div", { className: css.sectionActions, children: _jsx("button", { type: "button", className: css.primaryButton, "data-sup-compose-open": true, onClick: event => openDialog({ kind: 'compose', recipient: CAPTAIN_RECIPIENT, content: '' }, event.currentTarget), children: tr('sup.composer.title') }) }))] }), snapshot.members.length === 0 ? _jsx("p", { className: css.emptyBox, "data-sup-members-empty": true, children: tr('sup.members.empty') }) : (_jsx("div", { className: css.membersGrid, children: snapshot.members.map(member => {
                        const status = memberStatusOf(snapshot, member);
                        const removed = status === 'removed';
                        const canAssign = assignable.some(entry => entry.name === member.name && entry.available);
                        const meta = [];
                        if (typeof member.role === 'string' && member.role !== '')
                            meta.push(tr('sup.members.role', { role: member.role }));
                        const model = [member.provider, member.model].filter(part => typeof part === 'string' && part !== '').join(' / ');
                        if (model !== '')
                            meta.push(model);
                        const failure = typeof member.lastError === 'string' && member.lastError !== '' ? member.lastError : (typeof member.spawnError === 'string' && member.spawnError !== '' ? member.spawnError : undefined);
                        return (_jsxs("article", { className: css.memberCard, "data-sup-member": member.name, "data-member-status": status, "data-sup-member-id": member.id, children: [_jsxs("div", { className: css.memberHead, children: [_jsx("strong", { className: css.memberName, children: member.name }), _jsx("span", { className: css.pill, "data-tone": STATE_TONE[status] ?? 'info', "data-sup-member-status": true, children: memberStatusText(status, tr) })] }), meta.length > 0 && _jsx("div", { className: css.memberMeta, children: meta.map((entry, index) => _jsx("span", { children: entry }, index)) }), member.paused && (_jsxs("div", { className: css.memberPausedInfo, children: [typeof member.pausedAt === 'number' && _jsx("span", { children: tr('sup.members.pausedSince', { time: supervisionTime(member.pausedAt, locale) }) }), typeof member.pauseReason === 'string' && member.pauseReason !== '' && _jsx("span", { children: tr('sup.members.pauseReason', { reason: member.pauseReason }) })] })), failure && _jsx("p", { className: css.memberError, "data-sup-member-error": true, children: tr('sup.members.lastError', { error: failure }) }), canAct && !removed && (_jsxs("div", { className: css.memberActions, children: [canPauseOrResume(member) && member.paused && (_jsx("button", { type: "button", className: css.secondaryButton, "data-sup-member-resume": member.name, onClick: event => openDialog({ kind: 'resume', baseRevision: snapshot.revision, memberName: member.name, memberLabel: member.name, reason: '' }, event.currentTarget), children: tr('sup.members.resume') })), canPauseOrResume(member) && !member.paused && status !== 'stopping' && (_jsx("button", { type: "button", className: css.secondaryButton, "data-sup-member-pause": member.name, onClick: event => openDialog({ kind: 'pause', baseRevision: snapshot.revision, memberName: member.name, memberLabel: member.name, reason: '' }, event.currentTarget), children: tr('sup.members.pause') })), _jsx("button", { type: "button", className: css.secondaryButton, "data-sup-member-message": member.name, onClick: event => openDialog({ kind: 'compose', recipient: member.name, content: '' }, event.currentTarget), children: tr('sup.members.message') }), canAssign && (_jsx("button", { type: "button", className: css.secondaryButton, "data-sup-member-assign": member.name, onClick: event => openDialog({ kind: 'add', baseRevision: snapshot.revision, subject: '', description: '', assignee: member.name, dependencies: [], priority: 'normal', requiresReview: false }, event.currentTarget), children: tr('sup.members.assign') }))] }))] }, member.id || member.name));
                    }) }))] }));
    }
    function renderResult(task) {
        const review = task.humanReview;
        const output = typeof task.output === 'string' ? task.output : '';
        const show = task.status === 'completed' || task.status === 'failed' || output !== '' || review !== undefined;
        if (!show)
            return null;
        const state = normalizeReviewState(task);
        const badge = reviewBadge(task);
        const required = review?.required === true;
        const dependents = directDependents(tasks, task.id);
        const dependentNames = dependents.map(entry => '#' + entry.id + ' ' + entry.subject).join(', ');
        const archiveCount = reviewArchiveCount(task);
        const edits = Array.isArray(review?.edits) ? review.edits : [];
        const archived = Array.isArray(review?.history) ? review.history : [];
        const hasMeta = review !== undefined && (state !== undefined || typeof review.reviewedAt === 'number' || typeof review.reviewer === 'string' || typeof review.reviewNote === 'string');
        return (_jsxs("section", { className: css.resultSection, "aria-label": tr('sup.resultSection.title'), "data-sup-result": true, "data-review-state": state ?? 'none', children: [_jsxs("div", { className: css.resultHead, children: [_jsx("h4", { className: css.resultTitle, children: tr('sup.resultSection.title') }), _jsx("span", { className: css.pill, "data-tone": state === 'accepted' ? 'success' : state === 'rework_requested' ? 'danger' : state === 'pending' ? 'warn' : 'info', "data-sup-review-state": true, children: state ? tr('sup.review.' + state) : tr('sup.review.none') })] }), output === '' && !hasMeta && _jsx("p", { className: css.hint, "data-sup-result-none": true, children: tr('sup.resultSection.none') }), output !== '' && (_jsxs("div", { className: css.detailBlock, children: [_jsx("span", { className: css.resultBodyLabel, children: tr('sup.resultSection.outputLabel') }), _jsx("pre", { className: css.outputPre, "data-sup-output": true, children: task.output })] })), (typeof task.verdict === 'string' && task.verdict !== '') && (_jsxs("div", { className: css.detailPills, children: [_jsx("span", { className: css.detailMuted, children: tr('sup.resultSection.verdict') }), _jsx("span", { className: css.pill, "data-tone": task.verdict === 'pass' ? 'success' : task.verdict === 'needs_revision' ? 'warn' : 'danger', "data-sup-verdict": task.verdict, children: verdictText(task.verdict, tr) })] })), hasMeta && (_jsxs("div", { className: css.resultMetaGrid, children: [typeof review?.reviewedAt === 'number' && _jsxs("div", { className: css.resultMetaItem, children: [_jsx("span", { className: css.resultMetaLabel, children: tr('sup.resultSection.reviewedAt') }), _jsx("span", { children: supervisionTime(review.reviewedAt, locale) })] }), typeof review?.reviewer === 'string' && review.reviewer !== '' && _jsxs("div", { className: css.resultMetaItem, children: [_jsx("span", { className: css.resultMetaLabel, children: tr('sup.resultSection.reviewer') }), _jsx("span", { children: review.reviewer })] }), typeof review?.reviewNote === 'string' && review.reviewNote !== '' && _jsxs("div", { className: css.resultMetaItem, children: [_jsx("span", { className: css.resultMetaLabel, children: tr('sup.resultSection.reviewNote') }), _jsx("span", { "data-sup-review-note": true, children: review.reviewNote })] }), typeof review?.editedAt === 'number' && _jsx("div", { className: css.resultMetaItem, children: _jsx("span", { className: css.resultMetaLabel, children: tr('sup.resultSection.edited', { time: supervisionTime(review.editedAt, locale), by: review.editedBy ?? '' }) }) }), typeof review?.lastEditNote === 'string' && review.lastEditNote !== '' && _jsx("div", { className: css.resultMetaItem, children: _jsx("span", { children: tr('sup.resultSection.editNote', { note: review.lastEditNote }) }) })] })), archiveCount > 0 && (_jsxs("details", { className: css.disclosure, "data-sup-review-archive": true, children: [_jsx("summary", { children: tr('sup.resultSection.history', { count: archiveCount }) }), _jsxs("div", { className: css.archiveList, children: [edits.map((edit, index) => (_jsxs("div", { className: css.archiveItem, "data-review-edit": true, children: [_jsxs("div", { className: css.archiveMeta, children: [supervisionTime(edit.at, locale), " \u00B7 ", edit.by, typeof edit.previousVerdict === 'string' && edit.previousVerdict !== '' ? ' · ' + verdictText(edit.previousVerdict, tr) : ''] }), typeof edit.note === 'string' && edit.note !== '' && _jsx("p", { className: css.hint, children: tr('sup.resultSection.editNote', { note: edit.note }) }), _jsx("pre", { className: css.outputPre + ' ' + css.inline, children: edit.previousOutput })] }, 'edit-' + index))), archived.map((item, index) => (_jsxs("div", { className: css.archiveItem, "data-review-history": true, children: [_jsxs("div", { className: css.archiveMeta, children: [typeof item.archivedAt === 'number' ? tr('sup.resultSection.archivedAt', { time: supervisionTime(item.archivedAt, locale) }) : '', typeof item.archivedBy === 'string' && item.archivedBy !== '' ? ' · ' + tr('sup.resultSection.archivedBy', { by: item.archivedBy }) : '', typeof item.reason === 'string' && item.reason !== '' ? ' · ' + item.reason : ''] }), typeof item.verdict === 'string' && item.verdict !== '' && _jsx("div", { className: css.detailPills, children: _jsx("span", { className: css.pill, "data-tone": item.verdict === 'pass' ? 'success' : 'warn', children: verdictText(item.verdict, tr) }) }), typeof item.note === 'string' && item.note !== '' && _jsx("p", { className: css.hint, children: item.note }), typeof item.output === 'string' && _jsx("pre", { className: css.outputPre + ' ' + css.inline, children: item.output })] }, 'history-' + index)))] })] })), required && state === 'accepted' && _jsx("p", { className: css.hint, "data-sup-already-accepted": true, children: tr('sup.resultSection.alreadyAccepted') }), required && state !== 'accepted' && !verdictAllowsAcceptance(task) && (_jsx("p", { className: css.acceptBlocked, role: "note", "data-sup-accept-blocked": true, children: tr('sup.resultSection.acceptBlocked', { verdict: verdictText(task.verdict, tr) }) })), required && state !== 'accepted' && _jsx("p", { className: css.gateHint, "data-sup-gate-hint": true, children: tr('sup.resultSection.gateHint') }), required && (dependents.length > 0
                    ? _jsx("p", { className: css.hint, "data-sup-downstream": true, children: tr(state === 'accepted' ? 'sup.resultSection.downstream' : 'sup.resultSection.downstreamPending', { tasks: dependentNames }) })
                    : _jsx("p", { className: css.hint, "data-sup-downstream": true, children: tr('sup.resultSection.noDownstream') }))] }));
    }
    function renderDetail() {
        if (!snapshot)
            return null;
        if (!selectedTaskId)
            return tasks.length > 0 ? null : _jsx("p", { className: css.hint, "data-sup-detail-empty": true, children: tr('sup.detail.placeholder') });
        const task = tasks.find(item => item.id === selectedTaskId);
        if (!task)
            return _jsx("p", { className: css.hint, "data-sup-detail-empty": true, children: tr('sup.detail.placeholder') });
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
        return (_jsxs("section", { className: css.section, "aria-labelledby": title, "data-sup-detail": task.id, "data-sup-detail-state": state, children: [_jsx("div", { className: css.detailTop, children: _jsxs("div", { className: css.detailHeading, children: [_jsx("h3", { id: title, className: css.sectionTitle, children: tr('sup.detail.heading', { id: task.id }) }), _jsx("div", { className: css.detailSubject, "data-sup-detail-subject": true, children: task.subject }), _jsxs("div", { className: css.detailPills, children: [_jsx("span", { className: css.pill, "data-tone": STATE_TONE[state] ?? 'info', "data-sup-detail-status": true, children: tr('sup.state.' + state) }), badge && _jsx("span", { className: css.pill, "data-tone": badge === 'accepted' ? 'success' : badge === 'rework' ? 'danger' : 'warn', "data-sup-detail-review": badge, children: reviewStateText(task, tr) }), task.reassigning && _jsx("span", { className: css.pill, "data-tone": "warn", children: tr('sup.reassigning') })] })] }) }), _jsxs("dl", { className: css.detailGrid, children: [_jsxs("div", { className: css.detailItem, children: [_jsx("dt", { children: tr('sup.detail.assignee') }), _jsx("dd", { "data-sup-detail-assignee": true, children: assignee ?? tr('sup.detail.unassigned') })] }), _jsxs("div", { className: css.detailItem, children: [_jsx("dt", { children: tr('sup.detail.priority') }), _jsx("dd", { children: _jsx("span", { className: css.pill, "data-tone": PRIORITY_TONE[priority] ?? 'info', "data-sup-detail-priority": priority, children: priorityText(priority, tr) }) })] }), typeof task.attempt === 'number' && _jsxs("div", { className: css.detailItem, children: [_jsx("dt", { children: tr('sup.detail.attempt', { attempt: task.attempt }) }), _jsx("dd", {})] }), typeof task.updatedAt === 'number' && _jsxs("div", { className: css.detailItem, children: [_jsx("dt", { children: tr('sup.detail.updated', { time: supervisionTime(task.updatedAt, locale) }) }), _jsx("dd", {})] })] }), _jsxs("div", { className: css.detailGrid, children: [_jsxs("div", { className: css.detailBlock, children: [_jsx("span", { className: css.detailBlockTitle, children: tr('sup.detail.dependencies') }), task.dependencies.length === 0 ? _jsx("span", { className: css.detailMuted, children: tr('sup.detail.none') }) : (_jsx("div", { className: css.depList, children: task.dependencies.map(id => { const dep = tasks.find(item => item.id === id); return _jsxs("span", { className: css.depChip, children: ["#", id, dep ? ' · ' + dep.subject : ''] }, id); }) }))] }), _jsxs("div", { className: css.detailBlock, children: [_jsx("span", { className: css.detailBlockTitle, children: tr('sup.detail.dependents') }), dependents.length === 0 ? _jsx("span", { className: css.detailMuted, children: tr('sup.detail.none') }) : (_jsx("div", { className: css.depList, children: dependents.map(dep => _jsxs("span", { className: css.depChip, children: ["#", dep.id, " \u00B7 ", dep.subject] }, dep.id)) }))] })] }), _jsxs("div", { className: css.detailBlock, children: [_jsx("span", { className: css.detailBlockTitle, children: tr('sup.detail.description') }), _jsx("p", { className: css.detailDescription, children: typeof task.description === 'string' && task.description.trim() !== '' ? task.description : tr('sup.detail.noDescription') })] }), task.reassigning && _jsx("p", { className: css.handoffNote, "data-sup-handoff": true, children: tr('sup.detail.handoff') }), running && (_jsxs("div", { className: css.actionsWrap, children: [count > 0 && (_jsxs("div", { className: css.actionsRow, "data-sup-actions": true, children: [showEdit && (_jsx("button", { type: "button", className: css.secondaryButton, "data-sup-action": "edit", "data-priority-only": canEditTaskContent(task) ? 'false' : 'true', onClick: event => openDialog({ kind: 'edit', baseRevision: base, taskId: task.id, priorityOnly: !canEditTaskContent(task), subject: task.subject, description: task.description ?? '', priority, dependencies: [...task.dependencies], requiresReview: task.requiresReview === true }, event.currentTarget), children: tr(canEditTaskContent(task) ? 'sup.action.edit' : 'sup.action.editPriorityOnly') })), showReassign && (_jsx("button", { type: "button", className: css.secondaryButton, "data-sup-action": "reassign", onClick: event => openDialog({ kind: 'reassign', baseRevision: base, taskId: task.id, task, assignee: '', reason: '', note: '', output: '' }, event.currentTarget), children: tr(assignee ? 'sup.action.reassign' : 'sup.action.assign') })), showRevoke && (_jsx("button", { type: "button", className: css.warnButton, "data-sup-action": "revoke", onClick: event => openDialog({ kind: 'revoke', baseRevision: base, taskId: task.id, task, assignee: '', reason: '', note: '', output: '' }, event.currentTarget), children: tr('sup.action.revoke') })), showAccept && (_jsx("button", { type: "button", className: css.successButton, "data-sup-action": "accept", onClick: event => openDialog({ kind: 'accept', baseRevision: base, taskId: task.id, task, assignee: '', reason: '', note: '', output: '' }, event.currentTarget), children: tr('sup.action.accept') })), showRework && (_jsx("button", { type: "button", className: css.warnButton, "data-sup-action": "rework", onClick: event => openDialog({ kind: 'rework', baseRevision: base, taskId: task.id, task, assignee: '', reason: '', note: '', output: '' }, event.currentTarget), children: tr('sup.action.rework') })), showEditResult && (_jsx("button", { type: "button", className: css.secondaryButton, "data-sup-action": "editResult", onClick: event => openDialog({ kind: 'editResult', baseRevision: base, taskId: task.id, task, assignee: '', reason: '', note: '', output: task.output ?? '' }, event.currentTarget), children: tr('sup.action.editResult') })), showDelete && (_jsx("button", { type: "button", className: css.dangerButton, "data-sup-action": "delete", onClick: event => openDialog({ kind: 'delete', baseRevision: base, taskId: task.id, task, assignee: '', reason: '', note: '', output: '' }, event.currentTarget), children: tr('sup.action.delete') }))] })), task.status === 'pending' && !task.reassigning && !showDelete && _jsx("p", { className: css.actionNote, "data-sup-delete-disabled": true, children: tr('sup.detail.deleteDisabled') }), !task.reassigning && canEditTaskContent(task) && _jsx("p", { className: css.actionNote, children: tr('sup.detail.pendingEditNote') }), !task.reassigning && !canEditTaskContent(task) && _jsx("p", { className: css.actionNote, children: tr('sup.detail.activeEditNote') }), count === 0 && _jsx("p", { className: css.actionNote, "data-sup-no-actions": true, children: tr('sup.detail.noActions') })] })), renderResult(task)] }));
    }
    function renderDialog() {
        if (!dialog || !snapshot)
            return null;
        const kind = dialog.kind;
        let title = '';
        let body = '';
        let wide = false;
        let workingText = tr('sup.action.working');
        if (kind === 'pause') {
            title = tr('sup.memberPause.title', { name: dialog.memberLabel });
            body = tr('sup.memberPause.body');
            workingText = tr('sup.memberPause.working');
        }
        else if (kind === 'resume') {
            title = tr('sup.memberResume.title', { name: dialog.memberLabel });
            body = tr('sup.memberResume.body');
            workingText = tr('sup.memberResume.working');
        }
        else if (kind === 'compose') {
            title = tr('sup.composer.title');
            body = tr('sup.composer.subtitle');
            wide = true;
            workingText = tr('sup.composer.sending');
        }
        else if (kind === 'add') {
            title = tr('sup.add.title');
            body = tr('sup.add.effect');
            wide = true;
            workingText = tr('sup.add.working');
        }
        else if (kind === 'edit') {
            title = dialog.priorityOnly ? tr('sup.edit.priorityOnlyTitle', { id: dialog.taskId }) : tr('sup.edit.title', { id: dialog.taskId });
            body = tr('sup.edit.effect');
            wide = true;
            workingText = tr('sup.edit.working');
        }
        else if (kind === 'reassign') {
            title = tr('sup.reassign.title', { id: dialog.taskId });
            body = tr('sup.reassign.body');
            wide = true;
            workingText = tr('sup.reassign.working');
        }
        else if (kind === 'revoke') {
            title = tr('sup.revoke.title', { id: dialog.taskId });
            body = tr('sup.revoke.body');
            wide = true;
            workingText = tr('sup.revoke.working');
        }
        else if (kind === 'delete') {
            title = tr('sup.delete.title', { id: dialog.taskId });
            body = tr('sup.delete.body', { subject: dialog.task.subject });
            wide = true;
            workingText = tr('sup.delete.working');
        }
        else if (kind === 'accept') {
            title = tr('sup.accept.title', { id: dialog.taskId });
            body = tr('sup.accept.body');
            wide = true;
            workingText = tr('sup.accept.working');
        }
        else if (kind === 'rework') {
            title = tr('sup.rework.title', { id: dialog.taskId });
            body = tr('sup.rework.body');
            wide = true;
            workingText = tr('sup.rework.working');
        }
        else if (kind === 'editResult') {
            title = tr('sup.editResult.title', { id: dialog.taskId });
            body = tr('sup.editResult.body');
            wide = true;
            workingText = tr('sup.editResult.working');
        }
        let submitLabel = workingText;
        if (!busy) {
            if (kind === 'pause')
                submitLabel = tr('sup.memberPause.confirm');
            else if (kind === 'resume')
                submitLabel = tr('sup.memberResume.confirm');
            else if (kind === 'compose')
                submitLabel = tr('sup.composer.send');
            else if (kind === 'add')
                submitLabel = tr('sup.action.addTask');
            else if (kind === 'edit')
                submitLabel = tr('sup.action.saveEdit');
            else if (kind === 'reassign')
                submitLabel = tr('sup.action.confirmReassign');
            else if (kind === 'revoke')
                submitLabel = tr('sup.action.confirmRevoke');
            else if (kind === 'delete')
                submitLabel = tr('sup.action.confirmDelete');
            else if (kind === 'accept')
                submitLabel = tr('sup.action.confirmAccept');
            else if (kind === 'rework')
                submitLabel = tr('sup.action.confirmRework');
            else if (kind === 'editResult')
                submitLabel = tr('sup.action.confirmEditResult');
        }
        const isTaskDialog = kind !== 'pause' && kind !== 'resume' && kind !== 'compose';
        const revisionMoved = isTaskDialog && dialog.baseRevision !== snapshot.revision;
        const reviewedTask = kind === 'accept' || kind === 'rework' || kind === 'editResult' ? dialog.task : undefined;
        const reviewWasAccepted = reviewedTask !== undefined && (normalizeReviewState(reviewedTask) === 'accepted' || typeof reviewedTask.humanReview?.reviewedAt === 'number');
        const fieldError = (name) => fieldErrors[name] ? _jsx("p", { id: fieldId(name + '-error'), className: css.fieldError, role: "alert", "data-sup-field-error": name, children: fieldErrors[name] }) : null;
        const invalid = (name) => (fieldErrors[name] ? true : undefined);
        const describedBy = (name, hintName) => [fieldErrors[name] ? fieldId(name + '-error') : '', hintName ? fieldId(hintName) : ''].filter(Boolean).join(' ') || undefined;
        function onDialogKeyDown(event) {
            if (event.key === 'Escape') {
                if (busy) {
                    event.preventDefault();
                    event.stopPropagation();
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                closeDialog();
                return;
            }
            if (event.key !== 'Tab')
                return;
            const root = dialogRef.current;
            if (!root)
                return;
            const focusable = Array.from(root.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])')).filter(element => element.getClientRects().length > 0);
            if (focusable.length === 0)
                return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            const active = document.activeElement;
            if (event.shiftKey && (active === first || active === root)) {
                event.preventDefault();
                last.focus();
            }
            else if (!event.shiftKey && active === last) {
                event.preventDefault();
                first.focus();
            }
        }
        const taskCandidates = (dialog.kind === 'add' || dialog.kind === 'edit') ? tasks.filter(task => dialog.kind !== 'edit' || task.id !== dialog.taskId) : [];
        const dialogWide = wide ? ' ' + css.dialogWide : '';
        return (_jsx("div", { className: css.scrim, "data-sup-scrim": true, onMouseDown: event => { if (event.target === event.currentTarget && !busy)
                closeDialog(); }, children: _jsxs("div", { ref: dialogRef, className: css.dialog + dialogWide, role: "dialog", "aria-modal": "true", "aria-labelledby": dialogTitleId, "aria-describedby": fieldId('body'), "aria-busy": busy, "data-sup-dialog": kind, tabIndex: -1, onKeyDown: onDialogKeyDown, children: [_jsxs("div", { className: css.dialogHead, children: [_jsx("h3", { id: dialogTitleId, className: css.dialogTitle, children: title }), _jsx("button", { type: "button", className: css.dialogClose, "aria-label": tr('sup.dialog.close'), "data-dialog-close": true, disabled: busy, onClick: closeDialog, children: "\u00D7" })] }), _jsx("p", { id: fieldId('body'), className: css.dialogText, children: body }), revisionMoved && (_jsxs("div", { className: css.warningBox, "data-sup-stale-revision": true, role: "alert", children: [_jsx("p", { children: tr('sup.dialog.snapshotMoved', { current: snapshot.revision, base: dialog.baseRevision }) }), _jsx("button", { type: "button", className: css.secondaryButton, "data-sup-review-fresh": true, disabled: busy, onClick: closeDialog, children: tr('sup.dialog.reviewFresh') })] })), kind === 'rework' && reviewWasAccepted && _jsx("p", { className: css.warningBox, "data-sup-accepted-warning": true, children: tr('sup.rework.acceptedWarning') }), kind === 'editResult' && reviewWasAccepted && _jsx("p", { className: css.warningBox, "data-sup-accepted-warning": true, children: tr('sup.editResult.acceptedWarning') }), dialogError && (_jsxs("div", { ref: dialogErrorRef, tabIndex: -1, className: css.errorBox, role: "alert", "data-sup-dialog-error": true, children: [_jsx("strong", { className: css.errorTitle, children: dialogError.text }), _jsx("span", { className: css.errorMeta, children: tr('sup.errorMeta', { code: dialogError.code, status: dialogError.status }) })] })), Object.keys(fieldErrors).length > 0 && (_jsxs("div", { className: css.errorBox, role: "alert", "data-sup-validation-summary": true, children: [_jsx("strong", { className: css.errorTitle, children: tr('sup.localValidation') }), _jsx("span", { className: css.errorMeta, children: tr('sup.dialog.noSuccessYet') })] })), _jsxs("form", { className: css.form, noValidate: true, onSubmit: event => { event.preventDefault(); void submitDialog(); }, children: [_jsxs("fieldset", { disabled: busy, className: css.fieldsetReset, children: [kind === 'pause' || kind === 'resume' ? (_jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('reason'), children: tr('sup.member.noteLabel') }), _jsx("textarea", { "data-autofocus": true, id: fieldId('reason'), className: css.textarea, rows: 3, value: dialog.reason, placeholder: tr('sup.member.notePlaceholder'), "aria-invalid": invalid('reason'), "aria-describedby": describedBy('reason', 'reason-hint'), onChange: event => updateField('reason', event.target.value) }), fieldError('reason'), _jsx("p", { id: fieldId('reason-hint'), className: css.hint, children: tr('sup.member.noteHint') })] })) : null, kind === 'compose' ? (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('recipient'), children: tr('sup.composer.recipient') }), _jsxs("select", { id: fieldId('recipient'), className: css.select, value: dialog.recipient, "aria-invalid": invalid('recipient'), "aria-describedby": describedBy('recipient'), onChange: event => updateField('recipient', event.target.value), children: [_jsx("option", { value: CAPTAIN_RECIPIENT, children: tr('sup.composer.captain') }), snapshot.members.filter(member => member.status !== 'removed' || member.name === dialog.recipient).map(member => _jsxs("option", { value: member.name, children: [member.name, member.status !== 'removed' && memberStatusOf(snapshot, member) === 'paused' ? ' · ' + tr('sup.member.status.paused') : ''] }, member.id || member.name))] }), fieldError('recipient')] }), _jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('content'), children: tr('sup.composer.messageLabel') }), _jsx("textarea", { "data-autofocus": true, id: fieldId('content'), className: css.textarea, rows: 7, value: dialog.content, placeholder: tr('sup.composer.placeholder'), "aria-invalid": invalid('content'), "aria-describedby": describedBy('content', 'content-hint'), onChange: event => updateField('content', event.target.value) }), fieldError('content'), _jsx("p", { id: fieldId('content-hint'), className: css.hint, children: tr('sup.composer.hint') }), _jsxs("p", { className: css.dialogMeta, "data-sup-message-count": true, children: [dialog.content.length.toLocaleString(locale), " / ", MAX_MESSAGE.toLocaleString(locale)] })] })] })) : null, kind === 'add' || kind === 'edit' ? (_jsxs(_Fragment, { children: [kind === 'edit' && dialog.priorityOnly ? null : (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('subject'), children: tr(kind === 'add' ? 'sup.add.subject' : 'sup.edit.subject') }), _jsx("input", { "data-autofocus": true, id: fieldId('subject'), className: css.input, value: dialog.subject, placeholder: kind === 'add' ? tr('sup.add.subjectPlaceholder') : undefined, "aria-invalid": invalid('subject'), "aria-describedby": describedBy('subject'), onChange: event => updateField('subject', event.target.value) }), fieldError('subject')] }), _jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('description'), children: tr(kind === 'add' ? 'sup.add.description' : 'sup.edit.description') }), _jsx("textarea", { id: fieldId('description'), className: css.textarea, rows: 3, value: dialog.description, placeholder: kind === 'add' ? tr('sup.add.descriptionPlaceholder') : undefined, "aria-invalid": invalid('description'), "aria-describedby": describedBy('description'), onChange: event => updateField('description', event.target.value) }), fieldError('description')] })] })), _jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('priority'), children: tr('sup.edit.priority') }), _jsx("select", { "data-autofocus": dialog.kind === 'edit' && dialog.priorityOnly ? true : undefined, id: fieldId('priority'), className: css.select, value: dialog.priority, onChange: event => updateField('priority', event.target.value), children: SUPERVISION_PRIORITIES.map(priority => _jsx("option", { value: priority, children: priorityText(priority, tr) }, priority)) })] }), kind === 'add' ? (_jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('assignee'), children: tr('sup.add.assignee') }), _jsxs("select", { id: fieldId('assignee'), className: css.select, value: dialog.assignee, "aria-invalid": invalid('assignee'), "aria-describedby": describedBy('assignee'), onChange: event => updateField('assignee', event.target.value), children: [_jsx("option", { value: "", children: tr('sup.add.unassignedOption') }), assignableMembers(snapshot).filter(entry => entry.available).map(entry => _jsx("option", { value: entry.name, children: tr('sup.member.optionReady', { name: entry.name }) }, entry.name))] }), fieldError('assignee')] })) : null, kind === 'edit' && dialog.priorityOnly ? _jsx("p", { className: css.hint, "data-sup-priority-only": true, children: tr('sup.detail.activeEditNote') }) : (_jsxs(_Fragment, { children: [_jsxs("fieldset", { className: css.checksFieldset, children: [_jsx("legend", { className: css.label, children: tr(kind === 'add' ? 'sup.add.dependencies' : 'sup.edit.dependencies') }), taskCandidates.length === 0 ? _jsx("p", { className: css.hint, children: tr('sup.edit.noDependencies') }) : (_jsx("div", { className: css.checksGrid, children: taskCandidates.map(task => (_jsxs("label", { className: css.checkOption, children: [_jsx("input", { type: "checkbox", checked: dialog.dependencies.includes(task.id), "data-dialog-dependency": task.id, onChange: () => toggleDependency(task.id) }), _jsxs("span", { children: [_jsxs("strong", { children: ["#", task.id] }), " ", task.subject] })] }, task.id))) })), _jsx("p", { className: css.hint, children: tr('sup.edit.dependenciesHint') })] }), _jsxs("label", { className: css.checkOption, children: [_jsx("input", { type: "checkbox", checked: dialog.requiresReview, "data-dialog-field": "requiresReview", onChange: event => updateField('requiresReview', event.target.checked) }), _jsx("span", { children: tr('sup.edit.requiresReview') })] }), _jsx("p", { className: css.hint, children: tr('sup.edit.requiresReviewHint') })] }))] })) : null, kind === 'reassign' ? (_jsxs(_Fragment, { children: [_jsx("p", { className: css.dialogMeta, children: taskAssigneeName(dialog.task) ? tr('sup.reassign.current', { name: taskAssigneeName(dialog.task) ?? '' }) : tr('sup.reassign.unassignedCurrent') }), _jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('assignee'), children: tr('sup.reassign.target') }), (() => {
                                                        const eligible = assignableMembers(snapshot, dialog.taskId).filter(entry => entry.available && entry.name !== taskAssigneeName(dialog.task));
                                                        return eligible.length === 0 ? _jsx("p", { className: css.warningBox, "data-sup-no-eligible": true, children: tr('sup.reassign.noEligible') }) : (_jsxs("select", { "data-autofocus": true, id: fieldId('assignee'), className: css.select, value: dialog.assignee, "aria-invalid": invalid('assignee'), "aria-describedby": describedBy('assignee'), onChange: event => updateField('assignee', event.target.value), children: [_jsx("option", { value: "", children: tr('sup.reassign.choose') }), eligible.map(entry => _jsx("option", { value: entry.name, children: tr('sup.member.optionReady', { name: entry.name }) }, entry.name))] }));
                                                    })(), fieldError('assignee')] }), _jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('reason'), children: tr('sup.dialog.reasonLabel') }), _jsx("textarea", { "data-autofocus": true, id: fieldId('reason'), className: css.textarea, rows: 2, value: dialog.reason, placeholder: tr('sup.dialog.reasonPlaceholder'), "aria-invalid": invalid('reason'), "aria-describedby": describedBy('reason', 'reason-hint'), onChange: event => updateField('reason', event.target.value) }), fieldError('reason'), _jsx("p", { id: fieldId('reason-hint'), className: css.hint, children: tr('sup.dialog.reasonHint') })] })] })) : null, kind === 'revoke' || kind === 'delete' ? (_jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('reason'), children: tr('sup.dialog.reasonLabel') }), _jsx("textarea", { "data-autofocus": true, id: fieldId('reason'), className: css.textarea, rows: 2, value: dialog.reason, placeholder: tr('sup.dialog.reasonPlaceholder'), "aria-invalid": invalid('reason'), "aria-describedby": describedBy('reason', 'reason-hint'), onChange: event => updateField('reason', event.target.value) }), fieldError('reason'), _jsx("p", { id: fieldId('reason-hint'), className: css.hint, children: tr('sup.dialog.reasonHint') }), kind === 'delete' && _jsx("p", { className: css.warningBox, children: tr('sup.delete.body', { id: dialog.taskId, subject: dialog.task.subject }) })] })) : null, reviewedTask !== undefined && (_jsxs("div", { className: css.dialogResultPreview, "data-sup-dialog-result": true, children: [_jsxs("div", { className: css.detailPills, children: [_jsx("strong", { className: css.resultBodyLabel, children: tr('sup.resultSection.outputLabel') }), _jsx("span", { className: css.pill, "data-tone": reviewedTask.verdict === 'pass' ? 'success' : reviewedTask.verdict === 'needs_revision' ? 'warn' : 'info', children: reviewedTask.verdict ? verdictText(reviewedTask.verdict, tr) : tr('sup.review.none') }), typeof reviewedTask.humanReview?.reviewNote === 'string' && reviewedTask.humanReview.reviewNote !== '' && _jsxs("span", { className: css.detailMuted, children: [tr('sup.resultSection.reviewNote'), ": ", reviewedTask.humanReview.reviewNote] })] }), _jsx("pre", { className: css.outputPre, "data-sup-dialog-output": true, children: typeof reviewedTask.output === 'string' ? reviewedTask.output : '' })] })), kind === 'accept' ? (() => {
                                        const dependents = directDependents(tasks, dialog.taskId);
                                        return _jsx("p", { className: css.dialogEffect, "data-sup-accept-effect": true, children: dependents.length > 0 ? tr('sup.accept.effectDownstream', { tasks: dependents.map(item => '#' + item.id + ' ' + item.subject).join(', ') }) : tr('sup.accept.effectNoDownstream') });
                                    })() : null, kind === 'accept' ? (_jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('note'), children: tr('sup.accept.noteLabel') }), _jsx("textarea", { "data-autofocus": true, id: fieldId('note'), className: css.textarea, rows: 2, value: dialog.note, placeholder: tr('sup.accept.notePlaceholder'), "aria-invalid": invalid('note'), "aria-describedby": describedBy('note'), onChange: event => updateField('note', event.target.value) }), fieldError('note')] })) : null, kind === 'rework' ? (_jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('note'), children: tr('sup.rework.noteLabel') }), _jsx("textarea", { "data-autofocus": true, id: fieldId('note'), className: css.textarea, rows: 4, value: dialog.note, placeholder: tr('sup.rework.notePlaceholder'), "aria-invalid": invalid('note'), "aria-describedby": describedBy('note', 'note-hint'), onChange: event => updateField('note', event.target.value) }), fieldError('note'), _jsx("p", { id: fieldId('note-hint'), className: css.hint, children: tr('sup.rework.noteHint') })] })) : null, kind === 'editResult' ? (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('output'), children: tr('sup.editResult.outputLabel') }), _jsx("textarea", { "data-autofocus": true, id: fieldId('output'), className: css.textarea + ' ' + css.textareaOutput, rows: 10, value: dialog.output, placeholder: tr('sup.editResult.outputPlaceholder'), "aria-invalid": invalid('output'), "aria-describedby": describedBy('output', 'output-hint'), onChange: event => updateField('output', event.target.value) }), fieldError('output'), _jsx("p", { id: fieldId('output-hint'), className: css.hint, children: tr('sup.editResult.outputHint') }), _jsxs("p", { className: css.dialogMeta, "data-sup-output-count": true, children: [dialog.output.length.toLocaleString(locale), " / ", MAX_OUTPUT.toLocaleString(locale)] })] }), _jsxs("div", { className: css.formRow, children: [_jsx("label", { className: css.label, htmlFor: fieldId('note'), children: tr('sup.editResult.noteLabel') }), _jsx("textarea", { id: fieldId('note'), className: css.textarea, rows: 2, value: dialog.note, placeholder: tr('sup.editResult.notePlaceholder'), "aria-invalid": invalid('note'), "aria-describedby": describedBy('note'), onChange: event => updateField('note', event.target.value) }), fieldError('note')] })] })) : null, isTaskDialog && (_jsx("p", { className: css.dialogMeta, "data-sup-cas-hint": true, children: tr('sup.dialog.casHint', { revision: dialog.baseRevision }) })), busy && _jsx("p", { className: css.dialogStatus, role: "status", "data-sup-dialog-working": true, children: workingText }), !busy && _jsx("p", { className: css.hint, children: tr('sup.dialog.noSuccessYet') })] }), _jsxs("div", { className: css.dialogActions, children: [_jsx("button", { type: "button", className: css.secondaryButton, "data-dialog-cancel": true, disabled: busy, onClick: closeDialog, children: tr('common.cancel') }), _jsx("button", { type: "submit", className: ['revoke', 'delete', 'rework'].includes(kind) ? css.warnButton : ['accept'].includes(kind) ? css.successButton : css.primaryButton, "data-dialog-submit": true, disabled: busy, "aria-busy": busy, children: submitLabel })] })] })] }) }));
    }
    if (!canUse) {
        return (_jsxs("section", { className: css.panel, "aria-labelledby": titleId, "data-sup-panel": true, "data-sup-state": "unavailable", children: [_jsx("div", { className: css.head, children: _jsxs("div", { className: css.headMain, children: [_jsx("div", { className: css.eyebrow, children: tr('sup.eyebrow') }), _jsx("h2", { id: titleId, className: css.title, children: tr('sup.title') })] }) }), _jsxs("div", { className: css.emptyBox, "data-sup-unavailable": true, children: [_jsx("strong", { children: tr('sup.unavailable.title') }), _jsx("span", { children: tr('sup.unavailable.body') })] })] }));
    }
    if (!snapshot && loading) {
        return (_jsxs("section", { className: css.panel, "aria-labelledby": titleId, "aria-busy": "true", "data-sup-panel": true, "data-sup-state": "loading", children: [_jsx("div", { className: css.head, children: _jsxs("div", { className: css.headMain, children: [_jsx("div", { className: css.eyebrow, children: tr('sup.eyebrow') }), _jsx("h2", { id: titleId, className: css.title, children: tr('sup.title') }), _jsx("p", { className: css.subtitle, children: tr('sup.subtitle') })] }) }), _jsxs("div", { className: css.loading, role: "status", "data-sup-loading": true, children: [_jsx("span", { className: css.spinner, "aria-hidden": "true" }), tr('sup.loading')] })] }));
    }
    if (!snapshot) {
        const info = supervisionErrorInfo(loadError, locale);
        return (_jsxs("section", { className: css.panel, "aria-labelledby": titleId, "data-sup-panel": true, "data-sup-state": "error", children: [_jsx("div", { className: css.head, children: _jsxs("div", { className: css.headMain, children: [_jsx("div", { className: css.eyebrow, children: tr('sup.eyebrow') }), _jsx("h2", { id: titleId, className: css.title, children: tr('sup.title') }), _jsx("p", { className: css.subtitle, children: tr('sup.subtitle') })] }) }), _jsxs("div", { className: css.errorBox, role: "alert", "data-sup-load-error": true, children: [_jsx("strong", { className: css.errorTitle, children: tr('sup.loadError.title') }), _jsx("p", { children: info.text }), _jsx("span", { className: css.errorMeta, children: tr('sup.errorMeta', { code: info.code, status: info.status }) }), _jsx("div", { className: css.headTools, children: _jsx("button", { type: "button", className: css.secondaryButton, "data-sup-retry": true, disabled: refreshing, onClick: () => { const retry = loadRef.current; if (retry)
                                    void retry(); }, children: tr('sup.staleRetry') }) })] })] }));
    }
    const running = snapshot.phase === 'running';
    return (_jsxs("section", { ref: panelRef, className: css.panel, "aria-labelledby": titleId, "aria-busy": busy || refreshing, "data-sup-panel": true, "data-sup-state": "ready", "data-sup-phase": snapshot.phase, "data-sup-revision": snapshot.revision, "data-sup-locale": locale, children: [_jsxs("div", { className: css.head, children: [_jsxs("div", { className: css.headMain, children: [_jsx("div", { className: css.eyebrow, children: tr('sup.eyebrow') }), _jsx("h2", { id: titleId, className: css.title, children: tr('sup.title') }), _jsx("p", { className: css.subtitle, children: tr('sup.subtitle') }), _jsx("p", { className: css.hint, children: tr('sup.autoRefresh') })] }), _jsxs("div", { className: css.headTools, children: [_jsx("span", { className: css.revisionPill, "data-sup-revision-label": true, children: tr('sup.revision', { revision: snapshot.revision }) }), typeof snapshot.updatedAt === 'number' && _jsx("span", { className: css.updated, "data-sup-updated": true, children: tr('sup.updated', { time: supervisionTime(snapshot.updatedAt, locale) }) }), _jsx("button", { type: "button", className: css.secondaryButton, "data-sup-refresh": true, disabled: refreshing || busy, onClick: () => { const refresh = loadRef.current; if (refresh)
                                    void refresh(); }, children: refreshing ? tr('sup.refreshing') : tr('sup.refresh') })] })] }), snapshot.halted && _jsx("div", { className: css.banner, role: "status", "data-sup-banner": "halted", children: tr('sup.banner.halted') }), !running && _jsx("div", { className: css.banner, role: "status", "data-sup-banner": "staged", children: tr('sup.banner.staged') }), refreshError && (_jsxs("div", { className: css.errorBox, role: "alert", "data-sup-refresh-error": true, children: [_jsx("p", { children: tr('sup.staleError') }), _jsx("span", { className: css.errorMeta, children: tr('sup.errorMeta', { code: refreshError.code, status: refreshError.status }) }), _jsx("div", { className: css.headTools, children: _jsx("button", { type: "button", className: css.secondaryButton, "data-sup-retry": true, disabled: refreshing, onClick: () => { const retry = loadRef.current; if (retry)
                                void retry(); }, children: tr('sup.staleRetry') }) })] })), notice && (_jsxs("div", { className: css.notice, role: notice.error ? 'alert' : 'status', "data-tone": notice.tone, "data-sup-notice": true, "data-notice-tone": notice.tone, children: [_jsxs("div", { children: [_jsx("div", { className: css.noticeText, children: notice.text }), notice.detail && _jsx("div", { className: css.noticeDetail, children: notice.detail })] }), _jsx("button", { type: "button", className: css.noticeDismiss, "aria-label": tr('common.dismiss'), "data-sup-notice-dismiss": true, onClick: () => setNotice(undefined), children: "\u00D7" })] })), renderMembers(), _jsx(SupervisionGraph, { snapshot: snapshot, tasks: tasks, analysis: analysis, locale: locale, tr: tr, selectedTaskId: selectedTaskId, onSelectTask: taskId => setSelectedTaskId(taskId), onAddTask: trigger => {
                    if (busy || !running)
                        return;
                    openDialog({ kind: 'add', baseRevision: snapshot.revision, subject: '', description: '', assignee: '', dependencies: [], priority: 'normal', requiresReview: false }, trigger);
                }, actionsDisabled: !running || busy }), renderDetail(), renderDialog()] }));
}
