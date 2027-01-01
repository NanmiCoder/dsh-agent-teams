/** Recorded run reports, observational comparison and advisory scorecards. Exports are real downloads; PDF is a browser print document only. */
import { useEffect, useId, useMemo, useState } from 'react'
import css from './V05Surfaces.module.css'
import { fetchReportComparison, fetchReportComparisonRender, fetchReportRender, fetchScorecards, fetchScorecardsRender, fetchReportView, type ReportRenderEnvelope, type ReportViewDocument, type RunComparisonV05, type ScorecardsV05 } from './v05-api.ts'
import { assessmentText, boundedJson, buildReportPrintDocument, compareOutcomeText, costValueText, downloadTextFile, formatDateTime, formatDurationMs, formatMetricDelta, formatMetricValue, formatNumber, formatUsd, intlLocale, list, memberStatusText, metricDirectionText, num, printHtmlDocument, priorityText, rec, runStatusText, safeFileSlug, severityText, taskKindText, taskStatusText, text, v05ErrorText, verdictTextV05 } from './v05-model.ts'
import { v05HasMessage, v05Translator } from './v05-locales.ts'

export interface ReportTeamOption { readonly teamId: string; readonly name: string; readonly state?: string }
export interface ReportsPanelProps { readonly workspaceSessionId: string; readonly teamId: string; readonly teamName?: string; readonly lifecycleState: string; readonly teams?: readonly ReportTeamOption[]; readonly locale: string }
type ReportMode = 'run' | 'compare' | 'scorecards'
type Loaded = { readonly mode: 'run'; readonly envelope: ReportRenderEnvelope } | { readonly mode: 'compare'; readonly envelope: ReportRenderEnvelope & { readonly report?: RunComparisonV05 } } | { readonly mode: 'scorecards'; readonly envelope: ReportRenderEnvelope & { readonly report?: ScorecardsV05 } }
type Notice = { readonly tone: 'info' | 'error'; readonly text: string }

function Kpi({ label, value, hint, name }: { readonly label: string; readonly value: string; readonly hint?: string; readonly name?: string }) {
  return <div className={css.kpiCard} data-rep-kpi={name}><span className={css.kpiLabel}>{label}</span><strong className={css.kpiValue}>{value}</strong>{hint !== undefined && hint !== '' && <span className={css.kpiHint}>{hint}</span>}</div>
}

function RunReportBody({ report, locale, teamName, digest, pdfNote, generatedAtMs }: { readonly report: unknown; readonly locale: string; readonly teamName?: string; readonly digest?: { readonly value?: string }; readonly pdfNote?: string; readonly generatedAtMs?: number }) {
  const tr = v05Translator(locale); const r = rec(report); const run = rec(r.run); const template = rec(run.template); const timeline = rec(r.timeline)
  const tasks = rec(r.tasks); const counts = rec(tasks.counts); const members = rec(r.members); const memberItems = list(members.items); const memberCounts = rec(members.counts)
  const usage = rec(r.usage); const est = rec(usage.estimated); const actual = rec(usage.actual); const actualTotal = rec(actual.total); const estCost = rec(est.cost); const actualCost = rec(actualTotal.cost)
  const estTokens = rec(est.tokens); const actualTokens = rec(actualTotal.tokens)
  const completed = num(counts.completed); const failed = num(counts.failed); const cancelled = num(counts.cancelled)
  const open = counts.open !== undefined ? num(counts.open) : ['pending', 'claimed', 'inProgress', 'blocked', 'ready'].reduce((sum, key) => sum + num(counts[key]), 0)
  const totalTasks = counts.total !== undefined ? num(counts.total) : list(tasks.items).length > 0 ? list(tasks.items).length : open + completed + failed + cancelled
  const risks = list(rec(r.openRisks).items); const next = list(rec(r.nextSteps).items); const limitations = list(r.limitations).filter((x): x is string => typeof x === 'string'); const caveats = list(usage.caveats)
  const memberTotal = memberCounts.total !== undefined ? num(memberCounts.total) : memberCounts.count !== undefined ? num(memberCounts.count) : memberItems.length
  const duration = formatDurationMs(typeof timeline.durationMs === 'number' ? timeline.durationMs : null, locale)
  const generated = formatDateTime(typeof timeline.generatedAtMs === 'number' ? timeline.generatedAtMs : generatedAtMs, locale)
  const costEstimate = estCost.usdValue !== null && estCost.usdValue !== undefined && estCost.complete === true ? formatUsd(num(estCost.usdValue), locale) : tr('rep.usage.noCost')
  const costActual = actualCost.usdValue !== null && actualCost.usdValue !== undefined && actualCost.complete === true && actualCost.ratesConfigured === true ? formatUsd(num(actualCost.usdValue), locale) : tr('rep.usage.noCost')
  const taskItems = list(tasks.items)
  const usageRows: readonly { readonly scope: string; readonly breakdown: ReturnType<typeof rec> }[] = [
    { scope: tr('rep.usage.scope.estimated'), breakdown: est },
    { scope: tr('rep.usage.scope.actualTotal'), breakdown: actualTotal },
    { scope: tr('rep.usage.scope.host'), breakdown: rec(actual.host) },
    { scope: tr('rep.usage.scope.provider'), breakdown: rec(actual.provider) },
    { scope: tr('rep.usage.scope.unverified'), breakdown: rec(actual.unverified) },
  ].filter(row => Object.keys(row.breakdown).length > 0)
  return <div className={css.reportBody} data-rep-report="run">
    <section className={css.reportHero}>
      <div><span className={css.eyebrow}>{tr('rep.mode.run')}</span><h4 className={css.reportTitle}>{text(run.name, teamName ?? tr('rep.title'))}</h4>{text(run.objective) !== '' && <p className={css.subtitle}>{text(run.objective)}</p>}</div>
      <div className={css.inlineActions}><span className={css.pill} data-tone={r.status === 'halted' ? 'warn' : 'info'} data-rep-run-status>{runStatusText(locale, r.status)}</span>{text(run.branch) !== '' && <span className={css.tag}>{text(run.branch)}</span>}</div>
    </section>
    <div className={css.kpiGrid}>
      <Kpi name="completed" label={tr('rep.kpi.completed')} value={formatNumber(completed, locale)} /><Kpi name="failed" label={tr('rep.kpi.failed')} value={formatNumber(failed, locale)} /><Kpi name="open" label={tr('rep.kpi.open')} value={formatNumber(open, locale)} /><Kpi name="members" label={tr('rep.kpi.members')} value={formatNumber(memberTotal, locale)} /><Kpi name="risks" label={tr('rep.kpi.risks')} value={formatNumber(risks.length, locale)} /><Kpi name="estimated-tokens" label={tr('rep.kpi.tokensEst')} value={est.totalTokens === undefined ? '—' : formatNumber(num(est.totalTokens), locale)} /><Kpi name="actual-tokens" label={tr('rep.kpi.tokensActual')} value={actualTotal.totalTokens === undefined ? '—' : formatNumber(num(actualTotal.totalTokens), locale)} />
    </div>
    <div className={css.reportGrid}>
      <section className={css.reportCard}><h5>{tr('rep.run.summary')}</h5><dl className={css.viewerFacts}>
        <div><dt>{tr('rep.run.name')}</dt><dd>{text(run.name, teamName ?? '—')}</dd></div><div><dt>{tr('rep.run.id')}</dt><dd>{text(run.id, '—')}</dd></div><div><dt>{tr('rep.run.branch')}</dt><dd>{text(run.branch, '—')}</dd></div><div><dt>{tr('rep.run.template')}</dt><dd>{text(template.name, '—')}{template.version !== undefined && template.version !== null && <span> · v{text(template.version)}</span>}</dd></div><div><dt>{tr('rep.run.generatedAt')}</dt><dd>{generated}</dd></div><div><dt>{tr('rep.run.duration')}</dt><dd>{duration}</dd></div>
      </dl>{digest?.value !== undefined && <div className={css.digestLine}><span>{tr('rep.digest')}</span><code title={digest.value}>{digest.value.slice(0, 20)}…</code></div>}<button type="button" className={css.inlineLink} onClick={() => { void navigator.clipboard?.writeText(digest?.value ?? '') }} hidden={digest?.value === undefined}>{tr('copy')}</button></section>
      <section className={css.reportCard}><h5>{tr('rep.run.members')}</h5>{memberItems.length === 0 ? <p className={css.hint}>—</p> : <div className={css.tableScroll}><table className={css.reportTable}><thead><tr><th>{tr('rep.col.name')}</th><th>{tr('rep.col.role')}</th><th>{tr('rep.col.model')}</th><th>{tr('rep.col.status')}</th><th>{tr('rep.col.flags')}</th></tr></thead><tbody>{memberItems.map((item, index) => { const m = rec(item); return <tr key={index} data-rep-member={text(m.name)}><td>{text(m.name, '—')}</td><td>{text(m.role, '—')}</td><td>{[text(m.provider), text(m.model)].filter(Boolean).join(' / ') || '—'}</td><td>{memberStatusText(locale, m.status)}</td><td>{m.fallbackActive === true && <span className={css.pill} data-tone="warn">{tr('rep.flag.fallback')}</span>} {m.hasRecordedError === true && <span className={css.pill} data-tone="danger">{tr('rep.flag.error')}</span>}</td></tr> })}</tbody></table></div>}</section>
    </div>
    <section className={css.reportCard}><h5>{tr('rep.run.tasks')} <span className={css.mutedCount}>· {formatNumber(totalTasks, locale)}</span></h5><div className={css.tableScroll}><table className={css.reportTable} data-rep-tasks><thead><tr><th>{tr('rep.col.id')}</th><th>{tr('rep.col.subject')}</th><th>{tr('rep.col.kind')}</th><th>{tr('rep.col.assignee')}</th><th>{tr('rep.col.status')}</th><th>{tr('rep.col.attempt')}</th><th>{tr('rep.col.verdict')}</th></tr></thead><tbody>{taskItems.length === 0 ? <tr><td colSpan={7}>—</td></tr> : taskItems.map((item, index) => { const task = rec(item); return <tr key={index}><td><code>{text(task.id, '—')}</code></td><td>{text(task.subject, '—')}</td><td>{taskKindText(locale, task.kind)}</td><td>{text(task.assignee, '—')}</td><td>{taskStatusText(locale, task.status)}</td><td>{task.attempts !== undefined ? String(task.attempts) : task.attempt !== undefined ? String(task.attempt) : '—'}</td><td>{verdictTextV05(locale, task.verdict)}</td></tr> })}</tbody></table></div></section>
    <section className={css.reportCard}><h5>{tr('rep.run.usage')}</h5>{text(usage.costNotice) !== '' && <p className={css.notice}>{text(usage.costNotice)}</p>}<p className={css.hint}>{tr('rep.usage.notice')}</p><div className={css.tableScroll}><table className={css.reportTable} data-rep-usage><thead><tr><th>{tr('rep.usage.scope')}</th><th>{tr('rep.usage.requests')}</th><th>{tr('rep.usage.input')}</th><th>{tr('rep.usage.output')}</th><th>{tr('rep.usage.cacheRead')}</th><th>{tr('rep.usage.cacheWrite')}</th><th>{tr('rep.usage.totalTokens')}</th><th>{tr('rep.usage.priced')}</th><th>{tr('rep.usage.unpriced')}</th><th>{tr('rep.usage.costUsd')}</th></tr></thead><tbody>{usageRows.map((row, index) => { const b = row.breakdown; const tokens = rec(b.tokens); const cost = rec(b.cost); return <tr key={index}><td>{row.scope}</td><td>{formatNumber(num(b.requestCount), locale)}</td><td>{formatNumber(num(tokens.input), locale)}</td><td>{formatNumber(num(tokens.output), locale)}</td><td>{formatNumber(num(tokens.cacheRead), locale)}</td><td>{formatNumber(num(tokens.cacheWrite), locale)}</td><td>{formatNumber(num(b.totalTokens), locale)}</td><td>{formatNumber(num(b.pricedTokens), locale)}</td><td>{formatNumber(num(b.unpricedTokens), locale)}</td><td>{cost.usdValue !== null && cost.usdValue !== undefined && cost.complete === true ? formatUsd(num(cost.usdValue), locale) : '—'}{index === 2 && actualCost.usdValue !== null && actualCost.usdValue !== undefined && actualCost.complete === true && actualCost.ratesConfigured === true && <span className={css.kpiHint}> {tr('rep.usage.actualTotal')}: {costActual}</span>}</td></tr> })}</tbody></table></div>{list(usage.caveats).length > 0 && <ul className={css.caveatList}>{list(usage.caveats).map((item, index) => <li key={index}>{text(rec(item).message)}</li>)}</ul>}</section>
    <div className={css.reportGrid}>
      <section className={css.reportCard}><h5>{tr('rep.run.risks')}</h5>{risks.length === 0 ? <p className={css.hint}>{tr('rep.run.risksNone')}</p> : <ul className={css.reportList}>{risks.map((item, index) => { const risk = rec(item); return <li key={index}><span className={css.pill} data-tone={risk.severity === 'high' ? 'danger' : risk.severity === 'medium' ? 'warn' : 'info'}>{severityText(locale, risk.severity)}</span> <span>{text(risk.message, text(risk.code))}</span></li> })}</ul>}</section>
      <section className={css.reportCard}><h5>{tr('rep.run.next')}</h5>{next.length === 0 ? <p className={css.hint}>{tr('rep.run.nextNone')}</p> : <ul className={css.reportList}>{next.map((item, index) => { const step = rec(item); return <li key={index}><span className={css.pill} data-tone="info">{priorityText(locale, step.priority)}</span> <span><code>{text(step.action, '—')}</code> — {text(step.message)}</span></li> })}</ul>}</section>
    </div>
    {limitations.length > 0 && <section className={css.reportCard}><h5>{tr('rep.limitations')}</h5><ul className={css.caveatList}>{limitations.map((item, index) => <li key={index}>{item}</li>)}</ul></section>}
    <p className={css.pdfNote} data-rep-pdf-note>{pdfNote !== undefined && pdfNote !== '' ? pdfNote : tr('rep.actions.pdfHint')}</p>
    <details className={css.rawDetails} data-rep-raw><summary>{tr('rp.showDetails')}</summary><pre className={css.previewText}>{boundedJson(report, 12000).text}</pre></details>
  </div>
}

function CompareBody({ report, locale }: { readonly report: RunComparisonV05; readonly locale: string }) {
  const tr = v05Translator(locale); const r = report as unknown as Record<string, unknown>; const comparability = rec(r.taskComparability); const metrics = Array.isArray(report.metrics) ? report.metrics : []; const caveats = Array.isArray(report.caveats) ? report.caveats : []
  const metricLabel = (metric: { readonly key: string; readonly label: string }): string => { const key = 'cmp.metric.' + metric.key; return v05HasMessage(key) ? tr(key) : metric.label }
  return <div className={css.reportBody} data-rep-report="compare">
    <section className={css.reportHero}><div><span className={css.eyebrow}>{tr('cmp.run')}</span><h4 className={css.reportTitle}>{tr('cmp.outcome')}: {compareOutcomeText(locale, report.outcome)}</h4><p className={css.subtitle}>{report.notice}</p></div><span className={css.pill} data-tone={report.outcome === 'regressed' ? 'danger' : report.outcome === 'improved' ? 'success' : 'warn'} data-rep-outcome={report.outcome}>{compareOutcomeText(locale, report.outcome)}</span></section>
    <section className={css.reportCard}><h5>{tr('cmp.taskComparability')}</h5><p>{comparability.comparable === true ? tr('cmp.comparable', { matched: num(comparability.matched) }) : tr('cmp.incomparable', { reason: text(comparability.reason, '—') })}</p>
      {list(comparability.onlyBaseline).length > 0 && <p><span className={css.label}>{tr('cmp.onlyBaseline')}:</span> {list(comparability.onlyBaseline).map(value => text(value)).join(', ')}</p>}{list(comparability.onlyCandidate).length > 0 && <p><span className={css.label}>{tr('cmp.onlyCandidate')}:</span> {list(comparability.onlyCandidate).map(value => text(value)).join(', ')}</p>}
      <h6>{tr('cmp.statusChanges')}</h6>{list(comparability.statusChanges).length === 0 ? <p className={css.hint}>{tr('cmp.noStatusChanges')}</p> : <div className={css.tableScroll}><table className={css.reportTable}><thead><tr><th>{tr('rep.col.id')}</th><th>{tr('rep.col.subject')}</th><th>{tr('cmp.before')}</th><th>{tr('cmp.after')}</th></tr></thead><tbody>{list(comparability.statusChanges).map((item, index) => { const c = rec(item); return <tr key={index}><td><code>{text(c.taskId)}</code></td><td>{text(c.subject)}</td><td>{taskStatusText(locale, c.before)}</td><td>{taskStatusText(locale, c.after)} <span className={css.pill} data-tone={c.assessment === 'improved' ? 'success' : c.assessment === 'regressed' ? 'danger' : 'info'}>{assessmentText(locale, c.assessment)}</span></td></tr> })}</tbody></table></div>}</section>
    <section className={css.reportCard}><h5>{tr('cmp.metric')}</h5><div className={css.tableScroll}><table className={css.reportTable} data-rep-metrics><thead><tr><th>{tr('cmp.metric')}</th><th>{tr('cmp.baseline')}</th><th>{tr('cmp.candidate')}</th><th>{tr('cmp.delta')}</th><th>{tr('cmp.direction')}</th><th>{tr('cmp.assessment')}</th></tr></thead><tbody>{metrics.map((metric, index) => <tr key={index} data-metric={metric.key}><td>{metricLabel(metric)}</td><td>{formatMetricValue(metric.baseline, metric.unit, locale)}</td><td>{formatMetricValue(metric.candidate, metric.unit, locale)}</td><td>{formatMetricDelta(metric.delta, metric.unit, locale)}</td><td>{metricDirectionText(locale, metric.direction)}</td><td><span className={css.pill} data-tone={metric.assessment === 'improved' ? 'success' : metric.assessment === 'regressed' ? 'danger' : 'info'}>{assessmentText(locale, metric.assessment)}</span></td></tr>)}</tbody></table></div></section>
    {caveats.length > 0 && <section className={css.reportCard}><h5>{tr('cmp.caveats')}</h5><ul className={css.caveatList}>{caveats.map((item, index) => <li key={index}>{item}</li>)}</ul></section>}
    <details className={css.rawDetails} data-rep-raw><summary>{tr('rp.showDetails')}</summary><pre className={css.previewText}>{boundedJson(report, 14000).text}</pre></details>
  </div>
}

function ScorecardsBody({ report, locale }: { readonly report: ScorecardsV05; readonly locale: string }) {
  const tr = v05Translator(locale); const cohorts = rec(report.cohorts); const recommendations = Array.isArray(report.recommendations) ? report.recommendations : []; const limitations = Array.isArray(report.limitations) ? report.limitations : []
  const groups: readonly ('role' | 'model' | 'template')[] = ['role', 'model', 'template']; const thresholds = rec(report.thresholds)
  return <div className={css.reportBody} data-rep-report="scorecards">
    <section className={css.reportHero}><div><span className={css.eyebrow}>{tr('sc.title')}</span><h4 className={css.reportTitle}>{tr('sc.runCount', { runs: report.runCount, tasks: report.terminalTaskCount, min: report.minSamples })}</h4><p className={css.subtitle}>{report.notice}</p></div><span className={css.pill} data-tone="warn">{tr('sc.advisoryBadge')}</span></section>
    <p className={css.hint}>{tr('sc.thresholds', { low: Math.round(num(thresholds.lowCompletionRate) * (num(thresholds.lowCompletionRate) <= 1 ? 100 : 1)), high: Math.round(num(thresholds.highRetryRate) * (num(thresholds.highRetryRate) <= 1 ? 100 : 1)) })} {tr('sc.thresholdNote')}</p>
    {groups.map(group => { const rows = list(cohorts[group]); return <section key={group} className={css.reportCard} data-scorecard-group={group}><h5>{tr('sc.cohort.' + group)}</h5>{rows.length === 0 ? <p className={css.hint}>{tr('sc.col.noData')}</p> : <div className={css.tableScroll}><table className={css.reportTable}><thead><tr><th>{tr('sc.col.target')}</th><th>{tr('sc.col.samples')}</th><th>{tr('sc.col.completed')}</th><th>{tr('sc.col.failed')}</th><th>{tr('sc.col.completionRate')}</th><th>{tr('sc.col.retryRate')}</th><th>{tr('sc.col.meanDuration')}</th><th>{tr('sc.col.sufficient')}</th></tr></thead><tbody>{rows.map((item, index) => { const c = rec(item); return <tr key={index}><td>{text(c.target, '—')}</td><td>{formatNumber(num(c.samples), locale)}</td><td>{formatNumber(num(c.completed), locale)}</td><td>{formatNumber(num(c.failed), locale)}</td><td>{formatMetricValue(typeof c.completionRate === 'number' ? c.completionRate : null, 'percent', locale)}</td><td>{formatMetricValue(typeof c.retryRate === 'number' ? c.retryRate : null, 'percent', locale)}</td><td>{formatDurationMs(typeof c.meanTaskDurationMs === 'number' ? c.meanTaskDurationMs : null, locale)}</td><td>{c.sufficientSamples === true ? tr('sc.sufficient') : <span className={css.pill} data-tone="warn">{tr('sc.insufficient')}</span>}</td></tr> })}</tbody></table></div>}</section> })}
    <section className={css.reportCard}><h5>{tr('sc.recommendations')}</h5>{recommendations.length === 0 ? <p className={css.hint}>{tr('sc.recommendations.none')}</p> : <div className={css.items}>{recommendations.map((item, index) => <article key={index} className={css.item}><div className={css.itemHead}><strong>{text(item.id)}</strong><span className={css.pill} data-tone="info">{text(item.scope)} · {text(item.target)}</span></div><p><span className={css.label}>{tr('sc.reason')}:</span> {item.reason}</p><p><span className={css.label}>{tr('sc.suggested')}:</span> {item.suggestedAction}</p><p className={css.hint}>{tr('sc.advisoryBadge')} · {formatNumber(num(item.samples), locale)}</p></article>)}</div>}</section>
    {limitations.length > 0 && <section className={css.reportCard}><h5>{tr('rep.limitations')}</h5><ul className={css.caveatList}>{limitations.map((item, index) => <li key={index}>{item}</li>)}</ul></section>}
    <details className={css.rawDetails} data-rep-raw><summary>{tr('rp.showDetails')}</summary><pre className={css.previewText}>{boundedJson(report, 14000).text}</pre></details>
  </div>
}

export function ReportsPanel({ workspaceSessionId, teamId, teamName, lifecycleState, teams, locale }: ReportsPanelProps) {
  void lifecycleState
  const tr = v05Translator(locale); const baseId = useId()
  const options: readonly ReportTeamOption[] = useMemo(() => { const result: ReportTeamOption[] = []; const seen = new Set<string>(); for (const item of teams ?? []) { if (typeof item.teamId === 'string' && item.teamId !== '' && !seen.has(item.teamId)) { seen.add(item.teamId); result.push(item) } } if (!seen.has(teamId)) result.unshift({ teamId, name: teamName ?? teamId }); return result }, [teams, teamId, teamName])
  const [mode, setMode] = useState<ReportMode>('run')
  const [baselineId, setBaselineId] = useState<string>(() => options.find(option => option.teamId !== teamId)?.teamId ?? '')
  const [candidateId, setCandidateId] = useState<string>(teamId)
  const [minSamplesText, setMinSamplesText] = useState('5')
  useEffect(() => { setCandidateId(teamId); setBaselineId(previous => previous !== '' && previous !== teamId && options.some(option => option.teamId === previous) ? previous : options.find(option => option.teamId !== teamId)?.teamId ?? '') }, [teamId, options])
  const parsedMin = Number(minSamplesText); const minSamples = Number.isInteger(parsedMin) && parsedMin >= 1 && parsedMin <= 100 ? parsedMin : 5
  const [nonce, setNonce] = useState(0); const [loaded, setLoaded] = useState<Loaded | undefined>(undefined); const [loading, setLoading] = useState(true); const [error, setError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState<'json' | 'markdown' | 'pdf' | undefined>(undefined); const [notice, setNotice] = useState<Notice | undefined>(undefined)
  const [validation, setValidation] = useState<string | undefined>(undefined)
  const baselineName = options.find(option => option.teamId === baselineId)?.name ?? baselineId; const candidateName = options.find(option => option.teamId === candidateId)?.name ?? candidateId
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError(undefined); setValidation(undefined)
    if (mode === 'run') { fetchReportRender(workspaceSessionId, teamId, 'json', { signal: controller.signal }).then(envelope => { if (!controller.signal.aborted) { setLoaded({ mode: 'run', envelope }); setLoading(false) } }).catch((reason: unknown) => { if (!controller.signal.aborted) { setError(v05ErrorText(reason, locale)); setLoading(false) } }) }
    else if (mode === 'compare') {
      if (baselineId === '' || candidateId === '' || baselineId === candidateId) { setValidation(baselineId === '' || candidateId === '' ? tr('cmp.needTwo') : tr('cmp.same')); setLoaded(undefined); setLoading(false); return () => controller.abort() }
      fetchReportComparison(workspaceSessionId, baselineId, candidateId, { baselineLabel: baselineName, candidateLabel: candidateName, signal: controller.signal }).then(envelope => { if (!controller.signal.aborted) { setLoaded({ mode: 'compare', envelope: envelope as unknown as Extract<Loaded, { mode: 'compare' }>['envelope'] }); setLoading(false) } }).catch((reason: unknown) => { if (!controller.signal.aborted) { setError(v05ErrorText(reason, locale)); setLoading(false) } })
    } else { fetchScorecards(workspaceSessionId, { minSamples, signal: controller.signal }).then(envelope => { if (!controller.signal.aborted) { setLoaded({ mode: 'scorecards', envelope: envelope as unknown as Extract<Loaded, { mode: 'scorecards' }>['envelope'] }); setLoading(false) } }).catch((reason: unknown) => { if (!controller.signal.aborted) { setError(v05ErrorText(reason, locale)); setLoading(false) } }) }
    return () => controller.abort()
  }, [workspaceSessionId, teamId, mode, baselineId, candidateId, baselineName, candidateName, minSamples, nonce, locale])
  function switchMode(next: ReportMode): void { setMode(next); setLoaded(undefined); setError(undefined); setNotice(undefined); setValidation(undefined) }
  async function exportReport(format: 'json' | 'markdown'): Promise<void> {
    if (busy !== undefined || validation !== undefined) return
    setBusy(format); setNotice(undefined); setError(undefined)
    try {
      let envelope: ReportRenderEnvelope
      if (mode === 'run') envelope = await fetchReportRender(workspaceSessionId, teamId, 'export')
      else if (mode === 'compare') envelope = await fetchReportComparisonRender(workspaceSessionId, baselineId, candidateId, 'export', { baselineLabel: baselineName, candidateLabel: candidateName })
      else envelope = await fetchScorecardsRender(workspaceSessionId, 'export', { minSamples })
      let content: string | undefined; let contentType: string
      if (format === 'json') { content = envelope.exports?.json ?? (envelope.report !== undefined ? JSON.stringify(envelope.report, null, 2) : undefined); contentType = 'application/json;charset=utf-8' }
      else { content = envelope.exports?.markdown ?? envelope.markdown; contentType = 'text/markdown;charset=utf-8' }
      if (typeof content !== 'string' || content === '') throw Object.assign(new Error('empty export'), { code: 'invalid' })
      const extension = format === 'json' ? 'json' : 'md'
      const fileName = safeFileSlug(mode === 'run' ? candidateName : mode, 'agent-teams') + '-report.' + extension
      downloadTextFile(fileName, content, contentType); setNotice({ tone: 'info', text: tr('rep.actions.exported', { name: fileName }) })
    } catch (reason: unknown) { setNotice({ tone: 'error', text: v05ErrorText(reason, locale) }) } finally { setBusy(undefined) }
  }
  async function printReport(): Promise<void> {
    if (busy !== undefined) return
    setBusy('pdf'); setNotice(undefined); setError(undefined); setPrinting(true)
    try {
      let envelope: ReportRenderEnvelope & { readonly view?: ReportViewDocument }
      if (mode === 'run') envelope = await fetchReportView(workspaceSessionId, teamId)
      else if (mode === 'compare') envelope = await fetchReportComparisonRender(workspaceSessionId, baselineId, candidateId, 'view', { baselineLabel: baselineName, candidateLabel: candidateName })
      else envelope = await fetchScorecardsRender(workspaceSessionId, 'view', { minSamples })
      const view = envelope.view; if (view === undefined) throw Object.assign(new Error('missing view'), { code: 'invalid' })
      const html = buildReportPrintDocument(view, locale, envelope.generatedAtMs); printHtmlDocument(html); setNotice({ tone: 'info', text: tr('rep.actions.pdfHint') })
    } catch (reason: unknown) { setNotice({ tone: 'error', text: v05ErrorText(reason, locale) }) } finally { setBusy(undefined); setPrinting(false) }
  }
  const [printing, setPrinting] = useState(false)
  const current = loaded !== undefined && loaded.mode === mode ? loaded : undefined
  const missingCompare = options.length < 2
  return <section className={css.surface} data-panel="reports" aria-label={tr('rep.title')}>
    <header className={css.surfaceHead}><div><h3 className={css.surfaceTitle}>{tr('rep.title')}</h3><p className={css.subtitle}>{tr('rep.subtitle')}</p></div><div className={css.headActions}><button type="button" className={css.button} disabled={loading || busy !== undefined} onClick={() => setNonce(value => value + 1)} data-rep-refresh>{tr('rep.actions.refresh')}</button></div></header>
    <div className={css.reportToolbar}>
      <div className={css.segmented} role="group" aria-label={tr('rep.title')}>{([['run', 'rep.mode.run'], ['compare', 'rep.mode.compare'], ['scorecards', 'rep.mode.scorecards']] as const).map(([value, key]) => <button key={value} type="button" className={css.segment} aria-pressed={mode === value} data-active={mode === value} onClick={() => switchMode(value)} data-rep-mode-button={value}>{tr(key)}</button>)}</div>
      <div className={css.inlineActions}><button type="button" className={css.button} disabled={busy !== undefined || current === undefined || validation !== undefined} aria-busy={busy === 'json'} onClick={() => { void exportReport('json') }} data-rep-export="json">{busy === 'json' ? tr('loading') : tr('rep.actions.json')}</button><button type="button" className={css.button} disabled={busy !== undefined || current === undefined || validation !== undefined} aria-busy={busy === 'markdown'} onClick={() => { void exportReport('markdown') }} data-rep-export="markdown">{busy === 'markdown' ? tr('loading') : tr('rep.actions.markdown')}</button><button type="button" className={css.button} disabled={busy !== undefined || current === undefined || validation !== undefined} aria-busy={busy === 'pdf' || printing} onClick={() => { void printReport() }} data-rep-export="pdf">{printing ? tr('rep.actions.printing') : tr('rep.actions.pdf')}</button></div>
    </div>
    <p className={css.hint}>{tr('rep.actions.pdfHint')}</p>
    {notice !== undefined && <p className={notice.tone === 'error' ? css.errorAlert : css.success} role={notice.tone === 'error' ? 'alert' : 'status'} data-rep-notice>{notice.text}</p>}
    {mode === 'compare' && <div className={css.comparePickers} data-rep-compare-controls>
      <label className={css.field}><span className={css.label}>{tr('cmp.baseline')}</span><select className={css.select} value={baselineId} onChange={event => setBaselineId(event.target.value)} data-rep-baseline disabled={missingCompare}>{options.map(option => <option key={option.teamId} value={option.teamId}>{option.name}</option>)}</select></label>
      <label className={css.field}><span className={css.label}>{tr('cmp.candidate')}</span><select className={css.select} value={candidateId} onChange={event => setCandidateId(event.target.value)} data-rep-candidate disabled={missingCompare}>{options.map(option => <option key={option.teamId} value={option.teamId}>{option.name}</option>)}</select></label>
    </div>}
    {mode === 'scorecards' && <div className={css.scorecardControls}><label className={css.field}><span className={css.label}>{tr('sc.minSamples')}</span><input className={css.input} type="number" inputMode="numeric" min={1} max={100} step={1} value={minSamplesText} onChange={event => setMinSamplesText(event.target.value)} data-rep-min-samples /></label><span className={css.hint}>{tr('sc.refresh')}</span></div>}
    {validation !== undefined ? <div className={css.empty} role="status" data-rep-validation>{validation}</div> : loading && current === undefined ? <p className={css.loading} role="status" aria-busy="true">{tr('rep.loading')}</p> : error !== undefined && current === undefined ? <div className={css.empty} role="alert" data-rep-error><strong>{tr('rep.failed', { error })}</strong><button type="button" className={css.button} onClick={() => setNonce(value => value + 1)}>{tr('retry')}</button></div> : current !== undefined && <>
      {error !== undefined && <p className={css.errorAlert} role="alert">{error}</p>}
      {current.mode === 'run' && <RunReportBody report={current.envelope.report} locale={locale} teamName={candidateName} digest={current.envelope.digest} pdfNote={current.envelope.pdf?.note} generatedAtMs={current.envelope.generatedAtMs} />}
      {current.mode === 'compare' && (current.envelope.report !== undefined ? <CompareBody report={current.envelope.report} locale={locale} /> : <div className={css.empty} data-rep-error><strong>{tr('rep.failed', { error: tr('err.invalid') })}</strong></div>)}
      {current.mode === 'scorecards' && (current.envelope.report !== undefined ? <ScorecardsBody report={current.envelope.report} locale={locale} /> : <div className={css.empty} data-rep-error><strong>{tr('rep.failed', { error: tr('err.invalid') })}</strong></div>)}
    </>}
    <p className={css.srOnly} aria-live="polite">{printing ? tr('rep.actions.printing') : ''}</p>
  </section>
}
