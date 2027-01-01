import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Template picker dialog and its composer-toolbar launcher. */
import { useEffect, useId, useRef, useState } from 'react';
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { fillAgentTeamsComposer, findComposerEditor, registerComposerDraftWriter } from "./composer-draft.js";
import { MAX_TEMPLATE_AGENTS, TEAM_TEMPLATES, addDraftAgent, buildTemplateComposerText, isValidTemplateDraft, removeDraftAgent, templateDraft, updateDraftAgent, updateDraftGoal, } from "./team-templates.js";
import { TemplateLibraryPanel } from "./TemplateLibrary.js";
import { IconCodeOutline16, IconSearchOutline16, IconShieldCheckOutline16, IconTemplatesOutline16 } from "./icons.js";
import theme from './ThemeTokens.module.css';
import css from './TeamTemplatePicker.module.css';
function TemplateMark({ id }) {
    if (id === 'research')
        return _jsx(IconSearchOutline16, {});
    if (id === 'code')
        return _jsx(IconCodeOutline16, {});
    return _jsx(IconShieldCheckOutline16, {});
}
/** Controlled editor: choosing a card replaces the draft with that template's starting roles and tasks. */
export function TeamTemplateForm({ t, selectedId, draft, onSelect, onChange }) {
    const onCardKeyDown = (event, index) => {
        const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown'
            ? 1
            : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                ? -1
                : 0;
        if (delta === 0)
            return;
        event.preventDefault();
        const next = (index + delta + TEAM_TEMPLATES.length) % TEAM_TEMPLATES.length;
        const spec = TEAM_TEMPLATES[next];
        if (spec === undefined)
            return;
        onSelect(spec.id);
        const buttons = event.currentTarget.parentElement?.querySelectorAll('[role="radio"]');
        buttons?.[next]?.focus();
    };
    return (_jsxs("div", { className: css.form, "data-team-template-form": true, children: [_jsxs("p", { className: css.planNote, "data-template-plan-only": true, children: [_jsx(IconShieldCheckOutline16, {}), _jsx("span", { children: t('template.planOnly') })] }), _jsx("div", { className: css.cards, role: "radiogroup", "aria-label": t('template.dialogTitle'), "data-template-cards": true, children: TEAM_TEMPLATES.map((spec, index) => {
                    const selected = spec.id === selectedId;
                    return (_jsxs("button", { type: "button", role: "radio", "aria-checked": selected, className: css.card, "data-template-card": spec.id, "data-modal-autofocus": index === 0 ? '' : undefined, tabIndex: selected ? 0 : -1, onClick: () => { if (!selected)
                            onSelect(spec.id); }, onKeyDown: (event) => { onCardKeyDown(event, index); }, children: [_jsxs("span", { className: css.cardTop, children: [_jsx("span", { className: css.cardMark, "aria-hidden": true, children: _jsx(TemplateMark, { id: spec.id }) }), _jsx("span", { className: css.cardTitle, children: t(spec.titleKey) })] }), _jsx("span", { className: css.cardTagline, children: t(spec.taglineKey) }), _jsx("span", { className: css.cardMeta, children: _jsx("span", { className: css.countPill, children: t(spec.agents.length === 1 ? 'template.agentCount.one' : 'template.agentCount', { count: spec.agents.length }) }) }), _jsx("span", { className: css.rolePreview, children: spec.agents.map((item) => t(item.roleKey)).join(' · ') })] }, spec.id));
                }) }), _jsxs("div", { className: css.editArea, children: [_jsxs("label", { className: css.field, children: [_jsx("span", { className: css.fieldLabel, children: t('template.goalLabel') }), _jsx("textarea", { className: css.textarea, "data-template-goal": true, rows: 2, value: draft.goal, onChange: (event) => { onChange(updateDraftGoal(draft, event.target.value)); } })] }), _jsxs("div", { className: css.rosterHead, children: [_jsx("span", { className: css.fieldLabel, children: t(draft.agents.length === 1 ? 'template.rosterLabel.one' : 'template.rosterLabel', { count: draft.agents.length }) }), _jsx("span", { className: css.editHint, children: t('template.editHint') })] }), _jsx("ol", { className: css.roster, "data-template-roster": true, children: draft.agents.map((agent, index) => {
                            const who = agent.role.trim() === '' ? `#${index + 1}` : agent.role.trim();
                            return (_jsxs("li", { className: css.agentRow, "data-template-agent": index, children: [_jsx("span", { className: css.agentIndex, "aria-hidden": true, children: index + 1 }), _jsxs("div", { className: css.agentFields, children: [_jsxs("label", { className: css.miniField, children: [_jsx("span", { className: css.miniLabel, children: t('template.roleLabel') }), _jsx("input", { className: css.input, "data-template-role": true, type: "text", value: agent.role, placeholder: t('template.newRole'), onChange: (event) => { onChange(updateDraftAgent(draft, index, { role: event.target.value })); } })] }), _jsxs("label", { className: css.miniField, children: [_jsx("span", { className: css.miniLabel, children: t('template.taskLabel') }), _jsx("textarea", { className: css.textarea, "data-template-task": true, rows: 2, value: agent.task, placeholder: t('template.newTask'), onChange: (event) => { onChange(updateDraftAgent(draft, index, { task: event.target.value })); } })] })] }), _jsx("button", { type: "button", className: css.removeBtn, "data-template-remove": true, "aria-label": `${t('template.removeAgent')}: ${who}`, title: t('template.removeAgent'), disabled: draft.agents.length <= 1, onClick: () => { onChange(removeDraftAgent(draft, index)); }, children: _jsx("span", { "aria-hidden": true, children: "\u00D7" }) })] }, index));
                        }) }), _jsxs("button", { type: "button", className: css.addBtn, "data-template-add": true, disabled: draft.agents.length >= MAX_TEMPLATE_AGENTS, onClick: () => { onChange(addDraftAgent(draft, '', '')); }, children: [_jsx("span", { "aria-hidden": true, children: "+" }), t('template.addAgent')] }), _jsxs("p", { className: css.replaceHint, children: [t('template.replaceHint'), " ", t('template.maxAgentsHint', { max: MAX_TEMPLATE_AGENTS })] })] })] }));
}
const TEMPLATE_DIALOG_TABS = ['quick', 'library'];
export function TeamTemplateDialog({ open, onClose, onInsert, t, initialTemplateId = 'research', locale = 'vi' }) {
    const [selectedId, setSelectedId] = useState(initialTemplateId);
    const [draft, setDraft] = useState(() => templateDraft(initialTemplateId, t));
    const [notice, setNotice] = useState(undefined);
    const [tab, setTab] = useState('quick');
    const [session, setSession] = useState(0);
    const libraryRef = useRef(null);
    const tabsRef = useRef(null);
    const baseId = useId();
    const wasOpen = useRef(false);
    const [inserting, setInserting] = useState(false);
    const insertionSeq = useRef(0);
    const mountedRef = useRef(true);
    useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; insertionSeq.current += 1; }; }, []);
    useEffect(() => {
        if (open && !wasOpen.current) {
            insertionSeq.current += 1;
            setInserting(false);
            setSelectedId(initialTemplateId);
            setDraft(templateDraft(initialTemplateId, t));
            setNotice(undefined);
            setTab('quick');
            setSession((value) => value + 1);
        }
        wasOpen.current = open;
    }, [open, initialTemplateId, t]);
    const handleSelect = (id) => {
        if (id === selectedId)
            return;
        setSelectedId(id);
        setDraft(templateDraft(id, t));
        setNotice(undefined);
    };
    const canInsert = isValidTemplateDraft(draft);
    const handleInsert = () => {
        if (!canInsert || inserting)
            return;
        const seq = ++insertionSeq.current;
        setNotice(undefined);
        setInserting(true);
        // Both the host writer and the console return flow report back asynchronously.
        // Keep the dialog open and truthful until the composer is actually verified.
        void Promise.resolve().then(() => onInsert(buildTemplateComposerText(draft, t))).then((filled) => {
            if (!mountedRef.current || seq !== insertionSeq.current)
                return;
            setInserting(false);
            if (filled === true) {
                setNotice(undefined);
                onClose();
            }
            else
                setNotice(t('template.insertFailed'));
        }, () => {
            if (!mountedRef.current || seq !== insertionSeq.current)
                return;
            setInserting(false);
            setNotice(t('template.insertFailed'));
        });
    };
    /** Routes modal dismissal (X, Escape, overlay and footer Close) through the library's unsaved-change guard. */
    const handleRequestClose = () => {
        if (tab === 'library') {
            const library = libraryRef.current;
            if (library !== null) {
                library.requestClose();
                return;
            }
        }
        onClose();
    };
    /** Returns true when focus should follow the newly activated tab; false while a discard prompt is open. */
    const switchTab = (next) => {
        if (next === tab)
            return true;
        if (next === 'quick' && tab === 'library') {
            const library = libraryRef.current;
            if (library !== null) {
                let switched = false;
                library.guardLeave(() => { switched = true; setTab(next); });
                return switched;
            }
        }
        setTab(next);
        return true;
    };
    const onTabKeyDown = (event, index) => {
        let nextIndex;
        if (event.key === 'ArrowRight')
            nextIndex = (index + 1) % TEMPLATE_DIALOG_TABS.length;
        else if (event.key === 'ArrowLeft')
            nextIndex = (index - 1 + TEMPLATE_DIALOG_TABS.length) % TEMPLATE_DIALOG_TABS.length;
        else if (event.key === 'Home')
            nextIndex = 0;
        else if (event.key === 'End')
            nextIndex = TEMPLATE_DIALOG_TABS.length - 1;
        if (nextIndex === undefined)
            return;
        event.preventDefault();
        const next = TEMPLATE_DIALOG_TABS[nextIndex];
        if (next === undefined)
            return;
        if (!switchTab(next))
            return;
        requestAnimationFrame(() => {
            tabsRef.current?.querySelector(`[data-template-tab="${next}"]`)?.focus();
        });
    };
    const tabLabel = (id) => t(id === 'quick' ? 'template.tab.quick' : 'template.tab.library');
    return (_jsxs(Modal, { open: open, onClose: handleRequestClose, title: t('template.dialogTitle'), closeLabel: t('template.cancel'), description: t('template.dialogDescription'), className: `${theme.porcelainScope} ${css.modal}${tab === 'library' ? ` ${css.modalWide}` : ''}`, contentClassName: css.content, footer: tab === 'quick' ? (_jsxs("div", { className: css.footer, children: [_jsx("button", { type: "button", className: css.secondaryBtn, "data-team-template-cancel": true, disabled: inserting, onClick: onClose, children: t('template.cancel') }), _jsx("button", { type: "button", className: css.primaryBtn, "data-team-template-insert": true, disabled: !canInsert || inserting, "aria-busy": inserting || undefined, onClick: handleInsert, children: t(inserting ? 'template.inserting' : 'template.insert') })] })) : (_jsx("div", { className: css.footer, children: _jsx("button", { type: "button", className: css.secondaryBtn, "data-team-template-cancel": true, onClick: handleRequestClose, children: t('template.lib.close') }) })), children: [_jsx("div", { className: css.tabs, role: "tablist", "aria-label": t('template.tabs.label'), ref: tabsRef, "data-template-tabs": true, children: TEMPLATE_DIALOG_TABS.map((id, index) => {
                    const selected = tab === id;
                    return (_jsx("button", { type: "button", role: "tab", id: `${baseId}-tab-${id}`, "aria-selected": selected, "aria-controls": `${baseId}-panel-${id}`, tabIndex: selected ? 0 : -1, className: css.tab, "data-template-tab": id, onClick: () => { switchTab(id); }, onKeyDown: (event) => { onTabKeyDown(event, index); }, children: tabLabel(id) }, id));
                }) }), tab === 'quick' && (_jsxs("div", { role: "tabpanel", id: `${baseId}-panel-quick`, "aria-labelledby": `${baseId}-tab-quick`, className: css.tabPanel, "data-template-panel": "quick", children: [notice !== undefined && _jsx("p", { className: css.notice, role: "alert", "data-template-notice": true, children: notice }), _jsx(TeamTemplateForm, { t: t, selectedId: selectedId, draft: draft, onSelect: handleSelect, onChange: (next) => { setDraft(next); setNotice(undefined); } })] })), tab === 'library' && (_jsx("div", { role: "tabpanel", id: `${baseId}-panel-library`, "aria-labelledby": `${baseId}-tab-library`, className: css.tabPanel, "data-template-panel": "library", children: _jsx(TemplateLibraryPanel, { ref: libraryRef, t: t, active: true, locale: locale, onInsert: onInsert, onClose: onClose }, session) }))] }));
}
/** Composer toolbar chip: drafts a template into the composer, never sends it. */
// The composer slot receives only t and inputActions; bind the host locale reader in index.tsx.
let templateHostLocale = {};
export function bindTemplateHostLocale(read, subscribe) {
    templateHostLocale = { read, subscribe };
}
export function AgentTeamsTemplateButton({ t, inputActions, locale }) {
    const [hostLocale, setHostLocale] = useState(() => {
        try {
            return locale ?? templateHostLocale.read?.() ?? 'vi';
        }
        catch {
            return locale ?? 'vi';
        }
    });
    useEffect(() => {
        if (locale !== undefined)
            return;
        const { read, subscribe } = templateHostLocale;
        if (read === undefined)
            return;
        let active = true;
        const update = () => {
            try {
                const next = read();
                if (active)
                    setHostLocale(next);
            }
            catch { /* keep the last known locale */ }
        };
        update();
        const off = subscribe?.(update);
        return () => { active = false; off?.(); };
    }, [locale]);
    const cardRef = useRef(null);
    const buttonRef = useRef(null);
    const [open, setOpen] = useState(false);
    const [status, setStatus] = useState('');
    const aliveRef = useRef(true);
    const insertSeq = useRef(0);
    useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; insertSeq.current += 1; }; }, []);
    useEffect(() => {
        if (inputActions === undefined)
            return;
        return registerComposerDraftWriter(inputActions, () => {
            const button = buttonRef.current;
            if (button === null)
                return undefined;
            return findComposerEditor(button.closest('[data-composer-card]'));
        });
    }, [inputActions]);
    return (_jsxs(_Fragment, { children: [_jsxs("button", { ref: buttonRef, type: "button", className: css.composerBtn, "data-agent-teams-template-toggle": true, title: t('template.buttonTitle'), "aria-haspopup": "dialog", "aria-expanded": open, onClick: (event) => {
                    cardRef.current = event.currentTarget.closest('[data-composer-card]');
                    setOpen(true);
                }, children: [_jsx(IconTemplatesOutline16, {}), _jsx("span", { children: t('template.buttonLabel') })] }), _jsx(TeamTemplateDialog, { open: open, onClose: () => { setOpen(false); }, t: t, locale: locale ?? hostLocale, onInsert: (text) => {
                    const seq = ++insertSeq.current;
                    const filled = fillAgentTeamsComposer(text, cardRef.current, { inputActions });
                    if (aliveRef.current && seq === insertSeq.current)
                        setStatus(filled ? t('template.inserted') : t('template.insertFailed'));
                    return filled;
                } }), _jsx("span", { className: css.srOnly, role: "status", "aria-live": "polite", children: status })] }));
}
