import { createTemplate, deleteTemplate, duplicateTemplate, getTemplate, listTemplates, TeamTemplateError, updateTemplate, } from "./team-templates.js";
import { readJsonRequest, RequestBodyError } from "./web-routes.js";
/** Prefix shared by every template route. */
export const TEMPLATE_ROUTES_PREFIX = '/plugins/dsh-agent-teams/templates';
function sendJson(res, status, payload, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(payload));
}
function sendTemplateError(res, error, logger) {
    if (error instanceof TeamTemplateError) {
        sendJson(res, error.status, { error: error.message, code: error.code });
        return;
    }
    if (error instanceof RequestBodyError) {
        sendJson(res, error.status, { error: error.message, code: 'invalid_body' });
        return;
    }
    const message = error instanceof Error ? error.message : String(error);
    // Validation failures raised while resolving the template's LLM routes are
    // client-correctable (unknown model, provider/model pairing, size caps).
    logger?.warn('agent-teams: template route failed: ' + message);
    sendJson(res, 400, { error: message, code: 'invalid' });
}
async function readBody(req) {
    return readJsonRequest(req, 1_000_000);
}
/**
 * Register the authenticated template library API on an already-authenticated route host.
 * Every route requires browser authentication (`auth: 'required'` is the default).
 *
 *   GET    /plugins/dsh-agent-teams/templates                     list templates (built-ins first)
 *   POST   /plugins/dsh-agent-teams/templates                     create a custom template from a definition
 *   POST   /plugins/dsh-agent-teams/templates/snapshot            save a led team's exact definition as a template
 *   GET    /plugins/dsh-agent-teams/templates/:id                 read one template
 *   PUT    /plugins/dsh-agent-teams/templates/:id                 replace a custom template (version + 1)
 *   DELETE /plugins/dsh-agent-teams/templates/:id                 delete a custom template
 *   POST   /plugins/dsh-agent-teams/templates/:id/duplicate       copy any template into a new custom template
 *   POST   /plugins/dsh-agent-teams/templates/:id/instantiate     stage a team draft (approval is always required)
 */
export function registerTemplateRoutes(webServer, runtime, deps, logger) {
    const disposers = [];
    disposers.push(webServer.register({
        kind: 'exact',
        path: TEMPLATE_ROUTES_PREFIX,
        handler: async (req, res) => {
            try {
                if (req.method === 'GET') {
                    const templates = await listTemplates(deps.store);
                    sendJson(res, 200, { templates });
                    return;
                }
                if (req.method === 'POST') {
                    const body = await readBody(req);
                    const template = await createTemplate(body, { ...deps.store, source: 'manual' });
                    sendJson(res, 201, { template });
                    return;
                }
                sendJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'GET, POST' });
            }
            catch (error) {
                sendTemplateError(res, error, logger);
            }
        },
    }));
    disposers.push(webServer.register({
        kind: 'prefix',
        // The host matches a prefix as `pathname === prefix || pathname.startsWith(prefix + '/')`.
        // Register the bare prefix (like /assets); a trailing slash here hides every item/action route.
        path: TEMPLATE_ROUTES_PREFIX,
        handler: async (req, res) => {
            try {
                const url = new URL(req.url ?? '/', 'http://x');
                const rawTail = url.pathname.startsWith(TEMPLATE_ROUTES_PREFIX + '/')
                    ? url.pathname.slice(TEMPLATE_ROUTES_PREFIX.length + 1)
                    : '';
                let segments;
                try {
                    segments = rawTail.split('/').filter(part => part !== '').map(part => decodeURIComponent(part));
                }
                catch {
                    sendJson(res, 404, { error: 'template not found', code: 'not_found' });
                    return;
                }
                if (segments.length === 1 && segments[0] === 'snapshot') {
                    if (req.method !== 'POST') {
                        sendJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'POST' });
                        return;
                    }
                    const body = await readBody(req);
                    const sessionId = typeof body['sessionId'] === 'string' ? body['sessionId'].trim() : '';
                    const teamId = typeof body['teamId'] === 'string' ? body['teamId'].trim() : '';
                    if (sessionId === '' || teamId === '') {
                        sendJson(res, 400, { error: 'sessionId and teamId are required', code: 'invalid' });
                        return;
                    }
                    if (body['name'] !== undefined && typeof body['name'] !== 'string') {
                        sendJson(res, 400, { error: 'name must be a string', code: 'invalid' });
                        return;
                    }
                    if (body['goal'] !== undefined && typeof body['goal'] !== 'string') {
                        sendJson(res, 400, { error: 'goal must be a string', code: 'invalid' });
                        return;
                    }
                    const captain = deps.getCaptain(sessionId);
                    if (captain === undefined) {
                        sendJson(res, 409, { error: 'captain session is not attached', code: 'captain_unavailable' });
                        return;
                    }
                    const template = await runtime.snapshotTeamTemplate({
                        captain,
                        teamId,
                        ...typeof body['name'] === 'string' ? { name: body['name'] } : {},
                        ...typeof body['goal'] === 'string' ? { goal: body['goal'] } : {},
                    });
                    sendJson(res, 201, { template });
                    return;
                }
                const id = segments[0];
                if (id === undefined || id === '' || id === 'snapshot' || segments.length > 2) {
                    sendJson(res, 404, { error: 'template route not found', code: 'not_found' });
                    return;
                }
                if (segments.length === 1) {
                    if (req.method === 'GET') {
                        const template = await getTemplate(id, deps.store);
                        if (template === undefined) {
                            sendJson(res, 404, { error: 'template "' + id + '" not found', code: 'not_found' });
                            return;
                        }
                        sendJson(res, 200, { template });
                        return;
                    }
                    if (req.method === 'PUT') {
                        const body = await readBody(req);
                        const template = await updateTemplate(id, body, deps.store);
                        sendJson(res, 200, { template });
                        return;
                    }
                    if (req.method === 'DELETE') {
                        const deleted = await deleteTemplate(id, deps.store);
                        sendJson(res, 200, deleted);
                        return;
                    }
                    sendJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'GET, PUT, DELETE' });
                    return;
                }
                const action = segments[1];
                if (action === 'duplicate') {
                    if (req.method !== 'POST') {
                        sendJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'POST' });
                        return;
                    }
                    const body = await readBody(req);
                    const template = await duplicateTemplate(id, body, deps.store);
                    sendJson(res, 201, { template });
                    return;
                }
                if (action === 'instantiate') {
                    if (req.method !== 'POST') {
                        sendJson(res, 405, { error: 'method not allowed', code: 'method_not_allowed' }, { allow: 'POST' });
                        return;
                    }
                    const body = await readBody(req);
                    if (body['approval'] !== undefined && body['approval'] !== 'required') {
                        sendJson(res, 400, { error: 'templates only produce staged drafts: approval must be "required"', code: 'approval_required' });
                        return;
                    }
                    const sessionId = typeof body['sessionId'] === 'string' ? body['sessionId'].trim() : '';
                    if (sessionId === '') {
                        sendJson(res, 400, { error: 'sessionId is required', code: 'invalid' });
                        return;
                    }
                    if (body['name'] !== undefined && typeof body['name'] !== 'string') {
                        sendJson(res, 400, { error: 'name must be a string', code: 'invalid' });
                        return;
                    }
                    if (body['description'] !== undefined && typeof body['description'] !== 'string') {
                        sendJson(res, 400, { error: 'description must be a string', code: 'invalid' });
                        return;
                    }
                    const captain = deps.getCaptain(sessionId);
                    if (captain === undefined) {
                        sendJson(res, 409, { error: 'captain session is not attached', code: 'captain_unavailable' });
                        return;
                    }
                    const staged = await runtime.stageTeamFromTemplate({
                        captain,
                        templateId: id,
                        ...typeof body['name'] === 'string' ? { name: body['name'] } : {},
                        ...typeof body['description'] === 'string' ? { description: body['description'] } : {},
                    });
                    sendJson(res, 201, {
                        team_id: staged.teamId,
                        team_name: staged.teamName,
                        template_id: staged.templateId,
                        template_version: staged.templateVersion,
                        phase: staged.phase,
                        approval: 'required',
                        members: staged.members,
                        tasks: staged.tasks,
                    });
                    return;
                }
                sendJson(res, 404, { error: 'template route not found', code: 'not_found' });
            }
            catch (error) {
                sendTemplateError(res, error, logger);
            }
        },
    }));
    return () => {
        for (const dispose of disposers.splice(0))
            dispose();
    };
}
