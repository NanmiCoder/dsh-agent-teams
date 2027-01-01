import { IntegrationQueueError } from "./integration-queue.js";
import { RuntimeOperationsError } from "./runtime-operations.js";
import { readJsonRequest, RequestBodyError } from "./web-routes.js";
export const INTEGRATION_ROUTE_PATH = '/plugins/dsh-agent-teams/integration-queue';
const MAX_ID = 256;
const ACTIONS = ['enqueue', 'get', 'diff', 'draft', 'refresh', 'withdraw', 'prepare_proof', 'approve', 'integrate'];
const ALLOWED = {
    enqueue: ['worktreeId', 'title', 'taskId'],
    get: ['itemId'], diff: ['itemId'], draft: ['itemId'], refresh: ['itemId'], withdraw: ['itemId'], prepare_proof: ['itemId'],
    approve: ['itemId', 'expectedRevision', 'expectedHead', 'expectedBase', 'expectedTargetCommit', 'ttlMs', 'note'],
    integrate: ['itemId', 'approvalId'],
};
function writeJson(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
}
/** Stable public error shape; raw check output and free-form internal details are intentionally not returned. */
export function integrationErrorResponse(error) {
    if (error instanceof RuntimeOperationsError)
        return { status: error.status, code: error.code, message: error.message };
    if (error instanceof IntegrationQueueError) {
        const code = 'integration_' + error.code.toLowerCase();
        const status = ['INVALID_REQUEST', 'INVALID_CONFIG', 'INVALID_CLOCK'].includes(error.code) ? 400
            : error.code === 'ITEM_NOT_FOUND' ? 404 : 409;
        return { status, code, message: error.message, ...error.itemId === undefined ? {} : { itemId: error.itemId } };
    }
    return { status: 500, code: 'internal_error', message: 'integration request failed' };
}
function readString(payload, key, max, required) {
    const value = payload[key];
    if (value === undefined)
        return required ? null : undefined;
    if (typeof value !== 'string' || value.trim() === '' || value.length > max)
        return null;
    return value;
}
/** Authenticated owner check is belt-and-suspenders when the route is invoked outside authenticatedWebRoutes. */
function ownerPrincipal(peer) {
    if (peer === undefined)
        return true;
    if (peer.signal?.aborted === true)
        return false;
    return peer.principal?.kind === undefined || peer.principal.kind === 'owner';
}
export function createIntegrationRoute(deps) {
    return async (req, res, peer) => {
        try {
            if (!ownerPrincipal(peer)) {
                writeJson(res, peer?.signal?.aborted ? 401 : 403, { error: peer?.signal?.aborted ? 'unauthorized' : 'forbidden', code: 'unauthorized' });
                return;
            }
            if (req.method === 'GET') {
                const url = new URL(req.url ?? '/', 'http://localhost');
                const sessionId = (url.searchParams.get('sessionId') ?? '').trim();
                const teamId = (url.searchParams.get('teamId') ?? '').trim();
                if (sessionId === '' || teamId === '' || sessionId.length > MAX_ID || teamId.length > MAX_ID) {
                    writeJson(res, 400, { error: 'sessionId and teamId are required', code: 'invalid_request' });
                    return;
                }
                if ([...url.searchParams.keys()].some(key => !['sessionId', 'teamId'].includes(key))) {
                    writeJson(res, 400, { error: 'unexpected query parameter', code: 'invalid_request' });
                    return;
                }
                const target = await deps.resolveTeamTarget(sessionId, teamId);
                if (target === undefined) {
                    writeJson(res, 404, { error: 'team not found for this captain', code: 'team_not_found' });
                    return;
                }
                writeJson(res, 200, await deps.runtime.integrationSnapshot({ workspace: target.workspace, teamId }));
                return;
            }
            if (req.method !== 'POST') {
                res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', allow: 'GET, POST' });
                res.end(JSON.stringify({ error: 'method not allowed', code: 'method_not_allowed' }));
                return;
            }
            let payload;
            try {
                payload = await readJsonRequest(req);
            }
            catch (error) {
                writeJson(res, error instanceof RequestBodyError ? error.status : 400, { error: error instanceof Error ? error.message : 'invalid request body', code: 'invalid_request' });
                return;
            }
            const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
            const teamId = typeof payload.teamId === 'string' ? payload.teamId.trim() : '';
            const action = typeof payload.action === 'string' ? payload.action : '';
            if (sessionId === '' || teamId === '' || sessionId.length > MAX_ID || teamId.length > MAX_ID) {
                writeJson(res, 400, { error: 'sessionId and teamId are required', code: 'invalid_request' });
                return;
            }
            if (!ACTIONS.includes(action)) {
                writeJson(res, 400, { error: 'action must be one of ' + ACTIONS.join(', '), code: 'invalid_request' });
                return;
            }
            const typedAction = action;
            const unknown = Object.keys(payload).filter(key => !['sessionId', 'teamId', 'action'].includes(key) && !ALLOWED[typedAction].includes(key));
            if (unknown.length > 0) {
                writeJson(res, 400, { error: 'unexpected field for ' + action + ': ' + unknown.join(', '), code: 'invalid_request' });
                return;
            }
            // Attribution is the admitted browser owner, never an approver value supplied by the body.
            const approver = 'owner';
            const target = await deps.resolveTeamTarget(sessionId, teamId);
            if (target === undefined) {
                writeJson(res, 404, { error: 'team not found for this captain', code: 'team_not_found' });
                return;
            }
            const workspace = target.workspace;
            if (typedAction === 'enqueue') {
                const worktreeId = readString(payload, 'worktreeId', MAX_ID, true);
                if (typeof worktreeId !== 'string') {
                    writeJson(res, 400, { error: 'worktreeId must be a non-empty string', code: 'invalid_request' });
                    return;
                }
                const title = readString(payload, 'title', 160, true);
                if (typeof title !== 'string') {
                    writeJson(res, 400, { error: 'title must be a non-empty string of at most 160 characters', code: 'invalid_request' });
                    return;
                }
                const taskId = readString(payload, 'taskId', MAX_ID, false);
                if (taskId === null) {
                    writeJson(res, 400, { error: 'taskId must be a non-empty string', code: 'invalid_request' });
                    return;
                }
                writeJson(res, 200, await deps.runtime.integrationEnqueue({ workspace, teamId, worktreeId, title, ...taskId === undefined ? {} : { taskId } }));
                return;
            }
            const itemId = readString(payload, 'itemId', MAX_ID, true);
            if (typeof itemId !== 'string') {
                writeJson(res, 400, { error: 'itemId must be a non-empty string', code: 'invalid_request' });
                return;
            }
            const scoped = { workspace, teamId, itemId };
            if (typedAction === 'get')
                writeJson(res, 200, await deps.runtime.integrationGet(scoped));
            else if (typedAction === 'diff')
                writeJson(res, 200, await deps.runtime.integrationDiff(scoped));
            else if (typedAction === 'draft')
                writeJson(res, 200, await deps.runtime.integrationDraft(scoped));
            else if (typedAction === 'refresh')
                writeJson(res, 200, await deps.runtime.integrationRefresh(scoped));
            else if (typedAction === 'withdraw')
                writeJson(res, 200, await deps.runtime.integrationWithdraw(scoped));
            else if (typedAction === 'prepare_proof')
                writeJson(res, 200, await deps.runtime.integrationPrepareProof(scoped));
            else if (typedAction === 'approve') {
                let expectedRevision;
                if (payload.expectedRevision !== undefined) {
                    if (typeof payload.expectedRevision !== 'number' || !Number.isSafeInteger(payload.expectedRevision) || payload.expectedRevision < 1) {
                        writeJson(res, 400, { error: 'expectedRevision must be a positive safe integer', code: 'invalid_request' });
                        return;
                    }
                    expectedRevision = payload.expectedRevision;
                }
                let ttlMs;
                if (payload.ttlMs !== undefined) {
                    if (typeof payload.ttlMs !== 'number' || !Number.isSafeInteger(payload.ttlMs) || payload.ttlMs < 1000 || payload.ttlMs > 86_400_000) {
                        writeJson(res, 400, { error: 'ttlMs must be an integer between 1000 and 86400000', code: 'invalid_request' });
                        return;
                    }
                    ttlMs = payload.ttlMs;
                }
                const commitFields = ['expectedHead', 'expectedBase', 'expectedTargetCommit'];
                const commits = {};
                for (const key of commitFields) {
                    if (payload[key] === undefined)
                        continue;
                    const value = payload[key];
                    if (typeof value !== 'string' || !/^[0-9a-fA-F]{40,64}$/.test(value)) {
                        writeJson(res, 400, { error: key + ' must be a full hexadecimal commit id', code: 'invalid_request' });
                        return;
                    }
                    commits[key] = value;
                }
                const note = payload.note === undefined ? undefined : readString(payload, 'note', 1000, false);
                if (note === null) {
                    writeJson(res, 400, { error: 'note must be a string of at most 1000 characters', code: 'invalid_request' });
                    return;
                }
                writeJson(res, 200, await deps.runtime.integrationApprove({ ...scoped, approver, ...expectedRevision === undefined ? {} : { expectedRevision }, ...commits, ...ttlMs === undefined ? {} : { ttlMs }, ...note === undefined ? {} : { note } }));
            }
            else if (typedAction === 'integrate') {
                const approvalId = readString(payload, 'approvalId', MAX_ID, true);
                if (typeof approvalId !== 'string') {
                    writeJson(res, 400, { error: 'approvalId must be a non-empty string', code: 'invalid_request' });
                    return;
                }
                writeJson(res, 200, await deps.runtime.integrationIntegrate({ ...scoped, approvalId }));
            }
        }
        catch (error) {
            const mapped = integrationErrorResponse(error);
            if (mapped.status === 500)
                deps.warn('agent-teams: integration request failed: ' + mapped.code);
            writeJson(res, mapped.status, { error: mapped.message, code: mapped.code, ...mapped.itemId === undefined ? {} : { itemId: mapped.itemId } });
        }
    };
}
