import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** Activity and navigation for the native Harness session panel. */
import { useSyncExternalStore } from 'react';
import { getActivitySnapshotsSnapshot, subscribeActivitySnapshots } from "./activity-monitor.js";
import { isTeamPaused, isTeamRunning } from "./team-running.js";
import theme from './ThemeTokens.module.css';
import css from './TeamSessionPanel.module.css';
export function TeamActivityIcon() {
    return (_jsxs("svg", { width: "14", height: "14", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.5", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true, children: [_jsx("circle", { cx: "8", cy: "4", r: "2.1" }), _jsx("circle", { cx: "3.5", cy: "11.5", r: "1.8" }), _jsx("circle", { cx: "12.5", cy: "11.5", r: "1.8" }), _jsx("path", { d: "M6.8 5.8 4.4 9.9M9.2 5.8l2.4 4.1M5.3 11.5h5.4" })] }));
}
/** Compact session panel section. */
export function SessionPanelTeamSection({ sessionId, dismissOverlay, openWorkspace, t, }) {
    const snapshots = useSyncExternalStore(subscribeActivitySnapshots, getActivitySnapshotsSnapshot, getActivitySnapshotsSnapshot);
    const teams = snapshots.teams.filter((candidate) => candidate.captainSessionId === sessionId);
    if (teams.length === 0)
        return null;
    return (_jsx("div", { className: theme.porcelainScope, "data-agent-teams-session-panel": true, children: teams.map((team) => {
            const done = team.tasks.filter((task) => task.status === 'completed').length;
            const tone = team.phase === 'staged'
                ? 'staged'
                : team.halted === true
                    ? 'halted'
                    : isTeamPaused(team)
                        ? 'paused'
                        : 'running';
            return (_jsxs("button", { type: "button", className: css.panelRow, "data-session-panel-row": true, onClick: () => {
                    dismissOverlay?.();
                    openWorkspace();
                }, children: [_jsxs("span", { "data-row-part": "content", children: [_jsx("strong", { children: team.name }), ' · ', done, "/", team.tasks.length] }), _jsx("span", { "data-row-part": "trailing", className: css.status, "data-tone": tone, children: tone === 'staged'
                            ? t('dock.staged')
                            : tone === 'paused'
                                ? t('dock.paused')
                                : tone === 'halted'
                                    ? t('dock.halted')
                                    : t('dock.running') })] }, team.teamId));
        }) }));
}
/** Read-only trailing readout for the Session Panel section title. */
export function SessionPanelTeamActions({ sessionId }) {
    const snapshots = useSyncExternalStore(subscribeActivitySnapshots, getActivitySnapshotsSnapshot, getActivitySnapshotsSnapshot);
    const team = snapshots.teams.find((candidate) => candidate.captainSessionId === sessionId);
    if (team === undefined)
        return null;
    const done = team.tasks.filter((task) => task.status === 'completed').length;
    return _jsxs("span", { children: [done, "/", team.tasks.length] });
}
/** Report teams once. The host already tracks each member as a subagent. */
export function createTeamSessionActivitySource(title) {
    return {
        id: 'agent-teams',
        title,
        uncounted: true,
        observe(sessionId) {
            let cachedTeams;
            let cachedResult = [];
            const compute = () => {
                const current = getActivitySnapshotsSnapshot().teams;
                if (current === cachedTeams)
                    return cachedResult;
                cachedTeams = current;
                cachedResult = current
                    .filter((team) => team.captainSessionId === sessionId)
                    .map((team) => ({
                    id: team.teamId,
                    text: team.name,
                    status: isTeamRunning(team) ? 'running' : 'inactive',
                }));
                return cachedResult;
            };
            return {
                subscribe: subscribeActivitySnapshots,
                getSnapshot: compute,
            };
        },
    };
}
