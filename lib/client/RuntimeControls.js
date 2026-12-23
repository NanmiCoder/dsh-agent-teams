import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * Durable runtime controls bar + paused-state Model Switcher modal for
 * AgentTeams (Pause -> Switch Captain/Member Models -> Explicit Resume / Retry).
 * @module dsh-agent-teams/client/runtime-controls
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { ACTIVITY_ARCHIVE_URL, ACTIVITY_MEMBER_MODEL_URL, ACTIVITY_PAUSE_URL, ACTIVITY_RESUME_URL, requestActivityRefresh, } from "./activity-monitor.js";
import { effectiveControlStatus, fetchClientModelCatalog, filterReasoningEfforts, resumeEligibleCount, } from "./team-running.js";
import { LEAD_ART, memberArtUrl } from "./artwork.js";
import theme from './ThemeTokens.module.css';
import css from './RuntimeControls.module.css';
const PAUSE_WATCHDOG_MS = 15_000;
function makeRequestId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
async function postControlJson(url, body) {
    const response = await fetch(url, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    const parsed = await response.json().catch(() => ({}));
    if (!response.ok) {
        const message = typeof parsed['error'] === 'string' && parsed['error'].trim() !== ''
            ? parsed['error']
            : `HTTP ${response.status}`;
        const error = new Error(message);
        error.status = response.status;
        throw error;
    }
    return parsed;
}
function RouteSelectors({ catalog, value, disabled, onChange, t, }) {
    const group = catalog.groups.find((g) => g.id === value.provider) ?? catalog.groups[0];
    const models = group?.models ?? [];
    const selectedModel = models.find((m) => m.id === value.model);
    const efforts = filterReasoningEfforts(value.provider, selectedModel?.reasoning);
    return (_jsxs("div", { className: css.selectGrid, children: [_jsxs("select", { "aria-label": t('runtime.modal.provider'), disabled: disabled || catalog.groups.length === 0, value: value.provider, onChange: (event) => {
                    const nextProvider = event.target.value;
                    const nextGroup = catalog.groups.find((g) => g.id === nextProvider);
                    const firstModel = nextGroup?.models[0]?.id ?? '';
                    // Switching provider resets reasoningEffort to target model default.
                    onChange({ provider: nextProvider, model: firstModel, reasoningEffort: '' });
                }, children: [value.provider !== '' && !catalog.groups.some((g) => g.id === value.provider) && (_jsx("option", { value: value.provider, children: value.provider })), catalog.groups.map((g) => (_jsx("option", { value: g.id, children: g.name }, g.id)))] }), _jsxs("select", { "aria-label": t('runtime.modal.model'), disabled: disabled || models.length === 0, value: value.model, onChange: (event) => {
                    const nextModel = event.target.value;
                    onChange({ provider: value.provider, model: nextModel, reasoningEffort: '' });
                }, children: [value.model !== '' && !models.some((m) => m.id === value.model) && (_jsx("option", { value: value.model, children: value.model })), models.map((m) => (_jsx("option", { value: m.id, children: m.name }, m.id)))] }), _jsxs("select", { "aria-label": t('runtime.modal.effort'), disabled: disabled || efforts.length === 0, value: value.reasoningEffort, onChange: (event) => {
                    onChange({ ...value, reasoningEffort: event.target.value });
                }, children: [_jsx("option", { value: "", children: t('runtime.modal.defaultEffort') }), value.reasoningEffort !== '' && !efforts.some((e) => e.id === value.reasoningEffort) && (_jsx("option", { value: value.reasoningEffort, children: value.reasoningEffort })), efforts.map((e) => (_jsx("option", { value: e.id, children: e.name }, e.id)))] })] }));
}
export function RuntimeControls({ team, remote, onRefresh, compact = false, embedded = false, t, }) {
    const [pauseRequestedAt, setPauseRequestedAt] = useState(null);
    const [resumingLocal, setResumingLocal] = useState(false);
    const [localError, setLocalError] = useState('');
    const [modalOpen, setModalOpen] = useState(false);
    const [archiveOpen, setArchiveOpen] = useState(false);
    const [archiving, setArchiving] = useState(false);
    // Model switcher modal state
    const [catalog, setCatalog] = useState({ groups: [], failures: [] });
    const [catalogLoading, setCatalogLoading] = useState(false);
    const [catalogError, setCatalogError] = useState('');
    const [captainDraft, setCaptainDraft] = useState(null);
    const [captainTouched, setCaptainTouched] = useState(false);
    const [memberDrafts, setMemberDrafts] = useState({});
    const [selectedMembers, setSelectedMembers] = useState({});
    const [batchDraft, setBatchDraft] = useState({ provider: '', model: '', reasoningEffort: '' });
    const [savingModels, setSavingModels] = useState(false);
    const [modalFeedback, setModalFeedback] = useState('');
    // Idempotent resume request id retained across retries within the same epoch.
    const resumeRequestRef = useRef(null);
    const serverStatus = effectiveControlStatus(team);
    const serverRevision = team.runtimeControl?.revision ?? 0;
    const serverEpoch = team.runtimeControl?.epoch ?? 0;
    const activeMembers = useMemo(() => team.members.filter((m) => m.status !== 'removed'), [team.members]);
    const anyWorking = activeMembers.some((m) => m.activity === 'working');
    const eligibleCount = resumeEligibleCount(team);
    const effectiveStatus = pauseRequestedAt !== null && serverStatus === 'running'
        ? 'pausing'
        : resumingLocal
            ? 'resuming'
            : serverStatus;
    // Clear optimistic pause marker once server transitions out of running.
    useEffect(() => {
        if (pauseRequestedAt !== null && serverStatus !== 'running') {
            setPauseRequestedAt(null);
        }
    }, [pauseRequestedAt, serverStatus]);
    // 15s unconfirmed-pause watchdog.
    useEffect(() => {
        if (pauseRequestedAt === null)
            return;
        const timer = window.setTimeout(() => {
            setPauseRequestedAt(null);
            setLocalError(t('runtime.pauseUnconfirmed'));
        }, PAUSE_WATCHDOG_MS);
        return () => { window.clearTimeout(timer); };
    }, [pauseRequestedAt, t]);
    // Clear cached resume requestId once server confirms running or epoch advances.
    useEffect(() => {
        if (serverStatus === 'running' || (resumeRequestRef.current !== null && resumeRequestRef.current.epoch !== serverEpoch)) {
            resumeRequestRef.current = null;
        }
    }, [serverStatus, serverEpoch]);
    const notifyRefresh = () => {
        requestActivityRefresh();
        onRefresh?.();
    };
    const handlePause = async () => {
        setLocalError('');
        setPauseRequestedAt(Date.now());
        try {
            await postControlJson(ACTIVITY_PAUSE_URL, {
                sessionId: team.captainSessionId,
                teamId: team.teamId,
                expectedRevision: serverRevision,
            });
            setPauseRequestedAt(null);
            notifyRefresh();
        }
        catch (error) {
            setPauseRequestedAt(null);
            setLocalError(error instanceof Error ? error.message : String(error));
            notifyRefresh();
        }
    };
    const handleResume = async () => {
        setLocalError('');
        setResumingLocal(true);
        if (resumeRequestRef.current === null || resumeRequestRef.current.epoch !== serverEpoch) {
            resumeRequestRef.current = { epoch: serverEpoch, requestId: makeRequestId() };
        }
        try {
            await postControlJson(ACTIVITY_RESUME_URL, {
                sessionId: team.captainSessionId,
                teamId: team.teamId,
                expectedRevision: serverRevision,
                requestId: resumeRequestRef.current.requestId,
            });
            notifyRefresh();
        }
        catch (error) {
            setLocalError(error instanceof Error ? error.message : String(error));
            notifyRefresh();
        }
        finally {
            setResumingLocal(false);
        }
    };
    const openModelModal = async () => {
        setModalFeedback('');
        setCatalogError('');
        const initialCaptain = team.captainModel !== undefined
            ? {
                provider: team.captainModel.provider,
                model: team.captainModel.model,
                reasoningEffort: team.captainModel.reasoningEffort ?? '',
            }
            : null;
        setCaptainDraft(initialCaptain);
        setCaptainTouched(false);
        const initialMembers = {};
        const initialSelected = {};
        for (const member of activeMembers) {
            initialMembers[member.name] = {
                provider: member.provider ?? '',
                model: member.model ?? '',
                reasoningEffort: member.reasoningEffort ?? '',
            };
            initialSelected[member.name] = true;
        }
        setMemberDrafts(initialMembers);
        setSelectedMembers(initialSelected);
        setModalOpen(true);
        setCatalogLoading(true);
        try {
            const loaded = await fetchClientModelCatalog(remote);
            setCatalog(loaded);
            const firstGroup = loaded.groups[0];
            const firstModel = firstGroup?.models[0];
            if (firstGroup !== undefined && firstModel !== undefined) {
                const defaultProvider = loaded.default?.provider || firstGroup.id;
                const defaultModel = loaded.default?.model || firstModel.id;
                const defaultEffort = loaded.default?.reasoningEffort ?? '';
                if (initialCaptain === null) {
                    setCaptainDraft({ provider: defaultProvider, model: defaultModel, reasoningEffort: defaultEffort });
                }
                setBatchDraft({
                    provider: initialCaptain?.provider || defaultProvider,
                    model: initialCaptain?.model || defaultModel,
                    reasoningEffort: '',
                });
            }
        }
        catch (error) {
            setCatalogError(t('runtime.modal.catalogFailed', { message: error instanceof Error ? error.message : String(error) }));
        }
        finally {
            setCatalogLoading(false);
        }
    };
    const selectedNames = activeMembers.filter((m) => selectedMembers[m.name]).map((m) => m.name);
    const allSelected = activeMembers.length > 0 && selectedNames.length === activeMembers.length;
    const applyBatch = () => {
        if (batchDraft.provider === '' || batchDraft.model === '' || selectedNames.length === 0)
            return;
        setMemberDrafts((prev) => {
            const next = { ...prev };
            for (const name of selectedNames) {
                next[name] = { ...batchDraft };
            }
            return next;
        });
    };
    const saveModelChanges = async () => {
        setSavingModels(true);
        setModalFeedback('');
        try {
            const captainChanged = captainDraft !== null && captainDraft.provider !== '' && captainDraft.model !== '' && (team.captainModel !== undefined
                ? (captainDraft.provider !== team.captainModel.provider
                    || captainDraft.model !== team.captainModel.model
                    || captainDraft.reasoningEffort !== (team.captainModel.reasoningEffort ?? ''))
                : captainTouched);
            const changedMembers = activeMembers
                .filter((member) => {
                const draft = memberDrafts[member.name];
                if (draft === undefined || draft.provider === '' || draft.model === '')
                    return false;
                return draft.provider !== (member.provider ?? '')
                    || draft.model !== (member.model ?? '')
                    || draft.reasoningEffort !== (member.reasoningEffort ?? '');
            })
                .map((member) => {
                const draft = memberDrafts[member.name];
                return {
                    memberName: member.name,
                    provider: draft.provider,
                    model: draft.model,
                    reasoningEffort: draft.reasoningEffort === '' ? null : draft.reasoningEffort,
                };
            });
            if (!captainChanged && changedMembers.length === 0) {
                setModalFeedback(t('runtime.modal.noChanges'));
                return;
            }
            await postControlJson(ACTIVITY_MEMBER_MODEL_URL, {
                sessionId: team.captainSessionId,
                teamId: team.teamId,
                expectedRevision: serverRevision,
                ...captainChanged && captainDraft !== null ? {
                    captainModel: {
                        provider: captainDraft.provider,
                        model: captainDraft.model,
                        reasoningEffort: captainDraft.reasoningEffort === '' ? null : captainDraft.reasoningEffort,
                    },
                } : {},
                members: changedMembers,
            });
            setModalOpen(false);
            notifyRefresh();
        }
        catch (error) {
            setModalFeedback(error instanceof Error ? error.message : String(error));
            notifyRefresh();
        }
        finally {
            setSavingModels(false);
        }
    };
    const handleArchive = async () => {
        setArchiving(true);
        setLocalError('');
        try {
            await postControlJson(ACTIVITY_ARCHIVE_URL, {
                sessionId: team.captainSessionId,
                teamId: team.teamId,
            });
            setArchiveOpen(false);
            notifyRefresh();
        }
        catch (error) {
            setLocalError(error instanceof Error ? error.message : String(error));
        }
        finally {
            setArchiving(false);
        }
    };
    const needsOwnerReclaim = team.runtimeControl?.ownerRestarted === true;
    const canPause = team.halted !== true && !needsOwnerReclaim
        && (effectiveStatus === 'running' || effectiveStatus === 'partial' || effectiveStatus === 'pausing');
    const canEditModels = team.halted !== true && (effectiveStatus === 'paused' || (effectiveStatus === 'partial' && !anyWorking));
    const canResume = team.halted === true || needsOwnerReclaim
        || effectiveStatus === 'paused' || effectiveStatus === 'partial' || effectiveStatus === 'resuming';
    const statusKey = effectiveStatus === 'pausing'
        ? 'runtime.status.pausing'
        : effectiveStatus === 'paused'
            ? 'runtime.status.paused'
            : effectiveStatus === 'resuming'
                ? 'runtime.status.resuming'
                : effectiveStatus === 'partial'
                    ? 'runtime.status.partial'
                    : 'runtime.status.running';
    const serverErrors = [
        team.runtimeControl?.error ?? '',
        ...Object.entries(team.runtimeControl?.memberErrors ?? {}).map(([name, msg]) => `${name}: ${msg}`),
    ].filter((line) => line !== '');
    const allErrors = [...new Set([localError, ...serverErrors].filter((line) => line !== ''))];
    return (_jsxs(_Fragment, { children: [_jsxs("div", { className: `${css.bar} ${theme.porcelainScope}`, "data-runtime-controls": true, "data-runtime-status": effectiveStatus, "data-compact": compact ? 'true' : undefined, "data-embedded": embedded ? 'true' : undefined, children: [_jsxs("div", { className: css.row, children: [!compact && !embedded && (_jsxs("span", { className: css.statusPill, "data-tone": effectiveStatus, children: [_jsx("i", { className: css.dot, "aria-hidden": true }), t(statusKey)] })), _jsxs("div", { className: css.actions, children: [canPause && (_jsx("button", { type: "button", className: `${css.btn} ${css.btnWarn}`, "data-runtime-pause": true, disabled: effectiveStatus === 'pausing', onClick: () => { void handlePause(); }, children: effectiveStatus === 'pausing' ? t('runtime.pausing') : t('runtime.pause') })), canEditModels && (_jsx("button", { type: "button", className: css.btn, "data-runtime-edit-models": true, onClick: () => { void openModelModal(); }, children: t('runtime.editModels') })), canResume && (_jsx("button", { type: "button", className: `${css.btn} ${css.btnPrimary}`, "data-runtime-resume": true, disabled: effectiveStatus === 'resuming', onClick: () => { void handleResume(); }, children: effectiveStatus === 'resuming'
                                            ? t('runtime.resuming')
                                            : effectiveStatus === 'partial'
                                                ? t('runtime.retryResume', { count: eligibleCount })
                                                : t('runtime.resume', { count: eligibleCount }) })), !compact && (_jsx("button", { type: "button", className: `${css.btn} ${css.btnDanger}`, "data-runtime-archive": true, disabled: archiving, onClick: () => { setArchiveOpen(true); }, children: t('runtime.archive') }))] })] }), team.runtimeControl?.ownerRestarted === true && (_jsx("div", { className: css.notice, role: "status", children: t('runtime.restartedNotice') })), team.officialAgentTeamConflict === true && (_jsx("div", { className: css.notice, role: "status", "data-official-team-conflict": true, children: t('runtime.conflictWarning') })), allErrors.length > 0 && (_jsx("div", { className: css.alert, role: "alert", "data-runtime-error": true, children: allErrors.join(' · ') }))] }), _jsx(Modal, { open: modalOpen, onClose: () => { if (!savingModels)
                    setModalOpen(false); }, title: t('runtime.modal.title', { team: team.name }), closeLabel: t('plan.cancel'), description: t('runtime.modal.description'), className: `${css.modelModal} ${theme.porcelainScope}`, footer: (_jsxs("span", { className: `${css.modalFooter} ${theme.porcelainScope}`, children: [_jsx("button", { type: "button", className: css.btn, disabled: savingModels, onClick: () => { setModalOpen(false); }, children: t('plan.cancel') }), _jsx("button", { type: "button", className: `${css.btn} ${css.btnPrimary}`, "data-runtime-save-models": true, disabled: savingModels || catalogLoading, onClick: () => { void saveModelChanges(); }, children: savingModels ? t('runtime.modal.saving') : t('runtime.modal.save') })] })), children: _jsxs("div", { className: `${css.modalBody} ${theme.porcelainScope}`, children: [catalogLoading && _jsx("p", { className: css.loadingHint, children: t('runtime.modal.loadingCatalog') }), catalogError !== '' && _jsx("div", { className: css.alert, role: "alert", children: catalogError }), modalFeedback !== '' && _jsx("div", { className: css.alert, role: "alert", children: modalFeedback }), captainDraft !== null && (_jsxs("section", { className: css.modalSection, children: [_jsx("h4", { className: css.sectionTitle, children: t('runtime.modal.captainSection') }), _jsxs("div", { className: `${css.memberCard} ${css.captainModalCard}`, "data-model-row": "captain", "data-modified": captainTouched || undefined, children: [_jsxs("div", { className: css.memberCardHead, children: [_jsxs("span", { className: css.memberIdentity, children: [_jsx("img", { className: css.modalAvatar, width: "24", height: "24", src: LEAD_ART, alt: "", "aria-hidden": true }), _jsx("span", { children: t('runtime.modal.captainLabel') })] }), team.captainModel !== undefined && (_jsx("span", { className: css.currentTag, children: t('runtime.modal.currentRoute', { route: `${team.captainModel.provider}/${team.captainModel.model}` }) }))] }), _jsx(RouteSelectors, { catalog: catalog, value: captainDraft, disabled: savingModels || catalogLoading, onChange: (next) => {
                                                setCaptainTouched(true);
                                                setCaptainDraft(next);
                                            }, t: t })] })] })), activeMembers.length > 0 && (_jsxs("section", { className: css.modalSection, children: [_jsx("h4", { className: css.sectionTitle, children: t('runtime.modal.membersSection') }), activeMembers.length > 1 && (_jsxs("div", { className: css.batchBar, children: [_jsxs("label", { children: [_jsx("input", { type: "checkbox", checked: allSelected, onChange: (event) => {
                                                        const checked = event.target.checked;
                                                        const next = {};
                                                        for (const member of activeMembers)
                                                            next[member.name] = checked;
                                                        setSelectedMembers(next);
                                                    } }), ' ', t('runtime.modal.selectAll', { selected: selectedNames.length, total: activeMembers.length })] }), _jsx(RouteSelectors, { catalog: catalog, value: batchDraft, disabled: savingModels || catalogLoading, onChange: setBatchDraft, t: t }), _jsx("button", { type: "button", className: css.btn, disabled: savingModels || selectedNames.length === 0 || batchDraft.model === '', onClick: applyBatch, children: t('runtime.modal.batchApply', { count: selectedNames.length }) })] })), _jsx("div", { className: css.memberList, children: activeMembers.map((member) => {
                                        const draft = memberDrafts[member.name] ?? {
                                            provider: member.provider ?? '',
                                            model: member.model ?? '',
                                            reasoningEffort: member.reasoningEffort ?? '',
                                        };
                                        const currentRoute = member.provider && member.model ? `${member.provider}/${member.model}` : (member.model ?? '');
                                        const artUrl = memberArtUrl(member.name, member.role);
                                        const modified = draft.provider !== (member.provider ?? '')
                                            || draft.model !== (member.model ?? '')
                                            || draft.reasoningEffort !== (member.reasoningEffort ?? '');
                                        return (_jsxs("div", { className: css.memberCard, "data-model-row": member.name, "data-modified": modified || undefined, children: [_jsxs("div", { className: css.memberCardHead, children: [_jsxs("label", { children: [activeMembers.length > 1 && (_jsx("input", { type: "checkbox", checked: Boolean(selectedMembers[member.name]), onChange: (event) => {
                                                                        setSelectedMembers((prev) => ({ ...prev, [member.name]: event.target.checked }));
                                                                    } })), artUrl !== null && _jsx("img", { className: css.modalAvatar, width: "24", height: "24", src: artUrl, alt: "", "aria-hidden": true }), _jsx("span", { children: member.name })] }), currentRoute !== '' && (_jsx("span", { className: css.currentTag, children: t('runtime.modal.currentRoute', { route: currentRoute }) }))] }), _jsx(RouteSelectors, { catalog: catalog, value: draft, disabled: savingModels || catalogLoading, onChange: (next) => {
                                                        setMemberDrafts((prev) => ({ ...prev, [member.name]: next }));
                                                    }, t: t })] }, member.name));
                                    }) })] }))] }) }), _jsx(Modal, { open: archiveOpen, onClose: () => { if (!archiving)
                    setArchiveOpen(false); }, title: t('runtime.archiveConfirmTitle', { team: team.name }), closeLabel: t('plan.cancel'), description: t('runtime.archiveConfirmBody'), className: theme.porcelainScope, footer: (_jsxs("span", { className: `${css.modalFooter} ${theme.porcelainScope}`, children: [_jsx("button", { type: "button", className: css.btn, disabled: archiving, onClick: () => { setArchiveOpen(false); }, children: t('plan.cancel') }), _jsx("button", { type: "button", className: `${css.btn} ${css.btnDanger}`, disabled: archiving, onClick: () => { void handleArchive(); }, children: archiving ? t('runtime.archiving') : t('runtime.archiveConfirm') })] })), children: localError !== '' && _jsx("div", { className: `${css.alert} ${theme.porcelainScope}`, role: "alert", children: localError }) })] }));
}
