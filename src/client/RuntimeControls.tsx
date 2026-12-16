/**
 * Durable runtime controls bar + paused-state Model Switcher modal for
 * AgentTeams (Pause -> Switch Captain/Member Models -> Explicit Resume / Retry).
 * @module dsh-agent-teams/client/runtime-controls
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  ACTIVITY_ARCHIVE_URL,
  ACTIVITY_MEMBER_MODEL_URL,
  ACTIVITY_PAUSE_URL,
  ACTIVITY_RESUME_URL,
  requestActivityRefresh,
  type ActivityTeam,
} from './activity-monitor.ts'
import type { AgentTeamsTranslate } from './locales.ts'
import {
  effectiveControlStatus,
  fetchClientModelCatalog,
  filterReasoningEfforts,
  resumeEligibleCount,
  type ClientModelCatalog,
} from './team-running.ts'
import { LEAD_ART, memberArtUrl } from './artwork.ts'
import theme from './ThemeTokens.module.css'
import css from './RuntimeControls.module.css'

const PAUSE_WATCHDOG_MS = 15_000

interface RouteDraft {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort: string
}

function makeRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

async function postControlJson(url: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const parsed = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok) {
    const message = typeof parsed['error'] === 'string' && parsed['error'].trim() !== ''
      ? parsed['error']
      : `HTTP ${response.status}`
    const error = new Error(message) as Error & { status?: number }
    error.status = response.status
    throw error
  }
  return parsed
}

function RouteSelectors({
  catalog,
  value,
  disabled,
  onChange,
  t,
}: {
  readonly catalog: ClientModelCatalog
  readonly value: RouteDraft
  readonly disabled?: boolean
  readonly onChange: (next: RouteDraft) => void
  readonly t: AgentTeamsTranslate
}) {
  const group = catalog.groups.find((g) => g.id === value.provider) ?? catalog.groups[0]
  const models = group?.models ?? []
  const selectedModel = models.find((m) => m.id === value.model)
  const efforts = filterReasoningEfforts(value.provider, selectedModel?.reasoning)

  return (
    <div className={css.selectGrid}>
      <select
        aria-label={t('runtime.modal.provider')}
        disabled={disabled || catalog.groups.length === 0}
        value={value.provider}
        onChange={(event) => {
          const nextProvider = event.target.value
          const nextGroup = catalog.groups.find((g) => g.id === nextProvider)
          const firstModel = nextGroup?.models[0]?.id ?? ''
          // Switching provider resets reasoningEffort to target model default.
          onChange({ provider: nextProvider, model: firstModel, reasoningEffort: '' })
        }}
      >
        {value.provider !== '' && !catalog.groups.some((g) => g.id === value.provider) && (
          <option value={value.provider}>{value.provider}</option>
        )}
        {catalog.groups.map((g) => (
          <option key={g.id} value={g.id}>{g.name}</option>
        ))}
      </select>

      <select
        aria-label={t('runtime.modal.model')}
        disabled={disabled || models.length === 0}
        value={value.model}
        onChange={(event) => {
          const nextModel = event.target.value
          onChange({ provider: value.provider, model: nextModel, reasoningEffort: '' })
        }}
      >
        {value.model !== '' && !models.some((m) => m.id === value.model) && (
          <option value={value.model}>{value.model}</option>
        )}
        {models.map((m) => (
          <option key={m.id} value={m.id}>{m.name}</option>
        ))}
      </select>

      <select
        aria-label={t('runtime.modal.effort')}
        disabled={disabled || efforts.length === 0}
        value={value.reasoningEffort}
        onChange={(event) => {
          onChange({ ...value, reasoningEffort: event.target.value })
        }}
      >
        <option value="">{t('runtime.modal.defaultEffort')}</option>
        {value.reasoningEffort !== '' && !efforts.some((e) => e.id === value.reasoningEffort) && (
          <option value={value.reasoningEffort}>{value.reasoningEffort}</option>
        )}
        {efforts.map((e) => (
          <option key={e.id} value={e.id}>{e.name}</option>
        ))}
      </select>
    </div>
  )
}

export function RuntimeControls({
  team,
  remote,
  onRefresh,
  compact = false,
  embedded = false,
  t,
}: {
  readonly team: ActivityTeam
  readonly remote?: unknown
  readonly onRefresh?: () => void
  readonly compact?: boolean
  readonly embedded?: boolean
  readonly t: AgentTeamsTranslate
}) {
  const [pauseRequestedAt, setPauseRequestedAt] = useState<number | null>(null)
  const [resumingLocal, setResumingLocal] = useState(false)
  const [localError, setLocalError] = useState('')
  const [modalOpen, setModalOpen] = useState(false)
  const [archiveOpen, setArchiveOpen] = useState(false)
  const [archiving, setArchiving] = useState(false)

  // Model switcher modal state
  const [catalog, setCatalog] = useState<ClientModelCatalog>({ groups: [], failures: [] })
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [catalogError, setCatalogError] = useState('')
  const [captainDraft, setCaptainDraft] = useState<RouteDraft | null>(null)
  const [captainTouched, setCaptainTouched] = useState(false)
  const [memberDrafts, setMemberDrafts] = useState<Record<string, RouteDraft>>({})
  const [selectedMembers, setSelectedMembers] = useState<Record<string, boolean>>({})
  const [batchDraft, setBatchDraft] = useState<RouteDraft>({ provider: '', model: '', reasoningEffort: '' })
  const [savingModels, setSavingModels] = useState(false)
  const [modalFeedback, setModalFeedback] = useState('')

  // Idempotent resume request id retained across retries within the same epoch.
  const resumeRequestRef = useRef<{ epoch: number; requestId: string } | null>(null)
  const serverStatus = effectiveControlStatus(team)
  const serverRevision = team.runtimeControl?.revision ?? 0
  const serverEpoch = team.runtimeControl?.epoch ?? 0
  const activeMembers = useMemo(
    () => team.members.filter((m) => m.status !== 'removed'),
    [team.members],
  )
  const anyWorking = activeMembers.some((m) => m.activity === 'working')
  const eligibleCount = resumeEligibleCount(team)

  const effectiveStatus = pauseRequestedAt !== null && serverStatus === 'running'
    ? 'pausing'
    : resumingLocal
      ? 'resuming'
      : serverStatus

  // Clear optimistic pause marker once server transitions out of running.
  useEffect(() => {
    if (pauseRequestedAt !== null && serverStatus !== 'running') {
      setPauseRequestedAt(null)
    }
  }, [pauseRequestedAt, serverStatus])

  // 15s unconfirmed-pause watchdog.
  useEffect(() => {
    if (pauseRequestedAt === null) return
    const timer = window.setTimeout(() => {
      setPauseRequestedAt(null)
      setLocalError(t('runtime.pauseUnconfirmed'))
    }, PAUSE_WATCHDOG_MS)
    return () => { window.clearTimeout(timer) }
  }, [pauseRequestedAt, t])

  // Clear cached resume requestId once server confirms running or epoch advances.
  useEffect(() => {
    if (serverStatus === 'running' || (resumeRequestRef.current !== null && resumeRequestRef.current.epoch !== serverEpoch)) {
      resumeRequestRef.current = null
    }
  }, [serverStatus, serverEpoch])

  const notifyRefresh = (): void => {
    requestActivityRefresh()
    onRefresh?.()
  }

  const handlePause = async (): Promise<void> => {
    setLocalError('')
    setPauseRequestedAt(Date.now())
    try {
      await postControlJson(ACTIVITY_PAUSE_URL, {
        sessionId: team.captainSessionId,
        teamId: team.teamId,
        expectedRevision: serverRevision,
      })
      setPauseRequestedAt(null)
      notifyRefresh()
    } catch (error: unknown) {
      setPauseRequestedAt(null)
      setLocalError(error instanceof Error ? error.message : String(error))
      notifyRefresh()
    }
  }

  const handleResume = async (): Promise<void> => {
    setLocalError('')
    setResumingLocal(true)
    if (resumeRequestRef.current === null || resumeRequestRef.current.epoch !== serverEpoch) {
      resumeRequestRef.current = { epoch: serverEpoch, requestId: makeRequestId() }
    }
    try {
      await postControlJson(ACTIVITY_RESUME_URL, {
        sessionId: team.captainSessionId,
        teamId: team.teamId,
        expectedRevision: serverRevision,
        requestId: resumeRequestRef.current.requestId,
      })
      notifyRefresh()
    } catch (error: unknown) {
      setLocalError(error instanceof Error ? error.message : String(error))
      notifyRefresh()
    } finally {
      setResumingLocal(false)
    }
  }

  const openModelModal = async (): Promise<void> => {
    setModalFeedback('')
    setCatalogError('')
    const initialCaptain: RouteDraft | null = team.captainModel !== undefined
      ? {
        provider: team.captainModel.provider,
        model: team.captainModel.model,
        reasoningEffort: team.captainModel.reasoningEffort ?? '',
      }
      : null
    setCaptainDraft(initialCaptain)
    setCaptainTouched(false)
    const initialMembers: Record<string, RouteDraft> = {}
    const initialSelected: Record<string, boolean> = {}
    for (const member of activeMembers) {
      initialMembers[member.name] = {
        provider: member.provider ?? '',
        model: member.model ?? '',
        reasoningEffort: member.reasoningEffort ?? '',
      }
      initialSelected[member.name] = true
    }
    setMemberDrafts(initialMembers)
    setSelectedMembers(initialSelected)
    setModalOpen(true)
    setCatalogLoading(true)
    try {
      const loaded = await fetchClientModelCatalog(remote)
      setCatalog(loaded)
      const firstGroup = loaded.groups[0]
      const firstModel = firstGroup?.models[0]
      if (firstGroup !== undefined && firstModel !== undefined) {
        const defaultProvider = loaded.default?.provider || firstGroup.id
        const defaultModel = loaded.default?.model || firstModel.id
        const defaultEffort = loaded.default?.reasoningEffort ?? ''
        if (initialCaptain === null) {
          setCaptainDraft({ provider: defaultProvider, model: defaultModel, reasoningEffort: defaultEffort })
        }
        setBatchDraft({
          provider: initialCaptain?.provider || defaultProvider,
          model: initialCaptain?.model || defaultModel,
          reasoningEffort: '',
        })
      }
    } catch (error: unknown) {
      setCatalogError(t('runtime.modal.catalogFailed', { message: error instanceof Error ? error.message : String(error) }))
    } finally {
      setCatalogLoading(false)
    }
  }

  const selectedNames = activeMembers.filter((m) => selectedMembers[m.name]).map((m) => m.name)
  const allSelected = activeMembers.length > 0 && selectedNames.length === activeMembers.length

  const applyBatch = (): void => {
    if (batchDraft.provider === '' || batchDraft.model === '' || selectedNames.length === 0) return
    setMemberDrafts((prev) => {
      const next = { ...prev }
      for (const name of selectedNames) {
        next[name] = { ...batchDraft }
      }
      return next
    })
  }

  const saveModelChanges = async (): Promise<void> => {
    setSavingModels(true)
    setModalFeedback('')
    try {
      const captainChanged = captainDraft !== null && captainDraft.provider !== '' && captainDraft.model !== '' && (
        team.captainModel !== undefined
          ? (
            captainDraft.provider !== team.captainModel.provider
            || captainDraft.model !== team.captainModel.model
            || captainDraft.reasoningEffort !== (team.captainModel.reasoningEffort ?? '')
          )
          : captainTouched
      )
      const changedMembers = activeMembers
        .filter((member) => {
          const draft = memberDrafts[member.name]
          if (draft === undefined || draft.provider === '' || draft.model === '') return false
          return draft.provider !== (member.provider ?? '')
            || draft.model !== (member.model ?? '')
            || draft.reasoningEffort !== (member.reasoningEffort ?? '')
        })
        .map((member) => {
          const draft = memberDrafts[member.name]!
          return {
            memberName: member.name,
            provider: draft.provider,
            model: draft.model,
            reasoningEffort: draft.reasoningEffort === '' ? null : draft.reasoningEffort,
          }
        })

      if (!captainChanged && changedMembers.length === 0) {
        setModalFeedback(t('runtime.modal.noChanges'))
        return
      }

      await postControlJson(ACTIVITY_MEMBER_MODEL_URL, {
        sessionId: team.captainSessionId,
        teamId: team.teamId,
        expectedRevision: serverRevision,
        ...captainChanged && captainDraft !== null ? {
          captainModel: {
            provider: captainDraft.provider,
            model: captainDraft.model,
            reasoningEffort: captainDraft.reasoningEffort === '' ? null : captainDraft.reasoningEffort,
          },
        } : {},
        members: changedMembers,
      })
      setModalOpen(false)
      notifyRefresh()
    } catch (error: unknown) {
      setModalFeedback(error instanceof Error ? error.message : String(error))
      notifyRefresh()
    } finally {
      setSavingModels(false)
    }
  }

  const handleArchive = async (): Promise<void> => {
    setArchiving(true)
    setLocalError('')
    try {
      await postControlJson(ACTIVITY_ARCHIVE_URL, {
        sessionId: team.captainSessionId,
        teamId: team.teamId,
      })
      setArchiveOpen(false)
      notifyRefresh()
    } catch (error: unknown) {
      setLocalError(error instanceof Error ? error.message : String(error))
    } finally {
      setArchiving(false)
    }
  }

  const needsOwnerReclaim = team.runtimeControl?.ownerRestarted === true
  const canPause = team.halted !== true && !needsOwnerReclaim
    && (effectiveStatus === 'running' || effectiveStatus === 'partial' || effectiveStatus === 'pausing')
  const canEditModels = team.halted !== true && (effectiveStatus === 'paused' || (effectiveStatus === 'partial' && !anyWorking))
  const canResume = team.halted === true || needsOwnerReclaim
    || effectiveStatus === 'paused' || effectiveStatus === 'partial' || effectiveStatus === 'resuming'
  const statusKey = effectiveStatus === 'pausing'
    ? 'runtime.status.pausing'
    : effectiveStatus === 'paused'
      ? 'runtime.status.paused'
      : effectiveStatus === 'resuming'
        ? 'runtime.status.resuming'
        : effectiveStatus === 'partial'
          ? 'runtime.status.partial'
          : 'runtime.status.running'

  const serverErrors = [
    team.runtimeControl?.error ?? '',
    ...Object.entries(team.runtimeControl?.memberErrors ?? {}).map(([name, msg]) => `${name}: ${msg}`),
  ].filter((line) => line !== '')
  const allErrors = [...new Set([localError, ...serverErrors].filter((line) => line !== ''))]

  return (
    <>
      <div
        className={`${css.bar} ${theme.porcelainScope}`}
        data-runtime-controls
        data-runtime-status={effectiveStatus}
        data-compact={compact ? 'true' : undefined}
        data-embedded={embedded ? 'true' : undefined}
      >
        <div className={css.row}>
          {!compact && !embedded && (
            <span className={css.statusPill} data-tone={effectiveStatus}>
              <i className={css.dot} aria-hidden />
              {t(statusKey)}
            </span>
          )}
          <div className={css.actions}>
            {canPause && (
              <button
                type="button"
                className={`${css.btn} ${css.btnWarn}`}
                data-runtime-pause
                disabled={effectiveStatus === 'pausing'}
                onClick={() => { void handlePause() }}
              >
                {effectiveStatus === 'pausing' ? t('runtime.pausing') : t('runtime.pause')}
              </button>
            )}
            {canEditModels && (
              <button
                type="button"
                className={css.btn}
                data-runtime-edit-models
                onClick={() => { void openModelModal() }}
              >
                {t('runtime.editModels')}
              </button>
            )}
            {canResume && (
              <button
                type="button"
                className={`${css.btn} ${css.btnPrimary}`}
                data-runtime-resume
                disabled={effectiveStatus === 'resuming'}
                onClick={() => { void handleResume() }}
              >
                {effectiveStatus === 'resuming'
                  ? t('runtime.resuming')
                  : effectiveStatus === 'partial'
                    ? t('runtime.retryResume', { count: eligibleCount })
                    : t('runtime.resume', { count: eligibleCount })}
              </button>
            )}
            {!compact && (
              <button
                type="button"
                className={`${css.btn} ${css.btnDanger}`}
                data-runtime-archive
                disabled={archiving}
                onClick={() => { setArchiveOpen(true) }}
              >
                {t('runtime.archive')}
              </button>
            )}
          </div>
        </div>

        {team.runtimeControl?.ownerRestarted === true && (
          <div className={css.notice} role="status">{t('runtime.restartedNotice')}</div>
        )}
        {team.officialAgentTeamConflict === true && (
          <div className={css.notice} role="status" data-official-team-conflict>{t('runtime.conflictWarning')}</div>
        )}
        {allErrors.length > 0 && (
          <div className={css.alert} role="alert" data-runtime-error>
            {allErrors.join(' · ')}
          </div>
        )}
      </div>

      <Modal
        open={modalOpen}
        onClose={() => { if (!savingModels) setModalOpen(false) }}
        title={t('runtime.modal.title', { team: team.name })}
        closeLabel={t('plan.cancel')}
        description={t('runtime.modal.description')}
        className={`${css.modelModal} ${theme.porcelainScope}`}
        footer={(
          <span className={`${css.modalFooter} ${theme.porcelainScope}`}>
            <button type="button" className={css.btn} disabled={savingModels} onClick={() => { setModalOpen(false) }}>
              {t('plan.cancel')}
            </button>
            <button
              type="button"
              className={`${css.btn} ${css.btnPrimary}`}
              data-runtime-save-models
              disabled={savingModels || catalogLoading}
              onClick={() => { void saveModelChanges() }}
            >
              {savingModels ? t('runtime.modal.saving') : t('runtime.modal.save')}
            </button>
          </span>
        )}
      >
        <div className={`${css.modalBody} ${theme.porcelainScope}`}>
          {catalogLoading && <p className={css.loadingHint}>{t('runtime.modal.loadingCatalog')}</p>}
          {catalogError !== '' && <div className={css.alert} role="alert">{catalogError}</div>}
          {modalFeedback !== '' && <div className={css.alert} role="alert">{modalFeedback}</div>}

          {captainDraft !== null && (
            <section className={css.modalSection}>
              <h4 className={css.sectionTitle}>{t('runtime.modal.captainSection')}</h4>
              <div className={`${css.memberCard} ${css.captainModalCard}`} data-model-row="captain" data-modified={captainTouched || undefined}>
                <div className={css.memberCardHead}>
                  <span className={css.memberIdentity}>
                    <img className={css.modalAvatar} width="24" height="24" src={LEAD_ART} alt="" aria-hidden />
                    <span>{t('runtime.modal.captainLabel')}</span>
                  </span>
                  {team.captainModel !== undefined && (
                    <span className={css.currentTag}>
                      {t('runtime.modal.currentRoute', { route: `${team.captainModel.provider}/${team.captainModel.model}` })}
                    </span>
                  )}
                </div>
                <RouteSelectors
                  catalog={catalog}
                  value={captainDraft}
                  disabled={savingModels || catalogLoading}
                  onChange={(next) => {
                    setCaptainTouched(true)
                    setCaptainDraft(next)
                  }}
                  t={t}
                />
              </div>
            </section>
          )}

          {activeMembers.length > 0 && (
            <section className={css.modalSection}>
              <h4 className={css.sectionTitle}>{t('runtime.modal.membersSection')}</h4>
              {activeMembers.length > 1 && (
                <div className={css.batchBar}>
                  <label>
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={(event) => {
                        const checked = event.target.checked
                        const next: Record<string, boolean> = {}
                        for (const member of activeMembers) next[member.name] = checked
                        setSelectedMembers(next)
                      }}
                    />
                    {' '}
                    {t('runtime.modal.selectAll', { selected: selectedNames.length, total: activeMembers.length })}
                  </label>
                  <RouteSelectors
                    catalog={catalog}
                    value={batchDraft}
                    disabled={savingModels || catalogLoading}
                    onChange={setBatchDraft}
                    t={t}
                  />
                  <button
                    type="button"
                    className={css.btn}
                    disabled={savingModels || selectedNames.length === 0 || batchDraft.model === ''}
                    onClick={applyBatch}
                  >
                    {t('runtime.modal.batchApply', { count: selectedNames.length })}
                  </button>
                </div>
              )}

              <div className={css.memberList}>
                {activeMembers.map((member) => {
                  const draft = memberDrafts[member.name] ?? {
                    provider: member.provider ?? '',
                    model: member.model ?? '',
                    reasoningEffort: member.reasoningEffort ?? '',
                  }
                  const currentRoute = member.provider && member.model ? `${member.provider}/${member.model}` : (member.model ?? '')
                  const artUrl = memberArtUrl(member.name, member.role)
                  const modified = draft.provider !== (member.provider ?? '')
                    || draft.model !== (member.model ?? '')
                    || draft.reasoningEffort !== (member.reasoningEffort ?? '')
                  return (
                    <div key={member.name} className={css.memberCard} data-model-row={member.name} data-modified={modified || undefined}>
                      <div className={css.memberCardHead}>
                        <label>
                          {activeMembers.length > 1 && (
                            <input
                              type="checkbox"
                              checked={Boolean(selectedMembers[member.name])}
                              onChange={(event) => {
                                setSelectedMembers((prev) => ({ ...prev, [member.name]: event.target.checked }))
                              }}
                            />
                          )}
                          {artUrl !== null && <img className={css.modalAvatar} width="24" height="24" src={artUrl} alt="" aria-hidden />}
                          <span>{member.name}</span>
                        </label>
                        {currentRoute !== '' && (
                          <span className={css.currentTag}>{t('runtime.modal.currentRoute', { route: currentRoute })}</span>
                        )}
                      </div>
                      <RouteSelectors
                        catalog={catalog}
                        value={draft}
                        disabled={savingModels || catalogLoading}
                        onChange={(next) => {
                          setMemberDrafts((prev) => ({ ...prev, [member.name]: next }))
                        }}
                        t={t}
                      />
                    </div>
                  )
                })}
              </div>
            </section>
          )}
        </div>
      </Modal>

      <Modal
        open={archiveOpen}
        onClose={() => { if (!archiving) setArchiveOpen(false) }}
        title={t('runtime.archiveConfirmTitle', { team: team.name })}
        closeLabel={t('plan.cancel')}
        description={t('runtime.archiveConfirmBody')}
        className={theme.porcelainScope}
        footer={(
          <span className={`${css.modalFooter} ${theme.porcelainScope}`}>
            <button type="button" className={css.btn} disabled={archiving} onClick={() => { setArchiveOpen(false) }}>
              {t('plan.cancel')}
            </button>
            <button type="button" className={`${css.btn} ${css.btnDanger}`} disabled={archiving} onClick={() => { void handleArchive() }}>
              {archiving ? t('runtime.archiving') : t('runtime.archiveConfirm')}
            </button>
          </span>
        )}
      >
        {localError !== '' && <div className={`${css.alert} ${theme.porcelainScope}`} role="alert">{localError}</div>}
      </Modal>
    </>
  )
}
