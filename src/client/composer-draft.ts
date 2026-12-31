/** Insert an editable AgentTeams draft into the host composer without sending it. */

/** Official conversation action setDraft, passed to session-scoped composer slots. */
export interface ComposerDraftActions {
  readonly setDraft: (text: string) => void
}

export interface ComposerDraftEnv {
  readonly document?: Document
  readonly window?: Window
  readonly requestFrame?: (callback: FrameRequestCallback) => number
  readonly cancelFrame?: (handle: number) => void
  /** Runtime inputActions supplied by the host to conversation.input.left. */
  readonly inputActions?: ComposerDraftActions
  /** Receives the truthful outcome of a scheduled attempt (false on timeout). */
  readonly onResult?: (filled: boolean) => void
}

const EDITOR_SELECTOR = 'textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"]'

interface RegisteredWriter {
  readonly actions: ComposerDraftActions
  readonly resolveEditor: () => HTMLElement | undefined
}

/** Mounted toolbar slots lend their official host writer to the console return flow. */
const registeredWriters = new Set<RegisteredWriter>()

/**
 * Register the host-provided session writer while its toolbar slot is mounted.
 * The returned disposer runs on unmount; no state is written by registration.
 */
export function registerComposerDraftWriter(
  actions: ComposerDraftActions,
  resolveEditor: () => HTMLElement | undefined,
): () => void {
  const entry: RegisteredWriter = { actions, resolveEditor }
  registeredWriters.add(entry)
  return () => { registeredWriters.delete(entry) }
}

function currentDocument(env?: ComposerDraftEnv): Document | undefined {
  if (env?.document !== undefined) return env.document
  return typeof document === 'undefined' ? undefined : document
}

function currentWindow(env?: ComposerDraftEnv): Window | undefined {
  if (env?.window !== undefined) return env.window
  return typeof window === 'undefined' ? undefined : window
}

/** Locate the conversation editor, preferring the composer card that opened the dialog. */
export function findComposerEditor(composerCard?: HTMLElement | null, doc?: Document): HTMLElement | undefined {
  const targetDoc = doc ?? (typeof document === 'undefined' ? undefined : document)
  if (composerCard != null) {
    const inside = composerCard.querySelector<HTMLElement>(EDITOR_SELECTOR)
    if (inside !== null) return inside
  }
  if (targetDoc === undefined) return undefined
  return targetDoc.querySelector<HTMLElement>(
    `[data-composer-card] ${EDITOR_SELECTOR}`,
  ) ?? undefined
}

/** Constructors live on the global scope; read them through an optional test seam. */
interface ComposerDomGlobals {
  readonly Event?: typeof Event
  readonly HTMLTextAreaElement?: typeof HTMLTextAreaElement
}

function dispatchInput(editor: HTMLElement, view?: Window): void {
  const EventCtor = (view as unknown as ComposerDomGlobals | undefined)?.Event
    ?? (typeof Event === 'undefined' ? undefined : Event)
  if (EventCtor === undefined || typeof editor.dispatchEvent !== 'function') return
  try { editor.dispatchEvent(new EventCtor('input', { bubbles: true })) } catch { /* React consumes the native input event for its controlled textarea */ }
}

function focusEditor(editor: HTMLElement): void {
  try { editor.focus?.({ preventScroll: true }) } catch { try { editor.focus?.() } catch { /* non-focusable test doubles */ } }
}

/** Set a controllable textarea value through the native setter so React notices the edit. */
function fillTextarea(editor: HTMLTextAreaElement, text: string, view?: Window): boolean {
  const ctor = (view as unknown as ComposerDomGlobals | undefined)?.HTMLTextAreaElement
    ?? (typeof HTMLTextAreaElement === 'undefined' ? undefined : HTMLTextAreaElement)
  const setter = ctor === undefined ? undefined : Object.getOwnPropertyDescriptor(ctor.prototype, 'value')?.set
  try {
    if (setter !== undefined) setter.call(editor, text)
    else editor.value = text
  } catch {
    return false
  }
  if (editor.value !== text) return false
  dispatchInput(editor, view)
  try { editor.setSelectionRange?.(text.length, text.length) } catch { /* some textarea doubles omit selection */ }
  return editor.value === text
}

/**
 * Text a user can read from the edited element. Lexical updates are discrete and observable on return.
 * Chromium's innerText for the host's Lexical paragraphs duplicates newlines around empty paragraphs
 * (the visible draft is semantically the same), so read the managed paragraph nodes directly.
 * Only a DOM whose top-level children are all paragraphs in Lexical's managed representation uses
 * this projection; other editors still use innerText/textContent.
 */
function observableRichText(editor: HTMLElement): string | undefined {
  const children = (editor as HTMLElement & { readonly children?: ArrayLike<Element> }).children
  if (children !== undefined && children.length > 0) {
    const lines: string[] = []
    let lexical = true
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index] as (Element & { readonly nodeType?: number }) | undefined
      if (child === undefined || child.nodeType !== 1 || typeof child.tagName !== 'string' || child.tagName.toUpperCase() !== 'P'
        || typeof child.querySelector !== 'function'
        || child.querySelector('[data-lexical-text],br[data-lexical-managed-linebreak]') === null) {
        lexical = false
        break
      }
      lines.push(typeof child.textContent === 'string' ? child.textContent : '')
    }
    if (lexical) return lines.join('\n')
  }
  const inner = (editor as HTMLElement & { readonly innerText?: unknown }).innerText
  if (typeof inner === 'string') return inner
  return typeof editor.textContent === 'string' ? editor.textContent : undefined
}

/** Only platform line-ending representation is normalized; every character and paragraph must match. */
function sameDraftText(actual: string, intended: string): boolean {
  return actual.replace(/\r\n?/g, '\n') === intended.replace(/\r\n?/g, '\n')
}

/**
 * Replace the rich composer through the host's official writer, then verify its real DOM.
 * Native execCommand and textContent writes are intentionally absent: Lexical owns this DOM,
 * and both can report success without changing the draft the user sees.
 */
function fillContentEditable(
  editor: HTMLElement,
  text: string,
  actions: ComposerDraftActions | undefined,
): boolean {
  if (actions === undefined || typeof actions.setDraft !== 'function') return false
  focusEditor(editor)
  try { actions.setDraft(text) } catch { return false }
  const actual = observableRichText(editor)
  return actual !== undefined && sameDraftText(actual, text)
}

function writerFor(editor: HTMLElement, env?: ComposerDraftEnv): ComposerDraftActions | undefined {
  if (env?.inputActions !== undefined) return env.inputActions
  for (const writer of Array.from(registeredWriters)) {
    try {
      if (writer.resolveEditor() === editor) return writer.actions
    } catch { /* a slot unmounting during traversal is not a writer for this editor */ }
  }
  return undefined
}

/**
 * Replace the composer text with `text` and leave it for the user to edit/send.
 * Returns true only when that text is observable in the editor after the host write.
 * It never sends, submits, or invokes a provider.
 */
export function fillAgentTeamsComposer(text: string, composerCard?: HTMLElement | null, env?: ComposerDraftEnv): boolean {
  const doc = currentDocument(env)
  const view = currentWindow(env)
  const editor = findComposerEditor(composerCard, doc)
  if (editor === undefined) return false
  if (editor.tagName.toUpperCase() === 'TEXTAREA') {
    focusEditor(editor)
    return fillTextarea(editor as HTMLTextAreaElement, text, view)
  }
  return fillContentEditable(editor, text, writerFor(editor, env))
}

/**
 * Retry filling across animation frames while the host swaps from the console
 * main panel back to the conversation and mounts its composer.
 * onResult(true) is emitted only after a verified replacement; onResult(false)
 * after the bounded attempt budget. Cancellation stops without an outcome.
 */
export function scheduleComposerFill(
  text: string,
  composerCard?: HTMLElement | null,
  options?: ComposerDraftEnv & { readonly attempts?: number },
): () => void {
  const view = currentWindow(options)
  const requestFrame = options?.requestFrame ?? view?.requestAnimationFrame?.bind(view)
  const cancelFrame = options?.cancelFrame ?? view?.cancelAnimationFrame?.bind(view)
  if (requestFrame === undefined) {
    const filled = fillAgentTeamsComposer(text, composerCard, options)
    options?.onResult?.(filled)
    return () => {}
  }
  let settled = false
  let remaining = Math.max(1, options?.attempts ?? 120)
  let handle: number | undefined
  const finish = (filled: boolean): void => {
    if (settled) return
    settled = true
    handle = undefined
    options?.onResult?.(filled)
  }
  const attempt = (): void => {
    if (settled) return
    if (fillAgentTeamsComposer(text, composerCard, options)) {
      finish(true)
      return
    }
    remaining -= 1
    if (remaining <= 0) {
      finish(false)
      return
    }
    handle = requestFrame(attempt)
  }
  attempt()
  return () => {
    if (settled) return
    settled = true
    if (handle !== undefined && cancelFrame !== undefined) cancelFrame(handle)
    handle = undefined
  }
}
