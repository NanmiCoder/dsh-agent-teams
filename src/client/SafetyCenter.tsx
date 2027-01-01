/** Direct owner safety, secrets, audit and cost console. Uses only wired integration actions; unsupported host operations are disclosed, not simulated. */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import css from './SafetyCenter.module.css'
import { downloadTextFile, safeFileSlug } from './v05-model.ts'
import {
  activateEmergencyStop, clearEmergencyStop, clearNetworkPolicy, exportSecurityAudit, fetchSecuritySnapshot, fetchUsageForecast, fetchUsageReport,
  issueSecretLease, listSecretLeases, recordUsageEstimate, registerSecretReference, revokeSecretLease, runUsagePreflight, setNetworkPolicy, verifyExportedSecurityAudit,
  type AuditVerificationResult, type EmergencyStopResponse, type ExportedSecurityAudit, type SecuritySnapshot, type SecretLeaseView, type SecretListResponse,
  type UsageForecastResponse, type UsageForecastView, type UsagePreflightResponse, type UsageReportResponse, type UsageReportView, type UsageRecordResultView,
} from './integration-api.ts'
import { safetyHasMessage, safetyTranslator, type SafetyTranslate } from './safety-locales.ts'
import {
  DEFAULT_ESTIMATE_DRAFT, DEFAULT_LEASE_DRAFT, DEFAULT_NETWORK_DRAFT, SECRET_PROVIDERS, aggregateTokens, approvalAuditRows, auditComparisonKey, auditEventLabel, auditStatusText,
  budgetStateText, enumText, forecastGroups, grantLevelText, routeSourceText, networkDraftFromPolicy, parseAuditBundle, parseAuditLimit, parseTrustedHead, preflightVerdictText, preflightView, projectMembers, reasonLabel, reportCostCaption,
  riskText, roleEnforced, roleMatrixRows, safetyCost, safetyCostNote, safetyCostText, safetyDateTime, safetyDuration, safetyErrorDetail, safetyErrorInfo, safetyInt, safetyList, safetyRaw,
  scopeHeadroomText, splitList, toolsGrantText, validateEstimateDraft, validateLeaseDraft, validateNetworkDraft, validatePreflightDraft, validateRegisterDraft,
  type EstimateDraft, type IssueLeaseDraft, type NetworkDraft, type PreflightDraft, type RegisterReferenceDraft, type SafetyErrorInfo, type SafetyMemberLike,
} from './safety-model.ts'

type CenterMode = 'overview' | 'approvals' | 'secrets' | 'audit' | 'cost'
type CostMode = 'report' | 'forecast' | 'preflight' | 'estimate'
type NoticeTone = 'success' | 'warn' | 'danger' | 'info'
interface Notice { readonly tone: NoticeTone; readonly text: string; readonly detail?: string }
type SafetyDialog = { readonly kind: 'emergency_stop' | 'emergency_clear' } | { readonly kind: 'revoke_lease'; readonly lease: SecretLeaseView }
export interface SafetyCenterProps {
  readonly workspaceSessionId: string
  readonly teamId: string
  readonly teamName: string
  readonly lifecycleState: string
  readonly locale: string
  readonly members: readonly SafetyMemberLike[]
}
const MODES: readonly CenterMode[] = ['overview', 'approvals', 'secrets', 'audit', 'cost']
const COST_MODES: readonly CostMode[] = ['report', 'forecast', 'preflight', 'estimate']
const EMPTY_REF: RegisterReferenceDraft = { name: '', provider: 'env', reference: '' }
function errorText(error: unknown, locale: string): { readonly info: SafetyErrorInfo; readonly meta: string } { const info = safetyErrorInfo(error, locale); return { info, meta: safetyErrorMeta(info, locale) } }
function safetyErrorMeta(info: SafetyErrorInfo, locale: string): string { return safetyErrorDetail(info, safetyTranslator(locale)) }
function toneFor(state: string | undefined): NoticeTone { return state === 'ok' ? 'success' : state === 'warning' ? 'warn' : state === 'exhausted' ? 'danger' : 'info' }
function previewJson(value: unknown, max = 1400): string { try { const text = JSON.stringify(value, null, 2); if (text === undefined) return ''; return text.length > max ? text.slice(0, max) + '…' : text } catch { return '' } }
function ErrorBox({ info, meta, prefix, onRetry, tr, testId }: { readonly info: SafetyErrorInfo; readonly meta?: string; readonly prefix?: string; readonly onRetry?: () => void; readonly tr: SafetyTranslate; readonly testId: string }) {
  return <div className={css.errorBox} role="alert" data-safety-error={testId}>
    {prefix !== undefined && <strong className={css.errorTitle}>{prefix}</strong>}
    <span className={css.errorText}>{info.text}</span>
    <span className={css.errorMeta}>{meta ?? ''}</span>
    {onRetry !== undefined && <button type="button" className={css.secondaryButton} onClick={onRetry}>{tr('common.retry')}</button>}
  </div>
}

export function SafetyCenter({ workspaceSessionId, teamId, teamName, lifecycleState, locale, members }: SafetyCenterProps) {
  const tr = useMemo(() => safetyTranslator(locale), [locale])
  const session = workspaceSessionId.trim(); const live = lifecycleState === 'live'; const readable = session !== '' && teamId.trim() !== ''
  const mounted = useRef(true); useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [mode, setMode] = useState<CenterMode>('overview')
  const [costMode, setCostMode] = useState<CostMode>('report')
  const [snapshot, setSnapshot] = useState<SecuritySnapshot | undefined>(undefined)
  const [snapLoading, setSnapLoading] = useState(true); const [snapError, setSnapError] = useState<{ info: SafetyErrorInfo; meta: string } | undefined>()
  const [snapNonce, setSnapNonce] = useState(0)
  const [secrets, setSecrets] = useState<SecretListResponse | undefined>()
  const [secretsLoading, setSecretsLoading] = useState(false); const [secretsError, setSecretsError] = useState<{ info: SafetyErrorInfo; meta: string } | undefined>(); const [secretsNonce, setSecretsNonce] = useState(0)
  const [notice, setNotice] = useState<Notice | undefined>()
  const [actionError, setActionError] = useState<{ info: SafetyErrorInfo; meta: string; prefix?: string } | undefined>()
  const [busy, setBusy] = useState<string | undefined>()
  // Reset view when the selected team or workspace changes.
  const scopeKey = session + '|' + teamId + '|' + lifecycleState
  const scopeRef = useRef(scopeKey)
  useEffect(() => { if (scopeRef.current !== scopeKey) { scopeRef.current = scopeKey; setMode('overview'); setSnapshot(undefined); setSecrets(undefined); setNotice(undefined); setActionError(undefined); setExportedAudit(undefined); setVerifyResult(undefined); setReportResponse(undefined); setForecastResponse(undefined); setPreflightResponse(undefined); setEstimateResult(undefined); setSnapNonce(n => n + 1); setSecretsNonce(n => n + 1); setCostNonce(n => n + 1) } }, [scopeKey])
  const noticeRef = useRef<HTMLDivElement|null>(null); useEffect(() => { if (notice !== undefined) noticeRef.current?.focus() }, [notice])
  // Security snapshot is read-only and available even when the team is not live.
  useEffect(() => {
    if (!readable) { setSnapError(errorText(new Error('workspace/team unavailable'), locale)); setSnapLoading(false); return }
    const controller = new AbortController(); setSnapLoading(true); setSnapError(undefined)
    void fetchSecuritySnapshot(session, teamId, { signal: controller.signal }).then(value => { if (!controller.signal.aborted) { setSnapshot(value); setSnapLoading(false) } }, error => { if (!controller.signal.aborted) { setSnapError(errorText(error, locale)); setSnapLoading(false) } })
    return () => controller.abort()
  }, [session, teamId, readable, snapNonce, locale])
  // Operational secret listing is only requested for a live team. Non-live states show the snapshot summary and a truthful read-only explanation.
  useEffect(() => {
    if (!readable || !live) { setSecrets(undefined); setSecretsLoading(false); setSecretsError(undefined); return }
    const controller = new AbortController(); setSecretsLoading(true); setSecretsError(undefined)
    void listSecretLeases(session, teamId, { signal: controller.signal }).then(value => { if (!controller.signal.aborted) { setSecrets(value); setSecretsLoading(false) } }, error => { if (!controller.signal.aborted) { setSecretsError(errorText(error, locale)); setSecretsLoading(false) } })
    return () => controller.abort()
  }, [session, teamId, readable, live, secretsNonce, locale])
  const refreshSecurity = useCallback(() => { setSnapNonce(n => n + 1); if (live) setSecretsNonce(n => n + 1) }, [live])
  const refreshAll = useCallback(() => { setSnapNonce(n => n + 1); setSecretsNonce(n => n + 1); setCostNonce(n => n + 1) }, [])
  const security = snapshot?.hardening
  const rolePolicy = security?.rolePolicy
  const emergency = security?.emergencyControl
  const stopped = emergency?.stopped === true
  const corrupt = emergency?.corrupt === true
  const approvalRows = useMemo(() => approvalAuditRows(snapshot), [snapshot])
  const projectedMembers = useMemo(() => projectMembers(snapshot, members), [snapshot, members])
  const matrixRows = useMemo(() => roleMatrixRows(snapshot), [snapshot])

  // Local form drafts.
  const [networkDraft, setNetworkDraft] = useState<NetworkDraft>({ ...DEFAULT_NETWORK_DRAFT }); const [netFieldErrors, setNetFieldErrors] = useState<Partial<Record<keyof NetworkDraft, string>>>({})
  const [netTouched, setNetTouched] = useState(false)
  useEffect(() => { setNetworkDraft(networkDraftFromPolicy(snapshot?.network?.policy)); setNetFieldErrors({}); setNetTouched(false) }, [snapshot])
  const [refDraft, setRefDraft] = useState<RegisterReferenceDraft>({ ...EMPTY_REF }); const [refErrors, setRefErrors] = useState<Partial<Record<keyof RegisterReferenceDraft, string>>>({})
  const [leaseDraft, setLeaseDraft] = useState<IssueLeaseDraft>({ ...DEFAULT_LEASE_DRAFT }); const [leaseErrors, setLeaseErrors] = useState<Partial<Record<keyof IssueLeaseDraft, string>>>({})
  const [exportLimit, setExportLimit] = useState(''); const [exportLimitError, setExportLimitError] = useState<string | undefined>(); const [exportedAudit, setExportedAudit] = useState<ExportedSecurityAudit | undefined>(); const [exportText, setExportText] = useState(''); const [lastExportName, setLastExportName] = useState<string | undefined>(); const [lastExportTruncated, setLastExportTruncated] = useState(false)
  const [verifyDraft, setVerifyDraft] = useState(''); const [verifyDraftIsExport, setVerifyDraftIsExport] = useState(false); const [verifySeq, setVerifySeq] = useState(''); const [verifyHash, setVerifyHash] = useState(''); const [verifyError, setVerifyError] = useState<string | undefined>(); const [verifyResult, setVerifyResult] = useState<AuditVerificationResult | undefined>(); const [verifyCheckedKey, setVerifyCheckedKey] = useState<string | undefined>()
  const [dialog, setDialog] = useState<SafetyDialog | undefined>(); const [dialogReason, setDialogReason] = useState(''); const [dialogError, setDialogError] = useState<{ info: SafetyErrorInfo; meta: string } | undefined>(); const [dialogFieldError, setDialogFieldError] = useState<string | undefined>(); const dialogRef = useRef<HTMLDivElement|null>(null); const dialogTextRef = useRef<HTMLTextAreaElement|null>(null); const dialogErrorRef = useRef<HTMLDivElement|null>(null); const dialogReturnFocus = useRef<HTMLElement|null>(null)
  // Cost state.
  const [reportResponse, setReportResponse] = useState<UsageReportResponse | undefined>(); const [forecastResponse, setForecastResponse] = useState<UsageForecastResponse | undefined>(); const [costLoading, setCostLoading] = useState(false); const [costNonce, setCostNonce] = useState(0); const [reportError, setReportError] = useState<{ info: SafetyErrorInfo; meta: string } | undefined>(); const [forecastError, setForecastError] = useState<{ info: SafetyErrorInfo; meta: string } | undefined>()
  const [preflightDraft, setPreflightDraft] = useState<PreflightDraft>({ teamId, model: '', projectId: '', memberId: '', input: '', output: '', cacheRead: '0', cacheWrite: '0' }); const [preflightErrors, setPreflightErrors] = useState<Partial<Record<keyof PreflightDraft, string>>>({}); const [preflightResponse, setPreflightResponse] = useState<UsagePreflightResponse | undefined>(); const [preflightError, setPreflightError] = useState<{ info: SafetyErrorInfo; meta: string } | undefined>(); const [preflightBusy, setPreflightBusy] = useState(false)
  const [estimateDraft, setEstimateDraft] = useState<EstimateDraft>({ ...DEFAULT_ESTIMATE_DRAFT }); const [estimateErrors, setEstimateErrors] = useState<Partial<Record<keyof EstimateDraft, string>>>({}); const [estimateBusy, setEstimateBusy] = useState(false); const [estimateError, setEstimateError] = useState<{ info: SafetyErrorInfo; meta: string } | undefined>(); const [estimateResult, setEstimateResult] = useState<UsageRecordResultView | undefined>()
  useEffect(() => { setPreflightDraft(prev => prev.teamId === teamId ? prev : { ...prev, teamId }); setPreflightResponse(undefined); setPreflightErrors({}); setPreflightError(undefined) }, [teamId])
  // Usage reads never initialize the ledger and are loaded only when the cost center is visible/refreshed.
  useEffect(() => {
    if (mode !== 'cost' || !readable) return
    const controller = new AbortController(); setCostLoading(true); setReportError(undefined); setForecastError(undefined)
    void Promise.all([
      fetchUsageReport(session, teamId, { signal: controller.signal }).then(value => { if (!controller.signal.aborted) setReportResponse(value) }, error => { if (!controller.signal.aborted) { setReportError(errorText(error, locale)); setReportResponse(undefined) } }),
      fetchUsageForecast(session, teamId, { signal: controller.signal }).then(value => { if (!controller.signal.aborted) setForecastResponse(value) }, error => { if (!controller.signal.aborted) { setForecastError(errorText(error, locale)); setForecastResponse(undefined) } }),
    ]).finally(() => { if (!controller.signal.aborted) setCostLoading(false) })
    return () => controller.abort()
  }, [mode, session, teamId, readable, costNonce, locale])

  const fail = (error: unknown, prefix?: string) => { const mapped = errorText(error, locale); setNotice(undefined); setActionError({ ...mapped, ...(prefix === undefined ? {} : { prefix }) }); return mapped }
  const success = (text: string, tone: NoticeTone = 'success', detail?: string) => { setActionError(undefined); setNotice({ tone, text, ...(detail === undefined ? {} : { detail }) }) }

  // --- real wired actions ---
  const saveNetwork = async () => {
    if (busy !== undefined) return; setActionError(undefined); setNetTouched(true); const validation = validateNetworkDraft(networkDraft, tr); setNetFieldErrors(validation.errors); if (validation.policy === undefined) return
    setBusy('network_set'); try { await setNetworkPolicy(session, teamId, validation.policy); if (!mounted.current) return; success(tr('safety.netcfg.saved')); refreshSecurity() } catch (error) { if (mounted.current) fail(error, tr('safety.netcfg.title')) } finally { if (mounted.current) setBusy(undefined) }
  }
  const clearNetwork = async () => { if (busy !== undefined) return; setActionError(undefined); setBusy('network_clear'); try { await clearNetworkPolicy(session, teamId); if (!mounted.current) return; success(tr('safety.netcfg.cleared')); refreshSecurity() } catch (error) { if (mounted.current) fail(error, tr('safety.netcfg.title')) } finally { if (mounted.current) setBusy(undefined) } }
  const registerReference = async (event: FormEvent) => { event.preventDefault(); if (busy !== undefined) return; setActionError(undefined); const validation = validateRegisterDraft(refDraft, tr); setRefErrors(validation.errors); if (validation.request === undefined) return; setBusy('secret_register'); try { const response = await registerSecretReference(session, teamId, validation.request); if (!mounted.current) return; setRefDraft({ ...EMPTY_REF }); setRefErrors({}); success(tr('safety.sec.register.done', { name: response.reference?.name ?? validation.request.name })); refreshSecurity() } catch (error) { if (mounted.current) fail(error, tr('safety.sec.refs.registerTitle')) } finally { if (mounted.current) setBusy(undefined) } }
  const issueLease = async (event: FormEvent) => { event.preventDefault(); if (busy !== undefined) return; setActionError(undefined); const validation = validateLeaseDraft(leaseDraft, tr); setLeaseErrors(validation.errors); if (validation.request === undefined) return; setBusy('secret_issue_lease'); try { const response = await issueSecretLease(session, teamId, validation.request); if (!mounted.current) return; setLeaseDraft({ ...DEFAULT_LEASE_DRAFT }); setLeaseErrors({}); success(tr('safety.sec.issue.done', { id: response.lease?.leaseId ?? '' })); refreshSecurity() } catch (error) { if (mounted.current) fail(error, tr('safety.sec.issue.title')) } finally { if (mounted.current) setBusy(undefined) } }
  const openDialog = (next: SafetyDialog, trigger?: HTMLElement) => { dialogReturnFocus.current = trigger ?? null; setDialog(next); setDialogReason(''); setDialogError(undefined); setDialogFieldError(undefined) }
  const closeDialog = useCallback((force = false) => { if (!force && (busy === 'emergency' || busy === 'revoke' || busy !== undefined)) return; setDialog(undefined); setDialogError(undefined); setDialogFieldError(undefined); const target = dialogReturnFocus.current; dialogReturnFocus.current = null; if (target !== null && target.isConnected) target.focus() }, [busy])
  useEffect(() => {
    if (dialog === undefined) return;
    const id = window.setTimeout(() => {
      if (dialogTextRef.current !== null) { dialogTextRef.current.focus(); return }
      const fallback = dialogRef.current?.querySelector<HTMLElement>('[data-safety-dialog-cancel], button:not([disabled]), [tabindex]:not([tabindex="-1"])');
      (fallback ?? dialogRef.current)?.focus()
    }, 30);
    return () => window.clearTimeout(id)
  }, [dialog === undefined ? '' : dialog.kind + '|' + (dialog.kind === 'revoke_lease' ? dialog.lease.leaseId : '')])
  // Failures inside a dialog move keyboard focus to the announced error so keyboard users are not dropped to the page behind the modal.
  useEffect(() => { if (dialogError === undefined) return; dialogErrorRef.current?.focus() }, [dialogError])
  // Escape closes the modal even if focus has not yet moved inside it; busy operations stay guarded by closeDialog.
  useEffect(() => {
    if (dialog === undefined) return;
    const onKey = (event: KeyboardEvent) => { if (event.key !== 'Escape' || event.defaultPrevented) return; event.preventDefault(); closeDialog() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dialog, closeDialog])
  const submitDialog = async () => { if (dialog === undefined || busy === 'emergency' || busy === 'revoke') return; setDialogError(undefined); setDialogFieldError(undefined); if (dialog.kind === 'emergency_stop') { const reason = dialogReason.trim(); if (reason === '') { setDialogFieldError(tr('safety.ov.emergency.reasonRequired')); return } if (reason.length > 2000) { setDialogFieldError(tr('safety.ov.emergency.reasonTooLong')); return } setBusy('emergency'); try { const result: EmergencyStopResponse = await activateEmergencyStop(session, teamId, reason); if (!mounted.current) return; setBusy(undefined); closeDialog(true); success(tr('safety.ov.emergency.stoppedNotice', { generation: result.generation ?? 0, revoked: Array.isArray(result.revokedLeaseIds) ? result.revokedLeaseIds.length : 0 }), 'warn'); refreshAll() } catch (error) { if (mounted.current) { setDialogError(errorText(error, locale)); setBusy(undefined) } } return }
    if (dialog.kind === 'emergency_clear') { const reason = dialogReason.trim(); if (reason.length > 2000) { setDialogFieldError(tr('safety.ov.emergency.reasonTooLong')); return } setBusy('emergency'); try { await clearEmergencyStop(session, teamId, reason === '' ? undefined : reason); if (!mounted.current) return; setBusy(undefined); closeDialog(true); success(tr('safety.ov.emergency.clearedNotice'), 'success'); refreshAll() } catch (error) { if (mounted.current) { setDialogError(errorText(error, locale)); setBusy(undefined) } } return }
    if (dialog.kind !== 'revoke_lease') return; const revokeTarget = dialog.lease; setBusy('revoke'); try { const result = await revokeSecretLease(session, teamId, revokeTarget.leaseId, typeof revokeTarget.agentId === 'string' && revokeTarget.agentId !== '' ? revokeTarget.agentId : undefined); if (!mounted.current) return; setBusy(undefined); closeDialog(true); success(tr('safety.sec.revoke.done', { id: result.lease?.leaseId ?? revokeTarget.leaseId })); refreshSecurity() } catch (error) { if (mounted.current) { setDialogError(errorText(error, locale)); setBusy(undefined) } }
  }
  // --- audit ---
  const exportAudit = async () => { if (busy !== undefined) return; setActionError(undefined); const limit = parseAuditLimit(exportLimit); if (limit === null) { setExportLimitError(tr('safety.audit.export.validation')); return } setExportLimitError(undefined); setBusy('audit_export'); try { const audit = await exportSecurityAudit(session, teamId, limit === undefined ? {} : { limit }); if (!mounted.current) return; const text = JSON.stringify(audit, null, 2); const name = safeFileSlug('security-audit-' + teamId + '.json'); setExportedAudit(audit); setExportText(text); setLastExportName(name); setLastExportTruncated(audit.truncated === true); setVerifyDraft(text); setVerifyDraftIsExport(true); setVerifyResult(undefined); setVerifyCheckedKey(undefined); setVerifyError(undefined); downloadTextFile(name, text, 'application/json'); const events = Array.isArray(audit.events) ? audit.events.length : 0; success(tr('safety.audit.export.done', { events, stored: audit.stored ?? events, name }) + (audit.truncated === true ? ' ' + tr('safety.audit.export.truncated', { events }) : ''), audit.truncated === true ? 'warn' : 'success'); refreshSecurity() } catch (error) { if (mounted.current) fail(error, tr('safety.audit.export.title')) } finally { if (mounted.current) setBusy(undefined) } }
  const verifyAudit = async () => { if (busy !== undefined) return; setActionError(undefined); setVerifyError(undefined); setVerifyResult(undefined); const parsed = parseAuditBundle(verifyDraft); if (parsed.audit === undefined) { setVerifyError(tr(parsed.error === 'invalidJson' ? 'safety.audit.verify.invalidJson' : 'safety.audit.verify.notExport')); return } const pin = parseTrustedHead(verifySeq, verifyHash); if (pin.head === undefined && pin.error === true) { setVerifyError(tr('safety.audit.verify.pinValidation')); return } const evidenceKey = auditComparisonKey(parsed.audit); setExportedAudit(current => { if (current !== undefined && auditComparisonKey(current) !== evidenceKey) { setExportedAudit(undefined); setLastExportName(undefined) } return current }); const expectedKey = evidenceKey + '|pin:' + (pin.head === undefined ? '' : pin.head.seq + ':' + pin.head.hash); setBusy('audit_verify'); try { const response = await verifyExportedSecurityAudit(session, parsed.audit, pin.head); if (!mounted.current) return; setVerifyResult(response.verification); setVerifyCheckedKey(expectedKey); if (response.verification.ok === true) success(tr('safety.audit.verify.okNotice')); else success(tr('safety.audit.verify.failedNotice'), 'danger') } catch (error) { if (mounted.current) fail(error, tr('safety.audit.verify.title')) } finally { if (mounted.current) setBusy(undefined) } }
  const useJustExported = () => { if (exportedAudit === undefined) return; setVerifyDraft(exportText); setVerifyDraftIsExport(true); setVerifyError(undefined); setVerifyResult(undefined); setVerifySeq(''); setVerifyHash('') }

  // --- cost actions ---
  const runPreflight = async (event: FormEvent) => { event.preventDefault(); if (preflightBusy) return; setPreflightError(undefined); setActionError(undefined); const validation = validatePreflightDraft(preflightDraft, tr); setPreflightErrors(validation.errors); if (validation.input === undefined) { return } setPreflightBusy(true); try { const { teamId: tid, model, project_id, member_id, request_tokens } = validation.input; const response = await runUsagePreflight(session, tid, { model, ...(project_id === undefined ? {} : { project_id }), ...(member_id === undefined ? {} : { member_id }), ...(request_tokens === undefined ? {} : { request_tokens }) }); if (!mounted.current) return; setPreflightResponse(response); setCostNonce(n => n + 1) } catch (error) { if (mounted.current) { setPreflightError(errorText(error, locale)); setPreflightResponse(undefined) } } finally { if (mounted.current) setPreflightBusy(false) } }
  const submitEstimate = async (event: FormEvent) => { event.preventDefault(); if (estimateBusy || !live) return; setEstimateError(undefined); setActionError(undefined); setEstimateResult(undefined); const validation = validateEstimateDraft(estimateDraft, tr); setEstimateErrors(validation.errors); if (validation.input === undefined) return; setEstimateBusy(true); try { const response = await recordUsageEstimate(session, teamId, validation.input); if (!mounted.current) return; const result = response.result ?? {}; setEstimateResult(result); const code = typeof result.code === 'string' ? result.code : 'recorded'; const message = tr('safety.cost.estimate.code.' + code); success(message, code === 'conflict' ? 'danger' : code === 'ignored' ? 'warn' : 'success'); setCostNonce(n => n + 1) } catch (error) { if (mounted.current) setEstimateError(errorText(error, locale)) } finally { if (mounted.current) setEstimateBusy(false) } }


  return <section className={css.center} data-safety-center data-safety-team={teamId} data-safety-state={snapLoading ? 'loading' : snapError !== undefined ? 'error' : 'ready'} aria-labelledby="at-safety-title">
    <header className={css.head}>
      <div className={css.headMain}>
        <p className={css.eyebrow}>{tr('safety.eyebrow')}</p>
        <h3 id="at-safety-title" className={css.title}>{tr('safety.title')}</h3>
        <p className={css.subtitle}>{tr('safety.subtitle', { team: teamName })}</p>
      </div>
      <div className={css.headTools}>
        {!live && <span className={css.pill} data-tone="warn" data-safety-readonly>{tr('safety.readOnly')}</span>}
        <button type="button" className={css.secondaryButton} data-safety-refresh disabled={snapLoading || busy !== undefined} onClick={() => { refreshAll(); if (mode === 'cost') setCostNonce(n => n + 1) }}>{snapLoading ? tr('common.refreshing') : tr('common.refresh')}</button>
      </div>
    </header>
    <div className={css.modeBar} role="tablist" aria-label={tr('safety.modesLabel')}>
      {MODES.map(id => <button key={id} type="button" role="tab" id={'at-safety-mode-' + id} aria-selected={mode === id} aria-controls={'at-safety-panel-' + id} tabIndex={mode === id ? 0 : -1} className={mode === id ? css.modeButton + ' ' + css.modeActive : css.modeButton} data-safety-mode={id} onClick={() => { setMode(id); setActionError(undefined) }} onKeyDown={event => { if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return; event.preventDefault(); const index = MODES.indexOf(mode); const nextIndex = (index + (event.key === 'ArrowRight' ? 1 : MODES.length - 1)) % MODES.length; const next = MODES[nextIndex]; if (next === undefined) return; setMode(next); setActionError(undefined); window.setTimeout(() => document.getElementById('at-safety-mode-' + next)?.focus(), 0) }}>{tr('safety.mode.' + id)}</button>)}
    </div>
    {notice !== undefined && <div ref={noticeRef} tabIndex={-1} className={css.notice} data-tone={notice.tone} role={notice.tone === 'danger' || notice.tone === 'warn' ? 'alert' : 'status'} data-safety-notice={notice.tone}>
      <div className={css.noticeText}><strong>{notice.text}</strong>{notice.detail !== undefined && <span className={css.noticeDetail}>{notice.detail}</span>}</div>
      <button type="button" className={css.noticeDismiss} aria-label={tr('common.dismiss')} onClick={() => setNotice(undefined)}>×</button>
    </div>}
    {actionError !== undefined && <ErrorBox info={actionError.info} meta={actionError.meta} prefix={actionError.prefix} tr={tr} testId="action" />}
    <div id={'at-safety-panel-' + mode} role="tabpanel" aria-labelledby={'at-safety-mode-' + mode} className={css.panel} data-safety-panel={mode} data-safety-panel-state={snapLoading ? 'loading' : snapError !== undefined ? 'error' : 'ready'}>
      {snapLoading && snapshot === undefined && snapError === undefined && <div className={css.loading} role="status" data-safety-loading><span className={css.spinner} aria-hidden="true" />{tr('safety.loading.security')}</div>}
      {snapError !== undefined && snapshot === undefined && <ErrorBox info={snapError.info} meta={snapError.meta} prefix={tr('safety.loadError')} onRetry={() => setSnapNonce(n => n + 1)} tr={tr} testId="snapshot" />}
      {snapError !== undefined && snapshot !== undefined && <div className={css.warningBox} role="alert" data-safety-stale><strong>{tr('safety.refreshFailed')}</strong> {snapError.info.text} <span className={css.errorMeta}>{snapError.meta}</span></div>}
      {snapshot !== undefined && mode === 'overview' && renderOverview(snapshot)}
      {snapshot !== undefined && mode === 'approvals' && renderApprovals(snapshot)}
      {snapshot !== undefined && mode === 'secrets' && renderSecrets(snapshot)}
      {snapshot !== undefined && mode === 'audit' && renderAudit(snapshot)}
      {mode === 'cost' && renderCost()}
    </div>
    {dialog !== undefined && renderDialog()}
  </section>

  function renderOverview(snapshot: SecuritySnapshot) {
    const hardening = snapshot.hardening; const sandbox = snapshot.sandbox; const host = hardening?.hostSandbox; const modeHardened = snapshot.mode === 'hardened'
    const enforced = roleEnforced(snapshot)
    const policyBits: string[] = []
    if (typeof rolePolicy?.version === 'number') policyBits.push(tr('safety.auth.version', { version: String(rolePolicy.version) }))
    if (rolePolicy?.defaultRole !== undefined) policyBits.push(tr('safety.auth.defaultRole') + ': ' + tr('safety.role.' + rolePolicy.defaultRole))
    if (rolePolicy?.unknownRole !== undefined) policyBits.push(tr('safety.auth.unknownRole') + ': ' + tr('safety.role.' + rolePolicy.unknownRole))
    const roleLimitations = rolePolicy?.limitations ?? []
    const matrixPublished = matrixRows.some(row => row.grant !== undefined)
    return <>
      <div className={css.gridTwo}>
        <article className={css.card} data-safety-card="posture">
          <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.ov.mode.title')}</h4><span className={css.pill} data-tone={modeHardened ? 'success' : 'warn'} data-safety-mode-value={snapshot.mode ?? 'unknown'}>{modeHardened ? tr('safety.ov.mode.hardened') : snapshot.mode === 'standard' ? tr('safety.ov.mode.standard') : safetyRaw(snapshot.mode)}</span></div>
          <p className={css.bodyText}>{modeHardened ? tr('safety.ov.mode.hardenedDesc') : tr('safety.ov.mode.standardDesc')}</p>
          <dl className={css.metaList}>
            <div><dt>{tr('safety.ov.modeLabel')}</dt><dd>{safetyRaw(snapshot.mode)}</dd></div>
            <div><dt>{tr('safety.ov.sandbox.configuredMode')}</dt><dd>{safetyRaw(sandbox?.configuredMemberMode)}</dd></div>
            <div><dt>{tr('safety.auth.enforced')}</dt><dd>{roleEnforced(snapshot) ? tr('safety.ov.enforcedValue') : tr('safety.ov.advisoryValue')}</dd></div>
          </dl>

        </article>
        <article className={css.card} data-safety-card="emergency" data-emergency-state={corrupt ? 'corrupt' : stopped ? 'stopped' : 'normal'}>
          <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.ov.emergency.title')}</h4><span className={css.pill} data-tone={corrupt || stopped ? 'danger' : 'success'}>{corrupt ? tr('safety.ov.emergency.corruptShort') : stopped ? tr('safety.ov.emergency.stopped') : tr('safety.ov.emergency.normal')}</span></div>
          {corrupt && <p className={css.errorBox} role="alert">{tr('safety.ov.emergency.corrupt')}</p>}
          {!corrupt && emergency?.reason !== undefined && emergency.reason !== '' && <p className={css.quoteBox}>{emergency.reason}</p>}
          {emergency?.updatedAt !== undefined && <p className={css.mutedText}>{tr('safety.ov.emergency.updated', { time: safetyDateTime(emergency.updatedAt, locale), actor: safetyRaw(emergency.actor), generation: safetyInt(emergency.generation, locale) })}</p>}
          <p className={css.bodyText}>{tr('safety.ov.emergency.body')}</p>
          <div className={css.actionsRow}>
            <button type="button" className={css.dangerButton} data-safety-open-dialog="emergency_stop" disabled={!live || stopped || busy !== undefined || corrupt} aria-describedby={!live ? 'at-safety-readonly-hint' : undefined} onClick={event => openDialog({ kind: 'emergency_stop' }, event.currentTarget)}>{tr('safety.ov.emergency.stop')}</button>
            <button type="button" className={css.warnButton} data-safety-open-dialog="emergency_clear" disabled={!live || !stopped || busy !== undefined} onClick={event => openDialog({ kind: 'emergency_clear' }, event.currentTarget)}>{corrupt ? tr('safety.ov.emergency.repair') : tr('safety.ov.emergency.clear')}</button>
          </div>
          {!live && <p id="at-safety-readonly-hint" className={css.hint} data-safety-live-hint>{tr('safety.readOnlyDetail')}</p>}
        </article>
      </div>
      <div className={css.gridTwo}>
        <article className={css.card} data-safety-card="sandbox">
          <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.ov.sandbox.title')}</h4><span className={css.pill} data-tone={host?.satisfied === true ? 'success' : host?.requirement === null || host?.requirement === undefined ? 'info' : 'danger'}>{host?.requirement === null || host?.requirement === undefined ? tr('safety.ov.sandbox.notRequired') : host?.satisfied === true ? tr('safety.ov.sandbox.satisfied') : tr('safety.ov.sandbox.notSatisfied')}</span></div>
          <dl className={css.metaList}>
            <div><dt>{tr('safety.ov.sandbox.status')}</dt><dd>{safetyRaw(sandbox?.status)}</dd></div>
            <div><dt>{tr('safety.ov.sandbox.runner')}</dt><dd>{safetyRaw(sandbox?.runner)}</dd></div>
            <div><dt>{tr('safety.ov.sandbox.enforcement')}</dt><dd>{safetyRaw(sandbox?.enforcement)}</dd></div>
            <div><dt>{tr('safety.ov.sandbox.fs')}</dt><dd>{safetyRaw(sandbox?.filesystemConfinementAvailable)}</dd></div>
            <div><dt>{tr('safety.ov.sandbox.shell')}</dt><dd>{safetyRaw(sandbox?.shellConfinementAvailable)}</dd></div>
            <div><dt>{tr('safety.ov.sandbox.platform')}</dt><dd>{safetyRaw(host?.platform)}</dd></div>
            <div><dt>{tr('safety.ov.sandbox.hostRequirement')}</dt><dd>{safetyRaw(host?.requirement)}</dd></div>
            <div><dt>{tr('safety.ov.sandbox.reason')}</dt><dd>{safetyRaw(host?.reason ?? sandbox?.note)}</dd></div>
          </dl>
          {Array.isArray(host?.windowsLimitations) && host.windowsLimitations.length > 0 && <details className={css.disclosure}><summary>{tr('safety.ov.sandbox.windowsLimits')}</summary><ul className={css.list}>{host.windowsLimitations.map((item, i) => <li key={i}>{String(item)}</li>)}</ul></details>}
        </article>
        <article className={css.card} data-safety-card="integrity">
          <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.ov.audit.title')}</h4><span className={css.pill} data-tone={hardening?.auditIntegrity?.ok === true ? 'success' : hardening?.auditIntegrity?.status === 'empty' || hardening?.auditIntegrity?.status === 'legacy' ? 'info' : 'danger'}>{auditStatusText(hardening?.auditIntegrity?.status, tr)}</span></div>
          <dl className={css.metaList}>
            <div><dt>{tr('safety.ov.audit.records')}</dt><dd>{safetyInt(hardening?.auditIntegrity?.records, locale)}</dd></div>
            <div><dt>{tr('safety.audit.chainRecords')}</dt><dd>{tr('safety.audit.chainCounts', { chained: safetyInt(hardening?.auditIntegrity?.chained, locale), unchained: safetyInt(hardening?.auditIntegrity?.unchained, locale) })}</dd></div>
            <div><dt>{tr('safety.ov.audit.stored')}</dt><dd>{safetyInt(snapshot.audit?.stored, locale)}</dd></div>
            <div><dt>{tr('safety.ov.audit.retention')}</dt><dd>{safetyRaw(snapshot.audit?.retention)}</dd></div>
          </dl>
          {hardening?.auditIntegrityNote !== undefined && <p className={css.mutedText}>{hardening.auditIntegrityNote}</p>}
          <div className={css.actionsRow}><button type="button" className={css.secondaryButton} data-safety-goto="audit" onClick={() => setMode('audit')}>{tr('safety.ov.audit.open')}</button><button type="button" className={css.secondaryButton} data-safety-goto="approvals" onClick={() => setMode('approvals')}>{tr('safety.ov.previews.open')}</button></div>
        </article>
      </div>
      <article className={css.card} data-safety-card="network-summary">
        <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.ov.network.title')}</h4><span className={css.pill} data-tone={snapshot.network?.configured === true ? 'success' : 'warn'}>{snapshot.network?.configured === true ? tr('safety.ov.network.configured') : tr('safety.ov.network.notConfigured')}</span></div>
        {snapshot.network?.policy !== undefined && snapshot.network.policy !== null ? <>
          <dl className={css.metaList}>
            <div><dt>{tr('safety.netcfg.hosts')}</dt><dd>{safetyList(snapshot.network.policy.allowedHosts)}</dd></div>
            <div><dt>{tr('safety.netcfg.schemes')}</dt><dd>{safetyList(snapshot.network.policy.allowedSchemes)}</dd></div>
            <div><dt>{tr('safety.netcfg.opaque')}</dt><dd>{safetyList(snapshot.network.policy.allowOpaqueTools)}</dd></div>
            <div><dt>{tr('safety.netcfg.privateLabel')}</dt><dd>{snapshot.network.policy.allowPrivateAddresses === true ? tr('safety.netcfg.privateAllowed') : tr('safety.netcfg.privateNo')}</dd></div>
          </dl>
          {snapshot.network.policy.note !== undefined && <p className={css.mutedText}>{snapshot.network.policy.note}</p>}
        </> : <p className={css.mutedText}>{tr('safety.netcfg.none')}</p>}
        <div className={css.actionsRow}><button type="button" className={css.secondaryButton} data-safety-goto="secrets" onClick={() => setMode('secrets')}>{tr('safety.ov.network.open')}</button></div>
      </article>
      <article className={css.card} data-safety-card="role-matrix" data-safety-role-enforced={enforced ? 'true' : 'false'}>
        <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.auth.title')}</h4><span className={css.pill} data-tone={enforced ? 'success' : 'warn'} data-safety-enforcement={enforced ? 'enforced' : 'advisory'}>{enforced ? tr('safety.auth.enforced') : tr('safety.auth.notEnforced')}</span></div>
        <p className={css.bodyText}>{tr('safety.auth.scopeNote')}</p>
        {policyBits.length > 0 && <p className={css.mutedText} data-safety-policy-meta>{policyBits.join(' · ')}</p>}
        {matrixPublished ? <div className={css.matrixWrap} data-safety-matrix role="region" aria-label={tr('safety.auth.title')} tabIndex={0}>
          <table className={css.table}>
            <caption className={css.srOnly}>{tr('safety.auth.title')}</caption>
            <thead><tr><th scope="col">{tr('safety.auth.role')}</th><th scope="col">{tr('safety.auth.tools')}</th><th scope="col">{tr('safety.auth.filesystem')}</th><th scope="col">{tr('safety.auth.network')}</th><th scope="col">{tr('safety.auth.process')}</th><th scope="col">{tr('safety.auth.secrets')}</th></tr></thead>
            <tbody>{matrixRows.map(row => { const g = row.grant; return <tr key={row.role} data-safety-role={row.role} data-grant-published={g === undefined ? 'false' : 'true'}>
              <th scope="row">{tr('safety.role.' + row.role)}</th>
              <td data-grant-capability="tools" data-grant-value={g === undefined ? 'unpublished' : g.tools === 'all' ? 'all' : g.tools.join(',')}><span className={css.grantValue}>{g === undefined ? '—' : toolsGrantText(g, tr)}</span></td>
              <td data-grant-capability="filesystem" className={css.grantShort} data-grant-value={g === undefined ? 'unpublished' : g.filesystem}>{g === undefined ? '—' : grantLevelText('filesystem', g.filesystem, tr)}</td>
              <td data-grant-capability="network" className={css.grantShort} data-grant-value={g === undefined ? 'unpublished' : g.network}>{g === undefined ? '—' : grantLevelText('network', g.network, tr)}</td>
              <td data-grant-capability="process" className={css.grantShort} data-grant-value={g === undefined ? 'unpublished' : g.process}>{g === undefined ? '—' : grantLevelText('process', g.process, tr)}</td>
              <td data-grant-capability="secrets" className={css.grantShort} data-grant-value={g === undefined ? 'unpublished' : g.secrets}>{g === undefined ? '—' : grantLevelText('secrets', g.secrets, tr)}</td>
            </tr> })}</tbody>
          </table>
        </div> : <p className={css.mutedText} data-safety-matrix-empty>{tr('safety.auth.emptyMatrix')}</p>}
        {roleLimitations.length > 0 && <details className={css.disclosure} data-safety-role-limitations><summary>{tr('safety.auth.limitations')} ({roleLimitations.length})</summary><ul className={css.list}>{roleLimitations.map((item, index) => <li key={index}>{safetyRaw(item)}</li>)}</ul></details>}
      </article>
      <article className={css.card} data-safety-card="members" data-safety-members={projectedMembers.length}>
        <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.members.title')}</h4><span className={css.pill} data-tone="info">{safetyInt(projectedMembers.length, locale)}</span></div>
        <p className={css.mutedText}>{tr('safety.members.subtitle')}</p>
        {projectedMembers.length === 0 ? <p className={css.mutedText} data-safety-members-empty>{tr('safety.members.empty')}</p> : <ul className={css.memberList}>{projectedMembers.map(member => {
          const currentRoute = [safetyRaw(member.provider, ''), safetyRaw(member.model, '')].filter(Boolean).join(' · ')
          const initialRoute = [safetyRaw(member.initialProvider, ''), safetyRaw(member.initialModel, '')].filter(Boolean).join(' · ')
          const source = member.routeSource === undefined ? '' : member.routeSource.trim()
          return <li key={member.id} className={css.memberRow} data-safety-member={member.id} data-fallback-active={member.fallbackActive ? 'true' : 'false'} data-policy-role={member.roleKey} data-role-match={member.matched} data-grant-available={member.grant === undefined ? 'false' : 'true'}>
            <div className={css.memberMain}><strong className={css.memberName}>{safetyRaw(member.name, member.id)}</strong><span className={css.cellSub + ' ' + css.mono}>{member.id}</span></div>
            <div className={css.memberRoles}>
              <span className={css.memberPair}><span className={css.memberLabel}>{tr('safety.members.declared')}</span><span>{safetyRaw(member.declaredRole, tr('safety.members.unassignedRole'))}</span></span>
              <span className={css.memberPair}><span className={css.memberLabel}>{tr('safety.members.mapped')}</span><span data-safety-policy-role>{tr('safety.role.' + member.roleKey)}</span></span>
              <span className={css.cellSub} data-safety-role-match>{tr('safety.match.' + member.matched)}</span>
            </div>
            <div className={css.memberRoute} data-safety-member-route>
              <span className={css.memberPair}><span className={css.memberLabel}>{tr('safety.members.route')}</span><span className={css.mono}>{currentRoute === '' ? '—' : currentRoute}</span></span>
              {member.fallbackActive && <span className={css.pill} data-tone="warn" data-safety-member-fallback>{tr('safety.members.fallbackActive')}</span>}
              {member.fallbackActive && initialRoute !== '' && <span className={css.cellSub} data-safety-initial-route>{tr('safety.members.initialRoute')}: <span className={css.mono}>{initialRoute}</span></span>}
              {source !== '' && <span className={css.cellSub} data-safety-route-source={source}>{tr('safety.members.routeSource')}: {routeSourceText(source, tr)}</span>}
            </div>
          </li>
        })}</ul>}
      </article>
      {(snapshot.limitations ?? []).length > 0 && <details className={css.disclosure} data-safety-limitations><summary>{tr('safety.limitations')}</summary><ul className={css.list}>{(snapshot.limitations ?? []).map((item, i) => <li key={i}>{String(item)}</li>)}</ul></details>}
    </>
  }

  function renderApprovals(snapshot: SecuritySnapshot) {
    const previews = snapshot.hardening?.previews
    return <>
      <div className={css.infoBanner} data-safety-approvals-unwired>
        <h4 className={css.sectionTitle}>{tr('safety.ap.unwiredTitle')}</h4>
        <p className={css.bodyText}>{tr('safety.ap.unwiredBody')}</p>
        <p className={css.hint}>{tr('safety.ap.unwiredFoot')}</p>
      </div>
      <article className={css.card} data-safety-card="preview-capabilities">
        <h4 className={css.sectionTitle}>{tr('safety.ap.cap.title')}</h4>
        <dl className={css.metaList}>
          <div><dt>{tr('safety.ap.cap.fileChanges')}</dt><dd>{previews === undefined ? '—' : tr('safety.ap.cap.fileChangesValue')}</dd></div>
          <div><dt>{tr('safety.ap.cap.shell')}</dt><dd>{previews === undefined ? '—' : tr('safety.ap.cap.shellValue')}</dd></div>
          <div><dt>{tr('safety.ap.cap.autoApproval')}</dt><dd>{previews === undefined ? '—' : previews.autoApproval === false ? tr('safety.ap.cap.autoValue') : safetyRaw(previews.autoApproval)}</dd></div>
        </dl>
        {previews?.note !== undefined && <p className={css.mutedText}>{previews.note}</p>}
        <p className={css.hint}>{tr('safety.ap.liveUnavailable')}</p>
      </article>
      <article className={css.card} data-safety-card="approval-audit">
        <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.ap.history.title')}</h4><span className={css.pill} data-tone="info">{approvalRows.length}</span></div>
        <p className={css.hint}>{tr('safety.ap.history.notPreview')}</p>
        {approvalRows.length === 0 ? <p className={css.mutedText}>{snapshot.audit?.events !== undefined && snapshot.audit.events.length > 0 ? tr('safety.ap.history.empty') : tr('safety.ap.events.empty')}</p> : <div className={css.tableWrap}><table className={css.table}><thead><tr><th>{tr('safety.audit.event.time')}</th><th>{tr('safety.audit.event.type')}</th><th>{tr('safety.audit.event.member')}</th><th>{tr('safety.audit.event.tool')}</th><th>{tr('safety.audit.event.risk')}</th><th>{tr('safety.audit.event.code')}</th></tr></thead><tbody>{approvalRows.map(row => <tr key={row.id} data-approval-audit={row.type}><td>{safetyDateTime(row.ts, locale)}</td><td><span className={css.pill} data-tone={row.type === 'approval_rejected' || row.type === 'approval_unavailable' ? 'warn' : row.type === 'approval_allowed' ? 'success' : 'info'}>{auditEventLabel(row.type, tr)}</span></td><td>{safetyRaw(row.memberName)}</td><td>{safetyRaw(row.tool)}</td><td>{riskText(row.risk, tr)}</td><td>{safetyRaw(row.code ?? row.reason)}</td></tr>)}</tbody></table></div>}
      </article>
    </>
  }

  function renderSecrets(snapshot: SecuritySnapshot) {
    const summary = snapshot.secrets; const vault = summary?.vault; const refs = secrets?.references ?? []; const leases = secrets?.leases ?? []
    const readableOnly = !live
    const fieldError = (key: string, message?: string) => message === undefined ? null : <span className={css.fieldError} id={'at-safety-err-' + key} data-safety-field-error={key} role="alert">{message}</span>
    const invalid = (key: string, errors: Readonly<Record<string, string | undefined>>) => errors[key] !== undefined ? { 'aria-invalid': true as const, 'aria-describedby': 'at-safety-err-' + key } : {}
    return <>
      {readableOnly && <p className={css.infoBanner} data-safety-secrets-readonly>{tr('safety.sec.readOnlyDetail')}</p>}
      <article className={css.card} data-safety-card="secret-summary">
        <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.sec.summary.title')}</h4><span className={css.pill} data-tone={summary?.status === 'ok' ? 'success' : summary?.status === 'error' ? 'danger' : 'info'}>{enumText('safety.status.', summary?.status, tr)}</span></div>
        <div className={css.kpiGrid}>
          <div className={css.kpi}><span>{tr('safety.sec.references')}</span><strong>{safetyInt(summary?.references, locale)}</strong></div>
          <div className={css.kpi}><span>{tr('safety.sec.leases')}</span><strong>{safetyInt(summary?.leases, locale)}</strong></div>
          <div className={css.kpi}><span>{tr('safety.sec.active')}</span><strong>{safetyInt(summary?.active, locale)}</strong></div>
          <div className={css.kpi}><span>{tr('safety.sec.expired')}</span><strong>{safetyInt(summary?.expired, locale)}</strong></div>
          <div className={css.kpi}><span>{tr('safety.sec.revoked')}</span><strong>{safetyInt(summary?.revoked, locale)}</strong></div>
          <div className={css.kpi}><span>{tr('safety.sec.exhausted')}</span><strong>{safetyInt(summary?.exhausted, locale)}</strong></div>
        </div>
        <dl className={css.metaList}>
          <div><dt>{tr('safety.sec.plaintext')}</dt><dd data-safety-plaintext={summary?.plaintextValuesStored === true ? 'yes' : 'no'}>{summary?.plaintextValuesStored === true ? tr('safety.sec.plaintextYes') : tr('safety.sec.plaintextNo')}</dd></div>
          <div><dt>{tr('safety.sec.store')}</dt><dd><code>{safetyRaw(summary?.store)}</code></dd></div>
          <div><dt>{tr('safety.sec.note')}</dt><dd>{safetyRaw(summary?.note)}</dd></div>
        </dl>
      </article>

      <div className={css.gridTwo}>
        <article className={css.card} data-safety-card="vault">
          <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.sec.vault.title')}</h4><span className={css.pill} data-tone={vault?.keyConfigured === true ? 'success' : 'warn'}>{vault?.keyConfigured === true ? tr('safety.sec.vault.keyConfigured') : tr('safety.sec.vault.keyMissing')}</span></div>
          <p className={css.bodyText} data-safety-vault-unwired>{tr('safety.sec.vault.unwiredTitle')}. {tr('safety.sec.vault.unwiredBody')}</p>
          <dl className={css.metaList}>
            <div><dt>{tr('safety.sec.vault.keyId')}</dt><dd>{safetyRaw(vault?.keyId)}</dd></div>
            <div><dt>{tr('safety.sec.vault.status')}</dt><dd>{enumText('safety.status.', vault?.status, tr)}</dd></div>
            <div><dt>{tr('safety.sec.store')}</dt><dd><code>{safetyRaw(vault?.store)}</code></dd></div>
          </dl>
          {(vault?.secrets ?? []).length === 0 ? <p className={css.mutedText}>{tr('safety.sec.vault.empty')}</p> : <div className={css.tableWrap}><table className={css.table} data-safety-vault-table><thead><tr><th>{tr('safety.sec.vault.name')}</th><th>{tr('safety.sec.vault.version')}</th><th>{tr('safety.sec.vault.algorithm')}</th><th>{tr('safety.sec.vault.bytes')}</th><th>{tr('safety.sec.vault.updated')}</th></tr></thead><tbody>{(vault?.secrets ?? []).map(entry => <tr key={entry.name}><td><code>{entry.name}</code></td><td>{safetyRaw(entry.version)}</td><td>{safetyRaw(entry.algorithm)}{entry.keyId !== undefined ? ' · ' + entry.keyId : ''}</td><td>{safetyInt(entry.bytes, locale)}</td><td>{safetyDateTime(entry.updatedAt ?? entry.createdAt, locale)}</td></tr>)}</tbody></table></div>}
        </article>

        <article className={css.card} data-safety-card="network-config">
          <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.netcfg.title')}</h4><span className={css.pill} data-tone={snapshot.network?.configured === true ? 'success' : 'warn'}>{snapshot.network?.configured === true ? tr('safety.ov.network.configured') : tr('safety.ov.network.notConfigured')}</span></div>
          <p className={css.hint}>{tr('safety.netcfg.subtitle')}</p>
          <form className={css.form} noValidate onSubmit={event => { event.preventDefault(); void saveNetwork() }}>
            <fieldset className={css.fieldset} disabled={!live || busy !== undefined}>
              <legend className={css.srOnly}>{tr('safety.netcfg.edit')}</legend>
              <label className={css.field}><span className={css.label}>{tr('safety.netcfg.hostsLabel')}</span><textarea className={css.textarea} rows={2} data-safety-net="hosts" value={networkDraft.hosts} placeholder={tr('safety.netcfg.hostsPlaceholder')} spellCheck={false} autoComplete="off" onChange={event => { setNetworkDraft(prev => ({ ...prev, hosts: event.target.value })); if (netTouched) setNetFieldErrors(validateNetworkDraft({ ...networkDraft, hosts: event.target.value }, tr).errors) }} {...invalid('hosts', netFieldErrors)} />{fieldError('hosts', netFieldErrors.hosts)}<span className={css.hint}>{tr('safety.netcfg.hostsHint')}</span></label>
              <div className={css.formRow}>
                <label className={css.field}><span className={css.label}>{tr('safety.netcfg.schemesLabel')}</span><input className={css.input} data-safety-net="schemes" value={networkDraft.schemes} placeholder="https" spellCheck={false} autoComplete="off" onChange={event => { setNetworkDraft(prev => ({ ...prev, schemes: event.target.value })); if (netTouched) setNetFieldErrors(validateNetworkDraft({ ...networkDraft, schemes: event.target.value }, tr).errors) }} {...invalid('schemes', netFieldErrors)} />{fieldError('schemes', netFieldErrors.schemes)}<span className={css.hint}>{tr('safety.netcfg.schemesHint')}</span></label>
                <label className={css.field}><span className={css.label}>{tr('safety.netcfg.opaqueLabel')}</span><input className={css.input} data-safety-net="opaque" value={networkDraft.opaque} spellCheck={false} autoComplete="off" onChange={event => { setNetworkDraft(prev => ({ ...prev, opaque: event.target.value })); if (netTouched) setNetFieldErrors(validateNetworkDraft({ ...networkDraft, opaque: event.target.value }, tr).errors) }} {...invalid('opaque', netFieldErrors)} />{fieldError('opaque', netFieldErrors.opaque)}<span className={css.hint}>{tr('safety.netcfg.opaqueHint')}</span></label>
              </div>
              <p className={css.hint}>{tr('safety.netcfg.effect')}</p>
              <div className={css.actionsRow}>
                <button type="submit" className={css.primaryButton} data-safety-network-save disabled={!live || busy !== undefined} aria-busy={busy === 'network_set'}>{busy === 'network_set' ? tr('safety.netcfg.working') : tr('safety.netcfg.save')}</button>
                <button type="button" className={css.secondaryButton} data-safety-network-clear disabled={!live || busy !== undefined || snapshot.network?.configured !== true} aria-busy={busy === 'network_clear'} onClick={() => { void clearNetwork() }}>{busy === 'network_clear' ? tr('safety.netcfg.clearing') : tr('safety.netcfg.clear')}</button>
              </div>
            </fieldset>
          </form>
        </article>
      </div>

      <article className={css.card} data-safety-card="references">
        <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.sec.refs.title')}</h4><span className={css.pill} data-tone="info">{safetyInt(summary?.references ?? refs.length, locale)}</span></div>
        <p className={css.hint}>{tr('safety.sec.refs.subtitle')}</p>
        {secretsLoading && secrets === undefined && <p className={css.mutedText} role="status">{tr('common.loading')}</p>}
        {secretsError !== undefined && <ErrorBox info={secretsError.info} meta={secretsError.meta} prefix={tr('safety.sec.refs.title')} tr={tr} testId="secrets" onRetry={() => setSecretsNonce(n => n + 1)} />}
        {!readableOnly && secretsError === undefined && refs.length === 0 && <p className={css.mutedText} data-safety-refs-empty>{tr('safety.sec.refs.empty')}</p>}
        {refs.length > 0 && <div className={css.tableWrap}><table className={css.table} data-safety-refs-table><thead><tr><th>{tr('safety.sec.refs.id')}</th><th>{tr('safety.sec.refs.name')}</th><th>{tr('safety.sec.refs.provider')}</th><th>{tr('safety.sec.refs.created')}</th></tr></thead><tbody>{refs.map(ref => <tr key={ref.id} data-safety-ref={ref.name}><td><code>{ref.id}</code></td><td>{ref.name}</td><td><span className={css.pill} data-tone="info">{safetyRaw(ref.provider)}</span></td><td>{safetyDateTime(ref.createdAt, locale)}</td></tr>)}</tbody></table></div>}
        <form className={css.subCard} noValidate onSubmit={event => { void registerReference(event) }} data-safety-register-form>
          <h5 className={css.subTitle}>{tr('safety.sec.refs.registerTitle')}</h5>
          <p className={css.hint}>{tr('safety.sec.refs.registerHint')}</p>
          <fieldset className={css.fieldset} disabled={!live || busy !== undefined}>
            <div className={css.formRow}>
              <label className={css.field}><span className={css.label}>{tr('safety.sec.refs.name')}</span><input className={css.input} data-safety-ref-input="name" value={refDraft.name} placeholder={tr('safety.sec.refs.namePlaceholder')} spellCheck={false} autoComplete="off" onChange={event => setRefDraft(prev => ({ ...prev, name: event.target.value }))} {...invalid('ref-name', { 'ref-name': refErrors.name })} />{fieldError('ref-name', refErrors.name)}</label>
              <label className={css.field}><span className={css.label}>{tr('safety.sec.refs.provider')}</span><select className={css.select} data-safety-ref-input="provider" value={refDraft.provider} onChange={event => setRefDraft(prev => ({ ...prev, provider: event.target.value }))}>{SECRET_PROVIDERS.map(provider => <option key={provider} value={provider}>{provider}</option>)}</select>{fieldError('ref-provider', refErrors.provider)}</label>
            </div>
            <label className={css.field}><span className={css.label}>{tr('safety.sec.refs.reference')}</span><input className={css.input + ' ' + css.mono} data-safety-ref-input="reference" value={refDraft.reference} placeholder={tr('safety.sec.refs.locatorPlaceholder')} spellCheck={false} autoComplete="off" onChange={event => setRefDraft(prev => ({ ...prev, reference: event.target.value }))} {...invalid('ref-reference', { 'ref-reference': refErrors.reference })} />{fieldError('ref-reference', refErrors.reference)}<span className={css.hint}>{tr('safety.sec.refs.formatHint')}</span></label>
            <div className={css.actionsRow}><button type="submit" className={css.primaryButton} data-safety-register-submit disabled={!live || busy !== undefined} aria-busy={busy === 'secret_register'}>{busy === 'secret_register' ? tr('safety.sec.register.working') : tr('safety.sec.refs.register')}</button></div>
          </fieldset>
        </form>
      </article>

      <div className={css.gridTwo}>
        <article className={css.card} data-safety-card="lease-issue">
          <h4 className={css.sectionTitle}>{tr('safety.sec.issue.title')}</h4>
          <p className={css.hint}>{tr('safety.sec.issue.hint')}</p>
          <form className={css.form} noValidate onSubmit={event => { void issueLease(event) }} data-safety-lease-form>
            <fieldset className={css.fieldset} disabled={!live || busy !== undefined}>
              <div className={css.formRow}>
                <label className={css.field}><span className={css.label}>{tr('safety.sec.issue.secret')}</span><select className={css.select} data-safety-lease-input="secretId" value={leaseDraft.secretId} onChange={event => setLeaseDraft(prev => ({ ...prev, secretId: event.target.value }))} {...invalid('lease-secret', { 'lease-secret': leaseErrors.secretId })}><option value="">{tr('safety.sec.issue.secretPlaceholder')}</option>{refs.map(ref => <option key={ref.id} value={ref.id}>{ref.name} · {ref.provider}</option>)}</select>{fieldError('lease-secret', leaseErrors.secretId)}</label>
                <label className={css.field}><span className={css.label}>{tr('safety.sec.issue.agent')}</span><select className={css.select} data-safety-lease-input="agentId" value={leaseDraft.agentId} onChange={event => setLeaseDraft(prev => ({ ...prev, agentId: event.target.value }))} {...invalid('lease-agent', { 'lease-agent': leaseErrors.agentId })}><option value="">{tr('safety.sec.issue.agentPlaceholder')}</option>{members.map(member => <option key={member.id} value={member.id}>{member.name} · {member.id}</option>)}</select>{fieldError('lease-agent', leaseErrors.agentId)}</label>
              </div>
              <div className={css.formRow}>
                <label className={css.field}><span className={css.label}>{tr('safety.sec.issue.task')}</span><input className={css.input} data-safety-lease-input="taskId" value={leaseDraft.taskId} placeholder={tr('safety.sec.issue.taskPlaceholder')} spellCheck={false} autoComplete="off" onChange={event => setLeaseDraft(prev => ({ ...prev, taskId: event.target.value }))} {...invalid('lease-task', { 'lease-task': leaseErrors.taskId })} />{fieldError('lease-task', leaseErrors.taskId)}</label>
                <label className={css.field}><span className={css.label}>{tr('safety.sec.issue.ttl')}</span><input className={css.input} inputMode="numeric" data-safety-lease-input="ttlSeconds" value={leaseDraft.ttlSeconds} onChange={event => setLeaseDraft(prev => ({ ...prev, ttlSeconds: event.target.value }))} {...invalid('lease-ttl', { 'lease-ttl': leaseErrors.ttlSeconds })} />{fieldError('lease-ttl', leaseErrors.ttlSeconds)}</label>
                <label className={css.field}><span className={css.label}>{tr('safety.sec.issue.maxUses')}</span><input className={css.input} inputMode="numeric" data-safety-lease-input="maxUses" value={leaseDraft.maxUses} onChange={event => setLeaseDraft(prev => ({ ...prev, maxUses: event.target.value }))} {...invalid('lease-uses', { 'lease-uses': leaseErrors.maxUses })} />{fieldError('lease-uses', leaseErrors.maxUses)}</label>
              </div>
              <p className={css.hint}>{tr('safety.sec.issue.ttlHint')}</p>
              <div className={css.actionsRow}><button type="submit" className={css.primaryButton} data-safety-issue-submit disabled={!live || busy !== undefined} aria-busy={busy === 'secret_issue_lease'}>{busy === 'secret_issue_lease' ? tr('safety.sec.issue.working') : tr('safety.sec.issue.submit')}</button></div>
            </fieldset>
          </form>
        </article>
        <article className={css.card} data-safety-card="lease-register">
          <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.sec.leases.title')}</h4><span className={css.pill} data-tone="info">{leases.length}</span></div>
          {!live && <p className={css.mutedText}>{tr('safety.sec.readOnlyDetail')}</p>}
          {live && secretsError === undefined && !secretsLoading && secrets !== undefined && leases.length === 0 && <p className={css.mutedText} data-safety-leases-empty>{tr('safety.sec.leases.empty')}</p>}
          {live && secretsLoading && secrets === undefined && <p className={css.mutedText} role="status">{tr('common.loading')}</p>}
          {leases.length > 0 && <div className={css.tableWrap}><table className={css.table} data-safety-leases-table><thead><tr><th>{tr('safety.sec.leases.id')}</th><th>{tr('safety.sec.leases.agent')}</th><th>{tr('safety.sec.leases.status')}</th><th>{tr('safety.sec.leases.uses')}</th><th>{tr('safety.sec.leases.expires')}</th><th><span className={css.srOnly}>{tr('safety.sec.leases.revoke')}</span></th></tr></thead><tbody>{leases.map(lease => { const status = typeof lease.status === 'string' ? lease.status : 'unknown'; const active = status === 'active'; return <tr key={lease.leaseId} data-safety-lease={lease.leaseId} data-lease-status={status}><td><code>{lease.leaseId}</code><div className={css.cellSub}>{lease.secretName ?? lease.secretId ?? ''}{lease.taskId !== undefined ? ' · ' + tr('safety.sec.leases.task') + ' ' + lease.taskId : ''}</div></td><td>{safetyRaw(lease.agentId)}</td><td><span className={css.pill} data-tone={active ? 'success' : status === 'revoked' || status === 'expired' || status === 'exhausted' ? 'warn' : 'info'}>{tr('safety.sec.leases.status.' + status) === 'safety.sec.leases.status.' + status ? status : tr('safety.sec.leases.status.' + status)}</span></td><td>{safetyInt(lease.uses, locale)} / {safetyInt(lease.maxUses, locale)}</td><td>{safetyDateTime(lease.expiresAt, locale)}</td><td>{active && <button type="button" className={css.warnButton} data-safety-revoke={lease.leaseId} disabled={!live || busy !== undefined} onClick={event => openDialog({ kind: 'revoke_lease', lease }, event.currentTarget)}>{busy === 'revoke' ? tr('safety.sec.leases.revoking') : tr('safety.sec.leases.revoke')}</button>}</td></tr> })}</tbody></table></div>}
        </article>
      </div>
    </>
  }


  function renderAudit(snapshot: SecuritySnapshot) {
    const events = snapshot.audit?.events ?? []
    const local = snapshot.hardening?.auditIntegrity
    const checkedDraft = verifyResult === undefined ? undefined : parseAuditBundle(verifyDraft).audit
    const checkedPin = parseTrustedHead(verifySeq, verifyHash); const currentVerifyKey = checkedDraft === undefined || (checkedPin.head === undefined && checkedPin.error === true) ? undefined : auditComparisonKey(checkedDraft) + '|pin:' + (checkedPin.head === undefined ? '' : checkedPin.head.seq + ':' + checkedPin.head.hash); const resultFresh = verifyResult !== undefined && currentVerifyKey !== undefined && verifyCheckedKey === currentVerifyKey
    const v = verifyResult
    return <>
      <article className={css.card} data-safety-card="audit-local">
        <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.audit.integrity')}</h4><span className={css.pill} data-tone={local?.ok === true ? 'success' : local?.status === 'empty' || local?.status === 'legacy' ? 'info' : 'danger'}>{auditStatusText(local?.status, tr)}</span></div>
        <dl className={css.metaList}>
          <div><dt>{tr('safety.ov.audit.records')}</dt><dd>{safetyInt(local?.records, locale)}</dd></div>
          <div><dt>{tr('safety.audit.chainRecords')}</dt><dd>{tr('safety.audit.chainCounts', { chained: safetyInt(local?.chained, locale), unchained: safetyInt(local?.unchained, locale) })}</dd></div>
          <div><dt>{tr('safety.audit.verify.head')}</dt><dd>{local?.head?.seq !== undefined ? '#' + local.head.seq + ' · ' + safetyRaw(local.head.hash) : '—'}</dd></div>
          <div><dt>{tr('safety.audit.algorithm')}</dt><dd><code>{safetyRaw(local?.algorithm)}</code></dd></div>
        </dl>
        {local?.note !== undefined && <p className={css.mutedText}>{local.note}</p>}
        {snapshot.hardening?.auditIntegrityNote !== undefined && <p className={css.hint}>{snapshot.hardening.auditIntegrityNote}</p>}
        {(local?.issues ?? []).length > 0 && <div className={css.warningBox} role="alert"><strong>{tr('safety.audit.verify.issues')}</strong><ul className={css.list}>{local?.issues?.map((issue, i) => <li key={i}>{safetyRaw(issue.code ?? issue.message)}{issue.message !== undefined && issue.code !== undefined ? ' — ' + issue.message : ''}</li>)}</ul></div>}
        {snapshot.auditExport?.note !== undefined && <p className={css.mutedText}>{snapshot.auditExport.note}</p>}
      </article>

      <article className={css.card} data-safety-card="audit-events">
        <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.audit.events')}</h4><span className={css.pill} data-tone="info">{tr('safety.audit.stored', { stored: safetyInt(snapshot.audit?.stored, locale), shown: safetyInt(events.length, locale) })}</span></div>
        {snapshot.audit?.truncated === true && <p className={css.hint}>{tr('safety.audit.truncated')}</p>}
        {events.length === 0 ? <p className={css.mutedText} data-safety-audit-empty>{tr('safety.audit.empty')}</p> : <div className={css.tableWrap}><table className={css.table} data-safety-audit-table><thead><tr><th>{tr('safety.audit.event.time')}</th><th>{tr('safety.audit.event.type')}</th><th>{tr('safety.audit.event.member')}</th><th>{tr('safety.audit.event.tool')}</th><th>{tr('safety.audit.event.risk')}</th><th>{tr('safety.audit.event.code')}</th><th>{tr('safety.audit.event.seq')}</th></tr></thead><tbody>{events.map(event => <tr key={event.id} data-audit-event={event.type}><td>{safetyDateTime(event.ts, locale)}</td><td><span className={css.pill} data-tone={event.type.includes('denied') || event.type.includes('failed') || event.type === 'emergency_stop_activated' ? 'danger' : event.type.includes('emergency_stop') ? 'warn' : 'neutral'}>{auditEventLabel(event.type, tr)}</span></td><td>{safetyRaw(event.memberName)}</td><td>{safetyRaw(event.tool)}</td><td>{riskText(event.risk, tr)}</td><td>{safetyRaw(event.code ?? event.reason)}</td><td>{event.seq === undefined ? '—' : '#' + event.seq}</td></tr>)}</tbody></table></div>}
      </article>

      <div className={css.gridTwo}>
        <article className={css.card} data-safety-card="audit-export">
          <h4 className={css.sectionTitle}>{tr('safety.audit.export.title')}</h4>
          <p className={css.hint}>{tr('safety.audit.export.subtitle')}</p>
          <label className={css.field}><span className={css.label}>{tr('safety.audit.export.limit')}</span><input className={css.input + ' ' + css.narrowInput} inputMode="numeric" data-safety-export-limit value={exportLimit} placeholder={tr('common.optional')} aria-invalid={exportLimitError !== undefined} aria-describedby={exportLimitError !== undefined ? 'at-safety-export-limit-error' : 'at-safety-export-limit-hint'} onChange={event => { setExportLimit(event.target.value); setExportLimitError(undefined) }} />{exportLimitError !== undefined ? <span className={css.fieldError} id="at-safety-export-limit-error" role="alert" data-safety-field-error="exportLimit">{exportLimitError}</span> : <span className={css.hint} id="at-safety-export-limit-hint">{tr('safety.audit.export.limitHint')}</span>}</label>
          <div className={css.actionsRow}><button type="button" className={css.primaryButton} data-safety-export disabled={!live || busy !== undefined} aria-busy={busy === 'audit_export'} onClick={() => { void exportAudit() }}>{busy === 'audit_export' ? tr('safety.audit.export.working') : tr('safety.audit.export.button')}</button></div>
          {exportedAudit !== undefined && exportText !== '' && <div className={css.subCard} data-safety-export-held>
            <h5 className={css.subTitle}>{tr('safety.audit.export.fileLabel')}</h5>
            <dl className={css.metaList}>
              <div><dt>{tr('safety.sec.refs.name')}</dt><dd><code>{lastExportName ?? '—'}</code></dd></div>
              <div><dt>{tr('safety.audit.export.summary', { events: safetyInt(exportedAudit.events?.length, locale), chain: safetyInt((exportedAudit.localVerification as { chained?: number } | undefined)?.chained, locale), time: safetyDateTime(exportedAudit.exportedAt, locale) })}</dt><dd></dd></div>
              <div><dt>{tr('safety.audit.export.limit')}</dt><dd>{exportedAudit.scope?.limit === undefined ? '—' : safetyInt(exportedAudit.scope.limit, locale)}{lastExportTruncated ? ' · ' + tr('safety.audit.export.truncated', { events: safetyInt(exportedAudit.events?.length, locale) }) : ''}</dd></div>
              <div><dt>{tr('safety.audit.alg', { algorithm: exportedAudit.algorithm ?? 'sha256' })}</dt><dd>{safetyRaw(exportedAudit.schema)} v{safetyRaw(exportedAudit.version)}</dd></div>
              <div><dt>{tr('safety.audit.export.redaction', { redaction: safetyRaw(exportedAudit.redaction) })}</dt><dd></dd></div>
            </dl>
            <details className={css.disclosure} data-safety-export-raw><summary>{tr('safety.audit.export.raw')}</summary><pre className={css.codeBlock} tabIndex={0}>{exportText.length > 16000 ? exportText.slice(0, 16000) + '\n…' : exportText}</pre></details>
          </div>}
        </article>

        <article className={css.card} data-safety-card="audit-verify">
          <h4 className={css.sectionTitle}>{tr('safety.audit.verify.title')}</h4>
          <p className={css.hint}>{tr('safety.audit.verify.subtitle')}</p>
          <label className={css.field}><span className={css.label}>{tr('safety.audit.verify.pasteLabel')}</span><textarea className={css.textarea + ' ' + css.codeArea} rows={4} data-safety-verify-text spellCheck={false} autoComplete="off" value={verifyDraft} placeholder={tr('safety.audit.verify.pastePlaceholder')} aria-describedby="at-safety-verify-note" onChange={event => { setVerifyDraft(event.target.value); setVerifyDraftIsExport(false); setVerifyError(undefined) }} />{verifyError !== undefined && <span className={css.fieldError} role="alert" data-safety-verify-error>{verifyError}</span>}</label>
          <div className={css.actionsRow}><button type="button" className={css.secondaryButton} data-safety-verify-from-export disabled={exportedAudit === undefined} onClick={useJustExported}>{tr('safety.audit.verify.useExport')}</button></div>
          {!verifyDraftIsExport && exportedAudit !== undefined && verifyDraft !== '' && <p className={css.hint}>{tr('safety.audit.verify.stale')}</p>}
          <fieldset className={css.fieldset}><legend className={css.subTitle}>{tr('safety.audit.verify.pinTitle')}</legend><p className={css.hint} id="at-safety-verify-note">{tr('safety.audit.verify.pinHint')}</p>
            <div className={css.formRow}>
              <label className={css.field}><span className={css.label}>{tr('safety.audit.verify.pinSeq')}</span><input className={css.input} inputMode="numeric" data-safety-verify-seq value={verifySeq} placeholder={tr('common.optional')} spellCheck={false} autoComplete="off" onChange={event => { setVerifySeq(event.target.value); setVerifyError(undefined) }} /></label>
              <label className={css.field}><span className={css.label}>{tr('safety.audit.verify.pinHash')}</span><input className={css.input + ' ' + css.mono} data-safety-verify-hash value={verifyHash} placeholder={tr('common.optional')} spellCheck={false} autoComplete="off" onChange={event => { setVerifyHash(event.target.value); setVerifyError(undefined) }} /></label>
            </div>
          </fieldset>
          <div className={css.actionsRow}><button type="button" className={css.primaryButton} data-safety-verify disabled={busy !== undefined || verifyDraft.trim() === ''} aria-busy={busy === 'audit_verify'} onClick={() => { void verifyAudit() }}>{busy === 'audit_verify' ? tr('safety.audit.verify.working') : tr('safety.audit.verify.button')}</button></div>
          {v !== undefined && <div className={css.subCard} data-safety-verify-result data-verified={v.ok === true ? 'true' : 'false'} data-fresh={resultFresh ? 'true' : 'false'} aria-live="polite">
            <div className={css.cardHead}><h5 className={css.subTitle}>{tr('safety.audit.verify.resultTitle')}</h5><span className={css.pill} data-tone={v.ok === true ? 'success' : 'danger'}>{v.ok === true ? tr('safety.audit.verify.ok') : tr('safety.audit.verify.failed')}</span></div>
            {!resultFresh && <p className={css.warningBox} role="status" data-safety-verify-stale>{tr('safety.audit.verify.stale')}</p>}
            <dl className={css.metaList}>
              <div><dt>{tr('safety.audit.verify.status')}</dt><dd>{auditStatusText(v.status, tr)}</dd></div>
              <div><dt>{tr('safety.audit.verify.records')}</dt><dd>{safetyInt(v.records, locale)}</dd></div>
              <div><dt>{tr('safety.audit.verify.chained')}</dt><dd>{safetyInt(v.chained, locale)}</dd></div>
              <div><dt>{tr('safety.audit.verify.unchained')}</dt><dd>{safetyInt(v.unchained, locale)}</dd></div>
              <div><dt>{tr('safety.audit.verify.head')}</dt><dd>{v.head?.seq !== undefined ? '#' + v.head.seq + ' · ' + safetyRaw(v.head.hash) : '—'}</dd></div>
              <div><dt>{tr('safety.audit.verify.pinChecked')}</dt><dd data-safety-pin-checked={v.trustedHeadChecked === true ? 'true' : 'false'}>{v.trustedHeadChecked === true ? tr('common.yes') : tr('safety.audit.verify.pinNotChecked')}</dd></div>
            </dl>
            {(v.issues ?? []).length > 0 && <div className={css.errorBox} role="alert"><strong>{tr('safety.audit.verify.issues')}</strong><ul className={css.list}>{v.issues?.map((issue, i) => <li key={i}>{safetyRaw(issue.code ?? issue.message, '')} {issue.message !== undefined ? issue.message : ''}</li>)}</ul></div>}
            {typeof v.note === 'string' && v.note !== '' && <p className={css.mutedText}>{v.note}</p>}
          </div>}
        </article>
      </div>
    </>
  }


  function renderCost() {
    const report = reportResponse?.available === true ? reportResponse.report : undefined
    const forecast = forecastResponse?.available === true ? forecastResponse.forecast : undefined
    const pv = preflightView(preflightResponse)
    const tone: NoticeTone = pv.verdict === 'allow' ? 'success' : pv.verdict === 'warn' ? 'warn' : 'danger'
    const aggLine = (usage: UsageAggregateViewLike | undefined) => <>{safetyInt(aggregateTokens(usage), locale)} token · {safetyCostText(usage?.cost?.valueUsd, locale)}</>
    return <>
      <div className={css.costHead}>
        <div><h4 className={css.sectionTitle}>{tr('safety.cost.title')}</h4><p className={css.hint}>{tr('safety.cost.subtitle')}</p></div>
        <button type="button" className={css.secondaryButton} data-safety-cost-refresh disabled={costLoading} aria-busy={costLoading} onClick={() => setCostNonce(n => n + 1)}>{costLoading ? tr('common.refreshing') : tr('safety.cost.refresh')}</button>
      </div>
      <div className={css.subModes} role="tablist" aria-label={tr('safety.cost.title')}>
        {COST_MODES.map(id => <button key={id} type="button" role="tab" aria-selected={costMode === id} tabIndex={costMode === id ? 0 : -1} className={costMode === id ? css.subMode + ' ' + css.subModeActive : css.subMode} data-safety-cost-mode={id} onClick={() => setCostMode(id)}>{tr('safety.cost.tab.' + id)}</button>)}
      </div>
      {costLoading && <p className={css.mutedText} role="status" data-safety-cost-loading>{tr('common.loading')}</p>}
      {costMode === 'report' && <>
        {reportError !== undefined && <ErrorBox info={reportError.info} meta={reportError.meta} prefix={tr('safety.loadError')} tr={tr} testId="usage-report" onRetry={() => setCostNonce(n => n + 1)} />}
        {reportResponse !== undefined && reportResponse.available !== true && <div className={css.infoBanner} data-safety-ledger-unavailable="report"><h4 className={css.sectionTitle}>{tr('safety.cost.ledgerUnavailable')}</h4><p className={css.bodyText}>{safetyRaw(reportResponse.message ?? tr('safety.cost.ledgerUnavailableBody'))}</p><p className={css.hint}>{tr('safety.cost.ledgerUnavailableBody')} {tr('safety.cost.ledgerUnavailableConfigured', { value: reportResponse.configured === true ? tr('common.yes') : tr('common.no') })}</p>{reportResponse.code !== undefined && <p className={css.mutedText}><code>{reportResponse.code}</code></p>}</div>}
        {report !== undefined && renderUsageReport(report)}
      </>}
      {costMode === 'forecast' && <>
        {forecastError !== undefined && <ErrorBox info={forecastError.info} meta={forecastError.meta} prefix={tr('safety.loadError')} tr={tr} testId="usage-forecast" onRetry={() => setCostNonce(n => n + 1)} />}
        {forecastResponse !== undefined && forecastResponse.available !== true && <div className={css.infoBanner} data-safety-ledger-unavailable="forecast"><h4 className={css.sectionTitle}>{tr('safety.cost.ledgerUnavailable')}</h4><p className={css.bodyText}>{safetyRaw(forecastResponse.message ?? tr('safety.cost.ledgerUnavailableBody'))}</p><p className={css.hint}>{tr('safety.cost.ledgerUnavailableConfigured', { value: forecastResponse.configured === true ? tr('common.yes') : tr('common.no') })}</p></div>}
        {forecast !== undefined && renderForecast(forecast)}
      </>}
      {costMode === 'preflight' && <>
        <article className={css.card} data-safety-card="preflight-form">
          <h4 className={css.sectionTitle}>{tr('safety.cost.preflight.title')}</h4><p className={css.hint}>{tr('safety.cost.preflight.subtitle')}</p>
          <form className={css.form} noValidate onSubmit={event => { void runPreflight(event) }}>
            <fieldset className={css.fieldset} disabled={preflightBusy}>
              <div className={css.formRow}>
                <label className={css.field}><span className={css.label}>{tr('safety.cost.preflight.model')}</span><input className={css.input} data-safety-preflight="model" value={preflightDraft.model} placeholder={tr('safety.cost.preflight.modelPlaceholder')} spellCheck={false} autoComplete="off" aria-invalid={preflightErrors.model !== undefined} aria-describedby={preflightErrors.model !== undefined ? 'at-safety-pf-model' : undefined} onChange={event => setPreflightDraft(prev => ({ ...prev, model: event.target.value }))} />{preflightErrors.model !== undefined && <span className={css.fieldError} id="at-safety-pf-model" role="alert" data-safety-field-error="preflight-model">{preflightErrors.model}</span>}</label>
                <label className={css.field}><span className={css.label}>{tr('safety.cost.preflight.project')}</span><input className={css.input} data-safety-preflight="projectId" value={preflightDraft.projectId} spellCheck={false} autoComplete="off" onChange={event => setPreflightDraft(prev => ({ ...prev, projectId: event.target.value }))} /></label>
                <label className={css.field}><span className={css.label}>{tr('safety.cost.preflight.member')}</span><select className={css.select} data-safety-preflight="memberId" value={preflightDraft.memberId} onChange={event => setPreflightDraft(prev => ({ ...prev, memberId: event.target.value }))}><option value="">{tr('safety.cost.preflight.memberPlaceholder')}</option>{members.map(member => <option key={member.id} value={member.id}>{member.name} · {member.id}</option>)}</select></label>
              </div>
              <p className={css.hint}>{tr('safety.cost.preflight.team')} <code>{teamName}</code> · <code>{teamId}</code></p>
              <fieldset className={css.subFieldset}><legend className={css.label}>{tr('safety.cost.preflight.tokens')}</legend><div className={css.formRow}>
                {(['input', 'output', 'cacheRead', 'cacheWrite'] as const).map(key => <label key={key} className={css.field}><span className={css.label}>{tr('safety.cost.preflight.' + key)}</span><input className={css.input} inputMode="numeric" data-safety-preflight={key} value={preflightDraft[key]} aria-invalid={preflightErrors[key] !== undefined} aria-describedby={preflightErrors[key] !== undefined ? 'at-safety-pf-' + key : undefined} onChange={event => setPreflightDraft(prev => ({ ...prev, [key]: event.target.value }))} />{preflightErrors[key] !== undefined && <span className={css.fieldError} id={'at-safety-pf-' + key} role="alert" data-safety-field-error={'preflight-' + key}>{preflightErrors[key]}</span>}</label>)}
              </div></fieldset>
              <div className={css.actionsRow}><button type="submit" className={css.primaryButton} data-safety-preflight-submit disabled={preflightBusy} aria-busy={preflightBusy}>{preflightBusy ? tr('safety.cost.preflight.working') : tr('safety.cost.preflight.run')}</button></div>
            </fieldset>
          </form>
        </article>
        {preflightError !== undefined && <ErrorBox info={preflightError.info} meta={preflightError.meta} prefix={tr('safety.cost.preflight.title')} tr={tr} testId="preflight" />}
        {preflightResponse !== undefined && <article className={css.card} data-safety-preflight-result data-available={pv.available ? 'true' : 'false'} data-verdict={pv.verdict} aria-live="polite">
          <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.cost.preflight.verdict')}</h4><span className={css.pill} data-tone={tone} data-safety-preflight-verdict>{preflightVerdictText(pv.verdict, tr)}</span></div>
          <div className={css.callout} data-tone={tone}><strong>{tr('safety.cost.preflight.advisory')}</strong><span>{tr('safety.cost.preflight.hardGate')}: {pv.hardGate ? tr('safety.cost.preflight.hardGateTrue') : tr('safety.cost.preflight.hardGateFalse')}</span></div>
          {!pv.available && <div className={css.warningBox} role="alert" data-safety-preflight-unavailable><strong>{tr('safety.cost.preflight.unavailable')}</strong>{safetyRaw(pv.reason ?? preflightResponse.reason)}{pv.code !== undefined && <span className={css.errorMeta}> · {pv.code}</span>}</div>}
          {pv.available && pv.decision !== undefined && <>
            {(() => { const d = pv.decision; const rb = d.remainingBudget ?? {}; return <>
            <dl className={css.metaList}>
              <div><dt>{tr('safety.cost.preflight.allowed', { value: d.allowed === true ? tr('common.yes') : tr('common.no') })}</dt><dd></dd></div>
              <div><dt>{tr('safety.cost.preflight.target', { team: d.teamId ?? teamId, model: d.model ?? preflightDraft.model })}</dt><dd></dd></div>
              {d.evaluatedAtMs !== undefined && <div><dt>{tr('safety.cost.preflight.evaluated', { time: safetyDateTime(d.evaluatedAtMs, locale) })}</dt><dd></dd></div>}
              <div><dt>{tr('safety.cost.preflight.remaining')}</dt><dd data-safety-preflight-remaining>{tr('safety.cost.preflight.remainingTokens', { tokens: rb.tokens ?? '∞', cost: rb.costUsdExact === null || rb.costUsdExact === undefined ? '∞' : safetyCostText(rb.costUsdExact, locale) })}</dd></div>
              {d.basis !== undefined && <div><dt>{tr('safety.cost.preflight.basis')}</dt><dd>{d.basis}</dd></div>}
            </dl>
            <h5 className={css.subTitle}>{tr('safety.cost.preflight.reasons')}</h5>
            {(d.reasons ?? []).length === 0 ? <p className={css.mutedText}>{tr('safety.cost.preflight.noReasons')}</p> : <ul className={css.reasonList} data-safety-preflight-reasons>{(d.reasons ?? []).map((reason, i) => <li key={i} data-preflight-reason={reason.code}><span className={css.pill} data-tone={tone}>{reasonLabel(reason.code, tr)}</span>{(reason.scope !== undefined && reason.scope !== null) && <span className={css.mutedText}>{tr('safety.cost.preflight.scope', { scope: enumText('safety.cost.scope.', reason.scope, tr), id: reason.scopeId ?? reason.ruleId ?? '' })}</span>}</li>)}</ul>}
            {(d.scopes ?? []).length > 0 && <><h5 className={css.subTitle}>{tr('safety.cost.preflight.scopes')}</h5><div className={css.scopeList}>{d.scopes?.map((scope, i) => <div key={i} className={css.scopeItem} data-preflight-scope={scope.scope ?? ''}>
              <div className={css.cardHead}><strong>{tr('safety.cost.preflight.scope', { scope: enumText('safety.cost.scope.', scope.scope, tr), id: scope.scopeId ?? '' })}</strong><span className={css.pill} data-tone={scope.state === 'ok' ? 'success' : scope.state === 'warning' ? 'warn' : 'danger'}>{budgetStateText(scope.state, tr)}</span></div>
              <div className={css.scopeMeta}>
                {scope.requested !== undefined && <span>{tr('safety.cost.preflight.requested')}: {tr('safety.cost.preflight.requestedTokens', { tokens: safetyInt(scope.requested.tokens, locale), cost: safetyCostText(scope.requested.costUsdExact, locale) })}</span>}
                {scope.forecast !== undefined && <span>{tr('safety.cost.preflight.forecast')}: {tr('safety.cost.preflight.forecastTokens', { tokens: scope.forecast.projectedTokens ?? '0', cost: safetyCostText(scope.forecast.projectedCostUsdExact, locale) })}{scope.forecast.projectedState !== undefined && <> · {tr('safety.cost.preflight.forecastState')}: {budgetStateText(scope.forecast.projectedState, tr)}</>}</span>}
                {scope.remainingBudget !== undefined && <span>{tr('safety.cost.preflight.remaining')}: {tr('safety.cost.preflight.remainingTokens', { tokens: scope.remainingBudget.tokens ?? '∞', cost: scope.remainingBudget.costUsdExact === null || scope.remainingBudget.costUsdExact === undefined ? '∞' : safetyCostText(scope.remainingBudget.costUsdExact, locale) })}</span>}
              </div>
            </div>)}</div></>}
            {d.costNotice !== undefined && <p className={css.hint}>{d.costNotice}</p>}
            </> })()}
          </>}
        </article>}
      </>}
      {costMode === 'estimate' && <>
        <div className={css.infoBanner} data-safety-actual-unwired><h4 className={css.sectionTitle}>{tr('safety.cost.ledger.noActualTitle')}</h4><p className={css.bodyText}>{tr('safety.cost.ledger.noActualBody')}</p></div>
        <article className={css.card} data-safety-card="estimate-form">
          <h4 className={css.sectionTitle}>{tr('safety.cost.estimate.title')}</h4><p className={css.hint}>{tr('safety.cost.estimate.subtitle')}</p>
          <form className={css.form} noValidate onSubmit={event => { void submitEstimate(event) }}>
            <fieldset className={css.fieldset} disabled={!live || estimateBusy}>
              <div className={css.formRow}>
                <label className={css.field}><span className={css.label}>{tr('safety.cost.estimate.requestId')}</span><input className={css.input + ' ' + css.mono} data-safety-estimate="requestId" value={estimateDraft.requestId} placeholder={tr('safety.cost.estimate.requestIdPlaceholder')} spellCheck={false} autoComplete="off" aria-invalid={estimateErrors.requestId !== undefined} aria-describedby={estimateErrors.requestId !== undefined ? 'at-safety-est-requestId' : undefined} onChange={event => setEstimateDraft(prev => ({ ...prev, requestId: event.target.value }))} />{estimateErrors.requestId !== undefined ? <span className={css.fieldError} id="at-safety-est-requestId" role="alert" data-safety-field-error="estimate-requestId">{estimateErrors.requestId}</span> : <span className={css.hint}>{tr('safety.cost.estimate.requestIdHint')}</span>}</label>
                <label className={css.field}><span className={css.label}>{tr('safety.cost.estimate.model')}</span><input className={css.input} data-safety-estimate="model" value={estimateDraft.model} placeholder={tr('safety.cost.estimate.modelPlaceholder')} spellCheck={false} autoComplete="off" aria-invalid={estimateErrors.model !== undefined} aria-describedby={estimateErrors.model !== undefined ? 'at-safety-est-model' : undefined} onChange={event => setEstimateDraft(prev => ({ ...prev, model: event.target.value }))} />{estimateErrors.model !== undefined && <span className={css.fieldError} id="at-safety-est-model" role="alert" data-safety-field-error="estimate-model">{estimateErrors.model}</span>}</label>
              </div>
              <div className={css.formRow}>
                <label className={css.field}><span className={css.label}>{tr('safety.cost.estimate.project')}</span><input className={css.input} data-safety-estimate="projectId" value={estimateDraft.projectId} spellCheck={false} autoComplete="off" aria-invalid={estimateErrors.projectId !== undefined} aria-describedby={estimateErrors.projectId !== undefined ? 'at-safety-est-projectId' : undefined} onChange={event => setEstimateDraft(prev => ({ ...prev, projectId: event.target.value }))} />{estimateErrors.projectId !== undefined && <span className={css.fieldError} id="at-safety-est-projectId" role="alert" data-safety-field-error="estimate-projectId">{estimateErrors.projectId}</span>}</label>
                <label className={css.field}><span className={css.label}>{tr('safety.cost.estimate.member')}</span><select className={css.select} data-safety-estimate="memberId" value={estimateDraft.memberId} onChange={event => setEstimateDraft(prev => ({ ...prev, memberId: event.target.value }))}><option value="">{tr('safety.cost.estimate.memberPlaceholder')}</option>{members.map(member => <option key={member.id} value={member.id}>{member.name} · {member.id}</option>)}</select>{estimateErrors.memberId !== undefined && <span className={css.fieldError} role="alert" data-safety-field-error="estimate-memberId">{estimateErrors.memberId}</span>}</label>
              </div>
              <fieldset className={css.subFieldset}><legend className={css.label}>{tr('safety.cost.estimate.tokens')}</legend><div className={css.formRow}>
                {(['input', 'output', 'cacheRead', 'cacheWrite'] as const).map(key => <label key={key} className={css.field}><span className={css.label}>{tr('safety.cost.preflight.' + key)}</span><input className={css.input} inputMode="numeric" data-safety-estimate={key} value={estimateDraft[key]} aria-invalid={(estimateErrors[key] ?? (key === 'input' ? estimateErrors.output : undefined)) !== undefined} aria-describedby={(estimateErrors[key] ?? (key === 'input' ? estimateErrors.output : undefined)) !== undefined ? 'at-safety-est-' + key : undefined} onChange={event => setEstimateDraft(prev => ({ ...prev, [key]: event.target.value }))} />{(estimateErrors[key] ?? (key === 'input' ? estimateErrors.output : undefined)) !== undefined && <span className={css.fieldError} id={'at-safety-est-' + key} role="alert" data-safety-field-error={'estimate-' + key}>{estimateErrors[key] ?? estimateErrors.output}</span>}</label>)}
              </div></fieldset>
              <p className={css.hint}>{tr('safety.cost.ledger.estimateNotice')}</p>
              {!live && <p className={css.infoBanner} data-safety-estimate-readonly>{tr('safety.cost.estimate.readOnly')}</p>}
              <div className={css.actionsRow}><button type="submit" className={css.primaryButton} data-safety-estimate-submit disabled={!live || estimateBusy} aria-busy={estimateBusy}>{estimateBusy ? tr('safety.cost.estimate.working') : tr('safety.cost.estimate.submit')}</button></div>
            </fieldset>
          </form>
        </article>
        {estimateError !== undefined && <ErrorBox info={estimateError.info} meta={estimateError.meta} prefix={tr('safety.cost.estimate.title')} tr={tr} testId="estimate" />}
        {estimateResult !== undefined && <article className={css.card} data-safety-estimate-result data-code={estimateResult.code ?? ''} aria-live="polite">
          <div className={css.cardHead}><h4 className={css.sectionTitle}>{tr('safety.cost.estimate.result')}</h4><span className={css.pill} data-tone={estimateResult.code === 'conflict' || estimateResult.code === 'ignored' ? 'warn' : 'success'}>{enumText('safety.cost.estimate.code.', estimateResult.code, tr)}</span></div>
          <p className={css.bodyText}>{tr('safety.cost.estimate.accepted', { value: estimateResult.accepted === true ? tr('common.yes') : tr('common.no') })} · {tr('safety.cost.estimate.duplicate', { value: estimateResult.duplicate === true ? tr('common.yes') : tr('common.no') })}</p>
          {estimateResult.message !== undefined && <p className={css.mutedText}>{tr('safety.cost.estimate.message', { message: estimateResult.message })}</p>}
          <p className={css.hint}>{tr('safety.cost.estimate.reloadHint')}</p>
        </article>}
      </>}
    </>
  }

  type UsageAggregateViewLike = NonNullable<UsageReportView['totals']>
  function renderUsageReport(report: UsageReportView) {
    const totals = report.totals ?? {}; const cost = totals.cost
    const scopes = report.activeScopes ?? []; const models = report.models ?? []; const days = report.days ?? []; const requests = report.requests ?? []; const actions = report.actions ?? []
    return <div className={css.reportWrap} data-safety-report data-report-state={report.state ?? 'unknown'}>
      <div className={css.kpiGrid}>
        <div className={css.kpi}><span>{tr('safety.cost.kpi.state')}</span><strong><span className={css.pill} data-tone={toneFor(report.state)} data-safety-report-state>{budgetStateText(report.state, tr)}</span></strong></div>
        <div className={css.kpi}><span>{tr('safety.cost.kpi.requests')}</span><strong>{safetyInt(totals.requestCount, locale)}</strong></div>
        <div className={css.kpi}><span>{tr('safety.cost.kpi.tokenCount')}</span><strong>{safetyInt(totals.totalTokens, locale)}</strong></div>
        <div className={css.kpi}><span>{tr('safety.cost.kpi.actual')}</span><strong>{safetyInt(totals.actualRequestCount, locale)}</strong></div>
        <div className={css.kpi}><span>{tr('safety.cost.kpi.estimated')}</span><strong>{safetyInt(totals.estimatedRequestCount, locale)}</strong></div>
        <div className={css.kpi} data-safety-total-cost><span>{tr('safety.cost.kpi.cost')}</span><strong>{safetyCostText(cost?.valueUsd, locale)}</strong>{cost !== undefined && <small>{safetyCostNote(cost, tr)}</small>}</div>
      </div>
      <p className={css.hint} data-safety-cost-caption>{tr('safety.cost.costNotice', { notice: reportCostCaption(report, tr) })}</p>
      {report.generatedAtMs !== undefined && <p className={css.mutedText}>{tr('safety.cost.forecast.generated', { time: safetyDateTime(report.generatedAtMs, locale) })}{report.activeDay !== undefined ? ' · ' + report.activeDay : ''}{report.clockAdjusted === true ? ' · ' + tr('safety.cost.ledger.clockAdjusted') : ''}</p>}
      <article className={css.card} data-safety-card="budgets">
        <h5 className={css.subTitle}>{tr('safety.cost.budget.title')}</h5>
        {scopes.length === 0 ? <p className={css.mutedText} data-safety-budgets-empty>{tr('safety.cost.budget.empty')}</p> : <div className={css.scopeList}>{scopes.map((scope, i) => { const b = scope.budget ?? {}; const head = scopeHeadroomText(b.maxTokens, b.maxCostUsdExact ?? b.maxCostUsd, locale); const reasons = scope.reasons ?? []; return <div key={i} className={css.scopeItem} data-safety-budget={scope.scope ?? ''} data-budget-state={scope.state ?? 'unknown'}>
          <div className={css.cardHead}><strong>{tr('safety.cost.scope.' + scope.scope) !== 'safety.cost.scope.' + scope.scope ? tr('safety.cost.scope.' + scope.scope) : safetyRaw(scope.scope)} · {safetyRaw(scope.scopeId)}</strong><span className={css.pill} data-tone={toneFor(scope.state)}>{budgetStateText(scope.state, tr)}</span>{scope.active === false && <span className={css.pill} data-tone="neutral">{tr('safety.cost.budget.inactive')}</span>}</div>
          <dl className={css.metaList}>
            <div><dt>{tr('safety.cost.budget.rule')}</dt><dd><code>{safetyRaw(scope.ruleId)}</code></dd></div>
            <div><dt>{tr('safety.cost.budget.maxTokens')}</dt><dd>{head.tokens}</dd></div>
            <div><dt>{tr('safety.cost.budget.maxCost')}</dt><dd>{head.cost}</dd></div>
            <div><dt>{tr('safety.cost.budget.warnRatio')}</dt><dd>{typeof b.warningRatio === 'number' ? Math.round(b.warningRatio * 100) + '%' : '—'}</dd></div>
            <div><dt>{tr('safety.cost.budget.used')}</dt><dd>{safetyInt(aggregateTokens(scope.usage), locale)}</dd></div>
            <div><dt>{tr('safety.cost.budget.usedCost')}</dt><dd>{safetyCostText(scope.usage?.cost?.valueUsd, locale)}</dd></div>
          </dl>
          {reasons.length > 0 && <p className={css.reasonLine}>{tr('safety.cost.budget.reasons')}: {reasons.map((reason, j) => <span key={j}>{j > 0 ? ' · ' : ''}{reasonLabel(typeof reason === 'string' ? reason : reason.code, tr)}</span>)}</p>}
        </div> })}</div>}
      </article>
      <article className={css.card} data-safety-card="budget-actions">
        <h5 className={css.subTitle}>{tr('safety.cost.ledger.actions')}</h5>
        <p className={css.hint}>{tr('safety.cost.ledger.action.adviceOnly')}</p>
        {actions.length === 0 ? <p className={css.mutedText}>{tr('safety.cost.ledger.actionsEmpty')}</p> : <div className={css.tableWrap}><table className={css.table}><thead><tr><th>{tr('safety.cost.ledger.action.kind')}</th><th>{tr('safety.cost.budget.scope')}</th><th>{tr('safety.cost.budget.state')}</th><th>{tr('safety.cost.ledger.action.summary')}</th></tr></thead><tbody>{actions.map((action, i) => <tr key={action.id ?? i} data-safety-action={action.kind}><td><span className={css.pill} data-tone={action.kind === 'stop' ? 'danger' : action.kind === 'notify' ? 'info' : 'warn'}>{tr('safety.cost.action.' + action.kind) === 'safety.cost.action.' + action.kind ? action.kind : tr('safety.cost.action.' + action.kind)}</span></td><td>{safetyRaw(action.scope)} · {safetyRaw(action.scopeId)}</td><td>{budgetStateText(action.state, tr)}</td><td>{safetyRaw(action.summary)}{action.suggestedModel !== undefined && action.suggestedModel !== null && <> → <code>{action.suggestedModel}</code></>}</td></tr>)}</tbody></table></div>}
      </article>
      <div className={css.gridTwo}>
        <article className={css.card} data-safety-card="models">
          <h5 className={css.subTitle}>{tr('safety.cost.model.title')}</h5>
          {models.length === 0 ? <p className={css.mutedText}>{tr('safety.cost.model.empty')}</p> : <div className={css.tableWrap}><table className={css.table}><thead><tr><th>{tr('safety.cost.model.name')}</th><th>{tr('safety.cost.model.requests')}</th><th>{tr('safety.cost.model.tokens')}</th><th>{tr('safety.cost.model.cost')}</th></tr></thead><tbody>{models.map(model => <tr key={model.model}><td><code>{model.model}</code></td><td>{safetyInt(model.usage?.requestCount, locale)}</td><td>{safetyInt(aggregateTokens(model.usage), locale)}</td><td>{safetyCostText(model.usage?.cost?.valueUsd, locale)}</td></tr>)}</tbody></table></div>}
        </article>
        <article className={css.card} data-safety-card="days">
          <h5 className={css.subTitle}>{tr('safety.cost.day.title')}</h5>
          {days.length === 0 ? <p className={css.mutedText}>{tr('safety.cost.day.empty')}</p> : <div className={css.tableWrap}><table className={css.table}><thead><tr><th>{tr('safety.cost.day.name')}</th><th>{tr('safety.cost.model.requests')}</th><th>{tr('safety.cost.model.tokens')}</th><th>{tr('safety.cost.model.cost')}</th></tr></thead><tbody>{days.map(day => { const state = day.budget?.state ?? day.usage?.cost?.kind; return <tr key={day.day}><td>{day.day}{day.active === true && <span className={css.pill} data-tone="info">{tr('safety.cost.day.active')}</span>}</td><td>{safetyInt(day.usage?.requestCount, locale)}</td><td>{safetyInt(aggregateTokens(day.usage), locale)}</td><td>{safetyCostText(day.usage?.cost?.valueUsd, locale)}</td></tr> })}</tbody></table></div>}
        </article>
      </div>
      <article className={css.card} data-safety-card="ledger-requests">
        <div className={css.cardHead}><h5 className={css.subTitle}>{tr('safety.cost.ledger.title')}</h5><span className={css.pill} data-tone="info">{requests.length}</span></div>
        {requests.length === 0 ? <p className={css.mutedText}>{tr('safety.cost.ledger.empty')}</p> : <div className={css.tableWrap}><table className={css.table} data-safety-requests-table><thead><tr><th>{tr('safety.cost.ledger.id')}</th><th>{tr('safety.cost.ledger.source')}</th><th>{tr('safety.cost.ledger.model')}</th><th>{tr('safety.cost.ledger.member')}</th><th>{tr('safety.cost.ledger.tokens')}</th><th>{tr('safety.cost.ledger.time')}</th></tr></thead><tbody>{requests.map(request => <tr key={request.requestId + '|' + request.source} data-safety-request={request.requestId} data-request-source={request.source}><td><code>{request.requestId}</code>{request.projectId !== undefined && request.projectId !== null && <div className={css.cellSub}>{tr('safety.cost.ledger.project')}: {request.projectId}</div>}</td><td><span className={css.pill} data-tone={request.source === 'actual' ? 'success' : 'info'}>{request.source === 'estimate' || request.source === 'actual' ? tr('safety.cost.ledger.source.' + request.source) : safetyRaw(request.source)}</span></td><td><code>{request.model}</code></td><td>{safetyRaw(request.memberId)}</td><td>{safetyInt(request.totalTokens, locale)}</td><td>{safetyDateTime(request.atMs ?? request.updatedAtMs, locale)}</td></tr>)}</tbody></table></div>}
        <details className={css.disclosure} data-safety-provenance><summary>{tr('safety.cost.ledger.provenance')}</summary>
          {requests.some(request => request.source === 'actual') ? <div className={css.tableWrap}><table className={css.table}><thead><tr><th>{tr('safety.cost.ledger.id')}</th><th>{tr('safety.cost.ledger.authority')}</th><th>{tr('safety.cost.ledger.event')}</th><th>{tr('safety.cost.ledger.schema')}</th></tr></thead><tbody>{requests.filter(request => request.source === 'actual').map(request => <tr key={request.requestId + '|provenance'} data-provenance-request={request.requestId}><td><code>{request.requestId}</code></td><td>{safetyRaw(request.provenance?.authority)}</td><td>{safetyRaw(request.provenance?.event)}</td><td>{safetyRaw(request.provenance?.schemaVersion)}</td></tr>)}</tbody></table></div> : <p className={css.mutedText}>{tr('safety.cost.ledger.provenanceNone')}</p>}
          <pre className={css.codeBlock} tabIndex={0}>{previewJson(requests.map(request => ({ requestId: request.requestId, source: request.source, provenance: request.provenance ?? null })), 6000)}</pre>
        </details>
      </article>
    </div>
  }

  function renderForecast(forecast: UsageForecastView) {
    const total = forecast.totals; const groups = forecastGroups(forecast); const scopes = forecast.scopes ?? []
    return <div className={css.reportWrap} data-safety-forecast>
      <article className={css.card} data-safety-card="forecast-totals">
        <p className={css.hint}>{tr('safety.cost.forecast.subtitle')}</p>
        <dl className={css.metaList}>
          {forecast.generatedAtMs !== undefined && <div><dt>{tr('safety.cost.forecast.generated', { time: safetyDateTime(forecast.generatedAtMs, locale) })}</dt><dd></dd></div>}
          {forecast.basis !== undefined && <div><dt>{tr('safety.cost.forecast.basis')}</dt><dd>{forecast.basis}</dd></div>}
          {forecast.windowMs !== undefined && forecast.horizonMs !== undefined && <div><dt>{tr('safety.cost.forecast.window', { window: safetyDuration(forecast.windowMs), horizon: safetyDuration(forecast.horizonMs) })}</dt><dd></dd></div>}
        </dl>
        {total !== undefined && <div className={css.kpiGrid} data-safety-forecast-totals>
          <div className={css.kpi}><span>{tr('safety.cost.forecast.observed')}</span><strong>{safetyInt(total.observed?.totalTokens, locale)}</strong><small>{safetyCostText(total.observed?.cost?.valueUsd, locale)}</small></div>
          <div className={css.kpi}><span>{tr('safety.cost.forecast.rate')}</span><strong>{tr('safety.cost.forecast.tokensPerHour', { tokens: total.tokensPerHour ?? '—' })}</strong><small>{total.costUsdPerHour === null || total.costUsdPerHour === undefined ? '—' : tr('safety.cost.forecast.costPerHour', { cost: safetyCostText(total.costUsdPerHour, locale) })}</small></div>
          <div className={css.kpi}><span>{tr('safety.cost.forecast.projected')}</span><strong>{safetyRaw(total.projectedTokens)} token</strong><small>{safetyCostText(total.projectedCost?.valueUsd, locale)} {safetyCostNote(total.projectedCost, tr)}</small></div>
        </div>}
        {forecast.costNotice !== undefined && <p className={css.hint}>{tr('safety.cost.costNotice', { notice: forecast.costNotice })}</p>}
      </article>
      <article className={css.card} data-safety-card="forecast-headroom">
        <h5 className={css.subTitle}>{tr('safety.cost.forecast.headroom')}</h5>
        {scopes.length === 0 ? <p className={css.mutedText} data-safety-headroom-empty>{tr('safety.cost.forecast.headroomEmpty')}</p> : <div className={css.scopeList}>{scopes.map((scope, i) => { const limits = scopeHeadroomText(scope.maxTokens ?? scope.budget?.maxTokens, scope.maxCostUsdExact ?? scope.maxCostUsd ?? scope.budget?.maxCostUsdExact ?? scope.budget?.maxCostUsd, locale); return <div key={i} className={css.scopeItem} data-safety-headroom={scope.scope ?? ''} data-current-state={scope.currentState ?? ''} data-projected-state={scope.projectedState ?? ''}>
          <div className={css.cardHead}><strong>{tr('safety.cost.scope.' + scope.scope) !== 'safety.cost.scope.' + scope.scope ? tr('safety.cost.scope.' + scope.scope) : safetyRaw(scope.scope)} · {safetyRaw(scope.scopeId)}</strong><span className={css.pill} data-tone={toneFor(scope.projectedState)} data-headroom-projected-state>{tr('safety.cost.forecast.projectedState')}: {budgetStateText(scope.projectedState, tr)}</span></div>
          <dl className={css.metaList}>
            <div><dt>{tr('safety.cost.forecast.headroomRule')}</dt><dd><code>{safetyRaw(scope.ruleId)}</code></dd></div>
            <div><dt>{tr('safety.cost.forecast.currentState')}</dt><dd>{budgetStateText(scope.currentState, tr)}</dd></div>
            <div><dt>{tr('safety.cost.budget.maxTokens')} / {tr('safety.cost.budget.maxCost')}</dt><dd>{limits.tokens} · {limits.cost}</dd></div>
            <div><dt>{tr('safety.cost.forecast.current')}</dt><dd data-headroom-current>{safetyInt(scope.current?.tokens, locale)} token · {safetyCostText(scope.current?.costUsdExact, locale)}{scope.current?.lowerBound === true ? ' ' + tr('safety.cost.forecast.lowerBound', { tokens: safetyInt(scope.current?.unpricedTokens, locale) }) : ''}</dd></div>
            <div><dt>{tr('safety.cost.forecast.projected')}</dt><dd data-headroom-projected>{safetyRaw(scope.projectedAdditional?.tokens)} token · {safetyCostText(scope.projectedAdditional?.costUsdExact, locale)}</dd></div>
            <div><dt>{tr('safety.cost.forecast.remaining')}</dt><dd data-headroom-remaining>{safetyRaw(scope.remainingBudget?.tokens ?? '∞')} token · {scope.remainingBudget?.costUsdExact === null || scope.remainingBudget?.costUsdExact === undefined ? '∞' : safetyCostText(scope.remainingBudget.costUsdExact, locale)}</dd></div>
            <div><dt>{tr('safety.cost.forecast.projectedRemaining')}</dt><dd data-headroom-projected-remaining>{safetyRaw(scope.projectedRemainingBudget?.tokens ?? '∞')} token · {scope.projectedRemainingBudget?.costUsdExact === null || scope.projectedRemainingBudget?.costUsdExact === undefined ? '∞' : safetyCostText(scope.projectedRemainingBudget.costUsdExact, locale)}</dd></div>
          </dl>
          {((scope.projectedExhaustedReasons ?? []).length > 0 || (scope.projectedWarningReasons ?? []).length > 0) && <p className={css.reasonLine}>{tr('safety.cost.budget.reasons')}: {[...(scope.projectedExhaustedReasons ?? []), ...(scope.projectedWarningReasons ?? [])].map((reason, j) => <span key={j}>{j > 0 ? ' · ' : ''}{reasonLabel(typeof reason === 'string' ? reason : isReasonObject(reason) ? reason.code : '', tr)}</span>)}</p>}
        </div> })}</div>}
      </article>
      <article className={css.card} data-safety-card="forecast-groups">
        <h5 className={css.subTitle}>{tr('safety.cost.forecast.groups')}</h5>
        {groups.every(group => group.buckets.length === 0) ? <p className={css.mutedText}>{tr('safety.cost.forecast.groupEmpty')}</p> : groups.filter(group => group.buckets.length > 0).map(group => <div key={group.dimension} className={css.groupBlock} data-safety-forecast-group={group.dimension}>
          <h6 className={css.groupTitle}>{tr('safety.cost.scope.' + group.dimension)}</h6>
          <div className={css.tableWrap}><table className={css.table}><thead><tr><th>{tr('safety.cost.forecast.group')}</th><th>{tr('safety.cost.forecast.observed')}</th><th>{tr('safety.cost.forecast.rate')}</th><th>{tr('safety.cost.forecast.projected')}</th></tr></thead><tbody>{group.buckets.map((bucket, i) => <tr key={(bucket.key ?? 'total') + '|' + i} data-forecast-bucket={bucket.key ?? 'total'}><td>{safetyRaw(bucket.key ?? tr('safety.cost.scope.total'))}</td><td>{safetyInt(bucket.observed?.totalTokens ?? 0, locale)} token · {safetyCostText(bucket.observed?.cost?.valueUsd, locale)}</td><td>{tr('safety.cost.forecast.tokensPerHour', { tokens: bucket.tokensPerHour ?? '—' })}<div className={css.cellSub}>{bucket.costUsdPerHour === null || bucket.costUsdPerHour === undefined ? '—' : tr('safety.cost.forecast.costPerHour', { cost: safetyCostText(bucket.costUsdPerHour, locale) })}</div></td><td>{safetyRaw(bucket.projectedTokens)} token · {safetyCostText(bucket.projectedCost?.valueUsd, locale)} {safetyCostNote(bucket.projectedCost, tr)}</td></tr>)}</tbody></table></div>
        </div>)}
      </article>
    </div>
  }
  function isReasonObject(value: unknown): value is { code?: string | undefined } { return typeof value === 'object' && value !== null }


  function renderDialog() {
    if (dialog === undefined) return null
    const stopping = dialog.kind === 'emergency_stop'; const clearing = dialog.kind === 'emergency_clear'; const revoking = dialog.kind === 'revoke_lease'
    const dialogLease = dialog.kind === 'revoke_lease' ? dialog.lease : undefined
    const busyNow = busy === 'emergency' || busy === 'revoke'
    const title = stopping ? tr('safety.ov.emergency.stopTitle') : clearing ? tr('safety.ov.emergency.clearTitle') : tr('safety.sec.revoke.title', { id: dialogLease?.leaseId ?? '' })
    const body = stopping ? tr('safety.ov.emergency.stopBody') : clearing ? tr('safety.ov.emergency.clearBody') : tr('safety.sec.revoke.body')
    const confirmLabel = stopping ? tr('safety.ov.emergency.confirmStop') : clearing ? tr('safety.ov.emergency.confirmClear') : (busyNow ? tr('safety.sec.leases.revoking') : tr('safety.sec.revoke.confirm'))
    const workingKey = stopping ? 'safety.ov.emergency.workingStop' : clearing ? 'safety.ov.emergency.workingClear' : 'safety.sec.leases.revoking'
    return <div className={css.scrim} data-safety-scrim onMouseDown={event => { if (event.target === event.currentTarget) closeDialog() }}>
      <div ref={dialogRef} className={css.dialog} role="dialog" aria-modal="true" aria-labelledby="at-safety-dialog-title" aria-describedby="at-safety-dialog-body" data-safety-dialog={dialog.kind} aria-busy={busyNow} tabIndex={-1} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeDialog(); return } if (event.key !== 'Tab') return; const focusable = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])') ?? []).filter(element => element.offsetParent !== null); if (focusable.length === 0) { event.preventDefault(); return } const first = focusable[0]; const last = focusable[focusable.length - 1]; if (first === undefined || last === undefined) return; if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) { event.preventDefault(); last.focus() } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() } }}>
        <div className={css.dialogHead}><h4 id="at-safety-dialog-title" className={css.dialogTitle}>{title}</h4><button type="button" className={css.dialogClose} aria-label={tr('common.close')} disabled={busyNow} data-safety-dialog-close onClick={() => closeDialog()}>×</button></div>
        <p id="at-safety-dialog-body" className={css.dialogText}>{body}</p>
        {revoking && dialogLease !== undefined && <div className={css.quoteBox} data-safety-dialog-lease={dialogLease?.leaseId}><code>{dialogLease?.leaseId}</code>{dialogLease.secretName !== undefined ? ' · ' + dialogLease.secretName : ''}{dialogLease.agentId !== undefined ? ' · ' + dialogLease.agentId : ''}</div>}
        {(stopping || clearing) && <div className={css.field}><label className={css.label} htmlFor="at-safety-dialog-reason">{stopping ? tr('safety.ov.emergency.reasonLabel') : tr('safety.ov.emergency.clearReasonLabel')}</label><textarea id="at-safety-dialog-reason" ref={dialogTextRef} className={css.textarea} rows={4} data-safety-dialog-reason value={dialogReason} placeholder={stopping ? tr('safety.ov.emergency.reasonPlaceholder') : tr('safety.ov.emergency.clearPlaceholder')} aria-invalid={dialogFieldError !== undefined} aria-describedby={dialogFieldError !== undefined ? 'at-safety-dialog-field-error' : 'at-safety-dialog-reason-hint'} onChange={event => { setDialogReason(event.target.value); setDialogFieldError(undefined) }} />{dialogFieldError !== undefined ? <span id="at-safety-dialog-field-error" className={css.fieldError} role="alert" data-safety-dialog-field-error>{dialogFieldError}</span> : <span id="at-safety-dialog-reason-hint" className={css.hint}>{tr('safety.ov.emergency.reasonHint')}</span>}</div>}
        {dialogError !== undefined && <div ref={dialogErrorRef} tabIndex={-1} className={css.errorBox} role="alert" data-safety-dialog-error><strong className={css.errorTitle}>{dialogError.info.text}</strong><span className={css.errorMeta}>{dialogError.meta}</span></div>}
        {busyNow && <p className={css.mutedText} role="status" data-safety-dialog-working>{tr(workingKey)}</p>}
        <div className={css.dialogActions}>
          <button type="button" className={css.secondaryButton} data-safety-dialog-cancel disabled={busyNow} onClick={() => closeDialog()}>{tr('common.cancel')}</button>
          <button type="button" className={stopping || revoking ? css.dangerButton : css.primaryButton} data-safety-dialog-submit disabled={busyNow} aria-busy={busyNow} onClick={() => { void submitDialog() }}>{busyNow ? tr(workingKey) : confirmLabel}</button>
        </div>
      </div>
    </div>
  }

}
