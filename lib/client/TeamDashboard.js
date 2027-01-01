import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Overview-first team dashboard: lifecycle actions, grouped notifications, native opt-in, command palette and shortcuts. */
import { useEffect, useRef, useState } from 'react';
import css from './TeamDashboard.module.css';
import { dashboardErrorCode, fetchHandoff, fetchLifecycleTeam, fetchReport, purgeRefusalCode, runLifecycleAction, searchTeams, } from "./dashboard-api.js";
import { DENSITY_STORAGE_KEY, NOTIFICATION_STORAGE_KEY, dashboardErrorKey, emptyNotificationState, formatBytes, formatDateTime, formatNumber, formatRelative, groupNotifications, markNotificationsRead, memberTokenTotals, notificationBody, parseNotificationState, phaseLabelKey, purgeRefusalKey, reconcileNotifications, searchTypeLabelKey, taskCounts, teamPhase, unreadNotifications, } from "./dashboard-model.js";
import { nativeNotifier, nativeStatusLabelKey, pushNativeNotifications } from "./dashboard-native.js";
import { CostPanel, HandoffBrief, lifecycleTone, LogsPanel, MembersPanel, ReviewPanel, StorageDialog, TasksPanel, } from "./DashboardPanels.js";
import { SharedWorkspacePanel } from "./V05WorkspacePanel.js";
import { ReplayPanel } from "./V05ReplayPanel.js";
import { ReportsPanel } from "./V05ReportsPanel.js";
import { SupervisionPanel } from "./SupervisionPanel.js";
import { SafetyCenter } from "./SafetyCenter.js";
function lifecycleStateKey(state) {
    if (state === 'archived')
        return 'dash.lifecycle.state.archived';
    if (state === 'trash')
        return 'dash.lifecycle.state.trash';
    if (state === 'purging')
        return 'dash.lifecycle.state.purging';
    return 'dash.lifecycle.state.live';
}
const TABS = ['overview', 'members', 'tasks', 'review', 'cost', 'logs', 'supervise', 'workspace', 'replay', 'reports', 'safety'];
const TAB_KEYS = ['dash.tab.overview', 'dash.tab.members', 'dash.tab.tasks', 'dash.tab.review', 'dash.tab.cost', 'dash.tab.logs', 'dash.tab.supervise', 'dash.tab.workspace', 'dash.tab.replay', 'dash.tab.reports', 'dash.tab.safety'];
function readStorage(key) {
    try {
        return typeof localStorage === 'undefined' ? undefined : localStorage.getItem(key) ?? undefined;
    }
    catch {
        return undefined;
    }
}
function writeStorage(key, value) {
    try {
        if (typeof localStorage !== 'undefined')
            localStorage.setItem(key, value);
    }
    catch { /* storage is optional */ }
}
function persistNotifications(state) {
    try {
        if (typeof localStorage !== 'undefined')
            localStorage.setItem(NOTIFICATION_STORAGE_KEY, JSON.stringify(state));
    }
    catch { /* best effort */ }
}
function LifecycleDialog({ kind, currentName, t, busy, errorCode, onCancel, onConfirm }) {
    const [name, setName] = useState(currentName);
    const [reason, setReason] = useState('');
    const [localError, setLocalError] = useState(undefined);
    const inputRef = useRef(null);
    useEffect(() => { if (kind === 'rename')
        inputRef.current?.focus(); }, [kind]);
    const submit = () => {
        if (kind === 'rename') {
            const trimmed = name.trim();
            if (trimmed === '') {
                setLocalError('dash.lifecycle.renameEmpty');
                return;
            }
            if (trimmed === currentName) {
                setLocalError('dash.lifecycle.renameSame');
                return;
            }
            setLocalError(undefined);
            onConfirm({ name: trimmed });
            return;
        }
        if (kind === 'trash') {
            const trimmed = reason.trim();
            onConfirm(trimmed === '' ? {} : { reason: trimmed });
            return;
        }
        onConfirm({});
    };
    const titleKey = kind === 'rename' ? 'dash.lifecycle.renameTitle' : kind === 'archive' ? 'dash.lifecycle.archiveTitle' : kind === 'trash' ? 'dash.lifecycle.trashTitle' : 'dash.lifecycle.restore';
    const noteKey = kind === 'archive' ? 'dash.lifecycle.archiveNote' : kind === 'trash' ? 'dash.lifecycle.trashNote' : kind === 'restore' ? 'dash.lifecycle.restoreNote' : undefined;
    return (_jsx("div", { className: css.dialogScrim, role: "presentation", onMouseDown: (e) => { if (e.target === e.currentTarget && !busy)
            onCancel(); }, children: _jsxs("div", { className: css.dialog + ' ' + css.dialogNarrow, role: "dialog", "aria-modal": "true", "aria-labelledby": "at-action-title", "data-dialog": kind, children: [_jsxs("div", { className: css.dialogHead, children: [_jsx("h2", { id: "at-action-title", className: css.dialogTitle, children: t(titleKey) }), _jsx("button", { type: "button", className: css.closeButton, onClick: onCancel, "aria-label": t('dash.close'), disabled: busy, children: "\u2715" })] }), _jsxs("form", { className: css.dialogBody, onSubmit: (e) => { e.preventDefault(); submit(); }, children: [kind === 'rename' ? (_jsxs("label", { className: css.field, children: [_jsx("span", { className: css.fieldLabel, children: t('dash.lifecycle.renameLabel') }), _jsx("input", { ref: inputRef, className: css.input, value: name, onChange: (e) => { setName(e.target.value); setLocalError(undefined); }, "aria-label": t('dash.lifecycle.renameLabel') }), _jsx("span", { className: css.sectionSub, children: t('dash.lifecycle.renameHint') })] })) : noteKey !== undefined ? _jsx("p", { className: css.note, children: t(noteKey) }) : null, kind === 'trash' && (_jsxs("label", { className: css.field, children: [_jsx("span", { className: css.fieldLabel, children: t('dash.lifecycle.trashReason') }), _jsx("textarea", { className: css.textarea, rows: 2, value: reason, onChange: (e) => setReason(e.target.value), "aria-label": t('dash.lifecycle.trashReason') })] })), localError !== undefined && _jsx("p", { className: css.errorText, role: "alert", children: t(localError) }), errorCode !== undefined && _jsx("p", { className: css.errorText, role: "alert", children: t('dash.lifecycle.mutationFailed', { error: t(dashboardErrorKey(errorCode)) }) }), _jsxs("div", { className: css.dialogFoot, children: [_jsx("button", { type: "button", className: css.button, onClick: onCancel, disabled: busy, children: t('dash.cancel') }), _jsx("button", { type: "submit", className: (kind === 'trash' ? css.buttonDanger : css.buttonPrimary) + ' ' + css.button, disabled: busy, children: busy ? t('dash.lifecycle.mutating') : kind === 'rename' ? t('dash.lifecycle.rename') : kind === 'restore' ? t('dash.lifecycle.restore') : t('dash.confirm') })] })] })] }) }));
}
function PurgeDialog({ sessionId, target, t, locale, onClose, onPurged }) {
    const [preview, setPreview] = useState(undefined);
    const [loading, setLoading] = useState(true);
    const [errorCode, setErrorCode] = useState(undefined);
    const [acknowledged, setAcknowledged] = useState(false);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState(undefined);
    const [reload, setReload] = useState(0);
    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setErrorCode(undefined);
        setPreview(undefined);
        setAcknowledged(false);
        runLifecycleAction(sessionId, 'purge_preview', { teamId: target.teamId }).then((res) => {
            if (cancelled)
                return;
            setPreview(res);
            setLoading(false);
        }).catch((error) => {
            if (cancelled)
                return;
            setErrorCode(dashboardErrorCode(error));
            setLoading(false);
        });
        return () => { cancelled = true; };
    }, [sessionId, target.teamId, reload]);
    const confirm = async () => {
        if (!acknowledged) {
            setNotice('dash.lifecycle.purgeConfirmRequired');
            return;
        }
        const token = preview?.token;
        if (token === undefined) {
            setNotice('dash.lifecycle.purgeExpired');
            return;
        }
        setBusy(true);
        setNotice(undefined);
        setErrorCode(undefined);
        try {
            const result = await runLifecycleAction(sessionId, 'purge_confirm', { teamId: target.teamId, token, confirm: true });
            onPurged(result);
        }
        catch (error) {
            const code = dashboardErrorCode(error);
            if (code === 'preview_expired' || code === 'stale_preview' || code === 'preview_required' || code === 'invalid_confirmation') {
                setNotice(code === 'stale_preview' ? 'dash.lifecycle.stale' : 'dash.lifecycle.purgeExpired');
                setReload((x) => x + 1);
            }
            else {
                setErrorCode(code);
            }
        }
        finally {
            setBusy(false);
        }
    };
    const refusal = preview !== undefined && preview.eligible !== true ? preview.refusal : undefined;
    const refusalCode = purgeRefusalCode(preview ?? {}) ?? refusal?.code ?? 'unknown';
    const counts = preview?.counts;
    const paths = preview?.paths ?? [];
    const expiresAt = preview?.expiresAt;
    return (_jsx("div", { className: css.dialogScrim, role: "presentation", onMouseDown: (e) => { if (e.target === e.currentTarget && !busy)
            onClose(); }, children: _jsxs("div", { className: css.dialog + ' ' + css.dialogWide, role: "dialog", "aria-modal": "true", "aria-labelledby": "at-purge-title", "data-dialog": "purge", children: [_jsxs("div", { className: css.dialogHead, children: [_jsxs("h2", { id: "at-purge-title", className: css.dialogTitle, children: [t('dash.lifecycle.purgeTitle'), " \u00B7 ", target.teamName] }), _jsx("button", { type: "button", className: css.closeButton, onClick: onClose, "aria-label": t('dash.close'), disabled: busy, children: "\u2715" })] }), _jsxs("div", { className: css.dialogBody, children: [loading && _jsx("p", { className: css.muted, role: "status", children: t('dash.lifecycle.purgePreviewing') }), errorCode !== undefined && (_jsxs("div", { className: css.banner + ' ' + css.bannerDanger, role: "alert", children: [_jsx("span", { children: t('dash.lifecycle.purgeFailed', { error: t(dashboardErrorKey(errorCode)) }) }), _jsx("button", { type: "button", className: css.button, onClick: () => setReload((x) => x + 1), children: t('dash.retry') })] })), preview !== undefined && preview.eligible !== true && (_jsx("div", { className: css.banner + ' ' + css.bannerWarn, role: "alert", children: t('dash.lifecycle.purgeIneligible', { reason: t(purgeRefusalKey(refusalCode), { code: refusalCode }) }) })), preview !== undefined && preview.eligible === true && counts !== undefined && (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.resultBox + ' ' + css.resultBoxWarn, children: [_jsxs("div", { className: css.listTitleLine, children: [_jsx("strong", { children: t('dash.lifecycle.purgeCounts', { files: formatNumber(counts.files, locale), directories: formatNumber(counts.directories, locale), bytes: formatBytes(counts.bytes, locale) }) }), _jsx("span", { className: css.dangerNote, children: t('dash.lifecycle.purgeEffectsNote') })] }), _jsx("p", { className: css.muted, children: t('dash.lifecycle.purgeContents', { tasks: formatNumber(counts.tasks, locale), members: formatNumber(counts.members, locale), inbox: formatNumber(counts.inboxFiles, locale) }) })] }), expiresAt !== undefined && _jsx("p", { className: css.muted, children: t('dash.lifecycle.purgeExpires', { time: formatDateTime(expiresAt, locale) ?? t('dash.lifecycle.timeUnknown') }) }), _jsxs("h3", { className: css.sectionTitle, children: [t('dash.lifecycle.purgePaths'), " \u00B7 ", formatNumber(preview.pathsTotalEntries ?? paths.length, locale)] }), _jsx("ul", { className: css.pathList, children: paths.slice(0, 60).map((p) => (_jsxs("li", { className: css.pathRow, children: [_jsx("span", { className: css.mono, children: p.relativePath }), _jsxs("span", { className: css.muted, children: [p.kind, " \u00B7 ", formatBytes(p.bytes ?? 0, locale)] })] }, p.path))) }), (preview.pathsTruncated === true || (preview.pathsTotalEntries ?? 0) > paths.length) && (_jsx("p", { className: css.muted, children: t('dash.lifecycle.purgePathsMore', { count: formatNumber(Math.max(0, (preview.pathsTotalEntries ?? paths.length) - Math.min(60, paths.length)), locale) }) })), _jsxs("label", { className: css.checkbox, children: [_jsx("input", { className: css.checkboxInput, type: "checkbox", checked: acknowledged, onChange: (e) => { setAcknowledged(e.target.checked); setNotice(undefined); }, disabled: busy }), _jsx("span", { children: t('dash.lifecycle.purgeConfirmLabel') })] }), notice !== undefined && _jsx("p", { className: css.errorText, role: "alert", children: t(notice) })] }))] }), _jsxs("div", { className: css.dialogFoot, children: [_jsx("button", { type: "button", className: css.button, onClick: onClose, disabled: busy, children: t('dash.cancel') }), preview !== undefined && preview.eligible === true && (_jsx("button", { type: "button", className: css.buttonDanger + ' ' + css.button, onClick: () => { void confirm(); }, disabled: busy || !acknowledged || loading, children: busy ? t('dash.lifecycle.mutating') : t('dash.lifecycle.purgeConfirmButton') })), errorCode !== undefined && preview === undefined && (_jsx("button", { type: "button", className: css.button, onClick: () => setReload((x) => x + 1), children: t('dash.retry') }))] })] }) }));
}
/* --------------------------------------------------------------- Dashboard */
export function TeamDashboard({ team, rowKey, rows, historic, readOnly, workspaceSessionId, searchSessionId, t, locale, onSelectRow, onRefresh, onOpenMember, advanced }) {
    const [tab, setTab] = useState('overview');
    const [density, setDensity] = useState('compact');
    const [reloadKey, setReloadKey] = useState(0);
    const [storageRefresh, setStorageRefresh] = useState(0);
    const [lifecycle, setLifecycle] = useState(undefined);
    const [lifecycleLoading, setLifecycleLoading] = useState(false);
    const [lifecycleError, setLifecycleError] = useState(undefined);
    const [handoff, setHandoff] = useState(undefined);
    const [handoffLoading, setHandoffLoading] = useState(false);
    const [handoffError, setHandoffError] = useState(undefined);
    const [report, setReport] = useState(undefined);
    const [reportLoading, setReportLoading] = useState(false);
    const [reportError, setReportError] = useState(undefined);
    const [notice, setNotice] = useState(undefined);
    const [busyAction, setBusyAction] = useState(undefined);
    const [actionError, setActionError] = useState(undefined);
    const [actionDialog, setActionDialog] = useState(undefined);
    const [notifOpen, setNotifOpen] = useState(false);
    const [storageOpen, setStorageOpen] = useState(false);
    const [paletteOpen, setPaletteOpen] = useState(false);
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    const [purgeTarget, setPurgeTarget] = useState(undefined);
    const [nativeStatus, setNativeStatus] = useState('off');
    const [hydrated, setHydrated] = useState(false);
    const [ledger, setLedger] = useState(null);
    const [query, setQuery] = useState('');
    const [results, setResults] = useState([]);
    const [searching, setSearching] = useState(false);
    const [searchError, setSearchError] = useState(undefined);
    const [activeIndex, setActiveIndex] = useState(0);
    const [nowMs, setNowMs] = useState(() => Date.now());
    const paletteInputRef = useRef(null);
    const tabRefs = useRef([]);
    const teamId = team.teamId;
    const searchSession = searchSessionId ?? workspaceSessionId ?? team.captainSessionId ?? '';
    /* Hydrate preferences and the persisted notification ledger after mount (SSR-safe). */
    useEffect(() => {
        const storedDensity = readStorage(DENSITY_STORAGE_KEY);
        if (storedDensity === 'comfortable' || storedDensity === 'compact')
            setDensity(storedDensity);
        const parsed = parseNotificationState(readStorage(NOTIFICATION_STORAGE_KEY));
        setLedger(parsed ?? null);
        setHydrated(true);
        const timer = setInterval(() => setNowMs(Date.now()), 30000);
        return () => clearInterval(timer);
    }, []);
    useEffect(() => {
        const notifier = nativeNotifier();
        setNativeStatus(notifier.status());
        return notifier.subscribe(() => setNativeStatus(notifier.status()));
    }, []);
    /* Reset team-scoped data when switching teams. */
    useEffect(() => {
        setLifecycle(undefined);
        setLifecycleError(undefined);
        setHandoff(undefined);
        setHandoffError(undefined);
        setReport(undefined);
        setReportError(undefined);
        setActionError(undefined);
        setNotice(undefined);
        setActionDialog(undefined);
        setSearchError(undefined);
        setResults([]);
    }, [teamId, rowKey]);
    /* Lifecycle state for the selected team. */
    useEffect(() => {
        if (workspaceSessionId === undefined || workspaceSessionId === '') {
            setLifecycle(undefined);
            setLifecycleError(undefined);
            return;
        }
        let cancelled = false;
        const controller = new AbortController();
        setLifecycleLoading(true);
        fetchLifecycleTeam(workspaceSessionId, teamId, { signal: controller.signal }).then((res) => {
            if (cancelled)
                return;
            setLifecycle(res.team);
            setLifecycleError(undefined);
        }).catch((error) => {
            if (cancelled || controller.signal.aborted)
                return;
            setLifecycle(undefined);
            setLifecycleError(dashboardErrorCode(error));
        }).finally(() => { if (!cancelled)
            setLifecycleLoading(false); });
        return () => { cancelled = true; controller.abort(); };
    }, [workspaceSessionId, teamId, reloadKey]);
    /* Shared handoff/brief for overview and Review & Integration. */
    useEffect(() => {
        if (workspaceSessionId === undefined || workspaceSessionId === '') {
            setHandoff(undefined);
            return;
        }
        let cancelled = false;
        const controller = new AbortController();
        setHandoffLoading(true);
        fetchHandoff(workspaceSessionId, teamId, { signal: controller.signal }).then((res) => {
            if (cancelled)
                return;
            setHandoff(res);
            setHandoffError(undefined);
        }).catch((error) => {
            if (cancelled || controller.signal.aborted)
                return;
            setHandoffError(dashboardErrorCode(error));
        }).finally(() => { if (!cancelled)
            setHandoffLoading(false); });
        return () => { cancelled = true; controller.abort(); };
    }, [workspaceSessionId, teamId, reloadKey]);
    /* Recorded run report, loaded only when the Cost tab is opened. */
    useEffect(() => {
        if (tab !== 'cost' || workspaceSessionId === undefined || workspaceSessionId === '')
            return;
        let cancelled = false;
        const controller = new AbortController();
        setReportLoading(true);
        fetchReport(workspaceSessionId, teamId, { signal: controller.signal }).then((res) => {
            if (cancelled)
                return;
            setReport(res);
            setReportError(undefined);
        }).catch((error) => {
            if (cancelled || controller.signal.aborted)
                return;
            setReport(undefined);
            setReportError(dashboardErrorCode(error));
        }).finally(() => { if (!cancelled)
            setReportLoading(false); });
        return () => { cancelled = true; controller.abort(); };
    }, [tab, workspaceSessionId, teamId, reloadKey]);
    /* Reconcile derived alerts and completion digests against the persisted ledger. */
    const lifecycleByKey = lifecycle !== undefined && lifecycle.teamId === teamId ? { [rowKey]: lifecycle.state } : {};
    const reconciled = hydrated ? reconcileNotifications(ledger ?? undefined, rows, lifecycleByKey, nowMs) : undefined;
    const notifications = reconciled?.notifications ?? [];
    const unread = unreadNotifications(ledger ?? emptyNotificationState(), notifications);
    const unreadIds = new Set(unread.map((n) => n.id));
    useEffect(() => {
        if (!hydrated)
            return;
        const result = reconcileNotifications(ledger ?? undefined, rows, lifecycleByKey, Date.now());
        setLedger(result.state);
        persistNotifications(result.state);
        if (result.fresh.length > 0) {
            try {
                pushNativeNotifications(nativeNotifier(), result.fresh, (key, params) => t(key, params));
            }
            catch { /* native delivery is optional */ }
        }
        // Intentionally keyed on rows/lifecycle/hydration; ledger is the previous snapshot consumed here, not a loop trigger.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [hydrated, rows, lifecycleByKey[teamId] ?? '', rowKey]);
    /* Global keyboard shortcuts. */
    const closeTopLayer = () => {
        if (paletteOpen) {
            setPaletteOpen(false);
            return true;
        }
        if (actionDialog !== undefined) {
            if (busyAction === undefined)
                setActionDialog(undefined);
            return true;
        }
        if (purgeTarget !== undefined) {
            if (busyAction === undefined)
                setPurgeTarget(undefined);
            return true;
        }
        if (shortcutsOpen) {
            setShortcutsOpen(false);
            return true;
        }
        if (storageOpen) {
            setStorageOpen(false);
            return true;
        }
        if (notifOpen) {
            setNotifOpen(false);
            return true;
        }
        return false;
    };
    const shortcutState = useRef({ closeTopLayer, density });
    shortcutState.current = { closeTopLayer, density };
    useEffect(() => {
        const handler = (event) => {
            const target = event.target;
            const editing = target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable === true);
            if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
                event.preventDefault();
                setPaletteOpen((v) => !v);
                return;
            }
            if (event.key === 'Escape') {
                if (shortcutState.current.closeTopLayer())
                    event.preventDefault();
                return;
            }
            if (!event.altKey || event.ctrlKey || event.metaKey || editing)
                return;
            const key = event.key.toLowerCase();
            if ((key >= '1' && key <= '9') || key === '0') {
                const next = TABS[key === '0' ? 9 : Number(key) - 1];
                if (next !== undefined) {
                    event.preventDefault();
                    setTab(next);
                }
                return;
            }
            if (key === 'd') {
                event.preventDefault();
                setDensity((prev) => { const next = prev === 'compact' ? 'comfortable' : 'compact'; writeStorage(DENSITY_STORAGE_KEY, next); return next; });
            }
            else if (key === 'n') {
                event.preventDefault();
                setNotifOpen((v) => !v);
            }
            else if (key === 'a') {
                event.preventDefault();
                setTab('safety');
            }
            else if (key === 's') {
                event.preventDefault();
                setStorageOpen(true);
            }
        };
        window.addEventListener('keydown', handler);
        return () => window.removeEventListener('keydown', handler);
    }, []);
    const toggleDensity = () => { setDensity((prev) => { const next = prev === 'compact' ? 'comfortable' : 'compact'; writeStorage(DENSITY_STORAGE_KEY, next); return next; }); };
    const refreshAll = () => { setReloadKey((x) => x + 1); onRefresh(); };
    /* Palette lifecycle: reset state when opening and focus the search input. */
    useEffect(() => {
        if (paletteOpen) {
            setQuery('');
            setResults([]);
            setSearchError(undefined);
            setActiveIndex(0);
            const timer = setTimeout(() => paletteInputRef.current?.focus(), 0);
            return () => clearTimeout(timer);
        }
        return undefined;
    }, [paletteOpen]);
    useEffect(() => { setActiveIndex(0); }, [query]);
    /* Global backend search (debounced, abortable). */
    useEffect(() => {
        if (!paletteOpen)
            return undefined;
        const q = query.trim();
        if (q === '' || searchSession === '') {
            setResults([]);
            setSearching(false);
            setSearchError(undefined);
            return undefined;
        }
        const controller = new AbortController();
        setSearching(true);
        setSearchError(undefined);
        const timer = setTimeout(() => {
            searchTeams(searchSession, q, { limit: 20, signal: controller.signal }).then((res) => {
                if (controller.signal.aborted)
                    return;
                setResults(res.items);
                setSearching(false);
            }).catch((error) => {
                if (controller.signal.aborted)
                    return;
                setSearchError(dashboardErrorCode(error));
                setResults([]);
                setSearching(false);
            });
        }, 220);
        return () => { clearTimeout(timer); controller.abort(); };
    }, [paletteOpen, query, searchSession]);
    useEffect(() => () => undefined, []);
    const applyMutation = async (action, fields, successKey) => {
        if (workspaceSessionId === undefined || workspaceSessionId === '') {
            setActionError('workspace_not_found');
            return false;
        }
        setBusyAction(action);
        setActionError(undefined);
        setNotice(undefined);
        try {
            await runLifecycleAction(workspaceSessionId, action, { ...fields, teamId });
            setNotice({ kind: 'success', text: t(successKey) });
            setReloadKey((x) => x + 1);
            onRefresh();
            return true;
        }
        catch (error) {
            setActionError(dashboardErrorCode(error));
            return false;
        }
        finally {
            setBusyAction(undefined);
        }
    };
    const submitDialog = (fields) => {
        if (actionDialog === undefined)
            return;
        const kind = actionDialog;
        const successKey = kind === 'rename' ? 'dash.lifecycle.renamed' : kind === 'archive' ? 'dash.lifecycle.archiveDone' : kind === 'trash' ? 'dash.lifecycle.trashDone' : 'dash.lifecycle.restoreDone';
        void applyMutation(kind, fields, successKey).then((ok) => { if (ok)
            setActionDialog(undefined); });
    };
    const markRead = (ids) => {
        const next = markNotificationsRead(ledger ?? emptyNotificationState(), ids);
        setLedger(next);
        persistNotifications(next);
    };
    const openNotification = (item) => {
        markRead([item.id]);
        const row = rows.find((r) => r.key === item.rowKey);
        if (row !== undefined)
            onSelectRow(row);
        if (item.kind === 'taskFailed' || item.kind === 'reviewChanges')
            setTab('review');
        setNotifOpen(false);
    };
    const closePalette = () => setPaletteOpen(false);
    const goToSearchItem = (item) => {
        const row = rows.find((r) => r.team.teamId === item.teamId);
        if (row !== undefined)
            onSelectRow(row);
        if (item.type === 'task')
            setTab('tasks');
        else if (item.type === 'message')
            setTab('logs');
        else if (item.type === 'error')
            setTab('review');
        else
            setTab('overview');
        closePalette();
    };
    /* Command list built from current state. */
    const commands = [];
    for (const row of rows) {
        commands.push({ id: 'team:' + row.key, group: t('dash.palette.group.teams'), title: row.team.name, hint: row.team.workspace, run: () => { onSelectRow(row); closePalette(); } });
    }
    TABS.forEach((id, index) => {
        commands.push({ id: 'tab:' + id, group: t('dash.palette.group.tabs'), title: t(TAB_KEYS[index] ?? 'dash.tab.overview'), hint: 'Alt+' + (index === 9 ? '0' : index === 10 ? 'A' : index + 1), run: () => { setTab(id); closePalette(); } });
    });
    if (workspaceSessionId !== undefined && workspaceSessionId !== '') {
        if (lifecycle !== undefined) {
            commands.push({ id: 'action:rename', group: t('dash.palette.group.actions'), title: t('dash.palette.cmd.rename'), run: () => { closePalette(); setActionDialog('rename'); } });
            commands.push({ id: 'action:pin', group: t('dash.palette.group.actions'), title: t(lifecycle.pinned === true ? 'dash.palette.cmd.unpin' : 'dash.palette.cmd.pin'), run: () => { closePalette(); void applyMutation(lifecycle.pinned === true ? 'unpin' : 'pin', {}, lifecycle.pinned === true ? 'dash.lifecycle.unpinnedDone' : 'dash.lifecycle.pinnedDone'); } });
            if (lifecycle.state === 'live') {
                commands.push({ id: 'action:archive', group: t('dash.palette.group.actions'), title: t('dash.palette.cmd.archive'), run: () => { closePalette(); if (lifecycle.active !== true)
                        setActionDialog('archive'); } });
                commands.push({ id: 'action:trash', group: t('dash.palette.group.actions'), title: t('dash.palette.cmd.trash'), run: () => { closePalette(); if (lifecycle.active !== true)
                        setActionDialog('trash'); } });
            }
            else {
                commands.push({ id: 'action:restore', group: t('dash.palette.group.actions'), title: t('dash.palette.cmd.restore'), run: () => { closePalette(); setActionDialog('restore'); } });
            }
        }
        commands.push({ id: 'action:storage', group: t('dash.palette.group.actions'), title: t('dash.palette.cmd.storage'), run: () => { closePalette(); setStorageOpen(true); } });
    }
    commands.push({ id: 'action:notifications', group: t('dash.palette.group.actions'), title: t('dash.palette.cmd.notifications'), run: () => { closePalette(); setNotifOpen(true); } });
    commands.push({ id: 'view:density', group: t('dash.palette.group.view'), title: t('dash.palette.cmd.density'), hint: t(density === 'compact' ? 'dash.density.compact' : 'dash.density.comfortable'), run: () => { toggleDensity(); closePalette(); } });
    commands.push({ id: 'help:shortcuts', group: t('dash.palette.group.help'), title: t('dash.palette.cmd.shortcuts'), run: () => { closePalette(); setShortcutsOpen(true); } });
    const trimmedQuery = query.trim().toLowerCase();
    const filteredCommands = trimmedQuery === '' ? commands : commands.filter((c) => c.title.toLowerCase().includes(trimmedQuery) || (c.hint ?? '').toLowerCase().includes(trimmedQuery));
    const searchEntries = results.map((item) => ({
        id: 'search:' + item.type + ':' + item.teamId + ':' + item.id,
        group: t('dash.palette.group.search'),
        title: item.title,
        hint: t(searchTypeLabelKey(item.type)) + ' · ' + item.teamName + (item.snippet !== '' ? ' · ' + item.snippet : ''),
        run: () => goToSearchItem(item),
    }));
    const paletteEntries = [...filteredCommands, ...searchEntries];
    const activeEntry = paletteEntries[activeIndex];
    const onPaletteKeyDown = (event) => {
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            setActiveIndex((i) => paletteEntries.length === 0 ? 0 : (i + 1) % paletteEntries.length);
        }
        else if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActiveIndex((i) => paletteEntries.length === 0 ? 0 : (i - 1 + paletteEntries.length) % paletteEntries.length);
        }
        else if (event.key === 'Enter') {
            event.preventDefault();
            activeEntry?.run();
        }
    };
    const selectTab = (next, focus = false) => {
        setTab(next);
        if (focus) {
            const index = TABS.indexOf(next);
            tabRefs.current[index]?.focus();
        }
    };
    const onTabKeyDown = (event, index) => {
        let nextIndex;
        if (event.key === 'ArrowRight')
            nextIndex = (index + 1) % TABS.length;
        else if (event.key === 'ArrowLeft')
            nextIndex = (index - 1 + TABS.length) % TABS.length;
        else if (event.key === 'Home')
            nextIndex = 0;
        else if (event.key === 'End')
            nextIndex = TABS.length - 1;
        if (nextIndex === undefined)
            return;
        event.preventDefault();
        const nextTab = TABS[nextIndex];
        if (nextTab !== undefined)
            selectTab(nextTab, true);
    };
    const phase = teamPhase(team, lifecycle?.state);
    const phaseTone = phase === 'running' ? 'running' : phase === 'staged' ? 'info' : phase === 'paused' ? 'warn' : phase === 'halted' || phase === 'failed' ? 'danger' : phase === 'completed' ? 'success' : 'neutral';
    const counts = taskCounts(team.tasks);
    const done = counts.done;
    const total = counts.total;
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    const workingMembers = team.members.filter((m) => m.activity === 'working' && m.status !== 'removed').length;
    const risksCount = handoff?.risks?.length ?? 0;
    const attentionCount = notifications.filter((n) => n.group === 'attention').length;
    const groups = groupNotifications(notifications);
    const lifecycleState = lifecycle?.state;
    const pinned = lifecycle?.pinned === true;
    const activeRefusal = lifecycle?.active === true;
    const activeReasons = (lifecycle?.activeReasons ?? []).filter((reason) => typeof reason === 'string' && reason.trim() !== '');
    const canMutate = workspaceSessionId !== undefined && workspaceSessionId !== '' && lifecycle !== undefined && lifecycle.state !== 'purging';
    const overviewDigestLine = handoff !== undefined
        ? t('dash.overview.digestLine', {
            completed: formatNumber(handoff.counts?.completed ?? done, locale),
            open: formatNumber(handoff.open?.length ?? Math.max(0, total - done - counts.failed - counts.cancelled), locale),
            risks: formatNumber(risksCount, locale),
        })
        : t('dash.overview.digestLine', { completed: formatNumber(done, locale), open: formatNumber(Math.max(0, total - done - counts.failed - counts.cancelled), locale), risks: formatNumber(risksCount, locale) });
    const workspaceSharedCount = handoff === undefined ? undefined : ['notes', 'decisions', 'artifacts'].reduce((sum, key) => sum + (Number.isFinite(Number(handoff.counts?.[key])) ? Number(handoff.counts?.[key]) : 0), 0);
    const sharedSessionId = (workspaceSessionId !== undefined && workspaceSessionId !== '') ? workspaceSessionId : team.captainSessionId;
    const tabCounts = { overview: undefined, members: String(team.members.length), tasks: String(total), review: risksCount > 0 ? String(risksCount) : undefined, cost: undefined, logs: undefined, workspace: workspaceSharedCount === undefined || workspaceSharedCount === 0 ? undefined : String(workspaceSharedCount), replay: undefined, reports: undefined, supervise: undefined, safety: undefined };
    const tabAlert = { overview: false, members: false, tasks: false, review: risksCount > 0, cost: false, logs: false, workspace: false, replay: false, reports: false, supervise: false, safety: false };
    const nativeHintKey = nativeStatusLabelKey(nativeStatus);
    const nativeToggleDisabled = nativeStatus === 'unsupported' || nativeStatus === 'denied' || nativeStatus === 'requesting';
    return (_jsxs("div", { className: css.dashboard, "data-density": density, "data-team-id": teamId, "data-dashboard": "v05", children: [_jsxs("header", { className: css.hero, "data-phase": phase, children: [_jsxs("div", { className: css.heroTop, children: [_jsxs("div", { className: css.heroMain, children: [_jsxs("span", { className: css.eyebrow, children: [t('dash.eyebrow'), " \u00B7 ", team.workspace] }), _jsxs("div", { className: css.titleRow, children: [_jsx("h2", { className: css.title, children: team.name }), _jsx("span", { className: css.pill, "data-tone": phaseTone, children: t(phaseLabelKey(phase)) }), lifecycle !== undefined && lifecycle.state !== 'live' && _jsx("span", { className: css.pill, "data-tone": lifecycleTone(lifecycle.state), children: t(lifecycleStateKey(lifecycle.state)) }), pinned && _jsx("span", { className: css.pill, "data-tone": "info", children: t('dash.pinned') }), readOnly && _jsx("span", { className: css.pill, children: t('dash.readOnly') })] }), _jsxs("div", { className: css.metaRow, children: [_jsx("span", { className: css.metaItem, children: _jsx("span", { className: css.mono, children: teamId }) }), team.captainModel !== undefined && _jsxs("span", { className: css.metaItem, children: [team.captainModel.provider, "/", team.captainModel.model] }), _jsx("span", { className: css.metaItem, children: t('dash.tasksDone', { done: formatNumber(done, locale), total: formatNumber(total, locale) }) }), total > 0 && _jsxs("span", { className: css.metaItem, children: [pct, "%"] })] })] }), _jsxs("div", { className: css.heroActions, children: [_jsxs("button", { type: "button", className: css.button, "data-action": "notifications", onClick: () => setNotifOpen(true), "aria-label": t('dash.notif.open', { count: unread.length }), children: [_jsx("span", { "aria-hidden": true, children: "\uD83D\uDD14" }), " ", t('dash.notif.title'), unread.length > 0 && _jsx("span", { className: css.badge, children: unread.length })] }), _jsxs("button", { type: "button", className: css.button, "data-action": "palette", onClick: () => setPaletteOpen(true), "aria-label": t('dash.palette.open'), children: [_jsx("span", { "aria-hidden": true, children: "\u2318" }), " ", t('dash.palette.label'), " ", _jsx("kbd", { className: css.kbd, children: "Ctrl K" })] }), _jsx("button", { type: "button", className: css.button, "data-action": "storage", onClick: () => setStorageOpen(true), children: t('dash.lifecycle.storage') }), _jsxs("button", { type: "button", className: css.button, "data-action": "density", onClick: toggleDensity, "aria-pressed": density === 'comfortable', children: [t('dash.density.label'), ": ", t(density === 'compact' ? 'dash.density.compact' : 'dash.density.comfortable')] }), _jsx("button", { type: "button", className: css.button, "data-action": "refresh", onClick: refreshAll, children: t('dash.refresh') })] })] }), _jsxs("div", { className: css.kpis, children: [_jsxs("div", { className: css.kpi, children: [_jsx("span", { className: css.kpiLabel, children: t('dash.overview.progress') }), _jsxs("span", { className: css.kpiValue, children: [pct, "%"] }), _jsx("div", { className: css.progressWrap, children: _jsx("div", { className: css.progressTrack, role: "progressbar", "aria-label": t('dash.overview.progress'), "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": pct, children: _jsx("div", { className: css.progressBar, style: { width: pct + '%' } }) }) }), _jsx("span", { className: css.kpiHint, children: t('dash.tasksDone', { done: formatNumber(done, locale), total: formatNumber(total, locale) }) })] }), _jsxs("div", { className: css.kpi, children: [_jsx("span", { className: css.kpiLabel, children: t('dash.tab.members') }), _jsx("span", { className: css.kpiValue, children: formatNumber(team.members.length, locale) }), _jsxs("span", { className: css.kpiHint, children: [formatNumber(workingMembers, locale), " \u00B7 ", t('dash.working')] })] }), _jsxs("div", { className: css.kpi, children: [_jsx("span", { className: css.kpiLabel, children: t('dash.needsAttention') }), _jsx("span", { className: css.kpiValue, children: formatNumber(attentionCount, locale) }), _jsxs("span", { className: css.kpiHint, children: [t('dash.overview.risks'), " \u00B7 ", formatNumber(risksCount, locale)] })] })] })] }), (notice !== undefined || actionError !== undefined) && (_jsxs("div", { className: css.banner + ' ' + (actionError !== undefined ? css.bannerDanger : css.bannerInfo), role: actionError !== undefined ? 'alert' : 'status', "data-dashboard-banner": true, children: [_jsx("span", { children: actionError !== undefined ? t('dash.lifecycle.mutationFailed', { error: t(dashboardErrorKey(actionError)) }) : notice?.text }), _jsx("button", { type: "button", className: css.button, onClick: () => { setNotice(undefined); setActionError(undefined); }, children: t('dash.dismiss') })] })), _jsxs("div", { className: css.toolsRow, "data-lifecycle-actions": true, children: [_jsxs("div", { className: css.inlineActions, children: [lifecycleLoading && _jsxs("span", { className: css.muted, children: [_jsx("span", { className: css.spin, "aria-hidden": true }), " ", t('dash.loadingDetails')] }), lifecycleError !== undefined && lifecycleError !== 'team_not_found' && _jsx("span", { className: css.muted, children: t(dashboardErrorKey(lifecycleError)) }), lifecycleError === 'team_not_found' && _jsx("span", { className: css.muted, children: t('dash.lifecycle.unknownTeam') }), lifecycle !== undefined && _jsx("span", { className: css.pill, "data-tone": lifecycleTone(lifecycle.state), children: t(lifecycleStateKey(lifecycle.state)) }), canMutate && (_jsxs(_Fragment, { children: [(lifecycle.state === 'live' || lifecycle.state === 'archived') && (_jsx("button", { type: "button", className: css.button, "data-lifecycle-action": "rename", disabled: busyAction !== undefined, onClick: () => { setActionError(undefined); setActionDialog('rename'); }, children: t('dash.lifecycle.rename') })), (lifecycle.state === 'live') && (_jsxs(_Fragment, { children: [_jsx("button", { type: "button", className: css.button, "data-lifecycle-action": "pin", disabled: busyAction !== undefined, onClick: () => { void applyMutation(pinned ? 'unpin' : 'pin', {}, pinned ? 'dash.lifecycle.unpinnedDone' : 'dash.lifecycle.pinnedDone'); }, children: t(pinned ? 'dash.lifecycle.unpin' : 'dash.lifecycle.pin') }), _jsx("button", { type: "button", className: css.button, "data-lifecycle-action": "archive", disabled: busyAction !== undefined || activeRefusal, title: activeRefusal ? t('dash.lifecycle.activeRefusal') : undefined, "aria-describedby": activeRefusal ? 'at-lifecycle-refusal' : undefined, onClick: () => { setActionError(undefined); setActionDialog('archive'); }, children: t('dash.lifecycle.archive') }), _jsx("button", { type: "button", className: css.button, "data-lifecycle-action": "trash", disabled: busyAction !== undefined || activeRefusal, title: activeRefusal ? t('dash.lifecycle.activeRefusal') : undefined, "aria-describedby": activeRefusal ? 'at-lifecycle-refusal' : undefined, onClick: () => { setActionError(undefined); setActionDialog('trash'); }, children: t('dash.lifecycle.trash') })] })), (lifecycle.state === 'archived' || lifecycle.state === 'trash') && (_jsx("button", { type: "button", className: css.button, "data-lifecycle-action": "restore", disabled: busyAction !== undefined, onClick: () => { setActionError(undefined); setActionDialog('restore'); }, children: t('dash.lifecycle.restore') }))] })), workspaceSessionId === undefined || workspaceSessionId === '' ? _jsxs("span", { className: css.muted, children: [t('dash.overview.lifecycle'), ": ", t('dash.overview.notAvailable')] }) : null] }), busyAction !== undefined && _jsx("span", { className: css.muted, role: "status", children: t('dash.lifecycle.mutating') })] }), activeRefusal && (_jsxs("div", { id: "at-lifecycle-refusal", className: css.refusalNote, "data-lifecycle-refusal": true, children: [_jsx("span", { children: t('dash.lifecycle.activeRefusal') }), activeReasons.length > 0 && _jsx("span", { className: css.refusalReasons, children: activeReasons.join(' · ') })] })), _jsx("div", { className: css.tabsRow, children: _jsx("div", { className: css.tabs, role: "tablist", "aria-label": t('dash.tab.label'), children: TABS.map((id, index) => {
                        const active = tab === id;
                        const count = tabCounts[id];
                        return (_jsxs("button", { ref: (el) => { tabRefs.current[index] = el; }, type: "button", role: "tab", id: 'at-tab-' + id, "aria-selected": active, "aria-controls": 'at-panel-' + id, tabIndex: active ? 0 : -1, className: css.tab + (active ? ' ' + css.tabActive : ''), onClick: () => setTab(id), onKeyDown: (e) => onTabKeyDown(e, index), children: [t(TAB_KEYS[index] ?? 'dash.tab.overview'), count !== undefined && _jsx("span", { className: css.tabCount + (tabAlert[id] ? ' ' + css.tabCountAlert : ''), children: count })] }, id));
                    }) }) }), _jsxs("div", { role: "tabpanel", id: 'at-panel-' + tab, "aria-labelledby": 'at-tab-' + tab, tabIndex: 0, children: [tab === 'overview' && (_jsxs("div", { className: css.stack, "data-panel": "overview", children: [_jsxs("div", { className: css.twoCol, children: [_jsxs("section", { className: css.card, "aria-label": t('dash.overview.mission'), children: [_jsxs("div", { className: css.sectionHead, children: [_jsx("h3", { className: css.sectionTitle, children: t('dash.overview.mission') }), lifecycle !== undefined && _jsx("span", { className: css.pill, "data-tone": lifecycleTone(lifecycle.state), children: t(lifecycleStateKey(lifecycle.state)) })] }), _jsx("p", { className: css.mission, children: team.description !== undefined && team.description.trim() !== '' ? team.description : t('dash.overview.missionEmpty') }), _jsxs("div", { className: css.metaRow, children: [_jsxs("span", { className: css.metaItem, children: [_jsxs("span", { className: css.muted, children: [t('dash.overview.workspace'), ": "] }), _jsx("span", { className: css.mono, children: team.workspace })] }), _jsxs("span", { className: css.metaItem, children: [_jsxs("span", { className: css.muted, children: [t('dash.overview.captain'), ": "] }), _jsx("span", { className: css.mono, children: team.captainSessionId })] }), team.captainModel !== undefined && _jsxs("span", { className: css.metaItem, children: [_jsxs("span", { className: css.muted, children: [t('dash.overview.model'), ": "] }), _jsxs("span", { className: css.mono, children: [team.captainModel.provider, "/", team.captainModel.model] })] }), lifecycle?.templateId !== undefined && _jsxs("span", { className: css.metaItem, children: [_jsxs("span", { className: css.muted, children: [t('dash.overview.template'), ": "] }), lifecycle.templateId] }), lifecycle?.createdAt !== undefined && _jsxs("span", { className: css.metaItem, children: [_jsxs("span", { className: css.muted, children: [t('dash.overview.started'), ": "] }), formatDateTime(lifecycle.createdAt, locale) ?? lifecycle.createdAt] })] }), 'runtimeControl' in team && team.runtimeControl !== undefined && team.runtimeControl.error !== undefined && (_jsx("p", { className: css.errorText, children: team.runtimeControl.error }))] }), _jsxs("section", { className: css.card, "aria-label": t('dash.overview.digest'), children: [_jsxs("div", { className: css.sectionHead, children: [_jsx("h3", { className: css.sectionTitle, children: t('dash.overview.digest') }), handoffLoading && _jsx("span", { className: css.muted, role: "status", children: t('dash.loadingDetails') })] }), _jsx("p", { className: css.digest, children: overviewDigestLine }), handoffError !== undefined && handoff === undefined && _jsx("p", { className: css.muted, children: t('dash.overview.handoffUnavailable', { error: t(dashboardErrorKey(handoffError)) }) }), _jsx(HandoffBrief, { handoff: handoff, t: t })] })] }), advanced !== undefined && (_jsxs("details", { className: css.disclosure, "data-disclosure": "advanced", children: [_jsx("summary", { children: t('dash.overview.advanced') }), _jsxs("div", { className: css.advancedBody, children: [_jsx("p", { className: css.sectionSub, children: t('dash.overview.advancedHint') }), advanced] })] }))] })), tab === 'members' && _jsx(MembersPanel, { team: team, t: t, locale: locale, nowMs: nowMs, onOpenMember: onOpenMember }), tab === 'tasks' && _jsx(TasksPanel, { team: team, t: t, locale: locale, nowMs: nowMs }), tab === 'review' && _jsx(ReviewPanel, { handoff: handoff, loading: handoffLoading, errorCode: handoffError, onRetry: refreshAll, t: t, locale: locale }), tab === 'cost' && _jsx(CostPanel, { team: team, report: report, loading: reportLoading, errorCode: reportError, onRetry: refreshAll, t: t, locale: locale }), tab === 'logs' && _jsx(LogsPanel, { team: team, sessionId: sharedSessionId, t: t, locale: locale, nowMs: nowMs }), tab === 'workspace' && _jsx("div", { "data-panel": "workspace", children: _jsx(SharedWorkspacePanel, { workspaceSessionId: sharedSessionId, teamId: teamId, lifecycleState: lifecycle?.state ?? 'live', locale: locale, handoffCounts: handoff?.counts === undefined ? undefined : { notes: handoff.counts.notes ?? 0, decisions: handoff.counts.decisions ?? 0, artifacts: handoff.counts.artifacts ?? 0 }, onOpenTask: (taskId) => { setTab('tasks'); setNotice({ kind: 'success', text: t('dash.workspace.taskHint', { task: taskId }) }); }, onOpenMemberName: (name) => { const member = team.members.find((item) => item.name === name); if (member !== undefined)
                                onOpenMember(member.id); } }) }), tab === 'replay' && _jsx("div", { "data-panel": "replay", children: _jsx(ReplayPanel, { workspaceSessionId: sharedSessionId, teamId: teamId, lifecycleState: lifecycle?.state ?? 'live', locale: locale }) }), tab === 'reports' && _jsx("div", { "data-panel": "reports", children: _jsx(ReportsPanel, { workspaceSessionId: sharedSessionId, teamId: teamId, teamName: team.name, lifecycleState: lifecycle?.state ?? 'live', teams: rows.map((row) => ({ teamId: row.team.teamId, name: row.team.name })), locale: locale }) }), tab === 'supervise' && _jsx("div", { "data-panel": "supervise", children: _jsx(SupervisionPanel, { workspaceSessionId: sharedSessionId, teamId: teamId, locale: locale, lifecycleState: lifecycle?.state ?? 'live' }) }), tab === 'safety' && _jsx("div", { "data-panel": "safety", children: _jsx(SafetyCenter, { workspaceSessionId: sharedSessionId, teamId: teamId, teamName: team.name, lifecycleState: lifecycle?.state ?? 'live', locale: locale, members: team.members }) })] }), notifOpen && (_jsx("div", { className: css.drawerScrim, role: "presentation", onMouseDown: (e) => { if (e.target === e.currentTarget)
                    setNotifOpen(false); }, children: _jsxs("aside", { className: css.drawer, role: "dialog", "aria-modal": "true", "aria-label": t('dash.notif.title'), "data-drawer": "notifications", children: [_jsxs("div", { className: css.drawerHead, children: [_jsxs("h2", { className: css.drawerTitle, children: [t('dash.notif.title'), " ", unread.length > 0 && _jsx("span", { className: css.badge, children: unread.length })] }), _jsxs("div", { className: css.inlineActions, children: [unread.length > 0 && _jsx("button", { type: "button", className: css.button, "data-notif-mark-all": true, onClick: () => markRead(unread.map((n) => n.id)), children: t('dash.notif.markAllRead') }), _jsx("button", { type: "button", className: css.closeButton, onClick: () => setNotifOpen(false), "aria-label": t('dash.close'), children: "\u2715" })] })] }), _jsxs("div", { className: css.drawerBody, children: [_jsxs("div", { className: css.nativeBox, children: [_jsxs("div", { className: css.nativeHead, children: [_jsxs("div", { children: [_jsx("div", { className: css.nativeTitle, children: t('dash.notif.native.title') }), _jsx("div", { className: css.nativeHint, children: t('dash.notif.native.hint') })] }), _jsx("button", { type: "button", role: "switch", "aria-checked": nativeStatus === 'on', "aria-label": t('dash.notif.native.title'), "data-native-toggle": true, className: css.toggle + (nativeStatus === 'on' ? ' ' + css.toggleOn : ''), disabled: nativeToggleDisabled, onClick: () => {
                                                        const notifier = nativeNotifier();
                                                        if (notifier.isEnabled()) {
                                                            notifier.disable();
                                                            setNativeStatus(notifier.status());
                                                        }
                                                        else {
                                                            setNativeStatus('requesting');
                                                            void notifier.enable().then((status) => setNativeStatus(status)).catch(() => setNativeStatus('failed'));
                                                        }
                                                    }, children: _jsx("span", { className: css.toggleKnob }) })] }), _jsx("p", { className: nativeStatus === 'on' ? css.successText : css.sectionSub, "data-native-status": nativeStatus, children: t(nativeHintKey) })] }), notifications.length === 0 && _jsx("p", { className: css.empty, children: t('dash.notif.none') }), groups.attention.length > 0 && (_jsxs("section", { "aria-label": t('dash.notif.group.attention'), children: [_jsxs("h3", { className: css.notifGroupTitle, children: [t('dash.notif.group.attention'), " \u00B7 ", groups.attention.length] }), _jsx("ul", { className: css.list, children: groups.attention.map((item) => {
                                                const isUnread = unreadIds.has(item.id);
                                                return (_jsxs("li", { className: css.notifItem + (isUnread ? ' ' + css.notifItemUnread : ''), "data-notif-kind": item.kind, children: [_jsx("span", { className: css.notifDot + ' ' + css.notifDotAlert, "aria-hidden": true }), _jsxs("div", { className: css.notifMain, children: [_jsxs("div", { className: css.notifTitleLine, children: [_jsx("span", { className: css.notifTitle, children: t(item.titleKey, item.params) }), isUnread && _jsx("span", { className: css.unreadLabel, children: t('dash.notif.unread') })] }), _jsx("p", { className: css.notifBody, children: notificationBody(item, t) }), item.detail !== undefined && item.detail !== '' && _jsx("p", { className: css.muted + ' ' + css.clamp2, children: item.detail }), _jsxs("div", { className: css.notifActions, children: [_jsx("button", { type: "button", className: css.button, onClick: () => openNotification(item), children: t('dash.notif.openTeam') }), isUnread && _jsx("button", { type: "button", className: css.button + ' ' + css.buttonQuiet, onClick: () => markRead([item.id]), children: t('dash.notif.markAllRead') })] })] }), _jsx("span", { className: css.notifTime, children: formatRelative(item.atMs, nowMs, t, locale) })] }, item.id));
                                            }) })] })), groups.completed.length > 0 && (_jsxs("section", { "aria-label": t('dash.notif.group.completed'), children: [_jsxs("h3", { className: css.notifGroupTitle, children: [t('dash.notif.group.completed'), " \u00B7 ", groups.completed.length] }), _jsx("ul", { className: css.list, children: groups.completed.map((item) => {
                                                const isUnread = unreadIds.has(item.id);
                                                return (_jsxs("li", { className: css.notifItem + (isUnread ? ' ' + css.notifItemUnread : ''), "data-notif-kind": item.kind, children: [_jsx("span", { className: css.notifDot + ' ' + css.notifDotDone, "aria-hidden": true }), _jsxs("div", { className: css.notifMain, children: [_jsxs("div", { className: css.notifTitleLine, children: [_jsx("span", { className: css.notifTitle, children: t(item.titleKey, item.params) }), isUnread && _jsx("span", { className: css.unreadLabel, children: t('dash.notif.unread') })] }), _jsx("p", { className: css.notifBody, children: notificationBody(item, t) }), _jsxs("div", { className: css.notifActions, children: [_jsx("button", { type: "button", className: css.button, onClick: () => openNotification(item), children: t('dash.notif.openTeam') }), isUnread && _jsx("button", { type: "button", className: css.button + ' ' + css.buttonQuiet, onClick: () => markRead([item.id]), children: t('dash.notif.markAllRead') })] })] }), _jsx("span", { className: css.notifTime, children: formatRelative(item.atMs, nowMs, t, locale) })] }, item.id));
                                            }) })] }))] })] }) })), storageOpen && workspaceSessionId !== undefined && workspaceSessionId !== '' && (_jsx(StorageDialog, { sessionId: workspaceSessionId, t: t, locale: locale, onClose: () => setStorageOpen(false), onPurge: (targetTeamId, teamName) => { setPurgeTarget({ teamId: targetTeamId, teamName }); }, onOpenTeam: (targetId) => { const row = rows.find((r) => r.team.teamId === targetId); if (row !== undefined)
                    onSelectRow(row); }, teams: rows.map((r) => ({ key: r.key, teamId: r.team.teamId, historic: r.historic })), refreshKey: storageRefresh, onChanged: refreshAll })), paletteOpen && (_jsx("div", { className: css.paletteScrim, role: "presentation", onMouseDown: (e) => { if (e.target === e.currentTarget)
                    closePalette(); }, children: _jsxs("div", { className: css.palette, role: "dialog", "aria-modal": "true", "aria-label": t('dash.palette.label'), "data-dialog": "palette", children: [_jsxs("div", { className: css.paletteInputRow, children: [_jsx("input", { ref: paletteInputRef, className: css.paletteInput, type: "text", role: "combobox", "aria-expanded": "true", "aria-autocomplete": "list", "aria-controls": "at-palette-list", "aria-activedescendant": activeEntry !== undefined ? 'at-palette-opt-' + activeIndex : undefined, "aria-label": t('dash.palette.label'), placeholder: t('dash.palette.placeholder'), value: query, onChange: (e) => setQuery(e.target.value), onKeyDown: onPaletteKeyDown }), _jsx("kbd", { className: css.kbd, children: "Esc" })] }), _jsxs("div", { className: css.paletteList, id: "at-palette-list", role: "listbox", "aria-label": t('dash.palette.label'), children: [searching && _jsxs("p", { className: css.paletteEmpty, role: "status", children: [_jsx("span", { className: css.spin, "aria-hidden": true }), " ", t('dash.palette.searching')] }), paletteEntries.length === 0 && !searching && (_jsx("p", { className: css.paletteEmpty, children: trimmedQuery === '' ? t('dash.palette.searchHint') : t('dash.palette.noResults') })), paletteEntries.map((entry, index) => {
                                    const previous = index > 0 ? paletteEntries[index - 1] : undefined;
                                    const showGroup = previous === undefined || previous.group !== entry.group;
                                    return (_jsxs("div", { role: "presentation", children: [showGroup && _jsx("div", { className: css.paletteGroup, role: "presentation", children: entry.group }), _jsxs("div", { id: 'at-palette-opt-' + index, role: "option", "aria-selected": index === activeIndex, className: css.paletteItem + (index === activeIndex ? ' ' + css.paletteItemActive : ''), onMouseEnter: () => setActiveIndex(index), onClick: () => entry.run(), children: [_jsxs("div", { className: css.paletteItemMain, children: [_jsx("div", { className: css.paletteItemTitle, children: entry.title }), entry.hint !== undefined && entry.hint !== '' && _jsx("div", { className: css.paletteItemHint, children: entry.hint })] }), entry.id.startsWith('search:') && _jsx("span", { className: css.paletteType, children: entry.group })] })] }, entry.id));
                                }), searchError !== undefined && _jsx("p", { className: css.errorText, role: "alert", children: t('dash.palette.searchError', { error: t(dashboardErrorKey(searchError)) }) })] }), _jsxs("div", { className: css.paletteFoot, children: [_jsx("span", { children: t('dash.palette.hint') }), _jsx("span", { children: trimmedQuery === '' ? t('dash.palette.searchHint') : searchSession === '' ? t('dash.palette.searchHint') : t('dash.palette.searchKinds') })] })] }) })), shortcutsOpen && (_jsx("div", { className: css.dialogScrim, role: "presentation", onMouseDown: (e) => { if (e.target === e.currentTarget)
                    setShortcutsOpen(false); }, children: _jsxs("div", { className: css.dialog + ' ' + css.dialogNarrow, role: "dialog", "aria-modal": "true", "aria-labelledby": "at-shortcuts-title", "data-dialog": "shortcuts", children: [_jsxs("div", { className: css.dialogHead, children: [_jsx("h2", { id: "at-shortcuts-title", className: css.dialogTitle, children: t('dash.shortcuts.title') }), _jsx("button", { type: "button", className: css.closeButton, onClick: () => setShortcutsOpen(false), "aria-label": t('dash.close'), children: "\u2715" })] }), _jsxs("div", { className: css.dialogBody, children: [_jsx("table", { className: css.shortcutTable, children: _jsxs("tbody", { children: [_jsx("tr", { children: _jsx("td", { children: t('dash.shortcuts.palette') }) }), _jsx("tr", { children: _jsx("td", { children: t('dash.shortcuts.tabs') }) }), _jsx("tr", { children: _jsx("td", { children: t('dash.shortcuts.density') }) }), _jsx("tr", { children: _jsx("td", { children: t('dash.shortcuts.notifications') }) }), _jsx("tr", { children: _jsx("td", { children: t('dash.shortcuts.storage') }) }), _jsx("tr", { children: _jsx("td", { children: t('dash.shortcuts.escape') }) })] }) }), _jsx("p", { className: css.sectionSub, children: t('dash.shortcuts.mac') })] }), _jsx("div", { className: css.dialogFoot, children: _jsx("button", { type: "button", className: css.button, onClick: () => setShortcutsOpen(false), children: t('dash.close') }) })] }) })), actionDialog !== undefined && (_jsx(LifecycleDialog, { kind: actionDialog, currentName: lifecycle?.name ?? team.name, t: t, busy: busyAction !== undefined, errorCode: actionError, onCancel: () => { if (busyAction === undefined) {
                    setActionDialog(undefined);
                    setActionError(undefined);
                } }, onConfirm: submitDialog })), purgeTarget !== undefined && workspaceSessionId !== undefined && workspaceSessionId !== '' && (_jsx(PurgeDialog, { sessionId: workspaceSessionId, target: purgeTarget, t: t, locale: locale, onClose: () => { if (busyAction === undefined)
                    setPurgeTarget(undefined); }, onPurged: (result) => {
                    const target = purgeTarget;
                    setPurgeTarget(undefined);
                    setNotice({ kind: 'success', text: result.alreadyPurged === true ? t('dash.lifecycle.purgeAlready') : t('dash.lifecycle.purgeDone', { name: target.teamName, bytes: formatBytes(result.bytesFreed, locale) }) });
                    setStorageRefresh((x) => x + 1);
                    refreshAll();
                } }))] }));
}
/** Helper used by tests and the console: how many member tokens are recorded locally. */
export function teamLocalTokens(team) {
    return team.members.reduce((sum, member) => sum + memberTokenTotals(member).total, 0);
}
