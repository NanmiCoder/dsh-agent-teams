import { AutomationError } from "./automation.js";
import { DurableStateError } from "./durable-state.js";
import { readJsonRequest, RequestBodyError } from "./web-routes.js";
export const AUTOMATION_ROUTE_PREFIX = '/plugins/dsh-agent-teams/automation';
export const AUTOMATION_ROUTE_PATHS = Object.freeze({ state: AUTOMATION_ROUTE_PREFIX + '/state', run: AUTOMATION_ROUTE_PREFIX + '/run', compare: AUTOMATION_ROUTE_PREFIX + '/compare', events: AUTOMATION_ROUTE_PREFIX + '/events', actions: AUTOMATION_ROUTE_PREFIX + '/actions' });
const MAX_BODY_BYTES = 256 * 1024;
function writeJson(res, status, body, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
}
function authorize(peer) {
    if (peer?.signal?.aborted === true)
        return { status: 401, body: { error: 'unauthorized', code: 'unauthorized' } };
    const kind = peer?.principal?.kind;
    if (kind !== undefined && kind !== 'owner')
        return { status: 403, body: { error: 'forbidden', code: 'forbidden' } };
    return undefined;
}
function methodNotAllowed(res, allow) { writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow }); }
function readQuery(url, allowed) {
    let parsed;
    try {
        parsed = new URL(url, 'http://localhost');
    }
    catch {
        throw new AutomationError(400, 'invalid_request', 'request URL is invalid');
    }
    const keys = [...new Set(parsed.searchParams.keys())];
    const out = {};
    for (const key of keys) {
        if (!allowed.includes(key))
            throw new AutomationError(400, 'invalid_request', 'unexpected query parameter: ' + key);
        const values = parsed.searchParams.getAll(key);
        if (values.length !== 1)
            throw new AutomationError(400, 'invalid_request', 'query parameter must occur once: ' + key);
        const value = values[0] ?? '';
        if (value.length === 0 || value.length > 1000 || /[\u0000-\u001f\u007f]/.test(value))
            throw new AutomationError(400, 'invalid_request', 'query parameter is invalid: ' + key);
        out[key] = value;
    }
    return out;
}
function requireSession(query) { const sessionId = query.sessionId; if (sessionId === undefined)
    throw new AutomationError(400, 'invalid_request', 'sessionId is required'); return sessionId; }
function boolQuery(value, field) { if (value === undefined)
    return undefined; if (value === 'true' || value === '1')
    return true; if (value === 'false' || value === '0')
    return false; throw new AutomationError(400, 'invalid_request', field + ' must be true or false'); }
function intQuery(value, field) { if (value === undefined)
    return undefined; if (!/^\d{1,10}$/.test(value))
    throw new AutomationError(400, 'invalid_request', field + ' must be a non-negative integer'); return Number(value); }
function fail(res, error, warn) {
    if (error instanceof AutomationError) {
        writeJson(res, error.status, { ...(error.details ?? {}), error: error.message, code: error.code });
        return;
    }
    if (error instanceof DurableStateError) {
        warn('agent-teams: automation durable state unavailable: ' + error.message);
        writeJson(res, 503, { error: 'automation state is unavailable', code: 'state_unavailable' });
        return;
    }
    warn('agent-teams: automation request failed: ' + (error instanceof Error ? error.message : String(error)));
    writeJson(res, 500, { error: 'automation request failed', code: 'internal_error' });
}
function bodyKeys(body, allowed) { for (const key of Object.keys(body))
    if (key !== 'sessionId' && key !== 'action' && !allowed.includes(key))
        throw new AutomationError(400, 'invalid_request', 'unexpected field: ' + key); }
function requireObject(value, field) { if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new AutomationError(400, 'invalid_request', field + ' must be an object'); return value; }
function str(value, field) { if (typeof value !== 'string' || value.length === 0)
    throw new AutomationError(400, 'invalid_request', field + ' must be a non-empty string'); return value; }
function optionalStr(value) { return value === undefined ? undefined : str(value, 'field'); }
function num(value, field) { if (typeof value !== 'number')
    throw new AutomationError(400, 'invalid_request', field + ' must be a number'); return value; }
function optBool(value, field) { if (value === undefined)
    return undefined; if (typeof value !== 'boolean')
    throw new AutomationError(400, 'invalid_request', field + ' must be a boolean'); return value; }
async function resolveTarget(deps, sessionId) {
    const target = await deps.resolveWorkspace(sessionId);
    if (target === undefined)
        throw new AutomationError(404, 'not_found', 'workspace not found for session', { sessionId });
    return target;
}
function unexpectedQuery(req) { const raw = req.url ?? ''; const index = raw.indexOf('?'); if (index >= 0 && index < raw.length - 1)
    throw new AutomationError(400, 'invalid_request', 'actions do not accept query parameters'); }
export function createAutomationStateRoute(deps) {
    return async (req, res, peer) => {
        if (req.method !== 'GET') {
            methodNotAllowed(res, 'GET');
            return;
        }
        const denied = authorize(peer);
        if (denied !== undefined) {
            writeJson(res, denied.status, denied.body);
            return;
        }
        try {
            const query = readQuery(req.url ?? '/', ['sessionId', 'includeEvents', 'eventLimit']);
            const target = await resolveTarget(deps, requireSession(query));
            const includeEvents = boolQuery(query.includeEvents, 'includeEvents');
            const eventLimit = intQuery(query.eventLimit, 'eventLimit');
            const snapshot = deps.getEngine(target.stateRoot).snapshot({ ...(includeEvents !== undefined ? { includeEvents } : {}), ...(eventLimit !== undefined ? { eventLimit } : {}) });
            writeJson(res, 200, { ...snapshot, workspace: target.workspace });
        }
        catch (error) {
            fail(res, error, deps.warn);
        }
    };
}
export function createAutomationRunRoute(deps) {
    return async (req, res, peer) => {
        if (req.method !== 'GET') {
            methodNotAllowed(res, 'GET');
            return;
        }
        const denied = authorize(peer);
        if (denied !== undefined) {
            writeJson(res, denied.status, denied.body);
            return;
        }
        try {
            const query = readQuery(req.url ?? '/', ['sessionId', 'runId']);
            const target = await resolveTarget(deps, requireSession(query));
            const run = deps.getEngine(target.stateRoot).getRun(query.runId);
            writeJson(res, 200, { ok: true, workspace: target.workspace, run });
        }
        catch (error) {
            fail(res, error, deps.warn);
        }
    };
}
export function createAutomationCompareRoute(deps) {
    return async (req, res, peer) => {
        if (req.method !== 'GET') {
            methodNotAllowed(res, 'GET');
            return;
        }
        const denied = authorize(peer);
        if (denied !== undefined) {
            writeJson(res, denied.status, denied.body);
            return;
        }
        try {
            const query = readQuery(req.url ?? '/', ['sessionId', 'baseRunId', 'candidateRunId']);
            const target = await resolveTarget(deps, requireSession(query));
            const comparison = deps.getEngine(target.stateRoot).compareRuns(query.baseRunId, query.candidateRunId);
            writeJson(res, 200, { ...comparison, workspace: target.workspace });
        }
        catch (error) {
            fail(res, error, deps.warn);
        }
    };
}
export function createAutomationEventsRoute(deps) {
    return async (req, res, peer) => {
        if (req.method !== 'GET') {
            methodNotAllowed(res, 'GET');
            return;
        }
        const denied = authorize(peer);
        if (denied !== undefined) {
            writeJson(res, denied.status, denied.body);
            return;
        }
        try {
            const query = readQuery(req.url ?? '/', ['sessionId', 'afterSeq', 'runId', 'limit']);
            const target = await resolveTarget(deps, requireSession(query));
            const afterSeq = intQuery(query.afterSeq, 'afterSeq');
            const limit = intQuery(query.limit, 'limit');
            const events = deps.getEngine(target.stateRoot).listEvents({ ...(afterSeq !== undefined ? { afterSeq } : {}), ...(limit !== undefined ? { limit } : {}), ...(query.runId !== undefined ? { runId: query.runId } : {}) });
            writeJson(res, 200, { ok: true, workspace: target.workspace, events });
        }
        catch (error) {
            fail(res, error, deps.warn);
        }
    };
}
export function createAutomationActionsRoute(deps) {
    return async (req, res, peer) => {
        if (req.method !== 'POST') {
            methodNotAllowed(res, 'POST');
            return;
        }
        const denied = authorize(peer);
        if (denied !== undefined) {
            writeJson(res, denied.status, denied.body);
            return;
        }
        try {
            unexpectedQuery(req);
            const body = await readJsonRequest(req, MAX_BODY_BYTES);
            const sessionId = str(body.sessionId, 'sessionId');
            const action = str(body.action, 'action');
            const target = await resolveTarget(deps, sessionId);
            const engine = deps.getEngine(target.stateRoot);
            const actor = deps.actor ?? 'automation-route';
            const common = { actor, ...(optionalStr(body.requestId) !== undefined ? { requestId: body.requestId } : {}) };
            switch (action) {
                case 'create_run':
                    bodyKeys(body, ['run', 'staged', 'requestId']);
                    {
                        const runInput = requireObject(body.run, 'run');
                        const staged = optBool(body.staged, 'staged');
                        const created = engine.createRun({ ...runInput, ...(staged !== undefined ? { staged } : {}) }, common);
                        writeJson(res, 200, { ok: true, run: created });
                        return;
                    }
                case 'start_run':
                    bodyKeys(body, ['runId', 'expectedRevision', 'front', 'requestId']);
                    {
                        const front = optBool(body.front, 'front');
                        writeJson(res, 200, engine.startRun(body.runId, { ...common, expectedRevision: num(body.expectedRevision, 'expectedRevision'), ...(front !== undefined ? { front } : {}) }));
                        return;
                    }
                case 'pause_run':
                    bodyKeys(body, ['runId', 'expectedRevision', 'reason', 'requestId']);
                    writeJson(res, 200, engine.pauseRun(body.runId, { ...common, expectedRevision: num(body.expectedRevision, 'expectedRevision'), ...(optionalStr(body.reason) !== undefined ? { reason: body.reason } : {}) }));
                    return;
                case 'resume_run':
                    bodyKeys(body, ['runId', 'expectedRevision', 'front', 'requestId']);
                    {
                        const front = optBool(body.front, 'front');
                        writeJson(res, 200, engine.resumeRun(body.runId, { ...common, expectedRevision: num(body.expectedRevision, 'expectedRevision'), ...(front !== undefined ? { front } : {}) }));
                        return;
                    }
                case 'cancel_run':
                    bodyKeys(body, ['runId', 'expectedRevision', 'reason', 'requestId']);
                    writeJson(res, 200, engine.cancelRun(body.runId, { ...common, expectedRevision: num(body.expectedRevision, 'expectedRevision'), ...(optionalStr(body.reason) !== undefined ? { reason: body.reason } : {}) }));
                    return;
                case 'reorder_run':
                    bodyKeys(body, ['runId', 'expectedRevision', 'position', 'beforeRunId', 'afterRunId', 'requestId']);
                    writeJson(res, 200, engine.reorderRun(body.runId, { expectedRevision: num(body.expectedRevision, 'expectedRevision'), ...(body.position !== undefined ? { position: num(body.position, 'position') } : {}), ...(body.beforeRunId !== undefined ? { beforeRunId: str(body.beforeRunId, 'beforeRunId') } : {}), ...(body.afterRunId !== undefined ? { afterRunId: str(body.afterRunId, 'afterRunId') } : {}) }, common));
                    return;
                case 'approve_step':
                    bodyKeys(body, ['runId', 'stepId', 'expectedRevision', 'note', 'approvalId', 'requestId']);
                    writeJson(res, 200, engine.approveStep(body.runId, body.stepId, { ...common, expectedRevision: num(body.expectedRevision, 'expectedRevision'), ...(optionalStr(body.note) !== undefined ? { note: body.note } : {}), ...(optionalStr(body.approvalId) !== undefined ? { approvalId: body.approvalId } : {}) }));
                    return;
                case 'resolve_step':
                    bodyKeys(body, ['runId', 'stepId', 'expectedRevision', 'resolution', 'output', 'error', 'note', 'requestId']);
                    writeJson(res, 200, engine.resolveUnknownStep(body.runId, body.stepId, { ...common, expectedRevision: num(body.expectedRevision, 'expectedRevision'), resolution: body.resolution, ...(body.output !== undefined ? { output: body.output } : {}), ...(optionalStr(body.error) !== undefined ? { error: body.error } : {}), ...(optionalStr(body.note) !== undefined ? { note: body.note } : {}) }));
                    return;
                case 'rerun_run':
                    bodyKeys(body, ['runId', 'fromStepId', 'name', 'description', 'staged', 'requestId']);
                    {
                        const staged = optBool(body.staged, 'staged');
                        writeJson(res, 200, { ok: true, run: engine.rerunRun(body.runId, { ...common, ...(optionalStr(body.fromStepId) !== undefined ? { fromStepId: body.fromStepId } : {}), ...(optionalStr(body.name) !== undefined ? { name: body.name } : {}), ...(optionalStr(body.description) !== undefined ? { description: body.description } : {}), ...(staged !== undefined ? { staged } : {}) }) });
                        return;
                    }
                case 'fork_run':
                    bodyKeys(body, ['runId', 'mode', 'fromStepId', 'name', 'description', 'staged', 'requestId']);
                    {
                        const staged = optBool(body.staged, 'staged');
                        writeJson(res, 200, { ok: true, run: engine.forkRun(body.runId, { ...common, ...(optionalStr(body.mode) !== undefined ? { mode: body.mode } : {}), ...(optionalStr(body.fromStepId) !== undefined ? { fromStepId: body.fromStepId } : {}), ...(optionalStr(body.name) !== undefined ? { name: body.name } : {}), ...(optionalStr(body.description) !== undefined ? { description: body.description } : {}), ...(staged !== undefined ? { staged } : {}) }) });
                        return;
                    }
                case 'save_trigger':
                    bodyKeys(body, ['trigger', 'expectedRevision', 'requestId']);
                    {
                        const trigger = requireObject(body.trigger, 'trigger');
                        writeJson(res, 200, { ok: true, trigger: engine.saveTrigger(trigger, { ...common, ...(body.expectedRevision !== undefined ? { expectedRevision: num(body.expectedRevision, 'expectedRevision') } : {}) }) });
                        return;
                    }
                case 'delete_trigger':
                    bodyKeys(body, ['triggerId', 'expectedRevision', 'requestId']);
                    writeJson(res, 200, engine.deleteTrigger(body.triggerId, { expectedRevision: num(body.expectedRevision, 'expectedRevision') }, common));
                    return;
                case 'fire_trigger':
                    bodyKeys(body, ['triggerId', 'expectedRevision', 'requestId']);
                    {
                        const run = engine.fireTrigger(body.triggerId, { ...common, ...(body.expectedRevision !== undefined ? { expectedRevision: num(body.expectedRevision, 'expectedRevision') } : {}) });
                        writeJson(res, 200, { ok: true, run });
                        return;
                    }
                case 'tick_schedules':
                    bodyKeys(body, ['requestId']);
                    writeJson(res, 200, engine.materializeDueSchedules({ actor }));
                    return;
                case 'set_config':
                    bodyKeys(body, ['config', 'expectedRevision', 'requestId']);
                    writeJson(res, 200, engine.setConfig(requireObject(body.config, 'config'), { ...common, ...(body.expectedRevision !== undefined ? { expectedRevision: num(body.expectedRevision, 'expectedRevision') } : {}) }));
                    return;
                case 'recover':
                    bodyKeys(body, ['requestId']);
                    writeJson(res, 200, engine.recover());
                    return;
                case 'tick':
                    bodyKeys(body, ['workerId', 'leaseMs', 'maxSteps', 'processTriggers', 'requestId']);
                    {
                        const leaseMs = body.leaseMs === undefined ? undefined : num(body.leaseMs, 'leaseMs');
                        const maxSteps = body.maxSteps === undefined ? undefined : num(body.maxSteps, 'maxSteps');
                        const processTriggers = optBool(body.processTriggers, 'processTriggers');
                        writeJson(res, 200, await engine.tick(str(body.workerId, 'workerId'), { ...(leaseMs !== undefined ? { leaseMs } : {}), ...(maxSteps !== undefined ? { maxSteps } : {}), ...(processTriggers !== undefined ? { processTriggers } : {}), actor }));
                        return;
                    }
                default: throw new AutomationError(400, 'unsupported_action', 'unsupported automation action: ' + action);
            }
        }
        catch (error) {
            if (error instanceof RequestBodyError) {
                writeJson(res, error.status, { error: error.message, code: 'invalid_body' });
                return;
            }
            fail(res, error, deps.warn);
        }
    };
}
export function createAutomationRoutes(deps) {
    if (typeof deps !== 'object' || deps === null || typeof deps.getEngine !== 'function' || typeof deps.resolveWorkspace !== 'function' || typeof deps.warn !== 'function')
        throw new TypeError('automation route dependencies are incomplete');
    return [
        { kind: 'exact', path: AUTOMATION_ROUTE_PATHS.state, handler: createAutomationStateRoute(deps) },
        { kind: 'exact', path: AUTOMATION_ROUTE_PATHS.run, handler: createAutomationRunRoute(deps) },
        { kind: 'exact', path: AUTOMATION_ROUTE_PATHS.compare, handler: createAutomationCompareRoute(deps) },
        { kind: 'exact', path: AUTOMATION_ROUTE_PATHS.events, handler: createAutomationEventsRoute(deps) },
        { kind: 'exact', path: AUTOMATION_ROUTE_PATHS.actions, handler: createAutomationActionsRoute(deps) },
    ];
}
export function registerAutomationRoutes(host, deps) {
    const disposers = createAutomationRoutes(deps).map((route) => host.register(route));
    return () => { for (const dispose of disposers.reverse()) {
        try {
            dispose();
        }
        catch { /* best effort */ }
    } };
}
