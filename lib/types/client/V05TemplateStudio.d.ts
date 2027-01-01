export interface TemplateStudioProps {
    readonly locale: string;
    /** Official composer insertion. Resolves true only when text reached the composer. */
    readonly onInsertDraft: (text: string) => boolean | Promise<boolean>;
    readonly onClose: () => void;
    readonly onTemplatesChanged?: () => void;
}
export interface TemplateStudioHandle {
    /** Closes the editor/studio, prompting first when the v2 draft has unsaved edits. */
    requestClose(): void;
    /** Runs immediately, or only after the user confirms discarding the dirty v2 editor. */
    guardLeave(run: () => void): void;
}
export declare const TemplateStudio: import("react").ForwardRefExoticComponent<TemplateStudioProps & import("react").RefAttributes<TemplateStudioHandle>>;
