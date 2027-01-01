import type { AgentTeamsTranslate } from './locales.ts';
export interface TemplateLibraryPanelProps {
    readonly t: AgentTeamsTranslate;
    readonly active: boolean;
    readonly onInsert: (text: string) => boolean | Promise<boolean>;
    readonly onClose: () => void;
    /** Active host locale for the advanced v2 studio (vi/en/zh). */
    readonly locale?: string;
}
/** Imperative hooks let the dialog route its Close button, Escape and overlay clicks through the unsaved-change guard. */
export interface TemplateLibraryHandle {
    requestClose(): void;
    /** Runs `run` now when there is no unsaved draft; otherwise shows the inline discard confirmation first. */
    guardLeave(run: () => void): void;
}
export declare const TemplateLibraryPanel: import("react").ForwardRefExoticComponent<TemplateLibraryPanelProps & import("react").RefAttributes<TemplateLibraryHandle>>;
