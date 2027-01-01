import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Chronological activity replay with filters, keyboard-steppable viewer, bounded paging and real text exports. */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import css from './V05Surfaces.module.css';
import { fetchReplayExport, fetchReplayPage } from "./v05-api.js";
import { boundedJson, downloadTextFile, formatClock, formatDateTime, intlLocale, replayKindLabel, v05ErrorText } from "./v05-model.js";
import { v05Translator } from "./v05-locales.js";
const KINDS = ['task', 'attempt', 'decision', 'lifecycle', 'message', 'trace'];
const PAGE_LIMIT = 25;
const INITIAL = { kinds: [] };
const EXPORTS = ['json', 'jsonl', 'markdown'];
function localDateInput(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
function parseLocalInput(value) {
    if (value.trim() === '')
        return undefined;
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
}
function canonicalKinds(selected) { return KINDS.filter(kind => selected.has(kind)); }
export function ReplayPanel({ workspaceSessionId, teamId, lifecycleState, locale }) {
    const tr = v05Translator(locale);
    const baseId = useId();
    const [selectedKinds, setSelectedKinds] = useState(new Set());
    const [fromText, setFromText] = useState('');
    const [toText, setToText] = useState('');
    const [taskText, setTaskText] = useState('');
    const [memberText, setMemberText] = useState('');
    const [queryText, setQueryText] = useState('');
    const [applied, setApplied] = useState(INITIAL);
    const [filterError, setFilterError] = useState(undefined);
    const [offset, setOffset] = useState(0);
    const [nonce, setNonce] = useState(0);
    const [result, setResult] = useState(undefined);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(undefined);
    const [step, setStep] = useState(0);
    const [exporting, setExporting] = useState(undefined);
    const [exportNotice, setExportNotice] = useState(undefined);
    const viewerRef = useRef(null);
    useEffect(() => {
        setSelectedKinds(new Set());
        setFromText('');
        setToText('');
        setTaskText('');
        setMemberText('');
        setQueryText('');
        setApplied(INITIAL);
        setFilterError(undefined);
        setOffset(0);
        setResult(undefined);
        setStep(0);
        setExportNotice(undefined);
    }, [workspaceSessionId, teamId]);
    useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        setError(undefined);
        const query = { ...(applied.kinds.length === 0 ? {} : { kinds: applied.kinds }), ...(applied.from === undefined ? {} : { from: applied.from }), ...(applied.to === undefined ? {} : { to: applied.to }), ...(applied.taskId === undefined ? {} : { taskId: applied.taskId }), ...(applied.member === undefined ? {} : { member: applied.member }), ...(applied.q === undefined ? {} : { q: applied.q }), limit: PAGE_LIMIT, offset, signal: controller.signal };
        fetchReplayPage(workspaceSessionId, teamId, query).then(next => {
            if (controller.signal.aborted)
                return;
            const events = [...next.events].sort((a, b) => a.at - b.at).map((event, index) => ({ event, index }));
            const stable = events.sort((a, b) => a.event.at - b.event.at || a.index - b.index).map(item => item.event);
            setResult({ ...next, events: stable });
            setStep(0);
            setLoading(false);
        }).catch((reason) => { if (controller.signal.aborted || reason?.name === 'AbortError')
            return; setError(v05ErrorText(reason, locale)); setLoading(false); });
        return () => controller.abort();
    }, [workspaceSessionId, teamId, applied, offset, nonce, locale]);
    const events = result?.events ?? [];
    const currentIndex = events.length === 0 ? 0 : Math.min(Math.max(step, 0), events.length - 1);
    const current = events[currentIndex];
    const diagnosticsWarnings = Array.isArray(result?.diagnostics?.warnings) ? result.diagnostics.warnings.filter((item) => typeof item === 'string') : [];
    const traceTruncated = result?.diagnostics?.trace?.truncated === true;
    const readOnly = result?.readOnly ?? lifecycleState !== 'live';
    const rawData = useMemo(() => current === undefined ? undefined : boundedJson(current.data, 14000), [current]);
    function toggleKind(kind) { setSelectedKinds(previous => { const next = new Set(previous); if (next.has(kind))
        next.delete(kind);
    else
        next.add(kind); return next; }); }
    function applyFilters(event) {
        event.preventDefault();
        const from = parseLocalInput(fromText);
        const to = parseLocalInput(toText);
        if (from === null || to === null) {
            setFilterError(tr('rp.invalidDate'));
            return;
        }
        if (from !== undefined && to !== undefined && from > to) {
            setFilterError(tr('rp.invalidRange'));
            return;
        }
        const taskId = taskText.trim();
        const member = memberText.trim();
        const q = queryText.trim();
        setFilterError(undefined);
        setExportNotice(undefined);
        setApplied({ kinds: canonicalKinds(selectedKinds), ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }), ...(taskId === '' ? {} : { taskId }), ...(member === '' ? {} : { member }), ...(q === '' ? {} : { q }) });
        setOffset(0);
    }
    function resetFilters() {
        setSelectedKinds(new Set());
        setFromText('');
        setToText('');
        setTaskText('');
        setMemberText('');
        setQueryText('');
        setFilterError('');
        setFilterError(undefined);
        setApplied(INITIAL);
        setOffset(0);
        setExportNotice(undefined);
        setNonce(value => value + 1);
    }
    function move(delta) { setStep(Math.min(events.length - 1, Math.max(0, currentIndex + delta))); }
    function onViewerKeyDown(event) {
        if (events.length === 0)
            return;
        if (event.key === 'ArrowLeft') {
            event.preventDefault();
            move(-1);
        }
        else if (event.key === 'ArrowRight') {
            event.preventDefault();
            move(1);
        }
        else if (event.key === 'Home') {
            event.preventDefault();
            setStep(0);
        }
        else if (event.key === 'End') {
            event.preventDefault();
            setStep(events.length - 1);
        }
    }
    async function exportReplay(format) {
        if (exporting !== undefined)
            return;
        setExporting(format);
        setExportNotice(undefined);
        try {
            const download = await fetchReplayExport(workspaceSessionId, teamId, format, { ...(applied.kinds.length === 0 ? {} : { kinds: applied.kinds }), ...(applied.from === undefined ? {} : { from: applied.from }), ...(applied.to === undefined ? {} : { to: applied.to }), ...(applied.taskId === undefined ? {} : { taskId: applied.taskId }), ...(applied.member === undefined ? {} : { member: applied.member }), ...(applied.q === undefined ? {} : { q: applied.q }) });
            downloadTextFile(download.fileName, download.text, download.contentType);
            const count = download.events ?? '—';
            setExportNotice({ tone: 'info', text: download.truncated === true ? tr('rp.exportedTrunc', { events: count }) : tr('rp.exported', { name: download.fileName, events: count }) });
        }
        catch (reason) {
            setExportNotice({ tone: 'error', text: v05ErrorText(reason, locale) });
        }
        finally {
            setExporting(undefined);
        }
    }
    return _jsxs("section", { className: css.surface, "data-panel": "replay", "aria-label": tr('rp.title'), children: [_jsxs("header", { className: css.surfaceHead, children: [_jsxs("div", { children: [_jsx("h3", { className: css.surfaceTitle, children: tr('rp.title') }), _jsx("p", { className: css.subtitle, children: tr('rp.subtitle') })] }), _jsx("div", { className: css.headActions, children: _jsx("button", { type: "button", className: css.button, onClick: () => setNonce(value => value + 1), disabled: loading, "data-rp-refresh": true, children: tr('refresh') }) })] }), readOnly && _jsx("div", { className: css.readOnly, "data-replay-readonly": true, children: tr('rp.readOnly') }), _jsxs("form", { className: css.replayFilters, onSubmit: applyFilters, "aria-label": tr('rp.applyFilters'), children: [_jsxs("fieldset", { className: css.kindFieldset, children: [_jsx("legend", { className: css.label, children: tr('rp.kindsLabel') }), _jsx("div", { className: css.kindChips, children: KINDS.map(kind => _jsxs("button", { type: "button", className: css.kindChip, "aria-pressed": selectedKinds.has(kind), "data-active": selectedKinds.has(kind), onClick: () => toggleKind(kind), "data-rp-kind": kind, children: [_jsx("span", { className: css.kindDot, "aria-hidden": "true" }), replayKindLabel(locale, kind)] }, kind)) })] }), _jsxs("div", { className: css.filterGrid, children: [_jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: tr('rp.from') }), _jsx("input", { className: css.input, type: "datetime-local", step: 1, value: fromText, onChange: event => setFromText(event.target.value), "data-rp-from": true })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: tr('rp.to') }), _jsx("input", { className: css.input, type: "datetime-local", step: 1, value: toText, onChange: event => setToText(event.target.value), "data-rp-to": true })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: tr('rp.taskLabel') }), _jsx("input", { className: css.input, value: taskText, maxLength: 80, placeholder: tr('rp.taskPlaceholder'), onChange: event => setTaskText(event.target.value), "data-rp-task": true })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: tr('rp.memberLabel') }), _jsx("input", { className: css.input, value: memberText, maxLength: 80, placeholder: tr('rp.memberPlaceholder'), onChange: event => setMemberText(event.target.value), "data-rp-member": true })] }), _jsxs("label", { className: css.field + ' ' + css.filterWide, children: [_jsx("span", { className: css.label, children: tr('rp.queryLabel') }), _jsx("input", { className: css.input, type: "search", value: queryText, maxLength: 200, placeholder: tr('rp.queryPlaceholder'), onChange: event => setQueryText(event.target.value), "data-rp-query": true })] })] }), _jsx("p", { className: css.hint, children: tr('rp.dateHint') }), filterError !== undefined && _jsx("p", { className: css.errorAlert, role: "alert", "data-rp-filter-error": true, children: filterError }), _jsxs("div", { className: css.formActions, children: [_jsx("button", { type: "submit", className: css.buttonPrimary, "data-rp-apply": true, children: tr('rp.applyFilters') }), _jsx("button", { type: "button", className: css.button, onClick: resetFilters, "data-rp-reset": true, children: tr('rp.resetFilters') })] })] }), _jsxs("div", { className: css.exportBar, children: [_jsxs("div", { className: css.exportGroup, children: [_jsx("span", { className: css.label, children: tr('rp.exportLabel') }), _jsx("div", { className: css.inlineActions, children: EXPORTS.map(format => _jsx("button", { type: "button", className: css.button, onClick: () => { void exportReplay(format); }, disabled: exporting !== undefined, "aria-busy": exporting === format, "data-rp-export": format, children: exporting === format ? tr('rp.exporting') : tr('rp.export', { format: format === 'markdown' ? 'Markdown' : format.toUpperCase() }) }, format)) })] }), _jsx("span", { className: css.hint, children: tr('rp.exportHint') }), exportNotice !== undefined && _jsx("p", { className: exportNotice.tone === 'error' ? css.errorAlert : css.success, role: exportNotice.tone === 'error' ? 'alert' : 'status', "data-rp-export-notice": true, children: exportNotice.text })] }), error !== undefined && _jsxs("div", { className: css.errorAlert, role: "alert", children: [_jsx("span", { "data-rp-error": true, children: error }), _jsx("button", { type: "button", className: css.button, onClick: () => setNonce(value => value + 1), children: tr('retry') })] }), (diagnosticsWarnings.length > 0 || traceTruncated) && _jsxs("div", { className: css.warnings, role: "status", "data-rp-warnings": true, children: [traceTruncated && _jsx("p", { children: tr('rp.traceTruncated') }), diagnosticsWarnings.map((warning, index) => _jsx("p", { children: warning }, index))] }), loading && result === undefined ? _jsx("p", { className: css.loading, role: "status", "aria-busy": "true", children: tr('loading') }) : result !== undefined && _jsxs(_Fragment, { children: [_jsxs("div", { className: css.replaySummary, children: [_jsx("p", { className: css.countLine, "data-rp-results": true, "aria-live": "polite", children: tr('rp.results', { shown: events.length, total: result.total }) }), result.total > 0 && _jsx("span", { className: css.pill, "data-tone": "info", "data-rp-step": true, children: tr('rp.step', { current: events.length === 0 ? 0 : currentIndex + 1, total: events.length }) })] }), events.length === 0 ? (result.total === 0 ? _jsxs("div", { className: css.empty, "data-rp-empty": true, children: [_jsx("strong", { children: result.filters.q === null && result.filters.kinds === null && result.filters.from === null && result.filters.to === null && result.filters.taskId === null && result.filters.member === null ? tr('rp.empty.title') : tr('rp.noResults') }), result.filters.q === null && result.filters.kinds === null && result.filters.from === null && result.filters.to === null && result.filters.taskId === null && result.filters.member === null && _jsx("p", { children: tr('rp.empty.body') })] }) : _jsx("div", { className: css.empty, "data-rp-empty": true, children: _jsx("strong", { children: tr('rp.noResults') }) })) : _jsxs(_Fragment, { children: [_jsxs("div", { className: css.replayLayout, children: [_jsx("ol", { className: css.eventList, "aria-label": tr('rp.title'), children: events.map((event, index) => _jsx("li", { children: _jsxs("button", { type: "button", className: css.eventRow, "aria-current": index === currentIndex ? 'step' : undefined, "data-active": index === currentIndex, onClick: () => setStep(index), "data-rp-event": event.id, "data-event-kind": event.kind, children: [_jsxs("span", { className: css.eventRowHead, children: [_jsx("span", { className: css.pill, "data-tone": event.kind === 'trace' ? 'neutral' : event.kind === 'lifecycle' ? 'info' : event.kind === 'message' ? 'success' : 'neutral', children: replayKindLabel(locale, event.kind) }), _jsx("time", { className: css.monoTime, dateTime: new Date(event.at).toISOString(), children: formatClock(event.at, locale) })] }), _jsx("span", { className: css.eventRowSummary, children: event.summary }), _jsxs("span", { className: css.eventRowMeta, children: [event.member !== undefined && _jsx("span", { children: event.member }), event.taskId !== undefined && _jsx("span", { children: event.taskId })] })] }) }, event.id)) }), _jsx("div", { className: css.replayViewer, ref: viewerRef, tabIndex: 0, role: "region", "aria-label": tr('rp.step', { current: currentIndex + 1, total: events.length }), onKeyDown: onViewerKeyDown, "data-rp-viewer": true, "data-current-event": current?.id, children: current !== undefined && _jsxs(_Fragment, { children: [_jsxs("div", { className: css.viewerTop, children: [_jsx("span", { className: css.countLine, children: tr('rp.step', { current: currentIndex + 1, total: events.length }) }), _jsxs("div", { className: css.stepper, role: "group", "aria-label": tr('rp.title'), children: [_jsx("button", { type: "button", className: css.button, disabled: currentIndex === 0, onClick: () => setStep(0), "aria-label": tr('rp.first'), title: tr('rp.first'), "data-rp-step-first": true, children: "\u23EE" }), _jsx("button", { type: "button", className: css.button, disabled: currentIndex === 0, onClick: () => move(-1), "aria-label": tr('rp.prev'), title: tr('rp.prev'), "data-rp-step-prev": true, children: "\u25C0" }), _jsx("button", { type: "button", className: css.button, disabled: currentIndex >= events.length - 1, onClick: () => move(1), "aria-label": tr('rp.next'), title: tr('rp.next'), "data-rp-step-next": true, children: "\u25B6" }), _jsx("button", { type: "button", className: css.button, disabled: currentIndex >= events.length - 1, onClick: () => setStep(events.length - 1), "aria-label": tr('rp.last'), title: tr('rp.last'), "data-rp-step-last": true, children: "\u23ED" })] })] }), _jsxs("div", { className: css.viewerCard, "aria-live": "polite", children: [_jsxs("div", { className: css.viewerTitleRow, children: [_jsx("span", { className: css.pill, "data-tone": "info", "data-rp-current-kind": current.kind, children: replayKindLabel(locale, current.kind) }), _jsx("code", { className: css.actionCode, "data-rp-action": true, children: current.action })] }), _jsx("p", { className: css.viewerSummary, children: current.summary }), _jsxs("dl", { className: css.viewerFacts, children: [_jsxs("div", { children: [_jsx("dt", { children: tr('rp.eventAt') }), _jsx("dd", { children: _jsx("time", { dateTime: new Date(current.at).toISOString(), children: formatDateTime(current.at, locale) }) })] }), _jsxs("div", { children: [_jsx("dt", { children: tr('rp.eventKind') }), _jsx("dd", { children: replayKindLabel(locale, current.kind) })] }), current.member !== undefined && _jsxs("div", { children: [_jsx("dt", { children: tr('rp.eventMember') }), _jsx("dd", { children: current.member })] }), current.taskId !== undefined && _jsxs("div", { children: [_jsx("dt", { children: tr('rp.eventTask') }), _jsx("dd", { children: current.taskId })] }), current.attempt !== undefined && _jsxs("div", { children: [_jsx("dt", { children: tr('rp.eventAttempt') }), _jsx("dd", { children: current.attempt })] })] }), _jsxs("details", { className: css.rawDetails, "data-rp-details": true, children: [_jsx("summary", { children: tr('rp.showDetails') }), _jsx("p", { className: css.hint, children: tr('rp.details') }), rawData !== undefined && _jsxs(_Fragment, { children: [_jsx("pre", { className: css.previewText, "data-rp-json": true, children: rawData.text }), rawData.truncated && _jsx("p", { className: css.hint, children: tr('rp.jsonTruncated') })] })] })] })] }) })] }), _jsxs("div", { className: css.pager, children: [_jsx("button", { type: "button", className: css.button, disabled: offset <= 0 || loading, onClick: () => setOffset(Math.max(0, offset - PAGE_LIMIT)), "data-rp-page-prev": true, children: tr('rp.pagePrev') }), _jsxs("span", { className: css.countLine, children: [(result.offset + 1).toLocaleString(intlLocale(locale)), "\u2013", (result.offset + events.length).toLocaleString(intlLocale(locale)), " / ", result.total.toLocaleString(intlLocale(locale))] }), _jsx("button", { type: "button", className: css.button, disabled: !result.hasMore || loading, onClick: () => setOffset(offset + PAGE_LIMIT), "data-rp-page-next": true, children: tr('rp.pageNext') })] })] }), _jsxs("details", { className: css.diagnostics, "data-rp-diagnostics": true, children: [_jsx("summary", { children: tr('rp.diagnostics') }), _jsx("pre", { className: css.previewText, children: boundedJson(result.diagnostics, 6000).text })] })] })] });
}
