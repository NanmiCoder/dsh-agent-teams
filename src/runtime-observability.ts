/**
 * Runtime observability integration for AgentTeams v0.4.
 *
 * Bridges two pure core modules into the live plugin runtime:
 * - TraceStore (bounded, redacted, replayable correlation traces)
 * - UsageBudgetLedger (durable scoped token/USD budgets with estimate->actual reconciliation)
 *
 * Design invariants:
 * - Observability never breaks tool or host hooks: every handler is wrapped and
 *   degraded conditions become diagnostics instead of thrown errors.
 * - Model/tool/approval/retry trace payloads store metadata only. Tool arguments,
 *   message content and user prompts are never persisted; only character counts
 *   used for conservative token estimates leave the in-memory session state.
 * - Budget actions are executed at most once per exhausted/warning action id and
 *   are journalled durably before the next action runs. The ledger is never reset
 *   by restarts, explicit team resume, or halt; a fresh action is only armed after
 *   an explicit resume moves a previously paused team back to "running".
 * - A ledger or journal fault fails closed: no action is executed and the state
 *   is left untouched for the operator.
 *
 * @module dsh-agent-teams/runtime-observability
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { buildTeamInsights, type InsightsInput, type InsightsReport, type InsightsTraceEventLike } from './team-insights.ts'
import {
  TraceStore,
  type TraceApprovalDecision,
  type TraceEvent,
  type TraceEventStatus,
  type TraceExportFilter,
  type TraceMetadata,
  type TraceMetadataValue,
  type TraceQueryFilter,
  type TraceQueryPage,
  type TraceRecord,
} from './trace-store.ts'
import {
  UsageBudgetLedger,
  UsageBudgetLedgerError,
  USAGE_ACTION_KINDS,
  validateLedgerConfig,
  type UsageActionKind,
  type UsageBudgetAction,
  type UsageBudgetRule,
  type UsageEvaluation,
  type UsageLedgerConfig,
  type UsageReport,
  type UsageScopeBudgetView,
  type UsageSource,
} from './usage-budget-ledger.ts'
import { effectiveRuntimeControl, readTeam } from './state.ts'
import type { TeamState } from './types.ts'
import type { TokenCounts } from './resource-governor.ts'

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

export const OBSERVABILITY_SCHEMA = 'agent-teams-runtime-observability'
export const OBSERVABILITY_VERSION = 1
export const OBSERVABILITY_JOURNAL_SCHEMA = 'agent-teams-usage-budget-action-journal'
export const OBSERVABILITY_JOURNAL_VERSION = 1
export const OBSERVABILITY_LEDGER_FILE = 'usage-budget-ledger.json'
export const OBSERVABILITY_JOURNAL_FILE = 'usage-budget-actions.json'
export const OBSERVABILITY_DEFAULT_TRACES_DIR = 'traces'
export const OBSERVABILITY_DEFAULT_PROJECT_ID = 'default'
export const OBSERVABILITY_DEFAULT_POLL_INTERVAL_MS = 2000
export const OBSERVABILITY_MIN_POLL_INTERVAL_MS = 200
export const OBSERVABILITY_MAX_POLL_INTERVAL_MS = 3_600_000
export const OBSERVABILITY_DEFAULT_ESTIMATE_CHARS_PER_TOKEN = 4
export const OBSERVABILITY_MAX_ESTIMATE_CHARS_PER_TOKEN = 64
export const OBSERVABILITY_MAX_ESTIMATE_CHARS = 20_000_000
export const OBSERVABILITY_MAX_DIAGNOSTICS = 100
export const OBSERVABILITY_MAX_NOTICES = 50
export const OBSERVABILITY_MAX_SESSIONS = 1024
const BINDING_CACHE_TTL_MS = 1000
const MAX_TRACKED_TOOL_CALLS = 256

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

export class ObservabilityConfigError extends Error {
  readonly code = 'invalid_config' as const
  readonly field?: string

  constructor(message: string, field?: string) {
    super(field === undefined ? message : field + ': ' + message)
    this.name = 'ObservabilityConfigError'
    if (field !== undefined) this.field = field
  }
}

export interface ObservabilityTracesConfig {
  /** Tracing is opt-in; legacy teams without this block write no trace files. */
  readonly enabled?: boolean
  /** Relative directory below each workspace state root; defaults to "traces". */
  readonly dir?: string
  readonly maxSegmentBytes?: number
  readonly maxSegments?: number
  readonly maxEventBytes?: number
  readonly maxQueryLimit?: number
}

/** Plugin configuration block "observability" (validated; unknown keys rejected). */
export interface ObservabilityConfig {
  readonly traces?: ObservabilityTracesConfig
  readonly budgets?: UsageLedgerConfig
  /** Project identity used for "project" scoped budget rules in this workspace. */
  readonly projectId?: string
  readonly pollIntervalMs?: number
  /** Conservative characters-per-token divisor used only when the host exposes no actual usage. */
  readonly estimateCharsPerToken?: number
}

export interface ResolvedObservabilityTracesConfig {
  readonly enabled: boolean
  readonly dir: string
  readonly maxSegmentBytes?: number
  readonly maxSegments?: number
  readonly maxEventBytes?: number
  readonly maxQueryLimit?: number
}

export interface ResolvedObservabilityConfig {
  readonly traces: ResolvedObservabilityTracesConfig
  readonly budgets?: UsageLedgerConfig
  readonly budgetsEnabled: boolean
  readonly projectId: string
  readonly pollIntervalMs: number
  readonly estimateCharsPerToken: number
}

const OBSERVABILITY_KEYS = ['traces', 'budgets', 'projectId', 'pollIntervalMs', 'estimateCharsPerToken'] as const
const TRACES_KEYS = ['enabled', 'dir', 'maxSegmentBytes', 'maxSegments', 'maxEventBytes', 'maxQueryLimit'] as const

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function failConfig(message: string, field?: string): never {
  throw new ObservabilityConfigError(message, field)
}

function readPositiveInteger(value: unknown, field: string, fallback: number | undefined, min: number, max: number): number | undefined {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    failConfig('must be an integer between ' + String(min) + ' and ' + String(max), field)
  }
  return value
}

function hasControlCharacters(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function isSafeRelativeDir(value: string): boolean {
  if (value.length === 0 || value.length > 200) return false
  if (isAbsolute(value) || value.includes('\\') || value.includes(':')) return false
  const segments = value.split('/')
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') return false
    if (!/^[A-Za-z0-9._-]+$/.test(segment)) return false
  }
  return true
}

/**
 * Validate the plugin "observability" config block. Undefined means "disabled"
 * and keeps the v0.3 behavior (no trace files, no usage ledger).
 */
export function normalizeObservabilityConfig(raw: unknown): ResolvedObservabilityConfig {
  if (raw === undefined) {
    return Object.freeze({
      traces: Object.freeze({ enabled: false, dir: OBSERVABILITY_DEFAULT_TRACES_DIR }),
      budgetsEnabled: false,
      projectId: OBSERVABILITY_DEFAULT_PROJECT_ID,
      pollIntervalMs: OBSERVABILITY_DEFAULT_POLL_INTERVAL_MS,
      estimateCharsPerToken: OBSERVABILITY_DEFAULT_ESTIMATE_CHARS_PER_TOKEN,
    })
  }
  if (!isPlainRecord(raw)) failConfig('observability config must be an object')
  for (const key of Object.keys(raw)) {
    if (raw[key] !== undefined && !(OBSERVABILITY_KEYS as readonly string[]).includes(key)) {
      failConfig('unknown field "' + key + '"', key)
    }
  }
  let traces: ResolvedObservabilityTracesConfig = Object.freeze({ enabled: false, dir: OBSERVABILITY_DEFAULT_TRACES_DIR })
  if (raw['traces'] !== undefined) {
    const rawTraces = raw['traces']
    if (!isPlainRecord(rawTraces)) failConfig('must be an object', 'traces')
    for (const key of Object.keys(rawTraces)) {
      if (rawTraces[key] !== undefined && !(TRACES_KEYS as readonly string[]).includes(key)) {
        failConfig('unknown field "' + key + '"', 'traces.' + key)
      }
    }
    const enabledRaw = rawTraces['enabled']
    if (enabledRaw !== undefined && typeof enabledRaw !== 'boolean') failConfig('must be a boolean', 'traces.enabled')
    let dir = OBSERVABILITY_DEFAULT_TRACES_DIR
    const dirRaw = rawTraces['dir']
    if (dirRaw !== undefined) {
      if (typeof dirRaw !== 'string' || !isSafeRelativeDir(dirRaw)) {
        failConfig('must be a safe relative directory below the workspace state root', 'traces.dir')
      }
      dir = dirRaw
    }
    const maxSegmentBytes = readPositiveInteger(rawTraces['maxSegmentBytes'], 'traces.maxSegmentBytes', undefined, 1024, 1_073_741_824)
    const maxSegments = readPositiveInteger(rawTraces['maxSegments'], 'traces.maxSegments', undefined, 1, 10_000)
    const maxEventBytes = readPositiveInteger(rawTraces['maxEventBytes'], 'traces.maxEventBytes', undefined, 256, 16_777_216)
    const maxQueryLimit = readPositiveInteger(rawTraces['maxQueryLimit'], 'traces.maxQueryLimit', undefined, 1, 100_000)
    traces = Object.freeze({
      enabled: enabledRaw === true,
      dir,
      ...maxSegmentBytes === undefined ? {} : { maxSegmentBytes },
      ...maxSegments === undefined ? {} : { maxSegments },
      ...maxEventBytes === undefined ? {} : { maxEventBytes },
      ...maxQueryLimit === undefined ? {} : { maxQueryLimit },
    })
  }
  let budgets: UsageLedgerConfig | undefined
  if (raw['budgets'] !== undefined) {
    const rawBudgets = raw['budgets']
    if (!isPlainRecord(rawBudgets)) failConfig('must be an object', 'budgets')
    try {
      validateLedgerConfig(rawBudgets as UsageLedgerConfig)
    } catch (error: unknown) {
      if (error instanceof UsageBudgetLedgerError) failConfig(error.message, 'budgets')
      throw error
    }
    budgets = rawBudgets as UsageLedgerConfig
  }
  let projectId = OBSERVABILITY_DEFAULT_PROJECT_ID
  if (raw['projectId'] !== undefined) {
    const value = raw['projectId']
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > 160 || hasControlCharacters(value)) {
      failConfig('must be a non-empty string of at most 160 characters without control characters', 'projectId')
    }
    projectId = value
  }
  const pollIntervalMs = readPositiveInteger(raw['pollIntervalMs'], 'pollIntervalMs', OBSERVABILITY_DEFAULT_POLL_INTERVAL_MS, OBSERVABILITY_MIN_POLL_INTERVAL_MS, OBSERVABILITY_MAX_POLL_INTERVAL_MS)!
  const estimateCharsPerToken = readPositiveInteger(raw['estimateCharsPerToken'], 'estimateCharsPerToken', OBSERVABILITY_DEFAULT_ESTIMATE_CHARS_PER_TOKEN, 1, OBSERVABILITY_MAX_ESTIMATE_CHARS_PER_TOKEN)!
  return Object.freeze({
    traces,
    ...budgets === undefined ? {} : { budgets },
    budgetsEnabled: budgets !== undefined,
    projectId,
    pollIntervalMs,
    estimateCharsPerToken,
  })
}

/** Alias used by plugin config parsing. */
export const parseObservabilityConfig = normalizeObservabilityConfig

/* -------------------------------------------------------------------------- */
/* Public result and dependency shapes                                        */
/* -------------------------------------------------------------------------- */

export interface ObservabilityRootInput {
  readonly workspacePath: string
  readonly stateRoot: string
}

export interface ObservabilityActionOutcome {
  readonly applied: boolean
  readonly detail?: string
}

export interface ObservabilityActionContext {
  readonly workspacePath: string
  readonly stateRoot: string
  readonly teamId: string
  readonly action: UsageBudgetAction
}

export interface ObservabilityBudgetNotice {
  readonly id: string
  readonly atMs: number
  readonly stateRoot: string
  readonly teamId: string
  readonly actionId: string
  readonly kind: UsageActionKind
  readonly budgetState: 'warning' | 'exhausted'
  readonly scope: string
  readonly scopeId: string
  readonly ruleId: string
  readonly reasons: readonly string[]
  readonly summary: string
  readonly suggestedModel: string | null
}

export interface ObservabilityDeps {
  readonly now?: () => number
  /** Enumerate workspace state roots that hold team state; called on every poll/binding miss. */
  readonly listRoots: () => Promise<readonly ObservabilityRootInput[]> | readonly ObservabilityRootInput[]
  readonly projectIdForTeam?: (teamId: string) => string | undefined
  readonly pauseTeam?: (context: ObservabilityActionContext) => Promise<ObservabilityActionOutcome>
  readonly stopTeam?: (context: ObservabilityActionContext) => Promise<ObservabilityActionOutcome>
  readonly downgradeModel?: (context: ObservabilityActionContext & { readonly model: string }) => Promise<ObservabilityActionOutcome>
  readonly notify?: (notice: ObservabilityBudgetNotice) => void | Promise<void>
  readonly warn?: (message: string) => void
}

export type ObservabilityDiagnosticCode =
  | 'trace_append_failed'
  | 'trace_store_unavailable'
  | 'ledger_unavailable'
  | 'usage_record_failed'
  | 'usage_record_rejected'
  | 'journal_unavailable'
  | 'journal_corrupt'
  | 'poll_failed'
  | 'action_failed'
  | 'action_executor_unavailable'
  | 'notify_failed'

export interface ObservabilityDiagnostic {
  readonly atMs: number
  readonly code: ObservabilityDiagnosticCode
  readonly message: string
  readonly stateRoot?: string
}

export interface ObservabilityBudgetReport {
  readonly schema: typeof OBSERVABILITY_SCHEMA
  readonly version: typeof OBSERVABILITY_VERSION
  readonly generatedAtMs: number
  readonly stateRoot: string
  readonly projectId: string
  readonly ledgerFile: string
  readonly report: UsageReport
}

export const MAX_INSIGHTS_TRACE_RECORDS = 10_000
export interface InsightsRuntimeResult {
  readonly report: InsightsReport
  readonly evidence: {
    readonly tracing: { readonly enabled: boolean; readonly recordsScanned: number; readonly recordsUsed: number; readonly truncated: boolean }
    readonly usage: { readonly enabled: boolean; readonly requestsUsed: number; readonly costNotice: string | null }
    readonly ratesConfigured: boolean
  }
}

export interface ObservabilityPollResult {
  readonly ran: boolean
  readonly reason?: 'disabled' | 'poll_in_progress' | 'disposed'
  readonly atMs: number
  readonly executedActionIds: readonly string[]
  readonly failures: readonly string[]
}

export interface ObservabilityStatus {
  readonly schema: typeof OBSERVABILITY_SCHEMA
  readonly version: typeof OBSERVABILITY_VERSION
  readonly generatedAtMs: number
  readonly tracing: { readonly enabled: boolean; readonly dir: string }
  readonly budgets: {
    readonly enabled: boolean
    readonly projectId: string
    readonly pollIntervalMs: number
    readonly running: boolean
    readonly lastPollAtMs: number | null
    readonly lastPollError: string | null
    readonly evaluations: Readonly<Record<string, { readonly atMs: number; readonly state: string; readonly summary: { readonly ok: number; readonly warning: number; readonly exhausted: number }; readonly actionIds: readonly string[] }>>
  }
  readonly diagnostics: readonly ObservabilityDiagnostic[]
  readonly notices: readonly ObservabilityBudgetNotice[]
}

/* -------------------------------------------------------------------------- */
/* Journal                                                                    */
/* -------------------------------------------------------------------------- */

interface JournalActionEntry {
  readonly status: 'done' | 'failed' | 'skipped'
  readonly atMs: number
  readonly detail?: string
}

interface TeamActionJournal {
  epoch: number
  latched: boolean
  actions: Record<string, JournalActionEntry>
  updatedAtMs: number
}

interface BudgetActionJournalFile {
  schema: typeof OBSERVABILITY_JOURNAL_SCHEMA
  version: typeof OBSERVABILITY_JOURNAL_VERSION
  teams: Record<string, TeamActionJournal>
}

function freshJournal(): BudgetActionJournalFile {
  return { schema: OBSERVABILITY_JOURNAL_SCHEMA, version: OBSERVABILITY_JOURNAL_VERSION, teams: {} }
}

function freshTeamJournal(nowMs: number): TeamActionJournal {
  return { epoch: 1, latched: false, actions: {}, updatedAtMs: nowMs }
}

function parseJournal(text: string): BudgetActionJournalFile {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { throw new Error('budget action journal is not valid JSON') }
  if (!isPlainRecord(raw)) throw new Error('budget action journal must be an object')
  if (raw['schema'] !== OBSERVABILITY_JOURNAL_SCHEMA || raw['version'] !== OBSERVABILITY_JOURNAL_VERSION) {
    throw new Error('budget action journal has an unsupported schema or version')
  }
  const rawTeams = raw['teams']
  if (!isPlainRecord(rawTeams)) throw new Error('budget action journal teams must be an object')
  const journal = freshJournal()
  for (const [teamId, rawTeam] of Object.entries(rawTeams)) {
    if (!isPlainRecord(rawTeam) || typeof rawTeam['epoch'] !== 'number' || typeof rawTeam['latched'] !== 'boolean' || !isPlainRecord(rawTeam['actions'])) {
      throw new Error('budget action journal team entry is malformed')
    }
    const actions: Record<string, JournalActionEntry> = {}
    for (const [actionId, rawEntry] of Object.entries(rawTeam['actions'])) {
      if (!isPlainRecord(rawEntry)) throw new Error('budget action journal entry is malformed')
      const status = rawEntry['status']
      if (status !== 'done' && status !== 'failed' && status !== 'skipped') throw new Error('budget action journal entry status is invalid')
      const atMs = rawEntry['atMs']
      if (typeof atMs !== 'number' || !Number.isSafeInteger(atMs) || atMs < 0) throw new Error('budget action journal entry atMs is invalid')
      const detail = rawEntry['detail']
      if (detail !== undefined && typeof detail !== 'string') throw new Error('budget action journal entry detail is invalid')
      actions[actionId] = Object.freeze({ status, atMs, ...detail === undefined ? {} : { detail } })
    }
    journal.teams[teamId] = {
      epoch: Math.max(1, Math.floor(rawTeam['epoch'] as number)),
      latched: rawTeam['latched'],
      actions,
      updatedAtMs: typeof rawTeam['updatedAtMs'] === 'number' ? rawTeam['updatedAtMs'] : 0,
    }
  }
  return journal
}

/* -------------------------------------------------------------------------- */
/* Small pure helpers                                                         */
/* -------------------------------------------------------------------------- */

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 400 ? text.slice(0, 400) + '...' : text
}

function sanitizeIdentifier(raw: string, fallback: string, maxLength = 160): string {
  let out = ''
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0
    out += code <= 0x1f || code === 0x7f ? '_' : ch
  }
  out = out.trim()
  if (out.length === 0) out = fallback
  return out.length > maxLength ? out.slice(0, maxLength) : out
}

function sanitizeTextField(raw: string | undefined, fallback: string, maxLength: number): string {
  if (raw === undefined) return fallback
  const cleaned = sanitizeIdentifier(raw, fallback, maxLength)
  return cleaned.length === 0 ? fallback : cleaned
}

function sanitizeModel(raw: string | undefined): string {
  return sanitizeTextField(raw, 'unknown', 160)
}

function sanitizeErrorCode(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (/^[A-Za-z0-9_.:-]{1,64}$/.test(text)) return text
  return 'unknown'
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function asNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function nonNegativeDuration(delta: number): number {
  if (!Number.isFinite(delta) || delta < 0) return 0
  return Math.min(Math.floor(delta), Number.MAX_SAFE_INTEGER)
}

function sessionKey(sessionId: string): string {
  if (/^[A-Za-z0-9._:@-]{1,80}$/.test(sessionId)) return sessionId
  return 's' + createHash('sha256').update(sessionId).digest('hex').slice(0, 24)
}

/** Deterministic request id shared by the estimate recorded at step start and its actual reconciliation. */
export function traceRequestIdForStep(sessionId: string, turn: number, step: number): string {
  const safeTurn = Number.isSafeInteger(turn) && turn >= 0 ? turn : 0
  const safeStep = Number.isSafeInteger(step) && step >= 0 ? step : 0
  return sanitizeIdentifier(sessionKey(sessionId) + ':t' + String(safeTurn) + ':s' + String(safeStep), 'request', 160)
}

/** Conservative token estimate from observed character counts; never used when actual usage is available. */
export function estimateTokensFromChars(chars: number, charsPerToken: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0
  const divisor = Number.isFinite(charsPerToken) && charsPerToken >= 1 ? charsPerToken : OBSERVABILITY_DEFAULT_ESTIMATE_CHARS_PER_TOKEN
  return Math.min(Math.ceil(chars / divisor), Number.MAX_SAFE_INTEGER)
}

/**
 * Count only textual payload characters of a message/content value. Used for
 * estimate accounting; the text itself never leaves this function.
 */
function contentLength(value: unknown, depth = 0): number {
  if (depth > 6) return 0
  if (typeof value === 'string') return value.length
  if (Array.isArray(value)) {
    let total = 0
    for (const item of value) total += contentLength(item, depth + 1)
    return total
  }
  const record = asRecord(value)
  if (record === undefined) return 0
  let total = 0
  for (const key of ['content', 'text', 'thinking', 'reasoning']) {
    const field = record[key]
    if (typeof field === 'string') total += field.length
    else if (field !== undefined && typeof field === 'object') total += contentLength(field, depth + 1)
  }
  return total
}

interface ActualUsage {
  readonly normalized: TokenCounts
  readonly raw: Record<string, number>
}

/** Map host provider usage (TokenUsage) to ledger token categories. Absent usage is not an error: callers fall back to estimates. */
function parseActualUsage(value: unknown): ActualUsage | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const inputTokens = asNonNegativeInt(record['inputTokens'])
  const outputTokens = asNonNegativeInt(record['outputTokens'])
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const cacheReadTokens = asNonNegativeInt(record['cacheReadTokens']) ?? 0
  const cacheWriteTokens = asNonNegativeInt(record['cacheWriteTokens']) ?? 0
  const raw: Record<string, number> = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
  const reasoning = asNonNegativeInt(record['reasoningTokens'])
  if (reasoning !== undefined) raw['reasoningTokens'] = reasoning
  return {
    normalized: { input: inputTokens, output: outputTokens, cacheRead: cacheReadTokens, cacheWrite: cacheWriteTokens },
    raw,
  }
}

function parseApprovalDecision(data: Record<string, unknown>): TraceApprovalDecision {
  let raw: unknown = data['decision']
  const nested = asRecord(raw)
  if (nested !== undefined) raw = nested['kind'] ?? nested['type'] ?? nested['decision']
  if (typeof raw !== 'string') raw = data['outcome'] ?? data['result']
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase()
    if (normalized === 'approved' || normalized === 'approve' || normalized === 'allowed' || normalized === 'allow' || normalized === 'accepted' || normalized === 'accept') return 'approved'
    if (normalized === 'denied' || normalized === 'deny' || normalized === 'rejected' || normalized === 'reject' || normalized === 'blocked' || normalized === 'forbidden') return 'denied'
    if (normalized === 'expired' || normalized === 'timeout' || normalized === 'timed_out') return 'expired'
    if (normalized === 'pending' || normalized === 'asked' || normalized === 'ask') return 'pending'
  }
  if (data['approved'] === true || data['allowed'] === true) return 'approved'
  if (data['approved'] === false || data['allowed'] === false) return 'denied'
  return 'pending'
}

function approvalStatus(decision: TraceApprovalDecision): TraceEventStatus {
  if (decision === 'approved') return 'ok'
  if (decision === 'denied') return 'error'
  if (decision === 'expired') return 'cancelled'
  return 'pending'
}

/* -------------------------------------------------------------------------- */
/* Session correlation state                                                  */
/* -------------------------------------------------------------------------- */

export interface ObservabilitySessionBinding {
  readonly stateRoot: string
  readonly teamId: string
  readonly role: 'captain' | 'member'
  readonly memberId?: string
  readonly taskId?: string
  readonly attemptId?: string
}

interface CachedBinding {
  readonly binding: ObservabilitySessionBinding | undefined
  readonly expiresAtMs: number
}

interface StepState {
  readonly turn: number
  readonly step: number
  readonly requestId: string
  readonly startedAtMs: number
  readonly plannedInputChars: number
  recorded: boolean
}

interface TrackedToolCall {
  readonly atMs: number
  readonly toolName: string
}

interface SessionRuntimeState {
  model?: string
  provider?: string
  pendingInputChars: number
  step?: StepState
  readonly toolCalls: Map<string, TrackedToolCall>
  readonly approvals: Map<string, number>
}

function freshSessionState(): SessionRuntimeState {
  return { pendingInputChars: 0, toolCalls: new Map(), approvals: new Map() }
}

/**
 * Immutable per-event correlation snapshot captured synchronously when the host
 * delivers the event. Async trace/ledger work must never read the live session
 * state: a later step/start or turn/end can arrive before the queued handler runs.
 */
interface PreparedSessionEvent {
  step: StepState | undefined
  model: string | undefined
  provider: string | undefined
  spanId: string
  toolName: string
  toolKey: string | undefined
  tracked: TrackedToolCall | undefined
  approvalId: string
  approvalTool: string | undefined
  approvalStartedAt: number | undefined
  errorCode: string | undefined
}

function blankPreparedEvent(state: SessionRuntimeState): PreparedSessionEvent {
  return {
    step: state.step,
    model: state.model,
    provider: state.provider,
    spanId: '',
    toolName: '',
    toolKey: undefined,
    tracked: undefined,
    approvalId: '',
    approvalTool: undefined,
    approvalStartedAt: undefined,
    errorCode: undefined,
  }
}

function idsFromBinding(binding: ObservabilitySessionBinding): {
  memberId?: string
  taskId?: string
  attemptId?: string
} {
  return {
    ...binding.memberId === undefined ? {} : { memberId: binding.memberId },
    ...binding.taskId === undefined ? {} : { taskId: binding.taskId },
    ...binding.attemptId === undefined ? {} : { attemptId: binding.attemptId },
  }
}

/* -------------------------------------------------------------------------- */
/* RuntimeObservability                                                       */
/* -------------------------------------------------------------------------- */

export class RuntimeObservability {
  readonly config: ResolvedObservabilityConfig
  private readonly deps: ObservabilityDeps
  private readonly traceStores = new Map<string, TraceStore>()
  private readonly traceQueues = new Map<string, Promise<void>>()
  private readonly ledgers = new Map<string, UsageBudgetLedger>()
  private readonly ledgerOpens = new Map<string, Promise<UsageBudgetLedger>>()
  private readonly journals = new Map<string, BudgetActionJournalFile>()
  private readonly journalChains = new Map<string, Promise<void>>()
  private readonly sessionQueues = new Map<string, Promise<void>>()
  private readonly sessionState = new Map<string, SessionRuntimeState>()
  private readonly bindingCache = new Map<string, CachedBinding>()
  private readonly evaluations = new Map<string, { atMs: number; state: string; summary: { ok: number; warning: number; exhausted: number }; actionIds: string[] }>()
  private readonly diagnostics: ObservabilityDiagnostic[] = []
  private readonly notices: ObservabilityBudgetNotice[] = []
  private polling = false
  private disposed = false
  private timer: ReturnType<typeof setInterval> | undefined
  private lastPollAtMs: number | null = null
  private lastPollError: string | null = null

  constructor(config: ObservabilityConfig | ResolvedObservabilityConfig | undefined, deps: ObservabilityDeps) {
    this.config = config !== undefined && typeof config === 'object' && 'budgetsEnabled' in config
      ? config as ResolvedObservabilityConfig
      : normalizeObservabilityConfig(config)
    this.deps = deps
  }

  /* ----------------------------- lifecycle ------------------------------- */

  /** Start the durable budget enforcement poll loop (no-op when budgets are disabled). */
  start(): void {
    if (this.timer !== undefined || this.disposed || !this.config.budgetsEnabled) return
    this.timer = setInterval(() => { void this.pollBudgets() }, this.config.pollIntervalMs)
    const handle = this.timer as unknown as { unref?: () => void }
    if (typeof handle.unref === 'function') handle.unref()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  private nowMs(atMs?: number): number {
    if (atMs !== undefined && Number.isSafeInteger(atMs) && atMs >= 0) return atMs
    const value = this.deps.now?.() ?? Date.now()
    return Math.max(0, Math.floor(value))
  }

  private warn(message: string): void {
    try { this.deps.warn?.(message) } catch { /* logging must never fail the runtime */ }
  }

  private fault(code: ObservabilityDiagnosticCode, message: string, stateRoot?: string): void {
    const entry: ObservabilityDiagnostic = Object.freeze({ atMs: this.nowMs(), code, message: message.slice(0, 400), ...stateRoot === undefined ? {} : { stateRoot } })
    this.diagnostics.push(entry)
    if (this.diagnostics.length > OBSERVABILITY_MAX_DIAGNOSTICS) this.diagnostics.splice(0, this.diagnostics.length - OBSERVABILITY_MAX_DIAGNOSTICS)
    if (code !== 'usage_record_rejected') this.warn('agent-teams observability: ' + code + ': ' + entry.message)
  }

  /* --------------------------- store accessors --------------------------- */

  private tracesDir(stateRoot: string): string {
    return join(stateRoot, ...this.config.traces.dir.split('/'))
  }

  private async getTraceStore(stateRoot: string): Promise<TraceStore | undefined> {
    if (!this.config.traces.enabled) return undefined
    const existing = this.traceStores.get(stateRoot)
    if (existing !== undefined) return existing
    try {
      const traces = this.config.traces
      const store = new TraceStore({
        dir: this.tracesDir(stateRoot),
        ...traces.maxSegmentBytes === undefined ? {} : { maxSegmentBytes: traces.maxSegmentBytes },
        ...traces.maxSegments === undefined ? {} : { maxSegments: traces.maxSegments },
        ...traces.maxEventBytes === undefined ? {} : { maxEventBytes: traces.maxEventBytes },
        ...traces.maxQueryLimit === undefined ? {} : { maxQueryLimit: traces.maxQueryLimit },
      })
      this.traceStores.set(stateRoot, store)
      return store
    } catch (error: unknown) {
      this.fault('trace_store_unavailable', errorText(error), stateRoot)
      return undefined
    }
  }

  private async getLedger(stateRoot: string): Promise<UsageBudgetLedger> {
    const existing = this.ledgers.get(stateRoot)
    if (existing !== undefined) return existing
    const pending = this.ledgerOpens.get(stateRoot)
    if (pending !== undefined) return pending
    const budgets = this.config.budgets
    if (budgets === undefined) throw new Error('usage budgets are not configured')
    const opening = UsageBudgetLedger.open({ filePath: join(stateRoot, OBSERVABILITY_LEDGER_FILE), config: budgets })
      .then((ledger) => {
        this.ledgers.set(stateRoot, ledger)
        return ledger
      })
    this.ledgerOpens.set(stateRoot, opening)
    try {
      return await opening
    } finally {
      this.ledgerOpens.delete(stateRoot)
    }
  }

  /* ------------------------------ tracing -------------------------------- */

  private async appendTrace(stateRoot: string, event: TraceEvent): Promise<void> {
    if (!this.config.traces.enabled) return
    const previous = this.traceQueues.get(stateRoot) ?? Promise.resolve()
    const task = previous.then(async () => {
      const store = await this.getTraceStore(stateRoot)
      if (store === undefined) return
      try {
        await store.append(event)
      } catch (error: unknown) {
        this.fault('trace_append_failed', errorText(error), stateRoot)
      }
    })
    const settled = task.catch(() => undefined)
    this.traceQueues.set(stateRoot, settled)
    await settled
  }

  /**
   * Append one pre-correlated trace event (used by plugin transitions). Never
   * throws; failures become diagnostics.
   */
  recordTrace(stateRoot: string, event: TraceEvent): void {
    void this.appendTrace(stateRoot, event)
  }

  private invalidateBindings(stateRoot: string): void {
    for (const [sessionId, cached] of this.bindingCache) {
      if (cached.binding === undefined || cached.binding.stateRoot === stateRoot) this.bindingCache.delete(sessionId)
    }
  }

  /** Public invalidation hook for callers that mutated team state directly. */
  invalidateTeam(stateRoot: string): void {
    this.invalidateBindings(stateRoot)
  }

  /* --------------------------- root enumeration -------------------------- */

  private async listRoots(): Promise<readonly ObservabilityRootInput[]> {
    try {
      const roots = await this.deps.listRoots()
      const seen = new Set<string>()
      const out: ObservabilityRootInput[] = []
      for (const root of roots) {
        if (typeof root.stateRoot !== 'string' || root.stateRoot.length === 0 || seen.has(root.stateRoot)) continue
        seen.add(root.stateRoot)
        out.push(root)
      }
      return out
    } catch (error: unknown) {
      this.fault('poll_failed', 'could not enumerate workspace state roots: ' + errorText(error))
      return []
    }
  }

  private async listTeams(stateRoot: string): Promise<TeamState[]> {
    let entries: Dirent[]
    try {
      entries = await readdir(stateRoot, { withFileTypes: true })
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : ''
      if (code === 'ENOENT') return []
      throw error
    }
    const teams: TeamState[] = []
    const reserved = new Set(['archive', this.config.traces.dir.split('/')[0] ?? 'traces'])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const name = entry.name
      if (reserved.has(name) || name.startsWith('.')) continue
      try {
        const team = await readTeam(stateRoot, name)
        if (team !== undefined) teams.push(team)
      } catch (error: unknown) {
        this.fault('poll_failed', 'could not read team "' + name + '": ' + errorText(error), stateRoot)
      }
    }
    return teams
  }

  /* -------------------------- binding resolution ------------------------- */

  private async lookupBinding(sessionId: string, now: number): Promise<ObservabilitySessionBinding | undefined> {
    const cached = this.bindingCache.get(sessionId)
    if (cached !== undefined && cached.expiresAtMs > now) return cached.binding
    let binding: ObservabilitySessionBinding | undefined
    const roots = await this.listRoots()
    for (const root of roots) {
      let teams: TeamState[]
      try { teams = await this.listTeams(root.stateRoot) } catch { continue }
      for (const team of teams) {
        if (team.phase === 'staged') continue
        if (team.captainSessionId === sessionId) {
          binding = { stateRoot: root.stateRoot, teamId: team.id, role: 'captain' }
          break
        }
        const member = team.members.find(candidate => candidate.id === sessionId && candidate.status !== 'removed')
        if (member !== undefined) {
          const activeTask = team.tasks.find(task => task.assignee === member.name && (task.status === 'in_progress' || task.status === 'claimed'))
            ?? team.tasks.find(task => task.assignee === member.name && task.status === 'pending')
          binding = {
            stateRoot: root.stateRoot,
            teamId: team.id,
            role: 'member',
            memberId: member.name,
            ...activeTask === undefined ? {} : { taskId: activeTask.id },
            ...activeTask?.attemptId === undefined ? {} : { attemptId: activeTask.attemptId },
          }
          break
        }
      }
      if (binding !== undefined) break
    }
    this.bindingCache.set(sessionId, { binding, expiresAtMs: now + BINDING_CACHE_TTL_MS })
    if (this.bindingCache.size > OBSERVABILITY_MAX_SESSIONS) {
      const oldest = this.bindingCache.keys().next().value
      if (oldest !== undefined) this.bindingCache.delete(oldest)
    }
    return binding
  }

  private session(sessionId: string): SessionRuntimeState {
    let state = this.sessionState.get(sessionId)
    if (state === undefined) {
      state = freshSessionState()
      this.sessionState.set(sessionId, state)
      if (this.sessionState.size > OBSERVABILITY_MAX_SESSIONS) {
        const oldest = this.sessionState.keys().next().value
        if (oldest !== undefined && oldest !== sessionId) this.sessionState.delete(oldest)
      }
    } else {
      // Refresh recency for the bounded session map.
      this.sessionState.delete(sessionId)
      this.sessionState.set(sessionId, state)
    }
    return state
  }

  /* --------------------- session/event entry point ----------------------- */

  /**
   * Feed one host session event. Cheap synchronous pre-processing (character
   * counts / step bookkeeping) runs immediately; async correlation work is
   * serialized per session so ordering is preserved.
   */
  handleSessionEvent(sessionId: string, event: { readonly type?: unknown; readonly data?: unknown }): void {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    const type = asString(event?.type)
    if (type === undefined) return
    const data = asRecord(event?.data) ?? {}
    const now = this.nowMs()
    if (type === 'request/context') {
      const state = this.session(sessionId)
      const model = asString(data['model'])
      const provider = asString(data['provider'])
      if (model !== undefined && model.length > 0) state.model = model.slice(0, 160)
      if (provider !== undefined && provider.length > 0) state.provider = provider.slice(0, 160)
      return
    }
    if (type === 'user/message') {
      const state = this.session(sessionId)
      state.pendingInputChars = Math.min(OBSERVABILITY_MAX_ESTIMATE_CHARS, state.pendingInputChars + contentLength(data))
      return
    }
    if (type === 'step/start') {
      const state = this.session(sessionId)
      const turn = asNonNegativeInt(data['turn']) ?? 0
      const step = asNonNegativeInt(data['step']) ?? 0
      state.step = {
        turn,
        step,
        requestId: traceRequestIdForStep(sessionId, turn, step),
        startedAtMs: now,
        plannedInputChars: Math.min(OBSERVABILITY_MAX_ESTIMATE_CHARS, state.pendingInputChars),
        recorded: false,
      }
      state.pendingInputChars = 0
      return
    }
    if (!SESSION_TRACED_EVENTS.has(type)) return
    const state = this.session(sessionId)
    const prepared = blankPreparedEvent(state)
    switch (type) {
      case 'assistant/message': {
        const turn = asNonNegativeInt(data['turn']) ?? state.step?.turn ?? 0
        const stepNumber = asNonNegativeInt(data['step']) ?? state.step?.step ?? 0
        const step = this.consumeStep(state, sessionId, turn, stepNumber, now)
        // A committed message means turn/end must not charge a second, estimated request.
        step.recorded = true
        prepared.step = step
        break
      }
      case 'assistant/attempt': {
        const turn = asNonNegativeInt(data['turn']) ?? state.step?.turn ?? 0
        const stepNumber = asNonNegativeInt(data['step']) ?? state.step?.step ?? 0
        prepared.step = this.consumeStep(state, sessionId, turn, stepNumber, now)
        break
      }
      case 'turn/end': {
        prepared.step = state.step
        state.step = undefined
        state.toolCalls.clear()
        state.approvals.clear()
        state.pendingInputChars = 0
        break
      }
      case 'tool/call': {
        const rawArguments = data['arguments']
        if (typeof rawArguments === 'string') {
          state.pendingInputChars = Math.min(OBSERVABILITY_MAX_ESTIMATE_CHARS, state.pendingInputChars + rawArguments.length)
        }
        const callId = asString(data['callId']) ?? asString(data['id']) ?? ''
        const name = asString(data['name']) ?? asString(data['toolName']) ?? 'unknown'
        const spanId = callId.length > 0 ? sanitizeIdentifier(callId, 'tool', 160) : 'tool-' + randomUUID().slice(0, 8)
        state.toolCalls.set(spanId, { atMs: now, toolName: sanitizeTextField(name, 'unknown', 256) })
        if (state.toolCalls.size > MAX_TRACKED_TOOL_CALLS) {
          const oldest = state.toolCalls.keys().next().value
          if (oldest !== undefined) state.toolCalls.delete(oldest)
        }
        prepared.step = state.step
        prepared.spanId = spanId
        prepared.toolName = name
        break
      }
      case 'tool/result': {
        const message = asRecord(data['message'])
        const payload = message ?? asRecord(data['content']) ?? data['content']
        state.pendingInputChars = Math.min(OBSERVABILITY_MAX_ESTIMATE_CHARS, state.pendingInputChars + contentLength(payload))
        const errorRecord = asRecord(data['error'])
        const callId = asString(message?.['toolCallId']) ?? asString(message?.['callId']) ?? asString(data['callId']) ?? asString(data['toolCallId']) ?? asString(data['spanId'])
        const key = callId === undefined ? undefined : sanitizeIdentifier(callId, 'tool', 160)
        const tracked = key === undefined ? undefined : state.toolCalls.get(key)
        if (key !== undefined) state.toolCalls.delete(key)
        const name = asString(message?.['name']) ?? asString(message?.['toolName']) ?? asString(data['name']) ?? tracked?.toolName ?? 'unknown'
        prepared.step = state.step
        prepared.toolName = name
        prepared.toolKey = key
        prepared.tracked = tracked
        prepared.errorCode = errorRecord === undefined ? undefined : sanitizeErrorCode(errorRecord['code'] ?? errorRecord['name'])
        break
      }
      case 'approval/asked': {
        const approvalId = this.approvalIdOf(data)
        state.approvals.set(approvalId, now)
        if (state.approvals.size > MAX_TRACKED_TOOL_CALLS) {
          const oldest = state.approvals.keys().next().value
          if (oldest !== undefined) state.approvals.delete(oldest)
        }
        prepared.step = state.step
        prepared.approvalId = approvalId
        prepared.approvalTool = asString(data['toolName']) ?? asString(data['tool']) ?? asString(data['name'])
        break
      }
      case 'approval/decided': {
        const approvalId = this.approvalIdOf(data)
        prepared.approvalStartedAt = state.approvals.get(approvalId)
        state.approvals.delete(approvalId)
        prepared.step = state.step
        prepared.approvalId = approvalId
        break
      }
      default:
        break
    }
    const previous = this.sessionQueues.get(sessionId) ?? Promise.resolve()
    const next = previous.then(() => this.processSessionEvent(sessionId, type, data, now, prepared)).catch((error: unknown) => {
      this.fault('trace_append_failed', errorText(error))
    })
    this.sessionQueues.set(sessionId, next)
    void next.then(() => {
      if (this.sessionQueues.get(sessionId) === next) this.sessionQueues.delete(sessionId)
    })
  }

  private consumeStep(state: SessionRuntimeState, sessionId: string, turn: number, step: number, now: number): StepState {
    const existing = state.step
    if (existing !== undefined && existing.turn === turn && existing.step === step) return existing
    const created: StepState = {
      turn,
      step,
      requestId: traceRequestIdForStep(sessionId, turn, step),
      startedAtMs: now,
      plannedInputChars: Math.min(OBSERVABILITY_MAX_ESTIMATE_CHARS, state.pendingInputChars),
      recorded: false,
    }
    state.pendingInputChars = 0
    state.step = created
    return created
  }

  private async processSessionEvent(sessionId: string, type: string, data: Record<string, unknown>, now: number, prepared: PreparedSessionEvent): Promise<void> {
    switch (type) {
      case 'assistant/message': await this.onAssistantMessage(sessionId, data, now, prepared); return
      case 'assistant/attempt': await this.onAssistantAttempt(sessionId, data, now, prepared); return
      case 'turn/end': await this.onTurnEnd(sessionId, data, now, prepared); return
      case 'tool/call': await this.onToolCall(sessionId, data, now, prepared); return
      case 'tool/result': await this.onToolResult(sessionId, data, now, prepared); return
      case 'llm/retry': await this.onRetry(sessionId, data, now, false, prepared); return
      case 'llm/retry-started': await this.onRetry(sessionId, data, now, true, prepared); return
      case 'approval/asked': await this.onApprovalAsked(sessionId, data, now, prepared); return
      case 'approval/decided': await this.onApprovalDecided(sessionId, data, now, prepared); return
      default: return
    }
  }

  private async recordUsageForBinding(
    binding: ObservabilitySessionBinding,
    input: { readonly requestId: string; readonly source: UsageSource; readonly model: string; readonly atMs: number; readonly tokens: TokenCounts },
  ): Promise<void> {
    if (!this.config.budgetsEnabled) return
    let ledger: UsageBudgetLedger
    try {
      ledger = await this.getLedger(binding.stateRoot)
    } catch (error: unknown) {
      this.fault('ledger_unavailable', errorText(error), binding.stateRoot)
      return
    }
    try {
      const projectId = this.deps.projectIdForTeam?.(binding.teamId) ?? this.config.projectId
      const result = await ledger.record({
        requestId: input.requestId,
        source: input.source,
        model: sanitizeModel(input.model),
        atMs: input.atMs,
        tokens: input.tokens,
        teamId: binding.teamId,
        projectId,
      })
      if (!result.accepted) {
        this.fault('usage_record_rejected', 'usage request "' + input.requestId + '" was ' + result.code + (result.message === undefined ? '' : ': ' + result.message), binding.stateRoot)
      }
    } catch (error: unknown) {
      this.fault('usage_record_failed', errorText(error), binding.stateRoot)
    }
  }

  private async onAssistantMessage(sessionId: string, data: Record<string, unknown>, now: number, prepared: PreparedSessionEvent): Promise<void> {
    const step = prepared.step
    if (step === undefined) return
    const message = asRecord(data['message'])
    const outputChars = contentLength(message)
    const actual = parseActualUsage(data['usage'])
    const model = sanitizeModel(asString(message?.['model']) ?? asString(data['model']) ?? prepared.model)
    const providerRaw = asString(message?.['provider']) ?? asString(data['provider']) ?? prepared.provider
    const interrupted = data['interrupted'] === true
    const binding = await this.lookupBinding(sessionId, now)
    if (binding === undefined) return
    const metadata: Record<string, TraceMetadataValue> = {
      phase: 'message',
      usageSource: actual === undefined ? 'estimate' : 'actual',
      outputChars,
    }
    let tokens: TokenCounts
    if (actual !== undefined) {
      tokens = actual.normalized
      for (const [key, value] of Object.entries(actual.raw)) metadata[key] = value
    } else {
      tokens = {
        input: estimateTokensFromChars(step.plannedInputChars, this.config.estimateCharsPerToken),
        output: estimateTokensFromChars(outputChars, this.config.estimateCharsPerToken),
      }
      metadata['estimatedInputTokens'] = tokens.input ?? 0
      metadata['estimatedOutputTokens'] = tokens.output ?? 0
    }
    const event: TraceEvent = {
      kind: 'model',
      at: now,
      status: interrupted ? 'cancelled' : 'ok',
      teamId: binding.teamId,
      ...idsFromBinding(binding),
      requestId: step.requestId,
      durationMs: nonNegativeDuration(now - step.startedAtMs),
      model,
      ...providerRaw === undefined || providerRaw.length === 0 ? {} : { provider: sanitizeTextField(providerRaw, 'unknown', 256) },
      metadata,
    }
    await this.appendTrace(binding.stateRoot, event)
    await this.recordUsageForBinding(binding, {
      requestId: step.requestId,
      source: actual === undefined ? 'estimate' : 'actual',
      model,
      atMs: now,
      tokens,
    })
  }

  private async onAssistantAttempt(sessionId: string, data: Record<string, unknown>, now: number, prepared: PreparedSessionEvent): Promise<void> {
    const step = prepared.step
    if (step === undefined) return
    const binding = await this.lookupBinding(sessionId, now)
    if (binding === undefined) return
    const model = sanitizeModel(prepared.model)
    const providerRaw = prepared.provider
    // A failed/aborted attempt commits no message; the estimate is charged once at turn/end if nothing was committed.
    const event: TraceEvent = {
      kind: 'model',
      at: now,
      status: 'error',
      teamId: binding.teamId,
      ...idsFromBinding(binding),
      requestId: step.requestId,
      durationMs: nonNegativeDuration(now - step.startedAtMs),
      model,
      ...providerRaw === undefined ? {} : { provider: sanitizeTextField(providerRaw, 'unknown', 256) },
      metadata: { phase: 'attempt', usageSource: 'none' },
    }
    await this.appendTrace(binding.stateRoot, event)
  }

  private async onTurnEnd(sessionId: string, data: Record<string, unknown>, now: number, prepared: PreparedSessionEvent): Promise<void> {
    const reason = asRecord(data['reason'])
    const endKind = asString(reason?.['kind']) ?? 'completed'
    const step = prepared.step
    if (step !== undefined && !step.recorded) {
      step.recorded = true
      const binding = await this.lookupBinding(sessionId, now)
      if (binding !== undefined) {
        const status: TraceEventStatus = endKind === 'aborted' || endKind === 'interrupted' ? 'cancelled' : endKind === 'error' || endKind === 'blocked' ? 'error' : 'ok'
        const model = sanitizeModel(prepared.model)
        const tokens: TokenCounts = {
          input: estimateTokensFromChars(step.plannedInputChars, this.config.estimateCharsPerToken),
          output: 0,
        }
        const event: TraceEvent = {
          kind: 'model',
          at: now,
          status,
          teamId: binding.teamId,
          ...idsFromBinding(binding),
          requestId: step.requestId,
          durationMs: nonNegativeDuration(now - step.startedAtMs),
          model,
          ...prepared.provider === undefined ? {} : { provider: sanitizeTextField(prepared.provider, 'unknown', 256) },
          metadata: {
            phase: 'turn-end',
            usageSource: 'estimate',
            endReason: sanitizeTextField(endKind, 'unknown', 64),
            estimatedInputTokens: tokens.input ?? 0,
            estimatedOutputTokens: 0,
          },
        }
        await this.appendTrace(binding.stateRoot, event)
        await this.recordUsageForBinding(binding, { requestId: step.requestId, source: 'estimate', model, atMs: now, tokens })
      }
    }
  }

  private async onToolCall(sessionId: string, _data: Record<string, unknown>, now: number, prepared: PreparedSessionEvent): Promise<void> {
    const binding = await this.lookupBinding(sessionId, now)
    if (binding === undefined) return
    const step = prepared.step
    const spanId = prepared.spanId
    const toolName = sanitizeTextField(prepared.toolName, 'unknown', 256)
    const event: TraceEvent = {
      kind: 'tool',
      at: now,
      status: 'pending',
      teamId: binding.teamId,
      ...idsFromBinding(binding),
      ...step === undefined ? {} : { requestId: step.requestId },
      spanId,
      toolName,
      ...step === undefined ? {} : { parentSpanId: step.requestId },
      metadata: { phase: 'call' },
    }
    // Tool arguments are deliberately dropped here: only their character count contributes to the estimate.
    await this.appendTrace(binding.stateRoot, event)
  }

  private async onToolResult(sessionId: string, _data: Record<string, unknown>, now: number, prepared: PreparedSessionEvent): Promise<void> {
    const binding = await this.lookupBinding(sessionId, now)
    if (binding === undefined) return
    const step = prepared.step
    const key = prepared.toolKey
    const tracked = prepared.tracked
    const errorCode = prepared.errorCode
    const metadata: Record<string, TraceMetadataValue> = { phase: 'result' }
    if (errorCode !== undefined) metadata['errorCode'] = errorCode
    const event: TraceEvent = {
      kind: 'tool',
      at: now,
      status: errorCode === undefined ? 'ok' : 'error',
      teamId: binding.teamId,
      ...idsFromBinding(binding),
      ...step === undefined ? {} : { requestId: step.requestId },
      ...key === undefined ? {} : { spanId: key },
      toolName: sanitizeTextField(prepared.toolName, 'unknown', 256),
      ...tracked === undefined ? {} : { durationMs: nonNegativeDuration(now - tracked.atMs) },
      metadata,
    }
    await this.appendTrace(binding.stateRoot, event)
  }

  private async onRetry(sessionId: string, data: Record<string, unknown>, now: number, started: boolean, prepared: PreparedSessionEvent): Promise<void> {
    const turn = asNonNegativeInt(data['turn']) ?? prepared.step?.turn ?? 0
    const stepNumber = asNonNegativeInt(data['step']) ?? prepared.step?.step ?? 0
    const binding = await this.lookupBinding(sessionId, now)
    if (binding === undefined) return
    const failure = asRecord(data['failure'])
    const errorCode = sanitizeErrorCode(failure?.['code'] ?? failure?.['kind'] ?? data['errorCode'] ?? 'retry')
    const retryIndex = asNonNegativeInt(data['retry']) ?? asNonNegativeInt(data['retryIndex']) ?? 0
    const retryId = asString(data['retryId'])
    const maxRetries = asNonNegativeInt(data['maxRetries'])
    const delayMs = asNonNegativeInt(data['delayMs'])
    const metadata: Record<string, TraceMetadataValue> = {
      phase: started ? 'started' : 'scheduled',
      ...delayMs === undefined ? {} : { delayMs },
      ...maxRetries === undefined ? {} : { maxRetries },
    }
    if (retryId !== undefined) metadata['retryId'] = sanitizeIdentifier(retryId, 'retry', 64)
    const event: TraceEvent = {
      kind: 'retry',
      at: now,
      status: started ? 'ok' : 'pending',
      teamId: binding.teamId,
      ...idsFromBinding(binding),
      requestId: traceRequestIdForStep(sessionId, turn, stepNumber),
      retryIndex,
      errorCode,
      metadata,
    }
    await this.appendTrace(binding.stateRoot, event)
  }

  private approvalIdOf(data: Record<string, unknown>): string {
    const raw = asString(data['approvalId']) ?? asString(data['id']) ?? asString(data['requestId']) ?? asString(data['callId']) ?? 'approval'
    return sanitizeIdentifier(raw, 'approval', 160)
  }

  private async onApprovalAsked(sessionId: string, _data: Record<string, unknown>, now: number, prepared: PreparedSessionEvent): Promise<void> {
    const binding = await this.lookupBinding(sessionId, now)
    if (binding === undefined) return
    const step = prepared.step
    const approvalId = prepared.approvalId
    const tool = prepared.approvalTool
    const metadata: Record<string, TraceMetadataValue> = { phase: 'asked' }
    if (tool !== undefined) metadata['toolName'] = sanitizeTextField(tool, 'unknown', 128)
    const event: TraceEvent = {
      kind: 'approval',
      at: now,
      status: 'pending',
      teamId: binding.teamId,
      ...idsFromBinding(binding),
      ...step === undefined ? {} : { requestId: step.requestId },
      approvalId,
      metadata,
    }
    await this.appendTrace(binding.stateRoot, event)
  }

  private async onApprovalDecided(sessionId: string, data: Record<string, unknown>, now: number, prepared: PreparedSessionEvent): Promise<void> {
    const binding = await this.lookupBinding(sessionId, now)
    const step = prepared.step
    const approvalId = prepared.approvalId
    const startedAt = prepared.approvalStartedAt
    if (binding === undefined) return
    const decision = parseApprovalDecision(data)
    const event: TraceEvent = {
      kind: 'approval',
      at: now,
      status: approvalStatus(decision),
      teamId: binding.teamId,
      ...idsFromBinding(binding),
      ...step === undefined ? {} : { requestId: step.requestId },
      approvalId,
      decision,
      ...startedAt === undefined ? {} : { durationMs: nonNegativeDuration(now - startedAt) },
      metadata: { phase: 'decided' },
    }
    await this.appendTrace(binding.stateRoot, event)
  }

  /* ------------------------ root hook entry points ----------------------- */

  /** Host agent/status hook: trace member/captain runtime status transitions for bound sessions. */
  noteAgentStatus(sessionId: string, status: string, atMs?: number): void {
    if (!this.config.traces.enabled) return
    const now = this.nowMs(atMs)
    void (async () => {
      const binding = await this.lookupBinding(sessionId, now)
      if (binding === undefined) return
      const event: TraceEvent = {
        kind: 'status',
        at: now,
        status: 'ok',
        teamId: binding.teamId,
        ...idsFromBinding(binding),
        state: sanitizeTextField('agent-' + status, 'agent-status', 64),
        metadata: { phase: 'agent-status' },
      }
      await this.appendTrace(binding.stateRoot, event)
    })().catch((error: unknown) => this.fault('trace_append_failed', errorText(error)))
  }

  /** Host agent/request-error waterfall hook: trace provider request failures. */
  noteRequestError(sessionId: string, payload: Record<string, unknown>, phase: 'request-error' | 'request-finish' = 'request-error', atMs?: number): void {
    if (!this.config.traces.enabled) return
    const now = this.nowMs(atMs)
    void (async () => {
      const state = this.sessionState.get(sessionId)
      const turn = asNonNegativeInt(payload['turn']) ?? state?.step?.turn ?? 0
      const step = asNonNegativeInt(payload['step']) ?? state?.step?.step ?? 0
      const binding = await this.lookupBinding(sessionId, now)
      if (binding === undefined) return
      const reason = asRecord(payload['reason'])
      const failure = asRecord(payload['failure']) ?? asRecord(reason?.['failure']) ?? reason
      const providerRaw = asString(payload['provider']) ?? state?.provider
      const errorCode = sanitizeErrorCode(failure?.['code'] ?? failure?.['kind'] ?? failure?.['name'] ?? payload['errorCode'] ?? 'request_error')
      const metadata: Record<string, TraceMetadataValue> = { phase, errorCode }
      const event: TraceEvent = {
        kind: 'model',
        at: now,
        status: 'error',
        teamId: binding.teamId,
        ...idsFromBinding(binding),
        requestId: traceRequestIdForStep(sessionId, turn, step),
        model: sanitizeModel(state?.model),
        ...providerRaw === undefined ? {} : { provider: sanitizeTextField(providerRaw, 'unknown', 256) },
        metadata,
      }
      await this.appendTrace(binding.stateRoot, event)
    })().catch((error: unknown) => this.fault('trace_append_failed', errorText(error)))
  }

  /* ------------------------- team/task transitions ----------------------- */

  /**
   * Translate a durable AgentTeams session event (task/member/team lifecycle)
   * into correlated trace records. Message content and plan text are skipped.
   */
  recordTeamEvent(type: string, rawData: unknown, location: { readonly stateRoot: string; readonly atMs?: number }): void {
    this.invalidateBindings(location.stateRoot)
    if (!this.config.traces.enabled) return
    const data = asRecord(rawData)
    if (data === undefined) return
    const teamIdRaw = asString(data['teamId'])
    if (teamIdRaw === undefined || teamIdRaw.length === 0) return
    const teamId = sanitizeIdentifier(teamIdRaw, 'team', 160)
    const at = this.nowMs(location.atMs)
    const metadata: Record<string, TraceMetadataValue> = {}
    let kind: 'task' | 'status' = 'status'
    let action = ''
    let status: TraceEventStatus = 'ok'
    let taskId: string | undefined
    let memberId: string | undefined
    let attemptId: string | undefined
    switch (type) {
      case 'agent-teams/team-created': action = 'team-created'; break
      case 'agent-teams/member-added': {
        action = 'member-added'
        memberId = asString(data['memberId'])
        const name = asString(data['name'])
        if (name !== undefined) metadata['memberName'] = sanitizeIdentifier(name, 'member', 64)
        const role = asString(data['role'])
        if (role !== undefined) metadata['role'] = sanitizeIdentifier(role, 'member', 64)
        break
      }
      case 'agent-teams/member-removed': action = 'member-removed'; memberId = asString(data['memberId']); break
      case 'agent-teams/task-created': {
        kind = 'task'
        action = 'created'
        taskId = asString(data['taskId'])
        const assignee = asString(data['assignee'])
        if (assignee !== undefined) metadata['assignee'] = sanitizeIdentifier(assignee, 'unassigned', 64)
        metadata['taskStatus'] = 'pending'
        break
      }
      case 'agent-teams/task-updated': {
        kind = 'task'
        taskId = asString(data['taskId'])
        attemptId = asString(data['attemptId'])
        const taskStatus = asString(data['status']) ?? 'updated'
        action = taskActionForStatus(taskStatus)
        if (taskStatus === 'failed') status = 'error'
        else if (taskStatus === 'cancelled') status = 'cancelled'
        else if (taskStatus === 'pending' || taskStatus === 'claimed' || taskStatus === 'in_progress') status = 'pending'
        metadata['taskStatus'] = sanitizeTextField(taskStatus, 'updated', 32)
        const assignee = asString(data['assignee'])
        if (assignee !== undefined) metadata['assignee'] = sanitizeIdentifier(assignee, 'unassigned', 64)
        const verdict = asString(data['verdict'])
        if (verdict !== undefined) metadata['verdict'] = sanitizeIdentifier(verdict, 'none', 32)
        const retryCount = asNonNegativeInt(data['retryCount'])
        if (retryCount !== undefined) metadata['retryCount'] = retryCount
        const retryCode = asString(data['retryCode'])
        if (retryCode !== undefined) metadata['retryCode'] = sanitizeErrorCode(retryCode)
        break
      }
      case 'agent-teams/task-amended': {
        kind = 'task'
        action = 'amended'
        taskId = asString(data['taskId'])
        const fields = Array.isArray(data['fields']) ? data['fields'].filter((item): item is string => typeof item === 'string').map(item => sanitizeIdentifier(item, 'field', 40)) : []
        if (fields.length > 0) metadata['fields'] = sanitizeTextField(fields.join(','), 'fields', 256)
        break
      }
      case 'agent-teams/team-resumed': action = 'team-resumed'; break
      case 'agent-teams/team-deleted': action = 'team-deleted'; break
      case 'agent-teams/team-halted': action = 'team-halted'; break
      case 'agent-teams/plan-discarded': action = 'plan-discarded'; break
      default: return
    }
    const event: TraceEvent = kind === 'task'
      ? {
          kind: 'task',
          at,
          status,
          teamId,
          ...memberId === undefined ? {} : { memberId: sanitizeIdentifier(memberId, 'member', 160) },
          ...taskId === undefined ? {} : { taskId: sanitizeIdentifier(taskId, 'task', 160) },
          ...attemptId === undefined ? {} : { attemptId: sanitizeIdentifier(attemptId, 'attempt', 160) },
          taskAction: sanitizeIdentifier(action, 'updated', 64),
          ...Object.keys(metadata).length === 0 ? {} : { metadata },
        }
      : {
          kind: 'status',
          at,
          status,
          teamId,
          ...memberId === undefined ? {} : { memberId: sanitizeIdentifier(memberId, 'member', 160) },
          state: sanitizeIdentifier(action, 'status', 64),
          ...Object.keys(metadata).length === 0 ? {} : { metadata },
        }
    void this.appendTrace(location.stateRoot, event)
  }

  /** Append a correlated status trace for runtime transitions owned by the plugin (dispatch, spawn, settle, pause, resume, budget actions). */
  recordRuntimeStatus(input: {
    readonly stateRoot: string
    readonly teamId: string
    readonly action: string
    readonly atMs?: number
    readonly status?: TraceEventStatus
    readonly memberId?: string
    readonly memberName?: string
    readonly taskId?: string
    readonly attemptId?: string
    readonly requestId?: string
    readonly metadata?: TraceMetadata
  }): void {
    this.invalidateBindings(input.stateRoot)
    if (!this.config.traces.enabled) return
    const at = this.nowMs(input.atMs)
    const memberRaw = input.memberId ?? input.memberName
    const event: TraceEvent = {
      kind: 'status',
      at,
      status: input.status ?? 'ok',
      teamId: sanitizeIdentifier(input.teamId, 'team', 160),
      ...memberRaw === undefined || memberRaw.length === 0 ? {} : { memberId: sanitizeIdentifier(memberRaw, 'member', 160) },
      ...input.taskId === undefined ? {} : { taskId: sanitizeIdentifier(input.taskId, 'task', 160) },
      ...input.attemptId === undefined ? {} : { attemptId: sanitizeIdentifier(input.attemptId, 'attempt', 160) },
      ...input.requestId === undefined ? {} : { requestId: sanitizeIdentifier(input.requestId, 'request', 160) },
      state: sanitizeTextField(input.action, 'status', 64),
      ...input.metadata === undefined ? {} : { metadata: input.metadata },
    }
    void this.appendTrace(input.stateRoot, event)
  }

  /** Read-only budget gate for optional model fallback. Exhausted team/project/day scopes deny a route switch; unavailable budget state is deny-by-default. Evaluation never advances the ledger clock or records usage. */
  async authorizeFallbackRoute(stateRoot: string, teamId: string, atMs?: number): Promise<{ readonly allowed: boolean; readonly state: string; readonly reason?: string }> {
    if (!this.config.budgetsEnabled) return { allowed: true, state: 'disabled' }
    try {
      const ledger = await this.getLedger(stateRoot)
      const evaluation = await ledger.evaluate(this.nowMs(atMs))
      const blocking = evaluation.scopes.filter(scope => scope.active && scope.state === 'exhausted' && (scope.scope !== 'team' || scope.scopeId === teamId))
      if (blocking.length > 0) return { allowed: false, state: 'exhausted', reason: 'usage budget exhausted for ' + blocking.map(scope => scope.scope + ':' + scope.scopeId).join(', ') }
      return { allowed: true, state: evaluation.state }
    } catch {
      return { allowed: false, state: 'unavailable', reason: 'usage budget state is unavailable; fallback was not attempted' }
    }
  }

  /* --------------------------- budget polling ---------------------------- */

  /** Execute a single durable budget evaluation/enforcement pass across all workspace state roots. */
  async pollBudgets(atMs?: number): Promise<ObservabilityPollResult> {
    const now = this.nowMs(atMs)
    if (!this.config.budgetsEnabled) return { ran: false, reason: 'disabled', atMs: now, executedActionIds: [], failures: [] }
    if (this.disposed) return { ran: false, reason: 'disposed', atMs: now, executedActionIds: [], failures: [] }
    if (this.polling) return { ran: false, reason: 'poll_in_progress', atMs: now, executedActionIds: [], failures: [] }
    this.polling = true
    const executedActionIds: string[] = []
    const failures: string[] = []
    try {
      const roots = await this.listRoots()
      for (const root of roots) {
        try {
          await this.pollRoot(root, now, executedActionIds, failures)
        } catch (error: unknown) {
          const message = errorText(error)
          failures.push(root.stateRoot + ': ' + message)
          this.fault('poll_failed', message, root.stateRoot)
        }
      }
      this.lastPollAtMs = now
      this.lastPollError = failures.length === 0 ? null : failures.join('; ')
      return { ran: true, atMs: now, executedActionIds, failures }
    } catch (error: unknown) {
      const message = errorText(error)
      this.lastPollAtMs = now
      this.lastPollError = message
      this.fault('poll_failed', message)
      return { ran: true, atMs: now, executedActionIds, failures: [...failures, message] }
    } finally {
      this.polling = false
    }
  }

  private async pollRoot(root: ObservabilityRootInput, now: number, executedActionIds: string[], failures: string[]): Promise<void> {
    let ledger: UsageBudgetLedger
    try {
      ledger = await this.getLedger(root.stateRoot)
    } catch (error: unknown) {
      failures.push('ledger: ' + errorText(error))
      this.fault('ledger_unavailable', errorText(error), root.stateRoot)
      return
    }
    let evaluation: UsageEvaluation
    try {
      evaluation = await ledger.tick(now)
    } catch (error: unknown) {
      failures.push('ledger tick: ' + errorText(error))
      this.fault('poll_failed', errorText(error), root.stateRoot)
      return
    }
    this.evaluations.set(root.stateRoot, {
      atMs: evaluation.nowMs,
      state: evaluation.state,
      summary: { ok: evaluation.summary.ok, warning: evaluation.summary.warning, exhausted: evaluation.summary.exhausted },
      actionIds: evaluation.actions.map(action => action.id),
    })
    const activeScopes = new Set(evaluation.scopes.filter(scope => scope.active).map(scope => scope.scope + '\u0000' + scope.scopeId + '\u0000' + scope.ruleId))
    const actions = evaluation.actions.filter(action => activeScopes.has(action.scope + '\u0000' + action.scopeId + '\u0000' + action.ruleId))
    let teams: TeamState[]
    try {
      teams = await this.listTeams(root.stateRoot)
    } catch (error: unknown) {
      failures.push('team scan: ' + errorText(error))
      this.fault('poll_failed', errorText(error), root.stateRoot)
      return
    }
    if (teams.length === 0) return
    let journal: BudgetActionJournalFile
    try {
      journal = await this.loadJournal(root.stateRoot)
    } catch (error: unknown) {
      failures.push('journal: ' + errorText(error))
      this.fault('journal_corrupt', errorText(error), root.stateRoot)
      return
    }
    for (const team of teams) {
      if (team.phase === 'staged' || team.halted === true) continue
      const projectId = this.deps.projectIdForTeam?.(team.id) ?? this.config.projectId
      const existing = journal.teams[team.id]
      let teamJournal = existing ?? freshTeamJournal(now)
      const controlStatus = effectiveRuntimeControl(team).status
      // Explicit resume after a budget pause re-arms action execution for this team only.
      // The ledger itself is never reset: caps and accumulated usage are untouched.
      if (teamJournal.latched && controlStatus === 'running') {
        teamJournal = { epoch: teamJournal.epoch + 1, latched: false, actions: {}, updatedAtMs: now }
        journal.teams[team.id] = teamJournal
        await this.saveJournal(root.stateRoot, journal)
        this.recordRuntimeStatus({
          stateRoot: root.stateRoot,
          teamId: team.id,
          action: 'budget-rearmed',
          atMs: now,
          metadata: { epoch: teamJournal.epoch, reason: 'explicit-resume' },
        })
      }
      for (const action of actions) {
        if (!this.actionTargetsTeam(action, team, projectId)) continue
        // done/failed actions are never retried in an epoch (no double stop). A skipped
        // action was not applied (e.g. downgrade requested while running), so it stays
        // eligible until it can be applied or the operator changes the rule.
        const prior = teamJournal.actions[action.id]
        if (prior !== undefined && prior.status !== 'skipped') continue
        const outcome = await this.executeAction(root, team, action, now)
        teamJournal.actions[action.id] = {
          status: outcome.status,
          atMs: now,
          ...outcome.detail === undefined ? {} : { detail: outcome.detail.slice(0, 240) },
        }
        teamJournal.updatedAtMs = now
        if (outcome.status === 'done' && (action.kind === 'pause' || action.kind === 'stop')) teamJournal.latched = true
        journal.teams[team.id] = teamJournal
        await this.saveJournal(root.stateRoot, journal)
        executedActionIds.push(team.id + '|' + action.id)
      }
    }
  }

  private actionTargetsTeam(action: UsageBudgetAction, team: TeamState, projectId: string): boolean {
    if (action.scope === 'team') return action.scopeId === team.id
    if (action.scope === 'project') return action.scopeId === projectId
    return true
  }

  private async executeAction(root: ObservabilityRootInput, team: TeamState, action: UsageBudgetAction, now: number): Promise<{ status: 'done' | 'failed' | 'skipped'; detail?: string }> {
    const context: ObservabilityActionContext = { workspacePath: root.workspacePath, stateRoot: root.stateRoot, teamId: team.id, action }
    let outcome: ObservabilityActionOutcome
    try {
      switch (action.kind) {
        case 'notify': {
          const notice = this.buildNotice(root, team.id, action, now)
          this.rememberNotice(notice)
          if (this.deps.notify !== undefined) {
            try { await this.deps.notify(notice) } catch (error: unknown) { this.fault('notify_failed', errorText(error), root.stateRoot) }
          }
          outcome = { applied: true, detail: 'notified' }
          break
        }
        case 'pause': {
          if (this.deps.pauseTeam === undefined) { outcome = { applied: false, detail: 'executor_unavailable' }; break }
          const status = effectiveRuntimeControl(team).status
          if (status === 'paused' || status === 'partial' || status === 'pausing') { outcome = { applied: true, detail: 'already_suspended' }; break }
          const result = await this.deps.pauseTeam(context)
          outcome = { applied: result.applied, ...result.detail === undefined ? {} : { detail: result.detail } }
          break
        }
        case 'stop': {
          if (this.deps.stopTeam === undefined) { outcome = { applied: false, detail: 'executor_unavailable' }; break }
          const result = await this.deps.stopTeam(context)
          outcome = { applied: result.applied, ...result.detail === undefined ? {} : { detail: result.detail } }
          break
        }
        case 'downgrade_model': {
          if (action.suggestedModel === null || action.suggestedModel === undefined) { outcome = { applied: false, detail: 'no_suggested_model' }; break }
          if (this.deps.downgradeModel === undefined) { outcome = { applied: false, detail: 'executor_unavailable' }; break }
          const result = await this.deps.downgradeModel({ ...context, model: action.suggestedModel })
          outcome = { applied: result.applied, ...result.detail === undefined ? {} : { detail: result.detail } }
          break
        }
        default: { outcome = { applied: false, detail: 'unsupported_action' }; break }
      }
    } catch (error: unknown) {
      const detail = errorText(error)
      this.fault('action_failed', action.kind + ': ' + detail, root.stateRoot)
      this.recordRuntimeStatus({
        stateRoot: root.stateRoot, teamId: team.id, action: 'budget-' + action.kind, status: 'error', atMs: now,
        metadata: { actionKind: action.kind, budgetScope: action.scope, budgetState: action.state, detail },
      })
      return { status: 'failed', detail }
    }
    const status = outcome.applied ? 'done' : 'skipped'
    this.recordRuntimeStatus({
      stateRoot: root.stateRoot,
      teamId: team.id,
      action: 'budget-' + action.kind,
      status: status === 'done' ? 'ok' : 'skipped',
      atMs: now,
      metadata: {
        actionKind: action.kind,
        budgetScope: action.scope,
        budgetScopeId: action.scopeId,
        budgetRuleId: action.ruleId,
        budgetState: action.state,
        budgetReasons: action.reasons.join(','),
        ...outcome.detail === undefined ? {} : { detail: outcome.detail.slice(0, 240) },
        ...action.suggestedModel === null || action.suggestedModel === undefined ? {} : { suggestedModel: action.suggestedModel.slice(0, 160) },
      },
    })
    return { status, ...outcome.detail === undefined ? {} : { detail: outcome.detail } }
  }

  private buildNotice(root: ObservabilityRootInput, teamId: string, action: UsageBudgetAction, now: number): ObservabilityBudgetNotice {
    const notice: ObservabilityBudgetNotice = Object.freeze({
      id: 'budget-notice:' + teamId + ':' + action.id,
      atMs: now,
      stateRoot: root.stateRoot,
      teamId,
      actionId: action.id,
      kind: action.kind,
      budgetState: action.state,
      scope: action.scope,
      scopeId: action.scopeId,
      ruleId: action.ruleId,
      reasons: [...action.reasons],
      summary: action.summary,
      suggestedModel: action.suggestedModel,
    })
    return notice
  }

  private rememberNotice(notice: ObservabilityBudgetNotice): void {
    this.notices.push(notice)
    if (this.notices.length > OBSERVABILITY_MAX_NOTICES) this.notices.splice(0, this.notices.length - OBSERVABILITY_MAX_NOTICES)
  }

  private journalPath(stateRoot: string): string {
    return join(stateRoot, OBSERVABILITY_JOURNAL_FILE)
  }

  private async loadJournal(stateRoot: string): Promise<BudgetActionJournalFile> {
    const cached = this.journals.get(stateRoot)
    if (cached !== undefined) return cached
    let text: string | undefined
    try {
      text = await readFile(this.journalPath(stateRoot), 'utf8')
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : ''
      if (code !== 'ENOENT') throw new Error('could not read budget action journal: ' + errorText(error))
    }
    const journal = text === undefined ? freshJournal() : parseJournal(text)
    this.journals.set(stateRoot, journal)
    return journal
  }

  private async saveJournal(stateRoot: string, journal: BudgetActionJournalFile): Promise<void> {
    const previous = this.journalChains.get(stateRoot) ?? Promise.resolve()
    const task = previous.then(async () => {
      const filePath = this.journalPath(stateRoot)
      const dir = dirname(filePath)
      await mkdir(dir, { recursive: true })
      const tempPath = join(dir, '.' + OBSERVABILITY_JOURNAL_FILE + '.' + String(process.pid) + '.' + randomUUID() + '.tmp')
      await writeFile(tempPath, JSON.stringify(journal, null, 2) + '\n', 'utf8')
      await rename(tempPath, filePath)
    })
    const settled = task.catch(() => undefined)
    this.journalChains.set(stateRoot, settled)
    await task
  }

  /* ------------------------------ read APIs ------------------------------ */

  /** Wait for all in-flight session handlers and trace appends (used by tests and graceful shutdown). */
  async flush(): Promise<void> {
    for (let round = 0; round < 8; round += 1) {
      const pending: Promise<unknown>[] = []
      for (const task of this.sessionQueues.values()) pending.push(task)
      for (const task of this.traceQueues.values()) pending.push(task)
      for (const task of this.journalChains.values()) pending.push(task)
      if (pending.length === 0) break
      await Promise.allSettled(pending)
    }
  }

  status(atMs?: number): ObservabilityStatus {
    const evaluations: Record<string, { atMs: number; state: string; summary: { ok: number; warning: number; exhausted: number }; actionIds: readonly string[] }> = {}
    for (const [stateRoot, entry] of this.evaluations) evaluations[stateRoot] = entry
    return {
      schema: OBSERVABILITY_SCHEMA,
      version: OBSERVABILITY_VERSION,
      generatedAtMs: this.nowMs(atMs),
      tracing: { enabled: this.config.traces.enabled, dir: this.config.traces.dir },
      budgets: {
        enabled: this.config.budgetsEnabled,
        projectId: this.config.projectId,
        pollIntervalMs: this.config.pollIntervalMs,
        running: this.timer !== undefined,
        lastPollAtMs: this.lastPollAtMs,
        lastPollError: this.lastPollError,
        evaluations,
      },
      diagnostics: [...this.diagnostics],
      notices: [...this.notices],
    }
  }

  /** Query persisted trace records for one team target. Returns an empty page when tracing is disabled. */
  async queryTraces(stateRoot: string, filter: TraceQueryFilter): Promise<TraceQueryPage & { readonly enabled: boolean }> {
    const store = await this.getTraceStore(stateRoot)
    if (store === undefined) {
      return {
        enabled: false,
        records: [] as TraceRecord[],
        nextCursor: null,
        hasMore: false,
        diagnostics: { segmentsScanned: 0, linesScanned: 0, corruptLines: 0, oversizeLines: 0, outOfOrderLines: 0 },
      }
    }
    const page = await store.query(filter)
    return { enabled: true, ...page }
  }

  /** Export a canonical replay bundle for one team target. Returns undefined when tracing is disabled. */
  async exportTraces(stateRoot: string, filter: TraceExportFilter): Promise<{ readonly text: string; readonly eventCount: number } | undefined> {
    const store = await this.getTraceStore(stateRoot)
    if (store === undefined) return undefined
    const text = await store.exportBundle(filter)
    let eventCount = 0
    try {
      const parsed = JSON.parse(text) as { events?: unknown }
      if (Array.isArray(parsed.events)) eventCount = parsed.events.length
    } catch { eventCount = 0 }
    return { text, eventCount }
  }

  /** Read-only durable budget report for one workspace state root, or undefined when budgets are disabled. */
  async budgetReport(stateRoot: string, atMs?: number): Promise<ObservabilityBudgetReport | undefined> {
    if (!this.config.budgetsEnabled) return undefined
    const ledger = await this.getLedger(stateRoot)
    const report = await ledger.report(this.nowMs(atMs))
    return {
      schema: OBSERVABILITY_SCHEMA,
      version: OBSERVABILITY_VERSION,
      generatedAtMs: report.generatedAtMs,
      stateRoot,
      projectId: this.config.projectId,
      ledgerFile: OBSERVABILITY_LEDGER_FILE,
      report,
    }
  }

  /** Build a read-only advisory insights report from retained traces, the durable usage report, explicit rates and caller-supplied team snapshots. Never saves a report or mutates team state. */
  async buildInsights(stateRoot: string, input: { readonly snapshots: readonly unknown[]; readonly teamIds: readonly string[]; readonly minSamples?: number }): Promise<InsightsRuntimeResult> {
    const teamIds = [...new Set(input.teamIds)].sort()
    const wanted = new Set(teamIds)
    const records: InsightsTraceEventLike[] = []
    let truncated = false
    let tracesScanned = 0
    for (const teamId of teamIds) {
      let cursor: string | null = null
      for (;;) {
        const page = await this.queryTraces(stateRoot, { teamId, limit: 1000, ...cursor === null ? {} : { cursor } })
        if (!page.enabled) break
        tracesScanned += page.records.length
        for (const record of page.records) {
          if (records.length >= MAX_INSIGHTS_TRACE_RECORDS) { truncated = true; break }
          // Copy an explicit allowlist. Trace metadata, tool arguments and prompts never reach the advisory builder.
          const event: { seq: number; kind: string; status: string; at: number; teamId: string; memberId?: string; model?: string; errorCode?: string; decision?: string } = {
            seq: record.seq, kind: record.kind, status: record.status, at: record.at, teamId: record.teamId,
            ...record.memberId === undefined ? {} : { memberId: record.memberId },
          }
          if (record.kind === 'model' && record.model !== undefined) event.model = record.model
          if (record.kind === 'retry' && record.errorCode !== undefined) event.errorCode = record.errorCode
          if (record.kind === 'approval' && record.decision !== undefined) event.decision = record.decision
          records.push(Object.freeze(event))
        }
        if (truncated || !page.hasMore || page.nextCursor === null) break
        cursor = page.nextCursor
      }
      if (truncated) break
    }
    const envelope = await this.budgetReport(stateRoot)
    const usageRequests = envelope === undefined ? [] : envelope.report.requests.filter(request => wanted.has(request.teamId))
    const usage = envelope === undefined ? undefined : { schema: envelope.report.schema, version: envelope.report.version, requests: usageRequests }
    const modelRates = this.config.budgets?.modelRates
    const generatedAtMs = this.nowMs()
    const builderInput: InsightsInput = {
      snapshots: input.snapshots,
      traces: records as readonly InsightsTraceEventLike[],
      ...usage === undefined ? {} : { usage },
      ...modelRates === undefined ? {} : { modelRates },
      ...input.minSamples === undefined ? {} : { minSamples: input.minSamples },
      generatedAtMs,
    }
    const report = buildTeamInsights(builderInput)
    return {
      report,
      evidence: {
        tracing: { enabled: this.config.traces.enabled, recordsScanned: tracesScanned, recordsUsed: records.length, truncated },
        usage: { enabled: envelope !== undefined, requestsUsed: usageRequests.length, costNotice: envelope?.report.costNotice ?? null },
        ratesConfigured: modelRates !== undefined && Object.keys(modelRates).length > 0,
      },
    }
  }

  /** Canonical JSON export of the durable budget report, or undefined when budgets are disabled. */
  async exportBudgetReport(stateRoot: string, atMs?: number): Promise<string | undefined> {
    if (!this.config.budgetsEnabled) return undefined
    const ledger = await this.getLedger(stateRoot)
    return ledger.exportReport(this.nowMs(atMs))
  }
}

const SESSION_TRACED_EVENTS = new Set<string>([
  'assistant/message',
  'assistant/attempt',
  'turn/end',
  'tool/call',
  'tool/result',
  'llm/retry',
  'llm/retry-started',
  'approval/asked',
  'approval/decided',
])

function taskActionForStatus(status: string): string {
  switch (status) {
    case 'claimed': return 'claimed'
    case 'in_progress': return 'started'
    case 'completed': return 'completed'
    case 'failed': return 'failed'
    case 'cancelled': return 'cancelled'
    case 'pending': return 'requeued'
    default: return sanitizeIdentifier(status, 'updated', 40)
  }
}

export { USAGE_ACTION_KINDS, UsageBudgetLedgerError }
export type { UsageBudgetRule, UsageReport, UsageScopeBudgetView, TraceQueryFilter, TraceExportFilter, TraceQueryPage, TraceRecord }
