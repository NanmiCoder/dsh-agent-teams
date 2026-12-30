/**
 * Framework-agnostic resource governor for AgentTeams v0.3.0.
 *
 * This is a pure, deterministic domain engine: it performs no I/O, reads no
 * clock, starts no timers and never calls the host. The integration layer feeds
 * it host telemetry and timer observations through explicit timestamps and
 * consumes status snapshots plus member-scoped action proposals.
 *
 * Design overview:
 * - Per-member budgets resolve team defaults with per-member overrides. A
 *   member override of null disables an inherited dimension; undefined inherits.
 * - Token usage is accounted in four non-overlapping categories (input = uncached
 *   input, output, cacheRead, cacheWrite). Usage events are idempotent per member
 *   through their event id, so replaying telemetry never double-counts.
 * - Cost is an ESTIMATE derived only from explicit per-model USD-per-million
 *   rates. No price is ever inferred. Unpriced tokens are reported separately and
 *   excluded from the priced lower bound; cost exhaustion is only claimed when
 *   the priced lower bound reaches the limit.
 * - The logical clock is a monotonic high-water mark of caller timestamps.
 *   Backwards clock readings are clamped and reported, never rewound.
 * - States are ok, warning and exhausted. Exhaustion reasons are token, cost,
 *   wall and stalled (in that canonical order). Exhaustion is irreversible until
 *   resetMember() starts a new epoch; terminal members never produce actions.
 * - An exhausted active member produces one stable member-scoped stop proposal
 *   (kind stop_member, scope member). Unrelated members are never targeted.
 *
 * @module dsh-agent-teams/resource-governor
 */

/** Non-overlapping token categories. input means uncached input tokens. */
export const TOKEN_CATEGORIES = ['input', 'output', 'cacheRead', 'cacheWrite'] as const
export type TokenCategory = (typeof TOKEN_CATEGORIES)[number]
export type TokenCategoryCounts = Record<TokenCategory, number>
/** Partial token counts accepted on a usage event; omitted categories count as zero. */
export type TokenCounts = Partial<TokenCategoryCounts>

/** Explicit exhaustion/warning reasons in canonical output order. */
export const BUDGET_REASONS = ['token', 'cost', 'wall', 'stalled'] as const
export type BudgetReason = (typeof BUDGET_REASONS)[number]

/** Terminal outcomes that may settle an active member. */
export const MEMBER_OUTCOMES = ['completed', 'failed', 'cancelled'] as const
export type MemberOutcome = (typeof MEMBER_OUTCOMES)[number]
export type MemberPhase = 'active' | MemberOutcome
export type BudgetState = 'ok' | 'warning' | 'exhausted'

/** Fraction of a resource limit at which the warning band starts. */
export const DEFAULT_WARNING_RATIO = 0.8
/** Version tag of SerializedGovernorState. */
export const GOVERNOR_STATE_VERSION = 1 as const

const MODEL_RATE_SCALE = 6
const LIMIT_KEYS = ['maxTokens', 'maxCostUsd', 'maxWallTimeMs', 'stallTimeoutMs', 'stallGraceMs'] as const
type LimitKey = (typeof LIMIT_KEYS)[number]
const RATE_KEYS = ['inputUsdPerMillion', 'outputUsdPerMillion', 'cacheReadUsdPerMillion', 'cacheWriteUsdPerMillion'] as const
const CONFIG_KEYS = ['teamDefaults', 'members', 'modelRates', 'warningRatio'] as const

/** Thrown for invalid governor configuration. path identifies the offending field. */
export class ResourceGovernorConfigError extends Error {
  readonly code = 'invalid_config'
  readonly path: string

  constructor(path: string, message: string) {
    super(path + ': ' + message)
    this.name = 'ResourceGovernorConfigError'
    this.path = path
  }
}

/** Thrown for malformed imperative inputs (timestamps, member ids, restore snapshots). */
export class ResourceGovernorInputError extends Error {
  readonly code = 'invalid_input'

  constructor(message: string) {
    super(message)
    this.name = 'ResourceGovernorInputError'
  }
}

/** Budget limits accepted in teamDefaults and per-member overrides. null/omitted disables a limit. */
export interface BudgetLimits {
  /** Maximum total tokens across all four categories. Positive safe integer, or null to disable. */
  readonly maxTokens?: number | null
  /** Maximum ESTIMATED USD cost. Positive finite number, only valid with explicit modelRates, or null to disable. */
  readonly maxCostUsd?: number | null
  /** Maximum wall-clock time since the member epoch started. Positive safe integer ms, or null to disable. */
  readonly maxWallTimeMs?: number | null
  /** Soft stall timeout since last meaningful progress. Positive safe integer ms, or null to disable. */
  readonly stallTimeoutMs?: number | null
  /** Extra grace beyond stallTimeoutMs before stall exhaustion. Positive safe integer ms; defaults to 0. */
  readonly stallGraceMs?: number | null
}

/** Explicit per-model rates in USD per one million tokens. Missing cache rates mean cache tokens are unpriced. */
export interface ModelRate {
  readonly inputUsdPerMillion: number
  readonly outputUsdPerMillion: number
  readonly cacheReadUsdPerMillion?: number
  readonly cacheWriteUsdPerMillion?: number
}

/** Complete governor configuration. Unknown fields are rejected to catch typos that would silently disable budgets. */
export interface ResourceGovernorConfig {
  readonly teamDefaults?: BudgetLimits
  readonly members?: Readonly<Record<string, BudgetLimits>>
  readonly modelRates?: Readonly<Record<string, ModelRate>>
  /** 0 < warningRatio < 1, default DEFAULT_WARNING_RATIO. Applies to token, cost and wall ratios. */
  readonly warningRatio?: number
}

/** Effective limits for one member after defaults/overrides. null means disabled/unlimited. */
export interface ResolvedBudget {
  readonly maxTokens: number | null
  readonly maxCostUsd: number | null
  readonly maxWallTimeMs: number | null
  readonly stallTimeoutMs: number | null
  /** Resolved grace in ms; 0 when stall detection is disabled or no grace was configured. */
  readonly stallGraceMs: number
}

export interface BudgetStatusView extends ResolvedBudget {
  readonly warningRatio: number
}

export interface TokenUsageView {
  readonly totalTokens: number
  readonly tokensByCategory: TokenCategoryCounts
  readonly byModel: Readonly<Record<string, { readonly totalTokens: number; readonly tokensByCategory: TokenCategoryCounts }>>
  readonly eventCount: number
  readonly duplicateEventsIgnored: number
  readonly lastModel: string | null
}

/** Cost is always an estimate. estimatedUsd is null when no modelRates are configured. */
export interface CostEstimate {
  readonly kind: 'estimate'
  /** Priced lower bound of estimated cost in USD, or null when no model rates are configured. */
  readonly estimatedUsd: number | null
  /** Exact decimal representation of estimatedUsd; null when no model rates are configured. */
  readonly exactUsd: string | null
  readonly limitUsd: number | null
  /** True only when model rates are configured and every consumed token category had an explicit rate. */
  readonly complete: boolean
  /** Consumed tokens excluded from estimatedUsd because no explicit rate covered them. */
  readonly unpricedTokens: number
}

export interface MemberTimingView {
  readonly startedAtMs: number
  readonly observedAtMs: number
  readonly wallTimeMs: number
  readonly lastProgressAtMs: number
  readonly sinceLastProgressMs: number
  readonly lastHeartbeatAtMs: number | null
  readonly sinceLastHeartbeatMs: number | null
  readonly terminalAtMs: number | null
}

export interface MemberBudgetStatus {
  readonly memberId: string
  readonly taskId: string | null
  readonly phase: MemberPhase
  readonly terminal: boolean
  readonly epoch: number
  readonly state: BudgetState
  /** Reasons explaining the current state: exhausted reasons when exhausted, warning reasons when warning, else empty. */
  readonly reasons: readonly BudgetReason[]
  readonly exhaustedReasons: readonly BudgetReason[]
  /** Warning-band dimensions, retained even when the state is exhausted for another dimension. */
  readonly warningReasons: readonly BudgetReason[]
  readonly budget: BudgetStatusView
  readonly usage: TokenUsageView
  readonly cost: CostEstimate
  readonly timing: MemberTimingView
}

/** A proposal that targets exactly one member. It never represents a team-wide stop. */
export interface BudgetActionProposal {
  /** Stable per member epoch: stop-member:<memberId>:epoch-<epoch>. */
  readonly id: string
  readonly kind: 'stop_member'
  readonly scope: 'member'
  readonly target: { readonly memberId: string; readonly taskId: string | null }
  readonly reasons: readonly BudgetReason[]
  readonly proposedAtMs: number
  readonly summary: string
}

export interface GovernanceSummary {
  /** Active members by state. */
  readonly ok: number
  readonly warning: number
  readonly exhausted: number
  /** Terminal members (their state is reported per member but they never produce actions). */
  readonly terminal: number
}

export interface GovernanceSnapshot {
  readonly nowMs: number
  readonly members: readonly MemberBudgetStatus[]
  readonly actions: readonly BudgetActionProposal[]
  readonly summary: GovernanceSummary
}

export interface GovernanceTickResult extends GovernanceSnapshot {
  readonly requestedNowMs: number
  readonly previousNowMs: number
  /** True when requestedNowMs was behind the logical clock and got clamped. */
  readonly clockAdjusted: boolean
}

export interface UsageEventInput {
  /** Idempotency key, unique per member. Replays of the same memberId + id are ignored. */
  readonly id: string
  readonly memberId: string
  readonly taskId?: string
  readonly atMs: number
  readonly model: string
  readonly tokens: TokenCounts
}

export type UsageRecordCode = 'recorded' | 'duplicate' | 'invalid_event'

export interface UsageRecordResult {
  /** True only when the event was applied to accounting. */
  readonly accepted: boolean
  /** True when a previously seen memberId + event id was ignored. */
  readonly duplicate: boolean
  readonly code: UsageRecordCode
  readonly message?: string
  readonly status?: MemberBudgetStatus
}

export interface MemberActivityInput {
  readonly memberId: string
  readonly taskId?: string
  readonly atMs: number
}

export type ActivityCode = 'recorded' | 'invalid_event' | 'terminal'

export interface ActivityResult {
  readonly accepted: boolean
  readonly code: ActivityCode
  readonly message?: string
  readonly status?: MemberBudgetStatus
}

export interface RegisterMemberInput {
  readonly memberId: string
  readonly taskId?: string
  readonly atMs: number
}

export interface SettleInput {
  readonly atMs: number
  readonly taskId?: string
}

export type SettleCode = 'settled' | 'invalid_event' | 'unknown_member' | 'already_terminal'

export interface SettleResult {
  readonly accepted: boolean
  readonly code: SettleCode
  readonly message?: string
  readonly status?: MemberBudgetStatus
}

export interface ResetMemberInput {
  readonly atMs: number
  /** New task id; null clears it; undefined keeps the current task id. */
  readonly taskId?: string | null
}

export interface ResourceGovernorOptions {
  /** Initial logical clock; defaults to 0. Must be a finite number in [0, Number.MAX_SAFE_INTEGER]. */
  readonly nowMs?: number
}

export interface SerializedMemberState {
  readonly memberId: string
  readonly taskId: string | null
  readonly phase: MemberPhase
  readonly epoch: number
  readonly startedAtMs: number
  readonly terminalAtMs: number | null
  readonly lastProgressAtMs: number
  readonly lastHeartbeatAtMs: number | null
  readonly lastModel: string | null
  readonly stalledExhausted: boolean
  readonly tokensByCategory: TokenCategoryCounts
  readonly totalTokens: number
  readonly byModel: Readonly<Record<string, TokenCategoryCounts>>
  readonly eventCount: number
  readonly duplicatesIgnored: number
  /** Exact priced cost accumulator, an integer string in units of 10^-costScale USD. */
  readonly costUnits: string
  readonly unpricedTokens: number
  readonly seenEventIds: readonly string[]
}

/** JSON-safe governor checkpoint. Version and costScale must match on restore. */
export interface SerializedGovernorState {
  readonly version: typeof GOVERNOR_STATE_VERSION
  readonly costScale: number
  readonly clockMs: number
  readonly members: readonly SerializedMemberState[]
}

// ---------------------------------------------------------------------------
// Internal parsed representation
// ---------------------------------------------------------------------------

interface DecimalValue {
  readonly units: bigint
  readonly scale: number
}

interface Ratio {
  readonly num: bigint
  readonly den: bigint
}

interface ParsedRate {
  readonly input: DecimalValue
  readonly output: DecimalValue
  readonly cacheRead?: DecimalValue
  readonly cacheWrite?: DecimalValue
}

interface ParsedMemberBudget {
  readonly maxTokens?: number
  readonly maxCostUsd?: number
  readonly costLimitUnits?: bigint
  readonly maxWallTimeMs?: number
  readonly stallTimeoutMs?: number
  readonly stallGraceMs: number
}

interface ParsedConfig {
  readonly teamDefaults: BudgetLimits
  readonly members: ReadonlyMap<string, BudgetLimits>
  readonly modelRates: ReadonlyMap<string, ParsedRate>
  readonly warningRatio: number
  readonly ratio: Ratio
  readonly costScale: number
  readonly ratesConfigured: boolean
  readonly resolved: Map<string, ParsedMemberBudget>
}

interface MemberAccount {
  readonly memberId: string
  taskId?: string
  phase: MemberPhase
  epoch: number
  startedAtMs: number
  terminalAtMs?: number
  lastProgressAtMs: number
  lastHeartbeatAtMs?: number
  lastModel?: string
  stalledExhausted: boolean
  readonly tokensByCategory: TokenCategoryCounts
  totalTokens: number
  readonly byModel: Map<string, TokenCategoryCounts>
  eventCount: number
  duplicatesIgnored: number
  costUnits: bigint
  unpricedTokens: number
  readonly seenEventIds: Set<string>
}

const DECIMAL_PATTERN = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i

function pow10(exponent: number): bigint {
  return 10n ** BigInt(exponent)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isTimestampNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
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

function failConfig(path: string, message: string): never {
  throw new ResourceGovernorConfigError(path, message)
}

function normalizeLimits(raw: unknown, path: string): BudgetLimits {
  if (!isPlainObject(raw)) failConfig(path, 'must be a plain object')
  const out: Record<string, number | null> = {}
  for (const key of Object.keys(raw)) {
    if (!(LIMIT_KEYS as readonly string[]).includes(key)) {
      failConfig(path + '.' + key, 'unknown budget field "' + key + '"')
    }
  }
  for (const key of LIMIT_KEYS) {
    const value = raw[key]
    if (value === undefined) continue
    if (value === null) {
      out[key] = null
      continue
    }
    if (key === 'maxCostUsd') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        failConfig(path + '.' + key, 'must be a positive finite number of USD, or null to disable')
      }
      out[key] = value
    } else {
      if (!isPositiveSafeInteger(value)) {
        failConfig(path + '.' + key, 'must be a positive safe integer, or null to disable')
      }
      out[key] = value
    }
  }
  return out as unknown as BudgetLimits
}

function normalizeModelRates(raw: unknown): { map: Map<string, ParsedRate>; maxScale: number } {
  const map = new Map<string, ParsedRate>()
  let maxScale = 0
  if (raw === undefined) return { map, maxScale }
  if (!isPlainObject(raw)) failConfig('modelRates', 'must be a plain object mapping model ids to explicit rates')
  for (const [model, value] of Object.entries(raw)) {
    if (model.length === 0) failConfig('modelRates', 'model ids must be non-empty strings')
    const path = 'modelRates.' + model
    if (!isPlainObject(value)) failConfig(path, 'must be a plain object')
    for (const key of Object.keys(value)) {
      if (!(RATE_KEYS as readonly string[]).includes(key)) {
        failConfig(path + '.' + key, 'unknown model rate field "' + key + '"')
      }
    }
    const parsed: Partial<Record<(typeof RATE_KEYS)[number], DecimalValue>> = {}
    for (const key of RATE_KEYS) {
      const rate = value[key]
      const required = key === 'inputUsdPerMillion' || key === 'outputUsdPerMillion'
      if (rate === undefined) {
        if (required) failConfig(path + '.' + key, 'is required and must be an explicit non-negative finite number')
        continue
      }
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) {
        failConfig(path + '.' + key, 'must be an explicit non-negative finite number of USD per million tokens')
      }
      const dec = parseDecimalString(String(rate))
      if (dec === undefined) failConfig(path + '.' + key, 'is not a representable decimal number')
      parsed[key] = dec
      if (dec.scale > maxScale) maxScale = dec.scale
    }
    map.set(model, {
      input: parsed.inputUsdPerMillion as DecimalValue,
      output: parsed.outputUsdPerMillion as DecimalValue,
      cacheRead: parsed.cacheReadUsdPerMillion,
      cacheWrite: parsed.cacheWriteUsdPerMillion,
    })
  }
  return { map, maxScale }
}

function resolveMergedBudget(parsed: ParsedConfig, override: BudgetLimits | undefined, path: string): ParsedMemberBudget {
  const pick = (key: LimitKey): number | null | undefined => {
    if (override !== undefined) {
      const value = override[key]
      if (value !== undefined) return value
    }
    return parsed.teamDefaults[key]
  }
  const active = (key: LimitKey): number | undefined => {
    const value = pick(key)
    return value === undefined || value === null ? undefined : value
  }
  const maxTokens = active('maxTokens')
  const maxCostUsd = active('maxCostUsd')
  const maxWallTimeMs = active('maxWallTimeMs')
  const stallTimeoutMs = active('stallTimeoutMs')
  let stallGraceMs = active('stallGraceMs') ?? 0
  if (stallTimeoutMs === undefined) {
    stallGraceMs = 0
  } else if (stallTimeoutMs + stallGraceMs > Number.MAX_SAFE_INTEGER) {
    failConfig(path + '.stallGraceMs', 'stallTimeoutMs + stallGraceMs exceeds the safe integer range')
  }
  let costLimitUnits: bigint | undefined
  if (maxCostUsd !== undefined) {
    const dec = parseDecimalString(String(maxCostUsd))
    if (dec === undefined) failConfig(path + '.maxCostUsd', 'is not a representable decimal number')
    if (parsed.costScale < dec.scale) failConfig(path + '.maxCostUsd', 'precision exceeds the configured cost scale')
    costLimitUnits = dec.units * pow10(parsed.costScale - dec.scale)
  }
  return {
    maxTokens,
    maxCostUsd,
    maxWallTimeMs,
    stallTimeoutMs,
    stallGraceMs,
    costLimitUnits,
  }
}

function resolveInternalBudget(parsed: ParsedConfig, memberId: string): ParsedMemberBudget {
  const cached = parsed.resolved.get(memberId)
  if (cached !== undefined) return cached
  const override = parsed.members.get(memberId)
  const budget = resolveMergedBudget(parsed, override, override === undefined ? 'teamDefaults' : 'members.' + memberId)
  parsed.resolved.set(memberId, budget)
  return budget
}

function normalizeConfig(raw: unknown): ParsedConfig {
  if (!isPlainObject(raw)) failConfig('config', 'must be a plain object')
  for (const key of Object.keys(raw)) {
    if (!(CONFIG_KEYS as readonly string[]).includes(key)) failConfig('config.' + key, 'unknown config field "' + key + '"')
  }
  const teamDefaults = raw.teamDefaults === undefined ? {} : normalizeLimits(raw.teamDefaults, 'teamDefaults')
  const members = new Map<string, BudgetLimits>()
  if (raw.members !== undefined) {
    if (!isPlainObject(raw.members)) failConfig('members', 'must be a plain object mapping member ids to budget overrides')
    for (const [memberId, value] of Object.entries(raw.members)) {
      if (memberId.length === 0) failConfig('members', 'member ids must be non-empty strings')
      members.set(memberId, normalizeLimits(value, 'members.' + memberId))
    }
  }
  const normalizedRates = normalizeModelRates(raw.modelRates)
  const ratesConfigured = normalizedRates.map.size > 0
  let warningRatio = DEFAULT_WARNING_RATIO
  if (raw.warningRatio !== undefined) {
    const value = raw.warningRatio
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 1) {
      failConfig('warningRatio', 'must be a finite number strictly between 0 and 1')
    }
    warningRatio = value
  }
  const ratioDec = parseDecimalString(String(warningRatio))
  if (ratioDec === undefined) failConfig('warningRatio', 'is not a representable decimal number')
  const ratio: Ratio = { num: ratioDec.units, den: pow10(ratioDec.scale) }

  const hasTeamCostLimit = teamDefaults.maxCostUsd !== undefined && teamDefaults.maxCostUsd !== null
  if (!ratesConfigured && hasTeamCostLimit) {
    failConfig('teamDefaults.maxCostUsd', 'estimated cost budgets require explicit modelRates; no prices are inferred')
  }
  for (const [memberId, override] of members) {
    if (override.maxCostUsd !== undefined && override.maxCostUsd !== null && !ratesConfigured) {
      failConfig('members.' + memberId + '.maxCostUsd', 'estimated cost budgets require explicit modelRates; no prices are inferred')
    }
  }

  let maxScale = normalizedRates.maxScale
  const scanCostScale = (limits: BudgetLimits): void => {
    if (typeof limits.maxCostUsd === 'number') {
      const dec = parseDecimalString(String(limits.maxCostUsd))
      if (dec !== undefined && dec.scale > maxScale) maxScale = dec.scale
    }
  }
  scanCostScale(teamDefaults)
  for (const override of members.values()) scanCostScale(override)
  const costScale = maxScale + MODEL_RATE_SCALE

  const parsed: ParsedConfig = {
    teamDefaults,
    members,
    modelRates: normalizedRates.map,
    warningRatio,
    ratio,
    costScale,
    ratesConfigured,
    resolved: new Map(),
  }
  // Validate every resolvable budget eagerly (including timeout + grace overflow).
  resolveMergedBudget(parsed, undefined, 'teamDefaults')
  for (const [memberId, override] of members) resolveMergedBudget(parsed, override, 'members.' + memberId)
  return parsed
}

function toPublicBudget(budget: ParsedMemberBudget): ResolvedBudget {
  return {
    maxTokens: budget.maxTokens ?? null,
    maxCostUsd: budget.maxCostUsd ?? null,
    maxWallTimeMs: budget.maxWallTimeMs ?? null,
    stallTimeoutMs: budget.stallTimeoutMs ?? null,
    stallGraceMs: budget.stallGraceMs,
  }
}

// ---------------------------------------------------------------------------
// Event parsing (passive telemetry ingestion is tolerant: invalid events return
// a rejected result and never mutate state)
// ---------------------------------------------------------------------------

interface ParsedUsageEvent {
  readonly id: string
  readonly memberId: string
  readonly taskId?: string
  readonly atMs: number
  readonly model: string
  readonly counts: TokenCategoryCounts
  readonly total: number
}

interface ParsedMemberEvent {
  readonly memberId: string
  readonly taskId?: string
  readonly atMs: number
}

interface ParsedSettleInput {
  readonly atMs: number
  readonly taskId?: string
}

function parseTokenCounts(raw: unknown): { ok: true; counts: TokenCategoryCounts; total: number } | { ok: false; message: string } {
  if (!isPlainObject(raw)) return { ok: false, message: 'tokens must be a plain object of non-negative integer counts' }
  for (const key of Object.keys(raw)) {
    if (!(TOKEN_CATEGORIES as readonly string[]).includes(key)) {
      return { ok: false, message: 'unknown token category "' + key + '"' }
    }
  }
  const counts = zeroCounts()
  let total = 0
  for (const category of TOKEN_CATEGORIES) {
    const value = raw[category]
    if (value === undefined) continue
    if (!isNonNegativeSafeInteger(value)) {
      return { ok: false, message: 'tokens.' + category + ' must be a non-negative safe integer' }
    }
    counts[category] = value
    total += value
    if (!Number.isSafeInteger(total)) return { ok: false, message: 'tokens total exceeds MAX_SAFE_INTEGER' }
  }
  return { ok: true, counts, total }
}

function parseUsageEvent(raw: unknown): { ok: true; value: ParsedUsageEvent } | { ok: false; message: string } {
  if (!isPlainObject(raw)) return { ok: false, message: 'usage event must be a plain object' }
  const id = raw.id
  if (typeof id !== 'string' || id.length === 0) return { ok: false, message: 'event id must be a non-empty string' }
  const memberId = raw.memberId
  if (typeof memberId !== 'string' || memberId.length === 0) return { ok: false, message: 'memberId must be a non-empty string' }
  const taskId = raw.taskId
  if (taskId !== undefined && (typeof taskId !== 'string' || taskId.length === 0)) {
    return { ok: false, message: 'taskId must be a non-empty string when provided' }
  }
  const atMs = raw.atMs
  if (!isTimestampNumber(atMs)) return { ok: false, message: 'atMs must be a finite number in [0, Number.MAX_SAFE_INTEGER]' }
  const model = raw.model
  if (typeof model !== 'string' || model.length === 0) return { ok: false, message: 'model must be a non-empty string' }
  const parsedCounts = parseTokenCounts(raw.tokens)
  if (!parsedCounts.ok) return { ok: false, message: parsedCounts.message }
  return {
    ok: true,
    value: {
      id,
      memberId,
      ...(taskId !== undefined ? { taskId } : {}),
      atMs,
      model,
      counts: parsedCounts.counts,
      total: parsedCounts.total,
    },
  }
}

function parseMemberEvent(raw: unknown, label: string): { ok: true; value: ParsedMemberEvent } | { ok: false; message: string } {
  if (!isPlainObject(raw)) return { ok: false, message: label + ' event must be a plain object' }
  const memberId = raw.memberId
  if (typeof memberId !== 'string' || memberId.length === 0) return { ok: false, message: 'memberId must be a non-empty string' }
  const taskId = raw.taskId
  if (taskId !== undefined && (typeof taskId !== 'string' || taskId.length === 0)) {
    return { ok: false, message: 'taskId must be a non-empty string when provided' }
  }
  const atMs = raw.atMs
  if (!isTimestampNumber(atMs)) return { ok: false, message: 'atMs must be a finite number in [0, Number.MAX_SAFE_INTEGER]' }
  return { ok: true, value: { memberId, ...(taskId !== undefined ? { taskId } : {}), atMs } }
}

function parseSettleInput(raw: unknown): { ok: true; value: ParsedSettleInput } | { ok: false; message: string } {
  if (!isPlainObject(raw)) return { ok: false, message: 'settle input must be a plain object' }
  const atMs = raw.atMs
  if (!isTimestampNumber(atMs)) return { ok: false, message: 'atMs must be a finite number in [0, Number.MAX_SAFE_INTEGER]' }
  const taskId = raw.taskId
  if (taskId !== undefined && (typeof taskId !== 'string' || taskId.length === 0)) {
    return { ok: false, message: 'taskId must be a non-empty string when provided' }
  }
  return { ok: true, value: { atMs, ...(taskId !== undefined ? { taskId } : {}) } }
}

// ---------------------------------------------------------------------------
// Pure evaluation helpers
// ---------------------------------------------------------------------------

function meetsRatio(used: bigint | number, limit: bigint | number, ratio: Ratio): boolean {
  if (typeof used === 'number' && !Number.isSafeInteger(used)) {
    // Wall elapsed time may be fractional when callers use sub-millisecond timestamps.
    const dec = parseDecimalString(String(used))
    if (dec !== undefined) return dec.units * ratio.den >= BigInt(limit) * ratio.num * pow10(dec.scale)
  }
  return BigInt(used) * ratio.den >= BigInt(limit) * ratio.num
}

/** Soft stall threshold: no meaningful progress for stallTimeoutMs. */
function isSoftStalled(member: MemberAccount, budget: ParsedMemberBudget, nowMs: number): boolean {
  if (budget.stallTimeoutMs === undefined) return false
  return nowMs - member.lastProgressAtMs >= budget.stallTimeoutMs
}

/**
 * Hard stall threshold. After the soft timeout there is a grace window. A
 * heartbeat inside the grace window extends the hard deadline to
 * lastHeartbeatAtMs + stallGraceMs; it never clears the warning or resets the
 * meaningful-progress timer. Without a heartbeat the deadline is
 * lastProgressAtMs + stallTimeoutMs + stallGraceMs. Once observed by a
 * mutating operation the condition is latched until resetMember().
 */
function isHardStalled(member: MemberAccount, budget: ParsedMemberBudget, nowMs: number): boolean {
  if (budget.stallTimeoutMs === undefined) return false
  if (member.stalledExhausted) return true
  const grace = budget.stallGraceMs
  const elapsedProgress = nowMs - member.lastProgressAtMs
  if (elapsedProgress < budget.stallTimeoutMs + grace) return false
  if (member.lastHeartbeatAtMs === undefined) return true
  return nowMs - member.lastHeartbeatAtMs >= grace
}

function latchStall(member: MemberAccount, budget: ParsedMemberBudget, nowMs: number): void {
  if (member.phase !== 'active' || member.stalledExhausted) return
  if (isHardStalled(member, budget, nowMs)) member.stalledExhausted = true
}

function createMember(memberId: string, startedAtMs: number, taskId: string | undefined, epoch: number): MemberAccount {
  return {
    memberId,
    ...(taskId !== undefined ? { taskId } : {}),
    phase: 'active',
    epoch,
    startedAtMs,
    lastProgressAtMs: startedAtMs,
    stalledExhausted: false,
    tokensByCategory: zeroCounts(),
    totalTokens: 0,
    byModel: new Map<string, TokenCategoryCounts>(),
    eventCount: 0,
    duplicatesIgnored: 0,
    costUnits: 0n,
    unpricedTokens: 0,
    seenEventIds: new Set<string>(),
  }
}

function computeStatus(member: MemberAccount, budget: ParsedMemberBudget, nowMs: number, parsed: ParsedConfig): MemberBudgetStatus {
  const exhaustedReasons: BudgetReason[] = []
  const warningReasons: BudgetReason[] = []

  if (budget.maxTokens !== undefined) {
    if (member.totalTokens >= budget.maxTokens) exhaustedReasons.push('token')
    else if (meetsRatio(member.totalTokens, budget.maxTokens, parsed.ratio)) warningReasons.push('token')
  }
  if (budget.costLimitUnits !== undefined) {
    if (member.costUnits >= budget.costLimitUnits) exhaustedReasons.push('cost')
    else if (meetsRatio(member.costUnits, budget.costLimitUnits, parsed.ratio)) warningReasons.push('cost')
  }
  const wallTimeMs = nowMs - member.startedAtMs
  if (budget.maxWallTimeMs !== undefined) {
    if (wallTimeMs >= budget.maxWallTimeMs) exhaustedReasons.push('wall')
    else if (meetsRatio(wallTimeMs, budget.maxWallTimeMs, parsed.ratio)) warningReasons.push('wall')
  }
  if (budget.stallTimeoutMs !== undefined) {
    if (isHardStalled(member, budget, nowMs)) exhaustedReasons.push('stalled')
    else if (isSoftStalled(member, budget, nowMs)) warningReasons.push('stalled')
  }

  const state: BudgetState = exhaustedReasons.length > 0 ? 'exhausted' : warningReasons.length > 0 ? 'warning' : 'ok'
  const reasons = state === 'exhausted' ? exhaustedReasons : state === 'warning' ? warningReasons : []
  const sinceLastProgressMs = nowMs - member.lastProgressAtMs
  const sinceLastHeartbeatMs = member.lastHeartbeatAtMs === undefined ? null : nowMs - member.lastHeartbeatAtMs

  const counts = copyCounts(member.tokensByCategory)
  const modelEntries = [...member.byModel.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([model, modelCounts]) => {
      const copy = copyCounts(modelCounts)
      return [model, { totalTokens: sumCounts(copy), tokensByCategory: copy }] as const
    })
  const byModel = Object.fromEntries(modelEntries) as Record<string, { readonly totalTokens: number; readonly tokensByCategory: TokenCategoryCounts }>

  const exactUsd = parsed.ratesConfigured ? formatUnits(member.costUnits, parsed.costScale) : null
  const estimatedUsd = exactUsd === null ? null : Number(exactUsd)

  return {
    memberId: member.memberId,
    taskId: member.taskId ?? null,
    phase: member.phase,
    terminal: member.phase !== 'active',
    epoch: member.epoch,
    state,
    reasons: [...reasons],
    exhaustedReasons,
    warningReasons,
    budget: { ...toPublicBudget(budget), warningRatio: parsed.warningRatio },
    usage: {
      totalTokens: member.totalTokens,
      tokensByCategory: counts,
      byModel,
      eventCount: member.eventCount,
      duplicateEventsIgnored: member.duplicatesIgnored,
      lastModel: member.lastModel ?? null,
    },
    cost: {
      kind: 'estimate',
      estimatedUsd,
      exactUsd,
      limitUsd: budget.maxCostUsd ?? null,
      complete: parsed.ratesConfigured && member.unpricedTokens === 0,
      unpricedTokens: member.unpricedTokens,
    },
    timing: {
      startedAtMs: member.startedAtMs,
      observedAtMs: nowMs,
      wallTimeMs,
      lastProgressAtMs: member.lastProgressAtMs,
      sinceLastProgressMs,
      lastHeartbeatAtMs: member.lastHeartbeatAtMs ?? null,
      sinceLastHeartbeatMs,
      terminalAtMs: member.terminalAtMs ?? null,
    },
  }
}

// ---------------------------------------------------------------------------
// Checkpoint restore validation
// ---------------------------------------------------------------------------

function stateError(message: string): never {
  throw new ResourceGovernorInputError('Invalid governor state: ' + message)
}

function restoreMember(raw: unknown, seen: Set<string>, clockMs: number): MemberAccount {
  if (!isPlainObject(raw)) stateError('member entry must be a plain object')
  const memberId = raw.memberId
  if (typeof memberId !== 'string' || memberId.length === 0) stateError('memberId must be a non-empty string')
  if (seen.has(memberId)) stateError('duplicate memberId ' + memberId)
  const taskId = raw.taskId
  if (taskId !== null && (typeof taskId !== 'string' || taskId.length === 0)) stateError('taskId must be a non-empty string or null')
  const phase = raw.phase
  if (phase !== 'active' && phase !== 'completed' && phase !== 'failed' && phase !== 'cancelled') stateError('invalid phase for ' + memberId)
  const epoch = raw.epoch
  if (!isNonNegativeSafeInteger(epoch)) stateError('epoch must be a non-negative safe integer')
  const startedAtMs = raw.startedAtMs
  if (!isTimestampNumber(startedAtMs) || startedAtMs > clockMs) stateError('startedAtMs is invalid or after clockMs')
  const terminalAtMs = raw.terminalAtMs
  if (terminalAtMs !== null && (!isTimestampNumber(terminalAtMs) || terminalAtMs > clockMs)) stateError('terminalAtMs is invalid or after clockMs')
  if (phase === 'active' && terminalAtMs !== null) stateError('active member cannot have terminalAtMs')
  if (phase !== 'active' && terminalAtMs === null) stateError('terminal member requires terminalAtMs')
  const lastProgressAtMs = raw.lastProgressAtMs
  if (!isTimestampNumber(lastProgressAtMs) || lastProgressAtMs > clockMs) stateError('lastProgressAtMs is invalid or after clockMs')
  const lastHeartbeatAtMs = raw.lastHeartbeatAtMs
  if (lastHeartbeatAtMs !== null && (!isTimestampNumber(lastHeartbeatAtMs) || lastHeartbeatAtMs > clockMs)) stateError('lastHeartbeatAtMs is invalid or after clockMs')
  const lastModel = raw.lastModel
  if (lastModel !== null && (typeof lastModel !== 'string' || lastModel.length === 0)) stateError('lastModel must be a non-empty string or null')
  const stalledExhausted = raw.stalledExhausted
  if (typeof stalledExhausted !== 'boolean') stateError('stalledExhausted must be a boolean')

  const rawCounts = raw.tokensByCategory
  if (!isPlainObject(rawCounts)) stateError('tokensByCategory must be a plain object')
  for (const key of Object.keys(rawCounts)) if (!(TOKEN_CATEGORIES as readonly string[]).includes(key)) stateError('unknown token category ' + key)
  const counts = zeroCounts()
  for (const category of TOKEN_CATEGORIES) {
    const value = rawCounts[category]
    if (!isNonNegativeSafeInteger(value)) stateError('tokensByCategory.' + category + ' must be a non-negative safe integer')
    counts[category] = value
  }
  const totalTokens = raw.totalTokens
  if (!isNonNegativeSafeInteger(totalTokens)) stateError('totalTokens must be a non-negative safe integer')
  if (totalTokens !== sumCounts(counts)) stateError('totalTokens does not equal the category sum')

  const rawByModel = raw.byModel
  if (!isPlainObject(rawByModel)) stateError('byModel must be a plain object')
  const byModel = new Map<string, TokenCategoryCounts>()
  const modelSums = zeroCounts()
  for (const [model, value] of Object.entries(rawByModel)) {
    if (model.length === 0) stateError('byModel keys must be non-empty model ids')
    if (!isPlainObject(value)) stateError('byModel.' + model + ' must be a plain object')
    for (const key of Object.keys(value)) if (!(TOKEN_CATEGORIES as readonly string[]).includes(key)) stateError('unknown token category ' + key)
    const modelCounts = zeroCounts()
    for (const category of TOKEN_CATEGORIES) {
      const count = value[category]
      if (!isNonNegativeSafeInteger(count)) stateError('byModel.' + model + '.' + category + ' must be a non-negative safe integer')
      modelCounts[category] = count
      const next = modelSums[category] + count
      if (!Number.isSafeInteger(next)) stateError('byModel category sum exceeds MAX_SAFE_INTEGER')
      modelSums[category] = next
    }
    byModel.set(model, modelCounts)
  }
  for (const category of TOKEN_CATEGORIES) {
    if (modelSums[category] !== counts[category]) stateError('byModel category sums do not equal tokensByCategory')
  }

  const eventCount = raw.eventCount
  if (!isNonNegativeSafeInteger(eventCount)) stateError('eventCount must be a non-negative safe integer')
  const duplicatesIgnored = raw.duplicatesIgnored
  if (!isNonNegativeSafeInteger(duplicatesIgnored)) stateError('duplicatesIgnored must be a non-negative safe integer')
  const rawCostUnits = raw.costUnits
  if (typeof rawCostUnits !== 'string' || !/^\d+$/.test(rawCostUnits)) stateError('costUnits must be a non-negative integer string')
  const costUnits = BigInt(rawCostUnits)
  const unpricedTokens = raw.unpricedTokens
  if (!isNonNegativeSafeInteger(unpricedTokens) || unpricedTokens > totalTokens) stateError('unpricedTokens is invalid')
  const rawSeen = raw.seenEventIds
  if (!Array.isArray(rawSeen)) stateError('seenEventIds must be an array')
  const seenEventIds = new Set<string>()
  for (const id of rawSeen) {
    if (typeof id !== 'string' || id.length === 0) stateError('seenEventIds entries must be non-empty strings')
    if (seenEventIds.has(id)) stateError('seenEventIds contains duplicate ids')
    seenEventIds.add(id)
  }
  // seenEventIds persists across reset epochs, so its size is intentionally not tied to eventCount.

  seen.add(memberId)
  return {
    memberId,
    ...(taskId !== null ? { taskId } : {}),
    phase,
    epoch,
    startedAtMs,
    ...(terminalAtMs !== null ? { terminalAtMs } : {}),
    lastProgressAtMs,
    ...(lastHeartbeatAtMs !== null ? { lastHeartbeatAtMs } : {}),
    ...(lastModel !== null ? { lastModel } : {}),
    stalledExhausted,
    tokensByCategory: counts,
    totalTokens,
    byModel,
    eventCount,
    duplicatesIgnored,
    costUnits,
    unpricedTokens,
    seenEventIds,
  }
}

function restoreState(raw: unknown, config: ParsedConfig): { clockMs: number; members: Map<string, MemberAccount> } {
  if (!isPlainObject(raw)) stateError('state must be a plain object')
  if (raw.version !== GOVERNOR_STATE_VERSION) stateError('unsupported version ' + String(raw.version))
  if (raw.costScale !== config.costScale) stateError('costScale ' + String(raw.costScale) + ' does not match configured cost scale ' + config.costScale)
  const clockMs = raw.clockMs
  if (!isTimestampNumber(clockMs)) stateError('clockMs must be a finite number in [0, Number.MAX_SAFE_INTEGER]')
  const list = raw.members
  if (!Array.isArray(list)) stateError('members must be an array')
  const members = new Map<string, MemberAccount>()
  const seen = new Set<string>()
  for (const item of list) {
    const member = restoreMember(item, seen, clockMs)
    members.set(member.memberId, member)
  }
  return { clockMs, members }
}

// ---------------------------------------------------------------------------
// Stateful facade
// ---------------------------------------------------------------------------

/**
 * Deterministic resource governor. Every mutating method takes explicit event
 * or timer timestamps; the class never reads a host clock. Read-only snapshot()
 * / getStatus() evaluate at max(logicalClock, requestedNow) without latching or
 * advancing state. tick() is the timer entry point that advances the clock and
 * latches stall exhaustion.
 */
export class ResourceGovernor {
  private readonly config: ParsedConfig
  private clockMs: number
  private readonly members: Map<string, MemberAccount>

  constructor(config: ResourceGovernorConfig = {}, options: ResourceGovernorOptions = {}) {
    this.config = normalizeConfig(config)
    if (!isPlainObject(options)) throw new ResourceGovernorInputError('options must be a plain object')
    const nowMs = options.nowMs ?? 0
    if (!isTimestampNumber(nowMs)) throw new ResourceGovernorInputError('options.nowMs must be a finite number in [0, Number.MAX_SAFE_INTEGER]')
    this.clockMs = nowMs
    this.members = new Map<string, MemberAccount>()
  }

  /** Current logical clock high-water mark. */
  get nowMs(): number {
    return this.clockMs
  }

  /** Effective budget for a member id (configured override or team defaults). */
  budgetFor(memberId: string): ResolvedBudget {
    if (typeof memberId !== 'string' || memberId.length === 0) throw new ResourceGovernorInputError('memberId must be a non-empty string')
    return toPublicBudget(resolveInternalBudget(this.config, memberId))
  }

  /**
   * Register or re-register an active member at a baseline time. Existing active
   * members keep their accounting and timestamps (taskId may be updated);
   * terminal members are not reopened; use resetMember for that.
   */
  registerMember(input: RegisterMemberInput): MemberBudgetStatus {
    if (!isPlainObject(input)) throw new ResourceGovernorInputError('registerMember input must be a plain object')
    const memberId = input.memberId
    if (typeof memberId !== 'string' || memberId.length === 0) throw new ResourceGovernorInputError('memberId must be a non-empty string')
    const taskId = input.taskId
    if (taskId !== undefined && (typeof taskId !== 'string' || taskId.length === 0)) throw new ResourceGovernorInputError('taskId must be a non-empty string when provided')
    const atMs = input.atMs
    if (!isTimestampNumber(atMs)) throw new ResourceGovernorInputError('atMs must be a finite number in [0, Number.MAX_SAFE_INTEGER]')
    const effectiveAt = this.advanceClock(atMs)
    let member = this.members.get(memberId)
    if (member === undefined) {
      member = createMember(memberId, effectiveAt, taskId, 0)
      this.members.set(memberId, member)
    } else if (member.phase === 'active') {
      latchStall(member, resolveInternalBudget(this.config, memberId), effectiveAt)
      if (taskId !== undefined) member.taskId = taskId
    }
    return computeStatus(member, resolveInternalBudget(this.config, memberId), effectiveAt, this.config)
  }

  /**
   * Record a usage event. The event is idempotent per (memberId, id). Invalid
   * events are rejected without mutating clock, members or seen ids. Late usage
   * on a terminal member is still accounted for audit, but never creates an
   * action. Usage does not count as meaningful progress or heartbeat.
   */
  recordUsage(event: UsageEventInput): UsageRecordResult {
    const parsedEvent = parseUsageEvent(event)
    if (!parsedEvent.ok) return { accepted: false, duplicate: false, code: 'invalid_event', message: parsedEvent.message }
    const input = parsedEvent.value
    const existing = this.members.get(input.memberId)
    if (existing !== undefined && existing.seenEventIds.has(input.id)) {
      existing.duplicatesIgnored += 1
      const budget = resolveInternalBudget(this.config, existing.memberId)
      return {
        accepted: false,
        duplicate: true,
        code: 'duplicate',
        message: 'Duplicate usage event ignored',
        status: computeStatus(existing, budget, this.clockMs, this.config),
      }
    }
    const effectiveAt = Math.max(this.clockMs, input.atMs)
    const baseCounts = existing === undefined ? zeroCounts() : existing.tokensByCategory
    for (const category of TOKEN_CATEGORIES) {
      if (!Number.isSafeInteger(baseCounts[category] + input.counts[category])) {
        return { accepted: false, duplicate: false, code: 'invalid_event', message: 'cumulative token count exceeds MAX_SAFE_INTEGER' }
      }
    }
    if (existing !== undefined && !Number.isSafeInteger(existing.totalTokens + input.total)) {
      return { accepted: false, duplicate: false, code: 'invalid_event', message: 'cumulative token total exceeds MAX_SAFE_INTEGER' }
    }
    const baseModel = existing?.byModel.get(input.model)
    if (baseModel !== undefined) {
      for (const category of TOKEN_CATEGORIES) {
        if (!Number.isSafeInteger(baseModel[category] + input.counts[category])) {
          return { accepted: false, duplicate: false, code: 'invalid_event', message: 'cumulative per-model token count exceeds MAX_SAFE_INTEGER' }
        }
      }
    }

    let unpricedAdd = 0
    let costDelta = 0n
    const modelRate = this.config.modelRates.get(input.model)
    if (modelRate === undefined) {
      unpricedAdd = input.total
    } else {
      for (const category of TOKEN_CATEGORIES) {
        const count = input.counts[category]
        if (count === 0) continue
        const rate = category === 'input' ? modelRate.input
          : category === 'output' ? modelRate.output
            : category === 'cacheRead' ? modelRate.cacheRead
              : modelRate.cacheWrite
        if (rate === undefined) {
          unpricedAdd += count
          continue
        }
        const exponent = this.config.costScale - MODEL_RATE_SCALE - rate.scale
        costDelta += BigInt(count) * rate.units * pow10(exponent)
      }
    }
    if (existing !== undefined && !Number.isSafeInteger(existing.unpricedTokens + unpricedAdd)) {
      return { accepted: false, duplicate: false, code: 'invalid_event', message: 'cumulative unpriced token count exceeds MAX_SAFE_INTEGER' }
    }

    this.clockMs = effectiveAt
    let member = existing
    if (member === undefined) {
      member = createMember(input.memberId, effectiveAt, input.taskId, 0)
      this.members.set(member.memberId, member)
    } else if (member.phase === 'active') {
      latchStall(member, resolveInternalBudget(this.config, member.memberId), effectiveAt)
      if (input.taskId !== undefined) member.taskId = input.taskId
    }
    for (const category of TOKEN_CATEGORIES) member.tokensByCategory[category] += input.counts[category]
    member.totalTokens += input.total
    let modelCounts = member.byModel.get(input.model)
    if (modelCounts === undefined) {
      modelCounts = zeroCounts()
      member.byModel.set(input.model, modelCounts)
    }
    for (const category of TOKEN_CATEGORIES) modelCounts[category] += input.counts[category]
    member.eventCount += 1
    member.lastModel = input.model
    member.costUnits += costDelta
    member.unpricedTokens += unpricedAdd
    member.seenEventIds.add(input.id)
    return {
      accepted: true,
      duplicate: false,
      code: 'recorded',
      status: computeStatus(member, resolveInternalBudget(this.config, member.memberId), effectiveAt, this.config),
    }
  }

  /** Record meaningful progress: resets the stall timer. Does not clear latched exhaustion. */
  recordProgress(event: MemberActivityInput): ActivityResult {
    return this.recordActivity('progress', event)
  }

  /**
   * Record a liveness heartbeat. It does not count as meaningful progress, but a
   * heartbeat inside the stall grace window extends the hard deadline. It does
   * not clear latched exhaustion.
   */
  recordHeartbeat(event: MemberActivityInput): ActivityResult {
    return this.recordActivity('heartbeat', event)
  }

  private recordActivity(kind: 'progress' | 'heartbeat', event: MemberActivityInput): ActivityResult {
    const parsedEvent = parseMemberEvent(event, kind)
    if (!parsedEvent.ok) return { accepted: false, code: 'invalid_event', message: parsedEvent.message }
    const input = parsedEvent.value
    const effectiveAt = this.advanceClock(input.atMs)
    let member = this.members.get(input.memberId)
    if (member === undefined) {
      member = createMember(input.memberId, effectiveAt, input.taskId, 0)
      this.members.set(member.memberId, member)
    } else if (member.phase === 'active') {
      latchStall(member, resolveInternalBudget(this.config, member.memberId), effectiveAt)
      if (input.taskId !== undefined) member.taskId = input.taskId
    }
    const budget = resolveInternalBudget(this.config, member.memberId)
    if (member.phase !== 'active') {
      return {
        accepted: false,
        code: 'terminal',
        message: 'Member is terminal; activity ignored',
        status: computeStatus(member, budget, effectiveAt, this.config),
      }
    }
    if (kind === 'progress') member.lastProgressAtMs = Math.max(member.lastProgressAtMs, effectiveAt)
    else member.lastHeartbeatAtMs = Math.max(member.lastHeartbeatAtMs ?? 0, effectiveAt)
    return { accepted: true, code: 'recorded', status: computeStatus(member, budget, effectiveAt, this.config) }
  }

  /** Settle an active member as completed, failed or cancelled. Terminal members never yield actions. */
  settleMember(memberId: string, outcome: MemberOutcome, input: SettleInput): SettleResult {
    if (typeof memberId !== 'string' || memberId.length === 0) return { accepted: false, code: 'invalid_event', message: 'memberId must be a non-empty string' }
    if (!(MEMBER_OUTCOMES as readonly string[]).includes(outcome)) return { accepted: false, code: 'invalid_event', message: 'outcome must be completed, failed or cancelled' }
    const parsedInput = parseSettleInput(input)
    if (!parsedInput.ok) return { accepted: false, code: 'invalid_event', message: parsedInput.message }
    const member = this.members.get(memberId)
    if (member === undefined) return { accepted: false, code: 'unknown_member', message: 'Unknown member ' + memberId }
    const effectiveAt = this.advanceClock(parsedInput.value.atMs)
    const budget = resolveInternalBudget(this.config, memberId)
    if (member.phase !== 'active') {
      return {
        accepted: false,
        code: 'already_terminal',
        message: 'Member is already ' + member.phase,
        status: computeStatus(member, budget, effectiveAt, this.config),
      }
    }
    latchStall(member, budget, effectiveAt)
    member.phase = outcome
    member.terminalAtMs = effectiveAt
    if (parsedInput.value.taskId !== undefined) member.taskId = parsedInput.value.taskId
    return { accepted: true, code: 'settled', status: computeStatus(member, budget, effectiveAt, this.config) }
  }

  /**
   * Start a new budget epoch for a member: zeroes usage/cost/timing, clears
   * warnings, latched exhaustion and terminal phase, increments epoch, and keeps
   * seen event ids so replay of the previous epoch cannot double-count. An
   * unknown member id creates a fresh active member with epoch 0.
   */
  resetMember(memberId: string, input: ResetMemberInput): MemberBudgetStatus {
    if (typeof memberId !== 'string' || memberId.length === 0) throw new ResourceGovernorInputError('memberId must be a non-empty string')
    if (!isPlainObject(input)) throw new ResourceGovernorInputError('resetMember input must be a plain object')
    const atMs = input.atMs
    if (!isTimestampNumber(atMs)) throw new ResourceGovernorInputError('atMs must be a finite number in [0, Number.MAX_SAFE_INTEGER]')
    const taskId = input.taskId
    if (taskId !== undefined && taskId !== null && (typeof taskId !== 'string' || taskId.length === 0)) {
      throw new ResourceGovernorInputError('taskId must be a non-empty string, null, or omitted')
    }
    const effectiveAt = this.advanceClock(atMs)
    let member = this.members.get(memberId)
    if (member === undefined) {
      member = createMember(memberId, effectiveAt, taskId === null ? undefined : taskId, 0)
      this.members.set(memberId, member)
    } else {
      member.epoch += 1
      member.phase = 'active'
      member.startedAtMs = effectiveAt
      member.lastProgressAtMs = effectiveAt
      delete member.terminalAtMs
      delete member.lastHeartbeatAtMs
      delete member.lastModel
      member.stalledExhausted = false
      member.tokensByCategory.input = 0
      member.tokensByCategory.output = 0
      member.tokensByCategory.cacheRead = 0
      member.tokensByCategory.cacheWrite = 0
      member.totalTokens = 0
      member.byModel.clear()
      member.eventCount = 0
      member.duplicatesIgnored = 0
      member.costUnits = 0n
      member.unpricedTokens = 0
      if (taskId !== undefined) {
        if (taskId === null) delete member.taskId
        else member.taskId = taskId
      }
    }
    return computeStatus(member, resolveInternalBudget(this.config, memberId), effectiveAt, this.config)
  }

  /**
   * Timer entry point. Advances the logical clock to max(clock, nowMs) (clamping
   * backwards readings), latches stall exhaustion for active members, and returns
   * statuses plus member-scoped action proposals.
   */
  tick(nowMs: number): GovernanceTickResult {
    if (!isTimestampNumber(nowMs)) throw new ResourceGovernorInputError('nowMs must be a finite number in [0, Number.MAX_SAFE_INTEGER]')
    const previousNowMs = this.clockMs
    const clockAdjusted = nowMs < previousNowMs
    const effectiveAt = clockAdjusted ? previousNowMs : nowMs
    this.clockMs = effectiveAt
    for (const member of this.members.values()) {
      if (member.phase === 'active') latchStall(member, resolveInternalBudget(this.config, member.memberId), effectiveAt)
    }
    const snapshot = this.evaluate(effectiveAt)
    return { ...snapshot, requestedNowMs: nowMs, previousNowMs, clockAdjusted }
  }

  /** Read-only evaluation at max(logicalClock, nowMs). Does not advance the clock or latch state. */
  snapshot(nowMs?: number): GovernanceSnapshot {
    let effectiveAt = this.clockMs
    if (nowMs !== undefined) {
      if (!isTimestampNumber(nowMs)) throw new ResourceGovernorInputError('nowMs must be a finite number in [0, Number.MAX_SAFE_INTEGER]')
      effectiveAt = Math.max(this.clockMs, nowMs)
    }
    return this.evaluate(effectiveAt)
  }

  /** Read-only status of one member, or undefined when the member is unknown. */
  getStatus(memberId: string, nowMs?: number): MemberBudgetStatus | undefined {
    if (typeof memberId !== 'string' || memberId.length === 0) throw new ResourceGovernorInputError('memberId must be a non-empty string')
    let effectiveAt = this.clockMs
    if (nowMs !== undefined) {
      if (!isTimestampNumber(nowMs)) throw new ResourceGovernorInputError('nowMs must be a finite number in [0, Number.MAX_SAFE_INTEGER]')
      effectiveAt = Math.max(this.clockMs, nowMs)
    }
    const member = this.members.get(memberId)
    if (member === undefined) return undefined
    return computeStatus(member, resolveInternalBudget(this.config, memberId), effectiveAt, this.config)
  }

  /** Deterministic, JSON-safe copy of all governor state. */
  exportState(): SerializedGovernorState {
    const members = [...this.members.values()]
      .sort((left, right) => (left.memberId < right.memberId ? -1 : left.memberId > right.memberId ? 1 : 0))
      .map((member): SerializedMemberState => {
        const byModel: Record<string, TokenCategoryCounts> = {}
        for (const [model, counts] of [...member.byModel.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
          Object.defineProperty(byModel, model, { value: copyCounts(counts), enumerable: true, writable: true, configurable: true })
        }
        return {
          memberId: member.memberId,
          taskId: member.taskId ?? null,
          phase: member.phase,
          epoch: member.epoch,
          startedAtMs: member.startedAtMs,
          terminalAtMs: member.terminalAtMs ?? null,
          lastProgressAtMs: member.lastProgressAtMs,
          lastHeartbeatAtMs: member.lastHeartbeatAtMs ?? null,
          lastModel: member.lastModel ?? null,
          stalledExhausted: member.stalledExhausted,
          tokensByCategory: copyCounts(member.tokensByCategory),
          totalTokens: member.totalTokens,
          byModel,
          eventCount: member.eventCount,
          duplicatesIgnored: member.duplicatesIgnored,
          costUnits: member.costUnits.toString(),
          unpricedTokens: member.unpricedTokens,
          seenEventIds: [...member.seenEventIds].sort(),
        }
      })
    return { version: GOVERNOR_STATE_VERSION, costScale: this.config.costScale, clockMs: this.clockMs, members }
  }

  /**
   * Restore a checkpoint produced by exportState() under an equivalent config
   * (the cost scale is derived from configured rates and cost limits and must
   * match). Throws ResourceGovernorInputError for corrupt or incompatible state.
   */
  static restore(config: ResourceGovernorConfig, state: SerializedGovernorState): ResourceGovernor {
    const governor = new ResourceGovernor(config)
    const restored = restoreState(state as unknown, governor.config)
    governor.clockMs = restored.clockMs
    governor.members.clear()
    for (const [memberId, member] of restored.members) governor.members.set(memberId, member)
    return governor
  }

  private advanceClock(atMs: number): number {
    if (atMs > this.clockMs) this.clockMs = atMs
    return this.clockMs
  }

  private evaluate(nowMs: number): GovernanceSnapshot {
    const statuses: MemberBudgetStatus[] = []
    const actions: BudgetActionProposal[] = []
    let ok = 0
    let warning = 0
    let exhausted = 0
    let terminal = 0
    const sorted = [...this.members.values()].sort((left, right) => (left.memberId < right.memberId ? -1 : left.memberId > right.memberId ? 1 : 0))
    for (const member of sorted) {
      const budget = resolveInternalBudget(this.config, member.memberId)
      const status = computeStatus(member, budget, nowMs, this.config)
      statuses.push(status)
      if (status.terminal) {
        terminal += 1
        continue
      }
      if (status.state === 'ok') {
        ok += 1
      } else if (status.state === 'warning') {
        warning += 1
      } else {
        exhausted += 1
        const reasons = [...status.exhaustedReasons]
        const taskLabel = member.taskId !== undefined ? ' (task "' + member.taskId + '")' : ''
        actions.push({
          id: 'stop-member:' + member.memberId + ':epoch-' + member.epoch,
          kind: 'stop_member',
          scope: 'member',
          target: { memberId: member.memberId, taskId: member.taskId ?? null },
          reasons,
          proposedAtMs: nowMs,
          summary: 'Stop member "' + member.memberId + '"' + taskLabel + ' only: budget exhausted (' + reasons.join(', ') + '). Unrelated members are not affected.',
        })
      }
    }
    return { nowMs, members: statuses, actions, summary: { ok, warning, exhausted, terminal } }
  }
}

/** Validate a governor configuration, throwing ResourceGovernorConfigError with the offending path. */
export function validateGovernorConfig(config: ResourceGovernorConfig): void {
  normalizeConfig(config)
}

/** Resolve the effective budget for a member id without creating a governor. Throws on invalid config. */
export function resolveGovernorBudget(config: ResourceGovernorConfig, memberId: string): ResolvedBudget {
  if (typeof memberId !== 'string' || memberId.length === 0) throw new ResourceGovernorInputError('memberId must be a non-empty string')
  const parsed = normalizeConfig(config)
  return toPublicBudget(resolveInternalBudget(parsed, memberId))
}
