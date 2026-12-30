/** Save a live team's reusable configuration as a custom template. */

import { useId, useState, type FormEvent } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ActivityTeam } from './activity-monitor.ts'
import type { AgentTeamsTranslate } from './locales.ts'
import { snapshotTeamTemplate, templateErrorMessage, type StoredTemplateView } from './template-library.ts'
import { IconShieldCheckOutline16, IconTemplatesOutline16 } from './icons.tsx'
import theme from './ThemeTokens.module.css'
import css from './TemplateLibrary.module.css'

const NAME_LIMIT = 120
const GOAL_LIMIT = 4000

export interface SaveTeamTemplateButtonProps {
  readonly team: ActivityTeam
  readonly t: AgentTeamsTranslate
  /** `hero` sits in the workspace hero controls; `header` sits in the compact team header. */
  readonly variant: 'hero' | 'header'
}

/**
 * Snapshots only the team's reusable setup through `POST /templates/snapshot`.
 * It never stages, approves, spawns or edits a team: the saved template lands
 * in the library and is reused later from the composer by explicit user action.
 */
export function SaveTeamTemplateButton({ team, t, variant }: SaveTeamTemplateButtonProps) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState(team.name)
  const [goal, setGoal] = useState(team.description ?? '')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState<StoredTemplateView | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const formId = useId()
  const nameId = useId()
  const goalId = useId()
  const nameHintId = useId()
  const goalHintId = useId()

  const resetAndOpen = (): void => {
    setName(team.name)
    setGoal(team.description ?? '')
    setSaving(false)
    setSaved(undefined)
    setError(undefined)
    setOpen(true)
  }
  const close = (): void => {
    if (saving) return
    setOpen(false)
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (saving) return
    setSaving(true)
    setError(undefined)
    try {
      const snapshot = await snapshotTeamTemplate({
        sessionId: team.captainSessionId,
        teamId: team.teamId,
        name: name.trim() === '' ? undefined : name.trim(),
        goal: goal.trim() === '' ? undefined : goal.trim(),
      })
      setSaved(snapshot)
    } catch (cause: unknown) {
      setError(templateErrorMessage(cause, t))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <button
        type="button"
        className={css.saveTeamBtn}
        data-save-team-template={variant}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={resetAndOpen}
      >
        <IconTemplatesOutline16 />
        <span>{t('saveTeam.trigger')}</span>
      </button>
      <Modal
        open={open}
        onClose={close}
        title={t('saveTeam.title')}
        closeLabel={t('saveTeam.cancel')}
        description={t('saveTeam.description')}
        className={`${theme.porcelainScope} ${css.saveModal}`}
        contentClassName={css.saveModalContent}
        footer={saved !== undefined ? (
          <div className={css.saveFooter}>
            <button type="button" className={css.savePrimary} data-save-team-done onClick={close}>{t('saveTeam.done')}</button>
          </div>
        ) : (
          <div className={css.saveFooter}>
            <button type="button" className={css.saveSecondary} data-save-team-cancel disabled={saving} onClick={close}>{t('saveTeam.cancel')}</button>
            <button type="submit" form={formId} className={css.savePrimary} data-save-team-submit disabled={saving} aria-busy={saving}>
              {saving ? t('saveTeam.saving') : t('saveTeam.submit')}
            </button>
          </div>
        )}
      >
        {saved !== undefined ? (
          <div className={css.saveDone} role="status" data-save-team-success>
            <span className={css.saveDoneIcon} aria-hidden><IconShieldCheckOutline16 /></span>
            <div className={css.saveDoneCopy}>
              <strong className={css.saveDoneTitle}>{t('saveTeam.successTitle')}</strong>
              <p className={css.saveDoneBody}>{t('saveTeam.successBody', { name: saved.name, version: String(saved.version) })}</p>
              <p className={css.saveDoneHint}>{t('saveTeam.successHint')}</p>
            </div>
          </div>
        ) : (
          <form id={formId} className={css.saveForm} onSubmit={(event) => { void handleSubmit(event) }} noValidate data-save-team-form>
            <div className={css.saveField}>
              <label htmlFor={nameId} className={css.label}>{t('saveTeam.nameLabel')}</label>
              <input
                id={nameId}
                type="text"
                className={css.input}
                data-save-team-name
                value={name}
                maxLength={NAME_LIMIT}
                placeholder={team.name}
                autoComplete="off"
                aria-describedby={nameHintId}
                disabled={saving}
                onChange={(event) => { setName(event.target.value) }}
              />
              <p id={nameHintId} className={css.hint}>{t('saveTeam.nameHint')}</p>
            </div>
            <div className={css.saveField}>
              <label htmlFor={goalId} className={css.label}>{t('saveTeam.goalLabel')}</label>
              <textarea
                id={goalId}
                rows={4}
                className={css.textarea}
                data-save-team-goal
                value={goal}
                maxLength={GOAL_LIMIT}
                placeholder={team.description ?? team.name}
                aria-describedby={goalHintId}
                disabled={saving}
                onChange={(event) => { setGoal(event.target.value) }}
              />
              <p id={goalHintId} className={css.hint}>{t('saveTeam.goalHint')}</p>
            </div>
            <div className={css.saveScope}>
              <span className={css.saveScopeTitle}>{t('saveTeam.includesTitle')}</span>
              <p className={css.saveScopeBody}>{t('saveTeam.includesBody')}</p>
              <p className={css.saveWarning}><IconShieldCheckOutline16 /> <span>{t('saveTeam.redaction')}</span></p>
            </div>
            {error !== undefined && (
              <p className={css.saveError} role="alert" data-save-team-error>{error}</p>
            )}
          </form>
        )}
      </Modal>
    </>
  )
}
