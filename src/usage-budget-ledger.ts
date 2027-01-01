/**
 * Durable scoped usage and budget ledger for AgentTeams v0.4.
 *
 * Pure policy plus an async durable facade. The policy layer never reads a
 * clock, starts timers or calls the host: every evaluation takes an explicit
 * nowMs. The facade performs local filesystem I/O only (locked, atomic
 * checkpoint replacement) and never executes a proposed action.
 *
 * Key rules:
 * - A request is identified by (teamId, requestId). Sources are 'estimate' or
 *   'actual' provider usage tokens. An actual replaces the matching estimate
 *   in place; totals are always recomputed from the one current record per
 *   request, so retries and duplicate reports cannot double count.
 * - A request's accounting timestamp and UTC day are fixed by the first
 *   accepted record. A later actual for the same request keeps that day (the
 *   request is not moved between daily caps) and records its own updatedAtMs.
 * - Token and cost caps exist on team, project and UTC-day scopes. Team and
 *   project usage is cumulative until the state is explicitly removed; day
 *   scopes are separate UTC calendar days. A day rule with id 'default'
 *   applies to every UTC day; a YYYY-MM-DD rule overrides it for that day.
 * - USD amounts are exact BigInt fixed-point calculations from explicit
 *   per-model rates only. They are rate-card estimates, never billed amounts.
 *   Estimates pending an actual and unpriced tokens are explicitly labelled
 *   incomplete; unpriceable amounts never invent a value.
 * - State is one checksummed JSON document replaced with fsync + rename under
 *   a per-file in-process queue and cross-process lock file. A corrupt or
 *   mismatched store fails closed and is never silently reset.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, resolve as resolvePath } from 'node:path'
import {
  DEFAULT_WARNING_RATIO,
  TOKEN_CATEGORIES,
  type BudgetState,
  type ModelRate,
  type TokenCategory,
  type TokenCategoryCounts,
  type TokenCounts,
} from './resource-governor.ts'
import { discardIncompleteLockFile, isLockContentionError, reclaimStaleLockFile, releaseOwnedLockFile, retryLockFilesystemOperation } from './file-lock.ts'
import { isNormalizedActualUsage, isUsageActualProvenance, type NormalizedActualUsage, type UsageActualProvenance } from './usage-adapters.ts'
import {
  USAGE_FORECAST_DEFAULT_HORIZON_MS,
  USAGE_FORECAST_DEFAULT_WINDOW_MS,
  blockedUsagePreflight,
  decideUsagePreflight,
  forecastUsage,
  normalizeUsageForecastOptions,
  normalizeUsagePreflightRequest,
  type UsageForecast,
  type UsageForecastModelRate,
  type UsageForecastOptions,
  type UsageForecastRequest,
  type UsageForecastRule,
  type UsageForecastSnapshot,
  type UsagePreflightDecision,
  type UsagePreflightRequest,
} from './usage-forecast-preflight.ts'

export const USAGE_LEDGER_SCHEMA = 'agent-teams-usage-budget-ledger'
export const USAGE_LEDGER_VERSION = 1
export const USAGE_REPORT_SCHEMA = 'agent-teams-usage-budget-report'
export const USAGE_REPORT_VERSION = 1
export const USAGE_SOURCES = ['estimate', 'actual'] as const
export const USAGE_SCOPE_KINDS = ['team', 'project', 'day'] as const
export const USAGE_ACTION_KINDS = ['notify', 'pause', 'stop', 'downgrade_model'] as const
export const USAGE_BUDGET_REASONS = ['token', 'cost'] as const
export const USAGE_INCOMPLETE_REASONS = ['estimated_usage', 'unpriced_tokens', 'no_explicit_rates'] as const
export const USAGE_DEFAULT_LOCK_TIMEOUT_MS = 10_000
export const USAGE_DEFAULT_LOCK_STALE_MS = 30_000
export const USAGE_DEFAULT_DAY_RULE_ID = 'default'
export const USAGE_COST_KIND = 'rate_card_estimate'
export const USAGE_COST_NOTICE = 'USD values are rate-card estimates calculated from explicit model rates and are never billed amounts.'
export const USAGE_MAX_ID_LENGTH = 160
export const USAGE_MAX_MODEL_LENGTH = 160

const MODEL_RATE_SCALE = 6
// 9999-12-31T23:59:59.999Z: keeps every derived UTC day a four-digit YYYY-MM-DD value.
const MAX_TIME_MS = 253_402_300_799_999
const ACTION_ORDER: readonly UsageActionKind[] = USAGE_ACTION_KINDS
const SCOPE_ORDER: readonly UsageScopeKind[] = USAGE_SCOPE_KINDS
const RATE_KEYS = ['inputUsdPerMillion', 'outputUsdPerMillion', 'cacheReadUsdPerMillion', 'cacheWriteUsdPerMillion'] as const
const RULE_KEYS = ['scope', 'id', 'maxTokens', 'maxCostUsd', 'onWarning', 'onExhausted', 'downgradeModel'] as const
const CONFIG_KEYS = ['budgets', 'modelRates', 'warningRatio'] as const
const RECORD_KEYS = ['requestId', 'source', 'model', 'atMs', 'tokens', 'teamId', 'projectId', 'memberId'] as const
const STORED_REQUEST_KEYS = ['teamId', 'projectId', 'requestId', 'source', 'model', 'atMs', 'updatedAtMs', 'tokens', 'memberId', 'provenance'] as const
const ACTUAL_INPUT_KEYS = ['requestId', 'model', 'atMs', 'teamId', 'projectId', 'memberId', 'usage'] as const
const OPTION_KEYS = ['filePath', 'config', 'lockTimeoutMs', 'lockStaleMs'] as const

export type UsageSource = (typeof USAGE_SOURCES)[number]
export type UsageScopeKind = (typeof USAGE_SCOPE_KINDS)[number]
export type UsageActionKind = (typeof USAGE_ACTION_KINDS)[number]
export type UsageBudgetReason = (typeof USAGE_BUDGET_REASONS)[number]
export type UsageIncompleteReason = (typeof USAGE_INCOMPLETE_REASONS)[number]
export type UsageBudgetLedgerErrorCode = 'invalid_config' | 'invalid_event' | 'invalid_input' | 'invalid_state' | 'config_mismatch' | 'lock_timeout'

export interface UsageBudgetCaps {
  /** Maximum total tokens across all four categories. Positive safe integer, or null to disable. */
  readonly maxTokens?: number | null
  /** Maximum rate-card estimated USD. Positive finite number; requires explicit modelRates, or null to disable. */
  readonly maxCostUsd?: number | null
}

export interface UsageBudgetRule extends UsageBudgetCaps {
  readonly scope: UsageScopeKind
  /** Team id, project id, or for day rules 'default' (every UTC day) or YYYY-MM-DD (that date only). */
  readonly id: string
  /** Actions proposed at warning. Default ['notify']; normalized to canonical action order. */
  readonly onWarning?: readonly UsageActionKind[]
  /** Actions proposed at exhaustion. Default ['notify', 'pause']; normalized to canonical action order. */
  readonly onExhausted?: readonly UsageActionKind[]
  /** Suggested target model id for the downgrade_model action hook. Required when either action list includes downgrade_model. */
  readonly downgradeModel?: string | null
}

export interface UsageLedgerConfig {
  readonly budgets?: readonly UsageBudgetRule[]
  readonly modelRates?: Readonly<Record<string, ModelRate>>
  /** 0 < warningRatio < 1; default 0.8 from resource-governor. Applies to token and cost ratios. */
  readonly warningRatio?: number
}

export interface UsageRecordInput {
  readonly requestId: string
  readonly source: UsageSource
  /** Model whose explicit rates price this request. An actual may name a different model than the estimate. */
  readonly model: string
  /** Request timestamp (epoch ms). The first accepted record fixes the accounting timestamp and UTC day. */
  readonly atMs: number
  readonly tokens: TokenCounts
  readonly teamId: string
  readonly projectId?: string | null
  /** Optional member attribution used by member burn-rate groups. Estimates and actuals should carry the same member. */
  readonly memberId?: string | null
}

/** Input to recordActual: usage must be an opaque observation minted by a trusted host/provider adapter. */
export interface UsageActualInput {
  readonly requestId: string
  readonly model: string
  readonly atMs: number
  readonly teamId: string
  readonly projectId?: string | null
  readonly memberId?: string | null
  readonly usage: NormalizedActualUsage
}

export interface UsageRecordResult {
  readonly accepted: boolean
  readonly duplicate: boolean
  readonly code: 'recorded' | 'reconciled' | 'duplicate' | 'ignored' | 'conflict'
  readonly message?: string
  readonly request: UsageRequestRecord
}

export interface UsageRequestRecord {
  readonly teamId: string
  readonly projectId: string | null
  readonly requestId: string
  readonly source: UsageSource
  readonly model: string
  /** Accounting timestamp fixed by the first accepted record. */
  readonly atMs: number
  /** Timestamp of the latest accepted record (the actual when an estimate was reconciled). */
  readonly updatedAtMs: number
  /** UTC calendar day YYYY-MM-DD derived from atMs. */
  readonly day: string
  readonly tokens: TokenCategoryCounts
  readonly totalTokens: number
  /** Present only when the request carries member attribution; legacy records omit it. */
  readonly memberId?: string
  /** Present only on actuals recorded from a normalized host/provider event; legacy/manual records omit it. */
  readonly provenance?: UsageActualProvenance
}

export interface UsageCostEstimate {
  /** Always a rate-card estimate, never a provider invoice or billed amount. */
  readonly kind: typeof USAGE_COST_KIND
  readonly isBilled: false
  readonly currency: 'USD'
  /** Numeric form of exactUsd, or null when unavailable/unrepresentable as a finite number. */
  readonly valueUsd: number | null
  /** Exact trimmed decimal USD string from fixed-point arithmetic, or null when no explicit model rates exist. */
  readonly exactUsd: string | null
  readonly ratesConfigured: boolean
  /** True only with explicit rates, every consumed token category priced, and no request still based on an estimate. */
  readonly complete: boolean
  /** True when the USD figure omits unpriced tokens (a priced lower bound) or rates are absent while tokens exist. */
  readonly lowerBound: boolean
  readonly incompleteReasons: readonly UsageIncompleteReason[]
  readonly unpricedTokens: number
  readonly pricedTokens: number
  readonly estimatedRequestCount: number
  readonly actualRequestCount: number
}

export interface UsageAggregate {
  readonly requestCount: number
  readonly actualRequestCount: number
  readonly estimatedRequestCount: number
  readonly totalTokens: number
  readonly tokensByCategory: TokenCategoryCounts
  /** Tokens of requests whose current source is actual. */
  readonly tokensFromActual: number
  /** Tokens of requests still carrying an estimate (awaiting an actual). */
  readonly tokensFromEstimate: number
  readonly unpricedTokens: number
  readonly pricedTokens: number
  readonly cost: UsageCostEstimate
}

export interface UsageScopeBudgetView {
  readonly scope: UsageScopeKind
  /** Team id, project id, or the evaluated UTC day YYYY-MM-DD. */
  readonly scopeId: string
  /** Rule id as configured; equals scopeId except day rules where 'default' can be the recurring rule. */
  readonly ruleId: string
  /** True for scopes evaluated at nowMs (all team/project rules and the active day's effective rule). */
  readonly active: boolean
  readonly budget: {
    readonly maxTokens: number | null
    readonly maxCostUsd: number | null
    readonly maxCostUsdExact: string | null
    readonly warningRatio: number
  }
  readonly state: BudgetState
  /** Explains the current state: exhausted reasons when exhausted, warning reasons when warning, else empty. */
  readonly reasons: readonly UsageBudgetReason[]
  readonly exhaustedReasons: readonly UsageBudgetReason[]
  readonly warningReasons: readonly UsageBudgetReason[]
  readonly usage: UsageAggregate
}

export interface UsageBudgetAction {
  /** Stable for the rule, evaluated scope/date, state and action kind; independent of tick time. */
  readonly id: string
  readonly kind: UsageActionKind
  readonly scope: UsageScopeKind
  readonly scopeId: string
  readonly ruleId: string
  readonly state: 'warning' | 'exhausted'
  readonly reasons: readonly UsageBudgetReason[]
  readonly evaluatedAtMs: number
  /** Suggested model for the downgrade_model hook, otherwise null. The ledger never switches a model itself. */
  readonly suggestedModel: string | null
  readonly summary: string
}

export interface UsageEvaluationSummary {
  readonly ok: number
  readonly warning: number
  readonly exhausted: number
}

export interface UsageEvaluation {
  readonly requestedNowMs: number
  readonly previousNowMs: number
  readonly nowMs: number
  readonly clockAdjusted: boolean
  readonly activeDay: string
  /** Worst state among active scopes; ok when no active budget exists. */
  readonly state: BudgetState
  readonly summary: UsageEvaluationSummary
  readonly scopes: readonly UsageScopeBudgetView[]
  readonly actions: readonly UsageBudgetAction[]
}

export interface UsageDayReport {
  readonly day: string
  readonly active: boolean
  readonly usage: UsageAggregate
  /** Effective day-rule status for this date (specific date overrides 'default'), or null when no day rule applies. */
  readonly budget: UsageScopeBudgetView | null
}

export interface UsageModelReport {
  readonly model: string
  readonly usage: UsageAggregate
}

export interface UsageReport {
  readonly schema: typeof USAGE_REPORT_SCHEMA
  readonly version: typeof USAGE_REPORT_VERSION
  /** Effective evaluation time (logical clock high-water mark), never a wall-clock read. */
  readonly generatedAtMs: number
  readonly requestedNowMs: number
  readonly clockAdjusted: boolean
  readonly activeDay: string
  readonly state: BudgetState
  readonly summary: UsageEvaluationSummary
  readonly costNotice: string
  readonly totals: UsageAggregate
  readonly activeScopes: readonly UsageScopeBudgetView[]
  readonly days: readonly UsageDayReport[]
  readonly models: readonly UsageModelReport[]
  readonly requests: readonly UsageRequestRecord[]
  readonly actions: readonly UsageBudgetAction[]
}

export interface UsageBudgetLedgerOptions {
  /** State file path. Segments do not apply: one checksummed JSON document holds the whole ledger. */
  readonly filePath: string
  /** Required when creating a new store; optional on reopen and must then equal the persisted configuration. */
  readonly config?: UsageLedgerConfig
  readonly lockTimeoutMs?: number
  readonly lockStaleMs?: number
}

export class UsageBudgetLedgerError extends Error {
  readonly code: UsageBudgetLedgerErrorCode
  readonly path?: string

  constructor(code: UsageBudgetLedgerErrorCode, message: string, path?: string) {
    super(path === undefined ? message : path + ': ' + message)
    this.name = 'UsageBudgetLedgerError'
    this.code = code
    if (path !== undefined) this.path = path
  }
}

// ---------------------------------------------------------------------------
// Validation and fixed-point helpers
// ---------------------------------------------------------------------------

function fail(code: UsageBudgetLedgerErrorCode, message: string, path?: string): never {
  throw new UsageBudgetLedgerError(code, message, path)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function isTextId(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && value.trim() === value && !hasControlChars(value)
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIME_MS
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

interface DecimalValue {
  readonly units: bigint
  readonly scale: number
}

interface Ratio {
  readonly num: bigint
  readonly den: bigint
}

const DECIMAL_PATTERN = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i

function pow10(exponent: number): bigint {
  return 10n ** BigInt(exponent)
}

function parseDecimalString(text: string): DecimalValue | undefined {
  const match = DECIMAL_PATTERN.exec(text)
  if (match === null) return undefined
  const whole = match[1] ?? '0'
  const fraction = match[2] ?? ''
  const exponent = match[3] === undefined ? 0 : Number(match[3])
  if (!Number.isSafeInteger(exponent)) return undefined
  let digits = whole + fraction
  let scale = fraction.length - exponent
  if (!Number.isSafeInteger(scale)) return undefined
  if (scale < 0) {
    digits += '0'.repeat(-scale)
    scale = 0
  }
  return { units: BigInt(digits), scale }
}

function formatUnits(units: bigint, scale: number): string {
  const digits = units.toString().padStart(scale + 1, '0')
  const whole = digits.slice(0, digits.length - scale)
  const fraction = digits.slice(digits.length - scale).replace(/0+$/, '')
  return fraction.length > 0 ? whole + '.' + fraction : whole
}

function zeroCounts(): TokenCategoryCounts {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
}

function copyCounts(counts: TokenCategoryCounts): TokenCategoryCounts {
  return { input: counts.input, output: counts.output, cacheRead: counts.cacheRead, cacheWrite: counts.cacheWrite }
}

function sumCounts(counts: TokenCategoryCounts): number {
  return counts.input + counts.output + counts.cacheRead + counts.cacheWrite
}

function countsEqual(a: TokenCategoryCounts, b: TokenCategoryCounts): boolean {
  return a.input === b.input && a.output === b.output && a.cacheRead === b.cacheRead && a.cacheWrite === b.cacheWrite
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareRequestKey(a: StoredRequest, b: StoredRequest): number {
  const byTeam = compareText(a.teamId, b.teamId)
  return byTeam !== 0 ? byTeam : compareText(a.requestId, b.requestId)
}

function isValidUtcDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false
  const date = new Date(day + 'T00:00:00.000Z')
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day
}

/** UTC calendar day YYYY-MM-DD of a valid request timestamp. */
export function usageUtcDay(atMs: number): string {
  if (!isTimestamp(atMs)) fail('invalid_event', 'atMs must be a safe integer epoch millisecond timestamp')
  return new Date(atMs).toISOString().slice(0, 10)
}

function requireNowMs(value: unknown): number {
  if (!isTimestamp(value)) fail('invalid_input', 'nowMs must be a safe integer epoch millisecond timestamp')
  return value
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

// ---------------------------------------------------------------------------
// Configuration normalization
// ---------------------------------------------------------------------------

interface StoredModelRate {
  readonly inputUsdPerMillion: number
  readonly outputUsdPerMillion: number
  readonly cacheReadUsdPerMillion?: number
  readonly cacheWriteUsdPerMillion?: number
}

interface StoredBudgetRule {
  readonly scope: UsageScopeKind
  readonly id: string
  readonly maxTokens: number | null
  readonly maxCostUsd: number | null
  readonly onWarning: readonly UsageActionKind[]
  readonly onExhausted: readonly UsageActionKind[]
  readonly downgradeModel: string | null
}

interface StoredConfig {
  readonly warningRatio: number
  readonly modelRates: Readonly<Record<string, StoredModelRate>>
  readonly budgets: readonly StoredBudgetRule[]
}

interface ParsedRate {
  readonly input: DecimalValue
  readonly output: DecimalValue
  readonly cacheRead?: DecimalValue
  readonly cacheWrite?: DecimalValue
}

interface ParsedRule {
  readonly scope: UsageScopeKind
  readonly id: string
  readonly maxTokens: number | null
  readonly maxCostUsd: number | null
  readonly maxCostUsdExact: string | null
  readonly costLimitUnits: bigint | null
  readonly onWarning: readonly UsageActionKind[]
  readonly onExhausted: readonly UsageActionKind[]
  readonly downgradeModel: string | null
}

interface ParsedConfig {
  readonly warningRatio: number
  readonly ratio: Ratio
  readonly rates: ReadonlyMap<string, ParsedRate>
  readonly ratesConfigured: boolean
  readonly rules: readonly ParsedRule[]
  readonly costScale: number
  readonly raw: StoredConfig
}

function checkKnownKeys(raw: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) fail('invalid_config', 'unknown field "' + key + '"', path === '' ? key : path + '.' + key)
  }
}

function normalizeActionList(raw: unknown, fallback: readonly UsageActionKind[], path: string): UsageActionKind[] {
  if (raw === undefined) return ACTION_ORDER.filter((kind) => fallback.includes(kind))
  if (!Array.isArray(raw)) fail('invalid_config', 'must be an array of action kinds', path)
  const seen = new Set<UsageActionKind>()
  for (let i = 0; i < raw.length; i += 1) {
    const value: unknown = raw[i]
    if (typeof value !== 'string' || !(USAGE_ACTION_KINDS as readonly string[]).includes(value)) {
      fail('invalid_config', 'unknown action kind "' + String(value) + '"', path + '[' + String(i) + ']')
    }
    const kind = value as UsageActionKind
    if (seen.has(kind)) fail('invalid_config', 'duplicate action kind "' + kind + '"', path + '[' + String(i) + ']')
    seen.add(kind)
  }
  return ACTION_ORDER.filter((kind) => seen.has(kind))
}

function normalizeModelRates(raw: unknown): { rates: Map<string, ParsedRate>; numbers: Record<string, StoredModelRate>; maxScale: number } {
  const rates = new Map<string, ParsedRate>()
  const numbers: Record<string, StoredModelRate> = {}
  let maxScale = 0
  if (raw === undefined) return { rates, numbers, maxScale }
  if (!isPlainObject(raw)) fail('invalid_config', 'must be a plain object mapping model ids to explicit rates', 'modelRates')
  const models = Object.keys(raw).sort(compareText)
  for (const model of models) {
    if (!isTextId(model, USAGE_MAX_MODEL_LENGTH)) fail('invalid_config', 'model ids must be non-empty trimmed text without control characters', 'modelRates')
    const value = raw[model]
    const path = 'modelRates.' + model
    if (!isPlainObject(value)) fail('invalid_config', 'must be a plain object of explicit rates', path)
    for (const key of Object.keys(value)) {
      if (!(RATE_KEYS as readonly string[]).includes(key)) fail('invalid_config', 'unknown model rate field "' + key + '"', path + '.' + key)
    }
    const parsed: Partial<Record<(typeof RATE_KEYS)[number], DecimalValue>> = {}
    const numberParts: Partial<Record<(typeof RATE_KEYS)[number], number>> = {}
    for (const key of RATE_KEYS) {
      const rate = value[key]
      const required = key === 'inputUsdPerMillion' || key === 'outputUsdPerMillion'
      if (rate === undefined) {
        if (required) fail('invalid_config', 'is required and must be an explicit non-negative finite number', path + '.' + key)
        continue
      }
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) {
        fail('invalid_config', 'must be an explicit non-negative finite number of USD per million tokens', path + '.' + key)
      }
      const dec = parseDecimalString(String(rate))
      if (dec === undefined) fail('invalid_config', 'is not a representable decimal number', path + '.' + key)
      parsed[key] = dec
      numberParts[key] = rate
      if (dec.scale > maxScale) maxScale = dec.scale
    }
    rates.set(model, {
      input: parsed.inputUsdPerMillion as DecimalValue,
      output: parsed.outputUsdPerMillion as DecimalValue,
      ...(parsed.cacheReadUsdPerMillion === undefined ? {} : { cacheRead: parsed.cacheReadUsdPerMillion }),
      ...(parsed.cacheWriteUsdPerMillion === undefined ? {} : { cacheWrite: parsed.cacheWriteUsdPerMillion }),
    })
    numbers[model] = {
      inputUsdPerMillion: numberParts.inputUsdPerMillion as number,
      outputUsdPerMillion: numberParts.outputUsdPerMillion as number,
      ...(numberParts.cacheReadUsdPerMillion === undefined ? {} : { cacheReadUsdPerMillion: numberParts.cacheReadUsdPerMillion }),
      ...(numberParts.cacheWriteUsdPerMillion === undefined ? {} : { cacheWriteUsdPerMillion: numberParts.cacheWriteUsdPerMillion }),
    }
  }
  return { rates, numbers, maxScale }
}

interface RawRule {
  readonly scope: UsageScopeKind
  readonly id: string
  readonly maxTokens: number | null
  readonly maxCostUsd: number | null
  readonly maxCostUsdExact: string | null
  readonly onWarning: readonly UsageActionKind[]
  readonly onExhausted: readonly UsageActionKind[]
  readonly downgradeModel: string | null
}

function normalizeRule(raw: unknown, index: number, ratesConfigured: boolean): RawRule {
  const path = 'budgets[' + String(index) + ']'
  if (!isPlainObject(raw)) fail('invalid_config', 'must be a plain object', path)
  checkKnownKeys(raw, RULE_KEYS, path)
  const scope = raw.scope
  if (scope !== 'team' && scope !== 'project' && scope !== 'day') fail('invalid_config', 'scope must be team, project or day', path + '.scope')
  const id = raw.id
  if (!isTextId(id, USAGE_MAX_ID_LENGTH)) fail('invalid_config', 'id must be non-empty trimmed text without control characters', path + '.id')
  if (scope === 'day' && id !== USAGE_DEFAULT_DAY_RULE_ID && !isValidUtcDay(id)) {
    fail('invalid_config', 'day rule id must be "default" or a real UTC date YYYY-MM-DD', path + '.id')
  }
  let maxTokens: number | null = null
  if (raw.maxTokens !== undefined && raw.maxTokens !== null) {
    if (!isPositiveSafeInteger(raw.maxTokens)) fail('invalid_config', 'maxTokens must be a positive safe integer or null', path + '.maxTokens')
    maxTokens = raw.maxTokens
  }
  let maxCostUsd: number | null = null
  let maxCostUsdExact: string | null = null
  if (raw.maxCostUsd !== undefined && raw.maxCostUsd !== null) {
    if (typeof raw.maxCostUsd !== 'number' || !Number.isFinite(raw.maxCostUsd) || raw.maxCostUsd <= 0) {
      fail('invalid_config', 'maxCostUsd must be a positive finite number of USD or null', path + '.maxCostUsd')
    }
    if (!ratesConfigured) fail('invalid_config', 'cost caps require explicit modelRates; no prices are inferred', path + '.maxCostUsd')
    const dec = parseDecimalString(String(raw.maxCostUsd))
    if (dec === undefined) fail('invalid_config', 'is not a representable decimal number', path + '.maxCostUsd')
    maxCostUsd = raw.maxCostUsd
    maxCostUsdExact = formatUnits(dec.units, dec.scale)
  }
  if (maxTokens === null && maxCostUsd === null) fail('invalid_config', 'at least one of maxTokens or maxCostUsd must be configured', path)
  const onWarning = normalizeActionList(raw.onWarning, ['notify'], path + '.onWarning')
  const onExhausted = normalizeActionList(raw.onExhausted, ['notify', 'pause'], path + '.onExhausted')
  let downgradeModel: string | null = null
  if (raw.downgradeModel !== undefined && raw.downgradeModel !== null) {
    if (!isTextId(raw.downgradeModel, USAGE_MAX_MODEL_LENGTH)) fail('invalid_config', 'downgradeModel must be non-empty trimmed text without control characters', path + '.downgradeModel')
    downgradeModel = raw.downgradeModel
  }
  if ((onWarning.includes('downgrade_model') || onExhausted.includes('downgrade_model')) && downgradeModel === null) {
    fail('invalid_config', 'downgradeModel is required when the downgrade_model action is configured', path + '.downgradeModel')
  }
  return { scope, id, maxTokens, maxCostUsd, maxCostUsdExact, onWarning, onExhausted, downgradeModel }
}

function normalizeConfig(raw: unknown): ParsedConfig {
  if (!isPlainObject(raw)) fail('invalid_config', 'config must be a plain object', 'config')
  checkKnownKeys(raw, CONFIG_KEYS, 'config')
  let warningRatio: number = DEFAULT_WARNING_RATIO
  if (raw.warningRatio !== undefined) {
    if (typeof raw.warningRatio !== 'number' || !Number.isFinite(raw.warningRatio) || raw.warningRatio <= 0 || raw.warningRatio >= 1) {
      fail('invalid_config', 'warningRatio must be a finite number strictly between 0 and 1', 'config.warningRatio')
    }
    warningRatio = raw.warningRatio
  }
  const ratioDec = parseDecimalString(String(warningRatio))
  if (ratioDec === undefined) fail('invalid_config', 'warningRatio is not a representable decimal number', 'config.warningRatio')
  const rates = normalizeModelRates(raw.modelRates)
  const ratesConfigured = rates.rates.size > 0
  let rawRules: RawRule[] = []
  if (raw.budgets !== undefined) {
    if (!Array.isArray(raw.budgets)) fail('invalid_config', 'budgets must be an array of rules', 'config.budgets')
    rawRules = raw.budgets.map((rule, index) => normalizeRule(rule, index, ratesConfigured))
  }
  const scopeRank = (scope: UsageScopeKind): number => SCOPE_ORDER.indexOf(scope)
  rawRules.sort((a, b) => (scopeRank(a.scope) - scopeRank(b.scope)) || compareText(a.id, b.id))
  const seenRules = new Set<string>()
  let maxCapScale = 0
  for (const rule of rawRules) {
    const key = rule.scope + '\u0000' + rule.id
    if (seenRules.has(key)) fail('invalid_config', 'duplicate budget rule for ' + rule.scope + ':' + rule.id, 'config.budgets')
    seenRules.add(key)
    if (rule.maxCostUsd !== null) {
      const dec = parseDecimalString(String(rule.maxCostUsd))
      if (dec !== undefined && dec.scale > maxCapScale) maxCapScale = dec.scale
    }
  }
  const costScale = Math.max(rates.maxScale, maxCapScale) + MODEL_RATE_SCALE
  const rules: ParsedRule[] = rawRules.map((rule) => {
    let costLimitUnits: bigint | null = null
    if (rule.maxCostUsd !== null) {
      const dec = parseDecimalString(String(rule.maxCostUsd))
      if (dec === undefined) fail('invalid_config', 'maxCostUsd is not a representable decimal number', 'config.budgets')
      costLimitUnits = dec.units * pow10(costScale - dec.scale)
    }
    return {
      scope: rule.scope,
      id: rule.id,
      maxTokens: rule.maxTokens,
      maxCostUsd: rule.maxCostUsd,
      maxCostUsdExact: rule.maxCostUsdExact,
      costLimitUnits,
      onWarning: rule.onWarning,
      onExhausted: rule.onExhausted,
      downgradeModel: rule.downgradeModel,
    }
  })
  const storedBudgets: StoredBudgetRule[] = rules.map((rule) => ({
    scope: rule.scope,
    id: rule.id,
    maxTokens: rule.maxTokens,
    maxCostUsd: rule.maxCostUsd,
    onWarning: [...rule.onWarning],
    onExhausted: [...rule.onExhausted],
    downgradeModel: rule.downgradeModel,
  }))
  const stored: StoredConfig = { warningRatio, modelRates: rates.numbers, budgets: storedBudgets }
  return {
    warningRatio,
    ratio: { num: ratioDec.units, den: pow10(ratioDec.scale) },
    rates: rates.rates,
    ratesConfigured,
    rules,
    costScale,
    raw: stored,
  }
}

function validateLedgerConfig(config: UsageLedgerConfig): void {
  normalizeConfig(config)
}

// ---------------------------------------------------------------------------
// Event normalization and state model
// ---------------------------------------------------------------------------

interface StoredRequest {
  readonly teamId: string
  readonly projectId: string | null
  readonly requestId: string
  readonly source: UsageSource
  readonly model: string
  readonly atMs: number
  readonly updatedAtMs: number
  readonly tokens: TokenCategoryCounts
  readonly memberId?: string
  readonly provenance?: UsageActualProvenance
}

interface LedgerState {
  clockMs: number
  readonly config: ParsedConfig
  requests: StoredRequest[]
}

function normalizeTokens(raw: unknown, code: 'invalid_event' | 'invalid_state', path: string): TokenCategoryCounts {
  if (!isPlainObject(raw)) fail(code, 'tokens must be a plain object', path)
  for (const key of Object.keys(raw)) {
    if (!(TOKEN_CATEGORIES as readonly string[]).includes(key)) fail(code, 'unknown token category "' + key + '"', path + '.' + key)
  }
  const out = zeroCounts()
  for (const category of TOKEN_CATEGORIES) {
    const value = raw[category]
    if (value === undefined) {
      if (code === 'invalid_state') fail(code, 'stored tokens are missing category ' + category, path + '.' + category)
      continue
    }
    if (!isNonNegativeSafeInteger(value)) fail(code, 'must be a non-negative safe integer token count', path + '.' + category)
    out[category] = value
  }
  if (!Number.isSafeInteger(sumCounts(out))) fail(code, 'total tokens exceed the safe integer range', path)
  return out
}

function validateUsageRecordInput(input: unknown): StoredRequest {
  if (!isPlainObject(input)) fail('invalid_event', 'usage record must be a plain object')
  for (const key of Object.keys(input)) {
    if (!(RECORD_KEYS as readonly string[]).includes(key)) fail('invalid_event', 'unknown field "' + key + '"', key)
  }
  if (!isTextId(input.requestId, USAGE_MAX_ID_LENGTH)) fail('invalid_event', 'requestId must be non-empty trimmed text without control characters', 'requestId')
  if (input.source !== 'estimate' && input.source !== 'actual') fail('invalid_event', 'source must be estimate or actual', 'source')
  if (!isTextId(input.model, USAGE_MAX_MODEL_LENGTH)) fail('invalid_event', 'model must be non-empty trimmed text without control characters', 'model')
  if (!isTimestamp(input.atMs)) fail('invalid_event', 'atMs must be a safe integer epoch millisecond timestamp', 'atMs')
  if (!isTextId(input.teamId, USAGE_MAX_ID_LENGTH)) fail('invalid_event', 'teamId must be non-empty trimmed text without control characters', 'teamId')
  let projectId: string | null = null
  if (input.projectId !== undefined && input.projectId !== null) {
    if (!isTextId(input.projectId, USAGE_MAX_ID_LENGTH)) fail('invalid_event', 'projectId must be non-empty trimmed text without control characters', 'projectId')
    projectId = input.projectId
  }
  let memberId: string | undefined
  if (input.memberId !== undefined && input.memberId !== null) {
    if (!isTextId(input.memberId, USAGE_MAX_ID_LENGTH)) fail('invalid_event', 'memberId must be non-empty trimmed text without control characters', 'memberId')
    memberId = input.memberId
  }
  const tokens = normalizeTokens(input.tokens, 'invalid_event', 'tokens')
  return {
    teamId: input.teamId,
    projectId,
    requestId: input.requestId,
    source: input.source,
    model: input.model,
    atMs: input.atMs,
    updatedAtMs: input.atMs,
    tokens,
    ...(memberId === undefined ? {} : { memberId }),
  }
}

function parseStoredRequest(raw: unknown, index: number): StoredRequest {
  const path = 'state.requests[' + String(index) + ']'
  const invalid = (message: string, sub?: string): never => fail('invalid_state', message, sub === undefined ? path : path + '.' + sub)
  if (!isPlainObject(raw)) return invalid('must be a plain object')
  for (const key of Object.keys(raw)) {
    if (!(STORED_REQUEST_KEYS as readonly string[]).includes(key)) return invalid('unknown field "' + key + '"', key)
  }
  if (!isTextId(raw.teamId, USAGE_MAX_ID_LENGTH)) return invalid('invalid teamId', 'teamId')
  let projectId: string | null = null
  if (raw.projectId !== null) {
    if (!isTextId(raw.projectId, USAGE_MAX_ID_LENGTH)) return invalid('invalid projectId', 'projectId')
    projectId = raw.projectId
  }
  if (!isTextId(raw.requestId, USAGE_MAX_ID_LENGTH)) return invalid('invalid requestId', 'requestId')
  if (raw.source !== 'estimate' && raw.source !== 'actual') return invalid('invalid source', 'source')
  if (!isTextId(raw.model, USAGE_MAX_MODEL_LENGTH)) return invalid('invalid model', 'model')
  if (!isTimestamp(raw.atMs)) return invalid('invalid atMs', 'atMs')
  if (!isTimestamp(raw.updatedAtMs)) return invalid('invalid updatedAtMs', 'updatedAtMs')
  let memberId: string | undefined
  if (raw.memberId !== undefined) {
    if (!isTextId(raw.memberId, USAGE_MAX_ID_LENGTH)) return invalid('invalid memberId', 'memberId')
    memberId = raw.memberId
  }
  let provenance: UsageActualProvenance | undefined
  if (raw.provenance !== undefined) {
    if (raw.source !== 'actual') return invalid('estimate records cannot carry actual provenance', 'provenance')
    if (!isUsageActualProvenance(raw.provenance)) return invalid('invalid actual provenance', 'provenance')
    provenance = { authority: raw.provenance.authority, event: raw.provenance.event, schemaVersion: raw.provenance.schemaVersion }
  }
  let tokens: TokenCategoryCounts
  try {
    tokens = normalizeTokens(raw.tokens, 'invalid_state', path + '.tokens')
  } catch (error) {
    if (error instanceof UsageBudgetLedgerError) throw error
    throw error
  }
  return {
    teamId: raw.teamId,
    projectId,
    requestId: raw.requestId,
    source: raw.source,
    model: raw.model,
    atMs: raw.atMs,
    updatedAtMs: raw.updatedAtMs,
    tokens,
    ...(memberId === undefined ? {} : { memberId }),
    ...(provenance === undefined ? {} : { provenance }),
  }
}

function sortedRequests(requests: readonly StoredRequest[]): StoredRequest[] {
  return [...requests].sort(compareRequestKey)
}

function requestView(request: StoredRequest): UsageRequestRecord {
  return {
    teamId: request.teamId,
    projectId: request.projectId,
    requestId: request.requestId,
    source: request.source,
    model: request.model,
    atMs: request.atMs,
    updatedAtMs: request.updatedAtMs,
    day: new Date(request.atMs).toISOString().slice(0, 10),
    tokens: copyCounts(request.tokens),
    totalTokens: sumCounts(request.tokens),
    ...(request.memberId === undefined ? {} : { memberId: request.memberId }),
    ...(request.provenance === undefined ? {} : { provenance: { authority: request.provenance.authority, event: request.provenance.event, schemaVersion: request.provenance.schemaVersion } }),
  }
}

function canonicalState(state: LedgerState): { clockMs: number; config: StoredConfig; requests: StoredRequest[] } {
  return { clockMs: state.clockMs, config: state.config.raw, requests: sortedRequests(state.requests) }
}

function serializeStateEnvelope(state: LedgerState): string {
  const canonical = canonicalState(state)
  const checksum = sha256Hex(JSON.stringify(canonical))
  return JSON.stringify({
    schema: USAGE_LEDGER_SCHEMA,
    version: USAGE_LEDGER_VERSION,
    checksum: { algorithm: 'sha256', value: checksum },
    state: canonical,
  }) + '\n'
}

function parseStateEnvelope(text: string): LedgerState {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    fail('invalid_state', 'usage ledger state is not valid JSON')
  }
  if (!isPlainObject(parsed)) fail('invalid_state', 'usage ledger envelope must be a plain object')
  const envelopeKeys = Object.keys(parsed)
  if (envelopeKeys.length !== 4 || !['schema', 'version', 'checksum', 'state'].every((key) => envelopeKeys.includes(key))) {
    fail('invalid_state', 'usage ledger envelope has missing or unknown fields')
  }
  if (parsed.schema !== USAGE_LEDGER_SCHEMA) fail('invalid_state', 'usage ledger schema mismatch')
  if (parsed.version !== USAGE_LEDGER_VERSION) fail('invalid_state', 'unsupported usage ledger state version')
  const checksumRaw = parsed.checksum
  if (!isPlainObject(checksumRaw) || Object.keys(checksumRaw).length !== 2 || checksumRaw.algorithm !== 'sha256' || typeof checksumRaw.value !== 'string' || !/^[0-9a-f]{64}$/.test(checksumRaw.value)) {
    fail('invalid_state', 'usage ledger checksum is malformed')
  }
  const stateRaw = parsed.state
  if (!isPlainObject(stateRaw)) fail('invalid_state', 'usage ledger state must be a plain object')
  const stateKeys = Object.keys(stateRaw)
  if (stateKeys.length !== 3 || !['clockMs', 'config', 'requests'].every((key) => stateKeys.includes(key))) {
    fail('invalid_state', 'usage ledger state has missing or unknown fields')
  }
  if (!isTimestamp(stateRaw.clockMs)) fail('invalid_state', 'usage ledger clockMs is invalid')
  let config: ParsedConfig
  try {
    config = normalizeConfig(stateRaw.config)
  } catch (error) {
    if (error instanceof UsageBudgetLedgerError) fail('invalid_state', 'persisted configuration is invalid: ' + error.message)
    throw error
  }
  if (!Array.isArray(stateRaw.requests)) fail('invalid_state', 'usage ledger requests must be an array')
  const requests: StoredRequest[] = []
  const seen = new Set<string>()
  for (let i = 0; i < stateRaw.requests.length; i += 1) {
    const request = parseStoredRequest(stateRaw.requests[i], i)
    const key = request.teamId + '\u0000' + request.requestId
    if (seen.has(key)) fail('invalid_state', 'duplicate stored request for ' + request.teamId + '/' + request.requestId)
    seen.add(key)
    requests.push(request)
  }
  const canonical = { clockMs: stateRaw.clockMs, config: config.raw, requests: sortedRequests(requests) }
  if (JSON.stringify(config.raw) !== JSON.stringify(stateRaw.config)) fail('invalid_state', 'persisted configuration is not canonical')
  const expected = sha256Hex(JSON.stringify(canonical))
  if (expected !== checksumRaw.value) fail('invalid_state', 'usage ledger state checksum mismatch (corrupt or modified store)')
  return { clockMs: canonical.clockMs, config, requests: canonical.requests }
}

// ---------------------------------------------------------------------------
// Aggregation and evaluation (pure)
// ---------------------------------------------------------------------------

function rateDecimal(rate: ParsedRate, category: TokenCategory): DecimalValue | undefined {
  return category === 'input' ? rate.input : category === 'output' ? rate.output : category === 'cacheRead' ? rate.cacheRead : rate.cacheWrite
}

interface InternalAggregate {
  readonly view: UsageAggregate
  readonly costUnits: bigint
}

function computeAggregate(requests: readonly StoredRequest[], config: ParsedConfig): InternalAggregate {
  const tokensByCategory = zeroCounts()
  let actualRequestCount = 0
  let estimatedRequestCount = 0
  let tokensFromActual = 0
  let tokensFromEstimate = 0
  let unpricedTokens = 0
  let pricedTokens = 0
  let costUnits = 0n
  for (const request of requests) {
    if (request.source === 'actual') actualRequestCount += 1
    else estimatedRequestCount += 1
    const requestTotal = sumCounts(request.tokens)
    if (request.source === 'actual') tokensFromActual += requestTotal
    else tokensFromEstimate += requestTotal
    const rate = config.rates.get(request.model)
    for (const category of TOKEN_CATEGORIES) {
      const count = request.tokens[category]
      tokensByCategory[category] += count
      const rateValue = rate === undefined ? undefined : rateDecimal(rate, category)
      if (rateValue === undefined) {
        unpricedTokens += count
      } else {
        pricedTokens += count
        if (count > 0) {
          const exponent = config.costScale - MODEL_RATE_SCALE - rateValue.scale
          costUnits += BigInt(count) * rateValue.units * pow10(exponent)
        }
      }
    }
  }
  const totalTokens = sumCounts(tokensByCategory)
  const incompleteReasons: UsageIncompleteReason[] = []
  if (estimatedRequestCount > 0) incompleteReasons.push('estimated_usage')
  if (config.ratesConfigured && unpricedTokens > 0) incompleteReasons.push('unpriced_tokens')
  if (!config.ratesConfigured) incompleteReasons.push('no_explicit_rates')
  let exactUsd: string | null = null
  let valueUsd: number | null = null
  if (config.ratesConfigured) {
    exactUsd = formatUnits(costUnits, config.costScale)
    const numeric = Number(exactUsd)
    if (Number.isFinite(numeric)) valueUsd = numeric
  }
  const lowerBound = config.ratesConfigured ? unpricedTokens > 0 : totalTokens > 0
  const complete = config.ratesConfigured && estimatedRequestCount === 0 && unpricedTokens === 0
  const cost: UsageCostEstimate = {
    kind: USAGE_COST_KIND,
    isBilled: false,
    currency: 'USD',
    valueUsd,
    exactUsd,
    ratesConfigured: config.ratesConfigured,
    complete,
    lowerBound,
    incompleteReasons,
    unpricedTokens,
    pricedTokens,
    estimatedRequestCount,
    actualRequestCount,
  }
  const view: UsageAggregate = {
    requestCount: requests.length,
    actualRequestCount,
    estimatedRequestCount,
    totalTokens,
    tokensByCategory,
    tokensFromActual,
    tokensFromEstimate,
    unpricedTokens,
    pricedTokens,
    cost,
  }
  return { view, costUnits }
}

function meetsRatio(usage: bigint, limit: bigint, ratio: Ratio): boolean {
  return usage * ratio.den >= limit * ratio.num
}

function buildScopeStatus(rule: ParsedRule, scopeId: string, active: boolean, requests: readonly StoredRequest[], config: ParsedConfig): UsageScopeBudgetView {
  const aggregate = computeAggregate(requests, config)
  const exhaustedReasons: UsageBudgetReason[] = []
  const warningReasons: UsageBudgetReason[] = []
  if (rule.maxTokens !== null) {
    const maxTokens = BigInt(rule.maxTokens)
    const tokens = BigInt(aggregate.view.totalTokens)
    if (tokens >= maxTokens) exhaustedReasons.push('token')
    else if (meetsRatio(tokens, maxTokens, config.ratio)) warningReasons.push('token')
  }
  if (rule.costLimitUnits !== null) {
    if (aggregate.costUnits >= rule.costLimitUnits) exhaustedReasons.push('cost')
    else if (meetsRatio(aggregate.costUnits, rule.costLimitUnits, config.ratio)) warningReasons.push('cost')
  }
  const state: BudgetState = exhaustedReasons.length > 0 ? 'exhausted' : warningReasons.length > 0 ? 'warning' : 'ok'
  const reasons = state === 'exhausted' ? exhaustedReasons : state === 'warning' ? warningReasons : []
  return {
    scope: rule.scope,
    scopeId,
    ruleId: rule.id,
    active,
    budget: {
      maxTokens: rule.maxTokens,
      maxCostUsd: rule.maxCostUsd,
      maxCostUsdExact: rule.maxCostUsdExact,
      warningRatio: config.warningRatio,
    },
    state,
    reasons: [...reasons],
    exhaustedReasons,
    warningReasons,
    usage: aggregate.view,
  }
}

function scopeRequests(rule: ParsedRule, scopeId: string, requests: readonly StoredRequest[]): StoredRequest[] {
  if (rule.scope === 'team') return requests.filter((request) => request.teamId === scopeId)
  if (rule.scope === 'project') return requests.filter((request) => request.projectId === scopeId)
  return requests.filter((request) => new Date(request.atMs).toISOString().slice(0, 10) === scopeId)
}

function actionSummary(rule: ParsedRule, scopeId: string, status: UsageScopeBudgetView, kind: UsageActionKind): string {
  const usage = status.usage
  const measures: string[] = []
  if (status.reasons.includes('token')) measures.push('tokens ' + String(usage.totalTokens) + '/' + String(rule.maxTokens))
  if (status.reasons.includes('cost')) {
    const label = usage.cost.lowerBound ? 'rate-card USD lower bound' : 'rate-card USD estimate'
    measures.push(label + ' ' + (usage.cost.exactUsd ?? 'unavailable') + '/' + (rule.maxCostUsdExact ?? 'unavailable'))
  }
  const prefix = rule.scope + ':' + scopeId + ' ' + status.state + ' (' + status.reasons.join('+') + '): ' + measures.join(', ') + '; action ' + kind
  if (kind === 'notify') return prefix + ': notify'
  if (kind === 'pause') return prefix + ': pause scope'
  if (kind === 'stop') return prefix + ': stop scope'
  return prefix + ': downgrade model to ' + String(rule.downgradeModel)
}

function buildActions(rule: ParsedRule, scopeId: string, status: UsageScopeBudgetView, evaluatedAtMs: number): UsageBudgetAction[] {
  if (status.state === 'ok') return []
  const actionState: 'warning' | 'exhausted' = status.state === 'exhausted' ? 'exhausted' : 'warning'
  const kinds = actionState === 'exhausted' ? rule.onExhausted : rule.onWarning
  return kinds.map((kind) => ({
    id: 'usage-budget:' + rule.scope + ':' + scopeId + ':' + rule.id + ':' + status.state + ':' + kind,
    kind,
    scope: rule.scope,
    scopeId,
    ruleId: rule.id,
    state: actionState,
    reasons: [...status.reasons],
    evaluatedAtMs,
    suggestedModel: kind === 'downgrade_model' ? rule.downgradeModel : null,
    summary: actionSummary(rule, scopeId, status, kind),
  }))
}

function worstState(scopes: readonly UsageScopeBudgetView[]): BudgetState {
  if (scopes.some((scope) => scope.state === 'exhausted')) return 'exhausted'
  if (scopes.some((scope) => scope.state === 'warning')) return 'warning'
  return 'ok'
}

function summarize(scopes: readonly UsageScopeBudgetView[]): UsageEvaluationSummary {
  let ok = 0
  let warning = 0
  let exhausted = 0
  for (const scope of scopes) {
    if (scope.state === 'ok') ok += 1
    else if (scope.state === 'warning') warning += 1
    else exhausted += 1
  }
  return { ok, warning, exhausted }
}

function effectiveDayRule(config: ParsedConfig, day: string): ParsedRule | undefined {
  const specific = config.rules.find((rule) => rule.scope === 'day' && rule.id === day)
  if (specific !== undefined) return specific
  return config.rules.find((rule) => rule.scope === 'day' && rule.id === USAGE_DEFAULT_DAY_RULE_ID)
}

function buildEvaluation(state: LedgerState, requestedNowMs: number, previousNowMs: number, nowMs: number, clockAdjusted: boolean): UsageEvaluation {
  const activeDay = new Date(nowMs).toISOString().slice(0, 10)
  const scopes: UsageScopeBudgetView[] = []
  const actions: UsageBudgetAction[] = []
  for (const rule of state.config.rules) {
    if (rule.scope === 'day' && rule.id !== USAGE_DEFAULT_DAY_RULE_ID && rule.id !== activeDay) continue
    if (rule.scope === 'day') {
      const effective = effectiveDayRule(state.config, activeDay)
      if (effective !== rule) continue
    }
    const scopeId = rule.scope === 'day' ? activeDay : rule.id
    const status = buildScopeStatus(rule, scopeId, true, scopeRequests(rule, scopeId, state.requests), state.config)
    scopes.push(status)
    actions.push(...buildActions(rule, scopeId, status, nowMs))
  }
  return {
    requestedNowMs,
    previousNowMs,
    nowMs,
    clockAdjusted,
    activeDay,
    state: worstState(scopes),
    summary: summarize(scopes),
    scopes,
    actions,
  }
}

function buildReport(state: LedgerState, requestedNowMs: number, previousNowMs: number, nowMs: number, clockAdjusted: boolean): UsageReport {
  const evaluation = buildEvaluation(state, requestedNowMs, previousNowMs, nowMs, clockAdjusted)
  const activeDay = evaluation.activeDay
  const reportRequests = [...state.requests]
    .map(requestView)
    .sort((a, b) => (a.atMs - b.atMs) || compareText(a.teamId, b.teamId) || compareText(a.requestId, b.requestId))
  const modelIds = [...new Set(state.requests.map((request) => request.model))].sort(compareText)
  const models: UsageModelReport[] = modelIds.map((model) => ({
    model,
    usage: computeAggregate(state.requests.filter((request) => request.model === model), state.config).view,
  }))
  const daySet = new Set<string>()
  for (const request of state.requests) daySet.add(new Date(request.atMs).toISOString().slice(0, 10))
  for (const rule of state.config.rules) {
    if (rule.scope !== 'day') continue
    if (rule.id === USAGE_DEFAULT_DAY_RULE_ID) daySet.add(activeDay)
    else daySet.add(rule.id)
  }
  const days: UsageDayReport[] = [...daySet].sort(compareText).map((day) => {
    const rule = effectiveDayRule(state.config, day)
    const usage = computeAggregate(daySet.has(day) ? state.requests.filter((request) => new Date(request.atMs).toISOString().slice(0, 10) === day) : [], state.config).view
    let budget: UsageScopeBudgetView | null = null
    if (rule !== undefined) {
      budget = buildScopeStatus(rule, day, day === activeDay, scopeRequests(rule, day, state.requests), state.config)
    }
    return { day, active: day === activeDay, usage, budget }
  })
  return {
    schema: USAGE_REPORT_SCHEMA,
    version: USAGE_REPORT_VERSION,
    generatedAtMs: nowMs,
    requestedNowMs,
    clockAdjusted,
    activeDay,
    state: evaluation.state,
    summary: evaluation.summary,
    costNotice: USAGE_COST_NOTICE,
    totals: computeAggregate(state.requests, state.config).view,
    activeScopes: evaluation.scopes,
    days,
    models,
    requests: reportRequests,
    actions: evaluation.actions,
  }
}


// ---------------------------------------------------------------------------
// Forecast / preflight snapshot (pure projection of verified ledger state)
// ---------------------------------------------------------------------------
function buildForecastSnapshot(state: LedgerState, nowMs: number): UsageForecastSnapshot {
  const config = state.config
  const requests: UsageForecastRequest[] = state.requests.map((request) => {
    const rate = config.rates.get(request.model)
    let pricedTokens = 0
    let unpricedTokens = 0
    let costUnits = 0n
    for (const category of TOKEN_CATEGORIES) {
      const count = request.tokens[category]
      const rateValue = rate === undefined ? undefined : rateDecimal(rate, category)
      if (rateValue === undefined) unpricedTokens += count
      else {
        pricedTokens += count
        if (count > 0) costUnits += BigInt(count) * rateValue.units * pow10(config.costScale - MODEL_RATE_SCALE - rateValue.scale)
      }
    }
    const totalTokens = sumCounts(request.tokens)
    return {
      requestId: request.requestId,
      teamId: request.teamId,
      projectId: request.projectId,
      memberId: request.memberId ?? null,
      model: request.model,
      source: request.source,
      atMs: request.atMs,
      day: new Date(request.atMs).toISOString().slice(0, 10),
      tokens: copyCounts(request.tokens),
      totalTokens,
      pricedTokens,
      unpricedTokens,
      costExactUsd: config.ratesConfigured ? formatUnits(costUnits, config.costScale) : null,
    }
  })
  const rates: UsageForecastModelRate[] = [...config.rates.entries()].map(([model, rate]) => ({
    model,
    inputUsdPerMillion: formatUnits(rate.input.units, rate.input.scale),
    outputUsdPerMillion: formatUnits(rate.output.units, rate.output.scale),
    cacheReadUsdPerMillion: rate.cacheRead === undefined ? null : formatUnits(rate.cacheRead.units, rate.cacheRead.scale),
    cacheWriteUsdPerMillion: rate.cacheWrite === undefined ? null : formatUnits(rate.cacheWrite.units, rate.cacheWrite.scale),
  }))
  const rules: UsageForecastRule[] = config.rules.map((rule) => ({ scope: rule.scope, id: rule.id, maxTokens: rule.maxTokens, maxCostUsd: rule.maxCostUsd, maxCostUsdExact: rule.maxCostUsdExact, warningRatio: config.warningRatio }))
  return { nowMs, activeDay: new Date(nowMs).toISOString().slice(0, 10), ratesConfigured: config.ratesConfigured, requests, rates, rules }
}

export { validateLedgerConfig }

// ---------------------------------------------------------------------------
// Durable facade: queue, lock file, atomic checkpoint
// ---------------------------------------------------------------------------

const FILE_QUEUES = new Map<string, Promise<void>>()

async function serializeByFile<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = FILE_QUEUES.get(key) ?? Promise.resolve()
  let releaseGate: () => void = () => {}
  const gate = new Promise<void>((resolve) => { releaseGate = resolve })
  const tail = previous.then(() => gate, () => gate)
  FILE_QUEUES.set(key, tail)
  await previous.catch(() => {})
  try {
    return await task()
  } finally {
    releaseGate()
    if (FILE_QUEUES.get(key) === tail) FILE_QUEUES.delete(key)
  }
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : undefined
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

interface LockHandle {
  release(): Promise<void>
}

async function acquireFileLock(lockPath: string, timeoutMs: number, staleMs: number): Promise<LockHandle> {
  await mkdir(dirname(lockPath), { recursive: true })
  const token = randomUUID()
  const deadline = Date.now() + timeoutMs
  let attempt = 0
  let observedLock = false
  for (;;) {
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(lockPath, 'wx')
    } catch (error) {
      const code = errnoCode(error)
      // EEXIST is a definite contended lock. Windows may instead report an
      // ambiguous sharing/permission code while another process deletes or
      // scans the entry; only that ambiguity is eligible for bounded retry.
      if (code !== 'EEXIST' && !isLockContentionError(error)) throw error
      let info: Awaited<ReturnType<typeof stat>>
      try {
        info = await retryLockFilesystemOperation(() => stat(lockPath), { deadline, maxAttempts: Number.MAX_SAFE_INTEGER, baseDelayMs: 2, maxDelayMs: 15 })
      } catch (statError) {
        if (errnoCode(statError) !== 'ENOENT') throw statError
        if (Date.now() >= deadline) {
          if (code === 'EEXIST' || observedLock) fail('lock_timeout', 'timed out waiting for usage ledger lock ' + lockPath)
          // The path never existed: this is a genuine create/permission failure, not a busy lock.
          throw error
        }
        attempt += 1
        await delay(Math.min(50, 4 + attempt * 3))
        continue
      }
      observedLock = true
      if (Date.now() - info.mtimeMs > staleMs) {
        if (await reclaimStaleLockFile(lockPath, { staleMs, deadline })) continue
      }
      if (Date.now() >= deadline) {
        fail('lock_timeout', 'timed out waiting for usage ledger lock ' + lockPath)
      }
      attempt += 1
      await delay(Math.min(50, 4 + attempt * 3))
      continue
    }
    if (handle === undefined) continue
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, at: Date.now() }), 'utf8')
      await handle.sync()
    } catch (error) {
      // We created this exclusive file and never published ownership. Close,
      // then remove only this incomplete lock (bounded retry for sharing errors).
      try { await handle.close() } catch { /* original write/sync failure wins */ }
      await discardIncompleteLockFile(lockPath)
      throw error
    }
    try {
      await handle.close()
    } catch (error) {
      await discardIncompleteLockFile(lockPath)
      throw error
    }
    return {
      async release(): Promise<void> {
        // Ownership is re-read while holding no stale in-memory assumption.
        // Missing/foreign/unreadable locks are never deleted; persistent errors throw.
        await releaseOwnedLockFile(lockPath, token)
      },
    }
  }
}

async function readStateText(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8')
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null
    throw error
  }
}

async function writeStateAtomic(filePath: string, state: LedgerState): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tempPath = dir + '/' + '.' + basename(filePath) + '.' + String(process.pid) + '.' + randomUUID() + '.tmp'
  const text = serializeStateEnvelope(state)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(tempPath, 'wx')
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(tempPath, filePath)
  } catch (error) {
    if (handle !== undefined) {
      try { await handle.close() } catch { /* best-effort close */ }
    }
    try { await unlink(tempPath) } catch (unlinkError) { if (errnoCode(unlinkError) !== 'ENOENT') { /* preserve the original error */ } }
    throw error
  }
}

export class UsageBudgetLedger {
  readonly filePath: string
  private readonly lockPath: string
  private readonly lockTimeoutMs: number
  private readonly lockStaleMs: number

  private constructor(filePath: string, lockTimeoutMs: number, lockStaleMs: number) {
    this.filePath = filePath
    this.lockPath = dirname(filePath) + '/' + '.' + basename(filePath) + '.lock'
    this.lockTimeoutMs = lockTimeoutMs
    this.lockStaleMs = lockStaleMs
  }

  static async open(options: UsageBudgetLedgerOptions): Promise<UsageBudgetLedger> {
    if (!isPlainObject(options)) fail('invalid_config', 'options must be a plain object', 'options')
    for (const key of Object.keys(options)) {
      if (!(OPTION_KEYS as readonly string[]).includes(key)) fail('invalid_config', 'unknown option "' + key + '"', 'options.' + key)
    }
    if (typeof options.filePath !== 'string' || options.filePath.trim().length === 0) fail('invalid_config', 'filePath must be a non-empty path', 'options.filePath')
    const filePath = resolvePath(options.filePath)
    const lockTimeoutMs = options.lockTimeoutMs === undefined ? USAGE_DEFAULT_LOCK_TIMEOUT_MS : options.lockTimeoutMs
    const lockStaleMs = options.lockStaleMs === undefined ? USAGE_DEFAULT_LOCK_STALE_MS : options.lockStaleMs
    if (!isNonNegativeSafeInteger(lockTimeoutMs)) fail('invalid_config', 'lockTimeoutMs must be a non-negative safe integer', 'options.lockTimeoutMs')
    if (!isNonNegativeSafeInteger(lockStaleMs) || lockStaleMs < 100) fail('invalid_config', 'lockStaleMs must be a safe integer >= 100', 'options.lockStaleMs')
    const supplied = options.config === undefined ? undefined : normalizeConfig(options.config)
    const ledger = new UsageBudgetLedger(filePath, lockTimeoutMs, lockStaleMs)
    await serializeByFile(filePath, async () => {
      await mkdir(dirname(filePath), { recursive: true })
      const lock = await acquireFileLock(ledger.lockPath, lockTimeoutMs, lockStaleMs)
      try {
        const text = await readStateText(filePath)
        if (text === null) {
          const config = supplied ?? normalizeConfig({})
          await writeStateAtomic(filePath, { clockMs: 0, config, requests: [] })
          return
        }
        const loaded = parseStateEnvelope(text)
        if (supplied !== undefined && JSON.stringify(supplied.raw) !== JSON.stringify(loaded.config.raw)) {
          fail('config_mismatch', 'supplied configuration differs from the persisted ledger configuration; caps are not reset', 'config')
        }
      } finally {
        await lock.release()
      }
    })
    return ledger
  }

  private async run<T>(write: boolean, fn: (state: LedgerState) => { result: T; changed: boolean } | Promise<{ result: T; changed: boolean }>): Promise<T> {
    return serializeByFile(this.filePath, async () => {
      const lock = await acquireFileLock(this.lockPath, this.lockTimeoutMs, this.lockStaleMs)
      try {
        const text = await readStateText(this.filePath)
        if (text === null) fail('invalid_state', 'usage ledger state file is missing; refusing to reset caps automatically')
        const state = parseStateEnvelope(text)
        const outcome = await fn(state)
        if (write && outcome.changed) await writeStateAtomic(this.filePath, state)
        return outcome.result
      } finally {
        await lock.release()
      }
    })
  }

  /** Record estimate or actual provider usage tokens. Invalid input throws invalid_event without mutation. */
  async record(input: UsageRecordInput): Promise<UsageRecordResult> {
    return this.recordValidated(validateUsageRecordInput(input))
  }

  /** Single locked pass shared by record() and recordActual(); provenance is persisted with the actual itself. */
  private async recordValidated(incoming: StoredRequest): Promise<UsageRecordResult> {
    return this.run<UsageRecordResult>(true, (state) => {
      const index = state.requests.findIndex((request) => request.teamId === incoming.teamId && request.requestId === incoming.requestId)
      if (index === -1) {
        state.requests.push(incoming)
        state.requests = sortedRequests(state.requests)
        return { changed: true, result: { accepted: true, duplicate: false, code: 'recorded', request: requestView(incoming) } }
      }
      const existing = state.requests[index] as StoredRequest
      if (existing.projectId !== incoming.projectId) {
        return {
          changed: false,
          result: {
            accepted: false,
            duplicate: false,
            code: 'conflict',
            message: 'projectId does not match the existing request attribution (' + String(existing.projectId) + '); refusing to move usage between project scopes',
            request: requestView(existing),
          },
        }
      }
      const sameUsage = existing.model === incoming.model && countsEqual(existing.tokens, incoming.tokens)
      if (existing.memberId !== undefined && incoming.memberId !== undefined && existing.memberId !== incoming.memberId) {
        return {
          changed: false,
          result: {
            accepted: false,
            duplicate: false,
            code: 'conflict',
            message: 'memberId does not match the existing request attribution (' + existing.memberId + '); refusing to move usage between member scopes',
            request: requestView(existing),
          },
        }
      }
      if (existing.source === 'estimate') {
        if (incoming.source === 'estimate') {
          if (sameUsage) return { changed: false, result: { accepted: false, duplicate: true, code: 'duplicate', request: requestView(existing) } }
          return {
            changed: false,
            result: { accepted: false, duplicate: false, code: 'conflict', message: 'a different estimate already exists for this request; first estimate is kept', request: requestView(existing) },
          }
        }
        const reconciled: StoredRequest = {
          teamId: existing.teamId,
          projectId: existing.projectId,
          requestId: existing.requestId,
          source: 'actual',
          model: incoming.model,
          atMs: existing.atMs,
          updatedAtMs: incoming.atMs,
          tokens: copyCounts(incoming.tokens),
          ...(existing.memberId !== undefined ? { memberId: existing.memberId } : incoming.memberId !== undefined ? { memberId: incoming.memberId } : {}),
          ...(incoming.provenance === undefined ? {} : { provenance: { authority: incoming.provenance.authority, event: incoming.provenance.event, schemaVersion: incoming.provenance.schemaVersion } }),
        }
        state.requests[index] = reconciled
        state.requests = sortedRequests(state.requests)
        return { changed: true, result: { accepted: true, duplicate: false, code: 'reconciled', request: requestView(reconciled) } }
      }
      if (incoming.source === 'estimate') {
        return {
          changed: false,
          result: { accepted: false, duplicate: false, code: 'ignored', message: 'estimate arrived after actual usage was already recorded; actual is authoritative', request: requestView(existing) },
        }
      }
      if (sameUsage) return { changed: false, result: { accepted: false, duplicate: true, code: 'duplicate', request: requestView(existing) } }
      return {
        changed: false,
        result: { accepted: false, duplicate: false, code: 'conflict', message: 'a different actual already exists for this request; recorded actual is authoritative', request: requestView(existing) },
      }
    })
  }

  /** Read-only deterministic evaluation at an explicit nowMs. Never mutates or advances the clock. */
  async evaluate(nowMs: number): Promise<UsageEvaluation> {
    const requested = requireNowMs(nowMs)
    return this.run<UsageEvaluation>(false, (state) => {
      const previous = state.clockMs
      const effective = Math.max(previous, requested)
      return { changed: false, result: buildEvaluation(state, requested, previous, effective, requested < previous) }
    })
  }

  /**
   * Record actual usage normalized by a trusted host or provider adapter (src/usage-adapters.ts).
   * Bare usage counts are rejected: only an observation carrying adapter provenance is accepted here.
   * Estimates and legacy low-level record() entries remain non-observed and carry no provenance.
   */
  async recordActual(input: UsageActualInput): Promise<UsageRecordResult> {
    if (!isPlainObject(input)) fail('invalid_event', 'actual usage input must be a plain object', 'input')
    for (const key of Object.keys(input)) {
      if (!(ACTUAL_INPUT_KEYS as readonly string[]).includes(key)) fail('invalid_event', 'unknown field "' + key + '"', key)
    }
    if (!isNormalizedActualUsage(input.usage)) fail('invalid_event', 'actual usage must come from a normalized trusted host or provider event (use the usage-adapters normalizers)', 'usage')
    const usage = input.usage
    const validated = validateUsageRecordInput({
      requestId: input.requestId,
      source: 'actual',
      model: input.model,
      atMs: input.atMs,
      teamId: input.teamId,
      projectId: input.projectId,
      memberId: input.memberId,
      tokens: usage.tokens,
    })
    // One locked pass: the authoritative actual and its provenance are persisted together.
    return this.recordValidated({
      ...validated,
      provenance: { authority: usage.provenance.authority, event: usage.provenance.event, schemaVersion: usage.provenance.schemaVersion },
    })
  }

  /** Read-only burn-rate forecast over a locked ledger snapshot at an explicit nowMs. Never mutates the ledger or clock. */
  async forecast(nowMs: number, options: UsageForecastOptions = {}): Promise<UsageForecast> {
    const requested = requireNowMs(nowMs)
    normalizeUsageForecastOptions(options)
    return this.run<UsageForecast>(false, (state) => {
      const effective = Math.max(state.clockMs, requested)
      return { changed: false, result: forecastUsage(buildForecastSnapshot(state, effective), options) }
    })
  }

  /**
   * Advisory preflight decision from one locked, read-only ledger snapshot.
   * Corrupt/unreadable/busy state fails closed with verdict block and code state_unavailable.
   * This method does not reserve budget: the runtime must serialize admission and record its estimate before dispatching a provider request.
   */
  async preflight(request: UsagePreflightRequest, nowMs: number, options: UsageForecastOptions = {}): Promise<UsagePreflightDecision> {
    const requested = requireNowMs(nowMs)
    normalizeUsageForecastOptions(options)
    normalizeUsagePreflightRequest(request)
    try {
      return await this.run<UsagePreflightDecision>(false, (state) => {
        const effective = Math.max(state.clockMs, requested)
        return { changed: false, result: decideUsagePreflight(buildForecastSnapshot(state, effective), request, options) }
      })
    } catch (error) {
      if (error instanceof UsageBudgetLedgerError) return blockedUsagePreflight(request, requested, options, error.code + ': ' + error.message)
      if (errnoCode(error) !== undefined) return blockedUsagePreflight(request, requested, options, 'ledger state is unavailable: ' + (error instanceof Error ? error.message : String(error)))
      throw error
    }
  }

  /** Deterministic evaluation that advances and persists the monotonic logical clock high-water mark. */
  async tick(nowMs: number): Promise<UsageEvaluation> {
    const requested = requireNowMs(nowMs)
    return this.run<UsageEvaluation>(true, (state) => {
      const previous = state.clockMs
      const effective = Math.max(previous, requested)
      state.clockMs = effective
      return { changed: effective !== previous, result: buildEvaluation(state, requested, previous, effective, requested < previous) }
    })
  }

  /** Deterministic usage, budget and action report at an explicit nowMs. Read-only. */
  async report(nowMs: number): Promise<UsageReport> {
    const requested = requireNowMs(nowMs)
    return this.run<UsageReport>(false, (state) => {
      const previous = state.clockMs
      const effective = Math.max(previous, requested)
      return { changed: false, result: buildReport(state, requested, previous, effective, requested < previous) }
    })
  }

  /** Canonical JSON report (single line plus trailing newline), byte-stable for the same ledger state and nowMs. */
  async exportReport(nowMs: number): Promise<string> {
    return JSON.stringify(await this.report(nowMs)) + '\n'
  }
}
