import { RuntimeControlError } from "./control-error.js";
import { readJsonRequest, RequestBodyError } from "./web-routes.js";
export const AGENT_CONTROL_ROUTE_PATHS = [
    '/plugins/dsh-agent-teams/message',
    '/plugins/dsh-agent-teams/agent-controls',
    '/plugins/dsh-agent-teams/stop-member',
    '/plugins/dsh-agent-teams/retry-task',
    '/plugins/dsh-agent-teams/retry-member',
];
function writeJson(res, status, body, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
}
function writeJsonError(res, status, message, extra) {
    writeJson(res, status, { error: message, ...extra });
}
function writeControlError(res, error, fallbackMessage) {
    if (error instanceof RuntimeControlError) {
        const extra = {};
        if (error.revision !== undefined)
            extra['revision'] = error.revision;
        if (error.code !== undefined)
            extra['code'] = error.code;
        if (error.details !== undefined)
            extra['details'] = error.details;
        writeJsonError(res, error.status, error.message, extra);
        return;
    }
    // Unexpected exceptions may contain host paths or secrets: log only, expose a stable generic message.
    writeJsonError(res, 500, fallbackMessage, { code: 'internal_error' });
}
export function createAgentControlRoutes(deps) {
    const { runtime } = deps;
    const readPostTarget = async (req, res) => {
        if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' });
            res.end();
            return undefined;
        }
        let payload;
        try {
            payload = await readJsonRequest(req);
        }
        catch (error) {
            writeJsonError(res, error instanceof RequestBodyError ? error.status : 400, error instanceof Error ? error.message : 'invalid request body');
            return undefined;
        }
        const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'].trim() : '';
        const teamId = typeof payload['teamId'] === 'string' ? payload['teamId'].trim() : '';
        if (sessionId === '' || teamId === '') {
            writeJsonError(res, 400, 'sessionId and teamId are required', { code: 'invalid_request' });
            return undefined;
        }
        const target = await deps.resolveTeamTarget(sessionId, teamId);
        if (target === undefined) {
            writeJsonError(res, 404, 'team not found for this captain', { code: 'team_not_found' });
            return undefined;
        }
        return { payload, sessionId, teamId, target };
    };
    const optionalStringField = (payload, key, res) => {
        if (payload[key] !== undefined && typeof payload[key] !== 'string') {
            writeJsonError(res, 400, key + ' must be a string', { code: key === 'reason' ? 'invalid_reason' : 'invalid_request_id' });
            return false;
        }
        return true;
    };
    const optionalString = (payload, key) => (typeof payload[key] === 'string' ? payload[key] : undefined);
    return [
        {
            path: AGENT_CONTROL_ROUTE_PATHS[0], label: 'agent-teams: message route',
            async handler(req, res) {
                const parsed = await readPostTarget(req, res);
                if (parsed === undefined)
                    return;
                const to = typeof parsed.payload['to'] === 'string' ? parsed.payload['to'].trim() : '';
                const content = typeof parsed.payload['content'] === 'string' ? parsed.payload['content'].trim() : '';
                if (to === '' || content === '') {
                    writeJsonError(res, 400, 'to and content are required', { code: 'invalid_request' });
                    return;
                }
                if (!optionalStringField(parsed.payload, 'requestId', res))
                    return;
                const requestId = optionalString(parsed.payload, 'requestId');
                try {
                    const result = await runtime.sendDirectMessage({ workspace: parsed.target.workspace, teamId: parsed.teamId, captain: parsed.target.captain, to, content, ...requestId === undefined ? {} : { requestId } });
                    writeJson(res, 200, result);
                }
                catch (error) {
                    deps.warn(`agent-teams: direct message failed for ${parsed.teamId}: ${String(error)}`);
                    writeControlError(res, error, 'failed to send direct message');
                }
            },
        },
        {
            path: AGENT_CONTROL_ROUTE_PATHS[1], label: 'agent-teams: agent-controls route',
            async handler(req, res) {
                if (req.method !== 'GET') {
                    res.writeHead(405, { allow: 'GET', 'cache-control': 'no-store' });
                    res.end();
                    return;
                }
                const url = new URL(req.url ?? '/', 'http://x');
                const sessionId = url.searchParams.get('sessionId')?.trim() ?? '';
                const teamId = url.searchParams.get('teamId')?.trim() ?? '';
                if (sessionId === '' || teamId === '') {
                    writeJsonError(res, 400, 'sessionId and teamId are required', { code: 'invalid_request' });
                    return;
                }
                const rawLimit = url.searchParams.get('messageLimit');
                let messageLimit;
                if (rawLimit !== null) {
                    if (!/^[0-9]+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 500) {
                        writeJsonError(res, 400, 'messageLimit must be an integer from 1 to 500', { code: 'invalid_message_limit' });
                        return;
                    }
                    messageLimit = Number(rawLimit);
                }
                const target = await deps.resolveTeamTarget(sessionId, teamId);
                if (target === undefined) {
                    writeJsonError(res, 404, 'team not found for this captain', { code: 'team_not_found' });
                    return;
                }
                try {
                    const result = await runtime.agentControls({ workspace: target.workspace, teamId, ...messageLimit === undefined ? {} : { messageLimit } });
                    writeJson(res, 200, result);
                }
                catch (error) {
                    deps.warn(`agent-teams: controls snapshot failed for ${teamId}: ${String(error)}`);
                    writeControlError(res, error, 'failed to read agent controls');
                }
            },
        },
        {
            path: AGENT_CONTROL_ROUTE_PATHS[2], label: 'agent-teams: stop-member route',
            async handler(req, res) {
                const parsed = await readPostTarget(req, res);
                if (parsed === undefined)
                    return;
                const memberName = typeof parsed.payload['memberName'] === 'string' ? parsed.payload['memberName'].trim() : '';
                if (memberName === '') {
                    writeJsonError(res, 400, 'memberName is required', { code: 'invalid_member' });
                    return;
                }
                if (!optionalStringField(parsed.payload, 'reason', res) || !optionalStringField(parsed.payload, 'requestId', res))
                    return;
                const reason = optionalString(parsed.payload, 'reason')?.trim() || undefined;
                const requestId = optionalString(parsed.payload, 'requestId');
                try {
                    const result = await runtime.stopMember({ workspace: parsed.target.workspace, teamId: parsed.teamId, ...parsed.target.captain === undefined ? {} : { captain: parsed.target.captain }, memberName, ...reason === undefined ? {} : { reason }, ...requestId === undefined ? {} : { requestId } });
                    writeJson(res, 200, result);
                }
                catch (error) {
                    deps.warn(`agent-teams: stop member failed for ${parsed.teamId}/${memberName}: ${String(error)}`);
                    writeControlError(res, error, 'failed to stop member');
                }
            },
        },
        {
            path: AGENT_CONTROL_ROUTE_PATHS[3], label: 'agent-teams: retry-task route',
            async handler(req, res) {
                const parsed = await readPostTarget(req, res);
                if (parsed === undefined)
                    return;
                const taskId = typeof parsed.payload['taskId'] === 'string' ? parsed.payload['taskId'].trim() : '';
                if (taskId === '') {
                    writeJsonError(res, 400, 'taskId is required', { code: 'invalid_task' });
                    return;
                }
                if (!optionalStringField(parsed.payload, 'reason', res) || !optionalStringField(parsed.payload, 'requestId', res))
                    return;
                const reason = optionalString(parsed.payload, 'reason')?.trim() || undefined;
                const requestId = optionalString(parsed.payload, 'requestId');
                try {
                    const result = await runtime.retryTask({ workspace: parsed.target.workspace, teamId: parsed.teamId, ...parsed.target.captain === undefined ? {} : { captain: parsed.target.captain }, taskId, ...reason === undefined ? {} : { reason }, ...requestId === undefined ? {} : { requestId } });
                    writeJson(res, 200, result);
                }
                catch (error) {
                    deps.warn(`agent-teams: retry task failed for ${parsed.teamId}/${taskId}: ${String(error)}`);
                    writeControlError(res, error, 'failed to retry task');
                }
            },
        },
        {
            path: AGENT_CONTROL_ROUTE_PATHS[4], label: 'agent-teams: retry-member route',
            async handler(req, res) {
                const parsed = await readPostTarget(req, res);
                if (parsed === undefined)
                    return;
                const memberName = typeof parsed.payload['memberName'] === 'string' ? parsed.payload['memberName'].trim() : '';
                if (memberName === '') {
                    writeJsonError(res, 400, 'memberName is required', { code: 'invalid_member' });
                    return;
                }
                if (!optionalStringField(parsed.payload, 'reason', res) || !optionalStringField(parsed.payload, 'requestId', res))
                    return;
                const reason = optionalString(parsed.payload, 'reason')?.trim() || undefined;
                const requestId = optionalString(parsed.payload, 'requestId');
                try {
                    const result = await runtime.retryMember({ workspace: parsed.target.workspace, teamId: parsed.teamId, ...parsed.target.captain === undefined ? {} : { captain: parsed.target.captain }, memberName, ...reason === undefined ? {} : { reason }, ...requestId === undefined ? {} : { requestId } });
                    writeJson(res, 200, result);
                }
                catch (error) {
                    deps.warn(`agent-teams: retry member failed for ${parsed.teamId}/${memberName}: ${String(error)}`);
                    writeControlError(res, error, 'failed to retry member');
                }
            },
        },
    ];
}
