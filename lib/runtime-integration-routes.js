import { resolve } from 'node:path';
import { readJsonRequest, RequestBodyError } from "./web-routes.js";
import { RuntimeIntegration, IntegrationError, integrationErrorPayload } from "./integration-runtime.js";
export const INTEGRATION_ROUTE_PREFIX = '/plugins/dsh-agent-teams/integration';
export const INTEGRATION_ACTIONS_PATH = INTEGRATION_ROUTE_PREFIX + '/actions';
const MAX_BODY_BYTES = 256 * 1024;
const ALIASES = { teamId: 'team_id', leaseId: 'lease_id', agentId: 'agent_id', trustedHead: 'trusted_head', projectId: 'project_id', memberId: 'member_id', requestTokens: 'request_tokens', atMs: 'at_ms', eventType: 'event_type', eventData: 'event_data', requestId: 'request_id', runId: 'run_id', eventsAfterSeq: 'events_after_seq', alertId: 'alert_id', stepId: 'step_id', graceMs: 'grace_ms', forceDigest: 'force_digest', stallAfterMs: 'stall_after_ms', trusted_head: 'trusted_head' };
function writeJson(res, status, body, headers = {}) { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }); res.end(JSON.stringify(body)); }
function authorize(peer) {
    if (peer?.signal?.aborted === true)
        return { status: 401, body: { error: 'unauthorized', code: 'unauthorized' } };
    const kind = peer?.principal?.kind;
    if (kind !== undefined && kind !== 'owner')
        return { status: 403, body: { error: 'forbidden', code: 'forbidden' } };
    return undefined;
}
function normalizeBody(body) {
    const raw = {};
    for (const key of Object.keys(body)) {
        if (key === 'sessionId' || key === 'action')
            continue;
        const name = ALIASES[key] ?? key;
        if (Object.prototype.hasOwnProperty.call(raw, name))
            throw new IntegrationError(400, 'invalid_request', 'duplicate field ' + name);
        raw[name] = body[key];
    }
    return raw;
}
export function createIntegrationActionsRoute(deps) {
    return async (req, res, peer) => {
        if (req.method !== 'POST') {
            writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'POST' });
            return;
        }
        const denied = authorize(peer);
        if (denied !== undefined) {
            writeJson(res, denied.status, denied.body);
            return;
        }
        try {
            const url = req.url ?? '';
            const query = url.indexOf('?');
            if (query >= 0 && query < url.length - 1)
                throw new IntegrationError(400, 'invalid_request', 'actions do not accept query parameters');
            const body = await readJsonRequest(req, MAX_BODY_BYTES);
            if (typeof body['sessionId'] !== 'string' || body['sessionId'].trim() === '')
                throw new IntegrationError(400, 'invalid_request', 'sessionId is required');
            if (typeof body['action'] !== 'string' || body['action'].trim() === '')
                throw new IntegrationError(400, 'invalid_request', 'action is required');
            const sessionId = body['sessionId'];
            const action = body['action'];
            const raw = normalizeBody(body);
            const target = await deps.resolveWorkspace(sessionId);
            if (target === undefined)
                throw new IntegrationError(404, 'not_found', 'workspace not found for session');
            const authorizeTeam = async (teamId) => {
                const owned = await deps.resolveTeamTarget(sessionId, teamId);
                if (owned === undefined)
                    throw new IntegrationError(404, 'team_not_found', 'team was not found for this owner session');
                if (resolve(owned.stateRoot) !== resolve(target.stateRoot))
                    throw new IntegrationError(403, 'team_scope_mismatch', 'team does not belong to the workspace resolved for this session');
            };
            const integration = new RuntimeIntegration({ workspace: target.workspace, stateRoot: target.stateRoot, ...(deps.security === undefined ? {} : { security: deps.security }), ...(deps.observability === undefined ? {} : { observability: deps.observability }), ...(deps.now === undefined ? {} : { now: deps.now }), ...(deps.supervisor === undefined ? {} : { supervisor: deps.supervisor }), ...(deps.connector === undefined ? {} : { connector: deps.connector }) });
            const actor = deps.actor ?? 'owner-route';
            let result;
            if (action.startsWith('security_') || action === 'network_set' || action === 'network_clear' || action === 'secret_register' || action === 'secret_issue_lease' || action === 'secret_revoke_lease' || action === 'secret_list_leases' || action === 'emergency_stop' || action === 'emergency_clear' || action === 'audit_export' || action === 'audit_verify') {
                if (action !== 'audit_verify') {
                    if (typeof raw['team_id'] !== 'string' || raw['team_id'].trim() === '')
                        throw new IntegrationError(400, 'invalid_request', 'team_id is required');
                    await authorizeTeam(raw['team_id']);
                }
                result = await integration.security(action, raw, actor);
            }
            else if (action.startsWith('usage_')) {
                if (raw['team_id'] !== undefined) {
                    if (typeof raw['team_id'] !== 'string' || raw['team_id'].trim() === '')
                        throw new IntegrationError(400, 'invalid_request', 'team_id must be a non-empty string');
                    await authorizeTeam(raw['team_id']);
                }
                result = await integration.usage(action, raw);
            }
            else if (action.startsWith('background_')) {
                result = action === 'background_watchdog' ? await (async () => { if (raw['team_id'] !== undefined) {
                    if (typeof raw['team_id'] !== 'string' || raw['team_id'].trim() === '')
                        throw new IntegrationError(400, 'invalid_request', 'team_id must be a non-empty string');
                    await authorizeTeam(raw['team_id']);
                } return integration.watchdog(raw); })() : await integration.background(action, raw, actor, authorizeTeam);
            }
            else if (action === 'github_publications') {
                if (raw['team_id'] !== undefined) {
                    if (typeof raw['team_id'] !== 'string' || raw['team_id'].trim() === '')
                        throw new IntegrationError(400, 'invalid_request', 'team_id must be a non-empty string');
                    await authorizeTeam(raw['team_id']);
                }
                result = integration.githubPublications(raw);
            }
            else
                throw new IntegrationError(400, 'unsupported_action', 'unsupported integration action: ' + action);
            writeJson(res, 200, result);
        }
        catch (error) {
            if (error instanceof RequestBodyError) {
                writeJson(res, error.status, { error: error.message, code: 'invalid_body' });
                return;
            }
            const mapped = integrationErrorPayload(error);
            if (mapped !== undefined) {
                writeJson(res, mapped.status, mapped.body);
                return;
            }
            if (error instanceof Error && typeof error.code === 'string' && !(error instanceof SyntaxError)) {
                deps.warn('agent-teams: integration rejected ' + error.code);
                writeJson(res, 409, { error: error.message, code: error.code });
                return;
            }
            deps.warn('agent-teams: integration request failed: ' + (error instanceof Error ? error.message : String(error)));
            writeJson(res, 500, { error: 'integration request failed', code: 'internal_error' });
        }
    };
}
export function createIntegrationRoutes(deps) {
    if (typeof deps !== 'object' || deps === null || typeof deps.resolveWorkspace !== 'function' || typeof deps.resolveTeamTarget !== 'function' || typeof deps.warn !== 'function')
        throw new TypeError('integration route dependencies are incomplete');
    return [{ kind: 'exact', path: INTEGRATION_ACTIONS_PATH, handler: createIntegrationActionsRoute(deps) }];
}
export function registerIntegrationRoutes(host, deps) {
    const disposers = createIntegrationRoutes(deps).map(route => host.register(route));
    return () => { for (const dispose of disposers.reverse()) {
        try {
            dispose();
        }
        catch { /* best effort */ }
    } };
}
