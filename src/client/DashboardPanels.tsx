/** Read-only dashboard panels with progressive disclosure; safe for SSR (effects only fetch). */

import { useEffect, useState } from 'react'
import css from './TeamDashboard.module.css'
import type { ActivityMember, ActivityTask, ActivityTeam } from './activity-monitor.ts'
import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts'
import {
  dashboardErrorCode, fetchReplay, fetchRetention, fetchStorage, runLifecycleAction,
  type DashboardHandoff, type DashboardHandoffTask, type DashboardReplayEvent, type DashboardReportResponse,
  type DashboardRetentionResponse, type DashboardRetentionSelection, type DashboardStorageResponse,
} from './dashboard-api.ts'
import {
  breakdownHasCost, dashboardErrorKey, formatBytes, formatDateTime, formatNumber,
  formatRelative, formatUsd, lifecycleLabelKey, memberTokenTotals, orphanKindText, reportCostView, replayKindText, taskCounts,
  taskStateLabelKey, taskStateText, verdictText, type CostView,
} from './dashboard-model.ts'

export interface TeamLifecycleView {
  readonly teamId: string
  readonly name: string
  readonly state: string
  readonly location?: string
  readonly pinned?: boolean
  readonly active?: boolean
  readonly activeReasons?: readonly string[]
  readonly generation?: number
  readonly templateId?: string
  readonly createdAt?: string
  readonly archivedAt?: string
  readonly trashedAt?: string
  readonly trashReason?: string
  readonly purgeAfterAt?: string
  readonly retentionDays?: number | null
  readonly bytes?: number
  readonly files?: number
  readonly directories?: number
  readonly purging?: boolean
}

export function lifecycleTone(state: string | undefined): 'info' | 'success' | 'warn' | 'danger' | 'neutral' {
  if (state === 'live') return 'success'
  if (state === 'archived') return 'warn'
  if (state === 'trash') return 'danger'
  if (state === 'purging') return 'warn'
  return 'neutral'
}

function Spinner() {
  return <span className={css.spin} aria-hidden />
}

function EmptyBlock({ title, body }: { readonly title: string; readonly body?: string }) {
  return (
    <div className={css.empty}>
      <span className={css.emptyTitle}>{title}</span>
      {body !== undefined && <span>{body}</span>}
    </div>
  )
}

/* ---------------------------------------------------------------- Members */

function memberStatusKey(member: ActivityMember): AgentTeamsLocaleKey {
  if (member.status === 'removed') return 'dash.members.removed'
  if (member.activity === 'working') return 'dash.members.working'
  if (member.activity === 'idle') return 'dash.members.idle'
  return 'dash.members.unknown'
}

export function MembersPanel({ team, t, locale, nowMs, onOpenMember }: {
  readonly team: ActivityTeam
  readonly t: AgentTeamsTranslate
  readonly locale: string
  readonly nowMs: number
  readonly onOpenMember?: (memberSessionId: string) => void
}) {
  const members = team.members
  return (
    <section className={css.card} aria-label={t('dash.members.title', { count: members.length })} data-panel="members">
      <div className={css.sectionHead}>
        <h3 className={css.sectionTitle}>{t('dash.members.title', { count: members.length })}</h3>
      </div>
      {members.length === 0 ? <EmptyBlock title={t('dash.members.empty')} /> : (
        <ul className={css.list}>
          {members.map((member) => {
            const statusKey = memberStatusKey(member)
            const tone = member.activity === 'working' && member.status !== 'removed' ? 'running' : member.activity === 'idle' ? 'neutral' : 'warn'
            const tokens = memberTokenTotals(member)
            const ratio = member.total > 0 ? Math.max(0, Math.min(1, member.done / member.total)) : Math.max(0, Math.min(1, member.progress))
            const pct = Math.round(ratio * 100)
            const errorText = member.spawnError ?? member.lastError ?? team.runtimeControl?.memberErrors?.[member.name]
            return (
              <li key={member.id} className={css.listItem} data-member={member.name}>
                <div className={css.listMain}>
                  <div className={css.listTitleLine}>
                    <span className={css.listTitle}>{member.name}</span>
                    <span className={css.pill} data-tone={tone}>{t(statusKey)}</span>
                    {member.fallbackActive === true && <span className={css.pill} data-tone="warn">{t('dash.members.fallback')}</span>}
                    {member.unread > 0 && <span className={css.badge} aria-label={t('dash.members.unread', { count: member.unread })}>{member.unread}</span>}
                  </div>
                  <div className={css.listMeta}>
                    <span>{member.role}</span>
                    {(member.provider ?? member.model) !== undefined && (
                      <span className={css.mono}>{[member.provider, member.model].filter(Boolean).join('/')}</span>
                    )}
                    {member.routeSource !== undefined && <span>{t('dash.members.route')}: {member.routeSource}</span>}
                    <span title={t('dash.members.tokens', { count: formatNumber(tokens.total, locale) })}>
                      {tokens.hasTelemetry ? t('dash.members.tokens', { count: formatNumber(tokens.total, locale) }) : t('dash.members.tokens', { count: '0' })}
                    </span>
                  </div>
                  {member.currentTask !== '' && (
                    <p className={css.excerpt}><span className={css.muted}>{t('dash.members.currentTask')}: </span>{member.currentTask}</p>
                  )}
                  {member.total > 0 && (
                    <div className={css.progressWrap} title={t('dash.members.progress')}>
                      <div className={css.progressTrack}><div className={css.progressBar} style={{ width: pct + '%' }} /></div>
                      <span className={css.progressLabel}>{pct}%</span>
                    </div>
                  )}
                  {errorText !== undefined && errorText !== '' && (
                    <p className={css.errorText}><span className={css.muted}>{t('dash.members.error')}: </span>{errorText}</p>
                  )}
                </div>
                {onOpenMember !== undefined && (
                  <div className={css.listSide}>
                    <button
                      type="button"
                      className={css.button}
                      onClick={() => onOpenMember(member.id)}
                      aria-label={t('dash.members.openTranscript') + ' — ' + member.name}
                    >{t('dash.members.openTranscript')}</button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------ Tasks */

function taskTone(state: string): 'info' | 'success' | 'warn' | 'danger' | 'running' | 'neutral' {
  if (state === 'blocked') return 'warn'
  if (state === 'open') return 'info'
  if (state === 'claimed' || state === 'running') return 'running'
  if (state === 'completed') return 'success'
  if (state === 'failed') return 'danger'
  return 'neutral'
}

export function TasksPanel({ team, t, locale, nowMs }: {
  readonly team: ActivityTeam
  readonly t: AgentTeamsTranslate
  readonly locale: string
  readonly nowMs: number
}) {
  const counts = taskCounts(team.tasks)
  const rank = (state: string): number => state === 'blocked' ? 0 : (state === 'completed' || state === 'failed' || state === 'cancelled') ? 2 : 1
  const tasks = [...team.tasks].sort((a, b) => rank(a.state) - rank(b.state) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const nameOf = (id: string): string => {
    const member = team.members.find((m) => m.id === id)
    if (member !== undefined) return member.name
    const task = team.tasks.find((x) => x.id === id)
    return task?.subject ?? id
  }
  return (
    <section className={css.card} aria-label={t('dash.tasks.title', { count: counts.total })} data-panel="tasks">
      <div className={css.sectionHead}>
        <h3 className={css.sectionTitle}>{t('dash.tasks.title', { count: counts.total })}</h3>
        <span className={css.sectionSub}>{t('dash.tasksDone', { done: counts.done, total: counts.total })}</span>
      </div>
      {tasks.length === 0 ? <EmptyBlock title={t('dash.tasks.empty')} /> : (
        <ul className={css.list}>
          {tasks.map((task: ActivityTask) => {
            const deps = task.dependencies.map((id) => nameOf(id))
            return (
              <li key={task.id} className={css.listItem} data-task={task.id} data-state={task.state}>
                <div className={css.listMain}>
                  <div className={css.listTitleLine}>
                    <span className={css.mono + ' ' + css.muted}>{task.id}</span>
                    <span className={css.pill} data-tone={taskTone(task.state)}>{t(taskStateLabelKey(task.state))}</span>
                    <span className={css.listTitle}>{task.subject}</span>
                    {task.round !== undefined && <span className={css.pill}>{t('dash.tasks.round', { round: task.round })}</span>}
                  </div>
                  <div className={css.listMeta}>
                    <span>{t('dash.tasks.assignee')}: {task.assignee === '' ? t('dash.tasks.unassigned') : nameOf(task.assignee)}</span>
                    {task.model !== undefined && task.model !== '' && <span className={css.mono}>{task.model}</span>}
                    {deps.length > 0 && <span>{t('dash.tasks.blockedBy', { ids: deps.join(', ') })}</span>}
                    {task.verdict !== undefined && task.verdict !== '' && (
                      <span className={css.pill} data-tone={task.verdictStale !== undefined ? 'warn' : task.verdict === 'pass' ? 'success' : 'danger'}>
                        {t('dash.tasks.verdict')}: {verdictText(task.verdict, t)}{task.verdictStale !== undefined ? ' · ' + t('dash.tasks.stale') : ''}
                      </span>
                    )}
                    <span>{formatRelative(task.updatedAt, nowMs, t, locale)}</span>
                  </div>
                  {task.description !== undefined && task.description !== '' && (
                    <details className={css.rawDetails}>
                      <summary>{t('dash.tasks.description')}</summary>
                      <p className={css.excerpt}>{task.description}</p>
                    </details>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

/* ----------------------------------------------------------------- Review */

const RISK_KEYS: readonly string[] = ['failed_task', 'cancelled_task', 'review_changes_requested', 'auto_retry_pending', 'team_escalated', 'team_halted', 'member_error']
const ACTION_KEYS: readonly string[] = ['resume_team', 'owner_decision', 'claim', 'wait', 'await_completion', 'review_failure', 'address_review', 'plan_tasks', 'close_out']

function riskKey(kind: string): AgentTeamsLocaleKey {
  return RISK_KEYS.includes(kind) ? 'dash.review.risk.' + kind as AgentTeamsLocaleKey : 'dash.review.risk.unknown'
}
function actionKey(action: string): AgentTeamsLocaleKey {
  return ACTION_KEYS.includes(action) ? 'dash.review.action.' + action as AgentTeamsLocaleKey : 'dash.review.action.owner_decision'
}

function HandoffTasks({ items, t, open }: { readonly items: readonly DashboardHandoffTask[]; readonly t: AgentTeamsTranslate; readonly open: boolean }) {
  if (items.length === 0) return null
  return (
    <ul className={css.list}>
      {items.map((item) => (
        <li key={item.id + '|' + item.status} className={css.listItem}>
          <div className={css.listMain}>
            <div className={css.listTitleLine}>
              <span className={css.mono + ' ' + css.muted}>{item.id}</span>
              <span className={css.pill} data-tone={open ? 'info' : 'success'}>{taskStateText(item.status, t)}</span>
              <span className={css.listTitle}>{item.subject}</span>
            </div>
            <div className={css.listMeta}>
              {item.assignee !== undefined && item.assignee !== '' && <span>{item.assignee}</span>}
              {item.verdict !== undefined && <span>{t('dash.tasks.verdict')}: {verdictText(item.verdict, t)}</span>}
              {(item.blockers ?? []).length > 0 && <span>{t('dash.tasks.blockedBy', { ids: (item.blockers ?? []).join(', ') })}</span>}
            </div>
            {item.excerpt !== undefined && item.excerpt !== '' && (
              <details className={css.rawDetails}>
                <summary>{t('dash.review.excerpt')}</summary>
                <p className={css.excerpt}>{item.excerpt}</p>
              </details>
            )}
          </div>
        </li>
      ))}
    </ul>
  )
}

export function ReviewPanel({ handoff, loading, errorCode, onRetry, t, locale }: {
  readonly handoff?: DashboardHandoff
  readonly loading: boolean
  readonly errorCode?: string
  readonly onRetry?: () => void
  readonly t: AgentTeamsTranslate
  readonly locale: string
}) {
  const [rawOpen, setRawOpen] = useState(false)
  const errorText = errorCode !== undefined ? t(dashboardErrorKey(errorCode)) : ''
  return (
    <section className={css.stack} aria-label={t('dash.review.title')} data-panel="review">
      <div className={css.card}>
        <div className={css.sectionHead}>
          <div>
            <h3 className={css.sectionTitle}>{t('dash.review.title')}</h3>
            <p className={css.sectionSub}>{t('dash.review.subtitle')}</p>
          </div>
          {loading && <span className={css.muted} role="status"><Spinner /> {t('dash.review.loading')}</span>}
        </div>
        {errorCode !== undefined && handoff === undefined && (
          <div className={css.banner + ' ' + css.bannerDanger} role="alert">
            <span>{t('dash.review.unavailable', { error: errorText })}</span>
            {onRetry !== undefined && <button type="button" className={css.button} onClick={onRetry}>{t('dash.retry')}</button>}
          </div>
        )}
        {handoff === undefined && !loading && errorCode === undefined && <EmptyBlock title={t('dash.review.empty')} />}
        {handoff !== undefined && (() => {
          const done = handoff.done ?? []
          const open = handoff.open ?? []
          const risks = handoff.risks ?? []
          const next = handoff.next ?? []
          const counts = handoff.counts ?? {}
          const workspace = handoff.workspace
          const notes = workspace?.notes ?? counts['notes'] ?? 0
          const decisions = workspace?.decisions ?? counts['decisions'] ?? 0
          const artifacts = workspace?.artifacts ?? counts['artifacts'] ?? 0
          const empty = done.length === 0 && open.length === 0 && risks.length === 0 && next.length === 0
          return (
            <>
              <div className={css.listMeta}>
                <span>{t('dash.review.counts', { notes, decisions, artifacts })}</span>
                {handoff.generatedAt !== undefined && <span>{t('dash.updated', { time: formatDateTime(handoff.generatedAt, locale) ?? handoff.generatedAt })}</span>}
              </div>
              {workspace?.available === false && <p className={css.banner + ' ' + css.bannerWarn}>{t('dash.review.workspaceUnavailable')}</p>}
              {empty && <EmptyBlock title={t('dash.review.empty')} />}
              {risks.length > 0 && (
                <div>
                  <h4 className={css.sectionTitle}>{t('dash.review.risks')} · {risks.length}</h4>
                  <ul className={css.list}>
                    {risks.map((risk, i) => (
                      <li key={risk.kind + '|' + (risk.taskId ?? '') + '|' + i} className={css.listItem}>
                        <div className={css.listMain}>
                          <div className={css.listTitleLine}>
                            <span className={css.pill} data-tone="danger">{t(riskKey(risk.kind))}</span>
                            {risk.taskId !== undefined && <span className={css.mono + ' ' + css.muted}>{risk.taskId}</span>}
                          </div>
                          {risk.summary !== undefined && risk.summary !== '' && <p className={css.excerpt}>{risk.summary}</p>}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {next.length > 0 && (
                <div>
                  <h4 className={css.sectionTitle}>{t('dash.review.next')}</h4>
                  <ul className={css.list}>
                    {next.map((step, i) => (
                      <li key={step.action + '|' + (step.target ?? '') + '|' + i} className={css.listItem}>
                        <div className={css.listMain}>
                          <div className={css.listTitleLine}>
                            <span className={css.pill} data-tone="info">{t(actionKey(step.action))}</span>
                            {step.target !== undefined && <span className={css.listTitle}>{step.target}</span>}
                          </div>
                          {step.reason !== undefined && step.reason !== '' && <p className={css.excerpt}>{step.reason}</p>}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {open.length > 0 && (
                <div>
                  <h4 className={css.sectionTitle}>{t('dash.review.open')} · {open.length}</h4>
                  <HandoffTasks items={open} t={t} open />
                </div>
              )}
              {done.length > 0 && (
                <details className={css.disclosure} open={done.length <= 3}>
                  <summary>{t('dash.review.done')} · {done.length}</summary>
                  <div className={css.advancedBody}>
                    <HandoffTasks items={done} t={t} open={false} />
                  </div>
                </details>
              )}
              <details className={css.rawDetails} onToggle={(e) => { setRawOpen((e.currentTarget as HTMLDetailsElement).open) }}>
                <summary>{t('dash.logs.raw')}</summary>
                {rawOpen && <pre className={css.pre}>{JSON.stringify(handoff, null, 2)}</pre>}
              </details>
            </>
          )
        })()}
      </div>
    </section>
  )
}

/** Compact risks + next-step preview reused by the overview tab. */
export function HandoffBrief({ handoff, t }: { readonly handoff?: DashboardHandoff; readonly t: AgentTeamsTranslate }) {
  if (handoff === undefined) return null
  const risks = handoff.risks ?? []
  const next = handoff.next ?? []
  if (risks.length === 0 && next.length === 0) return <p className={css.successText}>{t('dash.overview.noRisks')}</p>
  return (
    <div className={css.stack}>
      <div>
        <h4 className={css.sectionTitle}>{t('dash.overview.risks')} · {risks.length}</h4>
        {risks.length === 0 ? <p className={css.muted}>{t('dash.overview.noRisks')}</p> : (
          <ul className={css.list}>
            {risks.slice(0, 4).map((risk, i) => (
              <li key={risk.kind + '|' + i} className={css.listItem}>
                <div className={css.listMain}>
                  <div className={css.listTitleLine}>
                    <span className={css.pill} data-tone="danger">{t(riskKey(risk.kind))}</span>
                    {risk.summary !== undefined && <span className={css.excerpt}>{risk.summary}</span>}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
        {risks.length > 4 && <p className={css.muted}>+{risks.length - 4}</p>}
      </div>
      {next.length > 0 && (
        <div>
          <h4 className={css.sectionTitle}>{t('dash.overview.next')}</h4>
          <ul className={css.list}>
            {next.slice(0, 2).map((step, i) => (
              <li key={step.action + '|' + i} className={css.listItem}>
                <div className={css.listMain}>
                  <div className={css.listTitleLine}>
                    <span className={css.pill} data-tone="info">{t(actionKey(step.action))}</span>
                    {step.target !== undefined && step.target !== '' && <span className={css.excerpt}>{step.target}</span>}
                  </div>
                  {step.reason !== undefined && step.reason !== '' && <p className={css.muted + ' ' + css.clamp2}>{step.reason}</p>}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------- Cost */

function TokenBreakdown({ breakdown, t, locale }: { readonly breakdown: CostView['estimated']; readonly t: AgentTeamsTranslate; readonly locale: string }) {
  const rows: [AgentTeamsLocaleKey, number][] = [
    ['dash.cost.input', breakdown.tokens.input],
    ['dash.cost.output', breakdown.tokens.output],
    ['dash.cost.cacheRead', breakdown.tokens.cacheRead],
    ['dash.cost.cacheWrite', breakdown.tokens.cacheWrite],
  ]
  return (
    <div className={css.tableWrap}>
      <table className={css.table}>
        <tbody>
          {rows.map(([key, value]) => (
            <tr key={key}><td>{t(key)}</td><td className={css.num}>{formatNumber(value, locale)}</td></tr>
          ))}
          <tr><td><strong>{t('dash.cost.totalTokens')}</strong></td><td className={css.num}><strong>{formatNumber(breakdown.totalTokens, locale)}</strong></td></tr>
        </tbody>
      </table>
    </div>
  )
}

function CostCard({ title, subtitle, breakdown, view, t, locale, primary }: {
  readonly title: string
  readonly subtitle?: string
  readonly breakdown?: CostView['estimated']
  readonly view?: CostView
  readonly t: AgentTeamsTranslate
  readonly locale: string
  readonly primary: boolean
}) {
  if (breakdown === undefined) return null
  const priced = breakdownHasCost(breakdown)
  return (
    <div className={css.card}>
      <div className={css.sectionHead}>
        <div>
          <h4 className={css.sectionTitle}>{title}</h4>
          {subtitle !== undefined && <p className={css.sectionSub}>{subtitle}</p>}
        </div>
        <span className={css.pill} data-tone={primary ? 'info' : 'neutral'}>{t('dash.cost.notBilled')}</span>
      </div>
      <div className={css.listTitleLine}>
        <span className={css.kpiValue}>{priced ? formatUsd(breakdown.cost, locale) : t('dash.cost.unknown')}</span>
        {priced && <span className={css.muted}>{breakdown.cost.currency}</span>}
        {breakdown.cost.lowerBound && <span className={css.pill} data-tone="warn">{t('dash.cost.lowerBound')}</span>}
        {!breakdown.cost.complete && <span className={css.pill} data-tone="warn">{t('dash.cost.incomplete')}</span>}
      </div>
      <div className={css.listMeta}>
        <span>{t('dash.cost.requests')}: {formatNumber(breakdown.requestCount, locale)}</span>
        <span>{t('dash.cost.priced')}: {formatNumber(breakdown.pricedTokens, locale)}</span>
        <span>{t('dash.cost.unpriced')}: {formatNumber(breakdown.unpricedTokens, locale)}</span>
      </div>
      {!breakdown.cost.ratesConfigured && <p className={css.banner + ' ' + css.bannerWarn}>{t('dash.cost.pricingNotConfigured')}</p>}
      <TokenBreakdown breakdown={breakdown} t={t} locale={locale} />
      {view?.costNotice !== undefined && view.costNotice !== '' && <p className={css.banner + ' ' + css.bannerInfo}>{view.costNotice}</p>}
    </div>
  )
}

export function CostPanel({ team, report, loading, errorCode, onRetry, t, locale }: {
  readonly team: ActivityTeam
  readonly report?: DashboardReportResponse
  readonly loading: boolean
  readonly errorCode?: string
  readonly onRetry?: () => void
  readonly t: AgentTeamsTranslate
  readonly locale: string
}) {
  const view = reportCostView(report)
  const usage = report?.report?.usage
  const members = report?.report?.members?.items ?? team.members.map((m) => ({ name: m.name, role: m.role, model: m.model, provider: m.provider, status: m.status, fallbackActive: m.fallbackActive, hasRecordedError: m.lastError !== undefined }))
  const caveats = view?.caveats ?? []
  return (
    <section className={css.stack} aria-label={t('dash.cost.title')} data-panel="cost">
      <div className={css.card}>
        <div className={css.sectionHead}>
          <div>
            <h3 className={css.sectionTitle}>{t('dash.cost.title')}</h3>
            <p className={css.sectionSub}>{t('dash.cost.subtitle')}</p>
          </div>
          {loading && <span className={css.muted} role="status"><Spinner /> {t('dash.cost.loading')}</span>}
        </div>
        {errorCode !== undefined && report === undefined && (
          <div className={css.banner + ' ' + css.bannerDanger} role="alert">
            <span>{t('dash.cost.unavailable', { error: t(dashboardErrorKey(errorCode)) })}</span>
            {onRetry !== undefined && <button type="button" className={css.button} onClick={onRetry}>{t('dash.retry')}</button>}
          </div>
        )}
        {view === undefined && !loading && errorCode === undefined && <EmptyBlock title={t('dash.cost.noData')} body={t('dash.cost.estimateOnly')} />}
      </div>
      {view !== undefined && (
        <>
          {!view.estimated.cost.ratesConfigured && <p className={css.banner + ' ' + css.bannerWarn}>{t('dash.cost.pricingNotConfigured')}</p>}
          <div className={css.twoCol}>
            <CostCard title={t('dash.cost.estimated')} subtitle={t('dash.cost.estimateOnly')} breakdown={view.estimated} view={view} t={t} locale={locale} primary />
            {view.actual !== undefined && (view.actual.total.requestCount > 0 || view.actual.total.totalTokens > 0)
              ? <CostCard title={t('dash.cost.actual')} subtitle={t('dash.cost.actual')} breakdown={view.actual.total} t={t} locale={locale} primary={false} />
              : <div className={css.card}><h4 className={css.sectionTitle}>{t('dash.cost.actual')}</h4><p className={css.muted}>{t('dash.cost.noData')}</p></div>}
          </div>
          {caveats.length > 0 && (
            <div className={css.card}>
              <h4 className={css.sectionTitle}>{t('dash.cost.caveats')}</h4>
              <ul className={css.list}>
                {caveats.map((c, i) => <li key={c.code + '|' + i} className={css.listItem}><span className={css.excerpt}>{c.message}</span></li>)}
              </ul>
            </div>
          )}
          <div className={css.card}>
            <h4 className={css.sectionTitle}>{t('dash.cost.perMember')}</h4>
            <div className={css.tableWrap}>
              <table className={css.table}>
                <thead><tr><th>{t('dash.cost.member')}</th><th className={css.num}>{t('dash.cost.tokens')}</th><th>{t('dash.cost.cost')}</th></tr></thead>
                <tbody>
                  {members.map((m) => {
                    const local = team.members.find((x) => x.name === m.name)
                    const totals = local !== undefined ? memberTokenTotals(local) : undefined
                    return (
                      <tr key={m.name}>
                        <td>{m.name}{(m.role ?? '') !== '' ? <span className={css.muted}> · {m.role}</span> : null}</td>
                        <td className={css.num}>{totals !== undefined && totals.hasTelemetry ? formatNumber(totals.total, locale) : t('dash.cost.unknown')}</td>
                        <td className={css.muted}>{t('dash.cost.unknown')}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <p className={css.sectionSub}>{t('dash.cost.subtitle')}</p>
          </div>
          {report !== undefined && (
            <details className={css.disclosure}>
              <summary>{t('dash.logs.raw')}</summary>
              <div className={css.advancedBody}>
                <p className={css.sectionSub}>{t('dash.logs.raw')}</p>
                <pre className={css.pre}>{JSON.stringify({ report: report.report, usage, digest: report.digest, generatedAtMs: report.generatedAtMs, pdf: report.pdf }, null, 2).slice(0, 24000)}</pre>
              </div>
            </details>
          )}
        </>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------- Logs */

type LogsFilter = 'all' | 'task' | 'attempt' | 'decision' | 'lifecycle' | 'message' | 'trace'
const LOG_FILTERS: readonly LogsFilter[] = ['all', 'task', 'attempt', 'decision', 'lifecycle', 'message', 'trace']
const PAGE = 50

function logKindTone(kind: string): 'info' | 'success' | 'warn' | 'danger' | 'neutral' {
  if (kind === 'error' || kind === 'failed') return 'danger'
  if (kind === 'lifecycle' || kind === 'decision') return 'warn'
  if (kind === 'task' || kind === 'attempt') return 'info'
  return 'neutral'
}

export function LogsPanel({ team, sessionId, t, locale, nowMs }: {
  readonly team: ActivityTeam
  readonly sessionId: string
  readonly t: AgentTeamsTranslate
  readonly locale: string
  readonly nowMs: number
}) {
  const [filter, setFilter] = useState<LogsFilter>('all')
  const [queryInput, setQueryInput] = useState('')
  const [query, setQuery] = useState('')
  const [events, setEvents] = useState<readonly DashboardReplayEvent[]>([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [diagnostics, setDiagnostics] = useState<unknown>(undefined)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [errorCode, setErrorCode] = useState<string | undefined>(undefined)
  const [reloadToken, setReloadToken] = useState(0)
  const [messagesOpen, setMessagesOpen] = useState(false)

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    setLoading(true)
    setErrorCode(undefined)
    fetchReplay(sessionId, team.teamId, {
      signal: controller.signal,
      limit: PAGE,
      offset: 0,
      ...(filter !== 'all' ? { kinds: [filter] } : {}),
      ...(query.trim() !== '' ? { q: query.trim() } : {}),
    }).then((res) => {
      if (cancelled) return
      setEvents(res.events); setTotal(res.total); setHasMore(res.hasMore); setDiagnostics(res.diagnostics)
      setLoading(false)
    }).catch((error: unknown) => {
      if (cancelled || controller.signal.aborted) return
      setErrorCode(dashboardErrorCode(error)); setEvents([]); setTotal(0); setHasMore(false); setLoading(false)
    })
    return () => { cancelled = true; controller.abort() }
  }, [sessionId, team.teamId, filter, query, reloadToken])

  const loadMore = (): void => {
    if (loadingMore || !hasMore) return
    setLoadingMore(true)
    fetchReplay(sessionId, team.teamId, {
      limit: PAGE, offset: events.length,
      ...(filter !== 'all' ? { kinds: [filter] } : {}),
      ...(query.trim() !== '' ? { q: query.trim() } : {}),
    }).then((res) => {
      setEvents((prev) => [...prev, ...res.events]); setTotal(res.total); setHasMore(res.hasMore); setLoadingMore(false)
    }).catch((error: unknown) => {
      setErrorCode(dashboardErrorCode(error)); setLoadingMore(false)
    })
  }

  const messages = team.messages ?? []
  return (
    <section className={css.stack} aria-label={t('dash.logs.title')} data-panel="logs">
      <div className={css.card}>
        <div className={css.sectionHead}>
          <div>
            <h3 className={css.sectionTitle}>{t('dash.logs.title')}</h3>
            <p className={css.sectionSub}>{t('dash.logs.subtitle')}</p>
          </div>
          <button type="button" className={css.button} onClick={() => setReloadToken((x) => x + 1)} disabled={loading}>{t('dash.refresh')}</button>
        </div>
        <div className={css.toolsRow}>
          <div className={css.segmented} role="group" aria-label={t('dash.logs.filter')}>
            {LOG_FILTERS.map((kind) => (
              <button key={kind} type="button" className={css.segmentedButton + (filter === kind ? ' ' + css.segmentedActive : '')}
                aria-pressed={filter === kind} onClick={() => setFilter(kind)}>{t(('dash.logs.kind.' + kind) as AgentTeamsLocaleKey)}</button>
            ))}
          </div>
          <form className={css.inlineActions + ' ' + css.logFilter} onSubmit={(e) => { e.preventDefault(); setQuery(queryInput) }}>
            <input className={css.input + ' ' + css.logFilterInput} type="search" value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)} placeholder={t('dash.logs.filter')} aria-label={t('dash.logs.filter')} />
            <button type="submit" className={css.button}>{t('dash.logs.applyFilter')}</button>
          </form>
        </div>
        {loading && <p className={css.muted} role="status"><Spinner /> {t('dash.logs.loading')}</p>}
        {errorCode !== undefined && (
          <div className={css.banner + ' ' + css.bannerDanger} role="alert">
            <span>{t('dash.logs.unavailable', { error: t(dashboardErrorKey(errorCode)) })}</span>
            <button type="button" className={css.button} onClick={() => setReloadToken((x) => x + 1)}>{t('dash.retry')}</button>
          </div>
        )}
        {!loading && errorCode === undefined && events.length === 0 && (
          <EmptyBlock title={query !== '' || filter !== 'all' ? t('dash.logs.filterEmpty') : t('dash.logs.empty')} />
        )}
        {events.length > 0 && (
          <>
            <p className={css.sectionSub}>{t('dash.logs.showing', { shown: events.length, total })}</p>
            <ul className={css.list}>
              {events.map((event) => (
                <li key={event.id} className={css.listItem} data-event-kind={event.kind}>
                  <div className={css.listMain}>
                    <div className={css.listTitleLine}>
                      <span className={css.pill} data-tone={logKindTone(event.kind)}>{replayKindText(event.kind, t)}</span>
                      <span className={css.mono + ' ' + css.muted}>{event.action}</span>
                      {event.member !== undefined && <span className={css.muted}>{event.member}</span>}
                      {event.taskId !== undefined && <span className={css.mono + ' ' + css.muted}>{event.taskId}</span>}
                    </div>
                    <p className={css.excerpt}>{event.summary}</p>
                    <div className={css.listMeta}>
                      <span>{formatDateTime(event.at, locale) ?? event.at}</span>
                      <span>{formatRelative(Date.parse(event.at), nowMs, t, locale)}</span>
                      {event.attempt !== undefined && <span>#{event.attempt}</span>}
                    </div>
                    {event.data !== undefined && (
                      <details className={css.rawDetails}>
                        <summary>{t('dash.logs.rawEvent')}</summary>
                        <pre className={css.pre}>{JSON.stringify(event.data, null, 2)}</pre>
                      </details>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            {hasMore && <button type="button" className={css.button} onClick={loadMore} disabled={loadingMore}>{loadingMore ? t('dash.logs.loading') : t('dash.logs.loadMore')}</button>}
          </>
        )}
        {diagnostics !== undefined && diagnostics !== null && (
          <details className={css.rawDetails}>
            <summary>{t('dash.logs.diagnostics')}</summary>
            <pre className={css.pre}>{JSON.stringify(diagnostics, null, 2)}</pre>
          </details>
        )}
      </div>
      <div className={css.card}>
        <div className={css.sectionHead}>
          <h4 className={css.sectionTitle}>{t('dash.logs.messages')} · {messages.length}</h4>
          <button type="button" className={css.buttonQuiet + ' ' + css.button} aria-expanded={messagesOpen} onClick={() => setMessagesOpen((v) => !v)}>
            {messagesOpen ? t('dash.close') : t('dash.logs.messages')}
          </button>
        </div>
        {messages.length === 0 ? <p className={css.muted}>{t('dash.logs.noMessages')}</p> : messagesOpen && (
          <ul className={css.list}>
            {messages.map((message) => (
              <li key={message.id} className={css.listItem}>
                <div className={css.listMain}>
                  <div className={css.listTitleLine}>
                    <span className={css.listTitle}>{message.from}</span>
                    <span className={css.muted}>→ {message.to}</span>
                    {message.taskId !== undefined && <span className={css.mono + ' ' + css.muted}>{message.taskId}</span>}
                    {message.read === false && <span className={css.badge} aria-label={t('dash.notif.unread')}>•</span>}
                  </div>
                  <p className={css.excerpt}>{message.content}</p>
                  <div className={css.listMeta}><span>{formatRelative(message.ts, nowMs, t, locale)}</span></div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

/* --------------------------------------------------------------- Storage */

interface RetentionRunResult {
  readonly ok?: boolean
  readonly dryRun?: boolean
  readonly retentionDays?: number | null
  readonly purged?: number
  readonly failed?: number
  readonly skipped?: number
  readonly bytesFreed?: number
  readonly selection?: DashboardRetentionSelection
}

interface Feedback { readonly kind: 'success' | 'error' | 'info'; readonly text: string }

export function StorageDialog({ sessionId, t, locale, onClose, onPurge, onOpenTeam, teams, refreshKey, onChanged }: {
  readonly sessionId: string
  readonly t: AgentTeamsTranslate
  readonly locale: string
  readonly onClose: () => void
  readonly onPurge: (teamId: string, teamName: string) => void
  readonly onOpenTeam?: (teamId: string) => void
  readonly teams: readonly { readonly key: string; readonly teamId: string; readonly historic: boolean }[]
  readonly refreshKey: number
  readonly onChanged: () => void
}) {
  const [storage, setStorage] = useState<DashboardStorageResponse | undefined>(undefined)
  const [retention, setRetention] = useState<DashboardRetentionResponse | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [storageError, setStorageError] = useState<string | undefined>(undefined)
  const [retentionError, setRetentionError] = useState<string | undefined>(undefined)
  const [reload, setReload] = useState(0)
  const [busy, setBusy] = useState<'save' | 'dry' | 'apply' | undefined>(undefined)
  const [daysInput, setDaysInput] = useState('')
  const [daysTouched, setDaysTouched] = useState(false)
  const [confirmApply, setConfirmApply] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    setLoading(true); setStorageError(undefined); setRetentionError(undefined)
    Promise.allSettled([
      fetchStorage(sessionId, { signal: controller.signal }),
      fetchRetention(sessionId, { signal: controller.signal }),
    ]).then((results) => {
      if (cancelled) return
      const s = results[0]
      const r = results[1]
      if (s !== undefined && s.status === 'fulfilled') setStorage(s.value)
      else if (!controller.signal.aborted) setStorageError(dashboardErrorCode(s?.status === 'rejected' ? s.reason : undefined))
      if (r !== undefined && r.status === 'fulfilled') setRetention(r.value)
      else if (!controller.signal.aborted) setRetentionError(dashboardErrorCode(r?.status === 'rejected' ? r.reason : undefined))
      setLoading(false)
    })
    return () => { cancelled = true; controller.abort() }
  }, [sessionId, refreshKey, reload])

  useEffect(() => {
    if (retention !== undefined && !daysTouched) {
      const days = retention.retentionDays ?? retention.selection.retentionDays
      setDaysInput(days === null || days === undefined ? '' : String(days))
    }
  }, [retention, daysTouched])

  const refreshAll = (): void => { setReload((x) => x + 1); onChanged() }

  /** Validate the edited window once so save, preview and confirmed purge all name the same days. */
  const validatedRetentionDays = (): number | undefined => {
    const raw = daysInput.trim()
    const days = Number(raw)
    if (!/^[0-9]+$/.test(raw) || !Number.isInteger(days) || days < 1 || days > 3650) {
      setFeedback({ kind: 'error', text: t('dash.lifecycle.retentionInvalid') }); return undefined
    }
    return days
  }

  const saveRetention = async (): Promise<void> => {
    const days = validatedRetentionDays()
    if (days === undefined) return
    setBusy('save'); setFeedback(undefined)
    try {
      await runLifecycleAction(sessionId, 'set_retention', { retentionDays: days })
      setDaysTouched(false)
      setFeedback({ kind: 'success', text: t('dash.lifecycle.retentionSaved') })
      refreshAll()
    } catch (error) {
      setFeedback({ kind: 'error', text: t(dashboardErrorKey(dashboardErrorCode(error))) })
    } finally { setBusy(undefined) }
  }

  const dryRun = async (): Promise<void> => {
    const days = validatedRetentionDays()
    if (days === undefined) return
    setBusy('dry'); setFeedback(undefined)
    try {
      const result = await runLifecycleAction<RetentionRunResult>(sessionId, 'run_retention', { dryRun: true, retentionDays: days })
      if (result.selection !== undefined) setRetention((prev) => prev === undefined ? prev : { ...prev, selection: result.selection as DashboardRetentionSelection })
      const count = result.selection?.candidates.length ?? 0
      const bytes = result.selection?.totalBytes ?? 0
      setFeedback({ kind: 'info', text: t('dash.lifecycle.retentionDryRunResult', { count: formatNumber(count, locale), bytes: formatBytes(bytes, locale) }) })
    } catch (error) {
      setFeedback({ kind: 'error', text: t(dashboardErrorKey(dashboardErrorCode(error))) })
    } finally { setBusy(undefined) }
  }

  const applyRetention = async (): Promise<void> => {
    const days = validatedRetentionDays()
    if (days === undefined) return
    setBusy('apply'); setFeedback(undefined)
    try {
      // The backend requires the window to match at confirmation time; send it explicitly.
      const result = await runLifecycleAction<RetentionRunResult>(sessionId, 'run_retention', { dryRun: false, confirm: true, retentionDays: days })
      const purged = result.purged ?? 0
      const failed = result.failed ?? 0
      const text = t('dash.lifecycle.retentionResult', { count: formatNumber(purged, locale), bytes: formatBytes(result.bytesFreed ?? 0, locale) }) + (failed > 0 ? ' · ' + t('dash.error.partial_failure') : '')
      setFeedback({ kind: failed > 0 ? 'info' : 'success', text })
      setConfirmApply(false)
      refreshAll()
    } catch (error) {
      setFeedback({ kind: 'error', text: t(dashboardErrorKey(dashboardErrorCode(error))) })
    } finally { setBusy(undefined) }
  }

  const totals = storage?.totals
  const selection = retention?.selection
  const candidates = selection?.candidates ?? []
  const retentionConfigured = retention?.policy?.['configured'] === true || selection?.configured === true
  const retentionDays = retention?.retentionDays ?? retention?.selection?.retentionDays ?? null
  const skipped = selection?.skipped ?? { pinned: [], active: [], notExpired: [] }
  const candidateBytes = selection?.totalBytes ?? candidates.reduce((sum, c) => sum + c.bytes, 0)

  return (
    <div className={css.dialogScrim} role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className={css.dialog + ' ' + css.dialogWide} role="dialog" aria-modal="true" aria-labelledby="at-storage-title" data-dialog="storage">
        <div className={css.dialogHead}>
          <h2 id="at-storage-title" className={css.dialogTitle}>{t('dash.lifecycle.storage')}</h2>
          <button type="button" className={css.closeButton} onClick={onClose} aria-label={t('dash.close')}>✕</button>
        </div>
        <div className={css.dialogBody}>
          {loading && storage === undefined && retention === undefined && <p className={css.muted} role="status"><Spinner /> {t('dash.lifecycle.storageLoading')}</p>}
          {storageError !== undefined && storage === undefined && (
            <div className={css.banner + ' ' + css.bannerDanger} role="alert">
              <span>{t('dash.lifecycle.storageUnavailable', { error: t(dashboardErrorKey(storageError)) })}</span>
              <button type="button" className={css.button} onClick={() => setReload((x) => x + 1)}>{t('dash.retry')}</button>
            </div>
          )}
          {storage !== undefined && totals !== undefined && (
            <>
              <div className={css.storageSection}>
                <div className={css.storageTotals}>
                  <div className={css.countCell}><div className={css.countValue}>{formatBytes(totals.bytes, locale)}</div><div className={css.countLabel}>{t('dash.lifecycle.storageTotal')}</div></div>
                  <div className={css.countCell}><div className={css.countValue}>{formatNumber(totals.liveTeams, locale)}</div><div className={css.countLabel}>{t('dash.lifecycle.live')}</div></div>
                  <div className={css.countCell}><div className={css.countValue}>{formatNumber(totals.archivedTeams, locale)}</div><div className={css.countLabel}>{t('dash.lifecycle.archived')}</div></div>
                  <div className={css.countCell}><div className={css.countValue}>{formatNumber(totals.trashTeams, locale)}</div><div className={css.countLabel}>{t('dash.lifecycle.trashCount')}</div></div>
                  <div className={css.countCell}><div className={css.countValue}>{formatNumber(totals.pinnedTeams, locale)}</div><div className={css.countLabel}>{t('dash.lifecycle.pinnedCount')}</div></div>
                  <div className={css.countCell}><div className={css.countValue}>{formatNumber(totals.teams, locale)}</div><div className={css.countLabel}>{t('dash.lifecycle.teamsTotal')}</div></div>
                  <div className={css.countCell}><div className={css.countValue}>{formatNumber(totals.orphans, locale)}</div><div className={css.countLabel}>{t('dash.lifecycle.orphans')}</div></div>
                  <div className={css.countCell}><div className={css.countValue}>{formatBytes(totals.metadataBytes ?? 0, locale)}</div><div className={css.countLabel}>{t('dash.lifecycle.metadata')}</div></div>
                </div>
                {storage.workspace !== undefined && <p className={css.sectionSub}><span className={css.mono}>{storage.workspace}</span></p>}
              </div>
              <div className={css.storageSection}>
                <h3 className={css.sectionTitle}>{t('dash.lifecycle.storageTeams')} · {storage.teams.length}</h3>
                {storage.teams.length === 0 ? <p className={css.muted}>{t('dash.lifecycle.storageEmpty')}</p> : (
                  <div className={css.tableWrap}>
                    <table className={css.table}>
                      <thead><tr><th>{t('dash.lifecycle.colTeam')}</th><th className={css.num}>{t('dash.lifecycle.colSize')}</th><th className={css.num}>{t('dash.lifecycle.colFiles')}</th><th /></tr></thead>
                      <tbody>
                        {storage.teams.map((row) => {
                          const key = row.teamId + '|' + row.state
                          const localRow = teams.find((x) => x.teamId === row.teamId)
                          return (
                            <tr key={key}>
                              <td>
                                <div className={css.listTitleLine}>
                                  <span className={css.listTitle}>{row.name}</span>
                                  <span className={css.pill} data-tone={lifecycleTone(row.state)}>{t(lifecycleLabelKey(row.state))}</span>
                                  {row.pinned === true && <span className={css.pill}>{t('dash.pinned')}</span>}
                                </div>
                                {row.purgeAfterAt !== undefined && <div className={css.listMeta}><span>{t('dash.lifecycle.purgeAfter', { time: formatDateTime(row.purgeAfterAt, locale) ?? row.purgeAfterAt })}</span></div>}
                              </td>
                              <td className={css.num}>{formatBytes(row.bytes, locale)}{row.directories !== undefined && <div className={css.muted}>{formatNumber(row.directories, locale)} {t('dash.lifecycle.colFolders')}</div>}</td>
                              <td className={css.num}>{formatNumber(row.files, locale)}</td>
                              <td>
                                <div className={css.inlineActions}>
                                  {row.state === 'trash' && <button type="button" className={css.buttonDanger + ' ' + css.button} onClick={() => onPurge(row.teamId, row.name)}>{t('dash.lifecycle.purge')}</button>}
                                  {(row.state === 'live' || row.state === 'archived') && localRow !== undefined && onOpenTeam !== undefined && (
                                    <button type="button" className={css.button} onClick={() => { onOpenTeam(row.teamId); onClose() }}>{t('dash.openTeam')}</button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
              {(storage.orphans.length > 0 || (storage.shared ?? []).length > 0) && (
                <div className={css.storageSection}>
                  {storage.orphans.length > 0 && (
                    <>
                      <h3 className={css.sectionTitle}>{t('dash.lifecycle.orphans')} · {storage.orphans.length}</h3>
                      <ul className={css.list}>
                        {storage.orphans.map((o) => (
                          <li key={o.kind + '|' + o.relativePath} className={css.listItem}>
                            <div className={css.listMain}>
                              <div className={css.listTitleLine}><span className={css.mono}>{o.relativePath}</span><span className={css.pill} data-orphan-kind={o.kind}>{orphanKindText(o.kind, t)}</span></div>
                              {o.reason !== undefined && <p className={css.excerpt}>{o.reason}</p>}
                            </div>
                            <span className={css.muted}>{formatBytes(o.bytes ?? 0, locale)}</span>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                  {(storage.shared ?? []).length > 0 && (
                    <>
                      <h3 className={css.sectionTitle}>{t('dash.lifecycle.shared')} · {(storage.shared ?? []).length}</h3>
                      <ul className={css.list}>
                        {(storage.shared ?? []).map((s) => (
                          <li key={s.name} className={css.listItem}><span className={css.mono}>{s.name}</span><span className={css.muted}>{formatBytes(s.bytes, locale)}</span></li>
                        ))}
                      </ul>
                    </>
                  )}
                </div>
              )}
            </>
          )}
          <div className={css.storageSection}>
            <h3 className={css.sectionTitle}>{t('dash.lifecycle.retentionTitle')}</h3>
            {retentionError !== undefined && retention === undefined && (
              <div className={css.banner + ' ' + css.bannerDanger} role="alert">
                <span>{t('dash.lifecycle.retentionUnavailable', { error: t(dashboardErrorKey(retentionError)) })}</span>
                <button type="button" className={css.button} onClick={() => setReload((x) => x + 1)}>{t('dash.retry')}</button>
              </div>
            )}
            {retention !== undefined && (
              <>
                <div className={css.retentionInfo}>
                  <span>{retentionConfigured && retentionDays !== null ? t('dash.lifecycle.retentionDays', { days: formatNumber(retentionDays, locale) }) : t('dash.lifecycle.retentionNotConfigured')}</span>
                  {selection?.cutoff !== undefined && selection.cutoff !== null && <span>{t('dash.lifecycle.retentionCutoff', { time: formatDateTime(selection.cutoff, locale) ?? String(selection.cutoff) })}</span>}
                </div>
                <div className={css.retentionForm}>
                  <label className={css.field}>
                    <span className={css.fieldLabel}>{t('dash.lifecycle.retentionInput')}</span>
                    <input className={css.input} type="number" min={1} max={3650} step={1} inputMode="numeric" value={daysInput}
                      onChange={(e) => { setDaysInput(e.target.value); setDaysTouched(true) }} aria-label={t('dash.lifecycle.retentionInput')} />
                  </label>
                  <button type="button" className={css.buttonPrimary + ' ' + css.button} disabled={busy !== undefined} onClick={() => { void saveRetention() }}>{busy === 'save' ? t('dash.lifecycle.mutating') : t('dash.lifecycle.retentionSave')}</button>
                  <button type="button" className={css.button} disabled={busy !== undefined} onClick={() => { void dryRun() }}>{busy === 'dry' ? t('dash.lifecycle.mutating') : t('dash.lifecycle.retentionDryRun')}</button>
                  <button type="button" className={css.buttonDanger + ' ' + css.button} disabled={busy !== undefined || candidates.length === 0} onClick={() => setConfirmApply(true)}>{t('dash.lifecycle.retentionConfirm')}</button>
                </div>
                {feedback !== undefined && (
                  <p className={feedback.kind === 'error' ? css.errorText : feedback.kind === 'success' ? css.successText : css.sectionSub} role={feedback.kind === 'error' ? 'alert' : 'status'}>{feedback.text}</p>
                )}
                {confirmApply && (
                  <div className={css.banner + ' ' + css.bannerWarn} role="alertdialog" aria-label={t('dash.lifecycle.retentionConfirmTitle')}>
                    <div className={css.stack}>
                      <strong>{t('dash.lifecycle.retentionConfirmTitle')}</strong>
                      <span>{t('dash.lifecycle.retentionConfirmNote', { count: formatNumber(candidates.length, locale), bytes: formatBytes(candidateBytes, locale) })}</span>
                      <div className={css.inlineActions}>
                        <button type="button" className={css.buttonDanger + ' ' + css.button} disabled={busy !== undefined} onClick={() => { void applyRetention() }}>{busy === 'apply' ? t('dash.lifecycle.mutating') : t('dash.confirm')}</button>
                        <button type="button" className={css.button} disabled={busy !== undefined} onClick={() => setConfirmApply(false)}>{t('dash.cancel')}</button>
                      </div>
                    </div>
                  </div>
                )}
                <h4 className={css.sectionTitle}>{t('dash.lifecycle.retentionCandidates', { count: formatNumber(candidates.length, locale) })}</h4>
                {candidates.length === 0 ? <p className={css.muted}>{t('dash.lifecycle.retentionNone')}</p> : (
                  <ul className={css.list}>
                    {candidates.map((c) => (
                      <li key={c.teamId} className={css.listItem}>
                        <div className={css.listMain}>
                          <div className={css.listTitleLine}><span className={css.listTitle}>{c.name}</span><span className={css.pill} data-tone="danger">{t('dash.lifecycle.state.trash')}</span></div>
                          <div className={css.listMeta}>
                            <span>{t('dash.lifecycle.retentionDays', { days: formatNumber(c.ageDays ?? 0, locale) })}</span>
                            <span>{formatBytes(c.bytes, locale)}</span>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                <div className={css.listMeta}>
                  <span>{t('dash.lifecycle.retentionSkipPinned', { count: skipped.pinned.length })}</span>
                  <span>{t('dash.lifecycle.retentionSkipActive', { count: skipped.active.length })}</span>
                  <span>{t('dash.lifecycle.retentionSkipFresh', { count: skipped.notExpired.length })}</span>
                </div>
              </>
            )}
          </div>
        </div>
        <div className={css.dialogFoot}>
          <button type="button" className={css.button} onClick={onClose}>{t('dash.close')}</button>
        </div>
      </div>
    </div>
  )
}
