/**
 * Optional native DeepSeek Harness telemetry reader for AgentTeams snapshots.
 *
 * Reads built-in DSH session projections (`tokenUsage`, `contextPressure`,
 * `sessionStats`, `llmRetry`) without waking cold sessions or requiring newer
 * Harness services to be mounted.
 * @module dsh-agent-teams/telemetry
 */
function asRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value
        : undefined;
}
function finiteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function parseTokenUsage(raw) {
    const outer = asRecord(raw);
    if (outer === undefined)
        return undefined;
    // DSH `tokenUsage` projection state wraps cumulative counts in `{ totals, last }`,
    // while projected views or cold endpoints may return the flat buckets directly.
    const rec = asRecord(outer['totals']) ?? outer;
    const uncachedInputTokens = finiteNumber(rec['uncachedInputTokens']) ?? 0;
    const outputTokens = finiteNumber(rec['outputTokens']) ?? 0;
    const cacheReadTokens = finiteNumber(rec['cacheReadTokens']) ?? 0;
    const cacheWriteTokens = finiteNumber(rec['cacheWriteTokens']) ?? 0;
    if (uncachedInputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) {
        return undefined;
    }
    return { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}
function parseContextPressure(raw) {
    const rec = asRecord(raw);
    if (rec === undefined)
        return undefined;
    const pressureTokens = finiteNumber(rec['pressureTokens']);
    const projectedTokens = finiteNumber(rec['projectedTokens']);
    const contextWindow = finiteNumber(rec['contextWindow']);
    if (pressureTokens === undefined && projectedTokens === undefined && contextWindow === undefined) {
        return undefined;
    }
    return {
        ...pressureTokens === undefined ? {} : { pressureTokens },
        ...projectedTokens === undefined ? {} : { projectedTokens },
        ...contextWindow === undefined ? {} : { contextWindow },
    };
}
function parseSessionStats(raw) {
    const rec = asRecord(raw);
    if (rec === undefined)
        return undefined;
    const turns = finiteNumber(rec['turns']) ?? 0;
    const steps = finiteNumber(rec['steps']) ?? 0;
    const llmMs = finiteNumber(rec['llmMs']) ?? 0;
    const toolMs = finiteNumber(rec['toolMs']) ?? 0;
    if (turns === 0 && steps === 0 && llmMs === 0 && toolMs === 0)
        return undefined;
    const ttftMs = finiteNumber(rec['ttftMs']);
    const ttftSteps = finiteNumber(rec['ttftSteps']);
    return {
        turns,
        steps,
        llmMs,
        toolMs,
        ...ttftMs === undefined ? {} : { ttftMs },
        ...ttftSteps === undefined ? {} : { ttftSteps },
    };
}
function parseLlmRetry(raw) {
    const rec = asRecord(raw);
    if (rec === undefined)
        return undefined;
    // Real DSH `@deepseek-ai/dsh-llm-retry` stores active retries as a map
    // `Record<string, { retry: number; retryId: string }>` (empty `{}` when idle).
    let mapMaxAttempt;
    let mapKey;
    for (const [key, value] of Object.entries(rec)) {
        const entry = asRecord(value);
        if (entry === undefined)
            continue;
        const retry = finiteNumber(entry['retry']);
        const retryId = typeof entry['retryId'] === 'string' ? entry['retryId'] : '';
        if (retry !== undefined && retry >= 0 && retryId !== '') {
            if (mapMaxAttempt === undefined || retry >= mapMaxAttempt) {
                mapMaxAttempt = retry;
                mapKey = key;
            }
        }
    }
    if (mapMaxAttempt !== undefined) {
        return {
            active: true,
            attempt: mapMaxAttempt,
            ...mapKey !== undefined && mapKey !== '' ? { reason: mapKey } : {},
        };
    }
    // Fallback for test fixtures / alternate shapes representing active retry as
    // `{ active: true, attempt, maxRetries, nextRetryAt, reason }`.
    const active = rec['active'] === true || rec['retrying'] === true
        || (typeof rec['nextRetryAt'] === 'number' && rec['nextRetryAt'] > Date.now());
    if (!active)
        return undefined;
    const attempt = finiteNumber(rec['attempt']);
    const maxRetries = finiteNumber(rec['maxRetries']) ?? finiteNumber(rec['max']);
    const nextRetryAt = finiteNumber(rec['nextRetryAt']) ?? finiteNumber(rec['nextAt']);
    const reason = typeof rec['reason'] === 'string'
        ? rec['reason']
        : typeof rec['code'] === 'string'
            ? rec['code']
            : typeof rec['message'] === 'string'
                ? rec['message']
                : undefined;
    return {
        active: true,
        ...attempt === undefined ? {} : { attempt },
        ...maxRetries === undefined ? {} : { maxRetries },
        ...nextRetryAt === undefined ? {} : { nextRetryAt },
        ...reason === undefined ? {} : { reason },
    };
}
function assembleFromMap(values) {
    const tokenUsage = parseTokenUsage(values['tokenUsage']);
    const contextPressure = parseContextPressure(values['contextPressure']);
    const stats = parseSessionStats(values['sessionStats']);
    const retry = parseLlmRetry(values['llmRetry']);
    if (tokenUsage === undefined && contextPressure === undefined && stats === undefined && retry === undefined) {
        return undefined;
    }
    return {
        ...tokenUsage === undefined ? {} : { tokenUsage },
        ...contextPressure === undefined ? {} : { contextPressure },
        ...stats === undefined ? {} : { stats },
        ...retry === undefined ? {} : { retry },
    };
}
function readLiveProjections(projections, session) {
    // Real DSH `SessionProjectionRegistry` exposes `snapshot(session, keys)` for
    // wire views (including `contextPressure.projectedTokens` after compaction)
    // and `stateOf(session, key)` for internal projections without wire views
    // (such as `llmRetry`). Prefer `snapshot()` first, then `viewOf`/`stateOf`.
    let wireValues;
    if (typeof projections.snapshot === 'function') {
        try {
            wireValues = projections.snapshot(session, ['tokenUsage', 'contextPressure', 'sessionStats'])?.values;
        }
        catch {
            wireValues = undefined;
        }
    }
    const readKey = (key) => {
        if (wireValues !== undefined && wireValues[key] !== undefined)
            return wireValues[key];
        try {
            if (typeof projections.viewOf === 'function') {
                const view = projections.viewOf(session, key);
                if (view !== undefined)
                    return view;
            }
            if (typeof projections.stateOf === 'function') {
                return projections.stateOf(session, key);
            }
        }
        catch {
            return undefined;
        }
        return undefined;
    };
    const readRetry = () => {
        try {
            if (typeof projections.stateOf === 'function') {
                const state = projections.stateOf(session, 'llmRetry');
                if (state !== undefined)
                    return state;
            }
            if (typeof projections.viewOf === 'function') {
                return projections.viewOf(session, 'llmRetry');
            }
        }
        catch {
            return undefined;
        }
        return undefined;
    };
    return assembleFromMap({
        tokenUsage: readKey('tokenUsage'),
        contextPressure: readKey('contextPressure'),
        sessionStats: readKey('sessionStats'),
        llmRetry: readRetry(),
    });
}
/**
 * Read telemetry for one session id (live first, then optional cold projection
 * lookup). Never throws; returns `undefined` when unavailable.
 */
export async function readSessionTelemetry(ctx, sessionId, options = {}) {
    if (sessionId === '')
        return undefined;
    const get = typeof ctx.get === 'function'
        ? (key) => ctx.get(key)
        : () => undefined;
    const live = ctx.agents?.get(sessionId);
    const projections = get('sessionProjections');
    if (live !== undefined && projections !== undefined) {
        return readLiveProjections(projections, live.session);
    }
    if (options.allowCold !== true)
        return undefined;
    const controller = get('sessionController');
    if (typeof controller?.projections !== 'function')
        return undefined;
    try {
        const response = await controller.projections({ sessionId: sessionId });
        if (response?.values === undefined)
            return undefined;
        return assembleFromMap(response.values);
    }
    catch {
        return undefined;
    }
}
