import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Team-scoped runtime controls surfaced from the member inspector.
 * Pause, resume/retry and halt call only routes the plugin already exposes;
 * halt requires confirmation, unavailable actions stay visibly disabled, and
 * resume reuses one requestId per runtime epoch for idempotent retries.
 * @module dsh-agent-teams/client/member-controls-view
 */
import { useEffect, useRef, useState } from 'react';
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { requestActivityRefresh } from "./activity-monitor.js";
import { formatTeamStopDescription } from "./locales.js";
import { countUnfinishedTasks, countWorkingMembers, newTeamControlRequestId, postTeamControl, teamControlAvailability, } from "./member-controls.js";
import { resumeEligibleCount } from "./team-running.js";
import css from './MemberInspector.module.css';
export function MemberHaltConfirm({ open, team, busy, error, onCancel, onConfirm, t, }) {
    return (_jsx(Modal, { open: open, onClose: () => { if (!busy)
            onCancel(); }, title: t('team.stopTitle', { team: team.name }), closeLabel: t('plan.cancel'), description: formatTeamStopDescription(t, {
            tasks: countUnfinishedTasks(team),
            members: countWorkingMembers(team),
        }), footer: (_jsxs("span", { className: css.modalActions, children: [_jsx("button", { type: "button", disabled: busy, onClick: onCancel, "data-member-halt-cancel": true, children: t('team.stopCancel') }), _jsx("button", { type: "button", "data-danger": true, "data-member-halt-confirm": true, disabled: busy, onClick: onConfirm, children: busy ? t('team.stopping') : t('team.stopConfirm') })] })), children: error !== '' && (_jsx("p", { className: css.errorBanner, role: "alert", "data-member-halt-error": true, children: error })) }));
}
function failureKey(action, status) {
    if (action === 'pause')
        return 'member.control.pauseFailed';
    if (action === 'halt')
        return 'team.stopFailed';
    return status === 'partial' ? 'member.control.retryFailed' : 'member.control.resumeFailed';
}
export function MemberControls({ team, historic = false, readOnly = false, onRefresh, t, }) {
    const [pending, setPending] = useState(null);
    const [feedback, setFeedback] = useState(null);
    const [error, setError] = useState(null);
    const [confirmHalt, setConfirmHalt] = useState(false);
    const resumeRequestRef = useRef(null);
    const availability = teamControlAvailability(team, { historic, readOnly });
    const status = availability.status;
    const epoch = team.runtimeControl?.epoch ?? 0;
    const eligible = resumeEligibleCount(team);
    // Forget the idempotency key once the host confirms running, or when a new
    // runtime epoch begins. Failed resumes in the same epoch keep the same key.
    useEffect(() => {
        if (status === 'running' || (resumeRequestRef.current !== null && resumeRequestRef.current.epoch !== epoch)) {
            resumeRequestRef.current = null;
        }
    }, [status, epoch]);
    useEffect(() => {
        setFeedback(null);
        setError(null);
        setConfirmHalt(false);
        resumeRequestRef.current = null;
    }, [team.teamId, team.captainSessionId]);
    const requestIdForResume = () => {
        if (resumeRequestRef.current === null || resumeRequestRef.current.epoch !== epoch) {
            resumeRequestRef.current = { epoch, requestId: newTeamControlRequestId() };
        }
        return resumeRequestRef.current.requestId;
    };
    const run = async (action) => {
        if (pending !== null || !availability[action].available)
            return;
        setPending(action);
        setError(null);
        setFeedback(null);
        try {
            const requestId = action === 'resume' ? requestIdForResume() : undefined;
            await postTeamControl(action, team, { historic, readOnly, requestId });
            if (action === 'halt')
                setConfirmHalt(false);
            // Keep the key, not a rendered string, so a live locale switch re-translates it.
            setFeedback({ key: action === 'pause'
                    ? 'member.control.pauseSent'
                    : action === 'halt'
                        ? 'member.control.haltSent'
                        : status === 'partial'
                            ? 'member.control.retrySent'
                            : 'member.control.resumeSent' });
            requestActivityRefresh();
            onRefresh?.();
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            setError({ key: failureKey(action, status), message });
        }
        finally {
            setPending(null);
        }
    };
    const resumingNow = pending === 'resume' || status === 'resuming';
    const pauseLabel = pending === 'pause' || status === 'pausing'
        ? t('member.control.pausing')
        : t('member.control.pause');
    const resumeLabel = status === 'partial'
        ? resumingNow ? t('member.control.retrying') : t('member.control.retry', { count: eligible })
        : resumingNow ? t('member.control.resuming') : t('member.control.resume', { count: eligible });
    const haltLabel = pending === 'halt' ? t('team.stopping') : t('member.control.halt');
    const pauseTitle = availability.pause.reasonKey === null ? undefined : t(availability.pause.reasonKey);
    const resumeTitle = availability.resume.reasonKey === null ? undefined : t(availability.resume.reasonKey);
    const haltTitle = availability.halt.reasonKey === null ? undefined : t(availability.halt.reasonKey);
    const pauseDisabled = pending !== null || !availability.pause.available;
    const resumeDisabled = pending !== null || !availability.resume.available;
    const haltDisabled = pending !== null || !availability.halt.available;
    const errorText = error === null ? '' : t(error.key, { message: error.message });
    return (_jsxs("section", { className: css.controls, "data-member-controls": team.teamId, "data-control-status": status, "aria-label": t('member.control.title'), children: [_jsxs("div", { className: css.controlsHead, children: [_jsx("h4", { className: css.sectionTitle, children: t('member.control.title') }), _jsx("span", { className: css.controlScope, children: t('member.control.scope') })] }), _jsxs("div", { className: css.controlActions, children: [_jsx("button", { type: "button", className: css.btn, "data-member-control": "pause", "data-control-available": availability.pause.available, disabled: pauseDisabled, title: pauseTitle, onClick: () => { void run('pause'); }, children: pauseLabel }), _jsx("button", { type: "button", className: css.btn, "data-member-control": "resume", "data-control-available": availability.resume.available, disabled: resumeDisabled, title: resumeTitle, onClick: () => { void run('resume'); }, children: resumeLabel }), _jsx("button", { type: "button", className: `${css.btn} ${css.btnDanger}`, "data-member-control": "halt", "data-control-available": availability.halt.available, disabled: haltDisabled, title: haltTitle, onClick: () => { setError(null); setFeedback(null); setConfirmHalt(true); }, children: haltLabel })] }), _jsx("p", { className: css.controlHint, children: t('member.control.scopeNote') }), error !== null && !confirmHalt && (_jsx("div", { className: css.errorBanner, role: "alert", "data-member-control-error": true, children: errorText })), feedback !== null && (_jsx("div", { className: css.statusNote, role: "status", "data-member-control-feedback": true, children: t(feedback.key) })), _jsx(MemberHaltConfirm, { open: confirmHalt, team: team, busy: pending === 'halt', error: confirmHalt ? errorText : '', onCancel: () => { if (pending !== 'halt')
                    setConfirmHalt(false); }, onConfirm: () => { void run('halt'); }, t: t })] }));
}
