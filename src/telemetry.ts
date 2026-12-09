/**
 * Optional native DeepSeek Harness telemetry reader for AgentTeams snapshots.
 *
 * Reads built-in DSH session projections (`tokenUsage`, `contextPressure`,
 * `sessionStats`, `llmRetry`) without waking cold sessions or requiring newer
 * Harness services to be mounted.
 * @module dsh-agent-teams/telemetry
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'

export interface SessionTokenUsageTelemetry {
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}

export interface SessionContextPressureTelemetry {
  readonly pressureTokens?: number
  readonly projectedTokens?: number
  readonly contextWindow?: number
}

export interface SessionStatsTelemetry {
  readonly turns: number
  readonly steps: number
  readonly llmMs: number
  readonly toolMs: number
  readonly ttftMs?: number
  readonly ttftSteps?: number
}

export interface SessionRetryTelemetry {
  readonly active: boolean
  readonly attempt?: number
  readonly maxRetries?: number
  readonly nextRetryAt?: number
  readonly reason?: string
}

export interface SessionTelemetry {
  readonly tokenUsage?: SessionTokenUsageTelemetry
  readonly contextPressure?: SessionContextPressureTelemetry
  readonly stats?: SessionStatsTelemetry
  readonly retry?: SessionRetryTelemetry
}

interface SessionProjectionsLike {
  snapshot?(session: Session, keys?: readonly string[]): { readonly values?: Readonly<Record<string, unknown>> } | undefined
  stateOf?(session: Session, key: string): unknown
  viewOf?(session: Session, key: string): unknown
}

interface SessionControllerLike {
  projections?(request: { readonly sessionId: SessionId }, signal?: AbortSignal): Promise<{
    readonly values?: Readonly<Record<string, unknown>>
  } | undefined>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function parseTokenUsage(raw: unknown): SessionTokenUsageTelemetry | undefined {
  const outer = asRecord(raw)
  if (outer === undefined) return undefined
  // DSH `tokenUsage` projection state wraps cumulative counts in `{ totals, last }`,
  // while projected views or cold endpoints may return the flat buckets directly.
  const rec = asRecord(outer['totals']) ?? outer
  const uncachedInputTokens = finiteNumber(rec['uncachedInputTokens']) ?? 0
  const outputTokens = finiteNumber(rec['outputTokens']) ?? 0
  const cacheReadTokens = finiteNumber(rec['cacheReadTokens']) ?? 0
  const cacheWriteTokens = finiteNumber(rec['cacheWriteTokens']) ?? 0
  if (uncachedInputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) {
    return undefined
  }
  return { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
}

function parseContextPressure(raw: unknown): SessionContextPressureTelemetry | undefined {
  const rec = asRecord(raw)
  if (rec === undefined) return undefined
  const pressureTokens = finiteNumber(rec['pressureTokens'])
  const projectedTokens = finiteNumber(rec['projectedTokens'])
  const contextWindow = finiteNumber(rec['contextWindow'])
  if (pressureTokens === undefined && projectedTokens === undefined && contextWindow === undefined) {
    return undefined
  }
  return {
    ...pressureTokens === undefined ? {} : { pressureTokens },
    ...projectedTokens === undefined ? {} : { projectedTokens },
    ...contextWindow === undefined ? {} : { contextWindow },
  }
}

function parseSessionStats(raw: unknown): SessionStatsTelemetry | undefined {
  const rec = asRecord(raw)
  if (rec === undefined) return undefined
  const turns = finiteNumber(rec['turns']) ?? 0
  const steps = finiteNumber(rec['steps']) ?? 0
  const llmMs = finiteNumber(rec['llmMs']) ?? 0
  const toolMs = finiteNumber(rec['toolMs']) ?? 0
  if (turns === 0 && steps === 0 && llmMs === 0 && toolMs === 0) return undefined
  const ttftMs = finiteNumber(rec['ttftMs'])
  const ttftSteps = finiteNumber(rec['ttftSteps'])
  return {
    turns,
    steps,
    llmMs,
    toolMs,
    ...ttftMs === undefined ? {} : { ttftMs },
    ...ttftSteps === undefined ? {} : { ttftSteps },
  }
}

function parseLlmRetry(raw: unknown): SessionRetryTelemetry | undefined {
  const rec = asRecord(raw)
  if (rec === undefined) return undefined
  // Real DSH `@deepseek-ai/dsh-llm-retry` stores active retries as a map
  // `Record<string, { retry: number; retryId: string }>` (empty `{}` when idle).
  let mapMaxAttempt: number | undefined
  let mapKey: string | undefined
  for (const [key, value] of Object.entries(rec)) {
    const entry = asRecord(value)
    if (entry === undefined) continue
    const retry = finiteNumber(entry['retry'])
    const retryId = typeof entry['retryId'] === 'string' ? entry['retryId'] : ''
    if (retry !== undefined && retry >= 0 && retryId !== '') {
      if (mapMaxAttempt === undefined || retry >= mapMaxAttempt) {
        mapMaxAttempt = retry
        mapKey = key
      }
    }
  }
  if (mapMaxAttempt !== undefined) {
    return {
      active: true,
      attempt: mapMaxAttempt,
      ...mapKey !== undefined && mapKey !== '' ? { reason: mapKey } : {},
    }
  }
  // Fallback for test fixtures / alternate shapes representing active retry as
  // `{ active: true, attempt, maxRetries, nextRetryAt, reason }`.
  const active = rec['active'] === true || rec['retrying'] === true
    || (typeof rec['nextRetryAt'] === 'number' && rec['nextRetryAt'] > Date.now())
  if (!active) return undefined
  const attempt = finiteNumber(rec['attempt'])
  const maxRetries = finiteNumber(rec['maxRetries']) ?? finiteNumber(rec['max'])
  const nextRetryAt = finiteNumber(rec['nextRetryAt']) ?? finiteNumber(rec['nextAt'])
  const reason = typeof rec['reason'] === 'string'
    ? rec['reason']
    : typeof rec['code'] === 'string'
      ? rec['code']
      : typeof rec['message'] === 'string'
        ? rec['message']
        : undefined
  return {
    active: true,
    ...attempt === undefined ? {} : { attempt },
    ...maxRetries === undefined ? {} : { maxRetries },
    ...nextRetryAt === undefined ? {} : { nextRetryAt },
    ...reason === undefined ? {} : { reason },
  }
}

function assembleFromMap(values: Readonly<Record<string, unknown>>): SessionTelemetry | undefined {
  const tokenUsage = parseTokenUsage(values['tokenUsage'])
  const contextPressure = parseContextPressure(values['contextPressure'])
  const stats = parseSessionStats(values['sessionStats'])
  const retry = parseLlmRetry(values['llmRetry'])
  if (tokenUsage === undefined && contextPressure === undefined && stats === undefined && retry === undefined) {
    return undefined
  }
  return {
    ...tokenUsage === undefined ? {} : { tokenUsage },
    ...contextPressure === undefined ? {} : { contextPressure },
    ...stats === undefined ? {} : { stats },
    ...retry === undefined ? {} : { retry },
  }
}

function readLiveProjections(projections: SessionProjectionsLike, session: Session): SessionTelemetry | undefined {
  // Real DSH `SessionProjectionRegistry` exposes `snapshot(session, keys)` for
  // wire views (including `contextPressure.projectedTokens` after compaction)
  // and `stateOf(session, key)` for internal projections without wire views
  // (such as `llmRetry`). Prefer `snapshot()` first, then `viewOf`/`stateOf`.
  let wireValues: Readonly<Record<string, unknown>> | undefined
  if (typeof projections.snapshot === 'function') {
    try {
      wireValues = projections.snapshot(session, ['tokenUsage', 'contextPressure', 'sessionStats'])?.values
    } catch {
      wireValues = undefined
    }
  }
  const readKey = (key: string): unknown => {
    if (wireValues !== undefined && wireValues[key] !== undefined) return wireValues[key]
    try {
      if (typeof projections.viewOf === 'function') {
        const view = projections.viewOf(session, key)
        if (view !== undefined) return view
      }
      if (typeof projections.stateOf === 'function') {
        return projections.stateOf(session, key)
      }
    } catch {
      return undefined
    }
    return undefined
  }
  const readRetry = (): unknown => {
    try {
      if (typeof projections.stateOf === 'function') {
        const state = projections.stateOf(session, 'llmRetry')
        if (state !== undefined) return state
      }
      if (typeof projections.viewOf === 'function') {
        return projections.viewOf(session, 'llmRetry')
      }
    } catch {
      return undefined
    }
    return undefined
  }
  return assembleFromMap({
    tokenUsage: readKey('tokenUsage'),
    contextPressure: readKey('contextPressure'),
    sessionStats: readKey('sessionStats'),
    llmRetry: readRetry(),
  })
}

/**
 * Read telemetry for one session id (live first, then optional cold projection
 * lookup). Never throws; returns `undefined` when unavailable.
 */
export async function readSessionTelemetry(
  ctx: Context,
  sessionId: string,
  options: { readonly allowCold?: boolean } = {},
): Promise<SessionTelemetry | undefined> {
  if (sessionId === '') return undefined
  const get = typeof (ctx as unknown as { get?: unknown }).get === 'function'
    ? (key: string) => ctx.get(key as never)
    : () => undefined
  const live = ctx.agents?.get(sessionId as SessionId)
  const projections = get('sessionProjections') as SessionProjectionsLike | undefined
  if (live !== undefined && projections !== undefined) {
    return readLiveProjections(projections, live.session)
  }
  if (options.allowCold !== true) return undefined
  const controller = get('sessionController') as SessionControllerLike | undefined
  if (typeof controller?.projections !== 'function') return undefined
  try {
    const response = await controller.projections({ sessionId: sessionId as SessionId })
    if (response?.values === undefined) return undefined
    return assembleFromMap(response.values)
  } catch {
    return undefined
  }
}
