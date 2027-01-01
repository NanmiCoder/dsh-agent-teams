/**
 * Typed client for AgentTeams v0.5 host routes (search, lifecycle, reports, handoff, replay).
 * All routes are same-origin, authenticated by the host cookie, and answer JSON.
 * Pure module: no React/DOM imports so it is exercised directly by Node tests.
 */
export const DASHBOARD_API_BASE = '/plugins/dsh-agent-teams';
export class DashboardApiError extends Error {
    code;
    status;
    details;
    constructor(code, status, message, details) {
        super(message);
        this.name = 'DashboardApiError';
        this.code = code;
        this.status = status;
        this.details = details;
    }
}
/** Convert any thrown value into the stable code consumed by localized UI error mapping. */
export function dashboardErrorCode(error) {
    if (error instanceof DashboardApiError)
        return error.code;
    if (typeof error === 'object' && error !== null && typeof error.code === 'string') {
        return error.code;
    }
    return 'unknown';
}
export function buildDashboardUrl(path, query = {}) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null)
            continue;
        const text = String(value);
        if (text === '')
            continue;
        params.set(key, text);
    }
    const qs = params.toString();
    const normalized = path.startsWith('/') ? path : '/' + path;
    return qs === '' ? normalized : normalized + '?' + qs;
}
function fallbackCode(status) {
    if (status === 401)
        return 'unauthorized';
    if (status === 403)
        return 'forbidden';
    if (status === 404)
        return 'team_not_found';
    if (status === 408)
        return 'network_error';
    if (status === 409)
        return 'conflict';
    if (status === 410)
        return 'preview_expired';
    if (status === 413)
        return 'too_large';
    if (status === 422)
        return 'invalid_request';
    if (status === 423)
        return 'in_use_or_locked';
    if (status === 428)
        return 'preview_required';
    if (status === 429)
        return 'rate_limited';
    if (status === 503)
        return 'unavailable';
    if (status >= 500)
        return 'internal_error';
    return 'unknown';
}
export async function requestDashboardJson(path, options = {}) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function')
        throw new DashboardApiError('network_error', 0, 'fetch is unavailable');
    let response;
    try {
        const init = { method: options.method ?? 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } };
        if (options.signal !== undefined)
            init.signal = options.signal;
        if (options.body !== undefined) {
            init.body = JSON.stringify(options.body);
            init.headers = { accept: 'application/json', 'content-type': 'application/json' };
        }
        response = await fetchImpl(path, init);
    }
    catch (error) {
        if (typeof error === 'object' && error !== null && error.name === 'AbortError')
            throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new DashboardApiError('network_error', 0, message);
    }
    let text = '';
    try {
        text = await response.text();
    }
    catch {
        text = '';
    }
    let payload = undefined;
    if (text !== '') {
        try {
            payload = JSON.parse(text);
        }
        catch {
            if (response.ok)
                throw new DashboardApiError('unknown', response.status, 'invalid JSON response');
        }
    }
    const record = (typeof payload === 'object' && payload !== null ? payload : {});
    if (!response.ok || record.ok === false) {
        const code = typeof record.code === 'string' && record.code !== '' ? record.code : fallbackCode(response.status);
        const message = typeof record.error === 'string' ? record.error : (typeof record.message === 'string' ? record.message : 'Request failed');
        throw new DashboardApiError(code, response.status, message, payload);
    }
    if (payload === undefined)
        throw new DashboardApiError('unknown', response.status, 'empty response');
    return payload;
}
export function searchUrl(sessionId, q, options = {}) {
    return buildDashboardUrl(DASHBOARD_API_BASE + '/search', {
        sessionId, q,
        types: options.types !== undefined && options.types.length > 0 ? options.types.join(',') : undefined,
        teamId: options.teamId, limit: options.limit, offset: options.offset,
    });
}
export function searchTeams(sessionId, q, options = {}) {
    const { signal, fetchImpl, ...query } = options;
    return requestDashboardJson(searchUrl(sessionId, q, query), { signal, fetchImpl });
}
export function fetchLifecycleTeam(sessionId, teamId, opts = {}) {
    return requestDashboardJson(buildDashboardUrl(DASHBOARD_API_BASE + '/lifecycle/team', { sessionId, teamId }), opts);
}
export function fetchStorage(sessionId, opts = {}) {
    return requestDashboardJson(buildDashboardUrl(DASHBOARD_API_BASE + '/lifecycle/storage', { sessionId }), opts);
}
export function fetchRetention(sessionId, options = {}) {
    const { teamId, signal, fetchImpl } = options;
    return requestDashboardJson(buildDashboardUrl(DASHBOARD_API_BASE + '/lifecycle/retention', { sessionId, teamId }), { signal, fetchImpl });
}
/** Team-scoped lifecycle actions must always name their target team. */
export const TEAM_SCOPED_LIFECYCLE_ACTIONS = new Set([
    'rename', 'pin', 'unpin', 'archive', 'trash', 'restore', 'purge_preview', 'purge_confirm',
]);
export function runLifecycleAction(sessionId, action, fields = {}, opts = {}) {
    // Fail closed in the client: a team mutation without a target team used to
    // reach the host as team_not_found. Keep the invariant next to the request.
    if (TEAM_SCOPED_LIFECYCLE_ACTIONS.has(action) && (typeof fields.teamId !== 'string' || fields.teamId.trim() === '')) {
        return Promise.reject(new DashboardApiError('invalid_request', 400, 'Lifecycle action ' + action + ' requires a non-empty teamId'));
    }
    return requestDashboardJson(DASHBOARD_API_BASE + '/lifecycle/actions', {
        ...opts, method: 'POST', body: { ...fields, sessionId, action },
    });
}
export function reportUrl(sessionId, teamId, format = 'json') {
    return buildDashboardUrl(DASHBOARD_API_BASE + '/reports/report', { sessionId, teamId, format });
}
export function fetchReport(sessionId, teamId, opts = {}) {
    return requestDashboardJson(reportUrl(sessionId, teamId, 'json'), opts);
}
export function fetchHandoff(sessionId, teamId, opts = {}) {
    return requestDashboardJson(buildDashboardUrl(DASHBOARD_API_BASE + '/shared/handoff', { sessionId, teamId }), opts);
}
export function replayUrl(sessionId, teamId, options = {}) {
    return buildDashboardUrl(DASHBOARD_API_BASE + '/shared/replay', {
        sessionId, teamId,
        kinds: options.kinds !== undefined && options.kinds.length > 0 ? options.kinds.join(',') : undefined,
        q: options.q, limit: options.limit, offset: options.offset, taskId: options.taskId, member: options.member, from: options.from, to: options.to,
    });
}
export function fetchReplay(sessionId, teamId, options = {}) {
    const { signal, fetchImpl, ...query } = options;
    return requestDashboardJson(replayUrl(sessionId, teamId, query), { signal, fetchImpl });
}
/** Reads a lifecycle action error code from a refusal payload when present. */
export function purgeRefusalCode(preview) {
    const code = preview.refusal?.code;
    return typeof code === 'string' && code !== '' ? code : undefined;
}
