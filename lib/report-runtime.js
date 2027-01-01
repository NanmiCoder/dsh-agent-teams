/**
 * Runtime adapters that turn durable, recorded AgentTeams state into the pure
 * report engine's inputs. Reports are read-only: nothing here mutates a team,
 * starts work, calls a model or invents usage. Missing facts stay missing.
 */
import { createHash } from 'node:crypto';
import { locateLifecycleTeam } from "./team-lifecycle.js";
import { listArtifacts } from "./shared-workspace.js";
import { buildReportView, buildRunReport, buildTeamScorecards, compareRunReports, renderReportJson, renderReportMarkdown, } from "./team-reports.js";
export const REPORT_FORMATS = ['json', 'view', 'markdown', 'export'];
export class ReportRuntimeError extends Error {
    code;
    status;
    constructor(code, status, message) {
        super(message);
        this.name = 'ReportRuntimeError';
        this.code = code;
        this.status = status;
    }
}
function rawBound(value, max = 8000) {
    if (value === undefined)
        return undefined;
    const chars = Array.from(value);
    return chars.length <= max ? value : chars.slice(0, max - 1).join('') + '\u2026';
}
function defined(value) {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
}
export function sha256Hex(text) { return createHash('sha256').update(text, 'utf8').digest('hex'); }
/** Map one recorded TeamState to engine input without leaking unrecorded fields. */
export function recordedReportInput(team, options = {}) {
    const now = typeof options.now === 'function' ? options.now() : options.now;
    const members = team.members.map(member => defined({
        name: member.name, role: member.role, provider: member.provider, model: member.model,
        activeProvider: member.activeProvider, activeModel: member.activeModel,
        status: member.status, joinedAt: member.joinedAt, fallbackActive: member.fallbackActive,
        lastError: rawBound(member.lastError), spawnError: rawBound(member.spawnError), stopping: member.stopping,
    }));
    const tasks = team.tasks.map(task => defined({
        id: task.id, subject: task.subject, status: task.status, kind: task.kind, assignee: task.assignee,
        dependencies: task.dependencies, attempt: task.attempt, retryCount: task.retryCount, retryAfter: task.retryAfter,
        verdict: task.verdict,
        findings: task.findings?.map(finding => defined({ severity: finding.severity, resolved: finding.resolved })),
        changedPaths: task.changedPaths, createdAt: task.createdAt, updatedAt: task.updatedAt,
    }));
    const templateName = team.profile?.name;
    const templateId = templateName?.startsWith('template:') ? templateName.slice('template:'.length) : undefined;
    return defined({
        team: defined({
            id: team.id, name: team.name, description: team.description, createdAt: team.createdAt,
            phase: team.phase, halted: team.halted, haltedAt: team.haltedAt, escalated: team.escalated,
            profile: team.profile === undefined ? undefined : defined({ name: team.profile.name }),
            members, tasks,
        }),
        runId: team.id,
        branch: options.branch,
        asOf: now ?? Date.now(),
        template: templateName === undefined ? undefined : defined({ name: templateName, id: templateId }),
    });
}
/** Adapt one durable workspace usage report to the engine's per-team request ledger. */
export function recordedUsageInput(usage, teamId) {
    if (usage === undefined)
        return undefined;
    const requests = usage.requests.filter(request => request.teamId === teamId).map(request => defined({
        requestId: request.requestId, teamId: request.teamId, model: request.model, source: request.source,
        atMs: request.atMs, updatedAtMs: request.updatedAtMs, totalTokens: request.totalTokens,
        memberId: request.memberId,
        tokens: { input: request.tokens.input, output: request.tokens.output, cacheRead: request.tokens.cacheRead, cacheWrite: request.tokens.cacheWrite },
        provenance: request.source === 'actual' && request.provenance !== undefined
            ? { authority: request.provenance.authority, event: request.provenance.event, schemaVersion: request.provenance.schemaVersion }
            : undefined,
    }));
    return { requests };
}
/** Build a read-only report from live, archived or trashed recorded state. */
export async function buildRecordedRunReport(stateRoot, teamId, options = {}) {
    const located = await locateLifecycleTeam(stateRoot, teamId);
    if (located === undefined)
        throw new ReportRuntimeError('not_found', 404, 'team "' + teamId + '" was not found in live, archived or trashed state');
    const now = typeof options.now === 'function' ? options.now() : options.now ?? Date.now();
    const listed = await listArtifacts(stateRoot, teamId, { limit: 100, offset: 0 }, { now });
    const artifacts = listed.items.map(artifact => defined({
        kind: artifact.kind, title: artifact.title, sha256: artifact.sha256, taskId: artifact.taskId,
        member: artifact.member, createdAt: artifact.createdAt,
        commit: artifact.commit === undefined ? undefined : defined({ sha: artifact.commit.sha, repo: artifact.commit.repo, message: rawBound(artifact.commit.message) }),
    }));
    const commits = [];
    const seen = new Set();
    for (const artifact of listed.items) {
        const commit = artifact.commit;
        if (commit === undefined || seen.has(commit.sha))
            continue;
        seen.add(commit.sha);
        commits.push(defined({ sha: commit.sha, repo: commit.repo, message: rawBound(commit.message) }));
    }
    const input = defined({
        ...recordedReportInput(located.team, { now, branch: options.branch }),
        artifacts, commits, usage: recordedUsageInput(options.usageReport, teamId),
    });
    const report = buildRunReport(input);
    const serialized = renderReportJson(report);
    return { report, serialized, digest: { algorithm: 'sha256', value: sha256Hex(serialized) }, lifecycleState: located.state };
}
export async function buildRecordedComparison(stateRoot, baselineTeamId, candidateTeamId, options = {}) {
    const now = typeof options.now === 'function' ? options.now() : options.now ?? Date.now();
    const baseline = await buildRecordedRunReport(stateRoot, baselineTeamId, { ...options, now });
    const candidate = await buildRecordedRunReport(stateRoot, candidateTeamId, { ...options, now });
    const comparison = compareRunReports(baseline.report, candidate.report, {
        ...(options.baselineLabel === undefined ? {} : { baselineLabel: options.baselineLabel }),
        ...(options.candidateLabel === undefined ? {} : { candidateLabel: options.candidateLabel }),
    });
    const serialized = renderReportJson(comparison);
    return { comparison, serialized, digest: { algorithm: 'sha256', value: sha256Hex(serialized) }, baseline, candidate };
}
export async function buildRecordedScorecards(stateRoot, teamIds, options = {}) {
    const now = typeof options.now === 'function' ? options.now() : options.now ?? Date.now();
    if (teamIds.length === 0)
        throw new ReportRuntimeError('invalid_request', 400, 'at least one recorded team is required for scorecards');
    if (teamIds.length > 500)
        throw new ReportRuntimeError('invalid_request', 400, 'at most 500 teams may be aggregated in one scorecard');
    if (new Set(teamIds).size !== teamIds.length)
        throw new ReportRuntimeError('invalid_request', 400, 'teamIds must not contain duplicates');
    const reports = [];
    for (const id of teamIds)
        reports.push(await buildRecordedRunReport(stateRoot, id, { ...options, now }));
    const scorecards = buildTeamScorecards(reports.map(item => item.report), options.minSamples === undefined ? {} : { minSamples: options.minSamples });
    const serialized = renderReportJson(scorecards);
    return { scorecards, serialized, digest: { algorithm: 'sha256', value: sha256Hex(serialized) }, reports };
}
/** Deterministic renderings of an already-built report document. PDF is only a descriptor: no PDF exporter exists in the engine. */
export function renderReport(document, format = 'json') {
    const json = renderReportJson(document);
    const digest = { algorithm: 'sha256', value: sha256Hex(json) };
    const rawView = buildReportView(document);
    // team-reports runView currently omits the PDF descriptor from its exports object
    // at runtime (comparison/scorecard views include it). Normalize it here so every
    // rendered report carries the same honest, descriptor-only PDF export metadata.
    const pdf = rawView.exports.pdf ?? { mediaType: 'application/pdf', producedByEngine: false, note: 'Render this structured view in a client PDF exporter; this engine emits no PDF binary.' };
    const view = rawView.exports.pdf ? rawView : { ...rawView, exports: { ...rawView.exports, pdf } };
    const generatedAtMs = 'generatedAtMs' in document ? document.generatedAtMs : document.timeline.generatedAtMs;
    const base = { format, kind: document.schema, digest, generatedAtMs, pdf };
    if (format === 'json')
        return { ...base, report: document };
    if (format === 'view')
        return { ...base, view };
    if (format === 'markdown')
        return { ...base, markdown: renderReportMarkdown(document) };
    return { ...base, exports: { json, markdown: renderReportMarkdown(document), pdf, digest } };
}
