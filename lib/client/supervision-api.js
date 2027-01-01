import { DashboardApiError, requestDashboardJson } from "./dashboard-api.js";
export const SUPERVISION_BASE = '/plugins/dsh-agent-teams/supervision';
const TEAM_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
function requiredText(value, name) {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new DashboardApiError('invalid_request', 400, 'Supervision request requires ' + name);
    }
    return value;
}
export function supervisionUrl(pathname, query) {
    const suffix = pathname.startsWith('/') ? pathname : '/' + pathname;
    let url = SUPERVISION_BASE + suffix;
    if (query) {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(query))
            if (typeof value === 'string' && value !== '')
                params.set(key, value);
        const text = params.toString();
        if (text)
            url += '?' + text;
    }
    return url;
}
export function fetchSupervisionState(sessionId, teamId, options = {}) {
    try {
        requiredText(sessionId, 'sessionId');
        requiredText(teamId, 'teamId');
        if (!TEAM_ID_PATTERN.test(teamId))
            throw new DashboardApiError('invalid_request', 400, 'Invalid teamId');
    }
    catch (error) {
        return Promise.reject(error);
    }
    return requestDashboardJson(supervisionUrl('/state', { sessionId, teamId }), { signal: options.signal, fetchImpl: options.fetchImpl });
}
export function runSupervisionAction(sessionId, teamId, action, fields, options = {}) {
    try {
        requiredText(sessionId, 'sessionId');
        requiredText(teamId, 'teamId');
        if (!TEAM_ID_PATTERN.test(teamId))
            throw new DashboardApiError('invalid_request', 400, 'Invalid teamId');
        if (action !== 'message_member') {
            if (typeof fields.expectedRevision !== 'number' || !Number.isInteger(fields.expectedRevision) || fields.expectedRevision < 0) {
                throw new DashboardApiError('invalid_revision', 400, 'Supervision action ' + action + ' requires an integer expectedRevision');
            }
        }
        if (fields.requestId !== undefined && (typeof fields.requestId !== 'string' || fields.requestId.length > 128 || !REQUEST_ID_PATTERN.test(fields.requestId))) {
            throw new DashboardApiError('invalid_request', 400, 'Invalid supervision requestId');
        }
    }
    catch (error) {
        return Promise.reject(error);
    }
    return requestDashboardJson(supervisionUrl('/actions'), {
        method: 'POST',
        body: { ...fields, sessionId, teamId, action },
        signal: options.signal,
        fetchImpl: options.fetchImpl,
    });
}
