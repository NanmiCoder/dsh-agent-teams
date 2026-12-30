/** Composer toolbar launcher for AgentTeams, restored after 0.1.34 removed it. */
import { useRef, useState } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AgentTeamsTranslate } from './locales.ts'
import theme from './ThemeTokens.module.css'
import css from './TeamDockAndEntry.module.css'

export const COST_NOTICE_STORAGE_KEY = 'dsh-agent-teams:cost-notice-v1'

function isCostNoticeDismissed(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(COST_NOTICE_STORAGE_KEY) === 'dismissed'
  } catch {
    return false
  }
}

function dismissCostNotice(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(COST_NOTICE_STORAGE_KEY, 'dismissed')
  } catch { /* ignore restricted origins */ }
}

/** Insert `/agent-teams ` into the active DSH composer input cleanly. */
function insertAgentTeamsTrigger(composerCard?: HTMLElement | null): void {
  if (typeof document === 'undefined') return
  const scope: ParentNode = composerCard ?? document
  const editor = scope.querySelector<HTMLElement>('textarea, [contenteditable="true"][role="textbox"]')
    ?? document.querySelector<HTMLElement>('[data-composer-card] textarea, [data-composer-card] [contenteditable="true"][role="textbox"]')
  if (editor === null) return
  editor.focus()
  if (editor instanceof HTMLTextAreaElement) {
    if (!editor.value.trimStart().startsWith('/agent-teams')) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      const nextValue = `/agent-teams ${editor.value}`
      if (setter) setter.call(editor, nextValue)
      else editor.value = nextValue
      editor.dispatchEvent(new Event('input', { bubbles: true }))
    }
    return
  }
  const existing = editor.textContent ?? ''
  if (!existing.trimStart().startsWith('/agent-teams')) {
    const selection = typeof window !== 'undefined' ? window.getSelection() : null
    if (selection !== null && typeof document.createRange === 'function') {
      const range = document.createRange()
      range.selectNodeContents(editor)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    }
    document.execCommand?.('insertText', false, '/agent-teams ')
  }
}

/** Composer toolbar button with first-time cost notice modal. */
export function AgentTeamsComposerToggle({ t }: { readonly t: AgentTeamsTranslate }) {
  const [costOpen, setCostOpen] = useState(false)
  const [dontRemind, setDontRemind] = useState(false)
  const composerCardRef = useRef<HTMLElement | null>(null)

  const handleClick = (card: HTMLElement | null): void => {
    composerCardRef.current = card
    if (isCostNoticeDismissed()) {
      insertAgentTeamsTrigger(card)
      return
    }
    setDontRemind(false)
    setCostOpen(true)
  }

  const handleConfirm = (): void => {
    if (dontRemind) dismissCostNotice()
    setCostOpen(false)
    insertAgentTeamsTrigger(composerCardRef.current)
  }

  return (
    <>
      <button
        type="button"
        className={css.toggleBtn}
        data-agent-teams-composer-toggle
        title={t('entry.toggleTitle')}
        onClick={(event) => { handleClick(event.currentTarget.closest<HTMLElement>('[data-composer-card]')) }}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <circle cx="8" cy="4" r="2.1" /><circle cx="3.5" cy="11.5" r="1.8" /><circle cx="12.5" cy="11.5" r="1.8" />
          <path d="M6.8 5.8 4.4 9.9M9.2 5.8l2.4 4.1M5.3 11.5h5.4" />
        </svg>
        <span>{t('entry.toggleLabel')}</span>
      </button>
      <Modal
        open={costOpen}
        onClose={() => { setCostOpen(false) }}
        title={t('entry.costTitle')}
        closeLabel={t('entry.costCancel')}
        description={t('entry.costBody')}
        className={theme.porcelainScope}
        footer={(
          <span className={`${css.costActions} ${theme.porcelainScope}`}>
            <button type="button" className={css.dockBtn} onClick={() => { setCostOpen(false) }}>
              {t('entry.costCancel')}
            </button>
            <button type="button" className={`${css.dockBtn} ${css.dockBtnPrimary}`} data-agent-teams-cost-confirm onClick={handleConfirm}>
              {t('entry.costConfirm')}
            </button>
          </span>
        )}
      >
        <label className={`${css.costCheck} ${theme.porcelainScope}`}>
          <input
            type="checkbox"
            checked={dontRemind}
            onChange={(event) => { setDontRemind(event.target.checked) }}
          />
          <span>{t('entry.costDontRemind')}</span>
        </label>
      </Modal>
    </>
  )
}
