/**
 * Project roll-up across team worktrees. All integration goes through the
 * ordered IntegrationQueue; this module never edits a primary checkout itself.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { IntegrationQueue } from './integration-queue.js';
export const PROJECT_ROLLUP_VERSION = 1;
export class ProjectRollupError extends Error {
    code;
    constructor(code, message) { super(message); this.name = 'ProjectRollupError'; this.code = code; }
}
export const PROJECT_ROLLUP_LIMITATIONS = Object.freeze([
    'Integration requires an explicit approval entry for each item supplied by the host; the roll-up never self-approves or opens/merges a remote PR.',
    'Items are attempted in durable queue sequence order; the default stops at the first blocked item so later work is not presented as integrated.',
    'Approval input is a host attestation, not a verified human identity.',
    'Roll-up covers registered Git worktrees whose base/target share history; arbitrary cross-repository roll-up is out of scope.',
]);
function text(v, label, max = 512) { if (typeof v !== 'string' || v.length === 0 || v.length > max || /[\u0000-\u001f\u007f]/.test(v))
    throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', label + ' must be non-empty printable text (max ' + String(max) + ')'); return v; }
function optText(v, label, max = 512) { return v === undefined ? undefined : text(v, label, max); }
function isRecord(v) { return typeof v === 'object' && v !== null && !Array.isArray(v); }
export class ProjectRollup {
    stateRoot;
    queue;
    targetBranch;
    registryFile;
    initialized = false;
    registrations = {};
    constructor(options) {
        if (!isRecord(options))
            throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'options are required');
        this.stateRoot = resolve(text(options.stateRoot, 'stateRoot', 2048));
        const { stateRoot: _ignoredRoot, integrationStateDir, ...queueOptions } = options;
        this.targetBranch = typeof options.targetBranch === 'string' ? options.targetBranch : 'main';
        this.queue = new IntegrationQueue({ ...queueOptions, stateDir: integrationStateDir ?? join(this.stateRoot, 'rollup', 'integration'), worktreesRoot: options.worktreesRoot ?? join(this.stateRoot, 'rollup', 'worktrees') });
        this.registryFile = join(this.stateRoot, 'remote-git', 'rollup-registry.json');
    }
    loadRegistry() {
        if (!existsSync(this.registryFile)) {
            this.registrations = {};
            return;
        }
        try {
            const raw = JSON.parse(readFileSync(this.registryFile, 'utf8'));
            if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.registrations))
                throw new Error('shape');
            const next = {};
            for (const [id, value] of Object.entries(raw.registrations)) {
                if (!isRecord(value) || typeof value.teamId !== 'string' || typeof value.memberId !== 'string' || typeof value.title !== 'string' || typeof value.registeredAt !== 'string')
                    throw new Error('entry');
                next[id] = { teamId: value.teamId, memberId: value.memberId, title: value.title, registeredAt: value.registeredAt, ...(typeof value.taskId === 'string' ? { taskId: value.taskId } : {}) };
            }
            this.registrations = next;
        }
        catch (error) {
            throw new ProjectRollupError('ROLLUP_STATE_CORRUPT', 'roll-up registry is unreadable or corrupt: ' + (error instanceof Error ? error.message : String(error)));
        }
    }
    saveRegistry() {
        mkdirSync(dirname(this.registryFile), { recursive: true });
        const temp = this.registryFile + '.tmp-' + String(process.pid);
        const state = { version: 1, registrations: this.registrations };
        writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', 'utf8');
        renameSync(temp, this.registryFile);
    }
    async initialize() {
        this.loadRegistry();
        const engine = this.queue.engine;
        if (typeof engine.initialize === 'function')
            await engine.initialize();
        if (typeof this.queue.initialize === 'function')
            await this.queue.initialize();
        this.initialized = true;
    }
    assertInitialized() { if (!this.initialized)
        throw new ProjectRollupError('ROLLUP_NOT_INITIALIZED', 'call initialize() first'); }
    /** Provision an isolated worktree for a team. This does not enqueue or integrate anything. */
    async registerWorktree(input) {
        this.assertInitialized();
        if (!isRecord(input))
            throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'input is required');
        const memberId = text(input.memberId, 'memberId', 128);
        const teamId = optText(input.teamId, 'teamId', 128) ?? memberId;
        const title = text(input.title, 'title', 256);
        const taskId = optText(input.taskId, 'taskId', 128);
        const name = optText(input.name, 'name', 80);
        const base = optText(input.base, 'base', 256);
        const worktree = await this.queue.engine.provisionWorktree({ memberId, ...(taskId === undefined ? {} : { taskId }), ...(name === undefined ? {} : { name }), ...(base === undefined ? {} : { base }) });
        const registeredAt = new Date(input.now ?? Date.now()).toISOString();
        this.registrations[worktree.id] = { teamId, memberId, title, registeredAt, ...(taskId === undefined ? {} : { taskId }) };
        this.saveRegistry();
        return { worktreeId: worktree.id, teamId, memberId, title, ...(taskId === undefined ? {} : { taskId }), branch: worktree.branch, path: worktree.path, registeredAt };
    }
    /** Enqueue one registered worktree after its team committed a clean contribution. No proof, approval or integration is performed here. */
    async submitWorktree(worktreeId, input = {}) {
        this.assertInitialized();
        if (!isRecord(input))
            throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'input must be an object');
        const id = text(worktreeId, 'worktreeId', 128);
        const reg = this.registrations[id];
        if (reg === undefined)
            throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'worktree is not registered in this roll-up');
        const title = optText(input.title, 'title', 256) ?? reg.title;
        const taskId = optText(input.taskId, 'taskId', 128) ?? reg.taskId;
        const worktree = await this.queue.engine.getWorktree(id);
        if (worktree.state !== 'ready')
            throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'registered worktree is not ready');
        const item = await this.queue.enqueue({ worktreeId: id, title, ...(taskId === undefined ? {} : { taskId }) });
        return { worktreeId: id, teamId: reg.teamId, memberId: reg.memberId, title, ...(taskId === undefined ? {} : { taskId }), branch: worktree.branch, path: worktree.path, itemId: item.id, sequence: item.sequence, registeredAt: reg.registeredAt };
    }
    identify(item) {
        const reg = this.registrations[item.worktreeId];
        return { teamId: reg?.teamId ?? item.agentId, memberId: reg?.memberId ?? item.agentId };
    }
    async listRegistrations() {
        this.assertInitialized();
        const items = await this.queue.listItems();
        const byWorktree = new Map(items.map((item) => [item.worktreeId, item]));
        const out = [];
        for (const w of await this.queue.engine.listWorktrees()) {
            const reg = this.registrations[w.id];
            if (reg === undefined)
                continue;
            const item = byWorktree.get(w.id);
            out.push({ worktreeId: w.id, teamId: reg.teamId, memberId: reg.memberId, title: reg.title, ...(reg.taskId === undefined ? {} : { taskId: reg.taskId }), branch: w.branch, path: w.path, ...(item === undefined ? {} : { itemId: item.id, sequence: item.sequence }), registeredAt: reg.registeredAt });
        }
        return out.sort((a, b) => (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER) || (a.worktreeId < b.worktreeId ? -1 : a.worktreeId > b.worktreeId ? 1 : 0));
    }
    async entry(item, reason, details) {
        const who = this.identify(item);
        return { sequence: item.sequence, itemId: item.id, teamId: who.teamId, memberId: who.memberId, ...(item.taskId === undefined ? {} : { taskId: item.taskId }), title: item.title, worktreeId: item.worktreeId, status: item.status, revision: item.revision, headCommit: item.headCommit, ...(item.integration === undefined ? {} : { integratedCommit: item.integration.newTargetCommit }), ...(reason === undefined ? {} : { reason }), ...(details === undefined ? {} : { details }) };
    }
    /** Observe ordered queue state without preparing proofs or changing approvals. */
    async orderedEntries() {
        this.assertInitialized();
        const items = await this.queue.listItems();
        const out = [];
        for (const item of items)
            out.push(await this.entry(item));
        return out;
    }
    /** Refresh one queued item after its team committed clean checkpoint(s) in the registered worktree. */
    async refreshItem(itemId) {
        this.assertInitialized();
        const item = await this.queue.refresh(text(itemId, 'itemId', 128));
        return this.entry(item);
    }
    /** Explicit owner approval for one proven item, delegated to IntegrationQueue.approve. */
    async approveItem(itemId, input) {
        this.assertInitialized();
        if (!isRecord(input))
            throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'approval input is required');
        const approver = text(input.approver, 'approver', 128);
        return this.queue.approve(text(itemId, 'itemId', 128), { approver, ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }), ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }), ...(input.note === undefined ? {} : { note: input.note }) });
    }
    /**
     * Advance the ordered roll-up. approvals maps itemId to explicit host approval.
     * Unapproved ready items block the roll-up without being approved implicitly.
     */
    async rollUp(input = {}) {
        this.assertInitialized();
        if (!isRecord(input))
            throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'input must be an object');
        const approvals = input.approvals ?? {};
        if (!isRecord(approvals))
            throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'approvals must be an object keyed by itemId');
        const startedAt = new Date(input.now ?? Date.now()).toISOString();
        const integrated = [];
        const entries = [];
        let blocked;
        for (const initial of await this.queue.listItems()) {
            let item = initial;
            const blockIt = (reason, details) => { if (blocked === undefined) {
                const who = this.identify(item);
                blocked = { itemId: item.id, teamId: who.teamId, status: item.status, reason, ...(details === undefined ? {} : { details }) };
            } entries.push({ ...(this.entrySync(item, reason, details)) }); };
            if (['integrated', 'withdrawn', 'nothing_to_integrate'].includes(item.status)) {
                entries.push(await this.entry(item));
                continue;
            }
            try {
                if (['queued', 'stale', 'integration_failed', 'conflicted', 'checks_failed'].includes(item.status))
                    item = await this.queue.prepareProof(item.id);
                if (item.status === 'conflicted' || item.status === 'checks_failed') {
                    const paths = item.proof?.conflicts === undefined ? '' : ' conflicts=' + item.proof.conflicts.map(c => typeof c === 'string' ? c : String(c.path ?? '')).join(',');
                    blockIt(item.status, item.proof?.checks?.filter(c => c.status !== 'passed').map(c => c.name + ':' + c.status).join(',') || paths || undefined);
                    if (input.continueOnBlocked !== true)
                        break;
                    continue;
                }
                if (item.status === 'nothing_to_integrate') {
                    entries.push(await this.entry(item));
                    continue;
                }
                if (item.status === 'proof_ready') {
                    const approvalInput = approvals[item.id];
                    if (approvalInput === undefined) {
                        blockIt('approval_required');
                        if (input.continueOnBlocked !== true)
                            break;
                        continue;
                    }
                    await this.approveItem(item.id, approvalInput);
                    item = await this.queue.getItem(item.id);
                }
                if (item.status === 'approved') {
                    const supplied = approvals[item.id];
                    const approvalId = supplied?.approvalId ?? item.approval?.approvalId;
                    if (approvalId === undefined) {
                        blockIt('approval_required');
                        if (input.continueOnBlocked !== true)
                            break;
                        continue;
                    }
                    item = await this.queue.integrate(item.id, { approvalId });
                }
                if (item.status === 'integrated') {
                    integrated.push(item.id);
                    entries.push(await this.entry(item));
                }
                else {
                    blockIt(item.status === 'stale' ? 'target_advanced_retry_rollup' : 'integration_' + item.status, item.lastError);
                    if (input.continueOnBlocked !== true)
                        break;
                }
            }
            catch (error) {
                const details = error instanceof Error ? error.message : String(error);
                try {
                    item = await this.queue.getItem(item.id);
                }
                catch { /* keep previous snapshot */ }
                blockIt('integration_error', details);
                if (input.continueOnBlocked !== true)
                    break;
            }
        }
        return { targetBranch: this.targetBranch, startedAt, finishedAt: new Date().toISOString(), entries, integratedItemIds: integrated, ...(blocked === undefined ? {} : { blocked }), complete: blocked === undefined };
    }
    entrySync(item, reason, details) { const who = this.identify(item); return { sequence: item.sequence, itemId: item.id, teamId: who.teamId, memberId: who.memberId, ...(item.taskId === undefined ? {} : { taskId: item.taskId }), title: item.title, worktreeId: item.worktreeId, status: item.status, revision: item.revision, headCommit: item.headCommit, ...(item.integration === undefined ? {} : { integratedCommit: item.integration.newTargetCommit }), ...(reason === undefined ? {} : { reason }), ...(details === undefined ? {} : { details }) }; }
}
