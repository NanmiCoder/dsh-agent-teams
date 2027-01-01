/** Pure safety/cost helpers shared by the dashboard safety center and its regression tests. */
import { DashboardApiError, dashboardErrorCode } from './dashboard-api.ts'
import type { AuditHead, AuditVerificationResult, ExportedSecurityAudit, ForecastBucketView, NetworkPolicyInput, NetworkPolicyView, RoleGrant, RoleKey, SecuritySnapshot, UsageAggregateView, UsageCostEstimate, UsageForecastView, UsagePreflightResponse, UsageReportView } from './integration-api.ts'
import { normalizeSafetyLocale, safetyHasMessage, safetyMessage, type SafetyLocale, type SafetyTranslate } from './safety-locales.ts'

export interface SafetyErrorInfo { readonly code: string; readonly status: number; readonly text: string; readonly isRevision: boolean }
export function normalizeSafetyCode(code: string | undefined | null): string {
  return typeof code === 'string' ? code.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_') : ''
}
export function safetyErrorInfo(error: unknown, locale: string | undefined | null): SafetyErrorInfo {
  const norm = normalizeSafetyLocale(locale)
  let code = ''; let status = 0
  if (error instanceof DashboardApiError) { code = normalizeSafetyCode(error.code); status = error.status }
  else if (error !== null && typeof error === 'object') { const rec = error as { code?: unknown; status?: unknown }; if (typeof rec.code === 'string') code = normalizeSafetyCode(rec.code); if (typeof rec.status === 'number') status = rec.status }
  if (code === '' || code === 'http_error' || code === 'request_failed') { const mapped = normalizeSafetyCode(dashboardErrorCode(error)); if (mapped !== '') code = mapped }
  if (code === '') code = status === 0 ? 'network_error' : status === 503 ? 'unavailable' : 'generic'
  // Security broker failures arrive upper-case from the host route; normalize to the shared dictionary.
  if (code === 'team_not_live') status = status === 0 ? 409 : status
  const key = safetyHasMessage('safety.error.' + code) ? 'safety.error.' + code : 'safety.error.generic'
  if (status === 0 && !(error instanceof DashboardApiError)) status = code === 'network_error' || code === 'internal_error' || code === 'unavailable' ? 0 : 0
  return { code, status, text: safetyMessage(norm, key), isRevision: code === 'revision_conflict' }
}
export function safetyErrorDetail(info: SafetyErrorInfo, tr: SafetyTranslate): string { return tr('safety.errorMeta', { code: info.code, status: info.status === 0 ? '—' : String(info.status) }) }

export function safetyInt(value: unknown, locale: string | undefined | null): string {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  if (!Number.isFinite(num)) return '—'
  try { return new Intl.NumberFormat(normalizeSafetyLocale(locale), { maximumFractionDigits: 3 }).format(num) } catch { return String(num) }
}
export function safetyRaw(value: unknown, fallback = '—'): string { if (value === null || value === undefined) return fallback; const text = String(value).trim(); return text === '' ? fallback : text }
export function safetyList(values: readonly unknown[] | undefined | null): string { return Array.isArray(values) && values.length > 0 ? values.map(v => safetyRaw(v, '')).filter(Boolean).join(', ') : '—' }
export function safetyDateTime(value: unknown, locale: string | undefined | null): string {
  if (value === null || value === undefined || value === '') return '—'
  const date = typeof value === 'number' ? new Date(value) : typeof value === 'string' ? new Date(value) : new Date(NaN)
  if (!Number.isFinite(date.getTime())) return String(value)
  try { return new Intl.DateTimeFormat(normalizeSafetyLocale(locale), { dateStyle: 'short', timeStyle: 'medium' }).format(date) } catch { return date.toISOString() }
}
export function safetyDuration(value: unknown): string {
  const ms = typeof value === 'number' ? value : NaN; if (!Number.isFinite(ms) || ms < 0) return '—'
  const seconds = ms / 1000
  if (seconds < 60) return String(Math.round(seconds * 10) / 10) + 's'
  if (seconds < 3600) return String(Math.round((seconds / 60) * 10) / 10) + 'm'
  if (seconds < 86400) return String(Math.round((seconds / 3600) * 10) / 10) + 'h'
  return String(Math.round((seconds / 86400) * 10) / 10) + 'd'
}
export function safetyCost(value: Pick<UsageCostEstimate, 'valueUsd' | 'exactUsd'> | undefined | null, locale: string | undefined | null): string {
  const num = value?.valueUsd; if (typeof num !== 'number' || !Number.isFinite(num)) return '—'
  try { return new Intl.NumberFormat(normalizeSafetyLocale(locale), { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(num) } catch { return '$' + String(num) }
}
export function safetyCostText(value: unknown, locale: string | undefined | null): string {
  if (typeof value === 'number') return safetyCost({ valueUsd: value }, locale)
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return safetyCost({ valueUsd: Number(value) }, locale)
  return '—'
}
export function safetyCostNote(cost: UsageCostEstimate | undefined | null, tr: SafetyTranslate): string {
  if (cost === undefined || cost === null) return ''
  const reasons: string[] = []
  if (cost.lowerBound === true) reasons.push(tr('safety.cost.kpi.lowerBound'))
  if (cost.complete === false && cost.lowerBound !== true) reasons.push(tr('safety.cost.forecast.lowerBound', { tokens: safetyInt(cost.unpricedTokens ?? 0, 'en') }))
  return reasons.join(' ')
}
export function aggregateTokens(usage: UsageAggregateView | undefined | null): number { const n = usage?.totalTokens; return typeof n === 'number' && Number.isFinite(n) ? n : 0 }
export function budgetStateKey(state: string | undefined | null): 'ok' | 'warning' | 'exhausted' | 'unknown' { return state === 'ok' || state === 'warning' || state === 'exhausted' ? state : 'unknown' }
export function budgetStateText(state: string | undefined | null, tr: SafetyTranslate): string { return tr('safety.cost.state.' + budgetStateKey(state)) }
export function enumText(prefix: string, value: unknown, tr: SafetyTranslate): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return '—'
  const key = prefix + raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '_')
  return safetyHasMessage(key) ? tr(key) : raw
}
export function riskText(value: unknown, tr: SafetyTranslate): string { return enumText('safety.risk.', value, tr) }
export function auditStatusText(status: unknown, tr: SafetyTranslate): string { return enumText('safety.audit.status.', status, tr) }
export function auditEventLabel(type: unknown, tr: SafetyTranslate): string { const raw = typeof type === 'string' ? type : ''; const key = 'safety.event.' + raw; return raw !== '' && safetyHasMessage(key) ? tr(key) : safetyRaw(type); }
export function gateText(value: unknown, tr: SafetyTranslate): string { return value === true ? tr('safety.status.healthy') : tr('safety.ov.sandbox.unavailable'); }
export interface ApprovalAuditRow { readonly id: string; readonly ts: string; readonly type: string; readonly memberName?: string; readonly tool?: string; readonly risk?: string; readonly code?: string; readonly reason?: string }
export function approvalAuditRows(snapshot: SecuritySnapshot | undefined): ApprovalAuditRow[] {
  const out: ApprovalAuditRow[] = []
  for (const e of snapshot?.audit?.events ?? []) { if (typeof e.type === 'string' && e.type.startsWith('approval_')) out.push({ id: e.id, ts: e.ts, type: e.type, memberName: e.memberName, tool: e.tool, risk: e.risk, code: e.code, reason: e.reason }) }
  return out
}

export const SAFETY_ROLE_KEYS: readonly RoleKey[] = ['lead', 'implementer', 'reviewer', 'observer', 'member']
/** Mirrors the host's trusted-prose role mapping. This is a policy projection, never an OS identity. */
export function resolvePolicyRole(role: string | undefined, defaultRole: RoleKey = 'member', unknownRole: RoleKey = 'observer'): { readonly roleKey: RoleKey; readonly matched: 'missing' | 'keyword' | 'exact' | 'unknown' } {
  const raw = typeof role === 'string' ? role.trim().toLowerCase() : ''
  if (raw === '') return { roleKey: defaultRole, matched: 'missing' }
  if ((SAFETY_ROLE_KEYS as readonly string[]).includes(raw)) return { roleKey: raw as RoleKey, matched: 'exact' }
  if (/(^|[^a-z])(lead|captain|orchestrat|coordinator|chief)([^a-z]|$)/.test(raw)) return { roleKey: 'lead', matched: 'keyword' }
  if (/(^|[^a-z])(reviewer?|auditor|auditing|qa|verifier|verification|tester|testing)([^a-z]|$)/.test(raw)) return { roleKey: 'reviewer', matched: 'keyword' }
  if (/(^|[^a-z])(observer?|researcher?|research|analyst|analysis|read[- ]?only)([^a-z]|$)/.test(raw)) return { roleKey: 'observer', matched: 'keyword' }
  if (/(^|[^a-z])(implement(er|or)?|engineer|developer|coder|programmer|builder|devops|platform)([^a-z]|$)/.test(raw)) return { roleKey: 'implementer', matched: 'keyword' }
  return { roleKey: unknownRole, matched: 'unknown' }
}
export interface SafetyMemberLike { readonly id: string; readonly name: string; readonly role?: string; readonly provider?: string; readonly model?: string; readonly initialProvider?: string; readonly initialModel?: string; readonly fallbackActive?: boolean; readonly routeSource?: string }
export interface MemberPolicyProjection { readonly id: string; readonly name: string; readonly declaredRole?: string; readonly roleKey: RoleKey; readonly matched: 'missing' | 'keyword' | 'exact' | 'unknown'; readonly grant?: RoleGrant; readonly provider?: string; readonly model?: string; readonly initialProvider?: string; readonly initialModel?: string; readonly fallbackActive: boolean; readonly routeSource?: string }
export function projectMembers(snapshot: SecuritySnapshot | undefined, members: readonly SafetyMemberLike[]): MemberPolicyProjection[] {
  const policy = snapshot?.hardening?.rolePolicy
  const defaultRole = policy?.defaultRole !== undefined && (SAFETY_ROLE_KEYS as readonly string[]).includes(policy.defaultRole) ? policy.defaultRole : 'member'
  const unknownRole = policy?.unknownRole !== undefined && (SAFETY_ROLE_KEYS as readonly string[]).includes(policy.unknownRole) ? policy.unknownRole : 'observer'
  return members.map(member => {
    const mapped = resolvePolicyRole(member.role, defaultRole, unknownRole)
    const grant = policy?.matrix?.[mapped.roleKey]
    return { ...member, declaredRole: member.role, roleKey: mapped.roleKey, matched: mapped.matched, grant, fallbackActive: member.fallbackActive === true }
  })
}
export function roleMatrixRows(snapshot: SecuritySnapshot | undefined): Array<{ role: RoleKey; grant?: RoleGrant }> { return SAFETY_ROLE_KEYS.map(role => ({ role, grant: snapshot?.hardening?.rolePolicy?.matrix?.[role] })) }
export function toolsGrantText(grant: RoleGrant | undefined, tr: SafetyTranslate): string { if (grant === undefined) return '—'; if (grant.tools === 'all') return tr('safety.grant.all'); return Array.isArray(grant.tools) && grant.tools.length > 0 ? grant.tools.map(risk => riskText(risk, tr)).join(', ') : tr('common.none') }
export function roleEnforced(snapshot: SecuritySnapshot | undefined): boolean { return snapshot?.mode === 'hardened' && snapshot?.hardening?.rolePolicy?.enforced === true }

// Role grants use a closed host vocabulary; unknown values stay visible raw instead of being guessed or silently treated as permissive.
export type SafetyGrantKind = 'filesystem' | 'network' | 'process' | 'secrets'
export function grantLevelText(kind: SafetyGrantKind, value: unknown, tr: SafetyTranslate): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return '—'
  const key = (kind === 'filesystem' ? 'safety.fs.' : kind === 'network' ? 'safety.net.' : kind === 'process' ? 'safety.proc.' : 'safety.secrets.') + raw
  return safetyHasMessage(key) ? tr(key) : raw
}
export function routeSourceText(value: unknown, tr: SafetyTranslate): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return '—'
  const key = 'safety.route.' + raw
  return safetyHasMessage(key) ? tr(key) : raw
}

// Runtime network policy is argument inspection only. Input fields and validation mirror the host's parser.
export interface NetworkDraft { readonly hosts: string; readonly schemes: string; readonly opaque: string }
export const DEFAULT_NETWORK_DRAFT: NetworkDraft = { hosts: '', schemes: 'https', opaque: '' }
export function networkDraftFromPolicy(policy: NetworkPolicyView | null | undefined): NetworkDraft {
  if (policy === undefined || policy === null) return { ...DEFAULT_NETWORK_DRAFT }
  return { hosts: (policy.allowedHosts ?? []).join(', '), schemes: (policy.allowedSchemes ?? ['https']).join(', '), opaque: (policy.allowOpaqueTools ?? []).join(', ') }
}
export function splitList(value: string): string[] { return value.split(/[,\n]+/).map(part => part.trim()).filter(part => part !== '') }
const HOST_ENTRY = /^(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)(?::(\d{1,5}))?$/
const V6_ENTRY = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/
const TOOL_NAME = /^[A-Za-z0-9_.:$\-]{1,96}$/
function validPort(text: string | undefined): boolean { if (text === undefined) return true; const port = Number(text); return Number.isInteger(port) && port >= 1 && port <= 65_535 }
function validHostEntry(raw: string): boolean {
  if (raw.length === 0 || raw.length > 260 || /[\s/\\?#@]/.test(raw) || raw.includes('://')) return false
  const v6 = V6_ENTRY.exec(raw); if (v6 !== null) return (v6[1] ?? '').includes(':') && validPort(v6[2])
  if (IPV4.test(raw)) { const parts = raw.split('.').map(Number); return parts.length === 4 && parts.every(part => part <= 255) }
  const match = HOST_ENTRY.exec(raw); if (match === null || !validPort(match[3])) return false
  const host = match[2] ?? ''; return match[1] === undefined || host.includes('.')
}
export interface NetworkValidation { readonly errors: Partial<Record<keyof NetworkDraft, string>>; readonly policy?: NetworkPolicyInput }
export function validateNetworkDraft(draft: NetworkDraft, tr: SafetyTranslate): NetworkValidation {
  const errors: Partial<Record<keyof NetworkDraft, string>> = {}
  const hostsRaw = splitList(draft.hosts).map(entry => entry.toLowerCase())
  if (hostsRaw.length > 200) errors.hosts = tr('safety.netcfg.validation.tooManyHosts')
  else { const bad = hostsRaw.find(entry => !validHostEntry(entry)); if (bad !== undefined) errors.hosts = tr('safety.netcfg.validation.host') }
  const schemesRaw = splitList(draft.schemes).map(entry => entry.toLowerCase())
  const badScheme = schemesRaw.find(entry => entry !== 'https' && entry !== 'http')
  if (badScheme !== undefined || schemesRaw.some(entry => entry.length > 20)) errors.schemes = tr('safety.netcfg.validation.schemes')
  const opaqueRaw = splitList(draft.opaque)
  if (opaqueRaw.length > 64) errors.opaque = tr('safety.netcfg.validation.tooManyOpaque')
  else if (opaqueRaw.some(entry => !TOOL_NAME.test(entry))) errors.opaque = tr('safety.netcfg.validation.opaque')
  if (Object.keys(errors).length > 0) return { errors }
  return { errors, policy: { allowedHosts: [...new Set(hostsRaw)], allowedSchemes: [...new Set(schemesRaw)], allowOpaqueTools: [...new Set(opaqueRaw)] } }
}

export const SECRET_PROVIDERS = ['env', 'host', 'vault', 'opaque'] as const
export type SecretProvider = typeof SECRET_PROVIDERS[number]
/** Host locator shapes; the host additionally rejects anything that looks like plaintext credential material. */
export function secretLocatorProblem(provider: SecretProvider, reference: string): 'name' | 'reference' | 'format' | 'plaintext' | undefined {
  if (reference.length < 3 || reference.length > 240) return 'reference'
  if (/\s/.test(reference) || reference.includes('=')) return 'plaintext'
  if (/(?:sk-|ghp_|gho_|github_pat_|xox[baprs]-|AKIA|ASIA|npm_|glpat-|AIza)[A-Za-z0-9_-]{6,}/.test(reference)) return 'plaintext'
  if (/[A-Za-z0-9+/_-]{40,}/.test(reference.replace(/\s+/g, ''))) return 'plaintext'
  const patterns: Record<SecretProvider, RegExp> = { env: /^[A-Z][A-Z0-9_]{1,127}$/, host: /^host:\/\/[a-z][a-z0-9-]{0,31}\/[A-Za-z0-9_.:@/-]{1,180}$/, vault: /^vault:\/\/[a-z0-9][a-z0-9.-]{0,62}\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]{1,128}#[A-Za-z0-9_.-]{1,64}$/, opaque: /^ref:\/\/[A-Za-z0-9][A-Za-z0-9_.:/-]{2,180}$/ }
  return patterns[provider].test(reference) ? undefined : 'format'
}
export interface RegisterReferenceDraft { readonly name: string; readonly provider: string; readonly reference: string }
export function validateRegisterDraft(draft: RegisterReferenceDraft, tr: SafetyTranslate): { readonly errors: Partial<Record<keyof RegisterReferenceDraft, string>>; readonly request?: { readonly name: string; readonly provider: SecretProvider; readonly reference: string } } {
  const errors: Partial<Record<keyof RegisterReferenceDraft, string>> = {}
  const name = draft.name.trim(); const reference = draft.reference.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) errors.name = tr('safety.sec.validation.nameFormat')
  if (!(SECRET_PROVIDERS as readonly string[]).includes(draft.provider)) errors.provider = tr('safety.error.invalid_request')
  else { const problem = secretLocatorProblem(draft.provider as SecretProvider, reference); if (problem === 'plaintext') errors.reference = tr('safety.sec.validation.referencePlaintext'); else if (problem !== undefined) errors.reference = tr('safety.sec.validation.referenceFormat') }
  if (Object.keys(errors).length > 0) return { errors }
  return { errors, request: { name, provider: draft.provider as SecretProvider, reference } }
}
export interface IssueLeaseDraft { readonly secretId: string; readonly agentId: string; readonly taskId: string; readonly ttlSeconds: string; readonly maxUses: string }
export const DEFAULT_LEASE_DRAFT: IssueLeaseDraft = { secretId: '', agentId: '', taskId: '', ttlSeconds: '300', maxUses: '1' }
export function validateLeaseDraft(draft: IssueLeaseDraft, tr: SafetyTranslate): { readonly errors: Partial<Record<keyof IssueLeaseDraft, string>>; readonly request?: { readonly secretId: string; readonly agentId: string; readonly taskId?: string; readonly ttlMs: number; readonly maxUses: number } } {
  const errors: Partial<Record<keyof IssueLeaseDraft, string>> = {}
  if (draft.secretId.trim() === '') errors.secretId = tr('safety.sec.validation.secret')
  if (draft.agentId.trim() === '') errors.agentId = tr('safety.sec.validation.agent')
  const ttl = Number(draft.ttlSeconds); if (draft.ttlSeconds.trim() === '' || !Number.isInteger(ttl) || ttl < 1 || ttl > 86400) errors.ttlSeconds = tr('safety.sec.validation.ttl')
  const uses = Number(draft.maxUses); if (draft.maxUses.trim() === '' || !Number.isInteger(uses) || uses < 1 || uses > 1000) errors.maxUses = tr('safety.sec.validation.maxUses')
  if (draft.taskId.trim().length > 200) errors.taskId = tr('safety.sec.validation.tooLong')
  if (Object.keys(errors).length > 0) return { errors }
  return { errors, request: { secretId: draft.secretId, agentId: draft.agentId, ttlMs: ttl * 1000, maxUses: uses, ...(draft.taskId.trim() === '' ? {} : { taskId: draft.taskId.trim() }) } }
}

export const MAX_AUDIT_EXPORT_LIMIT = 500
export function parseAuditLimit(value: string): number | undefined | null { const trimmed = value.trim(); if (trimmed === '') return undefined; if (!/^\d+$/.test(trimmed)) return null; const n = Number(trimmed); return Number.isSafeInteger(n) && n >= 1 && n <= MAX_AUDIT_EXPORT_LIMIT ? n : null }
export function parseAuditBundle(text: string): { readonly audit?: ExportedSecurityAudit; readonly error?: 'invalidJson' | 'notExport' } {
  let parsed: unknown; try { parsed = JSON.parse(text) } catch { return { error: 'invalidJson' } }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: 'notExport' }
  const obj = parsed as Record<string, unknown>; if (typeof obj.schema !== 'string' || !obj.schema.includes('security-audit-export') || !Array.isArray(obj.events)) return { error: 'notExport' }
  return { audit: parsed as ExportedSecurityAudit }
}
export function parseTrustedHead(seqText: string, hashText: string): { readonly head?: AuditHead; readonly error?: boolean } {
  const seqRaw = seqText.trim(); const hash = hashText.trim()
  if (seqRaw === '' && hash === '') return {}
  if (!/^\d+$/.test(seqRaw) || !/^[a-fA-F0-9]{16,128}$/.test(hash)) return { error: true }
  const seq = Number(seqRaw); if (!Number.isSafeInteger(seq)) return { error: true }
  return { head: { seq, hash: hash.toLowerCase() } }
}
export function verificationSummary(result: AuditVerificationResult | undefined): { readonly ok: boolean; readonly records: number; readonly headSeq?: number; readonly headHash?: string } { return { ok: result?.ok === true, records: typeof result?.records === 'number' ? result.records : 0, headSeq: typeof result?.head?.seq === 'number' ? result.head.seq : undefined, headHash: typeof result?.head?.hash === 'string' ? result.head.hash : undefined } }
export function auditComparisonKey(audit: ExportedSecurityAudit | undefined): string { if (audit === undefined) return ''; try { return JSON.stringify(audit) } catch { const v = verificationSummary(audit.localVerification as AuditVerificationResult | undefined); return [audit.exportedAt, audit.events.length, audit.stored ?? '', v.headSeq ?? '', v.headHash ?? ''].join('|') } }

export function parseIntegerField(value: string, opts: { readonly min?: number; readonly max?: number; readonly allowZero?: boolean } = {}): number | undefined { const text = value.trim(); if (!/^\d+$/.test(text)) return undefined; const n = Number(text); if (!Number.isSafeInteger(n)) return undefined; if (opts.allowZero === false && n === 0) return undefined; if (opts.min !== undefined && n < opts.min) return undefined; if (opts.max !== undefined && n > opts.max) return undefined; return n }
export interface EstimateDraft { readonly requestId: string; readonly model: string; readonly projectId: string; readonly memberId: string; readonly input: string; readonly output: string; readonly cacheRead: string; readonly cacheWrite: string }
export const DEFAULT_ESTIMATE_DRAFT: EstimateDraft = { requestId: '', model: '', projectId: '', memberId: '', input: '', output: '', cacheRead: '0', cacheWrite: '0' }
const REQUEST_ID = /^[A-Za-z0-9._:/+=@-]+$/
export function validateEstimateDraft(draft: EstimateDraft, tr: SafetyTranslate): { readonly errors: Partial<Record<keyof EstimateDraft, string>>; readonly input?: { readonly request_id: string; readonly model: string; readonly tokens: { readonly input: number; readonly output: number; readonly cacheRead?: number; readonly cacheWrite?: number }; readonly project_id?: string; readonly member_id?: string } } {
  const errors: Partial<Record<keyof EstimateDraft, string>> = {}
  const requestId = draft.requestId.trim(); const model = draft.model.trim()
  if (requestId.length === 0 || requestId.length > 200 || /[\s\u0000-\u001f\u007f]/.test(requestId)) errors.requestId = tr('safety.cost.estimate.validation.id')
  else if (!REQUEST_ID.test(requestId)) errors.requestId = tr('safety.cost.estimate.validation.requestIdPattern')
  if (model.length === 0 || model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) errors.model = tr('safety.cost.estimate.validation.model')
  const input = parseIntegerField(draft.input); const output = parseIntegerField(draft.output)
  if (input === undefined || output === undefined || input + output <= 0) errors.input = tr('safety.cost.estimate.validation.tokens')
  const cacheRead = parseIntegerField(draft.cacheRead === '' ? '0' : draft.cacheRead); const cacheWrite = parseIntegerField(draft.cacheWrite === '' ? '0' : draft.cacheWrite)
  if (cacheRead === undefined || cacheWrite === undefined) errors.cacheRead = tr('safety.cost.estimate.validation.cache')
  const projectId = draft.projectId.trim(); const memberId = draft.memberId.trim()
  if (projectId.length > 200 || memberId.length > 200 || /[\u0000-\u001f\u007f]/.test(projectId + memberId)) errors.projectId = tr('safety.cost.estimate.validation.optionalId')
  if (Object.keys(errors).length > 0) return { errors }
  return { errors, input: { request_id: requestId, model, tokens: { input: input as number, output: output as number, ...(cacheRead !== undefined && cacheRead > 0 ? { cacheRead } : {}), ...(cacheWrite !== undefined && cacheWrite > 0 ? { cacheWrite } : {}) }, ...(projectId === '' ? {} : { project_id: projectId }), ...(memberId === '' ? {} : { member_id: memberId }) } }
}
export interface PreflightDraft { readonly teamId: string; readonly model: string; readonly projectId: string; readonly memberId: string; readonly input: string; readonly output: string; readonly cacheRead: string; readonly cacheWrite: string }
export function validatePreflightDraft(draft: PreflightDraft, tr: SafetyTranslate): { readonly errors: Partial<Record<keyof PreflightDraft, string>>; readonly input?: { readonly teamId: string; readonly model: string; readonly project_id?: string; readonly member_id?: string; readonly request_tokens?: { readonly input: number; readonly output: number; readonly cacheRead?: number; readonly cacheWrite?: number } } } {
  const errors: Partial<Record<keyof PreflightDraft, string>> = {}
  const teamId = draft.teamId.trim(); const model = draft.model.trim()
  if (teamId === '') errors.teamId = tr('safety.error.invalid_request')
  if (model.length === 0 || model.length > 200) errors.model = tr('safety.cost.preflight.validation.model')
  const optional = draft.input.trim() === '' && draft.output.trim() === '' && draft.cacheRead.trim() === '' && draft.cacheWrite.trim() === ''
  let tokens: { readonly input: number; readonly output: number; readonly cacheRead?: number; readonly cacheWrite?: number } | undefined
  if (!optional) {
    const input = parseIntegerField(draft.input === '' ? '0' : draft.input); const output = parseIntegerField(draft.output === '' ? '0' : draft.output)
    if (input === undefined || output === undefined || input + output <= 0) errors.input = tr('safety.cost.preflight.validation.tokens')
    const cacheRead = parseIntegerField(draft.cacheRead === '' ? '0' : draft.cacheRead); const cacheWrite = parseIntegerField(draft.cacheWrite === '' ? '0' : draft.cacheWrite)
    if (cacheRead === undefined || cacheWrite === undefined) errors.cacheRead = tr('safety.cost.preflight.validation.cache')
    if (input !== undefined && output !== undefined && cacheRead !== undefined && cacheWrite !== undefined) tokens = { input, output, ...(cacheRead > 0 ? { cacheRead } : {}), ...(cacheWrite > 0 ? { cacheWrite } : {}) }
  }
  const projectId = draft.projectId.trim(); const memberId = draft.memberId.trim()
  if (projectId.length > 200 || memberId.length > 200) errors.projectId = tr('safety.cost.estimate.validation.optionalId')
  if (Object.keys(errors).length > 0) return { errors }
  return { errors, input: { teamId, model, ...(projectId === '' ? {} : { project_id: projectId }), ...(memberId === '' ? {} : { member_id: memberId }), ...(tokens === undefined ? {} : { request_tokens: tokens }) } }
}
export function preflightView(response: UsagePreflightResponse | undefined): { readonly available: boolean; readonly advisory: boolean; readonly hardGate: boolean; readonly verdict: string; readonly reasons: readonly { readonly code?: string; readonly scope?: string | null; readonly scopeId?: string | null; readonly ruleId?: string | null; readonly message?: string }[]; readonly decision?: NonNullable<UsagePreflightResponse['decision']>; readonly code?: string; readonly reason?: string } {
  if (response === undefined) return { available: false, advisory: true, hardGate: false, verdict: 'block', reasons: [] }
  if (response.available !== true || response.decision === undefined) return { available: false, advisory: response.advisory !== false, hardGate: response.hardGate === true, verdict: response.verdict ?? 'block', reasons: [], code: response.code, reason: response.reason }
  const d = response.decision; return { available: true, advisory: response.advisory !== false, hardGate: response.hardGate === true, verdict: d.verdict ?? 'block', reasons: d.reasons ?? [], decision: d, code: response.code }
}
export function preflightVerdictText(verdict: string | undefined, tr: SafetyTranslate): string { return verdict === 'allow' ? tr('safety.cost.preflight.allow') : verdict === 'warn' ? tr('safety.cost.preflight.warn') : tr('safety.cost.preflight.block') }
export function reasonLabel(code: unknown, tr: SafetyTranslate, fallback?: unknown): string { const raw = normalizeSafetyCode(typeof code === 'string' ? code : ''); const key = 'safety.cost.reason.' + raw; return raw !== '' && safetyHasMessage(key) ? tr(key) : safetyRaw(fallback ?? code) }
export function scopeHeadroomText(maxTokens: unknown, maxCost: unknown, locale: string | undefined | null): { readonly tokens: string; readonly cost: string } { return { tokens: typeof maxTokens === 'number' && Number.isFinite(maxTokens) ? safetyInt(maxTokens, locale) : '∞', cost: typeof maxCost === 'number' && Number.isFinite(maxCost) ? safetyCostText(maxCost, locale) : typeof maxCost === 'string' && maxCost.trim() !== '' ? safetyCostText(maxCost, locale) : '∞' } }
export function usageStateText(state: unknown): 'ok' | 'warning' | 'exhausted' | 'unknown' { return state === 'ok' || state === 'warning' || state === 'exhausted' ? state : 'unknown' }
export function forecastGroups(forecast: UsageForecastView | undefined): Array<{ dimension: 'member' | 'team' | 'project' | 'day'; buckets: readonly ForecastBucketView[] }> { const groups = forecast?.groups; if (groups === undefined) return []; return (['member', 'team', 'project', 'day'] as const).map(dimension => ({ dimension, buckets: groups[dimension] ?? [] })) }
export function reportCostCaption(report: UsageReportView | undefined, tr: SafetyTranslate): string { const notice = report?.costNotice; return typeof notice === 'string' && notice.trim() !== '' ? notice.trim() : tr('safety.cost.notBilled') }
