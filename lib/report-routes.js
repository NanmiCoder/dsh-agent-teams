import { sanitizeKey } from "./state.js";
import { TeamReportError } from "./team-reports.js";
import { buildRecordedComparison, buildRecordedRunReport, buildRecordedScorecards, renderReport, REPORT_FORMATS, ReportRuntimeError, } from "./report-runtime.js";
import { listRecordedTeamIds } from "./global-search.js";
export const REPORT_ROUTE_PREFIX = '/plugins/dsh-agent-teams/reports';
export const REPORT_RUN_ROUTE_PATH = REPORT_ROUTE_PREFIX + '/report';
export const REPORT_COMPARE_ROUTE_PATH = REPORT_ROUTE_PREFIX + '/compare';
export const REPORT_SCORECARDS_ROUTE_PATH = REPORT_ROUTE_PREFIX + '/scorecards';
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
class RouteInputError extends Error {
    constructor(message) { super(message); this.name = 'RouteInputError'; }
}
function bad(message) { throw new RouteInputError(message); }
function nowOf(deps) {
    if (typeof deps.now === 'function')
        return deps.now();
    if (typeof deps.now === 'number' && Number.isFinite(deps.now))
        return deps.now;
    return Date.now();
}
function parseQuery(req, allowed) {
    const url = new URL(req.url ?? '/', 'http://x');
    const result = new Map();
    for (const key of new Set(url.searchParams.keys())) {
        if (!allowed.includes(key))
            bad('unexpected query parameter "' + key + '"');
        const values = url.searchParams.getAll(key);
        if (values.length !== 1)
            bad('query parameter "' + key + '" must appear once');
        const value = values[0] ?? '';
        if (Array.from(value).length > 2048 || /[\u0000-\u001f\u007f-\u009f]/.test(value))
            bad('query parameter "' + key + '" is invalid');
        result.set(key, value);
    }
    return result;
}
function required(query, key, max = 256) {
    const value = (query.get(key) ?? '').trim();
    if (value === '')
        bad(key + ' is required');
    if (Array.from(value).length > max)
        bad(key + ' is too long');
    return value;
}
function optionalFormat(query) {
    const raw = query.get('format') ?? 'json';
    if (!REPORT_FORMATS.includes(raw))
        bad('format must be one of ' + REPORT_FORMATS.join(', '));
    return raw;
}
function optionalInteger(query, key, min, max) {
    const raw = query.get(key);
    if (raw === undefined)
        return undefined;
    if (!/^\d+$/.test(raw))
        bad(key + ' must be a non-negative integer');
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max)
        bad(key + ' must be an integer from ' + min + ' to ' + max);
    return value;
}
function optionalLabel(query, key) {
    const raw = query.get(key);
    if (raw === undefined)
        return undefined;
    const value = raw.trim();
    if (value === '')
        bad(key + ' must not be empty');
    if (Array.from(value).length > 120)
        bad(key + ' must be at most 120 characters');
    return value;
}
function teamIdParam(value, key) {
    const id = value.trim().toLowerCase();
    if (id.length > 80 || sanitizeKey(id) !== id || ['archive', 'traces', 'worktrees', 'insights', 'security-secrets', 'trash', 'purging'].includes(id))
        bad(key + ' is not a valid team id');
    return id;
}
function sendError(res, error, deps) {
    if (error instanceof RouteInputError) {
        writeJson(res, 400, { error: error.message, code: 'invalid_request' });
        return;
    }
    if (error instanceof ReportRuntimeError) {
        writeJson(res, error.status, { error: error.message, code: error.code });
        return;
    }
    if (error instanceof TeamReportError) {
        writeJson(res, error.code === 'limit' ? 422 : 400, { error: error.message, code: 'report_' + error.code, ...(error.path === undefined ? {} : { path: error.path }) });
        return;
    }
    const message = error instanceof Error ? error.message : String(error);
    deps.warn('agent-teams: report route failed: ' + message);
    writeJson(res, 500, { error: 'report request failed', code: 'internal_error' });
}
export function createReportRunRoute(deps) {
    return async (req, res, peer) => {
        if (!authorize(res, peer))
            return;
        if (req.method !== 'GET') {
            writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'GET' });
            return;
        }
        try {
            const query = parseQuery(req, ['sessionId', 'teamId', 'format', 'asOf', 'branch']);
            const sessionId = required(query, 'sessionId');
            const teamId = teamIdParam(required(query, 'teamId', 80), 'teamId');
            const format = optionalFormat(query);
            const asOf = optionalInteger(query, 'asOf', 0, Number.MAX_SAFE_INTEGER);
            const rawBranch = query.get('branch')?.trim();
            if (query.has('branch') && (rawBranch === undefined || rawBranch === ''))
                bad('branch must not be empty');
            if (rawBranch !== undefined && Array.from(rawBranch).length > 512)
                bad('branch is too long');
            const target = await deps.resolveWorkspace(sessionId);
            if (target === undefined) {
                writeJson(res, 404, { error: 'workspace not found for this session', code: 'workspace_not_found' });
                return;
            }
            const atMs = asOf ?? nowOf(deps);
            const usageReport = deps.usageReport === undefined ? undefined : await deps.usageReport(target.stateRoot, atMs);
            const options = { now: atMs, ...(usageReport === undefined ? {} : { usageReport }), ...(rawBranch === undefined ? {} : { branch: rawBranch }) };
            const built = await buildRecordedRunReport(target.stateRoot, teamId, options);
            writeJson(res, 200, { ok: true, teamId, lifecycleState: built.lifecycleState, ...renderReport(built.report, format) });
        }
        catch (error) {
            sendError(res, error, deps);
        }
    };
}
export function createReportCompareRoute(deps) {
    return async (req, res, peer) => {
        if (!authorize(res, peer))
            return;
        if (req.method !== 'GET') {
            writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'GET' });
            return;
        }
        try {
            const query = parseQuery(req, ['sessionId', 'baselineTeamId', 'candidateTeamId', 'baselineLabel', 'candidateLabel', 'format', 'asOf']);
            const sessionId = required(query, 'sessionId');
            const baselineTeamId = teamIdParam(required(query, 'baselineTeamId', 80), 'baselineTeamId');
            const candidateTeamId = teamIdParam(required(query, 'candidateTeamId', 80), 'candidateTeamId');
            const baselineLabel = optionalLabel(query, 'baselineLabel');
            const candidateLabel = optionalLabel(query, 'candidateLabel');
            const format = optionalFormat(query);
            const asOf = optionalInteger(query, 'asOf', 0, Number.MAX_SAFE_INTEGER);
            const target = await deps.resolveWorkspace(sessionId);
            if (target === undefined) {
                writeJson(res, 404, { error: 'workspace not found for this session', code: 'workspace_not_found' });
                return;
            }
            const atMs = asOf ?? nowOf(deps);
            const usageReport = deps.usageReport === undefined ? undefined : await deps.usageReport(target.stateRoot, atMs);
            const built = await buildRecordedComparison(target.stateRoot, baselineTeamId, candidateTeamId, {
                now: atMs, ...(usageReport === undefined ? {} : { usageReport }),
                ...(baselineLabel === undefined ? {} : { baselineLabel }), ...(candidateLabel === undefined ? {} : { candidateLabel }),
            });
            writeJson(res, 200, {
                ok: true, baselineTeamId, candidateTeamId,
                baselineLifecycleState: built.baseline.lifecycleState, candidateLifecycleState: built.candidate.lifecycleState,
                baselineDigest: built.baseline.digest, candidateDigest: built.candidate.digest,
                ...renderReport(built.comparison, format),
            });
        }
        catch (error) {
            sendError(res, error, deps);
        }
    };
}
export function createReportScorecardsRoute(deps) {
    return async (req, res, peer) => {
        if (!authorize(res, peer))
            return;
        if (req.method !== 'GET') {
            writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'GET' });
            return;
        }
        try {
            const query = parseQuery(req, ['sessionId', 'teamIds', 'minSamples', 'format', 'asOf']);
            const sessionId = required(query, 'sessionId');
            const format = optionalFormat(query);
            const asOf = optionalInteger(query, 'asOf', 0, Number.MAX_SAFE_INTEGER);
            const minSamples = optionalInteger(query, 'minSamples', 1, 100000);
            const rawIds = query.get('teamIds');
            let teamIds;
            if (rawIds === undefined)
                teamIds = [];
            else {
                const parts = rawIds.split(',');
                if (parts.length > 500)
                    bad('teamIds accepts at most 500 teams');
                teamIds = parts.map(part => teamIdParam(part, 'teamIds'));
                if (teamIds.length === 0)
                    bad('teamIds must not be empty');
            }
            const target = await deps.resolveWorkspace(sessionId);
            if (target === undefined) {
                writeJson(res, 404, { error: 'workspace not found for this session', code: 'workspace_not_found' });
                return;
            }
            let selectedByWorkspace = false;
            let discoveryTruncated = false;
            if (rawIds === undefined) {
                const listed = await listRecordedTeamIds(target.stateRoot);
                teamIds = listed.teamIds;
                discoveryTruncated = listed.truncated;
                selectedByWorkspace = true;
            }
            const atMs = asOf ?? nowOf(deps);
            const usageReport = deps.usageReport === undefined ? undefined : await deps.usageReport(target.stateRoot, atMs);
            const built = await buildRecordedScorecards(target.stateRoot, teamIds, {
                now: atMs, ...(usageReport === undefined ? {} : { usageReport }), ...(minSamples === undefined ? {} : { minSamples }),
            });
            writeJson(res, 200, {
                ok: true, teamIds, selectedByWorkspace, discoveryTruncated,
                lifecycleStates: Object.fromEntries(built.reports.map(item => [item.report.run.id, item.lifecycleState])),
                ...renderReport(built.scorecards, format),
            });
        }
        catch (error) {
            sendError(res, error, deps);
        }
    };
}
export function createReportRoutes(deps) {
    return [
        { kind: 'exact', path: REPORT_RUN_ROUTE_PATH, handler: createReportRunRoute(deps) },
        { kind: 'exact', path: REPORT_COMPARE_ROUTE_PATH, handler: createReportCompareRoute(deps) },
        { kind: 'exact', path: REPORT_SCORECARDS_ROUTE_PATH, handler: createReportScorecardsRoute(deps) },
    ];
}
/** Register the authenticated report routes on a WebRouteHost; returns a disposer. */
export function registerReportRoutes(host, deps) {
    const disposers = createReportRoutes(deps).map(route => host.register(route));
    return () => { for (const dispose of disposers.splice(0))
        dispose(); };
}
