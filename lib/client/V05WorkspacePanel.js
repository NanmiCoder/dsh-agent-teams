import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
/** Shared team workspace: searchable notes/decisions with edits, and verified artifacts with safe previews/downloads. */
import { useEffect, useId, useRef, useState } from 'react';
import css from './V05Surfaces.module.css';
import { fetchSharedArtifact, fetchSharedArtifactDownload, fetchSharedArtifacts, fetchSharedWorkspace, runSharedAction, } from "./v05-api.js";
import { artifactKindText, downloadBlobFile, formatBytes, formatDateTime, sharedStatusText, v05ErrorText } from "./v05-model.js";
import { v05Translator } from "./v05-locales.js";
const TAG = /^[\p{L}\p{N}._:-]+$/u;
function abortError(error) { return error?.name === 'AbortError'; }
export function SharedWorkspacePanel(props) {
    const { workspaceSessionId, teamId, lifecycleState, locale, handoffCounts, onOpenTask, onOpenMemberName } = props;
    const tr = v05Translator(locale);
    const baseId = useId();
    const [mode, setMode] = useState('notes');
    const [nonce, setNonce] = useState(0);
    // Notes & decisions filters
    const [queryText, setQueryText] = useState('');
    const [typeFilter, setTypeFilter] = useState('all');
    const [statusFilter, setStatusFilter] = useState('');
    const [applied, setApplied] = useState({ q: '', type: 'all', status: '' });
    const [ws, setWs] = useState(undefined);
    const [wsLoading, setWsLoading] = useState(true);
    const [wsError, setWsError] = useState(undefined);
    // Artifacts filters
    const [artQueryText, setArtQueryText] = useState('');
    const [kindFilter, setKindFilter] = useState('all');
    const [appliedArt, setAppliedArt] = useState({ q: '', kind: 'all' });
    const [art, setArt] = useState(undefined);
    const [artLoading, setArtLoading] = useState(false);
    const [artError, setArtError] = useState(undefined);
    const [preview, setPreview] = useState(undefined);
    const [downloading, setDownloading] = useState(undefined);
    const [artNotice, setArtNotice] = useState(undefined);
    const previewSeq = useRef(0);
    // Remember the control that opened the editor so keyboard users return to it after save or cancel.
    const editorReturnFocus = useRef(null);
    const restoreEditorFocus = useRef(false);
    // Editor & feedback
    const [editor, setEditor] = useState(undefined);
    const [fieldErrors, setFieldErrors] = useState({});
    const [editorError, setEditorError] = useState(undefined);
    const [saving, setSaving] = useState(false);
    const [notice, setNotice] = useState(undefined);
    const [counts, setCounts] = useState({ notes: handoffCounts?.notes ?? 0, decisions: handoffCounts?.decisions ?? 0, artifacts: handoffCounts?.artifacts ?? 0, loaded: handoffCounts !== undefined });
    // Reset all team-bound state when switching teams.
    useEffect(() => {
        setMode('notes');
        setEditor(undefined);
        setFieldErrors({});
        setEditorError(undefined);
        setNotice(undefined);
        setArtNotice(undefined);
        setPreview(undefined);
        setQueryText('');
        setTypeFilter('all');
        setStatusFilter('');
        setApplied({ q: '', type: 'all', status: '' });
        setArtQueryText('');
        setKindFilter('all');
        setAppliedArt({ q: '', kind: 'all' });
        setWs(undefined);
        setArt(undefined);
        setCounts({ notes: handoffCounts?.notes ?? 0, decisions: handoffCounts?.decisions ?? 0, artifacts: handoffCounts?.artifacts ?? 0, loaded: handoffCounts !== undefined });
    }, [workspaceSessionId, teamId]);
    useEffect(() => {
        if (editor !== undefined || !restoreEditorFocus.current)
            return;
        restoreEditorFocus.current = false;
        const target = editorReturnFocus.current;
        editorReturnFocus.current = null;
        if (target !== null && target.isConnected)
            target.focus();
    }, [editor]);
    useEffect(() => {
        const controller = new AbortController();
        setWsLoading(true);
        setWsError(undefined);
        const query = { q: applied.q === '' ? undefined : applied.q, type: applied.type, status: applied.type === 'note' ? undefined : applied.status === '' ? undefined : applied.status, limit: 100, signal: controller.signal };
        fetchSharedWorkspace(workspaceSessionId, teamId, query).then(result => {
            if (controller.signal.aborted)
                return;
            setWs(result);
            setWsLoading(false);
            setCounts(previous => ({ ...previous, notes: result.counts.notes, decisions: result.counts.decisions, loaded: true }));
        }).catch((error) => { if (controller.signal.aborted || abortError(error))
            return; setWsError(v05ErrorText(error, locale)); setWsLoading(false); });
        return () => controller.abort();
    }, [workspaceSessionId, teamId, applied, nonce, locale]);
    useEffect(() => {
        if (mode !== 'artifacts')
            return;
        const controller = new AbortController();
        setArtLoading(true);
        setArtError(undefined);
        fetchSharedArtifacts(workspaceSessionId, teamId, { q: appliedArt.q === '' ? undefined : appliedArt.q, kind: appliedArt.kind === 'all' ? undefined : appliedArt.kind, limit: 100, signal: controller.signal }).then(result => {
            if (controller.signal.aborted)
                return;
            setArt(result);
            setArtLoading(false);
            setCounts(previous => ({ ...previous, artifacts: result.total, loaded: true }));
        }).catch((error) => { if (controller.signal.aborted || abortError(error))
            return; setArtError(v05ErrorText(error, locale)); setArtLoading(false); });
        return () => controller.abort();
    }, [workspaceSessionId, teamId, mode, appliedArt, nonce, locale]);
    const readOnly = ws?.readOnly ?? lifecycleState !== 'live';
    const outcome = notice ?? undefined;
    function openAdd(kind, trigger) {
        if (readOnly)
            return;
        editorReturnFocus.current = trigger ?? null;
        setNotice(undefined);
        setEditorError(undefined);
        setFieldErrors({});
        setEditor({ kind, mode: 'add', title: '', body: '', tags: '', taskId: '', status: 'proposed', author: '' });
    }
    function openEdit(item, trigger) {
        if (readOnly)
            return;
        editorReturnFocus.current = trigger ?? null;
        setNotice(undefined);
        setEditorError(undefined);
        setFieldErrors({});
        setEditor({ kind: item.type, mode: 'edit', id: item.id, revision: item.revision, title: item.title, body: item.body, tags: (item.tags ?? []).join(', '), taskId: item.taskId ?? '', status: item.status ?? 'proposed', author: '' });
    }
    async function saveEditor(event) {
        event.preventDefault();
        if (editor === undefined || saving)
            return;
        const errors = {};
        const title = editor.title.trim();
        if (title === '' || /[\r\n]/.test(title))
            errors.title = tr('ws.validation.title');
        if (editor.body.trim() === '')
            errors.body = tr('ws.validation.body');
        let tags = [];
        if (editor.kind === 'note') {
            const parts = editor.tags.split(',').map(part => part.trim()).filter(part => part !== '');
            tags = Array.from(new Set(parts));
            if (tags.length > 16 || tags.some(tag => tag.length > 40 || !TAG.test(tag)))
                errors.tags = tr('ws.validation.tags');
            if (editor.body.length > 16000)
                errors.body = tr('ws.validation.tooLong');
        }
        else if (editor.body.length > 8000)
            errors.body = tr('ws.validation.tooLong');
        if (title.length > 200)
            errors.title = tr('ws.validation.tooLong');
        setFieldErrors(errors);
        if (Object.keys(errors).length > 0)
            return;
        setSaving(true);
        setEditorError(undefined);
        setNotice(undefined);
        try {
            const taskId = editor.taskId.trim();
            const author = editor.author.trim();
            let message;
            if (editor.kind === 'note' && editor.mode === 'add') {
                await runSharedAction(workspaceSessionId, teamId, 'note_add', { title, body: editor.body, tags, ...(author === '' ? {} : { author }), ...(taskId === '' ? {} : { taskId }) });
                message = tr('ws.savedNote');
            }
            else if (editor.kind === 'note') {
                await runSharedAction(workspaceSessionId, teamId, 'note_edit', { noteId: editor.id, expectedRevision: editor.revision, title, body: editor.body, tags, ...(author === '' ? {} : { author }), taskId: taskId === '' ? null : taskId });
                message = tr('ws.savedNote');
            }
            else if (editor.mode === 'add') {
                await runSharedAction(workspaceSessionId, teamId, 'decision_add', { title, body: editor.body, status: editor.status, ...(author === '' ? {} : { author }), ...(taskId === '' ? {} : { taskId }) });
                message = tr('ws.savedDecision');
            }
            else {
                await runSharedAction(workspaceSessionId, teamId, 'decision_edit', { decisionId: editor.id, expectedRevision: editor.revision, title, body: editor.body, status: editor.status, ...(author === '' ? {} : { author }), taskId: taskId === '' ? null : taskId });
                message = tr('ws.savedDecision');
            }
            restoreEditorFocus.current = true;
            setEditor(undefined);
            setNotice(message);
            setNonce(value => value + 1);
        }
        catch (error) {
            setEditorError(v05ErrorText(error, locale));
        }
        finally {
            setSaving(false);
        }
    }
    async function openPreview(itemId) {
        if (preview?.id === itemId && preview.status !== 'error') {
            setPreview(undefined);
            return;
        }
        const seq = previewSeq.current + 1;
        previewSeq.current = seq;
        setArtNotice(undefined);
        setPreview({ id: itemId, status: 'loading' });
        try {
            const view = await fetchSharedArtifact(workspaceSessionId, teamId, itemId);
            if (previewSeq.current === seq)
                setPreview({ id: itemId, status: 'ready', view });
        }
        catch (error) {
            if (previewSeq.current === seq)
                setPreview({ id: itemId, status: 'error', message: v05ErrorText(error, locale) });
        }
    }
    async function downloadArtifact(itemId, hasBlob) {
        if (!hasBlob) {
            setArtNotice({ tone: 'info', text: tr('art.noBlob') });
            return;
        }
        setDownloading(itemId);
        setArtNotice(undefined);
        try {
            const file = await fetchSharedArtifactDownload(workspaceSessionId, teamId, itemId);
            downloadBlobFile(file.blob, file.fileName);
            setArtNotice({ tone: 'info', text: tr('art.downloaded', { name: file.fileName }) });
        }
        catch (error) {
            setArtNotice({ tone: 'error', text: v05ErrorText(error, locale) });
        }
        finally {
            setDownloading(undefined);
        }
    }
    function previewBody(view) {
        const p = view.preview;
        if (p.type === 'text')
            return _jsxs(_Fragment, { children: [_jsx("pre", { className: css.previewText, "data-preview-type": "text", children: p.text }), p.truncated && _jsx("p", { className: css.hint, children: tr('art.previewTruncated', { shown: p.text.length, total: p.totalChars }) })] });
        if (p.type === 'image') {
            if ('omitted' in p && p.omitted)
                return _jsx("p", { className: css.hint, "data-preview-type": "image-omitted", children: tr('art.previewOmitted', { reason: p.reason }) });
            const dataUrl = 'dataUrl' in p && typeof p.dataUrl === 'string' ? p.dataUrl : '';
            if (!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/.test(dataUrl))
                return _jsx("p", { className: css.errorText, role: "alert", children: tr('art.previewInvalid') });
            return _jsx("img", { className: css.previewImage, "data-preview-type": "image", src: dataUrl, alt: tr('art.imageAlt', { title: view.title }) });
        }
        if (p.type === 'none')
            return _jsx("p", { className: css.hint, "data-preview-type": "none", children: tr('art.previewNone', { reason: p.reason }) });
        return _jsx("p", { className: css.errorText, role: "alert", children: tr('art.previewInvalid') });
    }
    const tagLinks = (item) => (item.tags ?? []).length === 0 ? null : _jsx("div", { className: css.tags, "aria-label": tr('ws.field.tags'), children: item.tags.map(tag => _jsxs("span", { className: css.tag, children: ["#", tag] }, tag)) });
    return _jsxs("section", { className: css.surface, "data-panel": "workspace", "aria-label": tr('ws.title'), children: [_jsxs("header", { className: css.surfaceHead, children: [_jsxs("div", { children: [_jsx("h3", { className: css.surfaceTitle, children: tr('ws.title') }), _jsx("p", { className: css.subtitle, children: tr('ws.subtitle') })] }), _jsx("div", { className: css.headActions, children: _jsx("button", { type: "button", className: css.button, onClick: () => setNonce(value => value + 1), disabled: wsLoading || artLoading, "aria-busy": wsLoading || artLoading, children: tr('refresh') }) })] }), counts.loaded && _jsx("p", { className: css.countLine, "data-workspace-counts": true, children: tr('ws.workspaceCounts', { notes: counts.notes, decisions: counts.decisions, artifacts: counts.artifacts }) }), _jsxs("div", { className: css.segmented, role: "tablist", "aria-label": tr('ws.title'), children: [_jsx("button", { type: "button", role: "tab", id: baseId + '-notes', "aria-selected": mode === 'notes', "aria-controls": baseId + '-notes-panel', className: css.segment, "data-active": mode === 'notes', onClick: () => setMode('notes'), children: tr('ws.tab.notes') }), _jsx("button", { type: "button", role: "tab", id: baseId + '-artifacts', "aria-selected": mode === 'artifacts', "aria-controls": baseId + '-artifacts-panel', className: css.segment, "data-active": mode === 'artifacts', onClick: () => setMode('artifacts'), children: tr('ws.tab.artifacts') })] }), readOnly && _jsxs("div", { className: css.readOnly, "data-workspace-readonly": true, children: [_jsx("span", { children: tr('ws.readOnly') }), _jsx("span", { className: css.pill, children: tr('readOnly') })] }), mode === 'notes' && _jsxs("div", { id: baseId + '-notes-panel', role: "tabpanel", "aria-labelledby": baseId + '-notes', className: css.panelBody, children: [_jsxs("form", { className: css.toolbar, onSubmit: event => { event.preventDefault(); setApplied({ q: queryText.trim(), type: typeFilter, status: typeFilter === 'note' ? '' : statusFilter }); }, role: "search", children: [_jsxs("label", { className: css.field + ' ' + css.grow, children: [_jsx("span", { className: css.label, children: tr('ws.searchLabel') }), _jsx("input", { className: css.input, type: "search", value: queryText, maxLength: 200, placeholder: tr('ws.searchPlaceholder'), onChange: event => setQueryText(event.target.value), "data-ws-query": true })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: tr('ws.typeLabel') }), _jsxs("select", { className: css.input, value: typeFilter, onChange: event => { const next = event.target.value; setTypeFilter(next); if (next === 'note')
                                            setStatusFilter(''); }, "data-ws-type": true, children: [_jsx("option", { value: "all", children: tr('ws.type.all') }), _jsx("option", { value: "note", children: tr('ws.type.note') }), _jsx("option", { value: "decision", children: tr('ws.type.decision') })] })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: tr('ws.statusLabel') }), _jsxs("select", { className: css.input, value: statusFilter, disabled: typeFilter === 'note', onChange: event => setStatusFilter(event.target.value), "data-ws-status": true, children: [_jsx("option", { value: "", children: tr('ws.status.all') }), _jsx("option", { value: "proposed", children: tr('ws.status.proposed') }), _jsx("option", { value: "accepted", children: tr('ws.status.accepted') }), _jsx("option", { value: "rejected", children: tr('ws.status.rejected') }), _jsx("option", { value: "superseded", children: tr('ws.status.superseded') })] })] }), _jsxs("div", { className: css.formActions, children: [_jsx("button", { type: "submit", className: css.buttonPrimary, "data-ws-search": true, children: tr('ws.applyFilters') }), _jsx("button", { type: "button", className: css.button, onClick: () => { setQueryText(''); setTypeFilter('all'); setStatusFilter(''); setApplied({ q: '', type: 'all', status: '' }); }, children: tr('ws.resetFilters') })] })] }), !readOnly && _jsxs("div", { className: css.inlineActions, children: [_jsx("button", { type: "button", className: css.button, onClick: event => openAdd('note', event.currentTarget), "data-ws-add-note": true, children: tr('ws.addNote') }), _jsx("button", { type: "button", className: css.button, onClick: event => openAdd('decision', event.currentTarget), "data-ws-add-decision": true, children: tr('ws.addDecision') })] }), notice !== undefined && _jsx("p", { className: css.success, role: "status", "data-workspace-notice": true, children: outcome }), editor !== undefined && _jsxs("form", { className: css.editor, onSubmit: saveEditor, noValidate: true, "aria-label": editor.mode === 'add' ? tr(editor.kind === 'note' ? 'ws.newNote' : 'ws.newDecision') : tr(editor.kind === 'note' ? 'ws.editNote' : 'ws.editDecision'), "data-workspace-editor": editor.kind + '-' + editor.mode, children: [_jsxs("div", { className: css.editorHead, children: [_jsx("h4", { children: tr(editor.mode === 'add' ? (editor.kind === 'note' ? 'ws.newNote' : 'ws.newDecision') : (editor.kind === 'note' ? 'ws.editNote' : 'ws.editDecision')) }), _jsx("span", { className: css.pill, children: tr('ws.revision', { revision: editor.revision ?? '—' }) })] }), editorError !== undefined && _jsx("p", { className: css.errorAlert, role: "alert", "data-workspace-error": true, children: editorError }), _jsxs("div", { className: css.formGrid, children: [_jsxs("label", { className: css.field + ' ' + css.spanFull, children: [_jsx("span", { className: css.label, children: tr('ws.field.title') }), _jsx("input", { className: css.input, value: editor.title, maxLength: 220, "aria-invalid": fieldErrors.title !== undefined, "aria-describedby": fieldErrors.title === undefined ? undefined : baseId + '-title-error', onChange: event => setEditor({ ...editor, title: event.target.value }), "data-ws-input": "title", autoFocus: true }), fieldErrors.title !== undefined && _jsx("span", { id: baseId + '-title-error', className: css.fieldError, role: "alert", children: fieldErrors.title })] }), _jsxs("label", { className: css.field + ' ' + css.spanFull, children: [_jsx("span", { className: css.label, children: tr('ws.field.body') }), _jsx("textarea", { className: css.textarea, rows: 5, value: editor.body, maxLength: editor.kind === 'note' ? 16000 : 8000, "aria-invalid": fieldErrors.body !== undefined, "aria-describedby": fieldErrors.body === undefined ? undefined : baseId + '-body-error', onChange: event => setEditor({ ...editor, body: event.target.value }), "data-ws-input": "body" }), fieldErrors.body !== undefined && _jsx("span", { id: baseId + '-body-error', className: css.fieldError, role: "alert", children: fieldErrors.body })] }), editor.kind === 'note' && _jsxs("label", { className: css.field + ' ' + css.spanFull, children: [_jsxs("span", { className: css.label, children: [tr('ws.field.tags'), " ", _jsxs("span", { className: css.optional, children: ["(", tr('optional'), ")"] })] }), _jsx("input", { className: css.input, value: editor.tags, placeholder: tr('ws.field.tagsHint'), "aria-invalid": fieldErrors.tags !== undefined, "aria-describedby": baseId + '-tags-hint', onChange: event => setEditor({ ...editor, tags: event.target.value }), "data-ws-input": "tags" }), _jsx("span", { id: baseId + '-tags-hint', className: css.hint, children: tr('ws.field.tagsHint') }), fieldErrors.tags !== undefined && _jsx("span", { className: css.fieldError, role: "alert", children: fieldErrors.tags })] }), editor.kind === 'decision' && _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: tr('ws.field.status') }), _jsxs("select", { className: css.input, value: editor.status, onChange: event => setEditor({ ...editor, status: event.target.value }), "data-ws-input": "status", children: [_jsx("option", { value: "proposed", children: tr('ws.status.proposed') }), _jsx("option", { value: "accepted", children: tr('ws.status.accepted') }), _jsx("option", { value: "rejected", children: tr('ws.status.rejected') })] })] }), _jsxs("label", { className: css.field, children: [_jsxs("span", { className: css.label, children: [tr('ws.field.taskId'), " ", _jsxs("span", { className: css.optional, children: ["(", tr('optional'), ")"] })] }), _jsx("input", { className: css.input, value: editor.taskId, placeholder: "t3", "aria-describedby": baseId + '-task-hint', onChange: event => setEditor({ ...editor, taskId: event.target.value }), "data-ws-input": "taskId" }), _jsx("span", { id: baseId + '-task-hint', className: css.hint, children: tr('ws.field.taskHint') })] }), _jsxs("label", { className: css.field + ' ' + css.spanFull, children: [_jsxs("span", { className: css.label, children: [tr('ws.field.author'), " ", _jsxs("span", { className: css.optional, children: ["(", tr('optional'), ")"] })] }), _jsx("input", { className: css.input, value: editor.author, maxLength: 64, placeholder: tr('ws.field.authorHint'), onChange: event => setEditor({ ...editor, author: event.target.value }), "data-ws-input": "author" }), _jsx("span", { className: css.hint, children: tr('ws.field.authorHint') })] })] }), _jsxs("div", { className: css.formActions, children: [_jsx("button", { type: "submit", className: css.buttonPrimary, disabled: saving, "aria-busy": saving, "data-ws-save": true, children: saving ? tr('saving') : tr('save') }), _jsx("button", { type: "button", className: css.button, disabled: saving, onClick: () => { restoreEditorFocus.current = true; setEditor(undefined); setFieldErrors({}); setEditorError(undefined); }, children: tr('cancel') })] })] }), wsError !== undefined && _jsxs("div", { className: css.errorAlert, role: "alert", children: [_jsx("span", { children: wsError }), _jsx("button", { type: "button", className: css.button, onClick: () => setNonce(value => value + 1), children: tr('retry') })] }), wsLoading && ws === undefined ? _jsx("p", { className: css.loading, role: "status", children: tr('loading') }) : ws !== undefined && _jsxs(_Fragment, { children: [_jsx("p", { className: css.countLine, "data-ws-results": true, children: tr('ws.results', { count: ws.total, notes: ws.counts.notes, decisions: ws.counts.decisions }) }), ws.items.length === 0 ? _jsxs("div", { className: css.empty, "data-ws-empty": true, children: [_jsx("strong", { children: applied.q !== '' || applied.type !== 'all' || applied.status !== '' ? tr('ws.noResults') : tr('ws.empty.title') }), applied.q === '' && applied.type === 'all' && applied.status === '' && _jsx("p", { children: tr('ws.empty.body') })] }) : _jsx("div", { className: css.items, children: ws.items.map(item => _jsxs("article", { className: css.item, "data-workspace-item": item.id, "data-item-type": item.type, children: [_jsxs("div", { className: css.itemHead, children: [_jsxs("div", { className: css.itemTitleRow, children: [_jsx("span", { className: css.pill, "data-tone": item.type === 'decision' ? 'info' : 'neutral', children: tr(item.type === 'note' ? 'ws.type.note' : 'ws.type.decision') }), item.type === 'decision' && _jsx("span", { className: css.pill, "data-tone": item.status === 'accepted' ? 'success' : item.status === 'rejected' ? 'danger' : 'neutral', "data-decision-status": item.status, children: sharedStatusText(locale, item.status) }), item.redacted && _jsx("span", { className: css.pill, "data-tone": "warn", children: tr('ws.redacted') })] }), _jsx("h4", { className: css.itemTitle, children: item.title })] }), _jsxs("p", { className: css.itemMeta, children: [_jsx("span", { children: item.author }), _jsx("span", { children: formatDateTime(item.updatedAt, locale) }), _jsx("span", { children: tr('ws.revision', { revision: item.revision }) })] }), _jsx("p", { className: css.bodyText, children: item.body }), tagLinks(item), _jsxs("div", { className: css.itemFoot, children: [_jsxs("div", { className: css.itemLinks, children: [item.taskId !== undefined && (onOpenTask === undefined ? _jsx("span", { className: css.pill, children: tr('art.taskLink', { id: item.taskId }) }) : _jsx("button", { type: "button", className: css.inlineLink, onClick: () => onOpenTask(item.taskId), "data-open-task": item.taskId, children: tr('art.taskLink', { id: item.taskId }) })), item.supersedes !== undefined && _jsx("span", { className: css.hint, children: tr('ws.supersedes', { id: item.supersedes }) }), item.supersededBy !== undefined && _jsx("span", { className: css.hint, children: tr('ws.supersededBy', { id: item.supersededBy }) })] }), !readOnly && item.supersededBy === undefined && _jsx("button", { type: "button", className: css.button, onClick: event => openEdit(item, event.currentTarget), "data-ws-edit": item.id, children: tr('save') === '' ? '' : tr(item.type === 'note' ? 'ws.editNote' : 'ws.editDecision') })] })] }, item.type + ':' + item.id)) })] })] }), mode === 'artifacts' && _jsxs("div", { id: baseId + '-artifacts-panel', role: "tabpanel", "aria-labelledby": baseId + '-artifacts', className: css.panelBody, children: [_jsxs("form", { className: css.toolbar, role: "search", onSubmit: event => { event.preventDefault(); setAppliedArt({ q: artQueryText.trim(), kind: kindFilter }); }, children: [_jsxs("label", { className: css.field + ' ' + css.grow, children: [_jsx("span", { className: css.label, children: tr('art.searchLabel') }), _jsx("input", { className: css.input, type: "search", value: artQueryText, maxLength: 200, placeholder: tr('art.searchPlaceholder'), onChange: event => setArtQueryText(event.target.value), "data-art-query": true })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: tr('art.kindLabel') }), _jsxs("select", { className: css.input, value: kindFilter, onChange: event => setKindFilter(event.target.value), "data-art-kind": true, children: [_jsx("option", { value: "all", children: tr('art.kind.all') }), _jsx("option", { value: "doc", children: tr('art.kind.doc') }), _jsx("option", { value: "diff", children: tr('art.kind.diff') }), _jsx("option", { value: "report", children: tr('art.kind.report') }), _jsx("option", { value: "image", children: tr('art.kind.image') }), _jsx("option", { value: "commit", children: tr('art.kind.commit') })] })] }), _jsxs("div", { className: css.formActions, children: [_jsx("button", { type: "submit", className: css.buttonPrimary, "data-art-search": true, children: tr('ws.applyFilters') }), _jsx("button", { type: "button", className: css.button, onClick: () => { setArtQueryText(''); setKindFilter('all'); setAppliedArt({ q: '', kind: 'all' }); }, children: tr('ws.resetFilters') })] })] }), artNotice !== undefined && _jsx("p", { className: artNotice.tone === 'error' ? css.errorAlert : css.success, role: artNotice.tone === 'error' ? 'alert' : 'status', "data-art-notice": true, children: artNotice.text }), artError !== undefined && _jsxs("div", { className: css.errorAlert, role: "alert", children: [_jsx("span", { children: artError }), _jsx("button", { type: "button", className: css.button, onClick: () => setNonce(value => value + 1), children: tr('retry') })] }), artLoading && art === undefined ? _jsx("p", { className: css.loading, role: "status", children: tr('loading') }) : art !== undefined && _jsxs(_Fragment, { children: [_jsx("p", { className: css.countLine, "data-art-results": true, children: tr('art.results', { count: art.items.length, total: art.total }) }), art.items.length === 0 ? _jsxs("div", { className: css.empty, "data-art-empty": true, children: [_jsx("strong", { children: appliedArt.q !== '' || appliedArt.kind !== 'all' ? tr('art.noResults') : tr('art.empty.title') }), appliedArt.q === '' && appliedArt.kind === 'all' && _jsx("p", { children: tr('art.empty.body') })] }) : _jsx("div", { className: css.items, children: art.items.map(item => _jsxs("article", { className: css.item, "data-artifact-item": item.id, "data-artifact-kind": item.kind, children: [_jsxs("div", { className: css.itemHead, children: [_jsxs("div", { className: css.itemTitleRow, children: [_jsx("span", { className: css.pill, "data-tone": "info", children: artifactKindText(locale, item.kind) }), item.redacted && _jsx("span", { className: css.pill, "data-tone": "warn", children: tr('art.redacted') }), !item.hasBlob && _jsx("span", { className: css.pill, children: tr('art.kind.commit') })] }), _jsx("h4", { className: css.itemTitle, children: item.title })] }), item.description !== undefined && item.description !== '' && _jsx("p", { className: css.bodyText, "data-artifact-description": true, children: item.description }), _jsxs("dl", { className: css.facts, children: [_jsxs("div", { children: [_jsx("dt", { children: tr('art.size') }), _jsx("dd", { children: formatBytes(item.size, locale) })] }), _jsxs("div", { children: [_jsx("dt", { children: tr('art.author') }), _jsx("dd", { children: item.author })] }), _jsxs("div", { children: [_jsx("dt", { children: tr('art.sha') }), _jsx("dd", { children: _jsx("code", { title: item.sha256, children: item.sha256.length > 18 ? item.sha256.slice(0, 18) + '…' : item.sha256 }) })] })] }), _jsxs("div", { className: css.itemFoot, children: [_jsxs("div", { className: css.itemLinks, children: [item.taskId !== undefined && (onOpenTask === undefined ? _jsx("span", { className: css.pill, children: tr('art.taskLink', { id: item.taskId }) }) : _jsx("button", { type: "button", className: css.inlineLink, onClick: () => onOpenTask(item.taskId), "data-open-task": item.taskId, children: tr('art.taskLink', { id: item.taskId }) })), item.member !== undefined && item.member !== '' && (onOpenMemberName === undefined ? _jsx("span", { className: css.pill, children: tr('art.memberLink', { name: item.member }) }) : _jsx("button", { type: "button", className: css.inlineLink, onClick: () => onOpenMemberName(item.member), "data-open-member": item.member, children: tr('art.memberLink', { name: item.member }) }))] }), _jsxs("div", { className: css.inlineActions, children: [_jsx("button", { type: "button", className: css.button, "aria-expanded": preview?.id === item.id && preview.status !== 'error', "aria-controls": baseId + '-preview-' + item.id, onClick: () => { void openPreview(item.id); }, disabled: preview?.id === item.id && preview.status === 'loading', "data-art-preview": item.id, children: preview?.id === item.id && preview.status !== 'ready' ? tr('art.previewing') : tr('art.preview') }), item.hasBlob && _jsx("button", { type: "button", className: css.button, onClick: () => { void downloadArtifact(item.id, item.hasBlob); }, disabled: downloading === item.id, "aria-busy": downloading === item.id, "data-art-download": item.id, children: downloading === item.id ? tr('art.downloading') : tr('art.download') })] })] }), preview?.id === item.id && preview.status !== 'loading' && _jsxs("div", { id: baseId + '-preview-' + item.id, className: css.previewBox, "data-artifact-preview-box": item.id, children: [_jsxs("div", { className: css.previewHead, children: [_jsx("strong", { children: tr('art.previewTitle') }), _jsx("span", { className: css.hint, children: item.mediaType })] }), preview.status === 'error' ? _jsx("p", { className: css.errorAlert, role: "alert", children: preview.message ?? tr('error') }) : preview.view !== undefined && previewBody(preview.view)] })] }, item.id)) })] })] })] });
}
