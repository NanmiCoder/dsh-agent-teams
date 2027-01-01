import { readJsonRequest, RequestBodyError } from "./web-routes.js";
import { RuntimeControlError } from "./control-error.js";
import { SUPERVISION_ACTIONS } from "./human-supervision.js";
export const SUPERVISION_ROUTE_PREFIX = '/plugins/dsh-agent-teams/supervision';
export const SUPERVISION_STATE_PATH = SUPERVISION_ROUTE_PREFIX + '/state';
export const SUPERVISION_ACTIONS_PATH = SUPERVISION_ROUTE_PREFIX + '/actions';
export const SUPERVISION_MAX_BODY_BYTES = 512 * 1024;
function writeJson(res, status, body, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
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
class SupervisionInputError extends Error {
    constructor(message) { super(message); this.name = 'SupervisionInputError'; }
}
function invalid(message) { throw new SupervisionInputError(message); }
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
function single(params, key) {
    const values = params.getAll(key);
    if (values.length === 0)
        return undefined;
    if (values.length !== 1)
        invalid('query parameter "' + key + '" must appear once');
    return values[0] ?? '';
}
function requireText(value, key, max) {
    if (typeof value !== 'string')
        invalid(key + ' must be a string');
    const trimmed = value.trim();
    if (trimmed === '')
        invalid(key + ' must not be empty');
    if (trimmed.length > max)
        invalid(key + ' must be at most ' + max + ' characters');
    if (CONTROL_CHARS.test(trimmed))
        invalid(key + ' must not contain control characters');
    return trimmed;
}
function optionalText(value, key, max) {
    if (value === undefined)
        return undefined;
    if (typeof value !== 'string')
        invalid(key + ' must be a string');
    if (value.length > max)
        invalid(key + ' must be at most ' + max + ' characters');
    if (CONTROL_CHARS.test(value))
        invalid(key + ' must not contain control characters');
    return value;
}
function optionalStringArray(value, key, maxItems, maxLength) {
    if (value === undefined)
        return undefined;
    if (!Array.isArray(value))
        invalid(key + ' must be an array of strings');
    if (value.length > maxItems)
        invalid(key + ' must contain at most ' + maxItems + ' items');
    const result = [];
    for (const item of value) {
        if (typeof item !== 'string')
            invalid(key + ' must be an array of strings');
        const trimmed = item.trim();
        if (trimmed === '' || trimmed.length > maxLength || CONTROL_CHARS.test(trimmed))
            invalid(key + ' contains an invalid entry');
        result.push(trimmed);
    }
    return result;
}
const TASK_CREATE_FIELDS = ['subject', 'description', 'assignee', 'dependencies', 'priority', 'requiresReview', 'kind', 'round', 'objective', 'inScope', 'outOfScope', 'acceptance', 'verify', 'deliverables', 'nonGoals', 'reviewedTaskId', 'sourceTaskId', 'sourceFindingIds', 'coverageOf'];
const BASE = ['sessionId', 'teamId', 'action'];
const ACTION_FIELDS = {
    pause_member: ['expectedRevision', 'requestId', 'reason', 'memberName'],
    resume_member: ['expectedRevision', 'requestId', 'reason', 'memberName'],
    message_member: ['requestId', 'memberName', 'content'],
    add_task: ['expectedRevision', 'requestId', 'reason', ...TASK_CREATE_FIELDS],
    edit_task: ['expectedRevision', 'requestId', 'reason', 'taskId', 'subject', 'description', 'priority', 'assignee', 'dependencies', 'requiresReview'],
    delete_task: ['expectedRevision', 'requestId', 'reason', 'taskId'],
    reassign_task: ['expectedRevision', 'requestId', 'reason', 'taskId', 'assignee'],
    revoke_task: ['expectedRevision', 'requestId', 'reason', 'taskId'],
    accept_task: ['expectedRevision', 'requestId', 'reason', 'taskId', 'note'],
    request_rework: ['expectedRevision', 'requestId', 'reason', 'taskId', 'note'],
    edit_task_result: ['expectedRevision', 'requestId', 'reason', 'taskId', 'output', 'note'],
};
function errorBody(error) {
    return { ...(error.details ?? {}), error: error.message, code: error.code ?? 'supervision_error', ...(error.revision === undefined ? {} : { revision: error.revision }) };
}
function parseTarget(sessionIdRaw, teamIdRaw) {
    const sessionId = requireText(sessionIdRaw, 'sessionId', 256);
    const teamId = requireText(teamIdRaw, 'teamId', 128).toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(teamId))
        invalid('teamId contains unsupported characters');
    return { sessionId, teamId };
}
export function createSupervisionStateRoute(deps) {
    return async (req, res, peer) => {
        if (!authorize(res, peer))
            return;
        if (req.method !== 'GET') {
            writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'GET' });
            return;
        }
        try {
            const url = new URL(req.url ?? '/', 'http://x');
            const allowed = ['sessionId', 'teamId'];
            for (const key of new Set(url.searchParams.keys()))
                if (!allowed.includes(key))
                    invalid('unexpected query parameter "' + key + '"');
            const { sessionId, teamId } = parseTarget(single(url.searchParams, 'sessionId'), single(url.searchParams, 'teamId'));
            const target = await deps.resolveTeamTarget(sessionId, teamId);
            if (target === undefined) {
                writeJson(res, 404, { error: 'team not found for this session', code: 'team_not_found' });
                return;
            }
            const snapshot = await deps.runtime.supervisionState({ workspace: target.workspace, teamId });
            writeJson(res, 200, { ...snapshot, workspace: target.workspace });
        }
        catch (error) {
            if (error instanceof SupervisionInputError) {
                writeJson(res, 400, { error: error.message, code: 'invalid_request' });
                return;
            }
            if (error instanceof RuntimeControlError) {
                writeJson(res, error.status, errorBody(error));
                return;
            }
            const message = error instanceof Error ? error.message : String(error);
            deps.warn('agent-teams: supervision state route failed: ' + message);
            writeJson(res, 500, { error: 'supervision request failed', code: 'internal_error' });
        }
    };
}
export function createSupervisionActionsRoute(deps) {
    return async (req, res, peer) => {
        if (!authorize(res, peer))
            return;
        if (req.method !== 'POST') {
            writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'POST' });
            return;
        }
        try {
            const url = new URL(req.url ?? '/', 'http://x');
            if (url.search !== '' || url.searchParams.keys().next().done === false)
                invalid('action requests do not accept query parameters');
            const contentType = String(req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
            if (contentType !== 'application/json')
                invalid('content-type must be application/json');
            const raw = await readJsonRequest(req, SUPERVISION_MAX_BODY_BYTES);
            const action = raw.action;
            if (typeof action !== 'string' || !SUPERVISION_ACTIONS.includes(action))
                invalid('action must be one of ' + SUPERVISION_ACTIONS.join(', '));
            const allowed = [...BASE, ...ACTION_FIELDS[action]];
            for (const key of Object.keys(raw))
                if (!allowed.includes(key))
                    invalid('unexpected field "' + key + '" for action ' + action);
            const { sessionId, teamId } = parseTarget(raw.sessionId, raw.teamId);
            const target = await deps.resolveTeamTarget(sessionId, teamId);
            if (target === undefined) {
                writeJson(res, 404, { error: 'team not found for this session', code: 'team_not_found' });
                return;
            }
            const input = { workspace: target.workspace, teamId, actor: deps.actor ?? 'owner-route', action: action };
            if (raw.expectedRevision !== undefined) {
                if (typeof raw.expectedRevision !== 'number' || !Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 0)
                    invalid('expectedRevision must be a non-negative integer');
                input.expectedRevision = raw.expectedRevision;
            }
            else if (action !== 'message_member')
                invalid('expectedRevision is required for ' + action);
            if (raw.requestId !== undefined) {
                const requestId = requireText(raw.requestId, 'requestId', 128);
                if (!/^[A-Za-z0-9._:-]+$/.test(requestId))
                    invalid('requestId contains unsupported characters');
                input.requestId = requestId;
            }
            if (raw.reason !== undefined)
                input.reason = optionalText(raw.reason, 'reason', 2000);
            if (action === 'pause_member' || action === 'resume_member' || action === 'message_member') {
                input.memberName = requireText(raw.memberName, 'memberName', 128);
                if (action === 'message_member') {
                    if (typeof raw.content !== 'string')
                        invalid('content must be a string');
                    if (raw.content.trim() === '' || raw.content.length > 100000)
                        invalid('content must be non-empty and at most 100000 characters');
                    input.content = raw.content;
                }
            }
            else if (action === 'add_task') {
                input.subject = requireText(raw.subject, 'subject', 300);
                if (raw.description !== undefined)
                    input.description = requireText(raw.description, 'description', 8000);
                if (raw.assignee !== undefined)
                    input.assignee = requireText(raw.assignee, 'assignee', 128);
                const depsValue = optionalStringArray(raw.dependencies, 'dependencies', 100, 128);
                if (depsValue !== undefined)
                    input.dependencies = depsValue;
                if (raw.priority !== undefined) {
                    if (typeof raw.priority !== 'string')
                        invalid('priority must be a string');
                    input.priority = raw.priority;
                }
                if (raw.requiresReview !== undefined) {
                    if (typeof raw.requiresReview !== 'boolean')
                        invalid('requiresReview must be a boolean');
                    input.requiresReview = raw.requiresReview;
                }
                if (raw.kind !== undefined)
                    input.kind = requireText(raw.kind, 'kind', 40);
                if (raw.round !== undefined) {
                    if (typeof raw.round !== 'number' || !Number.isSafeInteger(raw.round) || raw.round < 1 || raw.round > 10000)
                        invalid('round must be a positive integer');
                    input.round = raw.round;
                }
                if (raw.objective !== undefined)
                    input.objective = requireText(raw.objective, 'objective', 8000);
                for (const key of ['inScope', 'outOfScope', 'acceptance', 'verify', 'deliverables', 'nonGoals']) {
                    const list = optionalStringArray(raw[key], key, 100, 8000);
                    if (list !== undefined)
                        input[key] = list;
                }
                for (const key of ['reviewedTaskId', 'sourceTaskId'])
                    if (raw[key] !== undefined)
                        input[key] = requireText(raw[key], key, 128);
                for (const key of ['sourceFindingIds', 'coverageOf']) {
                    if (raw[key] !== undefined) {
                        const list = optionalStringArray(raw[key], key, 200, 128);
                        if (list !== undefined)
                            input[key] = list;
                    }
                }
            }
            else {
                input.taskId = requireText(raw.taskId, 'taskId', 128);
                if (action === 'edit_task') {
                    if (raw.subject !== undefined)
                        input.subject = requireText(raw.subject, 'subject', 300);
                    if (raw.description !== undefined) {
                        if (raw.description !== null && typeof raw.description !== 'string')
                            invalid('description must be a string or null');
                        input.description = raw.description;
                    }
                    if (raw.priority !== undefined) {
                        if (typeof raw.priority !== 'string')
                            invalid('priority must be a string');
                        input.priority = raw.priority;
                    }
                    if (raw.assignee !== undefined) {
                        if (raw.assignee !== null && typeof raw.assignee !== 'string')
                            invalid('assignee must be a string or null');
                        input.assignee = raw.assignee === null ? null : requireText(raw.assignee, 'assignee', 128);
                    }
                    const depsValue = optionalStringArray(raw.dependencies, 'dependencies', 100, 128);
                    if (depsValue !== undefined)
                        input.dependencies = depsValue;
                    if (raw.requiresReview !== undefined) {
                        if (typeof raw.requiresReview !== 'boolean')
                            invalid('requiresReview must be a boolean');
                        input.requiresReview = raw.requiresReview;
                    }
                }
                else if (action === 'reassign_task') {
                    input.assignee = requireText(raw.assignee, 'assignee', 128);
                }
                else if (action === 'revoke_task') {
                    input.unassign = true;
                }
                else if (action === 'accept_task') {
                    if (raw.note !== undefined)
                        input.note = optionalText(raw.note, 'note', 4000);
                }
                else if (action === 'request_rework') {
                    if (typeof raw.note !== 'string')
                        invalid('note is required when requesting rework');
                    input.note = raw.note;
                }
                else if (action === 'edit_task_result') {
                    if (typeof raw.output !== 'string')
                        invalid('output must be a string');
                    if (raw.output.trim() === '' || raw.output.length > 200000)
                        invalid('output must be non-empty and at most 200000 characters');
                    input.output = raw.output;
                    if (raw.note !== undefined)
                        input.note = optionalText(raw.note, 'note', 4000);
                }
            }
            const result = await deps.runtime.supervision(input);
            writeJson(res, 200, { ...result, workspace: target.workspace });
        }
        catch (error) {
            if (error instanceof SupervisionInputError) {
                writeJson(res, 400, { error: error.message, code: 'invalid_request' });
                return;
            }
            if (error instanceof RequestBodyError) {
                writeJson(res, error.status, { error: error.message, code: 'invalid_body' });
                return;
            }
            if (error instanceof RuntimeControlError) {
                writeJson(res, error.status, errorBody(error));
                return;
            }
            const message = error instanceof Error ? error.message : String(error);
            deps.warn('agent-teams: supervision action route failed: ' + message);
            writeJson(res, 500, { error: 'supervision request failed', code: 'internal_error' });
        }
    };
}
export function createSupervisionRoutes(deps) {
    return [
        { kind: 'exact', path: SUPERVISION_STATE_PATH, handler: createSupervisionStateRoute(deps) },
        { kind: 'exact', path: SUPERVISION_ACTIONS_PATH, handler: createSupervisionActionsRoute(deps) },
    ];
}
export function registerSupervisionRoutes(host, deps) {
    const disposers = createSupervisionRoutes(deps).map(route => host.register(route));
    return () => { for (const dispose of disposers.splice(0))
        dispose(); };
}
