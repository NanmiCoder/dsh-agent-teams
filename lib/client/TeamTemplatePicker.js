import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Template picker dialog and its composer-toolbar launcher. */
import { useEffect, useRef, useState } from 'react';
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { fillAgentTeamsComposer } from "./composer-draft.js";
import { MAX_TEMPLATE_AGENTS, TEAM_TEMPLATES, addDraftAgent, buildTemplateComposerText, isValidTemplateDraft, removeDraftAgent, templateDraft, updateDraftAgent, updateDraftGoal, } from "./team-templates.js";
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
export function TeamTemplateDialog({ open, onClose, onInsert, t, initialTemplateId = 'research' }) {
    const [selectedId, setSelectedId] = useState(initialTemplateId);
    const [draft, setDraft] = useState(() => templateDraft(initialTemplateId, t));
    const [notice, setNotice] = useState(undefined);
    const wasOpen = useRef(false);
    useEffect(() => {
        if (open && !wasOpen.current) {
            setSelectedId(initialTemplateId);
            setDraft(templateDraft(initialTemplateId, t));
            setNotice(undefined);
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
        if (!canInsert)
            return;
        if (onInsert(buildTemplateComposerText(draft, t))) {
            setNotice(undefined);
            onClose();
        }
        else {
            setNotice(t('template.insertFailed'));
        }
    };
    return (_jsxs(Modal, { open: open, onClose: onClose, title: t('template.dialogTitle'), closeLabel: t('template.cancel'), description: t('template.dialogDescription'), className: `${theme.porcelainScope} ${css.modal}`, contentClassName: css.content, footer: (_jsxs("div", { className: css.footer, children: [_jsx("button", { type: "button", className: css.secondaryBtn, "data-team-template-cancel": true, onClick: onClose, children: t('template.cancel') }), _jsx("button", { type: "button", className: css.primaryBtn, "data-team-template-insert": true, disabled: !canInsert, onClick: handleInsert, children: t('template.insert') })] })), children: [notice !== undefined && _jsx("p", { className: css.notice, role: "alert", "data-template-notice": true, children: notice }), _jsx(TeamTemplateForm, { t: t, selectedId: selectedId, draft: draft, onSelect: handleSelect, onChange: (next) => { setDraft(next); setNotice(undefined); } })] }));
}
/** Composer toolbar chip: drafts a template into the composer, never sends it. */
export function AgentTeamsTemplateButton({ t }) {
    const cardRef = useRef(null);
    const [open, setOpen] = useState(false);
    const [status, setStatus] = useState('');
    return (_jsxs(_Fragment, { children: [_jsxs("button", { type: "button", className: css.composerBtn, "data-agent-teams-template-toggle": true, title: t('template.buttonTitle'), "aria-haspopup": "dialog", "aria-expanded": open, onClick: (event) => {
                    cardRef.current = event.currentTarget.closest('[data-composer-card]');
                    setOpen(true);
                }, children: [_jsx(IconTemplatesOutline16, {}), _jsx("span", { children: t('template.buttonLabel') })] }), _jsx(TeamTemplateDialog, { open: open, onClose: () => { setOpen(false); }, t: t, onInsert: (text) => {
                    const filled = fillAgentTeamsComposer(text, cardRef.current);
                    setStatus(filled ? t('template.inserted') : t('template.insertFailed'));
                    return filled;
                } }), _jsx("span", { className: css.srOnly, role: "status", "aria-live": "polite", children: status })] }));
}
