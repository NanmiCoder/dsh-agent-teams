/** Owner-scoped, revision-bound fallback policy editor embedded in the member inspector. */
import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { ActivityMember, ActivityTeam } from './activity-monitor.ts'
import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts'
import { redactSensitiveText } from './member-observability.ts'
import theme from './ThemeTokens.module.css'
import {
  FALLBACK_POLICY_MAX_ROUTES, fallbackChainFromDraft, fallbackConflictRevision, fallbackErrorCode, fallbackErrorKind,
  fallbackReason, fetchFallbackPolicy, isFallbackDraftDirty, updateFallbackPolicy, validateFallbackDraft,
} from './fallback-policy-view.ts'
import type {
  FallbackDraftIssue, FallbackDraftRow, FallbackErrorKind, FallbackRoute, FetchLike, MemberFallbackPolicyView,
} from './fallback-policy-view.ts'
import css from './FallbackPolicy.module.css'

const DEFAULT_POLL_MS = 8000

interface FallbackFailure {
  readonly kind: FallbackErrorKind
  readonly code: string
  readonly currentRevision?: string
  readonly reason?: string
}
interface DraftState {
  readonly key: string
  readonly rows: readonly FallbackDraftRow[]
  readonly baseRevision: string | null
  readonly baseChain: readonly FallbackRoute[]
  readonly nextRowId: number
}
type PolicyState = { readonly key: string; readonly value?: MemberFallbackPolicyView; readonly error?: FallbackFailure }
interface SaveNotice { readonly revision: string; readonly kind: 'saved' | 'cleared'; readonly warning: boolean }

function keyOf(key: string): AgentTeamsLocaleKey { return key as AgentTeamsLocaleKey }
function trimSensitive(value: string): string { return redactSensitiveText(value, 240).trim() }
function toFailure(error: unknown): FallbackFailure {
  const revision = fallbackConflictRevision(error)
  const reason = fallbackReason(error)
  return {
    kind: fallbackErrorKind(error), code: fallbackErrorCode(error),
    ...(revision === null ? {} : { currentRevision: revision }),
    ...(reason === null ? {} : { reason }),
  }
}
const REASON_KEYS: Readonly<Record<string, string>> = {
  'team is not running yet': 'fallback.lock.not_running',
  'member has no configured primary provider and model': 'fallback.lock.no_primary',
  'live runtime state is unavailable': 'fallback.lock.runtime_unavailable',
  'resident member is not managed by the live fallback runtime': 'fallback.lock.unmanaged',
}
function reasonLocaleKey(reason: string): string | null { return REASON_KEYS[reason.trim().toLowerCase()] ?? null }
function failureMessage(t: AgentTeamsTranslate, failure: FallbackFailure): string {
  let message = t(keyOf('fallback.error.' + failure.kind))
  if (failure.kind === 'conflict' && failure.currentRevision !== undefined) {
    message += ' ' + t('fallback.error.current_revision', { revision: trimSensitive(failure.currentRevision) })
  } else if (failure.kind === 'not_editable' && failure.reason !== undefined) {
    const key = reasonLocaleKey(failure.reason)
    message += ' ' + (key === null
      ? t('fallback.error.server_detail', { reason: trimSensitive(failure.reason) })
      : t(keyOf(key)))
  }
  return message
}
function lockedMessage(t: AgentTeamsTranslate, reason: string | undefined): string {
  if (reason === undefined || reason.trim() === '') return t('fallback.lock.unknown')
  const key = reasonLocaleKey(reason)
  return key === null ? t('fallback.lock.unknown') + ' ' + t('fallback.error.server_detail', { reason: trimSensitive(reason) }) : t(keyOf(key))
}
function validationMessage(t: AgentTeamsTranslate, issue: FallbackDraftIssue): string {
  switch (issue.kind) {
    case 'too_many': return t('fallback.validation.too_many', { max: FALLBACK_POLICY_MAX_ROUTES })
    case 'incomplete': return t('fallback.validation.incomplete', { row: issue.row + 1 })
    case 'duplicate': return t('fallback.validation.duplicate', { row: issue.row + 1, other: issue.otherRow + 1 })
    case 'duplicate_primary': return t('fallback.validation.duplicate_primary', { row: issue.row + 1 })
  }
}
function routeLabel(route: { readonly provider: string; readonly model: string }): string {
  return route.provider + ' / ' + route.model
}
function cleanDraft(key: string, view: MemberFallbackPolicyView): DraftState {
  const rows = view.fallbackChain.map((route, index) => ({ id: index + 1, provider: route.provider, model: route.model }))
  return { key, rows, baseRevision: null, baseChain: [], nextRowId: rows.length + 1 }
}
function withRows(current: DraftState, rows: readonly FallbackDraftRow[]): DraftState {
  if (current.baseRevision !== null && !isFallbackDraftDirty(rows, current.baseChain)) {
    return { ...current, rows, baseRevision: null, baseChain: [] }
  }
  return { ...current, rows }
}
function SourceBadge({ source, t }: { readonly source: 'primary' | 'fallback' | 'manual'; readonly t: AgentTeamsTranslate }) {
  return <span className={css.fbSource} data-fallback-source={source}>{t(keyOf('fallback.routes.source.' + source))}</span>
}

/**
 * Renders only recorded snapshot facts in read-only/historic views: no fetch is issued.
 * Active views GET the authoritative policy, keep unsaved drafts across background polls,
 * bind each POST to the revision the draft started from, and always follow a confirmed
 * update with a fresh GET. A failed response never changes the visible server state.
 */
export function FallbackPolicyEditor({
  team, member, active, t, fetchImpl, pollMs = DEFAULT_POLL_MS,
}: {
  readonly team: ActivityTeam
  readonly member: ActivityMember
  readonly active: boolean
  readonly t: AgentTeamsTranslate
  readonly fetchImpl?: FetchLike
  readonly pollMs?: number
}) {
  const sessionId = String(team.captainSessionId)
  const teamId = team.teamId
  const key = sessionId + '\u0000' + teamId + '\u0000' + member.id + '\u0000' + (active ? '1' : '0')
  const headingId = useId()
  const validationId = useId()
  const scopeRef = useRef(key)
  scopeRef.current = key
  const mountedRef = useRef(true)
  const fetchRef = useRef<FetchLike>(fetchImpl ?? fetch)
  fetchRef.current = fetchImpl ?? fetch
  const loadSeqRef = useRef(0)
  const loadInFlightRef = useRef(false)
  const busyRef = useRef(false)
  const feedbackRef = useRef<HTMLDivElement>(null)
  const [policyState, setPolicyState] = useState<PolicyState>({ key })
  const [draftState, setDraftState] = useState<DraftState>({ key, rows: [], baseRevision: null, baseChain: [], nextRowId: 1 })
  const [busyState, setBusyState] = useState<{ readonly key: string; readonly value: boolean }>({ key, value: false })
  const [refreshing, setRefreshing] = useState(false)
  const [saveError, setSaveError] = useState<{ readonly key: string; readonly failure: FallbackFailure } | null>(null)
  const [notice, setNotice] = useState<{ readonly key: string; readonly value: SaveNotice } | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false; loadSeqRef.current += 1; loadInFlightRef.current = false }
  }, [])

  async function refreshPolicy(manual: boolean, resetDraft: boolean): Promise<void> {
    if (!active) return
    if (!manual && (loadInFlightRef.current || busyRef.current)) return
    const requestedKey = key
    const requestedSeq = ++loadSeqRef.current
    loadInFlightRef.current = true
    if (manual) setRefreshing(true)
    try {
      const snapshot = await fetchFallbackPolicy({ sessionId, teamId }, fetchRef.current)
      if (!mountedRef.current || scopeRef.current !== requestedKey || loadSeqRef.current !== requestedSeq) return
      const next = snapshot.members.find((entry) => entry.memberId === member.id)
      if (next === undefined) {
        const missing: FallbackFailure = { kind: 'removed', code: 'member_removed' }
        setPolicyState((previous) => ({ key: requestedKey, ...(previous.key === requestedKey && previous.value ? { value: previous.value } : {}), error: missing }))
        return
      }
      setPolicyState({ key: requestedKey, value: next })
      setDraftState((previous) => previous.key !== requestedKey || previous.baseRevision === null || resetDraft || !next.editable
        ? cleanDraft(requestedKey, next) : previous)
      if (resetDraft) { setSaveError(null); setNotice(null) }
    } catch (caught) {
      if (!mountedRef.current || scopeRef.current !== requestedKey || loadSeqRef.current !== requestedSeq) return
      const failure = toFailure(caught)
      setPolicyState((previous) => ({ key: requestedKey, ...(previous.key === requestedKey && previous.value ? { value: previous.value } : {}), error: failure }))
    } finally {
      if (scopeRef.current === requestedKey && loadSeqRef.current === requestedSeq) loadInFlightRef.current = false
      if (mountedRef.current && scopeRef.current === requestedKey && manual) setRefreshing(false)
    }
  }

  useEffect(() => {
    loadSeqRef.current += 1
    loadInFlightRef.current = false
    busyRef.current = false
    setBusyState({ key, value: false })
    setRefreshing(false)
    setSaveError(null)
    setNotice(null)
    setPolicyState({ key })
    setDraftState({ key, rows: [], baseRevision: null, baseChain: [], nextRowId: 1 })
    if (!active) return
    void refreshPolicy(false, false)
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void refreshPolicy(false, false)
    }, Math.max(500, pollMs))
    const onFocus = () => { void refreshPolicy(false, false) }
    const onVisibility = () => { if (document.visibilityState === 'visible') void refreshPolicy(false, false) }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      loadSeqRef.current += 1
      loadInFlightRef.current = false
    }
    // fetchRef and scope values are read at call time; a new member/team/active key starts a fresh lifecycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, active, pollMs])

  const policy = policyState.key === key ? policyState.value : undefined
  const loadError = policyState.key === key ? policyState.error : undefined
  const draft: DraftState = draftState.key === key
    ? draftState : policy === undefined ? { key, rows: [], baseRevision: null, baseChain: [], nextRowId: 1 } : cleanDraft(key, policy)
  const busy = busyState.key === key && busyState.value
  const currentSaveError = saveError?.key === key ? saveError.failure : undefined
  const currentNotice = notice?.key === key ? notice.value : undefined

  useEffect(() => {
    if (currentSaveError !== undefined || currentNotice !== undefined) feedbackRef.current?.focus()
  }, [currentSaveError, currentNotice])

  if (!active) {
    const recorded = member.provider !== undefined && member.model !== undefined ? member.provider + ' / ' + member.model : (member.model ?? '—')
    return (
      <section className={css.fbCard + ' ' + theme.porcelainScope} aria-labelledby={headingId} data-fallback-policy data-fallback-status="readonly" data-fallback-editable="false" data-fallback-poll="off">
        <div className={css.fbHead}>
          <div>
            <div className={css.fbEyebrow}>{t('fallback.eyebrow')}</div>
            <h4 id={headingId} className={css.fbTitle}>{t('fallback.title')}</h4>
          </div>
          <span className={css.fbReadonlyBadge}>{t('fallback.readonly.badge')}</span>
        </div>
        <p className={css.fbSubtitle} data-fallback-readonly-body>{t('fallback.readonly.body')}</p>
        <dl className={css.fbSummary}>
          <div className={css.fbSummaryItem}>
            <dt>{t('fallback.summary.effective')}</dt>
            <dd data-fallback-recorded-route>{recorded}</dd>
          </div>
          {member.fallbackActive === true && <div className={css.fbSummaryItem}><dt>{t('fallback.summary.fallback_state')}</dt><dd><span className={css.fbActive}>{t('fallback.summary.fallback_active')}</span></dd></div>}
        </dl>
      </section>
    )
  }

  const loading = policy === undefined && loadError === undefined
  const rows = policy === undefined ? [] : draft.rows
  const dirty = policy !== undefined && draft.baseRevision !== null && isFallbackDraftDirty(draft.rows, draft.baseChain)
  const serverMoved = dirty && policy !== undefined && draft.baseRevision !== policy.revision
  const editable = policy?.editable === true
  const issue = policy !== undefined && editable ? validateFallbackDraft(rows, policy.primary) : null
  const maxReached = rows.length >= FALLBACK_POLICY_MAX_ROUTES
  const status = loading ? 'loading' : policy === undefined ? 'error' : loadError !== undefined ? 'stale' : 'ready'

  function begin(current: DraftState): DraftState {
    if (current.baseRevision !== null || policy === undefined) return current
    return { ...current, baseRevision: policy.revision, baseChain: policy.fallbackChain }
  }
  function setRows(transform: (current: readonly FallbackDraftRow[]) => readonly FallbackDraftRow[]): void {
    if (policy === undefined || busyRef.current || !policy.editable) return
    setDraftState((previous) => {
      const current = previous.key === key ? previous : cleanDraft(key, policy)
      return withRows(begin(current), transform(current.rows))
    })
    setSaveError(null)
  }
  function editRow(index: number, field: 'provider' | 'model', value: string): void {
    setRows((current) => current.map((row, at) => at === index ? { ...row, [field]: value } : row))
  }
  function addRow(): void {
    if (policy === undefined || busyRef.current || !policy.editable || maxReached) return
    setDraftState((previous) => {
      const current = previous.key === key ? previous : cleanDraft(key, policy)
      const started = begin(current)
      if (started.rows.length >= FALLBACK_POLICY_MAX_ROUTES) return started
      const added: DraftState = { ...started, rows: [...started.rows, { id: started.nextRowId, provider: '', model: '' }], nextRowId: started.nextRowId + 1 };
      return withRows(added, added.rows)
    })
    setSaveError(null)
  }
  function moveRow(index: number, delta: -1 | 1): void {
    const target = index + delta
    if (target < 0 || target >= rows.length) return
    setRows((current) => {
      if (target < 0 || target >= current.length) return current
      const held = current[index]
      const other = current[target]
      if (held === undefined || other === undefined) return current
      const copy = [...current]
      copy[index] = other
      copy[target] = held
      return copy
    })
  }
  function removeRow(index: number): void { setRows((current) => current.filter((_, at) => at !== index)) }
  function discard(): void {
    if (policy === undefined || busyRef.current) return
    setDraftState(cleanDraft(key, policy))
    setSaveError(null)
    setNotice(null)
  }
  async function reloadLatest(): Promise<void> {
    if (busyRef.current) return
    setSaveError(null)
    setNotice(null)
    await refreshPolicy(true, true)
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (policy === undefined || !policy.editable || busyRef.current || draft.baseRevision === null) return
    const checked = validateFallbackDraft(rows, policy.primary)
    if (checked !== null) return
    const requestedKey = key
    const chain = fallbackChainFromDraft(rows)
    const revisionAtStart = draft.baseRevision
    busyRef.current = true
    setBusyState({ key: requestedKey, value: true })
    setSaveError(null)
    setNotice(null)
    try {
      const updated = await updateFallbackPolicy({ sessionId, teamId }, { memberId: policy.memberId, revision: revisionAtStart, fallbackChain: chain }, fetchRef.current)
      if (!mountedRef.current || scopeRef.current !== requestedKey) return
      let fresh: MemberFallbackPolicyView | undefined
      let warning: FallbackFailure | undefined
      try {
        const snapshot = await fetchFallbackPolicy({ sessionId, teamId }, fetchRef.current)
        fresh = snapshot.members.find((entry) => entry.memberId === member.id)
        if (fresh === undefined) warning = { kind: 'removed', code: 'member_removed' }
      } catch (caught) { warning = toFailure(caught) }
      if (!mountedRef.current || scopeRef.current !== requestedKey) return
      const confirmed = fresh ?? updated
      setPolicyState({ key: requestedKey, value: confirmed, ...(warning === undefined ? {} : { error: warning }) })
      setDraftState(cleanDraft(requestedKey, confirmed))
      setNotice({ key: requestedKey, value: { revision: confirmed.revision, kind: confirmed.fallbackChain.length === 0 ? 'cleared' : 'saved', warning: warning !== undefined } })
    } catch (caught) {
      if (mountedRef.current && scopeRef.current === requestedKey) setSaveError({ key: requestedKey, failure: toFailure(caught) })
    } finally {
      if (mountedRef.current && scopeRef.current === requestedKey) {
        busyRef.current = false
        setBusyState({ key: requestedKey, value: false })
      }
    }
  }

  const noticeText = (value: SaveNotice): string => {
    const base = t(value.kind === 'cleared' ? 'fallback.save.cleared' : 'fallback.save.saved', { revision: value.revision })
    return base + ' ' + (value.warning ? t('fallback.save.refresh_warning') : t('fallback.save.read_fresh'))
  }

  return (
    <section className={css.fbCard + ' ' + theme.porcelainScope} aria-labelledby={headingId} aria-busy={loading || busy} data-fallback-policy data-fallback-status={status} data-fallback-editable={policy === undefined ? 'false' : String(editable)} data-fallback-poll="on" data-fallback-busy={busy ? 'true' : 'false'}>
      <div className={css.fbHead}>
        <div>
          <div className={css.fbEyebrow}>{t('fallback.eyebrow')}</div>
          <h4 id={headingId} className={css.fbTitle}>{t('fallback.title')}</h4>
        </div>
        <button type="button" className={css.fbBtn} data-fallback-action="refresh" onClick={() => { void refreshPolicy(true, false) }} disabled={refreshing || busy || loading}>{refreshing ? t('fallback.refreshing') : t('fallback.refresh')}</button>
      </div>
      <p className={css.fbSubtitle}>{t('fallback.subtitle')}</p>

      {loading && (
        <div className={css.fbLoading} role="status" data-fallback-loading>
          <span className={css.fbSpinner} aria-hidden="true" />
          <span>{t('fallback.loading')}</span>
        </div>
      )}

      {policy === undefined && loadError !== undefined && (
        <div className={css.fbErrorPanel} role="alert" data-fallback-error data-fallback-error-code={loadError.code}>
          <strong>{t('fallback.error.title')}</strong>
          <p>{failureMessage(t, loadError)}</p>
          <div className={css.fbErrorFoot}>
            <code className={css.fbCode}>{loadError.code}</code>
            <button type="button" className={css.fbBtn} data-fallback-action="retry" onClick={() => { void refreshPolicy(true, false) }} disabled={refreshing}>{refreshing ? t('fallback.refreshing') : t('fallback.retry')}</button>
          </div>
        </div>
      )}

      {policy !== undefined && loadError !== undefined && (
        <div className={css.fbStale} role="status" data-fallback-stale data-fallback-error-code={loadError.code}>
          <strong>{t('fallback.stale.title')}</strong>
          <p>{t('fallback.stale.body')} {failureMessage(t, loadError)}</p>
          <div className={css.fbErrorFoot}>
            <code className={css.fbCode}>{loadError.code}</code>
            <button type="button" className={css.fbBtn} data-fallback-action="retry" onClick={() => { void refreshPolicy(true, false) }} disabled={refreshing || busy}>{refreshing ? t('fallback.refreshing') : t('fallback.retry')}</button>
          </div>
        </div>
      )}

      {policy !== undefined && (
        <>
          <dl className={css.fbSummary} data-fallback-summary>
            <div className={css.fbSummaryItem} data-fallback-summary-field="primary">
              <dt>{t('fallback.summary.primary')}</dt>
              <dd data-fallback-primary>{routeLabel(policy.primary)}</dd>
            </div>
            <div className={css.fbSummaryItem} data-fallback-summary-field="effective">
              <dt>{t('fallback.summary.effective')}</dt>
              <dd className={css.fbEffective}>
                <span data-fallback-effective>{routeLabel(policy.effective)}</span>
                <SourceBadge source={policy.effective.routeSource} t={t} />
                {policy.effective.fallbackActive && <span className={css.fbActive} data-fallback-active>{t('fallback.summary.fallback_active')}</span>}
              </dd>
            </div>
            <div className={css.fbSummaryItem} data-fallback-summary-field="saved">
              <dt>{t('fallback.summary.saved_chain')}</dt>
              <dd>
                {policy.fallbackChain.length === 0
                  ? <span className={css.fbNone} data-fallback-saved-none>{t('fallback.summary.no_chain')}</span>
                  : <ol className={css.fbSavedList} data-fallback-saved-chain>{policy.fallbackChain.map((route, index) => <li key={index} data-saved-route-index={index}>{routeLabel(route)}</li>)}</ol>}
              </dd>
            </div>
            <div className={css.fbSummaryItem} data-fallback-summary-field="revision">
              <dt>{t('fallback.summary.revision')}</dt>
              <dd><code className={css.fbCode} data-fallback-revision>{policy.revision}</code></dd>
            </div>
          </dl>

          {!policy.editable && (
            <div className={css.fbLocked} role="note" data-fallback-locked data-fallback-lock-reason={policy.reason === undefined ? 'unspecified' : (reasonLocaleKey(policy.reason) ?? 'server')}>
              <strong>{t('fallback.lock.title')}</strong>
              <p>{lockedMessage(t, policy.reason)}</p>
            </div>
          )}

          {policy.editable && (
            <form className={css.fbEditor} onSubmit={(event) => { void submit(event) }} data-fallback-editor noValidate>
              <div className={css.fbEditorHead}>
                <h5 className={css.fbSubheading}>{t('fallback.editor.title')}</h5>
                <span className={css.fbCount} data-fallback-count={rows.length} data-fallback-max={FALLBACK_POLICY_MAX_ROUTES}>{t('fallback.editor.count', { count: rows.length, max: FALLBACK_POLICY_MAX_ROUTES })}</span>
              </div>
              <p className={css.fbHint}>{t('fallback.editor.hint')}</p>
              {rows.length === 0 ? (
                <div className={css.fbEmpty} data-fallback-empty>
                  <p>{policy.fallbackChain.length > 0 ? t('fallback.editor.clearing') : t('fallback.editor.empty')}</p>
                </div>
              ) : (
                <div className={css.fbRows} role="list" aria-label={t('fallback.editor.list_aria')} data-fallback-rows>
                  {rows.map((row, index) => {
                    const invalid = issue !== null && ((issue.kind === 'incomplete' && issue.row === index) || ((issue.kind === 'duplicate' || issue.kind === 'duplicate_primary') && issue.row === index))
                    return (
                      <div className={css.fbRow} role="listitem" key={row.id} data-fallback-row={index} data-fallback-row-id={row.id}>
                        <div className={css.fbRowHead}>
                          <span className={css.fbPriority}>{t('fallback.editor.priority', { index: index + 1 })}</span>
                          <div className={css.fbRowActions}>
                            <button type="button" className={css.fbMiniBtn} data-fallback-action="move-up" data-fallback-row={index} aria-label={t('fallback.editor.up_aria', { index: index + 1 })} disabled={busy || !editable || index === 0} onClick={() => moveRow(index, -1)}>{t('fallback.editor.up')}</button>
                            <button type="button" className={css.fbMiniBtn} data-fallback-action="move-down" data-fallback-row={index} aria-label={t('fallback.editor.down_aria', { index: index + 1 })} disabled={busy || !editable || index === rows.length - 1} onClick={() => moveRow(index, 1)}>{t('fallback.editor.down')}</button>
                            <button type="button" className={css.fbMiniBtn + ' ' + css.fbRemoveBtn} data-fallback-action="remove-row" data-fallback-row={index} aria-label={t('fallback.editor.remove_aria', { index: index + 1 })} disabled={busy || !editable} onClick={() => removeRow(index)}>{t('fallback.editor.remove')}</button>
                          </div>
                        </div>
                        <div className={css.fbFields}>
                          <label className={css.fbField}>
                            <span>{t('fallback.editor.provider')}</span>
                            <input type="text" value={row.provider} data-fallback-input="provider" data-fallback-row={index} spellCheck={false} autoComplete="off" placeholder={t('fallback.editor.provider_placeholder')} aria-label={t('fallback.editor.provider_aria', { index: index + 1 })} aria-invalid={invalid} aria-describedby={invalid ? validationId : undefined} disabled={busy || !editable} onChange={(event) => editRow(index, 'provider', event.target.value)} />
                          </label>
                          <label className={css.fbField}>
                            <span>{t('fallback.editor.model')}</span>
                            <input type="text" value={row.model} data-fallback-input="model" data-fallback-row={index} spellCheck={false} autoComplete="off" placeholder={t('fallback.editor.model_placeholder')} aria-label={t('fallback.editor.model_aria', { index: index + 1 })} aria-invalid={invalid} aria-describedby={invalid ? validationId : undefined} disabled={busy || !editable} onChange={(event) => editRow(index, 'model', event.target.value)} />
                          </label>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
              <div className={css.fbEditorFoot}>
                <button type="button" className={css.fbBtn} data-fallback-action="add-route" onClick={addRow} disabled={busy || !editable || maxReached}>{t('fallback.editor.add')}</button>
                <span className={css.fbLimit}>{t('fallback.editor.limit', { max: FALLBACK_POLICY_MAX_ROUTES })}</span>
              </div>
              {issue !== null && <p id={validationId} className={css.fbValidation} role="alert" data-fallback-validation={issue.kind}>{validationMessage(t, issue)}</p>}
              {serverMoved && (
                <div className={css.fbExternal} role="status" data-fallback-external-change data-fallback-base-revision={draft.baseRevision ?? ''} data-fallback-current-revision={policy.revision}>
                  <p>{t('fallback.editor.server_moved', { base: trimSensitive(draft.baseRevision ?? ''), current: trimSensitive(policy.revision) })}</p>
                  {currentSaveError === undefined && <button type="button" className={css.fbBtn} data-fallback-action="reload-latest" onClick={() => { void reloadLatest() }} disabled={busy || refreshing}>{t('fallback.editor.reload_latest')}</button>}
                </div>
              )}
              <div className={css.fbActions}>
                <button type="submit" className={css.fbPrimaryBtn} data-fallback-action="save" disabled={busy || refreshing || !dirty || issue !== null || !editable}>
                  {busy && <span className={css.fbSpinner + ' ' + css.fbSpinnerOnAccent} aria-hidden="true" />}
                  {busy ? t('fallback.save.saving') : t('fallback.save.action')}
                </button>
                <button type="button" className={css.fbBtn} data-fallback-action="discard" onClick={discard} disabled={busy || !dirty}>{t('fallback.save.discard')}</button>
                <span className={dirty ? css.fbDirty : css.fbInSync} data-fallback-dirty={dirty ? 'true' : 'false'} aria-live="polite">{dirty ? t('fallback.save.dirty') : t('fallback.save.in_sync')}</span>
              </div>
            </form>
          )}
        </>
      )}

      {currentNotice !== undefined && (
        <div ref={feedbackRef} tabIndex={-1} className={css.fbFeedback + ' ' + (currentNotice.warning ? ' ' + css.fbFeedbackWarn : '')} role="status" aria-live="polite" data-fallback-feedback={currentNotice.warning ? 'warning' : 'success'} data-fallback-notice-revision={currentNotice.revision}>
          {noticeText(currentNotice)}
        </div>
      )}
      {currentSaveError !== undefined && (
        <div ref={feedbackRef} tabIndex={-1} className={css.fbFeedbackError} role="alert" data-fallback-feedback="error" data-fallback-error-code={currentSaveError.code}>
          <p>{failureMessage(t, currentSaveError)}</p>
          {currentSaveError.kind === 'conflict' && currentSaveError.currentRevision !== undefined && <p className={css.fbRevisionLine}>{t('fallback.error.current_revision_label')} <code className={css.fbCode}>{trimSensitive(currentSaveError.currentRevision)}</code></p>}
          {(currentSaveError.kind === 'conflict' || currentSaveError.kind === 'not_editable') && (
            <button type="button" className={css.fbBtn} data-fallback-action="reload-latest" onClick={() => { void reloadLatest() }} disabled={busy || refreshing}>{t('fallback.editor.reload_latest')}</button>
          )}
        </div>
      )}
    </section>
  )
}
