/**
 * Project roll-up across team worktrees. All integration goes through the
 * ordered IntegrationQueue; this module never edits a primary checkout itself.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { IntegrationQueue, type IntegrationQueueItem, type IntegrationQueueOptions, type IntegrationApproval } from './integration-queue.js';

export const PROJECT_ROLLUP_VERSION = 1;
export type ProjectRollupErrorCode = 'ROLLUP_INVALID_REQUEST' | 'ROLLUP_NOT_INITIALIZED' | 'ROLLUP_STATE_CORRUPT';
export class ProjectRollupError extends Error {
  readonly code: ProjectRollupErrorCode;
  constructor(code: ProjectRollupErrorCode, message: string) { super(message); this.name = 'ProjectRollupError'; this.code = code; }
}
export interface ProjectRollupOptions extends IntegrationQueueOptions { readonly stateRoot: string; readonly integrationStateDir?: string; readonly worktreesRoot?: string; }
export interface RollupRegistration { readonly worktreeId: string; readonly teamId: string; readonly memberId: string; readonly taskId?: string; readonly title: string; readonly branch: string; readonly path: string; readonly itemId?: string; readonly sequence?: number; readonly registeredAt: string; }
export interface RollupApprovalInput { readonly approver: string; readonly approvalId?: string; readonly expectedRevision?: number; readonly ttlMs?: number; readonly note?: string; }
export interface RollupEntry { readonly sequence: number; readonly itemId: string; readonly teamId: string; readonly memberId: string; readonly taskId?: string; readonly title: string; readonly worktreeId: string; readonly status: IntegrationQueueItem['status']; readonly revision: number; readonly headCommit: string; readonly integratedCommit?: string; readonly reason?: string; readonly details?: string; }
export interface ProjectRollupReport { readonly targetBranch: string; readonly startedAt: string; readonly finishedAt: string; readonly entries: readonly RollupEntry[]; readonly integratedItemIds: readonly string[]; readonly blocked?: { readonly itemId: string; readonly teamId: string; readonly status: string; readonly reason: string; readonly details?: string }; readonly complete: boolean; }
export interface ProjectRollupState { readonly version: 1; readonly registrations: Readonly<Record<string, { readonly teamId: string; readonly memberId: string; readonly title: string; readonly taskId?: string; readonly registeredAt: string }>>; }
export const PROJECT_ROLLUP_LIMITATIONS: readonly string[] = Object.freeze([
  'Integration requires an explicit approval entry for each item supplied by the host; the roll-up never self-approves or opens/merges a remote PR.',
  'Items are attempted in durable queue sequence order; the default stops at the first blocked item so later work is not presented as integrated.',
  'Approval input is a host attestation, not a verified human identity.',
  'Roll-up covers registered Git worktrees whose base/target share history; arbitrary cross-repository roll-up is out of scope.',
]);
function text(v: unknown, label: string, max = 512): string { if (typeof v !== 'string' || v.length === 0 || v.length > max || /[\u0000-\u001f\u007f]/.test(v)) throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', label + ' must be non-empty printable text (max ' + String(max) + ')'); return v; }
function optText(v: unknown, label: string, max = 512): string | undefined { return v === undefined ? undefined : text(v, label, max); }
function isRecord(v: unknown): v is Record<string, unknown> { return typeof v === 'object' && v !== null && !Array.isArray(v); }

export class ProjectRollup {
  readonly stateRoot: string;
  readonly queue: IntegrationQueue;
  readonly targetBranch: string;
  private readonly registryFile: string;
  private initialized = false;
  private registrations: Record<string, { teamId: string; memberId: string; title: string; taskId?: string; registeredAt: string }> = {};

  constructor(options: ProjectRollupOptions) {
    if (!isRecord(options)) throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'options are required');
    this.stateRoot = resolve(text(options.stateRoot, 'stateRoot', 2048));
    const { stateRoot: _ignoredRoot, integrationStateDir, ...queueOptions } = options;
    this.targetBranch = typeof options.targetBranch === 'string' ? options.targetBranch : 'main';
    this.queue = new IntegrationQueue({ ...queueOptions, stateDir: integrationStateDir ?? join(this.stateRoot, 'rollup', 'integration'), worktreesRoot: options.worktreesRoot ?? join(this.stateRoot, 'rollup', 'worktrees') });
    this.registryFile = join(this.stateRoot, 'remote-git', 'rollup-registry.json');
  }
  private loadRegistry(): void {
    if (!existsSync(this.registryFile)) { this.registrations = {}; return; }
    try {
      const raw: unknown = JSON.parse(readFileSync(this.registryFile, 'utf8'));
      if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.registrations)) throw new Error('shape');
      const next: Record<string, { teamId: string; memberId: string; title: string; taskId?: string; registeredAt: string }> = {};
      for (const [id, value] of Object.entries(raw.registrations)) {
        if (!isRecord(value) || typeof value.teamId !== 'string' || typeof value.memberId !== 'string' || typeof value.title !== 'string' || typeof value.registeredAt !== 'string') throw new Error('entry');
        next[id] = { teamId: value.teamId, memberId: value.memberId, title: value.title, registeredAt: value.registeredAt, ...(typeof value.taskId === 'string' ? { taskId: value.taskId } : {}) };
      }
      this.registrations = next;
    } catch (error) { throw new ProjectRollupError('ROLLUP_STATE_CORRUPT', 'roll-up registry is unreadable or corrupt: ' + (error instanceof Error ? error.message : String(error))); }
  }
  private saveRegistry(): void {
    mkdirSync(dirname(this.registryFile), { recursive: true }); const temp = this.registryFile + '.tmp-' + String(process.pid); const state: ProjectRollupState = { version: 1, registrations: this.registrations };
    writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', 'utf8'); renameSync(temp, this.registryFile);
  }
  async initialize(): Promise<void> {
    this.loadRegistry();
    const engine = this.queue.engine;
    if (typeof (engine as unknown as { initialize?: unknown }).initialize === 'function') await (engine as unknown as { initialize: () => Promise<unknown> }).initialize();
    if (typeof (this.queue as unknown as { initialize?: () => Promise<unknown> }).initialize === 'function') await this.queue.initialize();
    this.initialized = true;
  }
  private assertInitialized(): void { if (!this.initialized) throw new ProjectRollupError('ROLLUP_NOT_INITIALIZED', 'call initialize() first'); }

  /** Provision an isolated worktree for a team. This does not enqueue or integrate anything. */
  async registerWorktree(input: { memberId: string; teamId?: string; title: string; taskId?: string; name?: string; base?: string; now?: number }): Promise<RollupRegistration> {
    this.assertInitialized(); if (!isRecord(input)) throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'input is required');
    const memberId = text(input.memberId, 'memberId', 128); const teamId = optText(input.teamId, 'teamId', 128) ?? memberId; const title = text(input.title, 'title', 256); const taskId = optText(input.taskId, 'taskId', 128); const name = optText(input.name, 'name', 80); const base = optText(input.base, 'base', 256);
    const worktree = await this.queue.engine.provisionWorktree({ memberId, ...(taskId === undefined ? {} : { taskId }), ...(name === undefined ? {} : { name }), ...(base === undefined ? {} : { base }) });
    const registeredAt = new Date(input.now ?? Date.now()).toISOString();
    this.registrations[worktree.id] = { teamId, memberId, title, registeredAt, ...(taskId === undefined ? {} : { taskId }) }; this.saveRegistry();
    return { worktreeId: worktree.id, teamId, memberId, title, ...(taskId === undefined ? {} : { taskId }), branch: worktree.branch, path: worktree.path, registeredAt };
  }
  /** Enqueue one registered worktree after its team committed a clean contribution. No proof, approval or integration is performed here. */
  async submitWorktree(worktreeId: string, input: { title?: string; taskId?: string } = {}): Promise<RollupRegistration> {
    this.assertInitialized(); if (!isRecord(input)) throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'input must be an object');
    const id = text(worktreeId, 'worktreeId', 128); const reg = this.registrations[id]; if (reg === undefined) throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'worktree is not registered in this roll-up');
    const title = optText(input.title, 'title', 256) ?? reg.title; const taskId = optText(input.taskId, 'taskId', 128) ?? reg.taskId;
    const worktree = await this.queue.engine.getWorktree(id); if (worktree.state !== 'ready') throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'registered worktree is not ready');
    const item = await this.queue.enqueue({ worktreeId: id, title, ...(taskId === undefined ? {} : { taskId }) });
    return { worktreeId: id, teamId: reg.teamId, memberId: reg.memberId, title, ...(taskId === undefined ? {} : { taskId }), branch: worktree.branch, path: worktree.path, itemId: item.id, sequence: item.sequence, registeredAt: reg.registeredAt };
  }
  private identify(item: IntegrationQueueItem): { teamId: string; memberId: string } {
    const reg = this.registrations[item.worktreeId];
    return { teamId: reg?.teamId ?? item.agentId, memberId: reg?.memberId ?? item.agentId };
  }
  async listRegistrations(): Promise<readonly RollupRegistration[]> {
    this.assertInitialized(); const items = await this.queue.listItems(); const byWorktree = new Map(items.map((item) => [item.worktreeId, item]));
    const out: RollupRegistration[] = [];
    for (const w of await this.queue.engine.listWorktrees()) {
      const reg = this.registrations[w.id]; if (reg === undefined) continue; const item = byWorktree.get(w.id);
      out.push({ worktreeId: w.id, teamId: reg.teamId, memberId: reg.memberId, title: reg.title, ...(reg.taskId === undefined ? {} : { taskId: reg.taskId }), branch: w.branch, path: w.path, ...(item === undefined ? {} : { itemId: item.id, sequence: item.sequence }), registeredAt: reg.registeredAt });
    }
    return out.sort((a, b) => (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER) || (a.worktreeId < b.worktreeId ? -1 : a.worktreeId > b.worktreeId ? 1 : 0));
  }

  private async entry(item: IntegrationQueueItem, reason?: string, details?: string): Promise<RollupEntry> {
    const who = this.identify(item);
    return { sequence: item.sequence, itemId: item.id, teamId: who.teamId, memberId: who.memberId, ...(item.taskId === undefined ? {} : { taskId: item.taskId }), title: item.title, worktreeId: item.worktreeId, status: item.status, revision: item.revision, headCommit: item.headCommit, ...(item.integration === undefined ? {} : { integratedCommit: item.integration.newTargetCommit }), ...(reason === undefined ? {} : { reason }), ...(details === undefined ? {} : { details }) };
  }
  /** Observe ordered queue state without preparing proofs or changing approvals. */
  async orderedEntries(): Promise<readonly RollupEntry[]> {
    this.assertInitialized(); const items = await this.queue.listItems(); const out: RollupEntry[] = []; for (const item of items) out.push(await this.entry(item)); return out;
  }
  /** Refresh one queued item after its team committed clean checkpoint(s) in the registered worktree. */
  async refreshItem(itemId: string): Promise<RollupEntry> {
    this.assertInitialized();
    const item = await this.queue.refresh(text(itemId, 'itemId', 128));
    return this.entry(item);
  }
  /** Explicit owner approval for one proven item, delegated to IntegrationQueue.approve. */
  async approveItem(itemId: string, input: RollupApprovalInput): Promise<IntegrationApproval> {
    this.assertInitialized(); if (!isRecord(input)) throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'approval input is required');
    const approver = text(input.approver, 'approver', 128);
    return this.queue.approve(text(itemId, 'itemId', 128), { approver, ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }), ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }), ...(input.note === undefined ? {} : { note: input.note }) });
  }
  /**
   * Advance the ordered roll-up. approvals maps itemId to explicit host approval.
   * Unapproved ready items block the roll-up without being approved implicitly.
   */
  async rollUp(input: { readonly approvals?: Readonly<Record<string, RollupApprovalInput>>; readonly continueOnBlocked?: boolean; readonly now?: number } = {}): Promise<ProjectRollupReport> {
    this.assertInitialized(); if (!isRecord(input)) throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'input must be an object');
    const approvals = input.approvals ?? {}; if (!isRecord(approvals)) throw new ProjectRollupError('ROLLUP_INVALID_REQUEST', 'approvals must be an object keyed by itemId');
    const startedAt = new Date(input.now ?? Date.now()).toISOString(); const integrated: string[] = []; const entries: RollupEntry[] = []; let blocked: ProjectRollupReport['blocked'];
    for (const initial of await this.queue.listItems()) {
      let item: IntegrationQueueItem = initial;
      const blockIt = (reason: string, details?: string): void => { if (blocked === undefined) { const who = this.identify(item); blocked = { itemId: item.id, teamId: who.teamId, status: item.status, reason, ...(details === undefined ? {} : { details }) }; } entries.push({ ...(this.entrySync(item, reason, details)) }); };
      if (['integrated', 'withdrawn', 'nothing_to_integrate'].includes(item.status)) { entries.push(await this.entry(item)); continue; }
      try {
        if (['queued', 'stale', 'integration_failed', 'conflicted', 'checks_failed'].includes(item.status)) item = await this.queue.prepareProof(item.id);
        if (item.status === 'conflicted' || item.status === 'checks_failed') {
          const paths = item.proof?.conflicts === undefined ? '' : ' conflicts=' + item.proof.conflicts.map(c => typeof c === 'string' ? c : String((c as unknown as { path?: unknown }).path ?? '')).join(',');
          blockIt(item.status, item.proof?.checks?.filter(c => c.status !== 'passed').map(c => c.name + ':' + c.status).join(',') || paths || undefined); if (input.continueOnBlocked !== true) break; continue;
        }
        if (item.status === 'nothing_to_integrate') { entries.push(await this.entry(item)); continue; }
        if (item.status === 'proof_ready') {
          const approvalInput = approvals[item.id];
          if (approvalInput === undefined) { blockIt('approval_required'); if (input.continueOnBlocked !== true) break; continue; }
          await this.approveItem(item.id, approvalInput);
          item = await this.queue.getItem(item.id);
        }
        if (item.status === 'approved') {
          const supplied = approvals[item.id]; const approvalId = supplied?.approvalId ?? item.approval?.approvalId;
          if (approvalId === undefined) { blockIt('approval_required'); if (input.continueOnBlocked !== true) break; continue; }
          item = await this.queue.integrate(item.id, { approvalId });
        }
        if (item.status === 'integrated') { integrated.push(item.id); entries.push(await this.entry(item)); }
        else { blockIt(item.status === 'stale' ? 'target_advanced_retry_rollup' : 'integration_' + item.status, item.lastError); if (input.continueOnBlocked !== true) break; }
      } catch (error) {
        const details = error instanceof Error ? error.message : String(error);
        try { item = await this.queue.getItem(item.id); } catch { /* keep previous snapshot */ }
        blockIt('integration_error', details); if (input.continueOnBlocked !== true) break;
      }
    }
    return { targetBranch: this.targetBranch, startedAt, finishedAt: new Date().toISOString(), entries, integratedItemIds: integrated, ...(blocked === undefined ? {} : { blocked }), complete: blocked === undefined };
  }
  private entrySync(item: IntegrationQueueItem, reason?: string, details?: string): RollupEntry { const who = this.identify(item); return { sequence: item.sequence, itemId: item.id, teamId: who.teamId, memberId: who.memberId, ...(item.taskId === undefined ? {} : { taskId: item.taskId }), title: item.title, worktreeId: item.worktreeId, status: item.status, revision: item.revision, headCommit: item.headCommit, ...(item.integration === undefined ? {} : { integratedCommit: item.integration.newTargetCommit }), ...(reason === undefined ? {} : { reason }), ...(details === undefined ? {} : { details }) }; }
}
