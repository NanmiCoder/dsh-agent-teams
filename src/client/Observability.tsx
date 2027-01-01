/** Observability panel: redacted trace timeline and rate-card cost/budget dashboard. Read-only; polling only while the team view is live. */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { FormEvent, ReactElement } from 'react'
import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts'
import { IconWarningOutline16 } from './icons.tsx'
import {
  EMPTY_TRACE_DRAFT, EMPTY_TRACE_FILTER, OBSERVABILITY_POLL_MS, TRACE_KINDS, TRACE_STATUSES, TRACE_TEXT_FIELDS,
  asObservabilityError, downloadTextFile, fetchBudgetReportExport, fetchObservabilityOverview, fetchObservabilityTraces,
  fetchTraceBundleExport, filterToDraft, formatCostEstimate, formatObservabilityError, formatUsdPair, hasActiveTraceFilters,
  parseTimeBound, healthStateKey, mergeTraceRecords, scopeKindKey, toLocalDateTimeInput, traceDetailLabelKey, traceFilterParams, traceKindKey, traceMetaLabelKey,
  traceStatusKey, toggleListValue, validateTraceDraft,
  type BudgetHealthState, type BudgetSummaryView, type ObservabilityBudgetView, type ObservabilityOverviewView, type ObservabilityRequestError,
  type ObservabilityScope, type ObservabilityStatusView, type TraceFilter, type TraceFilterDraft,
  type TraceFilterValidation, type TracePageResult, type TraceRecordView, type TraceTextField, type UsageAggregateView,
  type UsageBudgetActionView, type UsageCostEstimateView, type UsageReportView, type UsageScopeBudgetView,
} from './observability-view.ts'
import { budgetPercent, formatOperationsCount, formatOperationsDuration, formatOperationsTime } from './runtime-operations.ts'
import css from './Observability.module.css'

export interface ObservabilityPanelProps {
  readonly teamId: string
  readonly sessionId: string
  /** True only while the team view is live (not historic/read-only); drives all polling. */
  readonly active: boolean
  readonly memberOptions?: readonly string[]
  readonly taskOptions?: readonly string[]
  readonly t: AgentTeamsTranslate
  /** Poll cadence override (tests). */
  readonly pollMs?: number
  /** Fetch seam (tests / harness). Defaults to global fetch. */
  readonly fetchImpl?: typeof fetch
}

interface PollState<T> { readonly key: string; readonly data: T | null; readonly error: ObservabilityRequestError | null; readonly loading: boolean }
interface Polled<T> { readonly data: T | null; readonly error: ObservabilityRequestError | null; readonly loading: boolean; readonly refresh: () => void }

const IDLE_POLL: PollState<never> = { key: '', data: null, error: null, loading: false }

/** Single-flight, visibility-aware polling with stale-on-error retention; everything is torn down when the scope key changes or the view is inactive. */
function useObservabilityPoll<T>(scopeKey: string, active: boolean, pollMs: number, load: () => Promise<T>): Polled<T> {
  const [nonce, setNonce] = useState(0)
  const [state, setState] = useState<PollState<T>>(IDLE_POLL)
  const loadRef = useRef(load)
  loadRef.current = load
  const refresh = useCallback(() => { setNonce(value => value + 1) }, [])
  useEffect(() => {
    const key = active ? scopeKey : ''
    if (key === '') {
      setState(prev => prev.key === '' ? prev : IDLE_POLL)
      return
    }
    let cancelled = false
    let busy = false
    const run = async (): Promise<void> => {
      if (busy || cancelled) return
      busy = true
      setState(prev => ({ key, data: prev.key === key ? prev.data : null, error: prev.key === key ? prev.error : null, loading: true }))
      try {
        const data = await loadRef.current()
        if (cancelled) return
        setState({ key, data, error: null, loading: false })
      } catch (error) {
        if (cancelled) return
        const failure = asObservabilityError(error)
        setState(prev => ({ key, data: prev.key === key ? prev.data : null, error: failure, loading: false }))
      } finally {
        busy = false
      }
    }
    const onFocus = (): void => { if (!document.hidden) void run() }
    const onVisibility = (): void => { if (!document.hidden) void run() }
    void run()
    const timer = window.setInterval(() => { if (!document.hidden) void run() }, pollMs)
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [scopeKey, active, pollMs, nonce])
  const current = state.key === (active ? scopeKey : '') ? state : IDLE_POLL
  return { data: current.data, error: current.error, loading: current.loading, refresh }
}

interface TraceFeedState {
  readonly queryKey: string
  readonly records: readonly TraceRecordView[]
  readonly page: Pick<TracePageResult, 'generatedAtMs' | 'enabled' | 'hasMore' | 'nextCursor' | 'diagnostics'> | null
  readonly error: ObservabilityRequestError | null
  readonly loading: boolean
  readonly moreLoading: boolean
  readonly moreError: ObservabilityRequestError | null
}
const EMPTY_FEED: TraceFeedState = { queryKey: '', records: [], page: null, error: null, loading: false, moreLoading: false, moreError: null }

type FilterIssueState = Extract<TraceFilterValidation, { readonly ok: false }>

function filterFieldLabel(t: AgentTeamsTranslate, field: FilterIssueState['field']): string {
  switch (field) {
    case 'from': return t('obs.trace.filterFrom')
    case 'to': return t('obs.trace.filterTo')
    case 'memberId': return t('obs.trace.filterMember')
    case 'taskId': return t('obs.trace.filterTask')
    case 'attemptId': return t('obs.trace.filterAttempt')
    case 'requestId': return t('obs.trace.filterRequest')
    case 'spanId': return t('obs.trace.filterSpan')
    case 'parentSpanId': return t('obs.trace.filterParentSpan')
    default: return field
  }
}
function filterIssueText(t: AgentTeamsTranslate, state: FilterIssueState): string {
  switch (state.issue) {
    case 'fromInvalid': return t('obs.trace.issueFromInvalid')
    case 'toInvalid': return t('obs.trace.issueToInvalid')
    case 'rangeInverted': return t('obs.trace.issueRangeInverted')
    default: return t('obs.trace.issueTextTooLong', { field: filterFieldLabel(t, state.field) })
  }
}
function detailLabel(t: AgentTeamsTranslate, key: string): string {
  const localeKey = traceDetailLabelKey(key)
  return localeKey === null ? key : t(localeKey)
}
function metaLabel(t: AgentTeamsTranslate, key: string): string {
  const localeKey = traceMetaLabelKey(key)
  return localeKey === null ? key : t(localeKey)
}
function healthLabel(t: AgentTeamsTranslate, state: string): string {
  return state === 'ok' || state === 'warning' || state === 'exhausted' ? t(healthStateKey(state)) : state
}
function summaryText(t: AgentTeamsTranslate, summary: BudgetSummaryView): string {
  return t('obs.budget.summary', { ok: summary.ok, warning: summary.warning, exhausted: summary.exhausted })
}

function ObservabilityErrorBox({ t, error, onRetry, stale = false }: { readonly t: AgentTeamsTranslate; readonly error: ObservabilityRequestError; readonly onRetry: () => void; readonly stale?: boolean }): ReactElement {
  return (
    <div className={stale ? css.staleBox : css.errorBox} role={stale ? 'status' : 'alert'} data-obs-error={error.code} data-obs-stale={stale ? 'true' : undefined}>
      <IconWarningOutline16 />
      <div className={css.errorBody}>
        <p className={css.errorTitle}>{t(stale ? 'obs.stale' : 'obs.error.title')}</p>
        <p className={css.errorDetail}>{formatObservabilityError(t, error)} <span className={css.codeTag}>{t('obs.error.code', { code: error.code })}</span></p>
      </div>
      <button type='button' className={css.btn} onClick={onRetry}>{t('obs.retry')}</button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Budget dashboard
// ---------------------------------------------------------------------------

function formatAggregateCost(usage: UsageAggregateView): string {
  return formatCostEstimate(usage.cost) ?? '—'
}

function BudgetMeter({ percent, label }: { readonly percent: number; readonly label: string }): ReactElement {
  const clamped = Math.max(0, Math.min(100, percent))
  const level = clamped >= 100 ? 'exhausted' : clamped >= 80 ? 'warning' : 'ok'
  return (
    <div className={css.meter} role='meter' aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(clamped)}>
      <span className={css.meterFill} data-level={level} style={{ width: clamped.toFixed(1) + '%' }} />
    </div>
  )
}

function CostFlags({ cost, t }: { readonly cost: UsageCostEstimateView; readonly t: AgentTeamsTranslate }): ReactElement {
  return (
    <div className={css.chipRow}>
      <span className={css.chipNeutral}>{t('obs.budget.notBilled')}</span>
      {cost.complete
        ? <span className={css.chipGood}>{t('obs.budget.complete')}</span>
        : <span className={css.chipWarn}>{t('obs.budget.lowerBound')}</span>}
      {cost.unpricedTokens > 0 && <span className={css.chipBad}>{t('obs.budget.unpricedHint')}</span>}
    </div>
  )
}

function IncompleteReasons({ cost, t }: { readonly cost: UsageCostEstimateView; readonly t: AgentTeamsTranslate }): ReactElement | null {
  if (cost.incompleteReasons.length === 0) return null
  return (
    <div className={css.incomplete} data-obs-incomplete>
      <h5 className={css.subHead}>{t('obs.budget.incompleteTitle')}</h5>
      <ul className={css.reasonList}>
        {cost.incompleteReasons.map(reason => {
          const labelKey = ('obs.budget.incomplete.' + reason) as AgentTeamsLocaleKey
          const descKey = ('obs.budget.incomplete.' + reason + '.desc') as AgentTeamsLocaleKey
          return <li key={reason} data-incomplete-reason={reason}><strong>{t(labelKey)}</strong> {t(descKey)}</li>
        })}
      </ul>
    </div>
  )
}

function ScopeBudgetCard({ scope, t }: { readonly scope: UsageScopeBudgetView; readonly t: AgentTeamsTranslate }): ReactElement {
  const scopeName = t(scopeKindKey(scope.scope))
  const tokenPercent = budgetPercent(scope.usage.totalTokens, scope.budget.maxTokens)
  const costUsed = scope.usage.cost.valueUsd
  const costPercent = costUsed === null ? null : budgetPercent(costUsed, scope.budget.maxCostUsd)
  const costUsedText = formatCostEstimate(scope.usage.cost) ?? t('obs.budget.costUnavailable')
  const costLimitText = formatUsdPair(scope.budget.maxCostUsd, scope.budget.maxCostUsdExact)
  const triggers = scope.state === 'exhausted' ? scope.exhaustedReasons : scope.state === 'warning' ? scope.warningReasons : []
  const allReasons = triggers.length > 0 ? triggers : scope.reasons
  return (
    <li className={css.scopeCard} data-obs-scope-card={scope.scope} data-obs-scope-state={scope.state}>
      <div className={css.scopeHead}>
        <div className={css.scopeTitleWrap}>
          <span className={css.scopeKind}>{scopeName}</span>
          <code className={css.scopeId}>{scope.scopeId}</code>
        </div>
        <span className={css.healthPill} data-state={scope.state}>{t(healthStateKey(scope.state))}</span>
      </div>
      <p className={css.scopeMeta}>{t('obs.budget.rule', { ruleId: scope.ruleId })} · {t('obs.budget.warningAt', { percent: Math.round(scope.budget.warningRatio * 100) })}</p>
      <div className={css.meterRow}>
        <div className={css.meterHead}>
          <span>{scope.budget.maxTokens === null ? t('obs.budget.scopeTokensNoLimit', { used: formatOperationsCount(scope.usage.totalTokens) }) : t('obs.budget.scopeTokens', { used: formatOperationsCount(scope.usage.totalTokens), limit: formatOperationsCount(scope.budget.maxTokens) })}</span>
          {tokenPercent !== null && <span className={css.meterPercent}>{Math.round(tokenPercent)}%</span>}
        </div>
        {tokenPercent !== null && <BudgetMeter percent={tokenPercent} label={t('obs.budget.meterTokens', { scope: scopeName, scopeId: scope.scopeId, percent: Math.round(tokenPercent) })} />}
      </div>
      <div className={css.meterRow}>
        <div className={css.meterHead}>
          <span>{costLimitText === null ? t('obs.budget.scopeCostNoLimit', { used: costUsedText }) : t('obs.budget.scopeCost', { used: costUsedText, limit: costLimitText })}</span>
          {costPercent !== null && <span className={css.meterPercent}>{Math.round(costPercent)}%</span>}
        </div>
        {costPercent !== null && <BudgetMeter percent={costPercent} label={t('obs.budget.meterCost', { scope: scopeName, scopeId: scope.scopeId, percent: Math.round(costPercent) })} />}
      </div>
      {allReasons.length > 0 && <p className={css.reasons}>{t('obs.budget.scopeTriggers', { reasons: allReasons.map(reason => t(reason === 'cost' ? 'obs.budget.reason.cost' : 'obs.budget.reason.token')).join(' · ') })}</p>}
      {scope.budget.maxCostUsd !== null && scope.usage.cost.valueUsd === null && <p className={css.hint}>{t('obs.budget.costUnavailable')}</p>}
    </li>
  )
}

function ActionsList({ actions, t }: { readonly actions: readonly UsageBudgetActionView[]; readonly t: AgentTeamsTranslate }): ReactElement {
  if (actions.length === 0) return <p className={css.hint} data-obs-actions-empty>{t('obs.budget.actionsEmpty')}</p>
  return (
    <ul className={css.cardList} data-obs-actions>
      {actions.map(action => (
        <li key={action.id} className={css.actionCard} data-obs-action={action.kind} data-obs-action-state={action.state}>
          <div className={css.actionHead}>
            <span className={css.actionPill} data-kind={action.kind}>{t(('obs.budget.actionKind.' + action.kind) as AgentTeamsLocaleKey)}</span>
            <span className={css.healthPill} data-state={action.state}>{t(healthStateKey(action.state))}</span>
            <span className={css.actionScope}>{t(scopeKindKey(action.scope))} · <code>{action.scopeId}</code> · {action.ruleId}</span>
          </div>
          <p className={css.actionSummary}>{action.summary}</p>
          {action.suggestedModel !== null && <p className={css.hint}>{t('obs.budget.actionSuggested', { model: action.suggestedModel })}</p>}
          <p className={css.actionMeta}>{t('obs.budget.actionAt', { time: formatOperationsTime(action.evaluatedAtMs) || '—' })}</p>
        </li>
      ))}
    </ul>
  )
}

function BudgetSection({ budget, projectId, t, exporting, onExport, exportNotice, exportError }: {
  readonly budget: ObservabilityBudgetView
  readonly projectId: string
  readonly t: AgentTeamsTranslate
  readonly exporting: boolean
  readonly onExport: () => void
  readonly exportNotice: string | null
  readonly exportError: ObservabilityRequestError | null
}): ReactElement | null {
  if (!budget.enabled) {
    return (
      <section className={css.section} aria-labelledby='obs-budget-title' data-obs-budget='disabled'>
        <h4 id='obs-budget-title' className={css.sectionTitle}>{t('obs.budget.title')}</h4>
        <p className={css.infoBox}>{t('obs.budget.disabled')}</p>
      </section>
    )
  }
  const report: UsageReportView = budget.report
  const cost = report.totals.cost
  const costText = formatCostEstimate(cost)
  const recentRequests = [...report.requests].reverse().slice(0, 12)
  const total = report.totals
  return (
    <section className={css.section} aria-labelledby='obs-budget-title' data-obs-budget='enabled' data-obs-budget-state={report.state}>
      <div className={css.sectionHead}>
        <div>
          <h4 id='obs-budget-title' className={css.sectionTitle}>{t('obs.budget.title')}</h4>
          <p className={css.sectionSub}>{t('obs.budget.subtitle')}</p>
        </div>
        <button type='button' className={css.btn} onClick={onExport} disabled={exporting} aria-busy={exporting} data-obs-export='budget'>
          {exporting ? t('obs.budget.exporting') : t('obs.budget.export')}
        </button>
      </div>
      {exportNotice !== null && <p className={css.exportNotice} role='status' data-obs-export-notice='budget'>{exportNotice}</p>}
      {exportError !== null && <p className={css.exportError} role='alert' data-obs-export-error={exportError.code}>{t('obs.exportFailed')} {formatObservabilityError(t, exportError)}</p>}
      <p className={css.costBanner} data-obs-cost-notice>{t('obs.budget.costNotice')}</p>
      <p className={css.serverNotice} lang='en'>{report.costNotice}</p>
      <p className={css.budgetMeta}>
        <span className={css.healthPill} data-state={report.state}>{t(healthStateKey(report.state))}</span>
        <span>{summaryText(t, report.summary)}</span>
        <span>{t('obs.budget.meta', { time: formatOperationsTime(report.generatedAtMs) || '—', day: report.activeDay })}</span>
        <span>{t('obs.budget.project', { projectId: projectId || budget.projectId })}</span>
      </p>

      <h5 className={css.subHead}>{t('obs.budget.overview')}</h5>
      <div className={css.cards}>
        <article className={css.card} data-obs-card='estimated-cost'>
          <p className={css.cardLabel}>{t('obs.budget.estimatedCost')}</p>
          <p className={css.cardValue} data-obs-estimated-cost={costText === null ? 'unavailable' : 'value'}>{costText ?? t('obs.budget.costUnavailable')}</p>
          <CostFlags cost={cost} t={t} />
        </article>
        <article className={css.card} data-obs-card='tokens'>
          <p className={css.cardLabel}>{t('obs.budget.totalTokens')}</p>
          <p className={css.cardValue}>{formatOperationsCount(total.totalTokens)}</p>
          <p className={css.cardHint}>{t('obs.budget.tokensBreakdown', { input: formatOperationsCount(total.tokensByCategory.input), output: formatOperationsCount(total.tokensByCategory.output), cacheRead: formatOperationsCount(total.tokensByCategory.cacheRead), cacheWrite: formatOperationsCount(total.tokensByCategory.cacheWrite) })}</p>
        </article>
        <article className={css.card} data-obs-card='requests'>
          <p className={css.cardLabel}>{t('obs.budget.requests')}</p>
          <p className={css.cardValue}>{formatOperationsCount(total.requestCount)}</p>
          <p className={css.cardHint}>{t('obs.budget.requestsBreakdown', { actual: formatOperationsCount(total.actualRequestCount), estimated: formatOperationsCount(total.estimatedRequestCount) })}</p>
        </article>
        <article className={css.card} data-obs-card='priced'>
          <p className={css.cardLabel}>{t('obs.budget.priced')}</p>
          <p className={css.cardValue}>{formatOperationsCount(total.pricedTokens)}</p>
          <p className={css.cardHint}>{t('obs.budget.pricedHint')}</p>
        </article>
        <article className={css.card} data-obs-card='unpriced' data-obs-unpriced={total.unpricedTokens > 0 ? 'yes' : 'no'}>
          <p className={css.cardLabel}>{t('obs.budget.unpriced')}</p>
          <p className={css.cardValue}>{formatOperationsCount(total.unpricedTokens)}</p>
          <p className={css.cardHint}>{t('obs.budget.unpricedHint')}</p>
        </article>
      </div>
      <p className={css.hint}>{t('obs.budget.tokensFromActual', { count: formatOperationsCount(total.tokensFromActual) })} · {t('obs.budget.tokensFromEstimate', { count: formatOperationsCount(total.tokensFromEstimate) })}</p>
      <IncompleteReasons cost={cost} t={t} />

      <h5 className={css.subHead}>{t('obs.budget.scopesTitle')}</h5>
      {report.activeScopes.length === 0
        ? <p className={css.hint} data-obs-scopes-empty>{t('obs.budget.scopesEmpty')}</p>
        : <ul className={css.scopeList}>{report.activeScopes.map(scope => <ScopeBudgetCard key={scope.scope + ':' + scope.scopeId + ':' + scope.ruleId} scope={scope} t={t} />)}</ul>}

      <h5 className={css.subHead}>{t('obs.budget.actionsTitle')}</h5>
      <ActionsList actions={report.actions} t={t} />

      <h5 className={css.subHead}>{t('obs.budget.daysTitle')}</h5>
      {report.days.length === 0
        ? <p className={css.hint}>{t('obs.budget.daysEmpty')}</p>
        : (
          <div className={css.tableWrap} role='region' aria-label={t('obs.budget.daysTitle')} tabIndex={0}>
            <table className={css.table}>
              <thead><tr><th scope='col'>{t('obs.budget.colDay')}</th><th scope='col'>{t('obs.budget.colStatus')}</th><th scope='col'>{t('obs.budget.colRequests')}</th><th scope='col'>{t('obs.budget.colTokens')}</th><th scope='col'>{t('obs.budget.colCost')}</th></tr></thead>
              <tbody>
                {report.days.map(day => (
                  <tr key={day.day} data-obs-day={day.day}>
                    <th scope='row'>{day.day}</th>
                    <td>{day.active ? t('obs.budget.dayActive') : t('obs.budget.dayInactive')}{day.budget !== null ? ' · ' + t(healthStateKey(day.budget.state)) : ''}</td>
                    <td className={css.numeric}>{formatOperationsCount(day.usage.requestCount)}</td>
                    <td className={css.numeric}>{formatOperationsCount(day.usage.totalTokens)}</td>
                    <td className={css.numeric}>{formatAggregateCost(day.usage)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

      <h5 className={css.subHead}>{t('obs.budget.modelsTitle')}</h5>
      {report.models.length === 0
        ? <p className={css.hint}>{t('obs.budget.modelsEmpty')}</p>
        : (
          <div className={css.tableWrap} role='region' aria-label={t('obs.budget.modelsTitle')} tabIndex={0}>
            <table className={css.table}>
              <thead><tr><th scope='col'>{t('obs.budget.colModel')}</th><th scope='col'>{t('obs.budget.colRequests')}</th><th scope='col'>{t('obs.budget.colTokens')}</th><th scope='col'>{t('obs.budget.colUnpriced')}</th><th scope='col'>{t('obs.budget.colCost')}</th></tr></thead>
              <tbody>
                {report.models.map(model => (
                  <tr key={model.model} data-obs-model={model.model}>
                    <th scope='row'><code>{model.model}</code></th>
                    <td className={css.numeric}>{formatOperationsCount(model.usage.requestCount)}</td>
                    <td className={css.numeric}>{formatOperationsCount(model.usage.totalTokens)}</td>
                    <td className={css.numeric}>{formatOperationsCount(model.usage.unpricedTokens)}</td>
                    <td className={css.numeric}>{formatAggregateCost(model.usage)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

      <h5 className={css.subHead}>{t('obs.budget.requestsTitle')}</h5>
      {report.requests.length === 0
        ? <p className={css.hint}>{t('obs.budget.requestsEmpty')}</p>
        : (
          <>
            <ul className={css.requestList} data-obs-requests>
              {recentRequests.map(request => (
                <li key={request.requestId + '|' + request.atMs} className={css.requestRow} data-obs-request-source={request.source}>
                  <span className={css.sourcePill} data-source={request.source}>{t(('obs.budget.source.' + request.source) as AgentTeamsLocaleKey)}</span>
                  <code className={css.requestId}>{request.requestId}</code>
                  <span className={css.requestModel}>{request.model}</span>
                  <span className={css.requestTokens}>{t('obs.budget.requestTokens', { tokens: formatOperationsCount(request.totalTokens) })}</span>
                  <span className={css.requestTime}>{formatOperationsTime(request.atMs) || '—'}</span>
                </li>
              ))}
            </ul>
            {report.requests.length > recentRequests.length && <p className={css.hint}>{t('obs.budget.requestsShowing', { shown: recentRequests.length, total: report.requests.length })}</p>}
          </>
        )}
    </section>
  )
}

// ---------------------------------------------------------------------------
// Runtime status (diagnostics, notices, recorded evaluations)
// ---------------------------------------------------------------------------

const HEALTH_LOOKUP: readonly BudgetHealthState[] = ['ok', 'warning', 'exhausted']

function StatusSection({ status, stateRoot, t }: { readonly status: ObservabilityStatusView; readonly stateRoot: string; readonly t: AgentTeamsTranslate }): ReactElement {
  const diagnostics = status.diagnostics.slice(0, 10)
  const evaluations = Object.entries(status.budgets.evaluations)
  const { tracing, budgets } = status
  return (
    <section className={css.section} aria-labelledby='obs-status-title' data-obs-status>
      <h4 id='obs-status-title' className={css.sectionTitle}>{t('obs.status.title')}</h4>
      <div className={css.statusGrid}>
        <div className={css.statusItem}>
          <span className={css.pill} data-on={tracing.enabled ? 'true' : 'false'}>{tracing.enabled ? t('obs.status.tracingOn') : t('obs.status.tracingOff')}</span>
          {tracing.enabled && tracing.dir !== '' && <span className={css.statusDir}>{t('obs.status.traceDir', { dir: tracing.dir })}</span>}
        </div>
        <div className={css.statusItem}>
          <span className={css.pill} data-on={budgets.enabled ? 'true' : 'false'}>{budgets.enabled ? t('obs.status.budgetsOn') : t('obs.status.budgetsOff')}</span>
          {budgets.enabled && (
            <>
              <span className={css.pill} data-on={budgets.running ? 'true' : 'false'}>{budgets.running ? t('obs.status.budgetsRunning') : t('obs.status.budgetsIdle')}</span>
              <span className={css.statusMeta}>{t('obs.status.lastPoll', { time: budgets.lastPollAtMs === null ? t('obs.status.never') : formatOperationsTime(budgets.lastPollAtMs) || '—' })}</span>
              <span className={css.statusMeta}>{t('obs.status.interval', { seconds: Math.round(budgets.pollIntervalMs / 100) / 10 })}</span>
              {budgets.lastPollError !== null && <span className={css.warnText}>{t('obs.status.pollError', { message: budgets.lastPollError })}</span>}
            </>
          )}
        </div>
      </div>

      <h5 className={css.subHead}>{t('obs.status.diagnostics')}</h5>
      {status.diagnostics.length === 0
        ? <p className={css.hint} data-obs-diagnostics-empty>{t('obs.status.diagnosticsEmpty')}</p>
        : (
          <ul className={css.diagList} data-obs-diagnostics>
            {diagnostics.map((diagnostic, index) => (
              <li key={diagnostic.atMs + ':' + diagnostic.code + ':' + index} className={css.diagItem} data-obs-diagnostic-code={diagnostic.code}>
                <span className={css.diagCode}>{diagnostic.code}</span>
                <span className={css.diagTime}>{formatOperationsTime(diagnostic.atMs) || '—'}</span>
                <span className={css.diagMessage}>{diagnostic.message}</span>
                <span className={css.codeTag}>{t('obs.status.diagnosticsCode', { code: diagnostic.code })}</span>
              </li>
            ))}
          </ul>
        )}
      {status.diagnostics.length > diagnostics.length && <p className={css.hint}>{t('obs.status.diagnosticsMore', { shown: diagnostics.length, total: status.diagnostics.length })}</p>}

      <h5 className={css.subHead}>{t('obs.status.notices')}</h5>
      {status.notices.length === 0
        ? <p className={css.hint} data-obs-notices-empty>{t('obs.status.noticesEmpty')}</p>
        : (
          <ul className={css.cardList} data-obs-notices>
            {status.notices.map(notice => (
              <li key={notice.id} className={css.actionCard} data-obs-notice={notice.kind}>
                <div className={css.actionHead}>
                  <span className={css.actionPill} data-kind={notice.kind}>{t(('obs.budget.actionKind.' + notice.kind) as AgentTeamsLocaleKey)}</span>
                  <span className={css.healthPill} data-state={notice.budgetState}>{t(healthStateKey(notice.budgetState))}</span>
                  <span className={css.actionScope}>{t(scopeKindKey(notice.scope))} · <code>{notice.scopeId}</code> · {notice.ruleId}</span>
                </div>
                <p className={css.actionSummary}>{notice.summary}</p>
                {notice.suggestedModel !== null && <p className={css.hint}>{t('obs.budget.actionSuggested', { model: notice.suggestedModel })}</p>}
                <p className={css.actionMeta}>{formatOperationsTime(notice.atMs) || '—'} · {notice.id}</p>
              </li>
            ))}
          </ul>
        )}

      <h5 className={css.subHead}>{t('obs.status.evaluations')}</h5>
      {evaluations.length === 0
        ? <p className={css.hint} data-obs-evaluations-empty>{t('obs.status.evaluationsEmpty')}</p>
        : (
          <ul className={css.evalList} data-obs-evaluations>
            {evaluations.map(([root, evaluation]) => (
              <li key={root} className={css.evalItem} data-obs-evaluation-root={root === stateRoot ? 'current' : 'other'}>
                <div className={css.evalHead}>
                  <span className={css.healthPill} data-state={HEALTH_LOOKUP.includes(evaluation.state as BudgetHealthState) ? evaluation.state : 'ok'}>{healthLabel(t, evaluation.state)}</span>
                  <span className={css.actionMeta}>{t('obs.status.evalAt', { time: formatOperationsTime(evaluation.atMs) || '—' })} · {summaryText(t, evaluation.summary)}</span>
                </div>
                {root === stateRoot && <p className={css.hint}>{t('obs.status.scope')}</p>}
                {root !== stateRoot && <p className={css.hint}><code>{root}</code></p>}
                <p className={css.evalActions}>{evaluation.actionIds.length === 0 ? t('obs.status.evalNone') : t('obs.status.evalActions', { ids: evaluation.actionIds.join(', ') })}</p>
              </li>
            ))}
          </ul>
        )}
    </section>
  )
}

// ---------------------------------------------------------------------------
// Trace timeline
// ---------------------------------------------------------------------------

function TraceRow({ record, t }: { readonly record: TraceRecordView; readonly t: AgentTeamsTranslate }): ReactElement {
  const correlation: ReadonlyArray<{ readonly label: AgentTeamsLocaleKey; readonly value: string | null }> = [
    { label: 'obs.trace.corr.memberId', value: record.memberId },
    { label: 'obs.trace.corr.taskId', value: record.taskId },
    { label: 'obs.trace.corr.attemptId', value: record.attemptId },
    { label: 'obs.trace.corr.requestId', value: record.requestId },
    { label: 'obs.trace.corr.spanId', value: record.spanId },
    { label: 'obs.trace.corr.parentSpanId', value: record.parentSpanId },
    { label: 'obs.trace.corr.teamId', value: record.teamId },
    { label: 'obs.trace.corr.seq', value: String(record.seq) },
  ]
  return (
    <li className={css.event} data-trace-seq={record.seq} data-trace-kind={record.kind} data-trace-status={record.status}>
      <div className={css.eventHead}>
        <span className={css.seq}>{t('obs.trace.seq', { seq: record.seq })}</span>
        <span className={css.kindPill} data-kind={record.kind}>{t(traceKindKey(record.kind))}</span>
        <span className={css.statusPill} data-status={record.status}>{t(traceStatusKey(record.status))}</span>
        <span className={css.time}>{formatOperationsTime(record.at) || '—'}</span>
        {record.durationMs !== null && <span className={css.duration}>{formatOperationsDuration(record.durationMs)}</span>}
      </div>
      <div className={css.eventLine}>
        {record.memberId !== null && <span className={css.inlineChip}><span className={css.chipLabel}>{t('obs.trace.corr.memberId')}</span> <code>{record.memberId}</code></span>}
        {record.taskId !== null && <span className={css.inlineChip}><span className={css.chipLabel}>{t('obs.trace.corr.taskId')}</span> <code>{record.taskId}</code></span>}
        {record.details.map((field, index) => <span key={field.key + ':' + index} className={css.inlineChip}><span className={css.chipLabel}>{detailLabel(t, field.key)}</span> <code>{field.value}</code></span>)}
      </div>
      <details className={css.eventDetails}>
        <summary className={css.eventSummary}>{t('obs.trace.details')}</summary>
        <div className={css.eventBody}>
          <dl className={css.corrGrid}>
            {correlation.map(item => (
              <div key={item.label} className={css.corrItem}>
                <dt>{t(item.label)}</dt>
                <dd>{item.value === null || item.value === '' ? <span className={css.unset}>{t('obs.trace.unset')}</span> : <code>{item.value}</code>}</dd>
              </div>
            ))}
          </dl>
          <h6 className={css.metaTitle}>{t('obs.trace.metadata')}</h6>
          {record.metadata.length === 0
            ? <p className={css.hint}>{t('obs.trace.metadataEmpty')}</p>
            : (
              <dl className={css.metaGrid}>
                {record.metadata.map((field, index) => (
                  <div key={field.key + ':' + index} className={css.metaRow} data-obs-meta-key={field.key}>
                    <dt>{metaLabel(t, field.key)}</dt>
                    <dd><code>{field.value}</code></dd>
                  </div>
                ))}
              </dl>
            )}
        </div>
      </details>
    </li>
  )
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

export function ObservabilityPanel(props: ObservabilityPanelProps): ReactElement | null {
  const { teamId, sessionId, active, memberOptions = [], taskOptions = [], t, fetchImpl, pollMs = OBSERVABILITY_POLL_MS } = props
  const live = active && teamId !== '' && sessionId !== ''
  const scopeKey = live ? sessionId + '|' + teamId : ''
  const scope: ObservabilityScope = { sessionId, teamId }
  const uid = useId()
  const headingId = uid + '-title'
  const errorId = uid + '-filter-error'
  const memberListId = uid + '-members'
  const taskListId = uid + '-tasks'

  const overview = useObservabilityPoll<ObservabilityOverviewView>(scopeKey, live, pollMs, () => fetchObservabilityOverview({ sessionId, teamId, fetchImpl }))

  const [draft, setDraft] = useState<TraceFilterDraft>(EMPTY_TRACE_DRAFT)
  const [applied, setApplied] = useState<TraceFilter>(EMPTY_TRACE_FILTER)
  const [formIssue, setFormIssue] = useState<FilterIssueState | null>(null)
  const [tracesNonce, setTracesNonce] = useState(0)
  const [feed, setFeed] = useState<TraceFeedState>(EMPTY_FEED)
  const moreBusyRef = useRef(false)
  const moreTokenRef = useRef(0)
  const [traceExporting, setTraceExporting] = useState(false)
  const [budgetExporting, setBudgetExporting] = useState(false)
  const [traceExportNotice, setTraceExportNotice] = useState<string | null>(null)
  const [budgetExportNotice, setBudgetExportNotice] = useState<string | null>(null)
  const [traceExportError, setTraceExportError] = useState<ObservabilityRequestError | null>(null)
  const [budgetExportError, setBudgetExportError] = useState<ObservabilityRequestError | null>(null)

  const filterParams = traceFilterParams(applied)
  const filterKey = new URLSearchParams(filterParams).toString()
  const tracesKey = live ? scopeKey + '|' + filterKey : ''
  const appliedRef = useRef(applied)
  appliedRef.current = applied

  // Trace timeline polling: resets on filter/scope change, merges appended pages, keeps stale data on refresh errors.
  useEffect(() => {
    moreTokenRef.current += 1
    moreBusyRef.current = false
    if (!live || tracesKey === '') {
      setFeed(prev => prev.queryKey === '' ? prev : EMPTY_FEED)
      return
    }
    let cancelled = false
    let busy = false
    const run = async (): Promise<void> => {
      if (busy || cancelled) return
      busy = true
      setFeed(prev => prev.queryKey === tracesKey ? { ...prev, loading: true } : { ...EMPTY_FEED, queryKey: tracesKey, loading: true })
      try {
        const page = await fetchObservabilityTraces({ sessionId, teamId, filter: appliedRef.current, cursor: null, fetchImpl })
        if (cancelled) return
        setFeed(prev => {
          const same = prev.queryKey === tracesKey
          const base = same ? prev.records : []
          const records = mergeTraceRecords(base, page.records)
          const lastFirst = page.records.length > 0 ? (page.records[page.records.length - 1]?.seq ?? -1) : -1
          const loadedBeyondFirst = same && base.some(record => record.seq > lastFirst)
          const previousHadMore = same && prev.page !== null && prev.page.hasMore
          const hasMore = loadedBeyondFirst ? previousHadMore : page.hasMore
          const nextCursor = loadedBeyondFirst ? (previousHadMore ? prev.page?.nextCursor ?? null : null) : page.nextCursor
          return {
            queryKey: tracesKey, records,
            page: { generatedAtMs: page.generatedAtMs, enabled: page.enabled, hasMore, nextCursor, diagnostics: page.diagnostics },
            error: null, loading: false, moreLoading: same ? prev.moreLoading : false, moreError: null,
          }
        })
      } catch (error) {
        if (cancelled) return
        const failure = asObservabilityError(error)
        setFeed(prev => prev.queryKey === tracesKey ? { ...prev, loading: false, error: failure } : { ...EMPTY_FEED, queryKey: tracesKey, error: failure })
      } finally {
        busy = false
      }
    }
    const onFocus = (): void => { if (!document.hidden) void run() }
    const onVisibility = (): void => { if (!document.hidden) void run() }
    void run()
    const timer = window.setInterval(() => { if (!document.hidden) void run() }, pollMs)
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [tracesKey, live, pollMs, sessionId, teamId, fetchImpl, tracesNonce])

  const displayed = feed.queryKey === tracesKey ? feed : EMPTY_FEED
  const page = displayed.page
  const records = displayed.records
  const tracesLoading = live && (displayed.loading || displayed.queryKey !== tracesKey)
  const tracingEnabled = page?.enabled ?? overview.data?.status.tracing.enabled ?? null
  const budget = overview.data?.budget ?? null

  const refreshAll = useCallback((): void => {
    overview.refresh()
    setTracesNonce(value => value + 1)
  }, [overview.refresh])

  const updateDraft = (field: TraceTextField, value: string): void => { setDraft(prev => ({ ...prev, [field]: value })) }

  const applyFilters = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const result = validateTraceDraft(draft)
    if (!result.ok) {
      setFormIssue({ ok: false, issue: result.issue, field: result.field })
      return
    }
    setFormIssue(null)
    setDraft(filterToDraft(result.filter))
    setApplied(result.filter)
    setTraceExportNotice(null)
    setTraceExportError(null)
    setTracesNonce(value => value + 1)
  }
  const resetFilters = (): void => {
    setDraft(EMPTY_TRACE_DRAFT)
    setApplied(EMPTY_TRACE_FILTER)
    setFormIssue(null)
    setTraceExportNotice(null)
    setTraceExportError(null)
    setTracesNonce(value => value + 1)
  }

  const loadMore = (): void => {
    if (!live || page === null || page.nextCursor === null || !page.hasMore || moreBusyRef.current) return
    const cursor = page.nextCursor
    const requestKey = tracesKey
    moreBusyRef.current = true
    const token = moreTokenRef.current + 1
    moreTokenRef.current = token
    setFeed(prev => prev.queryKey === requestKey ? { ...prev, moreLoading: true, moreError: null } : prev)
    void (async () => {
      try {
        const next = await fetchObservabilityTraces({ sessionId, teamId, filter: appliedRef.current, cursor, fetchImpl })
        setFeed(prev => {
          if (prev.queryKey !== requestKey) return prev
          const base = prev.page
          const updatedPage: TraceFeedState['page'] = base === null
            ? { generatedAtMs: next.generatedAtMs, enabled: next.enabled, hasMore: next.hasMore, nextCursor: next.nextCursor, diagnostics: next.diagnostics }
            : { ...base, enabled: next.enabled, hasMore: next.hasMore, nextCursor: next.nextCursor, diagnostics: next.diagnostics }
          return { ...prev, records: mergeTraceRecords(prev.records, next.records), page: updatedPage, moreLoading: false, moreError: null }
        })
      } catch (error) {
        const failure = asObservabilityError(error)
        setFeed(prev => prev.queryKey === requestKey ? { ...prev, moreLoading: false, moreError: failure } : prev)
      } finally {
        if (moreTokenRef.current === token) moreBusyRef.current = false
      }
    })()
  }

  const exportTraces = (): void => {
    if (!live || traceExporting) return
    setTraceExporting(true)
    setTraceExportNotice(null)
    setTraceExportError(null)
    void (async () => {
      try {
        const bundle = await fetchTraceBundleExport({ sessionId, teamId, filter: applied, fetchImpl })
        if (!downloadTextFile(bundle.filename, bundle.text)) throw asObservabilityError({ code: 'download_unavailable' })
        setTraceExportNotice(bundle.eventCount === null ? t('obs.trace.exported', { filename: bundle.filename }) : t('obs.trace.exportedCount', { filename: bundle.filename, count: formatOperationsCount(bundle.eventCount) }))
      } catch (error) {
        setTraceExportError(asObservabilityError(error))
      } finally {
        setTraceExporting(false)
      }
    })()
  }
  const exportBudget = (): void => {
    if (!live || budgetExporting) return
    setBudgetExporting(true)
    setBudgetExportNotice(null)
    setBudgetExportError(null)
    void (async () => {
      try {
        const report = await fetchBudgetReportExport({ sessionId, teamId, fetchImpl })
        if (!downloadTextFile(report.filename, report.text)) throw asObservabilityError({ code: 'download_unavailable' })
        setBudgetExportNotice(t('obs.budget.exported', { filename: report.filename }))
      } catch (error) {
        setBudgetExportError(asObservabilityError(error))
      } finally {
        setBudgetExporting(false)
      }
    })()
  }

  if (!live) return null

  const overviewData = overview.data
  const overviewError = overview.error
  const overviewStale = overviewData !== null && overviewError !== null
  const updatedTime = overviewData !== null ? formatOperationsTime(overviewData.generatedAtMs) : page !== null ? formatOperationsTime(page.generatedAtMs) : ''
  const filterIssueField = formIssue?.field ?? null
  const dateTimeValue = (value: string): string => { const parsed = parseTimeBound(value); return parsed === null || parsed === 'invalid' ? '' : toLocalDateTimeInput(parsed) }
  const hasFilters = hasActiveTraceFilters(applied)
  const staleTraces = displayed.error !== null && page !== null
  const hardTraceError = displayed.error !== null && page === null
  const diagnostics = page?.diagnostics ?? null
  const diagnosticsWarn = diagnostics !== null && (diagnostics.corruptLines > 0 || diagnostics.oversizeLines > 0 || diagnostics.outOfOrderLines > 0)

  return (
    <section className={css.obs} aria-labelledby={headingId} data-team-observability data-obs-scope='live'>
      <header className={css.head}>
        <div className={css.headText}>
          <p className={css.eyebrow}>{t('obs.eyebrow')}</p>
          <h3 id={headingId} className={css.title}>{t('obs.title')}</h3>
          <p className={css.subtitle}>{t('obs.subtitle')}</p>
        </div>
        <div className={css.headActions}>
          <span className={css.updated} role='status' aria-live='polite' data-obs-updated={overviewData !== null ? 'true' : 'false'}>
            {overview.loading && overviewData === null ? t('obs.loading') : updatedTime !== '' ? t('obs.updatedAt', { time: updatedTime }) : t('obs.updatedUnknown')}
          </span>
          <button type='button' className={css.btn} onClick={refreshAll} disabled={overview.loading || tracesLoading} aria-busy={overview.loading || tracesLoading} data-obs-refresh>{t('obs.refresh')}</button>
        </div>
      </header>

      {overviewError !== null && overviewData === null && <ObservabilityErrorBox t={t} error={overviewError} onRetry={refreshAll} />}
      {overviewStale && <ObservabilityErrorBox t={t} error={overviewError} onRetry={refreshAll} stale />}
      {overviewData === null && overviewError === null && <p className={css.loading} role='status'><span className={css.spinner} aria-hidden='true' />{t('obs.loading')}</p>}

      {overviewData !== null && (
        <>
          <StatusSection status={overviewData.status} stateRoot={overviewData.stateRoot} t={t} />
          <BudgetSection budget={overviewData.budget} projectId={overviewData.status.budgets.projectId} t={t} exporting={budgetExporting} onExport={exportBudget} exportNotice={budgetExportNotice} exportError={budgetExportError} />
        </>
      )}

      <section className={css.section} aria-labelledby={uid + '-trace-title'} data-obs-traces>
        <div className={css.sectionHead}>
          <div>
            <h4 id={uid + '-trace-title'} className={css.sectionTitle}>{t('obs.trace.title')}</h4>
            <p className={css.sectionSub}>{t('obs.trace.subtitle')}</p>
          </div>
          <button type='button' className={css.btn} onClick={exportTraces} disabled={traceExporting || tracingEnabled !== true} aria-busy={traceExporting} data-obs-export='traces'>
            {traceExporting ? t('obs.trace.exporting') : t('obs.trace.export')}
          </button>
        </div>
        {traceExportNotice !== null && <p className={css.exportNotice} role='status' data-obs-export-notice='traces'>{traceExportNotice}</p>}
        {traceExportError !== null && <p className={css.exportError} role='alert' data-obs-export-error={traceExportError.code}>{t('obs.exportFailed')} {formatObservabilityError(t, traceExportError)}</p>}

        <form className={css.traceForm} onSubmit={applyFilters} noValidate aria-label={t('obs.trace.filters')}>
          <fieldset className={css.filterGroup}>
            <legend className={css.legend}>{t('obs.trace.filterKinds')}</legend>
            <div className={css.checkRow}>
              {TRACE_KINDS.map(kind => (
                <label key={kind} className={css.check}>
                  <input type='checkbox' className={css.checkInput} checked={draft.kinds.includes(kind)} onChange={() => { setDraft(prev => ({ ...prev, kinds: toggleListValue(prev.kinds, kind) })) }} />
                  <span>{t(traceKindKey(kind))}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset className={css.filterGroup}>
            <legend className={css.legend}>{t('obs.trace.filterStatuses')}</legend>
            <div className={css.checkRow}>
              {TRACE_STATUSES.map(status => (
                <label key={status} className={css.check}>
                  <input type='checkbox' className={css.checkInput} checked={draft.statuses.includes(status)} onChange={() => { setDraft(prev => ({ ...prev, statuses: toggleListValue(prev.statuses, status) })) }} />
                  <span>{t(traceStatusKey(status))}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className={css.textGrid}>
            {TRACE_TEXT_FIELDS.map(field => {
              const label = filterFieldLabel(t, field)
              const invalid = formIssue !== null && formIssue.field === field
              const listId = field === 'memberId' && memberOptions.length > 0 ? memberListId : field === 'taskId' && taskOptions.length > 0 ? taskListId : undefined
              return (
                <div key={field} className={css.field}>
                  <label className={css.fieldLabel} htmlFor={uid + '-' + field}>{label}</label>
                  <input id={uid + '-' + field} className={invalid ? css.inputInvalid : css.input} type='text' value={draft[field]} maxLength={512} autoComplete='off' spellCheck={false} list={listId}
                    aria-invalid={invalid} aria-describedby={invalid ? errorId : undefined} onChange={event => { updateDraft(field, event.target.value) }} />
                </div>
              )
            })}
          </div>
          {memberOptions.length > 0 && <datalist id={memberListId}>{memberOptions.map(option => <option key={option} value={option} />)}</datalist>}
          {taskOptions.length > 0 && <datalist id={taskListId}>{taskOptions.map(option => <option key={option} value={option} />)}</datalist>}
          <div className={css.timeGrid}>
            <div className={css.field}>
              <label className={css.fieldLabel} htmlFor={uid + '-from'}>{t('obs.trace.filterFrom')}</label>
              <input id={uid + '-from'} className={filterIssueField === 'from' ? css.inputInvalid : css.input} type='datetime-local' value={draft.fromText === '' ? '' : dateTimeValue(draft.fromText) || draft.fromText} step={60}
                aria-invalid={filterIssueField === 'from'} aria-describedby={filterIssueField === 'from' ? errorId : undefined} onChange={event => { setDraft(prev => ({ ...prev, fromText: event.target.value })) }} />
            </div>
            <div className={css.field}>
              <label className={css.fieldLabel} htmlFor={uid + '-to'}>{t('obs.trace.filterTo')}</label>
              <input id={uid + '-to'} className={filterIssueField === 'to' ? css.inputInvalid : css.input} type='datetime-local' value={draft.toText === '' ? '' : dateTimeValue(draft.toText) || draft.toText} step={60}
                aria-invalid={filterIssueField === 'to'} aria-describedby={filterIssueField === 'to' ? errorId : undefined} onChange={event => { setDraft(prev => ({ ...prev, toText: event.target.value })) }} />
            </div>
          </div>
          <p className={css.hint}>{t('obs.trace.filterHint')}</p>
          {formIssue !== null && <p id={errorId} className={css.formError} role='alert' data-obs-filter-error={formIssue.issue}>{filterIssueText(t, formIssue)}</p>}
          <div className={css.formActions}>
            <button type='submit' className={css.btnPrimary} data-obs-filter-apply>{t('obs.trace.filterApply')}</button>
            <button type='button' className={css.btn} onClick={resetFilters} data-obs-filter-reset>{t('obs.trace.filterReset')}</button>
            {hasFilters && <span className={css.filterActive} role='status'>{t('obs.trace.filterActive')}</span>}
          </div>
        </form>

        <div className={css.timelineHead}>
          <h5 className={css.subHead}>{t('obs.trace.timeline')}</h5>
          {page !== null && <span className={css.countTag} data-obs-trace-count={records.length}>{t('obs.trace.showing', { shown: formatOperationsCount(records.length) })}</span>}
        </div>
        {page !== null && !page.enabled && <p className={css.infoBox} data-obs-trace-disabled>{t('obs.trace.disabled')}</p>}
        {tracesLoading && page === null && overviewError === null && <p className={css.loading} role='status'><span className={css.spinner} aria-hidden='true' />{t('obs.trace.loading')}</p>}
        {hardTraceError && displayed.error !== null && <ObservabilityErrorBox t={t} error={displayed.error} onRetry={() => { setTracesNonce(value => value + 1) }} />}
        {staleTraces && displayed.error !== null && (
          <div className={css.staleBox} role='status' data-obs-trace-stale data-obs-error={displayed.error.code}>
            <IconWarningOutline16 />
            <div className={css.errorBody}><p className={css.errorTitle}>{t('obs.trace.stale')}</p><p className={css.errorDetail}>{formatObservabilityError(t, displayed.error)}</p></div>
            <button type='button' className={css.btn} onClick={() => { setTracesNonce(value => value + 1) }}>{t('obs.retry')}</button>
          </div>
        )}
        {page !== null && page.enabled && records.length === 0 && !tracesLoading && <p className={css.emptyBox} data-obs-trace-empty>{hasFilters ? t('obs.trace.emptyFiltered') : t('obs.trace.empty')}</p>}
        {records.length > 0 && (
          <ol className={css.timeline} aria-label={t('obs.trace.timeline')}>
            {records.map(record => <TraceRow key={record.seq} record={record} t={t} />)}
          </ol>
        )}
        {page !== null && page.hasMore && page.enabled && (
          <div className={css.loadMoreRow}>
            <button type='button' className={css.btn} onClick={loadMore} disabled={displayed.moreLoading || moreBusyRef.current || tracesLoading} aria-busy={displayed.moreLoading} data-obs-load-more>
              {displayed.moreLoading ? t('obs.trace.loadingMore') : t('obs.trace.loadMore')}
            </button>
            {displayed.moreError !== null && <p className={css.exportError} role='alert' data-obs-more-error={displayed.moreError.code}>{t('obs.trace.loadMoreFailed')} {formatObservabilityError(t, displayed.moreError)}</p>}
          </div>
        )}
        {diagnostics !== null && page?.enabled === true && (
          <p className={diagnosticsWarn ? css.warnText : css.hint} data-obs-trace-diagnostics data-obs-diagnostics-warn={diagnosticsWarn ? 'true' : 'false'}>
            {t('obs.trace.diagnostics', { segments: formatOperationsCount(diagnostics.segmentsScanned), lines: formatOperationsCount(diagnostics.linesScanned), corrupt: diagnostics.corruptLines, oversize: diagnostics.oversizeLines, outOfOrder: diagnostics.outOfOrderLines })}
          </p>
        )}
      </section>
    </section>
  )
}

