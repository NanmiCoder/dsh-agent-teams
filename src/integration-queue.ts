/**
 * AgentTeams v0.4.0 ordered Git integration queue (pure Node module).
 *
 * Builds on GitWorktreeEngine: agents checkpoint in isolated worktrees, then
 * submit their clean, committed branch to this durable FIFO queue. Proof runs
 * a real rebase on a temporary branch/worktree and executes configured checks;
 * the primary checkout is never touched by proof. A human/coordinator explicit
 * approval is bound to the exact base/head/revision/target/proof. Integration
 * is the only method that fast-forwards the checked-out target branch, and it
 * refuses stale approvals or a dirty/diverged primary. PR drafts are local data
 * only: this module never invokes a network client or creates a remote PR.
 */

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import {
  GitWorktreeEngine, acquireRepositoryLock, replaceFileWithRetry,
  DEFAULT_WORKTREE_AUTHOR, DEFAULT_WORKTREE_TIMEOUT_MS, DEFAULT_WORKTREE_MAX_OUTPUT_BYTES,
  type GitWorktreeEngineConfig, type RecordReplacePolicy, type RepositoryLockOptions,
  type WorktreeAuthor, type WorktreeRecord,
} from './worktree-isolation.ts'

export const INTEGRATION_QUEUE_VERSION = 1 as const
export const DEFAULT_INTEGRATION_CHECK_OUTPUT_CHARS = 4000
export type IntegrationQueueItemStatus = 'queued' | 'proof_ready' | 'conflicted' | 'checks_failed' | 'nothing_to_integrate' | 'approved' | 'stale' | 'integration_failed' | 'integrated' | 'withdrawn'
export type IntegrationProofStatus = 'clean' | 'conflict' | 'checks_failed'
export type IntegrationCheckStatus = 'passed' | 'failed'

export class IntegrationQueueError extends Error {
  readonly code: string
  readonly itemId?: string
  readonly details?: Readonly<Record<string, unknown>>
  constructor(code: string, message: string, fields: { itemId?: string; details?: Readonly<Record<string, unknown>>; cause?: unknown } = {}) {
    super(message, fields.cause === undefined ? undefined : { cause: fields.cause })
    this.name = 'IntegrationQueueError'
    this.code = code
    if (fields.itemId !== undefined) this.itemId = fields.itemId
    if (fields.details !== undefined) this.details = fields.details
  }
}

export interface IntegrationCheckDefinition {
  /** Display name, single line. */
  readonly name: string
  /** Executable, run without a shell in the proof worktree. */
  readonly command: string
  readonly args?: readonly string[]
  readonly timeoutMs?: number
}

export interface IntegrationCheckResult {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly status: IntegrationCheckStatus
  readonly exitCode: number | null
  readonly durationMs: number
  /** Bounded tail of check stdout/stderr. Never included in PR draft markdown. */
  readonly output: string
  readonly outputTruncated: boolean
}

export interface ChangedFileEntry { readonly status: string; readonly path: string }

export interface IntegrationProof {
  readonly status: IntegrationProofStatus
  readonly targetBranch: string
  readonly targetCommit: string
  readonly reviewedHead: string
  readonly baseCommit: string
  readonly revision: number
  readonly diffDigest: string
  readonly candidateCommit?: string
  readonly candidateTree?: string
  readonly candidateParent?: string
  readonly strategy?: 'rebased' | 'up_to_date'
  readonly conflicts: readonly string[]
  readonly checks: readonly IntegrationCheckResult[]
  readonly preparedAt: string
  readonly durationMs: number
}

export interface IntegrationApproval {
  readonly approvalId: string
  readonly itemId: string
  readonly approver: string
  readonly approvedAt: string
  readonly expiresAt?: string
  readonly note?: string
  readonly revision: number
  readonly baseCommit: string
  readonly headCommit: string
  readonly targetBranch: string
  readonly targetCommit: string
  readonly diffDigest: string
  readonly candidateCommit: string
  readonly candidateTree: string
  readonly consumedAt?: string
}

export interface IntegrationRecord {
  readonly approvalId: string
  readonly integratedAt: string
  readonly targetBranch: string
  readonly targetRef: string
  readonly previousTargetCommit: string
  readonly newTargetCommit: string
  readonly reviewedHead: string
  readonly candidateTree: string
  readonly strategy: 'fast_forward_rebased' | 'fast_forward_up_to_date'
}

export interface IntegrationQueueItem {
  readonly version: 1
  readonly id: string
  readonly sequence: number
  /** Logical owner: the engine worktree's memberId. */
  readonly agentId: string
  readonly worktreeId: string
  readonly worktreeBranch: string
  readonly taskId?: string
  readonly title: string
  readonly baseCommit: string
  readonly headCommit: string
  /** Incremented on every refresh; approvals bind this exact integer. */
  readonly revision: number
  readonly diffDigest: string
  readonly changedFiles: readonly ChangedFileEntry[]
  readonly status: IntegrationQueueItemStatus
  readonly proof?: IntegrationProof
  readonly approval?: IntegrationApproval
  readonly integration?: IntegrationRecord
  readonly createdAt: string
  readonly updatedAt: string
  readonly integratedAt?: string
  readonly withdrawnAt?: string
  readonly lastError?: string
}

export interface PrimaryUpdateContext {
  readonly itemId: string
  readonly targetBranch: string
  readonly targetRef: string
  readonly previousHead: string
  readonly candidateCommit: string
}

/** Trusted lifecycle seams for failure/rollback tests and embedders. They are never approvals. */
export interface IntegrationFaultHooks {
  readonly beforePrimaryUpdate?: (context: PrimaryUpdateContext) => void | Promise<void>
  readonly afterPrimaryUpdate?: (context: PrimaryUpdateContext) => void | Promise<void>
}

export interface IntegrationQueueOptions extends GitWorktreeEngineConfig {
  /** Existing local branch that integration fast-forwards. Default: 'main'. */
  readonly targetBranch?: string
  /** Commands executed sequentially inside the proof worktree before approval is possible. */
  readonly checks?: readonly IntegrationCheckDefinition[]
  /** Lock policy for queue metadata; separate from <stateDir>/repository.lock. */
  readonly queueLock?: RepositoryLockOptions
  readonly maxCheckOutputChars?: number
  readonly faultHooks?: IntegrationFaultHooks
}

export interface EnqueueIntegrationRequest { readonly worktreeId: string; readonly title: string; readonly taskId?: string }
export interface ApproveIntegrationRequest {
  readonly approver: string
  readonly expectedRevision?: number
  readonly expectedHead?: string
  readonly expectedBase?: string
  readonly expectedTargetCommit?: string
  readonly ttlMs?: number
  readonly note?: string
}
export interface IntegrateApprovedRequest { readonly approvalId: string }
export interface AgentDiff {
  readonly itemId: string; readonly agentId: string; readonly baseCommit: string; readonly headCommit: string;
  readonly revision: number; readonly diff: string; readonly digest: string; readonly files: readonly ChangedFileEntry[];
}
export interface PullRequestDraft {
  readonly title: string; readonly body: string; readonly baseBranch: string; readonly headBranch: string;
  readonly itemId: string; readonly agentId: string; readonly revision: number; readonly baseCommit: string; readonly headCommit: string;
  readonly diffDigest: string; readonly taskIds: readonly string[]; readonly taskLinks: readonly { readonly taskId: string; readonly url: string }[];
  readonly testSummary: { readonly status: 'passed' | 'failed' | 'not_run'; readonly checks: readonly { readonly name: string; readonly status: IntegrationCheckStatus; readonly exitCode: number | null; readonly durationMs: number }[] };
  readonly files: readonly ChangedFileEntry[]; readonly generatedAt: string; readonly networkCreated: false;
}
export interface ProcessQueueEntry { readonly itemId: string; readonly action: 'proof' | 'integrate' | 'blocked'; readonly status: IntegrationQueueItemStatus; readonly code?: string }
export interface ProcessQueueReport { readonly status: 'complete' | 'blocked'; readonly entries: readonly ProcessQueueEntry[]; readonly pendingItemId?: string; readonly pendingStatus?: IntegrationQueueItemStatus; readonly reason?: string }

type MutableQueueItem = { -readonly [K in keyof IntegrationQueueItem]: IntegrationQueueItem[K] }
interface QueueState { version: 1; nextSequence: number; items: MutableQueueItem[] }
interface NormalizedQueueOptions {
  targetBranch: string; checks: readonly IntegrationCheckDefinition[]; queueLock: RepositoryLockOptions; maxCheckOutputChars: number;
  faultHooks?: IntegrationFaultHooks; gitCommand: string; gitPrefixArgs: readonly string[]; timeoutMs: number; maxOutputBytes: number; author: WorktreeAuthor;
  now: () => number; recordReplace?: RecordReplacePolicy;
}
interface GitExecResult { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; spawnError?: string }

const GIT_SAFETY_ARGS: readonly string[] = Object.freeze(['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'commit.gpgsign=false'])
const COMMIT_OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const QUEUE_ITEM_ID = /^iq-[0-9]{4,}-[0-9a-f]{8}$/
const APPROVAL_ID = /^apr-[0-9a-f]{24}$/

function fail(code: string, message: string, itemId?: string, details?: Readonly<Record<string, unknown>>, cause?: unknown): never {
  throw new IntegrationQueueError(code, message, { ...(itemId !== undefined ? { itemId } : {}), ...(details !== undefined ? { details } : {}), ...(cause !== undefined ? { cause } : {}) })
}
function isObject(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function singleLine(value: unknown, field: string, max: number, code = 'INVALID_REQUEST'): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) fail(code, field + ' must be a non-empty single-line string of at most ' + max + ' characters')
  return value
}
function boundedText(value: unknown, field: string, max: number, allowNewlines = false): string {
  if (typeof value !== 'string' || value.length > max || value.includes('\u0000') || (!allowNewlines && /[\u0000-\u001f\u007f]/.test(value))) fail('INVALID_REQUEST', field + ' must be a string of at most ' + max + ' characters' + (allowNewlines ? ' without NUL' : ' without control characters'))
  return value
}
function validateBranchName(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) || value.includes('..') || value.includes('//') || value.includes('@{') || value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock') || value.split('/').some((part) => part.length === 0 || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))) fail('INVALID_CONFIG', 'targetBranch must be a simple local branch name')
  return value
}
function validateCommit(value: unknown, field: string): string { if (typeof value !== 'string' || !COMMIT_OID.test(value)) fail('INVALID_REQUEST', field + ' must be a full lowercase commit object id'); return value }
function iso(ms: number): string { if (!Number.isFinite(ms)) fail('INVALID_CLOCK', 'Clock did not return a finite millisecond timestamp'); return new Date(ms).toISOString() }
function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error) }
function tail(value: string, max: number): { text: string; truncated: boolean } { if (value.length <= max) return { text: value, truncated: false }; return { text: '…' + value.slice(value.length - max + 1), truncated: true } }
function inlineCode(value: string): string { return '`' + value.replace(/`/g, "'").replace(/[\r\n]+/g, ' ') + '`' }
function sha256(value: string): string { return createHash('sha256').update(value, 'utf8').digest('hex') }
function sanitizeError(value: string, max = 1000): string { return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, max) }
function clone<T>(value: T): T { return structuredClone(value) }
function gitEnv(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_PREFIX', 'GIT_OPTIONAL_LOCKS']) delete env[key]
  for (const key of Object.keys(env)) if (/^GIT_CONFIG_(KEY|VALUE)_[0-9]+$/.test(key)) delete env[key]
  env.GIT_TERMINAL_PROMPT = '0'; env.GIT_NO_LAZY_FETCH = '1'; env.GIT_PAGER = 'cat'; env.PAGER = 'cat'
  if (extra !== undefined) for (const [key, value] of Object.entries(extra)) env[key] = value
  return env
}

export class IntegrationQueue {
  /** The underlying worktree engine; use it to provision/checkpoint the isolated checkouts. */
  readonly engine: GitWorktreeEngine
  private readonly options: NormalizedQueueOptions
  private readonly targetRef: string

  constructor(options: IntegrationQueueOptions) {
    if (!isObject(options)) fail('INVALID_CONFIG', 'IntegrationQueue options must be an object')
    const targetBranch = validateBranchName(options.targetBranch ?? 'main')
    if (options.checks !== undefined && !Array.isArray(options.checks)) fail('INVALID_CONFIG', 'checks must be an array')
    const checks: IntegrationCheckDefinition[] = []
    for (const [index, raw] of (options.checks ?? []).entries()) {
      if (!isObject(raw)) fail('INVALID_CONFIG', 'checks[' + index + '] must be an object')
      const name = singleLine(raw.name, 'checks[' + index + '].name', 120, 'INVALID_CONFIG')
      if (typeof raw.command !== 'string' || raw.command.trim().length === 0 || raw.command.length > 1024 || raw.command.includes('\u0000')) fail('INVALID_CONFIG', 'checks[' + index + '].command must be a non-empty executable name without NUL')
      if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.length > 128 || raw.args.some((arg: unknown) => typeof arg !== 'string' || arg.includes('\u0000') || arg.length > 8192))) fail('INVALID_CONFIG', 'checks[' + index + '].args must be a bounded array of strings without NUL')
      if (raw.timeoutMs !== undefined && (typeof raw.timeoutMs !== 'number' || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0 || raw.timeoutMs > 3_600_000)) fail('INVALID_CONFIG', 'checks[' + index + '].timeoutMs must be a positive finite number of at most one hour')
      checks.push(Object.freeze({ name, command: raw.command, args: Object.freeze([...(raw.args as readonly string[] | undefined ?? [])]), ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs as number } : {}) }))
    }
    const maxCheckOutputChars = options.maxCheckOutputChars ?? DEFAULT_INTEGRATION_CHECK_OUTPUT_CHARS
    if (!Number.isSafeInteger(maxCheckOutputChars) || maxCheckOutputChars < 64 || maxCheckOutputChars > 100_000) fail('INVALID_CONFIG', 'maxCheckOutputChars must be an integer from 64 through 100000')
    if (options.queueLock !== undefined && !isObject(options.queueLock)) fail('INVALID_CONFIG', 'queueLock must be an object')
    if (options.faultHooks !== undefined && !isObject(options.faultHooks)) fail('INVALID_CONFIG', 'faultHooks must be an object')
    const hooks = options.faultHooks === undefined ? undefined : Object.freeze({ ...options.faultHooks })
    for (const key of ['beforePrimaryUpdate', 'afterPrimaryUpdate'] as const) if (hooks?.[key] !== undefined && typeof hooks[key] !== 'function') fail('INVALID_CONFIG', 'faultHooks.' + key + ' must be a function')
    const { targetBranch: _t, checks: _c, queueLock: _q, maxCheckOutputChars: _m, faultHooks: _f, ...engineConfig } = options
    this.engine = new GitWorktreeEngine(engineConfig)
    const author = engineConfig.author ?? DEFAULT_WORKTREE_AUTHOR
    this.options = Object.freeze({
      targetBranch, checks: Object.freeze(checks), queueLock: Object.freeze({ ...(options.queueLock ?? {}) }), maxCheckOutputChars,
      ...(hooks !== undefined ? { faultHooks: hooks } : {}),
      gitCommand: engineConfig.gitCommand ?? 'git', gitPrefixArgs: Object.freeze([...(engineConfig.gitPrefixArgs ?? [])]),
      timeoutMs: engineConfig.timeoutMs ?? DEFAULT_WORKTREE_TIMEOUT_MS, maxOutputBytes: engineConfig.maxOutputBytes ?? DEFAULT_WORKTREE_MAX_OUTPUT_BYTES,
      author, now: engineConfig.now ?? (() => Date.now()), ...(engineConfig.recordReplace !== undefined ? { recordReplace: engineConfig.recordReplace } : {}),
    })
    this.targetRef = 'refs/heads/' + targetBranch
  }

  /** Initialize the underlying engine and return the repository-relative paths. */
  async initialize(): Promise<void> { await this.engine.initialize() }

  private async runGitRaw(cwd: string, args: readonly string[], options: { env?: Readonly<Record<string, string>>; timeoutMs?: number } = {}): Promise<GitExecResult> {
    const fullArgs = [...this.options.gitPrefixArgs, ...GIT_SAFETY_ARGS, ...args]
    return await new Promise<GitExecResult>((resolve) => {
      try {
        execFile(this.options.gitCommand, fullArgs, { cwd, env: gitEnv(options.env), timeout: options.timeoutMs ?? this.options.timeoutMs, maxBuffer: this.options.maxOutputBytes, windowsHide: true, encoding: 'utf8', killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
          const out = typeof stdout === 'string' ? stdout : String(stdout ?? '')
          const err = typeof stderr === 'string' ? stderr : String(stderr ?? '')
          if (error === null || error === undefined) { resolve({ stdout: out, stderr: err, exitCode: 0, timedOut: false }); return }
          const e = error as NodeJS.ErrnoException & { killed?: boolean; status?: number | null }
          const numeric = typeof e.code === 'number' ? e.code : (typeof e.status === 'number' ? e.status : null)
          const timedOut = e.code === 'ETIMEDOUT' || (e.killed === true && numeric === null)
          resolve({ stdout: out, stderr: err, exitCode: numeric, timedOut, ...(numeric === null && !timedOut ? { spawnError: errorText(error) } : {}) })
        })
      } catch (error) { resolve({ stdout: '', stderr: '', exitCode: null, timedOut: false, spawnError: errorText(error) }) }
    })
  }

  private async gitOk(cwd: string, args: readonly string[], options: { env?: Readonly<Record<string, string>>; code?: string; itemId?: string } = {}): Promise<string> {
    const result = await this.runGitRaw(cwd, args, options.env !== undefined ? { env: options.env } : {})
    if (result.exitCode !== 0) fail(options.code ?? 'GIT_FAILED', 'Git command failed (' + args.slice(0, 2).join(' ') + '): ' + sanitizeError((result.stderr || result.spawnError || result.stdout).trim() || (result.timedOut ? 'timed out' : 'exit ' + String(result.exitCode))), options.itemId)
    return result.stdout
  }

  private committerEnv(): Record<string, string> { return { GIT_COMMITTER_NAME: this.options.author.name, GIT_COMMITTER_EMAIL: this.options.author.email, GIT_AUTHOR_NAME: this.options.author.name, GIT_AUTHOR_EMAIL: this.options.author.email } }
  private isoNow(): string { return iso(this.options.now()) }
  private async queueDir(): Promise<string> { return path.join((await this.engine.getPaths()).stateDir, 'integration-queue') }

  private async readState(dir: string): Promise<QueueState> {
    let raw: string
    try { raw = await fs.readFile(path.join(dir, 'queue.json'), 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: INTEGRATION_QUEUE_VERSION, nextSequence: 1, items: [] }
      throw error
    }
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch (error) { fail('CORRUPT_QUEUE_STATE', 'Integration queue metadata is not valid JSON', undefined, undefined, error) }
    if (!isObject(parsed) || parsed.version !== INTEGRATION_QUEUE_VERSION || !Array.isArray(parsed.items)) fail('CORRUPT_QUEUE_STATE', 'Integration queue metadata has an invalid shape')
    let maxSequence = 0
    for (const item of parsed.items) {
      if (!isObject(item) || item.version !== 1 || typeof item.id !== 'string' || !QUEUE_ITEM_ID.test(item.id) || typeof item.sequence !== 'number' || !Number.isSafeInteger(item.sequence) || item.sequence < 1 || typeof item.agentId !== 'string' || typeof item.worktreeId !== 'string' || typeof item.title !== 'string' || typeof item.baseCommit !== 'string' || !COMMIT_OID.test(item.baseCommit) || typeof item.headCommit !== 'string' || !COMMIT_OID.test(item.headCommit) || typeof item.revision !== 'number' || !Number.isSafeInteger(item.revision) || item.revision < 1 || typeof item.diffDigest !== 'string' || !/^[0-9a-f]{64}$/.test(item.diffDigest) || typeof item.status !== 'string' || !Array.isArray(item.changedFiles)) fail('CORRUPT_QUEUE_STATE', 'Integration queue item has an invalid shape')
      maxSequence = Math.max(maxSequence, item.sequence)
    }
    const nextSequence = parsed.nextSequence
    if (typeof nextSequence !== 'number' || !Number.isSafeInteger(nextSequence) || nextSequence <= maxSequence) fail('CORRUPT_QUEUE_STATE', 'Integration queue nextSequence is invalid')
    return parsed as unknown as QueueState
  }

  private async saveState(dir: string, state: QueueState): Promise<void> {
    await fs.mkdir(dir, { recursive: true })
    const target = path.join(dir, 'queue.json')
    const temp = path.join(dir, '.queue.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp')
    try {
      await fs.writeFile(temp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      await replaceFileWithRetry(temp, target, this.options.recordReplace)
    } catch (error) { try { await fs.unlink(temp) } catch { /* best effort */ } throw error }
  }

  /** Serialize queue metadata transactions using a real cross-process lock file. Lock order is always queue lock -> repository lock. */
  private async withQueueLocked<T>(operation: (state: QueueState) => Promise<T>): Promise<T> {
    await this.engine.initialize()
    const dir = await this.queueDir()
    const baseOwner = this.options.queueLock.owner ?? {}
    const handle = await acquireRepositoryLock(path.join(dir, 'queue.lock'), { ...this.options.queueLock, owner: { ...baseOwner, purpose: 'integration-queue' } })
    try {
      const state = await this.readState(dir)
      let result: T | undefined
      let failed = false
      let failure: unknown
      try { result = await operation(state) } catch (error) { failed = true; failure = error }
      try { await this.saveState(dir, state) } catch (error) { if (!failed) throw error }
      if (failed) throw failure
      return result as T
    } finally { await handle.release() }
  }

  private async loadStateReadOnly(): Promise<QueueState> { await this.engine.initialize(); return this.readState(await this.queueDir()) }
  private requireItem(state: QueueState, itemId: string): MutableQueueItem {
    if (typeof itemId !== 'string' || !QUEUE_ITEM_ID.test(itemId)) fail('INVALID_REQUEST', 'itemId must be a queue item id')
    const item = state.items.find((candidate) => candidate.id === itemId)
    if (item === undefined) fail('ITEM_NOT_FOUND', 'Unknown integration queue item: ' + itemId, itemId)
    return item
  }
  private assertMutable(item: IntegrationQueueItem): void { if (item.status === 'integrated' || item.status === 'withdrawn') fail('ITEM_FINAL', 'Integration queue item is ' + item.status + ' and cannot be changed', item.id) }

  /** A proof candidate must be a non-empty linear commit range whose base is the approved target commit. */
  private async candidateValid(cwd: string, candidate: string, targetCommit: string): Promise<{ valid: boolean; parent?: string }> {
    const line = (await this.gitOk(cwd, ['rev-list', '--parents', '-n', '1', candidate])).trim()
    const parts = line.split(' ')
    if (parts.length !== 2 || parts[0] !== candidate || !COMMIT_OID.test(parts[1] ?? '')) return { valid: false }
    const ancestor = await this.runGitRaw(cwd, ['merge-base', '--is-ancestor', targetCommit, candidate])
    if (ancestor.exitCode !== 0) return { valid: false }
    const countText = (await this.gitOk(cwd, ['rev-list', '--count', targetCommit + '..' + candidate])).trim()
    const count = Number(countText)
    if (!Number.isSafeInteger(count) || count < 1) return { valid: false }
    return { valid: true, parent: parts[1] as string }
  }

  private async revParse(cwd: string, revision: string): Promise<string> {
    const out = (await this.gitOk(cwd, ['rev-parse', '--verify', '--end-of-options', revision + '^{commit}'])).trim()
    if (!COMMIT_OID.test(out)) fail('UNEXPECTED_GIT_OUTPUT', 'Git did not return a full commit id for ' + revision)
    return out
  }
  private async dirtyLines(cwd: string): Promise<string[]> {
    const out = await this.gitOk(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    const entries = out.split('\u0000').filter((entry) => entry.length > 0)
    return entries.slice(0, 20).map((entry) => entry.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240))
  }
  private async currentBranch(cwd: string): Promise<string | null> {
    const result = await this.runGitRaw(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    if (result.exitCode === 0) return result.stdout.trim()
    if (result.exitCode === 1) return null
    fail('GIT_FAILED', 'Unable to inspect primary HEAD: ' + sanitizeError(result.stderr.trim()))
  }
  private async collectDiff(dir: string, baseCommit: string, headCommit: string): Promise<{ diff: string; digest: string; files: ChangedFileEntry[] }> {
    const diff = await this.gitOk(dir, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', baseCommit, headCommit])
    const raw = await this.gitOk(dir, ['diff', '--name-status', '--no-renames', '-z', baseCommit, headCommit])
    const tokens = raw.split('\u0000').filter((token) => token.length > 0)
    const files: ChangedFileEntry[] = []
    for (let index = 0; index + 1 < tokens.length; index += 2) files.push(Object.freeze({ status: (tokens[index] ?? '').slice(0, 16), path: tokens[index + 1] ?? '' }))
    return { diff, digest: sha256(diff), files }
  }

  /**
   * Submit a clean, committed, ready worktree to the FIFO. Does not prove or
   * approve anything. Uncommitted/untracked work in the agent worktree is
   * refused so the reviewed head and diff are exact and reproducible.
   */
  async enqueue(request: EnqueueIntegrationRequest): Promise<IntegrationQueueItem> {
    if (!isObject(request)) fail('INVALID_REQUEST', 'enqueue request must be an object')
    const worktreeId = singleLine(request.worktreeId, 'worktreeId', 128)
    const title = singleLine(request.title, 'title', 160)
    const requestedTask = request.taskId === undefined ? undefined : singleLine(request.taskId, 'taskId', 512)
    const paths = await this.engine.getPaths()
    const record = await this.engine.getWorktree(worktreeId)
    if (record.state !== 'ready') fail('WORKTREE_NOT_READY', 'Worktree ' + worktreeId + ' is not ready', undefined, { state: record.state })
    const status = await this.engine.getStatus(worktreeId)
    if (!status.clean) fail('WORKTREE_DIRTY', 'Agent worktree ' + worktreeId + ' must be clean and committed before submission; checkpoint first', undefined, { changedFiles: status.changedFiles.slice(0, 20) })
    if (status.headCommit === status.baseCommit || status.aheadOfBase < 1) fail('NOTHING_TO_INTEGRATE', 'Agent worktree ' + worktreeId + ' has no committed changes ahead of its captured base')
    const diff = await this.collectDiff(paths.repositoryRoot, status.baseCommit, status.headCommit)
    return await this.withQueueLocked(async (state) => {
      const existing = state.items.find((candidate) => candidate.worktreeId === worktreeId && candidate.status !== 'integrated' && candidate.status !== 'withdrawn')
      if (existing !== undefined) fail('ITEM_ALREADY_EXISTS', 'Worktree ' + worktreeId + ' already has active integration item ' + existing.id, existing.id)
      const sequence = state.nextSequence
      state.nextSequence += 1
      const now = this.isoNow()
      const item: MutableQueueItem = {
        version: 1, id: 'iq-' + String(sequence).padStart(4, '0') + '-' + randomBytes(4).toString('hex'), sequence,
        agentId: record.memberId, worktreeId, worktreeBranch: record.branch, ...(requestedTask ?? record.taskId ? { taskId: requestedTask ?? record.taskId } : {}),
        title, baseCommit: status.baseCommit, headCommit: status.headCommit, revision: 1, diffDigest: diff.digest,
        changedFiles: diff.files, status: 'queued', createdAt: now, updatedAt: now,
      }
      state.items.push(item)
      return clone(item)
    })
  }

  async getItem(itemId: string): Promise<IntegrationQueueItem> { const state = await this.loadStateReadOnly(); return clone(this.requireItem(state, itemId)) }
  async listItems(): Promise<IntegrationQueueItem[]> { const state = await this.loadStateReadOnly(); return state.items.slice().sort((a, b) => a.sequence - b.sequence).map((item) => clone(item)) }

  /** Fresh diff of exactly the recorded captured base -> reviewed head commits. */
  async getAgentDiff(itemId: string): Promise<AgentDiff> {
    const item = this.requireItem(await this.loadStateReadOnly(), itemId)
    const paths = await this.engine.getPaths()
    const diff = await this.collectDiff(paths.repositoryRoot, item.baseCommit, item.headCommit)
    if (diff.digest !== item.diffDigest) fail('DIFF_DIGEST_MISMATCH', 'Recorded diff digest does not match the immutable commit range', item.id)
    return { itemId: item.id, agentId: item.agentId, baseCommit: item.baseCommit, headCommit: item.headCommit, revision: item.revision, diff: diff.diff, digest: diff.digest, files: diff.files }
  }

  /** Re-capture the agent's branch tip after new commits; increments revision and invalidates any proof/approval. */
  async refresh(itemId: string): Promise<IntegrationQueueItem> {
    return await this.withQueueLocked(async (state) => {
      const item = this.requireItem(state, itemId)
      this.assertMutable(item)
      const paths = await this.engine.getPaths()
      const record = await this.engine.getWorktree(item.worktreeId)
      if (record.state !== 'ready') fail('WORKTREE_NOT_READY', 'Worktree is not ready', item.id)
      const status = await this.engine.getStatus(item.worktreeId)
      if (!status.clean) fail('WORKTREE_DIRTY', 'Agent worktree must be clean and checkpointed before refresh', item.id)
      if (status.headCommit === status.baseCommit || status.aheadOfBase < 1) fail('NOTHING_TO_INTEGRATE', 'Agent worktree has no committed changes ahead of its captured base', item.id)
      const diff = await this.collectDiff(paths.repositoryRoot, status.baseCommit, status.headCommit)
      item.baseCommit = status.baseCommit; item.headCommit = status.headCommit; item.revision += 1; item.diffDigest = diff.digest; item.changedFiles = diff.files;
      delete item.proof; delete item.approval; delete item.integration; delete item.integratedAt; delete item.lastError;
      item.status = 'queued'; item.updatedAt = this.isoNow()
      return clone(item)
    })
  }

  async withdraw(itemId: string): Promise<IntegrationQueueItem> {
    return await this.withQueueLocked(async (state) => {
      const item = this.requireItem(state, itemId); this.assertMutable(item)
      item.status = 'withdrawn'; item.withdrawnAt = this.isoNow(); item.updatedAt = item.withdrawnAt; delete item.approval; item.lastError = 'withdrawn by caller';
      return clone(item)
    })
  }

  private async runProofCheck(check: IntegrationCheckDefinition, cwd: string): Promise<IntegrationCheckResult> {
    const started = Date.now()
    const result = await new Promise<{ output: string; exitCode: number | null }>((resolve) => {
      try {
        execFile(check.command, [...(check.args ?? [])], { cwd, env: gitEnv(), timeout: Math.min(check.timeoutMs ?? this.options.timeoutMs, this.options.timeoutMs), maxBuffer: this.options.maxOutputBytes, windowsHide: true, encoding: 'utf8', killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
          const combined = (typeof stdout === 'string' ? stdout : '') + (typeof stderr === 'string' ? (stdout ? '\n' : '') + stderr : '')
          if (error === null || error === undefined) { resolve({ output: combined, exitCode: 0 }); return }
          const e = error as NodeJS.ErrnoException & { status?: number | null; killed?: boolean }
          const numeric = typeof e.code === 'number' ? e.code : (typeof e.status === 'number' ? e.status : null)
          const timedOut = e.code === 'ETIMEDOUT' || (e.killed === true && numeric === null && e.code !== 'ENOENT')
          resolve({ output: combined + (combined.length > 0 ? '\n' : '') + (timedOut ? '[check timed out]' : numeric === null ? '[check failed to start: ' + sanitizeError(errorText(error), 200) + ']' : ''), exitCode: numeric })
        })
      } catch (error) { resolve({ output: '[check failed to start: ' + sanitizeError(errorText(error), 200) + ']', exitCode: null }) }
    })
    const bounded = tail(result.output, this.options.maxCheckOutputChars)
    return { name: check.name, command: check.command, args: [...(check.args ?? [])], status: result.exitCode === 0 ? 'passed' : 'failed', exitCode: result.exitCode, durationMs: Date.now() - started, output: bounded.text, outputTruncated: bounded.truncated }
  }

  /**
   * Rebase the reviewed head onto the current target commit on a throwaway
   * branch/worktree, run configured checks there, and remove the proof
   * artifacts. The primary checkout, index and target ref are never modified.
   * Holding the repository lock keeps cooperating engines out while git
   * worktree administration is manipulated; no approval is ever implied.
   */
  async prepareProof(itemId: string): Promise<IntegrationQueueItem> {
    return await this.withQueueLocked(async (state) => {
      const item = this.requireItem(state, itemId); this.assertMutable(item)
      if (item.status === 'approved') fail('APPROVAL_PENDING', 'Item already has an approval; refresh it before preparing a different proof', item.id)
      const paths = await this.engine.getPaths()
      const queueDir = await this.queueDir()
      await this.engine.withRepositoryLock('integration.queue.proof', async () => {
        try {
          const record = await this.engine.getWorktree(item.worktreeId)
          if (record.state !== 'ready') fail('WORKTREE_NOT_READY', 'Worktree is not ready', item.id)
          const sourceHead = await this.revParse(paths.repositoryRoot, 'refs/heads/' + record.branch)
          const worktreeHead = await this.revParse(record.path, 'HEAD')
          if (sourceHead !== item.headCommit || worktreeHead !== item.headCommit) { item.status = 'stale'; item.lastError = 'source branch moved after submission'; item.updatedAt = this.isoNow(); fail('SOURCE_MOVED', 'Agent branch has new commits since the submitted/reviewed head; refresh the item', item.id, { reviewedHead: item.headCommit, sourceHead, worktreeHead }) }
          if (record.baseCommit !== item.baseCommit) { item.status = 'stale'; item.lastError = 'captured base changed'; item.updatedAt = this.isoNow(); fail('SOURCE_MOVED', 'Worktree captured base no longer matches the item', item.id) }
          const dirty = await this.dirtyLines(record.path)
          if (dirty.length > 0) fail('WORKTREE_DIRTY', 'Agent worktree has uncommitted or untracked changes; checkpoint before proof', item.id, { dirty })
          const diff = await this.collectDiff(paths.repositoryRoot, item.baseCommit, item.headCommit)
          if (diff.digest !== item.diffDigest) { item.status = 'stale'; item.lastError = 'diff digest changed'; item.updatedAt = this.isoNow(); fail('DIFF_DIGEST_MISMATCH', 'Reviewed diff no longer matches recorded digest; refresh', item.id) }
          const targetCommit = await this.revParse(paths.repositoryRoot, this.targetRef)
          const aheadOut = (await this.gitOk(paths.repositoryRoot, ['rev-list', '--count', targetCommit + '..' + item.headCommit], { itemId: item.id })).trim()
          const ahead = Number(aheadOut)
          if (!Number.isSafeInteger(ahead) || ahead < 0) fail('UNEXPECTED_GIT_OUTPUT', 'Git returned an invalid ahead count', item.id)
          const started = Date.now()
          let proof: IntegrationProof
          if (ahead === 0) {
            proof = { status: 'clean', targetBranch: this.options.targetBranch, targetCommit, reviewedHead: item.headCommit, baseCommit: item.baseCommit, revision: item.revision, diffDigest: item.diffDigest, conflicts: [], checks: [], preparedAt: this.isoNow(), durationMs: Date.now() - started }
            item.proof = proof; delete item.approval; item.status = 'nothing_to_integrate'; item.lastError = 'no commits remain relative to current target'; item.updatedAt = this.isoNow()
            fail('NOTHING_TO_INTEGRATE', 'Reviewed head has no commits ahead of current target ' + targetCommit, item.id)
          }
          const proofRoot = path.join(queueDir, 'proofs')
          await fs.mkdir(proofRoot, { recursive: true })
          const proofPath = path.join(proofRoot, 'proof-' + randomBytes(8).toString('hex'))
          const proofBranch = 'agent-teams/integration-proof/' + randomBytes(8).toString('hex')
          let worktreeAdded = false
          let outcome: IntegrationProof | undefined
          let failureText: string | undefined
          try {
            const add = await this.runGitRaw(paths.repositoryRoot, ['worktree', 'add', '--quiet', '-b', proofBranch, proofPath, item.headCommit])
            if (add.exitCode !== 0) fail('PROOF_WORKTREE_FAILED', 'Unable to create temporary proof worktree: ' + sanitizeError((add.stderr || add.spawnError || '').trim()), item.id)
            worktreeAdded = true
            const rebase = await this.runGitRaw(proofPath, ['rebase', '--no-autostash', '--committer-date-is-author-date', targetCommit], { env: this.committerEnv() })
            if (rebase.exitCode !== 0) {
              const unmerged = await this.runGitRaw(proofPath, ['diff', '--name-only', '--diff-filter=U', '-z'])
              const conflicts = unmerged.stdout.split('\u0000').filter((entry) => entry.length > 0)
              if (conflicts.length > 0) {
                await this.runGitRaw(proofPath, ['rebase', '--abort'], { env: this.committerEnv() })
                outcome = { status: 'conflict', targetBranch: this.options.targetBranch, targetCommit, reviewedHead: item.headCommit, baseCommit: item.baseCommit, revision: item.revision, diffDigest: item.diffDigest, conflicts, checks: [], preparedAt: this.isoNow(), durationMs: Date.now() - started }
              } else failureText = 'Rebase proof failed without conflict markers: ' + sanitizeError((rebase.stderr || rebase.stdout || rebase.spawnError || 'exit ' + String(rebase.exitCode)).trim())
            } else {
              const candidateCommit = await this.revParse(proofPath, 'HEAD')
              const linear = await this.candidateValid(proofPath, candidateCommit, targetCommit)
              if (!linear.valid || linear.parent === undefined) fail('REBASE_NOT_LINEAR', 'Temporary rebase did not produce a non-empty linear commit range on the target', item.id)
              const candidateTree = (await this.gitOk(proofPath, ['rev-parse', '--verify', '--end-of-options', candidateCommit + '^{tree}'], { itemId: item.id })).trim()
              const checks: IntegrationCheckResult[] = []
              for (const check of this.options.checks) checks.push(await this.runProofCheck(check, proofPath))
              const allPassed = checks.every((check) => check.status === 'passed')
              outcome = { status: allPassed ? 'clean' : 'checks_failed', targetBranch: this.options.targetBranch, targetCommit, reviewedHead: item.headCommit, baseCommit: item.baseCommit, revision: item.revision, diffDigest: item.diffDigest, candidateCommit, candidateTree, candidateParent: linear.parent, strategy: candidateCommit === item.headCommit ? 'up_to_date' : 'rebased', conflicts: [], checks, preparedAt: this.isoNow(), durationMs: Date.now() - started }
            }
          } finally {
            let cleanupFailure: string | undefined
            if (worktreeAdded) {
              const removed = await this.runGitRaw(paths.repositoryRoot, ['worktree', 'remove', '--force', proofPath])
              if (removed.exitCode !== 0 && await fs.stat(proofPath).then(() => true).catch(() => false)) cleanupFailure = 'temporary proof worktree could not be removed: ' + sanitizeError((removed.stderr || removed.spawnError || '').trim())
              if (cleanupFailure === undefined) { const pruned = await this.runGitRaw(paths.repositoryRoot, ['worktree', 'prune']); if (pruned.exitCode !== 0) cleanupFailure = 'worktree prune failed: ' + sanitizeError(pruned.stderr.trim()) }
            }
            if (worktreeAdded) {
              const deleted = await this.runGitRaw(paths.repositoryRoot, ['branch', '-D', proofBranch])
              if (deleted.exitCode !== 0 && (await this.runGitRaw(paths.repositoryRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/' + proofBranch])).exitCode === 0) cleanupFailure = (cleanupFailure ? cleanupFailure + '; ' : '') + 'temporary proof branch could not be removed: ' + sanitizeError((deleted.stderr || deleted.spawnError || '').trim())
            }
            if (cleanupFailure !== undefined) failureText = failureText !== undefined ? failureText + '; ' + cleanupFailure : cleanupFailure
          }
          if (outcome === undefined) { item.lastError = failureText ?? 'proof failed'; item.updatedAt = this.isoNow(); fail('PROOF_FAILED', item.lastError, item.id) }
          if (failureText !== undefined) { item.lastError = failureText; item.updatedAt = this.isoNow(); fail('PROOF_CLEANUP_FAILED', failureText, item.id) }
          proof = outcome
          item.proof = proof; delete item.approval; delete item.lastError;
          item.status = proof.status === 'clean' ? 'proof_ready' : proof.status === 'conflict' ? 'conflicted' : 'checks_failed'; item.updatedAt = this.isoNow()
        } catch (error) {
          if (error instanceof IntegrationQueueError) throw error
          item.lastError = sanitizeError(errorText(error)); item.updatedAt = this.isoNow(); throw error
        }
      })
      return clone(item)
    })
  }

  /** Explicitly approve the exact current proof. Never called automatically by proof or queue processing. */
  async approve(itemId: string, request: ApproveIntegrationRequest): Promise<IntegrationApproval> {
    if (!isObject(request)) fail('INVALID_REQUEST', 'approve request must be an object')
    const approver = singleLine(request.approver, 'approver', 200)
    const note = request.note === undefined ? undefined : boundedText(request.note, 'note', 1000, true)
    if (request.expectedRevision !== undefined && (typeof request.expectedRevision !== 'number' || !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 1)) fail('INVALID_REQUEST', 'expectedRevision must be a positive integer')
    if (request.expectedHead !== undefined) validateCommit(request.expectedHead, 'expectedHead')
    if (request.expectedBase !== undefined) validateCommit(request.expectedBase, 'expectedBase')
    if (request.expectedTargetCommit !== undefined) validateCommit(request.expectedTargetCommit, 'expectedTargetCommit')
    if (request.ttlMs !== undefined && (typeof request.ttlMs !== 'number' || !Number.isSafeInteger(request.ttlMs) || request.ttlMs < 1000 || request.ttlMs > 86_400_000)) fail('INVALID_REQUEST', 'ttlMs must be an integer from 1000 through 86400000')
    return await this.withQueueLocked(async (state) => {
      const item = this.requireItem(state, itemId); this.assertMutable(item)
      const proof = item.proof
      if (item.status === 'stale') fail('PROOF_STALE', 'Proof is stale; refresh/prepareProof again before approval', item.id)
      if (proof === undefined || (item.status !== 'proof_ready' && item.status !== 'approved') || proof.status !== 'clean' || proof.candidateCommit === undefined || proof.candidateTree === undefined) fail('PROOF_NOT_READY', 'A clean proof is required before approval (current status: ' + item.status + ')', item.id)
      if (request.expectedRevision !== undefined && request.expectedRevision !== item.revision) fail('STALE_REVIEW_BINDING', 'expectedRevision does not match the current item revision', item.id, { expected: request.expectedRevision, actual: item.revision })
      if (request.expectedHead !== undefined && request.expectedHead !== item.headCommit) fail('STALE_REVIEW_BINDING', 'expectedHead does not match the reviewed head', item.id, { expected: request.expectedHead, actual: item.headCommit })
      if (request.expectedBase !== undefined && request.expectedBase !== item.baseCommit) fail('STALE_REVIEW_BINDING', 'expectedBase does not match the captured base', item.id, { expected: request.expectedBase, actual: item.baseCommit })
      if (request.expectedTargetCommit !== undefined && request.expectedTargetCommit !== proof.targetCommit) fail('STALE_REVIEW_BINDING', 'expectedTargetCommit does not match the proof target', item.id, { expected: request.expectedTargetCommit, actual: proof.targetCommit })
      if (proof.reviewedHead !== item.headCommit || proof.baseCommit !== item.baseCommit || proof.revision !== item.revision || proof.diffDigest !== item.diffDigest || proof.targetBranch !== this.options.targetBranch) fail('PROOF_INVALID', 'Proof binding no longer matches the item; prepareProof again', item.id)
      const paths = await this.engine.getPaths()
      let issuedApproval: IntegrationApproval | undefined
      await this.engine.withRepositoryLock('integration.queue.approve', async () => {
        const targetNow = await this.revParse(paths.repositoryRoot, this.targetRef)
        if (targetNow !== proof.targetCommit) { item.status = 'stale'; delete item.approval; item.lastError = 'target branch moved after proof'; item.updatedAt = this.isoNow(); fail('TARGET_MOVED', 'Target branch moved after proof; new proof and approval are required', item.id, { reviewedTarget: proof.targetCommit, currentTarget: targetNow }) }
        const record = await this.engine.getWorktree(item.worktreeId)
        if (record.state !== 'ready') fail('WORKTREE_NOT_READY', 'Worktree is not ready', item.id)
        const sourceHead = await this.revParse(paths.repositoryRoot, 'refs/heads/' + record.branch)
        const worktreeHead = await this.revParse(record.path, 'HEAD')
        if (sourceHead !== item.headCommit || worktreeHead !== item.headCommit) { item.status = 'stale'; delete item.approval; item.lastError = 'source branch moved after proof'; item.updatedAt = this.isoNow(); fail('SOURCE_MOVED', 'Agent branch moved after proof; refresh and review the new commits', item.id, { reviewedHead: item.headCommit, sourceHead, worktreeHead }) }
        const candidate = proof.candidateCommit as string
        const actualCandidate = await this.revParse(paths.repositoryRoot, candidate)
        const actualTree = (await this.gitOk(paths.repositoryRoot, ['rev-parse', '--verify', '--end-of-options', actualCandidate + '^{tree}'], { itemId: item.id })).trim()
        const linear = await this.candidateValid(paths.repositoryRoot, actualCandidate, proof.targetCommit)
        if (actualCandidate !== candidate || actualTree !== proof.candidateTree || !linear.valid || linear.parent !== proof.candidateParent) { item.status = 'stale'; delete item.approval; item.lastError = 'proof candidate no longer valid'; item.updatedAt = this.isoNow(); fail('PROOF_INVALID', 'Proof candidate commit/tree/history is no longer valid; prepareProof again', item.id) }
        const nowMs = this.options.now()
        const approval: IntegrationApproval = { approvalId: 'apr-' + randomBytes(12).toString('hex'), itemId: item.id, approver, approvedAt: iso(nowMs), ...(request.ttlMs !== undefined ? { expiresAt: iso(nowMs + request.ttlMs) } : {}), ...(note !== undefined ? { note } : {}), revision: item.revision, baseCommit: item.baseCommit, headCommit: item.headCommit, targetBranch: this.options.targetBranch, targetCommit: proof.targetCommit, diffDigest: proof.diffDigest, candidateCommit: candidate, candidateTree: actualTree }
        item.approval = approval; item.status = 'approved'; delete item.lastError; item.updatedAt = iso(nowMs)
        issuedApproval = approval
      })
      if (issuedApproval === undefined) fail('INTERNAL_STATE', 'Approval was not recorded', item.id)
      return clone(issuedApproval)
    })
  }

  private invalidateApproval(item: MutableQueueItem, status: IntegrationQueueItemStatus, reason: string): void { delete item.approval; item.status = status; item.lastError = reason; item.updatedAt = this.isoNow() }

  /**
   * Apply an explicitly approved, clean proof by fast-forwarding the checked-out
   * target branch. Approval, target, source, revision, diff and proof are
   * revalidated under queue -> repository locks. Dirty/diverged primary is
   * refused without mutation. A failed update or a failing post-update seam is
   * rolled back with `git reset --hard <previousHead>` and verified.
   */
  async integrate(itemId: string, request: IntegrateApprovedRequest): Promise<IntegrationQueueItem> {
    if (!isObject(request)) fail('INVALID_REQUEST', 'integrate request must be an object')
    const approvalId = singleLine(request.approvalId, 'approvalId', 80)
    return await this.withQueueLocked(async (state) => {
      const item = this.requireItem(state, itemId); this.assertMutable(item)
      if (item.status !== 'approved' || item.approval === undefined) fail('NOT_APPROVED', 'Integration requires an explicit approval for a proof_ready item (current status: ' + item.status + ')', item.id, { status: item.status })
      const approval = item.approval
      if (approval.approvalId !== approvalId) fail('APPROVAL_MISMATCH', 'approvalId does not match the current explicit approval', item.id)
      const nowMs = this.options.now()
      if (approval.expiresAt !== undefined && nowMs >= Date.parse(approval.expiresAt)) { delete item.approval; item.status = 'proof_ready'; item.lastError = 'approval expired'; item.updatedAt = iso(nowMs); fail('APPROVAL_EXPIRED', 'Approval expired; a new explicit approval is required', item.id) }
      const proof = item.proof
      if (proof === undefined || proof.status !== 'clean' || proof.candidateCommit === undefined || proof.candidateTree === undefined) fail('PROOF_INVALID', 'Approved proof is missing or not clean', item.id)
      if (approval.itemId !== item.id || approval.revision !== item.revision || approval.baseCommit !== item.baseCommit || approval.baseCommit !== proof.baseCommit || approval.headCommit !== item.headCommit || approval.headCommit !== proof.reviewedHead || approval.targetBranch !== this.options.targetBranch || approval.targetCommit !== proof.targetCommit || approval.diffDigest !== item.diffDigest || approval.diffDigest !== proof.diffDigest || approval.candidateCommit !== proof.candidateCommit || approval.candidateTree !== proof.candidateTree) fail('STALE_APPROVAL', 'Approval no longer matches the exact reviewed base/head/revision/target/proof; refresh and approve again', item.id)
      const paths = await this.engine.getPaths()
      await this.engine.withRepositoryLock('integration.queue.integrate', async () => {
        const stale = (code: string, message: string, details?: Readonly<Record<string, unknown>>): never => { this.invalidateApproval(item, 'stale', message); fail(code, message, item.id, details) }
        const record = await this.engine.getWorktree(item.worktreeId)
        if (record.state !== 'ready') fail('WORKTREE_NOT_READY', 'Worktree is not ready', item.id)
        const sourceHead = await this.revParse(paths.repositoryRoot, 'refs/heads/' + record.branch)
        const worktreeHead = await this.revParse(record.path, 'HEAD')
        if (record.baseCommit !== approval.baseCommit || sourceHead !== approval.headCommit || worktreeHead !== approval.headCommit) stale('STALE_APPROVAL_SOURCE', 'Agent branch no longer matches the approved reviewed head/base; refresh and approve again', { approvedHead: approval.headCommit, sourceHead, worktreeHead })
        const sourceDirty = await this.dirtyLines(record.path)
        if (sourceDirty.length > 0) fail('WORKTREE_DIRTY', 'Agent worktree has uncommitted or untracked changes; integration refuses an ambiguous reviewed head', item.id, { dirty: sourceDirty })
        const currentBranch = await this.currentBranch(paths.repositoryRoot)
        if (currentBranch !== this.options.targetBranch) fail('PRIMARY_NOT_ON_TARGET', 'Primary checkout must be on target branch ' + this.options.targetBranch + ' (currently ' + String(currentBranch ?? 'detached HEAD') + '); nothing was changed', item.id, { currentBranch })
        const primaryHead = await this.revParse(paths.repositoryRoot, 'HEAD')
        if (primaryHead !== approval.targetCommit) stale('STALE_APPROVAL_TARGET', 'Target branch moved after approval; new proof and approval are required', { approvedTarget: approval.targetCommit, currentTarget: primaryHead })
        const primaryDirty = await this.dirtyLines(paths.repositoryRoot)
        if (primaryDirty.length > 0) fail('PRIMARY_DIRTY', 'Primary checkout has uncommitted or untracked changes; integration refused without modifying it', item.id, { dirty: primaryDirty })
        const actualCandidate = await this.revParse(paths.repositoryRoot, approval.candidateCommit)
        const actualTree = (await this.gitOk(paths.repositoryRoot, ['rev-parse', '--verify', '--end-of-options', actualCandidate + '^{tree}'], { itemId: item.id })).trim()
        const linear = await this.candidateValid(paths.repositoryRoot, actualCandidate, approval.targetCommit)
        const diff = await this.collectDiff(paths.repositoryRoot, approval.baseCommit, approval.headCommit)
        if (actualCandidate !== approval.candidateCommit || actualTree !== approval.candidateTree || !linear.valid || linear.parent !== proof.candidateParent || diff.digest !== approval.diffDigest) stale('STALE_APPROVAL_PROOF', 'Approved proof commit/tree/history or diff digest is no longer valid', { actualCandidate, actualTree })
        const context: PrimaryUpdateContext = { itemId: item.id, targetBranch: this.options.targetBranch, targetRef: this.targetRef, previousHead: primaryHead, candidateCommit: actualCandidate }
        const failure = (code: string, message: string, rolledBack: boolean): never => { this.invalidateApproval(item, 'integration_failed', message); item.updatedAt = this.isoNow(); fail(code, message, item.id, { rolledBack, previousHead: primaryHead, candidateCommit: actualCandidate }) }
        const verifyRollback = async (): Promise<boolean> => {
          try {
            const reset = await this.runGitRaw(paths.repositoryRoot, ['reset', '--hard', primaryHead], { env: this.committerEnv() })
            const nowHead = await this.revParse(paths.repositoryRoot, 'HEAD')
            return reset.exitCode === 0 && nowHead === primaryHead
          } catch { return false }
        }
        try { await this.options.faultHooks?.beforePrimaryUpdate?.(context) } catch (error) { failure('INTEGRATION_FAILED', 'Pre-update seam failed before primary mutation: ' + sanitizeError(errorText(error)), false) }
        const merged = await this.runGitRaw(paths.repositoryRoot, ['merge', '--ff-only', '--no-edit', actualCandidate], { env: this.committerEnv() })
        if (merged.exitCode !== 0) {
          let headAfter: string | null = null; try { headAfter = await this.revParse(paths.repositoryRoot, 'HEAD') } catch { headAfter = null }
          if (headAfter !== primaryHead) { const restored = await verifyRollback(); failure(restored ? 'INTEGRATION_FAILED_ROLLED_BACK' : 'INTEGRATION_ROLLBACK_FAILED', 'Fast-forward failed after moving HEAD; rollback ' + (restored ? 'restored ' : 'FAILED to restore ') + primaryHead + ': ' + sanitizeError((merged.stderr || merged.spawnError || '').trim()), restored) }
          failure('INTEGRATION_FAILED', 'Fast-forward failed without moving HEAD: ' + sanitizeError((merged.stderr || merged.spawnError || '').trim()), false)
        }
        let postHead = await this.revParse(paths.repositoryRoot, 'HEAD')
        let postDirty = await this.dirtyLines(paths.repositoryRoot)
        if (postHead !== actualCandidate || postDirty.length > 0) { const restored = await verifyRollback(); failure(restored ? 'INTEGRATION_FAILED_ROLLED_BACK' : 'INTEGRATION_ROLLBACK_FAILED', 'Post-update verification failed (HEAD or working tree mismatch); rollback ' + (restored ? 'restored primary' : 'FAILED to restore primary'), restored) }
        try { await this.options.faultHooks?.afterPrimaryUpdate?.(context) } catch (error) {
          const restored = await verifyRollback()
          failure(restored ? 'INTEGRATION_FAILED_ROLLED_BACK' : 'INTEGRATION_ROLLBACK_FAILED', 'Post-update seam failed: ' + sanitizeError(errorText(error)) + '; rollback ' + (restored ? 'restored ' + primaryHead : 'FAILED to restore ' + primaryHead), restored)
        }
        const now = this.isoNow()
        const integration: IntegrationRecord = { approvalId: approval.approvalId, integratedAt: now, targetBranch: this.options.targetBranch, targetRef: this.targetRef, previousTargetCommit: primaryHead, newTargetCommit: actualCandidate, reviewedHead: approval.headCommit, candidateTree: actualTree, strategy: proof.strategy === 'up_to_date' ? 'fast_forward_up_to_date' : 'fast_forward_rebased' }
        item.approval = { ...approval, consumedAt: now }; item.integration = integration; item.status = 'integrated'; item.integratedAt = now; item.updatedAt = now; delete item.lastError;
      })
      return clone(item)
    })
  }

  /**
   * Drive the FIFO. A queued head is proven automatically (never approved). The
   * first active item that is conflicted, failed, unapproved or stale is a
   * barrier: later items never jump ahead. Approved items are integrated one at
   * a time; after each integration the next item's old proof/approval becomes
   * stale by design, so it must be re-proven and explicitly re-approved.
   */
  async processQueue(): Promise<ProcessQueueReport> {
    const entries: ProcessQueueEntry[] = []
    for (let guard = 0; guard < 10_000; guard += 1) {
      const state = await this.loadStateReadOnly()
      const active = state.items.filter((item) => item.status !== 'integrated' && item.status !== 'withdrawn').sort((a, b) => a.sequence - b.sequence)
      const first = active[0]
      if (first === undefined) return { status: 'complete', entries }
      if (first.status === 'queued') {
        try {
          const proven = await this.prepareProof(first.id)
          if (proven.status === 'proof_ready') return { status: 'blocked', entries, pendingItemId: first.id, pendingStatus: proven.status, reason: 'AWAITING_EXPLICIT_APPROVAL' }
          return { status: 'blocked', entries, pendingItemId: first.id, pendingStatus: proven.status, reason: proven.lastError ?? proven.status }
        } catch (error) {
          if (error instanceof IntegrationQueueError && error.code === 'NOTHING_TO_INTEGRATE') { const current = this.requireItem(await this.loadStateReadOnly(), first.id); return { status: 'blocked', entries, pendingItemId: first.id, pendingStatus: current.status, reason: error.code } }
          throw error
        }
      }
      if (first.status === 'approved' && first.approval !== undefined) {
        try {
          const integrated = await this.integrate(first.id, { approvalId: first.approval.approvalId })
          entries.push({ itemId: first.id, action: 'integrate', status: integrated.status })
          continue
        } catch (error) {
          if (error instanceof IntegrationQueueError && (error.code === 'STALE_APPROVAL_TARGET' || error.code === 'STALE_APPROVAL_SOURCE' || error.code === 'STALE_APPROVAL' || error.code === 'APPROVAL_EXPIRED' || error.code === 'STALE_APPROVAL_PROOF')) {
            const current = this.requireItem(await this.loadStateReadOnly(), first.id)
            return { status: 'blocked', entries, pendingItemId: first.id, pendingStatus: current.status, reason: error.code }
          }
          throw error
        }
      }
      return { status: 'blocked', entries, pendingItemId: first.id, pendingStatus: first.status, reason: first.lastError ?? first.status }
    }
    fail('QUEUE_PROCESSING_LIMIT', 'Queue processing exceeded its safety iteration limit')
  }

  /** Build a local draft PR title/body, task links and test summary. Performs no network I/O. */
  async buildPrDraft(itemId: string): Promise<PullRequestDraft> {
    const item = this.requireItem(await this.loadStateReadOnly(), itemId)
    const proof = item.proof
    const checks = proof?.checks ?? []
    const testStatus: 'passed' | 'failed' | 'not_run' = checks.length === 0 ? 'not_run' : checks.every((check) => check.status === 'passed') ? 'passed' : 'failed'
    const taskIds = item.taskId === undefined ? [] : [item.taskId]
    const taskLinks = taskIds.map((taskId) => ({ taskId, url: 'agent-teams://task/' + encodeURIComponent(taskId) }))
    const title = '[AgentTeams] ' + item.title + ' (' + item.agentId + ')'
    const body: string[] = ['## Summary', '', item.title, '', 'Agent: ' + inlineCode(item.agentId) + ' · Worktree: ' + inlineCode(item.worktreeId) + ' · Item: ' + inlineCode(item.id) + ' · Revision: ' + item.revision, '', '## Tasks', '']
    if (taskLinks.length === 0) body.push('No task link was recorded for this change.')
    else for (const link of taskLinks) { const label = link.taskId.replace(/[\[\]\\]/g, '\\$&'); body.push('- [Task ' + label + '](' + link.url + ')') }
    body.push('', '## Changes', '', '- Base: ' + inlineCode(item.baseCommit), '- Head: ' + inlineCode(item.headCommit), '- Diff digest (SHA-256): ' + inlineCode(item.diffDigest), '- Status: ' + inlineCode(item.status), '', 'Changed files:', '')
    for (const file of item.changedFiles) body.push('- ' + file.status + ' ' + inlineCode(file.path))
    body.push('', '## Verification', '')
    if (proof === undefined) body.push('No proof has been prepared yet. No checks were run.')
    else if (proof.status === 'conflict') body.push('Proof rebase conflicts on target ' + inlineCode(proof.targetCommit) + '. Conflicted files: ' + (proof.conflicts.length === 0 ? 'unknown' : proof.conflicts.map(inlineCode).join(', ')))
    else {
      body.push('- Proof: ' + inlineCode(proof.status) + ' on ' + inlineCode(proof.targetBranch) + ' at ' + inlineCode(proof.targetCommit), '- Candidate commit: ' + inlineCode(proof.candidateCommit ?? 'none'), '- Strategy: ' + inlineCode(proof.strategy ?? 'none'))
      if (checks.length === 0) body.push('- Checks: none configured; no checks were run.')
      else { body.push('- Checks:'); for (const check of checks) body.push('  - [' + (check.status === 'passed' ? 'PASS' : 'FAIL') + '] ' + inlineCode(check.name) + ' (exit ' + String(check.exitCode) + ', ' + check.durationMs + 'ms)') }
    }
    body.push('', '## Approval and integration', '')
    if (item.approval !== undefined) body.push('- Approval: ' + inlineCode(item.approval.approvalId) + ' by ' + inlineCode(item.approval.approver) + ' at ' + inlineCode(item.approval.approvedAt))
    else body.push('- Approval: not recorded')
    if (item.integration !== undefined) body.push('- Integrated: ' + inlineCode(item.integration.newTargetCommit) + ' at ' + inlineCode(item.integration.integratedAt))
    else body.push('- Integrated: not yet')
    body.push('', '_Draft generated locally by AgentTeams; no remote pull request was created._')
    return { title, body: body.join('\n') + '\n', baseBranch: this.options.targetBranch, headBranch: item.worktreeBranch, itemId: item.id, agentId: item.agentId, revision: item.revision, baseCommit: item.baseCommit, headCommit: item.headCommit, diffDigest: item.diffDigest, taskIds, taskLinks, testSummary: { status: testStatus, checks: checks.map((check) => ({ name: check.name, status: check.status, exitCode: check.exitCode, durationMs: check.durationMs })) }, files: clone(item.changedFiles), generatedAt: this.isoNow(), networkCreated: false }
  }
}
