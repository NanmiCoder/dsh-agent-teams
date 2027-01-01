import { ControlCenterError } from "./control-center.js";
import { FallbackPolicyError } from "./fallback-policy.js";
import { readJsonRequest, RequestBodyError } from "./web-routes.js";
export const CONTROL_CENTER_ROUTE_PATH = '/plugins/dsh-agent-teams/control-center';
export const CONTROL_CENTER_ROUTE_PATHS = {
    snapshot: CONTROL_CENTER_ROUTE_PATH,
    threads: CONTROL_CENTER_ROUTE_PATH + '/threads',
    reply: CONTROL_CENTER_ROUTE_PATH + '/threads/reply',
    read: CONTROL_CENTER_ROUTE_PATH + '/threads/read',
    instructions: CONTROL_CENTER_ROUTE_PATH + '/instructions',
    notifications: CONTROL_CENTER_ROUTE_PATH + '/notifications',
    notificationsRead: CONTROL_CENTER_ROUTE_PATH + '/notifications/read',
    fallback: CONTROL_CENTER_ROUTE_PATH + '/fallback',
};
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
function writeJson(res, status, body) { res.writeHead(status, { ...JSON_HEADERS }); res.end(JSON.stringify(body)); }
function writeError(res, status, code, error, details) {
    writeJson(res, status, { error, code, ...(details === undefined ? {} : { details }) });
}
function methodNotAllowed(res, allow) { res.writeHead(405, { allow, 'cache-control': 'no-store' }); res.end(); }
export function createControlCenterRoutes(deps) {
    const readTarget = async (req, res, method) => {
        if (req.method !== method) {
            methodNotAllowed(res, method);
            return undefined;
        }
        let payload = {};
        let sessionId = '';
        let teamId = '';
        if (method === 'POST') {
            try {
                payload = await readJsonRequest(req);
            }
            catch (error) {
                writeError(res, error instanceof RequestBodyError ? error.status : 400, 'invalid_request', error instanceof Error ? error.message : 'invalid request body');
                return undefined;
            }
            sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'].trim() : '';
            teamId = typeof payload['teamId'] === 'string' ? payload['teamId'].trim() : '';
        }
        else {
            const url = new URL(req.url ?? '/', 'http://localhost');
            sessionId = (url.searchParams.get('sessionId') ?? '').trim();
            teamId = (url.searchParams.get('teamId') ?? '').trim();
        }
        if (sessionId === '' || teamId === '') {
            writeError(res, 400, 'invalid_request', 'sessionId and teamId are required');
            return undefined;
        }
        const target = await deps.resolveTeamTarget(sessionId, teamId);
        if (target === undefined) {
            writeError(res, 404, 'team_not_found', 'team not found for this caller');
            return undefined;
        }
        return { target, teamId, store: deps.controlCenter(target, teamId), payload };
    };
    const handle = async (res, operation) => {
        try {
            writeJson(res, 200, await operation());
        }
        catch (error) {
            if (error instanceof ControlCenterError || error instanceof FallbackPolicyError) {
                writeError(res, error.status, error.code, error.message, error.details);
                return;
            }
            deps.warn('agent-teams: control-center request failed: ' + (error instanceof Error ? error.name : 'unknown'));
            writeError(res, 500, 'internal_error', 'control-center request failed');
        }
    };
    const optionalString = (payload, key, res) => {
        const value = payload[key];
        if (value === undefined)
            return undefined;
        if (typeof value !== 'string') {
            writeError(res, 400, 'invalid_request', key + ' must be a string');
            return false;
        }
        return value;
    };
    const route = (path, label, handler) => ({ path, label: 'agent-teams: control-center ' + label + ' route', handler });
    const routes = [
        route(CONTROL_CENTER_ROUTE_PATHS.snapshot, 'snapshot', async (req, res) => {
            const parsed = await readTarget(req, res, 'GET');
            if (parsed === undefined)
                return;
            await handle(res, () => parsed.store.snapshot());
        }),
        route(CONTROL_CENTER_ROUTE_PATHS.threads, 'threads', async (req, res) => {
            if (req.method === 'GET') {
                const parsed = await readTarget(req, res, 'GET');
                if (parsed === undefined)
                    return;
                const url = new URL(req.url ?? '/', 'http://localhost');
                const id = url.searchParams.get('threadId') ?? undefined;
                await handle(res, () => parsed.store.listThreads({ participant: 'user', ...(id === undefined || id === '' ? {} : { id }) }));
                return;
            }
            const parsed = await readTarget(req, res, 'POST');
            if (parsed === undefined)
                return;
            const p = parsed.payload;
            const title = optionalString(p, 'title', res);
            if (title === false)
                return;
            const requestId = optionalString(p, 'requestId', res);
            if (requestId === false)
                return;
            if (!Array.isArray(p['participants'])) {
                writeError(res, 400, 'invalid_request', 'participants must be an array');
                return;
            }
            await handle(res, () => parsed.store.createThread({ actor: 'user', participants: p['participants'], title, content: p['content'], requestId }));
        }),
        route(CONTROL_CENTER_ROUTE_PATHS.reply, 'thread reply', async (req, res) => {
            const parsed = await readTarget(req, res, 'POST');
            if (parsed === undefined)
                return;
            const p = parsed.payload;
            const replyTo = optionalString(p, 'replyTo', res);
            if (replyTo === false)
                return;
            const requestId = optionalString(p, 'requestId', res);
            if (requestId === false)
                return;
            await handle(res, () => parsed.store.replyToThread({ threadId: p['threadId'], actor: 'user', content: p['content'], replyTo, requestId }));
        }),
        route(CONTROL_CENTER_ROUTE_PATHS.read, 'thread read', async (req, res) => {
            const parsed = await readTarget(req, res, 'POST');
            if (parsed === undefined)
                return;
            const p = parsed.payload;
            const upTo = p['upToSequence'];
            if (upTo !== undefined && (typeof upTo !== 'number' || !Number.isInteger(upTo) || upTo < 0)) {
                writeError(res, 400, 'invalid_request', 'upToSequence must be a non-negative integer');
                return;
            }
            await handle(res, () => parsed.store.markThreadRead({ threadId: p['threadId'], reader: 'user', ...(upTo === undefined ? {} : { upToSequence: upTo }) }));
        }),
        route(CONTROL_CENTER_ROUTE_PATHS.instructions, 'instructions', async (req, res) => {
            if (req.method === 'GET') {
                const parsed = await readTarget(req, res, 'GET');
                if (parsed === undefined)
                    return;
                const url = new URL(req.url ?? '/', 'http://localhost');
                const kind = url.searchParams.get('targetKind');
                const id = url.searchParams.get('targetId');
                if ((kind === null) !== (id === null)) {
                    writeError(res, 400, 'invalid_request', 'targetKind and targetId must be supplied together');
                    return;
                }
                if (kind !== null && kind !== 'member' && kind !== 'task') {
                    writeError(res, 400, 'invalid_request', 'targetKind must be member or task');
                    return;
                }
                await handle(res, () => parsed.store.listInstructions(kind === null || id === null ? {} : { target: { kind, id } }));
                return;
            }
            const parsed = await readTarget(req, res, 'POST');
            if (parsed === undefined)
                return;
            const p = parsed.payload;
            const requestId = optionalString(p, 'requestId', res);
            if (requestId === false)
                return;
            const target = p['target'];
            const expected = p['expectedTeamRevision'];
            if (expected !== undefined && (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0)) {
                writeError(res, 400, 'invalid_request', 'expectedTeamRevision must be a non-negative integer');
                return;
            }
            await handle(res, () => parsed.store.editInstruction({ target: target, instruction: p['instruction'], reason: p['reason'], editedBy: 'user', requestId, ...(expected === undefined ? {} : { expectedTeamRevision: expected }) }));
        }),
        route(CONTROL_CENTER_ROUTE_PATHS.notifications, 'notifications', async (req, res) => {
            const parsed = await readTarget(req, res, 'GET');
            if (parsed === undefined)
                return;
            const url = new URL(req.url ?? '/', 'http://localhost');
            const type = url.searchParams.get('type');
            if (type !== null && type !== 'task_completed' && type !== 'member_stalled' && type !== 'approval_required') {
                writeError(res, 400, 'invalid_request', 'type must be task_completed, member_stalled or approval_required');
                return;
            }
            const stalled = url.searchParams.get('stalledAfterMs');
            let stalledAfterMs;
            if (stalled !== null) {
                const value = Number(stalled);
                if (!Number.isInteger(value) || value < 0 || value > 86_400_000) {
                    writeError(res, 400, 'invalid_request', 'stalledAfterMs must be an integer between 0 and 86400000');
                    return;
                }
                stalledAfterMs = value;
            }
            const unreadOnly = url.searchParams.get('unreadOnly') === 'true';
            await handle(res, async () => {
                const synced = await parsed.store.syncNotifications(stalledAfterMs === undefined ? {} : { stalledAfterMs });
                if (type === null && !unreadOnly)
                    return synced;
                return parsed.store.listNotifications({ ...(type === null ? {} : { type: type }), unreadOnly });
            });
        }),
        route(CONTROL_CENTER_ROUTE_PATHS.notificationsRead, 'notifications read', async (req, res) => {
            const parsed = await readTarget(req, res, 'POST');
            if (parsed === undefined)
                return;
            const p = parsed.payload;
            if (p['all'] !== undefined && typeof p['all'] !== 'boolean') {
                writeError(res, 400, 'invalid_request', 'all must be a boolean');
                return;
            }
            if (p['ids'] !== undefined && !Array.isArray(p['ids'])) {
                writeError(res, 400, 'invalid_request', 'ids must be an array');
                return;
            }
            await handle(res, () => parsed.store.markNotificationsRead({ ...(p['all'] === true ? { all: true } : {}), ...(Array.isArray(p['ids']) ? { ids: p['ids'] } : {}) }));
        }),
    ];
    // Optional so existing hosts/tests that only inject a ControlCenter keep the
    // original route list. Production always supplies the runtime-owned adapter.
    const fallbackPolicy = deps.fallbackPolicy;
    if (fallbackPolicy !== undefined) {
        routes.push(route(CONTROL_CENTER_ROUTE_PATHS.fallback, 'fallback policy', async (req, res) => {
            if (req.method === 'GET') {
                const parsed = await readTarget(req, res, 'GET');
                if (parsed === undefined)
                    return;
                await handle(res, () => fallbackPolicy.list({ workspace: parsed.target.workspace, teamId: parsed.teamId }));
                return;
            }
            const parsed = await readTarget(req, res, 'POST');
            if (parsed === undefined)
                return;
            const p = parsed.payload;
            const allowed = new Set(['sessionId', 'teamId', 'memberId', 'revision', 'fallbackChain']);
            for (const key of Object.keys(p)) {
                if (!allowed.has(key)) {
                    writeError(res, 400, 'invalid_request', 'unknown field ' + JSON.stringify(key.slice(0, 128)));
                    return;
                }
            }
            const memberId = typeof p['memberId'] === 'string' ? p['memberId'].trim() : '';
            if (memberId === '' || memberId.length > 256) {
                writeError(res, 400, 'invalid_request', 'memberId must be a non-empty string of at most 256 characters');
                return;
            }
            const revision = p['revision'];
            if (typeof revision !== 'string' || revision === '' || revision.length > 256) {
                writeError(res, 400, 'invalid_request', 'revision must be a non-empty string of at most 256 characters');
                return;
            }
            const fallbackChain = p['fallbackChain'];
            if (!Array.isArray(fallbackChain)) {
                writeError(res, 400, 'invalid_request', 'fallbackChain must be an array');
                return;
            }
            await handle(res, () => fallbackPolicy.update({ workspace: parsed.target.workspace, teamId: parsed.teamId, memberId, revision, fallbackChain: fallbackChain }));
        }));
    }
    return routes;
}
