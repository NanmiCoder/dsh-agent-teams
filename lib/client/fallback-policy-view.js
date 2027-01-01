/**
 * Typed API and pure draft logic for a member's ordered fallback policy.
 *
 * The fallback endpoint is authoritative: the team activity snapshot only
 * carries display routes, not the configured chain. Requests never add an
 * actor, idempotency key or unknown field, and edits always bind the opaque
 * revision fetched for this member. No function here selects a model or claims
 * that a provider route works in the host.
 */
import { ControlCenterRequestError, requestJson } from "./control-center-view.js";
export const FALLBACK_POLICY_PATH = '/plugins/dsh-agent-teams/control-center/fallback';
export const FALLBACK_POLICY_MAX_ROUTES = 8;
function isRecord(value) { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function invalid(field) { throw new ControlCenterRequestError('invalid_response', { details: { field } }); }
function text(value, field) { return typeof value === 'string' ? value : invalid(field); }
function route(value, field) {
    const item = isRecord(value) ? value : invalid(field);
    return { provider: text(item['provider'], field + '.provider'), model: text(item['model'], field + '.model') };
}
/** Validate one member policy view, including revision and effective-route truthfulness. */
export function parseMemberFallbackPolicy(value, label = 'member') {
    const item = isRecord(value) ? value : invalid(label);
    const effective = isRecord(item['effective']) ? item['effective'] : invalid(label + '.effective');
    const source = effective['routeSource'];
    if (source !== 'primary' && source !== 'fallback' && source !== 'manual')
        invalid(label + '.effective.routeSource');
    if (typeof effective['fallbackActive'] !== 'boolean')
        invalid(label + '.effective.fallbackActive');
    if (typeof item['editable'] !== 'boolean')
        invalid(label + '.editable');
    if (typeof item['status'] !== 'string')
        invalid(label + '.status');
    if (!Array.isArray(item['fallbackChain']))
        invalid(label + '.fallbackChain');
    if (item['fallbackChain'].length > FALLBACK_POLICY_MAX_ROUTES)
        invalid(label + '.fallbackChain');
    const memberId = text(item['memberId'], label + '.memberId');
    const revision = text(item['revision'], label + '.revision');
    if (memberId === '' || revision === '')
        invalid(label + '.identity');
    const reason = item['reason'];
    if (reason !== undefined && typeof reason !== 'string')
        invalid(label + '.reason');
    return {
        memberId,
        name: text(item['name'], label + '.name'),
        status: item['status'],
        primary: route(item['primary'], label + '.primary'),
        effective: {
            provider: text(effective['provider'], label + '.effective.provider'),
            model: text(effective['model'], label + '.effective.model'),
            routeSource: source,
            fallbackActive: effective['fallbackActive'],
        },
        fallbackChain: item['fallbackChain'].map((entry, index) => route(entry, label + '.fallbackChain[' + index + ']')),
        editable: item['editable'],
        ...(reason === undefined ? {} : { reason }),
        revision,
    };
}
/** Validate GET /fallback for the requested team; never silently switch team scope. */
export function parseFallbackPolicySnapshot(value, expectedTeamId) {
    const raw = isRecord(value) ? value : invalid('fallback');
    if (raw['ok'] !== undefined && raw['ok'] !== true)
        throw new ControlCenterRequestError('invalid_response', { details: { field: 'ok' } });
    const teamId = text(raw['teamId'], 'fallback.teamId');
    if (teamId !== expectedTeamId)
        invalid('fallback.teamId');
    if (!Array.isArray(raw['members']))
        invalid('fallback.members');
    return { teamId, members: raw['members'].map((entry, index) => parseMemberFallbackPolicy(entry, 'fallback.members[' + index + ']')) };
}
/** GET the fresh owner-scoped policy list. No caching; abortable by the caller. */
export async function fetchFallbackPolicy(scope, fetchImpl = fetch, signal) {
    const query = new URLSearchParams({ sessionId: scope.sessionId, teamId: scope.teamId }).toString();
    const raw = await requestJson(fetchImpl, FALLBACK_POLICY_PATH + '?' + query, {
        method: 'GET', cache: 'no-store', headers: { accept: 'application/json' }, ...(signal ? { signal } : {}),
    });
    return parseFallbackPolicySnapshot(raw, scope.teamId);
}
/** POST one revision-bound replacement. The response is the updated view, unwrapped. */
export async function updateFallbackPolicy(scope, input, fetchImpl = fetch) {
    const chain = input.fallbackChain.map((entry) => ({ provider: entry.provider, model: entry.model }));
    const raw = await requestJson(fetchImpl, FALLBACK_POLICY_PATH, {
        method: 'POST', cache: 'no-store', headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: scope.sessionId, teamId: scope.teamId, memberId: input.memberId, revision: input.revision, fallbackChain: chain }),
    });
    const parsed = parseMemberFallbackPolicy(raw, 'fallback.updatedMember');
    if (parsed.memberId !== input.memberId)
        invalid('fallback.updatedMember.memberId');
    return parsed;
}
/** Structural checks mirror the backend's obvious input rules; host validation remains authoritative. */
export function validateFallbackDraft(rows, primary) {
    if (rows.length > FALLBACK_POLICY_MAX_ROUTES)
        return { kind: 'too_many', row: null };
    const seen = new Map();
    const primaryProvider = primary?.provider.trim() ?? '';
    const primaryModel = primary?.model.trim() ?? '';
    for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        if (row === undefined)
            continue;
        const provider = row.provider.trim();
        const model = row.model.trim();
        if (provider === '' || model === '')
            return { kind: 'incomplete', row: index };
        if (primaryProvider !== '' && primaryModel !== '' && provider === primaryProvider && model === primaryModel)
            return { kind: 'duplicate_primary', row: index };
        const key = provider + '\u0000' + model;
        const other = seen.get(key);
        if (other !== undefined)
            return { kind: 'duplicate', row: index, otherRow: other };
        seen.set(key, index);
    }
    return null;
}
/** Trimmed wire routes in priority order; an empty draft intentionally becomes []. */
export function fallbackChainFromDraft(rows) {
    return rows.map((row) => ({ provider: row.provider.trim(), model: row.model.trim() }));
}
/** Compare normalized route values, ignoring draft row ids and surrounding whitespace. */
export function isFallbackDraftDirty(rows, baseline) {
    return JSON.stringify(fallbackChainFromDraft(rows)) !== JSON.stringify(baseline.map((entry) => ({ provider: entry.provider.trim(), model: entry.model.trim() })));
}
/** Collapse transport and API failures to a finite localized message key suffix. */
export function fallbackErrorKind(error) {
    if (!(error instanceof ControlCenterRequestError))
        return 'failed';
    switch (error.code) {
        case 'revision_conflict':
        case 'idempotency_conflict': return 'conflict';
        case 'member_not_editable':
        case 'not_editable': return 'not_editable';
        case 'member_removed': return 'removed';
        case 'invalid_fallback_chain': return 'invalid_chain';
        case 'invalid_fallback_route': return 'invalid_route';
        case 'fallback_validation_unavailable':
        case 'unavailable':
        case 'target_unavailable': return 'unavailable';
        case 'team_not_found':
        case 'not_found': return 'team_not_found';
        case 'unauthorized': return 'unauthorized';
        case 'forbidden':
        case 'not_team_owner': return 'forbidden';
        case 'rate_limited': return 'rate_limited';
        case 'network_error': return 'network';
        case 'aborted': return 'aborted';
        case 'invalid_response': return 'invalid_response';
        case 'invalid_request': return 'invalid_request';
        case 'internal_error':
        case 'request_failed':
            if (error.status === 401)
                return 'unauthorized';
            if (error.status === 403)
                return 'forbidden';
            if (error.status === 503)
                return 'unavailable';
            if (error.status !== null && error.status >= 500)
                return 'server_error';
            return 'failed';
        default: return 'failed';
    }
}
/** The backend returns a string CAS token here (unlike runtime revision envelopes). */
export function fallbackConflictRevision(error) {
    if (!(error instanceof ControlCenterRequestError))
        return null;
    const raw = error.details['currentRevision'];
    if (typeof raw !== 'string')
        return null;
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.length > 160)
        return null;
    return trimmed.replace(/[\u0000-\u001f\u007f]/g, '');
}
/** Server-supplied non-editable reason, bounded before localized redaction in the UI. */
export function fallbackReason(error) {
    if (!(error instanceof ControlCenterRequestError))
        return null;
    const raw = error.details['reason'];
    if (typeof raw !== 'string' || raw.trim() === '')
        return null;
    return raw.trim().slice(0, 240);
}
/** Raw wire code for diagnostic display; never derived from free-form error prose. */
export function fallbackErrorCode(error) {
    return error instanceof ControlCenterRequestError && /^[a-z][a-z0-9_]{0,63}$/.test(error.code) ? error.code : 'request_failed';
}
