/** Insert an editable AgentTeams draft into the host composer without sending it. */
/** Official conversation action setDraft, passed to session-scoped composer slots. */
export interface ComposerDraftActions {
    readonly setDraft: (text: string) => void;
}
export interface ComposerDraftEnv {
    readonly document?: Document;
    readonly window?: Window;
    readonly requestFrame?: (callback: FrameRequestCallback) => number;
    readonly cancelFrame?: (handle: number) => void;
    /** Runtime inputActions supplied by the host to conversation.input.left. */
    readonly inputActions?: ComposerDraftActions;
    /** Receives the truthful outcome of a scheduled attempt (false on timeout). */
    readonly onResult?: (filled: boolean) => void;
}
/**
 * Register the host-provided session writer while its toolbar slot is mounted.
 * The returned disposer runs on unmount; no state is written by registration.
 */
export declare function registerComposerDraftWriter(actions: ComposerDraftActions, resolveEditor: () => HTMLElement | undefined): () => void;
/** Locate the conversation editor, preferring the composer card that opened the dialog. */
export declare function findComposerEditor(composerCard?: HTMLElement | null, doc?: Document): HTMLElement | undefined;
/**
 * Replace the composer text with `text` and leave it for the user to edit/send.
 * Returns true only when that text is observable in the editor after the host write.
 * It never sends, submits, or invokes a provider.
 */
export declare function fillAgentTeamsComposer(text: string, composerCard?: HTMLElement | null, env?: ComposerDraftEnv): boolean;
/**
 * Retry filling across animation frames while the host swaps from the console
 * main panel back to the conversation and mounts its composer.
 * onResult(true) is emitted only after a verified replacement; onResult(false)
 * after the bounded attempt budget. Cancellation stops without an outcome.
 */
export declare function scheduleComposerFill(text: string, composerCard?: HTMLElement | null, options?: ComposerDraftEnv & {
    readonly attempts?: number;
}): () => void;
