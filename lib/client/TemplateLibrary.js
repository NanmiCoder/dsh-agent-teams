import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { IconShieldCheckOutline16, IconTemplatesOutline16, IconWarningOutline16 } from "./icons.js";
import { MemberEditor, TaskEditor } from "./TemplateLibraryFields.js";
import { TemplateStudio } from "./V05TemplateStudio.js";
import { v05Message } from "./v05-locales.js";
import { MAX_STUDIO_MEMBERS, STUDIO_LIMITS, TemplateRequestError, addStudioMember, addStudioTask, buildLibraryComposerText, buildTemplatePayload, createStoredTemplate, deleteStoredTemplate, duplicateStoredTemplate, getStoredTemplate, listStoredTemplates, mergeStoredTemplate, moveStudioMember, moveStudioTask, newStudioDraft, removeStudioMember, removeStudioTask, storedTemplateMatches, studioCopyDraft, studioDraftFromView, studioFingerprint, templateDateLabel, templateErrorMessage, updateStudioMember, updateStoredTemplate, updateStudioReviewPolicy, updateStudioTask, validateStudioDraft, } from "./template-library.js";
import css from './TemplateLibrary.module.css';
function noticeClass(tone) {
    if (tone === 'error')
        return `${css.notice} ${css.noticeError}`;
    if (tone === 'success')
        return `${css.notice} ${css.noticeSuccess}`;
    return `${css.notice} ${css.noticeInfo}`;
}
function editorFromView(view) {
    const draft = studioDraftFromView(view);
    return { mode: 'edit', baseId: view.id, baseVersion: view.version, baseSource: view.source, original: draft, draft };
}
export const TemplateLibraryPanel = forwardRef(function TemplateLibraryPanel({ t, active, onInsert, onClose, locale = 'vi' }, ref) {
    const uid = useId();
    const tRef = useRef(t);
    tRef.current = t;
    const [studioOpen, setStudioOpen] = useState(false);
    const studioRef = useRef(null);
    const [templates, setTemplates] = useState([]);
    const [listState, setListState] = useState('loading');
    const [listError, setListError] = useState('');
    const [query, setQuery] = useState('');
    const [notice, setNotice] = useState(undefined);
    const [editor, setEditor] = useState(undefined);
    const [issues, setIssues] = useState([]);
    const [pending, setPending] = useState(undefined);
    const [inserting, setInserting] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [discard, setDiscard] = useState(undefined);
    const [focusTick, setFocusTick] = useState(0);
    const listStateRef = useRef('loading');
    listStateRef.current = listState;
    const requestSeq = useRef(0);
    const busyRef = useRef(false);
    const mountedRef = useRef(true);
    const panelRef = useRef(null);
    const nameInputRef = useRef(null);
    const summaryRef = useRef(null);
    const deleteButtonRef = useRef(null);
    const deleteCancelRef = useRef(null);
    const keepEditingRef = useRef(null);
    const focusBeforeDiscardRef = useRef(null);
    const wasEditingRef = useRef(false);
    const lastEditingIdRef = useRef(undefined);
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            requestSeq.current += 1;
        };
    }, []);
    const refresh = useCallback(async (options) => {
        const seq = ++requestSeq.current;
        const quiet = options?.quiet === true;
        if (!quiet) {
            setListState('loading');
            setListError('');
        }
        try {
            const list = await listStoredTemplates();
            if (seq !== requestSeq.current || !mountedRef.current)
                return;
            setTemplates(list);
            setListState('ready');
            setListError('');
        }
        catch (error) {
            if (seq !== requestSeq.current || !mountedRef.current)
                return;
            const message = templateErrorMessage(error, tRef.current);
            if (quiet)
                setNotice({ tone: 'error', text: message });
            else {
                setListError(message);
                setListState('error');
            }
        }
    }, []);
    useEffect(() => { if (active)
        void refresh(); }, [active, refresh]);
    // Templates can also be created by the captain's AI tools; pick those up when the window regains focus.
    useEffect(() => {
        if (!active)
            return;
        const onFocus = () => {
            if (busyRef.current || listStateRef.current !== 'ready')
                return;
            void refresh({ quiet: true });
        };
        window.addEventListener('focus', onFocus);
        return () => window.removeEventListener('focus', onFocus);
    }, [active, refresh]);
    useEffect(() => {
        if (focusTick === 0)
            return;
        nameInputRef.current?.focus();
        nameInputRef.current?.select();
    }, [focusTick]);
    useEffect(() => {
        if (confirmDelete)
            deleteCancelRef.current?.focus();
    }, [confirmDelete]);
    useEffect(() => {
        if (discard !== undefined)
            keepEditingRef.current?.focus();
    }, [discard]);
    useEffect(() => {
        if (editor !== undefined) {
            wasEditingRef.current = true;
            lastEditingIdRef.current = editor.baseId;
            return;
        }
        if (!wasEditingRef.current)
            return;
        wasEditingRef.current = false;
        const id = lastEditingIdRef.current;
        requestAnimationFrame(() => {
            const rows = panelRef.current?.querySelectorAll('[data-template-row]') ?? [];
            const row = id === undefined ? undefined : Array.from(rows).find((item) => item.dataset.templateRow === id);
            const target = row?.querySelector('[data-template-edit]') ?? panelRef.current?.querySelector('[data-template-new]');
            target?.focus();
        });
    }, [editor]);
    const dirty = editor !== undefined && studioFingerprint(editor.draft) !== studioFingerprint(editor.original);
    const editedTemplate = editor?.mode === 'edit' && editor.baseId !== undefined
        ? templates.find((item) => item.id === editor.baseId)
        : undefined;
    let stale;
    if (editor?.mode === 'edit' && editor.baseId !== undefined && listState === 'ready') {
        if (editedTemplate === undefined)
            stale = 'missing';
        else if (editedTemplate.version !== editor.baseVersion)
            stale = 'changed';
    }
    const issuePaths = useMemo(() => new Set(issues.map((issue) => issue.path)), [issues]);
    const visible = useMemo(() => templates.filter((item) => storedTemplateMatches(item, query)), [templates, query]);
    const builtinViews = visible.filter((item) => item.builtin);
    const customViews = visible.filter((item) => !item.builtin);
    const busy = pending !== undefined || inserting;
    function applyDraft(next) {
        setEditor((prev) => (prev === undefined ? prev : { ...prev, draft: next }));
        setIssues([]);
        setNotice(undefined);
        setConfirmDelete(false);
        setDiscard(undefined);
    }
    function guard(run) {
        if (studioOpen) {
            studioRef.current?.guardLeave(run);
            return;
        }
        if (dirty) {
            focusBeforeDiscardRef.current = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null;
            setDiscard({ run });
            return;
        }
        setDiscard(undefined);
        run();
    }
    function keepEditing() {
        setDiscard(undefined);
        const target = focusBeforeDiscardRef.current;
        requestAnimationFrame(() => target?.focus());
    }
    useImperativeHandle(ref, () => ({
        requestClose: () => { if (studioOpen) {
            studioRef.current?.requestClose();
            return;
        } guard(onClose); },
        guardLeave: (run) => guard(run),
    }));
    function startCreate(draft = newStudioDraft()) {
        setEditor({ mode: 'create', original: draft, draft });
        setIssues([]);
        setConfirmDelete(false);
        setDiscard(undefined);
        setNotice(undefined);
        setFocusTick((n) => n + 1);
    }
    function openCreate() { guard(() => startCreate()); }
    function openEdit(view) {
        if (view.readOnly || view.builtin)
            return;
        guard(() => {
            setEditor(editorFromView(view));
            setIssues([]);
            setConfirmDelete(false);
            setDiscard(undefined);
            setNotice(undefined);
            setFocusTick((n) => n + 1);
        });
    }
    async function insertView(view) {
        if (inserting || pending !== undefined)
            return;
        setNotice(undefined);
        setInserting(true);
        let filled = false;
        try {
            filled = await onInsert(buildLibraryComposerText(view, tRef.current));
        }
        catch {
            filled = false;
        }
        if (!mountedRef.current)
            return;
        setInserting(false);
        if (filled === true) {
            onClose();
            return;
        }
        setNotice({ tone: 'error', text: tRef.current('template.insertFailed') });
    }
    function goBack() {
        guard(() => {
            setEditor(undefined);
            setIssues([]);
            setConfirmDelete(false);
            setDiscard(undefined);
            setNotice(undefined);
        });
    }
    function discardEdits() {
        if (editor === undefined)
            return;
        setEditor({ ...editor, draft: editor.original });
        setIssues([]);
        setConfirmDelete(false);
        setDiscard(undefined);
        setNotice(undefined);
    }
    function focusSummary() {
        requestAnimationFrame(() => {
            const node = summaryRef.current;
            if (node === null)
                return;
            node.focus();
            node.scrollIntoView?.({ block: 'nearest' });
        });
    }
    function loadLatest() {
        if (editedTemplate === undefined)
            return;
        setEditor(editorFromView(editedTemplate));
        setIssues([]);
        setConfirmDelete(false);
        setDiscard(undefined);
        setNotice({ tone: 'info', text: t('template.lib.notice.loadedLatest', { version: editedTemplate.version }) });
    }
    function saveAsCopy() {
        if (editor === undefined)
            return;
        const copy = studioCopyDraft(editor.draft);
        setEditor({ mode: 'create', original: copy, draft: copy });
        setIssues([]);
        setConfirmDelete(false);
        setDiscard(undefined);
        setFocusTick((n) => n + 1);
        setNotice({ tone: 'info', text: t('template.lib.notice.copySwitched') });
    }
    async function save() {
        if (editor === undefined || busyRef.current)
            return;
        const validation = validateStudioDraft(editor.draft, t);
        setIssues(validation);
        setConfirmDelete(false);
        if (validation.length > 0) {
            setNotice({ tone: 'error', text: t('template.lib.notice.fixErrors', { count: validation.length }) });
            focusSummary();
            return;
        }
        busyRef.current = true;
        setPending({ kind: 'saving' });
        setNotice(undefined);
        setDiscard(undefined);
        try {
            if (editor.mode === 'edit' && editor.baseId !== undefined) {
                let latest;
                try {
                    // The update route has no version precondition; read first so an AI or other tab update is never silently overwritten.
                    latest = await getStoredTemplate(editor.baseId);
                }
                catch (error) {
                    if (error instanceof TemplateRequestError && error.code === 'not_found') {
                        setTemplates((prev) => prev.filter((item) => item.id !== editor.baseId));
                    }
                    setNotice({ tone: 'error', text: templateErrorMessage(error, t) });
                    return;
                }
                if (!mountedRef.current)
                    return;
                if (latest.version !== editor.baseVersion) {
                    setTemplates((prev) => mergeStoredTemplate(prev, latest));
                    setNotice({ tone: 'error', text: t('template.lib.notice.versionConflict', { base: editor.baseVersion ?? '?', current: latest.version }) });
                    return;
                }
            }
            const payload = buildTemplatePayload(editor.draft, { forCreate: editor.mode === 'create' });
            const saved = editor.mode === 'create'
                ? await createStoredTemplate(payload)
                : await updateStoredTemplate(editor.baseId ?? '', payload);
            if (!mountedRef.current)
                return;
            setTemplates((prev) => mergeStoredTemplate(prev, saved));
            const next = editorFromView(saved);
            setEditor(next);
            setIssues([]);
            setConfirmDelete(false);
            setDiscard(undefined);
            setNotice({
                tone: 'success',
                text: t(editor.mode === 'create' ? 'template.lib.notice.created' : 'template.lib.notice.saved', { name: saved.name, version: saved.version }),
            });
        }
        catch (error) {
            if (!mountedRef.current)
                return;
            if (error instanceof TemplateRequestError) {
                const targetId = editor.baseId;
                if (error.code === 'not_found' && targetId !== undefined)
                    setTemplates((prev) => prev.filter((item) => item.id !== targetId));
                if (error.code === 'immutable' || error.code === 'not_found')
                    void refresh({ quiet: true });
            }
            setNotice({ tone: 'error', text: templateErrorMessage(error, t) });
        }
        finally {
            busyRef.current = false;
            if (mountedRef.current)
                setPending(undefined);
        }
    }
    async function confirmDeleteNow() {
        if (editor === undefined || editor.mode !== 'edit' || editor.baseId === undefined || busyRef.current || stale !== undefined)
            return;
        const targetId = editor.baseId;
        const targetName = editor.draft.name.trim() || targetId;
        busyRef.current = true;
        setPending({ kind: 'deleting' });
        setNotice(undefined);
        try {
            await deleteStoredTemplate(targetId);
            if (!mountedRef.current)
                return;
            setTemplates((prev) => prev.filter((item) => item.id !== targetId));
            setEditor(undefined);
            setIssues([]);
            setConfirmDelete(false);
            setDiscard(undefined);
            setNotice({ tone: 'success', text: t('template.lib.notice.deleted', { name: targetName }) });
        }
        catch (error) {
            if (!mountedRef.current)
                return;
            if (error instanceof TemplateRequestError && error.code === 'not_found') {
                setTemplates((prev) => prev.filter((item) => item.id !== targetId));
                setEditor(undefined);
                setIssues([]);
                setConfirmDelete(false);
                setDiscard(undefined);
                setNotice({ tone: 'info', text: t('template.lib.notice.alreadyDeleted', { name: targetName }) });
            }
            else {
                setNotice({ tone: 'error', text: templateErrorMessage(error, t) });
            }
        }
        finally {
            busyRef.current = false;
            if (mountedRef.current)
                setPending(undefined);
        }
    }
    async function duplicateView(view) {
        if (busyRef.current)
            return;
        busyRef.current = true;
        setPending({ kind: 'duplicating', id: view.id });
        setDiscard(undefined);
        setNotice(undefined);
        try {
            const saved = await duplicateStoredTemplate(view.id);
            if (!mountedRef.current)
                return;
            setTemplates((prev) => mergeStoredTemplate(prev, saved));
            setEditor(editorFromView(saved));
            setIssues([]);
            setConfirmDelete(false);
            setFocusTick((n) => n + 1);
            setNotice({ tone: 'success', text: t('template.lib.notice.duplicated', { name: saved.name }) });
        }
        catch (error) {
            if (mountedRef.current)
                setNotice({ tone: 'error', text: templateErrorMessage(error, t) });
        }
        finally {
            busyRef.current = false;
            if (mountedRef.current)
                setPending(undefined);
        }
    }
    function onSubmit(event) {
        event.preventDefault();
        void save();
    }
    function changeField(key, value) {
        if (editor === undefined)
            return;
        applyDraft({ ...editor.draft, [key]: value });
    }
    function changeReviewField(key, value) {
        if (editor === undefined)
            return;
        applyDraft(updateStudioReviewPolicy(editor.draft, { [key]: value }));
    }
    function changeMember(index, patch) {
        if (editor === undefined)
            return;
        applyDraft(updateStudioMember(editor.draft, index, patch));
    }
    function changeTask(index, patch) {
        if (editor === undefined)
            return;
        applyDraft(updateStudioTask(editor.draft, index, patch));
    }
    function renderCard(view) {
        const date = templateDateLabel(view);
        const def = view.definition;
        const duplicating = pending?.kind === 'duplicating' && pending.id === view.id;
        const snapshot = view.source === 'snapshot';
        const planning = def.taskPlanning === 'seed' ? t('template.lib.taskPlanning.seed') : t('template.lib.taskPlanning.captain');
        const meta = [t('template.lib.membersCount', { count: def.members.length }), planning, view.id].join(' · ');
        return (_jsxs("li", { className: css.card, "data-template-row": view.id, "data-template-kind": view.builtin ? 'builtin' : snapshot ? 'snapshot' : 'custom', children: [_jsxs("div", { className: css.cardMain, children: [_jsxs("div", { className: css.cardTags, children: [view.builtin
                                    ? _jsx("span", { className: `${css.badge} ${css.badgeBuiltin}`, "data-badge": "builtin", children: t('template.lib.badge.builtin') })
                                    : view.readOnly
                                        ? _jsx("span", { className: css.badge, "data-badge": "readonly", children: t('template.lib.badge.readOnly') })
                                        : _jsx("span", { className: `${css.badge} ${css.badgeCustom}`, "data-badge": "custom", children: snapshot ? t('template.lib.badge.snapshot') : t('template.lib.badge.custom') }), _jsx("span", { className: css.versionPill, "data-template-version": true, children: t('template.lib.version', { version: view.version }) }), date !== '' && _jsx("span", { className: css.dateText, children: date }), view.readOnly && _jsx("span", { className: css.lockText, children: t('template.lib.builtinLocked') })] }), _jsx("h4", { className: css.cardName, children: view.name }), _jsx("p", { className: css.cardGoal, children: def.goal }), _jsx("p", { className: css.cardMeta, children: meta })] }), _jsxs("div", { className: css.cardActions, children: [_jsx("button", { type: "button", className: `${css.cardBtn} ${css.cardPrimary}`, "data-template-use": true, disabled: busy, "aria-busy": inserting || undefined, "aria-label": `${t(inserting ? 'template.inserting' : 'template.lib.useDraft')}: ${view.name}`, onClick: () => guard(() => { void insertView(view); }), children: t(inserting ? 'template.inserting' : 'template.lib.useDraft') }), !view.readOnly && !view.builtin && (_jsx("button", { type: "button", className: css.cardBtn, "data-template-edit": true, disabled: busy, "aria-label": `${t('template.lib.edit')}: ${view.name}`, onClick: () => openEdit(view), children: t('template.lib.edit') })), _jsx("button", { type: "button", className: css.cardBtn, "data-template-duplicate": true, disabled: busy, "aria-label": `${t(duplicating ? 'template.lib.duplicating' : 'template.lib.duplicate')}: ${view.name}`, onClick: () => guard(() => void duplicateView(view)), children: duplicating ? t('template.lib.duplicating') : t('template.lib.duplicate') })] })] }, view.id));
    }
    const invalidPath = (path) => (issuePaths.has(path) ? true : undefined);
    const instructionsOpen = issues.some((issue) => issue.path === 'protocol' || issue.path === 'executionPrompt' || issue.path === 'taskPlanning' || issue.path.startsWith('fallback'));
    const reviewOpen = issues.some((issue) => issue.path.startsWith('reviewPolicy'));
    const draft = editor?.draft;
    const editedName = draft?.name.trim() || editor?.baseId || '';
    const taskPlanning = draft?.taskPlanning ?? 'captain';
    const selectedReview = draft?.reviewPolicy;
    const dateForEdit = editor?.mode === 'edit' && editor.baseId !== undefined ? templates.find((item) => item.id === editor.baseId) : undefined;
    const editDate = dateForEdit === undefined ? '' : templateDateLabel(dateForEdit);
    return (_jsxs("div", { className: css.panel, ref: panelRef, "data-template-library": true, "data-template-library-state": listState, children: [discard !== undefined && (_jsxs("div", { className: css.discardBar, role: "group", "aria-label": t('template.lib.discardTitle'), "data-template-discard": true, children: [_jsx("span", { children: t('template.lib.discardPrompt') }), _jsxs("div", { className: css.discardActions, children: [_jsx("button", { type: "button", ref: keepEditingRef, className: css.secondaryBtn, "data-template-keep-editing": true, onClick: keepEditing, children: t('template.lib.keepEditing') }), _jsx("button", { type: "button", className: `${css.secondaryBtn} ${css.dangerText}`, "data-template-discard-confirm": true, onClick: () => { const run = discard.run; setDiscard(undefined); run(); }, children: t('template.lib.discard') })] })] })), editor === undefined && !studioOpen && (_jsxs("div", { className: css.browser, "data-template-browser": true, children: [_jsxs("div", { className: css.toolbar, children: [_jsxs("label", { className: css.search, children: [_jsx("span", { className: css.srOnly, children: t('template.lib.searchLabel') }), _jsx("input", { type: "search", className: css.input, "data-template-search": true, placeholder: t('template.lib.searchPlaceholder'), value: query, autoComplete: "off", spellCheck: false, onChange: (event) => setQuery(event.target.value) })] }), _jsx("button", { type: "button", className: css.secondaryBtn, "data-template-refresh": true, disabled: busy || listState === 'loading', onClick: () => { if (busyRef.current)
                                    return; setNotice(undefined); void refresh(); }, children: t('template.lib.refresh') }), _jsx("button", { type: "button", className: css.secondaryBtn, "data-template-v2-open": true, onClick: () => { if (busyRef.current)
                                    return; setNotice(undefined); setStudioOpen(true); }, children: v05Message(locale, 't2.open') }), _jsxs("button", { type: "button", className: css.primaryBtn, "data-template-new": true, disabled: busy, onClick: openCreate, children: [_jsx("span", { "aria-hidden": "true", children: "+" }), " ", t('template.lib.new')] })] }), _jsxs("p", { className: css.policyNote, "data-template-library-note": true, children: [_jsx(IconShieldCheckOutline16, {}), _jsx("span", { children: t('template.lib.note') })] }), notice !== undefined && (_jsx("p", { className: noticeClass(notice.tone), role: notice.tone === 'error' ? 'alert' : 'status', "data-library-notice": true, children: notice.text })), listState === 'loading' && (_jsxs("div", { className: css.loading, role: "status", "data-template-loading": true, children: [_jsx("span", { className: css.spinner, "aria-hidden": "true" }), _jsx("span", { children: t('template.lib.loading') })] })), listState === 'error' && (_jsxs("div", { className: css.errorBox, role: "alert", "data-template-list-error": true, children: [_jsx(IconWarningOutline16, {}), _jsxs("div", { className: css.errorBody, children: [_jsx("p", { children: listError }), _jsx("button", { type: "button", className: css.secondaryBtn, "data-template-retry": true, onClick: () => void refresh(), children: t('template.lib.retry') })] })] })), listState === 'ready' && (_jsxs(_Fragment, { children: [templates.length === 0 && (_jsxs("div", { className: `${css.empty} ${css.emptyLibrary}`, "data-template-empty": true, children: [_jsx(IconTemplatesOutline16, {}), _jsx("h4", { className: css.emptyTitle, children: t('template.lib.emptyTitle') }), _jsx("p", { children: t('template.lib.emptyBody') }), _jsxs("button", { type: "button", className: css.primaryBtn, "data-template-new-empty": true, disabled: busy, onClick: openCreate, children: [_jsx("span", { "aria-hidden": "true", children: "+" }), " ", t('template.lib.new')] })] })), templates.length > 0 && visible.length === 0 && (_jsxs("div", { className: css.empty, "data-template-no-results": true, children: [_jsx("h4", { className: css.emptyTitle, children: t('template.lib.noResultsTitle', { query: query.trim() }) }), _jsx("p", { children: t('template.lib.noResultsBody') }), _jsx("button", { type: "button", className: css.secondaryBtn, "data-template-clear-search": true, onClick: () => setQuery(''), children: t('template.lib.clearSearch') })] })), builtinViews.length > 0 && (_jsxs("section", { className: css.group, "aria-label": t('template.lib.group.builtin'), "data-template-group": "builtin", children: [_jsxs("div", { className: css.groupHead, children: [_jsx("h4", { className: css.groupTitle, children: t('template.lib.group.builtin') }), _jsx("span", { className: css.groupCount, children: builtinViews.length })] }), _jsx("ul", { className: css.cards, children: builtinViews.map(renderCard) })] })), (customViews.length > 0 || (query.trim() === '' && builtinViews.length > 0)) && (_jsxs("section", { className: css.group, "aria-label": t('template.lib.group.custom'), "data-template-group": "custom", children: [_jsxs("div", { className: css.groupHead, children: [_jsx("h4", { className: css.groupTitle, children: t('template.lib.group.custom') }), _jsx("span", { className: css.groupCount, children: customViews.length })] }), customViews.length === 0
                                        ? (_jsxs("div", { className: css.emptyCustom, "data-template-custom-empty": true, children: [_jsx("p", { children: t('template.lib.customEmpty') }), _jsxs("button", { type: "button", className: css.secondaryBtn, "data-template-new-empty": true, disabled: busy, onClick: openCreate, children: [_jsx("span", { "aria-hidden": "true", children: "+" }), " ", t('template.lib.new')] })] }))
                                        : _jsx("ul", { className: css.cards, children: customViews.map(renderCard) })] }))] }))] })), studioOpen && (_jsx(TemplateStudio, { ref: studioRef, locale: locale, onInsertDraft: async (draft) => {
                    const filled = await onInsert(draft);
                    if (filled) {
                        setStudioOpen(false);
                        onClose();
                    }
                    return filled;
                }, onClose: () => setStudioOpen(false) })), editor !== undefined && (_jsxs("form", { className: css.editor, onSubmit: onSubmit, noValidate: true, "data-template-editor": editor.mode, "data-template-editor-id": editor.baseId ?? '', children: [_jsxs("button", { type: "button", className: css.backBtn, "data-template-editor-back": true, onClick: goBack, children: [_jsx("span", { "aria-hidden": "true", children: "\u2190" }), " ", t('template.lib.backToLibrary')] }), _jsxs("div", { className: css.editorTitleRow, children: [_jsx("h3", { className: css.editorTitle, children: editor.mode === 'create' ? t('template.lib.editor.create') : t('template.lib.editor.edit') }), editor.mode === 'edit' && editor.baseVersion !== undefined && _jsx("span", { className: css.versionPill, "data-editor-version": true, children: t('template.lib.version', { version: editor.baseVersion }) }), editor.mode === 'edit' && (_jsx("span", { className: `${css.badge} ${css.badgeCustom}`, children: editor.baseSource === 'snapshot' ? t('template.lib.badge.snapshot') : t('template.lib.badge.custom') }))] }), _jsx("p", { className: css.editorSub, children: t('template.lib.editor.subtitle') }), editDate !== '' && _jsx("p", { className: css.editorDate, children: t('template.lib.updatedAt', { date: editDate }) }), stale !== undefined && (_jsxs("div", { className: css.staleBanner, role: "alert", "data-template-stale": stale, children: [_jsx(IconWarningOutline16, {}), _jsxs("div", { className: css.staleBody, children: [_jsx("strong", { children: t(stale === 'missing' ? 'template.lib.stale.missingTitle' : 'template.lib.stale.changedTitle', { name: editedName, version: editedTemplate?.version ?? editor.baseVersion ?? '' }) }), _jsx("p", { children: stale === 'missing' ? t('template.lib.stale.missingBody') : t(dirty ? 'template.lib.stale.changedDirty' : 'template.lib.stale.changedClean', { base: editor.baseVersion ?? '?', current: editedTemplate?.version ?? '?' }) }), _jsxs("div", { className: css.staleActions, children: [stale === 'changed' && editedTemplate !== undefined && (_jsx("button", { type: "button", className: css.secondaryBtn, "data-template-load-latest": true, disabled: busy, onClick: loadLatest, children: t('template.lib.stale.loadLatest', { version: editedTemplate.version }) })), _jsx("button", { type: "button", className: css.secondaryBtn, "data-template-save-copy": true, disabled: busy, onClick: saveAsCopy, children: t('template.lib.stale.saveCopy') })] })] })] })), issues.length > 0 && (_jsxs("div", { className: css.errorSummary, role: "alert", tabIndex: -1, ref: summaryRef, "data-template-errors": true, children: [_jsxs("h4", { className: css.errorSummaryTitle, children: [_jsx(IconWarningOutline16, {}), " ", t('template.lib.errorsTitle', { count: issues.length })] }), _jsx("ul", { className: css.errorList, children: issues.map((issue, index) => _jsx("li", { children: issue.message }, `${issue.path}-${index}`)) })] })), _jsxs("section", { className: css.section, "aria-label": t('template.lib.section.basics'), children: [_jsx("h4", { className: css.sectionTitle, children: t('template.lib.section.basics') }), _jsxs("div", { className: css.grid2, children: [_jsxs("label", { className: css.field, children: [_jsxs("span", { className: css.label, children: [t('template.lib.field.name'), _jsx("span", { className: css.required, "aria-hidden": "true", children: " *" })] }), _jsx("input", { ref: nameInputRef, className: css.input, "data-template-field": "name", type: "text", value: editor.draft.name, maxLength: STUDIO_LIMITS.name, required: true, placeholder: t('template.lib.namePlaceholder'), "aria-invalid": invalidPath('name'), onChange: (event) => changeField('name', event.target.value) })] }), editor.mode === 'create'
                                        ? (_jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: t('template.lib.field.id') }), _jsx("input", { className: css.input, "data-template-field": "id", type: "text", value: editor.draft.id, maxLength: 64, placeholder: t('template.lib.idPlaceholder'), autoComplete: "off", autoCapitalize: "none", spellCheck: false, "aria-invalid": invalidPath('id'), "aria-describedby": `${uid}-id-hint`, onChange: (event) => changeField('id', event.target.value) }), _jsx("span", { className: css.hint, id: `${uid}-id-hint`, children: t('template.lib.idHint') })] }))
                                        : (_jsxs("div", { className: css.readonlyField, children: [_jsx("span", { className: css.label, children: t('template.lib.field.id') }), _jsx("code", { className: css.code, "data-template-id": true, children: editor.baseId }), _jsx("span", { className: css.hint, children: t('template.lib.idImmutable') })] }))] }), _jsxs("label", { className: css.field, children: [_jsxs("span", { className: css.label, children: [t('template.lib.field.goal'), _jsx("span", { className: css.required, "aria-hidden": "true", children: " *" })] }), _jsx("textarea", { className: css.textarea, "data-template-field": "goal", rows: 3, value: editor.draft.goal, maxLength: STUDIO_LIMITS.goal, required: true, placeholder: t('template.lib.goalPlaceholder'), "aria-invalid": invalidPath('goal'), onChange: (event) => changeField('goal', event.target.value) })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: t('template.lib.field.description') }), _jsx("textarea", { className: css.textarea, "data-template-field": "description", rows: 2, value: editor.draft.description, maxLength: STUDIO_LIMITS.description, placeholder: t('template.lib.descriptionPlaceholder'), "aria-invalid": invalidPath('description'), onChange: (event) => changeField('description', event.target.value) })] })] }), _jsxs("details", { className: `${css.section} ${css.details}`, open: instructionsOpen || undefined, children: [_jsx("summary", { className: css.sectionSummary, children: t('template.lib.section.instructions') }), _jsxs("div", { className: css.detailsBody, children: [_jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: t('template.lib.planningLabel') }), _jsxs("select", { className: css.select, "data-template-field": "taskPlanning", value: editor.draft.taskPlanning, "aria-describedby": `${uid}-planning-hint`, onChange: (event) => changeField('taskPlanning', event.target.value === 'seed' ? 'seed' : 'captain'), children: [_jsx("option", { value: "captain", children: t('template.lib.taskPlanning.captain') }), _jsx("option", { value: "seed", children: t('template.lib.taskPlanning.seed') })] }), _jsx("span", { className: css.hint, id: `${uid}-planning-hint`, children: taskPlanning === 'seed' ? t('template.lib.planning.seedHint') : t('template.lib.planning.captainHint') })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: t('template.lib.field.protocol') }), _jsx("textarea", { className: css.textarea, "data-template-field": "protocol", rows: 3, value: editor.draft.protocol, maxLength: STUDIO_LIMITS.protocol, placeholder: t('template.lib.protocolPlaceholder'), "aria-invalid": invalidPath('protocol'), onChange: (event) => changeField('protocol', event.target.value) })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: t('template.lib.field.executionPrompt') }), _jsx("textarea", { className: css.textarea, "data-template-field": "executionPrompt", rows: 3, value: editor.draft.executionPrompt, maxLength: STUDIO_LIMITS.executionPrompt, placeholder: t('template.lib.executionPromptPlaceholder'), "aria-invalid": invalidPath('executionPrompt'), onChange: (event) => changeField('executionPrompt', event.target.value) })] }), _jsxs("div", { className: css.field, children: [_jsx("span", { className: css.label, children: t('template.lib.field.fallback') }), _jsxs("div", { className: css.pair, children: [_jsx("input", { className: css.input, "data-template-field": "fallbackProvider", value: editor.draft.fallbackProvider, maxLength: STUDIO_LIMITS.provider, placeholder: t('template.lib.field.provider'), "aria-label": `${t('template.lib.field.fallback')} ${t('template.lib.field.provider')}`, autoComplete: "off", spellCheck: false, "aria-invalid": invalidPath('fallback') || invalidPath('fallback.provider'), onChange: (event) => changeField('fallbackProvider', event.target.value) }), _jsx("input", { className: css.input, "data-template-field": "fallbackModel", value: editor.draft.fallbackModel, maxLength: STUDIO_LIMITS.model, placeholder: t('template.lib.field.model'), "aria-label": `${t('template.lib.field.fallback')} ${t('template.lib.field.model')}`, autoComplete: "off", spellCheck: false, "aria-invalid": invalidPath('fallback') || invalidPath('fallback.model'), onChange: (event) => changeField('fallbackModel', event.target.value) })] }), _jsx("span", { className: css.hint, children: t('template.lib.pairHint') })] })] })] }), _jsxs("section", { className: css.section, "aria-label": t('template.lib.section.members', { count: editor.draft.members.length }), children: [_jsxs("div", { className: css.sectionHead, children: [_jsx("h4", { className: css.sectionTitle, children: t('template.lib.section.members', { count: editor.draft.members.length }) }), _jsxs("button", { type: "button", className: css.addBtn, "data-template-add-member": true, disabled: busy || editor.draft.members.length >= MAX_STUDIO_MEMBERS, onClick: () => applyDraft(addStudioMember(editor.draft)), children: [_jsx("span", { "aria-hidden": "true", children: "+" }), " ", t('template.lib.addMember')] })] }), _jsx("p", { className: css.hint, children: t('template.lib.membersHint', { max: MAX_STUDIO_MEMBERS }) }), issuePaths.has('members') && _jsx("p", { className: css.inlineError, "data-members-error": true, children: t('template.lib.validation.membersRequired') }), _jsx("ol", { className: css.itemList, children: editor.draft.members.map((member, index) => (_jsx(MemberEditor, { t: t, member: member, index: index, count: editor.draft.members.length, invalid: issuePaths, onChange: (patch) => changeMember(index, patch), onMove: (delta) => applyDraft(moveStudioMember(editor.draft, index, delta)), onRemove: () => applyDraft(removeStudioMember(editor.draft, index)) }, index))) })] }), editor.draft.taskPlanning === 'seed' && (_jsxs("section", { className: css.section, "aria-label": t('template.lib.section.tasks', { count: editor.draft.tasks.length }), "data-template-tasks": true, children: [_jsxs("div", { className: css.sectionHead, children: [_jsx("h4", { className: css.sectionTitle, children: t('template.lib.section.tasks', { count: editor.draft.tasks.length }) }), _jsxs("button", { type: "button", className: css.addBtn, "data-template-add-task": true, disabled: busy, onClick: () => applyDraft(addStudioTask(editor.draft)), children: [_jsx("span", { "aria-hidden": "true", children: "+" }), " ", t('template.lib.addTask')] })] }), _jsx("p", { className: css.hint, children: t('template.lib.tasksHint') }), editor.draft.tasks.length === 0 && _jsx("p", { className: css.tasksEmpty, "data-template-tasks-empty": true, children: t('template.lib.tasksEmpty') }), _jsx("ol", { className: css.itemList, children: editor.draft.tasks.map((task, index) => (_jsx(TaskEditor, { t: t, task: task, index: index, count: editor.draft.tasks.length, members: editor.draft.members, invalid: issuePaths, onChange: (patch) => changeTask(index, patch), onMove: (delta) => applyDraft(moveStudioTask(editor.draft, index, delta)), onRemove: () => applyDraft(removeStudioTask(editor.draft, index)) }, index))) })] })), _jsxs("details", { className: `${css.section} ${css.details}`, open: reviewOpen || undefined, children: [_jsx("summary", { className: css.sectionSummary, children: t('template.lib.section.review') }), _jsxs("div", { className: css.detailsBody, children: [_jsx("p", { className: css.hint, children: t('template.lib.review.hint') }), _jsxs("div", { className: css.grid4, children: [_jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: t('template.lib.review.requirementsMin') }), _jsx("input", { className: css.input, "data-review-field": "requirementsMinRounds", type: "text", inputMode: "numeric", maxLength: 4, value: editor.draft.reviewPolicy.requirementsMinRounds, placeholder: t('template.lib.review.defaultPlaceholder'), "aria-invalid": invalidPath('reviewPolicy'), onChange: (event) => changeReviewField('requirementsMinRounds', event.target.value) })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: t('template.lib.review.requirementsMax') }), _jsx("input", { className: css.input, "data-review-field": "requirementsMaxRounds", type: "text", inputMode: "numeric", maxLength: 4, value: editor.draft.reviewPolicy.requirementsMaxRounds, placeholder: t('template.lib.review.defaultPlaceholder'), "aria-invalid": invalidPath('reviewPolicy') || invalidPath('reviewPolicy.requirementsMaxRounds'), onChange: (event) => changeReviewField('requirementsMaxRounds', event.target.value) })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: t('template.lib.review.codeMax') }), _jsx("input", { className: css.input, "data-review-field": "codeMaxRounds", type: "text", inputMode: "numeric", maxLength: 4, value: editor.draft.reviewPolicy.codeMaxRounds, placeholder: t('template.lib.review.defaultPlaceholder'), "aria-invalid": invalidPath('reviewPolicy'), onChange: (event) => changeReviewField('codeMaxRounds', event.target.value) })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: t('template.lib.review.repairMax') }), _jsx("input", { className: css.input, "data-review-field": "maxRepairAttempts", type: "text", inputMode: "numeric", maxLength: 4, value: editor.draft.reviewPolicy.maxRepairAttempts, placeholder: t('template.lib.review.defaultPlaceholder'), "aria-invalid": invalidPath('reviewPolicy'), onChange: (event) => changeReviewField('maxRepairAttempts', event.target.value) })] })] }), _jsxs("label", { className: css.field, children: [_jsx("span", { className: css.label, children: t('template.lib.review.requiredReviewers') }), _jsx("textarea", { className: css.textarea, "data-review-field": "requiredReviewers", rows: 2, value: editor.draft.reviewPolicy.requiredReviewers, maxLength: 4000, placeholder: t('template.lib.review.requiredReviewersPlaceholder'), "aria-invalid": invalidPath('reviewPolicy.requiredReviewers'), onChange: (event) => changeReviewField('requiredReviewers', event.target.value) }), _jsx("span", { className: css.hint, children: t('template.lib.review.requiredReviewersHint') })] })] })] }), _jsxs("div", { className: css.actionBar, children: [notice !== undefined && (_jsx("p", { className: noticeClass(notice.tone), role: notice.tone === 'error' ? 'alert' : 'status', "data-library-notice": true, children: notice.text })), confirmDelete
                                ? (_jsxs("div", { className: css.confirmDelete, "data-template-delete-confirm": true, children: [_jsxs("p", { className: css.confirmText, children: [_jsx("strong", { children: t('template.lib.deleteConfirmTitle') }), " ", t('template.lib.deleteConfirm', { name: editedName })] }), _jsxs("div", { className: css.barButtons, children: [_jsx("button", { type: "button", ref: deleteCancelRef, className: css.secondaryBtn, "data-template-delete-cancel": true, disabled: pending?.kind === 'deleting', onClick: () => { setConfirmDelete(false); requestAnimationFrame(() => deleteButtonRef.current?.focus()); }, children: t('template.lib.cancel') }), _jsx("button", { type: "button", className: css.dangerBtn, "data-template-delete-confirm-button": true, disabled: pending?.kind === 'deleting', onClick: () => void confirmDeleteNow(), children: pending?.kind === 'deleting' ? t('template.lib.deleting') : t('template.lib.deleteConfirmAction') })] })] }))
                                : (_jsxs("div", { className: css.barButtons, children: [dirty && _jsx("button", { type: "button", className: css.secondaryBtn, "data-template-revert": true, disabled: busy, onClick: discardEdits, children: t('template.lib.revert') }), editor.mode === 'edit' && stale === undefined && (_jsx("button", { type: "button", ref: deleteButtonRef, className: `${css.secondaryBtn} ${css.dangerText}`, "data-template-delete": true, disabled: busy, onClick: () => { setNotice(undefined); setConfirmDelete(true); }, children: t('template.lib.delete') })), _jsx("button", { type: "submit", className: css.primaryBtn, "data-template-save": true, disabled: busy || stale !== undefined, children: pending?.kind === 'saving' ? t('template.lib.saving') : editor.mode === 'create' ? t('template.lib.create') : t('template.lib.save') })] }))] })] }))] }));
});
TemplateLibraryPanel.displayName = 'TemplateLibraryPanel';
