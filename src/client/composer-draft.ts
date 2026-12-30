/** Insert an editable AgentTeams draft into the host composer without sending it. */

export interface ComposerDraftEnv {
  readonly document?: Document
  readonly window?: Window
  readonly requestFrame?: (callback: FrameRequestCallback) => number
  readonly cancelFrame?: (handle: number) => void
}

const EDITOR_SELECTOR = 'textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"]'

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
  try { editor.dispatchEvent(new EventCtor('input', { bubbles: true })) } catch { /* best effort for host editors */ }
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
  dispatchInput(editor, view)
  try { editor.setSelectionRange?.(text.length, text.length) } catch { /* some textarea doubles omit selection */ }
  return true
}

/** Replace a rich (contenteditable) composer using the host's execCommand insert path. */
function fillContentEditable(editor: HTMLElement, text: string, view?: Window, doc?: Document): boolean {
  const targetDoc = doc ?? editor.ownerDocument ?? undefined
  const selection = view?.getSelection?.() ?? targetDoc?.getSelection?.() ?? null
  if (targetDoc !== undefined && selection !== null && typeof targetDoc.createRange === 'function') {
    try {
      const range = targetDoc.createRange()
      range.selectNodeContents(editor)
      selection.removeAllRanges()
      selection.addRange(range)
    } catch { /* fall through to execCommand */ }
  }
  let inserted = false
  try { inserted = typeof targetDoc?.execCommand === 'function' && targetDoc.execCommand('insertText', false, text) } catch { inserted = false }
  if (inserted) return true
  try { editor.textContent = text } catch { return false }
  dispatchInput(editor, view)
  return true
}

/**
 * Replace the composer text with `text` and leave it for the user to edit/send.
 * Returns false when no editor is mounted so callers can switch views and retry.
 */
export function fillAgentTeamsComposer(text: string, composerCard?: HTMLElement | null, env?: ComposerDraftEnv): boolean {
  const doc = currentDocument(env)
  const view = currentWindow(env)
  const editor = findComposerEditor(composerCard, doc)
  if (editor === undefined) return false
  focusEditor(editor)
  if (editor.tagName.toUpperCase() === 'TEXTAREA') return fillTextarea(editor as HTMLTextAreaElement, text, view)
  return fillContentEditable(editor, text, view, doc)
}

/**
 * Retry filling across animation frames while the host swaps from the console
 * main panel back to the conversation and mounts its composer.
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
    fillAgentTeamsComposer(text, composerCard, options)
    return () => {}
  }
  let cancelled = false
  let remaining = Math.max(1, options?.attempts ?? 120)
  let handle: number | undefined
  const attempt = (): void => {
    if (cancelled) return
    if (fillAgentTeamsComposer(text, composerCard, options)) {
      handle = undefined
      return
    }
    remaining -= 1
    if (remaining <= 0) {
      handle = undefined
      return
    }
    handle = requestFrame(attempt)
  }
  attempt()
  return () => {
    cancelled = true
    if (handle !== undefined && cancelFrame !== undefined) cancelFrame(handle)
    handle = undefined
  }
}
