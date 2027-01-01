/**
 * Durable automation backend for AgentTeams v0.5.0.
 *
 * Runs, ordered queue entries, per-step approvals and dispatch fences live in a
 * single SQLite WAL database under <stateRoot>/automation. Transactions are
 * synchronous and serialized by SQLite; executors run outside transactions.
 * This module never performs network or model calls itself.
 */
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { DurableStateStore } from "./durable-state.js";
export const AUTOMATION_SCHEMA = 'agent-teams-automation';
export const AUTOMATION_FORMAT = 'agent-teams-automation@1';
export const AUTOMATION_LIMITS = Object.freeze({
    maxRuns: 2000, maxStepsPerRun: 200, maxTriggers: 200, maxEvents: 2000, maxStepsPerTick: 100,
    maxOutputBytes: 256 * 1024, maxInputBytes: 256 * 1024, maxStepsTotal: 4096,
});
export class AutomationError extends Error {
    status;
    code;
    details;
    constructor(status, code, message, details) {
        super(message);
        this.name = 'AutomationError';
        this.status = status;
        this.code = code;
        if (details !== undefined)
            this.details = details;
    }
}
export const AUTOMATION_RUN_STATUSES = ['staged', 'queued', 'running', 'paused', 'waiting_approval', 'cancelling', 'cancelled', 'completed', 'failed'];
export const AUTOMATION_STEP_STATUSES = ['pending', 'awaiting_approval', 'running', 'completed', 'failed', 'cancelled', 'unknown'];
export const AUTOMATION_APPROVAL_POLICIES = ['never', 'external_side_effects', 'always'];
export const AUTOMATION_TRIGGER_TYPES = ['manual', 'schedule', 'github'];
export const AUTOMATION_DEFAULT_CONFIG = Object.freeze({ maxConcurrentRuns: 2, maxCatchUpOccurrences: 100, defaultLeaseMs: 15_000 });
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REQUEST_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const WORKER_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const ACTION_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const TEAM_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const TRUSTED_GITHUB_TRUST = new Set(['github-webhook-hmac-sha256', 'github-authenticated-poll']);
function invalid(message) { throw new AutomationError(400, 'invalid_request', message); }
function hasControl(value) { return /[\u0000-\u001f\u007f]/.test(value); }
function text(value, field, max, required = true) {
    if (value === undefined || value === null) {
        if (required)
            invalid(field + ' is required');
        return undefined;
    }
    if (typeof value !== 'string')
        invalid(field + ' must be a string');
    const trimmed = value.trim();
    if (required && trimmed.length === 0)
        invalid(field + ' must not be blank');
    if (trimmed.length > max)
        invalid(field + ' is too long (max ' + String(max) + ')');
    if (hasControl(trimmed))
        invalid(field + ' contains control characters');
    return trimmed;
}
function optionalRawText(value, field, max) {
    if (value === undefined || value === null)
        return undefined;
    if (typeof value !== 'string')
        invalid(field + ' must be a string');
    if (value.length > max)
        invalid(field + ' is too long (max ' + String(max) + ')');
    if (hasControl(value))
        invalid(field + ' contains control characters');
    return value;
}
function booleanOr(value, field, fallback) { if (value === undefined)
    return fallback; if (typeof value !== 'boolean')
    invalid(field + ' must be a boolean'); return value; }
function integer(value, field, min, max) { if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    invalid(field + ' must be an integer from ' + String(min) + ' through ' + String(max)); return value; }
function timestamp(value, field, fallback) { if (value === undefined)
    return fallback; if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 8_640_000_000_000_000)
    invalid(field + ' must be a non-negative timestamp'); return Math.floor(value); }
function actorOf(value, fallback = 'owner') { const normalized = text(value, 'actor', 128, false); if (normalized === undefined)
    return fallback; if (!/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/.test(normalized))
    invalid('actor is invalid'); return normalized; }
function requestIdOf(value) { if (value === undefined || value === null)
    return undefined; if (typeof value !== 'string' || !REQUEST_RE.test(value))
    invalid('requestId must match [A-Za-z0-9][A-Za-z0-9_.:-]{0,127}'); return value; }
function stable(value) {
    if (Array.isArray(value))
        return value.map(stable);
    if (value !== null && typeof value === 'object') {
        const out = {};
        for (const key of Object.keys(value).sort())
            out[key] = stable(value[key]);
        return out;
    }
    return value;
}
export function automationCanonicalJson(value) { return JSON.stringify(stable(value)); }
export function automationDigest(value) { return createHash('sha256').update(automationCanonicalJson(value)).digest('hex'); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function jsonValue(value, field, maxBytes, fallback) {
    if (value === undefined && fallback !== undefined)
        return clone(fallback);
    let encoded;
    try {
        encoded = JSON.stringify(value);
    }
    catch {
        invalid(field + ' must be JSON serializable');
    }
    if (encoded === undefined || Buffer.byteLength(encoded, 'utf8') > maxBytes)
        invalid(field + ' exceeds ' + String(maxBytes) + ' bytes');
    let parsed;
    try {
        parsed = JSON.parse(encoded);
    }
    catch {
        invalid(field + ' must be JSON serializable');
    }
    const check = (node) => {
        if (node === null || typeof node === 'string' || typeof node === 'boolean')
            return;
        if (typeof node === 'number') {
            if (!Number.isFinite(node))
                invalid(field + ' contains a non-finite number');
            return;
        }
        if (Array.isArray(node)) {
            for (const item of node)
                check(item);
            return;
        }
        if (typeof node === 'object') {
            const record = node;
            if (Object.getPrototypeOf(record) !== Object.prototype && Object.getPrototypeOf(record) !== null)
                invalid(field + ' must contain plain JSON values');
            for (const key of Object.keys(record)) {
                if (key === '__proto__' || key === 'constructor' || key === 'prototype')
                    invalid(field + ' contains a forbidden key');
                check(record[key]);
            }
            return;
        }
        invalid(field + ' must contain JSON values');
    };
    check(parsed);
    return parsed;
}
function assertPlainRecord(value, field) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        invalid(field + ' must be an object');
    return value;
}
function expectOnlyKeys(value, allowed, field) {
    const set = new Set(allowed);
    for (const key of Object.keys(value))
        if (!set.has(key))
            invalid(field + ' contains unexpected field ' + key);
}
function normalizeId(value, field) { const s = text(value, field, 64); if (s === undefined || !ID_RE.test(s))
    invalid(field + ' is invalid'); return s; }
function effectiveApproval(policy, step) {
    return step.requiresApproval === true || policy === 'always' || (policy === 'external_side_effects' && step.sideEffect === true);
}
function normalizeTemplate(raw, field = 'run') {
    const input = assertPlainRecord(raw, field);
    expectOnlyKeys(input, ['name', 'description', 'teamId', 'priority', 'approvalPolicy', 'steps'], field);
    const name = text(input.name, field + '.name', 160);
    let description;
    if (input.description !== undefined)
        description = optionalRawText(input.description, field + '.description', 4000);
    let teamId;
    if (input.teamId !== undefined) {
        teamId = text(input.teamId, field + '.teamId', 128);
        if (teamId === undefined || !TEAM_RE.test(teamId))
            invalid(field + '.teamId is invalid');
    }
    const priority = input.priority === undefined ? 0 : integer(input.priority, field + '.priority', -1000, 1000);
    const approvalPolicy = (input.approvalPolicy === undefined ? 'external_side_effects' : input.approvalPolicy);
    if (!AUTOMATION_APPROVAL_POLICIES.includes(approvalPolicy))
        invalid(field + '.approvalPolicy is invalid');
    if (!Array.isArray(input.steps) || input.steps.length === 0)
        invalid(field + '.steps must be a non-empty array');
    if (input.steps.length > AUTOMATION_LIMITS.maxStepsPerRun)
        throw new AutomationError(400, 'limit', 'A run may contain at most ' + String(AUTOMATION_LIMITS.maxStepsPerRun) + ' steps');
    const seen = new Set();
    const steps = [];
    let totalBytes = 0;
    input.steps.forEach((rawStep, index) => {
        const s = assertPlainRecord(rawStep, field + '.steps[' + String(index) + ']');
        expectOnlyKeys(s, ['id', 'title', 'action', 'input', 'dependsOn', 'sideEffect', 'requiresApproval', 'maxAttempts'], field + '.steps[' + String(index) + ']');
        const id = normalizeId(s.id, 'step.id');
        if (seen.has(id))
            invalid('duplicate step id ' + id);
        seen.add(id);
        const title = s.title === undefined ? id : text(s.title, 'step.title', 200);
        const action = text(s.action, 'step.action', 128);
        if (!ACTION_RE.test(action))
            invalid('step.action is invalid');
        const sideEffect = booleanOr(s.sideEffect, 'step.sideEffect', false);
        const requiresApproval = booleanOr(s.requiresApproval, 'step.requiresApproval', false);
        const maxAttempts = s.maxAttempts === undefined ? (sideEffect ? 1 : 3) : integer(s.maxAttempts, 'step.maxAttempts', 1, 20);
        const dependencies = [];
        if (s.dependsOn !== undefined) {
            if (!Array.isArray(s.dependsOn))
                invalid('step.dependsOn must be an array');
            for (const d of s.dependsOn) {
                const dep = normalizeId(d, 'step.dependsOn');
                if (dep === id)
                    invalid('step ' + id + ' cannot depend on itself');
                if (dependencies.includes(dep))
                    invalid('duplicate dependency ' + dep);
                dependencies.push(dep);
            }
        }
        const stepInput = jsonValue(s.input === undefined ? {} : s.input, 'step.input', AUTOMATION_LIMITS.maxInputBytes);
        totalBytes += Buffer.byteLength(JSON.stringify(stepInput), 'utf8');
        if (totalBytes > AUTOMATION_LIMITS.maxInputBytes)
            throw new AutomationError(400, 'limit', 'Run step inputs exceed ' + String(AUTOMATION_LIMITS.maxInputBytes) + ' bytes');
        steps.push({ id, runId: '', index, title, action, input: stepInput, dependsOn: dependencies, sideEffect, requiresApproval, maxAttempts, attemptCount: 0, status: 'pending' });
    });
    for (const step of steps)
        for (const dep of step.dependsOn)
            if (!seen.has(dep))
                invalid('step ' + step.id + ' depends on unknown step ' + dep);
    // Kahn's algorithm: reject cycles deterministically before any run is stored.
    const indegree = new Map();
    for (const s of steps)
        indegree.set(s.id, s.dependsOn.length);
    const queue = steps.filter((s) => s.dependsOn.length === 0).map((s) => s.id);
    let visited = 0;
    while (queue.length > 0) {
        const id = queue.shift();
        visited++;
        for (const s of steps)
            if (s.dependsOn.includes(id)) {
                const next = (indegree.get(s.id) ?? 0) - 1;
                indegree.set(s.id, next);
                if (next === 0)
                    queue.push(s.id);
            }
    }
    if (visited !== steps.length)
        invalid('step dependencies contain a cycle');
    return { name, ...(description !== undefined ? { description } : {}), ...(teamId !== undefined ? { teamId } : {}), priority, approvalPolicy, steps };
}
function normalizeGithubFilter(raw) {
    const input = assertPlainRecord(raw, 'github');
    expectOnlyKeys(input, ['event', 'repository', 'actors', 'botLogin', 'commandPrefix', 'assignedTo'], 'github');
    const event = input.event;
    if (event !== 'issue_assigned' && event !== 'issue_comment')
        invalid('github.event must be issue_assigned or issue_comment');
    let repository;
    if (input.repository !== undefined) {
        repository = text(input.repository, 'github.repository', 220);
        if (repository === undefined || !REPO_RE.test(repository))
            invalid('github.repository must be owner/name');
    }
    let actors;
    if (input.actors !== undefined) {
        if (!Array.isArray(input.actors) || input.actors.length > 100)
            invalid('github.actors must be an array of at most 100 logins');
        const logins = input.actors.map((a) => text(a, 'github.actors[]', 100));
        actors = [...new Map(logins.map((login) => [login.toLowerCase(), login])).values()];
        if (actors.length === 0)
            invalid('github.actors must not be empty');
    }
    if (input.botLogin === undefined)
        invalid('github.botLogin is required to bind the trigger to the assigned bot identity');
    const botLogin = text(input.botLogin, 'github.botLogin', 100);
    let commandPrefix;
    if (input.commandPrefix !== undefined) {
        commandPrefix = text(input.commandPrefix, 'github.commandPrefix', 100);
        if (commandPrefix === undefined || commandPrefix.length < 1)
            invalid('github.commandPrefix must not be empty');
    }
    let assignedTo;
    if (input.assignedTo !== undefined)
        assignedTo = text(input.assignedTo, 'github.assignedTo', 100);
    if (assignedTo === undefined)
        assignedTo = botLogin;
    if (assignedTo.toLowerCase() !== botLogin.toLowerCase())
        invalid('github.assignedTo must match github.botLogin');
    if (actors !== undefined && actors.some((login) => login.toLowerCase() === botLogin.toLowerCase()))
        invalid('github.actors must not include the configured bot login');
    return { event, ...(repository !== undefined ? { repository } : {}), ...(actors !== undefined ? { actors } : {}), ...(botLogin !== undefined ? { botLogin } : {}), ...(commandPrefix !== undefined ? { commandPrefix } : {}), ...(assignedTo !== undefined ? { assignedTo } : {}) };
}
function isGithubTerminal(status) { return status === 'completed' || status === 'failed' || status === 'cancelled'; }
function stepDigest(runId, step) { return automationDigest({ runId, stepId: step.id, action: step.action, input: step.input, sideEffect: step.sideEffect }); }
function comparableOutput(value) { return value === undefined ? { present: false } : { present: true, value }; }
export class AutomationEngine {
    stateRoot;
    file;
    store;
    clock;
    executor;
    closed = false;
    constructor(stateRoot, options = {}) {
        if (typeof stateRoot !== 'string' || stateRoot.trim().length === 0 || hasControl(stateRoot))
            invalid('stateRoot must be a non-empty path');
        this.stateRoot = resolve(stateRoot);
        this.file = resolve(this.stateRoot, 'automation', 'automation.sqlite');
        if (options.now !== undefined && typeof options.now !== 'function')
            invalid('now must be a function');
        if (options.executor !== undefined && typeof options.executor !== 'function')
            invalid('executor must be a function');
        this.clock = options.now ?? (() => Date.now());
        this.executor = options.executor;
        this.store = new DurableStateStore(this.file, { busyTimeoutMs: 5000 });
    }
    ensureOpen() { if (this.closed)
        throw new AutomationError(503, 'state_unavailable', 'automation engine is closed'); }
    nowOf(value) { return value === undefined ? Math.floor(this.clock()) : timestamp(value, 'now', Math.floor(this.clock())); }
    meta(tx, key, fallback) { const record = tx.get('meta', key); return record === undefined ? fallback : clone(record.value); }
    setMeta(tx, key, value) { tx.put('meta', key, value); }
    configIn(tx) { const stored = this.meta(tx, 'config', { ...AUTOMATION_DEFAULT_CONFIG }); return { ...AUTOMATION_DEFAULT_CONFIG, ...stored }; }
    queueIn(tx) { return this.meta(tx, 'queue', []); }
    storeRun(tx, run, at) { run.updatedAt = at; tx.put('runs', 'run:' + run.id, run); return run; }
    readRun(tx, runId) { const id = normalizeId(runId, 'runId'); const record = tx.get('runs', 'run:' + id); if (record === undefined)
        throw new AutomationError(404, 'not_found', 'run not found: ' + id, { runId: id }); return clone(record.value); }
    allRuns(tx) { return tx.list('runs', 'run:').map((r) => clone(r.value)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)); }
    appendEvent(tx, event, max = AUTOMATION_LIMITS.maxEvents) {
        const seq = (tx.get('meta', 'eventSeq')?.value ?? 0) + 1;
        this.setMeta(tx, 'eventSeq', seq);
        const stored = { seq, ...event };
        tx.put('events', 'evt:' + String(seq).padStart(10, '0'), stored);
        const records = tx.list('events');
        if (records.length > max)
            for (const old of records.slice(0, records.length - max))
                tx.delete('events', old.key);
    }
    audit(tx, at, action, actor, refs = {}) {
        this.appendEvent(tx, { at, action, actor, ...(refs.runId !== undefined ? { runId: refs.runId } : {}), ...(refs.stepId !== undefined ? { stepId: refs.stepId } : {}), ...(refs.triggerId !== undefined ? { triggerId: refs.triggerId } : {}), ...(refs.details !== undefined ? { details: refs.details } : {}) });
    }
    receipt(tx, requestId, operation, actor, payload, at, produce, durable = false) {
        if (requestId === undefined)
            return { value: produce(), replayed: false };
        const receiptKey = (durable ? 'delivery:' : 'req:') + requestId;
        const fingerprint = automationDigest({ operation, payload });
        const existingRecord = tx.get('receipts', receiptKey);
        if (existingRecord !== undefined) {
            const existing = existingRecord.value;
            if (existing.operation !== operation || existing.fingerprint !== fingerprint)
                throw new AutomationError(409, 'idempotency_conflict', 'requestId was already used with a different operation or payload', { requestId });
            const response = existing.response;
            return { value: { ...response, replayed: true }, replayed: true };
        }
        const value = produce();
        const record = { requestId, operation, actor, fingerprint, response: clone(value), createdAt: at };
        tx.put('receipts', receiptKey, record);
        // Only public idempotency records are bounded. Internal schedule/GitHub deliveries are permanent exactly-once witnesses.
        if (!durable) {
            const receipts = tx.list('receipts', 'req:');
            const cap = 5000;
            if (receipts.length > cap)
                for (const old of receipts.sort((a, b) => a.value.createdAt - b.value.createdAt).slice(0, receipts.length - cap))
                    tx.delete('receipts', old.key);
        }
        return { value, replayed: false };
    }
    requireRevision(run, expected) {
        if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0)
            invalid('expectedRevision must be a non-negative integer');
        if (run.revision !== expected)
            throw new AutomationError(409, 'revision_conflict', 'run changed; refresh and retry with the current revision', { runId: run.id, currentRevision: run.revision, expectedRevision: expected });
    }
    bump(run) { run.revision += 1; }
    readyStep(step, run) { if (step.status !== 'pending')
        return false; return step.dependsOn.every((dep) => run.steps.find((s) => s.id === dep)?.status === 'completed'); }
    cancelOpenSteps(run) { for (const s of run.steps)
        if (s.status === 'pending' || s.status === 'awaiting_approval') {
            s.status = 'cancelled';
            s.finishedAt = run.updatedAt;
        } }
    refreshRun(tx, run, at, actor = 'automation-runtime') {
        const previous = run.status;
        const settle = (status, terminal) => {
            run.status = status;
            if (terminal)
                run.finishedAt = at;
            else
                delete run.finishedAt;
            if (previous !== status && (status === 'completed' || status === 'failed' || status === 'cancelled'))
                this.audit(tx, at, 'run_' + status, actor, { runId: run.id, details: { revision: run.revision, previousStatus: previous } });
        };
        if (previous === 'staged' || previous === 'queued' || previous === 'paused' || previous === 'cancelled')
            return;
        const hasRunning = run.steps.some((s) => s.status === 'running');
        if (previous === 'cancelling') {
            if (!hasRunning) {
                this.cancelOpenSteps(run);
                settle('cancelled', true);
            }
            return;
        }
        if (hasRunning) {
            settle('running', false);
            return;
        }
        const hasFailed = run.steps.some((s) => s.status === 'failed' || s.status === 'unknown');
        const awaiting = run.steps.some((s) => s.status === 'awaiting_approval');
        const pending = run.steps.filter((s) => s.status === 'pending');
        if (run.steps.every((s) => s.status === 'completed')) {
            settle('completed', true);
            return;
        }
        if (hasFailed) {
            settle('failed', true);
            return;
        }
        if (pending.some((s) => this.readyStep(s, run))) {
            settle('running', false);
            return;
        }
        if (awaiting) {
            settle('waiting_approval', false);
            return;
        }
        if (pending.length === 0 && run.steps.every((s) => s.status === 'completed' || s.status === 'cancelled')) {
            settle('completed', true);
            return;
        }
        if (pending.length > 0) {
            settle('running', false);
            return;
        }
        settle('failed', true);
    }
    activeRuns(tx) { return this.allRuns(tx).filter((r) => r.status === 'running' || r.status === 'cancelling'); }
    normalizeCreate(raw) {
        const input = assertPlainRecord(raw, 'run');
        expectOnlyKeys(input, ['name', 'description', 'teamId', 'priority', 'approvalPolicy', 'steps', 'staged'], 'run');
        const { staged: _staged, ...template } = input;
        const normalized = normalizeTemplate(template, 'run');
        return { ...normalized, staged: booleanOr(input.staged, 'run.staged', false) };
    }
    instantiateRun(template, id, at, actor, extra = {}) {
        const steps = template.steps.map((s) => {
            const paused = { ...clone(s), runId: id };
            if (paused.status === 'pending' && effectiveApproval(template.approvalPolicy, paused))
                paused.status = 'awaiting_approval';
            return paused;
        });
        const run = { id, name: template.name, ...(template.description !== undefined ? { description: template.description } : {}), ...(template.teamId !== undefined ? { teamId: template.teamId } : {}), status: 'staged', priority: template.priority, revision: 1, createdAt: at, updatedAt: at, createdBy: actor, approvalPolicy: template.approvalPolicy, steps, ...extra };
        return run;
    }
    checkCapacity(tx, additional = 1) { if (this.allRuns(tx).length + additional > AUTOMATION_LIMITS.maxRuns)
        throw new AutomationError(409, 'limit', 'run limit reached (' + String(AUTOMATION_LIMITS.maxRuns) + ')'); }
    assertSerializableOutput(value, field) { if (value === undefined)
        return undefined; try {
        return jsonValue(value, field, AUTOMATION_LIMITS.maxOutputBytes);
    }
    catch (error) {
        if (error instanceof AutomationError)
            throw new AutomationError(400, 'invalid_request', error.message);
        throw error;
    } }
    tx(fn, at) { this.ensureOpen(); return this.store.transact('automation-runtime', fn, at !== undefined && Number.isSafeInteger(at) && at >= 0 ? { now: at } : {}); }
    createRun(raw, options = {}) {
        const input = this.normalizeCreate(raw);
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        return this.tx((tx) => this.receipt(tx, requestId, 'run.create', actor, { run: input }, at, () => {
            this.checkCapacity(tx);
            const id = 'run_' + randomUUID();
            const run = this.instantiateRun(input, id, at, actor, { ...(requestId !== undefined ? { requestId } : {}) });
            if (!input.staged) {
                run.status = 'queued';
                const queue = this.queueIn(tx);
                queue.push(id);
                this.setMeta(tx, 'queue', queue);
            }
            this.storeRun(tx, run, at);
            this.audit(tx, at, 'run_created', actor, { runId: id, details: { status: run.status, steps: run.steps.length } });
            return { ...clone(run), replayed: false };
        }).value, at);
    }
    getRun(runId) { return this.tx((tx) => this.readRun(tx, runId)); }
    listRuns(options = {}) {
        const limit = options.limit === undefined ? 50 : integer(options.limit, 'limit', 1, 200);
        const offset = options.offset === undefined ? 0 : integer(options.offset, 'offset', 0, 1_000_000);
        if (options.status !== undefined && !AUTOMATION_RUN_STATUSES.includes(options.status))
            invalid('status is invalid');
        return this.tx((tx) => { const all = this.allRuns(tx).filter((r) => options.status === undefined || r.status === options.status).sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)); return { items: all.slice(offset, offset + limit), total: all.length, limit, offset }; });
    }
    listEvents(options = {}) {
        const after = options.afterSeq === undefined ? 0 : integer(options.afterSeq, 'afterSeq', 0, Number.MAX_SAFE_INTEGER);
        const limit = options.limit === undefined ? 100 : integer(options.limit, 'limit', 1, 500);
        const runId = options.runId === undefined ? undefined : normalizeId(options.runId, 'runId');
        return this.tx((tx) => tx.list('events').map((r) => clone(r.value)).filter((e) => e.seq > after && (runId === undefined || e.runId === runId)).slice(0, limit));
    }
    snapshot(options = {}) {
        return this.tx((tx) => {
            const at = this.nowOf(undefined);
            const config = this.configIn(tx);
            const queue = this.queueIn(tx).filter((id) => { const r = tx.get('runs', 'run:' + id); return r?.value.status === 'queued'; });
            const runs = this.allRuns(tx);
            const triggers = tx.list('triggers', 'trg:').map((r) => clone(r.value)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).slice(0, options.triggerLimit ?? AUTOMATION_LIMITS.maxTriggers);
            const events = options.includeEvents === true ? tx.list('events').map((r) => clone(r.value)).slice(-(options.eventLimit === undefined ? 100 : integer(options.eventLimit, 'eventLimit', 1, 500))) : undefined;
            return { ok: true, schema: AUTOMATION_SCHEMA, format: AUTOMATION_FORMAT, generatedAt: at, config, revision: tx.get('meta', 'configRevision')?.value ?? 1, queue, runs, triggers, ...(events !== undefined ? { events } : {}) };
        });
    }
    setConfig(raw, options = {}) {
        const input = assertPlainRecord(raw, 'config');
        expectOnlyKeys(input, ['maxConcurrentRuns', 'maxCatchUpOccurrences', 'defaultLeaseMs'], 'config');
        if (Object.keys(input).length === 0)
            invalid('config must contain at least one field');
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        return this.tx((tx) => this.receipt(tx, requestId, 'config.set', actor, input, at, () => {
            const current = this.configIn(tx);
            const revision = tx.get('meta', 'configRevision')?.value ?? 1;
            if (options.expectedRevision !== undefined && (typeof options.expectedRevision !== 'number' || !Number.isSafeInteger(options.expectedRevision) || options.expectedRevision < 0))
                invalid('expectedRevision must be a non-negative integer');
            if (options.expectedRevision !== undefined && options.expectedRevision !== revision)
                throw new AutomationError(409, 'revision_conflict', 'configuration changed; refresh and retry', { currentRevision: revision, expectedRevision: options.expectedRevision });
            if (input.maxConcurrentRuns !== undefined)
                current.maxConcurrentRuns = integer(input.maxConcurrentRuns, 'maxConcurrentRuns', 1, 32);
            if (input.maxCatchUpOccurrences !== undefined)
                current.maxCatchUpOccurrences = integer(input.maxCatchUpOccurrences, 'maxCatchUpOccurrences', 1, 1000);
            if (input.defaultLeaseMs !== undefined)
                current.defaultLeaseMs = integer(input.defaultLeaseMs, 'defaultLeaseMs', 1000, 3_600_000);
            this.setMeta(tx, 'config', current);
            this.setMeta(tx, 'configRevision', revision + 1);
            this.audit(tx, at, 'config_updated', actor, { details: { revision: revision + 1, maxConcurrentRuns: current.maxConcurrentRuns } });
            return { ok: true, config: current, revision: revision + 1, replayed: false };
        }).value, at);
    }
    startRun(runId, options = {}) {
        const id = normalizeId(runId, 'runId');
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        const front = options.front === true;
        return this.tx((tx) => this.receipt(tx, requestId, 'run.start', actor, { runId: id, expectedRevision: options.expectedRevision, front }, at, () => {
            const run = this.readRun(tx, id);
            this.requireRevision(run, options.expectedRevision);
            if (run.status !== 'staged')
                throw new AutomationError(409, 'run_not_staged', 'only a staged run can be started', { runId: id, status: run.status });
            run.status = 'queued';
            this.bump(run);
            this.storeRun(tx, run, at);
            const queue = this.queueIn(tx);
            if (front)
                queue.unshift(id);
            else
                queue.push(id);
            this.setMeta(tx, 'queue', queue);
            this.audit(tx, at, 'run_started', actor, { runId: id, details: { status: 'queued', revision: run.revision } });
            tx.put('runs', 'run:' + id, run);
            return { ok: true, run: clone(run), replayed: false };
        }).value, at);
    }
    pauseRun(runId, options = {}) {
        const id = normalizeId(runId, 'runId');
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        const reason = text(options.reason, 'reason', 500, false);
        return this.tx((tx) => this.receipt(tx, requestId, 'run.pause', actor, { runId: id, expectedRevision: options.expectedRevision, reason }, at, () => {
            const run = this.readRun(tx, id);
            this.requireRevision(run, options.expectedRevision);
            if (run.status === 'paused')
                return { ok: true, run: clone(run), replayed: false, changed: false };
            if (isGithubTerminal(run.status) || run.status === 'cancelling')
                throw new AutomationError(409, 'run_terminal', 'run cannot be paused from status ' + run.status, { runId: id, status: run.status });
            if (run.status !== 'queued' && run.status !== 'running' && run.status !== 'waiting_approval')
                throw new AutomationError(409, 'run_not_running', 'run cannot be paused from status ' + run.status, { runId: id, status: run.status });
            if (run.status === 'queued')
                this.setMeta(tx, 'queue', this.queueIn(tx).filter((q) => q !== id));
            run.status = 'paused';
            delete run.finishedAt;
            this.bump(run);
            this.storeRun(tx, run, at);
            this.audit(tx, at, 'run_paused', actor, { runId: id, details: { revision: run.revision } });
            return { ok: true, run: clone(run), replayed: false, changed: true };
        }).value, at);
    }
    resumeRun(runId, options = {}) {
        const id = normalizeId(runId, 'runId');
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        const front = options.front === true;
        return this.tx((tx) => this.receipt(tx, requestId, 'run.resume', actor, { runId: id, expectedRevision: options.expectedRevision, front }, at, () => {
            const run = this.readRun(tx, id);
            this.requireRevision(run, options.expectedRevision);
            if (run.status === 'queued')
                return { ok: true, run: clone(run), replayed: false, changed: false };
            if (isGithubTerminal(run.status) || run.status === 'cancelling')
                throw new AutomationError(409, 'run_terminal', 'run cannot be resumed from status ' + run.status, { runId: id, status: run.status });
            if (run.status !== 'paused')
                throw new AutomationError(409, 'run_not_running', 'only a paused run can be resumed', { runId: id, status: run.status });
            const hasRunning = run.steps.some((s) => s.status === 'running');
            run.status = hasRunning ? 'running' : 'queued';
            this.bump(run);
            this.storeRun(tx, run, at);
            if (!hasRunning) {
                const queue = this.queueIn(tx).filter((q) => q !== id);
                if (front)
                    queue.unshift(id);
                else
                    queue.push(id);
                this.setMeta(tx, 'queue', queue);
            }
            this.audit(tx, at, 'run_resumed', actor, { runId: id, details: { revision: run.revision } });
            tx.put('runs', 'run:' + id, run);
            return { ok: true, run: clone(run), replayed: false, changed: true };
        }).value, at);
    }
    cancelRun(runId, options = {}) {
        const id = normalizeId(runId, 'runId');
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        const reason = text(options.reason, 'reason', 500, false);
        return this.tx((tx) => this.receipt(tx, requestId, 'run.cancel', actor, { runId: id, expectedRevision: options.expectedRevision, reason }, at, () => {
            const run = this.readRun(tx, id);
            this.requireRevision(run, options.expectedRevision);
            if (run.status === 'cancelled')
                return { ok: true, run: clone(run), replayed: false, changed: false };
            if (isGithubTerminal(run.status))
                throw new AutomationError(409, 'run_terminal', 'run is already terminal: ' + run.status, { runId: id, status: run.status });
            if (run.status === 'cancelling')
                return { ok: true, run: clone(run), replayed: false, changed: false };
            this.setMeta(tx, 'queue', this.queueIn(tx).filter((q) => q !== id));
            const hasRunning = run.steps.some((s) => s.status === 'running');
            run.status = hasRunning ? 'cancelling' : 'cancelled';
            if (!hasRunning) {
                this.cancelOpenSteps(run);
                run.finishedAt = at;
            }
            this.bump(run);
            this.storeRun(tx, run, at);
            this.audit(tx, at, 'run_cancel_requested', actor, { runId: id, details: { status: run.status, reasonProvided: reason !== undefined } });
            if (run.status === 'cancelled')
                this.audit(tx, at, 'run_cancelled', actor, { runId: id, details: { immediate: true, revision: run.revision } });
            return { ok: true, run: clone(run), replayed: false, changed: true };
        }).value, at);
    }
    reorderRun(runId, input, options = {}) {
        const id = normalizeId(runId, 'runId');
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        const raw = assertPlainRecord(input, 'reorder');
        expectOnlyKeys(raw, ['expectedRevision', 'position', 'beforeRunId', 'afterRunId'], 'reorder');
        const selectors = [raw.position !== undefined, raw.beforeRunId !== undefined, raw.afterRunId !== undefined].filter(Boolean).length;
        if (selectors !== 1)
            invalid('reorder requires exactly one of position, beforeRunId or afterRunId');
        const position = raw.position === undefined ? undefined : integer(raw.position, 'position', 0, AUTOMATION_LIMITS.maxRuns - 1);
        const before = raw.beforeRunId === undefined ? undefined : normalizeId(raw.beforeRunId, 'beforeRunId');
        const after = raw.afterRunId === undefined ? undefined : normalizeId(raw.afterRunId, 'afterRunId');
        return this.tx((tx) => this.receipt(tx, requestId, 'run.reorder', actor, { runId: id, expectedRevision: input.expectedRevision, position, before, after }, at, () => {
            const run = this.readRun(tx, id);
            this.requireRevision(run, input.expectedRevision);
            if (run.status !== 'queued')
                throw new AutomationError(409, 'run_not_queued', 'only queued runs can be reordered', { runId: id, status: run.status });
            const queue = this.queueIn(tx).filter((q) => q !== id);
            if (before !== undefined && before === id)
                invalid('beforeRunId cannot reference the moved run');
            if (after !== undefined && after === id)
                invalid('afterRunId cannot reference the moved run');
            let index;
            if (position !== undefined)
                index = Math.min(position, queue.length);
            else if (before !== undefined) {
                const i = queue.indexOf(before);
                if (i < 0)
                    throw new AutomationError(409, 'run_not_queued', 'beforeRunId is not queued', { beforeRunId: before });
                index = i;
            }
            else {
                const i = queue.indexOf(after);
                if (i < 0)
                    throw new AutomationError(409, 'run_not_queued', 'afterRunId is not queued', { afterRunId: after });
                index = i + 1;
            }
            queue.splice(index, 0, id);
            this.setMeta(tx, 'queue', queue);
            this.bump(run);
            this.storeRun(tx, run, at);
            this.audit(tx, at, 'run_reordered', actor, { runId: id, details: { position: index, revision: run.revision } });
            return { ok: true, run: clone(run), queue: [...queue], replayed: false };
        }).value, at);
    }
    approveStep(runId, stepId, options = {}) {
        const id = normalizeId(runId, 'runId');
        const sid = normalizeId(stepId, 'stepId');
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        const note = optionalRawText(options.note, 'note', 1000);
        return this.tx((tx) => this.receipt(tx, requestId, 'step.approve', actor, { runId: id, stepId: sid, expectedRevision: options.expectedRevision, note, approvalId: options.approvalId }, at, () => {
            const run = this.readRun(tx, id);
            this.requireRevision(run, options.expectedRevision);
            const step = run.steps.find((s) => s.id === sid);
            if (step === undefined)
                throw new AutomationError(404, 'not_found', 'step not found: ' + sid, { runId: id, stepId: sid });
            if (step.status !== 'awaiting_approval')
                throw new AutomationError(409, 'step_not_awaiting_approval', 'step is not awaiting approval', { runId: id, stepId: sid, status: step.status });
            const approvalId = options.approvalId === undefined ? 'apr_' + randomUUID() : normalizeId(options.approvalId, 'approvalId');
            step.approval = { approvalId, approvedBy: actor, approvedAt: at, ...(note !== undefined ? { note } : {}), digest: stepDigest(run.id, step) };
            step.status = 'pending';
            delete step.error;
            this.bump(run);
            this.refreshRun(tx, run, at);
            this.storeRun(tx, run, at);
            this.audit(tx, at, 'step_approved', actor, { runId: id, stepId: sid, details: { approvalId, revision: run.revision } });
            return { ok: true, run: clone(run), replayed: false };
        }).value, at);
    }
    resolveUnknownStep(runId, stepId, options = {}) {
        const id = normalizeId(runId, 'runId');
        const sid = normalizeId(stepId, 'stepId');
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        const resolution = options.resolution;
        if (resolution !== 'completed' && resolution !== 'failed' && resolution !== 'retry')
            invalid('resolution must be completed, failed or retry');
        const note = text(options.note, 'note', 1000, false);
        const errorText = text(options.error, 'error', 4000, false);
        const output = resolution === 'completed' ? this.assertSerializableOutput(options.output, 'output') : undefined;
        return this.tx((tx) => this.receipt(tx, requestId, 'step.resolve_unknown', actor, { runId: id, stepId: sid, expectedRevision: options.expectedRevision, resolution, output, error: errorText, note }, at, () => {
            const run = this.readRun(tx, id);
            this.requireRevision(run, options.expectedRevision);
            const step = run.steps.find((s) => s.id === sid);
            if (step === undefined)
                throw new AutomationError(404, 'not_found', 'step not found: ' + sid, { runId: id, stepId: sid });
            if (step.status !== 'unknown')
                throw new AutomationError(409, 'step_not_unknown', 'step outcome is not unknown', { runId: id, stepId: sid, status: step.status });
            if (resolution === 'completed') {
                step.status = 'completed';
                if (output !== undefined)
                    step.output = clone(output);
                else
                    delete step.output;
                delete step.error;
                step.finishedAt = at;
            }
            else if (resolution === 'failed') {
                step.status = 'failed';
                step.error = errorText ?? 'Resolved as failed by operator';
                step.finishedAt = at;
            }
            else {
                step.status = step.sideEffect && effectiveApproval(run.approvalPolicy, step) ? 'awaiting_approval' : 'pending';
                delete step.error;
                delete step.finishedAt;
                delete step.dispatch;
                if (step.status === 'awaiting_approval')
                    delete step.approval;
            }
            this.bump(run);
            this.refreshRun(tx, run, at);
            this.storeRun(tx, run, at);
            this.audit(tx, at, 'step_unknown_resolved', actor, { runId: id, stepId: sid, details: { resolution, revision: run.revision } });
            return { ok: true, run: clone(run), replayed: false };
        }).value, at);
    }
    applyStepResult(tx, run, step, raw, at, actor) {
        const result = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        let status = result.status;
        let output;
        let errorText = typeof result.error === 'string' ? result.error.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, 4000) : undefined;
        let retryable = result.retryable !== false;
        if (status !== 'completed' && status !== 'failed' && status !== 'unknown') {
            errorText = 'executor returned an invalid result';
            status = step.sideEffect ? 'unknown' : 'failed';
        }
        if (status === 'unknown' && !step.sideEffect) {
            status = 'failed';
            retryable = true;
            errorText = errorText ?? 'safe step reported unknown outcome; retry is safe';
        }
        if (status === 'completed') {
            try {
                output = result.output === undefined || result.output === null ? result.output : jsonValue(result.output, 'output', AUTOMATION_LIMITS.maxOutputBytes);
            }
            catch (error) {
                if (error instanceof AutomationError) {
                    status = step.sideEffect ? 'unknown' : 'failed';
                    errorText = 'executor returned invalid or oversized output' + (step.sideEffect ? ' after an external side effect' : '');
                    retryable = false;
                }
                else
                    throw error;
            }
        }
        delete step.dispatch;
        if (status === 'completed') {
            step.status = 'completed';
            if (output !== undefined)
                step.output = clone(output);
            else
                delete step.output;
            delete step.error;
            step.finishedAt = at;
            this.audit(tx, at, 'step_completed', actor, { runId: run.id, stepId: step.id, details: { attempt: step.attemptCount, revision: run.revision + 1 } });
        }
        else if (status === 'unknown' || (status === 'failed' && step.sideEffect)) {
            step.status = 'unknown';
            step.error = errorText ?? 'external step outcome is unknown';
            step.finishedAt = at;
            this.audit(tx, at, 'step_unknown', actor, { runId: run.id, stepId: step.id, details: { attempt: step.attemptCount, revision: run.revision + 1 } });
        }
        else if (retryable && step.attemptCount < step.maxAttempts) {
            step.status = 'pending';
            step.error = errorText ?? 'executor reported failure';
            delete step.finishedAt;
            this.audit(tx, at, 'step_retry_scheduled', actor, { runId: run.id, stepId: step.id, details: { attempt: step.attemptCount, maxAttempts: step.maxAttempts } });
        }
        else {
            step.status = 'failed';
            step.error = errorText ?? 'executor reported failure';
            step.finishedAt = at;
            this.audit(tx, at, 'step_failed', actor, { runId: run.id, stepId: step.id, details: { attempt: step.attemptCount, revision: run.revision + 1 } });
        }
        this.bump(run);
        this.refreshRun(tx, run, at, actor);
        this.storeRun(tx, run, at);
    }
    completeStep(token, result, options = {}) {
        if (typeof token !== 'string' || token.length < 8 || token.length > 200)
            invalid('dispatch token is invalid');
        const at = this.nowOf(options.now);
        if (options.workerId !== undefined && (typeof options.workerId !== 'string' || !WORKER_RE.test(options.workerId)))
            invalid('workerId is invalid');
        return this.tx((tx) => {
            for (const run of this.allRuns(tx))
                for (const step of run.steps) {
                    if (step.dispatch?.token !== token)
                        continue;
                    if (step.status !== 'running')
                        throw new AutomationError(409, 'lease_lost', 'dispatch fence is no longer active', { runId: run.id, stepId: step.id });
                    if (options.workerId !== undefined && step.dispatch.workerId !== options.workerId)
                        throw new AutomationError(409, 'lease_lost', 'dispatch token belongs to another worker', { runId: run.id, stepId: step.id });
                    if (at >= step.dispatch.leaseExpiresAt)
                        throw new AutomationError(409, 'lease_expired', 'dispatch lease expired before completion was recorded', { runId: run.id, stepId: step.id });
                    this.applyStepResult(tx, run, step, result, at, 'automation-worker');
                    return { ok: true, run: clone(run), step: clone(step) };
                }
            throw new AutomationError(409, 'lease_lost', 'dispatch token is unknown or already completed');
        }, at);
    }
    heartbeat(token, workerId, options = {}) {
        if (typeof token !== 'string' || token.length < 8 || token.length > 200)
            invalid('dispatch token is invalid');
        if (typeof workerId !== 'string' || !WORKER_RE.test(workerId))
            invalid('workerId is invalid');
        const at = this.nowOf(options.now);
        return this.tx((tx) => {
            const configured = this.configIn(tx).defaultLeaseMs;
            const leaseMs = options.leaseMs === undefined ? configured : integer(options.leaseMs, 'leaseMs', 1000, 3_600_000);
            for (const run of this.allRuns(tx))
                for (const step of run.steps) {
                    if (step.dispatch?.token !== token)
                        continue;
                    if (step.status !== 'running')
                        throw new AutomationError(409, 'lease_lost', 'dispatch fence is no longer active', { runId: run.id, stepId: step.id });
                    if (step.dispatch.workerId !== workerId)
                        throw new AutomationError(409, 'lease_lost', 'dispatch token belongs to another worker', { runId: run.id, stepId: step.id });
                    if (at >= step.dispatch.leaseExpiresAt)
                        throw new AutomationError(409, 'lease_expired', 'dispatch lease already expired', { runId: run.id, stepId: step.id });
                    step.dispatch.leaseExpiresAt = at + leaseMs;
                    run.updatedAt = at;
                    tx.put('runs', 'run:' + run.id, run);
                    return { ok: true, runId: run.id, stepId: step.id, leaseExpiresAt: step.dispatch.leaseExpiresAt };
                }
            throw new AutomationError(409, 'lease_lost', 'dispatch token is unknown or already completed');
        }, at);
    }
    expireLeases(tx, at) {
        const recoveredSteps = [];
        const finalizedRuns = [];
        for (const run of this.allRuns(tx)) {
            let touched = false;
            const before = run.status;
            for (const step of run.steps) {
                if (step.status !== 'running' || step.dispatch === undefined || step.dispatch.leaseExpiresAt > at)
                    continue;
                touched = true;
                delete step.dispatch;
                step.finishedAt = at;
                if (step.sideEffect) {
                    step.status = 'unknown';
                    step.error = 'worker lease expired during an external side-effect step; outcome unknown';
                }
                else if (step.attemptCount >= step.maxAttempts) {
                    step.status = 'failed';
                    step.error = 'worker lease expired after the maximum number of attempts';
                }
                else {
                    step.status = 'pending';
                    step.error = 'worker lease expired; safe step returned to the queue';
                    delete step.finishedAt;
                }
                recoveredSteps.push({ runId: run.id, stepId: step.id, status: step.status });
            }
            if (!touched)
                continue;
            this.bump(run);
            this.refreshRun(tx, run, at, 'automation-recovery');
            this.storeRun(tx, run, at);
            if (before === 'cancelling' && run.status === 'cancelled')
                finalizedRuns.push(run.id);
            this.audit(tx, at, 'leases_recovered', 'automation-recovery', { runId: run.id, details: { status: run.status, recovered: recoveredSteps.filter((s) => s.runId === run.id).length } });
        }
        return { recoveredSteps, finalizedRuns };
    }
    recover(options = {}) {
        const at = this.nowOf(options.now);
        return this.tx((tx) => { const report = this.expireLeases(tx, at); return { ok: true, now: at, recoveredSteps: report.recoveredSteps, finalizedRuns: report.finalizedRuns }; }, at);
    }
    claimNext(tx, workerId, at, leaseMs) {
        const recoveredSteps = this.expireLeases(tx, at).recoveredSteps;
        const config = this.configIn(tx);
        let queue = this.queueIn(tx).filter((id) => tx.get('runs', 'run:' + id)?.value.status === 'queued');
        this.setMeta(tx, 'queue', queue);
        let active = this.allRuns(tx).filter((r) => r.status === 'running' || r.status === 'cancelling');
        while (active.length < config.maxConcurrentRuns && queue.length > 0) {
            const id = queue.shift();
            this.setMeta(tx, 'queue', queue);
            const run = tx.get('runs', 'run:' + id)?.value;
            if (run === undefined || run.status !== 'queued')
                continue;
            run.status = 'running';
            if (run.startedAt === undefined)
                run.startedAt = at;
            this.bump(run);
            this.refreshRun(tx, run, at);
            this.storeRun(tx, run, at);
            this.audit(tx, at, 'run_activated', 'automation-scheduler', { runId: id, details: { status: run.status, revision: run.revision } });
            if (run.status === 'running')
                active = [...active, run];
        }
        const running = this.allRuns(tx).filter((r) => r.status === 'running').sort((a, b) => (a.startedAt ?? a.createdAt) - (b.startedAt ?? b.createdAt) || a.id.localeCompare(b.id));
        for (const run of running) {
            if (run.steps.some((s) => s.status === 'running'))
                continue;
            const step = run.steps.find((s) => this.readyStep(s, run));
            if (step === undefined) {
                const before = run.status;
                this.refreshRun(tx, run, at);
                if (run.status !== before) {
                    this.bump(run);
                    this.storeRun(tx, run, at);
                }
                continue;
            }
            step.status = 'running';
            step.attemptCount += 1;
            const token = randomUUID();
            step.dispatch = { token, workerId, leasedAt: at, leaseExpiresAt: at + leaseMs, attempt: step.attemptCount };
            if (step.startedAt === undefined)
                step.startedAt = at;
            delete step.finishedAt;
            delete step.error;
            this.bump(run);
            this.storeRun(tx, run, at);
            this.audit(tx, at, 'step_claimed', 'automation-worker', { runId: run.id, stepId: step.id, details: { attempt: step.attemptCount, sideEffect: step.sideEffect } });
            const claim = { runId: run.id, stepId: step.id, attempt: step.attemptCount, token, idempotencyKey: 'agent-teams:automation:' + run.id + ':' + step.id + ':' + String(step.attemptCount), run: clone(run), step: clone(step) };
            return { claim, recoveredSteps };
        }
        return { claim: undefined, recoveredSteps };
    }
    async tick(workerId, options = {}) {
        this.ensureOpen();
        if (typeof workerId !== 'string' || !WORKER_RE.test(workerId))
            invalid('workerId must match [A-Za-z0-9][A-Za-z0-9_.:-]{0,127}');
        const executor = options.executor ?? this.executor;
        if (typeof executor !== 'function')
            throw new AutomationError(400, 'invalid_request', 'an executor is required to tick automation');
        const at = this.nowOf(options.now);
        const configuredLease = this.tx((tx) => this.configIn(tx).defaultLeaseMs, at);
        const leaseMs = options.leaseMs === undefined ? configuredLease : integer(options.leaseMs, 'leaseMs', 1000, 3_600_000);
        const maxSteps = options.maxSteps === undefined ? AUTOMATION_LIMITS.maxStepsPerTick : integer(options.maxSteps, 'maxSteps', 1, AUTOMATION_LIMITS.maxStepsPerTick);
        const actor = actorOf(options.actor, 'automation-worker');
        const result = { workerId, now: at, processed: [], schedulesCreated: [], recoveredSteps: [], errors: [] };
        if (options.processTriggers !== false) {
            try {
                const due = this.materializeDueSchedules({ now: at, actor: 'scheduler' });
                result.schedulesCreated.push(...due.createdRunIds);
            }
            catch (error) {
                if (error instanceof AutomationError && error.code === 'state_unavailable')
                    throw error;
                result.errors.push({ runId: '', stepId: '', code: error instanceof AutomationError ? error.code : 'trigger_error', message: error instanceof Error ? error.message : String(error) });
            }
        }
        const recovery = this.recover({ now: at });
        result.recoveredSteps.push(...recovery.recoveredSteps);
        for (let processed = 0; processed < maxSteps; processed++) {
            const claimed = this.tx((tx) => this.claimNext(tx, workerId, at, leaseMs), at);
            if (claimed.claim === undefined)
                break;
            const claim = claimed.claim;
            const context = { runId: claim.runId, runName: claim.run.name, stepId: claim.stepId, step: clone(claim.step), run: clone(claim.run), attempt: claim.attempt, dispatchToken: claim.token, idempotencyKey: claim.idempotencyKey, now: at, actor };
            let raw;
            try {
                raw = await executor(context);
            }
            catch (error) {
                const message = 'executor threw: ' + (error instanceof Error ? error.message : String(error));
                raw = claim.step.sideEffect ? { status: 'unknown', error: message + ' (external outcome unknown)' } : { status: 'failed', error: message, retryable: true };
            }
            try {
                const completionAt = options.now === undefined ? this.nowOf(undefined) : at;
                const done = this.completeStep(claim.token, raw, { workerId, now: completionAt });
                result.processed.push({ runId: claim.runId, stepId: claim.stepId, attempt: claim.attempt, status: done.step.status, idempotencyKey: claim.idempotencyKey });
            }
            catch (error) {
                result.errors.push({ runId: claim.runId, stepId: claim.stepId, code: error instanceof AutomationError ? error.code : 'completion_failed', message: error instanceof Error ? error.message : String(error) });
            }
        }
        return result;
    }
    downstreamClosure(parent, startId) {
        const closure = new Set([startId]);
        let changed = true;
        while (changed) {
            changed = false;
            for (const s of parent.steps)
                if (!closure.has(s.id) && s.dependsOn.some((d) => closure.has(d))) {
                    closure.add(s.id);
                    changed = true;
                }
        }
        return closure;
    }
    deriveRun(tx, parent, kind, fromStepId, input, actor, at, requestId) {
        if (parent.steps.some((s) => s.status === 'running'))
            throw new AutomationError(409, 'run_not_running', 'cannot branch a run while a step is still running; pause and wait for the in-flight step to finish', { runId: parent.id });
        let target;
        let reset;
        if (kind === 'clone') {
            reset = new Set(parent.steps.filter((s) => s.status !== 'completed').map((s) => s.id));
        }
        else {
            if (kind === 'rerun_from') {
                if (fromStepId === undefined)
                    invalid('fromStepId is required for rerun_from');
                target = parent.steps.find((s) => s.id === fromStepId);
                if (target === undefined)
                    throw new AutomationError(404, 'not_found', 'fromStepId not found in parent run', { runId: parent.id, stepId: fromStepId });
            }
            else {
                target = parent.steps.find((s) => s.status === 'failed' || s.status === 'unknown');
                if (target === undefined)
                    throw new AutomationError(409, 'no_failed_step', 'parent run has no failed or unknown step to rerun', { runId: parent.id });
            }
            if (target.status === 'running')
                throw new AutomationError(409, 'run_not_running', 'cannot rerun a step that is still running', { runId: parent.id, stepId: target.id });
            if (target.status === 'completed' && target.sideEffect)
                throw new AutomationError(409, 'unsafe_rerun', 'refusing to repeat a completed external side-effect step', { runId: parent.id, stepId: target.id });
            reset = this.downstreamClosure(parent, target.id);
            const repeated = parent.steps.filter((s) => reset.has(s.id) && s.status === 'completed' && s.sideEffect);
            if (repeated.length > 0)
                throw new AutomationError(409, 'unsafe_rerun', 'rerun would repeat completed external side-effect steps', { runId: parent.id, stepIds: repeated.map((s) => s.id) });
        }
        const unknownEffects = parent.steps.filter((s) => reset.has(s.id) && s.status === 'unknown' && s.sideEffect);
        if (unknownEffects.length > 0)
            throw new AutomationError(409, 'unsafe_rerun', 'resolve unknown external side-effect outcomes before branching or rerunning', { runId: parent.id, stepIds: unknownEffects.map((s) => s.id) });
        this.checkCapacity(tx);
        const id = 'run_' + randomUUID();
        const steps = [];
        for (const original of parent.steps) {
            if (reset.has(original.id)) {
                const fresh = { id: original.id, runId: id, index: original.index, title: original.title, action: original.action, input: clone(original.input), dependsOn: [...original.dependsOn], sideEffect: original.sideEffect, requiresApproval: original.requiresApproval, maxAttempts: original.maxAttempts, attemptCount: 0, status: 'pending' };
                if (effectiveApproval(parent.approvalPolicy, fresh))
                    fresh.status = 'awaiting_approval';
                steps.push(fresh);
            }
            else {
                const reused = { ...clone(original), runId: id, status: 'completed', reusedFromRunId: parent.id };
                delete reused.dispatch;
                steps.push(reused);
            }
        }
        const child = { id, name: input.name ?? parent.name + ' (' + kind.replace('_', ' ') + ')', ...(input.description !== undefined ? { description: input.description } : parent.description !== undefined ? { description: parent.description } : {}), ...(parent.teamId !== undefined ? { teamId: parent.teamId } : {}), status: input.staged === true ? 'staged' : 'queued', priority: parent.priority, revision: 1, createdAt: at, updatedAt: at, createdBy: actor, ...(requestId !== undefined ? { requestId } : {}), parentRunId: parent.id, branchKind: kind, ...(target !== undefined ? { branchPointStepId: target.id } : {}), approvalPolicy: parent.approvalPolicy, steps, ...(parent.github !== undefined ? { github: clone(parent.github) } : {}) };
        this.storeRun(tx, child, at);
        if (child.status === 'queued') {
            const queue = this.queueIn(tx);
            queue.push(id);
            this.setMeta(tx, 'queue', queue);
        }
        this.audit(tx, at, 'run_branched', actor, { runId: id, details: { parentRunId: parent.id, kind, reused: steps.filter((s) => s.reusedFromRunId !== undefined).length, reset: reset.size } });
        delete child.replayed;
        return { ...clone(child), replayed: false };
    }
    rerunRun(runId, options = {}) {
        const id = normalizeId(runId, 'runId');
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        const name = options.name === undefined ? undefined : text(options.name, 'name', 160);
        const description = options.description === undefined ? undefined : optionalRawText(options.description, 'description', 4000);
        const fromStepId = options.fromStepId === undefined ? undefined : normalizeId(options.fromStepId, 'fromStepId');
        const staged = booleanOr(options.staged, 'staged', false);
        const kind = fromStepId === undefined ? 'rerun_failed' : 'rerun_from';
        return this.tx((tx) => this.receipt(tx, requestId, 'run.rerun', actor, { runId: id, kind, fromStepId, name, description, staged }, at, () => { const parent = this.readRun(tx, id); return this.deriveRun(tx, parent, kind, fromStepId, { ...(name !== undefined ? { name } : {}), ...(description !== undefined ? { description } : {}), staged }, actor, at, requestId); }).value, at);
    }
    forkRun(runId, options = {}) {
        const id = normalizeId(runId, 'runId');
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        const mode = options.mode ?? 'clone';
        if (mode !== 'clone' && mode !== 'rerun_failed' && mode !== 'rerun_from')
            invalid('mode must be clone, rerun_failed or rerun_from');
        const name = options.name === undefined ? undefined : text(options.name, 'name', 160);
        const description = options.description === undefined ? undefined : optionalRawText(options.description, 'description', 4000);
        const fromStepId = options.fromStepId === undefined ? undefined : normalizeId(options.fromStepId, 'fromStepId');
        const staged = booleanOr(options.staged, 'staged', false);
        if (mode === 'rerun_from' && fromStepId === undefined)
            invalid('fromStepId is required when mode is rerun_from');
        return this.tx((tx) => this.receipt(tx, requestId, 'run.fork', actor, { runId: id, mode, fromStepId, name, description, staged }, at, () => { const parent = this.readRun(tx, id); return this.deriveRun(tx, parent, mode, fromStepId, { ...(name !== undefined ? { name } : {}), ...(description !== undefined ? { description } : {}), staged }, actor, at, requestId); }).value, at);
    }
    compareRuns(baseRunId, candidateRunId, options = {}) {
        const baseId = normalizeId(baseRunId, 'baseRunId');
        const candidateId = normalizeId(candidateRunId, 'candidateRunId');
        const at = this.nowOf(options.now);
        return this.tx((tx) => {
            const base = this.readRun(tx, baseId);
            const candidate = this.readRun(tx, candidateId);
            const steps = [];
            for (const b of base.steps) {
                const c = candidate.steps.find((s) => s.id === b.id);
                const baseStatus = b.status;
                const candidateStatus = c?.status ?? 'missing';
                const outputChanged = c === undefined ? b.output !== undefined : automationDigest(comparableOutput(b.output)) !== automationDigest(comparableOutput(c.output));
                const sameOutcome = c !== undefined && baseStatus === candidateStatus && !outputChanged;
                steps.push({ stepId: b.id, title: b.title, baseStatus, candidateStatus, baseReused: b.reusedFromRunId !== undefined, candidateReused: c?.reusedFromRunId !== undefined, outputChanged, sameOutcome });
            }
            for (const c of candidate.steps)
                if (!base.steps.some((b) => b.id === c.id))
                    steps.push({ stepId: c.id, title: c.title, baseStatus: 'missing', candidateStatus: c.status, baseReused: false, candidateReused: c.reusedFromRunId !== undefined, outputChanged: true, sameOutcome: false });
            const count = (run, statuses) => run.steps.filter((s) => statuses.includes(s.status)).length;
            const sameStatus = base.status === candidate.status;
            const sameOutcome = sameStatus && steps.every((s) => s.sameOutcome);
            return { ok: true, schema: 'agent-teams-run-comparison', baseRunId: base.id, candidateRunId: candidate.id, generatedAt: at, baseStatus: base.status, candidateStatus: candidate.status, sameStatus, sameOutcome, steps, completedBase: count(base, ['completed']), completedCandidate: count(candidate, ['completed']), failedBase: count(base, ['failed', 'unknown']), failedCandidate: count(candidate, ['failed', 'unknown']), changedSteps: steps.filter((s) => !s.sameOutcome || s.outputChanged).map((s) => s.stepId), reusedStepsCandidate: candidate.steps.filter((s) => s.reusedFromRunId !== undefined).map((s) => s.id) };
        }, at);
    }
    getTrigger(triggerId) { const id = normalizeId(triggerId, 'triggerId'); return this.tx((tx) => { const record = tx.get('triggers', 'trg:' + id); if (record === undefined)
        throw new AutomationError(404, 'not_found', 'trigger not found: ' + id, { triggerId: id }); return clone(record.value); }); }
    listTriggers() { return this.tx((tx) => tx.list('triggers', 'trg:').map((r) => clone(r.value)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))); }
    saveTrigger(raw, options = {}) {
        const input = assertPlainRecord(raw, 'trigger');
        expectOnlyKeys(input, ['id', 'name', 'description', 'type', 'enabled', 'run', 'intervalMs', 'startAt', 'github'], 'trigger');
        const type = input.type;
        if (!AUTOMATION_TRIGGER_TYPES.includes(type))
            invalid('trigger.type must be manual, schedule or github');
        const name = text(input.name, 'trigger.name', 160);
        const description = input.description === undefined ? undefined : optionalRawText(input.description, 'trigger.description', 2000);
        if (input.enabled !== undefined && typeof input.enabled !== 'boolean')
            invalid('trigger.enabled must be a boolean');
        const enabled = input.enabled === undefined ? true : input.enabled;
        const template = normalizeTemplate(input.run, 'trigger.run');
        let intervalMs;
        let startAt;
        let github;
        if (type === 'schedule') {
            if (input.intervalMs === undefined)
                invalid('schedule triggers require intervalMs');
            intervalMs = integer(input.intervalMs, 'intervalMs', 1000, 2_592_000_000);
            if (input.startAt !== undefined)
                startAt = timestamp(input.startAt, 'startAt', 0);
            if (input.github !== undefined)
                invalid('schedule triggers cannot define github filters');
        }
        else if (type === 'github') {
            if (input.github === undefined)
                invalid('github triggers require github filter');
            github = normalizeGithubFilter(input.github);
            if (input.intervalMs !== undefined || input.startAt !== undefined)
                invalid('github triggers cannot define schedule fields');
        }
        else {
            if (input.intervalMs !== undefined || input.startAt !== undefined)
                invalid('manual triggers cannot define schedule fields');
            if (input.github !== undefined)
                invalid('manual triggers cannot define github filters');
        }
        if (options.expectedRevision !== undefined && (typeof options.expectedRevision !== 'number' || !Number.isSafeInteger(options.expectedRevision) || options.expectedRevision < 0))
            invalid('expectedRevision must be a non-negative integer');
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        return this.tx((tx) => this.receipt(tx, requestId, 'trigger.save', actor, { id: input.id ?? null, name, description: description ?? null, type, enabled, run: template, intervalMs: intervalMs ?? null, startAt: startAt ?? null, github: github ?? null, expectedRevision: options.expectedRevision ?? null }, at, () => {
            let existing;
            let requestedId;
            if (input.id !== undefined) {
                requestedId = normalizeId(input.id, 'trigger.id');
                const record = tx.get('triggers', 'trg:' + requestedId);
                existing = record === undefined ? undefined : clone(record.value);
            }
            if (existing === undefined) {
                if (options.expectedRevision !== undefined && options.expectedRevision !== 0)
                    throw new AutomationError(409, 'revision_conflict', 'trigger does not exist at the expected revision', { currentRevision: 0, expectedRevision: options.expectedRevision });
                if (tx.list('triggers', 'trg:').length >= AUTOMATION_LIMITS.maxTriggers)
                    throw new AutomationError(409, 'limit', 'trigger limit reached (' + String(AUTOMATION_LIMITS.maxTriggers) + ')');
            }
            else {
                if (options.expectedRevision === undefined)
                    invalid('expectedRevision is required when updating a trigger');
                if (existing.revision !== options.expectedRevision)
                    throw new AutomationError(409, 'revision_conflict', 'trigger changed; refresh and retry with the current revision', { triggerId: existing.id, currentRevision: existing.revision, expectedRevision: options.expectedRevision });
                if (existing.type !== type)
                    invalid('trigger.type cannot be changed; create a new trigger instead');
            }
            const id = existing?.id ?? requestedId ?? 'trg_' + randomUUID();
            const trigger = { id, name, ...(description !== undefined ? { description } : {}), type, enabled, revision: existing === undefined ? 1 : existing.revision + 1, createdAt: existing?.createdAt ?? at, updatedAt: at, createdBy: existing?.createdBy ?? actor, run: clone(template), ...(type === 'schedule' ? { schedule: { intervalMs: intervalMs, nextRunAt: existing?.schedule?.nextRunAt !== undefined && startAt === undefined ? existing.schedule.nextRunAt : (startAt ?? at + intervalMs) } } : {}), ...(github !== undefined ? { github: clone(github) } : {}) };
            tx.put('triggers', 'trg:' + id, trigger);
            this.audit(tx, at, existing === undefined ? 'trigger_created' : 'trigger_updated', actor, { triggerId: id, details: { type, enabled, revision: trigger.revision } });
            return { ...clone(trigger), replayed: false, created: existing === undefined };
        }).value, at);
    }
    deleteTrigger(triggerId, input, options = {}) {
        const id = normalizeId(triggerId, 'triggerId');
        const raw = assertPlainRecord(input, 'delete');
        expectOnlyKeys(raw, ['expectedRevision'], 'delete');
        const expected = integer(raw.expectedRevision, 'expectedRevision', 0, Number.MAX_SAFE_INTEGER);
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        return this.tx((tx) => this.receipt(tx, requestId, 'trigger.delete', actor, { triggerId: id, expectedRevision: expected }, at, () => {
            const record = tx.get('triggers', 'trg:' + id);
            if (record === undefined)
                throw new AutomationError(404, 'not_found', 'trigger not found: ' + id, { triggerId: id });
            if (record.value.revision !== expected)
                throw new AutomationError(409, 'revision_conflict', 'trigger changed; refresh and retry with the current revision', { triggerId: id, currentRevision: record.value.revision, expectedRevision: expected });
            tx.delete('triggers', 'trg:' + id);
            this.audit(tx, at, 'trigger_deleted', actor, { triggerId: id, details: { revision: record.value.revision } });
            return { ok: true, triggerId: id, deleted: true, replayed: false };
        }).value, at);
    }
    fireTrigger(triggerId, options = {}) {
        const id = normalizeId(triggerId, 'triggerId');
        if (options.expectedRevision !== undefined && (typeof options.expectedRevision !== 'number' || !Number.isSafeInteger(options.expectedRevision) || options.expectedRevision < 0))
            invalid('expectedRevision must be a non-negative integer');
        const actor = actorOf(options.actor);
        const at = this.nowOf(options.now);
        const requestId = requestIdOf(options.requestId);
        return this.tx((tx) => this.receipt(tx, requestId, 'trigger.fire', actor, { triggerId: id, expectedRevision: options.expectedRevision }, at, () => {
            const record = tx.get('triggers', 'trg:' + id);
            if (record === undefined)
                throw new AutomationError(404, 'not_found', 'trigger not found: ' + id, { triggerId: id });
            const trigger = record.value;
            if (options.expectedRevision !== undefined && trigger.revision !== options.expectedRevision)
                throw new AutomationError(409, 'revision_conflict', 'trigger changed; refresh and retry with the current revision', { triggerId: id, currentRevision: trigger.revision, expectedRevision: options.expectedRevision });
            if (!trigger.enabled)
                throw new AutomationError(409, 'trigger_disabled', 'trigger is disabled', { triggerId: id });
            if (trigger.type !== 'manual')
                throw new AutomationError(409, 'trigger_mismatch', 'only manual triggers can be fired directly', { triggerId: id, type: trigger.type });
            this.checkCapacity(tx);
            const runId = 'run_' + randomUUID();
            const run = this.instantiateRun(trigger.run, runId, at, actor, { status: 'queued', triggerId: trigger.id, triggerOccurrence: 'manual:' + randomUUID(), ...(requestId !== undefined ? { requestId } : {}) });
            this.storeRun(tx, run, at);
            const queue = this.queueIn(tx);
            queue.push(runId);
            this.setMeta(tx, 'queue', queue);
            this.audit(tx, at, 'run_created', actor, { runId, triggerId: trigger.id, details: { status: 'queued', triggerType: 'manual', steps: run.steps.length } });
            return { ...clone(run), replayed: false };
        }).value, at);
    }
    materializeDueSchedules(options = {}) {
        const at = this.nowOf(options.now);
        const actor = actorOf(options.actor, 'scheduler');
        const limit = options.max === undefined ? 1000 : integer(options.max, 'max', 1, 1000);
        return this.tx((tx) => {
            const config = this.configIn(tx);
            const createdRunIds = [];
            const processed = [];
            const skippedOccurrences = [];
            const triggers = tx.list('triggers', 'trg:').map((r) => r.value).filter((t) => t.type === 'schedule' && t.enabled && t.schedule !== undefined && t.schedule.nextRunAt <= at).sort((a, b) => (a.schedule?.nextRunAt ?? 0) - (b.schedule?.nextRunAt ?? 0) || a.id.localeCompare(b.id));
            for (const trigger of triggers) {
                if (trigger.schedule === undefined)
                    continue;
                const remaining = limit - createdRunIds.length;
                if (remaining <= 0)
                    break;
                let count = 0;
                let changed = false;
                const interval = trigger.schedule.intervalMs;
                // maxCatchUpOccurrences is a per-trigger, per-call catch-up bound. Oldest excess occurrences are explicitly skipped, never replayed forever.
                const dueCount = Math.floor((at - trigger.schedule.nextRunAt) / interval) + 1;
                const allowance = Math.min(config.maxCatchUpOccurrences, remaining);
                if (dueCount > allowance) {
                    const skipped = dueCount - allowance;
                    trigger.schedule.nextRunAt += skipped * interval;
                    changed = true;
                    skippedOccurrences.push({ triggerId: trigger.id, skipped, nextRunAt: trigger.schedule.nextRunAt });
                    this.audit(tx, at, 'schedule_occurrences_skipped', actor, { triggerId: trigger.id, details: { skipped, nextRunAt: trigger.schedule.nextRunAt } });
                }
                while (trigger.schedule.nextRunAt <= at && createdRunIds.length < limit) {
                    const scheduledAt = trigger.schedule.nextRunAt;
                    const occurrence = 'schedule:' + trigger.id + ':' + String(scheduledAt);
                    const delivered = this.receipt(tx, occurrence, 'schedule.materialize', actor, { triggerId: trigger.id, scheduledAt, revision: trigger.revision }, at, () => {
                        this.checkCapacity(tx);
                        const runId = 'run_' + randomUUID();
                        const run = this.instantiateRun(trigger.run, runId, at, actor, { status: 'queued', triggerId: trigger.id, triggerOccurrence: String(scheduledAt), requestId: occurrence });
                        this.storeRun(tx, run, at);
                        const queue = this.queueIn(tx);
                        queue.push(runId);
                        this.setMeta(tx, 'queue', queue);
                        this.audit(tx, at, 'run_created', actor, { runId, triggerId: trigger.id, details: { status: 'queued', triggerType: 'schedule', scheduledAt } });
                        return { runId };
                    }, true).value;
                    if (!createdRunIds.includes(delivered.runId))
                        createdRunIds.push(delivered.runId);
                    trigger.schedule.nextRunAt = scheduledAt + interval;
                    changed = true;
                    count++;
                }
                if (changed) {
                    trigger.updatedAt = at;
                    tx.put('triggers', 'trg:' + trigger.id, trigger);
                    processed.push({ triggerId: trigger.id, count, nextRunAt: trigger.schedule.nextRunAt });
                }
            }
            return { ok: true, now: at, createdRunIds, processed, skippedOccurrences };
        }, at);
    }
    ingestGitHubEvent(raw, options = {}) {
        const input = assertPlainRecord(raw, 'event');
        expectOnlyKeys(input, ['eventId', 'kind', 'repository', 'issueNumber', 'issueTitle', 'actor', 'assignedTo', 'body', 'createdAt', 'trust', 'untrustedContent'], 'event');
        if (input.untrustedContent !== true || typeof input.trust !== 'string' || !TRUSTED_GITHUB_TRUST.has(input.trust))
            throw new AutomationError(400, 'untrusted_event', 'only verified GitHub connector events with untrustedContent:true are accepted');
        const kind = input.kind;
        if (kind !== 'issue_assigned' && kind !== 'issue_comment')
            throw new AutomationError(400, 'untrusted_event', 'unsupported GitHub trigger event kind');
        const eventId = text(input.eventId, 'eventId', 200);
        if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(eventId))
            throw new AutomationError(400, 'untrusted_event', 'eventId is invalid');
        const repository = text(input.repository, 'repository', 220);
        if (!REPO_RE.test(repository))
            throw new AutomationError(400, 'untrusted_event', 'repository must be owner/name');
        const issueNumber = input.issueNumber;
        if (typeof issueNumber !== 'number' || !Number.isSafeInteger(issueNumber) || issueNumber < 1)
            throw new AutomationError(400, 'untrusted_event', 'issueNumber must be a positive integer');
        const actor = text(input.actor, 'actor', 100);
        const assignedRaw = input.assignedTo;
        if (typeof assignedRaw !== 'string' || assignedRaw.length > 100 || hasControl(assignedRaw))
            throw new AutomationError(400, 'untrusted_event', 'assignedTo must be a string');
        const assignedTo = assignedRaw.trim();
        if (typeof input.body !== 'string' || input.body.length > 262_144)
            throw new AutomationError(400, 'untrusted_event', 'body must be bounded text');
        if (input.issueTitle !== undefined && (typeof input.issueTitle !== 'string' || input.issueTitle.length > 512 || hasControl(input.issueTitle)))
            throw new AutomationError(400, 'untrusted_event', 'issueTitle must be bounded single-line text');
        const createdAt = text(input.createdAt, 'createdAt', 64);
        if (!/^\d{4}-\d{2}-\d{2}T/.test(createdAt) || !Number.isFinite(Date.parse(createdAt)))
            throw new AutomationError(400, 'untrusted_event', 'createdAt must be an ISO-8601 timestamp');
        const at = this.nowOf(options.now);
        const event = { eventId, kind, repository, issueNumber, actor, assignedTo, body: input.body, createdAt, trust: input.trust, untrustedContent: true };
        return this.tx((tx) => {
            const triggers = tx.list('triggers', 'trg:').map((r) => r.value).sort((a, b) => a.id.localeCompare(b.id));
            let accepted = 0;
            let duplicates = 0;
            let ignored = 0;
            const runIds = [];
            for (const trigger of triggers) {
                if (trigger.type !== 'github' || trigger.github === undefined)
                    continue;
                if (!trigger.enabled) {
                    ignored++;
                    continue;
                }
                const filter = trigger.github;
                if (filter.event !== event.kind) {
                    ignored++;
                    continue;
                }
                if (filter.botLogin === undefined || filter.assignedTo === undefined) {
                    ignored++;
                    continue;
                }
                if (filter.repository !== undefined && filter.repository.toLowerCase() !== event.repository.toLowerCase()) {
                    ignored++;
                    continue;
                }
                if (filter.actors !== undefined && !filter.actors.some((login) => login.toLowerCase() === event.actor.toLowerCase())) {
                    ignored++;
                    continue;
                }
                if (filter.botLogin.toLowerCase() === event.actor.toLowerCase()) {
                    ignored++;
                    continue;
                }
                if (filter.assignedTo.toLowerCase() !== filter.botLogin.toLowerCase()) {
                    ignored++;
                    continue;
                }
                if (filter.assignedTo.toLowerCase() !== event.assignedTo.toLowerCase()) {
                    ignored++;
                    continue;
                }
                if (event.kind === 'issue_comment') {
                    const prefix = filter.commandPrefix ?? '/agent-teams';
                    const firstLine = event.body.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? '';
                    if (!(firstLine === prefix || firstLine.startsWith(prefix + ' '))) {
                        ignored++;
                        continue;
                    }
                }
                const deliveryKey = 'github:' + trigger.id + ':' + event.eventId;
                const delivered = this.receipt(tx, deliveryKey, 'github.deliver', actor, { triggerId: trigger.id, eventId: event.eventId, eventDigest: automationDigest({ kind: event.kind, repository: event.repository, issueNumber: event.issueNumber, actor: event.actor, assignedTo: event.assignedTo, body: event.kind === 'issue_comment' ? event.body : '' }) }, at, () => {
                    this.checkCapacity(tx);
                    const runId = 'run_' + randomUUID();
                    const run = this.instantiateRun(trigger.run, runId, at, 'github-trigger:' + event.actor.slice(0, 48), { status: 'queued', triggerId: trigger.id, triggerOccurrence: event.eventId, requestId: deliveryKey, github: { eventId: event.eventId, kind: event.kind, repository: event.repository, issueNumber: event.issueNumber, actor: event.actor, assignedTo: event.assignedTo } });
                    this.storeRun(tx, run, at);
                    const queue = this.queueIn(tx);
                    queue.push(runId);
                    this.setMeta(tx, 'queue', queue);
                    this.audit(tx, at, 'run_created', 'github-trigger', { runId, triggerId: trigger.id, details: { status: 'queued', triggerType: 'github', eventId: event.eventId, repository: event.repository, issueNumber: event.issueNumber } });
                    return { runId };
                }, true);
                runIds.push(delivered.value.runId);
                if (delivered.replayed)
                    duplicates++;
                else
                    accepted++;
            }
            if (accepted > 0)
                this.audit(tx, at, 'github_event_ingested', actorOf(options.actor, 'github-connector'), { details: { eventId: event.eventId, kind: event.kind, accepted, duplicates } });
            return { ok: true, eventId: event.eventId, duplicates, accepted, ignored, runIds };
        }, at);
    }
    close() { if (this.closed)
        return; this.closed = true; this.store.close(); }
}
