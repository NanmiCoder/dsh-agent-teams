/** Template picker dialog and its composer-toolbar launcher. */
import type { AgentTeamsTranslate } from './locales.ts';
import { type ComposerDraftActions } from './composer-draft.ts';
import { type TeamTemplateId, type TemplateDraft } from './team-templates.ts';
export interface TeamTemplateFormProps {
    readonly t: AgentTeamsTranslate;
    readonly selectedId: TeamTemplateId;
    readonly draft: TemplateDraft;
    readonly onSelect: (id: TeamTemplateId) => void;
    readonly onChange: (draft: TemplateDraft) => void;
}
/** Controlled editor: choosing a card replaces the draft with that template's starting roles and tasks. */
export declare function TeamTemplateForm({ t, selectedId, draft, onSelect, onChange }: TeamTemplateFormProps): import("react").JSX.Element;
export interface TeamTemplateDialogProps {
    readonly open: boolean;
    readonly onClose: () => void;
    /** Must return true only after the draft reached the composer. Never approves or sends anything. */
    readonly onInsert: (text: string) => boolean | Promise<boolean>;
    readonly t: AgentTeamsTranslate;
    readonly initialTemplateId?: TeamTemplateId;
    /** Active host locale for the advanced v2 studio. */
    readonly locale?: string;
}
export declare function TeamTemplateDialog({ open, onClose, onInsert, t, initialTemplateId, locale }: TeamTemplateDialogProps): import("react").JSX.Element;
export declare function bindTemplateHostLocale(read: () => string, subscribe: (listener: () => void) => () => void): void;
export declare function AgentTeamsTemplateButton({ t, inputActions, locale }: {
    readonly t: AgentTeamsTranslate;
    readonly inputActions?: ComposerDraftActions;
    readonly locale?: string;
}): import("react").JSX.Element;
