import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Advanced v2 template studio: declared variables, validated render preview, advisory estimate, revisions, rollback/clone, export/import. Never stages or sends a team. */
import { forwardRef, useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import { buildLibraryComposerText } from "./template-library.js";
import css from './V05TemplateStudio.module.css';
import { cloneTemplateRevisionV2, diffTemplateRevisionsV2, dryRunTemplateV2, exportTemplatePackageV2, importTemplatePackageV2, listTemplateRevisionsV2, listTemplatesV2, previewTemplateV2, rollbackTemplateV2, saveTemplateV2, } from "./v05-api.js";
import { v05ErrorText, v05HasMessage, v05Translator } from "./v05-locales.js";
import { boundedJson, costValueText, downloadTextFile, formatDateTime, formatMinutesRange, formatNumber, formatUsd, safeFileSlug, text } from "./v05-model.js";
const VARIABLE_TYPES = ['string', 'number', 'integer', 'boolean', 'enum'];
const COLLISIONS = ['error', 'rename', 'overwrite', 'skip'];
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_IMPORT_BYTES = 1_000_000;
function cloneDefinition(def) { return JSON.parse(JSON.stringify(def)); }
function editableVariables(def) {
    return (def.variables ?? []).map((v) => ({ name: v.name, type: v.type, required: v.required, description: v.description ?? '', defaultValue: v.default ?? '', options: (v.options ?? []).join(', ') }));
}
function editorFrom(template) {
    const base = cloneDefinition(template.definition);
    return { id: template.id, baseVersion: template.version, base, name: template.name, goal: base.goal, description: base.description ?? '', variables: editableVariables(base), dirty: false };
}
function shortDigest(value) { return value.length > 16 ? value.slice(0, 16) + '…' : value; }
function diffValue(value, t) {
    if (value === undefined)
        return t('t2.emptyValue');
    return boundedJson(value, 320).text;
}
export const TemplateStudio = forwardRef(function TemplateStudio({ locale, onInsertDraft, onClose, onTemplatesChanged }, ref) {
    const t = v05Translator(locale);
    const revisionActionText = (action) => v05HasMessage('t2.rev.act.' + action) ? t('t2.rev.act.' + action) : action;
    const uid = useId();
    const mounted = useRef(true);
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    const [templates, setTemplates] = useState([]);
    const [listState, setListState] = useState('loading');
    const [listError, setListError] = useState('');
    const [listNonce, setListNonce] = useState(0);
    const [selectedId, setSelectedId] = useState('');
    const [notice, setNotice] = useState(undefined);
    const [variables, setVariables] = useState({});
    const [preview, setPreview] = useState(undefined);
    const [previewBusy, setPreviewBusy] = useState(false);
    const [previewError, setPreviewError] = useState(undefined);
    const [estimate, setEstimate] = useState(undefined);
    const [estimateBusy, setEstimateBusy] = useState(false);
    const [estimateError, setEstimateError] = useState(undefined);
    const [inserting, setInserting] = useState(false);
    const [cloning, setCloning] = useState(false);
    const [editor, setEditor] = useState(undefined);
    const [editorError, setEditorError] = useState(undefined);
    const [saving, setSaving] = useState(false);
    const [discardPrompt, setDiscardPrompt] = useState(false);
    const [revisions, setRevisions] = useState([]);
    const [revState, setRevState] = useState('loading');
    const [revNonce, setRevNonce] = useState(0);
    const [revFrom, setRevFrom] = useState(1);
    const [revTo, setRevTo] = useState(1);
    const [diff, setDiff] = useState(undefined);
    const [diffBusy, setDiffBusy] = useState(false);
    const [revBusy, setRevBusy] = useState(undefined);
    const [rollbackVersion, setRollbackVersion] = useState(undefined);
    const [cloneVersion, setCloneVersion] = useState(undefined);
    const [cloneName, setCloneName] = useState('');
    const [exporting, setExporting] = useState(false);
    const [importText, setImportText] = useState('');
    const [collision, setCollision] = useState('rename');
    const [overwritePrompt, setOverwritePrompt] = useState(false);
    const [importing, setImporting] = useState(false);
    const fileRef = useRef(null);
    const pendingLeaveRef = useRef(undefined);
    const selected = templates.find((item) => item.id === selectedId);
    const currentKey = selected === undefined ? '' : selected.id + '@' + String(selected.version) + '|' + JSON.stringify(variables);
    const fresh = preview !== undefined && preview.key === currentKey && !previewBusy;
    const ready = fresh && preview.value.ready;
    const estimateFresh = estimate !== undefined && estimate.key === currentKey;
    useEffect(() => {
        let cancelled = false;
        const controller = new AbortController();
        setListState('loading');
        setListError('');
        listTemplatesV2({ signal: controller.signal }).then((body) => {
            if (cancelled)
                return;
            const rows = body.templates ?? [];
            setTemplates(rows);
            setListState('ready');
            setSelectedId((previous) => rows.some((item) => item.id === previous) ? previous : (rows[0]?.id ?? ''));
        }).catch((error) => {
            if (cancelled || controller.signal.aborted)
                return;
            setTemplates([]);
            setListError(v05ErrorText(error, locale));
            setListState('error');
        });
        return () => { cancelled = true; controller.abort(); };
    }, [listNonce, locale]);
    /* Reset variable values when the selected revision changes. */
    useEffect(() => {
        if (selected === undefined) {
            setVariables({});
            return;
        }
        const next = {};
        for (const variable of selected.definition.variables ?? [])
            next[variable.name] = variable.default ?? '';
        setVariables(next);
        setPreview(undefined);
        setEstimate(undefined);
        setPreviewError(undefined);
        setEstimateError(undefined);
    }, [selectedId, selected?.version]);
    useEffect(() => {
        setDiff(undefined);
        setRollbackVersion(undefined);
        setCloneVersion(undefined);
        if (selectedId === '') {
            setRevisions([]);
            setRevState('ready');
            return;
        }
        let cancelled = false;
        const controller = new AbortController();
        setRevState('loading');
        listTemplateRevisionsV2(selectedId, { signal: controller.signal }).then((rows) => {
            if (cancelled)
                return;
            const ordered = [...rows].sort((a, b) => a.version - b.version);
            setRevisions(ordered);
            setRevState('ready');
            const last = ordered[ordered.length - 1]?.version ?? 1;
            setRevTo(last);
            setRevFrom(ordered[ordered.length - 2]?.version ?? last);
        }).catch((error) => {
            if (cancelled || controller.signal.aborted)
                return;
            setRevisions([]);
            setRevState('error');
        });
        return () => { cancelled = true; controller.abort(); };
    }, [selectedId, selected?.version, revNonce]);
    const invalidatePreview = () => { setPreview(undefined); setEstimate(undefined); setPreviewError(undefined); setEstimateError(undefined); };
    const setVar = (name, value) => { invalidatePreview(); setVariables((previous) => ({ ...previous, [name]: value })); };
    const selectTemplate = (id) => {
        if (id === selectedId)
            return;
        if (editor?.dirty) {
            setDiscardPrompt(true);
            return;
        }
        setEditor(undefined);
        setEditorError(undefined);
        setNotice(undefined);
        setImportText('');
        setOverwritePrompt(false);
        setSelectedId(id);
        setVariables({});
        invalidatePreview();
    };
    async function runPreview() {
        if (selected === undefined || previewBusy)
            return;
        const id = selected.id;
        const key = currentKey;
        const values = { ...variables };
        setPreviewBusy(true);
        setPreviewError(undefined);
        setEstimate(undefined);
        setEstimateError(undefined);
        setEstimateBusy(true);
        try {
            const rendered = await previewTemplateV2(id, values);
            if (!mounted.current || key !== currentKey)
                return;
            setPreview({ key, value: rendered });
            setPreviewBusy(false);
            try {
                const estimated = await dryRunTemplateV2(id, { variables: values });
                if (mounted.current && key === currentKey)
                    setEstimate({ key, value: estimated });
            }
            catch (error) {
                if (mounted.current)
                    setEstimateError(v05ErrorText(error, locale));
            }
            finally {
                if (mounted.current)
                    setEstimateBusy(false);
            }
        }
        catch (error) {
            if (!mounted.current)
                return;
            setPreviewError(v05ErrorText(error, locale));
            setPreviewBusy(false);
            setEstimateBusy(false);
        }
    }
    async function useDraft() {
        if (selected === undefined || preview === undefined || !ready || inserting)
            return;
        const p = preview.value;
        const view = { id: selected.id, name: p.name ?? selected.name, builtin: selected.builtin, readOnly: selected.readOnly, schemaVersion: selected.schemaVersion, version: p.version ?? selected.version, definition: p.definition };
        const draft = buildLibraryComposerText(view, t);
        setInserting(true);
        setNotice(undefined);
        try {
            const inserted = await onInsertDraft(draft);
            if (!mounted.current)
                return;
            if (inserted)
                onClose();
            else
                setNotice({ tone: 'error', text: t('t2.insertFailed') });
        }
        catch {
            if (mounted.current)
                setNotice({ tone: 'error', text: t('t2.insertFailed') });
        }
        finally {
            if (mounted.current)
                setInserting(false);
        }
    }
    function replaceTemplate(saved) {
        setTemplates((previous) => previous.some((item) => item.id === saved.id) ? previous.map((item) => item.id === saved.id ? saved : item) : [...previous, saved]);
    }
    async function customize() {
        if (selected === undefined || cloning)
            return;
        setNotice(undefined);
        if (!selected.readOnly && !selected.builtin) {
            setEditorError(undefined);
            setEditor(editorFrom(selected));
            return;
        }
        setCloning(true);
        try {
            const saved = await cloneTemplateRevisionV2(selected.id, selected.version, { name: selected.name + ' (custom)' });
            if (!mounted.current)
                return;
            replaceTemplate(saved);
            setSelectedId(saved.id);
            setEditorError(undefined);
            setEditor(editorFrom(saved));
            onTemplatesChanged?.();
            setNotice({ tone: 'success', text: t('t2.rev.cloneDone', { name: saved.name, version: selected.version }) });
        }
        catch (error) {
            if (mounted.current)
                setNotice({ tone: 'error', text: v05ErrorText(error, locale) });
        }
        finally {
            if (mounted.current)
                setCloning(false);
        }
    }
    function requestLeaveEditor() { if (editor?.dirty) {
        pendingLeaveRef.current = undefined;
        setDiscardPrompt(true);
    }
    else {
        setEditor(undefined);
        setEditorError(undefined);
    } }
    useImperativeHandle(ref, () => ({
        requestClose() { if (editor === undefined)
            onClose();
        else
            requestLeaveEditor(); },
        guardLeave(run) { if (editor?.dirty === true) {
            pendingLeaveRef.current = run;
            setDiscardPrompt(true);
        }
        else
            run(); },
    }), [editor]);
    function updateEditor(patch) { if (editor !== undefined)
        setEditor({ ...editor, ...patch, dirty: true }); }
    function updateVariable(index, patch) {
        if (editor === undefined)
            return;
        setEditor({ ...editor, variables: editor.variables.map((item, i) => i === index ? { ...item, ...patch } : item), dirty: true });
    }
    async function saveEditor() {
        if (editor === undefined || saving)
            return;
        const name = editor.name.trim();
        const goal = editor.goal.trim();
        if (name === '') {
            setEditorError(t('t2.nameRequired'));
            return;
        }
        if (goal === '') {
            setEditorError(t('t2.goalRequired'));
            return;
        }
        const seen = new Set();
        for (const variable of editor.variables) {
            const variableName = variable.name.trim();
            if (!VARIABLE_NAME.test(variableName)) {
                setEditorError(t('t2.varNameInvalid') + ' — ' + (variableName || '?'));
                return;
            }
            if (seen.has(variableName)) {
                setEditorError(t('t2.varNameDuplicate') + ' — ' + variableName);
                return;
            }
            seen.add(variableName);
            if (variable.type === 'enum' && variable.options.split(',').map((option) => option.trim()).filter((option) => option !== '').length === 0) {
                setEditorError(t('t2.varOptionsRequired') + ' — ' + variableName);
                return;
            }
        }
        const definition = cloneDefinition(editor.base);
        definition.goal = goal;
        if (editor.description.trim() === '')
            delete definition.description;
        else
            definition.description = editor.description.trim();
        const declared = editor.variables.map((variable) => {
            const out = { name: variable.name.trim(), type: variable.type, required: variable.required };
            if (variable.description.trim() !== '')
                out.description = variable.description.trim();
            if (!variable.required && variable.defaultValue.trim() !== '')
                out.default = variable.defaultValue.trim();
            if (variable.type === 'enum')
                out.options = variable.options.split(',').map((option) => option.trim()).filter((option) => option !== '');
            return out;
        });
        if (declared.length > 0)
            definition.variables = declared;
        else
            delete definition.variables;
        setSaving(true);
        setEditorError(undefined);
        setNotice(undefined);
        try {
            const saved = await saveTemplateV2(editor.id, name, definition);
            if (!mounted.current)
                return;
            replaceTemplate(saved);
            setEditor(undefined);
            setSelectedId(saved.id);
            setVariables({});
            invalidatePreview();
            setRevNonce((n) => n + 1);
            onTemplatesChanged?.();
            setNotice({ tone: 'success', text: t('t2.saved', { name: saved.name, version: saved.version }) });
        }
        catch (error) {
            if (mounted.current)
                setEditorError(v05ErrorText(error, locale));
        }
        finally {
            if (mounted.current)
                setSaving(false);
        }
    }
    async function compare() {
        if (selected === undefined || diffBusy)
            return;
        setDiffBusy(true);
        setDiff(undefined);
        setNotice(undefined);
        try {
            const result = await diffTemplateRevisionsV2(selected.id, revFrom, revTo);
            if (mounted.current)
                setDiff(result);
        }
        catch (error) {
            if (mounted.current)
                setNotice({ tone: 'error', text: v05ErrorText(error, locale) });
        }
        finally {
            if (mounted.current)
                setDiffBusy(false);
        }
    }
    async function rollback(version) {
        if (selected === undefined || revBusy !== undefined)
            return;
        setRevBusy('rollback');
        setNotice(undefined);
        try {
            const saved = await rollbackTemplateV2(selected.id, version);
            if (!mounted.current)
                return;
            replaceTemplate(saved);
            setRollbackVersion(undefined);
            setRevNonce((n) => n + 1);
            setVariables({});
            invalidatePreview();
            onTemplatesChanged?.();
            setNotice({ tone: 'success', text: t('t2.rev.rollbackDone', { version: saved.version }) });
        }
        catch (error) {
            if (mounted.current)
                setNotice({ tone: 'error', text: v05ErrorText(error, locale) });
        }
        finally {
            if (mounted.current)
                setRevBusy(undefined);
        }
    }
    async function cloneRevision(version) {
        if (selected === undefined || revBusy !== undefined)
            return;
        const name = cloneName.trim();
        if (name === '') {
            setNotice({ tone: 'error', text: t('t2.nameRequired') });
            return;
        }
        setRevBusy('clone');
        setNotice(undefined);
        try {
            const saved = await cloneTemplateRevisionV2(selected.id, version, { name });
            if (!mounted.current)
                return;
            replaceTemplate(saved);
            setCloneVersion(undefined);
            setSelectedId(saved.id);
            setEditor(undefined);
            setVariables({});
            invalidatePreview();
            onTemplatesChanged?.();
            setNotice({ tone: 'success', text: t('t2.rev.cloneDone', { name: saved.name, version }) });
        }
        catch (error) {
            if (mounted.current)
                setNotice({ tone: 'error', text: v05ErrorText(error, locale) });
        }
        finally {
            if (mounted.current)
                setRevBusy(undefined);
        }
    }
    async function exportPackage() {
        if (selected === undefined || exporting)
            return;
        setExporting(true);
        setNotice(undefined);
        try {
            const pkg = await exportTemplatePackageV2(selected.id);
            downloadTextFile(safeFileSlug(pkg.template.id) + '-v' + String(pkg.template.version) + '.json', JSON.stringify(pkg, null, 2), 'application/json');
            if (!mounted.current)
                return;
            const redaction = pkg.redaction.applied ? t('t2.transfer.redacted', { fields: pkg.redaction.fields.join(', ') }) : t('t2.transfer.notRedacted');
            const warnings = pkg.warnings.length > 0 ? ' ' + t('t2.transfer.warnings') + ': ' + pkg.warnings.map((item) => item.message).join(' · ') : '';
            setNotice({ tone: 'success', text: t('t2.transfer.exported', { name: pkg.template.name, redaction }) + warnings });
        }
        catch (error) {
            if (mounted.current)
                setNotice({ tone: 'error', text: v05ErrorText(error, locale) });
        }
        finally {
            if (mounted.current)
                setExporting(false);
        }
    }
    async function readImportFile(event) {
        const file = event.target.files?.[0];
        if (file === undefined)
            return;
        setOverwritePrompt(false);
        if (file.size > MAX_IMPORT_BYTES) {
            setNotice({ tone: 'error', text: t('t2.transfer.fileTooLarge') });
            event.target.value = '';
            return;
        }
        try {
            const content = await file.text();
            if (mounted.current)
                setImportText(content);
        }
        catch {
            if (mounted.current)
                setNotice({ tone: 'error', text: t('t2.transfer.fileReadError') });
        }
        finally {
            event.target.value = '';
        }
    }
    async function runImport() {
        if (importing)
            return;
        let parsed;
        try {
            parsed = JSON.parse(importText);
        }
        catch {
            setNotice({ tone: 'error', text: t('err.invalid_json') });
            return;
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            setNotice({ tone: 'error', text: t('t2.transfer.notObject') });
            return;
        }
        if (collision === 'overwrite' && !overwritePrompt) {
            setOverwritePrompt(true);
            return;
        }
        setImporting(true);
        setNotice(undefined);
        try {
            const result = await importTemplatePackageV2(parsed, { onCollision: collision });
            if (!mounted.current)
                return;
            const saved = result.template;
            replaceTemplate(saved);
            setSelectedId(saved.id);
            setImportText('');
            setOverwritePrompt(false);
            setVariables({});
            invalidatePreview();
            setEditor(undefined);
            onTemplatesChanged?.();
            const action = t('t2.importAction.' + result.action);
            const messages = result.warnings.length > 0 ? ' ' + t('t2.transfer.importWarnings') + ': ' + result.warnings.join(' · ') : '';
            setNotice({ tone: 'success', text: t('t2.transfer.imported', { name: saved.name, action }) + messages });
        }
        catch (error) {
            if (mounted.current)
                setNotice({ tone: 'error', text: v05ErrorText(error, locale) });
        }
        finally {
            if (mounted.current)
                setImporting(false);
        }
    }
    const noticeRole = notice?.tone === 'error' ? 'alert' : 'status';
    const estimateView = estimateFresh ? estimate?.value : undefined;
    const basis = estimateValue(estimateView, 'basis');
    const assumptions = estimateView?.['assumptions'];
    const timeRange = formatMinutesRange(typeof estimateView?.time?.lowMinutes === 'number' ? estimateView.time.lowMinutes : null, typeof estimateView?.time?.highMinutes === 'number' ? estimateView.time.highMinutes : null, locale);
    const cost = estimateView?.cost;
    const modelRows = Array.isArray(cost?.byModel) ? cost.byModel : [];
    return (_jsxs("div", { className: css.studio, "data-v05-template-studio": true, "data-v2-state": listState, "data-v2-editing": editor !== undefined || undefined, children: [_jsxs("div", { className: css.topBar, children: [_jsxs("button", { type: "button", className: css.secondaryButton, "data-v2-back": true, onClick: () => { if (editor === undefined)
                            onClose();
                        else
                            requestLeaveEditor(); }, children: [_jsx("span", { "aria-hidden": "true", children: "\u2190" }), " ", t(editor === undefined ? 't2.back' : 'back')] }), _jsxs("div", { className: css.heading, children: [_jsx("h3", { className: css.title, children: t('t2.title') }), _jsx("p", { className: css.sub, children: t('t2.subtitle') })] })] }), notice !== undefined && _jsx("p", { className: css.notice, role: noticeRole, "data-v2-notice": true, "data-tone": notice.tone, children: notice.text }), listState === 'loading' && _jsx("p", { className: css.loading, role: "status", "data-v2-loading": true, children: t('loading') }), listState === 'error' && _jsxs("div", { className: css.errorBox, role: "alert", "data-v2-list-error": true, children: [_jsx("p", { children: listError }), _jsx("button", { type: "button", className: css.secondaryButton, onClick: () => setListNonce((n) => n + 1), children: t('retry') })] }), listState === 'ready' && templates.length === 0 && _jsx("p", { className: css.empty, "data-v2-empty": true, children: t('t2.listEmpty') }), editor !== undefined && (_jsxs("form", { className: css.editor, "data-v2-editor": true, onSubmit: (event) => { event.preventDefault(); void saveEditor(); }, noValidate: true, children: [_jsxs("div", { className: css.editorHead, children: [_jsx("h4", { className: css.sectionTitle, children: t('t2.edit') }), editor.baseVersion !== undefined && _jsx("span", { className: css.versionPill, children: t('t2.version', { version: editor.baseVersion }) })] }), _jsx("p", { className: css.hint, children: t('t2.editor.subtitle') }), editorError !== undefined && _jsx("p", { id: "at-v2-editor-error", className: css.errorBox, role: "alert", "data-v2-editor-error": true, children: editorError }), _jsxs("label", { className: css.field, children: [_jsx("span", { children: t('t2.field.name') }), _jsx("input", { className: css.input, "data-v2-field": "name", value: editor.name, maxLength: 160, "aria-invalid": editorError === t('t2.nameRequired') ? true : undefined, "aria-describedby": editorError === t('t2.nameRequired') ? 'at-v2-editor-error' : undefined, onChange: (event) => updateEditor({ name: event.target.value }) })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { children: t('t2.field.goal') }), _jsx("textarea", { className: css.textarea, "data-v2-field": "goal", rows: 3, value: editor.goal, "aria-invalid": editorError === t('t2.goalRequired') ? true : undefined, "aria-describedby": editorError === t('t2.goalRequired') ? 'at-v2-editor-error' : undefined, onChange: (event) => updateEditor({ goal: event.target.value }) })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { children: t('t2.field.description') }), _jsx("textarea", { className: css.textarea, "data-v2-field": "description", rows: 2, value: editor.description, onChange: (event) => updateEditor({ description: event.target.value }) })] }), _jsxs("fieldset", { className: css.fieldset, children: [_jsx("legend", { className: css.sectionTitle, children: t('t2.variables') }), editor.variables.length === 0 && _jsx("p", { className: css.hint, children: t('t2.variablesNone') }), editor.variables.map((variable, index) => {
                                const fieldId = uid + '-var-' + String(index);
                                return (_jsxs("div", { className: css.varCard, "data-v2-variable": index, children: [_jsxs("div", { className: css.varGrid, children: [_jsxs("label", { className: css.field, htmlFor: fieldId + '-name', children: [_jsx("span", { children: t('t2.var.name') }), _jsx("input", { id: fieldId + '-name', className: css.input, "data-v2-var-field": "name", value: variable.name, onChange: (event) => updateVariable(index, { name: event.target.value }) })] }), _jsxs("label", { className: css.field, htmlFor: fieldId + '-type', children: [_jsx("span", { children: t('t2.var.type') }), _jsx("select", { id: fieldId + '-type', className: css.input, "data-v2-var-field": "type", value: variable.type, onChange: (event) => updateVariable(index, { type: event.target.value }), children: VARIABLE_TYPES.map((type) => _jsx("option", { value: type, children: t('t2.varType.' + type) }, type)) })] }), _jsxs("label", { className: css.checkField, htmlFor: fieldId + '-required', children: [_jsx("input", { id: fieldId + '-required', type: "checkbox", "data-v2-var-field": "required", checked: variable.required, onChange: (event) => updateVariable(index, { required: event.target.checked, ...(event.target.checked ? { defaultValue: '' } : {}) }) }), _jsx("span", { children: t('t2.var.required') })] }), _jsx("button", { type: "button", className: css.dangerButton, "data-v2-var-remove": true, "aria-label": t('t2.var.remove', { name: variable.name || '?' }), onClick: () => { if (editor !== undefined)
                                                        setEditor({ ...editor, variables: editor.variables.filter((_, i) => i !== index), dirty: true }); }, children: "\u00D7" })] }), _jsxs("div", { className: css.varGrid, children: [variable.type === 'enum' ? _jsxs("label", { className: css.field, htmlFor: fieldId + '-options', children: [_jsx("span", { children: t('t2.var.options') }), _jsx("input", { id: fieldId + '-options', className: css.input, "data-v2-var-field": "options", value: variable.options, onChange: (event) => updateVariable(index, { options: event.target.value }) })] }) : null, !variable.required && _jsxs("label", { className: css.field, htmlFor: fieldId + '-default', children: [_jsx("span", { children: t('t2.var.default') }), variable.type === 'boolean' ? _jsxs("select", { id: fieldId + '-default', className: css.input, "data-v2-var-field": "default", value: variable.defaultValue, onChange: (event) => updateVariable(index, { defaultValue: event.target.value }), children: [_jsx("option", { value: "", children: t('t2.var.emptyOption') }), _jsx("option", { value: "true", children: t('t2.var.true') }), _jsx("option", { value: "false", children: t('t2.var.false') })] }) : _jsx("input", { id: fieldId + '-default', className: css.input, "data-v2-var-field": "default", value: variable.defaultValue, onChange: (event) => updateVariable(index, { defaultValue: event.target.value }) })] }), _jsxs("label", { className: css.field, htmlFor: fieldId + '-description', children: [_jsx("span", { children: t('t2.var.description') }), _jsx("input", { id: fieldId + '-description', className: css.input, "data-v2-var-field": "description", value: variable.description, onChange: (event) => updateVariable(index, { description: event.target.value }) })] })] })] }, index));
                            }), _jsx("button", { type: "button", className: css.secondaryButton, "data-v2-var-add": true, onClick: () => { if (editor !== undefined)
                                    setEditor({ ...editor, variables: [...editor.variables, { name: '', type: 'string', required: true, description: '', defaultValue: '', options: '' }], dirty: true }); }, children: t('t2.var.add') })] }), _jsxs("div", { className: css.editorActions, children: [_jsx("button", { type: "button", className: css.secondaryButton, disabled: saving, "data-v2-editor-cancel": true, onClick: requestLeaveEditor, children: t('cancel') }), _jsx("button", { type: "submit", className: css.primaryButton, disabled: saving, "data-v2-save": true, children: saving ? t('saving') : t('t2.saveNew') })] })] })), discardPrompt && editor !== undefined && (_jsxs("div", { className: css.confirmBox, role: "alertdialog", "aria-labelledby": uid + '-dirty', "data-v2-dirty-prompt": true, children: [_jsx("strong", { id: uid + '-dirty', children: t('t2.dirtyTitle') }), _jsx("p", { children: t('t2.dirtyBody') }), _jsxs("div", { className: css.inlineActions, children: [_jsx("button", { type: "button", className: css.secondaryButton, "data-v2-dirty-stay": true, onClick: () => { pendingLeaveRef.current = undefined; setDiscardPrompt(false); }, children: t('t2.dirtyStay') }), _jsx("button", { type: "button", className: css.dangerButton, "data-v2-dirty-discard": true, onClick: () => { const leave = pendingLeaveRef.current; pendingLeaveRef.current = undefined; setDiscardPrompt(false); if (leave !== undefined)
                                    leave();
                                else {
                                    setEditor(undefined);
                                    setEditorError(undefined);
                                } }, children: t('t2.dirtyLeave') })] })] })), listState === 'ready' && templates.length > 0 && editor === undefined && selected !== undefined && (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.pickerRow, children: [_jsxs("label", { className: css.field + ' ' + css.grow, children: [_jsx("span", { children: t('t2.choose') }), _jsx("select", { className: css.input, "data-v2-template-select": true, value: selectedId, onChange: (event) => selectTemplate(event.target.value), children: templates.map((item) => _jsxs("option", { value: item.id, children: [item.name, " \u00B7 v", item.version, item.builtin ? ' · ' + t('t2.builtin') : ''] }, item.id)) })] }), _jsx("button", { type: "button", className: css.secondaryButton, disabled: cloning, "data-v2-refresh": true, onClick: () => setListNonce((n) => n + 1), children: t('refresh') })] }), _jsxs("section", { className: css.card, "aria-label": t('t2.rendered'), children: [_jsxs("div", { className: css.cardHead, children: [_jsx("h4", { className: css.templateName, children: selected.name }), _jsxs("div", { className: css.pills, children: [_jsx("span", { className: css.pill, "data-tone": selected.builtin || selected.readOnly ? 'info' : 'success', "data-v2-kind": true, children: selected.builtin ? t('t2.builtin') : selected.readOnly ? t('t2.readOnly') : t('t2.custom') }), _jsx("span", { className: css.versionPill, "data-v2-version": true, children: t('t2.version', { version: selected.version }) })] })] }), _jsx("p", { className: css.goal, children: selected.definition.goal }), _jsx("p", { className: css.hint, children: selected.definition.description || t('t2.noDescription') }), _jsxs("div", { className: css.metaRow, children: [_jsx("span", { children: t('t2.meta', { members: selected.definition.members.length, tasks: selected.definition.tasks.length, model: selected.definition.members.map((m) => m.model || m.provider || '?').filter((v, i, a) => a.indexOf(v) === i).join(', ') || '—' }) }), _jsx("span", { className: css.idCode, children: selected.id })] }), _jsx("div", { className: css.inlineActions, children: _jsx("button", { type: "button", className: css.secondaryButton, disabled: cloning, "data-v2-customize": true, onClick: () => void customize(), children: cloning ? t('t2.cloning') : selected.readOnly || selected.builtin ? t('t2.editCustomize') : t('t2.editExisting') }) })] }), _jsxs("section", { className: css.card, "aria-labelledby": uid + '-variables', children: [_jsx("h4", { id: uid + '-variables', className: css.sectionTitle, children: t('t2.variables') }), _jsx("p", { className: css.hint, children: t('t2.variablesHint') }), (selected.definition.variables ?? []).length === 0 && _jsx("p", { className: css.muted, "data-v2-no-variables": true, children: t('t2.variablesNone') }), _jsx("div", { className: css.variablesGrid, children: (selected.definition.variables ?? []).map((variable) => {
                                    const inputId = uid + '-input-' + variable.name;
                                    const value = variables[variable.name] ?? '';
                                    return (_jsxs("label", { className: css.field, htmlFor: inputId, children: [_jsxs("span", { children: [_jsx("code", { className: css.varName, children: variable.name }), " ", _jsx("span", { className: css.typeTag, children: t('t2.varType.' + variable.type) }), variable.required && _jsx("span", { className: css.required, children: " *" })] }), variable.type === 'enum' ? _jsxs("select", { id: inputId, className: css.input, "data-v2-input": variable.name, value: value, onChange: (event) => setVar(variable.name, event.target.value), children: [_jsx("option", { value: "", children: t('t2.var.emptyOption') }), (variable.options ?? []).map((option) => _jsx("option", { value: option, children: option }, option))] }) : variable.type === 'boolean' ? _jsxs("select", { id: inputId, className: css.input, "data-v2-input": variable.name, value: value, onChange: (event) => setVar(variable.name, event.target.value), children: [_jsx("option", { value: "", children: t('t2.var.emptyOption') }), _jsx("option", { value: "true", children: t('t2.var.true') }), _jsx("option", { value: "false", children: t('t2.var.false') })] }) : _jsx("input", { id: inputId, className: css.input, "data-v2-input": variable.name, inputMode: variable.type === 'number' || variable.type === 'integer' ? 'decimal' : undefined, value: value, onChange: (event) => setVar(variable.name, event.target.value) }), variable.description !== undefined && _jsx("small", { className: css.hint, children: variable.description })] }, variable.name));
                                }) }), _jsx("div", { className: css.inlineActions, children: _jsx("button", { type: "button", className: css.primaryButton, disabled: previewBusy, "aria-busy": previewBusy || undefined, "data-v2-preview": true, onClick: () => void runPreview(), children: previewBusy ? t('t2.previewing') : t('t2.preview') }) }), previewError !== undefined && _jsxs("p", { className: css.errorBox, role: "alert", "data-v2-preview-error": true, children: [t('error'), ": ", previewError] }), preview !== undefined && preview.key !== currentKey && _jsx("p", { className: css.warningBox, role: "status", "data-v2-stale": true, children: t('t2.previewStale') })] }), preview !== undefined && fresh && (_jsxs("section", { className: css.card, "aria-labelledby": uid + '-rendered', "data-v2-preview-result": true, "data-ready": preview.value.ready, children: [_jsxs("div", { className: css.cardHead, children: [_jsx("h4", { id: uid + '-rendered', className: css.sectionTitle, children: t('t2.rendered') }), _jsx("span", { className: css.pill, "data-tone": preview.value.ready ? 'success' : 'warn', "data-v2-ready": true, children: preview.value.ready ? t('yes') : t('no') })] }), _jsx("p", { className: css.hint, children: t(preview.value.ready ? 't2.previewReady' : 't2.previewBlocked') }), preview.value.unresolved.length > 0 && _jsx("p", { className: css.warningBox, "data-v2-unresolved": true, children: t('t2.unresolved', { names: preview.value.unresolved.join(', ') }) }), preview.value.issues.length > 0 && _jsxs("div", { className: css.warningBox, role: "alert", "data-v2-issues": true, children: [_jsx("strong", { children: t('t2.issues') }), _jsx("ul", { children: preview.value.issues.map((issue, index) => _jsxs("li", { children: [issue.variable !== undefined ? issue.variable + ': ' : '', issue.message ?? issue.code] }, index)) })] }), preview.value.variables.some((variable) => variable.error !== undefined) && _jsx("ul", { className: css.errorList, children: preview.value.variables.filter((variable) => variable.error !== undefined).map((variable) => _jsxs("li", { children: [variable.name, ": ", variable.error] }, variable.name)) }), _jsx("p", { className: css.renderedGoal, "data-v2-rendered-goal": true, children: preview.value.definition.goal }), _jsx("h5", { className: css.subTitle, children: t('t2.membersRendered') }), _jsx("div", { className: css.tableWrap, children: _jsxs("table", { className: css.table, "data-v2-rendered-members": true, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { children: t('t2.var.name') }), _jsx("th", { children: t('t2.estimate.roles') }), _jsx("th", { children: t('rep.col.model') })] }) }), _jsx("tbody", { children: preview.value.definition.members.map((member, index) => _jsxs("tr", { children: [_jsx("td", { children: member.name }), _jsx("td", { children: member.role ?? '—' }), _jsx("td", { children: [member.provider, member.model].filter(Boolean).join(' / ') || '—' })] }, index)) })] }) }), _jsx("h5", { className: css.subTitle, children: t('t2.tasksRendered') }), preview.value.definition.tasks.length === 0 ? _jsx("p", { className: css.muted, children: t('t2.noTasks') }) : _jsx("div", { className: css.tableWrap, children: _jsxs("table", { className: css.table, "data-v2-rendered-tasks": true, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { children: t('rep.col.id') }), _jsx("th", { children: t('rep.col.subject') }), _jsx("th", { children: t('rep.col.assignee') }), _jsx("th", { children: t('dependencies') })] }) }), _jsx("tbody", { children: preview.value.definition.tasks.map((task) => _jsxs("tr", { children: [_jsx("td", { children: task.id }), _jsx("td", { children: task.subject }), _jsx("td", { children: task.assignee }), _jsx("td", { children: task.dependencies.length > 0 ? task.dependencies.join(', ') : t('t2.noDependencies') })] }, task.id)) })] }) }), _jsxs("div", { className: css.useBar, children: [_jsx("button", { type: "button", className: css.primaryButton, disabled: !ready || inserting, "data-v2-use": true, "aria-describedby": uid + '-use-hint', onClick: () => void useDraft(), children: inserting ? t('t2.inserting') : t('t2.use') }), _jsx("span", { id: uid + '-use-hint', className: css.hint, "data-v2-use-hint": true, children: ready ? t('t2.useHint') : t('t2.useNeedsPreview') })] })] })), preview !== undefined && fresh && preview.value.ready && (_jsxs("section", { className: css.card, "aria-labelledby": uid + '-estimate', "data-v2-estimate": true, children: [_jsxs("div", { className: css.cardHead, children: [_jsx("h4", { id: uid + '-estimate', className: css.sectionTitle, children: t('t2.estimate') }), _jsx("span", { className: css.pill, "data-tone": "info", children: t('t2.estimate.advisory') })] }), estimateBusy && _jsx("p", { className: css.hint, role: "status", "data-v2-estimate-loading": true, children: t('loading') }), estimateError !== undefined && _jsx("p", { className: css.warningBox, role: "alert", "data-v2-estimate-error": true, children: estimateError }), estimateFresh && estimateView !== undefined && (_jsxs("div", { "data-v2-estimate-data": true, children: [_jsxs("div", { className: css.metrics, children: [_jsxs("div", { className: css.metric, children: [_jsx("span", { children: t('t2.estimate.agents') }), _jsx("strong", { "data-v2-est-agent": true, children: formatNumber(estimateView.agents.count, locale) })] }), _jsxs("div", { className: css.metric, children: [_jsx("span", { children: t('t2.estimate.tasks') }), _jsx("strong", { "data-v2-est-tasks": true, children: estimateView.tasks.exact ? t('t2.estimate.tasksKnown', { count: formatNumber(estimateView.tasks.count, locale) }) : t('t2.estimate.tasksUnknown') })] }), _jsxs("div", { className: css.metric, children: [_jsx("span", { children: t('t2.estimate.time') }), _jsx("strong", { "data-v2-est-time": true, children: timeRange !== '' ? timeRange : t('t2.estimate.timeUnknown') })] }), _jsxs("div", { className: css.metric, children: [_jsx("span", { children: t('t2.estimate.cost') }), _jsxs("strong", { "data-v2-est-cost": true, children: [costValueText(cost?.lowUsd, locale), cost?.highUsd !== null && cost?.highUsd !== undefined && cost.highUsd !== cost.lowUsd ? ' – ' + formatUsd(cost.highUsd, locale) : ''] }), _jsx("small", { children: t(cost?.complete ? 't2.estimate.costComplete' : 't2.estimate.costIncomplete') })] })] }), _jsx("p", { className: css.hint, "data-v2-est-basis": true, children: t('t2.estimate.basis', { basis: typeof basis === 'string' ? basis : text(basis) }) }), cost !== undefined && cost.unpricedModels.length > 0 && _jsx("p", { className: css.warningBox, "data-v2-unpriced": true, children: t('t2.estimate.unpriced', { models: cost.unpricedModels.join(', ') }) }), assumptions !== undefined && _jsx("p", { className: css.hint, "data-v2-assumptions": true, children: t('t2.estimate.assumptions', { input: formatNumber(Number(assumptions['inputTokensPerTaskLow']), locale) + '–' + formatNumber(Number(assumptions['inputTokensPerTaskHigh']), locale), output: formatNumber(Number(assumptions['outputTokensPerTaskLow']), locale) + '–' + formatNumber(Number(assumptions['outputTokensPerTaskHigh']), locale), minutes: formatNumber(Number(assumptions['minutesPerTaskLow']), locale) + '–' + formatNumber(Number(assumptions['minutesPerTaskHigh']), locale) }) }), estimateView.waves.length > 0 && _jsxs(_Fragment, { children: [_jsx("h5", { className: css.subTitle, children: t('t2.estimate.waves') }), _jsx("ol", { className: css.waves, "data-v2-waves": true, children: estimateView.waves.map((wave) => _jsx("li", { children: t('t2.estimate.wave', { index: wave.index + 1, tasks: wave.taskIds.length, agents: wave.assignees.join(', '), time: wave.highMinutes > 0 ? formatMinutesRange(wave.lowMinutes, wave.highMinutes, locale) : t('t2.waveTimeUnknown') }) }, wave.index)) })] }), modelRows.length > 0 && _jsxs(_Fragment, { children: [_jsx("h5", { className: css.subTitle, children: t('t2.estimate.byModel') }), _jsx("div", { className: css.tableWrap, children: _jsxs("table", { className: css.table, "data-v2-model-costs": true, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { children: t('rep.col.model') }), _jsx("th", { children: t('t2.estimate.tasks') }), _jsx("th", { children: t('t2.estimate.cost') })] }) }), _jsx("tbody", { children: modelRows.map((row, index) => _jsxs("tr", { children: [_jsxs("td", { children: [row.model ?? '—', row.provider ? _jsxs("small", { children: [" \u00B7 ", row.provider] }) : null] }), _jsx("td", { children: formatNumber(row.tasks, locale) }), _jsx("td", { children: row.priced ? costValueText(row.lowUsd, locale) + (row.highUsd !== null && row.highUsd !== row.lowUsd ? ' – ' + formatUsd(row.highUsd, locale) : '') : t('t2.estimate.noPricing') })] }, index)) })] }) })] }), estimateView.cost.note !== undefined && _jsx("p", { className: css.hint, children: estimateView.cost.note })] }))] })), _jsxs("section", { className: css.card, "aria-labelledby": uid + '-revisions', children: [_jsxs("div", { className: css.cardHead, children: [_jsx("h4", { id: uid + '-revisions', className: css.sectionTitle, children: t('t2.revisions') }), _jsx("span", { className: css.countPill, children: revisions.length })] }), revState === 'loading' && _jsx("p", { className: css.hint, role: "status", "data-v2-revisions-loading": true, children: t('t2.revisions.loading') }), revState === 'error' && _jsx("p", { className: css.errorBox, role: "alert", children: t('t2.revisions.error') }), revState === 'ready' && revisions.length === 0 && _jsx("p", { className: css.muted, children: t('t2.revisions.empty') }), revState === 'ready' && revisions.length > 0 && (_jsxs(_Fragment, { children: [_jsx("ol", { className: css.revList, children: [...revisions].reverse().map((revision) => (_jsxs("li", { className: css.revItem, "data-v2-revision": revision.version, children: [_jsxs("div", { className: css.revHead, children: [_jsx("span", { className: css.versionPill, children: t('t2.version', { version: revision.version }) }), revision.version === selected.version && _jsx("span", { className: css.pill, "data-tone": "success", children: t('t2.rev.current') }), _jsx("span", { className: css.revAction, children: revisionActionText(revision.action) }), revision.createdAt !== undefined && _jsx("time", { className: css.hint, dateTime: revision.createdAt, children: formatDateTime(Date.parse(revision.createdAt), locale) })] }), _jsxs("div", { className: css.revMeta, children: [_jsx("span", { className: css.mono, title: revision.digest, children: shortDigest(revision.digest) }), revision.rollbackOf !== undefined && _jsxs("span", { children: [t('t2.rev.rollback'), " v", revision.rollbackOf] }), revision.note !== undefined && _jsx("span", { children: revision.note })] }), _jsxs("div", { className: css.inlineActions, children: [!selected.builtin && !selected.readOnly && revision.version !== selected.version && (rollbackVersion === revision.version ? _jsxs("span", { className: css.confirmInline, children: [_jsx("span", { children: t('t2.rev.rollbackConfirm', { version: revision.version }) }), _jsx("button", { type: "button", className: css.dangerButton, disabled: revBusy !== undefined, "data-v2-rollback-confirm": true, onClick: () => void rollback(revision.version), children: revBusy === 'rollback' ? t('t2.rev.rollingBack') : t('t2.rev.rollback') }), _jsx("button", { type: "button", className: css.secondaryButton, disabled: revBusy !== undefined, onClick: () => setRollbackVersion(undefined), children: t('cancel') })] }) : _jsx("button", { type: "button", className: css.secondaryButton, disabled: revBusy !== undefined, "data-v2-rollback": revision.version, onClick: () => { setRollbackVersion(revision.version); setCloneVersion(undefined); }, children: t('t2.rev.rollback') })), cloneVersion === revision.version ? _jsxs("span", { className: css.confirmInline, children: [_jsxs("label", { className: css.field, children: [_jsx("span", { children: t('t2.rev.cloneName') }), _jsx("input", { className: css.input, "data-v2-clone-name": true, value: cloneName, maxLength: 160, onChange: (event) => setCloneName(event.target.value) })] }), _jsx("button", { type: "button", className: css.primaryButton, disabled: revBusy !== undefined, "data-v2-clone-confirm": true, onClick: () => void cloneRevision(revision.version), children: revBusy === 'clone' ? t('t2.rev.cloning') : t('t2.rev.clone') }), _jsx("button", { type: "button", className: css.secondaryButton, disabled: revBusy !== undefined, onClick: () => setCloneVersion(undefined), children: t('cancel') })] }) : _jsx("button", { type: "button", className: css.secondaryButton, disabled: revBusy !== undefined, "data-v2-clone": revision.version, onClick: () => { setCloneName(selected.name + ' v' + String(revision.version) + ' (copy)'); setCloneVersion(revision.version); setRollbackVersion(undefined); }, children: t('t2.rev.clone') })] })] }, revision.version))) }), revisions.length > 1 && (_jsxs("div", { className: css.diffBar, children: [_jsxs("label", { className: css.field, children: [_jsx("span", { children: t('t2.rev.compareFrom') }), _jsx("select", { className: css.input, "data-v2-diff-from": true, value: revFrom, onChange: (event) => { setRevFrom(Number(event.target.value)); setDiff(undefined); }, children: revisions.map((revision) => _jsxs("option", { value: revision.version, children: ["v", revision.version] }, revision.version)) })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { children: t('t2.rev.compareTo') }), _jsx("select", { className: css.input, "data-v2-diff-to": true, value: revTo, onChange: (event) => { setRevTo(Number(event.target.value)); setDiff(undefined); }, children: revisions.map((revision) => _jsxs("option", { value: revision.version, children: ["v", revision.version] }, revision.version)) })] }), _jsx("button", { type: "button", className: css.secondaryButton, disabled: diffBusy || revFrom === revTo, "data-v2-diff-run": true, onClick: () => void compare(), children: diffBusy ? t('t2.rev.comparing') : t('t2.rev.compare') })] })), diff !== undefined && (_jsx("div", { className: css.diffResult, "data-v2-diff-result": true, "data-identical": diff.identical, children: diff.identical ? _jsx("p", { className: css.hint, children: t('t2.rev.identical') }) : _jsxs(_Fragment, { children: [_jsx("p", { className: css.hint, children: t('t2.rev.changes', { count: diff.summary.total, added: diff.summary.added, removed: diff.summary.removed, changed: diff.summary.changed }) }), _jsx("ul", { className: css.diffList, children: diff.changes.map((change, index) => _jsxs("li", { "data-diff-kind": change.kind, children: [_jsx("span", { className: css.pill, "data-tone": change.kind === 'added' ? 'success' : change.kind === 'removed' ? 'danger' : 'warn', children: t('t2.rev.' + change.kind) }), " ", _jsx("code", { className: css.diffPath, children: change.path }), _jsxs("div", { className: css.diffValues, children: [_jsx("pre", { children: diffValue(change.before, t) }), _jsx("span", { "aria-hidden": "true", children: "\u2192" }), _jsx("pre", { children: diffValue(change.after, t) })] })] }, index)) })] }) })), (selected.builtin || selected.readOnly) && _jsx("p", { className: css.hint, "data-v2-readonly-note": true, children: t('t2.rev.readOnlyNote') })] }))] }), _jsxs("section", { className: css.card, "aria-labelledby": uid + '-transfer', children: [_jsx("h4", { id: uid + '-transfer', className: css.sectionTitle, children: t('t2.transfer') }), _jsxs("div", { className: css.transferGrid, children: [_jsxs("div", { className: css.transferCol, children: [_jsx("h5", { className: css.subTitle, children: t('t2.transfer.exportTitle') }), _jsx("p", { className: css.hint, children: t('t2.transfer.exportHint') }), _jsx("button", { type: "button", className: css.secondaryButton, disabled: exporting, "data-v2-export": true, onClick: () => void exportPackage(), children: exporting ? t('t2.transfer.exporting') : t('t2.transfer.export') })] }), _jsxs("div", { className: css.transferCol, children: [_jsx("h5", { className: css.subTitle, children: t('t2.transfer.importTitle') }), _jsx("p", { className: css.hint, children: t('t2.transfer.importHint') }), _jsxs("label", { className: css.field, htmlFor: uid + '-import', children: [_jsx("span", { className: css.srOnly, children: t('t2.transfer.importTitle') }), _jsx("textarea", { id: uid + '-import', className: css.textarea + ' ' + css.monoArea, rows: 5, "data-v2-import-text": true, placeholder: t('t2.transfer.importPlaceholder'), value: importText, spellCheck: false, onChange: (event) => { setImportText(event.target.value); setOverwritePrompt(false); } })] }), _jsxs("div", { className: css.inlineActions, children: [_jsx("input", { ref: fileRef, className: css.srOnly, type: "file", accept: "application/json,.json", tabIndex: -1, "aria-hidden": "true", "data-v2-import-file": true, onChange: (event) => { void readImportFile(event); } }), _jsx("button", { type: "button", className: css.secondaryButton, disabled: importing, onClick: () => fileRef.current?.click(), children: t('t2.transfer.chooseFile') }), _jsxs("label", { className: css.field, children: [_jsx("span", { children: t('t2.transfer.collision') }), _jsx("select", { className: css.input, "data-v2-collision": true, value: collision, onChange: (event) => { setCollision(event.target.value); setOverwritePrompt(false); }, children: COLLISIONS.map((mode) => _jsx("option", { value: mode, children: t('t2.transfer.collision.' + mode) }, mode)) })] }), _jsx("button", { type: "button", className: overwritePrompt ? css.dangerButton : css.primaryButton, disabled: importing || importText.trim() === '', "data-v2-import-run": true, onClick: () => void runImport(), children: importing ? t('t2.transfer.importing') : overwritePrompt ? t('t2.transfer.confirmOverwrite') : t('t2.transfer.import') })] }), overwritePrompt && _jsx("p", { className: css.warningBox, role: "alert", "data-v2-overwrite-warning": true, children: t('t2.transfer.overwriteWarn') })] })] })] })] }))] }));
});
function estimateValue(value, key) {
    if (value === undefined)
        return '';
    return value[key];
}
TemplateStudio.displayName = 'TemplateStudio';
