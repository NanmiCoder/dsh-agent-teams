import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * Native DSH 0.2.2+ & 0.2.3-alpha.4 extension surfaces:
 * - Above-composer quick control dock (`conversation.input.dock`)
 * - Composer left AgentTeams launcher with dismissible cost notice (`conversation.input.left`)
 * - Session Panel section + Session Island activity source (`ui-session-panel`, 0.2.3-alpha.4)
 * - Sidebar console active-count badge (`sidebar.panellist.trailing`, 0.2.3+)
 * - Sidebar captain session row badge + hover summary (`sidebar.session.row.*`, 0.2.2+)
 * @module dsh-agent-teams/client/dock-and-entry
 */
import { useRef, useState, useSyncExternalStore } from 'react';
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { getActivityLiveCoverage, getActivitySnapshotsSnapshot, subscribeActivitySnapshots, } from "./activity-monitor.js";
import { OPEN_PANEL_EVENT } from "./AgentTeamsCard.js";
import { RuntimeControls } from "./RuntimeControls.js";
import { effectiveControlStatus, isTeamPaused, isTeamRunning } from "./team-running.js";
import theme from './ThemeTokens.module.css';
import css from './TeamDockAndEntry.module.css';
export const COST_NOTICE_STORAGE_KEY = 'dsh-agent-teams:cost-notice-v1';
function isCostNoticeDismissed() {
    try {
        return typeof localStorage !== 'undefined' && localStorage.getItem(COST_NOTICE_STORAGE_KEY) === 'dismissed';
    }
    catch {
        return false;
    }
}
function dismissCostNotice() {
    try {
        if (typeof localStorage !== 'undefined')
            localStorage.setItem(COST_NOTICE_STORAGE_KEY, 'dismissed');
    }
    catch { /* ignore restricted origins */ }
}
function openTeamSurface(team) {
    if (typeof window === 'undefined')
        return;
    window.dispatchEvent(new CustomEvent(OPEN_PANEL_EVENT, {
        detail: {
            teamId: team.teamId,
            teamName: team.name,
            captainSessionId: team.captainSessionId,
            members: [],
        },
    }));
}
/** Compact above-composer control dock for active/paused/partial running teams. */
export function TeamInputDock({ sessionId, remote, t, }) {
    const snapshots = useSyncExternalStore(subscribeActivitySnapshots, getActivitySnapshotsSnapshot, getActivitySnapshotsSnapshot);
    const team = snapshots.teams.find((candidate) => candidate.captainSessionId === sessionId);
    if (team === undefined || team.phase !== 'running' || team.halted === true)
        return null;
    const status = effectiveControlStatus(team);
    const allTasksTerminal = team.tasks.length > 0 && team.tasks.every((task) => (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled'));
    if (allTasksTerminal && status === 'running')
        return null;
    const completed = team.tasks.filter((task) => task.status === 'completed').length;
    const total = team.tasks.length;
    const tone = status === 'paused' || status === 'pausing'
        ? 'paused'
        : status === 'partial'
            ? 'partial'
            : 'running';
    const pillKey = tone === 'paused'
        ? 'dock.paused'
        : tone === 'partial'
            ? 'dock.partial'
            : 'dock.running';
    return (_jsx("div", { className: `${css.dock} ${theme.porcelainScope}`, "data-agent-teams-input-dock": true, "data-team-id": team.teamId, "data-tone": tone, children: _jsxs("div", { className: css.dockHead, children: [_jsxs("div", { className: css.dockInfo, children: [_jsx("span", { className: css.dockTitle, title: team.name, children: team.name }), _jsx("span", { className: css.dockPill, "data-tone": tone, children: t(pillKey) }), _jsxs("span", { className: css.dockMeta, children: [completed, "/", total] })] }), _jsxs("div", { className: css.dockControls, children: [_jsx(RuntimeControls, { team: team, remote: remote, compact: true, t: t }), _jsx("button", { type: "button", className: css.dockBtn, onClick: () => { openTeamSurface(team); }, children: t('dock.openPanel') })] })] }) }));
}
/** Insert `/agent-teams ` into the active DSH composer input cleanly. */
function insertAgentTeamsTrigger(composerCard) {
    if (typeof document === 'undefined')
        return;
    const scope = composerCard ?? document;
    const editor = scope.querySelector('textarea, [contenteditable="true"][role="textbox"]')
        ?? document.querySelector('[data-composer-card] textarea, [data-composer-card] [contenteditable="true"][role="textbox"]');
    if (editor === null)
        return;
    editor.focus();
    if (editor instanceof HTMLTextAreaElement) {
        if (!editor.value.trimStart().startsWith('/agent-teams')) {
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
            const nextValue = `/agent-teams ${editor.value}`;
            if (setter)
                setter.call(editor, nextValue);
            else
                editor.value = nextValue;
            editor.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return;
    }
    const existing = editor.textContent ?? '';
    if (!existing.trimStart().startsWith('/agent-teams')) {
        const selection = typeof window !== 'undefined' ? window.getSelection() : null;
        if (selection !== null && typeof document.createRange === 'function') {
            const range = document.createRange();
            range.selectNodeContents(editor);
            range.collapse(true);
            selection.removeAllRanges();
            selection.addRange(range);
        }
        document.execCommand?.('insertText', false, '/agent-teams ');
    }
}
/** Composer toolbar button with first-time cost notice modal. */
export function AgentTeamsComposerToggle({ t }) {
    const [costOpen, setCostOpen] = useState(false);
    const [dontRemind, setDontRemind] = useState(false);
    const composerCardRef = useRef(null);
    const handleClick = (card) => {
        composerCardRef.current = card;
        if (isCostNoticeDismissed()) {
            insertAgentTeamsTrigger(card);
            return;
        }
        setDontRemind(false);
        setCostOpen(true);
    };
    const handleConfirm = () => {
        if (dontRemind)
            dismissCostNotice();
        setCostOpen(false);
        insertAgentTeamsTrigger(composerCardRef.current);
    };
    return (_jsxs(_Fragment, { children: [_jsxs("button", { type: "button", className: css.toggleBtn, "data-agent-teams-composer-toggle": true, title: t('entry.toggleTitle'), onClick: (event) => { handleClick(event.currentTarget.closest('[data-composer-card]')); }, children: [_jsx(TeamActivityIcon, {}), _jsx("span", { children: t('entry.toggleLabel') })] }), _jsx(Modal, { open: costOpen, onClose: () => { setCostOpen(false); }, title: t('entry.costTitle'), closeLabel: t('entry.costCancel'), description: t('entry.costBody'), className: theme.porcelainScope, footer: (_jsxs("span", { className: `${css.costActions} ${theme.porcelainScope}`, children: [_jsx("button", { type: "button", className: css.dockBtn, onClick: () => { setCostOpen(false); }, children: t('entry.costCancel') }), _jsx("button", { type: "button", className: `${css.dockBtn} ${css.dockBtnPrimary}`, "data-agent-teams-cost-confirm": true, onClick: handleConfirm, children: t('entry.costConfirm') })] })), children: _jsxs("label", { className: `${css.costCheck} ${theme.porcelainScope}`, children: [_jsx("input", { type: "checkbox", checked: dontRemind, onChange: (event) => { setDontRemind(event.target.checked); } }), _jsx("span", { children: t('entry.costDontRemind') })] }) })] }));
}
/** 16px vector icon for Session Island (`conversation.session.panel.activity.icon`) & composer toggle. */
export function TeamActivityIcon() {
    return (_jsxs("svg", { width: "14", height: "14", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.5", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true, children: [_jsx("circle", { cx: "8", cy: "4", r: "2.1" }), _jsx("circle", { cx: "3.5", cy: "11.5", r: "1.8" }), _jsx("circle", { cx: "12.5", cy: "11.5", r: "1.8" }), _jsx("path", { d: "M6.8 5.8 4.4 9.9M9.2 5.8l2.4 4.1M5.3 11.5h5.4" })] }));
}
/** Compact Session Panel section (DSH 0.2.3-alpha.4 `conversation.session.panel.section`). */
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
                }, children: [_jsxs("span", { "data-row-part": "content", children: [_jsx("strong", { children: team.name }), ' · ', done, "/", team.tasks.length] }), _jsx("span", { "data-row-part": "trailing", className: css.dockPill, "data-tone": tone, children: tone === 'staged'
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
/**
 * Create an official DSH 0.2.3-alpha.4 `SessionActivitySource` reporting
 * active teams (not individual members, avoiding double-counting with `ui-subagent`).
 */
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
/**
 * Merge live teams from the active conversation monitor and the console store
 * for sidebar badges/hovers.
 *
 * The active conversation monitor (`activitySnap`) always takes precedence over
 * potentially frozen console snapshots when `TeamConsole` is unmounted:
 * - Any team present in `activitySnap.teams` overrides a stale console row.
 * - Any captain session scope freshly polled by `activitySnap` (or globally
 *   polled) suppresses stale console rows that disappeared (e.g. archived).
 * - Any team known to be in `activitySnap.archivedTeams` is never shown live.
 */
export function mergeSidebarTeams(activitySnap, consoleLive, coverage) {
    const merged = [];
    const seen = new Set();
    const archivedKeys = new Set(activitySnap.archivedTeams.map((team) => `${team.captainSessionId}:${team.teamId}`));
    for (const team of activitySnap.teams) {
        const key = `${team.captainSessionId}:${team.teamId}`;
        if (seen.has(key))
            continue;
        seen.add(key);
        merged.push(team);
    }
    for (const team of consoleLive) {
        const key = `${team.captainSessionId}:${team.teamId}`;
        if (seen.has(key) || archivedKeys.has(key))
            continue;
        if (coverage?.global === true || coverage?.scopes.has(team.captainSessionId) === true)
            continue;
        seen.add(key);
        merged.push(team);
    }
    return merged;
}
/** Live active-team count badge for `sidebar.panellist.trailing` (DSH 0.2.3+). */
export function ConsoleNavBadge({ state }) {
    const consoleSnap = useSyncExternalStore(state.subscribe, state.getSnapshot, state.getSnapshot);
    const activitySnap = useSyncExternalStore(subscribeActivitySnapshots, getActivitySnapshotsSnapshot, getActivitySnapshotsSnapshot);
    const teams = mergeSidebarTeams(activitySnap, consoleSnap.live, getActivityLiveCoverage());
    let count = 0;
    for (const team of teams) {
        if (isTeamRunning(team) || team.phase === 'staged')
            count += 1;
    }
    if (count === 0)
        return null;
    return _jsx("span", { className: css.navBadge, "data-console-nav-badge": true, children: count });
}
/** Subtle non-interactive badge on captain session rows (`sidebar.session.row.trailing`, 0.2.2+). */
export function SessionRowTeamBadge({ sessionId, consoleState, t, }) {
    const consoleSnap = useSyncExternalStore(consoleState.subscribe, consoleState.getSnapshot, consoleState.getSnapshot);
    const activitySnap = useSyncExternalStore(subscribeActivitySnapshots, getActivitySnapshotsSnapshot, getActivitySnapshotsSnapshot);
    const team = mergeSidebarTeams(activitySnap, consoleSnap.live, getActivityLiveCoverage())
        .find((item) => item.captainSessionId === sessionId);
    if (team === undefined)
        return null;
    const completed = team.tasks.filter((task) => task.status === 'completed').length;
    return (_jsx("span", { className: css.rowBadge, "data-session-row-team-badge": true, title: t('sidebar.teamBadgeTitle', { name: team.name, completed, total: team.tasks.length }), children: _jsx(TeamActivityIcon, {}) }));
}
/** Hover card detail for captain session rows (`sidebar.session.row.hover`, 0.2.2+). */
export function SessionRowTeamHover({ sessionId, consoleState, t, }) {
    const consoleSnap = useSyncExternalStore(consoleState.subscribe, consoleState.getSnapshot, consoleState.getSnapshot);
    const activitySnap = useSyncExternalStore(subscribeActivitySnapshots, getActivitySnapshotsSnapshot, getActivitySnapshotsSnapshot);
    const team = mergeSidebarTeams(activitySnap, consoleSnap.live, getActivityLiveCoverage())
        .find((item) => item.captainSessionId === sessionId);
    if (team === undefined)
        return null;
    const completed = team.tasks.filter((task) => task.status === 'completed').length;
    return (_jsx("div", { className: css.hoverCard, "data-session-row-team-hover": true, children: t('sidebar.teamBadgeTitle', { name: team.name, completed, total: team.tasks.length }) }));
}
