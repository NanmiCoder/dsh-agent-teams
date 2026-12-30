import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/** Save a live team's reusable configuration as a custom template. */
import { useId, useState } from 'react';
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives';
import { snapshotTeamTemplate, templateErrorMessage } from "./template-library.js";
import { IconShieldCheckOutline16, IconTemplatesOutline16 } from "./icons.js";
import theme from './ThemeTokens.module.css';
import css from './TemplateLibrary.module.css';
const NAME_LIMIT = 120;
const GOAL_LIMIT = 4000;
/**
 * Snapshots only the team's reusable setup through `POST /templates/snapshot`.
 * It never stages, approves, spawns or edits a team: the saved template lands
 * in the library and is reused later from the composer by explicit user action.
 */
export function SaveTeamTemplateButton({ team, t, variant }) {
    const [open, setOpen] = useState(false);
    const [name, setName] = useState(team.name);
    const [goal, setGoal] = useState(team.description ?? '');
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(undefined);
    const [error, setError] = useState(undefined);
    const formId = useId();
    const nameId = useId();
    const goalId = useId();
    const nameHintId = useId();
    const goalHintId = useId();
    const resetAndOpen = () => {
        setName(team.name);
        setGoal(team.description ?? '');
        setSaving(false);
        setSaved(undefined);
        setError(undefined);
        setOpen(true);
    };
    const close = () => {
        if (saving)
            return;
        setOpen(false);
    };
    const handleSubmit = async (event) => {
        event.preventDefault();
        if (saving)
            return;
        setSaving(true);
        setError(undefined);
        try {
            const snapshot = await snapshotTeamTemplate({
                sessionId: team.captainSessionId,
                teamId: team.teamId,
                name: name.trim() === '' ? undefined : name.trim(),
                goal: goal.trim() === '' ? undefined : goal.trim(),
            });
            setSaved(snapshot);
        }
        catch (cause) {
            setError(templateErrorMessage(cause, t));
        }
        finally {
            setSaving(false);
        }
    };
    return (_jsxs(_Fragment, { children: [_jsxs("button", { type: "button", className: css.saveTeamBtn, "data-save-team-template": variant, "aria-haspopup": "dialog", "aria-expanded": open, onClick: resetAndOpen, children: [_jsx(IconTemplatesOutline16, {}), _jsx("span", { children: t('saveTeam.trigger') })] }), _jsx(Modal, { open: open, onClose: close, title: t('saveTeam.title'), closeLabel: t('saveTeam.cancel'), description: t('saveTeam.description'), className: `${theme.porcelainScope} ${css.saveModal}`, contentClassName: css.saveModalContent, footer: saved !== undefined ? (_jsx("div", { className: css.saveFooter, children: _jsx("button", { type: "button", className: css.savePrimary, "data-save-team-done": true, onClick: close, children: t('saveTeam.done') }) })) : (_jsxs("div", { className: css.saveFooter, children: [_jsx("button", { type: "button", className: css.saveSecondary, "data-save-team-cancel": true, disabled: saving, onClick: close, children: t('saveTeam.cancel') }), _jsx("button", { type: "submit", form: formId, className: css.savePrimary, "data-save-team-submit": true, disabled: saving, "aria-busy": saving, children: saving ? t('saveTeam.saving') : t('saveTeam.submit') })] })), children: saved !== undefined ? (_jsxs("div", { className: css.saveDone, role: "status", "data-save-team-success": true, children: [_jsx("span", { className: css.saveDoneIcon, "aria-hidden": true, children: _jsx(IconShieldCheckOutline16, {}) }), _jsxs("div", { className: css.saveDoneCopy, children: [_jsx("strong", { className: css.saveDoneTitle, children: t('saveTeam.successTitle') }), _jsx("p", { className: css.saveDoneBody, children: t('saveTeam.successBody', { name: saved.name, version: String(saved.version) }) }), _jsx("p", { className: css.saveDoneHint, children: t('saveTeam.successHint') })] })] })) : (_jsxs("form", { id: formId, className: css.saveForm, onSubmit: (event) => { void handleSubmit(event); }, noValidate: true, "data-save-team-form": true, children: [_jsxs("div", { className: css.saveField, children: [_jsx("label", { htmlFor: nameId, className: css.label, children: t('saveTeam.nameLabel') }), _jsx("input", { id: nameId, type: "text", className: css.input, "data-save-team-name": true, value: name, maxLength: NAME_LIMIT, placeholder: team.name, autoComplete: "off", "aria-describedby": nameHintId, disabled: saving, onChange: (event) => { setName(event.target.value); } }), _jsx("p", { id: nameHintId, className: css.hint, children: t('saveTeam.nameHint') })] }), _jsxs("div", { className: css.saveField, children: [_jsx("label", { htmlFor: goalId, className: css.label, children: t('saveTeam.goalLabel') }), _jsx("textarea", { id: goalId, rows: 4, className: css.textarea, "data-save-team-goal": true, value: goal, maxLength: GOAL_LIMIT, placeholder: team.description ?? team.name, "aria-describedby": goalHintId, disabled: saving, onChange: (event) => { setGoal(event.target.value); } }), _jsx("p", { id: goalHintId, className: css.hint, children: t('saveTeam.goalHint') })] }), _jsxs("div", { className: css.saveScope, children: [_jsx("span", { className: css.saveScopeTitle, children: t('saveTeam.includesTitle') }), _jsx("p", { className: css.saveScopeBody, children: t('saveTeam.includesBody') }), _jsxs("p", { className: css.saveWarning, children: [_jsx(IconShieldCheckOutline16, {}), " ", _jsx("span", { children: t('saveTeam.redaction') })] })] }), error !== undefined && (_jsx("p", { className: css.saveError, role: "alert", "data-save-team-error": true, children: error }))] })) })] }));
}
