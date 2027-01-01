/** Authenticated, team-scoped read-only insights plus an explicit checksummed archive action. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { InsightsError, InsightsStore } from "./team-insights.js";
import { readArchivedTeam, readTeam } from "./state.js";
import { readJsonRequest, RequestBodyError } from "./web-routes.js";
export const INSIGHTS_ROUTE_PATH = '/plugins/dsh-agent-teams/insights';
const MAX_ID = 256;
const MAX_MIN_SAMPLES = 1_000_000;
function writeJson(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
}
function ownerPrincipal(peer) {
    if (peer === undefined)
        return 'ok';
    if (peer.signal?.aborted === true)
        return 'aborted';
    return peer.principal?.kind === undefined || peer.principal.kind === 'owner' ? 'ok' : 'forbidden';
}
/** Per-team directory prevents one team's stored report from being served under another team's scope. */
export function insightsStoreDir(stateRoot, teamId) {
    const key = createHash('sha256').update('agent-teams-insights-team-v1\u0000' + teamId).digest('hex').slice(0, 32);
    return join(stateRoot, 'insights', 'team-' + key);
}
export function insightsErrorResponse(error) {
    if (error instanceof InsightsError) {
        if (error.code === 'invalid_input' || error.code === 'invalid_config')
            return { status: 400, code: 'insights_' + error.code, message: 'insights input or configuration was rejected' };
        if (error.code === 'lock_timeout')
            return { status: 503, code: 'insights_lock_timeout', message: 'the insights archive is busy; try again' };
        return { status: 409, code: 'insights_corrupt_store', message: 'the stored insights archive failed its integrity check' };
    }
    return { status: 500, code: 'internal_error', message: 'insights request failed' };
}
function minSamplesValue(value, blank, fromQuery = false) {
    if (blank)
        return undefined;
    // URLSearchParams always yields strings; accept only canonical positive decimal integers from a GET query.
    const numeric = fromQuery && typeof value === 'string' ? (/^[1-9][0-9]{0,6}$/.test(value) ? Number(value) : null) : value;
    if (typeof numeric !== 'number' || !Number.isSafeInteger(numeric) || numeric < 1 || numeric > MAX_MIN_SAMPLES)
        return null;
    return numeric;
}
export function createInsightsRoute(deps) {
    return async (req, res, peer) => {
        try {
            const auth = ownerPrincipal(peer);
            if (auth !== 'ok') {
                writeJson(res, auth === 'aborted' ? 401 : 403, { error: auth === 'aborted' ? 'unauthorized' : 'forbidden', code: 'unauthorized' });
                return;
            }
            if (req.method === 'GET') {
                const url = new URL(req.url ?? '/', 'http://localhost');
                const allowed = ['sessionId', 'teamId', 'view', 'minSamples'];
                if ([...url.searchParams.keys()].some(key => !allowed.includes(key))) {
                    writeJson(res, 400, { error: 'unexpected query parameter', code: 'invalid_request' });
                    return;
                }
                const sessionId = (url.searchParams.get('sessionId') ?? '').trim();
                const teamId = (url.searchParams.get('teamId') ?? '').trim();
                if (sessionId === '' || teamId === '' || sessionId.length > MAX_ID || teamId.length > MAX_ID) {
                    writeJson(res, 400, { error: 'sessionId and teamId are required', code: 'invalid_request' });
                    return;
                }
                const view = url.searchParams.get('view') ?? 'current';
                if (view !== 'current' && view !== 'stored') {
                    writeJson(res, 400, { error: 'view must be current or stored', code: 'invalid_request' });
                    return;
                }
                const rawMin = url.searchParams.get('minSamples');
                const minSamples = minSamplesValue(rawMin, rawMin === null, true);
                if (minSamples === null) {
                    writeJson(res, 400, { error: 'minSamples must be a positive integer of at most 1000000', code: 'invalid_request' });
                    return;
                }
                const target = await deps.resolveTeamTarget(sessionId, teamId);
                if (target === undefined) {
                    writeJson(res, 404, { error: 'team not found for this captain', code: 'team_not_found' });
                    return;
                }
                if (view === 'stored') {
                    if (minSamples !== undefined) {
                        writeJson(res, 400, { error: 'minSamples applies only to the current view', code: 'invalid_request' });
                        return;
                    }
                    const record = await new InsightsStore({ dir: insightsStoreDir(target.stateRoot, teamId) }).readRecord();
                    if (record === null) {
                        writeJson(res, 404, { error: 'no archived insights report exists for this team', code: 'insights_not_saved' });
                        return;
                    }
                    writeJson(res, 200, { schema: 'agent-teams-insights-stored', version: 1, teamId, readOnly: true, advisoryOnly: true, record });
                    return;
                }
                const live = await readTeam(target.stateRoot, teamId);
                const archived = live === undefined;
                const team = live ?? await readArchivedTeam(target.stateRoot, teamId);
                if (team === undefined) {
                    writeJson(res, 404, { error: 'team not found for this captain', code: 'team_not_found' });
                    return;
                }
                const result = await deps.observability.buildInsights(target.stateRoot, { snapshots: [archived ? { team, archived: true } : team], teamIds: [teamId], ...minSamples === undefined ? {} : { minSamples } });
                writeJson(res, 200, { schema: 'agent-teams-insights-response', version: 1, generatedAtMs: result.report.generatedAtMs, teamId, archived, readOnly: true, advisoryOnly: true, ...result });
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
            const unknown = Object.keys(payload).filter(key => !['sessionId', 'teamId', 'action', 'minSamples'].includes(key));
            if (unknown.length > 0) {
                writeJson(res, 400, { error: 'unexpected field: ' + unknown.join(', '), code: 'invalid_request' });
                return;
            }
            const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
            const teamId = typeof payload.teamId === 'string' ? payload.teamId.trim() : '';
            if (sessionId === '' || teamId === '' || sessionId.length > MAX_ID || teamId.length > MAX_ID) {
                writeJson(res, 400, { error: 'sessionId and teamId are required', code: 'invalid_request' });
                return;
            }
            if (payload.action !== 'snapshot') {
                writeJson(res, 400, { error: 'action must be snapshot', code: 'invalid_request' });
                return;
            }
            const minSamples = minSamplesValue(payload.minSamples, payload.minSamples === undefined);
            if (minSamples === null) {
                writeJson(res, 400, { error: 'minSamples must be a positive integer of at most 1000000', code: 'invalid_request' });
                return;
            }
            const target = await deps.resolveTeamTarget(sessionId, teamId);
            if (target === undefined) {
                writeJson(res, 404, { error: 'team not found for this captain', code: 'team_not_found' });
                return;
            }
            const live = await readTeam(target.stateRoot, teamId);
            const archived = live === undefined;
            const team = live ?? await readArchivedTeam(target.stateRoot, teamId);
            if (team === undefined) {
                writeJson(res, 404, { error: 'team not found for this captain', code: 'team_not_found' });
                return;
            }
            const result = await deps.observability.buildInsights(target.stateRoot, { snapshots: [archived ? { team, archived: true } : team], teamIds: [teamId], ...minSamples === undefined ? {} : { minSamples } });
            // Only this explicit archival action writes: a checksummed report in the dedicated insights store, never team/trace/ledger state.
            const saved = await new InsightsStore({ dir: insightsStoreDir(target.stateRoot, teamId) }).save(result.report, result.report.generatedAtMs);
            writeJson(res, 200, { ok: true, schema: 'agent-teams-insights-snapshot', version: 1, teamId, archived, readOnlySource: true, advisoryOnly: true, revision: saved.revision, savedAtMs: saved.savedAtMs, digest: saved.digest, bytes: saved.bytes, evidence: result.evidence });
        }
        catch (error) {
            const mapped = insightsErrorResponse(error);
            if (mapped.status === 500)
                deps.warn('agent-teams: insights request failed (' + mapped.code + ')');
            writeJson(res, mapped.status, { error: mapped.message, code: mapped.code });
        }
    };
}
