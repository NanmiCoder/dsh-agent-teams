import { defineTool } from '@deepseek-ai/dsh-tools';
import { join } from 'node:path';
import { canonicalTeamWorkspace } from "./workspace-identity.js";
import { archiveTeam, confirmPurge, getRetentionPolicy, getStorageDashboard, getTeamLifecycle, locateLifecycleTeam, previewPurge, recoverPendingPurges, renameTeam, restoreTeam, runRetention, setRetentionPolicy, setTeamPinned, trashTeam, previewRetention, } from "./team-lifecycle.js";
import { addArtifact, addDecision, addNote, buildHandoffSummary, buildReplay, editDecision, editNote, exportReplay, getArtifact, getArtifactPreview, listArtifacts, readArtifactContent, searchWorkspace, SHARED_REPLAY_EXPORT_FORMATS, SHARED_DECISION_STATUSES, } from "./shared-workspace.js";
import { diffTemplateRevisions, dryRunTemplate, exportTemplatePackage, getTemplateRevision, importTemplatePackage, listTemplateRevisions, previewTemplate, rollbackTemplate, TEMPLATE_IMPORT_COLLISION_MODES, } from "./team-templates.js";
import { buildRecordedComparison, buildRecordedRunReport, buildRecordedScorecards, renderReport, REPORT_FORMATS } from "./report-runtime.js";
import { globalSearch, listRecordedTeamIds, GLOBAL_SEARCH_TYPES } from "./global-search.js";
import { RuntimeIntegration, INTEGRATION_ACTIONS } from "./integration-runtime.js";
import { SUPERVISION_ACTIONS, TASK_PRIORITIES } from "./human-supervision.js";
import { AutomationEngine } from "./automation.js";
function requiredString(args, key) {
    const value = args[key];
    if (typeof value !== 'string' || value.trim() === '')
        throw new Error(key + ' is required and must be a non-empty string');
    return value;
}
function optionalString(args, key) {
    const value = args[key];
    if (value === undefined)
        return undefined;
    if (typeof value !== 'string')
        throw new Error(key + ' must be a string');
    return value;
}
function optionalNumber(args, key) {
    const value = args[key];
    if (value === undefined)
        return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value))
        throw new Error(key + ' must be a finite number');
    return value;
}
function optionalBoolean(args, key) {
    const value = args[key];
    if (value === undefined)
        return undefined;
    if (typeof value !== 'boolean')
        throw new Error(key + ' must be a boolean');
    return value;
}
function optionalStringArray(args, key) {
    const value = args[key];
    if (value === undefined)
        return undefined;
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string'))
        throw new Error(key + ' must be an array of strings');
    return value;
}
function optionalPlain(args, key) {
    const value = args[key];
    if (value === undefined)
        return undefined;
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        throw new Error(key + ' must be a plain object');
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null)
        throw new Error(key + ' must be a plain object');
    return value;
}
export function registerSurfaceTools(options) {
    const { ctx, config, runtime } = options;
    const addTool = (name, description, properties, execute) => {
        const raw = {
            name,
            description,
            parameters: properties,
            output: {
                schema: { type: 'object', additionalProperties: true, properties: {} },
                render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
            },
            async execute(args, exec) {
                if (typeof args !== 'object' || args === null || Array.isArray(args))
                    throw new Error(name + ' requires an object of arguments');
                return execute(args, exec);
            },
        };
        const definition = defineTool(raw);
        ctx.tools.register(Object.assign(definition, { environment: 'independent', host: 'independent' }));
    };
    const captainOf = (exec) => {
        if (!exec.agent)
            throw new Error('agent_teams tools require a calling agent (exec.agent was undefined)');
        return exec.agent;
    };
    const rootOf = (captain) => join(canonicalTeamWorkspace(captain.session.header.cwd ?? process.cwd()), config.stateDir);
    const actorOf = (captain) => 'captain:' + captain.id;
    const assertOwned = async (captain, teamId) => {
        const root = rootOf(captain);
        const located = await locateLifecycleTeam(root, teamId);
        if (located === undefined)
            throw new Error('team "' + teamId + '" was not found in live, archived or trash state for this workspace');
        if (located.team.captainSessionId !== captain.id)
            throw new Error('team "' + teamId + '" is not led by the calling session');
        return { root, actor: actorOf(captain) };
    };
    const templateStore = () => ({ ...(config.templateStorePath === undefined ? {} : { path: config.templateStorePath }), maxMembers: config.maxMembers });
    const reportOptionsFor = async (root, args) => {
        const asOf = optionalNumber(args, 'as_of');
        const budget = await runtime.observability.budgetReport(root, asOf);
        const branch = optionalString(args, 'branch');
        return { ...(asOf === undefined ? {} : { now: asOf }), ...(branch === undefined ? {} : { branch }), ...(budget === undefined ? {} : { usageReport: budget.report }) };
    };
    const reportFormat = (args) => {
        const raw = optionalString(args, 'format') ?? 'json';
        if (!REPORT_FORMATS.includes(raw))
            throw new Error('format must be one of ' + REPORT_FORMATS.join(', '));
        return raw;
    };
    addTool('agent_teams_lifecycle', 'Owner-facing team lifecycle for teams this captain leads. Actions: view, rename, pin, unpin, archive, trash, restore, purge_preview, purge_confirm, recover_purges. Archive/trash hide a team without deleting history. Permanent purge only works on a quiescent trashed team: call purge_preview first (returns a short-lived, single-tree-bound token and counts/bytes/paths), then purge_confirm with that token and confirm=true. Active/running teams are refused. Rename keeps the team id. No action touches other workspaces or files outside the team directory.', {
        action: { type: 'string', required: true, enum: ['view', 'rename', 'pin', 'unpin', 'archive', 'trash', 'restore', 'purge_preview', 'purge_confirm', 'recover_purges'], description: 'Lifecycle action.' },
        team_id: { type: 'string', description: 'Team id (required for every action except recover_purges).' },
        name: { type: 'string', description: 'New display name for rename (1..120 characters).' },
        reason: { type: 'string', description: 'Optional short trash reason (max 200 characters); kept in the audit log, not the redacted tombstone.' },
        policy: { type: 'object', additionalProperties: true, description: 'purge_preview only: {keepTemplate?:boolean, keepTombstone?:boolean, auditPolicy?:"retain"|"purge"}. Defaults keep the template and a redacted tombstone and retain audit.' },
        token: { type: 'string', description: 'purge_confirm only: the preview token returned by purge_preview.' },
        confirm: { type: 'boolean', description: 'purge_confirm only: must be true to perform permanent deletion.' },
    }, async (args, exec) => {
        const captain = captainOf(exec);
        const action = requiredString(args, 'action');
        const root = rootOf(captain);
        const actor = actorOf(captain);
        const lifecycleOptions = { actor };
        if (action === 'recover_purges')
            return recoverPendingPurges(root, lifecycleOptions);
        const teamId = requiredString(args, 'team_id');
        const located = await locateLifecycleTeam(root, teamId);
        if (located !== undefined && located.team.captainSessionId !== captain.id)
            throw new Error('team "' + teamId + '" is not led by the calling session');
        if (located === undefined && action !== 'purge_confirm')
            throw new Error('team "' + teamId + '" was not found in live, archived or trash state for this workspace');
        switch (action) {
            case 'view': return getTeamLifecycle(root, teamId, lifecycleOptions);
            case 'rename': return renameTeam(root, teamId, requiredString(args, 'name'), lifecycleOptions);
            case 'pin': return setTeamPinned(root, teamId, true, lifecycleOptions);
            case 'unpin': return setTeamPinned(root, teamId, false, lifecycleOptions);
            case 'archive': return archiveTeam(root, teamId, lifecycleOptions);
            case 'trash': return trashTeam(root, teamId, optionalString(args, 'reason'), lifecycleOptions);
            case 'restore': return restoreTeam(root, teamId, lifecycleOptions);
            case 'purge_preview': return previewPurge(root, teamId, optionalPlain(args, 'policy'), lifecycleOptions);
            case 'purge_confirm': {
                const token = requiredString(args, 'token');
                const confirm = optionalBoolean(args, 'confirm');
                return confirmPurge(root, teamId, { token, ...(confirm === undefined ? {} : { confirm }) }, lifecycleOptions);
            }
            default: throw new Error('unsupported lifecycle action "' + action + '"');
        }
    });
    addTool('agent_teams_retention', 'Trash retention policy for this workspace. Actions: get, set (retention_days 1..3650; presets 7/30/90), preview (read-only candidate selection at the stored or overridden policy), run (dry-run by default; applying requires dry_run=false and confirm=true). Retention only considers unpinned, quiescent, expired trash teams; live and archived teams are never candidates. Active entries are skipped and reported.', {
        action: { type: 'string', required: true, enum: ['get', 'set', 'preview', 'run'], description: 'Retention action.' },
        retention_days: { type: 'number', description: 'Retention period in days (1..3650). Required for set; optional override for preview/run.' },
        dry_run: { type: 'boolean', description: 'run only: defaults true. Set false together with confirm=true to actually purge expired candidates.' },
        confirm: { type: 'boolean', description: 'run only: explicit confirmation for a non-dry run.' },
        policy: { type: 'object', additionalProperties: true, description: 'run only: optional per-run purge policy {keepTemplate?, keepTombstone?, auditPolicy?}.' },
    }, async (args, exec) => {
        const captain = captainOf(exec);
        const action = requiredString(args, 'action');
        const root = rootOf(captain);
        const actor = actorOf(captain);
        const days = optionalNumber(args, 'retention_days');
        switch (action) {
            case 'get': return getRetentionPolicy(root);
            case 'set': {
                if (days === undefined)
                    throw new Error('retention_days is required for action=set');
                return setRetentionPolicy(root, days, { actor });
            }
            case 'preview': return previewRetention(root, { ...(days === undefined ? {} : { retentionDays: days }) }, { actor });
            case 'run': {
                const dryRun = optionalBoolean(args, 'dry_run');
                const confirm = optionalBoolean(args, 'confirm');
                const policy = optionalPlain(args, 'policy');
                return runRetention(root, { dryRun: dryRun !== false, confirm: confirm === true, ...(days === undefined ? {} : { retentionDays: days }), ...(policy === undefined ? {} : { policy }) }, { actor });
            }
            default: throw new Error('unsupported retention action "' + action + '"');
        }
    });
    addTool('agent_teams_storage', 'Read-only storage dashboard for this workspace: live, archived, trash and purging teams with file/directory/byte counts, shared state, template metadata and orphaned directories. Use it before cleanup to understand what occupies space; it never deletes anything.', {}, async (_args, exec) => getStorageDashboard(rootOf(captainOf(exec)), { actor: actorOf(captainOf(exec)) }));
    addTool('agent_teams_notes', 'Shared team workspace notes and decisions. Actions: add_note, edit_note, add_decision, edit_decision, search. Notes/decisions require a live team; edits are optimistic with expected_revision. Search is bounded, read-only and also works for archived/trash teams. Author is recorded from the calling captain. Secrets are redacted by the shared-workspace layer before storage.', {
        action: { type: 'string', required: true, enum: ['add_note', 'edit_note', 'add_decision', 'edit_decision', 'search'], description: 'Workspace action.' },
        team_id: { type: 'string', required: true, description: 'Team id led by this captain.' },
        note_id: { type: 'string', description: 'Note id for edit_note.' },
        decision_id: { type: 'string', description: 'Decision id for edit_decision.' },
        expected_revision: { type: 'number', description: 'Required for edit_note/edit_decision: optimistic revision returned by the last read or mutation.' },
        title: { type: 'string', description: 'Note/decision title for add or edit.' },
        body: { type: 'string', description: 'Note/decision body for add or edit.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional note tags.' },
        task_id: { type: 'string', description: 'Optional related task id (also a filter for search).' },
        status: { type: 'string', enum: [...SHARED_DECISION_STATUSES], description: 'Decision status for add/edit, or search filter for decisions.' },
        supersedes: { type: 'string', description: 'add_decision only: decision id this decision supersedes.' },
        q: { type: 'string', description: 'search only: literal query text.' },
        tag: { type: 'string', description: 'search only: exact tag filter.' },
        search_type: { type: 'string', enum: ['all', 'note', 'decision'], description: 'search only: item type filter (default all).' },
        limit: { type: 'number', description: 'search only: page size.' },
        offset: { type: 'number', description: 'search only: zero-based offset.' },
    }, async (args, exec) => {
        const captain = captainOf(exec);
        const action = requiredString(args, 'action');
        const teamId = requiredString(args, 'team_id');
        const { root, actor } = await assertOwned(captain, teamId);
        const eventOptions = { actor };
        if (action === 'search') {
            const searchType = optionalString(args, 'search_type') ?? 'all';
            if (!['all', 'note', 'decision'].includes(searchType))
                throw new Error('search_type must be all, note or decision');
            const q = optionalString(args, 'q');
            const tag = optionalString(args, 'tag');
            const taskId = optionalString(args, 'task_id');
            const status = optionalString(args, 'status');
            if (status !== undefined && !SHARED_DECISION_STATUSES.includes(status))
                throw new Error('invalid decision status');
            const limit = optionalNumber(args, 'limit');
            const offset = optionalNumber(args, 'offset');
            return searchWorkspace(root, teamId, {
                ...(searchType === 'all' ? {} : { type: searchType }),
                ...(q === undefined ? {} : { q }), ...(tag === undefined ? {} : { tag }), ...(taskId === undefined ? {} : { taskId }),
                ...(status === undefined ? {} : { status: status }),
                ...(limit === undefined ? {} : { limit: Number.isInteger(limit) ? limit : NaN }), ...(offset === undefined ? {} : { offset: Number.isInteger(offset) ? offset : NaN }),
            }, eventOptions);
        }
        if (action === 'add_note') {
            const tags = optionalStringArray(args, 'tags');
            const taskId = optionalString(args, 'task_id');
            return addNote(root, teamId, { title: requiredString(args, 'title'), body: requiredString(args, 'body'), author: actor, ...(tags === undefined ? {} : { tags }), ...(taskId === undefined ? {} : { taskId }) }, eventOptions);
        }
        if (action === 'edit_note') {
            const expectedRevision = optionalNumber(args, 'expected_revision');
            if (expectedRevision === undefined || !Number.isInteger(expectedRevision) || expectedRevision < 1)
                throw new Error('expected_revision must be a positive integer');
            const title = optionalString(args, 'title');
            const body = optionalString(args, 'body');
            const tags = optionalStringArray(args, 'tags');
            const taskId = optionalString(args, 'task_id');
            return editNote(root, teamId, requiredString(args, 'note_id'), { expectedRevision, author: actor, ...(title === undefined ? {} : { title }), ...(body === undefined ? {} : { body }), ...(tags === undefined ? {} : { tags }), ...(taskId === undefined ? {} : { taskId }) }, eventOptions);
        }
        if (action === 'add_decision') {
            const status = optionalString(args, 'status');
            const taskId = optionalString(args, 'task_id');
            const supersedes = optionalString(args, 'supersedes');
            if (status !== undefined && !SHARED_DECISION_STATUSES.includes(status))
                throw new Error('invalid decision status');
            return addDecision(root, teamId, { title: requiredString(args, 'title'), body: requiredString(args, 'body'), author: actor, ...(status === undefined ? {} : { status: status }), ...(taskId === undefined ? {} : { taskId }), ...(supersedes === undefined ? {} : { supersedes }) }, eventOptions);
        }
        if (action === 'edit_decision') {
            const expectedRevision = optionalNumber(args, 'expected_revision');
            if (expectedRevision === undefined || !Number.isInteger(expectedRevision) || expectedRevision < 1)
                throw new Error('expected_revision must be a positive integer');
            const title = optionalString(args, 'title');
            const body = optionalString(args, 'body');
            const status = optionalString(args, 'status');
            const taskId = optionalString(args, 'task_id');
            if (status !== undefined && !SHARED_DECISION_STATUSES.includes(status))
                throw new Error('invalid decision status');
            return editDecision(root, teamId, requiredString(args, 'decision_id'), { expectedRevision, author: actor, ...(title === undefined ? {} : { title }), ...(body === undefined ? {} : { body }), ...(status === undefined ? {} : { status: status }), ...(taskId === undefined ? {} : { taskId }) }, eventOptions);
        }
        throw new Error('unsupported notes action "' + action + '"');
    });
    addTool('agent_teams_artifacts', 'Shared team artifact metadata. Actions: add (doc/diff/report text, image/base64 content, or commit metadata), list (filter by kind/task/member/query; bounded pagination), get (metadata), preview (bounded preview), content (owner-only bytes as base64 plus download metadata). Adding requires a live team; reads also work for archived/trash. Inline content is bounded and secrets are redacted by the shared-workspace layer. Never accepts filesystem paths.', {
        action: { type: 'string', required: true, enum: ['add', 'list', 'get', 'preview', 'content'], description: 'Artifact action.' },
        team_id: { type: 'string', required: true, description: 'Team id led by this captain.' },
        artifact_id: { type: 'string', description: 'Artifact id (get/preview/content).' },
        title: { type: 'string', description: 'add: artifact title.' },
        kind: { type: 'string', enum: ['doc', 'diff', 'report', 'image', 'commit'], description: 'add: artifact kind; list: optional kind filter.' },
        media_type: { type: 'string', description: 'add: optional media type allowed for the kind.' },
        content: { type: 'string', description: 'add: inline text content for doc/diff/report (bounded).' },
        content_base64: { type: 'string', description: 'add: base64 bytes for image or other binary content (bounded).' },
        file_name: { type: 'string', description: 'add: optional file name hint.' },
        description: { type: 'string', description: 'add: optional description.' },
        task_id: { type: 'string', description: 'add/list: optional related task id.' },
        member: { type: 'string', description: 'add/list: optional contributing member name/id.' },
        commit_sha: { type: 'string', description: 'add with kind=commit: required commit SHA.' },
        commit_repo: { type: 'string', description: 'add with kind=commit: optional repository label.' },
        commit_message: { type: 'string', description: 'add with kind=commit: optional commit message.' },
        q: { type: 'string', description: 'list: optional query text.' },
        limit: { type: 'number', description: 'list: page size.' },
        offset: { type: 'number', description: 'list: zero-based offset.' },
    }, async (args, exec) => {
        const captain = captainOf(exec);
        const action = requiredString(args, 'action');
        const teamId = requiredString(args, 'team_id');
        const { root, actor } = await assertOwned(captain, teamId);
        const eventOptions = { actor };
        if (action === 'add') {
            const kind = requiredString(args, 'kind');
            if (!['doc', 'diff', 'report', 'image', 'commit'].includes(kind))
                throw new Error('kind must be doc, diff, report, image or commit');
            const content = optionalString(args, 'content');
            const contentBase64 = optionalString(args, 'content_base64');
            const mediaType = optionalString(args, 'media_type');
            const fileName = optionalString(args, 'file_name');
            const description = optionalString(args, 'description');
            const taskId = optionalString(args, 'task_id');
            const member = optionalString(args, 'member');
            const commit = kind === 'commit' ? { sha: requiredString(args, 'commit_sha'), ...(optionalString(args, 'commit_repo') === undefined ? {} : { repo: optionalString(args, 'commit_repo') }), ...(optionalString(args, 'commit_message') === undefined ? {} : { message: optionalString(args, 'commit_message') }) } : undefined;
            return addArtifact(root, teamId, {
                title: requiredString(args, 'title'), kind: kind, author: actor,
                ...(mediaType === undefined ? {} : { mediaType }), ...(content === undefined ? {} : { content }), ...(contentBase64 === undefined ? {} : { contentBase64 }),
                ...(fileName === undefined ? {} : { fileName }), ...(description === undefined ? {} : { description }), ...(taskId === undefined ? {} : { taskId }), ...(member === undefined ? {} : { member }), ...(commit === undefined ? {} : { commit }),
            }, eventOptions);
        }
        if (action === 'list') {
            const kind = optionalString(args, 'kind');
            if (kind !== undefined && !['doc', 'diff', 'report', 'image', 'commit'].includes(kind))
                throw new Error('invalid artifact kind filter');
            const taskId = optionalString(args, 'task_id');
            const member = optionalString(args, 'member');
            const q = optionalString(args, 'q');
            const limit = optionalNumber(args, 'limit');
            const offset = optionalNumber(args, 'offset');
            return listArtifacts(root, teamId, {
                ...(kind === undefined ? {} : { kind: kind }), ...(taskId === undefined ? {} : { taskId }), ...(member === undefined ? {} : { member }), ...(q === undefined ? {} : { q }),
                ...(limit === undefined ? {} : { limit: Number.isInteger(limit) ? limit : NaN }), ...(offset === undefined ? {} : { offset: Number.isInteger(offset) ? offset : NaN }),
            }, eventOptions);
        }
        const artifactId = requiredString(args, 'artifact_id');
        if (action === 'get')
            return getArtifact(root, teamId, artifactId, eventOptions);
        if (action === 'preview')
            return getArtifactPreview(root, teamId, artifactId, eventOptions);
        if (action === 'content') {
            const read = await readArtifactContent(root, teamId, artifactId, eventOptions);
            return { ...read.artifact, fileName: read.fileName, mediaType: read.mediaType, size: read.bytes.length, encoding: 'base64', contentBase64: read.bytes.toString('base64'), download: read.download };
        }
        throw new Error('unsupported artifacts action "' + action + '"');
    });
    addTool('agent_teams_handoff', 'Shared team handoff and replay. Actions: handoff (structured recorded summary of tasks, decisions, artifacts, risks and next steps), replay (ordered bounded team timeline with filters), export (replay as json/jsonl/markdown text). Works for live, archived and trash teams without mutating them. Optional filters: kinds, from/to epoch millis, task_id, member, q, limit, offset.', {
        action: { type: 'string', required: true, enum: ['handoff', 'replay', 'export'], description: 'Handoff/replay action.' },
        team_id: { type: 'string', required: true, description: 'Team id led by this captain.' },
        format: { type: 'string', enum: [...SHARED_REPLAY_EXPORT_FORMATS], description: 'export only: json, jsonl or markdown (default json).' },
        kinds: { type: 'array', items: { type: 'string', enum: ['task', 'attempt', 'decision', 'lifecycle', 'message', 'trace'] }, description: 'replay/export: optional event kinds filter.' },
        from: { type: 'number', description: 'replay/export: optional inclusive epoch-ms lower bound.' },
        to: { type: 'number', description: 'replay/export: optional inclusive epoch-ms upper bound.' },
        task_id: { type: 'string', description: 'replay/export: optional task id filter.' },
        member: { type: 'string', description: 'replay/export: optional member filter.' },
        q: { type: 'string', description: 'replay/export: optional literal query filter.' },
        limit: { type: 'number', description: 'replay/export: optional page size.' },
        offset: { type: 'number', description: 'replay/export: optional zero-based offset.' },
    }, async (args, exec) => {
        const captain = captainOf(exec);
        const action = requiredString(args, 'action');
        const teamId = requiredString(args, 'team_id');
        const { root, actor } = await assertOwned(captain, teamId);
        if (action === 'handoff')
            return buildHandoffSummary(root, teamId, { actor });
        const rawKinds = optionalStringArray(args, 'kinds');
        if (rawKinds !== undefined && rawKinds.some(kind => !['task', 'attempt', 'decision', 'lifecycle', 'message', 'trace'].includes(kind)))
            throw new Error('invalid replay kind filter');
        const from = optionalNumber(args, 'from');
        const to = optionalNumber(args, 'to');
        const taskId = optionalString(args, 'task_id');
        const member = optionalString(args, 'member');
        const q = optionalString(args, 'q');
        const limit = optionalNumber(args, 'limit');
        const offset = optionalNumber(args, 'offset');
        const query = { actor, ...(rawKinds === undefined ? {} : { kinds: rawKinds }), ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }), ...(taskId === undefined ? {} : { taskId }), ...(member === undefined ? {} : { member }), ...(q === undefined ? {} : { q }), ...(limit === undefined ? {} : { limit: Number.isInteger(limit) ? limit : NaN }), ...(offset === undefined ? {} : { offset: Number.isInteger(offset) ? offset : NaN }) };
        if (action === 'replay')
            return buildReplay(root, teamId, query);
        if (action === 'export') {
            const format = optionalString(args, 'format') ?? 'json';
            if (!SHARED_REPLAY_EXPORT_FORMATS.includes(format))
                throw new Error('format must be one of ' + SHARED_REPLAY_EXPORT_FORMATS.join(', '));
            return exportReplay(root, teamId, format, query);
        }
        throw new Error('unsupported handoff action "' + action + '"');
    });
    addTool('agent_teams_template_preview', 'Read-only template v2 preview. Actions: preview (render variables and the resulting roster/task graph without creating a team), dry_run (estimate agents, tasks, waves, time and token/cost ranges; estimates only, never actual usage or a reservation). Variables are a plain object mapping declared variable names to values. Neither action stages, approves or starts a team.', {
        action: { type: 'string', required: true, enum: ['preview', 'dry_run'], description: 'Preview action.' },
        template_id: { type: 'string', required: true, description: 'Built-in or custom template id.' },
        variables: { type: 'object', additionalProperties: true, description: 'Declared template variable values by name.' },
        model_rates: { type: 'object', additionalProperties: true, description: 'dry_run only: optional USD per-million-token model rates.' },
        assumptions: { type: 'object', additionalProperties: true, description: 'dry_run only: optional overrides of estimate assumptions.' },
    }, async (args) => {
        const action = requiredString(args, 'action');
        const templateId = requiredString(args, 'template_id');
        const variables = optionalPlain(args, 'variables');
        if (action === 'preview')
            return { preview: await previewTemplate(templateId, variables ?? {}, templateStore()) };
        if (action === 'dry_run') {
            const modelRates = optionalPlain(args, 'model_rates');
            const assumptions = optionalPlain(args, 'assumptions');
            return { estimate: await dryRunTemplate(templateId, { ...(variables === undefined ? {} : { variables }), ...(modelRates === undefined ? {} : { modelRates }), ...(assumptions === undefined ? {} : { assumptions }) }, templateStore()) };
        }
        throw new Error('unsupported template preview action "' + action + '"');
    });
    addTool('agent_teams_template_versions', 'Template v2 revision history. Actions: revisions (list immutable revisions oldest first), revision (one version), diff (structural change summary and changes between from_version and to_version), rollback (append a new revision restoring the named earlier version; built-ins are immutable). Rollback never deletes history and never changes already staged/running teams.', {
        action: { type: 'string', required: true, enum: ['revisions', 'revision', 'diff', 'rollback'], description: 'Version action.' },
        template_id: { type: 'string', required: true, description: 'Template id.' },
        version: { type: 'number', description: 'revision: target version. rollback: earlier version to restore.' },
        from_version: { type: 'number', description: 'diff: baseline version.' },
        to_version: { type: 'number', description: 'diff: candidate version.' },
        note: { type: 'string', description: 'rollback: optional audit note stored on the new revision.' },
    }, async (args) => {
        const action = requiredString(args, 'action');
        const templateId = requiredString(args, 'template_id');
        const store = templateStore();
        const version = optionalNumber(args, 'version');
        const requireVersion = (value, key) => { if (value === undefined || !Number.isInteger(value) || value < 1)
            throw new Error(key + ' must be a positive integer'); return value; };
        if (action === 'revisions')
            return { templateId, revisions: await listTemplateRevisions(templateId, store) };
        if (action === 'revision') {
            const v = requireVersion(version, 'version');
            return { templateId, version: v, revision: await getTemplateRevision(templateId, v, store) };
        }
        if (action === 'diff')
            return { diff: await diffTemplateRevisions(templateId, requireVersion(optionalNumber(args, 'from_version'), 'from_version'), requireVersion(optionalNumber(args, 'to_version'), 'to_version'), store) };
        if (action === 'rollback') {
            const note = optionalString(args, 'note');
            return { template: await rollbackTemplate(templateId, { version: requireVersion(version, 'version'), ...(note === undefined ? {} : { note }) }, store), rolledBack: true };
        }
        throw new Error('unsupported template versions action "' + action + '"');
    });
    addTool('agent_teams_template_package', 'Portable template v2 packages. Actions: export (redacted package for the current template head; secrets are stripped and warnings reported), import (validate and import package with collision policy error|rename|overwrite|skip; optional name/id for a new or renamed template). Packages are data only and never stage or start teams. Provide package as an object or package_json as a JSON string.', {
        action: { type: 'string', required: true, enum: ['export', 'import'], description: 'Package action.' },
        template_id: { type: 'string', description: 'export only: template id to export.' },
        package: { type: 'object', additionalProperties: true, description: 'import only: package object as exported.' },
        package_json: { type: 'string', description: 'import only: alternative package JSON string.' },
        on_collision: { type: 'string', enum: [...TEMPLATE_IMPORT_COLLISION_MODES], description: 'import only: collision policy, default error.' },
        name: { type: 'string', description: 'import only: optional replacement template name.' },
        id: { type: 'string', description: 'import only: optional target id for a new/renamed template.' },
    }, async (args) => {
        const action = requiredString(args, 'action');
        const store = templateStore();
        if (action === 'export')
            return { package: await exportTemplatePackage(requiredString(args, 'template_id'), store) };
        if (action === 'import') {
            const pkg = optionalPlain(args, 'package');
            const pkgJson = optionalString(args, 'package_json');
            if (pkg === undefined && pkgJson === undefined)
                throw new Error('package or package_json is required for import');
            const onCollision = optionalString(args, 'on_collision');
            const name = optionalString(args, 'name');
            const id = optionalString(args, 'id');
            if (onCollision !== undefined && !TEMPLATE_IMPORT_COLLISION_MODES.includes(onCollision))
                throw new Error('invalid on_collision policy');
            return { result: await importTemplatePackage(pkg ?? pkgJson, { ...store, ...(onCollision === undefined ? {} : { onCollision: onCollision }), ...(name === undefined ? {} : { name }), ...(id === undefined ? {} : { id }) }) };
        }
        throw new Error('unsupported template package action "' + action + '"');
    });
    addTool('agent_teams_team_report', 'Build a deterministic recorded run report for a team this captain leads (live, archived or trash state; read-only). Formats: json (default), view (GUI-friendly sections), markdown, export (JSON + Markdown + PDF descriptor). Includes recorded members/tasks/retries/artifacts/risks/next steps and, when the workspace budget ledger is enabled, actual/estimated usage filtered to this team. PDF is a descriptor only: no PDF exporter runs. Reports carry digest sha256 over canonical JSON. Optional as_of epoch-ms read time and branch label.', {
        team_id: { type: 'string', required: true, description: 'Team id led by this captain.' },
        format: { type: 'string', enum: [...REPORT_FORMATS], description: 'Rendering format (default json).' },
        as_of: { type: 'number', description: 'Optional read timestamp in epoch milliseconds.' },
        branch: { type: 'string', description: 'Optional branch label recorded on the run.' },
    }, async (args, exec) => {
        const captain = captainOf(exec);
        const teamId = requiredString(args, 'team_id');
        const format = reportFormat(args);
        const { root } = await assertOwned(captain, teamId);
        const reportOptions = await reportOptionsFor(root, args);
        const built = await buildRecordedRunReport(root, teamId, reportOptions);
        return { ok: true, teamId, lifecycleState: built.lifecycleState, ...renderReport(built.report, format) };
    });
    addTool('agent_teams_compare_reports', 'Compare two recorded team runs this captain leads, read-only and deterministically. Returns baseline/candidate metadata, outcome, comparability caveats and metric deltas for json (default), view, markdown or export (JSON + Markdown + PDF descriptor only). Optional baseline_label, candidate_label, as_of epoch-ms and branch label.', {
        baseline_team_id: { type: 'string', required: true, description: 'Baseline team id.' },
        candidate_team_id: { type: 'string', required: true, description: 'Candidate team id.' },
        baseline_label: { type: 'string', description: 'Optional baseline label.' },
        candidate_label: { type: 'string', description: 'Optional candidate label.' },
        format: { type: 'string', enum: [...REPORT_FORMATS], description: 'Rendering format (default json).' },
        as_of: { type: 'number', description: 'Optional read timestamp in epoch milliseconds.' },
        branch: { type: 'string', description: 'Optional branch label.' },
    }, async (args, exec) => {
        const captain = captainOf(exec);
        const baselineId = requiredString(args, 'baseline_team_id');
        const candidateId = requiredString(args, 'candidate_team_id');
        const format = reportFormat(args);
        const { root } = await assertOwned(captain, baselineId);
        await assertOwned(captain, candidateId);
        const reportOptions = await reportOptionsFor(root, args);
        const baselineLabel = optionalString(args, 'baseline_label');
        const candidateLabel = optionalString(args, 'candidate_label');
        const built = await buildRecordedComparison(root, baselineId, candidateId, { ...reportOptions, ...(baselineLabel === undefined ? {} : { baselineLabel }), ...(candidateLabel === undefined ? {} : { candidateLabel }) });
        return { ok: true, baselineTeamId: baselineId, candidateTeamId: candidateId, baselineLifecycleState: built.baseline.lifecycleState, candidateLifecycleState: built.candidate.lifecycleState, baselineDigest: built.baseline.digest, candidateDigest: built.candidate.digest, ...renderReport(built.comparison, format) };
    });
    addTool('agent_teams_team_scorecards', 'Team scorecards over recorded runs this captain leads, read-only. team_ids selects explicit teams; when omitted, every recorded team led by this captain in the workspace is included. Optional min_samples (minimum cohort samples) and as_of epoch-ms. Formats json (default), view, markdown or export (PDF is descriptor only). Reports cohorts by role/model/template with limitations and recommendations.', {
        team_ids: { type: 'array', items: { type: 'string' }, description: 'Optional explicit list of team ids led by this captain.' },
        min_samples: { type: 'number', description: 'Optional minimum sample count per cohort.' },
        format: { type: 'string', enum: [...REPORT_FORMATS], description: 'Rendering format (default json).' },
        as_of: { type: 'number', description: 'Optional read timestamp in epoch milliseconds.' },
        branch: { type: 'string', description: 'Optional branch label.' },
    }, async (args, exec) => {
        const captain = captainOf(exec);
        const format = reportFormat(args);
        const root = rootOf(captain);
        let teamIds;
        let selectedByWorkspace = false;
        const explicit = optionalStringArray(args, 'team_ids');
        if (explicit !== undefined) {
            teamIds = explicit;
            for (const id of teamIds)
                await assertOwned(captain, id);
        }
        else {
            selectedByWorkspace = true;
            const discovered = await listRecordedTeamIds(root);
            teamIds = [];
            for (const id of discovered.teamIds) {
                const located = await locateLifecycleTeam(root, id);
                if (located !== undefined && located.team.captainSessionId === captain.id)
                    teamIds.push(id);
            }
        }
        const minSamples = optionalNumber(args, 'min_samples');
        if (minSamples !== undefined && (!Number.isInteger(minSamples) || minSamples < 1 || minSamples > 100000))
            throw new Error('min_samples must be an integer from 1 to 100000');
        const reportOptions = await reportOptionsFor(root, args);
        const built = await buildRecordedScorecards(root, teamIds, { ...reportOptions, ...(minSamples === undefined ? {} : { minSamples }) });
        const lifecycleStates = Object.fromEntries(built.reports.map((entry, index) => [teamIds[index] ?? '', entry.lifecycleState]));
        return { ok: true, teamIds, selectedByWorkspace, lifecycleStates, ...renderReport(built.scorecards, format) };
    });
    addTool('agent_teams_search', 'Read-only global search across this workspace for the command palette: team names/descriptions, task subjects/outputs, recorded inbox messages and recorded errors. Results are literal case-insensitive substring matches, redacted before matching, bounded and paginated. Scoped to teams this captain leads. Optional types filter (team/task/message/error), team_id, limit (1..50) and offset (0..10000). Never reads outside the workspace state root or follows symlinks out of it.', {
        q: { type: 'string', required: true, description: 'Literal search text, 1..200 characters.' },
        types: { type: 'array', items: { type: 'string', enum: [...GLOBAL_SEARCH_TYPES] }, description: 'Optional result types (default all).' },
        team_id: { type: 'string', description: 'Optional single team id filter (must be led by this captain).' },
        limit: { type: 'number', description: 'Optional page size 1..50 (default 20).' },
        offset: { type: 'number', description: 'Optional zero-based offset 0..10000.' },
    }, async (args, exec) => {
        const captain = captainOf(exec);
        const root = rootOf(captain);
        const q = requiredString(args, 'q');
        const rawTypes = optionalStringArray(args, 'types');
        if (rawTypes !== undefined && rawTypes.some(type => !GLOBAL_SEARCH_TYPES.includes(type)))
            throw new Error('types must be drawn from ' + GLOBAL_SEARCH_TYPES.join(', '));
        const teamId = optionalString(args, 'team_id');
        if (teamId !== undefined)
            await assertOwned(captain, teamId);
        const limit = optionalNumber(args, 'limit');
        const offset = optionalNumber(args, 'offset');
        return globalSearch(root, q, { ownerSessionId: captain.id, ...(rawTypes === undefined ? {} : { types: rawTypes }), ...(teamId === undefined ? {} : { teamId }), ...(limit === undefined ? {} : { limit: Number.isInteger(limit) ? limit : NaN }), ...(offset === undefined ? {} : { offset: Number.isInteger(offset) ? offset : NaN }) });
    });
    addTool('agent_teams_supervision', 'Direct human supervision for the team this captain leads. Actions: pause_member, resume_member (one member only; other members keep running), message_member (durable direct message or mid-run steering/instruction to a member), add_task, edit_task (priority, assignee, dependencies, subject, description, requiresReview; live edits require expected_revision CAS), delete_task (pending only, unused only), reassign_task / revoke_task (safely hand off or take back a stuck claimed/in_progress task), accept_task, request_rework, edit_task_result (per-task human result review before downstream tasks unlock). expected_revision is required for every action except message_member; request_id makes mutations idempotent; stale edits return supervision_revision_conflict with the current revision. Completed results are preserved: rework archives the prior result, edit_task_result keeps previous output hashes and returns the task to pending review.', {
        action: { type: 'string', required: true, enum: SUPERVISION_ACTIONS, description: 'Supervision action.' },
        team_id: { type: 'string', required: true, description: 'Team id led by the calling captain session.' },
        expected_revision: { type: 'number', description: 'Current supervision revision from agent_teams_status/control_center or the previous supervision response. Required for every action except message_member.' },
        request_id: { type: 'string', description: 'Optional idempotency key; replaying the same request returns the stored response with replayed=true.' },
        member: { type: 'string', description: 'Member name for pause_member, resume_member, message_member.' },
        content: { type: 'string', description: 'message_member: direct instruction or steering content delivered durably to the member mailbox.' },
        reason: { type: 'string', description: 'Optional metadata-only audit reason.' },
        task_id: { type: 'string', description: 'Task id for task graph edits, reassignment/revocation and human result review.' },
        subject: { type: 'string', description: 'add_task/edit_task: task subject.' },
        description: { type: 'string', description: 'add_task/edit_task: task description; null clears it on edit_task.' },
        assignee: { type: 'string', description: 'Active member name; for edit_task null clears assignment; reassign_task requires a target member.' },
        dependencies: { type: 'array', items: { type: 'string' }, description: 'Replacement dependency task ids (no unknown ids, self-dependency or cycles).' },
        priority: { type: 'string', enum: TASK_PRIORITIES, description: 'Task priority.' },
        requires_review: { type: 'boolean', description: 'Require explicit human accept_task before downstream tasks unlock.' },
        unassign: { type: 'boolean', description: 'reassign_task: true to revoke the task without a new assignee.' },
        note: { type: 'string', description: 'accept_task review note, required rework instruction for request_rework, or optional note for edit_task_result.' },
        output: { type: 'string', description: 'edit_task_result: replacement result text; previous output is archived with its hash.' },
        kind: { type: 'string', enum: ['requirements', 'implementation', 'verification', 'review', 'repair', 'integration', 'work'], description: 'add_task: task kind (quality gates still apply).' },
        round: { type: 'number', description: 'add_task: optional review round.' },
        objective: { type: 'string', description: 'add_task: task objective.' },
        in_scope: { type: 'array', items: { type: 'string' }, description: 'add_task: in-scope entries.' },
        out_of_scope: { type: 'array', items: { type: 'string' }, description: 'add_task: out-of-scope entries.' },
        acceptance: { type: 'array', items: { type: 'string' }, description: 'add_task: acceptance criteria.' },
        verify: { type: 'array', items: { type: 'string' }, description: 'add_task: verification commands.' },
        deliverables: { type: 'array', items: { type: 'string' }, description: 'add_task: deliverables.' },
        non_goals: { type: 'array', items: { type: 'string' }, description: 'add_task: non-goals.' },
        reviewed_task_id: { type: 'string', description: 'add_task: reviewed implementation task for review-kind tasks.' },
        source_task_id: { type: 'string', description: 'add_task: source implementation task for repair-kind tasks.' },
        source_finding_ids: { type: 'array', items: { type: 'string' }, description: 'add_task: finding ids addressed by a repair task.' },
        coverage_of: { type: 'array', items: { type: 'string' }, description: 'add_task: task ids covered by verification.' },
    }, async (args, exec) => {
        const captain = captainOf(exec);
        const action = requiredString(args, 'action');
        if (!SUPERVISION_ACTIONS.includes(action))
            throw new Error('action must be one of ' + SUPERVISION_ACTIONS.join(', '));
        const teamId = requiredString(args, 'team_id');
        await assertOwned(captain, teamId);
        const workspace = canonicalTeamWorkspace(captain.session.header.cwd ?? process.cwd());
        const input = { workspace, teamId, captain, actor: actorOf(captain), action: action };
        if (action !== 'message_member') {
            const revision = optionalNumber(args, 'expected_revision');
            if (revision === undefined)
                throw new Error('expected_revision is required for ' + action);
            if (!Number.isSafeInteger(revision) || revision < 0)
                throw new Error('expected_revision must be a non-negative integer');
            input.expectedRevision = revision;
        }
        const requestId = optionalString(args, 'request_id');
        if (requestId !== undefined)
            input.requestId = requestId;
        const reason = optionalString(args, 'reason');
        if (reason !== undefined)
            input.reason = reason;
        for (const [argKey, field] of [['subject', 'subject'], ['note', 'note'], ['output', 'output'], ['kind', 'kind'], ['objective', 'objective'], ['reviewed_task_id', 'reviewedTaskId'], ['source_task_id', 'sourceTaskId']]) {
            const value = optionalString(args, argKey);
            if (value !== undefined)
                input[field] = value;
        }
        for (const [argKey, field] of [['in_scope', 'inScope'], ['out_of_scope', 'outOfScope'], ['acceptance', 'acceptance'], ['verify', 'verify'], ['deliverables', 'deliverables'], ['non_goals', 'nonGoals'], ['source_finding_ids', 'sourceFindingIds'], ['coverage_of', 'coverageOf']]) {
            const value = optionalStringArray(args, argKey);
            if (value !== undefined)
                input[field] = value;
        }
        const dependencies = optionalStringArray(args, 'dependencies');
        if (dependencies !== undefined)
            input.dependencies = dependencies;
        const priority = optionalString(args, 'priority');
        if (priority !== undefined) {
            if (!TASK_PRIORITIES.includes(priority))
                throw new Error('priority must be one of ' + TASK_PRIORITIES.join(', '));
            input.priority = priority;
        }
        const requiresReview = optionalBoolean(args, 'requires_review');
        if (requiresReview !== undefined)
            input.requiresReview = requiresReview;
        const round = optionalNumber(args, 'round');
        if (round !== undefined)
            input.round = round;
        const unassign = optionalBoolean(args, 'unassign');
        if (unassign !== undefined)
            input.unassign = unassign;
        if (action === 'edit_task') {
            if (args.description === null)
                input.description = null;
            else {
                const value = optionalString(args, 'description');
                if (value !== undefined)
                    input.description = value;
            }
            if (args.assignee === null)
                input.assignee = null;
            else {
                const value = optionalString(args, 'assignee');
                if (value !== undefined)
                    input.assignee = value;
            }
        }
        if (action === 'pause_member' || action === 'resume_member' || action === 'message_member') {
            input.memberName = requiredString(args, 'member');
            if (action === 'message_member') {
                const content = requiredString(args, 'content');
                input.content = content;
            }
        }
        else {
            input.taskId = requiredString(args, 'task_id');
            if (action === 'add_task' || action === 'edit_task' || action === 'reassign_task') {
                const assignee = optionalString(args, 'assignee');
                if (assignee !== undefined)
                    input.assignee = assignee;
            }
            if (action === 'revoke_task') {
                input.unassign = true;
                delete input.assignee;
            }
            if (action === 'add_task') {
                if (args.description !== undefined && (typeof args.description !== 'string' || args.description.trim() === ''))
                    throw new Error('description must be a non-empty string for add_task');
                input.subject = requiredString(args, 'subject');
            }
            if (action === 'request_rework' && (typeof args.note !== 'string' || args.note.trim() === ''))
                throw new Error('note is required when requesting rework');
            if (action === 'edit_task_result' && (typeof args.output !== 'string' || args.output.trim() === ''))
                throw new Error('output is required when editing a task result');
        }
        return runtime.supervision(input);
    });
    addTool('agent_teams_automation', 'Workspace automation queue for this captain workspace: durable staged/queued runs, pause/resume/cancel/reorder, bounded concurrency ticks, step approval before external side effects, safe unknown-outcome resolution, rerun-from-failed or rerun-from-step (completed side-effect steps are never repeated), clone/fork branches with outcome comparison, recurring schedules with catch-up bounds, manual and verified GitHub event triggers, and restart recovery. Actions: state, run, events, compare_runs, create_run, start_run, pause_run, resume_run, cancel_run, reorder_run, approve_step, resolve_step, rerun_run, fork_run, save_trigger, delete_trigger, fire_trigger, tick_schedules, set_config, recover, tick. GitHub events enter only through the host connector signature/identity-verified runtime adapter, never through this interactive tool. All revisioned mutations require expected_revision; pass request_id for idempotent retries. This tool never executes model or external work itself: tick claims ready work into the durable queue for a host/CLI worker and reports when no executor is configured. It never accepts raw workspace paths, webhook secrets or unverified GitHub payloads.', {
        action: { type: 'string', required: true, enum: ['state', 'run', 'events', 'compare_runs', 'create_run', 'start_run', 'pause_run', 'resume_run', 'cancel_run', 'reorder_run', 'approve_step', 'resolve_step', 'rerun_run', 'fork_run', 'save_trigger', 'delete_trigger', 'fire_trigger', 'tick_schedules', 'set_config', 'recover', 'tick'], description: 'Automation action.' },
        run_id: { type: 'string', description: 'Run id for run/start/pause/resume/cancel/reorder/approve/resolve/rerun/fork.' },
        base_run_id: { type: 'string', description: 'compare_runs baseline run id.' },
        candidate_run_id: { type: 'string', description: 'compare_runs candidate run id.' },
        step_id: { type: 'string', description: 'Step id for approve_step/resolve_step.' },
        expected_revision: { type: 'number', description: 'Optimistic concurrency revision for revisioned mutations.' },
        request_id: { type: 'string', description: 'Optional idempotency key (8..128 safe chars) for retry-safe mutations.' },
        run: { type: 'object', additionalProperties: true, description: 'create_run: run definition object (name, template steps, approvalPolicy, optional teamId).' },
        staged: { type: 'boolean', description: 'create_run/fork_run/rerun_run: stage the new run without queueing it.' },
        front: { type: 'boolean', description: 'start_run/resume_run: place at the front of the queue.' },
        reason: { type: 'string', description: 'pause_run/cancel_run: optional short reason.' },
        position: { type: 'number', description: 'reorder_run: zero-based queue position.' },
        before_run_id: { type: 'string', description: 'reorder_run: place before this queued run.' },
        after_run_id: { type: 'string', description: 'reorder_run: place after this queued run.' },
        note: { type: 'string', description: 'approve_step/resolve_step optional metadata note.' },
        approval_id: { type: 'string', description: 'approve_step optional approval identifier.' },
        resolution: { type: 'string', enum: ['completed', 'failed', 'retry'], description: 'resolve_step: operator decision for a step with unknown external outcome.' },
        output: { type: 'object', additionalProperties: true, description: 'resolve_step completed: recorded step output (JSON value).' },
        error: { type: 'string', description: 'resolve_step failed: recorded error.' },
        from_step_id: { type: 'string', description: 'rerun_run/fork_run(rerun_from): safe step to restart from.' },
        mode: { type: 'string', enum: ['clone', 'rerun_failed', 'rerun_from'], description: 'fork_run branch mode.' },
        name: { type: 'string', description: 'rerun_run/fork_run optional branch name.' },
        description: { type: 'string', description: 'rerun_run/fork_run optional branch description.' },
        trigger_id: { type: 'string', description: 'Trigger id for delete_trigger/fire_trigger.' },
        trigger: { type: 'object', additionalProperties: true, description: 'save_trigger: trigger definition {id?,name,type,enabled?,run:{...},intervalMs?,startAt?,github?}.' },
        worker_id: { type: 'string', description: 'tick: worker identity used on leases.' },
        lease_ms: { type: 'number', description: 'tick: optional lease duration override (1000..3600000).' },
        max_steps: { type: 'number', description: 'tick: optional maximum steps processed this call.' },
        process_triggers: { type: 'boolean', description: 'tick: set false to skip schedule materialization.' },
        config: { type: 'object', additionalProperties: true, description: 'set_config: {maxConcurrentRuns,maxCatchUpOccurrences,defaultLeaseMs}.' },
        include_events: { type: 'boolean', description: 'state: include bounded metadata event log.' },
        event_limit: { type: 'number', description: 'state/events: page size.' },
        after_seq: { type: 'number', description: 'events: return events with seq greater than this.' },
        limit: { type: 'number', description: 'events: page size.' },
    }, async (args, exec) => {
        const captain = captainOf(exec);
        const action = requiredString(args, 'action');
        const root = rootOf(captain);
        const actor = actorOf(captain);
        const engine = new AutomationEngine(root, { now: () => Date.now() });
        try {
            const requestId = optionalString(args, 'request_id');
            const common = { actor, ...(requestId === undefined ? {} : { requestId }) };
            const runId = () => requiredString(args, 'run_id');
            const expectedRevision = () => {
                const revision = optionalNumber(args, 'expected_revision');
                if (revision === undefined)
                    throw new Error('expected_revision is required for ' + action);
                if (!Number.isSafeInteger(revision) || revision < 0)
                    throw new Error('expected_revision must be a non-negative integer');
                return revision;
            };
            const plain = (key) => {
                const value = optionalPlain(args, key);
                if (value === undefined)
                    throw new Error(key + ' is required for ' + action);
                return value;
            };
            const assertRunLead = async (id) => {
                const run = engine.getRun(id);
                const teamId = run.teamId;
                if (typeof teamId === 'string' && teamId.trim() !== '')
                    await assertOwned(captain, teamId);
            };
            const assertTemplateLead = async (raw) => {
                const run = raw.run;
                if (run !== null && typeof run === 'object' && !Array.isArray(run)) {
                    const teamId = run.teamId;
                    if (typeof teamId === 'string' && teamId.trim() !== '')
                        await assertOwned(captain, teamId);
                }
            };
            switch (action) {
                case 'state': {
                    const includeEvents = optionalBoolean(args, 'include_events');
                    const eventLimit = optionalNumber(args, 'event_limit');
                    const snapshot = engine.snapshot({ ...(includeEvents === undefined ? {} : { includeEvents }), ...(eventLimit === undefined ? {} : { eventLimit }) });
                    return snapshot;
                }
                case 'run': return { ok: true, run: engine.getRun(runId()) };
                case 'events': {
                    const afterSeq = optionalNumber(args, 'after_seq');
                    const limit = optionalNumber(args, 'limit');
                    return { ok: true, events: engine.listEvents({ ...(afterSeq === undefined ? {} : { afterSeq }), ...(limit === undefined ? {} : { limit }), ...(optionalString(args, 'run_id') === undefined ? {} : { runId: optionalString(args, 'run_id') }) }) };
                }
                case 'compare_runs': return engine.compareRuns(requiredString(args, 'base_run_id'), requiredString(args, 'candidate_run_id'));
                case 'create_run': {
                    const raw = plain('run');
                    await assertTemplateLead(raw);
                    const staged = optionalBoolean(args, 'staged');
                    return { ok: true, run: engine.createRun({ ...raw, ...(staged === undefined ? {} : { staged }) }, common) };
                }
                case 'start_run': {
                    const id = runId();
                    await assertRunLead(id);
                    const front = optionalBoolean(args, 'front');
                    return engine.startRun(id, { ...common, expectedRevision: expectedRevision(), ...(front === undefined ? {} : { front }) });
                }
                case 'pause_run': {
                    const id = runId();
                    await assertRunLead(id);
                    const reason = optionalString(args, 'reason');
                    return engine.pauseRun(id, { ...common, expectedRevision: expectedRevision(), ...(reason === undefined ? {} : { reason }) });
                }
                case 'resume_run': {
                    const id = runId();
                    await assertRunLead(id);
                    const front = optionalBoolean(args, 'front');
                    return engine.resumeRun(id, { ...common, expectedRevision: expectedRevision(), ...(front === undefined ? {} : { front }) });
                }
                case 'cancel_run': {
                    const id = runId();
                    await assertRunLead(id);
                    const reason = optionalString(args, 'reason');
                    return engine.cancelRun(id, { ...common, expectedRevision: expectedRevision(), ...(reason === undefined ? {} : { reason }) });
                }
                case 'reorder_run': {
                    const id = runId();
                    await assertRunLead(id);
                    const position = optionalNumber(args, 'position');
                    const beforeRunId = optionalString(args, 'before_run_id');
                    const afterRunId = optionalString(args, 'after_run_id');
                    return engine.reorderRun(id, { expectedRevision: expectedRevision(), ...(position === undefined ? {} : { position }), ...(beforeRunId === undefined ? {} : { beforeRunId }), ...(afterRunId === undefined ? {} : { afterRunId }) }, common);
                }
                case 'approve_step': {
                    const id = runId();
                    await assertRunLead(id);
                    const note = optionalString(args, 'note');
                    const approvalId = optionalString(args, 'approval_id');
                    return engine.approveStep(id, requiredString(args, 'step_id'), { ...common, expectedRevision: expectedRevision(), ...(note === undefined ? {} : { note }), ...(approvalId === undefined ? {} : { approvalId }) });
                }
                case 'resolve_step': {
                    const id = runId();
                    await assertRunLead(id);
                    const resolution = requiredString(args, 'resolution');
                    if (!['completed', 'failed', 'retry'].includes(resolution))
                        throw new Error('resolution must be completed, failed or retry');
                    const error = optionalString(args, 'error');
                    const note = optionalString(args, 'note');
                    return engine.resolveUnknownStep(id, requiredString(args, 'step_id'), { ...common, expectedRevision: expectedRevision(), resolution: resolution, ...(args.output === undefined ? {} : { output: args.output }), ...(error === undefined ? {} : { error }), ...(note === undefined ? {} : { note }) });
                }
                case 'rerun_run': {
                    const id = runId();
                    await assertRunLead(id);
                    const fromStepId = optionalString(args, 'from_step_id');
                    const name = optionalString(args, 'name');
                    const description = optionalString(args, 'description');
                    const staged = optionalBoolean(args, 'staged');
                    return { ok: true, run: engine.rerunRun(id, { ...common, ...(fromStepId === undefined ? {} : { fromStepId }), ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }), ...(staged === undefined ? {} : { staged }) }) };
                }
                case 'fork_run': {
                    const id = runId();
                    await assertRunLead(id);
                    const mode = optionalString(args, 'mode');
                    if (mode !== undefined && !['clone', 'rerun_failed', 'rerun_from'].includes(mode))
                        throw new Error('mode must be clone, rerun_failed or rerun_from');
                    const fromStepId = optionalString(args, 'from_step_id');
                    const name = optionalString(args, 'name');
                    const description = optionalString(args, 'description');
                    const staged = optionalBoolean(args, 'staged');
                    return { ok: true, run: engine.forkRun(id, { ...common, ...(mode === undefined ? {} : { mode: mode }), ...(fromStepId === undefined ? {} : { fromStepId }), ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }), ...(staged === undefined ? {} : { staged }) }) };
                }
                case 'save_trigger': {
                    const raw = plain('trigger');
                    await assertTemplateLead(raw);
                    const expected = optionalNumber(args, 'expected_revision');
                    return { ok: true, trigger: engine.saveTrigger(raw, { ...common, ...(expected === undefined ? {} : { expectedRevision: expected }) }) };
                }
                case 'delete_trigger': {
                    const id = requiredString(args, 'trigger_id');
                    const existing = engine.listTriggers().find((trigger) => trigger.id === id);
                    if (existing !== undefined)
                        await assertTemplateLead({ run: existing.run });
                    return engine.deleteTrigger(id, { expectedRevision: expectedRevision() }, common);
                }
                case 'fire_trigger': {
                    const id = requiredString(args, 'trigger_id');
                    const existing = engine.listTriggers().find((trigger) => trigger.id === id);
                    if (existing !== undefined)
                        await assertTemplateLead({ run: existing.run });
                    const expected = optionalNumber(args, 'expected_revision');
                    const run = engine.fireTrigger(id, { ...common, ...(expected === undefined ? {} : { expectedRevision: expected }), actor });
                    return { ok: true, run };
                }
                case 'tick_schedules': return engine.materializeDueSchedules({ actor });
                case 'set_config': {
                    const expected = optionalNumber(args, 'expected_revision');
                    return engine.setConfig(plain('config'), { ...common, ...(expected === undefined ? {} : { expectedRevision: expected }) });
                }
                case 'recover': return engine.recover();
                case 'tick': {
                    const leaseMs = optionalNumber(args, 'lease_ms');
                    const maxSteps = optionalNumber(args, 'max_steps');
                    const processTriggers = optionalBoolean(args, 'process_triggers');
                    return engine.tick(requiredString(args, 'worker_id'), { ...(leaseMs === undefined ? {} : { leaseMs }), ...(maxSteps === undefined ? {} : { maxSteps }), ...(processTriggers === undefined ? {} : { processTriggers }), actor });
                }
                default: throw new Error('unsupported automation action "' + action + '"');
            }
        }
        finally {
            engine.close();
        }
    });
    addTool('agent_teams_integration', 'Live v0.5 integrations for this captain workspace. Security: snapshot, network URL allowlist, team secret locator references/leases (list/issue/revoke, never plaintext redemption), emergency stop/clear, audit export/verify. Usage: read-only report/forecast/preflight, explicit estimate recording, and actual recording only from minted host/provider adapter evidence. Preflight is advisory and no provider-request hard gate is installed. Background: list/inspect/pause/resume/cancel/stop/ack/resolve unknown/watchdog for runs created by the host/library; this tool never creates or launches workers and never auto-recovers. GitHub publications are local read-only inspection; this tool never approves, pushes, or opens pull requests. Plaintext secret redemption, vault writes and raw GitHub ingress are deliberately not exposed.', {
        action: { type: 'string', description: "Integration action. Security/usage/background act on this captain workspace only; supplied team ids are ownership checked. Background worker launch and GitHub publishing are not exposed.", enum: INTEGRATION_ACTIONS },
        team_id: { type: 'string', description: "Owned team id. Required for security operations (except audit_verify), usage_preflight and usage record actions, and background/github_publications actions." },
        limit: { type: 'number', description: "Optional bounded page/audit limit." },
        policy: { type: 'object', description: "network_set: {allowedHosts?, allowedSchemes?, allowOpaqueTools?}. Replaces the live egress URL allowlist policy.", additionalProperties: true },
        request: { type: 'object', description: "Nested security request. secret_register: {name,provider,reference}; secret_issue_lease: {secretId,agentId,taskId?,ttlMs?,maxUses?}.", additionalProperties: true },
        lease_id: { type: 'string', description: "secret_revoke_lease: lease id." },
        agent_id: { type: 'string', description: "secret_revoke_lease: optional owning agent id." },
        reason: { type: 'string', description: "Required emergency_stop reason; optional pause/cancel/stop/clear reason." },
        audit: { type: 'object', description: "audit_verify: exported audit object returned by audit_export.", additionalProperties: true },
        trusted_head: { type: 'object', description: "audit_verify: optional trusted {seq,hash} head.", additionalProperties: true },
        request_id: { type: 'string', description: "Usage record idempotency request id; github_publications optional lookup id." },
        model: { type: 'string', description: "Usage record/preflight model identifier." },
        tokens: { type: 'object', description: "usage_record_estimate: {input,output,cacheRead,cacheWrite?} token counts.", additionalProperties: true },
        at_ms: { type: 'number', description: "Optional request timestamp in epoch milliseconds; defaults to current runtime time." },
        project_id: { type: 'string', description: "Optional usage attribution project id." },
        member_id: { type: 'string', description: "Optional usage attribution member id." },
        adapter: { type: 'string', description: "usage_record_actual only: provider (mint from event) or host (mint from event_type/event_data).", enum: ['provider', 'host'] },
        event: { type: 'object', description: "Provider usage event for adapter=provider. Caller-supplied normalized usage is never accepted.", additionalProperties: true },
        event_type: { type: 'string', description: "Host assistant event type for adapter=host." },
        event_data: { type: 'object', description: "Host assistant event data for adapter=host.", additionalProperties: true },
        status: { type: 'string', description: "background_list optional run status filter." },
        run_id: { type: 'string', description: "Supervised background run id." },
        events_after_seq: { type: 'number', description: "background_inspect optional event sequence cursor." },
        alert_id: { type: 'string', description: "background_ack_alert alert id owned by team_id." },
        step_id: { type: 'string', description: "background_resolve_unknown step id." },
        resolution: { type: 'string', description: "background_resolve_unknown: mark_completed or retry.", enum: ['mark_completed', 'retry'] },
        result: { type: 'object', description: "background_resolve_unknown mark_completed recorded JSON result.", additionalProperties: true },
        note: { type: 'string', description: "Optional operator note for unknown-step resolution." },
        grace_ms: { type: 'number', description: "background_stop optional grace 0..60000 ms." },
        force_digest: { type: 'boolean', description: "background_watchdog optional digest creation even if not due." },
        stall_after_ms: { type: 'number', description: "background_watchdog optional stall threshold." },
        repository: { type: 'object', description: "github_publications: {owner,name} repository identity. Read-only listing; never contacts GitHub.", additionalProperties: true },
    }, async (args, exec) => {
        const captain = captainOf(exec);
        const action = requiredString(args, 'action');
        if (!INTEGRATION_ACTIONS.includes(action))
            throw new Error('unsupported integration action "' + action + '"');
        const workspace = canonicalTeamWorkspace(captain.session.header.cwd ?? process.cwd());
        const root = rootOf(captain);
        const actor = actorOf(captain);
        const integration = new RuntimeIntegration({ workspace, stateRoot: root, security: runtime.security, observability: runtime.observability, now: () => Date.now() });
        const raw = { ...args };
        delete raw.action;
        const teamRequired = action.startsWith('background_') || action === 'github_publications';
        if (teamRequired) {
            const teamId = requiredString(args, 'team_id');
            await assertOwned(captain, teamId);
            raw['team_id'] = teamId;
        }
        if (action.startsWith('security_') || action === 'network_set' || action === 'network_clear' || action === 'secret_register' || action === 'secret_issue_lease' || action === 'secret_revoke_lease' || action === 'secret_list_leases' || action === 'emergency_stop' || action === 'emergency_clear' || action === 'audit_export') {
            const teamId = requiredString(args, 'team_id');
            await assertOwned(captain, teamId);
            return integration.security(action, raw, actor);
        }
        if (action === 'audit_verify') {
            const audit = optionalPlain(args, 'audit');
            if (audit === undefined)
                throw new Error('audit object is required');
            const trustedHead = optionalPlain(args, 'trusted_head');
            raw['audit'] = audit;
            if (trustedHead !== undefined)
                raw['trusted_head'] = trustedHead;
            return integration.security(action, raw, actor);
        }
        if (action.startsWith('usage_')) {
            if (args['team_id'] !== undefined) {
                const teamId = requiredString(args, 'team_id');
                await assertOwned(captain, teamId);
            }
            return integration.usage(action, raw);
        }
        if (action === 'background_watchdog')
            return integration.watchdog(raw);
        if (action.startsWith('background_'))
            return integration.background(action, raw, actor, async (teamId) => { await assertOwned(captain, teamId); });
        if (action === 'github_publications') {
            if (optionalPlain(args, 'repository') === undefined)
                throw new Error('repository {owner,name} is required');
            return integration.githubPublications(raw);
        }
        throw new Error('unsupported integration action "' + action + '"');
    });
}
