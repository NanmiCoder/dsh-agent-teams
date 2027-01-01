/** Compare two recorded runs as JSON, a server view, markdown or an export bundle. */
export function fetchReportComparisonRender(sessionId, baselineTeamId, candidateTeamId, format, options = {}) {
    const { signal, fetchImpl, ...rest } = options;
    return requestDashboardJson(reportCompareUrl(sessionId, baselineTeamId, candidateTeamId, rest) + '&format=' + encodeURIComponent(format), { signal, fetchImpl });
}
/** Workspace or cohort scorecards as JSON, a server view, markdown or an export bundle. */
export function fetchScorecardsRender(sessionId, format, options = {}) {
    const { signal, fetchImpl, ...rest } = options;
    return requestDashboardJson(scorecardsUrl(sessionId, rest) + '&format=' + encodeURIComponent(format), { signal, fetchImpl });
}
/**
 * Typed client for AgentTeams v0.5.0 shared workspace, replay exports, template v2,
 * reports, compare and scorecards. Same-origin authenticated host routes; pure module.
 */
import { DASHBOARD_API_BASE, DashboardApiError, buildDashboardUrl, requestDashboardJson } from "./dashboard-api.js";
function qs(path, query) {
    return buildDashboardUrl(DASHBOARD_API_BASE + path, query);
}
export function sharedWorkspaceUrl(sessionId, teamId, query = {}) {
    const { fetchImpl: _f, signal: _s, ...rest } = query;
    return qs('/shared/workspace', { sessionId, teamId, ...rest });
}
export function fetchSharedWorkspace(sessionId, teamId, query = {}) {
    const { fetchImpl, signal } = query;
    return requestDashboardJson(sharedWorkspaceUrl(sessionId, teamId, query), { fetchImpl, signal });
}
export function sharedArtifactsUrl(sessionId, teamId, query = {}) {
    const { fetchImpl: _f, signal: _s, ...rest } = query;
    return qs('/shared/artifacts', { sessionId, teamId, ...rest });
}
export function fetchSharedArtifacts(sessionId, teamId, query = {}) {
    const { fetchImpl, signal } = query;
    return requestDashboardJson(sharedArtifactsUrl(sessionId, teamId, query), { fetchImpl, signal });
}
export function sharedArtifactUrl(sessionId, teamId, artifactId, download = false) {
    return qs('/shared/artifact', { sessionId, teamId, artifactId, download: download ? 1 : undefined });
}
export function fetchSharedArtifact(sessionId, teamId, artifactId, opts = {}) {
    return requestDashboardJson(sharedArtifactUrl(sessionId, teamId, artifactId), opts);
}
/** Raw verified artifact bytes as a same-origin attachment. Caller creates and revokes an object URL. */
export async function fetchSharedArtifactDownload(sessionId, teamId, artifactId, fetchImpl = fetch) {
    const response = await fetchImpl(sharedArtifactUrl(sessionId, teamId, artifactId, true), { method: 'GET', credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) {
        let code = 'download_failed';
        try {
            const body = await response.json();
            if (typeof body.code === 'string')
                code = body.code;
        }
        catch { /* opaque body */ }
        throw new DashboardApiError(code, response.status, 'Artifact download failed');
    }
    const disposition = response.headers.get('content-disposition') ?? '';
    const match = /filename="([^"]+)"/.exec(disposition);
    const fileName = match?.[1] !== undefined && !/[\/\\]|\.\./.test(match[1]) ? match[1] : 'artifact.bin';
    return { blob: await response.blob(), fileName, contentType: response.headers.get('content-type') ?? 'application/octet-stream' };
}
const SHARED_ACTIONS = new Set(['note_add', 'note_edit', 'decision_add', 'decision_edit', 'artifact_add']);
export function runSharedAction(sessionId, teamId, action, fields = {}, opts = {}) {
    if (!SHARED_ACTIONS.has(action) || typeof teamId !== 'string' || teamId.trim() === '')
        return Promise.reject(new DashboardApiError('invalid_request', 400, 'A valid shared action and teamId are required'));
    return requestDashboardJson(DASHBOARD_API_BASE + '/shared/actions', { ...opts, method: 'POST', body: { ...fields, sessionId, teamId, action } });
}
function parseAttachmentName(disposition, fallback) {
    const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    if (star?.[1] !== undefined) {
        try {
            const decoded = decodeURIComponent(star[1]);
            if (decoded !== '' && !/[\/\\]/.test(decoded))
                return decoded;
        }
        catch { /* fall through */ }
    }
    const plain = /filename="([^"]+)"/.exec(disposition);
    if (plain?.[1] !== undefined && !/[\/\\]/.test(plain[1]))
        return plain[1];
    return fallback;
}
async function fetchText(path, opts) {
    const { fetchImpl = fetch, signal, fallbackName } = opts;
    let response;
    try {
        response = await fetchImpl(path, { method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { accept: '*/*' }, ...(signal === undefined ? {} : { signal }) });
    }
    catch (error) {
        if (error?.name === 'AbortError')
            throw error;
        throw new DashboardApiError('network_error', 0, 'Network request failed');
    }
    const text = await response.text();
    if (!response.ok) {
        let code = 'download_failed';
        let message = 'Export failed';
        try {
            const body = JSON.parse(text);
            if (typeof body.code === 'string')
                code = body.code;
            if (typeof body.error === 'string')
                message = body.error;
        }
        catch { /* non JSON */ }
        throw new DashboardApiError(code, response.status, message);
    }
    const ev = response.headers.get('x-agent-teams-replay-events');
    return { text, fileName: parseAttachmentName(response.headers.get('content-disposition') ?? '', fallbackName), contentType: response.headers.get('content-type') ?? 'text/plain; charset=utf-8', ...(ev !== null && ev !== '' ? { events: Number(ev) } : {}), ...(response.headers.get('x-agent-teams-replay-truncated') !== null ? { truncated: response.headers.get('x-agent-teams-replay-truncated') === 'true' } : {}) };
}
export function replayQueryUrl(sessionId, teamId, query = {}) {
    const { kinds, q: text, from, to, taskId, member, limit, offset, format } = query;
    return qs('/shared/replay', { sessionId, teamId, format: format !== undefined && format !== 'page' ? format : undefined, kinds: kinds !== undefined && kinds.length > 0 ? kinds.join(',') : undefined, q: text, from, to, taskId, member, limit, offset });
}
export function fetchReplayPage(sessionId, teamId, query = {}) {
    const { fetchImpl, signal } = query;
    const url = replayQueryUrl(sessionId, teamId, { ...query, ...(query.kinds?.length === 0 ? { kinds: undefined } : {}) });
    return requestDashboardJson(url, { fetchImpl, signal });
}
export function fetchReplayExport(sessionId, teamId, format, query = {}) {
    // Exports are complete bounded documents: paging fields are never forwarded, even if an untyped caller supplies them.
    const { fetchImpl, signal, limit: _limit, offset: _offset, ...filters } = query;
    const url = replayQueryUrl(sessionId, teamId, { ...filters, ...(filters.kinds?.length === 0 ? { kinds: undefined } : {}), format });
    return fetchText(url, { fetchImpl, signal, fallbackName: 'replay.' + (format === 'markdown' ? 'md' : format) });
}
export function reportFormatUrl(sessionId, teamId, format, options = {}) {
    return qs('/reports/report', { sessionId, teamId, format, asOf: options.asOf, branch: options.branch });
}
export function fetchReportView(sessionId, teamId, options = {}) {
    const { signal, fetchImpl, ...rest } = options;
    return requestDashboardJson(reportFormatUrl(sessionId, teamId, 'view', rest), { signal, fetchImpl });
}
export function reportCompareUrl(sessionId, baselineTeamId, candidateTeamId, options = {}) {
    return qs('/reports/compare', { sessionId, baselineTeamId, candidateTeamId, baselineLabel: options.baselineLabel, candidateLabel: options.candidateLabel, asOf: options.asOf });
}
export function fetchReportComparison(sessionId, baselineTeamId, candidateTeamId, options = {}) {
    const { signal, fetchImpl, ...rest } = options;
    return requestDashboardJson(reportCompareUrl(sessionId, baselineTeamId, candidateTeamId, rest), { signal, fetchImpl });
}
export function scorecardsUrl(sessionId, options = {}) {
    return qs('/reports/scorecards', { sessionId, teamIds: options.teamIds !== undefined && options.teamIds.length > 0 ? options.teamIds.join(',') : undefined, minSamples: options.minSamples, asOf: options.asOf });
}
export function fetchScorecards(sessionId, options = {}) {
    const { signal, fetchImpl, ...rest } = options;
    return requestDashboardJson(scorecardsUrl(sessionId, rest), { signal, fetchImpl });
}
/** Fetch a deterministic report rendering or export bundle as JSON. */
export function fetchReportRender(sessionId, teamId, format, opts = {}) {
    return requestDashboardJson(reportFormatUrl(sessionId, teamId, format), opts);
}
export const VARIABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const TEMPLATE_V2_BASE = DASHBOARD_API_BASE + '/templates';
export function templateV2Url(id, suffix) { return TEMPLATE_V2_BASE + '/' + encodeURIComponent(id) + (suffix === '' ? '' : '/' + suffix); }
export function listTemplatesV2(opts = {}) {
    return requestDashboardJson(TEMPLATE_V2_BASE, opts);
}
export async function getTemplateV2(id, opts = {}) {
    const body = await requestDashboardJson(templateV2Url(id, ''), opts);
    return body.template;
}
export async function previewTemplateV2(id, variables, opts = {}) {
    const body = await requestDashboardJson(templateV2Url(id, 'preview'), { ...opts, method: 'POST', body: { variables } });
    return body.preview;
}
export async function dryRunTemplateV2(id, options = {}, opts = {}) {
    const { variables, modelRates, assumptions, signal, fetchImpl } = options;
    const body = {};
    if (variables !== undefined)
        body.variables = variables;
    if (modelRates !== undefined)
        body.modelRates = modelRates;
    if (assumptions !== undefined)
        body.assumptions = assumptions;
    const result = await requestDashboardJson(templateV2Url(id, 'dry-run'), { ...opts, ...(signal === undefined ? {} : { signal }), ...(fetchImpl === undefined ? {} : { fetchImpl }), method: 'POST', body });
    return result.estimate;
}
export async function listTemplateRevisionsV2(id, opts = {}) {
    const body = await requestDashboardJson(templateV2Url(id, 'revisions'), opts);
    return body.revisions;
}
export async function getTemplateRevisionV2(id, version, opts = {}) {
    const body = await requestDashboardJson(templateV2Url(id, 'revisions/' + String(version)), opts);
    return body.revision;
}
export async function diffTemplateRevisionsV2(id, from, to, opts = {}) {
    const body = await requestDashboardJson(templateV2Url(id, 'diff') + '?from=' + encodeURIComponent(String(from)) + '&to=' + encodeURIComponent(String(to)), opts);
    return body.diff;
}
export async function exportTemplatePackageV2(id, opts = {}) {
    const body = await requestDashboardJson(templateV2Url(id, 'export'), opts);
    return body.package;
}
export async function importTemplatePackageV2(pkg, options = {}, opts = {}) {
    const body = { package: pkg };
    if (options.onCollision !== undefined)
        body.onCollision = options.onCollision;
    if (options.name !== undefined && options.name.trim() !== '')
        body.name = options.name.trim();
    if (options.id !== undefined && options.id.trim() !== '')
        body.id = options.id.trim();
    const result = await requestDashboardJson(TEMPLATE_V2_BASE + '/import', { ...opts, method: 'POST', body });
    return result.result;
}
export async function rollbackTemplateV2(id, version, note, opts = {}) {
    const body = { version };
    if (note !== undefined && note.trim() !== '')
        body.note = note.trim();
    const result = await requestDashboardJson(templateV2Url(id, 'rollback'), { ...opts, method: 'POST', body });
    return result.template;
}
/** Create a new custom template from an immutable historical revision (engine create; no history is copied). */
export async function cloneTemplateRevisionV2(id, version, options, opts = {}) {
    const name = options.name.trim();
    if (name === '')
        return Promise.reject(new DashboardApiError('invalid', 400, 'A clone name is required'));
    const revision = await getTemplateRevisionV2(id, version, opts);
    const body = { ...revision.definition, name };
    if (options.id !== undefined && options.id.trim() !== '')
        body.id = options.id.trim();
    const result = await requestDashboardJson(TEMPLATE_V2_BASE, { ...opts, method: 'POST', body });
    return result.template;
}
/** Full replacement of a custom template (server validates the schema, graph and checkpoints). */
export async function saveTemplateV2(id, name, definition, opts = {}) {
    const body = { ...definition, name };
    if (id !== undefined && id.trim() !== '')
        body.id = id.trim();
    const path = id !== undefined && id.trim() !== '' ? templateV2Url(id.trim(), '') : TEMPLATE_V2_BASE;
    const result = await requestDashboardJson(path, { ...opts, method: id !== undefined && id.trim() !== '' ? 'PUT' : 'POST', body });
    return result.template;
}
export { DashboardApiError };
