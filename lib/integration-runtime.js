/**
 * Runtime integration facade for v0.5 backend adapters on one canonical workspace.
 * Owner-scoped auth/team ownership is enforced by the route adapter and surface tool.
 * This module never accepts a caller-supplied stateRoot or executor path.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { OBSERVABILITY_LEDGER_FILE } from "./runtime-observability.js";
import { UsageBudgetLedger, UsageBudgetLedgerError } from "./usage-budget-ledger.js";
import { UsageForecastError } from "./usage-forecast-preflight.js";
import { UsageAdapterError, normalizeHostAssistantUsage, normalizeProviderUsageEvent } from "./usage-adapters.js";
import { BackgroundError, BackgroundSupervisor } from "./background-supervisor.js";
import { GitHubConnector, GitHubConnectorError } from "./github-connector.js";
import { locateLifecycleTeam } from "./team-lifecycle.js";
export const INTEGRATION_ACTIONS = [
    'security_snapshot', 'network_set', 'network_clear', 'secret_register', 'secret_issue_lease',
    'secret_revoke_lease', 'secret_list_leases', 'emergency_stop', 'emergency_clear', 'audit_export', 'audit_verify',
    'usage_report', 'usage_forecast', 'usage_preflight', 'usage_record_estimate', 'usage_record_actual',
    'background_list', 'background_inspect', 'background_pause', 'background_resume', 'background_cancel',
    'background_stop', 'background_ack_alert', 'background_resolve_unknown', 'background_watchdog',
    'github_publications',
];
export class IntegrationError extends Error {
    status;
    code;
    details;
    constructor(status, code, message, details) {
        super(message);
        this.name = 'IntegrationError';
        this.status = status;
        this.code = code;
        if (details !== undefined)
            this.details = details;
    }
}
function plain(value, field) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        throw new IntegrationError(400, 'invalid_request', field + ' must be a JSON object');
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null)
        throw new IntegrationError(400, 'invalid_request', field + ' must be a plain object');
    return value;
}
function text(o, key) { const v = o[key]; if (typeof v !== 'string' || v.trim() === '')
    throw new IntegrationError(400, 'invalid_request', key + ' must be a non-empty string'); return v; }
function optText(o, key) { const v = o[key]; if (v === undefined)
    return undefined; if (typeof v !== 'string')
    throw new IntegrationError(400, 'invalid_request', key + ' must be a string'); return v; }
function optInt(o, key, min, max) { const v = o[key]; if (v === undefined)
    return undefined; if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max)
    throw new IntegrationError(400, 'invalid_request', key + ' must be an integer in ' + min + '..' + max); return v; }
function optBool(o, key) { const v = o[key]; if (v === undefined)
    return undefined; if (typeof v !== 'boolean')
    throw new IntegrationError(400, 'invalid_request', key + ' must be a boolean'); return v; }
function allowed(o, keys) { for (const key of Object.keys(o))
    if (!keys.includes(key))
        throw new IntegrationError(400, 'invalid_request', 'unknown field ' + JSON.stringify(key)); }
export class RuntimeIntegration {
    deps;
    constructor(deps) { this.deps = deps; }
    now() { return this.deps.now ? this.deps.now() : Date.now(); }
    requireSecurity() {
        if (this.deps.security === undefined)
            throw new IntegrationError(503, 'security_unavailable', 'the installed team security runtime is not available');
        return this.deps.security;
    }
    async liveTeam(teamId) {
        const located = await locateLifecycleTeam(this.deps.stateRoot, teamId);
        if (located === undefined)
            throw new IntegrationError(404, 'team_not_found', 'team was not found in this workspace state root');
        if (located.state !== 'live')
            throw new IntegrationError(409, 'team_not_live', 'operational security actions require a live team; current lifecycle state is ' + located.state);
        this.requireSecurity().bindTeam(this.deps.stateRoot, located.team);
        return located;
    }
    /** The single canonical usage ledger path for this workspace. */
    usageFile() { return join(this.deps.stateRoot, OBSERVABILITY_LEDGER_FILE); }
    ledgerConfig() { return this.deps.observability?.config.budgets; }
    async openLedger() {
        const budgets = this.ledgerConfig();
        return UsageBudgetLedger.open({ filePath: this.usageFile(), ...(budgets === undefined ? {} : { config: budgets }) });
    }
    async withSupervisor(fn) {
        const supervisor = this.deps.supervisor ? this.deps.supervisor(this.deps.stateRoot) : new BackgroundSupervisor({ stateRoot: this.deps.stateRoot });
        try {
            return await fn(supervisor);
        }
        finally {
            try {
                supervisor.close();
            }
            catch { /* best-effort close */ }
        }
    }
    async security(action, raw, actor) {
        const security = this.requireSecurity();
        if (action === 'audit_verify') {
            allowed(raw, ['audit', 'exported', 'trusted_head']);
            const exported = raw['audit'] ?? raw['exported'];
            if (exported === undefined)
                throw new IntegrationError(400, 'invalid_request', 'audit object is required');
            const trustedHead = raw['trusted_head'] === undefined ? undefined : plain(raw['trusted_head'], 'trusted_head');
            const result = security.verifyAuditExport(exported, trustedHead === undefined ? {} : { trustedHead: { seq: trustedHead['seq'], hash: trustedHead['hash'] } });
            return { ok: true, verification: result };
        }
        const teamId = text(raw, 'team_id');
        if (action === 'security_snapshot') {
            allowed(raw, ['team_id', 'limit']);
            const limit = optInt(raw, 'limit', 1, 500);
            return security.snapshot({ workspace: this.deps.workspace, teamId, ...(limit === undefined ? {} : { limit }) });
        }
        const located = await this.liveTeam(teamId);
        switch (action) {
            case 'network_set': {
                allowed(raw, ['team_id', 'policy', 'actor']);
                const policy = plain(raw['policy'], 'policy');
                allowed(policy, ['allowedHosts', 'allowedSchemes', 'allowOpaqueTools']);
                for (const key of ['allowedHosts', 'allowedSchemes', 'allowOpaqueTools']) {
                    const v = policy[key];
                    if (v !== undefined && (!Array.isArray(v) || v.some(x => typeof x !== 'string')))
                        throw new IntegrationError(400, 'invalid_request', 'policy.' + key + ' must be an array of strings');
                }
                const result = security.configureNetworkPolicy(policy);
                return { ok: true, teamId, policy: result ?? null, note: 'URL-argument inspection is not an OS egress firewall or DNS/IP filter.' };
            }
            case 'network_clear':
                allowed(raw, ['team_id']);
                return { ok: true, teamId, policy: security.configureNetworkPolicy(undefined) ?? null };
            case 'secret_register': {
                allowed(raw, ['team_id', 'request']);
                const request = plain(raw['request'], 'request');
                allowed(request, ['name', 'provider', 'reference', 'now']);
                const now = optInt(request, 'now', 0, Number.MAX_SAFE_INTEGER);
                return { ok: true, reference: security.registerSecretReference(teamId, { name: text(request, 'name'), provider: text(request, 'provider'), reference: text(request, 'reference'), ...(now === undefined ? {} : { now }) }) };
            }
            case 'secret_issue_lease': {
                allowed(raw, ['team_id', 'request']);
                const request = plain(raw['request'], 'request');
                allowed(request, ['secretId', 'agentId', 'taskId', 'ttlMs', 'maxUses', 'now']);
                const ttlMs = optInt(request, 'ttlMs', 1, 86_400_000);
                const maxUses = optInt(request, 'maxUses', 1, 1000);
                const now = optInt(request, 'now', 0, Number.MAX_SAFE_INTEGER);
                const taskId = optText(request, 'taskId');
                return { ok: true, lease: security.issueSecretLease(teamId, { secretId: text(request, 'secretId'), agentId: text(request, 'agentId'), ...(taskId === undefined ? {} : { taskId }), ...(ttlMs === undefined ? {} : { ttlMs }), ...(maxUses === undefined ? {} : { maxUses }), ...(now === undefined ? {} : { now }) }) };
            }
            case 'secret_revoke_lease': {
                allowed(raw, ['team_id', 'lease_id', 'agent_id']);
                const agentId = optText(raw, 'agent_id');
                return { ok: true, lease: security.revokeSecretLease(teamId, text(raw, 'lease_id'), { ...(agentId === undefined ? {} : { agentId }), now: this.now() }) };
            }
            case 'secret_list_leases':
                allowed(raw, ['team_id']);
                return { ok: true, teamId, ...security.listSecretLeases(teamId, { now: this.now() }) };
            case 'emergency_stop': {
                allowed(raw, ['team_id', 'reason', 'actor']);
                return security.emergencyStop(teamId, { reason: text(raw, 'reason'), actor, now: this.now() });
            }
            case 'emergency_clear': {
                allowed(raw, ['team_id', 'reason']);
                const reason = optText(raw, 'reason');
                return { ok: true, emergency: security.clearEmergencyStop(teamId, { actor, ...(reason === undefined ? {} : { reason }), now: this.now() }) };
            }
            case 'audit_export': {
                allowed(raw, ['team_id', 'limit']);
                const limit = optInt(raw, 'limit', 1, 500);
                return security.exportAudit({ teamId, ...(limit === undefined ? {} : { limit }) });
            }
            default: throw new IntegrationError(400, 'invalid_request', 'unsupported security action ' + action);
        }
    }
    async usage(action, raw) {
        const now = this.now();
        switch (action) {
            case 'usage_report':
            case 'usage_forecast':
                allowed(raw, ['team_id']);
                if (!existsSync(this.usageFile()))
                    return { ok: true, available: false, code: 'ledger_not_initialized', configured: this.ledgerConfig() !== undefined, message: 'No usage ledger exists yet. Recording an estimate or minted actual creates it; read-only queries never initialize caps.' };
                {
                    const ledger = await this.openLedger();
                    return action === 'usage_report' ? { ok: true, available: true, report: await ledger.report(now) } : { ok: true, available: true, forecast: await ledger.forecast(now) };
                }
            case 'usage_preflight': {
                allowed(raw, ['team_id', 'project_id', 'member_id', 'model', 'request_tokens']);
                const teamId = text(raw, 'team_id');
                const request = { teamId, model: text(raw, 'model') };
                for (const key of ['projectId', 'memberId']) {
                    const v = optText(raw, key === 'projectId' ? 'project_id' : 'member_id');
                    if (v !== undefined)
                        request[key] = v;
                }
                if (raw['request_tokens'] !== undefined)
                    request['requestTokens'] = plain(raw['request_tokens'], 'request_tokens');
                if (!existsSync(this.usageFile()) || this.ledgerConfig() === undefined)
                    return { ok: true, available: false, advisory: true, hardGate: false, code: 'state_unavailable', verdict: 'block', reason: !existsSync(this.usageFile()) ? 'usage ledger is missing; fail closed instead of initializing caps during preflight' : 'observability budgets are not configured; no provider spend cap is active' };
                const ledger = await this.openLedger();
                return { ok: true, available: true, advisory: true, hardGate: false, decision: await ledger.preflight(request, now) };
            }
            case 'usage_record_estimate': {
                allowed(raw, ['team_id', 'request_id', 'model', 'at_ms', 'tokens', 'project_id', 'member_id']);
                const tokens = plain(raw['tokens'], 'tokens');
                allowed(tokens, ['input', 'output', 'cacheRead', 'cacheWrite']);
                const input = { source: 'estimate', requestId: text(raw, 'request_id'), teamId: text(raw, 'team_id'), model: text(raw, 'model'), atMs: optInt(raw, 'at_ms', 0, Number.MAX_SAFE_INTEGER) ?? now, tokens: tokens };
                for (const key of ['projectId', 'memberId']) {
                    const v = optText(raw, key === 'projectId' ? 'project_id' : 'member_id');
                    if (v !== undefined)
                        Object.assign(input, { [key]: v });
                }
                const ledger = await this.openLedger();
                const result = await ledger.record(input);
                return { ok: true, result };
            }
            case 'usage_record_actual': {
                allowed(raw, ['team_id', 'request_id', 'model', 'at_ms', 'adapter', 'event', 'event_type', 'event_data', 'project_id', 'member_id']);
                const adapter = text(raw, 'adapter');
                let usage;
                if (adapter === 'provider')
                    usage = normalizeProviderUsageEvent(plain(raw['event'], 'event'));
                else if (adapter === 'host')
                    usage = normalizeHostAssistantUsage(raw['event_type'], plain(raw['event_data'], 'event_data'));
                else
                    throw new IntegrationError(400, 'invalid_request', 'adapter must be provider or host');
                if (usage === undefined)
                    throw new IntegrationError(400, 'invalid_usage_event', 'host event is not a trusted assistant usage observation');
                const base = { requestId: text(raw, 'request_id'), model: text(raw, 'model'), atMs: optInt(raw, 'at_ms', 0, Number.MAX_SAFE_INTEGER) ?? now, teamId: text(raw, 'team_id'), usage };
                for (const key of ['projectId', 'memberId']) {
                    const v = optText(raw, key === 'projectId' ? 'project_id' : 'member_id');
                    if (v !== undefined)
                        base[key] = v;
                }
                const ledger = await this.openLedger();
                const result = await ledger.recordActual(base);
                return { ok: true, result };
            }
            default: throw new IntegrationError(400, 'invalid_request', 'unsupported usage action ' + action);
        }
    }
    async background(action, raw, actor, authorizeTeam) {
        const now = this.now();
        if (action === 'background_list') {
            allowed(raw, ['team_id', 'status', 'limit']);
            const teamId = text(raw, 'team_id');
            await authorizeTeam(teamId);
            const status = optText(raw, 'status');
            const limit = optInt(raw, 'limit', 1, 500);
            return this.withSupervisor((s) => ({ ok: true, runs: s.listRuns({ teamId, ...(status === undefined ? {} : { status: status }), ...(limit === undefined ? {} : { limit }) }), workerLaunchExposed: false }));
        }
        return this.withSupervisor(async (s) => {
            if (action === 'background_inspect') {
                allowed(raw, ['run_id', 'events_after_seq', 'limit']);
                const run = s.getRun(text(raw, 'run_id'));
                await authorizeTeam(run.teamId);
                const limit = optInt(raw, 'limit', 1, 500);
                const afterSeq = optInt(raw, 'events_after_seq', 0, Number.MAX_SAFE_INTEGER);
                return { ok: true, run, steps: s.listSteps(run.runId), events: s.listEvents({ runId: run.runId, ...(afterSeq === undefined ? {} : { afterSeq }), ...(limit === undefined ? {} : { limit }) }), alerts: s.listAlerts({ runId: run.runId, ...(limit === undefined ? {} : { limit }) }) };
            }
            if (action === 'background_ack_alert') {
                allowed(raw, ['team_id', 'alert_id']);
                const teamId = text(raw, 'team_id');
                await authorizeTeam(teamId);
                const alertId = text(raw, 'alert_id');
                const owned = s.listRuns({ teamId, limit: 1000 }).some(run => s.listAlerts({ runId: run.runId, limit: 1000 }).some(alert => alert.alertId === alertId));
                if (!owned)
                    throw new IntegrationError(404, 'alert_not_found', 'alert was not found for this owned team');
                return { ok: true, alert: s.ackAlert(alertId, { by: actor, now }) };
            }
            const runId = text(raw, 'run_id');
            const run = s.getRun(runId);
            await authorizeTeam(run.teamId);
            switch (action) {
                case 'background_pause': {
                    allowed(raw, ['run_id', 'reason']);
                    const reason = optText(raw, 'reason');
                    return { ok: true, run: s.pauseRun(runId, { by: actor, ...(reason === undefined ? {} : { reason }), now }) };
                }
                case 'background_resume': {
                    allowed(raw, ['run_id']);
                    return { ok: true, ...s.resumeRun(runId, { by: actor, now, launch: false }), workerLaunchExposed: false };
                }
                case 'background_cancel': {
                    allowed(raw, ['run_id', 'reason']);
                    const reason = optText(raw, 'reason');
                    return { ok: true, run: s.cancelRun(runId, { by: actor, ...(reason === undefined ? {} : { reason }), now }) };
                }
                case 'background_stop': {
                    allowed(raw, ['run_id', 'reason', 'grace_ms']);
                    const reason = optText(raw, 'reason');
                    const graceMs = optInt(raw, 'grace_ms', 0, 60_000);
                    return { ok: true, ...await s.stopRun(runId, { by: actor, ...(reason === undefined ? {} : { reason }), ...(graceMs === undefined ? {} : { graceMs }), now }) };
                }
                case 'background_resolve_unknown': {
                    allowed(raw, ['run_id', 'step_id', 'resolution', 'result', 'note']);
                    const resolution = text(raw, 'resolution');
                    if (resolution !== 'mark_completed' && resolution !== 'retry')
                        throw new IntegrationError(400, 'invalid_request', 'resolution must be mark_completed or retry');
                    const note = optText(raw, 'note');
                    const result = raw['result'] === undefined ? undefined : raw['result'];
                    return { ok: true, ...s.resolveUnknownStep(runId, text(raw, 'step_id'), { action: resolution, resolvedBy: actor, ...(note === undefined ? {} : { note }), ...(result === undefined ? {} : { result }), now }) };
                }
                default: throw new IntegrationError(400, 'invalid_request', 'unsupported background action ' + action);
            }
        });
    }
    async watchdog(raw) {
        allowed(raw, ['team_id', 'force_digest', 'stall_after_ms']);
        const teamId = raw['team_id'] === undefined ? undefined : text(raw, 'team_id');
        const forceDigest = optBool(raw, 'force_digest');
        const stallAfterMs = optInt(raw, 'stall_after_ms', 1, 86_400_000);
        return this.withSupervisor((s) => {
            if (teamId !== undefined) {
                const runs = s.listRuns({ teamId, limit: 10000 });
                for (const run of runs)
                    s.getRun(run.runId);
            }
            // autoRecover is deliberately pinned false: observing never spawns workers. recoverRuns({launch:true}) is library/CLI-only.
            return { ok: true, watchdog: s.tickWatchdog({ now: this.now(), autoRecover: false, ...(forceDigest === undefined ? {} : { forceDigest }), ...(stallAfterMs === undefined ? {} : { stallAfterMs }) }) };
        });
    }
    githubPublications(raw) {
        const fields = ['team_id', 'repository', 'request_id'];
        allowed(raw, fields);
        const repo = plain(raw['repository'], 'repository');
        allowed(repo, ['owner', 'name']);
        const repository = { owner: text(repo, 'owner'), name: text(repo, 'name') };
        if (!/^[A-Za-z0-9_.-]+$/.test(repository.owner) || !/^[A-Za-z0-9_.-]+$/.test(repository.name))
            throw new IntegrationError(400, 'invalid_request', 'repository owner/name contains unsupported characters');
        // Read-only local publication inspection never constructs a credential-bearing client or calls GitHub.
        // The loopback sentinel only satisfies the connector constructor; without a token, any REST call still fails closed.
        const connector = this.deps.connector ? this.deps.connector(this.deps.stateRoot, repository) : new GitHubConnector({ stateRoot: this.deps.stateRoot, repository, apiBaseUrl: 'http://127.0.0.1:9', now: () => this.now() });
        const requestId = optText(raw, 'request_id');
        const teamId = optText(raw, 'team_id');
        if (teamId !== undefined && teamId.trim() === '')
            throw new IntegrationError(400, 'invalid_request', 'team_id must be non-empty');
        if (requestId !== undefined) {
            const publication = connector.getPublication(requestId);
            if (publication === undefined || teamId !== undefined && publication.teamId !== teamId)
                throw new IntegrationError(404, 'publication_not_found', 'publication request was not found');
            return { ok: true, publication, readOnly: true };
        }
        const all = connector.listPublications();
        const publications = teamId === undefined ? all : all.filter(p => p.teamId === teamId);
        return { ok: true, publications, readOnly: true, outboundPublishingWired: false };
    }
}
export function integrationErrorPayload(error) {
    if (error instanceof IntegrationError)
        return { status: error.status, body: { error: error.message, code: error.code, ...(error.details === undefined ? {} : error.details) } };
    if (error instanceof BackgroundError)
        return { status: error.code === 'BACKGROUND_RUN_NOT_FOUND' || error.code === 'BACKGROUND_ALERT_NOT_FOUND' || error.code === 'BACKGROUND_STEP_NOT_FOUND' ? 404 : error.code === 'BACKGROUND_INVALID_ARGUMENT' ? 400 : 409, body: { error: error.message, code: error.code } };
    if (error instanceof GitHubConnectorError)
        return { status: error.code === 'GITHUB_PUBLICATION_NOT_FOUND' ? 404 : error.code === 'GITHUB_INVALID_REQUEST' ? 400 : error.code === 'GITHUB_STATE_CORRUPT' ? 503 : 409, body: { error: error.message, code: error.code } };
    if (error instanceof UsageBudgetLedgerError)
        return { status: error.code === 'config_mismatch' ? 409 : 400, body: { error: error.message, code: error.code } };
    if (error instanceof UsageForecastError)
        return { status: 400, body: { error: error.message, code: error.code } };
    if (error instanceof UsageAdapterError)
        return { status: 400, body: { error: error.message, code: error.code } };
    return undefined;
}
