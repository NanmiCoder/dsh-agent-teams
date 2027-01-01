/**
 * Trusted usage adapters for AgentTeams v0.5.
 *
 * Converts authoritative host/provider accounting payloads into the ledger's
 * disjoint token categories. No I/O and no token estimation happens here:
 * absent or non-authoritative data yields no observation.
 *
 * Structural validation is not cryptographic attestation. Callers must pass
 * payloads delivered by the host session stream or provider transport, never
 * user text, model output or token estimates.
 */
import type { TokenCategoryCounts } from './resource-governor.ts'

export const USAGE_PROVENANCE_VERSION = 1 as const
export const USAGE_ACTUAL_AUTHORITIES = ['host', 'provider'] as const
export const USAGE_ACTUAL_EVENTS = ['assistant/message', 'openai.chat.completions', 'openai.responses', 'anthropic.messages'] as const
export type UsageActualAuthority = (typeof USAGE_ACTUAL_AUTHORITIES)[number]
export type UsageActualEvent = (typeof USAGE_ACTUAL_EVENTS)[number]

/** Non-secret lineage persisted with an actual. It is provenance metadata, not a signature. */
export interface UsageActualProvenance {
  readonly authority: UsageActualAuthority
  readonly event: UsageActualEvent
  readonly schemaVersion: typeof USAGE_PROVENANCE_VERSION
}

/** Opaque observation minted only by the adapters in this module. */
export interface NormalizedActualUsage {
  readonly tokens: TokenCategoryCounts
  readonly provenance: UsageActualProvenance
}

export type UsageAdapterErrorCode = 'invalid_event' | 'invalid_usage'
export class UsageAdapterError extends Error {
  readonly code: UsageAdapterErrorCode
  readonly field?: string
  constructor(code: UsageAdapterErrorCode, message: string, field?: string) {
    super(message)
    this.name = 'UsageAdapterError'
    this.code = code
    if (field !== undefined) this.field = field
  }
}

const MINTED = new WeakSet<object>()
const HOST_USAGE_KEYS = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
function reject(code: UsageAdapterErrorCode, message: string, field?: string): never {
  throw new UsageAdapterError(code, message, field)
}
function checkKeys(raw: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) reject('invalid_usage', path + ' has unknown field "' + key + '"', path + '.' + key)
  }
}
function count(raw: Record<string, unknown>, key: string, path: string, required: boolean): number {
  const value = raw[key]
  if (value === undefined) {
    if (required) reject('invalid_usage', path + '.' + key + ' is required', path + '.' + key)
    return 0
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    reject('invalid_usage', path + '.' + key + ' must be a non-negative safe integer', path + '.' + key)
  }
  return value
}
function checkSum(counts: readonly number[], path: string): void {
  let total = 0
  for (const value of counts) total += value
  if (!Number.isSafeInteger(total)) reject('invalid_usage', path + ' token total exceeds the safe integer range', path)
}
function mint(input: TokenCategoryCounts, provenance: UsageActualProvenance): NormalizedActualUsage {
  const tokens: TokenCategoryCounts = { input: input.input, output: input.output, cacheRead: input.cacheRead, cacheWrite: input.cacheWrite }
  checkSum([tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite], 'usage')
  const observation: NormalizedActualUsage = Object.freeze({ tokens: Object.freeze(tokens), provenance: Object.freeze(provenance) })
  MINTED.add(observation)
  return observation
}

/** True only for objects minted by this module instance. Hand-built or structurally cloned objects are rejected. */
export function isNormalizedActualUsage(value: unknown): value is NormalizedActualUsage {
  return typeof value === 'object' && value !== null && MINTED.has(value)
}

/** Validate provenance read back from durable ledger state. */
export function isUsageActualProvenance(value: unknown): value is UsageActualProvenance {
  if (!isPlainRecord(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== 3 || !keys.includes('authority') || !keys.includes('event') || !keys.includes('schemaVersion')) return false
  if (value['schemaVersion'] !== USAGE_PROVENANCE_VERSION) return false
  const authority = value['authority']
  const event = value['event']
  if (authority === 'host') return event === 'assistant/message'
  if (authority === 'provider') return event === 'openai.chat.completions' || event === 'openai.responses' || event === 'anthropic.messages'
  return false
}

/**
 * Normalize usage carried by a DeepSeek Harness 'assistant/message' session event.
 * The host contract (dsh-llm TokenUsage) defines inputTokens as uncached input only;
 * cacheReadTokens and cacheWriteTokens are disjoint, and reasoningTokens is a subset
 * of outputTokens (informational, never added again). Returns undefined when the host
 * reported no usage. A present but malformed usage object throws instead of falling
 * back to an estimate or silently zeroing reported counts.
 */
export function normalizeHostAssistantUsage(eventType: unknown, eventData: unknown): NormalizedActualUsage | undefined {
  if (typeof eventType !== 'string' || eventType.length === 0) reject('invalid_event', 'host event type must be a non-empty string', 'eventType')
  if (eventType !== 'assistant/message') return undefined
  if (!isPlainRecord(eventData)) reject('invalid_usage', 'host assistant/message event data must be a plain object', 'eventData')
  if (!Object.prototype.hasOwnProperty.call(eventData, 'usage') || eventData['usage'] === undefined) return undefined
  const raw = eventData['usage']
  if (!isPlainRecord(raw)) reject('invalid_usage', 'host usage must be a plain object', 'usage')
  checkKeys(raw, HOST_USAGE_KEYS, 'usage')
  const input = count(raw, 'inputTokens', 'usage', true)
  const output = count(raw, 'outputTokens', 'usage', true)
  const cacheRead = count(raw, 'cacheReadTokens', 'usage', false)
  const cacheWrite = count(raw, 'cacheWriteTokens', 'usage', false)
  if (raw['totalTokens'] !== undefined) {
    const total = count(raw, 'totalTokens', 'usage', true)
    const derived = input + output + cacheRead + cacheWrite
    if (!Number.isSafeInteger(derived) || total !== derived) reject('invalid_usage', 'host usage totalTokens must equal the sum of disjoint input, output, cacheRead and cacheWrite counts', 'usage.totalTokens')
  }
  if (raw['reasoningTokens'] !== undefined) {
    const reasoning = count(raw, 'reasoningTokens', 'usage', true)
    if (reasoning > output) reject('invalid_usage', 'host usage reasoningTokens cannot exceed outputTokens (reasoning is already part of output)', 'usage.reasoningTokens')
  }
  return mint({ input, output, cacheRead, cacheWrite }, { authority: 'host', event: 'assistant/message', schemaVersion: USAGE_PROVENANCE_VERSION })
}

interface ProviderNormalized { readonly tokens: TokenCategoryCounts; readonly event: UsageActualEvent }
function providerUsage(raw: unknown): ProviderNormalized {
  if (!isPlainRecord(raw)) reject('invalid_event', 'provider usage event must be a plain object', 'event')
  checkKeys(raw, ['provider', 'usage'], 'event')
  const provider = raw['provider']
  if (provider !== 'openai' && provider !== 'anthropic') reject('invalid_event', 'provider must be openai or anthropic', 'event.provider')
  const usage = raw['usage']
  if (!isPlainRecord(usage)) reject('invalid_usage', 'provider usage must be a plain object', 'event.usage')
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(usage, key) && usage[key] !== undefined
  if (provider === 'openai') {
    if (has('prompt_tokens') || has('completion_tokens')) {
      checkKeys(usage, ['prompt_tokens', 'completion_tokens', 'total_tokens', 'prompt_tokens_details', 'completion_tokens_details'], 'event.usage')
      const prompt = count(usage, 'prompt_tokens', 'event.usage', true)
      const completion = count(usage, 'completion_tokens', 'event.usage', true)
      let cached = 0
      if (has('prompt_tokens_details')) {
        const details = usage['prompt_tokens_details']
        if (!isPlainRecord(details)) reject('invalid_usage', 'prompt_tokens_details must be a plain object', 'event.usage.prompt_tokens_details')
        checkKeys(details, ['cached_tokens'], 'event.usage.prompt_tokens_details')
        cached = count(details, 'cached_tokens', 'event.usage.prompt_tokens_details', false)
        if (cached > prompt) reject('invalid_usage', 'cached_tokens cannot exceed prompt_tokens', 'event.usage.prompt_tokens_details.cached_tokens')
      }
      if (has('completion_tokens_details')) {
        const details = usage['completion_tokens_details']
        if (!isPlainRecord(details)) reject('invalid_usage', 'completion_tokens_details must be a plain object', 'event.usage.completion_tokens_details')
        checkKeys(details, ['reasoning_tokens'], 'event.usage.completion_tokens_details')
        const reasoning = count(details, 'reasoning_tokens', 'event.usage.completion_tokens_details', false)
        if (reasoning > completion) reject('invalid_usage', 'reasoning_tokens cannot exceed completion_tokens', 'event.usage.completion_tokens_details.reasoning_tokens')
      }
      const total = prompt + completion
      if (!Number.isSafeInteger(total)) reject('invalid_usage', 'provider usage total exceeds the safe integer range', 'event.usage')
      if (has('total_tokens') && count(usage, 'total_tokens', 'event.usage', true) !== total) reject('invalid_usage', 'total_tokens must equal prompt_tokens + completion_tokens', 'event.usage.total_tokens')
      // OpenAI prompt_tokens includes cache hits. Subtract them to obtain disjoint uncached input.
      return { tokens: { input: prompt - cached, output: completion, cacheRead: cached, cacheWrite: 0 }, event: 'openai.chat.completions' }
    }
    if (has('input_tokens') || has('output_tokens')) {
      checkKeys(usage, ['input_tokens', 'output_tokens', 'total_tokens', 'input_tokens_details', 'output_tokens_details'], 'event.usage')
      const inputTotal = count(usage, 'input_tokens', 'event.usage', true)
      const output = count(usage, 'output_tokens', 'event.usage', true)
      let cached = 0
      if (has('input_tokens_details')) {
        const details = usage['input_tokens_details']
        if (!isPlainRecord(details)) reject('invalid_usage', 'input_tokens_details must be a plain object', 'event.usage.input_tokens_details')
        checkKeys(details, ['cached_tokens'], 'event.usage.input_tokens_details')
        cached = count(details, 'cached_tokens', 'event.usage.input_tokens_details', false)
        if (cached > inputTotal) reject('invalid_usage', 'cached_tokens cannot exceed input_tokens', 'event.usage.input_tokens_details.cached_tokens')
      }
      if (has('output_tokens_details')) {
        const details = usage['output_tokens_details']
        if (!isPlainRecord(details)) reject('invalid_usage', 'output_tokens_details must be a plain object', 'event.usage.output_tokens_details')
        checkKeys(details, ['reasoning_tokens'], 'event.usage.output_tokens_details')
        const reasoning = count(details, 'reasoning_tokens', 'event.usage.output_tokens_details', false)
        if (reasoning > output) reject('invalid_usage', 'reasoning_tokens cannot exceed output_tokens', 'event.usage.output_tokens_details.reasoning_tokens')
      }
      const total = inputTotal + output
      if (!Number.isSafeInteger(total)) reject('invalid_usage', 'provider usage total exceeds the safe integer range', 'event.usage')
      if (has('total_tokens') && count(usage, 'total_tokens', 'event.usage', true) !== total) reject('invalid_usage', 'total_tokens must equal input_tokens + output_tokens', 'event.usage.total_tokens')
      // OpenAI Responses input_tokens includes cached input tokens.
      return { tokens: { input: inputTotal - cached, output, cacheRead: cached, cacheWrite: 0 }, event: 'openai.responses' }
    }
    reject('invalid_usage', 'OpenAI usage must contain prompt_tokens/completion_tokens or input_tokens/output_tokens', 'event.usage')
  }
  checkKeys(usage, ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'], 'event.usage')
  const input = count(usage, 'input_tokens', 'event.usage', true)
  const output = count(usage, 'output_tokens', 'event.usage', true)
  const cacheRead = count(usage, 'cache_read_input_tokens', 'event.usage', false)
  const cacheWrite = count(usage, 'cache_creation_input_tokens', 'event.usage', false)
  // Anthropic Messages reports uncached input and cache creation/read separately.
  return { tokens: { input, output, cacheRead, cacheWrite }, event: 'anthropic.messages' }
}

/**
 * Normalize raw provider accounting. The event is the narrow trusted projection
 * { provider: 'openai' | 'anthropic', usage: <raw response usage> }, never a tool result or caller estimate.
 * OpenAI prompt/input totals include cache hits; those are removed from input and recorded as cacheRead.
 * Anthropic cache fields are disjoint and mapped to cacheRead / cacheWrite. Reasoning stays part of output.
 */
export function normalizeProviderUsageEvent(event: unknown): NormalizedActualUsage {
  const normalized = providerUsage(event)
  return mint(normalized.tokens, { authority: 'provider', event: normalized.event, schemaVersion: USAGE_PROVENANCE_VERSION })
}
