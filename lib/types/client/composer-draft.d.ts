/** Insert an editable AgentTeams draft into the host composer without sending it. */
export interface ComposerDraftEnv {
    readonly document?: Document;
    readonly window?: Window;
    readonly requestFrame?: (callback: FrameRequestCallback) => number;
    readonly cancelFrame?: (handle: number) => void;
}
/** Locate the conversation editor, preferring the composer card that opened the dialog. */
export declare function findComposerEditor(composerCard?: HTMLElement | null, doc?: Document): HTMLElement | undefined;
/**
 * Replace the composer text with `text` and leave it for the user to edit/send.
 * Returns false when no editor is mounted so callers can switch views and retry.
 */
export declare function fillAgentTeamsComposer(text: string, composerCard?: HTMLElement | null, env?: ComposerDraftEnv): boolean;
/**
 * Retry filling across animation frames while the host swaps from the console
 * main panel back to the conversation and mounts its composer.
 */
export declare function scheduleComposerFill(text: string, composerCard?: HTMLElement | null, options?: ComposerDraftEnv & {
    readonly attempts?: number;
}): () => void;
