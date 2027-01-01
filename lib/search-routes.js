import { globalSearch, GlobalSearchError, GLOBAL_SEARCH_LIMITS, GLOBAL_SEARCH_TYPES } from "./global-search.js";
export const SEARCH_ROUTE_PATH = '/plugins/dsh-agent-teams/search';
function writeJson(res, status, body, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
}
function authorize(res, peer) {
    if (peer?.signal?.aborted === true) {
        writeJson(res, 401, { error: 'unauthorized', code: 'unauthorized' });
        return false;
    }
    if (peer?.principal?.kind !== undefined && peer.principal.kind !== 'owner') {
        writeJson(res, 403, { error: 'forbidden', code: 'forbidden' });
        return false;
    }
    return true;
}
class SearchInputError extends Error {
    constructor(message) { super(message); this.name = 'SearchInputError'; }
}
function invalid(message) { throw new SearchInputError(message); }
function single(params, key) {
    const values = params.getAll(key);
    if (values.length === 0)
        return undefined;
    if (values.length !== 1)
        invalid('query parameter "' + key + '" must appear once');
    return values[0] ?? '';
}
function integerOf(raw, key, min, max) {
    if (raw === undefined)
        return undefined;
    if (!/^\d+$/.test(raw))
        invalid(key + ' must be a non-negative integer');
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max)
        invalid(key + ' must be an integer from ' + min + ' to ' + max);
    return value;
}
function parseTypes(raw) {
    if (raw === undefined)
        return undefined;
    const parts = raw.split(',').map(part => part.trim().toLowerCase()).filter(part => part !== '');
    if (parts.length === 0)
        invalid('types must list one or more of teams, tasks, messages, errors');
    const result = [];
    for (const part of parts) {
        const normalized = part === 'teams' ? 'team' : part === 'tasks' ? 'task' : part === 'messages' ? 'message' : part === 'errors' ? 'error' : part;
        if (!GLOBAL_SEARCH_TYPES.includes(normalized))
            invalid('types must list one or more of teams, tasks, messages, errors');
        if (!result.includes(normalized))
            result.push(normalized);
    }
    return result;
}
export function createSearchRoute(deps) {
    return async (req, res, peer) => {
        if (!authorize(res, peer))
            return;
        if (req.method !== 'GET') {
            writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'GET' });
            return;
        }
        try {
            const url = new URL(req.url ?? '/', 'http://x');
            const allowed = ['sessionId', 'q', 'types', 'teamId', 'limit', 'offset'];
            for (const key of new Set(url.searchParams.keys()))
                if (!allowed.includes(key))
                    invalid('unexpected query parameter "' + key + '"');
            const sessionId = (single(url.searchParams, 'sessionId') ?? '').trim();
            if (sessionId === '' || sessionId.length > 256 || /[\u0000-\u001f\u007f-\u009f]/.test(sessionId))
                invalid('sessionId is required');
            const q = single(url.searchParams, 'q') ?? '';
            const types = parseTypes(single(url.searchParams, 'types'));
            const rawTeamId = single(url.searchParams, 'teamId');
            const teamId = rawTeamId === undefined ? undefined : rawTeamId.trim().toLowerCase();
            const limit = integerOf(single(url.searchParams, 'limit'), 'limit', 1, GLOBAL_SEARCH_LIMITS.maxLimit);
            const offset = integerOf(single(url.searchParams, 'offset'), 'offset', 0, GLOBAL_SEARCH_LIMITS.maxOffset);
            const target = await deps.resolveWorkspace(sessionId);
            if (target === undefined) {
                writeJson(res, 404, { error: 'workspace not found for this session', code: 'workspace_not_found' });
                return;
            }
            const result = await globalSearch(target.stateRoot, q, {
                ...(types === undefined ? {} : { types }), ...(teamId === undefined ? {} : { teamId }),
                ...(limit === undefined ? {} : { limit }), ...(offset === undefined ? {} : { offset }),
            });
            writeJson(res, 200, { ...result, workspace: target.workspace });
        }
        catch (error) {
            if (error instanceof SearchInputError || error instanceof GlobalSearchError) {
                writeJson(res, 400, { error: error.message, code: 'invalid_request' });
                return;
            }
            const message = error instanceof Error ? error.message : String(error);
            deps.warn('agent-teams: global search route failed: ' + message);
            writeJson(res, 500, { error: 'search request failed', code: 'internal_error' });
        }
    };
}
export function createSearchRoutes(deps) {
    return [{ kind: 'exact', path: SEARCH_ROUTE_PATH, handler: createSearchRoute(deps) }];
}
export function registerSearchRoutes(host, deps) {
    const disposers = createSearchRoutes(deps).map(route => host.register(route));
    return () => { for (const dispose of disposers.splice(0))
        dispose(); };
}
