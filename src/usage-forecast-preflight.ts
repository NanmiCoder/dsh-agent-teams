/**
 * Pure burn-rate forecast and preflight decision policy for AgentTeams v0.5.
 *
 * No I/O, clocks, timers or provider calls. Ledger state is supplied as a
 * plain snapshot by usage-budget-ledger.ts. USD figures are rate-card
 * projections from explicit rates, never billed amounts. Token projections
 * and projected USD use ceil at the displayed precision (integers / 6 dp)
 * so a forecast never understates forward spend by rounding.
 */
import type { BudgetState, TokenCategoryCounts, TokenCounts } from './resource-governor.ts'
import type { UsageAggregate, UsageBudgetReason, UsageCostEstimate, UsageIncompleteReason, UsageScopeKind } from './usage-budget-ledger.ts'

export const USAGE_FORECAST_SCHEMA = 'agent-teams-usage-forecast'
export const USAGE_FORECAST_VERSION = 1
export const USAGE_PREFLIGHT_SCHEMA = 'agent-teams-usage-preflight'
export const USAGE_PREFLIGHT_VERSION = 1
export const USAGE_FORECAST_DEFAULT_WINDOW_MS = 86_400_000
export const USAGE_FORECAST_DEFAULT_HORIZON_MS = 86_400_000
export const USAGE_FORECAST_NOTICE = 'Linear burn-rate projection from the recent accounting window. Forecasts are planning estimates, not measured future usage or billed amounts.'
export const USAGE_PREFLIGHT_NOTICE = 'Advisory preflight decision from one locked ledger snapshot. The runtime must serialize admission and provider requests, and block on state_unavailable.'

export type UsageForecastErrorCode = 'invalid_options' | 'invalid_request'
export class UsageForecastError extends Error {
  readonly code: UsageForecastErrorCode
  readonly field?: string
  constructor(code: UsageForecastErrorCode, message: string, field?: string) {
    super(message)
    this.name = 'UsageForecastError'
    this.code = code
    if (field !== undefined) this.field = field
  }
}

export interface UsageForecastOptions {
  /** Rolling historical accounting window; default 24h. */
  readonly windowMs?: number
  /** Forward projection horizon for cumulative scopes; default 24h. Day caps use min(horizon, time left in the active UTC day). */
  readonly horizonMs?: number
}
export interface NormalizedUsageForecastOptions { readonly windowMs: number; readonly horizonMs: number }
export function normalizeUsageForecastOptions(value: unknown): NormalizedUsageForecastOptions {
  if (value === undefined) value = {}
  if (!isPlainObject(value)) throw new UsageForecastError('invalid_options', 'forecast options must be a plain object')
  for (const key of Object.keys(value)) if (key !== 'windowMs' && key !== 'horizonMs') throw new UsageForecastError('invalid_options', 'unknown forecast option "' + key + '"', key)
  const windowMs = value.windowMs === undefined ? USAGE_FORECAST_DEFAULT_WINDOW_MS : value.windowMs
  const horizonMs = value.horizonMs === undefined ? USAGE_FORECAST_DEFAULT_HORIZON_MS : value.horizonMs
  if (typeof windowMs !== 'number' || !Number.isSafeInteger(windowMs) || windowMs <= 0) throw new UsageForecastError('invalid_options', 'windowMs must be a positive safe integer', 'windowMs')
  if (typeof horizonMs !== 'number' || !Number.isSafeInteger(horizonMs) || horizonMs <= 0) throw new UsageForecastError('invalid_options', 'horizonMs must be a positive safe integer', 'horizonMs')
  return { windowMs, horizonMs }
}

/** One request priced by the ledger at its stored rate scale. */
export interface UsageForecastRequest {
  readonly requestId: string
  readonly teamId: string
  readonly projectId: string | null
  readonly memberId: string | null
  readonly model: string
  readonly source: 'estimate' | 'actual'
  readonly atMs: number
  readonly day: string
  readonly tokens: TokenCategoryCounts
  readonly totalTokens: number
  readonly pricedTokens: number
  readonly unpricedTokens: number
  readonly costExactUsd: string | null
}
export interface UsageForecastModelRate {
  readonly model: string
  readonly inputUsdPerMillion: string
  readonly outputUsdPerMillion: string
  readonly cacheReadUsdPerMillion: string | null
  readonly cacheWriteUsdPerMillion: string | null
}
export interface UsageForecastRule {
  readonly scope: UsageScopeKind
  readonly id: string
  readonly maxTokens: number | null
  readonly maxCostUsd: number | null
  readonly maxCostUsdExact: string | null
  readonly warningRatio: number
}
/** Normalized accounting snapshot used by both pure engines. Built by the ledger facade. */
export interface UsageForecastSnapshot {
  readonly nowMs: number
  readonly activeDay: string
  readonly ratesConfigured: boolean
  readonly requests: readonly UsageForecastRequest[]
  readonly rates: readonly UsageForecastModelRate[]
  readonly rules: readonly UsageForecastRule[]
}

export type UsageForecastDimension = 'member' | 'team' | 'project' | 'day' | 'total'
export interface ProjectedCostEstimate {
  readonly kind: 'rate_card_estimate'
  readonly isBilled: false
  readonly currency: 'USD'
  readonly exactUsd: string | null
  readonly valueUsd: number | null
  readonly complete: boolean
  readonly lowerBound: boolean
  readonly unpricedTokens: string
}
export interface UsageForecastBucket {
  readonly dimension: UsageForecastDimension
  /** null is the unattributed member/project bucket. */
  readonly key: string | null
  readonly observed: UsageAggregate
  readonly tokensPerHour: string
  readonly costUsdPerHour: string | null
  readonly projectedTokens: string
  readonly projectedTokensValue: number | null
  readonly projectedCost: ProjectedCostEstimate
}
export interface UsageForecastCurrentMeasure {
  readonly tokens: number
  readonly costUsdExact: string | null
  readonly unpricedTokens: number
  readonly estimatedRequestCount: number
  readonly lowerBound: boolean
}
export interface UsageForecastProjectedMeasure {
  readonly tokens: string
  readonly costUsdExact: string | null
  readonly unpricedTokens: string
  readonly lowerBound: boolean
}
export interface UsageForecastHeadroom {
  readonly scope: UsageScopeKind
  readonly scopeId: string
  readonly ruleId: string
  readonly active: true
  readonly horizonMs: number
  readonly budget: { readonly maxTokens: number | null; readonly maxCostUsd: number | null; readonly maxCostUsdExact: string | null; readonly warningRatio: number }
  readonly current: UsageForecastCurrentMeasure
  readonly projectedAdditional: UsageForecastProjectedMeasure
  readonly projected: UsageForecastProjectedMeasure
  readonly currentState: BudgetState
  readonly currentExhaustedReasons: readonly UsageBudgetReason[]
  readonly currentWarningReasons: readonly UsageBudgetReason[]
  readonly projectedState: BudgetState
  readonly projectedExhaustedReasons: readonly UsageBudgetReason[]
  readonly projectedWarningReasons: readonly UsageBudgetReason[]
  /** Current cap minus current priced usage, clamped at zero. Strings preserve exact decimal/BigInt values. */
  readonly remainingBudget: { readonly tokens: string | null; readonly costUsdExact: string | null }
  /** Cap minus projected total, clamped at zero. */
  readonly projectedRemainingBudget: { readonly tokens: string | null; readonly costUsdExact: string | null }
  /** True when some current or recent tokens have no explicit rate; USD figures omit them. */
  readonly costLowerBound: boolean
}
export interface UsageForecast {
  readonly schema: typeof USAGE_FORECAST_SCHEMA
  readonly version: typeof USAGE_FORECAST_VERSION
  readonly generatedAtMs: number
  readonly activeDay: string
  readonly windowMs: number
  readonly horizonMs: number
  readonly basis: string
  readonly costNotice: string
  readonly currency: 'USD'
  readonly groups: { readonly member: readonly UsageForecastBucket[]; readonly team: readonly UsageForecastBucket[]; readonly project: readonly UsageForecastBucket[]; readonly day: readonly UsageForecastBucket[] }
  readonly totals: UsageForecastBucket
  readonly scopes: readonly UsageForecastHeadroom[]
}

// ---- exact fixed-point helpers (BigInt only) ------------------------------------------------
interface Dec { readonly units: bigint; readonly scale: number }
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
function pow10(exponent: number): bigint { return 10n ** BigInt(exponent) }
function parseUsd(text: string): Dec {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text)
  if (match === null) throw new Error('invalid decimal produced by ledger: ' + text)
  const fraction = match[2] ?? ''
  return { units: BigInt(match[1] + fraction), scale: fraction.length }
}
function formatUnits(units: bigint, scale: number): string {
  const negative = units < 0n
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0')
  const whole = scale === 0 ? digits : digits.slice(0, digits.length - scale)
  const fraction = scale === 0 ? '' : digits.slice(digits.length - scale).replace(/0+$/, '')
  const text = fraction.length === 0 ? whole : whole + '.' + fraction
  return negative && units !== 0n ? '-' + text : text
}
function align(a: Dec, b: Dec): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale)
  return [a.units * pow10(scale - a.scale), b.units * pow10(scale - b.scale), scale]
}
function addDec(a: Dec, b: Dec): Dec { const [x, y, scale] = align(a, b); return { units: x + y, scale } }
function compareDec(a: Dec, b: Dec): number { const [x, y] = align(a, b); return x < y ? -1 : x > y ? 1 : 0 }
function sumUsd(values: readonly string[]): string {
  let total: Dec = { units: 0n, scale: 0 }
  for (const value of values) total = addDec(total, parseUsd(value))
  return formatUnits(total.units, total.scale)
}
function nonzeroDec(text: string): Dec | null { const value = parseUsd(text); return value.units === 0n ? null : value }
function subtractClamped(cap: string, used: string | null): string | null {
  if (used === null) return null
  const [c, u, scale] = align(parseUsd(cap), parseUsd(used))
  return formatUnits(c > u ? c - u : 0n, scale)
}
function ceilDiv(numerator: bigint, denominator: bigint): bigint { return numerator / denominator + (numerator % denominator === 0n ? 0n : 1n) }
function mulDivCeilInt(value: number, numerator: number, denominator: number): bigint {
  return ceilDiv(BigInt(value) * BigInt(numerator), BigInt(denominator))
}
function projectUsdCeil6(value: string, numerator: number, denominator: number): string {
  const parsed = parseUsd(value)
  const outputScale = 6
  let top = parsed.units * BigInt(numerator)
  let bottom = BigInt(denominator)
  if (outputScale >= parsed.scale) top *= pow10(outputScale - parsed.scale)
  else bottom *= pow10(parsed.scale - outputScale)
  return formatUnits(ceilDiv(top, bottom), outputScale)
}
function roundRatio(numerator: bigint, denominator: bigint, scale: number): string {
  const scaled = numerator * pow10(scale)
  let q = scaled / denominator
  if ((scaled % denominator) * 2n >= denominator) q += 1n
  return formatUnits(q, scale)
}
function tokensPerHour(value: number, windowMs: number): string { return roundRatio(BigInt(value) * 3_600_000n, BigInt(windowMs), 6) }
function usdRatePerHour(value: string, windowMs: number): string {
  const parsed = parseUsd(value)
  return roundRatio(parsed.units * 3_600_000n, BigInt(windowMs) * pow10(parsed.scale), 6)
}
function ratioFraction(value: number): { num: bigint; den: bigint } {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value))
  if (match === null) return { num: 0n, den: 1n }
  const frac = match[2] ?? ''
  const exponent = Number(match[3] ?? '0') - frac.length
  const digits = BigInt(match[1] + frac)
  return exponent >= 0 ? { num: digits * pow10(exponent), den: 1n } : { num: digits, den: pow10(-exponent) }
}

// ---- aggregation and projection ------------------------------------------------------------
function zeroCategories(): TokenCategoryCounts { return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
const CATEGORIES = ['input', 'output', 'cacheRead', 'cacheWrite'] as const
function aggregateRequests(requests: readonly UsageForecastRequest[], ratesConfigured: boolean, costNotice: string): { view: UsageAggregate; costExactUsd: string | null } {
  const tokensByCategory = zeroCategories()
  let actualRequestCount = 0
  let estimatedRequestCount = 0
  let tokensFromActual = 0
  let tokensFromEstimate = 0
  let pricedTokens = 0
  let unpricedTokens = 0
  const costs: string[] = []
  for (const request of requests) {
    if (request.source === 'actual') actualRequestCount += 1
    else estimatedRequestCount += 1
    if (request.source === 'actual') tokensFromActual += request.totalTokens
    else tokensFromEstimate += request.totalTokens
    pricedTokens += request.pricedTokens
    unpricedTokens += request.unpricedTokens
    if (request.costExactUsd !== null) costs.push(request.costExactUsd)
    for (const category of CATEGORIES) tokensByCategory[category] += request.tokens[category]
  }
  const totalTokens = tokensByCategory.input + tokensByCategory.output + tokensByCategory.cacheRead + tokensByCategory.cacheWrite
  const costExactUsd = ratesConfigured ? sumUsd(costs) : null
  const numeric = costExactUsd === null ? null : Number(costExactUsd)
  const incompleteReasons: UsageIncompleteReason[] = []
  if (estimatedRequestCount > 0) incompleteReasons.push('estimated_usage')
  if (ratesConfigured && unpricedTokens > 0) incompleteReasons.push('unpriced_tokens')
  if (!ratesConfigured) incompleteReasons.push('no_explicit_rates')
  const cost: UsageCostEstimate = {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: numeric !== null && Number.isFinite(numeric) ? numeric : null, exactUsd: costExactUsd,
    ratesConfigured, complete: ratesConfigured && estimatedRequestCount === 0 && unpricedTokens === 0,
    lowerBound: ratesConfigured ? unpricedTokens > 0 : totalTokens > 0, incompleteReasons, unpricedTokens, pricedTokens, estimatedRequestCount, actualRequestCount,
  }
  const view: UsageAggregate = { requestCount: requests.length, actualRequestCount, estimatedRequestCount, totalTokens, tokensByCategory, tokensFromActual, tokensFromEstimate, unpricedTokens, pricedTokens, cost }
  void costNotice
  return { view, costExactUsd }
}
function projectMeasure(view: UsageAggregate, horizonMs: number, windowMs: number): { tokens: string; costUsd: string | null; unpricedTokens: string; lowerBound: boolean } {
  return {
    tokens: mulDivCeilInt(view.totalTokens, horizonMs, windowMs).toString(),
    costUsd: view.cost.exactUsd === null ? null : projectUsdCeil6(view.cost.exactUsd, horizonMs, windowMs),
    unpricedTokens: mulDivCeilInt(view.unpricedTokens, horizonMs, windowMs).toString(),
    lowerBound: view.cost.lowerBound,
  }
}
function compareKeys(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  return a < b ? -1 : 1
}
function makeBucket(dimension: UsageForecastDimension, key: string | null, requests: readonly UsageForecastRequest[], ratesConfigured: boolean, windowMs: number, horizonMs: number, costNotice: string): UsageForecastBucket {
  const { view } = aggregateRequests(requests, ratesConfigured, costNotice)
  const projected = projectMeasure(view, horizonMs, windowMs)
  const projectedNumeric = Number(projected.tokens)
  const projectedValue = Number(projected.costUsd)
  return {
    dimension, key, observed: view,
    tokensPerHour: tokensPerHour(view.totalTokens, windowMs),
    costUsdPerHour: view.cost.exactUsd === null ? null : usdRatePerHour(view.cost.exactUsd, windowMs),
    projectedTokens: projected.tokens,
    projectedTokensValue: Number.isFinite(projectedNumeric) && projectedNumeric <= Number.MAX_SAFE_INTEGER ? projectedNumeric : null,
    projectedCost: { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', exactUsd: projected.costUsd, valueUsd: projected.costUsd !== null && Number.isFinite(projectedValue) ? projectedValue : null, complete: view.cost.complete, lowerBound: view.cost.lowerBound, unpricedTokens: projected.unpricedTokens },
  }
}

// ---- forecast ------------------------------------------------------------------------------
function isRecent(request: UsageForecastRequest, nowMs: number, windowMs: number): boolean { return request.atMs <= nowMs && request.atMs > nowMs - windowMs }
interface StateAssessment { state: BudgetState; exhaustedReasons: UsageBudgetReason[]; warningReasons: UsageBudgetReason[] }
function assess(tokens: bigint, cost: Dec | null, maxTokens: bigint | null, costCap: Dec | null, ratio: { num: bigint; den: bigint }): StateAssessment {
  const exhaustedReasons: UsageBudgetReason[] = []
  const warningReasons: UsageBudgetReason[] = []
  if (maxTokens !== null) {
    if (tokens >= maxTokens) exhaustedReasons.push('token')
    else if (tokens * ratio.den >= maxTokens * ratio.num) warningReasons.push('token')
  }
  if (costCap !== null && cost !== null) {
    const cmp = compareDec(cost, costCap)
    if (cmp >= 0) exhaustedReasons.push('cost')
    else {
      const [c, cap, scale] = align(cost, costCap)
      void scale
      if (c * ratio.den >= cap * ratio.num) warningReasons.push('cost')
    }
  }
  return { state: exhaustedReasons.length > 0 ? 'exhausted' : warningReasons.length > 0 ? 'warning' : 'ok', exhaustedReasons, warningReasons }
}
function activeDayRule(rules: readonly UsageForecastRule[], activeDay: string): UsageForecastRule | undefined {
  return rules.find((rule) => rule.scope === 'day' && rule.id === activeDay) ?? rules.find((rule) => rule.scope === 'day' && rule.id === 'default')
}
export function forecastUsage(snapshot: UsageForecastSnapshot, rawOptions: UsageForecastOptions = {}): UsageForecast {
  const options = normalizeUsageForecastOptions(rawOptions)
  const { windowMs, horizonMs } = options
  const nowMs = snapshot.nowMs
  const ratesConfigured = snapshot.ratesConfigured
  const costNotice = 'USD values are rate-card estimates calculated from explicit model rates and are never billed amounts.'
  const recent = snapshot.requests.filter((request) => isRecent(request, nowMs, windowMs))
  const totals = makeBucket('total', null, recent, ratesConfigured, windowMs, horizonMs, costNotice)
  const group = (dimension: 'member' | 'team' | 'project' | 'day'): UsageForecastBucket[] => {
    const buckets = new Map<string | null, UsageForecastRequest[]>()
    for (const request of recent) {
      const key = dimension === 'member' ? request.memberId : dimension === 'team' ? request.teamId : dimension === 'project' ? request.projectId : request.day
      const list = buckets.get(key)
      if (list === undefined) buckets.set(key, [request])
      else list.push(request)
    }
    return [...buckets.entries()].sort((a, b) => compareKeys(a[0], b[0])).map(([key, list]) => makeBucket(dimension, key, list, ratesConfigured, windowMs, horizonMs, costNotice))
  }
  const scopes: UsageForecastHeadroom[] = []
  for (const rule of snapshot.rules) {
    if (rule.scope === 'day') {
      const effective = activeDayRule(snapshot.rules, snapshot.activeDay)
      if (effective !== rule) continue
    }
    const scope = rule.scope
    const scopeId = scope === 'day' ? snapshot.activeDay : rule.id
    let effectiveHorizon = horizonMs
    if (rule.scope === 'day') {
      const dayStart = Date.parse(scopeId + 'T00:00:00.000Z')
      effectiveHorizon = Math.min(horizonMs, Math.max(1, dayStart + 86_400_000 - nowMs))
    }
    const currentRequests = rule.scope === 'team' ? snapshot.requests.filter((r) => r.teamId === scopeId) : rule.scope === 'project' ? snapshot.requests.filter((r) => r.projectId === scopeId) : snapshot.requests.filter((r) => r.day === scopeId)
    const recentForScope = recent.filter((r) => rule.scope === 'team' ? r.teamId === scopeId : rule.scope === 'project' ? r.projectId === scopeId : r.day === scopeId)
    const current = aggregateRequests(currentRequests, ratesConfigured, costNotice)
    const recentAggregate = aggregateRequests(recentForScope, ratesConfigured, costNotice)
    const additional = projectMeasure(recentAggregate.view, effectiveHorizon, windowMs)
    const currentTokens = BigInt(current.view.totalTokens)
    const currentCost = current.view.cost.exactUsd === null ? null : parseUsd(current.view.cost.exactUsd)
    const additionalTokens = BigInt(additional.tokens)
    const projectedTokens = currentTokens + additionalTokens
    const additionalCost = additional.costUsd === null ? null : parseUsd(additional.costUsd)
    const projectedCost = currentCost === null ? null : additionalCost === null ? currentCost : addDec(currentCost, additionalCost)
    const unpriced = BigInt(current.view.unpricedTokens) + BigInt(additional.unpricedTokens)
    const maxTokens = rule.maxTokens === null ? null : BigInt(rule.maxTokens)
    const costCap = rule.maxCostUsdExact === null ? null : parseUsd(rule.maxCostUsdExact)
    const ratio = ratioFraction(rule.warningRatio)
    const currentAssessment = assess(currentTokens, currentCost, maxTokens, costCap, ratio)
    const projectedAssessment = assess(projectedTokens, projectedCost, maxTokens, costCap, ratio)
    const projectedCostText = projectedCost === null ? null : formatUnits(projectedCost.units, projectedCost.scale)
    const lowerBound = ratesConfigured ? unpriced > 0n : projectedTokens > 0n
    scopes.push({
      scope, scopeId, ruleId: rule.id, active: true, horizonMs: effectiveHorizon,
      budget: { maxTokens: rule.maxTokens, maxCostUsd: rule.maxCostUsd, maxCostUsdExact: rule.maxCostUsdExact, warningRatio: rule.warningRatio },
      current: { tokens: current.view.totalTokens, costUsdExact: current.view.cost.exactUsd, unpricedTokens: current.view.unpricedTokens, estimatedRequestCount: current.view.estimatedRequestCount, lowerBound: current.view.cost.lowerBound },
      projectedAdditional: { tokens: additional.tokens, costUsdExact: additional.costUsd, unpricedTokens: additional.unpricedTokens, lowerBound: ratesConfigured ? BigInt(additional.unpricedTokens) > 0n : additionalTokens > 0n },
      projected: { tokens: projectedTokens.toString(), costUsdExact: projectedCostText, unpricedTokens: unpriced.toString(), lowerBound },
      currentState: currentAssessment.state, currentExhaustedReasons: currentAssessment.exhaustedReasons, currentWarningReasons: currentAssessment.warningReasons,
      projectedState: projectedAssessment.state, projectedExhaustedReasons: projectedAssessment.exhaustedReasons, projectedWarningReasons: projectedAssessment.warningReasons,
      remainingBudget: { tokens: maxTokens === null ? null : formatUnits(maxTokens > currentTokens ? maxTokens - currentTokens : 0n, 0), costUsdExact: rule.maxCostUsdExact === null ? null : subtractClamped(rule.maxCostUsdExact, current.view.cost.exactUsd) },
      projectedRemainingBudget: { tokens: maxTokens === null ? null : formatUnits(maxTokens > projectedTokens ? maxTokens - projectedTokens : 0n, 0), costUsdExact: rule.maxCostUsdExact === null ? null : subtractClamped(rule.maxCostUsdExact, projectedCostText) },
      costLowerBound: current.view.cost.lowerBound || (ratesConfigured ? BigInt(additional.unpricedTokens) > 0n : additionalTokens > 0n),
    })
  }
  return {
    schema: USAGE_FORECAST_SCHEMA, version: USAGE_FORECAST_VERSION, generatedAtMs: nowMs, activeDay: snapshot.activeDay, windowMs, horizonMs, basis: USAGE_FORECAST_NOTICE, costNotice, currency: 'USD',
    groups: { member: group('member'), team: group('team'), project: group('project'), day: group('day') }, totals, scopes,
  }
}
// ---- preflight decision --------------------------------------------------------------------
export interface UsagePreflightRequest {
  readonly teamId: string
  readonly projectId?: string | null
  readonly memberId?: string | null
  readonly model: string
  /** Caller's conservative estimate for the one request about to be sent. Decision-only: never recorded as actual or estimated usage. */
  readonly requestTokens?: TokenCounts
}
export interface NormalizedUsagePreflightRequest {
  readonly teamId: string
  readonly projectId: string | null
  readonly memberId: string | null
  readonly model: string
  readonly requestTokens: TokenCounts | null
  readonly requestedTotalTokens: number
}
function requestText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 160 || value.trim() !== value || /[\u0000-\u001f\u007f]/.test(value)) throw new UsageForecastError('invalid_request', field + ' must be non-empty trimmed text without control characters (at most 160)', field)
  return value
}
function optionalRequestText(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  return requestText(value, field)
}
export function normalizeUsagePreflightRequest(raw: unknown): NormalizedUsagePreflightRequest {
  if (!isPlainObject(raw)) throw new UsageForecastError('invalid_request', 'preflight request must be a plain object')
  const allowed = ['teamId', 'projectId', 'memberId', 'model', 'requestTokens']
  for (const key of Object.keys(raw)) if (!allowed.includes(key)) throw new UsageForecastError('invalid_request', 'unknown preflight request field "' + key + '"', key)
  const teamId = requestText(raw['teamId'], 'teamId')
  const projectId = optionalRequestText(raw['projectId'], 'projectId')
  const memberId = optionalRequestText(raw['memberId'], 'memberId')
  const model = requestText(raw['model'], 'model')
  let requestTokens: TokenCounts | null = null
  let requestedTotalTokens = 0
  if (raw['requestTokens'] !== undefined) {
    const tokens = raw['requestTokens']
    if (!isPlainObject(tokens)) throw new UsageForecastError('invalid_request', 'requestTokens must be a plain object', 'requestTokens')
    const counts: TokenCategoryCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    for (const key of Object.keys(tokens)) {
      if (!(CATEGORIES as readonly string[]).includes(key)) throw new UsageForecastError('invalid_request', 'unknown token category "' + key + '"', 'requestTokens.' + key)
      const value = tokens[key]
      if (value === undefined) continue
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new UsageForecastError('invalid_request', 'requestTokens.' + key + ' must be a non-negative safe integer', 'requestTokens.' + key)
      counts[key as keyof TokenCategoryCounts] = value
    }
    requestedTotalTokens = counts.input + counts.output + counts.cacheRead + counts.cacheWrite
    if (!Number.isSafeInteger(requestedTotalTokens)) throw new UsageForecastError('invalid_request', 'requestTokens total exceeds the safe integer range', 'requestTokens')
    requestTokens = counts
  }
  return { teamId, projectId, memberId, model, requestTokens, requestedTotalTokens }
}
export type UsagePreflightVerdict = 'allow' | 'warn' | 'block'
export type UsagePreflightReasonCode = 'budget_exhausted' | 'request_exceeds_token_cap' | 'request_exceeds_cost_cap' | 'unpriceable_cost' | 'budget_warning' | 'projected_budget_exhausted' | 'projected_budget_warning' | 'state_unavailable'
export interface UsagePreflightReason {
  readonly code: UsagePreflightReasonCode
  readonly scope: UsageScopeKind | null
  readonly scopeId: string | null
  readonly ruleId: string | null
  readonly message: string
}
export interface UsagePreflightRequestedView {
  readonly tokens: number
  readonly pricedTokens: number
  readonly unpricedTokens: number
  readonly costUsdExact: string | null
  /** null when the scope has no token cap; true when current usage plus the request estimate would exceed it. */
  readonly tokenCapExceeded: boolean | null
  /** null when the scope has no cost cap; true when the priced subtotal alone exceeds it. */
  readonly costCapExceeded: boolean | null
}
export interface UsagePreflightForecastView {
  readonly horizonMs: number
  readonly projectedTokens: string
  readonly projectedCostUsdExact: string | null
  readonly projectedUnpricedTokens: string
  readonly costLowerBound: boolean
  readonly projectedState: BudgetState
  readonly projectedExhaustedReasons: readonly UsageBudgetReason[]
  readonly projectedWarningReasons: readonly UsageBudgetReason[]
  readonly projectedRemainingBudget: { readonly tokens: string | null; readonly costUsdExact: string | null }
}
export interface UsagePreflightScopeView {
  readonly scope: UsageScopeKind
  readonly scopeId: string
  readonly ruleId: string
  readonly state: BudgetState
  readonly exhaustedReasons: readonly UsageBudgetReason[]
  readonly warningReasons: readonly UsageBudgetReason[]
  /** Cap minus current usage, clamped at zero; null for an unbounded measure. */
  readonly remainingBudget: { readonly tokens: string | null; readonly costUsdExact: string | null }
  readonly forecast: UsagePreflightForecastView
  readonly requested?: UsagePreflightRequestedView
}
export interface UsagePreflightDecision {
  readonly schema: typeof USAGE_PREFLIGHT_SCHEMA
  readonly version: typeof USAGE_PREFLIGHT_VERSION
  readonly verdict: UsagePreflightVerdict
  readonly allowed: boolean
  readonly code: UsagePreflightReasonCode | 'ok'
  readonly reasons: readonly UsagePreflightReason[]
  readonly evaluatedAtMs: number
  readonly activeDay: string
  readonly teamId: string
  readonly projectId: string | null
  readonly memberId: string | null
  readonly model: string
  readonly windowMs: number
  readonly horizonMs: number
  readonly basis: string
  readonly costNotice: string
  /** Smallest immediate headroom across applicable scopes. Cost figures are lower bounds when any scope has unpriced tokens. */
  readonly remainingBudget: { readonly tokens: string | null; readonly costUsdExact: string | null }
  readonly scopes: readonly UsagePreflightScopeView[]
}
function priceRequested(snapshot: UsageForecastSnapshot, request: NormalizedUsagePreflightRequest): { exactUsd: string | null; pricedTokens: number; unpricedTokens: number } {
  const tokens = request.requestTokens
  if (tokens === null || request.requestedTotalTokens === 0) return { exactUsd: '0', pricedTokens: 0, unpricedTokens: 0 }
  const rate = snapshot.rates.find((entry) => entry.model === request.model)
  if (rate === undefined) return { exactUsd: null, pricedTokens: 0, unpricedTokens: request.requestedTotalTokens }
  const rateText: Record<keyof TokenCategoryCounts, string | null> = { input: rate.inputUsdPerMillion, output: rate.outputUsdPerMillion, cacheRead: rate.cacheReadUsdPerMillion, cacheWrite: rate.cacheWriteUsdPerMillion }
  let cost: Dec = { units: 0n, scale: 0 }
  let pricedTokens = 0
  let unpricedTokens = 0
  for (const category of CATEGORIES) {
    const amount = tokens[category] ?? 0
    if (amount === 0) continue
    const text = rateText[category]
    if (text === null) { unpricedTokens += amount; continue }
    const perMillion = parseUsd(text)
    cost = addDec(cost, { units: BigInt(amount) * perMillion.units, scale: perMillion.scale + 6 })
    pricedTokens += amount
  }
  return { exactUsd: formatUnits(cost.units, cost.scale), pricedTokens, unpricedTokens }
}
export function decideUsagePreflight(snapshot: UsageForecastSnapshot, rawRequest: UsagePreflightRequest, rawOptions: UsageForecastOptions = {}): UsagePreflightDecision {
  const request = normalizeUsagePreflightRequest(rawRequest)
  const options = normalizeUsageForecastOptions(rawOptions)
  const forecast = forecastUsage(snapshot, options)
  const dayRule = activeDayRule(snapshot.rules, snapshot.activeDay)
  const relevant: UsageForecastHeadroom[] = []
  for (const scope of forecast.scopes) {
    if (scope.scope === 'team' && scope.scopeId === request.teamId) relevant.push(scope)
    else if (scope.scope === 'project' && request.projectId !== null && scope.scopeId === request.projectId) relevant.push(scope)
    else if (scope.scope === 'day' && dayRule !== undefined && scope.ruleId === dayRule.id) relevant.push(scope)
  }
  const priced = priceRequested(snapshot, request)
  const blocks: UsagePreflightReason[] = []
  const warnings: UsagePreflightReason[] = []
  const scopeViews: UsagePreflightScopeView[] = []
  let minTokens: bigint | null = null
  let minCost: Dec | null = null
  for (const scope of relevant) {
    const label = scope.scope + ':' + scope.scopeId + ' (' + scope.ruleId + ')'
    const maxTokens = scope.budget.maxTokens === null ? null : BigInt(scope.budget.maxTokens)
    const costCap = scope.budget.maxCostUsdExact === null ? null : parseUsd(scope.budget.maxCostUsdExact)
    let requestedView: UsagePreflightRequestedView | undefined
    if (request.requestTokens !== null) {
      const tokenCapExceeded = maxTokens === null ? null : BigInt(scope.current.tokens) + BigInt(request.requestedTotalTokens) > maxTokens
      let costCapExceeded: boolean | null = null
      if (costCap !== null) {
        const currentCost = scope.current.costUsdExact === null ? { units: 0n, scale: 0 } : parseUsd(scope.current.costUsdExact)
        const requestedCost = priced.exactUsd === null ? { units: 0n, scale: 0 } : parseUsd(priced.exactUsd)
        costCapExceeded = compareDec(addDec(currentCost, requestedCost), costCap) > 0
      }
      requestedView = { tokens: request.requestedTotalTokens, pricedTokens: priced.pricedTokens, unpricedTokens: priced.unpricedTokens, costUsdExact: priced.exactUsd, tokenCapExceeded, costCapExceeded }
      if (tokenCapExceeded === true) blocks.push({ code: 'request_exceeds_token_cap', scope: scope.scope, scopeId: scope.scopeId, ruleId: scope.ruleId, message: 'current usage plus the request token estimate would exceed the token cap for ' + label })
      if (costCap !== null && (scope.current.unpricedTokens > 0 || priced.unpricedTokens > 0)) blocks.push({ code: 'unpriceable_cost', scope: scope.scope, scopeId: scope.scopeId, ruleId: scope.ruleId, message: 'cannot prove the cost cap for ' + label + ': some current or requested tokens have no explicit rate' })
      if (costCapExceeded === true) blocks.push({ code: 'request_exceeds_cost_cap', scope: scope.scope, scopeId: scope.scopeId, ruleId: scope.ruleId, message: 'current priced usage plus the request estimate would exceed the cost cap for ' + label })
    } else if (costCap !== null && scope.current.unpricedTokens > 0) {
      blocks.push({ code: 'unpriceable_cost', scope: scope.scope, scopeId: scope.scopeId, ruleId: scope.ruleId, message: 'cannot prove the cost cap for ' + label + ': some current tokens have no explicit rate' })
    }
    for (const reason of scope.currentExhaustedReasons) blocks.push({ code: 'budget_exhausted', scope: scope.scope, scopeId: scope.scopeId, ruleId: scope.ruleId, message: 'current ' + reason + ' budget is exhausted for ' + label })
    if (scope.currentState === 'warning') warnings.push({ code: 'budget_warning', scope: scope.scope, scopeId: scope.scopeId, ruleId: scope.ruleId, message: 'current usage for ' + label + ' is in the warning range' })
    if (scope.currentState !== 'exhausted') {
      if (scope.projectedState === 'exhausted') warnings.push({ code: 'projected_budget_exhausted', scope: scope.scope, scopeId: scope.scopeId, ruleId: scope.ruleId, message: 'burn-rate forecast projects the ' + scope.projectedExhaustedReasons.join(', ') + ' cap for ' + label + ' to be exhausted within ' + String(scope.horizonMs) + ' ms' })
      else if (scope.projectedState === 'warning' && scope.currentState !== 'warning') warnings.push({ code: 'projected_budget_warning', scope: scope.scope, scopeId: scope.scopeId, ruleId: scope.ruleId, message: 'burn-rate forecast projects ' + label + ' into the warning range within ' + String(scope.horizonMs) + ' ms' })
    }
    if (scope.remainingBudget.tokens !== null) { const value = BigInt(scope.remainingBudget.tokens); if (minTokens === null || value < minTokens) minTokens = value }
    if (scope.remainingBudget.costUsdExact !== null) { const value = parseUsd(scope.remainingBudget.costUsdExact); if (minCost === null || compareDec(value, minCost) < 0) minCost = value }
    scopeViews.push({
      scope: scope.scope, scopeId: scope.scopeId, ruleId: scope.ruleId, state: scope.currentState, exhaustedReasons: scope.currentExhaustedReasons, warningReasons: scope.currentWarningReasons,
      remainingBudget: scope.remainingBudget,
      forecast: { horizonMs: scope.horizonMs, projectedTokens: scope.projected.tokens, projectedCostUsdExact: scope.projected.costUsdExact, projectedUnpricedTokens: scope.projected.unpricedTokens, costLowerBound: scope.costLowerBound, projectedState: scope.projectedState, projectedExhaustedReasons: scope.projectedExhaustedReasons, projectedWarningReasons: scope.projectedWarningReasons, projectedRemainingBudget: scope.projectedRemainingBudget },
      ...(requestedView === undefined ? {} : { requested: requestedView }),
    })
  }
  const reasons: UsagePreflightReason[] = [...blocks, ...warnings]
  const verdict: UsagePreflightVerdict = blocks.length > 0 ? 'block' : warnings.length > 0 ? 'warn' : 'allow'
  return {
    schema: USAGE_PREFLIGHT_SCHEMA, version: USAGE_PREFLIGHT_VERSION, verdict, allowed: verdict !== 'block', code: reasons.length === 0 ? 'ok' : reasons[0]!.code, reasons, evaluatedAtMs: snapshot.nowMs, activeDay: snapshot.activeDay,
    teamId: request.teamId, projectId: request.projectId, memberId: request.memberId, model: request.model, windowMs: options.windowMs, horizonMs: options.horizonMs, basis: USAGE_PREFLIGHT_NOTICE, costNotice: 'USD values are rate-card estimates calculated from explicit model rates and are never billed amounts.',
    remainingBudget: { tokens: minTokens === null ? null : minTokens.toString(), costUsdExact: minCost === null ? null : formatUnits(minCost.units, minCost.scale) }, scopes: scopeViews,
  }
}
/** Fail-closed decision used when durable state cannot be read, verified or locked. */
export function blockedUsagePreflight(request: UsagePreflightRequest, nowMs: number, options: UsageForecastOptions, detail: string): UsagePreflightDecision {
  const normalized = normalizeUsagePreflightRequest(request)
  const resolved = normalizeUsageForecastOptions(options)
  return {
    schema: USAGE_PREFLIGHT_SCHEMA, version: USAGE_PREFLIGHT_VERSION, verdict: 'block', allowed: false, code: 'state_unavailable', reasons: [{ code: 'state_unavailable', scope: null, scopeId: null, ruleId: null, message: 'usage ledger unavailable; refusing admission: ' + detail }],
    evaluatedAtMs: nowMs, activeDay: new Date(nowMs).toISOString().slice(0, 10), teamId: normalized.teamId, projectId: normalized.projectId, memberId: normalized.memberId, model: normalized.model, windowMs: resolved.windowMs, horizonMs: resolved.horizonMs, basis: USAGE_PREFLIGHT_NOTICE, costNotice: 'USD values are rate-card estimates calculated from explicit model rates and are never billed amounts.',
    remainingBudget: { tokens: null, costUsdExact: null }, scopes: [],
  }
}
