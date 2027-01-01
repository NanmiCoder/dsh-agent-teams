/** Typed, read-only-first client for AgentTeams runtime operations and security snapshots. */
import type { AgentTeamsTranslate } from './locales.ts'
import type { AgentTeamsLocaleKey } from './locales.ts'
import { redactSensitiveText } from './member-observability.ts'

export const OPERATIONS_ROUTE = '/plugins/dsh-agent-teams/operations'
export const SECURITY_ROUTE = '/plugins/dsh-agent-teams/security'
export const OPERATIONS_POLL_MS = 5_000
export const SECURITY_POLL_MS = 10_000
export const INTEGRATION_TARGET_MAX_LENGTH = 256

export type BudgetReason = 'token' | 'cost' | 'wall' | 'stalled'
export type BudgetState = 'ok' | 'warning' | 'exhausted'
export type MemberPhase = 'active' | 'completed' | 'failed' | 'cancelled'
export type OperationsErrorCode = string

export interface BudgetLimits {
  readonly maxTokens: number | null
  readonly maxCostUsd: number | null
  readonly maxWallTimeMs: number | null
  readonly stallTimeoutMs: number | null
  readonly stallGraceMs: number
  readonly warningRatio: number
}

export interface BudgetCost {
  readonly kind: 'estimate'
  readonly estimatedUsd: number | null
  readonly exactUsd: string | null
  readonly limitUsd: number | null
  readonly complete: boolean
  readonly unpricedTokens: number
}

export interface BudgetUsage {
  readonly totalTokens: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly models: readonly { readonly model: string; readonly totalTokens: number }[]
  readonly eventCount: number
  readonly duplicateEventsIgnored: number
  readonly lastModel: string | null
}

export interface BudgetTiming {
  readonly startedAtMs: number
  readonly observedAtMs: number
  readonly wallTimeMs: number
  readonly lastProgressAtMs: number
  readonly sinceLastProgressMs: number
  readonly lastHeartbeatAtMs: number | null
  readonly sinceLastHeartbeatMs: number | null
  readonly terminalAtMs: number | null
}

export interface MemberBudgetRecord {
  readonly memberId: string
  readonly taskId: string | null
  readonly phase: MemberPhase
  readonly terminal: boolean
  readonly epoch: number
  readonly state: BudgetState
  readonly reasons: readonly BudgetReason[]
  readonly exhaustedReasons: readonly BudgetReason[]
  readonly warningReasons: readonly BudgetReason[]
  readonly budget: BudgetLimits
  readonly usage: BudgetUsage
  readonly cost: BudgetCost
  readonly timing: BudgetTiming
}

export interface BudgetStopProposal {
  readonly id: string
  readonly memberId: string
  readonly taskId: string | null
  readonly reasons: readonly BudgetReason[]
  readonly proposedAtMs: number
}

export interface BudgetActionError { readonly id: string; readonly message: string }

export interface BudgetEnforcement {
  readonly intervalMs: number
  readonly lastTickAtMs: number | null
  readonly lastTickError: string | null
  readonly executedActionIds: readonly string[]
  readonly actionErrors: readonly BudgetActionError[]
}

export interface BudgetsSnapshot {
  readonly configured: boolean
  readonly generatedAtMs: number
  readonly nowMs: number
  readonly members: readonly MemberBudgetRecord[]
  readonly proposals: readonly BudgetStopProposal[]
  readonly summary: { readonly ok: number; readonly warning: number; readonly exhausted: number; readonly terminal: number }
  readonly enforcement: BudgetEnforcement
}

export type WorktreeRecordState = 'provisioning' | 'ready' | 'failed' | 'cleanup_pending' | 'removed'
export interface WorktreeIntegrationRecord {
  readonly at: string
  readonly targetBranch: string
  readonly previousTargetCommit: string
  readonly sourceCommit: string
  readonly newTargetCommit: string
  readonly strategy: 'fast_forward' | 'merge'
}
export interface WorktreeRecordView {
  readonly id: string
  readonly memberId: string
  readonly name: string | null
  readonly taskId: string | null
  readonly branch: string
  readonly baseCommit: string
  readonly headCommit: string | null
  readonly state: WorktreeRecordState
  readonly createdAt: string
  readonly updatedAt: string
  readonly integrations: readonly WorktreeIntegrationRecord[]
  readonly lastError: string | null
}
export interface WorktreeFileChangeView {
  readonly path: string
  readonly staged: boolean
  readonly unstaged: boolean
  readonly untracked: boolean
  readonly conflicted: boolean
}
export interface WorktreeStatusView {
  readonly worktreeId: string
  readonly branch: string
  readonly headCommit: string
  readonly aheadOfBase: number
  readonly clean: boolean
  readonly stagedCount: number
  readonly unstagedCount: number
  readonly untrackedCount: number
  readonly conflicted: readonly string[]
  readonly changedFiles: readonly string[]
  readonly changes: readonly WorktreeFileChangeView[]
}
export interface WorktreeEntryView {
  readonly record: WorktreeRecordView
  readonly memberName: string
  readonly status: WorktreeStatusView | null
  readonly statusErrorCode: string | null
}
export interface WorktreeRecoveryView {
  readonly checkedAt: string
  readonly entries: number
  readonly issues: number
}
export interface WorktreesSnapshot {
  readonly enabled: boolean
  readonly enabledInRepository: boolean
  readonly selection: 'all' | 'explicit' | 'disabled'
  readonly selectedMembers: readonly string[]
  readonly entries: readonly WorktreeEntryView[]
  readonly recovery: WorktreeRecoveryView | null
}
export interface OperationsSnapshot {
  readonly version: 1
  readonly teamId: string
  readonly generatedAtMs: number
  readonly budgets: BudgetsSnapshot
  readonly worktrees: WorktreesSnapshot
}

export type IntegrationPlanStatus = 'up_to_date' | 'fast_forward' | 'merge' | 'conflict'
export type IntegrationBlockReason = 'target_checked_out' | 'conflict'
export interface IntegrationPlanView {
  readonly worktreeId: string
  readonly memberId: string
  readonly sourceBranch: string
  readonly sourceRef: string
  readonly sourceCommit: string
  readonly targetBranch: string
  readonly targetRef: string
  readonly targetCommit: string
  readonly targetCheckedOut: boolean
  readonly status: IntegrationPlanStatus
  readonly conflicts: readonly string[]
  readonly fastForwardCommit: string | null
  readonly applicable: boolean
  readonly reason?: IntegrationBlockReason
}
export interface IntegrationResultView extends IntegrationPlanView {
  readonly applied: boolean
  readonly previousTargetCommit: string
  readonly newTargetCommit?: string
  readonly strategy?: 'fast_forward' | 'merge'
}

export type AuditEventType = 'tool_attempt' | 'tool_allowed' | 'tool_failed' | 'tool_denied' | 'approval_requested' | 'approval_allowed' | 'approval_rejected' | 'approval_cancelled' | 'approval_unavailable'
export type AuditRisk = 'read_only' | 'coordination' | 'shell' | 'filesystem_write' | 'network' | 'code_execution' | 'unknown'
/** Metadata-only projection of a host audit record. Identifiers and unknown fields are deliberately dropped. */
export interface AuditEventView {
  readonly ts: string
  readonly type: AuditEventType
  readonly mode: 'standard' | 'hardened' | null
  readonly memberName: string
  readonly tool: string
  readonly risk: AuditRisk | null
  readonly approvalRequired: boolean | null
  readonly code: string
  readonly reason: string
}
export interface SandboxView {
  readonly status: 'available' | 'unavailable' | 'error'
  readonly runner: string
  readonly enforcement: 'full' | 'partial' | null
  readonly sandboxServiceMounted: boolean
  readonly sandboxPolicyServiceMounted: boolean
  readonly filesystemConfinementAvailable: boolean
  readonly shellConfinementAvailable: boolean
  readonly configuredMemberMode: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly guarantees: string
  readonly note: string
}
export interface SecurityAuditView {
  readonly retention: string
  readonly events: readonly AuditEventView[]
  readonly stored: number
  readonly truncated: boolean
  readonly teamOnly: true
}
export interface SecuritySnapshotView {
  readonly ok: true
  readonly mode: 'standard' | 'hardened'
  readonly hardened: boolean
  readonly sandbox: SandboxView
  readonly audit: SecurityAuditView
  readonly limitations: readonly string[]
}

/** Typed failure without raw server prose; only a bounded machine code and HTTP status cross the UI boundary. */
export class OperationsRequestError extends Error {
  readonly code: OperationsErrorCode
  readonly status?: number
  constructor(code: OperationsErrorCode, status?: number) {
    super(code)
    this.name = 'OperationsRequestError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

type FetchImpl = typeof fetch
type JsonRecord = Record<string, unknown>
const BUDGET_REASONS: readonly BudgetReason[] = ['token', 'cost', 'wall', 'stalled']
const BUDGET_STATES: readonly BudgetState[] = ['ok', 'warning', 'exhausted']
const MEMBER_PHASES: readonly MemberPhase[] = ['active', 'completed', 'failed', 'cancelled']
const WORKTREE_STATES: readonly WorktreeRecordState[] = ['provisioning', 'ready', 'failed', 'cleanup_pending', 'removed']
const PLAN_STATUSES: readonly IntegrationPlanStatus[] = ['up_to_date', 'fast_forward', 'merge', 'conflict']
const PLAN_REASONS: readonly IntegrationBlockReason[] = ['target_checked_out', 'conflict']
const AUDIT_TYPES: readonly AuditEventType[] = ['tool_attempt', 'tool_allowed', 'tool_failed', 'tool_denied', 'approval_requested', 'approval_allowed', 'approval_rejected', 'approval_cancelled', 'approval_unavailable']
const RISKS: readonly AuditRisk[] = ['read_only', 'coordination', 'shell', 'filesystem_write', 'network', 'code_execution', 'unknown']
const SANDBOX_MODES: readonly SandboxView['configuredMemberMode'][] = ['read-only', 'workspace-write', 'danger-full-access']
const ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/

function fail(): never { throw new OperationsRequestError('invalid_response') }
function isRecord(value: unknown): value is JsonRecord { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function record(value: unknown): JsonRecord { if (!isRecord(value)) fail(); return value }
function text(value: unknown, max = 512): string { if (typeof value !== 'string') fail(); return redactSensitiveText(value, max) }
function strictText(value: unknown): string { if (typeof value !== 'string') fail(); return value }
function boolean(value: unknown): boolean { if (typeof value !== 'boolean') fail(); return value }
function finite(value: unknown): number { if (typeof value !== 'number' || !Number.isFinite(value)) fail(); return value }
function nonNegative(value: unknown): number { const n = finite(value); if (n < 0) fail(); return n }
function nullableNumber(value: unknown): number | null { return value === null ? null : nonNegative(value) }
function nullableString(value: unknown): string | null { return value === null ? null : strictText(value) }
function list(value: unknown): unknown[] { if (!Array.isArray(value)) fail(); return value }
function strings(value: unknown, max = 512): string[] { return list(value).map(item => text(item, max)) }
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T { if (typeof value !== 'string' || !allowed.includes(value as T)) fail(); return value as T }
function reasons(value: unknown): BudgetReason[] {
  const result: BudgetReason[] = []
  for (const item of list(value)) { const reason = oneOf(item, BUDGET_REASONS); if (!result.includes(reason)) result.push(reason) }
  return result
}
function safeCode(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return ERROR_CODE_PATTERN.test(trimmed) ? trimmed : null
}
function optionalRedacted(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const cleaned = redactSensitiveText(value, max)
  return cleaned === '' ? null : cleaned
}

function parseLimits(raw: unknown): BudgetLimits {
  const r = record(raw)
  const warningRatio = finite(r['warningRatio'])
  if (warningRatio <= 0 || warningRatio >= 1) fail()
  return {
    maxTokens: nullableNumber(r['maxTokens']), maxCostUsd: nullableNumber(r['maxCostUsd']),
    maxWallTimeMs: nullableNumber(r['maxWallTimeMs']), stallTimeoutMs: nullableNumber(r['stallTimeoutMs']),
    stallGraceMs: nonNegative(r['stallGraceMs']), warningRatio,
  }
}
function parseUsage(raw: unknown): BudgetUsage {
  const r = record(raw)
  const categories = record(r['tokensByCategory'])
  const byModelRaw = record(r['byModel'])
  const models = Object.entries(byModelRaw).map(([model, value]) => ({ model: redactSensitiveText(model, 120), totalTokens: nonNegative(record(value)['totalTokens']) }))
  const lastModel = r['lastModel'] === null ? null : redactSensitiveText(strictText(r['lastModel']), 120)
  return {
    totalTokens: nonNegative(r['totalTokens']), inputTokens: nonNegative(categories['input']), outputTokens: nonNegative(categories['output']),
    cacheReadTokens: nonNegative(categories['cacheRead']), cacheWriteTokens: nonNegative(categories['cacheWrite']), models,
    eventCount: nonNegative(r['eventCount']), duplicateEventsIgnored: nonNegative(r['duplicateEventsIgnored']), lastModel,
  }
}
function parseCost(raw: unknown): BudgetCost {
  const r = record(raw)
  if (r['kind'] !== 'estimate') fail()
  const estimatedUsd = nullableNumber(r['estimatedUsd'])
  const exactRaw = r['exactUsd'] === null ? null : strictText(r['exactUsd'])
  const exactUsd = exactRaw !== null && /^\d+(?:\.\d+)?$/.test(exactRaw) && exactRaw.length <= 48 ? exactRaw : null
  return {
    kind: 'estimate', estimatedUsd, exactUsd: estimatedUsd === null ? null : exactUsd,
    limitUsd: nullableNumber(r['limitUsd']), complete: boolean(r['complete']), unpricedTokens: nonNegative(r['unpricedTokens']),
  }
}
function parseTiming(raw: unknown): BudgetTiming {
  const r = record(raw)
  return {
    startedAtMs: finite(r['startedAtMs']), observedAtMs: finite(r['observedAtMs']), wallTimeMs: nonNegative(r['wallTimeMs']),
    lastProgressAtMs: finite(r['lastProgressAtMs']), sinceLastProgressMs: nonNegative(r['sinceLastProgressMs']),
    lastHeartbeatAtMs: r['lastHeartbeatAtMs'] === null ? null : finite(r['lastHeartbeatAtMs']),
    sinceLastHeartbeatMs: nullableNumber(r['sinceLastHeartbeatMs']), terminalAtMs: r['terminalAtMs'] === null ? null : finite(r['terminalAtMs']),
  }
}
function parseBudgets(raw: unknown): BudgetsSnapshot {
  const r = record(raw)
  const governance = record(r['governance'])
  const summary = record(governance['summary'])
  const enforcement = record(r['enforcement'])
  const members = list(governance['members']).map((item): MemberBudgetRecord => {
    const m = record(item)
    return {
      memberId: strictText(m['memberId']), taskId: nullableString(m['taskId']), phase: oneOf(m['phase'], MEMBER_PHASES),
      terminal: boolean(m['terminal']), epoch: nonNegative(m['epoch']), state: oneOf(m['state'], BUDGET_STATES),
      reasons: reasons(m['reasons']), exhaustedReasons: reasons(m['exhaustedReasons']), warningReasons: reasons(m['warningReasons']),
      budget: parseLimits(m['budget']), usage: parseUsage(m['usage']), cost: parseCost(m['cost']), timing: parseTiming(m['timing']),
    }
  })
  const proposals = list(governance['actions']).map((item): BudgetStopProposal => {
    const a = record(item)
    if (a['kind'] !== 'stop_member' || a['scope'] !== 'member') fail()
    const target = record(a['target'])
    return { id: strictText(a['id']), memberId: strictText(target['memberId']), taskId: nullableString(target['taskId']), reasons: reasons(a['reasons']), proposedAtMs: finite(a['proposedAtMs']) }
  })
  const actionErrorsRaw = record(enforcement['actionErrors'])
  const actionErrors = Object.entries(actionErrorsRaw).map(([id, message]): BudgetActionError => {
    if (typeof message !== 'string') fail()
    return { id: redactSensitiveText(id, 160), message: redactSensitiveText(message, 240) }
  })
  return {
    configured: boolean(r['configured']), generatedAtMs: finite(r['generatedAtMs']), nowMs: finite(governance['nowMs']), members, proposals,
    summary: { ok: nonNegative(summary['ok']), warning: nonNegative(summary['warning']), exhausted: nonNegative(summary['exhausted']), terminal: nonNegative(summary['terminal']) },
    enforcement: {
      intervalMs: nonNegative(enforcement['intervalMs']), lastTickAtMs: enforcement['lastTickAtMs'] === undefined ? null : finite(enforcement['lastTickAtMs']),
      lastTickError: optionalRedacted(enforcement['lastTickError'], 240), executedActionIds: list(enforcement['executedActionIds']).map(item => strictText(item)), actionErrors,
    },
  }
}

function parseRecord(raw: unknown): WorktreeRecordView {
  const r = record(raw)
  const integrations = list(r['integrations']).map((item): WorktreeIntegrationRecord => {
    const i = record(item)
    return {
      at: strictText(i['at']), targetBranch: text(i['targetBranch'], 256), previousTargetCommit: text(i['previousTargetCommit'], 128),
      sourceCommit: text(i['sourceCommit'], 128), newTargetCommit: text(i['newTargetCommit'], 128), strategy: oneOf(i['strategy'], ['fast_forward', 'merge'] as const),
    }
  })
  return {
    id: strictText(r['id']), memberId: strictText(r['memberId']), name: r['name'] === undefined ? null : text(r['name'], 160),
    taskId: r['taskId'] === undefined ? null : text(r['taskId'], 160), branch: text(r['branch'], 256), baseCommit: text(r['baseCommit'], 128),
    headCommit: r['headCommit'] === null ? null : text(r['headCommit'], 128), state: oneOf(r['state'], WORKTREE_STATES),
    createdAt: strictText(r['createdAt']), updatedAt: strictText(r['updatedAt']), integrations,
    lastError: r['lastError'] === undefined ? null : optionalRedacted(r['lastError'], 240),
  }
}
function parseWorktreeStatus(raw: unknown): WorktreeStatusView {
  const r = record(raw)
  const changes = list(r['changes']).map((item): WorktreeFileChangeView => {
    const c = record(item)
    return { path: text(c['path'], 512), staged: boolean(c['staged']), unstaged: boolean(c['unstaged']), untracked: boolean(c['untracked']), conflicted: boolean(c['conflicted']) }
  })
  return {
    worktreeId: strictText(r['worktreeId']), branch: text(r['branch'], 256), headCommit: text(r['headCommit'], 128), aheadOfBase: nonNegative(r['aheadOfBase']),
    clean: boolean(r['clean']), stagedCount: list(r['staged']).length, unstagedCount: list(r['unstaged']).length, untrackedCount: list(r['untracked']).length,
    conflicted: strings(r['conflicted'], 512), changedFiles: strings(r['changedFiles'], 512), changes,
  }
}
function parseWorktrees(raw: unknown): WorktreesSnapshot {
  const r = record(raw)
  const entries = list(r['entries']).map((item): WorktreeEntryView => {
    const e = record(item)
    const status = e['status'] === null ? null : parseWorktreeStatus(e['status'])
    let statusErrorCode: string | null = null
    if (e['statusError'] !== undefined) { const statusError = record(e['statusError']); statusErrorCode = safeCode(statusError['code']) ?? 'unknown_error' }
    return { record: parseRecord(e['record']), memberName: text(e['memberName'], 120), status, statusErrorCode }
  })
  let recovery: WorktreeRecoveryView | null = null
  if (r['recovery'] !== null && r['recovery'] !== undefined) {
    const rec = record(r['recovery'])
    const recEntries = list(rec['entries']).map(record)
    recovery = { checkedAt: strictText(rec['checkedAt']), entries: recEntries.length, issues: recEntries.reduce((sum, entry) => sum + (Array.isArray(entry['issues']) ? entry['issues'].length : 0), 0) }
  }
  const selection = oneOf(r['selection'], ['all', 'explicit', 'disabled'] as const)
  const enabled = boolean(r['enabled'])
  return { enabled, enabledInRepository: boolean(r['enabledInRepository']), selection, selectedMembers: list(r['selectedMembers']).map(item => text(item, 120)), entries, recovery }
}

export function parseOperationsSnapshot(raw: unknown): OperationsSnapshot {
  const r = record(raw)
  if (r['version'] !== 1) fail()
  return { version: 1, teamId: strictText(r['teamId']), generatedAtMs: finite(r['generatedAtMs']), budgets: parseBudgets(r['budgets']), worktrees: parseWorktrees(r['worktrees']) }
}

function parseIntegrationPlan(raw: unknown): IntegrationPlanView {
  const r = record(raw)
  const reason = r['reason'] === undefined ? undefined : oneOf(r['reason'], PLAN_REASONS)
  const plan: IntegrationPlanView = {
    worktreeId: strictText(r['worktreeId']), memberId: strictText(r['memberId']), sourceBranch: text(r['sourceBranch'], 256), sourceRef: text(r['sourceRef'], 320),
    sourceCommit: text(r['sourceCommit'], 128), targetBranch: text(r['targetBranch'], 256), targetRef: text(r['targetRef'], 320), targetCommit: text(r['targetCommit'], 128),
    targetCheckedOut: boolean(r['targetCheckedOut']), status: oneOf(r['status'], PLAN_STATUSES), conflicts: strings(r['conflicts'], 512),
    fastForwardCommit: r['fastForwardCommit'] === null ? null : text(r['fastForwardCommit'], 128), applicable: boolean(r['applicable']),
    ...(reason === undefined ? {} : { reason }),
  }
  if (plan.applicable && reason !== undefined) fail()
  if (!plan.applicable && reason === undefined) fail()
  if (plan.targetCheckedOut && plan.status !== 'up_to_date' && plan.applicable) fail()
  return plan
}
function parseIntegrationResult(raw: unknown, expected: IntegrationPlanView): IntegrationResultView {
  const r = record(raw)
  const plan = parseIntegrationPlan(r)
  const applied = boolean(r['applied'])
  const previousTargetCommit = text(r['previousTargetCommit'], 128)
  if (plan.worktreeId !== expected.worktreeId || plan.targetBranch !== expected.targetBranch || plan.targetRef !== expected.targetRef) fail()
  if (plan.sourceCommit !== expected.sourceCommit || plan.targetCommit !== expected.targetCommit) fail()
  if (applied) {
    if (plan.status !== 'fast_forward' && plan.status !== 'merge') fail()
    const newTargetCommit = text(r['newTargetCommit'], 128)
    const strategy = oneOf(r['strategy'], ['fast_forward', 'merge'] as const)
    if (strategy !== plan.status || newTargetCommit === '') fail()
    return { ...plan, applied, previousTargetCommit, newTargetCommit, strategy }
  }
  if (r['newTargetCommit'] !== undefined || r['strategy'] !== undefined) fail()
  return { ...plan, applied, previousTargetCommit }
}

export function parseSecuritySnapshot(raw: unknown): SecuritySnapshotView {
  const r = record(raw)
  if (r['ok'] !== true) fail()
  const sandboxRaw = record(r['sandbox'])
  const auditRaw = record(r['audit'])
  if (auditRaw['teamOnly'] !== true) fail()
  const events: AuditEventView[] = []
  for (const item of list(auditRaw['events'])) {
    if (!isRecord(item)) continue
    let type: AuditEventType
    try { type = oneOf(item['type'], AUDIT_TYPES) } catch { continue }
    if (typeof item['ts'] !== 'string') continue
    const parsedTs = new Date(item['ts'])
    if (!Number.isFinite(parsedTs.getTime())) continue
    const risk = typeof item['risk'] === 'string' && RISKS.includes(item['risk'] as AuditRisk) ? item['risk'] as AuditRisk : null
    const mode = item['mode'] === 'standard' || item['mode'] === 'hardened' ? item['mode'] : null
    events.push({
      ts: parsedTs.toISOString(), type, mode, memberName: typeof item['memberName'] === 'string' ? redactSensitiveText(item['memberName'], 100) : '',
      tool: typeof item['tool'] === 'string' ? redactSensitiveText(item['tool'], 160) : '', risk,
      approvalRequired: typeof item['approvalRequired'] === 'boolean' ? item['approvalRequired'] : null,
      code: typeof item['code'] === 'string' ? redactSensitiveText(item['code'], 80) : '',
      reason: typeof item['reason'] === 'string' ? redactSensitiveText(item['reason'], 240) : '',
    })
  }
  const mode = oneOf(r['mode'], ['standard', 'hardened'] as const)
  const hardened = boolean(r['hardened'])
  if (hardened !== (mode === 'hardened')) fail()
  return {
    ok: true, mode, hardened,
    sandbox: {
      status: oneOf(sandboxRaw['status'], ['available', 'unavailable', 'error'] as const),
      runner: sandboxRaw['runner'] === undefined ? '' : text(sandboxRaw['runner'], 160),
      enforcement: sandboxRaw['enforcement'] === 'full' || sandboxRaw['enforcement'] === 'partial' ? sandboxRaw['enforcement'] : null,
      sandboxServiceMounted: boolean(sandboxRaw['sandboxServiceMounted']), sandboxPolicyServiceMounted: boolean(sandboxRaw['sandboxPolicyServiceMounted']),
      filesystemConfinementAvailable: boolean(sandboxRaw['filesystemConfinementAvailable']), shellConfinementAvailable: boolean(sandboxRaw['shellConfinementAvailable']),
      configuredMemberMode: oneOf(sandboxRaw['configuredMemberMode'], SANDBOX_MODES), guarantees: text(sandboxRaw['guarantees'], 1000), note: text(sandboxRaw['note'], 1000),
    },
    audit: { retention: text(auditRaw['retention'], 240), events, stored: nonNegative(auditRaw['stored']), truncated: boolean(auditRaw['truncated']), teamOnly: true },
    limitations: strings(r['limitations'], 1000),
  }
}

function query(path: string, params: Record<string, string>): string {
  const search = new URLSearchParams(params)
  return `${path}?${search.toString()}`
}
async function requestJson(url: string, init: RequestInit, fetchImpl: FetchImpl = fetch): Promise<unknown> {
  let response: Response
  try { response = await fetchImpl(url, init) } catch { throw new OperationsRequestError('network') }
  const raw = await response.text().catch(() => '')
  let body: unknown = undefined
  if (raw !== '') { try { body = JSON.parse(raw) as unknown } catch { body = undefined } }
  if (!response.ok) {
    let code = 'http_error'
    if (isRecord(body)) { const parsed = safeCode(body['code']); if (parsed !== null) code = parsed }
    throw new OperationsRequestError(code, response.status)
  }
  if (body === undefined) throw new OperationsRequestError('invalid_response', response.status)
  return body
}
export async function fetchOperationsSnapshot(input: { readonly sessionId: string; readonly teamId: string; readonly fetchImpl?: FetchImpl }): Promise<OperationsSnapshot> {
  const url = query(OPERATIONS_ROUTE, { sessionId: input.sessionId, teamId: input.teamId })
  const body = await requestJson(url, { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store' }, input.fetchImpl)
  return parseOperationsSnapshot(body)
}
export async function fetchSecuritySnapshot(input: { readonly sessionId: string; readonly teamId: string; readonly limit?: number; readonly fetchImpl?: FetchImpl }): Promise<SecuritySnapshotView> {
  const params: Record<string, string> = { sessionId: input.sessionId, teamId: input.teamId }
  if (input.limit !== undefined) params['limit'] = String(Math.max(1, Math.min(500, Math.floor(input.limit))))
  const body = await requestJson(query(SECURITY_ROUTE, params), { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store' }, input.fetchImpl)
  return parseSecuritySnapshot(body)
}
export type OperationsActionInput = { readonly sessionId: string; readonly teamId: string; readonly worktreeId: string }
async function postOperations(input: OperationsActionInput, action: string, extra: Record<string, string>, fetchImpl?: FetchImpl): Promise<unknown> {
  return requestJson(OPERATIONS_ROUTE, {
    method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, cache: 'no-store',
    body: JSON.stringify({ sessionId: input.sessionId, teamId: input.teamId, action, worktreeId: input.worktreeId, ...extra }),
  }, fetchImpl)
}
export async function postPlanIntegration(input: OperationsActionInput & { readonly target: string; readonly fetchImpl?: FetchImpl }): Promise<IntegrationPlanView> {
  const body = await postOperations(input, 'plan_integration', { target: input.target.trim() }, input.fetchImpl)
  return parseIntegrationPlan(body)
}
/** Applies a previously reviewed plan pinned to its expected target commit. Never called from render. */
export async function postIntegrateWorktree(input: OperationsActionInput & { readonly target: string; readonly expectedTargetCommit: string; readonly expected: IntegrationPlanView; readonly fetchImpl?: FetchImpl }): Promise<IntegrationResultView> {
  const body = await postOperations(input, 'integrate', { target: input.target, expectedTargetCommit: input.expectedTargetCommit }, input.fetchImpl)
  return parseIntegrationResult(body, input.expected)
}
export function asOperationsError(error: unknown): OperationsRequestError {
  if (error instanceof OperationsRequestError) return error
  return new OperationsRequestError('invalid_response')
}
export function operationsErrorIsAmbiguous(code: OperationsErrorCode, status?: number): boolean {
  return code === 'network' || code === 'invalid_response' || code === 'internal_error' || code === 'http_error' || code === 'git_command_failed' || code === 'target_update_failed' || (status !== undefined && status >= 500)
}
export type IntegrationTargetProblem = 'targetRequired' | 'targetTooLong' | 'targetControlCharacters'
export function validateIntegrationTarget(value: string): IntegrationTargetProblem | null {
  const trimmed = value.trim()
  if (trimmed === '') return 'targetRequired'
  if (trimmed.length > INTEGRATION_TARGET_MAX_LENGTH) return 'targetTooLong'
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return 'targetControlCharacters'
  return null
}

export function memberBudgetRecord(snapshot: BudgetsSnapshot | undefined, memberId: string): MemberBudgetRecord | undefined {
  if (snapshot === undefined || memberId === '') return undefined
  return snapshot.members.find(member => member.memberId === memberId)
}
export function worktreeEntriesForMember(worktrees: WorktreesSnapshot | undefined, memberName: string): WorktreeEntryView[] {
  if (worktrees === undefined) return []
  return worktrees.entries.filter(entry => entry.memberName === memberName)
}
export function auditEventsForMember(events: readonly AuditEventView[], memberName: string): AuditEventView[] {
  const cleaned = redactSensitiveText(memberName, 100)
  return events.filter(event => event.memberName === cleaned)
}
export function operationErrorKey(code: string): AgentTeamsLocaleKey {
  switch (code) {
    case 'network': case 'invalid_response': case 'http_error': case 'invalid_request': case 'invalid_input': case 'invalid_config':
    case 'team_not_found': case 'member_not_found': case 'worktree_not_found': case 'worktrees_disabled': case 'member_active': case 'governance_state_corrupt':
    case 'internal_error': case 'unsupported_git': case 'git_command_failed': case 'worktree_dirty': case 'target_checked_out': case 'target_changed': case 'source_moved':
    case 'target_update_failed': case 'integration_blocked': case 'worktree_not_ready': case 'worktree_missing': case 'worktree_not_registered': case 'worktree_branch_mismatch':
    case 'unresolved_conflicts': case 'unmerged_commits': case 'cleanup_incomplete': case 'metadata_mismatch': case 'corrupt_record': case 'worktree_locked':
      return ('ops.error.' + code) as AgentTeamsLocaleKey
    default: return 'ops.error.generic'
  }
}
export function formatOperationsError(t: AgentTeamsTranslate, error: Pick<OperationsRequestError, 'code' | 'status'>): string {
  return t(operationErrorKey(error.code), { status: error.status === undefined ? '—' : String(error.status) })
}
export function budgetReasonKey(reason: BudgetReason): AgentTeamsLocaleKey { return ('ops.budget.reason.' + reason) as AgentTeamsLocaleKey }
export function budgetStateKey(state: BudgetState): AgentTeamsLocaleKey { return ('ops.budget.state.' + state) as AgentTeamsLocaleKey }
export function memberPhaseKey(phase: MemberPhase): AgentTeamsLocaleKey { return ('ops.budget.phase.' + phase) as AgentTeamsLocaleKey }
export function worktreeRecordStateKey(state: WorktreeRecordState): AgentTeamsLocaleKey { return ('ops.worktrees.state.' + state) as AgentTeamsLocaleKey }
export function auditTypeKey(type: AuditEventType): AgentTeamsLocaleKey { return ('ops.audit.event.' + type) as AgentTeamsLocaleKey }
export function auditRiskKey(risk: AuditRisk): AgentTeamsLocaleKey { return ('ops.audit.risk.' + risk) as AgentTeamsLocaleKey }
export function sandboxModeKey(mode: SandboxView['configuredMemberMode']): AgentTeamsLocaleKey { return ('ops.security.modeName.' + mode) as AgentTeamsLocaleKey }
export function planStatusKey(status: IntegrationPlanStatus): AgentTeamsLocaleKey { return ('ops.integrate.status.' + status) as AgentTeamsLocaleKey }
export function strategyKey(strategy: 'fast_forward' | 'merge'): AgentTeamsLocaleKey { return ('ops.integrate.strategy.' + strategy) as AgentTeamsLocaleKey }

/** Integer counts stay exact (no compact rounding) because they are compared with explicit budgets. */
export function formatOperationsCount(value: number): string {
  if (!Number.isFinite(value)) return '0'
  const rounded = Math.round(Math.max(0, value))
  return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}
export function formatOperationsDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms'
  if (ms < 1_000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`
  const totalSeconds = Math.round(ms / 1_000)
  const days = Math.floor(totalSeconds / 86_400)
  const hours = Math.floor((totalSeconds % 86_400) / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`
}
export function formatOperationsTime(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return ''
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  return `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`
}
/** Formats USD only for an explicit priced estimate; never turns an absent rate into $0. */
export function formatEstimatedUsd(cost: Pick<BudgetCost, 'estimatedUsd' | 'exactUsd'>): string | null {
  if (cost.estimatedUsd === null || !Number.isFinite(cost.estimatedUsd) || cost.estimatedUsd < 0) return null
  if (cost.exactUsd !== null && cost.exactUsd !== '') {
    const [whole = '0', fraction = ''] = cost.exactUsd.split('.')
    const groupedWhole = whole.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    const trimmed = fraction.replace(/0+$/, '')
    return '$' + groupedWhole + (trimmed === '' ? '' : '.' + trimmed.slice(0, 8))
  }
  return '$' + cost.estimatedUsd.toFixed(8).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
}
/** Non-clamped percentage for a limit meter, or null when no finite positive limit exists. */
export function budgetPercent(used: number, limit: number | null): number | null {
  if (limit === null || !Number.isFinite(limit) || limit <= 0 || !Number.isFinite(used)) return null
  return (Math.max(0, used) / limit) * 100
}
export function sandboxWarningKind(sandbox: Pick<SandboxView, 'status' | 'enforcement' | 'configuredMemberMode'>): 'unavailable' | 'error' | 'partial' | 'danger' | 'none' {
  if (sandbox.status === 'error') return 'error'
  if (sandbox.status === 'unavailable') return 'unavailable'
  if (sandbox.configuredMemberMode === 'danger-full-access') return 'danger'
  if (sandbox.enforcement !== 'full') return 'partial'
  return 'none'
}
