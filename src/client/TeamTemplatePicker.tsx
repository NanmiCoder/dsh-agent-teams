/** Template picker dialog and its composer-toolbar launcher. */

import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AgentTeamsTranslate } from './locales.ts'
import { fillAgentTeamsComposer, findComposerEditor, registerComposerDraftWriter, type ComposerDraftActions } from './composer-draft.ts'
import {
  MAX_TEMPLATE_AGENTS,
  TEAM_TEMPLATES,
  addDraftAgent,
  buildTemplateComposerText,
  isValidTemplateDraft,
  removeDraftAgent,
  templateDraft,
  updateDraftAgent,
  updateDraftGoal,
  type TeamTemplateId,
  type TemplateDraft,
} from './team-templates.ts'
import { TemplateLibraryPanel, type TemplateLibraryHandle } from './TemplateLibrary.tsx'
import { IconCodeOutline16, IconSearchOutline16, IconShieldCheckOutline16, IconTemplatesOutline16 } from './icons.tsx'
import theme from './ThemeTokens.module.css'
import css from './TeamTemplatePicker.module.css'

function TemplateMark({ id }: { readonly id: TeamTemplateId }) {
  if (id === 'research') return <IconSearchOutline16 />
  if (id === 'code') return <IconCodeOutline16 />
  return <IconShieldCheckOutline16 />
}

export interface TeamTemplateFormProps {
  readonly t: AgentTeamsTranslate
  readonly selectedId: TeamTemplateId
  readonly draft: TemplateDraft
  readonly onSelect: (id: TeamTemplateId) => void
  readonly onChange: (draft: TemplateDraft) => void
}

/** Controlled editor: choosing a card replaces the draft with that template's starting roles and tasks. */
export function TeamTemplateForm({ t, selectedId, draft, onSelect, onChange }: TeamTemplateFormProps) {
  const onCardKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void => {
    const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown'
      ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
        ? -1
        : 0
    if (delta === 0) return
    event.preventDefault()
    const next = (index + delta + TEAM_TEMPLATES.length) % TEAM_TEMPLATES.length
    const spec = TEAM_TEMPLATES[next]
    if (spec === undefined) return
    onSelect(spec.id)
    const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="radio"]')
    buttons?.[next]?.focus()
  }

  return (
    <div className={css.form} data-team-template-form>
      <p className={css.planNote} data-template-plan-only>
        <IconShieldCheckOutline16 />
        <span>{t('template.planOnly')}</span>
      </p>

      <div className={css.cards} role="radiogroup" aria-label={t('template.dialogTitle')} data-template-cards>
        {TEAM_TEMPLATES.map((spec, index) => {
          const selected = spec.id === selectedId
          return (
            <button
              key={spec.id}
              type="button"
              role="radio"
              aria-checked={selected}
              className={css.card}
              data-template-card={spec.id}
              data-modal-autofocus={index === 0 ? '' : undefined}
              tabIndex={selected ? 0 : -1}
              onClick={() => { if (!selected) onSelect(spec.id) }}
              onKeyDown={(event) => { onCardKeyDown(event, index) }}
            >
              <span className={css.cardTop}>
                <span className={css.cardMark} aria-hidden><TemplateMark id={spec.id} /></span>
                <span className={css.cardTitle}>{t(spec.titleKey)}</span>
              </span>
              <span className={css.cardTagline}>{t(spec.taglineKey)}</span>
              <span className={css.cardMeta}>
                <span className={css.countPill}>{t(spec.agents.length === 1 ? 'template.agentCount.one' : 'template.agentCount', { count: spec.agents.length })}</span>
              </span>
              <span className={css.rolePreview}>{spec.agents.map((item) => t(item.roleKey)).join(' · ')}</span>
            </button>
          )
        })}
      </div>

      <div className={css.editArea}>
        <label className={css.field}>
          <span className={css.fieldLabel}>{t('template.goalLabel')}</span>
          <textarea
            className={css.textarea}
            data-template-goal
            rows={2}
            value={draft.goal}
            onChange={(event) => { onChange(updateDraftGoal(draft, event.target.value)) }}
          />
        </label>

        <div className={css.rosterHead}>
          <span className={css.fieldLabel}>{t(draft.agents.length === 1 ? 'template.rosterLabel.one' : 'template.rosterLabel', { count: draft.agents.length })}</span>
          <span className={css.editHint}>{t('template.editHint')}</span>
        </div>

        <ol className={css.roster} data-template-roster>
          {draft.agents.map((agent, index) => {
            const who = agent.role.trim() === '' ? `#${index + 1}` : agent.role.trim()
            return (
              <li key={index} className={css.agentRow} data-template-agent={index}>
                <span className={css.agentIndex} aria-hidden>{index + 1}</span>
                <div className={css.agentFields}>
                  <label className={css.miniField}>
                    <span className={css.miniLabel}>{t('template.roleLabel')}</span>
                    <input
                      className={css.input}
                      data-template-role
                      type="text"
                      value={agent.role}
                      placeholder={t('template.newRole')}
                      onChange={(event) => { onChange(updateDraftAgent(draft, index, { role: event.target.value })) }}
                    />
                  </label>
                  <label className={css.miniField}>
                    <span className={css.miniLabel}>{t('template.taskLabel')}</span>
                    <textarea
                      className={css.textarea}
                      data-template-task
                      rows={2}
                      value={agent.task}
                      placeholder={t('template.newTask')}
                      onChange={(event) => { onChange(updateDraftAgent(draft, index, { task: event.target.value })) }}
                    />
                  </label>
                </div>
                <button
                  type="button"
                  className={css.removeBtn}
                  data-template-remove
                  aria-label={`${t('template.removeAgent')}: ${who}`}
                  title={t('template.removeAgent')}
                  disabled={draft.agents.length <= 1}
                  onClick={() => { onChange(removeDraftAgent(draft, index)) }}
                >
                  <span aria-hidden>×</span>
                </button>
              </li>
            )
          })}
        </ol>

        <button
          type="button"
          className={css.addBtn}
          data-template-add
          disabled={draft.agents.length >= MAX_TEMPLATE_AGENTS}
          onClick={() => { onChange(addDraftAgent(draft, '', '')) }}
        >
          <span aria-hidden>+</span>
          {t('template.addAgent')}
        </button>
        <p className={css.replaceHint}>
          {t('template.replaceHint')} {t('template.maxAgentsHint', { max: MAX_TEMPLATE_AGENTS })}
        </p>
      </div>
    </div>
  )
}

export interface TeamTemplateDialogProps {
  readonly open: boolean
  readonly onClose: () => void
  /** Must return true only after the draft reached the composer. Never approves or sends anything. */
  readonly onInsert: (text: string) => boolean | Promise<boolean>
  readonly t: AgentTeamsTranslate
  readonly initialTemplateId?: TeamTemplateId
  /** Active host locale for the advanced v2 studio. */
  readonly locale?: string
}

type TemplateDialogTab = 'quick' | 'library'
const TEMPLATE_DIALOG_TABS: readonly TemplateDialogTab[] = ['quick', 'library']

export function TeamTemplateDialog({ open, onClose, onInsert, t, initialTemplateId = 'research', locale = 'vi' }: TeamTemplateDialogProps) {
  const [selectedId, setSelectedId] = useState<TeamTemplateId>(initialTemplateId)
  const [draft, setDraft] = useState<TemplateDraft>(() => templateDraft(initialTemplateId, t))
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [tab, setTab] = useState<TemplateDialogTab>('quick')
  const [session, setSession] = useState(0)
  const libraryRef = useRef<TemplateLibraryHandle | null>(null)
  const tabsRef = useRef<HTMLDivElement | null>(null)
  const baseId = useId()
  const wasOpen = useRef(false)
  const [inserting, setInserting] = useState(false)
  const insertionSeq = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; insertionSeq.current += 1 } }, [])

  useEffect(() => {
    if (open && !wasOpen.current) {
      insertionSeq.current += 1
      setInserting(false)
      setSelectedId(initialTemplateId)
      setDraft(templateDraft(initialTemplateId, t))
      setNotice(undefined)
      setTab('quick')
      setSession((value) => value + 1)
    }
    wasOpen.current = open
  }, [open, initialTemplateId, t])

  const handleSelect = (id: TeamTemplateId): void => {
    if (id === selectedId) return
    setSelectedId(id)
    setDraft(templateDraft(id, t))
    setNotice(undefined)
  }
  const canInsert = isValidTemplateDraft(draft)
  const handleInsert = (): void => {
    if (!canInsert || inserting) return
    const seq = ++insertionSeq.current
    setNotice(undefined)
    setInserting(true)
    // Both the host writer and the console return flow report back asynchronously.
    // Keep the dialog open and truthful until the composer is actually verified.
    void Promise.resolve().then(() => onInsert(buildTemplateComposerText(draft, t))).then((filled) => {
      if (!mountedRef.current || seq !== insertionSeq.current) return
      setInserting(false)
      if (filled === true) { setNotice(undefined); onClose() }
      else setNotice(t('template.insertFailed'))
    }, () => {
      if (!mountedRef.current || seq !== insertionSeq.current) return
      setInserting(false)
      setNotice(t('template.insertFailed'))
    })
  }

  /** Routes modal dismissal (X, Escape, overlay and footer Close) through the library's unsaved-change guard. */
  const handleRequestClose = (): void => {
    if (tab === 'library') {
      const library = libraryRef.current
      if (library !== null) { library.requestClose(); return }
    }
    onClose()
  }

  /** Returns true when focus should follow the newly activated tab; false while a discard prompt is open. */
  const switchTab = (next: TemplateDialogTab): boolean => {
    if (next === tab) return true
    if (next === 'quick' && tab === 'library') {
      const library = libraryRef.current
      if (library !== null) {
        let switched = false
        library.guardLeave(() => { switched = true; setTab(next) })
        return switched
      }
    }
    setTab(next)
    return true
  }

  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void => {
    let nextIndex: number | undefined
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % TEMPLATE_DIALOG_TABS.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + TEMPLATE_DIALOG_TABS.length) % TEMPLATE_DIALOG_TABS.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = TEMPLATE_DIALOG_TABS.length - 1
    if (nextIndex === undefined) return
    event.preventDefault()
    const next = TEMPLATE_DIALOG_TABS[nextIndex]
    if (next === undefined) return
    if (!switchTab(next)) return
    requestAnimationFrame(() => {
      tabsRef.current?.querySelector<HTMLElement>(`[data-template-tab="${next}"]`)?.focus()
    })
  }

  const tabLabel = (id: TemplateDialogTab): string => t(id === 'quick' ? 'template.tab.quick' : 'template.tab.library')

  return (
    <Modal
      open={open}
      onClose={handleRequestClose}
      title={t('template.dialogTitle')}
      closeLabel={t('template.cancel')}
      description={t('template.dialogDescription')}
      className={`${theme.porcelainScope} ${css.modal}${tab === 'library' ? ` ${css.modalWide}` : ''}`}
      contentClassName={css.content}
      footer={tab === 'quick' ? (
        <div className={css.footer}>
          <button type="button" className={css.secondaryBtn} data-team-template-cancel disabled={inserting} onClick={onClose}>{t('template.cancel')}</button>
          <button type="button" className={css.primaryBtn} data-team-template-insert disabled={!canInsert || inserting} aria-busy={inserting || undefined} onClick={handleInsert}>{t(inserting ? 'template.inserting' : 'template.insert')}</button>
        </div>
      ) : (
        <div className={css.footer}>
          <button type="button" className={css.secondaryBtn} data-team-template-cancel onClick={handleRequestClose}>{t('template.lib.close')}</button>
        </div>
      )}
    >
      <div className={css.tabs} role="tablist" aria-label={t('template.tabs.label')} ref={tabsRef} data-template-tabs>
        {TEMPLATE_DIALOG_TABS.map((id, index) => {
          const selected = tab === id
          return (
            <button
              key={id}
              type="button"
              role="tab"
              id={`${baseId}-tab-${id}`}
              aria-selected={selected}
              aria-controls={`${baseId}-panel-${id}`}
              tabIndex={selected ? 0 : -1}
              className={css.tab}
              data-template-tab={id}
              onClick={() => { switchTab(id) }}
              onKeyDown={(event) => { onTabKeyDown(event, index) }}
            >
              {tabLabel(id)}
            </button>
          )
        })}
      </div>
      {tab === 'quick' && (
        <div role="tabpanel" id={`${baseId}-panel-quick`} aria-labelledby={`${baseId}-tab-quick`} className={css.tabPanel} data-template-panel="quick">
          {notice !== undefined && <p className={css.notice} role="alert" data-template-notice>{notice}</p>}
          <TeamTemplateForm
            t={t}
            selectedId={selectedId}
            draft={draft}
            onSelect={handleSelect}
            onChange={(next) => { setDraft(next); setNotice(undefined) }}
          />
        </div>
      )}
      {tab === 'library' && (
        <div role="tabpanel" id={`${baseId}-panel-library`} aria-labelledby={`${baseId}-tab-library`} className={css.tabPanel} data-template-panel="library">
          <TemplateLibraryPanel
            key={session}
            ref={libraryRef}
            t={t}
            active
            locale={locale}
            onInsert={onInsert}
            onClose={onClose}
          />
        </div>
      )}
    </Modal>
  )
}

/** Composer toolbar chip: drafts a template into the composer, never sends it. */
// The composer slot receives only t and inputActions; bind the host locale reader in index.tsx.
let templateHostLocale: { readonly read?: () => string; readonly subscribe?: (listener: () => void) => () => void } = {}

export function bindTemplateHostLocale(read: () => string, subscribe: (listener: () => void) => () => void): void {
  templateHostLocale = { read, subscribe }
}

export function AgentTeamsTemplateButton({ t, inputActions, locale }: { readonly t: AgentTeamsTranslate; readonly inputActions?: ComposerDraftActions; readonly locale?: string }) {
  const [hostLocale, setHostLocale] = useState(() => {
    try { return locale ?? templateHostLocale.read?.() ?? 'vi' } catch { return locale ?? 'vi' }
  })
  useEffect(() => {
    if (locale !== undefined) return
    const { read, subscribe } = templateHostLocale
    if (read === undefined) return
    let active = true
    const update = (): void => {
      try { const next = read(); if (active) setHostLocale(next) } catch { /* keep the last known locale */ }
    }
    update()
    const off = subscribe?.(update)
    return () => { active = false; off?.() }
  }, [locale])
  const cardRef = useRef<HTMLElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState('')
  const aliveRef = useRef(true)
  const insertSeq = useRef(0)

  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; insertSeq.current += 1 } }, [])
  useEffect(() => {
    if (inputActions === undefined) return
    return registerComposerDraftWriter(inputActions, () => {
      const button = buttonRef.current
      if (button === null) return undefined
      return findComposerEditor(button.closest<HTMLElement>('[data-composer-card]'))
    })
  }, [inputActions])
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={css.composerBtn}
        data-agent-teams-template-toggle
        title={t('template.buttonTitle')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(event) => {
          cardRef.current = event.currentTarget.closest<HTMLElement>('[data-composer-card]')
          setOpen(true)
        }}
      >
        <IconTemplatesOutline16 />
        <span>{t('template.buttonLabel')}</span>
      </button>
      <TeamTemplateDialog
        open={open}
        onClose={() => { setOpen(false) }}
        t={t}
        locale={locale ?? hostLocale}
        onInsert={(text) => {
          const seq = ++insertSeq.current
          const filled = fillAgentTeamsComposer(text, cardRef.current, { inputActions })
          if (aliveRef.current && seq === insertSeq.current) setStatus(filled ? t('template.inserted') : t('template.insertFailed'))
          return filled
        }}
      />
      <span className={css.srOnly} role="status" aria-live="polite">{status}</span>
    </>
  )
}
