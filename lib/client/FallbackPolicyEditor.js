import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Owner-scoped, revision-bound fallback policy editor embedded in the member inspector. */
import { useEffect, useId, useRef, useState } from 'react';
import { redactSensitiveText } from "./member-observability.js";
import theme from './ThemeTokens.module.css';
import { FALLBACK_POLICY_MAX_ROUTES, fallbackChainFromDraft, fallbackConflictRevision, fallbackErrorCode, fallbackErrorKind, fallbackReason, fetchFallbackPolicy, isFallbackDraftDirty, updateFallbackPolicy, validateFallbackDraft, } from "./fallback-policy-view.js";
import css from './FallbackPolicy.module.css';
const DEFAULT_POLL_MS = 8000;
function keyOf(key) { return key; }
function trimSensitive(value) { return redactSensitiveText(value, 240).trim(); }
function toFailure(error) {
    const revision = fallbackConflictRevision(error);
    const reason = fallbackReason(error);
    return {
        kind: fallbackErrorKind(error), code: fallbackErrorCode(error),
        ...(revision === null ? {} : { currentRevision: revision }),
        ...(reason === null ? {} : { reason }),
    };
}
const REASON_KEYS = {
    'team is not running yet': 'fallback.lock.not_running',
    'member has no configured primary provider and model': 'fallback.lock.no_primary',
    'live runtime state is unavailable': 'fallback.lock.runtime_unavailable',
    'resident member is not managed by the live fallback runtime': 'fallback.lock.unmanaged',
};
function reasonLocaleKey(reason) { return REASON_KEYS[reason.trim().toLowerCase()] ?? null; }
function failureMessage(t, failure) {
    let message = t(keyOf('fallback.error.' + failure.kind));
    if (failure.kind === 'conflict' && failure.currentRevision !== undefined) {
        message += ' ' + t('fallback.error.current_revision', { revision: trimSensitive(failure.currentRevision) });
    }
    else if (failure.kind === 'not_editable' && failure.reason !== undefined) {
        const key = reasonLocaleKey(failure.reason);
        message += ' ' + (key === null
            ? t('fallback.error.server_detail', { reason: trimSensitive(failure.reason) })
            : t(keyOf(key)));
    }
    return message;
}
function lockedMessage(t, reason) {
    if (reason === undefined || reason.trim() === '')
        return t('fallback.lock.unknown');
    const key = reasonLocaleKey(reason);
    return key === null ? t('fallback.lock.unknown') + ' ' + t('fallback.error.server_detail', { reason: trimSensitive(reason) }) : t(keyOf(key));
}
function validationMessage(t, issue) {
    switch (issue.kind) {
        case 'too_many': return t('fallback.validation.too_many', { max: FALLBACK_POLICY_MAX_ROUTES });
        case 'incomplete': return t('fallback.validation.incomplete', { row: issue.row + 1 });
        case 'duplicate': return t('fallback.validation.duplicate', { row: issue.row + 1, other: issue.otherRow + 1 });
        case 'duplicate_primary': return t('fallback.validation.duplicate_primary', { row: issue.row + 1 });
    }
}
function routeLabel(route) {
    return route.provider + ' / ' + route.model;
}
function cleanDraft(key, view) {
    const rows = view.fallbackChain.map((route, index) => ({ id: index + 1, provider: route.provider, model: route.model }));
    return { key, rows, baseRevision: null, baseChain: [], nextRowId: rows.length + 1 };
}
function withRows(current, rows) {
    if (current.baseRevision !== null && !isFallbackDraftDirty(rows, current.baseChain)) {
        return { ...current, rows, baseRevision: null, baseChain: [] };
    }
    return { ...current, rows };
}
function SourceBadge({ source, t }) {
    return _jsx("span", { className: css.fbSource, "data-fallback-source": source, children: t(keyOf('fallback.routes.source.' + source)) });
}
/**
 * Renders only recorded snapshot facts in read-only/historic views: no fetch is issued.
 * Active views GET the authoritative policy, keep unsaved drafts across background polls,
 * bind each POST to the revision the draft started from, and always follow a confirmed
 * update with a fresh GET. A failed response never changes the visible server state.
 */
export function FallbackPolicyEditor({ team, member, active, t, fetchImpl, pollMs = DEFAULT_POLL_MS, }) {
    const sessionId = String(team.captainSessionId);
    const teamId = team.teamId;
    const key = sessionId + '\u0000' + teamId + '\u0000' + member.id + '\u0000' + (active ? '1' : '0');
    const headingId = useId();
    const validationId = useId();
    const scopeRef = useRef(key);
    scopeRef.current = key;
    const mountedRef = useRef(true);
    const fetchRef = useRef(fetchImpl ?? fetch);
    fetchRef.current = fetchImpl ?? fetch;
    const loadSeqRef = useRef(0);
    const loadInFlightRef = useRef(false);
    const busyRef = useRef(false);
    const feedbackRef = useRef(null);
    const [policyState, setPolicyState] = useState({ key });
    const [draftState, setDraftState] = useState({ key, rows: [], baseRevision: null, baseChain: [], nextRowId: 1 });
    const [busyState, setBusyState] = useState({ key, value: false });
    const [refreshing, setRefreshing] = useState(false);
    const [saveError, setSaveError] = useState(null);
    const [notice, setNotice] = useState(null);
    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; loadSeqRef.current += 1; loadInFlightRef.current = false; };
    }, []);
    async function refreshPolicy(manual, resetDraft) {
        if (!active)
            return;
        if (!manual && (loadInFlightRef.current || busyRef.current))
            return;
        const requestedKey = key;
        const requestedSeq = ++loadSeqRef.current;
        loadInFlightRef.current = true;
        if (manual)
            setRefreshing(true);
        try {
            const snapshot = await fetchFallbackPolicy({ sessionId, teamId }, fetchRef.current);
            if (!mountedRef.current || scopeRef.current !== requestedKey || loadSeqRef.current !== requestedSeq)
                return;
            const next = snapshot.members.find((entry) => entry.memberId === member.id);
            if (next === undefined) {
                const missing = { kind: 'removed', code: 'member_removed' };
                setPolicyState((previous) => ({ key: requestedKey, ...(previous.key === requestedKey && previous.value ? { value: previous.value } : {}), error: missing }));
                return;
            }
            setPolicyState({ key: requestedKey, value: next });
            setDraftState((previous) => previous.key !== requestedKey || previous.baseRevision === null || resetDraft || !next.editable
                ? cleanDraft(requestedKey, next) : previous);
            if (resetDraft) {
                setSaveError(null);
                setNotice(null);
            }
        }
        catch (caught) {
            if (!mountedRef.current || scopeRef.current !== requestedKey || loadSeqRef.current !== requestedSeq)
                return;
            const failure = toFailure(caught);
            setPolicyState((previous) => ({ key: requestedKey, ...(previous.key === requestedKey && previous.value ? { value: previous.value } : {}), error: failure }));
        }
        finally {
            if (scopeRef.current === requestedKey && loadSeqRef.current === requestedSeq)
                loadInFlightRef.current = false;
            if (mountedRef.current && scopeRef.current === requestedKey && manual)
                setRefreshing(false);
        }
    }
    useEffect(() => {
        loadSeqRef.current += 1;
        loadInFlightRef.current = false;
        busyRef.current = false;
        setBusyState({ key, value: false });
        setRefreshing(false);
        setSaveError(null);
        setNotice(null);
        setPolicyState({ key });
        setDraftState({ key, rows: [], baseRevision: null, baseChain: [], nextRowId: 1 });
        if (!active)
            return;
        void refreshPolicy(false, false);
        const timer = window.setInterval(() => {
            if (document.visibilityState !== 'hidden')
                void refreshPolicy(false, false);
        }, Math.max(500, pollMs));
        const onFocus = () => { void refreshPolicy(false, false); };
        const onVisibility = () => { if (document.visibilityState === 'visible')
            void refreshPolicy(false, false); };
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            window.clearInterval(timer);
            window.removeEventListener('focus', onFocus);
            document.removeEventListener('visibilitychange', onVisibility);
            loadSeqRef.current += 1;
            loadInFlightRef.current = false;
        };
        // fetchRef and scope values are read at call time; a new member/team/active key starts a fresh lifecycle.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key, active, pollMs]);
    const policy = policyState.key === key ? policyState.value : undefined;
    const loadError = policyState.key === key ? policyState.error : undefined;
    const draft = draftState.key === key
        ? draftState : policy === undefined ? { key, rows: [], baseRevision: null, baseChain: [], nextRowId: 1 } : cleanDraft(key, policy);
    const busy = busyState.key === key && busyState.value;
    const currentSaveError = saveError?.key === key ? saveError.failure : undefined;
    const currentNotice = notice?.key === key ? notice.value : undefined;
    useEffect(() => {
        if (currentSaveError !== undefined || currentNotice !== undefined)
            feedbackRef.current?.focus();
    }, [currentSaveError, currentNotice]);
    if (!active) {
        const recorded = member.provider !== undefined && member.model !== undefined ? member.provider + ' / ' + member.model : (member.model ?? '—');
        return (_jsxs("section", { className: css.fbCard + ' ' + theme.porcelainScope, "aria-labelledby": headingId, "data-fallback-policy": true, "data-fallback-status": "readonly", "data-fallback-editable": "false", "data-fallback-poll": "off", children: [_jsxs("div", { className: css.fbHead, children: [_jsxs("div", { children: [_jsx("div", { className: css.fbEyebrow, children: t('fallback.eyebrow') }), _jsx("h4", { id: headingId, className: css.fbTitle, children: t('fallback.title') })] }), _jsx("span", { className: css.fbReadonlyBadge, children: t('fallback.readonly.badge') })] }), _jsx("p", { className: css.fbSubtitle, "data-fallback-readonly-body": true, children: t('fallback.readonly.body') }), _jsxs("dl", { className: css.fbSummary, children: [_jsxs("div", { className: css.fbSummaryItem, children: [_jsx("dt", { children: t('fallback.summary.effective') }), _jsx("dd", { "data-fallback-recorded-route": true, children: recorded })] }), member.fallbackActive === true && _jsxs("div", { className: css.fbSummaryItem, children: [_jsx("dt", { children: t('fallback.summary.fallback_state') }), _jsx("dd", { children: _jsx("span", { className: css.fbActive, children: t('fallback.summary.fallback_active') }) })] })] })] }));
    }
    const loading = policy === undefined && loadError === undefined;
    const rows = policy === undefined ? [] : draft.rows;
    const dirty = policy !== undefined && draft.baseRevision !== null && isFallbackDraftDirty(draft.rows, draft.baseChain);
    const serverMoved = dirty && policy !== undefined && draft.baseRevision !== policy.revision;
    const editable = policy?.editable === true;
    const issue = policy !== undefined && editable ? validateFallbackDraft(rows, policy.primary) : null;
    const maxReached = rows.length >= FALLBACK_POLICY_MAX_ROUTES;
    const status = loading ? 'loading' : policy === undefined ? 'error' : loadError !== undefined ? 'stale' : 'ready';
    function begin(current) {
        if (current.baseRevision !== null || policy === undefined)
            return current;
        return { ...current, baseRevision: policy.revision, baseChain: policy.fallbackChain };
    }
    function setRows(transform) {
        if (policy === undefined || busyRef.current || !policy.editable)
            return;
        setDraftState((previous) => {
            const current = previous.key === key ? previous : cleanDraft(key, policy);
            return withRows(begin(current), transform(current.rows));
        });
        setSaveError(null);
    }
    function editRow(index, field, value) {
        setRows((current) => current.map((row, at) => at === index ? { ...row, [field]: value } : row));
    }
    function addRow() {
        if (policy === undefined || busyRef.current || !policy.editable || maxReached)
            return;
        setDraftState((previous) => {
            const current = previous.key === key ? previous : cleanDraft(key, policy);
            const started = begin(current);
            if (started.rows.length >= FALLBACK_POLICY_MAX_ROUTES)
                return started;
            const added = { ...started, rows: [...started.rows, { id: started.nextRowId, provider: '', model: '' }], nextRowId: started.nextRowId + 1 };
            return withRows(added, added.rows);
        });
        setSaveError(null);
    }
    function moveRow(index, delta) {
        const target = index + delta;
        if (target < 0 || target >= rows.length)
            return;
        setRows((current) => {
            if (target < 0 || target >= current.length)
                return current;
            const held = current[index];
            const other = current[target];
            if (held === undefined || other === undefined)
                return current;
            const copy = [...current];
            copy[index] = other;
            copy[target] = held;
            return copy;
        });
    }
    function removeRow(index) { setRows((current) => current.filter((_, at) => at !== index)); }
    function discard() {
        if (policy === undefined || busyRef.current)
            return;
        setDraftState(cleanDraft(key, policy));
        setSaveError(null);
        setNotice(null);
    }
    async function reloadLatest() {
        if (busyRef.current)
            return;
        setSaveError(null);
        setNotice(null);
        await refreshPolicy(true, true);
    }
    async function submit(event) {
        event.preventDefault();
        if (policy === undefined || !policy.editable || busyRef.current || draft.baseRevision === null)
            return;
        const checked = validateFallbackDraft(rows, policy.primary);
        if (checked !== null)
            return;
        const requestedKey = key;
        const chain = fallbackChainFromDraft(rows);
        const revisionAtStart = draft.baseRevision;
        busyRef.current = true;
        setBusyState({ key: requestedKey, value: true });
        setSaveError(null);
        setNotice(null);
        try {
            const updated = await updateFallbackPolicy({ sessionId, teamId }, { memberId: policy.memberId, revision: revisionAtStart, fallbackChain: chain }, fetchRef.current);
            if (!mountedRef.current || scopeRef.current !== requestedKey)
                return;
            let fresh;
            let warning;
            try {
                const snapshot = await fetchFallbackPolicy({ sessionId, teamId }, fetchRef.current);
                fresh = snapshot.members.find((entry) => entry.memberId === member.id);
                if (fresh === undefined)
                    warning = { kind: 'removed', code: 'member_removed' };
            }
            catch (caught) {
                warning = toFailure(caught);
            }
            if (!mountedRef.current || scopeRef.current !== requestedKey)
                return;
            const confirmed = fresh ?? updated;
            setPolicyState({ key: requestedKey, value: confirmed, ...(warning === undefined ? {} : { error: warning }) });
            setDraftState(cleanDraft(requestedKey, confirmed));
            setNotice({ key: requestedKey, value: { revision: confirmed.revision, kind: confirmed.fallbackChain.length === 0 ? 'cleared' : 'saved', warning: warning !== undefined } });
        }
        catch (caught) {
            if (mountedRef.current && scopeRef.current === requestedKey)
                setSaveError({ key: requestedKey, failure: toFailure(caught) });
        }
        finally {
            if (mountedRef.current && scopeRef.current === requestedKey) {
                busyRef.current = false;
                setBusyState({ key: requestedKey, value: false });
            }
        }
    }
    const noticeText = (value) => {
        const base = t(value.kind === 'cleared' ? 'fallback.save.cleared' : 'fallback.save.saved', { revision: value.revision });
        return base + ' ' + (value.warning ? t('fallback.save.refresh_warning') : t('fallback.save.read_fresh'));
    };
    return (_jsxs("section", { className: css.fbCard + ' ' + theme.porcelainScope, "aria-labelledby": headingId, "aria-busy": loading || busy, "data-fallback-policy": true, "data-fallback-status": status, "data-fallback-editable": policy === undefined ? 'false' : String(editable), "data-fallback-poll": "on", "data-fallback-busy": busy ? 'true' : 'false', children: [_jsxs("div", { className: css.fbHead, children: [_jsxs("div", { children: [_jsx("div", { className: css.fbEyebrow, children: t('fallback.eyebrow') }), _jsx("h4", { id: headingId, className: css.fbTitle, children: t('fallback.title') })] }), _jsx("button", { type: "button", className: css.fbBtn, "data-fallback-action": "refresh", onClick: () => { void refreshPolicy(true, false); }, disabled: refreshing || busy || loading, children: refreshing ? t('fallback.refreshing') : t('fallback.refresh') })] }), _jsx("p", { className: css.fbSubtitle, children: t('fallback.subtitle') }), loading && (_jsxs("div", { className: css.fbLoading, role: "status", "data-fallback-loading": true, children: [_jsx("span", { className: css.fbSpinner, "aria-hidden": "true" }), _jsx("span", { children: t('fallback.loading') })] })), policy === undefined && loadError !== undefined && (_jsxs("div", { className: css.fbErrorPanel, role: "alert", "data-fallback-error": true, "data-fallback-error-code": loadError.code, children: [_jsx("strong", { children: t('fallback.error.title') }), _jsx("p", { children: failureMessage(t, loadError) }), _jsxs("div", { className: css.fbErrorFoot, children: [_jsx("code", { className: css.fbCode, children: loadError.code }), _jsx("button", { type: "button", className: css.fbBtn, "data-fallback-action": "retry", onClick: () => { void refreshPolicy(true, false); }, disabled: refreshing, children: refreshing ? t('fallback.refreshing') : t('fallback.retry') })] })] })), policy !== undefined && loadError !== undefined && (_jsxs("div", { className: css.fbStale, role: "status", "data-fallback-stale": true, "data-fallback-error-code": loadError.code, children: [_jsx("strong", { children: t('fallback.stale.title') }), _jsxs("p", { children: [t('fallback.stale.body'), " ", failureMessage(t, loadError)] }), _jsxs("div", { className: css.fbErrorFoot, children: [_jsx("code", { className: css.fbCode, children: loadError.code }), _jsx("button", { type: "button", className: css.fbBtn, "data-fallback-action": "retry", onClick: () => { void refreshPolicy(true, false); }, disabled: refreshing || busy, children: refreshing ? t('fallback.refreshing') : t('fallback.retry') })] })] })), policy !== undefined && (_jsxs(_Fragment, { children: [_jsxs("dl", { className: css.fbSummary, "data-fallback-summary": true, children: [_jsxs("div", { className: css.fbSummaryItem, "data-fallback-summary-field": "primary", children: [_jsx("dt", { children: t('fallback.summary.primary') }), _jsx("dd", { "data-fallback-primary": true, children: routeLabel(policy.primary) })] }), _jsxs("div", { className: css.fbSummaryItem, "data-fallback-summary-field": "effective", children: [_jsx("dt", { children: t('fallback.summary.effective') }), _jsxs("dd", { className: css.fbEffective, children: [_jsx("span", { "data-fallback-effective": true, children: routeLabel(policy.effective) }), _jsx(SourceBadge, { source: policy.effective.routeSource, t: t }), policy.effective.fallbackActive && _jsx("span", { className: css.fbActive, "data-fallback-active": true, children: t('fallback.summary.fallback_active') })] })] }), _jsxs("div", { className: css.fbSummaryItem, "data-fallback-summary-field": "saved", children: [_jsx("dt", { children: t('fallback.summary.saved_chain') }), _jsx("dd", { children: policy.fallbackChain.length === 0
                                            ? _jsx("span", { className: css.fbNone, "data-fallback-saved-none": true, children: t('fallback.summary.no_chain') })
                                            : _jsx("ol", { className: css.fbSavedList, "data-fallback-saved-chain": true, children: policy.fallbackChain.map((route, index) => _jsx("li", { "data-saved-route-index": index, children: routeLabel(route) }, index)) }) })] }), _jsxs("div", { className: css.fbSummaryItem, "data-fallback-summary-field": "revision", children: [_jsx("dt", { children: t('fallback.summary.revision') }), _jsx("dd", { children: _jsx("code", { className: css.fbCode, "data-fallback-revision": true, children: policy.revision }) })] })] }), !policy.editable && (_jsxs("div", { className: css.fbLocked, role: "note", "data-fallback-locked": true, "data-fallback-lock-reason": policy.reason === undefined ? 'unspecified' : (reasonLocaleKey(policy.reason) ?? 'server'), children: [_jsx("strong", { children: t('fallback.lock.title') }), _jsx("p", { children: lockedMessage(t, policy.reason) })] })), policy.editable && (_jsxs("form", { className: css.fbEditor, onSubmit: (event) => { void submit(event); }, "data-fallback-editor": true, noValidate: true, children: [_jsxs("div", { className: css.fbEditorHead, children: [_jsx("h5", { className: css.fbSubheading, children: t('fallback.editor.title') }), _jsx("span", { className: css.fbCount, "data-fallback-count": rows.length, "data-fallback-max": FALLBACK_POLICY_MAX_ROUTES, children: t('fallback.editor.count', { count: rows.length, max: FALLBACK_POLICY_MAX_ROUTES }) })] }), _jsx("p", { className: css.fbHint, children: t('fallback.editor.hint') }), rows.length === 0 ? (_jsx("div", { className: css.fbEmpty, "data-fallback-empty": true, children: _jsx("p", { children: policy.fallbackChain.length > 0 ? t('fallback.editor.clearing') : t('fallback.editor.empty') }) })) : (_jsx("div", { className: css.fbRows, role: "list", "aria-label": t('fallback.editor.list_aria'), "data-fallback-rows": true, children: rows.map((row, index) => {
                                    const invalid = issue !== null && ((issue.kind === 'incomplete' && issue.row === index) || ((issue.kind === 'duplicate' || issue.kind === 'duplicate_primary') && issue.row === index));
                                    return (_jsxs("div", { className: css.fbRow, role: "listitem", "data-fallback-row": index, "data-fallback-row-id": row.id, children: [_jsxs("div", { className: css.fbRowHead, children: [_jsx("span", { className: css.fbPriority, children: t('fallback.editor.priority', { index: index + 1 }) }), _jsxs("div", { className: css.fbRowActions, children: [_jsx("button", { type: "button", className: css.fbMiniBtn, "data-fallback-action": "move-up", "data-fallback-row": index, "aria-label": t('fallback.editor.up_aria', { index: index + 1 }), disabled: busy || !editable || index === 0, onClick: () => moveRow(index, -1), children: t('fallback.editor.up') }), _jsx("button", { type: "button", className: css.fbMiniBtn, "data-fallback-action": "move-down", "data-fallback-row": index, "aria-label": t('fallback.editor.down_aria', { index: index + 1 }), disabled: busy || !editable || index === rows.length - 1, onClick: () => moveRow(index, 1), children: t('fallback.editor.down') }), _jsx("button", { type: "button", className: css.fbMiniBtn + ' ' + css.fbRemoveBtn, "data-fallback-action": "remove-row", "data-fallback-row": index, "aria-label": t('fallback.editor.remove_aria', { index: index + 1 }), disabled: busy || !editable, onClick: () => removeRow(index), children: t('fallback.editor.remove') })] })] }), _jsxs("div", { className: css.fbFields, children: [_jsxs("label", { className: css.fbField, children: [_jsx("span", { children: t('fallback.editor.provider') }), _jsx("input", { type: "text", value: row.provider, "data-fallback-input": "provider", "data-fallback-row": index, spellCheck: false, autoComplete: "off", placeholder: t('fallback.editor.provider_placeholder'), "aria-label": t('fallback.editor.provider_aria', { index: index + 1 }), "aria-invalid": invalid, "aria-describedby": invalid ? validationId : undefined, disabled: busy || !editable, onChange: (event) => editRow(index, 'provider', event.target.value) })] }), _jsxs("label", { className: css.fbField, children: [_jsx("span", { children: t('fallback.editor.model') }), _jsx("input", { type: "text", value: row.model, "data-fallback-input": "model", "data-fallback-row": index, spellCheck: false, autoComplete: "off", placeholder: t('fallback.editor.model_placeholder'), "aria-label": t('fallback.editor.model_aria', { index: index + 1 }), "aria-invalid": invalid, "aria-describedby": invalid ? validationId : undefined, disabled: busy || !editable, onChange: (event) => editRow(index, 'model', event.target.value) })] })] })] }, row.id));
                                }) })), _jsxs("div", { className: css.fbEditorFoot, children: [_jsx("button", { type: "button", className: css.fbBtn, "data-fallback-action": "add-route", onClick: addRow, disabled: busy || !editable || maxReached, children: t('fallback.editor.add') }), _jsx("span", { className: css.fbLimit, children: t('fallback.editor.limit', { max: FALLBACK_POLICY_MAX_ROUTES }) })] }), issue !== null && _jsx("p", { id: validationId, className: css.fbValidation, role: "alert", "data-fallback-validation": issue.kind, children: validationMessage(t, issue) }), serverMoved && (_jsxs("div", { className: css.fbExternal, role: "status", "data-fallback-external-change": true, "data-fallback-base-revision": draft.baseRevision ?? '', "data-fallback-current-revision": policy.revision, children: [_jsx("p", { children: t('fallback.editor.server_moved', { base: trimSensitive(draft.baseRevision ?? ''), current: trimSensitive(policy.revision) }) }), currentSaveError === undefined && _jsx("button", { type: "button", className: css.fbBtn, "data-fallback-action": "reload-latest", onClick: () => { void reloadLatest(); }, disabled: busy || refreshing, children: t('fallback.editor.reload_latest') })] })), _jsxs("div", { className: css.fbActions, children: [_jsxs("button", { type: "submit", className: css.fbPrimaryBtn, "data-fallback-action": "save", disabled: busy || refreshing || !dirty || issue !== null || !editable, children: [busy && _jsx("span", { className: css.fbSpinner + ' ' + css.fbSpinnerOnAccent, "aria-hidden": "true" }), busy ? t('fallback.save.saving') : t('fallback.save.action')] }), _jsx("button", { type: "button", className: css.fbBtn, "data-fallback-action": "discard", onClick: discard, disabled: busy || !dirty, children: t('fallback.save.discard') }), _jsx("span", { className: dirty ? css.fbDirty : css.fbInSync, "data-fallback-dirty": dirty ? 'true' : 'false', "aria-live": "polite", children: dirty ? t('fallback.save.dirty') : t('fallback.save.in_sync') })] })] }))] })), currentNotice !== undefined && (_jsx("div", { ref: feedbackRef, tabIndex: -1, className: css.fbFeedback + ' ' + (currentNotice.warning ? ' ' + css.fbFeedbackWarn : ''), role: "status", "aria-live": "polite", "data-fallback-feedback": currentNotice.warning ? 'warning' : 'success', "data-fallback-notice-revision": currentNotice.revision, children: noticeText(currentNotice) })), currentSaveError !== undefined && (_jsxs("div", { ref: feedbackRef, tabIndex: -1, className: css.fbFeedbackError, role: "alert", "data-fallback-feedback": "error", "data-fallback-error-code": currentSaveError.code, children: [_jsx("p", { children: failureMessage(t, currentSaveError) }), currentSaveError.kind === 'conflict' && currentSaveError.currentRevision !== undefined && _jsxs("p", { className: css.fbRevisionLine, children: [t('fallback.error.current_revision_label'), " ", _jsx("code", { className: css.fbCode, children: trimSensitive(currentSaveError.currentRevision) })] }), (currentSaveError.kind === 'conflict' || currentSaveError.kind === 'not_editable') && (_jsx("button", { type: "button", className: css.fbBtn, "data-fallback-action": "reload-latest", onClick: () => { void reloadLatest(); }, disabled: busy || refreshing, children: t('fallback.editor.reload_latest') }))] }))] }));
}
