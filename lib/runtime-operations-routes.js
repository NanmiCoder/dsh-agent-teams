import { RuntimeOperationsError } from "./runtime-operations.js";
import { ResourceGovernorInputError } from "./resource-governor.js";
import { WorktreeError } from "./worktree-isolation.js";
import { readJsonRequest, RequestBodyError } from "./web-routes.js";
export const OPERATIONS_ROUTE_PATH = '/plugins/dsh-agent-teams/operations';
function writeJson(res, status, body, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
}
function errorStatus(error) {
    if (error instanceof RuntimeOperationsError)
        return { status: error.status, code: error.code };
    if (error instanceof ResourceGovernorInputError)
        return { status: 400, code: 'invalid_input' };
    if (error instanceof WorktreeError) {
        const code = error.code;
        const status = code === 'invalid_input' || code === 'invalid_config' || code === 'invalid_request' ? 400
            : code.includes('not_found') ? 404
                : code === 'git_command_failed' || code === 'unsupported_git' ? 422 : 409;
        return { status, code };
    }
    return { status: 500, code: 'internal_error' };
}
function optionalString(payload, key, res) {
    const value = payload[key];
    if (value === undefined)
        return undefined;
    if (typeof value !== 'string' || value.length > 10000) {
        writeJson(res, 400, { error: key + ' must be a string', code: 'invalid_request' });
        return false;
    }
    return value;
}
export function createOperationsRoute(deps) {
    return async (req, res) => {
        try {
            if (req.method === 'GET') {
                const url = new URL(req.url ?? '/', 'http://localhost');
                const sessionId = (url.searchParams.get('sessionId') ?? '').trim();
                const teamId = (url.searchParams.get('teamId') ?? '').trim();
                if (sessionId === '' || teamId === '') {
                    writeJson(res, 400, { error: 'sessionId and teamId are required', code: 'invalid_request' });
                    return;
                }
                const includeRemoved = url.searchParams.get('includeRemoved') === 'true';
                const target = await deps.resolveTeamTarget(sessionId, teamId);
                if (target === undefined) {
                    writeJson(res, 404, { error: 'team not found for this captain', code: 'team_not_found' });
                    return;
                }
                const snapshot = await deps.runtime.operationsSnapshot({ workspace: target.workspace, teamId, includeRemoved });
                writeJson(res, 200, snapshot);
                return;
            }
            if (req.method !== 'POST') {
                writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'GET, POST' });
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
            if (sessionId === '' || teamId === '') {
                writeJson(res, 400, { error: 'sessionId and teamId are required', code: 'invalid_request' });
                return;
            }
            const target = await deps.resolveTeamTarget(sessionId, teamId);
            if (target === undefined) {
                writeJson(res, 404, { error: 'team not found for this captain', code: 'team_not_found' });
                return;
            }
            const allowedFields = {
                checkpoint: ['worktreeId', 'memberName', 'message'],
                plan_integration: ['worktreeId', 'memberName', 'target', 'expectedTargetCommit'],
                integrate: ['worktreeId', 'memberName', 'target', 'expectedTargetCommit', 'message'],
                cleanup: ['worktreeId', 'memberName', 'force'],
                recover: [],
            };
            const allowed = allowedFields[action];
            if (allowed === undefined) {
                writeJson(res, 400, { error: 'action must be checkpoint, plan_integration, integrate, cleanup or recover', code: 'invalid_action' });
                return;
            }
            const unknown = Object.keys(payload).filter(key => !['sessionId', 'teamId', 'action'].includes(key) && !allowed.includes(key));
            if (unknown.length > 0) {
                writeJson(res, 400, { error: 'unexpected field for ' + action + ': ' + unknown.join(', '), code: 'invalid_request' });
                return;
            }
            const workspace = target.workspace;
            let result;
            if (action === 'recover') {
                result = await deps.runtime.recoverWorktrees({ workspace, teamId });
                writeJson(res, 200, result);
                return;
            }
            const worktreeId = optionalString(payload, 'worktreeId', res);
            if (worktreeId === false)
                return;
            const memberName = optionalString(payload, 'memberName', res);
            if (memberName === false)
                return;
            const located = { workspace, teamId, ...worktreeId === undefined ? {} : { worktreeId }, ...memberName === undefined ? {} : { memberName } };
            if (action === 'checkpoint') {
                const message = optionalString(payload, 'message', res);
                if (message === false)
                    return;
                result = await deps.runtime.checkpointWorktree({ ...located, ...message === undefined ? {} : { message } });
            }
            else if (action === 'plan_integration' || action === 'integrate') {
                const targetBranch = optionalString(payload, 'target', res);
                if (targetBranch === false)
                    return;
                if (targetBranch === undefined || targetBranch.trim() === '') {
                    writeJson(res, 400, { error: 'target branch is required', code: 'invalid_request' });
                    return;
                }
                const expectedTargetCommit = optionalString(payload, 'expectedTargetCommit', res);
                if (expectedTargetCommit === false)
                    return;
                const message = optionalString(payload, 'message', res);
                if (message === false)
                    return;
                const request = { ...located, target: targetBranch, ...expectedTargetCommit === undefined ? {} : { expectedTargetCommit } };
                result = action === 'integrate' ? await deps.runtime.integrateWorktree({ ...request, ...message === undefined ? {} : { message } }) : await deps.runtime.prepareWorktreeIntegration(request);
            }
            else if (action === 'cleanup') {
                const force = payload.force;
                if (force !== undefined && typeof force !== 'boolean') {
                    writeJson(res, 400, { error: 'force must be a boolean', code: 'invalid_request' });
                    return;
                }
                result = await deps.runtime.cleanupWorktree({ ...located, ...force === undefined ? {} : { force } });
            }
            else {
                writeJson(res, 400, { error: 'action must be checkpoint, plan_integration, integrate, cleanup or recover', code: 'invalid_action' });
                return;
            }
            writeJson(res, 200, result);
        }
        catch (error) {
            const mapped = errorStatus(error);
            if (mapped.code === 'internal_error')
                deps.warn('agent-teams: operations request failed: ' + String(error));
            writeJson(res, mapped.status, { error: mapped.code === 'internal_error' ? 'operations request failed' : error instanceof Error ? error.message : String(error), code: mapped.code });
        }
    };
}
