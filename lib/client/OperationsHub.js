import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** v0.4 operations hub: owner-only approvals, integration proof, advisory insights, audit verification and file-effect recovery. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { redactSensitiveText } from "./member-observability.js";
import theme from './ThemeTokens.module.css';
import { fetchAuditVerification, fetchInsights, fetchIntegrationDiff, fetchIntegrationDraft, fetchIntegrationQueue, fetchRecoverySnapshot, formatRate, formatUsd, hubErrorCategory, HubRequestError, integrateApproved, integrationItemAction, approvalBinding, approveIntegration, normalizeWorktreeSelector, receiptBaseline, receiptImageLabel, rollbackReceipts, selectableReceipt, shortCommit, snapshotInsights, } from "./operations-hub-view.js";
import css from './OperationsHub.module.css';
const K = (key) => key;
const DEFAULT_HUB_POLL_MS = 8000;
const FINAL_QUEUE = ['integrated', 'withdrawn'];
const PROOF_ACTIONS = ['queued', 'proof_ready', 'conflicted', 'checks_failed', 'nothing_to_integrate', 'stale', 'integration_failed'];
function formatWhen(value) {
    if (value === undefined || value === null || value === '')
        return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime()))
        return redactSensitiveText(String(value), 64);
    return date.toLocaleString();
}
function count(value) { return Number.isFinite(value) ? value.toLocaleString() : '—'; }
const WORKTREE_ERROR_TITLES = { worktree_not_found: 'hub.recovery.scope.error.not_found', worktree_not_active: 'hub.recovery.scope.error.unavailable', worktree_checkout_unavailable: 'hub.recovery.scope.error.unavailable', worktree_record_unavailable: 'hub.recovery.scope.error.unavailable', worktree_boundary_violation: 'hub.recovery.scope.error.refused', worktree_record_invalid: 'hub.recovery.scope.error.refused' };
function errorText(error, t) {
    const e = error instanceof HubRequestError ? error : new HubRequestError('request_failed', 'Operations request failed');
    const mapped = WORKTREE_ERROR_TITLES[e.code];
    return { title: t(K(mapped ?? 'hub.error.' + hubErrorCategory(e))), detail: redactSensitiveText(e.message, 220), code: e.code };
}
function feedbackError(error, t) { return { tone: 'error', ...errorText(error, t) }; }
/** Abortable, single-flight polling with last-confirmed data retained on failure. Hidden documents do not poll. */
function useHubResource(active, key, pollMs, loader) {
    const loaderRef = useRef(loader);
    loaderRef.current = loader;
    const runnerRef = useRef(null);
    const [state, setState] = useState({ data: null, error: null, loading: active, refreshing: false, loadedAt: null });
    useEffect(() => {
        if (!active) {
            setState({ data: null, error: null, loading: false, refreshing: false, loadedAt: null });
            return;
        }
        let mounted = true;
        let inflight = false;
        let again = false;
        let controller = null;
        let timer = null;
        setState({ data: null, error: null, loading: true, refreshing: false, loadedAt: null });
        const run = async (background) => {
            if (!mounted)
                return;
            if (inflight) {
                if (!background)
                    again = true;
                return;
            }
            inflight = true;
            controller?.abort();
            const ctrl = new AbortController();
            controller = ctrl;
            setState(s => ({ ...s, loading: !background && s.data === null, refreshing: background || s.data !== null, error: background ? s.error : null }));
            try {
                const data = await loaderRef.current(ctrl.signal);
                if (!mounted || ctrl.signal.aborted)
                    return;
                setState({ data, error: null, loading: false, refreshing: false, loadedAt: Date.now() });
            }
            catch (cause) {
                if (!mounted || ctrl.signal.aborted)
                    return;
                const error = cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Operations request failed');
                setState(s => ({ ...s, error, loading: false, refreshing: false }));
            }
            finally {
                if (controller === ctrl) {
                    inflight = false;
                    if (mounted && again) {
                        again = false;
                        void run(true);
                    }
                }
            }
        };
        runnerRef.current = { run: (background) => run(background) };
        void run(false);
        if (pollMs > 0) {
            timer = setInterval(() => { if (document.visibilityState !== 'hidden')
                void run(true); }, Math.max(500, pollMs));
            document.addEventListener('visibilitychange', onVisible);
        }
        function onVisible() { if (document.visibilityState === 'visible')
            void run(true); }
        return () => { mounted = false; runnerRef.current = null; if (timer !== null)
            clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); controller?.abort(); };
    }, [active, key, pollMs]);
    const retry = useCallback(() => { void runnerRef.current?.run(false); }, []);
    return { ...state, retry };
}
function Loading({ t, what }) {
    return _jsxs("div", { className: css.loading, role: "status", children: [_jsx("span", { className: css.spinner, "aria-hidden": "true" }), _jsx("span", { children: t(K('hub.loading'), { section: t(K(what)) }) })] });
}
function FeedbackView({ value, t, focusRef }) {
    if (!value)
        return null;
    return _jsxs("div", { ref: focusRef, tabIndex: -1, className: value.tone === 'error' ? css.feedbackError : value.tone === 'success' ? css.feedbackOk : css.feedbackInfo, role: value.tone === 'error' ? 'alert' : 'status', "data-hub-feedback": value.tone, "data-hub-error-code": value.code, children: [value.title ? _jsx("strong", { children: value.title }) : null, value.title && value.message ? _jsxs("span", { children: [" ", value.message] }) : null, !value.title ? value.message : null, value.detail ? _jsx("span", { className: css.feedbackDetail, children: value.detail }) : null, value.code ? _jsx("code", { className: css.codeTag, "data-hub-feedback-code": true, children: value.code }) : null] });
}
function ResourceGate({ resource, t, what, children, staleRef }) {
    if (resource.data === null && resource.loading)
        return _jsx(Loading, { t: t, what: what });
    if (resource.data === null) {
        if (!resource.error)
            return null;
        const e = errorText(resource.error, t);
        return _jsxs("div", { className: css.errorBox, role: "alert", "data-hub-error-code": resource.error.code, children: [_jsx("strong", { children: e.title }), _jsx("p", { children: e.detail }), _jsx("p", { className: css.mutedNote, children: t(K('hub.error.confirmed_nothing')) }), _jsx("code", { className: css.codeTag, children: e.code }), _jsx("div", { children: _jsx("button", { type: "button", className: css.btn, onClick: resource.retry, disabled: resource.loading, children: resource.loading ? t(K('hub.refreshing')) : t(K('hub.retry')) }) })] });
    }
    return _jsxs(_Fragment, { children: [resource.error ? _jsxs("div", { ref: staleRef, tabIndex: -1, className: css.staleBox, role: "status", "data-hub-stale": true, "data-hub-error-code": resource.error.code, children: [_jsxs("div", { children: [_jsx("strong", { children: t(K('hub.stale.title')) }), _jsx("p", { children: t(K('hub.stale.body')) }), _jsxs("p", { className: css.mutedNote, children: [errorText(resource.error, t).title, " \u00B7 ", errorText(resource.error, t).detail] }), _jsx("code", { className: css.codeTag, children: resource.error.code })] }), _jsx("button", { type: "button", className: css.btn, onClick: resource.retry, disabled: resource.refreshing, children: resource.refreshing ? t(K('hub.refreshing')) : t(K('hub.retry')) })] }) : null, children(resource.data)] });
}
function QueueDetail({ item, t, scope, fetchImpl, onChanged }) {
    const [diff, setDiff] = useState({ itemId: '', loading: false, error: null, data: null });
    const [draft, setDraft] = useState({ itemId: '', loading: false, error: null, data: null, busy: null, notice: '' });
    const [approval, setApproval] = useState(null);
    const [integrate, setIntegrate] = useState(null);
    const [rejectOpen, setRejectOpen] = useState(false);
    const [busy, setBusy] = useState(null);
    const [actionError, setActionError] = useState(null);
    const [feedback, setFeedback] = useState(null);
    const feedbackRef = useRef(null);
    const receiptRef = useRef(null);
    const scopeRef = useRef(scope);
    scopeRef.current = scope;
    const fetchRef = useRef(fetchImpl);
    fetchRef.current = fetchImpl;
    useEffect(() => { setDiff({ itemId: '', loading: false, error: null, data: null }); setDraft({ itemId: '', loading: false, error: null, data: null, busy: null, notice: '' }); setActionError(null); setFeedback(null); setApproval(null); setIntegrate(null); setRejectOpen(false); setBusy(null); }, [item.id]);
    useEffect(() => { if (feedback)
        feedbackRef.current?.focus(); }, [feedback]);
    const currentDiff = diff.itemId === item.id ? diff : null;
    const currentDraft = draft.itemId === item.id ? draft : null;
    const binding = approvalBinding(item);
    async function itemAction(action) {
        setBusy(action === 'prepare_proof' ? 'proof' : 'refresh');
        setActionError(null);
        setFeedback(null);
        try {
            const updated = await integrationItemAction(scopeRef.current, action, item.id, fetchRef.current);
            setFeedback({ tone: 'success', message: t(K(action === 'prepare_proof' ? 'hub.queue.proof_prepared' : 'hub.queue.refreshed'), { title: updated.title }) });
            onChanged();
        }
        catch (cause) {
            setActionError(cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Request failed'));
            onChanged();
        }
        finally {
            setBusy(null);
        }
    }
    async function loadDiff() { setDiff({ itemId: item.id, loading: true, error: null, data: currentDiff?.data ?? null }); try {
        const data = await fetchIntegrationDiff(scopeRef.current, item.id, fetchRef.current);
        setDiff({ itemId: item.id, loading: false, error: null, data });
    }
    catch (cause) {
        setDiff({ itemId: item.id, loading: false, error: cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Request failed'), data: null });
    } }
    async function loadDraft() { setDraft({ itemId: item.id, loading: true, error: null, data: currentDraft?.data ?? null, busy: null, notice: '' }); try {
        const data = await fetchIntegrationDraft(scopeRef.current, item.id, fetchRef.current);
        setDraft({ itemId: item.id, loading: false, error: null, data, busy: null, notice: '' });
    }
    catch (cause) {
        setDraft({ itemId: item.id, loading: false, error: cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Request failed'), data: null, busy: null, notice: '' });
    } }
    function draftText(value) { return [redactSensitiveText(value.title, 240), '', redactSensitiveText(value.body, 30000)].join('\n'); }
    async function copyDraft() { if (!currentDraft?.data)
        return; setDraft(d => ({ ...d, busy: 'copy', notice: '' })); try {
        const text = draftText(currentDraft.data);
        if (navigator.clipboard?.writeText)
            await navigator.clipboard.writeText(text);
        else {
            const area = document.createElement('textarea');
            area.value = text;
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            const ok = document.execCommand('copy');
            area.remove();
            if (!ok)
                throw new Error('copy unavailable');
        }
        setDraft(d => ({ ...d, busy: null, notice: t(K('hub.queue.draft_copied')) }));
    }
    catch {
        setDraft(d => ({ ...d, busy: null, notice: t(K('hub.queue.draft_copy_failed')) }));
    } }
    function downloadDraft() { if (!currentDraft?.data)
        return; try {
        const blob = new Blob([draftText(currentDraft.data)], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = (currentDraft.data.itemId.replace(/[^A-Za-z0-9_.-]/g, '_') || 'pull-request') + '-draft.md';
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setDraft(d => ({ ...d, notice: t(K('hub.queue.draft_downloaded')) }));
    }
    catch {
        setDraft(d => ({ ...d, notice: t(K('hub.queue.draft_download_failed')) }));
    } }
    async function confirmApprove() { if (!approval)
        return; setBusy('approve'); setApproval({ ...approval, error: null }); try {
        const receipt = await approveIntegration(scopeRef.current, { ...approval.binding, ...(approval.note.trim() ? { note: approval.note } : {}) }, fetchRef.current);
        setApproval(null);
        setFeedback({ tone: 'success', message: t(K('hub.queue.approved'), { id: receipt.approvalId, revision: receipt.revision }) });
        onChanged();
    }
    catch (cause) {
        const error = cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Request failed');
        setApproval(a => a ? { ...a, error } : null);
        onChanged();
    }
    finally {
        setBusy(null);
    } }
    async function confirmIntegrate() { if (!integrate)
        return; setBusy('integrate'); setFeedback(null); try {
        const updated = await integrateApproved(scopeRef.current, integrate.itemId, integrate.approvalId, fetchRef.current);
        setIntegrate(null);
        setFeedback({ tone: 'success', message: t(K('hub.queue.integrated'), { commit: shortCommit(updated.integration?.newTargetCommit, 12) }) });
        receiptRef.current?.focus?.();
        onChanged();
    }
    catch (cause) {
        const error = cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Request failed');
        setIntegrate(null);
        setActionError(error);
        onChanged();
    }
    finally {
        setBusy(null);
    } }
    async function confirmReject() {
        if (!rejectOpen || busy !== null || FINAL_QUEUE.includes(item.status))
            return;
        setBusy('withdraw');
        setActionError(null);
        setFeedback(null);
        try {
            const updated = await integrationItemAction(scopeRef.current, 'withdraw', item.id, fetchRef.current);
            if (updated.id !== item.id || updated.status !== 'withdrawn')
                throw new HubRequestError('invalid_response', 'The server did not confirm withdrawal of this item');
            setRejectOpen(false);
            setFeedback({ tone: 'success', message: t(K('hub.queue.withdrawn'), { title: updated.title }) });
        }
        catch (cause) {
            const error = cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Request failed');
            setActionError(error);
        }
        finally {
            onChanged();
            setBusy(null);
        }
    }
    const proof = item.proof;
    const approvalRecord = item.approval;
    const integration = item.integration;
    return _jsxs("article", { className: css.detail, "data-hub-item-detail": item.id, "data-hub-item-revision": item.revision, "data-hub-item-status": item.status, children: [_jsxs("header", { className: css.detailHead, children: [_jsxs("div", { children: [_jsxs("p", { className: css.eyebrow, children: [t(K('hub.queue.review')), " \u00B7 ", item.agentId] }), _jsx("h4", { children: redactSensitiveText(item.title, 160) })] }), _jsx("span", { className: css.statusBadge, "data-status": item.status, children: t(K('hub.queue.status.' + item.status)) })] }), _jsxs("dl", { className: css.metaGrid, children: [_jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.revision')) }), _jsxs("dd", { "data-hub-detail-revision": true, children: ["r", item.revision] })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.agent')) }), _jsx("dd", { children: item.agentId })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.branch')) }), _jsx("dd", { children: _jsx("code", { children: item.worktreeBranch }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.task')) }), _jsx("dd", { children: item.taskId ?? '—' })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.base')) }), _jsx("dd", { title: item.baseCommit, children: _jsx("code", { children: shortCommit(item.baseCommit) }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.head')) }), _jsx("dd", { title: item.headCommit, children: _jsx("code", { children: shortCommit(item.headCommit) }) })] })] }), item.lastError ? _jsxs("div", { className: css.inlineError, role: "alert", children: [t(K('hub.queue.last_error')), " ", _jsx("span", { children: redactSensitiveText(item.lastError, 260) })] }) : null, _jsx(FeedbackView, { value: feedback, t: t, focusRef: feedbackRef }), actionError ? _jsxs("div", { className: css.inlineError, role: "alert", "data-hub-error-code": actionError.code, children: [_jsx("strong", { children: errorText(actionError, t).title }), _jsx("p", { children: errorText(actionError, t).detail }), _jsx("code", { className: css.codeTag, children: actionError.code })] }) : null, _jsxs("div", { className: css.actionRow, children: [!FINAL_QUEUE.includes(item.status) ? _jsx("button", { type: "button", className: css.btn, "data-hub-action": "refresh-item", onClick: () => void itemAction('refresh'), disabled: busy !== null, children: busy === 'refresh' ? t(K('hub.working')) : t(K('hub.queue.refresh_item')) }) : null, PROOF_ACTIONS.includes(item.status) ? _jsx("button", { type: "button", className: css.btn, "data-hub-action": "prepare-proof", onClick: () => void itemAction('prepare_proof'), disabled: busy !== null, children: busy === 'proof' ? t(K('hub.queue.preparing')) : t(K('hub.queue.prepare_proof')) }) : null, !FINAL_QUEUE.includes(item.status) ? _jsx("button", { type: "button", className: css.btnDanger, "data-hub-action": "open-reject", onClick: () => { setActionError(null); setFeedback(null); setRejectOpen(true); }, disabled: busy !== null, children: t(K('hub.queue.reject_open')) }) : null, binding ? _jsx("button", { type: "button", className: css.btnPrimary, "data-hub-action": "open-approve", onClick: () => { setFeedback(null); setApproval({ itemId: item.id, binding, title: item.title, note: '', error: null }); }, disabled: busy !== null, children: t(K('hub.queue.approve_open')) }) : null, item.status === 'approved' && approvalRecord && !integration ? _jsx("button", { type: "button", className: css.btnPrimary, "data-hub-action": "open-integrate", onClick: () => { setFeedback(null); setIntegrate({ itemId: item.id, title: item.title, approvalId: approvalRecord.approvalId }); }, disabled: busy !== null, children: t(K('hub.queue.integrate_open')) }) : null] }), _jsx("p", { className: css.scopeNote, children: t(K('hub.queue.manual_only')) }), _jsxs("section", { className: css.subCard, "aria-label": t(K('hub.queue.proof.title')), children: [_jsxs("div", { className: css.subHead, children: [_jsx("h5", { children: t(K('hub.queue.proof.title')) }), proof ? _jsx("span", { className: css.pill, "data-proof-status": proof.status, "data-proof-strategy": proof.strategy ?? '', children: t(K('hub.queue.proof.status.' + proof.status)) }) : _jsx("span", { className: css.pillMuted, children: t(K('hub.queue.proof.none')) })] }), !proof ? _jsx("p", { className: css.bodyNote, children: t(K('hub.queue.proof.none_body')) }) : _jsxs(_Fragment, { children: [proof.strategy ? _jsx("p", { className: css.callout, "data-hub-rebase": proof.strategy, children: t(K('hub.queue.proof.strategy.' + proof.strategy)) }) : null, _jsxs("dl", { className: css.metaGrid, children: [_jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.proof.target')) }), _jsxs("dd", { children: [_jsx("code", { children: proof.targetBranch }), " \u00B7 ", _jsx("code", { title: proof.targetCommit, children: shortCommit(proof.targetCommit) })] })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.proof.candidate')) }), _jsx("dd", { title: proof.candidateCommit, children: _jsx("code", { children: shortCommit(proof.candidateCommit) }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.proof.reviewed_head')) }), _jsx("dd", { title: proof.reviewedHead, children: _jsx("code", { children: shortCommit(proof.reviewedHead) }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.proof.digest')) }), _jsx("dd", { title: proof.diffDigest, children: _jsx("code", { children: shortCommit(proof.diffDigest) }) })] })] }), proof.conflicts.length > 0 ? _jsxs("div", { className: css.inlineError, role: "alert", "data-hub-conflicts": true, children: [_jsx("strong", { children: t(K('hub.queue.proof.conflicts'), { count: proof.conflicts.length }) }), _jsx("ul", { children: proof.conflicts.map((path, index) => _jsx("li", { children: _jsx("code", { children: redactSensitiveText(path, 240) }) }, index)) }), _jsx("p", { children: t(K('hub.queue.proof.conflict_help')) })] }) : null, proof.status === 'checks_failed' ? _jsx("p", { className: css.inlineError, role: "alert", children: t(K('hub.queue.proof.checks_help')) }) : null, proof.checks.length > 0 ? _jsxs("div", { className: css.checks, children: [_jsx("h6", { children: t(K('hub.queue.proof.checks')) }), proof.checks.map((check, index) => _jsxs("details", { className: css.check, "data-hub-check": check.name, "data-check-status": check.status, children: [_jsxs("summary", { children: [_jsx("span", { children: redactSensitiveText(check.name, 120) }), _jsxs("span", { className: css.checkMeta, children: [t(K('hub.queue.proof.check.' + check.status)), " \u00B7 ", check.exitCode === null ? t(K('hub.queue.proof.no_exit')) : 'exit ' + check.exitCode, " \u00B7 ", check.durationMs, " ms"] })] }), _jsx("p", { className: css.commandLine, children: _jsx("code", { children: redactSensitiveText([check.command, ...check.args].join(' '), 420) }) }), check.output ? _jsx("pre", { tabIndex: 0, className: css.output, "data-hub-check-output": true, children: redactSensitiveText(check.output, 2400) }) : _jsx("p", { className: css.bodyNote, children: t(K('hub.queue.proof.no_output')) }), check.outputTruncated ? _jsx("p", { className: css.mutedNote, children: t(K('hub.queue.proof.output_truncated')) }) : null] }, index))] }) : null, _jsx("p", { className: css.mutedNote, children: t(K('hub.queue.proof.time'), { time: formatWhen(proof.preparedAt), ms: proof.durationMs }) })] })] }), _jsxs("section", { className: css.subCard, "aria-label": t(K('hub.queue.files')), children: [_jsx("h5", { children: t(K('hub.queue.files_count'), { count: item.changedFiles.length }) }), item.changedFiles.length === 0 ? _jsx("p", { className: css.bodyNote, children: t(K('hub.queue.files_none')) }) : _jsx("ul", { className: css.fileList, children: item.changedFiles.map((file, index) => _jsxs("li", { children: [_jsx("span", { className: css.fileStatus, children: redactSensitiveText(file.status, 24) }), _jsx("code", { children: redactSensitiveText(file.path, 240) })] }, index)) })] }), approvalRecord ? _jsxs("section", { className: css.subCard, "data-hub-approval": approvalRecord.approvalId, children: [_jsxs("div", { className: css.subHead, children: [_jsx("h5", { children: t(K('hub.queue.approval.title')) }), _jsx("span", { className: css.pill, "data-approval-consumed": approvalRecord.consumedAt ? 'true' : 'false', children: approvalRecord.consumedAt ? t(K('hub.queue.approval.consumed')) : t(K('hub.queue.approval.active')) })] }), _jsxs("dl", { className: css.metaGrid, children: [_jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.approval.id')) }), _jsx("dd", { children: _jsx("code", { children: approvalRecord.approvalId }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.approval.approver')) }), _jsxs("dd", { children: [approvalRecord.approver, " \u00B7 ", t(K('hub.queue.approval.owner'))] })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.approval.bound_revision')) }), _jsxs("dd", { children: ["r", approvalRecord.revision] })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.approval.bound_head')) }), _jsx("dd", { title: approvalRecord.headCommit, children: _jsx("code", { children: shortCommit(approvalRecord.headCommit) }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.approval.bound_target')) }), _jsx("dd", { title: approvalRecord.targetCommit, children: _jsx("code", { children: shortCommit(approvalRecord.targetCommit) }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.approval.digest')) }), _jsx("dd", { title: approvalRecord.diffDigest, children: _jsx("code", { children: shortCommit(approvalRecord.diffDigest) }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.approval.approved_at')) }), _jsx("dd", { children: formatWhen(approvalRecord.approvedAt) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.approval.expires')) }), _jsx("dd", { children: approvalRecord.expiresAt ? formatWhen(approvalRecord.expiresAt) : t(K('hub.queue.approval.no_expiry')) })] })] }), approvalRecord.note ? _jsxs("p", { className: css.bodyNote, children: [t(K('hub.queue.approval.note')), ": ", redactSensitiveText(approvalRecord.note, 300)] }) : null, _jsx("p", { className: css.mutedNote, children: t(K('hub.queue.approval.binding_help')) })] }) : null, integration ? _jsxs("section", { ref: receiptRef, tabIndex: -1, className: css.subCard, "data-hub-integrated": true, children: [_jsxs("div", { className: css.subHead, children: [_jsx("h5", { children: t(K('hub.queue.integration.title')) }), _jsx("span", { className: css.pill, children: t(K('hub.queue.integration.strategy.' + integration.strategy)) })] }), _jsx("p", { className: css.bodyNote, children: t(K('hub.queue.integration.body')) }), _jsxs("dl", { className: css.metaGrid, children: [_jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.integration.target')) }), _jsxs("dd", { children: [_jsx("code", { children: integration.targetBranch }), " \u00B7 ", _jsx("code", { children: integration.targetRef })] })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.integration.previous')) }), _jsx("dd", { title: integration.previousTargetCommit, children: _jsx("code", { children: shortCommit(integration.previousTargetCommit, 12) }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.integration.new')) }), _jsx("dd", { "data-hub-integrated-commit": true, title: integration.newTargetCommit, children: _jsx("code", { children: shortCommit(integration.newTargetCommit, 12) }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.integration.reviewed')) }), _jsx("dd", { title: integration.reviewedHead, children: _jsx("code", { children: shortCommit(integration.reviewedHead) }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.integration.time')) }), _jsx("dd", { children: formatWhen(integration.integratedAt) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.integration.approval')) }), _jsx("dd", { children: _jsx("code", { children: integration.approvalId }) })] })] })] }) : null, _jsxs("section", { className: css.subCard, children: [_jsxs("div", { className: css.subHead, children: [_jsx("h5", { children: t(K('hub.queue.diff.title')) }), _jsx("button", { type: "button", className: css.btn, "data-hub-action": "load-diff", onClick: () => void loadDiff(), disabled: currentDiff?.loading === true, children: currentDiff?.loading ? t(K('hub.queue.diff.loading')) : currentDiff?.data ? t(K('hub.queue.diff.reload')) : t(K('hub.queue.diff.load')) })] }), _jsx("p", { className: css.bodyNote, children: t(K('hub.queue.diff.help')) }), currentDiff?.error ? _jsxs("div", { className: css.inlineError, role: "alert", "data-hub-diff-error": true, "data-hub-error-code": currentDiff.error.code, children: [_jsx("strong", { children: errorText(currentDiff.error, t).title }), _jsx("p", { children: errorText(currentDiff.error, t).detail }), _jsx("code", { className: css.codeTag, children: currentDiff.error.code })] }) : null, currentDiff?.data ? _jsxs(_Fragment, { children: [_jsxs("p", { className: css.mutedNote, children: [t(K('hub.queue.diff.meta'), { revision: currentDiff.data.revision, digest: shortCommit(currentDiff.data.digest, 16) }), " ", t(K('hub.queue.diff.redact_limit'))] }), _jsx("pre", { tabIndex: 0, className: css.diffBlock, "data-hub-diff": true, children: redactSensitiveText(currentDiff.data.diff, 60000) })] }) : null] }), _jsxs("section", { className: css.subCard, children: [_jsxs("div", { className: css.subHead, children: [_jsx("h5", { children: t(K('hub.queue.draft.title')) }), _jsx("button", { type: "button", className: css.btn, "data-hub-action": "load-draft", onClick: () => void loadDraft(), disabled: currentDraft?.loading === true, children: currentDraft?.loading ? t(K('hub.queue.draft.loading')) : currentDraft?.data ? t(K('hub.queue.draft.reload')) : t(K('hub.queue.draft.load')) })] }), _jsx("p", { className: css.bodyNote, children: t(K('hub.queue.draft.help')) }), currentDraft?.error ? _jsxs("div", { className: css.inlineError, role: "alert", "data-hub-draft-error": true, "data-hub-error-code": currentDraft.error.code, children: [_jsx("strong", { children: errorText(currentDraft.error, t).title }), _jsx("p", { children: errorText(currentDraft.error, t).detail }), _jsx("code", { className: css.codeTag, children: currentDraft.error.code })] }) : null, currentDraft?.data ? _jsxs("div", { className: css.draftBox, "data-hub-draft": true, "data-draft-network-created": "false", children: [_jsx("p", { className: css.localBadge, "data-hub-draft-local": true, children: t(K('hub.queue.draft.local_only')) }), _jsxs("dl", { className: css.metaGrid, children: [_jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.draft.revision')) }), _jsxs("dd", { children: ["r", currentDraft.data.revision] })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.draft.branches')) }), _jsxs("dd", { children: [_jsx("code", { children: currentDraft.data.headBranch }), " \u2192 ", _jsx("code", { children: currentDraft.data.baseBranch })] })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.draft.tests')) }), _jsx("dd", { children: t(K('hub.queue.draft.test.' + currentDraft.data.testSummary.status), { count: currentDraft.data.testSummary.checks.length }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.draft.tasks')) }), _jsx("dd", { children: currentDraft.data.taskIds.length > 0 ? currentDraft.data.taskIds.join(' · ') : '—' })] })] }), _jsx("h6", { children: t(K('hub.queue.draft.title_label')) }), _jsx("p", { className: css.draftTitle, "data-hub-draft-title": true, children: redactSensitiveText(currentDraft.data.title, 240) }), _jsx("h6", { children: t(K('hub.queue.draft.body_label')) }), _jsx("pre", { tabIndex: 0, className: css.draftBody, "data-hub-draft-body": true, children: redactSensitiveText(currentDraft.data.body, 30000) }), currentDraft.data.testSummary.checks.length > 0 ? _jsx("ul", { className: css.fileList, children: currentDraft.data.testSummary.checks.map((check, index) => _jsxs("li", { children: [_jsx("span", { className: css.fileStatus, children: t(K('hub.queue.proof.check.' + check.status)) }), _jsx("code", { children: redactSensitiveText(check.name, 120) })] }, index)) }) : null, _jsxs("div", { className: css.actionRow, children: [_jsx("button", { type: "button", className: css.btn, "data-hub-action": "copy-draft", onClick: () => void copyDraft(), disabled: currentDraft.busy !== null, children: currentDraft.busy === 'copy' ? t(K('hub.working')) : t(K('hub.queue.draft.copy')) }), _jsx("button", { type: "button", className: css.btn, "data-hub-action": "download-draft", onClick: downloadDraft, disabled: currentDraft.busy !== null, children: t(K('hub.queue.draft.download')) })] }), currentDraft.notice ? _jsx("p", { className: css.bodyNote, role: "status", "data-hub-draft-notice": true, children: currentDraft.notice }) : null, _jsx("p", { className: css.mutedNote, children: t(K('hub.queue.draft.redact_limit')) })] }) : null] }), _jsx(Modal, { open: approval !== null, onClose: () => { if (busy !== 'approve')
                    setApproval(null); }, title: t(K('hub.approve.title')), closeLabel: t(K('hub.close')), description: t(K('hub.approve.description')), className: css.modal + ' ' + theme.porcelainScope, footer: _jsxs(_Fragment, { children: [_jsx("button", { type: "button", className: css.btn, "data-modal-autofocus": true, "data-hub-action": "approve-cancel", onClick: () => setApproval(null), disabled: busy === 'approve', children: t(K('hub.cancel')) }), _jsx("button", { type: "button", className: css.btnPrimary, "data-hub-action": "approve-confirm", onClick: () => void confirmApprove(), disabled: busy !== null, children: busy === 'approve' ? t(K('hub.approve.busy')) : t(K('hub.approve.confirm')) })] }), children: _jsx("div", { className: css.dialogBody, "data-hub-dialog": "approve", "data-hub-dialog-host": "dsh-ui-primitives", children: approval ? _jsxs(_Fragment, { children: [_jsx("p", { children: t(K('hub.approve.bound_intro'), { title: redactSensitiveText(approval.title, 160) }) }), _jsxs("dl", { className: css.metaGrid, children: [_jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.revision')) }), _jsxs("dd", { "data-hub-approve-bound-revision": true, children: ["r", approval.binding.expectedRevision] })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.head')) }), _jsx("dd", { title: approval.binding.expectedHead, children: _jsx("code", { children: shortCommit(approval.binding.expectedHead, 12) }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.base')) }), _jsx("dd", { title: approval.binding.expectedBase, children: _jsx("code", { children: shortCommit(approval.binding.expectedBase, 12) }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.queue.proof.target')) }), _jsx("dd", { title: approval.binding.expectedTargetCommit, children: _jsx("code", { children: shortCommit(approval.binding.expectedTargetCommit, 12) }) })] })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { children: t(K('hub.approve.note')) }), _jsx("textarea", { rows: 3, maxLength: 1000, value: approval.note, onChange: event => setApproval({ ...approval, note: event.target.value }), disabled: busy === 'approve' })] }), _jsx("p", { className: css.warnNote, children: t(K('hub.approve.no_automatic')) }), _jsx("p", { className: css.mutedNote, children: t(K('hub.approve.server_actor')) }), approval.error ? _jsxs("div", { className: css.inlineError, role: "alert", "data-hub-approve-error": true, "data-hub-error-code": approval.error.code, children: [_jsx("strong", { children: errorText(approval.error, t).title }), _jsx("p", { children: errorText(approval.error, t).detail }), _jsx("p", { children: t(K('hub.approve.failed_help')) }), _jsx("code", { className: css.codeTag, children: approval.error.code })] }) : null] }) : null }) }), _jsx(Modal, { open: integrate !== null, onClose: () => { if (busy !== 'integrate')
                    setIntegrate(null); }, title: t(K('hub.integrate.title')), closeLabel: t(K('hub.close')), description: t(K('hub.integrate.description')), className: css.modal + ' ' + theme.porcelainScope, footer: _jsxs(_Fragment, { children: [_jsx("button", { type: "button", className: css.btn, "data-modal-autofocus": true, "data-hub-action": "integrate-cancel", onClick: () => setIntegrate(null), disabled: busy === 'integrate', children: t(K('hub.cancel')) }), _jsx("button", { type: "button", className: css.btnPrimary, "data-hub-action": "integrate-confirm", onClick: () => void confirmIntegrate(), disabled: busy !== null, children: busy === 'integrate' ? t(K('hub.integrate.busy')) : t(K('hub.integrate.confirm')) })] }), children: _jsx("div", { className: css.dialogBody, "data-hub-dialog": "integrate", "data-hub-dialog-host": "dsh-ui-primitives", children: integrate ? _jsxs(_Fragment, { children: [_jsx("p", { children: t(K('hub.integrate.body'), { title: redactSensitiveText(integrate.title, 160) }) }), _jsx("p", { children: _jsx("code", { children: integrate.approvalId }) }), _jsx("p", { className: css.warnNote, children: t(K('hub.integrate.bound_notice')) }), approvalRecord ? _jsx("p", { className: css.mutedNote, children: t(K('hub.integrate.target_note'), { target: approvalRecord.targetBranch, commit: shortCommit(approvalRecord.targetCommit, 12) }) }) : null] }) : null }) }), _jsx(Modal, { open: rejectOpen, onClose: () => { if (busy !== 'withdraw')
                    setRejectOpen(false); }, title: t(K('hub.queue.reject.title')), closeLabel: t(K('hub.close')), description: t(K('hub.queue.reject.description')), className: css.modal + ' ' + theme.porcelainScope, footer: _jsxs(_Fragment, { children: [_jsx("button", { type: "button", className: css.btn, "data-modal-autofocus": true, "data-hub-action": "reject-cancel", onClick: () => setRejectOpen(false), disabled: busy === 'withdraw', children: t(K('hub.cancel')) }), _jsx("button", { type: "button", className: css.btnDanger, "data-hub-action": "reject-confirm", onClick: () => void confirmReject(), disabled: busy !== null || FINAL_QUEUE.includes(item.status), children: busy === 'withdraw' ? t(K('hub.queue.reject.busy')) : t(K('hub.queue.reject.confirm')) })] }), children: _jsxs("div", { className: css.dialogBody, "data-hub-dialog": "reject", "data-hub-dialog-host": "dsh-ui-primitives", children: [_jsx("p", { children: t(K('hub.queue.reject.body'), { title: redactSensitiveText(item.title, 160), revision: item.revision, id: item.id }) }), _jsx("p", { className: css.warnNote, children: t(K('hub.queue.reject.warning')) }), actionError ? _jsxs("div", { className: css.inlineError, role: "alert", "data-hub-reject-error": true, "data-hub-error-code": actionError.code, children: [_jsx("strong", { children: errorText(actionError, t).title }), _jsx("p", { children: errorText(actionError, t).detail }), _jsx("p", { children: t(K('hub.queue.reject.failed')) }), _jsx("code", { className: css.codeTag, children: actionError.code })] }) : null] }) })] });
}
function QueueSection({ t, scope, fetchImpl, pollMs }) {
    const queue = useHubResource(true, scope.sessionId + ':' + scope.teamId + ':integration', pollMs, signal => fetchIntegrationQueue(scope, fetchImpl, signal));
    const [selectedId, setSelectedId] = useState(null);
    const [notice, setNotice] = useState(null);
    const noticeRef = useRef(null);
    const staleRef = useRef(null);
    useEffect(() => { if (notice)
        noticeRef.current?.focus(); }, [notice]);
    const items = queue.data?.items ?? [];
    const selected = items.find(item => item.id === selectedId) ?? items[0] ?? null;
    return _jsxs("section", { className: css.card, "data-hub-section": "integration", "data-hub-status": queue.loading && !queue.data ? 'loading' : queue.error ? (queue.data ? 'stale' : 'error') : 'ready', "aria-busy": queue.refreshing || queue.loading, "aria-labelledby": "hub-integration-title", children: [_jsxs("header", { className: css.sectionHead, children: [_jsxs("div", { children: [_jsx("p", { className: css.eyebrow, children: t(K('hub.queue.eyebrow')) }), _jsx("h3", { id: "hub-integration-title", children: t(K('hub.queue.title')) }), _jsx("p", { className: css.subtitle, children: t(K('hub.queue.subtitle')) })] }), _jsx("div", { className: css.headActions, children: _jsx("button", { type: "button", className: css.btn, "data-hub-action": "refresh-integration", onClick: queue.retry, disabled: queue.refreshing || queue.loading, children: queue.refreshing ? t(K('hub.refreshing')) : t(K('hub.refresh')) }) })] }), _jsx("p", { className: css.scopeNote, children: t(K('hub.queue.owner_scope')) }), _jsx(ResourceGate, { resource: queue, t: t, what: "hub.queue.name", staleRef: staleRef, children: (data) => {
                    if (!data.enabled)
                        return _jsxs("div", { className: css.emptyBox, "data-hub-queue-disabled": true, children: [_jsx("strong", { children: t(K('hub.queue.disabled_title')) }), _jsx("p", { children: t(K('hub.queue.disabled_body')) })] });
                    return _jsxs(_Fragment, { children: [_jsx(FeedbackView, { value: notice, t: t, focusRef: noticeRef }), data.items.length === 0 ? _jsxs("div", { className: css.emptyBox, "data-hub-queue-empty": true, children: [_jsx("strong", { children: t(K('hub.queue.empty_title')) }), _jsx("p", { children: t(K('hub.queue.empty_body')) })] }) : _jsxs("div", { className: css.split, children: [_jsx("div", { className: css.itemList, role: "list", "aria-label": t(K('hub.queue.list_label')), children: data.items.map(item => _jsxs("button", { type: "button", role: "listitem", className: item.id === selected?.id ? css.itemButtonActive : css.itemButton, "data-hub-item": item.id, "data-hub-list-status": item.status, "aria-pressed": item.id === selected?.id, onClick: () => { setSelectedId(item.id); setNotice(null); }, children: [_jsxs("span", { className: css.itemTop, children: [_jsx("strong", { children: redactSensitiveText(item.title, 96) }), _jsx("span", { className: css.statusBadge, "data-status": item.status, children: t(K('hub.queue.status.' + item.status)) })] }), _jsxs("span", { className: css.itemMeta, children: [t(K('hub.queue.agent')), ": ", item.agentId, " \u00B7 ", t(K('hub.queue.revision')), ": r", item.revision] }), _jsxs("span", { className: css.itemMeta, children: [_jsx("code", { children: item.worktreeBranch }), " \u00B7 ", t(K('hub.queue.changed_short'), { count: item.changedFiles.length })] })] }, item.id)) }), selected ? _jsx(QueueDetail, { item: selected, t: t, scope: scope, fetchImpl: fetchImpl, onChanged: queue.retry }) : null] })] });
                } })] });
}
/* ------------------------------- Advisory insights ------------------------------- */
function CostLabel({ cost }) { return _jsx("span", { "data-hub-cost-label": true, children: cost.ratesConfigured ? _jsx("strong", { children: formatUsd(cost) }) : _jsx("strong", { children: "\u2014" }) }); }
function CostNotice({ cost, t }) {
    return _jsxs("div", { className: css.costCard, "data-hub-cost": true, "data-cost-complete": cost.complete, "data-cost-lower-bound": cost.lowerBound, "data-cost-rates": cost.ratesConfigured, children: [_jsxs("div", { className: css.costTop, children: [_jsx("span", { children: t(K('hub.insights.cost.estimate')) }), _jsx(CostLabel, { cost: cost })] }), _jsx("p", { children: t(K('hub.insights.cost.not_billed')) }), cost.complete && cost.ratesConfigured ? _jsx("p", { className: css.okNote, "data-hub-cost-complete": true, children: t(K('hub.insights.cost.complete')) }) : _jsxs("p", { className: css.warnNote, "data-hub-cost-incomplete": true, children: [cost.lowerBound ? t(K('hub.insights.cost.lower_bound')) + ' ' : '', t(K('hub.insights.cost.incomplete'))] }), cost.incompleteReasons.length > 0 ? _jsx("ul", { className: css.compactList, children: cost.incompleteReasons.map(reason => _jsx("li", { children: t(K('hub.insights.cost.reason.' + reason)) }, reason)) }) : null, _jsx("p", { className: css.mutedNote, children: t(K('hub.insights.cost.unpriced'), { unpriced: count(cost.unpricedTokens), priced: count(cost.pricedTokens), estimated: count(cost.estimatedRequestCount), actual: count(cost.actualRequestCount) }) })] });
}
function CohortMetrics({ row, t }) {
    return _jsxs("dl", { className: css.cohortMetrics, children: [_jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.metric.runs')) }), _jsx("dd", { children: count(row.runs) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.metric.completion')) }), _jsx("dd", { children: row.meetsMinSamples ? formatRate(row.completionRate) : '—' })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.metric.tasks')) }), _jsx("dd", { children: row.meetsMinSamples ? formatRate(row.taskCompletionRate) : '—' })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.metric.tokens')) }), _jsx("dd", { children: count(row.tokens.totalTokens) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.metric.cost')) }), _jsx("dd", { children: _jsx(CostLabel, { cost: row.tokens.cost }) })] })] });
}
function InsightsSection({ t, scope, fetchImpl, pollMs }) {
    const [view, setView] = useState('current');
    const [busy, setBusy] = useState(false);
    const [feedback, setFeedback] = useState(null);
    const feedbackRef = useRef(null);
    const staleRef = useRef(null);
    const insights = useHubResource(true, scope.sessionId + ':' + scope.teamId + ':insights:' + view, pollMs, signal => fetchInsights(scope, { view }, fetchImpl, signal));
    useEffect(() => { if (feedback)
        feedbackRef.current?.focus(); }, [feedback]);
    async function saveSnapshot() { setBusy(true); setFeedback(null); try {
        const receipt = await snapshotInsights(scope, undefined, fetchImpl);
        setFeedback({ tone: 'success', message: t(K('hub.insights.snapshot.saved'), { revision: receipt.revision, digest: shortCommit(receipt.digest.value, 16), bytes: receipt.bytes }) });
        insights.retry();
    }
    catch (cause) {
        setFeedback(feedbackError(cause, t));
    }
    finally {
        setBusy(false);
    } }
    const storedMissing = view === 'stored' && insights.data === null && insights.error?.code === 'insights_not_saved';
    const status = insights.loading && !insights.data ? 'loading' : insights.error ? (insights.data ? 'stale' : 'error') : 'ready';
    return _jsxs("section", { className: css.card, "data-hub-section": "insights", "data-hub-status": status, "data-hub-insights-view": view, "aria-busy": insights.refreshing || insights.loading || busy, "aria-labelledby": "hub-insights-title", children: [_jsxs("header", { className: css.sectionHead, children: [_jsxs("div", { children: [_jsx("p", { className: css.eyebrow, children: t(K('hub.insights.eyebrow')) }), _jsx("h3", { id: "hub-insights-title", children: t(K('hub.insights.title')) }), _jsx("p", { className: css.subtitle, children: t(K('hub.insights.subtitle')) })] }), _jsx("div", { className: css.headActions, children: _jsx("span", { className: css.advisoryBadge, "data-hub-advisory": true, children: t(K('hub.insights.advisory_badge')) }) })] }), _jsxs("div", { className: css.toolbar, children: [_jsxs("div", { className: css.segmented, role: "group", "aria-label": t(K('hub.insights.view_label')), children: [_jsx("button", { type: "button", className: view === 'current' ? css.segmentActive : css.segment, "data-hub-action": "insights-current", "aria-pressed": view === 'current', onClick: () => { setView('current'); setFeedback(null); }, children: t(K('hub.insights.view.current')) }), _jsx("button", { type: "button", className: view === 'stored' ? css.segmentActive : css.segment, "data-hub-action": "insights-stored", "aria-pressed": view === 'stored', onClick: () => { setView('stored'); setFeedback(null); }, children: t(K('hub.insights.view.stored')) })] }), _jsxs("div", { className: css.headActions, children: [_jsx("button", { type: "button", className: css.btn, "data-hub-action": "insights-refresh", onClick: insights.retry, disabled: insights.refreshing || insights.loading, children: insights.refreshing ? t(K('hub.refreshing')) : t(K('hub.refresh')) }), _jsx("button", { type: "button", className: css.btnPrimary, "data-hub-action": "insights-snapshot", onClick: () => void saveSnapshot(), disabled: busy || insights.loading, children: busy ? t(K('hub.insights.snapshot.saving')) : t(K('hub.insights.snapshot.action')) })] })] }), _jsxs("p", { className: css.scopeNote, children: [t(K('hub.insights.no_apply')), " ", t(K('hub.insights.snapshot.explicit'))] }), _jsx(FeedbackView, { value: feedback, t: t, focusRef: feedbackRef }), insights.data === null && insights.loading ? _jsx(Loading, { t: t, what: "hub.insights.name" }) : null, storedMissing ? _jsxs("div", { className: css.emptyBox, "data-hub-insights-empty": "stored", children: [_jsx("strong", { children: t(K('hub.insights.stored_empty_title')) }), _jsx("p", { children: t(K('hub.insights.stored_empty_body')) })] }) : null, insights.data === null && !insights.loading && insights.error && !storedMissing ? _jsxs("div", { className: css.errorBox, role: "alert", "data-hub-error-code": insights.error.code, children: [_jsx("strong", { children: errorText(insights.error, t).title }), _jsx("p", { children: errorText(insights.error, t).detail }), _jsx("code", { className: css.codeTag, children: insights.error.code }), _jsx("div", { children: _jsx("button", { type: "button", className: css.btn, onClick: insights.retry, children: t(K('hub.retry')) }) })] }) : null, insights.data ? _jsxs(_Fragment, { children: [insights.error ? _jsxs("div", { ref: staleRef, tabIndex: -1, className: css.staleBox, role: "status", "data-hub-stale": true, "data-hub-error-code": insights.error.code, children: [_jsxs("div", { children: [_jsx("strong", { children: t(K('hub.stale.title')) }), _jsx("p", { children: t(K('hub.stale.body')) }), _jsx("code", { className: css.codeTag, children: insights.error.code })] }), _jsx("button", { type: "button", className: css.btn, onClick: insights.retry, disabled: insights.refreshing, children: t(K('hub.retry')) })] }) : null, _jsx(InsightsBody, { result: insights.data, t: t })] }) : null] });
}
function InsightsBody({ result, t }) {
    const report = result.report;
    const summary = report.summary;
    const evidence = result.kind === 'current' ? result.evidence : { tracing: { enabled: false, recordsScanned: 0, recordsUsed: 0, truncated: false }, usage: { enabled: false, requestsUsed: 0, costNotice: null }, ratesConfigured: summary.tokens.cost.ratesConfigured };
    const hasRuns = summary.runs > 0;
    return _jsxs("div", { className: css.insightsBody, "data-hub-insights-has-runs": hasRuns ? 'true' : 'false', children: [_jsxs("div", { className: css.metaLine, children: [_jsx("span", { children: result.kind === 'current' ? t(K('hub.insights.generated'), { time: formatWhen(result.generatedAtMs) }) : t(K('hub.insights.snapshot_receipt'), { revision: result.revision, time: formatWhen(result.savedAtMs), digest: shortCommit(result.digest.value, 16) }) }), result.archived ? _jsx("span", { className: css.pillMuted, children: t(K('hub.insights.archived')) }) : null, _jsx("span", { className: css.pillMuted, children: t(K('hub.insights.min_samples'), { count: report.config.minSamples }) })] }), !hasRuns ? _jsxs("div", { className: css.emptyBox, "data-hub-insights-no-runs": true, children: [_jsx("strong", { children: t(K('hub.insights.no_runs_title')) }), _jsx("p", { children: t(K('hub.insights.no_runs_body')) })] }) : null, _jsxs("dl", { className: css.statGrid, children: [_jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.metric.runs')) }), _jsx("dd", { "data-hub-metric-runs": true, children: count(summary.runs) }), _jsx("small", { children: t(K('hub.insights.metric.included'), { included: summary.snapshotsIncluded, seen: summary.snapshotsSeen }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.metric.completion')) }), _jsx("dd", { "data-hub-metric-completion": true, children: formatRate(summary.completionRate) }), _jsx("small", { children: summary.completionRate === null ? t(K('hub.insights.suppressed')) : t(K('hub.insights.outcomes_line'), { completed: summary.outcomes.completed, failed: summary.outcomes.failed, cancelled: summary.outcomes.cancelled, incomplete: summary.outcomes.incomplete }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.metric.tasks')) }), _jsx("dd", { children: formatRate(summary.taskCompletionRate) }), _jsx("small", { children: t(K('hub.insights.tasks_line'), { total: summary.tasks.total, completed: summary.tasks.completed, open: summary.tasks.open, failed: summary.tasks.failed, cancelled: summary.tasks.cancelled }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.metric.retries')) }), _jsx("dd", { children: summary.retries.retriesPerRun === null ? '—' : summary.retries.retriesPerRun.toFixed(2) }), _jsx("small", { children: t(K('hub.insights.retries_line'), { observed: summary.retries.observedRetrySignals, trace: summary.retries.traceRetryEvents, snapshot: summary.retries.snapshotRetrySignals }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.metric.tokens')) }), _jsx("dd", { children: count(summary.tokens.totalTokens) }), _jsx("small", { children: t(K('hub.insights.tokens_line'), { requests: count(summary.tokens.requestCount), unpriced: count(summary.tokens.unpricedTokens), priced: count(summary.tokens.pricedTokens) }) })] })] }), _jsx(CostNotice, { cost: summary.tokens.cost, t: t }), _jsxs("div", { className: css.evidenceBox, "data-hub-insights-evidence": true, children: [_jsx("h5", { children: t(K('hub.insights.evidence.title')) }), _jsxs("dl", { className: css.metaGrid, children: [_jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.evidence.tracing')) }), _jsxs("dd", { children: [formatRate(summary.evidence.trace.seen > 0 ? summary.evidence.trace.countedForIncludedRuns / summary.evidence.trace.seen : null), " ", _jsxs("span", { className: css.mutedNote, children: ["(", summary.evidence.trace.countedForIncludedRuns, "/", summary.evidence.trace.seen, "; ", t(K('hub.insights.evidence.ignored'), { count: summary.evidence.trace.ignoredUnmatchedOrExcluded }), "; ", t(K('hub.insights.evidence.rejected'), { count: summary.evidence.trace.rejected }), "; ", t(K('hub.insights.evidence.missing'), { count: summary.evidence.trace.runsWithoutTrace }), ")"] })] })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.evidence.usage')) }), _jsx("dd", { children: summary.evidence.usage.provided ? t(K('hub.insights.evidence.usage_provided'), { included: summary.evidence.usage.requestsIncluded, seen: summary.evidence.usage.requestsSeen, missing: summary.evidence.usage.runsWithoutUsage, duplicates: summary.evidence.usage.duplicateRequests }) : t(K('hub.insights.evidence.usage_missing')) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.evidence.live')) }), _jsxs("dd", { children: [evidence.tracing.enabled ? t(K('hub.insights.evidence.live_tracing'), { scanned: evidence.tracing.recordsScanned, used: evidence.tracing.recordsUsed }) : t(K('hub.insights.evidence.tracing_off')), evidence.tracing.truncated ? ' ' + t(K('hub.insights.evidence.truncated')) : '', ' · ', evidence.usage.enabled ? t(K('hub.insights.evidence.live_usage'), { used: evidence.usage.requestsUsed }) : t(K('hub.insights.evidence.usage_off'))] })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.insights.evidence.rates')) }), _jsx("dd", { children: evidence.ratesConfigured ? t(K('hub.insights.evidence.rates_configured')) : t(K('hub.insights.evidence.rates_missing')) })] })] }), result.kind === 'stored' ? _jsx("p", { className: css.mutedNote, children: t(K('hub.insights.evidence.stored_note')) }) : null, evidence.usage.costNotice ? _jsxs("p", { className: css.mutedNote, children: [t(K('hub.insights.evidence.cost_notice')), ": ", redactSensitiveText(evidence.usage.costNotice, 320)] }) : null] }), _jsxs("p", { className: css.warnNote, children: [t(K('hub.insights.caveat_label')), ": ", t(K('hub.insights.caveat_body'))] }), report.caveats.length > 0 ? _jsx("ul", { className: css.caveatList, "data-hub-insights-caveats": true, children: report.caveats.map((caveat, index) => _jsxs("li", { children: [_jsx("code", { children: caveat.code }), " ", _jsx("span", { children: redactSensitiveText(caveat.message, 320) })] }, caveat.code + index)) }) : null, _jsxs("section", { className: css.subCard, children: [_jsx("h5", { children: t(K('hub.insights.recommendations.title')) }), _jsx("p", { className: css.bodyNote, children: t(K('hub.insights.recommendations.help')) }), report.recommendations.length === 0 ? _jsx("p", { className: css.emptyInline, "data-hub-recommendations-empty": true, children: t(K('hub.insights.recommendations.empty')) }) : _jsx("ol", { className: css.recommendations, children: report.recommendations.map(item => _jsxs("li", { className: css.recommendation, "data-hub-recommendation": item.id, "data-recommendation-kind": item.kind, "data-recommendation-priority": item.priority, children: [_jsxs("div", { className: css.recHead, children: [_jsx("span", { className: css.pill, "data-priority": item.priority, children: t(K('hub.insights.priority.' + item.priority)) }), _jsx("strong", { children: t(K('hub.insights.kind.' + item.kind)) }), _jsx("span", { className: css.pillMuted, children: t(K('hub.insights.recommendations.advisory_badge')) })] }), _jsx("p", { children: redactSensitiveText(item.summary, 420) }), _jsxs("p", { className: css.mutedNote, children: [t(K('hub.insights.recommendations.target')), ": ", item.target.dimension, " \u00B7 ", redactSensitiveText(item.target.label, 160)] }), _jsxs("p", { className: css.mutedNote, children: [t(K('hub.insights.recommendations.evidence'), { runs: item.evidence.runs, rate: item.evidence.completionRate === null ? '—' : formatRate(item.evidence.completionRate) }), item.evidence.other ? ' · ' + redactSensitiveText(item.evidence.other.label, 120) + ': ' + item.evidence.other.runs + ' / ' + (item.evidence.other.completionRate === null ? '—' : formatRate(item.evidence.other.completionRate)) : ''] }), item.caveats.length > 0 ? _jsx("ul", { className: css.compactList, children: item.caveats.map((c, i) => _jsx("li", { children: redactSensitiveText(c, 220) }, i)) }) : null, _jsx("p", { className: css.scopeNote, children: t(K('hub.insights.recommendations.requires_review')) })] }, item.id)) })] }), _jsxs("section", { className: css.subCard, children: [_jsx("h5", { children: t(K('hub.insights.cohorts.title')) }), _jsx("p", { className: css.bodyNote, children: t(K('hub.insights.cohorts.help')) }), _jsxs("div", { className: css.cohortGrid, children: [report.cohorts.templates.map(row => _jsxs("article", { className: css.cohort, "data-hub-cohort": "template", "data-cohort-meets": row.meetsMinSamples, children: [_jsxs("div", { className: css.recHead, children: [_jsx("strong", { children: redactSensitiveText(row.template, 120) }), _jsx("span", { className: css.pillMuted, children: row.meetsMinSamples ? t(K('hub.insights.cohorts.enough')) : t(K('hub.insights.cohorts.below')) })] }), _jsx(CohortMetrics, { row: row, t: t })] }, 'template:' + row.template)), report.cohorts.roles.map(row => _jsxs("article", { className: css.cohort, "data-hub-cohort": "role", "data-cohort-meets": row.meetsMinSamples, children: [_jsxs("div", { className: css.recHead, children: [_jsxs("strong", { children: [t(K('hub.insights.cohorts.role')), ": ", redactSensitiveText(row.role, 100)] }), _jsx("span", { className: css.pillMuted, children: row.meetsMinSamples ? t(K('hub.insights.cohorts.enough')) : t(K('hub.insights.cohorts.below')) })] }), _jsx(CohortMetrics, { row: row, t: t }), _jsx("p", { className: css.mutedNote, children: t(K('hub.insights.cohorts.role_detail'), { observations: row.members.observations, idle: row.members.idle, working: row.members.working, removed: row.members.removed, attributed: row.usageAttribution.attributedRequests, unattributed: row.usageAttribution.unattributedTeamRequests }) })] }, 'role:' + row.role)), report.cohorts.models.map(row => _jsxs("article", { className: css.cohort, "data-hub-cohort": "model", "data-cohort-meets": row.meetsMinSamples, children: [_jsxs("div", { className: css.recHead, children: [_jsx("strong", { children: redactSensitiveText(row.model, 120) }), _jsx("span", { className: css.pillMuted, children: row.meetsMinSamples ? t(K('hub.insights.cohorts.enough')) : t(K('hub.insights.cohorts.below')) })] }), _jsx(CohortMetrics, { row: row, t: t })] }, 'model:' + row.model)), report.cohorts.templates.length + report.cohorts.roles.length + report.cohorts.models.length === 0 ? _jsx("p", { className: css.emptyInline, children: t(K('hub.insights.cohorts.empty')) }) : null] })] })] });
}
/* ------------------------------- Audit chain verification ------------------------------- */
function AuditSection({ t, scope, fetchImpl, pollMs }) {
    const audit = useHubResource(true, scope.sessionId + ':' + scope.teamId + ':audit-verify', pollMs, signal => fetchAuditVerification(scope, fetchImpl, signal));
    const staleRef = useRef(null);
    const status = audit.loading && !audit.data ? 'loading' : audit.error ? (audit.data ? 'stale' : 'error') : 'ready';
    return _jsxs("section", { className: css.card, "data-hub-section": "audit-verify", "data-hub-status": status, "data-hub-audit-state": audit.data?.status ?? '', "data-hub-audit-ok": audit.data ? String(audit.data.ok) : '', "aria-busy": audit.refreshing || audit.loading, "aria-labelledby": "hub-audit-title", children: [_jsxs("header", { className: css.sectionHead, children: [_jsxs("div", { children: [_jsx("p", { className: css.eyebrow, children: t(K('hub.audit.eyebrow')) }), _jsx("h3", { id: "hub-audit-title", children: t(K('hub.audit.title')) }), _jsx("p", { className: css.subtitle, children: t(K('hub.audit.subtitle')) })] }), _jsx("div", { className: css.headActions, children: _jsx("button", { type: "button", className: css.btn, "data-hub-action": "verify-audit", onClick: audit.retry, disabled: audit.refreshing || audit.loading, children: audit.refreshing ? t(K('hub.refreshing')) : t(K('hub.audit.verify_again')) }) })] }), _jsx("p", { className: css.scopeNote, children: t(K('hub.audit.metadata_only')) }), _jsx(ResourceGate, { resource: audit, t: t, what: "hub.audit.name", staleRef: staleRef, children: (data) => _jsx(AuditBody, { envelope: data, t: t }) })] });
}
function AuditBody({ envelope, t }) {
    const v = envelope.verification;
    const tampered = v.status === 'tampered' || v.ok === false;
    return _jsxs("div", { className: css.auditBody, "data-hub-tamper": tampered ? 'true' : 'false', children: [_jsxs("div", { className: tampered ? css.tamperBanner : css.intactBanner, role: tampered ? 'alert' : 'status', "data-hub-audit-banner": true, children: [_jsx("span", { className: css.bigStatus, children: t(K('hub.audit.state.' + v.status)) }), _jsxs("div", { children: [_jsx("strong", { children: tampered ? t(K('hub.audit.tamper_title')) : t(K('hub.audit.' + v.status)) }), _jsx("p", { children: tampered ? t(K('hub.audit.tamper_body')) : t(K('hub.audit.' + v.status + '_body')) })] })] }), _jsxs("dl", { className: css.statGrid, children: [_jsxs("div", { children: [_jsx("dt", { children: t(K('hub.audit.algorithm')) }), _jsx("dd", { children: _jsx("code", { children: envelope.algorithm }) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.audit.segments')) }), _jsx("dd", { children: v.segments })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.audit.records')) }), _jsx("dd", { children: v.records })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.audit.chained')) }), _jsx("dd", { "data-hub-audit-chained": true, children: v.chained })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.audit.unchained')) }), _jsx("dd", { "data-hub-audit-unchained": true, children: v.unchained })] })] }), _jsx("p", { className: css.mutedNote, children: t(K('hub.audit.checked_at'), { time: formatWhen(envelope.generatedAtMs) }) }), v.head ? _jsxs("dl", { className: css.metaGrid, children: [_jsxs("div", { children: [_jsx("dt", { children: t(K('hub.audit.head')) }), _jsx("dd", { title: v.head.hash, children: _jsxs("code", { children: [v.head.seq !== undefined ? 'seq ' + v.head.seq : '', " ", shortCommit(v.head.hash, 20)] }) })] }), v.anchorHead ? _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.audit.anchor')) }), _jsx("dd", { title: v.anchorHead.hash, children: _jsxs("code", { children: [v.anchorHead.seq !== undefined ? 'seq ' + v.anchorHead.seq : '', " ", shortCommit(v.anchorHead.hash, 20)] }) })] }) : null] }) : null, v.unchained > 0 ? _jsx("p", { className: css.warnNote, "data-hub-audit-unchained-warning": true, children: t(K('hub.audit.unchained_warning'), { count: v.unchained }) }) : null, v.issues.length > 0 ? _jsxs("div", { className: css.issueList, children: [_jsx("h5", { children: t(K('hub.audit.issues')) }), _jsx("ul", { children: v.issues.map((issue, index) => _jsxs("li", { "data-hub-audit-issue": issue.code, "data-issue-severity": issue.severity, className: issue.severity === 'tamper' ? css.issueTamper : css.issueWarning, children: [_jsxs("div", { children: [_jsx("strong", { children: t(K('hub.audit.severity.' + issue.severity)) }), " \u00B7 ", _jsx("code", { children: issue.code })] }), _jsx("p", { children: t(K('hub.audit.issue_location'), { segment: redactSensitiveText(issue.segment, 80), line: issue.line === undefined ? '—' : issue.line, seq: issue.seq === undefined ? '—' : issue.seq }) }), _jsx("p", { children: redactSensitiveText(issue.detail, 320) })] }, index)) })] }) : null, _jsxs("div", { className: css.trustBox, "data-hub-audit-limits": true, children: [_jsx("h5", { children: t(K('hub.audit.limits_title')) }), _jsxs("ul", { children: [_jsx("li", { children: t(K('hub.audit.limit_evident')) }), _jsx("li", { children: t(K('hub.audit.limit_local_anchor')) }), _jsx("li", { children: t(K('hub.audit.limit_rotation')) })] })] }), v.note ? _jsxs("p", { className: css.mutedNote, children: [t(K('hub.audit.server_note')), ": ", redactSensitiveText(v.note, 360)] }) : null] });
}
/* ------------------------------- Recovery: explicit, confirmed file rollback ------------------------------- */
function surfaceKey(surface, suffix) { return ['filesystem', 'shell', 'network', 'mcp'].includes(surface) ? 'hub.recovery.surface.' + surface + '.' + suffix : 'hub.recovery.surface.other.' + suffix; }
function RecoverySection({ t, scope, fetchImpl }) {
    const [selectorInput, setSelectorInput] = useState('');
    const [worktreeId, setWorktreeId] = useState(null);
    const [scopeError, setScopeError] = useState(false);
    const [scopeNotice, setScopeNotice] = useState(false);
    const recoveryScope = { sessionId: scope.sessionId, teamId: scope.teamId, ...(worktreeId === null ? {} : { worktreeId }) };
    const scopeKey = scope.sessionId + ':' + scope.teamId + ':recovery:' + (worktreeId === null ? 'primary' : 'worktree:' + worktreeId);
    const recovery = useHubResource(true, scopeKey, 0, signal => fetchRecoverySnapshot(recoveryScope, fetchImpl, signal));
    const staleRef = useRef(null);
    const feedbackRef = useRef(null);
    const [selectedIds, setSelectedIds] = useState([]);
    const [dialog, setDialog] = useState(false);
    const [forceAck, setForceAck] = useState(false);
    const [busy, setBusy] = useState(false);
    const [actionError, setActionError] = useState(null);
    const [outcome, setOutcome] = useState(null);
    const [feedback, setFeedback] = useState(null);
    // Never present a snapshot returned for another scope, even during the render before the new request starts.
    const matching = recovery.data !== null && (worktreeId === null
        ? recovery.data.scope.kind === 'primary' && recovery.data.scope.worktreeId === null
        : recovery.data.scope.kind === 'worktree' && recovery.data.scope.worktreeId === worktreeId);
    const data = matching ? recovery.data : null;
    const scopedResource = data === null && recovery.data !== null
        ? { ...recovery, data: null, error: null, loading: true, refreshing: true }
        : { ...recovery, data };
    const receipts = data?.receipts ?? [];
    const selectable = receipts.filter(selectableReceipt);
    const selected = selectable.filter(item => selectedIds.includes(item.id));
    const needsForce = selected.some(item => item.requiresForce);
    useEffect(() => {
        setSelectedIds([]);
        setDialog(false);
        setForceAck(false);
        setActionError(null);
        setOutcome(null);
        setFeedback(null);
    }, [worktreeId]);
    useEffect(() => {
        const valid = new Set((data?.receipts ?? []).filter(selectableReceipt).map(item => item.id));
        setSelectedIds(ids => ids.some(id => !valid.has(id)) ? ids.filter(id => valid.has(id)) : ids);
    }, [data]);
    useEffect(() => { if (feedback)
        feedbackRef.current?.focus(); }, [feedback]);
    function toggle(id) {
        if (busy)
            return;
        setSelectedIds(ids => ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]);
        setFeedback(null);
    }
    function applyScope(event) {
        event.preventDefault();
        if (busy)
            return;
        const normalized = normalizeWorktreeSelector(selectorInput);
        if (!normalized.ok) {
            setScopeError(true);
            return;
        }
        setScopeError(false);
        setSelectorInput(normalized.value ?? '');
        if (normalized.value === worktreeId) {
            setScopeNotice(false);
            recovery.retry();
            return;
        }
        setScopeNotice(true);
        setWorktreeId(normalized.value);
    }
    function clearScope() {
        if (busy)
            return;
        setSelectorInput('');
        setScopeError(false);
        if (worktreeId === null) {
            setScopeNotice(false);
            recovery.retry();
            return;
        }
        setScopeNotice(true);
        setWorktreeId(null);
    }
    function scopeLabel(id) {
        return id === null ? t(K('hub.recovery.modal.scope_primary')) : t(K('hub.recovery.modal.scope_worktree'), { id });
    }
    function openDialog() {
        if (selected.length === 0 || busy)
            return;
        setActionError(null);
        setForceAck(false);
        setDialog(true);
    }
    async function confirmRollback() {
        if (selected.length === 0 || (needsForce && !forceAck) || busy)
            return;
        setBusy(true);
        setActionError(null);
        const requestedWorktreeId = worktreeId;
        const requestedScope = { sessionId: scope.sessionId, teamId: scope.teamId, ...(requestedWorktreeId === null ? {} : { worktreeId: requestedWorktreeId }) };
        try {
            const response = await rollbackReceipts(requestedScope, selected.map(item => item.id), needsForce && forceAck, fetchImpl);
            setDialog(false);
            setOutcome({ ...response, worktreeId: requestedWorktreeId });
            setSelectedIds([]);
            const refused = response.result.results.filter(item => item.status === 'refused').length;
            const restored = response.result.results.filter(item => item.status === 'restored').length;
            setFeedback(response.result.ok && response.result.status === 'completed'
                ? { tone: 'success', message: t(K('hub.recovery.rollback.completed_summary'), { restored, unchanged: response.result.results.length - restored - refused, refused }) }
                : { tone: 'error', title: t(K('hub.recovery.rollback.refused_title')), message: t(K('hub.recovery.rollback.refused_summary'), { restored, refused }), code: response.result.code, detail: response.result.error ? redactSensitiveText(response.result.error, 240) : undefined });
            recovery.retry();
        }
        catch (cause) {
            setActionError(cause instanceof HubRequestError ? cause : new HubRequestError('rollback_failed', 'Rollback was not accepted'));
        }
        finally {
            setBusy(false);
        }
    }
    const status = data === null ? (recovery.error && recovery.data === null ? 'error' : 'loading') : recovery.error ? 'stale' : 'ready';
    const activeScopeId = worktreeId ?? 'primary';
    const activeLabel = worktreeId === null ? t(K('hub.recovery.scope.active_primary')) : t(K('hub.recovery.scope.active_worktree'), { id: worktreeId });
    const outcomeScope = outcome === null ? '' : scopeLabel(outcome.worktreeId);
    return _jsxs("section", { className: css.card, "data-hub-section": "recovery", "data-hub-recovery-worktree": activeScopeId, "data-hub-status": status, "aria-busy": recovery.refreshing || recovery.loading || busy, "aria-labelledby": "hub-recovery-title", children: [_jsxs("header", { className: css.sectionHead, children: [_jsxs("div", { children: [_jsx("p", { className: css.eyebrow, children: t(K('hub.recovery.eyebrow')) }), _jsx("h3", { id: "hub-recovery-title", children: t(K('hub.recovery.title')) }), _jsx("p", { className: css.subtitle, children: t(K('hub.recovery.subtitle')) })] }), _jsx("div", { className: css.headActions, children: _jsx("button", { type: "button", className: css.btn, "data-hub-action": "refresh-recovery", onClick: recovery.retry, disabled: recovery.refreshing || recovery.loading || busy || (recovery.data !== null && !matching), children: recovery.refreshing ? t(K('hub.refreshing')) : t(K('hub.refresh')) }) })] }), _jsx("p", { className: css.scopeNote, children: t(K('hub.recovery.manual_only')) }), _jsxs("form", { className: css.scopeForm, onSubmit: applyScope, noValidate: true, "data-hub-scope-form": true, children: [_jsxs("div", { className: css.scopeField, children: [_jsx("label", { htmlFor: "hub-recovery-worktree-input", children: t(K('hub.recovery.scope.selector_label')) }), _jsx("input", { id: "hub-recovery-worktree-input", type: "text", inputMode: "text", autoComplete: "off", spellCheck: false, value: selectorInput, placeholder: t(K('hub.recovery.scope.placeholder')), onChange: event => { setSelectorInput(event.target.value); if (scopeError)
                                    setScopeError(false); }, disabled: busy, "aria-invalid": scopeError ? true : undefined, "aria-describedby": "hub-recovery-scope-help", "data-hub-worktree-input": true }), _jsx("p", { id: "hub-recovery-scope-help", className: css.mutedNote, children: t(K('hub.recovery.scope.selector_help')) })] }), _jsx("p", { className: css.scopeAuth, children: t(K('hub.recovery.scope.authorization_note')) }), scopeError ? _jsx("p", { className: css.scopeError, role: "alert", "data-hub-scope-error": true, children: t(K('hub.recovery.scope.invalid')) }) : null, _jsxs("div", { className: css.scopeActions, children: [_jsx("button", { type: "submit", className: css.btnPrimary, "data-hub-action": "apply-recovery-scope", disabled: busy, children: t(K('hub.recovery.scope.apply')) }), _jsx("button", { type: "button", className: css.btn, "data-hub-action": "clear-recovery-scope", onClick: clearScope, disabled: busy || (worktreeId === null && selectorInput === ''), children: t(K('hub.recovery.scope.clear')) })] })] }), _jsxs("div", { className: worktreeId === null ? css.scopeBarPrimary : css.scopeBarWorktree, role: "status", "data-hub-active-scope": activeScopeId, "aria-live": "polite", children: [_jsx("strong", { children: activeLabel }), worktreeId !== null ? _jsx("span", { children: t(K('hub.recovery.scope.unverified')) }) : _jsx("span", { children: t(K('hub.recovery.scope.primary_help')) })] }), scopeNotice ? _jsx("p", { className: css.infoBanner, role: "status", "data-hub-scope-changed": true, children: t(K('hub.recovery.scope.changed')) }) : null, _jsx(ResourceGate, { resource: scopedResource, t: t, what: "hub.recovery.name", staleRef: staleRef, children: (snapshot) => _jsx(RecoveryBody, { snapshot: snapshot, t: t, selectedIds: selectedIds, toggle: toggle }) }), data ? _jsxs("div", { className: css.rollbackBar, children: [_jsxs("div", { children: [_jsx("strong", { children: t(K('hub.recovery.selected'), { count: selected.length }) }), _jsx("p", { className: css.mutedNote, children: t(K('hub.recovery.selected_help')) })] }), _jsx("button", { type: "button", className: css.btnDanger, "data-hub-action": "open-rollback", onClick: openDialog, disabled: selected.length === 0 || busy, children: t(K('hub.recovery.rollback.open')) })] }) : null, _jsx(FeedbackView, { value: feedback, t: t, focusRef: feedbackRef }), outcome ? _jsxs("div", { className: outcome.result.status === 'completed' ? css.outcomeOk : css.outcomeRefused, role: outcome.result.status === 'completed' ? 'status' : 'alert', "data-hub-rollback-result": true, "data-rollback-status": outcome.result.status, "data-rollback-http": outcome.httpStatus, "data-hub-outcome-scope": outcome.worktreeId ?? 'primary', children: [_jsxs("h5", { children: [t(K('hub.recovery.outcome.title')), " \u00B7 ", t(K('hub.recovery.outcome.status.' + outcome.result.status))] }), _jsx("p", { className: css.mutedNote, "data-hub-outcome-scope-note": true, children: t(K('hub.recovery.outcome.scope'), { scope: outcomeScope }) }), outcome.result.code ? _jsxs("p", { children: [_jsx("code", { children: outcome.result.code }), " ", outcome.result.error ? redactSensitiveText(outcome.result.error, 260) : ''] }) : null, outcome.result.results.length > 0 ? _jsx("ul", { className: css.outcomeList, children: outcome.result.results.map(item => _jsxs("li", { "data-hub-outcome-receipt": item.receiptId, "data-outcome-status": item.status, children: [_jsx("strong", { children: t(K('hub.recovery.outcome.item.' + item.status)) }), " \u00B7 ", _jsx("code", { children: item.receiptId }), item.code ? _jsxs(_Fragment, { children: [" \u00B7 ", _jsx("code", { children: item.code })] }) : null, item.message ? _jsx("p", { children: redactSensitiveText(item.message, 220) }) : null] }, item.receiptId)) }) : null, _jsx("p", { className: css.mutedNote, children: t(K('hub.recovery.outcome.boundary')) })] }) : null, _jsx(Modal, { open: dialog, onClose: () => { if (!busy)
                    setDialog(false); }, title: t(K('hub.recovery.modal.title')), closeLabel: t(K('hub.close')), description: t(K('hub.recovery.modal.description')), className: css.modal + ' ' + theme.porcelainScope, footer: _jsxs(_Fragment, { children: [_jsx("button", { type: "button", className: css.btn, "data-modal-autofocus": true, "data-hub-action": "rollback-cancel", onClick: () => setDialog(false), disabled: busy, children: t(K('hub.cancel')) }), _jsx("button", { type: "button", className: css.btnDanger, "data-hub-action": "rollback-confirm", onClick: () => void confirmRollback(), disabled: busy || selected.length === 0 || (needsForce && !forceAck), children: busy ? t(K('hub.recovery.rollback.busy')) : t(K('hub.recovery.rollback.confirm')) })] }), children: _jsxs("div", { className: css.dialogBody, "data-hub-dialog": "rollback", "data-hub-dialog-host": "dsh-ui-primitives", "data-hub-dialog-scope": worktreeId ?? 'primary', children: [_jsx("p", { className: css.scopeNote, "data-hub-dialog-scope-note": true, children: t(K('hub.recovery.modal.scope'), { scope: scopeLabel(worktreeId) }) }), _jsx("p", { children: t(K('hub.recovery.modal.overwrite_warning')) }), _jsx("ul", { className: css.dialogList, children: selected.map(item => _jsxs("li", { children: [_jsx("strong", { children: t(K('hub.recovery.operation.' + item.operation)) }), " ", _jsx("code", { children: redactSensitiveText(item.target, 180) }), _jsxs("span", { children: [t(K('hub.recovery.status.' + item.status)), item.requiresForce ? ' · ' + t(K('hub.recovery.force_required')) : ''] })] }, item.id)) }), _jsx("p", { className: css.warnNote, children: t(K('hub.recovery.modal.files_only')) }), needsForce ? _jsxs("label", { className: css.forceCheck, "data-hub-force-label": true, children: [_jsx("input", { type: "checkbox", "data-hub-force": true, checked: forceAck, onChange: event => setForceAck(event.target.checked), disabled: busy }), _jsx("span", { children: t(K('hub.recovery.modal.force_ack')) })] }) : null, _jsx("p", { className: css.mutedNote, children: t(K('hub.recovery.modal.no_auto')) }), actionError ? _jsxs("div", { className: css.inlineError, role: "alert", "data-hub-rollback-error": true, "data-hub-error-code": actionError.code, children: [_jsx("strong", { children: errorText(actionError, t).title }), _jsx("p", { children: errorText(actionError, t).detail }), _jsx("p", { children: t(K('hub.recovery.rollback.uncertain')) }), _jsx("p", { children: t(K('hub.recovery.outcome.unknown_boundary')) }), _jsx("code", { className: css.codeTag, children: actionError.code })] }) : null] }) })] });
}
function RecoveryBody({ snapshot, t, selectedIds, toggle }) {
    const journalTone = snapshot.journal.status === 'corrupt' ? css.inlineError : css.infoBanner;
    return _jsxs("div", { className: css.recoveryBody, "data-hub-recovery-scope": snapshot.scope.kind, "data-hub-journal-status": snapshot.journal.status, children: [_jsxs("div", { className: css.recoveryTop, children: [_jsxs("div", { children: [_jsx("span", { className: css.pill, children: snapshot.scope.kind === 'worktree' ? t(K('hub.recovery.scope.worktree')) : t(K('hub.recovery.scope.primary')) }), snapshot.scope.worktreeId ? _jsx("code", { children: snapshot.scope.worktreeId }) : null] }), _jsx("span", { className: css.pillMuted, "data-hub-journal": snapshot.journal.status, children: t(K('hub.recovery.journal.' + snapshot.journal.status)) })] }), snapshot.scope.root ? _jsxs("p", { className: css.scopeRoot, "data-hub-recovery-root": true, children: [_jsxs("span", { children: [t(K('hub.recovery.scope.root_label')), ":"] }), " ", _jsx("code", { children: redactSensitiveText(snapshot.scope.root, 240) })] }) : null, _jsx("p", { className: css.bodyNote, children: snapshot.scope.kind === 'worktree' ? t(K('hub.recovery.scope.worktree_help')) : t(K('hub.recovery.scope.primary_help')) }), _jsxs("div", { className: journalTone, role: snapshot.journal.status === 'corrupt' ? 'alert' : 'status', "data-hub-journal-notice": true, children: [_jsx("strong", { children: t(K('hub.recovery.journal.' + snapshot.journal.status + '_title')) }), _jsx("p", { children: snapshot.journal.status === 'corrupt' ? t(K('hub.recovery.journal.corrupt_body')) : snapshot.journal.status === 'empty' ? t(K('hub.recovery.journal.empty_body')) : t(K('hub.recovery.journal.valid_body')) }), snapshot.journal.reason ? _jsx("p", { className: css.feedbackDetail, children: redactSensitiveText(snapshot.journal.reason, 260) }) : null, _jsx("p", { className: css.mutedNote, children: t(K('hub.recovery.journal.meta'), { generation: snapshot.journal.generation, count: snapshot.journal.receiptCount, digest: shortCommit(snapshot.journal.revisionDigest, 16), pending: snapshot.journal.pendingReceiptIds.length }) })] }), !snapshot.hooksInstalled ? _jsx("p", { className: css.warnNote, "data-hub-hooks-warning": true, children: t(K('hub.recovery.hooks_warning')) }) : null, snapshot.unconfirmedReceiptIds.length > 0 || snapshot.journal.pendingReceiptIds.length > 0 ? _jsxs("div", { className: css.warnBox, "data-hub-pending-warning": true, children: [_jsx("strong", { children: t(K('hub.recovery.pending_title')) }), _jsx("p", { children: t(K('hub.recovery.pending_body'), { pending: snapshot.journal.pendingReceiptIds.length, unconfirmed: snapshot.unconfirmedReceiptIds.length }) })] }) : null, _jsxs("div", { className: css.managedLine, children: [_jsxs("span", { children: [t(K('hub.recovery.managed_tools')), ":"] }), snapshot.managedTools.length > 0 ? snapshot.managedTools.map(tool => _jsx("code", { children: tool }, tool)) : _jsx("span", { children: "\u2014" })] }), _jsxs("section", { className: css.subCard, "aria-labelledby": "hub-receipts-title", children: [_jsx("div", { className: css.subHead, children: _jsx("h5", { id: "hub-receipts-title", children: t(K('hub.recovery.receipts.title'), { count: snapshot.receipts.length }) }) }), snapshot.receipts.length === 0 ? _jsx("p", { className: css.emptyBox, "data-hub-receipts-empty": true, children: t(K('hub.recovery.receipts.empty')) }) : _jsx("div", { className: css.receiptList, children: snapshot.receipts.map(receipt => {
                            const can = selectableReceipt(receipt);
                            return _jsxs("article", { className: css.receiptCard, "data-hub-receipt": receipt.id, "data-receipt-status": receipt.status, "data-receipt-operation": receipt.operation, "data-receipt-restore": receipt.restoreAvailable ? 'available' : 'unavailable', "data-receipt-force": receipt.requiresForce ? 'true' : 'false', children: [_jsxs("header", { className: css.receiptHead, children: [_jsxs("div", { children: [_jsx("span", { className: css.opBadge, "data-op": receipt.operation, children: t(K('hub.recovery.operation.' + receipt.operation)) }), _jsx("code", { className: css.targetPath, children: redactSensitiveText(receipt.target, 240) })] }), _jsx("span", { className: css.statusBadge, "data-status": receipt.status, children: t(K('hub.recovery.status.' + receipt.status)) })] }), _jsxs("p", { className: css.mutedNote, children: [t(K('hub.recovery.receipt_id')), ": ", _jsx("code", { children: receipt.id }), " \u00B7 ", t(K('hub.recovery.restore_count'), { count: receipt.restoreCount })] }), _jsxs("dl", { className: css.metaGrid, children: [_jsxs("div", { children: [_jsx("dt", { children: t(K('hub.recovery.pre_image')) }), _jsx("dd", { "data-hub-pre-image": true, children: receiptImageLabel(receipt.preImage) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.recovery.baseline')) }), _jsx("dd", { "data-hub-baseline": receiptBaseline(receipt), children: t(K('hub.recovery.baseline.' + receiptBaseline(receipt))) })] }), _jsxs("div", { children: [_jsx("dt", { children: t(K('hub.recovery.updated')) }), _jsx("dd", { children: formatWhen(receipt.updatedAt) })] })] }), receipt.status === 'unknown' ? _jsx("p", { className: css.warnNote, "data-hub-unconfirmed": true, children: t(K('hub.recovery.unconfirmed')) }) : null, receipt.status === 'pending' ? _jsx("p", { className: css.inlineError, role: "note", children: t(K('hub.recovery.in_flight')) }) : null, receipt.requiresForce && can ? _jsx("p", { className: css.warnNote, "data-hub-receipt-force-warning": true, children: t(K('hub.recovery.force_warning')) }) : null, receipt.unknownReason ? _jsxs("p", { className: css.mutedNote, children: [t(K('hub.recovery.unknown_reason')), ": ", redactSensitiveText(receipt.unknownReason, 240)] }) : null, receipt.note ? _jsxs("p", { className: css.mutedNote, children: [t(K('hub.recovery.note')), ": ", redactSensitiveText(receipt.note, 240)] }) : null, can ? _jsxs("label", { className: css.receiptCheck, children: [_jsx("input", { type: "checkbox", "data-hub-select-receipt": receipt.id, checked: selectedIds.includes(receipt.id), onChange: () => toggle(receipt.id) }), _jsx("span", { children: t(K('hub.recovery.select_receipt')) })] }) : _jsx("p", { className: css.mutedNote, "data-hub-not-selectable": true, children: t(K('hub.recovery.not_selectable.' + (receipt.status === 'pending' ? 'pending' : receipt.status === 'rolled_back' ? 'rolled_back' : 'unavailable'))) })] }, receipt.id);
                        }) })] }), _jsxs("section", { className: css.subCard, "data-hub-boundary": true, children: [_jsx("h5", { children: t(K('hub.recovery.boundary.title')) }), _jsx("p", { className: css.bodyNote, children: t(K('hub.recovery.boundary.files_only')) }), _jsx("ul", { className: css.surfaceList, children: snapshot.classifications.map(row => _jsxs("li", { className: row.tracked && row.reversible && row.rollbackAvailable ? css.surfaceTracked : css.surfaceRefused, "data-hub-surface": row.surface, "data-surface-tracked": row.tracked, "data-surface-reversible": row.reversible, "data-surface-rollback": row.rollbackAvailable, children: [_jsxs("div", { children: [_jsx("strong", { children: t(K(surfaceKey(row.surface, 'title'))) }), _jsx("p", { children: t(K(surfaceKey(row.surface, 'body'))) }), !['filesystem', 'shell', 'network', 'mcp'].includes(row.surface) ? _jsxs("p", { className: css.mutedNote, children: [t(K('hub.recovery.surface.other_label')), ": ", redactSensitiveText(row.surface, 80)] }) : null, row.reason ? _jsx("p", { className: css.mutedNote, children: redactSensitiveText(row.reason, 220) }) : null] }), _jsxs("div", { className: css.surfaceBadges, children: [_jsx("span", { className: css.pillMuted, children: row.tracked ? t(K('hub.recovery.boundary.tracked')) : t(K('hub.recovery.boundary.untracked')) }), _jsx("span", { className: css.pillMuted, children: row.reversible ? t(K('hub.recovery.boundary.reversible')) : t(K('hub.recovery.boundary.not_reversible')) }), row.rollbackAvailable ? null : _jsx("span", { className: css.refuseBadge, "data-hub-no-rollback": true, children: t(K('hub.recovery.boundary.no_rollback')) })] })] }, row.surface)) }), _jsx("p", { className: css.mutedNote, children: t(K('hub.recovery.boundary.unsafe_note')) }), _jsx("p", { className: css.warnNote, "data-hub-unobserved-warning": true, children: t(K('hub.recovery.boundary.unobserved_note')) }), snapshot.boundary.statement ? _jsxs("p", { className: css.mutedNote, children: [t(K('hub.recovery.boundary.server_statement')), ": ", redactSensitiveText(snapshot.boundary.statement, 360)] }) : null] }), _jsxs("div", { className: css.advisoryGrid, children: [_jsxs("section", { className: css.subCard, "data-hub-checkpoint": snapshot.checkpoint.status, children: [_jsx("h5", { children: t(K('hub.recovery.checkpoint.title')) }), _jsx("p", { children: _jsx("span", { className: css.pillMuted, children: t(K('hub.recovery.checkpoint.' + snapshot.checkpoint.status)) }) }), _jsx("p", { className: css.bodyNote, children: t(K('hub.recovery.checkpoint.body')) }), snapshot.checkpoint.reason ? _jsx("p", { className: css.mutedNote, children: redactSensitiveText(snapshot.checkpoint.reason, 220) }) : null, snapshot.checkpoint.generation !== undefined ? _jsx("p", { className: css.mutedNote, children: t(K('hub.recovery.checkpoint.meta'), { generation: snapshot.checkpoint.generation }) }) : null] }), _jsxs("section", { className: css.subCard, "data-hub-git-checkpoints": snapshot.gitCheckpoints.status, children: [_jsx("h5", { children: t(K('hub.recovery.git.title')) }), _jsx("p", { children: _jsx("span", { className: css.pillMuted, children: t(K('hub.recovery.git.' + snapshot.gitCheckpoints.status)) }) }), _jsx("p", { className: css.bodyNote, children: t(K('hub.recovery.git.body')) }), snapshot.gitCheckpoints.reason ? _jsx("p", { className: css.mutedNote, children: redactSensitiveText(snapshot.gitCheckpoints.reason, 220) }) : null, snapshot.gitCheckpoints.entries.length > 0 ? _jsx("ul", { className: css.compactList, children: snapshot.gitCheckpoints.entries.map((entry, index) => _jsxs("li", { children: [_jsx("code", { children: entry.worktreeId }), " \u00B7 ", _jsx("code", { title: entry.commit, children: shortCommit(entry.commit, 12) }), " \u00B7 ", t(K(entry.committed ? 'hub.recovery.git.committed' : 'hub.recovery.git.not_committed'))] }, index)) }) : null, _jsx("p", { className: css.mutedNote, children: t(K('hub.recovery.git.advisory')) })] })] }), snapshot.note ? _jsxs("p", { className: css.mutedNote, children: [t(K('hub.audit.server_note')), ": ", redactSensitiveText(snapshot.note, 300)] }) : null] });
}
export function OperationsHubPanel({ sessionId, teamId, active, t, fetchImpl = fetch, pollMs = DEFAULT_HUB_POLL_MS }) {
    if (!active)
        return null;
    const scope = { sessionId, teamId };
    return _jsxs("div", { className: css.hub + ' ' + theme.porcelainScope, "data-operations-hub": true, "data-hub-scope": teamId, children: [_jsxs("header", { className: css.hubHead, children: [_jsx("p", { className: css.eyebrow, children: t(K('hub.eyebrow')) }), _jsx("h3", { children: t(K('hub.title')) }), _jsx("p", { className: css.subtitle, children: t(K('hub.subtitle')) })] }), _jsx(QueueSection, { t: t, scope: scope, fetchImpl: fetchImpl, pollMs: pollMs }), _jsx(InsightsSection, { t: t, scope: scope, fetchImpl: fetchImpl, pollMs: pollMs }), _jsx(AuditSection, { t: t, scope: scope, fetchImpl: fetchImpl, pollMs: pollMs }), _jsx(RecoverySection, { t: t, scope: scope, fetchImpl: fetchImpl })] });
}
