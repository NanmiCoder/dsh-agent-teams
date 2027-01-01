/**
 * Durable automation backend for AgentTeams v0.5.0.
 *
 * Runs, ordered queue entries, per-step approvals and dispatch fences live in a
 * single SQLite WAL database under <stateRoot>/automation. Transactions are
 * synchronous and serialized by SQLite; executors run outside transactions.
 * This module never performs network or model calls itself.
 */
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { DurableStateError, DurableStateStore, type DurableTransaction } from './durable-state.ts'

export const AUTOMATION_SCHEMA = 'agent-teams-automation'
export const AUTOMATION_FORMAT = 'agent-teams-automation@1'
export const AUTOMATION_LIMITS = Object.freeze({
  maxRuns: 2000, maxStepsPerRun: 200, maxTriggers: 200, maxEvents: 2000, maxStepsPerTick: 100,
  maxOutputBytes: 256 * 1024, maxInputBytes: 256 * 1024, maxStepsTotal: 4096,
})

export type AutomationErrorCode = 'invalid_request' | 'not_found' | 'revision_conflict' | 'idempotency_conflict' | 'run_terminal' | 'run_not_running' | 'run_not_queued' | 'run_not_staged' | 'step_not_ready' | 'step_not_awaiting_approval' | 'step_not_running' | 'step_not_unknown' | 'lease_lost' | 'lease_expired' | 'approval_required' | 'unsafe_rerun' | 'no_failed_step' | 'limit' | 'trigger_disabled' | 'trigger_mismatch' | 'untrusted_event' | 'unsupported_action' | 'state_unavailable'
export class AutomationError extends Error {
  readonly status: number
  readonly code: AutomationErrorCode
  readonly details?: Record<string, unknown>
  constructor(status: number, code: AutomationErrorCode, message: string, details?: Record<string, unknown>) {
    super(message); this.name = 'AutomationError'; this.status = status; this.code = code; if (details !== undefined) this.details = details
  }
}
export type AutomationRunStatus = 'staged' | 'queued' | 'running' | 'paused' | 'waiting_approval' | 'cancelling' | 'cancelled' | 'completed' | 'failed'
export const AUTOMATION_RUN_STATUSES: readonly AutomationRunStatus[] = ['staged', 'queued', 'running', 'paused', 'waiting_approval', 'cancelling', 'cancelled', 'completed', 'failed']
export type AutomationStepStatus = 'pending' | 'awaiting_approval' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown'
export const AUTOMATION_STEP_STATUSES: readonly AutomationStepStatus[] = ['pending', 'awaiting_approval', 'running', 'completed', 'failed', 'cancelled', 'unknown']
export type AutomationApprovalPolicy = 'never' | 'external_side_effects' | 'always'
export const AUTOMATION_APPROVAL_POLICIES: readonly AutomationApprovalPolicy[] = ['never', 'external_side_effects', 'always']
export type AutomationTriggerType = 'manual' | 'schedule' | 'github'
export const AUTOMATION_TRIGGER_TYPES: readonly AutomationTriggerType[] = ['manual', 'schedule', 'github']
export type AutomationTriggerKind = 'issue_assigned' | 'issue_comment'
export type AutomationJsonValue = null | boolean | number | string | AutomationJsonValue[] | { [key: string]: AutomationJsonValue }

export interface AutomationConfig { maxConcurrentRuns: number; maxCatchUpOccurrences: number; defaultLeaseMs: number }
export const AUTOMATION_DEFAULT_CONFIG: Readonly<AutomationConfig> = Object.freeze({ maxConcurrentRuns: 2, maxCatchUpOccurrences: 100, defaultLeaseMs: 15_000 })
export interface AutomationApproval { approvalId: string; approvedBy: string; approvedAt: number; note?: string; digest: string }
export interface AutomationDispatch { token: string; workerId: string; leasedAt: number; leaseExpiresAt: number; attempt: number }
export interface AutomationStep {
  id: string; runId: string; index: number; title: string; action: string; input: AutomationJsonValue
  dependsOn: string[]; sideEffect: boolean; requiresApproval: boolean; maxAttempts: number; attemptCount: number
  status: AutomationStepStatus; output?: AutomationJsonValue; error?: string; approval?: AutomationApproval; dispatch?: AutomationDispatch
  startedAt?: number; finishedAt?: number; reusedFromRunId?: string
}
export interface AutomationStepInput {
  id: string; title?: string; action: string; input?: AutomationJsonValue; dependsOn?: string[]
  sideEffect?: boolean; requiresApproval?: boolean; maxAttempts?: number
}
export interface AutomationRun {
  id: string; name: string; description?: string; teamId?: string; status: AutomationRunStatus; priority: number; revision: number
  createdAt: number; updatedAt: number; startedAt?: number; finishedAt?: number; createdBy: string; requestId?: string
  triggerId?: string; triggerOccurrence?: string; parentRunId?: string; branchKind?: 'clone' | 'rerun_failed' | 'rerun_from'; branchPointStepId?: string
  approvalPolicy: AutomationApprovalPolicy; steps: AutomationStep[]
  github?: { eventId: string; kind: AutomationTriggerKind; repository: string; issueNumber: number; actor: string; assignedTo: string }
}
export interface AutomationRunTemplate { name: string; description?: string; teamId?: string; priority?: number; approvalPolicy?: AutomationApprovalPolicy; steps: AutomationStepInput[] }
export interface AutomationNormalizedRunTemplate { name: string; description?: string; teamId?: string; priority: number; approvalPolicy: AutomationApprovalPolicy; steps: AutomationStep[] }
export interface AutomationScheduleTickResult { ok: true; now: number; createdRunIds: string[]; processed: Array<{ triggerId: string; count: number; nextRunAt: number }>; skippedOccurrences: Array<{ triggerId: string; skipped: number; nextRunAt: number }> }
export interface CreateAutomationRunInput extends AutomationRunTemplate { staged?: boolean; triggerId?: string; triggerOccurrence?: string; parentRunId?: string; branchKind?: 'clone' | 'rerun_failed' | 'rerun_from'; branchPointStepId?: string; github?: AutomationRun['github'] }
export interface AutomationMutationOptions { actor?: string; now?: number; requestId?: string }
export interface AutomationRevisionOptions extends AutomationMutationOptions { expectedRevision: number }
export interface AutomationStepResultCompleted { status: 'completed'; output?: AutomationJsonValue }
export interface AutomationStepResultFailed { status: 'failed'; error?: string; retryable?: boolean }
export interface AutomationStepResultUnknown { status: 'unknown'; error?: string }
export type AutomationStepResult = AutomationStepResultCompleted | AutomationStepResultFailed | AutomationStepResultUnknown
export interface AutomationExecutionContext {
  readonly runId: string; readonly runName: string; readonly stepId: string; readonly step: Readonly<AutomationStep>
  readonly run: Readonly<AutomationRun>; readonly attempt: number; readonly dispatchToken: string; readonly idempotencyKey: string; readonly now: number; readonly actor: string
}
export type AutomationExecutor = (context: AutomationExecutionContext) => AutomationStepResult | Promise<AutomationStepResult>
export interface AutomationEngineOptions { now?: () => number; executor?: AutomationExecutor }
export interface AutomationEvent {
  seq: number; at: number; action: string; actor: string; runId?: string; stepId?: string; triggerId?: string; details?: Record<string, string | number | boolean>
}
export interface AutomationStepClaim { runId: string; stepId: string; attempt: number; token: string; idempotencyKey: string; run: AutomationRun; step: AutomationStep }
export interface AutomationTickOptions { now?: number; leaseMs?: number; executor?: AutomationExecutor; maxSteps?: number; actor?: string; processTriggers?: boolean }
export interface AutomationTickResult {
  workerId: string; now: number; processed: Array<{ runId: string; stepId: string; attempt: number; status: AutomationStepStatus; idempotencyKey: string }>
  schedulesCreated: string[]; recoveredSteps: Array<{ runId: string; stepId: string; status: AutomationStepStatus }>; errors: Array<{ runId: string; stepId: string; code: string; message: string }>
}
export interface AutomationSchedule { intervalMs: number; nextRunAt: number }
export interface AutomationGitHubFilter { event: AutomationTriggerKind; repository?: string; actors?: string[]; botLogin?: string; commandPrefix?: string; assignedTo?: string }
export interface AutomationTrigger {
  id: string; name: string; description?: string; type: AutomationTriggerType; enabled: boolean; revision: number
  createdAt: number; updatedAt: number; createdBy: string; run: AutomationNormalizedRunTemplate; schedule?: AutomationSchedule; github?: AutomationGitHubFilter
}
export interface SaveAutomationTriggerInput {
  id?: string; name: string; description?: string; type: AutomationTriggerType; enabled?: boolean; run: AutomationRunTemplate
  intervalMs?: number; startAt?: number; github?: AutomationGitHubFilter
}
export interface DeleteAutomationTriggerInput { expectedRevision: number }
export interface AutomationRunList { items: AutomationRun[]; total: number; limit: number; offset: number }
export interface AutomationSnapshot {
  ok: true; schema: typeof AUTOMATION_SCHEMA; format: typeof AUTOMATION_FORMAT; generatedAt: number; config: AutomationConfig; revision: number
  queue: string[]; runs: AutomationRun[]; triggers: AutomationTrigger[]; events?: AutomationEvent[]
}
export interface AutomationRecoveryReport { ok: true; now: number; recoveredSteps: Array<{ runId: string; stepId: string; status: AutomationStepStatus }>; finalizedRuns: string[] }
export interface AutomationRerunOptions extends AutomationMutationOptions { name?: string; description?: string; fromStepId?: string; staged?: boolean }
export interface AutomationCompareStep {
  stepId: string; title: string; baseStatus: AutomationStepStatus | 'missing'; candidateStatus: AutomationStepStatus | 'missing'
  baseReused: boolean; candidateReused: boolean; outputChanged: boolean; sameOutcome: boolean
}
export interface AutomationRunComparison {
  ok: true; schema: 'agent-teams-run-comparison'; baseRunId: string; candidateRunId: string; generatedAt: number
  baseStatus: AutomationRunStatus; candidateStatus: AutomationRunStatus; sameStatus: boolean; sameOutcome: boolean
  steps: AutomationCompareStep[]; completedBase: number; completedCandidate: number; failedBase: number; failedCandidate: number; changedSteps: string[]; reusedStepsCandidate: string[]
}
export interface AutomationTriggerEventInput {
  eventId: string; kind: AutomationTriggerKind; repository: string; issueNumber: number; issueTitle?: string; actor: string; assignedTo: string; body: string; createdAt: string
  trust: 'github-webhook-hmac-sha256' | 'github-authenticated-poll'; untrustedContent: true
}
export interface AutomationIngestResult { ok: true; eventId: string; duplicates: number; accepted: number; ignored: number; runIds: string[] }

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const REQUEST_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const WORKER_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const ACTION_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/
const TEAM_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/
const TRUSTED_GITHUB_TRUST = new Set(['github-webhook-hmac-sha256', 'github-authenticated-poll'])

function invalid(message: string): never { throw new AutomationError(400, 'invalid_request', message) }
function hasControl(value: string): boolean { return /[\u0000-\u001f\u007f]/.test(value) }
function text(value: unknown, field: string, max: number, required = true): string | undefined {
  if (value === undefined || value === null) { if (required) invalid(field + ' is required'); return undefined }
  if (typeof value !== 'string') invalid(field + ' must be a string')
  const trimmed = value.trim(); if (required && trimmed.length === 0) invalid(field + ' must not be blank'); if (trimmed.length > max) invalid(field + ' is too long (max ' + String(max) + ')')
  if (hasControl(trimmed)) invalid(field + ' contains control characters'); return trimmed
}
function optionalRawText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') invalid(field + ' must be a string'); if (value.length > max) invalid(field + ' is too long (max ' + String(max) + ')'); if (hasControl(value)) invalid(field + ' contains control characters'); return value
}
function booleanOr(value: unknown, field: string, fallback: boolean): boolean { if (value === undefined) return fallback; if (typeof value !== 'boolean') invalid(field + ' must be a boolean'); return value }
function integer(value: unknown, field: string, min: number, max: number): number { if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid(field + ' must be an integer from ' + String(min) + ' through ' + String(max)); return value }
function timestamp(value: unknown, field: string, fallback: number): number { if (value === undefined) return fallback; if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 8_640_000_000_000_000) invalid(field + ' must be a non-negative timestamp'); return Math.floor(value) }
function actorOf(value: unknown, fallback = 'owner'): string { const normalized = text(value, 'actor', 128, false); if (normalized === undefined) return fallback; if (!/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/.test(normalized)) invalid('actor is invalid'); return normalized }
function requestIdOf(value: unknown): string | undefined { if (value === undefined || value === null) return undefined; if (typeof value !== 'string' || !REQUEST_RE.test(value)) invalid('requestId must match [A-Za-z0-9][A-Za-z0-9_.:-]{0,127}'); return value }
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value !== null && typeof value === 'object') { const out: Record<string, unknown> = {}; for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = stable((value as Record<string, unknown>)[key]); return out }
  return value
}
export function automationCanonicalJson(value: unknown): string { return JSON.stringify(stable(value)) }
export function automationDigest(value: unknown): string { return createHash('sha256').update(automationCanonicalJson(value)).digest('hex') }
function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T }
function jsonValue(value: unknown, field: string, maxBytes: number, fallback?: AutomationJsonValue): AutomationJsonValue {
  if (value === undefined && fallback !== undefined) return clone(fallback)
  let encoded: string
  try { encoded = JSON.stringify(value) } catch { invalid(field + ' must be JSON serializable') }
  if (encoded === undefined || Buffer.byteLength(encoded, 'utf8') > maxBytes) invalid(field + ' exceeds ' + String(maxBytes) + ' bytes')
  let parsed: unknown
  try { parsed = JSON.parse(encoded) } catch { invalid(field + ' must be JSON serializable') }
  const check = (node: unknown): void => {
    if (node === null || typeof node === 'string' || typeof node === 'boolean') return
    if (typeof node === 'number') { if (!Number.isFinite(node)) invalid(field + ' contains a non-finite number'); return }
    if (Array.isArray(node)) { for (const item of node) check(item); return }
    if (typeof node === 'object') { const record = node as Record<string, unknown>; if (Object.getPrototypeOf(record) !== Object.prototype && Object.getPrototypeOf(record) !== null) invalid(field + ' must contain plain JSON values'); for (const key of Object.keys(record)) { if (key === '__proto__' || key === 'constructor' || key === 'prototype') invalid(field + ' contains a forbidden key'); check(record[key]) } return }
    invalid(field + ' must contain JSON values')
  }
  check(parsed); return parsed as AutomationJsonValue
}
function assertPlainRecord(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(field + ' must be an object'); return value as Record<string, unknown>
}
function expectOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  const set = new Set(allowed); for (const key of Object.keys(value)) if (!set.has(key)) invalid(field + ' contains unexpected field ' + key)
}

function normalizeId(value: unknown, field: string): string { const s = text(value, field, 64); if (s === undefined || !ID_RE.test(s)) invalid(field + ' is invalid'); return s }
function effectiveApproval(policy: AutomationApprovalPolicy, step: Pick<AutomationStepInput, 'sideEffect' | 'requiresApproval'>): boolean {
  return step.requiresApproval === true || policy === 'always' || (policy === 'external_side_effects' && step.sideEffect === true)
}
function normalizeTemplate(raw: unknown, field = 'run'): { name: string; description?: string; teamId?: string; priority: number; approvalPolicy: AutomationApprovalPolicy; steps: AutomationStep[] } {
  const input = assertPlainRecord(raw, field); expectOnlyKeys(input, ['name', 'description', 'teamId', 'priority', 'approvalPolicy', 'steps'], field)
  const name = text(input.name, field + '.name', 160)!
  let description: string | undefined
  if (input.description !== undefined) description = optionalRawText(input.description, field + '.description', 4000)
  let teamId: string | undefined
  if (input.teamId !== undefined) { teamId = text(input.teamId, field + '.teamId', 128); if (teamId === undefined || !TEAM_RE.test(teamId)) invalid(field + '.teamId is invalid') }
  const priority = input.priority === undefined ? 0 : integer(input.priority, field + '.priority', -1000, 1000)
  const approvalPolicy = (input.approvalPolicy === undefined ? 'external_side_effects' : input.approvalPolicy) as AutomationApprovalPolicy
  if (!AUTOMATION_APPROVAL_POLICIES.includes(approvalPolicy)) invalid(field + '.approvalPolicy is invalid')
  if (!Array.isArray(input.steps) || input.steps.length === 0) invalid(field + '.steps must be a non-empty array')
  if (input.steps.length > AUTOMATION_LIMITS.maxStepsPerRun) throw new AutomationError(400, 'limit', 'A run may contain at most ' + String(AUTOMATION_LIMITS.maxStepsPerRun) + ' steps')
  const seen = new Set<string>(); const steps: AutomationStep[] = []; let totalBytes = 0
  input.steps.forEach((rawStep, index) => {
    const s = assertPlainRecord(rawStep, field + '.steps[' + String(index) + ']'); expectOnlyKeys(s, ['id', 'title', 'action', 'input', 'dependsOn', 'sideEffect', 'requiresApproval', 'maxAttempts'], field + '.steps[' + String(index) + ']')
    const id = normalizeId(s.id, 'step.id'); if (seen.has(id)) invalid('duplicate step id ' + id); seen.add(id)
    const title = s.title === undefined ? id : text(s.title, 'step.title', 200)!
    const action = text(s.action, 'step.action', 128)!; if (!ACTION_RE.test(action)) invalid('step.action is invalid')
    const sideEffect = booleanOr(s.sideEffect, 'step.sideEffect', false); const requiresApproval = booleanOr(s.requiresApproval, 'step.requiresApproval', false)
    const maxAttempts = s.maxAttempts === undefined ? (sideEffect ? 1 : 3) : integer(s.maxAttempts, 'step.maxAttempts', 1, 20)
    const dependencies: string[] = []
    if (s.dependsOn !== undefined) { if (!Array.isArray(s.dependsOn)) invalid('step.dependsOn must be an array'); for (const d of s.dependsOn) { const dep = normalizeId(d, 'step.dependsOn'); if (dep === id) invalid('step ' + id + ' cannot depend on itself'); if (dependencies.includes(dep)) invalid('duplicate dependency ' + dep); dependencies.push(dep) } }
    const stepInput = jsonValue(s.input === undefined ? {} : s.input, 'step.input', AUTOMATION_LIMITS.maxInputBytes)
    totalBytes += Buffer.byteLength(JSON.stringify(stepInput), 'utf8'); if (totalBytes > AUTOMATION_LIMITS.maxInputBytes) throw new AutomationError(400, 'limit', 'Run step inputs exceed ' + String(AUTOMATION_LIMITS.maxInputBytes) + ' bytes')
    steps.push({ id, runId: '', index, title, action, input: stepInput, dependsOn: dependencies, sideEffect, requiresApproval, maxAttempts, attemptCount: 0, status: 'pending' })
  })
  for (const step of steps) for (const dep of step.dependsOn) if (!seen.has(dep)) invalid('step ' + step.id + ' depends on unknown step ' + dep)
  // Kahn's algorithm: reject cycles deterministically before any run is stored.
  const indegree = new Map<string, number>(); for (const s of steps) indegree.set(s.id, s.dependsOn.length)
  const queue: string[] = steps.filter((s) => s.dependsOn.length === 0).map((s) => s.id)
  let visited = 0
  while (queue.length > 0) { const id = queue.shift()!; visited++; for (const s of steps) if (s.dependsOn.includes(id)) { const next = (indegree.get(s.id) ?? 0) - 1; indegree.set(s.id, next); if (next === 0) queue.push(s.id) } }
  if (visited !== steps.length) invalid('step dependencies contain a cycle')
  return { name, ...(description !== undefined ? { description } : {}), ...(teamId !== undefined ? { teamId } : {}), priority, approvalPolicy, steps }
}
function normalizeGithubFilter(raw: unknown): AutomationGitHubFilter {
  const input = assertPlainRecord(raw, 'github'); expectOnlyKeys(input, ['event', 'repository', 'actors', 'botLogin', 'commandPrefix', 'assignedTo'], 'github')
  const event = input.event as AutomationTriggerKind; if (event !== 'issue_assigned' && event !== 'issue_comment') invalid('github.event must be issue_assigned or issue_comment')
  let repository: string | undefined; if (input.repository !== undefined) { repository = text(input.repository, 'github.repository', 220); if (repository === undefined || !REPO_RE.test(repository)) invalid('github.repository must be owner/name') }
  let actors: string[] | undefined
  if (input.actors !== undefined) { if (!Array.isArray(input.actors) || input.actors.length > 100) invalid('github.actors must be an array of at most 100 logins'); const logins = input.actors.map((a) => text(a, 'github.actors[]', 100)!); actors = [...new Map(logins.map((login) => [login.toLowerCase(), login])).values()]; if (actors.length === 0) invalid('github.actors must not be empty') }
  if (input.botLogin === undefined) invalid('github.botLogin is required to bind the trigger to the assigned bot identity')
  const botLogin: string = text(input.botLogin, 'github.botLogin', 100)!
  let commandPrefix: string | undefined; if (input.commandPrefix !== undefined) { commandPrefix = text(input.commandPrefix, 'github.commandPrefix', 100); if (commandPrefix === undefined || commandPrefix.length < 1) invalid('github.commandPrefix must not be empty') }
  let assignedTo: string | undefined; if (input.assignedTo !== undefined) assignedTo = text(input.assignedTo, 'github.assignedTo', 100)
  if (assignedTo === undefined) assignedTo = botLogin
  if (assignedTo.toLowerCase() !== botLogin.toLowerCase()) invalid('github.assignedTo must match github.botLogin')
  if (actors !== undefined && actors.some((login) => login.toLowerCase() === botLogin.toLowerCase())) invalid('github.actors must not include the configured bot login')
  return { event, ...(repository !== undefined ? { repository } : {}), ...(actors !== undefined ? { actors } : {}), ...(botLogin !== undefined ? { botLogin } : {}), ...(commandPrefix !== undefined ? { commandPrefix } : {}), ...(assignedTo !== undefined ? { assignedTo } : {}) }
}
function isGithubTerminal(status: AutomationRunStatus): boolean { return status === 'completed' || status === 'failed' || status === 'cancelled' }
function stepDigest(runId: string, step: Pick<AutomationStep, 'id' | 'action' | 'input' | 'sideEffect'>): string { return automationDigest({ runId, stepId: step.id, action: step.action, input: step.input, sideEffect: step.sideEffect }) }
function comparableOutput(value: AutomationJsonValue | undefined): unknown { return value === undefined ? { present: false } : { present: true, value } }

export class AutomationEngine {
  readonly stateRoot: string
  readonly file: string
  private readonly store: DurableStateStore
  private readonly clock: () => number
  private readonly executor: AutomationExecutor | undefined
  private closed = false

  constructor(stateRoot: string, options: AutomationEngineOptions = {}) {
    if (typeof stateRoot !== 'string' || stateRoot.trim().length === 0 || hasControl(stateRoot)) invalid('stateRoot must be a non-empty path')
    this.stateRoot = resolve(stateRoot); this.file = resolve(this.stateRoot, 'automation', 'automation.sqlite')
    if (options.now !== undefined && typeof options.now !== 'function') invalid('now must be a function')
    if (options.executor !== undefined && typeof options.executor !== 'function') invalid('executor must be a function')
    this.clock = options.now ?? (() => Date.now()); this.executor = options.executor
    this.store = new DurableStateStore(this.file, { busyTimeoutMs: 5000 })
  }
  private ensureOpen(): void { if (this.closed) throw new AutomationError(503, 'state_unavailable', 'automation engine is closed') }
  private nowOf(value: unknown): number { return value === undefined ? Math.floor(this.clock()) : timestamp(value, 'now', Math.floor(this.clock())) }
  private meta<T>(tx: DurableTransaction, key: string, fallback: T): T { const record = tx.get<T>('meta', key); return record === undefined ? fallback : clone(record.value) }
  private setMeta<T>(tx: DurableTransaction, key: string, value: T): void { tx.put('meta', key, value) }
  private configIn(tx: DurableTransaction): AutomationConfig { const stored = this.meta<AutomationConfig>(tx, 'config', { ...AUTOMATION_DEFAULT_CONFIG }); return { ...AUTOMATION_DEFAULT_CONFIG, ...stored } }
  private queueIn(tx: DurableTransaction): string[] { return this.meta<string[]>(tx, 'queue', []) }
  private storeRun(tx: DurableTransaction, run: AutomationRun, at: number): AutomationRun { run.updatedAt = at; tx.put('runs', 'run:' + run.id, run); return run }
  private readRun(tx: DurableTransaction, runId: unknown): AutomationRun { const id = normalizeId(runId, 'runId'); const record = tx.get<AutomationRun>('runs', 'run:' + id); if (record === undefined) throw new AutomationError(404, 'not_found', 'run not found: ' + id, { runId: id }); return clone(record.value) }
  private allRuns(tx: DurableTransaction): AutomationRun[] { return tx.list<AutomationRun>('runs', 'run:').map((r) => clone(r.value)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)) }
  private appendEvent(tx: DurableTransaction, event: Omit<AutomationEvent, 'seq'>, max = AUTOMATION_LIMITS.maxEvents): void {
    const seq = (tx.get<number>('meta', 'eventSeq')?.value ?? 0) + 1; this.setMeta(tx, 'eventSeq', seq)
    const stored: AutomationEvent = { seq, ...event }; tx.put('events', 'evt:' + String(seq).padStart(10, '0'), stored)
    const records = tx.list<AutomationEvent>('events'); if (records.length > max) for (const old of records.slice(0, records.length - max)) tx.delete('events', old.key)
  }
  private audit(tx: DurableTransaction, at: number, action: string, actor: string, refs: { runId?: string; stepId?: string; triggerId?: string; details?: Record<string, string | number | boolean> } = {}): void {
    this.appendEvent(tx, { at, action, actor, ...(refs.runId !== undefined ? { runId: refs.runId } : {}), ...(refs.stepId !== undefined ? { stepId: refs.stepId } : {}), ...(refs.triggerId !== undefined ? { triggerId: refs.triggerId } : {}), ...(refs.details !== undefined ? { details: refs.details } : {}) })
  }
  private receipt<T>(tx: DurableTransaction, requestId: string | undefined, operation: string, actor: string, payload: unknown, at: number, produce: () => T, durable = false): { value: T; replayed: boolean } {
    if (requestId === undefined) return { value: produce(), replayed: false }
    const receiptKey = (durable ? 'delivery:' : 'req:') + requestId
    const fingerprint = automationDigest({ operation, payload })
    const existingRecord = tx.get<{ requestId: string; operation: string; actor: string; fingerprint: string; response: unknown; createdAt: number }>('receipts', receiptKey)
    if (existingRecord !== undefined) {
      const existing = existingRecord.value
      if (existing.operation !== operation || existing.fingerprint !== fingerprint) throw new AutomationError(409, 'idempotency_conflict', 'requestId was already used with a different operation or payload', { requestId })
      const response = existing.response as T & { replayed?: boolean }; return { value: { ...response, replayed: true }, replayed: true }
    }
    const value = produce()
    const record = { requestId, operation, actor, fingerprint, response: clone(value), createdAt: at }
    tx.put('receipts', receiptKey, record)
    // Only public idempotency records are bounded. Internal schedule/GitHub deliveries are permanent exactly-once witnesses.
    if (!durable) { const receipts = tx.list<{ createdAt: number }>('receipts', 'req:'); const cap = 5000; if (receipts.length > cap) for (const old of receipts.sort((a, b) => a.value.createdAt - b.value.createdAt).slice(0, receipts.length - cap)) tx.delete('receipts', old.key) }
    return { value, replayed: false }
  }
  private requireRevision(run: AutomationRun, expected: unknown): void {
    if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) invalid('expectedRevision must be a non-negative integer')
    if (run.revision !== expected) throw new AutomationError(409, 'revision_conflict', 'run changed; refresh and retry with the current revision', { runId: run.id, currentRevision: run.revision, expectedRevision: expected })
  }
  private bump(run: AutomationRun): void { run.revision += 1 }
  private readyStep(step: AutomationStep, run: AutomationRun): boolean { if (step.status !== 'pending') return false; return step.dependsOn.every((dep) => run.steps.find((s) => s.id === dep)?.status === 'completed') }
  private cancelOpenSteps(run: AutomationRun): void { for (const s of run.steps) if (s.status === 'pending' || s.status === 'awaiting_approval') { s.status = 'cancelled'; s.finishedAt = run.updatedAt } }
  private refreshRun(tx: DurableTransaction, run: AutomationRun, at: number, actor = 'automation-runtime'): void {
    const previous = run.status
    const settle = (status: AutomationRunStatus, terminal: boolean): void => {
      run.status = status
      if (terminal) run.finishedAt = at; else delete run.finishedAt
      if (previous !== status && (status === 'completed' || status === 'failed' || status === 'cancelled')) this.audit(tx, at, 'run_' + status, actor, { runId: run.id, details: { revision: run.revision, previousStatus: previous } })
    }
    if (previous === 'staged' || previous === 'queued' || previous === 'paused' || previous === 'cancelled') return
    const hasRunning = run.steps.some((s) => s.status === 'running')
    if (previous === 'cancelling') { if (!hasRunning) { this.cancelOpenSteps(run); settle('cancelled', true) } return }
    if (hasRunning) { settle('running', false); return }
    const hasFailed = run.steps.some((s) => s.status === 'failed' || s.status === 'unknown')
    const awaiting = run.steps.some((s) => s.status === 'awaiting_approval')
    const pending = run.steps.filter((s) => s.status === 'pending')
    if (run.steps.every((s) => s.status === 'completed')) { settle('completed', true); return }
    if (hasFailed) { settle('failed', true); return }
    if (pending.some((s) => this.readyStep(s, run))) { settle('running', false); return }
    if (awaiting) { settle('waiting_approval', false); return }
    if (pending.length === 0 && run.steps.every((s) => s.status === 'completed' || s.status === 'cancelled')) { settle('completed', true); return }
    if (pending.length > 0) { settle('running', false); return }
    settle('failed', true)
  }
  private activeRuns(tx: DurableTransaction): AutomationRun[] { return this.allRuns(tx).filter((r) => r.status === 'running' || r.status === 'cancelling') }
  private normalizeCreate(raw: unknown): AutomationNormalizedRunTemplate & { staged: boolean } {
    const input = assertPlainRecord(raw, 'run'); expectOnlyKeys(input, ['name', 'description', 'teamId', 'priority', 'approvalPolicy', 'steps', 'staged'], 'run')
    const { staged: _staged, ...template } = input
    const normalized = normalizeTemplate(template, 'run')
    return { ...normalized, staged: booleanOr(input.staged, 'run.staged', false) }
  }
  private instantiateRun(template: { name: string; description?: string; teamId?: string; priority: number; approvalPolicy: AutomationApprovalPolicy; steps: AutomationStep[] }, id: string, at: number, actor: string, extra: Partial<AutomationRun> = {}): AutomationRun {
    const steps = template.steps.map((s) => {
      const paused: AutomationStep = { ...clone(s), runId: id }
      if (paused.status === 'pending' && effectiveApproval(template.approvalPolicy, paused)) paused.status = 'awaiting_approval'
      return paused
    })
    const run: AutomationRun = { id, name: template.name, ...(template.description !== undefined ? { description: template.description } : {}), ...(template.teamId !== undefined ? { teamId: template.teamId } : {}), status: 'staged', priority: template.priority, revision: 1, createdAt: at, updatedAt: at, createdBy: actor, approvalPolicy: template.approvalPolicy, steps, ...extra }
    return run
  }
  private checkCapacity(tx: DurableTransaction, additional = 1): void { if (this.allRuns(tx).length + additional > AUTOMATION_LIMITS.maxRuns) throw new AutomationError(409, 'limit', 'run limit reached (' + String(AUTOMATION_LIMITS.maxRuns) + ')') }
  private assertSerializableOutput(value: unknown, field: string): AutomationJsonValue | undefined { if (value === undefined) return undefined; try { return jsonValue(value, field, AUTOMATION_LIMITS.maxOutputBytes) } catch (error) { if (error instanceof AutomationError) throw new AutomationError(400, 'invalid_request', error.message); throw error } }

  private tx<T>(fn: (tx: DurableTransaction) => T, at?: number): T { this.ensureOpen(); return this.store.transact('automation-runtime', fn, at !== undefined && Number.isSafeInteger(at) && at >= 0 ? { now: at } : {}) }

  createRun(raw: CreateAutomationRunInput, options: AutomationMutationOptions = {}): AutomationRun & { replayed: boolean } {
    const input = this.normalizeCreate(raw); const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId)
    return this.tx((tx) => this.receipt(tx, requestId, 'run.create', actor, { run: input }, at, () => {
      this.checkCapacity(tx)
      const id = 'run_' + randomUUID(); const run = this.instantiateRun(input, id, at, actor, { ...(requestId !== undefined ? { requestId } : {}) })
      if (!input.staged) { run.status = 'queued'; const queue = this.queueIn(tx); queue.push(id); this.setMeta(tx, 'queue', queue) }
      this.storeRun(tx, run, at); this.audit(tx, at, 'run_created', actor, { runId: id, details: { status: run.status, steps: run.steps.length } })
      return { ...clone(run), replayed: false }
    }).value, at)
  }
  getRun(runId: unknown): AutomationRun { return this.tx((tx) => this.readRun(tx, runId)) }
  listRuns(options: { status?: AutomationRunStatus; limit?: number; offset?: number } = {}): AutomationRunList {
    const limit = options.limit === undefined ? 50 : integer(options.limit, 'limit', 1, 200); const offset = options.offset === undefined ? 0 : integer(options.offset, 'offset', 0, 1_000_000)
    if (options.status !== undefined && !AUTOMATION_RUN_STATUSES.includes(options.status)) invalid('status is invalid')
    return this.tx((tx) => { const all = this.allRuns(tx).filter((r) => options.status === undefined || r.status === options.status).sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)); return { items: all.slice(offset, offset + limit), total: all.length, limit, offset } })
  }
  listEvents(options: { afterSeq?: number; runId?: string; limit?: number } = {}): AutomationEvent[] {
    const after = options.afterSeq === undefined ? 0 : integer(options.afterSeq, 'afterSeq', 0, Number.MAX_SAFE_INTEGER); const limit = options.limit === undefined ? 100 : integer(options.limit, 'limit', 1, 500)
    const runId = options.runId === undefined ? undefined : normalizeId(options.runId, 'runId')
    return this.tx((tx) => tx.list<AutomationEvent>('events').map((r) => clone(r.value)).filter((e) => e.seq > after && (runId === undefined || e.runId === runId)).slice(0, limit))
  }
  snapshot(options: { includeEvents?: boolean; eventLimit?: number; triggerLimit?: number; includeSteps?: boolean } = {}): AutomationSnapshot {
    return this.tx((tx) => {
      const at = this.nowOf(undefined); const config = this.configIn(tx); const queue = this.queueIn(tx).filter((id) => { const r = tx.get<AutomationRun>('runs', 'run:' + id); return r?.value.status === 'queued' })
      const runs = this.allRuns(tx); const triggers = tx.list<AutomationTrigger>('triggers', 'trg:').map((r) => clone(r.value)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).slice(0, options.triggerLimit ?? AUTOMATION_LIMITS.maxTriggers)
      const events = options.includeEvents === true ? tx.list<AutomationEvent>('events').map((r) => clone(r.value)).slice(-(options.eventLimit === undefined ? 100 : integer(options.eventLimit, 'eventLimit', 1, 500))) : undefined
      return { ok: true as const, schema: AUTOMATION_SCHEMA, format: AUTOMATION_FORMAT, generatedAt: at, config, revision: tx.get<number>('meta', 'configRevision')?.value ?? 1, queue, runs, triggers, ...(events !== undefined ? { events } : {}) }
    })
  }
  setConfig(raw: unknown, options: AutomationMutationOptions & { expectedRevision?: number } = {}): { ok: true; config: AutomationConfig; revision: number; replayed: boolean } {
    const input = assertPlainRecord(raw, 'config'); expectOnlyKeys(input, ['maxConcurrentRuns', 'maxCatchUpOccurrences', 'defaultLeaseMs'], 'config'); if (Object.keys(input).length === 0) invalid('config must contain at least one field')
    const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId)
    return this.tx((tx) => this.receipt(tx, requestId, 'config.set', actor, input, at, () => {
      const current = this.configIn(tx); const revision = tx.get<number>('meta', 'configRevision')?.value ?? 1
      if (options.expectedRevision !== undefined && (typeof options.expectedRevision !== 'number' || !Number.isSafeInteger(options.expectedRevision) || options.expectedRevision < 0)) invalid('expectedRevision must be a non-negative integer')
      if (options.expectedRevision !== undefined && options.expectedRevision !== revision) throw new AutomationError(409, 'revision_conflict', 'configuration changed; refresh and retry', { currentRevision: revision, expectedRevision: options.expectedRevision })
      if (input.maxConcurrentRuns !== undefined) current.maxConcurrentRuns = integer(input.maxConcurrentRuns, 'maxConcurrentRuns', 1, 32)
      if (input.maxCatchUpOccurrences !== undefined) current.maxCatchUpOccurrences = integer(input.maxCatchUpOccurrences, 'maxCatchUpOccurrences', 1, 1000)
      if (input.defaultLeaseMs !== undefined) current.defaultLeaseMs = integer(input.defaultLeaseMs, 'defaultLeaseMs', 1000, 3_600_000)
      this.setMeta(tx, 'config', current); this.setMeta(tx, 'configRevision', revision + 1); this.audit(tx, at, 'config_updated', actor, { details: { revision: revision + 1, maxConcurrentRuns: current.maxConcurrentRuns } })
      return { ok: true as const, config: current, revision: revision + 1, replayed: false }
    }).value, at)
  }
  startRun(runId: unknown, options: AutomationRevisionOptions & { front?: boolean } = {} as AutomationRevisionOptions): { ok: true; run: AutomationRun; replayed: boolean } {
    const id = normalizeId(runId, 'runId'); const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId); const front = options.front === true
    return this.tx((tx) => this.receipt(tx, requestId, 'run.start', actor, { runId: id, expectedRevision: options.expectedRevision, front }, at, () => {
      const run = this.readRun(tx, id); this.requireRevision(run, options.expectedRevision); if (run.status !== 'staged') throw new AutomationError(409, 'run_not_staged', 'only a staged run can be started', { runId: id, status: run.status })
      run.status = 'queued'; this.bump(run); this.storeRun(tx, run, at); const queue = this.queueIn(tx); if (front) queue.unshift(id); else queue.push(id); this.setMeta(tx, 'queue', queue)
      this.audit(tx, at, 'run_started', actor, { runId: id, details: { status: 'queued', revision: run.revision } }); tx.put('runs', 'run:' + id, run)
      return { ok: true as const, run: clone(run), replayed: false }
    }).value, at)
  }
  pauseRun(runId: unknown, options: AutomationRevisionOptions & { reason?: string } = {} as AutomationRevisionOptions): { ok: true; run: AutomationRun; replayed: boolean; changed: boolean } {
    const id = normalizeId(runId, 'runId'); const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId); const reason = text(options.reason, 'reason', 500, false)
    return this.tx((tx) => this.receipt(tx, requestId, 'run.pause', actor, { runId: id, expectedRevision: options.expectedRevision, reason }, at, () => {
      const run = this.readRun(tx, id); this.requireRevision(run, options.expectedRevision)
      if (run.status === 'paused') return { ok: true as const, run: clone(run), replayed: false, changed: false }
      if (isGithubTerminal(run.status) || run.status === 'cancelling') throw new AutomationError(409, 'run_terminal', 'run cannot be paused from status ' + run.status, { runId: id, status: run.status })
      if (run.status !== 'queued' && run.status !== 'running' && run.status !== 'waiting_approval') throw new AutomationError(409, 'run_not_running', 'run cannot be paused from status ' + run.status, { runId: id, status: run.status })
      if (run.status === 'queued') this.setMeta(tx, 'queue', this.queueIn(tx).filter((q) => q !== id))
      run.status = 'paused'; delete run.finishedAt; this.bump(run); this.storeRun(tx, run, at); this.audit(tx, at, 'run_paused', actor, { runId: id, details: { revision: run.revision } })
      return { ok: true as const, run: clone(run), replayed: false, changed: true }
    }).value, at)
  }
  resumeRun(runId: unknown, options: AutomationRevisionOptions & { front?: boolean } = {} as AutomationRevisionOptions): { ok: true; run: AutomationRun; replayed: boolean; changed: boolean } {
    const id = normalizeId(runId, 'runId'); const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId); const front = options.front === true
    return this.tx((tx) => this.receipt(tx, requestId, 'run.resume', actor, { runId: id, expectedRevision: options.expectedRevision, front }, at, () => {
      const run = this.readRun(tx, id); this.requireRevision(run, options.expectedRevision)
      if (run.status === 'queued') return { ok: true as const, run: clone(run), replayed: false, changed: false }
      if (isGithubTerminal(run.status) || run.status === 'cancelling') throw new AutomationError(409, 'run_terminal', 'run cannot be resumed from status ' + run.status, { runId: id, status: run.status })
      if (run.status !== 'paused') throw new AutomationError(409, 'run_not_running', 'only a paused run can be resumed', { runId: id, status: run.status })
      const hasRunning = run.steps.some((s) => s.status === 'running'); run.status = hasRunning ? 'running' : 'queued'; this.bump(run); this.storeRun(tx, run, at); if (!hasRunning) { const queue = this.queueIn(tx).filter((q) => q !== id); if (front) queue.unshift(id); else queue.push(id); this.setMeta(tx, 'queue', queue) }
      this.audit(tx, at, 'run_resumed', actor, { runId: id, details: { revision: run.revision } }); tx.put('runs', 'run:' + id, run)
      return { ok: true as const, run: clone(run), replayed: false, changed: true }
    }).value, at)
  }
  cancelRun(runId: unknown, options: AutomationRevisionOptions & { reason?: string } = {} as AutomationRevisionOptions): { ok: true; run: AutomationRun; replayed: boolean; changed: boolean } {
    const id = normalizeId(runId, 'runId'); const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId); const reason = text(options.reason, 'reason', 500, false)
    return this.tx((tx) => this.receipt(tx, requestId, 'run.cancel', actor, { runId: id, expectedRevision: options.expectedRevision, reason }, at, () => {
      const run = this.readRun(tx, id); this.requireRevision(run, options.expectedRevision)
      if (run.status === 'cancelled') return { ok: true as const, run: clone(run), replayed: false, changed: false }
      if (isGithubTerminal(run.status)) throw new AutomationError(409, 'run_terminal', 'run is already terminal: ' + run.status, { runId: id, status: run.status })
      if (run.status === 'cancelling') return { ok: true as const, run: clone(run), replayed: false, changed: false }
      this.setMeta(tx, 'queue', this.queueIn(tx).filter((q) => q !== id))
      const hasRunning = run.steps.some((s) => s.status === 'running'); run.status = hasRunning ? 'cancelling' : 'cancelled'; if (!hasRunning) { this.cancelOpenSteps(run); run.finishedAt = at }
      this.bump(run); this.storeRun(tx, run, at); this.audit(tx, at, 'run_cancel_requested', actor, { runId: id, details: { status: run.status, reasonProvided: reason !== undefined } }); if (run.status === 'cancelled') this.audit(tx, at, 'run_cancelled', actor, { runId: id, details: { immediate: true, revision: run.revision } })
      return { ok: true as const, run: clone(run), replayed: false, changed: true }
    }).value, at)
  }
  reorderRun(runId: unknown, input: { expectedRevision: number; position?: number; beforeRunId?: string; afterRunId?: string }, options: AutomationMutationOptions = {}): { ok: true; run: AutomationRun; queue: string[]; replayed: boolean } {
    const id = normalizeId(runId, 'runId'); const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId)
    const raw = assertPlainRecord(input, 'reorder'); expectOnlyKeys(raw, ['expectedRevision', 'position', 'beforeRunId', 'afterRunId'], 'reorder')
    const selectors = [raw.position !== undefined, raw.beforeRunId !== undefined, raw.afterRunId !== undefined].filter(Boolean).length; if (selectors !== 1) invalid('reorder requires exactly one of position, beforeRunId or afterRunId')
    const position = raw.position === undefined ? undefined : integer(raw.position, 'position', 0, AUTOMATION_LIMITS.maxRuns - 1); const before = raw.beforeRunId === undefined ? undefined : normalizeId(raw.beforeRunId, 'beforeRunId'); const after = raw.afterRunId === undefined ? undefined : normalizeId(raw.afterRunId, 'afterRunId')
    return this.tx((tx) => this.receipt(tx, requestId, 'run.reorder', actor, { runId: id, expectedRevision: input.expectedRevision, position, before, after }, at, () => {
      const run = this.readRun(tx, id); this.requireRevision(run, input.expectedRevision); if (run.status !== 'queued') throw new AutomationError(409, 'run_not_queued', 'only queued runs can be reordered', { runId: id, status: run.status })
      const queue = this.queueIn(tx).filter((q) => q !== id); if (before !== undefined && before === id) invalid('beforeRunId cannot reference the moved run'); if (after !== undefined && after === id) invalid('afterRunId cannot reference the moved run')
      let index: number
      if (position !== undefined) index = Math.min(position, queue.length)
      else if (before !== undefined) { const i = queue.indexOf(before); if (i < 0) throw new AutomationError(409, 'run_not_queued', 'beforeRunId is not queued', { beforeRunId: before }); index = i }
      else { const i = queue.indexOf(after!); if (i < 0) throw new AutomationError(409, 'run_not_queued', 'afterRunId is not queued', { afterRunId: after }); index = i + 1 }
      queue.splice(index, 0, id); this.setMeta(tx, 'queue', queue); this.bump(run); this.storeRun(tx, run, at); this.audit(tx, at, 'run_reordered', actor, { runId: id, details: { position: index, revision: run.revision } })
      return { ok: true as const, run: clone(run), queue: [...queue], replayed: false }
    }).value, at)
  }

  approveStep(runId: unknown, stepId: unknown, options: AutomationRevisionOptions & { note?: string; approvalId?: string } = {} as AutomationRevisionOptions): { ok: true; run: AutomationRun; replayed: boolean } {
    const id = normalizeId(runId, 'runId'); const sid = normalizeId(stepId, 'stepId'); const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId); const note = optionalRawText(options.note, 'note', 1000)
    return this.tx((tx) => this.receipt(tx, requestId, 'step.approve', actor, { runId: id, stepId: sid, expectedRevision: options.expectedRevision, note, approvalId: options.approvalId }, at, () => {
      const run = this.readRun(tx, id); this.requireRevision(run, options.expectedRevision); const step = run.steps.find((s) => s.id === sid); if (step === undefined) throw new AutomationError(404, 'not_found', 'step not found: ' + sid, { runId: id, stepId: sid })
      if (step.status !== 'awaiting_approval') throw new AutomationError(409, 'step_not_awaiting_approval', 'step is not awaiting approval', { runId: id, stepId: sid, status: step.status })
      const approvalId = options.approvalId === undefined ? 'apr_' + randomUUID() : normalizeId(options.approvalId, 'approvalId')
      step.approval = { approvalId, approvedBy: actor, approvedAt: at, ...(note !== undefined ? { note } : {}), digest: stepDigest(run.id, step) }; step.status = 'pending'; delete step.error
      this.bump(run); this.refreshRun(tx, run, at); this.storeRun(tx, run, at); this.audit(tx, at, 'step_approved', actor, { runId: id, stepId: sid, details: { approvalId, revision: run.revision } })
      return { ok: true as const, run: clone(run), replayed: false }
    }).value, at)
  }
  resolveUnknownStep(runId: unknown, stepId: unknown, options: AutomationRevisionOptions & { resolution: 'completed' | 'failed' | 'retry'; output?: AutomationJsonValue; error?: string; note?: string } = {} as AutomationRevisionOptions & { resolution: 'completed' }): { ok: true; run: AutomationRun; replayed: boolean } {
    const id = normalizeId(runId, 'runId'); const sid = normalizeId(stepId, 'stepId'); const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId); const resolution = options.resolution
    if (resolution !== 'completed' && resolution !== 'failed' && resolution !== 'retry') invalid('resolution must be completed, failed or retry')
    const note = text(options.note, 'note', 1000, false); const errorText = text(options.error, 'error', 4000, false); const output = resolution === 'completed' ? this.assertSerializableOutput(options.output, 'output') : undefined
    return this.tx((tx) => this.receipt(tx, requestId, 'step.resolve_unknown', actor, { runId: id, stepId: sid, expectedRevision: options.expectedRevision, resolution, output, error: errorText, note }, at, () => {
      const run = this.readRun(tx, id); this.requireRevision(run, options.expectedRevision); const step = run.steps.find((s) => s.id === sid); if (step === undefined) throw new AutomationError(404, 'not_found', 'step not found: ' + sid, { runId: id, stepId: sid })
      if (step.status !== 'unknown') throw new AutomationError(409, 'step_not_unknown', 'step outcome is not unknown', { runId: id, stepId: sid, status: step.status })
      if (resolution === 'completed') { step.status = 'completed'; if (output !== undefined) step.output = clone(output); else delete step.output; delete step.error; step.finishedAt = at }
      else if (resolution === 'failed') { step.status = 'failed'; step.error = errorText ?? 'Resolved as failed by operator'; step.finishedAt = at }
      else { step.status = step.sideEffect && effectiveApproval(run.approvalPolicy, step) ? 'awaiting_approval' : 'pending'; delete step.error; delete step.finishedAt; delete step.dispatch; if (step.status === 'awaiting_approval') delete step.approval }
      this.bump(run); this.refreshRun(tx, run, at); this.storeRun(tx, run, at); this.audit(tx, at, 'step_unknown_resolved', actor, { runId: id, stepId: sid, details: { resolution, revision: run.revision } })
      return { ok: true as const, run: clone(run), replayed: false }
    }).value, at)
  }
  private applyStepResult(tx: DurableTransaction, run: AutomationRun, step: AutomationStep, raw: unknown, at: number, actor: string): void {
    const result: Record<string, unknown> = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    let status = result.status
    let output: AutomationJsonValue | undefined; let errorText = typeof result.error === 'string' ? result.error.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, 4000) : undefined; let retryable = result.retryable !== false
    if (status !== 'completed' && status !== 'failed' && status !== 'unknown') { errorText = 'executor returned an invalid result'; status = step.sideEffect ? 'unknown' : 'failed' }
    if (status === 'unknown' && !step.sideEffect) { status = 'failed'; retryable = true; errorText = errorText ?? 'safe step reported unknown outcome; retry is safe' }
    if (status === 'completed') {
      try { output = result.output === undefined || result.output === null ? result.output as undefined | null : jsonValue(result.output, 'output', AUTOMATION_LIMITS.maxOutputBytes) } catch (error) { if (error instanceof AutomationError) { status = step.sideEffect ? 'unknown' : 'failed'; errorText = 'executor returned invalid or oversized output' + (step.sideEffect ? ' after an external side effect' : ''); retryable = false } else throw error }
    }
    delete step.dispatch
    if (status === 'completed') {
      step.status = 'completed'; if (output !== undefined) step.output = clone(output); else delete step.output; delete step.error; step.finishedAt = at
      this.audit(tx, at, 'step_completed', actor, { runId: run.id, stepId: step.id, details: { attempt: step.attemptCount, revision: run.revision + 1 } })
    } else if (status === 'unknown' || (status === 'failed' && step.sideEffect)) {
      step.status = 'unknown'; step.error = errorText ?? 'external step outcome is unknown'; step.finishedAt = at
      this.audit(tx, at, 'step_unknown', actor, { runId: run.id, stepId: step.id, details: { attempt: step.attemptCount, revision: run.revision + 1 } })
    } else if (retryable && step.attemptCount < step.maxAttempts) {
      step.status = 'pending'; step.error = errorText ?? 'executor reported failure'; delete step.finishedAt
      this.audit(tx, at, 'step_retry_scheduled', actor, { runId: run.id, stepId: step.id, details: { attempt: step.attemptCount, maxAttempts: step.maxAttempts } })
    } else {
      step.status = 'failed'; step.error = errorText ?? 'executor reported failure'; step.finishedAt = at
      this.audit(tx, at, 'step_failed', actor, { runId: run.id, stepId: step.id, details: { attempt: step.attemptCount, revision: run.revision + 1 } })
    }
    this.bump(run); this.refreshRun(tx, run, at, actor); this.storeRun(tx, run, at)
  }
  completeStep(token: unknown, result: AutomationStepResult, options: { workerId?: string; now?: number } = {}): { ok: true; run: AutomationRun; step: AutomationStep } {
    if (typeof token !== 'string' || token.length < 8 || token.length > 200) invalid('dispatch token is invalid'); const at = this.nowOf(options.now)
    if (options.workerId !== undefined && (typeof options.workerId !== 'string' || !WORKER_RE.test(options.workerId))) invalid('workerId is invalid')
    return this.tx((tx) => {
      for (const run of this.allRuns(tx)) for (const step of run.steps) {
        if (step.dispatch?.token !== token) continue
        if (step.status !== 'running') throw new AutomationError(409, 'lease_lost', 'dispatch fence is no longer active', { runId: run.id, stepId: step.id })
        if (options.workerId !== undefined && step.dispatch.workerId !== options.workerId) throw new AutomationError(409, 'lease_lost', 'dispatch token belongs to another worker', { runId: run.id, stepId: step.id })
        if (at >= step.dispatch.leaseExpiresAt) throw new AutomationError(409, 'lease_expired', 'dispatch lease expired before completion was recorded', { runId: run.id, stepId: step.id })
        this.applyStepResult(tx, run, step, result, at, 'automation-worker'); return { ok: true as const, run: clone(run), step: clone(step) }
      }
      throw new AutomationError(409, 'lease_lost', 'dispatch token is unknown or already completed')
    }, at)
  }
  heartbeat(token: unknown, workerId: unknown, options: { now?: number; leaseMs?: number } = {}): { ok: true; runId: string; stepId: string; leaseExpiresAt: number } {
    if (typeof token !== 'string' || token.length < 8 || token.length > 200) invalid('dispatch token is invalid'); if (typeof workerId !== 'string' || !WORKER_RE.test(workerId)) invalid('workerId is invalid'); const at = this.nowOf(options.now)
    return this.tx((tx) => {
      const configured = this.configIn(tx).defaultLeaseMs; const leaseMs = options.leaseMs === undefined ? configured : integer(options.leaseMs, 'leaseMs', 1000, 3_600_000)
      for (const run of this.allRuns(tx)) for (const step of run.steps) {
        if (step.dispatch?.token !== token) continue
        if (step.status !== 'running') throw new AutomationError(409, 'lease_lost', 'dispatch fence is no longer active', { runId: run.id, stepId: step.id })
        if (step.dispatch.workerId !== workerId) throw new AutomationError(409, 'lease_lost', 'dispatch token belongs to another worker', { runId: run.id, stepId: step.id })
        if (at >= step.dispatch.leaseExpiresAt) throw new AutomationError(409, 'lease_expired', 'dispatch lease already expired', { runId: run.id, stepId: step.id })
        step.dispatch.leaseExpiresAt = at + leaseMs; run.updatedAt = at; tx.put('runs', 'run:' + run.id, run); return { ok: true as const, runId: run.id, stepId: step.id, leaseExpiresAt: step.dispatch.leaseExpiresAt }
      }
      throw new AutomationError(409, 'lease_lost', 'dispatch token is unknown or already completed')
    }, at)
  }
  private expireLeases(tx: DurableTransaction, at: number): { recoveredSteps: Array<{ runId: string; stepId: string; status: AutomationStepStatus }>; finalizedRuns: string[] } {
    const recoveredSteps: Array<{ runId: string; stepId: string; status: AutomationStepStatus }> = []; const finalizedRuns: string[] = []
    for (const run of this.allRuns(tx)) {
      let touched = false; const before = run.status
      for (const step of run.steps) {
        if (step.status !== 'running' || step.dispatch === undefined || step.dispatch.leaseExpiresAt > at) continue
        touched = true; delete step.dispatch; step.finishedAt = at
        if (step.sideEffect) { step.status = 'unknown'; step.error = 'worker lease expired during an external side-effect step; outcome unknown' }
        else if (step.attemptCount >= step.maxAttempts) { step.status = 'failed'; step.error = 'worker lease expired after the maximum number of attempts' }
        else { step.status = 'pending'; step.error = 'worker lease expired; safe step returned to the queue'; delete step.finishedAt }
        recoveredSteps.push({ runId: run.id, stepId: step.id, status: step.status })
      }
      if (!touched) continue
      this.bump(run); this.refreshRun(tx, run, at, 'automation-recovery'); this.storeRun(tx, run, at)
      if (before === 'cancelling' && run.status === 'cancelled') finalizedRuns.push(run.id)
      this.audit(tx, at, 'leases_recovered', 'automation-recovery', { runId: run.id, details: { status: run.status, recovered: recoveredSteps.filter((s) => s.runId === run.id).length } })
    }
    return { recoveredSteps, finalizedRuns }
  }
  recover(options: { now?: number } = {}): AutomationRecoveryReport {
    const at = this.nowOf(options.now)
    return this.tx((tx) => { const report = this.expireLeases(tx, at); return { ok: true as const, now: at, recoveredSteps: report.recoveredSteps, finalizedRuns: report.finalizedRuns } }, at)
  }
  private claimNext(tx: DurableTransaction, workerId: string, at: number, leaseMs: number): { claim: AutomationStepClaim | undefined; recoveredSteps: Array<{ runId: string; stepId: string; status: AutomationStepStatus }> } {
    const recoveredSteps = this.expireLeases(tx, at).recoveredSteps; const config = this.configIn(tx); let queue = this.queueIn(tx).filter((id) => tx.get<AutomationRun>('runs', 'run:' + id)?.value.status === 'queued'); this.setMeta(tx, 'queue', queue)
    let active = this.allRuns(tx).filter((r) => r.status === 'running' || r.status === 'cancelling')
    while (active.length < config.maxConcurrentRuns && queue.length > 0) {
      const id = queue.shift()!; this.setMeta(tx, 'queue', queue); const run = tx.get<AutomationRun>('runs', 'run:' + id)?.value; if (run === undefined || run.status !== 'queued') continue
      run.status = 'running'; if (run.startedAt === undefined) run.startedAt = at; this.bump(run); this.refreshRun(tx, run, at); this.storeRun(tx, run, at)
      this.audit(tx, at, 'run_activated', 'automation-scheduler', { runId: id, details: { status: run.status, revision: run.revision } })
      if (run.status === 'running') active = [...active, run]
    }
    const running = this.allRuns(tx).filter((r) => r.status === 'running').sort((a, b) => (a.startedAt ?? a.createdAt) - (b.startedAt ?? b.createdAt) || a.id.localeCompare(b.id))
    for (const run of running) {
      if (run.steps.some((s) => s.status === 'running')) continue
      const step = run.steps.find((s) => this.readyStep(s, run)); if (step === undefined) { const before = run.status; this.refreshRun(tx, run, at); if (run.status !== before) { this.bump(run); this.storeRun(tx, run, at) } continue }
      step.status = 'running'; step.attemptCount += 1; const token = randomUUID(); step.dispatch = { token, workerId, leasedAt: at, leaseExpiresAt: at + leaseMs, attempt: step.attemptCount }; if (step.startedAt === undefined) step.startedAt = at; delete step.finishedAt; delete step.error
      this.bump(run); this.storeRun(tx, run, at); this.audit(tx, at, 'step_claimed', 'automation-worker', { runId: run.id, stepId: step.id, details: { attempt: step.attemptCount, sideEffect: step.sideEffect } })
      const claim: AutomationStepClaim = { runId: run.id, stepId: step.id, attempt: step.attemptCount, token, idempotencyKey: 'agent-teams:automation:' + run.id + ':' + step.id + ':' + String(step.attemptCount), run: clone(run), step: clone(step) }
      return { claim, recoveredSteps }
    }
    return { claim: undefined, recoveredSteps }
  }
  async tick(workerId: string, options: AutomationTickOptions = {}): Promise<AutomationTickResult> {
    this.ensureOpen(); if (typeof workerId !== 'string' || !WORKER_RE.test(workerId)) invalid('workerId must match [A-Za-z0-9][A-Za-z0-9_.:-]{0,127}')
    const executor = options.executor ?? this.executor; if (typeof executor !== 'function') throw new AutomationError(400, 'invalid_request', 'an executor is required to tick automation')
    const at = this.nowOf(options.now); const configuredLease = this.tx((tx) => this.configIn(tx).defaultLeaseMs, at); const leaseMs = options.leaseMs === undefined ? configuredLease : integer(options.leaseMs, 'leaseMs', 1000, 3_600_000); const maxSteps = options.maxSteps === undefined ? AUTOMATION_LIMITS.maxStepsPerTick : integer(options.maxSteps, 'maxSteps', 1, AUTOMATION_LIMITS.maxStepsPerTick)
    const actor = actorOf(options.actor, 'automation-worker'); const result: AutomationTickResult = { workerId, now: at, processed: [], schedulesCreated: [], recoveredSteps: [], errors: [] }
    if (options.processTriggers !== false) { try { const due = this.materializeDueSchedules({ now: at, actor: 'scheduler' }); result.schedulesCreated.push(...due.createdRunIds) } catch (error) { if (error instanceof AutomationError && error.code === 'state_unavailable') throw error; result.errors.push({ runId: '', stepId: '', code: error instanceof AutomationError ? error.code : 'trigger_error', message: error instanceof Error ? error.message : String(error) }) } }
    const recovery = this.recover({ now: at }); result.recoveredSteps.push(...recovery.recoveredSteps)
    for (let processed = 0; processed < maxSteps; processed++) {
      const claimed = this.tx((tx) => this.claimNext(tx, workerId, at, leaseMs), at); if (claimed.claim === undefined) break
      const claim = claimed.claim; const context: AutomationExecutionContext = { runId: claim.runId, runName: claim.run.name, stepId: claim.stepId, step: clone(claim.step), run: clone(claim.run), attempt: claim.attempt, dispatchToken: claim.token, idempotencyKey: claim.idempotencyKey, now: at, actor }
      let raw: unknown
      try { raw = await executor(context) } catch (error) { const message = 'executor threw: ' + (error instanceof Error ? error.message : String(error)); raw = claim.step.sideEffect ? { status: 'unknown', error: message + ' (external outcome unknown)' } : { status: 'failed', error: message, retryable: true } }
      try { const completionAt = options.now === undefined ? this.nowOf(undefined) : at; const done = this.completeStep(claim.token, raw as AutomationStepResult, { workerId, now: completionAt }); result.processed.push({ runId: claim.runId, stepId: claim.stepId, attempt: claim.attempt, status: done.step.status, idempotencyKey: claim.idempotencyKey }) }
      catch (error) { result.errors.push({ runId: claim.runId, stepId: claim.stepId, code: error instanceof AutomationError ? error.code : 'completion_failed', message: error instanceof Error ? error.message : String(error) }) }
    }
    return result
  }

  private downstreamClosure(parent: AutomationRun, startId: string): Set<string> {
    const closure = new Set<string>([startId]); let changed = true
    while (changed) { changed = false; for (const s of parent.steps) if (!closure.has(s.id) && s.dependsOn.some((d) => closure.has(d))) { closure.add(s.id); changed = true } }
    return closure
  }
  private deriveRun(tx: DurableTransaction, parent: AutomationRun, kind: 'clone' | 'rerun_failed' | 'rerun_from', fromStepId: string | undefined, input: { name?: string; description?: string; staged?: boolean }, actor: string, at: number, requestId?: string): AutomationRun & { replayed: boolean } {
    if (parent.steps.some((s) => s.status === 'running')) throw new AutomationError(409, 'run_not_running', 'cannot branch a run while a step is still running; pause and wait for the in-flight step to finish', { runId: parent.id })
    let target: AutomationStep | undefined; let reset: Set<string>
    if (kind === 'clone') {
      reset = new Set(parent.steps.filter((s) => s.status !== 'completed').map((s) => s.id))
    } else {
      if (kind === 'rerun_from') { if (fromStepId === undefined) invalid('fromStepId is required for rerun_from'); target = parent.steps.find((s) => s.id === fromStepId); if (target === undefined) throw new AutomationError(404, 'not_found', 'fromStepId not found in parent run', { runId: parent.id, stepId: fromStepId }) }
      else { target = parent.steps.find((s) => s.status === 'failed' || s.status === 'unknown'); if (target === undefined) throw new AutomationError(409, 'no_failed_step', 'parent run has no failed or unknown step to rerun', { runId: parent.id }) }
      if (target.status === 'running') throw new AutomationError(409, 'run_not_running', 'cannot rerun a step that is still running', { runId: parent.id, stepId: target.id })
      if (target.status === 'completed' && target.sideEffect) throw new AutomationError(409, 'unsafe_rerun', 'refusing to repeat a completed external side-effect step', { runId: parent.id, stepId: target.id })
      reset = this.downstreamClosure(parent, target.id)
      const repeated = parent.steps.filter((s) => reset.has(s.id) && s.status === 'completed' && s.sideEffect)
      if (repeated.length > 0) throw new AutomationError(409, 'unsafe_rerun', 'rerun would repeat completed external side-effect steps', { runId: parent.id, stepIds: repeated.map((s) => s.id) })
    }
    const unknownEffects = parent.steps.filter((s) => reset.has(s.id) && s.status === 'unknown' && s.sideEffect)
    if (unknownEffects.length > 0) throw new AutomationError(409, 'unsafe_rerun', 'resolve unknown external side-effect outcomes before branching or rerunning', { runId: parent.id, stepIds: unknownEffects.map((s) => s.id) })
    this.checkCapacity(tx); const id = 'run_' + randomUUID(); const steps: AutomationStep[] = []
    for (const original of parent.steps) {
      if (reset.has(original.id)) {
        const fresh: AutomationStep = { id: original.id, runId: id, index: original.index, title: original.title, action: original.action, input: clone(original.input), dependsOn: [...original.dependsOn], sideEffect: original.sideEffect, requiresApproval: original.requiresApproval, maxAttempts: original.maxAttempts, attemptCount: 0, status: 'pending' }
        if (effectiveApproval(parent.approvalPolicy, fresh)) fresh.status = 'awaiting_approval'; steps.push(fresh)
      } else {
        const reused: AutomationStep = { ...clone(original), runId: id, status: 'completed', reusedFromRunId: parent.id }; delete reused.dispatch; steps.push(reused)
      }
    }
    const child: AutomationRun & { replayed?: boolean } = { id, name: input.name ?? parent.name + ' (' + kind.replace('_', ' ') + ')', ...(input.description !== undefined ? { description: input.description } : parent.description !== undefined ? { description: parent.description } : {}), ...(parent.teamId !== undefined ? { teamId: parent.teamId } : {}), status: input.staged === true ? 'staged' : 'queued', priority: parent.priority, revision: 1, createdAt: at, updatedAt: at, createdBy: actor, ...(requestId !== undefined ? { requestId } : {}), parentRunId: parent.id, branchKind: kind, ...(target !== undefined ? { branchPointStepId: target.id } : {}), approvalPolicy: parent.approvalPolicy, steps, ...(parent.github !== undefined ? { github: clone(parent.github) } : {}) }
    this.storeRun(tx, child, at); if (child.status === 'queued') { const queue = this.queueIn(tx); queue.push(id); this.setMeta(tx, 'queue', queue) }
    this.audit(tx, at, 'run_branched', actor, { runId: id, details: { parentRunId: parent.id, kind, reused: steps.filter((s) => s.reusedFromRunId !== undefined).length, reset: reset.size } })
    delete child.replayed; return { ...clone(child), replayed: false }
  }
  rerunRun(runId: unknown, options: AutomationRerunOptions = {}): AutomationRun & { replayed: boolean } {
    const id = normalizeId(runId, 'runId'); const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId); const name = options.name === undefined ? undefined : text(options.name, 'name', 160)!; const description = options.description === undefined ? undefined : optionalRawText(options.description, 'description', 4000); const fromStepId = options.fromStepId === undefined ? undefined : normalizeId(options.fromStepId, 'fromStepId'); const staged = booleanOr(options.staged, 'staged', false)
    const kind = fromStepId === undefined ? 'rerun_failed' as const : 'rerun_from' as const
    return this.tx((tx) => this.receipt(tx, requestId, 'run.rerun', actor, { runId: id, kind, fromStepId, name, description, staged }, at, () => { const parent = this.readRun(tx, id); return this.deriveRun(tx, parent, kind, fromStepId, { ...(name !== undefined ? { name } : {}), ...(description !== undefined ? { description } : {}), staged }, actor, at, requestId) }).value, at)
  }
  forkRun(runId: unknown, options: AutomationRerunOptions & { mode?: 'clone' | 'rerun_failed' | 'rerun_from' } = {}): AutomationRun & { replayed: boolean } {
    const id = normalizeId(runId, 'runId'); const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId); const mode = options.mode ?? 'clone'; if (mode !== 'clone' && mode !== 'rerun_failed' && mode !== 'rerun_from') invalid('mode must be clone, rerun_failed or rerun_from'); const name = options.name === undefined ? undefined : text(options.name, 'name', 160)!; const description = options.description === undefined ? undefined : optionalRawText(options.description, 'description', 4000); const fromStepId = options.fromStepId === undefined ? undefined : normalizeId(options.fromStepId, 'fromStepId'); const staged = booleanOr(options.staged, 'staged', false)
    if (mode === 'rerun_from' && fromStepId === undefined) invalid('fromStepId is required when mode is rerun_from')
    return this.tx((tx) => this.receipt(tx, requestId, 'run.fork', actor, { runId: id, mode, fromStepId, name, description, staged }, at, () => { const parent = this.readRun(tx, id); return this.deriveRun(tx, parent, mode, fromStepId, { ...(name !== undefined ? { name } : {}), ...(description !== undefined ? { description } : {}), staged }, actor, at, requestId) }).value, at)
  }
  compareRuns(baseRunId: unknown, candidateRunId: unknown, options: { now?: number } = {}): AutomationRunComparison {
    const baseId = normalizeId(baseRunId, 'baseRunId'); const candidateId = normalizeId(candidateRunId, 'candidateRunId'); const at = this.nowOf(options.now)
    return this.tx((tx) => {
      const base = this.readRun(tx, baseId); const candidate = this.readRun(tx, candidateId); const steps: AutomationCompareStep[] = []
      for (const b of base.steps) {
        const c = candidate.steps.find((s) => s.id === b.id); const baseStatus = b.status; const candidateStatus = c?.status ?? 'missing'; const outputChanged = c === undefined ? b.output !== undefined : automationDigest(comparableOutput(b.output)) !== automationDigest(comparableOutput(c.output)); const sameOutcome = c !== undefined && baseStatus === candidateStatus && !outputChanged
        steps.push({ stepId: b.id, title: b.title, baseStatus, candidateStatus, baseReused: b.reusedFromRunId !== undefined, candidateReused: c?.reusedFromRunId !== undefined, outputChanged, sameOutcome })
      }
      for (const c of candidate.steps) if (!base.steps.some((b) => b.id === c.id)) steps.push({ stepId: c.id, title: c.title, baseStatus: 'missing', candidateStatus: c.status, baseReused: false, candidateReused: c.reusedFromRunId !== undefined, outputChanged: true, sameOutcome: false })
      const count = (run: AutomationRun, statuses: AutomationStepStatus[]): number => run.steps.filter((s) => statuses.includes(s.status)).length
      const sameStatus = base.status === candidate.status; const sameOutcome = sameStatus && steps.every((s) => s.sameOutcome)
      return { ok: true as const, schema: 'agent-teams-run-comparison' as const, baseRunId: base.id, candidateRunId: candidate.id, generatedAt: at, baseStatus: base.status, candidateStatus: candidate.status, sameStatus, sameOutcome, steps, completedBase: count(base, ['completed']), completedCandidate: count(candidate, ['completed']), failedBase: count(base, ['failed', 'unknown']), failedCandidate: count(candidate, ['failed', 'unknown']), changedSteps: steps.filter((s) => !s.sameOutcome || s.outputChanged).map((s) => s.stepId), reusedStepsCandidate: candidate.steps.filter((s) => s.reusedFromRunId !== undefined).map((s) => s.id) }
    }, at)
  }

  getTrigger(triggerId: unknown): AutomationTrigger { const id = normalizeId(triggerId, 'triggerId'); return this.tx((tx) => { const record = tx.get<AutomationTrigger>('triggers', 'trg:' + id); if (record === undefined) throw new AutomationError(404, 'not_found', 'trigger not found: ' + id, { triggerId: id }); return clone(record.value) }) }
  listTriggers(): AutomationTrigger[] { return this.tx((tx) => tx.list<AutomationTrigger>('triggers', 'trg:').map((r) => clone(r.value)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) }
  saveTrigger(raw: SaveAutomationTriggerInput, options: AutomationMutationOptions & { expectedRevision?: number } = {}): AutomationTrigger & { replayed: boolean; created: boolean } {
    const input = assertPlainRecord(raw, 'trigger'); expectOnlyKeys(input, ['id', 'name', 'description', 'type', 'enabled', 'run', 'intervalMs', 'startAt', 'github'], 'trigger')
    const type = input.type as AutomationTriggerType; if (!AUTOMATION_TRIGGER_TYPES.includes(type)) invalid('trigger.type must be manual, schedule or github')
    const name = text(input.name, 'trigger.name', 160)!; const description = input.description === undefined ? undefined : optionalRawText(input.description, 'trigger.description', 2000)
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') invalid('trigger.enabled must be a boolean'); const enabled = input.enabled === undefined ? true : input.enabled as boolean
    const template = normalizeTemplate(input.run, 'trigger.run') as AutomationNormalizedRunTemplate; let intervalMs: number | undefined; let startAt: number | undefined; let github: AutomationGitHubFilter | undefined
    if (type === 'schedule') { if (input.intervalMs === undefined) invalid('schedule triggers require intervalMs'); intervalMs = integer(input.intervalMs, 'intervalMs', 1000, 2_592_000_000); if (input.startAt !== undefined) startAt = timestamp(input.startAt, 'startAt', 0); if (input.github !== undefined) invalid('schedule triggers cannot define github filters') }
    else if (type === 'github') { if (input.github === undefined) invalid('github triggers require github filter'); github = normalizeGithubFilter(input.github); if (input.intervalMs !== undefined || input.startAt !== undefined) invalid('github triggers cannot define schedule fields') }
    else { if (input.intervalMs !== undefined || input.startAt !== undefined) invalid('manual triggers cannot define schedule fields'); if (input.github !== undefined) invalid('manual triggers cannot define github filters') }
    if (options.expectedRevision !== undefined && (typeof options.expectedRevision !== 'number' || !Number.isSafeInteger(options.expectedRevision) || options.expectedRevision < 0)) invalid('expectedRevision must be a non-negative integer')
    const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId)
    return this.tx((tx) => this.receipt(tx, requestId, 'trigger.save', actor, { id: input.id ?? null, name, description: description ?? null, type, enabled, run: template, intervalMs: intervalMs ?? null, startAt: startAt ?? null, github: github ?? null, expectedRevision: options.expectedRevision ?? null }, at, () => {
      let existing: AutomationTrigger | undefined; let requestedId: string | undefined; if (input.id !== undefined) { requestedId = normalizeId(input.id, 'trigger.id'); const record = tx.get<AutomationTrigger>('triggers', 'trg:' + requestedId); existing = record === undefined ? undefined : clone(record.value) }
      if (existing === undefined) {
        if (options.expectedRevision !== undefined && options.expectedRevision !== 0) throw new AutomationError(409, 'revision_conflict', 'trigger does not exist at the expected revision', { currentRevision: 0, expectedRevision: options.expectedRevision })
        if (tx.list('triggers', 'trg:').length >= AUTOMATION_LIMITS.maxTriggers) throw new AutomationError(409, 'limit', 'trigger limit reached (' + String(AUTOMATION_LIMITS.maxTriggers) + ')')
      } else { if (options.expectedRevision === undefined) invalid('expectedRevision is required when updating a trigger'); if (existing.revision !== options.expectedRevision) throw new AutomationError(409, 'revision_conflict', 'trigger changed; refresh and retry with the current revision', { triggerId: existing.id, currentRevision: existing.revision, expectedRevision: options.expectedRevision }) ; if (existing.type !== type) invalid('trigger.type cannot be changed; create a new trigger instead') }
      const id = existing?.id ?? requestedId ?? 'trg_' + randomUUID(); const trigger: AutomationTrigger = { id, name, ...(description !== undefined ? { description } : {}), type, enabled, revision: existing === undefined ? 1 : existing.revision + 1, createdAt: existing?.createdAt ?? at, updatedAt: at, createdBy: existing?.createdBy ?? actor, run: clone(template), ...(type === 'schedule' ? { schedule: { intervalMs: intervalMs!, nextRunAt: existing?.schedule?.nextRunAt !== undefined && startAt === undefined ? existing.schedule.nextRunAt : (startAt ?? at + intervalMs!) } } : {}), ...(github !== undefined ? { github: clone(github) } : {}) }
      tx.put('triggers', 'trg:' + id, trigger); this.audit(tx, at, existing === undefined ? 'trigger_created' : 'trigger_updated', actor, { triggerId: id, details: { type, enabled, revision: trigger.revision } })
      return { ...clone(trigger), replayed: false, created: existing === undefined }
    }).value, at)
  }
  deleteTrigger(triggerId: unknown, input: DeleteAutomationTriggerInput, options: AutomationMutationOptions = {}): { ok: true; triggerId: string; deleted: true; replayed: boolean } {
    const id = normalizeId(triggerId, 'triggerId'); const raw = assertPlainRecord(input, 'delete'); expectOnlyKeys(raw, ['expectedRevision'], 'delete'); const expected = integer(raw.expectedRevision, 'expectedRevision', 0, Number.MAX_SAFE_INTEGER); const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId)
    return this.tx((tx) => this.receipt(tx, requestId, 'trigger.delete', actor, { triggerId: id, expectedRevision: expected }, at, () => {
      const record = tx.get<AutomationTrigger>('triggers', 'trg:' + id); if (record === undefined) throw new AutomationError(404, 'not_found', 'trigger not found: ' + id, { triggerId: id })
      if (record.value.revision !== expected) throw new AutomationError(409, 'revision_conflict', 'trigger changed; refresh and retry with the current revision', { triggerId: id, currentRevision: record.value.revision, expectedRevision: expected })
      tx.delete('triggers', 'trg:' + id); this.audit(tx, at, 'trigger_deleted', actor, { triggerId: id, details: { revision: record.value.revision } }); return { ok: true as const, triggerId: id, deleted: true as const, replayed: false }
    }).value, at)
  }
  fireTrigger(triggerId: unknown, options: AutomationMutationOptions & { expectedRevision?: number } = {}): AutomationRun & { replayed: boolean } {
    const id = normalizeId(triggerId, 'triggerId'); if (options.expectedRevision !== undefined && (typeof options.expectedRevision !== 'number' || !Number.isSafeInteger(options.expectedRevision) || options.expectedRevision < 0)) invalid('expectedRevision must be a non-negative integer'); const actor = actorOf(options.actor); const at = this.nowOf(options.now); const requestId = requestIdOf(options.requestId)
    return this.tx((tx) => this.receipt(tx, requestId, 'trigger.fire', actor, { triggerId: id, expectedRevision: options.expectedRevision }, at, () => {
      const record = tx.get<AutomationTrigger>('triggers', 'trg:' + id); if (record === undefined) throw new AutomationError(404, 'not_found', 'trigger not found: ' + id, { triggerId: id }); const trigger = record.value
      if (options.expectedRevision !== undefined && trigger.revision !== options.expectedRevision) throw new AutomationError(409, 'revision_conflict', 'trigger changed; refresh and retry with the current revision', { triggerId: id, currentRevision: trigger.revision, expectedRevision: options.expectedRevision })
      if (!trigger.enabled) throw new AutomationError(409, 'trigger_disabled', 'trigger is disabled', { triggerId: id }); if (trigger.type !== 'manual') throw new AutomationError(409, 'trigger_mismatch', 'only manual triggers can be fired directly', { triggerId: id, type: trigger.type })
      this.checkCapacity(tx); const runId = 'run_' + randomUUID(); const run = this.instantiateRun(trigger.run, runId, at, actor, { status: 'queued', triggerId: trigger.id, triggerOccurrence: 'manual:' + randomUUID(), ...(requestId !== undefined ? { requestId } : {}) })
      this.storeRun(tx, run, at); const queue = this.queueIn(tx); queue.push(runId); this.setMeta(tx, 'queue', queue); this.audit(tx, at, 'run_created', actor, { runId, triggerId: trigger.id, details: { status: 'queued', triggerType: 'manual', steps: run.steps.length } })
      return { ...clone(run), replayed: false }
    }).value, at)
  }
  materializeDueSchedules(options: { now?: number; actor?: string; max?: number } = {}): AutomationScheduleTickResult {
    const at = this.nowOf(options.now); const actor = actorOf(options.actor, 'scheduler'); const limit = options.max === undefined ? 1000 : integer(options.max, 'max', 1, 1000)
    return this.tx((tx) => {
      const config = this.configIn(tx); const createdRunIds: string[] = []; const processed: Array<{ triggerId: string; count: number; nextRunAt: number }> = []; const skippedOccurrences: Array<{ triggerId: string; skipped: number; nextRunAt: number }> = []
      const triggers = tx.list<AutomationTrigger>('triggers', 'trg:').map((r) => r.value).filter((t) => t.type === 'schedule' && t.enabled && t.schedule !== undefined && t.schedule.nextRunAt <= at).sort((a, b) => (a.schedule?.nextRunAt ?? 0) - (b.schedule?.nextRunAt ?? 0) || a.id.localeCompare(b.id))
      for (const trigger of triggers) {
        if (trigger.schedule === undefined) continue
        const remaining = limit - createdRunIds.length; if (remaining <= 0) break
        let count = 0; let changed = false; const interval = trigger.schedule.intervalMs
        // maxCatchUpOccurrences is a per-trigger, per-call catch-up bound. Oldest excess occurrences are explicitly skipped, never replayed forever.
        const dueCount = Math.floor((at - trigger.schedule.nextRunAt) / interval) + 1
        const allowance = Math.min(config.maxCatchUpOccurrences, remaining)
        if (dueCount > allowance) {
          const skipped = dueCount - allowance; trigger.schedule.nextRunAt += skipped * interval; changed = true
          skippedOccurrences.push({ triggerId: trigger.id, skipped, nextRunAt: trigger.schedule.nextRunAt })
          this.audit(tx, at, 'schedule_occurrences_skipped', actor, { triggerId: trigger.id, details: { skipped, nextRunAt: trigger.schedule.nextRunAt } })
        }
        while (trigger.schedule.nextRunAt <= at && createdRunIds.length < limit) {
          const scheduledAt = trigger.schedule.nextRunAt; const occurrence = 'schedule:' + trigger.id + ':' + String(scheduledAt)
          const delivered = this.receipt(tx, occurrence, 'schedule.materialize', actor, { triggerId: trigger.id, scheduledAt, revision: trigger.revision }, at, () => {
            this.checkCapacity(tx); const runId = 'run_' + randomUUID(); const run = this.instantiateRun(trigger.run as AutomationNormalizedRunTemplate, runId, at, actor, { status: 'queued', triggerId: trigger.id, triggerOccurrence: String(scheduledAt), requestId: occurrence })
            this.storeRun(tx, run, at); const queue = this.queueIn(tx); queue.push(runId); this.setMeta(tx, 'queue', queue); this.audit(tx, at, 'run_created', actor, { runId, triggerId: trigger.id, details: { status: 'queued', triggerType: 'schedule', scheduledAt } })
            return { runId }
          }, true).value
          if (!createdRunIds.includes(delivered.runId)) createdRunIds.push(delivered.runId)
          trigger.schedule.nextRunAt = scheduledAt + interval; changed = true; count++
        }
        if (changed) { trigger.updatedAt = at; tx.put('triggers', 'trg:' + trigger.id, trigger); processed.push({ triggerId: trigger.id, count, nextRunAt: trigger.schedule.nextRunAt }) }
      }
      return { ok: true as const, now: at, createdRunIds, processed, skippedOccurrences }
    }, at)
  }
  ingestGitHubEvent(raw: AutomationTriggerEventInput, options: { now?: number; actor?: string } = {}): AutomationIngestResult {
    const input = assertPlainRecord(raw, 'event') as Record<string, unknown>; expectOnlyKeys(input, ['eventId', 'kind', 'repository', 'issueNumber', 'issueTitle', 'actor', 'assignedTo', 'body', 'createdAt', 'trust', 'untrustedContent'], 'event')
    if (input.untrustedContent !== true || typeof input.trust !== 'string' || !TRUSTED_GITHUB_TRUST.has(input.trust)) throw new AutomationError(400, 'untrusted_event', 'only verified GitHub connector events with untrustedContent:true are accepted')
    const kind = input.kind; if (kind !== 'issue_assigned' && kind !== 'issue_comment') throw new AutomationError(400, 'untrusted_event', 'unsupported GitHub trigger event kind')
    const eventId = text(input.eventId, 'eventId', 200)!; if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(eventId)) throw new AutomationError(400,'untrusted_event','eventId is invalid')
    const repository = text(input.repository, 'repository', 220)!; if (!REPO_RE.test(repository)) throw new AutomationError(400, 'untrusted_event', 'repository must be owner/name')
    const issueNumber = input.issueNumber; if (typeof issueNumber !== 'number' || !Number.isSafeInteger(issueNumber) || issueNumber < 1) throw new AutomationError(400, 'untrusted_event', 'issueNumber must be a positive integer')
    const actor = text(input.actor, 'actor', 100)!; const assignedRaw = input.assignedTo; if (typeof assignedRaw !== 'string' || assignedRaw.length > 100 || hasControl(assignedRaw)) throw new AutomationError(400, 'untrusted_event', 'assignedTo must be a string'); const assignedTo = assignedRaw.trim()
    if (typeof input.body !== 'string' || input.body.length > 262_144) throw new AutomationError(400, 'untrusted_event', 'body must be bounded text')
    if (input.issueTitle !== undefined && (typeof input.issueTitle !== 'string' || input.issueTitle.length > 512 || hasControl(input.issueTitle))) throw new AutomationError(400, 'untrusted_event', 'issueTitle must be bounded single-line text')
    const createdAt = text(input.createdAt, 'createdAt', 64)!; if (!/^\d{4}-\d{2}-\d{2}T/.test(createdAt) || !Number.isFinite(Date.parse(createdAt))) throw new AutomationError(400, 'untrusted_event', 'createdAt must be an ISO-8601 timestamp')
    const at = this.nowOf(options.now); const event: AutomationTriggerEventInput = { eventId, kind, repository, issueNumber, actor, assignedTo, body: input.body, createdAt, trust: input.trust as AutomationTriggerEventInput['trust'], untrustedContent: true }
    return this.tx((tx) => {
      const triggers = tx.list<AutomationTrigger>('triggers', 'trg:').map((r) => r.value).sort((a, b) => a.id.localeCompare(b.id)); let accepted = 0; let duplicates = 0; let ignored = 0; const runIds: string[] = []
      for (const trigger of triggers) {
        if (trigger.type !== 'github' || trigger.github === undefined) continue
        if (!trigger.enabled) { ignored++; continue }
        const filter = trigger.github
        if (filter.event !== event.kind) { ignored++; continue }
        if (filter.botLogin === undefined || filter.assignedTo === undefined) { ignored++; continue }
        if (filter.repository !== undefined && filter.repository.toLowerCase() !== event.repository.toLowerCase()) { ignored++; continue }
        if (filter.actors !== undefined && !filter.actors.some((login) => login.toLowerCase() === event.actor.toLowerCase())) { ignored++; continue }
        if (filter.botLogin.toLowerCase() === event.actor.toLowerCase()) { ignored++; continue }
        if (filter.assignedTo.toLowerCase() !== filter.botLogin.toLowerCase()) { ignored++; continue }
        if (filter.assignedTo.toLowerCase() !== event.assignedTo.toLowerCase()) { ignored++; continue }
        if (event.kind === 'issue_comment') { const prefix = filter.commandPrefix ?? '/agent-teams'; const firstLine = event.body.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? ''; if (!(firstLine === prefix || firstLine.startsWith(prefix + ' '))) { ignored++; continue } }
        const deliveryKey = 'github:' + trigger.id + ':' + event.eventId
        const delivered = this.receipt(tx, deliveryKey, 'github.deliver', actor, { triggerId: trigger.id, eventId: event.eventId, eventDigest: automationDigest({ kind: event.kind, repository: event.repository, issueNumber: event.issueNumber, actor: event.actor, assignedTo: event.assignedTo, body: event.kind === 'issue_comment' ? event.body : '' }) }, at, () => {
          this.checkCapacity(tx); const runId = 'run_' + randomUUID(); const run = this.instantiateRun(trigger.run as AutomationNormalizedRunTemplate, runId, at, 'github-trigger:' + event.actor.slice(0, 48), { status: 'queued', triggerId: trigger.id, triggerOccurrence: event.eventId, requestId: deliveryKey, github: { eventId: event.eventId, kind: event.kind as AutomationTriggerKind, repository: event.repository, issueNumber: event.issueNumber, actor: event.actor, assignedTo: event.assignedTo } })
          this.storeRun(tx, run, at); const queue = this.queueIn(tx); queue.push(runId); this.setMeta(tx, 'queue', queue); this.audit(tx, at, 'run_created', 'github-trigger', { runId, triggerId: trigger.id, details: { status: 'queued', triggerType: 'github', eventId: event.eventId, repository: event.repository, issueNumber: event.issueNumber } })
          return { runId }
        }, true)
        runIds.push(delivered.value.runId); if (delivered.replayed) duplicates++; else accepted++
      }
      if (accepted > 0) this.audit(tx, at, 'github_event_ingested', actorOf(options.actor, 'github-connector'), { details: { eventId: event.eventId, kind: event.kind, accepted, duplicates } })
      return { ok: true as const, eventId: event.eventId, duplicates, accepted, ignored, runIds }
    }, at)
  }
  close(): void { if (this.closed) return; this.closed = true; this.store.close() }
}
