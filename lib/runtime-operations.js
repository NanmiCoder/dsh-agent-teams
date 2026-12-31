/**
 * Runtime operations integration for AgentTeams v0.3.0.
 *
 * Owns per-team ResourceGovernor instances with durable sidecars, cumulative
 * token telemetry deltas, member-scoped enforcement, and selected-member Git
 * worktrees through the guarded GitWorktreeEngine. It does not replace the
 * canonical recovery checkpoint or claim an OS sandbox.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readTeam, sanitizeKey } from "./state.js";
import { ResourceGovernor, validateGovernorConfig, } from "./resource-governor.js";
import { validateWorktreeConfig, WorktreeError, } from "./worktree-isolation.js";
import { bindWorktreeWorkspace, canonicalTeamWorkspace, forgetWorktreeWorkspaceBinding, updateWorktreeBindingMember } from "./workspace-identity.js";
import { IntegrationQueue, IntegrationQueueError, } from "./integration-queue.js";
export const OPERATIONS_SIDECAR_VERSION = 1;
export const OPERATIONS_GOVERNANCE_FILE = 'operations-governance.json';
export class RuntimeOperationsError extends Error {
    code;
    status;
    constructor(code, message, status = 409, options) {
        super(message, options);
        this.name = 'RuntimeOperationsError';
        this.code = code;
        this.status = status;
    }
}
/** Stable logical owner key for a selected member. The durable child session id is bound separately after spawn. */
export function worktreeOwnerKey(teamId, memberName) {
    return JSON.stringify([teamId, memberName]);
}
function ownerFromKey(key) {
    try {
        const parsed = JSON.parse(key);
        if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string')
            return { teamId: parsed[0], memberName: parsed[1] };
    }
    catch { /* not an AgentTeams logical member key */ }
    return undefined;
}
function validateConfig(config) {
    if (config === null || typeof config !== 'object' || Array.isArray(config))
        throw new TypeError('runtime operations config must be an object');
    validateGovernorConfig(config.budgets ?? {});
    if (config.pollIntervalMs !== undefined && (typeof config.pollIntervalMs !== 'number' || !Number.isFinite(config.pollIntervalMs) || config.pollIntervalMs < 50 || config.pollIntervalMs > 3_600_000))
        throw new TypeError('pollIntervalMs must be a finite number between 50 and 3600000');
    const worktrees = config.worktrees;
    if (worktrees !== undefined) {
        if (worktrees === null || typeof worktrees !== 'object' || Array.isArray(worktrees))
            throw new TypeError('worktrees must be an object');
        if (worktrees.enabled !== undefined && typeof worktrees.enabled !== 'boolean')
            throw new TypeError('worktrees.enabled must be a boolean');
        if (worktrees.members !== undefined && (!Array.isArray(worktrees.members) || worktrees.members.some(name => typeof name !== 'string' || name.trim() === '')))
            throw new TypeError('worktrees.members must be an array of non-empty member names');
        const integration = worktrees.integration;
        if (integration !== undefined) {
            if (integration === null || typeof integration !== 'object' || Array.isArray(integration))
                throw new TypeError('worktrees.integration must be an object');
            try {
                const { enabled: _enabled, members: _members, integration: _integration, ...engineOptions } = worktrees;
                // Constructor performs synchronous option validation only; it does not touch the repository.
                void new IntegrationQueue({ ...engineOptions, ...integration, repositoryRoot: process.cwd() });
            }
            catch (error) {
                if (error instanceof IntegrationQueueError)
                    throw new TypeError('worktrees.integration.' + error.message);
                throw error;
            }
        }
        // Validate all engine options now; repositoryRoot is resolved per primary workspace and substituted below. Engine options exclude the nested integration block.
        const { enabled: _ignoredEnabled, members: _ignoredMembers, integration: _ignoredIntegration, ...engineOnly } = worktrees;
        validateWorktreeConfig({ ...engineOnly, repositoryRoot: process.cwd() });
    }
}
function totalsOf(value) {
    return value ?? { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}
function normalizeTotals(value) {
    const clean = (n) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
    return { uncachedInputTokens: clean(value.uncachedInputTokens), outputTokens: clean(value.outputTokens), cacheReadTokens: clean(value.cacheReadTokens), cacheWriteTokens: clean(value.cacheWriteTokens) };
}
function sameTotals(a, b) {
    return a.uncachedInputTokens === b.uncachedInputTokens && a.outputTokens === b.outputTokens && a.cacheReadTokens === b.cacheReadTokens && a.cacheWriteTokens === b.cacheWriteTokens;
}
function errorText(error) { return error instanceof Error ? error.message : String(error); }
/** Runtime coordinator; exported for direct contract tests in addition to the plugin runtime. */
export class RuntimeOperations {
    config;
    intervalMs;
    deps;
    now;
    teams = new Map();
    loading = new Map();
    engines = new Map();
    recoveries = new Map();
    timer;
    polling = false;
    disposed = false;
    budgetsConfigured;
    worktreesEnabled;
    constructor(config, deps) {
        validateConfig(config);
        this.config = config;
        this.deps = deps;
        this.now = deps.now ?? (() => Date.now());
        this.intervalMs = config.pollIntervalMs ?? 2000;
        this.budgetsConfigured = config.budgets !== undefined;
        this.worktreesEnabled = config.worktrees?.enabled === true;
    }
    /** Start periodic telemetry polling and member-scoped budget enforcement. */
    start() {
        if (this.disposed || this.timer !== undefined)
            return;
        this.timer = setInterval(() => { void this.pollAll(); }, this.intervalMs);
        this.timer.unref?.();
    }
    dispose() {
        this.disposed = true;
        if (this.timer !== undefined)
            clearInterval(this.timer);
        this.timer = undefined;
    }
    async runtimeState(stateRoot, workspace, teamId) {
        const key = stateRoot + '\u0000' + sanitizeKey(teamId);
        const existing = this.teams.get(key);
        if (existing !== undefined)
            return existing;
        const pending = this.loading.get(key);
        if (pending !== undefined)
            return pending;
        const loading = (async () => {
            const file = join(stateRoot, sanitizeKey(teamId), OPERATIONS_GOVERNANCE_FILE);
            let governor;
            let telemetry = new Map();
            let raw;
            try {
                raw = await readFile(file, 'utf8');
            }
            catch (error) {
                if (error.code !== 'ENOENT')
                    throw error;
            }
            if (raw === undefined) {
                governor = new ResourceGovernor(this.config.budgets ?? {}, { nowMs: this.now() });
            }
            else {
                let parsed;
                try {
                    parsed = JSON.parse(raw);
                }
                catch (error) {
                    throw new RuntimeOperationsError('governance_state_corrupt', 'Durable budget sidecar is not valid JSON; refusing to silently reset budgets', 409, { cause: error });
                }
                if (parsed === null || typeof parsed !== 'object' || parsed.version !== OPERATIONS_SIDECAR_VERSION || parsed.governor === undefined)
                    throw new RuntimeOperationsError('governance_state_corrupt', 'Durable budget sidecar has an unsupported shape', 409);
                try {
                    governor = ResourceGovernor.restore(this.config.budgets ?? {}, parsed.governor);
                }
                catch (error) {
                    throw new RuntimeOperationsError('governance_state_corrupt', 'Durable budget sidecar cannot be restored with this configuration: ' + errorText(error), 409, { cause: error });
                }
                if (Array.isArray(parsed.telemetry)) {
                    for (const entry of parsed.telemetry)
                        if (entry !== null && typeof entry === 'object' && typeof entry.memberId === 'string' && entry.memberId !== '' && entry.totals !== undefined)
                            telemetry.set(entry.memberId, normalizeTotals(entry.totals));
                }
            }
            const state = { key, workspace, stateRoot, teamId, file, governor, telemetry, executedActions: new Set(), lastAttempts: new Map(), actionErrors: new Map(), writeChain: Promise.resolve(), lastPersistedFingerprint: JSON.stringify(governor.exportState()) };
            this.teams.set(key, state);
            return state;
        })();
        this.loading.set(key, loading);
        try {
            return await loading;
        }
        finally {
            this.loading.delete(key);
        }
    }
    async teamInput(input) {
        if (input === null || typeof input !== 'object')
            throw new RuntimeOperationsError('invalid_request', 'operations input must be an object', 400);
        if (typeof input.teamId !== 'string' || input.teamId.trim() === '')
            throw new RuntimeOperationsError('invalid_request', 'teamId is required', 400);
        if (typeof input.workspace !== 'string' || input.workspace.trim() === '')
            throw new RuntimeOperationsError('invalid_request', 'workspace is required', 400);
        const workspace = canonicalTeamWorkspace(input.workspace);
        const stateRoot = this.stateRoot(workspace);
        const teamId = sanitizeKey(input.teamId);
        const team = await readTeam(stateRoot, teamId);
        if (team === undefined)
            throw new RuntimeOperationsError('team_not_found', 'team not found', 404);
        return { workspace, stateRoot, team };
    }
    stateRoot(workspace) {
        return join(workspace, this.config.stateDir ?? '.agent-teams');
    }
    async persist(state) {
        const payload = {
            version: OPERATIONS_SIDECAR_VERSION,
            governor: state.governor.exportState(),
            telemetry: [...state.telemetry.entries()].map(([memberId, totals]) => ({ memberId, totals })),
            updatedAtMs: this.now(),
        };
        const fingerprint = JSON.stringify([payload.governor, payload.telemetry]);
        const write = async () => {
            await mkdir(dirname(state.file), { recursive: true });
            const temp = state.file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2);
            await writeFile(temp, JSON.stringify(payload) + '\n', 'utf8');
            await rename(temp, state.file);
            state.lastPersistedFingerprint = fingerprint;
        };
        const next = state.writeChain.catch(() => undefined).then(write);
        state.writeChain = next;
        await next;
    }
    async persistIfChanged(state) {
        const fingerprint = JSON.stringify([state.governor.exportState(), [...state.telemetry.entries()].map(([memberId, totals]) => ({ memberId, totals }))]);
        if (fingerprint !== state.lastPersistedFingerprint)
            await this.persist(state);
    }
    isSelected(member) {
        if (!this.worktreesEnabled)
            return false;
        const selected = this.config.worktrees?.members;
        return selected === undefined || selected.includes(member.name);
    }
    openTaskFor(team, memberName) {
        return team.tasks.find(task => task.assignee === memberName && (task.status === 'claimed' || task.status === 'in_progress'));
    }
    /** Register or reset a member's budget epoch when a dispatch/new attempt begins. */
    async onMemberDispatch(workspaceInput, teamId, member, attemptId) {
        if (member.id === '')
            return;
        const workspace = canonicalTeamWorkspace(workspaceInput);
        const stateRoot = this.stateRoot(workspace);
        const team = await readTeam(stateRoot, sanitizeKey(teamId));
        if (team === undefined)
            return;
        const state = await this.runtimeState(stateRoot, workspace, team.id);
        const atMs = this.now();
        const task = this.openTaskFor(team, member.name);
        const taskId = task?.id;
        const status = state.governor.getStatus(member.id);
        const lastAttempt = state.lastAttempts.get(member.id);
        let changed = false;
        if (status === undefined) {
            state.governor.registerMember({ memberId: member.id, ...taskId === undefined ? {} : { taskId }, atMs });
            changed = true;
        }
        else if (status.terminal || (attemptId !== undefined && lastAttempt !== undefined && lastAttempt !== attemptId) || (taskId !== undefined && status.taskId !== null && status.taskId !== taskId)) {
            state.governor.resetMember(member.id, { atMs, ...taskId === undefined ? {} : { taskId } });
            changed = true;
        }
        else {
            const registered = state.governor.registerMember({ memberId: member.id, ...taskId === undefined ? {} : { taskId }, atMs });
            if (registered.taskId !== status.taskId)
                changed = true;
        }
        if (attemptId !== undefined)
            state.lastAttempts.set(member.id, attemptId);
        if (changed)
            await this.persistIfChanged(state);
    }
    /** Register the durable child id after the host spawns an isolated member. */
    async onMemberSpawned(workspaceInput, teamId, member, attemptId) {
        await this.onMemberDispatch(workspaceInput, teamId, member, attemptId);
    }
    /** Translate genuine host liveness/turn transitions into heartbeat/progress or terminal settlement. */
    async onMemberStatus(workspaceInput, teamId, memberId, status) {
        const workspace = canonicalTeamWorkspace(workspaceInput);
        const stateRoot = this.stateRoot(workspace);
        const team = await readTeam(stateRoot, sanitizeKey(teamId));
        if (team === undefined)
            return;
        const member = team.members.find(candidate => candidate.id === memberId && candidate.status !== 'removed');
        if (member === undefined)
            return;
        const state = await this.runtimeState(stateRoot, workspace, team.id);
        const statusValue = state.governor.getStatus(memberId);
        if (statusValue === undefined || statusValue.terminal)
            return;
        const atMs = this.now();
        const task = this.openTaskFor(team, member.name);
        const taskId = task?.id ?? statusValue.taskId ?? undefined;
        let changed = false;
        if (status === 'running') {
            const hb = state.governor.recordHeartbeat({ memberId, atMs, ...taskId === undefined ? {} : { taskId } });
            const progress = state.governor.recordProgress({ memberId, atMs, ...taskId === undefined ? {} : { taskId } });
            changed = hb.accepted || progress.accepted;
        }
        else if (status === 'idle') {
            // An idle turn is not a failed member. If it still owns work, the attempt is parked and may be resumed in the same epoch; record the completed turn as progress. Only an idle member with no open task (or an explicit stop) is terminal.
            if (member.stopping === true) {
                const settled = state.governor.settleMember(memberId, 'cancelled', { atMs, ...taskId === undefined ? {} : { taskId } });
                changed = settled.accepted;
            }
            else if (task === undefined) {
                const latest = team.tasks.filter(candidate => candidate.assignee === member.name).sort((a, b) => b.updatedAt - a.updatedAt)[0];
                const outcome = latest?.status === 'failed' ? 'failed' : latest?.status === 'cancelled' ? 'cancelled' : 'completed';
                const settled = state.governor.settleMember(memberId, outcome, { atMs, ...taskId === undefined ? {} : { taskId } });
                changed = settled.accepted;
            }
            else {
                const progress = state.governor.recordProgress({ memberId, atMs, ...taskId === undefined ? {} : { taskId } });
                changed = progress.accepted;
            }
        }
        if (changed)
            await this.persist(state);
    }
    /** Explicit stop/cancel control succeeded for this member. */
    async onMemberSettled(workspaceInput, teamId, memberName, outcome) {
        const workspace = canonicalTeamWorkspace(workspaceInput);
        const stateRoot = this.stateRoot(workspace);
        const team = await readTeam(stateRoot, sanitizeKey(teamId));
        if (team === undefined)
            return;
        const member = team.members.find(candidate => candidate.name === memberName);
        if (member === undefined || member.id === '')
            return;
        const state = await this.runtimeState(stateRoot, workspace, team.id);
        const settled = state.governor.settleMember(member.id, outcome, { atMs: this.now(), ...this.openTaskFor(team, member.name)?.id === undefined ? {} : { taskId: this.openTaskFor(team, member.name)?.id } });
        if (settled.accepted)
            await this.persist(state);
    }
    async collectUsage(state, team) {
        let changed = false;
        for (const member of team.members) {
            if (member.status === 'removed' || member.id === '')
                continue;
            const status = state.governor.getStatus(member.id);
            if (status === undefined || status.terminal)
                continue;
            let observed;
            try {
                observed = await this.deps.readTokenTotals(member.id);
            }
            catch (error) {
                this.deps.warn?.('agent-teams: token telemetry unavailable for ' + member.name + ': ' + errorText(error));
                continue;
            }
            if (observed === undefined)
                continue;
            const current = normalizeTotals(observed);
            const previous = state.telemetry.get(member.id);
            const base = totalsOf(previous);
            const reset = previous !== undefined && (current.uncachedInputTokens < base.uncachedInputTokens || current.outputTokens < base.outputTokens || current.cacheReadTokens < base.cacheReadTokens || current.cacheWriteTokens < base.cacheWriteTokens);
            const delta = reset ? current : {
                uncachedInputTokens: current.uncachedInputTokens - base.uncachedInputTokens,
                outputTokens: current.outputTokens - base.outputTokens,
                cacheReadTokens: current.cacheReadTokens - base.cacheReadTokens,
                cacheWriteTokens: current.cacheWriteTokens - base.cacheWriteTokens,
            };
            if (previous === undefined || !sameTotals(previous, current)) {
                state.telemetry.set(member.id, current);
                changed = true;
            }
            const totalDelta = delta.uncachedInputTokens + delta.outputTokens + delta.cacheReadTokens + delta.cacheWriteTokens;
            if (totalDelta <= 0)
                continue;
            const model = member.activeModel || member.model || 'unknown';
            const id = 'telemetry:epoch-' + status.epoch + ':' + [base.uncachedInputTokens, base.outputTokens, base.cacheReadTokens, base.cacheWriteTokens].join('/') + '>' + [current.uncachedInputTokens, current.outputTokens, current.cacheReadTokens, current.cacheWriteTokens].join('/');
            const recorded = state.governor.recordUsage({ id, memberId: member.id, ...status.taskId === null ? {} : { taskId: status.taskId }, atMs: this.now(), model, tokens: { input: delta.uncachedInputTokens, output: delta.outputTokens, cacheRead: delta.cacheReadTokens, cacheWrite: delta.cacheWriteTokens } });
            if (recorded.accepted)
                changed = true;
        }
        return changed;
    }
    async pollState(state, team, nowMs, enforce) {
        const workspace = state.workspace;
        const telemetryChanged = await this.collectUsage(state, team);
        const tick = state.governor.tick(nowMs);
        state.lastTickAtMs = nowMs;
        state.lastTickError = undefined;
        await this.persistIfChanged(state);
        const enforced = [];
        if (enforce) {
            for (const action of tick.actions) {
                if (state.executedActions.has(action.id))
                    continue;
                state.executedActions.add(action.id);
                const member = team.members.find(candidate => candidate.id === action.target.memberId && candidate.status !== 'removed');
                if (member === undefined) {
                    const settled = state.governor.settleMember(action.target.memberId, 'cancelled', { atMs: nowMs, ...action.target.taskId === null ? {} : { taskId: action.target.taskId } });
                    if (settled.accepted)
                        await this.persist(state);
                    continue;
                }
                try {
                    if (this.deps.stopMember === undefined)
                        throw new Error('member stop handler is not attached');
                    await this.deps.stopMember(action, team.id, member.name, state.workspace);
                    const settled = state.governor.settleMember(action.target.memberId, 'cancelled', { atMs: this.now(), ...action.target.taskId === null ? {} : { taskId: action.target.taskId } });
                    if (settled.accepted)
                        await this.persist(state);
                    enforced.push(action.target.memberId);
                }
                catch (error) {
                    state.actionErrors.set(action.id, errorText(error));
                    this.deps.warn?.('agent-teams: budget stop failed for ' + member.name + ': ' + errorText(error));
                    await this.persistIfChanged(state);
                }
            }
        }
        void telemetryChanged;
        return { tick, enforced };
    }
    /** Deterministic on-demand telemetry collection, tick and member-scoped enforcement. */
    async tickGovernance(input) {
        if (input === null || typeof input !== 'object')
            throw new RuntimeOperationsError('invalid_request', 'tick input must be an object', 400);
        const { workspace, stateRoot, team } = await this.teamInput(input);
        if (input.nowMs !== undefined && (typeof input.nowMs !== 'number' || !Number.isFinite(input.nowMs) || input.nowMs < 0))
            throw new RuntimeOperationsError('invalid_request', 'nowMs must be a non-negative finite number', 400);
        const state = await this.runtimeState(stateRoot, workspace, team.id);
        const result = await this.pollState(state, team, input.nowMs ?? this.now(), input.enforce !== false);
        return { governance: result.tick, enforcedActionIds: result.enforced };
    }
    async pollAll() {
        if (this.disposed || this.polling)
            return;
        this.polling = true;
        try {
            for (const state of [...this.teams.values()]) {
                if (state.governor.snapshot().members.length === 0)
                    continue;
                try {
                    const team = await readTeam(state.stateRoot, state.teamId);
                    if (team === undefined)
                        continue;
                    if (!await this.hasGovernedMember(state, team))
                        continue;
                    await this.pollState(state, team, this.now(), true);
                }
                catch (error) {
                    state.lastTickError = errorText(error);
                    this.deps.warn?.('agent-teams: operations poll failed for ' + state.teamId + ': ' + errorText(error));
                }
            }
        }
        finally {
            this.polling = false;
        }
        // Also collect usage for teams that have no governor state loaded yet only after a member was dispatched; dispatch loads them.
    }
    async hasGovernedMember(state, team) {
        return state.governor.snapshot().members.some(member => !member.terminal && team.members.some(candidate => candidate.id === member.memberId && candidate.status !== 'removed'));
    }
    enforcementView(state) {
        return { intervalMs: this.intervalMs, ...state.lastTickAtMs === undefined ? {} : { lastTickAtMs: state.lastTickAtMs }, ...state.lastTickError === undefined ? {} : { lastTickError: state.lastTickError }, executedActionIds: [...state.executedActions], actionErrors: Object.fromEntries(state.actionErrors) };
    }
    /** Read-only budget view; never proposes or performs a stop. */
    async budgetSnapshot(input) {
        if (input === null || typeof input !== 'object')
            throw new RuntimeOperationsError('invalid_request', 'snapshot input must be an object', 400);
        if (input.nowMs !== undefined && (typeof input.nowMs !== 'number' || !Number.isFinite(input.nowMs) || input.nowMs < 0))
            throw new RuntimeOperationsError('invalid_request', 'nowMs must be a non-negative finite number', 400);
        const { workspace, stateRoot, team } = await this.teamInput(input);
        const state = await this.runtimeState(stateRoot, workspace, team.id);
        const generatedAtMs = input.nowMs ?? this.now();
        return { configured: this.budgetsConfigured, generatedAtMs, governance: state.governor.snapshot(generatedAtMs), enforcement: this.enforcementView(state) };
    }
    async engineFor(workspace) {
        if (!this.worktreesEnabled)
            throw new RuntimeOperationsError('worktrees_disabled', 'Git worktrees are disabled in AgentTeams configuration', 409);
        const existing = this.engines.get(workspace);
        if (existing !== undefined)
            return existing;
        const creation = (async () => {
            const worktreeSettings = this.config.worktrees;
            const { enabled: _enabled, members: _members, integration, ...engineOptions } = worktreeSettings;
            // The queue wraps the same guarded engine used for provisioning, so its
            // per-agent diff and proof operate on exactly the records this runtime creates.
            const queue = new IntegrationQueue({ ...engineOptions, ...integration, repositoryRoot: workspace });
            await queue.initialize();
            const engine = queue.engine;
            const state = { engine, queue };
            this.engines.set(workspace, Promise.resolve(state));
            try {
                state.recovery = await engine.recover();
                this.recoveries.set(workspace, state.recovery);
                await this.bindRecovered(workspace, engine);
            }
            catch (error) {
                this.deps.warn?.('agent-teams: worktree recovery failed for ' + workspace + ': ' + errorText(error));
                throw error;
            }
            return state;
        })();
        this.engines.set(workspace, creation);
        try {
            return await creation;
        }
        catch (error) {
            this.engines.delete(workspace);
            throw error;
        }
    }
    async bindRecovered(workspace, engine) {
        // Include tombstones: recovery may finish a stored cleanup and delete the
        // checkout and its admin directory. Drop its cached cwd alias so a removed
        // worktree can never keep resolving as this primary workspace in-process.
        for (const record of await engine.listWorktrees({ includeRemoved: true })) {
            const owner = ownerFromKey(record.memberId);
            if (record.state === 'removed') {
                forgetWorktreeWorkspaceBinding(record.path);
                continue;
            }
            if (owner === undefined || record.state !== 'ready')
                continue;
            try {
                bindWorktreeWorkspace({ path: record.path, primaryWorkspace: workspace, teamId: owner.teamId, memberName: owner.memberName, worktreeId: record.id });
            }
            catch (error) {
                this.deps.warn?.('agent-teams: could not bind recovered worktree ' + record.id + ': ' + errorText(error));
            }
        }
    }
    /** Provision/reuse a selected member's worktree. Unselected members keep the primary cwd. */
    async ensureMemberWorktree(workspaceInput, team, member) {
        if (!this.isSelected(member))
            return undefined;
        const workspace = canonicalTeamWorkspace(workspaceInput);
        const state = await this.engineFor(workspace);
        const owner = worktreeOwnerKey(team.id, member.name);
        const records = (await state.engine.listWorktrees({ includeRemoved: true })).filter(record => record.memberId === owner);
        const existing = [...records].reverse().find(record => record.state === 'ready');
        if (existing !== undefined) {
            const binding = bindWorktreeWorkspace({ path: existing.path, primaryWorkspace: workspace, teamId: team.id, memberName: member.name, worktreeId: existing.id, ...member.id === '' ? {} : { memberId: member.id } });
            return { record: existing, binding };
        }
        const retained = [...records].reverse().find(record => record.state !== 'removed');
        if (retained !== undefined)
            throw new RuntimeOperationsError('worktree_needs_attention', 'member ' + member.name + ' has retained worktree ' + retained.id + ' in state ' + retained.state + '; inspect it and recover or clean it explicitly before relaunch', 409);
        // An already-spawned child keeps the cwd chosen by the host at first start;
        // never provision a fresh checkout and then deliver the warm child to the primary cwd (or a deleted path). A cold resumed child reuses its durable ready record. Only a not-yet-spawned member may provision a new worktree.
        if (member.id !== '')
            throw new RuntimeOperationsError('member_worktree_missing', 'member ' + member.name + ' is already spawned but has no ready isolated worktree; retire it and dispatch a fresh member instead of reusing its host cwd', 409);
        const base = await state.engine.captureBaseCommit();
        const record = await state.engine.provisionWorktree({ memberId: owner, name: member.name, base, ...this.openTaskFor(team, member.name) === undefined ? {} : { taskId: this.openTaskFor(team, member.name)?.id } });
        const binding = bindWorktreeWorkspace({ path: record.path, primaryWorkspace: workspace, teamId: team.id, memberName: member.name, worktreeId: record.id });
        return { record, binding };
    }
    /** Persist the host-allocated child session id in the durable workspace binding. */
    bindChildMember(workspaceInput, binding, memberId) {
        if (memberId.trim() === '')
            return binding;
        return updateWorktreeBindingMember(binding, memberId);
    }
    async integrationFor(input) {
        const { workspace, team } = await this.teamInput(input);
        if (!this.worktreesEnabled)
            throw new RuntimeOperationsError('worktrees_disabled', 'Git worktrees are disabled in AgentTeams configuration', 409);
        const state = await this.engineFor(workspace);
        return { workspace, team, queue: state.queue };
    }
    /** Only worktrees whose stable owner key belongs to this team are addressable through its routes. */
    teamOwnsIntegrationOwner(team, ownerKey) {
        if (typeof ownerKey !== 'string')
            return false;
        const owner = ownerFromKey(ownerKey);
        return owner !== undefined && owner.teamId === team.id && team.members.some(member => member.name === owner.memberName);
    }
    async requireIntegrationItem(queue, team, itemId) {
        const item = await queue.getItem(itemId);
        if (!this.teamOwnsIntegrationOwner(team, item.agentId))
            throw new RuntimeOperationsError('integration_not_found', 'integration item not found for this team', 404);
        return item;
    }
    /** Team-scoped read-only queue inventory. Disabled worktrees report inert state without creating a queue. */
    async integrationSnapshot(input) {
        const { workspace, team } = await this.teamInput(input);
        if (!this.worktreesEnabled)
            return { enabled: false, generatedAtMs: this.now(), items: [] };
        const state = await this.engineFor(workspace);
        const items = (await state.queue.listItems()).filter(item => this.teamOwnsIntegrationOwner(team, item.agentId));
        return { enabled: true, generatedAtMs: this.now(), items };
    }
    async integrationGet(input) {
        const { team, queue } = await this.integrationFor(input);
        return this.requireIntegrationItem(queue, team, input.itemId);
    }
    async integrationDiff(input) {
        const { team, queue } = await this.integrationFor(input);
        await this.requireIntegrationItem(queue, team, input.itemId);
        return queue.getAgentDiff(input.itemId);
    }
    async integrationDraft(input) {
        const { team, queue } = await this.integrationFor(input);
        await this.requireIntegrationItem(queue, team, input.itemId);
        return queue.buildPrDraft(input.itemId);
    }
    async integrationEnqueue(input) {
        if (typeof input.worktreeId !== 'string' || input.worktreeId.trim() === '')
            throw new RuntimeOperationsError('invalid_request', 'worktreeId must be a non-empty string', 400);
        const { team, queue } = await this.integrationFor(input);
        const records = await queue.engine.listWorktrees({ includeRemoved: false });
        const record = records.find(candidate => candidate.id === input.worktreeId && this.teamOwnsIntegrationOwner(team, candidate.memberId));
        if (record === undefined)
            throw new RuntimeOperationsError('worktree_not_found', 'no matching worktree for this team', 404);
        if (input.taskId !== undefined && (typeof input.taskId !== 'string' || input.taskId.trim() === '' || !team.tasks.some(task => task.id === input.taskId))) {
            throw new RuntimeOperationsError('task_not_found', 'task not found for this team', 404);
        }
        // Enqueue never approves or merges; the queue validates cleanliness, ownership and ahead state.
        return queue.enqueue({ worktreeId: record.id, title: input.title, ...input.taskId === undefined ? {} : { taskId: input.taskId } });
    }
    async integrationRefresh(input) {
        const { team, queue } = await this.integrationFor(input);
        await this.requireIntegrationItem(queue, team, input.itemId);
        return queue.refresh(input.itemId);
    }
    async integrationWithdraw(input) {
        const { team, queue } = await this.integrationFor(input);
        await this.requireIntegrationItem(queue, team, input.itemId);
        return queue.withdraw(input.itemId);
    }
    /** Rebase the item onto the target on a throwaway worktree and run configured checks. Never mutates the primary checkout. */
    async integrationPrepareProof(input) {
        const { team, queue } = await this.integrationFor(input);
        await this.requireIntegrationItem(queue, team, input.itemId);
        return queue.prepareProof(input.itemId);
    }
    /** Explicit owner approval; the route supplies attribution, never the request body. */
    async integrationApprove(input) {
        const { team, queue } = await this.integrationFor(input);
        await this.requireIntegrationItem(queue, team, input.itemId);
        const request = {
            approver: input.approver,
            ...input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision },
            ...input.expectedHead === undefined ? {} : { expectedHead: input.expectedHead },
            ...input.expectedBase === undefined ? {} : { expectedBase: input.expectedBase },
            ...input.expectedTargetCommit === undefined ? {} : { expectedTargetCommit: input.expectedTargetCommit },
            ...input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs },
            ...input.note === undefined ? {} : { note: input.note },
        };
        return queue.approve(input.itemId, request);
    }
    async integrationIntegrate(input) {
        const { team, queue } = await this.integrationFor(input);
        await this.requireIntegrationItem(queue, team, input.itemId);
        return queue.integrate(input.itemId, { approvalId: input.approvalId });
    }
    /** Read-only worktree inventory plus live statuses; never cleans or integrates. */
    async worktreeSnapshot(input) {
        const { workspace, team } = await this.teamInput(input);
        if (!this.worktreesEnabled)
            return { enabled: false, selection: 'disabled', selectedMembers: [], entries: [], recovery: null, enabledInRepository: false };
        const state = await this.engineFor(workspace);
        const records = await state.engine.listWorktrees({ includeRemoved: input.includeRemoved === true });
        const entries = [];
        for (const record of records) {
            const owner = ownerFromKey(record.memberId);
            const memberName = owner?.memberName ?? record.name ?? '';
            let status = null;
            let statusError;
            if (record.state === 'ready') {
                try {
                    status = await state.engine.getStatus(record.id);
                }
                catch (error) {
                    statusError = { code: error instanceof WorktreeError ? error.code : 'status_unavailable', message: errorText(error) };
                }
            }
            entries.push({ record, memberName, status, ...statusError === undefined ? {} : { statusError } });
        }
        const selected = this.config.worktrees?.members;
        const selectedMembers = selected === undefined ? team.members.filter(member => member.status !== 'removed').map(member => member.name) : [...selected];
        return { enabled: true, selection: selected === undefined ? 'all' : 'explicit', selectedMembers, entries, recovery: this.recoveries.get(workspace) ?? null, enabledInRepository: true };
    }
    /** Combined GUI/API snapshot for budgets, worktrees and recovery diagnostics. */
    async operationsSnapshot(input) {
        const budgets = await this.budgetSnapshot(input);
        const worktrees = await this.worktreeSnapshot(input);
        return { version: 1, teamId: sanitizeKey(input.teamId), generatedAtMs: budgets.generatedAtMs, budgets, worktrees };
    }
    async targetedRecord(input) {
        if (input === null || typeof input !== 'object')
            throw new RuntimeOperationsError('invalid_request', 'worktree input must be an object', 400);
        if (input.worktreeId !== undefined && input.memberName !== undefined)
            throw new RuntimeOperationsError('invalid_request', 'provide either worktreeId or memberName, not both', 400);
        if (input.worktreeId === undefined && input.memberName === undefined)
            throw new RuntimeOperationsError('invalid_request', 'worktreeId or memberName is required', 400);
        const { workspace, team } = await this.teamInput(input);
        const state = await this.engineFor(workspace);
        const records = await state.engine.listWorktrees({ includeRemoved: true });
        let record;
        if (input.worktreeId !== undefined) {
            if (typeof input.worktreeId !== 'string' || input.worktreeId.trim() === '')
                throw new RuntimeOperationsError('invalid_request', 'worktreeId must be a non-empty string', 400);
            record = records.find(candidate => candidate.id === input.worktreeId);
        }
        else {
            if (typeof input.memberName !== 'string' || input.memberName.trim() === '')
                throw new RuntimeOperationsError('invalid_request', 'memberName must be a non-empty string', 400);
            const member = team.members.find(candidate => candidate.name === input.memberName);
            if (member === undefined)
                throw new RuntimeOperationsError('member_not_found', 'member not found', 404);
            const owner = worktreeOwnerKey(team.id, member.name);
            record = [...records].reverse().find(candidate => candidate.memberId === owner && candidate.state !== 'removed');
        }
        if (record === undefined)
            throw new RuntimeOperationsError('worktree_not_found', 'no matching worktree for this team', 404);
        return { workspace, team, engine: state.engine, record };
    }
    async checkpointWorktree(input) {
        if (input.message !== undefined && (typeof input.message !== 'string' || input.message.trim() === ''))
            throw new RuntimeOperationsError('invalid_request', 'message must be a non-empty string', 400);
        const { workspace, team, engine, record } = await this.targetedRecord(input);
        const result = await engine.checkpoint(record.id, input.message === undefined ? {} : { message: input.message });
        try {
            await this.deps.onWorktreeCheckpoint?.({ teamId: team.id, workspace, worktreeId: record.id, memberId: record.memberId, commit: result.commit, committed: result.committed });
        }
        catch (error) {
            this.deps.warn?.(`agent-teams: worktree checkpoint boundary was not recorded: ${errorText(error)}`);
        }
        return result;
    }
    async prepareWorktreeIntegration(input) {
        if (typeof input.target !== 'string' || input.target.trim() === '')
            throw new RuntimeOperationsError('invalid_request', 'target branch is required', 400);
        if (input.expectedTargetCommit !== undefined && typeof input.expectedTargetCommit !== 'string')
            throw new RuntimeOperationsError('invalid_request', 'expectedTargetCommit must be a string', 400);
        const { engine, record } = await this.targetedRecord(input);
        return engine.prepareIntegration(record.id, { target: input.target, ...input.expectedTargetCommit === undefined ? {} : { expectedTargetCommit: input.expectedTargetCommit } });
    }
    async integrateWorktree(input) {
        if (typeof input.target !== 'string' || input.target.trim() === '')
            throw new RuntimeOperationsError('invalid_request', 'target branch is required', 400);
        if (input.expectedTargetCommit !== undefined && typeof input.expectedTargetCommit !== 'string')
            throw new RuntimeOperationsError('invalid_request', 'expectedTargetCommit must be a string', 400);
        if (input.message !== undefined && (typeof input.message !== 'string' || input.message.trim() === ''))
            throw new RuntimeOperationsError('invalid_request', 'message must be a non-empty string', 400);
        const { engine, record } = await this.targetedRecord(input);
        return engine.integrate(record.id, { target: input.target, ...input.expectedTargetCommit === undefined ? {} : { expectedTargetCommit: input.expectedTargetCommit }, ...input.message === undefined ? {} : { message: input.message } });
    }
    async cleanupWorktree(input) {
        if (input.force !== undefined && typeof input.force !== 'boolean')
            throw new RuntimeOperationsError('invalid_request', 'force must be a boolean', 400);
        const { team, engine, record } = await this.targetedRecord(input);
        const owner = ownerFromKey(record.memberId);
        const member = team.members.find(candidate => candidate.name === (owner?.memberName ?? record.name));
        // Idle is not enough: a warm member keeps its host cwd for a later task, and a
        // stopped-but-retained member can be retried. Removing its cwd underneath it would strand the next delivery. Explicit cleanup is allowed only after the member is removed (or before any child was spawned), with its work finished.
        const childExists = member !== undefined && member.id !== '' && member.status !== 'removed';
        if (childExists || (member !== undefined && (member.status === 'working' || this.openTaskFor(team, member.name) !== undefined)))
            throw new RuntimeOperationsError('member_active', 'finish the member\'s open task and remove the member before cleaning up its worktree; a warm or stopped-retained child keeps its cwd', 409);
        const result = await engine.cleanup(record.id, input.force === true ? { force: true } : {});
        if (result.removed)
            forgetWorktreeWorkspaceBinding(record.path);
        return result;
    }
    async recoverWorktrees(input) {
        const { workspace } = await this.teamInput(input);
        const state = await this.engineFor(workspace);
        const report = await state.engine.recover();
        state.recovery = report;
        this.recoveries.set(workspace, report);
        await this.bindRecovered(workspace, state.engine);
        return report;
    }
}
/** Build runtime operations from plugin ToolsConfig. Throws synchronously for invalid budgets/worktree options. */
export function createRuntimeOperations(config, deps) {
    const operations = config.operationsConfig ?? { budgets: config.budgets, ...config.worktrees === undefined ? {} : { worktrees: config.worktrees }, ...config.operations?.pollIntervalMs === undefined ? {} : { pollIntervalMs: config.operations.pollIntervalMs } };
    return new RuntimeOperations({ stateDir: config.stateDir, ...operations, ...config.operations?.pollIntervalMs === undefined ? {} : { pollIntervalMs: config.operations.pollIntervalMs } }, { ...deps, warn: deps.warn ?? ((message) => console.warn(message)) });
}
