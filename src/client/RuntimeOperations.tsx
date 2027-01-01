/** Advanced operations UI: budgets, isolated Git worktrees, guarded integration and redacted audit. */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ActivityMember, ActivityTeam } from './activity-monitor.ts'
import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts'
import { IconBranchOutline16, IconShieldCheckOutline16, IconWarningOutline16 } from './icons.tsx'
import {
  INTEGRATION_TARGET_MAX_LENGTH, OPERATIONS_POLL_MS, SECURITY_POLL_MS,
  asOperationsError, auditEventsForMember, auditRiskKey, auditTypeKey, budgetPercent, budgetReasonKey, budgetStateKey,
  fetchOperationsSnapshot, fetchSecuritySnapshot, formatEstimatedUsd, formatOperationsCount,
  formatOperationsDuration, formatOperationsError, formatOperationsTime, memberBudgetRecord, memberPhaseKey,
  operationsErrorIsAmbiguous, planStatusKey, postIntegrateWorktree, postPlanIntegration, sandboxModeKey, sandboxWarningKind,
  strategyKey, validateIntegrationTarget, worktreeEntriesForMember, worktreeRecordStateKey,
  type AuditEventView, type BudgetReason, type BudgetStopProposal, type IntegrationPlanView, type IntegrationResultView, type MemberBudgetRecord,
  type OperationsRequestError, type OperationsSnapshot, type SecurityAuditView, type SecuritySnapshotView, type WorktreeEntryView,
} from './runtime-operations.ts'
import css from './RuntimeOperations.module.css'

export interface PolledResource<T> { readonly data: T | null; readonly error: OperationsRequestError | null; readonly loading: boolean; readonly refresh: () => void }
export interface RuntimeOperationsController {
  readonly active: boolean
  readonly scopeKey: string
  readonly operations: PolledResource<OperationsSnapshot>
  readonly security: PolledResource<SecuritySnapshotView>
  readonly refreshOperations: () => void
  readonly refreshSecurity: () => void
  readonly refreshAll: () => void
}
interface PollState<T> { readonly key: string; readonly data: T | null; readonly error: OperationsRequestError | null; readonly loading: boolean }

function usePolledResource<T>(scopeKey: string, active: boolean, pollMs: number, load: () => Promise<T>): PolledResource<T> {
  const [tick, setTick] = useState(0)
  const [state, setState] = useState<PollState<T>>({ key: '', data: null, error: null, loading: false })
  const loadRef = useRef(load)
  loadRef.current = load
  useEffect(() => {
    if (!active || scopeKey === '') return
    let cancelled = false
    let busy = false
    const run = async (): Promise<void> => {
      if (busy || cancelled || (typeof document !== 'undefined' && document.hidden)) return
      busy = true
      setState(previous => previous.key === scopeKey ? { ...previous, loading: true } : { key: scopeKey, data: null, error: null, loading: true })
      try {
        const data = await loadRef.current()
        if (cancelled) return
        setState({ key: scopeKey, data, error: null, loading: false })
      } catch (raw) {
        if (cancelled) return
        const error = asOperationsError(raw)
        setState(previous => previous.key === scopeKey ? { ...previous, error, loading: false } : { key: scopeKey, data: null, error, loading: false })
      } finally { busy = false }
    }
    void run()
    const timer = window.setInterval(() => { void run() }, pollMs)
    const onFocus = (): void => { void run() }
    const onVisibility = (): void => { if (!document.hidden) void run() }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [scopeKey, active, pollMs, tick])
  const refresh = useCallback((): void => { setTick(value => value + 1) }, [])
  const current = state.key === scopeKey
  return { data: current ? state.data : null, error: current ? state.error : null, loading: active && scopeKey !== '' && (!current || state.loading), refresh }
}

/** The only network effects are GET snapshots and polling; integration POSTs live behind the confirmation dialog. */
export function useRuntimeOperations(team: ActivityTeam, active: boolean): RuntimeOperationsController {
  const scopeKey = active ? `${team.captainSessionId}|${team.teamId}` : ''
  const operations = usePolledResource(scopeKey, active, OPERATIONS_POLL_MS, () => fetchOperationsSnapshot({ sessionId: team.captainSessionId, teamId: team.teamId }))
  const security = usePolledResource(scopeKey, active, SECURITY_POLL_MS, () => fetchSecuritySnapshot({ sessionId: team.captainSessionId, teamId: team.teamId }))
  const refreshOperations = operations.refresh
  const refreshSecurity = security.refresh
  const refreshAll = useCallback((): void => { refreshOperations(); refreshSecurity() }, [refreshOperations, refreshSecurity])
  return { active, scopeKey, operations, security, refreshOperations, refreshSecurity, refreshAll }
}

function reasonList(t: AgentTeamsTranslate, reasons: readonly BudgetReason[]): string { return reasons.map(reason => t(budgetReasonKey(reason))).join(' · ') }
function LoadingLine({ t }: { readonly t: AgentTeamsTranslate }) { return <p className={css.loading} role="status" data-ops-loading="true"><span className={css.spinner} aria-hidden />{t('ops.loading')}</p> }
function ErrorBox({ error, t, onRetry, retryKey, message }: { readonly error: OperationsRequestError; readonly t: AgentTeamsTranslate; readonly onRetry: () => void; readonly retryKey: string; readonly message?: string }) {
  return (
    <div className={css.errorBox} role="alert" data-ops-error={error.code}>
      <IconWarningOutline16 />
      <p>{message ?? formatOperationsError(t, error)}</p>
      <button type="button" className={css.btn} onClick={onRetry} data-ops-retry={retryKey}>{t('ops.retry')}</button>
    </div>
  )
}
function StaleNotice({ error, t, text }: { readonly error: OperationsRequestError; readonly t: AgentTeamsTranslate; readonly text?: string }) {
  return <p className={css.staleNotice} role="status" data-ops-stale={error.code}><IconWarningOutline16 />{text ?? `${t('ops.staleSnapshot')} ${formatOperationsError(t, error)}`}</p>
}
function Meter({ label, usedText, limitText, percent }: { readonly label: string; readonly usedText: string; readonly limitText: string; readonly percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent))
  return (
    <div className={css.meterWrap}>
      <div className={css.meterLabels}><span>{label}</span><span className={css.meterValue}>{usedText} <span className={css.meterLimit}>/ {limitText}</span></span></div>
      <div className={css.meter} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(clamped)} aria-valuetext={`${usedText} / ${limitText} (${Math.round(percent)}%)`} data-meter-over={percent > 100 ? 'true' : undefined}>
        <span className={css.meterFill} style={{ width: `${clamped}%` }} />
      </div>
    </div>
  )
}

/** Per-member budget card. A null cost estimate is shown as unavailable, never as $0. */
export function MemberBudgetCard({ record, name, t, proposal, stopAttempted = false }: { readonly record: MemberBudgetRecord; readonly name: string; readonly t: AgentTeamsTranslate; readonly proposal?: BudgetStopProposal; readonly stopAttempted?: boolean }) {
  const { budget, usage, cost, timing } = record
  const tokenPercent = budgetPercent(usage.totalTokens, budget.maxTokens)
  const wallPercent = budgetPercent(timing.wallTimeMs, budget.maxWallTimeMs)
  const costText = formatEstimatedUsd(cost)
  const costLimitValue = cost.limitUsd ?? budget.maxCostUsd
  const costLimitText = costLimitValue === null ? null : formatEstimatedUsd({ estimatedUsd: costLimitValue, exactUsd: null })
  const costPercent = cost.estimatedUsd === null ? null : budgetPercent(cost.estimatedUsd, costLimitValue)
  const warningPercent = Math.round(budget.warningRatio * 100)
  return (
    <article className={css.budgetCard} data-budget-member={record.memberId} data-budget-state={record.state} data-budget-terminal={record.terminal ? 'true' : 'false'}>
      <header className={css.cardHeader}>
        <h4 className={css.cardTitle}>{t('ops.budget.memberHeading', { name })}</h4>
        <span className={css.pillRow}>
          <span className={css.statePill} data-budget-state={record.state}>{t(budgetStateKey(record.state))}</span>
          <span className={css.phasePill} data-budget-phase={record.phase}>{t(memberPhaseKey(record.phase))}</span>
        </span>
      </header>
      {record.state === 'exhausted' && record.exhaustedReasons.length > 0 && <p className={css.alertText} role="status" data-budget-reasons="exhausted">{t('ops.budget.exhaustedReasons', { reasons: reasonList(t, record.exhaustedReasons) })}</p>}
      {record.state === 'warning' && record.warningReasons.length > 0 && <p className={css.warnText} role="status" data-budget-reasons="warning">{t('ops.budget.warningReasons', { reasons: reasonList(t, record.warningReasons) })}</p>}
      {record.state === 'exhausted' && record.warningReasons.length > 0 && <p className={css.hint}>{t('ops.budget.alsoNear', { reasons: reasonList(t, record.warningReasons) })}</p>}
      {record.terminal && <p className={css.hint} data-budget-finalized="true">{t('ops.budget.finalized')}</p>}
      <div className={css.metricBlock}>
        <div className={css.metricRow}>
          <span className={css.metricLabel}>{t('ops.budget.tokens')}</span>
          <strong className={css.metricValue} data-budget-tokens>{formatOperationsCount(usage.totalTokens)}</strong>
        </div>
        {budget.maxTokens !== null && budget.maxTokens > 0 ? (
          <Meter label={t('ops.budget.tokens')} usedText={formatOperationsCount(usage.totalTokens)} limitText={formatOperationsCount(budget.maxTokens)} percent={tokenPercent ?? 0} />
        ) : <p className={css.hint} data-budget-token-limit="none">{budget.maxTokens === null ? t('ops.budget.noLimit') : t('ops.budget.ofLimit', { used: formatOperationsCount(usage.totalTokens), limit: formatOperationsCount(budget.maxTokens) })}</p>}
        <p className={css.hint}>{t('ops.budget.categories', { input: formatOperationsCount(usage.inputTokens), output: formatOperationsCount(usage.outputTokens), cacheRead: formatOperationsCount(usage.cacheReadTokens), cacheWrite: formatOperationsCount(usage.cacheWriteTokens) })}</p>
        {usage.lastModel !== null && usage.lastModel !== '' && <p className={css.hint}>{t('ops.budget.lastModel', { model: usage.lastModel })}</p>}
      </div>
      <div className={css.metricBlock} data-budget-cost={cost.estimatedUsd === null ? 'unestimated' : 'estimated'}>
        <div className={css.metricRow}><span className={css.metricLabel}>{t('ops.budget.cost')}</span>{costText !== null && <strong className={css.metricValue} data-budget-cost-estimate>{costText}</strong>}</div>
        {costText === null ? <p className={css.hint} data-budget-cost-unavailable="true">{t('ops.budget.costNoEstimate')}</p> : (
          <>
            {costLimitText !== null && costPercent !== null ? <Meter label={t('ops.budget.cost')} usedText={costText} limitText={costLimitText} percent={costPercent} /> : <p className={css.hint}>{t('ops.budget.costEstimate', { cost: costText })}</p>}
            {!cost.complete ? <p className={css.warnText} data-budget-cost-partial="true">{t('ops.budget.costUnpriced', { count: formatOperationsCount(cost.unpricedTokens) })}</p> : <p className={css.hint}>{t('ops.budget.costComplete')}</p>}
          </>
        )}
        {costLimitText !== null && <p className={css.hint} data-budget-cost-limit>{t('ops.budget.costLimit', { limit: costLimitText })}</p>}
      </div>
      <div className={css.metricBlock}>
        <div className={css.metricRow}><span className={css.metricLabel}>{t('ops.budget.wall')}</span><strong className={css.metricValue} data-budget-wall>{formatOperationsDuration(timing.wallTimeMs)}</strong></div>
        {budget.maxWallTimeMs !== null && budget.maxWallTimeMs > 0 ? <Meter label={t('ops.budget.wall')} usedText={formatOperationsDuration(timing.wallTimeMs)} limitText={formatOperationsDuration(budget.maxWallTimeMs)} percent={wallPercent ?? 0} /> : <p className={css.hint} data-budget-wall-limit="none">{budget.maxWallTimeMs === null ? t('ops.budget.noLimit') : t('ops.budget.wallLimit', { duration: formatOperationsDuration(budget.maxWallTimeMs) })}</p>}
        <p className={css.hint}>{t('ops.budget.started', { time: formatOperationsTime(timing.startedAtMs) })} · {t('ops.budget.sinceProgress', { duration: formatOperationsDuration(timing.sinceLastProgressMs) })}</p>
        <p className={css.hint} data-budget-heartbeat={timing.sinceLastHeartbeatMs === null ? 'none' : 'recorded'}>{timing.sinceLastHeartbeatMs === null || timing.lastHeartbeatAtMs === null ? t('ops.budget.noHeartbeat') : t('ops.budget.lastHeartbeat', { duration: formatOperationsDuration(timing.sinceLastHeartbeatMs) })}</p>
        <p className={css.hint} data-budget-stall={budget.stallTimeoutMs === null ? 'off' : 'configured'}>{budget.stallTimeoutMs === null ? t('ops.budget.stallOff') : t('ops.budget.stallLimit', { timeout: formatOperationsDuration(budget.stallTimeoutMs), grace: formatOperationsDuration(budget.stallGraceMs) })}</p>
      </div>
      {Number.isFinite(budget.warningRatio) && (budget.maxTokens !== null || budget.maxCostUsd !== null || budget.maxWallTimeMs !== null || budget.stallTimeoutMs !== null) && <p className={css.hint}>{t('ops.budget.warningAt', { percent: String(warningPercent) })}</p>}
      {proposal !== undefined && <p className={css.hint} data-budget-governor-note="true">{t('ops.budget.stopProposed', { reasons: reasonList(t, proposal.reasons) })}</p>}
      {stopAttempted && <p className={css.hint} data-budget-stop-attempted-member="true">{t('ops.budget.stopAttempted')}</p>}
    </article>
  )
}

function BudgetsSection({ snapshot, team, t }: { readonly snapshot: OperationsSnapshot; readonly team: ActivityTeam; readonly t: AgentTeamsTranslate }) {
  const budgets = snapshot.budgets
  const nameFor = (memberId: string): string => team.members.find(member => member.id === memberId)?.name ?? memberId
  return (
    <div className={css.opsGroup} data-ops-budgets="true" data-budgets-configured={budgets.configured ? 'true' : 'false'}>
      <div className={css.groupHead}><h4 className={css.groupTitle}>{t('ops.budget.heading')}</h4><span className={css.mutedPill}>{t(budgets.configured ? 'ops.budget.configured' : 'ops.budget.notConfigured')}</span></div>
      <p className={css.hint}>{t('ops.budget.summaryLabel', { ok: String(budgets.summary.ok), warning: String(budgets.summary.warning), exhausted: String(budgets.summary.exhausted), terminal: String(budgets.summary.terminal) })}</p>
      {budgets.members.length === 0 ? <p className={css.empty} data-budget-empty="team">{t('ops.budget.noRecordsTeam')}</p> : (
        <div className={css.budgetGrid}>{budgets.members.map(record => { const proposal = budgets.proposals.find(item => item.memberId === record.memberId); return <MemberBudgetCard key={record.memberId} record={record} name={nameFor(record.memberId)} t={t} proposal={proposal} stopAttempted={proposal !== undefined && budgets.enforcement.executedActionIds.includes(proposal.id)} /> })}</div>
      )}
      <div className={css.enforcement} data-budget-enforcement="true">
        <h5 className={css.subTitle}>{t('ops.budget.enforcementHeading')}</h5>
        <p className={css.hint}>{t('ops.budget.enforcementSummary', { interval: formatOperationsDuration(budgets.enforcement.intervalMs), count: String(budgets.enforcement.executedActionIds.length) })}</p>
        <p className={css.hint}>{budgets.enforcement.lastTickAtMs === null ? t('ops.budget.noTick') : t('ops.budget.lastTick', { time: formatOperationsTime(budgets.enforcement.lastTickAtMs) })}</p>
        {budgets.enforcement.lastTickError !== null && <p className={css.warnText} role="status" data-budget-last-tick-error="true">{t('ops.budget.lastTickError', { message: budgets.enforcement.lastTickError })}</p>}
        {budgets.enforcement.actionErrors.length > 0 && <p className={css.warnText} role="status" data-budget-action-errors={String(budgets.enforcement.actionErrors.length)}>{t('ops.budget.actionErrors', { count: String(budgets.enforcement.actionErrors.length), message: budgets.enforcement.actionErrors[budgets.enforcement.actionErrors.length - 1]?.message ?? '' })}</p>}
      </div>
    </div>
  )
}


function worktreeTitle(entry: WorktreeEntryView): string { return entry.memberName || entry.record.name || entry.record.id }

/** Review and confirmation dialog. Opening it is read-only; only the explicit confirm button posts integrate. */
function IntegrationDialog({ entry, sessionId, teamId, controller, onClose, onRefresh, t }: {
  readonly entry: WorktreeEntryView; readonly sessionId: string; readonly teamId: string; readonly controller: RuntimeOperationsController
  readonly onClose: () => void; readonly onRefresh?: () => void; readonly t: AgentTeamsTranslate
}) {
  const record = entry.record
  const name = worktreeTitle(entry)
  const [target, setTarget] = useState('')
  const [targetTouched, setTargetTouched] = useState(false)
  const [plan, setPlan] = useState<IntegrationPlanView | null>(null)
  const [receipt, setReceipt] = useState<IntegrationResultView | null>(null)
  const [error, setError] = useState<{ readonly error: OperationsRequestError; readonly phase: 'plan' | 'integrate'; readonly ambiguous: boolean } | null>(null)
  const [pending, setPending] = useState<'plan' | 'integrate' | null>(null)
  const pendingRef = useRef(false)
  const planRef = useRef<HTMLDivElement | null>(null)
  const receiptRef = useRef<HTMLDivElement | null>(null)
  const errorRef = useRef<HTMLDivElement | null>(null)
  const targetId = useId()
  const targetHintId = useId()
  const targetErrorId = useId()
  useEffect(() => {
    if (receipt !== null) receiptRef.current?.focus()
    else if (error !== null) errorRef.current?.focus()
    else if (plan !== null) planRef.current?.focus()
  }, [plan, receipt, error])
  const targetProblem = targetTouched ? validateIntegrationTarget(target) : null
  const targetError = targetProblem === null ? null : t(targetProblem === 'targetRequired' ? 'ops.integrate.targetRequired' : targetProblem === 'targetTooLong' ? 'ops.integrate.targetTooLong' : 'ops.integrate.targetControlCharacters', { max: String(INTEGRATION_TARGET_MAX_LENGTH) })
  const describeIds = targetError === null ? targetHintId : `${targetHintId} ${targetErrorId}`
  const requestClose = (): void => { if (pendingRef.current) return; onClose() }
  const refreshAfterSettle = (): void => { controller.refreshOperations(); onRefresh?.() }
  const planIntegration = async (): Promise<void> => {
    if (pendingRef.current || receipt !== null) return
    setTargetTouched(true)
    if (validateIntegrationTarget(target) !== null) return
    pendingRef.current = true
    setPending('plan'); setError(null); setReceipt(null); setPlan(null)
    try {
      const next = await postPlanIntegration({ sessionId, teamId, worktreeId: record.id, target: target.trim() })
      setPlan(next)
    } catch (raw) {
      const failure = asOperationsError(raw)
      setPlan(null)
      setError({ error: failure, phase: 'plan', ambiguous: operationsErrorIsAmbiguous(failure.code, failure.status) })
    } finally {
      pendingRef.current = false
      setPending(null)
      controller.refreshOperations()
    }
  }
  const confirmIntegration = async (): Promise<void> => {
    if (pendingRef.current || plan === null || receipt !== null || !plan.applicable || plan.status === 'up_to_date') return
    pendingRef.current = true
    setPending('integrate'); setError(null)
    const pinned = plan
    try {
      const result = await postIntegrateWorktree({ sessionId, teamId, worktreeId: record.id, target: pinned.targetBranch, expectedTargetCommit: pinned.targetCommit, expected: pinned })
      setPlan(null); setReceipt(result)
    } catch (raw) {
      const failure = asOperationsError(raw)
      setPlan(null)
      setError({ error: failure, phase: 'integrate', ambiguous: operationsErrorIsAmbiguous(failure.code, failure.status) })
    } finally {
      pendingRef.current = false
      setPending(null)
      refreshAfterSettle()
    }
  }
  const showConfirm = plan !== null && plan.applicable && plan.status !== 'up_to_date' && receipt === null && error === null
  const canConfirm = showConfirm && pending === null
  const dialogState = pending === 'plan' ? 'planning' : pending === 'integrate' ? 'integrating' : receipt !== null ? (receipt.applied ? 'applied' : 'noop') : error !== null ? 'error' : plan !== null ? plan.status : 'idle'
  const applied = receipt?.applied === true
  const appliedStrategy = receipt !== null && receipt.strategy !== undefined ? t(strategyKey(receipt.strategy)) : ''
  const noopText = receipt === null ? '' : receipt.reason === 'conflict' || receipt.status === 'conflict' ? t('ops.integrate.noopConflict') : receipt.status === 'up_to_date' ? t('ops.integrate.noopUpToDate') : t('ops.integrate.noopBlocked')
  const footer = (
    <div className={css.dialogActions}>
      {receipt === null && <button type="button" className={css.btn} data-integration-cancel="true" disabled={pending !== null} onClick={requestClose}>{t('ops.integrate.cancel')}</button>}
      {showConfirm && <button type="button" className={`${css.btn} ${css.btnPrimary}`} data-integration-confirm="true" disabled={!canConfirm} onClick={() => { void confirmIntegration() }}>{pending === 'integrate' ? t('ops.integrate.confirming') : t('ops.integrate.confirm')}</button>}
      {receipt !== null && <button type="button" className={`${css.btn} ${css.btnPrimary}`} data-integration-close="true" onClick={requestClose}>{t('ops.integrate.close')}</button>}
    </div>
  )
  return (
    <Modal open={true} onClose={requestClose} title={t('ops.integrate.title', { name })} closeLabel={t('ops.integrate.close')} description={t('ops.integrate.scope')} footer={footer}>
      <div className={css.integrateDialog} data-integration-dialog="true" data-integration-state={dialogState} data-integration-worktree={record.id}>
        {entry.status !== null && !entry.status.clean && <p className={css.warningBox} data-integration-dirty-warning="true"><IconWarningOutline16 />{t('ops.integrate.dirtyWarning')}</p>}
        <form className={css.targetForm} noValidate onSubmit={(event) => { event.preventDefault(); void planIntegration() }}>
          <label className={css.fieldLabel} htmlFor={targetId}>{t('ops.integrate.targetLabel')}</label>
          <div className={css.targetRow}>
            <input id={targetId} className={css.input} type="text" autoComplete="off" spellCheck={false} data-integration-target="true" value={target} disabled={pending !== null || receipt !== null}
              placeholder={t('ops.integrate.targetPlaceholder')} aria-invalid={targetError !== null} aria-describedby={describeIds}
              onChange={(event) => { setTarget(event.target.value); setTargetTouched(true); setPlan(null); setError(null) }} />
            <button type="submit" className={css.btn} data-integration-plan-submit="true" disabled={pending !== null || receipt !== null}>{pending === 'plan' ? t('ops.integrate.planningButton') : t('ops.integrate.planButton')}</button>
          </div>
          <p id={targetHintId} className={css.hint}>{t('ops.integrate.targetHint')}</p>
          {targetError !== null && <p id={targetErrorId} className={css.fieldError} role="alert" data-integration-target-error="true">{targetError}</p>}
        </form>
        {pending !== null && <p className={css.waiting} role="status" data-integration-pending={pending}><span className={css.spinner} aria-hidden />{pending === 'plan' ? t('ops.integrate.checking') : t('ops.integrate.running')}</p>}
        {error !== null && (
          <div ref={errorRef} tabIndex={-1} className={css.errorBox} role="alert" data-integration-error={error.error.code} data-integration-error-phase={error.phase}>
            <IconWarningOutline16 />
            <p>{formatOperationsError(t, error.error)}{error.phase === 'integrate' && error.ambiguous ? ' ' + t('ops.integrate.ambiguousSuffix') : ''}</p>
          </div>
        )}
        {error !== null && error.phase === 'integrate' && !error.ambiguous && <p className={css.hint} data-integration-recheck-hint="true">{t('ops.integrate.recheckHint')}</p>}
        {receipt !== null && (
          <div ref={receiptRef} tabIndex={-1} className={applied ? css.receiptApplied : css.receiptNoop} role="status" data-integration-receipt={applied ? 'applied' : 'not-applied'} data-receipt-status={receipt.status}>
            <h4 className={css.receiptTitle}>{applied ? t('ops.integrate.successTitle') : t('ops.integrate.noopTitle')}</h4>
            {applied && <p data-receipt-message="applied">{t('ops.integrate.successBody', { target: receipt.targetBranch, from: receipt.previousTargetCommit, to: receipt.newTargetCommit ?? '', strategy: appliedStrategy })}</p>}
            {!applied && <p data-receipt-message="noop">{noopText}</p>}
            <p className={css.hint}>{t('ops.integrate.receiptNote')}</p>
          </div>
        )}
        {plan !== null && receipt === null && (
          <div ref={planRef} tabIndex={-1} className={css.planCard} role="region" aria-label={t('ops.integrate.planRegion')} data-integration-plan="true" data-plan-status={plan.status} data-plan-applicable={plan.applicable ? 'true' : 'false'}>
            <div className={css.planHead}><h4 className={css.cardTitle}>{t('ops.integrate.planRegion')}</h4><span className={css.statePill} data-plan-status-pill={plan.status}>{t(planStatusKey(plan.status))}</span></div>
            <p className={css.hint} data-plan-readonly="true">{t('ops.integrate.planReadOnly')}</p>
            <dl className={css.planGrid}>
              <div><dt>{t('ops.integrate.sourceBranch')}</dt><dd><code>{plan.sourceBranch}</code></dd></div>
              <div><dt>{t('ops.integrate.targetBranch')}</dt><dd><code>{plan.targetBranch}</code></dd></div>
            </dl>
            <p className={css.commitLine}>{t('ops.integrate.sourceLine', { branch: plan.sourceBranch, commit: plan.sourceCommit })}</p>
            <p className={css.commitLine}>{t('ops.integrate.targetLine', { branch: plan.targetBranch, commit: plan.targetCommit })}</p>
            <p className={plan.status === 'conflict' || plan.reason === 'conflict' || plan.reason === 'target_checked_out' ? css.warningBox : css.planNote} data-plan-note={plan.status}>
              {plan.status === 'up_to_date' ? t('ops.integrate.upToDateNote') : plan.reason === 'target_checked_out' ? t('ops.integrate.targetCheckedOut') : plan.reason === 'conflict' || plan.status === 'conflict' ? t('ops.integrate.conflictNote') : plan.status === 'fast_forward' ? t('ops.integrate.fastForwardNote') : t('ops.integrate.mergeNote')}
            </p>
            {plan.conflicts.length > 0 && (
              <div className={css.conflictBlock}><h5 className={css.subTitle}>{t('ops.integrate.conflictFiles', { count: String(plan.conflicts.length) })}</h5><ul className={css.conflictList} data-integration-conflicts="true">{plan.conflicts.map((path, index) => <li key={`${index}-${path}`}><code>{path}</code></li>)}</ul></div>
            )}
            {showConfirm && <p className={css.confirmNote} data-integration-confirm-hint="true">{t('ops.integrate.confirmHint', { target: plan.targetBranch })}</p>}
            {!showConfirm && plan.status !== 'up_to_date' && <p className={css.hint} data-integration-blocked-hint="true">{t('ops.integrate.blockedHint')}</p>}
          </div>
        )}
        {plan === null && receipt === null && error === null && pending === null && <p className={css.hint} data-integration-awaiting-plan="true">{t('ops.integrate.awaitingPlan')}</p>}
      </div>
    </Modal>
  )
}

/** One provisioned worktree record; never offers checkout cleanup or arbitrary Git commands. */
export function WorktreeCard({ entry, sessionId, teamId, controller, onRefresh, t }: {
  readonly entry: WorktreeEntryView; readonly sessionId: string; readonly teamId: string; readonly controller: RuntimeOperationsController; readonly onRefresh?: () => void; readonly t: AgentTeamsTranslate
}) {
  const record = entry.record
  const status = entry.status
  const [showAll, setShowAll] = useState(false)
  const [dialogOpen, setDialogOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const headingId = useId()
  const title = worktreeTitle(entry)
  const head = record.headCommit ?? status?.headCommit ?? null
  const changes = status === null ? [] : status.changes.length > 0 ? status.changes : status.changedFiles.map(path => ({ path, staged: false, unstaged: false, untracked: false, conflicted: false }))
  const visibleChanges = showAll ? changes : changes.slice(0, 8)
  const canReview = record.state === 'ready' && status !== null
  const closeDialog = (): void => { setDialogOpen(false); window.requestAnimationFrame(() => { triggerRef.current?.focus() }) }
  return (
    <article className={css.worktreeCard} aria-labelledby={headingId} data-worktree-card={record.id} data-worktree-state={record.state} data-worktree-clean={status === null ? undefined : status.clean ? 'true' : 'false'}>
      <header className={css.cardHeader}>
        <div className={css.worktreeIdentity}><span className={css.worktreeIcon} aria-hidden><IconBranchOutline16 /></span><div><h4 id={headingId} className={css.cardTitle}>{title}</h4>{record.taskId !== null && record.taskId !== '' && <span className={css.taskLabel}>{record.taskId}</span>}</div></div>
        <span className={css.pillRow}>
          <span className={css.statePill} data-worktree-state-pill={record.state}>{t(worktreeRecordStateKey(record.state))}</span>
          {status !== null && <span className={css.cleanPill} data-worktree-clean-pill={status.clean ? 'clean' : 'dirty'}>{t(status.clean ? 'ops.worktrees.clean' : 'ops.worktrees.dirty')}</span>}
        </span>
      </header>
      <dl className={css.worktreeMeta}>
        <div><dt>{t('ops.worktrees.branch')}</dt><dd><code data-worktree-branch="true">{record.branch}</code></dd></div>
        <div><dt>{t('ops.worktrees.base')}</dt><dd><code>{record.baseCommit}</code></dd></div>
        <div><dt>{t('ops.worktrees.head')}</dt><dd>{head === null ? <span data-worktree-head="pending">{t('ops.worktrees.headPending')}</span> : <code data-worktree-head="recorded">{head}</code>}</dd></div>
      </dl>
      {status !== null && (
        <>
          <p className={css.hint} data-worktree-ahead={String(status.aheadOfBase)}>{t(status.aheadOfBase === 1 ? 'ops.worktrees.ahead.one' : 'ops.worktrees.ahead.other', { count: String(status.aheadOfBase) })}</p>
          {!status.clean && (
            <>
              <p className={css.warnText} data-worktree-dirty-hint="true"><IconWarningOutline16 />{t('ops.worktrees.dirtyHint')}</p>
              <ul className={css.countList} aria-label={t('ops.worktrees.dirty')}>
                {status.stagedCount > 0 && <li data-count="staged">{t('ops.worktrees.staged')}: {status.stagedCount}</li>}
                {status.unstagedCount > 0 && <li data-count="unstaged">{t('ops.worktrees.unstaged')}: {status.unstagedCount}</li>}
                {status.untrackedCount > 0 && <li data-count="untracked">{t('ops.worktrees.untracked')}: {status.untrackedCount}</li>}
                {status.conflicted.length > 0 && <li data-count="conflicted">{t('ops.worktrees.conflicted')}: {status.conflicted.length}</li>}
              </ul>
            </>
          )}
          <div className={css.changesBlock} data-worktree-changes="true">
            <h5 className={css.subTitle}>{t('ops.worktrees.changesHeading', { count: String(status.changedFiles.length) })}</h5>
            {changes.length === 0 ? <p className={css.hint}>{t('ops.worktrees.noChanges')}</p> : (
              <ul className={css.changeList}>
                {visibleChanges.map((change, index) => (
                  <li key={`${index}-${change.path}`} data-worktree-change={String(index)} data-change-flags={[change.staged ? 'staged' : '', change.unstaged ? 'unstaged' : '', change.untracked ? 'untracked' : '', change.conflicted ? 'conflicted' : ''].filter(Boolean).join(' ')}>
                    <code>{change.path}</code>
                    <span className={css.changeFlags}>
                      {change.staged && <span className={css.flag}>{t('ops.worktrees.staged')}</span>}
                      {change.unstaged && <span className={css.flag}>{t('ops.worktrees.unstaged')}</span>}
                      {change.untracked && <span className={css.flag}>{t('ops.worktrees.untracked')}</span>}
                      {change.conflicted && <span className={css.flagDanger}>{t('ops.worktrees.conflicted')}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {changes.length > 8 && <button type="button" className={css.linkBtn} aria-expanded={showAll} data-worktree-toggle-changes="true" onClick={() => { setShowAll(value => !value) }}>{showAll ? t('ops.worktrees.showLess') : t('ops.worktrees.showAll', { count: String(changes.length) })}</button>}
            <p className={css.diffNote} data-worktree-diff-unavailable="true">{t('ops.worktrees.diffUnavailable')}</p>
          </div>
        </>
      )}
      {record.state === 'ready' && status === null && (
        entry.statusErrorCode !== null
          ? <p className={css.warnText} role="status" data-worktree-status-error={entry.statusErrorCode}><IconWarningOutline16 />{t('ops.worktrees.statusUnavailable', { error: formatOperationsError(t, { code: entry.statusErrorCode }) })}</p>
          : <p className={css.hint} data-worktree-status-pending="true">{t('ops.worktrees.statusPending')} {t('ops.worktrees.waitingStatus')}</p>
      )}
      {record.lastError !== null && <p className={css.warnText} role="status" data-worktree-last-error="true"><IconWarningOutline16 />{t('ops.worktrees.lastError', { message: record.lastError })}</p>}
      {record.integrations.length > 0 && (
        <div className={css.historyBlock} data-worktree-history={String(record.integrations.length)}>
          <h5 className={css.subTitle}>{t('ops.worktrees.historyHeading', { count: String(record.integrations.length) })}</h5>
          <ul className={css.historyList}>{record.integrations.map((integration, index) => (
            <li key={`${integration.at}-${index}`}>
              <span>{t('ops.worktrees.historyEntry', { time: formatOperationsTime(integration.at), branch: integration.targetBranch, strategy: t(strategyKey(integration.strategy)) })}</span>{' '}
              <span className={css.commitLine}>{t('ops.worktrees.historyNewHead', { commit: integration.newTargetCommit })}</span>
            </li>
          ))}</ul>
        </div>
      )}
      {record.state === 'ready' && (
        <div className={css.cardActions}>
          <button ref={triggerRef} type="button" className={`${css.btn} ${css.btnPrimary}`} data-worktree-integrate-open={record.id} disabled={!canReview} onClick={() => { setDialogOpen(true) }}>{t('ops.worktrees.integrateButton')}</button>
          {!canReview && <p className={css.hint} data-worktree-waiting-status="true">{t('ops.worktrees.waitingStatus')}</p>}
        </div>
      )}
      {dialogOpen && <IntegrationDialog entry={entry} sessionId={sessionId} teamId={teamId} controller={controller} onClose={closeDialog} onRefresh={onRefresh} t={t} />}
    </article>
  )
}


function AuditList({ events, t }: { readonly events: readonly AuditEventView[]; readonly t: AgentTeamsTranslate }) {
  return (
    <ol className={css.auditList} data-audit-list="true">
      {events.map((event, index) => (
        <li key={`${event.ts}-${index}`} className={css.auditEvent} data-audit-event={event.type} data-audit-risk={event.risk ?? 'none'} data-audit-approval-required={event.approvalRequired === null ? 'unknown' : String(event.approvalRequired)}>
          <div className={css.auditHead}><span className={css.auditType}>{t(auditTypeKey(event.type))}</span>{event.risk !== null && <span className={css.riskPill}>{t(auditRiskKey(event.risk))}</span>}{event.mode !== null && <span className={css.modeTag}>{t(event.mode === 'hardened' ? 'ops.security.mode.hardened' : 'ops.security.mode.standard')}</span>}<time className={css.auditTime} dateTime={event.ts}>{formatOperationsTime(event.ts)}</time></div>
          <dl className={css.auditFields}>
            <div><dt>{t('ops.audit.fieldEvent')}</dt><dd>{t(auditTypeKey(event.type))}</dd></div>
            <div><dt>{t('ops.audit.fieldTool')}</dt><dd>{event.tool === '' ? t('ops.audit.unspecifiedTool') : event.tool}</dd></div>
            <div><dt>{t('ops.audit.fieldMember')}</dt><dd>{event.memberName === '' ? t('ops.audit.unspecifiedMember') : event.memberName}</dd></div>
            {event.risk !== null && <div><dt>{t('ops.audit.fieldRisk')}</dt><dd>{t(auditRiskKey(event.risk))}</dd></div>}
          </dl>
          {event.approvalRequired === true && <p className={css.auditDetail} data-audit-approval-required-text="true">{t('ops.audit.approvalRequired')}</p>}
          {event.code !== '' && <p className={css.auditDetail} data-audit-code="true">{t('ops.audit.code', { code: event.code })}</p>}
          {event.reason !== '' && <p className={css.auditDetail} data-audit-reason="true">{t('ops.audit.reason', { reason: event.reason })}</p>}
        </li>
      ))}
    </ol>
  )
}
function MemberAuditCard({ events, name, truncated = false, t }: { readonly events: readonly AuditEventView[]; readonly name: string; readonly truncated?: boolean; readonly t: AgentTeamsTranslate }) {
  return <div className={css.memberAudit} data-member-audit={name}><h5 className={css.subTitle}>{t('ops.audit.memberHeading', { name })}</h5><p className={css.hint} data-audit-member-metadata="true">{t('ops.audit.metadataOnly')}</p>{truncated && <p className={css.warnText} data-audit-member-truncated="true"><IconWarningOutline16 />{t('ops.audit.truncated')}</p>}{events.length === 0 ? <p className={css.empty} data-audit-member-empty="true">{t('ops.audit.memberEmpty')}</p> : <AuditList events={events} t={t} />}</div>
}
/** Reports only host-provided mode and sandbox capabilities; missing/partial capabilities are called out, never assumed. */
function SecuritySection({ resource, onRetry, t }: { readonly resource: PolledResource<SecuritySnapshotView>; readonly onRetry: () => void; readonly t: AgentTeamsTranslate }) {
  const data = resource.data
  const sandbox = data?.sandbox
  const warning = sandbox === undefined ? 'none' : sandboxWarningKind(sandbox)
  return (
    <div className={css.opsGroup} data-ops-security="true" data-security-mode={data?.mode} data-security-hardened={data === null ? undefined : data.hardened ? 'true' : 'false'}>
      <div className={css.groupHead}><h4 className={css.groupTitle}><IconShieldCheckOutline16 /> {t('ops.security.heading')}</h4>{data !== null && <span className={css.statePill} data-security-mode-pill={data.mode}>{t(data.hardened ? 'ops.security.mode.hardened' : 'ops.security.mode.standard')}</span>}</div>
      <p className={css.hint}>{t('ops.security.subheading')}</p>
      {data === null && resource.loading && <LoadingLine t={t} />}
      {data === null && resource.error !== null && <ErrorBox error={resource.error} t={t} onRetry={onRetry} retryKey="security" message={t('ops.security.loadError', { error: formatOperationsError(t, resource.error) })} />}
      {data !== null && resource.error !== null && <StaleNotice error={resource.error} t={t} text={t('ops.security.refreshError', { error: formatOperationsError(t, resource.error) })} />}
      {data !== null && sandbox !== undefined && (
        <>
          <div className={css.securityBlock} data-security-mode-block="true"><h5 className={css.subTitle}>{t('ops.security.modeHeading')}</h5><p className={css.securityNote}>{t(data.hardened ? 'ops.security.hardenedNote' : 'ops.security.standardNote')}</p></div>
          <div className={css.securityBlock} data-sandbox-status={sandbox.status} data-sandbox-warning={warning}>
            <h5 className={css.subTitle}>{t('ops.security.sandboxHeading')}</h5>
            <div className={css.pillRow}><span className={css.statePill} data-sandbox-status-pill={sandbox.status}>{t(('ops.security.status.' + sandbox.status) as AgentTeamsLocaleKey)}</span></div>
            {warning !== 'none' && <p className={warning === 'danger' ? css.alertText : css.warningBox} role="status" data-security-warning={warning}><IconWarningOutline16 />{t(('ops.security.warn.' + warning) as AgentTeamsLocaleKey)}</p>}
            <dl className={css.securityMeta}>
              {sandbox.enforcement !== null && <div><dt>{t('ops.security.enforcementLabel', { value: t(('ops.security.enforcement.' + sandbox.enforcement) as AgentTeamsLocaleKey) })}</dt></div>}
              {sandbox.runner !== '' && <div data-security-runner="reported"><dt>{t('ops.security.runner', { runner: sandbox.runner })}</dt></div>}
              <div><dt>{t('ops.security.configuredMode', { mode: t(sandboxModeKey(sandbox.configuredMemberMode)) })}</dt></div>
            </dl>
            <p className={css.hint} data-security-configured-note="true">{t('ops.security.configuredNote')}</p>
            <p className={css.capHeading}>{t('ops.security.capabilities')}</p>
            <ul className={css.capList}>
              <li data-security-cap="sandboxService" data-cap-value={sandbox.sandboxServiceMounted ? 'yes' : 'no'}><span>{t('ops.security.cap.sandboxService')}</span><strong>{t(sandbox.sandboxServiceMounted ? 'ops.security.yes' : 'ops.security.no')}</strong></li>
              <li data-security-cap="sandboxPolicy" data-cap-value={sandbox.sandboxPolicyServiceMounted ? 'yes' : 'no'}><span>{t('ops.security.cap.sandboxPolicy')}</span><strong>{t(sandbox.sandboxPolicyServiceMounted ? 'ops.security.yes' : 'ops.security.no')}</strong></li>
              <li data-security-cap="filesystem" data-cap-value={sandbox.filesystemConfinementAvailable ? 'yes' : 'no'}><span>{t('ops.security.cap.filesystem')}</span><strong>{t(sandbox.filesystemConfinementAvailable ? 'ops.security.yes' : 'ops.security.no')}</strong></li>
              <li data-security-cap="shell" data-cap-value={sandbox.shellConfinementAvailable ? 'yes' : 'no'}><span>{t('ops.security.cap.shell')}</span><strong>{t(sandbox.shellConfinementAvailable ? 'ops.security.yes' : 'ops.security.no')}</strong></li>
            </ul>
            <div className={css.hostNotes} data-security-host-notes="true"><p className={css.capHeading}>{t('ops.security.hostReported')}</p><p>{t('ops.security.guarantees', { text: sandbox.guarantees })}</p><p>{t('ops.security.note', { text: sandbox.note })}</p></div>
          </div>
          <div className={css.securityBlock} data-security-limitations="true"><h5 className={css.subTitle}>{t('ops.security.limitationsHeading')}</h5>{data.limitations.length === 0 ? <p className={css.hint}>{t('ops.security.limitationsEmpty')}</p> : <ul className={css.bulletList}>{data.limitations.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul>}</div>
          <div className={css.auditBlock} data-security-audit="true">
            <h5 className={css.subTitle}>{t('ops.audit.heading')}</h5>
            <p className={css.hint} data-audit-team-only="true">{t('ops.audit.teamOnly')}</p>
            <p className={css.hint}>{t('ops.audit.retention', { policy: data.audit.retention })}</p>
            <p className={css.hint} data-audit-counts={String(data.audit.events.length)}>{t('ops.audit.counts', { shown: String(data.audit.events.length), stored: String(data.audit.stored) })}</p>
            {data.audit.truncated && <p className={css.warnText} data-audit-truncated="true"><IconWarningOutline16 />{t('ops.audit.truncated')}</p>}
            <p className={css.diffNote} data-audit-metadata-only="true">{t('ops.audit.metadataOnly')}</p>
            <div className={css.approvalNote} data-audit-approval-limit="true"><p className={css.capHeading}>{t('ops.audit.approvalsHeading')}</p><p>{t('ops.audit.approvalLimit')}</p></div>
            {data.audit.events.length === 0 ? <p className={css.empty} data-audit-empty="true">{t('ops.audit.empty')}</p> : <AuditList events={data.audit.events} t={t} />}
          </div>
        </>
      )}
    </div>
  )
}


function WorktreesSection({ snapshot, team, controller, onRefresh, t }: { readonly snapshot: OperationsSnapshot; readonly team: ActivityTeam; readonly controller: RuntimeOperationsController; readonly onRefresh?: () => void; readonly t: AgentTeamsTranslate }) {
  const worktrees = snapshot.worktrees
  const selectionText = worktrees.selection === 'all' ? t('ops.worktrees.selectionAll') : worktrees.selection === 'explicit' && worktrees.selectedMembers.length > 0 ? t('ops.worktrees.selectionExplicit', { names: worktrees.selectedMembers.join(', ') }) : t('ops.worktrees.selectionNone')
  return (
    <div className={css.opsGroup} data-ops-worktrees="true" data-worktrees-enabled={worktrees.enabled ? 'true' : 'false'} data-worktrees-repo={worktrees.enabledInRepository ? 'true' : 'false'} data-worktrees-selection={worktrees.selection}>
      <div className={css.groupHead}><h4 className={css.groupTitle}><IconBranchOutline16 /> {t('ops.worktrees.heading')}</h4><span className={css.statePill}>{t(worktrees.enabled && worktrees.enabledInRepository ? 'ops.worktrees.selectionEnabled' : 'ops.worktrees.disabledTitle')}</span></div>
      {!worktrees.enabled && <div className={css.infoBox} data-worktrees-disabled="true"><strong>{t('ops.worktrees.disabledTitle')}</strong><p>{t('ops.worktrees.disabledBody')}</p></div>}
      {worktrees.enabled && !worktrees.enabledInRepository && <div className={css.warningBox} data-worktrees-not-in-repo="true"><IconWarningOutline16 /><div><strong>{t('ops.worktrees.notInRepo')}</strong><p>{t('ops.worktrees.scopeNote')}</p></div></div>}
      {worktrees.enabled && worktrees.enabledInRepository && (
        <>
          <p className={css.hint} data-worktrees-selection-note="true">{selectionText}</p>
          <p className={css.hint} data-worktrees-scope-note="true">{t('ops.worktrees.scopeNote')}</p>
          {worktrees.recovery !== null && <p className={css.hint} data-worktrees-recovery="true">{t('ops.worktrees.recovery', { time: formatOperationsTime(worktrees.recovery.checkedAt), entries: String(worktrees.recovery.entries), issues: String(worktrees.recovery.issues) })}</p>}
          {worktrees.entries.length === 0 ? <p className={css.empty} data-worktrees-empty="true">{t('ops.worktrees.entriesEmpty')}</p> : <div className={css.worktreeGrid}>{worktrees.entries.map(entry => <WorktreeCard key={entry.record.id} entry={entry} sessionId={team.captainSessionId} teamId={team.teamId} controller={controller} onRefresh={onRefresh} t={t} />)}</div>}
        </>
      )}
    </div>
  )
}
/** Team-level operations band, rendered only for live, editable teams. It never posts on render. */
export function TeamOperations({ team, controller, onRefresh, t }: { readonly team: ActivityTeam; readonly controller: RuntimeOperationsController; readonly onRefresh?: () => void; readonly t: AgentTeamsTranslate }) {
  const headingId = useId()
  if (!controller.active) return null
  const operations = controller.operations
  const busy = controller.operations.loading || controller.security.loading
  return (
    <section className={css.teamOps} aria-labelledby={headingId} data-team-operations="true" data-ops-scope={controller.scopeKey}>
      <header className={css.teamOpsHead}><div><h3 id={headingId} className={css.teamOpsTitle}>{t('ops.title')}</h3><p className={css.teamOpsSubtitle}>{t('ops.subtitle')}</p></div><button type="button" className={css.btn} data-ops-refresh="all" aria-busy={busy} disabled={busy} onClick={controller.refreshAll}>{busy ? t('ops.refreshing') : t('ops.refresh')}</button></header>
      {operations.data !== null && <p className={css.snapshotLine} data-ops-generated={String(operations.data.generatedAtMs)}>{t('ops.generated', { time: formatOperationsTime(operations.data.generatedAtMs) })}</p>}
      {operations.data === null && operations.loading && <LoadingLine t={t} />}
      {operations.data === null && operations.error !== null && <ErrorBox error={operations.error} t={t} onRetry={controller.refreshOperations} retryKey="operations" />}
      {operations.data !== null && operations.error !== null && <StaleNotice error={operations.error} t={t} />}
      {operations.data !== null && <><BudgetsSection snapshot={operations.data} team={team} t={t} /><WorktreesSection snapshot={operations.data} team={team} controller={controller} onRefresh={onRefresh} t={t} /></>}
      <SecuritySection resource={controller.security} onRetry={controller.refreshSecurity} t={t} />
    </section>
  )
}
/** Inspector counterpart: only the selected member's budget record, worktrees and redacted audit records. */
export function MemberOperations({ member, sessionId, teamId, controller, onRefresh, t }: { readonly member: ActivityMember; readonly sessionId: string; readonly teamId: string; readonly controller: RuntimeOperationsController; readonly onRefresh?: () => void; readonly t: AgentTeamsTranslate }) {
  const headingId = useId()
  if (!controller.active) return null
  const operations = controller.operations
  const security = controller.security
  const data = operations.data
  const record = data === null ? undefined : memberBudgetRecord(data.budgets, member.id)
  const proposal = record === undefined || data === null ? undefined : data.budgets.proposals.find(item => item.memberId === record.memberId)
  const stopAttempted = record !== undefined && data !== null && proposal !== undefined && data.budgets.enforcement.executedActionIds.includes(proposal.id)
  const worktrees = data?.worktrees
  let worktreeState: 'disabled' | 'unavailable' | 'not_selected' | 'pending' | 'entries' = 'entries'
  let entries: WorktreeEntryView[] = []
  if (worktrees !== undefined) {
    if (!worktrees.enabled) worktreeState = 'disabled'
    else if (!worktrees.enabledInRepository) worktreeState = 'unavailable'
    else {
      entries = worktreeEntriesForMember(worktrees, member.name)
      if (entries.length > 0) worktreeState = 'entries'
      else if (worktrees.selection === 'explicit' && !worktrees.selectedMembers.includes(member.name)) worktreeState = 'not_selected'
      else worktreeState = 'pending'
    }
  }
  const memberEvents = security.data === null ? [] : auditEventsForMember(security.data.audit.events, member.name)
  return (
    <section className={css.memberOps} aria-labelledby={headingId} data-member-operations={member.name} data-member-budget={operations.data === null ? undefined : operations.data.budgets.configured ? 'configured' : 'unconfigured'}>
      <h4 id={headingId} className={css.memberOpsTitle}>{t('ops.member.title', { name: member.name })}</h4>
      {operations.data === null && operations.loading && <LoadingLine t={t} />}
      {operations.data === null && operations.error !== null && <ErrorBox error={operations.error} t={t} onRetry={controller.refreshOperations} retryKey="member-operations" />}
      {data !== null && operations.error !== null && <StaleNotice error={operations.error} t={t} />}
      {data !== null && (
        <>
          <div className={css.memberOpsGroup} data-member-budgets="true"><h5 className={css.subTitle}>{t('ops.budget.heading')}</h5>{record === undefined ? <p className={css.empty} data-budget-empty="member">{t('ops.budget.noRecord')}</p> : <MemberBudgetCard record={record} name={member.name} proposal={proposal} stopAttempted={stopAttempted} t={t} />}</div>
          <div className={css.memberOpsGroup} data-member-worktrees={worktreeState}>
            <h5 className={css.subTitle}>{t('ops.worktrees.memberHeading')}</h5>
            {worktreeState === 'disabled' && <p className={css.infoBox} data-member-worktree-note="disabled">{t('ops.worktrees.memberDisabled')}</p>}
            {worktreeState === 'unavailable' && <p className={css.warningBox} data-member-worktree-note="unavailable"><IconWarningOutline16 />{t('ops.worktrees.notInRepo')}</p>}
            {worktreeState === 'not_selected' && <p className={css.infoBox} data-member-worktree-note="not_selected">{t('ops.worktrees.memberNotSelected')}</p>}
            {worktreeState === 'pending' && <p className={css.warningBox} data-member-worktree-note="pending"><IconWarningOutline16 />{t('ops.worktrees.memberPending')}</p>}
            {worktreeState === 'entries' && entries.map(entry => <WorktreeCard key={entry.record.id} entry={entry} sessionId={sessionId} teamId={teamId} controller={controller} onRefresh={onRefresh} t={t} />)}
          </div>
        </>
      )}
      <div className={css.memberOpsGroup} data-member-security="true">
        {security.data === null && security.loading && <p className={css.loading} role="status" data-ops-loading="true"><span className={css.spinner} aria-hidden />{t('ops.security.loading')}</p>}
        {security.data === null && security.error !== null && <ErrorBox error={security.error} t={t} onRetry={controller.refreshSecurity} retryKey="member-security" message={t('ops.security.loadError', { error: formatOperationsError(t, security.error) })} />}
        {security.data !== null && security.error !== null && <StaleNotice error={security.error} t={t} text={t('ops.security.refreshError', { error: formatOperationsError(t, security.error) })} />}
        {security.data !== null && <MemberAuditCard events={memberEvents} name={member.name} truncated={security.data.audit.truncated} t={t} />}
      </div>
    </section>
  )
}
