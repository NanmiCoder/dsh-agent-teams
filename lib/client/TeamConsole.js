import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/** Global interactive AgentTeams console registered as a main panel. */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { subscribeActivityRefresh } from "./activity-monitor.js";
import { currentSessionId } from "./session-navigation.js";
import { TeamSection } from "./ActivityPanel.js";
import { TeamDashboard } from "./TeamDashboard.js";
import { TeamList, WorkspaceFilter, consoleWorkspaceLabel } from "./TeamList.js";
import { IconPanelLeftOutline16, IconTemplatesOutline16, IconWarningOutline16 } from "./icons.js";
import { LEAD_ART } from "./artwork.js";
import { startConsolePolling } from "./team-console-state.js";
import { fillAgentTeamsComposer, scheduleComposerFill } from "./composer-draft.js";
import { TeamTemplateDialog } from "./TeamTemplatePicker.js";
import theme from './ThemeTokens.module.css';
import css from './TeamConsole.module.css';
/** Main-panel key used by the workspace and member return action. */
export const CONSOLE_PANEL_ID = 'agent-teams-console';
const NO_LOCALE_SUBSCRIBE = () => () => undefined;
const DEFAULT_LOCALE = () => 'en';
const NO_SESSIONS_SUBSCRIBE = () => () => undefined;
const EMPTY_SESSION_SNAPSHOT = { byId: {} };
const EMPTY_SESSIONS_GET = () => EMPTY_SESSION_SNAPSHOT;
function ConsoleEmpty({ mark, title, body, action }) {
    return (_jsxs("section", { className: css.empty, "data-console-empty": true, children: [_jsx("span", { className: css.emptyMark, "aria-hidden": true, children: mark }), _jsx("h2", { children: title }), _jsx("p", { children: body }), action !== undefined && _jsx("button", { type: "button", onClick: action.run, children: action.label })] }));
}
function ConsoleLoading({ t }) {
    return (_jsxs("div", { className: css.skeleton, role: "status", "aria-label": t('console.loading'), children: [_jsx("i", {}), _jsx("i", {}), _jsx("i", {})] }));
}
/**
 * The console view. Polling is owned by this mounted panel only: it starts
 * while the main key is selected and the document is visible, and every
 * controller is stopped on cleanup, panel switch, or unmount.
 */
export function TeamConsole({ state, openMember, openMemberInSidebar, modelDirectories, remote, navigation, showConversation, usePanelInfo, t, sessionsList, readLocale, subscribeLocale }) {
    const active = usePanelInfo((info) => info.activePanelId === CONSOLE_PANEL_ID);
    const snapshot = useSyncExternalStore(state.subscribe, state.getSnapshot, state.getSnapshot);
    const locale = useSyncExternalStore(subscribeLocale ?? NO_LOCALE_SUBSCRIBE, readLocale ?? DEFAULT_LOCALE, readLocale ?? DEFAULT_LOCALE);
    const sessionsSnapshot = useSyncExternalStore(sessionsList?.subscribe ?? NO_SESSIONS_SUBSCRIBE, sessionsList?.getSnapshot ?? EMPTY_SESSIONS_GET, sessionsList?.getSnapshot ?? EMPTY_SESSIONS_GET);
    const activeSessionId = currentSessionId(sessionsSnapshot);
    const [retry, setRetry] = useState(0);
    const [templateOpen, setTemplateOpen] = useState(false);
    const controllerRef = useRef(null);
    const pendingDraftFillRef = useRef(null);
    const [pageVisible, setPageVisible] = useState(() => (typeof document === 'undefined' || document.visibilityState !== 'hidden'));
    useEffect(() => () => { pendingDraftFillRef.current?.(); pendingDraftFillRef.current = null; }, []);
    useEffect(() => {
        if (typeof document === 'undefined')
            return;
        const onChange = () => { setPageVisible(document.visibilityState !== 'hidden'); };
        document.addEventListener('visibilitychange', onChange);
        return () => { document.removeEventListener('visibilitychange', onChange); };
    }, []);
    useEffect(() => {
        if (!active || !pageVisible)
            return;
        state.begin();
        const controller = startConsolePolling({
            onStatus: (status) => { state.status(status); },
            publish: (update) => { state.apply(update); },
            getRows: state.getRows,
        });
        controllerRef.current = controller;
        const stopRefresh = subscribeActivityRefresh(() => { void controller.requestNow(); });
        return () => {
            stopRefresh();
            if (controllerRef.current === controller)
                controllerRef.current = null;
            controller.stop();
        };
    }, [active, pageVisible, retry, state]);
    // Selecting the console is itself a completed return; do not keep a stale
    // "back" button on an unrelated member transcript later.
    useEffect(() => {
        if (active)
            navigation.clear();
    }, [active, navigation]);
    const counts = new Map();
    for (const row of snapshot.rows) {
        counts.set(row.team.workspace, (counts.get(row.team.workspace) ?? 0) + 1);
    }
    const visibleRows = snapshot.workspaceFilter === null
        ? snapshot.rows
        : snapshot.rows.filter((row) => row.team.workspace === snapshot.workspaceFilter);
    const selected = visibleRows.find((row) => row.key === snapshot.selectedKey);
    const statusLabel = snapshot.status === 'loading'
        ? t('console.loading')
        : snapshot.status === 'error'
            ? t('console.offline')
            : t('console.live');
    // The template only fills the editable composer. It never sends the draft,
    // approves a staged plan, or calls a backend tool.
    const handleTemplateInsert = (text) => {
        // Replaces only after the real composer is verified; never submits the draft.
        if (fillAgentTeamsComposer(text)) {
            showConversation?.();
            return Promise.resolve(true);
        }
        if (showConversation === undefined || !showConversation())
            return Promise.resolve(false);
        pendingDraftFillRef.current?.();
        // The composer and its official host writer may mount on a later frame.
        // The dialog stays open and pending until verification succeeds or times out.
        return new Promise((resolve) => {
            let settled = false;
            const answer = (filled) => { if (!settled) {
                settled = true;
                resolve(filled);
            } };
            const cancel = scheduleComposerFill(text, undefined, { onResult: (filled) => { pendingDraftFillRef.current = null; answer(filled); } });
            pendingDraftFillRef.current = () => { cancel(); answer(false); };
        });
    };
    return (_jsxs("div", { className: `${css.root} ${theme.porcelainScope}`, "data-agent-teams-console": true, "data-console-status": snapshot.status, "data-console-active": active || undefined, children: [_jsxs("header", { className: css.head, children: [_jsxs("div", { className: css.heading, children: [_jsx("img", { src: LEAD_ART, width: "40", height: "40", alt: "", "aria-hidden": true }), _jsxs("div", { children: [_jsx("span", { className: css.eyebrow, children: t('console.eyebrow') }), _jsx("h1", { children: t('console.title') }), _jsx("p", { children: t('console.subtitle') })] })] }), _jsxs("div", { className: css.headActions, children: [_jsxs("button", { type: "button", className: css.templateButton, "data-console-template-open": true, onClick: () => { setTemplateOpen(true); }, children: [_jsx(IconTemplatesOutline16, {}), t('template.cta')] }), _jsxs("span", { className: css.connection, "data-status": snapshot.status, children: [_jsx("i", { "aria-hidden": true }), statusLabel] })] })] }), snapshot.status === 'error' && (_jsxs("div", { className: css.error, role: "alert", "data-console-error": true, children: [_jsx(IconWarningOutline16, {}), _jsx("span", { children: t('console.error') }), _jsx("button", { type: "button", onClick: () => { setRetry((value) => value + 1); }, children: t('console.retry') })] })), _jsxs("div", { className: css.body, children: [_jsxs("aside", { className: css.rail, children: [_jsx(WorkspaceFilter, { workspaces: snapshot.workspaces, counts: counts, total: snapshot.rows.length, value: snapshot.workspaceFilter, onChange: (workspace) => { state.setWorkspaceFilter(workspace); }, t: t }), visibleRows.length > 0 && (_jsx(TeamList, { rows: visibleRows, selectedKey: snapshot.selectedKey, onSelect: (key) => { state.selectTeam(key); }, t: t }))] }), _jsxs("main", { className: css.detail, children: [snapshot.rows.length === 0 && snapshot.status === 'loading' && _jsx(ConsoleLoading, { t: t }), snapshot.rows.length === 0 && snapshot.status === 'error' && (_jsx(ConsoleEmpty, { mark: "!", title: t('console.errorTitle'), body: t('console.errorBody'), action: { label: t('console.retry'), run: () => { setRetry((value) => value + 1); } } })), snapshot.rows.length === 0 && snapshot.status === 'ready' && (_jsx(ConsoleEmpty, { mark: "\u21B3", title: t('console.emptyTitle'), body: t('console.emptyBody'), action: { label: t('template.cta'), run: () => { setTemplateOpen(true); } } })), snapshot.rows.length > 0 && visibleRows.length === 0 && (_jsx(ConsoleEmpty, { mark: "\u2315", title: t('console.emptyWorkspaceTitle'), body: t('console.emptyWorkspaceBody'), action: { label: t('console.showAll'), run: () => { state.setWorkspaceFilter(null); } } })), selected !== undefined && (() => {
                                let stagedDirectory;
                                if (!selected.historic && selected.team.phase === 'staged' && modelDirectories !== undefined) {
                                    try {
                                        stagedDirectory = modelDirectories.directoryFor(selected.team.captainSessionId);
                                    }
                                    catch {
                                        stagedDirectory = undefined;
                                    }
                                }
                                const refreshConsole = () => { void controllerRef.current?.requestNow(); };
                                return (_jsxs("section", { className: css.detailSection, "data-console-detail": true, children: [_jsxs("header", { className: css.detailHead, children: [_jsx("span", { children: consoleWorkspaceLabel(selected.team.workspace, t) }), _jsx("span", { children: selected.historic ? t('console.readOnly') : t('console.interactive') })] }), _jsx(TeamDashboard, { team: selected.team, rowKey: selected.key, rows: visibleRows, historic: selected.historic, readOnly: selected.historic, workspaceSessionId: selected.team.captainSessionId, searchSessionId: activeSessionId ?? selected.team.captainSessionId, t: t, locale: locale, onSelectRow: (row) => { state.selectTeam(row.key); }, onRefresh: refreshConsole, onOpenMember: (memberSessionId) => { openMember(selected.team.captainSessionId, memberSessionId, selected.key); }, advanced: (_jsx(TeamSection, { team: selected.team, workspace: true, historic: selected.historic, readOnly: selected.historic, modelDirectory: stagedDirectory, remote: remote, onRefresh: refreshConsole, onContinuePlanning: refreshConsole, onDiscarded: refreshConsole, onOpenSidePane: openMemberInSidebar, onNavigate: (parentId, childId) => { openMember(parentId, childId, selected.key); }, t: t })) }, selected.key)] }));
                            })()] })] }), _jsx(TeamTemplateDialog, { open: templateOpen, onClose: () => { setTemplateOpen(false); }, onInsert: handleTemplateInsert, t: t })] }));
}
/** Execute a return-to-console action: switch panel, restore team selection, and clear memory. */
export function restoreConsoleTarget(target, deps) {
    if (!deps.openConsole(target.panelId))
        return false;
    if (target.teamKey !== '') {
        const snapshot = deps.state.getSnapshot();
        const targetRow = snapshot.rows.find((row) => row.key === target.teamKey);
        if (targetRow !== undefined
            && snapshot.workspaceFilter !== null
            && snapshot.workspaceFilter !== targetRow.team.workspace) {
            deps.state.setWorkspaceFilter(null);
        }
        deps.state.selectTeam(target.teamKey);
    }
    deps.clear();
    return true;
}
/** Header action shown only on the member transcript opened from the console. */
export function ConsoleReturnButton({ sessionId, navigation, state, openConsole, t }) {
    const target = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot, navigation.getSnapshot);
    if (target === undefined || target.memberSessionId !== sessionId)
        return null;
    return (_jsxs("button", { type: "button", className: `${css.returnButton} ${theme.porcelainScope}`, "data-console-return": true, title: t('console.returnHint'), onClick: () => {
            restoreConsoleTarget(target, { state, openConsole, clear: navigation.clear });
        }, children: [_jsx(IconPanelLeftOutline16, {}), t('console.return')] }));
}
