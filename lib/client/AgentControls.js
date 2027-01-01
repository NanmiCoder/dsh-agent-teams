import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** Selected-agent controls for the member inspector: message, stop and retry. */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { requestActivityRefresh } from "./activity-monitor.js";
import { AGENT_CONTROLS_POLL_MS, agentDeliveryLocaleKey, agentMemberState, agentMessageAvailability, agentRetryAvailability, agentStopAvailability, asAgentControlError, countMemberUnfinishedTasks, fetchAgentControlSnapshot, formatAgentControlError, formatAgentControlReasons, formatAgentMessageResult, formatAgentRetryResult, formatAgentStopDescription, formatAgentStopResult, newAgentControlRequestId, postAgentMessage, postAgentRetry, postAgentStop, } from "./agent-controls.js";
import css from './MemberInspector.module.css';
/** Only ambiguous/transient outcomes keep their key; definitive rejections start fresh on the next intent. */
function shouldReuseRequestId(code) {
    return code === 'network' || code === 'internal_error' || code === 'invalid_response' || code === 'interrupt_failed';
}
function formatFeedback(t, feedback) {
    if (feedback.action === 'message')
        return formatAgentMessageResult(t, feedback.result, feedback.name);
    if (feedback.action === 'stop')
        return formatAgentStopResult(t, feedback.result, feedback.name);
    return formatAgentRetryResult(t, feedback.result, feedback.name);
}
/**
 * Read-only snapshot polling plus explicit idempotent actions for one member.
 * Mounting only issues GETs (when active); no POST is reachable from render.
 */
export function useAgentControls(team, memberName, active, onRefresh) {
    const sessionId = team.captainSessionId;
    const teamId = team.teamId;
    const key = sessionId + '\u0000' + teamId + '\u0000' + memberName + '\u0000' + (active ? '1' : '0');
    const scopeRef = useRef(key);
    scopeRef.current = key;
    const mountedRef = useRef(true);
    const seqRef = useRef(0);
    const inFlightRef = useRef(false);
    const [data, setData] = useState({ key });
    const [loadFailure, setLoadFailure] = useState(null);
    const [pending, setPendingState] = useState(null);
    const pendingRef = useRef(null);
    const [actionFailure, setActionFailure] = useState(null);
    const [feedback, setFeedback] = useState(null);
    const [confirmStop, setConfirmStopState] = useState({ key, open: false });
    const [draft, setDraftState] = useState({ key, text: '' });
    const messageIntentRef = useRef(null);
    const stopIntentRef = useRef(null);
    const retryIntentRef = useRef(null);
    const snapshot = data.key === key ? data.snapshot : undefined;
    const loadError = loadFailure?.key === key ? loadFailure.error : undefined;
    const currentPending = pending?.key === key ? pending.action : null;
    const error = actionFailure?.key === key ? actionFailure.failure : undefined;
    const currentFeedback = feedback?.key === key ? feedback.value : undefined;
    const stopOpen = confirmStop.key === key && confirmStop.open;
    const text = draft.key === key ? draft.text : '';
    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);
    useEffect(() => {
        pendingRef.current = pending?.key === key ? pending : null;
    }, [pending, key]);
    const refresh = useCallback(async () => {
        if (!active || inFlightRef.current)
            return;
        const requestedKey = key;
        const sequence = ++seqRef.current;
        inFlightRef.current = true;
        try {
            const next = await fetchAgentControlSnapshot({ sessionId, teamId, memberName });
            if (mountedRef.current && seqRef.current === sequence && scopeRef.current === requestedKey) {
                setData({ key: requestedKey, snapshot: next });
                setLoadFailure(null);
            }
        }
        catch (caught) {
            if (mountedRef.current && seqRef.current === sequence && scopeRef.current === requestedKey) {
                setLoadFailure({ key: requestedKey, error: asAgentControlError(caught) });
            }
        }
        finally {
            inFlightRef.current = false;
        }
    }, [active, key, sessionId, teamId, memberName]);
    useEffect(() => {
        seqRef.current++;
        inFlightRef.current = false;
        messageIntentRef.current = null;
        stopIntentRef.current = null;
        retryIntentRef.current = null;
        if (!active)
            return;
        void refresh();
        const timer = window.setInterval(() => { if (document.visibilityState !== 'hidden')
            void refresh(); }, AGENT_CONTROLS_POLL_MS);
        const onFocus = () => { void refresh(); };
        const onVisibility = () => { if (document.visibilityState === 'visible')
            void refresh(); };
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            window.clearInterval(timer);
            window.removeEventListener('focus', onFocus);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, [active, refresh]);
    // A revision, halt overlay or delivered message from the parent wakes the read model early.
    const activitySignal = String(team.runtimeControl?.revision ?? '') + ':' + String(team.halted === true) + ':' + String(team.messageCount) + ':' + (team.members.find(item => item.name === memberName)?.activity ?? '');
    useEffect(() => {
        if (active)
            void refresh();
    }, [active, refresh, activitySignal]);
    const notifyRefresh = useCallback(() => {
        requestActivityRefresh();
        onRefresh?.();
    }, [onRefresh]);
    const begin = (action) => {
        if (!active || pendingRef.current !== null)
            return false;
        const next = { key, action };
        pendingRef.current = next;
        setPendingState(next);
        setActionFailure(null);
        setFeedback(null);
        return true;
    };
    const fail = (requestedKey, action, caught) => {
        if (!mountedRef.current || scopeRef.current !== requestedKey)
            return;
        setActionFailure({ key: requestedKey, failure: { action, error: asAgentControlError(caught) } });
    };
    const finish = () => {
        pendingRef.current = null;
        if (mountedRef.current)
            setPendingState(null);
    };
    const setDraft = (value) => {
        setDraftState({ key, text: value });
    };
    const setConfirmStop = (open) => {
        setConfirmStopState({ key, open });
    };
    const sendMessage = async (event) => {
        event?.preventDefault();
        const content = text.trim();
        if (content === '' || !active)
            return;
        const availability = agentMessageAvailability(snapshot, memberName, { phase: team.phase, halted: team.halted === true });
        if (!availability.available || !begin('message'))
            return;
        const requestedKey = key;
        let intent = messageIntentRef.current;
        if (intent === null || intent.key !== requestedKey || intent.content !== content) {
            intent = { key: requestedKey, content, requestId: newAgentControlRequestId('message') };
            messageIntentRef.current = intent;
        }
        try {
            const result = await postAgentMessage({ sessionId, teamId, memberName, content, requestId: intent.requestId });
            if (mountedRef.current && scopeRef.current === requestedKey) {
                if (messageIntentRef.current?.requestId === intent.requestId)
                    messageIntentRef.current = null;
                setDraftState({ key: requestedKey, text: '' });
                setFeedback({ key: requestedKey, value: { action: 'message', result, name: memberName } });
                notifyRefresh();
            }
        }
        catch (caught) {
            const failure = asAgentControlError(caught);
            if (messageIntentRef.current?.requestId === intent.requestId && !shouldReuseRequestId(failure.code))
                messageIntentRef.current = null;
            fail(requestedKey, 'message', failure);
            notifyRefresh();
        }
        finally {
            finish();
        }
        void refresh();
    };
    const openStop = () => {
        if (!active || pendingRef.current !== null)
            return;
        setActionFailure(null);
        setFeedback(null);
        stopIntentRef.current = { key, requestId: newAgentControlRequestId('stop') };
        setConfirmStop(true);
    };
    const cancelStop = () => {
        if (pendingRef.current?.action === 'stop')
            return;
        stopIntentRef.current = null;
        setConfirmStop(false);
    };
    const confirmStopAction = async () => {
        if (!active || pendingRef.current !== null)
            return;
        const availability = agentStopAvailability(snapshot, memberName);
        if (!availability.available)
            return;
        const requestedKey = key;
        const intent = stopIntentRef.current?.key === requestedKey ? stopIntentRef.current : { key: requestedKey, requestId: newAgentControlRequestId('stop') };
        stopIntentRef.current = intent;
        if (!begin('stop'))
            return;
        try {
            const result = await postAgentStop({ sessionId, teamId, memberName, requestId: intent.requestId });
            if (mountedRef.current && scopeRef.current === requestedKey) {
                if (stopIntentRef.current?.requestId === intent.requestId)
                    stopIntentRef.current = null;
                setConfirmStopState({ key: requestedKey, open: false });
                setFeedback({ key: requestedKey, value: { action: 'stop', result, name: memberName } });
                notifyRefresh();
            }
        }
        catch (caught) {
            const failure = asAgentControlError(caught);
            if (stopIntentRef.current?.requestId === intent.requestId && !shouldReuseRequestId(failure.code))
                stopIntentRef.current = null;
            fail(requestedKey, 'stop', failure);
            notifyRefresh();
        }
        finally {
            finish();
        }
        void refresh();
    };
    const retryMember = async () => {
        if (!active)
            return;
        const availability = agentRetryAvailability(snapshot, memberName);
        if (!availability.available || pendingRef.current !== null)
            return;
        const requestedKey = key;
        let intent = retryIntentRef.current;
        if (intent === null || intent.key !== requestedKey) {
            intent = { key: requestedKey, requestId: newAgentControlRequestId('retry') };
            retryIntentRef.current = intent;
        }
        if (!begin('retry'))
            return;
        try {
            const result = await postAgentRetry({ sessionId, teamId, memberName, requestId: intent.requestId });
            if (mountedRef.current && scopeRef.current === requestedKey) {
                if (retryIntentRef.current?.requestId === intent.requestId)
                    retryIntentRef.current = null;
                setFeedback({ key: requestedKey, value: { action: 'retry', result, name: memberName } });
                notifyRefresh();
            }
        }
        catch (caught) {
            const failure = asAgentControlError(caught);
            if (retryIntentRef.current?.requestId === intent.requestId && !shouldReuseRequestId(failure.code))
                retryIntentRef.current = null;
            fail(requestedKey, 'retry', failure);
            notifyRefresh();
        }
        finally {
            finish();
        }
        void refresh();
    };
    const deliveryFor = useCallback((messageId) => snapshot?.messages.find(message => message.id === messageId)?.deliveryState, [snapshot]);
    return { snapshot, loadError, pending: currentPending, error, feedback: currentFeedback, stopOpen, text, setDraft, refresh, sendMessage, openStop, cancelStop, confirmStopAction, retryMember, deliveryFor };
}
/** Confirmation dialog for stopping one member only; honest about the host's reported effects. */
export function AgentStopConfirm({ open, snapshot, memberName, pending, error, onCancel, onConfirm, t }) {
    const titleId = useId();
    const tasks = snapshot === undefined ? [] : snapshot.tasks.filter(task => task.assignee === memberName && ['pending', 'claimed', 'in_progress'].includes(task.status));
    const state = agentMemberState(snapshot, memberName);
    const count = snapshot === undefined ? 0 : countMemberUnfinishedTasks(snapshot, memberName);
    const availability = agentStopAvailability(snapshot, memberName);
    const description = formatAgentStopDescription(t, { name: memberName, tasks: count, working: state.working });
    const title = t('agent.control.stop.title', { name: memberName });
    const footer = (_jsxs("div", { className: css.modalActions, children: [_jsx("button", { type: "button", className: css.btn, "data-agent-stop-cancel": "true", disabled: pending, onClick: onCancel, children: t('agent.control.stop.cancel') }), _jsx("button", { type: "button", className: css.btn + ' ' + css.btnDanger, "data-agent-stop-confirm": "true", disabled: pending || !availability.available, onClick: onConfirm, children: pending ? t('agent.control.stop.pending') : t('agent.control.stop.confirm') })] }));
    return (_jsx(Modal, { open: open, onClose: onCancel, title: title, closeLabel: t('agent.control.stop.close'), description: description, footer: footer, children: _jsxs("div", { className: css.agentDialog, "data-agent-stop-dialog": "true", children: [tasks.length > 0 && (_jsxs("div", { className: css.agentStopTasks, children: [_jsx("p", { className: css.agentTaskListLabel, id: titleId, children: t('agent.control.stop.tasksHeading') }), _jsx("ul", { className: css.agentTaskList, "aria-labelledby": titleId, "data-agent-stop-tasks": "true", children: tasks.map(task => _jsxs("li", { children: [_jsx("code", { className: css.agentTaskId, children: task.taskId }), _jsx("span", { children: task.subject })] }, task.taskId)) })] })), _jsx("p", { className: css.controlHint, children: t('agent.control.stop.scope') }), error !== undefined && (_jsxs("p", { className: css.errorBanner, role: "alert", "data-agent-stop-error": error.code, children: [formatAgentControlError(t, error), ' ', shouldReuseRequestId(error.code) ? t('agent.control.stop.retrySameKey') : formatAgentControlReasons(t, availability.reasons)] }))] }) }));
}
/** Selected-agent UI; reads only the sanitized snapshot and clears stale feedback on member switches. */
export function AgentControls({ team, memberName, controller, t, onRefresh }) {
    const { snapshot, loadError, pending, error, feedback, stopOpen, text, setDraft, refresh, sendMessage, openStop, cancelStop, confirmStopAction, retryMember } = controller;
    const textareaId = useId();
    const hintId = useId();
    const messageAvailability = agentMessageAvailability(snapshot, memberName, { phase: team.phase, halted: team.halted === true });
    const stopAvailability = agentStopAvailability(snapshot, memberName);
    const retryAvailability = agentRetryAvailability(snapshot, memberName);
    const state = snapshot === undefined ? 'loading' : loadError !== undefined ? 'stale' : 'ready';
    const busy = pending !== null;
    const messageError = error?.action === 'message' ? error.error : undefined;
    const stopError = error?.action === 'stop' ? error.error : undefined;
    const retryError = error?.action === 'retry' ? error.error : undefined;
    // Parent refresh is already scheduled by the hook; retained here to keep the prop contract explicit for callers.
    void onRefresh;
    return (_jsxs("section", { className: css.agentControls, "data-agent-controls": "true", "data-agent-name": memberName, "data-agent-controls-state": state, "data-agent-pending": pending ?? '', "aria-label": t('agent.control.title', { name: memberName }), children: [_jsxs("div", { className: css.agentHead, children: [_jsx("h5", { className: css.agentTitle, children: t('agent.control.heading') }), state === 'loading' && _jsx("span", { className: css.agentLive, role: "status", "data-agent-live-state": "loading", children: t('agent.control.loading') }), state !== 'loading' && agentMemberState(snapshot, memberName).working && _jsxs("span", { className: css.agentWorking, "data-agent-live-state": "working", children: [_jsx("span", { className: css.agentDot, "aria-hidden": "true" }), t('agent.control.working')] }), state !== 'loading' && snapshot !== undefined && !agentMemberState(snapshot, memberName).working && _jsx("span", { className: css.agentLive, "data-agent-live-state": "idle", children: t('agent.control.idle') })] }), state === 'loading' && loadError === undefined && _jsx("p", { className: css.controlHint, role: "status", "data-agent-controls-loading": "true", children: t('agent.control.loadingHint') }), loadError !== undefined && (_jsxs("div", { className: css.agentRefreshError, role: "alert", "data-agent-refresh-error": loadError.code, children: [_jsxs("p", { children: [state === 'stale' ? t('agent.control.refreshError.stale') : t('agent.control.refreshError.initial'), " ", formatAgentControlError(t, loadError)] }), _jsx("button", { type: "button", className: css.btn, "data-agent-controls-retry-load": "true", disabled: busy, onClick: () => { void refresh(); }, children: t('agent.control.refreshRetry') })] })), _jsxs("form", { className: css.agentMessageForm, onSubmit: (event) => { void sendMessage(event); }, "data-agent-message-form": "true", children: [_jsx("label", { className: css.agentLabel, htmlFor: textareaId, children: t('agent.control.message.label', { name: memberName }) }), _jsx("textarea", { id: textareaId, className: css.agentMessageInput, "data-agent-message-input": "true", rows: 2, value: text, disabled: !messageAvailability.available || pending === 'message', "aria-describedby": hintId, placeholder: t('agent.control.message.placeholder', { name: memberName }), onChange: (event) => setDraft(event.target.value) }), _jsxs("div", { className: css.agentSendRow, children: [_jsx("button", { type: "submit", className: css.btn + ' ' + css.agentSendBtn, "data-agent-control": "send", "data-agent-available": messageAvailability.available ? 'true' : 'false', disabled: !messageAvailability.available || busy || text.trim() === '', children: pending === 'message' ? t('agent.control.message.sending') : t('agent.control.message.send') }), _jsx("span", { className: css.controlHint, id: hintId, "data-agent-message-hint": "true", children: !messageAvailability.available && state !== 'loading' ? formatAgentControlReasons(t, messageAvailability.reasons) : t('agent.control.message.hint') })] }), pending === 'message' && _jsx("p", { className: css.agentPendingNote, role: "status", "data-agent-message-pending": "true", children: t('agent.control.message.pendingNote', { name: memberName }) }), messageError !== undefined && (_jsxs("p", { className: css.errorBanner, role: "alert", "data-agent-message-error": messageError.code, children: [formatAgentControlError(t, messageError), " ", text.trim() !== '' ? (shouldReuseRequestId(messageError.code) ? t('agent.control.message.retrySafe') : t('agent.control.message.draftKept')) : ''] })), feedback?.action === 'message' && _jsx("p", { className: css.agentFeedback, role: "status", "data-agent-message-feedback": feedback.result.deliveryState, "data-agent-replayed": feedback.result.replayed ? 'true' : 'false', "data-agent-selective-wake": feedback.result.selectiveWake ? 'true' : 'false', children: formatFeedback(t, feedback) })] }), _jsxs("div", { className: css.agentActionRow, children: [_jsxs("div", { className: css.agentAction, children: [_jsx("button", { type: "button", className: css.btn + ' ' + css.btnDanger, "data-agent-control": "stop", "data-agent-available": stopAvailability.available ? 'true' : 'false', disabled: !stopAvailability.available || busy, "aria-haspopup": "dialog", "aria-expanded": stopOpen, onClick: openStop, children: pending === 'stop' ? t('agent.control.stop.pending') : t('agent.control.stop.button') }), _jsx("span", { className: css.controlHint, "data-agent-stop-reason": "true", children: !stopAvailability.available ? formatAgentControlReasons(t, stopAvailability.reasons) : t('agent.control.stop.availableHint') })] }), _jsxs("div", { className: css.agentAction, children: [_jsx("button", { type: "button", className: css.btn, "data-agent-control": "retry", "data-agent-available": retryAvailability.available ? 'true' : 'false', disabled: !retryAvailability.available || busy, onClick: () => { void retryMember(); }, children: pending === 'retry' ? t('agent.control.retry.pending') : t('agent.control.retry.button') }), _jsx("span", { className: css.controlHint, "data-agent-retry-reason": "true", "data-agent-retry-count": retryAvailability.eligibleTaskCount, children: retryAvailability.available ? t(retryAvailability.eligibleTaskCount === 1 ? 'agent.control.retry.ready.one' : 'agent.control.retry.ready.other', { count: retryAvailability.eligibleTaskCount }) : formatAgentControlReasons(t, retryAvailability.reasons) })] })] }), pending === 'retry' && _jsx("p", { className: css.agentPendingNote, role: "status", "data-agent-retry-pending": "true", children: t('agent.control.retry.pendingNote', { name: memberName }) }), retryError !== undefined && (_jsxs("p", { className: css.errorBanner, role: "alert", "data-agent-retry-error": retryError.code, children: [formatAgentControlError(t, retryError), ' ', shouldReuseRequestId(retryError.code) ? t('agent.control.retry.retrySafe') : ''] })), feedback?.action === 'retry' && _jsx("p", { className: css.agentFeedback, role: "status", "data-agent-retry-feedback": "true", "data-agent-replayed": feedback.result.replayed ? 'true' : 'false', children: formatFeedback(t, feedback) }), feedback?.action === 'stop' && _jsx("p", { className: css.agentFeedback, role: "status", "data-agent-stop-feedback": "true", "data-agent-replayed": feedback.result.replayed ? 'true' : 'false', children: formatFeedback(t, feedback) }), _jsx(AgentStopConfirm, { open: stopOpen, snapshot: snapshot, memberName: memberName, pending: pending === 'stop', error: stopError, onCancel: cancelStop, onConfirm: () => { void confirmStopAction(); }, t: t })] }));
}
export { agentDeliveryLocaleKey };
