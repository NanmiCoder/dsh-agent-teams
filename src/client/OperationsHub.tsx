/** v0.4 operations hub: owner-only approvals, integration proof, advisory insights, audit verification and file-effect recovery. */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AgentTeamsLocaleKey, AgentTeamsTranslate } from './locales.ts'
import { redactSensitiveText } from './member-observability.ts'
import theme from './ThemeTokens.module.css'
import {
  AUDIT_VERIFY_ROUTE, fetchAuditVerification, fetchInsights, fetchIntegrationDiff, fetchIntegrationDraft, fetchIntegrationQueue,
  fetchRecoverySnapshot, formatRate, formatUsd, hubErrorCategory, HubRequestError, integrateApproved, integrationItemAction, approvalBinding,
  approveIntegration, normalizeWorktreeSelector, receiptBaseline, receiptImageLabel, rollbackReceipts, selectableReceipt, shortCommit, snapshotInsights,
} from './operations-hub-view.ts'
import type {
  AgentDiff, ApprovalBinding, AuditVerificationEnvelope, HubFetch, HubScope, InsightsCost, InsightsEvidence, InsightsReport, InsightsResult,
  PullRequestDraft, QueueItem, QueueStatus, RecoveryReceipt, RecoveryRollbackResult, RecoveryScope, RecoverySnapshot,
} from './operations-hub-view.ts'
import css from './OperationsHub.module.css'

type TFn = AgentTeamsTranslate
const K = (key: string): AgentTeamsLocaleKey => key as AgentTeamsLocaleKey
const DEFAULT_HUB_POLL_MS = 8000
const FINAL_QUEUE: readonly QueueStatus[] = ['integrated', 'withdrawn']
const PROOF_ACTIONS: readonly QueueStatus[] = ['queued', 'proof_ready', 'conflicted', 'checks_failed', 'nothing_to_integrate', 'stale', 'integration_failed']

function formatWhen(value: string | number | undefined | null): string {
  if (value === undefined || value === null || value === '') return '—'
  const date = new Date(value); if (Number.isNaN(date.getTime())) return redactSensitiveText(String(value), 64)
  return date.toLocaleString()
}
function count(value: number): string { return Number.isFinite(value) ? value.toLocaleString() : '—' }
const WORKTREE_ERROR_TITLES: Record<string, string> = { worktree_not_found: 'hub.recovery.scope.error.not_found', worktree_not_active: 'hub.recovery.scope.error.unavailable', worktree_checkout_unavailable: 'hub.recovery.scope.error.unavailable', worktree_record_unavailable: 'hub.recovery.scope.error.unavailable', worktree_boundary_violation: 'hub.recovery.scope.error.refused', worktree_record_invalid: 'hub.recovery.scope.error.refused' }
function errorText(error: unknown, t: TFn): { title: string; detail: string; code: string } {
  const e = error instanceof HubRequestError ? error : new HubRequestError('request_failed', 'Operations request failed')
  const mapped = WORKTREE_ERROR_TITLES[e.code]
  return { title: t(K(mapped ?? 'hub.error.' + hubErrorCategory(e))), detail: redactSensitiveText(e.message, 220), code: e.code }
}
function feedbackError(error: unknown, t: TFn): Feedback { return { tone: 'error', ...errorText(error, t) } }
interface Feedback { tone: 'success' | 'error' | 'info'; message?: string; title?: string; detail?: string; code?: string }

interface ResourceState<T> { data: T | null; error: HubRequestError | null; loading: boolean; refreshing: boolean; loadedAt: number | null }
interface Resource<T> extends ResourceState<T> { retry: () => void }
/** Abortable, single-flight polling with last-confirmed data retained on failure. Hidden documents do not poll. */
function useHubResource<T>(active: boolean, key: string, pollMs: number, loader: (signal: AbortSignal) => Promise<T>): Resource<T> {
  const loaderRef = useRef(loader); loaderRef.current = loader
  const runnerRef = useRef<{ run: (background: boolean) => Promise<void> } | null>(null)
  const [state, setState] = useState<ResourceState<T>>({ data: null, error: null, loading: active, refreshing: false, loadedAt: null })
  useEffect(() => {
    if (!active) { setState({ data: null, error: null, loading: false, refreshing: false, loadedAt: null }); return }
    let mounted = true; let inflight = false; let again = false; let controller: AbortController | null = null; let timer: ReturnType<typeof setInterval> | null = null
    setState({ data: null, error: null, loading: true, refreshing: false, loadedAt: null })
    const run = async (background: boolean): Promise<void> => {
      if (!mounted) return
      if (inflight) { if (!background) again = true; return }
      inflight = true; controller?.abort(); const ctrl = new AbortController(); controller = ctrl
      setState(s => ({ ...s, loading: !background && s.data === null, refreshing: background || s.data !== null, error: background ? s.error : null }))
      try {
        const data = await loaderRef.current(ctrl.signal)
        if (!mounted || ctrl.signal.aborted) return
        setState({ data, error: null, loading: false, refreshing: false, loadedAt: Date.now() })
      } catch (cause) {
        if (!mounted || ctrl.signal.aborted) return
        const error = cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Operations request failed')
        setState(s => ({ ...s, error, loading: false, refreshing: false }))
      } finally {
        if (controller === ctrl) { inflight = false; if (mounted && again) { again = false; void run(true) } }
      }
    }
    runnerRef.current = { run: (background: boolean) => run(background) }; void run(false)
    if (pollMs > 0) {
      timer = setInterval(() => { if (document.visibilityState !== 'hidden') void run(true) }, Math.max(500, pollMs))
      document.addEventListener('visibilitychange', onVisible)
    }
    function onVisible(): void { if (document.visibilityState === 'visible') void run(true) }
    return () => { mounted = false; runnerRef.current = null; if (timer !== null) clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); controller?.abort() }
  }, [active, key, pollMs])
  const retry = useCallback(() => { void runnerRef.current?.run(false) }, [])
  return { ...state, retry }
}

function Loading ({ t, what }: { t: TFn; what: string }): ReactNode {
  return <div className={css.loading} role="status"><span className={css.spinner} aria-hidden="true" /><span>{t(K('hub.loading'), { section: t(K(what)) })}</span></div>
}
function FeedbackView({ value, t, focusRef }: { value: Feedback | null; t: TFn; focusRef?: React.RefObject<HTMLDivElement> }): ReactNode {
  if (!value) return null
  return <div ref={focusRef} tabIndex={-1} className={value.tone === 'error' ? css.feedbackError : value.tone === 'success' ? css.feedbackOk : css.feedbackInfo} role={value.tone === 'error' ? 'alert' : 'status'} data-hub-feedback={value.tone} data-hub-error-code={value.code}>
    {value.title ? <strong>{value.title}</strong> : null}{value.title && value.message ? <span> {value.message}</span> : null}{!value.title ? value.message : null}
    {value.detail ? <span className={css.feedbackDetail}>{value.detail}</span> : null}{value.code ? <code className={css.codeTag} data-hub-feedback-code>{value.code}</code> : null}
  </div>
}
function ResourceGate<T>({ resource, t, what, children, staleRef }: { resource: Resource<T>; t: TFn; what: string; children: (data: T) => ReactNode; staleRef?: React.RefObject<HTMLDivElement> }): ReactNode {
  if (resource.data === null && resource.loading) return <Loading t={t} what={what} />
  if (resource.data === null) {
    if (!resource.error) return null; const e = errorText(resource.error, t)
    return <div className={css.errorBox} role="alert" data-hub-error-code={resource.error.code}><strong>{e.title}</strong><p>{e.detail}</p><p className={css.mutedNote}>{t(K('hub.error.confirmed_nothing'))}</p><code className={css.codeTag}>{e.code}</code><div><button type="button" className={css.btn} onClick={resource.retry} disabled={resource.loading}>{resource.loading ? t(K('hub.refreshing')) : t(K('hub.retry'))}</button></div></div>
  }
  return <>{resource.error ? <div ref={staleRef} tabIndex={-1} className={css.staleBox} role="status" data-hub-stale data-hub-error-code={resource.error.code}>
    <div><strong>{t(K('hub.stale.title'))}</strong><p>{t(K('hub.stale.body'))}</p><p className={css.mutedNote}>{errorText(resource.error, t).title} · {errorText(resource.error, t).detail}</p><code className={css.codeTag}>{resource.error.code}</code></div>
    <button type="button" className={css.btn} onClick={resource.retry} disabled={resource.refreshing}>{resource.refreshing ? t(K('hub.refreshing')) : t(K('hub.retry'))}</button>
  </div> : null}{children(resource.data)}</>
}

/* ------------------------------- Approvals & integration ------------------------------- */
interface ApprovalDialog { itemId: string; binding: ApprovalBinding; title: string; note: string; error: HubRequestError | null }
interface IntegrateDialog { itemId: string; title: string; approvalId: string }
function QueueDetail({ item, t, scope, fetchImpl, onChanged }: { item: QueueItem; t: TFn; scope: HubScope; fetchImpl: HubFetch; onChanged: () => void }): ReactNode {
  const [diff, setDiff] = useState<{ itemId: string; loading: boolean; error: HubRequestError | null; data: AgentDiff | null }>({ itemId: '', loading: false, error: null, data: null })
  const [draft, setDraft] = useState<{ itemId: string; loading: boolean; error: HubRequestError | null; data: PullRequestDraft | null; busy: 'copy' | 'download' | null; notice: string }>({ itemId: '', loading: false, error: null, data: null, busy: null, notice: '' })
  const [approval, setApproval] = useState<ApprovalDialog | null>(null)
  const [integrate, setIntegrate] = useState<IntegrateDialog | null>(null)
  const [rejectOpen, setRejectOpen] = useState(false)
  const [busy, setBusy] = useState<'proof' | 'refresh' | 'approve' | 'integrate' | 'withdraw' | null>(null)
  const [actionError, setActionError] = useState<HubRequestError | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const feedbackRef = useRef<HTMLDivElement | null>(null); const receiptRef = useRef<HTMLDivElement | null>(null)
  const scopeRef = useRef(scope); scopeRef.current = scope; const fetchRef = useRef(fetchImpl); fetchRef.current = fetchImpl
  useEffect(() => { setDiff({ itemId: '', loading: false, error: null, data: null }); setDraft({ itemId: '', loading: false, error: null, data: null, busy: null, notice: '' }); setActionError(null); setFeedback(null); setApproval(null); setIntegrate(null); setRejectOpen(false); setBusy(null) }, [item.id])
  useEffect(() => { if (feedback) feedbackRef.current?.focus() }, [feedback])
  const currentDiff = diff.itemId === item.id ? diff : null; const currentDraft = draft.itemId === item.id ? draft : null
  const binding = approvalBinding(item)
  async function itemAction(action: 'refresh' | 'prepare_proof'): Promise<void> {
    setBusy(action === 'prepare_proof' ? 'proof' : 'refresh'); setActionError(null); setFeedback(null)
    try { const updated = await integrationItemAction(scopeRef.current, action, item.id, fetchRef.current); setFeedback({ tone: 'success', message: t(K(action === 'prepare_proof' ? 'hub.queue.proof_prepared' : 'hub.queue.refreshed'), { title: updated.title }) }); onChanged() }
    catch (cause) { setActionError(cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Request failed')); onChanged() } finally { setBusy(null) }
  }
  async function loadDiff(): Promise<void> { setDiff({ itemId: item.id, loading: true, error: null, data: currentDiff?.data ?? null }); try { const data = await fetchIntegrationDiff(scopeRef.current, item.id, fetchRef.current); setDiff({ itemId: item.id, loading: false, error: null, data }) } catch (cause) { setDiff({ itemId: item.id, loading: false, error: cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Request failed'), data: null }) } }
  async function loadDraft(): Promise<void> { setDraft({ itemId: item.id, loading: true, error: null, data: currentDraft?.data ?? null, busy: null, notice: '' }); try { const data = await fetchIntegrationDraft(scopeRef.current, item.id, fetchRef.current); setDraft({ itemId: item.id, loading: false, error: null, data, busy: null, notice: '' }) } catch (cause) { setDraft({ itemId: item.id, loading: false, error: cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Request failed'), data: null, busy: null, notice: '' }) } }
  function draftText(value: PullRequestDraft): string { return [redactSensitiveText(value.title, 240), '', redactSensitiveText(value.body, 30000)].join('\n') }
  async function copyDraft(): Promise<void> { if (!currentDraft?.data) return; setDraft(d => ({ ...d, busy: 'copy', notice: '' })); try { const text = draftText(currentDraft.data); if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text); else { const area = document.createElement('textarea'); area.value = text; area.style.position = 'fixed'; area.style.opacity = '0'; document.body.appendChild(area); area.select(); const ok = document.execCommand('copy'); area.remove(); if (!ok) throw new Error('copy unavailable') } setDraft(d => ({ ...d, busy: null, notice: t(K('hub.queue.draft_copied')) })) } catch { setDraft(d => ({ ...d, busy: null, notice: t(K('hub.queue.draft_copy_failed')) })) } }
  function downloadDraft(): void { if (!currentDraft?.data) return; try { const blob = new Blob([draftText(currentDraft.data)], { type: 'text/markdown;charset=utf-8' }); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = (currentDraft.data.itemId.replace(/[^A-Za-z0-9_.-]/g, '_') || 'pull-request') + '-draft.md'; document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); setDraft(d => ({ ...d, notice: t(K('hub.queue.draft_downloaded')) })) } catch { setDraft(d => ({ ...d, notice: t(K('hub.queue.draft_download_failed')) })) } }
  async function confirmApprove(): Promise<void> { if (!approval) return; setBusy('approve'); setApproval({ ...approval, error: null }); try { const receipt = await approveIntegration(scopeRef.current, { ...approval.binding, ...(approval.note.trim() ? { note: approval.note } : {}) }, fetchRef.current); setApproval(null); setFeedback({ tone: 'success', message: t(K('hub.queue.approved'), { id: receipt.approvalId, revision: receipt.revision }) }); onChanged() } catch (cause) { const error = cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Request failed'); setApproval(a => a ? { ...a, error } : null); onChanged() } finally { setBusy(null) } }
  async function confirmIntegrate(): Promise<void> { if (!integrate) return; setBusy('integrate'); setFeedback(null); try { const updated = await integrateApproved(scopeRef.current, integrate.itemId, integrate.approvalId, fetchRef.current); setIntegrate(null); setFeedback({ tone: 'success', message: t(K('hub.queue.integrated'), { commit: shortCommit(updated.integration?.newTargetCommit, 12) }) }); receiptRef.current?.focus?.(); onChanged() } catch (cause) { const error = cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Request failed'); setIntegrate(null); setActionError(error); onChanged() } finally { setBusy(null) } }
  async function confirmReject(): Promise<void> {
    if (!rejectOpen || busy !== null || FINAL_QUEUE.includes(item.status)) return
    setBusy('withdraw'); setActionError(null); setFeedback(null)
    try {
      const updated = await integrationItemAction(scopeRef.current, 'withdraw', item.id, fetchRef.current)
      if (updated.id !== item.id || updated.status !== 'withdrawn') throw new HubRequestError('invalid_response', 'The server did not confirm withdrawal of this item')
      setRejectOpen(false)
      setFeedback({ tone: 'success', message: t(K('hub.queue.withdrawn'), { title: updated.title }) })
    } catch (cause) {
      const error = cause instanceof HubRequestError ? cause : new HubRequestError('request_failed', 'Request failed')
      setActionError(error)
    } finally { onChanged(); setBusy(null) }
  }
  const proof = item.proof; const approvalRecord = item.approval; const integration = item.integration
  return <article className={css.detail} data-hub-item-detail={item.id} data-hub-item-revision={item.revision} data-hub-item-status={item.status}>
    <header className={css.detailHead}><div><p className={css.eyebrow}>{t(K('hub.queue.review'))} · {item.agentId}</p><h4>{redactSensitiveText(item.title, 160)}</h4></div><span className={css.statusBadge} data-status={item.status}>{t(K('hub.queue.status.' + item.status))}</span></header>
    <dl className={css.metaGrid}><div><dt>{t(K('hub.queue.revision'))}</dt><dd data-hub-detail-revision>r{item.revision}</dd></div><div><dt>{t(K('hub.queue.agent'))}</dt><dd>{item.agentId}</dd></div><div><dt>{t(K('hub.queue.branch'))}</dt><dd><code>{item.worktreeBranch}</code></dd></div><div><dt>{t(K('hub.queue.task'))}</dt><dd>{item.taskId ?? '—'}</dd></div><div><dt>{t(K('hub.queue.base'))}</dt><dd title={item.baseCommit}><code>{shortCommit(item.baseCommit)}</code></dd></div><div><dt>{t(K('hub.queue.head'))}</dt><dd title={item.headCommit}><code>{shortCommit(item.headCommit)}</code></dd></div></dl>
    {item.lastError ? <div className={css.inlineError} role="alert">{t(K('hub.queue.last_error'))} <span>{redactSensitiveText(item.lastError, 260)}</span></div> : null}
    <FeedbackView value={feedback} t={t} focusRef={feedbackRef} />
    {actionError ? <div className={css.inlineError} role="alert" data-hub-error-code={actionError.code}><strong>{errorText(actionError, t).title}</strong><p>{errorText(actionError, t).detail}</p><code className={css.codeTag}>{actionError.code}</code></div> : null}
    <div className={css.actionRow}>
      {!FINAL_QUEUE.includes(item.status) ? <button type="button" className={css.btn} data-hub-action="refresh-item" onClick={() => void itemAction('refresh')} disabled={busy !== null}>{busy === 'refresh' ? t(K('hub.working')) : t(K('hub.queue.refresh_item'))}</button> : null}
      {PROOF_ACTIONS.includes(item.status) ? <button type="button" className={css.btn} data-hub-action="prepare-proof" onClick={() => void itemAction('prepare_proof')} disabled={busy !== null}>{busy === 'proof' ? t(K('hub.queue.preparing')) : t(K('hub.queue.prepare_proof'))}</button> : null}
      {!FINAL_QUEUE.includes(item.status) ? <button type="button" className={css.btnDanger} data-hub-action="open-reject" onClick={() => { setActionError(null); setFeedback(null); setRejectOpen(true) }} disabled={busy !== null}>{t(K('hub.queue.reject_open'))}</button> : null}
      {binding ? <button type="button" className={css.btnPrimary} data-hub-action="open-approve" onClick={() => { setFeedback(null); setApproval({ itemId: item.id, binding, title: item.title, note: '', error: null }) }} disabled={busy !== null}>{t(K('hub.queue.approve_open'))}</button> : null}
      {item.status === 'approved' && approvalRecord && !integration ? <button type="button" className={css.btnPrimary} data-hub-action="open-integrate" onClick={() => { setFeedback(null); setIntegrate({ itemId: item.id, title: item.title, approvalId: approvalRecord.approvalId }) }} disabled={busy !== null}>{t(K('hub.queue.integrate_open'))}</button> : null}
    </div>
    <p className={css.scopeNote}>{t(K('hub.queue.manual_only'))}</p>
    <section className={css.subCard} aria-label={t(K('hub.queue.proof.title'))}>
      <div className={css.subHead}><h5>{t(K('hub.queue.proof.title'))}</h5>{proof ? <span className={css.pill} data-proof-status={proof.status} data-proof-strategy={proof.strategy ?? ''}>{t(K('hub.queue.proof.status.' + proof.status))}</span> : <span className={css.pillMuted}>{t(K('hub.queue.proof.none'))}</span>}</div>
      {!proof ? <p className={css.bodyNote}>{t(K('hub.queue.proof.none_body'))}</p> : <>
        {proof.strategy ? <p className={css.callout} data-hub-rebase={proof.strategy}>{t(K('hub.queue.proof.strategy.' + proof.strategy))}</p> : null}
        <dl className={css.metaGrid}><div><dt>{t(K('hub.queue.proof.target'))}</dt><dd><code>{proof.targetBranch}</code> · <code title={proof.targetCommit}>{shortCommit(proof.targetCommit)}</code></dd></div><div><dt>{t(K('hub.queue.proof.candidate'))}</dt><dd title={proof.candidateCommit}><code>{shortCommit(proof.candidateCommit)}</code></dd></div><div><dt>{t(K('hub.queue.proof.reviewed_head'))}</dt><dd title={proof.reviewedHead}><code>{shortCommit(proof.reviewedHead)}</code></dd></div><div><dt>{t(K('hub.queue.proof.digest'))}</dt><dd title={proof.diffDigest}><code>{shortCommit(proof.diffDigest)}</code></dd></div></dl>
        {proof.conflicts.length > 0 ? <div className={css.inlineError} role="alert" data-hub-conflicts><strong>{t(K('hub.queue.proof.conflicts'), { count: proof.conflicts.length })}</strong><ul>{proof.conflicts.map((path, index) => <li key={index}><code>{redactSensitiveText(path, 240)}</code></li>)}</ul><p>{t(K('hub.queue.proof.conflict_help'))}</p></div> : null}
        {proof.status === 'checks_failed' ? <p className={css.inlineError} role="alert">{t(K('hub.queue.proof.checks_help'))}</p> : null}
        {proof.checks.length > 0 ? <div className={css.checks}><h6>{t(K('hub.queue.proof.checks'))}</h6>{proof.checks.map((check, index) => <details key={index} className={css.check} data-hub-check={check.name} data-check-status={check.status}><summary><span>{redactSensitiveText(check.name, 120)}</span><span className={css.checkMeta}>{t(K('hub.queue.proof.check.' + check.status))} · {check.exitCode === null ? t(K('hub.queue.proof.no_exit')) : 'exit ' + check.exitCode} · {check.durationMs} ms</span></summary><p className={css.commandLine}><code>{redactSensitiveText([check.command, ...check.args].join(' '), 420)}</code></p>{check.output ? <pre tabIndex={0} className={css.output} data-hub-check-output>{redactSensitiveText(check.output, 2400)}</pre> : <p className={css.bodyNote}>{t(K('hub.queue.proof.no_output'))}</p>}{check.outputTruncated ? <p className={css.mutedNote}>{t(K('hub.queue.proof.output_truncated'))}</p> : null}</details>)}</div> : null}
        <p className={css.mutedNote}>{t(K('hub.queue.proof.time'), { time: formatWhen(proof.preparedAt), ms: proof.durationMs })}</p>
      </>}
    </section>
    <section className={css.subCard} aria-label={t(K('hub.queue.files'))}><h5>{t(K('hub.queue.files_count'), { count: item.changedFiles.length })}</h5>{item.changedFiles.length === 0 ? <p className={css.bodyNote}>{t(K('hub.queue.files_none'))}</p> : <ul className={css.fileList}>{item.changedFiles.map((file, index) => <li key={index}><span className={css.fileStatus}>{redactSensitiveText(file.status, 24)}</span><code>{redactSensitiveText(file.path, 240)}</code></li>)}</ul>}</section>
    {approvalRecord ? <section className={css.subCard} data-hub-approval={approvalRecord.approvalId}>
      <div className={css.subHead}><h5>{t(K('hub.queue.approval.title'))}</h5><span className={css.pill} data-approval-consumed={approvalRecord.consumedAt ? 'true' : 'false'}>{approvalRecord.consumedAt ? t(K('hub.queue.approval.consumed')) : t(K('hub.queue.approval.active'))}</span></div>
      <dl className={css.metaGrid}><div><dt>{t(K('hub.queue.approval.id'))}</dt><dd><code>{approvalRecord.approvalId}</code></dd></div><div><dt>{t(K('hub.queue.approval.approver'))}</dt><dd>{approvalRecord.approver} · {t(K('hub.queue.approval.owner'))}</dd></div><div><dt>{t(K('hub.queue.approval.bound_revision'))}</dt><dd>r{approvalRecord.revision}</dd></div><div><dt>{t(K('hub.queue.approval.bound_head'))}</dt><dd title={approvalRecord.headCommit}><code>{shortCommit(approvalRecord.headCommit)}</code></dd></div><div><dt>{t(K('hub.queue.approval.bound_target'))}</dt><dd title={approvalRecord.targetCommit}><code>{shortCommit(approvalRecord.targetCommit)}</code></dd></div><div><dt>{t(K('hub.queue.approval.digest'))}</dt><dd title={approvalRecord.diffDigest}><code>{shortCommit(approvalRecord.diffDigest)}</code></dd></div><div><dt>{t(K('hub.queue.approval.approved_at'))}</dt><dd>{formatWhen(approvalRecord.approvedAt)}</dd></div><div><dt>{t(K('hub.queue.approval.expires'))}</dt><dd>{approvalRecord.expiresAt ? formatWhen(approvalRecord.expiresAt) : t(K('hub.queue.approval.no_expiry'))}</dd></div></dl>
      {approvalRecord.note ? <p className={css.bodyNote}>{t(K('hub.queue.approval.note'))}: {redactSensitiveText(approvalRecord.note, 300)}</p> : null}
      <p className={css.mutedNote}>{t(K('hub.queue.approval.binding_help'))}</p>
    </section> : null}
    {integration ? <section ref={receiptRef} tabIndex={-1} className={css.subCard} data-hub-integrated>
      <div className={css.subHead}><h5>{t(K('hub.queue.integration.title'))}</h5><span className={css.pill}>{t(K('hub.queue.integration.strategy.' + integration.strategy))}</span></div>
      <p className={css.bodyNote}>{t(K('hub.queue.integration.body'))}</p>
      <dl className={css.metaGrid}><div><dt>{t(K('hub.queue.integration.target'))}</dt><dd><code>{integration.targetBranch}</code> · <code>{integration.targetRef}</code></dd></div><div><dt>{t(K('hub.queue.integration.previous'))}</dt><dd title={integration.previousTargetCommit}><code>{shortCommit(integration.previousTargetCommit, 12)}</code></dd></div><div><dt>{t(K('hub.queue.integration.new'))}</dt><dd data-hub-integrated-commit title={integration.newTargetCommit}><code>{shortCommit(integration.newTargetCommit, 12)}</code></dd></div><div><dt>{t(K('hub.queue.integration.reviewed'))}</dt><dd title={integration.reviewedHead}><code>{shortCommit(integration.reviewedHead)}</code></dd></div><div><dt>{t(K('hub.queue.integration.time'))}</dt><dd>{formatWhen(integration.integratedAt)}</dd></div><div><dt>{t(K('hub.queue.integration.approval'))}</dt><dd><code>{integration.approvalId}</code></dd></div></dl>
    </section> : null}
    <section className={css.subCard}><div className={css.subHead}><h5>{t(K('hub.queue.diff.title'))}</h5><button type="button" className={css.btn} data-hub-action="load-diff" onClick={() => void loadDiff()} disabled={currentDiff?.loading === true}>{currentDiff?.loading ? t(K('hub.queue.diff.loading')) : currentDiff?.data ? t(K('hub.queue.diff.reload')) : t(K('hub.queue.diff.load'))}</button></div>
      <p className={css.bodyNote}>{t(K('hub.queue.diff.help'))}</p>
      {currentDiff?.error ? <div className={css.inlineError} role="alert" data-hub-diff-error data-hub-error-code={currentDiff.error.code}><strong>{errorText(currentDiff.error, t).title}</strong><p>{errorText(currentDiff.error, t).detail}</p><code className={css.codeTag}>{currentDiff.error.code}</code></div> : null}
      {currentDiff?.data ? <><p className={css.mutedNote}>{t(K('hub.queue.diff.meta'), { revision: currentDiff.data.revision, digest: shortCommit(currentDiff.data.digest, 16) })} {t(K('hub.queue.diff.redact_limit'))}</p><pre tabIndex={0} className={css.diffBlock} data-hub-diff>{redactSensitiveText(currentDiff.data.diff, 60000)}</pre></> : null}
    </section>
    <section className={css.subCard}><div className={css.subHead}><h5>{t(K('hub.queue.draft.title'))}</h5><button type="button" className={css.btn} data-hub-action="load-draft" onClick={() => void loadDraft()} disabled={currentDraft?.loading === true}>{currentDraft?.loading ? t(K('hub.queue.draft.loading')) : currentDraft?.data ? t(K('hub.queue.draft.reload')) : t(K('hub.queue.draft.load'))}</button></div>
      <p className={css.bodyNote}>{t(K('hub.queue.draft.help'))}</p>
      {currentDraft?.error ? <div className={css.inlineError} role="alert" data-hub-draft-error data-hub-error-code={currentDraft.error.code}><strong>{errorText(currentDraft.error, t).title}</strong><p>{errorText(currentDraft.error, t).detail}</p><code className={css.codeTag}>{currentDraft.error.code}</code></div> : null}
      {currentDraft?.data ? <div className={css.draftBox} data-hub-draft data-draft-network-created="false">
        <p className={css.localBadge} data-hub-draft-local>{t(K('hub.queue.draft.local_only'))}</p>
        <dl className={css.metaGrid}><div><dt>{t(K('hub.queue.draft.revision'))}</dt><dd>r{currentDraft.data.revision}</dd></div><div><dt>{t(K('hub.queue.draft.branches'))}</dt><dd><code>{currentDraft.data.headBranch}</code> → <code>{currentDraft.data.baseBranch}</code></dd></div><div><dt>{t(K('hub.queue.draft.tests'))}</dt><dd>{t(K('hub.queue.draft.test.' + currentDraft.data.testSummary.status), { count: currentDraft.data.testSummary.checks.length })}</dd></div><div><dt>{t(K('hub.queue.draft.tasks'))}</dt><dd>{currentDraft.data.taskIds.length > 0 ? currentDraft.data.taskIds.join(' · ') : '—'}</dd></div></dl>
        <h6>{t(K('hub.queue.draft.title_label'))}</h6><p className={css.draftTitle} data-hub-draft-title>{redactSensitiveText(currentDraft.data.title, 240)}</p>
        <h6>{t(K('hub.queue.draft.body_label'))}</h6><pre tabIndex={0} className={css.draftBody} data-hub-draft-body>{redactSensitiveText(currentDraft.data.body, 30000)}</pre>
        {currentDraft.data.testSummary.checks.length > 0 ? <ul className={css.fileList}>{currentDraft.data.testSummary.checks.map((check, index) => <li key={index}><span className={css.fileStatus}>{t(K('hub.queue.proof.check.' + check.status))}</span><code>{redactSensitiveText(check.name, 120)}</code></li>)}</ul> : null}
        <div className={css.actionRow}><button type="button" className={css.btn} data-hub-action="copy-draft" onClick={() => void copyDraft()} disabled={currentDraft.busy !== null}>{currentDraft.busy === 'copy' ? t(K('hub.working')) : t(K('hub.queue.draft.copy'))}</button><button type="button" className={css.btn} data-hub-action="download-draft" onClick={downloadDraft} disabled={currentDraft.busy !== null}>{t(K('hub.queue.draft.download'))}</button></div>
        {currentDraft.notice ? <p className={css.bodyNote} role="status" data-hub-draft-notice>{currentDraft.notice}</p> : null}
        <p className={css.mutedNote}>{t(K('hub.queue.draft.redact_limit'))}</p>
      </div> : null}
    </section>
    <Modal open={approval !== null} onClose={() => { if (busy !== 'approve') setApproval(null) }} title={t(K('hub.approve.title'))} closeLabel={t(K('hub.close'))} description={t(K('hub.approve.description'))} className={css.modal + ' ' + theme.porcelainScope} footer={<><button type="button" className={css.btn} data-modal-autofocus data-hub-action="approve-cancel" onClick={() => setApproval(null)} disabled={busy === 'approve'}>{t(K('hub.cancel'))}</button><button type="button" className={css.btnPrimary} data-hub-action="approve-confirm" onClick={() => void confirmApprove()} disabled={busy !== null}>{busy === 'approve' ? t(K('hub.approve.busy')) : t(K('hub.approve.confirm'))}</button></>}>
      <div className={css.dialogBody} data-hub-dialog="approve" data-hub-dialog-host="dsh-ui-primitives">
        {approval ? <><p>{t(K('hub.approve.bound_intro'), { title: redactSensitiveText(approval.title, 160) })}</p>
        <dl className={css.metaGrid}><div><dt>{t(K('hub.queue.revision'))}</dt><dd data-hub-approve-bound-revision>r{approval.binding.expectedRevision}</dd></div><div><dt>{t(K('hub.queue.head'))}</dt><dd title={approval.binding.expectedHead}><code>{shortCommit(approval.binding.expectedHead, 12)}</code></dd></div><div><dt>{t(K('hub.queue.base'))}</dt><dd title={approval.binding.expectedBase}><code>{shortCommit(approval.binding.expectedBase, 12)}</code></dd></div><div><dt>{t(K('hub.queue.proof.target'))}</dt><dd title={approval.binding.expectedTargetCommit}><code>{shortCommit(approval.binding.expectedTargetCommit, 12)}</code></dd></div></dl>
        <label className={css.field}><span>{t(K('hub.approve.note'))}</span><textarea rows={3} maxLength={1000} value={approval.note} onChange={event => setApproval({ ...approval, note: event.target.value })} disabled={busy === 'approve'} /></label>
        <p className={css.warnNote}>{t(K('hub.approve.no_automatic'))}</p><p className={css.mutedNote}>{t(K('hub.approve.server_actor'))}</p>
        {approval.error ? <div className={css.inlineError} role="alert" data-hub-approve-error data-hub-error-code={approval.error.code}><strong>{errorText(approval.error, t).title}</strong><p>{errorText(approval.error, t).detail}</p><p>{t(K('hub.approve.failed_help'))}</p><code className={css.codeTag}>{approval.error.code}</code></div> : null}</> : null}
      </div>
    </Modal>
    <Modal open={integrate !== null} onClose={() => { if (busy !== 'integrate') setIntegrate(null) }} title={t(K('hub.integrate.title'))} closeLabel={t(K('hub.close'))} description={t(K('hub.integrate.description'))} className={css.modal + ' ' + theme.porcelainScope} footer={<><button type="button" className={css.btn} data-modal-autofocus data-hub-action="integrate-cancel" onClick={() => setIntegrate(null)} disabled={busy === 'integrate'}>{t(K('hub.cancel'))}</button><button type="button" className={css.btnPrimary} data-hub-action="integrate-confirm" onClick={() => void confirmIntegrate()} disabled={busy !== null}>{busy === 'integrate' ? t(K('hub.integrate.busy')) : t(K('hub.integrate.confirm'))}</button></>}>
      <div className={css.dialogBody} data-hub-dialog="integrate" data-hub-dialog-host="dsh-ui-primitives">
        {integrate ? <><p>{t(K('hub.integrate.body'), { title: redactSensitiveText(integrate.title, 160) })}</p><p><code>{integrate.approvalId}</code></p><p className={css.warnNote}>{t(K('hub.integrate.bound_notice'))}</p>{approvalRecord ? <p className={css.mutedNote}>{t(K('hub.integrate.target_note'), { target: approvalRecord.targetBranch, commit: shortCommit(approvalRecord.targetCommit, 12) })}</p> : null}</> : null}
      </div>
    </Modal>
    <Modal open={rejectOpen} onClose={() => { if (busy !== 'withdraw') setRejectOpen(false) }} title={t(K('hub.queue.reject.title'))} closeLabel={t(K('hub.close'))} description={t(K('hub.queue.reject.description'))} className={css.modal + ' ' + theme.porcelainScope} footer={<><button type="button" className={css.btn} data-modal-autofocus data-hub-action="reject-cancel" onClick={() => setRejectOpen(false)} disabled={busy === 'withdraw'}>{t(K('hub.cancel'))}</button><button type="button" className={css.btnDanger} data-hub-action="reject-confirm" onClick={() => void confirmReject()} disabled={busy !== null || FINAL_QUEUE.includes(item.status)}>{busy === 'withdraw' ? t(K('hub.queue.reject.busy')) : t(K('hub.queue.reject.confirm'))}</button></>}>
      <div className={css.dialogBody} data-hub-dialog="reject" data-hub-dialog-host="dsh-ui-primitives">
        <p>{t(K('hub.queue.reject.body'), { title: redactSensitiveText(item.title, 160), revision: item.revision, id: item.id })}</p>
        <p className={css.warnNote}>{t(K('hub.queue.reject.warning'))}</p>
        {actionError ? <div className={css.inlineError} role="alert" data-hub-reject-error data-hub-error-code={actionError.code}><strong>{errorText(actionError, t).title}</strong><p>{errorText(actionError, t).detail}</p><p>{t(K('hub.queue.reject.failed'))}</p><code className={css.codeTag}>{actionError.code}</code></div> : null}
      </div>
    </Modal>
  </article>
}

function QueueSection({ t, scope, fetchImpl, pollMs }: { t: TFn; scope: HubScope; fetchImpl: HubFetch; pollMs: number }): ReactNode {
  const queue = useHubResource(true, scope.sessionId + ':' + scope.teamId + ':integration', pollMs, signal => fetchIntegrationQueue(scope, fetchImpl, signal))
  const [selectedId, setSelectedId] = useState<string | null>(null); const [notice, setNotice] = useState<Feedback | null>(null); const noticeRef = useRef<HTMLDivElement | null>(null); const staleRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => { if (notice) noticeRef.current?.focus() }, [notice])
  const items = queue.data?.items ?? []; const selected = items.find(item => item.id === selectedId) ?? items[0] ?? null
  return <section className={css.card} data-hub-section="integration" data-hub-status={queue.loading && !queue.data ? 'loading' : queue.error ? (queue.data ? 'stale' : 'error') : 'ready'} aria-busy={queue.refreshing || queue.loading} aria-labelledby="hub-integration-title">
    <header className={css.sectionHead}><div><p className={css.eyebrow}>{t(K('hub.queue.eyebrow'))}</p><h3 id="hub-integration-title">{t(K('hub.queue.title'))}</h3><p className={css.subtitle}>{t(K('hub.queue.subtitle'))}</p></div><div className={css.headActions}><button type="button" className={css.btn} data-hub-action="refresh-integration" onClick={queue.retry} disabled={queue.refreshing || queue.loading}>{queue.refreshing ? t(K('hub.refreshing')) : t(K('hub.refresh'))}</button></div></header>
    <p className={css.scopeNote}>{t(K('hub.queue.owner_scope'))}</p>
    <ResourceGate resource={queue} t={t} what="hub.queue.name" staleRef={staleRef}>{(data): ReactNode => {
      if (!data.enabled) return <div className={css.emptyBox} data-hub-queue-disabled><strong>{t(K('hub.queue.disabled_title'))}</strong><p>{t(K('hub.queue.disabled_body'))}</p></div>
      return <><FeedbackView value={notice} t={t} focusRef={noticeRef} />{data.items.length === 0 ? <div className={css.emptyBox} data-hub-queue-empty><strong>{t(K('hub.queue.empty_title'))}</strong><p>{t(K('hub.queue.empty_body'))}</p></div> : <div className={css.split}>
        <div className={css.itemList} role="list" aria-label={t(K('hub.queue.list_label'))}>{data.items.map(item => <button type="button" role="listitem" key={item.id} className={item.id === selected?.id ? css.itemButtonActive : css.itemButton} data-hub-item={item.id} data-hub-list-status={item.status} aria-pressed={item.id === selected?.id} onClick={() => { setSelectedId(item.id); setNotice(null) }}><span className={css.itemTop}><strong>{redactSensitiveText(item.title, 96)}</strong><span className={css.statusBadge} data-status={item.status}>{t(K('hub.queue.status.' + item.status))}</span></span><span className={css.itemMeta}>{t(K('hub.queue.agent'))}: {item.agentId} · {t(K('hub.queue.revision'))}: r{item.revision}</span><span className={css.itemMeta}><code>{item.worktreeBranch}</code> · {t(K('hub.queue.changed_short'), { count: item.changedFiles.length })}</span></button>)}</div>
        {selected ? <QueueDetail item={selected} t={t} scope={scope} fetchImpl={fetchImpl} onChanged={queue.retry} /> : null}
      </div>}</>
    }}</ResourceGate>
  </section>
}
/* ------------------------------- Advisory insights ------------------------------- */
function CostLabel({ cost }: { cost: InsightsCost }): ReactNode { return <span data-hub-cost-label>{cost.ratesConfigured ? <strong>{formatUsd(cost)}</strong> : <strong>—</strong>}</span> }
function CostNotice({ cost, t }: { cost: InsightsCost; t: TFn }): ReactNode {
  return <div className={css.costCard} data-hub-cost data-cost-complete={cost.complete} data-cost-lower-bound={cost.lowerBound} data-cost-rates={cost.ratesConfigured}>
    <div className={css.costTop}><span>{t(K('hub.insights.cost.estimate'))}</span><CostLabel cost={cost} /></div>
    <p>{t(K('hub.insights.cost.not_billed'))}</p>
    {cost.complete && cost.ratesConfigured ? <p className={css.okNote} data-hub-cost-complete>{t(K('hub.insights.cost.complete'))}</p> : <p className={css.warnNote} data-hub-cost-incomplete>{cost.lowerBound ? t(K('hub.insights.cost.lower_bound')) + ' ' : ''}{t(K('hub.insights.cost.incomplete'))}</p>}
    {cost.incompleteReasons.length > 0 ? <ul className={css.compactList}>{cost.incompleteReasons.map(reason => <li key={reason}>{t(K('hub.insights.cost.reason.' + reason))}</li>)}</ul> : null}
    <p className={css.mutedNote}>{t(K('hub.insights.cost.unpriced'), { unpriced: count(cost.unpricedTokens), priced: count(cost.pricedTokens), estimated: count(cost.estimatedRequestCount), actual: count(cost.actualRequestCount) })}</p>
  </div>
}
type CohortMetricsRow = Pick<InsightsReport['cohorts']['templates'][number], 'runs' | 'completionRate' | 'taskCompletionRate' | 'tokens' | 'meetsMinSamples'>
function CohortMetrics({ row, t }: { row: CohortMetricsRow; t: TFn }): ReactNode {
  return <dl className={css.cohortMetrics}><div><dt>{t(K('hub.insights.metric.runs'))}</dt><dd>{count(row.runs)}</dd></div><div><dt>{t(K('hub.insights.metric.completion'))}</dt><dd>{row.meetsMinSamples ? formatRate(row.completionRate) : '—'}</dd></div><div><dt>{t(K('hub.insights.metric.tasks'))}</dt><dd>{row.meetsMinSamples ? formatRate(row.taskCompletionRate) : '—'}</dd></div><div><dt>{t(K('hub.insights.metric.tokens'))}</dt><dd>{count(row.tokens.totalTokens)}</dd></div><div><dt>{t(K('hub.insights.metric.cost'))}</dt><dd><CostLabel cost={row.tokens.cost} /></dd></div></dl>
}
function InsightsSection({ t, scope, fetchImpl, pollMs }: { t: TFn; scope: HubScope; fetchImpl: HubFetch; pollMs: number }): ReactNode {
  const [view, setView] = useState<'current' | 'stored'>('current'); const [busy, setBusy] = useState(false); const [feedback, setFeedback] = useState<Feedback | null>(null); const feedbackRef = useRef<HTMLDivElement | null>(null); const staleRef = useRef<HTMLDivElement | null>(null)
  const insights = useHubResource(true, scope.sessionId + ':' + scope.teamId + ':insights:' + view, pollMs, signal => fetchInsights(scope, { view }, fetchImpl, signal))
  useEffect(() => { if (feedback) feedbackRef.current?.focus() }, [feedback])
  async function saveSnapshot(): Promise<void> { setBusy(true); setFeedback(null); try { const receipt = await snapshotInsights(scope, undefined, fetchImpl); setFeedback({ tone: 'success', message: t(K('hub.insights.snapshot.saved'), { revision: receipt.revision, digest: shortCommit(receipt.digest.value, 16), bytes: receipt.bytes }) }); insights.retry() } catch (cause) { setFeedback(feedbackError(cause, t)) } finally { setBusy(false) } }
  const storedMissing = view === 'stored' && insights.data === null && insights.error?.code === 'insights_not_saved'; const status = insights.loading && !insights.data ? 'loading' : insights.error ? (insights.data ? 'stale' : 'error') : 'ready'
  return <section className={css.card} data-hub-section="insights" data-hub-status={status} data-hub-insights-view={view} aria-busy={insights.refreshing || insights.loading || busy} aria-labelledby="hub-insights-title">
    <header className={css.sectionHead}><div><p className={css.eyebrow}>{t(K('hub.insights.eyebrow'))}</p><h3 id="hub-insights-title">{t(K('hub.insights.title'))}</h3><p className={css.subtitle}>{t(K('hub.insights.subtitle'))}</p></div><div className={css.headActions}><span className={css.advisoryBadge} data-hub-advisory>{t(K('hub.insights.advisory_badge'))}</span></div></header>
    <div className={css.toolbar}><div className={css.segmented} role="group" aria-label={t(K('hub.insights.view_label'))}><button type="button" className={view === 'current' ? css.segmentActive : css.segment} data-hub-action="insights-current" aria-pressed={view === 'current'} onClick={() => { setView('current'); setFeedback(null) }}>{t(K('hub.insights.view.current'))}</button><button type="button" className={view === 'stored' ? css.segmentActive : css.segment} data-hub-action="insights-stored" aria-pressed={view === 'stored'} onClick={() => { setView('stored'); setFeedback(null) }}>{t(K('hub.insights.view.stored'))}</button></div><div className={css.headActions}><button type="button" className={css.btn} data-hub-action="insights-refresh" onClick={insights.retry} disabled={insights.refreshing || insights.loading}>{insights.refreshing ? t(K('hub.refreshing')) : t(K('hub.refresh'))}</button><button type="button" className={css.btnPrimary} data-hub-action="insights-snapshot" onClick={() => void saveSnapshot()} disabled={busy || insights.loading}>{busy ? t(K('hub.insights.snapshot.saving')) : t(K('hub.insights.snapshot.action'))}</button></div></div>
    <p className={css.scopeNote}>{t(K('hub.insights.no_apply'))} {t(K('hub.insights.snapshot.explicit'))}</p>
    <FeedbackView value={feedback} t={t} focusRef={feedbackRef} />
    {insights.data === null && insights.loading ? <Loading t={t} what="hub.insights.name" /> : null}
    {storedMissing ? <div className={css.emptyBox} data-hub-insights-empty="stored"><strong>{t(K('hub.insights.stored_empty_title'))}</strong><p>{t(K('hub.insights.stored_empty_body'))}</p></div> : null}
    {insights.data === null && !insights.loading && insights.error && !storedMissing ? <div className={css.errorBox} role="alert" data-hub-error-code={insights.error.code}><strong>{errorText(insights.error, t).title}</strong><p>{errorText(insights.error, t).detail}</p><code className={css.codeTag}>{insights.error.code}</code><div><button type="button" className={css.btn} onClick={insights.retry}>{t(K('hub.retry'))}</button></div></div> : null}
    {insights.data ? <>{insights.error ? <div ref={staleRef} tabIndex={-1} className={css.staleBox} role="status" data-hub-stale data-hub-error-code={insights.error.code}><div><strong>{t(K('hub.stale.title'))}</strong><p>{t(K('hub.stale.body'))}</p><code className={css.codeTag}>{insights.error.code}</code></div><button type="button" className={css.btn} onClick={insights.retry} disabled={insights.refreshing}>{t(K('hub.retry'))}</button></div> : null}<InsightsBody result={insights.data} t={t} /></> : null}
  </section>
}
function InsightsBody({ result, t }: { result: InsightsResult; t: TFn }): ReactNode {
  const report = result.report; const summary = report.summary; const evidence: InsightsEvidence = result.kind === 'current' ? result.evidence : { tracing: { enabled: false, recordsScanned: 0, recordsUsed: 0, truncated: false }, usage: { enabled: false, requestsUsed: 0, costNotice: null }, ratesConfigured: summary.tokens.cost.ratesConfigured }
  const hasRuns = summary.runs > 0
  return <div className={css.insightsBody} data-hub-insights-has-runs={hasRuns ? 'true' : 'false'}>
    <div className={css.metaLine}><span>{result.kind === 'current' ? t(K('hub.insights.generated'), { time: formatWhen(result.generatedAtMs) }) : t(K('hub.insights.snapshot_receipt'), { revision: result.revision, time: formatWhen(result.savedAtMs), digest: shortCommit(result.digest.value, 16) })}</span>{result.archived ? <span className={css.pillMuted}>{t(K('hub.insights.archived'))}</span> : null}<span className={css.pillMuted}>{t(K('hub.insights.min_samples'), { count: report.config.minSamples })}</span></div>
    {!hasRuns ? <div className={css.emptyBox} data-hub-insights-no-runs><strong>{t(K('hub.insights.no_runs_title'))}</strong><p>{t(K('hub.insights.no_runs_body'))}</p></div> : null}
    <dl className={css.statGrid}><div><dt>{t(K('hub.insights.metric.runs'))}</dt><dd data-hub-metric-runs>{count(summary.runs)}</dd><small>{t(K('hub.insights.metric.included'), { included: summary.snapshotsIncluded, seen: summary.snapshotsSeen })}</small></div><div><dt>{t(K('hub.insights.metric.completion'))}</dt><dd data-hub-metric-completion>{formatRate(summary.completionRate)}</dd><small>{summary.completionRate === null ? t(K('hub.insights.suppressed')) : t(K('hub.insights.outcomes_line'), { completed: summary.outcomes.completed, failed: summary.outcomes.failed, cancelled: summary.outcomes.cancelled, incomplete: summary.outcomes.incomplete })}</small></div><div><dt>{t(K('hub.insights.metric.tasks'))}</dt><dd>{formatRate(summary.taskCompletionRate)}</dd><small>{t(K('hub.insights.tasks_line'), { total: summary.tasks.total, completed: summary.tasks.completed, open: summary.tasks.open, failed: summary.tasks.failed, cancelled: summary.tasks.cancelled })}</small></div><div><dt>{t(K('hub.insights.metric.retries'))}</dt><dd>{summary.retries.retriesPerRun === null ? '—' : summary.retries.retriesPerRun.toFixed(2)}</dd><small>{t(K('hub.insights.retries_line'), { observed: summary.retries.observedRetrySignals, trace: summary.retries.traceRetryEvents, snapshot: summary.retries.snapshotRetrySignals })}</small></div><div><dt>{t(K('hub.insights.metric.tokens'))}</dt><dd>{count(summary.tokens.totalTokens)}</dd><small>{t(K('hub.insights.tokens_line'), { requests: count(summary.tokens.requestCount), unpriced: count(summary.tokens.unpricedTokens), priced: count(summary.tokens.pricedTokens) })}</small></div></dl>
    <CostNotice cost={summary.tokens.cost} t={t} />
    <div className={css.evidenceBox} data-hub-insights-evidence><h5>{t(K('hub.insights.evidence.title'))}</h5><dl className={css.metaGrid}><div><dt>{t(K('hub.insights.evidence.tracing'))}</dt><dd>{formatRate(summary.evidence.trace.seen > 0 ? summary.evidence.trace.countedForIncludedRuns / summary.evidence.trace.seen : null)} <span className={css.mutedNote}>({summary.evidence.trace.countedForIncludedRuns}/{summary.evidence.trace.seen}; {t(K('hub.insights.evidence.ignored'), { count: summary.evidence.trace.ignoredUnmatchedOrExcluded })}; {t(K('hub.insights.evidence.rejected'), { count: summary.evidence.trace.rejected })}; {t(K('hub.insights.evidence.missing'), { count: summary.evidence.trace.runsWithoutTrace })})</span></dd></div><div><dt>{t(K('hub.insights.evidence.usage'))}</dt><dd>{summary.evidence.usage.provided ? t(K('hub.insights.evidence.usage_provided'), { included: summary.evidence.usage.requestsIncluded, seen: summary.evidence.usage.requestsSeen, missing: summary.evidence.usage.runsWithoutUsage, duplicates: summary.evidence.usage.duplicateRequests }) : t(K('hub.insights.evidence.usage_missing'))}</dd></div><div><dt>{t(K('hub.insights.evidence.live'))}</dt><dd>{evidence.tracing.enabled ? t(K('hub.insights.evidence.live_tracing'), { scanned: evidence.tracing.recordsScanned, used: evidence.tracing.recordsUsed }) : t(K('hub.insights.evidence.tracing_off'))}{evidence.tracing.truncated ? ' ' + t(K('hub.insights.evidence.truncated')) : ''}{' · '}{evidence.usage.enabled ? t(K('hub.insights.evidence.live_usage'), { used: evidence.usage.requestsUsed }) : t(K('hub.insights.evidence.usage_off'))}</dd></div><div><dt>{t(K('hub.insights.evidence.rates'))}</dt><dd>{evidence.ratesConfigured ? t(K('hub.insights.evidence.rates_configured')) : t(K('hub.insights.evidence.rates_missing'))}</dd></div></dl>{result.kind === 'stored' ? <p className={css.mutedNote}>{t(K('hub.insights.evidence.stored_note'))}</p> : null}{evidence.usage.costNotice ? <p className={css.mutedNote}>{t(K('hub.insights.evidence.cost_notice'))}: {redactSensitiveText(evidence.usage.costNotice, 320)}</p> : null}</div>
    <p className={css.warnNote}>{t(K('hub.insights.caveat_label'))}: {t(K('hub.insights.caveat_body'))}</p>
    {report.caveats.length > 0 ? <ul className={css.caveatList} data-hub-insights-caveats>{report.caveats.map((caveat, index) => <li key={caveat.code + index}><code>{caveat.code}</code> <span>{redactSensitiveText(caveat.message, 320)}</span></li>)}</ul> : null}
    <section className={css.subCard}><h5>{t(K('hub.insights.recommendations.title'))}</h5><p className={css.bodyNote}>{t(K('hub.insights.recommendations.help'))}</p>{report.recommendations.length === 0 ? <p className={css.emptyInline} data-hub-recommendations-empty>{t(K('hub.insights.recommendations.empty'))}</p> : <ol className={css.recommendations}>{report.recommendations.map(item => <li key={item.id} className={css.recommendation} data-hub-recommendation={item.id} data-recommendation-kind={item.kind} data-recommendation-priority={item.priority}>
      <div className={css.recHead}><span className={css.pill} data-priority={item.priority}>{t(K('hub.insights.priority.' + item.priority))}</span><strong>{t(K('hub.insights.kind.' + item.kind))}</strong><span className={css.pillMuted}>{t(K('hub.insights.recommendations.advisory_badge'))}</span></div>
      <p>{redactSensitiveText(item.summary, 420)}</p><p className={css.mutedNote}>{t(K('hub.insights.recommendations.target'))}: {item.target.dimension} · {redactSensitiveText(item.target.label, 160)}</p>
      <p className={css.mutedNote}>{t(K('hub.insights.recommendations.evidence'), { runs: item.evidence.runs, rate: item.evidence.completionRate === null ? '—' : formatRate(item.evidence.completionRate) })}{item.evidence.other ? ' · ' + redactSensitiveText(item.evidence.other.label, 120) + ': ' + item.evidence.other.runs + ' / ' + (item.evidence.other.completionRate === null ? '—' : formatRate(item.evidence.other.completionRate)) : ''}</p>
      {item.caveats.length > 0 ? <ul className={css.compactList}>{item.caveats.map((c, i) => <li key={i}>{redactSensitiveText(c, 220)}</li>)}</ul> : null}<p className={css.scopeNote}>{t(K('hub.insights.recommendations.requires_review'))}</p>
    </li>)}</ol>}</section>
    <section className={css.subCard}><h5>{t(K('hub.insights.cohorts.title'))}</h5><p className={css.bodyNote}>{t(K('hub.insights.cohorts.help'))}</p><div className={css.cohortGrid}>
      {report.cohorts.templates.map(row => <article key={'template:' + row.template} className={css.cohort} data-hub-cohort="template" data-cohort-meets={row.meetsMinSamples}><div className={css.recHead}><strong>{redactSensitiveText(row.template, 120)}</strong><span className={css.pillMuted}>{row.meetsMinSamples ? t(K('hub.insights.cohorts.enough')) : t(K('hub.insights.cohorts.below'))}</span></div><CohortMetrics row={row} t={t} /></article>)}
      {report.cohorts.roles.map(row => <article key={'role:' + row.role} className={css.cohort} data-hub-cohort="role" data-cohort-meets={row.meetsMinSamples}><div className={css.recHead}><strong>{t(K('hub.insights.cohorts.role'))}: {redactSensitiveText(row.role, 100)}</strong><span className={css.pillMuted}>{row.meetsMinSamples ? t(K('hub.insights.cohorts.enough')) : t(K('hub.insights.cohorts.below'))}</span></div><CohortMetrics row={row} t={t} /><p className={css.mutedNote}>{t(K('hub.insights.cohorts.role_detail'), { observations: row.members.observations, idle: row.members.idle, working: row.members.working, removed: row.members.removed, attributed: row.usageAttribution.attributedRequests, unattributed: row.usageAttribution.unattributedTeamRequests })}</p></article>)}
      {report.cohorts.models.map(row => <article key={'model:' + row.model} className={css.cohort} data-hub-cohort="model" data-cohort-meets={row.meetsMinSamples}><div className={css.recHead}><strong>{redactSensitiveText(row.model, 120)}</strong><span className={css.pillMuted}>{row.meetsMinSamples ? t(K('hub.insights.cohorts.enough')) : t(K('hub.insights.cohorts.below'))}</span></div><CohortMetrics row={row} t={t} /></article>)}
      {report.cohorts.templates.length + report.cohorts.roles.length + report.cohorts.models.length === 0 ? <p className={css.emptyInline}>{t(K('hub.insights.cohorts.empty'))}</p> : null}
    </div></section>
  </div>
}

/* ------------------------------- Audit chain verification ------------------------------- */
function AuditSection({ t, scope, fetchImpl, pollMs }: { t: TFn; scope: HubScope; fetchImpl: HubFetch; pollMs: number }): ReactNode {
  const audit = useHubResource(true, scope.sessionId + ':' + scope.teamId + ':audit-verify', pollMs, signal => fetchAuditVerification(scope, fetchImpl, signal)); const staleRef = useRef<HTMLDivElement | null>(null)
  const status = audit.loading && !audit.data ? 'loading' : audit.error ? (audit.data ? 'stale' : 'error') : 'ready'
  return <section className={css.card} data-hub-section="audit-verify" data-hub-status={status} data-hub-audit-state={audit.data?.status ?? ''} data-hub-audit-ok={audit.data ? String(audit.data.ok) : ''} aria-busy={audit.refreshing || audit.loading} aria-labelledby="hub-audit-title">
    <header className={css.sectionHead}><div><p className={css.eyebrow}>{t(K('hub.audit.eyebrow'))}</p><h3 id="hub-audit-title">{t(K('hub.audit.title'))}</h3><p className={css.subtitle}>{t(K('hub.audit.subtitle'))}</p></div><div className={css.headActions}><button type="button" className={css.btn} data-hub-action="verify-audit" onClick={audit.retry} disabled={audit.refreshing || audit.loading}>{audit.refreshing ? t(K('hub.refreshing')) : t(K('hub.audit.verify_again'))}</button></div></header>
    <p className={css.scopeNote}>{t(K('hub.audit.metadata_only'))}</p>
    <ResourceGate resource={audit} t={t} what="hub.audit.name" staleRef={staleRef}>{(data): ReactNode => <AuditBody envelope={data} t={t} />}</ResourceGate>
  </section>
}
function AuditBody({ envelope, t }: { envelope: AuditVerificationEnvelope; t: TFn }): ReactNode {
  const v = envelope.verification; const tampered = v.status === 'tampered' || v.ok === false
  return <div className={css.auditBody} data-hub-tamper={tampered ? 'true' : 'false'}>
    <div className={tampered ? css.tamperBanner : css.intactBanner} role={tampered ? 'alert' : 'status'} data-hub-audit-banner>
      <span className={css.bigStatus}>{t(K('hub.audit.state.' + v.status))}</span><div><strong>{tampered ? t(K('hub.audit.tamper_title')) : t(K('hub.audit.' + v.status))}</strong><p>{tampered ? t(K('hub.audit.tamper_body')) : t(K('hub.audit.' + v.status + '_body'))}</p></div>
    </div>
    <dl className={css.statGrid}><div><dt>{t(K('hub.audit.algorithm'))}</dt><dd><code>{envelope.algorithm}</code></dd></div><div><dt>{t(K('hub.audit.segments'))}</dt><dd>{v.segments}</dd></div><div><dt>{t(K('hub.audit.records'))}</dt><dd>{v.records}</dd></div><div><dt>{t(K('hub.audit.chained'))}</dt><dd data-hub-audit-chained>{v.chained}</dd></div><div><dt>{t(K('hub.audit.unchained'))}</dt><dd data-hub-audit-unchained>{v.unchained}</dd></div></dl>
    <p className={css.mutedNote}>{t(K('hub.audit.checked_at'), { time: formatWhen(envelope.generatedAtMs) })}</p>
    {v.head ? <dl className={css.metaGrid}><div><dt>{t(K('hub.audit.head'))}</dt><dd title={v.head.hash}><code>{v.head.seq !== undefined ? 'seq ' + v.head.seq : ''} {shortCommit(v.head.hash, 20)}</code></dd></div>{v.anchorHead ? <div><dt>{t(K('hub.audit.anchor'))}</dt><dd title={v.anchorHead.hash}><code>{v.anchorHead.seq !== undefined ? 'seq ' + v.anchorHead.seq : ''} {shortCommit(v.anchorHead.hash, 20)}</code></dd></div> : null}</dl> : null}
    {v.unchained > 0 ? <p className={css.warnNote} data-hub-audit-unchained-warning>{t(K('hub.audit.unchained_warning'), { count: v.unchained })}</p> : null}
    {v.issues.length > 0 ? <div className={css.issueList}><h5>{t(K('hub.audit.issues'))}</h5><ul>{v.issues.map((issue, index) => <li key={index} data-hub-audit-issue={issue.code} data-issue-severity={issue.severity} className={issue.severity === 'tamper' ? css.issueTamper : css.issueWarning}><div><strong>{t(K('hub.audit.severity.' + issue.severity))}</strong> · <code>{issue.code}</code></div><p>{t(K('hub.audit.issue_location'), { segment: redactSensitiveText(issue.segment, 80), line: issue.line === undefined ? '—' : issue.line, seq: issue.seq === undefined ? '—' : issue.seq })}</p><p>{redactSensitiveText(issue.detail, 320)}</p></li>)}</ul></div> : null}
    <div className={css.trustBox} data-hub-audit-limits><h5>{t(K('hub.audit.limits_title'))}</h5><ul><li>{t(K('hub.audit.limit_evident'))}</li><li>{t(K('hub.audit.limit_local_anchor'))}</li><li>{t(K('hub.audit.limit_rotation'))}</li></ul></div>
    {v.note ? <p className={css.mutedNote}>{t(K('hub.audit.server_note'))}: {redactSensitiveText(v.note, 360)}</p> : null}
  </div>
}
/* ------------------------------- Recovery: explicit, confirmed file rollback ------------------------------- */
function surfaceKey(surface: string, suffix: string): string { return ['filesystem', 'shell', 'network', 'mcp'].includes(surface) ? 'hub.recovery.surface.' + surface + '.' + suffix : 'hub.recovery.surface.other.' + suffix }
interface ScopedOutcome { readonly result: RecoveryRollbackResult; readonly httpStatus: number; readonly worktreeId: string | null }

function RecoverySection({ t, scope, fetchImpl }: { t: TFn; scope: HubScope; fetchImpl: HubFetch }): ReactNode {
  const [selectorInput, setSelectorInput] = useState('')
  const [worktreeId, setWorktreeId] = useState<string | null>(null)
  const [scopeError, setScopeError] = useState(false)
  const [scopeNotice, setScopeNotice] = useState(false)
  const recoveryScope: RecoveryScope = { sessionId: scope.sessionId, teamId: scope.teamId, ...(worktreeId === null ? {} : { worktreeId }) }
  const scopeKey = scope.sessionId + ':' + scope.teamId + ':recovery:' + (worktreeId === null ? 'primary' : 'worktree:' + worktreeId)
  const recovery = useHubResource(true, scopeKey, 0, signal => fetchRecoverySnapshot(recoveryScope, fetchImpl, signal))
  const staleRef = useRef<HTMLDivElement | null>(null)
  const feedbackRef = useRef<HTMLDivElement | null>(null)
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([])
  const [dialog, setDialog] = useState(false)
  const [forceAck, setForceAck] = useState(false)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<HubRequestError | null>(null)
  const [outcome, setOutcome] = useState<ScopedOutcome | null>(null)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  // Never present a snapshot returned for another scope, even during the render before the new request starts.
  const matching = recovery.data !== null && (worktreeId === null
    ? recovery.data.scope.kind === 'primary' && recovery.data.scope.worktreeId === null
    : recovery.data.scope.kind === 'worktree' && recovery.data.scope.worktreeId === worktreeId)
  const data = matching ? recovery.data : null
  const scopedResource: Resource<RecoverySnapshot> = data === null && recovery.data !== null
    ? { ...recovery, data: null, error: null, loading: true, refreshing: true }
    : { ...recovery, data }
  const receipts = data?.receipts ?? []
  const selectable = receipts.filter(selectableReceipt)
  const selected = selectable.filter(item => selectedIds.includes(item.id))
  const needsForce = selected.some(item => item.requiresForce)

  useEffect(() => {
    setSelectedIds([]); setDialog(false); setForceAck(false); setActionError(null); setOutcome(null); setFeedback(null)
  }, [worktreeId])
  useEffect(() => {
    const valid = new Set((data?.receipts ?? []).filter(selectableReceipt).map(item => item.id))
    setSelectedIds(ids => ids.some(id => !valid.has(id)) ? ids.filter(id => valid.has(id)) : ids)
  }, [data])
  useEffect(() => { if (feedback) feedbackRef.current?.focus() }, [feedback])

  function toggle(id: string): void {
    if (busy) return
    setSelectedIds(ids => ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]); setFeedback(null)
  }
  function applyScope(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault(); if (busy) return
    const normalized = normalizeWorktreeSelector(selectorInput)
    if (!normalized.ok) { setScopeError(true); return }
    setScopeError(false); setSelectorInput(normalized.value ?? '')
    if (normalized.value === worktreeId) { setScopeNotice(false); recovery.retry(); return }
    setScopeNotice(true); setWorktreeId(normalized.value)
  }
  function clearScope(): void {
    if (busy) return
    setSelectorInput(''); setScopeError(false)
    if (worktreeId === null) { setScopeNotice(false); recovery.retry(); return }
    setScopeNotice(true); setWorktreeId(null)
  }
  function scopeLabel(id: string | null): string {
    return id === null ? t(K('hub.recovery.modal.scope_primary')) : t(K('hub.recovery.modal.scope_worktree'), { id })
  }
  function openDialog(): void {
    if (selected.length === 0 || busy) return
    setActionError(null); setForceAck(false); setDialog(true)
  }
  async function confirmRollback(): Promise<void> {
    if (selected.length === 0 || (needsForce && !forceAck) || busy) return
    setBusy(true); setActionError(null)
    const requestedWorktreeId = worktreeId
    const requestedScope: RecoveryScope = { sessionId: scope.sessionId, teamId: scope.teamId, ...(requestedWorktreeId === null ? {} : { worktreeId: requestedWorktreeId }) }
    try {
      const response = await rollbackReceipts(requestedScope, selected.map(item => item.id), needsForce && forceAck, fetchImpl)
      setDialog(false); setOutcome({ ...response, worktreeId: requestedWorktreeId }); setSelectedIds([])
      const refused = response.result.results.filter(item => item.status === 'refused').length
      const restored = response.result.results.filter(item => item.status === 'restored').length
      setFeedback(response.result.ok && response.result.status === 'completed'
        ? { tone: 'success', message: t(K('hub.recovery.rollback.completed_summary'), { restored, unchanged: response.result.results.length - restored - refused, refused }) }
        : { tone: 'error', title: t(K('hub.recovery.rollback.refused_title')), message: t(K('hub.recovery.rollback.refused_summary'), { restored, refused }), code: response.result.code, detail: response.result.error ? redactSensitiveText(response.result.error, 240) : undefined })
      recovery.retry()
    } catch (cause) {
      setActionError(cause instanceof HubRequestError ? cause : new HubRequestError('rollback_failed', 'Rollback was not accepted'))
    } finally { setBusy(false) }
  }
  const status = data === null ? (recovery.error && recovery.data === null ? 'error' : 'loading') : recovery.error ? 'stale' : 'ready'
  const activeScopeId = worktreeId ?? 'primary'
  const activeLabel = worktreeId === null ? t(K('hub.recovery.scope.active_primary')) : t(K('hub.recovery.scope.active_worktree'), { id: worktreeId })
  const outcomeScope = outcome === null ? '' : scopeLabel(outcome.worktreeId)

  return <section className={css.card} data-hub-section="recovery" data-hub-recovery-worktree={activeScopeId} data-hub-status={status} aria-busy={recovery.refreshing || recovery.loading || busy} aria-labelledby="hub-recovery-title">
    <header className={css.sectionHead}><div><p className={css.eyebrow}>{t(K('hub.recovery.eyebrow'))}</p><h3 id="hub-recovery-title">{t(K('hub.recovery.title'))}</h3><p className={css.subtitle}>{t(K('hub.recovery.subtitle'))}</p></div><div className={css.headActions}><button type="button" className={css.btn} data-hub-action="refresh-recovery" onClick={recovery.retry} disabled={recovery.refreshing || recovery.loading || busy || (recovery.data !== null && !matching)}>{recovery.refreshing ? t(K('hub.refreshing')) : t(K('hub.refresh'))}</button></div></header>
    <p className={css.scopeNote}>{t(K('hub.recovery.manual_only'))}</p>
    <form className={css.scopeForm} onSubmit={applyScope} noValidate data-hub-scope-form>
      <div className={css.scopeField}>
        <label htmlFor="hub-recovery-worktree-input">{t(K('hub.recovery.scope.selector_label'))}</label>
        <input id="hub-recovery-worktree-input" type="text" inputMode="text" autoComplete="off" spellCheck={false} value={selectorInput} placeholder={t(K('hub.recovery.scope.placeholder'))} onChange={event => { setSelectorInput(event.target.value); if (scopeError) setScopeError(false) }} disabled={busy} aria-invalid={scopeError ? true : undefined} aria-describedby="hub-recovery-scope-help" data-hub-worktree-input />
        <p id="hub-recovery-scope-help" className={css.mutedNote}>{t(K('hub.recovery.scope.selector_help'))}</p>
      </div>
      <p className={css.scopeAuth}>{t(K('hub.recovery.scope.authorization_note'))}</p>
      {scopeError ? <p className={css.scopeError} role="alert" data-hub-scope-error>{t(K('hub.recovery.scope.invalid'))}</p> : null}
      <div className={css.scopeActions}>
        <button type="submit" className={css.btnPrimary} data-hub-action="apply-recovery-scope" disabled={busy}>{t(K('hub.recovery.scope.apply'))}</button>
        <button type="button" className={css.btn} data-hub-action="clear-recovery-scope" onClick={clearScope} disabled={busy || (worktreeId === null && selectorInput === '')}>{t(K('hub.recovery.scope.clear'))}</button>
      </div>
    </form>
    <div className={worktreeId === null ? css.scopeBarPrimary : css.scopeBarWorktree} role="status" data-hub-active-scope={activeScopeId} aria-live="polite">
      <strong>{activeLabel}</strong>
      {worktreeId !== null ? <span>{t(K('hub.recovery.scope.unverified'))}</span> : <span>{t(K('hub.recovery.scope.primary_help'))}</span>}
    </div>
    {scopeNotice ? <p className={css.infoBanner} role="status" data-hub-scope-changed>{t(K('hub.recovery.scope.changed'))}</p> : null}
    <ResourceGate resource={scopedResource} t={t} what="hub.recovery.name" staleRef={staleRef}>{(snapshot): ReactNode => <RecoveryBody snapshot={snapshot} t={t} selectedIds={selectedIds} toggle={toggle} />}</ResourceGate>
    {data ? <div className={css.rollbackBar}><div><strong>{t(K('hub.recovery.selected'), { count: selected.length })}</strong><p className={css.mutedNote}>{t(K('hub.recovery.selected_help'))}</p></div><button type="button" className={css.btnDanger} data-hub-action="open-rollback" onClick={openDialog} disabled={selected.length === 0 || busy}>{t(K('hub.recovery.rollback.open'))}</button></div> : null}
    <FeedbackView value={feedback} t={t} focusRef={feedbackRef} />
    {outcome ? <div className={outcome.result.status === 'completed' ? css.outcomeOk : css.outcomeRefused} role={outcome.result.status === 'completed' ? 'status' : 'alert'} data-hub-rollback-result data-rollback-status={outcome.result.status} data-rollback-http={outcome.httpStatus} data-hub-outcome-scope={outcome.worktreeId ?? 'primary'}>
      <h5>{t(K('hub.recovery.outcome.title'))} · {t(K('hub.recovery.outcome.status.' + outcome.result.status))}</h5>
      <p className={css.mutedNote} data-hub-outcome-scope-note>{t(K('hub.recovery.outcome.scope'), { scope: outcomeScope })}</p>
      {outcome.result.code ? <p><code>{outcome.result.code}</code> {outcome.result.error ? redactSensitiveText(outcome.result.error, 260) : ''}</p> : null}
      {outcome.result.results.length > 0 ? <ul className={css.outcomeList}>{outcome.result.results.map(item => <li key={item.receiptId} data-hub-outcome-receipt={item.receiptId} data-outcome-status={item.status}><strong>{t(K('hub.recovery.outcome.item.' + item.status))}</strong> · <code>{item.receiptId}</code>{item.code ? <> · <code>{item.code}</code></> : null}{item.message ? <p>{redactSensitiveText(item.message, 220)}</p> : null}</li>)}</ul> : null}
      <p className={css.mutedNote}>{t(K('hub.recovery.outcome.boundary'))}</p>
    </div> : null}
    <Modal open={dialog} onClose={() => { if (!busy) setDialog(false) }} title={t(K('hub.recovery.modal.title'))} closeLabel={t(K('hub.close'))} description={t(K('hub.recovery.modal.description'))} className={css.modal + ' ' + theme.porcelainScope} footer={<><button type="button" className={css.btn} data-modal-autofocus data-hub-action="rollback-cancel" onClick={() => setDialog(false)} disabled={busy}>{t(K('hub.cancel'))}</button><button type="button" className={css.btnDanger} data-hub-action="rollback-confirm" onClick={() => void confirmRollback()} disabled={busy || selected.length === 0 || (needsForce && !forceAck)}>{busy ? t(K('hub.recovery.rollback.busy')) : t(K('hub.recovery.rollback.confirm'))}</button></>}>
      <div className={css.dialogBody} data-hub-dialog="rollback" data-hub-dialog-host="dsh-ui-primitives" data-hub-dialog-scope={worktreeId ?? 'primary'}>
        <p className={css.scopeNote} data-hub-dialog-scope-note>{t(K('hub.recovery.modal.scope'), { scope: scopeLabel(worktreeId) })}</p>
        <p>{t(K('hub.recovery.modal.overwrite_warning'))}</p>
        <ul className={css.dialogList}>{selected.map(item => <li key={item.id}><strong>{t(K('hub.recovery.operation.' + item.operation))}</strong> <code>{redactSensitiveText(item.target, 180)}</code><span>{t(K('hub.recovery.status.' + item.status))}{item.requiresForce ? ' · ' + t(K('hub.recovery.force_required')) : ''}</span></li>)}</ul>
        <p className={css.warnNote}>{t(K('hub.recovery.modal.files_only'))}</p>
        {needsForce ? <label className={css.forceCheck} data-hub-force-label><input type="checkbox" data-hub-force checked={forceAck} onChange={event => setForceAck(event.target.checked)} disabled={busy} /><span>{t(K('hub.recovery.modal.force_ack'))}</span></label> : null}
        <p className={css.mutedNote}>{t(K('hub.recovery.modal.no_auto'))}</p>
        {actionError ? <div className={css.inlineError} role="alert" data-hub-rollback-error data-hub-error-code={actionError.code}><strong>{errorText(actionError, t).title}</strong><p>{errorText(actionError, t).detail}</p><p>{t(K('hub.recovery.rollback.uncertain'))}</p><p>{t(K('hub.recovery.outcome.unknown_boundary'))}</p><code className={css.codeTag}>{actionError.code}</code></div> : null}
      </div>
    </Modal>
  </section>
}

function RecoveryBody({ snapshot, t, selectedIds, toggle }: { snapshot: RecoverySnapshot; t: TFn; selectedIds: readonly string[]; toggle: (id: string) => void }): ReactNode {
  const journalTone = snapshot.journal.status === 'corrupt' ? css.inlineError : css.infoBanner
  return <div className={css.recoveryBody} data-hub-recovery-scope={snapshot.scope.kind} data-hub-journal-status={snapshot.journal.status}>
    <div className={css.recoveryTop}><div><span className={css.pill}>{snapshot.scope.kind === 'worktree' ? t(K('hub.recovery.scope.worktree')) : t(K('hub.recovery.scope.primary'))}</span>{snapshot.scope.worktreeId ? <code>{snapshot.scope.worktreeId}</code> : null}</div><span className={css.pillMuted} data-hub-journal={snapshot.journal.status}>{t(K('hub.recovery.journal.' + snapshot.journal.status))}</span></div>
    {snapshot.scope.root ? <p className={css.scopeRoot} data-hub-recovery-root><span>{t(K('hub.recovery.scope.root_label'))}:</span> <code>{redactSensitiveText(snapshot.scope.root, 240)}</code></p> : null}
    <p className={css.bodyNote}>{snapshot.scope.kind === 'worktree' ? t(K('hub.recovery.scope.worktree_help')) : t(K('hub.recovery.scope.primary_help'))}</p>
    <div className={journalTone} role={snapshot.journal.status === 'corrupt' ? 'alert' : 'status'} data-hub-journal-notice><strong>{t(K('hub.recovery.journal.' + snapshot.journal.status + '_title'))}</strong><p>{snapshot.journal.status === 'corrupt' ? t(K('hub.recovery.journal.corrupt_body')) : snapshot.journal.status === 'empty' ? t(K('hub.recovery.journal.empty_body')) : t(K('hub.recovery.journal.valid_body'))}</p>{snapshot.journal.reason ? <p className={css.feedbackDetail}>{redactSensitiveText(snapshot.journal.reason, 260)}</p> : null}<p className={css.mutedNote}>{t(K('hub.recovery.journal.meta'), { generation: snapshot.journal.generation, count: snapshot.journal.receiptCount, digest: shortCommit(snapshot.journal.revisionDigest, 16), pending: snapshot.journal.pendingReceiptIds.length })}</p></div>
    {!snapshot.hooksInstalled ? <p className={css.warnNote} data-hub-hooks-warning>{t(K('hub.recovery.hooks_warning'))}</p> : null}
    {snapshot.unconfirmedReceiptIds.length > 0 || snapshot.journal.pendingReceiptIds.length > 0 ? <div className={css.warnBox} data-hub-pending-warning><strong>{t(K('hub.recovery.pending_title'))}</strong><p>{t(K('hub.recovery.pending_body'), { pending: snapshot.journal.pendingReceiptIds.length, unconfirmed: snapshot.unconfirmedReceiptIds.length })}</p></div> : null}
    <div className={css.managedLine}><span>{t(K('hub.recovery.managed_tools'))}:</span>{snapshot.managedTools.length > 0 ? snapshot.managedTools.map(tool => <code key={tool}>{tool}</code>) : <span>—</span>}</div>
    <section className={css.subCard} aria-labelledby="hub-receipts-title"><div className={css.subHead}><h5 id="hub-receipts-title">{t(K('hub.recovery.receipts.title'), { count: snapshot.receipts.length })}</h5></div>
      {snapshot.receipts.length === 0 ? <p className={css.emptyBox} data-hub-receipts-empty>{t(K('hub.recovery.receipts.empty'))}</p> : <div className={css.receiptList}>{snapshot.receipts.map(receipt => { const can = selectableReceipt(receipt); return <article key={receipt.id} className={css.receiptCard} data-hub-receipt={receipt.id} data-receipt-status={receipt.status} data-receipt-operation={receipt.operation} data-receipt-restore={receipt.restoreAvailable ? 'available' : 'unavailable'} data-receipt-force={receipt.requiresForce ? 'true' : 'false'}>
        <header className={css.receiptHead}><div><span className={css.opBadge} data-op={receipt.operation}>{t(K('hub.recovery.operation.' + receipt.operation))}</span><code className={css.targetPath}>{redactSensitiveText(receipt.target, 240)}</code></div><span className={css.statusBadge} data-status={receipt.status}>{t(K('hub.recovery.status.' + receipt.status))}</span></header>
        <p className={css.mutedNote}>{t(K('hub.recovery.receipt_id'))}: <code>{receipt.id}</code> · {t(K('hub.recovery.restore_count'), { count: receipt.restoreCount })}</p>
        <dl className={css.metaGrid}><div><dt>{t(K('hub.recovery.pre_image'))}</dt><dd data-hub-pre-image>{receiptImageLabel(receipt.preImage)}</dd></div><div><dt>{t(K('hub.recovery.baseline'))}</dt><dd data-hub-baseline={receiptBaseline(receipt)}>{t(K('hub.recovery.baseline.' + receiptBaseline(receipt)))}</dd></div><div><dt>{t(K('hub.recovery.updated'))}</dt><dd>{formatWhen(receipt.updatedAt)}</dd></div></dl>
        {receipt.status === 'unknown' ? <p className={css.warnNote} data-hub-unconfirmed>{t(K('hub.recovery.unconfirmed'))}</p> : null}
        {receipt.status === 'pending' ? <p className={css.inlineError} role="note">{t(K('hub.recovery.in_flight'))}</p> : null}
        {receipt.requiresForce && can ? <p className={css.warnNote} data-hub-receipt-force-warning>{t(K('hub.recovery.force_warning'))}</p> : null}
        {receipt.unknownReason ? <p className={css.mutedNote}>{t(K('hub.recovery.unknown_reason'))}: {redactSensitiveText(receipt.unknownReason, 240)}</p> : null}{receipt.note ? <p className={css.mutedNote}>{t(K('hub.recovery.note'))}: {redactSensitiveText(receipt.note, 240)}</p> : null}
        {can ? <label className={css.receiptCheck}><input type="checkbox" data-hub-select-receipt={receipt.id} checked={selectedIds.includes(receipt.id)} onChange={() => toggle(receipt.id)} /><span>{t(K('hub.recovery.select_receipt'))}</span></label> : <p className={css.mutedNote} data-hub-not-selectable>{t(K('hub.recovery.not_selectable.' + (receipt.status === 'pending' ? 'pending' : receipt.status === 'rolled_back' ? 'rolled_back' : 'unavailable')))}</p>}
      </article>})}</div>}
    </section>
    <section className={css.subCard} data-hub-boundary><h5>{t(K('hub.recovery.boundary.title'))}</h5><p className={css.bodyNote}>{t(K('hub.recovery.boundary.files_only'))}</p><ul className={css.surfaceList}>{snapshot.classifications.map(row => <li key={row.surface} className={row.tracked && row.reversible && row.rollbackAvailable ? css.surfaceTracked : css.surfaceRefused} data-hub-surface={row.surface} data-surface-tracked={row.tracked} data-surface-reversible={row.reversible} data-surface-rollback={row.rollbackAvailable}><div><strong>{t(K(surfaceKey(row.surface, 'title')))}</strong><p>{t(K(surfaceKey(row.surface, 'body')))}</p>{!['filesystem', 'shell', 'network', 'mcp'].includes(row.surface) ? <p className={css.mutedNote}>{t(K('hub.recovery.surface.other_label'))}: {redactSensitiveText(row.surface, 80)}</p> : null}{row.reason ? <p className={css.mutedNote}>{redactSensitiveText(row.reason, 220)}</p> : null}</div><div className={css.surfaceBadges}><span className={css.pillMuted}>{row.tracked ? t(K('hub.recovery.boundary.tracked')) : t(K('hub.recovery.boundary.untracked'))}</span><span className={css.pillMuted}>{row.reversible ? t(K('hub.recovery.boundary.reversible')) : t(K('hub.recovery.boundary.not_reversible'))}</span>{row.rollbackAvailable ? null : <span className={css.refuseBadge} data-hub-no-rollback>{t(K('hub.recovery.boundary.no_rollback'))}</span>}</div></li>)}</ul><p className={css.mutedNote}>{t(K('hub.recovery.boundary.unsafe_note'))}</p><p className={css.warnNote} data-hub-unobserved-warning>{t(K('hub.recovery.boundary.unobserved_note'))}</p>{snapshot.boundary.statement ? <p className={css.mutedNote}>{t(K('hub.recovery.boundary.server_statement'))}: {redactSensitiveText(snapshot.boundary.statement, 360)}</p> : null}</section>
    <div className={css.advisoryGrid}>
      <section className={css.subCard} data-hub-checkpoint={snapshot.checkpoint.status}><h5>{t(K('hub.recovery.checkpoint.title'))}</h5><p><span className={css.pillMuted}>{t(K('hub.recovery.checkpoint.' + snapshot.checkpoint.status))}</span></p><p className={css.bodyNote}>{t(K('hub.recovery.checkpoint.body'))}</p>{snapshot.checkpoint.reason ? <p className={css.mutedNote}>{redactSensitiveText(snapshot.checkpoint.reason, 220)}</p> : null}{snapshot.checkpoint.generation !== undefined ? <p className={css.mutedNote}>{t(K('hub.recovery.checkpoint.meta'), { generation: snapshot.checkpoint.generation })}</p> : null}</section>
      <section className={css.subCard} data-hub-git-checkpoints={snapshot.gitCheckpoints.status}><h5>{t(K('hub.recovery.git.title'))}</h5><p><span className={css.pillMuted}>{t(K('hub.recovery.git.' + snapshot.gitCheckpoints.status))}</span></p><p className={css.bodyNote}>{t(K('hub.recovery.git.body'))}</p>{snapshot.gitCheckpoints.reason ? <p className={css.mutedNote}>{redactSensitiveText(snapshot.gitCheckpoints.reason, 220)}</p> : null}{snapshot.gitCheckpoints.entries.length > 0 ? <ul className={css.compactList}>{snapshot.gitCheckpoints.entries.map((entry, index) => <li key={index}><code>{entry.worktreeId}</code> · <code title={entry.commit}>{shortCommit(entry.commit, 12)}</code> · {t(K(entry.committed ? 'hub.recovery.git.committed' : 'hub.recovery.git.not_committed'))}</li>)}</ul> : null}<p className={css.mutedNote}>{t(K('hub.recovery.git.advisory'))}</p></section>
    </div>
    {snapshot.note ? <p className={css.mutedNote}>{t(K('hub.audit.server_note'))}: {redactSensitiveText(snapshot.note, 300)}</p> : null}
  </div>
}

/* ------------------------------- Mounted owner-only hub ------------------------------- */
export interface OperationsHubPanelProps {
  readonly sessionId: string; readonly teamId: string; readonly active: boolean; readonly t: TFn;
  readonly fetchImpl?: HubFetch; readonly pollMs?: number;
}
export function OperationsHubPanel({ sessionId, teamId, active, t, fetchImpl = fetch, pollMs = DEFAULT_HUB_POLL_MS }: OperationsHubPanelProps): ReactNode {
  if (!active) return null
  const scope: HubScope = { sessionId, teamId }
  return <div className={css.hub + ' ' + theme.porcelainScope} data-operations-hub data-hub-scope={teamId}>
    <header className={css.hubHead}><p className={css.eyebrow}>{t(K('hub.eyebrow'))}</p><h3>{t(K('hub.title'))}</h3><p className={css.subtitle}>{t(K('hub.subtitle'))}</p></header>
    <QueueSection t={t} scope={scope} fetchImpl={fetchImpl} pollMs={pollMs} />
    <InsightsSection t={t} scope={scope} fetchImpl={fetchImpl} pollMs={pollMs} />
    <AuditSection t={t} scope={scope} fetchImpl={fetchImpl} pollMs={pollMs} />
    <RecoverySection t={t} scope={scope} fetchImpl={fetchImpl} />
  </div>
}
