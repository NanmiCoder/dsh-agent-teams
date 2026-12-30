import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Member inspector drawer: active vs initial model, native DSH telemetry
 * (tokens, context pressure, timing, live retries), manual compaction,
 * task reassignment, directional messages, and direct human steering.
 * @module dsh-agent-teams/client/member-inspector
 */
import { useState } from 'react';
import { ACTIVITY_COMPACT_URL, ACTIVITY_MESSAGE_URL, ACTIVITY_REASSIGN_URL, requestActivityRefresh, } from "./activity-monitor.js";
import { contextPressurePercent, formatDurationMs, formatTokenCount, hasSwitchedMemberRoute, totalTokensOf, } from "./team-running.js";
import { memberArtUrl } from "./artwork.js";
import { MemberControls } from "./MemberControls.js";
import { memberLatestError, memberLiveStatus, memberRuntimeTiming, redactSensitiveText, } from "./member-observability.js";
import theme from './ThemeTokens.module.css';
import css from './MemberInspector.module.css';
async function postMemberAction(url, payload) {
    const response = await fetch(url, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(typeof body['error'] === 'string' && body['error'].trim() !== '' ? body['error'] : `HTTP ${response.status}`);
    }
    return body;
}
export function MemberInspector({ team, member, readOnly, historic, onClose, onNavigate, onOpenSidePane, onRefresh, t, }) {
    const [steerText, setSteerText] = useState('');
    const [sending, setSending] = useState(false);
    const [compacting, setCompacting] = useState(false);
    const [reassigningTaskId, setReassigningTaskId] = useState(null);
    const [feedback, setFeedback] = useState('');
    const [error, setError] = useState('');
    const editable = !readOnly && !historic && team.phase === 'running' && team.halted !== true;
    const activeRoute = member.provider && member.model
        ? `${member.provider}/${member.model}`
        : (member.model ?? '');
    const initialRoute = member.initialProvider && member.initialModel
        ? `${member.initialProvider}/${member.initialModel}`
        : (member.initialModel ?? '');
    const switched = hasSwitchedMemberRoute(member);
    const totalTokens = totalTokensOf(member.telemetry);
    const pressurePct = contextPressurePercent(member.telemetry);
    const pressure = member.telemetry?.contextPressure;
    const retry = member.telemetry?.retry;
    const live = memberLiveStatus(team, member, historic === true);
    const timing = memberRuntimeTiming(member);
    const latestError = memberLatestError(team, member);
    const retryReason = retry?.reason ? redactSensitiveText(retry.reason, 180) : '';
    const ownedTasks = team.tasks.filter((task) => task.assignee === member.name);
    const otherMembers = team.members.filter((candidate) => candidate.status !== 'removed' && candidate.name !== member.name);
    const memberMessages = (team.messages ?? []).filter((msg) => msg.from === member.name || msg.to === member.name);
    const notifyRefresh = () => {
        requestActivityRefresh();
        onRefresh?.();
    };
    const handleCompact = async () => {
        setCompacting(true);
        setError('');
        setFeedback('');
        try {
            await postMemberAction(ACTIVITY_COMPACT_URL, {
                sessionId: team.captainSessionId,
                teamId: team.teamId,
                memberName: member.name,
            });
            setFeedback(t('inspector.compacted'));
            notifyRefresh();
        }
        catch (err) {
            setError(redactSensitiveText(err instanceof Error ? err.message : String(err)));
        }
        finally {
            setCompacting(false);
        }
    };
    const handleReassign = async (taskId, nextAssignee) => {
        if (nextAssignee === '' || nextAssignee === member.name)
            return;
        setReassigningTaskId(taskId);
        setError('');
        setFeedback('');
        try {
            await postMemberAction(ACTIVITY_REASSIGN_URL, {
                sessionId: team.captainSessionId,
                teamId: team.teamId,
                taskId,
                assignee: nextAssignee,
            });
            notifyRefresh();
        }
        catch (err) {
            setError(redactSensitiveText(err instanceof Error ? err.message : String(err)));
        }
        finally {
            setReassigningTaskId(null);
        }
    };
    const handleSteer = async (event) => {
        event.preventDefault();
        const content = steerText.trim();
        if (content === '' || sending)
            return;
        setSending(true);
        setError('');
        setFeedback('');
        try {
            const result = await postMemberAction(ACTIVITY_MESSAGE_URL, {
                sessionId: team.captainSessionId,
                teamId: team.teamId,
                to: member.name,
                content,
            });
            setSteerText('');
            setFeedback(result['selectiveWake'] === true
                ? t('inspector.steerSelective', { name: member.name })
                : t('inspector.steerSent', { name: member.name }));
            notifyRefresh();
        }
        catch (err) {
            setError(redactSensitiveText(err instanceof Error ? err.message : String(err)));
        }
        finally {
            setSending(false);
        }
    };
    const artUrl = memberArtUrl(member.name, member.role);
    return (_jsxs("section", { className: `${css.inspector} ${theme.porcelainScope}`, "data-member-inspector": member.name, "aria-label": t('inspector.title'), children: [_jsxs("header", { className: css.header, children: [_jsxs("div", { className: css.identity, children: [artUrl !== null && _jsx("img", { className: css.avatar, width: "30", height: "30", src: artUrl, alt: "", "aria-hidden": true }), _jsx("span", { className: css.name, children: member.name }), member.role !== '' && _jsx("span", { className: css.role, children: member.role })] }), _jsxs("div", { className: css.headerActions, children: [member.id !== '' && (_jsx("button", { type: "button", className: css.btn, onClick: () => { onNavigate(team.captainSessionId, member.id); }, children: t('inspector.openMain') })), member.id !== '' && onOpenSidePane !== undefined && (_jsx("button", { type: "button", className: css.btn, onClick: () => { onOpenSidePane(team.captainSessionId, member.id); }, children: t('inspector.openSide') })), editable && member.id !== '' && (_jsx("button", { type: "button", className: css.btn, "data-inspector-compact": true, disabled: compacting || member.activity === 'working', onClick: () => { void handleCompact(); }, children: compacting ? t('inspector.compacting') : t('inspector.compact') })), _jsx("button", { type: "button", className: css.btn, onClick: onClose, children: t('inspector.close') })] })] }), _jsxs("div", { className: css.metaGrid, children: [_jsxs("div", { className: css.metaCard, "data-inspector-live": live.kind, "data-live-tone": live.tone, "aria-live": "polite", children: [_jsx("span", { className: css.metaLabel, children: t('inspector.live') }), _jsxs("span", { className: `${css.metaValue} ${css.liveValue}`, children: [_jsx("i", { className: css.liveDot, "data-tone": live.tone, "aria-hidden": true }), t(live.labelKey)] })] }), _jsxs("div", { className: css.metaCard, children: [_jsx("span", { className: css.metaLabel, children: t('inspector.model') }), _jsxs("span", { className: css.metaValue, children: [activeRoute || '—', member.reasoningEffort ? ` · ${member.reasoningEffort}` : '', member.routeSource === 'manual' && _jsx("span", { className: css.badge, children: t('inspector.routeManual') }), member.fallbackActive === true && _jsx("span", { className: `${css.badge} ${css.badgeWarn}`, children: t('inspector.routeFallback') })] }), switched && initialRoute !== '' && (_jsx("span", { className: css.metaLabel, children: t('inspector.initialModel', { route: initialRoute }) }))] }), totalTokens > 0 && member.telemetry?.tokenUsage !== undefined && (_jsxs("div", { className: css.metaCard, "data-inspector-tokens": true, children: [_jsx("span", { className: css.metaLabel, children: t('inspector.tokens') }), _jsx("span", { className: css.metaValue, children: t('inspector.tokensDetail', {
                                    total: formatTokenCount(totalTokens),
                                    in: formatTokenCount(member.telemetry.tokenUsage.uncachedInputTokens),
                                    out: formatTokenCount(member.telemetry.tokenUsage.outputTokens),
                                    cache: formatTokenCount(member.telemetry.tokenUsage.cacheReadTokens),
                                }) })] })), pressurePct !== undefined && pressure?.contextWindow !== undefined && (_jsxs("div", { className: css.metaCard, "data-inspector-context": true, children: [_jsx("span", { className: css.metaLabel, children: t('inspector.context') }), _jsx("span", { className: css.metaValue, children: t('inspector.contextDetail', {
                                    pct: pressurePct,
                                    used: formatTokenCount(pressure.projectedTokens ?? pressure.pressureTokens ?? 0),
                                    window: formatTokenCount(pressure.contextWindow),
                                }) }), _jsx("div", { className: css.progressTrack, children: _jsx("div", { className: css.progressFill, "data-high": pressurePct >= 80, style: { width: `${pressurePct}%` } }) })] })), timing !== undefined && (_jsxs("div", { className: css.metaCard, "data-inspector-timing": true, children: [_jsx("span", { className: css.metaLabel, children: t('inspector.timing') }), _jsx("span", { className: css.metaValue, children: t(timing.turns === 1 ? 'inspector.timingDetail.one' : 'inspector.timingDetail', {
                                    turns: timing.turns,
                                    llm: formatDurationMs(timing.llmMs),
                                    tool: formatDurationMs(timing.toolMs),
                                }) }), _jsx("span", { className: css.metaHint, children: t('inspector.timingNote') })] }))] }), retry?.active === true && live.kind === 'retrying' && (_jsxs("div", { className: css.retryBanner, role: "status", "data-inspector-retry": true, children: [t('inspector.retrying', { attempt: retry.attempt ?? 1 }), retryReason !== '' ? ` (${retryReason})` : ''] })), latestError !== undefined && (_jsx("div", { className: css.errorBanner, role: "alert", "data-inspector-error": true, "data-error-source": latestError.source, children: t('inspector.lastError', { message: latestError.message }) })), error !== '' && _jsx("div", { className: css.errorBanner, role: "alert", "data-inspector-action-error": true, children: error }), feedback !== '' && _jsx("div", { className: css.statusNote, role: "status", children: feedback }), _jsx(MemberControls, { team: team, historic: historic === true, readOnly: readOnly === true, onRefresh: onRefresh, t: t }), ownedTasks.length > 0 && (_jsxs("div", { children: [_jsx("h4", { className: css.sectionTitle, children: t('inspector.tasks') }), _jsx("div", { className: css.taskList, children: ownedTasks.map((task) => (_jsxs("div", { className: css.taskRow, children: [_jsxs("span", { children: [_jsx("strong", { children: task.id }), " \u00B7 ", task.subject, " (", task.status, ")"] }), editable && task.status !== 'completed' && otherMembers.length > 0 && (_jsxs("label", { children: [t('inspector.reassign'), ' ', _jsxs("select", { "aria-label": `${t('inspector.reassign')} ${task.id}`, disabled: reassigningTaskId === task.id, value: member.name, onChange: (event) => { void handleReassign(task.id, event.target.value); }, children: [_jsx("option", { value: member.name, children: member.name }), otherMembers.map((candidate) => (_jsx("option", { value: candidate.name, children: candidate.name }, candidate.name)))] })] }))] }, task.id))) })] })), _jsxs("div", { children: [_jsx("h4", { className: css.sectionTitle, children: t('inspector.messages') }), memberMessages.length === 0 ? (_jsx("p", { className: css.statusNote, children: t('inspector.messagesEmpty') })) : (_jsx("div", { className: css.msgList, children: memberMessages.slice().reverse().slice(0, 20).map((msg) => {
                            const sent = msg.from === member.name;
                            return (_jsxs("div", { className: css.msgItem, "data-dir": sent ? 'sent' : 'received', children: [_jsxs("div", { className: css.msgMeta, children: [_jsx("span", { children: sent ? `→ ${msg.to}` : `← ${msg.from}` }), _jsx("span", { children: new Date(msg.ts).toLocaleTimeString() })] }), _jsx("div", { className: css.msgBody, children: msg.content })] }, msg.id));
                        }) }))] }), editable && (_jsxs("form", { className: css.steerForm, onSubmit: (event) => { void handleSteer(event); }, children: [_jsx("input", { type: "text", value: steerText, disabled: sending, placeholder: t('inspector.steerPlaceholder', { name: member.name }), onChange: (event) => { setSteerText(event.target.value); } }), _jsx("button", { type: "submit", className: css.btn, disabled: sending || steerText.trim() === '', children: sending ? t('inspector.steerSending') : t('inspector.steerSend') })] }))] }));
}
