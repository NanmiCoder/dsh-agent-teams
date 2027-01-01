import { readJsonRequest, RequestBodyError } from "./web-routes.js";
import { classifySideEffect, RECOVERY_ROLLBACK_CONFIRMATION, RecoveryIntegrationError, } from "./recovery-hooks.js";
import { SIDE_EFFECT_RECOVERY_BOUNDARY } from "./side-effect-journal.js";
export const RECOVERY_ROUTE_PATH = '/plugins/dsh-agent-teams/recovery';
const MAX_BODY_BYTES = 64 * 1024;
function writeJson(res, status, body, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
}
function errorStatus(error) {
    if (error instanceof RecoveryIntegrationError) {
        if (error.code === 'invalid_request' || error.code === 'invalid_team_id')
            return { status: 400, code: error.code };
        if (error.code === 'worktree_not_found')
            return { status: 404, code: error.code };
        return { status: 409, code: error.code };
    }
    if (error instanceof Error && error.name === 'SideEffectJournalError') {
        const rawCode = error.code;
        const code = typeof rawCode === 'string' ? rawCode : 'journal_error';
        if (code === 'journal_stale' || code === 'journal_corrupt')
            return { status: 409, code };
        if (code === 'invalid_receipt_id' || code === 'invalid_target' || code === 'invalid_options')
            return { status: 400, code };
        return { status: 422, code };
    }
    return { status: 500, code: 'internal_error' };
}
function readQueryTarget(req) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const keys = [...url.searchParams.keys()];
    // Repeated parameters are ambiguous: each target parameter must appear at most once.
    if (keys.some(key => key !== 'sessionId' && key !== 'teamId' && key !== 'worktreeId') || new Set(keys).size !== keys.length)
        return undefined;
    const sessionId = (url.searchParams.get('sessionId') ?? '').trim();
    const teamId = (url.searchParams.get('teamId') ?? '').trim();
    if (sessionId === '' || teamId === '' || sessionId.length > 256 || teamId.length > 256)
        return undefined;
    const rawWorktree = url.searchParams.get('worktreeId');
    if (rawWorktree === null)
        return { sessionId, teamId };
    const worktreeId = rawWorktree.trim();
    if (worktreeId === '' || worktreeId.length > 128)
        return undefined;
    return { sessionId, teamId, worktreeId };
}
export function createRecoveryRoute(deps) {
    return async (req, res, peer) => {
        try {
            if (peer?.signal?.aborted === true) {
                writeJson(res, 401, { error: 'unauthorized', code: 'unauthorized' });
                return;
            }
            if (peer?.principal?.kind !== undefined && peer.principal.kind !== 'owner') {
                writeJson(res, 403, { error: 'forbidden', code: 'forbidden' });
                return;
            }
            if (req.method === 'GET') {
                const query = readQueryTarget(req);
                if (query === undefined) {
                    writeJson(res, 400, { error: 'sessionId and teamId are required query parameters; only worktreeId is additionally accepted', code: 'invalid_request' });
                    return;
                }
                const target = await deps.resolveTeamTarget(query.sessionId, query.teamId);
                if (target === undefined) {
                    writeJson(res, 404, { error: 'team not found for this captain', code: 'team_not_found' });
                    return;
                }
                let snapshot;
                try {
                    snapshot = await deps.recovery.recoverySnapshot({ stateRoot: target.stateRoot, workspace: target.workspace, teamId: query.teamId, ...(query.worktreeId === undefined ? {} : { worktreeId: query.worktreeId }) });
                }
                catch (error) {
                    if (error instanceof RecoveryIntegrationError && error.code === 'invalid_team_id') {
                        writeJson(res, 400, { error: error.message, code: error.code });
                        return;
                    }
                    throw error;
                }
                writeJson(res, 200, snapshot);
                return;
            }
            if (req.method !== 'POST') {
                writeJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'GET, POST' });
                return;
            }
            let payload;
            try {
                payload = await readJsonRequest(req, MAX_BODY_BYTES);
            }
            catch (error) {
                writeJson(res, error instanceof RequestBodyError ? error.status : 400, { error: error instanceof Error ? error.message : 'invalid request body', code: 'invalid_request' });
                return;
            }
            const allowedBodyKeys = new Set(['action', 'confirm', 'receiptIds', 'force', 'surface', 'sessionId', 'teamId', 'worktreeId']);
            const unexpected = Object.keys(payload).filter(key => !allowedBodyKeys.has(key));
            if (unexpected.length > 0) {
                writeJson(res, 400, { error: 'unexpected request field: ' + unexpected.join(', '), code: 'invalid_request' });
                return;
            }
            // Target identification: query parameters (GET-style) or body fields (operations-style), never conflicting.
            const query = readQueryTarget(req);
            const hasQueryParams = new URL(req.url ?? '/', 'http://localhost').search !== '';
            if (hasQueryParams && query === undefined) {
                writeJson(res, 400, { error: 'sessionId and teamId are required query parameters; only worktreeId is additionally accepted', code: 'invalid_request' });
                return;
            }
            const bodySession = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
            const bodyTeam = typeof payload.teamId === 'string' ? payload.teamId.trim() : '';
            if (payload.sessionId !== undefined && typeof payload.sessionId !== 'string') {
                writeJson(res, 400, { error: 'sessionId must be a string', code: 'invalid_request' });
                return;
            }
            if (payload.teamId !== undefined && typeof payload.teamId !== 'string') {
                writeJson(res, 400, { error: 'teamId must be a string', code: 'invalid_request' });
                return;
            }
            if (payload.worktreeId !== undefined && (typeof payload.worktreeId !== 'string' || payload.worktreeId.trim() === '' || payload.worktreeId.length > 128)) {
                writeJson(res, 400, { error: 'worktreeId must be a non-empty string of at most 128 characters', code: 'invalid_request' });
                return;
            }
            const bodyWorktree = typeof payload.worktreeId === 'string' ? payload.worktreeId.trim() : undefined;
            if (bodyWorktree !== undefined && query?.worktreeId !== undefined && bodyWorktree !== query.worktreeId) {
                writeJson(res, 400, { error: 'body and query worktreeId disagree', code: 'invalid_request' });
                return;
            }
            const worktreeId = query?.worktreeId ?? bodyWorktree;
            const sessionId = query?.sessionId ?? bodySession;
            const teamId = query?.teamId ?? bodyTeam;
            if (query !== undefined && ((bodySession !== '' && bodySession !== query.sessionId) || (bodyTeam !== '' && bodyTeam !== query.teamId))) {
                writeJson(res, 400, { error: 'body and query target disagree', code: 'invalid_request' });
                return;
            }
            if (sessionId === '' || teamId === '' || sessionId.length > 256 || teamId.length > 256) {
                writeJson(res, 400, { error: 'sessionId and teamId are required', code: 'invalid_request' });
                return;
            }
            if (payload.action !== 'rollback') {
                writeJson(res, 400, { error: 'action must be rollback', code: 'invalid_request' });
                return;
            }
            // Explicit confirmation is mandatory. A bare default or omitted field never rolls back.
            if (payload.confirm !== true && payload.confirm !== RECOVERY_ROLLBACK_CONFIRMATION) {
                writeJson(res, 400, { error: `explicit confirmation is required: send confirm: true or confirm: "${RECOVERY_ROLLBACK_CONFIRMATION}"`, code: 'confirmation_required', boundary: SIDE_EFFECT_RECOVERY_BOUNDARY });
                return;
            }
            if (payload.surface !== undefined) {
                if (typeof payload.surface !== 'string') {
                    writeJson(res, 400, { error: 'surface must be a string', code: 'invalid_request' });
                    return;
                }
                const classification = classifySideEffect(payload.surface);
                if (!classification.tracked || !classification.reversible || classification.surface !== 'filesystem') {
                    writeJson(res, 422, { error: `rollback is unavailable for ${classification.surface} effects: ${classification.reason}`, code: 'effect_not_reversible', classification, boundary: SIDE_EFFECT_RECOVERY_BOUNDARY });
                    return;
                }
            }
            const force = payload.force;
            if (force !== undefined && typeof force !== 'boolean') {
                writeJson(res, 400, { error: 'force must be a boolean', code: 'invalid_request' });
                return;
            }
            const receiptIds = payload.receiptIds;
            if (!Array.isArray(receiptIds) || receiptIds.length === 0 || receiptIds.length > 64 || receiptIds.some(id => typeof id !== 'string')) {
                writeJson(res, 400, { error: 'receiptIds must be a non-empty array of at most 64 receipt id strings', code: 'invalid_request' });
                return;
            }
            const ids = receiptIds;
            const target = await deps.resolveTeamTarget(sessionId, teamId);
            if (target === undefined) {
                writeJson(res, 404, { error: 'team not found for this captain', code: 'team_not_found' });
                return;
            }
            let result;
            try {
                result = await deps.recovery.rollback({ stateRoot: target.stateRoot, workspace: target.workspace, teamId, receiptIds: ids, ...(force === undefined ? {} : { force }), ...(worktreeId === undefined ? {} : { worktreeId }) });
            }
            catch (error) {
                if (error instanceof RecoveryIntegrationError) {
                    writeJson(res, errorStatus(error).status, { error: error.message, code: error.code, boundary: SIDE_EFFECT_RECOVERY_BOUNDARY });
                    return;
                }
                throw error;
            }
            if (result.ok)
                writeJson(res, 200, result);
            else if (result.status === 'not_found')
                writeJson(res, 404, { error: result.error ?? 'receipt not found', code: result.code ?? 'receipt_not_found', ...result });
            else
                writeJson(res, 409, { error: result.error ?? 'rollback refused', code: result.code ?? 'rollback_refused', ...result });
        }
        catch (error) {
            const mapped = errorStatus(error);
            if (mapped.code === 'internal_error')
                deps.warn('agent-teams: recovery request failed: ' + (error instanceof Error ? error.message : String(error)));
            writeJson(res, mapped.status, { error: mapped.code === 'internal_error' ? 'recovery request failed' : error instanceof Error ? error.message : String(error), code: mapped.code });
        }
    };
}
