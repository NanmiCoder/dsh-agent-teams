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
import type { TokenCategoryCounts } from './resource-governor.ts';
export declare const USAGE_PROVENANCE_VERSION: 1;
export declare const USAGE_ACTUAL_AUTHORITIES: readonly ["host", "provider"];
export declare const USAGE_ACTUAL_EVENTS: readonly ["assistant/message", "openai.chat.completions", "openai.responses", "anthropic.messages"];
export type UsageActualAuthority = (typeof USAGE_ACTUAL_AUTHORITIES)[number];
export type UsageActualEvent = (typeof USAGE_ACTUAL_EVENTS)[number];
/** Non-secret lineage persisted with an actual. It is provenance metadata, not a signature. */
export interface UsageActualProvenance {
    readonly authority: UsageActualAuthority;
    readonly event: UsageActualEvent;
    readonly schemaVersion: typeof USAGE_PROVENANCE_VERSION;
}
/** Opaque observation minted only by the adapters in this module. */
export interface NormalizedActualUsage {
    readonly tokens: TokenCategoryCounts;
    readonly provenance: UsageActualProvenance;
}
export type UsageAdapterErrorCode = 'invalid_event' | 'invalid_usage';
export declare class UsageAdapterError extends Error {
    readonly code: UsageAdapterErrorCode;
    readonly field?: string;
    constructor(code: UsageAdapterErrorCode, message: string, field?: string);
}
/** True only for objects minted by this module instance. Hand-built or structurally cloned objects are rejected. */
export declare function isNormalizedActualUsage(value: unknown): value is NormalizedActualUsage;
/** Validate provenance read back from durable ledger state. */
export declare function isUsageActualProvenance(value: unknown): value is UsageActualProvenance;
/**
 * Normalize usage carried by a DeepSeek Harness 'assistant/message' session event.
 * The host contract (dsh-llm TokenUsage) defines inputTokens as uncached input only;
 * cacheReadTokens and cacheWriteTokens are disjoint, and reasoningTokens is a subset
 * of outputTokens (informational, never added again). Returns undefined when the host
 * reported no usage. A present but malformed usage object throws instead of falling
 * back to an estimate or silently zeroing reported counts.
 */
export declare function normalizeHostAssistantUsage(eventType: unknown, eventData: unknown): NormalizedActualUsage | undefined;
/**
 * Normalize raw provider accounting. The event is the narrow trusted projection
 * { provider: 'openai' | 'anthropic', usage: <raw response usage> }, never a tool result or caller estimate.
 * OpenAI prompt/input totals include cache hits; those are removed from input and recorded as cacheRead.
 * Anthropic cache fields are disjoint and mapped to cacheRead / cacheWrite. Reasoning stays part of output.
 */
export declare function normalizeProviderUsageEvent(event: unknown): NormalizedActualUsage;
