/** Chronological activity replay with filters, keyboard-steppable viewer, bounded paging and real text exports. */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import css from './V05Surfaces.module.css'
import { fetchReplayExport, fetchReplayPage, type ReplayEventV05, type ReplayExportFormat, type ReplayKind, type ReplayQueryV05, type ReplayResultV05 } from './v05-api.ts'
import { boundedJson, downloadTextFile, formatClock, formatDateTime, intlLocale, replayKindLabel, v05ErrorText } from './v05-model.ts'
import { v05Translator } from './v05-locales.ts'

export interface ReplayPanelProps { readonly workspaceSessionId: string; readonly teamId: string; readonly lifecycleState: string; readonly locale: string }
const KINDS: readonly ReplayKind[] = ['task', 'attempt', 'decision', 'lifecycle', 'message', 'trace']
const PAGE_LIMIT = 25
interface AppliedReplay { readonly kinds: readonly ReplayKind[]; readonly from?: number; readonly to?: number; readonly taskId?: string; readonly member?: string; readonly q?: string }
const INITIAL: AppliedReplay = { kinds: [] }
const EXPORTS: readonly ReplayExportFormat[] = ['json', 'jsonl', 'markdown']

function localDateInput(ms: number): string {
  const d = new Date(ms); const pad = (n: number): string => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes())
}
function parseLocalInput(value: string): number | undefined | null {
  if (value.trim() === '') return undefined
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms : null
}
function canonicalKinds(selected: ReadonlySet<ReplayKind>): ReplayKind[] { return KINDS.filter(kind => selected.has(kind)) }

export function ReplayPanel({ workspaceSessionId, teamId, lifecycleState, locale }: ReplayPanelProps) {
  const tr = v05Translator(locale); const baseId = useId()
  const [selectedKinds, setSelectedKinds] = useState<ReadonlySet<ReplayKind>>(new Set())
  const [fromText, setFromText] = useState(''); const [toText, setToText] = useState('')
  const [taskText, setTaskText] = useState(''); const [memberText, setMemberText] = useState(''); const [queryText, setQueryText] = useState('')
  const [applied, setApplied] = useState<AppliedReplay>(INITIAL)
  const [filterError, setFilterError] = useState<string | undefined>(undefined)
  const [offset, setOffset] = useState(0); const [nonce, setNonce] = useState(0)
  const [result, setResult] = useState<ReplayResultV05 | undefined>(undefined)
  const [loading, setLoading] = useState(true); const [error, setError] = useState<string | undefined>(undefined)
  const [step, setStep] = useState(0)
  const [exporting, setExporting] = useState<ReplayExportFormat | undefined>(undefined)
  const [exportNotice, setExportNotice] = useState<{ readonly tone: 'info' | 'error'; readonly text: string } | undefined>(undefined)
  const viewerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setSelectedKinds(new Set()); setFromText(''); setToText(''); setTaskText(''); setMemberText(''); setQueryText(''); setApplied(INITIAL); setFilterError(undefined); setOffset(0); setResult(undefined); setStep(0); setExportNotice(undefined)
  }, [workspaceSessionId, teamId])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true); setError(undefined)
    const query: ReplayQueryV05 = { ...(applied.kinds.length === 0 ? {} : { kinds: applied.kinds }), ...(applied.from === undefined ? {} : { from: applied.from }), ...(applied.to === undefined ? {} : { to: applied.to }), ...(applied.taskId === undefined ? {} : { taskId: applied.taskId }), ...(applied.member === undefined ? {} : { member: applied.member }), ...(applied.q === undefined ? {} : { q: applied.q }), limit: PAGE_LIMIT, offset, signal: controller.signal }
    fetchReplayPage(workspaceSessionId, teamId, query).then(next => {
      if (controller.signal.aborted) return
      const events = [...next.events].sort((a, b) => a.at - b.at).map((event, index) => ({ event, index }))
      const stable = events.sort((a, b) => a.event.at - b.event.at || a.index - b.index).map(item => item.event)
      setResult({ ...next, events: stable }); setStep(0); setLoading(false)
    }).catch((reason: unknown) => { if (controller.signal.aborted || (reason as { name?: string } | null)?.name === 'AbortError') return; setError(v05ErrorText(reason, locale)); setLoading(false) })
    return () => controller.abort()
  }, [workspaceSessionId, teamId, applied, offset, nonce, locale])

  const events: readonly ReplayEventV05[] = result?.events ?? []
  const currentIndex = events.length === 0 ? 0 : Math.min(Math.max(step, 0), events.length - 1)
  const current = events[currentIndex]
  const diagnosticsWarnings: readonly string[] = Array.isArray(result?.diagnostics?.warnings) ? result!.diagnostics.warnings!.filter((item): item is string => typeof item === 'string') : []
  const traceTruncated = result?.diagnostics?.trace?.truncated === true
  const readOnly = result?.readOnly ?? lifecycleState !== 'live'
  const rawData = useMemo(() => current === undefined ? undefined : boundedJson(current.data, 14000), [current])

  function toggleKind(kind: ReplayKind): void { setSelectedKinds(previous => { const next = new Set(previous); if (next.has(kind)) next.delete(kind); else next.add(kind); return next }) }
  function applyFilters(event: React.FormEvent): void {
    event.preventDefault()
    const from = parseLocalInput(fromText); const to = parseLocalInput(toText)
    if (from === null || to === null) { setFilterError(tr('rp.invalidDate')); return }
    if (from !== undefined && to !== undefined && from > to) { setFilterError(tr('rp.invalidRange')); return }
    const taskId = taskText.trim(); const member = memberText.trim(); const q = queryText.trim()
    setFilterError(undefined); setExportNotice(undefined)
    setApplied({ kinds: canonicalKinds(selectedKinds), ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }), ...(taskId === '' ? {} : { taskId }), ...(member === '' ? {} : { member }), ...(q === '' ? {} : { q }) })
    setOffset(0)
  }
  function resetFilters(): void {
    setSelectedKinds(new Set()); setFromText(''); setToText(''); setTaskText(''); setMemberText(''); setQueryText(''); setFilterError(''); setFilterError(undefined); setApplied(INITIAL); setOffset(0); setExportNotice(undefined); setNonce(value => value + 1)
  }
  function move(delta: number): void { setStep(Math.min(events.length - 1, Math.max(0, currentIndex + delta))) }
  function onViewerKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (events.length === 0) return
    if (event.key === 'ArrowLeft') { event.preventDefault(); move(-1) }
    else if (event.key === 'ArrowRight') { event.preventDefault(); move(1) }
    else if (event.key === 'Home') { event.preventDefault(); setStep(0) }
    else if (event.key === 'End') { event.preventDefault(); setStep(events.length - 1) }
  }
  async function exportReplay(format: ReplayExportFormat): Promise<void> {
    if (exporting !== undefined) return
    setExporting(format); setExportNotice(undefined)
    try {
      const download = await fetchReplayExport(workspaceSessionId, teamId, format, { ...(applied.kinds.length === 0 ? {} : { kinds: applied.kinds }), ...(applied.from === undefined ? {} : { from: applied.from }), ...(applied.to === undefined ? {} : { to: applied.to }), ...(applied.taskId === undefined ? {} : { taskId: applied.taskId }), ...(applied.member === undefined ? {} : { member: applied.member }), ...(applied.q === undefined ? {} : { q: applied.q }) })
      downloadTextFile(download.fileName, download.text, download.contentType)
      const count = download.events ?? '—'
      setExportNotice({ tone: 'info', text: download.truncated === true ? tr('rp.exportedTrunc', { events: count }) : tr('rp.exported', { name: download.fileName, events: count }) })
    } catch (reason: unknown) { setExportNotice({ tone: 'error', text: v05ErrorText(reason, locale) }) } finally { setExporting(undefined) }
  }

  return <section className={css.surface} data-panel="replay" aria-label={tr('rp.title')}>
    <header className={css.surfaceHead}><div><h3 className={css.surfaceTitle}>{tr('rp.title')}</h3><p className={css.subtitle}>{tr('rp.subtitle')}</p></div><div className={css.headActions}><button type="button" className={css.button} onClick={() => setNonce(value => value + 1)} disabled={loading} data-rp-refresh>{tr('refresh')}</button></div></header>
    {readOnly && <div className={css.readOnly} data-replay-readonly>{tr('rp.readOnly')}</div>}
    <form className={css.replayFilters} onSubmit={applyFilters} aria-label={tr('rp.applyFilters')}>
      <fieldset className={css.kindFieldset}><legend className={css.label}>{tr('rp.kindsLabel')}</legend><div className={css.kindChips}>{KINDS.map(kind => <button key={kind} type="button" className={css.kindChip} aria-pressed={selectedKinds.has(kind)} data-active={selectedKinds.has(kind)} onClick={() => toggleKind(kind)} data-rp-kind={kind}><span className={css.kindDot} aria-hidden="true" />{replayKindLabel(locale, kind)}</button>)}</div></fieldset>
      <div className={css.filterGrid}>
        <label className={css.field}><span className={css.label}>{tr('rp.from')}</span><input className={css.input} type="datetime-local" step={1} value={fromText} onChange={event => setFromText(event.target.value)} data-rp-from /></label>
        <label className={css.field}><span className={css.label}>{tr('rp.to')}</span><input className={css.input} type="datetime-local" step={1} value={toText} onChange={event => setToText(event.target.value)} data-rp-to /></label>
        <label className={css.field}><span className={css.label}>{tr('rp.taskLabel')}</span><input className={css.input} value={taskText} maxLength={80} placeholder={tr('rp.taskPlaceholder')} onChange={event => setTaskText(event.target.value)} data-rp-task /></label>
        <label className={css.field}><span className={css.label}>{tr('rp.memberLabel')}</span><input className={css.input} value={memberText} maxLength={80} placeholder={tr('rp.memberPlaceholder')} onChange={event => setMemberText(event.target.value)} data-rp-member /></label>
        <label className={css.field + ' ' + css.filterWide}><span className={css.label}>{tr('rp.queryLabel')}</span><input className={css.input} type="search" value={queryText} maxLength={200} placeholder={tr('rp.queryPlaceholder')} onChange={event => setQueryText(event.target.value)} data-rp-query /></label>
      </div>
      <p className={css.hint}>{tr('rp.dateHint')}</p>
      {filterError !== undefined && <p className={css.errorAlert} role="alert" data-rp-filter-error>{filterError}</p>}
      <div className={css.formActions}><button type="submit" className={css.buttonPrimary} data-rp-apply>{tr('rp.applyFilters')}</button><button type="button" className={css.button} onClick={resetFilters} data-rp-reset>{tr('rp.resetFilters')}</button></div>
    </form>
    <div className={css.exportBar}>
      <div className={css.exportGroup}><span className={css.label}>{tr('rp.exportLabel')}</span><div className={css.inlineActions}>{EXPORTS.map(format => <button key={format} type="button" className={css.button} onClick={() => { void exportReplay(format) }} disabled={exporting !== undefined} aria-busy={exporting === format} data-rp-export={format}>{exporting === format ? tr('rp.exporting') : tr('rp.export', { format: format === 'markdown' ? 'Markdown' : format.toUpperCase() })}</button>)}</div></div>
      <span className={css.hint}>{tr('rp.exportHint')}</span>
      {exportNotice !== undefined && <p className={exportNotice.tone === 'error' ? css.errorAlert : css.success} role={exportNotice.tone === 'error' ? 'alert' : 'status'} data-rp-export-notice>{exportNotice.text}</p>}
    </div>
    {error !== undefined && <div className={css.errorAlert} role="alert"><span data-rp-error>{error}</span><button type="button" className={css.button} onClick={() => setNonce(value => value + 1)}>{tr('retry')}</button></div>}
    {(diagnosticsWarnings.length > 0 || traceTruncated) && <div className={css.warnings} role="status" data-rp-warnings>{traceTruncated && <p>{tr('rp.traceTruncated')}</p>}{diagnosticsWarnings.map((warning, index) => <p key={index}>{warning}</p>)}</div>}
    {loading && result === undefined ? <p className={css.loading} role="status" aria-busy="true">{tr('loading')}</p> : result !== undefined && <>
      <div className={css.replaySummary}><p className={css.countLine} data-rp-results aria-live="polite">{tr('rp.results', { shown: events.length, total: result.total })}</p>{result.total > 0 && <span className={css.pill} data-tone="info" data-rp-step>{tr('rp.step', { current: events.length === 0 ? 0 : currentIndex + 1, total: events.length })}</span>}</div>
      {events.length === 0 ? (result.total === 0 ? <div className={css.empty} data-rp-empty><strong>{result.filters.q === null && result.filters.kinds === null && result.filters.from === null && result.filters.to === null && result.filters.taskId === null && result.filters.member === null ? tr('rp.empty.title') : tr('rp.noResults')}</strong>{result.filters.q === null && result.filters.kinds === null && result.filters.from === null && result.filters.to === null && result.filters.taskId === null && result.filters.member === null && <p>{tr('rp.empty.body')}</p>}</div> : <div className={css.empty} data-rp-empty><strong>{tr('rp.noResults')}</strong></div>) : <>
        <div className={css.replayLayout}>
          <ol className={css.eventList} aria-label={tr('rp.title')}>{events.map((event, index) => <li key={event.id}><button type="button" className={css.eventRow} aria-current={index === currentIndex ? 'step' : undefined} data-active={index === currentIndex} onClick={() => setStep(index)} data-rp-event={event.id} data-event-kind={event.kind}>
            <span className={css.eventRowHead}><span className={css.pill} data-tone={event.kind === 'trace' ? 'neutral' : event.kind === 'lifecycle' ? 'info' : event.kind === 'message' ? 'success' : 'neutral'}>{replayKindLabel(locale, event.kind)}</span><time className={css.monoTime} dateTime={new Date(event.at).toISOString()}>{formatClock(event.at, locale)}</time></span>
            <span className={css.eventRowSummary}>{event.summary}</span>
            <span className={css.eventRowMeta}>{event.member !== undefined && <span>{event.member}</span>}{event.taskId !== undefined && <span>{event.taskId}</span>}</span>
          </button></li>)}</ol>
          <div className={css.replayViewer} ref={viewerRef} tabIndex={0} role="region" aria-label={tr('rp.step', { current: currentIndex + 1, total: events.length })} onKeyDown={onViewerKeyDown} data-rp-viewer data-current-event={current?.id}>
            {current !== undefined && <>
              <div className={css.viewerTop}><span className={css.countLine}>{tr('rp.step', { current: currentIndex + 1, total: events.length })}</span><div className={css.stepper} role="group" aria-label={tr('rp.title')}><button type="button" className={css.button} disabled={currentIndex === 0} onClick={() => setStep(0)} aria-label={tr('rp.first')} title={tr('rp.first')} data-rp-step-first>⏮</button><button type="button" className={css.button} disabled={currentIndex === 0} onClick={() => move(-1)} aria-label={tr('rp.prev')} title={tr('rp.prev')} data-rp-step-prev>◀</button><button type="button" className={css.button} disabled={currentIndex >= events.length - 1} onClick={() => move(1)} aria-label={tr('rp.next')} title={tr('rp.next')} data-rp-step-next>▶</button><button type="button" className={css.button} disabled={currentIndex >= events.length - 1} onClick={() => setStep(events.length - 1)} aria-label={tr('rp.last')} title={tr('rp.last')} data-rp-step-last>⏭</button></div></div>
              <div className={css.viewerCard} aria-live="polite">
                <div className={css.viewerTitleRow}><span className={css.pill} data-tone="info" data-rp-current-kind={current.kind}>{replayKindLabel(locale, current.kind)}</span><code className={css.actionCode} data-rp-action>{current.action}</code></div>
                <p className={css.viewerSummary}>{current.summary}</p>
                <dl className={css.viewerFacts}><div><dt>{tr('rp.eventAt')}</dt><dd><time dateTime={new Date(current.at).toISOString()}>{formatDateTime(current.at, locale)}</time></dd></div><div><dt>{tr('rp.eventKind')}</dt><dd>{replayKindLabel(locale, current.kind)}</dd></div>{current.member !== undefined && <div><dt>{tr('rp.eventMember')}</dt><dd>{current.member}</dd></div>}{current.taskId !== undefined && <div><dt>{tr('rp.eventTask')}</dt><dd>{current.taskId}</dd></div>}{current.attempt !== undefined && <div><dt>{tr('rp.eventAttempt')}</dt><dd>{current.attempt}</dd></div>}</dl>
                <details className={css.rawDetails} data-rp-details><summary>{tr('rp.showDetails')}</summary><p className={css.hint}>{tr('rp.details')}</p>{rawData !== undefined && <><pre className={css.previewText} data-rp-json>{rawData.text}</pre>{rawData.truncated && <p className={css.hint}>{tr('rp.jsonTruncated')}</p>}</>}</details>
              </div>
            </>}
          </div>
        </div>
        <div className={css.pager}><button type="button" className={css.button} disabled={offset <= 0 || loading} onClick={() => setOffset(Math.max(0, offset - PAGE_LIMIT))} data-rp-page-prev>{tr('rp.pagePrev')}</button><span className={css.countLine}>{(result.offset + 1).toLocaleString(intlLocale(locale))}–{(result.offset + events.length).toLocaleString(intlLocale(locale))} / {result.total.toLocaleString(intlLocale(locale))}</span><button type="button" className={css.button} disabled={!result.hasMore || loading} onClick={() => setOffset(offset + PAGE_LIMIT)} data-rp-page-next>{tr('rp.pageNext')}</button></div>
      </>}
      <details className={css.diagnostics} data-rp-diagnostics><summary>{tr('rp.diagnostics')}</summary><pre className={css.previewText}>{boundedJson(result.diagnostics, 6000).text}</pre></details>
    </>}
  </section>
}
