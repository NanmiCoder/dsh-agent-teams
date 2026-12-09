/**
 * Optional native DeepSeek Harness telemetry reader for AgentTeams snapshots.
 *
 * Reads built-in DSH session projections (`tokenUsage`, `contextPressure`,
 * `sessionStats`, `llmRetry`) without waking cold sessions or requiring newer
 * Harness services to be mounted.
 * @module dsh-agent-teams/telemetry
 */
import type { Context } from '@deepseek-ai/cordis';
export interface SessionTokenUsageTelemetry {
    readonly uncachedInputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
}
export interface SessionContextPressureTelemetry {
    readonly pressureTokens?: number;
    readonly projectedTokens?: number;
    readonly contextWindow?: number;
}
export interface SessionStatsTelemetry {
    readonly turns: number;
    readonly steps: number;
    readonly llmMs: number;
    readonly toolMs: number;
    readonly ttftMs?: number;
    readonly ttftSteps?: number;
}
export interface SessionRetryTelemetry {
    readonly active: boolean;
    readonly attempt?: number;
    readonly maxRetries?: number;
    readonly nextRetryAt?: number;
    readonly reason?: string;
}
export interface SessionTelemetry {
    readonly tokenUsage?: SessionTokenUsageTelemetry;
    readonly contextPressure?: SessionContextPressureTelemetry;
    readonly stats?: SessionStatsTelemetry;
    readonly retry?: SessionRetryTelemetry;
}
/**
 * Read telemetry for one session id (live first, then optional cold projection
 * lookup). Never throws; returns `undefined` when unavailable.
 */
export declare function readSessionTelemetry(ctx: Context, sessionId: string, options?: {
    readonly allowCold?: boolean;
}): Promise<SessionTelemetry | undefined>;
