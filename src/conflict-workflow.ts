/**
 * Isolated Git conflict workflow and selective journal-backed restoration.
 * AgentTeams v0.5.0. No operation in this module writes the primary checkout:
 * merges run in a detached temporary worktree under stateRoot.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { SideEffectJournal } from './side-effect-journal.js';

export const CONFLICT_WORKFLOW_VERSION = 1;
export const MAX_CONFLICT_TEXT_BYTES = 262144;
export type ConflictWorkflowErrorCode = 'CONFLICT_INVALID_REQUEST' | 'CONFLICT_SESSION_NOT_FOUND' | 'CONFLICT_SESSION_STATE' | 'CONFLICT_PATH_NOT_CONFLICTED' | 'CONFLICT_SIDE_UNAVAILABLE' | 'CONFLICT_BINARY_CONTENT' | 'CONFLICT_RESOLUTION_PENDING' | 'CONFLICT_GIT_FAILED' | 'CONFLICT_JOURNAL_UNAVAILABLE';
export class ConflictWorkflowError extends Error {
  readonly code: ConflictWorkflowErrorCode;
  constructor(code: ConflictWorkflowErrorCode, message: string) { super(message); this.name = 'ConflictWorkflowError'; this.code = code; }
}
export interface ConflictSide { readonly exists: boolean; readonly bytes: number; readonly binary: boolean; readonly truncated: boolean; readonly text?: string; readonly sha256?: string; }
export interface ConflictFileInspection { readonly path: string; readonly ours: ConflictSide; readonly theirs: ConflictSide; readonly base: ConflictSide; readonly diff: string; readonly diffTruncated: boolean; readonly resolution?: ConflictResolution; readonly request?: AgentResolutionRequest; }
export interface ConflictResolution { readonly choice: 'ours' | 'theirs' | 'base' | 'manual'; readonly by: string; readonly at: string; readonly contentSha256: string; readonly agentId?: string; }
export interface AgentResolutionRequest { readonly status: 'pending' | 'applied'; readonly requestedBy: string; readonly requestedAt: string; readonly agentId?: string; readonly instruction?: string; readonly appliedBy?: string; readonly appliedAt?: string; }
export interface ConflictSession { sessionId: string; version: 1; repositoryRoot: string; checkout: string; ours: string; theirs: string; mergeBase: string; primaryHeadAtStart: string; status: 'conflicted' | 'resolved' | 'committed'; conflicts: string[]; files: Readonly<Record<string, ConflictFileInspection>>; createdAt: string; updatedAt: string; commit?: string; committedBy?: string; commitMessage?: string; }
export interface StartConflictInput { ours?: string; theirs: string; now?: number; }
export interface CommitResolutionInput { by: string; message?: string; now?: number; }
export interface IsolatedRebaseResult {
  readonly rebaseId: string; readonly status: 'conflict' | 'resolved' | 'rebased'; readonly repositoryRoot: string; readonly checkout: string;
  readonly upstreamCommit: string; readonly originalHead: string; readonly mergeBase: string; readonly requestedBy: string; readonly continuedBy?: string;
  readonly conflicts: readonly string[]; readonly files: Readonly<Record<string, ConflictFileInspection>>; readonly commit?: string;
  readonly primaryHeadAtStart: string; readonly primaryHeadUnchanged: boolean; readonly createdAt: string; readonly updatedAt: string;
}
interface IsolatedRebaseRecord extends ConflictSession { rebaseId: string; requestedBy: string; continuedBy?: string; originalHead: string; upstreamCommit: string; }
interface ContinueRebaseInput { by: string; now?: number; }
type AnyConflictSession = ConflictSession & Partial<IsolatedRebaseRecord>;
export interface ConflictWorkflowOptions { stateRoot: string; repositoryRoot: string; gitCommand?: string; timeoutMs?: number; journalDir?: string; journalRoot?: string; }
export type SelectiveRestoreResult = { receiptId: string; target: string; operation: string; outcome: 'restored' | 'already_at_pre_image' | 'already_rolled_back'; changed: boolean; receiptStatus: string };
export const CONFLICT_WORKFLOW_LIMITATIONS: readonly string[] = Object.freeze([
  'Conflict sessions are in-memory; a restarted host loses session handles. Temporary worktrees live under stateRoot and may be removed by the owner only.',
  'A committed resolution is a detached commit object, not a branch or ref; it can be garbage-collected unless the operator exports or integrates it.',
  'Inspection reads UTF-8 with a bounded preview (256 KiB) and treats NUL-containing or oversized sides as non-selectable text; binary conflicts require manual external resolution.',
  'Rebase runs only when explicitly requested, in a detached isolated worktree; no operation rebases, merges into, or updates the primary checkout, a remote, or a protected branch.',
  'Selective restore acts only on paths present in the verified SideEffectJournal; it never reverts unjournaled or later unrelated edits silently (the journal refuses drifted targets).',
]);
function hash256(data: string | Buffer): string { return createHash('sha256').update(data).digest('hex'); }
function text(value: unknown, label: string, max = 512): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', label + ' must be a non-empty printable string of at most ' + String(max) + ' characters');
  return value;
}
function optText(value: unknown, label: string, max = 512): string | undefined { return value === undefined ? undefined : text(value, label, max); }
function timeValue(now: unknown): number { if (now === undefined) return Date.now(); if (typeof now !== 'number' || !Number.isFinite(now) || now < 0) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'now must be a non-negative finite number'); return Math.trunc(now); }
function safeRevision(value: unknown, label: string): string { const v = text(value, label, 256); if (v.startsWith('-') || /[\s~^:?*[\]\\]/.test(v) && !/^[0-9a-f]{7,64}$/i.test(v)) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', label + ' is not a safe commit revision'); return v; }

export class ConflictWorkflow {
  readonly stateRoot: string;
  readonly repositoryRoot: string;
  private readonly gitCommand: string;
  private readonly timeoutMs: number;
  private readonly journalDir: string | undefined;
  private readonly journalRoot: string | undefined;
  private readonly sessions = new Map<string, ConflictSession>();
  private readonly rebases = new Map<string, IsolatedRebaseRecord>();

  constructor(options: ConflictWorkflowOptions) {
    if (typeof options !== 'object' || options === null) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'options are required');
    this.stateRoot = resolve(text(options.stateRoot, 'stateRoot', 2048));
    this.repositoryRoot = resolve(text(options.repositoryRoot, 'repositoryRoot', 2048));
    this.gitCommand = optText(options.gitCommand, 'gitCommand', 256) ?? 'git';
    const timeout = options.timeoutMs ?? 30000;
    if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout < 100 || timeout > 300000) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'timeoutMs must be an integer between 100 and 300000');
    this.timeoutMs = timeout;
    this.journalDir = options.journalDir === undefined ? undefined : resolve(text(options.journalDir, 'journalDir', 2048));
    this.journalRoot = options.journalRoot === undefined ? undefined : resolve(text(options.journalRoot, 'journalRoot', 2048));
  }

  private git(args: readonly string[], cwd: string, binary = false): { status: number; stdout: Buffer; stderr: string } {
    const result = spawnSync(this.gitCommand, [...args], { cwd, timeout: this.timeoutMs, encoding: binary ? 'buffer' : 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } });
    if (result.error !== undefined) throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', 'git ' + String(args[0]) + ' could not run: ' + result.error.message);
    return { status: result.status ?? -1, stdout: binary ? (result.stdout as Buffer) : Buffer.from(String(result.stdout ?? ''), 'utf8'), stderr: String(result.stderr ?? '').slice(0, 2000) };
  }
  private requireGit(args: readonly string[], cwd: string, what: string): string { const r = this.git(args, cwd); if (r.status !== 0) throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', what + ' failed: ' + r.stderr.trim()); return r.stdout.toString('utf8'); }
  private resolveCommit(rev: string): string { const out = this.requireGit(['rev-parse', '--verify', '--quiet', rev + '^{commit}'], this.repositoryRoot, 'resolve revision').trim(); if (!/^[0-9a-f]{40,64}$/.test(out)) throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', 'revision did not resolve to a commit'); return out; }
  private requireSession(sessionId: string): ConflictSession { const s = this.sessions.get(text(sessionId, 'sessionId', 128)); if (s === undefined) throw new ConflictWorkflowError('CONFLICT_SESSION_NOT_FOUND', 'unknown conflict session'); return s; }
  private clone<T extends ConflictSession>(session: T): T { return structuredClone(session); }
  private requireAnySession(sessionId: unknown): AnyConflictSession {
    const id = text(sessionId, 'sessionId', 128);
    const found: ConflictSession | undefined = this.sessions.get(id) ?? this.rebases.get(id);
    if (found === undefined) throw new ConflictWorkflowError('CONFLICT_SESSION_NOT_FOUND', 'unknown conflict session');
    return found;
  }
  private requireRebase(rebaseId: unknown): IsolatedRebaseRecord {
    const found = this.rebases.get(text(rebaseId, 'rebaseId', 128));
    if (found === undefined) throw new ConflictWorkflowError('CONFLICT_SESSION_NOT_FOUND', 'unknown isolated rebase');
    return found;
  }
  private unmergedPaths(checkout: string): string[] {
    const listed = this.git(['ls-files', '-u', '-z'], checkout, true);
    if (listed.status !== 0) throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', 'could not list unmerged rebase paths');
    const paths = new Set<string>();
    for (const record of listed.stdout.toString('utf8').split('\u0000')) { if (record.length === 0) continue; const tab = record.indexOf('\t'); if (tab > 0) paths.add(record.slice(tab + 1)); }
    return [...paths].sort();
  }
  private rebaseResult(record: IsolatedRebaseRecord): IsolatedRebaseResult {
    const primaryNow = this.requireGit(['rev-parse', 'HEAD'], this.repositoryRoot, 'verify primary HEAD').trim();
    return structuredClone({ rebaseId: record.rebaseId, status: record.status === 'committed' ? 'rebased' as const : record.status === 'conflicted' ? 'conflict' as const : record.status, repositoryRoot: record.repositoryRoot, checkout: record.checkout, upstreamCommit: record.upstreamCommit, originalHead: record.originalHead, mergeBase: record.mergeBase, requestedBy: record.requestedBy, ...(record.continuedBy === undefined ? {} : { continuedBy: record.continuedBy }), conflicts: [...record.conflicts], files: record.files, ...(record.commit === undefined ? {} : { commit: record.commit }), primaryHeadAtStart: record.primaryHeadAtStart, primaryHeadUnchanged: primaryNow === record.primaryHeadAtStart, createdAt: record.createdAt, updatedAt: record.updatedAt });
  }
  private finishRebaseCheckout(repositoryRoot: string, checkout: string): void {
    if (checkout.length === 0) return;
    const removed = this.git(['worktree', 'remove', '--force', checkout], repositoryRoot);
    if (removed.status !== 0 || existsSync(checkout)) throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', 'isolated rebase worktree could not be removed: ' + removed.stderr.trim());
    rmSync(dirname(checkout), { recursive: true, force: true });
  }

  async startMergeConflictSession(input: StartConflictInput): Promise<ConflictSession> {
    if (typeof input !== 'object' || input === null) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'input is required');
    const now = timeValue(input.now);
    const theirsRev = safeRevision(input.theirs, 'theirs');
    const oursRef = input.ours === undefined ? 'HEAD' : safeRevision(input.ours, 'ours');
    const ours = this.resolveCommit(oursRef);
    const theirs = this.resolveCommit(theirsRev);
    this.requireGit(['rev-parse', '--git-dir'], this.repositoryRoot, 'verify repository');
    const mergeBase = this.requireGit(['merge-base', ours, theirs], this.repositoryRoot, 'find merge base').trim();
    const primaryHeadAtStart = this.requireGit(['rev-parse', 'HEAD'], this.repositoryRoot, 'read primary HEAD').trim();
    const sessionId = 'cw-' + randomUUID();
    const dir = join(this.stateRoot, 'remote-git', 'conflicts', sessionId);
    const checkout = join(dir, 'worktree');
    mkdirSync(dir, { recursive: true });
    try {
      this.requireGit(['worktree', 'add', '--detach', checkout, ours], this.repositoryRoot, 'create isolated worktree');
      const merge = this.git(['-c', 'user.name=AgentTeams Conflict Isolation', '-c', 'user.email=agent-teams@local', 'merge', '--no-ff', '--no-commit', '--no-edit', theirs], checkout);
      if (merge.status !== 0 && merge.status !== 1) throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', 'isolated merge failed: ' + merge.stderr.trim());
      const unmerged = this.git(['ls-files', '-u', '-z'], checkout, true);
      if (unmerged.status !== 0) throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', 'could not list conflicts');
      const pathSet = new Set<string>();
      for (const record of unmerged.stdout.toString('utf8').split('\u0000')) { if (record.length === 0) continue; const tab = record.indexOf('\t'); if (tab > 0) pathSet.add(record.slice(tab + 1)); }
      const conflicts = [...pathSet].sort();
      if (merge.status === 0 && conflicts.length === 0) {
        this.requireGit(['commit', '--no-verify', '-m', 'AgentTeams isolated clean merge ' + theirs], checkout, 'commit clean isolated merge');
        const mergeCommit = this.resolveCommit(this.requireGit(['rev-parse', 'HEAD'], checkout, 'read clean isolated merge commit').trim());
        this.requireGit(['worktree', 'remove', '--force', checkout], this.repositoryRoot, 'remove clean worktree');
        rmSync(dir, { recursive: true, force: true });
        const createdAt = new Date(now).toISOString();
        const primaryAfter = this.requireGit(['rev-parse', 'HEAD'], this.repositoryRoot, 'verify primary HEAD').trim();
        if (primaryAfter !== primaryHeadAtStart) throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', 'primary HEAD changed during clean merge');
        const cleanSession: ConflictSession = { sessionId, version: 1, repositoryRoot: this.repositoryRoot, checkout: '', ours, theirs, mergeBase, primaryHeadAtStart, status: 'committed', conflicts: [], files: {}, createdAt, updatedAt: createdAt, commit: this.resolveCommit(mergeCommit), committedBy: 'isolated-clean-merge', commitMessage: 'clean isolated merge' };
        this.sessions.set(sessionId, cleanSession);
        return this.clone(cleanSession);
      }
      const files: Record<string, ConflictFileInspection> = {};
      for (const p of conflicts) files[p] = this.inspectConflictFile(checkout, p, undefined);
      const session: ConflictSession = { sessionId, version: 1, repositoryRoot: this.repositoryRoot, checkout, ours, theirs, mergeBase, primaryHeadAtStart, status: 'conflicted', conflicts, files, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() };
      this.sessions.set(sessionId, session);
      return this.clone(session);
    } catch (error) {
      this.git(['worktree', 'remove', '--force', checkout], this.repositoryRoot);
      rmSync(dir, { recursive: true, force: true });
      if (error instanceof ConflictWorkflowError) throw error;
      throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', 'conflict session could not start: ' + (error instanceof Error ? error.message : String(error)));
    }
  }

  private readSide(checkout: string, rev: string, path: string): ConflictSide {
    const out = this.git(['cat-file', 'blob', rev], checkout, true);
    if (out.status !== 0) return { exists: false, bytes: 0, binary: false, truncated: false };
    const data = out.stdout;
    const binary = data.includes(0);
    const truncated = data.length > MAX_CONFLICT_TEXT_BYTES;
    const sha256 = hash256(data);
    if (binary) return { exists: true, bytes: data.length, binary: true, truncated, sha256 };
    const slice = truncated ? data.subarray(0, MAX_CONFLICT_TEXT_BYTES) : data;
    return { exists: true, bytes: data.length, binary: false, truncated, text: slice.toString('utf8'), sha256 };
  }
  private inspectConflictFile(checkout: string, path: string, existing?: ConflictFileInspection): ConflictFileInspection {
    const base = this.readSide(checkout, ':' + '1:' + path, path);
    const ours = this.readSide(checkout, ':' + '2:' + path, path);
    const theirs = this.readSide(checkout, ':' + '3:' + path, path);
    const diffOut = this.git(['diff', '--no-ext-diff', '--no-color', '--no-textconv', '--', path], checkout);
    const fullDiff = diffOut.status === 0 || diffOut.status === 1 ? diffOut.stdout.toString('utf8') : '';
    const diff = fullDiff.slice(0, MAX_CONFLICT_TEXT_BYTES);
    return { path, base, ours, theirs, diff, diffTruncated: fullDiff.length > MAX_CONFLICT_TEXT_BYTES, ...(existing?.resolution === undefined ? {} : { resolution: existing.resolution }), ...(existing?.request === undefined ? {} : { request: existing.request }) };
  }
  getSession(sessionId: string): ConflictSession { return this.clone(this.requireSession(sessionId)); }
  listSessions(): readonly ConflictSession[] { return [...this.sessions.values()].map(s => this.clone(s)); }
  inspectConflict(sessionId: string, path: string): ConflictFileInspection {
    const session = this.requireAnySession(sessionId); const p = text(path, 'path', 1024);
    const current = session.files[p];
    if (current === undefined) throw new ConflictWorkflowError('CONFLICT_PATH_NOT_CONFLICTED', 'path is not a conflicted file in this session');
    if (session.status !== 'conflicted') return structuredClone(current);
    const inspected = this.inspectConflictFile(session.checkout, p, current);
    return inspected;
  }
  private setFile(session: ConflictSession, file: ConflictFileInspection): void {
    session.files = { ...session.files, [file.path]: file }; session.updatedAt = new Date().toISOString();
  }
  private resolveWithContent(session: ConflictSession, path: string, content: string, choice: ConflictResolution['choice'], by: string, agentId?: string): ConflictSession {
    if (session.status === 'committed') throw new ConflictWorkflowError('CONFLICT_SESSION_STATE', 'session is already committed');
    if (session.status !== 'conflicted') throw new ConflictWorkflowError('CONFLICT_SESSION_STATE', 'session has no unresolved conflicts');
    const file = session.files[path]; if (file === undefined) throw new ConflictWorkflowError('CONFLICT_PATH_NOT_CONFLICTED', 'path is not conflicted');
    if (Buffer.byteLength(content, 'utf8') > MAX_CONFLICT_TEXT_BYTES) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'resolution content exceeds 256 KiB');
    if (content.includes('\u0000')) throw new ConflictWorkflowError('CONFLICT_BINARY_CONTENT', 'resolution content contains NUL bytes');
    const rootWithSep = session.checkout + sep; const target = resolve(session.checkout, path);
    if (!target.startsWith(rootWithSep) || isAbsolute(path)) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'conflict path escapes isolated worktree');
    mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, content, 'utf8');
    this.requireGit(['add', '--', path], session.checkout, 'stage conflict resolution');
    const at = new Date().toISOString();
    const updated: ConflictFileInspection = { ...file, resolution: { choice, by, at, contentSha256: hash256(content), ...(agentId === undefined ? {} : { agentId }) }, ...(file.request === undefined ? {} : { request: { ...file.request, status: 'applied' as const, appliedBy: by, appliedAt: at } }) };
    this.setFile(session, updated);
    this.requireGit(['add', '--', path], session.checkout, 'stage conflict resolution');
    if (Object.values(session.files).every(f => f.resolution !== undefined)) session.status = 'resolved';
    return this.clone(session);
  }
  chooseConflictResolution(sessionId: string, input: { path: string; choice: 'ours' | 'theirs' | 'base' | 'manual'; content?: string; by: string }): ConflictSession {
    const session = this.requireAnySession(sessionId);
    if (typeof input !== 'object' || input === null) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'input is required');
    const path = text(input.path, 'path', 1024); const by = text(input.by, 'by', 128);
    const file = session.files[path]; if (file === undefined) throw new ConflictWorkflowError('CONFLICT_PATH_NOT_CONFLICTED', 'path is not conflicted');
    if (!['ours', 'theirs', 'base', 'manual'].includes(input.choice)) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'choice must be ours, theirs, base, or manual');
    if (input.choice === 'manual') {
      if (typeof input.content !== 'string') throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'manual resolution requires content');
      return this.resolveWithContent(session, path, input.content, 'manual', by);
    }
    const side = file[input.choice];
    if (!side.exists) throw new ConflictWorkflowError('CONFLICT_SIDE_UNAVAILABLE', input.choice + ' side does not exist (deleted or renamed); choose manual or another existing side');
    if (side.binary || side.truncated || side.text === undefined) throw new ConflictWorkflowError('CONFLICT_BINARY_CONTENT', input.choice + ' side is binary or truncated and cannot be selected as text');
    return this.resolveWithContent(session, path, side.text, input.choice, by);
  }
  requestAgentResolution(sessionId: string, input: { path: string; requestedBy: string; agentId?: string; instruction?: string }): ConflictSession {
    const session = this.requireAnySession(sessionId); if (session.status !== 'conflicted') throw new ConflictWorkflowError('CONFLICT_SESSION_STATE', 'session has no unresolved conflicts');
    const path = text(input.path, 'path', 1024); const requestedBy = text(input.requestedBy, 'requestedBy', 128); const agentId = optText(input.agentId, 'agentId', 128); const instruction = optText(input.instruction, 'instruction', 4000);
    if (session.files[path] === undefined) throw new ConflictWorkflowError('CONFLICT_PATH_NOT_CONFLICTED', 'path is not conflicted');
    const request: AgentResolutionRequest = { status: 'pending', requestedBy, requestedAt: new Date().toISOString(), ...(agentId === undefined ? {} : { agentId }), ...(instruction === undefined ? {} : { instruction }) };
    const { resolution: _reopened, ...reopenedFile } = session.files[path]!; this.setFile(session, { ...reopenedFile, request }); session.status = 'conflicted'; return this.clone(session);
  }
  applyAgentResolution(sessionId: string, input: { path: string; agentId: string; content: string; by: string }): ConflictSession {
    const session = this.requireAnySession(sessionId); const path = text(input.path, 'path', 1024); const agentId = text(input.agentId, 'agentId', 128); const by = text(input.by, 'by', 128);
    const file = session.files[path]; if (file === undefined) throw new ConflictWorkflowError('CONFLICT_PATH_NOT_CONFLICTED', 'path is not conflicted');
    if (file.request === undefined || file.request.status !== 'pending') throw new ConflictWorkflowError('CONFLICT_RESOLUTION_PENDING', 'no pending agent resolution request for this path');
    if (file.request.agentId !== undefined && file.request.agentId !== agentId) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'resolution agent does not match the requested agent');
    if (typeof input.content !== 'string') throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'content is required');
    return this.resolveWithContent(session, path, input.content, 'manual', by, agentId);
  }
  commitResolution(sessionId: string, input: CommitResolutionInput): ConflictSession {
    const session = this.requireSession(sessionId); if (typeof input !== 'object' || input === null) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'input is required');
    if (session.status === 'committed') throw new ConflictWorkflowError('CONFLICT_SESSION_STATE', 'session is already committed');
    if (session.status !== 'resolved') throw new ConflictWorkflowError('CONFLICT_SESSION_STATE', 'all conflicts must be resolved before commit');
    if (Object.values(session.files).some(f => f.request?.status === 'pending')) throw new ConflictWorkflowError('CONFLICT_RESOLUTION_PENDING', 'an agent resolution request is still pending');
    const by = text(input.by, 'by', 128); const message = input.message === undefined ? 'AgentTeams isolated conflict resolution' : text(input.message, 'message', 2000); const now = timeValue(input.now);
    this.requireGit(['-c', 'user.name=AgentTeams Conflict Resolution', '-c', 'user.email=agent-teams@local', 'commit', '--no-verify', '-m', message], session.checkout, 'commit isolated resolution');
    const commit = this.requireGit(['rev-parse', 'HEAD'], session.checkout, 'read resolution commit').trim();
    const updated: ConflictSession = { ...session, status: 'committed', commit, committedBy: by, commitMessage: message, updatedAt: new Date(now).toISOString() };
    this.sessions.set(sessionId, updated); return this.clone(updated);
  }
  discardConflictSession(sessionId: string): { readonly sessionId: string; readonly removed: boolean; readonly primaryHeadUnchanged: boolean } {
    const session = this.requireSession(sessionId);
    const current = this.requireGit(['rev-parse', 'HEAD'], this.repositoryRoot, 'read primary HEAD').trim();
    if (session.checkout !== '') { this.git(['worktree', 'remove', '--force', session.checkout], this.repositoryRoot); if (existsSync(session.checkout)) throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', 'temporary worktree could not be removed'); }
    rmSync(dirname(session.checkout === '' ? join(this.stateRoot, 'remote-git', 'conflicts', sessionId, 'x') : session.checkout), { recursive: true, force: true });
    this.sessions.delete(sessionId);
    return { sessionId, removed: true, primaryHeadUnchanged: current === session.primaryHeadAtStart };
  }

  getRebase(rebaseId: string): IsolatedRebaseResult { return this.rebaseResult(this.requireRebase(rebaseId)); }
  listRebases(): readonly IsolatedRebaseResult[] { return [...this.rebases.values()].map(r => this.rebaseResult(r)); }

  /** Replay the reviewed theirs commits onto ours (the reviewed upstream) in a detached worktree only. The primary checkout, refs and remote are never written. */
  async startIsolatedRebase(sessionId: string, input: { by: string; now?: number }): Promise<IsolatedRebaseResult> {
    const base = this.requireSession(sessionId);
    if (typeof input !== 'object' || input === null) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'input is required');
    const requestedBy = text(input.by, 'by', 128); const now = timeValue(input.now);
    const primaryHeadAtStart = this.requireGit(['rev-parse', 'HEAD'], this.repositoryRoot, 'read primary HEAD').trim();
    const rebaseId = 'rb-' + randomUUID(); const dir = join(this.stateRoot, 'remote-git', 'rebases', rebaseId); const checkout = join(dir, 'worktree');
    mkdirSync(dir, { recursive: true });
    let record: IsolatedRebaseRecord | undefined;
    try {
      this.requireGit(['worktree', 'add', '--detach', checkout, base.theirs], this.repositoryRoot, 'create isolated rebase worktree');
      const rebased = this.git(['-c', 'user.name=AgentTeams Isolated Rebase', '-c', 'user.email=agent-teams@local', '-c', 'core.editor=true', 'rebase', base.ours], checkout);
      const at = new Date(now).toISOString(); const conflicts = this.unmergedPaths(checkout);
      if (rebased.status === 0 && conflicts.length === 0) {
        const commit = this.resolveCommit(this.requireGit(['rev-parse', 'HEAD'], checkout, 'read isolated rebase result').trim());
        this.finishRebaseCheckout(this.repositoryRoot, checkout);
        record = { rebaseId, sessionId: rebaseId, version: 1, repositoryRoot: this.repositoryRoot, checkout: '', ours: base.ours, theirs: base.theirs, mergeBase: base.mergeBase, primaryHeadAtStart, status: 'committed', conflicts: [], files: {}, createdAt: at, updatedAt: at, commit, committedBy: requestedBy, requestedBy, originalHead: base.theirs, upstreamCommit: base.ours };
        return this.rebaseResult(record);
      }
      if (conflicts.length === 0) throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', 'isolated rebase failed without listing conflicts: ' + rebased.stderr.trim());
      const files: Record<string, ConflictFileInspection> = {}; for (const p of conflicts) files[p] = this.inspectConflictFile(checkout, p);
      record = { rebaseId, sessionId: rebaseId, version: 1, repositoryRoot: this.repositoryRoot, checkout, ours: base.ours, theirs: base.theirs, mergeBase: base.mergeBase, primaryHeadAtStart, status: 'conflicted', conflicts, files, createdAt: at, updatedAt: at, requestedBy, originalHead: base.theirs, upstreamCommit: base.ours };
      this.rebases.set(rebaseId, record); return this.rebaseResult(record);
    } catch (error) {
      if (record === undefined || record.status === 'conflicted') { this.git(['rebase', '--abort'], checkout); this.git(['worktree', 'remove', '--force', checkout], this.repositoryRoot); rmSync(dir, { recursive: true, force: true }); }
      if (error instanceof ConflictWorkflowError) throw error; throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', 'isolated rebase could not run: ' + (error instanceof Error ? error.message : String(error)));
    }
  }

  /** Continue an isolated rebase after every current conflict was resolved through the same owner/agent resolution APIs. May stop on the next conflict. */
  continueIsolatedRebase(rebaseId: string, input: ContinueRebaseInput): IsolatedRebaseResult {
    const record = this.requireRebase(rebaseId);
    if (typeof input !== 'object' || input === null) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'input is required');
    const by = text(input.by, 'by', 128); const now = timeValue(input.now);
    if (record.status !== 'resolved') throw new ConflictWorkflowError('CONFLICT_SESSION_STATE', 'all current rebase conflicts must be resolved before continuing');
    if (Object.values(record.files).some(f => f.request?.status === 'pending')) throw new ConflictWorkflowError('CONFLICT_RESOLUTION_PENDING', 'an agent resolution request is still pending');
    const continued = this.git(['-c', 'user.name=AgentTeams Isolated Rebase', '-c', 'user.email=agent-teams@local', '-c', 'core.editor=true', 'rebase', '--continue'], record.checkout);
    const at = new Date(now).toISOString();
    if (continued.status === 0) {
      const commit = this.resolveCommit(this.requireGit(['rev-parse', 'HEAD'], record.checkout, 'read continued rebase commit').trim());
      const clean = this.git(['status', '--porcelain'], record.checkout);
      if (clean.status !== 0 || clean.stdout.toString('utf8').trim().length !== 0) throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', 'isolated worktree is not clean after rebase');
      const completed: IsolatedRebaseRecord = { ...record, checkout: '', status: 'committed', conflicts: [], files: {}, commit, committedBy: by, continuedBy: by, updatedAt: at };
      this.finishRebaseCheckout(this.repositoryRoot, record.checkout); this.rebases.delete(record.rebaseId);
      return this.rebaseResult(completed);
    }
    const conflicts = this.unmergedPaths(record.checkout);
    if (conflicts.length === 0) { this.git(['rebase', '--abort'], record.checkout); this.finishRebaseCheckout(this.repositoryRoot, record.checkout); this.rebases.delete(record.rebaseId); throw new ConflictWorkflowError('CONFLICT_GIT_FAILED', 'isolated rebase could not continue: ' + continued.stderr.trim()); }
    const files: Record<string, ConflictFileInspection> = {}; for (const p of conflicts) files[p] = this.inspectConflictFile(record.checkout, p);
    const next: IsolatedRebaseRecord = { ...record, status: 'conflicted', conflicts, files, continuedBy: by, updatedAt: at }; this.rebases.set(record.rebaseId, next); return this.rebaseResult(next);
  }

  /** Abort an isolated rebase and remove only its detached worktree. Primary checkout and branch refs stay untouched. */
  discardIsolatedRebase(rebaseId: string): { readonly rebaseId: string; readonly removed: boolean; readonly primaryHeadUnchanged: boolean } {
    const record = this.requireRebase(rebaseId); const checkout = record.checkout;
    this.git(['rebase', '--abort'], checkout);
    this.finishRebaseCheckout(this.repositoryRoot, checkout); this.rebases.delete(record.rebaseId);
    return { rebaseId: record.rebaseId, removed: !existsSync(checkout), primaryHeadUnchanged: this.requireGit(['rev-parse', 'HEAD'], this.repositoryRoot, 'verify primary HEAD').trim() === record.primaryHeadAtStart };
  }

  private async withJournal<T>(fn: (journal: SideEffectJournal) => Promise<T>): Promise<T> {
    const dir = this.journalDir ?? join(this.stateRoot, 'remote-git-journal'); const root = this.journalRoot ?? this.repositoryRoot;
    try { const journal = await SideEffectJournal.open({ dir, root }); try { return await fn(journal); } finally { await journal.close().catch(() => undefined); } }
    catch (error) { if (error instanceof ConflictWorkflowError) throw error; throw new ConflictWorkflowError('CONFLICT_JOURNAL_UNAVAILABLE', 'side-effect journal unavailable: ' + (error instanceof Error ? error.message : String(error))); }
  }
  /** Read-only listing of journaled file effects eligible for selective inspection. */
  async listJournaledEffects(): Promise<readonly { id: string; target: string; operation: string; status: string }[]> {
    return this.withJournal(async j => j.listReceipts().map(r => ({ id: r.id, target: r.target, operation: r.operation, status: r.status })));
  }
  /** Restore only explicitly named journal receipts. Stops at the first refusal; earlier named restores remain journaled. */
  async restoreSelectiveEffects(receiptIds: readonly string[], options: { force?: boolean } = {}): Promise<{ restored: SelectiveRestoreResult[]; stoppedAt?: string; error?: string }> {
    if (!Array.isArray(receiptIds) || receiptIds.length === 0 || receiptIds.length > 500) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'receiptIds must name 1..500 receipts');
    for (const id of receiptIds) text(id, 'receiptId', 128);
    if (typeof options !== 'object' || options === null) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'options must be an object');
    return this.withJournal(async j => {
      const results: SelectiveRestoreResult[] = [];
      for (const id of receiptIds) {
        if (j.getReceipt(id) === undefined) return { restored: results, stoppedAt: id, error: 'receipt not found: ' + id };
        try { const r = await j.restoreSideEffect(id, options.force === true ? { force: true } : {}); results.push({ receiptId: id, target: r.receipt.target, operation: r.receipt.operation, outcome: r.outcome, changed: r.changed, receiptStatus: r.receipt.status }); }
        catch (error) { return { restored: results, stoppedAt: id, error: error instanceof Error ? error.message : String(error) }; }
      }
      return { restored: results };
    });
  }
  /** Journal and apply one explicit edit to an isolated checkout only; never the primary checkout. */
  async editIsolatedFile(sessionId: string, input: { path: string; content: string; intent: string; by: string }): Promise<{ receiptId: string; path: string; sha256: string }> {
    const session = this.requireSession(sessionId); if (session.checkout === '') throw new ConflictWorkflowError('CONFLICT_SESSION_STATE', 'session has no isolated checkout');
    const path = text(input.path, 'path', 1024); const by = text(input.by, 'by', 128); if (typeof input.content !== 'string' || Buffer.byteLength(input.content, 'utf8') > MAX_CONFLICT_TEXT_BYTES) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'content must be a string of at most 256 KiB');
    const target = resolve(session.checkout, path); if (!target.startsWith(session.checkout + sep) || isAbsolute(path)) throw new ConflictWorkflowError('CONFLICT_INVALID_REQUEST', 'path escapes isolated checkout');
    const id = 'rg-' + randomUUID();
    return this.withJournal(async j => {
      const exists = existsSync(target); const receipt = await j.prepareFileEffect({ id, operation: exists ? 'modify' : 'create', target: relative(j.root, target), intent: input.intent, note: 'isolated edit by ' + by });
      mkdirSync(dirname(target), { recursive: true }); const temp = target + '.agent-teams-tmp-' + randomUUID(); writeFileSync(temp, input.content, 'utf8'); renameSync(temp, target);
      await j.commitSideEffect(receipt.id); return { receiptId: receipt.id, path, sha256: hash256(input.content) };
    });
  }
}
