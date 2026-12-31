import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Accessible companion to the dependency diagram: the longest remaining chain,
 * root causes for every blocked task, and the same facts as a semantic table.
 * Pure derived state; never mutates tasks or claims that a blocked task can run.
 */
import { useId, useMemo } from 'react';
import { analyzeTaskGraph } from "./team-graph.js";
import theme from './ThemeTokens.module.css';
import css from './TaskGraph.module.css';
function stateLabel(t, state) {
    switch (state) {
        case 'open': return t('graph.state.open');
        case 'blocked': return t('graph.state.blocked');
        case 'claimed': return t('graph.state.claimed');
        case 'running': return t('graph.state.running');
        case 'completed': return t('graph.state.completed');
        case 'failed': return t('graph.state.failed');
        case 'cancelled': return t('graph.state.cancelled');
        default: return state + ' · ' + t('graph.state.unknown');
    }
}
function isTerminal(state) {
    return state === 'completed' || state === 'failed' || state === 'cancelled';
}
/** Human-friendly reading order for task ids (t6 before t10); the analysis itself stays locale-independent. */
function compareDisplayIds(a, b) {
    return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);
}
export function TaskGraphInsights({ tasks, t }) {
    const headingId = useId();
    const analysis = useMemo(() => analyzeTaskGraph(tasks), [tasks]);
    if (tasks.length === 0)
        return null;
    const orderedNodes = [...analysis.nodes].sort((a, b) => compareDisplayIds(a.id, b.id));
    const remaining = orderedNodes.filter((node) => !isTerminal(node.state)).length;
    const blocked = orderedNodes.filter((node) => !isTerminal(node.state) && node.blockers.length > 0);
    const pathNodes = analysis.criticalPath.map((id) => analysis.byId[id]).filter((node) => node !== undefined);
    const subjectOf = (id) => analysis.byId[id]?.subject ?? id;
    return (_jsxs("section", { className: css.graphCard + ' ' + theme.porcelainScope, "aria-labelledby": headingId, "data-task-graph": true, children: [_jsxs("header", { className: css.graphHead, children: [_jsxs("div", { className: css.graphTitleGroup, children: [_jsx("p", { className: css.graphEyebrow, children: t('graph.eyebrow') }), _jsx("h3", { id: headingId, className: css.graphTitle, children: t('graph.title') }), _jsx("p", { className: css.graphHint, children: t('graph.hint') })] }), _jsxs("div", { className: css.graphBadges, children: [_jsx("span", { className: css.graphBadge, children: t('graph.badge.remaining', { count: remaining }) }), _jsx("span", { className: css.graphBadgeAccent, children: t('graph.badge.critical', { count: analysis.criticalPath.length }) }), _jsx("span", { className: blocked.length > 0 ? css.graphBadgeWarn : css.graphBadge, children: t('graph.badge.blocked', { count: blocked.length }) })] })] }), analysis.cycleIds.length > 0 ? (_jsxs("p", { className: css.graphWarning, role: "status", "data-graph-cycle-warning": true, children: [_jsx("strong", { children: "!" }), _jsx("span", { children: t('graph.cycle.warning', { tasks: analysis.cycleIds.map(subjectOf).join(' · ') }) })] })) : null, analysis.missingDependencies.length > 0 ? (_jsxs("p", { className: css.graphWarning, role: "status", "data-graph-missing-warning": true, children: [_jsx("strong", { children: "!" }), _jsx("span", { children: t('graph.missing.warning', { tasks: analysis.missingDependencies.join(' · ') }) })] })) : null, _jsxs("div", { className: css.graphColumns, children: [_jsxs("div", { className: css.graphBlock, children: [_jsx("h4", { className: css.graphSubtitle, children: t('graph.critical.title') }), pathNodes.length > 0 ? (_jsx("ol", { className: css.graphPath, "data-graph-critical-path": true, "data-critical-length": pathNodes.length, children: pathNodes.map((node) => (_jsxs("li", { className: css.graphStep, "data-graph-critical-step": node.id, "data-critical-order": node.criticalOrder ?? '', children: [_jsx("strong", { children: node.subject }), _jsx("code", { children: node.id })] }, node.id))) })) : _jsx("p", { className: css.graphEmpty, "data-graph-critical-empty": true, children: t('graph.critical.empty') })] }), _jsxs("div", { className: css.graphBlock, children: [_jsx("h4", { className: css.graphSubtitle, children: t('graph.root.title') }), blocked.length > 0 ? (_jsx("ul", { className: css.graphRootList, "data-graph-root-list": true, children: blocked.map((node) => (_jsxs("li", { className: css.graphRootItem, "data-graph-root-for": node.id, children: [_jsx("strong", { children: node.subject }), _jsx("span", { children: t('graph.root.waits_on', { tasks: node.rootBlockers.map(subjectOf).join(' · ') }) })] }, node.id))) })) : _jsx("p", { className: css.graphEmpty, "data-graph-root-empty": true, children: t('graph.root.empty') })] })] }), _jsx("p", { className: css.graphScrollHint, children: t('graph.table.hint') }), _jsx("div", { className: css.graphTableWrap, role: "region", "aria-label": t('graph.table.aria'), tabIndex: 0, "data-graph-table-scroll": true, children: _jsxs("table", { className: css.graphTable, children: [_jsx("caption", { className: css.graphCaption, children: t('graph.table.caption', { count: analysis.nodes.length }) }), _jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { scope: "col", children: t('graph.col.task') }), _jsx("th", { scope: "col", children: t('graph.col.state') }), _jsx("th", { scope: "col", children: t('graph.col.assignee') }), _jsx("th", { scope: "col", children: t('graph.col.blockers') }), _jsx("th", { scope: "col", children: t('graph.col.root') }), _jsx("th", { scope: "col", children: t('graph.col.unblocks') }), _jsx("th", { scope: "col", children: t('graph.col.critical') })] }) }), _jsx("tbody", { children: orderedNodes.map((node) => (_jsxs("tr", { "data-graph-row": node.id, "data-graph-state": node.state, "data-graph-in-cycle": node.inCycle ? 'true' : 'false', "data-graph-on-critical": node.onCriticalPath ? 'true' : 'false', children: [_jsxs("th", { scope: "row", className: css.graphTaskCell, children: [_jsx("strong", { children: node.subject }), _jsx("code", { children: node.id }), node.inCycle ? _jsx("span", { className: css.graphFlagWarn, children: t('graph.in_cycle') }) : null] }), _jsx("td", { children: _jsx("span", { className: css.graphState, "data-state": node.state, children: stateLabel(t, node.state) }) }), _jsx("td", { className: css.graphAssignee, children: node.assignee ?? _jsx("span", { className: css.graphMuted, children: t('graph.assignee.unassigned') }) }), _jsx("td", { children: node.blockers.length > 0 ? node.blockers.map(subjectOf).join(' · ') : _jsx("span", { className: css.graphMuted, children: t('graph.none') }) }), _jsx("td", { children: node.rootBlockers.length > 0 ? node.rootBlockers.map(subjectOf).join(' · ') : _jsx("span", { className: css.graphMuted, children: t('graph.none') }) }), _jsx("td", { children: node.unblocks.length > 0 ? node.unblocks.map(subjectOf).join(' · ') : _jsx("span", { className: css.graphMuted, children: t('graph.none') }) }), _jsx("td", { children: node.onCriticalPath && node.criticalOrder !== null ? _jsx("span", { className: css.graphCriticalMark, children: t('graph.critical.position', { order: node.criticalOrder + 1 }) }) : _jsx("span", { className: css.graphMuted, children: t('graph.none') }) })] }, node.id))) })] }) })] }));
}
