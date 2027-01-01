import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Read-only dashboard panels with progressive disclosure; safe for SSR (effects only fetch). */
import { useEffect, useState } from 'react';
import css from './TeamDashboard.module.css';
import { dashboardErrorCode, fetchReplay, fetchRetention, fetchStorage, runLifecycleAction, } from "./dashboard-api.js";
import { breakdownHasCost, dashboardErrorKey, formatBytes, formatDateTime, formatNumber, formatRelative, formatUsd, lifecycleLabelKey, memberTokenTotals, orphanKindText, reportCostView, replayKindText, taskCounts, taskStateLabelKey, taskStateText, verdictText, } from "./dashboard-model.js";
export function lifecycleTone(state) {
    if (state === 'live')
        return 'success';
    if (state === 'archived')
        return 'warn';
    if (state === 'trash')
        return 'danger';
    if (state === 'purging')
        return 'warn';
    return 'neutral';
}
function Spinner() {
    return _jsx("span", { className: css.spin, "aria-hidden": true });
}
function EmptyBlock({ title, body }) {
    return (_jsxs("div", { className: css.empty, children: [_jsx("span", { className: css.emptyTitle, children: title }), body !== undefined && _jsx("span", { children: body })] }));
}
/* ---------------------------------------------------------------- Members */
function memberStatusKey(member) {
    if (member.status === 'removed')
        return 'dash.members.removed';
    if (member.activity === 'working')
        return 'dash.members.working';
    if (member.activity === 'idle')
        return 'dash.members.idle';
    return 'dash.members.unknown';
}
export function MembersPanel({ team, t, locale, nowMs, onOpenMember }) {
    const members = team.members;
    return (_jsxs("section", { className: css.card, "aria-label": t('dash.members.title', { count: members.length }), "data-panel": "members", children: [_jsx("div", { className: css.sectionHead, children: _jsx("h3", { className: css.sectionTitle, children: t('dash.members.title', { count: members.length }) }) }), members.length === 0 ? _jsx(EmptyBlock, { title: t('dash.members.empty') }) : (_jsx("ul", { className: css.list, children: members.map((member) => {
                    const statusKey = memberStatusKey(member);
                    const tone = member.activity === 'working' && member.status !== 'removed' ? 'running' : member.activity === 'idle' ? 'neutral' : 'warn';
                    const tokens = memberTokenTotals(member);
                    const ratio = member.total > 0 ? Math.max(0, Math.min(1, member.done / member.total)) : Math.max(0, Math.min(1, member.progress));
                    const pct = Math.round(ratio * 100);
                    const errorText = member.spawnError ?? member.lastError ?? team.runtimeControl?.memberErrors?.[member.name];
                    return (_jsxs("li", { className: css.listItem, "data-member": member.name, children: [_jsxs("div", { className: css.listMain, children: [_jsxs("div", { className: css.listTitleLine, children: [_jsx("span", { className: css.listTitle, children: member.name }), _jsx("span", { className: css.pill, "data-tone": tone, children: t(statusKey) }), member.fallbackActive === true && _jsx("span", { className: css.pill, "data-tone": "warn", children: t('dash.members.fallback') }), member.unread > 0 && _jsx("span", { className: css.badge, "aria-label": t('dash.members.unread', { count: member.unread }), children: member.unread })] }), _jsxs("div", { className: css.listMeta, children: [_jsx("span", { children: member.role }), (member.provider ?? member.model) !== undefined && (_jsx("span", { className: css.mono, children: [member.provider, member.model].filter(Boolean).join('/') })), member.routeSource !== undefined && _jsxs("span", { children: [t('dash.members.route'), ": ", member.routeSource] }), _jsx("span", { title: t('dash.members.tokens', { count: formatNumber(tokens.total, locale) }), children: tokens.hasTelemetry ? t('dash.members.tokens', { count: formatNumber(tokens.total, locale) }) : t('dash.members.tokens', { count: '0' }) })] }), member.currentTask !== '' && (_jsxs("p", { className: css.excerpt, children: [_jsxs("span", { className: css.muted, children: [t('dash.members.currentTask'), ": "] }), member.currentTask] })), member.total > 0 && (_jsxs("div", { className: css.progressWrap, title: t('dash.members.progress'), children: [_jsx("div", { className: css.progressTrack, children: _jsx("div", { className: css.progressBar, style: { width: pct + '%' } }) }), _jsxs("span", { className: css.progressLabel, children: [pct, "%"] })] })), errorText !== undefined && errorText !== '' && (_jsxs("p", { className: css.errorText, children: [_jsxs("span", { className: css.muted, children: [t('dash.members.error'), ": "] }), errorText] }))] }), onOpenMember !== undefined && (_jsx("div", { className: css.listSide, children: _jsx("button", { type: "button", className: css.button, onClick: () => onOpenMember(member.id), "aria-label": t('dash.members.openTranscript') + ' — ' + member.name, children: t('dash.members.openTranscript') }) }))] }, member.id));
                }) }))] }));
}
/* ------------------------------------------------------------------ Tasks */
function taskTone(state) {
    if (state === 'blocked')
        return 'warn';
    if (state === 'open')
        return 'info';
    if (state === 'claimed' || state === 'running')
        return 'running';
    if (state === 'completed')
        return 'success';
    if (state === 'failed')
        return 'danger';
    return 'neutral';
}
export function TasksPanel({ team, t, locale, nowMs }) {
    const counts = taskCounts(team.tasks);
    const rank = (state) => state === 'blocked' ? 0 : (state === 'completed' || state === 'failed' || state === 'cancelled') ? 2 : 1;
    const tasks = [...team.tasks].sort((a, b) => rank(a.state) - rank(b.state) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const nameOf = (id) => {
        const member = team.members.find((m) => m.id === id);
        if (member !== undefined)
            return member.name;
        const task = team.tasks.find((x) => x.id === id);
        return task?.subject ?? id;
    };
    return (_jsxs("section", { className: css.card, "aria-label": t('dash.tasks.title', { count: counts.total }), "data-panel": "tasks", children: [_jsxs("div", { className: css.sectionHead, children: [_jsx("h3", { className: css.sectionTitle, children: t('dash.tasks.title', { count: counts.total }) }), _jsx("span", { className: css.sectionSub, children: t('dash.tasksDone', { done: counts.done, total: counts.total }) })] }), tasks.length === 0 ? _jsx(EmptyBlock, { title: t('dash.tasks.empty') }) : (_jsx("ul", { className: css.list, children: tasks.map((task) => {
                    const deps = task.dependencies.map((id) => nameOf(id));
                    return (_jsx("li", { className: css.listItem, "data-task": task.id, "data-state": task.state, children: _jsxs("div", { className: css.listMain, children: [_jsxs("div", { className: css.listTitleLine, children: [_jsx("span", { className: css.mono + ' ' + css.muted, children: task.id }), _jsx("span", { className: css.pill, "data-tone": taskTone(task.state), children: t(taskStateLabelKey(task.state)) }), _jsx("span", { className: css.listTitle, children: task.subject }), task.round !== undefined && _jsx("span", { className: css.pill, children: t('dash.tasks.round', { round: task.round }) })] }), _jsxs("div", { className: css.listMeta, children: [_jsxs("span", { children: [t('dash.tasks.assignee'), ": ", task.assignee === '' ? t('dash.tasks.unassigned') : nameOf(task.assignee)] }), task.model !== undefined && task.model !== '' && _jsx("span", { className: css.mono, children: task.model }), deps.length > 0 && _jsx("span", { children: t('dash.tasks.blockedBy', { ids: deps.join(', ') }) }), task.verdict !== undefined && task.verdict !== '' && (_jsxs("span", { className: css.pill, "data-tone": task.verdictStale !== undefined ? 'warn' : task.verdict === 'pass' ? 'success' : 'danger', children: [t('dash.tasks.verdict'), ": ", verdictText(task.verdict, t), task.verdictStale !== undefined ? ' · ' + t('dash.tasks.stale') : ''] })), _jsx("span", { children: formatRelative(task.updatedAt, nowMs, t, locale) })] }), task.description !== undefined && task.description !== '' && (_jsxs("details", { className: css.rawDetails, children: [_jsx("summary", { children: t('dash.tasks.description') }), _jsx("p", { className: css.excerpt, children: task.description })] }))] }) }, task.id));
                }) }))] }));
}
/* ----------------------------------------------------------------- Review */
const RISK_KEYS = ['failed_task', 'cancelled_task', 'review_changes_requested', 'auto_retry_pending', 'team_escalated', 'team_halted', 'member_error'];
const ACTION_KEYS = ['resume_team', 'owner_decision', 'claim', 'wait', 'await_completion', 'review_failure', 'address_review', 'plan_tasks', 'close_out'];
function riskKey(kind) {
    return RISK_KEYS.includes(kind) ? 'dash.review.risk.' + kind : 'dash.review.risk.unknown';
}
function actionKey(action) {
    return ACTION_KEYS.includes(action) ? 'dash.review.action.' + action : 'dash.review.action.owner_decision';
}
function HandoffTasks({ items, t, open }) {
    if (items.length === 0)
        return null;
    return (_jsx("ul", { className: css.list, children: items.map((item) => (_jsx("li", { className: css.listItem, children: _jsxs("div", { className: css.listMain, children: [_jsxs("div", { className: css.listTitleLine, children: [_jsx("span", { className: css.mono + ' ' + css.muted, children: item.id }), _jsx("span", { className: css.pill, "data-tone": open ? 'info' : 'success', children: taskStateText(item.status, t) }), _jsx("span", { className: css.listTitle, children: item.subject })] }), _jsxs("div", { className: css.listMeta, children: [item.assignee !== undefined && item.assignee !== '' && _jsx("span", { children: item.assignee }), item.verdict !== undefined && _jsxs("span", { children: [t('dash.tasks.verdict'), ": ", verdictText(item.verdict, t)] }), (item.blockers ?? []).length > 0 && _jsx("span", { children: t('dash.tasks.blockedBy', { ids: (item.blockers ?? []).join(', ') }) })] }), item.excerpt !== undefined && item.excerpt !== '' && (_jsxs("details", { className: css.rawDetails, children: [_jsx("summary", { children: t('dash.review.excerpt') }), _jsx("p", { className: css.excerpt, children: item.excerpt })] }))] }) }, item.id + '|' + item.status))) }));
}
export function ReviewPanel({ handoff, loading, errorCode, onRetry, t, locale }) {
    const [rawOpen, setRawOpen] = useState(false);
    const errorText = errorCode !== undefined ? t(dashboardErrorKey(errorCode)) : '';
    return (_jsx("section", { className: css.stack, "aria-label": t('dash.review.title'), "data-panel": "review", children: _jsxs("div", { className: css.card, children: [_jsxs("div", { className: css.sectionHead, children: [_jsxs("div", { children: [_jsx("h3", { className: css.sectionTitle, children: t('dash.review.title') }), _jsx("p", { className: css.sectionSub, children: t('dash.review.subtitle') })] }), loading && _jsxs("span", { className: css.muted, role: "status", children: [_jsx(Spinner, {}), " ", t('dash.review.loading')] })] }), errorCode !== undefined && handoff === undefined && (_jsxs("div", { className: css.banner + ' ' + css.bannerDanger, role: "alert", children: [_jsx("span", { children: t('dash.review.unavailable', { error: errorText }) }), onRetry !== undefined && _jsx("button", { type: "button", className: css.button, onClick: onRetry, children: t('dash.retry') })] })), handoff === undefined && !loading && errorCode === undefined && _jsx(EmptyBlock, { title: t('dash.review.empty') }), handoff !== undefined && (() => {
                    const done = handoff.done ?? [];
                    const open = handoff.open ?? [];
                    const risks = handoff.risks ?? [];
                    const next = handoff.next ?? [];
                    const counts = handoff.counts ?? {};
                    const workspace = handoff.workspace;
                    const notes = workspace?.notes ?? counts['notes'] ?? 0;
                    const decisions = workspace?.decisions ?? counts['decisions'] ?? 0;
                    const artifacts = workspace?.artifacts ?? counts['artifacts'] ?? 0;
                    const empty = done.length === 0 && open.length === 0 && risks.length === 0 && next.length === 0;
                    return (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.listMeta, children: [_jsx("span", { children: t('dash.review.counts', { notes, decisions, artifacts }) }), handoff.generatedAt !== undefined && _jsx("span", { children: t('dash.updated', { time: formatDateTime(handoff.generatedAt, locale) ?? handoff.generatedAt }) })] }), workspace?.available === false && _jsx("p", { className: css.banner + ' ' + css.bannerWarn, children: t('dash.review.workspaceUnavailable') }), empty && _jsx(EmptyBlock, { title: t('dash.review.empty') }), risks.length > 0 && (_jsxs("div", { children: [_jsxs("h4", { className: css.sectionTitle, children: [t('dash.review.risks'), " \u00B7 ", risks.length] }), _jsx("ul", { className: css.list, children: risks.map((risk, i) => (_jsx("li", { className: css.listItem, children: _jsxs("div", { className: css.listMain, children: [_jsxs("div", { className: css.listTitleLine, children: [_jsx("span", { className: css.pill, "data-tone": "danger", children: t(riskKey(risk.kind)) }), risk.taskId !== undefined && _jsx("span", { className: css.mono + ' ' + css.muted, children: risk.taskId })] }), risk.summary !== undefined && risk.summary !== '' && _jsx("p", { className: css.excerpt, children: risk.summary })] }) }, risk.kind + '|' + (risk.taskId ?? '') + '|' + i))) })] })), next.length > 0 && (_jsxs("div", { children: [_jsx("h4", { className: css.sectionTitle, children: t('dash.review.next') }), _jsx("ul", { className: css.list, children: next.map((step, i) => (_jsx("li", { className: css.listItem, children: _jsxs("div", { className: css.listMain, children: [_jsxs("div", { className: css.listTitleLine, children: [_jsx("span", { className: css.pill, "data-tone": "info", children: t(actionKey(step.action)) }), step.target !== undefined && _jsx("span", { className: css.listTitle, children: step.target })] }), step.reason !== undefined && step.reason !== '' && _jsx("p", { className: css.excerpt, children: step.reason })] }) }, step.action + '|' + (step.target ?? '') + '|' + i))) })] })), open.length > 0 && (_jsxs("div", { children: [_jsxs("h4", { className: css.sectionTitle, children: [t('dash.review.open'), " \u00B7 ", open.length] }), _jsx(HandoffTasks, { items: open, t: t, open: true })] })), done.length > 0 && (_jsxs("details", { className: css.disclosure, open: done.length <= 3, children: [_jsxs("summary", { children: [t('dash.review.done'), " \u00B7 ", done.length] }), _jsx("div", { className: css.advancedBody, children: _jsx(HandoffTasks, { items: done, t: t, open: false }) })] })), _jsxs("details", { className: css.rawDetails, onToggle: (e) => { setRawOpen(e.currentTarget.open); }, children: [_jsx("summary", { children: t('dash.logs.raw') }), rawOpen && _jsx("pre", { className: css.pre, children: JSON.stringify(handoff, null, 2) })] })] }));
                })()] }) }));
}
/** Compact risks + next-step preview reused by the overview tab. */
export function HandoffBrief({ handoff, t }) {
    if (handoff === undefined)
        return null;
    const risks = handoff.risks ?? [];
    const next = handoff.next ?? [];
    if (risks.length === 0 && next.length === 0)
        return _jsx("p", { className: css.successText, children: t('dash.overview.noRisks') });
    return (_jsxs("div", { className: css.stack, children: [_jsxs("div", { children: [_jsxs("h4", { className: css.sectionTitle, children: [t('dash.overview.risks'), " \u00B7 ", risks.length] }), risks.length === 0 ? _jsx("p", { className: css.muted, children: t('dash.overview.noRisks') }) : (_jsx("ul", { className: css.list, children: risks.slice(0, 4).map((risk, i) => (_jsx("li", { className: css.listItem, children: _jsx("div", { className: css.listMain, children: _jsxs("div", { className: css.listTitleLine, children: [_jsx("span", { className: css.pill, "data-tone": "danger", children: t(riskKey(risk.kind)) }), risk.summary !== undefined && _jsx("span", { className: css.excerpt, children: risk.summary })] }) }) }, risk.kind + '|' + i))) })), risks.length > 4 && _jsxs("p", { className: css.muted, children: ["+", risks.length - 4] })] }), next.length > 0 && (_jsxs("div", { children: [_jsx("h4", { className: css.sectionTitle, children: t('dash.overview.next') }), _jsx("ul", { className: css.list, children: next.slice(0, 2).map((step, i) => (_jsx("li", { className: css.listItem, children: _jsxs("div", { className: css.listMain, children: [_jsxs("div", { className: css.listTitleLine, children: [_jsx("span", { className: css.pill, "data-tone": "info", children: t(actionKey(step.action)) }), step.target !== undefined && step.target !== '' && _jsx("span", { className: css.excerpt, children: step.target })] }), step.reason !== undefined && step.reason !== '' && _jsx("p", { className: css.muted + ' ' + css.clamp2, children: step.reason })] }) }, step.action + '|' + i))) })] }))] }));
}
/* ------------------------------------------------------------------- Cost */
function TokenBreakdown({ breakdown, t, locale }) {
    const rows = [
        ['dash.cost.input', breakdown.tokens.input],
        ['dash.cost.output', breakdown.tokens.output],
        ['dash.cost.cacheRead', breakdown.tokens.cacheRead],
        ['dash.cost.cacheWrite', breakdown.tokens.cacheWrite],
    ];
    return (_jsx("div", { className: css.tableWrap, children: _jsx("table", { className: css.table, children: _jsxs("tbody", { children: [rows.map(([key, value]) => (_jsxs("tr", { children: [_jsx("td", { children: t(key) }), _jsx("td", { className: css.num, children: formatNumber(value, locale) })] }, key))), _jsxs("tr", { children: [_jsx("td", { children: _jsx("strong", { children: t('dash.cost.totalTokens') }) }), _jsx("td", { className: css.num, children: _jsx("strong", { children: formatNumber(breakdown.totalTokens, locale) }) })] })] }) }) }));
}
function CostCard({ title, subtitle, breakdown, view, t, locale, primary }) {
    if (breakdown === undefined)
        return null;
    const priced = breakdownHasCost(breakdown);
    return (_jsxs("div", { className: css.card, children: [_jsxs("div", { className: css.sectionHead, children: [_jsxs("div", { children: [_jsx("h4", { className: css.sectionTitle, children: title }), subtitle !== undefined && _jsx("p", { className: css.sectionSub, children: subtitle })] }), _jsx("span", { className: css.pill, "data-tone": primary ? 'info' : 'neutral', children: t('dash.cost.notBilled') })] }), _jsxs("div", { className: css.listTitleLine, children: [_jsx("span", { className: css.kpiValue, children: priced ? formatUsd(breakdown.cost, locale) : t('dash.cost.unknown') }), priced && _jsx("span", { className: css.muted, children: breakdown.cost.currency }), breakdown.cost.lowerBound && _jsx("span", { className: css.pill, "data-tone": "warn", children: t('dash.cost.lowerBound') }), !breakdown.cost.complete && _jsx("span", { className: css.pill, "data-tone": "warn", children: t('dash.cost.incomplete') })] }), _jsxs("div", { className: css.listMeta, children: [_jsxs("span", { children: [t('dash.cost.requests'), ": ", formatNumber(breakdown.requestCount, locale)] }), _jsxs("span", { children: [t('dash.cost.priced'), ": ", formatNumber(breakdown.pricedTokens, locale)] }), _jsxs("span", { children: [t('dash.cost.unpriced'), ": ", formatNumber(breakdown.unpricedTokens, locale)] })] }), !breakdown.cost.ratesConfigured && _jsx("p", { className: css.banner + ' ' + css.bannerWarn, children: t('dash.cost.pricingNotConfigured') }), _jsx(TokenBreakdown, { breakdown: breakdown, t: t, locale: locale }), view?.costNotice !== undefined && view.costNotice !== '' && _jsx("p", { className: css.banner + ' ' + css.bannerInfo, children: view.costNotice })] }));
}
export function CostPanel({ team, report, loading, errorCode, onRetry, t, locale }) {
    const view = reportCostView(report);
    const usage = report?.report?.usage;
    const members = report?.report?.members?.items ?? team.members.map((m) => ({ name: m.name, role: m.role, model: m.model, provider: m.provider, status: m.status, fallbackActive: m.fallbackActive, hasRecordedError: m.lastError !== undefined }));
    const caveats = view?.caveats ?? [];
    return (_jsxs("section", { className: css.stack, "aria-label": t('dash.cost.title'), "data-panel": "cost", children: [_jsxs("div", { className: css.card, children: [_jsxs("div", { className: css.sectionHead, children: [_jsxs("div", { children: [_jsx("h3", { className: css.sectionTitle, children: t('dash.cost.title') }), _jsx("p", { className: css.sectionSub, children: t('dash.cost.subtitle') })] }), loading && _jsxs("span", { className: css.muted, role: "status", children: [_jsx(Spinner, {}), " ", t('dash.cost.loading')] })] }), errorCode !== undefined && report === undefined && (_jsxs("div", { className: css.banner + ' ' + css.bannerDanger, role: "alert", children: [_jsx("span", { children: t('dash.cost.unavailable', { error: t(dashboardErrorKey(errorCode)) }) }), onRetry !== undefined && _jsx("button", { type: "button", className: css.button, onClick: onRetry, children: t('dash.retry') })] })), view === undefined && !loading && errorCode === undefined && _jsx(EmptyBlock, { title: t('dash.cost.noData'), body: t('dash.cost.estimateOnly') })] }), view !== undefined && (_jsxs(_Fragment, { children: [!view.estimated.cost.ratesConfigured && _jsx("p", { className: css.banner + ' ' + css.bannerWarn, children: t('dash.cost.pricingNotConfigured') }), _jsxs("div", { className: css.twoCol, children: [_jsx(CostCard, { title: t('dash.cost.estimated'), subtitle: t('dash.cost.estimateOnly'), breakdown: view.estimated, view: view, t: t, locale: locale, primary: true }), view.actual !== undefined && (view.actual.total.requestCount > 0 || view.actual.total.totalTokens > 0)
                                ? _jsx(CostCard, { title: t('dash.cost.actual'), subtitle: t('dash.cost.actual'), breakdown: view.actual.total, t: t, locale: locale, primary: false })
                                : _jsxs("div", { className: css.card, children: [_jsx("h4", { className: css.sectionTitle, children: t('dash.cost.actual') }), _jsx("p", { className: css.muted, children: t('dash.cost.noData') })] })] }), caveats.length > 0 && (_jsxs("div", { className: css.card, children: [_jsx("h4", { className: css.sectionTitle, children: t('dash.cost.caveats') }), _jsx("ul", { className: css.list, children: caveats.map((c, i) => _jsx("li", { className: css.listItem, children: _jsx("span", { className: css.excerpt, children: c.message }) }, c.code + '|' + i)) })] })), _jsxs("div", { className: css.card, children: [_jsx("h4", { className: css.sectionTitle, children: t('dash.cost.perMember') }), _jsx("div", { className: css.tableWrap, children: _jsxs("table", { className: css.table, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { children: t('dash.cost.member') }), _jsx("th", { className: css.num, children: t('dash.cost.tokens') }), _jsx("th", { children: t('dash.cost.cost') })] }) }), _jsx("tbody", { children: members.map((m) => {
                                                const local = team.members.find((x) => x.name === m.name);
                                                const totals = local !== undefined ? memberTokenTotals(local) : undefined;
                                                return (_jsxs("tr", { children: [_jsxs("td", { children: [m.name, (m.role ?? '') !== '' ? _jsxs("span", { className: css.muted, children: [" \u00B7 ", m.role] }) : null] }), _jsx("td", { className: css.num, children: totals !== undefined && totals.hasTelemetry ? formatNumber(totals.total, locale) : t('dash.cost.unknown') }), _jsx("td", { className: css.muted, children: t('dash.cost.unknown') })] }, m.name));
                                            }) })] }) }), _jsx("p", { className: css.sectionSub, children: t('dash.cost.subtitle') })] }), report !== undefined && (_jsxs("details", { className: css.disclosure, children: [_jsx("summary", { children: t('dash.logs.raw') }), _jsxs("div", { className: css.advancedBody, children: [_jsx("p", { className: css.sectionSub, children: t('dash.logs.raw') }), _jsx("pre", { className: css.pre, children: JSON.stringify({ report: report.report, usage, digest: report.digest, generatedAtMs: report.generatedAtMs, pdf: report.pdf }, null, 2).slice(0, 24000) })] })] }))] }))] }));
}
const LOG_FILTERS = ['all', 'task', 'attempt', 'decision', 'lifecycle', 'message', 'trace'];
const PAGE = 50;
function logKindTone(kind) {
    if (kind === 'error' || kind === 'failed')
        return 'danger';
    if (kind === 'lifecycle' || kind === 'decision')
        return 'warn';
    if (kind === 'task' || kind === 'attempt')
        return 'info';
    return 'neutral';
}
export function LogsPanel({ team, sessionId, t, locale, nowMs }) {
    const [filter, setFilter] = useState('all');
    const [queryInput, setQueryInput] = useState('');
    const [query, setQuery] = useState('');
    const [events, setEvents] = useState([]);
    const [total, setTotal] = useState(0);
    const [hasMore, setHasMore] = useState(false);
    const [diagnostics, setDiagnostics] = useState(undefined);
    const [loading, setLoading] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [errorCode, setErrorCode] = useState(undefined);
    const [reloadToken, setReloadToken] = useState(0);
    const [messagesOpen, setMessagesOpen] = useState(false);
    useEffect(() => {
        let cancelled = false;
        const controller = new AbortController();
        setLoading(true);
        setErrorCode(undefined);
        fetchReplay(sessionId, team.teamId, {
            signal: controller.signal,
            limit: PAGE,
            offset: 0,
            ...(filter !== 'all' ? { kinds: [filter] } : {}),
            ...(query.trim() !== '' ? { q: query.trim() } : {}),
        }).then((res) => {
            if (cancelled)
                return;
            setEvents(res.events);
            setTotal(res.total);
            setHasMore(res.hasMore);
            setDiagnostics(res.diagnostics);
            setLoading(false);
        }).catch((error) => {
            if (cancelled || controller.signal.aborted)
                return;
            setErrorCode(dashboardErrorCode(error));
            setEvents([]);
            setTotal(0);
            setHasMore(false);
            setLoading(false);
        });
        return () => { cancelled = true; controller.abort(); };
    }, [sessionId, team.teamId, filter, query, reloadToken]);
    const loadMore = () => {
        if (loadingMore || !hasMore)
            return;
        setLoadingMore(true);
        fetchReplay(sessionId, team.teamId, {
            limit: PAGE, offset: events.length,
            ...(filter !== 'all' ? { kinds: [filter] } : {}),
            ...(query.trim() !== '' ? { q: query.trim() } : {}),
        }).then((res) => {
            setEvents((prev) => [...prev, ...res.events]);
            setTotal(res.total);
            setHasMore(res.hasMore);
            setLoadingMore(false);
        }).catch((error) => {
            setErrorCode(dashboardErrorCode(error));
            setLoadingMore(false);
        });
    };
    const messages = team.messages ?? [];
    return (_jsxs("section", { className: css.stack, "aria-label": t('dash.logs.title'), "data-panel": "logs", children: [_jsxs("div", { className: css.card, children: [_jsxs("div", { className: css.sectionHead, children: [_jsxs("div", { children: [_jsx("h3", { className: css.sectionTitle, children: t('dash.logs.title') }), _jsx("p", { className: css.sectionSub, children: t('dash.logs.subtitle') })] }), _jsx("button", { type: "button", className: css.button, onClick: () => setReloadToken((x) => x + 1), disabled: loading, children: t('dash.refresh') })] }), _jsxs("div", { className: css.toolsRow, children: [_jsx("div", { className: css.segmented, role: "group", "aria-label": t('dash.logs.filter'), children: LOG_FILTERS.map((kind) => (_jsx("button", { type: "button", className: css.segmentedButton + (filter === kind ? ' ' + css.segmentedActive : ''), "aria-pressed": filter === kind, onClick: () => setFilter(kind), children: t(('dash.logs.kind.' + kind)) }, kind))) }), _jsxs("form", { className: css.inlineActions + ' ' + css.logFilter, onSubmit: (e) => { e.preventDefault(); setQuery(queryInput); }, children: [_jsx("input", { className: css.input + ' ' + css.logFilterInput, type: "search", value: queryInput, onChange: (e) => setQueryInput(e.target.value), placeholder: t('dash.logs.filter'), "aria-label": t('dash.logs.filter') }), _jsx("button", { type: "submit", className: css.button, children: t('dash.logs.applyFilter') })] })] }), loading && _jsxs("p", { className: css.muted, role: "status", children: [_jsx(Spinner, {}), " ", t('dash.logs.loading')] }), errorCode !== undefined && (_jsxs("div", { className: css.banner + ' ' + css.bannerDanger, role: "alert", children: [_jsx("span", { children: t('dash.logs.unavailable', { error: t(dashboardErrorKey(errorCode)) }) }), _jsx("button", { type: "button", className: css.button, onClick: () => setReloadToken((x) => x + 1), children: t('dash.retry') })] })), !loading && errorCode === undefined && events.length === 0 && (_jsx(EmptyBlock, { title: query !== '' || filter !== 'all' ? t('dash.logs.filterEmpty') : t('dash.logs.empty') })), events.length > 0 && (_jsxs(_Fragment, { children: [_jsx("p", { className: css.sectionSub, children: t('dash.logs.showing', { shown: events.length, total }) }), _jsx("ul", { className: css.list, children: events.map((event) => (_jsx("li", { className: css.listItem, "data-event-kind": event.kind, children: _jsxs("div", { className: css.listMain, children: [_jsxs("div", { className: css.listTitleLine, children: [_jsx("span", { className: css.pill, "data-tone": logKindTone(event.kind), children: replayKindText(event.kind, t) }), _jsx("span", { className: css.mono + ' ' + css.muted, children: event.action }), event.member !== undefined && _jsx("span", { className: css.muted, children: event.member }), event.taskId !== undefined && _jsx("span", { className: css.mono + ' ' + css.muted, children: event.taskId })] }), _jsx("p", { className: css.excerpt, children: event.summary }), _jsxs("div", { className: css.listMeta, children: [_jsx("span", { children: formatDateTime(event.at, locale) ?? event.at }), _jsx("span", { children: formatRelative(Date.parse(event.at), nowMs, t, locale) }), event.attempt !== undefined && _jsxs("span", { children: ["#", event.attempt] })] }), event.data !== undefined && (_jsxs("details", { className: css.rawDetails, children: [_jsx("summary", { children: t('dash.logs.rawEvent') }), _jsx("pre", { className: css.pre, children: JSON.stringify(event.data, null, 2) })] }))] }) }, event.id))) }), hasMore && _jsx("button", { type: "button", className: css.button, onClick: loadMore, disabled: loadingMore, children: loadingMore ? t('dash.logs.loading') : t('dash.logs.loadMore') })] })), diagnostics !== undefined && diagnostics !== null && (_jsxs("details", { className: css.rawDetails, children: [_jsx("summary", { children: t('dash.logs.diagnostics') }), _jsx("pre", { className: css.pre, children: JSON.stringify(diagnostics, null, 2) })] }))] }), _jsxs("div", { className: css.card, children: [_jsxs("div", { className: css.sectionHead, children: [_jsxs("h4", { className: css.sectionTitle, children: [t('dash.logs.messages'), " \u00B7 ", messages.length] }), _jsx("button", { type: "button", className: css.buttonQuiet + ' ' + css.button, "aria-expanded": messagesOpen, onClick: () => setMessagesOpen((v) => !v), children: messagesOpen ? t('dash.close') : t('dash.logs.messages') })] }), messages.length === 0 ? _jsx("p", { className: css.muted, children: t('dash.logs.noMessages') }) : messagesOpen && (_jsx("ul", { className: css.list, children: messages.map((message) => (_jsx("li", { className: css.listItem, children: _jsxs("div", { className: css.listMain, children: [_jsxs("div", { className: css.listTitleLine, children: [_jsx("span", { className: css.listTitle, children: message.from }), _jsxs("span", { className: css.muted, children: ["\u2192 ", message.to] }), message.taskId !== undefined && _jsx("span", { className: css.mono + ' ' + css.muted, children: message.taskId }), message.read === false && _jsx("span", { className: css.badge, "aria-label": t('dash.notif.unread'), children: "\u2022" })] }), _jsx("p", { className: css.excerpt, children: message.content }), _jsx("div", { className: css.listMeta, children: _jsx("span", { children: formatRelative(message.ts, nowMs, t, locale) }) })] }) }, message.id))) }))] })] }));
}
export function StorageDialog({ sessionId, t, locale, onClose, onPurge, onOpenTeam, teams, refreshKey, onChanged }) {
    const [storage, setStorage] = useState(undefined);
    const [retention, setRetention] = useState(undefined);
    const [loading, setLoading] = useState(true);
    const [storageError, setStorageError] = useState(undefined);
    const [retentionError, setRetentionError] = useState(undefined);
    const [reload, setReload] = useState(0);
    const [busy, setBusy] = useState(undefined);
    const [daysInput, setDaysInput] = useState('');
    const [daysTouched, setDaysTouched] = useState(false);
    const [confirmApply, setConfirmApply] = useState(false);
    const [feedback, setFeedback] = useState(undefined);
    useEffect(() => {
        let cancelled = false;
        const controller = new AbortController();
        setLoading(true);
        setStorageError(undefined);
        setRetentionError(undefined);
        Promise.allSettled([
            fetchStorage(sessionId, { signal: controller.signal }),
            fetchRetention(sessionId, { signal: controller.signal }),
        ]).then((results) => {
            if (cancelled)
                return;
            const s = results[0];
            const r = results[1];
            if (s !== undefined && s.status === 'fulfilled')
                setStorage(s.value);
            else if (!controller.signal.aborted)
                setStorageError(dashboardErrorCode(s?.status === 'rejected' ? s.reason : undefined));
            if (r !== undefined && r.status === 'fulfilled')
                setRetention(r.value);
            else if (!controller.signal.aborted)
                setRetentionError(dashboardErrorCode(r?.status === 'rejected' ? r.reason : undefined));
            setLoading(false);
        });
        return () => { cancelled = true; controller.abort(); };
    }, [sessionId, refreshKey, reload]);
    useEffect(() => {
        if (retention !== undefined && !daysTouched) {
            const days = retention.retentionDays ?? retention.selection.retentionDays;
            setDaysInput(days === null || days === undefined ? '' : String(days));
        }
    }, [retention, daysTouched]);
    const refreshAll = () => { setReload((x) => x + 1); onChanged(); };
    /** Validate the edited window once so save, preview and confirmed purge all name the same days. */
    const validatedRetentionDays = () => {
        const raw = daysInput.trim();
        const days = Number(raw);
        if (!/^[0-9]+$/.test(raw) || !Number.isInteger(days) || days < 1 || days > 3650) {
            setFeedback({ kind: 'error', text: t('dash.lifecycle.retentionInvalid') });
            return undefined;
        }
        return days;
    };
    const saveRetention = async () => {
        const days = validatedRetentionDays();
        if (days === undefined)
            return;
        setBusy('save');
        setFeedback(undefined);
        try {
            await runLifecycleAction(sessionId, 'set_retention', { retentionDays: days });
            setDaysTouched(false);
            setFeedback({ kind: 'success', text: t('dash.lifecycle.retentionSaved') });
            refreshAll();
        }
        catch (error) {
            setFeedback({ kind: 'error', text: t(dashboardErrorKey(dashboardErrorCode(error))) });
        }
        finally {
            setBusy(undefined);
        }
    };
    const dryRun = async () => {
        const days = validatedRetentionDays();
        if (days === undefined)
            return;
        setBusy('dry');
        setFeedback(undefined);
        try {
            const result = await runLifecycleAction(sessionId, 'run_retention', { dryRun: true, retentionDays: days });
            if (result.selection !== undefined)
                setRetention((prev) => prev === undefined ? prev : { ...prev, selection: result.selection });
            const count = result.selection?.candidates.length ?? 0;
            const bytes = result.selection?.totalBytes ?? 0;
            setFeedback({ kind: 'info', text: t('dash.lifecycle.retentionDryRunResult', { count: formatNumber(count, locale), bytes: formatBytes(bytes, locale) }) });
        }
        catch (error) {
            setFeedback({ kind: 'error', text: t(dashboardErrorKey(dashboardErrorCode(error))) });
        }
        finally {
            setBusy(undefined);
        }
    };
    const applyRetention = async () => {
        const days = validatedRetentionDays();
        if (days === undefined)
            return;
        setBusy('apply');
        setFeedback(undefined);
        try {
            // The backend requires the window to match at confirmation time; send it explicitly.
            const result = await runLifecycleAction(sessionId, 'run_retention', { dryRun: false, confirm: true, retentionDays: days });
            const purged = result.purged ?? 0;
            const failed = result.failed ?? 0;
            const text = t('dash.lifecycle.retentionResult', { count: formatNumber(purged, locale), bytes: formatBytes(result.bytesFreed ?? 0, locale) }) + (failed > 0 ? ' · ' + t('dash.error.partial_failure') : '');
            setFeedback({ kind: failed > 0 ? 'info' : 'success', text });
            setConfirmApply(false);
            refreshAll();
        }
        catch (error) {
            setFeedback({ kind: 'error', text: t(dashboardErrorKey(dashboardErrorCode(error))) });
        }
        finally {
            setBusy(undefined);
        }
    };
    const totals = storage?.totals;
    const selection = retention?.selection;
    const candidates = selection?.candidates ?? [];
    const retentionConfigured = retention?.policy?.['configured'] === true || selection?.configured === true;
    const retentionDays = retention?.retentionDays ?? retention?.selection?.retentionDays ?? null;
    const skipped = selection?.skipped ?? { pinned: [], active: [], notExpired: [] };
    const candidateBytes = selection?.totalBytes ?? candidates.reduce((sum, c) => sum + c.bytes, 0);
    return (_jsx("div", { className: css.dialogScrim, role: "presentation", onMouseDown: (e) => { if (e.target === e.currentTarget)
            onClose(); }, children: _jsxs("div", { className: css.dialog + ' ' + css.dialogWide, role: "dialog", "aria-modal": "true", "aria-labelledby": "at-storage-title", "data-dialog": "storage", children: [_jsxs("div", { className: css.dialogHead, children: [_jsx("h2", { id: "at-storage-title", className: css.dialogTitle, children: t('dash.lifecycle.storage') }), _jsx("button", { type: "button", className: css.closeButton, onClick: onClose, "aria-label": t('dash.close'), children: "\u2715" })] }), _jsxs("div", { className: css.dialogBody, children: [loading && storage === undefined && retention === undefined && _jsxs("p", { className: css.muted, role: "status", children: [_jsx(Spinner, {}), " ", t('dash.lifecycle.storageLoading')] }), storageError !== undefined && storage === undefined && (_jsxs("div", { className: css.banner + ' ' + css.bannerDanger, role: "alert", children: [_jsx("span", { children: t('dash.lifecycle.storageUnavailable', { error: t(dashboardErrorKey(storageError)) }) }), _jsx("button", { type: "button", className: css.button, onClick: () => setReload((x) => x + 1), children: t('dash.retry') })] })), storage !== undefined && totals !== undefined && (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.storageSection, children: [_jsxs("div", { className: css.storageTotals, children: [_jsxs("div", { className: css.countCell, children: [_jsx("div", { className: css.countValue, children: formatBytes(totals.bytes, locale) }), _jsx("div", { className: css.countLabel, children: t('dash.lifecycle.storageTotal') })] }), _jsxs("div", { className: css.countCell, children: [_jsx("div", { className: css.countValue, children: formatNumber(totals.liveTeams, locale) }), _jsx("div", { className: css.countLabel, children: t('dash.lifecycle.live') })] }), _jsxs("div", { className: css.countCell, children: [_jsx("div", { className: css.countValue, children: formatNumber(totals.archivedTeams, locale) }), _jsx("div", { className: css.countLabel, children: t('dash.lifecycle.archived') })] }), _jsxs("div", { className: css.countCell, children: [_jsx("div", { className: css.countValue, children: formatNumber(totals.trashTeams, locale) }), _jsx("div", { className: css.countLabel, children: t('dash.lifecycle.trashCount') })] }), _jsxs("div", { className: css.countCell, children: [_jsx("div", { className: css.countValue, children: formatNumber(totals.pinnedTeams, locale) }), _jsx("div", { className: css.countLabel, children: t('dash.lifecycle.pinnedCount') })] }), _jsxs("div", { className: css.countCell, children: [_jsx("div", { className: css.countValue, children: formatNumber(totals.teams, locale) }), _jsx("div", { className: css.countLabel, children: t('dash.lifecycle.teamsTotal') })] }), _jsxs("div", { className: css.countCell, children: [_jsx("div", { className: css.countValue, children: formatNumber(totals.orphans, locale) }), _jsx("div", { className: css.countLabel, children: t('dash.lifecycle.orphans') })] }), _jsxs("div", { className: css.countCell, children: [_jsx("div", { className: css.countValue, children: formatBytes(totals.metadataBytes ?? 0, locale) }), _jsx("div", { className: css.countLabel, children: t('dash.lifecycle.metadata') })] })] }), storage.workspace !== undefined && _jsx("p", { className: css.sectionSub, children: _jsx("span", { className: css.mono, children: storage.workspace }) })] }), _jsxs("div", { className: css.storageSection, children: [_jsxs("h3", { className: css.sectionTitle, children: [t('dash.lifecycle.storageTeams'), " \u00B7 ", storage.teams.length] }), storage.teams.length === 0 ? _jsx("p", { className: css.muted, children: t('dash.lifecycle.storageEmpty') }) : (_jsx("div", { className: css.tableWrap, children: _jsxs("table", { className: css.table, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { children: t('dash.lifecycle.colTeam') }), _jsx("th", { className: css.num, children: t('dash.lifecycle.colSize') }), _jsx("th", { className: css.num, children: t('dash.lifecycle.colFiles') }), _jsx("th", {})] }) }), _jsx("tbody", { children: storage.teams.map((row) => {
                                                            const key = row.teamId + '|' + row.state;
                                                            const localRow = teams.find((x) => x.teamId === row.teamId);
                                                            return (_jsxs("tr", { children: [_jsxs("td", { children: [_jsxs("div", { className: css.listTitleLine, children: [_jsx("span", { className: css.listTitle, children: row.name }), _jsx("span", { className: css.pill, "data-tone": lifecycleTone(row.state), children: t(lifecycleLabelKey(row.state)) }), row.pinned === true && _jsx("span", { className: css.pill, children: t('dash.pinned') })] }), row.purgeAfterAt !== undefined && _jsx("div", { className: css.listMeta, children: _jsx("span", { children: t('dash.lifecycle.purgeAfter', { time: formatDateTime(row.purgeAfterAt, locale) ?? row.purgeAfterAt }) }) })] }), _jsxs("td", { className: css.num, children: [formatBytes(row.bytes, locale), row.directories !== undefined && _jsxs("div", { className: css.muted, children: [formatNumber(row.directories, locale), " ", t('dash.lifecycle.colFolders')] })] }), _jsx("td", { className: css.num, children: formatNumber(row.files, locale) }), _jsx("td", { children: _jsxs("div", { className: css.inlineActions, children: [row.state === 'trash' && _jsx("button", { type: "button", className: css.buttonDanger + ' ' + css.button, onClick: () => onPurge(row.teamId, row.name), children: t('dash.lifecycle.purge') }), (row.state === 'live' || row.state === 'archived') && localRow !== undefined && onOpenTeam !== undefined && (_jsx("button", { type: "button", className: css.button, onClick: () => { onOpenTeam(row.teamId); onClose(); }, children: t('dash.openTeam') }))] }) })] }, key));
                                                        }) })] }) }))] }), (storage.orphans.length > 0 || (storage.shared ?? []).length > 0) && (_jsxs("div", { className: css.storageSection, children: [storage.orphans.length > 0 && (_jsxs(_Fragment, { children: [_jsxs("h3", { className: css.sectionTitle, children: [t('dash.lifecycle.orphans'), " \u00B7 ", storage.orphans.length] }), _jsx("ul", { className: css.list, children: storage.orphans.map((o) => (_jsxs("li", { className: css.listItem, children: [_jsxs("div", { className: css.listMain, children: [_jsxs("div", { className: css.listTitleLine, children: [_jsx("span", { className: css.mono, children: o.relativePath }), _jsx("span", { className: css.pill, "data-orphan-kind": o.kind, children: orphanKindText(o.kind, t) })] }), o.reason !== undefined && _jsx("p", { className: css.excerpt, children: o.reason })] }), _jsx("span", { className: css.muted, children: formatBytes(o.bytes ?? 0, locale) })] }, o.kind + '|' + o.relativePath))) })] })), (storage.shared ?? []).length > 0 && (_jsxs(_Fragment, { children: [_jsxs("h3", { className: css.sectionTitle, children: [t('dash.lifecycle.shared'), " \u00B7 ", (storage.shared ?? []).length] }), _jsx("ul", { className: css.list, children: (storage.shared ?? []).map((s) => (_jsxs("li", { className: css.listItem, children: [_jsx("span", { className: css.mono, children: s.name }), _jsx("span", { className: css.muted, children: formatBytes(s.bytes, locale) })] }, s.name))) })] }))] }))] })), _jsxs("div", { className: css.storageSection, children: [_jsx("h3", { className: css.sectionTitle, children: t('dash.lifecycle.retentionTitle') }), retentionError !== undefined && retention === undefined && (_jsxs("div", { className: css.banner + ' ' + css.bannerDanger, role: "alert", children: [_jsx("span", { children: t('dash.lifecycle.retentionUnavailable', { error: t(dashboardErrorKey(retentionError)) }) }), _jsx("button", { type: "button", className: css.button, onClick: () => setReload((x) => x + 1), children: t('dash.retry') })] })), retention !== undefined && (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.retentionInfo, children: [_jsx("span", { children: retentionConfigured && retentionDays !== null ? t('dash.lifecycle.retentionDays', { days: formatNumber(retentionDays, locale) }) : t('dash.lifecycle.retentionNotConfigured') }), selection?.cutoff !== undefined && selection.cutoff !== null && _jsx("span", { children: t('dash.lifecycle.retentionCutoff', { time: formatDateTime(selection.cutoff, locale) ?? String(selection.cutoff) }) })] }), _jsxs("div", { className: css.retentionForm, children: [_jsxs("label", { className: css.field, children: [_jsx("span", { className: css.fieldLabel, children: t('dash.lifecycle.retentionInput') }), _jsx("input", { className: css.input, type: "number", min: 1, max: 3650, step: 1, inputMode: "numeric", value: daysInput, onChange: (e) => { setDaysInput(e.target.value); setDaysTouched(true); }, "aria-label": t('dash.lifecycle.retentionInput') })] }), _jsx("button", { type: "button", className: css.buttonPrimary + ' ' + css.button, disabled: busy !== undefined, onClick: () => { void saveRetention(); }, children: busy === 'save' ? t('dash.lifecycle.mutating') : t('dash.lifecycle.retentionSave') }), _jsx("button", { type: "button", className: css.button, disabled: busy !== undefined, onClick: () => { void dryRun(); }, children: busy === 'dry' ? t('dash.lifecycle.mutating') : t('dash.lifecycle.retentionDryRun') }), _jsx("button", { type: "button", className: css.buttonDanger + ' ' + css.button, disabled: busy !== undefined || candidates.length === 0, onClick: () => setConfirmApply(true), children: t('dash.lifecycle.retentionConfirm') })] }), feedback !== undefined && (_jsx("p", { className: feedback.kind === 'error' ? css.errorText : feedback.kind === 'success' ? css.successText : css.sectionSub, role: feedback.kind === 'error' ? 'alert' : 'status', children: feedback.text })), confirmApply && (_jsx("div", { className: css.banner + ' ' + css.bannerWarn, role: "alertdialog", "aria-label": t('dash.lifecycle.retentionConfirmTitle'), children: _jsxs("div", { className: css.stack, children: [_jsx("strong", { children: t('dash.lifecycle.retentionConfirmTitle') }), _jsx("span", { children: t('dash.lifecycle.retentionConfirmNote', { count: formatNumber(candidates.length, locale), bytes: formatBytes(candidateBytes, locale) }) }), _jsxs("div", { className: css.inlineActions, children: [_jsx("button", { type: "button", className: css.buttonDanger + ' ' + css.button, disabled: busy !== undefined, onClick: () => { void applyRetention(); }, children: busy === 'apply' ? t('dash.lifecycle.mutating') : t('dash.confirm') }), _jsx("button", { type: "button", className: css.button, disabled: busy !== undefined, onClick: () => setConfirmApply(false), children: t('dash.cancel') })] })] }) })), _jsx("h4", { className: css.sectionTitle, children: t('dash.lifecycle.retentionCandidates', { count: formatNumber(candidates.length, locale) }) }), candidates.length === 0 ? _jsx("p", { className: css.muted, children: t('dash.lifecycle.retentionNone') }) : (_jsx("ul", { className: css.list, children: candidates.map((c) => (_jsx("li", { className: css.listItem, children: _jsxs("div", { className: css.listMain, children: [_jsxs("div", { className: css.listTitleLine, children: [_jsx("span", { className: css.listTitle, children: c.name }), _jsx("span", { className: css.pill, "data-tone": "danger", children: t('dash.lifecycle.state.trash') })] }), _jsxs("div", { className: css.listMeta, children: [_jsx("span", { children: t('dash.lifecycle.retentionDays', { days: formatNumber(c.ageDays ?? 0, locale) }) }), _jsx("span", { children: formatBytes(c.bytes, locale) })] })] }) }, c.teamId))) })), _jsxs("div", { className: css.listMeta, children: [_jsx("span", { children: t('dash.lifecycle.retentionSkipPinned', { count: skipped.pinned.length }) }), _jsx("span", { children: t('dash.lifecycle.retentionSkipActive', { count: skipped.active.length }) }), _jsx("span", { children: t('dash.lifecycle.retentionSkipFresh', { count: skipped.notExpired.length }) })] })] }))] })] }), _jsx("div", { className: css.dialogFoot, children: _jsx("button", { type: "button", className: css.button, onClick: onClose, children: t('dash.close') }) })] }) }));
}
